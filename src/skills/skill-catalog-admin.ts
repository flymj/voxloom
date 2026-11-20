import { createHash } from "node:crypto";
import { lstatSync, realpathSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { z } from "zod";

import type { VoxLoomPaths } from "../config/paths.ts";
import { readSharedSkillRoots, skillRootFailure, type SkillRootEntry } from "../config/skill-roots.ts";
import { readSettings } from "../config/settings.ts";
import { confirmationKeys, mcpServerChangeItems } from "../admin/agent-change.ts";
import { agentCreateObjectSchema, agentCreateSchema, agentSkillRefSchema, idSchema, type AgentCreateInput, type AgentDefinition, type AgentSkillRef } from "../domain.ts";
import { RevisionConflictError, type Registry } from "../storage/registry.ts";
import { AgentSkillInspectionError, AgentSkillStore, inspectAgentSkillPackage, type AgentSkillPreparedInstall } from "./agent-skill-store.ts";
import { SKILL_CATALOG_LIMITS, SkillCatalogService, type SkillCatalogBrowseResult, type SkillCatalogRoot, type SkillCatalogRootConfig, type SkillCatalogScanResult } from "./skill-catalog.ts";

const rootIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u);
const relativePathSchema = z.string().max(4096).refine(value => value === "" || value === "." || (
  !isAbsolute(value) && !/^[A-Za-z]:/u.test(value) && !/[\\\u0000-\u001f\u007f]/u.test(value) &&
  value.split("/").every(part => part !== "" && part !== "." && part !== "..")
)).transform(value => value === "." ? "" : value);
const querySchema = z.string().max(256).regex(/^[^\u0000-\u001f\u007f]*$/u);
const sourceSchema = z.object({ rootId: rootIdSchema, relativePath: relativePathSchema, digest: agentSkillRefSchema.shape.digest }).strict();
// Same field validation as the normal Agent PATCH, without either revision or
// selection: those are exclusively controlled by the outer apply operation.
const agentPatchSchema = agentCreateObjectSchema.omit({ skills: true }).partial().strict();
const applySchema = z.object({
  expectedRevision: z.number().int().positive().safe(),
  // Bound input independently of the deduplicated final selection (max 64).
  sources: z.array(sourceSchema).max(128),
  retained: z.array(agentSkillRefSchema).max(128),
  replaceNames: z.array(agentSkillRefSchema.shape.name).max(64).optional(),
  agentPatch: agentPatchSchema.optional(),
  /** Confirmation keys for widening changes in `agentPatch` (currently `mcpServers+:<id>`). */
  acknowledged: z.array(z.string().max(500)).max(200).optional(),
}).strict();

export type AgentSkillSourceSelection = z.output<typeof sourceSchema>;
export type AgentSkillApplyAgentPatch = z.input<typeof agentPatchSchema>;
export type AgentSkillApplyInput = z.input<typeof applySchema>;
export interface AgentSkillApplyResult {
  agentId: string;
  revision: number;
  agent: AgentDefinition;
  skills: AgentSkillRef[];
  installed: AgentSkillRef[];
  reused: AgentSkillRef[];
}

const failures = {
  invalid_request: [400, "One or more Skill fields are invalid."],
  agent_not_found: [404, "Agent not found."],
  local_skills_unsupported: [400, "Remote Agents do not support local Skills."],
  source_denied: [403, "Skill source root or path is not allowed."],
  source_unavailable: [400, "Skill source is unavailable or invalid."],
  source_changed: [409, "Skill source changed. Scan and review it again."],
  skill_conflict: [409, "The selection contains conflicting versions of the same Skill name."],
  skill_limit: [400, "Select at most 64 Skills."],
  overwrite_required: [409, "Explicit replacement confirmation is required for an installed Skill name."],
  retained_invalid: [400, "A retained Skill is not a valid snapshot owned by this Agent."],
  inspection_limit: [413, "Skill inspection budget exceeded. Select fewer packages."],
  request_cancelled: [409, "Skill request was cancelled."],
  prepare_failed: [400, "Skill snapshots could not be prepared."],
  install_failed: [500, "Skill installation failed. Review installed unselected packages before retrying."],
  scope_invalid: [400, "The final Skill selection is not valid."],
  revision_conflict: [409, "This Agent changed. Refresh and review before applying again."],
  apply_failed: [500, "The Skill selection could not be applied."],
  mcp_server_unknown: [400, "A selected MCP server is not configured."],
  knowledge_source_unknown: [400, "Knowledge source is not available to this account."],
  confirmation_required: [409, "Mounting an MCP server on this Agent needs explicit confirmation."],
} as const;
export type AgentSkillCatalogErrorCode = keyof typeof failures;
export interface AgentSkillCatalogErrorBody {
  code: AgentSkillCatalogErrorCode;
  message: string;
  draftPreserved: true;
  /** This operation did not publish a selection; concurrent edits may exist. */
  selectionChanged: false;
  installedUnselected: AgentSkillRef[];
  currentRevision?: number;
  /** `confirmation_required`: the unacknowledged confirmation keys. */
  changes?: string[];
}
export class AgentSkillCatalogAdminError extends Error {
  readonly status: number;
  readonly draftPreserved = true;
  readonly selectionChanged = false;
  installedUnselected: AgentSkillRef[] = [];
  changes: string[] | undefined;
  constructor(readonly code: AgentSkillCatalogErrorCode, readonly currentRevision?: number) {
    super(failures[code][1]);
    this.name = "AgentSkillCatalogAdminError";
    this.status = failures[code][0];
  }
  toJSON(): AgentSkillCatalogErrorBody {
    return { code: this.code, message: this.message, draftPreserved: true, selectionChanged: false,
      installedUnselected: this.installedUnselected,
      ...(this.currentRevision === undefined ? {} : { currentRevision: this.currentRevision }),
      ...(this.changes === undefined ? {} : { changes: this.changes }) };
  }
}

/** Strict query parsing, including duplicate keys; no HTTP root configuration. */
export function parseAgentSkillCatalogQuery(params: URLSearchParams, scan: boolean): { rootId: string; path: string; query?: string } {
  const values: Record<string, string> = {};
  for (const [key, value] of params) {
    if (Object.hasOwn(values, key)) throw new AgentSkillCatalogAdminError("invalid_request");
    Object.defineProperty(values, key, { value, enumerable: true });
  }
  const schema = z.object({ rootId: rootIdSchema, path: relativePathSchema.default(""), query: querySchema.optional() }).strict()
    .refine(value => scan || value.query === undefined);
  const result = schema.safeParse(values);
  if (!result.success) throw new AgentSkillCatalogAdminError("invalid_request");
  return { rootId: result.data.rootId, path: result.data.path, ...(result.data.query === undefined ? {} : { query: result.data.query }) };
}

function inside(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix === "" || (suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix));
}
function cancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new AgentSkillCatalogAdminError("request_cancelled");
}
function ref(value: AgentSkillRef): AgentSkillRef { return { name: value.name, digest: value.digest }; }
function sameDirectory(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

type AgentSkillMetadataPatch = Partial<Omit<AgentCreateInput, "skills">>;
type AgentSkillUpdateCommit = (current: AgentDefinition, patch: AgentSkillMetadataPatch, commit: () => AgentDefinition) => Promise<AgentDefinition> | AgentDefinition;

export class AgentSkillCatalogAdmin {
  readonly #paths: VoxLoomPaths;
  readonly #registry: Registry;
  readonly #accountWorker: boolean;
  readonly #commitAgentUpdate: AgentSkillUpdateCommit | null;
  readonly #sharedRootSnapshot: (() => readonly SkillRootEntry[]) | null;
  constructor(options: { paths: VoxLoomPaths; registry: Registry; accountWorker?: boolean; commitAgentUpdate?: AgentSkillUpdateCommit; sharedSkillRoots?: () => readonly SkillRootEntry[] }) {
    this.#paths = options.paths;
    this.#registry = options.registry;
    this.#accountWorker = options.accountWorker === true || process.env.VOXLOOM_ACCOUNT_WORKER === "1";
    this.#commitAgentUpdate = options.commitAgentUpdate ?? null;
    this.#sharedRootSnapshot = options.sharedSkillRoots ?? null;
  }

  #sharedRoots(): SkillRootEntry[] {
    try { return [...(this.#sharedRootSnapshot?.() ?? readSharedSkillRoots())]; } catch { return []; }
  }

  #agent(agentId: string): AgentDefinition {
    if (!idSchema.safeParse(agentId).success) throw new AgentSkillCatalogAdminError("invalid_request");
    const agent = this.#registry.getAgent(agentId);
    if (!agent) throw new AgentSkillCatalogAdminError("agent_not_found");
    if (agent.kind !== "local") throw new AgentSkillCatalogAdminError("local_skills_unsupported");
    return agent;
  }

  #roots(agentId: string): SkillCatalogRootConfig[] {
    const roots: SkillCatalogRootConfig[] = [
      { id: "agent-sources", label: "Agent Skill sources", path: join(this.#paths.root, "agents", agentId.toLowerCase(), "skill-sources") },
      { id: "projects", label: "Projects", path: join(this.#paths.root, "projects") },
    ];
    const seen = new Set(roots.map(root => resolve(root.path)));
    for (const pool of this.#registry.listWorkspacePools()) {
      const path = resolve(pool.rootPath);
      if (seen.has(path) || (this.#accountWorker && !this.#allowed(agentId, path))) continue;
      seen.add(path);
      roots.push({ id: `pool-${createHash("sha256").update(path).digest("hex")}`, label: `Workspace pool: ${pool.displayName}`, path });
    }
    const home = process.env.HOME || homedir();
    if (!this.#accountWorker && isAbsolute(home)) roots.push({ id: "home", label: "Home", path: home });
    for (const root of this.#configuredRoots()) {
      // A configured root that no longer validates is skipped here (so browse/scan/apply deny it) and reported by roots().
      // Keep configured IDs usable even when they alias a builtin such as the account's projects root.
      if (root.failure === null && this.#allowed(agentId, root.path)) {
        seen.add(root.path);
        roots.push({ id: root.id, label: root.label, path: root.path });
      }
    }
    return roots;
  }

  /** Workers combine the approved parent projection with legacy own roots; never read platform settings. */
  #configuredRoots(): Array<{ id: string; label: string; path: string; failure: string | null }> {
    let configured: ReturnType<typeof readSettings>["skillRoots"] = [];
    try { configured = readSettings(this.#paths).skillRoots; } catch { /* a bad tenant file cannot hide approved shared sources */ }
    const shared = this.#accountWorker ? this.#sharedRoots() : [];
    const sharedPaths = new Set(shared.map(root => root.path));
    return [
      ...shared.map(root => ({ id: `shared-${root.id}`, label: root.label, path: root.path, failure: null })),
      ...configured.filter(root => !sharedPaths.has(root.path)).map(root => ({ id: `cfg-${root.id}`, label: root.label, path: root.path, failure: skillRootFailure(this.#paths.root, root.path, { accountWorker: this.#accountWorker, sharedRoot: true }) })),
    ];
  }

  #catalog(agentId: string): SkillCatalogService {
    const agent = this.#agent(agentId);
    return new SkillCatalogService({ paths: this.#paths, agentId: agent.agentId, roots: this.#roots(agent.agentId) });
  }

  async roots(agentId: string): Promise<SkillCatalogRoot[]> {
    const configured = new Map(this.#configuredRoots().map(root => [root.id, root]));
    const listed = (await this.#catalog(agentId).roots()).map((root): SkillCatalogRoot => ({ ...root, source: configured.has(root.id) ? "configured" : "builtin" }));
    const present = new Set(listed.map(root => root.id));
    // Invalid configured roots never reach the catalog; surface them as unreadable with the fixed code.
    for (const root of configured.values()) {
      if (root.failure !== null) listed.push({ id: root.id, label: root.label, status: "unreadable", source: "configured", reason: root.failure });
      else if (!present.has(root.id)) listed.push({ id: root.id, label: root.label, status: "unreadable", source: "configured", reason: "skill_root_private" });
    }
    return listed;
  }
  async browse(agentId: string, rootId: string, path: string, signal?: AbortSignal): Promise<SkillCatalogBrowseResult> {
    const query = this.#query(rootId, path);
    const catalog = this.#catalog(agentId);
    try { return await catalog.browse(query.rootId, query.path, signal); }
    catch { throw new AgentSkillCatalogAdminError("source_denied"); }
  }
  async scan(agentId: string, rootId: string, path: string, options: { query?: string; signal?: AbortSignal } = {}): Promise<SkillCatalogScanResult> {
    const query = this.#query(rootId, path, options.query);
    const catalog = this.#catalog(agentId);
    try { return await catalog.scan(query.rootId, query.path, { ...options, ...(query.query === undefined ? {} : { query: query.query }) }); }
    catch { throw new AgentSkillCatalogAdminError("source_denied"); }
  }
  #query(rootId: string, path: string, query?: string) {
    const params = new URLSearchParams({ rootId, path });
    if (query !== undefined) params.set("query", query);
    return parseAgentSkillCatalogQuery(params, true);
  }

  // Same deny floor as SkillCatalogService, re-enforced for apply and every
  // inspected resource. Discovery results are never treated as authorization.
  #allowed(agentId: string, path: string): boolean {
    const paths = this.#paths;
    if ([paths.registryDb, paths.credentialsFile, paths.runtimeDataDir, paths.runtimePackDir,
      paths.workspacesDir, paths.resourceWorkspacesDir, paths.receiptsDir, paths.aerieDataDir]
      .some(privatePath => inside(resolve(privatePath), path))) return false;
    const exception = inside(join(resolve(paths.root), "agents", agentId.toLowerCase(), "skill-sources"), path) ||
      inside(join(resolve(paths.root), "projects"), path);
    if (this.#accountWorker) return exception || this.#sharedRoots().some(root => inside(root.path, path));
    const platform = process.env.VOXLOOM_PLATFORM_ROOT;
    if (platform && inside(resolve(platform), path) && !exception) return false;
    return !inside(resolve(paths.root), path) || exception;
  }

  #validator(agentId: string, root: SkillCatalogRootConfig): (path: string) => void {
    const pins = new Map<string, Stats>();
    return path => {
      if (!inside(root.path, path) || !this.#allowed(agentId, root.path) || !this.#allowed(agentId, path)) {
        throw new AgentSkillCatalogAdminError("source_denied");
      }
      let current = parse(path).root;
      try {
        for (const part of path.slice(current.length).split(sep).filter(Boolean)) {
          current = join(current, part);
          const stat = lstatSync(current);
          if (stat.isSymbolicLink() || realpathSync(current) !== current) throw new AgentSkillCatalogAdminError("source_denied");
          if (current !== path && !stat.isDirectory()) throw new AgentSkillCatalogAdminError("source_unavailable");
          const before = pins.get(current);
          if (before && !sameDirectory(before, stat)) throw new AgentSkillCatalogAdminError("source_changed");
          if (stat.isDirectory() && inside(root.path, current)) pins.set(current, stat);
        }
      } catch (error) {
        if (error instanceof AgentSkillCatalogAdminError) throw error;
        throw new AgentSkillCatalogAdminError("source_unavailable");
      }
    };
  }

  async apply(agentId: string, input: AgentSkillApplyInput, signal?: AbortSignal): Promise<AgentSkillApplyResult> {
    const installed: AgentSkillRef[] = [];
    let phase: AgentSkillCatalogErrorCode = "apply_failed";
    try {
      const parsed = applySchema.safeParse(input);
      if (!parsed.success) throw new AgentSkillCatalogAdminError("invalid_request");
      const body = parsed.data;
      const agent = this.#agent(agentId);
      const checkRevision = () => {
        const current = this.#agent(agent.agentId);
        if (current.revision !== body.expectedRevision) throw new AgentSkillCatalogAdminError("revision_conflict", current.revision);
      };
      checkRevision();
      cancelled(signal);
      const agentPatch = Object.fromEntries(Object.entries(body.agentPatch ?? {}).filter(([, value]) => value !== undefined)) as AgentSkillMetadataPatch;
      if (agentPatch.kind !== undefined && agentPatch.kind !== "local" && (body.sources.length > 0 || body.retained.length > 0)) {
        throw new AgentSkillCatalogAdminError("local_skills_unsupported");
      }
      const { agentId: _id, revision: _revision, enabled: _enabled, ...currentDefinition } = agent;
      // Check full identity/cross-field constraints before source work. Registry
      // revalidates the final refs and all state-dependent restrictions at CAS.
      if (!agentCreateSchema.safeParse({ ...currentDefinition, ...agentPatch, skills: [] }).success) {
        throw new AgentSkillCatalogAdminError("invalid_request");
      }
      // MCP mounts: ids must name a configured non-knowledge server, and additions need the caller's acknowledgement.
      if (agentPatch.mcpServers !== undefined) {
        const fresh = agentPatch.mcpServers.filter(id => !agent.mcpServers.includes(id));
        if (fresh.length > 0) {
          let configured: Set<string>;
          try { configured = new Set(readSettings(this.#paths).mcpServers.filter(server => server.transport !== "streamable-http" || server.profile !== "knowloom").map(server => server.serverId)); }
          catch { configured = new Set(); }
          if (fresh.some(id => !configured.has(id))) throw new AgentSkillCatalogAdminError("mcp_server_unknown");
        }
        const missing = confirmationKeys(mcpServerChangeItems(agent.mcpServers, agentPatch.mcpServers)).filter(key => !(body.acknowledged ?? []).includes(key));
        if (missing.length > 0) { const failure = new AgentSkillCatalogAdminError("confirmation_required"); failure.changes = missing; throw failure; }
      }
      const store = new AgentSkillStore(this.#paths.root);
      const final = new Map<string, AgentSkillRef>();
      const add = (item: AgentSkillRef) => {
        const existing = final.get(item.name);
        if (existing && existing.digest !== item.digest) throw new AgentSkillCatalogAdminError("skill_conflict");
        final.set(item.name, ref(item));
        if (final.size > 64) throw new AgentSkillCatalogAdminError("skill_limit");
      };
      body.retained.forEach(add);
      phase = "retained_invalid";
      store.scope(agent.agentId, [...final.values()]);
      const roots = this.#roots(agent.agentId);
      const selected = new Map<string, { source: string; confirmed: AgentSkillRef; validate: (path: string) => void }>();
      const inspected = new Set<string>();
      let remainingBytes = SKILL_CATALOG_LIMITS.maxInspectedBytes;
      for (const source of body.sources) {
        cancelled(signal);
        const key = JSON.stringify(source);
        if (inspected.has(key)) continue;
        inspected.add(key);
        const root = roots.find(root => root.id === source.rootId);
        if (!root) throw new AgentSkillCatalogAdminError("source_denied");
        const path = join(root.path, source.relativePath);
        const validate = this.#validator(agent.agentId, root);
        validate(path);
        phase = "source_unavailable";
        const inspection = await inspectAgentSkillPackage(path, {
          maxTotalBytes: remainingBytes, signal,
          validatePath: resource => {
            try { validate(resource); }
            catch (error) {
              // The inspector preserves its own safe categories, not HTTP codes.
              const code = error instanceof AgentSkillCatalogAdminError ? error.code : "source_unavailable";
              throw new AgentSkillInspectionError(code === "source_changed" ? "changed" : code === "source_denied" ? "denied" : "unreadable", 0);
            }
          },
        });
        remainingBytes -= inspection.totalBytes;
        if (inspection.digest !== source.digest) throw new AgentSkillCatalogAdminError("source_changed");
        add(inspection);
        selected.set(inspection.name, { source: inspection.source, confirmed: ref(inspection), validate });
      }
      const replaceNames = new Set(body.replaceNames ?? []);
      if ([...replaceNames].some(name => !selected.has(name))) throw new AgentSkillCatalogAdminError("invalid_request");
      phase = "prepare_failed";
      const currentInstalled = new Map(store.list(agent.agentId).map(item => [item.name, item.digest]));
      for (const { confirmed } of selected.values()) {
        const digest = currentInstalled.get(confirmed.name);
        if (digest !== undefined && digest !== confirmed.digest && !replaceNames.has(confirmed.name)) {
          throw new AgentSkillCatalogAdminError("overwrite_required");
        }
      }
      checkRevision();
      const prepared: AgentSkillPreparedInstall[] = [];
      for (const item of selected.values()) {
        cancelled(signal);
        item.validate(item.source);
        const staged = store.stage(agent.agentId, item.source);
        item.validate(item.source);
        if (staged.digest !== item.confirmed.digest || staged.name !== item.confirmed.name) {
          throw new AgentSkillCatalogAdminError("source_changed");
        }
        prepared.push(staged);
      }
      const skills = [...final.values()];
      phase = "scope_invalid";
      store.scope(agent.agentId, skills);
      checkRevision();
      const reused: AgentSkillRef[] = [];
      phase = "install_failed";
      for (const item of prepared) {
        cancelled(signal);
        if (currentInstalled.get(item.name) === item.digest) { reused.push(ref(item)); continue; }
        store.installPrepared(agent.agentId, item, { force: replaceNames.has(item.name) });
        installed.push(ref(item));
      }
      cancelled(signal);
      phase = "scope_invalid";
      store.scope(agent.agentId, skills);
      phase = "apply_failed";
      const commit = () => this.#registry.updateAgent(agent.agentId, body.expectedRevision, { ...agentPatch, skills });
      if (agentPatch.knowloomKbs !== undefined && this.#commitAgentUpdate === null) throw new AgentSkillCatalogAdminError("knowledge_source_unknown");
      // The host's commit hook performs its final refresh, validation and CAS in
      // one synchronous continuation. No authority wait remains between them.
      const updated = this.#commitAgentUpdate === null ? commit() : await this.#commitAgentUpdate(agent, agentPatch, commit);
      return { agentId: updated.agentId, revision: updated.revision, agent: updated, skills: updated.skills, installed, reused };
    } catch (error) {
      let failure: AgentSkillCatalogAdminError;
      if (error instanceof AgentSkillCatalogAdminError) failure = error;
      else if (error instanceof RevisionConflictError) {
        failure = new AgentSkillCatalogAdminError("revision_conflict", this.#registry.getAgent(agentId)?.revision);
      } else if (error instanceof AgentSkillInspectionError) {
        failure = new AgentSkillCatalogAdminError(error.code === "cancelled" ? "request_cancelled" :
          error.code === "changed" ? "source_changed" : error.code === "denied" ? "source_denied" :
          ["byte-limit", "entry-limit", "depth-limit"].includes(error.code) ? "inspection_limit" : "source_unavailable");
      } else failure = new AgentSkillCatalogAdminError(phase);
      // Successful publications are not rolled back: an older Agent revision
      // may still use its immutable snapshot. Report only refs not selected now.
      const current = this.#registry.getAgent(agentId)?.skills ?? [];
      failure.installedUnselected = installed.filter(item => !current.some(selected => selected.name === item.name && selected.digest === item.digest));
      throw failure;
    }
  }
}

/**
 * Agent export (E1): an account hands a SNAPSHOT of one of its Agents to the platform operator, who imports it as a
 * platform Agent. The snapshot is the only transfer format: it carries configuration, skill archives and the
 * references of explicitly selected knowledge bases, and never a token, a bearer, a header value or a private model
 * route. What the importer cannot reproduce is explicit data (`missing`), never a log line.
 *
 * Root-side read path of the owner's tenant (one choice for every read): the tenant is opened directly from the root
 * process, like AgentCatalog / KnowledgeShareService do: its registry read-only (`tenantRegistryFile` +
 * `Registry.openReadOnly`), its settings with `readSettings(prepareAccountTenant(...).paths)`, its Agent skill
 * snapshots through `AgentSkillStore`. No credential store of the tenant is ever opened.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { deflateRawSync } from "node:zlib";
import { z } from "zod";

import { prepareAccountTenant } from "../accounts/tenant-layout.ts";
import { resolveDispatchModel } from "../accounts/personal-tools/agent-run.ts";
import { tenantRegistryFile } from "../chat/directory.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { PLATFORM_DEFAULT_MODEL_ID } from "../config/managed-model-selection.ts";
import { readSettings, type McpServerConfig } from "../config/settings.ts";
import {
  agentLimitsSchema, agentServiceProfileSchema, agentSkillRefSchema, type AgentDefinition, type AgentSkillRef,
} from "../domain.ts";
import { KnowledgeShareError, type KnowledgeShareService } from "../knowledge/knowledge-shares.ts";
import { listVisibleKnowledge } from "../knowledge/knowledge-visible-api.ts";
import { addMcpServer, removeMcpServer } from "../mcp/servers.ts";
import { CredentialStore } from "../secrets/credential-store.ts";
import { AgentSkillStore } from "../skills/agent-skill-store.ts";
import { extractSkillArchive, SkillArchiveError } from "../skills/skill-archive.ts";
import { Registry } from "../storage/registry.ts";
import type { AdminService } from "../admin/admin-service.ts";
import type { AgentExportRecord, AgentExportState } from "./agent-export-store.ts";

export const AGENT_EXPORT_SCHEMA_ID = "voxloom.agent-export.v1";
const MAX_NOTE = 1000;
const MAX_ACTIVE_EXPORTS_PER_OWNER = 50;
const LIST_CAP = 200;
const EXPORT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;

export class AgentExportError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); this.name = "AgentExportError"; }
}

// ---- snapshot ------------------------------------------------------------------------------------------------

export type ModelResolution =
  | { kind: "platform-default"; modelId: string }
  | { kind: "catalog"; modelId: string }
  | { kind: "model_missing" };

const mcpToolsSchema = z.object({
  allow: z.array(z.string()).optional(), deny: z.array(z.string()).optional(), confirm: z.array(z.string()).optional(),
  levels: z.record(z.string(), z.enum(["read", "write", "high"])).optional(),
}).strict();

export const snapshotSchema = z.object({
  schema: z.literal(AGENT_EXPORT_SCHEMA_ID),
  exportId: z.string().regex(EXPORT_ID),
  sourceAgentId: z.string().min(1).max(200),
  sourceRevision: z.number().int(),
  displayName: z.string().min(1).max(120),
  createdAt: z.number().int(),
  note: z.string().max(MAX_NOTE),
  instructions: z.string().min(1).max(64_000),
  serviceProfile: agentServiceProfileSchema,
  model: z.object({
    modelId: z.string().min(1).max(200),
    resolved: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("platform-default"), modelId: z.string() }).strict(),
      z.object({ kind: z.literal("catalog"), modelId: z.string() }).strict(),
      z.object({ kind: z.literal("model_missing") }).strict(),
    ]),
  }).strict(),
  thinkingEffort: z.string().nullable(),
  backupModel: z.object({
    modelId: z.string().min(1).max(200),
    resolved: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("platform-default"), modelId: z.string() }).strict(),
      z.object({ kind: z.literal("catalog"), modelId: z.string() }).strict(),
      z.object({ kind: z.literal("model_missing") }).strict(),
    ]),
  }).strict().nullable().default(null),
  limits: agentLimitsSchema,
  skills: z.array(z.object({
    name: agentSkillRefSchema.shape.name, digest: agentSkillRefSchema.shape.digest,
    /** Path relative to the package directory; null when the owner's snapshot was unavailable (`missing: skill`). */
    archive: z.string().regex(/^skills\/[a-z0-9-]{1,128}\.zip$/u).nullable(),
  }).strict()).max(64),
  mcp: z.array(z.object({
    serverId: z.string(), label: z.string(), url: z.string(), authKind: z.enum(["none", "bearer", "headers", "oauth"]),
    auth: z.record(z.string(), z.unknown()), secretHeaderNames: z.array(z.string()), timeoutMs: z.number().int(),
    readOnly: z.boolean(), tools: mcpToolsSchema.optional(),
    credentialState: z.enum(["none", "credential_missing"]),
  }).strict()).max(16),
  knowledge: z.array(z.object({ kbId: z.string(), ref: z.string() }).strict()).max(64),
}).strict();

export type AgentExportSnapshot = z.infer<typeof snapshotSchema>;
export type AgentExportMissing = { kind: "model" | "credential" | "skill"; id: string };

export interface AgentExportView {
  exportId: string;
  ownerAccountId: string;
  ownerName: string | null;
  sourceAgentId: string;
  displayName: string;
  state: AgentExportState;
  note: string;
  reason: string;
  createdAt: number;
  updatedAt: number;
  platformAgentId: string | null;
  knowledgeShareId: string | null;
  model: AgentExportSnapshot["model"] | null;
  backupModel: AgentExportSnapshot["backupModel"];
  skills: Array<{ name: string; digest: string; archived: boolean }>;
  mcp: Array<{ serverId: string; label: string; url: string; authKind: string; readOnly: boolean; credentialState: string }>;
  knowledge: AgentExportSnapshot["knowledge"];
  missing: AgentExportMissing[];
  /** False when the stored package could not be read back (the row is still listed so it can be withdrawn / rejected). */
  readable: boolean;
}

export interface AgentExportPreview {
  agentId: string;
  displayName: string;
  instructions: string;
  serviceProfile: AgentExportSnapshot["serviceProfile"];
  model: AgentExportSnapshot["model"];
  backupModel: AgentExportSnapshot["backupModel"];
  thinkingEffort: string | null;
  limits: AgentExportSnapshot["limits"];
  skills: Array<{ name: string; digest: string; available: boolean }>;
  mcp: AgentExportSnapshot["mcp"];
  missing: AgentExportMissing[];
  /** The owner's own knowledge bases, all unselected by default. */
  knowledgeBases: Array<{ kbId: string; name: string }>;
  knowledgeAvailable: boolean;
}

export interface AgentImportResult {
  export: AgentExportView;
  agent: { agentId: string; displayName: string; modelId: string };
  skills: Array<{ name: string; digest: string }>;
  mcp: Array<{ serverId: string; platformServerId: string; created: boolean; credentialState: "none" | "credential_missing" }>;
  knowledgeRefs: string[];
}

// ---- helpers -------------------------------------------------------------------------------------------------

function crcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
}
const CRC = crcTable();
function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** A minimal zip writer (deflate, unix modes) for one skill package; the reader is `extractSkillArchive`. */
export function buildZip(entries: Array<{ name: string; data: Buffer; executable: boolean }>): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const body = deflateRawSync(entry.data);
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0); header[4] = 20; header[5] = 3; header.writeUInt16LE(20, 6); header.writeUInt16LE(8, 10);
    header.writeUInt32LE(crc, 16); header.writeUInt32LE(body.length, 20); header.writeUInt32LE(entry.data.length, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE((((entry.executable ? 0o100755 : 0o100644) << 16) >>> 0), 38);
    header.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    central.push(header, name);
    offset += 30 + name.length + body.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** Every regular file of a skill snapshot directory; a symbolic link or special file refuses the whole skill. */
export function packageEntries(root: string, name: string): Array<{ name: string; data: Buffer; executable: boolean }> {
  const out: Array<{ name: string; data: Buffer; executable: boolean }> = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
      const path = join(directory, entry.name);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) throw new Error("skill package contains a symbolic link");
      if (info.isDirectory()) { walk(path); continue; }
      if (!info.isFile()) throw new Error("skill package contains a special file");
      out.push({ name: `${name}/${relative(root, path).split("\\").join("/")}`, data: readFileSync(path), executable: (info.mode & 0o100) !== 0 });
    }
  };
  walk(root);
  return out;
}

export function defaultResolveModel(paths: VoxLoomPaths, ownerAccountId: string, modelId: string): ModelResolution {
  if (modelId === PLATFORM_DEFAULT_MODEL_ID) return { kind: "platform-default", modelId };
  try {
    const resolved = resolveDispatchModel(paths, ownerAccountId, modelId);
    // A tenant-hosted alias came back translated to the platform id; an owner-private route has no platform equivalent.
    return resolved.privateRoute === null ? { kind: "catalog", modelId: resolved.modelId } : { kind: "model_missing" };
  } catch { return { kind: "model_missing" }; }
}

export function mcpEntry(server: McpServerConfig): AgentExportSnapshot["mcp"][number] {
  if (server.transport !== "streamable-http") {
    throw new AgentExportError(400, "invalid_agent", `Local stdio MCP server ${server.serverId} cannot be exported across hosts.`);
  }
  const secretHeaderNames = [...(server.secretHeaderNames ?? [])];
  // Plain headers are dropped (their values are not known to be harmless); losing them counts as a missing credential.
  const needsCredential = server.auth.kind !== "none" || secretHeaderNames.length > 0 || Object.keys(server.headers ?? {}).length > 0;
  const tools = server.tools === undefined ? undefined : {
    ...(server.tools.allow === undefined ? {} : { allow: [...server.tools.allow] }),
    ...(server.tools.deny === undefined ? {} : { deny: [...server.tools.deny] }),
    ...(server.tools.confirm === undefined ? {} : { confirm: [...server.tools.confirm] }),
    ...(server.tools.levels === undefined ? {} : { levels: { ...server.tools.levels } }),
  };
  return {
    serverId: server.serverId, label: server.label, url: server.url, authKind: server.auth.kind,
    auth: { ...server.auth }, secretHeaderNames, timeoutMs: server.timeoutMs, readOnly: server.readOnly,
    ...(tools === undefined ? {} : { tools }), credentialState: needsCredential ? "credential_missing" : "none",
  };
}

function missingOf(snapshot: AgentExportSnapshot): AgentExportMissing[] {
  return [
    ...(snapshot.model.resolved.kind === "model_missing" ? [{ kind: "model" as const, id: snapshot.model.modelId }] : []),
    ...(snapshot.backupModel?.resolved.kind === "model_missing" ? [{ kind: "model" as const, id: snapshot.backupModel.modelId }] : []),
    ...snapshot.mcp.filter(server => server.credentialState === "credential_missing").map(server => ({ kind: "credential" as const, id: server.serverId })),
    ...snapshot.skills.filter(skill => skill.archive === null).map(skill => ({ kind: "skill" as const, id: skill.name })),
  ];
}

export interface AssembleOptions {
  paths: VoxLoomPaths;
  resolveModel?: (ownerAccountId: string, modelId: string) => ModelResolution;
  loadAgent?: (ownerAccountId: string, agentId: string) => AgentDefinition | null;
}

function loadOwnedAgent(options: AssembleOptions, ownerAccountId: string, agentId: string): AgentDefinition | null {
  if (options.loadAgent !== undefined) return options.loadAgent(ownerAccountId, agentId);
  const file = tenantRegistryFile(options.paths, ownerAccountId);
  if (file === null) throw new AgentExportError(503, "unavailable", "The account Agent registry is unavailable.");
  const registry = Registry.openReadOnly(file);
  if (registry === null) throw new AgentExportError(503, "unavailable", "The account Agent registry is unavailable.");
  try { return registry.getAgent(agentId); } finally { registry.close(); }
}

/**
 * The root-side read of one local Agent of an owner's tenant, shared by the operator export and the portable bundle: the
 * definition, its model resolution, its skill snapshot directories and its MCP servers (secrets dropped).
 */
export function assembleAgent(options: AssembleOptions, ownerAccountId: string, agentId: string) {
  const agent = loadOwnedAgent(options, ownerAccountId, agentId);
  if (agent === null) throw new AgentExportError(404, "not_found", "Agent not found.");
  if (agent.kind !== "local") throw new AgentExportError(400, "unsupported_kind", "Only local Agents can be exported.");
  const tenant = prepareAccountTenant(options.paths, ownerAccountId).paths;
  const resolveModel = options.resolveModel ?? ((owner, model) => defaultResolveModel(options.paths, owner, model));
  const resolved = resolveModel(ownerAccountId, agent.modelId);
  const skillStore = new AgentSkillStore(tenant.root);
  const skills = agent.skills.map((ref: AgentSkillRef) => {
    let directory: string | null = null;
    try {
      skillStore.scope(agentId, [ref]);
      directory = join(skillStore.locations(agentId).snapshotsDir, ref.digest, ref.name);
    } catch { directory = null; }
    return { name: ref.name, digest: ref.digest, directory };
  });
  const configured = readSettings(tenant).mcpServers.filter(server => server.transport === "streamable-http" && server.profile !== "knowloom");
  const mcp = agent.mcpServers.flatMap(id => {
    const server = configured.find(item => item.serverId === id);
    return server === undefined ? [] : [mcpEntry(server)];
  });
  const backupModel = agent.backupModelId === null ? null : { modelId: agent.backupModelId, resolved: resolveModel(ownerAccountId, agent.backupModelId) };
  return { agent, model: { modelId: agent.modelId, resolved }, backupModel, skills, mcp };
}

/** The owner's own (self-source) knowledge bases as the visible-knowledge view lists them. */
export async function listOwnKnowledgeBases(paths: VoxLoomPaths, ownerAccountId: string): Promise<Array<{ kbId: string; name: string }>> {
  const tenant = prepareAccountTenant(paths, ownerAccountId).paths;
  const visible = await listVisibleKnowledge({ paths: tenant, credentials: CredentialStore.open(tenant.credentialsFile) });
  return visible.kbs.filter(kb => kb.source === "self").map(kb => ({ kbId: kb.kbId, name: kb.name }));
}

/** Undoes `AdminService.createAgent` (+ installed skills) after a failed import; an Agent that cannot be removed stays disabled and unreferenced. */
export function removeCreatedAgent(admin: Pick<AdminService, "agent" | "setAgentEnabled" | "deleteAgent">, root: string, agentId: string): void {
  try {
    const disabled = admin.setAgentEnabled(agentId, false, admin.agent(agentId).revision);
    admin.deleteAgent(agentId, disabled.revision);
  } catch { /* an Agent that cannot be removed stays disabled and unreferenced */ }
  try { rmSync(join(root, "agents", agentId), { recursive: true, force: true }); } catch { /* best effort */ }
}

// ---- service -------------------------------------------------------------------------------------------------

export interface AgentExportServiceOptions {
  registry: Pick<Registry, "agentExports" | "accounts">;
  /** The platform (root) paths. */
  paths: VoxLoomPaths;
  knowledgeShares: Pick<KnowledgeShareService, "create" | "withdraw">;
  /** Import side: the platform AdminService (creates the Agent, selects its skills). */
  admin: Pick<AdminService, "createAgent" | "updateAgent" | "agent" | "setAgentEnabled" | "deleteAgent">;
  /** The ROOT credential store (platform MCP servers are created in it). */
  credentials: CredentialStore;
  now?: () => number;
  /** Test seams. */
  resolveModel?: (ownerAccountId: string, modelId: string) => ModelResolution;
  platformModelIds?: () => readonly string[];
  loadAgent?: (ownerAccountId: string, agentId: string) => AgentDefinition | null;
  listOwnKbs?: (ownerAccountId: string) => Promise<Array<{ kbId: string; name: string }>>;
}

export class AgentExportService {
  readonly #options: AgentExportServiceOptions;
  readonly #now: () => number;

  constructor(options: AgentExportServiceOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  // -- owner ---------------------------------------------------------------------------------------------------

  /** What the dialog shows before anything is exported. Nothing is written. */
  async preview(ownerAccountId: string, agentId: string): Promise<AgentExportPreview> {
    const assembly = this.#assemble(ownerAccountId, agentId);
    let knowledgeBases: Array<{ kbId: string; name: string }> = [];
    let knowledgeAvailable = true;
    try { knowledgeBases = await this.#listOwnKbs(ownerAccountId); } catch { knowledgeAvailable = false; }
    const missing: AgentExportMissing[] = [
      ...(assembly.model.resolved.kind === "model_missing" ? [{ kind: "model" as const, id: assembly.model.modelId }] : []),
      ...(assembly.backupModel?.resolved.kind === "model_missing" ? [{ kind: "model" as const, id: assembly.backupModel.modelId }] : []),
      ...assembly.mcp.filter(server => server.credentialState === "credential_missing").map(server => ({ kind: "credential" as const, id: server.serverId })),
      ...assembly.skills.filter(skill => skill.directory === null).map(skill => ({ kind: "skill" as const, id: skill.name })),
    ];
    return {
      agentId: assembly.agent.agentId, displayName: assembly.agent.displayName, instructions: assembly.agent.instructions,
      serviceProfile: assembly.agent.serviceProfile, model: assembly.model, thinkingEffort: assembly.agent.thinkingEffort,
      backupModel: assembly.backupModel,
      limits: assembly.agent.limits, skills: assembly.skills.map(skill => ({ name: skill.name, digest: skill.digest, available: skill.directory !== null })),
      mcp: assembly.mcp, missing, knowledgeBases, knowledgeAvailable,
    };
  }

  async create(ownerAccountId: string, input: { agentId: string; knowledgeKbIds?: readonly string[] | undefined; note?: string | undefined }): Promise<AgentExportView> {
    const owner = this.#options.registry.accounts().getUser(ownerAccountId);
    if (owner === null || !owner.enabled) throw new AgentExportError(403, "owner_disabled", "The account is not enabled.");
    const note = (input.note ?? "").trim();
    if (note.length > MAX_NOTE) throw new AgentExportError(400, "invalid_request", "The note is too long.");
    const kbIds = input.knowledgeKbIds === undefined ? [] : [...new Set(input.knowledgeKbIds)];
    if (kbIds.some(id => typeof id !== "string")) throw new AgentExportError(400, "invalid_request", "knowledgeKbIds must be knowledge base ids.");
    const store = this.#options.registry.agentExports();
    const active = store.listByOwner(ownerAccountId).filter(record => record.state === "submitted").length;
    if (active >= MAX_ACTIVE_EXPORTS_PER_OWNER) throw new AgentExportError(409, "too_many_exports", "Too many exports are waiting for the operator; withdraw some first.");

    const assembly = this.#assemble(ownerAccountId, input.agentId);
    const exportId = randomUUID();
    const stage = this.#packageDirectory(exportId, true);
    let shareId: string | null = null;
    try {
      const skills: AgentExportSnapshot["skills"] = [];
      for (const skill of assembly.skills) {
        if (skill.directory === null) { skills.push({ name: skill.name, digest: skill.digest, archive: null }); continue; }
        const archive = `skills/${skill.name}.zip`;
        mkdirSync(join(stage, "skills"), { recursive: true, mode: 0o700 });
        writeFileSync(join(stage, archive), buildZip(packageEntries(skill.directory, skill.name)), { flag: "wx", mode: 0o600 });
        skills.push({ name: skill.name, digest: skill.digest, archive });
      }
      let knowledge: AgentExportSnapshot["knowledge"] = [];
      if (kbIds.length > 0) {
        const share = await this.#options.knowledgeShares.create(ownerAccountId, {
          kbIds, audience: { kind: "platform" }, label: `Agent export: ${assembly.agent.displayName}`.slice(0, 200),
        });
        shareId = share.shareId;
        knowledge = share.kbIds.map(kbId => ({ kbId, ref: `s:${share.shareId}/${kbId}` }));
      }
      const createdAt = this.#now();
      const snapshot: AgentExportSnapshot = {
        schema: AGENT_EXPORT_SCHEMA_ID, exportId, sourceAgentId: assembly.agent.agentId, sourceRevision: assembly.agent.revision,
        displayName: assembly.agent.displayName, createdAt, note, instructions: assembly.agent.instructions,
        serviceProfile: assembly.agent.serviceProfile, model: assembly.model,
        backupModel: assembly.backupModel,
        thinkingEffort: assembly.agent.thinkingEffort, limits: assembly.agent.limits, skills, mcp: assembly.mcp, knowledge,
      };
      snapshotSchema.parse(snapshot);
      writeFileSync(join(stage, "snapshot.json"), `${JSON.stringify(snapshot, null, 2)}\n`, { flag: "wx", mode: 0o600 });
      const final = this.#packageDirectory(exportId, false);
      renameSync(stage, final);
      try {
        store.create({
          exportId, ownerAccountId, sourceAgentId: assembly.agent.agentId, displayName: assembly.agent.displayName, note,
          knowledgeShareId: shareId, snapshotPath: `agent-exports/${exportId}/snapshot.json`, now: createdAt,
        });
      } catch (error) { rmSync(final, { recursive: true, force: true }); throw error; }
      return this.#view(store.get(exportId)!);
    } catch (error) {
      rmSync(stage, { recursive: true, force: true });
      if (shareId !== null) { try { await this.#options.knowledgeShares.withdraw(ownerAccountId, shareId); } catch { /* the reconcile loop retries */ } }
      throw error;
    }
  }

  list(ownerAccountId: string): AgentExportView[] {
    return this.#options.registry.agentExports().listByOwner(ownerAccountId).slice(0, LIST_CAP).map(record => this.#view(record));
  }

  /** The owner takes a submitted export back; its KnowledgeShare is withdrawn with it. Imported exports stay (the share is managed on its own). */
  async withdraw(ownerAccountId: string, exportId: string): Promise<AgentExportView | null> {
    const store = this.#options.registry.agentExports();
    const record = store.get(exportId);
    if (record === null || record.ownerAccountId !== ownerAccountId) return null;
    if (record.state === "withdrawn") return this.#view(record);
    if (record.state !== "submitted") throw new AgentExportError(409, "invalid_state", record.state === "imported" ? "The operator already imported this export; withdraw its knowledge share from the sharing page." : "The operator rejected this export.");
    if (!store.transition(exportId, "submitted", "withdrawn", { now: this.#now() })) throw new AgentExportError(409, "invalid_state", "The export changed state; reload and retry.");
    await this.#withdrawShare(record);
    return this.#view(store.get(exportId)!);
  }

  // -- operator ------------------------------------------------------------------------------------------------

  listSubmitted(state?: AgentExportState): AgentExportView[] {
    return this.#options.registry.agentExports().list(state).slice(0, LIST_CAP).map(record => this.#view(record));
  }

  get(exportId: string): AgentExportView | null {
    const record = this.#options.registry.agentExports().get(exportId);
    return record === null ? null : this.#view(record);
  }

  /** Model ids the importer may pick for a `model_missing` export (platform catalog plus the platform default). */
  platformModels(): string[] {
    let ids: readonly string[] = [];
    try { ids = this.#options.platformModelIds?.() ?? []; } catch { ids = []; }
    return [PLATFORM_DEFAULT_MODEL_ID, ...ids.filter(id => id !== PLATFORM_DEFAULT_MODEL_ID)];
  }

  async reject(exportId: string, reason?: string): Promise<AgentExportView> {
    const store = this.#options.registry.agentExports();
    const record = store.get(exportId);
    if (record === null) throw new AgentExportError(404, "not_found", "Agent export not found.");
    const text = (reason ?? "").trim().slice(0, MAX_NOTE);
    if (!store.transition(exportId, "submitted", "rejected", { now: this.#now(), reason: text })) {
      throw new AgentExportError(409, "invalid_state", `The export is ${record.state}; only a submitted export can be rejected.`);
    }
    await this.#withdrawShare(record);
    return this.#view(store.get(exportId)!);
  }

  /**
   * Imports a submitted export as a platform Agent. Synchronous on purpose: nothing interleaves between the state check
   * and the state change. Every step that fails removes what the earlier steps created.
   */
  import(exportId: string, input: { modelId?: string | undefined; backupModelId?: string | null | undefined; displayName?: string | undefined } = {}): AgentImportResult {
    const store = this.#options.registry.agentExports();
    const record = store.get(exportId);
    if (record === null) throw new AgentExportError(404, "not_found", "Agent export not found.");
    if (record.state !== "submitted") throw new AgentExportError(409, "invalid_state", `The export is ${record.state}; only a submitted export can be imported.`);
    const snapshot = this.#readSnapshot(record);
    const modelId = this.#chooseModel(snapshot, input.modelId);
    const backupModelId = this.#chooseBackup(snapshot, input.backupModelId);
    if (backupModelId !== null && backupModelId === modelId) throw new AgentExportError(400, "backup_model_invalid", "The backup must differ from the primary model.");
    const displayName = (input.displayName ?? snapshot.displayName).trim();
    if (displayName === "" || displayName.length > 120) throw new AgentExportError(400, "invalid_request", "displayName must be 1-120 characters.");
    if (snapshot.skills.some(skill => skill.archive === null)) throw new AgentExportError(409, "skill_missing", "The export lacks a skill package; ask the owner to export again.");
    for (const entry of snapshot.knowledge) {
      const shareId = /^s:([^/]+)\//u.exec(entry.ref)?.[1];
      if (shareId === undefined || !this.#options.credentials.listKnowledgeShares().has(shareId)) {
        throw new AgentExportError(409, "knowledge_unavailable", "The owner's knowledge share is no longer active.");
      }
    }
    const directory = this.#packageDirectory(record.exportId, false);
    const paths = this.#options.paths;
    const createdServers: string[] = [];
    let agentId: string | null = null;
    const staging = join(directory, `.stage-${randomUUID()}`);
    try {
      const mcp: AgentImportResult["mcp"] = [];
      const platformServers = readSettings(paths).mcpServers;
      for (const server of snapshot.mcp) {
        const existing = platformServers.find(item => item.serverId === server.serverId);
        if (existing !== undefined && existing.transport === "streamable-http" && existing.url === server.url) {
          mcp.push({ serverId: server.serverId, platformServerId: existing.serverId, created: false, credentialState: server.credentialState });
          continue;
        }
        // The same id with another URL is another service: never attach the importer's server to this Agent by accident.
        const platformServerId = existing === undefined ? server.serverId : `${server.serverId.slice(0, 55)}-x${record.exportId.slice(0, 6)}`;
        addMcpServer(paths, this.#options.credentials, {
          serverId: platformServerId, label: server.label, url: server.url, auth: server.auth as never, readOnly: server.readOnly,
          timeoutMs: server.timeoutMs, ...(server.tools === undefined ? {} : { tools: server.tools }),
          ...(server.secretHeaderNames.length === 0 ? {} : { secretHeaderNames: [...server.secretHeaderNames] }),
        });
        createdServers.push(platformServerId);
        mcp.push({ serverId: server.serverId, platformServerId, created: true, credentialState: server.credentialState });
      }
      const agent = this.#options.admin.createAgent({
        displayName, serviceProfile: snapshot.serviceProfile, instructions: snapshot.instructions, modelId,
        backupModelId,
        thinkingEffort: snapshot.thinkingEffort as never, limits: snapshot.limits,
        knowloomKbs: snapshot.knowledge.map(entry => entry.ref), mcpServers: mcp.map(item => item.platformServerId),
      });
      agentId = agent.agentId;
      const installed: Array<{ name: string; digest: string }> = [];
      if (snapshot.skills.length > 0) {
        const store = new AgentSkillStore(paths.root);
        mkdirSync(staging, { recursive: true, mode: 0o700 });
        for (const skill of snapshot.skills) {
          const stageDir = join(staging, skill.name);
          try { extractSkillArchive(this.#archivePath(directory, skill.archive!), stageDir); }
          catch (error) { throw new AgentExportError(409, "skill_archive_invalid", error instanceof SkillArchiveError ? error.message : "A skill archive could not be read."); }
          const prepared = store.stage(agentId, stageDir, { name: skill.name });
          if (prepared.digest !== skill.digest) throw new AgentExportError(409, "skill_digest_mismatch", `Skill ${skill.name} does not match its recorded digest.`);
          store.installPrepared(agentId, prepared, { source: `agent-export:${record.exportId}` });
          installed.push({ name: skill.name, digest: skill.digest });
        }
        this.#options.admin.updateAgent(agentId, this.#options.admin.agent(agentId).revision, { skills: installed });
      }
      if (!store.transition(exportId, "submitted", "imported", { now: this.#now(), platformAgentId: agentId })) {
        throw new AgentExportError(409, "invalid_state", "The export changed state during import.");
      }
      return {
        export: this.#view(store.get(exportId)!), agent: { agentId, displayName, modelId }, skills: installed, mcp,
        knowledgeRefs: snapshot.knowledge.map(entry => entry.ref),
      };
    } catch (error) {
      this.#rollback(agentId, createdServers);
      throw error;
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }

  // -- internals -----------------------------------------------------------------------------------------------

  #rollback(agentId: string | null, servers: readonly string[]): void {
    if (agentId !== null) removeCreatedAgent(this.#options.admin, this.#options.paths.root, agentId);
    for (const serverId of servers) {
      try { removeMcpServer(this.#options.paths, this.#options.credentials, serverId); } catch { /* best effort */ }
    }
  }

  #chooseModel(snapshot: AgentExportSnapshot, override: string | undefined): string {
    if (override !== undefined) {
      if (!this.platformModels().includes(override)) throw new AgentExportError(400, "model_invalid", "modelId is not a platform model.");
      return override;
    }
    const resolved = snapshot.model.resolved;
    if (resolved.kind === "model_missing") {
      throw new AgentExportError(400, "model_required", "The source model is private to its owner; choose a platform model (modelId) to import this Agent.");
    }
    return resolved.modelId;
  }

  #chooseBackup(snapshot: AgentExportSnapshot, override: string | null | undefined): string | null {
    if (override === null) return null;
    if (override !== undefined) {
      if (!this.platformModels().includes(override)) throw new AgentExportError(400, "backup_model_invalid", "Choose an available platform backup model.");
      return override;
    }
    const backup = snapshot.backupModel;
    if (backup === null) return null;
    if (backup.resolved.kind === "model_missing" || !this.platformModels().includes(backup.resolved.modelId)) throw new AgentExportError(400, "backup_model_required", "Choose a platform backup model or explicitly disable the backup.");
    return backup.resolved.modelId;
  }

  async #withdrawShare(record: AgentExportRecord): Promise<void> {
    if (record.knowledgeShareId === null) return;
    try { await this.#options.knowledgeShares.withdraw(record.ownerAccountId, record.knowledgeShareId); }
    catch (error) { if (!(error instanceof KnowledgeShareError)) throw error; }
  }

  async #listOwnKbs(ownerAccountId: string): Promise<Array<{ kbId: string; name: string }>> {
    if (this.#options.listOwnKbs !== undefined) return await this.#options.listOwnKbs(ownerAccountId);
    return await listOwnKnowledgeBases(this.#options.paths, ownerAccountId);
  }

  #assemble(ownerAccountId: string, agentId: string) {
    return assembleAgent({
      paths: this.#options.paths, ...(this.#options.resolveModel === undefined ? {} : { resolveModel: this.#options.resolveModel }),
      ...(this.#options.loadAgent === undefined ? {} : { loadAgent: this.#options.loadAgent }),
    }, ownerAccountId, agentId);
  }

  /** `agent-exports/` under the canonical data root, a real directory; the id is validated before it becomes a path component. */
  #packageDirectory(exportId: string, stage: boolean): string {
    if (!EXPORT_ID.test(exportId)) throw new AgentExportError(400, "invalid_request", "Invalid export id.");
    const root = realpathSync(this.#options.paths.root);
    const parent = join(root, "agent-exports");
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const info = lstatSync(parent);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new AgentExportError(500, "unsafe_path", "The export directory is not a plain directory.");
    chmodSync(parent, 0o700);
    const directory = join(parent, stage ? `.stage-${exportId}` : exportId);
    if (stage) mkdirSync(directory, { mode: 0o700 });
    return directory;
  }

  #archivePath(directory: string, archive: string): string {
    const path = join(directory, archive);
    const info = lstatSync(path);
    if (info.isSymbolicLink() || !info.isFile()) throw new AgentExportError(409, "skill_archive_invalid", "A skill archive is not a plain file.");
    return path;
  }

  #readSnapshot(record: AgentExportRecord): AgentExportSnapshot {
    const directory = this.#packageDirectory(record.exportId, false);
    const info = lstatSync(directory);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new AgentExportError(409, "package_unreadable", "The export package is unavailable.");
    const file = join(directory, "snapshot.json");
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_SNAPSHOT_BYTES) throw new AgentExportError(409, "package_unreadable", "The export package is unavailable.");
    const parsed = snapshotSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (!parsed.success || parsed.data.exportId !== record.exportId) throw new AgentExportError(409, "package_unreadable", "The export package is invalid.");
    return parsed.data;
  }

  #view(record: AgentExportRecord): AgentExportView {
    let snapshot: AgentExportSnapshot | null = null;
    try { snapshot = this.#readSnapshot(record); } catch { snapshot = null; }
    const owner = this.#options.registry.accounts().getUser(record.ownerAccountId);
    return {
      exportId: record.exportId, ownerAccountId: record.ownerAccountId, ownerName: owner === null ? null : owner.username,
      sourceAgentId: record.sourceAgentId, displayName: record.displayName, state: record.state, note: record.note, reason: record.reason,
      createdAt: record.createdAt, updatedAt: record.updatedAt, platformAgentId: record.platformAgentId, knowledgeShareId: record.knowledgeShareId,
      model: snapshot?.model ?? null,
      backupModel: snapshot?.backupModel ?? null,
      skills: snapshot?.skills.map(skill => ({ name: skill.name, digest: skill.digest, archived: skill.archive !== null })) ?? [],
      mcp: snapshot?.mcp.map(server => ({ serverId: server.serverId, label: server.label, url: server.url, authKind: server.authKind, readOnly: server.readOnly, credentialState: server.credentialState })) ?? [],
      knowledge: snapshot?.knowledge ?? [], missing: snapshot === null ? [] : missingOf(snapshot), readable: snapshot !== null,
    };
  }
}

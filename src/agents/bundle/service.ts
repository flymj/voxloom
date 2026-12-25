/**
 * The root-side service of the portable Agent bundle: export an owned Agent, preview a bundle, import it as a NEW Agent
 * of the caller's own account. Tenant writes (Agent, skills) go through the internal tenant tool, so they run in the
 * account's worker when there is a worker pool and in-process otherwise; the root writes only what the root already
 * writes for an account (its MCP server settings, its personal-memory stores).
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { prepareAccountTenant } from "../../accounts/tenant-layout.ts";
import { resolveDispatchModel } from "../../accounts/personal-tools/agent-run.ts";
import { BUILD_INFO } from "../../build-info.ts";
import type { VoxLoomPaths } from "../../config/paths.ts";
import { PLATFORM_DEFAULT_MODEL_ID } from "../../config/managed-model-selection.ts";
import { readSettings } from "../../config/settings.ts";
import type { McpPrincipal, ToolOutcome } from "../../control/catalog.ts";
import { parseKbRef } from "../../knowledge/kb-ref.ts";
import type { MemoryService } from "../../memory/memory-service.ts";
import { addMcpServer, removeMcpServer } from "../../mcp/servers.ts";
import { Registry } from "../../storage/registry.ts";
import type { TransferLink, TransferStore } from "../../accounts/personal-tools/transfer-store.ts";
import { CredentialStore } from "../../secrets/credential-store.ts";
import { AgentExportError, assembleAgent, buildZip, defaultResolveModel, packageEntries, type ModelResolution } from "../agent-export.ts";
import { BUNDLE_EXTENSION, BundleError, buildBundle, readBundle, type BundleAgent, type KnowledgeMode, type MemoryMode, type VerifiedBundle } from "./format.ts";
import { describeKnowledge, type KnowledgeSources } from "./knowledge.ts";
import { exportMemoryRecords, importMemoryRecords, type MemoryImportReport } from "./memory.ts";
import { IMPORT_TOOL, STAGING_DIRECTORY } from "./tenant-import.ts";

/** A failure the HTTP layer maps onto the closed Agent API code set. */
export class BundleServiceError extends Error {
  constructor(readonly code: "not_found" | "invalid_request" | "unavailable" | "confirmation_required" | "confirmation_mismatch" | "internal_error", message: string, readonly toolCode?: string) {
    super(message); this.name = "BundleServiceError";
  }
}

export const INTEGRITY_NOTE = "sha256-pinned, unsigned";

export interface BundleServiceDeps {
  /** The platform paths. */
  paths: VoxLoomPaths;
  /** Runs the internal tenant tool for the caller's own account (worker or in-process). */
  tenantImport(principal: McpPrincipal, args: Record<string, unknown>): Promise<ToolOutcome>;
  /** Null when the `personal-memory` feature is off. */
  memory(): MemoryService | null;
  knowledge: KnowledgeSources;
  /** Where the account keeps what it took over from another engine; absent: {@link AgentBundleService.transfer} is refused. */
  transfers?(): Pick<TransferStore, "agent" | "setAgent" | "memorySeen" | "markMemories" | "link" | "unlink" | "links" | "baseline" | "setBaseline">;
  /** Whether the Agent has conversations in this account. */
  agentUsed?(accountId: string, agentId: string): boolean;
  now?: () => number;
  newId?: () => string;
  /** Test seams. */
  resolveModel?: (accountId: string, modelId: string) => ModelResolution;
  platformDefaultAvailable?: (accountId: string) => boolean;
}

export interface ImportOptions {
  /** A model id to use instead of the bundle's. */
  model?: string | undefined;
  /** Bundle knowledge index -> the importer's local KB reference. */
  knowledge?: Readonly<Record<number, string>> | undefined;
}

export interface PlanWarning { code: string; [key: string]: unknown }
export interface BundlePlan {
  agent: { displayName: string };
  skills: Array<{ name: string; digest: string }>;
  mcpServers: Array<{ serverId: string; url: string; credentialState: "none" | "credential_missing"; readOnly: boolean; localServerId: string; action: "create" | "reuse" | "rename" }>;
  model: { requested: string; effective: string; resolution: "same" | "substituted" | "override"; backup: string | null };
  memory: { records: number; layers: { agent: number; person: number } } | null;
  knowledge: Array<{ index: number; name: string; source: string; state: "knowledge_missing" | "mapped"; ref?: string }>;
  warnings: PlanWarning[];
  integrity: typeof INTEGRITY_NOTE;
  confirm: string;
}

export interface ImportResult {
  agent: { ownerAccountId: string; agentId: string; ref: string; name: string; revision: number };
  skills: Array<{ name: string; digest: string }>;
  mcpServers: Array<{ serverId: string; localServerId: string; created: boolean; credentialState: "none" | "credential_missing" }>;
  model: BundlePlan["model"];
  memory: MemoryImportReport | null;
  knowledge: BundlePlan["knowledge"];
  warnings: PlanWarning[];
}

const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) =>
  item !== null && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);

/** A query-carried token must not travel: the URL keeps scheme, host and path only, and the server then needs its credential again. */
function portableUrl(url: string): { url: string; stripped: boolean } {
  try {
    const parsed = new URL(url);
    if (parsed.search === "" && parsed.username === "" && parsed.password === "" && parsed.hash === "") return { url, stripped: false };
    return { url: `${parsed.protocol}//${parsed.host}${parsed.pathname}`, stripped: true };
  } catch { return { url, stripped: false }; }
}

const safeFilename = (name: string): string => `${name.replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^[.-]+|-+$/gu, "").slice(0, 60) || "agent"}${BUNDLE_EXTENSION}`;

export class AgentBundleService {
  readonly #deps: BundleServiceDeps;
  readonly #now: () => number;
  readonly #newId: () => string;
  /** One transfer at a time per account: two at once would both see "not here yet". */
  readonly #transferring = new Map<string, Promise<TransferResult>>();

  constructor(deps: BundleServiceDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#newId = deps.newId ?? randomUUID;
  }

  /** Verifies untrusted bytes; the one place a bundle becomes data. */
  verify(bytes: Uint8Array): VerifiedBundle {
    try { return readBundle(bytes); } catch (error) {
      if (error instanceof BundleError) throw error;
      throw new BundleServiceError("invalid_request", "bundle_invalid: The bundle could not be read.");
    }
  }

  // ---- export ---------------------------------------------------------------------------------------------------

  async export(accountId: string, agentId: string, options: { memory?: MemoryMode; knowledge?: KnowledgeMode } = {}): Promise<{ bytes: Uint8Array; bundleId: string; sha256: string; filename: string }> {
    const memoryMode = options.memory ?? "none";
    const knowledgeMode = options.knowledge ?? "none";
    let assembly: ReturnType<typeof assembleAgent>;
    try {
      assembly = assembleAgent({ paths: this.#deps.paths, ...(this.#deps.resolveModel === undefined ? {} : { resolveModel: this.#deps.resolveModel }) }, accountId, agentId);
    } catch (error) {
      if (error instanceof AgentExportError) {
        throw new BundleServiceError(error.code === "not_found" ? "not_found" : error.code === "unavailable" ? "unavailable" : "invalid_request", error.message);
      }
      throw error;
    }
    const skills = new Map<string, Uint8Array>();
    const skillRefs: BundleAgent["skills"] = [];
    for (const skill of assembly.skills) {
      if (skill.directory === null) throw new BundleServiceError("unavailable", `The installed snapshot of skill ${skill.name} is not available, so the Agent cannot be exported.`);
      try { skills.set(skill.name, buildZip(packageEntries(skill.directory, skill.name))); } catch { throw new BundleServiceError("unavailable", `Skill ${skill.name} could not be packaged.`); }
      skillRefs.push({ name: skill.name, digest: skill.digest, archive: `skills/${skill.name}.zip` });
    }
    let memory: { records: ReturnType<typeof exportMemoryRecords>["records"]; skipped: number } = { records: [], skipped: 0 };
    if (memoryMode !== "none") {
      const service = this.#deps.memory();
      if (service === null) throw new BundleServiceError("unavailable", "Personal memory is not enabled on this installation.", "memory_disabled");
      memory = exportMemoryRecords(service, { accountId, agentId }, memoryMode);
      // What leaves may come back with a copy of this Agent, after the person changed or deleted it here. It is not new then.
      this.#deps.transfers?.().markMemories(accountId, memory.records.map(record => memoryKey(agentId, record)));
    }
    let bases: Awaited<ReturnType<typeof describeKnowledge>>["bases"] = [];
    if (knowledgeMode === "describe") bases = (await describeKnowledge(this.#deps.knowledge, accountId, assembly.agent.knowloomKbs)).bases;
    const agent: BundleAgent = {
      displayName: assembly.agent.displayName, instructions: assembly.agent.instructions, serviceProfile: assembly.agent.serviceProfile,
      model: assembly.model, backupModel: assembly.backupModel, thinkingEffort: assembly.agent.thinkingEffort, limits: assembly.agent.limits,
      skills: skillRefs,
      mcp: assembly.mcp.map(server => {
        const portable = portableUrl(server.url);
        return portable.stripped ? { ...server, url: portable.url, credentialState: "credential_missing" as const } : server;
      }),
      discloseKnowledgeSources: assembly.agent.discloseKnowledgeSources, discloseCodePaths: assembly.agent.discloseCodePaths, dreamTime: assembly.agent.dreamTime,
    };
    const built = buildBundle({
      bundleId: this.#newId(), createdAt: this.#now(), producerVersion: BUILD_INFO.version, sourceRevision: assembly.agent.revision, agent, skills,
      memory: { mode: memoryMode, records: memory.records, skipped: memory.skipped }, knowledge: { mode: knowledgeMode, bases },
    });
    return { ...built, filename: safeFilename(agent.displayName) };
  }

  // ---- plan -----------------------------------------------------------------------------------------------------

  #resolveModel(accountId: string, modelId: string): ModelResolution {
    return (this.#deps.resolveModel ?? ((account, model) => defaultResolveModel(this.#deps.paths, account, model)))(accountId, modelId);
  }
  #defaultAvailable(accountId: string): boolean {
    if (this.#deps.platformDefaultAvailable !== undefined) return this.#deps.platformDefaultAvailable(accountId);
    try { resolveDispatchModel(this.#deps.paths, accountId, PLATFORM_DEFAULT_MODEL_ID); return true; } catch { return false; }
  }

  /** Pure over (bundle, this installation's state, the options): recomputed at import time and compared through `confirm`. */
  async plan(accountId: string, bundle: VerifiedBundle, options: ImportOptions = {}): Promise<BundlePlan> {
    const warnings: PlanWarning[] = [];
    const requested = bundle.agent.model.modelId;
    let effective: string;
    let resolution: BundlePlan["model"]["resolution"];
    if (options.model !== undefined) {
      if (this.#resolveModel(accountId, options.model).kind === "model_missing") throw new BundleServiceError("invalid_request", "model is not available to this account.");
      effective = options.model; resolution = "override";
    } else if (this.#resolveModel(accountId, requested).kind !== "model_missing") {
      effective = requested; resolution = "same";
    } else {
      if (!this.#defaultAvailable(accountId)) throw new BundleServiceError("invalid_request", `The model ${requested} is not available here and no platform default model is; pass model.`, "model_missing");
      effective = PLATFORM_DEFAULT_MODEL_ID; resolution = "substituted";
      warnings.push({ code: "model_substituted", requested, effective });
    }
    let backup: string | null = null;
    if (bundle.agent.backupModel !== null) {
      const wanted = bundle.agent.backupModel.modelId;
      if (wanted !== effective && this.#resolveModel(accountId, wanted).kind !== "model_missing") backup = wanted;
      else warnings.push({ code: "backup_model_dropped", requested: wanted });
    }

    const tenant = prepareAccountTenant(this.#deps.paths, accountId).paths;
    const existing = readSettings(tenant).mcpServers;
    const mcpServers: BundlePlan["mcpServers"] = bundle.agent.mcp.map(server => {
      const same = existing.find(item => item.serverId === server.serverId);
      let localServerId = server.serverId;
      let action: "create" | "reuse" | "rename" = "create";
      if (same !== undefined) {
        if (same.transport === "streamable-http" && same.url === server.url) action = "reuse";
        else {
          // The same id with another URL is another service: never attach the importer's server to this Agent by accident.
          localServerId = `${server.serverId.slice(0, 55)}-x${bundle.manifest.bundleId.slice(0, 6)}`;
          const renamed = existing.find(item => item.serverId === localServerId);
          action = renamed !== undefined && renamed.transport === "streamable-http" && renamed.url === server.url ? "reuse" : "rename";
        }
      }
      if (server.credentialState === "credential_missing") warnings.push({ code: "credential_missing", serverId: server.serverId });
      return { serverId: server.serverId, url: server.url, credentialState: server.credentialState, readOnly: server.readOnly, localServerId, action };
    });

    const mapping = options.knowledge ?? {};
    const bases = bundle.knowledge ?? [];
    for (const key of Object.keys(mapping)) {
      const index = Number(key);
      if (!Number.isInteger(index) || index < 0 || index >= bases.length) throw new BundleServiceError("invalid_request", `kb.${key} does not name a knowledge description of this bundle.`);
    }
    const refs = Object.values(mapping);
    if (refs.some(ref => parseKbRef(ref) === null) || new Set(refs).size !== refs.length) throw new BundleServiceError("invalid_request", "A knowledge mapping is not a valid, distinct knowledge reference.");
    if (refs.some(ref => parseKbRef(ref)!.sourceId === "self")) {
      let own: Set<string> | null = null;
      // An empty or unavailable listing (no knowledge service here) cannot disprove a reference, so it is not checked against it.
      try { const listed = (await this.#deps.knowledge.listOwnKbs(accountId)).map(kb => kb.kbId); own = listed.length === 0 ? null : new Set(listed); } catch { own = null; }
      if (own !== null && refs.some(ref => parseKbRef(ref)!.sourceId === "self" && !own!.has(ref))) throw new BundleServiceError("invalid_request", "A knowledge mapping names a knowledge base this account does not have.");
    }
    const knowledge: BundlePlan["knowledge"] = bases.map((base, index) => {
      const ref = mapping[index];
      if (ref === undefined) warnings.push({ code: "knowledge_missing", index, name: base.name });
      return { index, name: base.name, source: base.source, state: ref === undefined ? "knowledge_missing" as const : "mapped" as const, ...(ref === undefined ? {} : { ref }) };
    });

    let memory: BundlePlan["memory"] = null;
    if (bundle.memory !== null) {
      memory = { records: bundle.memory.length, layers: { agent: bundle.memory.filter(r => r.layer === "agent").length, person: bundle.memory.filter(r => r.layer === "person").length } };
      if (this.#deps.memory() === null) warnings.push({ code: "memory_skipped_feature_disabled" });
    }

    const body: Omit<BundlePlan, "confirm"> = {
      agent: { displayName: bundle.agent.displayName },
      skills: bundle.agent.skills.map(skill => ({ name: skill.name, digest: skill.digest })),
      mcpServers, model: { requested, effective, resolution, backup }, memory, knowledge, warnings, integrity: INTEGRITY_NOTE,
    };
    const confirm = createHash("sha256").update(canonical({ plan: body, account: accountId })).update("\n").update(bundle.sha256).digest("hex");
    return { ...body, confirm };
  }

  async preview(accountId: string, bytes: Uint8Array, options: ImportOptions = {}): Promise<BundlePlan> {
    return await this.plan(accountId, this.verify(bytes), options);
  }

  // ---- import ---------------------------------------------------------------------------------------------------

  async import(principal: McpPrincipal, bytes: Uint8Array, options: ImportOptions & { confirm?: string | undefined } = {}): Promise<ImportResult> {
    const accountId = principal.userId;
    const bundle = this.verify(bytes);
    const plan = await this.plan(accountId, bundle, options);
    if (options.confirm === undefined) throw new BundleServiceError("confirmation_required", "Preview the bundle and send its confirm value to import it.");
    if (options.confirm !== plan.confirm) throw new BundleServiceError("confirmation_mismatch", "The bundle or this installation changed since the preview, or the options differ; preview again.");
    const imported = await this.#create(principal, bundle, bytes, plan);
    // A memory failure never undoes the Agent: the new Agent is complete and the report says what did not arrive.
    return bundle.memory === null ? imported : { ...imported, memory: this.#remember(accountId, imported.agent.agentId, bundle.manifest.bundleId, bundle.memory) };
  }

  #remember(accountId: string, agentId: string, bundleId: string, records: NonNullable<VerifiedBundle["memory"]>, ownTransfer = false): MemoryImportReport {
    try { return importMemoryRecords(this.#deps.memory(), { accountId, agentId, bundleId, records, now: this.#now(), ownTransfer }); }
    catch { return { state: "failed", created: 0, active: 0, pending: 0, alreadyPresent: 0, refused: [] }; }
  }

  /** Creates the planned Agent with its skills and MCP servers, or nothing. Its memory is the caller's. */
  async #create(principal: McpPrincipal, bundle: VerifiedBundle, bytes: Uint8Array, plan: BundlePlan, transfer?: { agentId: string; displayName: string; discard: string | null; update?: number }): Promise<ImportResult> {
    const accountId = principal.userId;
    const tenant = prepareAccountTenant(this.#deps.paths, accountId);
    const stageDir = join(tenant.temporary, STAGING_DIRECTORY, randomUUID());
    const createdServers: string[] = [];
    const credentials = CredentialStore.open(tenant.paths.credentialsFile);
    const removeServers = (): void => { for (const id of createdServers) { try { removeMcpServer(tenant.paths, credentials, id); } catch { /* best effort */ } } };
    try {
      mkdirSync(stageDir, { recursive: true, mode: 0o700 });
      const staged = join(stageDir, "bundle.vxagent");
      writeFileSync(staged, bytes, { flag: "wx", mode: 0o600 });

      const byId = new Map(bundle.agent.mcp.map(server => [server.serverId, server]));
      for (const entry of plan.mcpServers) {
        if (entry.action === "reuse") continue;
        const server = byId.get(entry.serverId)!;
        try {
          addMcpServer(tenant.paths, credentials, {
            serverId: entry.localServerId, label: server.label, url: server.url, auth: server.auth as never, readOnly: server.readOnly, timeoutMs: server.timeoutMs,
            ...(server.tools === undefined ? {} : { tools: server.tools }),
            ...(server.secretHeaderNames.length === 0 ? {} : { secretHeaderNames: [...server.secretHeaderNames] }),
          });
        } catch { removeServers(); throw new BundleServiceError("invalid_request", `The MCP server ${entry.serverId} of the bundle cannot be added here.`); }
        createdServers.push(entry.localServerId);
      }

      const outcome = await this.#deps.tenantImport(principal, {
        stagedPath: staged, bundleSha256: bundle.sha256, modelId: plan.model.effective, backupModelId: plan.model.backup,
        mcpServers: plan.mcpServers.map(server => server.localServerId),
        knowloomKbs: plan.knowledge.flatMap(base => base.ref === undefined ? [] : [base.ref]),
        ...(transfer === undefined ? {} : { transfer }),
      });
      if (outcome.isError) {
        removeServers();
        const code = (outcome.payload as { code?: unknown }).code;
        if (code === "account_service_unavailable") throw new BundleServiceError("unavailable", "The account service is unavailable.");
        if (typeof code === "string" && (code.startsWith("bundle_") || code.startsWith("skill_") || code === "knowledge_ref_invalid" || code === "invalid_arguments")) {
          throw new BundleServiceError("invalid_request", `${code}: ${String((outcome.payload as { message?: unknown }).message ?? "The bundle could not be imported.")}`);
        }
        throw new BundleServiceError("internal_error", "The Agent could not be imported.");
      }
      const created = outcome.payload as { agentId: string; revision: number; name: string; skills: Array<{ name: string; digest: string }> };

      return {
        agent: { ownerAccountId: accountId, agentId: created.agentId, ref: `${accountId}/${created.agentId}`, name: created.name, revision: created.revision },
        skills: created.skills,
        mcpServers: plan.mcpServers.map(server => ({ serverId: server.serverId, localServerId: server.localServerId, created: server.action !== "reuse", credentialState: server.credentialState })),
        model: plan.model, memory: null, knowledge: plan.knowledge, warnings: plan.warnings,
      };
    } catch (error) {
      if (error instanceof BundleServiceError) throw error;
      removeServers();
      throw error;
    } finally {
      try { rmSync(stageDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }

  // ---- transfer: the same person's Agent, from their other engine ---------------------------------------------------

  /**
   * Takes over an Agent of the same person's other VoxLoom, once: a second call finds it again and only adds memories it has not brought
   * before, so what the person changed or deleted here since then stays. The Agent never replaces another; one with a name that is
   * already used here gets the name of the computer behind it. With `update` an Agent that a transfer made also takes over what was changed
   * at the source since, as long as nobody changed it here.
   */
  async transfer(principal: McpPrincipal, bytes: Uint8Array, from: { accountId: string; agentId: string; label: string }, options: { model?: string | undefined; update?: boolean } = {}): Promise<TransferResult> {
    const accountId = principal.userId;
    if (this.#deps.transfers === undefined) throw new BundleServiceError("unavailable", "Taking over Agents is unavailable in this deployment.");
    if (from.accountId === accountId) throw new BundleServiceError("invalid_request", "This Agent already belongs to this account.");
    const earlier = this.#transferring.get(accountId) ?? Promise.resolve();
    const work = earlier.catch(() => {}).then(() => this.#transferOne(principal, bytes, from, options));
    this.#transferring.set(accountId, work);
    try { return await work; } finally { if (this.#transferring.get(accountId) === work) this.#transferring.delete(accountId); }
  }

  async #transferOne(principal: McpPrincipal, bytes: Uint8Array, from: { accountId: string; agentId: string; label: string }, options: { model?: string | undefined; update?: boolean }): Promise<TransferResult> {
    const accountId = principal.userId;
    const store = this.#deps.transfers!();
    const bundle = this.verify(bytes);
    const known = store.agent(accountId, from);
    const agents = this.#agentsOf(accountId);
    const present = known === null ? undefined : agents.find(agent => agent.agentId === known.agentId);
    let result: Omit<TransferResult, "memory">;
    // An attempt that stopped halfway is made again, unless the person already talks to what it left.
    if (known !== null && present !== undefined && (known.state === "ready" || this.#deps.agentUsed?.(accountId, present.agentId) === true)) {
      result = { state: "existing", agent: { ownerAccountId: accountId, agentId: present.agentId, name: present.displayName }, model: null, knowledge: [], warnings: [] };
      if (known.state !== "ready") store.setAgent(accountId, from, { agentId: present.agentId, state: "ready" }, this.#now());
      if (options.update === true) result = await this.#updateOne(principal, bundle, bytes, present, options) ?? result;
    } else {
      // The Agent it was linked to is gone.
      store.unlink(accountId, from);
      const plan = await this.plan(accountId, bundle, { model: options.model, knowledge: await this.#sameKnowledge(accountId, bundle) });
      const agentId = this.#newId();
      // Written before the Agent: whatever an interruption leaves is known by its id and removed by the next attempt.
      store.setAgent(accountId, from, { agentId, state: "creating" }, this.#now());
      const taken = new Set(agents.filter(agent => agent.agentId !== present?.agentId).map(agent => agent.displayName));
      const created = await this.#create(principal, bundle, bytes, plan, { agentId, displayName: freeName(bundle.agent.displayName, from.label, taken), discard: present?.agentId ?? null });
      store.setAgent(accountId, from, { agentId, state: "ready" }, this.#now());
      store.setBaseline(accountId, agentId, { revision: created.agent.revision, digest: definitionDigest(bundle) });
      result = { state: "created", agent: { ownerAccountId: accountId, agentId, name: created.agent.name }, model: plan.model, knowledge: plan.knowledge, warnings: plan.warnings };
    }
    if (bundle.memory === null) return { ...result, memory: null };
    const keyOf = (record: BundleMemoryRecord): string => memoryKey(result.agent.agentId, record);
    const fresh = bundle.memory.filter(record => !store.memorySeen(accountId, keyOf(record)));
    const memory = this.#remember(accountId, result.agent.agentId, bundle.manifest.bundleId, fresh, true);
    if (memory.state === "imported") store.markMemories(accountId, fresh.map(keyOf));
    return { ...result, memory: { ...memory, alreadyPresent: memory.alreadyPresent + bundle.memory.length - fresh.length } };
  }

  /** Null: nothing changed at the source, or the Agent is not what the last transfer left. */
  async #updateOne(principal: McpPrincipal, bundle: VerifiedBundle, bytes: Uint8Array, present: { agentId: string; displayName: string; revision: number }, options: { model?: string | undefined }): Promise<Omit<TransferResult, "memory"> | null> {
    const accountId = principal.userId, store = this.#deps.transfers!(), digest = definitionDigest(bundle);
    const baseline = store.baseline(accountId, present.agentId);
    if (baseline === null || baseline.digest === digest || baseline.revision !== present.revision) return null;
    const plan = await this.plan(accountId, bundle, { model: options.model, knowledge: await this.#sameKnowledge(accountId, bundle) });
    const updated = await this.#create(principal, bundle, bytes, plan, { agentId: present.agentId, displayName: present.displayName, discard: null, update: present.revision });
    store.setBaseline(accountId, present.agentId, { revision: updated.agent.revision, digest });
    return { state: "updated", agent: { ownerAccountId: accountId, agentId: present.agentId, name: present.displayName }, model: plan.model, knowledge: plan.knowledge, warnings: plan.warnings };
  }

  /** Every Agent of the person's other engines that is also here, as far as it still is. */
  transferLinks(accountId: string): TransferLink[] {
    const own = new Set(this.#agentsOf(accountId).map(agent => agent.agentId));
    return (this.#deps.transfers?.().links(accountId) ?? []).filter(link => own.has(link.to));
  }
  /** Names an Agent of this account as the same one as an Agent of the person's other engine: what comes from there goes into it. */
  linkTransfer(accountId: string, from: { accountId: string; agentId: string }, to: string): TransferLink {
    if (this.#deps.transfers === undefined) throw new BundleServiceError("unavailable", "Taking over Agents is unavailable in this deployment.");
    if (from.accountId === accountId) throw new BundleServiceError("invalid_request", "This Agent already belongs to this account.");
    if (!this.#agentsOf(accountId).some(agent => agent.agentId === to)) throw new BundleServiceError("not_found", "Agent not found.");
    this.#deps.transfers().link(accountId, from, to);
    return { account: from.accountId, agent: from.agentId, to, linked: true };
  }

  #agentsOf(accountId: string): Array<{ agentId: string; displayName: string; revision: number }> {
    const file = prepareAccountTenant(this.#deps.paths, accountId).paths.registryDb;
    const registry = existsSync(file) ? Registry.openReadOnly(file) : null;
    // Reading "cannot be opened" as "has no Agents" would make a second copy of every one of them.
    if (registry === null && existsSync(file)) throw new BundleServiceError("unavailable", "The account Agent registry is unavailable.");
    if (registry === null) return [];
    try { return registry.listAgents().map(agent => ({ agentId: agent.agentId, displayName: agent.displayName, revision: agent.revision })); } finally { registry.close(); }
  }

  /** The bases this account has under the same id and name: the only ones that are certainly the same. */
  async #sameKnowledge(accountId: string, bundle: VerifiedBundle): Promise<Record<number, string>> {
    const bases = bundle.knowledge ?? [];
    if (bases.length === 0) return {};
    let own: Array<{ kbId: string; name: string }>;
    try { own = await this.#deps.knowledge.listOwnKbs(accountId); } catch { return {}; }
    const same = bases.flatMap((base, index) => own.some(kb => kb.kbId === base.kbId && kb.name === base.name) ? [[index, base.kbId] as const] : []);
    return Object.fromEntries(same.filter(([, ref], at) => same.findIndex(([, other]) => other === ref) === at));
  }
}

export interface TransferResult {
  /** `existing`: an earlier transfer brought it; only memories may have been added now. `updated`: its definition was brought up to date too. */
  state: "created" | "existing" | "updated";
  agent: { ownerAccountId: string; agentId: string; name: string };
  model: BundlePlan["model"] | null;
  memory: MemoryImportReport | null;
  knowledge: BundlePlan["knowledge"];
  warnings: PlanWarning[];
}

type BundleMemoryRecord = NonNullable<VerifiedBundle["memory"]>[number];
const memoryKey = (agentId: string, record: Pick<BundleMemoryRecord, "layer" | "title" | "content">): string =>
  createHash("sha256").update(JSON.stringify([record.layer === "person" ? "person" : agentId, record.title, record.content])).digest("hex");
const definitionDigest = (bundle: VerifiedBundle): string => createHash("sha256").update(canonical(bundle.agent)).digest("hex");

/** `name`, or `name（label）`, or that with a number; within the 120 characters an Agent name may have. */
export function freeName(name: string, label: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) return name;
  for (let n = 1; ; n += 1) {
    const suffix = `（${[...label].slice(0, 40).join("")}${n === 1 ? "" : ` ${n}`}）`;
    const candidate = `${name.slice(0, 120 - suffix.length).toWellFormed()}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

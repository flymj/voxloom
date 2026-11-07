import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import type { Registry } from "../storage/registry.ts";
import { WEB_ACCESS_SERVER_NAME } from "../web/access-config.ts";
import { KNOWLOOM_SERVER_NAME, knowloomMcpServerConfig, warnKnowloomMcpBounded } from "./knowloom-runtime.ts";
import { startKnowloomScopeServer, type KnowLoomScopeConnection, type KnowLoomScopeServerHandle, type KnowLoomScopeSources } from "./knowloom-scope-server.ts";
import { installationKnowledgeRefs } from "../share-source.ts";
import { isScopeKbId, isScopeServerId, type ScopeGrant } from "./scope-grants.ts";

export interface RunKnowledgeScopeIdentity {
  readonly executor: "runtime" | "aerie";
  readonly correlationId: string;
  readonly sessionScopeId: string;
  readonly agentId?: string;
  readonly revision?: number;
  /** Authorization context supplied by the application, NEVER telemetry attribution. */
  readonly installationId?: string;
}

export interface RunKnowledgeScopeRequest extends RunKnowledgeScopeIdentity {
  /** Explicit, trusted captured authority. Omitted/empty means NO knowledge grant.
   * Agent metadata and telemetry are never used to manufacture this set. */
  readonly requestedKbIds?: readonly string[];
  readonly webAccessEnabled: boolean;
}

export interface RunMcpScope {
  readonly schema_version: "flyclaw.runtime.mcp-scope.v1";
  readonly server_ids: readonly string[];
}

export interface RunMcpInventory {
  schema_version: "flyclaw.runtime.mcp-inventory.v1";
  servers: Array<{ id: string; enabled: boolean; run_scoped: boolean; status: string; available: boolean }>;
  complete: boolean;
  total: number;
}

/** Bind these two public control operations to ONE account/repository. The inventory
 * operation must return `inventory` from mcp_status({ include_inventory: true,
 * inventory_run_scoped_ids: runScopedIds }), preserving all public servers.
 * Always forward the explicit list: [] is public-only; omission requests all private
 * history for debugging. Never return legacy status or provider configuration. */
export interface RunKnowledgeScopeAdapter {
  upsert(name: string, config: Record<string, unknown>): Promise<unknown>;
  inventory(runScopedIds: readonly string[]): Promise<unknown>;
}

export interface PreparedRunKnowledgeScope {
  readonly scopeId: string;
  readonly kbIds: readonly string[];
  readonly serverId?: string;
  readonly mcp_scope: RunMcpScope;
}

export interface RunKnowledgeScopeCoordinator {
  prepare(request: RunKnowledgeScopeRequest, adapter: RunKnowledgeScopeAdapter): Promise<PreparedRunKnowledgeScope>;
  /** Historical read only: does not issue, upsert, inspect inventory or refresh authority. */
  lookup(identity: RunKnowledgeScopeIdentity): PreparedRunKnowledgeScope | null;
  /** Compare the actual returned Run (top-level and/or catalog.mcp_scope) before acceptance. */
  assertReturned(identity: RunKnowledgeScopeIdentity, run: unknown): PreparedRunKnowledgeScope;
  close(): Promise<void>;
}

export interface RunKnowledgeScopeOptions {
  /** The trusted per-account data directory, paired with that account's Registry. */
  root: string;
  registry: Registry;
  /** Lazy upstream connection, including optional source version. Forwarded unchanged
   * to the proxy; neither credentials nor generation metadata are persisted here. */
  connection?: () => KnowLoomScopeConnection;
  /** Lazy upstream sources (own + provisioned + user). Exactly one of `sources` / `connection`. */
  sources?: () => KnowLoomScopeSources;
}

const SCOPE_SCHEMA = "flyclaw.runtime.mcp-scope.v1";
// Wire grammar from Runtime's public MCP scope contract; no Runtime private imports.
const SERVER_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const fail = (): never => { throw new Error("Knowledge scope is invalid or unavailable"); };
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const identityString = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 512 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const equal = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);

function parseScope(value: unknown): RunMcpScope {
  if (!object(value) || value.schema_version !== SCOPE_SCHEMA || Object.keys(value).some(key => key !== "schema_version" && key !== "server_ids")
    || !Array.isArray(value.server_ids) || value.server_ids.length > 64
    || ![...value.server_ids].every(id => typeof id === "string" && SERVER_ID.test(id))
    || new Set(value.server_ids).size !== value.server_ids.length) return fail();
  return Object.freeze({ schema_version: SCOPE_SCHEMA, server_ids: Object.freeze([...value.server_ids].sort() as string[]) });
}

/** Same retained-scope semantics as Runtime: catalog fallback, strict scope shape,
 * sorted unique IDs, and absent !== explicit denial ([]). Never reads telemetry. */
export function normalizeReturnedRunScope(run: unknown): RunMcpScope | null {
  if (!object(run)) return fail();
  const catalog = object(run.catalog) ? run.catalog : {};
  const retained = "mcp_scope" in catalog ? parseScope(catalog.mcp_scope) : null;
  const result = run.mcp_scope === undefined ? retained : parseScope(run.mcp_scope);
  if (retained && !equal(result, retained)) return fail();
  return result;
}

function requestKey(input: RunKnowledgeScopeIdentity): { identity: RunKnowledgeScopeIdentity; originKey: string; scopeId: string } {
  if (!input || !["runtime", "aerie"].includes(input.executor) || !identityString(input.correlationId) || !identityString(input.sessionScopeId)
    || (input.agentId !== undefined && !identityString(input.agentId))
    || (input.revision !== undefined && (!Number.isSafeInteger(input.revision) || input.revision < 1))
    || ((input.agentId === undefined) !== (input.revision === undefined))
    || (input.installationId !== undefined && (!identityString(input.installationId) || input.agentId === undefined))) return fail();
  const identity = Object.freeze({ executor: input.executor, sessionScopeId: input.sessionScopeId, correlationId: input.correlationId,
    ...(input.agentId === undefined ? {} : { agentId: input.agentId, revision: input.revision! }),
    ...(input.installationId === undefined ? {} : { installationId: input.installationId }) });
  // The scope identity is the run's *subject*: executor, origin and Agent. The
  // Agent revision and installation are drift-prone metadata (a self-install
  // bumps the revision, a rebind changes the installation) and a durable replay
  // legitimately carries newer values for the same frozen Run. Authority is
  // still intersected at capture time and re-checked live on every proxy read,
  // so tolerating that drift cannot widen a grant; a different Agent or executor
  // remains a hard conflict.
  const subject = [identity.executor, identity.sessionScopeId, identity.correlationId, identity.agentId ?? null];
  return { identity, originKey: hash(subject.slice(0, 3)), scopeId: `run-knowledge-${hash(subject)}` };
}

export function inventoryRows(value: unknown): RunMcpInventory["servers"] {
  if (!object(value) || value.schema_version !== "flyclaw.runtime.mcp-inventory.v1" || value.complete !== true
    || !Array.isArray(value.servers) || value.servers.length > 1000 || value.total !== value.servers.length
    || Object.keys(value).some(key => !["schema_version", "servers", "complete", "total"].includes(key))) return fail();
  const seen = new Set<string>();
  return [...value.servers].map((row: unknown) => {
    if (!object(row) || typeof row.id !== "string" || !SERVER_ID.test(row.id) || seen.has(row.id)
      || typeof row.enabled !== "boolean" || typeof row.run_scoped !== "boolean" || typeof row.available !== "boolean"
      || typeof row.status !== "string" || !["connected", "disabled", "failed", "unknown"].includes(row.status)
      || (row.available && (!row.enabled || row.status !== "connected"))
      || Object.keys(row).some(key => !["id", "enabled", "run_scoped", "status", "available"].includes(key))) return fail();
    seen.add(row.id);
    return { id: row.id, enabled: row.enabled, run_scoped: row.run_scoped, status: row.status, available: row.available };
  });
}

interface Capture { kbIds: readonly string[]; webAccessEnabled: boolean }
interface Stored { scope_id: string; capture_json: string; selection_json: string | null }

/** Starts only VoxLoom's scope proxy, never the upstream KnowLoom process. */
export async function startup(options: RunKnowledgeScopeOptions): Promise<RunKnowledgeScopeCoordinator> {
  let db: Database | undefined;
  let proxy: KnowLoomScopeServerHandle | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  const pending = new Map<string, Promise<PreparedRunKnowledgeScope>>();
  const close = (): Promise<void> => {
    if (closing) return closing;
    closed = true;
    // Account-wide cleanup is reserved for startup failure, Registry failure or close.
    closing = (async () => {
      try { await proxy?.close(); } finally { db?.close(); db = undefined; }
    })().catch(() => { /* Public shutdown never exposes paths or transport errors. */ });
    return closing;
  };
  const assertOpen = () => { if (closed || !db) fail(); };
  const readAuthority = (identity: Pick<RunKnowledgeScopeIdentity, "agentId" | "revision" | "installationId">): { kbIds: readonly string[]; version: string } | null => {
    if (closed) return null;
    try {
      // Also detects a closed Registry for a chat with no Agent identity.
      const current = options.registry.getAgent(identity.agentId ?? "");
      let installationKbs: readonly string[] | null = null;
      // K2: refs the source account lent to this group; they come from the installation record, not from the Agent definition.
      let lentKbs: readonly string[] = [];
      let installationRevision: number | null = null;
      if (identity.installationId !== undefined) {
        const installation = options.registry.getInstallation(identity.installationId);
        // An unresolved or inactive installation narrows knowledge to nothing.
        // It is not a run-admission gate: the host decides whether the run may
        // proceed, and an unbound/paused conversation simply has no KB grant.
        if (!installation) {
          // An unbound or synthetic grant has no installation-scoped authority.
          installationKbs = [];
        } else if (installation.agentId !== identity.agentId) {
          // A conflicting owner is an identity error, not a lifecycle state.
          return null;
        } else if (!installation.enabled || installation.state !== "active") {
          installationKbs = [];
        } else {
          const installedAgent = options.registry.resolveInstallationAgent(installation);
          if (!installedAgent || !installedAgent.enabled || installedAgent.kind !== "local") {
            installationKbs = [];
          } else {
            lentKbs = installationKnowledgeRefs(installation.shareSource);
            installationKbs = [...installedAgent.knowloomKbs, ...lentKbs];
            installationRevision = installation.revision;
          }
        }
      }
      if (identity.agentId === undefined) return { kbIds: [], version: "unscoped" };
      const snapshot = options.registry.getAgentRevision(identity.agentId, identity.revision!);
      if (!current || !current.enabled || current.kind !== "local" || !snapshot || snapshot.kind !== "local") return null;
      return {
        kbIds: [...snapshot.knowloomKbs.filter(id => isScopeKbId(id) && current.knowloomKbs.includes(id)
          && (installationKbs === null || installationKbs.includes(id))), ...lentKbs.filter(id => !snapshot.knowloomKbs.includes(id))],
        // Monotonic live revisions fence ABA only within a proxy HTTP request.
        // They are not persisted or compared to the frozen task revision.
        version: JSON.stringify([current.revision, installationRevision]),
      };
    } catch (error) {
      // Deny this request only. Closing the shared coordinator here would turn
      // one transient Registry error (a busy timeout, a momentary I/O fault)
      // into a silent, permanent, account-wide knowledge outage until restart.
      // Shutdown closes the coordinator explicitly from the app lifecycle.
      // scopeVersion re-enters this read at every fence checkpoint, so a
      // Registry outage must not write once per proxied request.
      warnKnowloomMcpBounded("knowledge authority read denied", "knowledge_authority_read_denied", error instanceof Error ? error.name : "unknown");
      return null;
    }
  };
  const authority = (identity: Pick<RunKnowledgeScopeIdentity, "agentId" | "revision" | "installationId">): readonly string[] | null => readAuthority(identity)?.kbIds ?? null;
  const assertAuthority = (identity: RunKnowledgeScopeIdentity, kbIds: readonly string[]) => {
    assertOpen();
    const live = authority(identity);
    if (live === null || kbIds.some(id => !live.includes(id))) fail();
  };
  const read = (key: ReturnType<typeof requestKey>): Stored | null => {
    assertOpen();
    const stored = db!.query<Stored, [string]>("SELECT scope_id, capture_json, selection_json FROM run_knowledge_scopes WHERE origin_key = ?").get(key.originKey);
    if (stored && stored.scope_id !== key.scopeId) fail();
    return stored;
  };
  const captureFrom = (stored: Stored): Capture => {
    const value: unknown = JSON.parse(stored.capture_json);
    if (!object(value) || !Array.isArray(value.kbIds) || value.kbIds.length > 1000 || !value.kbIds.every(isScopeKbId) || typeof value.webAccessEnabled !== "boolean") return fail();
    return { kbIds: Object.freeze([...new Set(value.kbIds)].sort() as string[]), webAccessEnabled: value.webAccessEnabled };
  };
  const selectionFrom = (stored: Stored): PreparedRunKnowledgeScope | null => {
    if (stored.selection_json === null) return null;
    const value: unknown = JSON.parse(stored.selection_json);
    const capture = captureFrom(stored);
    if (!object(value) || value.scopeId !== stored.scope_id || !equal(value.kbIds, capture.kbIds)
      || ((value.serverId === undefined) !== (capture.kbIds.length === 0))
      || (value.serverId !== undefined && (typeof value.serverId !== "string" || !SERVER_ID.test(value.serverId)))) return fail();
    const selected = parseScope(value.mcp_scope);
    if (typeof value.serverId === "string" && !selected.server_ids.includes(value.serverId)) return fail();
    return Object.freeze({ scopeId: stored.scope_id, kbIds: capture.kbIds, ...(typeof value.serverId === "string" ? { serverId: value.serverId } : {}), mcp_scope: selected });
  };

  try {
    mkdirSync(options.root, { recursive: true, mode: 0o700 });
    const path = join(options.root, "run-knowledge-scopes.sqlite3");
    try { closeSync(openSync(path, "wx", 0o600)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) fail();
    db = new Database(path, { strict: true });
    db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS run_knowledge_scopes (
        origin_key TEXT PRIMARY KEY, scope_id TEXT NOT NULL UNIQUE,
        capture_json TEXT NOT NULL, selection_json TEXT
      );`);
    // Detect a closed Registry before opening a listener. No upstream access here.
    options.registry.getAgent("");
    proxy = await startKnowloomScopeServer({ root: options.root,
      ...(options.sources === undefined ? { connection: options.connection! } : { sources: options.sources }),
      scopeVersion: (grant: ScopeGrant) => readAuthority(grant)?.version ?? null,
      resolveScope: grant => {
      const live = authority(grant);
      if (live === null) return null;
      // Unprepared tokens may probe only during their explicit preparation attempt.
      // A failed attempt (including one from before restart) must not remain usable,
      // without tearing down the account's listener or other prepared scopes.
      const stored = db!.query<{ selection_json: string | null }, [string]>(
        "SELECT selection_json FROM run_knowledge_scopes WHERE scope_id = ?",
      ).get(grant.scopeId);
      return stored && (stored.selection_json !== null || pending.has(grant.scopeId)) ? live : null;
    } });
  } catch { await close(); return fail(); }

  const lookup = (identity: RunKnowledgeScopeIdentity): PreparedRunKnowledgeScope | null => {
    try { const stored = read(requestKey(identity)); return stored ? selectionFrom(stored) : null; } catch { return fail(); }
  };
  const prepareFresh = async (key: ReturnType<typeof requestKey>, request: RunKnowledgeScopeRequest, adapter: RunKnowledgeScopeAdapter): Promise<PreparedRunKnowledgeScope> => {
    let stored = read(key);
    if (!stored) {
      const requested = request.requestedKbIds ?? [];
      if (!Array.isArray(requested) || requested.length > 1000 || ![...requested].every(isScopeKbId)
        || typeof request.webAccessEnabled !== "boolean" || (requested.length > 0 && key.identity.agentId === undefined)) fail();
      const live = authority(key.identity);
      if (live === null) return fail();
      const capture: Capture = { kbIds: [...new Set(requested.filter(id => live.includes(id)))].sort(), webAccessEnabled: request.webAccessEnabled };
      // Capture BEFORE the first asynchronous control operation, even if it fails.
      // Retry never widens from changed Agent bindings or a changed caller request.
      db!.query("INSERT INTO run_knowledge_scopes(origin_key, scope_id, capture_json, selection_json) VALUES (?, ?, ?, NULL)")
        .run(key.originKey, key.scopeId, JSON.stringify(capture));
      stored = read(key)!;
    }
    const capture = captureFrom(stored);
    assertAuthority(key.identity, capture.kbIds);
    const prepared = selectionFrom(stored);
    if (prepared) return prepared; // Idempotent retry/replay: no upsert or inventory.
    let serverId: string | undefined;
    if (capture.kbIds.length > 0) {
      const grant: ScopeGrant = { scopeId: key.scopeId, agentId: key.identity.agentId!, revision: key.identity.revision!, kbIds: capture.kbIds,
        ...(key.identity.installationId === undefined ? {} : { installationId: key.identity.installationId }) };
      const issued = proxy!.issueScope(grant);
      if (issued.scopeId !== key.scopeId || !SERVER_ID.test(issued.serverId)) fail();
      serverId = issued.serverId;
      // Use the authoritative helper, but only portable private-control fields.
      // Runtime supplies the unique ID as the tool prefix; no shared friendly prefix.
      const { type, url, headers, enabled, timeout, bearerToken } = knowloomMcpServerConfig(proxy!.url, issued.token);
      await adapter.upsert(serverId, { type, url, headers, bearerToken, enabled, timeout, run_scoped: true });
      assertAuthority(key.identity, capture.kbIds);
    }
    const inventory = inventoryRows(await adapter.inventory(serverId === undefined ? [] : [serverId]));
    assertAuthority(key.identity, capture.kbIds);
    if (serverId && !inventory.some(row => row.id === serverId && row.run_scoped && row.available)) fail();
    for (const row of inventory) {
      // VoxLoom mints every private id itself, so the shape is a local backstop:
      // a control bridge that mislabels another Run's private server as public
      // would otherwise select it here and hand this Run that Run's bearer.
      // Foreign rows correctly labelled run_scoped are simply never selected.
      if (isScopeServerId(row.id) && !row.run_scoped) fail();
    }
    const selected = inventory.filter(row => row.available
      && (row.run_scoped ? row.id === serverId : row.id !== KNOWLOOM_SERVER_NAME && (capture.webAccessEnabled || row.id !== WEB_ACCESS_SERVER_NAME)))
      .map(row => row.id);
    const result: PreparedRunKnowledgeScope = Object.freeze({ scopeId: key.scopeId, kbIds: capture.kbIds,
      ...(serverId === undefined ? {} : { serverId }), mcp_scope: parseScope({ schema_version: SCOPE_SCHEMA, server_ids: selected }) });
    // Durable, immutable selection exists before the caller can submit a Run.
    db!.query("UPDATE run_knowledge_scopes SET selection_json = ? WHERE origin_key = ? AND selection_json IS NULL")
      .run(JSON.stringify(result), key.originKey);
    return selectionFrom(read(key)!)!;
  };

  return {
    prepare: async (request, adapter) => {
      let scopeId: string | undefined;
      let work: Promise<PreparedRunKnowledgeScope> | undefined;
      try {
        assertOpen();
        const key = requestKey(request); scopeId = key.scopeId;
        // Check the origin fence even for concurrent requests with different identities.
        read(key);
        work = pending.get(key.scopeId);
        if (!work) {
          work = prepareFresh(key, request, adapter);
          pending.set(key.scopeId, work);
        }
        return await work;
      } catch {
        // Request failure must not shut down other Agents sharing this account.
        return fail();
      } finally {
        // A late waiter from an earlier attempt must not remove a newer retry.
        if (scopeId && work && pending.get(scopeId) === work) pending.delete(scopeId);
      }
    },
    lookup,
    assertReturned: (identity, run) => {
      const expected = lookup(identity);
      if (!expected || !equal(expected.mcp_scope, normalizeReturnedRunScope(run))) return fail();
      return expected;
    },
    close,
  };
}

// Pre-scope builds persisted the account-wide KnowLoom bearer into the PUBLIC
// per-repository MCP store (coding/mcp-integrations.json), on BOTH executors:
// the Aerie CLI data dir and the embedded Runtime data dir are separate roots,
// so each needs its own pass. Scoped Runs never select that server, but the
// credential stayed on disk in every repository that ever ran. The first scoped
// prepare of a Run therefore retires a public `knowloom` entry through the same
// trusted control bridge: the store upsert has replace semantics, so this
// rewrites the record disabled and header-less. The discard-port URL is never
// probed because the replacement is disabled, and repositories without the
// entry are left untouched: retirement must never create a public server.
//
// `knowloom` is a reserved name in this design: neither scope-selection path
// will ever hand it to a Run, so an operator-owned server by that name is
// already inert and retiring it removes an at-rest credential rather than a
// working capability. The trusted inventory lane exposes only
// id/enabled/run_scoped/status/available, so there is no provenance field to
// distinguish a VoxLoom-written row from an operator's own; telling them apart
// needs a coordinated inventory-schema change and is tracked separately.
const LEGACY_KNOWLOOM_RETIREMENT_URL = "http://127.0.0.1:9/mcp";
/** Fixed code: a permanent control-lane failure may not fill an unrotated log. */
export const LEGACY_KNOWLOOM_RETIREMENT_DEFERRED = "legacy_knowloom_retirement_deferred";
/** Distinct code: an unreadable inventory is not a refused write, and sharing one
 * limiter key would let the first occurrence hide which of the two happened. */
export const LEGACY_KNOWLOOM_INVENTORY_UNUSABLE = "legacy_knowloom_inventory_unusable";

function retirementRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * Retire a legacy public `knowloom` row read from `inventory`. Returns false
 * only when the control lane refused the write, so a caller can retry on a
 * later Run instead of caching a retirement that never happened.
 */
export async function retireLegacyPublicKnowloom(
  adapter: RunKnowledgeScopeAdapter,
  inventory: unknown,
): Promise<boolean> {
  // Local alias, do not inline: the Bun 1.3.14 test transpiler can emit an
  // imported const that is used directly as a call argument as a bare global
  // reference (ReferenceError under `bun test`); a function-local binding is
  // always resolved correctly.
  const legacyServerName = KNOWLOOM_SERVER_NAME;
  const servers = retirementRecord(inventory)?.["servers"];
  if (!Array.isArray(servers)) {
    // Not "nothing to retire": the caller may cache a true result, and a single
    // malformed read would then disable retirement for this repository forever.
    warnKnowloomMcpBounded("legacy knowloom inventory unusable", LEGACY_KNOWLOOM_INVENTORY_UNUSABLE);
    return false;
  }
  const legacy = servers.some((row) => {
    const server = retirementRecord(row);
    // Only a row that is still switched on can carry the legacy credential.
    // The write below lands disabled, so without this the retired row keeps
    // matching and every Run re-spends a control call forever.
    return server?.["id"] === legacyServerName && server["run_scoped"] !== true && server["enabled"] === true;
  });
  if (!legacy) return true;
  try {
    await adapter.upsert(legacyServerName, {
      type: "http",
      url: LEGACY_KNOWLOOM_RETIREMENT_URL,
      enabled: false,
      headers: {},
    });
  } catch {
    // Cleanup is hygiene, not a precondition. The name is never selectable by a
    // scoped Run, so a failure leaves an inert credential that the next Run
    // retries; refusing to run would repeat the block on every attempt. The
    // control-lane message can carry transport detail, so only a fixed code is
    // released, at most once per window.
    warnKnowloomMcpBounded("legacy knowloom retirement deferred", LEGACY_KNOWLOOM_RETIREMENT_DEFERRED);
    return false;
  }
  return true;
}

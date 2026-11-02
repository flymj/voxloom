import { Database, type SQLQueryBindings } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, parse, resolve } from "node:path";
import { prepareAccountTenant } from "../accounts/tenant-layout.ts";
import { readManagedProviderProvisions } from "../accounts/provision-connection.ts";
import { AccountWorkerManager, type AccountWorkerHandle, type AccountWorkerPool, type AccountWorkerSpawn } from "../accounts/worker-manager.ts";
import type { AccountStore } from "../accounts/store.ts";
import { resolvePaths, type VoxLoomPaths } from "../config/paths.ts";
import { PROVISIONS_FILE, PROVISIONS_STATE_FILE, provisionsDigest, type ProvisionsState, type SharedVoxLoomProvisions } from "../config/provisions.ts";
import { DEFAULT_MAX_CONCURRENT_INBOX, MAX_CONCURRENT_INBOX } from "../config/settings.ts";
import { Registry } from "../storage/registry.ts";
import { CHAT_ACCESS_SCHEMA_VERSION, ChatError, PLATFORM_CHAT_OWNER_ID } from "./model.ts";

const AGENT_COLUMNS = ["agent_id", "display_name", "pzone_access", "instructions", "model_id", "thinking_effort", "capability_packs",
  "coding_execution_mode", "limits_json", "knowloom_kb", "knowloom_kbs", "dream_time", "kind", "qca_agent_id",
  "qca_environment_id", "disclose_knowledge_sources", "disclose_code_paths", "skills_json", "enabled", "revision", "created_at", "updated_at"] as const;
type AgentRow = Record<typeof AGENT_COLUMNS[number], SQLQueryBindings>;
type JsonObject = Record<string, unknown>;

function record(value: unknown): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid chat model configuration");
  return value as JsonObject;
}

// The platform reads only these files, never recursively copies a tenant directory.
// Check all existing components, including SQLite sidecars, before opening them.
function safePath(path: string, file = false): boolean {
  if (resolve(path) !== path) throw new Error("Invalid chat projection path");
  const root = parse(path).root; let current = root;
  for (const component of path.slice(root.length).split("/")) {
    current = join(current, component);
    let stat;
    try { stat = lstatSync(current); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
    if (stat.isSymbolicLink() || realpathSync(current) !== current ||
      (current === path && file ? !stat.isFile() : !stat.isDirectory())) throw new Error("Unsafe chat projection path");
  }
  return true;
}

function readJson(path: string, optional = false): JsonObject {
  if (!safePath(path, true)) { if (optional) return {}; throw new Error("Chat model configuration is unavailable"); }
  if (lstatSync(path).size > 4 * 1024 * 1024) throw new Error("Chat model configuration is too large");
  return record(JSON.parse(readFileSync(path, "utf8")));
}

function writeJson(path: string, value: unknown): void {
  const serialized = `${JSON.stringify(value)}\n`;
  if (safePath(path, true) && readFileSync(path, "utf8") === serialized) { chmodSync(path, 0o600); return; }
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, serialized, { mode: 0o600, flag: "wx" });
  renameSync(temporary, path);
}

function modelsFor(source: VoxLoomPaths, agents: AgentRow[]) {
  const sourceModels = readJson(join(source.runtimeDataDir, "runtime-models.json"), agents.every(agent => agent.pzone_access === "off"));
  const sourceCredentials = readJson(join(source.runtimeDataDir, "runtime-credentials.json"), true);
  const allModels = record(sourceModels.catalog ?? {}), allProviders = record(sourceModels.providers ?? {});
  const catalog: JsonObject = Object.create(null), providers: JsonObject = Object.create(null), credentials: JsonObject = Object.create(null);
  const selected: AgentRow[] = [];
  for (const agent of agents) {
    const id = String(agent.model_id);
    try {
      if (!Object.hasOwn(allModels, id)) throw new Error("Published chat agent model is unavailable");
      const model = record(allModels[id]);
      const providerId = model.provider;
      if (typeof providerId !== "string" || !Object.hasOwn(allProviders, providerId)) throw new Error("Published chat model provider is unavailable");
      const provider = record(allProviders[providerId]);
      const reference = provider.credential_ref;
      let key: string | undefined;
      if (reference !== undefined && reference !== "") {
        if (typeof reference !== "string" || !reference.startsWith("file:") || reference.length <= 5) throw new Error("Chat model credential reference is unsupported");
        key = reference.slice(5);
        if (!Object.hasOwn(sourceCredentials, key) || typeof sourceCredentials[key] !== "string") throw new Error("Chat model credential is unavailable");
      }
      selected.push(agent);
      catalog[id] = model; providers[providerId] = provider;
      if (key !== undefined) credentials[key] = sourceCredentials[key];
    } catch (error) {
      // Owner-only drafts are callable only after their model is ready. One
      // incomplete draft must not make other published Agents unavailable.
      if (agent.pzone_access !== "off") throw error;
    }
  }
  return { agents: selected, models: { schema_version: "flyclaw.runtime.models.v1", providers, catalog, purposes: {} }, credentials };
}

function project(paths: VoxLoomPaths, sandboxPaths: VoxLoomPaths, userId: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(userId)) throw new Error("Invalid chat owner");
  const platformOwner = userId === PLATFORM_CHAT_OWNER_ID;
  const source = platformOwner ? paths : resolvePaths(join(paths.root, "users", userId), {});
  for (const suffix of ["", "-wal", "-shm"]) safePath(`${source.registryDb}${suffix}`, true);
  const sourceDb = new Database(source.registryDb, { readonly: true, create: false });
  let agents: AgentRow[];
  try {
    const version = sourceDb.query("SELECT version FROM schema_meta WHERE singleton=1").get() as { version: number } | null;
    if (version === null) throw new Error("Chat owner registry schema is unavailable");
    const hasThinkingEffort = sourceDb.query("SELECT 1 FROM pragma_table_info('agents') WHERE name='thinking_effort'").get() !== null;
    const sourceColumns = AGENT_COLUMNS.map(column => column === "thinking_effort" && !hasThinkingEffort
      ? "NULL AS thinking_effort" : column);
    agents = sourceDb.query<AgentRow, []>(`SELECT ${sourceColumns.join(",")} FROM agents WHERE enabled=1 AND kind='local' ORDER BY agent_id`).all()
      .map(agent => version.version < CHAT_ACCESS_SCHEMA_VERSION
        ? { ...agent, pzone_access: agent.pzone_access === "public" ? "registered" : "off" }
        : agent)
      .filter(agent => !platformOwner || agent.pzone_access !== "off");
  }
  finally { sourceDb.close(); }
  const selected = modelsFor(source, agents);
  agents = selected.agents;
  const { models, credentials } = selected;
  // Chat skips provisioning, but needs proof of which selected providers use
  // the platform proxy. Never project channel credentials or other providers.
  for (const file of [PROVISIONS_FILE, PROVISIONS_STATE_FILE]) readJson(join(source.root, file), true);
  const managed = readManagedProviderProvisions(source.root)
    .filter(item => Object.hasOwn(models.providers, item.state.runtimeProviderId ?? item.provision.providerId));
  const provisions: SharedVoxLoomProvisions = {
    schemaVersion: 1, revision: 1, providers: managed.map(item => item.provision), channels: [], knowledge: [], defaultModel: null,
  };
  const provisionsState: ProvisionsState = {
    digest: provisionsDigest(provisions), appliedAt: "projected", errors: [], channels: {},
    providers: Object.fromEntries(managed.map(item => [item.provision.providerId, item.state])),
  };
  const sourceSettings = readJson(join(source.root, "settings.json"), true);
  const concurrency = sourceSettings.maxConcurrentInbox;
  const settings = { schemaVersion: 1, knowloomMcpUrl: "", webAccessEnabled: false,
    maxConcurrentInbox: typeof concurrency === "number" && Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= MAX_CONCURRENT_INBOX ? concurrency : DEFAULT_MAX_CONCURRENT_INBOX };
  const targetRoot = join(sandboxPaths.root, "users", userId);
  const target = resolvePaths(targetRoot, {});
  safePath(target.runtimeDataDir);
  for (const file of [target.registryDb, `${target.registryDb}-wal`, `${target.registryDb}-shm`,
    join(target.runtimeDataDir, "runtime-models.json"), join(target.runtimeDataDir, "runtime-credentials.json"),
    join(target.root, PROVISIONS_FILE), join(target.root, PROVISIONS_STATE_FILE)]) safePath(file, true);
  prepareAccountTenant(sandboxPaths, userId);
  mkdirSync(target.runtimeDataDir, { recursive: true, mode: 0o700 }); chmodSync(target.runtimeDataDir, 0o700);
  const registry = Registry.open(target.registryDb);
  try {
    const db = registry.chatDatabase();
    db.transaction(() => {
      if (platformOwner) {
        // Root has no chat owner who can call unpublished Agents. Keep only
        // current published definitions; room and run history live elsewhere.
        const published = new Map(agents.map(agent => [String(agent.agent_id), Number(agent.revision)]));
        const known = db.query("SELECT agent_id FROM agents UNION SELECT agent_id FROM agent_revisions")
          .all() as Array<{ agent_id: string }>;
        for (const { agent_id: id } of known) {
          const revision = published.get(id);
          if (revision === undefined) {
            db.query("DELETE FROM agent_revisions WHERE agent_id=?").run(id);
            db.query("DELETE FROM agents WHERE agent_id=?").run(id);
          } else {
            db.query("DELETE FROM agent_revisions WHERE agent_id=? AND revision<>?").run(id, revision);
          }
        }
      } else {
        db.query("UPDATE agents SET enabled=0,pzone_access='off'").run();
      }
      for (const agent of agents) {
        db.query(`INSERT INTO agents (${AGENT_COLUMNS.join(",")}) VALUES (${AGENT_COLUMNS.map(() => "?").join(",")}) ON CONFLICT(agent_id) DO UPDATE SET ${AGENT_COLUMNS.filter(column => column !== "agent_id").map(column => `${column}=excluded.${column}`).join(",")}`)
          .run(...AGENT_COLUMNS.map(column => agent[column]));
        const revisions = AGENT_COLUMNS.filter(column => column !== "updated_at");
        db.query(`INSERT OR IGNORE INTO agent_revisions (${revisions.join(",")}) VALUES (${revisions.map(() => "?").join(",")})`)
          .run(...revisions.map(column => agent[column]));
      }
    })();
  } finally { registry.close(); }
  writeJson(join(target.runtimeDataDir, "runtime-models.json"), models);
  writeJson(join(target.runtimeDataDir, "runtime-credentials.json"), credentials);
  writeJson(join(target.root, "settings.json"), settings);
  if (managed.length > 0) {
    writeJson(join(target.root, PROVISIONS_FILE), provisions);
    writeJson(join(target.root, PROVISIONS_STATE_FILE), provisionsState);
  } else {
    for (const file of [PROVISIONS_FILE, PROVISIONS_STATE_FILE]) {
      const path = join(target.root, file);
      if (safePath(path, true)) unlinkSync(path);
    }
  }
  return createHash("sha256").update(JSON.stringify({ models, credentials, settings, provisions, provisionsState })).digest("hex");
}

// Projection can fail before it reaches the registry transaction (for example,
// when another published Agent refers to a removed model). A previous root
// projection must not remain callable or retain provider secrets in that case.
function scrubPlatformProjection(sandboxPaths: VoxLoomPaths): void {
  const target = resolvePaths(join(sandboxPaths.root, "users", PLATFORM_CHAT_OWNER_ID), {});
  if (!safePath(target.root)) return;
  safePath(target.runtimeDataDir);
  const registryExists = safePath(target.registryDb, true);
  for (const suffix of ["-wal", "-shm"]) safePath(`${target.registryDb}${suffix}`, true);
  const modelsPath = join(target.runtimeDataDir, "runtime-models.json");
  const credentialsPath = join(target.runtimeDataDir, "runtime-credentials.json");
  const modelsExist = safePath(modelsPath, true);
  const credentialsExist = safePath(credentialsPath, true);
  const provisionPaths = [join(target.root, PROVISIONS_FILE), join(target.root, PROVISIONS_STATE_FILE)];
  for (const path of provisionPaths) safePath(path, true);

  if (credentialsExist) writeJson(credentialsPath, {});
  if (modelsExist) writeJson(modelsPath, { schema_version: "flyclaw.runtime.models.v1", providers: {}, catalog: {}, purposes: {} });
  for (const path of provisionPaths) if (safePath(path, true)) unlinkSync(path);
  if (!registryExists) return;
  const registry = Registry.open(target.registryDb);
  try {
    const db = registry.chatDatabase();
    db.transaction(() => {
      db.query("DELETE FROM agent_revisions").run();
      db.query("DELETE FROM agents").run();
    })();
  } finally { registry.close(); }
}

/** Visitor state and Runtime records use a separate projected account data root. */
export class ChatWorkerPool implements AccountWorkerPool {
  readonly #paths: VoxLoomPaths;
  readonly #sandboxes: VoxLoomPaths;
  readonly #accounts: AccountStore;
  readonly #spawn: AccountWorkerSpawn | undefined;
  readonly #workers = new Map<string, { manager: AccountWorkerManager; digest: string }>();
  readonly #pending = new Map<string, Promise<AccountWorkerHandle>>();
  #closed = false;

  constructor(options: { paths: VoxLoomPaths; accounts: AccountStore; spawn?: AccountWorkerSpawn }) {
    const root = realpathSync(options.paths.root);
    this.#paths = resolvePaths(root, {});
    this.#sandboxes = resolvePaths(join(root, "chat-sandboxes"), {});
    this.#accounts = options.accounts; this.#spawn = options.spawn;
  }

  ensure(userId: string): Promise<AccountWorkerHandle> {
    if (this.#closed) return Promise.reject(new ChatError(503, "worker_unavailable"));
    const existing = this.#pending.get(userId); if (existing) return existing;
    const pending = this.#ensure(userId).finally(() => { this.#pending.delete(userId); });
    this.#pending.set(userId, pending); return pending;
  }

  async #ensure(userId: string): Promise<AccountWorkerHandle> {
    let current = this.#workers.get(userId);
    try {
      if (userId !== PLATFORM_CHAT_OWNER_ID && this.#accounts.getUser(userId)?.enabled !== true) throw new ChatError(403, "account_unavailable");
      const digest = project(this.#paths, this.#sandboxes, userId);
      if (current && current.digest !== digest) { await current.manager.close(); this.#workers.delete(userId); current = undefined; }
      if (this.#closed) throw new ChatError(503, "worker_unavailable");
      if (!current) {
        current = { digest, manager: new AccountWorkerManager({ paths: this.#sandboxes, accounts: this.#accounts, kind: "serve",
          provisions: false, proxyRoot: this.#paths.root, chatOnly: true, ...(this.#spawn ? { spawn: this.#spawn } : {}) }) };
        this.#workers.set(userId, current);
      }
    } catch (error) {
      if (current) { await current.manager.close(); this.#workers.delete(userId); }
      if (userId === PLATFORM_CHAT_OWNER_ID) scrubPlatformProjection(this.#sandboxes);
      throw error;
    }
    // Keep the manager after a process failure so its bounded retry backoff survives.
    const handle = await current.manager.ensure(userId);
    if (this.#closed) throw new ChatError(503, "worker_unavailable");
    return handle;
  }

  async reconcile(): Promise<void> {
    if (!this.#closed) await Promise.allSettled([...this.#workers.keys()].map(userId => this.ensure(userId)));
  }

  async close(): Promise<void> {
    this.#closed = true;
    await Promise.all([...this.#workers.values()].map(worker => worker.manager.close()));
    await Promise.allSettled([...this.#pending.values()]);
    await Promise.all([...this.#workers.values()].map(worker => worker.manager.close()));
    this.#workers.clear();
  }
}

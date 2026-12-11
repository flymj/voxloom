/** Stable executor-local directory identities. This is logical scope separation, not an OS sandbox. */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { configureSqliteJournalMode } from "../storage/sqlite-mode.ts";

const component = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/);
export const executorWorkspaceScopeSchema = z.object({
  version: z.literal(1), accountId: component, agentOwnerId: component, agentId: component,
  contextKey: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type ExecutorWorkspaceScope = z.infer<typeof executorWorkspaceScopeSchema>;
export interface ExecutorWorkspaceBinding { path: string; workspaceId: string }
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
function identity(scope: ExecutorWorkspaceScope): string { const s = executorWorkspaceScopeSchema.parse(scope); return hash(JSON.stringify([s.version, s.accountId, s.agentOwnerId, s.agentId, s.contextKey])); }

export class ExecutorWorkspaceBindings {
  readonly #root: string;
  readonly #db: Database;
  constructor(executorRoot: string) {
    const resolved = resolve(executorRoot);
    if (!existsSync(resolved)) throw Error("workspace_binding_invalid");
    const rootStat = lstatSync(resolved);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw Error("workspace_binding_invalid");
    this.#root = realpathSync(resolved);
    const databasePath = join(this.#root, "workspace-bindings.sqlite");
    if (existsSync(databasePath) && lstatSync(databasePath).isSymbolicLink()) throw Error("workspace_binding_invalid");
    this.#db = new Database(databasePath, { create: true });
    try { chmodSync(databasePath, 0o600); } catch { /* best effort on exotic filesystems */ }
    configureSqliteJournalMode(this.#db, { path: databasePath });
    this.#db.exec("CREATE TABLE IF NOT EXISTS workspace_bindings (scope_id TEXT PRIMARY KEY, physical_path TEXT NOT NULL UNIQUE, origin TEXT NOT NULL, created_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS blocked_workspaces (scope_id TEXT PRIMARY KEY, reason TEXT NOT NULL)");
  }
  close(): void { this.#db.close(); }
  resolve(scope: ExecutorWorkspaceScope, legacySessionKey?: string | null, options: { legacyReadOnly?: boolean } = {}): ExecutorWorkspaceBinding {
    const id = identity(scope);
    const blocked = this.#db.query<{ reason: string }, [string]>("SELECT reason FROM blocked_workspaces WHERE scope_id=?").get(id);
    if (blocked) throw Error(blocked.reason);
    // Host-proven legacy read sessions used this child as their actual file root.
    // Never reinterpret an already owned parent or bootstrap a missing baseline.
    let legacyReadRoot: string | null = null;
    if (options.legacyReadOnly) {
      if (legacySessionKey == null || !/^[a-f0-9]{32,64}$/.test(legacySessionKey)) throw Error("workspace_binding_invalid");
      legacyReadRoot = join(this.#root, "workspaces", "personal", `s-${legacySessionKey}`, "runtime-root");
    }
    const existing = this.#row(id);
    if (existing) {
      if (legacyReadRoot !== null && existing.physical_path !== legacyReadRoot) throw Error("workspace_binding_conflict");
      this.#assertDirectory(existing.physical_path, true); return this.#result(id, existing.physical_path);
    }
    if (legacyReadRoot !== null) { this.#assertDirectory(legacyReadRoot, true); return this.adopt(scope, legacyReadRoot); }
    if (legacySessionKey != null) {
      if (!/^[a-f0-9]{32,64}$/.test(legacySessionKey)) throw Error("workspace_binding_invalid");
      const legacy = join(this.#root, "workspaces", "personal", `s-${legacySessionKey}`);
      if (existsSync(legacy)) return this.adopt(scope, legacy);
    }
    const s = executorWorkspaceScopeSchema.parse(scope);
    const path = join(this.#root, "workspaces", "accounts", hash(s.accountId), "agents", hash(JSON.stringify([s.agentOwnerId, s.agentId])), "contexts", s.contextKey);
    this.#assertAncestors(path);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    this.#assertDirectory(path);
    return this.#bind(id, path, "allocated");
  }
  /** Existing binding for a scope, without allocating one. Parent-only seeding reads a run's own workspace here. */
  lookup(scope: ExecutorWorkspaceScope): string | null {
    const row = this.#row(identity(scope));
    return row === null ? null : row.physical_path;
  }
  /** Stops unresolved migrations before any empty directory can be created. */
  block(scope: ExecutorWorkspaceScope, reason = "workspace_migration_required"): void {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(reason)) throw Error("workspace_binding_invalid");
    const id = identity(scope);
    this.#db.query("INSERT INTO blocked_workspaces VALUES (?,?) ON CONFLICT(scope_id) DO UPDATE SET reason=excluded.reason").run(id, reason);
  }
  /** Operator-only import: no file moves, copies or downloads; conflicting ownership always refuses. */
  adopt(scope: ExecutorWorkspaceScope, path: string): ExecutorWorkspaceBinding {
    const id = identity(scope);
    const candidate = resolve(path);
    const within = relative(join(this.#root, "workspaces"), candidate);
    if (!within || within.split(sep).length < 2 || within.startsWith(`..${sep}`) || within === ".." || resolve(path) !== path) throw Error("workspace_binding_invalid");
    this.#assertDirectory(candidate);
    return this.#bind(id, candidate, "adopted");
  }
  #row(id: string): { physical_path: string } | null { return this.#db.query<{ physical_path: string }, [string]>("SELECT physical_path FROM workspace_bindings WHERE scope_id=?").get(id); }
  #bind(id: string, path: string, origin: string): ExecutorWorkspaceBinding {
    this.#db.transaction(() => {
      const prior = this.#row(id);
      if (prior && prior.physical_path !== path) throw Error("workspace_binding_conflict");
      const bindings = this.#db.query<{ scope_id: string; physical_path: string }, []>("SELECT scope_id,physical_path FROM workspace_bindings").all();
      if (bindings.some(row => row.scope_id !== id && (row.physical_path === path || row.physical_path.startsWith(`${path}${sep}`) || path.startsWith(`${row.physical_path}${sep}`)))) throw Error("workspace_binding_conflict");
      this.#db.query("INSERT OR IGNORE INTO workspace_bindings VALUES (?,?,?,?)").run(id, path, origin, Date.now());
      this.#db.query("DELETE FROM blocked_workspaces WHERE scope_id=?").run(id);
    }).immediate();
    return this.#result(id, path);
  }
  #result(id: string, path: string): ExecutorWorkspaceBinding { return { workspaceId: `workspace-v1-${id}`, path }; }
  #assertAncestors(path: string): void {
    let current = path;
    for (;;) {
      if (existsSync(current)) { const st = lstatSync(current); if (st.isSymbolicLink() || !st.isDirectory()) throw Error("workspace_binding_invalid"); }
      if (current === this.#root || current === dirname(current)) break;
      current = dirname(current);
    }
  }
  #assertDirectory(path: string, adopted = false): void {
    if (!existsSync(path)) throw Error(adopted ? "workspace_binding_missing" : "workspace_binding_invalid");
    this.#assertAncestors(path);
    if (realpathSync(path) !== path) throw Error("workspace_binding_invalid");
  }
}

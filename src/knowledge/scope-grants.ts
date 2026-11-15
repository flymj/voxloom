import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";

import { isBareKbId, parseKbRef } from "./kb-ref.ts";

/** Host-derived correlation identity and immutable captured authority. Never a credential bag. */
export interface ScopeGrant {
  readonly scopeId: string;
  readonly agentId: string;
  readonly revision: number;
  readonly installationId?: string;
  readonly kbIds: readonly string[];
}

export interface IssuedScope {
  scopeId: string;
  token: string;
  serverId: string;
}

// Syntax only: canonical identity is established by exact catalog kb_id membership,
// never by matching a display name, path, or a default knowledge base.
export function isScopeKbId(value: unknown): value is string {
  return parseKbRef(value) !== null;
}
export { isBareKbId, parseKbRef };

/** VoxLoom mints every private run-scoped server id itself (see issueScope).
 * The id shape is therefore a local backstop: an inventory row carrying it can
 * never be treated as a public server, whatever run_scoped flag a control
 * bridge reports, so a mislabelled foreign private server cannot be selected
 * into another Run's scope. */
export function isScopeServerId(value: unknown): value is string {
  return typeof value === "string" && /^knowloom-scope-[0-9a-f]{36}$/.test(value);
}

function identity(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512
    && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
}

function normalizeGrant(value: ScopeGrant): ScopeGrant {
  if (!value || !identity(value.scopeId) || !identity(value.agentId)
    || !Number.isSafeInteger(value.revision) || value.revision < 1
    || (value.installationId !== undefined && !identity(value.installationId))
    || !Array.isArray(value.kbIds) || value.kbIds.length === 0
    || value.kbIds.length > 1000 || ![...value.kbIds].every(isScopeKbId)) {
    throw new Error("invalid scope grant");
  }
  return Object.freeze({
    scopeId: value.scopeId,
    agentId: value.agentId,
    revision: value.revision,
    ...(value.installationId === undefined ? {} : { installationId: value.installationId }),
    kbIds: Object.freeze([...new Set(value.kbIds)].sort()),
  });
}

/** One store per account root. No provider, management or upstream read credentials. */
export class ScopeGrantStore {
  private closed = false;
  private constructor(private readonly db: Database) {}

  static open(root: string): ScopeGrantStore {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const path = join(root, "knowledge-scope-grants.sqlite3");
    try {
      closeSync(openSync(path, "wx", 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
      throw new Error("scope grant database must be a private regular file");
    }
    const db = new Database(path, { strict: true });
    try {
      // DELETE journals inherit the private database mode; no durable WAL or token cache.
      db.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;");
      db.exec(`
        CREATE TABLE IF NOT EXISTS scope_grants (
          scope_id TEXT PRIMARY KEY, grant_json TEXT NOT NULL,
          token TEXT NOT NULL UNIQUE, server_id TEXT NOT NULL UNIQUE
        );
        CREATE TABLE IF NOT EXISTS scope_listener (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535)
        );
      `);
      return new ScopeGrantStore(db);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("scope grant store is closed");
  }

  /** `serverId`: a caller-derived id (see stable-scope-names.ts) so a re-preparation of the same task keeps the Runtime-visible name; the token is always fresh. */
  issueScope(input: ScopeGrant, serverId?: string): IssuedScope {
    this.assertOpen();
    if (serverId !== undefined && !isScopeServerId(serverId)) throw new Error("invalid scope server id");
    const grant = normalizeGrant(input);
    const encoded = JSON.stringify(grant);
    return this.db.transaction(() => {
      const row = this.db.query<{ grant_json: string; token: string; server_id: string }, [string]>(
        "SELECT grant_json, token, server_id FROM scope_grants WHERE scope_id = ?",
      ).get(grant.scopeId);
      if (row) {
        if (row.grant_json !== encoded) throw new Error("scope grant conflict");
        return { scopeId: grant.scopeId, token: row.token, serverId: row.server_id };
      }
      const token = randomBytes(32).toString("base64url");
      const issuedId = serverId ?? `knowloom-scope-${randomBytes(18).toString("hex")}`;
      this.db.query("INSERT INTO scope_grants (scope_id, grant_json, token, server_id) VALUES (?, ?, ?, ?)")
        .run(grant.scopeId, encoded, token, issuedId);
      return { scopeId: grant.scopeId, token, serverId: issuedId };
    }).immediate();
  }

  findByToken(token: string): ScopeGrant | null {
    this.assertOpen();
    const row = this.db.query<{ grant_json: string }, [string]>(
      "SELECT grant_json FROM scope_grants WHERE token = ?",
    ).get(token);
    return row ? normalizeGrant(JSON.parse(row.grant_json) as ScopeGrant) : null;
  }

  getPort(): number | null {
    this.assertOpen();
    return this.db.query<{ port: number }, []>("SELECT port FROM scope_listener WHERE singleton = 1").get()?.port ?? null;
  }

  setPort(port: number): void {
    this.assertOpen();
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("invalid scope listener port");
    this.db.transaction(() => {
      const previous = this.getPort();
      if (previous !== null && previous !== port) throw new Error("scope listener port conflict");
      this.db.query("INSERT OR IGNORE INTO scope_listener (singleton, port) VALUES (1, ?)").run(port);
    }).immediate();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { ShareLevel } from "../../domain.ts";

const level = z.enum(["read", "write", "high"]);
const identifier = z.string().trim().min(1).max(128);
const capability = z.object({
  plugins: z.array(z.object({ pluginId: identifier, level }).strict()).max(64).default([]),
  mcp: z.array(z.object({
    serverId: identifier,
    tools: z.array(z.object({ name: z.string().trim().min(1).max(200), level }).strict()).min(1).max(200),
  }).strict()).max(32).default([]),
}).strict();

const knowledgeRef = z.string().trim().min(1).max(512);
const anonymousBudget = z.object({
  perHour: z.number().int().min(1).max(1000).default(20),
  perDay: z.number().int().min(1).max(10_000).default(200),
}).strict().default({ perHour: 20, perDay: 200 });
export const mcpEntryInputSchema = z.object({
  agentId: z.string().uuid(),
  agentRevision: z.number().int().positive(),
  audience: z.enum(["granted", "registered", "public"]),
  anonymousExecution: z.boolean().default(false),
  anonymousBudget,
  capabilities: capability,
  /** KB refs the publisher explicitly shares with the Agent's entry; must match the Agent's own KB references. */
  knowledge: z.array(knowledgeRef).max(64).default([]),
}).strict();
export type McpEntryInput = z.input<typeof mcpEntryInputSchema>;
export type McpEntryDeclaration = z.output<typeof mcpEntryInputSchema>;
export const mcpEntryViewSchema = z.object({
  entryId: z.string().uuid(), ownerAccountId: z.string().uuid(), agentId: z.string().uuid(),
  agentRevision: z.number().int().positive(), audience: z.enum(["granted", "registered", "public"]),
  anonymousExecution: z.boolean(), anonymousBudget, capabilities: capability, knowledge: z.array(knowledgeRef).max(64),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  revision: z.number().int().positive(), enabled: z.boolean(), createdAt: z.number().int(), updatedAt: z.number().int(),
}).strict();

export interface McpEntryPlugin { pluginId: string; level: ShareLevel }
export interface McpEntryServer { serverId: string; tools: Array<{ name: string; level: ShareLevel }> }
export interface McpEntryCapabilities { plugins: McpEntryPlugin[]; mcp: McpEntryServer[] }
export interface McpEntryView {
  entryId: string;
  ownerAccountId: string;
  agentId: string;
  agentRevision: number;
  audience: "granted" | "registered" | "public";
  anonymousExecution: boolean;
  /** Publisher-declared guest budget; task counts are aggregate per entry, not per IP or guest handle. */
  anonymousBudget: { perHour: number; perDay: number };
  capabilities: McpEntryCapabilities;
  /** KB refs shared with this entry, in publication order. */
  knowledge: string[];
  fingerprint: string;
  revision: number;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

interface Row {
  entry_id: string; owner_account_id: string; agent_id: string; agent_revision: number;
  audience: "granted" | "registered" | "public"; anonymous_execution: number; budget_json: string;
  capabilities_json: string; knowledge_json: string; fingerprint: string; revision: number; enabled: number;
  created_at: number; updated_at: number;
}

export const MCP_ENTRY_SCHEMA = `
CREATE TABLE IF NOT EXISTS personal_mcp_entries (
  entry_id TEXT PRIMARY KEY NOT NULL,
  owner_account_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  agent_revision INTEGER NOT NULL CHECK(agent_revision BETWEEN 1 AND 9007199254740991),
  audience TEXT NOT NULL CHECK(audience IN ('granted','registered','public')),
  anonymous_execution INTEGER NOT NULL DEFAULT 0 CHECK(anonymous_execution IN (0,1)),
  budget_json TEXT NOT NULL DEFAULT '{"perHour":20,"perDay":200}' CHECK(json_valid(budget_json)),
  capabilities_json TEXT NOT NULL CHECK(json_valid(capabilities_json)),
  knowledge_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(knowledge_json)),
  fingerprint TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision BETWEEN 1 AND 9007199254740991),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(owner_account_id, agent_id)
);
CREATE INDEX IF NOT EXISTS personal_mcp_entries_owner ON personal_mcp_entries(owner_account_id, agent_id);
CREATE INDEX IF NOT EXISTS personal_mcp_entries_audience ON personal_mcp_entries(audience, enabled);
CREATE TABLE IF NOT EXISTS personal_mcp_guest_sessions (
  session_digest TEXT PRIMARY KEY NOT NULL CHECK (length(session_digest) = 64),
  guest_id TEXT NOT NULL UNIQUE,
  recovery_digest TEXT CHECK(recovery_digest IS NULL OR length(recovery_digest) = 64),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1))
);
CREATE TABLE IF NOT EXISTS personal_mcp_guest_tasks (
  task_id TEXT PRIMARY KEY NOT NULL,
  entry_id TEXT NOT NULL,
  guest_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS personal_mcp_guest_tasks_entry ON personal_mcp_guest_tasks(entry_id, created_at);
CREATE TABLE IF NOT EXISTS personal_mcp_guest_receipts (
  receipt_digest TEXT PRIMARY KEY NOT NULL CHECK (length(receipt_digest) = 64),
  task_id TEXT NOT NULL UNIQUE,
  guest_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1))
);
CREATE INDEX IF NOT EXISTS personal_mcp_guest_receipts_guest ON personal_mcp_guest_receipts(guest_id);
PRAGMA user_version = 1;
`;

function randomToken(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}${randomUUID().replaceAll("-", "")}`;
}
const guestSessionId = (): string => randomToken("vgs");
const guestRecoveryCode = (): string => randomToken("vgr");
const guestTaskReceipt = (): string => randomToken("vtr");

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function mcpEntryFingerprint(value: Omit<McpEntryView, "fingerprint" | "entryId" | "revision" | "createdAt" | "updatedAt">): string {
  return createHash("sha256").update(canonical({
    ownerAccountId: value.ownerAccountId, agentId: value.agentId, agentRevision: value.agentRevision,
    audience: value.audience, anonymousExecution: value.anonymousExecution,
    anonymousBudget: value.anonymousBudget,
    knowledge: [...value.knowledge].sort(),
    capabilities: {
      plugins: [...value.capabilities.plugins].sort((a, b) => a.pluginId.localeCompare(b.pluginId)),
      mcp: [...value.capabilities.mcp].sort((a, b) => a.serverId.localeCompare(b.serverId))
        .map(server => ({ serverId: server.serverId, tools: [...server.tools].sort((a, b) => a.name.localeCompare(b.name)) })),
    },
  })).digest("hex");
}

function view(row: Row): McpEntryView {
  const parsed = capability.parse(JSON.parse(row.capabilities_json));
  return {
    entryId: row.entry_id, ownerAccountId: row.owner_account_id, agentId: row.agent_id, agentRevision: row.agent_revision,
    audience: row.audience, anonymousExecution: row.anonymous_execution === 1,
    anonymousBudget: anonymousBudget.parse(JSON.parse(row.budget_json)),
    capabilities: parsed,
    knowledge: z.array(knowledgeRef).parse(JSON.parse(row.knowledge_json)),
    fingerprint: row.fingerprint, revision: row.revision, enabled: row.enabled === 1,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

/** Per-deployment entry bindings; no credentials, task data or agent instructions are stored here. */
export class McpEntryStore {
  static open(platformRoot: string): McpEntryStore {
    const file = join(platformRoot, "control", "mcp-entries.sqlite");
    mkdirSync(dirname(file), { recursive: true, mode: 0o700, });
    const db = new Database(file, { strict: true, create: true });
    try {
      db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;");
      db.exec(MCP_ENTRY_SCHEMA);
      // Additive migrations: existing deployments keep their bindings while gaining the knowledge column.
      const columns = db.query("PRAGMA table_info(personal_mcp_entries)").all() as Array<{ name: string }>;
      if (!columns.some(column => column.name === "knowledge_json")) {
        db.exec("ALTER TABLE personal_mcp_entries ADD COLUMN knowledge_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(knowledge_json))");
      }
      if (!columns.some(column => column.name === "budget_json")) {
        db.exec(`ALTER TABLE personal_mcp_entries ADD COLUMN budget_json TEXT NOT NULL DEFAULT '{"perHour":20,"perDay":200}' CHECK(json_valid(budget_json))`);
      }
      const guestColumns = db.query("PRAGMA table_info(personal_mcp_guest_sessions)").all() as Array<{ name: string }>;
      if (!guestColumns.some(column => column.name === "recovery_digest")) {
        db.exec("ALTER TABLE personal_mcp_guest_sessions ADD COLUMN recovery_digest TEXT CHECK(recovery_digest IS NULL OR length(recovery_digest) = 64)");
      }
      // Created only after the column is guaranteed to exist; an old guest table must open before it gains one.
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS personal_mcp_guest_recovery ON personal_mcp_guest_sessions(recovery_digest) WHERE recovery_digest IS NOT NULL");
      chmodSync(file, 0o600);
    } catch (error) { db.close(); throw error; }
    return new McpEntryStore(db);
  }

  private constructor(private readonly db: Database) {}

  close(): void { this.db.close(); }

  /** A recoverable anonymous session/task capability. Raw secrets are returned once and never persisted. */
  createGuest(now = Date.now(), lifetimeMs = 7 * 24 * 60 * 60_000): { sessionId: string; recoveryCode: string; guestId: string; expiresAt: number } {
    const sessionId = guestSessionId(), recoveryCode = guestRecoveryCode(), guestId = randomUUID();
    const expiresAt = now + lifetimeMs;
    this.db.query("INSERT INTO personal_mcp_guest_sessions(session_digest,guest_id,recovery_digest,created_at,expires_at,revoked) VALUES(?,?,?,?,?,0)")
      .run(createHash("sha256").update(sessionId).digest("hex"), guestId, createHash("sha256").update(recoveryCode).digest("hex"), now, expiresAt);
    return { sessionId, recoveryCode, guestId, expiresAt };
  }

  /**
   * Reattach a new session to the same guest using the portable recovery code. The code rotates on every successful
   * recovery and never restores a revoked or expired guest. The old session digest is replaced, so it stops working.
   */
  recoverGuest(recoveryCode: string, now = Date.now(), lifetimeMs = 7 * 24 * 60 * 60_000): { sessionId: string; recoveryCode: string; guestId: string; expiresAt: number } | null {
    if (!/^vgr_[0-9a-f]{64}$/u.test(recoveryCode)) return null;
    const digest = createHash("sha256").update(recoveryCode).digest("hex");
    const row = this.db.query("SELECT guest_id,expires_at,revoked FROM personal_mcp_guest_sessions WHERE recovery_digest=?")
      .get(digest) as { guest_id: string; expires_at: number; revoked: number } | null;
    if (row === null || row.revoked === 1 || row.expires_at <= now) return null;
    const sessionId = guestSessionId(), nextRecovery = guestRecoveryCode(), expiresAt = now + lifetimeMs;
    const changed = this.db.query(`UPDATE personal_mcp_guest_sessions SET session_digest=?,recovery_digest=?,expires_at=?
      WHERE recovery_digest=? AND revoked=0 AND expires_at>?`)
      .run(createHash("sha256").update(sessionId).digest("hex"), createHash("sha256").update(nextRecovery).digest("hex"), expiresAt, digest, now).changes;
    return changed === 1 ? { sessionId, recoveryCode: nextRecovery, guestId: row.guest_id, expiresAt } : null;
  }

  /** Resolves a session capability; expired or revoked sessions and their tasks are no longer usable. */
  resolveGuest(sessionId: string, now = Date.now()): string | null {
    if (!/^vgs_[0-9a-f]{64}$/u.test(sessionId)) return null;
    const digest = createHash("sha256").update(sessionId).digest("hex");
    const row = this.db.query("SELECT guest_id,expires_at,revoked FROM personal_mcp_guest_sessions WHERE session_digest=?")
      .get(digest) as { guest_id: string; expires_at: number; revoked: number } | null;
    if (row === null || row.revoked === 1 || row.expires_at <= now) return null;
    // A live client keeps its task capability current; an abandoned session still expires under deployment policy.
    this.db.query("UPDATE personal_mcp_guest_sessions SET expires_at=? WHERE session_digest=?")
      .run(Math.max(row.expires_at, now + 7 * 24 * 60 * 60_000), digest);
    return row.guest_id;
  }

  isGuest(guestId: string, now = Date.now()): boolean {
    const row = this.db.query("SELECT expires_at,revoked FROM personal_mcp_guest_sessions WHERE guest_id=?")
      .get(guestId) as { expires_at: number; revoked: number } | null;
    return row !== null && row.revoked === 0 && row.expires_at > now;
  }

  revokeGuest(sessionId: string): void {
    this.db.query("UPDATE personal_mcp_guest_sessions SET revoked=1 WHERE session_digest=?")
      .run(createHash("sha256").update(sessionId).digest("hex"));
  }

  countGuestTasks(entryId: string, since: number): number {
    return (this.db.query("SELECT COUNT(*) AS count FROM personal_mcp_guest_tasks WHERE entry_id=? AND created_at>=?")
      .get(entryId, since) as { count: number }).count;
  }

  recordGuestTask(entryId: string, guestId: string, taskId: string, now = Date.now()): void {
    this.db.query("INSERT OR IGNORE INTO personal_mcp_guest_tasks(task_id,entry_id,guest_id,created_at) VALUES(?,?,?,?)")
      .run(taskId, entryId, guestId, now);
  }

  /** A task-scoped bearer receipt; the raw value is returned once and only its digest is stored. */
  issueGuestReceipt(guestId: string, entryId: string, taskId: string, now = Date.now()): string | null {
    const receipt = guestTaskReceipt();
    try {
      this.db.query("INSERT INTO personal_mcp_guest_receipts(receipt_digest,task_id,guest_id,entry_id,created_at,revoked) VALUES(?,?,?,?,?,0)")
        .run(createHash("sha256").update(receipt).digest("hex"), taskId, guestId, entryId, now);
      return receipt;
    } catch {
      // Idempotent replay: rotate the task's receipt instead of returning a task without one.
      const rotated = guestTaskReceipt();
      const changed = this.db.query("UPDATE personal_mcp_guest_receipts SET receipt_digest=?,revoked=0 WHERE task_id=? AND guest_id=? AND entry_id=?")
        .run(createHash("sha256").update(rotated).digest("hex"), taskId, guestId, entryId).changes;
      return changed === 1 ? rotated : null;
    }
  }

  /** Resolves a task receipt while its guest session is still live; never crosses to another task or guest. */
  resolveGuestReceipt(receipt: string, now = Date.now()): { guestId: string; taskId: string; entryId: string } | null {
    if (!/^vtr_[0-9a-f]{64}$/u.test(receipt)) return null;
    const row = this.db.query(`SELECT r.task_id,r.guest_id,r.entry_id FROM personal_mcp_guest_receipts r
      JOIN personal_mcp_guest_sessions s ON s.guest_id=r.guest_id
      WHERE r.receipt_digest=? AND r.revoked=0 AND s.revoked=0 AND s.expires_at>?`)
      .get(createHash("sha256").update(receipt).digest("hex"), now) as { task_id: string; guest_id: string; entry_id: string } | null;
    return row === null ? null : { guestId: row.guest_id, taskId: row.task_id, entryId: row.entry_id };
  }

  get(ownerAccountId: string, agentId: string): McpEntryView | null {
    const row = this.db.query<Row, [string, string]>("SELECT * FROM personal_mcp_entries WHERE owner_account_id=? AND agent_id=?")
      .get(ownerAccountId, agentId);
    return row === null ? null : view(row);
  }

  getById(entryId: string): McpEntryView | null {
    const row = this.db.query<Row, [string]>("SELECT * FROM personal_mcp_entries WHERE entry_id=?").get(entryId);
    return row === null ? null : view(row);
  }

  list(): McpEntryView[] {
    return this.db.query<Row, []>("SELECT * FROM personal_mcp_entries ORDER BY created_at, entry_id").all().map(view);
  }

  publish(ownerAccountId: string, input: McpEntryInput, now = Date.now()): McpEntryView {
    const value = mcpEntryInputSchema.parse(input);
    const capabilities = capability.parse(value.capabilities);
    if (new Set(capabilities.plugins.map(item => item.pluginId)).size !== capabilities.plugins.length) throw new Error("duplicate plugin capability");
    if (new Set(capabilities.mcp.map(item => item.serverId)).size !== capabilities.mcp.length) throw new Error("duplicate MCP capability");
    if (new Set(value.knowledge).size !== value.knowledge.length) throw new Error("duplicate knowledge reference");
    const knowledge = [...value.knowledge].sort();
    for (const server of capabilities.mcp) {
      if (new Set(server.tools.map(item => item.name)).size !== server.tools.length) throw new Error("duplicate MCP tool");
    }
    return this.db.transaction(() => {
      const current = this.get(ownerAccountId, value.agentId);
      const fingerprint = mcpEntryFingerprint({
        ownerAccountId, agentId: value.agentId, agentRevision: value.agentRevision,
        audience: value.audience, anonymousExecution: value.anonymousExecution, anonymousBudget: value.anonymousBudget, capabilities, knowledge, enabled: true,
      });
      if (current !== null) {
        if (current.enabled && current.agentRevision === value.agentRevision && current.audience === value.audience
          && current.anonymousExecution === value.anonymousExecution && canonical(current.capabilities) === canonical(capabilities)
          && canonical(current.knowledge) === canonical(knowledge) && canonical(current.anonymousBudget) === canonical(value.anonymousBudget)) {
          return current;
        }
        const revision = current.revision + 1;
        this.db.query(`UPDATE personal_mcp_entries SET agent_revision=?,audience=?,anonymous_execution=?,budget_json=?,capabilities_json=?,knowledge_json=?,fingerprint=?,revision=?,enabled=1,updated_at=? WHERE entry_id=?`)
          .run(value.agentRevision, value.audience, value.anonymousExecution ? 1 : 0, JSON.stringify(value.anonymousBudget), JSON.stringify(capabilities), JSON.stringify(knowledge), fingerprint, revision, now, current.entryId);
        return this.getById(current.entryId)!;
      }
      const entryId = randomUUID();
      this.db.query(`INSERT INTO personal_mcp_entries(entry_id,owner_account_id,agent_id,agent_revision,audience,anonymous_execution,budget_json,capabilities_json,knowledge_json,fingerprint,revision,enabled,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,1,1,?,?)`)
        .run(entryId, ownerAccountId, value.agentId, value.agentRevision, value.audience, value.anonymousExecution ? 1 : 0,
          JSON.stringify(value.anonymousBudget), JSON.stringify(capabilities), JSON.stringify(knowledge), fingerprint, now, now);
      return this.getById(entryId)!;
    }).immediate();
  }

  disable(ownerAccountId: string, agentId: string, expectedRevision: number, now = Date.now()): McpEntryView {
    return this.db.transaction(() => {
      const current = this.get(ownerAccountId, agentId);
      if (current === null || current.revision !== expectedRevision) throw new Error("revision_conflict");
      this.db.query("UPDATE personal_mcp_entries SET enabled=0,revision=revision+1,updated_at=? WHERE entry_id=?").run(now, current.entryId);
      return this.getById(current.entryId)!;
    }).immediate();
  }
}

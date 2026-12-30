import { Database } from "bun:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { DINGTALK_BINDING_SCHEMA, DingTalkBindingStore, type DingTalkIdentity } from "./dingtalk-bindings.ts";


/** `app_users` since registry v70: `password_hash` is nullable (DingTalk-provisioned accounts) and `origin` says how the account was created. */
function appUsersDdl(name: string): string {
  return `CREATE TABLE IF NOT EXISTS ${name} (
  user_id TEXT PRIMARY KEY NOT NULL,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE
    CHECK (username = lower(username) COLLATE BINARY AND length(username) BETWEEN 3 AND 64
      AND username NOT GLOB '*[^a-z0-9_.-]*' AND substr(username,1,1) GLOB '[a-z0-9]'),
  display_name TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 120),
  password_hash TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 9007199254740991),
  origin TEXT NOT NULL DEFAULT 'console' CHECK (origin IN ('console','dingtalk'))
);`;
}

/**
 * Registry v69 -> v70. SQLite cannot drop NOT NULL in place, so `app_users` is rebuilt (create new, copy, drop, rename). It runs
 * with foreign keys OFF, in its own transaction, BEFORE the registry migration transaction: with them ON the DROP would cascade
 * into sessions, tokens, bindings and every other child, and RENAME would rewrite their references. Idempotent: a table that
 * already has `origin` (or does not exist yet) is left alone. Triggers on the old table go with it; ACCOUNT_SCHEMA recreates them.
 */
export function upgradeAppUsersTable(db: Database): boolean {
  const columns = db.query("PRAGMA table_info(app_users)").all() as Array<{ name: string }>;
  if (columns.length === 0 || columns.some(column => column.name === "origin")) return false;
  const foreignKeys = (db.query("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys;
  db.exec("PRAGMA foreign_keys=OFF");
  try {
    db.transaction(() => {
      db.exec(appUsersDdl("app_users_v70"));
      db.exec(`INSERT INTO app_users_v70(user_id,username,display_name,password_hash,enabled,created_at,origin)
        SELECT user_id,username,display_name,password_hash,enabled,created_at,'console' FROM app_users`);
      db.exec("DROP TABLE app_users");
      db.exec("ALTER TABLE app_users_v70 RENAME TO app_users");
      const broken = db.query("PRAGMA foreign_key_check").all();
      if (broken.length > 0) throw new Error("app_users upgrade left dangling references");
    }).immediate();
  } finally {
    db.exec(`PRAGMA foreign_keys=${foreignKeys === 1 ? "ON" : "OFF"}`);
  }
  return true;
}

/** `account_access_tokens` since the inbound MCP work: the scope is `chat`, `a2a` or `mcp`. */
function accessTokensDdl(name: string): string {
  return `CREATE TABLE IF NOT EXISTS ${name} (
  token_id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  token_digest TEXT NOT NULL UNIQUE CHECK (length(token_digest) = 64 AND token_digest NOT GLOB '*[^0-9a-f]*'),
  audience TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('chat','a2a','mcp')),
  preset TEXT NOT NULL DEFAULT 'management' CHECK (preset IN ('usage','management')),
  agents_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(agents_json)),
  created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 9007199254740991),
  expires_at INTEGER NOT NULL CHECK (typeof(expires_at) = 'integer' AND expires_at BETWEEN 0 AND 9007199254740991 AND expires_at > created_at),
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0,1)),
  last_used_at INTEGER CHECK (last_used_at IS NULL OR typeof(last_used_at) = 'integer'),
  revoked_at INTEGER CHECK (revoked_at IS NULL OR typeof(revoked_at) = 'integer'),
  label TEXT CHECK (label IS NULL OR length(label) BETWEEN 1 AND 64),
  wake_on_inbound INTEGER NOT NULL DEFAULT 0 CHECK (wake_on_inbound IN (0,1))
);`;
}

/**
 * Widens `account_access_tokens.scope` to include `mcp`. SQLite cannot edit a CHECK in place, so the table is rebuilt
 * (create new, copy, drop, rename) with foreign keys OFF before the registry migration transaction. Idempotent: a table
 * that already admits `mcp` (or does not exist yet) is left alone.
 */
export function upgradeAccountAccessTokensTable(db: Database): boolean {
  const columns = db.query("PRAGMA table_info(account_access_tokens)").all() as Array<{ name: string }>;
  if (columns.length === 0 || columns.some(column => column.name === "agents_json") === false) return false;
  const ddl = db.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='account_access_tokens'")
    .get() as { sql: string } | null;
  if (ddl === null) return false;
  let changed = false;
  if (!columns.some(column => column.name === "preset")) {
    db.transaction(() => db.exec("ALTER TABLE account_access_tokens ADD COLUMN preset TEXT NOT NULL DEFAULT 'management' CHECK (preset IN ('usage','management'))")).immediate();
    changed = true;
  }
  if (!columns.some(column => column.name === "last_used_at")) {
    db.transaction(() => db.exec("ALTER TABLE account_access_tokens ADD COLUMN last_used_at INTEGER CHECK (last_used_at IS NULL OR typeof(last_used_at) = 'integer')")).immediate();
    changed = true;
  }
  if (!columns.some(column => column.name === "revoked_at")) {
    db.transaction(() => db.exec("ALTER TABLE account_access_tokens ADD COLUMN revoked_at INTEGER CHECK (revoked_at IS NULL OR typeof(revoked_at) = 'integer')")).immediate();
    changed = true;
  }
  if (!columns.some(column => column.name === "label")) {
    db.transaction(() => db.exec("ALTER TABLE account_access_tokens ADD COLUMN label TEXT CHECK (label IS NULL OR length(label) BETWEEN 1 AND 64)")).immediate();
    changed = true;
  }
  if (!columns.some(column => column.name === "wake_on_inbound")) {
    db.transaction(() => db.exec("ALTER TABLE account_access_tokens ADD COLUMN wake_on_inbound INTEGER NOT NULL DEFAULT 0 CHECK (wake_on_inbound IN (0,1))")).immediate();
    changed = true;
  }
  if (ddl.sql.includes("'mcp'")) return changed;
  const foreignKeys = (db.query("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys;
  db.exec("PRAGMA foreign_keys=OFF");
  try {
    db.transaction(() => {
      db.exec(accessTokensDdl("account_access_tokens_mcp"));
      db.exec(`INSERT INTO account_access_tokens_mcp(token_id,user_id,token_digest,audience,scope,preset,agents_json,created_at,expires_at,revoked,last_used_at,revoked_at,label,wake_on_inbound)
        SELECT token_id,user_id,token_digest,audience,scope,COALESCE(preset,'management'),agents_json,created_at,expires_at,revoked,last_used_at,revoked_at,label,COALESCE(wake_on_inbound,0) FROM account_access_tokens`);
      db.exec("DROP TABLE account_access_tokens");
      db.exec("ALTER TABLE account_access_tokens_mcp RENAME TO account_access_tokens");
      db.exec("CREATE INDEX IF NOT EXISTS account_access_tokens_user ON account_access_tokens(user_id)");
      const broken = db.query("PRAGMA foreign_key_check").all();
      if (broken.length > 0) throw new Error("account_access_tokens upgrade left dangling references");
    }).immediate();
  } finally {
    db.exec(`PRAGMA foreign_keys=${foreignKeys === 1 ? "ON" : "OFF"}`);
  }
  return true;
}

/**
 * R4 one-time login links ("magic links", spec 5.5): only the digest of the 32-byte token is stored. A link is bound to the
 * account and to the DingTalk staff identity that asked for it, lives 10 minutes and works once.
 */
const LOGIN_LINK_SCHEMA = `
CREATE TABLE IF NOT EXISTS account_login_links (
  link_id TEXT PRIMARY KEY NOT NULL,
  token_digest TEXT NOT NULL UNIQUE CHECK (length(token_digest) = 64 AND token_digest NOT GLOB '*[^0-9a-f]*'),
  user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (purpose IN ('login','link_existing') OR (purpose GLOB 'connect:[a-z0-9]*' AND length(purpose) <= 40)),
  client_id TEXT NOT NULL CHECK (length(client_id) BETWEEN 1 AND 256),
  corp_id TEXT NOT NULL CHECK (length(corp_id) BETWEEN 0 AND 256),
  subject_id TEXT NOT NULL CHECK (length(subject_id) BETWEEN 1 AND 256),
  issued_at INTEGER NOT NULL CHECK (typeof(issued_at) = 'integer' AND issued_at BETWEEN 0 AND 9007199254740991),
  expires_at INTEGER NOT NULL CHECK (typeof(expires_at) = 'integer' AND expires_at BETWEEN 0 AND 9007199254740991 AND expires_at > issued_at),
  used_at INTEGER CHECK (used_at IS NULL OR typeof(used_at) = 'integer'),
  used_agent TEXT,
  used_ip TEXT
);
CREATE INDEX IF NOT EXISTS account_login_links_identity ON account_login_links(client_id, corp_id, subject_id, issued_at);
CREATE INDEX IF NOT EXISTS account_login_links_user ON account_login_links(user_id);
`;

const AUDIT_SCHEMA = `
CREATE TABLE IF NOT EXISTS account_audit (
  audit_id TEXT PRIMARY KEY NOT NULL,
  at INTEGER NOT NULL CHECK (typeof(at) = 'integer' AND at BETWEEN 0 AND 9007199254740991),
  event TEXT NOT NULL CHECK (length(event) BETWEEN 1 AND 80),
  user_id TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail_json))
);
CREATE INDEX IF NOT EXISTS account_audit_user ON account_audit(user_id, at);
`;

export const ACCOUNT_SCHEMA = `
${appUsersDdl("app_users")}
DROP TABLE IF EXISTS account_invitations;
CREATE TABLE IF NOT EXISTS account_sessions (
  token_digest TEXT PRIMARY KEY NOT NULL CHECK (length(token_digest) = 64 AND token_digest NOT GLOB '*[^0-9a-f]*'),
  user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL CHECK (typeof(expires_at) = 'integer' AND expires_at BETWEEN 0 AND 9007199254740991)
);
CREATE INDEX IF NOT EXISTS account_sessions_user ON account_sessions(user_id);
CREATE INDEX IF NOT EXISTS account_sessions_expiry ON account_sessions(expires_at);
${accessTokensDdl("account_access_tokens")}
CREATE INDEX IF NOT EXISTS account_access_tokens_user ON account_access_tokens(user_id);
CREATE TABLE IF NOT EXISTS mcp_tool_idempotency (
  principal TEXT NOT NULL CHECK (length(principal) BETWEEN 1 AND 128),
  tool TEXT NOT NULL CHECK (length(tool) BETWEEN 1 AND 80),
  idem_key TEXT NOT NULL CHECK (length(idem_key) BETWEEN 1 AND 200),
  response_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(response_json)),
  request_digest TEXT,
  created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (principal, tool, idem_key)
);
CREATE TABLE IF NOT EXISTS account_groups (
  group_id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK (length(name) BETWEEN 1 AND 80),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 200),
  created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 9007199254740991)
);
CREATE TABLE IF NOT EXISTS account_group_members (
  group_id TEXT NOT NULL REFERENCES account_groups(group_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  added_at INTEGER NOT NULL CHECK (typeof(added_at) = 'integer' AND added_at BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX IF NOT EXISTS account_group_members_user ON account_group_members(user_id);
CREATE TABLE IF NOT EXISTS account_group_agents (
  group_id TEXT NOT NULL REFERENCES account_groups(group_id) ON DELETE CASCADE,
  owner_account_id TEXT NOT NULL CHECK (length(owner_account_id) BETWEEN 1 AND 128),
  agent_id TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 128),
  granted_at INTEGER NOT NULL CHECK (typeof(granted_at) = 'integer' AND granted_at BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (group_id, owner_account_id, agent_id)
);
CREATE INDEX IF NOT EXISTS account_group_agents_agent ON account_group_agents(owner_account_id, agent_id);
CREATE TABLE IF NOT EXISTS workbench_agent_shares (
  owner_account_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  group_id TEXT NOT NULL REFERENCES account_groups(group_id) ON DELETE CASCADE,
  plugin_ids_json TEXT NOT NULL CHECK(json_valid(plugin_ids_json)),
  revision INTEGER NOT NULL,
  PRIMARY KEY(owner_account_id, agent_id, group_id)
);
CREATE INDEX IF NOT EXISTS workbench_agent_shares_group ON workbench_agent_shares(group_id);
CREATE TABLE IF NOT EXISTS account_authorization_version (
  singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
  revision INTEGER NOT NULL CHECK (typeof(revision) = 'integer' AND revision BETWEEN 0 AND 9007199254740991)
);
INSERT OR IGNORE INTO account_authorization_version(singleton,revision) VALUES(1,0);
-- Keep authorization changes distinct from session, invitation and unrelated
-- Registry writes. SQL triggers cover cascades and share the caller's rollback.
CREATE TRIGGER IF NOT EXISTS account_authorization_user_insert AFTER INSERT ON app_users
BEGIN UPDATE account_authorization_version SET revision=revision+1 WHERE singleton=1; END;
CREATE TRIGGER IF NOT EXISTS account_authorization_user_delete AFTER DELETE ON app_users
BEGIN UPDATE account_authorization_version SET revision=revision+1 WHERE singleton=1; END;
CREATE TRIGGER IF NOT EXISTS account_authorization_user_enabled AFTER UPDATE OF enabled ON app_users
WHEN OLD.enabled IS NOT NEW.enabled
BEGIN UPDATE account_authorization_version SET revision=revision+1 WHERE singleton=1; END;
CREATE TRIGGER IF NOT EXISTS account_authorization_member_insert AFTER INSERT ON account_group_members
BEGIN UPDATE account_authorization_version SET revision=revision+1 WHERE singleton=1; END;
CREATE TRIGGER IF NOT EXISTS account_authorization_member_delete AFTER DELETE ON account_group_members
BEGIN UPDATE account_authorization_version SET revision=revision+1 WHERE singleton=1; END;
CREATE TRIGGER IF NOT EXISTS account_authorization_member_update AFTER UPDATE ON account_group_members
BEGIN UPDATE account_authorization_version SET revision=revision+1 WHERE singleton=1; END;
CREATE TRIGGER IF NOT EXISTS account_authorization_agent_insert AFTER INSERT ON account_group_agents
BEGIN UPDATE account_authorization_version SET revision=revision+1 WHERE singleton=1; END;
CREATE TRIGGER IF NOT EXISTS account_authorization_agent_delete AFTER DELETE ON account_group_agents
BEGIN UPDATE account_authorization_version SET revision=revision+1 WHERE singleton=1; END;
CREATE TRIGGER IF NOT EXISTS account_authorization_agent_update AFTER UPDATE ON account_group_agents
BEGIN UPDATE account_authorization_version SET revision=revision+1 WHERE singleton=1; END;
${DINGTALK_BINDING_SCHEMA}
${AUDIT_SCHEMA}
${LOGIN_LINK_SCHEMA}
-- Preserve immutable task ownership, resources and credentials after linking a nonempty DingTalk account.
CREATE TABLE IF NOT EXISTS account_linked_history (
  source_user_id TEXT PRIMARY KEY NOT NULL REFERENCES app_users(user_id),
  target_user_id TEXT NOT NULL REFERENCES app_users(user_id),
  link_id TEXT NOT NULL UNIQUE,
  identities_json TEXT NOT NULL CHECK(json_valid(identities_json)),
  linked_at INTEGER NOT NULL,
  CHECK(source_user_id <> target_user_id)
);
CREATE INDEX IF NOT EXISTS account_linked_history_target ON account_linked_history(target_user_id);
CREATE TABLE IF NOT EXISTS account_channel_task_permissions (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1))
);
`;

/** A grant references an Agent by owner and id; it never copies the Agent and never pins a revision. */
export interface AgentGrantRef { ownerAccountId: string; agentId: string }

/**
 * What an owner lets travel with a Workbench share beyond the Agent itself. Both default to off: a row stored before these existed
 * (a bare JSON array of plugin ids) decodes to neither.
 */
export interface WorkbenchShareChoices { knowledge: boolean; readTools: boolean }
/** A reader treats an absent choice as off, so a caller that knows nothing of them keeps the old behaviour. */
export type WorkbenchShareView = { pluginIds: string[]; revision: number } & Partial<WorkbenchShareChoices>;

/** A share with neither choice on is stored exactly as before, a bare array, so only an opt-in changes the stored shape. */
function encodeWorkbenchShare(pluginIds: string[], choices: WorkbenchShareChoices): string {
  return choices.knowledge || choices.readTools ? JSON.stringify({ pluginIds, knowledge: choices.knowledge, readTools: choices.readTools }) : JSON.stringify(pluginIds);
}

/** Anything that is not a plugin array or a well-formed object decodes to a share that opens nothing. */
function decodeWorkbenchShare(json: string): { pluginIds: string[] } & WorkbenchShareChoices {
  const closed = { pluginIds: [], knowledge: false, readTools: false };
  let value: unknown;
  try { value = JSON.parse(json); } catch { return closed; }
  if (Array.isArray(value)) return { pluginIds: value.filter((item): item is string => typeof item === "string"), knowledge: false, readTools: false };
  if (typeof value !== "object" || value === null) return closed;
  const record = value as { pluginIds?: unknown; knowledge?: unknown; readTools?: unknown };
  if (!Array.isArray(record.pluginIds)) return closed;
  return { pluginIds: record.pluginIds.filter((item): item is string => typeof item === "string"), knowledge: record.knowledge === true, readTools: record.readTools === true };
}

/** One record is written to every group of a share, so the rows agree; a choice counts only if every row has it. */
function combinedChoices(rows: ReadonlyArray<WorkbenchShareChoices>): WorkbenchShareChoices {
  return { knowledge: rows.length > 0 && rows.every(row => row.knowledge), readTools: rows.length > 0 && rows.every(row => row.readTools) };
}
export const GROUP_AGENT_LIMIT = 64;

export interface AccountGroup {
  groupId: string;
  name: string;
  description: string;
  createdAt: number;
  memberCount: number;
  memberIds?: string[];
}

export interface AccountUser {
  userId: string;
  username: string;
  displayName: string;
  enabled: boolean;
}

export interface AccountSession {
  user: AccountUser;
  sessionToken: string;
  expiresAt: number;
}

export type AccessTokenPreset = "usage" | "management";
export interface AccountAccessTokenMetadata {
  tokenId: string;
  accountId: string;
  audience: string;
  scope: "chat" | "a2a" | "mcp";
  preset: AccessTokenPreset;
  /** Agents an a2a key may call; always empty for chat keys. */
  agents: AgentGrantRef[];
  createdAt: number;
  expiresAt: number;
  revoked: boolean;
}

const ERRORS = {
  INVALID_INPUT: { status: 400, message: "Invalid account input." },
  USERNAME_TAKEN: { status: 409, message: "Username is unavailable." },
  INVALID_CREDENTIALS: { status: 401, message: "Invalid username or password." },
  GROUP_NOT_FOUND: { status: 404, message: "Group not found." },
  GROUP_NAME_TAKEN: { status: 409, message: "Group name is unavailable." },
  GROUP_MEMBER_UNKNOWN: { status: 400, message: "One or more group members do not exist." },
  USER_NOT_FOUND: { status: 404, message: "Account not found." },
  TOKEN_NOT_FOUND: { status: 404, message: "Access token not found." },
  LINK_INVALID: { status: 401, message: "The login link is invalid, expired or already used." },
  LINK_REPLAYED: { status: 401, message: "The login link is invalid, expired or already used." },
  LINK_RATE_LIMITED: { status: 429, message: "A login link was issued a moment ago. Try again shortly." },
  AUTO_ACCOUNT_HAS_DATA: { status: 409, message: "自动创建的帐号已有数据，请联系管理员合并" },
  ACCOUNT_OPERATION_FAILED: { status: 500, message: "Account operation failed." },
} as const;

export class AccountError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(code: keyof typeof ERRORS) {
    super(ERRORS[code].message);
    this.name = "AccountError";
    this.status = ERRORS[code].status;
    this.code = code;
  }
}

/** A login link used a second time. Carries who it was meant for so the caller can warn them; the HTTP body stays the generic one. */
export class LoginLinkReplayedError extends AccountError {
  constructor(readonly linkId: string, readonly userId: string, readonly identity: LoginLinkIdentity) {
    super("LINK_REPLAYED");
  }
}

export type LoginLinkPurpose = "login" | "link_existing" | `connect:${string}`;
/** The DingTalk staff identity a link was issued to (always `staff`). */
export interface LoginLinkIdentity { clientId: string; corpId: string; subjectId: string }
export interface LoginLinkRecord { linkId: string; userId: string; purpose: LoginLinkPurpose; identity: LoginLinkIdentity; issuedAt: number; expiresAt: number; usedAt: number | null }

export const LOGIN_LINK_TTL_MS = 10 * 60_000;
export const LOGIN_LINK_COOLDOWN_MS = 30_000;
const LOGIN_LINK_RETENTION_MS = 7 * 86_400_000;
const LOGIN_LINK_PURPOSE = /^(login|link_existing|connect:[a-z0-9][a-z0-9_-]{0,31})$/u;

interface LoginLinkRow {
  link_id: string; token_digest: string; user_id: string; purpose: string; client_id: string; corp_id: string; subject_id: string;
  issued_at: number; expires_at: number; used_at: number | null;
}
const linkRecord = (row: LoginLinkRow): LoginLinkRecord => ({ linkId: row.link_id, userId: row.user_id, purpose: row.purpose as LoginLinkPurpose,
  identity: { clientId: row.client_id, corpId: row.corp_id, subjectId: row.subject_id }, issuedAt: row.issued_at, expiresAt: row.expires_at, usedAt: row.used_at });
const clip = (value: string | undefined, max: number): string | null => {
  if (typeof value !== "string" || value === "") return null;
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").slice(0, max);
};

interface UserRow {
  user_id: string;
  username: string;
  display_name: string;
  enabled: number;
}

interface LoginRow extends UserRow {
  password_hash: string | null;
}

export type AccountOrigin = "console" | "dingtalk";

export type DingTalkProvisionResult =
  | { outcome: "created" | "linked" | "existing"; user: AccountUser }
  | { outcome: "refused"; reason: "cap" | "account_disabled" };

export interface A2aInviteMetadata {
  tokenId: string;
  agentRef: string;
  agentName: string | null;
  label: string | null;
  wakeOnInbound: boolean;
  audience: string;
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

interface AccessTokenRow {
  token_id: string;
  user_id: string;
  audience: string;
  scope: "chat" | "a2a" | "mcp";
  preset: AccessTokenPreset;
  agents_json: string;
  created_at: number;
  expires_at: number;
  revoked: number;
  last_used_at?: number | null;
  revoked_at?: number | null;
  label?: string | null;
  wake_on_inbound?: number | null;
}

const A2A_INVITE_LABEL_MAX = 64;
function normalizeInviteLabel(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw new AccountError("INVALID_INPUT");
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(raw)) throw new AccountError("INVALID_INPUT");
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (trimmed.length > A2A_INVITE_LABEL_MAX) throw new AccountError("INVALID_INPUT");
  return trimmed;
}

const A2A_KEY_AGENTS_MAX = 32;

function parseAgentRefs(json: string): AgentGrantRef[] {
  try {
    const value = JSON.parse(json) as unknown;
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is AgentGrantRef => typeof item === "object" && item !== null
      && typeof (item as AgentGrantRef).ownerAccountId === "string" && typeof (item as AgentGrantRef).agentId === "string")
      .map(item => ({ ownerAccountId: item.ownerAccountId, agentId: item.agentId }));
  } catch { return []; }
}

/** Bounds and normalizes the Agent refs of an a2a key; the caller has already checked the user may use each one. */
function a2aAgentRefs(refs: AgentGrantRef[] | undefined): AgentGrantRef[] {
  if (refs === undefined || refs.length < 1 || refs.length > A2A_KEY_AGENTS_MAX) throw new AccountError("INVALID_INPUT");
  const unique = new Map<string, AgentGrantRef>();
  for (const ref of refs) {
    const ownerAccountId = identifier(ref.ownerAccountId), agentId = identifier(ref.agentId);
    unique.set(`${ownerAccountId}\u0000${agentId}`, { ownerAccountId, agentId });
  }
  return [...unique.values()];
}

const DAY = 86_400_000;
const SESSION_LIFETIME = 14 * DAY;
const PASSWORD_OPTIONS = { algorithm: "argon2id", memoryCost: 19456, timeCost: 2 } as const;
// Precomputed with the same work factor as real passwords; never hash per failed login.
const DUMMY_PASSWORD_HASH = "$argon2id$v=19$m=19456,t=2,p=1$G1cCEl4vupN7vAxQfiHUBU5F7KBqNm6Op1O9EWOn6/E$aMhtg4SlPPkZYV32uMW5NXRvdz3THib3317AyClu8Ck";
const USER_COLUMNS = "user_id,username,display_name,enabled";

function safeError(error: unknown): AccountError {
  return error instanceof AccountError ? error : new AccountError("ACCOUNT_OPERATION_FAILED");
}

function guarded<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    throw safeError(error);
  }
}

function timestamp(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new AccountError("INVALID_INPUT");
  return value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validUsername(value: unknown): value is string {
  return typeof value === "string" && value.length >= 3 && value.length <= 64
    && value === value.trim() && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{2,63}$/.test(value);
}

function validPassword(value: unknown): value is string {
  return typeof value === "string" && value.length >= 10 && value.length <= 256;
}

function validToken(value: unknown): value is string {
  return typeof value === "string" && value.length === 43 && /^[A-Za-z0-9_-]{43}$/.test(value);
}

function validAccessToken(value: unknown): value is string {
  return typeof value === "string" && /^vlu_[A-Za-z0-9_-]{43}$/u.test(value);
}

function tokenAudience(value: string): string {
  try {
    const url = new URL(value);
    if ((url.protocol === "http:" || url.protocol === "https:") && value === url.origin) return value;
  } catch {}
  throw new AccountError("INVALID_INPUT");
}

function a2aTokenAudience(value: string): string {
  if (/^vxp2p:\/\/eng_[A-Za-z0-9_-]{22}$/u.test(value)) return value;
  return tokenAudience(value);
}

function identifier(value: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 128) {
    throw new AccountError("INVALID_INPUT");
  }
  return value;
}

function idempotencyTool(value: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 80) throw new AccountError("INVALID_INPUT");
  return value;
}

function idempotencyKey(value: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 200) throw new AccountError("INVALID_INPUT");
  return value;
}

function digest(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

/** `dt-<8 hex of sha256(corpId)>-<staffId>`: lower case, characters outside [a-z0-9_.-] become '-', at most 64 characters. */
export function dingTalkUsername(identity: Pick<DingTalkIdentity, "corpId" | "subjectId">): string {
  const corp = createHash("sha256").update(identity.corpId).digest("hex").slice(0, 8);
  const staff = identity.subjectId.toLowerCase().replace(/[^a-z0-9_.-]/gu, "-");
  return `dt-${corp}-${staff}`.slice(0, 64);
}

function userFromRow(row: UserRow): AccountUser {
  return { userId: row.user_id, username: row.username, displayName: row.display_name, enabled: row.enabled === 1 };
}

interface GroupRow {
  group_id: string;
  name: string;
  description: string;
  created_at: number;
  member_count: number;
}

function groupFromRow(row: GroupRow, memberIds?: string[]): AccountGroup {
  return {
    groupId: row.group_id, name: row.name, description: row.description,
    createdAt: row.created_at, memberCount: row.member_count,
    ...(memberIds === undefined ? {} : { memberIds }),
  };
}

function groupName(value: unknown): string {
  if (typeof value !== "string") throw new AccountError("INVALID_INPUT");
  const name = value.trim();
  if (name.length < 1 || name.length > 80) throw new AccountError("INVALID_INPUT");
  return name;
}

function groupDescription(value: unknown): string {
  if (typeof value !== "string" || value.length > 200) throw new AccountError("INVALID_INPUT");
  return value;
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/u.test(error.message);
}

// The owner of this Database installs ACCOUNT_SCHEMA and enables foreign_keys.
// Authentication/registration rate limiting belongs to the HTTP caller, not this store.
export class AccountStore {
  constructor(private readonly db: Database) {}

  /** Monotonic authorization fence, including remove/restore between reads. */
  authorizationVersion(): number {
    return guarded(() => {
      const row = this.db.query("SELECT revision FROM account_authorization_version WHERE singleton=1").get() as { revision: unknown } | null;
      if (typeof row?.revision !== "number" || !Number.isSafeInteger(row.revision) || row.revision < 0) {
        throw new AccountError("ACCOUNT_OPERATION_FAILED");
      }
      return row.revision;
    });
  }

  dingtalkBindings(): DingTalkBindingStore {
    return new DingTalkBindingStore(this.db);
  }

  listGroups(): AccountGroup[] {
    return guarded(() => (this.db.query(
      `SELECT g.group_id,g.name,g.description,g.created_at,
         (SELECT count(*) FROM account_group_members m WHERE m.group_id=g.group_id) AS member_count
       FROM account_groups g ORDER BY g.name COLLATE NOCASE,g.group_id`,
    ).all() as GroupRow[]).map((row) => groupFromRow(row)));
  }

  getGroup(groupId: string): AccountGroup | null {
    return guarded(() => {
      const row = this.db.query(
        `SELECT g.group_id,g.name,g.description,g.created_at,
           (SELECT count(*) FROM account_group_members m WHERE m.group_id=g.group_id) AS member_count
         FROM account_groups g WHERE g.group_id=?`,
      ).get(identifier(groupId)) as GroupRow | null;
      if (row === null) return null;
      const ids = this.db.query(
        "SELECT user_id FROM account_group_members WHERE group_id=? ORDER BY user_id",
      ).all(row.group_id) as Array<{ user_id: string }>;
      return groupFromRow(row, ids.map((item) => item.user_id));
    });
  }

  createGroup(input: { name: string; description?: string }, now = Date.now()): AccountGroup {
    return guarded(() => {
      timestamp(now);
      if (!isObject(input)) throw new AccountError("INVALID_INPUT");
      const name = groupName(input.name);
      const description = groupDescription(input.description ?? "");
      const groupId = randomUUID();
      try {
        this.db.query("INSERT INTO account_groups(group_id,name,description,created_at) VALUES(?,?,?,?)")
          .run(groupId, name, description, now);
      } catch (error) {
        if (isUniqueViolation(error)) throw new AccountError("GROUP_NAME_TAKEN");
        throw error;
      }
      return this.getGroup(groupId)!;
    });
  }

  updateGroup(groupId: string, input: { name?: string; description?: string }): AccountGroup {
    return guarded(() => {
      if (!isObject(input)) throw new AccountError("INVALID_INPUT");
      const current = this.getGroup(groupId);
      if (current === null) throw new AccountError("GROUP_NOT_FOUND");
      const name = input.name === undefined ? current.name : groupName(input.name);
      const description = input.description === undefined ? current.description : groupDescription(input.description);
      try {
        this.db.query("UPDATE account_groups SET name=?,description=? WHERE group_id=?").run(name, description, groupId);
      } catch (error) {
        if (isUniqueViolation(error)) throw new AccountError("GROUP_NAME_TAKEN");
        throw error;
      }
      return this.getGroup(groupId)!;
    });
  }

  deleteGroup(groupId: string): boolean {
    return guarded(() => this.db.query("DELETE FROM account_groups WHERE group_id=?").run(identifier(groupId)).changes > 0);
  }

  setGroupMembers(groupId: string, userIds: string[], now = Date.now()): AccountGroup {
    return guarded(() => {
      timestamp(now);
      if (!Array.isArray(userIds)) throw new AccountError("INVALID_INPUT");
      const unique = [...new Set(userIds.map(identifier))];
      this.db.transaction(() => {
        if (this.db.query("SELECT 1 FROM account_groups WHERE group_id=?").get(identifier(groupId)) === null) {
          throw new AccountError("GROUP_NOT_FOUND");
        }
        const exists = this.db.query("SELECT 1 FROM app_users WHERE user_id=?");
        for (const userId of unique) {
          if (exists.get(userId) === null) throw new AccountError("GROUP_MEMBER_UNKNOWN");
        }
        this.db.query("DELETE FROM account_group_members WHERE group_id=?").run(groupId);
        const insert = this.db.query("INSERT INTO account_group_members(group_id,user_id,added_at) VALUES(?,?,?)");
        for (const userId of unique) insert.run(groupId, userId, now);
      }).immediate();
      return this.getGroup(groupId)!;
    });
  }

  /** Replaces the group's Agent grants. Existence of the Agents is the caller's business (the operator API checks the catalog). */
  setGroupAgents(groupId: string, refs: AgentGrantRef[], now = Date.now()): AgentGrantRef[] {
    return guarded(() => {
      timestamp(now);
      if (!Array.isArray(refs)) throw new AccountError("INVALID_INPUT");
      const unique = new Map<string, AgentGrantRef>();
      for (const item of refs) {
        if (!isObject(item)) throw new AccountError("INVALID_INPUT");
        const ref = { ownerAccountId: identifier(item.ownerAccountId as string), agentId: identifier(item.agentId as string) };
        unique.set(JSON.stringify([ref.ownerAccountId, ref.agentId]), ref);
      }
      if (unique.size > GROUP_AGENT_LIMIT) throw new AccountError("INVALID_INPUT");
      this.db.transaction(() => {
        if (this.db.query("SELECT 1 FROM account_groups WHERE group_id=?").get(identifier(groupId)) === null) throw new AccountError("GROUP_NOT_FOUND");
        this.db.query("DELETE FROM account_group_agents WHERE group_id=?").run(groupId);
        const insert = this.db.query("INSERT INTO account_group_agents(group_id,owner_account_id,agent_id,granted_at) VALUES(?,?,?,?)");
        for (const ref of unique.values()) insert.run(groupId, ref.ownerAccountId, ref.agentId, now);
      }).immediate();
      return this.listGroupAgents(groupId);
    });
  }

  listGroupAgents(groupId: string): AgentGrantRef[] {
    return guarded(() => (this.db.query("SELECT owner_account_id,agent_id FROM account_group_agents WHERE group_id=? ORDER BY owner_account_id,agent_id")
      .all(identifier(groupId)) as Array<{ owner_account_id: string; agent_id: string }>)
      .map((row) => ({ ownerAccountId: row.owner_account_id, agentId: row.agent_id })));
  }

  /** Owner consent is independent of administrator grants. Only groups the owner belongs to may receive it. */
  setWorkbenchAgentShare(ownerAccountId: string, agentId: string, groupIds: string[], pluginIds: string[], choices: Partial<WorkbenchShareChoices> = {}): void {
    guarded(() => {
      identifier(ownerAccountId); identifier(agentId);
      if (!Array.isArray(groupIds) || !Array.isArray(pluginIds) || groupIds.length > 64 || pluginIds.length > 64) throw new AccountError("INVALID_INPUT");
      const groups = [...new Set(groupIds.map(identifier))], plugins = [...new Set(pluginIds.map(identifier))];
      const stored = encodeWorkbenchShare(plugins, { knowledge: choices.knowledge === true, readTools: choices.readTools === true });
      this.db.transaction(() => {
        if (this.getUser(ownerAccountId)?.enabled !== true || groups.some(id => !this.groupsOf(ownerAccountId).some(group => group.groupId === id))) throw new AccountError("INVALID_INPUT");
        this.db.query("DELETE FROM workbench_agent_shares WHERE owner_account_id=? AND agent_id=?").run(ownerAccountId, agentId);
        this.db.query("UPDATE account_authorization_version SET revision=revision+1 WHERE singleton=1").run();
        const revision = this.authorizationVersion();
        const insert = this.db.query("INSERT INTO workbench_agent_shares(owner_account_id,agent_id,group_id,plugin_ids_json,revision) VALUES(?,?,?,?,?)");
        for (const groupId of groups) {
          insert.run(ownerAccountId, agentId, groupId, stored, revision);
        }
        this.db.query("UPDATE account_authorization_version SET revision=revision+1 WHERE singleton=1").run();
      }).immediate();
    });
  }

  workbenchAgentShare(ownerAccountId: string, agentId: string): { groupIds: string[]; pluginIds: string[] } & WorkbenchShareChoices {
    return guarded(() => {
      const rows = this.db.query("SELECT group_id,plugin_ids_json FROM workbench_agent_shares WHERE owner_account_id=? AND agent_id=? ORDER BY group_id")
        .all(identifier(ownerAccountId), identifier(agentId)) as Array<{ group_id: string; plugin_ids_json: string }>;
      const decoded = rows.map(row => decodeWorkbenchShare(row.plugin_ids_json));
      return { groupIds: rows.map(row => row.group_id), pluginIds: [...new Set(decoded.flatMap(item => item.pluginIds))], ...combinedChoices(decoded) };
    });
  }

  /** Owner-account sharing does not create ordinary Agent grants used by personal tasks and schedules. */
  workbenchAgentsGrantedTo(userId: string): AgentGrantRef[] {
    return guarded(() => {
      if (this.getUser(userId)?.enabled !== true) return [];
      return (this.db.query(`SELECT DISTINCT s.owner_account_id,s.agent_id FROM workbench_agent_shares s
        JOIN account_group_members m ON m.group_id=s.group_id
        JOIN account_group_members o ON o.group_id=s.group_id AND o.user_id=s.owner_account_id
        JOIN app_users u ON u.user_id=s.owner_account_id AND u.enabled=1
        WHERE m.user_id=? ORDER BY s.owner_account_id,s.agent_id`).all(identifier(userId)) as Array<{ owner_account_id: string; agent_id: string }>)
        .map(row => ({ ownerAccountId: row.owner_account_id, agentId: row.agent_id }));
    });
  }

  workbenchShareFor(userId: string, ref: AgentGrantRef): WorkbenchShareView | null {
    return guarded(() => {
      if (this.getUser(userId)?.enabled !== true || this.getUser(ref.ownerAccountId)?.enabled !== true) return null;
      const rows = this.db.query(`SELECT s.plugin_ids_json,s.revision FROM workbench_agent_shares s
        JOIN account_group_members m ON m.group_id=s.group_id
        JOIN account_group_members o ON o.group_id=s.group_id AND o.user_id=s.owner_account_id
        WHERE m.user_id=? AND s.owner_account_id=? AND s.agent_id=?`)
        .all(identifier(userId), identifier(ref.ownerAccountId), identifier(ref.agentId)) as Array<{ plugin_ids_json: string; revision: number }>;
      if (rows.length === 0) return null;
      const decoded = rows.map(row => decodeWorkbenchShare(row.plugin_ids_json));
      return { pluginIds: [...new Set(decoded.flatMap(item => item.pluginIds))].sort(), revision: Math.max(...rows.map(row => row.revision)), ...combinedChoices(decoded) };
    });
  }

  /** Room calls must use the consent of the room's exact Group, never a different Group the caller belongs to. */
  workbenchShareInGroup(groupId: string, ref: AgentGrantRef): WorkbenchShareView | null {
    return guarded(() => {
      if (this.getUser(ref.ownerAccountId)?.enabled !== true) return null;
      const row = this.db.query(`SELECT s.plugin_ids_json,s.revision FROM workbench_agent_shares s
        JOIN account_group_members o ON o.group_id=s.group_id AND o.user_id=s.owner_account_id
        WHERE s.group_id=? AND s.owner_account_id=? AND s.agent_id=?`)
        .get(identifier(groupId), identifier(ref.ownerAccountId), identifier(ref.agentId)) as { plugin_ids_json: string; revision: number } | null;
      if (row === null) return null;
      const decoded = decodeWorkbenchShare(row.plugin_ids_json);
      return { pluginIds: decoded.pluginIds, revision: row.revision, knowledge: decoded.knowledge, readTools: decoded.readTools };
    });
  }

  /** Distinct Agents granted to any group the user belongs to. */
  agentsGrantedTo(userId: string): AgentGrantRef[] {
    return guarded(() => (this.db.query(
      `SELECT DISTINCT a.owner_account_id,a.agent_id FROM account_group_agents a JOIN account_group_members m ON m.group_id=a.group_id
       WHERE m.user_id=? ORDER BY a.owner_account_id,a.agent_id`,
    ).all(identifier(userId)) as Array<{ owner_account_id: string; agent_id: string }>)
      .map((row) => ({ ownerAccountId: row.owner_account_id, agentId: row.agent_id })));
  }

  groupsGrantedAgent(ref: AgentGrantRef): Array<{ groupId: string; name: string }> {
    return guarded(() => (this.db.query(
      `SELECT g.group_id,g.name FROM account_group_agents a JOIN account_groups g ON g.group_id=a.group_id
       WHERE a.owner_account_id=? AND a.agent_id=? ORDER BY g.name COLLATE NOCASE,g.group_id`,
    ).all(identifier(ref.ownerAccountId), identifier(ref.agentId)) as Array<{ group_id: string; name: string }>)
      .map((row) => ({ groupId: row.group_id, name: row.name })));
  }

  /** Removes every grant of the Agent (it was deleted). Returns how many grants went. */
  removeAgentGrants(ref: AgentGrantRef): number {
    // Bun's run().changes also counts the authorization trigger's writes.
    return guarded(() => this.db.query("DELETE FROM account_group_agents WHERE owner_account_id=? AND agent_id=? RETURNING agent_id")
      .all(identifier(ref.ownerAccountId), identifier(ref.agentId)).length);
  }

  groupsOf(userId: string): Array<{ groupId: string; name: string }> {
    return guarded(() => (this.db.query(
      `SELECT g.group_id,g.name FROM account_group_members m JOIN account_groups g ON g.group_id=m.group_id
       WHERE m.user_id=? ORDER BY g.name COLLATE NOCASE,g.group_id`,
    ).all(identifier(userId)) as Array<{ group_id: string; name: string }>)
      .map((row) => ({ groupId: row.group_id, name: row.name })));
  }

  async register(input: {
    username: string;
    password: string;
    displayName?: string;
  }, now?: number): Promise<AccountSession> {
    try {
      const startedAt = timestamp(now === undefined ? Date.now() : now);
      timestamp(startedAt + SESSION_LIFETIME);
      if (!isObject(input) || !validUsername(input.username) || !validPassword(input.password)) {
        throw new AccountError("INVALID_INPUT");
      }
      const username = input.username.toLowerCase();
      const displayName = input.displayName === undefined ? username : input.displayName;
      if (typeof displayName !== "string" || displayName.length > 120 || displayName.trim().length === 0) {
        throw new AccountError("INVALID_INPUT");
      }
      const passwordHash = await Bun.password.hash(input.password, PASSWORD_OPTIONS);
      // No await inside the transaction: identity and session writes are atomic.
      return this.db.transaction(() => {
        // Explicit times are fixed test clocks; production must re-read time after hashing.
        const committedAt = timestamp(now === undefined ? Date.now() : now);
        if (this.db.query("SELECT user_id FROM app_users WHERE username=?").get(username) !== null) {
          throw new AccountError("USERNAME_TAKEN");
        }
        const user: AccountUser = { userId: randomUUID(), username, displayName: displayName.trim(), enabled: true };
        this.db.query(
          "INSERT INTO app_users(user_id,username,display_name,password_hash,enabled,created_at) VALUES(?,?,?,?,1,?)",
        ).run(user.userId, user.username, user.displayName, passwordHash, committedAt);
        this.db.query('INSERT INTO account_channel_task_permissions(user_id,enabled) VALUES(?,1)').run(user.userId);
        return this.#createSession(user, committedAt);
      }).immediate();
    } catch (error) {
      throw safeError(error);
    }
  }

  async login(input: { username: string; password: string }, now = Date.now()): Promise<AccountSession> {
    try {
      timestamp(now);
      timestamp(now + SESSION_LIFETIME);
      const valid = isObject(input) && validUsername(input.username) && validPassword(input.password);
      const row = valid ? this.db.query(
        `SELECT ${USER_COLUMNS},password_hash FROM app_users WHERE username=?`,
      ).get(input.username.toLowerCase()) as LoginRow | null : null;
      const verified = await Bun.password.verify(
        valid ? input.password : "invalid-password",
        row?.password_hash ?? DUMMY_PASSWORD_HASH,
      ).catch(() => false);
      // A password-less (DingTalk-provisioned) account verified against the dummy hash above, so it costs the same and never reveals itself.
      if (!valid || !verified || row === null || row.enabled !== 1 || row.password_hash === null) {
        throw new AccountError("INVALID_CREDENTIALS");
      }
      return this.db.transaction(() => {
        // A password reset or disable during verification must not create a new session.
        const current = this.db.query(
          `SELECT ${USER_COLUMNS} FROM app_users WHERE user_id=? AND enabled=1 AND password_hash=?`,
        ).get(row.user_id, row.password_hash) as UserRow | null;
        if (current === null) throw new AccountError("INVALID_CREDENTIALS");
        return this.#createSession(userFromRow(current), now);
      }).immediate();
    } catch (error) {
      throw safeError(error);
    }
  }

  getSession(rawToken: string, now = Date.now()): AccountUser | null {
    return guarded(() => {
      timestamp(now);
      if (!validToken(rawToken)) return null;
      const row = this.db.query(
        `SELECT u.user_id,u.username,u.display_name,u.enabled
         FROM account_sessions s JOIN app_users u ON u.user_id=s.user_id
         WHERE s.token_digest=? AND s.expires_at>? AND u.enabled=1`,
      ).get(digest(rawToken), now) as UserRow | null;
      return row === null ? null : userFromRow(row);
    });
  }

  /** Expiry (ms epoch) of a live browser session; null when unknown or expired. */
  getSessionExpiry(rawToken: string, now = Date.now()): number | null {
    return guarded(() => {
      timestamp(now);
      if (!validToken(rawToken)) return null;
      const row = this.db.query("SELECT expires_at FROM account_sessions WHERE token_digest=? AND expires_at>?")
        .get(digest(rawToken), now) as { expires_at: number } | null;
      return row === null ? null : row.expires_at;
    });
  }

  /** Expiry (ms epoch) of a live chat- or mcp-scoped access token; null when unknown or expired. */
  getAccessTokenExpiry(rawToken: string, audience: string, scope: "chat" | "mcp" = "chat", now = Date.now()): number | null {
    return guarded(() => {
      timestamp(now);
      tokenAudience(audience);
      if (!validAccessToken(rawToken)) return null;
      const row = this.db.query("SELECT expires_at FROM account_access_tokens WHERE token_digest=? AND audience=? AND scope=? AND expires_at>? AND revoked=0")
        .get(digest(rawToken), audience, scope, now) as { expires_at: number } | null;
      return row === null ? null : row.expires_at;
    });
  }

  /** Revalidate a root-issued session fingerprint without carrying the bearer cookie across IPC. */
  getSessionByDigest(value: string, now = Date.now()): AccountUser | null {
    return guarded(() => {
      timestamp(now); if (!/^[a-f0-9]{64}$/u.test(value)) return null;
      const row = this.db.query(`SELECT u.user_id,u.username,u.display_name,u.enabled FROM account_sessions s JOIN app_users u ON u.user_id=s.user_id WHERE s.token_digest=? AND s.expires_at>? AND u.enabled=1`).get(value,now) as UserRow | null;
      return row === null ? null : userFromRow(row);
    });
  }

  logout(rawToken: string): void {
    guarded(() => {
      if (validToken(rawToken)) this.db.query("DELETE FROM account_sessions WHERE token_digest=?").run(digest(rawToken));
    });
  }

  issueAccessToken(
    userId: string,
    audience: string,
    now = Date.now(),
    options: { scope?: "chat" | "a2a" | "mcp"; preset?: AccessTokenPreset; agents?: AgentGrantRef[]; label?: string | null; wakeOnInbound?: boolean; ttlMs?: number } = {},
  ): AccountAccessTokenMetadata & { token: string; label?: string | null; wakeOnInbound?: boolean } {
    return guarded(() => {
      identifier(userId);
      const scope = options.scope ?? "chat";
      if (scope === "a2a") a2aTokenAudience(audience);
      else tokenAudience(audience);
      timestamp(now);
      const preset = options.preset ?? "management";
      if (scope !== "mcp" && options.preset !== undefined) throw new AccountError("INVALID_INPUT");
      const agents = scope === "a2a" ? a2aAgentRefs(options.agents) : [];
      if (scope !== "a2a" && options.agents !== undefined && options.agents.length > 0) throw new AccountError("INVALID_INPUT");
      if (scope !== "a2a" && (options.label !== undefined || options.wakeOnInbound !== undefined)) throw new AccountError("INVALID_INPUT");
      if (options.ttlMs !== undefined && (scope !== "a2a" || !Number.isSafeInteger(options.ttlMs) || options.ttlMs <= 0 || options.ttlMs > 366 * 86_400_000)) {
        throw new AccountError("INVALID_INPUT");
      }
      const label = scope === "a2a" ? normalizeInviteLabel(options.label) : null;
      if (options.wakeOnInbound !== undefined && typeof options.wakeOnInbound !== "boolean") throw new AccountError("INVALID_INPUT");
      const wakeOnInbound = scope === "a2a" && options.wakeOnInbound === true;
      const expiresAt = timestamp(now + (options.ttlMs ?? SESSION_LIFETIME));
      return this.db.transaction(() => {
        const user = this.getUser(userId);
        if (user === null || !user.enabled || this.isLinkedHistoryAccount(userId)) throw new AccountError("INVALID_CREDENTIALS");
        // The type prefix prevents accidentally accepting session, root, worker or Bot credentials.
        const token = `vlu_${randomBytes(32).toString("base64url")}`;
        const tokenId = randomUUID();
        this.db.query(`INSERT INTO account_access_tokens
          (token_id,user_id,token_digest,audience,scope,preset,agents_json,created_at,expires_at,revoked,label,wake_on_inbound)
          VALUES(?,?,?,?,?,?,?,?,?,0,?,?)`)
          .run(tokenId, userId, digest(token), audience, scope, preset, JSON.stringify(agents), now, expiresAt, label, wakeOnInbound ? 1 : 0);
        return {
          token, tokenId, accountId: userId, audience, scope, preset, agents,
          createdAt: now, expiresAt, revoked: false,
          ...(scope === "a2a" ? { label, wakeOnInbound } : {}),
        };
      }).immediate();
    });
  }

  getAccessToken(rawToken: string, audience: string, now = Date.now()): AccountUser | null {
    return guarded(() => {
      timestamp(now);
      tokenAudience(audience);
      if (!validAccessToken(rawToken)) return null;
      const row = this.db.query(`SELECT u.user_id,u.username,u.display_name,u.enabled
        FROM account_access_tokens t JOIN app_users u ON u.user_id=t.user_id
        WHERE t.token_digest=? AND t.audience=? AND t.scope='chat'
          AND t.expires_at>? AND t.revoked=0 AND u.enabled=1`)
        .get(digest(rawToken), audience, now) as UserRow | null;
      return row === null ? null : userFromRow(row);
    });
  }

  /** Resolves an a2a-scoped key; never returns the key. Chat keys are refused here and a2a keys are refused by getAccessToken. */
  getA2aAccessToken(rawToken: string, audience: string, now = Date.now()): { tokenId: string; userId: string; agents: AgentGrantRef[] } | null {
    return guarded(() => {
      timestamp(now);
      a2aTokenAudience(audience);
      if (!validAccessToken(rawToken)) return null;
      const row = this.db.query(`SELECT t.token_id,t.user_id,t.agents_json
        FROM account_access_tokens t JOIN app_users u ON u.user_id=t.user_id
        WHERE t.token_digest=? AND t.audience=? AND t.scope='a2a'
          AND t.expires_at>? AND t.revoked=0 AND u.enabled=1`)
        .get(digest(rawToken), audience, now) as { token_id: string; user_id: string; agents_json: string } | null;
      if (row === null) return null;
      try {
        this.db.query("UPDATE account_access_tokens SET last_used_at=? WHERE token_id=? AND (last_used_at IS NULL OR last_used_at<?)")
          .run(now, row.token_id, now);
      } catch { /* read-only handle still authenticates */ }
      return { tokenId: row.token_id, userId: row.user_id, agents: parseAgentRefs(row.agents_json) };
    });
  }

  /** Resolves an `mcp`-scoped key; chat and a2a keys are refused. Never returns the key. */
  getMcpAccessToken(rawToken: string, audience: string, now = Date.now()): AccountUser | null {
    return this.getMcpAccessPrincipal(rawToken, audience, now)?.user ?? null;
  }

  /** Authenticated principal plus its explicitly issued authority preset; legacy rows read as management. */
  getMcpAccessPrincipal(rawToken: string, audience: string, now = Date.now()): { tokenId: string; user: AccountUser; preset: AccessTokenPreset } | null {
    return guarded(() => {
      timestamp(now);
      tokenAudience(audience);
      if (!validAccessToken(rawToken)) return null;
      const row = this.db.query(`SELECT t.token_id,t.preset,u.user_id,u.username,u.display_name,u.enabled
        FROM account_access_tokens t JOIN app_users u ON u.user_id=t.user_id
        WHERE t.token_digest=? AND t.audience=? AND t.scope='mcp'
          AND t.expires_at>? AND t.revoked=0 AND u.enabled=1`)
        .get(digest(rawToken), audience, now) as (UserRow & { token_id: string; preset: string }) | null;
      return row === null ? null : { tokenId: row.token_id, user: userFromRow(row), preset: row.preset === "usage" ? "usage" : "management" };
    });
  }

  /**
   * Compose a synchronous tenant Registry write and its MCP receipt on this SAME Database connection.
   * Nested Registry transactions use savepoints; any failure must escape this callback to roll everything back.
   * No await or external asynchronous side effects are allowed in the callback.
   */
  mcpIdempotencyTransaction<T>(operation: () => T & (T extends PromiseLike<unknown> ? never : unknown)): T {
    return this.db.transaction(() => {
      // Additive, lazy migration: old receipts retain NULL (unknown request), never a guessed digest.
      // Do not migrate in the constructor: read-only cross-tenant AccountStores must remain read-only.
      const columns = this.db.query("PRAGMA table_info(mcp_tool_idempotency)").all() as Array<{ name: string }>;
      if (!columns.some(column => column.name === "request_digest")) {
        this.db.exec("ALTER TABLE mcp_tool_idempotency ADD COLUMN request_digest TEXT");
      }
      return operation();
    }).immediate();
  }

  /** Request identity and receipt; NULL digest means historical contents cannot be verified. */
  mcpIdempotencyRecord(principal: string, tool: string, key: string): { requestDigest: string | null; response: unknown } | null {
    return this.mcpIdempotencyTransaction(() => guarded(() => {
      const row = this.db.query("SELECT request_digest,response_json FROM mcp_tool_idempotency WHERE principal=? AND tool=? AND idem_key=?")
        .get(identifier(principal), idempotencyTool(tool), idempotencyKey(key)) as { request_digest: string | null; response_json: string } | null;
      return row === null ? null : { requestDigest: row.request_digest, response: JSON.parse(row.response_json) as unknown };
    }));
  }

  /** Raw receipt for legacy callers; not proof that a request matches (use mcpIdempotencyRecord). */
  mcpIdempotency(principal: string, tool: string, key: string): unknown | null {
    return guarded(() => {
      const row = this.db.query("SELECT response_json FROM mcp_tool_idempotency WHERE principal=? AND tool=? AND idem_key=?")
        .get(identifier(principal), idempotencyTool(tool), idempotencyKey(key)) as { response_json: string } | null;
      return row === null ? null : JSON.parse(row.response_json) as unknown;
    });
  }

  /** Claims a never-used key. Age is never evidence that a prior attempt had no side effect. */
  claimMcpIdempotency(principal: string, tool: string, key: string, now = Date.now(), requestDigest: string | null = null): boolean {
    return guarded(() => {
      const owner = identifier(principal), name = idempotencyTool(tool), idem = idempotencyKey(key), at = timestamp(now);
      if (requestDigest !== null && !/^[a-f0-9]{64}$/u.test(requestDigest)) throw new AccountError("INVALID_INPUT");
      return this.mcpIdempotencyTransaction(() => {
        const result = this.db.query(`INSERT INTO mcp_tool_idempotency(principal,tool,idem_key,response_json,created_at,request_digest)
          VALUES(?,?,?,'{}',?,?) ON CONFLICT(principal,tool,idem_key) DO NOTHING`).run(owner, name, idem, at, requestDigest);
        return result.changes === 1;
      });
    });
  }

  /** Stores the tool response for later retries; the claim row must exist. */
  completeMcpIdempotency(principal: string, tool: string, key: string, response: unknown): void {
    guarded(() => {
      const result = this.db.query("UPDATE mcp_tool_idempotency SET response_json=? WHERE principal=? AND tool=? AND idem_key=?")
        .run(JSON.stringify(response), identifier(principal), idempotencyTool(tool), idempotencyKey(key));
      if (result.changes !== 1) throw new AccountError("INVALID_INPUT");
    });
  }

  listAccessTokens(userId: string): AccountAccessTokenMetadata[] {
    return guarded(() => (this.db.query(`SELECT token_id,user_id,audience,scope,preset,agents_json,created_at,expires_at,revoked
      FROM account_access_tokens WHERE user_id=? ORDER BY created_at,token_id`)
      .all(identifier(userId)) as AccessTokenRow[]).map((row) => ({
      tokenId: row.token_id, accountId: row.user_id, audience: row.audience, scope: row.scope,
      preset: row.preset === "usage" ? "usage" : "management", agents: parseAgentRefs(row.agents_json),
      createdAt: row.created_at, expiresAt: row.expires_at, revoked: row.revoked === 1,
    })));
  }

  revokeAccessToken(userId: string, tokenId: string, now = Date.now()): void {
    guarded(() => {
      const at = timestamp(now);
      const result = this.db.query("UPDATE account_access_tokens SET revoked=1, revoked_at=COALESCE(revoked_at, ?) WHERE user_id=? AND token_id=?")
        .run(at, identifier(userId), identifier(tokenId));
      if (result.changes !== 1) throw new AccountError("TOKEN_NOT_FOUND");
    });
  }

  #a2aInviteFromRow(row: AccessTokenRow, resolveAgentName?: (ref: AgentGrantRef) => string | null): A2aInviteMetadata {
    const agents = parseAgentRefs(row.agents_json);
    const primary = agents[0];
    const agentRef = primary === undefined ? "" : `${primary.ownerAccountId}/${primary.agentId}`;
    const agentName = primary === undefined || resolveAgentName === undefined ? null : resolveAgentName(primary);
    return {
      tokenId: row.token_id,
      agentRef,
      agentName,
      label: row.label ?? null,
      wakeOnInbound: row.wake_on_inbound === 1,
      audience: row.audience,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      lastUsedAt: row.last_used_at ?? null,
      revokedAt: row.revoked === 1 ? (row.revoked_at ?? row.created_at) : null,
    };
  }

  /** Lists the caller's `scope = 'a2a'` invite tokens with usage/revocation metadata; never includes plaintext keys or digests. */
  listA2aInvites(userId: string, resolveAgentName?: (ref: AgentGrantRef) => string | null): A2aInviteMetadata[] {
    return guarded(() => {
      const rows = this.db.query(`SELECT token_id,user_id,audience,scope,preset,agents_json,created_at,expires_at,revoked,last_used_at,revoked_at,label,wake_on_inbound
        FROM account_access_tokens WHERE user_id=? AND scope='a2a' ORDER BY created_at DESC, token_id DESC`)
        .all(identifier(userId)) as AccessTokenRow[];
      return rows.map(row => this.#a2aInviteFromRow(row, resolveAgentName));
    });
  }

  /** Reads one `scope = 'a2a'` invite's metadata for `userId`, or null when missing / not owned by `userId`. */
  getA2aInviteMetadata(userId: string, tokenId: string, resolveAgentName?: (ref: AgentGrantRef) => string | null): A2aInviteMetadata | null {
    return guarded(() => {
      const row = this.db.query(`SELECT token_id,user_id,audience,scope,preset,agents_json,created_at,expires_at,revoked,last_used_at,revoked_at,label,wake_on_inbound
        FROM account_access_tokens WHERE user_id=? AND token_id=? AND scope='a2a'`)
        .get(identifier(userId), identifier(tokenId)) as AccessTokenRow | null;
      return row === null ? null : this.#a2aInviteFromRow(row, resolveAgentName);
    });
  }

  /** Updates mutable metadata (`label`, `wakeOnInbound`) of one owned `scope = 'a2a'` invite. Throws `TOKEN_NOT_FOUND` when absent. */
  updateA2aInvite(
    userId: string,
    tokenId: string,
    patch: { label?: string | null; wakeOnInbound?: boolean },
    resolveAgentName?: (ref: AgentGrantRef) => string | null,
  ): A2aInviteMetadata {
    return guarded(() => {
      const uid = identifier(userId);
      const tid = identifier(tokenId);
      const sets: string[] = [];
      const args: Array<string | number | null> = [];
      if (patch.label !== undefined) {
        sets.push("label=?");
        args.push(normalizeInviteLabel(patch.label));
      }
      if (patch.wakeOnInbound !== undefined) {
        if (typeof patch.wakeOnInbound !== "boolean") throw new AccountError("INVALID_INPUT");
        sets.push("wake_on_inbound=?");
        args.push(patch.wakeOnInbound ? 1 : 0);
      }
      if (sets.length === 0) throw new AccountError("INVALID_INPUT");
      args.push(uid, tid);
      const result = this.db.query(`UPDATE account_access_tokens SET ${sets.join(", ")} WHERE user_id=? AND token_id=? AND scope='a2a'`).run(...args);
      if (result.changes !== 1) throw new AccountError("TOKEN_NOT_FOUND");
      const updated = this.getA2aInviteMetadata(uid, tid, resolveAgentName);
      if (updated === null) throw new AccountError("TOKEN_NOT_FOUND");
      return updated;
    });
  }

  /** Immediately revokes one `scope = 'a2a'` invite token owned by `userId`. Throws `TOKEN_NOT_FOUND` for missing/other-scope tokens. */
  revokeA2aInvite(userId: string, tokenId: string, now = Date.now()): void {
    guarded(() => {
      const at = timestamp(now);
      const result = this.db.query("UPDATE account_access_tokens SET revoked=1, revoked_at=COALESCE(revoked_at, ?) WHERE user_id=? AND token_id=? AND scope='a2a'")
        .run(at, identifier(userId), identifier(tokenId));
      if (result.changes !== 1) throw new AccountError("TOKEN_NOT_FOUND");
    });
  }

  listUsers(): AccountUser[] {
    return guarded(() => (this.db.query(
      `SELECT ${USER_COLUMNS} FROM app_users ORDER BY username`,
    ).all() as UserRow[]).map(userFromRow));
  }

  /** The account with exactly this username; letter case does not matter. */
  userByUsername(username: string): AccountUser | null {
    return guarded(() => {
      const row = validUsername(username) ? this.db.query(`SELECT ${USER_COLUMNS} FROM app_users WHERE username=?`).get(username.toLowerCase()) as UserRow | null : null;
      return row === null ? null : userFromRow(row);
    });
  }

  getUser(userId: string): AccountUser | null {
    return guarded(() => {
      const row = this.db.query(`SELECT ${USER_COLUMNS} FROM app_users WHERE user_id=?`).get(identifier(userId)) as UserRow | null;
      return row === null ? null : userFromRow(row);
    });
  }

  /** Everything that was signed in with the old password ends, except the key of this computer itself when it is named. */
  async resetPassword(userId: string, password: string, keepTokenId?: string): Promise<void> {
    try {
      identifier(userId);
      if (!validPassword(password)) throw new AccountError("INVALID_INPUT");
      if (this.getUser(userId) === null) throw new AccountError("USER_NOT_FOUND");
      const passwordHash = await Bun.password.hash(password, PASSWORD_OPTIONS);
      this.db.transaction(() => {
        const result = this.db.query("UPDATE app_users SET password_hash=? WHERE user_id=?").run(passwordHash, userId);
        if (result.changes !== 1) throw new AccountError("USER_NOT_FOUND");
        this.db.query("DELETE FROM account_sessions WHERE user_id=?").run(userId);
        this.db.query("UPDATE account_access_tokens SET revoked=1 WHERE user_id=? AND token_id IS NOT ?").run(userId, keepTokenId ?? null);
      }).immediate();
    } catch (error) {
      throw safeError(error);
    }
  }

  /** Null preserves the legacy settings policy for accounts created before automatic activation. */
  channelTaskPermission(userId: string): boolean | null {
    return guarded(() => {
      const id = identifier(userId);
      // A read-only CLI can inspect a pre-upgrade registry before any writer installs the additive account schema.
      if (this.db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='account_channel_task_permissions'").get() === null) return null;
      const row = this.db.query<{ enabled: number }, [string]>('SELECT enabled FROM account_channel_task_permissions WHERE user_id=?').get(id);
      return row === null ? null : row.enabled === 1;
    });
  }

  setChannelTaskPermission(userId: string, enabled: boolean): void {
    guarded(() => {
      if (typeof enabled !== 'boolean' || this.getUser(userId) === null) throw new AccountError('INVALID_INPUT');
      this.db.query('INSERT INTO account_channel_task_permissions(user_id,enabled) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET enabled=excluded.enabled').run(identifier(userId), enabled ? 1 : 0);
    });
  }

  setUserEnabled(userId: string, enabled: boolean): void {
    guarded(() => {
      identifier(userId);
      if (typeof enabled !== "boolean") throw new AccountError("INVALID_INPUT");
      this.db.transaction(() => {
        const result = this.db.query("UPDATE app_users SET enabled=? WHERE user_id=? RETURNING user_id").get(enabled ? 1 : 0, userId);
        if (result === null) throw new AccountError("USER_NOT_FOUND");
        if (!enabled) {
          this.db.query("DELETE FROM account_sessions WHERE user_id=?").run(userId);
          this.db.query("UPDATE account_access_tokens SET revoked=1 WHERE user_id=?").run(userId);
        }
      }).immediate();
    });
  }

  /** How the account came to be. Null for an unknown account. */
  origin(userId: string): AccountOrigin | null {
    return guarded(() => {
      const row = this.db.query("SELECT origin FROM app_users WHERE user_id=?").get(identifier(userId)) as { origin: AccountOrigin } | null;
      return row === null ? null : row.origin;
    });
  }

  userOrigins(): Map<string, AccountOrigin> {
    return guarded(() => new Map((this.db.query("SELECT user_id,origin FROM app_users").all() as Array<{ user_id: string; origin: AccountOrigin }>)
      .map(row => [row.user_id, row.origin])));
  }

  hasPassword(userId: string): boolean {
    return guarded(() => {
      const row = this.db.query("SELECT password_hash FROM app_users WHERE user_id=?").get(identifier(userId)) as { password_hash: string | null } | null;
      if (row === null) throw new AccountError("USER_NOT_FOUND");
      return row.password_hash !== null;
    });
  }

  /** Sets the first password of a password-less account. An account that already has one must use resetPassword (operator) instead. Other sessions stay valid. */
  async setPassword(userId: string, password: string): Promise<void> {
    try {
      identifier(userId);
      if (!validPassword(password)) throw new AccountError("INVALID_INPUT");
      if (this.getUser(userId) === null) throw new AccountError("USER_NOT_FOUND");
      const passwordHash = await Bun.password.hash(password, PASSWORD_OPTIONS);
      this.db.transaction(() => {
        const result = this.db.query("UPDATE app_users SET password_hash=? WHERE user_id=? AND password_hash IS NULL RETURNING user_id").get(passwordHash, userId);
        if (result === null) throw new AccountError("INVALID_INPUT");
        this.#audit("account.password_set", userId, {}, Date.now());
      }).immediate();
    } catch (error) {
      throw safeError(error);
    }
  }

  /** Accounts created from a DingTalk identity of this corporation (cap accounting). */
  countDingTalkAccounts(corpId: string): number {
    return guarded(() => (this.db.query(`SELECT count(DISTINCT u.user_id) AS n FROM app_users u JOIN account_dingtalk_bindings b ON b.user_id=u.user_id
      WHERE u.origin='dingtalk' AND b.corp_id=?`).get(corpId) as { n: number }).n);
  }

  /** Newest-first audit rows (optionally one user's), for operators and tests. */
  auditEvents(filter: { userId?: string; limit?: number } = {}): Array<{ auditId: string; at: number; event: string; userId: string | null; detail: Record<string, unknown> }> {
    return guarded(() => {
      const limit = Math.min(Math.max(filter.limit ?? 100, 1), 1000);
      const rows = (filter.userId === undefined
        ? this.db.query("SELECT * FROM account_audit ORDER BY at DESC, rowid DESC LIMIT ?").all(limit)
        : this.db.query("SELECT * FROM account_audit WHERE user_id=? ORDER BY at DESC, rowid DESC LIMIT ?").all(filter.userId, limit)) as Array<{ audit_id: string; at: number; event: string; user_id: string | null; detail_json: string }>;
      return rows.map(row => ({ auditId: row.audit_id, at: row.at, event: row.event, userId: row.user_id, detail: JSON.parse(row.detail_json) as Record<string, unknown> }));
    });
  }

  /**
   * A DingTalk staff identity on a trusted connection IS an account (spec D1): one transaction creates the password-less user,
   * its enabled task permission, the auto-provisioned binding and the audit row. When the same corp + staff already has an
   * account through another connection, only a binding for this connection is added to it. `maxPerCorp` caps created accounts.
   */
  registerFromDingTalk(identity: DingTalkIdentity, now = Date.now(), options: { maxPerCorp?: number | null } = {}): DingTalkProvisionResult {
    return guarded(() => {
      timestamp(now);
      if (identity === null || typeof identity !== "object" || identity.subjectKind !== "staff"
        || typeof identity.corpId !== "string" || identity.corpId === "" || typeof identity.subjectId !== "string" || identity.subjectId === "") {
        throw new AccountError("INVALID_INPUT");
      }
      // eslint-disable-next-line no-control-regex
      const nick = (typeof identity.displayName === "string" ? identity.displayName : "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, "").trim().slice(0, 120).trim();
      const displayName = nick === "" ? "钉钉用户" : nick;
      const clean: DingTalkIdentity = { clientId: identity.clientId, corpId: identity.corpId, subjectKind: "staff", subjectId: identity.subjectId, displayName };
      const bindings = this.dingtalkBindings();
      return this.db.transaction((): DingTalkProvisionResult => {
        const owner = bindings.ownerOfStaff(clean);
        if (owner !== null) {
          if (!owner.user.enabled) return { outcome: "refused", reason: "account_disabled" };
          if (owner.sameClient) return { outcome: "existing", user: owner.user };
          bindings.bindAutoProvisioned(owner.user.userId, clean, now);
          this.#audit("binding.linked_connection", owner.user.userId, { corp_id: clean.corpId, subject_id: clean.subjectId, client_id: clean.clientId }, now);
          return { outcome: "linked", user: owner.user };
        }
        const cap = options.maxPerCorp;
        if (cap !== undefined && cap !== null && this.countDingTalkAccounts(clean.corpId) >= cap) return { outcome: "refused", reason: "cap" };
        const user: AccountUser = { userId: randomUUID(), username: this.#freeUsername(dingTalkUsername(clean)), displayName, enabled: true };
        this.db.query("INSERT INTO app_users(user_id,username,display_name,password_hash,enabled,created_at,origin) VALUES(?,?,?,NULL,1,?,'dingtalk')")
          .run(user.userId, user.username, user.displayName, now);
        this.db.query("INSERT INTO account_channel_task_permissions(user_id,enabled) VALUES(?,1)").run(user.userId);
        bindings.bindAutoProvisioned(user.userId, clean, now);
        this.#audit("account.auto_provisioned", user.userId, { corp_id: clean.corpId, subject_id: clean.subjectId, client_id: clean.clientId }, now);
        return { outcome: "created", user };
      }).immediate();
    });
  }

  /**
   * Issues a one-time login link for `userId` to the DingTalk staff `identity` that asked for it. Only the SHA-256 of the token is
   * stored; the raw token is returned once. One link per identity per 30 seconds (LINK_RATE_LIMITED). Used or expired rows older
   * than seven days are pruned here.
   */
  issueLoginLink(input: { userId: string; purpose: LoginLinkPurpose; identity: LoginLinkIdentity; now?: number }): { token: string; expiresAt: number; linkId: string } {
    return guarded(() => {
      const now = timestamp(input.now ?? Date.now());
      identifier(input.userId);
      if (typeof input.purpose !== "string" || !LOGIN_LINK_PURPOSE.test(input.purpose)) throw new AccountError("INVALID_INPUT");
      const { clientId, corpId, subjectId } = input.identity ?? ({} as LoginLinkIdentity);
      if (typeof clientId !== "string" || clientId === "" || typeof corpId !== "string" || typeof subjectId !== "string" || subjectId === "") throw new AccountError("INVALID_INPUT");
      const expiresAt = timestamp(now + LOGIN_LINK_TTL_MS);
      const token = randomBytes(32).toString("base64url");
      const linkId = randomUUID();
      this.db.transaction(() => {
        if (this.isLinkedHistoryAccount(input.userId) || this.db.query("SELECT 1 FROM app_users WHERE user_id=? AND enabled=1").get(input.userId) === null) throw new AccountError("USER_NOT_FOUND");
        // Binding onboarding must not consume the cooldown for the first task's provider connection.
        const last = this.db.query("SELECT max(issued_at) AS at FROM account_login_links WHERE client_id=? AND corp_id=? AND subject_id=? AND (purpose='link_existing')=?")
          .get(clientId, corpId, subjectId, input.purpose === "link_existing" ? 1 : 0) as { at: number | null };
        if (last.at !== null && now - last.at < LOGIN_LINK_COOLDOWN_MS && now >= last.at) throw new AccountError("LINK_RATE_LIMITED");
        this.db.query("DELETE FROM account_login_links WHERE (used_at IS NOT NULL AND used_at<?) OR expires_at<?").run(now - LOGIN_LINK_RETENTION_MS, now - LOGIN_LINK_RETENTION_MS);
        this.db.query(`INSERT INTO account_login_links(link_id,token_digest,user_id,purpose,client_id,corp_id,subject_id,issued_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?)`)
          .run(linkId, digest(token), input.userId, input.purpose, clientId, corpId, subjectId, now, expiresAt);
        this.#audit("login_link.issued", input.userId, { purpose: input.purpose, user_id: input.userId }, now);
      }).immediate();
      return { token, expiresAt, linkId };
    });
  }

  /**
   * Redeems a link: one use only, then a normal 14-day session through the same `#createSession` as a password login. A second
   * use throws LinkReplayedError (and audits `login_link.replayed`); unknown and expired tokens are the same LINK_INVALID.
   */
  consumeLoginLink(rawToken: string, context: { now?: number; agent?: string; ip?: string } = {}): { user: AccountUser; session: AccountSession; purpose: LoginLinkPurpose; identity: LoginLinkIdentity; linkId: string } {
    const now = timestamp(context.now ?? Date.now());
    timestamp(now + SESSION_LIFETIME);
    const agent = clip(context.agent, 256), ip = clip(context.ip, 64);
    let replay: LoginLinkReplayedError | null = null;
    let outcome: { user: AccountUser; session: AccountSession; purpose: LoginLinkPurpose; identity: LoginLinkIdentity; linkId: string } | null = null;
    try {
      if (!validToken(rawToken)) throw new AccountError("LINK_INVALID");
      this.db.transaction(() => {
        const row = this.db.query("SELECT * FROM account_login_links WHERE token_digest=?").get(digest(rawToken)) as LoginLinkRow | null;
        if (row === null) throw new AccountError("LINK_INVALID");
        const record = linkRecord(row);
        if (row.used_at !== null) {
          this.#audit("login_link.replayed", row.user_id, { link_id: row.link_id, agent, ip }, now);
          replay = new LoginLinkReplayedError(row.link_id, row.user_id, record.identity);
          return;
        }
        if (row.expires_at <= now) throw new AccountError("LINK_INVALID");
        const userRow = this.db.query(`SELECT ${USER_COLUMNS} FROM app_users WHERE user_id=? AND enabled=1`).get(row.user_id) as UserRow | null;
        if (userRow === null) throw new AccountError("LINK_INVALID");
        this.db.query("UPDATE account_login_links SET used_at=?,used_agent=?,used_ip=? WHERE link_id=? AND used_at IS NULL").run(now, agent, ip, row.link_id);
        const user = userFromRow(userRow);
        const session = this.#createSession(user, now);
        this.#audit("login_link.used", row.user_id, { link_id: row.link_id, purpose: row.purpose }, now);
        outcome = { user, session, purpose: record.purpose, identity: record.identity, linkId: row.link_id };
      }).immediate();
    } catch (error) {
      throw safeError(error);
    }
    if (replay !== null) throw replay;
    return outcome!;
  }

  /** A link by id (never by token), for the link-existing step. Null when it does not exist (pruned, or its account was deleted). */
  loginLink(linkId: string): LoginLinkRecord | null {
    return guarded(() => {
      const row = this.db.query("SELECT * FROM account_login_links WHERE link_id=?").get(identifier(linkId)) as LoginLinkRow | null;
      return row === null ? null : linkRecord(row);
    });
  }

  /** Accounts retained for history have no login credentials; only the linked target may read their tasks. */
  isLinkedHistoryAccount(userId: string): boolean {
    return guarded(() => this.db.query("SELECT 1 FROM account_linked_history WHERE source_user_id=?").get(identifier(userId)) !== null);
  }

  linkedHistoryOwners(userId: string): string[] {
    return guarded(() => {
      if (this.getUser(userId)?.enabled !== true || this.isLinkedHistoryAccount(userId)) return [];
      return (this.db.query("SELECT source_user_id FROM account_linked_history WHERE target_user_id=? ORDER BY linked_at,source_user_id")
        .all(identifier(userId)) as Array<{ source_user_id: string }>).map(row => row.source_user_id);
    });
  }

  /** Confirm a completed link only to its target, including older tabs consumed before an operator linked it. */
  completedAccountLink(userId: string, linkId: string): boolean {
    return guarded(() => {
      identifier(userId); identifier(linkId);
      if (this.getUser(userId)?.enabled !== true) return false;
      const bindings = this.dingtalkBindings().status(userId).bindings;
      const currentLink = this.loginLink(linkId);
      if (currentLink?.userId === userId && currentLink.purpose === "link_existing" && currentLink.usedAt !== null
        && this.hasPassword(userId) && bindings.some(binding => binding.kind === "linked"
          && binding.identity.clientId === currentLink.identity.clientId && binding.identity.corpId === currentLink.identity.corpId
          && binding.identity.subjectId === currentLink.identity.subjectId)) return true;
      const histories = this.db.query(`SELECT identities_json FROM account_linked_history h
        WHERE h.target_user_id=? AND (h.link_id=? OR EXISTS (
          SELECT 1 FROM account_audit a WHERE a.user_id=h.source_user_id
            AND a.event='login_link.used' AND json_extract(a.detail_json,'$.purpose')='link_existing'
            AND json_extract(a.detail_json,'$.link_id')=?))`).all(userId, linkId, linkId) as Array<{ identities_json: string }>;
      return histories.some(row => (JSON.parse(row.identities_json) as LoginLinkIdentity[]).length > 0
        && (JSON.parse(row.identities_json) as LoginLinkIdentity[]).every(identity =>
        bindings.some(binding => binding.identity.clientId === identity.clientId
          && binding.identity.corpId === identity.corpId && binding.identity.subjectId === identity.subjectId)));
    });
  }

  /** Link identities atomically. Nonempty sources remain intact as history owners; empty sources keep the original cleanup. */
  linkExistingAccount(input: { linkId: string; targetUserId: string; hasData: boolean; now?: number }): {
    fromUserId: string; toUserId: string; username: string; identities: Array<{ clientId: string; corpId: string; subjectId: string }>;
    historyRetained?: true;
  } {
    return guarded(() => {
      const now = timestamp(input.now ?? Date.now());
      identifier(input.linkId); identifier(input.targetUserId);
      return this.db.transaction(() => {
        const previous = this.db.query("SELECT source_user_id,target_user_id,identities_json FROM account_linked_history WHERE link_id=?").get(input.linkId) as { source_user_id: string; target_user_id: string; identities_json: string } | null;
        if (previous !== null) {
          const target = this.getUser(input.targetUserId);
          if (previous.target_user_id !== input.targetUserId || target?.enabled !== true
            || !this.completedAccountLink(input.targetUserId, input.linkId)) throw new AccountError("LINK_INVALID");
          return { fromUserId: previous.source_user_id, toUserId: target.userId, username: target.username,
            identities: JSON.parse(previous.identities_json) as Array<{ clientId: string; corpId: string; subjectId: string }>, historyRetained: true as const };
        }
        const row = this.db.query("SELECT * FROM account_login_links WHERE link_id=?").get(input.linkId) as LoginLinkRow | null;
        if (row === null || row.purpose !== "link_existing" || row.used_at === null || row.expires_at <= now) throw new AccountError("LINK_INVALID");
        const fromUserId = row.user_id;
        if (fromUserId === input.targetUserId) throw new AccountError("INVALID_INPUT");
        const auto = this.db.query("SELECT origin,password_hash FROM app_users WHERE user_id=?").get(fromUserId) as { origin: AccountOrigin; password_hash: string | null } | null;
        const target = this.db.query("SELECT password_hash FROM app_users WHERE user_id=? AND enabled=1").get(input.targetUserId) as { password_hash: string | null } | null;
        if (auto === null || auto.origin !== "dingtalk" || auto.password_hash !== null || target === null || target.password_hash === null) throw new AccountError("LINK_INVALID");
        if (this.isLinkedHistoryAccount(fromUserId) || this.isLinkedHistoryAccount(input.targetUserId)) throw new AccountError("LINK_INVALID");
        const moved = this.db.query("SELECT client_id,corp_id,subject_id FROM account_dingtalk_bindings WHERE user_id=? AND subject_kind='staff' ORDER BY created_at,binding_id")
          .all(fromUserId) as Array<{ client_id: string; corp_id: string; subject_id: string }>;
        const username = (this.db.query("SELECT username FROM app_users WHERE user_id=?").get(input.targetUserId) as { username: string }).username;
        this.db.query("UPDATE account_dingtalk_bindings SET user_id=?,kind='linked' WHERE user_id=?").run(input.targetUserId, fromUserId);
        if (input.hasData) {
          this.db.query("INSERT INTO account_linked_history(source_user_id,target_user_id,link_id,identities_json,linked_at) VALUES(?,?,?,?,?)")
            .run(fromUserId, input.targetUserId, input.linkId, JSON.stringify(moved.map(row => ({ clientId: row.client_id, corpId: row.corp_id, subjectId: row.subject_id }))), now);
          this.db.query("DELETE FROM account_sessions WHERE user_id=?").run(fromUserId);
          this.db.query("UPDATE account_access_tokens SET revoked=1 WHERE user_id=?").run(fromUserId);
          this.db.query("DELETE FROM account_login_links WHERE user_id=?").run(fromUserId);
        } else {
          this.db.query("DELETE FROM app_users WHERE user_id=?").run(fromUserId);
        }
        this.#audit("binding.linked_existing", input.targetUserId, { from_user_id: fromUserId, to_user_id: input.targetUserId }, now);
        return {
          fromUserId, toUserId: input.targetUserId, username,
          ...(input.hasData ? { historyRetained: true as const } : {}),
          identities: moved.map(row => ({ clientId: row.client_id, corpId: row.corp_id, subjectId: row.subject_id })),
        };
      }).immediate();
    });
  }

  #freeUsername(base: string): string {
    for (let n = 1; n < 10_000; n++) {
      const suffix = n === 1 ? "" : `-${n}`;
      const candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
      if (this.db.query("SELECT 1 FROM app_users WHERE username=?").get(candidate) === null) return candidate;
    }
    throw new AccountError("ACCOUNT_OPERATION_FAILED");
  }

  /** For features that keep their own tables (teams) and record who changed what here. */
  recordAudit(event: string, userId: string, detail: Record<string, unknown>, now = Date.now()): void { guarded(() => { this.#audit(event, userId, detail, now); }); }

  #audit(event: string, userId: string | null, detail: Record<string, unknown>, at: number): void {
    this.db.query("INSERT INTO account_audit(audit_id,at,event,user_id,detail_json) VALUES(?,?,?,?,?)")
      .run(randomUUID(), at, event, userId, JSON.stringify(detail));
  }

  #createSession(user: AccountUser, now: number): AccountSession {
    if (this.isLinkedHistoryAccount(user.userId)) throw new AccountError("INVALID_CREDENTIALS");
    const sessionToken = randomBytes(32).toString("base64url");
    const expiresAt = timestamp(now + SESSION_LIFETIME);
    this.db.query(`DELETE FROM account_sessions WHERE token_digest IN (
      SELECT token_digest FROM account_sessions WHERE expires_at<=? ORDER BY expires_at LIMIT 1000
    )`).run(now);
    this.db.query("INSERT INTO account_sessions(token_digest,user_id,expires_at) VALUES(?,?,?)")
      .run(digest(sessionToken), user.userId, expiresAt);
    return { user, sessionToken, expiresAt };
  }
}

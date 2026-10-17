import { Database } from "bun:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AccountUser } from "./store.ts";

export interface DingTalkIdentity {
  clientId: string;
  corpId: string;
  subjectKind: "staff" | "open";
  subjectId: string;
  displayName: string;
}

export interface DingTalkBinding {
  bindingId: string;
  identity: DingTalkIdentity;
  createdAt: number;
}

export interface DingTalkBindingChallenge {
  challengeId: string;
  createdAt: number;
  expiresAt: number;
  status: "waiting" | "observed" | "confirmed" | "cancelled" | "expired";
  identity: DingTalkIdentity | null;
  bindingId: string | null;
}

export const DINGTALK_BINDING_SCHEMA = `
CREATE TABLE IF NOT EXISTS account_dingtalk_bindings (
  binding_id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  client_id TEXT NOT NULL CHECK (length(client_id) BETWEEN 1 AND 256),
  corp_id TEXT NOT NULL CHECK (length(corp_id) BETWEEN 0 AND 256),
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('staff','open')),
  subject_id TEXT NOT NULL CHECK (length(subject_id) BETWEEN 1 AND 256),
  display_name TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 120),
  created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 9007199254740991),
  UNIQUE (client_id,corp_id,subject_kind,subject_id)
);
CREATE INDEX IF NOT EXISTS account_dingtalk_bindings_user ON account_dingtalk_bindings(user_id);
CREATE TABLE IF NOT EXISTS account_dingtalk_binding_challenges (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  challenge_id TEXT NOT NULL UNIQUE,
  code_digest TEXT NOT NULL UNIQUE CHECK (length(code_digest) = 64 AND code_digest NOT GLOB '*[^0-9a-f]*'),
  created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 9007199254740991),
  expires_at INTEGER NOT NULL CHECK (typeof(expires_at) = 'integer' AND expires_at BETWEEN 0 AND 9007199254740991 AND expires_at > created_at),
  status TEXT NOT NULL CHECK (status IN ('waiting','observed','confirmed','cancelled')),
  client_id TEXT CHECK (length(client_id) BETWEEN 1 AND 256),
  corp_id TEXT CHECK (length(corp_id) BETWEEN 0 AND 256),
  subject_kind TEXT CHECK (subject_kind IN ('staff','open')),
  subject_id TEXT CHECK (length(subject_id) BETWEEN 1 AND 256),
  display_name TEXT CHECK (length(display_name) BETWEEN 1 AND 120),
  event_digest TEXT CHECK (length(event_digest) = 64 AND event_digest NOT GLOB '*[^0-9a-f]*'),
  binding_id TEXT REFERENCES account_dingtalk_bindings(binding_id) ON DELETE SET NULL,
  CHECK ((client_id IS NULL AND corp_id IS NULL AND subject_kind IS NULL AND subject_id IS NULL AND display_name IS NULL AND event_digest IS NULL)
    OR (client_id IS NOT NULL AND corp_id IS NOT NULL AND subject_kind IS NOT NULL AND subject_id IS NOT NULL AND display_name IS NOT NULL AND event_digest IS NOT NULL)),
  CHECK (status NOT IN ('observed','confirmed') OR client_id IS NOT NULL),
  CHECK (status <> 'waiting' OR client_id IS NULL),
  CHECK (binding_id IS NULL OR status = 'confirmed')
);
`;

const ERRORS = {
  INVALID_INPUT: { status: 400, message: "Invalid DingTalk binding input." },
  ACCOUNT_UNAVAILABLE: { status: 401, message: "Account is unavailable." },
  CHALLENGE_NOT_FOUND: { status: 404, message: "Binding challenge not found." },
  CHALLENGE_UNAVAILABLE: { status: 409, message: "Binding challenge is unavailable." },
  BINDING_NOT_FOUND: { status: 404, message: "DingTalk binding not found." },
  BINDING_CONFLICT: { status: 409, message: "DingTalk identity is unavailable for binding." },
  ISSUE_RATE_LIMITED: { status: 429, message: "Please wait before requesting another binding code." },
  BINDING_OPERATION_FAILED: { status: 500, message: "DingTalk binding operation failed." },
} as const;

export class DingTalkBindingError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(code: keyof typeof ERRORS) {
    super(ERRORS[code].message);
    this.status = ERRORS[code].status;
    this.code = code;
  }

  override get name(): string { return "DingTalkBindingError"; }
}

interface IdentityRow {
  client_id: string;
  corp_id: string;
  subject_kind: "staff" | "open";
  subject_id: string;
  display_name: string;
}

interface BindingRow extends IdentityRow {
  binding_id: string;
  user_id: string;
  created_at: number;
}

interface ChallengeRow {
  user_id: string;
  challenge_id: string;
  created_at: number;
  expires_at: number;
  status: Exclude<DingTalkBindingChallenge["status"], "expired">;
  client_id: string | null;
  corp_id: string | null;
  subject_kind: "staff" | "open" | null;
  subject_id: string | null;
  display_name: string | null;
  event_digest: string | null;
  binding_id: string | null;
}

const TTL = 600_000;
const COOLDOWN = 30_000;
const IDENTITY_FIELDS = ["clientId", "corpId", "subjectKind", "subjectId", "displayName"];
const IDENTITY_KEY = "client_id=? AND corp_id=? AND subject_kind=? AND subject_id=?";

function guarded<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    // Never attach a driver error/cause: it can contain SQL, identifiers or credentials.
    throw error instanceof DingTalkBindingError ? error : new DingTalkBindingError("BINDING_OPERATION_FAILED");
  }
}

function timestamp(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new DingTalkBindingError("INVALID_INPUT");
  return value;
}

function text(value: unknown, limit: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > limit || value !== value.trim()
    || /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value)) {
    throw new DingTalkBindingError("INVALID_INPUT");
  }
  return value;
}

function checkedIdentity(value: unknown, withName: true): DingTalkIdentity;
function checkedIdentity(value: unknown, withName: false): Omit<DingTalkIdentity, "displayName">;
function checkedIdentity(value: unknown, withName: boolean): Omit<DingTalkIdentity, "displayName"> | DingTalkIdentity {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new DingTalkBindingError("INVALID_INPUT");
  }
  const fields = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(fields).some((field) => typeof field !== "string" || !IDENTITY_FIELDS.includes(field)
    || !("value" in fields[field]!))) {
    throw new DingTalkBindingError("INVALID_INPUT");
  }
  const subjectKind: unknown = fields.subjectKind?.value;
  if (subjectKind !== "staff" && subjectKind !== "open") throw new DingTalkBindingError("INVALID_INPUT");
  const identity: Omit<DingTalkIdentity, "displayName"> = {
    clientId: text(fields.clientId?.value, 256),
    // Older callbacks omit senderCorpId. The configured application remains
    // mandatory; an absent organization is never a wildcard or a cross-app alias.
    corpId: fields.corpId?.value === "" ? "" : text(fields.corpId?.value, 256),
    subjectKind, subjectId: text(fields.subjectId?.value, 256),
  };
  // resolve accepts a complete typed identity too, but never uses the display name as a key.
  const displayName = withName || fields.displayName !== undefined ? text(fields.displayName?.value, 120) : undefined;
  return displayName === undefined ? identity : { ...identity, displayName };
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function identityKey(identity: Omit<DingTalkIdentity, "displayName">): [string, string, string, string] {
  return [identity.clientId, identity.corpId, identity.subjectKind, identity.subjectId];
}

function identityFromRow(row: IdentityRow): DingTalkIdentity {
  return {
    clientId: row.client_id, corpId: row.corp_id, subjectKind: row.subject_kind,
    subjectId: row.subject_id, displayName: row.display_name,
  };
}

function bindingFromRow(row: BindingRow): DingTalkBinding {
  return { bindingId: row.binding_id, identity: identityFromRow(row), createdAt: row.created_at };
}

function challengeFromRow(row: ChallengeRow, now: number): DingTalkBindingChallenge {
  const identity = row.client_id === null || row.corp_id === null || row.subject_kind === null
    || row.subject_id === null || row.display_name === null ? null : identityFromRow({
      client_id: row.client_id, corp_id: row.corp_id, subject_kind: row.subject_kind,
      subject_id: row.subject_id, display_name: row.display_name,
    });
  return {
    challengeId: row.challenge_id, createdAt: row.created_at, expiresAt: row.expires_at,
    status: (row.status === "waiting" || row.status === "observed") && row.expires_at <= now ? "expired" : row.status,
    identity, bindingId: row.binding_id,
  };
}

// ACCOUNT_SCHEMA is installed by the Database owner. This store grants identity bindings only,
// not DingTalk API credentials or execution authority. All mutation decisions use immediate transactions.
export class DingTalkBindingStore {
  constructor(private readonly db: Database) {}

  issue(userId: string, now = Date.now()): { challenge: DingTalkBindingChallenge; code: string } {
    return guarded(() => {
      text(userId, 128);
      timestamp(now);
      const expiresAt = timestamp(now + TTL);
      return this.db.transaction(() => {
        this.#requireEnabled(userId);
        const previous = this.db.query("SELECT created_at FROM account_dingtalk_binding_challenges WHERE user_id=?")
          .get(userId) as { created_at: number } | null;
        if (previous !== null && now - previous.created_at < COOLDOWN) throw new DingTalkBindingError("ISSUE_RATE_LIMITED");
        const code = `vlb_${randomBytes(16).toString("base64url")}`;
        const challenge: DingTalkBindingChallenge = {
          challengeId: randomUUID(), createdAt: now, expiresAt, status: "waiting", identity: null, bindingId: null,
        };
        this.db.query("DELETE FROM account_dingtalk_binding_challenges WHERE user_id=?").run(userId);
        this.db.query(`INSERT INTO account_dingtalk_binding_challenges
          (user_id,challenge_id,code_digest,created_at,expires_at,status) VALUES(?,?,?,?,?,'waiting')`)
          .run(userId, challenge.challengeId, digest(code), now, expiresAt);
        return { challenge, code };
      }).immediate();
    });
  }

  status(userId: string, now = Date.now()): { challenge: DingTalkBindingChallenge | null; bindings: DingTalkBinding[] } {
    return guarded(() => {
      text(userId, 128);
      timestamp(now);
      // A single read snapshot keeps the challenge and binding list consistent during unbind/reissue.
      return this.db.transaction(() => {
        this.#requireEnabled(userId);
        const row = this.db.query("SELECT * FROM account_dingtalk_binding_challenges WHERE user_id=?")
          .get(userId) as ChallengeRow | null;
        const bindings = this.db.query("SELECT * FROM account_dingtalk_bindings WHERE user_id=? ORDER BY created_at,binding_id")
          .all(userId) as BindingRow[];
        return { challenge: row === null ? null : challengeFromRow(row, now), bindings: bindings.map(bindingFromRow) };
      }).deferred();
    });
  }

  // Only a trusted private-message ingress may supply identity/eventId; never expose this via browser HTTP.
  observe(code: string, identity: DingTalkIdentity, eventId: string, now?: number): "observed" | "already_observed" | "unavailable" {
    return guarded(() => {
      if (now !== undefined) timestamp(now);
      if (typeof code !== "string" || !/^vlb_[A-Za-z0-9_-]{22}$/u.test(code)) return "unavailable";
      const candidate = checkedIdentity(identity, true);
      const eventDigest = digest(text(eventId, 512));
      return this.db.transaction(() => {
        // Lock contention must not extend a code's authority past its expiry.
        const at = timestamp(now ?? Date.now());
        const row = this.db.query(`SELECT c.* FROM account_dingtalk_binding_challenges c
          JOIN app_users u ON u.user_id=c.user_id WHERE c.code_digest=? AND u.enabled=1
          AND c.expires_at>? AND c.status IN ('waiting','observed')`)
          .get(digest(code), at) as ChallengeRow | null;
        if (row === null) return "unavailable";
        if (row.status === "observed") {
          return row.event_digest === eventDigest && row.client_id === candidate.clientId && row.corp_id === candidate.corpId
            && row.subject_kind === candidate.subjectKind && row.subject_id === candidate.subjectId ? "already_observed" : "unavailable";
        }
        this.db.query(`UPDATE account_dingtalk_binding_challenges SET status='observed',
          client_id=?,corp_id=?,subject_kind=?,subject_id=?,display_name=?,event_digest=? WHERE challenge_id=?`)
          .run(...identityKey(candidate), candidate.displayName, eventDigest, row.challenge_id);
        return "observed";
      }).immediate();
    });
  }

  /** Possession of a short-lived web-issued code plus trusted private ingress completes authentication. */
  complete(code: string, identity: DingTalkIdentity, eventId: string, now?: number): "bound" | "already_bound" | "unavailable" {
    return guarded(() => {
      if (typeof code !== 'string' || !/^vlb_[A-Za-z0-9_-]{22}$/u.test(code)) return 'unavailable';
      const candidate = checkedIdentity(identity, true);
      text(eventId, 512);
      if (now !== undefined) timestamp(now);
      return this.db.transaction(() => {
        const at = timestamp(now ?? Date.now());
        const row = this.db.query(`SELECT c.* FROM account_dingtalk_binding_challenges c JOIN app_users u ON u.user_id=c.user_id
          WHERE c.code_digest=? AND u.enabled=1 AND c.expires_at>? AND c.status IN ('waiting','observed','confirmed')`)
          .get(digest(code), at) as ChallengeRow | null;
        if (row === null) return 'unavailable';
        if (row.status !== 'waiting' && (row.client_id !== candidate.clientId || row.corp_id !== candidate.corpId
          || row.subject_kind !== candidate.subjectKind || row.subject_id !== candidate.subjectId)) return 'unavailable';
        if (row.status === 'waiting' && this.observe(code, candidate, eventId, at) !== 'observed') return 'unavailable';
        this.confirm(row.user_id, row.challenge_id, at);
        return row.status === 'confirmed' ? 'already_bound' : 'bound';
      }).immediate();
    });
  }

  confirm(userId: string, challengeId: string, now?: number): DingTalkBinding {
    return guarded(() => {
      text(userId, 128);
      text(challengeId, 128);
      if (now !== undefined) timestamp(now);
      return this.db.transaction(() => {
        const at = timestamp(now ?? Date.now());
        this.#requireEnabled(userId);
        const row = this.#ownedChallenge(userId, challengeId);
        if (row.expires_at <= at) throw new DingTalkBindingError("CHALLENGE_UNAVAILABLE");
        if (row.status === "confirmed") {
          const binding = this.db.query("SELECT * FROM account_dingtalk_bindings WHERE user_id=? AND binding_id=?")
            .get(userId, row.binding_id) as BindingRow | null;
          if (binding === null) throw new DingTalkBindingError("CHALLENGE_UNAVAILABLE");
          return bindingFromRow(binding);
        }
        const identity = challengeFromRow(row, at).identity;
        if (row.status !== "observed" || identity === null) throw new DingTalkBindingError("CHALLENGE_UNAVAILABLE");
        // The database unique constraint arbitrates ownership; no cross-user owner data is returned.
        this.db.query(`INSERT INTO account_dingtalk_bindings
          (binding_id,user_id,client_id,corp_id,subject_kind,subject_id,display_name,created_at) VALUES(?,?,?,?,?,?,?,?)
          ON CONFLICT(client_id,corp_id,subject_kind,subject_id) DO NOTHING`)
          .run(randomUUID(), userId, ...identityKey(identity), identity.displayName, at);
        const binding = this.db.query(`SELECT * FROM account_dingtalk_bindings WHERE ${IDENTITY_KEY}`)
          .get(...identityKey(identity)) as BindingRow | null;
        if (binding === null) throw new DingTalkBindingError("BINDING_OPERATION_FAILED");
        if (binding.user_id !== userId) throw new DingTalkBindingError("BINDING_CONFLICT");
        this.db.query("UPDATE account_dingtalk_binding_challenges SET status='confirmed',binding_id=? WHERE user_id=? AND challenge_id=?")
          .run(binding.binding_id, userId, challengeId);
        return bindingFromRow(binding);
      }).immediate();
    });
  }

  cancel(userId: string, challengeId: string, now = Date.now()): void {
    guarded(() => {
      text(userId, 128);
      text(challengeId, 128);
      timestamp(now);
      this.db.transaction(() => {
        this.#requireEnabled(userId);
        const row = this.#ownedChallenge(userId, challengeId);
        if (row.status === "confirmed") throw new DingTalkBindingError("CHALLENGE_UNAVAILABLE");
        this.db.query("UPDATE account_dingtalk_binding_challenges SET status='cancelled',binding_id=NULL WHERE user_id=? AND challenge_id=?")
          .run(userId, challengeId);
      }).immediate();
    });
  }

  unbind(userId: string, bindingId: string, now = Date.now()): void {
    guarded(() => {
      text(userId, 128);
      text(bindingId, 128);
      timestamp(now);
      this.db.transaction(() => {
        this.#requireEnabled(userId);
        const binding = this.db.query("SELECT * FROM account_dingtalk_bindings WHERE user_id=? AND binding_id=?")
          .get(userId, bindingId) as BindingRow | null;
        if (binding === null) throw new DingTalkBindingError("BINDING_NOT_FOUND");
        // Cancel even a newer observed challenge for this identity, not just the original confirmation id.
        this.db.query(`UPDATE account_dingtalk_binding_challenges SET status='cancelled',binding_id=NULL
          WHERE user_id=? AND ${IDENTITY_KEY}`)
          .run(userId, ...identityKey(identityFromRow(binding)));
        this.db.query("DELETE FROM account_dingtalk_bindings WHERE user_id=? AND binding_id=?").run(userId, bindingId);
      }).immediate();
    });
  }

  resolve(identity: Omit<DingTalkIdentity, "displayName">): AccountUser | null {
    return guarded(() => {
      const candidate = checkedIdentity(identity, false);
      const row = this.db.query(`SELECT u.user_id,u.username,u.display_name,u.enabled
        FROM account_dingtalk_bindings b JOIN app_users u ON u.user_id=b.user_id
        WHERE b.client_id=? AND b.corp_id=? AND b.subject_kind=? AND b.subject_id=? AND u.enabled=1`)
        .get(...identityKey(candidate)) as { user_id: string; username: string; display_name: string; enabled: number } | null;
      return row === null ? null : { userId: row.user_id, username: row.username, displayName: row.display_name, enabled: row.enabled === 1 };
    });
  }

  /**
   * The account that already owns this corp + staff on ANY connection (cross-connection match, spec 5.2). `sameClient` says
   * the exact identity key is bound already. Disabled owners are reported too so the caller never creates a second account.
   */
  ownerOfStaff(identity: Omit<DingTalkIdentity, "displayName"> & { displayName?: string }): { user: AccountUser; sameClient: boolean } | null {
    return guarded(() => {
      const candidate = checkedIdentity(identity, false);
      if (candidate.subjectKind !== "staff" || candidate.corpId === "") return null;
      const rows = this.db.query(`SELECT u.user_id,u.username,u.display_name,u.enabled,b.client_id
        FROM account_dingtalk_bindings b JOIN app_users u ON u.user_id=b.user_id
        WHERE b.corp_id=? AND b.subject_kind='staff' AND b.subject_id=? ORDER BY (b.client_id=?) DESC, b.created_at,b.binding_id`)
        .all(candidate.corpId, candidate.subjectId, candidate.clientId) as Array<{ user_id: string; username: string; display_name: string; enabled: number; client_id: string }>;
      const row = rows[0];
      return row === undefined ? null : {
        user: { userId: row.user_id, username: row.username, displayName: row.display_name, enabled: row.enabled === 1 },
        sameClient: row.client_id === candidate.clientId,
      };
    });
  }

  /** Writes a binding created by trusted-ingress auto-provisioning. Runs inside the caller's transaction; the identity key stays unique. */
  bindAutoProvisioned(userId: string, identity: DingTalkIdentity, now = Date.now()): DingTalkBinding {
    return guarded(() => {
      text(userId, 128);
      timestamp(now);
      const candidate = checkedIdentity(identity, true);
      if (candidate.subjectKind !== "staff" || candidate.corpId === "") throw new DingTalkBindingError("INVALID_INPUT");
      this.#requireEnabled(userId);
      const bindingId = randomUUID();
      this.db.query(`INSERT INTO account_dingtalk_bindings
        (binding_id,user_id,client_id,corp_id,subject_kind,subject_id,display_name,created_at) VALUES(?,?,?,?,?,?,?,?)`)
        .run(bindingId, userId, ...identityKey(candidate), candidate.displayName, now);
      return { bindingId, identity: candidate, createdAt: now };
    });
  }

  #requireEnabled(userId: string): void {
    if (this.db.query("SELECT user_id FROM app_users WHERE user_id=? AND enabled=1").get(userId) === null) {
      throw new DingTalkBindingError("ACCOUNT_UNAVAILABLE");
    }
  }

  #ownedChallenge(userId: string, challengeId: string): ChallengeRow {
    const row = this.db.query("SELECT * FROM account_dingtalk_binding_challenges WHERE user_id=? AND challenge_id=?")
      .get(userId, challengeId) as ChallengeRow | null;
    if (row === null) throw new DingTalkBindingError("CHALLENGE_NOT_FOUND");
    return row;
  }
}

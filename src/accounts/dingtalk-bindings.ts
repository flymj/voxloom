import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { AccountUser } from "./store.ts";

export interface DingTalkIdentity {
  clientId: string;
  corpId: string;
  subjectKind: "staff" | "open";
  subjectId: string;
  displayName: string;
}

/** `auto`: written by first-contact provisioning; `linked`: moved here by "关联已有帐号"; `legacy`: bound before R5 to a console account. */
export type DingTalkBindingKind = "auto" | "linked" | "legacy";

export interface DingTalkBinding {
  bindingId: string;
  identity: DingTalkIdentity;
  createdAt: number;
  kind: DingTalkBindingKind;
}

export const DINGTALK_BINDING_SCHEMA = `
DROP TABLE IF EXISTS account_dingtalk_binding_challenges;
CREATE TABLE IF NOT EXISTS account_dingtalk_bindings (
  binding_id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
  client_id TEXT NOT NULL CHECK (length(client_id) BETWEEN 1 AND 256),
  corp_id TEXT NOT NULL CHECK (length(corp_id) BETWEEN 0 AND 256),
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('staff','open')),
  subject_id TEXT NOT NULL CHECK (length(subject_id) BETWEEN 1 AND 256),
  display_name TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 120),
  created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 9007199254740991),
  kind TEXT NOT NULL DEFAULT 'legacy' CHECK (kind IN ('auto','linked','legacy')),
  UNIQUE (client_id,corp_id,subject_kind,subject_id)
);
CREATE INDEX IF NOT EXISTS account_dingtalk_bindings_user ON account_dingtalk_bindings(user_id);
`;

const ERRORS = {
  INVALID_INPUT: { status: 400, message: "Invalid DingTalk binding input." },
  ACCOUNT_UNAVAILABLE: { status: 401, message: "Account is unavailable." },
  BINDING_NOT_FOUND: { status: 404, message: "DingTalk binding not found." },
  BINDING_CONFLICT: { status: 409, message: "DingTalk identity is unavailable for binding." },
  LAST_IDENTITY: { status: 409, message: "钉钉自动创建的帐号不能解除最后一个钉钉身份；如需停用请联系管理员。" },
  BINDING_OPERATION_FAILED: { status: 500, message: "DingTalk binding operation failed." },
} as const;

export class DingTalkBindingError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(code: keyof typeof ERRORS) {
    super(ERRORS[code].message);
    this.status = ERRORS[code].status;
    this.code = code === "LAST_IDENTITY" ? "last_identity" : code;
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
  kind: DingTalkBindingKind;
}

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
  return { bindingId: row.binding_id, identity: identityFromRow(row), createdAt: row.created_at, kind: row.kind };
}

// ACCOUNT_SCHEMA is installed by the Database owner. This store grants identity bindings only,
// not DingTalk API credentials or execution authority. All mutation decisions use immediate transactions.
export class DingTalkBindingStore {
  constructor(private readonly db: Database) {}

  status(userId: string): { bindings: DingTalkBinding[] } {
    return guarded(() => {
      text(userId, 128);
      this.#requireEnabled(userId);
      const bindings = this.db.query("SELECT * FROM account_dingtalk_bindings WHERE user_id=? ORDER BY created_at,binding_id")
        .all(userId) as BindingRow[];
      return { bindings: bindings.map(bindingFromRow) };
    });
  }

  /** The last identity of a DingTalk-created account cannot go (it would be unreachable); everything else may be unbound. */
  unbind(userId: string, bindingId: string): void {
    guarded(() => {
      text(userId, 128);
      text(bindingId, 128);
      this.db.transaction(() => {
        this.#requireEnabled(userId);
        const binding = this.db.query("SELECT * FROM account_dingtalk_bindings WHERE user_id=? AND binding_id=?")
          .get(userId, bindingId) as BindingRow | null;
        if (binding === null) throw new DingTalkBindingError("BINDING_NOT_FOUND");
        const origin = this.db.query("SELECT origin FROM app_users WHERE user_id=?").get(userId) as { origin: string } | null;
        const count = (this.db.query("SELECT count(*) AS n FROM account_dingtalk_bindings WHERE user_id=?").get(userId) as { n: number }).n;
        if (origin?.origin === "dingtalk" && count <= 1) throw new DingTalkBindingError("LAST_IDENTITY");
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
        (binding_id,user_id,client_id,corp_id,subject_kind,subject_id,display_name,created_at,kind) VALUES(?,?,?,?,?,?,?,?,'auto')`)
        .run(bindingId, userId, ...identityKey(candidate), candidate.displayName, now);
      return { bindingId, identity: candidate, createdAt: now, kind: "auto" };
    });
  }

  #requireEnabled(userId: string): void {
    if (this.db.query("SELECT user_id FROM app_users WHERE user_id=? AND enabled=1").get(userId) === null) {
      throw new DingTalkBindingError("ACCOUNT_UNAVAILABLE");
    }
  }
}

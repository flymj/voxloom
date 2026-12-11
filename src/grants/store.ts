import { Database } from "bun:sqlite";
import { configureSqliteJournalMode } from "../storage/sqlite-mode.ts";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { canChangeStatus, canIssue, canRevoke, canUpdate, isWithdrawal } from "./authorize.ts";
import {
  GrantActorSchema, GrantAudienceSchema, GrantBindingsSchema, GrantFamilySchema, GrantItemsSchema, GrantPolicySchema, GrantPrincipalSchema,
  defaultPolicy, isCredentialFamily, itemFromParts, itemKey, itemParts, itemsProblem,
  type CapabilityGrant, type GrantActor, type GrantAudience, type GrantBindings, type GrantDraft, type GrantErrorCode, type GrantFamily,
  type GrantItem, type GrantPatch, type GrantPolicy, type GrantPrincipal, type GrantStatus, type SkillGrantLevels,
} from "./model.ts";
import { maxSkillLevel, skillLevelRank, SKILL_LEVEL_LABEL, type SkillAccessLevel } from "../skills/skill-access.ts";

export const GRANT_SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE grants(
  grant_id TEXT PRIMARY KEY, schema_version INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL,
  family TEXT NOT NULL CHECK(family IN ('mcp','plugin','skill')),
  status TEXT NOT NULL CHECK(status IN ('active','suspended','revoked')), status_reason TEXT,
  principal_kind TEXT NOT NULL CHECK(principal_kind IN ('account','platform')), principal_account_id TEXT,
  audience_kind TEXT NOT NULL CHECK(audience_kind IN ('installation_members','self','a2a_key','schedule','child_of')),
  audience_host_account_id TEXT NOT NULL, audience_ref TEXT NOT NULL, audience_binding_epoch INTEGER,
  policy_json TEXT NOT NULL, bindings_json TEXT NOT NULL,
  issued_by_kind TEXT NOT NULL CHECK(issued_by_kind IN ('operator','account')), issued_by_account_id TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  CHECK((principal_kind='account') = (principal_account_id IS NOT NULL)));
CREATE UNIQUE INDEX grants_live ON grants(family, audience_kind, audience_host_account_id, audience_ref) WHERE status <> 'revoked';
CREATE INDEX grants_principal ON grants(principal_kind, principal_account_id);
CREATE TABLE grant_items(grant_id TEXT NOT NULL REFERENCES grants(grant_id), ordinal INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('mcp_tool','plugin','skill','skill_library')),
  ref_json TEXT NOT NULL, access TEXT CHECK(access IN ('read','write')), PRIMARY KEY(grant_id, ordinal));
CREATE TABLE grant_audit(audit_id TEXT PRIMARY KEY, grant_id TEXT NOT NULL, action TEXT NOT NULL
  CHECK(action IN ('created','updated','suspended','resumed','revoked','withdrawn')),
  actor_kind TEXT NOT NULL, actor_account_id TEXT, revision INTEGER NOT NULL, detail_json TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX grant_audit_grant ON grant_audit(grant_id, at);
`;

export class GrantError extends Error {
  constructor(readonly code: GrantErrorCode, readonly status: number, message?: string, readonly extra: Record<string, unknown> = {}) {
    super(message ?? code); this.name = "GrantError";
  }
}
export class GrantConfirmationRequired extends GrantError {
  readonly details: { preview: string; changes: string[]; required?: string[] };
  constructor(details: { preview: string; changes: string[]; required?: string[] }) {
    super("confirmation_required", 409, "confirmation_required", { details }); this.name = "GrantConfirmationRequired"; this.details = details;
  }
}
export class GrantRevisionConflict extends GrantError {
  constructor(readonly currentRevision: number) { super("grant_revision_conflict", 409, "grant_revision_conflict", { currentRevision }); this.name = "GrantRevisionConflict"; }
}

export interface GrantAckOptions {
  acknowledged?: readonly string[]
  /** Skill grants: lets the store derive maxLevel and require `grant:skill:write` / `grant:skill:high`. Absent: no level handling. */
  skillLevels?: SkillGrantLevels | undefined
}
export interface GrantAuditRow { auditId: string; grantId: string; action: string; actor: GrantActor; revision: number; detail: Record<string, unknown>; at: number }
export interface GrantListFilter {
  family?: GrantFamily; status?: GrantStatus;
  audience?: { kind?: GrantAudience["kind"]; hostAccountId?: string; ref?: string };
  principal?: GrantPrincipal;
}

interface GrantRow {
  grant_id: string; schema_version: number; revision: number; family: GrantFamily; status: GrantStatus; status_reason: string | null;
  principal_kind: "account" | "platform"; principal_account_id: string | null;
  audience_kind: GrantAudience["kind"]; audience_host_account_id: string; audience_ref: string; audience_binding_epoch: number | null;
  policy_json: string; bindings_json: string; issued_by_kind: "operator" | "account"; issued_by_account_id: string | null;
  created_at: number; updated_at: number;
}

function invalid(message: string): never { throw new GrantError("grant_invalid", 400, message); }
function parse<T>(schema: { safeParse(v: unknown): { success: true; data: T } | { success: false; error: { issues: Array<{ path: PropertyKey[]; message: string }> } } }, value: unknown, label: string): T {
  const r = schema.safeParse(value);
  if (!r.success) invalid(`${label}: ${r.error.issues.map((i) => `${i.path.join(".")} ${i.message}`.trim()).join("; ")}`);
  return r.data;
}

const CONFIRM_RANK = { requester: 1, principal: 1, none: 0 } as const;
const BUDGET_KEYS = ["perRun", "perRunWrites", "perHourWrites", "concurrentRuns"] as const;

/** Human-readable list of policy loosenings from `before` to `after`. */
function policyLoosenings(before: GrantPolicy, after: GrantPolicy): string[] {
  const out: string[] = [];
  for (const k of BUDGET_KEYS) {
    const b = before.budgets[k], a = after.budgets[k];
    if (b !== undefined && (a === undefined || a > b)) out.push(`预算 ${k} 放宽`);
  }
  if (!before.network && after.network) out.push("允许联网");
  if (CONFIRM_RANK[after.confirmWrites] < CONFIRM_RANK[before.confirmWrites]) out.push("写操作确认放宽为无需确认");
  return out;
}

function summarizeItems(items: GrantItem[], levels?: (item: GrantItem) => string): string {
  if (items.some((i) => i.kind === "skill_library")) return "整个 skill 库（包含以后新加入的 skill）";
  const label = (i: GrantItem) => i.kind === "mcp_tool" ? `${i.serverId}/${i.tool}(${i.access})` : i.kind === "plugin" ? i.pluginId : i.kind === "skill" ? `${i.name}${levels?.(i) ?? ""}` : "";
  const names = items.slice(0, 5).map(label).join("、");
  return `${items.length} 项：${names}${items.length > 5 ? " 等" : ""}`;
}
const FAMILY_LABEL: Record<GrantFamily, string> = { mcp: "MCP 工具", plugin: "插件", skill: "Skill" };
function describeGrant(family: GrantFamily, principal: GrantPrincipal, audience: GrantAudience, items: GrantItem[], plan?: SkillLevelPlan | null): string {
  const who = principal.kind === "platform" ? "平台" : `账号 ${principal.accountId}`;
  return `授予类型：${FAMILY_LABEL[family]}；来源：${who}；对象：${audience.kind} ${audience.ref}（宿主 ${audience.hostAccountId}）；内容：${summarizeItems(items, plan?.tag)}${plan?.preview ?? ""}`;
}

interface SkillLevelPlan {
  maxLevel: SkillAccessLevel; keys: string[]; changes: string[]; preview: string; tag: (item: GrantItem) => string;
}

/**
 * Levels of a skill grant. The ceiling (`maxLevel`) is the explicit one if given, else the old one raised to cover the
 * skills being added; raising it past write / high needs `grant:skill:write` / `grant:skill:high` on top of `grant:skill`.
 */
function planSkillLevels(levels: SkillGrantLevels, principal: GrantPrincipal, items: GrantItem[], added: GrantItem[], oldMax: SkillAccessLevel, explicit: SkillAccessLevel | undefined): SkillLevelPlan {
  const levelOfSkill = (name: string): SkillAccessLevel => levels.levelOf(principal, name) ?? "write";
  const library = levels.library(principal);
  const contentOf = (list: GrantItem[]): SkillAccessLevel => maxSkillLevel(...list.map((i) => i.kind === "skill_library" ? library.max : i.kind === "skill" ? levelOfSkill(i.name) : "read"));
  const maxLevel = explicit ?? maxSkillLevel(oldMax, contentOf(added));
  const keys = (["write", "high"] as const).filter((l) => skillLevelRank(maxLevel) >= skillLevelRank(l) && skillLevelRank(oldMax) < skillLevelRank(l)).map((l) => `grant:skill:${l}`);
  const changes: string[] = [];
  for (const i of added) {
    const l = i.kind === "skill" ? levelOfSkill(i.name) : i.kind === "skill_library" ? library.max : "read";
    if (l !== "read") changes.push(`${i.kind === "skill" ? `新增${SKILL_LEVEL_LABEL[l]}级 Skill ${i.name}` : `新增整库共享（含${SKILL_LEVEL_LABEL[l]}级 Skill）`}`);
  }
  if (skillLevelRank(maxLevel) > skillLevelRank(oldMax)) changes.push(`最高共享级别提升为${SKILL_LEVEL_LABEL[maxLevel]}`);
  const tag = (i: GrantItem): string => i.kind === "skill" && levelOfSkill(i.name) !== "read" ? `「${levelOfSkill(i.name) === "high" ? "高风险" : "写"}」` : "";
  const preview = items.some((i) => i.kind === "skill_library")
    ? `；库中当前有 ${library.write} 个写、${library.high} 个高风险 Skill；以后加入库的高风险 Skill 需要重新确认；本授予最高共享级别：${SKILL_LEVEL_LABEL[maxLevel]}`
    : `；本授予最高共享级别：${SKILL_LEVEL_LABEL[maxLevel]}`;
  return { maxLevel, keys, changes, preview, tag };
}

export class GrantStore {
  private constructor(private readonly db: Database, private readonly now: () => number) {}

  static open(platformRoot: string, options: { now?: () => number } = {}): GrantStore {
    const dir = join(platformRoot, "control");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, "capability-grants.sqlite");
    const db = new Database(path, { create: true });
    try { chmodSync(path, 0o600); } catch { /* best effort on exotic filesystems */ }
    configureSqliteJournalMode(db, { path });
    db.exec("PRAGMA foreign_keys = ON;");
    const version = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (version === 0) db.transaction(() => { db.exec(SCHEMA); db.exec(`PRAGMA user_version = ${GRANT_SCHEMA_VERSION}`); }).immediate();
    else if (version !== GRANT_SCHEMA_VERSION) { db.close(); throw new Error(`capability-grants schema version ${version} is not supported`); }
    return new GrantStore(db, options.now ?? Date.now);
  }

  close(): void { this.db.close(); }
  schemaVersion(): number { return (this.db.query("PRAGMA user_version").get() as { user_version: number }).user_version; }

  create(actor: GrantActor, draft: GrantDraft, options: GrantAckOptions = {}): CapabilityGrant {
    parse(GrantActorSchema, actor, "actor");
    const family = parse(GrantFamilySchema, draft.family, "family");
    const principal = parse(GrantPrincipalSchema, draft.principal, "principal");
    const audience = parse(GrantAudienceSchema, draft.audience, "audience");
    const items = parse(GrantItemsSchema, draft.items, "items");
    const problem = itemsProblem(family, items); if (problem) invalid(problem);
    const base = defaultPolicy(family);
    const policy = parse(GrantPolicySchema, { ...base, ...draft.policy, budgets: draft.policy?.budgets ?? base.budgets }, "policy");
    const bindings = parse(GrantBindingsSchema, draft.bindings ?? {}, "bindings");
    if (!canIssue(actor, { principal, audience })) throw new GrantError("grant_forbidden", 403);
    const plan = family === "skill" && options.skillLevels !== undefined
      ? planSkillLevels(options.skillLevels, principal, items, items, "read", draft.policy?.maxLevel) : null;
    if (plan !== null) policy.maxLevel = plan.maxLevel;

    return this.db.transaction(() => {
      this.requireAck(options, family, describeGrant(family, principal, audience, items, plan), ["新建授予", ...(plan?.changes ?? [])], plan?.keys);
      if (isCredentialFamily(family)) {
        const other = this.db.query(`SELECT grant_id FROM grants WHERE audience_kind=? AND audience_host_account_id=? AND audience_ref=? AND status<>'revoked' AND family<>'skill' AND family<>? LIMIT 1`)
          .get(audience.kind, audience.hostAccountId, audience.ref, family);
        if (other) throw new GrantError("grant_credential_conflict", 409);
      }
      const live = this.db.query(`SELECT grant_id FROM grants WHERE family=? AND audience_kind=? AND audience_host_account_id=? AND audience_ref=? AND status<>'revoked'`)
        .get(family, audience.kind, audience.hostAccountId, audience.ref);
      if (live) throw new GrantError("grant_conflict", 409);
      const id = randomUUID(), at = this.now();
      this.db.query(`INSERT INTO grants(grant_id, schema_version, revision, family, status, status_reason, principal_kind, principal_account_id,
          audience_kind, audience_host_account_id, audience_ref, audience_binding_epoch, policy_json, bindings_json, issued_by_kind, issued_by_account_id, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, GRANT_SCHEMA_VERSION, 1, family, "active", null, principal.kind, principal.kind === "account" ? principal.accountId : null,
          audience.kind, audience.hostAccountId, audience.ref, audience.bindingEpoch, JSON.stringify(policy), JSON.stringify(bindings),
          actor.kind, actor.kind === "account" ? actor.accountId : null, at, at);
      this.writeItems(id, items);
      this.audit_(id, "created", actor, 1, { items: items.length, acknowledged: [...(options.acknowledged ?? [])] }, at);
      return this.must(id);
    }).immediate();
  }

  update(actor: GrantActor, grantId: string, patch: GrantPatch, expectedRevision: number, options: GrantAckOptions = {}): CapabilityGrant {
    parse(GrantActorSchema, actor, "actor");
    return this.db.transaction(() => {
      const grant = this.mutable(actor, grantId, expectedRevision, canUpdate);
      const items = patch.items === undefined ? grant.items : parse(GrantItemsSchema, patch.items, "items");
      const problem = itemsProblem(grant.family, items); if (problem) invalid(problem);
      const policy = patch.policy === undefined ? grant.policy : parse(GrantPolicySchema, {
        ...grant.policy, ...patch.policy, budgets: patch.policy.budgets ?? grant.policy.budgets }, "policy");
      const bindings = patch.bindings === undefined ? grant.bindings : parse(GrantBindingsSchema, patch.bindings, "bindings");

      const oldKeys = new Map(grant.items.map((i) => [itemKey(i), i]));
      const changes: string[] = [];
      for (const i of items) {
        const old = oldKeys.get(itemKey(i));
        if (!old) changes.push(`新增 ${summarizeItems([i])}`);
        else if (old.kind === "mcp_tool" && i.kind === "mcp_tool" && old.access === "read" && i.access === "write") changes.push(`升级为写权限 ${summarizeItems([i])}`);
      }
      changes.push(...policyLoosenings(grant.policy, policy));
      const added = items.filter((i) => !oldKeys.has(itemKey(i)));
      const plan = grant.family === "skill" && options.skillLevels !== undefined
        ? planSkillLevels(options.skillLevels, grant.principal, items, added, grant.policy.maxLevel ?? "write", patch.policy?.maxLevel) : null;
      if (plan !== null) {
        policy.maxLevel = plan.maxLevel;
        for (const c of plan.changes) if (!changes.includes(c)) changes.push(c);
      }
      this.requireAck(options, grant.family, describeGrant(grant.family, grant.principal, grant.audience, items, plan), changes, plan?.keys);

      const at = this.now(), revision = grant.revision + 1;
      this.db.query(`UPDATE grants SET revision=?, policy_json=?, bindings_json=?, updated_at=? WHERE grant_id=?`)
        .run(revision, JSON.stringify(policy), JSON.stringify(bindings), at, grantId);
      if (patch.items !== undefined) { this.db.query(`DELETE FROM grant_items WHERE grant_id=?`).run(grantId); this.writeItems(grantId, items); }
      this.audit_(grantId, "updated", actor, revision, { items: items.length, expanded: changes.length > 0, changes, acknowledged: [...(options.acknowledged ?? [])], ...(policy.maxLevel === undefined ? {} : { maxLevel: policy.maxLevel }) }, at);
      return this.must(grantId);
    }).immediate();
  }

  suspend(actor: GrantActor, grantId: string, expectedRevision: number, reason?: string): CapabilityGrant {
    return this.setStatus(actor, grantId, expectedRevision, "active", "suspended", "suspended", reason);
  }
  resume(actor: GrantActor, grantId: string, expectedRevision: number): CapabilityGrant {
    return this.setStatus(actor, grantId, expectedRevision, "suspended", "active", "resumed");
  }

  revoke(actor: GrantActor, grantId: string, expectedRevision: number, reason?: string): CapabilityGrant {
    parse(GrantActorSchema, actor, "actor");
    return this.db.transaction(() => {
      const grant = this.must(grantId);
      if (!canRevoke(actor, grant)) throw new GrantError("grant_forbidden", 403);
      if (grant.revision !== expectedRevision) throw new GrantRevisionConflict(grant.revision);
      if (grant.status === "revoked") throw new GrantError("grant_conflict", 409, "grant_revoked");
      const at = this.now(), revision = grant.revision + 1;
      this.db.query(`UPDATE grants SET status='revoked', status_reason=?, revision=?, updated_at=? WHERE grant_id=?`).run(reason ?? null, revision, at, grantId);
      this.audit_(grantId, isWithdrawal(actor, grant) ? "withdrawn" : "revoked", actor, revision, reason ? { reason } : {}, at);
      return this.must(grantId);
    }).immediate();
  }

  get(grantId: string): CapabilityGrant | null {
    const row = this.db.query(`SELECT * FROM grants WHERE grant_id=?`).get(grantId) as GrantRow | null;
    return row ? this.hydrate(row) : null;
  }

  list(filter: GrantListFilter = {}): CapabilityGrant[] {
    const where: string[] = [], args: Array<string | number> = [];
    const add = (sql: string, v: string) => { where.push(sql); args.push(v); };
    if (filter.family) add("family=?", filter.family);
    if (filter.status) add("status=?", filter.status);
    if (filter.audience?.kind) add("audience_kind=?", filter.audience.kind);
    if (filter.audience?.hostAccountId) add("audience_host_account_id=?", filter.audience.hostAccountId);
    if (filter.audience?.ref) add("audience_ref=?", filter.audience.ref);
    if (filter.principal) {
      add("principal_kind=?", filter.principal.kind);
      if (filter.principal.kind === "account") add("principal_account_id=?", filter.principal.accountId);
    }
    const rows = this.db.query(`SELECT * FROM grants ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at, grant_id`).all(...args) as GrantRow[];
    return rows.map((r) => this.hydrate(r));
  }

  audit(grantId: string): GrantAuditRow[] {
    const rows = this.db.query(`SELECT * FROM grant_audit WHERE grant_id=? ORDER BY revision, rowid`).all(grantId) as Array<{
      audit_id: string; grant_id: string; action: string; actor_kind: "operator" | "account"; actor_account_id: string | null; revision: number; detail_json: string; at: number }>;
    return rows.map((r) => ({ auditId: r.audit_id, grantId: r.grant_id, action: r.action,
      actor: r.actor_kind === "operator" ? { kind: "operator" } : { kind: "account", accountId: r.actor_account_id! },
      revision: r.revision, detail: JSON.parse(r.detail_json) as Record<string, unknown>, at: r.at }));
  }

  private setStatus(actor: GrantActor, grantId: string, expectedRevision: number, from: GrantStatus, to: GrantStatus,
    action: "suspended" | "resumed", reason?: string): CapabilityGrant {
    parse(GrantActorSchema, actor, "actor");
    return this.db.transaction(() => {
      const grant = this.mutable(actor, grantId, expectedRevision, canChangeStatus, from);
      const at = this.now(), revision = grant.revision + 1;
      this.db.query(`UPDATE grants SET status=?, status_reason=?, revision=?, updated_at=? WHERE grant_id=?`).run(to, to === "suspended" ? reason ?? null : null, revision, at, grantId);
      this.audit_(grantId, action, actor, revision, reason ? { reason } : {}, at);
      return this.must(grantId);
    }).immediate();
  }

  /** Load for a write: exists, actor allowed, revision matches, not revoked, status as required. */
  private mutable(actor: GrantActor, grantId: string, expectedRevision: number, allowed: typeof canChangeStatus, requireStatus?: GrantStatus): CapabilityGrant {
    const grant = this.must(grantId);
    if (!allowed(actor, grant)) throw new GrantError("grant_forbidden", 403);
    if (grant.revision !== expectedRevision) throw new GrantRevisionConflict(grant.revision);
    if (grant.status === "revoked") throw new GrantError("grant_conflict", 409, "grant_revoked");
    if (requireStatus && grant.status !== requireStatus) throw new GrantError("grant_conflict", 409, `grant_not_${requireStatus}`);
    return grant;
  }

  private requireAck(options: GrantAckOptions, family: GrantFamily, preview: string, changes: string[], levelKeys: readonly string[] = []): void {
    if (changes.length === 0) return;
    const required = [`grant:${family}`, ...levelKeys];
    if (required.some((key) => !options.acknowledged?.includes(key))) {
      throw new GrantConfirmationRequired({ preview, changes, ...(levelKeys.length === 0 ? {} : { required }) });
    }
  }

  private must(grantId: string): CapabilityGrant {
    const g = this.get(grantId);
    if (!g) throw new GrantError("grant_not_found", 404);
    return g;
  }

  private writeItems(grantId: string, items: GrantItem[]): void {
    const insert = this.db.query(`INSERT INTO grant_items(grant_id, ordinal, kind, ref_json, access) VALUES (?,?,?,?,?)`);
    items.forEach((item, ordinal) => { const p = itemParts(item); insert.run(grantId, ordinal, p.kind, JSON.stringify(p.ref), p.access); });
  }

  private audit_(grantId: string, action: string, actor: GrantActor, revision: number, detail: Record<string, unknown>, at: number): void {
    this.db.query(`INSERT INTO grant_audit(audit_id, grant_id, action, actor_kind, actor_account_id, revision, detail_json, at) VALUES (?,?,?,?,?,?,?,?)`)
      .run(randomUUID(), grantId, action, actor.kind, actor.kind === "account" ? actor.accountId : null, revision, JSON.stringify(detail), at);
  }

  private hydrate(r: GrantRow): CapabilityGrant {
    const items = (this.db.query(`SELECT kind, ref_json, access FROM grant_items WHERE grant_id=? ORDER BY ordinal`).all(r.grant_id) as Array<{ kind: string; ref_json: string; access: string | null }>)
      .map((i) => itemFromParts(i.kind, i.ref_json, i.access));
    return {
      grantId: r.grant_id, schemaVersion: r.schema_version, revision: r.revision, family: r.family, status: r.status, statusReason: r.status_reason,
      principal: r.principal_kind === "platform" ? { kind: "platform" } : { kind: "account", accountId: r.principal_account_id! },
      audience: { kind: r.audience_kind, hostAccountId: r.audience_host_account_id, ref: r.audience_ref, bindingEpoch: r.audience_binding_epoch },
      items, policy: JSON.parse(r.policy_json) as GrantPolicy, bindings: JSON.parse(r.bindings_json) as GrantBindings,
      issuedBy: r.issued_by_kind === "operator" ? { kind: "operator" } : { kind: "account", accountId: r.issued_by_account_id! },
      createdAt: r.created_at, updatedAt: r.updated_at,
    };
  }
}

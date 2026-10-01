import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { targetIdSchema, targetPathSchema, targetRevisionSchema, targetTimestampSchema } from "./target-model.ts";

const uuid = z.string().uuid().transform((value) => value.toLowerCase());
const operatorId = z.string().min(1).max(128).refine((value) => value.trim() === value && !/[\u0000-\u001f\u007f-\u009f]/u.test(value));
const evidenceId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$/u);
export const taskGrantTargetSchema = z.object({ targetId: targetIdSchema, configVersion: targetRevisionSchema }).strict();
const targetSet = z.array(taskGrantTargetSchema).max(64).refine((values) => new Set(values.map((v) => v.targetId)).size === values.length, "duplicate target IDs");
export const taskGrantOperationSchema = z.enum(["exec", "read", "collect", "handle_read", "handle_cancel"]);
const operationSet = z.array(taskGrantOperationSchema).max(5).refine((values) => new Set(values).size === values.length, "duplicate operation kinds");
/** Empty sets mean no authority, never wildcard/full access. Paths are literal,
 * normalized POSIX roots; lexical containment is not filesystem/symlink enforcement. */
export const taskGrantScopeSchema = z.object({
  targetIds: targetSet,
  operationKinds: operationSet,
  sideEffectCeiling: z.enum(["read_only", "diagnostic", "mutating"]),
  pathScopes: z.array(targetPathSchema).max(64).refine((values) => new Set(values).size === values.length, "duplicate path roots"),
}).strict().refine((scope) => !scope.operationKinds.includes("exec") || scope.sideEffectCeiling === "mutating", "exec requires mutating ceiling");
export const taskGrantGranteeSchema = z.object({ installationId: uuid, operatorId, agentId: uuid, bindingEpoch: targetRevisionSchema }).strict();
export const taskGrantIssuerSchema = z.object({ operatorId, surface: z.enum(["console", "workbench", "human_turn"]), sourceEventId: evidenceId }).strict();
const taskGrantIssueFields = z.object({
  taskId: uuid, grantee: taskGrantGranteeSchema, issuer: taskGrantIssuerSchema,
  scope: taskGrantScopeSchema, expiresAt: targetTimestampSchema,
}).strict();
/** New grants have no CAS token; reissues must name both predecessor ID and revision. */
export const taskGrantIssueSchema = z.union([
  taskGrantIssueFields.extend({ supersedes: z.null().optional() }).strict(),
  taskGrantIssueFields.extend({ supersedes: uuid, expectedSupersededRevision: targetRevisionSchema }).strict(),
]);
export const taskGrantSchema = z.object({
  grantId: uuid, revision: targetRevisionSchema, supersedes: uuid.nullable(), taskId: uuid,
  grantee: taskGrantGranteeSchema, issuer: taskGrantIssuerSchema, scope: taskGrantScopeSchema,
  issuedAt: targetTimestampSchema, expiresAt: targetTimestampSchema, revokedAt: targetTimestampSchema.nullable(),
}).strict().refine((grant) => grant.expiresAt > grant.issuedAt, "expiry must follow issuance")
  .refine((grant) => grant.revokedAt === null || grant.revokedAt >= grant.issuedAt, "revocation predates issuance")
  .refine((grant) => grant.supersedes !== grant.grantId, "cannot supersede self");
export const taskGrantNarrowSchema = z.object({ scope: taskGrantScopeSchema.optional(), expiresAt: targetTimestampSchema.optional() }).strict()
  .refine((input) => input.scope !== undefined || input.expiresAt !== undefined, "restriction required");
export type TaskGrant = z.output<typeof taskGrantSchema>;
export type TaskGrantIssueInput = z.input<typeof taskGrantIssueSchema>;
export type TaskGrantScope = z.output<typeof taskGrantScopeSchema>;
export type TaskGrantIssuer = z.output<typeof taskGrantIssuerSchema>;
export type TaskGrantNarrowInput = z.input<typeof taskGrantNarrowSchema>;

export const taskGrantCallDigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/u, "expected sha256: followed by 64 lowercase hex characters");
export const approvalWaiversSchema = z.object({
  targetIds: targetSet,
  operationKinds: operationSet,
}).strict().refine((waives) => waives.targetIds.length + waives.operationKinds.length > 0, "at least one enumeration waiver required");
const approvalFields = z.object({
  grantId: uuid, grantRevision: targetRevisionSchema, callDigest: taskGrantCallDigestSchema,
  operatorId, expiresAt: targetTimestampSchema, waives: approvalWaiversSchema,
}).strict();
export const approvalExceptionSchema = approvalFields.extend({ approvalId: uuid, issuedAt: targetTimestampSchema }).strict()
  .refine((approval) => approval.expiresAt > approval.issuedAt, "approval expiry must follow issuance");
export const approvalExceptionInputSchema = approvalFields.extend({
  evidence: z.object({ checkpointId: evidenceId, sourceEventId: evidenceId }).strict(),
}).strict();
export type ApprovalException = z.output<typeof approvalExceptionSchema>;
export type ApprovalExceptionInput = z.input<typeof approvalExceptionInputSchema>;

const taskIdentitySchema = taskGrantGranteeSchema.extend({ taskId: uuid }).strict();
const taskContextSchema = z.object({ task: taskIdentitySchema, assignedTargets: targetSet }).strict();
const currentContextSchema = taskContextSchema.extend({ admissionTargetVersions: targetSet }).strict();
const verifiedIssueSchema = taskContextSchema.extend({ issuer: taskGrantIssuerSchema }).strict();
const verifiedManualApprovalSchema = approvalFields.extend({
  kind: z.literal("manual_checkpoint"), task: taskIdentitySchema, checkpointId: evidenceId, sourceEventId: evidenceId,
}).strict();
/** Admission versions come from the retained task/binding-epoch snapshot, not the
 * grant, checkpoint or currently assigned profiles. Never synthesize or advance
 * them from a request: config changes require reissue/re-admission, not silently
 * refreshing the retained snapshot. */
export type CurrentTaskGrantContext = z.output<typeof currentContextSchema>;
export type VerifiedTaskGrantIssue = z.output<typeof verifiedIssueSchema>;
/** Trusted persisted human checkpoint facts, including the approved waiver/expiry bounds.
 * Automatic policy=allow is never a manual checkpoint. expiresAt bounds any saved exception.
 */
export type VerifiedManualApproval = z.output<typeof verifiedManualApprovalSchema>;
export interface ManualApprovalVerificationInput { grant: TaskGrant; approval: ApprovalExceptionInput }
export interface TaskGrantIssueVerificationInput {
  action: "issue" | "narrow" | "revoke";
  taskId: string;
  grantee: TaskGrant["grantee"];
  issuer: TaskGrantIssuer;
  scope: TaskGrantScope;
  expiresAt: number;
  /** The previous revision for edits/reissue, otherwise null. */
  previous: TaskGrant | null;
}
type Verification<T> = T | false | null | undefined;
/** Host-only synchronous ports; implementations must read human/task/target authority,
 * not reflect request fields. assignedTargets is a credential-free projection of
 * currently assigned, active target profiles. Config versions must never be reused.
 * Called within a SQLite transaction: no async callbacks or external side effects.
 */
export interface TaskGrantAuthority {
  verifyIssue(input: TaskGrantIssueVerificationInput): Verification<VerifiedTaskGrantIssue>;
  verifyManualApproval(input: ManualApprovalVerificationInput): Verification<VerifiedManualApproval>;
  readCurrentTask(taskId: string): Verification<CurrentTaskGrantContext>;
}
export interface TaskGrantStoreOptions { now: () => number; authority: TaskGrantAuthority }
export class TaskGrantDeniedError extends Error { override name = "TaskGrantDeniedError"; }
export class TaskGrantConflictError extends Error { override name = "TaskGrantConflictError"; }
export interface TaskGrantAuditRecord {
  eventId: string; taskId: string; grantId: string; grantRevision: number;
  action: "issue" | "narrow" | "revoke" | "supersede" | "approve";
  approvalId: string | null; operatorId: string; sourceEventId: string; createdAt: number;
}

/** Persistence only. Nothing here authorizes/executes a Runtime command or reports its outcome.
 * The caller installs TASK_GRANT_TABLES_DDL and enforces read/list owner scopes.
 */
export class TaskGrantStore {
  constructor(private readonly db: Database, private readonly options: TaskGrantStoreOptions) {
    if (typeof options?.now !== "function" || typeof options.authority?.verifyIssue !== "function" ||
      typeof options.authority?.verifyManualApproval !== "function" || typeof options.authority?.readCurrentTask !== "function") {
      throw new TaskGrantDeniedError("trusted grant authority and clock are required");
    }
  }

  issue(input: TaskGrantIssueInput): TaskGrant {
    const parsed = taskGrantIssueSchema.parse(input);
    return this.db.transaction(() => {
      const now = this.now();
      const previous = parsed.supersedes ? this.editable(parsed.supersedes, parsed.expectedSupersededRevision) : null;
      if (previous && previous.taskId !== parsed.taskId) deny("predecessor belongs to another task");
      const { taskId, grantee, issuer, scope, expiresAt } = parsed;
      this.verify({ action: "issue", taskId, grantee, issuer, scope, expiresAt, previous });
      const grant = taskGrantSchema.parse({ taskId, grantee, issuer, scope, expiresAt, grantId: randomUUID(), revision: 1, supersedes: parsed.supersedes ?? null, issuedAt: now, revokedAt: null });
      if (previous) {
        const invalidated = taskGrantSchema.parse({ ...previous, revision: previous.revision + 1, issuer: parsed.issuer, revokedAt: now });
        this.append(invalidated);
        this.audit(invalidated, "supersede", now);
      }
      this.append(grant);
      this.audit(grant, "issue", now);
      return grant;
    }).immediate();
  }

  /** Latest persisted revision, including revoked/expired records; NOT an execution decision. */
  getLatest(grantId: string): TaskGrant | null {
    const row = this.db.query<{ document_json: string }, [string]>(
      "SELECT document_json FROM task_grant_revisions WHERE grant_id=? ORDER BY revision DESC LIMIT 1",
    ).get(uuid.parse(grantId));
    return row ? taskGrantSchema.parse(JSON.parse(row.document_json)) : null;
  }

  listForTask(taskId: string): TaskGrant[] {
    return this.db.query<{ document_json: string }, [string]>(`
      SELECT r.document_json FROM task_grant_revisions r WHERE r.task_id=?
      AND r.revision=(SELECT MAX(s.revision) FROM task_grant_revisions s WHERE s.grant_id=r.grant_id)
      ORDER BY r.rowid
    `).all(uuid.parse(taskId)).map((row) => taskGrantSchema.parse(JSON.parse(row.document_json)));
  }

  historyForTask(taskId: string): TaskGrant[] {
    return this.db.query<{ document_json: string }, [string]>(
      "SELECT document_json FROM task_grant_revisions WHERE task_id=? ORDER BY rowid",
    ).all(uuid.parse(taskId)).map((row) => taskGrantSchema.parse(JSON.parse(row.document_json)));
  }

  narrow(grantId: string, expectedRevision: number, restriction: TaskGrantNarrowInput, issuer: TaskGrantIssuer): TaskGrant {
    const parsed = taskGrantNarrowSchema.parse(restriction);
    const evidence = taskGrantIssuerSchema.parse(issuer);
    targetRevisionSchema.parse(expectedRevision);
    return this.db.transaction(() => {
      const previous = this.editable(grantId, expectedRevision);
      const nextScope = parsed.scope ?? previous.scope;
      const expiresAt = parsed.expiresAt === undefined ? previous.expiresAt : parsed.expiresAt;
      if (!scopeContains(previous.scope, nextScope) || expiresAt > previous.expiresAt) {
        deny("narrowing cannot expand scope or expiry");
      }
      this.verify({ action: "narrow", taskId: previous.taskId, grantee: previous.grantee, issuer: evidence, scope: nextScope, expiresAt, previous });
      const next = taskGrantSchema.parse({ ...previous, revision: previous.revision + 1, issuer: evidence, scope: nextScope, expiresAt });
      this.append(next);
      this.audit(next, "narrow", this.now());
      return next;
    }).immediate();
  }

  revoke(grantId: string, expectedRevision: number, issuer: TaskGrantIssuer): TaskGrant {
    const evidence = taskGrantIssuerSchema.parse(issuer);
    targetRevisionSchema.parse(expectedRevision);
    return this.db.transaction(() => {
      const previous = this.editable(grantId, expectedRevision);
      this.verify({ action: "revoke", taskId: previous.taskId, grantee: previous.grantee, issuer: evidence, scope: previous.scope, expiresAt: previous.expiresAt, previous });
      const now = this.now();
      const next = taskGrantSchema.parse({ ...previous, revision: previous.revision + 1, issuer: evidence, revokedAt: now });
      this.append(next);
      this.audit(next, "revoke", now);
      return next;
    }).immediate();
  }

  auditForTask(taskId: string): TaskGrantAuditRecord[] {
    return this.db.query<TaskGrantAuditRecord, [string]>(`
      SELECT event_id AS eventId, task_id AS taskId, grant_id AS grantId, grant_revision AS grantRevision,
      action, approval_id AS approvalId, operator_id AS operatorId, source_event_id AS sourceEventId, created_at AS createdAt
      FROM task_grant_audit WHERE task_id=? ORDER BY sequence
    `).all(uuid.parse(taskId));
  }

  /** A checkpoint may fill target/operation enumeration gaps, including targets
   * omitted from the grant. Every waived target must retain its independently
   * admitted AND currently assigned version. Identity, ceiling and paths are not
   * waivable. Raw commands, credentials and checkpoint text are never persisted.
   */
  addApprovalException(input: ApprovalExceptionInput): ApprovalException {
    const parsed = approvalExceptionInputSchema.parse(input);
    return this.db.transaction(() => {
      const grant = this.editable(parsed.grantId, parsed.grantRevision);
      const now = this.now();
      const current = this.currentContext(grant);
      if (!isLive(grant, now) || !current) deny("approval requires a live, currently bound grant");
      const verified = verifiedManualApprovalSchema.safeParse(this.options.authority.verifyManualApproval(structuredClone({ grant, approval: parsed })));
      if (!verified.success) deny("verified manual checkpoint required");
      const facts = verified.data;
      if (!identityMatches(grant, facts.task) || facts.operatorId !== parsed.operatorId || parsed.operatorId !== grant.grantee.operatorId ||
        facts.grantId !== grant.grantId || facts.grantRevision !== grant.revision || facts.callDigest !== parsed.callDigest ||
        facts.checkpointId !== parsed.evidence.checkpointId || facts.sourceEventId !== parsed.evidence.sourceEventId) deny("manual checkpoint identity mismatch");
      if (!targetsContain(facts.waives.targetIds, parsed.waives.targetIds) ||
        !parsed.waives.operationKinds.every((kind) => facts.waives.operationKinds.includes(kind)) ||
        !approvalFits(grant, parsed, current) || parsed.expiresAt > facts.expiresAt ||
        parsed.expiresAt > grant.expiresAt) deny("approval exceeds verified waiver or grant bounds");
      const { evidence: _evidence, ...fields } = parsed;
      const approval = approvalExceptionSchema.parse({ ...fields, approvalId: randomUUID(), issuedAt: now });
      this.db.run(`INSERT INTO task_grant_approval_exceptions(approval_id,grant_id,grant_revision,call_digest,document_json) VALUES(?,?,?,?,?)`,
        [approval.approvalId, approval.grantId, approval.grantRevision, approval.callDigest, JSON.stringify(approval)]);
      this.audit(grant, "approve", now, approval.approvalId, { ...grant.issuer, operatorId: parsed.operatorId, sourceEventId: parsed.evidence.sourceEventId });
      return approval;
    }).immediate();
  }

  /** Historical records, not authority. The authenticated service owns read scoping. */
  approvalHistory(grantId: string): ApprovalException[] {
    return this.db.query<{ document_json: string }, [string]>(
      "SELECT document_json FROM task_grant_approval_exceptions WHERE grant_id=? ORDER BY rowid",
    ).all(uuid.parse(grantId)).map((row) => approvalExceptionSchema.parse(JSON.parse(row.document_json)));
  }

  /** Candidate exceptions for this exact digest, never an execution decision.
   * Runtime must still enforce the call's actual targets/paths/side effects.
   * A coherent snapshot includes the latest grant and a fresh host task/target read.
   */
  effectiveApprovalExceptions(grantId: string, callDigest: string): ApprovalException[] {
    const id = uuid.parse(grantId);
    const digest = taskGrantCallDigestSchema.parse(callDigest);
    return this.db.transaction(() => {
      const grant = this.getLatest(id);
      const now = this.now();
      if (!grant || !isLive(grant, now)) return [];
      const current = this.currentContext(grant);
      if (!current) return [];
      return this.db.query<{ document_json: string }, [string, number, string]>(`
        SELECT document_json FROM task_grant_approval_exceptions WHERE grant_id=? AND grant_revision=? AND call_digest=? ORDER BY rowid
      `).all(id, grant.revision, digest).map((row) => approvalExceptionSchema.parse(JSON.parse(row.document_json)))
        .filter((approval) => approval.issuedAt <= now && approval.expiresAt > now && approval.operatorId === grant.grantee.operatorId && approvalFits(grant, approval, current));
    }).deferred();
  }

  private currentContext(grant: TaskGrant): CurrentTaskGrantContext | null {
    const result = currentContextSchema.safeParse(this.options.authority.readCurrentTask(grant.taskId));
    if (!result.success || !identityMatches(grant, result.data.task) || !targetsContain(result.data.assignedTargets, grant.scope.targetIds) ||
      !targetsContain(result.data.admissionTargetVersions, grant.scope.targetIds)) return null;
    return result.data;
  }

  private now(): number { return targetTimestampSchema.parse(this.options.now()); }

  private editable(grantId: string, expectedRevision?: number): TaskGrant {
    const grant = this.getLatest(grantId);
    if (!grant) deny("grant not found");
    if (expectedRevision !== undefined && grant.revision !== expectedRevision) throw new TaskGrantConflictError("stale task grant revision");
    if (grant.revokedAt !== null || this.db.query("SELECT 1 FROM task_grant_revisions WHERE supersedes=? AND revision=1").get(grant.grantId)) {
      deny("grant revoked or superseded");
    }
    return grant;
  }

  private verify(input: TaskGrantIssueVerificationInput): void {
    const result = verifiedIssueSchema.safeParse(this.options.authority.verifyIssue(structuredClone(input)));
    if (!result.success) deny("verified human authority required");
    const facts = result.data;
    if (!identityMatches(input, facts.task) || facts.issuer.operatorId !== input.issuer.operatorId ||
      facts.issuer.surface !== input.issuer.surface || facts.issuer.sourceEventId !== input.issuer.sourceEventId) deny("verified human/task identity mismatch");
    // Revocation must remain possible after a target is unassigned or reconfigured.
    if (input.action !== "revoke" && !targetsContain(facts.assignedTargets, input.scope.targetIds)) deny("target not currently assigned at requested version");
  }

  private append(grant: TaskGrant): void {
    this.db.run("INSERT INTO task_grant_revisions(grant_id,revision,task_id,supersedes,document_json) VALUES(?,?,?,?,?)",
      [grant.grantId, grant.revision, grant.taskId, grant.supersedes, JSON.stringify(grant)]);
  }

  private audit(grant: TaskGrant, action: TaskGrantAuditRecord["action"], now: number, approvalId: string | null = null, issuer = grant.issuer): void {
    this.db.run(`INSERT INTO task_grant_audit(event_id,task_id,grant_id,grant_revision,action,approval_id,operator_id,source_event_id,created_at)
      VALUES(?,?,?,?,?,?,?,?,?)`, [randomUUID(), grant.taskId, grant.grantId, grant.revision, action, approvalId, issuer.operatorId, issuer.sourceEventId, now]);
  }
}

function deny(message: string): never { throw new TaskGrantDeniedError(message); }
function isLive(grant: TaskGrant, now: number): boolean {
  return grant.revokedAt === null && grant.issuedAt <= now && grant.expiresAt > now;
}
function approvalFits(grant: TaskGrant, approval: Pick<ApprovalException, "waives">, current: CurrentTaskGrantContext): boolean {
  return targetsContain(current.assignedTargets, approval.waives.targetIds) && targetsContain(current.admissionTargetVersions, approval.waives.targetIds) &&
    (!approval.waives.operationKinds.includes("exec") || grant.scope.sideEffectCeiling === "mutating");
}
function identityMatches(grant: Pick<TaskGrant, "taskId" | "grantee">, task: CurrentTaskGrantContext["task"]): boolean {
  return grant.taskId === task.taskId && grant.grantee.installationId === task.installationId && grant.grantee.agentId === task.agentId &&
    grant.grantee.operatorId === task.operatorId && grant.grantee.bindingEpoch === task.bindingEpoch;
}
function targetsContain(outer: TaskGrantScope["targetIds"], inner: TaskGrantScope["targetIds"]): boolean {
  return inner.every((target) => outer.some((allowed) => allowed.targetId === target.targetId && allowed.configVersion === target.configVersion));
}
function scopeContains(outer: TaskGrantScope, inner: TaskGrantScope): boolean {
  const ceilings = { read_only: 0, diagnostic: 1, mutating: 2 };
  return targetsContain(outer.targetIds, inner.targetIds) && inner.operationKinds.every((kind) => outer.operationKinds.includes(kind)) &&
    ceilings[inner.sideEffectCeiling] <= ceilings[outer.sideEffectCeiling] &&
    inner.pathScopes.every((path) => outer.pathScopes.some((root) => root === "/" || path === root || path.startsWith(`${root}/`)));
}

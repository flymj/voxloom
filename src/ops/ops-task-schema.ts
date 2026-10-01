import { z } from "zod";

/** Opaque host-resolved IDs, not URLs or machine paths. */
export const opsTaskIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,255}$/u);
export const opsTaskTimeSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const opsTaskRevisionSchema = opsTaskTimeSchema.min(1);
const text = z.string().min(1).max(32_768).refine((value) => value.trim().length > 0, "nonempty text required");
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
export const opsTaskScopeSchema = z.object({
  provider: z.literal("board"), boardId: opsTaskIdSchema, installationId: opsTaskIdSchema,
  bindingEpoch: opsTaskRevisionSchema, agentId: opsTaskIdSchema, operatorId: opsTaskIdSchema,
}).strict();
const ids = z.array(opsTaskIdSchema).max(64).refine((values) => new Set(values).size === values.length, "duplicate IDs");
const knowledgeRefText = z.string().min(1).max(512)
  .regex(/^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$/u, "knowledge references cannot contain controls or line separators")
  .refine((value) => value.trim().length > 0, "nonempty knowledge reference required");
/** kbId retains the authorized configured reference verbatim, including Unicode or
 * path-like text; it conveys no filesystem authority. Required revision:null means
 * content is not yet pinned by Runtime's knowledge-scope coordinator. */
export const opsTaskKnowledgeBaseSnapshotSchema = z.object({
  kbId: knowledgeRefText, revision: knowledgeRefText.nullable(),
}).strict();
export const opsTaskSnapshotSchema = z.object({
  agentRevision: opsTaskRevisionSchema,
  skills: z.array(z.object({ name: opsTaskIdSchema, digest }).strict()).max(64),
  knowledgeBases: z.array(opsTaskKnowledgeBaseSnapshotSchema).max(64),
  targets: z.array(z.object({ targetId: opsTaskIdSchema, configVersion: opsTaskRevisionSchema }).strict()).max(64)
    .refine((values) => new Set(values.map((value) => value.targetId)).size === values.length, "duplicate targets"),
}).strict();
export const opsTaskRequestSchema = z.object({
  scope: opsTaskScopeSchema, clientRequestId: opsTaskIdSchema, prompt: text,
  explicitTargetIds: ids, retryOfTaskId: opsTaskIdSchema.optional(),
}).strict();
export const opsTaskAdmitSchema = opsTaskRequestSchema.extend({ snapshot: opsTaskSnapshotSchema }).strict();
export const opsTaskStatusSchema = z.enum(["queued", "running", "waiting", "cancelling", "completed", "failed", "cancelled", "unknown_outcome"]);
export const opsTaskReferenceSchema = z.object({ scope: opsTaskScopeSchema, kind: z.enum(["artifact", "reference", "log"]), id: opsTaskIdSchema }).strict();
const references = z.array(opsTaskReferenceSchema).max(64);
export const opsTaskResultSchema = z.object({
  summary: text.optional(), quality: z.enum(["verified", "partial", "unverified"]).optional(),
  limitations: z.array(text).max(16), references,
}).strict().refine((value) => value.summary !== undefined || value.references.length > 0, "published nonempty result required");
export const opsTaskErrorSchema = z.object({ code: opsTaskIdSchema, message: text }).strict();
const logCapture = z.object({ state: z.enum(["not_requested", "capturing", "partial", "complete", "unavailable"]), references }).strict()
  .refine((value) => value.state !== "complete" || value.references.length > 0, "complete log capture requires references");
const delivery = z.object({ state: z.enum(["not_requested", "pending", "delivered", "failed"]), referenceId: opsTaskIdSchema.optional() }).strict();
export const opsTaskControlSchema = z.object({ taskId: opsTaskIdSchema, scope: opsTaskScopeSchema, expectedRevision: opsTaskRevisionSchema }).strict();
export const opsTaskAttachGrantSchema = opsTaskControlSchema.extend({ grantId: opsTaskIdSchema }).strict();
export const opsTaskReserveDispatchSchema = opsTaskControlSchema.extend({ source: opsTaskIdSchema, submissionId: opsTaskIdSchema }).strict();
export const opsTaskAttachRunSchema = opsTaskReserveDispatchSchema.extend({ runId: opsTaskIdSchema, sessionId: opsTaskIdSchema }).strict();
export const opsTaskCancelUndispatchedSchema = opsTaskControlSchema.extend({ sourceEventId: opsTaskIdSchema }).strict();
const unacceptedEvidenceFields = z.object({
  sourceEventId: opsTaskIdSchema, fenceId: opsTaskIdSchema, eventAt: opsTaskTimeSchema, references: references.min(1),
}).strict();
/** What the host may durably conclude about a reservation that never bound a
 * run. Three distinct facts, never interchangeable:
 * - `rejected_before_acceptance`: Runtime itself permanently refused admission.
 * - `cancelled_before_acceptance`: the owner cancelled before any dispatch.
 * - `execution_never_offered`: host-local proof that `submit_run` was never
 *   dispatched, so no execution exists to confirm. The reservation is
 *   single-use, so the task can never dispatch again; the real reason is
 *   carried as an error. This is NOT a Runtime rejection.
 * - `unconfirmed_execution`: the owner stopped waiting on a submission whose
 *   acceptance was never observed. It claims no outcome at all — the task ends
 *   as `unknown_outcome`, and it requires a durable cancellation request.
 * A timeout or not-found observation is evidence for none of these except an
 * owner-elected `unconfirmed_execution`. */
export const opsTaskUnacceptedDispatchEvidenceSchema = z.discriminatedUnion("kind", [
  unacceptedEvidenceFields.extend({ kind: z.literal("rejected_before_acceptance"), error: opsTaskErrorSchema }).strict(),
  unacceptedEvidenceFields.extend({ kind: z.literal("cancelled_before_acceptance") }).strict(),
  unacceptedEvidenceFields.extend({ kind: z.literal("execution_never_offered"), error: opsTaskErrorSchema }).strict(),
  unacceptedEvidenceFields.extend({ kind: z.literal("unconfirmed_execution") }).strict(),
]);
export const opsTaskSettleUnacceptedDispatchSchema = opsTaskReserveDispatchSchema.extend({ evidence: opsTaskUnacceptedDispatchEvidenceSchema }).strict();
const dispatch = z.object({
  state: z.enum(["reserved", "bound", "closed"]), source: opsTaskIdSchema, submissionId: opsTaskIdSchema,
  reservedAt: opsTaskTimeSchema, boundAt: opsTaskTimeSchema.nullable(), closedAt: opsTaskTimeSchema.nullable(),
  settlement: opsTaskUnacceptedDispatchEvidenceSchema.nullable(),
}).strict();
const terminalOrigin = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("runtime"), source: opsTaskIdSchema, eventId: opsTaskIdSchema }).strict(),
  z.object({ kind: z.literal("never_dispatched"), eventId: opsTaskIdSchema, sourceEventId: opsTaskIdSchema }).strict(),
  z.object({ kind: z.literal("unaccepted_dispatch"), source: opsTaskIdSchema, eventId: opsTaskIdSchema,
    submissionId: opsTaskIdSchema, fenceId: opsTaskIdSchema }).strict(),
]);
const runtimeIdentity = z.object({
  taskId: opsTaskIdSchema, scope: opsTaskScopeSchema, source: opsTaskIdSchema, eventId: opsTaskIdSchema,
  runId: opsTaskIdSchema, sessionId: opsTaskIdSchema, eventAt: opsTaskTimeSchema,
}).strict();
export const opsTaskPublishResultSchema = runtimeIdentity.extend({ result: opsTaskResultSchema }).strict();
export const opsTaskRuntimeEventSchema = z.discriminatedUnion("kind", [
  runtimeIdentity.extend({ kind: z.literal("running") }).strict(),
  runtimeIdentity.extend({ kind: z.literal("waiting") }).strict(),
  runtimeIdentity.extend({ kind: z.literal("progress"), text }).strict(),
  runtimeIdentity.extend({ kind: z.literal("note"), text }).strict(),
  runtimeIdentity.extend({ kind: z.literal("tool_failed"), error: opsTaskErrorSchema }).strict(),
  runtimeIdentity.extend({ kind: z.literal("cancellation_acknowledged") }).strict(),
  runtimeIdentity.extend({ kind: z.literal("terminal"), status: z.enum(["completed", "failed", "cancelled", "unknown_outcome"]),
    evidence: references.min(1), error: opsTaskErrorSchema.optional() }).strict(),
  runtimeIdentity.extend({ kind: z.literal("result"), result: opsTaskResultSchema }).strict(),
  runtimeIdentity.extend({ kind: z.literal("logs"), capture: logCapture }).strict(),
  runtimeIdentity.extend({ kind: z.literal("delivery"), delivery }).strict(),
]);
const actionFields = z.object({
  actionId: opsTaskIdSchema, kind: z.enum(["grant", "approval", "question"]), ownerOperatorId: opsTaskIdSchema,
  prompt: text, expiresAt: opsTaskTimeSchema, sourceEventId: opsTaskIdSchema,
}).strict();
const response = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("question"), text }).strict(),
  z.object({ kind: z.literal("grant"), decision: z.enum(["approve", "deny"]) }).strict(),
  z.object({ kind: z.literal("approval"), decision: z.enum(["approve", "deny"]) }).strict(),
]);
export const opsTaskCreateActionSchema = opsTaskControlSchema.merge(actionFields).strict();
export const opsTaskReplaceActionSchema = opsTaskControlSchema.extend({
  actionId: opsTaskIdSchema, expectedActionRevision: opsTaskRevisionSchema,
  operatorId: opsTaskIdSchema, replacement: actionFields,
}).strict();
export const opsTaskAnswerActionSchema = opsTaskControlSchema.extend({
  actionId: opsTaskIdSchema, expectedActionRevision: opsTaskRevisionSchema, operatorId: opsTaskIdSchema,
  sourceEventId: opsTaskIdSchema, response,
}).strict();
export const opsTaskActionSchema = actionFields.extend({
  taskId: opsTaskIdSchema, revision: opsTaskRevisionSchema, status: z.enum(["pending", "answered", "closed"]),
  createdAt: opsTaskTimeSchema, answeredAt: opsTaskTimeSchema.nullable(), answerSourceEventId: opsTaskIdSchema.nullable(),
  response: response.nullable(), closedAt: opsTaskTimeSchema.nullable(), closedByEventId: opsTaskIdSchema.nullable(),
}).strict();
const controlFact = z.object({
  kind: z.enum(["admitted", "grant_attached", "dispatch_reserved", "run_attached", "cancellation_requested", "cancelled_undispatched", "action_created", "action_replaced", "action_answered"]),
  requestDigest: digest.optional(), grantId: opsTaskIdSchema.optional(),
  action: opsTaskActionSchema.optional(), previousAction: opsTaskActionSchema.optional(),
  source: opsTaskIdSchema.optional(), runId: opsTaskIdSchema.optional(), sessionId: opsTaskIdSchema.optional(),
  submissionId: opsTaskIdSchema.optional(), sourceEventId: opsTaskIdSchema.optional(),
}).strict();
const unacceptedDispatchFact = opsTaskSettleUnacceptedDispatchSchema.extend({
  kind: z.literal("dispatch_unaccepted"), action: opsTaskActionSchema.optional(),
}).strict();
export const opsTaskEventSchema = z.object({
  taskId: opsTaskIdSchema, cursor: opsTaskRevisionSchema, source: opsTaskIdSchema, eventId: opsTaskIdSchema,
  kind: z.string().min(1).max(64), revision: opsTaskRevisionSchema, observedAt: opsTaskTimeSchema,
  eventAt: opsTaskTimeSchema.nullable(), data: z.union([opsTaskRuntimeEventSchema, controlFact, unacceptedDispatchFact]),
}).strict();
export const opsTaskSchema = z.object({
  taskId: opsTaskIdSchema, scope: opsTaskScopeSchema, clientRequestId: opsTaskIdSchema, requestDigest: digest,
  prompt: text, explicitTargetIds: ids, snapshot: opsTaskSnapshotSchema, retryOfTaskId: opsTaskIdSchema.nullable(),
  status: opsTaskStatusSchema, revision: opsTaskRevisionSchema, eventCursor: opsTaskRevisionSchema,
  grantId: opsTaskIdSchema.nullable(), runId: opsTaskIdSchema.nullable(), sessionId: opsTaskIdSchema.nullable(),
  runtimeSource: opsTaskIdSchema.nullable(), pendingActionId: opsTaskIdSchema.nullable(),
  createdAt: opsTaskTimeSchema, updatedAt: opsTaskTimeSchema, observedAt: opsTaskTimeSchema.nullable(),
  executionAt: opsTaskTimeSchema.nullable(), terminalAt: opsTaskTimeSchema.nullable(), cancellationRequestedAt: opsTaskTimeSchema.nullable(),
  stateEventAt: opsTaskTimeSchema.nullable(), result: opsTaskResultSchema.nullable(), error: opsTaskErrorSchema.nullable(),
  terminalEvidence: references, terminalOrigin: terminalOrigin.nullable(), dispatch: dispatch.nullable(), logCapture, delivery,
}).strict();
export const opsTaskPageSchema = z.object({ after: opsTaskTimeSchema.default(0), limit: z.number().int().min(1).max(100).default(50) }).strict();
export type OpsTaskRequestInput = z.input<typeof opsTaskRequestSchema>;
export type OpsTaskReserveDispatchInput = z.input<typeof opsTaskReserveDispatchSchema>;
export type OpsTaskSettleUnacceptedDispatchInput = z.input<typeof opsTaskSettleUnacceptedDispatchSchema>;
export type OpsTaskUnacceptedDispatchEvidence = z.output<typeof opsTaskUnacceptedDispatchEvidenceSchema>;
export type OpsTaskCancelUndispatchedInput = z.input<typeof opsTaskCancelUndispatchedSchema>;
export type OpsTaskControlInput = z.input<typeof opsTaskControlSchema>;
export type OpsTaskAttachGrantInput = z.input<typeof opsTaskAttachGrantSchema>;
export type OpsTaskAttachRunInput = z.input<typeof opsTaskAttachRunSchema>;
export type OpsTaskPublishResultInput = z.input<typeof opsTaskPublishResultSchema>;
export type OpsTaskRuntimeEvent = z.output<typeof opsTaskRuntimeEventSchema>;
export type OpsTaskEvent = z.output<typeof opsTaskEventSchema>;
export type OpsTaskCreateActionInput = z.input<typeof opsTaskCreateActionSchema>;
export type OpsTaskReplaceActionInput = z.input<typeof opsTaskReplaceActionSchema>;
export type OpsTaskAnswerActionInput = z.input<typeof opsTaskAnswerActionSchema>;
export type OpsTaskAction = z.output<typeof opsTaskActionSchema>;
export type OpsTaskScope = z.output<typeof opsTaskScopeSchema>;
export type OpsTask = z.output<typeof opsTaskSchema>;
export type OpsTaskAdmitInput = z.input<typeof opsTaskAdmitSchema>;
export type OpsTaskPageInput = z.input<typeof opsTaskPageSchema>;
export interface OpsTaskPage<T> { items: T[]; nextCursor: number | null }

/** Additive only. The host installs this on its Database; no schema_meta ownership. */
export const OPS_TASK_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS ops_tasks (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL CHECK(provider='board'),
  board_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  binding_epoch INTEGER NOT NULL CHECK(binding_epoch BETWEEN 1 AND 9007199254740991),
  agent_id TEXT NOT NULL,
  operator_id TEXT NOT NULL,
  client_request_id TEXT NOT NULL,
  document_json TEXT NOT NULL CHECK(json_valid(document_json)),
  UNIQUE(provider, board_id, installation_id, binding_epoch, client_request_id)
);
CREATE INDEX IF NOT EXISTS idx_ops_task_board ON ops_tasks(provider,board_id,installation_id,binding_epoch,agent_id,operator_id,sequence);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ops_task_submission ON ops_tasks(
  json_extract(document_json,'$.dispatch.source'),json_extract(document_json,'$.dispatch.submissionId')
) WHERE json_extract(document_json,'$.dispatch.submissionId') IS NOT NULL;
CREATE TABLE IF NOT EXISTS ops_task_events (
  task_id TEXT NOT NULL REFERENCES ops_tasks(task_id),
  cursor INTEGER NOT NULL CHECK(cursor BETWEEN 1 AND 9007199254740991),
  source TEXT NOT NULL,
  event_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  document_json TEXT NOT NULL CHECK(json_valid(document_json)),
  PRIMARY KEY(task_id,cursor),
  UNIQUE(source,event_id)
);
CREATE TRIGGER IF NOT EXISTS ops_task_events_no_update BEFORE UPDATE ON ops_task_events
BEGIN SELECT RAISE(ABORT,'ops task events are immutable'); END;
CREATE TRIGGER IF NOT EXISTS ops_task_events_no_delete BEFORE DELETE ON ops_task_events
BEGIN SELECT RAISE(ABORT,'ops task events are immutable'); END;
CREATE TABLE IF NOT EXISTS ops_task_actions (
  action_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES ops_tasks(task_id),
  document_json TEXT NOT NULL CHECK(json_valid(document_json))
);
CREATE INDEX IF NOT EXISTS idx_ops_task_actions ON ops_task_actions(task_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ops_task_checkpoint ON ops_task_actions(task_id,json_extract(document_json,'$.sourceEventId'));
`;

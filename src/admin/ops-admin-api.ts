import { z } from "zod";
import {
  boardBindSchema, boardCreateSchema, boardSlotSchema, boardUnbindSchema,
} from "../channels/board/adapter.ts";
import {
  boardTaskCancelSchema, boardTaskDetailSchema, boardTaskIssueGrantSchema,
  boardTaskNarrowGrantSchema, boardTaskOwnerListSchema, boardTaskReadSchema,
  boardTaskRevokeGrantSchema, boardTaskSubmitSchema, type OpsAdmin,
} from "../ops/ops-admin.ts";
import { OpsTaskConflictError, OpsTaskScopeError } from "../ops/ops-task-store.ts";
import {
  RunLogApiError, readRunLogExport, readRunLogPage, runLogExportQuery, runLogPageQuery,
  type RunLogReadPort,
} from "../ops/run-log-api.ts";
import { TaskGrantConflictError, TaskGrantDeniedError } from "../ops/task-grant.ts";
import { TargetAdminInputError, type TargetAdmin } from "../ops/target-admin.ts";
import { TargetCredentialError } from "../ops/target-credentials.ts";
import type { TargetLoginTester } from "../ops/target-login.ts";
import { executionTargetPatchSchema, targetIdSchema, targetRevisionSchema, targetTimestampSchema } from "../ops/target-model.ts";
import { opsTaskIdSchema } from "../ops/ops-task-schema.ts";
import { TargetRevisionConflictError, type TargetRegistry } from "../ops/target-registry.ts";
import { RobotSubscriptionRevisionError, type RobotSubscriptionEventFilter, type RobotSubscriptionStore } from "../ops/robot-subscription.ts";
import type { NotifyRobotStore } from "../notify/robot-store.ts";
import { RevisionConflictError } from "../storage/registry.ts";

/** Dependencies are constructed from the authenticated Registry, never a URL/root/account selector.
 * Assignment reads expose only bindings/public eligibility; all target writes use TargetAdmin. */
export interface OpsAdminApiServices {
  ops: OpsAdmin;
  targets: TargetAdmin;
  loginTester?: Pick<TargetLoginTester, "test"> & Partial<Pick<TargetLoginTester, "list">>;
  assignments: Pick<TargetRegistry, "listBindings" | "bindingFor" | "eligibilityForAgent">;
  /** Read-only run-log archive of THIS authenticated account, already rooted by the
   * host. Optional: until an account mounts one, log reads fail closed with a
   * static code instead of exposing another tenant's archive. */
  runLogs?: RunLogReadPort | null;
  /** Owner-configured robot progress publication; optional until mounted. */
  subscriptions?: RobotSubscriptionStore | null;
  robots?: Pick<NotifyRobotStore, "getRobot"> | null;
  /** True only when the host actually wired the execution worker + Runtime dispatch
   * ports. The API never infers this from request data; absent means fail-closed. */
  executionAvailable?: boolean;
}
export const OPS_API_AVAILABILITY = {
  schemaVersion: 1, executionAvailable: false, manualEffectApprovalAvailable: false,
} as const;
/** Per-request availability: execution is advertised only when the host wired it. */
export interface OpsAvailability { schemaVersion: 1; executionAvailable: boolean; manualEffectApprovalAvailable: boolean }
export function opsAvailability(executionAvailable: boolean | undefined): OpsAvailability {
  return { schemaVersion: 1, executionAvailable: executionAvailable === true, manualEffectApprovalAvailable: false };
}
export interface OpsAdminApiResponse { status: number; body: Record<string, unknown> }
const prefix = "/api/admin/v1/ops";
export function isOpsAdminPath(path: string): boolean { return path === prefix || path.startsWith(`${prefix}/`); }
const maxBodyBytes = 128 * 1024;
const uuid = z.string().uuid().transform(value => value.toLowerCase());
const boardRef = z.object({ boardId: uuid }).strict();
const submitBody = boardTaskSubmitSchema.omit({ boardId: true }).strict();
const cancelBody = boardTaskCancelSchema.omit({ boardId: true, taskId: true }).strict();
const issueBody = boardTaskIssueGrantSchema.omit({ boardId: true, taskId: true }).strict();
// Only restriction.scope may describe a scope: the domain service proves it is a
// subset of the current grant. Issuance/admission never accept client authority.
const narrowBody = boardTaskNarrowGrantSchema.omit({ boardId: true, taskId: true }).strict();
const revokeBody = boardTaskRevokeGrantSchema.omit({ boardId: true, taskId: true }).strict();
const bindBody = boardBindSchema.omit({ boardId: true, agentId: true }).strict();
const unbindBody = boardUnbindSchema.omit({ boardId: true, agentId: true }).strict();
const targetPatch = executionTargetPatchSchema.omit({ credentialRef: true, knownHostsRef: true }).extend({
  privateKey: z.string().max(8192).optional(), knownHosts: z.string().max(4096).nullable().optional(),
  confirmAcceptNew: z.boolean().optional(),
}).strict();
const targetCreate = targetPatch.extend({ targetId: targetIdSchema, privateKey: z.string().max(8192),
  expectedConfigVersion: targetTimestampSchema }).strict();
const targetUpdate = targetPatch.extend({ expectedConfigVersion: targetRevisionSchema }).strict();
const targetRetire = z.object({ expectedConfigVersion: targetRevisionSchema }).strict();
const assignmentBind = z.object({ expectedRevision: targetTimestampSchema, enabled: z.boolean().optional() }).strict();
const assignmentUnbind = z.object({ expectedRevision: targetRevisionSchema }).strict();
const subscriptionTransitions = z.array(z.enum(["running", "waiting", "cancelling", "completed", "failed", "cancelled", "unknown_outcome"])).min(1).max(7)
  .refine(values => new Set(values).size === values.length, "duplicate transitions");
const subscriptionFilter = z.object({ transitions: subscriptionTransitions.optional(), includeProgress: z.boolean().optional() }).strict();
const subscriptionCreate = z.object({
  installationId: uuid, agentId: uuid, robotId: z.string().min(1).max(128),
  taskScope: opsTaskIdSchema.nullable().optional(), eventFilter: subscriptionFilter.optional(),
  rateCapPerMinute: z.number().int().min(1).max(60).optional(), coalesceWindowMs: z.number().int().min(0).max(300_000).optional(),
}).strict();
const subscriptionPatch = z.object({
  expectedRevision: targetRevisionSchema, enabled: z.boolean().optional(), eventFilter: subscriptionFilter.optional(),
  rateCapPerMinute: z.number().int().min(1).max(60).optional(), coalesceWindowMs: z.number().int().min(0).max(300_000).optional(),
}).strict();
const subscriptionDelete = z.object({ expectedRevision: targetRevisionSchema }).strict();
const assignmentRef = z.object({ agentId: uuid, targetId: targetIdSchema }).strict();
const emptyQuery = z.object({}).strict();
const queryInteger = z.string().regex(/^(0|[1-9][0-9]*)$/u).transform(Number);
const pageQuery = z.object({ after: queryInteger.optional(), limit: queryInteger.optional() }).strict();
const targetQuery = z.object({ includeRetired: z.enum(["true", "false"]).default("false").transform(value => value === "true") }).strict();
const messages = {
  invalid_request: [400, "One or more fields are invalid."],
  invalid_cursor: [400, "This log position is no longer valid. Reload the log from the start."],
  forbidden: [403, "This operation is not allowed."],
  not_found: [404, "Item not found."],
  log_unavailable: [404, "No readable run log is available for this task."],
  method_not_allowed: [405, "Method not allowed."],
  revision_conflict: [409, "This item changed. Refresh and review before trying again."],
  log_incomplete: [409, "This run log is not complete, so it cannot be exported as a complete file."],
  body_too_large: [413, "Request body is too large."],
  request_failed: [400, "The request could not be completed."],
} as const;
class OpsHttpError extends Error {
  constructor(readonly code: keyof typeof messages) { super(code); }
}
function required<T>(value: T | null): T {
  if (value === null) throw new OpsHttpError("not_found");
  return value;
}
// The Zod filter type carries explicit `undefined` keys, which the store's
// Partial<RobotSubscriptionEventFilter> rejects under exactOptionalPropertyTypes.
// Rebuild only the keys a caller actually sent so the omission stays an omission.
function normalizeSubscriptionFilter(input: z.output<typeof subscriptionFilter>): Partial<RobotSubscriptionEventFilter> {
  const filter: Partial<RobotSubscriptionEventFilter> = {};
  if (input.transitions !== undefined) filter.transitions = input.transitions;
  if (input.includeProgress !== undefined) filter.includeProgress = input.includeProgress;
  return filter;
}
function method(request: Request, allowed: string[]): void {
  if (!allowed.includes(request.method)) throw new OpsHttpError("method_not_allowed");
}
function query<T extends z.ZodTypeAny>(url: URL, schema: T): z.output<T> {
  const values: Record<string, string> = Object.create(null);
  for (const [key, value] of url.searchParams) {
    if (Object.hasOwn(values, key)) throw new OpsHttpError("invalid_request");
    values[key] = value;
  }
  return schema.parse(values);
}
async function body<T extends z.ZodTypeAny>(request: Request, schema: T): Promise<z.output<T>> {
  if (Number(request.headers.get("content-length") ?? "0") > maxBodyBytes) throw new OpsHttpError("body_too_large");
  if (request.body === null) throw new OpsHttpError("invalid_request");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > maxBodyBytes) {
        await reader.cancel();
        throw new OpsHttpError("body_too_large");
      }
      chunks.push(item.value);
    }
  } finally { reader.releaseLock(); }
  try { return schema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
  catch { throw new OpsHttpError("invalid_request"); }
}

/** Mount ONLY after bearer/account routing and Origin/JSON gates. Never falls
 * through for an ops path, and never lets exception text reach the generic host
 * error renderer (filesystem paths, secret refs and parser text are not public).
 * Login checks have a separate fixed-command, account-rooted port. */
export async function handleOpsAdminRequest(
  request: Request, url: URL, createServices: () => OpsAdminApiServices,
): Promise<OpsAdminApiResponse | null> {
  if (!isOpsAdminPath(url.pathname)) return null;
  // Fail-closed until the host's real wiring is read inside the try. The catch
  // block maps errors through these helpers too, so they live above the try and
  // close over a mutable availability rather than shadowing per-scope.
  let availability: OpsAvailability = OPS_API_AVAILABILITY;
  const reply = (body: Record<string, unknown>, status = 200): OpsAdminApiResponse => ({ status, body: { ...body, ...availability } });
  const fail = (code: keyof typeof messages): OpsAdminApiResponse => { const [status, message] = messages[code]; return reply({ code, message }, status); };
  try {
    const path = url.pathname.slice(prefix.length);
    const { ops, targets, loginTester, assignments, runLogs, subscriptions, robots, executionAvailable } = createServices();
    // Advertise the host's real execution wiring for this request; absent wiring
    // keeps the fail-closed default set above. Set before any rejection so every
    // response on this path carries a consistent availability envelope.
    availability = opsAvailability(executionAvailable);
    // Account proxy consumes/validates its account hint, then strips all identity
    // headers. Direct bearer callers cannot use hints to select a different DB.
    for (const [name] of request.headers) {
      if (/^(?:x[-_]?)?(?:voxloom[-_]?)?(?:(?:operator|account|tenant|user)(?:[-_]?id)?|root|grantee|issuer|scope)$/u.test(name)) {
        throw new OpsHttpError("invalid_request");
      }
    }
    const subscriptionStore = (): RobotSubscriptionStore => {
      if (!subscriptions) throw new OpsHttpError("not_found");
      return subscriptions;
    };
    if (path === "/boards") {
      method(request, ["GET", "POST"]); query(url, emptyQuery);
      return request.method === "GET" ? reply({ boards: ops.boards.listBoards() })
        : reply({ board: ops.boards.createBoard(await body(request, boardCreateSchema)) }, 201);
    }
    const board = /^\/boards\/([^/]+)$/u.exec(path);
    if (board !== null) {
      method(request, ["GET"]); query(url, emptyQuery);
      const { boardId } = boardRef.parse({ boardId: decodeURIComponent(board[1]!) });
      return reply({ board: required(ops.boards.getBoard(boardId)), bindings: ops.boards.listAgents(boardId) });
    }
    const slotPath = /^\/boards\/([^/]+)\/agents\/([^/]+)(\/composer)?$/u.exec(path);
    if (slotPath !== null) {
      method(request, slotPath[3] ? ["GET"] : ["POST", "DELETE"]); query(url, emptyQuery);
      const slot = boardSlotSchema.parse({ boardId: decodeURIComponent(slotPath[1]!), agentId: decodeURIComponent(slotPath[2]!) });
      // Validate body before resolving resources, so a foreign/missing ID cannot
      // turn an identity-injection error into a differently shaped response.
      if (slotPath[3]) { required(ops.boards.getBoard(slot.boardId)); return reply({ ...ops.composerContext(slot) }); }
      const input = await body(request, request.method === "POST" ? bindBody : unbindBody);
      required(ops.boards.getBoard(slot.boardId));
      return reply({ binding: request.method === "POST" ? ops.boards.bindAgent({ ...slot, ...input })
        : ops.boards.unbindAgent(boardUnbindSchema.parse({ ...slot, ...input })) });
    }
    const taskCollection = /^\/boards\/([^/]+)\/tasks(\/lookup)?$/u.exec(path);
    if (taskCollection !== null) {
      method(request, taskCollection[2] ? ["POST"] : ["GET", "POST"]);
      const { boardId } = boardRef.parse({ boardId: decodeURIComponent(taskCollection[1]!) });
      if (request.method === "GET") {
        const input = boardTaskOwnerListSchema.parse({ boardId, ...query(url, pageQuery) });
        required(ops.boards.getBoard(boardId));
        return reply({ ...ops.listBoard(input) });
      }
      query(url, emptyQuery);
      const input = { ...await body(request, submitBody), boardId };
      required(ops.boards.getBoard(boardId));
      if (taskCollection[2]) return reply({ task: ops.lookup(input) });
      const result = ops.admit(input);
      return reply({ ...result }, result.duplicate ? 200 : 201);
    }
    const logPath = /^\/boards\/([^/]+)\/tasks\/([^/]+)\/log(\/export)?$/u.exec(path);
    if (logPath !== null) {
      method(request, ["GET"]);
      const ref = boardTaskReadSchema.parse({ boardId: decodeURIComponent(logPath[1]!), taskId: decodeURIComponent(logPath[2]!) });
      // Query validation precedes resource resolution, so a malformed or injected
      // parameter cannot change the shape of a foreign/missing task's answer.
      if (logPath[3] !== undefined) {
        query(url, runLogExportQuery);
        const result = readRunLogExport({ task: required(ops.get(ref)), reader: runLogs });
        return reply({ ...result.body }, result.status);
      }
      const page = query(url, runLogPageQuery);
      const result = readRunLogPage({ task: required(ops.get(ref)), reader: runLogs }, page);
      return reply({ ...result.body }, result.status);
    }
    const taskPath = /^\/boards\/([^/]+)\/tasks\/([^/]+)(?:\/(cancel|grant(?:\/(?:narrow|revoke))?|retry))?$/u.exec(path);
    if (taskPath !== null) {
      const action = taskPath[3];
      method(request, action === undefined ? ["GET"] : ["POST"]);
      const ref = boardTaskReadSchema.parse({ boardId: decodeURIComponent(taskPath[1]!), taskId: decodeURIComponent(taskPath[2]!) });
      if (action === undefined) {
        const input = boardTaskDetailSchema.parse({ ...ref, ...query(url, pageQuery) });
        required(ops.get(ref));
        return reply({ ...ops.detail(input) });
      }
      query(url, emptyQuery);
      if (action === "cancel") {
        const input = { ...await body(request, cancelBody), ...ref };
        required(ops.get(ref)); return reply({ task: ops.cancel(input) });
      }
      if (action === "grant") {
        const input = { ...await body(request, issueBody), ...ref };
        required(ops.get(ref)); return reply({ ...ops.issueGrant(input) });
      }
      if (action === "grant/narrow") {
        const input = { ...await body(request, narrowBody), ...ref };
        required(ops.get(ref)); return reply({ grant: ops.narrowGrant(input) });
      }
      if (action === "grant/revoke") {
        const input = { ...await body(request, revokeBody), ...ref };
        required(ops.get(ref)); return reply({ ...ops.revokeGrant(input) });
      }
      const input = { ...await body(request, submitBody), boardId: ref.boardId, predecessorTaskId: ref.taskId };
      required(ops.get(ref));
      const result = ops.retry(input);
      return reply({ ...result }, result.duplicate ? 200 : 201);
    }
    if (path === "/targets") {
      method(request, ["GET", "POST"]);
      if (request.method === "GET") return reply({ targets: targets.list(query(url, targetQuery)) });
      query(url, emptyQuery);
      const { expectedConfigVersion, ...input } = await body(request, targetCreate);
      return reply({ target: targets.create(input, expectedConfigVersion) }, 201);
    }
    if (path === "/targets/test-logins") {
      method(request, ["GET"]); query(url, emptyQuery);
      return reply({ logins: loginTester?.list?.() ?? [] });
    }
    const loginPath = /^\/targets\/([^/]+)\/test-login$/u.exec(path);
    if (loginPath !== null) {
      method(request, ["POST"]); query(url, emptyQuery);
      const targetId = targetIdSchema.parse(decodeURIComponent(loginPath[1]!));
      const { expectedConfigVersion } = await body(request, targetRetire);
      required(targets.detail(targetId));
      if (!loginTester) throw new OpsHttpError("not_found");
      return reply({ login: await loginTester.test(targetId, expectedConfigVersion, request.signal) });
    }
    const targetPath = /^\/targets\/([^/]+)$/u.exec(path);
    if (targetPath !== null) {
      method(request, ["GET", "PATCH", "DELETE"]);
      const targetId = targetIdSchema.parse(decodeURIComponent(targetPath[1]!));
      if (request.method === "GET") return reply({ target: required(targets.detail(targetId, query(url, targetQuery))) });
      query(url, emptyQuery);
      if (request.method === "DELETE") {
        const input = await body(request, targetRetire);
        required(targets.detail(targetId));
        return reply({ target: targets.retire(targetId, input.expectedConfigVersion) });
      }
      const { expectedConfigVersion, ...input } = await body(request, targetUpdate);
      required(targets.detail(targetId));
      return reply({ target: targets.update(targetId, expectedConfigVersion, input) });
    }
    const assignmentPath = /^\/agents\/([^/]+)\/targets(?:\/([^/]+))?$/u.exec(path);
    if (assignmentPath !== null) {
      method(request, assignmentPath[2] === undefined ? ["GET"] : ["POST", "DELETE"]); query(url, emptyQuery);
      const agentId = uuid.parse(decodeURIComponent(assignmentPath[1]!));
      if (assignmentPath[2] === undefined) return reply({ bindings: assignments.listBindings({ agentId, includeUnbound: true }),
        eligibility: assignments.eligibilityForAgent(agentId) });
      const ref = assignmentRef.parse({ agentId, targetId: decodeURIComponent(assignmentPath[2]) });
      if (request.method === "POST") {
        const { expectedRevision, ...input } = await body(request, assignmentBind);
        required(targets.detail(ref.targetId));
        return reply({ binding: targets.bind({ ...ref, ...input }, expectedRevision) });
      }
      const { expectedRevision } = await body(request, assignmentUnbind);
      const binding = required(assignments.bindingFor(ref.agentId, ref.targetId));
      return reply({ binding: targets.unbind(binding.bindingId, expectedRevision) });
    }
    const subscriptionCollection = /^\/boards\/([^/]+)\/subscriptions$/u.exec(path);
    if (subscriptionCollection !== null) {
      method(request, ["GET", "POST"]); query(url, emptyQuery);
      const { boardId } = boardRef.parse({ boardId: decodeURIComponent(subscriptionCollection[1]!) });
      const store = subscriptionStore();
      required(ops.boards.getBoard(boardId));
      if (request.method === "GET") {
        const bindings = ops.boards.listAgents(boardId);
        const scoped = bindings.flatMap(binding => store.listForScope(boardId, binding.installationId));
        return reply({ subscriptions: scoped });
      }
      const input = await body(request, subscriptionCreate);
      const binding = ops.boards.getBinding({ boardId, agentId: input.agentId });
      if (binding === null || binding.installationId !== input.installationId) throw new OpsHttpError("not_found");
      if ((robots ?? null)?.getRobot(input.robotId) == null) throw new OpsHttpError("not_found");
      return reply({ subscription: store.create({ boardId, installationId: input.installationId, agentId: input.agentId,
        robotId: input.robotId, ...(input.taskScope === undefined ? {} : { taskScope: input.taskScope }),
        ...(input.eventFilter === undefined ? {} : { eventFilter: normalizeSubscriptionFilter(input.eventFilter) }),
        ...(input.rateCapPerMinute === undefined ? {} : { rateCapPerMinute: input.rateCapPerMinute }),
        ...(input.coalesceWindowMs === undefined ? {} : { coalesceWindowMs: input.coalesceWindowMs }) }) }, 201);
    }
    const subscriptionPath = /^\/subscriptions\/([^/]+)$/u.exec(path);
    if (subscriptionPath !== null) {
      method(request, ["PATCH", "DELETE"]); query(url, emptyQuery);
      const store = subscriptionStore();
      const subscriptionId = uuid.parse(decodeURIComponent(subscriptionPath[1]!));
      const current = required(store.get(subscriptionId));
      required(ops.boards.getBoard(current.boardId));
      if (request.method === "DELETE") {
        const input = await body(request, subscriptionDelete);
        store.delete(subscriptionId, input.expectedRevision);
        return reply({ deleted: true });
      }
      const input = await body(request, subscriptionPatch);
      return reply({ subscription: store.update({ subscriptionId, expectedRevision: input.expectedRevision,
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
        ...(input.eventFilter === undefined ? {} : { eventFilter: normalizeSubscriptionFilter(input.eventFilter) }),
        ...(input.rateCapPerMinute === undefined ? {} : { rateCapPerMinute: input.rateCapPerMinute }),
        ...(input.coalesceWindowMs === undefined ? {} : { coalesceWindowMs: input.coalesceWindowMs }) }) });
    }
    return fail("not_found");
  } catch (error) {
    if (error instanceof OpsHttpError) return fail(error.code);
    // Run-log failures carry only their own static code; the archive error that
    // produced them (path, run key, digest, store code) is never forwarded.
    if (error instanceof RunLogApiError) return fail(error.code);
    if (error instanceof z.ZodError || error instanceof TargetAdminInputError || error instanceof URIError) return fail("invalid_request");
    if (error instanceof RevisionConflictError || error instanceof TargetRevisionConflictError ||
      error instanceof OpsTaskConflictError || error instanceof TaskGrantConflictError ||
      error instanceof RobotSubscriptionRevisionError) return fail("revision_conflict");
    if (error instanceof OpsTaskScopeError || error instanceof TaskGrantDeniedError) return fail("forbidden");
    if (error instanceof TargetCredentialError) return fail("request_failed");
    // No exception messages, input values, credential references or paths, even
    // for unexpected storage/credential failures. Deliberately no raw error log.
    return fail("request_failed");
  }
}

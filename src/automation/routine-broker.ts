import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { Registry } from "../storage/registry.ts";
import { resolveBoundRobot } from "../notify/robot-push-broker.ts";
import { robotPublicPolicy } from "../notify/robot-presentation.ts";
import type { RoutineDelivery, RoutineRequest } from "./model.ts";
import { RoutineService, RoutineServiceError, type RoutineActor, type ScheduledRoutineInput } from "./routine-service.ts";
import { routineConfirmationText } from "./routine-commands.ts";

export const ROUTINE_CONFIRM_WINDOW_MS = 30 * 60_000;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const deliverySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("conversation") }).strict(),
  z.object({ kind: z.literal("robot"), robot: z.string().trim().min(1).max(200) }).strict(),
]);
const fields = { displayName: z.string().trim().min(1).max(120), message: z.string().trim().min(1).max(4000), schedule: z.unknown(), delivery: deliverySchema.optional() };
const createSchema = z.object(fields).strict();
const controlSchema = z.object({ routineId: z.string().min(1), expectedRevision: z.number().int().positive() }).strict();
const updateSchema = controlSchema.extend({ patch: z.object(fields).partial().strict() }).strict();
const pageOffset = z.number().int().min(0).max(1_000_000);
const pageLimit = z.number().int().min(1).max(20);
const listSchema = z.object({ offset: pageOffset.default(0), limit: pageLimit.default(10), targetOffset: pageOffset.default(0) }).strict();
const historySchema = z.object({
  routineId: z.string().min(1), jobId: z.string().min(1).optional(), offset: pageOffset.default(0), limit: pageLimit.default(10),
  resultOffset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0), resultLimit: z.number().int().min(1).max(4000).default(4000),
}).strict();
function textPreview(text: string, limit: number): { text: string; truncated: boolean } {
  const characters = Array.from(text);
  return { text: characters.slice(0, limit).join(""), truncated: characters.length > limit };
}
export interface RoutineCallContext {
  subject_id: string; run_id: string; client_request_id: string; origin_client_request_id?: string; call_id: string;
}

export const routineInstruction = [
  "定时任务（schedule）：仅管理当前成员自己创建的任务；定时运行只读，不能创建任务或修改 Agent 配置。",
  "支持 once（at）、interval（everySeconds，至少60秒，startAt可选）、daily（time HH:mm）、weekly（time、daysOfWeek：0周日至6周六）；timezone 默认 Asia/Shanghai。时间不明确先问清，不要猜。",
  "用户说“明天”“20分钟后”等相对时间时，先调用 schedule.list 获取系统当前时间 now 和默认时区 defaultTimezone，再换算为明确时间；不要猜测当前日期。",
  "schedule.list/history 查询；create 参数 displayName、message、schedule、可选 delivery（默认原会话，或 {kind:robot,robot:已绑定机器人名称或ID}）。update 参数 routineId、expectedRevision、patch；pause/resume/delete/run_now 参数 routineId、expectedRevision。",
  "list 仅返回任务元数据，不含任务全文；list/history 用 limit（1至20，默认10）、offset 分页，nextOffset 非空表示还有记录。投递目标用 targetOffset/nextTargetOffset 分页。history 指定 jobId 后用 resultOffset/resultLimit 分页读取已脱敏结果，遵循 nextResultOffset；预览或截断标记不代表全文。",
  "所有更改必须由发起人在原会话确认一次。needs_confirmation 仅表示待确认，系统会直接发送完整任务、时间、目标和确认码；提醒用户查看系统消息，不要声称已经创建或运行。",
].join("\n");

/** No model argument supplies identity; even Workbench requests await confirmation. */
export class RoutineBroker {
  readonly #registry: Registry;
  readonly #service: RoutineService;
  readonly #now: () => number;
  readonly #knownSecrets: () => readonly string[];
  constructor(options: { registry: Registry; now?: () => number; knownSecrets?: () => readonly string[] }) {
    this.#registry = options.registry; this.#service = new RoutineService(options);
    this.#now = options.now ?? Date.now; this.#knownSecrets = options.knownSecrets ?? (() => []);
  }
  #actor(context: RoutineCallContext): Extract<RoutineActor, { kind: "conversation" }> {
    const grant = this.#registry.getRoutineGrant(context.origin_client_request_id || context.client_request_id);
    if (grant === null || grant.agentId !== context.subject_id) throw new RoutineServiceError("run_not_eligible", "This run is not allowed to manage scheduled routines.", 403);
    if (!this.#registry.isAdmissionAuthorityCurrent(context.origin_client_request_id || context.client_request_id) ||
        !this.#registry.isLegacyGrantCurrent(grant.installationId, grant.agentId, grant.createdAt, context.origin_client_request_id || context.client_request_id)) { throw new RoutineServiceError("stale_binding", "The originating conversation binding is no longer current.", 403); }
    const agent = this.#registry.getAgent(grant.agentId);
    if (agent === null || !agent.enabled || agent.kind !== "local" || !agent.capabilityPacks.includes("assistant")) throw new RoutineServiceError("agent_unavailable", "Agent is unavailable.", 403);
    const actor = { kind: "conversation" as const, agentId: grant.agentId, installationId: grant.installationId, senderId: grant.senderId, senderDisplayName: grant.senderDisplayName };
    this.#service.assertActor(actor);
    return actor;
  }
  #delivery(actor: Extract<RoutineActor, { kind: "conversation" }>, input: z.output<typeof deliverySchema> | undefined): RoutineDelivery {
    if (input === undefined || input.kind === "conversation") return { kind: "conversation", installationId: actor.installationId };
    const { robot } = resolveBoundRobot(this.#registry.notifyRobots().activeRobotsForAgent(actor.agentId), input.robot);
    return { kind: "robot", robotId: robot.robotId };
  }
  #result(request: RoutineRequest): Record<string, unknown> {
    const policy = robotPublicPolicy(this.#registry, { agentId: request.agentId, agentRevision: this.#registry.getAgent(request.agentId)?.revision ?? 1 }, this.#knownSecrets());
    const input = request.payload.input as ScheduledRoutineInput;
    return {
      status: request.status === "pending" ? "needs_confirmation" : request.status,
      request_id: request.requestId, expires_at: new Date(request.expiresAt).toISOString(),
      summary: policy.sanitize(`${request.operation}：${input.displayName}；${request.payload.scheduleLabel}；${request.payload.targetLabel}`).slice(0, 700),
      ...(request.result === null ? {} : { routine_id: request.result.routineId, ...(request.result.jobId ? { job_id: request.result.jobId } : {}) }),
    };
  }
  invoke(context: RoutineCallContext, operation: string, args: Record<string, unknown>): Record<string, unknown> {
    const actor = this.#actor(context);
    if (operation === "list") {
      const { limit, offset, targetOffset } = listSchema.parse(args);
      const rows = this.#service.list(actor, { limit: limit + 1, offset, summary: true });
      const targets = this.#service.targets(actor, actor.agentId);
      const policy = robotPublicPolicy(this.#registry, { agentId: actor.agentId, agentRevision: this.#registry.getAgent(actor.agentId)!.revision }, this.#knownSecrets());
      return {
        routines: rows.slice(0, limit).map(routine => ({
          routineId: routine.routineId, agentId: routine.agentId, displayName: textPreview(policy.sanitize(routine.displayName), 120).text,
          revision: routine.revision, schedule: routine.schedule, scheduleLabel: textPreview(policy.sanitize(routine.scheduleLabel), 240).text,
          status: routine.status, nextRunAt: routine.nextRunAt, delivery: routine.delivery, messageOmitted: true,
        })),
        nextOffset: rows.length > limit ? offset + limit : null,
        targets: targets.slice(targetOffset, targetOffset + 20).map(target => ({ ...target, displayName: textPreview(policy.sanitize(target.displayName), 120).text })),
        nextTargetOffset: targets.length > targetOffset + 20 ? targetOffset + 20 : null,
        now: new Date(this.#now()).toISOString(), defaultTimezone: "Asia/Shanghai",
      };
    }
    if (operation === "history") {
      const parsed = historySchema.parse(args);
      this.#service.get(actor, parsed.routineId);
      if (parsed.jobId !== undefined) {
        const { job, delivery } = this.#service.job(actor, parsed.jobId);
        if (job.routineId !== parsed.routineId) throw new RoutineServiceError("not_found", "执行记录不存在。", 404);
        // Service.job has already applied the public policy to the ENTIRE
        // result. Slicing raw storage text first could reveal a split secret.
        const characters = Array.from(job.resultText);
        const end = Math.min(characters.length, parsed.resultOffset + parsed.resultLimit);
        const policy = robotPublicPolicy(this.#registry, { agentId: job.agentId, agentRevision: job.agentRevision }, this.#knownSecrets());
        const message = textPreview(policy.sanitize(job.message), 200);
        const error = textPreview(job.errorText, 300);
        const deliveryError = textPreview(delivery?.error ?? "", 300);
        return {
          job: { jobId: job.jobId, routineId: job.routineId, routineRevision: job.routineRevision, agentId: job.agentId, agentRevision: job.agentRevision,
            status: job.status, revision: job.revision, attemptCount: job.attemptCount, scheduledFor: job.scheduledFor, startedAt: job.startedAt, completedAt: job.completedAt,
            messagePreview: message.text, messageTruncated: message.truncated, errorText: error.text, errorTextTruncated: error.truncated,
            resultText: characters.slice(parsed.resultOffset, end).join(""),
          },
          delivery: delivery === null ? null : { ...delivery, error: deliveryError.text, errorTruncated: deliveryError.truncated },
          resultOffset: parsed.resultOffset, nextResultOffset: end < characters.length ? end : null,
          totalResultCharacters: characters.length, resultTruncated: parsed.resultOffset > 0 || end < characters.length,
        };
      }
      const rows = this.#service.jobs(actor, parsed.routineId, { limit: parsed.limit + 1, offset: parsed.offset });
      return { jobs: rows.slice(0, parsed.limit), nextOffset: rows.length > parsed.limit ? parsed.offset + parsed.limit : null };
    }
    if (!["create", "update", "pause", "resume", "delete", "run_now"].includes(operation)) throw new RoutineServiceError("unknown_operation", `Unknown schedule operation ${operation}.`);
    const commandId = `schedule:${context.run_id}:${context.call_id}`;
    const requestId = `routine-request:${createHash("sha256").update(commandId).digest("hex")}`;
    const previous = this.#registry.getRoutineRequest(requestId);
    if (previous !== null) {
      if (previous.agentId !== actor.agentId || previous.installationId !== actor.installationId || previous.senderId !== actor.senderId) throw new RoutineServiceError("run_not_eligible", "Request identity does not match.", 403);
      return this.#result(previous);
    }
    let payload: Record<string, unknown>;
    if (operation === "create") {
      const parsed = createSchema.parse(args);
      const proposal = this.#service.prepare(actor, { ...parsed, schedule: parsed.schedule, agentId: actor.agentId, delivery: this.#delivery(actor, parsed.delivery) });
      const { nextRunAt, scheduleLabel, targetLabel, ...input } = proposal;
      payload = { input, nextRunAt, scheduleLabel, targetLabel };
    } else {
      const parsed = operation === "update" ? updateSchema.parse(args) : controlSchema.parse(args);
      const current = this.#service.get(actor, parsed.routineId);
      if (current.deletedAt !== null) throw new RoutineServiceError("not_found", "定时任务已删除。", 404);
      if (current.revision !== parsed.expectedRevision) throw new RoutineServiceError("revision_conflict", "定时任务已变更，请刷新。", 409);
      const patch = operation === "update" ? updateSchema.parse(args).patch : {};
      const proposal = this.#service.prepare(actor, { displayName: patch.displayName ?? current.displayName, message: patch.message ?? current.message, agentId: current.agentId, schedule: Object.hasOwn(patch, "schedule") ? patch.schedule : current.schedule,
        delivery: patch.delivery === undefined ? current.delivery : this.#delivery(actor, patch.delivery) }, current);
      const { nextRunAt, scheduleLabel, targetLabel, ...input } = proposal;
      payload = { input, routineId: current.routineId, expectedRevision: current.revision, nextRunAt, scheduleLabel, targetLabel, scheduleChanged: JSON.stringify(input.schedule) !== JSON.stringify(current.schedule) };
    }
    const now = this.#now();
    const proposal: RoutineRequest = { commandId, requestId, agentId: actor.agentId, installationId: actor.installationId, senderId: actor.senderId, senderDisplayName: actor.senderDisplayName,
      operation: operation as RoutineRequest["operation"], payload, confirmCode: Array.from(randomBytes(8), byte => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join(""), createdAt: now, expiresAt: now + ROUTINE_CONFIRM_WINDOW_MS,
      status: "pending", promptedAt: null, promptAttempts: 0, nextPromptAt: now, result: null };
    routineConfirmationText(this.#registry, proposal, this.#knownSecrets());
    const request = this.#registry.createRoutineRequest({ commandId, requestId, agentId: proposal.agentId, installationId: proposal.installationId, senderId: proposal.senderId, senderDisplayName: proposal.senderDisplayName,
      operation: proposal.operation, payload, confirmCode: proposal.confirmCode, now, expiresAt: proposal.expiresAt });
    return this.#result(request);
  }
}

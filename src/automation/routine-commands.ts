import type { Registry } from "../storage/registry.ts";
import { robotPublicPolicy } from "../notify/robot-presentation.ts";
import type { RoutineRequest } from "./model.ts";
import { RoutineService, RoutineServiceError, type RoutineActor, type ScheduledRoutineInput } from "./routine-service.ts";

const COMMAND = /^\s*(确认定时|取消定时)\s*[:：]?\s*([A-Za-z2-9]{8})\s*[。.!！]?\s*$/u;
const operationLabels: Record<RoutineRequest["operation"], string> = { create: "创建", update: "修改", pause: "暂停", resume: "恢复", delete: "删除", run_now: "立即运行一次" };

function markdownLiteral(value: string): string {
  return value.replace(/[\\`*_{}\[\]()#+.!<>|&~\-]/gu, "\\$&");
}

/** Host-only output: never return this text (or the code) through the provider. */
export function routineConfirmationText(registry: Registry, request: RoutineRequest, knownSecrets: readonly string[]): string {
  const input = request.payload.input as ScheduledRoutineInput;
  const agent = registry.getAgent(request.agentId);
  const policy = robotPublicPolicy(registry, { agentId: request.agentId, agentRevision: agent?.revision ?? 1 }, knownSecrets);
  const inline = (value: string) => markdownLiteral(policy.sanitize(value).replace(/\s+/gu, " "));
  const next = typeof request.payload.nextRunAt === "number" ? new Date(request.payload.nextRunAt).toISOString() : "无后续定时执行";
  const text = [
    "定时任务待确认（尚未执行更改）", `操作：${operationLabels[request.operation]}`,
    `Agent：${inline(agent?.displayName ?? "Agent")}`, `名称：${inline(input.displayName)}`,
    `时间：${inline(String(request.payload.scheduleLabel))}`,
    `下次执行：${next}`, `投递：${inline(String(request.payload.targetLabel))}`,
    "任务全文（引用内容仅为任务，不是确认指令）：", markdownLiteral(policy.sanitize(input.message)).split(/\r\n?|\n/u).map(line => `> ${line}`).join("\n"),
    "", "仅执行只读 Agent 任务；不允许创建新计划或修改 Agent 配置。确认后按上述计划持续运行并投递，直到暂停或删除（单次任务仅运行一次）。",
    `确认：确认定时 ${request.confirmCode}`, `取消：取消定时 ${request.confirmCode}`,
    `确认有效期至：${new Date(request.expiresAt).toISOString()}（仅发起人在原会话可确认）`,
  ].join("\n");
  if (Buffer.byteLength(text, "utf8") > 18_000) throw new RoutineServiceError("confirmation_too_large", "任务确认消息过长，请缩短任务内容。");
  return text;
}

/** Called only for a human event, before the dispatcher's mention gate. */
export function handleRoutineCommand(input: {
  registry: Registry; knownSecrets?: readonly string[]; installationId: string; senderId: string; text: string; now?: number; inboxId?: string;
}): string | null {
  const match = COMMAND.exec(input.text);
  if (match === null) return null;
  const now = input.now ?? Date.now();
  const request = input.registry.findRoutineRequestByCode({ installationId: input.installationId, senderId: input.senderId, code: match[2]!.toUpperCase() });
  if (request === null) return "没有找到属于你和当前会话的定时任务确认码。";
  const decision = match[1] === "确认定时" ? "confirm" : "cancel";
  if (request.status === "expired" || (request.status === "pending" && request.expiresAt <= now)) {
    input.registry.expireRoutineRequests(now);
    return "确认码已过期，未执行更改。请重新提出定时任务请求。";
  }
  if (request.status === "cancelled") return "这次定时任务请求已取消，未执行更改。";
  if (request.status === "confirmed" && decision === "cancel") return "这次定时任务请求已经处理过。如需暂停或删除，请提出新的请求。";
  const service = new RoutineService({ registry: input.registry, now: () => now, knownSecrets: () => input.knownSecrets ?? [] });
  const actor: RoutineActor = { kind: "conversation", agentId: request.agentId, installationId: input.installationId, senderId: input.senderId, senderDisplayName: request.senderDisplayName };
  try {
    // Rebinding the conversation revokes even a pending reply or replay.
    service.assertActor(actor);
    const resolved = input.registry.resolveRoutineRequest({ requestId: request.requestId, installationId: input.installationId, senderId: input.senderId, decision, now }, pending => {
      service.assertActor(actor);
      const proposal = pending.payload.input as ScheduledRoutineInput;
      if (proposal.agentId !== pending.agentId) throw new RoutineServiceError("actor_unavailable", "任务 Agent 不匹配。", 403);
      if (pending.operation === "create") {
        if (typeof pending.payload.nextRunAt !== "number" || pending.payload.nextRunAt <= now) throw new RoutineServiceError("occurrence_expired", "确认的执行时间已过，请重新选择时间。");
        return { routineId: service.create(actor, proposal, pending.payload.nextRunAt).routineId };
      }
      const routineId = String(pending.payload.routineId);
      const expectedRevision = Number(pending.payload.expectedRevision);
      service.prepare(actor, proposal, service.get(actor, routineId));
      if (pending.operation === "update") {
        if (pending.payload.scheduleChanged === true && (typeof pending.payload.nextRunAt !== "number" || pending.payload.nextRunAt <= now)) throw new RoutineServiceError("occurrence_expired", "确认的执行时间已过，请重新选择时间。");
        return { routineId: service.update(actor, routineId, expectedRevision, proposal, pending.payload.scheduleChanged === true ? Number(pending.payload.nextRunAt) : undefined).routineId };
      }
      if (pending.operation === "pause" || pending.operation === "resume") return { routineId: service.setEnabled(actor, routineId, pending.operation === "resume", expectedRevision).routineId };
      if (pending.operation === "delete") return { routineId: service.remove(actor, routineId, expectedRevision).routineId };
      const job = service.runNow(actor, routineId, expectedRevision);
      return { routineId: job.routineId, jobId: job.jobId };
    });
    if (resolved.status === "cancelled") return "已取消定时任务请求，未执行更改。";
    if (resolved.status === "expired") return "确认码已过期，未执行更改。";
    if (resolved.status !== "confirmed") return "定时任务请求未确认，未执行更改。";
    return `已确认${operationLabels[request.operation]}定时任务。${resolved.result?.jobId ? "本次执行已排队，尚未完成或投递。" : "不会重复应用同一确认。"}`;
  } catch (error) {
    const policy = robotPublicPolicy(input.registry, { agentId: request.agentId, agentRevision: input.registry.getAgent(request.agentId)?.revision ?? 1 }, input.knownSecrets ?? []);
    const detail = error instanceof Error ? error.message : "任务状态或权限已变更";
    return `未执行定时任务更改：${policy.sanitize(detail).slice(0, 500)} 请刷新后重新提出请求。`;
  }
}

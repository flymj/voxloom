import { randomUUID } from "node:crypto";
import { normalizeRoutineSchedule, summarizeRoutineSchedule } from "../automation/schedule.ts";
import { fallbackAgentThreadId } from "../accounts/personal-tools/api-conversation.ts";
import {
  describeSchedule, isoWithZone, SCHEDULE_LIMIT, SCHEDULE_MESSAGE_MAX, SCHEDULE_MIN_INTERVAL_SECONDS,
  scheduleDestinationView, PersonalScheduleError, type PersonalScheduleStore, type ScheduleDestination, type ScheduleRecord,
} from "../accounts/personal-tools/schedule-store.ts";
import type { PersonalToolsService } from "../accounts/personal-tools/service.ts";
import { agentDefinitionDrifted } from "./agent-definition.ts";
import type { ControlProposal, ControlContext } from "./execute.ts";
import { McpToolError, ok, optionalString, parseAgentRef, requireRevision, requireString, toolError, type McpPrincipal, type ToolOutcome } from "./catalog.ts";

const SCHEDULE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function clipPreview(text: string, max = 120): string {
  const chars = Array.from(text.replace(/\s+/gu, " ").trim());
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : chars.join("");
}

/** Short single-line title derived from the first non-empty line of a routine's message. */
export function scheduleTitle(message: string, max = 80): string {
  const firstLine = message.split(/\r?\n/u).map(line => line.replace(/^\s*(?:#+\s*|[-*•]\s*)/u, "").trim()).find(line => line !== "") ?? "";
  return clipPreview(firstLine, max);
}

function checkedScheduleMessage(raw: unknown): string {
  const message = requireString(raw, "message", 1, SCHEDULE_MESSAGE_MAX);
  if (message.trim() === "" || !message.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(message)) {
    throw new McpToolError("invalid_arguments", "message must be valid non-empty text without control characters.");
  }
  return message;
}

function checkedScheduleId(raw: unknown): string {
  const id = requireString(raw, "scheduleId", 36, 36);
  if (!SCHEDULE_ID_RE.test(id)) throw new McpToolError("invalid_arguments", "scheduleId must be a valid UUID.");
  return id;
}

function checkedRoutineSchedule(raw: unknown, now = Date.now()) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new McpToolError("invalid_arguments", "schedule must be an object (once, interval, daily, weekly, monthly, or cron).");
  }
  try {
    const normalized = normalizeRoutineSchedule(raw, now);
    if (normalized.kind === "interval" && normalized.everySeconds < SCHEDULE_MIN_INTERVAL_SECONDS) {
      throw new McpToolError("invalid_arguments", `Interval schedules must be at least ${SCHEDULE_MIN_INTERVAL_SECONDS} seconds.`);
    }
    return normalized;
  } catch (error) {
    if (error instanceof McpToolError) throw error;
    throw new McpToolError("invalid_arguments", "schedule specification is invalid or in the past.");
  }
}

export function schedulePayload(record: ScheduleRecord, store: PersonalScheduleStore): Record<string, unknown> {
  return {
    scheduleId: record.scheduleId,
    revision: record.revision,
    enabled: record.enabled,
    ref: `${record.ownerAccountId}/${record.agentId}`,
    ownerAccountId: record.ownerAccountId,
    agentId: record.agentId,
    title: scheduleTitle(record.message),
    summary: describeSchedule(record),
    message: record.message,
    schedule: record.schedule,
    timezone: record.timezone,
    nextRunAt: record.nextRunAt === null ? null : isoWithZone(record.nextRunAt, record.timezone),
    lastFiredAt: record.lastFiredAt === null ? null : isoWithZone(record.lastFiredAt, record.timezone),
    destination: scheduleDestinationView(record.destination),
    lastDeliveryOutcome: store.listRuns(record.userId, record.scheduleId, 1)[0]?.deliveryOutcome ?? "pending",
  };
}

export function mapScheduleError(error: unknown): ToolOutcome {
  if (error instanceof McpToolError) return toolError(error.code, error.message);
  if (error instanceof PersonalScheduleError) {
    switch (error.code) {
      case "not_found": return toolError("not_found", "Schedule not found.");
      case "stale": return toolError("revision_conflict", "Schedule changed since expectedRevision.", error.currentRevision === undefined ? undefined : { currentRevision: error.currentRevision });
      case "schedule_limit": return toolError("limit_exceeded", `At most ${SCHEDULE_LIMIT} schedules per account are allowed.`);
      default: return toolError("invalid_arguments", "Schedule update is invalid (or an expired one-shot cannot be resumed).");
    }
  }
  const message = error instanceof Error ? error.message : "";
  if (message.includes("self_schedule_forbidden") || /not_shared_identity_owner/u.test(message)) {
    return toolError("forbidden", "This group schedule requires the shared identity owner.");
  }
  throw error;
}

export interface CheckedCreateSchedule {
  ref: { ownerAccountId: string; agentId: string };
  refString: string;
  message: string;
  schedule: ReturnType<typeof checkedRoutineSchedule>;
  destination: ScheduleDestination;
}

export function checkCreateScheduleArgs(args: Record<string, unknown>, context: ControlContext):
  | { ok: true; value: CheckedCreateSchedule; agentName: string }
  | { ok: false; error: ToolOutcome } {
  try {
    const ref = parseAgentRef(args.ref);
    if (ref === null) throw new McpToolError("invalid_arguments", "ref must be `<ownerAccountId>/<agentId>`.");
    const agentView = context.agents.get(context.principal.userId, ref);
    if (agentView === null) return { ok: false, error: toolError("not_found", "Target Agent not found or not available to this account.") };
    const message = checkedScheduleMessage(args.message);
    const schedule = checkedRoutineSchedule(args.schedule);
    const dest = args.destination === undefined ? "agent_thread" : requireString(args.destination, "destination", 1, 32);
    if (dest !== "agent_thread" && dest !== "task_page") {
      throw new McpToolError("invalid_arguments", "destination must be agent_thread or task_page.");
    }
    const destination: ScheduleDestination = dest === "task_page"
      ? { kind: "task_page" }
      : { kind: "agent_thread", conversationId: fallbackAgentThreadId(ref.agentId) };
    return {
      ok: true,
      agentName: agentView.name || ref.agentId,
      value: { ref, refString: `${ref.ownerAccountId}/${ref.agentId}`, message, schedule, destination },
    };
  } catch (error) {
    return { ok: false, error: error instanceof McpToolError ? toolError(error.code, error.message) : toolError("invalid_arguments", "Invalid schedule arguments.") };
  }
}

export function createScheduleProposal(value: CheckedCreateSchedule, agentName: string, rawArgs: Record<string, unknown>): ControlProposal {
  const destLabel = value.destination.kind === "agent_thread"
    ? `Agent 对话线程（${value.destination.conversationId}）`
    : "任务页（task_page）";
  return {
    tool: "create_schedule",
    args: { ...rawArgs },
    agentId: value.ref.agentId,
    summary: `为 Agent ${agentName} 创建定时任务（${summarizeRoutineSchedule(value.schedule)}）`,
    items: [
      { key: "agent", label: "执行 Agent", before: "—", after: `${agentName}（${value.refString}）` },
      { key: "schedule", label: "周期计划", before: "—", after: summarizeRoutineSchedule(value.schedule) },
      { key: "destination", label: "结果投递", before: "—", after: destLabel },
      { key: "message", label: "任务指令", before: "—", after: clipPreview(value.message, 80) },
    ],
  };
}

export function listSchedulesTool(args: Record<string, unknown>, principal: McpPrincipal, service: PersonalToolsService): ToolOutcome {
  try {
    const refFilter = args.ref === undefined ? null : parseAgentRef(args.ref);
    if (args.ref !== undefined && refFilter === null) throw new McpToolError("invalid_arguments", "ref must be `<ownerAccountId>/<agentId>`.");
    const agentIdFilter = optionalString(args.agentId, "agentId", 1, 200);
    const store = service.schedules();
    const rows = store.list(principal.userId).filter(row => {
      if (refFilter !== null && (row.ownerAccountId !== refFilter.ownerAccountId || row.agentId !== refFilter.agentId)) return false;
      if (agentIdFilter !== undefined && row.agentId !== agentIdFilter) return false;
      return true;
    });
    return ok({ schedules: rows.map(row => schedulePayload(row, store)) });
  } catch (error) {
    return mapScheduleError(error);
  }
}

export function executeCreateScheduleTool(args: Record<string, unknown>, context: ControlContext): ToolOutcome {
  try {
    const checked = checkCreateScheduleArgs(args, context);
    if (!checked.ok) return checked.error;
    const { ref, message, schedule, destination } = checked.value;
    // revision 0 authorizes the current local Agent. A frozen definition pin, when the proposal carried one, is the only "changed" check.
    if (agentDefinitionDrifted(context.confirmedDefinitionFingerprint, context.ownedAgents, ref.agentId)) {
      return toolError("revision_conflict", "The object changed since the expected revision.");
    }
    context.service.assertScheduleCreate(context.principal.userId, { ownerAccountId: ref.ownerAccountId, agentId: ref.agentId, revision: 0 });
    const store = context.service.schedules();
    const created = store.create({
      userId: context.principal.userId,
      ownerAccountId: ref.ownerAccountId,
      agentId: ref.agentId,
      message,
      schedule,
      destination,
      executionSource: { kind: "personal" },
      createdFromRequestId: `chat:${randomUUID()}`,
      now: Date.now(),
    });
    return ok(schedulePayload(created, store));
  } catch (error) {
    return mapScheduleError(error);
  }
}

export function executeUpdateScheduleTool(args: Record<string, unknown>, principal: McpPrincipal, service: PersonalToolsService): ToolOutcome {
  try {
    const scheduleId = checkedScheduleId(args.scheduleId);
    const expectedRevision = requireRevision(args.expectedRevision, "expectedRevision");
    const message = args.message === undefined ? undefined : checkedScheduleMessage(args.message);
    const schedule = args.schedule === undefined ? undefined : checkedRoutineSchedule(args.schedule);
    if (message === undefined && schedule === undefined) {
      throw new McpToolError("invalid_arguments", "At least one of message or schedule is required.");
    }
    const store = service.schedules();
    const existing = store.get(principal.userId, scheduleId);
    if (existing === null) return toolError("not_found", "Schedule not found.");
    service.assertScheduleGroupOwner(existing, principal.userId);
    const updated = store.update(principal.userId, scheduleId, expectedRevision, {
      ...(message === undefined ? {} : { message }),
      ...(schedule === undefined ? {} : { schedule }),
    }, Date.now());
    return ok(schedulePayload(updated, store));
  } catch (error) {
    return mapScheduleError(error);
  }
}

export function executeSetScheduleEnabledTool(args: Record<string, unknown>, enabled: boolean, principal: McpPrincipal, service: PersonalToolsService): ToolOutcome {
  try {
    const scheduleId = checkedScheduleId(args.scheduleId);
    const expectedRevision = requireRevision(args.expectedRevision, "expectedRevision");
    const store = service.schedules();
    const existing = store.get(principal.userId, scheduleId);
    if (existing === null) return toolError("not_found", "Schedule not found.");
    if (enabled) service.assertScheduleGroupOwner(existing, principal.userId);
    const updated = store.setEnabled(principal.userId, scheduleId, expectedRevision, enabled, Date.now());
    return ok(schedulePayload(updated, store));
  } catch (error) {
    return mapScheduleError(error);
  }
}

export function executeDeleteScheduleTool(args: Record<string, unknown>, principal: McpPrincipal, service: PersonalToolsService): ToolOutcome {
  try {
    const scheduleId = checkedScheduleId(args.scheduleId);
    const expectedRevision = requireRevision(args.expectedRevision, "expectedRevision");
    const store = service.schedules();
    const removed = store.remove(principal.userId, scheduleId, expectedRevision, Date.now());
    return ok({ scheduleId: removed.scheduleId, revision: removed.revision, deleted: true });
  } catch (error) {
    return mapScheduleError(error);
  }
}

export async function executeRunScheduleNowTool(args: Record<string, unknown>, principal: McpPrincipal, service: PersonalToolsService): Promise<ToolOutcome> {
  try {
    const scheduleId = checkedScheduleId(args.scheduleId);
    const view = await service.runScheduleNow(principal.userId, scheduleId);
    return ok({
      scheduleId,
      taskId: view.request.requestId,
      status: view.status,
      agentRef: `${view.request.agent.ownerAccountId}/${view.request.agent.agentId}`,
    });
  } catch (error) {
    return mapScheduleError(error);
  }
}

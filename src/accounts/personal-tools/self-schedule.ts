import type { ScheduleConversationDelivery } from "./schedule-conversation.ts";
/**
 * agent_self.schedule_* on the parent. The initiator (the schedule owner), the Agent and the creating request come from
 * the tracked run; the arguments only carry schedule content and a schedule id that must belong to the initiator.
 */
import { apiConversationOf, fallbackAgentThreadId } from "./api-conversation.ts";
import type { PersonalTaskRequest } from "./model.ts";
import { describeSchedule, isoWithZone, scheduleDestinationView, PersonalScheduleError, type PersonalScheduleStore, type ScheduleDestination, type ScheduleRecord } from "./schedule-store.ts";
import {
  SelfExecutionError, scheduleGetArgsSchema, scheduleCreateArgsSchema, scheduleHistoryArgsSchema, scheduleRevisionArgsSchema, runInBackgroundArgsSchema, scheduleUpdateArgsSchema,
  type ScheduleOperation,
} from "./self-protocol.ts";

const when = (record: ScheduleRecord): string | null => (record.nextRunAt === null ? null : isoWithZone(record.nextRunAt, record.timezone));
const state = (record: ScheduleRecord) => ({ schedule_id: record.scheduleId, revision: record.revision, enabled: record.enabled, next_run_at: when(record) });

function mapStoreError(error: unknown): never {
  if (error instanceof PersonalScheduleError) {
    if (error.code === "not_found") throw new SelfExecutionError("self_schedule_not_found"); // scoped store treats foreign, deleted and missing ids identically
    if (error.code === "stale") throw new SelfExecutionError("self_stale_revision", error.currentRevision === undefined ? undefined : { current_revision: error.currentRevision });
    if (error.code === "schedule_limit") throw new SelfExecutionError("self_schedule_limit");
    throw new SelfExecutionError("self_invalid_input");
  }
  if (error instanceof SelfExecutionError) throw error;
  throw new SelfExecutionError("self_failed");
}
function parse<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, args: unknown): T {
  const parsed = schema.safeParse(args);
  if (!parsed.success) throw new SelfExecutionError("self_invalid_input");
  return parsed.data;
}

export async function runScheduleOperation(input: {
  store: PersonalScheduleStore;
  conversations?: ScheduleConversationDelivery;
  request: Pick<PersonalTaskRequest, "source" | "agent">;
  userId: string;
  requestId: string;
  operation: ScheduleOperation;
  args: unknown;
  now: number;
}): Promise<Record<string, unknown>> {
  const { store, request, userId, now } = input;
  const agentThreadId = apiConversationOf(request.source, userId)
    ?? (request.source.agentApi?.management === true ? fallbackAgentThreadId(request.agent.agentId) : null);
  const supportedNonChannel = (): ("task_page" | "agent_thread")[] => [...(agentThreadId === null ? [] : ["agent_thread" as const]), "task_page" as const];
  const destinationOf = (value: "task_page" | "conversation" | "initiator" | "agent_thread" | undefined): ScheduleDestination => {
    if (value === "task_page") return { kind: "task_page" };
    if (value === "agent_thread") {
      if (agentThreadId !== null) return { kind: "agent_thread", conversationId: agentThreadId };
      throw new SelfExecutionError("self_destination_unsupported", { reason: request.source.schedule ? "scheduled_run" : "no_conversation_source", supported: ["task_page"] });
    }
    if (value === undefined) return agentThreadId !== null ? { kind: "agent_thread", conversationId: agentThreadId } : { kind: "task_page" };
    if (input.conversations) return input.conversations.bind(request, userId, input.requestId, now, value);
    throw new SelfExecutionError("self_destination_unsupported", { reason: request.source.schedule ? "scheduled_run" : request.source.provider === "dingtalk" && request.source.installation && !request.source.installation.conversationKind ? "legacy_source" : "no_conversation_source", supported: supportedNonChannel() });
  };
  if (request.source.provider === "routine" || request.source.schedule) {
    const args = input.args as { destination?: unknown; patch?: { destination?: unknown } } | null;
    if (args?.destination === "conversation" || args?.destination === "initiator" || args?.patch?.destination === "conversation" || args?.patch?.destination === "initiator") destinationOf(args?.destination === "initiator" || args?.patch?.destination === "initiator" ? "initiator" : "conversation");
    throw new SelfExecutionError("self_scheduled_run");
  }
  // Changing where or whether a group schedule posts needs the group's shared identity; pausing or deleting one's own
  // schedule only stops delivery and stays open to its owner even after the shared identity moved.
  const authorize = (scheduleId: string): void => {
    const row = store.get(userId, scheduleId);
    if (!row) throw new SelfExecutionError("self_schedule_not_found");
    if (row.destination.kind === "conversation" && row.destination.conversationKind === "group" && row.destination.deliveryTarget !== "initiator") {
      if (!input.conversations) throw new SelfExecutionError("self_schedule_forbidden", { reason: "not_shared_identity_owner" });
      input.conversations.assertGroupOwner(row.destination, userId);
    }
  };
  try {
    switch (input.operation) {
      case "schedule_create": {
        const args = parse(scheduleCreateArgsSchema, input.args);
        const destination = destinationOf(args.destination);
        const executionSource = input.conversations?.capture(request, userId)
          ?? (request.source.provider === "dingtalk" ? null : { kind: "personal" as const });
        if (destination.kind === "conversation" && executionSource?.kind !== "conversation") throw new SelfExecutionError("self_destination_unsupported", { reason: "no_conversation_source", supported: ["task_page"] });
        const created = store.create({ userId, ownerAccountId: request.agent.ownerAccountId, agentId: request.agent.agentId, message: args.message,
          schedule: args.schedule, destination, executionSource, createdFromRequestId: input.requestId, now });
        return { schedule_id: created.scheduleId, next_run_at: when(created), summary: describeSchedule(created), destination: scheduleDestinationView(created.destination), revision: created.revision };
      }
      case "run_in_background": {
        const args = parse(runInBackgroundArgsSchema, input.args);
        const at = new Date(now + 1000).toISOString();
        let destination: ScheduleDestination;
        if (args.report_to !== undefined) destination = destinationOf(args.report_to);
        else if (agentThreadId !== null) destination = { kind: "agent_thread", conversationId: agentThreadId };
        else {
          try { destination = destinationOf("conversation"); }
          catch (error) {
            if (!(error instanceof SelfExecutionError)) throw error;
            try { destination = destinationOf("initiator"); }
            catch (inner) { if (!(inner instanceof SelfExecutionError)) throw inner; destination = { kind: "task_page" }; }
          }
        }
        const executionSource = input.conversations?.capture(request, userId)
          ?? (request.source.provider === "dingtalk" ? null : { kind: "personal" as const });
        if (destination.kind === "conversation" && executionSource?.kind !== "conversation") throw new SelfExecutionError("self_destination_unsupported", { reason: "no_conversation_source", supported: supportedNonChannel() });
        const created = store.create({ userId, ownerAccountId: request.agent.ownerAccountId, agentId: request.agent.agentId, message: args.mission,
          schedule: { kind: "once", at, timezone: "Asia/Shanghai" }, destination, executionSource, createdFromRequestId: input.requestId, now, background: true });
        const note = destination.kind === "agent_thread"
          ? "后台任务已登记，约 1 秒后开始；完成（或失败）后系统会在当前应用对话里唤醒你，把结果交给你，由你向用户汇报并继续后续工作。现在请用一句话告知用户并结束本轮，不要等待或轮询。"
          : `后台任务已登记，约 1 秒后开始；完成后结果以 AI 卡片发到${destination.kind === "task_page" ? "Console 任务页" : destination.deliveryTarget === "initiator" ? "发起人的钉钉私聊" : "当前钉钉会话"}。现在请用一句话告知用户并结束本轮，不要等待或轮询。`;
        return { schedule_id: created.scheduleId, starts_at: isoWithZone(created.nextRunAt!, created.timezone), report_to: scheduleDestinationView(created.destination),
          note };
      }
      case "schedule_get": {
        const args = parse(scheduleGetArgsSchema, input.args);
        const row = store.get(userId, args.schedule_id);
        if (!row) throw new SelfExecutionError("self_schedule_not_found");
        return { schedule_id: row.scheduleId, revision: row.revision, enabled: row.enabled,
          message: row.message, schedule: row.schedule, timezone: row.timezone, summary: describeSchedule(row),
          next_run_at: when(row), destination: scheduleDestinationView(row.destination) };
      }
      case "schedule_list":
        return { schedules: store.list(userId).map(row => ({ schedule_id: row.scheduleId, revision: row.revision, enabled: row.enabled, summary: describeSchedule(row), next_run_at: when(row), message: row.message.slice(0, 200), destination: scheduleDestinationView(row.destination), last_delivery_outcome: store.listRuns(userId, row.scheduleId, 1)[0]?.deliveryOutcome ?? "pending" })) };
      case "schedule_update": {
        const args = parse(scheduleUpdateArgsSchema, input.args);
        // Moving a group schedule back to the task page only stops group posts; every other change needs the shared identity.
        if (args.patch.destination !== "task_page") authorize(args.schedule_id);
        const destination = args.patch.destination === undefined ? undefined : destinationOf(args.patch.destination);
        if (destination?.kind === "conversation") {
          const current = store.get(userId, args.schedule_id);
          if (!current) throw new SelfExecutionError("self_schedule_not_found");
          const source = current.executionSource ?? input.conversations?.executionSource(current);
          if (!source || source.kind !== "conversation") throw new SelfExecutionError("self_destination_unsupported", { reason: "no_conversation_source", supported: ["task_page"] });
          if (!input.conversations?.audienceAllowed(source, destination)) throw new SelfExecutionError("self_schedule_forbidden", { reason: "source_audience_changed" });
        }
        return state(store.update(userId, args.schedule_id, args.expected_revision, {
          ...(args.patch.message === undefined ? {} : { message: args.patch.message }),
          ...(args.patch.schedule === undefined ? {} : { schedule: args.patch.schedule }),
          ...(destination === undefined ? {} : { destination }),
        }, now));
      }
      case "schedule_pause": { const args = parse(scheduleRevisionArgsSchema, input.args); return state(store.setEnabled(userId, args.schedule_id, args.expected_revision, false, now)); }
      case "schedule_resume": { const args = parse(scheduleRevisionArgsSchema, input.args); authorize(args.schedule_id); return state(store.setEnabled(userId, args.schedule_id, args.expected_revision, true, now)); }
      case "schedule_delete": { const args = parse(scheduleRevisionArgsSchema, input.args); return state(store.remove(userId, args.schedule_id, args.expected_revision, now)); }
      case "schedule_history": {
        const args = parse(scheduleHistoryArgsSchema, input.args);
        if (store.get(userId, args.schedule_id) === null) throw new SelfExecutionError("self_schedule_not_found");
        const zone = store.get(userId, args.schedule_id)!.timezone;
        return { schedule_id: args.schedule_id, runs: store.listRuns(userId, args.schedule_id, args.limit ?? 20).map(run => ({
          scheduled_for: isoWithZone(run.scheduledFor, zone), outcome: run.outcome, reason: run.reason, request_id: run.requestId, delivery_outcome: run.deliveryOutcome ?? "pending" })) };
      }
    }
  } catch (error) { return mapStoreError(error); }
}

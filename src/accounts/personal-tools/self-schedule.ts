/**
 * agent_self.schedule_* on the parent. The initiator (the schedule owner), the Agent and the creating request come from
 * the tracked run; the arguments only carry schedule content and a schedule id that must belong to the initiator.
 */
import type { PersonalTaskRequest } from "./model.ts";
import { describeSchedule, isoWithZone, PersonalScheduleError, type PersonalScheduleStore, type ScheduleRecord } from "./schedule-store.ts";
import {
  SelfExecutionError, scheduleCreateArgsSchema, scheduleHistoryArgsSchema, scheduleRevisionArgsSchema, scheduleUpdateArgsSchema,
  type ScheduleOperation,
} from "./self-protocol.ts";

const when = (record: ScheduleRecord): string | null => (record.nextRunAt === null ? null : isoWithZone(record.nextRunAt, record.timezone));
const state = (record: ScheduleRecord) => ({ schedule_id: record.scheduleId, revision: record.revision, enabled: record.enabled, next_run_at: when(record) });

function mapStoreError(error: unknown): never {
  if (error instanceof PersonalScheduleError) {
    if (error.code === "not_found") throw new SelfExecutionError("self_unavailable"); // a foreign id looks exactly like a missing one
    if (error.code === "stale") throw new SelfExecutionError("self_stale_revision", error.currentRevision === undefined ? undefined : { current_revision: error.currentRevision });
    if (error.code === "schedule_limit") throw new SelfExecutionError("self_schedule_limit");
    throw new SelfExecutionError("self_invalid_input");
  }
  if (error instanceof SelfExecutionError) throw error;
  throw new SelfExecutionError("self_failed");
}
/** Conversation delivery needs a channel-ledger intake an occurrence does not have; only the task page is supported. */
function destinationOf(value: "task_page" | "conversation" | undefined): { kind: "task_page" } {
  if (value === "conversation") throw new SelfExecutionError("self_unavailable");
  return { kind: "task_page" };
}
function parse<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, args: unknown): T {
  const parsed = schema.safeParse(args);
  if (!parsed.success) throw new SelfExecutionError("self_invalid_input");
  return parsed.data;
}

export async function runScheduleOperation(input: {
  store: PersonalScheduleStore;
  request: Pick<PersonalTaskRequest, "source" | "agent">;
  userId: string;
  requestId: string;
  operation: ScheduleOperation;
  args: unknown;
  now: number;
}): Promise<Record<string, unknown>> {
  const { store, request, userId, now } = input;
  if (request.source.provider === "routine") throw new SelfExecutionError("self_scheduled_run");
  try {
    switch (input.operation) {
      case "schedule_create": {
        const args = parse(scheduleCreateArgsSchema, input.args);
        const destination = destinationOf(args.destination);
        const created = store.create({ userId, ownerAccountId: request.agent.ownerAccountId, agentId: request.agent.agentId, message: args.message,
          schedule: args.schedule, destination, createdFromRequestId: input.requestId, now });
        return { schedule_id: created.scheduleId, next_run_at: when(created), summary: describeSchedule(created), destination: created.destination, revision: created.revision };
      }
      case "schedule_list":
        return { schedules: store.list(userId).map(row => ({ schedule_id: row.scheduleId, revision: row.revision, enabled: row.enabled, summary: describeSchedule(row), next_run_at: when(row), message: row.message.slice(0, 200) })) };
      case "schedule_update": {
        const args = parse(scheduleUpdateArgsSchema, input.args);
        const destination = args.patch.destination === undefined ? undefined : destinationOf(args.patch.destination);
        return state(store.update(userId, args.schedule_id, args.expected_revision, {
          ...(args.patch.message === undefined ? {} : { message: args.patch.message }),
          ...(args.patch.schedule === undefined ? {} : { schedule: args.patch.schedule }),
          ...(destination === undefined ? {} : { destination }),
        }, now));
      }
      case "schedule_pause": { const args = parse(scheduleRevisionArgsSchema, input.args); return state(store.setEnabled(userId, args.schedule_id, args.expected_revision, false, now)); }
      case "schedule_resume": { const args = parse(scheduleRevisionArgsSchema, input.args); return state(store.setEnabled(userId, args.schedule_id, args.expected_revision, true, now)); }
      case "schedule_delete": { const args = parse(scheduleRevisionArgsSchema, input.args); return state(store.remove(userId, args.schedule_id, args.expected_revision, now)); }
      case "schedule_history": {
        const args = parse(scheduleHistoryArgsSchema, input.args);
        if (store.get(userId, args.schedule_id) === null) throw new SelfExecutionError("self_unavailable");
        const zone = store.get(userId, args.schedule_id)!.timezone;
        return { schedule_id: args.schedule_id, runs: store.listRuns(userId, args.schedule_id, args.limit ?? 20).map(run => ({
          scheduled_for: isoWithZone(run.scheduledFor, zone), outcome: run.outcome, reason: run.reason, request_id: run.requestId })) };
      }
    }
  } catch (error) { return mapStoreError(error); }
}

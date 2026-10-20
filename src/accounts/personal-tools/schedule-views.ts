/** Console projections of personal schedules. Every call is scoped by the authenticated user id; a foreign id is not_found. */
import type { PersonalScheduleRunView, PersonalScheduleView, PersonalSchedulesPort } from "./http-contract.ts";
import { describeSchedule, isoWithZone, scheduleDestinationView, PersonalScheduleError, type PersonalScheduleStore, type ScheduleRecord } from "./schedule-store.ts";

const PREVIEW = 120;
/** The Console preview is one line and at most 120 UTF-16 units; never split an emoji. */
function messagePreview(message: string): string {
  let preview = "";
  for (const point of message.replace(/\s+/gu, " ").trim()) {
    if (preview.length + point.length > PREVIEW) break;
    preview += point;
  }
  return preview;
}
function view(store: PersonalScheduleStore, record: ScheduleRecord, detail = false): PersonalScheduleView {
  return {
    scheduleId: record.scheduleId, summary: describeSchedule(record),
    agent: { ownerAccountId: record.ownerAccountId, agentId: record.agentId, name: null },
    message: detail ? record.message : messagePreview(record.message), enabled: record.enabled, revision: record.revision,
    nextRunAt: record.nextRunAt === null ? null : isoWithZone(record.nextRunAt, record.timezone),
    lastFiredAt: record.lastFiredAt === null ? null : isoWithZone(record.lastFiredAt, record.timezone), destination: scheduleDestinationView(record.destination),
    lastDeliveryOutcome: store.listRuns(record.userId, record.scheduleId, 1)[0]?.deliveryOutcome ?? "pending",
  };
}
export function createSchedulesPort(store: PersonalScheduleStore, now: () => number = Date.now, authorizeAction?: (record: ScheduleRecord, userId: string) => void): PersonalSchedulesPort {
  return {
    list: userId => store.list(userId).map(record => view(store, record)),
    get: (userId, scheduleId) => {
      const record = store.get(userId, scheduleId);
      if (!record) throw new PersonalScheduleError("not_found");
      return view(store, record, true);
    },
    update: (userId, scheduleId, patch) => {
      const record = store.get(userId, scheduleId);
      if (!record) throw new PersonalScheduleError("not_found");
      authorizeAction?.(record, userId);
      return view(store, store.update(userId, scheduleId, patch.expectedRevision, { message: patch.message }, now()), true);
    },
    runs: (userId, scheduleId, limit): PersonalScheduleRunView[] => {
      const zone = store.get(userId, scheduleId)?.timezone;
      if (zone === undefined) throw new PersonalScheduleError("not_found");
      return store.listRuns(userId, scheduleId, limit).map(run => ({ scheduledFor: isoWithZone(run.scheduledFor, zone), outcome: run.outcome, reason: run.reason, requestId: run.requestId, deliveryOutcome: run.deliveryOutcome ?? "pending" }));
    },
    act: (userId, scheduleId, action, expectedRevision) => {
      if (action !== "pause" && authorizeAction) {
        const record = store.get(userId, scheduleId);
        if (!record) throw new PersonalScheduleError("not_found");
        authorizeAction(record, userId);
      }
      if (action === "delete") return view(store, store.remove(userId, scheduleId, expectedRevision, now()));
      return view(store, store.setEnabled(userId, scheduleId, expectedRevision, action === "resume", now()));
    },
  };
}

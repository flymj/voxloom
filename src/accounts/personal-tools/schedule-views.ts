/** Console projections of personal schedules. Every call is scoped by the authenticated user id; a foreign id is not_found. */
import type { PersonalScheduleRunView, PersonalScheduleView, PersonalSchedulesPort } from "./http-contract.ts";
import { describeSchedule, isoWithZone, PersonalScheduleError, type PersonalScheduleStore, type ScheduleRecord } from "./schedule-store.ts";

const PREVIEW = 120;
function view(record: ScheduleRecord): PersonalScheduleView {
  return {
    scheduleId: record.scheduleId, summary: describeSchedule(record),
    agent: { ownerAccountId: record.ownerAccountId, agentId: record.agentId, name: null },
    message: Array.from(record.message).slice(0, PREVIEW).join(""), enabled: record.enabled, revision: record.revision,
    nextRunAt: record.nextRunAt === null ? null : isoWithZone(record.nextRunAt, record.timezone),
    lastFiredAt: record.lastFiredAt === null ? null : isoWithZone(record.lastFiredAt, record.timezone), destination: record.destination,
  };
}
export function createSchedulesPort(store: PersonalScheduleStore, now: () => number = Date.now): PersonalSchedulesPort {
  return {
    list: userId => store.list(userId).map(view),
    runs: (userId, scheduleId, limit): PersonalScheduleRunView[] => {
      const zone = store.get(userId, scheduleId)?.timezone;
      if (zone === undefined) throw new PersonalScheduleError("not_found");
      return store.listRuns(userId, scheduleId, limit).map(run => ({ scheduledFor: isoWithZone(run.scheduledFor, zone), outcome: run.outcome, reason: run.reason, requestId: run.requestId }));
    },
    act: (userId, scheduleId, action, expectedRevision) => {
      if (action === "delete") return view(store.remove(userId, scheduleId, expectedRevision, now()));
      return view(store.setEnabled(userId, scheduleId, expectedRevision, action === "resume", now()));
    },
  };
}

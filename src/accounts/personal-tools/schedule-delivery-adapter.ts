/**
 * Delivery-port adapter over the schedule occurrence record (`personal_schedule_runs.delivery_outcome` and `send_key`), written by
 * `ScheduleConversationDelivery` and `scheduleStreamFence`. It is a record of the host's DECISIONS about an occurrence, not a
 * sender: the card or the outbox sends (both fenced by the schedule), so `deliver` is not offered here (route a send to
 * `task_card` or `channel`).
 *
 * | ScheduleDeliveryOutcome (+ send_key)              | port state | reason |
 * |---|---|---|
 * | `pending`, no send key                             | queued     | |
 * | `pending`, send key set                            | queued     | `send_in_flight` (a crash leaves the key; the next send attempt then records `send_uncertain`) |
 * | `deferred`                                         | queued     | `deferred` (pacing hold) |
 * | `delivered`                                        | accepted   | (a task-page occurrence is `delivered` when admitted: the task page is its channel) |
 * | `silent`                                           | suppressed | `silent` |
 * | `suppressed`                                       | suppressed | `repeat` |
 * | `merged:N`                                         | suppressed | `merged` (sent inside another occurrence's message) |
 * | `fallback:*send_uncertain*`                        | uncertain  | the fence found a send key from a send whose result was never recorded |
 * | `fallback:<other>`                                 | failed     | the code after `fallback:` (binding no longer valid, private result, send rejected, timeout) |
 *
 * Writes: `recordSuppressed` with reason `silent` -> `recordSilent`; reason `repeat` -> `recordDelivery("suppressed")`. A `merged`
 * suppression needs the other occurrence's count and is not written here (the attention store does it).
 */
import type { DeliveryAdapter, DeliveryHandle, DeliveryReceipt } from "./delivery-port.ts";
import type { ChannelTaskLedger } from "./channel-ledger.ts";
import type { PersonalScheduleStore, ScheduleDeliveryOutcome } from "./schedule-store.ts";

export const scheduleRef = (scheduleId: string, scheduledFor: number): string => `${scheduleId}:${scheduledFor}`;
export function parseScheduleRef(ref: string): { scheduleId: string; scheduledFor: number } | null {
  const at = ref.lastIndexOf(":");
  const scheduledFor = Number(ref.slice(at + 1));
  return at <= 0 || !Number.isSafeInteger(scheduledFor) ? null : { scheduleId: ref.slice(0, at), scheduledFor };
}

export function scheduleOutcomeState(outcome: ScheduleDeliveryOutcome, sendKey: string | null, at: number): DeliveryReceipt {
  const make = (state: DeliveryReceipt["state"], reason?: string): DeliveryReceipt => ({ state, attempts: 0, resentAfterUnknown: false, at, ...(reason === undefined ? {} : { reason }) });
  if (outcome === "pending") return make("queued", sendKey === null ? undefined : "send_in_flight");
  if (outcome === "deferred") return make("queued", "deferred");
  if (outcome === "delivered") return make("accepted");
  if (outcome === "silent") return make("suppressed", "silent");
  if (outcome === "suppressed") return make("suppressed", "repeat");
  if (outcome.startsWith("merged:")) return make("suppressed", "merged");
  const code = outcome.slice("fallback:".length);
  return make(code.includes("send_uncertain") ? "uncertain" : "failed", code);
}

export function createScheduleDeliveryAdapter(ports: { store: Pick<PersonalScheduleStore, "occurrence" | "recordSilent" | "recordDelivery">; /** Lets `outcomeOf` find the occurrence of a task (its intake carries the schedule origin). */ ledger?: Pick<ChannelTaskLedger, "findIntakeByRequest">; scheduleOriginOf?: (taskId: string) => { scheduleId: string; scheduledFor: number } | undefined; now?: () => number }): DeliveryAdapter {
  const now = ports.now ?? Date.now;
  const read = (ref: string): DeliveryReceipt | null => {
    const parsed = parseScheduleRef(ref);
    const occurrence = parsed === null ? null : ports.store.occurrence(parsed.scheduleId, parsed.scheduledFor);
    return occurrence === null ? null : scheduleOutcomeState(occurrence.deliveryOutcome, occurrence.sendKey, now());
  };
  return {
    id: "schedule",
    deliver() { return null; },
    recordSuppressed(intent, reason) {
      const parsed = parseScheduleRef(intent.route.ref);
      if (parsed === null) return null;
      const handle: DeliveryHandle = { adapter: "schedule", ref: intent.route.ref, key: intent.idempotencyKey };
      // Both writes are conditional on the occurrence still being pending (or a task-page `delivered`): a second call changes nothing.
      if (reason === "silent") { ports.store.recordSilent(parsed.scheduleId, parsed.scheduledFor); return handle; }
      if (reason === "repeat") { ports.store.recordDelivery(parsed.scheduleId, parsed.scheduledFor, "suppressed"); return handle; }
      return null;
    },
    receipt(handle) { return read(handle.ref); },
    outcomeOf(taskId) {
      const origin = ports.ledger?.findIntakeByRequest(taskId)?.scheduleOrigin ?? ports.scheduleOriginOf?.(taskId);
      return origin === undefined ? null : read(scheduleRef(origin.scheduleId, origin.scheduledFor));
    },
  };
}

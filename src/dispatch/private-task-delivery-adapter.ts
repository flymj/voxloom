/**
 * Delivery-port adapter over the channel-ledger outbox (the private-task / Workbench channel). The outbox and
 * `PrivateTaskDeliveryPump` stay the mechanism; this projects a row onto the port's states.
 *
 * | outbox row                                                        | port state | note |
 * |---|---|---|
 * | queued, never sent unknown                                        | queued     | includes backoff after a clear failure (`retry`) |
 * | sending, claim younger than `staleAfterMs`                        | queued     | in flight; nothing is proven yet |
 * | sending, claim older than `staleAfterMs`                          | uncertain  | the sender is gone; the pump will release it and send again |
 * | queued with `resent_after_unknown > 0`                            | uncertain  | an earlier attempt may have reached the channel: a crash-lost send (stale release) or a send with no definite answer (`ChannelSendError.outcomeUnknown`: timeout or transport error after dispatch, unreadable 200, 5xx), settled `retry` with `outcomeUnknown`; the next attempt's `delivery_attempts.detail` carries `:resent_after_unknown_N` |
 * | sent                                                              | accepted   | `resentAfterUnknown` = the row was resent after an unknown |
 * | failed, `resent_after_unknown = 0`                                | failed     | `reason` = the stored fixed error code |
 * | failed, `resent_after_unknown > 0`                                | uncertain  | the host gave up, but an earlier send may have gone out |
 * | (no row; port decided `silent`)                                   | suppressed | the outbox has no suppressed state: the port keeps the receipt and writes a trace step |
 *
 * Port intent to outbox kind: progress -> `status`; outcome notify -> `result`, failed/uncertain -> `failure`; decision_request ->
 * `question`; notice -> `notice`. Idempotency is the outbox's own (intake, dedupe key) uniqueness.
 * Ordering caveat: `claimDeliveries` keeps order within one intake and target kind, so a paced (deferred) row blocks later rows of the SAME
 * intake until its `nextAttemptAt`; a failure or decision of that same intake queued behind it is not immediate there. Pacing applies to
 * proactive occurrences, which have one result row per intake, so this does not arise today; it would for a second row on one intake.
 * Not in the outbox: the `ack` kind and the provider receipt (the pump does not store it), so `providerReceipt` is never set here.
 */
import type { ChannelTaskLedger, DeliveryKind, DeliveryView } from "../accounts/personal-tools/channel-ledger.ts";
import type { DeliveryAdapter, DeliveryHandle, DeliveryIntent, DeliveryReceipt, DeliveryState } from "../accounts/personal-tools/delivery-port.ts";

export const DEFAULT_SENDING_STALE_MS = 120_000;

export function outboxKindOf(intent: Pick<DeliveryIntent, "kind" | "outcomeKind">): DeliveryKind {
  if (intent.kind === "progress") return "status";
  if (intent.kind === "decision_request") return "question";
  if (intent.kind === "notice") return "notice";
  return intent.outcomeKind === "failed" || intent.outcomeKind === "uncertain" ? "failure" : "result";
}

/** The projection, pure so it can be asserted against rows of the real ledger. */
export function outboxState(row: Pick<DeliveryView, "state" | "claimedAt" | "resentAfterUnknown" | "errorCode" | "attempts" | "sentAt">, now: number, staleAfterMs = DEFAULT_SENDING_STALE_MS): DeliveryReceipt {
  const resent = row.resentAfterUnknown > 0;
  const base = { attempts: row.attempts, resentAfterUnknown: resent, at: row.sentAt ?? now } as const;
  let state: DeliveryState;
  let reason: string | undefined = row.errorCode ?? undefined;
  if (row.state === "sent") { state = "accepted"; reason = undefined; }
  else if (row.state === "failed") state = resent ? "uncertain" : "failed";
  else if (row.state === "sending") {
    const stale = row.claimedAt !== null && row.claimedAt <= now - staleAfterMs;
    state = stale ? "uncertain" : "queued";
    if (stale) reason = "send_outcome_unknown";
  } else if (resent) { state = "uncertain"; reason = "send_outcome_unknown"; }
  else state = "queued";
  return { state, ...base, ...(reason === undefined ? {} : { reason }) };
}

export function createChannelDeliveryAdapter(ports: { ledger: Pick<ChannelTaskLedger, "enqueueDelivery" | "getDelivery" | "findIntakeByRequest" | "listDeliveries" | "getIntake">; now?: () => number; staleAfterMs?: number }): DeliveryAdapter {
  const now = ports.now ?? Date.now;
  const handleOf = (deliveryId: string, intent: Pick<DeliveryIntent, "route" | "idempotencyKey">): DeliveryHandle => ({ adapter: "channel", ref: intent.route.ref, key: deliveryId });
  return {
    id: "channel",
    deliver(intent, options) {
      if (!("text" in intent.body)) return null;
      const { deliveryId } = ports.ledger.enqueueDelivery({
        intakeId: intent.route.ref, dedupeKey: intent.idempotencyKey, kind: outboxKindOf(intent), audience: intent.audience, text: intent.body.text,
        ...(intent.body.cardJson === undefined ? {} : { cardJson: intent.body.cardJson }),
        ...(intent.route.address?.requestId === undefined ? {} : { requestId: intent.route.address.requestId }),
        ...(options?.notBefore === undefined ? {} : { nextAttemptAt: options.notBefore }),
      });
      return handleOf(deliveryId, intent);
    },
    receipt(handle) {
      const row = ports.ledger.getDelivery(handle.key);
      return row === null ? null : outboxState(row, now(), ports.staleAfterMs);
    },
    outcomeOf(taskId) {
      const intake = ports.ledger.findIntakeByRequest(taskId);
      if (intake === null) return null;
      const rows = ports.ledger.listDeliveries({ intakeId: intake.intakeId }).filter(row => row.kind === "result" || row.kind === "failure");
      if (rows.length === 0) return null;
      // The latest outcome row is the one the person is waiting on.
      return outboxState(rows[rows.length - 1]!, now(), ports.staleAfterMs);
    },
  };
}

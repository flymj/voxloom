/**
 * Delivery-port adapter over the registry `outbound` queue (group and conversation replies of the dispatcher lane). The queue and
 * `Dispatcher#drainOutbound` stay the mechanism.
 *
 * | outbound row                                                   | port state | note |
 * |---|---|---|
 * | pending, retry with `resent_after_unknown = 0`                 | queued     | `reason` = last error of a clear failed attempt |
 * | retry with `resent_after_unknown > 0`                          | uncertain  | `send_outcome_unknown`: a lost lease or a send with no definite answer (`ChannelSendError.outcomeUnknown`); it is sent again |
 * | processing, lease still valid, `resent_after_unknown = 0`      | queued     | in flight |
 * | processing, lease expired (nobody finished it)                 | uncertain  | `send_outcome_unknown`; the next claim sends again |
 * | processing with `resent_after_unknown > 0`                     | uncertain  | re-sent after an unknown; result not known yet |
 * | completed                                                      | accepted   | `providerReceipt` = the stored provider message id |
 * | dead, `resent_after_unknown = 0`                               | failed     | `reason` = stored error |
 * | dead, `resent_after_unknown > 0`                               | uncertain  | gave up, but an earlier send may have gone out |
 *
 * Idempotency is the queue's own: one row per inbox key, a replay with different content is a conflict (thrown by the registry).
 * The queue has no suppressed state; a `silent` outcome is kept by the port (receipt plus trace step).
 */
import type { OutboundRecord, Registry } from "../storage/registry.ts";
import type { DeliveryAdapter, DeliveryHandle, DeliveryReceipt, DeliveryState } from "../accounts/personal-tools/delivery-port.ts";

export function outboundState(row: Pick<OutboundRecord, "status" | "leaseUntil" | "resentAfterUnknown" | "lastError" | "attemptCount" | "providerReceipt">, now: number): DeliveryReceipt {
  const resent = row.resentAfterUnknown > 0;
  let state: DeliveryState;
  let reason: string | undefined = row.lastError === "" ? undefined : row.lastError;
  if (row.status === "completed") { state = "accepted"; reason = undefined; }
  else if (row.status === "dead") state = resent ? "uncertain" : "failed";
  else if (row.status === "processing") {
    const expired = row.leaseUntil !== null && row.leaseUntil < now;
    state = expired || resent ? "uncertain" : "queued";
    if (state === "uncertain") reason = "send_outcome_unknown";
  } else if (row.status === "retry" && resent) { state = "uncertain"; reason = "send_outcome_unknown"; }
  else state = "queued";
  return { state, attempts: row.attemptCount, resentAfterUnknown: resent, at: now,
    ...(row.status === "completed" && row.providerReceipt !== "" ? { providerReceipt: row.providerReceipt } : {}), ...(reason === undefined ? {} : { reason }) };
}

export function createGroupReplyDeliveryAdapter(ports: { registry: Pick<Registry, "enqueueOutbound" | "getOutbound" | "getOutboundByInbox">; now?: () => number }): DeliveryAdapter {
  const now = ports.now ?? Date.now;
  return {
    id: "group_reply",
    deliver(intent, options) {
      const address = intent.route.address;
      if (!("text" in intent.body) || address?.connectionId === undefined || address.conversationId === undefined || address.inboundTransportEventId === undefined) return null;
      const row = ports.registry.enqueueOutbound({ inboxId: intent.route.ref, connectionId: address.connectionId, conversationId: address.conversationId,
        inboundTransportEventId: address.inboundTransportEventId, body: { format: "text", text: intent.body.text }, availableAt: options?.notBefore ?? now(),
        ...(address.replyToInboxId === undefined ? {} : { replyToInboxId: address.replyToInboxId }) });
      return { adapter: "group_reply", ref: intent.route.ref, key: row.outboundId };
    },
    receipt(handle) {
      const row = ports.registry.getOutbound(handle.key);
      return row === null ? null : outboundState(row, now());
    },
    outcomeOf() { return null; /* keyed by inbox, not by personal task id: use receipt() with the handle */ },
  };
}

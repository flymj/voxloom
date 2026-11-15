/**
 * Delivery-port adapter over the task card: `stream_record` (versions, `fallback_state`) plus the `stream_tail` chunks, driven by
 * `StreamDeliveryPump`. The pump stays the only sender and still derives card versions from the run event log; the adapter's
 * `present` and `deliver` publish through the same ledger calls (`publishStreamVersion`, `markStreamTerminal`) and never send.
 *
 * Projection of the card's FINAL delivery (a card that is still progressing has no outcome yet and reports `queued`):
 * | stream_record / tail                                                               | port state | note |
 * |---|---|---|
 * | `mode = legacy`                                                                    | (none)     | the card is not used; the channel outbox delivers |
 * | no terminal version yet, or `acked_version < terminal_version`                      | queued     | includes an in-flight update: card updates are versioned and idempotent, so a lost one is simply sent again |
 * | terminal acked, `create_state != created`, no fallback                              | failed     | `settleStreamSend(failed)` bumps the ack without creating the card; the pump then sets `fallback_state=required` |
 * | `fallback_state = required`                                                         | queued     | the plain finalized message is still to be sent |
 * | terminal acked and `create_state = created`, tail open (pending or sending)         | queued     | accepted chunks are known; the rest follow |
 * | terminal acked, tail has a failed chunk or fallback tail failed                     | failed     | `reason = tail_failed` |
 * | terminal acked and `create_state = created`, tail done or none                      | accepted   | `providerReceipt` = the card's provider receipt |
 * | `fallback_state = sent`                                                             | accepted   | the plain message was accepted |
 * No `uncertain` is projected, and that is a property of the mechanism, not a gap in the projection: a card update has no
 * "possibly done" state (the stream version makes a repeat harmless), and a tail chunk whose send result was lost goes back to
 * `pending` and is sent again labelled (decision 7's duplicate-over-hole), without any stored marker. Nothing here can tell a
 * silently ended or pacing-ended schedule card (settled `created` with no send) from a sent one: the schedule adapter, whose record
 * says `silent`/`suppressed`/`merged`, is the authority for that and wins in `deliveryStatus`.
 */
import { createHash } from "node:crypto";
import type { ChannelTaskLedger, StreamRecordView } from "../accounts/personal-tools/channel-ledger.ts";
import type { DeliveryAdapter, DeliveryHandle, DeliveryReceipt, DeliveryState } from "../accounts/personal-tools/delivery-port.ts";

type TailState = { total: number; sent: number; failed: number; open: number; firstReceipt: string | null } | null;

export function streamDeliveryState(record: StreamRecordView, tail: TailState, fallbackTail: TailState, now: number): DeliveryReceipt | null {
  if (record.mode === "legacy") return null;
  const base = { attempts: 0, resentAfterUnknown: false, at: record.updatedAt ?? now } as const;
  const receipt = record.providerReceipt === null ? {} : { providerReceipt: record.providerReceipt };
  const make = (state: DeliveryState, reason?: string): DeliveryReceipt => ({ state, ...base, ...(state === "accepted" ? receipt : {}), ...(reason === undefined ? {} : { reason }) });
  if (record.terminalVersion === null || record.ackedVersion < record.terminalVersion) return make("queued");
  if (record.fallbackState === "required") return fallbackTail !== null && fallbackTail.failed > 0 ? make("failed", "tail_failed") : make("queued", "fallback_pending");
  if (record.fallbackState === "sent") return fallbackTail !== null && fallbackTail.failed > 0 ? make("failed", "tail_failed") : make("accepted");
  if (record.createState !== "created") return make("failed", "card_not_created");
  if (tail !== null && tail.failed > 0) return make("failed", "tail_failed");
  if (tail !== null && tail.open > 0) return make("queued", "tail_open");
  return make("accepted");
}

export function createStreamDeliveryAdapter(ports: {
  ledger: Pick<ChannelTaskLedger, "streamRecord" | "streamTailState" | "publishStreamVersion" | "markStreamTerminal" | "findIntakeByRequest" | "listStreamRecords">;
  now?: () => number;
}): DeliveryAdapter {
  const now = ports.now ?? Date.now;
  const stateOf = (streamId: string): DeliveryReceipt | null => {
    const record = ports.ledger.streamRecord(streamId);
    return record === null ? null : streamDeliveryState(record, ports.ledger.streamTailState(streamId, "tail"), ports.ledger.streamTailState(streamId, "fallback"), now());
  };
  return {
    id: "task_card",
    present(progress) {
      const record = ports.ledger.streamRecord(progress.route.ref);
      if (record === null || record.terminalVersion !== null) return;
      ports.ledger.publishStreamVersion(record.streamId, progress.version ?? record.targetVersion + 1, digest(progress.text));
    },
    deliver(intent) {
      const record = ports.ledger.streamRecord(intent.route.ref);
      if (record === null || (intent.kind !== "outcome" && intent.kind !== "decision_request")) return null;
      const handle: DeliveryHandle = { adapter: "task_card", ref: record.streamId, key: record.streamId };
      // The terminal barrier is the idempotency: a second outcome for the same card changes nothing.
      if (record.terminalVersion !== null) return handle;
      const version = record.targetVersion + 1;
      ports.ledger.publishStreamVersion(record.streamId, version, digest("text" in intent.body ? intent.body.text : intent.body.cardRef));
      if (intent.kind === "outcome") ports.ledger.markStreamTerminal(record.streamId, version);
      return handle;
    },
    receipt(handle) { return stateOf(handle.key); },
    outcomeOf(taskId) {
      const intake = ports.ledger.findIntakeByRequest(taskId);
      if (intake === null) return null;
      const records = ports.ledger.listStreamRecords(intake.intakeId).filter(record => record.mode === "streaming");
      const last = records[records.length - 1];
      return last === undefined ? null : stateOf(last.streamId);
    },
  };
}
const digest = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 32);

/**
 * Delivery-port adapter over the task card: `stream_record` (versions, `fallback_state`) plus the `stream_tail` chunks, driven by
 * `StreamDeliveryPump`. The pump stays the only sender and still derives card versions from the run event log; the adapter's
 * `present` and `deliver` publish through the same ledger calls (`publishStreamVersion`, `markStreamTerminal`) and never send.
 *
 * Projection of the card's FINAL delivery (a card that is still progressing has no outcome yet and reports `queued`).
 * "Unknown" facts: `stream_record.send_uncertain` is set when a TERMINAL-version card send ended without a definite answer (a
 * timeout or transport error after dispatch, an unreadable 200, a 5xx: `ChannelSendError.outcomeUnknown`; the pump's own send
 * timeout) and cleared when a later send of that version is acknowledged; `unknown_sends` counts them and is never reset.
 * `stream_tail.resent_after_unknown` is raised when a chunk is handed back after a lost send (a crash left it `sending`, or its
 * send had no definite answer). The send is still repeated (a labelled duplicate beats a hole); these only record that it may exist.
 * | stream_record / tail                                                               | port state | note |
 * |---|---|---|
 * | `mode = legacy`                                                                    | (none)     | the card is not used; the channel outbox delivers |
 * | no terminal version yet, or `acked_version < terminal_version`                      | queued     | includes an in-flight update: card updates are versioned and idempotent, so a lost one is simply sent again |
 * | ... and `send_uncertain`                                                           | uncertain  | `card_send_unknown`: the terminal send may have reached the channel; it is sent again |
 * | terminal acked, `create_state != created`, no fallback                              | failed     | `settleStreamSend(failed)` bumps the ack without creating the card; the pump then sets `fallback_state=required` |
 * | ... and `send_uncertain`                                                           | uncertain  | `card_send_unknown`: the card may exist although the host gave up on it |
 * | `fallback_state = required`                                                         | queued     | the plain finalized message is still to be sent |
 * | ... and `send_uncertain`, or a fallback chunk still open with `resent_after_unknown`  | uncertain  | `card_send_unknown` / `tail_send_unknown` |
 * | terminal acked and `create_state = created`, tail open (pending or sending)         | queued     | accepted chunks are known; the rest follow |
 * | ... and an open chunk with `resent_after_unknown > 0`                               | uncertain  | `tail_send_unknown`: a chunk was left `sending` by a crash or sent with no answer; it is resent |
 * | terminal acked, tail has a failed chunk or fallback tail failed                     | failed     | `reason = tail_failed`; `uncertain` (`tail_send_unknown`) when a failed chunk carries `resent_after_unknown` |
 * | terminal acked and `create_state = created`, tail done or none                      | accepted   | `providerReceipt` = the card's provider receipt |
 * | `fallback_state = sent`                                                             | accepted   | the plain message was accepted |
 * | `fallback_state = failed`                                                           | failed     | permanent rejection or retries exhausted (`uncertain` if an unknown send preceded it) |
 * `resentAfterUnknown` on an accepted receipt is true when `unknown_sends > 0` or any tail chunk carries the marker: the channel
 * may hold a duplicate. A card update has no other "possibly done" state (the stream version makes a repeat harmless); only the
 * terminal version and the plain chunks are not idempotent, and those are exactly what is recorded. Nothing here can tell a
 * silently ended or pacing-ended schedule card (settled `created` with no send) from a sent one: the schedule adapter, whose record
 * says `silent`/`suppressed`/`merged`, is the authority for that and wins in `deliveryStatus`.
 */
import { createHash } from "node:crypto";
import type { ChannelTaskLedger, StreamRecordView, StreamTailState } from "../accounts/personal-tools/channel-ledger.ts";
import type { DeliveryAdapter, DeliveryHandle, DeliveryReceipt, DeliveryState } from "../accounts/personal-tools/delivery-port.ts";

type TailState = StreamTailState | null;

export function streamDeliveryState(record: StreamRecordView, tail: TailState, fallbackTail: TailState, now: number): DeliveryReceipt | null {
  if (record.mode === "legacy") return null;
  const resent = (record.unknownSends ?? 0) > 0 || (tail?.resent ?? 0) > 0 || (fallbackTail?.resent ?? 0) > 0;
  const base = { attempts: 0, resentAfterUnknown: resent, at: record.updatedAt ?? now } as const;
  const receipt = record.providerReceipt === null ? {} : { providerReceipt: record.providerReceipt };
  const make = (state: DeliveryState, reason?: string): DeliveryReceipt => ({ state, ...base, ...(state === "accepted" ? receipt : {}), ...(reason === undefined ? {} : { reason }) });
  const cardUnknown = record.sendUncertain === true;
  if (record.terminalVersion === null || record.ackedVersion < record.terminalVersion) return cardUnknown && record.terminalVersion !== null ? make("uncertain", "card_send_unknown") : make("queued");
  if (record.fallbackState === "required") {
    if (fallbackTail !== null && fallbackTail.failed > 0) return (fallbackTail.failedResent ?? 0) > 0 ? make("uncertain", "tail_send_unknown") : make("failed", "tail_failed");
    if (cardUnknown) return make("uncertain", "card_send_unknown");
    return (fallbackTail?.openResent ?? 0) > 0 ? make("uncertain", "tail_send_unknown") : make("queued", "fallback_pending");
  }
  if (record.fallbackState === "sent") return fallbackTail !== null && fallbackTail.failed > 0 ? ((fallbackTail.failedResent ?? 0) > 0 ? make("uncertain", "tail_send_unknown") : make("failed", "tail_failed")) : make("accepted");
  if (record.fallbackState === "failed") {
    if (fallbackTail !== null && fallbackTail.failed > 0) return (fallbackTail.failedResent ?? 0) > 0 ? make("uncertain", "tail_send_unknown") : make("failed", "tail_failed");
    return cardUnknown ? make("uncertain", "card_send_unknown") : make("failed", "fallback_failed");
  }
  if (record.createState !== "created") return cardUnknown ? make("uncertain", "card_send_unknown") : make("failed", "card_not_created");
  if (tail !== null && tail.failed > 0) return (tail.failedResent ?? 0) > 0 ? make("uncertain", "tail_send_unknown") : make("failed", "tail_failed");
  if (tail !== null && tail.open > 0) return (tail.openResent ?? 0) > 0 ? make("uncertain", "tail_send_unknown") : make("queued", "tail_open");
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

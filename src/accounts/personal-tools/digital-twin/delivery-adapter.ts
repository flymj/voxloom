/**
 * Delivery-port adapter over the digital twin's delivery store (`twin_drafts` and `twin_result_facts`). `TwinDelivery` stays the
 * only sender and the owner of the draft's revision, digest and attempt fences; this projects a draft onto the port.
 *
 * | twin draft status                    | port state | reason |
 * |---|---|---|
 * | pending                              | queued     | automatic reply waiting to be sent |
 * | awaiting_approval                    | queued     | `awaiting_approval`: a held result, the owner decides (a `needs_decision` instance) |
 * | sending                              | queued     | `sending`: an attempt owns it; recovery turns an unproven one into `unknown` |
 * | accepted, sent                       | accepted   | `providerReceipt` = the receipt message id |
 * | unknown                              | uncertain  | `delivery_unconfirmed`: never retried, never reported as success |
 * | failed                               | failed     | the receipt reason |
 * | rejected                             | suppressed | `rejected` by the owner |
 * | cancelled                            | suppressed | `cancelled` (authority changed, owner replied first, superseded) |
 * | expired                              | suppressed | `expired` unapproved |
 * | no draft, fact completed `observed_without_reply` | suppressed | `silent` (the twin's `NO_REPLY`) |
 * | no draft, fact failed                | failed     | the fact's reason |
 *
 * Writes: `recordSuppressed` with `silent` records the `observed_without_reply` result fact (idempotent). `deliver` is not offered:
 * a draft is created only by `TwinDelivery.accept`, which owns the authority capture the draft must carry.
 */
import type { DeliveryAdapter, DeliveryReceipt } from "../delivery-port.ts";
import type { RunOutcomeKind } from "../run-outcome-kind.ts";
import type { TwinDraft, TwinDraftStatus } from "./model.ts";
import type { TwinStore } from "./store.ts";

export function twinDraftState(draft: Pick<TwinDraft, "status" | "receipt" | "updatedAt">): DeliveryReceipt {
  const make = (state: DeliveryReceipt["state"], reason?: string, providerReceipt?: string): DeliveryReceipt => ({ state, attempts: draft.status === "pending" || draft.status === "awaiting_approval" ? 0 : 1, resentAfterUnknown: false, at: draft.updatedAt,
    ...(providerReceipt === undefined ? {} : { providerReceipt }), ...(reason === undefined ? {} : { reason }) });
  const status: TwinDraftStatus = draft.status;
  switch (status) {
    case "pending": return make("queued");
    case "awaiting_approval": return make("queued", "awaiting_approval");
    case "sending": return make("queued", "sending");
    case "accepted": case "sent": return make("accepted", undefined, draft.receipt?.messageId);
    case "unknown": return make("uncertain", draft.receipt?.reason ?? "delivery_unconfirmed");
    case "failed": return make("failed", draft.receipt?.reason ?? "send_failed");
    case "rejected": return make("suppressed", "rejected");
    case "cancelled": return make("suppressed", "cancelled");
    case "expired": return make("suppressed", "expired");
  }
}

/**
 * What the task view's `outcomeKind` takes from the twin store, so the view and the port agree: a draft awaiting the owner's
 * approval is a held result (`needs_decision`); a draft the host chose not to send (rejected, cancelled, expired) or a completed
 * `observed_without_reply` fact is `silent`; a draft whose send `failed` is `failed` and one that ended `unknown` is `uncertain` (never `notify`, never `silent`, as the adapter's
 * states say); anything else leaves the ordinary decision (a sent draft is a `notify`).
 */
export function twinOutcomeHint(store: Pick<TwinStore, "deliveryForTask" | "deliveryResultFacts">, taskId: string): { held: boolean; silent: boolean; failed: boolean; uncertain: boolean } {
  const none = { held: false, silent: false, failed: false, uncertain: false };
  const draft = store.deliveryForTask(taskId);
  if (draft !== null) return { ...none, held: draft.status === "awaiting_approval", silent: draft.status === "rejected" || draft.status === "cancelled" || draft.status === "expired",
    failed: draft.status === "failed", uncertain: draft.status === "unknown" };
  const fact = store.deliveryResultFacts(taskId).at(-1);
  return { ...none, silent: fact !== undefined && fact.status === "completed" && fact.reason === "observed_without_reply", failed: fact !== undefined && fact.status === "failed" };
}

/** Refines the ordinary decision with the twin hint: failed and uncertain are never reported as a notify or silent (decision 6). */
export function refineTwinOutcome(decided: RunOutcomeKind | null, hint: ReturnType<typeof twinOutcomeHint>): RunOutcomeKind | null {
  if (decided !== "notify") return decided;
  return hint.uncertain ? "uncertain" : hint.failed ? "failed" : hint.silent ? "silent" : decided;
}

export function createTwinDeliveryAdapter(ports: { store: Pick<TwinStore, "deliveryForTask" | "deliveryResultFacts" | "recordTwinResult">; now?: () => number }): DeliveryAdapter {
  const now = ports.now ?? Date.now;
  const read = (taskId: string): DeliveryReceipt | null => {
    const draft = ports.store.deliveryForTask(taskId);
    if (draft !== null) return twinDraftState(draft);
    const fact = ports.store.deliveryResultFacts(taskId).at(-1);
    if (fact === undefined) return null;
    if (fact.status === "completed" && fact.reason === "observed_without_reply") return { state: "suppressed", attempts: 0, resentAfterUnknown: false, at: fact.recordedAt, reason: "silent" };
    if (fact.status === "failed") return { state: "failed", attempts: 0, resentAfterUnknown: false, at: fact.recordedAt, reason: fact.reason ?? "failed" };
    return null;
  };
  return {
    id: "twin",
    deliver() { return null; },
    recordSuppressed(intent, reason) {
      if (reason !== "silent") return null;
      ports.store.recordTwinResult(intent.route.ref, "completed", "observed_without_reply", now());
      return { adapter: "twin", ref: intent.route.ref, key: intent.route.ref };
    },
    receipt(handle) { return read(handle.ref); },
    outcomeOf(taskId) { return read(taskId); },
  };
}

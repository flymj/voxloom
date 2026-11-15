/**
 * Delivery-port adapter for the Agent API / SDK. There is no send: the task view and its events page ARE the delivery, and the
 * host's own durable record (the run, its event log) is what a client reads. So the adapter projects the view's status, and
 * `collect` is the reply / approval entry (see `createAnswerCollector`).
 *
 * | task view                                                 | port state | note |
 * |---|---|---|
 * | queued, running                                           | (none)     | no outcome yet |
 * | outcomeKind `silent`                                      | suppressed | `silent` (only proactive work; an API-submitted task is never silent) |
 * | any final status or a waiting status (needs_decision)     | accepted   | the view serves it; `reason` = the status |
 *
 * No `uncertain` and no `failed` here, and that is deliberate: nothing is sent, so there is no send whose result can be lost. A run
 * whose effects are unknown says so in `outcomeKind: "uncertain"` (the outcome), which is a different fact from this one (whether the
 * outcome reached the reader). `result.text` is process memory and is lost on restart; the events page is the durable carrier.
 */
import type { RunOutcomeKind } from "../../accounts/personal-tools/run-outcome-kind.ts";
import type { DeliveryAdapter, DeliveryReceipt } from "../../accounts/personal-tools/delivery-port.ts";

export interface ApiViewFacts { status: string; outcomeKind?: RunOutcomeKind | undefined }

export function apiViewState(view: ApiViewFacts, at: number): DeliveryReceipt | null {
  if (view.status === "queued" || view.status === "running") return null;
  if (view.outcomeKind === "silent") return { state: "suppressed", attempts: 0, resentAfterUnknown: false, at, reason: "silent" };
  return { state: "accepted", attempts: 0, resentAfterUnknown: false, at, reason: view.status };
}

export function createAgentApiDeliveryAdapter(ports: { view(taskId: string): ApiViewFacts | null; now?: () => number }): DeliveryAdapter {
  const now = ports.now ?? Date.now;
  const read = (taskId: string): DeliveryReceipt | null => { const view = ports.view(taskId); return view === null ? null : apiViewState(view, now()); };
  return {
    id: "agent_api",
    deliver() { return null; },
    receipt(handle) { return read(handle.ref); },
    outcomeOf: read,
  };
}

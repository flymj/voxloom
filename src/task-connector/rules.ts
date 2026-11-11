import { operationMarkersIn } from "../plugins/task-connector-contract.ts";
import { actorAllowed, executionStateOf, type TaskConnectorInstanceConfig } from "./config.ts";
import { ACTIVE_TASK_STATES, SETTLED_TASK_STATES, type InboundActivityRecord, type InboundClassification, type TaskState } from "./store.ts";

/**
 * Deterministic rules for external follow-up input. No model is consulted.
 *
 * External text is untrusted. It can become material for the Agent, never an
 * approval or a lifecycle command, except for the four signals below, each of
 * which requires an allowed author (closing is the one exception: stopping
 * work is the safe direction, so anyone who can close the task stops the Run).
 */

export interface ClassifyInput {
  instance: Pick<TaskConnectorInstanceConfig, "statusMap" | "dispatchers" | "router" | "continueMarker" | "cancelOnExternalClose">;
  taskState: TaskState;
  activity: Pick<InboundActivityRecord, "kind" | "authorId" | "body" | "toRawStatus" | "activityId" | "rawRef">;
  /** The external account the router writes as, when known. */
  routerActorId: string | null;
  /** Whether an operation ID belongs to this host. */
  isOwnOperation(operationId: string): boolean;
  /** Whether an external reference (comment ID) was written by this host. */
  isOwnExternalRef(ref: string): boolean;
  /**
   * Raw statuses this host wrote on the task whose echo has not come back yet
   * (one entry per write). A status change is the host's own only while such a
   * write is outstanding, so a person's later change to the same status counts.
   */
  outstandingOwnStatusWrites: readonly string[];
}

export type ClassifyResult =
  | { decision: "handled"; classification: InboundClassification; note: string | null }
  /** Leave it unhandled and look again on a later pass (the Run it would follow is still active). */
  | { decision: "defer"; reason: string };

const handled = (classification: InboundClassification, note: string | null = null): ClassifyResult => ({ decision: "handled", classification, note });

export function classifyActivity(input: ClassifyInput): ClassifyResult {
  const { instance, activity, taskState } = input;

  // 1. This host's own echo. Markers and recorded references come first: they
  //    hold even when a person shares the router's external account.
  if (operationMarkersIn(activity.body).some(id => input.isOwnOperation(id))) return handled("self", "operation_marker");
  if (input.isOwnExternalRef(activity.activityId) || (activity.rawRef !== null && input.isOwnExternalRef(activity.rawRef))) return handled("self", "recorded_reference");
  if (instance.router.dedicatedAccount && input.routerActorId !== null && activity.authorId === input.routerActorId) return handled("self", "router_account");

  const active = ACTIVE_TASK_STATES.includes(taskState);
  const settled = SETTLED_TASK_STATES.includes(taskState);

  if (activity.kind === "status_change") {
    if (activity.toRawStatus === null) return handled("ignored", "status_change_without_target");
    // The echo of this host's own status write. The author is checked when the router's account is known.
    const authoredByRouter = input.routerActorId === null || activity.authorId === null || activity.authorId === input.routerActorId;
    if (authoredByRouter && input.outstandingOwnStatusWrites.includes(activity.toRawStatus)) return handled("self", "own_status_write");
    const to = executionStateOf(instance, activity.toRawStatus);
    if (to === "closed") {
      if (!active) return handled("ignored", "closed_while_not_active");
      return instance.cancelOnExternalClose ? handled("external_close") : handled("ignored", "cancel_on_close_disabled");
    }
    if (to === "claimable" && settled) {
      return actorAllowed(instance, activity.authorId) ? handled("reopen") : handled("ignored", "author_not_allowed");
    }
    return handled("ignored", "status_change_recorded");
  }

  if (activity.kind === "comment") {
    if (!actorAllowed(instance, activity.authorId)) return handled("ignored", "author_not_allowed");
    if (taskState === "waiting_input") return handled("answer");
    const marker = instance.continueMarker;
    if (marker !== null && activity.body.includes(marker)) {
      if (settled) return handled("continue");
      if (active) return { decision: "defer", reason: "run_active" };
      return handled("ignored", "task_not_taken");
    }
    return handled("ignored", "comment_recorded");
  }

  return handled("ignored", "activity_recorded");
}

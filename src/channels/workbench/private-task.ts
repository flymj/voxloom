/**
 * Worker-side handling of one private-task delivery for a signed-in user's workbench conversation: persist it in the tenant-local
 * store, then push it to the open conversation. This is the only writer of that store. It never touches the workspace
 * transcript, memory, peer announcements or shared chat rooms.
 */
import { PrivateTaskSendRejected, PrivateTaskSendRetry, type WorkbenchPrivateTaskSink } from "../../dispatch/private-task-delivery.ts";
import { WorkbenchHub } from "./model.ts";
import type { WorkbenchApprovalCard, WorkbenchApprovalState, WorkbenchPrivateStore, WorkbenchTaskState } from "./private-store.ts";

const STATES: readonly WorkbenchTaskState[] = ["queued", "running", "waiting_for_input", "waiting_for_approval", "account_needed"];
const FINAL: Record<string, Exclude<WorkbenchApprovalState, "pending">> = { approved: "approved", rejected: "rejected", expired: "expired" };
const STEP_MAX = 200;
const ITEM_MAX = 64;

const text = (value: unknown, max: number): string => (typeof value === "string" ? value.slice(0, max) : "");
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Keeps only the card fields the page renders, each bounded; the card text is host data and is rendered as text. */
export function sanitizeApprovalCard(input: Record<string, unknown>): WorkbenchApprovalCard | null {
  const requestId = text(input.requestId, 64), approvalId = text(input.approvalId, 128), approvalKind = text(input.approvalKind, 32);
  if (requestId === "" || approvalId === "" || approvalKind === "") return null;
  if (!Number.isSafeInteger(input.revision) || (input.revision as number) < 1 || !Number.isSafeInteger(input.expiresAt)) return null;
  const card: WorkbenchApprovalCard = { kind: "approval", requestId, approvalId, approvalKind, revision: input.revision as number, expiresAt: input.expiresAt as number, state: "pending" };
  const summary = record(input.summary);
  if (summary !== null) card.summary = { target: text(summary.target, 600), effect: text(summary.effect, 600) };
  if (Array.isArray(input.items)) {
    card.items = input.items.slice(0, ITEM_MAX).flatMap((raw) => {
      const item = record(raw);
      return item === null ? [] : [{ label: text(item.label, 200), action: text(item.action, 16), tier: item.tier === "confirm" ? "confirm" : "direct", before: text(item.before, 400), after: text(item.after, 400) }];
    });
  }
  return card;
}

export interface WorkbenchPrivateTasksOptions {
  store: WorkbenchPrivateStore;
  hub: WorkbenchHub;
  now?: () => number;
  /** True while the (connection, conversation) is this account's own enabled workbench conversation. */
  conversationAvailable(connectionId: string, conversationId: string): boolean;
  /** An output reached the conversation: an ordinary "waiting for a reply" mark no longer applies. */
  onOutput?(conversationId: string): void;
}

export class WorkbenchPrivateTasks implements WorkbenchPrivateTaskSink {
  readonly #o: WorkbenchPrivateTasksOptions;
  constructor(options: WorkbenchPrivateTasksOptions) { this.#o = options; }

  deliver(input: Parameters<WorkbenchPrivateTaskSink["deliver"]>[0]): void {
    const { connectionId, conversationId } = input;
    if (!this.#o.conversationAvailable(connectionId, conversationId)) throw new PrivateTaskSendRejected("conversation unavailable");
    try { this.#write(input); } catch (error) {
      if (error instanceof PrivateTaskSendRejected) throw error;
      throw new PrivateTaskSendRetry();
    }
  }

  #write(input: Parameters<WorkbenchPrivateTaskSink["deliver"]>[0]): void {
    const { connectionId, conversationId } = input;
    const store = this.#o.store;
    const now = (this.#o.now ?? Date.now)();
    const hub = this.#o.hub;
    let card: Record<string, unknown> | null = null;
    if (input.cardJson !== null) {
      try { card = record(JSON.parse(input.cardJson)); } catch { throw new PrivateTaskSendRejected("card invalid"); }
      if (card === null) throw new PrivateTaskSendRejected("card invalid");
    }
    if (card?.kind === "status") {
      const requestId = text(card.requestId, 64);
      const state = STATES.find((item) => item === card.state);
      if (requestId === "" || state === undefined) throw new PrivateTaskSendRejected("card invalid");
      const status = { requestId, state, since: Number.isSafeInteger(card.since) ? card.since as number : now, step: text(card.step, STEP_MAX) };
      store.putStatus(connectionId, conversationId, status, now);
      hub.publish({ type: "status", conversationId, phase: "task", ...status });
      return;
    }
    if (card?.kind === "approval") {
      const sanitized = sanitizeApprovalCard(card);
      if (sanitized === null) throw new PrivateTaskSendRejected("card invalid");
      hub.publish({ type: "approval", conversationId, card: store.putApproval(connectionId, conversationId, sanitized, input.text, now) });
      return;
    }
    if (card?.kind === "approval_outcome") {
      const next = FINAL[text(card.outcome, 16)];
      const approvalId = text(card.approvalId, 128);
      if (next === undefined || approvalId === "") throw new PrivateTaskSendRejected("card invalid");
      const settled = store.settleApproval(connectionId, conversationId, approvalId, next);
      if (settled !== null) hub.publish({ type: "approval", conversationId, card: settled });
      return;
    }
    if (card !== null) throw new PrivateTaskSendRejected("card invalid");

    // A plain message: result, question, failure or notice.
    if (store.addMessage({ connectionId, conversationId, itemKey: `delivery:${input.deliveryId}`, requestId: input.requestId, text: input.text, now })) {
      hub.publish({ type: "finalized", conversationId, providerMessageId: input.deliveryId, presentation: { kind: "text", format: "text", text: input.text } });
    }
    this.#o.onOutput?.(conversationId);
    // Result, failure and cancel end the task: the running state goes and any card still waiting can no longer be decided.
    if ((input.kind === "result" || input.kind === "failure") && input.requestId !== null) {
      store.clearStatus(connectionId, conversationId, input.requestId);
      hub.publish({ type: "status", conversationId, phase: "task", requestId: input.requestId, state: "done", since: 0, step: "" });
      for (const expired of store.expireApprovals(connectionId, conversationId, input.requestId)) hub.publish({ type: "approval", conversationId, card: expired });
    }
  }
}

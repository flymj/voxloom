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
const RECENT_MAX = 3;
const RECENT_CHARS = 160;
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
  /** True while the connection is this worker's own connected workbench connection (the only one a preview may belong to). */
  hasConnection?(connectionId: string): boolean;
  /** A room execution's final reply was stored; called on every delivery of it, so the receiver must be idempotent. */
  onRoomReply?(input: { connectionId: string; conversationId: string; messageId: string; text: string }): void;
}

interface Preview { connectionId: string; conversationId: string; content: string }
const SEALED_KEEP = 200;
const PREVIEW_KEEP = 20;
/** Message kinds that end whatever answer text is on screen: the stored message takes its place. */
const ENDS_PREVIEW = new Set<string>(["result", "failure", "question"]);

export class WorkbenchPrivateTasks implements WorkbenchPrivateTaskSink {
  readonly #o: WorkbenchPrivateTasksOptions;
  /** Live answer previews by stream id. In memory only: a preview is never stored, so a restart simply loses it. */
  readonly #previews = new Map<string, Preview>();
  /** Streams that ended; a late update of one is ignored instead of bringing its text back. */
  readonly #sealed = new Set<string>();
  constructor(options: WorkbenchPrivateTasksOptions) { this.#o = options; }

  // ---- the live answer ----
  handlesConnection(connectionId: string): boolean { return this.#o.hasConnection?.(connectionId) === true; }

  /** A stream of the answer opens in a conversation of this account. The text is transient and for the owner's open page only. */
  startPreview(input: { streamId: string; connectionId: string; conversationId: string; title: string; content: string }): void {
    if (!this.#o.conversationAvailable(input.connectionId, input.conversationId)) throw new PrivateTaskSendRejected("conversation unavailable");
    if (this.#sealed.has(input.streamId)) return;
    // One live answer per conversation: a new stream replaces whatever an older one left.
    for (const [id, preview] of this.#previews) if (preview.conversationId === input.conversationId && id !== input.streamId) this.#previews.delete(id);
    while (this.#previews.size >= PREVIEW_KEEP) this.#previews.delete(this.#previews.keys().next().value as string);
    this.#previews.set(input.streamId, { connectionId: input.connectionId, conversationId: input.conversationId, content: input.content });
    this.#o.hub.publish({ type: "start", conversationId: input.conversationId, streamId: input.streamId, content: input.content, title: input.title });
  }

  /** The answer text so far (a full replacement). A final update ends the stream without a message: the stored one follows. */
  updatePreview(input: { streamId: string; connectionId: string; content: string; final: boolean }): void {
    const preview = this.#previews.get(input.streamId);
    if (input.final) { this.#seal(input.streamId); return; }
    if (preview === undefined || preview.connectionId !== input.connectionId || preview.content === input.content) return;
    preview.content = input.content;
    this.#o.hub.publish({ type: "delta", conversationId: preview.conversationId, streamId: input.streamId, content: input.content, final: false, error: false });
  }

  /** The answer text now on screen for the conversation, for a reload while it streams. */
  previewOf(conversationId: string): { streamId: string; content: string } | null {
    for (const [streamId, preview] of this.#previews) if (preview.conversationId === conversationId && preview.content.trim() !== "") return { streamId, content: preview.content };
    return null;
  }

  #seal(streamId: string): void {
    this.#previews.delete(streamId);
    this.#sealed.add(streamId);
    while (this.#sealed.size > SEALED_KEEP) this.#sealed.delete(this.#sealed.values().next().value as string);
  }

  /** A stored message replaces the preview of its conversation. A final one also closes the stream for good. */
  #endPreviews(conversationId: string, final: boolean): void {
    for (const [streamId, preview] of [...this.#previews]) {
      if (preview.conversationId !== conversationId) continue;
      // A question leaves the stream open (the task goes on after the answer) with nothing on screen.
      if (final) this.#seal(streamId); else preview.content = "";
    }
  }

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
      // `recent` is optional (older hosts omit it): up to three earlier monologue thoughts, else dropped.
      const recent = Array.isArray(card.recent) ? card.recent.slice(0, RECENT_MAX).flatMap((item) => (typeof item === "string" && item.trim() !== "" ? [item.slice(0, RECENT_CHARS)] : [])) : [];
      const status = { requestId, state, since: Number.isSafeInteger(card.since) ? card.since as number : now, step: text(card.step, STEP_MAX), ...(recent.length > 0 ? { recent } : {}) };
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

    // A plain message: result, question, failure or notice. A stored answer, question or failure ends the live answer before it shows.
    if (input.kind !== null && ENDS_PREVIEW.has(input.kind)) this.#endPreviews(conversationId, input.kind !== "question");
    if (store.addMessage({ connectionId, conversationId, itemKey: `delivery:${input.deliveryId}`, requestId: input.requestId, text: input.text, now })) {
      hub.publish({ type: "finalized", conversationId, providerMessageId: input.deliveryId, presentation: { kind: "text", format: "text", text: input.text } });
    }
    this.#o.onOutput?.(conversationId);
    if (input.kind === "result" && input.messageId !== undefined && conversationId.startsWith("roomtask:")) {
      try { this.#o.onRoomReply?.({ connectionId, conversationId, messageId: input.messageId, text: input.text }); } catch { /* A relay that fails does not undo the stored reply. */ }
    }
    // Result, failure and cancel end the task: the running state goes; a card still waiting stays decidable until its approval's own expiry.
    if ((input.kind === "result" || input.kind === "failure") && input.requestId !== null) {
      store.clearStatus(connectionId, conversationId, input.requestId);
      hub.publish({ type: "status", conversationId, phase: "task", requestId: input.requestId, state: "done", since: 0, step: "" });
      for (const expired of store.expireApprovals(connectionId, conversationId, input.requestId, now)) hub.publish({ type: "approval", conversationId, card: expired });
    }
  }
}

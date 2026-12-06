import { createHash } from "node:crypto";
import type { LoggedEvent } from "../run-events/model.ts";
import type { TraceStep } from "../../../trace/run-trace.ts";
import type { TwinIdentity } from "./model.ts";
import type { TwinSendInput, TwinSendReceipt } from "./dws-port.ts";
import { projectTwinCard, projectTwinTrace, twinCardFinalContent } from "./card-projection.ts";
import { narrate, narrationFromRunEvents, narrationFromTrace, narrationRecap } from "../../../presentation/run-narration.ts";
import type { TwinCardStore } from "./card-store.ts";
import type { TwinCardDwsPort } from "./card-port.ts";

/** The admitted task fields a card is bound to; supplied by the host, never by a model. */
export interface TwinCardAccepted {
  taskId: string;
  twinId: string;
  conversationId: string;
  messageId: string;
}

export interface TwinCardDeps {
  cards: TwinCardStore;
  port: TwinCardDwsPort;
  identity: TwinIdentity;
  now?: () => number;
}

export interface TwinCardEvents {
  events: readonly LoggedEvent[];
}

/** One page of the host task trace; `nextAfter`/`hasMore` are the continuation cursor of `PersonalTraceStore.read`. */
export type TwinTracePage = (userId: string, taskId: string, after: number, limit: number) => { steps: readonly TraceStep[]; nextAfter?: number; hasMore?: boolean };

const TRACE_PAGE = 1_000;
const TRACE_MAX_STEPS = 5_000;

/** Reads the trace page by page up to a cap, so a long run keeps its card moving. A throwing page read throws. */
export function readTwinTrace(page: TwinTracePage, owner: string, taskId: string, maxSteps = TRACE_MAX_STEPS): TraceStep[] {
  const steps: TraceStep[] = [];
  let after = 0;
  while (steps.length < maxSteps) {
    const result = page(owner, taskId, after, Math.min(TRACE_PAGE, maxSteps - steps.length));
    steps.push(...result.steps);
    if (result.hasMore !== true || result.steps.length === 0 || result.nextAfter === undefined || result.nextAfter <= after) break;
    after = result.nextAfter;
  }
  return steps;
}

export interface TwinCardRefreshDeps extends TwinCardDeps {
  owner: string;
  taskTracePage?: TwinTracePage;
  taskEventsPage?: (userId: string, taskId: string, after: number, limit: number) => TwinCardEvents;
  /** Optional lookup so a task waiting for owner approval shows a clean "awaiting approval" line instead of spinning. */
  draftStatusForTask?: (taskId: string) => string | null;
  throttleMs?: number;
}

const digest = (content: string) => createHash("sha256").update(content, "utf8").digest("hex");
const clock = (deps: { now?: () => number }) => deps.now ?? Date.now;

/** Create the immediate card once per admitted task; an ambiguous creation is never retried. */
export async function ensureTwinCard(deps: TwinCardDeps, accepted: TwinCardAccepted): Promise<void> {
  const now = clock(deps);
  let card;
  try {
    card = deps.cards.begin({ taskId: accepted.taskId, owner: deps.identity.ownerAccountId, twinId: accepted.twinId, identity: deps.identity, conversationId: accepted.conversationId, triggerMessageId: accepted.messageId }, now());
  } catch { return; }
  if (card.state !== "creating" || JSON.stringify(card.identity)!==JSON.stringify(deps.identity)) return;
  const initial = projectTwinCard({ events: [], lastSeq: 0, finalText: null, failed: false });
  const receipt = await deps.port.createCard(deps.identity, {
    twinId: accepted.twinId, conversationId: accepted.conversationId, triggerMessageId: accepted.messageId,
    idempotencyKey: `card:${accepted.taskId}`, content: initial.content, flowStatus: initial.flowStatus,
  }, AbortSignal.timeout(30_000));
  try {
    if (receipt.status === "created") deps.cards.created(accepted.taskId, receipt.bizId, digest(initial.content), initial.lastSeq, now());
    else if (receipt.status === "unknown") deps.cards.unknown(accepted.taskId, receipt.reason, now());
    else deps.cards.fallback(accepted.taskId, receipt.reason, now());
  } catch { /* The ledger keeps its previous state; final delivery falls back to text. */ }
}

/** Push at most one progress update per throttle window; an unchanged projection is not sent. */
export async function refreshTwinCards(deps: TwinCardRefreshDeps): Promise<void> {
  const tracePage = deps.taskTracePage;
  const eventPage = deps.taskEventsPage;
  if (tracePage === undefined && eventPage === undefined) return;
  const now = clock(deps);
  const throttle = deps.throttleMs ?? 2_000;
  for (const card of deps.cards.active(deps.owner)) {
    if (card.state !== "active" || card.bizId === null || JSON.stringify(card.identity)!==JSON.stringify(deps.identity)) continue;
    if (now() - card.updatedAt < throttle) continue;
    const draftStatus = deps.draftStatusForTask?.(card.taskId) ?? null;
    if (draftStatus === "pending" || draftStatus === "sending" || draftStatus === "sent" || draftStatus === "accepted") continue;
    const awaitingApproval = draftStatus === "awaiting_approval";
    let snapshot;
    try {
      // The host trace carries tool names and short human titles; it is the primary progress source.
      const steps = tracePage === undefined ? [] : readTwinTrace(tracePage, deps.owner, card.taskId);
      if (steps.length > 0) snapshot = projectTwinTrace({ steps, lastSeq: 0, awaitingApproval });
      else if (eventPage !== undefined) snapshot = projectTwinCard({ events: eventPage(deps.owner, card.taskId, 0, 1_000).events, lastSeq: 0, finalText: null, failed: false, awaitingApproval });
      else continue;
    } catch { continue; }
    const contentDigest = digest(snapshot.content);
    // Skip any update whose rendered coarse content has not changed, so DingTalk never receives redundant streaming diffs.
    if (contentDigest === card.contentDigest) continue;
    try {
      const receipt = await deps.port.updateCard(deps.identity, { twinId: card.twinId, conversationId: card.conversationId, triggerMessageId: card.triggerMessageId, idempotencyKey: `card:${card.taskId}`, bizId: card.bizId, content: snapshot.content, flowStatus: snapshot.flowStatus }, AbortSignal.timeout(30_000));
      if (receipt.status === "updated") deps.cards.progress(card.taskId, contentDigest, snapshot.lastSeq, now());
    } catch { /* A final delivery retries the same card or falls back to text. */ }
  }
}

/** A failed or cancelled task collapses its card to the safe failure line. */
export async function failTwinCard(deps: TwinCardDeps, taskId: string, reason: string): Promise<boolean> {
  const card = deps.cards.forTask(taskId);
  if (!card || card.state !== "active" || card.bizId === null || JSON.stringify(card.identity)!==JSON.stringify(deps.identity)) return false;
  const snapshot = projectTwinCard({ events: [], lastSeq: card.lastEventSeq, finalText: null, failed: true });
  try {
    const receipt = await deps.port.updateCard(deps.identity, { twinId: card.twinId, conversationId: card.conversationId, triggerMessageId: card.triggerMessageId, idempotencyKey: `card:${card.taskId}`, bizId: card.bizId, content: snapshot.content, flowStatus: 5 }, AbortSignal.timeout(30_000));
    if (receipt.status !== "updated") return false;
    deps.cards.finish(taskId, "failed", reason, clock(deps)());
    return true;
  } catch { /* Preserve the active record for a bounded retry or text fallback. */ return false; }
}

/** A card must stop spinning as soon as the task can no longer finish. `cancelling` is already terminal for the card. */
export function twinCardFailureReason(result: { status: string; reason?: string | null; terminalStatus?: "completed" | "failed" | "cancelled" }, revoked = false): string | null {
  const status = result.status === "closing" ? result.terminalStatus : result.status;
  if (status === "failed") return result.reason ?? "failed";
  if (status === "cancelled" || status === "cancelling" || revoked) return result.reason ?? "cancelled";
  return null;
}

/** Settle cards left active by a terminal fact or suppressed draft whose task is no longer active. */
export async function settleTwinCards(deps: {
  cards: TwinCardStore;
  owner: string;
  identity?: TwinIdentity;
  activeTaskIds: ReadonlySet<string>;
  facts: (taskId: string) => readonly { status: string; reason: string | null }[];
  draftStatusForTask?: (taskId: string) => string | null;
  fail: (taskId: string, reason: string) => Promise<boolean>;
}): Promise<void> {
  for (const card of deps.cards.active(deps.owner)) {
    if (deps.identity && JSON.stringify(card.identity)!==JSON.stringify(deps.identity)) continue;
    if (card.state !== "active" || card.bizId === null || deps.activeTaskIds.has(card.taskId)) continue;
    const fact = deps.facts(card.taskId).at(-1);
    if (fact && (fact.status === "failed" || fact.status === "cancelled")) {
      await deps.fail(card.taskId, fact.reason ?? fact.status);
      continue;
    }
    const draftStatus = deps.draftStatusForTask?.(card.taskId) ?? null;
    if (draftStatus === "rejected" || draftStatus === "cancelled" || draftStatus === "expired") {
      await deps.fail(card.taskId, draftStatus);
    }
  }
}

/** Final delivery replaces the trace with the answer on the same card; text is the fallback. */
export function cardAwareSender(deps: {
  cards: TwinCardStore;
  port: TwinCardDwsPort;
  text: { send(identity: TwinIdentity, input: TwinSendInput, signal: AbortSignal): Promise<TwinSendReceipt> };
  draftFor(idempotencyKey: string): { taskId: string } | null;
  now?: () => number;
  /** Best-effort sources for the card-only recap line; either may throw and the answer is still delivered. */
  taskTracePage?: TwinTracePage;
  taskEventsPage?: (userId: string, taskId: string, after: number, limit: number) => TwinCardEvents;
  retry?: { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void> };
}): { send(identity: TwinIdentity, input: TwinSendInput, signal: AbortSignal): Promise<TwinSendReceipt> } {
  const now = clock(deps);
  const attempts = Math.max(1, Math.min(3, deps.retry?.attempts ?? 3));
  const delay = deps.retry?.delayMs ?? 400;
  const sleep = deps.retry?.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const transient = (reason: string) => reason === "twin_card_unavailable" || reason === "CONFLICT" || reason === "twin_dws_busy" || reason === "UNAVAILABLE";
  /** The recap is card-only text: it is computed here and never reaches a draft, result, receipt or audit record. */
  const recapFor = (card: { owner: string; taskId: string; createdAt: number }): string => {
    try {
      const elapsedMs = now() - card.createdAt;
      if (deps.taskTracePage !== undefined) {
        const steps = readTwinTrace(deps.taskTracePage, card.owner, card.taskId);
        if (steps.length > 0) return narrationRecap(narrate(narrationFromTrace(steps)), elapsedMs);
      }
      if (deps.taskEventsPage !== undefined) return narrationRecap(narrate(narrationFromRunEvents(deps.taskEventsPage(card.owner, card.taskId, 0, 1_000).events)), elapsedMs);
    } catch { /* No recap; the answer must still go out. */ }
    return "";
  };
  return { send: async (identity, input, signal) => {
    const draft = deps.draftFor(input.idempotencyKey);
    if (draft !== null) {
      const card = deps.cards.forTask(draft.taskId);
      if (card?.state === "active" && card.bizId !== null && JSON.stringify(card.identity)===JSON.stringify(identity) && card.conversationId===input.conversationId) {
        let reason = "card_update_unconfirmed";
        const content = twinCardFinalContent(input.text, recapFor(card));
        for (let attempt = 1; attempt <= attempts; attempt++) {
          try {
            const updated = await deps.port.updateCard(identity, { twinId: card.twinId, conversationId: input.conversationId, triggerMessageId: input.replyToMessageId, idempotencyKey: input.idempotencyKey, bizId: card.bizId, content, flowStatus: 3 }, signal);
            if (updated.status === "updated") {
              deps.cards.finish(card.taskId, "final", null, now());
              // Host-owned card delivery has no text-send permit; mark it explicitly so the ledger accepts it.
              return { status: "sent" as const, via: "card" as const };
            }
            reason = updated.reason;
            // An unconfirmed update already may have applied; retrying could double-apply.
            if (updated.status === "unknown") break;
          } catch { reason = "card_update_unconfirmed"; break; }
          if (attempt < attempts && transient(reason)) await sleep(delay * attempt);
          else break;
        }
        deps.cards.fallback(card.taskId, reason, now());
        // Stop the original card's activity even when the answer must go out as text.
        try {
          await deps.port.updateCard(identity, { twinId: card.twinId, conversationId: card.conversationId, triggerMessageId: card.triggerMessageId, idempotencyKey: `card:${card.taskId}`, bizId: card.bizId, content: "本次回复已通过文字消息发送。", flowStatus: 3 }, signal);
        } catch { /* The text reply below is still the fallback. */ }
      }
    }
    return deps.text.send(identity, input, signal);
  } };
}

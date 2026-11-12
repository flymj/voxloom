import type { WorkbenchLiveState, WorkbenchPushEvent, WorkbenchStoredMessage } from "../../model.ts";
import type { WorkbenchApprovalCard } from "../../private-store.ts";
import type { ConversationState } from "./store.ts";

/** What the host streams while it has no answer text yet. */
export const PLACEHOLDER_ANSWER = "正在整理答案…";
const THINKING = "正在思考";

export function hasVisibleAnswer(content: string | null | undefined): boolean {
  const text = String(content ?? "").trim();
  return text !== "" && text !== PLACEHOLDER_ANSWER;
}

/** The Agent a conversation belongs to: the author of the replies that arrive as events. */
export interface EventActor {
  agentId: string;
  displayName: string;
}

/** Client-only conversation rows: a failed send, with the text a retry puts back. */
export type ConversationMessage = WorkbenchStoredMessage & { retryText?: string };

export function isNotice(message: WorkbenchStoredMessage): boolean {
  return message.messageType === "notice";
}

export function pushMessage(conversation: ConversationState, message: Omit<WorkbenchStoredMessage, "messageId" | "occurredAt"> & { messageId?: string; occurredAt?: number }, now: number): ConversationState {
  const localSeq = conversation.localSeq + (message.messageId ? 0 : 1);
  const full: WorkbenchStoredMessage = {
    ...message,
    messageId: message.messageId || `local:${localSeq}`,
    occurredAt: Number.isFinite(message.occurredAt) && (message.occurredAt ?? 0) > 0 ? message.occurredAt! : now,
  };
  return { ...conversation, localSeq, messages: [...conversation.messages, full] };
}

function assistantText(actor: EventActor | null, text: string) {
  return { direction: "assistant" as const, text, messageType: "text", actorId: actor?.agentId ?? "", actorDisplayName: actor?.displayName ?? "" };
}

function upsertApproval(conversation: ConversationState, card: WorkbenchApprovalCard, actor: EventActor | null, now: number): ConversationState {
  const index = conversation.messages.findIndex((item) => item.card?.approvalId === card.approvalId);
  let next: ConversationState;
  if (index >= 0) {
    const held = conversation.messages[index]!;
    if (held.card !== undefined && card.revision < held.card.revision) return conversation;
    const messages = conversation.messages.slice();
    messages[index] = { ...held, card };
    next = { ...conversation, messages };
  } else {
    next = pushMessage(conversation, {
      messageId: `private:approval:${card.approvalId}`,
      direction: "assistant",
      text: "任务需要你确认一项操作，请在下方卡片中处理",
      messageType: "approval_card",
      card,
      actorId: actor?.agentId ?? "",
      actorDisplayName: actor?.displayName ?? "",
    }, now);
  }
  if (card.state === "pending" || !(card.approvalId in next.approving)) return next;
  const { [card.approvalId]: _settled, ...approving } = next.approving;
  return { ...next, approving };
}

function sameJson(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function sameMessage(a: WorkbenchStoredMessage, b: WorkbenchStoredMessage): boolean {
  return a.messageId === b.messageId && a.direction === b.direction && a.actorId === b.actorId && a.actorDisplayName === b.actorDisplayName
    && a.text === b.text && a.messageType === b.messageType && a.occurredAt === b.occurredAt && sameJson(a.card, b.card);
}

/**
 * The stored history, keeping the objects of rows that did not change and the client's own notices after them. A notice the host
 * stores (a room's chain notice) arrives in every snapshot, so only held notices the snapshot does not carry are the client's own.
 */
function mergeMessages(held: readonly WorkbenchStoredMessage[], incoming: readonly WorkbenchStoredMessage[]): WorkbenchStoredMessage[] {
  const incomingIds = new Set(incoming.map((message) => message.messageId));
  const heldById = new Map(held.filter((message) => !isNotice(message) || incomingIds.has(message.messageId)).map((message) => [message.messageId, message]));
  const merged = [...incoming.map((message) => {
    const before = heldById.get(message.messageId);
    return before !== undefined && sameMessage(before, message) ? before : message;
  }), ...held.filter((message) => isNotice(message) && !incomingIds.has(message.messageId))];
  return merged.length === held.length && merged.every((message, index) => message === held[index]) ? held as WorkbenchStoredMessage[] : merged;
}

function sameStream(a: ConversationState["stream"], b: ConversationState["stream"]): boolean {
  return a === b || (a !== null && b !== null && a.streamId === b.streamId && a.content === b.content);
}

/** What the host reports a conversation is doing; the answer streamed so far, when there is one, is picked up as the stream. */
function applyLive(conversation: ConversationState, live: Partial<WorkbenchLiveState> | undefined): ConversationState {
  const task = live?.task ?? null;
  const busy = live?.busy ? { label: live.busy.label || THINKING, since: live.busy.since } : null;
  const stream = live?.stream?.content ? { streamId: live.stream.streamId, content: live.stream.content } : conversation.stream;
  const sameTask = sameJson(conversation.task, task);
  const sameBusy = sameJson(conversation.busy, busy);
  if (sameTask && sameBusy && sameStream(conversation.stream, stream)) return conversation;
  return { ...conversation, task: sameTask ? conversation.task : task, busy: sameBusy ? conversation.busy : busy, stream: sameStream(conversation.stream, stream) ? conversation.stream : stream };
}

/** A full history plus the live state the host reports with it (`/messages` and the stream's first event). */
export function applySnapshot(conversation: ConversationState, messages: readonly WorkbenchStoredMessage[] | undefined, live?: Partial<WorkbenchLiveState>): ConversationState {
  const merged = mergeMessages(conversation.messages, Array.isArray(messages) ? messages : []);
  const last = merged.filter((message) => !isNotice(message)).at(-1);
  let next: ConversationState = merged === conversation.messages ? conversation : { ...conversation, messages: merged };
  if ((!last || last.direction === "assistant") && next.stream !== null) next = { ...next, stream: null };
  next = applyLive(next, live);
  return Object.keys(next.approving).length === 0 ? next : { ...next, approving: {} };
}

/** One push event of the conversation's stream applied to its state; unknown events change nothing. */
export function foldEvent(conversation: ConversationState, event: WorkbenchPushEvent, actor: EventActor | null = null, now: number = Date.now()): ConversationState {
  switch (event.type) {
    case "snapshot":
      return applySnapshot(conversation, event.messages, event);
    case "approval":
      return event.card ? upsertApproval(conversation, event.card, actor, now) : conversation;
    case "status": {
      if (event.phase === "task") {
        if (event.state === "done") {
          if (conversation.task && conversation.task.requestId !== event.requestId) return conversation;
          return { ...conversation, task: null, stream: null };
        }
        return {
          ...conversation,
          task: { requestId: event.requestId, state: event.state, since: event.since, step: event.step || "", recent: Array.isArray(event.recent) ? event.recent : [] },
        };
      }
      if (hasVisibleAnswer(conversation.stream?.content)) return conversation;
      return { ...conversation, busy: { label: event.label || THINKING, since: conversation.busy?.since ?? now } };
    }
    case "start":
    case "delta": {
      const content = event.content || "";
      let next: ConversationState = { ...conversation, stream: { streamId: event.streamId, content } };
      if (hasVisibleAnswer(content)) next = { ...next, busy: null };
      if (event.type === "delta" && event.final) {
        if (hasVisibleAnswer(content)) next = pushMessage(next, assistantText(actor, content), now);
        next = { ...next, stream: null, busy: null };
      }
      return next;
    }
    case "inbound":
      if (conversation.messages.some((message) => message.messageId === event.inboxId)) return conversation;
      return pushMessage(conversation, {
        messageId: event.inboxId,
        direction: "inbound",
        text: event.text || "",
        messageType: "text",
        actorId: event.senderId || "",
        actorDisplayName: event.senderDisplayName || "",
      }, now);
    case "message":
    case "finalized": {
      const text = event.type === "finalized"
        ? ("text" in event.presentation ? event.presentation.text : event.presentation.body) || ""
        : event.content || "";
      const next = text ? pushMessage(conversation, assistantText(actor, text), now) : conversation;
      return { ...next, stream: null, busy: null };
    }
    default:
      // An event kind this client does not know (a server older or newer than the bundle) changes nothing.
      return conversation;
  }
}

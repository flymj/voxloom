import { t } from "@/lib/i18n";
import { foldEvent, isNotice, pushMessage, type ConversationMessage, type EventActor } from "./events.ts";
import type { ConversationState } from "./store.ts";

/** The sender the server shows for what this browser sends. */
const LOCAL_SENDER = { id: "local-operator", name: "我" } as const;

function sendingLabel(): string {
  return t("wb.composer.sending");
}

function withoutSendingLabel(conversation: ConversationState): ConversationState {
  return conversation.busy?.label === sendingLabel() ? { ...conversation, busy: null } : conversation;
}

/** A send is on its way: the conversation reads as busy with "sending" until the host says something else. */
export function sendStarted(conversation: ConversationState, now: number): ConversationState {
  return { ...conversation, submitting: true, busy: { label: sendingLabel(), since: now } };
}

/** The host accepted the message; the event stream's own `inbound` for the same inbox id changes nothing after this. */
export function sendAccepted(conversation: ConversationState, inboxId: string, text: string, now: number): ConversationState {
  const folded = foldEvent(conversation, {
    type: "inbound", conversationId: "", inboxId, text, senderId: LOCAL_SENDER.id, senderDisplayName: LOCAL_SENDER.name,
  }, null, now);
  return { ...folded, submitting: false };
}

/** The message did not go out: a notice row keeps its text for a retry. */
export function sendFailed(conversation: ConversationState, text: string, reason: string, actor: EventActor | null, now: number): ConversationState {
  const notice: Omit<ConversationMessage, "messageId" | "occurredAt"> = {
    direction: "assistant",
    text: `${reason || t("wb.conv.sendFailed")}${t("wb.conv.notSent")}`,
    retryText: text,
    messageType: "notice",
    actorId: actor?.agentId ?? "",
    actorDisplayName: actor?.displayName ?? "",
  };
  return pushMessage({ ...withoutSendingLabel(conversation), submitting: false }, notice, now);
}

/** The text a notice row holds, and the conversation without that row. */
export function takeNotice(conversation: ConversationState, messageId: string): { conversation: ConversationState; text: string } | null {
  const held = (conversation.messages as readonly ConversationMessage[]).find((message) => isNotice(message) && message.messageId === messageId);
  if (held === undefined) return null;
  return { conversation: { ...conversation, messages: conversation.messages.filter((message) => message !== held) }, text: held.retryText ?? "" };
}

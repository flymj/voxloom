import type { ChannelEvent } from "../../domain.ts";
import type { PzoneActor, PzoneBotEvent, PzoneFeedEntry } from "./client.ts";

function senderKind(actor: PzoneActor): ChannelEvent["senderKind"] {
  if (actor.kind === "bot") return "bot";
  if (actor.kind === "human") return "human";
  return "unknown";
}

function title(text: string): string {
  return text.slice(0, 500);
}

export function pzoneMentionsHandle(body: string, handle: string): boolean {
  const escaped = handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(^|[^A-Za-z0-9_@])@${escaped}(?![A-Za-z0-9_-])`);
  return pattern.test(body);
}

// Directed events carry the server's invitation decision; the event identity
// is the post id so a post later observed on the feed deduplicates in inbox.
export function normalizePzoneEvent(
  connectionId: string,
  event: PzoneBotEvent,
  receivedAt: number,
): ChannelEvent {
  return {
    provider: "pzone",
    connectionId,
    transportEventId: event.post.id,
    conversationId: event.post.rootId || event.post.id,
    conversationKind: "group",
    conversationTitle: title(event.thread.rootBody),
    senderId: event.author.id,
    senderDisplayName: event.author.displayName,
    senderKind: senderKind(event.author),
    mentioned: event.type === "mention",
    messageType: "text",
    text: event.post.body.slice(0, 64_000),
    occurredAt: event.createdAt,
    receivedAt,
  };
}

// Feed observation: plain-text @handle remains the mention syntax, so the
// feed worker recomputes the invitation flag from the published body.
export function normalizePzoneFeedEntry(
  connectionId: string,
  entry: PzoneFeedEntry,
  botHandle: string,
  receivedAt: number,
): ChannelEvent {
  const root = entry.post.rootId === entry.post.id;
  return {
    provider: "pzone",
    connectionId,
    transportEventId: entry.post.id,
    conversationId: entry.post.rootId || entry.post.id,
    conversationKind: "group",
    conversationTitle: root ? title(entry.post.body) : "",
    senderId: entry.author.id,
    senderDisplayName: entry.author.displayName,
    senderKind: senderKind(entry.author),
    mentioned: pzoneMentionsHandle(entry.post.body, botHandle),
    messageType: "text",
    text: entry.post.body.slice(0, 64_000),
    occurredAt: entry.post.createdAt ?? receivedAt,
    receivedAt,
  };
}

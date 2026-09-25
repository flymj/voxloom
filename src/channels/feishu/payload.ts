import {
  channelEventSchema,
  inboundAttachmentMarkers,
  type ChannelEvent,
  type FeedbackEvent,
} from "../../domain.ts";

// Normalizes an im.message.receive_v1 long-connection event (the flattened
// shape the SDK EventDispatcher hands to handlers: event_id and sender /
// message at the top level) into the provider-neutral ChannelEvent.

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requiredString(
  value: unknown,
  label: string,
  maximum = 512,
): string {
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  const normalized = value.trim();
  if (normalized === "") throw new Error(`${label} is required`);
  if ([...normalized].length > maximum) throw new Error(`${label} is too long`);
  return normalized;
}

function optionalString(value: unknown, maximum = 500): string {
  if (typeof value !== "string") return "";
  return [...value.trim()].slice(0, maximum).join("");
}

function nonnegativeTimestamp(value: unknown, fallback: number): number {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric >= 0 ? numeric : fallback;
}

function parseContent(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") throw new Error("message content must be a string");
  let decoded: unknown;
  try {
    decoded = JSON.parse(value) as unknown;
  } catch {
    throw new Error("Feishu message content is not valid JSON");
  }
  return object(decoded, "Feishu message content");
}

function mentionKeys(message: Record<string, unknown>): string[] {
  if (!Array.isArray(message.mentions)) return [];
  return message.mentions.flatMap((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return [];
    const key = (item as Record<string, unknown>).key;
    return typeof key === "string" && key.trim() !== "" ? [key] : [];
  });
}

// Mention placeholders like "@_user_1" arrive inline in the text; strip them
// (the mention flag itself is what routing consumes), the same way Vela's
// Feishu gateway does.
function stripMentions(text: string, keys: string[]): string {
  let cleaned = text;
  for (const key of keys) cleaned = cleaned.split(key).join("");
  return cleaned.replace(/[ \t]{2,}/g, " ").trim();
}

function postText(content: Record<string, unknown>): string {
  const lines = Array.isArray(content.content) ? content.content : [];
  return lines
    .map((line) => {
      if (!Array.isArray(line)) return "";
      return line
        .flatMap((run) => {
          if (typeof run !== "object" || run === null || Array.isArray(run)) return [];
          const record = run as Record<string, unknown>;
          // Text-bearing runs only; at/image/media runs carry no prose.
          if (record.tag !== "text" && record.tag !== "a") return [];
          return typeof record.text === "string" ? [record.text] : [];
        })
        .join("");
    })
    .filter((line) => line.trim() !== "")
    .join("\n");
}

function normalizedMessage(
  message: Record<string, unknown>,
  keys: string[],
): {
  messageType: ChannelEvent["messageType"];
  text: string;
  attachments: ChannelEvent["attachments"];
} {
  const messageType = requiredString(message.message_type, "message_type", 100);
  if (messageType === "text") {
    const content = parseContent(message.content);
    return {
      messageType: "text",
      text: optionalString(
        stripMentions(optionalString(content.text, 64_000), keys),
        64_000,
      ),
      attachments: [],
    };
  }
  if (messageType === "post") {
    const content = parseContent(message.content);
    return {
      messageType: "rich_text",
      text: optionalString(stripMentions(postText(content), keys), 64_000),
      attachments: [],
    };
  }
  if (messageType === "file") {
    const content = parseContent(message.content);
    const fileKey = optionalString(content.file_key, 2048);
    if (fileKey === "") return { messageType: "unsupported", text: "", attachments: [] };
    return {
      messageType: "file",
      text: "",
      attachments: [{
        kind: "file",
        downloadCode: fileKey,
        filename: optionalString(content.file_name, 200),
      }],
    };
  }
  return { messageType: "unsupported", text: "", attachments: [] };
}

export function normalizeFeishuEvent(
  connectionId: string,
  data: unknown,
  receivedAt: number,
): ChannelEvent {
  requiredString(connectionId, "connectionId");
  if (!Number.isSafeInteger(receivedAt) || receivedAt < 0) {
    throw new Error("receivedAt must be a nonnegative integer");
  }
  const payload = object(data, "Feishu event");
  const message = object(payload.message, "Feishu event message");
  const sender = object(payload.sender, "Feishu event sender");
  const senderId = object(sender.sender_id, "Feishu event sender id");
  const chatType = requiredString(message.chat_type, "chat_type", 20);
  const keys = mentionKeys(message);
  const normalized = normalizedMessage(message, keys);
  const markers = inboundAttachmentMarkers(normalized.attachments ?? []);
  const text = markers === ""
    ? normalized.text
    : normalized.text === ""
      ? markers
      : `${normalized.text}\n${markers}`;
  return channelEventSchema.parse({
    provider: "feishu",
    connectionId,
    // message_id is stable across event retransmissions and is the handle
    // reactions attach to, so it doubles as the transport event identity.
    transportEventId: requiredString(message.message_id, "message_id"),
    conversationId: requiredString(message.chat_id, "chat_id"),
    conversationKind:
      chatType === "group" ? "group" : chatType === "p2p" ? "direct" : "unknown",
    // The receive event carries neither a chat title nor the sender's
    // display name; discovery keeps any name learned elsewhere.
    conversationTitle: "",
    senderId: requiredString(senderId.open_id, "sender open_id"),
    senderDisplayName: "",
    mentioned: keys.length > 0,
    messageType: normalized.messageType,
    text,
    attachments: normalized.attachments,
    occurredAt: nonnegativeTimestamp(message.create_time, receivedAt),
    receivedAt,
  });
}

export function normalizeFeishuFeedback(
  connectionId: string,
  data: unknown,
  occurredAt: number,
): FeedbackEvent {
  requiredString(connectionId, "connectionId");
  if (!Number.isSafeInteger(occurredAt) || occurredAt < 0) {
    throw new Error("feedback time must be a nonnegative integer");
  }
  const payload = object(data, "Feishu card action");
  const action = object(payload.action, "Feishu card action payload");
  const operator = object(payload.operator, "Feishu card action operator");
  const rawValue = typeof action.value === "string"
    ? parseContent(action.value)
    : object(action.value, "Feishu card action value");
  if (rawValue.action !== "voxloom_feedback") {
    throw new Error("Feishu card action is not VoxLoom feedback");
  }
  const sentiment = requiredString(rawValue.sentiment, "feedback sentiment", 20);
  if (sentiment !== "positive" && sentiment !== "negative") {
    throw new Error("Feishu feedback sentiment is invalid");
  }
  const responseId = requiredString(rawValue.response_id, "feedback response id");
  const actorId = requiredString(operator.open_id, "feedback actor open_id");
  const context = typeof payload.context === "object" &&
      payload.context !== null &&
      !Array.isArray(payload.context)
    ? payload.context as Record<string, unknown>
    : {};
  const providerEventId = optionalString(payload.event_id, 512) ||
    [
      optionalString(context.open_message_id, 512) || responseId,
      actorId,
      sentiment,
    ].join(":");
  const comment = optionalString(rawValue.comment ?? rawValue.reason, 2_000);
  return {
    provider: "feishu",
    connectionId,
    providerEventId,
    responseId,
    actorId,
    sentiment,
    ...(comment === "" ? {} : { comment }),
    occurredAt,
  };
}

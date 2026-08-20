import { channelEventSchema, type ChannelEvent } from "../../domain.ts";

const TRUSTED_REPLY_HOSTS = new Set(["api.dingtalk.com", "oapi.dingtalk.com"]);

export interface ReplyCapability {
  url: string;
  expiresAt: number;
  robotCode: string;
}

export interface NormalizedDingTalkCallback {
  event: ChannelEvent;
  replyCapability: ReplyCapability | null;
}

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

function normalizedMessage(payload: Record<string, unknown>): {
  messageType: ChannelEvent["messageType"];
  text: string;
} {
  const msgtype = requiredString(payload.msgtype, "msgtype", 100);
  if (msgtype === "text") {
    const text = object(payload.text, "text");
    return {
      messageType: "text",
      text: optionalString(text.content, 64_000),
    };
  }
  if (msgtype === "richText") {
    const content = object(payload.content, "content");
    const items = Array.isArray(content.richText) ? content.richText : [];
    const text = items
      .flatMap((item) => {
        if (typeof item !== "object" || item === null || Array.isArray(item)) return [];
        const value = (item as Record<string, unknown>).text;
        return typeof value === "string" && value.trim() !== "" ? [value.trim()] : [];
      })
      .join("\n");
    return { messageType: "rich_text", text: optionalString(text, 64_000) };
  }
  return { messageType: "unsupported", text: "" };
}

function parseReplyCapability(payload: Record<string, unknown>): ReplyCapability | null {
  if (payload.sessionWebhook === undefined || payload.sessionWebhook === null) return null;
  if (typeof payload.sessionWebhook !== "string" || payload.sessionWebhook.trim() === "") {
    throw new Error("untrusted DingTalk sessionWebhook");
  }
  let url: URL;
  try {
    url = new URL(payload.sessionWebhook);
  } catch {
    throw new Error("untrusted DingTalk sessionWebhook");
  }
  if (url.protocol !== "https:" || !TRUSTED_REPLY_HOSTS.has(url.hostname)) {
    throw new Error("untrusted DingTalk sessionWebhook");
  }

  const expiresAt = Number(payload.sessionWebhookExpiredTime);
  const robotCode = optionalString(payload.robotCode, 512);
  if (!Number.isSafeInteger(expiresAt) || expiresAt < 0 || robotCode === "") return null;
  return { url: url.toString(), expiresAt, robotCode };
}

export function normalizeDingTalkCallback(
  connectionId: string,
  data: string,
  receivedAt: number,
): NormalizedDingTalkCallback {
  requiredString(connectionId, "connectionId");
  if (!Number.isSafeInteger(receivedAt) || receivedAt < 0) {
    throw new Error("receivedAt must be a nonnegative integer");
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(data) as unknown;
  } catch {
    throw new Error("DingTalk callback is not valid JSON");
  }
  const payload = object(decoded, "DingTalk callback");
  const message = normalizedMessage(payload);
  const conversationType = requiredString(
    payload.conversationType,
    "conversationType",
    20,
  );
  const event = channelEventSchema.parse({
    provider: "dingtalk",
    connectionId,
    transportEventId: requiredString(payload.msgId, "msgId"),
    conversationId: requiredString(payload.conversationId, "conversationId"),
    conversationKind:
      conversationType === "2"
        ? "group"
        : conversationType === "1"
          ? "direct"
          : "unknown",
    conversationTitle: optionalString(payload.conversationTitle),
    // senderStaffId is the organization userId accepted by proactive robot
    // and IM_ROBOT card delivery APIs. senderId can be an encrypted open ID
    // that those APIs reject, so it is only the fallback.
    senderId: requiredString(payload.senderStaffId ?? payload.senderId, "senderId"),
    senderDisplayName: optionalString(payload.senderNick),
    mentioned: payload.isInAtList === true,
    messageType: message.messageType,
    text: message.text,
    occurredAt: nonnegativeTimestamp(payload.createAt, receivedAt),
    receivedAt,
  });
  return { event, replyCapability: parseReplyCapability(payload) };
}

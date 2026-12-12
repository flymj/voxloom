import {
  channelEventSchema,
  inboundAttachmentMarkers,
  type ChannelAttachment,
  type ChannelEvent,
  type FeedbackEvent,
} from "../../domain.ts";

const TRUSTED_REPLY_HOSTS = new Set(["api.dingtalk.com", "oapi.dingtalk.com"]);

export interface ReplyCapability {
  url: string;
  expiresAt: number;
  robotCode: string;
}

export interface NormalizedDingTalkCallback {
  event: ChannelEvent;
  replyCapability: ReplyCapability | null;
  mediaDiagnostic?: DingTalkMediaDiagnostic;
}

interface ImageCandidateDiagnostic {
  selectedField: "pictureDownloadCode" | "downloadCode";
  itemType: "picture" | "text" | "unknown";
  bothFieldsPresent: boolean;
  fieldsEqual: boolean;
  rawCodeLength: number;
  normalizedCodeLength: number;
  codeUnchanged: boolean;
}

/** Safe metadata only: never retain callback identities or download credentials. */
export interface DingTalkMediaDiagnostic {
  sourceKind: "picture" | "richText";
  callbackRobotCodePresent: boolean;
  callbackRobotCodeEqualsConfigured: boolean;
  callbackRobotCodeEqualsClient: boolean;
  images: readonly ImageCandidateDiagnostic[];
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

/** Strip disallowed C0/C1 control characters (e.g. BEL \u0007 from DingTalk mentions/paste) while keeping tabs and newlines. */
function sanitizeInboundMessageText(value: unknown, maximum = 64_000): string {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "").trim();
  return [...cleaned].slice(0, maximum).join("");
}

// Same rule as the adapter's binding observation: a present-but-invalid corp
// makes the identity unusable (undefined), it is never coerced to "". The kind
// describes the id that became `senderId`, and that id must itself be a valid
// binding subject; otherwise the identity is unusable too.
function senderIdentity(payload: Record<string, unknown>):
  { senderCorpId: string; senderSubjectKind: "staff" | "open" } | undefined {
  const field = (value: unknown): string => typeof value === "string"
    && value.trim().length > 0 && value.trim().length <= 256
    && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value.trim()) ? value.trim() : "";
  const corp = field(payload.senderCorpId);
  const absent = payload.senderCorpId === undefined || payload.senderCorpId === null || payload.senderCorpId === "";
  if (!absent && corp === "") return undefined;
  const staff = payload.senderStaffId !== undefined && payload.senderStaffId !== null;
  if (field(staff ? payload.senderStaffId : payload.senderId) === "") return undefined;
  return { senderCorpId: corp, senderSubjectKind: staff ? "staff" : "open" };
}

function nonnegativeTimestamp(value: unknown, fallback: number): number {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric >= 0 ? numeric : fallback;
}

function imageAttachment(
  value: unknown,
  diagnostics?: ImageCandidateDiagnostic[],
): ChannelAttachment | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  // The robot messageFiles/download API and official Stream SDK use
  // downloadCode for both rich-text and standalone images. Callbacks can
  // contain a different pictureDownloadCode; keep that only as a fallback.
  const selectedField = typeof record.downloadCode === "string" && record.downloadCode.trim() !== ""
    ? "downloadCode" : "pictureDownloadCode";
  const rawCode = record[selectedField];
  const downloadCode = optionalString(rawCode, 2048);
  if (downloadCode === "") return null;
  if (diagnostics !== undefined && diagnostics.length < 8) {
    const bothFieldsPresent = record.pictureDownloadCode !== null && record.pictureDownloadCode !== undefined &&
      record.downloadCode !== null && record.downloadCode !== undefined;
    diagnostics.push({
      selectedField,
      itemType: record.type === "picture" || record.type === "text" ? record.type : "unknown",
      bothFieldsPresent,
      fieldsEqual: bothFieldsPresent && record.pictureDownloadCode === record.downloadCode,
      rawCodeLength: typeof rawCode === "string" ? rawCode.length : 0,
      normalizedCodeLength: downloadCode.length,
      codeUnchanged: rawCode === downloadCode,
    });
  }
  return { kind: "image", downloadCode, filename: "" };
}

function normalizedMessage(payload: Record<string, unknown>, diagnostics?: ImageCandidateDiagnostic[]): {
  messageType: ChannelEvent["messageType"];
  text: string;
  attachments: ChannelAttachment[];
} {
  const msgtype = requiredString(payload.msgtype, "msgtype", 100);
  if (msgtype === "text") {
    const text = object(payload.text, "text");
    return {
      messageType: "text",
      text: sanitizeInboundMessageText(text.content, 64_000),
      attachments: [],
    };
  }
  if (msgtype === "richText") {
    const content = object(payload.content, "content");
    const items = Array.isArray(content.richText) ? content.richText : [];
    const text = items
      .flatMap((item) => {
        if (typeof item !== "object" || item === null || Array.isArray(item)) return [];
        const cleaned = sanitizeInboundMessageText((item as Record<string, unknown>).text, 64_000);
        return cleaned !== "" ? [cleaned] : [];
      })
      .join("\n");
    const attachments = items
      .map(item => imageAttachment(item, diagnostics))
      .filter((item): item is ChannelAttachment => item !== null)
      .slice(0, 8);
    return {
      messageType: attachments.length > 0 && text === "" ? "image" : "rich_text",
      text: sanitizeInboundMessageText(text, 64_000),
      attachments,
    };
  }
  if (msgtype === "picture") {
    const content = object(payload.content, "content");
    const attachment = imageAttachment(content, diagnostics);
    return attachment === null
      ? { messageType: "unsupported", text: "", attachments: [] }
      : { messageType: "image", text: "", attachments: [attachment] };
  }
  if (msgtype === "file") {
    const content = object(payload.content, "content");
    const downloadCode = typeof content.downloadCode === "string"
      ? content.downloadCode.trim()
      : "";
    if (downloadCode === "" || downloadCode.length > 2048) {
      return { messageType: "unsupported", text: "", attachments: [] };
    }
    return {
      messageType: "file",
      text: "",
      attachments: [{ kind: "file", downloadCode, filename: optionalString(content.fileName, 200) }],
    };
  }
  return { messageType: "unsupported", text: "", attachments: [] };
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
  identity?: { robotCode: string; clientId: string },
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
  const images: ImageCandidateDiagnostic[] | undefined = identity === undefined ? undefined : [];
  const message = normalizedMessage(payload, images);
  const markers = inboundAttachmentMarkers(message.attachments);
  const text = markers === ""
    ? message.text
    : message.text === ""
      ? markers
      : `${message.text}\n${markers}`;
  const conversationType = requiredString(
    payload.conversationType,
    "conversationType",
    20,
  );
  const repliedMsgId = optionalString(
    payload.openRepliedMsgId ?? payload.originalMsgId ?? payload.parentMsgId,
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
    ...senderIdentity(payload),
    ...(identity === undefined ? {} : {
      recipientClientId: requiredString(identity.clientId, "recipientClientId"),
      recipientRobotCode: requiredString(identity.robotCode, "recipientRobotCode"),
    }),
    mentioned: payload.isInAtList === true,
    messageType: message.messageType,
    text,
    attachments: message.attachments,
    occurredAt: nonnegativeTimestamp(payload.createAt, receivedAt),
    receivedAt,
    ...(repliedMsgId === "" ? {} : { openRepliedMsgId: repliedMsgId }),
  });
  const callbackRobotCode = typeof payload.robotCode === "string" ? payload.robotCode.trim() : "";
  const mediaDiagnostic: DingTalkMediaDiagnostic | undefined = identity !== undefined && images !== undefined && images.length > 0
    ? {
      sourceKind: typeof payload.msgtype === "string" && payload.msgtype.trim() === "picture" ? "picture" : "richText",
      callbackRobotCodePresent: callbackRobotCode !== "",
      callbackRobotCodeEqualsConfigured: callbackRobotCode !== "" && callbackRobotCode === identity.robotCode.trim(),
      callbackRobotCodeEqualsClient: callbackRobotCode !== "" && callbackRobotCode === identity.clientId.trim(),
      images,
    }
    : undefined;
  return {
    event,
    replyCapability: parseReplyCapability(payload),
    ...(mediaDiagnostic === undefined ? {} : { mediaDiagnostic }),
  };
}

export function normalizeDingTalkFeedback(
  connectionId: string,
  providerEventId: string,
  data: string,
  occurredAt: number,
): FeedbackEvent {
  requiredString(connectionId, "connectionId");
  requiredString(providerEventId, "providerEventId");
  if (!Number.isSafeInteger(occurredAt) || occurredAt < 0) {
    throw new Error("feedback time must be a nonnegative integer");
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(data) as unknown;
  } catch {
    throw new Error("DingTalk feedback callback is not valid JSON");
  }
  const payload = object(decoded, "DingTalk feedback callback");
  const rawContent = payload.content ?? payload.value;
  let content: Record<string, unknown> = {};
  if (typeof rawContent === "string" && rawContent.trim() !== "") {
    try {
      content = object(JSON.parse(rawContent) as unknown, "DingTalk feedback content");
    } catch {
      content = { value: rawContent.trim() };
    }
  } else if (typeof rawContent === "object" && rawContent !== null) {
    content = object(rawContent, "DingTalk feedback content");
  }
  const privateData = typeof content.cardPrivateData === "object" &&
      content.cardPrivateData !== null &&
      !Array.isArray(content.cardPrivateData)
    ? content.cardPrivateData as Record<string, unknown>
    : {};
  const params = typeof (content.params ?? privateData.params) === "object" &&
      (content.params ?? privateData.params) !== null &&
      !Array.isArray(content.params ?? privateData.params)
    ? (content.params ?? privateData.params) as Record<string, unknown>
    : {};
  const rawSentiment = optionalString(
    params.sentiment ??
      params.action ??
      content.sentiment ??
      content.action ??
      content.actionId ??
      content.feedbackType ??
      content.value ??
      privateData.sentiment ??
      privateData.action,
    40,
  ).replace(/[_\s-]/g, "").toLowerCase();
  const sentiment = ["positive", "like", "thumbup", "up", "good"].includes(rawSentiment)
    ? "positive"
    : [
        "negative",
        "dislike",
        "submitdislike",
        "thumbdown",
        "down",
        "bad",
      ].includes(rawSentiment)
      ? "negative"
      : null;
  if (sentiment === null) throw new Error("DingTalk feedback sentiment is invalid");
  const comment = optionalString(
    params.comment ?? params.reason ?? content.comment ?? content.reason,
    2_000,
  );
  return {
    provider: "dingtalk",
    connectionId,
    providerEventId,
    responseId: requiredString(payload.outTrackId, "outTrackId"),
    actorId: requiredString(payload.userId, "feedback userId"),
    sentiment,
    ...(comment === "" ? {} : { comment }),
    occurredAt,
  };
}

/** Question replies are a separate callback kind, never feedback or an ordinary incoming message. */
export function normalizeDingTalkQuestionAction(connectionId: string, providerEventId: string, data: string, occurredAt: number): Omit<import("../contracts.ts").QuestionCardActionEvent, "receiver"> | null {
  const payload = object(JSON.parse(data) as unknown, "DingTalk card callback");
  const raw = payload.content ?? payload.value;
  let content: Record<string, unknown> = {};
  if (typeof raw === "string") {
    try { content = object(JSON.parse(raw) as unknown, "DingTalk card content"); }
    catch { return null; } // Compact built-in feedback values are handled by the feedback parser.
  } else if (typeof raw === "object" && raw !== null) content = object(raw, "DingTalk card content");
  const privateData = typeof content.cardPrivateData === "object" && content.cardPrivateData !== null ? object(content.cardPrivateData, "DingTalk card private data") : {};
  const action = content.actionId ?? privateData.actionId;
  const actions = privateData.actionIds ?? content.actionIds;
  if (action !== "voxloom_question_reply" && !(Array.isArray(actions) && actions.includes("voxloom_question_reply"))) return null;
  const params = object(content.params ?? privateData.params, "DingTalk question parameters");
  const token = requiredString(params.token, "question token");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(token)) throw new Error("DingTalk question token is invalid");
  const rawIndex=params.choiceIndex;
  if (typeof rawIndex !== "number" && !(typeof rawIndex === "string" && /^(0|[1-9]\d*)$/u.test(rawIndex))) throw new Error("DingTalk choice index is invalid");
  const choiceIndex=Number(rawIndex);
  if (!Number.isSafeInteger(choiceIndex)||choiceIndex<0||choiceIndex>99) throw new Error("DingTalk choice index is invalid");
  if (!Number.isSafeInteger(occurredAt)||occurredAt<0) throw new Error("DingTalk callback time is invalid");
  return {connectionId:requiredString(connectionId,"connectionId"),providerEventId:requiredString(providerEventId,"providerEventId"),streamId:requiredString(payload.outTrackId,"outTrackId"),actorId:requiredString(payload.userId,"question userId"),token,choiceIndex,occurredAt};
}

import { taskProgressParams } from "./task-progress.ts";
import type { OutboundMessage } from "../../domain.ts";
import type { FinalizedPresentation } from "../contracts.ts";
import { InboundMediaError } from "../../media/inbound-media-error.ts";
import {
  createDingTalkFetch,
  DingTalkNotSentError,
  type DingTalkFetch,
} from "./ipv4-transport.ts";
import {
  uploadDingTalkImageMedia,
  type DingTalkMediaUploadInput,
} from "./media-upload.ts";

// The official @alicloud/dingtalk tea SDK would work just as well here, but
// voxloom must pin outbound traffic to the IPv4 egress (see
// ipv4-transport.ts) and the SDK's transport cannot be told to do that. These
// six calls are plain JSON-over-HTTPS, so we call them directly and keep the
// same request/response shapes the SDK uses.
const OPENAPI_BASE = "https://api.dingtalk.com";
const OSS_REGIONAL_BUCKET_HOST = /^([a-z0-9][a-z0-9-]{1,61}[a-z0-9])\.oss-([a-z0-9]+(?:-[a-z0-9]+)+)\.aliyuncs\.com$/iu;

function canUpgradeOssMediaUrl(url: URL): boolean {
  const endpoint = OSS_REGIONAL_BUCKET_HOST.exec(url.hostname);
  return url.protocol === "http:" && endpoint !== null &&
    !endpoint[2]!.endsWith("-internal") &&
    url.port === "" && url.username === "" && url.password === "";
}

export interface ProactiveGroupSend {
  accessToken: string;
  robotCode: string;
  conversationId: string;
  message: OutboundMessage;
}

export interface ProactiveDirectSend {
  accessToken: string;
  robotCode: string;
  senderId: string;
  message: OutboundMessage;
}

// DingTalk's text-emotion payload carries fixed platform IDs; the only
// user-visible choice is the emoji itself (same convention Vela uses).
export const EMOTION_ID = "2659900";
export const EMOTION_BACKGROUND_ID = "im_bg_1";

export interface DingTalkReaction {
  accessToken: string;
  robotCode: string;
  conversationId: string;
  messageId: string;
  emoji: string;
}

export interface DingTalkStreamCreate {
  accessToken: string;
  robotCode: string;
  conversationId: string;
  conversationKind: "group" | "direct";
  senderId: string;
  senderDisplayName?: string;
  openRepliedMsgId?: string;
  streamId: string;
  templateId: string;
  contentKey: string;
  content: string;
  title: string;
  feedbackEnabled: boolean;
  waitingForInput?: boolean;
  questionInteraction?: { token: string; choices: readonly string[] };
  generationMeta?: string;
  attachments?: readonly string[];
}

export interface DingTalkStreamUpdate {
  /** Adapter emits only when the successfully published question state changes. */
  refreshQuestionState?: boolean;
  /** Complete body to persist with terminal metadata, independent of the last streaming chunk. */
  settledContent?: string;
  accessToken: string;
  streamId: string;
  operationId: string;
  contentKey: string;
  content: string;
  full: boolean;
  final: boolean;
  error: boolean;
  /** Business failure, independent of the transport flag that may hide the body. */
  terminalStatus?: "failed";
  waitingForInput?: boolean;
  questionInteraction?: { token: string; choices: readonly string[] };
  generationMeta?: string;
  attachments?: readonly string[];
}

export interface DingTalkTaskCardCreate {
  progress?: readonly string[];
  accessToken: string;
  streamId: string;
  templateId: string;
  contentKey: string;
  content: string;
  title: string;
  feedbackEnabled: boolean;
  waitingForInput?: boolean;
  questionInteraction?: { token: string; choices: readonly string[] };
  conversationKind?: "group" | "direct";
  senderId?: string;
  senderDisplayName?: string;
}

export interface DingTalkTaskCardDeliver {
  groupConversationId?: string;
  accessToken: string;
  streamId: string;
  userId: string;
  senderDisplayName?: string;
  robotCode: string;
  /** DingTalk topic-group thread mount id; group delivery only. */
  openRepliedMsgId?: string;
}

export interface DingTalkFinalizedCardSend {
  accessToken: string;
  robotCode: string;
  conversationId: string;
  conversationKind: "group" | "direct";
  senderId: string;
  senderDisplayName?: string;
  /** DingTalk topic-group thread mount id; group delivery only. */
  openRepliedMsgId?: string;
  responseId: string;
  templateId: string;
  contentKey: string;
  presentation: FinalizedPresentation;
  attachments?: readonly string[];
}

export interface DingTalkFileSend {
  accessToken: string;
  robotCode: string;
  conversationId: string;
  conversationKind: "group" | "direct";
  senderId: string;
  filename: string;
  contentType: string;
  data: Uint8Array;
}

export interface DingTalkOpenApiPort {
  sendGroup(input: ProactiveGroupSend): Promise<string>;
  sendDirect(input: ProactiveDirectSend): Promise<string>;
  sendFileMessage(input: DingTalkFileSend): Promise<string>;
  replyEmotion(input: DingTalkReaction): Promise<void>;
  recallEmotion(input: DingTalkReaction): Promise<void>;
  createStream(input: DingTalkStreamCreate): Promise<void>;
  createTaskCard?(input: DingTalkTaskCardCreate): Promise<{ outTrackId: string; created: boolean }>;
  deliverTaskCard?(input: DingTalkTaskCardDeliver): Promise<string>;
  updateStream(input: DingTalkStreamUpdate): Promise<void>;
  sendFinalizedCard(input: DingTalkFinalizedCardSend): Promise<string>;
  uploadMedia(input: DingTalkMediaUploadInput): Promise<string>;
  updateCardParams(input: {
    accessToken: string;
    outTrackId: string;
    cardParamMap: Record<string, string>;
  }): Promise<void>;
  downloadMessageFile?(input: {
    accessToken: string;
    robotCode: string;
    downloadCode: string;
  }): Promise<string>;
}

const SAMPLE_FILE_TYPES = new Set([
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "csv", "md",
  "json", "xml", "log", "zip", "rar", "mp3", "wav", "mp4", "mov", "avi",
]);

/** The raw provider outcome of a failed call: HTTP status and DingTalk's own error code (a short token, never provider text). */
export interface DingTalkFailureInfo { httpStatus?: number | undefined; providerCode?: string | undefined; outcomeUnknown?: boolean | undefined }

/**
 * Marks an error of a send as "may have reached DingTalk, outcome not known": the request was handed to the network and no
 * definite answer came back (a transport failure or timeout after dispatch, an unreadable 200, a 5xx). A call that was aborted
 * before dispatch (`DingTalkNotSentError`) provably sent nothing and is never marked. Returns the same error.
 */
export function markOutcomeUnknown<E>(error: E): E {
  if (typeof error === "object" && error !== null && !(error instanceof DingTalkNotSentError)) {
    try { (error as { outcomeUnknown?: boolean }).outcomeUnknown = true; } catch { /* a frozen error stays unmarked */ }
  }
  return error;
}
/** Whether an error carries the unknown-outcome mark (set here, or copied onto a `ChannelSendError`). */
export function isOutcomeUnknown(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { outcomeUnknown?: unknown }).outcomeUnknown === true;
}

export class DingTalkDeliveryError extends Error {
  readonly httpStatus: number | undefined;
  readonly providerCode: string | undefined;
  outcomeUnknown: boolean;
  constructor(
    readonly classification: "transient" | "permanent",
    message: string,
    info: DingTalkFailureInfo = {},
  ) {
    super(message);
    this.name = "DingTalkDeliveryError";
    this.httpStatus = info.httpStatus;
    this.providerCode = info.providerCode;
    this.outcomeUnknown = info.outcomeUnknown === true;
  }
}

export const DINGTALK_OTO_NOT_ALLOWED = "chatbotId.notAllow.sendOTO";
const PROVIDER_CODE = /^[A-Za-z0-9_.:-]{1,80}$/u;
/** HTTP status and raw DingTalk `code` of a response; the code is kept only when it is a plain token. */
export function failureInfo(response: { status: number; payload: Record<string, unknown> }): DingTalkFailureInfo {
  const raw = response.payload.code;
  const code = typeof raw === "string" || typeof raw === "number" ? String(raw).trim() : "";
  // A 5xx on a non-idempotent call (a gateway timeout, a crash behind the proxy) does not say whether the message was accepted.
  return { httpStatus: response.status, ...(PROVIDER_CODE.test(code) ? { providerCode: code } : {}), ...(response.status >= 500 ? { outcomeUnknown: true } : {}) };
}
/** A card the bot may not send one-to-one is permanent; every other card failure may be retried. */
function cardClassification(response: { status: number; payload: Record<string, unknown> }): "transient" | "permanent" {
  return failureInfo(response).providerCode === DINGTALK_OTO_NOT_ALLOWED ? "permanent" : "transient";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageBody(message: OutboundMessage): {
  msgKey: string;
  msgParam: string;
} {
  return {
    msgKey: message.format === "markdown" ? "sampleMarkdown" : "sampleText",
    msgParam: JSON.stringify(
      message.format === "markdown"
        ? { title: "VoxLoom", text: message.text }
        : { content: message.text },
    ),
  };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)) : [];
}

// A real @ in a group rides on the deliver model's atUserIds map (userId →
// display name); the sample-message API has no at field. Without a name there
// is nothing to render, so the mention is omitted rather than guessed.
function groupAtUserIds(userId: string, displayName: string | undefined): { atUserIds?: Record<string, string> } {
  const name = displayName?.trim() ?? "";
  return name === "" ? {} : { atUserIds: { [userId]: name } };
}

// The deliver-model atUserIds map only fires the @ notification; rendering the
// @ chip inside the card body additionally needs the create-side cardAtUserIds
// list (userIdType 1) paired with an <a atId="…"> anchor in the markdown body.
function cardMentionFields(userId: string, displayName: string | undefined): { cardAtUserIds?: string[]; userIdType?: number } {
  const name = displayName?.trim() ?? "";
  return name === "" ? {} : { cardAtUserIds: [userId], userIdType: 1 };
}

function describeFailure(
  label: string,
  response: { status: number; payload: Record<string, unknown> },
): string {
  const code = String(response.payload.code ?? "").trim();
  const message = String(response.payload.message ?? "").trim();
  const detail = [code, message].filter((part) => part !== "").join(": ");
  return detail === ""
    ? `${label} failed with status ${response.status}`
    : `${label} failed with status ${response.status}: ${detail}`;
}

// The AI card container reads these two variables for adaptive full-width
// layout and section ordering; without autoLayout DingTalk renders the card
// at its narrow default width.
function aiCardLayoutParams(contentKey: string): Record<string, string> {
  return {
    config: JSON.stringify({ autoLayout: true }),
    sys_full_json_obj: JSON.stringify({ order: [contentKey] }),
  };
}

// The AI card template renders uploaded images through a Loop container bound
// to the loopArray variable; each entry feeds one Image child component.
export function loopArrayParam(
  attachments: readonly string[] | undefined,
): Record<string, string> {
  if (attachments === undefined || attachments.length === 0) return {};
  return {
    loopArray: JSON.stringify(attachments.map((mediaId) => ({ mediaId }))),
  };
}


/** Native choices are projections of a host-issued interaction, never free-form callback text. */
function questionChoicesParam(input: { waitingForInput?: boolean; questionInteraction?: { token: string; choices: readonly string[] } }): Record<string, string> {
  return { questionChoices: JSON.stringify(input.waitingForInput && input.questionInteraction
    ? input.questionInteraction.choices.map((label, choiceIndex) => ({ label, token: input.questionInteraction!.token, choiceIndex })) : []) };
}

function isDuplicateCardInstance(payload: Record<string, unknown>): boolean {
  const code = String(payload.code ?? "").toLowerCase();
  const message = String(payload.message ?? "").toLowerCase();
  return code.includes("duplicate") || message.includes("already exist");
}

export class DingTalkOpenApi implements DingTalkOpenApiPort {
  readonly #transport: DingTalkFetch;
  readonly #waitForDownloadRetry: (delayMs: number) => Promise<void>;

  constructor(
    transport: DingTalkFetch = createDingTalkFetch(),
    options: { waitForDownloadRetry?: (delayMs: number) => Promise<void> } = {},
  ) {
    this.#transport = transport;
    this.#waitForDownloadRetry = options.waitForDownloadRetry ??
      (async (delayMs) => { await new Promise(resolve => setTimeout(resolve, delayMs)); });
  }

  async #post(
    path: string,
    accessToken: string,
    body: Record<string, unknown>,
    options: { allowNonJsonError?: boolean } = {},
  ): Promise<{ status: number; payload: Record<string, unknown> }> {
    let response: Awaited<ReturnType<DingTalkFetch>>;
    let text: string;
    try {
      response = await this.#transport(`${OPENAPI_BASE}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-acs-dingtalk-access-token": accessToken,
        },
        body: JSON.stringify(body),
      });
      text = await response.text();
    } catch (error) { throw markOutcomeUnknown(error); }
    let payload: unknown = {};
    if (text.trim() !== "") {
      try {
        payload = JSON.parse(text);
      } catch {
        if (!options.allowNonJsonError || response.status === 200) {
          const unreadable = new Error("DingTalk returned a non-JSON response");
          throw response.status === 200 || response.status >= 500 ? markOutcomeUnknown(unreadable) : unreadable;
        }
      }
    }
    return { status: response.status, payload: isRecord(payload) ? payload : {} };
  }

  async #put(
    path: string,
    accessToken: string,
    body: Record<string, unknown>,
  ): Promise<{ status: number; payload: Record<string, unknown> }> {
    let response: Awaited<ReturnType<DingTalkFetch>>;
    let text: string;
    try {
      response = await this.#transport(`${OPENAPI_BASE}${path}`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-acs-dingtalk-access-token": accessToken,
        },
        body: JSON.stringify(body),
      });
      text = await response.text();
    } catch (error) { throw markOutcomeUnknown(error); }
    let payload: unknown = {};
    if (text.trim() !== "") {
      try {
        payload = JSON.parse(text);
      } catch {
        const unreadable = new Error("DingTalk returned a non-JSON response");
        throw response.status === 200 || response.status >= 500 ? markOutcomeUnknown(unreadable) : unreadable;
      }
    }
    return { status: response.status, payload: isRecord(payload) ? payload : {} };
  }

  // sampleMarkdown / sampleText for a group. DingTalkAdapter uses this only
  // when no card template resolves; card delivery does not fall back here.
  async sendGroup(input: ProactiveGroupSend): Promise<string> {
    const response = await this.#post(
      "/v1.0/robot/groupMessages/send",
      input.accessToken,
      {
        ...messageBody(input.message),
        openConversationId: input.conversationId,
        robotCode: input.robotCode,
      },
    );
    const receipt = String(response.payload.processQueryKey ?? "").trim();
    if (response.status !== 200 || receipt === "") {
      // Same classification as a plain Error before (transient), now carrying the status and the unknown-outcome mark.
      throw new DingTalkDeliveryError("transient", describeFailure("DingTalk proactive group send", response),
        { ...failureInfo(response), ...(response.status === 200 ? { outcomeUnknown: true } : {}) });
    }
    return receipt;
  }

  async sendFileMessage(input: DingTalkFileSend): Promise<string> {
    const mediaId = await this.uploadMedia({
      accessToken: input.accessToken,
      filename: input.filename,
      contentType: input.contentType,
      data: input.data,
      mediaType: "file",
    });
    const extension = (/\.[A-Za-z0-9]+$/.exec(input.filename)?.[0] ?? "").slice(1).toLowerCase();
    const fileType = SAMPLE_FILE_TYPES.has(extension) ? extension : "file";
    const body = {
      msgKey: "sampleFile",
      msgParam: JSON.stringify({
        mediaId,
        fileName: input.filename,
        fileType,
      }),
    };
    const response = input.conversationKind === "direct"
      ? await this.#post("/v1.0/robot/oToMessages/batchSend", input.accessToken, {
        ...body,
        robotCode: input.robotCode,
        userIds: [input.senderId],
      })
      : await this.#post("/v1.0/robot/groupMessages/send", input.accessToken, {
        ...body,
        openConversationId: input.conversationId,
        robotCode: input.robotCode,
      });
    const receipt = String(response.payload.processQueryKey ?? "").trim();
    if (response.status !== 200 || receipt === "") {
      throw new DingTalkDeliveryError(
        response.status === 200 || response.status === 429 || response.status >= 500
          ? "transient"
          : "permanent",
        describeFailure("DingTalk proactive file send", response),
        { ...failureInfo(response), ...(response.status === 200 ? { outcomeUnknown: true } : {}) },
      );
    }
    return receipt;
  }

  // sampleMarkdown / sampleText via oToMessages/batchSend.
  // DingTalkAdapter calls this only when no card template resolves.
  // Configured ids and DingTalk built-ins never fall back here after a card error.
  async sendDirect(input: ProactiveDirectSend): Promise<string> {
    const response = await this.#post(
      "/v1.0/robot/oToMessages/batchSend",
      input.accessToken,
      {
        ...messageBody(input.message),
        robotCode: input.robotCode,
        userIds: [input.senderId],
      },
    );
    const permanentlyRejected = [
      ...stringList(response.payload.filteredStaffIdList),
      ...stringList(response.payload.invalidStaffIdList),
    ];
    if (permanentlyRejected.length > 0) {
      throw new DingTalkDeliveryError(
        "permanent",
        "DingTalk proactive direct recipient is unavailable",
      );
    }
    const receipt = String(response.payload.processQueryKey ?? "").trim();
    if (
      response.status !== 200 ||
      receipt === "" ||
      stringList(response.payload.flowControlledStaffIdList).length > 0
    ) {
      throw new DingTalkDeliveryError(
        response.payload.code === DINGTALK_OTO_NOT_ALLOWED ? "permanent" : "transient",
        describeFailure("DingTalk proactive direct send", response),
        // A 200 with no receipt and no flow-control list does not say whether the message was queued.
        { ...failureInfo(response), ...(response.status === 200 && receipt === "" && stringList(response.payload.flowControlledStaffIdList).length === 0 ? { outcomeUnknown: true } : {}) },
      );
    }
    return receipt;
  }

  async replyEmotion(input: DingTalkReaction): Promise<void> {
    const response = await this.#post(
      "/v1.0/robot/emotion/reply",
      input.accessToken,
      emotionBody(input),
    );
    if (response.status !== 200 || response.payload.success !== true) {
      throw new Error(describeFailure("DingTalk reaction", response));
    }
  }

  async recallEmotion(input: DingTalkReaction): Promise<void> {
    const response = await this.#post(
      "/v1.0/robot/emotion/recall",
      input.accessToken,
      emotionBody(input),
    );
    if (response.status !== 200 || response.payload.success !== true) {
      throw new Error(describeFailure("DingTalk reaction removal", response));
    }
  }

  async createStream(input: DingTalkStreamCreate): Promise<void> {
    const group = input.conversationKind === "group";
    // Two-step delivery (create the instance so its open space registers,
    // then deliver into it): the combined createAndDeliver endpoint reports
    // "spaces of card is empty" for IM_ROBOT targets without this sequence.
    const created = await this.#post("/v1.0/card/instances", input.accessToken, {
      cardTemplateId: input.templateId,
      outTrackId: input.streamId,
      callbackType: "STREAM",
      cardData: {
        cardParamMap: {
          [input.contentKey]: input.content,
          title: input.title,
          feedbackEnabled: input.feedbackEnabled ? "true" : "false",
          generationMeta: input.generationMeta ?? "",
          flowStatus: input.waitingForInput ? "3" : "2",
          ...questionChoicesParam(input),
          ...aiCardLayoutParams(input.contentKey),
          ...loopArrayParam(input.attachments),
        },
      },
      ...(group ? cardMentionFields(input.senderId, input.senderDisplayName) : {}),
      imGroupOpenSpaceModel: { supportForward: true },
      imRobotOpenSpaceModel: { supportForward: true },
    });
    if (created.status !== 200) {
      throw new Error(describeFailure("DingTalk streaming card creation", created));
    }
    const delivered = await this.#post(
      "/v1.0/card/instances/deliver",
      input.accessToken,
      {
        outTrackId: input.streamId,
        userIdType: 1,
        openSpaceId: group
          ? `dtv1.card//IM_GROUP.${input.conversationId}`
          : `dtv1.card//IM_ROBOT.${input.senderId}`,
        ...(group
          ? {
              imGroupOpenDeliverModel: {
                robotCode: input.robotCode,
                extension: { dynamicSummary: "true" },
                ...groupAtUserIds(input.senderId, input.senderDisplayName),
                ...(input.openRepliedMsgId === undefined ? {} : { openRepliedMsgId: input.openRepliedMsgId }),
              },
            }
          : {
              imRobotOpenDeliverModel: {
                spaceType: "IM_ROBOT",
                robotCode: input.robotCode,
                extension: { dynamicSummary: "true" },
              },
            }),
      },
    );
    const result = delivered.payload.result;
    // instances/deliver answers result as the delivery array itself; older
    // shapes nest it under result.deliverResults.
    const deliveries = Array.isArray(result)
      ? result
      : isRecord(result) && Array.isArray(result.deliverResults)
        ? result.deliverResults
        : [];
    if (
      delivered.status !== 200 ||
      delivered.payload.success === false ||
      deliveries.length === 0 ||
      deliveries.some((item) => isRecord(item) && item.success !== true)
    ) {
      const firstError = deliveries
        .map((item) => (isRecord(item) ? String(item.errorMsg ?? "") : ""))
        .find((text) => text !== "");
      throw new Error(
        firstError === undefined
          ? describeFailure("DingTalk streaming card delivery", delivered)
          : `DingTalk streaming card delivery failed: ${firstError}`,
      );
    }
  }

  async createTaskCard(input: DingTalkTaskCardCreate): Promise<{ outTrackId: string; created: boolean }> {
    const group = input.conversationKind === "group";
    const created = await this.#post("/v1.0/card/instances", input.accessToken, {
      cardTemplateId: input.templateId,
      outTrackId: input.streamId,
      callbackType: "STREAM",
      cardData: {
        cardParamMap: {
          [input.contentKey]: input.content,
          title: input.title,
          feedbackEnabled: input.feedbackEnabled ? "true" : "false",
          ...(input.progress === undefined ? {} : taskProgressParams(input.progress)),
          flowStatus: input.waitingForInput ? "3" : "2",
          ...questionChoicesParam(input),
          ...aiCardLayoutParams(input.contentKey),
        },
      },
      ...(group && input.senderId !== undefined ? cardMentionFields(input.senderId, input.senderDisplayName) : {}),
      imRobotOpenSpaceModel: { supportForward: true },
      imGroupOpenSpaceModel: { supportForward: true },
    });
    if (created.status !== 200) {
      if (isDuplicateCardInstance(created.payload)) {
        return { outTrackId: input.streamId, created: false };
      }
      throw new DingTalkDeliveryError(
        "transient",
        describeFailure("DingTalk task card creation", created),
        failureInfo(created),
      );
    }
    return { outTrackId: input.streamId, created: true };
  }

  async deliverTaskCard(input: DingTalkTaskCardDeliver): Promise<string> {
    const delivered = await this.#post("/v1.0/card/instances/deliver", input.accessToken, {
      outTrackId: input.streamId,
      userIdType: 1,
      openSpaceId: input.groupConversationId === undefined ? `dtv1.card//IM_ROBOT.${input.userId}` : `dtv1.card//IM_GROUP.${input.groupConversationId}`,
      ...(input.groupConversationId === undefined ? {
        imRobotOpenDeliverModel: { spaceType: "IM_ROBOT", robotCode: input.robotCode, extension: { dynamicSummary: "true" } },
      } : {
        imGroupOpenDeliverModel: { robotCode: input.robotCode, extension: { dynamicSummary: "true" }, ...groupAtUserIds(input.userId, input.senderDisplayName), ...(input.openRepliedMsgId === undefined ? {} : { openRepliedMsgId: input.openRepliedMsgId }) },
      }),
    });
    const result = delivered.payload.result;
    const deliveries = Array.isArray(result)
      ? result
      : isRecord(result) && Array.isArray(result.deliverResults)
        ? result.deliverResults
        : [];
    if (
      delivered.status !== 200 ||
      delivered.payload.success === false ||
      deliveries.length === 0 ||
      deliveries.some((item) => isRecord(item) && item.success !== true)
    ) {
      throw new DingTalkDeliveryError(
        "transient",
        describeFailure("DingTalk task card delivery", delivered),
        failureInfo(delivered),
      );
    }
    return input.streamId;
  }

  async updateStream(input: DingTalkStreamUpdate): Promise<void> {
    const response = await this.#put(
      "/v1.0/card/streaming",
      input.accessToken,
      {
        content: input.content,
        guid: input.operationId,
        isError: input.error,
        isFinalize: input.final,
        isFull: input.full,
        key: input.contentKey,
        outTrackId: input.streamId,
      },
    );
    if (
      response.status !== 200 ||
      response.payload.success !== true ||
      response.payload.result !== true
    ) {
      throw new Error(describeFailure("DingTalk streaming card update", response));
    }
    if (!input.final && !input.refreshQuestionState) return;
    // The custom template renders its lifecycle from the flowStatus variable,
    // which the streaming endpoint does not drive; persist the terminal state
    // explicitly once the stream finalizes, together with the complete body.
    // A successful streaming receipt alone does not establish the final rendered
    // snapshot. settledContent is the full body even when the last chunk is a tail.
    // Keep failed bodies readable too: status 5 hides them in older templates.
    const finalContent = input.settledContent ?? input.content;
    const settled = await this.#put("/v1.0/card/instances", input.accessToken, {
      outTrackId: input.streamId,
      cardData: {
        cardParamMap: {
          ...(input.final || input.settledContent === undefined || input.error || input.terminalStatus === "failed" ? { [input.contentKey]: finalContent } : {}),
          generationMeta: input.waitingForInput || input.error || input.terminalStatus === "failed" ? "" : input.generationMeta ?? "",
          title: input.waitingForInput
            ? (finalContent.includes("等你确认") ? "等你确认" : finalContent.includes("等连接账号") ? "等连接账号" : "等你回复")
            : !input.final ? "思考中"
            : input.error || input.terminalStatus === "failed" ? (finalContent.includes("执行超时") ? "任务超时" : "任务未完成")
            : finalContent.startsWith("任务已取消") ? "任务已取消"
            : finalContent.startsWith("任务未开始") ? "任务未开始"
            : finalContent.startsWith("本轮运行已结束") ? "本轮运行已结束"
            : finalContent.startsWith("任务已完成") ? "任务已完成" : "任务已结束",
          flowStatus: input.final || input.waitingForInput ? "3" : "2",
          ...questionChoicesParam({ ...input, waitingForInput: input.waitingForInput === true && !input.error && input.terminalStatus !== "failed" }),
          ...aiCardLayoutParams(input.contentKey),
          ...loopArrayParam(input.attachments),
        },
      },
      cardUpdateOptions: { updateCardDataByKey: true },
    });
    if (settled.status !== 200 || settled.payload.success === false) {
      throw new Error(describeFailure("DingTalk streaming card finalization", settled));
    }
  }

  async sendFinalizedCard(input: DingTalkFinalizedCardSend): Promise<string> {
    const group = input.conversationKind === "group";
    const title = input.presentation.kind === "result_card"
      ? input.presentation.title
      : input.presentation.title ?? (input.presentation.format === "text" ? "任务已受理" : "编程任务更新");
    const body = input.presentation.kind === "result_card"
      ? input.presentation.body
      : input.presentation.text;
    const feedbackEnabled = input.presentation.kind === "result_card" &&
      input.presentation.feedback.length > 0;
    const generationMeta = input.presentation.kind === "result_card"
      ? input.presentation.generationMeta ?? ""
      : "";
    const created = await this.#post("/v1.0/card/instances", input.accessToken, {
      cardTemplateId: input.templateId,
      outTrackId: input.responseId,
      // Card callbacks support HTTP or STREAM. VoxLoom's connection already
      // owns the Stream callback topic used by the feedback buttons.
      callbackType: "STREAM",
      cardData: {
        cardParamMap: {
          [input.contentKey]: body,
          title: title.trim() === "" ? "回复" : title,
          feedbackEnabled: feedbackEnabled ? "true" : "false",
          generationMeta,
          questionChoices: "[]",
          flowStatus: "3",
          ...aiCardLayoutParams(input.contentKey),
          ...loopArrayParam(input.attachments),
        },
      },
      ...(group ? cardMentionFields(input.senderId, input.senderDisplayName) : {}),
      imGroupOpenSpaceModel: { supportForward: true },
      imRobotOpenSpaceModel: { supportForward: true },
    });
    if ((created.status !== 200 || created.payload.success === false) && !isDuplicateCardInstance(created.payload)) {
      throw new DingTalkDeliveryError(
        cardClassification(created),
        describeFailure("DingTalk finalized card creation", created),
        failureInfo(created),
      );
    }
    const delivered = await this.#post(
      "/v1.0/card/instances/deliver",
      input.accessToken,
      {
        outTrackId: input.responseId,
        userIdType: 1,
        openSpaceId: group
          ? `dtv1.card//IM_GROUP.${input.conversationId}`
          : `dtv1.card//IM_ROBOT.${input.senderId}`,
        ...(group
          ? { imGroupOpenDeliverModel: { robotCode: input.robotCode, ...groupAtUserIds(input.senderId, input.senderDisplayName), ...(input.openRepliedMsgId === undefined ? {} : { openRepliedMsgId: input.openRepliedMsgId }) } }
          : {
              imRobotOpenDeliverModel: {
                spaceType: "IM_ROBOT",
                robotCode: input.robotCode,
              },
            }),
      },
    );
    const result = delivered.payload.result;
    const deliveries = Array.isArray(result)
      ? result
      : isRecord(result) && Array.isArray(result.deliverResults)
      ? result.deliverResults
      : [];
    if (
      delivered.status !== 200 ||
      delivered.payload.success === false ||
      deliveries.length === 0 ||
      deliveries.some((item) => isRecord(item) && item.success !== true)
    ) {
      throw new DingTalkDeliveryError(
        cardClassification(delivered),
        describeFailure("DingTalk finalized card delivery", delivered),
        failureInfo(delivered),
      );
    }
    const streamed = await this.#put(
      "/v1.0/card/streaming",
      input.accessToken,
      {
        content: title.trim() === "" ? body : `## ${title}\n\n${body}`,
        guid: crypto.randomUUID(),
        isError: false,
        isFinalize: true,
        isFull: true,
        key: input.contentKey,
        outTrackId: input.responseId,
      },
    );
    if (
      streamed.status !== 200 ||
      streamed.payload.success !== true ||
      streamed.payload.result !== true
    ) {
      throw new DingTalkDeliveryError(
        "transient",
        describeFailure("DingTalk finalized card content update", streamed),
        failureInfo(streamed),
      );
    }
    return input.responseId;
  }

  async uploadMedia(input: DingTalkMediaUploadInput): Promise<string> {
    const uploaded = await uploadDingTalkImageMedia(input, this.#transport);
    return uploaded.mediaId;
  }

  async updateCardParams(input: {
    accessToken: string;
    outTrackId: string;
    cardParamMap: Record<string, string>;
  }): Promise<void> {
    const response = await this.#put("/v1.0/card/instances", input.accessToken, {
      outTrackId: input.outTrackId,
      cardData: { cardParamMap: input.cardParamMap },
      cardUpdateOptions: { updateCardDataByKey: true },
    });
    if (response.status !== 200 || response.payload.success === false) {
      throw new Error(describeFailure("DingTalk card parameter update", response));
    }
  }

  async downloadMessageFile(input: {
    accessToken: string;
    robotCode: string;
    downloadCode: string;
  }): Promise<string> {
    let response: { status: number; payload: Record<string, unknown> };
    for (let attempt = 0; ; attempt++) {
      try {
        response = await this.#post(
          "/v1.0/robot/messageFiles/download",
          input.accessToken,
          { robotCode: input.robotCode, downloadCode: input.downloadCode },
          { allowNonJsonError: true },
        );
      } catch (error) {
        throw new InboundMediaError({
          stage: "download_url",
          reason: error instanceof Error && error.name === "AbortError" ? "timeout"
            : error instanceof Error && error.message === "DingTalk returned a non-JSON response"
            ? "invalid_response" : "network",
        });
      }
      // Only retry explicit server failures; invalid credentials and download
      // codes need intervention, and network timeouts must not triple latency.
      if (![500, 502, 503, 504].includes(response.status) || attempt >= 2) break;
      await this.#waitForDownloadRetry(attempt === 0 ? 250 : 750);
    }
    const raw = String(response.payload.downloadUrl ?? "").trim();
    if (response.status !== 200) {
      throw new InboundMediaError({
        stage: "download_url", reason: "http_error", status: response.status,
        providerCode: typeof response.payload.code === "string" ? response.payload.code : null,
        requestId: typeof response.payload.requestid === "string" ? response.payload.requestid : null,
      });
    }
    if (raw === "") throw new InboundMediaError({ stage: "download_url", reason: "invalid_response" });
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new InboundMediaError({ stage: "download_url", reason: "invalid_response" });
    }
    // DingTalk returns HTTP signed OSS URLs even when HTTPS is available.
    // OSS signatures do not include the scheme. Preserve path/query and never
    // fall back to plaintext if the HTTPS request fails.
    if (canUpgradeOssMediaUrl(url)) url.protocol = "https:";
    if (url.protocol !== "https:") {
      throw new InboundMediaError({ stage: "download_url", reason: "invalid_response" });
    }
    return url.toString();
  }
}

function emotionBody(input: DingTalkReaction): Record<string, unknown> {
  return {
    emotionName: input.emoji,
    emotionType: 2,
    openConversationId: input.conversationId,
    openMsgId: input.messageId,
    robotCode: input.robotCode,
    textEmotion: {
      backgroundId: EMOTION_BACKGROUND_ID,
      emotionId: EMOTION_ID,
      emotionName: input.emoji,
      text: input.emoji,
    },
  };
}

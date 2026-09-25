import type { OutboundMessage } from "../../domain.ts";
import type { FinalizedPresentation, InboundMedia } from "../contracts.ts";
import { InboundMediaError } from "../../media/inbound-media-error.ts";
import { readCappedBytes } from "../../media/read-capped-bytes.ts";

// The official @larksuiteoapi/node-sdk client would work for these calls,
// but voxloom keeps the data plane on plain JSON-over-HTTPS so tests can
// inject a fake transport (the same pattern the DingTalk provider uses).
// The SDK is only used for the WebSocket long connection (see transport.ts).
const OPENAPI_BASE = "https://open.feishu.cn/open-apis";

// CardKit streaming cards show this summary line while tokens stream in;
// finishCard replaces it with a preview of the final answer.
const STREAMING_SUMMARY = "生成中…";
const FINAL_SUMMARY_MAX = 60;
// Matches the DingTalk inbound file ceiling; the dispatcher re-validates the
// stored snapshot, so an oversized resource fails fast here instead of after
// a full download.
const MAX_RESOURCE_BYTES = 20 * 1024 * 1024;
// Binary transfers get their own deadline so a hung upload or download cannot
// block dispatch forever (matches the DingTalk media fetch timeout).
const BINARY_TIMEOUT_MS = 30_000;

export type FeishuFetch = (
  url: string,
  init: RequestInit,
) => Promise<Response>;

export interface FeishuTenantTokenInput {
  appId: string;
  appSecret: string;
  transport?: FeishuFetch;
}

export interface FeishuTenantToken {
  value: string;
  expiresInSeconds: number;
}

export type FeishuReceiveIdType = "chat_id" | "open_id";

export interface FeishuMessageSend {
  accessToken: string;
  receiveId: string;
  receiveIdType: FeishuReceiveIdType;
  message: OutboundMessage;
}

export interface FeishuReactionAdd {
  accessToken: string;
  messageId: string;
  // Feishu emoji_type key such as "Typing" or "THUMBSUP" (not a unicode
  // emoji); the reaction API rejects anything else.
  emojiType: string;
}

export interface FeishuReactionRemove {
  accessToken: string;
  messageId: string;
  reactionId: string;
}

export interface FeishuReactionLookup {
  accessToken: string;
  messageId: string;
  emojiType: string;
  appId: string;
}

export interface FeishuCardCreate {
  accessToken: string;
  contentKey: string;
  content: string;
  title: string;
  responseId: string;
  feedbackEnabled: boolean;
}

export interface FeishuCardDeliver {
  accessToken: string;
  receiveId: string;
  receiveIdType: FeishuReceiveIdType;
  cardId: string;
}

export interface FeishuCardContentUpdate {
  accessToken: string;
  cardId: string;
  contentKey: string;
  content: string;
  sequence: number;
  operationId: string;
}

export interface FeishuCardFinish {
  accessToken: string;
  cardId: string;
  content: string;
  sequence: number;
  operationId: string;
}

export interface FeishuFinalizedReply {
  accessToken: string;
  replyToMessageId: string;
  idempotencyKey: string;
  presentation: FinalizedPresentation;
}

export interface FeishuFileUpload {
  accessToken: string;
  filename: string;
  data: Uint8Array;
  contentType?: string;
}

export interface FeishuFileMessageSend {
  accessToken: string;
  receiveId: string;
  receiveIdType: FeishuReceiveIdType;
  fileKey: string;
}

export interface FeishuMessageResourceDownload {
  accessToken: string;
  messageId: string;
  fileKey: string;
  kind: "image" | "file";
}

export interface FeishuOpenApiPort {
  sendMessage(input: FeishuMessageSend): Promise<string>;
  addReaction(input: FeishuReactionAdd): Promise<string>;
  findOwnReaction(input: FeishuReactionLookup): Promise<string | null>;
  removeReaction(input: FeishuReactionRemove): Promise<void>;
  createCard(input: FeishuCardCreate): Promise<string>;
  deliverCard(input: FeishuCardDeliver): Promise<string>;
  updateCardContent(input: FeishuCardContentUpdate): Promise<void>;
  finishCard(input: FeishuCardFinish): Promise<void>;
  sendFinalizedReply(input: FeishuFinalizedReply): Promise<string>;
  uploadFile(input: FeishuFileUpload): Promise<string>;
  sendFileMessage(input: FeishuFileMessageSend): Promise<string>;
  downloadMessageResource(input: FeishuMessageResourceDownload): Promise<InboundMedia>;
}

export class FeishuDeliveryError extends Error {
  constructor(
    readonly classification: "transient" | "permanent",
    message: string,
  ) {
    super(message);
    this.name = "FeishuDeliveryError";
  }
}

export class FeishuOpenApiError extends Error {
  constructor(
    readonly classification: "permission_denied" | "transient" | "permanent",
    readonly status: number,
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = "FeishuOpenApiError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface FeishuResponse {
  status: number;
  code: number;
  msg: string;
  data: Record<string, unknown>;
  // The tenant token endpoint answers at the top level instead of under
  // data; raw keeps that shape reachable.
  raw: Record<string, unknown>;
}

async function parseResponse(response: Response): Promise<FeishuResponse> {
  const text = await response.text();
  let payload: unknown = {};
  if (text.trim() !== "") {
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error("Feishu returned a non-JSON response");
    }
  }
  const record = isRecord(payload) ? payload : {};
  const data = isRecord(record.data) ? record.data : {};
  return {
    status: response.status,
    code: Number(record.code ?? -1),
    msg: String(record.msg ?? "").trim(),
    data,
    raw: record,
  };
}

function describeFailure(label: string, response: FeishuResponse): string {
  const detail = [
    Number.isFinite(response.code) && response.code !== -1
      ? String(response.code)
      : "",
    response.msg,
  ]
    .filter((part) => part !== "")
    .join(": ");
  return detail === ""
    ? `${label} failed with status ${response.status}`
    : `${label} failed with status ${response.status}: ${detail}`;
}

function ensureOk(label: string, response: FeishuResponse): void {
  if (response.status !== 200 || response.code !== 0) {
    const classification =
      response.status === 403 || response.code === 99991672
        ? "permission_denied"
        : response.status === 429 || response.status >= 500
        ? "transient"
        : "permanent";
    throw new FeishuOpenApiError(
      classification,
      response.status,
      response.code,
      describeFailure(label, response),
    );
  }
}

function declaredMime(contentType: string | null): string {
  const header = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  return header === "" ? "application/octet-stream" : header;
}

// Fresh tenant_access_token for every cache-miss; the adapter caches it with
// the expiry Feishu reports (default 7200s) minus a safety margin.
export async function fetchFeishuTenantToken(
  input: FeishuTenantTokenInput,
): Promise<FeishuTenantToken> {
  const transport = input.transport ?? ((url, init) => fetch(url, init));
  const response = await parseResponse(
    await transport(`${OPENAPI_BASE}/auth/v3/tenant_access_token/internal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        app_id: input.appId,
        app_secret: input.appSecret,
      }),
    }),
  );
  ensureOk("Feishu tenant token", response);
  const value = String(response.raw.tenant_access_token ?? "").trim();
  if (value !== "") {
    return {
      value,
      expiresInSeconds: Number(response.raw.expire ?? 7200) || 7200,
    };
  }
  throw new Error("Feishu tenant token is unavailable");
}

// Streaming CardKit card in schema 2.0: one markdown element whose
// element_id doubles as the connection's streaming content key, so
// updateStream can address it directly.
function streamingCardJson(input: FeishuCardCreate): string {
  const feedback = input.feedbackEnabled
    ? [
        { tag: "hr" },
        {
          tag: "column_set",
          flex_mode: "none",
          horizontal_spacing: "8px",
          columns: [
            feedbackColumn("👍", "positive", input.responseId),
            feedbackColumn("👎", "negative", input.responseId),
          ],
        },
      ]
    : [];
  return JSON.stringify({
    schema: "2.0",
    config: {
      streaming_mode: true,
      summary: { content: STREAMING_SUMMARY },
      streaming_config: {
        print_frequency_ms: { default: 50 },
        print_step: { default: 1 },
      },
    },
    header: {
      title: { tag: "plain_text", content: input.title },
      template: "blue",
    },
    body: {
      elements: [
        {
          tag: "markdown",
          content: input.content,
          element_id: input.contentKey,
        },
        ...feedback,
      ],
    },
  });
}

function feedbackColumn(
  label: string,
  sentiment: "positive" | "negative",
  responseId: string,
): Record<string, unknown> {
  return {
    tag: "column",
    width: "auto",
    elements: [{
      tag: "button",
      text: { tag: "plain_text", content: label },
      type: "text",
      behaviors: [{
        type: "callback",
        value: { action: "voxloom_feedback", sentiment, response_id: responseId },
      }],
    }],
  };
}

function messageBody(message: OutboundMessage): {
  msgType: string;
  content: string;
} {
  if (message.format === "markdown") {
    // A one-shot (non-streaming) card renders markdown; plain text messages
    // would show the raw markers.
    return {
      msgType: "interactive",
      content: JSON.stringify({
        schema: "2.0",
        body: { elements: [{ tag: "markdown", content: message.text }] },
      }),
    };
  }
  return { msgType: "text", content: JSON.stringify({ text: message.text }) };
}

function finalizedBody(presentation: FinalizedPresentation): {
  msgType: string;
  content: string;
} {
  if (presentation.kind === "text") {
    return messageBody({ text: presentation.text, format: presentation.format });
  }
  return {
    msgType: "interactive",
    content: JSON.stringify({
      schema: "2.0",
      config: { summary: { content: presentation.title } },
      header: {
        title: { tag: "plain_text", content: presentation.title },
        template: "blue",
      },
      body: {
        elements: [
          { tag: "markdown", content: presentation.body },
          { tag: "hr" },
          {
            tag: "column_set",
            flex_mode: "none",
            horizontal_spacing: "8px",
            columns: [
              feedbackColumn("👍", "positive", presentation.responseId),
              feedbackColumn("👎", "negative", presentation.responseId),
            ],
          },
        ],
      },
    }),
  };
}

export class FeishuOpenApi implements FeishuOpenApiPort {
  readonly #transport: FeishuFetch;

  constructor(transport: FeishuFetch = (url, init) => fetch(url, init)) {
    this.#transport = transport;
  }

  async #request(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    accessToken: string,
    body: Record<string, unknown> | null,
  ): Promise<FeishuResponse> {
    const response = await this.#transport(`${OPENAPI_BASE}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${accessToken}`,
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    });
    return await parseResponse(response);
  }

  async sendMessage(input: FeishuMessageSend): Promise<string> {
    const body = messageBody(input.message);
    const response = await this.#request(
      "POST",
      `/im/v1/messages?receive_id_type=${input.receiveIdType}`,
      input.accessToken,
      {
        receive_id: input.receiveId,
        msg_type: body.msgType,
        content: body.content,
      },
    );
    if (response.status !== 200 || response.code !== 0) {
      throw new FeishuDeliveryError(
        "transient",
        describeFailure("Feishu message send", response),
      );
    }
    const messageId = String(response.data.message_id ?? "").trim();
    if (messageId === "") {
      throw new FeishuDeliveryError(
        "transient",
        "Feishu message send returned no message id",
      );
    }
    return messageId;
  }

  async sendFinalizedReply(input: FeishuFinalizedReply): Promise<string> {
    const body = finalizedBody(input.presentation);
    const response = await this.#request(
      "POST",
      `/im/v1/messages/${encodeURIComponent(input.replyToMessageId)}/reply`,
      input.accessToken,
      {
        msg_type: body.msgType,
        content: body.content,
        uuid: input.idempotencyKey,
        reply_in_thread: false,
      },
    );
    if (response.status !== 200 || response.code !== 0) {
      throw new FeishuDeliveryError(
        "transient",
        describeFailure("Feishu finalized reply", response),
      );
    }
    const messageId = String(response.data.message_id ?? "").trim();
    if (messageId === "") {
      throw new FeishuDeliveryError(
        "transient",
        "Feishu finalized reply returned no message id",
      );
    }
    return messageId;
  }

  async uploadFile(input: FeishuFileUpload): Promise<string> {
    const form = new FormData();
    form.append("file_type", "stream");
    form.append("file_name", input.filename);
    form.append(
      "file",
      new Blob([input.data], { type: input.contentType ?? "application/octet-stream" }),
      input.filename,
    );
    const parsed = await this.#binaryTransport(
      `${OPENAPI_BASE}/im/v1/files`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${input.accessToken}` },
        body: form,
      },
      () => {
        throw new FeishuDeliveryError("transient", "Feishu file upload timed out");
      },
      (response) => parseResponse(response),
    );
    ensureOk("Feishu file upload", parsed);
    const fileKey = String(parsed.data.file_key ?? "").trim();
    if (fileKey === "") {
      throw new Error("Feishu file upload returned no file key");
    }
    return fileKey;
  }

  async sendFileMessage(input: FeishuFileMessageSend): Promise<string> {
    const response = await this.#request(
      "POST",
      `/im/v1/messages?receive_id_type=${input.receiveIdType}`,
      input.accessToken,
      {
        receive_id: input.receiveId,
        msg_type: "file",
        content: JSON.stringify({ file_key: input.fileKey }),
      },
    );
    ensureOk("Feishu file send", response);
    const messageId = String(response.data.message_id ?? "").trim();
    if (messageId === "") {
      throw new Error("Feishu file send returned no message id");
    }
    return messageId;
  }

  async downloadMessageResource(
    input: FeishuMessageResourceDownload,
  ): Promise<InboundMedia> {
    const resourceType = input.kind === "image" ? "image" : "file";
    const path = `/im/v1/messages/${encodeURIComponent(input.messageId)}` +
      `/resources/${encodeURIComponent(input.fileKey)}?type=${resourceType}`;
    return await this.#binaryTransport(
      `${OPENAPI_BASE}${path}`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${input.accessToken}` },
      },
      () => {
        throw new InboundMediaError({ stage: "download_bytes", reason: "timeout" });
      },
      async (response) => {
        if (!response.ok) {
          throw new InboundMediaError({
            stage: "download_bytes",
            reason: "http_error",
            status: response.status,
          });
        }
        const bytes = await readCappedBytes(response, MAX_RESOURCE_BYTES);
        return {
          mime: declaredMime(response.headers.get("content-type")),
          bytes,
        };
      },
    );
  }

  async #binaryTransport<T>(
    url: string,
    init: RequestInit,
    onTimeout: () => never,
    consume: (response: Response) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), BINARY_TIMEOUT_MS);
    try {
      const response = await this.#transport(url, { ...init, signal: controller.signal });
      return await consume(response);
    } catch (error) {
      if (controller.signal.aborted) onTimeout();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async addReaction(input: FeishuReactionAdd): Promise<string> {
    const response = await this.#request(
      "POST",
      `/im/v1/messages/${encodeURIComponent(input.messageId)}/reactions`,
      input.accessToken,
      { reaction_type: { emoji_type: input.emojiType } },
    );
    ensureOk("Feishu reaction", response);
    const reactionId = String(response.data.reaction_id ?? "").trim();
    if (reactionId === "") {
      throw new Error("Feishu reaction returned no reaction id");
    }
    return reactionId;
  }

  async findOwnReaction(input: FeishuReactionLookup): Promise<string | null> {
    let pageToken = "";
    do {
      const query = new URLSearchParams({
        reaction_type: input.emojiType,
        page_size: "50",
      });
      if (pageToken !== "") query.set("page_token", pageToken);
      const response = await this.#request(
        "GET",
        `/im/v1/messages/${encodeURIComponent(input.messageId)}/reactions?${query.toString()}`,
        input.accessToken,
        null,
      );
      ensureOk("Feishu reaction lookup", response);
      const items = Array.isArray(response.data.items) ? response.data.items : [];
      for (const item of items) {
        if (!isRecord(item) || !isRecord(item.operator)) continue;
        if (
          String(item.operator.operator_type ?? "") !== "app" ||
          String(item.operator.operator_id ?? "") !== input.appId
        ) {
          continue;
        }
        const reactionId = String(item.reaction_id ?? "").trim();
        if (reactionId !== "") return reactionId;
      }
      if (response.data.has_more !== true) return null;
      const nextPageToken = String(response.data.page_token ?? "").trim();
      if (nextPageToken === "" || nextPageToken === pageToken) return null;
      pageToken = nextPageToken;
    } while (true);
  }

  async removeReaction(input: FeishuReactionRemove): Promise<void> {
    const response = await this.#request(
      "DELETE",
      `/im/v1/messages/${encodeURIComponent(input.messageId)}/reactions/${
        encodeURIComponent(input.reactionId)
      }`,
      input.accessToken,
      null,
    );
    if (
      response.status === 404 || response.code === 230011
    ) {
      return;
    }
    ensureOk("Feishu reaction removal", response);
  }

  async createCard(input: FeishuCardCreate): Promise<string> {
    const response = await this.#request(
      "POST",
      "/cardkit/v1/cards",
      input.accessToken,
      {
        type: "card_json",
        data: streamingCardJson(input),
      },
    );
    ensureOk("Feishu streaming card creation", response);
    const cardId = String(response.data.card_id ?? "").trim();
    if (cardId === "") {
      throw new Error("Feishu streaming card creation returned no card id");
    }
    return cardId;
  }

  async deliverCard(input: FeishuCardDeliver): Promise<string> {
    const response = await this.#request(
      "POST",
      `/im/v1/messages?receive_id_type=${input.receiveIdType}`,
      input.accessToken,
      {
        receive_id: input.receiveId,
        msg_type: "interactive",
        content: JSON.stringify({
          type: "card",
          data: { card_id: input.cardId },
        }),
      },
    );
    ensureOk("Feishu streaming card delivery", response);
    const messageId = String(response.data.message_id ?? "").trim();
    if (messageId === "") {
      throw new Error("Feishu streaming card delivery returned no message id");
    }
    return messageId;
  }

  async updateCardContent(input: FeishuCardContentUpdate): Promise<void> {
    const response = await this.#request(
      "PUT",
      `/cardkit/v1/cards/${encodeURIComponent(input.cardId)}/elements/${
        encodeURIComponent(input.contentKey)
      }/content`,
      input.accessToken,
      {
        content: input.content,
        sequence: input.sequence,
        uuid: input.operationId,
      },
    );
    ensureOk("Feishu streaming card update", response);
  }

  async finishCard(input: FeishuCardFinish): Promise<void> {
    // Closing streaming_mode stops the typing indicator and pins the final
    // summary; CardKit requires the settings write to carry the next
    // sequence in the same monotonic series as the content updates.
    const summary = [...input.content.trim()].slice(0, FINAL_SUMMARY_MAX)
      .join("");
    const response = await this.#request(
      "PATCH",
      `/cardkit/v1/cards/${encodeURIComponent(input.cardId)}/settings`,
      input.accessToken,
      {
        settings: JSON.stringify({
          config: {
            streaming_mode: false,
            summary: { content: summary === "" ? STREAMING_SUMMARY : summary },
          },
        }),
        sequence: input.sequence,
        uuid: input.operationId,
      },
    );
    ensureOk("Feishu streaming card finalization", response);
  }
}

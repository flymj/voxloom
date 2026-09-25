import { createHash } from "node:crypto";

import type {
  AcceptFeedback,
  AcceptInbound,
  ChannelAdapter,
  ChannelCapabilities,
  ChannelHealth,
  FinalizedSend,
  InboundMedia,
  InboundMediaRequest,
  MessageTarget,
  OutboundFileSend,
  SendReceipt,
  StreamStart,
  StreamUpdate,
} from "../contracts.ts";
import { ChannelReactionError, ChannelSendError } from "../contracts.ts";
import { InboundMediaError } from "../../media/inbound-media-error.ts";
import type { ChannelConnection, OutboundMessage } from "../../domain.ts";
import type { CredentialStore } from "../../secrets/credential-store.ts";
import { redactSensitiveText } from "../../secrets/credential-store.ts";
import {
  FeishuOpenApi,
  FeishuDeliveryError,
  FeishuOpenApiError,
  fetchFeishuTenantToken,
  type FeishuOpenApiPort,
  type FeishuTenantToken,
  type FeishuTenantTokenInput,
} from "./openapi.ts";
import {
  defaultFeishuClientFactory,
  type FeishuClientFactory,
  type FeishuWsClient,
} from "./transport.ts";
import { normalizeFeishuEvent, normalizeFeishuFeedback } from "./payload.ts";

// Tenant tokens report their own expiry (default 7200s); refresh with a
// margin so an in-flight call never rides a token that lapses mid-request.
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1_000;

export type FeishuTokenFetcher = (
  input: FeishuTenantTokenInput,
) => Promise<FeishuTenantToken>;

interface HealthSink {
  (connectionId: string, health: ChannelHealth): void;
}

export interface FeishuAdapterOptions {
  // The credential store's DingTalk accessor is provider-agnostic under the
  // hood: it resolves whatever secretRef the connection carries.
  credentials: Pick<CredentialStore, "getDingTalkSecret">;
  acceptInbound: AcceptInbound;
  acceptFeedback?: AcceptFeedback;
  openApi?: FeishuOpenApiPort;
  clientFactory?: FeishuClientFactory;
  tokenFetcher?: FeishuTokenFetcher;
  now?: () => number;
  onHealth?: HealthSink;
}

interface ConnectionState {
  connection: ChannelConnection;
  client: FeishuWsClient;
  appSecret: string;
}

interface CachedToken {
  value: string;
  expiresAt: number;
}

interface StreamState {
  cardId: string;
  sequence: number;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class FeishuAdapter implements ChannelAdapter {
  readonly #credentials: Pick<CredentialStore, "getDingTalkSecret">;
  readonly #acceptInbound: AcceptInbound;
  readonly #acceptFeedback: AcceptFeedback;
  readonly #openApi: FeishuOpenApiPort;
  readonly #clientFactory: FeishuClientFactory;
  readonly #tokenFetcher: FeishuTokenFetcher;
  readonly #now: () => number;
  readonly #onHealth: HealthSink | undefined;
  readonly #connections = new Map<string, ConnectionState>();
  readonly #tokens = new Map<string, CachedToken>();
  readonly #health = new Map<string, ChannelHealth>();
  // Feishu reactions are removed by reaction_id, so the id from react() is
  // retained per inbound message until removeReaction() consumes it.
  readonly #reactions = new Map<string, string>();
  // CardKit updates address a card_id with a monotonic sequence; both live
  // only in memory, so a stream that spans a process restart falls back to
  // the dispatcher's plain-message recovery path.
  readonly #streams = new Map<string, StreamState>();

  constructor(options: FeishuAdapterOptions) {
    this.#credentials = options.credentials;
    this.#acceptInbound = options.acceptInbound;
    this.#acceptFeedback = options.acceptFeedback ?? (async () => ({
      inboxId: "feedback-unhandled",
      duplicate: false,
    }));
    this.#openApi = options.openApi ?? new FeishuOpenApi();
    this.#clientFactory = options.clientFactory ?? defaultFeishuClientFactory;
    this.#tokenFetcher = options.tokenFetcher ?? fetchFeishuTenantToken;
    this.#now = options.now ?? Date.now;
    this.#onHealth = options.onHealth;
  }

  async connect(connection: ChannelConnection): Promise<void> {
    if (connection.provider !== "feishu") {
      throw new Error(`unsupported channel provider ${connection.provider}`);
    }
    if (this.#connections.has(connection.connectionId)) {
      throw new Error(`Feishu connection ${connection.connectionId} is already connected`);
    }
    for (const state of this.#connections.values()) {
      if (state.connection.clientId === connection.clientId) {
        throw new Error(`Feishu App ID ${connection.clientId} already has a live client`);
      }
    }

    const credential = this.#credentials.getDingTalkSecret(connection.secretRef);
    if (credential.generation !== connection.secretGeneration) {
      throw new Error(
        `Feishu credential generation mismatch for ${connection.connectionId}`,
      );
    }
    const appSecret = credential.value;
    this.#setHealth(connection.connectionId, "connecting", "");
    let state: ConnectionState | null = null;
    try {
      const client = this.#clientFactory(
        connection,
        appSecret,
        async (data) => {
          const event = normalizeFeishuEvent(
            connection.connectionId,
            data,
            this.#now(),
          );
          await this.#acceptInbound(event);
        },
        async (data) => {
          const event = normalizeFeishuFeedback(
            connection.connectionId,
            data,
            this.#now(),
          );
          await this.#acceptFeedback(event);
        },
      );
      state = { connection, client, appSecret };
      this.#connections.set(connection.connectionId, state);
      await client.start();
      this.#setHealth(connection.connectionId, "ready", "");
    } catch (error) {
      const detail =
        state === null
          ? redactSensitiveText(errorText(error), [appSecret])
          : this.#redactError(error, state);
      this.#setHealth(connection.connectionId, "degraded", detail);
      throw new Error(detail);
    }
  }

  async disconnect(connectionId: string): Promise<void> {
    const state = this.#connections.get(connectionId);
    if (state !== undefined) state.client.close();
    this.#connections.delete(connectionId);
    this.#tokens.delete(connectionId);
    this.#setHealth(connectionId, "stopped", "");
  }

  health(connectionId: string): ChannelHealth {
    const state = this.#connections.get(connectionId);
    if (state !== undefined) {
      const connectionState = state.client.state();
      if (connectionState === "connected") {
        return { state: "ready", detail: "", updatedAt: this.#now() };
      }
      if (connectionState === "connecting" || connectionState === "reconnecting") {
        return {
          state: "connecting",
          detail: connectionState === "reconnecting" ? "reconnecting" : "",
          updatedAt: this.#now(),
        };
      }
      if (connectionState === "failed") {
        return {
          state: "degraded",
          detail: "long connection failed",
          updatedAt: this.#now(),
        };
      }
    }
    return (
      this.#health.get(connectionId) ?? {
        state: "stopped",
        detail: "",
        updatedAt: this.#now(),
      }
    );
  }

  capabilities(connectionId: string): ChannelCapabilities {
    const connection = this.#connections.get(connectionId)?.connection;
    const templateId =
      connection?.streamingCardTemplateId?.trim() || "feishu-inline-v1";
    return {
      reaction: (connection?.reactionEmoji?.trim() ?? "") !== "",
      streamingMessage: true,
      directSend: true,
      nativeReply: connection !== undefined,
      finalizedResultCard: connection !== undefined,
      feedbackActions: connection !== undefined,
      templateRevision: connection === undefined ? null : templateId,
      templateDigest: connection === undefined
        ? null
        : templateDigest(templateId, connection.streamingCardContentKey),
    };
  }

  async react(target: MessageTarget): Promise<string> {
    const state = this.#activeState(target.connectionId);
    const emojiType = this.#reactionEmoji(state);
    const accessToken = await this.#accessToken(target.connectionId, state);
    const key = this.#reactionKey(
      target.connectionId,
      target.inboundTransportEventId,
    );
    try {
      const existing = await this.#openApi.findOwnReaction({
        accessToken,
        messageId: target.inboundTransportEventId,
        emojiType,
        appId: state.connection.clientId,
      });
      if (existing !== null) {
        this.#reactions.set(key, existing);
        return existing;
      }
    } catch (error) {
      // Reaction lookup requires a read scope that older installations may
      // not yet grant. A normal create can still proceed with write access.
      if (
        !(error instanceof FeishuOpenApiError) ||
        error.classification !== "permission_denied"
      ) {
        throw new Error(this.#redactError(error, state, [accessToken]));
      }
    }
    try {
      const reactionId = await this.#openApi.addReaction({
        accessToken,
        messageId: target.inboundTransportEventId,
        emojiType,
      });
      this.#reactions.set(key, reactionId);
      return reactionId;
    } catch (error) {
      const outcome =
        error instanceof FeishuOpenApiError &&
          error.classification !== "transient"
          ? "not_applied"
          : "unknown";
      try {
        const recovered = await this.#openApi.findOwnReaction({
          accessToken,
          messageId: target.inboundTransportEventId,
          emojiType,
          appId: state.connection.clientId,
        });
        if (recovered !== null) {
          this.#reactions.set(key, recovered);
          return recovered;
        }
      } catch {
        // The caller preserves an unknown outcome as requested so terminal
        // cleanup can query again after the provider recovers.
      }
      throw new ChannelReactionError(
        outcome,
        this.#redactError(error, state, [accessToken]),
      );
    }
  }

  async removeReaction(
    target: MessageTarget,
    reactionReceipt?: string,
  ): Promise<void> {
    const state = this.#activeState(target.connectionId);
    const key = this.#reactionKey(
      target.connectionId,
      target.inboundTransportEventId,
    );
    const accessToken = await this.#accessToken(target.connectionId, state);
    try {
      const reactionId = reactionReceipt?.trim() || this.#reactions.get(key) ||
        await this.#openApi.findOwnReaction({
          accessToken,
          messageId: target.inboundTransportEventId,
          emojiType: this.#reactionEmoji(state),
          appId: state.connection.clientId,
        });
      if (reactionId === null) return;
      await this.#openApi.removeReaction({
        accessToken,
        messageId: target.inboundTransportEventId,
        reactionId,
      });
      this.#reactions.delete(key);
    } catch (error) {
      throw new Error(this.#redactError(error, state, [accessToken]));
    }
  }

  async startStream(input: StreamStart): Promise<void> {
    const state = this.#activeState(input.target.connectionId);
    const configuredTemplateId =
      state.connection.streamingCardTemplateId?.trim() || null;
    if (configuredTemplateId === null) {
      throw new Error(
        `Feishu connection ${input.target.connectionId} has no streaming card template`,
      );
    }
    if (
      input.templateId !== configuredTemplateId ||
      input.contentKey !== state.connection.streamingCardContentKey
    ) {
      throw new Error(
        `Feishu streaming card configuration mismatch for ${input.target.connectionId}`,
      );
    }
    const accessToken = await this.#accessToken(input.target.connectionId, state);
    try {
      const cardId = await this.#openApi.createCard({
        accessToken,
        contentKey: input.contentKey,
        content: input.content,
        title: input.title,
        responseId: input.streamId,
        feedbackEnabled: input.feedbackEnabled,
      });
      // Feishu p2p chats carry a chat_id too, so group and direct delivery
      // share the chat_id addressing path.
      await this.#openApi.deliverCard({
        accessToken,
        receiveId: input.target.conversationId,
        receiveIdType: "chat_id",
        cardId,
      });
      this.#streams.set(input.streamId, { cardId, sequence: 0 });
    } catch (error) {
      throw new Error(this.#redactError(error, state, [accessToken]));
    }
  }

  async updateStream(input: StreamUpdate): Promise<void> {
    const state = this.#activeState(input.connectionId);
    const stream = this.#streams.get(input.streamId);
    if (stream === undefined) {
      throw new Error(`Feishu streaming card ${input.streamId} is not active`);
    }
    const accessToken = await this.#accessToken(input.connectionId, state);
    try {
      stream.sequence += 1;
      await this.#openApi.updateCardContent({
        accessToken,
        cardId: stream.cardId,
        contentKey: input.contentKey,
        content: input.content,
        sequence: stream.sequence,
        operationId: input.operationId,
      });
      if (!input.final) return;
      stream.sequence += 1;
      await this.#openApi.finishCard({
        accessToken,
        cardId: stream.cardId,
        content: input.error ? "生成失败" : input.content,
        sequence: stream.sequence,
        operationId: `${input.operationId}-final`,
      });
      this.#streams.delete(input.streamId);
    } catch (error) {
      throw new Error(this.#redactError(error, state, [accessToken]));
    }
  }

  async send(target: MessageTarget, message: OutboundMessage): Promise<SendReceipt> {
    const state = this.#activeState(target.connectionId);
    const accessToken = await this.#accessToken(target.connectionId, state);
    try {
      const providerMessageId = await this.#openApi.sendMessage({
        accessToken,
        receiveId:
          target.addressing === "originator"
            ? target.senderId
            : target.conversationId,
        receiveIdType:
          target.addressing === "originator" ? "open_id" : "chat_id",
        message,
      });
      return { providerMessageId, mode: "proactive" };
    } catch (error) {
      const detail = this.#redactError(error, state, [accessToken]);
      throw new ChannelSendError(
        error instanceof FeishuDeliveryError
          ? error.classification
          : "transient",
        detail,
      );
    }
  }

  async sendFinalized(input: FinalizedSend): Promise<SendReceipt> {
    const state = this.#activeState(input.target.connectionId);
    const accessToken = await this.#accessToken(input.target.connectionId, state);
    try {
      const providerMessageId = await this.#openApi.sendFinalizedReply({
        accessToken,
        replyToMessageId: input.replyToMessageId,
        idempotencyKey: input.idempotencyKey,
        presentation: input.presentation,
      });
      return { providerMessageId, mode: "native_reply" };
    } catch (error) {
      throw new ChannelSendError(
        error instanceof FeishuDeliveryError ? error.classification : "transient",
        this.#redactError(error, state, [accessToken]),
      );
    }
  }

  async fetchInboundMedia(input: InboundMediaRequest): Promise<InboundMedia> {
    const state = this.#activeState(input.connectionId);
    const messageId = input.messageId?.trim() ?? "";
    if (messageId === "") {
      // Feishu resolves message resources relative to the originating
      // message; a download code alone cannot be exchanged.
      throw new InboundMediaError({ stage: "adapter", reason: "unavailable" });
    }
    const accessToken = await this.#accessToken(input.connectionId, state);
    try {
      const media = await this.#openApi.downloadMessageResource({
        accessToken,
        messageId,
        fileKey: input.downloadCode,
        kind: input.kind,
      });
      if (input.kind === "image" && !media.mime.startsWith("image/")) {
        throw new InboundMediaError({
          stage: "download_bytes",
          reason: "unsupported_format",
        });
      }
      return media;
    } catch (error) {
      if (error instanceof InboundMediaError) throw error;
      throw new InboundMediaError({ stage: "download_bytes", reason: "network" });
    }
  }

  async sendFile(input: OutboundFileSend): Promise<SendReceipt> {
    const state = this.#activeState(input.target.connectionId);
    const accessToken = await this.#accessToken(input.target.connectionId, state);
    try {
      const fileKey = await this.#openApi.uploadFile({
        accessToken,
        filename: input.filename,
        data: input.data,
        contentType: input.contentType,
      });
      const providerMessageId = await this.#openApi.sendFileMessage({
        accessToken,
        receiveId:
          input.target.addressing === "originator"
            ? input.target.senderId
            : input.target.conversationId,
        receiveIdType:
          input.target.addressing === "originator" ? "open_id" : "chat_id",
        fileKey,
      });
      return { providerMessageId, mode: "proactive" };
    } catch (error) {
      const detail = this.#redactError(error, state, [accessToken]);
      const classification = error instanceof FeishuDeliveryError
        ? error.classification
        : error instanceof FeishuOpenApiError
          ? error.classification === "transient" ? "transient" : "permanent"
          : "transient";
      throw new ChannelSendError(classification, detail);
    }
  }

  #activeState(connectionId: string): ConnectionState {
    const state = this.#connections.get(connectionId);
    if (state === undefined) {
      throw new Error(`Feishu connection ${connectionId} is not active`);
    }
    return state;
  }

  #reactionKey(connectionId: string, messageId: string): string {
    return `${connectionId}:${messageId}`;
  }

  #reactionEmoji(state: ConnectionState): string {
    const emoji = state.connection.reactionEmoji?.trim() ?? "";
    if (emoji === "") {
      throw new Error(
        `Feishu connection ${state.connection.connectionId} has no reaction emoji configured`,
      );
    }
    return emoji;
  }

  async #accessToken(
    connectionId: string,
    state: ConnectionState,
  ): Promise<string> {
    const cached = this.#tokens.get(connectionId);
    if (cached !== undefined && this.#now() < cached.expiresAt) return cached.value;
    let token: FeishuTenantToken;
    try {
      token = await this.#tokenFetcher({
        appId: state.connection.clientId,
        appSecret: state.appSecret,
      });
    } catch (error) {
      throw new Error(this.#redactError(error, state));
    }
    const value = token.value.trim();
    if (value === "") throw new Error("Feishu tenant token is unavailable");
    this.#tokens.set(connectionId, {
      value,
      expiresAt:
        this.#now() +
        Math.max(token.expiresInSeconds * 1_000 - TOKEN_REFRESH_MARGIN_MS, 60_000),
    });
    return value;
  }

  #setHealth(
    connectionId: string,
    state: ChannelHealth["state"],
    detail: string,
  ): void {
    const health = {
      state,
      detail: redactSensitiveText(detail, []),
      updatedAt: this.#now(),
    };
    this.#health.set(connectionId, health);
    this.#onHealth?.(connectionId, health);
  }

  #redactError(
    error: unknown,
    state: ConnectionState,
    additional: readonly string[] = [],
  ): string {
    return redactSensitiveText(errorText(error), [
      state.appSecret,
      ...additional,
    ]);
  }
}

function templateDigest(templateId: string, contentKey: string): string {
  return `sha256:${createHash("sha256").update(`${templateId}\0${contentKey}`).digest("hex")}`;
}

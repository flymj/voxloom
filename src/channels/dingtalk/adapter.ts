import {
  DWClient,
  EventAck,
  TOPIC_ROBOT,
  type DWClientDownStream,
} from "dingtalk-stream";
import { createHash } from "node:crypto";
import { InboundMediaError } from "../../media/inbound-media-error.ts";

import type {
  AcceptInbound,
  AcceptFeedback,
  ChannelAdapter,
  ChannelCapabilities,
  ChannelHealth,
  FinalizedSend,
  InboundMedia,
  MessageTarget,
  SendReceipt,
  StreamStart,
  StreamUpdate,
} from "../contracts.ts";
import { ChannelSendError } from "../contracts.ts";
import type { ChannelConnection, OutboundMessage } from "../../domain.ts";
import type { CredentialStore } from "../../secrets/credential-store.ts";
import {
  installRedactingConsole,
  redactSensitiveText,
} from "../../secrets/credential-store.ts";
import {
  DingTalkOpenApi,
  DingTalkDeliveryError,
  type DingTalkOpenApiPort,
} from "./openapi.ts";
import {
  fetchDingTalkAccessToken,
  type DingTalkAccessTokenInput,
} from "./ipv4-transport.ts";
import {
  fetchDingTalkMessageFile,
  type MessageFileFetcher,
} from "./media.ts";
import { normalizeDingTalkCallback } from "./payload.ts";
import { normalizeDingTalkFeedback } from "./payload.ts";

const TOKEN_CACHE_MS = 90 * 60 * 1_000;
export const DINGTALK_CARD_CALLBACK_TOPIC = "/v1.0/card/instances/callback";

export interface DingTalkStreamFrame {
  headers: { messageId: string };
  data: string;
}

export interface DingTalkStreamClient {
  connected: boolean;
  reconnecting: boolean;
  registerCallbackListener(
    topic: string,
    callback: (frame: DingTalkStreamFrame) => void | Promise<void>,
  ): this;
  registerAllEventListener(
    callback: () =>
      | { status: "SUCCESS" | "LATER" }
      | Promise<{ status: "SUCCESS" | "LATER" }>,
  ): this;
  connect(): Promise<void>;
  disconnect(): void;
  socketCallBackResponse(messageId: string, body: unknown): void;
  getAccessToken(): Promise<unknown>;
}

export type DingTalkClientFactory = (
  connection: ChannelConnection,
  clientSecret: string,
) => DingTalkStreamClient;

export type AccessTokenFetcher = (
  input: DingTalkAccessTokenInput,
) => Promise<string>;

interface HealthSink {
  (connectionId: string, health: ChannelHealth): void;
}

export interface DingTalkAdapterOptions {
  credentials: Pick<CredentialStore, "getDingTalkSecret">;
  acceptInbound: AcceptInbound;
  acceptFeedback?: AcceptFeedback;
  openApi?: DingTalkOpenApiPort;
  clientFactory?: DingTalkClientFactory;
  // OpenAPI access tokens go through the IPv4-pinned transport by default
  // (see ipv4-transport.ts); the stream SDK token endpoint is legacy and
  // cannot be pinned.
  accessTokenFetcher?: AccessTokenFetcher;
  messageFileFetcher?: MessageFileFetcher;
  now?: () => number;
  onHealth?: HealthSink;
  /** Enable only after the configured template has been published and verified. */
  finalizedCardsEnabled?: boolean;
}

interface ConnectionState {
  connection: ChannelConnection;
  client: DingTalkStreamClient;
  clientSecret: string;
}

interface CachedToken {
  value: string;
  expiresAt: number;
}

function defaultClientFactory(
  connection: ChannelConnection,
  clientSecret: string,
): DingTalkStreamClient {
  installRedactingConsole([clientSecret]);
  return new DWClient({
    clientId: connection.clientId,
    clientSecret,
    autoReconnect: true,
    debug: false,
    maxPendingCallbackHandlers: 20,
    maxPendingEventHandlers: 20,
  } as unknown as ConstructorParameters<typeof DWClient>[0]) as unknown as DingTalkStreamClient;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class DingTalkAdapter implements ChannelAdapter {
  readonly #credentials: Pick<CredentialStore, "getDingTalkSecret">;
  readonly #acceptInbound: AcceptInbound;
  readonly #acceptFeedback: AcceptFeedback;
  readonly #openApi: DingTalkOpenApiPort;
  readonly #clientFactory: DingTalkClientFactory;
  readonly #accessTokenFetcher: AccessTokenFetcher;
  readonly #messageFileFetcher: MessageFileFetcher;
  readonly #now: () => number;
  readonly #onHealth: HealthSink | undefined;
  readonly #finalizedCardsEnabled: boolean;
  readonly #connections = new Map<string, ConnectionState>();
  readonly #tokens = new Map<string, CachedToken>();
  readonly #health = new Map<string, ChannelHealth>();

  constructor(options: DingTalkAdapterOptions) {
    this.#credentials = options.credentials;
    this.#acceptInbound = options.acceptInbound;
    this.#acceptFeedback = options.acceptFeedback ?? (async () => ({
      inboxId: "feedback-unhandled",
      duplicate: false,
    }));
    this.#openApi = options.openApi ?? new DingTalkOpenApi();
    this.#clientFactory = options.clientFactory ?? defaultClientFactory;
    this.#accessTokenFetcher = options.accessTokenFetcher ?? fetchDingTalkAccessToken;
    this.#messageFileFetcher = options.messageFileFetcher ?? fetchDingTalkMessageFile;
    this.#now = options.now ?? Date.now;
    this.#onHealth = options.onHealth;
    this.#finalizedCardsEnabled = options.finalizedCardsEnabled ?? false;
  }

  async connect(connection: ChannelConnection): Promise<void> {
    if (connection.provider !== "dingtalk") {
      throw new Error(`unsupported channel provider ${connection.provider}`);
    }
    if (this.#connections.has(connection.connectionId)) {
      throw new Error(`DingTalk connection ${connection.connectionId} is already connected`);
    }
    for (const state of this.#connections.values()) {
      if (state.connection.clientId === connection.clientId) {
        throw new Error(`DingTalk ClientID ${connection.clientId} already has a live client`);
      }
    }

    const credential = this.#credentials.getDingTalkSecret(connection.secretRef);
    if (credential.generation !== connection.secretGeneration) {
      throw new Error(
        `DingTalk credential generation mismatch for ${connection.connectionId}`,
      );
    }
    const clientSecret = credential.value;
    this.#setHealth(connection.connectionId, "connecting", "");
    let state: ConnectionState | null = null;
    try {
      const client = this.#clientFactory(connection, clientSecret);
      state = { connection, client, clientSecret };
      this.#connections.set(connection.connectionId, state);
      client.registerCallbackListener(TOPIC_ROBOT, async (frame) => {
        const normalized = normalizeDingTalkCallback(
          connection.connectionId,
          frame.data,
          this.#now(),
          { robotCode: connection.robotCode, clientId: connection.clientId },
        );
        const accepted = await this.#acceptInbound(normalized.event);
        if (!accepted.duplicate && normalized.mediaDiagnostic !== undefined) {
          try {
            console.info(JSON.stringify({
              kind: "dingtalk_inbound_media",
              inboxId: accepted.inboxId,
              connectionId: connection.connectionId,
              ...normalized.mediaDiagnostic,
            }));
          } catch {
            // Diagnostics must never interfere with acknowledging durable intake.
          }
        }
        client.socketCallBackResponse(frame.headers.messageId, {
          accepted: true,
          duplicate: accepted.duplicate,
        });
      });
      client.registerCallbackListener(DINGTALK_CARD_CALLBACK_TOPIC, async (frame) => {
        const feedback = normalizeDingTalkFeedback(
          connection.connectionId,
          frame.headers.messageId,
          frame.data,
          this.#now(),
        );
        const accepted = await this.#acceptFeedback(feedback);
        client.socketCallBackResponse(frame.headers.messageId, {
          accepted: true,
          duplicate: accepted.duplicate,
        });
      });
      client.registerAllEventListener(() => ({ status: EventAck.SUCCESS }));
      await client.connect();
      this.#setHealth(connection.connectionId, "ready", "");
    } catch (error) {
      const detail =
        state === null
          ? redactSensitiveText(errorText(error), [clientSecret])
          : this.#redactError(error, state);
      this.#setHealth(connection.connectionId, "degraded", detail);
      throw new Error(detail);
    }
  }

  async disconnect(connectionId: string): Promise<void> {
    const state = this.#connections.get(connectionId);
    if (state !== undefined) state.client.disconnect();
    this.#connections.delete(connectionId);
    this.#tokens.delete(connectionId);
    this.#setHealth(connectionId, "stopped", "");
  }

  health(connectionId: string): ChannelHealth {
    const state = this.#connections.get(connectionId);
    if (state !== undefined) {
      if (state.client.connected) {
        return { state: "ready", detail: "", updatedAt: this.#now() };
      }
      if (state.client.reconnecting) {
        return { state: "connecting", detail: "reconnecting", updatedAt: this.#now() };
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

  async fetchInboundMedia(input: {
    connectionId: string;
    downloadCode: string;
  }): Promise<InboundMedia> {
    const download = this.#openApi.downloadMessageFile;
    if (download === undefined) {
      throw new InboundMediaError({ stage: "adapter", reason: "unavailable" });
    }
    const state = this.#activeState(input.connectionId);
    const accessToken = await this.#accessToken(input.connectionId, state);
    let url: string;
    try {
      url = await download.call(this.#openApi, {
        accessToken,
        robotCode: state.connection.robotCode,
        downloadCode: input.downloadCode,
      });
    } catch (error) {
      if (error instanceof InboundMediaError) throw error;
      throw new Error(this.#redactError(error, state, [accessToken]));
    }
    return this.#messageFileFetcher(url);
  }

  capabilities(connectionId: string): ChannelCapabilities {
    const connection = this.#connections.get(connectionId)?.connection;
    const templateId = connection?.codingCardTemplateId ??
      connection?.streamingCardTemplateId ?? null;
    return {
      reaction: (connection?.reactionEmoji?.trim() ?? "") !== "",
      streamingMessage: true,
      directSend: true,
      nativeReply: false,
      finalizedResultCard: templateId !== null && this.#finalizedCardsEnabled,
      feedbackActions: templateId !== null && this.#finalizedCardsEnabled,
      templateRevision: templateId,
      templateDigest: templateId === null || connection === undefined
        ? null
        : templateDigest(templateId, connection.streamingCardContentKey),
    };
  }

  async react(target: MessageTarget): Promise<void> {
    const state = this.#activeState(target.connectionId);
    const emoji = this.#reactionEmoji(state);
    const accessToken = await this.#accessToken(target.connectionId, state);
    try {
      await this.#openApi.replyEmotion({
        accessToken,
        robotCode: state.connection.robotCode,
        conversationId: target.conversationId,
        messageId: target.inboundTransportEventId,
        emoji,
      });
    } catch (error) {
      throw new Error(this.#redactError(error, state, [accessToken]));
    }
  }

  async removeReaction(target: MessageTarget): Promise<void> {
    const state = this.#activeState(target.connectionId);
    const emoji = this.#reactionEmoji(state);
    const accessToken = await this.#accessToken(target.connectionId, state);
    try {
      await this.#openApi.recallEmotion({
        accessToken,
        robotCode: state.connection.robotCode,
        conversationId: target.conversationId,
        messageId: target.inboundTransportEventId,
        emoji,
      });
    } catch (error) {
      throw new Error(this.#redactError(error, state, [accessToken]));
    }
  }

  async startStream(input: StreamStart): Promise<void> {
    const state = this.#activeState(input.target.connectionId);
    const allowedTemplateIds = new Set([
      state.connection.streamingCardTemplateId,
      state.connection.codingCardTemplateId,
    ].filter((templateId): templateId is string => typeof templateId === "string"));
    if (allowedTemplateIds.size === 0) {
      throw new Error(
        `DingTalk connection ${input.target.connectionId} has no streaming card template`,
      );
    }
    if (
      !allowedTemplateIds.has(input.templateId) ||
      input.contentKey !== state.connection.streamingCardContentKey
    ) {
      throw new Error(
        `DingTalk streaming card configuration mismatch for ${input.target.connectionId}`,
      );
    }
    const accessToken = await this.#accessToken(input.target.connectionId, state);
    try {
      await this.#openApi.createStream({
        accessToken,
        robotCode: state.connection.robotCode,
        conversationId: input.target.conversationId,
        conversationKind: input.target.conversationKind,
        senderId: input.target.senderId,
        streamId: input.streamId,
        templateId: input.templateId,
        contentKey: input.contentKey,
        content: input.content,
        title: input.title,
        feedbackEnabled: input.feedbackEnabled,
        generationMeta: input.generationMeta ?? "",
      });
    } catch (error) {
      throw new Error(this.#redactError(error, state, [accessToken]));
    }
  }

  async updateStream(input: StreamUpdate): Promise<void> {
    const state = this.#activeState(input.connectionId);
    const accessToken = await this.#accessToken(input.connectionId, state);
    try {
      await this.#openApi.updateStream({ accessToken, ...input });
    } catch (error) {
      throw new Error(this.#redactError(error, state, [accessToken]));
    }
  }

  async send(target: MessageTarget, message: OutboundMessage): Promise<SendReceipt> {
    const state = this.#activeState(target.connectionId);
    // The short-lived sessionWebhook has no stable-key delivery contract, so
    // it is validated during normalization but deliberately not retained or
    // used. Proactive delivery is durable and at-least-once: Runtime work is
    // never repeated solely because this network send must be retried.
    const accessToken = await this.#accessToken(target.connectionId, state);
    try {
      const providerMessageId =
        target.conversationKind === "direct"
          ? await this.#openApi.sendDirect({
              accessToken,
              robotCode: state.connection.robotCode,
              senderId: target.senderId,
              message,
            })
          : await this.#openApi.sendGroup({
              accessToken,
              robotCode: state.connection.robotCode,
              conversationId: target.conversationId,
              message,
            });
      return { providerMessageId, mode: "proactive" };
    } catch (error) {
      const detail = this.#redactError(error, state, [accessToken]);
      throw new ChannelSendError(
        error instanceof DingTalkDeliveryError
          ? error.classification
          : "transient",
        detail,
      );
    }
  }

  async sendFinalized(input: FinalizedSend): Promise<SendReceipt> {
    const state = this.#activeState(input.target.connectionId);
    const templateId = input.presentation.kind === "result_card"
      ? state.connection.codingCardTemplateId ??
        state.connection.streamingCardTemplateId
      : state.connection.streamingCardTemplateId;
    const preferText =
      templateId === null ||
      !this.#finalizedCardsEnabled;
    if (preferText) {
      const message = input.presentation.kind === "text"
        ? { format: input.presentation.format, text: input.presentation.text }
        : {
            format: "markdown" as const,
            text: `## ${input.presentation.title}\n\n${input.presentation.body}`,
          };
      try {
        return await this.send(input.target, message);
      } catch (error) {
        if (
          templateId === null ||
          !(error instanceof ChannelSendError) ||
          error.classification !== "permanent"
        ) throw error;
      }
    }
    if (templateId === null) {
      throw new ChannelSendError("permanent", "DingTalk card template is not configured");
    }
    const accessToken = await this.#accessToken(input.target.connectionId, state);
    try {
      const providerMessageId = await this.#openApi.sendFinalizedCard({
        accessToken,
        robotCode: state.connection.robotCode,
        conversationId: input.target.conversationId,
        conversationKind: input.target.conversationKind,
        senderId: input.target.senderId,
        responseId: input.idempotencyKey,
        templateId,
        contentKey: state.connection.streamingCardContentKey,
        presentation: input.presentation,
      });
      return { providerMessageId, mode: "proactive" };
    } catch (error) {
      throw new ChannelSendError(
        error instanceof DingTalkDeliveryError ? error.classification : "transient",
        this.#redactError(error, state, [accessToken]),
      );
    }
  }

  #activeState(connectionId: string): ConnectionState {
    const state = this.#connections.get(connectionId);
    if (state === undefined) {
      throw new Error(`DingTalk connection ${connectionId} is not active`);
    }
    return state;
  }

  #reactionEmoji(state: ConnectionState): string {
    const emoji = state.connection.reactionEmoji?.trim() ?? "";
    if (emoji === "") {
      throw new Error(
        `DingTalk connection ${state.connection.connectionId} has no reaction emoji configured`,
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
    let value: string;
    try {
      value = (await this.#accessTokenFetcher({
        clientId: state.connection.clientId,
        clientSecret: state.clientSecret,
      })).trim();
    } catch (error) {
      throw new Error(this.#redactError(error, state));
    }
    if (value === "") throw new Error("DingTalk access token is unavailable");
    this.#tokens.set(connectionId, {
      value,
      expiresAt: this.#now() + TOKEN_CACHE_MS,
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
      state.clientSecret,
      ...additional,
    ]);
  }
}

function templateDigest(templateId: string, contentKey: string): string {
  return `sha256:${createHash("sha256").update(`${templateId}\0${contentKey}`).digest("hex")}`;
}

// Compile-time conformance check for the official SDK shape. Keeping this in
// the provider folder prevents SDK types from escaping into application code.
const _officialFrame: DingTalkStreamFrame | null = null as DWClientDownStream | null;
void _officialFrame;

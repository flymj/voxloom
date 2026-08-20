import {
  DWClient,
  EventAck,
  TOPIC_ROBOT,
  type DWClientDownStream,
} from "dingtalk-stream";

import type {
  AcceptInbound,
  ChannelAdapter,
  ChannelHealth,
  SendReceipt,
  SendTarget,
} from "../contracts.ts";
import type { ChannelConnection, OutboundMessage } from "../../domain.ts";
import type { CredentialStore } from "../../secrets/credential-store.ts";
import { redact } from "../../secrets/credential-store.ts";
import {
  DingTalkOpenApi,
  type DingTalkOpenApiPort,
} from "./openapi.ts";
import {
  normalizeDingTalkCallback,
  type ReplyCapability,
} from "./payload.ts";

const TOKEN_CACHE_MS = 90 * 60 * 1_000;
const REPLY_EXPIRY_SAFETY_MS = 5_000;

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

export type DingTalkFetch = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => Promise<Response>;

interface HealthSink {
  (connectionId: string, health: ChannelHealth): void;
}

export interface DingTalkAdapterOptions {
  credentials: Pick<CredentialStore, "getDingTalkSecret">;
  acceptInbound: AcceptInbound;
  openApi?: DingTalkOpenApiPort;
  clientFactory?: DingTalkClientFactory;
  fetcher?: DingTalkFetch;
  now?: () => number;
  onHealth?: HealthSink;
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
  return new DWClient({
    clientId: connection.clientId,
    clientSecret,
    autoReconnect: true,
    debug: false,
    maxPendingCallbackHandlers: 20,
    maxPendingEventHandlers: 20,
  }) as unknown as DingTalkStreamClient;
}

function capabilityKey(
  connectionId: string,
  transportEventId: string,
): string {
  return `${connectionId}\u0000${transportEventId}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function trustedReplyUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (
      url.protocol === "https:" &&
      (url.hostname === "api.dingtalk.com" || url.hostname === "oapi.dingtalk.com")
    );
  } catch {
    return false;
  }
}

function replyBody(message: OutboundMessage): Record<string, unknown> {
  return message.format === "markdown"
    ? { msgtype: "markdown", markdown: { title: "VoxLoom", text: message.text } }
    : { msgtype: "text", text: { content: message.text } };
}

export class DingTalkAdapter implements ChannelAdapter {
  readonly #credentials: Pick<CredentialStore, "getDingTalkSecret">;
  readonly #acceptInbound: AcceptInbound;
  readonly #openApi: DingTalkOpenApiPort;
  readonly #clientFactory: DingTalkClientFactory;
  readonly #fetcher: DingTalkFetch;
  readonly #now: () => number;
  readonly #onHealth: HealthSink | undefined;
  readonly #connections = new Map<string, ConnectionState>();
  readonly #capabilities = new Map<string, ReplyCapability>();
  readonly #tokens = new Map<string, CachedToken>();
  readonly #health = new Map<string, ChannelHealth>();

  constructor(options: DingTalkAdapterOptions) {
    this.#credentials = options.credentials;
    this.#acceptInbound = options.acceptInbound;
    this.#openApi = options.openApi ?? new DingTalkOpenApi();
    this.#clientFactory = options.clientFactory ?? defaultClientFactory;
    this.#fetcher = options.fetcher ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#onHealth = options.onHealth;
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
    const client = this.#clientFactory(connection, clientSecret);
    const state = { connection, client, clientSecret };
    this.#connections.set(connection.connectionId, state);
    client.registerCallbackListener(TOPIC_ROBOT, async (frame) => {
      const normalized = normalizeDingTalkCallback(
        connection.connectionId,
        frame.data,
        this.#now(),
      );
      const accepted = await this.#acceptInbound(normalized.event);
      if (normalized.replyCapability !== null) {
        this.#capabilities.set(
          capabilityKey(connection.connectionId, normalized.event.transportEventId),
          normalized.replyCapability,
        );
      }
      client.socketCallBackResponse(frame.headers.messageId, {
        accepted: true,
        duplicate: accepted.duplicate,
      });
    });
    client.registerAllEventListener(() => ({ status: EventAck.SUCCESS }));

    try {
      await client.connect();
      this.#setHealth(connection.connectionId, "ready", "");
    } catch (error) {
      this.#setHealth(
        connection.connectionId,
        "degraded",
        this.#redactError(error, state),
      );
      throw new Error(this.#redactError(error, state));
    }
  }

  async disconnect(connectionId: string): Promise<void> {
    const state = this.#connections.get(connectionId);
    if (state !== undefined) state.client.disconnect();
    this.#connections.delete(connectionId);
    this.#tokens.delete(connectionId);
    for (const key of this.#capabilities.keys()) {
      if (key.startsWith(`${connectionId}\u0000`)) this.#capabilities.delete(key);
    }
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

  async send(target: SendTarget, message: OutboundMessage): Promise<SendReceipt> {
    const state = this.#connections.get(target.connectionId);
    if (state === undefined) {
      throw new Error(`DingTalk connection ${target.connectionId} is not active`);
    }
    const key = capabilityKey(target.connectionId, target.inboundTransportEventId);
    const capability = this.#capabilities.get(key);
    if (capability !== undefined) {
      if (this.#now() < capability.expiresAt - REPLY_EXPIRY_SAFETY_MS) {
        if (!trustedReplyUrl(capability.url)) {
          this.#capabilities.delete(key);
          throw new Error("untrusted DingTalk sessionWebhook");
        }
        try {
          const response = await this.#fetcher(capability.url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(replyBody(message)),
            redirect: "error",
          });
          if (!response.ok) {
            throw new Error(`DingTalk reply failed with status ${response.status}`);
          }
          return {
            providerMessageId: `reply:${target.inboundTransportEventId}`,
            mode: "reply_capability",
          };
        } catch (error) {
          throw new Error(this.#redactError(error, state, [capability.url]));
        }
      }
      this.#capabilities.delete(key);
    }

    const accessToken = await this.#accessToken(target.connectionId, state);
    try {
      const providerMessageId = await this.#openApi.sendGroup({
        accessToken,
        robotCode: state.connection.robotCode,
        conversationId: target.conversationId,
        message,
      });
      return { providerMessageId, mode: "proactive" };
    } catch (error) {
      throw new Error(this.#redactError(error, state, [accessToken]));
    }
  }

  async #accessToken(
    connectionId: string,
    state: ConnectionState,
  ): Promise<string> {
    const cached = this.#tokens.get(connectionId);
    if (cached !== undefined && this.#now() < cached.expiresAt) return cached.value;
    let value: string;
    try {
      value = String(await state.client.getAccessToken()).trim();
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
    const health = { state, detail, updatedAt: this.#now() };
    this.#health.set(connectionId, health);
    this.#onHealth?.(connectionId, health);
  }

  #redactError(
    error: unknown,
    state: ConnectionState,
    additional: readonly string[] = [],
  ): string {
    return String(
      redact(errorText(error), [state.clientSecret, ...additional]),
    );
  }
}

// Compile-time conformance check for the official SDK shape. Keeping this in
// the provider folder prevents SDK types from escaping into application code.
const _officialFrame: DingTalkStreamFrame | null = null as DWClientDownStream | null;
void _officialFrame;

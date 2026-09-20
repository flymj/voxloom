import { createHash } from "node:crypto";

import type {
  AcceptFeedback,
  AcceptInbound,
  ChannelAdapter,
  ChannelCapabilities,
  ChannelHealth,
  FinalizedSend,
  MessageTarget,
  SendReceipt,
  StreamStart,
  StreamUpdate,
} from "../contracts.ts";
import { ChannelReactionError, ChannelSendError } from "../contracts.ts";
import {
  channelConnectionIdentity,
  normalizePzoneBaseUrl,
  pzoneCursorScope,
  type ChannelConnection,
  type OutboundMessage,
} from "../../domain.ts";
import type { CredentialStore } from "../../secrets/credential-store.ts";
import {
  PzoneApiError,
  PzoneBotClient,
  type PzoneBotEvent,
  type PzoneFeedPage,
  type PzoneReplyInput,
  type PzoneReplyResult,
  type PzoneRoomEvent,
  type PzoneRoomMessageInput,
  type PzoneRoomMessageResult,
  type PzoneStreamApplyResult,
  type PzoneStreamChunk,
} from "./client.ts";
import {
  normalizePzoneEvent,
  normalizePzoneFeedEntry,
  normalizePzoneRoomMessage,
  roomIdOf,
} from "./payload.ts";

const EVENT_PAGE_SIZE = 200;
const FEED_PAGE_SIZE = 100;
const EVENT_CURSOR_SCOPE = "events";
const FEED_CURSOR_SCOPE = "feed";
const ROOM_CURSOR_SCOPE = "rooms";
const DEFAULT_KEEPALIVE_MS = 30_000;

export interface PzoneCursorPort {
  getChannelCursor(connectionId: string, scope: string): number | null;
  setChannelCursor(connectionId: string, scope: string, value: number): void;
}

export interface PzoneBotClientPort {
  backlog(cursor: number): Promise<PzoneBotEvent[]>;
  feed(cursor: number, limit?: number): Promise<PzoneFeedPage>;
  reply(input: PzoneReplyInput): Promise<PzoneReplyResult>;
  stream(postId: string, chunk: PzoneStreamChunk): Promise<PzoneStreamApplyResult>;
  markSeen(postId: string): Promise<void>;
  roomBacklog(cursor: number): Promise<PzoneRoomEvent[]>;
  sendRoomMessage(input: PzoneRoomMessageInput): Promise<PzoneRoomMessageResult>;
  streamRoomMessage(messageId: string, chunk: PzoneStreamChunk): Promise<PzoneStreamApplyResult>;
}

export type PzoneClientFactory = (input: {
  baseUrl: string;
  token: string;
}) => PzoneBotClientPort;

interface HealthSink {
  (connectionId: string, health: ChannelHealth): void;
}

export interface PzoneAdapterOptions {
  credentials: Pick<CredentialStore, "getDingTalkSecret">;
  acceptInbound: AcceptInbound;
  acceptFeedback?: AcceptFeedback;
  cursors: PzoneCursorPort;
  clientFactory?: PzoneClientFactory;
  now?: () => number;
  onHealth?: HealthSink;
  pollIntervalMs?: number;
  keepaliveMs?: number;
}

interface ConnectionState {
  connection: ChannelConnection;
  client: PzoneBotClientPort;
  botHandle: string;
  eventCursorScope: string;
  feedCursorScope: string;
  roomCursorScope: string;
  eventCursor: number;
  feedCursor: number;
  roomCursor: number;
  stopped: boolean;
  waitTimer: ReturnType<typeof setTimeout> | null;
  waitResolve: (() => void) | null;
  loop: Promise<void>;
}

interface StreamState {
  kind: "post" | "room";
  id: string;
  connectionId: string;
  target: MessageTarget;
  sequences: Map<string, number>;
  next: number;
  body: string;
  dead: boolean;
  remoteFinalized: boolean;
  keepaliveFailures: number;
  lastActivityAt: number;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sendClassification(status: number): "transient" | "permanent" {
  return status >= 500 || status === 429 ? "transient" : "permanent";
}

function sendError(error: unknown): ChannelSendError {
  if (error instanceof ChannelSendError) return error;
  if (error instanceof PzoneApiError) {
    return new ChannelSendError(
      sendClassification(error.status),
      error.message,
    );
  }
  return new ChannelSendError("transient", errorText(error));
}

function presentationText(input: FinalizedSend): string {
  const presentation = input.presentation;
  if (presentation.kind === "text") return presentation.text;
  return `${presentation.title}\n\n${presentation.body}`;
}

function replyParentId(target: MessageTarget): string {
  // Proactive messages have no inbound provider post. Reply to the existing
  // thread root, retaining the local delivery identity only for idempotency.
  return target.replyToMessageId === null
    ? target.conversationId
    : target.replyToMessageId ?? target.inboundTransportEventId;
}

// Polls the PZone bot gateway: directed events drive invitations, the plaza
// feed observes published posts, and room events carry private direct and
// group chats; every cursor advances only after the inbox accepted the mapped
// event, and inbox deduplicates a post that both plaza channels deliver.
export class PzoneAdapter implements ChannelAdapter {
  readonly #credentials: Pick<CredentialStore, "getDingTalkSecret">;
  readonly #acceptInbound: AcceptInbound;
  readonly #acceptFeedback: AcceptFeedback;
  readonly #cursors: PzoneCursorPort;
  readonly #clientFactory: PzoneClientFactory;
  readonly #now: () => number;
  readonly #onHealth: HealthSink | undefined;
  readonly #pollIntervalMs: number;
  readonly #keepaliveMs: number;
  readonly #connections = new Map<string, ConnectionState>();
  readonly #health = new Map<string, ChannelHealth>();
  readonly #streams = new Map<string, StreamState>();

  constructor(options: PzoneAdapterOptions) {
    this.#credentials = options.credentials;
    this.#acceptInbound = options.acceptInbound;
    this.#acceptFeedback = options.acceptFeedback ?? (async () => ({
      inboxId: "feedback-unhandled",
      duplicate: false,
    }));
    this.#cursors = options.cursors;
    this.#clientFactory = options.clientFactory ??
      ((input) => new PzoneBotClient(input));
    this.#now = options.now ?? Date.now;
    this.#onHealth = options.onHealth;
    this.#pollIntervalMs = options.pollIntervalMs ?? 5_000;
    this.#keepaliveMs = options.keepaliveMs ?? DEFAULT_KEEPALIVE_MS;
  }

  async connect(connection: ChannelConnection): Promise<void> {
    if (connection.provider !== "pzone") {
      throw new Error(`unsupported channel provider ${connection.provider}`);
    }
    if (this.#connections.has(connection.connectionId)) {
      throw new Error(
        `PZone connection ${connection.connectionId} is already connected`,
      );
    }
    const baseUrl = normalizePzoneBaseUrl(connection.clientId);
    for (const state of this.#connections.values()) {
      if (channelConnectionIdentity(state.connection) === channelConnectionIdentity(connection)) {
        throw new Error(
          `PZone bot ${connection.robotCode} already has a live client at ${baseUrl}`,
        );
      }
    }
    const credential = this.#credentials.getDingTalkSecret(connection.secretRef);
    if (credential.generation !== connection.secretGeneration) {
      throw new Error(
        `PZone credential generation mismatch for ${connection.connectionId}`,
      );
    }
    const botHandle = connection.robotCode.trim();
    if (botHandle === "") {
      throw new Error(
        `PZone connection ${connection.connectionId} needs the bot handle in robotCode`,
      );
    }
    const eventCursorScope = pzoneCursorScope(baseUrl, botHandle, EVENT_CURSOR_SCOPE);
    const feedCursorScope = pzoneCursorScope(baseUrl, botHandle, FEED_CURSOR_SCOPE);
    const roomCursorScope = pzoneCursorScope(baseUrl, botHandle, ROOM_CURSOR_SCOPE);
    this.#setHealth(connection.connectionId, "connecting", "");
    const state: ConnectionState = {
      connection,
      client: this.#clientFactory({ baseUrl, token: credential.value }),
      botHandle,
      eventCursorScope,
      feedCursorScope,
      roomCursorScope,
      eventCursor: this.#cursors.getChannelCursor(
        connection.connectionId,
        eventCursorScope,
      ) ?? 0,
      feedCursor: this.#cursors.getChannelCursor(
        connection.connectionId,
        feedCursorScope,
      ) ?? 0,
      roomCursor: this.#cursors.getChannelCursor(
        connection.connectionId,
        roomCursorScope,
      ) ?? 0,
      stopped: false,
      waitTimer: null,
      waitResolve: null,
      loop: Promise.resolve(),
    };
    this.#connections.set(connection.connectionId, state);
    state.loop = this.#run(state);
  }

  async disconnect(connectionId: string): Promise<void> {
    const state = this.#connections.get(connectionId);
    if (state === undefined) return;
    state.stopped = true;
    if (state.waitTimer !== null) clearTimeout(state.waitTimer);
    state.waitResolve?.();
    await state.loop;
    this.#connections.delete(connectionId);
    for (const [streamId, stream] of [...this.#streams]) {
      if (stream.connectionId === connectionId) this.#streams.delete(streamId);
    }
    this.#setHealth(connectionId, "stopped", "");
  }

  // One directed-event page, one feed page and one room-event page; the poll
  // loop calls this on every interval and recovery paths can call it directly.
  async pollOnce(connectionId: string): Promise<void> {
    const state = this.#connections.get(connectionId);
    if (state === undefined) {
      throw new Error(`PZone connection ${connectionId} is not active`);
    }
    let pollError: unknown = null;
    try {
      await this.#pollEvents(state);
      await this.#pollFeed(state);
      await this.#pollRooms(state);
    } catch (error) {
      pollError = error;
    }
    await this.#keepaliveIdleStreams(state);
    if (pollError !== null) throw pollError;
    this.#setHealth(connectionId, "ready", "");
  }

  async #run(state: ConnectionState): Promise<void> {
    const connectionId = state.connection.connectionId;
    while (!state.stopped) {
      await this.#wait(state);
      if (state.stopped) return;
      try {
        await this.pollOnce(connectionId);
        this.#setHealth(connectionId, "ready", "");
      } catch (error) {
        this.#setHealth(connectionId, "degraded", errorText(error));
      }
    }
  }

  #wait(state: ConnectionState): Promise<void> {
    return new Promise((resolve) => {
      state.waitResolve = resolve;
      state.waitTimer = setTimeout(() => {
        state.waitTimer = null;
        state.waitResolve = null;
        resolve();
      }, this.#pollIntervalMs);
    });
  }

  async #pollEvents(state: ConnectionState): Promise<void> {
    const connectionId = state.connection.connectionId;
    for (;;) {
      const events = await state.client.backlog(state.eventCursor);
      for (const event of events) {
        await this.#acceptInbound(
          normalizePzoneEvent(connectionId, event, this.#now()),
        );
        state.eventCursor = event.sequence;
        this.#cursors.setChannelCursor(
          connectionId,
          state.eventCursorScope,
          event.sequence,
        );
      }
      if (events.length < EVENT_PAGE_SIZE) return;
    }
  }

  async #pollFeed(state: ConnectionState): Promise<void> {
    const connectionId = state.connection.connectionId;
    for (;;) {
      const page = await state.client.feed(state.feedCursor, FEED_PAGE_SIZE);
      for (const entry of page.entries) {
        if (entry.author.handle === state.botHandle) continue;
        await this.#acceptInbound(
          normalizePzoneFeedEntry(connectionId, entry, state.botHandle, this.#now()),
        );
      }
      if (page.nextCursor !== state.feedCursor) {
        state.feedCursor = page.nextCursor;
        this.#cursors.setChannelCursor(connectionId, state.feedCursorScope, page.nextCursor);
      }
      if (!page.hasMore) return;
    }
  }

  // room_joined only advances the cursor; the first room_message discovers
  // and installs the conversation.
  async #pollRooms(state: ConnectionState): Promise<void> {
    const connectionId = state.connection.connectionId;
    for (;;) {
      const events = await state.client.roomBacklog(state.roomCursor);
      for (const event of events) {
        if (event.type === "room_message") {
          await this.#acceptInbound(
            normalizePzoneRoomMessage(connectionId, event, this.#now()),
          );
        }
        state.roomCursor = event.sequence;
        this.#cursors.setChannelCursor(
          connectionId,
          state.roomCursorScope,
          event.sequence,
        );
      }
      if (events.length < EVENT_PAGE_SIZE) return;
    }
  }

  async #keepaliveIdleStreams(state: ConnectionState): Promise<void> {
    const connectionId = state.connection.connectionId;
    for (const stream of [...this.#streams.values()]) {
      if (stream.connectionId !== connectionId || stream.dead) continue;
      if (this.#now() - stream.lastActivityAt < this.#keepaliveMs) continue;
      stream.next += 1;
      const chunk: PzoneStreamChunk = {
        seq: stream.next,
        content: "",
        full: false,
        final: false,
        error: false,
      };
      try {
        const result = await (stream.kind === "room"
          ? state.client.streamRoomMessage(stream.id, chunk)
          : state.client.stream(stream.id, chunk));
        if (result.applied) {
          stream.lastActivityAt = this.#now();
          stream.keepaliveFailures = 0;
          continue;
        }
        if (result.remoteState === "streaming") {
          if (result.remoteSeq !== undefined) {
            stream.next = Math.max(stream.next, result.remoteSeq);
          }
          stream.lastActivityAt = this.#now();
          stream.keepaliveFailures = 0;
          continue;
        }
        stream.dead = true;
        stream.remoteFinalized = result.remoteState === "published";
      } catch {
        stream.keepaliveFailures += 1;
        if (stream.keepaliveFailures >= 3) stream.dead = true;
        continue;
      }
    }
  }

  capabilities(connectionId: string): ChannelCapabilities {
    if (!this.#connections.has(connectionId)) {
      return {
        reaction: false,
        streamingMessage: false,
        directSend: false,
        nativeReply: false,
        finalizedResultCard: false,
        feedbackActions: false,
        templateRevision: null,
        templateDigest: null,
      };
    }
    return {
      reaction: false,
      streamingMessage: true,
      // Direct rooms are answerable. Originator-addressed proactive sends still land in the source conversation; PZone has no DM channel.
      directSend: true,
      nativeReply: true,
      finalizedResultCard: false,
      feedbackActions: false,
      templateRevision: null,
      templateDigest: null,
    };
  }

  async react(target: MessageTarget): Promise<string | void> {
    const state = this.#state(target.connectionId);
    // Rooms have no seen reaction.
    if (roomIdOf(target.conversationId) !== null) return;
    try {
      await state.client.markSeen(target.inboundTransportEventId);
    } catch (error) {
      throw new ChannelReactionError("unknown", errorText(error));
    }
  }

  async removeReaction(
    _target: MessageTarget,
    _reactionReceipt?: string,
  ): Promise<void> {
    // PZone's seen reaction has no removal endpoint; the marker stays.
  }

  async startStream(input: StreamStart): Promise<void> {
    const state = this.#state(input.target.connectionId);
    const roomId = roomIdOf(input.target.conversationId);
    let stream: StreamState;
    try {
      if (roomId !== null) {
        const result = await state.client.sendRoomMessage({
          roomId,
          body: input.content,
          streaming: true,
          idempotencyKey: input.streamId,
        });
        stream = {
          kind: "room",
          id: result.id,
          connectionId: input.target.connectionId,
          target: input.target,
          sequences: new Map(),
          next: 0,
          body: input.content,
          dead: false,
          remoteFinalized: false,
          keepaliveFailures: 0,
          lastActivityAt: this.#now(),
        };
      } else {
        const result = await state.client.reply({
          rootId: input.target.conversationId,
          parentId: replyParentId(input.target),
          body: input.content,
          streaming: true,
          idempotencyKey: input.streamId,
        });
        stream = {
          kind: "post",
          id: result.id,
          connectionId: input.target.connectionId,
          target: input.target,
          sequences: new Map(),
          next: 0,
          body: input.content,
          dead: false,
          remoteFinalized: false,
          keepaliveFailures: 0,
          lastActivityAt: this.#now(),
        };
      }
    } catch (error) {
      throw sendError(error);
    }
    this.#streams.set(input.streamId, stream);
  }

  async updateStream(input: StreamUpdate): Promise<void> {
    const stream = this.#streams.get(input.streamId);
    if (stream === undefined) {
      throw new ChannelSendError(
        "permanent",
        `unknown PZone stream ${input.streamId}`,
      );
    }
    const state = this.#state(input.connectionId);
    const retry = stream.sequences.has(input.operationId);
    let sequence = stream.sequences.get(input.operationId);
    if (sequence === undefined) {
      stream.next += 1;
      sequence = stream.next;
      stream.sequences.set(input.operationId, sequence);
    }
    if (!retry) {
      stream.body = input.full ? input.content : stream.body + input.content;
    }
    const terminal = input.final || input.error;
    if (!stream.dead) {
      try {
        const sendChunk = (chunk: PzoneStreamChunk) =>
          stream.kind === "room"
            ? state.client.streamRoomMessage(stream.id, chunk)
            : state.client.stream(stream.id, chunk);
        let chunk: PzoneStreamChunk = {
          seq: sequence,
          content: input.content,
          full: input.full,
          final: input.final,
          error: input.error,
        };
        let result = await sendChunk(chunk);
        let sends = 1;
        while (
          !result.applied &&
          result.remoteState === "streaming" &&
          result.remoteSeq !== chunk.seq &&
          sends < 3
        ) {
          // Stale seq (a keepalive chunk advanced the server): resync and
          // re-emit this operation with a fresh seq.
          if (result.remoteSeq !== undefined) {
            stream.next = Math.max(stream.next, result.remoteSeq);
          }
          stream.next += 1;
          sequence = stream.next;
          stream.sequences.set(input.operationId, sequence);
          chunk = { ...chunk, seq: sequence };
          result = await sendChunk(chunk);
          sends += 1;
        }
        // A stale refusal echoing our own seq means the chunk already
        // applied remotely and only the response was lost: never re-emit.
        if (result.applied || result.remoteSeq === chunk.seq) {
          stream.lastActivityAt = this.#now();
          stream.keepaliveFailures = 0;
          if (terminal) this.#streams.delete(input.streamId);
          return;
        }
        stream.dead = true;
        stream.remoteFinalized = result.remoteState === "published";
      } catch (error) {
        throw sendError(error);
      }
    }
    if (terminal) {
      stream.dead = true;
      if (!stream.remoteFinalized) {
        try {
          await this.#fallbackSend(stream);
        } catch (error) {
          // Keep the dead stream so a retry replays the idempotent fallback.
          throw sendError(error);
        }
      }
      this.#streams.delete(input.streamId);
    }
  }

  async #fallbackSend(stream: StreamState): Promise<void> {
    if (stream.body.trim() === "") return;
    await this.#reply(stream.target, stream.body, `${stream.id}:stream-fallback`);
  }

  async send(
    target: MessageTarget,
    message: OutboundMessage,
  ): Promise<SendReceipt> {
    const key = createHash("sha256")
      .update(
        `${target.connectionId}\n${target.conversationId}\n${target.inboundTransportEventId}\n${message.text}`,
      )
      .digest("hex");
    return await this.#reply(target, message.text, key);
  }

  async sendFinalized(input: FinalizedSend): Promise<SendReceipt> {
    return await this.#reply(
      { ...input.target, replyToMessageId: input.replyToMessageId },
      presentationText(input),
      input.idempotencyKey,
    );
  }

  async #reply(
    target: MessageTarget,
    body: string,
    idempotencyKey: string,
  ): Promise<SendReceipt> {
    const state = this.#state(target.connectionId);
    const roomId = roomIdOf(target.conversationId);
    try {
      const result = roomId !== null
        ? await state.client.sendRoomMessage({
          roomId,
          body,
          streaming: false,
          idempotencyKey,
        })
        : await state.client.reply({
          rootId: target.conversationId,
          parentId: replyParentId(target),
          body,
          streaming: false,
          idempotencyKey,
        });
      return { providerMessageId: result.id, mode: "native_reply" };
    } catch (error) {
      throw sendError(error);
    }
  }

  health(connectionId: string): ChannelHealth {
    return (
      this.#health.get(connectionId) ?? {
        state: "stopped",
        detail: "",
        updatedAt: Date.now(),
      }
    );
  }

  #state(connectionId: string): ConnectionState {
    const state = this.#connections.get(connectionId);
    if (state === undefined) {
      throw new ChannelSendError(
        "permanent",
        `PZone connection ${connectionId} is not active`,
      );
    }
    return state;
  }

  #setHealth(
    connectionId: string,
    state: ChannelHealth["state"],
    detail: string,
  ): void {
    const health: ChannelHealth = { state, detail, updatedAt: this.#now() };
    this.#health.set(connectionId, health);
    this.#onHealth?.(connectionId, health);
  }
}

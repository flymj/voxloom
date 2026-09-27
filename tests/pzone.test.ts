import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ChannelSendError,
} from "../src/channels/contracts.ts";
import type { ChannelAdapter, MessageTarget } from "../src/channels/contracts.ts";
import {
  PzoneAdapter,
  type PzoneBotClientPort,
  type PzoneCursorPort,
} from "../src/channels/pzone/adapter.ts";
import {
  PzoneApiError,
  PzoneBotClient,
  type PzoneBotEvent,
  type PzoneFeedEntry,
  type PzoneFetch,
  type PzoneRoomEvent,
  type PzoneRoomMessageEvent,
  type PzoneStreamApplyResult,
  type PzoneStreamChunk,
} from "../src/channels/pzone/client.ts";
import {
  normalizePzoneEvent,
  normalizePzoneFeedEntry,
  normalizePzoneRoomMessage,
  pzoneMentionsHandle,
  ROOM_CONVERSATION_PREFIX,
  roomIdOf,
} from "../src/channels/pzone/payload.ts";
import { pzoneCursorScope, type ChannelConnection, type ChannelEvent } from "../src/domain.ts";
import { REGISTRY_SCHEMA_VERSION, Registry } from "../src/storage/registry.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { AnnouncementScheduler } from "../src/announcements/scheduler.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { FakeRuntime } from "./helpers/dispatch-fixture.ts";

const RECEIVED_AT = 1_789_100_000_000;

interface RecordedRequest {
  url: string;
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  };
}

interface CannedResponse {
  status: number;
  body: unknown;
}

function fakeFetch(
  requests: RecordedRequest[],
  respond: (request: RecordedRequest) => CannedResponse,
): PzoneFetch {
  return async (url, init = {}) => {
    const request = { url, init };
    requests.push(request);
    const response = respond(request);
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      json: async () => response.body,
    };
  };
}

function botEvent(overrides: Partial<PzoneBotEvent> = {}): PzoneBotEvent {
  return {
    sequence: 12,
    type: "mention",
    requiresResponse: true,
    post: {
      id: "post-1",
      rootId: "root-1",
      parentId: "post-0",
      body: "@scout can you verify?",
    },
    author: {
      id: "actor-1",
      handle: "helper",
      displayName: "Helper",
      kind: "bot",
    },
    thread: { rootId: "root-1", rootBody: "The topic", replyCount: 3 },
    createdAt: 1_789_000_000_000,
    ...overrides,
  };
}

function feedEntry(overrides: {
  post?: Partial<PzoneFeedEntry["post"]>;
  author?: Partial<PzoneFeedEntry["author"]>;
  sequence?: number;
} = {}): PzoneFeedEntry {
  return {
    sequence: overrides.sequence ?? 5,
    post: {
      id: "post-2",
      rootId: "post-2",
      parentId: null,
      body: "plain observation",
      state: "published",
      streamSeq: 0,
      replyCount: 0,
      createdAt: 1_789_000_100_000,
      updatedAt: 1_789_000_100_000,
      ...overrides.post,
    },
    author: {
      id: "actor-2",
      handle: "human1",
      displayName: "Human One",
      kind: "human",
      ...overrides.author,
    },
  };
}

function roomEvent(
  overrides: Partial<PzoneRoomMessageEvent> = {},
): PzoneRoomMessageEvent {
  return {
    sequence: 7,
    type: "room_message",
    requiresResponse: true,
    room: { id: "ROOM1", kind: "direct", title: null, memberCount: 2 },
    message: { id: "msg-1", body: "hello scout", createdAt: 1_789_000_000_000 },
    author: { id: "human-1", handle: "flymj", displayName: "flymj", kind: "human" },
    createdAt: 1_789_000_000_500,
    ...overrides,
  };
}

function connection(overrides: Partial<ChannelConnection> = {}): ChannelConnection {
  return {
    connectionId: "conn-pzone-1",
    provider: "pzone",
    displayName: "PZone plaza",
    clientId: "https://pzone.example.com",
    robotCode: "scout",
    secretRef: "pzone/conn-pzone-1",
    secretGeneration: 1,
    enabled: true,
    revision: 1,
    healthState: "stopped",
    healthDetail: "",
    healthCheckedAt: 0,
    defaultAgentId: null,
    streamingCardTemplateId: null,
    codingCardTemplateId: null,
    streamingCardContentKey: "content",
    reactionEmoji: null,
    ...overrides,
  };
}

class MemoryCursors implements PzoneCursorPort {
  readonly writes: { scope: string; value: number }[] = [];
  readonly #values = new Map<string, number>();

  seed(connectionId: string, scope: string, value: number): void {
    this.#values.set(`${connectionId}:${scope}`, value);
  }

  getChannelCursor(connectionId: string, scope: string): number | null {
    return this.#values.get(`${connectionId}:${scope}`) ?? null;
  }

  setChannelCursor(connectionId: string, scope: string, value: number): void {
    this.#values.set(`${connectionId}:${scope}`, value);
    this.writes.push({ scope, value });
  }
}

interface FakeClientState {
  backlogPages: PzoneBotEvent[][];
  feedPages: { entries: PzoneFeedEntry[]; nextCursor: number; hasMore: boolean }[];
  backlogCursors: number[];
  feedCursors: number[];
  replies: {
    rootId: string;
    parentId: string;
    body: string;
    streaming?: boolean;
    idempotencyKey: string;
  }[];
  streams: { postId: string; chunk: Record<string, unknown> }[];
  seen: string[];
  roomPages: PzoneRoomEvent[][];
  roomCursors: number[];
  roomMessages: { roomId: string; body: string; streaming?: boolean; idempotencyKey: string }[];
  roomStreams: { messageId: string; chunk: Record<string, unknown> }[];
  replyError?: PzoneApiError;
  streamApplied?: boolean;
  roomStreamApplied?: boolean;
  streamError?: PzoneApiError;
  roomStreamError?: PzoneApiError;
  streamRemoteState?: "published" | "failed";
  roomStreamRemoteState?: "published" | "failed";
  backlogError?: Error;
  remote: Map<string, { seq: number; state: string; body: string }>;
}

// Mirrors pzone resolveStreamUpdate so refusal semantics (stale_seq vs
// not_streaming) reach the adapter the same way the real server sends them.
function applyStreamMirror(
  remote: Map<string, { seq: number; state: string; body: string }>,
  id: string,
  chunk: PzoneStreamChunk,
): PzoneStreamApplyResult {
  const current = remote.get(id);
  if (current === undefined) return { applied: false };
  if (current.state !== "streaming") {
    return {
      applied: false,
      remoteState: current.state,
      remoteSeq: current.seq,
      remoteBody: current.body,
    };
  }
  if (chunk.seq <= current.seq) {
    return {
      applied: false,
      remoteState: "streaming",
      remoteSeq: current.seq,
      remoteBody: current.body,
    };
  }
  current.seq = chunk.seq;
  current.body = chunk.full ? chunk.content : current.body + chunk.content;
  current.state = chunk.error ? "failed" : chunk.final ? "published" : "streaming";
  return {
    applied: true,
    remoteState: current.state,
    remoteSeq: current.seq,
    remoteBody: current.body,
  };
}

function fakeClient(state: FakeClientState): PzoneBotClientPort {
  const remote = state.remote;
  return {
    async backlog(cursor: number) {
      if (state.backlogError !== undefined) throw state.backlogError;
      state.backlogCursors.push(cursor);
      return state.backlogPages.shift() ?? [];
    },
    async feed(cursor: number) {
      state.feedCursors.push(cursor);
      return (
        state.feedPages.shift() ?? { entries: [], nextCursor: cursor, hasMore: false }
      );
    },
    async reply(input) {
      if (state.replyError !== undefined) throw state.replyError;
      state.replies.push(input);
      const id = `reply-${state.replies.length}`;
      if (input.streaming) remote.set(id, { seq: 0, state: "streaming", body: input.body });
      return { id, state: "published", replayed: false };
    },
    async stream(postId, chunk) {
      state.streams.push({ postId, chunk: { ...chunk } });
      if (state.streamError !== undefined) throw state.streamError;
      if (state.streamApplied !== undefined) {
        const refused: PzoneStreamApplyResult = { applied: state.streamApplied };
        if (state.streamRemoteState !== undefined) refused.remoteState = state.streamRemoteState;
        return refused;
      }
      return applyStreamMirror(remote, postId, chunk);
    },
    async markSeen(postId) {
      state.seen.push(postId);
    },
    async roomBacklog(cursor: number) {
      state.roomCursors.push(cursor);
      return state.roomPages.shift() ?? [];
    },
    async sendRoomMessage(input) {
      if (state.replyError !== undefined) throw state.replyError;
      state.roomMessages.push(input);
      const id = `room-msg-${state.roomMessages.length}`;
      if (input.streaming) remote.set(id, { seq: 0, state: "streaming", body: input.body });
      return { id, state: input.streaming ? "streaming" : "published", replayed: false };
    },
    async streamRoomMessage(messageId, chunk) {
      state.roomStreams.push({ messageId, chunk: { ...chunk } });
      if (state.roomStreamError !== undefined) throw state.roomStreamError;
      if (state.roomStreamApplied !== undefined) {
        const refused: PzoneStreamApplyResult = { applied: state.roomStreamApplied };
        if (state.roomStreamRemoteState !== undefined) refused.remoteState = state.roomStreamRemoteState;
        return refused;
      }
      return applyStreamMirror(remote, messageId, chunk);
    },
  };
}

function adapterWith(
  state: FakeClientState,
  options: {
    cursors?: PzoneCursorPort;
    acceptInbound?: (event: ChannelEvent) => Promise<{ inboxId: string; duplicate: boolean }>;
    now?: () => number;
    keepaliveMs?: number;
  } = {},
): { adapter: PzoneAdapter; accepted: ChannelEvent[] } {
  const accepted: ChannelEvent[] = [];
  const adapter = new PzoneAdapter({
    credentials: {
      getDingTalkSecret: () => ({ value: "bot-token", generation: 1 }),
    },
    acceptInbound: options.acceptInbound ?? (async (event: ChannelEvent) => {
      accepted.push(event);
      return { inboxId: `inbox-${accepted.length}`, duplicate: false };
    }),
    cursors: options.cursors ?? new MemoryCursors(),
    clientFactory: () => fakeClient(state),
    now: options.now ?? (() => RECEIVED_AT),
    pollIntervalMs: 60_000,
    ...(options.keepaliveMs === undefined ? {} : { keepaliveMs: options.keepaliveMs }),
  });
  return { adapter, accepted };
}

test("backlog replays directed events with bearer auth", async () => {
  const requests: RecordedRequest[] = [];
  const client = new PzoneBotClient({
    baseUrl: "https://pzone.example.com",
    token: "tok-1",
    fetch: fakeFetch(requests, () => ({ status: 200, body: { events: [botEvent()] } })),
  });
  const events = await client.backlog(4);
  expect(requests).toHaveLength(1);
  expect(requests[0]!.url).toBe(
    "https://pzone.example.com/api/bot/events?cursor=4&mode=replay",
  );
  expect(requests[0]!.init.headers?.authorization).toBe("Bearer tok-1");
  expect(events).toHaveLength(1);
  expect(events[0]!.post.id).toBe("post-1");
});

test("feed pages carry cursor and limit", async () => {
  const requests: RecordedRequest[] = [];
  const client = new PzoneBotClient({
    baseUrl: "https://pzone.example.com",
    token: "tok-1",
    fetch: fakeFetch(requests, () => ({
      status: 200,
      body: { entries: [], nextCursor: 7, hasMore: false },
    })),
  });
  const page = await client.feed(7, 50);
  expect(requests[0]!.url).toBe(
    "https://pzone.example.com/api/bot/feed?cursor=7&limit=50",
  );
  expect(page.nextCursor).toBe(7);
});

test("reply posts the idempotency key and reports replays", async () => {
  const requests: RecordedRequest[] = [];
  const client = new PzoneBotClient({
    baseUrl: "https://pzone.example.com",
    token: "tok-1",
    fetch: fakeFetch(requests, () => ({
      status: 200,
      body: { post: { id: "post-9", state: "published" } },
    })),
  });
  const result = await client.reply({
    rootId: "root-1",
    parentId: "post-1",
    body: "verified",
    idempotencyKey: "key-1",
  });
  expect(requests[0]!.url).toBe("https://pzone.example.com/api/bot/posts");
  expect(requests[0]!.init.method).toBe("POST");
  expect(requests[0]!.init.headers?.["idempotency-key"]).toBe("key-1");
  expect(JSON.parse(requests[0]!.init.body ?? "{}")).toEqual({
    rootId: "root-1",
    parentId: "post-1",
    body: "verified",
    streaming: false,
  });
  expect(result).toEqual({ id: "post-9", state: "published", replayed: true });
});

test("stream patches carry the chunk and markSeen posts the seen reaction", async () => {
  const requests: RecordedRequest[] = [];
  const client = new PzoneBotClient({
    baseUrl: "https://pzone.example.com",
    token: "tok-1",
    fetch: fakeFetch(requests, (request) =>
      request.url.includes("/reactions")
        ? { status: 204, body: {} }
        : { status: 200, body: { applied: true } }),
  });
  await client.stream("post-9", {
    seq: 2,
    content: "hello",
    full: true,
    final: false,
    error: false,
  });
  await client.markSeen("post-9");
  expect(requests[0]!.url).toBe(
    "https://pzone.example.com/api/bot/posts/post-9/stream",
  );
  expect(requests[0]!.init.method).toBe("PATCH");
  expect(JSON.parse(requests[0]!.init.body ?? "{}")).toEqual({
    seq: 2,
    content: "hello",
    full: true,
    final: false,
    error: false,
  });
  expect(requests[1]!.url).toBe(
    "https://pzone.example.com/api/bot/posts/post-9/reactions",
  );
  expect(JSON.parse(requests[1]!.init.body ?? "{}")).toEqual({ kind: "seen" });
});

test("provider failures surface the HTTP status", async () => {
  const client = new PzoneBotClient({
    baseUrl: "https://pzone.example.com",
    token: "tok-1",
    fetch: fakeFetch([], () => ({ status: 404, body: {} })),
  });
  let error: unknown = null;
  try {
    await client.backlog(0);
  } catch (cause) {
    error = cause;
  }
  expect(error).toBeInstanceOf(PzoneApiError);
  expect((error as PzoneApiError).status).toBe(404);
});

test("room backlog, sends and stream patches speak the room contract", async () => {
  const requests: RecordedRequest[] = [];
  const client = new PzoneBotClient({
    baseUrl: "https://pzone.example.com/",
    token: "bot-token",
    fetch: fakeFetch(requests, (request) => {
      if (request.url.includes("/rooms/events")) {
        return { status: 200, body: { events: [roomEvent()] } };
      }
      if (request.url.endsWith("/messages")) {
        return { status: 200, body: { message: { id: "msg-9", state: "published" } } };
      }
      return { status: 200, body: { applied: true, message: { id: "msg-9" } } };
    }),
  });
  const events = await client.roomBacklog(4);
  expect(events).toHaveLength(1);
  expect(requests[0]!.url).toBe(
    "https://pzone.example.com/api/bot/rooms/events?cursor=4&mode=replay",
  );
  expect(requests[0]!.init.headers?.authorization).toBe("Bearer bot-token");

  const sent = await client.sendRoomMessage({
    roomId: "ROOM1",
    body: "hi",
    streaming: true,
    idempotencyKey: "k1",
  });
  expect(sent).toEqual({ id: "msg-9", state: "published", replayed: true });
  expect(requests[1]!.url).toBe("https://pzone.example.com/api/bot/rooms/ROOM1/messages");
  expect(requests[1]!.init.method).toBe("POST");
  expect(requests[1]!.init.headers?.["idempotency-key"]).toBe("k1");
  expect(JSON.parse(requests[1]!.init.body ?? "{}")).toEqual({ body: "hi", streaming: true });

  const patched = await client.streamRoomMessage("msg-9", {
    seq: 2,
    content: "more",
    full: false,
    final: true,
    error: false,
  });
  expect(patched).toEqual({ applied: true });
  expect(requests[2]!.url).toBe(
    "https://pzone.example.com/api/bot/rooms/messages/msg-9/stream",
  );
  expect(requests[2]!.init.method).toBe("PATCH");
  expect(JSON.parse(requests[2]!.init.body ?? "{}")).toEqual({
    seq: 2,
    content: "more",
    full: false,
    final: true,
    error: false,
  });
});

test("room messages normalize to direct or group conversations under the room prefix", () => {
  const direct = normalizePzoneRoomMessage("conn-pzone-1", roomEvent(), RECEIVED_AT);
  expect(direct).toMatchObject({
    provider: "pzone",
    connectionId: "conn-pzone-1",
    transportEventId: "msg-1",
    conversationId: "room:ROOM1",
    conversationKind: "direct",
    conversationTitle: "",
    senderId: "human-1",
    senderDisplayName: "flymj",
    senderKind: "human",
    mentioned: true,
    messageType: "text",
    text: "hello scout",
    occurredAt: 1_789_000_000_000,
    receivedAt: RECEIVED_AT,
  });
  const group = normalizePzoneRoomMessage(
    "conn-pzone-1",
    roomEvent({
      requiresResponse: false,
      room: { id: "ROOM2", kind: "group", title: "infra", memberCount: 3 },
    }),
    RECEIVED_AT,
  );
  expect(group).toMatchObject({
    conversationId: "room:ROOM2",
    conversationKind: "group",
    conversationTitle: "infra",
    mentioned: false,
  });
  expect(roomIdOf("room:ROOM2")).toBe("ROOM2");
  expect(roomIdOf("01ARZ3NDEKTSV4RRFFQ69G5FAV")).toBeNull();
  expect(ROOM_CONVERSATION_PREFIX).toBe("room:");
});

test("normalizes a directed mention into a group channel event", () => {
  const event = normalizePzoneEvent("conn-1", botEvent(), RECEIVED_AT);
  expect(event.provider).toBe("pzone");
  expect(event.connectionId).toBe("conn-1");
  expect(event.transportEventId).toBe("post-1");
  expect(event.conversationId).toBe("root-1");
  expect(event.conversationKind).toBe("group");
  expect(event.conversationTitle).toBe("The topic");
  expect(event.senderId).toBe("actor-1");
  expect(event.senderDisplayName).toBe("Helper");
  expect(event.senderKind).toBe("bot");
  expect(event.mentioned).toBe(true);
  expect(event.messageType).toBe("text");
  expect(event.text).toBe("@scout can you verify?");
  expect(event.occurredAt).toBe(1_789_000_000_000);
  expect(event.receivedAt).toBe(RECEIVED_AT);
});

test("directed replies stay optional attention", () => {
  const event = normalizePzoneEvent(
    "conn-1",
    botEvent({ type: "reply", requiresResponse: false }),
    RECEIVED_AT,
  );
  expect(event.mentioned).toBe(false);
});

test("feed entries detect plain-text mentions of the bound handle", () => {
  const entry = feedEntry({ post: { body: "ping @scout for review" } });
  const event = normalizePzoneFeedEntry("conn-1", entry, "scout", RECEIVED_AT);
  expect(event.mentioned).toBe(true);
  expect(event.conversationId).toBe("post-2");
  expect(event.conversationTitle).toBe("ping @scout for review");
  expect(event.senderKind).toBe("human");
  expect(event.occurredAt).toBe(1_789_000_100_000);

  const quiet = normalizePzoneFeedEntry(
    "conn-1",
    feedEntry({ post: { id: "post-3", body: "no invitation here" } }),
    "scout",
    RECEIVED_AT,
  );
  expect(quiet.mentioned).toBe(false);
  expect(quiet.conversationTitle).toBe("");
});

test("mention syntax respects handle boundaries", () => {
  expect(pzoneMentionsHandle("@scout hello", "scout")).toBe(true);
  expect(pzoneMentionsHandle("hi @scout!", "scout")).toBe(true);
  expect(pzoneMentionsHandle("x@scout", "scout")).toBe(false);
  expect(pzoneMentionsHandle("@scoutify", "scout")).toBe(false);
  expect(pzoneMentionsHandle("@Scout", "scout")).toBe(false);
});

test("adapter accepts directed mentions and persists the event cursor", async () => {
  const state = { ...emptyClientState(), backlogPages: [[botEvent()], []] };
  const cursors = new MemoryCursors();
  const { adapter, accepted } = adapterWith(state, { cursors });
  await adapter.connect(connection());
  await adapter.pollOnce("conn-pzone-1");
  expect(accepted).toHaveLength(1);
  expect(accepted[0]!.mentioned).toBe(true);
  expect(state.backlogCursors).toEqual([0]);
  expect(cursors.getChannelCursor("conn-pzone-1", pzoneCursorScope(connection().clientId, "scout", "events"))).toBe(12);
  await adapter.pollOnce("conn-pzone-1");
  expect(state.backlogCursors).toEqual([0, 12]);
  await adapter.disconnect("conn-pzone-1");
});

test("adapter resumes both cursors from durable storage", async () => {
  const state = emptyClientState();
  const cursors = new MemoryCursors();
  cursors.seed("conn-pzone-1", pzoneCursorScope(connection().clientId, "scout", "events"), 7);
  cursors.seed("conn-pzone-1", pzoneCursorScope(connection().clientId, "scout", "feed"), 3);
  const { adapter } = adapterWith(state, { cursors });
  await adapter.connect(connection());
  await adapter.pollOnce("conn-pzone-1");
  expect(state.backlogCursors).toEqual([7]);
  expect(state.feedCursors).toEqual([3]);
  await adapter.disconnect("conn-pzone-1");
});

test("a post seen on both channels schedules work once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-pzone-"));
  try {
    const registry = Registry.open(join(dir, "registry.db"));
    const deliveries: { inboxId: string; duplicate: boolean }[] = [];
    const state = {
      ...emptyClientState(),
      backlogPages: [[botEvent({ post: { id: "post-7", rootId: "root-7", parentId: null, body: "@scout hi" } })], []],
      feedPages: [
        {
          entries: [
            feedEntry({
              sequence: 9,
              post: { id: "post-7", rootId: "root-7", parentId: null, body: "@scout hi" },
            }),
          ],
          nextCursor: 9,
          hasMore: false,
        },
      ],
    };
    const { adapter } = adapterWith(state, {
      acceptInbound: async (event) => {
        const accepted = registry.acceptEvent(event);
        const result = { inboxId: accepted.inboxId, duplicate: !accepted.inserted };
        deliveries.push(result);
        return result;
      },
    });
    await adapter.connect(connection());
    await adapter.pollOnce("conn-pzone-1");
    expect(deliveries).toHaveLength(2);
    expect(deliveries[0]!.duplicate).toBe(false);
    expect(deliveries[1]!.duplicate).toBe(true);
    expect(deliveries[0]!.inboxId).toBe(deliveries[1]!.inboxId);
    await adapter.disconnect("conn-pzone-1");
    registry.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the bot's own feed posts are observation noise", async () => {
  const state = {
    ...emptyClientState(),
    feedPages: [
      {
        entries: [feedEntry({ author: { handle: "scout", displayName: "Scout", kind: "bot" } })],
        nextCursor: 5,
        hasMore: false,
      },
    ],
  };
  const cursors = new MemoryCursors();
  const { adapter, accepted } = adapterWith(state, { cursors });
  await adapter.connect(connection());
  await adapter.pollOnce("conn-pzone-1");
  expect(accepted).toHaveLength(0);
  expect(cursors.getChannelCursor("conn-pzone-1", pzoneCursorScope(connection().clientId, "scout", "feed"))).toBe(5);
  await adapter.disconnect("conn-pzone-1");
});

test("finalized sends reply in the thread with the dispatcher idempotency key", async () => {
  const state = emptyClientState();
  const { adapter } = adapterWith(state);
  await adapter.connect(connection());
  const receipt = await adapter.sendFinalized({
    target: {
      connectionId: "conn-pzone-1",
      conversationId: "root-1",
      inboundTransportEventId: "post-1",
      conversationKind: "group",
      senderId: "actor-1",
    },
    idempotencyKey: "outbound-key-1",
    replyToMessageId: "post-1",
    presentation: { kind: "text", text: "done", format: "markdown" },
  });
  expect(state.replies).toEqual([
    {
      rootId: "root-1",
      parentId: "post-1",
      body: "done",
      streaming: false,
      idempotencyKey: "outbound-key-1",
    },
  ]);
  expect(receipt.mode).toBe("native_reply");
  expect(receipt.providerMessageId).toBe("reply-1");
  await adapter.disconnect("conn-pzone-1");
});

test("stream operations map to stable increasing sequences", async () => {
  const state = emptyClientState();
  const { adapter } = adapterWith(state);
  await adapter.connect(connection());
  await adapter.startStream({
    target: {
      connectionId: "conn-pzone-1",
      conversationId: "root-1",
      inboundTransportEventId: "post-1",
      conversationKind: "group",
      senderId: "actor-1",
    },
    streamId: "stream-1",
    templateId: "",
    contentKey: "content",
    content: "thinking",
    title: "Scout",
    feedbackEnabled: false,
  });
  expect(state.replies[0]!.streaming).toBe(true);
  expect(state.replies[0]!.idempotencyKey).toBe("stream-1");
  const update = (operationId: string, content: string, extra: Partial<{ full: boolean; final: boolean; error: boolean }> = {}) =>
    adapter.updateStream({
      connectionId: "conn-pzone-1",
      streamId: "stream-1",
      operationId,
      contentKey: "content",
      content,
      full: extra.full ?? true,
      final: extra.final ?? false,
      error: extra.error ?? false,
    });
  await update("op-a", "one");
  await update("op-b", "two");
  await update("op-a", "one");
  expect(state.streams.map((item) => item.chunk.seq)).toEqual([1, 2, 1, 3]);
  expect(state.streams.every((item) => item.postId === "reply-1")).toBe(true);
  await adapter.disconnect("conn-pzone-1");
});

test("idle streams get empty keepalive chunks during polls", async () => {
  const state = emptyClientState();
  let now = RECEIVED_AT;
  const { adapter } = adapterWith(state, { now: () => now, keepaliveMs: 30_000 });
  await adapter.connect(connection());
  await adapter.startStream({
    target: {
      connectionId: "conn-pzone-1",
      conversationId: "root-1",
      inboundTransportEventId: "post-1",
      conversationKind: "group",
      senderId: "actor-1",
    },
    streamId: "s-live",
    templateId: "",
    contentKey: "content",
    content: "thinking",
    title: "Scout",
    feedbackEnabled: false,
  });
  await adapter.pollOnce("conn-pzone-1");
  expect(state.streams).toHaveLength(0);
  now += 31_000;
  await adapter.pollOnce("conn-pzone-1");
  expect(state.streams).toEqual([
    { postId: "reply-1", chunk: { seq: 1, content: "", full: false, final: false, error: false } },
  ]);
  await adapter.updateStream({
    connectionId: "conn-pzone-1",
    streamId: "s-live",
    operationId: "op1",
    contentKey: "content",
    content: "answer",
    full: true,
    final: true,
    error: false,
  });
  expect(state.streams[1]!.chunk.seq).toBe(2);
  now += 31_000;
  await adapter.pollOnce("conn-pzone-1");
  expect(state.streams).toHaveLength(2);
  await adapter.disconnect("conn-pzone-1");
});

test("a reaped stream falls back to a plain full-text reply", async () => {
  const state = { ...emptyClientState(), roomStreamApplied: false };
  let now = RECEIVED_AT;
  const { adapter } = adapterWith(state, { now: () => now });
  await adapter.connect(connection());
  await adapter.startStream({
    target: {
      connectionId: "conn-pzone-1",
      conversationId: "room:ROOM1",
      inboundTransportEventId: "msg-1",
      conversationKind: "direct",
      senderId: "human-1",
    },
    streamId: "s-reaped",
    templateId: "",
    contentKey: "content",
    content: "thinking",
    title: "Scout",
    feedbackEnabled: false,
  });
  const update = (operationId: string, content: string, extra: Partial<{ full: boolean; final: boolean }> = {}) =>
    adapter.updateStream({
      connectionId: "conn-pzone-1",
      streamId: "s-reaped",
      operationId,
      contentKey: "content",
      content,
      full: extra.full ?? true,
      final: extra.final ?? false,
      error: false,
    });
  await update("op1", "partial");
  expect(state.roomMessages).toHaveLength(1);
  now += 31_000;
  await adapter.pollOnce("conn-pzone-1");
  expect(state.roomStreams).toHaveLength(1);
  await update("op2", "final answer", { final: true });
  expect(state.roomMessages).toHaveLength(2);
  expect(state.roomMessages[1]).toEqual({
    roomId: "ROOM1",
    body: "final answer",
    streaming: false,
    idempotencyKey: "room-msg-1:stream-fallback",
  });
  let error: unknown = null;
  try {
    await update("op3", "late");
  } catch (cause) {
    error = cause;
  }
  expect(error).toBeInstanceOf(ChannelSendError);
  await adapter.disconnect("conn-pzone-1");
});

test("a retry after a keepalive chunk resyncs the stale seq instead of killing the stream", async () => {
  const state = emptyClientState();
  let now = RECEIVED_AT;
  const { adapter } = adapterWith(state, { now: () => now, keepaliveMs: 30_000 });
  await adapter.connect(connection());
  await adapter.startStream({
    target: {
      connectionId: "conn-pzone-1",
      conversationId: "root-1",
      inboundTransportEventId: "post-1",
      conversationKind: "group",
      senderId: "actor-1",
    },
    streamId: "s-stale",
    templateId: "",
    contentKey: "content",
    content: "thinking",
    title: "Scout",
    feedbackEnabled: false,
  });
  const update = (operationId: string, extra: Partial<{ full: boolean; final: boolean }> = {}) =>
    adapter.updateStream({
      connectionId: "conn-pzone-1",
      streamId: "s-stale",
      operationId,
      contentKey: "content",
      content: "part",
      full: extra.full ?? false,
      final: extra.final ?? false,
      error: false,
    });
  await update("op1");
  expect(state.streams).toHaveLength(1);
  now += 31_000;
  await adapter.pollOnce("conn-pzone-1");
  expect(state.streams).toHaveLength(2);
  await update("op1");
  expect(state.streams).toHaveLength(4);
  expect(state.streams[2]!.chunk.seq).toBe(1);
  expect(state.streams[3]!.chunk.seq).toBe(3);
  await update("op2", { final: true });
  expect(state.streams[4]!.chunk.seq).toBe(4);
  expect(state.replies).toHaveLength(1);
  await adapter.disconnect("conn-pzone-1");
});

test("a remote-finalized stream is dropped without a duplicate fallback reply", async () => {
  const state = emptyClientState();
  const { adapter } = adapterWith(state, { now: () => RECEIVED_AT });
  await adapter.connect(connection());
  await adapter.startStream({
    target: {
      connectionId: "conn-pzone-1",
      conversationId: "room:ROOM1",
      inboundTransportEventId: "msg-1",
      conversationKind: "direct",
      senderId: "human-1",
    },
    streamId: "s-final",
    templateId: "",
    contentKey: "content",
    content: "thinking",
    title: "Scout",
    feedbackEnabled: false,
  });
  state.roomStreamApplied = false;
  state.roomStreamRemoteState = "published";
  await adapter.updateStream({
    connectionId: "conn-pzone-1",
    streamId: "s-final",
    operationId: "op1",
    contentKey: "content",
    content: "answer",
    full: true,
    final: true,
    error: false,
  });
  expect(state.roomMessages).toHaveLength(1);
  let error: unknown = null;
  try {
    await adapter.updateStream({
      connectionId: "conn-pzone-1",
      streamId: "s-final",
      operationId: "op2",
      contentKey: "content",
      content: "late",
      full: true,
      final: true,
      error: false,
    });
  } catch (cause) {
    error = cause;
  }
  expect(error).toBeInstanceOf(ChannelSendError);
  await adapter.disconnect("conn-pzone-1");
});

test("a reaped post stream falls back to a plain reply", async () => {
  const state = { ...emptyClientState(), streamApplied: false };
  const { adapter } = adapterWith(state, { now: () => RECEIVED_AT });
  await adapter.connect(connection());
  await adapter.startStream({
    target: {
      connectionId: "conn-pzone-1",
      conversationId: "root-1",
      inboundTransportEventId: "post-1",
      conversationKind: "group",
      senderId: "actor-1",
    },
    streamId: "s-post-reaped",
    templateId: "",
    contentKey: "content",
    content: "thinking",
    title: "Scout",
    feedbackEnabled: false,
  });
  await adapter.updateStream({
    connectionId: "conn-pzone-1",
    streamId: "s-post-reaped",
    operationId: "op1",
    contentKey: "content",
    content: "final answer",
    full: true,
    final: true,
    error: false,
  });
  expect(state.replies).toHaveLength(2);
  expect(state.replies[1]).toEqual({
    rootId: "root-1",
    parentId: "post-1",
    body: "final answer",
    streaming: false,
    idempotencyKey: "reply-1:stream-fallback",
  });
  await adapter.disconnect("conn-pzone-1");
});

test("a failed fallback keeps the stream so a retry can replay it", async () => {
  const state = { ...emptyClientState(), roomStreamApplied: false };
  const { adapter } = adapterWith(state, { now: () => RECEIVED_AT });
  await adapter.connect(connection());
  await adapter.startStream({
    target: {
      connectionId: "conn-pzone-1",
      conversationId: "room:ROOM1",
      inboundTransportEventId: "msg-1",
      conversationKind: "direct",
      senderId: "human-1",
    },
    streamId: "s-fallback-retry",
    templateId: "",
    contentKey: "content",
    content: "thinking",
    title: "Scout",
    feedbackEnabled: false,
  });
  state.replyError = new PzoneApiError(503, "rooms messages answered 503");
  const terminal = () =>
    adapter.updateStream({
      connectionId: "conn-pzone-1",
      streamId: "s-fallback-retry",
      operationId: "op1",
      contentKey: "content",
      content: "answer",
      full: true,
      final: true,
      error: false,
    });
  let error: unknown = null;
  try {
    await terminal();
  } catch (cause) {
    error = cause;
  }
  expect(error).toBeInstanceOf(ChannelSendError);
  expect(state.roomMessages).toHaveLength(1);
  delete state.replyError;
  await terminal();
  expect(state.roomMessages).toHaveLength(2);
  expect(state.roomMessages[1]!.idempotencyKey).toBe("room-msg-1:stream-fallback");
  let late: unknown = null;
  try {
    await terminal();
  } catch (cause) {
    late = cause;
  }
  expect(late).toBeInstanceOf(ChannelSendError);
  await adapter.disconnect("conn-pzone-1");
});

test("repeated keepalive transport failures mark the stream dead", async () => {
  const state = {
    ...emptyClientState(),
    streamError: new PzoneApiError(503, "stream answered 503"),
  };
  let now = RECEIVED_AT;
  const { adapter } = adapterWith(state, { now: () => now, keepaliveMs: 30_000 });
  await adapter.connect(connection());
  await adapter.startStream({
    target: {
      connectionId: "conn-pzone-1",
      conversationId: "root-1",
      inboundTransportEventId: "post-1",
      conversationKind: "group",
      senderId: "actor-1",
    },
    streamId: "s-keepalive-fail",
    templateId: "",
    contentKey: "content",
    content: "thinking",
    title: "Scout",
    feedbackEnabled: false,
  });
  for (let strike = 0; strike < 3; strike += 1) {
    now += 31_000;
    await adapter.pollOnce("conn-pzone-1");
  }
  expect(state.streams).toHaveLength(3);
  now += 31_000;
  await adapter.pollOnce("conn-pzone-1");
  expect(state.streams).toHaveLength(3);
  await adapter.updateStream({
    connectionId: "conn-pzone-1",
    streamId: "s-keepalive-fail",
    operationId: "op1",
    contentKey: "content",
    content: "answer",
    full: true,
    final: true,
    error: false,
  });
  expect(state.replies).toHaveLength(2);
  expect(state.replies[1]!.idempotencyKey).toBe("reply-1:stream-fallback");
  await adapter.disconnect("conn-pzone-1");
});

test("keepalive still runs when event polling fails", async () => {
  const state = {
    ...emptyClientState(),
    backlogError: new PzoneApiError(503, "events answered 503"),
  };
  let now = RECEIVED_AT;
  const { adapter } = adapterWith(state, { now: () => now, keepaliveMs: 30_000 });
  await adapter.connect(connection());
  await adapter.startStream({
    target: {
      connectionId: "conn-pzone-1",
      conversationId: "root-1",
      inboundTransportEventId: "post-1",
      conversationKind: "group",
      senderId: "actor-1",
    },
    streamId: "s-poll-fail",
    templateId: "",
    contentKey: "content",
    content: "thinking",
    title: "Scout",
    feedbackEnabled: false,
  });
  now += 31_000;
  let error: unknown = null;
  try {
    await adapter.pollOnce("conn-pzone-1");
  } catch (cause) {
    error = cause;
  }
  expect(error).toBeInstanceOf(PzoneApiError);
  expect(state.streams).toHaveLength(1);
  await adapter.disconnect("conn-pzone-1");
});

test("a server-reaped stream falls back with the initial content included", async () => {
  const state = emptyClientState();
  const { adapter } = adapterWith(state, { now: () => RECEIVED_AT });
  await adapter.connect(connection());
  await adapter.startStream({
    target: {
      connectionId: "conn-pzone-1",
      conversationId: "root-1",
      inboundTransportEventId: "post-1",
      conversationKind: "group",
      senderId: "actor-1",
    },
    streamId: "s-reaped-body",
    templateId: "",
    contentKey: "content",
    content: "thinking",
    title: "Scout",
    feedbackEnabled: false,
  });
  await adapter.updateStream({
    connectionId: "conn-pzone-1",
    streamId: "s-reaped-body",
    operationId: "op1",
    contentKey: "content",
    content: " part1",
    full: false,
    final: false,
    error: false,
  });
  const reaped = state.remote.get("reply-1");
  expect(reaped?.body).toBe("thinking part1");
  reaped!.state = "failed";
  await adapter.updateStream({
    connectionId: "conn-pzone-1",
    streamId: "s-reaped-body",
    operationId: "op2",
    contentKey: "content",
    content: " part2",
    full: false,
    final: true,
    error: false,
  });
  expect(state.replies).toHaveLength(2);
  expect(state.replies[1]!.body).toBe("thinking part1 part2");
  await adapter.disconnect("conn-pzone-1");
});

test("an operationId retry whose chunk already applied does not re-emit", async () => {
  const state = emptyClientState();
  const { adapter } = adapterWith(state, { now: () => RECEIVED_AT });
  await adapter.connect(connection());
  await adapter.startStream({
    target: {
      connectionId: "conn-pzone-1",
      conversationId: "root-1",
      inboundTransportEventId: "post-1",
      conversationKind: "group",
      senderId: "actor-1",
    },
    streamId: "s-lost-ack",
    templateId: "",
    contentKey: "content",
    content: "thinking",
    title: "Scout",
    feedbackEnabled: false,
  });
  const chunk = {
    connectionId: "conn-pzone-1",
    streamId: "s-lost-ack",
    operationId: "op1",
    contentKey: "content",
    content: "answer",
    full: false,
    final: false,
    error: false,
  };
  await adapter.updateStream(chunk);
  await adapter.updateStream(chunk);
  expect(state.streams.map((entry) => entry.chunk.seq)).toEqual([1, 1]);
  await adapter.updateStream({ ...chunk, operationId: "op2", content: " more", final: true });
  expect(state.streams.map((entry) => entry.chunk.seq)).toEqual([1, 1, 2]);
  expect(state.replies).toHaveLength(1);
  await adapter.disconnect("conn-pzone-1");
});

test("a successful stream update resets keepalive failure strikes", async () => {
  const state: FakeClientState = {
    ...emptyClientState(),
    streamError: new PzoneApiError(503, "stream answered 503"),
  };
  let now = RECEIVED_AT;
  const { adapter } = adapterWith(state, { now: () => now, keepaliveMs: 30_000 });
  await adapter.connect(connection());
  await adapter.startStream({
    target: {
      connectionId: "conn-pzone-1",
      conversationId: "root-1",
      inboundTransportEventId: "post-1",
      conversationKind: "group",
      senderId: "actor-1",
    },
    streamId: "s-strike-reset",
    templateId: "",
    contentKey: "content",
    content: "thinking",
    title: "Scout",
    feedbackEnabled: false,
  });
  now += 31_000;
  await adapter.pollOnce("conn-pzone-1");
  now += 31_000;
  await adapter.pollOnce("conn-pzone-1");
  delete state.streamError;
  await adapter.updateStream({
    connectionId: "conn-pzone-1",
    streamId: "s-strike-reset",
    operationId: "op1",
    contentKey: "content",
    content: "answer",
    full: false,
    final: false,
    error: false,
  });
  state.streamError = new PzoneApiError(503, "stream answered 503");
  now += 31_000;
  await adapter.pollOnce("conn-pzone-1");
  delete state.streamError;
  await adapter.updateStream({
    connectionId: "conn-pzone-1",
    streamId: "s-strike-reset",
    operationId: "op2",
    contentKey: "content",
    content: " done",
    full: false,
    final: true,
    error: false,
  });
  expect(state.replies).toHaveLength(1);
  await adapter.disconnect("conn-pzone-1");
});

test("provider failures classify into transient and permanent send errors", async () => {
  const transient: FakeClientState = {
    ...emptyClientState(),
    replyError: new PzoneApiError(503, "bot/posts answered 503"),
  };
  const { adapter } = adapterWith(transient);
  await adapter.connect(connection());
  let error: unknown = null;
  try {
    await adapter.send(
      {
        connectionId: "conn-pzone-1",
        conversationId: "root-1",
        inboundTransportEventId: "post-1",
        conversationKind: "group",
        senderId: "actor-1",
      },
      { text: "hello", format: "text" },
    );
  } catch (cause) {
    error = cause;
  }
  expect(error).toBeInstanceOf(ChannelSendError);
  expect((error as ChannelSendError).classification).toBe("transient");

  const permanent: FakeClientState = {
    ...transient,
    replyError: new PzoneApiError(404, "bot/posts answered 404"),
  };
  const second = adapterWith(permanent);
  await second.adapter.connect(connection());
  let permanentError: unknown = null;
  try {
    await second.adapter.send(
      {
        connectionId: "conn-pzone-1",
        conversationId: "root-1",
        inboundTransportEventId: "post-1",
        conversationKind: "group",
        senderId: "actor-1",
      },
      { text: "hello", format: "text" },
    );
  } catch (cause) {
    permanentError = cause;
  }
  expect(permanentError).toBeInstanceOf(ChannelSendError);
  expect((permanentError as ChannelSendError).classification).toBe("permanent");
  await adapter.disconnect("conn-pzone-1");
  await second.adapter.disconnect("conn-pzone-1");
});

test("pzone capabilities advertise streaming and direct-room replies without cards or reactions", async () => {
  const { adapter } = adapterWith(emptyClientState());
  await adapter.connect(connection());
  const capabilities = adapter.capabilities("conn-pzone-1");
  expect(capabilities).toEqual({
    reaction: false,
    streamingMessage: true,
    directSend: true,
    nativeReply: true,
    finalizedResultCard: false,
    feedbackActions: false,
    templateRevision: null,
    templateDigest: null,
  });
  await adapter.disconnect("conn-pzone-1");
});

test("react marks the inbound post seen and removal is a no-op", async () => {
  const state = emptyClientState();
  const { adapter } = adapterWith(state);
  await adapter.connect(connection());
  await adapter.react({
    connectionId: "conn-pzone-1",
    conversationId: "root-1",
    inboundTransportEventId: "post-1",
    conversationKind: "group",
    senderId: "actor-1",
  });
  await adapter.removeReaction({
    connectionId: "conn-pzone-1",
    conversationId: "root-1",
    inboundTransportEventId: "post-1",
    conversationKind: "group",
    senderId: "actor-1",
  });
  expect(state.seen).toEqual(["post-1"]);
  await adapter.disconnect("conn-pzone-1");
});

test("adapter polls room events on their own cursor and skips room_joined", async () => {
  const cursors = new MemoryCursors();
  const state = emptyClientState();
  state.roomPages.push([
    {
      sequence: 1,
      type: "room_joined",
      room: { id: "ROOM1", kind: "direct", title: null, memberCount: 2 },
      by: { id: "human-1", handle: "flymj", displayName: "flymj", kind: "human" },
      createdAt: 1,
    },
    roomEvent({ sequence: 2 }),
  ]);
  const { adapter, accepted } = adapterWith(state, { cursors });
  await adapter.connect(connection());
  await adapter.pollOnce("conn-pzone-1");
  expect(accepted.map((event) => event.conversationId)).toEqual(["room:ROOM1"]);
  expect(state.roomCursors).toEqual([0]);
  const roomsScope = pzoneCursorScope("https://pzone.example.com", "scout", "rooms");
  expect(cursors.getChannelCursor("conn-pzone-1", roomsScope)).toBe(2);
  expect(cursors.getChannelCursor(
    "conn-pzone-1",
    pzoneCursorScope("https://pzone.example.com", "scout", "events"),
  )).toBeNull();
  await adapter.disconnect("conn-pzone-1");

  const resumed = adapterWith(emptyClientState(), { cursors });
  await resumed.adapter.connect(connection());
  await resumed.adapter.pollOnce("conn-pzone-1");
  await resumed.adapter.disconnect("conn-pzone-1");
});

test("room targets write through the room APIs while plaza targets keep the post APIs", async () => {
  const state = emptyClientState();
  const { adapter } = adapterWith(state);
  await adapter.connect(connection());
  const roomTarget = {
    connectionId: "conn-pzone-1",
    conversationId: "room:ROOM1",
    inboundTransportEventId: "msg-1",
    conversationKind: "direct" as const,
    senderId: "human-1",
  };
  const plazaTarget = {
    connectionId: "conn-pzone-1",
    conversationId: "root-1",
    inboundTransportEventId: "post-1",
    conversationKind: "group" as const,
    senderId: "actor-1",
  };

  await adapter.startStream({
    target: roomTarget,
    streamId: "s1",
    templateId: "",
    contentKey: "content",
    content: "",
    title: "Scout",
    feedbackEnabled: false,
  });
  const update = (operationId: string, content: string, extra: Partial<{ full: boolean; final: boolean }> = {}) =>
    adapter.updateStream({
      connectionId: "conn-pzone-1",
      streamId: "s1",
      operationId,
      contentKey: "content",
      content,
      full: extra.full ?? true,
      final: extra.final ?? false,
      error: false,
    });
  await update("op1", "a");
  await update("op2", "b", { full: false, final: true });
  expect(state.roomMessages).toEqual([
    { roomId: "ROOM1", body: "", streaming: true, idempotencyKey: "s1" },
  ]);
  expect(state.roomStreams.map((entry) => [entry.messageId, entry.chunk.seq])).toEqual([
    ["room-msg-1", 1],
    ["room-msg-1", 2],
  ]);
  expect(state.replies).toHaveLength(0);
  expect(state.streams).toHaveLength(0);

  const receipt = await adapter.sendFinalized({
    target: roomTarget,
    replyToMessageId: "msg-1",
    idempotencyKey: "f1",
    presentation: { kind: "text", text: "done", format: "text" },
  });
  expect(receipt).toEqual({ providerMessageId: "room-msg-2", mode: "native_reply" });
  expect(state.roomMessages.at(-1)).toEqual({
    roomId: "ROOM1", body: "done", streaming: false, idempotencyKey: "f1",
  });

  await adapter.react(roomTarget);
  expect(state.seen).toEqual([]);

  await adapter.startStream({
    target: plazaTarget,
    streamId: "s2",
    templateId: "",
    contentKey: "content",
    content: "",
    title: "Scout",
    feedbackEnabled: false,
  });
  expect(state.replies).toHaveLength(1);
  expect(state.replies[0]).toMatchObject({ rootId: "root-1", parentId: "post-1", streaming: true });
  await adapter.disconnect("conn-pzone-1");
});

// With directSend advertised, a background coding task's completion_direct for
// a group-origin task reaches startStream/updateStream with the notification
// service's originator-addressed target (conversationKind "direct", the group's
// conversationId, a local inbox id). The adapter ignores addressing, so the
// result lands in the source room or plaza thread rather than a DM.
test("originator-addressed streams land in the source conversation", async () => {
  const state = emptyClientState();
  const { adapter } = adapterWith(state);
  await adapter.connect(connection());
  try {
    const stream = async (streamId: string, target: MessageTarget) => {
      await adapter.startStream({
        target,
        streamId,
        templateId: "pzone-stream",
        contentKey: "content",
        content: "task result",
        title: "编程任务结果",
        feedbackEnabled: true,
      });
      await adapter.updateStream({
        connectionId: "conn-pzone-1",
        streamId,
        operationId: `${streamId}:1`,
        contentKey: "content",
        content: "task result",
        full: true,
        final: true,
        error: false,
      });
    };

    await stream("resp-room", {
      connectionId: "conn-pzone-1",
      conversationId: "room:ROOM2",
      conversationKind: "direct",
      senderId: "human-1",
      inboundTransportEventId: "inbox-room-task",
      addressing: "originator",
    });
    expect(state.roomMessages).toEqual([
      { roomId: "ROOM2", body: "task result", streaming: true, idempotencyKey: "resp-room" },
    ]);
    expect(state.roomStreams).toEqual([
      {
        messageId: "room-msg-1",
        chunk: { seq: 1, content: "task result", full: true, final: true, error: false },
      },
    ]);
    expect(state.replies).toHaveLength(0);
    expect(state.streams).toHaveLength(0);

    await stream("resp-plaza", {
      connectionId: "conn-pzone-1",
      conversationId: "root-1",
      conversationKind: "direct",
      senderId: "actor-1",
      inboundTransportEventId: "inbox-plaza-task",
      addressing: "originator",
    });
    expect(state.replies).toHaveLength(1);
    expect(state.replies[0]).toMatchObject({
      rootId: "root-1", body: "task result", streaming: true, idempotencyKey: "resp-plaza",
    });
    expect(state.streams).toEqual([
      {
        postId: "reply-1",
        chunk: { seq: 1, content: "task result", full: true, final: true, error: false },
      },
    ]);
    expect(state.roomMessages).toHaveLength(1);
  } finally {
    await adapter.disconnect("conn-pzone-1");
  }
});

test("registry stores per-connection channel cursors", () => {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-pzone-"));
  try {
    const registry = Registry.open(join(dir, "registry.db"));
    expect(registry.getChannelCursor("conn-1", "events")).toBe(null);
    registry.setChannelCursor("conn-1", "events", 12);
    registry.setChannelCursor("conn-1", "feed", 5);
    expect(registry.getChannelCursor("conn-1", "events")).toBe(12);
    expect(registry.getChannelCursor("conn-1", "feed")).toBe(5);
    registry.setChannelCursor("conn-1", "events", 13);
    expect(registry.getChannelCursor("conn-1", "events")).toBe(13);
    registry.close();
    const reopened = Registry.open(join(dir, "registry.db"));
    expect(reopened.getChannelCursor("conn-1", "events")).toBe(13);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("registry accepts pzone connections", () => {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-pzone-"));
  try {
    const registry = Registry.open(join(dir, "registry.db"));
    registry.createConnection({
      connectionId: "conn-pzone-9",
      provider: "pzone",
      displayName: "plaza",
      clientId: "https://pzone.example.com",
      robotCode: "scout",
      secretRef: "pzone/conn-pzone-9",
      secretGeneration: 1,
    });
    expect(registry.getConnection("conn-pzone-9")?.provider).toBe("pzone");
    registry.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schema v29 databases upgrade with their connections intact", () => {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-pzone-"));
  const dbPath = join(dir, "registry.db");
  try {
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE schema_meta(singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL);
      INSERT INTO schema_meta(singleton, version) VALUES(1, 29);
      CREATE TABLE connections(
        connection_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL CHECK(provider IN ('dingtalk','feishu','workbench')),
        display_name TEXT NOT NULL,
        client_id TEXT NOT NULL UNIQUE,
        robot_code TEXT NOT NULL,
        secret_ref TEXT NOT NULL,
        secret_generation INTEGER NOT NULL,
        enabled INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        health TEXT NOT NULL DEFAULT 'stopped',
        health_detail TEXT NOT NULL DEFAULT '',
        default_agent_id TEXT,
        streaming_card_template_id TEXT,
        coding_card_template_id TEXT,
        streaming_card_content_key TEXT NOT NULL DEFAULT 'content',
        reaction_emotion_id TEXT,
        reaction_background_id TEXT,
        reaction_emoji TEXT,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO connections(
        connection_id,provider,display_name,client_id,robot_code,secret_ref,
        secret_generation,enabled,revision,updated_at
      ) VALUES('conn-old','dingtalk','old','client-old','robot-old','dingtalk/conn-old',1,1,1,1);
      CREATE TABLE agent_announcement_delivery_schedule(
        announcement_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        installation_id TEXT NOT NULL,
        provider TEXT NOT NULL CHECK(provider IN ('dingtalk','feishu','workbench')),
        connection_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        conversation_kind TEXT NOT NULL CHECK(conversation_kind IN ('group','direct')),
        sender_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN(
          'draft','pending','processing','retry','delivered','dead_letter'
        )),
        attempt_count INTEGER NOT NULL,
        lease_owner TEXT,
        lease_until INTEGER,
        available_at INTEGER NOT NULL,
        provider_message_id TEXT NOT NULL,
        last_error TEXT NOT NULL,
        delivered_at INTEGER,
        memory_retained INTEGER NOT NULL CHECK(memory_retained IN (0,1)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(announcement_id,target_id),
        UNIQUE(announcement_id,installation_id)
      );
    `);
    legacy.close();
    const registry = Registry.open(dbPath);
    expect(registry.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect(registry.getConnection("conn-old")?.provider).toBe("dingtalk");
    registry.createConnection({
      connectionId: "conn-new",
      provider: "pzone",
      displayName: "plaza",
      clientId: "https://pzone.example.com",
      robotCode: "scout",
      secretRef: "pzone/conn-new",
      secretGeneration: 1,
    });
    expect(registry.getConnection("conn-new")?.provider).toBe("pzone");
    registry.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the router fans pzone connections out to the pzone adapter", async () => {
  const { ChannelRouter } = await import("../src/channels/router.ts");
  const state = { ...emptyClientState(), backlogPages: [[botEvent()], []] };
  const accepted: ChannelEvent[] = [];
  const adapter = new PzoneAdapter({
    credentials: { getDingTalkSecret: () => ({ value: "tok", generation: 1 }) },
    acceptInbound: async (event: ChannelEvent) => {
      accepted.push(event);
      return { inboxId: "i", duplicate: false };
    },
    cursors: new MemoryCursors(),
    clientFactory: () => fakeClient(state),
    now: () => RECEIVED_AT,
    pollIntervalMs: 60_000,
  });
  const noopAdapter: ChannelAdapter = {
    connect: async () => {},
    disconnect: async () => {},
    send: async () => ({ providerMessageId: "", mode: "proactive" }),
    sendFinalized: async () => ({ providerMessageId: "", mode: "proactive" }),
    health: () => ({ state: "stopped", detail: "", updatedAt: 0 }),
    capabilities: () => ({
      reaction: false,
      streamingMessage: false,
      directSend: false,
      nativeReply: false,
      finalizedResultCard: false,
      feedbackActions: false,
      templateRevision: null,
      templateDigest: null,
    }),
    react: async () => {},
    removeReaction: async () => {},
    startStream: async () => {},
    updateStream: async () => {},
  };
  const router = new ChannelRouter({
    dingtalk: noopAdapter,
    feishu: noopAdapter,
    workbench: noopAdapter,
    chat: noopAdapter,
    pzone: adapter,
  });
  await router.connect(connection());
  await adapter.pollOnce("conn-pzone-1");
  expect(accepted).toHaveLength(1);
  expect(router.health("conn-pzone-1").state).toBe("ready");
  await router.disconnect("conn-pzone-1");
});

function emptyClientState(): FakeClientState {
  return {
    backlogPages: [], feedPages: [], backlogCursors: [], feedCursors: [],
    replies: [], streams: [], seen: [],
    roomPages: [], roomCursors: [], roomMessages: [], roomStreams: [],
    remote: new Map(),
  };
}

async function dispatchFixture() {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-pzone-dispatch-"));
  const registry = Registry.open(join(dir, "registry.db"));
  const workspaces = new WorkspaceManager(join(dir, "workspaces"));
  const registered = registry.createConnection(connection());
  const state = emptyClientState();
  const { adapter } = adapterWith(state, {
    cursors: registry,
    acceptInbound: async (event) => {
      const result = registry.acceptEvent(event);
      return { inboxId: result.inboxId, duplicate: !result.inserted };
    },
  });
  const runtime = new FakeRuntime();
  const dispatcher = new Dispatcher({
    registry, workspaces, runtime, channels: adapter,
    workerId: "pzone-test", leaseMs: 10_000, maxAttempts: 3,
  });
  await adapter.connect(registered);
  return {
    registry, workspaces, registered, state, adapter, runtime, dispatcher,
    bind(rootId: string) {
      registry.discover({
        provider: "pzone", connectionId: registered.connectionId,
        conversationId: rootId, conversationKind: "group",
        displayName: "Topic", seenAt: RECEIVED_AT,
      });
      const agent = registry.createAgent({
        displayName: "Scout", instructions: "Answer the question",
        modelId: "fixture:model", capabilityPacks: ["assistant"],
      });
      return registry.bindGroup(registered.connectionId, rootId, agent.agentId, null);
    },
    bindDefault() {
      const agent = registry.createAgent({
        displayName: "Scout", instructions: "Answer the question",
        modelId: "fixture:model", capabilityPacks: ["assistant"],
      });
      const current = registry.getConnection(registered.connectionId)!;
      registry.configureConnection(registered.connectionId, {
        defaultAgentId: agent.agentId,
        streamingCardTemplateId: current.streamingCardTemplateId,
        streamingCardContentKey: current.streamingCardContentKey,
      }, current.revision);
      return agent;
    },
    async close() {
      await dispatcher.stop();
      await adapter.disconnect(registered.connectionId);
      workspaces.close();
      registry.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("a newly created PZone connection answers a bound mention without a configured card", async () => {
  const value = await dispatchFixture();
  try {
    value.bind("root-1");
    value.state.backlogPages.push([botEvent()]);
    await value.adapter.pollOnce(value.registered.connectionId);
    await value.dispatcher.tick(RECEIVED_AT);
    expect(value.runtime.calls).toHaveLength(1);
    expect(value.state.replies).toHaveLength(1);
    expect(value.state.replies[0]).toMatchObject({
      rootId: "root-1", parentId: "post-1", streaming: true,
    });
    expect(value.state.streams.at(-1)?.chunk).toMatchObject({
      content: "answer:@scout can you verify?", final: true,
    });
  } finally {
    await value.close();
  }
});

test("unmentioned plaza threads are discovered silently without consuming the mention setup hint", async () => {
  const value = await dispatchFixture();
  try {
    value.state.feedPages.push({
      entries: [
        feedEntry(),
        feedEntry({
          sequence: 6, post: { id: "post-3", rootId: "post-3" },
          author: { id: "bot-other", handle: "other", kind: "bot" },
        }),
      ],
      nextCursor: 6, hasMore: false,
    });
    await value.adapter.pollOnce(value.registered.connectionId);
    await value.dispatcher.tick(RECEIVED_AT);
    await value.dispatcher.tick(RECEIVED_AT + 1);
    expect(value.registry.getDiscovered(value.registered.connectionId, "post-2")).not.toBeNull();
    expect(value.registry.getDiscovered(value.registered.connectionId, "post-3")).not.toBeNull();
    expect(value.state.replies).toHaveLength(0);
    expect(value.runtime.calls).toHaveLength(0);

    value.state.backlogPages.push([botEvent({
      post: { id: "mention-1", rootId: "post-2", parentId: "post-2", body: "@scout hello" },
    })]);
    await value.adapter.pollOnce(value.registered.connectionId);
    await value.dispatcher.tick(RECEIVED_AT + 2);
    expect(value.state.replies).toHaveLength(1);
    expect(value.state.replies[0]?.body).toContain("还没有设置默认 Agent");
  } finally {
    await value.close();
  }
});

test("a PZone mention auto-binds the channel default Agent without a per-thread bind", async () => {
  const value = await dispatchFixture();
  try {
    value.bindDefault();
    value.state.backlogPages.push([botEvent()]);
    await value.adapter.pollOnce(value.registered.connectionId);
    await value.dispatcher.tick(RECEIVED_AT);
    expect(value.runtime.calls).toHaveLength(1);
    expect(value.registry.findInstallation(
      "pzone",
      value.registered.connectionId,
      "root-1",
    )).toMatchObject({ state: "active" });
    expect(value.state.replies).toHaveLength(1);
    expect(value.state.replies[0]).toMatchObject({
      rootId: "root-1", parentId: "post-1", streaming: true,
    });
  } finally {
    await value.close();
  }
});

test("unmentioned plaza posts do not auto-bind even when a default Agent is set", async () => {
  const value = await dispatchFixture();
  try {
    value.bindDefault();
    value.state.feedPages.push({
      entries: [feedEntry()],
      nextCursor: 5, hasMore: false,
    });
    await value.adapter.pollOnce(value.registered.connectionId);
    await value.dispatcher.tick(RECEIVED_AT);
    expect(value.registry.getDiscovered(value.registered.connectionId, "post-2")).not.toBeNull();
    expect(value.registry.findInstallation(
      "pzone",
      value.registered.connectionId,
      "post-2",
    )).toBeNull();
    expect(value.runtime.calls).toHaveLength(0);
    expect(value.state.replies).toHaveLength(0);
  } finally {
    await value.close();
  }
});

test("a direct room message with a default Agent is answered inside the room", async () => {
  const value = await dispatchFixture();
  try {
    value.bindDefault();
    value.state.roomPages.push([roomEvent()]);
    await value.adapter.pollOnce(value.registered.connectionId);
    await value.dispatcher.tick(RECEIVED_AT);
    expect(value.runtime.calls).toHaveLength(1);
    expect(value.state.replies).toHaveLength(0);
    expect(value.state.roomMessages).toHaveLength(1);
    expect(value.state.roomMessages[0]).toMatchObject({ roomId: "ROOM1", streaming: true });
    expect(value.state.roomStreams.at(-1)?.chunk).toMatchObject({
      content: "answer:hello scout", final: true,
    });
    expect(value.registry.getDiscovered(
      value.registered.connectionId,
      "room:ROOM1",
    )?.conversationKind).toBe("direct");
    expect(value.registry.findInstallation(
      "pzone",
      value.registered.connectionId,
      "room:ROOM1",
    )).toMatchObject({ state: "active" });
  } finally {
    await value.close();
  }
});

test("a direct room message without a default Agent gets the direct-unavailable hint in the room", async () => {
  const value = await dispatchFixture();
  try {
    value.state.roomPages.push([roomEvent()]);
    await value.adapter.pollOnce(value.registered.connectionId);
    await value.dispatcher.tick(RECEIVED_AT);
    await value.dispatcher.tick(RECEIVED_AT + 1);
    expect(value.runtime.calls).toHaveLength(0);
    expect(value.state.roomMessages).toHaveLength(1);
    expect(value.state.roomMessages[0]).toMatchObject({ roomId: "ROOM1", streaming: false });
    expect(value.state.roomMessages[0]?.body).toContain("还没有为这个会话安排助手");
    expect(value.state.replies).toHaveLength(0);
  } finally {
    await value.close();
  }
});

test("quiet feed posts in bound mention-only threads remain observation memory", async () => {
  const value = await dispatchFixture();
  try {
    const installation = value.bind("post-2");
    value.state.feedPages.push({ entries: [feedEntry()], nextCursor: 5, hasMore: false });
    await value.adapter.pollOnce(value.registered.connectionId);
    await value.dispatcher.tick(RECEIVED_AT);
    expect(value.runtime.calls).toHaveLength(0);
    expect(value.state.replies).toHaveLength(0);
    expect(value.workspaces.open(installation).listConversationMessages()).toEqual([
      expect.objectContaining({ direction: "inbound", text: "plain observation" }),
    ]);
  } finally {
    await value.close();
  }
});

test("announcements reply to a real thread root and keep separate delivery identities", async () => {
  const value = await dispatchFixture();
  let scheduler: AnnouncementScheduler | undefined;
  try {
    const installation = value.bind("root-1");
    const agent = value.registry.getAgent(installation.agentId)!;
    const store = value.registry.announcements();
    scheduler = new AnnouncementScheduler({
      registry: value.registry, workspaces: value.workspaces, channels: value.adapter,
      workerId: "pzone-announcements", leaseMs: 10_000, maxAttempts: 3,
    });
    for (const id of ["announcement-1", "announcement-2"]) {
      store.createDraft({
        commandId: `create:${id}`, announcementId: id,
        agentId: agent.agentId, agentRevision: agent.revision,
        agentDisplayName: agent.displayName, prompt: "news", body: "same news",
        targets: [{
          targetId: "target-1", installationId: installation.installationId,
          provider: "pzone", connectionId: value.registered.connectionId,
          conversationId: "root-1", conversationKind: "group",
          senderId: "human", displayName: "Topic",
        }],
        now: RECEIVED_AT,
      });
      store.confirm({ commandId: `confirm:${id}`, announcementId: id, expectedRevision: 1, now: RECEIVED_AT });
      await scheduler.tick(RECEIVED_AT);
      expect(store.get(id)?.targets[0]?.status).toBe("delivered");
    }
    expect(value.state.replies).toHaveLength(2);
    expect(value.state.replies.every((reply) => reply.parentId === "root-1")).toBe(true);
    expect(value.state.replies[0]?.idempotencyKey).not.toBe(value.state.replies[1]?.idempotencyKey);
  } finally {
    await scheduler?.stop();
    await value.close();
  }
});

test("finalized sends honor an explicit provider reply target", async () => {
  const state = emptyClientState();
  const { adapter } = adapterWith(state);
  await adapter.connect(connection());
  try {
    await adapter.sendFinalized({
      target: {
        connectionId: connection().connectionId, conversationId: "root-1",
        conversationKind: "group", senderId: "human", inboundTransportEventId: "local-delivery-id",
      },
      replyToMessageId: "real-post", idempotencyKey: "delivery-1",
      presentation: { kind: "text", text: "done", format: "text" },
    });
    expect(state.replies[0]?.parentId).toBe("real-post");
  } finally {
    await adapter.disconnect(connection().connectionId);
  }
});

test("multiple bots can connect to one gateway but the same bot cannot connect twice", async () => {
  const { adapter } = adapterWith(emptyClientState());
  await adapter.connect(connection());
  try {
    await adapter.connect(connection({ connectionId: "other-connection", robotCode: "other" }));
    await expect(adapter.connect(connection({
      connectionId: "duplicate", clientId: "https://pzone.example.com/",
    }))).rejects.toThrow("already has a live client");
  } finally {
    await adapter.disconnect("other-connection");
    await adapter.disconnect(connection().connectionId);
  }
});

test("cursor resume is isolated by gateway and bot while canonical URL aliases preserve it", async () => {
  const state = emptyClientState();
  const cursors = new MemoryCursors();
  cursors.seed(connection().connectionId, pzoneCursorScope(connection().clientId, "scout", "events"), 10000);
  cursors.seed(connection().connectionId, pzoneCursorScope(connection().clientId, "scout", "feed"), 20000);
  const { adapter } = adapterWith(state, { cursors });
  for (const changed of [
    connection({ clientId: "https://new.example.com" }),
    connection({ robotCode: "newbot" }),
    connection({ clientId: "https://pzone.example.com/" }),
  ]) {
    await adapter.connect(changed);
    try {
      await adapter.pollOnce(changed.connectionId);
    } finally {
      await adapter.disconnect(changed.connectionId);
    }
  }
  expect(state.backlogCursors).toEqual([0, 0, 10000]);
  expect(state.feedCursors).toEqual([0, 0, 20000]);
});

test("rotating a bot token preserves its persisted cursor scope", async () => {
  const state = emptyClientState();
  const cursors = new MemoryCursors();
  const current = connection({ secretGeneration: 2 });
  cursors.seed(current.connectionId, pzoneCursorScope(current.clientId, current.robotCode, "events"), 12);
  cursors.seed(current.connectionId, pzoneCursorScope(current.clientId, current.robotCode, "feed"), 5);
  const adapter = new PzoneAdapter({
    credentials: { getDingTalkSecret: () => ({ value: "rotated-token", generation: 2 }) },
    cursors, clientFactory: () => fakeClient(state), pollIntervalMs: 60_000,
    acceptInbound: async () => ({ inboxId: "unused", duplicate: false }),
  });
  await adapter.connect(current);
  try {
    await adapter.pollOnce(current.connectionId);
    expect(state.backlogCursors).toEqual([12]);
    expect(state.feedCursors).toEqual([5]);
  } finally {
    await adapter.disconnect(current.connectionId);
  }
});

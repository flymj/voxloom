# PZone Rooms Channel Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make VoxLoom's `pzone` channel consume PZone room events and answer inside rooms, so direct and group chats from `pzone-chat` get bot replies.

**Architecture:** Third polled event source (`rooms` cursor) on the existing `PzoneAdapter`; room messages normalize to `ChannelEvent` with `conversationId = "room:<id>"` and `conversationKind` from the room kind so the dispatcher's existing direct/group paths apply unchanged; writes branch on the `room:` prefix to the room APIs.

**Tech Stack:** Bun, TypeScript, `bun test`. Spec: `docs/superpowers/specs/2026-09-19-pzone-rooms-channel-design.md`. PZone contract: `../pzone/docs/rooms.md`.

**Repo rules (AGENTS.md):** commit on `master`, stage only task files, then dual-remote submit (push `alibaba HEAD:master`, cherry-pick onto `origin-publish`, push `origin HEAD:main`). Run `bun test && bun run typecheck` before each commit; `bun run verify` at the end since the binary changes.

---

## File structure

| File | Change |
| --- | --- |
| `src/domain.ts` | `pzoneCursorScope` scope union gains `"rooms"` |
| `src/channels/pzone/client.ts` | room types + `roomBacklog`, `sendRoomMessage`, `streamRoomMessage` |
| `src/channels/pzone/payload.ts` | `ROOM_CONVERSATION_PREFIX`, `roomIdOf`, `normalizePzoneRoomMessage` |
| `src/channels/pzone/adapter.ts` | rooms cursor + `#pollRooms`; room branch in `startStream`/`updateStream`/`#reply`/`react` |
| `tests/pzone.test.ts` | fake client gains room methods; new tests |
| `docs/operators/` (whichever file documents the pzone channel; find with `grep -rl "api/bot" docs/`) | one paragraph on rooms |

---

### Task 1: Client and payload

**Files:** `src/domain.ts`, `src/channels/pzone/client.ts`, `src/channels/pzone/payload.ts`, `tests/pzone.test.ts`

- [ ] **Step 1: Failing tests** — append to `tests/pzone.test.ts` (add `normalizePzoneRoomMessage`, `roomIdOf`, `ROOM_CONVERSATION_PREFIX` to the payload import and `type PzoneRoomEvent` to the client import):

```ts
function roomEvent(overrides: Partial<Extract<PzoneRoomEvent, { type: "room_message" }>> = {}): PzoneRoomEvent {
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

test("room backlog, sends and stream patches speak the room contract", async () => {
  const requests: RecordedRequest[] = [];
  const client = new PzoneBotClient({
    baseUrl: "https://pzone.example.com/",
    token: "bot-token",
    fetch: fakeFetch(requests, (request) => {
      if (request.url.includes("/rooms/events")) return { status: 200, body: { events: [roomEvent()] } };
      if (request.url.endsWith("/messages")) return { status: 200, body: { message: { id: "msg-9", state: "published" } } };
      return { status: 200, body: { applied: true, message: { id: "msg-9" } } };
    }),
  });
  const events = await client.roomBacklog(4);
  expect(events).toHaveLength(1);
  expect(requests[0]?.url).toBe("https://pzone.example.com/api/bot/rooms/events?cursor=4&mode=replay");
  expect(requests[0]?.init.headers?.authorization).toBe("Bearer bot-token");

  const sent = await client.sendRoomMessage({ roomId: "ROOM1", body: "hi", streaming: true, idempotencyKey: "k1" });
  expect(sent).toEqual({ id: "msg-9", state: "published", replayed: true });
  expect(requests[1]?.url).toBe("https://pzone.example.com/api/bot/rooms/ROOM1/messages");
  expect(requests[1]?.init.method).toBe("POST");
  expect(requests[1]?.init.headers?.["idempotency-key"]).toBe("k1");
  expect(JSON.parse(requests[1]?.init.body ?? "{}")).toEqual({ body: "hi", streaming: true });

  const patched = await client.streamRoomMessage("msg-9", { seq: 2, content: "more", full: false, final: true, error: false });
  expect(patched).toEqual({ applied: true });
  expect(requests[2]?.url).toBe("https://pzone.example.com/api/bot/rooms/messages/msg-9/stream");
  expect(requests[2]?.init.method).toBe("PATCH");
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
    roomEvent({ requiresResponse: false, room: { id: "ROOM2", kind: "group", title: "infra", memberCount: 3 } }),
    RECEIVED_AT,
  );
  expect(group).toMatchObject({ conversationId: "room:ROOM2", conversationKind: "group", conversationTitle: "infra", mentioned: false });
  expect(roomIdOf("room:ROOM2")).toBe("ROOM2");
  expect(roomIdOf("01ARZ3NDEKTSV4RRFFQ69G5FAV")).toBeNull();
  expect(ROOM_CONVERSATION_PREFIX).toBe("room:");
});
```

- [ ] **Step 2:** `bun test tests/pzone.test.ts` → fails on missing exports.

- [ ] **Step 3: Implement.**

`src/domain.ts`: change `scope: "events" | "feed"` in `pzoneCursorScope` to `scope: "events" | "feed" | "rooms"`.

`src/channels/pzone/client.ts` — add after `PzoneReplyResult`:

```ts
export interface PzoneRoomRef {
  id: string;
  kind: "direct" | "group";
  title: string | null;
  memberCount: number;
}

export interface PzoneRoomMessageEvent {
  sequence: number;
  type: "room_message";
  requiresResponse: boolean;
  room: PzoneRoomRef;
  message: { id: string; body: string; createdAt: number };
  author: PzoneActor;
  createdAt: number;
}

export interface PzoneRoomJoinedEvent {
  sequence: number;
  type: "room_joined";
  room: PzoneRoomRef;
  by: PzoneActor;
  createdAt: number;
}

export type PzoneRoomEvent = PzoneRoomMessageEvent | PzoneRoomJoinedEvent;

export interface PzoneRoomMessageInput {
  roomId: string;
  body: string;
  streaming?: boolean;
  idempotencyKey: string;
}

export type PzoneRoomMessageResult = PzoneReplyResult;
```

and inside `PzoneBotClient` after `markSeen`:

```ts
  async roomBacklog(cursor: number): Promise<PzoneRoomEvent[]> {
    const body = await this.#read<{ events: PzoneRoomEvent[] }>(
      `/api/bot/rooms/events?cursor=${cursor}&mode=replay`,
    );
    return body.events;
  }

  async sendRoomMessage(input: PzoneRoomMessageInput): Promise<PzoneRoomMessageResult> {
    const response = await this.#fetch(
      `${this.#baseUrl}/api/bot/rooms/${encodeURIComponent(input.roomId)}/messages`,
      {
        method: "POST",
        headers: this.#headers({
          "content-type": "application/json",
          "idempotency-key": input.idempotencyKey,
        }),
        body: JSON.stringify({ body: input.body, streaming: input.streaming ?? false }),
      },
    );
    if (!response.ok) {
      throw new PzoneApiError(response.status, `bot/rooms/messages answered ${response.status}`);
    }
    const body = (await response.json()) as { message: { id: string; state: string } };
    return { ...body.message, replayed: response.status === 200 };
  }

  async streamRoomMessage(messageId: string, chunk: PzoneStreamChunk): Promise<{ applied: boolean }> {
    const response = await this.#fetch(
      `${this.#baseUrl}/api/bot/rooms/messages/${encodeURIComponent(messageId)}/stream`,
      {
        method: "PATCH",
        headers: this.#headers({ "content-type": "application/json" }),
        body: JSON.stringify(chunk),
      },
    );
    if (!response.ok) {
      throw new PzoneApiError(response.status, `rooms stream answered ${response.status}`);
    }
    const body = (await response.json()) as { applied: boolean };
    return { applied: body.applied };
  }
```

`src/channels/pzone/payload.ts` — add:

```ts
import type { PzoneRoomMessageEvent } from "./client.ts";

export const ROOM_CONVERSATION_PREFIX = "room:";

export function roomIdOf(conversationId: string): string | null {
  return conversationId.startsWith(ROOM_CONVERSATION_PREFIX)
    ? conversationId.slice(ROOM_CONVERSATION_PREFIX.length)
    : null;
}

// Room kind becomes the conversation kind so the dispatcher's direct path
// (auto-bind, always reply) and pzone group path (reply when mentioned) apply.
export function normalizePzoneRoomMessage(
  connectionId: string,
  event: PzoneRoomMessageEvent,
  receivedAt: number,
): ChannelEvent {
  return {
    provider: "pzone",
    connectionId,
    transportEventId: event.message.id,
    conversationId: `${ROOM_CONVERSATION_PREFIX}${event.room.id}`,
    conversationKind: event.room.kind,
    conversationTitle: title(event.room.title ?? ""),
    senderId: event.author.id,
    senderDisplayName: event.author.displayName,
    senderKind: senderKind(event.author),
    mentioned: event.requiresResponse,
    messageType: "text",
    text: event.message.body.slice(0, 64_000),
    occurredAt: event.message.createdAt,
    receivedAt,
  };
}
```

(merge the type import with the existing one from `./client.ts`).

- [ ] **Step 4:** `bun test tests/pzone.test.ts && bun run typecheck` → pass.
- [ ] **Step 5:** commit `feat(pzone): speak the room contract and normalize room messages` (stage the four files).

---

### Task 2: Adapter — rooms cursor, polling, room-aware writes

**Files:** `src/channels/pzone/adapter.ts`, `tests/pzone.test.ts`

- [ ] **Step 1: Failing tests.** In `tests/pzone.test.ts` extend `FakeClientState` with `roomPages: PzoneRoomEvent[][]; roomCursors: number[]; roomMessages: { roomId: string; body: string; streaming?: boolean; idempotencyKey: string }[]; roomStreams: { messageId: string; chunk: Record<string, unknown> }[];` and `fakeClient` with:

```ts
    async roomBacklog(cursor: number) {
      state.roomCursors.push(cursor);
      return state.roomPages.shift() ?? [];
    },
    async sendRoomMessage(input) {
      if (state.replyError !== undefined) throw state.replyError;
      state.roomMessages.push(input);
      return { id: `room-msg-${state.roomMessages.length}`, state: input.streaming ? "streaming" : "published", replayed: false };
    },
    async streamRoomMessage(messageId, chunk) {
      state.roomStreams.push({ messageId, chunk: { ...chunk } });
      return { applied: true };
    },
```

Every existing `FakeClientState` literal in the file must gain `roomPages: [], roomCursors: [], roomMessages: [], roomStreams: []` — add a small `emptyState(): FakeClientState` helper if the file doesn't have one, or extend the existing one. Then append:

```ts
test("adapter polls room events on their own cursor and skips room_joined", async () => {
  const cursors = new MemoryCursors();
  const state = emptyState();
  state.roomPages.push([
    { sequence: 1, type: "room_joined", room: { id: "ROOM1", kind: "direct", title: null, memberCount: 2 }, by: { id: "human-1", handle: "flymj", displayName: "flymj", kind: "human" }, createdAt: 1 },
    roomEvent({ sequence: 2 }),
  ]);
  const { adapter, accepted } = adapterWith(state, { cursors });
  await adapter.connect(connection());
  await adapter.pollOnce("conn-pzone-1");
  expect(accepted.map((event) => event.conversationId)).toEqual(["room:ROOM1"]);
  const roomsScope = pzoneCursorScope("https://pzone.example.com", "scout", "rooms");
  expect(cursors.getChannelCursor("conn-pzone-1", roomsScope)).toBe(2);
  expect(cursors.getChannelCursor("conn-pzone-1", pzoneCursorScope("https://pzone.example.com", "scout", "events"))).toBeNull();
  await adapter.disconnect("conn-pzone-1");

  const resumed = adapterWith(emptyState(), { cursors });
  await resumed.adapter.connect(connection());
  await resumed.adapter.pollOnce("conn-pzone-1");
  await resumed.adapter.disconnect("conn-pzone-1");
});

test("room targets write through the room APIs while plaza targets keep the post APIs", async () => {
  const state = emptyState();
  const { adapter } = adapterWith(state);
  await adapter.connect(connection());
  const roomTarget = { connectionId: "conn-pzone-1", conversationId: "room:ROOM1", inboundTransportEventId: "msg-1" };
  const plazaTarget = { connectionId: "conn-pzone-1", conversationId: "root-1", inboundTransportEventId: "post-1" };

  await adapter.startStream({ streamId: "s1", target: roomTarget, content: "" } as never);
  await adapter.updateStream({ streamId: "s1", connectionId: "conn-pzone-1", operationId: "op1", content: "a", full: true, final: false, error: false } as never);
  await adapter.updateStream({ streamId: "s1", connectionId: "conn-pzone-1", operationId: "op2", content: "b", full: false, final: true, error: false } as never);
  expect(state.roomMessages).toEqual([{ roomId: "ROOM1", body: "", streaming: true, idempotencyKey: "s1" }]);
  expect(state.roomStreams.map((entry) => [entry.messageId, entry.chunk.seq])).toEqual([["room-msg-1", 1], ["room-msg-1", 2]]);
  expect(state.replies).toHaveLength(0);

  const receipt = await adapter.sendFinalized({ target: roomTarget, replyToMessageId: "msg-1", idempotencyKey: "f1", presentation: { kind: "text", text: "done" } } as never);
  expect(receipt).toEqual({ providerMessageId: "room-msg-2", mode: "native_reply" });
  expect(state.roomMessages.at(-1)).toEqual({ roomId: "ROOM1", body: "done", streaming: false, idempotencyKey: "f1" });

  await adapter.react(roomTarget as never);
  expect(state.seen).toEqual([]);

  await adapter.startStream({ streamId: "s2", target: plazaTarget, content: "" } as never);
  expect(state.replies).toHaveLength(1);
  expect(state.replies[0]).toMatchObject({ rootId: "root-1", parentId: "post-1", streaming: true });
  await adapter.disconnect("conn-pzone-1");
});
```

Check the actual `StreamStart`/`StreamUpdate`/`FinalizedSend`/`MessageTarget` shapes in `src/channels/contracts.ts` and use real object literals instead of `as never` where the shapes are simple; look at how existing tests in this file build them (`"finalized sends reply in the thread…"`, `"stream operations map to stable increasing sequences"`) and copy that style.

- [ ] **Step 2:** run → fails (`roomBacklog` missing on port / behaviour absent).

- [ ] **Step 3: Implement** in `src/channels/pzone/adapter.ts`:

- Import `PzoneRoomEvent`, `PzoneRoomMessageInput`, `PzoneRoomMessageResult` types and `normalizePzoneRoomMessage`, `roomIdOf` from payload.
- `PzoneBotClientPort` gains `roomBacklog(cursor: number): Promise<PzoneRoomEvent[]>; sendRoomMessage(input: PzoneRoomMessageInput): Promise<PzoneRoomMessageResult>; streamRoomMessage(messageId: string, chunk: PzoneStreamChunk): Promise<{ applied: boolean }>;`.
- `const ROOM_CURSOR_SCOPE = "rooms";` `ConnectionState` gains `roomCursorScope: string; roomCursor: number;` set in `connect` like the other two.
- `StreamState` becomes `{ kind: "post" | "room"; id: string; sequences; next }` (rename `postId` → `id`).
- `pollOnce`: `await this.#pollRooms(state);` after `#pollFeed`.

```ts
  async #pollRooms(state: ConnectionState): Promise<void> {
    const connectionId = state.connection.connectionId;
    for (;;) {
      const events = await state.client.roomBacklog(state.roomCursor);
      for (const event of events) {
        if (event.type === "room_message") {
          await this.#acceptInbound(normalizePzoneRoomMessage(connectionId, event, this.#now()));
        }
        state.roomCursor = event.sequence;
        this.#cursors.setChannelCursor(connectionId, state.roomCursorScope, event.sequence);
      }
      if (events.length < EVENT_PAGE_SIZE) return;
    }
  }
```

- `startStream`: `const roomId = roomIdOf(input.target.conversationId);` if non-null call `sendRoomMessage({ roomId, body: input.content, streaming: true, idempotencyKey: input.streamId })` and store `{ kind: "room", id: result.id, … }`; else existing path with `kind: "post"`.
- `updateStream`: `stream.kind === "room" ? state.client.streamRoomMessage(stream.id, chunk) : state.client.stream(stream.id, chunk)`.
- `#reply`: same branch → `sendRoomMessage({ roomId, body, streaming: false, idempotencyKey })` returning `{ providerMessageId: result.id, mode: "native_reply" }`.
- `react`: `if (roomIdOf(target.conversationId) !== null) return;` before `markSeen`.
- Update the class comment to mention the third source.

- [ ] **Step 4:** `bun test && bun run typecheck` → all pass (existing pzone tests included).
- [ ] **Step 5:** commit `feat(pzone): poll room events and answer inside rooms`.

---

### Task 3: Dispatcher integration test and docs

**Files:** `tests/pzone.test.ts`, the operator doc for the pzone channel

- [ ] **Step 1:** Append two tests using the existing `dispatchFixture()`:

```ts
test("a direct room message with a default Agent is answered inside the room", async () => {
  const value = await dispatchFixture();
  try {
    value.bindDefault();
    value.state.roomPages.push([roomEvent()]);
    await value.adapter.pollOnce(value.registered.connectionId);
    await value.dispatcher.tick(RECEIVED_AT);
    expect(value.runtime.calls).toHaveLength(1);
    expect(value.state.replies).toHaveLength(0);
    expect(value.state.roomMessages[0]).toMatchObject({ roomId: "ROOM1", streaming: true });
    expect(value.state.roomStreams.at(-1)?.chunk).toMatchObject({ content: "answer:hello scout", final: true });
    expect(value.registry.getDiscovered(value.registered.connectionId, "room:ROOM1")?.conversationKind).toBe("direct");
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
    expect(value.state.roomMessages[0]?.roomId).toBe("ROOM1");
    expect(value.state.replies).toHaveLength(0);
  } finally {
    await value.close();
  }
});
```

Read `dispatchFixture` to confirm `bindDefault()`, `runtime.calls`, and how the FakeRuntime answers (`answer:` prefix) — adapt the expected strings to what it really produces. If the hint text is easy to assert on, assert it contains the hint's key phrase.

- [ ] **Step 2:** run → the first may pass already (good — it proves the mapping); the second confirms the hint path. If either fails, the fix belongs in the adapter/payload, not the dispatcher, unless the dispatcher rejects `room:` ids somewhere (check the failure).

- [ ] **Step 3: Docs.** `grep -rl "api/bot" docs/` to find the operator page describing the pzone channel; add a short "Rooms" paragraph: rooms arrive on a third cursor, `conversationId` is `room:<id>`, direct rooms use the connection's default Agent, group rooms reply when `@`-mentioned. Link `../pzone/docs/rooms.md` by name.

- [ ] **Step 4:** `bun run verify`.
- [ ] **Step 5:** commit `test(pzone): cover room replies through the dispatcher and document rooms`.
- [ ] **Step 6:** Dual-remote submit per AGENTS.md (push `alibaba HEAD:master`; `git checkout origin-publish`; cherry-pick the three commits; `git push origin HEAD:main`; `git checkout master`). Confirm both remotes contain the change.

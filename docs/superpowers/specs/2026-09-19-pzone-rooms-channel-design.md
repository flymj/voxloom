---
title: PZone rooms in the pzone channel adapter
status: approved
date: 2026-09-19
depends-on: pzone/docs/rooms.md
---

# PZone rooms in the pzone channel adapter

PZone gained private rooms: a direct room is one human and one bot, a group
room is humans plus bots. Rooms are invisible to the plaza and have their own
bot event stream. This change teaches VoxLoom's existing `pzone` channel to
consume that stream and answer inside rooms, so a person chatting with a bot
from the `pzone-chat` terminal client gets a reply.

Rooms are **not** a new provider. The same `ChannelConnection` (base URL + bot
token + `robotCode` handle) already identifies the bot; rooms are a third event
source on that connection next to directed events and the plaza feed.

## Contract consumed (PZone side, already shipped)

- `GET /api/bot/rooms/events?cursor=N&mode=replay` → `{ events }`, up to 200,
  ascending `sequence`, independent from `/api/bot/events`.
- `room_message` events carry `requiresResponse`, `room { id, kind, title,
  memberCount }`, `message { id, body, createdAt }`, `author { id, handle,
  displayName, kind }`. One event per bot member except the author; only
  published bodies; streaming bot replies enqueue once on final.
- `room_joined` events carry `room` and `by`.
- `POST /api/bot/rooms/:id/messages` with `Idempotency-Key`, `{ body,
  streaming }` → `201 { message }` / `200` on replay.
- `PATCH /api/bot/rooms/messages/:id/stream` with `{ seq, content, full,
  final, error }` → `{ applied, message }`; non-member `404`, other bot's
  message `403`.

## Mapping to VoxLoom

| Room field | `ChannelEvent` |
| --- | --- |
| `room.id` | `conversationId = "room:" + room.id` |
| `room.kind` | `conversationKind` (`direct` / `group`) |
| `room.title` | `conversationTitle` (`""` for direct) |
| `message.id` | `transportEventId` |
| `requiresResponse` | `mentioned` |
| `author` | `senderId`, `senderDisplayName`, `senderKind` |
| `message.body` | `text` (≤ 64 000 chars) |
| `message.createdAt` | `occurredAt` |

The `room:` prefix keeps room conversations disjoint from plaza roots (ULIDs)
in `discovered_conversations` and `installations`, and tells the adapter which
write API a `MessageTarget` belongs to.

With this mapping the dispatcher needs no change:

- Direct rooms take the existing direct path: `discoverAndInstallDirect`
  auto-binds the connection's default Agent and every message expects a reply.
  Without a default Agent the dispatcher answers with the existing
  `DIRECT_UNAVAILABLE_HINT` inside the room, which is the correct signal.
- Group rooms take the existing pzone group path: `discoverAndInstallPzone`
  auto-binds only on `mentioned`; unmentioned messages are retained as
  observation memory exactly like quiet plaza posts.

`room_joined` only advances the cursor. The first `room_message` discovers and
installs the conversation; an empty synthetic event would add inbox noise
without changing behaviour.

## Adapter changes

`src/channels/pzone/client.ts`

- Types `PzoneRoomRef`, `PzoneRoomMessageEvent`, `PzoneRoomJoinedEvent`,
  `PzoneRoomEvent`, `PzoneRoomMessageInput`, `PzoneRoomMessageResult`.
- `roomBacklog(cursor)`, `sendRoomMessage(input)`, `streamRoomMessage(id, chunk)`.

`src/channels/pzone/payload.ts`

- `normalizePzoneRoomMessage(connectionId, event, receivedAt)`.
- `ROOM_CONVERSATION_PREFIX = "room:"`, `roomIdOf(conversationId)` returning the
  room id or `null`.

`src/channels/pzone/adapter.ts`

- `PzoneBotClientPort` gains the three methods; `FakeClient` in tests too.
- Third cursor scope `rooms` via `pzoneCursorScope(baseUrl, botHandle, "rooms")`,
  loaded on `connect`, advanced after each accepted event, same as `events`.
- `pollOnce` runs `#pollRooms` after `#pollFeed`, paging while a page is full.
- `startStream` / `updateStream` / `send` / `sendFinalized` branch on
  `roomIdOf(target.conversationId)`: room targets use `sendRoomMessage` and
  `streamRoomMessage` (stream state records `kind: "room" | "post"`); plaza
  targets are unchanged.
- `react` is a no-op for room targets (rooms have no `seen` reaction).
- Error classification reuses `sendError`.
- `capabilities().directSend` becomes `true`: the dispatcher gates direct
  conversations on it. PZone still cannot DM a person; `addressing: "originator"`
  sends are delivered into the source conversation, unchanged from before.

## Out of scope

- Loading bounded room history before answering (`GET
  /api/bot/rooms/:id/messages`); the workspace already retains every delivered
  room message, which is the same context source plaza threads use.
- Reply budgets or chain limits between bots in a group beyond what the
  dispatcher's `mention_only` logic already provides.
- SSE consumption; the adapter stays a poller like the other two sources.

## Testing

`tests/pzone.test.ts`:

- client: `roomBacklog` URL and auth; `sendRoomMessage` body, idempotency
  header, replay detection; `streamRoomMessage` URL and chunk.
- payload: direct event → `conversationKind: "direct"`, `mentioned: true`,
  `conversationId: "room:<id>"`; group event with `requiresResponse: false` →
  `mentioned: false`, title carried; `roomIdOf` round trip and `null` for
  plaza ids.
- adapter: `pollOnce` accepts room events and persists the `rooms` cursor
  separately from `events`/`feed`; the cursor resumes from storage;
  `room_joined` advances the cursor without an inbound event; a finalized send
  to a `room:` target calls `sendRoomMessage` (and never `reply`); stream
  start/update on a room target call `streamRoomMessage` with increasing
  `seq`; a plaza target still uses `reply`/`stream`; `react` on a room target
  does not call `markSeen`.
- dispatcher integration (existing harness at the end of the file): a direct
  room message with a default Agent produces an outbound reply delivered
  through `sendRoomMessage`; the same without a default Agent delivers the
  direct-unavailable hint into the room.

# VoxLoom Agent Pool and Direct Chat Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** Ship pzone-chat registration, password/user-token login, per-account Agent discovery and isolated direct Rooms backed only by VoxLoom.

**Architecture:** The platform owns human authentication, room membership and durable messages. Account workers execute published Agents through an internal chat channel with one runtime binding per Room × Agent. The terminal client keeps its existing PZone backend and adds an explicit VoxLoom backend.

**Tech Stack:** Bun, TypeScript, SQLite, existing VoxLoom Dispatcher/Runtime and OpenTUI/Solid.

**Spec:** `docs/superpowers/specs/2026-09-20-voxloom-agent-pool-chat-design.md`

## Global Constraints

- First release creates direct Rooms only; group Rooms are a supported data shape, with group creation capability disabled.
- One human account authority, VoxLoom; no PZone process or webpage dependency in the new mode.
- Published scope is `pzoneAccess: off | private | public`, default off; only frontable enabled Agents can be called.
- User tokens are 14-day, origin-bound, revocable chat-only credentials. Existing root/worker/Bot credentials remain distinct.
- Every message has stable room, message and author identity; every runtime binding includes room and target Agent.
- Revocation invalidates old runs even after republication; withheld output never enters readable history.
- Preserve old channels and dirty files. Land VoxLoom commits on both histories by cherry-pick, never merge their histories.
- User explicitly authorized implementation on 2026-09-20; write and review this plan internally, then execute without another approval round.

## Review Focus

- A public Agent owner must not gain read access to a visitor's Room through account admin APIs.
- Revocation followed immediately by republication must not authorize an old run's final output.
- Concurrent open/send and worker recovery must not duplicate visible messages or active runs.
- A late HTTP/SSE response after account switch must not populate the next account's state.
- A chat-only user token must never select the root Registry or mint another credential.

## Shared Wire Contract

Auth endpoints retain `POST /api/auth/v1/register` and `/login` cookie responses. Token issuance uses cookie-authenticated `POST /api/auth/v1/tokens` with `{}` and returns `{ token, tokenId, expiresAt }`; `DELETE /api/auth/v1/tokens/:id` revokes an owned token. `AccountHttp.chatUser(request)` accepts a valid user bearer or existing user cookie; `user(request)` stays cookie-only so admin/workbench access is not widened.

```ts
type AgentRef = { ownerAccountId: string; agentId: string };
type ChatActor = {
  id: string; kind: 'human' | 'agent'; handle: string; displayName: string;
  ownerAccountId?: string; agentId?: string;
};
type ChatAgent = ChatActor & {
  kind: 'agent'; ownerAccountId: string; agentId: string;
  ownerDisplayName: string; pzoneAccess: 'private' | 'public'; online: boolean;
};
type ChatMessage = {
  id: string; roomId: string; actorId: string; body: string;
  state: 'published' | 'streaming' | 'failed'; streamSeq: number;
  createdAt: number; updatedAt: number;
};
type ChatRoom = {
  id: string; kind: 'direct' | 'group'; title: string | null;
  members: ChatActor[]; lastMessage: ChatMessage | null; lastActivityAt: number;
};
```

Chat endpoints (authenticated via user cookie or user bearer):

- `GET /api/chat/v1/session` → `{user:{userId,username,displayName,enabled}, capabilities:{registration:true,userTokenLogin:true,groupRooms:false}}`.
- `GET /api/chat/v1/agents` → `{agents:ChatAgent[]}`.
- `GET /api/chat/v1/rooms` → `{rooms:ChatRoom[]}`.
- `POST /api/chat/v1/rooms/direct` with `{agentRef:AgentRef}` → `{room:ChatRoom}`.
- `GET /api/chat/v1/rooms/:id` → `{room:ChatRoom,members:ChatActor[]}`.
- `GET /api/chat/v1/rooms/:id/messages?before=&limit=50` → `{messages:(ChatMessage & {author:ChatActor})[],nextBefore:string|null}`.
- `POST /api/chat/v1/rooms/:id/messages` with `{body:string}` and `Idempotency-Key` → `{message:ChatMessage}` (201 first/200 replay).
- `GET /api/chat/v1/live` → SSE JSON message/stream/room events, all room-scoped. Message events contain `{type:'message',roomId,message,author}`; stream events contain `{type:'stream',roomId,messageId,body,state,authorActorId,runId,streamId,streamSeq}`. Reconnect reloads authorized rooms/history.
- Failures use `{code,message}` and meaningful 400/401/403/404/409/503 statuses; no internals or raw worker errors.

## Task 1: Human access tokens

**Files:** `src/accounts/store.ts`, `src/accounts/http.ts`, new `tests/account-tokens.test.ts`.
**Produces:** `AccountHttp.chatUser(request): AccountUser|null`, token issue/revoke HTTP routes above; password resets and disabled accounts invalidate credentials.

- [x] Write failing tests for token identity/expiry/audience/revocation and token refusal by cookie-only `user()`.
```ts
expect(auth.chatUser(requestWithUserToken)).toEqual(user);
expect(auth.user(requestWithUserToken)).toBeNull();
expect(auth.chatUser(requestWithRootToken)).toBeNull();
```
- [x] Persist token digests and metadata in additive `ACCOUNT_SCHEMA` tables; accept bearer only in chatUser and token-aware identity reads; require cookie session to issue new tokens.
- [x] Test password reset/disable, owner-only revoke, invalid token vs cookie ambiguity, and root/Bot token rejection. Run targeted tests and typecheck.

## Task 2: Publication and internal channel schema

**Files:** `src/domain.ts`, `src/storage/registry.ts`, `src/admin/admin-service.ts`, `src/admin/console-assets.ts`, publication/provider tests and exhaustive provider consumers (except app/workbench adapter).
**Produces:** AgentDefinition.pzoneAccess persisted through creation, edits and revisions; provider `chat` supported in channel/event persistence; account admin cannot access chat installations or their contents.

- [x] Write failing migration and revision tests for default off, private/public round trip and old database migration.
```ts
const agent = registry.createAgent({ displayName:'Shared', modelId:'m', pzoneAccess:'public' });
expect(registry.getAgent(agent.agentId)?.pzoneAccess).toBe('public');
```
- [x] Add publication controls to existing Agent form; display bound capabilities/KBs as the shared service scope. Keep chat connections system-managed, hidden from editable user channel lists.
- [x] Add chat provider schema migrations and enforce privacy on account admin direct/list/export mutation entrypoints for chat installations; test guessed installation IDs as well as lists.
- [x] Run targeted registry/admin tests and typecheck. Do not edit auth files or platform Chat API.

## Task 3: Durable platform Agent pool and Room service

**Files:** new `src/chat/{model,directory,store,http}.ts`, `tests/chat-{store,http}.test.ts`.
**Consumes:** task 1 chatUser and task 2 publication metadata.
**Produces:** wire endpoints above; durable room/membership/message/run records; authenticated dispatch port.

- [x] Test two visitors calling one public Agent receive different rooms; concurrent direct open and idempotent send return existing identities.
```ts
expect(openDirect(userB, agent).id).not.toBe(openDirect(userC, agent).id);
expect(listRooms(userA)).toEqual([]); // Agent ownership alone is not membership.
```
- [x] Implement a directory of enabled accounts' published Agent projections using canonical tenant paths and only safe metadata. Re-read publication revisions at invocation/output admission.
- [x] Implement SQLite room, member, message and run tables with transactional send admission and stable runtime keys; persist actor identities independently of login handles.
- [x] Implement account-authenticated HTTP and SSE with bounds, pagination, membership checks and clean shutdown. Keep authorization separated from execution.
- [x] Test private/off/disabled/nonmember, withdrawn-and-republished old runs, replay body mismatch, revoked tokens during SSE and group API capability rejection.

## Task 4: Account worker runtime bridge

**Files:** new `src/channels/chat/{adapter,bridge}.ts`, `src/app.ts`, `src/channels/workbench/adapter.ts`, worker bridge tests and `tests/chat-integration.test.ts`.
**Consumes:** task 3 dispatch records and output admission; existing Registry, Dispatcher and AccountWorkerPool.
**Produces:** actual Agent execution, streaming and finalized messages for the platform Room.

- [x] Add a system chat connection and explicit binding before inbox acceptance; use internal keys containing both room and Agent identity.
```ts
expect(binding(room, agentA).workspaceId).not.toBe(binding(room, agentB).workspaceId);
```
- [x] Serve internal worker endpoints only with worker credentials on the leaf; block account proxy access to these endpoints. Bridge methods carry stable room/message/run identities, not client-supplied authors.
- [x] Integrate the Chat API into existing serve HTTP lifecycle and leaf Chat adapter into router; account workers remain independent and old Workbench behavior remains intact.
- [x] Relay durable output into platform history with publication epoch checks; cancel obsolete runs, repair interrupted streams and use idempotent delivery on retry.
- [x] Test a fake runtime end-to-end through platform → owner worker → isolated installation → SSE, including recovery and revocation. Assert no call to PZone.

## Task 5: pzone-chat VoxLoom backend and account UI

**Files (pzone repo):** `tui/src/{api,config,main,store,types}.ts[x]`, new `tui/src/voxloom-api.ts`, login/sidebar/dialog components, relevant `tui/test/*`, chat usage docs.
**Consumes:** shared wire contract; backend is explicitly `voxloom` or legacy `pzone` and saved credentials are backend+server-bound.

- [x] Test protocol adapter against representative HTTP/SSE fixtures, including bearer and cookie modes and registration error mapping.
- [x] Implement VoxLoomApi translating actor kind agent to the existing bot UI shape; select by stable AgentRef (encoded actor ID or maintained lookup), never display name.
- [x] Add registration and user-token login screens, terminal token issuance/revocation entry, explicit server/backend choice and clear credential lifecycle. Save no passwords.
- [x] Render own/shared Agent groups with owner names; capabilities hide group actions in VoxLoom V1 and retain legacy PZone groups.
- [x] Clear state and abort obsolete work on logout/identity change; test late responses and SSE do not repopulate another account.
- [x] Run TUI tests, typecheck, compile; verify standalone binary startup without PZone process.

## Task 6: Integration, review and submission

**Files:** integration tests, operator docs, final fixes to preceding tasks.

- [x] Run a disposable fake-model server and VoxLoom instance; register users through the new client adapter, publish Agent fixtures, verify own/shared visibility, direct streaming and token login.
- [x] Exercise cross-account denial, owner-private history, revoke/re-publish and restart recovery with actual HTTP routes.
- [x] Run `bun install --frozen-lockfile`, `bun test`, `bun run typecheck`, `bun run verify` in VoxLoom; run pzone root tests plus TUI typecheck/test/build.
- [x] Obtain fresh independent review of full integration; fix actionable findings and re-run relevant checks.
- [x] Commit only task files, integrate/push VoxLoom alibaba/master and cherry-pick to origin/main, plus submit pzone to its origin/main. Verify both VoxLoom histories contain identical task changes.

## Execution record

Implementation is authorized by the user's explicit “开工吧”. Parallel ownership is auth, publication/schema and TUI; the primary agent owns platform Room service and runtime integration. Progress and decisions live in `.superpowers/sdd/agent-pool-chat-progress.md` within the VoxLoom implementation worktree.

## Implementation review adjustments

- Shared chat runs in a separate `chat-sandboxes` worker pool. OS isolation is optional and disabled by default for account and Chat workers; `VOXLOOM_ACCOUNT_SANDBOX=1` enables it. Both modes support Chat and retain Room authorization and separate worker data; only the enabled mode provides OS-level file/process isolation.
- V1 uses a hard tool-free completion, persisted before delivery for stable replay. It does not expose filesystem/process, project execution, KB/MCP or background tasks, and currently emits an aggregated answer rather than token deltas.
- Session snapshots include an event cursor. TUI live reconnection resumes from that cursor without replaying historical pages, and temporary connection failures preserve credentials.
- Review regressions cover remote logout, cancellation before worker admission, oversized output, failed streams and permanent worker protocol errors.
- Final validation evidence is recorded in the task delivery report.

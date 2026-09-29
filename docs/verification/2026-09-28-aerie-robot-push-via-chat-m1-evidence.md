# Aerie → VoxLoom robot push via Chat: M1 (VoxLoom) and M2a (Aerie plugin) evidence, 2026-09-28

- Design: `docs/superpowers/specs/2026-09-28-aerie-robot-push-via-chat-design.md`. The owner decisions D1–D5 are recorded in §6 and the implementation notes in §7.
- Starting points: VoxLoom `82cbe35` and Aerie as on disk. flyclaw-runtime `7269a30d` is unchanged.
- Nothing is committed: this session cannot run git on the box (no shell and no `.git` write). Nothing is pushed.
- **Status (2026-09-28, after review):** the owner committed M1 locally as VoxLoom `5504f04` (on `82cbe35`). M2b/M3 landed in Aerie `3c71c4b`, so "Not done / next" below is historical. The unified review is `2026-09-28-aerie-robot-push-unified-review.md` (PASS WITH NITS), and nit closure is in `2026-09-28-aerie-robot-push-nit-closure.md`.

## What landed

### VoxLoom (M1)

| Area | Change |
|---|---|
| Tokens (D3) | `account_access_tokens.push_initiate` exposed as `scopes: ["chat","robot_push:initiate"]`. `POST /api/auth/v1/tokens {"scopes":[…]}` issues it from a password session only. `AccountHttp.pushInitiator()` accepts only a bearer token carrying the scope. |
| Ingest (D2/D4/D5) | `src/chat/push-intent.ts` holds the v2 schema and `pushIntentMismatch`. `ChatHttp` messages POST takes an optional `push_intent`, refusing it with `push_intent_scope_required`, `push_intent_invalid`, `push_intent_room_not_direct`, `push_intent_owner_required`, `push_intent_requester_mismatch` or `push_intent_source_mismatch`. `ChatStore` re-checks the room and owner, persists `chat_runs.push_intent_json`, and refuses a replay that changes the envelope. |
| Worker admission | `chatRunSchema` re-validates the envelope (direct room, human initiator is the author and the owner, verbatim text). `ChatAdapter` is the only producer of `ChannelEvent.pushIntent`, with `verifiedBy: "chat_scoped_token"`. |
| Dispatch | Only a Chat, direct-room, human-authored event with a verified envelope becomes a hostGrant, with `capabilities: ["robot_push"]`, policy `{origin: chat_push_intent, confirmAlways, destinationRobotId}` and `requestText = source_text`. That turn runs as a normal Runtime run with no skills, knowledge or web access, and the Chat instruction swaps "You have no tools" for "Your only tool is robot_push". Every other Chat turn stays completion-only with no grant. The confirm and cancel commands are handled in a Chat direct room before any run. |
| Runtime | `#robotPushGrant` binds only for a Chat installation with the policy. A Chat installation without the policy, or the policy on a non-Chat installation, gets nothing. A run carrying the policy gets no `group_memory`, host skills or routine. The grant records origin, `confirm_always` and destination (registry v52). |
| Broker | `confirmAlways` means never direct (D1). A pinned destination refuses other robots with `destination_mismatch` (explicit message and next step). `list` shows `confirmation: always` and `requested_by_user`. |
| Confirmation | The scheduler sends a Chat-origin prompt as `audience: "requester_notice"`. `ChatAdapter` emits it as a `host_notice` output, only on push-intent runs, and keeps the run open until the prompt is recorded (`AnnouncementStore.hasUnpromptedRequest`). The platform stores it in `chat_host_notices`, outside messages and snapshots, and serves it only to the initiator: a `host_notice` live event and `GET /rooms/:id/notices`, both for the scoped bearer only. |
| Docs and skill | Design status, decisions and notes. `skills/voxloom/SKILL.md` and `references/robot-push.md` cover v2, the ingest codes and `destination_mismatch`; the skill validator passes. The Aerie section is in `docs/operators/robot-delivery.md`. `CHANGELOG.md` records schema 52. |

### Aerie (M2a, `packages/voxloom-plugin`)

- **`src/push-intent.ts`:**
  - envelope builder (always-confirm, verbatim `source_text`);
  - deterministic recognition helper (VoxLoom's verb and destination vocabulary);
  - `robotPushNoticeCode`, `robotPushCommand`;
  - scope and error-code constants.
- **`src/client.ts`:** `send(..., { pushIntent })`, `notices(roomId)`, and the `push_intent_*` codes passed through `VoxLoomPluginError`.
- **Unchanged:** facilitation (`askVoxLoomAgentWithPlugin`, `conductVoxLoomDiscussion`) never attaches an envelope.
- **Doc:** `aerie/docs/superpowers/specs/2026-09-28-voxloom-robot-push-plugin.md`.

## Tests

### VoxLoom: `tests/chat-robot-push-intent.test.ts` (new, 11 tests)

- **Token scopes:** issuance, invalid scope, token-cannot-mint, and `pushInitiator` for scoped, other-user, unscoped, cookie, and bearer plus cookie.
- **Ingest refusals:** each code; nothing is admitted on refusal.
- **Accepted envelope:** it rides on the run; a replay that adds, drops or changes it gets 409; a plain message still has no envelope.
- **Host notices:** not in messages; recipient-only events; a plain run cannot carry one; the endpoint refuses a cookie session.
- **Worker admission re-check:** group room, non-owner, forged requester, non-verbatim text, and `confirm` other than `always`; a valid envelope sets `event.pushIntent`.
- **Dispatch:** the push turn gets a robot_push-only grant with the policy, no isolation and no skills, knowledge or web access; a plain Chat turn stays isolated with no grant.
- **Agent-authored trigger** carrying an envelope is rejected.
- **Broker, D1:** a named robot still needs confirmation.
- **Broker, destination:** `destination_mismatch` with an explicit message; `requested_by_user` in `list`.
- **Confirmation flow:**
  - the prompt is a host notice and never a room message;
  - the run stays open until the prompt is handed over;
  - an intruder cannot confirm (the intruder's reply is asserted since the nit closure; before that it was shown only by the owner's later confirm succeeding);
  - the requester's `确认推送 CODE` confirms before any model run.
- **RuntimeHost (real embedded Runtime):**
  - Chat without the policy gets no tool;
  - the policy on DingTalk gets no grant;
  - Chat with the policy gets robot_push only, with no `group_memory` or routine, and the result is `needs_confirmation`.

**Mutation checks:**
- With the D1 guard removed from the broker, 4 tests fail.
- With every Chat turn forced back to isolation, the dispatch test fails.

**Updated expectations:**
- `account-tokens.test.ts` now includes `scopes` in the issue/list responses and `push_initiate` in the stored row.
- Registry version literals move 51 → 52. The memory tests carry only the literal and comment change (`memory-binding-epoch`, `memory-m2-schema`, `memory-m3-flows`, `memory-m4-upgrade`, `memory-m5-prompts`, `memory-m6-group-memory`), as does `automation-registry`.

### Aerie: `packages/voxloom-plugin/test/push-intent.test.ts` (new, 4 tests)

- recognition;
- envelope validation;
- client body shape, `notices`, and refusal-code pass-through;
- command and code helpers.

## Runs (cloud sandbox, Bun 1.3.13)

| Command | Result |
|---|---|
| VoxLoom `bunx tsc --noEmit` | exit 0 |
| VoxLoom `bun test tests/chat-robot-push-intent.test.ts` | 11 pass, 0 fail |
| VoxLoom `bun test tests/chat-*.test.ts tests/account-*.test.ts tests/notify-*.test.ts tests/announcement-*.test.ts tests/runtime-chat-isolation.test.ts` | 509 pass, 6 fail. All 6 are this sandbox's environment failures: bwrap ×4, compiled metadata, real chat workers with OS sandbox. |
| VoxLoom `bun test tests/memory-*.test.ts tests/doctor.test.ts tests/registry*.test.ts tests/automation-registry.test.ts` (after the version bump) | 510 pass, 0 fail |
| VoxLoom `bun test` (full) | 2481 pass, 7 skip, 5 todo, 7 fail. The 7 are the known environment failures: skill CLI, bwrap ×4, compiled metadata, real chat workers. |
| Aerie `cd packages/voxloom-plugin && bun test` | 10 pass, 0 fail |
| Aerie plugin `tsc --noEmit -p packages/voxloom-plugin` | Only the pre-existing `test/ask-agent.test.ts(21,3) TS2741 'preconnect'`, which comes from the bun-types version. There are no errors in new code. |

## Not done / next

- **Aerie M2b (desktop wiring).** Find the `@voxloom/plugin` call sites in `aerie-desktop/webview/{app,components,contexts,hooks}`, then build:
  - scoped-token setup;
  - composer recognition, with UI confirmation for model suggestions;
  - verbatim refusal display.
- **Aerie M3 (confirmation card).** Render `host_notice` / `notices()`; the click posts `robotPushCommand`; expiry and cancel states.
- **Known limits (VoxLoom).**
  - Delivery-failure notices after the push run closed are dropped for Chat.
  - The platform's 10-minute run limit bounds how long a run can wait for its prompt.
- **Owner.**
  - Commit both working trees locally; no push, and not dual-remote for Aerie until the owner submits.
  - Run `bun run verify` on macOS.
  - Registry 52 is a forward migration: stop instances and back up first.

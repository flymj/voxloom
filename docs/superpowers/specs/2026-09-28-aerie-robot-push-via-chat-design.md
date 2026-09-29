# How Aerie gets a connected VoxLoom Agent to push (evolved design)

Status:
- **Owner decisions D1–D5 are locked (2026-09-28, §6).**
- **M1 (VoxLoom) is implemented** (§8).
- **M2a (Aerie plugin) is implemented.**
- M2b and M3 (Aerie desktop) remain.

This design supersedes the host sections of `2026-09-28-aerie-robot-push-intent-protocol.md`: that note's envelope is refined here into `voxloom.push_intent.v2`, and its invariants are kept. Owner ask: 「aerie里怎么让连上的voxloom agent推送呢？演化一下」.

Repos: VoxLoom `82cbe35`; Aerie (`/workspace/fly-family/aerie`) as on disk. Aerie facts marked *(brief)* came from the owner's brief when this design was written. They were later checked against `packages/voxloom-plugin` during M2a and hold. The plugin calls Chat HTTP (`/api/chat/v1/rooms/:id/messages`) with a `cookie` or `token` credential, and `askVoxLoomAgentWithPlugin` sends through `client.send`.

## 1. Baseline (verified in VoxLoom unless marked)

| Fact | Where |
|---|---|
| *(brief)* Aerie reaches VoxLoom through `packages/voxloom-plugin`, which calls Chat HTTP `/api/chat/v1/rooms/:id/messages`; facilitation asks Agents via `askVoxLoomAgentWithPlugin`. | Aerie |
| Chat HTTP authenticates a **VoxLoom account**: a password session cookie, an unscoped per-user access token `vlu_…` (issued only from a password session, `/api/auth/v1/tokens`), or a guest token `vlg_…`. A message is admitted as that account's human actor `human:<userId>`. | `src/chat/http.ts`, `src/accounts/http.ts` |
| The account worker's `ChatAdapter` turns an admitted run into a `ChannelEvent`: `provider:"chat"`, `senderId = run.author.id`, `senderKind = author.kind==="agent" ? "bot" : "human"`. It binds one installation per (room, Agent) conversation. Agent-to-Agent handoffs carry `chainId` and an agent author. | `src/channels/chat/adapter.ts`, `run-context.ts` |
| `humanTriggeredEvent` returns **false for every `provider === "chat"` event**. The dispatcher also withholds `hostGrant` and skips `handleRobotPushCommand` whenever a Chat room snapshot (`chatRoomPrompt`) exists. The room instruction tells the Agent "You have no tools", and Chat runs set `chatIsolation`. | `src/runtime/host-grant.ts`, `src/dispatch/dispatcher.ts` |
| A Chat reply is a **published room message** tied to the triggering run (`ChatAdapter.#send`). It enters later room snapshots, so anything the host posts there becomes Agent-visible history. | `src/channels/chat/adapter.ts` |
| The confirmation prompt (content preview and `确认推送 CODE`) is sent by the announcement scheduler to the requester's origin conversation. | `src/announcements/scheduler.ts` `#promptConfirmations` |
| Already landed: explicit `robot_push` refusals (`robot_push 已拒绝（code）：… 下一步：…`); `skills/voxloom` robot push section and `references/robot-push.md`; the v1 envelope note. | `82cbe35` |

**Consequence.** Today, "Aerie @-mentions the Agent and says 推送" produces a Chat run with no `robot_push` tool, or `run_not_eligible` if a grant were somehow looked up. That is correct fail-closed behaviour. It is not a bug to paper over.

## 2. Why Chat cannot simply start granting

Chat does carry an authenticated account, but four things make a plain Chat message unsafe as push authority:

1. **Authorship is not humanity.** The account token proves which account is calling, not that a person typed the text. Aerie's facilitation model posts through the same plugin and token *(brief)*. Text Aerie composed is indistinguishable from text the human typed.
2. **Openness.** A robot binding inherits the Agent's openness. A `pzoneAccess: public` or `registered` Agent would let any registered user, or a guest, push to the owner's DingTalk group.
3. **The code would leak.** A confirmation prompt posted as a room message becomes part of every later snapshot, so the Agent (and Aerie's facilitation context) would see `确认推送 CODE`.
4. **Chat tooling is off by design.** `ROOM_INSTRUCTION` says there are no tools, and group rooms mix several humans and Agents.

So the design keeps "Chat grants nothing" as the default. It adds exactly one narrow, explicitly authenticated way in.

## 3. Recommended path: Chat with a push-intent envelope and a scoped operator token

The existing Chat transport is evolved. There is no new delivery transport and no Aerie webhook. The loop stays the same: Aerie posts the human's turn to the Agent's Chat room. The Agent runs with `robot_push`, calls `robot_push.send`, and VoxLoom confirms with the same human and delivers through its robot sink.

```
Aerie desktop user types "把周报推送到运维群"
  → Aerie (host code, not the model) recognizes push intent in the human's own input
  → Aerie posts the turn to the Agent's direct Chat room with
      Authorization: Bearer <vlu_ token with scope robot_push:initiate>
      body + push_intent (v2 envelope)
  → VoxLoom ChatHttp validates the envelope against the token, room, author and Agent policy
  → the account worker ChatAdapter carries a verified pushIntent on the ChannelEvent
  → Dispatcher: this event, and only this one, gets a robot_push-only HostRunGrant
      (anchor from the verified human text; confirmation forced; quotas as usual)
  → The Agent calls robot_push.list / robot_push.send
  → Broker creates the request; needs_confirmation (always, for Chat-originated grants)
  → Scheduler posts a HOST NOTICE (not a room message) to the requester in that room
  → Aerie renders a confirmation card; the human clicks → Aerie posts 确认推送 CODE as that human
  → VoxLoom handles the command before any run; the robot sink delivers to DingTalk
```

### 3.1 Recognition (Aerie)

- Push intent is detected **only in the desktop user's own input**. That means the text the person typed into Aerie's chat or facilitation composer in this turn, together with any destination the person picked in UI.
- It is detected by Aerie **host code**: a deterministic check that reuses VoxLoom's verb and destination vocabulary (推送/发到/发送到/同步到/转发到 + 群/机器人, or a robot name the person typed). It can also come from an explicit UI action ("推送到群…" menu or button).
- Aerie's facilitation model may *suggest* a push. The suggestion becomes an envelope only after the person confirms it in UI. A model suggestion alone never produces an envelope.
- Aerie must not:
  - derive push intent from Agent replies, discussion transcripts, memory, skills or documents;
  - paraphrase the person's words into `source_text`;
  - attach an envelope to a facilitation-authored message;
  - retry after a refusal under a different robot name.

### 3.2 Placement (transport)

The turn goes through **Chat message POST, extended**. There is no Workbench-equivalent owner surface for Aerie. The Workbench owner surface makes a named-robot push direct, and a remote desktop client must not inherit that.

No new host-to-host path is added either. Chat already carries an authenticated human account; what it lacks is (a) proof that the push intent is the human's own, and (b) a scope. Both are added:

- **Scoped access token.** `vlu_` tokens gain optional scopes. Aerie gets a token with `chat` + `robot_push:initiate`, issued from a password session (the existing `#tokenManager` rule) and labelled by device. An unscoped legacy token keeps today's behaviour: it can chat but never initiate a push. Revoking the token ends the capability.
- **Envelope field.** `POST /api/chat/v1/rooms/:id/messages` accepts an optional `push_intent`. ChatHttp rejects the whole message with a 4xx code when the envelope is present but invalid. It is never silently accepted as plain chat, so Aerie shows the reason.
- **Admission rules** (all must hold, otherwise refuse the envelope; the plain message is not admitted either):
  - The caller is a non-guest account user, authenticated with a token carrying `robot_push:initiate`. Cookie sessions from the web UI are **not** eligible in M1; the owner decides later whether the web composer gets a UI path.
  - The room is `direct`, with that one Agent.
  - The author is the human caller (`human:<userId>`), with no `chainId` handoff.
  - The target Agent's owner account equals the caller (`ownerAccountId === userId`). See open decision D2.
  - The Agent is enabled and local, and has at least one enabled robot binding.
- The ChatAdapter copies the **verified** envelope into `ChannelEvent.pushIntent`, along with `pushIntentVerifiedBy: "chat_scoped_token"`. It has no other source for that field. PZone, DingTalk and Feishu adapters never set it.

### 3.3 Identity and confirmation

- **Grant subject:** the VoxLoom Agent (as today). **Requester:** the VoxLoom account `human:<userId>`, which is also the Aerie operator's account. `requested_by` in the envelope must equal it.
- The grant is recorded under the run's `client_request_id` as usual. Its fields:
  - `source: "conversation"`;
  - `installationId`: the Chat (room, Agent) installation;
  - `senderId: human:<userId>`;
  - `requestText`: the envelope's `source_text`, verified as a substring of the message body;
  - new `origin: "chat_push_intent"`;
  - new `confirmAlways: true`.
- **Confirmation is always required for Chat-originated grants** (M1–M3), whatever the anchor says. VoxLoom cannot prove a human typed the words, so the explicit click is the proof.
- **Host notice, not a room message.** The scheduler delivers the Chat prompt through a new Chat "host notice" record. It is addressed to the requester's user id in that room and exposed on `/live` and a `GET …/notices` endpoint. It is **excluded from room snapshots**, so neither the VoxLoom Agent nor Aerie's facilitation context sees the code.
- **The same person answers.** The Aerie UI shows the preview and code from the notice with 确认/取消 buttons. A click posts `确认推送 CODE` (or `取消推送 CODE`) as a plain message from the same account in the same room. The dispatcher's `handleRobotPushCommand` runs for this Chat event before any run starts, and only for the requester (existing rule).

  The command handling needs a Chat branch. The command itself needs no envelope and no scope, because the code is the authority and it can only come from the host notice. An Agent-authored message can never confirm, because its author kind is `agent`.

### 3.4 Envelope `voxloom.push_intent.v2`

```json
{
  "schema": "voxloom.push_intent.v2",
  "requested_by": "human:<userId>",
  "source_text": "<verbatim span the person typed that asks for the push>",
  "source_kind": "typed" | "ui_action",
  "destination": { "robot_id": "<optional>" },
  "confirm": "always",
  "client": { "name": "aerie", "version": "<semver>", "device_label": "<token label>" }
}
```

| Field | Rule |
|---|---|
| `requested_by` | Must equal the authenticated caller and the message author. |
| `source_text` | Required, 2–2000 characters, and must occur verbatim in the message body. It becomes the grant's `requestText`, so the intent anchor is still computed by VoxLoom (`robotPushIntentAnchor`). An anchor only affects which robot counts as named; it never skips confirmation for Chat. |
| `source_kind` | `typed` (the composer text) or `ui_action` (a menu or button). Audit only; confers nothing. |
| `destination.robot_id` | Optional. When present it must be an enabled robot bound to the Agent; `send` to any other robot is refused with the new code `destination_mismatch`. Narrow only. |
| `confirm` | Only `always` is accepted in v2. There is no value that skips confirmation. |
| `client` | Audit only. |

Invariants carried from v1:
- The envelope never grants on its own: all admission rules apply.
- It never anchors: VoxLoom computes the anchor.
- It never confirms and never skips confirmation.
- Memory, knowledge, skills and earlier messages never authorize a push.
- A host never gets robot credentials and never delivers.
- The Workbench owner surface is not used for Aerie.

### 3.5 Agent tool use (unchanged)

The granted run gets `robot_push` only. It gets **no** `host_skills` and no `group_memory` from this path; the grant scope is `["robot_push"]`. For this run the room instruction drops "You have no tools" in favour of the standard `robotPushInstruction`.

The Agent calls `robot_push.list` and `robot_push.send`. Refusals use the explicit form already shipped; new codes are `destination_mismatch` and, at ingest, `push_intent_invalid:*` returned to Aerie by HTTP. Aerie never calls the robot, and never calls `send` on the Agent's behalf.

### 3.6 Skill surface (one contract, two hosts)

- **`skills/voxloom` (VoxLoom repo, authoritative):** `references/robot-push.md` owns the envelope schema, the admission rules, the confirmation flow, and the refusal and ingest error codes. `SKILL.md` keeps the stable rules: no side channel, never answer codes, memory is not authority.
- **Aerie side (Aerie repo):** a short doc or skill note in the voxloom plugin that *points to* the VoxLoom reference and adds only Aerie specifics:
  - where recognition runs;
  - that the facilitation model cannot create envelopes;
  - how the confirmation card renders;
  - token scope setup.

  It must not restate the security rules differently. The plugin pins the envelope `schema` version it speaks.

## 4. Changes by repo

| VoxLoom | Aerie |
|---|---|
| Token scopes on `vlu_` (`chat`, `robot_push:initiate`), issued from a password session; token list shows scopes | Request and store a scoped token per device; setup UX |
| `push_intent` validation in ChatHttp; run schema field; ChatAdapter → `ChannelEvent.pushIntent` | Host-side recognition in composer and facilitation; attach the envelope only on human input |
| `chatPushEligible(event)` (verified envelope only); dispatcher grant with scope `["robot_push"]` and `confirmAlways`; room instruction variant | Never attach an envelope to model-authored messages; no webhook, no credentials |
| Broker: `confirmAlways`, `destination_mismatch` | Relay explicit refusals verbatim in the UI |
| Chat host notices (excluded from snapshots) and the scheduler route for Chat origins; Chat branch for `确认推送/取消推送` | Confirmation card from host notices; click posts `确认推送 CODE` as the user |
| `skills/voxloom` reference v2; operator doc | Plugin doc pointing to the VoxLoom reference |

## 5. Phasing

| Phase | Content | State |
|---|---|---|
| **M0 contract + skill** | Explicit refusals; `skills/voxloom` robot push section and reference; the v1 note | **Done** (`82cbe35`) |
| M0' | This design; `references/robot-push.md` points here and documents v2 | **Done** with M1 |
| **M1 wire the envelope on ingest (VoxLoom)** | Token scopes; ChatHttp validation; ChatAdapter field; the dispatcher's push-intent check; robot_push-only grant with `confirmAlways`; broker `destination_mismatch`; Chat host notices plus the confirm command branch. Tests: guest, unscoped or cookie caller refused; group room refused; non-owner refused; `source_text` not in body refused; Agent-authored or chained refused; code absent from snapshots; only the requester confirms. | **Done** (uncommitted working tree on `82cbe35`; see §8 and the evidence note) |
| **M2a Aerie plugin** | `packages/voxloom-plugin`: envelope builder, deterministic recognition helper, `send(..., { pushIntent })`, `notices()`, `push_intent_*` error codes, command and notice helpers | **Done** (Aerie working tree; `docs/superpowers/specs/2026-09-28-voxloom-robot-push-plugin.md`) |
| **M2b Aerie desktop recognition + attach** | Call sites in `aerie-desktop`; scoped-token setup; composer recognition (human input only, UI confirm for model suggestions); relay refusals | Not started |
| **M3 confirmation UI in Aerie** | Render host notices as a card; the click posts the command; expiry and cancel states; delivery status | Not started |
| Later (owner) | Direct send for owner-typed turns; non-owner initiators; web composer path; group rooms | Only if the owner reopens D1, D2, D4 or D5 |

## 6. Owner decisions (locked 2026-09-28)

| # | Decision | Where it is enforced |
|---|---|---|
| **D1** | Chat-originated pushes **always** require `确认推送 CODE` (M1–M3). | The envelope accepts only `confirm: "always"`. The grant is recorded with `confirm_always=1`. `RobotPushBroker.send` never sends directly for such a grant. |
| **D2** | **Only the Agent's owner** may initiate. | ChatHttp (`push_intent_owner_required`), `ChatStore.admitMessage`, and the worker's `chatRunSchema` (`initiatorUserId === ownerAccountId`). |
| **D3** | **Scopes on the existing `vlu_` tokens**, not a separate Aerie operator credential. | `account_access_tokens.push_initiate` (`robot_push:initiate`), issued only from a password session (`POST /api/auth/v1/tokens {"scopes":[...]}`). `AccountHttp.pushInitiator` accepts only a bearer token carrying that scope. |
| **D4** | **Aerie only first.** The same path is not opened on web Chat. | Cookie sessions, guests and unscoped tokens get `push_intent_scope_required`. Host notices (`/rooms/:id/notices`, `host_notice` live events) are served only to a scoped bearer. Answering a push (`确认推送/取消推送 CODE` in a direct room) also needs that scoped client (`push_confirm_scope_required`). |
| **D5** | **Group rooms are excluded.** | ChatHttp, `ChatStore` and `chatRunSchema` refuse with `push_intent_room_not_direct`. `ChatStore.#hostNotice` ignores non-direct runs. |

## 7. M1 implementation notes (VoxLoom)

- **Schema.** Registry v52:
  - `account_access_tokens.push_initiate`;
  - `robot_push_grants.origin` / `confirm_always` / `destination_robot_id`.

  The Chat store adds `chat_runs.push_intent_json` and `chat_host_notices`.
- **Ingest (platform).**
  - `src/chat/push-intent.ts` holds the schema and `pushIntentMismatch`.
  - `ChatHttp` messages POST takes an optional `push_intent`.
  - Refusal codes: `push_intent_scope_required`, `push_intent_invalid`, `push_intent_room_not_direct`, `push_intent_owner_required`, `push_intent_requester_mismatch`, `push_intent_source_mismatch`.
  - A replay under the same idempotency key cannot add, drop or change the envelope (`idempotency_conflict`).
- **Worker.**
  - `chatRunSchema` re-validates the envelope, and `ChatAdapter` is the only producer of `ChannelEvent.pushIntent` (`verifiedBy: "chat_scoped_token"`).
  - The dispatcher turns only a Chat direct-room, human-authored event with a verified envelope into a hostGrant. That hostGrant carries `capabilities: ["robot_push"]` and a `robotPush` policy, and its `requestText` is the verbatim `source_text`.
  - Every other Chat turn stays completion-only with no grant.
- **Runtime.**
  - The push-intent turn runs as a normal Runtime run instead of completion-only, because a completion-only run has no tools.
  - It has no repository, no Agent Skills, no knowledge bases and no web access.
  - Its host capabilities are `robot_push` only; `group_memory`, `host_skills` and routines are withheld.
  - The Runtime still requires a native capability of `read` or `read+write`, so the run has read access to its own per-room Chat workspace. Nothing else is exposed.
  - `RuntimeHost.#robotPushGrant` refuses a Chat installation without the policy, and the policy on a non-Chat installation.
- **Confirmation.**
  - The scheduler sends a Chat-origin prompt as `audience: "requester_notice"`. `ChatAdapter` emits it as a `host_notice` output on the push run, and the run stays open until the prompt is recorded.
  - The platform stores the notice outside `chat_messages`, so it is never in snapshots, history or relays, and serves it only to the initiator's scoped client.
  - `确认推送 CODE` / `取消推送 CODE` from the requester in the same direct room is handled before any run (routine commands stay unavailable in Chat).
  - Confirmation therefore needs three things: the scoped client, the code, and being the requester. `ChatHttp` refuses the fixed command text in a direct room from a web session, guest or unscoped token with `push_confirm_scope_required`, before admission. The dispatcher then applies the requester-only rule. Other text, and group rooms (which have no push path), are unaffected.
  - The live stream re-reads the scope whenever a `host_notice` is due, and a skipped notice still advances the stream cursor. Revoking the token ends the stream at the next tick (≤ 250 ms), because every tick re-authenticates the credential. Scopes cannot change on an existing token.
- **Known limits.**
  - Delivery-failure notices after the push run has closed have no Chat run to ride on and are dropped. Aerie sees the command reply ("已确认，正在推送…") but not the later delivery result. This is an M3 follow-up.
  - The platform's 10-minute run limit also bounds how long a push run can wait for its prompt; in practice the prompt is written within one scheduler tick.

## 8. What must not happen (all phases)

- **No parallel delivery channel.** Aerie never calls a DingTalk webhook, never holds robot credentials, and never sends a push itself.
- **Authority comes only from the human's authenticated turn.** Facilitation output, discussion transcripts, memory, knowledge and skills (including this one) are never push authority.
- **Only `robot_push` among host capabilities.** A push-intent run gets no other host capability (no `group_memory`, host skills or routines) and no repository, skills, knowledge or web access. It keeps the Runtime-mandatory native `read` of its own per-room Chat workspace (§7), which holds only that room's material. Stripping native capabilities needs a Runtime change and is not planned.
- **Bot-authored Chat stays excluded.** Unauthenticated, guest, unscoped, cookie and bot- or Agent-authored Chat messages keep granting nothing.
- **The confirmation code stays hidden.** Aerie's model and the VoxLoom Agent never see a code, and Aerie never answers one without the person's click.
- **No web confirmation path.** Web sessions, guests and unscoped tokens can neither read a code nor answer one (D4).

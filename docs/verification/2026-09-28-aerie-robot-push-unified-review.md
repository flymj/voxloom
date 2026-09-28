# Unified review: Aerie → VoxLoom robot push via Chat (2026-09-28)

**Reviewed tips (local, not pushed)**

| Repo | Tip | Diff base | Commits in scope |
|---|---|---|---|
| VoxLoom | `5504f04` | `1ffb84d` (= `82cbe35^`) | `82cbe35` (explicit refusals and skill), `5504f04` (M1 push_intent) |
| Aerie | `3c71c4b` | `da13529` | `86c17b5` (M2a plugin), `3c71c4b` (M2b/M3) |

**Contract**
- Design `docs/superpowers/specs/2026-09-28-aerie-robot-push-via-chat-design.md`: §6 D1–D5, §7 and §8.
- Skill `skills/voxloom/references/robot-push.md`.
- Aerie note `docs/superpowers/specs/2026-09-28-voxloom-robot-push-plugin.md`.

## 1. Verdict

**PASS WITH NITS**

All five locked decisions are enforced on the server, and none depends on Aerie behaving well:

| Decision | Where it is enforced |
|---|---|
| D1: always confirm | The broker's `confirmAlways` check, and the grant policy that the dispatcher sets. |
| D2: owner only | Ingest, the store, and the worker schema check. |
| D3: scoped `vlu_` token | `pushInitiator`. |
| D4: Aerie only | Cookie sessions and guests are refused at ingest, and host notices go only to scoped clients. |
| D5: direct rooms only | Ingest, the store, the worker schema, and the dispatcher. |

I found no privilege escalation, no bypass of the confirmation, and no path where the model or the room sees a confirmation code. The nits below are hardening, test depth, and stale evidence text. None of them should block shipping.

## 2. Blockers

None.

## 3. Nits

**N1: Push runs keep native `read` access (design §8 wording versus implementation).**
- A push-intent run is a real Runtime run. It keeps the Runtime-mandatory native `read` on the per-room Chat workspace, through `conversationRunAuthority` with `hasCoding: false`. Its only host capability is `robot_push`.
- This deviation is written down in design §7 (line 203), but §8 still says "robot_push only". Either reword §8 to say "host capabilities: robot_push only (native read of the room workspace remains)", or strip native capabilities for push runs once the Runtime allows it.
- There is no data leak today: the per-room workspace holds only this room's own material.

**N2: A cookie session can send the confirm command.**
- The Chat confirm branch (`dispatcher.ts` ~688–706) runs `handleRobotPushCommand` for any human text in a Chat direct room. It does not know whether the message came from a scoped bearer or a web cookie. So the owner's web session can confirm, if it somehow has the code.
- In practice this is contained: the code is served only to a scoped client, both through `GET /notices` and the `host_notice` SSE event, and the store's requester-only rule still applies.
- D4 (push starts only in Aerie) is not broken, because starting a push still needs the envelope. Either document "confirmation is by code possession plus being the requester", or have ingest mark scoped-client messages and gate the branch on that mark.

**N3: Two limits in the SSE `host_notice` filter (`chat/http.ts` ~190, ~354).**
- `pushClient` is computed once, when the connection opens. A token whose scope is revoked keeps receiving `host_notice` events until it reconnects. Ingest and `/notices` re-check on every request, so this affects only the live stream.
- A skipped `host_notice` does not advance `cursor`, the same as the existing membership skip. A cookie stream would stall only after 200 such events in a row, which is practically unreachable.

**N4: Test depth (the happy path plus the main refusals are covered; these are not).**
- No VoxLoom ingest test for a guest (`vlg_`) with an envelope. The code path (`guest || !pushInitiator`) is right, and the Aerie bridge refuses non-`vlu_` locally, but the comment at `tests/chat-robot-push-intent.test.ts:123` says "no guest" and no case asserts it.
- No test of the SSE live filter: a scoped stream receives `host_notice` and a cookie stream does not. Only the store and the `/notices` endpoint are tested.
- The intruder step in the confirmation flow test (lines 367–369) does not check its own reply. It shows only indirectly, because the owner's later confirm succeeds, that the intruder did not consume the code. Add `expect(await replies(forged)).toContain("只有发起这次推送的成员")` or an equivalent assertion.
- No v51→v52 upgrade test that seeds `account_access_tokens` and `robot_push_grants` rows at v51 and checks defaults after migration: `push_initiate=0`, `origin='channel'`, `confirm_always=0`.
- No coordinator / `ChatWorkerClient` test showing that `kind:"host_notice"` survives the page mapping from worker to platform. The mapping is explicit in `worker-client.ts`, but it is not exercised end to end.
- Aerie: no test of the `app/page.tsx` wiring (`handleSendPrompt` → `offer`), and the full desktop test suite and typecheck were not run (see §5).

**N5: Stale evidence text (reported, not edited).**
- `docs/verification/2026-09-28-aerie-robot-push-via-chat-m1-evidence.md`:
  - Line 5 says "Nothing is committed". The work is now in `5504f04`.
  - "Not done / next" (lines 85–89) still lists M2b and M3, which landed in Aerie `3c71c4b`.
  - The "an intruder cannot confirm" bullet (line 49) overstates what the test asserts (see N4).
- The "Commit" section of Aerie `docs/validation/2026-09-28-voxloom-robot-push-m2b-m3.md` is stale in the same way.
- Suggested fix: append one line to each doc, "Committed locally as `…`; M2b/M3 see Aerie `3c71c4b`", when convenient.

**N6: Minor points in the Aerie client.**
- `client.version` is hard-coded to `"aerie-desktop"` in `stub-server.ts`. Pass the real app version, so VoxLoom audit logs can tell builds apart.
- The card's expiry uses the local clock. VoxLoom enforces the real 30-minute deadline, so the worst case is a stale enabled or disabled button.
- The offer is wired only on `handleSendPrompt`. The queued, edit and steer paths send push-worded text as a normal discussion, with no envelope. That fails safe, but the person won't see an offer on those paths.

## 4. What I checked

**Method**
- Staged the tip files from the box and byte-compared them with the review copies. All 21 in-scope files were identical, including `page.tsx`, the bridge, the plugin, the dispatcher, runtime-host, the chat store and HTTP layer, the registry, the tests, and the M1 evidence.
- Read every gate listed below.
- Re-ran the push suites in the cloud:

| Suite | Result |
|---|---|
| VoxLoom `bun test tests/chat-robot-push-intent.test.ts` | 11 pass |
| Aerie plugin `bun test` | 15 pass |
| Aerie bridge `bun test test/voxloom-push.test.ts` | 4 pass |
| Webview vitest (`lib/voxloom-push.test.ts`, `voxloom-push-panel.test.tsx`) | 7 pass |

**VoxLoom `5504f04`**

- **Token scopes (D3)**
  - `accounts/store.ts`: `push_initiate` is exposed as `scopes`.
  - `accounts/http.ts`: tokens are issued only from a password session. `pushInitiator` requires a `vlu_` bearer with no `voxloom_session` cookie, the same user, and the scope.
  - Checked in tests: cookie, bearer plus cookie, unscoped, and other-user.
- **Ingest refusals (D2/D4/D5)**
  - `chat/http.ts` 225–259: the checks run in order: scope, then strict schema (`confirm: z.literal("always")`, no extra keys), then `pushIntentMismatch` with room kind, requester, owner and verbatim `source_text`.
  - Owner and room refusals return 403; the others return 400. Nothing is admitted on a refusal.
  - A replay that adds, drops or changes the envelope returns 409.
  - `ChatStore.admitMessage` checks again that the room is direct, has exactly one Agent, and that the Agent's owner is the user.
- **Envelope reaches ChannelEvent only when verified**
  - `channels/chat/run-context.ts` 38–50: the worker `superRefine` re-checks the direct context, author = initiator = owner, and verbatim text.
  - `adapter.ts` 312 sets `pushIntent` through `verifiedPushIntent`.
  - No other adapter produces `pushIntent`. DingTalk and Feishu build their events field by field.
  - `domain.ts` makes the field strict, with `verifiedBy: "chat_scoped_token"`.
  - An Agent-authored trigger carrying an envelope is rejected (test).
- **Grant limited to robot_push**
  - `dispatcher.ts` 555–557: `chatPushIntent` requires Chat, a direct room, a human sender, a room snapshot and the envelope.
  - `dispatcher.ts` 1192–1264: the grant is `capabilities:["robot_push"]` with policy `{origin, confirmAlways:true, destinationRobotId}`; there are no skills, KBs or web access; and the other Chat turns keep `chatIsolation`.
  - `runtime-host.ts` 1815–1866:
    - `#robotPushGrant` binds only when `(provider==="chat") === (policy present)`.
    - `#groupMemoryGrant`, `#routineGrant` and `#hostSkillBinding` all return undefined when `capabilities` is set.
  - A real RuntimeHost test covers all three combinations.
- **Host notices never reach the room snapshot or model context**
  - `adapter.ts` 242–262: `#notice` throws on a run without an envelope.
  - `chat/store.ts` 746, 820–831: `#hostNotice` writes to `chat_host_notices` and never to `chat_messages`. It requires `pushIntent`, an initiator and a direct room. The event is addressed to the recipient only.
  - `/notices` and the SSE path are served only to the scoped client (see N3).
  - The prompt is sent with `audience:"requester_notice"` from `AnnouncementScheduler.#sendToOrigin`.
  - A test asserts that the code never appears in room outputs.
- **Confirm command gating**
  - The Chat branch sits before any model run and handles only the push commands; routine commands stay unavailable in Chat.
  - `robot-push-commands.ts` 34/53 enforce the requester-only rule.
  - `adapter.#complete` keeps the push run open until `hasUnpromptedRequest` is false.
  - A test shows the confirm command never reaches the model.
- **Broker (D1, destination)**
  - `robot-push-broker.ts`: direct sending is possible only when `!grant.confirmAlways`. A pinned destination refuses other robots with `destination_mismatch`.
  - `robot-store.recordGrant` refuses a replay that loosens the policy.
  - A mutation run from the evidence: removing the D1 guard makes 4 tests fail.
- **Registry 52**: `registry.ts` 2829–2840 adds NOT NULL columns with safe defaults (`0` / `'channel'`) and CHECKs. The account and robot DDL is part of the registry schema, so both new and upgraded databases converge.

**Aerie `86c17b5` + `3c71c4b`**

- **The plugin never attaches an envelope during facilitation**
  - `client.send` attaches `push_intent` only when a caller passes it. The only caller is `robot-push.ts` 80–84.
  - `askVoxLoomAgentWithPlugin`, `conductVoxLoomDiscussion` and `VoxLoomDiscussionManager` never pass one, and a test pins this.
- **The desktop offer appears only on the person's own text**
  - `lib/voxloom-push.ts` `voxloomPushOffer` needs an `@voxloom:` mention plus recognition on the text with the mention stripped. It is called only from `handleSendPrompt`.
  - The panel sits outside the message list, so the reply, preview and code never enter the transcript or the local model.
- **The confirm card sends a plain command**
  - `answerVoxLoomPushNotice` re-reads the notice, takes the code from VoxLoom rather than from the caller, refuses after expiry, and posts `确认推送/取消推送 CODE` as a plain message with no envelope.
- **Cookie, guest and non-owner are refused**
  - Bridge `voxloom-push.ts` 95–98 requires a `vlu_` token.
  - The plugin refuses guests (`push_guest`) and non-owners (`push_owner_required`) locally. VoxLoom enforces the same rules independently.
- **Destination pinning**: `destination_mismatch` is passed through verbatim in the Agent's reply. The bridge maps VoxLoom's `push_intent_*` codes verbatim.
- **Agent re-resolution**: `voxloom_push_notices` and `voxloom_push_decide` look the Agent up again (`server` + `ownerAccountId` + `agentId`) in the live directory before using a credential.

## 5. Residual risks and owner gates

- **macOS verify (owner):**
  - VoxLoom `bun run verify`;
  - Aerie `cd aerie-desktop && bun run typecheck && bun run test`, `packages/cline-bridge` full `bun test`, and `packages/voxloom-plugin` `bun test`.

  The full desktop suite and typecheck were not run in the cloud; the webview tests ran in a minimal harness.
- **Real DingTalk end-to-end run (owner):**
  - Run the checklist in `aerie/docs/validation/2026-09-28-voxloom-robot-push-m2b-m3.md` §"Manual end-to-end check", including the four negative checks and "the code never appears in the chat transcript".
  - Also try once from the web Chat with the same account (see N2): it should neither show a card nor accept an envelope.
- **Registry 52 backup:**
  - v51→v52 (plus the Chat store's new `push_intent_json` column and `chat_host_notices` table) is forward-only; an older binary will refuse the database.
  - Stop the platform and every account worker, then back up the platform registry and each worker registry and chat database before first start.
- **Known functional limits (accepted):**
  - A delivery-failure notice after confirmation is dropped once the push run has closed.
  - A push run must hand over its prompt within the platform's 10-minute run limit. If the scheduler stalls longer, the prompt is lost; the pending request expires harmlessly at 30 minutes.
  - Aerie stops polling for notices after 3 minutes.
- **Credential hygiene:**
  - The scoped `vlu_` token saved in Aerie settings is a push-initiation credential.
  - Revoking it takes effect immediately for ingest and `/notices`, and at the next reconnect for SSE (N3).
- **Repository state:**
  - Both trees are local commits only. Nothing is pushed, and the dual remotes are untouched.
  - Suggested commit for this file: `docs(verification): unified review of Aerie→VoxLoom robot push via Chat (PASS WITH NITS)`.

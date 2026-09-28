# Aerie → VoxLoom robot push via Chat: closing the review nits (2026-09-28)

**Review.** `docs/verification/2026-09-28-aerie-robot-push-unified-review.md`. The verdict was PASS WITH NITS, with no blockers.

**Baseline.** VoxLoom `41242c1` (the review doc on top of `5504f04`) and Aerie `3c71c4b`. Both are local only.

**Scope.** D1–D5 are unchanged. There is no new product path.

## What changed, per nit

### N1: push runs keep native `read`. Fixed in the docs.

The Runtime still requires a native `read` capability for any run. Stripping it would need a Runtime change, which this slice does not make. The docs now say exactly what a push run gets:

| Doc | Change |
|---|---|
| Design §8 | New must-not "Only `robot_push` among host capabilities". It spells out that the run keeps the Runtime-mandatory native read of its own per-room Chat workspace, which holds only that room's material, and that stripping it is not planned. |
| Skill `references/robot-push.md` ("The run") | The same wording. |

No code changed for N1.

### N2: confirming from a web session. Fixed with a gate at ingest.

**Code.**
- `src/notify/robot-push-command-text.ts` is new. It is a pure module holding the `确认推送/取消推送 CODE` grammar, and `robot-push-commands.ts` re-exports it. The platform can therefore use the dispatcher's exact grammar without loading worker stores.
- In `src/chat/http.ts` (messages POST), a message in a **direct** room whose whole body is the fixed command is refused with **403 `push_confirm_scope_required`** before admission when the sender is:
  - a web session;
  - a guest;
  - an unscoped token.

  The check runs before the replay lookup, so a retry cannot slip past it.
- Not affected:
  - other text (for example 「确认推送的流程是什么？」);
  - group rooms, which have no push path under D5;
  - Aerie's confirm card, which always posts with the scoped `vlu_` token.
- The dispatcher's requester-only rule still applies after admission.

Confirmation is now: scoped client + code + requester.

**Aerie.**
- `push_confirm_scope_required` joins `VOXLOOM_PUSH_INTENT_ERROR_CODES`, so it passes through `VoxLoomPluginError` as-is.
- The bridge shows it verbatim, with a hint to update the token.

**Docs.** Design §6 D4 row, §7 Confirmation and §8 ("No web confirmation path"); the skill reference; `docs/operators/robot-delivery.md`; `CHANGELOG.md`.

### N3: live-stream scope. Hardened, and the review finding is corrected.

**Correction to the review.** The review said a revoked token keeps receiving `host_notice` until it reconnects. That was wrong. Every SSE tick (250 ms) re-authenticates the credential through `#chatUser`, so revoking the token ends the stream at the next tick. The existing test `chat-http.test.ts` "revoking a chat token closes its live subscription and denies subsequent requests" already covered this. Scopes cannot change on an existing token.

**Change in `src/chat/http.ts` `#live`.**
- The scope is re-read (`pushInitiator`) once per batch, and only when a batch contains a `host_notice`.
- A skipped `host_notice` now advances the cursor, so a long run of skipped notices can no longer stall a web or unscoped stream.
- Membership skips are unchanged.

**Docs.** Design §7 Confirmation states the revocation latency (≤ 250 ms).

### N4: test depth. Fixed, with 5 new tests and 1 strengthened.

All of these are in `tests/chat-robot-push-intent.test.ts`, which now has 16 tests.

- **Guest (`vlg_`):**
  - an envelope gets `push_intent_scope_required`;
  - `/notices` returns 403;
  - `确认推送 CODE` gets `push_confirm_scope_required`;
  - nothing is admitted.
- **Confirm gate (N2):**
  - a cookie session and an unscoped bearer both get 403 `push_confirm_scope_required`, and so does the `取消推送：abc234。` variant;
  - nothing is admitted on those refusals;
  - the scoped bearer gets 201;
  - non-command text from the web gets 201;
  - a group room is not gated.
- **SSE live filter:**
  - scoped, cookie and unscoped `/live` streams are open while a host notice and then a reply are produced;
  - only the scoped stream carries `"type":"host_notice"` and the code;
  - the other two streams move past the notice to the reply;
  - revoking the scoped token ends its stream.
- **Worker page mapping:**
  - a real `ChatWorkerClient` polls a local worker stub, and `kind:"host_notice"` survives the mapping;
  - a plain output has no `kind` key;
  - feeding the page into `ChatStore.output` stores a notice and no room message;
  - an unknown `kind` returns 502.
- **Registry v51 → v52:**
  - an at-v51 registry (new columns dropped, version 51) with a token and a grant row migrates to 52;
  - the rows keep `push_initiate=0`, `origin='channel'`, `confirm_always=0` and `destination_robot_id=NULL`;
  - the CHECKs apply;
  - the old token lists as `["chat"]`, so it is not a push initiator.
- **Intruder (strengthened):** the intruder's own reply is now asserted (「只有发起这次推送的成员可以确认或取消。」) before the owner's confirm.

**Aerie.**
- `packages/cline-bridge/test/voxloom-push.test.ts`: a new test covers a decide refused with `push_confirm_scope_required`, which is shown verbatim and posts exactly the plain command.
- A pre-existing typing error in that file's `commands()` helper is fixed: the `agents` array override was spread over `deps.agents`. It now type-checks.

**Mutation checks (cloud).**

| Mutation | Result |
|---|---|
| Disable the N2 gate | The guest and confirm-gate tests fail (2). |
| Make the SSE filter pass everything | The live-filter test fails. |
| Widen the worker page `kind` to any string | The mapping test fails. |

**Not added.**
- A Playwright or jsdom test of `app/page.tsx` wiring. It needs the full desktop harness, so it stays an owner gate (see below).
- A stall test for skipped notices, because the cursor change is two lines. The live-filter test covers the "moves past the notice" behaviour.

### N5: stale evidence. Fixed.

| Doc | Change |
|---|---|
| `docs/verification/2026-09-28-aerie-robot-push-via-chat-m1-evidence.md` | A status line: committed as `5504f04`, M2b/M3 in Aerie `3c71c4b`, "Not done / next" is historical, and pointers to the review and to this note. The intruder bullet is reworded to match what the test asserts. |
| `aerie/docs/validation/2026-09-28-voxloom-robot-push-m2b-m3.md` | A status line under "Commit": committed as `3c71c4b` on `86c17b5`, nothing pushed. |

### N6: Aerie client details. Fixed or documented.

- **Version.** `packages/cline-bridge/src/stub-server.ts` has a single `AERIE_APP_VERSION` (`process.env.AERIE_VERSION`, else the packaged `0.4.18`). It is used by both `get_process_context` and the push envelope. The envelope `client` is now `{name:"aerie", version:<app version>, device_label:"desktop"}`, where the version used to be the literal `"aerie-desktop"`. Whether the desktop shell exports `AERIE_VERSION` is unchanged: the fallback equals the version the bridge already reports.
- **Expiry and offer paths.** These stay as they are and are now documented in the Aerie M2b/M3 "Known limits" and the plugin note's "Not included":
  - the card counts down with the local clock, and VoxLoom enforces the real deadline;
  - the offer appears only on the main composer send, while the queue, edit and steer paths send as a normal discussion with no envelope, which fails safe.

## Runs (cloud sandbox, Bun 1.3.13)

| Command | Result |
|---|---|
| VoxLoom `bunx tsc --noEmit` | exit 0 |
| VoxLoom `bun test tests/chat-robot-push-intent.test.ts` | 16 pass, 0 fail |
| VoxLoom `bun test tests/chat-*.test.ts tests/account-*.test.ts tests/notify-*.test.ts tests/announcement-*.test.ts tests/runtime-chat-isolation.test.ts tests/registry*.test.ts` | 549 pass, 6 fail. These are the known sandbox failures: bwrap ×4, compiled metadata, and real chat workers with the OS sandbox. |
| VoxLoom `bun test` (full) | 2486 pass, 7 skip, 5 todo, 7 fail. These are the same known environment failures, plus the skill CLI. |
| VoxLoom skill `quick_validate.py skills/voxloom` | valid |
| Aerie `packages/voxloom-plugin` `bun test` | 15 pass |
| Aerie `packages/voxloom-plugin` `tsc --noEmit` | Only the pre-existing `test/ask-agent.test.ts` TS2741 `preconnect`. |
| Aerie `packages/cline-bridge` `bun test test/voxloom-push.test.ts` | 5 pass |
| Aerie `tsc` on `cline-bridge/src/voxloom-push.ts` and its test | No errors in these files. The rest of the bridge needs `@aerie/runtime-client`, which is not in the cloud sandbox. |
| Aerie webview vitest (the push lib and panel) | 7 pass |

## Changed files

**VoxLoom**

- New:
  - `src/notify/robot-push-command-text.ts`
  - `docs/verification/2026-09-28-aerie-robot-push-nit-closure.md`
- Code:
  - `src/notify/robot-push-commands.ts`
  - `src/chat/http.ts`
- Tests: `tests/chat-robot-push-intent.test.ts`
- Docs:
  - `docs/superpowers/specs/2026-09-28-aerie-robot-push-via-chat-design.md`
  - `skills/voxloom/references/robot-push.md`
  - `docs/operators/robot-delivery.md`
  - `CHANGELOG.md`
  - `docs/verification/2026-09-28-aerie-robot-push-via-chat-m1-evidence.md`

**Aerie**

- Code:
  - `packages/voxloom-plugin/src/push-intent.ts`
  - `packages/cline-bridge/src/voxloom-push.ts`
  - `packages/cline-bridge/src/stub-server.ts`
- Tests: `packages/cline-bridge/test/voxloom-push.test.ts`
- Docs:
  - `docs/validation/2026-09-28-voxloom-robot-push-m2b-m3.md`
  - `docs/superpowers/specs/2026-09-28-voxloom-robot-push-plugin.md`

## Commits

This session has no git on the box, so nothing is committed from here and nothing is pushed. Suggested local commits:

- VoxLoom, on `41242c1`: `robot push via Chat: close review nits (confirm needs scoped client, SSE notice filter hardening, v52/guest/SSE/worker-page tests, docs)`
- Aerie, on `3c71c4b`: `voxloom push: close review nits (push_confirm_scope_required, envelope app version, bridge test typing, docs)`

## Still owner-gated (unchanged from the review)

- **macOS runs:**
  - VoxLoom `bun run verify`;
  - Aerie `cd aerie-desktop && bun run typecheck && bun run test`;
  - `packages/cline-bridge` full `bun test`;
  - `packages/voxloom-plugin` `bun test`.
- **Real DingTalk end-to-end run:** follow the Aerie M2b/M3 checklist. In addition, from the web Chat with the same account, check that `确认推送 CODE` gets `push_confirm_scope_required`.
- **Registry 52 / Chat store backup** before the first start. The migration is forward-only.

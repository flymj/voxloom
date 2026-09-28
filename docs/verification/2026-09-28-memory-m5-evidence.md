# M5 operation proposals, feedback loop, noise and cost — implementation evidence, 2026-09-28

Plan: `docs/superpowers/plans/2026-09-27-installation-experience-group-memory.md`, version 2.10.2. This covers section M5, the M5 row of the G3 copy list (C6), and mode A of the cross-database protocol for the `memory_digest` and `announcement_redact` commands. The plan text is unchanged. Work started from the owner's local tip with M4 (voxloom) and flyclaw-runtime 0.1.8 (unchanged here). Nothing here is committed or pushed.

This is **not a release receipt**. M5's release gate is M0-d (thresholds frozen and met), which only the owner can run; see the last section.

## Scope delivered

| Plan item | Status | Main files |
|---|---|---|
| Operation proposals `memory_actions` | Done. Columns are the plan's. `targets_json` holds `[{candidate_id, revision}]`, `action` is `retire` / `supersede` / `restore`, `source` is `feedback` / `agent_tool` / `member`, `status` is `pending` / `applied` / `rejected` / `stale`. Three extra columns: `decided_by_actor_id`, `source_event_id` (UNIQUE; makes feedback idempotent) and a six-character `short_code` for the group surface. Confirming a proposal executes it. The steps: (1) every target's current revision must equal the recorded one, otherwise `stale` and nothing changes; (2) `authorizeLifecycle(action, target, executor)` must pass for every target (never `authorizeConfirm`), otherwise nothing runs and the proposal stays `pending` for someone who has the authority; (3) the actions run in one workspace transaction, all targets or none. Proposing grants nothing. Rejection is open to the proposer, to anyone who may execute the proposal, and to the operator. C8: the table holds IDs, revisions and outcome codes only. Corrections are not an entry kind. | `src/knowledge/memory-actions.ts`, `memory-lifecycle.ts` (`authorizationFor`, `supersedeWith`), `src/workspaces/memory-schema.ts` |
| Group and CLI surfaces | `撤销记忆` / `恢复记忆` without authority now record a proposal instead of the M2/M3 refusal. New commands: `取代记忆 OLD NEW` (direct for stewards and the operator, a proposal otherwise), `查看记忆提议`, `确认提议 CODE`, `驳回提议 CODE`. Replies carry short codes, never entry text. CLI: `knowledge action list/propose/confirm/reject`. | `src/knowledge/memory-commands.ts`, `src/cli.ts`, `src/admin/admin-service.ts` |
| 👎 feedback | A negative feedback looks up the `submitted` rows of that inbox in `memory_injections`, keeps the group entries that are still active, and records one `retire` proposal (`source=feedback`, `source_event_id=feedback:<provider>:<providerEventId>`). If the actor may retire every target (a steward, a direct chat's human, or the proposer/confirmer of member-confirmed entries), it runs at once; otherwise it stays a proposal. The reply lists short codes only and goes to the answer's conversation. It is suppressed under `off`. The actor comes from the channel callback, whose connection ownership the acceptance already checked. Whether the actor is human is decided by `feedbackActorIsHuman`: DingTalk or Feishu, a non-empty actor, and not the app's `clientId` / `robotCode`. `humanTriggeredEvent` is not used. | `src/knowledge/memory-feedback.ts`, `src/app.ts` |
| `memoryPrompts` | Registry column `installations.memory_prompts`, `immediate` / `digest` / `off`, default `immediate`. Existing installations take the column default and no row is rewritten. It is set by the operator only (registry, admin service, CLI `conversation memory-prompts`) and audited (`memory_prompts.set`). There is no group command. | `src/storage/registry.ts`, `src/cli.ts` |
| Semantics of `off` (and `digest`) | Only `immediate` sends the observer's confirmation prompt and the prompt appended to every fifth answer. `digest` and `off` still create the entries, which are visible in the CLI and console. Explicit command replies are unchanged in every mode. `off` also suppresses 👎 replies. A digest already queued is cancelled at delivery (check 1). | `src/dispatch/dispatcher.ts`, `memory-feedback.ts` |
| Daily digest, mode A | Workspace table `memory_digests`, PK `(installation_id, digest_day)`, with the plan's columns plus `status_reason` and `updated_at`. `memory_digest_revisions` keeps each revision's command ID and refs, IDs only. The day key is `localDayKey`; `cutoff_at` is local midnight today; the digest is for yesterday. Every DreamScheduler tick plans it when the installation is in `digest` mode, active and enabled, and has no row for that day. The input is pending, unexpired group entries with `created_at < cutoff_at`. One workspace transaction writes the row (`planned`, `revision_seq=0`) and the outbox command `memory-digest:<installation>:<day>:r<n>`; an empty day writes `skipped_empty` and no outbox row. The worker then renders the body from the entries' current short codes and titles. In one registry transaction it creates and confirms one `origin=memory_digest` announcement for the conversation, with the command ID as the draft event's `command_id` (UNIQUE), plus `applied_memory_commands`. A settler marks the row `queued` with its `announcement_id` in the same workspace transaction that marks the outbox row applied. | `src/knowledge/memory-digest-store.ts`, `memory-digest.ts`, `memory-outbox.ts`, `src/dream/dream-scheduler.ts`, `registry.ts` |
| Pre-delivery check | In AnnouncementScheduler, before any `memory_digest` send: (1) the mode is still `digest`; (2) the binding epoch is unchanged; (3) the installation is active and enabled; (4) every ref is still pending, unexpired and at the same revision. If 1–3 fail, the row is `cancelled` and not regenerated. If only 4 fails, the next revision is written with the refs still valid (or `skipped_empty`). Either way the announcement gets a `digest_cancelled` event, then the outbox is drained, so r1 is created at once. A crash between the workspace and registry sides is caught on the next claim, because the row no longer points at that announcement. A cancelled digest cannot be retried. Send failures use the normal announcement retry. A delivered digest marks the row `delivered`, and its retained conversation copy carries `memory_refs` (C5). | `src/announcements/scheduler.ts`, `store.ts`, `memory-digest.ts` |
| C6 `announcement_redact` | The forget transaction enqueues `announcement_redact` for every digest revision whose refs list the entry. Revisions that list only other entries are untouched (G3 boundary). In one registry transaction the worker rewrites `body` / `prompt` / `title` in the `payload_json` of every event of those announcements to "[已遗忘的内容已移除]". It then appends a text-free `redacted` event (payload `{forgetId}`) and updates the projection. `rebuildProjection` replays the rewritten events, so it restores nothing. | `memory-lifecycle.ts`, `src/announcements/store.ts`, `registry.ts` |
| `memoryModelId` | Nullable on the Agent schema, `agents` and `agent_revisions`. The observer and Dream use `memoryModelId ?? modelId`; foreground runs keep `modelId`. CLI `agent add/update --memory-model MODEL\|none`. | `src/domain.ts`, `registry.ts`, `dispatcher.ts`, `src/dream/dream-service.ts`, `cli.ts` |
| Scenario 9 | Counted per mode (below). The cap is not frozen, so no numeric gate is asserted (see "Release gates"). | `tests/memory-eval.test.ts`, `tests/memory-eval/harness.ts` |

## Decisions made where the plan leaves room (for review)

1. **Schema numbers.** Workspace 22 → 23 and registry 49 → 50; the plan's "v22 / v48" were estimates.
2. **Announcement tables are rebuilt in registry 50.** The origin CHECK gains `memory_digest` and the event-type CHECK gains `digest_cancelled` and `redacted`. The latter is the plan's `announcement.redacted`, named in the table's existing snake_case style. The v43 step keeps its own frozen DDL (`announcementTablesDdl(false, "v43")`), so a fresh registry still goes 42 → 43 → … → 50. Rows and the AUTOINCREMENT cursor are copied, as in v43.
3. **The 👎 reply** is a host message about an earlier inbox. `outbound.inbox_id` is UNIQUE and is the answer's own row, so the reply uses the key `feedback-reply:<provider>:<eventId>` and names the answer inbox in a new nullable column `outbound.reply_inbox_id`. Delivery takes the conversation facts from that inbox. The retained control message uses the same key as its prompt reference, so C5 covers it.
4. **Idempotency of 👎** is keyed on the proposal (`source_event_id`), not on `recordFeedback().inserted`. A callback replayed after a crash between recording the feedback and writing the proposal therefore still completes it once. The reply is replay-safe: the outbound key is unique, and a replay whose body would differ keeps the first reply.
5. **`digest` suppresses immediate prompts.** The plan's modes read as alternatives, so immediate prompts are sent only in `immediate` mode. 👎 replies are still sent in `digest`, because they answer a person's action.
6. **`supersede` proposals** take `[active old, pending replacement]`, since a proposal cannot carry text (C8). The executor needs `authorizeLifecycle("supersede")` on both rows. For the pending row this means stewards and the operator only, which is conservative. The replacement passes the same expiry, transcript and tombstone checks as a confirmation, and keeps the old entry's `use`.
7. **Digest revisions** are kept in `memory_digest_revisions`, because one row per day cannot remember earlier revisions and C6 must reach r0 after r1 replaced it. The `announcement_redact` command ID is `announcement-redact:<candidate>:<forget_id>`, one per forgotten entry, since a cascade forgets several entries under one forget ID. The plan's `announcement-redact:<announcement_id>:<forget_id>` is its example; the per-announcement event command ID is `redact:<announcement_id>:<forget_id>`.
8. **Bodies are rendered at apply time** from the entries' current text. If every listed entry was forgotten before the command ran, it applies as `skipped_empty` with no announcement. If some were, the rest is rendered and check 4 regenerates before sending.
9. **`skipped_inactive`** is used when the registry side finds the installation inactive, or its Agent or conversation context unavailable. An epoch mismatch already at creation is `cancelled`.
10. **The digest target snapshot** is built like operator announcements: the latest inbox of the conversation gives the sender, and the discovered row gives kind and name. An installation that has never received a message cannot receive a digest (`skipped_inactive: no_conversation_context`).
11. **Outbox handlers receive the apply time,** and a kind can register a settler. The settler runs in the same workspace transaction that marks the command applied (mode A step 4), so the two crash points replay into exactly one effect and one settle.
12. **DreamScheduler ticks** plan digests and drain every installation's outbox (the plan's second mode A trigger). Startup and hourly maintenance still drain as before.
13. **Tests changed to M5 semantics:**
    - Version literals.
    - Six M2/M3 assertions that expected the bare refusal "普通成员不能…" now expect the proposal reply; the entries are still asserted unchanged.
    - Two test-local `AgentDefinition` literals gained `memoryModelId: null`.
    - `doctor.test.ts` reports workspace schema 23.

## Test evidence

Run in the cloud workspace (Linux, Bun 1.3.13) against the embedded agent-core 0.1.8. This is supplementary evidence, not the owner's macOS gate.

| Command | Result |
|---|---|
| `bun run typecheck` | clean |
| `bun test tests/memory-m5-actions.test.ts` | 8 pass |
| `bun test tests/memory-m5-feedback.test.ts` | 6 pass |
| `bun test tests/memory-m5-digest.test.ts` | 12 pass |
| `bun test tests/memory-m5-prompts.test.ts` | 4 pass |
| `bun test tests/memory-eval.test.ts` | 14 pass, 1 skip (the frozen-cap assertion), 5 todo. MEM-09/M5 is a required assertion; its M0-d cap stays TODO. |
| `bun test` (full) | 2434 pass, 7 skip, 5 todo, **7 fail**. The failures are the same environment-only set as M4: the Skill CLI round-trip, five `bwrap` sandbox tests and compiled build metadata. |
| `bun run compile` / `smoke:compiled` | Not run here: the build stamps git state, and this cloud copy has no `.git`. They need the owner's tree. |

Scenario 9 (fixture 09, 200 messages, one 👍), deterministic replay:

| `memoryPrompts` | Proactive confirmation prompts | Pending entries created |
|---|---|---|
| `immediate` | 1 (the 200 identical Q&A turns collapse into one entry) | same in all three modes |
| `digest` | 0 (the digest for the day is sent the next day, at most one message) | same |
| `off` | 0 | same |

Plan M5 test list → where it is covered:

| Plan test | Test |
|---|---|
| A confirmed proposal changes the target's state; a moved revision makes it stale | actions "confirming it changes the target's real state", "a target whose revision moved makes the proposal stale"; plus "all targets or none" and "proposal kinds" |
| The same feedback callback twice | feedback "idempotency: the same callback twice" and "replay completes an interrupted first attempt" |
| Two installations, same day (composite key) | digest "two installations on the same day …" |
| Crossing a day | digest "input boundary and day boundary" |
| Same-day crash / restart / manual trigger: one command ID and one announcement | digest "idempotency: repeated ticks, a restart and a manual trigger" |
| Crash replay: before registry, and before the workspace write-back | digest "crash replay (a)", "crash replay (b)" |
| A failed send is retried by the pipeline | digest "a failed send is retried by the announcement pipeline" |
| Empty digest | digest "no candidates → skipped_empty and no outbox command" |
| Entries created after `cutoff_at` are excluded | digest "input boundary and day boundary" |
| Switched to `off` after queueing | digest "switched to off after queueing" |
| A→B→A after queueing | digest "A→B→A after queueing" |
| An entry retired or forgotten after queueing → r1, or `skipped_empty` | digest "a listed entry withdrawn … r1 lists the rest; none left → skipped_empty"; digest "+ C6: forgetting a listed entry …" |
| Switching between `immediate`, `digest` and `off` | prompts "switching immediate → digest → off → immediate" |
| New installations default to `immediate` | prompts "every installation is immediate — new ones, and existing ones after the v49 → v50 migration" |
| Scenario 9 within the M0-d cap | `memory-eval.test.ts` "MEM-09 / M5" (counts); the cap assertion runs once the protocol has a number |
| G3 "广播事件重建" (C6) | digest "+ C6 …" (registry dump after `rebuildProjection`); digest "C6 crash points for announcement_redact" |
| C8 | actions "memory_actions stores candidate IDs, revisions and outcome codes, never entry text" |
| Cost control | prompts "observer and Dream use memoryModelId, fall back to modelId" |

## Release gates still open (owner)

- **M0-d.** The protocol still has "设上限 ______（待所有者）" for interruptions. Until a number is written there, `MEM-09 / M5 + M0-d` is skipped and the fixture's M5 TODO stays listed. B0/B1 and Vn real-model runs are also needed; M4/M5 cannot ship without them.
- **Inherited from earlier slices:**
  - M0-a Q1–Q5 confirmation;
  - the dual-remote publish of agent-core 0.1.8;
  - the macOS baseline receipt;
  - `bun run verify` on the supported host.
- **Deployment.** Stop all instances and back up before upgrading (registry 50 rebuilds the announcement tables; older binaries refuse it). Never roll back from a backup after a forget. See `docs/operators/group-memory.md`.

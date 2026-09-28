# Codex W0–M6 implementation review — fixes and evidence, 2026-09-28

Review: `/workspace/steers/codex-impl-review-W0-M6.md` (verdict: return the implementation; the plan stands; open release gates are not implementation blockers). Starting point: VoxLoom `fe71bb1`, flyclaw-runtime `7269a30d` (unchanged). Plan: 2.10.2, text unchanged.

This round changed code in VoxLoom only. It is **not committed**, because this session cannot write `.git` (see the last section).

## Assessment of the review

I checked every item against the code before changing anything.

| Item | My assessment |
|---|---|
| B1 | **Holds.** The scheduler validated before `channels.send` and retained the pre-send announcement object afterwards, labelled with the forget epoch read at write time. The pre-delivery checks cannot cover a forget during the send. |
| B2 | **Holds.** `validateDelivery` treated "registry created, workspace not yet settled" (between mode A steps 3 and 4) as an obsolete revision and cancelled it permanently; the later settle then pointed the row at a cancelled announcement. My M5 crash test replayed the outbox before the sender ran, which is exactly the window it missed. |
| B3 | **Holds.** The name rule only matched at the start of a sentence or after a separator, and "生日" was not a sensitive word. `记住：今天张三的生日是五月` from a steward became active profile. |
| B4 | **Holds, with a cause.** My cloud copy did not contain `scripts/qca-task-run.ts` (and five other scripts). My "typecheck clean" was true for that incomplete copy and false for the tip. The M4–M6 evidence overstated this; this document replaces those typecheck lines. |
| N1 | Holds. Fixed (below). |
| N2 | Holds statically; it is in flyclaw-runtime and affects only `steering: auto`, which VoxLoom does not send. Not changed here (follow-up). |
| N3 | Holds: a replay returned `pending` before the epoch gate. Fixed. |
| N4 | Holds. Not changed; see Known limits. Restoring the M1 order made MEM-06's handles depend on UUID order within one timestamp, so it needs a design change, not a one-liner. |
| N5, N6 | Documentation and test-structure follow-ups; not changed. |
| D1, D3 | Owner semantics; the safer defaults the review suggests are implemented (below). |
| D5 | Holds. The tool text now names who confirms, and respects `memoryPrompts=off`. |

## Fixes

### B1 — forget during a digest send (P1)

After a successful send, a digest's local copy goes through the new `WorkspaceStore.retainDigestAnnouncementMessage`. In one IMMEDIATE workspace transaction (serialized with `forget`) it:

- keeps the copy only if none of the listed entries is forgotten or missing, and otherwise skips it;
- carries the listed IDs as `memory_refs`, so a later forget deletes it (C5);
- uses `source_forget_epoch = NULL`. Host rendering of pending entries is never a learning input, and text captured before a forget is never relabelled with the current epoch.

If the announcement no longer maps to a digest row, nothing is kept locally (without refs, a forget could not reach the copy). The registry's retention flag is still closed, so there is no loop. The same rule runs on the recovery path (`nextUnretainedDelivery`).

Files: `src/workspaces/workspace-store.ts`, `src/announcements/scheduler.ts`, `src/knowledge/memory-digest.ts`.

### B2 — the sender claims between mode A steps 3 and 4 (P1)

- `validateDelivery` now finds the announcement's own digest command (its `draft_created` event) when the workspace row does not point at the announcement yet. If that command's row is still `planned`, it settles that one command immediately, ignoring the outbox backoff (`MemoryOutboxWorker.run({ only })`), and then checks again.
- If it still cannot settle, the scheduler records a transient failure (the normal announcement retry) and **never cancels**. Only a row that points at another command, or at none, makes the announcement obsolete.
- A safety net in the DreamScheduler tick handles digest rows left `queued` on an announcement the registry had cancelled (possible with data from before this fix). It regenerates them like a failed check 4, so the day's digest is not lost.

Files: `src/knowledge/memory-digest.ts`, `src/knowledge/memory-digest-store.ts` (`byCommand`, `queued`), `src/knowledge/memory-outbox.ts`, `src/announcements/scheduler.ts`.

### B3 — personal content through `记住：` (P2)

`classifyRemember` now works as follows:

- It strips leading request words and time words (请 / 记一下 / 今天 / 下周…) and removes time words anywhere before applying the subject rules.
- The attribute list is widened: birthday, age, hospital, leave, marriage, family, partner, height/weight and resignation.
- A name followed by an attribute at the start of a sentence or clause is **personal** (refused, nothing stored), for stewards and members alike.
- A personal attribute whose subject is not clearly a group word is **at least uncertain** (pending for a steward, never active or profile), including a mid-sentence name the rule cannot delimit.

Group rules such as `发布窗口是周四` and `项目组偏好周四发布` are unchanged. File: `src/knowledge/memory-policy.ts`.

### B4 — typecheck at the tip (P2)

`scripts/qca-task-run.ts` has no intake step. Its input freeze is the moment it accepts the request, so it reads the workspace forget epoch right there and passes it to `admitDelegated` (never an epoch read after the task produced output). `src/doctor.ts`'s synthetic diagnostic task now passes an explicit `sourceForgetEpoch: null` (unknown, so never learned from) instead of relying on omission. The cloud copy now includes all of `scripts/`.

### N1 — M4 recovery binding on the dispatcher's early-exit path

The dispatcher now passes a memory port to `prepareForegroundReplay`, so a lookup hit binds the manifest (mode C step 5) even when the inbox then ends early (Agent or installation disabled, no streaming). An unaccepted, dropped batch is also marked on that path.

### N3 — M6 replay

A replayed `propose` with the same (run, call) passes the L7 epoch check first (`stale_forget_epoch` after a forget) and reports the entry's real status (`active`, `retired`…), never a stale `pending`.

### D5 — tool wording

`group_memory` now says that an `agent_tool` entry needs a steward or the operator to confirm. Under `memoryPrompts=off`, the propose result tells the Agent not to prompt anyone.

## Owner semantics: safer defaults, pending written confirmation

**These are not approved decisions.** They are the conservative defaults the review suggests, implemented so the gap is closed now. If the owner wants the other semantics, the contract changes and so do these tests.

- **D1 — confirmer authority is frozen at confirmation.** New column `dynamic_candidates.confirmed_role` (workspace v24). It is written by confirm, promote, operator-activated create, supersede and `supersedeWith`, and holds `member`, `steward` or `operator` (for CLI/console).
  - Only a group entry frozen as confirmed by an **ordinary member** is open to its own proposer or confirmer.
  - Removing a steward no longer widens anything, and promoting a member-confirmer to steward no longer narrows anything.
  - Rows confirmed in a group before the column existed (role NULL) are treated as steward-confirmed, i.e. closed. This errs toward members asking a steward.
  - The current steward list is still used for the **actor's** present authority.
- **D3 — a coding task's binding epoch is frozen at task admission.** New column `coding_tasks.binding_epoch` (workspace v24), written by `CodingTaskService.admit`/`admitDelegated` from the installation at admission. The `group_memory` grant uses it; for tasks admitted before the column existed it falls back to the source turn's admission, and with neither **no grant is minted**. A task admitted at epoch 1 and first started after A→B→A therefore gets a grant at epoch 1, which the per-call check refuses.

Schema: workspace 23 → 24 (two nullable columns, idempotent `ADD COLUMN`); registry unchanged at 51.

## Tests

New file `tests/memory-codex-fix.test.ts` (12 tests). The "fails before the fix" column was checked by running this file against a copy of the tree with the pre-fix `scheduler.ts` + `memory-digest.ts` (B1/B2: 6/6 fail) and the pre-fix `memory-policy.ts` (B3: fails).

| Review item | Test | Before the fix |
|---|---|---|
| B1: forget while the send waits | "B1: a forget completed while the digest send was in flight …": the channel send runs `forget` and the C6 drain before returning. Afterwards the registry body is redacted, the workspace has no announcement row, no byte of the marker is in `conversation_messages`, and the learning snapshot does not contain it. | fails |
| B1: send succeeded, retention crashed, forget, recovery | "B1: send succeeded, retention crashed …" | fails |
| B1 control | "B1 control: … kept with its refs and no epoch label"; a later forget deletes it by reference | fails (the old code labelled it with the current epoch) |
| B2: sender in the writeback window | "B2: registry created the digest, the workspace has not settled it, the sender claims first → one valid announcement, one send" (outbox still in backoff) | fails (cancelled, 0 sends) |
| B2: settle keeps failing | "B2: if the settle still cannot be written the sender retries later and never cancels" | fails |
| B2: pre-fix data | "B2 safety net: a row left queued on a cancelled announcement … regenerated and delivered once" | fails |
| B3 end to end | "B3: personal facts with a time word or a mid-sentence name never reach MEMORY_PROFILE …": a steward and a member each send `记住：今天张三的生日是五月` and `记住：请记一下李四下周住院` → refused; `记住：下周二是王小明的生日` → pending. The next member's run carries the group rule and none of the names. | fails |
| B4 call sites | "B4: every CodingTaskService admission call site passes sourceForgetEpoch (scripts included)" (static), plus `bun run typecheck` on the full tree | fails on the script |
| D1 | "D1 (safer default): removing a steward does not open their confirmations …" | fails |
| D3 | "D3 (safer default): a task admitted at epoch 1 and first started after A→B→A …" (real embedded Runtime) | fails |
| N3 | "N3: a replayed propose … real state" (real embedded Runtime) | fails |
| N1 | "N1: lookup-hit recovery through the real Dispatcher binds the manifest even when the inbox then ends early" (real Runtime + real Dispatcher; crash before binding, then the Agent is disabled) | fails |

Existing tests adjusted:

- workspace version literals (23 → 24);
- the M6 coding-task test now admits its task with a frozen `bindingEpoch`;
- `classifyRemember` cases are unchanged and still pass.

### Runs (cloud workspace, Linux, Bun 1.3.13, embedded agent-core 0.1.8; complete tree including all `scripts/`)

| Command | Result |
|---|---|
| `bun run typecheck` (`tsc --noEmit` over `src`, `tests`, `scripts`) | exit 0 |
| `bun test tests/memory-codex-fix.test.ts` | 12 pass |
| `bun test tests/memory-*.test.ts tests/dream-*.test.ts tests/announcement-*.test.ts` | 455 pass, 1 skip, 5 todo, 0 fail (34 files) |
| `bun test` (full) | 2456 pass, 7 skip, 5 todo, 7 fail (202 files). The failures are this sandbox's environment set: five `bwrap` sandbox tests, compiled build metadata, and the Skill CLI round-trip. Codex's unrestricted run on the owner's box showed only the Skill CLI `missing_roots` failure; that signature is common to both environments. No directories were created to hide it. |

`compile` and `smoke:compiled` were not run (this copy has no `.git`). They and the macOS `bun run verify` stay with the owner.

## Known limits and follow-ups (not in this round)

- **N2 (flyclaw-runtime):** `run-advance.ts` re-binds steering Experience without the host `experience:none` policy on the non-legacy path. VoxLoom never sends `steering`, so the default path is unaffected. Fix it in agent-core, with a none × auto × tool-failure × terminal combination test, before any auto steering is enabled.
- **N4 (Dream in-segment order):** the planning boundary orders by (recorded_at, message_id); the segment transcript orders by (recorded_at, inbound-first, message_id). The boundary set is identical, so no message is lost or duplicated, but handles within one timestamp follow the transcript order.
  - Restoring the M1 order makes handles depend on UUID order when an inbound message and its reply share a timestamp (MEM-06 then cites the human reply at random).
  - A proper fix needs a stable tiebreak in both the cursor and the snapshot, i.e. a cursor-format change.
  - Owner decision: accept the deviation formally, or schedule that change.
- **N5:** prompts written before M2 that had no inbox mapping keep their registry outbound copy after a forget (M2 Known limits). This needs a migration sample, a cleanup command and a user-visible guarantee boundary.
- **N6:** MEM-02/03/05/10 are still baseline observations or TODOs in `memory-eval.test.ts`, while their target contracts live in the M2 unit tests. Split this into a baseline version and an acceptance version.
- **Review test gaps 6–9** (Runtime policy combinations, final gateway requests for Dream and the observer, Dream ordering with source handles, steward changes beyond D1) are only partly addressed: D1 is covered. The rest is listed for the next round.

## Still open for the owner

- Written confirmation of **D1** and **D3** (or the other semantics, with a contract change).
- The N4 decision.
- Release gates, unchanged and not blockers here: the M0-d frozen thresholds and real runs, M0-a Q1–Q5, the agent-core 0.1.8 dual-remote publish, the macOS receipt and `bun run verify`, and stopping all instances and backing up before upgrading (workspace 24 / registry 51).

## Commit status

The changes are in the working tree `/workspace/fly-family/voxloom`, **uncommitted and not pushed**. The session can write files on the host but not `.git`. Suggested message: `Fix Codex W0–M6 review: B1 digest retention after forget, B2 mode A settle window, B3 personal 记住 classification, B4 admission epochs; D1/D3 safer defaults, N1, N3`.

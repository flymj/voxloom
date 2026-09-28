# M2 lifecycle, isolation, retention and forgetting — implementation evidence, 2026-09-28

Plan: `docs/superpowers/plans/2026-09-27-installation-experience-group-memory.md`, version 2.10.2, section M2 with the design sections it cites. The plan text is unchanged. Nothing is committed or pushed.

This is **not a release receipt**. The plan's M2 release gate also needs things only the owner can supply; see "Release gates still open" at the end.

## Scope delivered

| Plan item | Status | Main files |
|---|---|---|
| M2-a schema and migration | Done. Workspace v21 and registry v47: the plan's "v20/v45" numbers were estimates and M1 already used v20/v46. `dynamic_candidates` rebuilt; new tables `memory_tombstones`, `member_settings`, `memory_outbox`, `forget_source_exclusions`, `memory_forget_reports`, `observer_passes`, `memory_audit_events`, `memory_prompt_refs`. New columns: messages `actor_kind`, `source_forget_epoch`, `memory_refs_json`; Dream `excluded_count`, `input_digest`, `excluded_message_count`, `forget_epoch`; coding task/run and intake decision `source_forget_epoch`. Registry gains `applied_memory_commands`, `runtime_run_lineage` with a reject-UPDATE trigger, `runtime_sessions.created_forget_epoch` and `inbox_run_admissions.source_forget_epoch`. Historical rows are mapped without inventing provenance, rejected rows get tombstones, and one count-only audit event is written. | `src/workspaces/memory-schema.ts`, `workspace-store.ts`, `src/storage/registry.ts`, `src/intake/intake-events.ts` |
| M2-a2 Dream writes | Done. Dream writes `origin=dream`, `tier=observation`, `use=retrieval`, `kind=solution`. `expires_at` is the earliest source expiry and `source_refs` records the segment's messages. Extra model fields are ignored. | `src/dream/dream-service.ts`, `src/knowledge/dynamic-service.ts` |
| M2-b lifecycle service | Done. `MemoryLifecycleService` with `authorizeLifecycle` implements reject, retire, supersede, `editActive`, restore, forget (C1–C5, C7, C9, C11), `--cascade`, `--cascade-from` and `forget-subject`. Tombstones are checked on create and again on activation. `memory_refs` are recorded on host prompts. All writers go through it: group commands, console, CLI, observer, the 5-turn proposal, 👍 and Dream. | `src/knowledge/memory-lifecycle.ts`, `memory-tombstones.ts`, `dynamic-service.ts`, `src/admin/admin-service.ts`, `src/cli.ts` |
| G1 (b) session reuse check | Done: the pre-M4 rules (deactivated, expired or text revised after session creation) plus the forget-epoch rule. Failing sessions are fenced in the registry and replaced. `hasPendingQuestion` ignores sessions from an older epoch. | `src/runtime/runtime-host.ts`, `memory-lifecycle.ts` (`sessionReusable`) |
| Learning-input isolation L1–L8 | Done. L1: one snapshot, then a re-check in the write transaction. L2 filters. L2' commits an empty segment. L3: `:fe${n}` scopes for Dream, the observer and intake. L4: assemble → select → freeze → re-check → submit in RuntimeHost, with a three-try reassembly loop in the dispatcher. L6: lineage is written in the same registry transaction as `accepted_run_id`. L7: the gate runs inside the create transaction. L8: the intake epoch is frozen with the decision and copied into the task and its runs; admission requires the epoch; references are filtered; `resolveSourceEpoch` has a fixed lookup order. | `dispatcher.ts`, `intake-router.ts`, `task-service.ts`, `dream-service.ts`, `dream-ledger.ts`, `source-epoch.ts`, `runtime-host.ts`, `registry.ts` |
| M2-c visibility and member settings | Done. Every write path refuses `scope=member` and `kind=preference`. A Dream entry whose human sources are all one member becomes pending for the operator. `member_settings` supports `设置我的回复语言`, `清除我的设置` and `记住：` for reply language. A fixed `MEMORY_PROFILE` template covers the sender only. Retrieval SQL filters `scope='group'` and expiry. | `src/knowledge/memory-commands.ts`, `workspace-store.ts`, `dispatcher.ts` |
| M2-d retention | Done. Expiry is checked at read time. Hourly maintenance covers every installation, including paused and `unbound_retained`: messages, expired unconfirmed entries (forgotten, no tombstone), journal summaries older than 30 days, stale exclusions and observer passes, and lineage 30 days after the run's terminal time. | `src/app.ts` (`maintainWorkspaces`), `memory-lifecycle.ts`, `registry.ts` |
| M2-e group commands and CLI | Done: `查看群记忆`, `撤销记忆`, `恢复记忆`, the settings commands; CLI `knowledge candidate list/retire/supersede/edit/restore/forget`, `knowledge forget --candidate [--cascade] / --cascade-from / --subject`, `knowledge forget-report`, `knowledge member-setting`, and bulk `retire --tier legacy_auto [--origin dream]`. | `memory-commands.ts`, `cli.ts`, `admin-service.ts` |
| Cross-db mode A | Done. Workspace transaction plus `memory_outbox`, then a registry transaction plus `applied_memory_commands`, then the local mark; replay and backoff; dead commands appear in `doctor`. Its first command is `prompt_redact` (next section). | `src/knowledge/memory-outbox.ts`, `registry.ts`, `src/doctor.ts` |
| C10 inventory and operator docs | Done: `docs/operators/group-memory.md` (C10, the upgrade order, and no rollback from backups after a forget), updates to `docs/operators/dingtalk.md`, and `CHANGELOG.md`. | docs |

## Decisions made where the plan leaves room (for review)

1. **Schema numbers:** workspace 20 → 21 and registry 46 → 47. M1 had already used the plan's 20/46.
2. **`revision`:** the existing optimistic-concurrency revision is kept and bumped by every mutation, not only body edits. Reports and `--cascade-from` compare this value, so a cascade conservatively skips an entry that was retired or restored after the report. `content_revised_at` records body edits separately.
3. **Tier of pending rows:** `NULL`, meaning not yet confirmed. Confirmation sets `confirmed`. Dream sets `observation`; migrated Dream rows are `legacy_auto`.
4. **"Member-confirmed":** an entry counts as member-confirmed when `confirmed_via='group'`. Legacy rows with an unknown confirmer are treated as steward-confirmed, which is the more restrictive choice. The `steward` role exists in the matrix, but M2 never assigns it, so group senders are always members.
5. **Tombstones keep no text:** they store a normalized content digest, a title digest and a hashed term signature. Jaccard similarity is computed over hashed terms. Human origins (`explicit_distill`, `explicit_remember`, `operator`) stop only on an exact match, never on a `superseded` tombstone; every other origin, including unknown ones, is treated as automatic.
6. **C11 scan:** E's normalized title and body are each used as a substring when they are at least 4 characters long. The fixtures place the marker in E's title, which makes "F contains E's marker" a reportable relation.
7. **Registry copies of prompts:** the C-list names workspace prompts (C5) and announcements (C6, M5). A forget also has to reach the registry copies of prompts that quote the entry: `outbound.body_json` and finalized `message_effects.content`. Otherwise the T1 registry byte search fails. These are redacted by the mode A command `prompt_redact`, which carries inbox IDs only. Prompts appended to a streamed answer are recorded in `memory_prompt_refs` (IDs only), so no extra chat row changes the recent-message windows.
8. **Event-sourced coding runs:** these live in the `coding_execution_runs` projection. Their epoch is read by joining to the logical task's frozen value, which is immutable. Legacy `coding_task_runs` rows copy the value at insert. `resolveSourceEpoch` step 2 covers both.
9. **Completion-only chat runs:** these have no Runtime session history. Their lineage is written with the input epoch, and a replay keeps the first value.
10. **Announcements:** an operator broadcast carries the epoch current when it is retained. An Agent-requested push carries `resolveSourceEpoch` of the requesting run.
11. **Observer fallback:** it is stored as `content_form='transcript'` with an excerpt of at most 2,000 characters. Group confirmation answers "需要先由操作者整理" until the operator edits it.
12. **`secure_delete`:** turned on for every workspace and registry connection, not only during forget. Otherwise text freed by earlier updates would survive in page free space.
13. **Journal `message_count`:** counts only messages sent to the model. `excluded_message_count` is kept separately.
14. **Tests changed to M2 semantics:** only where the plan changes behavior. These are Dream entries becoming pending or observations with an expiry, `:fe0` scopes, M1-b row 3 ("M2 改为要求显式恢复"), realistic `createdAt` for entries that now expire, and seeded assistant history carrying an epoch. Every such edit has an inline comment. No M0-c fixture JSON changed, so the M0-d appendix hashes still hold.

## Test evidence

Environment: cloud Linux copy of the working tree, Bun 1.3.13, agent-core 0.1.8 from the sibling checkout (same caveats as the M1R evidence). **This is not the owner's macOS environment.**

| Command | Result |
|---|---|
| `bun run typecheck` | pass |
| `bun test tests/memory-m2-*.test.ts` | **196 pass, 0 fail** (7 files) |
| memory, dispatcher, intake, runtime-host, registry, doctor, CLI, console and admin suites (31 files) | 546 pass, 9 todo, 0 fail |
| full `bun test` | **2295 pass, 6 skip, 9 todo, 7 fail** / 2317 tests, 191 files |

The 7 failures are exactly the pre-M2 environmental set recorded in the M1R evidence: the Skill CLI `missing_roots` baseline, five tests needing `/usr/bin/bwrap`, and the compiled-metadata test. One run hit a timing flake in `credential-store` ("waits for the SQLite mutex"); it passes alone and on rerun.

### Plan test → test

| Plan test | Where |
|---|---|
| Migration samples: observer ok, fallback, 沉淀一下, 5-turn, feedback, Dream; audit counts; legacy_auto bulk retire | `memory-m2-schema.test.ts` (first two tests) |
| Registry v47: lineage append-only, full-identity conflict, admissions backfilled to 0 | `memory-m2-schema.test.ts` |
| Every cell of the lifecycle matrix, including denials | `memory-m2-lifecycle.test.ts` › `authorizeLifecycle matrix` (125 cases, plus member rows and the no-`authorizeConfirm`-reuse case) |
| Edit, then Dream reproduces the old body → dropped | `memory-m2-lifecycle.test.ts` › editActive |
| Restore per state; forgotten cannot restore, only rewrite with `restored_from` | `memory-m2-lifecycle.test.ts` |
| `observer_fallback` reproposes retired text; unknown origin blocked; activation re-checks tombstones | `memory-m2-lifecycle.test.ts` |
| G3 T1 byte search of the workspace and registry files | `memory-m2-forget.test.ts` › T1 |
| T1' per-table check (only the inbound original keeps the marker) | `memory-m2-forget.test.ts` › T1' |
| T2 whitelist equality; F kept and reported | `memory-m2-forget.test.ts` › T2 |
| T3 (a) `--cascade` and (b) `--cascade-from` (report only, no rescan, byte-clean) | `memory-m2-forget.test.ts` › T3 |
| T3' F changed → skipped as changed and kept | `memory-m2-forget.test.ts` › T3' |
| Uncommitted segment deleted whole; in-flight output discarded; next run commits; all summaries cleared, stay empty after rebuild | `memory-m2-forget.test.ts` › T1 and C3/in-flight |
| Pre-M2 prompts: substring match; short text deletes conservatively | `memory-m2-forget.test.ts` › C5 |
| Mode A crash between registry and local mark; concurrent apply | `memory-m2-forget.test.ts` › mode A |
| Registry card copy of an appended prompt redacted | `memory-m2-forget.test.ts` (last) |
| **F-OCT-PASS** with every failure assertion (no candidate, audit `stale_forget_epoch` with source 0 and current 1, gate argument = `resolveSourceEpoch(R)` = 0, no prompt or appended text) and its control | `memory-m2-isolation.test.ts` |
| Observer fallback: forget before the fallback write, and the control | `memory-m2-isolation.test.ts` |
| Gate inside the write transaction; B1-b positive and negative with the tombstone matcher returning no match | `memory-m2-isolation.test.ts` |
| Forget between assembly and session selection → reassemble, one submission at n+1 | `memory-m2-isolation.test.ts` (dispatcher) |
| Forget after the last check, before acceptance → lineage n, reply n, no candidate via 5-turn or 👍, excluded from the next observer input | `memory-m2-isolation.test.ts` |
| Lineage missing before reply (`unknown_forget_epoch`); cleanup after reply keeps the message epoch; retention counts from terminal time | `memory-m2-isolation.test.ts` |
| Recovery after the session row is replaced keeps the frozen epoch | `memory-m2-isolation.test.ts` (registry) and `memory-m2-runtime-session.test.ts` (real Runtime lookup hit) |
| Frozen, never submitted, then a forget → freeze dropped, one submission at n+1 | `memory-m2-runtime-session.test.ts` (real Runtime) |
| Dream: first run after forget excludes sources with a new `fe`; all-excluded segment (0 requests, committed, counts, cursor, not rerun); snapshot boundary; forget before commit | `memory-m2-isolation.test.ts` |
| Foreground rotation asserted on the **complete model request**; `created_forget_epoch`; lineage in the same transaction; `hasPendingQuestion` | `memory-m2-runtime-session.test.ts` (embedded Runtime and recording gateway) |
| Stale input refused before any model request; forget after freeze deletes the freeze | `memory-m2-runtime-session.test.ts` |
| Reuse check fails (entry edited after session start) → session replaced, request clean | `memory-m2-runtime-session.test.ts`; rules unit-tested in `memory-m2-visibility.test.ts` |
| Coding-task sessions not rotated | `memory-m2-runtime-session.test.ts` |
| **F-INTAKE-OK**, **F-INTAKE-STALE**, delegated OK and STALE | `memory-m2-intake.test.ts` |
| Intake deferred → forget → retry uses `fe1`; direct reply carries intake epoch; retries don't refresh; old references dropped; admission requires the epoch (`@ts-expect-error`) and reads no epoch | `memory-m2-intake.test.ts` |
| **Query order** (lineage first; coding step not called; unknown without reading the current epoch) and the static check | `memory-m2-isolation.test.ts` |
| M2-c: preference and member refused on every path; single-member Dream stays pending; recitation; view shows counts; 记住 cases; only the sender's template | `memory-m2-visibility.test.ts` |
| M2-d: read-time expiry, earliest source wins, pause, confirming an expired entry, cleanup of unbound installations without a tombstone | `memory-m2-visibility.test.ts` |
| M2-e group permissions and CLI end-to-end; console and CLI regression through the lifecycle (audit, `via`) | `memory-m2-visibility.test.ts` |

The acceptance item "M0-c 场景 2、3、8、10 通过；场景 5 撤销后不复活" is covered by the tests above: 2 by supersede and edit tombstones, 3 by member settings, 8 by M1-b and tombstones, 10 by forget and session rotation, 5 by retire-then-Dream-drop. The harness fixtures were **not** edited to add lifecycle steps, because that would change the M0-d fixture hashes. Their baseline observation tests still pass. In MEM-05 one assertion changed to M2 semantics: a Dream entry sourced from a single member is now pending.

### Files (sha256 after this step)

| File | sha256 |
|---|---|
| `src/knowledge/memory-lifecycle.ts` | `f8c53caa445e058fbb5df33262e513e937a3931595ec059aa2db05bf85824dc4` |
| `src/knowledge/memory-tombstones.ts` | `dbf8ad6974b9ff922e9db95d97dd60cb1f66c4ee92afde5b92be4b0f588febe9` |
| `src/knowledge/memory-commands.ts` | `2c7b7af7e94432594ae68799aa81b5b5e543cd3f920237c706aa4fdaac3da683` |
| `src/knowledge/memory-outbox.ts` | `00ab7c0bbc1c23dcbf9f96cb1966907b3ae6f58c94286ecb710754305d87cf0f` |
| `src/knowledge/source-epoch.ts` | `1af4fb78cb85e39dca0da508969d47c6b1c552e872bfd9554eda737d0f495c04` |
| `src/workspaces/memory-schema.ts` | `3b52391c01413771b404d24d1d8af790037b521c767109904cfb7c277b7d61df` |
| `src/workspaces/workspace-store.ts` | `f4af837a1469a5042470a813403988286b5abcd72445c67b462cc6787bfaf77d` |
| `src/workspaces/dream-ledger.ts` | `31dee679ea4c20e1a84144336ab9f98bd44994e74e082e5db8ec6e50e44b506f` |
| `src/storage/registry.ts` | `263827f30076d53880f70421760099f477b78cb739d846aa44f68d4ffac9f874` |
| `src/runtime/runtime-host.ts` | `841dc8c96043cec98fd62b21f5a9a32e1a160ee7f9389b9ec2608e83f77d6ad7` |
| `src/dispatch/dispatcher.ts` | `71861052d5cb0a9305cce47ba1f27eef9e11450d655b3291f6ee0c055fe3e06c` |
| `src/dispatch/intake-router.ts` | `383f3f45b7b9cb8766f662670588724200990960c42c75954bd6be3c63038973` |
| `src/dream/dream-service.ts` | `29e4669b8ea33ad51ce85d970f877858bc4e31c90683517b4e7f55afe04a722c` |
| `src/knowledge/dynamic-service.ts` | `5c4900e029371fadd21076d87386ee308d7cbf123464debdc184415c95b297d4` |
| `src/app.ts` | `e84825861f95a20c28747f823f31f586c32cf056c67bf093e8e73a215fef7b6b` |
| `src/cli.ts` | `1abe924dd6fbc55ad81d5e40f2036a93cdbb6587255aee4ca3019ed7e09df0ba` |
| `src/admin/admin-service.ts` | `12d0dcc0e7aa4d18949d625ced7a06cd677152157c68d74361ef304af1bd6162` |

## Known limits, stated rather than papered over

- **Pre-M2 observer prompts in the registry.** They were stored under `candidate:<id>` with no inbox. Their workspace copies are deleted by C5; their registry `outbound` copies cannot be mapped and stay until someone deletes them. Prompts written from M2 on are mapped.
- **Old Runtime sessions** under the pre-M2 Dream and observer scopes are simply no longer used, as the plan says. They are not deleted: Runtime history is outside every guarantee.
- **M4/M5/M6 parts of the M2-b test list** (injection records, the upgrade marker, `admission_format`, `group_memory.recall`, announcements C6) belong to those slices and are not implemented here.
- The **delivery-branch 👍** is exercised on a task admitted through `CodingTaskService.admit` with an explicit epoch (the path `app-feedback.test.ts` already uses). The intake → task epoch chain is covered separately through the real dispatcher. The FakeCodingExecutor path does not produce `completion_direct` deliveries for event-sourced group tasks.

## Release gates still open (owner-only)

- M0-a: owner confirmation of the Q1–Q5 conclusions. Q4 is decided. The plan says M2 cannot be released without it.
- M1R release: the agent-core 0.1.8 change is on disk only. It must be committed and published, and VoxLoom must ship against it.
- The macOS baseline receipt and `bun run verify` (test, typecheck, compile, compiled smoke) in the owner's environment. The compiled smoke needs a committed tree.
- M0-d freeze values: model IDs, thinkingEffort, sample count, budget, Δ and sign-off. These gate M4/M5, not M2.

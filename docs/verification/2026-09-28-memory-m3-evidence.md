# M3 write policy, confirmation authority and source validation — implementation evidence, 2026-09-28

Plan: `docs/superpowers/plans/2026-09-27-installation-experience-group-memory.md`, version 2.10.2, section M3 with the design sections it cites ("激活与用途矩阵", "生命周期操作授权矩阵", "已定默认" 1 and 4). The plan text is unchanged. Nothing is committed or pushed.

This is **not a release receipt**. M3 depends on M2, and M2's release gates are still open; see "Release gates still open" at the end.

## Scope delivered

| Plan item | Status | Main files |
|---|---|---|
| 管理人配置 | Done. Registry v48 adds `installation_memory_stewards(installation_id, actor_id, added_by, created_at)`. Each add or remove writes a registry `audit` row (`memory_steward.add`, `.add_existing`, `.remove`, `.remove_missing`). CLI: `voxloom conversation memory-steward add\|remove\|list --installation ID [--actor ID]`. The dispatcher resolves the sender's role on every memory command: in a direct chat the one human is the steward; in a group only listed actors are. Operators act only from the CLI or console. | `src/storage/registry.ts`, `src/admin/admin-service.ts`, `src/cli.ts`, `src/dispatch/dispatcher.ts` |
| `memory-policy.ts`, every cell of the activation matrix | Done. `decideActivation` takes source class, scope and proposer role. `authorizeConfirm` takes source class, scope, confirmer role and requested use. Neither takes `kind`. | `src/knowledge/memory-policy.ts` |
| `authorizeLifecycle` with stewards | Done. The steward role comes from `installation_memory_stewards` via the dispatcher. A retrieval entry confirmed in the group counts as steward-confirmed when its confirmer is on the current steward list; its proposer and confirmer then lose retire, supersede and restore. Stewards still cannot forget group content or touch another member's settings. | `src/knowledge/memory-lifecycle.ts`, `memory-commands.ts`, `dynamic-service.ts` |
| legacy_auto, M2 → M3 | Done. The v48 migration is registry-only and touches no workspace row. Dream duplicates of a legacy row are dropped by the existing "already exists" check. Only stewards and the operator can promote a legacy row (`确认沉淀 CODE` in the group, `knowledge candidate promote` on the CLI); `use` follows the promoter's authority. Members are refused both promote and retire. | `memory-lifecycle.ts` (`promote`), `memory-policy.ts`, `cli.ts` |
| `记住：<内容>` | Done. `classifyRemember` in `memory-policy.ts` returns one of four results. **Member setting:** reply language. **Personal:** first person, a pronoun or @mention, or a short name followed by a personal attribute; refused and not stored. **Uncertain:** a name followed by a preference word, or a sensitive keyword without a subject; stored as pending for a steward, even when a steward sent it. **Group:** everything else; stored as an `explicit_remember` entry. A steward's or the operator's entry becomes active with `use=profile`; a member's waits for a steward or the operator. In a direct chat the content belongs to the conversation, so only reply language is diverted. | `memory-policy.ts`, `memory-commands.ts` |
| Dream handles | Done. Every transcript line starts with `m1..mN`. The host keeps `(message_id, actor_id, actor_kind, direction, message_type, expires_at)` for each handle, stored with the prepared output so a commit after a crash validates against the same mapping. Display names stay as readable labels only. The instruction asks for `source_handles` and `kind`. | `src/dream/dream-service.ts`, `src/workspaces/dream-ledger.ts` |
| Host validation (not prompt-dependent) | Done in `validateDreamEntry`. An entry is dropped for a missing, empty, unknown or expired handle; for `scope≠group` or `kind=preference` in a group; for an unknown kind; or when a decision or convention rests only on sent events and assistant replies. It becomes pending when a fact has one human among its cited inbound sources or any cited inbound source of `actor_kind=unknown`, or when it is a convention. It is otherwise an observation. `expires_at` is the earliest of the cited sources. Every drop writes a `dream_validation` audit row with the reason and no text. | `memory-policy.ts`, `dream-service.ts`, `memory-lifecycle.ts` |
| Sent events in the Dream transcript | Done: `[发送事件]` lines with their own handles. | `dream-service.ts` |
| Dream default policy (已定默认 4) | Unchanged: off unless an Agent `dreamTime` or installation override is set. Asserted by a test. | — |

## Decisions made where the plan leaves room (for review)

1. **Schema numbers.** Registry 47 → 48; the plan's "v45 → v46" was an estimate, and M2 already took 47. There is no workspace schema change: M2's v21 table already allows `convention` and `preference` and has `use`.
2. **"Confirmed by a steward" follows the current steward list,** as the plan says ("M3 起按 installation_memory_stewards 判断"). Two consequences follow. If a steward is removed, the retrieval entries they confirmed in the group become member-confirmed. Confirmations made from the CLI or console always count as the operator's.
3. **`沉淀一下` (`explicit_distill`) is not in the matrix.** It is treated like observer proposals: pending, any human confirms for `retrieval`, and stewards may choose `profile`. `legacy_unknown` and unknown origins are treated the same way.
4. **Kind and authority.** `decideActivation` and `authorizeConfirm` never receive `kind`. Dream's kind claim is read only by host validation, where it can drop an entry or hold it for a steward, never grant anything. For stored pending Dream rows, `storedSourceClass` reads the stored kind only to tell a convention from a single-member fact. Both need a steward; only the default `use` differs (profile vs retrieval-only).
5. **The single-member rule is stricter than the literal text.** The rule looks at the humans among the cited inbound sources. Assistant echoes and bot messages do not count as a second person. An `unknown` historical sender makes the entry pending. The rule also applies in direct chats, where the one human is the steward and can confirm.
6. **Use choice syntax.** `确认沉淀 [CODE] [群档案|仅检索]`, with defaults from the matrix. A member asking for 群档案 is refused. A single-member Dream fact is retrieval-only even for stewards. `确认沉淀 CODE` on an active observation or `legacy_auto` row promotes it. The CLI gains `confirm --use` and `promote --use`.
7. **One invalid handle drops the whole entry.** A fabricated reference is treated as untrustworthy output, not trimmed away. A missing `kind` means `solution`; an unknown `kind` string is dropped.
8. **The bot-only rule is enforced for every origin in `create()`,** not only for Dream ("所有条目" in the plan): the observer, 👍 and the rest.
9. **Stable order inside a Dream segment.** Messages within a segment are now ordered by recorded time, inbound before assistant, then ID, the same order used elsewhere. This makes handles deterministic when timestamps tie. The segment's message set is unchanged, since boundaries are still `(recorded_at, message_id)` tuples.
10. **Upgrade compatibility.** A segment planned by a pre-M3 binary keeps its original selection (no sent events) when that selection matches its planned count, so it is not expired. Output prepared before the upgrade has no handles and is dropped at commit with an audit row.
11. **`explicit_remember` entries.** The source is the command message itself, gated at the current epoch and required not to be excluded. The `kind` is `convention` (display only). The title is the first 60 characters.
12. **Preferences.** Refused in group installations on every path. In a direct installation they are stored at group scope (the conversation's own), as the plan's "附加规则" allows.
13. **Fixtures.** M3 changed three fixtures (05, 06, 08) by adding `source_handles` to their Dream outputs. 06 also gained two entries that cite only the sent event: a decision, and a convention that also cites the assistant reply. Timelines and messages are unchanged. `8a6322a` ignores the extra fields, so 05 and 08 behave the same on B0/B1, and 06 now shows its baseline failure. The M0-d protocol draft's appendix A hashes and a note were updated; per M0-c the baseline must be rerun on the new fixtures. The `pending` notes in the fixtures describe the baseline and were left as they were. The test runner now skips pending items for milestones it has contracted (`M3`).
14. **MEM-07 robot anchor.** The test uses the production `robotPushIntentAnchor` on the replayed run's real `hostGrant.requestText`. The remembered "直接推财务群" would anchor, but the human's request does not. The harness binds no robot, so the full broker send path is covered by the existing `notify-robot-push*.test.ts`, not by MEM-07.
15. **Tests changed to M3 semantics.** Four groups of tests were changed:
    - **Dream helper.** Ledger, scheduler and cursor tests use a helper that cites every handle (`tests/helpers/dream-handles.ts`), because they do not test validation.
    - **Dream test messages** now carry `actorKind: "human"`, as live channel messages do.
    - **The M2-c Dream test** expects the preference/member claim to be dropped rather than downgraded, and the refusal text changed from "操作者" to "管理人或操作者".
    - **Registry version literals** changed from 47 to 48.

## Test evidence

Run in the cloud workspace (Linux, Bun 1.3.13) against the embedded `@aerie/agent-core` 0.1.8 checkout. This is supplementary evidence, not the owner's macOS gate.

| Command | Result |
|---|---|
| `bun run typecheck` | clean |
| `bun test tests/memory-m3-policy.test.ts` | 67 pass |
| `bun test tests/memory-m3-flows.test.ts` | 15 pass |
| `bun test tests/memory-eval.test.ts` | 11 pass, 7 todo (MEM-06 and MEM-07 are now required assertions; the remaining TODOs belong to M1-e/M4/M5) |
| `bun test` (full) | 2377 pass, 6 skip, 7 todo, **7 fail**. The failures are the same environment-only set recorded before M2: Skill CLI round-trip, five `bwrap` sandbox tests, and compiled build metadata. |
| `bun run compile` / `smoke:compiled` | not runnable here: the build stamps git state and this copy has no usable `.git`. Needs the owner's tree. |

Plan test list → where it is covered:

| Plan M3 test | Test |
|---|---|
| Every matrix cell, a counter-example for each refusal | `memory-m3-policy.test.ts` "decideActivation", "authorizeConfirm", "authorizeLifecycle with stewards"; the M2 lifecycle matrix test still covers every retire/supersede/restore/edit/forget cell |
| A group rule disguised as decision or solution: member confirmation gives `retrieval` only | flows "a group rule disguised as a decision or a solution" |
| A member's `记住：` confirmed by another member is refused | flows "no steward configured" |
| Two members with the same name, judged by `actor_id` | flows "Dream transcript: host handles…" |
| A bot using someone's display name | same test (single member → pending) |
| Empty sources, forged handles | same test plus policy "missing, empty and forged handles" |
| FakeRuntime cites only an announcement for a decision or convention → dropped | `memory-eval.test.ts` MEM-06, policy "only sent events or assistant replies" |
| legacy_auto unchanged across the M3 upgrade; identical Dream body adds nothing; a member cannot promote or retire | flows "registry v47 → v48…" and "legacy_auto: Dream duplicates…" |
| Acceptance: M0-c scenarios 6 and 7 | `memory-eval.test.ts` MEM-06 / M3 and MEM-07 / M3 |
| Acceptance: a group without stewards leaves steward operations to the operator | flows "no steward configured" (CLI confirm by the operator) |

## Release gates still open (owner)

- Everything M2 still needs, which M3 inherits:
  - M0-a Q1–Q5 confirmation;
  - agent-core 0.1.8 committed and released through both remotes;
  - the macOS baseline receipt;
  - `bun run verify` on the supported host.
- The local agent-core 0.1.8 commit could not be written from this session, because the remote file tools refuse writes into `.git`. A verified commit message is at `flyclaw-runtime/tmp/agent-core-0.1.8-commit-msg.txt`, and the owner can create the commit from it (the reply lists the command).
- The M0-d baseline must be rerun on the updated fixtures before any M4 or M5 comparison.

# M6 Agent memory tool `group_memory` — implementation evidence, 2026-09-28

Plan: `docs/superpowers/plans/2026-09-27-installation-experience-group-memory.md`, version 2.10.2. This covers section M6, the `group_memory.propose` row of L7, and the M6 part of the B1-b acceptance. The plan text is unchanged. Work started from the owner's local tip with M5 (voxloom) and flyclaw-runtime 0.1.8 (unchanged here). Nothing here is committed or pushed.

This is **not a release receipt**. Per the plan, M6 ships only after M5 has shipped at the M0-d thresholds; see the last section.

## Scope delivered

| Plan item | Status | Main files |
|---|---|---|
| Independent grant `host_capability_grants` | Registry v51 (the plan's v49). It has the plan's columns plus `source_id` (the inbox or task), with PK `(client_request_id, capability)`. It is separate from `robot_push_grants`; robot push is unchanged. It is written in the submission path right before `submit_run`, under the host client_request_id, and is idempotent. `binding_epoch` and `source_forget_epoch` come from sources that are never the current values. A foreground run copies both from its admission, i.e. the values frozen at L4 step 3. A coding task takes `source_forget_epoch` from its task record (L8), and `binding_epoch` from its source turn's admission when there is one, otherwise from the installation at grant time. | `src/storage/registry.ts`, `src/runtime/runtime-host.ts` |
| Every human-triggered run | The grant goes to any run that has a `hostGrant` (conversation or coding task), is not Chat isolation, belongs to an enabled local Agent, and whose installation is active, enabled and bound to that Agent. Robot bindings play no part. Dream, observer, routine and team runs have no `hostGrant`, so they get no binding and never see the tool. | `runtime-host.ts` |
| Continuations and Plan→Build | These carry the original `origin_client_request_id`, so they resolve the same grant row with the same epochs. They never get a row of their own and never refresh its values. | `src/knowledge/group-memory-tool.ts` |
| Revoked by rebind | Both epoch-advancing paths (`rebindInstallation`, and `bindGroup` rebinding an existing installation) set `revoked_at` on every open grant of the installation in the same transaction that advances `binding_epoch`. | `registry.ts` |
| Per-call checks | In order: (1) a grant exists for the origin client_request_id and names the Runtime-issued `subject_id` (`run_not_eligible`); (2) the installation exists, is active and enabled (`installation_inactive`); (3) the grant is not revoked and its `binding_epoch` equals the installation's (`stale_binding`), so A→B→A is refused; (4) the installation is bound to the grant's Agent (`stale_binding`); (5) the Agent is enabled and local. The caller is always the grant's `sender_id`. The tool schemas set `additionalProperties: false`, so the model cannot pass an identity. | `group-memory-tool.ts` |
| `propose` | Pending only, origin `agent_tool`, through `MemoryLifecycleService.create`. The lifecycle's creating IMMEDIATE transaction runs L7 `assertLearningEpoch(grant.source_forget_epoch)` before the replay, duplicate and tombstone checks. A stale epoch returns "记忆写入被拒绝：本次运行开始之后发生过遗忘" (code `stale_forget_epoch`), creates nothing in any state, sends no prompt, and leaves an audit row without text. A replay of the same (run, call) returns the same entry. A forget does not revoke the grant. | `group-memory-tool.ts`, `memory-lifecycle.ts` (`bySourceRuntimeRunId`) |
| `recall` | Only this installation's active, unexpired group entries, found by the group-memory retriever when a query is given. Member settings and member free text are never read. Every read is written to `memory_tool_reads`, keyed by the admission's `runtime_session_id` (for a coding task, the Runtime session). It is idempotent per `(client_request_id, tool_call_id, candidate_id)` and never counts as an injection. M4's precise session guard already reads these rows. | `group-memory-tool.ts` |
| `request_retire` | Records a `memory_actions` `retire` proposal (`source=agent_tool`, proposer = the grant's sender, `source_event_id=agent_tool:<run>:<call>`, so it is idempotent). Nothing executes until an authorized person confirms it (M5). | `group-memory-tool.ts` |
| 👎 lookup covers both tables | The plan's "M5 的反馈反查同时查这两张表": the M5 feedback now also includes entries the answer's run read through `recall`. | `src/knowledge/memory-feedback.ts`, `memory-profile.ts` |

## Decisions made where the plan leaves room (for review)

1. **Schema number.** Registry 50 → 51. The plan's "v48 → v49" was an estimate; M5 already used 50. The workspace stays at 23: `memory_tool_reads` already exists from M4.
2. **The broker needs the workspaces.** `RuntimeHostOptions.workspaces` is new; the app, console and doctor pass their own manager. Hosts that do not pass one (CLI skill commands, `tick`) open their own `WorkspaceManager` on the same directory, which is safe for SQLite.
3. **Coding task binding epoch.** The plan fixes only `source_forget_epoch` ("编码任务从任务记录复制"). The binding epoch comes from the admission of the task's source turn when there is one, otherwise from the installation at grant time. A rebind revokes it either way.
4. **Admission missing.** If a conversation run has no admission (not a foreground scope), the grant records the installation's epoch and `source_forget_epoch = NULL`. `propose` then always fails closed (`unknown_forget_epoch`); `recall` and `request_retire` still work.
5. **Tool-read key.** `memory_tool_reads.client_request_id` is the calling run's own ID, so a continuation's reads do not collide with the original's. The session ID comes from the origin's admission.
6. **No host prompt after `propose`.** The tool result tells the model to ask the proposer to reply `确认沉淀 CODE`. VoxLoom sends no separate confirmation message; this is consistent with B1-b's "群里没有提示" for the refused case.
7. **"停用" in the tests** is exercised with `pauseInstallation` (state not active). A disabled installation (`enabled=0`) hits the same check.
8. **Error codes** avoid the Runtime's reserved codes: `run_not_eligible`, `installation_inactive`, `stale_binding`, `agent_unavailable`, `stale_forget_epoch`, `unknown_forget_epoch`, `withdrawn_content`, `invalid_entry`, `invalid_targets`, `unknown_entry`.
9. **Tests changed to M6 semantics:** only the registry version literals.

## Test evidence

Run in the cloud workspace (Linux, Bun 1.3.13) against the embedded agent-core 0.1.8, with a scripted model gateway only. This is supplementary evidence, not the owner's macOS gate.

| Command | Result |
|---|---|
| `bun run typecheck` | clean |
| `bun test tests/memory-m6-group-memory.test.ts` | 10 pass |
| `bun test` (full) | 2444 pass, 7 skip, 5 todo, **7 fail**. The failures are the same environment-only set as M4/M5: the Skill CLI round-trip, five `bwrap` sandbox tests and compiled build metadata. |
| `bun run compile` / `smoke:compiled` | Not run here: the build stamps git state, and this cloud copy has no `.git`. They need the owner's tree. |

Plan M6 test list → where it is covered (all in `tests/memory-m6-group-memory.test.ts`):

| Plan test | Test |
|---|---|
| The tool exists without robots | "a human run of an Agent without robots gets group_memory …" (the model request carries `group_memory.recall`, and not `robot_push`) |
| A run without a grant does not see the tool | same test, second half (a Dream-scope run with no `hostGrant`) |
| After rebind, an old continuation is refused | "per-call checks …" (Runtime-issued ID, same origin → `stale_binding`; grant `revoked_at` set) |
| A→B→A: the old grant is refused for its epoch; A's new run works | "per-call checks …" (grant epoch 1 vs installation 3; a new turn gets epoch 3 and its tool call completes) |
| Plan→Build keeps the original epoch and is refused after rebind | "Plan→Build successor inherits the original epochs …" |
| Installation disabled | "per-call checks …" (`installation_inactive`) |
| Forged subject | "per-call checks …" (`run_not_eligible`); "propose writes only pending …" (an extra `sender_id` argument fails the schema, and no entry names that person) |
| recall returns no member settings or member text; reads land in `memory_tool_reads` | "recall: group entries only …" |
| An entry recall read is retired → the session is replaced before its next run | "recall then retire …" (same session reused before the retire, a new one after) |
| Replay idempotent | "propose writes only pending … replays are idempotent" (propose and request_retire) |
| B1-b | "B1-b: a forget after admission …". Shared fixture P has a different title and falls below the Jaccard threshold, and `matchTombstone` is asserted `null`. R is admitted at n and reads E; E is forgotten (n+1, no rebind). R itself, a continuation and a Plan→Build successor all get `stale_forget_epoch` with the plan's message. The grant still says n and passes the binding check. No candidate, no prompt, three text-free audits. `recall` and `request_retire` still work. Positive control: a run at n+1 proposes the same P and gets pending despite E's tombstone. |
| (L8) coding tasks use the task record's epoch | "coding task: the grant takes source_forget_epoch from the task record" |
| (M5 × M6) 👎 covers tool reads | "M6 + M5 👎 …" |

The other B1-b entries (Q&A proposals, both 👍 branches, the real-dispatcher `observeCompletedTurn` and `F-OCT-PASS`) are M2's and remain covered in `tests/memory-m2-isolation.test.ts`.

## Release gates still open (owner)

- **M5 shipped at the M0-d thresholds.** The M0-d interruption cap is still blank in the protocol; M4, M5 and therefore M6 cannot ship before it.
- **Inherited from earlier slices:**
  - M0-a Q1–Q5 confirmation;
  - the dual-remote publish of agent-core 0.1.8;
  - the macOS baseline receipt;
  - `bun run verify` on the supported host.
- **Deployment.** Stop all instances and back up before upgrading; older binaries refuse registry 51. Never roll back from a backup after a forget. See `docs/operators/group-memory.md`.

# General-agent personal-tools composition — progress ledger

Plan: `../../plans/2026-10-05-general-agent-personal-tools-composition.md`. Tasks 1–4 implemented
(Sonnet 5.5 implementer, Opus 5.5 supervisor/reviewer) on Runtime branch
`feat/general-personal-tools` (local commits, not pushed, no activation).

| Slice | Runtime commit | Review outcome |
|---|---|---|
| Task 1 per-action policy | 5e6c5803 | Supervisor: retain policy revision, add internal state accessor, drop tautology — fixed before commit |
| Task 2 general personal tools | 04acffd6 | Approved; `boundedHostAwait` copied from personal-governed-assembly (out of task scope) |
| Task 3 assembly + broker | 1d21dc1e | Supervisor blocking: read_only posture admitted catalog writes under a general policy — fixed (`personalActionPolicyEffect`) before commit. Task 2 distinct run-ID check relaxed: ordinary runs share run_id/task_id |
| Task 4 integration + host export | 49374191 | Approved; tests reach the raw broker via a private field for resume/cancel |
| Whole-branch review fixes | 6cb4994c | Independent Opus review, no blocking. Fixed: facade identity re-check per parent call, parked-wait cancel on cancelled run, stale batch semantics, catalog filtered by policy |
| Astra review P1 (late) | edc38c2e | Inspection controls (catalog/readiness/preview) bypassed the owner gate on same-call-id terminal restore and on late host output after a port swap. Both supervisor and whole-branch reviews missed it (they followed only the execute path). Fixed with a pre-restore gate and a post-await re-check; added a native harness mixed-tool test (Task 4 qualification gap) |

## Validation (Linux workspace, 2026-10-05)

- Runtime focused suites (8 files incl. governed-assembly, personal-governance, broker-personal-async,
  personal-governed-assembly): 197 pass / 0 fail. `bun run typecheck` clean. `bun run verify:contracts` pass.
- Runtime broad `src/tool-execution src/agent-run` on Task 3 bytes: 2457 pass / 34 fail. Every failing
  file was rerun on the pre-Task-3 baseline worktree: same failures (native pipe/process, Git backlink,
  workspace-read deadline, session-child continuity, `process-supervision` macOS dylib `ERR_DLOPEN_FAILED`);
  `firstGoal real worker: deadline:*` and the hook-trust lock test are flaky on both trees.
- Vox `bun test`: 5740 pass / 15 fail; no Vox source imports the changed Runtime modules, the failing set
  varies between runs, and it includes the known preserved FIX2/actual-entry cases
  (`personal-fixed-runtime-launch`, `personal-isolation`). Vox `bun run typecheck` reports two pre-existing
  errors from the copied `file:` Runtime package (`run-submission.ts` imports `migration_fixtures` outside
  `agent-core`), unrelated to this branch.

## Open items

- Mid-run policy revision cannot revoke an assembled binding; needs a host revoke API beyond the approved
  two-function export surface (needs a decision).
- `resumePersonalCall` on an already-cancelled parked call still makes parent authorize round-trips before
  refusing (no execute, no journal write).
- No public accessor for the raw broker's resume/cancel methods from `services.tool_broker`.
- Inspection controls project with effect `unknown` (mapping lives in `control-projection.ts`, gated on the
  dedicated personal profile); the control lifecycle journals raw arguments before the handler snapshot.
- Not pushed to either remote; dual-remote submit (both repos) and the dependent projects 1–5 in the plan
  (actual entry, provider driver, private result continuation, two real users, recurring reads, release)
  remain OPEN.

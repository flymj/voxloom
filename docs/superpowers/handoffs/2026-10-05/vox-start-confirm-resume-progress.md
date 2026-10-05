# Vox personal task start / confirm / resume — progress ledger

Plan: `../../plans/2026-10-05-vox-personal-task-start-confirm-resume.md` (held parent authorization, user decision
2026-10-05). Sonnet 5.5 implemented each task; Opus 5.5 reviewed each slice before commit and ran a whole-plan
independent review. Local commits on `main` of each repo; not pushed yet.

| Slice | Commit | Review outcome |
|---|---|---|
| R1 Runtime per-run hook | Runtime 55c66805 | Approved. Hook failure fails the run (`personal_tools_unavailable`); release after execution allows re-prepare |
| R1b inspection replay fix | Runtime edc38c2e | From Astra review (see composition-progress.md) |
| V1 catalog + policy mapping | Vox 921b652 | Approved |
| V2 parent port (held authorization) | Vox dd99485 | Approved; event shape checked against Runtime; approvals schema v5 adds durable rejection |
| V3 service + host wiring | Vox 3f4ed33 | Supervisor decision: personal runs hosted in console-server via new `agent-run.ts` (no existing Agent→run helper). Blocking fix before commit: tenant registry was opened writable → `Registry.openReadOnly`. Sabotage found 2 coverage gaps (hook re-bind, cancel without rejectAll), tests added |
| V4 end-to-end qualification | Vox f1e04aa | 8 scenarios pass with real in-process Runtime. Supervisor decision: personal tasks stay `requestedCapabilities: ["read"]` (asserted) until the host boundary exists |
| Whole-plan review fixes | Vox dc28db0 | Independent Opus review, no blocking. Fixed: ended/interrupted runs keep approvals decidable and status stuck → retire approvals, fence/close slot, terminal status, decide/resume conflict; hook run-id check; bounded in-memory records |

## Validation (2026-10-05, Linux)

- Runtime focused suites and `general-personal-hook.test.ts` pass; typecheck and `verify:contracts` pass.
- Vox `tests/personal-*.test.ts`: 544 pass / 3 fail — the 3 are the known preserved `personal-fixed-runtime-launch` /
  `personal-isolation` cases. Full `bun test` failures match the pre-plan baseline (doctor, knowloom-endpoint,
  managed-knowledge-e2e, skill-cli, console-client/command, telemetry-delivery, skill-catalog(-admin) — the last two
  re-verified on a pre-V1 worktree). Typecheck: only the 2 known `run-submission.ts` errors from the copied `file:` package.

## Open items

- Real account login and provider driver (auth endpoints still `UNAVAILABLE`; default driver fails safely with
  `personal_provider_unavailable`, redacted to `personal_call_redacted` in model-visible results).
- Host boundary: general agent runs execute inside console-server under the admin OS identity. User direction: give
  agent execution a dedicated Unix account. Until then personal tasks stay read-only and personal accounts not ready.
- Per-Agent scenario mode / capabilities (editor) — personal tasks use the general default policy and `["read"]`.
- Durable park + continuation (survive restart); today a restart marks in-flight tasks `failed`, and tasks completed
  before a restart read `unknown`.
- Rejected approvals are not shown in the HTTP contract (`listApprovals` omits them).
- Private result continuation, group continuation, recurring reads, two-real-user acceptance, release.

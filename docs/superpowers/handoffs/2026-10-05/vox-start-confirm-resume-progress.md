# Vox personal task start / confirm / resume — progress ledger

Plan: `../../plans/2026-10-05-vox-personal-task-start-confirm-resume.md` (held parent authorization, user decision
2026-10-05). Sonnet 5.5 implemented each task; Opus 5.5 reviewed each slice before commit and ran a whole-plan
independent review. Local commits on `main` of each repo; not pushed yet.

| Slice | Commit | Review outcome |
|---|---|---|
| R1 Runtime per-run hook | Runtime ffd00c48 (pre-rebase 55c66805) | Approved. Hook failure fails the run (`personal_tools_unavailable`); release after execution allows re-prepare |
| R1b inspection replay fix | Runtime f8269cea (pre-rebase edc38c2e) | From Astra review (see composition-progress.md) |
| V1 catalog + policy mapping | Vox 921b652 | Approved |
| V2 parent port (held authorization) | Vox dd99485 | Approved; event shape checked against Runtime; approvals schema v5 adds durable rejection |
| V3 service + host wiring | Vox 3f4ed33 | Supervisor decision: personal runs hosted in console-server via new `agent-run.ts` (no existing Agent→run helper). Blocking fix before commit: tenant registry was opened writable → `Registry.openReadOnly`. Sabotage found 2 coverage gaps (hook re-bind, cancel without rejectAll), tests added |
| V4 end-to-end qualification | Vox f1e04aa | 8 scenarios pass with real in-process Runtime. Supervisor decision: personal tasks stay `requestedCapabilities: ["read"]` (asserted) until the host boundary exists |
| Whole-plan review fixes | Vox dc28db0 | Independent Opus review, no blocking. Fixed: ended/interrupted runs keep approvals decidable and status stuck → retire approvals, fence/close slot, terminal status, decide/resume conflict; hook run-id check; bounded in-memory records |
| F1 review blockers | Vox 484331f | External review: default task policy was never wired in console-server (tests injected it; supervisor review missed it) and `waiting_user` was mapped to failed. Fixed: default policy with a real-wiring test; `waiting_for_input` + `POST /<id>/reply` resuming the same Runtime run with the same binding and refreshed deadline; other Runtime waits end explicitly; rejected approvals listed |
| F2 Console actions | Vox 9ac4479 | Approve/reject, resume, reply (with the question shown), cancel; status copy per state; 409 reload |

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
- Durable park + continuation (survive restart); today a restart marks in-flight and question-waiting tasks `failed`,
  and tasks completed before a restart read `unknown`.
- The task question is masked heuristically; inject the known-secrets redactor into the service.
- Private result continuation, group continuation, recurring reads, two-real-user acceptance, release.
- **Participant Console does not pass original design acceptance** (user run, 2026-10-06): normal users land on the
  Agent configuration list with admin-like navigation instead of the 09 participant “use and tasks” experience.
  Restoration plan: `../../plans/2026-10-06-participant-console-restoration.md`.

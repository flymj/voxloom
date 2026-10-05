# Single-user trial preparation — progress ledger

Plan: `../../plans/2026-10-06-single-user-trial.md`. Sonnet 5.5 implemented each task; the supervisor reviewed every
slice before commit and an independent whole-plan review found no blocking issue (4 should-fix, 3 nits, all fixed).

| Slice | Vox commit | Notes |
|---|---|---|
| T1 real-trace fixtures | f790b98 | User's sanitised DWS v1.0.62 (70323e14) capture pins login prompt, login JSON, profile list, get-self, auth status |
| T2 read-only recover dry-run | ce8c7a4 | No migration, expiry or writes; refuses WAL/sidecar stores; shared decision with the real path |
| T3 `voxloom trial check` | 0ba7910 | Read-only Chinese preflight; never performs a valid-proof link handshake |
| T4 console wiring | fa85a7b | launchd console env inputs, macOS `--wire-console`, Linux drop-in DWS args |
| T5 rehearsal mode | dc00865 | `VOXLOOM_PERSONAL_REHEARSAL=1`; rehearsal driver only, durable source marker, two-lock seam |
| T6 runbook | f48f4f5 | `docs/trial/SINGLE-USER-TRIAL.md` + consistency test |
| Test flake | d54dea4 | DWS connect negatives wait for credential cleanup |
| Review fixes | (this push) | Rehearsal rows never pin real accounts; trial check reads the Console config; visible unavailable reasons; launchd re-run keeps wiring; dry-run nits |

## For the user (macOS)

Follow `docs/trial/SINGLE-USER-TRIAL.md`: install and verify the executor, pin DWS, `voxloom trial check`, optional
rehearsal, connect DWS, one read task, one confirmed write. Still to capture during the trial: `doc +search`,
`doc +fetch`, the `todo +remind` receipt and an expired login (DWS-LIVE-CHECK A5–A8).

## Not verifiable in this Linux workspace

Real PlistBuddy / plutil / launchctl / dscl behaviour, the macOS LaunchDaemon, the Seatbelt sandbox path, and the
macOS boundary probes. All are covered only by dry-run rendering and stubbed tests.

## Open

- Result persistence and cross-restart continuation; multi-user concurrent personal accounts; a1 / acode; Linux
  sandbox backend; 09 「我的对话」.
- `deploy/launchd/install.sh` still defaults `VOXLOOM_CODING_EXECUTOR` to `aerie` and does not inherit it on re-run
  (the runbook passes `runtime` explicitly).
- `voxloom trial check` cannot confirm from the command line that the executor session is live (warns instead).

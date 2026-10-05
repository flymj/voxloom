# DWS account connection and driver — progress ledger

Plan: `../../plans/2026-10-06-dws-account-and-driver.md`. Decisions (user, 2026-10-06): DWS first; binds to each Vox
user account; CLI runs unsandboxed by default, `VOXLOOM_PERSONAL_PROVIDER_SANDBOX=required` asks for a sandbox (macOS
Seatbelt; Linux not ready); operator recovery (option 1). Sonnet 5.5 implemented; Opus 5.5 reviewed each slice and ran
an independent whole-plan review (1 blocking, fixed).

| Slice | Commit | Notes |
|---|---|---|
| D1 parsers | Vox 221610d | Official unboxed device prompt, login, profile list, get-self; LIVE-CAPTURE tags |
| D2 provider runtime | Vox 3c3c4f9 | Pinned binary, per-user generation dirs, run mode, production ProcessHost; unsandboxed path has no parent-death guardian |
| D3 account lifecycle | Vox a8983b0 | Auth session fence (schema v6), connect/check/revoke, Console device-code panel |
| D3b / D3c recovery | Vox e1e728f, ffba5a8 | `voxloom personal recover`; process evidence (schema v7) for crash-without-reboot; reads a private Runtime field for the pgid |
| D4 action driver | Vox ab8344e | Driver releases + arms in one transaction; `--yes` only after a consumed approval; writes never `failed` after contact |
| D5 private results | Runtime 4880f8a6, f44b506e, 65d69c7c | Same-run model sees completed results; carried fail-closed in a WeakMap side table applied only by the provider gateway |
| D6 task view + e2e | Vox 4314161 | Owner-only operation summaries; fake-DWS end-to-end through the real executor link, leak scan with no exclusions |
| D7 live check | Vox f334946 | `deploy/personal-providers/DWS-LIVE-CHECK.md`, sanitiser, LIVE-CAPTURE map |
| Review fixes | Vox f400463 (+ Runtime 65d69c7c) | Revoke vs in-flight ops (blocking), write misclassification, boot-id recovery, binary ancestors, setsid note |

## Next: user live capture

Runbook for the single-user trial (install, preflight, connect, read-then-write, what to send back): `docs/trial/SINGLE-USER-TRIAL.md`.

Follow `deploy/personal-providers/DWS-LIVE-CHECK.md` on an intranet machine, send the sanitised bundle and the pass/fail
table; `LIVE-CAPTURE-MAP.md` maps each capture to the parser change it triggers. Until then every DWS output shape is
source-derived and unobserved.

## Open

- a1 / acode; Linux sandbox backend; multi-user concurrent personal accounts (shared executor account).
- Task and operation results are memory-only; after a park/resume the model no longer sees earlier private results.
- Verified-fd exec of the DWS binary (path exec remains; ancestors are checked).

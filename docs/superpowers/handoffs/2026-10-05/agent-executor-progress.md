# Agent executor OS-account boundary — progress ledger

Plan: `../../plans/2026-10-05-agent-executor-os-account-boundary.md`. Sonnet 5.5 implemented; Opus 5.5 reviewed each
slice and ran an independent whole-plan review.

| Slice | Vox commit | Notes |
|---|---|---|
| E1 link protocol | bc0f033 | Framing, HMAC challenge, streams with credit backpressure, abort/deadline, heartbeat |
| E2 link server | 7a641ad | Dir/socket permission checks, one session, runRef mapping (admissionRef never on the link), lazy bind by Runtime ids |
| E3 executor process | 6485a1b | `voxloom agent-executor`; PortProxy; local inspection/policy; LLM relay; executor-owned workspaces |
| E4 routing | 94f1ae9 | Personal tasks only via executor; gate = live session + verified boundary; model.config + token/url over link |
| E5 installers | 6965a00 | Linux systemd + macOS LaunchDaemon; root-owned code copy and updater |
| E6 verification | 6929115 | `verify-boundary` probes + report-backed readiness |
| E7 capability lift | 5ca446b | Verified executor personal runs get read+write in their own workspace |
| Review fixes | (this push) | Installer TOCTOU, macOS secret dir, forged report, unit/uid identity, deadline clamp, token rotation |

## Live verification (user-run)

Not run in this workspace (container without systemd). On the production Linux host and on macOS, run per
`deploy/agent-executor/README.md`: installer `--dry-run`, installer, re-login/restart the user manager, start the
console, `scripts/verify-agent-boundary.sh --admin-root <root>`, then one personal task end to end. Until a passing
report exists, personal accounts stay not ready and personal tasks are unavailable.

## Accepted limitation

One shared `voxloom-agent` account without per-run sandbox: concurrent runs are not isolated from each other
(workspaces, executor memory, link secret). Multi-user personal accounts stay not-ready until a sandbox or
per-tenant accounts land.

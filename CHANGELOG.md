# Changelog

Family-channel notes for the `voxloom` executable. The shipped version is
`package.json` (stamped into the compiled binary as `VOXLOOM_VERSION`).
`bun run install:local` copies the latest section into `manifest.json`
when `--notes` is omitted.

## Unreleased

- DingTalk group robots are announcement delivery targets. Register them with `voxloom robot add`, bind them to Agents, and send operator announcements to them. Webhook credentials stay in the 0600 credential store.
- Agents with a bound robot can push to it when a member asks, through the `robot_push` tool. The requester confirms with `确认推送 CODE` unless their own message named the robot or asked for a push. Sends are rate-limited per robot, and DingTalk bans and rejections are handled. Requires `@aerie/agent-core` 0.1.7.
- Host Skill management and robot pushes are granted only to runs a person triggered. Dream, observer, team and routine runs no longer receive them.
- Registry schema 43.
- Robot push hardening:
  - A robot name or alias that could match more than one robot is refused. Names must be unique across robots, and an exact robot id always wins.
  - A push-verb request goes out without confirmation only when the Agent has a single robot.
  - Button titles and URLs, the confirmation preview and the requester's nickname get the same public-content cleaning as the body. A button URL that carries a credential or a local path is refused.
  - Unusual image and link syntax is stripped.
  - Non-object webhook answers and unexpected send errors are treated as outcome_unknown and never resent.
  - A confirmation prompt that failed to send is retried with backoff.
  - The scheduler rereads the clock before it claims a send.
  - Lost-lease dead letters notify the requester.
  - Plan→Build successors keep the requester's push grant. This requires `@aerie/agent-core` with `origin_client_request_id`.

- Console V2 replaces the old web console. Every management page moved to the new client: Agents and their configuration, connections, conversation installations, push robots and bindings, scheduled routines, run records, telemetry, announcements, personal knowledge, coding workspaces, skills, settings, accounts and platform provisioning. The client is bundled into the executable at build time — no CDN, no runtime framework, same-origin only, and the served document carries a `default-src 'self'` policy.
- Console login survives a restart on that browser profile. A personal account stays signed in until logout; an operator restores the saved token only by choosing to. A saved login is bound to the account, epoch and credential fingerprint that created it, so a rotated credential or another account's session cannot be replayed, and logout purges it.
- Telemetry shows retained facts with per-Run drill-down: model usage, tool calls, delivery evidence and coverage, with explicit gap reasons (`sequence_gap`, `not_found`, `source_history_lost`, `pruned_before_<time>`) instead of silent absence. Facts are metadata only — prompts, completions and attachments are never stored. Retention keeps 30 days and at least the newest 64 rows of every stream, and records each pruned range as a gap.
- Personal knowledge bases are self-service: create a KB, upload documents or a ZIP in chunks, review what the parser produced, build a candidate, then activate and associate it with an Agent as separate explicit steps. Nothing is activated, associated or sent to a model implicitly, and a disabled source stops retrieval while its controlled history stays readable.
- Coding and conversation Runs now get a per-Run knowledge scope: a Run sees only the knowledge its own frozen Agent authorization allows, served through a loopback proxy with a per-Run bearer, and the returned Run scope is verified before the result is accepted. The legacy account-wide `knowloom` MCP credential is retired from both executor stores on the first scoped Run of a repository.
- Observability no longer blocks the product: a telemetry ledger that cannot be written leaves the message, run or completion proceeding and reports it as unattributed, and permanent diagnostics are rate-limited to one line per hour per code.
- Requires `@aerie/agent-core` 0.1.8 for `runtime.mcp-scope.v1` and the complete-prompt observation ledger.
- Not in this release: DWS directory sources and scheduled synchronization, KB export/restore with stable original links, and the retention contract for deleted sources versus revoked permissions. The extension centre remains a reserved surface; current Skill installation is unchanged.

## 0.1.3

- Name shared agents as `voxloom:username:agent` so public agents stay distinct.

## 0.1.2

- Ship a host-neutral chat plugin so PZone and Aerie can talk to VoxLoom agents.
- Stream isolated chat tokens as they arrive, and replay the same delta sequence after restart.

## 0.1.1

- Maintenance patch: align package, source fallback, and MCP client version metadata at `0.1.1`.
- Fix DingTalk image downloads, image-only failure replies, and image retention for queued coding tasks and retries. Aerie image execution requires a CLI build supporting `run --input-format json`.

## 0.1.0 - 2026-09-02

- First family-channel release: `bun run compile` then `bun run install:local`
- Publish and update from `/ppusw/share/flymj_share/flyclaw-family/voxloom/`
- Agents can bind multiple KnowLoom knowledge bases
- In-process coding is the default executor; Aerie remains an optional rollback
- Local workbench can run as `voxloom app` and reconnects reload conversation history
- Access tokens persist across restarts after the first successful sign-in

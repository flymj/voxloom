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

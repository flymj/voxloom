# Changelog

Family-channel notes for the `voxloom` executable. The shipped version is
`package.json` (stamped into the compiled binary as `VOXLOOM_VERSION`).
`bun run install:local` copies the latest section into `manifest.json`
when `--notes` is omitted.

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

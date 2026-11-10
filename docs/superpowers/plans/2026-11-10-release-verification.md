# Optional native-shard release verification implementation plan

> **For agentic workers:** Use superpowers:subagent-driven-development for the bounded implementation and independent review.

**Goal:** Complete the existing release checks with optional native Bun file sharding.

**Architecture:** A small verification entry point runs the full test stage, then the existing four build checks in order. Default execution remains sequential; opt-in shards use isolated child processes and private logs.

**Tech Stack:** TypeScript, Bun 1.3.14 subprocesses and native `bun test --shard`.

**Spec:** `docs/superpowers/specs/2026-11-10-release-verification-design.md`

## Constraints and review focus

Preserve all tests, exact shard coverage, failure propagation, pinned executable, private logs, stage order and default behavior. Verify invalid configuration and child failures stop later stages. Do not modify the active release checkout while it is running checks.

## Task

- [x] Add focused failing tests for default/staged execution, native shard indices, invalid input and child failure gating.
- [x] Implement `scripts/verify.ts` and update the package verify entry point and its contract assertion.
- [x] Run focused tests, typecheck and independent static review. Fourteen cases passed on macOS and Linux, including real native-shard file coverage.
- [ ] Submit both histories, freeze the candidate, and execute complete sharded `bun run verify` through the deployment script.

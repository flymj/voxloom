# VoxLoom Aerie coding-agent automated verification receipt

**Date:** 2026-08-29

**Local automated gate:** PASS

**Real DingTalk/Aerie provider task gate:** NOT RUN

This receipt covers the local architecture, migration, privacy, recovery,
unified Aerie CLI, compiled VoxLoom binary, and source-free smoke gates. It
does not claim that a real provider/model or DingTalk tenant accepted a coding
task; that remains a separate deployment acceptance step.

## Frozen source identities

- VoxLoom implementation candidate:
  `7dbba8d3d4eff6220b15496d0fc4f7dd13dfb506`
- Aerie unified CLI candidate:
  `9dc5d63a9c09e4b5e130bf681a86ef26e658cf9f`
- Flyclaw Runtime dependency:
  `57fa3886586a28446ba5f19d4901fd92a0acc0fe`
- Bun: `1.3.14`
- Aerie CLI: `0.1.8`
- Aerie Runtime contract: `flyclaw.coding.v3`

Verification ran in clean isolated worktrees at the exact source revisions
above. VoxLoom was compiled against the matching Runtime source identity.

## VoxLoom complete gate

```text
bun test
333 passed, 0 failed, 2314 expectations, 35 files

bun run typecheck
passed

bun run compile
passed; compiled executable produced

bun run smoke:compiled
passed

git diff --check
passed

git status --short
clean
```

The compiled smoke ran from a source-free directory and proved:

- compiled provenance was clean and matched both frozen source revisions;
- the in-process main Runtime completed the deep vertical loop;
- durable process-restart preparation and resume both passed;
- Registry schema `19` and workspace schema `7` diagnostics were current;
- no Python or Runtime sidecar descendant was observed;
- no persistent descendant process remained;
- the administration console loaded and authenticated; and
- Agent `codingExecutionMode` changed from foreground to background through a
  revision-checked compiled API flow.

## Aerie unified CLI gate

```text
bun run test
372 passed, 0 failed

bun run typecheck
passed

bun run build:unified
passed

dist/aerie version --json
cli=0.1.8, runtime_contract=flyclaw.coding.v3

bun test --timeout 300000 \
  scripts/cli-packaging.test.mjs \
  scripts/cli-unified-install.test.mjs
21 passed, 0 failed
```

The unified install test built the public CLI, installed it atomically into an
isolated binary directory, confirmed it was a real executable rather than a
symlink, and executed its machine-readable version and configuration commands.
The latter is required to emit valid JSON and release the embedded Runtime
worker within five seconds. Packaging tests
also covered signed manifests, digest verification, tamper rejection,
rollback, and isolation of Runtime data from uninstall.

## Behavior and recovery evidence

Automated tests cover:

- ordinary knowledge questions remaining in the main Agent lane;
- read-only and write-required repository requests entering the CodingTask
  lane without giving the main Agent a repository path;
- background acknowledgement with understood intention and initial breakdown;
- foreground presentation using the same durable task lifecycle;
- stable main-Agent session identity across installation revisions;
- idempotent acceptance, attention, and terminal context retention;
- immediate and crash-reconciled cancellation both recording terminal main-Agent
  memory in the same recovery pass;
- per-effect and per-schedule completion recovery preserving already-created
  immutable message content;
- explicit operator repair of historical public summaries without promoting
  private raw results, rewriting already-created completion effects, or
  exposing stored repository paths;
- a follow-up such as “这是为什么 fail 啊？” receiving the latest sanitized
  coding outcome in main-Agent context;
- task-local Aerie session creation before submission;
- caller-owned request IDs, durable `run.accepted`, resume, cancellation, and
  process restart recovery;
- merge receipts surviving a crash between successful merge and worktree
  removal, including registry reload and idempotent branch-deletion replay;
- `waiting` and `partial` remaining resumable attention states;
- per-task executor kind/identity routing so default-executor changes do not
  move in-flight work between Runtime and Aerie;
- protocol-v2 acceptance ordering and independent group/direct delivery;
- foreground stream failure degrading to durable proactive delivery without a
  duplicate completion;
- absolute-path suppression across admission, streaming chunks, foreground
  completion, background group/direct messages, and main-Agent memory; and
- bounded doctor probes for Aerie version, executable identity, model catalog,
  data identity, resumable-task count, and path-firewall canary.

## Remaining external acceptance

The following require the target host's private Aerie provider/model and real
DingTalk tenant and are not represented as local PASS:

- one ordinary knowledge answer;
- one read-only repository task;
- one controlled-write task;
- restart after durable Aerie acceptance;
- waiting/partial followed by explicit resume;
- cancellation of an active Aerie run;
- an adversarial absolute-path output canary; and
- visible DingTalk background acceptance plus attention/completion delivery.

The deployment runbook requires these checks after safe rollout. A failed or
unrun external gate cannot be replaced by this automated receipt.

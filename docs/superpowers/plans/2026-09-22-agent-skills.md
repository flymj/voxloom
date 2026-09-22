# Agent-owned Skills Implementation Plan

> **For agentic workers:** Use subagent-driven-development for bounded independent
> changes, then review consumer/provider behavior together.

**Goal:** Install and select skills per Agent and enforce that selection in real
Runtime runs without global skill-root mutation.

**Architecture:** VoxLoom owns packages and revisioned selection. Runtime admits
an explicit skill scope and retains immutable resources across execution and
recovery. Existing account data directories determine ownership.

**Tech Stack:** TypeScript, Bun, SQLite, existing Runtime skill resource store.

## Global constraints

- Work in the paired isolated VoxLoom and flyclaw-runtime checkouts.
- Preserve unrelated source work and both independent remote histories.
- New Runtime behavior belongs only in `agent-core`, not Python legacy code.
- Empty selected scope never discovers ambient or project skills.
- Do not claim self-installation or periodic knowledge publication is delivered
  by the first slice. Keep both as explicit next deliveries in the design.

## Task 1: Runtime explicit frozen skill scope

**Files:** Runtime `agent-core/src/rpc-server/run-lifecycle.ts`,
`run-submission.ts`, `session-manager/models.ts`,
`session-manager/reserve-run-submission.ts`, `steering/execution.ts`,
`agent-run/governed-assembly.ts`, plus a focused skill-scope module and tests.

- [x] Write failing tests for two catalogs with identical skill names, an empty
  catalog with an ambient skill, and resource loading after package replacement.
- [x] Add a versioned submission scope and frozen persisted scope identity.
- [x] At admission validate selected resources and freeze them with
  `SteeringResources`; preserve the scope in request identity.
- [x] Use the retained catalog for legacy, auto and none execution, descendants,
  replay, and resumed runs. Cover admission and execution separately.
- [x] Run focused tests and Runtime typecheck, and review contract changes.

## Task 2: VoxLoom Agent selection and package service

**Files:** `src/domain.ts`, `src/storage/registry.ts`,
`src/skills/agent-skill-store.ts`, `src/chat/worker-pool.ts`, and focused tests.

- [x] Write failing tests for revisioned selected names, legacy empty selection,
  tenant directory resolution, same-name isolation, and replacement failure.
- [x] Add `skills: Array<{name: string; digest: string}>` to revisioned Agent
  configuration with default `[]`; use immutable package copies so pinned
  Agent revisions and queued jobs retain their selected content.
- [x] Implement a package service rooted at the supplied active data directory:
  list, install, remove, validate selection, and construct explicit run scope.
- [x] Validate canonical names, manifests, bounded package content, and links;
  stage before atomic replacement, and preserve old packages on failure.
- [x] Keep enabled-package removal explicit and preserve pinned Run resources.
- [x] Update account/Chat configuration projection without enabling Chat tools.
- [x] Run focused store/schema tests and resolve fixture compatibility.

## Task 3: Operator entrypoints and Run integration

**Files:** `src/cli.ts`, `src/skills/cli-skill.ts`,
`src/admin/admin-service.ts`, `src/admin/console-server.ts`,
`src/admin/console-assets.ts`, `src/dispatch/dispatcher.ts`,
`src/automation/scheduler.ts`, `src/runtime/runtime-host.ts`,
`src/runtime/coding-task-runtime.ts`, coding task snapshot/adapters and tests.

- [x] Exercise `skill install/list/remove --agent ID` and Agent selected-skill
  mutations through the actual CLI before implementing their entrypoints.
- [x] Route scoped operations to the package service, leaving existing unscoped
  operations compatible. Reject `--agent` with an arbitrary destination root.
- [x] Expose installed/selected skill management in the existing Agent surface.
- [x] Pass Agent-owned scope to normal conversation and Routine Run submission;
  preserve selected skills in coding task snapshots and external adapter checks.
- [x] Verify two real Runtime Runs search/load only their own selected package;
  mock providers may control outputs but not bypass Runtime skill admission.

## Task 4: Review and delivery evidence

- [x] Independently review cross-Agent isolation, disabled/missing package
  behavior, recovery, tenant ownership, and unsupported executor reporting.
- [x] Run `bun test`, `bun run typecheck`, compile and compiled smoke in VoxLoom;
  run Runtime TypeScript tests/typecheck appropriate to the public contract.
- [x] Update operator docs with exact supported commands, effect on future Runs,
  and the remaining self-installation/knowledge-refresh/multi-repository work.
- [x] Keep any landing submission consistent on both unrelated remotes. No
  deployment or live scheduled task is created as part of this change.

Verification completed; see `docs/verification/2026-09-22-agent-skills-receipt.md`. No landing submission was requested or performed.

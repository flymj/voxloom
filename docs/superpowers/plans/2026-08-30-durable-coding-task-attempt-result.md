# Durable Coding Task Attempts and Results Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace VoxLoom's mutable, `partial`-driven CodingTask lifecycle with durable logical tasks, immutable attempts/results, explicit references, frozen per-attempt authority, recoverable execution generations, and delivery identities.

**Architecture:** Keep the main Agent as conversation and lineage owner, persist the six-layer model in each installation workspace, and use repairable outbox intents to bridge into the global registry scheduler. Aerie receives one frozen task specification plus append-only waiting inputs; executor observations are reduced into terminal attempt state and independent result quality before Channel delivery.

**Tech Stack:** TypeScript 5.8, Bun 1.3, `bun:sqlite`, existing VoxLoom workspace/registry stores, Aerie JSONL executor protocol, Bun test runner.

**Spec:** `docs/superpowers/specs/2026-08-30-durable-coding-task-attempt-result-design.md`

## Global Constraints

- Persisted logical-task and attempt lifecycle contains no `partial` state.
- `completed`, `failed`, and `cancelled` attempts are immutable.
- A useful incomplete answer is `completed` with result quality `with_gaps`; an unusable answer is `failed`.
- Ordinary follow-ups create a new logical task and may reference immutable results; only explicit continue/retry creates a new attempt of an existing task.
- Every new attempt creates and validates a new frozen permission snapshot; references carry no authority.
- Infrastructure recovery may replace an execution run but cannot change attempt, TaskSpec, input chain, workspace identity, or authority digest.
- A waiting reply is append-only input anchored to one active prompt; it does not mutate TaskSpec.
- Workspace and global-registry writes are connected by durable, idempotent outbox reconciliation rather than a claimed cross-database transaction.
- Aerie receives bounded TaskSpec/reference projections, not the raw conversation.
- Public content and references contain no absolute repository/worktree paths, credentials, ACLs, tokens, or tool grants.
- Existing CodingTask data, events, runs, result text, delivery receipts, and feedback remain auditable throughout migration.

---

### Task 1: Orthogonal domain model and executor-result reducer

**Files:**
- Create: `src/coding/task-attempt-model.ts`
- Create: `src/coding/task-result-reducer.ts`
- Create: `tests/coding-task-attempt-model.test.ts`

**Interfaces:**
- Produces: `LogicalCodingTask`, `CodingTaskAttempt`, `CodingExecutionRun`, `CodingTaskResult`, `CodingTaskReference`, `CodingPermissionSnapshot`, `CodingTaskSpec`, `CodingAttemptInput`, `CodingTaskDelivery`, and status unions from the approved spec.
- Produces: `reduceCodingExecutorObservation(observation): CodingAttemptReduction`.
- Produces: `initialAttemptId(taskId)`, `attemptId(taskId, number)`, `resultId(attemptId)`, `permissionSnapshotId(attemptId)`, and `taskSpecId(attemptId)` deterministic migration helpers.
- Consumes: `AgentLimits` and `CodingExecutionMode` from `src/domain.ts`.

- [ ] **Step 1: Write failing reducer and invariant tests**

Add literal table cases proving:

```ts
expect(reduceCodingExecutorObservation({
  executorStatus: "partial",
  resultText: "找到主流程，但缺一个源码引用",
  errorText: "required goal obligations remain unsatisfied",
  missingEvidence: ["obl-source"],
})).toEqual({
  status: "completed",
  result: { quality: "with_gaps", gaps: ["缺少证据：obl-source"] },
});
```

Also prove completed/usable becomes `complete`, partial/empty becomes `failed`, waiting becomes `waiting_user`, and `assertCodingTaskResult` rejects `with_gaps` with empty gaps or a mismatched digest.

- [ ] **Step 2: Run the focused test and observe RED**

Run: `bun test tests/coding-task-attempt-model.test.ts`

Expected: FAIL because the model/reducer modules do not exist.

- [ ] **Step 3: Implement the model and minimal pure reducer**

Keep executor protocol `partial` only in the reducer input. Do not export it in `CodingAttemptStatus`. Hash results with `canonicalDigest` and require all IDs/text arrays to be bounded and non-empty where the spec requires them.

- [ ] **Step 4: Run focused tests and typecheck**

Run: `bun test tests/coding-task-attempt-model.test.ts && bun run typecheck`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/coding/task-attempt-model.ts src/coding/task-result-reducer.ts tests/coding-task-attempt-model.test.ts
git commit -m "feat(coding): define task attempt and result model"
```

### Task 2: Workspace schema v9, deterministic backfill, and immutable store API

**Files:**
- Create: `src/workspaces/coding-task-v2-schema.ts`
- Modify: `src/workspaces/workspace-store.ts`
- Create: `tests/coding-task-v2-store.test.ts`
- Modify: `tests/workspace-store.test.ts`

**Interfaces:**
- Consumes: all records and deterministic ID helpers from Task 1.
- Produces: workspace schema version 9 and the approved v2 tables.
- Produces: `WorkspaceStore.admitCodingTaskAttempt(input)`, `getLogicalCodingTask`, `getCodingTaskAttempt`, `listCodingTaskAttempts`, `appendCodingAttemptInput`, `recordCodingExecutionRun`, `publishCodingAttemptResult`, `createCodingTaskDelivery`, `listPendingCodingScheduleIntents`, and `markCodingScheduleIntentMaterialized`.
- Produces: temporary `getLegacyCodingTaskProjection(taskId)` for admin/UI compatibility.

- [ ] **Step 1: Write failing fresh-schema and v8-migration tests**

Create a real temporary SQLite workspace. Assert a fresh database contains all tables from the spec, then build a v8 fixture containing completed, waiting, usable-partial, empty-partial, failed, and cancelled rows. Reopen it and assert literal mappings:

```ts
expect(migratedUsablePartial.status).toBe("completed");
expect(store.getCodingTaskResult(migratedUsablePartial.resultId!)?.quality)
  .toBe("with_gaps");
expect(migratedEmptyPartial.status).toBe("failed");
```

Prove deterministic replay creates no duplicate attempts/results/deliveries and preserves legacy provider receipts and run/event evidence.

- [ ] **Step 2: Run migration tests and observe RED**

Run: `bun test tests/coding-task-v2-store.test.ts tests/workspace-store.test.ts`

Expected: FAIL because schema version 9 and v2 APIs do not exist.

- [ ] **Step 3: Add focused schema/migration module**

`ensureCodingTaskV2Schema(database, installationId, now)` creates:

```text
coding_tasks_v2
coding_task_attempts
coding_permission_snapshots
coding_task_specs
coding_task_references
coding_attempt_inputs
coding_execution_runs
coding_task_results
coding_task_deliveries
coding_waiting_prompts
coding_attempt_schedule_outbox
coding_delivery_schedule_outbox
```

Backfill IDs with Task 1 helpers. Preserve legacy tables. Classify usable legacy output with trimmed non-empty public/result text; classify waiting as `waiting_user` only when its legacy state has a durable resume target and explicit waiting detail, otherwise `failed`. Store ambiguous reconstruction as a migration gap, never invented authority.

- [ ] **Step 4: Implement transaction-scoped WorkspaceStore APIs**

Admission writes task, attempt, authority, spec, references, initial input, schedule intent, and acceptance delivery in one immediate workspace transaction. Result publication transitions the attempt, writes at most one immutable result, writes completion deliveries and schedule intents, and rejects replay with different digests.

- [ ] **Step 5: Run migration/store tests and typecheck**

Run: `bun test tests/coding-task-v2-store.test.ts tests/workspace-store.test.ts && bun run typecheck`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/workspaces/coding-task-v2-schema.ts src/workspaces/workspace-store.ts tests/coding-task-v2-store.test.ts tests/workspace-store.test.ts
git commit -m "feat(coding): persist immutable task attempts"
```

### Task 3: Attempt and delivery scheduling with durable outbox reconciliation

**Files:**
- Modify: `src/storage/registry.ts`
- Create: `src/coding/task-outbox-reconciler.ts`
- Modify: `src/coding/task-scheduler.ts`
- Modify: `tests/registry.test.ts`
- Create: `tests/coding-task-outbox.test.ts`

**Interfaces:**
- Consumes: workspace outbox APIs from Task 2.
- Produces: registry schema version 20 with `coding_attempt_schedule` keyed by `attempt_id` and `coding_delivery_schedule` keyed by `delivery_id`.
- Produces: `Registry.ensureCodingAttemptSchedule`, `claimCodingAttempt`, `heartbeatCodingAttempt`, `retryCodingAttemptSchedule`, `completeCodingAttemptSchedule`, `requestCodingAttemptCancellation`, and equivalent delivery schedule operations.
- Produces: `CodingTaskOutboxReconciler.reconcileInstallation(installation, now): number`.

- [ ] **Step 1: Write failing registry and cross-database recovery tests**

Assert schedule rows contain only attempt/installation timing and lease metadata—no request, result, authority, or paths. Commit workspace admission without a registry row, run reconciliation twice, and assert exactly one queued schedule. Repeat for completion delivery.

- [ ] **Step 2: Run focused tests and observe RED**

Run: `bun test tests/registry.test.ts tests/coding-task-outbox.test.ts`

Expected: FAIL because attempt schedules and reconciler are absent.

- [ ] **Step 3: Add registry migration and attempt-keyed scheduling**

Keep legacy schedule tables readable during compatibility, but all new claims use attempt IDs. Enforce statuses:

```ts
type CodingAttemptScheduleStatus =
  | "queued" | "running" | "retry" | "cancel_requested"
  | "waiting_user" | "completed" | "failed" | "cancelled";
```

No scheduler state includes result quality or `partial`.

- [ ] **Step 4: Implement idempotent outbox reconciliation**

Materialize each pending workspace intent into registry with `INSERT ... ON CONFLICT DO NOTHING`; mark it materialized only after the registry read proves matching installation/attempt or delivery identity. Startup replay must repair either crash boundary.

- [ ] **Step 5: Run tests and typecheck**

Run: `bun test tests/registry.test.ts tests/coding-task-outbox.test.ts && bun run typecheck`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/storage/registry.ts src/coding/task-outbox-reconciler.ts src/coding/task-scheduler.ts tests/registry.test.ts tests/coding-task-outbox.test.ts
git commit -m "feat(coding): schedule attempts through durable outbox"
```

### Task 4: Atomic admission, TaskSpec construction, and main-Agent references

**Files:**
- Modify: `src/coding/task-service.ts`
- Modify: `src/dispatch/task-admission-service.ts`
- Modify: `src/dispatch/intake-router.ts`
- Modify: `src/dispatch/dispatcher.ts`
- Modify: `src/coding/task-context.ts`
- Modify: `tests/task-admission.test.ts`
- Modify: `tests/dispatcher.test.ts`
- Modify: `tests/message-retention.test.ts`

**Interfaces:**
- Consumes: Task 2 atomic admission and Task 3 outbox reconciler.
- Produces: `CodingTaskService.admit` returning `{ task, attempt, schedule, disposition }`.
- Produces: deterministic `resolveCodingLineage` supporting explicit task/result IDs and provider reply anchors; similarity can return suggestions only.
- Produces: a bounded `CodingTaskSpec` with public-safe result references and a newly validated permission snapshot.

- [ ] **Step 1: Write failing admission/reference tests**

Prove one inbound request atomically creates one task, first attempt, new permission snapshot, frozen TaskSpec, initial input, acceptance delivery, and schedule intent. Prove an explicit prior result reference adds facts/evidence/artifacts/gaps but no authority fields or absolute paths. Prove same repository/file/topic without an explicit anchor creates a different task with no continuation.

- [ ] **Step 2: Run focused tests and observe RED**

Run: `bun test tests/task-admission.test.ts tests/dispatcher.test.ts tests/message-retention.test.ts`

Expected: new assertions FAIL against legacy mutable-task admission.

- [ ] **Step 3: Build immutable admission inputs**

Construct permission and spec digests from canonical JSON. Map `requiresWrite=false` to `read_only`/no worktree and `true` to `controlled_write`/isolated worktree. Resolve the private repository root only after the registered workspace revision/root digest is validated; never put it in TaskSpec or retained conversation.

- [ ] **Step 4: Switch dispatcher and context retention**

Retain original inbound and acceptance under stable conversation scope. Retain a completed result projection as a new assistant context keyed by `resultId`, including status/quality/gaps and public artifacts—not raw Aerie transcript. Do not use installation revision in the session identity.

- [ ] **Step 5: Run tests and typecheck**

Run: `bun test tests/task-admission.test.ts tests/dispatcher.test.ts tests/message-retention.test.ts && bun run typecheck`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/coding/task-service.ts src/dispatch/task-admission-service.ts src/dispatch/intake-router.ts src/dispatch/dispatcher.ts src/coding/task-context.ts tests/task-admission.test.ts tests/dispatcher.test.ts tests/message-retention.test.ts
git commit -m "feat(coding): admit immutable attempts and references"
```

### Task 5: Attempt execution, run generations, and authority fail-closed behavior

**Files:**
- Modify: `src/runtime/coding-task-runtime.ts`
- Modify: `src/runtime/runtime-host.ts`
- Modify: `src/aerie/aerie-coding-runtime.ts`
- Modify: `src/coding/task-runner.ts`
- Modify: `src/coding/task-execution-coordinator.ts`
- Modify: `tests/runtime-host.test.ts`
- Modify: `tests/aerie-coding-runtime.test.ts`
- Modify: `tests/coding-task.test.ts`

**Interfaces:**
- Consumes: attempt, TaskSpec, permission, input chain, attempt schedule, and reducer from Tasks 1–4.
- Produces: execution records with stable `attemptId`, monotonic `generation`, `replacesRunId`, `authorityDigest`, and `effectiveInputDigest`.
- Produces: terminal attempt/result publication through Task 2 store API.

- [ ] **Step 1: Write failing authority/recovery/result tests**

Prove the embedded Runtime adapter requests `read` only for a read-only attempt and honors existing session/run/resend inputs. Prove Aerie and Runtime reject any authority digest mismatch before launch. Prove lease recovery replaces only the run generation. Prove usable executor `partial` reduces to completed/with-gaps and never persists `partial`.

- [ ] **Step 2: Run focused tests and observe RED**

Run: `bun test tests/runtime-host.test.ts tests/aerie-coding-runtime.test.ts tests/coding-task.test.ts`

Expected: authority and lifecycle assertions FAIL; specifically the legacy Runtime adapter still defaults to `["read", "write"]` and ignores resume identity.

- [ ] **Step 3: Fix executor contracts before coordinator cutover**

Pass access mode, TaskSpec digest, authority digest, and effective input digest through `CodingRuntimeTaskInput`. RuntimeHost chooses requested capabilities from `requiresWrite`, forwards existing session/run/activation-resend semantics, and rejects foreign returned identities. Aerie continues using request-approval read sessions and full-access isolated write sessions.

- [ ] **Step 4: Switch coordinator to attempt/run/result identities**

Claim by attempt ID, transition only non-terminal attempts, record every physical run generation, reduce executor output once, publish immutable result/deliveries, and complete the attempt schedule independently. On lease loss suppress further writes/output. On infrastructure retry keep the attempt running and create/reconnect a run; never clear old receipts.

- [ ] **Step 5: Run focused tests and typecheck**

Run: `bun test tests/runtime-host.test.ts tests/aerie-coding-runtime.test.ts tests/coding-task.test.ts && bun run typecheck`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/runtime/coding-task-runtime.ts src/runtime/runtime-host.ts src/aerie/aerie-coding-runtime.ts src/coding/task-runner.ts src/coding/task-execution-coordinator.ts tests/runtime-host.test.ts tests/aerie-coding-runtime.test.ts tests/coding-task.test.ts
git commit -m "feat(coding): execute immutable attempt generations"
```

### Task 6: Explicit continue/retry, waiting anchors, cancellation, and expiry

**Files:**
- Modify: `src/coding/task-service.ts`
- Create: `src/coding/task-lineage.ts`
- Modify: `src/admin/admin-service.ts`
- Modify: `src/admin/console-server.ts`
- Modify: `src/cli.ts`
- Modify: `tests/coding-task.test.ts`
- Modify: `tests/admin-service.test.ts`
- Modify: `tests/console-server.test.ts`
- Modify: `tests/cli.test.ts`

**Interfaces:**
- Produces: `requestRetry`/`requestContinue` returning a new attempt with `continuesAttemptId`, fresh permission snapshot/spec, and reference to the predecessor result when present.
- Produces: `answerWaitingPrompt` that validates signed anchor, expected revision, active prompt, seven-day configurable expiry, and unchanged/unexpired authority before appending `CodingAttemptInput`.
- Produces: cancellation addressed to attempt ID; ended attempts remain unchanged.

- [ ] **Step 1: Write failing immutable-retry and waiting tests**

Prove retrying a failed/completed attempt leaves it unchanged, creates attempt number `N + 1`, reauthorizes, and queues the new attempt. Prove activation resend with identical spec/authority remains the same attempt and adds a run generation. Prove only a prompt anchor resumes waiting; unanchored text does not. Prove expired/invalid authority cancels and requires a new attempt.

- [ ] **Step 2: Run focused tests and observe RED**

Run: `bun test tests/coding-task.test.ts tests/admin-service.test.ts tests/console-server.test.ts tests/cli.test.ts`

Expected: immutable retry assertions FAIL because legacy `requestRetry` mutates/requeues one row.

- [ ] **Step 3: Implement lineage and waiting transitions**

Use signed opaque anchors carrying attempt ID, prompt ID, and expected revision. Append waiting inputs exactly once by source inbox/content digest. Reconcile a resumed/retried schedule through outbox; do not directly clear previous delivery effects.

- [ ] **Step 4: Switch admin/CLI/API identity and safe projections**

Task detail shows logical task plus immutable attempt timeline, run generations, result quality/gaps, artifacts, and delivery state without private text or roots. Retry actions require task/attempt/revision and return the new attempt ID.

- [ ] **Step 5: Run tests and typecheck**

Run: `bun test tests/coding-task.test.ts tests/admin-service.test.ts tests/console-server.test.ts tests/cli.test.ts && bun run typecheck`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/coding/task-service.ts src/coding/task-lineage.ts src/admin/admin-service.ts src/admin/console-server.ts src/cli.ts tests/coding-task.test.ts tests/admin-service.test.ts tests/console-server.test.ts tests/cli.test.ts
git commit -m "feat(coding): make retry and waiting lineage explicit"
```

### Task 7: Result-based delivery, closure artifacts, feedback, and memory projection

**Files:**
- Modify: `src/coding/notification-service.ts`
- Modify: `src/coding/task-context.ts`
- Modify: `src/app.ts`
- Modify: `src/workspaces/workspace-store.ts`
- Modify: `src/storage/registry.ts`
- Modify: `tests/coding-task.test.ts`
- Modify: `tests/app-feedback.test.ts`
- Modify: `tests/message-retention.test.ts`

**Interfaces:**
- Consumes: immutable result and delivery rows.
- Produces: group/direct completion rendering from result summary, quality, gaps, evidence, and artifacts.
- Produces: feedback linkage `{ attemptId, resultId | null, deliveryId }`; only positive feedback with a result digest becomes a candidate hint.

- [ ] **Step 1: Write failing delivery/feedback/memory tests**

Prove a completed/with-gaps result delivers once while its attempt remains completed through provider retries/dead-letter. Prove read-only closure renders comments/evidence; controlled-write closure renders commit/PR and verification. Prove failure-card feedback records attempt/delivery with null result and does not create a hint. Prove completed-result feedback links the immutable result digest.

- [ ] **Step 2: Run focused tests and observe RED**

Run: `bun test tests/coding-task.test.ts tests/app-feedback.test.ts tests/message-retention.test.ts`

Expected: new identity and failure-feedback assertions FAIL against task-keyed effects.

- [ ] **Step 3: Render and deliver by delivery ID**

Claim registry delivery schedules by `deliveryId`, load the workspace delivery/result, validate content digest, send idempotently, persist provider receipt, and update only delivery state. Create sanitized source fallback as a new delivery after permanent direct failure.

- [ ] **Step 4: Link feedback and main-Agent memory**

Normalize provider feedback to delivery, attempt, and optional result. Retain one result context turn keyed by `resultId`; references use that structured result rather than copying old task text.

- [ ] **Step 5: Run tests and typecheck**

Run: `bun test tests/coding-task.test.ts tests/app-feedback.test.ts tests/message-retention.test.ts && bun run typecheck`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/coding/notification-service.ts src/coding/task-context.ts src/app.ts src/workspaces/workspace-store.ts src/storage/registry.ts tests/coding-task.test.ts tests/app-feedback.test.ts tests/message-retention.test.ts
git commit -m "feat(coding): close delivery and feedback on results"
```

### Task 8: Remove persisted `partial`, compatibility projection, diagnostics, and rollout documentation

**Files:**
- Modify: `src/coding/task-model.ts`
- Modify: `src/coding/task-scheduler.ts`
- Modify: `src/dispatch/dispatcher.ts`
- Modify: `src/doctor.ts`
- Modify: `src/domain.ts`
- Modify: `src/admin/admin-service.ts`
- Modify: `src/admin/console-server.ts`
- Modify: `tests/dispatcher.test.ts`
- Modify: `tests/doctor.test.ts`
- Modify: `tests/domain.test.ts`
- Modify: `docs/operators/aerie-coding-agent.md`
- Create: `docs/verification/2026-08-30-durable-coding-task-attempts-automated-receipt.md`

**Interfaces:**
- Keeps: Aerie/Runtime protocol parsers may still recognize executor observation `partial` for backward compatibility.
- Removes: `partial` from persisted CodingTask/attempt/schedule/UI status types and all “resumable partial” decisions.
- Produces: doctor aggregate checks for stranded attempts, authority mismatches, missing results, pending outbox intents, and dead-letter deliveries without exposing content.

- [ ] **Step 1: Write failing no-partial and diagnostic tests**

Prove every fresh/migrated persisted status CHECK excludes `partial`; an executor partial with content appears as completed/with-gaps in dispatcher/admin/doctor projections. Prove doctor reports counts/opaque IDs only for broken invariants.

- [ ] **Step 2: Run focused tests and observe RED**

Run: `bun test tests/dispatcher.test.ts tests/doctor.test.ts tests/domain.test.ts`

Expected: legacy persistence/UI assertions reveal remaining `partial` branches.

- [ ] **Step 3: Remove legacy lifecycle branches and finish compatibility projection**

Delete mutable retry/reset paths and task-keyed schedule calls. Keep executor protocol mapping at the adapter/reducer boundary only. Update foreground rendering: waiting is attention, with-gaps is completed degraded output, and failed without result is safe failure.

- [ ] **Step 4: Update operator and verification documents**

Document task/attempt/run/result/delivery inspection, explicit retry/continue, waiting expiry, outbox repair, migration behavior, path privacy, and the exact automated commands/results.

- [ ] **Step 5: Run focused tests and a source scan**

Run:

```bash
bun test tests/dispatcher.test.ts tests/doctor.test.ts tests/domain.test.ts
rg -n 'status.*partial|partial.*status|resumable.*partial' src/coding src/dispatch src/admin src/storage src/workspaces
```

Expected: tests PASS; source scan matches only explicitly documented executor-observation translation, not persisted status unions or SQL checks.

- [ ] **Step 6: Commit**

```bash
git add src/coding/task-model.ts src/coding/task-scheduler.ts src/dispatch/dispatcher.ts src/doctor.ts src/domain.ts src/admin/admin-service.ts src/admin/console-server.ts tests/dispatcher.test.ts tests/doctor.test.ts tests/domain.test.ts docs/operators/aerie-coding-agent.md docs/verification/2026-08-30-durable-coding-task-attempts-automated-receipt.md
git commit -m "refactor(coding): retire partial task lifecycle"
```

### Task 9: Full verification, migration audit, and branch handoff

**Files:**
- Modify: `docs/verification/2026-08-30-durable-coding-task-attempts-automated-receipt.md`

**Interfaces:**
- Consumes: all previous tasks.
- Produces: fresh evidence for the complete branch and records the known external provenance-smoke condition separately from functional failures.

- [ ] **Step 1: Run the complete functional gate**

Run: `bun test && bun run typecheck && bun run compile`

Expected: all tests pass, typecheck exits 0, compile exits 0.

- [ ] **Step 2: Run compiled smoke and classify any failure**

Run: `bun run smoke:compiled`

Expected: PASS when VoxLoom and the linked Runtime source repositories are clean. If it fails only because the externally linked Runtime repository already contains unrelated dirty files, record the exact gate and do not modify those files.

- [ ] **Step 3: Audit requirements and migrations**

Run focused migration replay, read-only authority, retry lineage, waiting expiry, delivery retry, feedback, path-firewall, and doctor tests once more. Compare the implementation line-by-line with the spec's 17 invariants and 12 acceptance criteria.

- [ ] **Step 4: Update receipt with fresh evidence**

Record command exit codes, test counts, migration fixtures, compiled provenance status, and commit range. Do not claim the external provenance gate passed unless the command exits 0.

- [ ] **Step 5: Commit the final receipt**

```bash
git add docs/verification/2026-08-30-durable-coding-task-attempts-automated-receipt.md
git commit -m "docs: record durable coding task verification"
```

- [ ] **Step 6: Use the finishing branch workflow**

Re-run the full test suite, detect worktree/branch state, and present the user with merge, push/PR, or keep-branch choices. Do not merge, push, or remove the worktree without that choice.

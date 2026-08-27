# Coding Task Admission and Execution Modes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add structured coding-task acknowledgement, Agent-level foreground/background execution, and ordered group/direct completion delivery without changing the authority boundary for write work.

**Architecture:** Keep `IntakeRouter` as the authority router and use a bounded, non-authoritative `TaskAdmissionService` to prepare a `CodingTaskBrief`. Both execution modes persist the same `CodingTask` and use the same runner; background work is scheduler-owned, while foreground work is claimed by the Dispatcher and streams only Runtime public-output events. Protocol-v1 task notifications continue to drain unchanged while new protocol-v2 effects provide ordered acceptance, group completion, and direct completion delivery.

**Tech Stack:** TypeScript 5.8, Bun, Zod, SQLite through `bun:sqlite`, embedded `@aerie/agent-core`, DingTalk and Feishu Channel adapters.

**Spec:** `docs/superpowers/specs/2026-08-27-coding-task-admission-and-execution-mode-design.md`

## Global Constraints

- Execute this plan only in an isolated, clean worktree created with `superpowers:using-git-worktrees`.
- The current checkout contains unrelated, uncommitted dynamic-knowledge changes in `src/dispatch/dispatcher.ts`, `src/runtime/runtime-host.ts`, `src/workspaces/workspace-store.ts`, and their tests. Do not execute this plan on top of those files directly.
- This plan assumes the selected clean base already contains the dynamic-knowledge work and therefore starts at Registry schema 16 and Workspace schema 4. Before Task 1, verify both values. If the stable base is still Workspace schema 3, stop and rebase/regenerate the migration numbers; never silently skip a schema version.
- Every task below must leave a releasable state. New tasks must always retain a terminal notification path.
- `selectedCapability === "coding" && requiresWrite === true` remains the only admission path. A task brief cannot grant capabilities or select a repository.
- `maxConcurrentTasks` applies to background and foreground work. If a foreground claim cannot acquire capacity, the task visibly degrades to queued background execution; it never exceeds the limit.
- Existing Agent rows default to `codingExecutionMode = "background"`. Existing tasks remain message protocol 1 and are never re-announced.
- Keep Channel credentials and provider routing out of Runtime.
- Keep `resultText`, `errorText`, and `integrationState` as the terminal-result source. Do not add a second structured terminal-result contract.
- Do not cut over to the future unified Job/Run/Checkpoint scheduler.
- Do not push, merge, or claim a live provider gate without explicit authorization and real provider evidence.

## Release-Safe Sequence

1. Persist the future fields and tables without changing routing.
2. Add TaskBrief and the structured background acknowledgement while retaining the existing v1 terminal notification.
3. Activate protocol-v2 acceptance plus group/direct terminal delivery for background tasks.
4. Add foreground claim, streaming, capacity fallback, and proactive recovery after dual delivery already exists.
5. Expose the Agent property through CLI and console.
6. Run full automated and live acceptance gates.

## File Responsibility Map

| File | Responsibility in this feature |
| --- | --- |
| `src/domain.ts` | Agent execution-mode schema and public type. |
| `src/dispatch/task-admission-service.ts` | Strict TaskBrief validation, timeout fallback, clarification, and user-facing acknowledgement rendering. |
| `src/dispatch/intake-router.ts` | Existing-task idempotence, write-authority routing, and admission result. |
| `src/dispatch/dispatcher.ts` | Background lane release and foreground stream ownership. |
| `src/dispatch/stream-delivery.ts` | Foreground task terminal rendering without exposing private Runtime events. |
| `src/runtime/runtime-host.ts` | Bounded read-only brief preparation and public-output forwarding. |
| `src/runtime/coding-task-runtime.ts` | Optional public-output callback for coding execution. |
| `src/coding/task-model.ts` | Task brief, execution-mode, protocol, delivery, and message-effect types. |
| `src/coding/task-service.ts` | Idempotent admission, retry/cancel, schedule/effect reconciliation. |
| `src/coding/task-execution-coordinator.ts` | Shared task transition, heartbeat, cancellation, execution, terminal persistence, and notification materialization. |
| `src/coding/task-scheduler.ts` | General schedule claims and capacity deferral; delegates execution. |
| `src/coding/notification-service.ts` | Legacy v1 delivery plus protocol-v2 effect delivery and ordering. |
| `src/storage/registry.ts` | Agent revisions, task claims, inbox heartbeats, and minimal message-effect schedules. |
| `src/workspaces/workspace-store.ts` | Installation-owned task brief and message-effect persistence. |
| `src/channels/contracts.ts` | Effect-scoped originator addressing. |
| `src/channels/feishu/adapter.ts` | `open_id` only for group-originated direct completion. |
| `src/admin/*`, `src/cli.ts` | Operator configuration and task visibility. |
| `src/doctor.ts` | Schema, stranded schedule, ordering, and recovery diagnostics. |

---

### Task 1: Persist Agent Mode and Compatibility Fields Without Activating Behavior

**Files:**

- Modify: `src/domain.ts`
- Modify: `src/storage/registry.ts`
- Modify: `src/coding/task-model.ts`
- Modify: `src/workspaces/workspace-store.ts`
- Modify: `src/coding/task-service.ts`
- Test: `tests/domain.test.ts`
- Test: `tests/registry.test.ts`
- Test: `tests/workspace-store.test.ts`
- Test: `tests/coding-task.test.ts`

**Interfaces:**

- Produces: `CodingExecutionMode`, `CodingTaskBrief`, `CodingTaskMessageEffect`, task snapshot fields, Registry schema 17, Workspace schema 5.
- Preserves: new task admission still writes `messageProtocolVersion: 1`; `IntakeRouter` still emits the current acknowledgement; v1 notification remains the only terminal path.

- [ ] **Step 1: Verify the clean execution baseline**

Run:

```bash
git status --short
rg -n "const SCHEMA_VERSION|const WORKSPACE_SCHEMA_VERSION" src/storage/registry.ts src/workspaces/workspace-store.ts
```

Expected: clean status, Registry `16`, Workspace `4`. Stop if either expectation is false.

- [ ] **Step 2: Write failing domain tests for the execution mode**

Add tests proving omission defaults to background, foreground parses, and unknown values fail:

```ts
expect(agentCreateSchema.parse(base).codingExecutionMode).toBe("background");
expect(agentCreateSchema.parse({
  ...base,
  codingExecutionMode: "foreground",
}).codingExecutionMode).toBe("foreground");
expect(() => agentCreateSchema.parse({
  ...base,
  codingExecutionMode: "later",
})).toThrow();
```

- [ ] **Step 3: Run the domain test and confirm the red state**

Run:

```bash
bun test tests/domain.test.ts
```

Expected: FAIL because `codingExecutionMode` is not in the schema/output.

- [ ] **Step 4: Add the Agent schema and type**

Implement next to the capability schema:

```ts
export const codingExecutionModeSchema = z.enum(["background", "foreground"]);
export type CodingExecutionMode = z.infer<typeof codingExecutionModeSchema>;

// inside agentCreateSchema
codingExecutionMode: codingExecutionModeSchema.default("background"),
```

Keep `agentCreateSchema.strict()`.

- [ ] **Step 5: Write failing Registry migration and revision tests**

Cover all four paths:

```ts
// fresh database
expect(registry.schemaVersion()).toBe(17);

// migrated v16 row
expect(registry.getAgent(agentId)?.codingExecutionMode).toBe("background");

// whitelist mapping must not silently default a stored foreground row
db.query("UPDATE agents SET coding_execution_mode='foreground' WHERE agent_id=?")
  .run(agentId);
expect(registry.getAgent(agentId)?.codingExecutionMode).toBe("foreground");

// revision snapshot
expect(registry.getAgentRevision(agentId, 2)?.codingExecutionMode)
  .toBe("foreground");
```

- [ ] **Step 6: Run Registry tests and confirm the red state**

Run:

```bash
bun test tests/registry.test.ts
```

Expected: FAIL on missing schema version, columns, or mapping.

- [ ] **Step 7: Implement Registry schema 17 and explicit row mapping**

Add `coding_execution_mode TEXT NOT NULL DEFAULT 'background'` to fresh
`agents` and `agent_revisions` definitions and to the 16→17 migration. Update
create, update, revision-copy, and `agentFromRow` column lists.

Create the unused-until-Task-3 minimal schedule table now so later activation
does not require another migration:

```sql
CREATE TABLE IF NOT EXISTS coding_task_message_schedule(
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN(
    'acceptance','completion_group','completion_direct'
  )),
  installation_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN(
    'pending','processing','retry','completed','failed','blocked'
  )),
  attempt_count INTEGER NOT NULL,
  lease_owner TEXT,
  lease_until INTEGER,
  available_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(task_id,kind)
);
```

Add `schemaVersion(): number`. Do not make foreground writable yet; Registry
create/update must reject an explicit foreground value with
`codingExecutionMode "foreground" is not available in this build` until Task 4.

- [ ] **Step 8: Write failing Workspace migration and task round-trip tests**

Test fresh schema 5, migration from a schema-4 fixture, and a protocol-1 row
round-trip. Existing rows must read:

```ts
expect(task).toMatchObject({
  executionMode: "background",
  messageProtocolVersion: 1,
  completionDelivery: "proactive_required",
  taskBrief: {
    schemaVersion: "voxloom.coding-task-brief.v1",
    intention: "",
    steps: [],
    deliverables: [],
    source: "fallback",
  },
});
```

- [ ] **Step 9: Run Workspace tests and confirm the red state**

Run:

```bash
bun test tests/workspace-store.test.ts tests/coding-task.test.ts
```

Expected: FAIL because schema 5 and the new task fields do not exist.

- [ ] **Step 10: Implement Workspace schema 5 and task types**

Add immutable task columns:

```sql
execution_mode TEXT NOT NULL DEFAULT 'background',
task_brief_json TEXT NOT NULL DEFAULT '{}',
task_brief_digest TEXT NOT NULL DEFAULT '',
message_protocol_version INTEGER NOT NULL DEFAULT 1,
completion_delivery TEXT NOT NULL DEFAULT 'proactive_required'
```

Add the future effect table:

```sql
CREATE TABLE IF NOT EXISTS coding_task_message_effects(
  task_id TEXT NOT NULL REFERENCES coding_tasks(task_id),
  kind TEXT NOT NULL CHECK(kind IN(
    'acceptance','completion_group','completion_direct'
  )),
  state TEXT NOT NULL CHECK(state IN(
    'pending','delivering','retry','delivered','failed'
  )),
  attempt_count INTEGER NOT NULL,
  content TEXT NOT NULL,
  content_digest TEXT NOT NULL,
  provider_receipt TEXT NOT NULL DEFAULT '',
  last_error TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(task_id,kind)
);
```

Define:

```ts
export interface CodingTaskBrief {
  schemaVersion: "voxloom.coding-task-brief.v1";
  intention: string;
  steps: string[];
  deliverables: string[];
  source: "model" | "fallback";
}

export type CodingTaskMessageKind =
  | "acceptance"
  | "completion_group"
  | "completion_direct";
```

Update row parsing, INSERT lists, and task snapshot hashing. New tasks still
write protocol 1 and an empty compatibility brief in this task.

- [ ] **Step 11: Run Task 1 verification**

Run:

```bash
bun test tests/domain.test.ts tests/registry.test.ts tests/workspace-store.test.ts tests/coding-task.test.ts
bun run typecheck
git diff --check
```

Expected: all selected tests pass, typecheck exits 0, diff check is silent.

- [ ] **Step 12: Commit the compatibility foundation**

```bash
git add src/domain.ts src/storage/registry.ts src/coding/task-model.ts \
  src/workspaces/workspace-store.ts src/coding/task-service.ts \
  tests/domain.test.ts tests/registry.test.ts tests/workspace-store.test.ts \
  tests/coding-task.test.ts
git commit -m "feat: persist coding execution mode"
```

---

### Task 2: Add TaskBrief and a Release-Safe Background Acknowledgement

**Files:**

- Create: `src/dispatch/task-admission-service.ts`
- Modify: `src/runtime/runtime-host.ts`
- Modify: `src/dispatch/intake-router.ts`
- Modify: `src/dispatch/dispatcher.ts`
- Modify: `src/coding/task-service.ts`
- Modify: `src/coding/notification-service.ts`
- Modify: `src/storage/registry.ts`
- Test: `tests/task-admission.test.ts`
- Test: `tests/dispatcher.test.ts`
- Test: `tests/runtime-host.test.ts`
- Test: `tests/coding-task.test.ts`
- Test: `tests/helpers/dispatch-fixture.ts`

**Interfaces:**

- Consumes: Task 1 task fields and Agent mode; foreground remains write-disabled.
- Produces: strict `CodingTaskPreparationPort`, deterministic fallback, persisted brief, structured background acknowledgement.
- Preserves: every new task remains message protocol 1 and uses the existing v1 terminal notification.

- [ ] **Step 1: Write failing TaskAdmissionService tests**

Cover valid model output, clarification, timeout/error fallback, excessive
lengths, unknown keys, C0 stripping, and direct/group copy. The expected fallback is:

```ts
expect(result).toEqual({
  status: "ready",
  brief: {
    schemaVersion: "voxloom.coding-task-brief.v1",
    intention: "请修复登录错误并提交 PR",
    steps: [
      "检查当前代码状态",
      "实现请求的改动",
      "运行相关验证",
      "汇总交付结果",
    ],
    deliverables: ["Pull Request"],
    source: "fallback",
  },
});
```

Do not reject ordinary code strings such as `<button>` or Markdown; the
acknowledgement is delivered as text, not interpreted tool markup.

- [ ] **Step 2: Run admission tests and confirm the red state**

Run:

```bash
bun test tests/task-admission.test.ts
```

Expected: FAIL because the service does not exist.

- [ ] **Step 3: Implement strict preparation and rendering**

Create:

```ts
export type CodingTaskPreparation =
  | { status: "ready"; brief: CodingTaskBrief }
  | { status: "clarification_required"; question: string };

export interface CodingTaskPreparationPort {
  prepareCodingTask(input: {
    correlationId: string;
    sessionScopeId: string;
    workspaceId: string;
    instructionRevision: number;
    modelId: string;
    workspaceDisplayName: string;
    message: string;
  }): Promise<CodingTaskPreparation>;
}
```

Validate intention ≤500 Unicode characters, 2–5 steps ≤240 each,
0–5 deliverables ≤200 each, and one clarification question ≤500. Unknown keys
fall back. The renderer must emit the approved Chinese copy and omit an empty
deliverables section.

- [ ] **Step 4: Write failing RuntimeHost preparation tests**

Prove that preparation:

- requests read-only authority;
- omits `repositoryRoot` and Agent instructions;
- uses a unique session scope per inbox;
- parses one JSON object;
- returns within 2.5 seconds with a fallback-triggering timeout error; and
- best-effort cancels a submitted run without leaking an unhandled rejection.

- [ ] **Step 5: Run Runtime tests and confirm the red state**

Run:

```bash
bun test tests/runtime-host.test.ts -t "coding task preparation"
```

Expected: FAIL because `prepareCodingTask` is missing.

- [ ] **Step 6: Implement bounded Runtime preparation**

Use a fixed JSON-only instruction and a per-inbox session scope:

```ts
sessionScopeId: `coding-task-prepare:${inbox.inboxId}`,
correlationId: `prepare:${inbox.inboxId}`,
requestedCapabilities: ["read"],
intentMode: "fast",
```

Wrap the submitted `run()` inside RuntimeHost so its `runtimeRunId` is captured
through `onStarted`. Race against 2,500 ms, attach a terminal `.catch()` to the
losing run promise, and best-effort call `cancelCodingTask` when a run id is
known. Throw a typed timeout error; `TaskAdmissionService` owns fallback.

- [ ] **Step 7: Write failing routing and replay tests**

Test these exact cases:

```ts
// Existing task lookup precedes current Agent capability shortcuts.
// A follow-latest Agent changed to assistant-only must not start a second answer.
expect(route.kind).toBe("coding");
expect(runtime.intentCalls).toHaveLength(0);
expect(runtime.prepareCalls).toHaveLength(0);

// Read-only plan/review stays assistant.
expect(store.listCodingTasks()).toHaveLength(0);

// Clarification creates no task.
expect(route).toEqual({ kind: "clarification", message: "..." });
```

- [ ] **Step 8: Run Dispatcher tests and confirm the red state**

Run:

```bash
bun test tests/dispatcher.test.ts tests/task-admission.test.ts
```

Expected: FAIL on the old fixed acknowledgement and missing replay ordering.

- [ ] **Step 9: Implement idempotent intake and background acknowledgement**

`IntakeRouter.route` must load `coding-task:${inboxId}` before the
assistant-only/coding capability shortcut. Existing task wins and is returned
without preview, preparation, or a second effect.

For a new write-required task, prepare the brief, persist it, keep
`messageProtocolVersion: 1`, and return:

```ts
| { kind: "coding"; task: CodingTaskRecord }
| { kind: "clarification"; message: string }
```

Dispatcher uses the existing durable `outbound` path for the new text
acknowledgement, completes the inbox, and releases the lane. It does not await
task execution.

- [ ] **Step 10: Preserve terminal ordering while v1 is still active**

Add a Registry read that reports the source inbox outbound as
`missing | pending | terminal`. For new brief-bearing protocol-1 tasks,
`CodingNotificationScheduler` defers terminal v1 delivery until the source
acknowledgement outbound is `completed` or `dead`. Legacy tasks with an empty
brief keep current behavior.

Test a zero-duration executor: the terminal notification must not send before
the acknowledgement outbound becomes terminal.

- [ ] **Step 11: Run Task 2 verification**

Run:

```bash
bun test tests/task-admission.test.ts tests/runtime-host.test.ts \
  tests/dispatcher.test.ts tests/coding-task.test.ts
bun run typecheck
git diff --check
```

Expected: all selected tests pass. A background write task receives the new
acknowledgement and still receives the existing v1 terminal notification.

- [ ] **Step 12: Commit the release-safe acknowledgement**

```bash
git add src/dispatch/task-admission-service.ts src/runtime/runtime-host.ts \
  src/dispatch/intake-router.ts src/dispatch/dispatcher.ts \
  src/coding/task-service.ts src/coding/notification-service.ts \
  src/storage/registry.ts tests/task-admission.test.ts \
  tests/dispatcher.test.ts tests/runtime-host.test.ts \
  tests/coding-task.test.ts tests/helpers/dispatch-fixture.ts
git commit -m "feat: acknowledge coding tasks with a structured brief"
```

---

### Task 3: Activate Ordered Protocol-v2 Background Delivery

**Files:**

- Modify: `src/coding/task-service.ts`
- Modify: `src/coding/task-scheduler.ts`
- Modify: `src/coding/notification-service.ts`
- Modify: `src/workspaces/workspace-store.ts`
- Modify: `src/storage/registry.ts`
- Modify: `src/channels/contracts.ts`
- Modify: `src/channels/feishu/adapter.ts`
- Modify: `src/admin/admin-service.ts`
- Test: `tests/coding-task.test.ts`
- Test: `tests/feishu.test.ts`
- Test: `tests/dispatcher.test.ts`

**Interfaces:**

- Consumes: Task 2 brief and acknowledgement rendering.
- Produces: message protocol 2 for newly admitted background tasks, ordered acceptance, independent group/direct completion.
- Preserves: protocol-1 rows continue through `coding_task_notifications` unchanged.

- [ ] **Step 1: Write failing message-effect persistence tests**

Prove idempotent create/get/transition for `(taskId, kind)`, optimistic
revision checks, and content isolation. Add Registry schedule tests for
`pending`, `blocked`, claim, retry, completion, and release-after-acceptance.

- [ ] **Step 2: Run persistence tests and confirm the red state**

Run:

```bash
bun test tests/workspace-store.test.ts tests/registry.test.ts \
  -t "coding task message"
```

Expected: FAIL because CRUD and schedule methods are not implemented.

- [ ] **Step 3: Implement effect and schedule persistence**

Expose these minimum operations:

```ts
WorkspaceStore.createCodingTaskMessageEffect(...)
WorkspaceStore.getCodingTaskMessageEffect(taskId, kind)
WorkspaceStore.transitionCodingTaskMessageEffect(...)
WorkspaceStore.listCodingTaskMessageEffects(taskId)

Registry.ensureCodingTaskMessageSchedule(...)
Registry.claimCodingTaskMessage(...)
Registry.claimCodingTaskMessageFor(...)
Registry.releaseCodingTaskCompletionSchedules(taskId, now)
Registry.completeCodingTaskMessageSchedule(...)
Registry.retryCodingTaskMessageSchedule(...)
```

Registry rows contain ids and lease state only; content stays in the workspace.

- [ ] **Step 4: Write failing background admission and ordering tests**

Test group and direct sources:

```ts
expect(task.messageProtocolVersion).toBe(2);
expect(effects.map((e) => e.kind)).toEqual(["acceptance"]);

// Terminal before ack delivery.
expect(completionSchedules.every((s) => s.status === "blocked")).toBe(true);

// Ack terminal releases both completion schedules.
expect(released.map((s) => s.status)).toEqual(["pending", "pending"]);
```

Direct-originated tasks create only `completion_direct`.

- [ ] **Step 5: Run coding-task tests and confirm the red state**

Run:

```bash
bun test tests/coding-task.test.ts tests/dispatcher.test.ts
```

Expected: FAIL because new tasks still use outbound/v1 delivery.

- [ ] **Step 6: Activate protocol 2 for new background tasks**

In one workspace transaction, create the task and its `acceptance` effect.
Then idempotently create the task schedule and acceptance schedule in Registry.
Dispatcher completes the inbox first, then asks the singleton notification
scheduler to claim exactly `(taskId, "acceptance")`; it never calls generic
polling and never sends an unrelated row.

At terminal state branch on `messageProtocolVersion`:

```ts
if (task.messageProtocolVersion === 1) {
  ensureCodingTaskNotification(...);
} else {
  materializeCodingTaskCompletionEffects(...);
}
```

- [ ] **Step 7: Write failing dual-delivery and provider-addressing tests**

Prove:

- group summary and direct detail retry independently;
- one delivery failure does not change task status or rerun execution;
- group text sanitizes `@`, CR, and LF from display names;
- DingTalk keeps its existing conversation-kind behavior;
- Feishu default source sends remain `chat_id`;
- only group-originated `completion_direct` uses `open_id=senderId`.

- [ ] **Step 8: Run provider and notification tests and confirm the red state**

Run:

```bash
bun test tests/coding-task.test.ts tests/feishu.test.ts
```

Expected: FAIL on missing independent effects/addressing.

- [ ] **Step 9: Implement v2 notification delivery and rollup**

Add effect-scoped addressing:

```ts
interface MessageTarget {
  // existing fields
  addressing?: "conversation" | "originator";
}
```

The notification scheduler must retain the v1 path and drain v1/v2 fairly.
After every v2 transition, recompute task `notificationState` from completion
effects only; acceptance is not a terminal notification.

Render group summary from status plus the first bounded result/error line.
Render direct detail from bounded `resultText`, `errorText`, and
`integrationState`. Do not invent success when a requested PR URL is absent.

- [ ] **Step 10: Add protocol-v2 retry and cancel tests**

Retry must keep the original acceptance, delete old completion effects and
schedules, reset terminal result state, and create fresh completions after the
new attempt. Cancellation creates v2 completion effects and never creates a v1
notification row.

- [ ] **Step 11: Implement retry/cancel compatibility**

Branch by `messageProtocolVersion`. Never rewrite a protocol-1 row into v2 or
send a second acceptance on retry.

- [ ] **Step 12: Run Task 3 verification**

Run:

```bash
bun test tests/coding-task.test.ts tests/dispatcher.test.ts \
  tests/registry.test.ts tests/workspace-store.test.ts tests/feishu.test.ts
bun run typecheck
git diff --check
```

Expected: all selected tests pass. Every new background task has an ordered
acceptance and a complete terminal-delivery path.

- [ ] **Step 13: Commit protocol-v2 background delivery**

```bash
git add src/coding/task-service.ts src/coding/task-scheduler.ts \
  src/coding/notification-service.ts src/workspaces/workspace-store.ts \
  src/storage/registry.ts src/channels/contracts.ts \
  src/channels/feishu/adapter.ts src/admin/admin-service.ts \
  tests/coding-task.test.ts tests/feishu.test.ts tests/dispatcher.test.ts \
  tests/registry.test.ts tests/workspace-store.test.ts
git commit -m "feat: deliver ordered coding task notifications"
```

---

### Task 4: Add Foreground Claim, Streaming, Capacity Fallback, and Recovery

**Files:**

- Create: `src/coding/task-execution-coordinator.ts`
- Modify: `src/coding/task-scheduler.ts`
- Modify: `src/coding/task-service.ts`
- Modify: `src/coding/task-runner.ts`
- Modify: `src/runtime/coding-task-runtime.ts`
- Modify: `src/runtime/runtime-host.ts`
- Modify: `src/dispatch/intake-router.ts`
- Modify: `src/dispatch/dispatcher.ts`
- Modify: `src/dispatch/stream-delivery.ts`
- Modify: `src/storage/registry.ts`
- Modify: `src/workspaces/workspace-store.ts`
- Modify: `src/app.ts`
- Test: `tests/coding-task.test.ts`
- Test: `tests/dispatcher.test.ts`
- Test: `tests/runtime-host.test.ts`

**Interfaces:**

- Consumes: protocol-v2 proactive delivery from Task 3.
- Produces: one shared execution coordinator, explicit claim ownership, foreground streaming, lease-expiry recovery.
- Enables: Registry writes of `codingExecutionMode: "foreground"` only after the tests in this task pass.

- [ ] **Step 1: Write failing schedule-admission and capacity tests**

Define an admission result that cannot lose ownership information:

```ts
export type CodingTaskScheduleAdmission =
  | { disposition: "background_queued"; schedule: CodingTaskScheduleRecord }
  | { disposition: "foreground_owned"; schedule: CodingTaskScheduleRecord }
  | { disposition: "foreground_deferred"; schedule: CodingTaskScheduleRecord }
  | { disposition: "existing"; schedule: CodingTaskScheduleRecord };
```

Tests must prove:

- insert-and-claim is atomic;
- a live foreign lease is never stolen;
- replay returns `existing` with the real owner;
- foreground counts against `maxConcurrentTasks`;
- at capacity, the row stays queued/unleased and disposition is
  `foreground_deferred`; and
- the general scheduler sees Dispatcher-owned live leases when enforcing the
  same capacity limit.

- [ ] **Step 2: Run Registry/coding tests and confirm the red state**

Run:

```bash
bun test tests/registry.test.ts tests/coding-task.test.ts \
  -t "foreground claim|capacity"
```

Expected: FAIL because schedule admission does not return ownership/capacity.

- [ ] **Step 3: Implement atomic schedule admission**

Add:

```ts
Registry.admitCodingTaskSchedule({
  taskId,
  installationId,
  availableAt,
  claim: {
    owner,
    now,
    leaseMs,
    maxConcurrentTasks,
  },
}): CodingTaskScheduleAdmission
```

Use one exclusive Registry transaction to count live leases and insert/update
the schedule. If capacity is full, leave it queued and return
`foreground_deferred`; do not exceed the limit.

`CodingTaskService.admit` returns both `task` and `admission`. If the foreground
claim is deferred, update `completionDelivery` to `proactive_required`, create
a protocol-v2 acceptance effect explaining that the task was queued in the
background, and let the scheduler execute it normally. Reconciliation must
repair a crash between Registry disposition and this workspace update.

- [ ] **Step 4: Write failing replay/ownership routing tests**

Cover:

```ts
// Existing task lookup is before all current-Agent capability shortcuts.
// A replay after follow-latest changes to assistant-only still returns coding.

expect(route).toMatchObject({
  kind: "coding",
  ownership: "foreign_owned",
});

// Dispatcher must not call executeClaimed for foreign_owned/existing-terminal.
expect(executor.calls).toHaveLength(0);
```

- [ ] **Step 5: Implement explicit ownership in IntakeRoute**

Use:

```ts
type CodingOwnership =
  | "background_queued"
  | "foreground_owned"
  | "foreground_deferred"
  | "foreign_owned"
  | "terminal";

type IntakeRoute =
  | { kind: "assistant"; codingWorkspace: CodingWorkspaceDefinition | null }
  | {
      kind: "coding";
      task: CodingTaskRecord;
      schedule: CodingTaskScheduleRecord;
      ownership: CodingOwnership;
    }
  | { kind: "clarification"; message: string }
  | { kind: "refusal"; message: string };
```

Existing task lookup happens before current capability shortcuts. Dispatcher
may execute only `ownership === "foreground_owned"` with a live lease whose
`leaseOwner === workerId`.

- [ ] **Step 6: Write failing shared-coordinator tests**

Copy the current scheduler transition, heartbeat, cancellation, terminal, and
recovery expectations into coordinator-focused tests before extraction. Add an
ownership-loss case: once heartbeat fails, public output is suppressed and the
old owner writes neither terminal task state nor schedule completion.

- [ ] **Step 7: Extract the shared execution coordinator**

Create:

```ts
interface CodingTaskExecutionCoordinator {
  executeClaimed(input: {
    schedule: CodingTaskScheduleRecord;
    installation: ConversationInstallation;
    task: CodingTaskRecord;
    workerId: string;
    leaseMs: number;
    onPublicOutput?: (event: RuntimeOutputEvent) => Promise<void>;
  }): Promise<void>;
}
```

Move execution mechanics out of `CodingTaskScheduler`; keep general claim and
capacity selection in the scheduler. On reclaim of a foreground task with
`source_stream_pending`, transition to `proactive_required` before resuming the
stable Runtime submission and use Task 3 completion effects.

- [ ] **Step 8: Write failing Runtime public-output forwarding tests**

Add optional `onOutput` to `CodingRuntimeTaskInput`. Prove `runCodingTask`
forwards only the existing `RuntimeOutputEvent` projection. Private/tool events
must never reach the callback.

- [ ] **Step 9: Implement public-output forwarding**

Thread `onOutput` through `TaskRunner` to `RuntimeHost.runCodingTask`, then into
the existing `run()` options alongside `onStarted`. Background callers omit it.

- [ ] **Step 10: Write failing foreground Dispatcher tests**

Cover:

- preamble appears before first public delta;
- foreground owns and heartbeats both inbox and coding-task leases;
- a second same-conversation inbox waits without lease expiry;
- completed/failed/cancelled/conflict tasks finalize with bounded task copy;
- foreign owner or lost lease never creates a second stream;
- missing streaming capability degrades visibly to background/proactive;
- capacity deferral sends a visible background-queue acknowledgement;
- scheduler reclaim resumes one stable Runtime submission and delivers
  proactively; and
- successful foreground creates no group/direct duplicate.

- [ ] **Step 11: Implement scoped inbox heartbeat and foreground delivery**

Track exact claimed inbox ids in Dispatcher:

```ts
readonly #ownedInboxIds = new Set<string>();

for (const inboxId of this.#ownedInboxIds) {
  this.#registry.heartbeatInbox(inboxId, this.#workerId, now, this.#leaseMs);
}
```

Add/remove ids when work is enqueued/settled. Do not heartbeat every database
row that happens to contain the worker id.

For an owned foreground task, seed the existing source `MessageEffect` with the
brief, start `StreamDelivery`, call the coordinator, then re-read task and
schedule. Finalize only when terminal and still `source_stream_pending`.

Extend `StreamDelivery.finish` with a narrowly scoped option that permits a
non-empty, application-rendered failed/cancelled result for foreground coding;
assistant behavior remains unchanged.

- [ ] **Step 12: Enable foreground Agent writes**

Remove the temporary Registry rejection only after the complete Task 4 test
set is green. API callers may now store foreground, although CLI/console do not
expose it until Task 5.

- [ ] **Step 13: Run Task 4 verification**

Run:

```bash
bun test tests/registry.test.ts tests/coding-task.test.ts \
  tests/runtime-host.test.ts tests/dispatcher.test.ts
bun run typecheck
git diff --check
```

Expected: all selected tests pass. Foreground never exceeds capacity and never
executes without owning the live schedule lease.

- [ ] **Step 14: Commit foreground execution**

```bash
git add src/coding/task-execution-coordinator.ts \
  src/coding/task-scheduler.ts src/coding/task-service.ts \
  src/coding/task-runner.ts src/runtime/coding-task-runtime.ts \
  src/runtime/runtime-host.ts src/dispatch/intake-router.ts \
  src/dispatch/dispatcher.ts src/dispatch/stream-delivery.ts \
  src/storage/registry.ts src/workspaces/workspace-store.ts src/app.ts \
  tests/registry.test.ts tests/coding-task.test.ts \
  tests/runtime-host.test.ts tests/dispatcher.test.ts
git commit -m "feat: run coding tasks in the foreground"
```

---

### Task 5: Expose Agent Mode and Update Operator Documentation

**Files:**

- Modify: `src/cli.ts`
- Modify: `src/admin/console-assets.ts`
- Modify: `docs/operators/console.md`
- Modify: `docs/operators/dingtalk.md`
- Modify: `README.md`
- Modify: `skills/voxloom/SKILL.md`
- Modify: `skills/voxloom/references/cli.md`
- Test: `tests/cli.test.ts`
- Test: `tests/console-server.test.ts`

**Interfaces:**

- Consumes: fully functional foreground/background behavior from Task 4.
- Produces: operator-visible mode in CLI, Admin API JSON, and console.

- [ ] **Step 1: Write failing CLI contract tests**

Test create/update/list/show:

```ts
expect(created.agent.codingExecutionMode).toBe("foreground");
expect(updated.agent.codingExecutionMode).toBe("background");
expect(invalid.code).toBe(2);
```

Unknown values must be rejected before mutation.

- [ ] **Step 2: Run CLI tests and confirm the red state**

Run:

```bash
bun test tests/cli.test.ts -t "coding execution mode"
```

Expected: FAIL because the flag/help is missing.

- [ ] **Step 3: Implement the CLI option**

Add to help and Agent config options:

```text
--coding-execution-mode background|foreground
```

Omission uses the schema default on create and preserves the current value on
update.

- [ ] **Step 4: Write failing console tests**

Assert the Agent form contains a select with:

```text
后台执行（可继续聊天） = background
当前会话执行（等待完成） = foreground
```

Agent cards show the mode only for coding-capable Agents. Submitted bodies
include `codingExecutionMode`.

- [ ] **Step 5: Implement the console field and task visibility**

Add the select without changing unrelated console layout. Task detail shows
execution mode, completion-delivery disposition, and protocol-v2 effect states;
overview cards do not expose effect content.

- [ ] **Step 6: Update operator docs and VoxLoom Skill**

Document:

- knowledge/read-only work remains foreground regardless of the setting;
- background acknowledgement and completion destinations;
- foreground blocks only its conversation lane;
- capacity/missing-stream degradation to background;
- migration is forward-only; and
- live DingTalk acceptance remains a separate gate.

- [ ] **Step 7: Run Task 5 verification**

Run:

```bash
bun test tests/cli.test.ts tests/console-server.test.ts
bun run typecheck
git diff --check
```

Expected: tests pass, typecheck exits 0, diff check is silent.

- [ ] **Step 8: Commit operator surfaces**

```bash
git add src/cli.ts src/admin/console-assets.ts \
  docs/operators/console.md docs/operators/dingtalk.md README.md \
  skills/voxloom/SKILL.md skills/voxloom/references/cli.md \
  tests/cli.test.ts tests/console-server.test.ts
git commit -m "feat: configure coding task execution mode"
```

---

### Task 6: Recovery Diagnostics, Full Verification, and Live Gate

**Files:**

- Modify: `src/doctor.ts`
- Modify: `scripts/smoke-compiled.ts`
- Modify: `scripts/live-dingtalk-gate.ts`
- Create: `docs/verification/2026-08-28-coding-task-admission-automated-receipt.md`
- Create: `docs/verification/2026-08-28-coding-task-admission-live-receipt.md`
- Test: `tests/doctor.test.ts`
- Test: `tests/cli.test.ts`

**Interfaces:**

- Consumes: Tasks 1–5.
- Produces: automated recovery evidence and an honest live-provider status.

- [ ] **Step 1: Write failing doctor/recovery tests**

Add checks for:

- Registry 17 / Workspace 5;
- task schedule without workspace task;
- workspace task without schedule;
- message effect without schedule and schedule without effect;
- blocked completions whose acceptance is already terminal;
- foreground lease expiry switching to proactive delivery; and
- protocol-v1 notification recovery unchanged.

- [ ] **Step 2: Run doctor tests and confirm the red state**

Run:

```bash
bun test tests/doctor.test.ts tests/cli.test.ts -t "doctor"
```

Expected: FAIL on missing schema/effect/recovery diagnostics.

- [ ] **Step 3: Implement diagnostics and deep recovery simulation**

Diagnostics report counts and ids only; do not copy task content into the
global Registry or logs. A repair must be idempotent and must not rerun a
terminal task.

- [ ] **Step 4: Run the complete automated gate**

Run:

```bash
bun test
bun run typecheck
bun run compile
bun run smoke:compiled
git diff --check
```

Expected: every command exits 0. If an unrelated dirty sibling Runtime blocks
typecheck or compiled provenance, record the exact failure and do not claim the
repository-wide gate passed.

- [ ] **Step 5: Run the real DingTalk acceptance gate when credentials are available**

Record redacted evidence for:

1. knowledge question answers in the current conversation;
2. background task shows intention and steps;
3. another same-group message is answered while that task runs;
4. group receives a terminal summary;
5. originator receives direct detail with real commit/PR and verification; and
6. callback replay/reconnect creates no duplicate acknowledgement or result.

If not run against the provider, the receipt must say `NOT RUN`.

- [ ] **Step 6: Review scope and commit verification artifacts**

Run:

```bash
git status --short
git diff --stat
git log --oneline --decorate -8
```

Expected: only Task 6 implementation/evidence is uncommitted; earlier tasks are
separate commits.

```bash
git add src/doctor.ts scripts/smoke-compiled.ts scripts/live-dingtalk-gate.ts \
  docs/verification/2026-08-28-coding-task-admission-automated-receipt.md \
  docs/verification/2026-08-28-coding-task-admission-live-receipt.md
git commit -m "test: verify coding task admission and delivery"
```

Do not commit a generated receipt that falsely marks the live provider gate as
passed.

---

## Final Acceptance Checklist

- [ ] Stable implementation base was clean and contained Registry 16 / Workspace 4.
- [ ] Knowledge and read-only work never creates a CodingTask.
- [ ] Background acknowledgement is structured and releases the lane.
- [ ] Every release stage retains a terminal-notification path.
- [ ] Protocol-v1 tasks are not re-announced or rewritten.
- [ ] Group/direct protocol-v2 effects are independently recoverable and ordered after acceptance.
- [ ] Existing task lookup precedes current Agent capability shortcuts.
- [ ] Dispatcher executes only a live schedule lease it owns.
- [ ] Foreground work counts against `maxConcurrentTasks`; capacity fallback is visible.
- [ ] Foreground failure/restart degrades to proactive delivery without duplicate Runtime submission.
- [ ] CLI and console expose the mode only after foreground behavior is available.
- [ ] Automated verification is green or every external blocker is explicitly recorded.
- [ ] Live DingTalk status is truthful.

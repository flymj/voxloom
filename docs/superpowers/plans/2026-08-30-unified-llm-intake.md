# Unified LLM Intake Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace deterministic/keyword semantic routing plus a second task-preparation call with one durable LLM intake decision that either answers synchronously, admits a fully briefed Coding Task, or asks for clarification.

**Architecture:** A strict `voxloom.intake-decision.v1` contract is produced by one bounded, tool-free Runtime call. VoxLoom validates and sanitizes that response, persists it as an idempotent `intake` domain event before branching, and replays it after restart. The model chooses the work kind; deterministic host policy enforces Agent capabilities, coding execution mode, workspace availability, and write ceilings.

**Tech Stack:** TypeScript, Bun, Zod, SQLite domain events and projections, Aerie/FlyClaw Runtime in-process adapter, Bun test.

**Spec:** `docs/superpowers/specs/2026-08-30-unified-llm-intake-design.md`

## Global Constraints

- The exact schema version is `voxloom.intake-decision.v1`.
- Intake output is a strict union of `sync_answer`, `coding_task`, and `clarification_required`; unknown fields fail validation.
- One inbound inbox ID causes at most one intake-model submission and one terminal intake event.
- A `coding_task` response contains `voxloom.coding-task-brief.v1`; no second model call prepares the task.
- `codingExecutionMode` remains the effective foreground/background policy after model routing.
- Semantic route selection must not use repository-name or vocabulary marker matching.
- Deterministic code continues to narrow explicit no-write requests and never widens Agent or workspace authority.
- Timeout, malformed output, unsupported schema, invalid bounds, and low confidence fail closed to a visible retry response.
- Durable and telemetry output contains no credential, repository root, worktree root, or unsanitized absolute path.
- Existing Coding Task lifecycle, acknowledgement, Aerie result, delivery, feedback, projection, and rollback contracts remain unchanged after the branch point.

---

## File Structure

### New files

- `src/intake/intake-model.ts` — strict intake types, parser, effective handling, threshold, and failure classes.
- `src/intake/intake-events.ts` — event payloads, projection, schema, and idempotent command service.
- `src/intake/intake-service.ts` — bounded model call, timeout, sanitization, persistence, and replay.
- `src/intake/intake-telemetry.ts` — event-derived route diagnostics without prompt content.
- `tests/intake-model.test.ts` — contract boundary tests.
- `tests/intake-events.test.ts` — event migration, idempotency, rebuild, and replay tests.
- `tests/intake-service.test.ts` — one-call, timeout, malformed-response, and replay tests.

### Modified files

- `src/events/domain-event.ts`, `src/events/sqlite-event-store.ts` — add and migrate the `intake` aggregate.
- `src/workspaces/workspace-store.ts` — workspace schema 15 and intake projection accessors.
- `src/coding/coding-projection.ts`, `src/coding/delivery-command-service.ts`, `src/coding/coding-event-import.ts` — make coding and intake projectors coexist on one event stream.
- `src/runtime/runtime-host.ts` — implement the one-shot `resolveIntake` Runtime call.
- `src/dispatch/intake-router.ts`, `src/dispatch/dispatcher.ts` — switch the product route and remove semantic keyword overrides.
- `src/dispatch/task-admission-service.ts` — retain renderers and remove obsolete task-preparation orchestration.
- `tests/helpers/dispatch-fixture.ts`, `tests/dispatcher.test.ts`, `tests/runtime-host.test.ts`, `tests/task-admission.test.ts` — migrate test boundaries to one intake call.
- `src/doctor.ts`, `src/coding/coding-projection-verifier.ts`, `scripts/coding-projection-verify.ts`, `scripts/deploy-remote.sh` — expose and gate intake event/projection health.
- `tests/doctor.test.ts`, `tests/coding-event-projection.test.ts`, `tests/deploy-script.test.ts` — release-gate regressions.

---

### Task 1: Define and Validate the Unified Intake Contract

**Files:**
- Create: `src/intake/intake-model.ts`
- Create: `tests/intake-model.test.ts`

**Interfaces:**
- Produces: `UnifiedIntakeDecision`, `UnifiedIntakeInput`, `UnifiedIntakePort`, `parseUnifiedIntakeDecision`, `effectiveIntakeHandling`, and `INTAKE_CONFIDENCE_THRESHOLD`.
- Consumes: `CodingTaskBrief` and `CodingExecutionMode`.

- [ ] **Step 1: Write failing contract tests**

Use literal fixtures for all three valid branches. Add invalid fixtures for an unknown field, a missing Coding Task brief, confidence outside `[0,1]`, fewer than two steps, and a mismatched schema version:

```ts
test("parses one coding decision with its acknowledgement brief", () => {
  expect(parseUnifiedIntakeDecision({
    schemaVersion: "voxloom.intake-decision.v1",
    status: "ready",
    route: "coding_task",
    confidence: 0.96,
    requiresWrite: false,
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v1",
      intention: "Inspect the bound repository and explain the relationship.",
      steps: ["Locate the integration boundary", "Trace the execution path"],
      deliverables: ["Source-grounded explanation"],
      source: "model",
    },
    source: "model",
  })).toMatchObject({ route: "coding_task", requiresWrite: false });
});

test("rejects a coding route without a complete brief", () => {
  expect(() => parseUnifiedIntakeDecision({
    schemaVersion: "voxloom.intake-decision.v1",
    status: "ready",
    route: "coding_task",
    confidence: 0.96,
    requiresWrite: false,
    source: "model",
  })).toThrow();
});
```

Assert the policy table with hand-derived literals:

```ts
expect(effectiveIntakeHandling(syncDecision, "background")).toBe("sync_answer");
expect(effectiveIntakeHandling(codingDecision, "background")).toBe("async_coding");
expect(effectiveIntakeHandling(codingDecision, "foreground")).toBe("foreground_coding");
```

- [ ] **Step 2: Run the contract test and verify RED**

Run: `bun test tests/intake-model.test.ts`

Expected: FAIL because the new module does not exist.

- [ ] **Step 3: Implement the strict model**

Use a discriminated Zod union and `.strict()` on every object. Export these exact supporting types:

```ts
export type EffectiveIntakeHandling =
  | "sync_answer"
  | "async_coding"
  | "foreground_coding"
  | "clarification";

export type IntakeFailureClass =
  | "timeout"
  | "runtime_failed"
  | "invalid_contract"
  | "low_confidence";

export interface UnifiedIntakeInput {
  correlationId: string;
  sessionScopeId: string;
  workspaceId: string;
  instructionRevision: number;
  modelId: string;
  message: string;
  capabilityPacks: readonly ("assistant" | "coding")[];
  codingWorkspace: { available: boolean; displayName: string };
  conversationContext?: ReadonlyArray<{
    direction: "inbound" | "assistant";
    actorDisplayName: string;
    text: string;
  }>;
}

export interface UnifiedIntakePort {
  resolveIntake(input: UnifiedIntakeInput): Promise<UnifiedIntakeDecision>;
}
```

Reuse the existing Unicode bounds for `CodingTaskBrief`. Set `INTAKE_CONFIDENCE_THRESHOLD = 0.8`. Add no lexical classifier.

- [ ] **Step 4: Run the contract tests and verify GREEN**

Run: `bun test tests/intake-model.test.ts`

Expected: all tests pass.

- [ ] **Step 5: Commit the contract**

```bash
git add src/intake/intake-model.ts tests/intake-model.test.ts
git commit -m "feat: define unified LLM intake contract"
```

---

### Task 2: Persist Intake Decisions as Replayable Domain Events

**Files:**
- Create: `src/intake/intake-events.ts`
- Create: `tests/intake-events.test.ts`
- Modify: `src/events/domain-event.ts`
- Modify: `src/events/sqlite-event-store.ts`
- Modify: `src/workspaces/workspace-store.ts`
- Modify: `src/coding/coding-projection.ts`
- Modify: `src/coding/delivery-command-service.ts`
- Modify: `src/coding/coding-event-import.ts`
- Test: `tests/domain-event-store.test.ts`
- Test: `tests/workspace-store.test.ts`
- Test: `tests/coding-event-projection.test.ts`
- Test: `tests/coding-delivery-command-service.test.ts`

**Interfaces:**
- Consumes: Task 1 intake types.
- Produces: `IntakeDecisionRecord`, `intakeEventProjector`, `ensureIntakeProjectionSchema`, and `IntakeDecisionCommandService` methods `resolveRecorded`, `recordSuccess`, `recordFailure`, and `recordReplay`.

- [ ] **Step 1: Write a failing aggregate migration test**

Create a version-14 workspace fixture with the old four-value `domain_events` CHECK, one coding event, and one command. Reopen it and append an event with:

```ts
aggregateType: "intake",
aggregateId: "intake:inbox-1",
eventType: "IntakeDecisionRecorded",
```

Assert the old event retains its global position and digest, the new event is accepted, and workspace schema becomes 15.

- [ ] **Step 2: Run the migration test and verify RED**

Run: `bun test tests/workspace-store.test.ts --filter "intake aggregate"`

Expected: FAIL because TypeScript and SQLite reject `intake`.

- [ ] **Step 3: Implement the aggregate-type upgrade**

Add `"intake"` to `DomainAggregateType` and the new table CHECK. Export an idempotent upgrade helper that inspects the existing table SQL, renames the old table, creates the five-value table, copies explicit columns with original positions, drops the old table, and recreates indexes. Raise `WORKSPACE_SCHEMA_VERSION` from 14 to 15 and run the helper for older workspaces.

- [ ] **Step 4: Verify migration GREEN**

Run: `bun test tests/workspace-store.test.ts --filter "intake aggregate"`

Expected: PASS without changing the preexisting event or command.

- [ ] **Step 5: Write failing idempotency and rebuild tests**

```ts
const first = commands.recordSuccess(successInput);
const second = commands.recordSuccess(successInput);
expect(first.replayed).toBe(false);
expect(second.replayed).toBe(true);
expect(store.domainEvents().readAggregate("intake", "intake:inbox-1")).toHaveLength(1);

const before = store.projectionDigest(intakeEventProjector);
store.projectionRunner().rebuild(intakeEventProjector);
expect(store.projectionDigest(intakeEventProjector)).toBe(before);
```

Add a failure-event case and assert serialized event/projection data does not contain the original prompt.
Add a replay case whose command key is the inbox attempt number and prove the
same replay attempt is idempotent while a later attempt appends one additional
telemetry event without changing the terminal decision.

- [ ] **Step 6: Run the event tests and verify RED**

Run: `bun test tests/intake-events.test.ts`

Expected: FAIL because intake events and projection do not exist.

- [ ] **Step 7: Implement events, projection, and command service**

Use one terminal decision event plus zero or more bounded replay telemetry
events per inbox aggregate:

```ts
export const INTAKE_EVENT_TYPES = new Set([
  "IntakeDecisionRecorded",
  "IntakeDecisionFailed",
  "IntakeDecisionReplayed",
] as const);

interface IntakeDecisionRecordedV1 {
  inboxId: string;
  decision: UnifiedIntakeDecision;
  decisionDigest: string;
  effectiveHandling: EffectiveIntakeHandling;
  modelId: string;
  latencyMs: number;
  recordedAt: number;
}
```

Create `intake_decisions`, keyed by `inbox_id`, containing private `decision_json` and telemetry-safe columns. Use only inbox-derived identities:

```ts
export type IntakeDecisionRecord =
  | {
      state: "recorded";
      inboxId: string;
      decision: UnifiedIntakeDecision;
      decisionDigest: string;
      effectiveHandling: EffectiveIntakeHandling;
      modelId: string;
      latencyMs: number;
      replayCount: number;
      recordedAt: number;
    }
  | {
      state: "failed";
      inboxId: string;
      failureClass: IntakeFailureClass;
      modelId: string;
      latencyMs: number;
      replayCount: number;
      recordedAt: number;
    };
```

```ts
commandId: `intake-decision:${inboxId}`
aggregateType: "intake"
aggregateId: `intake:${inboxId}`
expectedSequence: 0
```

For replay attempt `N`, use command ID `intake-replay:${inboxId}:${N}` and the
current aggregate sequence. Its payload contains only `inboxId`, terminal
decision digest, inbox attempt number, and recorded time. Catch
`intakeEventProjector` up before lookup/append and apply new events inline.

- [ ] **Step 8: Make independent projectors coexist**

Make `codingEventProjector` ignore `intake` aggregates while continuing to reject unknown coding events. Make `intakeEventProjector` ignore non-intake events. Add missing `runner.catchUp(codingEventProjector)` calls before delivery/import inline appends. Test a sync intake event interleaved between coding delivery events.

- [ ] **Step 9: Run event and projection suites**

```bash
bun test tests/intake-events.test.ts tests/domain-event-store.test.ts tests/workspace-store.test.ts tests/coding-event-projection.test.ts tests/coding-delivery-command-service.test.ts
```

Expected: all selected tests pass with contiguous checkpoints.

- [ ] **Step 10: Commit durable intake events**

```bash
git add src/events src/intake/intake-events.ts src/workspaces/workspace-store.ts src/coding/coding-projection.ts src/coding/delivery-command-service.ts src/coding/coding-event-import.ts tests/intake-events.test.ts tests/domain-event-store.test.ts tests/workspace-store.test.ts tests/coding-event-projection.test.ts tests/coding-delivery-command-service.test.ts
git commit -m "feat: persist unified intake decisions as events"
```

---

### Task 3: Produce Route and Task Brief in One Runtime Call

**Files:**
- Create: `src/intake/intake-service.ts`
- Create: `tests/intake-service.test.ts`
- Modify: `src/runtime/runtime-host.ts`
- Modify: `tests/runtime-host.test.ts`

**Interfaces:**
- Consumes: Task 1 model and Task 2 command service.
- Produces: `DurableIntakeService.resolve(input, policy)` and `RuntimeHost.resolveIntake(input)`, where `policy` contains the effective `codingExecutionMode` and positive `inboxAttemptNumber`.

- [ ] **Step 1: Write a failing RuntimeHost one-call test**

Return one literal `coding_task` JSON result from the fixture gateway. Assert one new gateway request, read-only Runtime capabilities, no repository root, no repository tool schema, and exact parsed intention/steps.

- [ ] **Step 2: Run the RuntimeHost test and verify RED**

Run: `bun test tests/runtime-host.test.ts --filter "unified intake"`

Expected: FAIL because `resolveIntake` is missing.

- [ ] **Step 3: Implement the tool-free prompt and adapter**

Define `UNIFIED_INTAKE_INSTRUCTIONS` with only the three schema branches, semantic boundary, field bounds, and repository-dependent-truth rule. Forbid code inspection, tool calls, permission changes, and non-JSON output.

Send sanitized structured input:

```ts
message: JSON.stringify({
  request: input.message,
  recent_conversation: input.conversationContext ?? [],
  capabilities: input.capabilityPacks,
  coding_workspace: input.codingWorkspace,
})
```

Invoke existing `run` once with per-inbox `sessionScopeId`, `requestedCapabilities: ["read"]`, the one intake instruction, and `intentMode: "fast"`. Require a completed nonempty result and parse only through `parseUnifiedIntakeDecision`.

- [ ] **Step 4: Write failing durable-service tests**

Cover valid success, timeout, malformed result, low confidence, and same-inbox
replay. Assert a resolution with `inboxAttemptNumber: 2` returns the stored
decision, appends one `IntakeDecisionReplayed`, and does not increment the fake
port's call counter; repeating attempt 2 remains idempotent.

- [ ] **Step 5: Run service tests and verify RED**

Run: `bun test tests/intake-service.test.ts`

Expected: FAIL because `DurableIntakeService` is missing.

- [ ] **Step 6: Implement bounded orchestration**

Reuse the configured coding brief timeout and settlement margin. Load the
recorded result first. When it exists and `inboxAttemptNumber > 1`, record the
idempotent replay event before returning it. Otherwise race the port against the
timeout. Map outcomes exactly to `timeout`, `runtime_failed`,
`invalid_contract`, or `low_confidence`. Sanitize the complete decision with
`PublicPathPolicy` before digesting and recording it.

- [ ] **Step 7: Run RuntimeHost and service tests**

Run: `bun test tests/runtime-host.test.ts tests/intake-service.test.ts`

Expected: all selected tests pass.

- [ ] **Step 8: Commit the one-call adapter**

```bash
git add src/intake/intake-service.ts src/runtime/runtime-host.ts tests/intake-service.test.ts tests/runtime-host.test.ts
git commit -m "feat: resolve route and coding brief in one model call"
```

---

### Task 4: Cut Dispatcher Over and Remove Semantic Hardcodes

**Files:**
- Modify: `src/dispatch/intake-router.ts`
- Modify: `src/dispatch/dispatcher.ts`
- Modify: `src/dispatch/task-admission-service.ts`
- Modify: `tests/helpers/dispatch-fixture.ts`
- Modify: `tests/dispatcher.test.ts`
- Modify: `tests/task-admission.test.ts`

**Interfaces:**
- Consumes: `DurableIntakeService.resolve`, `IntakeDecisionRecord`, and `CodingTaskService.admitForIntake`.
- Produces: one branch point whose Coding Task branch already has a complete `CodingTaskBrief`.

- [ ] **Step 1: Rewrite the production-wording regression and verify RED**

Configure the fixture's unified decision for `我想理解一下voxloom和aerie的关系` as `coding_task`. Assert one intake call, zero foreground answer Runs, one background read-only task, and literal equality between model brief, stored brief, and acknowledgement. Remove `关系|relationship` from the temporary marker before running so the test cannot pass through the patch.

- [ ] **Step 2: Run the exact regression and verify RED**

Run: `bun test tests/dispatcher.test.ts --filter "repository relationship"`

Expected: FAIL until Dispatcher consumes unified intake.

- [ ] **Step 3: Wire unified intake**

Make `RuntimePort` extend `UnifiedIntakePort`. Resolve/replay a durable intake decision before routing. Branch exactly:

```ts
if (record.state === "failed") {
  return { kind: "clarification", message: INTAKE_RETRY_MESSAGE };
}
if (record.decision.status === "clarification_required") {
  return { kind: "clarification", message: record.decision.question };
}
if (record.decision.route === "sync_answer") {
  return assistant
    ? { kind: "assistant" }
    : { kind: "refusal", message: CODING_ONLY_CLARIFICATION };
}
```

For `coding_task`, use the returned brief directly, apply the explicit read-only veto, verify capability/workspace, and call `admitForIntake` once.

- [ ] **Step 4: Delete semantic route overrides and the second call**

Remove `REPOSITORY_INQUIRY_MARKERS`, `GENERIC_WORKSPACE_WORDS`, `normalizedReference`, `asksAboutBoundRepository`, and the `repositoryQuestion` branch. Keep only deterministic permission narrowing. Remove production `resolveIntent` and `prepareCodingTask` wiring. Retain acknowledgement renderers; remove obsolete preparation orchestration and its tests.

- [ ] **Step 5: Add route, failure, replay, and policy tests**

Cover:

- general knowledge -> one intake call, one foreground answer Run, no Coding Task;
- invalid/timeout record -> visible retry, no foreground Run, no task;
- inbox replay -> no second intake call and no duplicate task/ack;
- foreground Agent mode -> foreground Coding Task;
- coding-only plus `sync_answer` -> refusal;
- missing workspace plus `coding_task` -> workspace-unavailable response; and
- explicit `不要修改代码` plus model `requiresWrite: true` -> read-only snapshot.

- [ ] **Step 6: Run dispatch suites**

```bash
bun test tests/dispatcher.test.ts tests/task-admission.test.ts tests/message-retention.test.ts
```

Expected: all selected tests pass and no test fixture reports a task-preparation call.

- [ ] **Step 7: Commit the cutover**

```bash
git add src/dispatch src/runtime/runtime-host.ts tests/helpers/dispatch-fixture.ts tests/dispatcher.test.ts tests/task-admission.test.ts tests/message-retention.test.ts
git commit -m "feat: route intake through one LLM decision"
```

---

### Task 5: Rebuild Routing Telemetry and Gate Releases

**Files:**
- Create: `src/intake/intake-telemetry.ts`
- Modify: `src/doctor.ts`
- Modify: `tests/doctor.test.ts`
- Modify: `src/coding/coding-projection-verifier.ts`
- Modify: `scripts/coding-projection-verify.ts`
- Modify: `scripts/deploy-remote.sh`
- Modify: `tests/deploy-script.test.ts`

**Interfaces:**
- Consumes: intake events and `intakeEventProjector`.
- Produces: `IntakeRoutingDiagnostics` and a combined release `matches` value.

- [ ] **Step 1: Write failing telemetry tests**

Build a literal event stream with one sync decision, one async coding decision, one foreground coding decision, one clarification, one failure, and one replay. Assert counts, latency maximum, and absence of prompt/path text.

```ts
expect(rebuildIntakeTelemetry(events)).toEqual({
  schemaVersion: "voxloom.intake-routing-telemetry.v1",
  recordedCount: 5,
  syncAnswerCount: 1,
  asyncCodingCount: 1,
  foregroundCodingCount: 1,
  clarificationCount: 1,
  failedCount: 1,
  replayCount: 1,
  latencyMs: { count: 5, maximum: 900 },
});
```

- [ ] **Step 2: Run telemetry tests and verify RED**

Run: `bun test tests/intake-events.test.ts tests/doctor.test.ts`

Expected: FAIL because telemetry and doctor fields are absent.

- [ ] **Step 3: Implement telemetry-safe doctor diagnostics**

Add:

```ts
intakeRouting: {
  eventSchemaSupport: "ready" | "failed";
  unsupportedEventCount: number;
  projection: {
    latestPosition: number;
    checkpointPosition: number;
    lag: number;
    divergenceCount: number;
  };
  telemetry: IntakeRoutingTelemetry;
}
```

Treat known intake events as supported during global schema inspection. Unknown event names under a known aggregate still fail closed.

- [ ] **Step 4: Verify both projectors from one stream**

Replay the complete event stream into the shadow workspace, catch up both projectors, and make the existing script's top-level `matches` true only when both live/shadow digests and positions match. Preserve old JSON fields and add `intakeProjection` per report.

- [ ] **Step 5: Gate candidate and deployed binaries**

Extend both doctor checks in `deploy-remote.sh`:

```js
if (report.intakeRouting?.eventSchemaSupport !== "ready") {
  throw new Error("intake event schema gate failed");
}
if (
  report.intakeRouting?.projection?.lag !== 0 ||
  report.intakeRouting?.projection?.divergenceCount !== 0
) {
  throw new Error("intake projection gate failed");
}
```

Add a deploy-script rejection test for intake projection lag.

- [ ] **Step 6: Run telemetry and release suites**

```bash
bun test tests/intake-events.test.ts tests/doctor.test.ts tests/coding-event-projection.test.ts tests/deploy-script.test.ts
```

Expected: all selected tests pass.

- [ ] **Step 7: Commit telemetry and gates**

```bash
git add src/intake/intake-telemetry.ts src/doctor.ts src/coding/coding-projection-verifier.ts scripts/coding-projection-verify.ts scripts/deploy-remote.sh tests/doctor.test.ts tests/coding-event-projection.test.ts tests/deploy-script.test.ts tests/intake-events.test.ts
git commit -m "feat: gate event-sourced intake routing"
```

---

### Task 6: Full Verification, Push, Deployment, and Live Acceptance

**Files:**
- Verify: all changed files and `dist/voxloom`
- Deploy: `scripts/deploy-remote.sh`

**Interfaces:**
- Consumes: Tasks 1–5.
- Produces: clean `master`, deployed binary, healthy services, and one observable real-message acceptance result.

- [ ] **Step 1: Run focused mutation checks**

Prove the tests fail when: the production fixture is changed to `sync_answer`; decision lookup is removed before the model call; or the explicit read-only veto is removed. Restore intended code after each check.

- [ ] **Step 2: Run complete local verification**

```bash
VOXLOOM_RUNTIME_SOURCE_ROOT=/tmp/flyclaw-runtime-release-67824fd bun run verify
```

Expected: all Bun tests pass, typecheck succeeds, compile succeeds, and compiled smoke reports `status: "passed"` with clean provenance.

- [ ] **Step 3: Inspect repository state**

```bash
git status --short --branch
git log -8 --oneline --decorate
git diff origin/master...HEAD --check
```

Expected: only intended committed changes and no whitespace error.

- [ ] **Step 4: Push and deploy through the guarded script**

```bash
VOXLOOM_RUNTIME_SOURCE_ROOT=/tmp/flyclaw-runtime-release-67824fd bash scripts/deploy-remote.sh
```

Expected: push succeeds; candidate checks pass; data is backed up; both services restart active; registry identity is unchanged; coding and intake projections have zero lag/divergence.

- [ ] **Step 5: Verify the deployed release independently**

Require deployed revision equals local `HEAD`, clean VoxLoom/Runtime provenance, Aerie ready with path firewall passed, both event schemas ready, both projections current, two active services, and Console HTTP 200.

- [ ] **Step 6: Perform live user acceptance**

Ask the user to resend:

```text
我想理解一下voxloom和aerie的关系
```

Inspect the new inbox and require one `IntakeDecisionRecorded` with proposed `coding_task` and effective `async_coding`, one task and acceptance, no foreground main-Agent Run, acknowledgement content from the persisted model brief, and one later terminal reply to the original message. Do not replay the earlier synchronous message.

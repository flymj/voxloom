# Release-Quality Background Coding Protocol Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship an event-sourced background Coding Task protocol that sends one finalized acknowledgement and one finalized terminal result anchored to the original DingTalk or Feishu message, while settling Aerie results correctly and retaining a complete telemetry trail.

**Architecture:** An append-only workspace event store becomes the source of truth for new Coding Tasks. Inline projections keep command-path reads fast, registry schedules are rebuildable consumers, Aerie returns one versioned terminal result, and one delivery service owns all provider-visible effects. Stable command, attempt, delivery, and provider idempotency identities make retries and projection rebuilds safe.

**Tech Stack:** TypeScript 5.8, Bun 1.3, `bun:sqlite`, Zod 3, Aerie unified CLI JSONL, DingTalk OpenAPI/stream SDK, Feishu OpenAPI/CardKit, Bun test.

**Spec:** `docs/superpowers/specs/2026-08-30-release-quality-background-coding-protocol-design.md`

## Global Constraints

- The event stream is authoritative for every new-protocol task; mutable operational tables are rebuildable projections.
- Background acknowledgement is one finalized reply and never a streaming/progress card.
- One attempt has at most one visible acknowledgement and one visible terminal delivery per target.
- Both visible deliveries retain the original inbound provider message as their durable anchor.
- Lifecycle, result quality, lineage, authority, execution generation, and delivery stay separate.
- Aerie execution success is not Channel delivery success.
- A useful result with missing evidence is `completed` with quality `with_gaps`.
- Terminal attempts are immutable; explicit retry or continue creates a newly authorized attempt.
- New public content, events, telemetry labels, memory projections, and cards contain no absolute repository/worktree path or secret.
- New-protocol provider sends have one owner; legacy schedule tables cannot independently send them.
- No model operation uses the old 2.5-second hard deadline; configured deadlines include settlement margin.
- Every implementation step follows TDD and each task ends in a separately reviewable commit.

---

## File structure

The implementation introduces focused event modules rather than adding more
responsibility to `workspace-store.ts`:

- `src/events/domain-event.ts`: provider-neutral event envelope and append types.
- `src/events/sqlite-event-store.ts`: SQLite append, command idempotency, reads,
  and projection checkpoints.
- `src/events/projection-runner.ts`: deterministic catch-up and shadow rebuild.
- `src/coding/coding-events.ts`: versioned Coding Task domain event union.
- `src/coding/coding-projection.ts`: pure reducers and SQL projection writer.
- `src/coding/coding-command-service.ts`: event-first task/attempt commands.
- `src/aerie/coding-result-contract.ts`: VoxLoom parser for
  `aerie.coding-result.v1` plus contract digest.
- `src/coding/aerie-result-mapper.ts`: terminal observation to lifecycle/result
  decision without provider-delivery semantics.
- `src/coding/delivery-presentation.ts`: provider-neutral acknowledgement and
  terminal-result presentation.
- `src/coding/delivery-command-service.ts`: the only new-protocol delivery
  claimer/sender.
- `scripts/rebuild-coding-projections.ts`: shadow rebuild and digest comparison.
- `scripts/live-coding-protocol-gate.ts`: provider-neutral live release receipt.

Existing `WorkspaceStore`, task service, scheduler, adapters, admin, and app
wiring remain compatibility hosts during migration; new behavior is delegated
to the focused modules above.

### Task 1: Append-only event store and deterministic projector runtime

**Files:**
- Create: `src/events/domain-event.ts`
- Create: `src/events/sqlite-event-store.ts`
- Create: `src/events/projection-runner.ts`
- Create: `tests/domain-event-store.test.ts`
- Modify: `src/workspaces/workspace-store.ts`

**Interfaces:**
- Produces: `SqliteDomainEventStore.appendCommand()`, `readAggregate()`,
  `readAfter()`, `loadCheckpoint()`, and `saveCheckpoint()`.
- Produces: `ProjectionRunner.catchUp()` for all later projections.
- Consumes: one already-open `bun:sqlite` `Database`; it never opens a second
  connection to the same workspace file during a command transaction.

- [ ] **Step 1: Write failing append, optimistic concurrency, idempotency, and replay tests**

```ts
test("appends one command once and preserves causation", () => {
  const command = {
    commandId: "cmd-1",
    correlationId: "corr-1",
    appends: [{
      aggregateType: "coding_attempt",
      aggregateId: "attempt-1",
      expectedSequence: 0,
      events: [{
        eventId: "event-1",
        eventType: "CodingAttemptQueued",
        eventSchemaVersion: 1,
        occurredAt: 100,
        actor: { kind: "agent", id: "agent-1" },
        causationEventId: null,
        payload: { taskId: "task-1" },
      }],
    }],
    result: { attemptId: "attempt-1" },
  } as const;
  const result = events.appendCommand(command);
  expect(result.replayed).toBe(false);
  expect(events.appendCommand(command).replayed).toBe(true);
  expect(events.readAggregate("coding_attempt", "attempt-1")).toHaveLength(1);
});

test("rejects a stale expected sequence", () => {
  expect(() => appendAtSequenceZeroAgain()).toThrow("event stream concurrency conflict");
});
```

- [ ] **Step 2: Run the focused tests and verify that the event-store imports do not exist**

Run: `bun test tests/domain-event-store.test.ts`

Expected: FAIL because `SqliteDomainEventStore` and the domain event types are
not defined.

- [ ] **Step 3: Add the event envelope and append API**

```ts
export type DomainAggregateType =
  | "coding_task"
  | "coding_attempt"
  | "coding_delivery"
  | "coding_feedback";

export interface DomainEventEnvelope<T = unknown> {
  eventId: string;
  globalPosition: number;
  aggregateType: DomainAggregateType;
  aggregateId: string;
  aggregateSequence: number;
  eventType: string;
  eventSchemaVersion: number;
  occurredAt: number;
  recordedAt: number;
  commandId: string;
  correlationId: string;
  causationEventId: string | null;
  installationId: string;
  actor: { kind: "user" | "agent" | "scheduler" | "executor" | "provider" | "operator"; id: string };
  payload: T;
  payloadDigest: string;
}

export interface AppendCommand<T> {
  commandId: string;
  correlationId: string;
  appends: readonly AggregateAppend[];
  result: T;
}

export interface NewDomainEvent<T = unknown> {
  eventId: string;
  eventType: string;
  eventSchemaVersion: number;
  occurredAt: number;
  actor: DomainEventEnvelope["actor"];
  causationEventId: string | null;
  payload: T;
}

export interface AggregateAppend {
  aggregateType: DomainAggregateType;
  aggregateId: string;
  expectedSequence: number;
  events: readonly NewDomainEvent[];
}

export interface AppendCommandResult<T> {
  replayed: boolean;
  result: T;
  events: readonly DomainEventEnvelope[];
}
```

- [ ] **Step 4: Add schema version 12 event tables and an atomic append implementation**

Add the following tables in the existing workspace migration transaction:

```sql
CREATE TABLE domain_events(
  global_position INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  aggregate_sequence INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  event_schema_version INTEGER NOT NULL,
  occurred_at INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL,
  command_id TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  causation_event_id TEXT,
  installation_id TEXT NOT NULL,
  actor_json TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  UNIQUE(aggregate_type,aggregate_id,aggregate_sequence)
);
CREATE INDEX idx_domain_events_command ON domain_events(command_id,global_position);
CREATE INDEX idx_domain_events_correlation ON domain_events(correlation_id,global_position);
CREATE TABLE domain_commands(
  command_id TEXT PRIMARY KEY,
  correlation_id TEXT NOT NULL,
  result_json TEXT NOT NULL,
  first_global_position INTEGER NOT NULL,
  last_global_position INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL
);
CREATE TABLE projection_checkpoints(
  projection_name TEXT PRIMARY KEY,
  projection_version INTEGER NOT NULL,
  global_position INTEGER NOT NULL,
  state_digest TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
```

`appendCommand()` must check `domain_commands` first, validate every expected
aggregate sequence, insert all events, invoke an optional inline projector, and
insert the command receipt in one `database.transaction()` call.

- [ ] **Step 5: Implement deterministic catch-up with no skipped positions**

```ts
export interface EventProjector {
  name: string;
  version: number;
  reset(database: Database): void;
  apply(database: Database, event: DomainEventEnvelope): void;
  digest(database: Database): string;
}

export class ProjectionRunner {
  catchUp(projector: EventProjector, batchSize = 200): { applied: number; position: number };
  rebuild(projector: EventProjector): { position: number; digest: string };
}
```

The checkpoint advances in the same transaction as each applied batch. An
unknown event schema version throws and leaves the prior checkpoint unchanged.

- [ ] **Step 6: Run focused and workspace migration tests**

Run: `bun test tests/domain-event-store.test.ts tests/workspace-store.test.ts`

Expected: PASS, including reopening an existing schema-11 workspace at schema
12 without changing legacy task rows.

- [ ] **Step 7: Commit the event foundation**

```bash
git add src/events src/workspaces/workspace-store.ts tests/domain-event-store.test.ts
git commit -m "feat: add durable domain event store"
```

### Task 2: Coding event catalog, projections, and rebuild verification

**Files:**
- Create: `src/coding/coding-events.ts`
- Create: `src/coding/coding-projection.ts`
- Create: `scripts/rebuild-coding-projections.ts`
- Create: `tests/coding-event-projection.test.ts`
- Modify: `src/workspaces/coding-task-v2-schema.ts`
- Modify: `src/workspaces/workspace-store.ts`
- Modify: `src/cli.ts`

**Interfaces:**
- Consumes: `DomainEventEnvelope` and `EventProjector` from Task 1.
- Produces: `CodingDomainEvent`, `codingEventProjector`, and
  `rebuildCodingProjections(store, { shadow: true })`.
- Produces: `voxloom coding projection verify --json` with live/shadow digests
  and positions.

- [ ] **Step 1: Write failing reducer and shadow-rebuild tests**

```ts
test("rebuilds the same attempt and delivery state from events", () => {
  appendCodingFixture(events, [
    "CodingTaskAdmitted",
    "CodingAttemptCreated",
    "CodingAttemptQueued",
    "AcceptanceDeliveryRequested",
    "CodingRunStarted",
    "CodingRunTerminalObserved",
    "CodingResultPublished",
    "CodingAttemptCompleted",
    "TerminalDeliveryRequested",
  ]);
  const live = codingProjectionDigest(database, "live");
  const shadow = rebuildCodingProjections(database, { shadow: true });
  expect(shadow.digest).toBe(live);
});
```

Also assert that `CodingDeliverySucceeded` rebuilds to delivered and never to a
sendable state.

- [ ] **Step 2: Run the focused test and verify it fails on missing event types**

Run: `bun test tests/coding-event-projection.test.ts`

Expected: FAIL because `CodingDomainEvent` and `codingEventProjector` do not
exist.

- [ ] **Step 3: Define a discriminated version-1 Coding event union**

```ts
export type CodingDomainEvent =
  | CodingEvent<"CodingTaskAdmitted", CodingTaskAdmittedV1>
  | CodingEvent<"CodingAttemptCreated", CodingAttemptCreatedV1>
  | CodingEvent<"CodingAttemptQueued", { attemptId: string; availableAt: number }>
  | CodingEvent<"AcceptanceDeliveryRequested", DeliveryRequestedV1>
  | CodingEvent<"CodingRunStarted", CodingRunStartedV1>
  | CodingEvent<"CodingRunTerminalObserved", CodingRunTerminalObservedV1>
  | CodingEvent<"CodingResultPublished", CodingResultPublishedV1>
  | CodingEvent<"CodingAttemptCompleted", AttemptTerminalV1>
  | CodingEvent<"CodingAttemptFailed", AttemptTerminalV1>
  | CodingEvent<"CodingAttemptWaitingForUser", AttemptWaitingV1>
  | CodingEvent<"CodingAttemptCancelled", AttemptTerminalV1>
  | CodingEvent<"TerminalDeliveryRequested", DeliveryRequestedV1>
  | CodingEvent<"CodingDeliveryStarted", DeliveryAttemptV1>
  | CodingEvent<"CodingDeliverySucceeded", DeliverySucceededV1>
  | CodingEvent<"CodingDeliveryFailed", DeliveryFailedV1>
  | CodingEvent<"CodingFeedbackRecorded", FeedbackRecordedV1>;

export interface CodingEvent<K extends string, P> {
  eventType: K;
  eventSchemaVersion: 1;
  payload: P;
}

export interface CodingTaskAdmittedV1 { task: LogicalCodingTask }
export interface CodingAttemptCreatedV1 {
  attempt: CodingTaskAttempt;
  permissionSnapshot: CodingPermissionSnapshot;
  taskSpec: CodingTaskSpec;
  initialInput: CodingAttemptInput;
  references: CodingTaskReference[];
}
export interface DeliveryRequestedV1 { delivery: CodingTaskDelivery }
export interface CodingRunStartedV1 { run: CodingExecutionRun }
export interface CodingRunTerminalObservedV1 {
  attemptId: string;
  runId: string;
  status: CodingExecutionStatus;
  terminalContentId: string;
  terminalDigest: string;
  observedAt: number;
}
export interface CodingResultPublishedV1 { result: CodingTaskResult }
export interface AttemptTerminalV1 { attemptId: string; endedAt: number; reasonCode: string }
export interface AttemptWaitingV1 {
  attemptId: string;
  waitingPrompt: CodingWaitingPrompt;
}
export interface DeliveryAttemptV1 { deliveryId: string; attemptNumber: number; startedAt: number }
export interface DeliverySucceededV1 {
  deliveryId: string;
  providerReceipt: string;
  providerMessageId: string;
  deliveredAt: number;
}
export interface DeliveryFailedV1 {
  deliveryId: string;
  classification: "transient" | "permanent";
  reasonCode: string;
  retryAt: number | null;
  failedAt: number;
}
export interface CodingResponseFeedbackV1 {
  feedbackId: string;
  attemptId: string;
  resultId: string | null;
  deliveryId: string;
  actorId: string;
  reaction: "positive" | "negative";
  commentContentId: string | null;
  providerEventId: string;
  createdAt: number;
}
export interface FeedbackRecordedV1 { feedback: CodingResponseFeedbackV1 }
```

Every payload stores bounded public-safe values or immutable content IDs and
digests. It does not store raw repository roots.

- [ ] **Step 4: Project events into the existing v2 tables and new delivery anchor columns**

Add `protocol_version`, `source_transport_message_id`, and
`source_message_digest` to the logical-task projection, and add
`stage`, `channel`, `target_conversation_id`, `source_transport_message_id`,
`provider_idempotency_key`, and `presentation_json` to the delivery projection.

Projection transitions enforce terminal immutability and these exact delivery
states:

```ts
type CodingDeliveryState =
  | "pending"
  | "delivering"
  | "retry"
  | "delivered"
  | "dead_letter";
```

- [ ] **Step 5: Add the shadow rebuild command**

The CLI command opens the workspace, builds shadow projection tables from
global position zero, computes canonical ordered-row digests, reports the first
divergent table, and exits non-zero on any mismatch:

```json
{
  "schemaVersion": "voxloom.coding-projection-verification.v1",
  "livePosition": 42,
  "shadowPosition": 42,
  "liveDigest": "fixture-live-digest",
  "shadowDigest": "fixture-live-digest",
  "matches": true
}
```

- [ ] **Step 6: Run projection, schema, and CLI tests**

Run: `bun test tests/coding-event-projection.test.ts tests/coding-task-v2-store.test.ts tests/cli.test.ts`

Expected: PASS with identical live and shadow digests after an interrupted and
resumed rebuild.

- [ ] **Step 7: Commit the coding event projection**

```bash
git add src/coding/coding-events.ts src/coding/coding-projection.ts src/workspaces scripts/rebuild-coding-projections.ts src/cli.ts tests/coding-event-projection.test.ts tests/coding-task-v2-store.test.ts tests/cli.test.ts
git commit -m "feat: rebuild coding task state from events"
```

### Task 3: Event-first admission, acknowledgement request, and task commands

**Files:**
- Create: `src/coding/coding-command-service.ts`
- Create: `tests/coding-command-service.test.ts`
- Modify: `src/coding/task-service.ts`
- Modify: `src/dispatch/task-admission-service.ts`
- Modify: `src/dispatch/dispatcher.ts`
- Modify: `src/coding/task-outbox-reconciler.ts`
- Modify: `src/storage/registry.ts`
- Modify: `tests/task-admission.test.ts`
- Modify: `tests/dispatcher.test.ts`
- Modify: `tests/coding-task-outbox.test.ts`

**Interfaces:**
- Consumes: event store and coding event projector from Tasks 1–2.
- Produces: `CodingCommandService.admit()`, `startRun()`, `observeTerminal()`,
  `publishResult()`, `failAttempt()`, `cancelAttempt()`,
  `createContinuation()`, `resumeWaitingAttempt()`, and `recordDelivery*()`.
- Produces: one protocol-v3 acknowledgement delivery and one attempt schedule
  for a unique inbound source message.

- [ ] **Step 1: Write failing duplicate-admission and finalized-acknowledgement tests**

```ts
test("one inbound message admits and requests one acknowledgement", () => {
  const first = commands.admit(admissionInput({ commandId: "inbox-1" }));
  const replay = commands.admit(admissionInput({ commandId: "inbox-1" }));
  expect(replay).toEqual(first);
  expect(store.listDomainEventsByCommand("inbox-1").map((event) => event.eventType))
    .toEqual([
      "CodingTaskAdmitted",
      "CodingAttemptCreated",
      "CodingAttemptQueued",
      "AcceptanceDeliveryRequested",
    ]);
  expect(store.listCodingTaskDeliveries(first.attemptId)).toHaveLength(1);
});
```

Dispatcher tests must assert that background admission does not instantiate
`StreamDelivery` and does not call `startStream()`.

Add lineage tests proving that an ordinary related message creates a new task
with immutable result references, an explicit signed continue action creates a
new attempt with a new permission snapshot, and only a signed reply to the
active waiting prompt resumes the same attempt.

- [ ] **Step 2: Run the focused admission tests and verify the old direct-write path fails the assertions**

Run: `bun test tests/coding-command-service.test.ts tests/task-admission.test.ts tests/dispatcher.test.ts`

Expected: FAIL because protocol-v3 admission and the event-first command service
are absent.

- [ ] **Step 3: Implement `CodingCommandService.admit()` as one append command**

```ts
interface AdmitCodingCommand {
  commandId: string; // stable inbound provider message identity
  correlationId: string;
  logicalTask: LogicalCodingTask;
  attempt: CodingTaskAttempt;
  permissionSnapshot: CodingPermissionSnapshot;
  taskSpec: CodingTaskSpec;
  initialInput: CodingAttemptInput;
  acknowledgement: {
    deliveryId: string;
    sourceTransportMessageId: string;
    presentation: { kind: "text"; text: string; format: "text" | "markdown" };
  };
}
```

The command emits the four admission events and applies the coding projector
inside the same append transaction. Replaying `commandId` returns the stored
task/attempt/delivery IDs.

- [ ] **Step 4: Make background dispatcher admission produce a finalized presentation only**

Render exactly:

```ts
renderCodingAcknowledgement({ intention, steps }) === [
  "收到，已交给后台 Coding Agent 处理。",
  "",
  `我的理解：${intention}`,
  "",
  "任务拆分：",
  ...steps.map((step, index) => `${index + 1}. ${step}`),
  "",
  "完成后我会回复你最初的这条消息。",
].join("\n");
```

Remove the protocol-v3 path from `StreamDelivery`, reaction-as-receipt, and the
legacy immediate message scheduler. Keep protocol-v1/v2 reads for rollback.

- [ ] **Step 5: Rebuild registry attempt schedules from queued events**

Change the outbox reconciler into an event consumer checkpointed by global
position. It calls `ensureCodingAttemptSchedule()` with stable `attemptId` and
marks no workspace row as authoritative. Reprocessing the same event is a
no-op in the registry.

- [ ] **Step 6: Replace the 2.5-second brief deadline with a bounded configurable budget**

Add settings with these defaults:

```ts
codingBriefTimeoutMs: 30_000,
codingBriefSettlementMarginMs: 5_000,
```

The provider webhook persists the inbound message and returns before model
brief preparation. A timeout produces a safe bounded fallback brief and still
admits exactly one task.

- [ ] **Step 7: Move continuation and waiting commands onto event-first state**

`createContinuation()` verifies an explicit signed task anchor, resolves the
prior immutable result as a reference, authorizes a fresh permission snapshot,
and appends a new attempt stream. `resumeWaitingAttempt()` verifies the active
waiting-prompt ID, expected attempt sequence, unexpired authority, and source
reply anchor before appending the waiting input and running transition. Topic
similarity and close timing never call either command.

- [ ] **Step 8: Run admission, dispatcher, outbox, lineage, and duplicate webhook tests**

Run: `bun test tests/coding-command-service.test.ts tests/task-admission.test.ts tests/dispatcher.test.ts tests/coding-task-outbox.test.ts tests/coding-task-v2-store.test.ts tests/dingtalk.test.ts tests/feishu.test.ts`

Expected: PASS; one duplicate webhook leaves one task, one attempt schedule,
and one pending acknowledgement delivery; signed continuation and waiting
anchors behave deterministically while ordinary follow-ups remain new tasks.

- [ ] **Step 9: Commit event-first admission**

```bash
git add src/coding/coding-command-service.ts src/coding/task-service.ts src/dispatch src/storage/registry.ts src/config tests/coding-command-service.test.ts tests/task-admission.test.ts tests/dispatcher.test.ts tests/coding-task-outbox.test.ts tests/dingtalk.test.ts tests/feishu.test.ts
git commit -m "feat: admit background coding tasks through events"
```

### Task 4: Versioned Aerie terminal-result protocol in both repositories

**Files:**
- Create: `contracts/aerie-coding-result-v1.schema.json`
- Create: `src/aerie/coding-result-contract.ts`
- Create: `tests/fixtures/aerie/coding-result-v1/completed.json`
- Create: `tests/fixtures/aerie/coding-result-v1/with-gaps.json`
- Create: `tests/fixtures/aerie/coding-result-v1/failed.json`
- Create: `tests/fixtures/aerie/coding-result-v1/waiting-user.json`
- Create: `tests/aerie-coding-result-contract.test.ts`
- Modify in Aerie: `cli/src/output/json.ts`
- Modify in Aerie: `cli/src/output/exit-codes.ts`
- Create in Aerie: `cli/src/output/coding-result.ts`
- Create in Aerie: `cli/test/output/coding-result-contract.test.ts`
- Create in Aerie: `contracts/aerie-coding-result-v1.schema.json`
- Modify in Aerie: `cli/src/commands/run.ts`
- Modify in Aerie: `cli/src/commands/resume.ts`

**Interfaces:**
- Produces in Aerie: one `aerie.coding-result.v1` terminal payload and a
  matching process exit code.
- Produces in VoxLoom: `parseAerieCodingResult(value): AerieCodingResultV1` and
  `AERIE_CODING_RESULT_V1_DIGEST`.
- Consumes: the existing Aerie JSONL outer envelope; the new coding result is
  its versioned terminal data, not a Channel delivery receipt.

- [ ] **Step 1: Add identical failing contract fixtures and tests to both repositories**

The completed fixture has this exact shape:

```json
{
  "schemaVersion": "aerie.coding-result.v1",
  "runId": "run-1",
  "status": "completed",
  "summary": "Located the delegation boundary.",
  "details": "The main Agent admits the task and Aerie executes the bounded specification.",
  "proposedQuality": "complete",
  "facts": ["Aerie does not own channel delivery."],
  "evidence": [],
  "artifacts": [{"kind":"comment","label":"Delegation finding","reference":"source:delegation","digest":"fixture"}],
  "gaps": [],
  "waitingQuestion": null,
  "error": null
}
```

The tests reject empty status, a completed result with empty summary/details,
`with_gaps` without gaps, a run ID mismatch, unknown fields, and local absolute
paths in public fields.

- [ ] **Step 2: Run both focused suites and verify they fail**

Run in VoxLoom: `bun test tests/aerie-coding-result-contract.test.ts`

Run in Aerie CLI: `bun test cli/test/output/coding-result-contract.test.ts`

Expected: FAIL because neither repository emits/parses the versioned contract.

- [ ] **Step 3: Implement the strict VoxLoom Zod parser and contract digest**

```ts
export const aerieCodingResultV1Schema = z.object({
  schemaVersion: z.literal("aerie.coding-result.v1"),
  runId: z.string().min(1),
  status: z.enum(["completed", "failed", "waiting_user", "cancelled"]),
  summary: z.string(),
  details: z.string(),
  proposedQuality: z.enum(["complete", "with_gaps"]).nullable(),
  facts: z.array(z.string()),
  evidence: z.array(z.record(z.unknown())),
  artifacts: z.array(z.record(z.unknown())),
  gaps: z.array(z.string()),
  waitingQuestion: z.string().nullable(),
  error: z.object({ code: z.string(), message: z.string(), retryable: z.boolean() }).nullable(),
}).strict().superRefine(validateTerminalCombination);
```

- [ ] **Step 4: Make Aerie derive both envelope and exit code from one terminal result**

Implement `toAerieCodingResult(run, detail)` once. `run` and `resume` serialize
that value, and `runExitCode()` switches on its exact `status`. Remove empty
`delivery.status` from Aerie's success aliases. Preserve legacy output only
behind an explicit protocol negotiation value.

- [ ] **Step 5: Expose the contract digest in Aerie doctor/version and verify it in VoxLoom readiness**

Both copies of the canonical JSON schema must hash identically. VoxLoom startup
fails closed for background coding if the configured Aerie reports a different
digest.

- [ ] **Step 6: Run both protocol, output, readiness, and typecheck suites**

Run in Aerie CLI: `bun test cli/test/output/coding-result-contract.test.ts cli/test/output/contracts.test.ts cli/test/runtime-resume.test.ts && bun --cwd cli run typecheck`

Run in VoxLoom: `bun test tests/aerie-coding-result-contract.test.ts tests/aerie-cli-protocol.test.ts tests/aerie-readiness.test.ts && bun run typecheck`

Expected: PASS with the same schema digest and no successful terminal envelope
whose status is empty.

- [ ] **Step 7: Commit the Aerie side first**

```bash
git -C ../aerie add contracts cli/src cli/test
git -C ../aerie commit -m "feat: publish versioned coding result contract"
```

- [ ] **Step 8: Commit the VoxLoom contract consumer**

```bash
git add contracts src/aerie tests/fixtures/aerie tests/aerie-coding-result-contract.test.ts tests/aerie-cli-protocol.test.ts tests/aerie-readiness.test.ts
git commit -m "feat: validate Aerie coding result protocol"
```

### Task 5: Durable terminal observation and lifecycle/result reduction

**Files:**
- Create: `src/coding/aerie-result-mapper.ts`
- Create: `tests/aerie-result-mapper.test.ts`
- Modify: `src/aerie/cli-protocol.ts`
- Modify: `src/aerie/aerie-coding-runtime.ts`
- Modify: `src/coding/task-result-reducer.ts`
- Modify: `src/coding/task-runner.ts`
- Modify: `src/coding/task-execution-coordinator.ts`
- Modify: `src/coding/coding-command-service.ts`
- Modify: `tests/aerie-coding-runtime.test.ts`
- Modify: `tests/coding-task.test.ts`

**Interfaces:**
- Consumes: `AerieCodingResultV1` from Task 4.
- Produces: `mapAerieCodingResult(result): CodingTerminalDecision`.
- Produces events in this order: `CodingRunTerminalObserved`, then exactly one
  of result/completed, failed, waiting, or cancelled terminal event groups.

- [ ] **Step 1: Write failing terminal-order and quality-reduction tests**

```ts
test("records terminal observation before rejecting an invalid completed result", async () => {
  await expect(runInvalidCompletedFixture()).rejects.toThrow();
  expect(eventsForRun("run-1").map((event) => event.eventType)).toContain(
    "CodingRunTerminalObserved",
  );
  expect(store.getCodingExecutionRun("run-1")?.status).not.toBe("running");
});

test("maps a useful answer with missing evidence to completed with gaps", () => {
  expect(mapAerieCodingResult(usefulWithMissingEvidence())).toMatchObject({
    lifecycle: "completed",
    result: { quality: "with_gaps", gaps: ["source evidence unavailable"] },
  });
});
```

- [ ] **Step 2: Run the focused tests and verify the current delivery-receipt assertion fails them**

Run: `bun test tests/aerie-result-mapper.test.ts tests/aerie-coding-runtime.test.ts tests/coding-task.test.ts`

Expected: FAIL because `assertCompletedDelivery()` still treats an Aerie
delivery field as execution success and terminal persistence happens too late.

- [ ] **Step 3: Replace delivery-receipt validation with the versioned result parser**

`AerieCodingRuntime` must return a terminal observation containing the parsed
result and raw-envelope digest. Remove `assertCompletedDelivery()` and every
requirement for `delivery.agent_run_id` from the VoxLoom execution-success path.

- [ ] **Step 4: Persist the terminal observation before reducing quality**

After child process exit, call:

```ts
commands.observeTerminal({
  commandId: `aerie-terminal:${attemptId}:${runId}:${terminalDigest}`,
  correlationId,
  attemptId,
  runId,
  terminalDigest,
  terminal: publicSafeTerminal,
  observedAt: now,
});
```

This event projects the run to `succeeded`, `failed`, `waiting_input`,
`cancelled`, or `lost` before any result-quality decision can throw.

- [ ] **Step 5: Implement the pure terminal mapper**

```ts
export type CodingTerminalDecision =
  | { lifecycle: "completed"; result: CodingTaskResultDraft }
  | { lifecycle: "failed"; code: string; message: string; retryable: boolean }
  | { lifecycle: "waiting_user"; question: string }
  | { lifecycle: "cancelled"; reason: string };
```

For `status: completed`, non-empty substantive details produce a completed
result. Missing evidence or declared gaps changes only quality to `with_gaps`.
For invalid or empty output, publish a failed attempt with a stable reason code.

- [ ] **Step 6: Publish terminal attempt and terminal-delivery events atomically**

The completed command appends `CodingResultPublished`,
`CodingAttemptCompleted`, and `TerminalDeliveryRequested` together. Failure,
waiting, and cancellation append their lifecycle event plus one terminal
delivery request. No command mutates a terminal attempt.

- [ ] **Step 7: Run lifecycle, cancellation, restart, and quality tests**

Run: `bun test tests/aerie-result-mapper.test.ts tests/aerie-coding-runtime.test.ts tests/coding-task.test.ts tests/coding-task-v2-store.test.ts tests/coding-task-attempt-model.test.ts`

Expected: PASS; every child process exit settles the run and every useful result
remains referenceable.

- [ ] **Step 8: Commit durable Aerie settlement**

```bash
git add src/aerie src/coding tests/aerie-result-mapper.test.ts tests/aerie-coding-runtime.test.ts tests/coding-task.test.ts tests/coding-task-v2-store.test.ts tests/coding-task-attempt-model.test.ts
git commit -m "fix: settle Aerie outcomes before result reduction"
```

### Task 6: Single delivery owner, native reply anchoring, and finalized result presentation

**Files:**
- Create: `src/coding/delivery-presentation.ts`
- Create: `src/coding/delivery-command-service.ts`
- Create: `tests/coding-delivery-command-service.test.ts`
- Modify: `src/domain.ts`
- Modify: `src/channels/contracts.ts`
- Modify: `src/channels/router.ts`
- Modify: `src/channels/dingtalk/openapi.ts`
- Modify: `src/channels/dingtalk/adapter.ts`
- Modify: `src/channels/feishu/openapi.ts`
- Modify: `src/channels/feishu/adapter.ts`
- Modify: `src/coding/notification-service.ts`
- Modify: `src/app.ts`
- Modify: `tests/dingtalk.test.ts`
- Modify: `tests/feishu.test.ts`
- Modify: `tests/dingtalk-smoke.test.ts`
- Modify: `tests/feishu-smoke.test.ts`

**Interfaces:**
- Consumes: pending delivery projection and delivery events from Tasks 2–5.
- Produces: `ChannelAdapter.sendFinalized()` and one
  `CodingDeliveryCommandService` instance in app wiring.
- Produces: provider capability snapshot that distinguishes native reply,
  finalized result card, feedback actions, and verified template revision.

- [ ] **Step 1: Write failing one-owner, reply-anchor, idempotency, and fallback tests**

```ts
test("two concurrent ticks create one provider-visible acknowledgement", async () => {
  await Promise.all([delivery.tick(100), delivery.tick(100)]);
  expect(provider.sendFinalizedCalls).toHaveLength(1);
  expect(provider.sendFinalizedCalls[0]).toMatchObject({
    idempotencyKey: pending.providerIdempotencyKey,
    replyToMessageId: "source-message-1",
    presentation: { kind: "text" },
  });
});

test("unverified result-card capability falls back before provider send", async () => {
  provider.capability.finalizedResultCard = false;
  await delivery.tick(100);
  expect(provider.sendFinalizedCalls[0].presentation.kind).toBe("text");
});
```

- [ ] **Step 2: Run delivery and provider tests and verify they fail**

Run: `bun test tests/coding-delivery-command-service.test.ts tests/dingtalk.test.ts tests/feishu.test.ts`

Expected: FAIL because `sendFinalized()` and one-owner event claiming are not
implemented.

- [ ] **Step 3: Add the finalized provider-neutral contract**

```ts
export type FinalizedPresentation =
  | { kind: "text"; text: string; format: "text" | "markdown" }
  | {
      kind: "result_card";
      title: string;
      body: string;
      responseId: string;
      feedback: readonly ["positive", "negative"];
    };

export interface FinalizedSend {
  target: MessageTarget;
  idempotencyKey: string;
  replyToMessageId: string;
  presentation: FinalizedPresentation;
}
```

Add capability fields `nativeReply`, `finalizedResultCard`,
`feedbackActions`, `templateRevision`, and `templateDigest`.

- [ ] **Step 4: Implement provider reply and finalized-card adapters**

Feishu uses message reply APIs when `nativeReply` is verified and a finalized
interactive card for results. DingTalk uses its verified original-message reply
surface where available; if the active robot API lacks a stable reply receipt,
it sends a proactive finalized message while retaining the durable source
anchor. Both providers pass the stable idempotency key into every supported
provider idempotency field.

Template/CardKit payloads must put title in the header, body in the body, and
only feedback actions in the footer/action row. Background delivery never calls
`startStream()` or `updateStream()`.

- [ ] **Step 5: Make the event-based command service the only protocol-v3 sender**

Claim with expected delivery aggregate sequence, append
`CodingDeliveryStarted`, call the provider, then append either
`CodingDeliverySucceeded` with the normalized receipt or
`CodingDeliveryFailed` with classification and next-attempt time.

Disable `coding_task_message_schedule`, legacy notification delivery, and
immediate dispatcher delivery whenever `protocolVersion === 3`. Leave them
available only for already-existing protocol-v1/v2 records during rollback.

- [ ] **Step 6: Add meaningful acknowledgement and terminal renderers**

```ts
renderTerminalResult({ status: "completed", result }) === {
  kind: "result_card",
  title: result.artifacts.some((item) => item.kind === "commit")
    ? "代码修改完成"
    : "代码分析完成",
  body: renderResultSections(result),
  responseId: delivery.responseId,
  feedback: ["positive", "negative"],
};
```

Failure, waiting, and cancellation use finalized readable text/card variants
and never reuse the generic “这次没有顺利完成” without a stable reason code.

- [ ] **Step 7: Run concurrent delivery, provider, presentation, and smoke tests**

Run: `bun test tests/coding-delivery-command-service.test.ts tests/dingtalk.test.ts tests/feishu.test.ts tests/dingtalk-smoke.test.ts tests/feishu-smoke.test.ts tests/stream-delivery.test.ts`

Expected: PASS; protocol-v3 tests record one send call and no background stream
creation.

- [ ] **Step 8: Commit the single delivery owner**

```bash
git add src/domain.ts src/channels src/coding/delivery-presentation.ts src/coding/delivery-command-service.ts src/coding/notification-service.ts src/app.ts tests/coding-delivery-command-service.test.ts tests/dingtalk.test.ts tests/feishu.test.ts tests/dingtalk-smoke.test.ts tests/feishu-smoke.test.ts tests/stream-delivery.test.ts
git commit -m "feat: deliver finalized coding replies exactly once"
```

### Task 7: Feedback, conversation memory, admin timeline, and event-derived telemetry

**Files:**
- Create: `src/coding/coding-telemetry.ts`
- Create: `tests/coding-telemetry.test.ts`
- Modify: `src/app.ts`
- Modify: `src/workspaces/workspace-store.ts`
- Modify: `src/coding/task-context.ts`
- Modify: `src/admin/admin-service.ts`
- Modify: `src/admin/console-assets.ts`
- Modify: `tests/app-feedback.test.ts`
- Modify: `tests/message-retention.test.ts`
- Modify: `tests/admin-service.test.ts`

**Interfaces:**
- Consumes: Coding domain events and immutable result/delivery identities.
- Produces: feedback event commands, main-Agent context projection, task
  incident timeline, and metric samples with no raw text/path labels.
- Produces: `CodingTelemetryProjection.snapshot()` and projection-lag health.

- [ ] **Step 1: Write failing feedback audit, memory-actor, and telemetry tests**

```ts
test("records every feedback event and projects the actor's latest reaction", () => {
  recordFeedback("provider-event-1", "positive");
  recordFeedback("provider-event-2", "negative");
  expect(store.listFeedbackEvents(deliveryId)).toHaveLength(2);
  expect(store.getCurrentFeedback(deliveryId, actorId)?.reaction).toBe("negative");
});

test("telemetry labels never contain prompt text or local paths", () => {
  const sample = telemetry.consume(codingResultPublishedFixture());
  expect(JSON.stringify(sample.labels)).not.toContain("/repository");
  expect(sample.labels).not.toHaveProperty("resultText");
});
```

Also assert that the original coding request is retained as an inbound user
message, not an assistant message, and that installation revision does not
change conversation scope identity.

- [ ] **Step 2: Run feedback, memory, and admin tests and verify the new event linkage is absent**

Run: `bun test tests/app-feedback.test.ts tests/message-retention.test.ts tests/coding-telemetry.test.ts tests/admin-service.test.ts`

Expected: FAIL because feedback is not yet appended through the event command
service and telemetry is not event-derived.

- [ ] **Step 3: Append normalized feedback and project current reaction**

Use provider event ID as `commandId`, resolve `responseId` to delivery/result,
append `CodingFeedbackRecorded`, and update the current reaction projection by
`(deliveryId, actorId)`. Comments are immutable event payload references with
bounded sanitized content; metric labels store only `hasComment: true|false`.

- [ ] **Step 4: Build the main-Agent memory projection**

Retain these chronological entries with stable retention keys:

```text
inbound:<sourceInboxId>
coding-ack:<attemptId>
coding-result:<resultId>          # completed
coding-terminal:<attemptId>       # failed/cancelled/waiting
coding-feedback:<feedbackEventId>
```

The original request uses the user's actor ID/display name. A task result uses
the Agent as actor and carries result/reference IDs in internal metadata, not
public text. Session scope excludes installation revision.

- [ ] **Step 5: Derive metrics and traces from events**

Emit queue, execution, reduction, and delivery latency; lifecycle, quality,
retry, generation, provider, presentation mode, template digest prefix,
projection lag, gap category, artifact kind, and feedback presence. Put
high-cardinality IDs only in structured trace/log fields with correlation and
causation IDs.

- [ ] **Step 6: Replace the admin event dump with a causal incident timeline**

The task detail endpoint returns event envelopes ordered by global position,
projection checkpoint/lag, run/result/delivery rollups, and divergence state.
The UI labels terminal execution separately from pending/failed delivery and
shows `completed · with gaps` rather than `partial`.

- [ ] **Step 7: Run feedback, memory, telemetry, admin, and privacy tests**

Run: `bun test tests/app-feedback.test.ts tests/message-retention.test.ts tests/coding-telemetry.test.ts tests/admin-service.test.ts tests/public-path-policy.test.ts`

Expected: PASS with two feedback audit events, one current reaction, stable
memory across Agent revision, and no raw path/prompt telemetry labels.

- [ ] **Step 8: Commit feedback and telemetry projections**

```bash
git add src/coding/coding-telemetry.ts src/app.ts src/workspaces/workspace-store.ts src/coding/task-context.ts src/admin tests/app-feedback.test.ts tests/message-retention.test.ts tests/coding-telemetry.test.ts tests/admin-service.test.ts tests/public-path-policy.test.ts
git commit -m "feat: project coding telemetry and feedback from events"
```

### Task 8: Historical import, fault injection, live provider gates, and release rollout

**Files:**
- Create: `src/coding/coding-event-import.ts`
- Create: `tests/coding-event-import.test.ts`
- Create: `tests/coding-protocol-recovery.test.ts`
- Create: `scripts/live-coding-protocol-gate.ts`
- Modify: `scripts/live-dingtalk-gate.ts`
- Modify: `scripts/deploy-remote.sh`
- Modify: `src/doctor.ts`
- Modify: `docs/operators/aerie-coding-agent.md`
- Modify: `docs/operators/dingtalk.md`
- Modify: `docs/operators/console.md`
- Create: `docs/verification/live-coding-protocol-gate.md`
- Modify: `package.json`

**Interfaces:**
- Consumes: all event/projection, Aerie, delivery, feedback, and telemetry
  interfaces from Tasks 1–7.
- Produces: deterministic legacy import events, crash-point recovery fixtures,
  provider-neutral live receipts, and deployment gates.
- Produces scripts: `coding:projection:verify`, `gate:coding:live`, and the
  existing full `verify` gate extended with contract/rebuild checks.

- [ ] **Step 1: Write failing deterministic import tests for every legacy terminal class**

Test these exact mappings:

```text
queued                         -> queued
running/cancelling             -> recovered running, then reconciled
waiting with explicit anchor   -> waiting_user
partial with usable result     -> completed + with_gaps
partial without usable result  -> failed
completed                      -> completed + complete/with_gaps from evidence
failed                         -> failed
cancelled                      -> cancelled
```

Run: `bun test tests/coding-event-import.test.ts`

Expected: FAIL because no deterministic event importer exists.

- [ ] **Step 2: Implement idempotent import commands with deterministic identities**

Use `legacy-import:<taskId>` as the command ID, deterministic attempt/result/
delivery IDs, preserved provider receipts, and explicit `migrationGap` values
for ambiguous retries or lineage. Do not delete or rewrite legacy rows.

- [ ] **Step 3: Write crash-point tests for all eight release boundaries**

Inject termination after inbound acceptance, event append, provider send before
receipt persistence, Aerie start, Aerie terminal observation, result
publication, terminal provider send, and feedback event append. Reopen the same
data directory and assert:

```ts
expect(recovered.attemptCount).toBe(1);
expect(recovered.visibleAcceptanceCount).toBe(1);
expect(recovered.visibleTerminalCount).toBe(1);
expect(recovered.strandedRunCount).toBe(0);
expect(recovered.projectionDigestMatches).toBe(true);
```

- [ ] **Step 4: Run recovery and full automated verification**

Run: `bun test tests/coding-protocol-recovery.test.ts tests/coding-event-import.test.ts && bun run verify`

Expected: PASS with no duplicate visible effect and no live/shadow projection
divergence.

- [ ] **Step 5: Add one provider-neutral live gate with DingTalk and Feishu modes**

The receipt schema is `voxloom.coding-protocol-live.v1` and records:

```ts
interface CodingProtocolLiveReceipt {
  provider: "dingtalk" | "feishu";
  sourceMessageDigest: string;
  taskId: string;
  attemptId: string;
  acceptance: { count: 1; readable: true; anchored: boolean; mode: string };
  terminal: { count: 1; readable: true; anchored: boolean; mode: string };
  feedback: { recorded: boolean; idempotent: boolean };
  projection: { matches: true; lag: 0 };
  privacy: { absolutePathFindings: 0; secretFindings: 0 };
  status: "passed" | "failed";
}
```

The operator must verify the visible reply relationship, meaningful title/body,
and absence of loading cards. The automated portion verifies event, projection,
receipt, duplicate, and feedback identities.

- [ ] **Step 6: Gate startup and deployment on contract, projection, and canary health**

`doctor` must report Aerie contract digest compatibility, event schema support,
projection lag/divergence, disabled legacy sender state for protocol v3, and
verified provider presentation capability. Deployment stops before replacing a
binary when any mandatory check fails and preserves the prior binary for
rollback.

- [ ] **Step 7: Document operations and rollout order**

Document:

1. shadow import and projection comparison;
2. protocol-v3 enablement for one canary Agent;
3. live DingTalk then Feishu receipt collection;
4. 24-hour canary observation with zero unexplained lag/duplicates/dead letters;
5. staged Agent rollout;
6. rollback flag and binary rollback; and
7. legacy sender/path removal only after all gates pass.

- [ ] **Step 8: Run final verification and inspect the working tree**

Run: `bun run verify && bun run coding:projection:verify -- --json`

Expected: all automated tests, typecheck, compiled binary smoke, Aerie contract
digest, and projection digest checks pass. `git status --short` contains only
the intended implementation and receipt/documentation files.

- [ ] **Step 9: Commit release gates and migration**

```bash
git add src/coding/coding-event-import.ts src/doctor.ts tests/coding-event-import.test.ts tests/coding-protocol-recovery.test.ts scripts package.json docs/operators docs/verification
git commit -m "feat: gate event-sourced coding protocol releases"
```

## Program verification

After all task commits, run:

```bash
bun run verify
bun run coding:projection:verify -- --json
git log --oneline --decorate -10
git status --short --branch
```

Then build and install the matching Aerie unified binary, run its full CLI test
and typecheck suites, and run VoxLoom readiness against that exact binary before
any remote deployment. A release is not complete until both live-provider
receipts pass and the canary observation window has no unexplained duplicate,
stranded attempt, delivery dead letter, projection lag, or digest divergence.

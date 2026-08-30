# Durable Coding Task Attempts, Results, and References

**Author:** VoxLoom engineering

**Date:** 2026-08-30

**Status:** Proposed for user review

**Scope:** Coding-task identity, attempts, execution runs, immutable results,
conversation references, permission snapshots, asynchronous completion delivery,
feedback linkage, and migration away from the overloaded `partial` state.

This document refines the task lifecycle described in
`2026-08-29-voxloom-aerie-coding-executor-design.md` and
`2026-08-30-background-coding-feedback-closure-design.md`. Where those documents
use `partial` as a task lifecycle state or allow retry to mutate an ended task,
this document wins.

## 1. Decision summary

VoxLoom separates six identities that the current `CodingTaskRecord` combines:

```text
ConversationSession
  -> LogicalCodingTask
       -> CodingTaskAttempt
            -> CodingExecutionRun
            -> CodingTaskResult
                 -> CodingCompletionDelivery
```

- A conversation is long-lived memory owned by the main Agent.
- A logical task is one user intention, not an ever-growing topic thread.
- An attempt is one explicit authorization to pursue that intention.
- An execution run is one physical Aerie/Runtime generation and may be replaced
  after an infrastructure interruption without changing the attempt.
- A result is immutable, structured, independently referenceable, and may state
  known gaps without keeping execution alive.
- Delivery is a durable side effect and cannot change task lifecycle or result
  quality.

There is no task or attempt lifecycle state named `partial`. A usable answer
with known limitations is `completed` with result quality `with_gaps`. An
unusable outcome is `failed`. Missing user input is `waiting_user`.

Ordinary related follow-ups create a new logical task that references previous
immutable results. Only an explicit continue/retry action creates a new attempt
of an existing logical task. Topic similarity never resumes work.

Every attempt has a newly validated, frozen permission snapshot. References
carry knowledge, never authority. A mechanical execution restart stays within
the attempt and cannot widen its frozen permissions.

## 2. Problem

The current `CodingTaskRecord` acts simultaneously as:

- the user's semantic task;
- the current execution attempt;
- the latest physical Runtime/Aerie run;
- the mutable answer and error container;
- the retry target; and
- the notification rollup.

Its `partial` state consequently answers several unrelated questions:

| Concern | Meaning currently overloaded into `partial` |
| --- | --- |
| Lifecycle | execution stopped without satisfying a gate |
| Output quality | an answer exists but source evidence is missing |
| Resumption | the record may be requeued and resumed |
| Lineage | a later related message may appear to belong to it |
| Delivery | a degraded result may still be sent |

This creates unsafe behavior:

1. a quality gate can prevent a finished piece of work from becoming terminal;
2. retry clears and mutates the same record, destroying stable result identity;
3. a later question can accidentally continue old execution state;
4. permissions and runtime session state can be inherited together even though
   they have different trust semantics; and
5. delivery failure can be mistaken for execution failure.

The implementation already exposes the conflation. `requestRetry` requeues and
clears the same `coding_tasks` row, while runtime session/run identifiers,
results, notification state, and authority all live on that row. The legacy
Runtime adapter also accepts resume and authority inputs at the port boundary
but currently starts a fresh read/write submission, demonstrating why these
identities must be enforced in the data model rather than inferred by an
adapter.

## 3. Goals

- Keep one natural long-running user conversation without turning it into one
  implicit long-running coding job.
- Make every completed answer a stable reference even when it has known gaps.
- Ensure related follow-ups are new work by default.
- Make continue, retry, waiting-for-user, and infrastructure recovery
  deterministic and auditable.
- Prevent result references, retries, restarts, or adapter defects from widening
  execution authority.
- Give Aerie one self-contained `CodingTaskSpec` instead of raw chat history.
- Keep asynchronous acknowledgement, completion, feedback, and closure durable
  but independent of execution lifecycle.
- Migrate existing tasks without deleting their results, events, runs, or
  delivery receipts.

## 4. Non-goals

- Making non-coding conversation asynchronous.
- Replacing the main Agent's conversation memory with Aerie session history.
- Allowing Aerie to decide task lineage, select prior tasks, or grant itself
  capabilities.
- Merging unrelated coding requests because they mention the same repository,
  files, symbols, or topic.
- Treating semantic similarity as authorization to resume work.
- Preserving `partial` as an alias for a new lifecycle state.
- Exposing absolute repository/worktree paths, credentials, tokens, ACLs, tool
  grants, or private transcripts in references or Channel messages.

## 5. Terminology and ownership

| Layer | Stable identity | Owner | Mutable? |
| --- | --- | --- | --- |
| Conversation session | `conversationSessionId` | Main Agent | Append-only turns and bounded memory projection |
| Logical task | `taskId` | VoxLoom intake | Rollup/latest-attempt metadata may change; intention is immutable |
| Attempt | `attemptId` | VoxLoom task service | Lifecycle transitions only; authority is immutable |
| Execution run | `runId` | Aerie/Runtime adapter | Status and receipts transition; old generations remain |
| Result | `resultId` | Result reducer | Immutable after publication |
| Delivery | `deliveryId` | Outbox/Channel adapter | Retryable side-effect state |

The main Agent owns conversation memory, intent classification, reference
resolution, task lineage, permission authorization, acknowledgement, and result
projection. Aerie owns execution of one supplied task specification. It does not
own the conversation or infer relationships between tasks.

## 6. Domain model

The following sketches define semantics, not necessarily exact storage DTOs.

```ts
type LogicalCodingTaskStatus = "open" | "closed";

interface LogicalCodingTask {
  taskId: string;
  installationId: string;
  conversationSessionId: string;
  sourceInboxId: string;
  actorId: string;
  intention: string;
  intentionDigest: string;
  codingWorkspaceId: string;
  status: LogicalCodingTaskStatus;
  latestAttemptId: string;
  createdAt: number;
  closedAt: number | null;
}
```

`LogicalCodingTask.status` is only a product/UI rollup. Execution scheduling
must use attempt state, never task rollup state. It is `open` while an attempt is
non-terminal and `closed` when none is; an explicit new attempt may reopen the
rollup without mutating any previous attempt or result.

```ts
type CodingAttemptStatus =
  | "queued"
  | "running"
  | "waiting_user"
  | "completed"
  | "failed"
  | "cancelled";

interface CodingTaskAttempt {
  attemptId: string;
  taskId: string;
  attemptNumber: number;
  continuesAttemptId: string | null;
  status: CodingAttemptStatus;
  taskSpecId: string;
  permissionSnapshotId: string;
  executorKind: "aerie" | "runtime";
  executorIdentity: string;
  currentRunId: string | null;
  resultId: string | null;
  waitingPromptId: string | null;
  revision: number;
  queuedAt: number;
  startedAt: number | null;
  endedAt: number | null;
  updatedAt: number;
}
```

`continuesAttemptId` is singular. An attempt may explicitly continue exactly
one earlier attempt of the same logical task. Attempts are never reset to
`queued` after reaching `completed`, `failed`, or `cancelled`.

```ts
type CodingExecutionStatus =
  | "queued"
  | "running"
  | "waiting_input"
  | "succeeded"
  | "failed"
  | "timed_out"
  | "cancelled"
  | "lost";

interface CodingExecutionRun {
  runId: string;
  attemptId: string;
  generation: number;
  replacesRunId: string | null;
  runtimeSessionId: string;
  runtimeRunId: string;
  status: CodingExecutionStatus;
  authorityDigest: string;
  effectiveInputDigest: string;
  receipt: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
  endedAt: number | null;
}
```

Run replacement is infrastructure recovery, not semantic retry. Every run for
an attempt must carry the same `authorityDigest`. A mismatch fails closed before
tool execution.

An attempt's base task specification remains immutable. An answer to an active
waiting prompt is an append-only input, not an in-place task-spec edit:

```ts
interface CodingAttemptInput {
  attemptId: string;
  ordinal: number;
  kind: "initial" | "waiting_reply";
  waitingPromptId: string | null;
  sourceInboxId: string;
  content: string;
  contentDigest: string;
  createdAt: number;
}
```

`effectiveInputDigest` commits to the frozen task-spec digest and the ordered
input-digest chain accepted by that run. A mechanical recovery uses the latest
chain unchanged. A valid waiting reply appends one input and may resume a
`waiting_input` run or create a replacement generation within the same attempt;
it cannot change goal, references, acceptance criteria, or authority.

```ts
type CodingResultQuality = "complete" | "with_gaps";

interface CodingEvidence {
  kind: "source" | "test" | "command" | "artifact" | "commit" | "comment";
  label: string;
  locator: string;       // public-safe relative or opaque locator
  digest: string;
}

interface CodingArtifact {
  kind: "comment" | "patch" | "commit" | "pull_request" | "report" | "other";
  label: string;
  reference: string;     // public-safe ID/URL/relative locator
  digest: string;
}

interface CodingTaskResult {
  resultId: string;
  attemptId: string;
  quality: CodingResultQuality;
  summary: string;
  facts: string[];
  evidence: CodingEvidence[];
  artifacts: CodingArtifact[];
  gaps: string[];
  resultDigest: string;
  createdAt: number;
}
```

`quality` exists only on a completed result. `with_gaps` requires non-empty
`gaps`. A failed attempt may retain diagnostic run receipts, but it has no
referenceable `CodingTaskResult`.

```ts
interface CodingTaskReference {
  taskId: string;
  resultId: string;
  resultDigest: string;
  summary: string;
  facts: string[];
  evidence: CodingEvidence[];
  artifacts: CodingArtifact[];
  gaps: string[];
}
```

References contain a bounded, sanitized projection of an immutable result. They
must not contain permission snapshots, capability tokens, ACLs, credentials,
tool grants, repository roots, worktree roots, or raw transcripts.

```ts
interface CodingPermissionSnapshot {
  permissionSnapshotId: string;
  attemptId: string;
  accessMode: "read_only" | "controlled_write";
  capabilities: ["coding"];
  limits: AgentLimits;
  codingWorkspaceId: string;
  codingWorkspaceRevision: number;
  codingWorkspaceRootDigest: string;
  toolCatalogDigest: string;
  knowledgeRevisions: Array<{
    bundleId: string;
    revision: number;
    releaseDigest: string;
  }>;
  authorizedBy: string;
  authorizedAt: number;
  expiresAt: number | null;
  snapshotDigest: string;
}
```

```ts
interface CodingTaskSpec {
  schemaVersion: "voxloom.coding-task-spec.v1";
  taskSpecId: string;
  taskId: string;
  attemptId: string;
  goal: string;
  constraints: string[];
  acceptanceCriteria: string[];
  references: CodingTaskReference[];
  permissionSnapshot: CodingPermissionSnapshot;
  workspace: {
    workspaceId: string;
    displayName: string;
    rootDigest: string;
    worktreeMode: "none" | "isolated";
  };
  requestedOutputs: Array<"answer" | "comments" | "patch" | "commit" | "pr">;
  specDigest: string;
}
```

The private executor adapter resolves the registered workspace root from the
workspace ID after validating its revision and digest. The path is not part of
the portable or public task specification.

```ts
type CodingCompletionDeliveryKind =
  | "completion_group"
  | "completion_direct";

interface CodingDeliveryBase {
  deliveryId: string;
  attemptId: string;
  state: "pending" | "delivering" | "retry" | "delivered" | "dead_letter";
  contentDigest: string;
  providerReceipt: string;
  attemptCount: number;
  lastError: string;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

type CodingAcceptanceDelivery = CodingDeliveryBase & {
  kind: "acceptance";
  resultId: null;
  terminalStatus: null;
};

type CodingCompletionDelivery = CodingDeliveryBase & {
  kind: CodingCompletionDeliveryKind;
  resultId: string | null;
  terminalStatus: "completed" | "failed" | "cancelled";
};

type CodingTaskDelivery =
  | CodingAcceptanceDelivery
  | CodingCompletionDelivery;
```

Delivery state never changes attempt status or result quality. A completed
attempt whose delivery is in `retry` remains completed.

The acceptance acknowledgement uses the same durable outbox machinery but is
the `CodingAcceptanceDelivery` variant; it has no terminal status or result ID.

## 7. Lifecycle and quality

### 7.1 Attempt state machine

```text
queued -> running -> completed
                  -> failed
                  -> waiting_user -> running
                  -> cancelled

queued -> cancelled
waiting_user -> cancelled
```

Rules:

- `completed`, `failed`, and `cancelled` are terminal and immutable.
- Only an anchored response to the attempt's active waiting prompt may perform
  `waiting_user -> running` on the same attempt.
- The reply is appended as `CodingAttemptInput`; the original task spec remains
  immutable.
- An operator or scheduler cannot move a terminal attempt back to `queued`.
- Explicit retry/continue creates another attempt.
- A scheduler retry caused by lease loss does not create another attempt; it
  creates or reconnects an execution run within the same attempt.
- Cancellation ends the attempt even if provider delivery remains pending.

### 7.2 Result reduction

The execution adapter emits observations. A single reducer owns lifecycle:

| Observation | Attempt outcome | Result |
| --- | --- | --- |
| Acceptance criteria satisfied | `completed` | `quality: complete` |
| Usable substantive answer with declared missing evidence/coverage | `completed` | `quality: with_gaps`, non-empty `gaps` |
| Cannot produce a usable answer | `failed` | none |
| Requires a concrete user choice/input | `waiting_user` | none yet |
| User/system cancellation | `cancelled` | none |

Quality evaluators may propose `complete`, `with_gaps`, and gap descriptions.
They cannot write attempt status. A missing evidence obligation therefore
cannot keep execution alive when a useful answer already exists.

## 8. References, continuation, and waiting

### 8.1 Deterministic routing rules

| User action | New record | Relationship | Old attempt |
| --- | --- | --- | --- |
| Related follow-up, different file, another angle, “why?” | New logical task and attempt | `referencesResultIds[]` | unchanged |
| Explicit “continue/retry task X” or task-card action | New attempt on task X | `continuesAttemptId` | unchanged |
| Anchored answer to active waiting prompt | No new attempt | resumes waiting attempt | `waiting_user -> running` |
| Similar topic/repository/symbol or close timing | New logical task and attempt | optional suggested reference only | unchanged |

The router may suggest a relevant prior result for confirmation, but similarity
alone cannot set `continuesAttemptId`, resume a runtime session, or inherit a
permission snapshot.

### 8.2 Explicit anchors

Continuation and waiting replies require one of:

- a signed task-card action containing the attempt ID and expected revision;
- a provider reply token mapped to an attempt-specific message effect; or
- an explicit textual task ID accepted by the command surface.

Free-form NLP such as “这个继续” without an unambiguous current card/thread
anchor creates a new task or asks a clarification; it does not mutate old work.

One attempt may have one active `waitingPromptId`. The default expiry is seven
days and is operator-configurable. Expiry transitions the attempt to
`cancelled`; a later answer creates a new attempt after reauthorization.
If the frozen permission snapshot expires or current policy invalidates it
before the reply arrives, the same attempt cannot resume: it is cancelled and a
new authorized attempt is required.

### 8.3 Reference construction

The main Agent resolves references before admission and records exact
`resultId + resultDigest` pairs. If a digest no longer matches, admission fails
closed. A reference's gaps are preserved so Aerie can distinguish established
facts from missing work.

The main Agent may summarize multiple results into the task goal, but the
underlying reference IDs remain in `CodingTaskSpec` for audit. Aerie cannot
search conversation history for additional implicit authority or lineage.

## 9. Permission and execution invariants

### 9.1 Attempt authorization

Every new attempt performs current authorization and stores a new immutable
`CodingPermissionSnapshot`, including explicit continue/retry attempts.
Authorization decides access mode independently of the referenced result or old
attempt.

Examples:

- referencing a prior write result does not grant write permission;
- continuing a prior read-only attempt remains read-only unless the new user
  request explicitly asks for a write and current policy authorizes it;
- continuing a prior write attempt does not reuse an expired write grant;
- a result containing a commit reference transfers information, not repository
  access.

### 9.2 Run recovery

Infrastructure recovery stays within the same attempt when all of these match:

- `attemptId`;
- `taskSpecId` and `specDigest`;
- `permissionSnapshotId` and `snapshotDigest`;
- executor kind and identity policy;
- workspace ID, revision, and root digest.

Recovery may reconnect to the current run or create generation `N + 1` with
`replacesRunId`. It must also use the current append-only input-chain digest. It
cannot change goal, references, acceptance criteria, access mode, model/tool
policy, or limits. If any identity differs, the old run becomes `lost` or
`failed` and the attempt fails closed; an explicit new attempt is then required.

### 9.3 Concurrency

- Read-only attempts may execute concurrently within configured Agent limits.
- Controlled-write attempts use independent Aerie-managed worktrees by default.
- A repository lock is reserved for explicit operations against one shared
  dirty checkout or final integration, not ordinary execution.
- A new message never interrupts a running write attempt unless it is an
  explicit cancel action addressed to that attempt.

## 10. Main Agent and Aerie boundary

The main Agent:

1. retains the inbound message in long-term conversation history;
2. classifies ordinary knowledge versus repository-aware coding work;
3. resolves explicit references/continuation anchors;
4. creates task, attempt, task spec, and permission snapshot transactionally;
5. sends and records the acknowledgement;
6. schedules execution;
7. reduces terminal observations into an immutable result;
8. projects that result back into conversation memory as a new internal turn;
9. schedules provider delivery; and
10. records feedback against the result and delivery.

Aerie:

1. receives exactly one `CodingTaskSpec` plus privately resolved workspace
   execution context;
2. enforces the supplied authority at its tool boundary;
3. reads or changes code within that authority;
4. returns structured observations, evidence, artifacts, gaps, and receipts;
5. supports run reconnection/replacement using caller-owned IDs; and
6. never chooses task lineage, conversation memory, or delivery targets.

The executor prompt must not contain the unbounded user conversation. Relevant
facts enter only through the explicit goal, constraints, and immutable result
references.

## 11. Asynchronous acknowledgement and completion

Admission must atomically persist in the workspace database:

- logical task;
- first attempt;
- permission snapshot;
- task specification and reference edges;
- an execution-schedule outbox intent; and
- acceptance delivery effect.

The global registry is a separate database, so VoxLoom does not claim a
cross-database transaction. An idempotent reconciler materializes the outbox
intent into the global attempt schedule and then marks the intent delivered.
Startup recovery repeats this reconciliation. The attempt cannot be claimed
until the registry schedule exists.

The acceptance card states the understood intention, task breakdown, access
mode, background/foreground mode, and completion destination. Background mode
releases the conversation lane after this durable admission.

Terminal result publication must atomically persist in the workspace database:

- terminal attempt transition;
- immutable result when completed;
- conversation result projection;
- completion delivery effects and their schedule-outbox intents; and
- any required integration/closure receipt relationship.

An idempotent reconciler materializes delivery schedules in the global registry.
The outbox uses stable delivery IDs, content digests, optimistic revisions,
leases, retries, and `dead_letter`. Provider retries must be idempotent. If
direct delivery fails permanently, a sanitized source-conversation fallback is
created as a separate delivery.

The result projection is appended to main-Agent memory as a new internally
anchored turn. It does not rewrite the original user message, acknowledgement,
or earlier answer.

## 12. Closure and feedback

Completed results must satisfy authority-specific closure:

- `read_only`: answer/findings plus source-grounding evidence or explicit gaps;
- `controlled_write`: commit or pull-request artifact plus verification
  evidence, unless the accepted task explicitly requested an uncommitted patch.

Comments, commits, pull requests, and reports are `CodingArtifact` records on
the immutable result. Delivery renders them; it is not their source of truth.

Feedback records point to the attempt and delivery, and to a result when the
card represents a completed result. This also permits feedback on failure or
cancellation cards:

```ts
interface CodingResponseFeedback {
  feedbackId: string;
  attemptId: string;
  resultId: string | null;
  deliveryId: string;
  actorId: string;
  reaction: "positive" | "negative";
  providerEventId: string;
  createdAt: number;
}
```

The latest reaction from one actor may be used as the current feedback rollup,
while every normalized provider event remains auditable. Positive feedback may
become a candidate hint only when an immutable result exists and its digest is
included; it does not become fact or permission.

## 13. Storage design

The workspace database gains additive tables before legacy fields are removed:

| Table | Purpose | Primary identity |
| --- | --- | --- |
| `coding_tasks_v2` | Logical intentions and UI rollup | `task_id` |
| `coding_task_attempts` | Immutable attempt identity and lifecycle | `attempt_id` |
| `coding_permission_snapshots` | Frozen attempt authority | `permission_snapshot_id` |
| `coding_task_specs` | Frozen executor input | `task_spec_id` |
| `coding_task_references` | Ordered result edges | `(attempt_id, ordinal)` |
| `coding_attempt_inputs` | Initial input and anchored waiting replies | `(attempt_id, ordinal)` |
| `coding_execution_runs` | Physical execution generations | `run_id` |
| `coding_task_results` | Immutable structured outcomes | `result_id` |
| `coding_task_deliveries` | Acceptance and completion outbox effects | `delivery_id` |
| `coding_waiting_prompts` | Anchored waiting/resume contract | `waiting_prompt_id` |
| `coding_attempt_schedule_outbox` | Workspace-to-registry execution intents | `attempt_id` |
| `coding_delivery_schedule_outbox` | Workspace-to-registry delivery intents | `delivery_id` |

The registry schedule changes from task identity to attempt identity. A schedule
row stores `attempt_id`; its status is scheduling state only and does not
duplicate result quality. Delivery scheduling uses `delivery_id`, not `task_id`.
Workspace outbox rows bridge the existing database boundary and make schedule
materialization repairable without pretending both stores share a transaction.

Foreign keys enforce:

- attempt belongs to one logical task;
- continuation points to an earlier attempt of the same task;
- each attempt has one permission snapshot and one task spec;
- attempt inputs are append-only and waiting replies point to the active prompt;
- every execution run belongs to one attempt;
- at most one immutable result belongs to a completed attempt;
- references point only to completed immutable results; and
- delivery points to the attempt and optionally its result.

Application checks additionally enforce digests, same-task continuation,
terminal immutability, authority equality across runs, and public-path policy.

## 14. Legacy migration

Migration is additive, idempotent, and non-destructive. It never deletes legacy
rows until a later compatibility-removal release.

### 14.1 Deterministic identity mapping

For a legacy row with `task_id = T`:

- logical task ID remains `T`;
- initial attempt ID is `T:attempt:1`;
- permission snapshot ID is `T:attempt:1:authority`;
- task spec ID is `T:attempt:1:spec`;
- the legacy request becomes attempt input ordinal 1 with kind `initial`;
- legacy runtime runs become execution runs ordered by creation time, using a
  deterministic digest-based ID if no independent VoxLoom run ID exists;
- completed result ID is `T:attempt:1:result`;
- legacy message effects become deterministic delivery IDs keyed by message
  kind.

Deterministic IDs make interrupted backfill safe to replay.

### 14.2 Status mapping

| Legacy status | New attempt state | Result mapping |
| --- | --- | --- |
| `queued` | `queued` | none |
| `running`, `cancelling` | recovered as `running`, then reconciled with executor | none |
| `waiting` | `waiting_user` only if an explicit prompt/anchor can be reconstructed; otherwise `failed` | none |
| `partial` with usable non-empty answer | `completed` | `with_gaps`; derive gaps from missing-evidence/error metadata |
| `partial` without usable answer | `failed` | none |
| `completed` | `completed` | `complete`, unless legacy evidence declares gaps |
| `failed` | `failed` | none; preserve diagnostics |
| `cancelled` | `cancelled` | none |

Legacy `partial` is never migrated to a resumable lifecycle state merely
because its name was `partial`. A migration classifier must prove an explicit
waiting prompt before assigning `waiting_user`.

### 14.3 Legacy retries

Existing task events are inspected for `operator.retry` and
`operator.activation_resend`:

- a semantic operator retry becomes another immutable attempt when its boundary
  can be reconstructed;
- a pure activation resend/runtime replacement becomes another execution run in
  the same attempt;
- when reconstruction is ambiguous, preserve the full event/run audit under the
  initial attempt and mark a migration gap rather than inventing authority.

### 14.4 Compatibility period

Rollout uses dual read, not indefinite dual write:

1. add new tables and backfill in one transactional migration;
2. verify row counts, digests, terminal classifications, foreign keys, and
   delivery receipts;
3. switch admission and execution writes to the new model;
4. expose a temporary legacy `CodingTaskRecord` read projection for unchanged
   admin/UI call sites;
5. switch router, scheduler, notification, feedback, and admin surfaces to new
   identities;
6. stop reading legacy tables after live verification; and
7. remove legacy tables and `partial` types in a later schema version.

No migration should clear existing result text, event history, Runtime IDs,
provider receipts, or feedback.

## 15. Routing algorithm

```ts
function routeCodingMessage(input: InboundMessage): CodingRoute {
  const anchor = resolveSignedTaskAnchor(input);

  if (anchor?.kind === "waiting_reply") {
    return resumeWaitingAttempt(anchor.attemptId, input);
  }

  if (anchor?.kind === "continue" || anchor?.kind === "retry") {
    return createAttempt({
      taskId: anchor.taskId,
      continuesAttemptId: anchor.attemptId,
      references: completedResultOf(anchor.attemptId),
      request: input,
      reauthorize: true,
    });
  }

  const selectedReferences = resolveExplicitOrConfirmedResultReferences(input);
  return createLogicalTaskAndFirstAttempt({
    request: input,
    references: selectedReferences,
    reauthorize: true,
  });
}
```

Semantic retrieval may rank candidate results for the main Agent, but only
explicitly selected/confirmed results become durable reference edges. It cannot
return a continuation decision.

## 16. Invariants

1. Lifecycle, result quality, lineage, permission, execution generation, and
   delivery are separate fields on separate records.
2. No terminal attempt transitions to a non-terminal state.
3. Every completed attempt has exactly one immutable result.
4. `with_gaps` is completed and referenceable; `gaps` is non-empty.
5. Every new attempt has a freshly validated permission snapshot.
6. References never contain or imply authority.
7. Every execution run's authority digest equals its attempt snapshot digest.
8. Mechanical restart changes run generation, not attempt or task spec.
9. Explicit continue/retry changes attempt identity and reauthorizes.
10. Topic similarity never sets continuation or resumes an old session.
11. Only an anchored waiting response resumes the same attempt.
12. Waiting replies append attempt input; they never rewrite a task spec.
13. Delivery failure never changes attempt state or result quality.
14. Workspace outbox reconciliation makes cross-database scheduling durable.
15. Aerie receives one bounded task spec, not raw conversation history.
16. Public projections contain no absolute repository/worktree paths or
    secrets.
17. Feedback points to attempt/delivery and, when present, immutable result
    identity—not mutable task text.

## 17. Required tests

### 17.1 Model and persistence

- terminal attempts reject mutation/requeue;
- result records reject updates and digest mismatches;
- `with_gaps` requires non-empty gaps;
- continuation rejects cross-task parent attempts;
- reference insertion rejects non-completed or digest-mismatched results;
- execution run rejects an authority digest mismatch;
- migration can be interrupted and replayed without duplicates;
- workspace admission can commit before registry scheduling and startup
  reconciliation creates exactly one attempt schedule.

### 17.2 Routing

- ordinary related code question creates a new logical task with a reference;
- same repository/file/symbol and close timing do not create continuation;
- signed continue/retry creates a new attempt and new permission snapshot;
- an anchored waiting reply resumes the same attempt;
- a waiting reply appends an input without modifying the task-spec digest;
- an expired or invalid permission snapshot prevents same-attempt resumption;
- an unanchored “继续” asks clarification or creates new work, never resumes;
- a waiting reply after expiry creates a new authorized attempt.

### 17.3 Execution and recovery

- lease loss/runtime crash creates or reconnects a run within the same attempt;
- replacement run keeps identical task spec and authority digests;
- adapter attempts to request write for a read-only snapshot fail before launch;
- legacy Runtime and Aerie adapters both honor `requiresWrite`, existing run
  identity, and activation-resend semantics;
- concurrent read-only attempts run; write attempts get isolated worktrees.

### 17.4 Quality and delivery

- useful answer missing one evidence obligation becomes completed/with-gaps;
- empty or unusable output becomes failed;
- quality evaluator cannot write lifecycle status;
- completion delivery can retry/dead-letter while attempt remains completed;
- group/direct fallback remains idempotent;
- feedback resolves to result and delivery IDs;
- comments or commits render from result artifacts;
- public projections and references pass the absolute-path/secret firewall.

### 17.5 Migration

- representative legacy rows for every status map as specified;
- usable legacy partial is referenceable after migration;
- empty legacy partial is failed, not waiting;
- legacy retry and activation-resend histories preserve their audit trail;
- legacy notifications/message effects preserve provider receipts and content
  digests;
- compatibility projection matches existing admin/UI expectations.

## 18. Rollout and observability

### Phase 1: schema and compatibility

Add types, tables, backfill, invariant checks, and legacy read projection behind
a disabled feature flag. Emit migration metrics without changing routing.

### Phase 2: new admission and result reducer

Write new tasks/attempts/specs/snapshots, reduce Aerie outcomes into the new
result model, and keep current Channel rendering through the compatibility
projection.

### Phase 3: lineage and anchored actions

Switch follow-up routing, continue/retry buttons, waiting prompts, admin retry,
and context projection to explicit attempt/result identities.

### Phase 4: durable delivery and feedback IDs

Move completion scheduling to `deliveryId`, link feedback to immutable results,
and verify group/direct fallback and closure artifacts.

### Phase 5: remove `partial`

Stop compatibility reads, remove legacy mutable retry paths, remove `partial`
from VoxLoom domain types and UI, and retain only executor-observation parsing
needed to translate older Aerie protocol versions at the adapter boundary.

Required metrics/log fields include `taskId`, `attemptId`, `runId`, `resultId`,
`deliveryId`, task/attempt/run status, quality, generation, continuation source,
reference count, authority digest prefix, delivery state, and migration class.
Logs and metrics never contain source text, credentials, or filesystem roots.

## 19. External implementation evidence

These systems are design evidence, not dependencies and not contracts that
VoxLoom copies wholesale.

### OpenClaw

Inspected at commit
[`b6ae939736657c100f465e0e7ab9506d2340142a`](https://github.com/openclaw/openclaw/tree/b6ae939736657c100f465e0e7ab9506d2340142a).

Useful patterns:

- detached task lifecycle excludes output quality and delivery state;
- a stable task owner survives physical run replacement;
- background child sessions retain explicit requester/owner lineage;
- queue admission and completion delivery use durable records and generations;
- child execution inherits constrained permission policy rather than widening it.

Relevant source:

- [`src/tasks/task-registry.types.ts`](https://github.com/openclaw/openclaw/blob/b6ae939736657c100f465e0e7ab9506d2340142a/src/tasks/task-registry.types.ts)
- [`src/tasks/detached-task-runtime-contract.ts`](https://github.com/openclaw/openclaw/blob/b6ae939736657c100f465e0e7ab9506d2340142a/src/tasks/detached-task-runtime-contract.ts)
- [`src/agents/subagents/registry/subagent-registry.types.ts`](https://github.com/openclaw/openclaw/blob/b6ae939736657c100f465e0e7ab9506d2340142a/src/agents/subagents/registry/subagent-registry.types.ts)
- [`src/agents/subagents/completion/subagent-completion-admission.store.ts`](https://github.com/openclaw/openclaw/blob/b6ae939736657c100f465e0e7ab9506d2340142a/src/agents/subagents/completion/subagent-completion-admission.store.ts)
- [`src/agents/subagents/completion/subagent-completion-delivery.ts`](https://github.com/openclaw/openclaw/blob/b6ae939736657c100f465e0e7ab9506d2340142a/src/agents/subagents/completion/subagent-completion-delivery.ts)
- [`src/agents/subagents/spawn/subagent-initial-user-message.ts`](https://github.com/openclaw/openclaw/blob/b6ae939736657c100f465e0e7ab9506d2340142a/src/agents/subagents/spawn/subagent-initial-user-message.ts)
- [`src/agents/subagents/registry/subagent-registry-run-recovery.ts`](https://github.com/openclaw/openclaw/blob/b6ae939736657c100f465e0e7ab9506d2340142a/src/agents/subagents/registry/subagent-registry-run-recovery.ts)

OpenClaw does not provide VoxLoom's structured result-quality/reference graph,
so it is not sufficient as the complete model.

### Hermes Agent

Inspected at commit
[`60a4442826ee063bf39aa26ebac2af0f347cfce0`](https://github.com/NousResearch/hermes-agent/tree/60a4442826ee063bf39aa26ebac2af0f347cfce0).

Useful patterns:

- delegated work uses a fresh child session with explicit parent lineage;
- the child receives a self-contained goal/context rather than owning parent
  conversation memory;
- async completion re-enters the parent as a new self-contained turn containing
  goal, context, model, status, and result;
- child tools are constrained by parent policy and dangerous operations fail
  closed.

Relevant source:

- [`tools/async_delegation.py`](https://github.com/NousResearch/hermes-agent/blob/60a4442826ee063bf39aa26ebac2af0f347cfce0/tools/async_delegation.py)
- [`tools/delegate_tool.py`](https://github.com/NousResearch/hermes-agent/blob/60a4442826ee063bf39aa26ebac2af0f347cfce0/tools/delegate_tool.py)
- [`hermes_state.py`](https://github.com/NousResearch/hermes-agent/blob/60a4442826ee063bf39aa26ebac2af0f347cfce0/hermes_state.py)
- [`hermes_state_common.py`](https://github.com/NousResearch/hermes-agent/blob/60a4442826ee063bf39aa26ebac2af0f347cfce0/hermes_state_common.py)

Hermes' ordinary background runner can remain process-local, so VoxLoom keeps
FlyClaw/Aerie durability rather than adopting that lifecycle directly.

## 20. Rejected alternatives

### Keep `partial`, reinterpret it more carefully

Rejected because one label would still control lifecycle, quality, resumption,
and delivery. The next stricter gate would recreate the same ambiguity.

### Mutate the same task row on retry

Rejected because it erases stable result identity, changes the meaning of old
notifications, and encourages permission/session inheritance.

### Automatically continue by semantic similarity

Rejected because similarity is neither user intent nor authorization. It is
unsafe in long conversations and becomes less predictable as memory improves.

### Put full chat history into Aerie

Rejected because it makes Aerie a second memory owner, leaks unrelated context,
weakens task reproducibility, and makes implicit lineage unavoidable.

### Store quality on the attempt lifecycle

Rejected because quality describes a result, not whether work is currently
running. Only completed attempts have result quality.

### Treat delivery success as completion

Rejected because provider availability is independent of whether execution
produced a valid result. Delivery is a retryable outbox effect.

## 21. Acceptance criteria

1. No persisted task/attempt lifecycle uses `partial` after migration.
2. A source-grounding gate can produce `completed + with_gaps` without
   scheduling more execution.
3. A new question about earlier code creates a new task that references an
   immutable result; it does not resume the earlier runtime session.
4. Explicit retry/continue creates a new attempt, revalidates permissions, and
   preserves every older attempt and result.
5. A Runtime/Aerie crash can replace a physical run without changing task spec
   or authority.
6. A read-only attempt cannot acquire write authority through reference,
   retry, resume, adapter defaults, or run replacement.
7. The main Agent retains the request, acknowledgement, result projection, and
   feedback in one stable conversation session across installation revisions.
8. Aerie receives one bounded task spec and never owns long-term conversation
   memory or lineage decisions.
9. Completion delivery and feedback remain durable/idempotent and point to
   immutable attempt/result identities.
10. Existing tasks, runs, events, result text, provider receipts, and feedback
    survive migration and remain auditable.
11. Read-only closure contains grounded findings/comments; write closure
    contains the requested patch/commit/PR plus verification.
12. No acknowledgement, result, reference, feedback hint, or provider card
    exposes an absolute repository/worktree path or secret.

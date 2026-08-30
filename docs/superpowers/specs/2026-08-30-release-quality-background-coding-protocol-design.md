# Release-Quality Background Coding Protocol and Event Model

**Author:** VoxLoom engineering

**Date:** 2026-08-30

**Status:** Approved by the user on 2026-08-30

**Scope:** Background coding-task acknowledgement, Aerie execution protocol,
event-sourced lifecycle, exactly-once-visible delivery, provider replies,
terminal result cards, feedback closure, recovery, telemetry, and release gates.

This specification converges and amends:

- `2026-08-27-coding-task-admission-and-execution-mode-design.md`;
- `2026-08-29-voxloom-aerie-coding-executor-design.md`;
- `2026-08-30-background-coding-feedback-closure-design.md`; and
- `2026-08-30-durable-coding-task-attempt-result-design.md`.

Where those documents allow a streaming acknowledgement, more than one
notification sender, mutable terminal task state, an Aerie-owned Channel
delivery receipt, or state that cannot be reconstructed from events, this
document wins.

## 1. Decision summary

VoxLoom adopts protocol convergence now and an event-sourced state model from
the first release of the converged protocol.

For a background Coding Task, the public interaction is fixed:

1. VoxLoom sends one finalized, readable acknowledgement as a native reply to
   the user's original message. It contains the understood intention, task
   breakdown, and notice that the task was dispatched to the background.
2. No loading card, second acknowledgement, ellipsis-only card, or public
   progress stream remains open while Aerie works.
3. VoxLoom sends one terminal result as another reply to the same original
   message. A successful result uses a meaningful result card with feedback
   actions. Failure, cancellation, and waiting-for-user are also finalized and
   readable.

The main Agent owns conversation memory, task lineage, authority, provider
delivery, and feedback. Aerie executes exactly one supplied `CodingTaskSpec`
and returns a versioned execution result. Aerie does not decide whether a
DingTalk or Feishu message was delivered.

Lifecycle, result quality, lineage, execution generation, and delivery are
orthogonal. A useful answer with known gaps is `completed` with quality
`with_gaps`; it is never kept alive or converted to failure merely because a
quality obligation is missing.

All new protocol state is derived from an immutable domain event stream.
Operational tables, admin views, schedules, delivery queues, telemetry, and
conversation context are projections. Critical projections may be updated in
the same database transaction as event append for low-latency operation, but
they are disposable and must pass deterministic rebuild verification.

## 2. Why the current behavior is not release quality

The observed failures expose four boundary defects rather than one card bug:

1. two independently scheduled acceptance-delivery paths can race and create
   two visible cards for one task;
2. an old or incompatible provider template accepts the API request but renders
   only a loading skeleton, so transport success is not presentation success;
3. Aerie and VoxLoom disagree on what constitutes a successful terminal
   execution receipt, allowing a successful child run to become a failed outer
   task; and
4. validation can throw before the terminal child result is durably settled,
   leaving the execution record `running` even though the process ended.

Local patches can hide each symptom, but they do not establish one owner for
state or one protocol at each boundary. The converged design makes those
ownership rules explicit and testable.

## 3. Product contract

### 3.1 Admission and acknowledgement

After coding intent and current authority are resolved, admission atomically
records the task, first attempt, permission snapshot, task specification,
execution request, and acknowledgement request. The user-facing acknowledgement
is a finalized reply:

```text
收到，已交给后台 Coding Agent 处理。

我的理解：<bounded intention>

任务拆分：
1. <step>
2. <step>
...

完成后我会回复你最初的这条消息。
```

Rules:

- the message is one-shot text or a finalized non-streaming provider message;
- it uses the provider's native reply/reference capability when available;
- `sourceMessageId` remains the durable anchor even if the provider cannot
  render a native quoted reply;
- fallback presentation never repeats the full user prompt;
- public content never contains repository roots, worktree roots, credentials,
  capability details, or private execution identifiers;
- background work starts independently of acknowledgement delivery retries; and
- admission and reply deduplicate by the inbound provider message identity.

The acknowledgement is not a mutable progress surface. Aerie events never
update it.

### 3.2 Background execution

The source conversation lane is released after durable admission. The user may
continue chatting while the scheduler claims the attempt. Ordinary later
messages create new tasks by default; they do not silently resume a prior run.

No public progress message is required for the release contract. Internal
progress remains observable through events, projections, metrics, and the admin
console. A future explicit progress view may consume those events without
changing acknowledgement or result delivery semantics.

### 3.3 Terminal delivery

Every terminal outcome creates one terminal delivery request anchored to the
same original user message:

- `completed`: meaningful title, substantive result body, evidence/artifact
  closure, known gaps, and feedback actions;
- `failed`: concise reason, any safe diagnostic context, and an explicit retry
  action when retry is valid;
- `cancelled`: finalized cancellation confirmation; and
- `waiting_user`: one concrete question with an attempt-specific signed reply
  anchor.

A provider adapter may render a card or plain text according to verified
capabilities. It must never emit an unrendered template, blank title, body in a
footer field, or an indefinite loading state.

Both acknowledgement and terminal result reply to the original message rather
than chaining the result to the acknowledgement. This keeps closure stable if
the acknowledgement is delayed, hidden, or lost by the provider.

## 4. Domain identities and ownership

```text
Conversation
  -> LogicalCodingTask
       -> CodingTaskAttempt
            -> CodingExecutionRun
            -> CodingTaskResult
            -> AcceptanceDelivery
            -> TerminalDelivery
                 -> ResponseFeedback
```

| Identity | Owner | Meaning |
| --- | --- | --- |
| Conversation | Main Agent | Long-lived user memory and source-message anchors |
| Logical task | Intake | One user intention |
| Attempt | Task service | One explicit authorization to pursue the intention |
| Execution run | Aerie adapter | One physical executor generation |
| Result | Result reducer | Immutable usable terminal outcome |
| Delivery | Delivery service | One provider-visible effect |
| Feedback | Feedback service | One actor's auditable response to one result delivery |

The main Agent decides references versus explicit continuation and creates a
fresh permission snapshot for every attempt. Aerie cannot choose lineage,
search unbounded conversation history, widen authority, or send Channel
messages.

## 5. Event-sourced state model

### 5.1 Source of truth

The append-only event store is authoritative for all new-protocol domain state.
Mutable task, attempt, run, result-rollup, delivery, feedback-rollup, registry
schedule, and admin tables are projections.

```ts
interface DomainEventEnvelope<T> {
  eventId: string;
  globalPosition: number;
  aggregateType: "coding_task" | "coding_attempt" | "coding_delivery" | "coding_feedback";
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
```

Required properties:

- `(aggregateType, aggregateId, aggregateSequence)` is unique;
- `eventId` is globally unique;
- command idempotency is enforced for every externally repeatable command;
- appends use expected aggregate sequence and fail on concurrency conflict;
- event payloads are immutable and schema-versioned;
- old payloads are read through explicit upcasters, never rewritten in place;
- telemetry-safe metadata excludes raw prompts, secrets, tokens, and absolute
  filesystem paths; and
- sensitive immutable content is referenced by ID and digest and follows its
  own retention/encryption policy.

### 5.2 Commands and events

Representative commands emit the following events:

| Command | Events |
| --- | --- |
| Admit coding request | `CodingTaskAdmitted`, `CodingAttemptCreated`, `CodingAttemptQueued`, `AcceptanceDeliveryRequested` |
| Claim execution | `CodingRunStarted` |
| Observe Aerie terminal envelope | `CodingRunTerminalObserved` |
| Publish usable result | `CodingResultPublished`, `CodingAttemptCompleted`, `TerminalDeliveryRequested` |
| Publish unusable failure | `CodingAttemptFailed`, `TerminalDeliveryRequested` |
| Ask for input | `CodingWaitingPromptCreated`, `CodingAttemptWaitingForUser`, `TerminalDeliveryRequested` |
| Cancel | `CodingCancellationRequested`, `CodingRunCancelled`, `CodingAttemptCancelled`, `TerminalDeliveryRequested` |
| Deliver message | `CodingDeliveryStarted`, `CodingDeliverySucceeded` or `CodingDeliveryFailed` |
| Record reaction/comment | `CodingFeedbackRecorded`, optionally `CodingFeedbackCurrentReactionChanged` |
| Explicit retry/continue | new attempt events with `continuesAttemptId` and a new permission snapshot |

The event naming is domain-oriented. Raw provider callbacks and Aerie JSONL
records may be retained in bounded diagnostic storage, but do not become the
domain protocol automatically.

### 5.3 Projection rules

Each projector records its last applied `globalPosition`. Projectors must be:

- deterministic;
- idempotent by event ID/position;
- independently rebuildable;
- able to resume after interruption; and
- versioned when their output schema changes.

Critical command-path projections may be applied synchronously in the same
SQLite transaction as the event append. This is an optimization, not a second
source of truth. A release verification command must be able to build fresh
shadow projections from position zero and compare canonical digests with the
live projections.

The global registry scheduler is a projection across workspace event streams.
Its lease and wake-up data are disposable operational state. Stable attempt and
delivery IDs ensure rebuilding the registry projection cannot create duplicate
execution or visible delivery.

### 5.4 Delivery replay safety

Rebuilding a delivery projection must not replay an already completed external
side effect. The event stream therefore retains:

- stable `deliveryId` and provider idempotency key;
- requested content digest and reply anchor;
- every delivery attempt number;
- provider receipt or normalized provider message ID; and
- terminal delivery success or permanent-failure event.

The sender claims only a delivery whose reconstructed state is pending or
retryable. A delivered state never sends again. An ambiguous transport timeout
first performs provider reconciliation when supported; otherwise it retries
with the same provider idempotency key.

## 6. Lifecycle, quality, lineage, and delivery

Attempt lifecycle is limited to:

```text
queued -> running -> completed
                  -> failed
                  -> waiting_user -> running
                  -> cancelled

queued -> cancelled
waiting_user -> cancelled
```

Rules:

1. `completed`, `failed`, and `cancelled` are terminal and immutable.
2. A completed attempt has one immutable result with quality `complete` or
   `with_gaps`.
3. `with_gaps` requires a usable result and non-empty structured gaps.
4. A failed attempt has no referenceable result, although diagnostic events
   remain available to operators.
5. Quality evaluation emits result facts and gaps; it cannot emit lifecycle
   transitions directly.
6. Delivery state never changes attempt lifecycle or result quality.
7. A related follow-up creates a new logical task plus result references.
8. Only an explicit continue/retry action creates a new attempt linked by
   `continuesAttemptId`.
9. Every new attempt receives a new permission snapshot.
10. References transfer facts, evidence, artifacts, and gaps—never authority.

## 7. Aerie execution contract

VoxLoom passes one bounded specification:

```ts
interface CodingTaskSpecV1 {
  schemaVersion: "voxloom.coding-task-spec.v1";
  taskId: string;
  attemptId: string;
  goal: string;
  constraints: string[];
  acceptanceCriteria: string[];
  referencedResults: Array<{
    resultId: string;
    digest: string;
    summary: string;
    facts: string[];
    evidence: Array<Record<string, unknown>>;
    artifacts: Array<Record<string, unknown>>;
    gaps: string[];
  }>;
  permissionSnapshotId: string;
  accessMode: "read_only" | "controlled_write";
  requestedOutputs: Array<"answer" | "comments" | "patch" | "commit" | "pr">;
}
```

Private workspace resolution happens after snapshot validation. Absolute paths
never appear in the portable task spec or public output.

Aerie returns exactly one versioned terminal envelope:

```ts
interface AerieCodingResultV1 {
  schemaVersion: "aerie.coding-result.v1";
  runId: string;
  status: "completed" | "failed" | "waiting_user" | "cancelled";
  summary: string;
  details: string;
  proposedQuality: "complete" | "with_gaps" | null;
  facts: string[];
  evidence: Array<Record<string, unknown>>;
  artifacts: Array<Record<string, unknown>>;
  gaps: string[];
  waitingQuestion: string | null;
  error: { code: string; message: string; retryable: boolean } | null;
}
```

Contract rules:

- status values are exact; empty status is invalid rather than an alias for
  success;
- CLI exit code and terminal envelope are generated from the same result;
- VoxLoom first records `CodingRunTerminalObserved`, including a digest and safe
  terminal payload, then reduces it into attempt/result events;
- validation failure cannot leave a previously observed child run as running;
- a substantive answer with missing evidence reduces to completed/with-gaps;
- no usable answer reduces to failed;
- Channel delivery receipts are absent from the Aerie contract; and
- contract fixtures are shared between the Aerie and VoxLoom repositories and
  run in both release pipelines.

## 8. Delivery architecture

There is one delivery command service and one delivery scheduler. Legacy
message-effect and notification tables may be read during migration but cannot
independently call a provider for new-protocol tasks.

The delivery identity is stable:

```text
deliveryId = digest(attemptId, stage, channel, conversationId, sourceMessageId)
```

`stage` is `acceptance` or `terminal`. Provider adapters receive the same stable
idempotency key on every retry.

Presentation capability is separate from transport capability:

- a provider API success proves only transport acceptance;
- a card template is eligible only after a live render probe validates title,
  body, terminal state, reply anchoring, and feedback actions;
- template revision/digest is included in the provider capability snapshot;
- capability failure chooses plain text before sending; and
- no delivery path starts a streaming card for background work.

## 9. Result presentation and feedback closure

Terminal result presentation contains:

1. a derived, meaningful title;
2. conclusion or delivery summary;
3. key findings or changes;
4. verification evidence;
5. known gaps;
6. commit, pull request, report, or grounded comment artifacts; and
7. compact positive, negative, and optional comment actions.

Read-only tasks close with grounded findings/comments. Controlled-write tasks
close with a commit or pull request plus verification unless the accepted task
explicitly requested another artifact. If a task correctly concludes that no
change is required, it records that conclusion and its evidence rather than
inventing a commit.

Feedback callbacks are normalized and deduplicated by provider event ID.
Events retain the full audit trail; a projection maintains the actor's current
reaction. Positive feedback becomes a candidate hint linked to the immutable
result digest. It is not automatically promoted to factual memory or
permission. Negative feedback and comments remain quality inputs for later
analysis and explicit follow-up.

## 10. Conversation memory and privacy

The main Agent retains, in chronological order:

- the original inbound user message with the user as actor;
- the finalized acknowledgement;
- the terminal result projection or terminal failure/cancellation;
- feedback associated with that result; and
- explicit reference and continuation edges.

Installation revision is metadata, not part of the conversation session
identity. A configuration change therefore cannot silently create a new memory
island.

Aerie transcripts, tool output, raw repository paths, worktree paths, private
reasoning, and provider secrets are not copied into conversation memory.
Public sanitization runs before event payloads enter any public-result or
delivery projection.

## 11. Recovery and timeout behavior

- Inbound provider retries deduplicate before admission by stable provider
  message identity.
- Model routing and brief generation run outside the provider webhook lifetime;
  no fixed 2.5-second model deadline is part of the product contract.
- Time budgets are configurable and include explicit cancellation and durable
  settlement margin.
- Acknowledgement delivery failure retries independently and does not stop a
  valid execution request.
- Execution lease loss reconstructs attempt/run state from events before
  reconnecting or creating a replacement run generation.
- Aerie process exit always emits or is normalized into a terminal run event.
- Terminal result delivery failure leaves the attempt completed and only the
  delivery pending/retryable.
- Startup rebuilds or catches up projections before schedulers begin claiming
  work.
- Projector failure stops the affected consumer and exposes lag; it never skips
  an event silently.

## 12. Telemetry contract

Telemetry is derived from the same domain events, not from ad hoc status-table
sampling. Required dimensions include:

- correlation, task, attempt, run, result, and delivery identities;
- event type/schema version and projection lag;
- route and access mode;
- queue, execution, result-reduction, and provider-delivery latency;
- terminal lifecycle and result quality;
- retry, replacement generation, cancellation, dead-letter, and recovery
  reason codes;
- provider, template revision, presentation mode, and reply-anchor support;
- result gap categories and artifact kinds; and
- feedback reaction and comment presence without raw comment text in metrics.

Raw user text, result bodies, credentials, and local paths are never metric
labels. High-cardinality IDs remain in traces/log events and are sampled or
retained according to policy. Aggregate dashboards read projections; incident
reconstruction follows correlation and causation IDs through the event stream.

## 13. Migration and compatibility

Migration is additive and restartable:

1. introduce the versioned event store, immutable content records, projection
   checkpoints, and shadow projections;
2. translate existing task/attempt/result/delivery history into deterministic
   import events without deleting legacy rows;
3. verify import counts, terminal classification, digests, provider receipts,
   and public-path sanitization;
4. enable event-first command handling for a canary Agent;
5. allow legacy admin/UI consumers to read compatibility projections;
6. disable every legacy sender for new-protocol tasks before enabling the new
   delivery scheduler;
7. rebuild shadow projections from the event stream and compare them with live
   projections; and
8. remove legacy mutation paths and `partial` only after live-channel gates pass.

Historical ambiguity is represented as an import gap, never invented lineage
or authority. Existing useful `partial` answers import as completed/with-gaps;
empty outcomes import as failed.

## 14. Release gates

### 14.1 Automated contract and invariant gates

- Aerie and VoxLoom pass identical terminal-envelope fixtures.
- Every terminal observation settles its execution run durably.
- Useful missing-evidence output becomes completed/with-gaps.
- No terminal attempt can transition back to a non-terminal state.
- Duplicate inbound commands produce no duplicate task or delivery.
- Only one new-protocol sender can claim a delivery.
- Delivery failure cannot change attempt lifecycle or result quality.
- Projection rebuild from position zero matches live canonical digests.
- Interrupted projection rebuild resumes without duplicate effects.
- All public projections pass absolute-path and secret scanning.

### 14.2 Fault-injection gates

Restart or interrupt the service after each of:

1. inbound event acceptance;
2. task admission event append;
3. acknowledgement provider call before receipt persistence;
4. Aerie process start before run acceptance;
5. terminal Aerie output before result reduction;
6. result publication before terminal delivery scheduling;
7. terminal provider call before receipt persistence; and
8. feedback callback acceptance before projection update.

After recovery there must be one attempt, one settled run generation or an
explicit replacement, one visible acknowledgement, one visible terminal
result, and no stranded running state.

### 14.3 Live DingTalk and Feishu gates

For both providers, a release candidate must prove:

- one readable acknowledgement replying to the original question;
- no loading/ellipsis card and no duplicate acknowledgement;
- one readable terminal result replying to the same original question;
- meaningful title and body, with plain-text fallback tested;
- feedback action persistence and idempotent reaction replacement;
- restart recovery during acknowledgement and terminal delivery;
- provider template revision/digest recorded in telemetry; and
- no public absolute path or private runtime metadata.

### 14.4 Operational gate

The canary dashboard must show no unexplained projection lag, stranded
attempts, duplicate visible deliveries, new dead letters, or event/projection
digest divergence. Deployment records the VoxLoom, Runtime, and Aerie contract
revisions and provides a tested rollback to the previous protocol flag.

## 15. Delivery phases

### Phase 1: event foundation and protocol types

Add the event store, immutable terminal observation/result content, projection
framework, event schemas/upcasters, Aerie result contract, and rebuild verifier.
Import existing data into shadow projections without changing production
delivery.

### Phase 2: event-first task and Aerie lifecycle

Move admission, attempt/run settlement, result reduction, cancellation, and
explicit retry/continue to commands that append events. Remove the Aerie versus
VoxLoom success-receipt ambiguity and eliminate stranded run state.

### Phase 3: single delivery owner and reply UX

Disable competing legacy senders for new-protocol tasks. Ship finalized native
reply acknowledgement, terminal reply/card, provider idempotency,
template-capability validation, and plain-text fallback.

### Phase 4: feedback, memory, and telemetry projections

Complete result-linked feedback, main-Agent context projection, event-derived
metrics/traces, projection-lag alerts, and admin incident timeline.

### Phase 5: migration, live gates, and cleanup

Run deterministic import, shadow rebuild comparison, fault injection, live
DingTalk/Feishu canaries, and deployment rollback drills. Remove legacy mutation
and sender paths only after all gates pass.

## 16. Non-negotiable invariants

1. One inbound provider message admits at most one logical task and first
   attempt.
2. One attempt produces at most one visible acknowledgement and one visible
   terminal delivery per target.
3. Both deliveries remain anchored to the original message.
4. Background acknowledgement is finalized and never used as a progress card.
5. The event stream is authoritative; mutable operational tables are
   rebuildable projections.
6. Lifecycle, quality, lineage, authority, execution generation, and delivery
   remain separate.
7. Aerie execution success is not Channel delivery success.
8. A useful result is never discarded because evidence is incomplete.
9. A terminal attempt is immutable; retry/continue creates a new authorized
   attempt.
10. No reference, event projection, card, message, or memory item exposes
    absolute repository/worktree paths or secrets.


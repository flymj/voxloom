# Coding task admission and execution modes

**Author:** VoxLoom engineering

**Date:** 2026-08-27

**Status:** Chat design approved; written specification awaiting review

**Scope:** Coding-task intent routing, structured task acknowledgement, Agent-level foreground/background execution, and completion delivery

## 1. Summary

VoxLoom will keep ordinary knowledge answers, read-only planning, reviews, and
diagnosis in the foreground conversation lane. A request that explicitly
requires code changes or another write-enabled coding deliverable becomes a
durable `CodingTask`.

Before accepting a coding task, VoxLoom will produce a bounded structured
`CodingTaskBrief`. The acknowledgement will restate the intended outcome,
show two to five preliminary steps, name the expected deliverables, and tell
the user how completion will be delivered. The acknowledgement is an
admission artifact, not the detailed implementation plan and not a source of
execution authority.

Each versioned Agent definition gains a `codingExecutionMode` property:

- `background` acknowledges the task, releases the conversation lane, and
  lets the durable scheduler execute it in an independent Runtime session;
- `foreground` uses the same durable task and execution engine, but the
  Dispatcher claims it immediately, streams safe public progress in the
  current message, and waits for the terminal result.

Existing Agents migrate to `background`, which preserves the current coding
task behavior. Existing assistant and read-only code-answer behavior is not
changed.

## 2. Current state

The repository already contains most of the asynchronous execution foundation:

- `IntakeRouter` calls Runtime intent preview and admits only write-required
  coding requests;
- `CodingTaskService` persists an immutable Agent, capability, repository, and
  knowledge snapshot before scheduling work;
- `CodingTaskScheduler` claims work durably with leases and supports restart
  recovery;
- `CodingTaskRunner` executes a write-enabled Runtime task and records Runtime
  run identities and integration results;
- `CodingNotificationScheduler` retries a terminal notification independently
  from task execution; and
- `Dispatcher` releases the foreground lane after sending a fixed generic
  coding acknowledgement.

The missing product behavior is a trustworthy task-admission artifact, an
Agent-level execution-mode choice, a foreground path that reuses the durable
task engine, deterministic message ordering, and the agreed dual completion
delivery for background work.

## 3. Goals

- Directly answer knowledge questions and read-only code questions in the
  existing foreground flow.
- Turn only explicit write-required code requests into `CodingTask` records.
- Replace the generic acknowledgement with a concise restatement and initial
  decomposition.
- Release the source conversation after a background acknowledgement so later
  messages are not blocked by a long coding task.
- Allow each versioned Agent to select background or foreground coding
  execution.
- Use the same durable task, Runtime authority, runner, cancellation, audit,
  and integration contracts for both modes.
- Recover either mode after a process restart without duplicating code effects,
  commits, or pull requests.
- For a background terminal result, post a short group summary attributed to
  the originator and send detailed results directly to the originator.
- Keep Channel credentials and provider-specific behavior outside Runtime.

## 4. Non-goals

- A general-purpose asynchronous Job abstraction for knowledge research,
  routine automation, or arbitrary tools.
- Turning read-only planning, review, repository inspection, or diagnosis into
  background work.
- Letting a model-generated task brief grant capabilities, select a repository,
  or widen limits.
- Exposing tool logs, chain-of-thought, private Runtime events, or provider
  secrets as foreground progress.
- Replacing the existing CodingTask scheduler with the proposed future unified
  Job/Run/Checkpoint scheduler.
- Requiring a structured terminal-result protocol in this slice. The current
  canonical `resultText`, `errorText`, verification narrative, and integration
  state remain the delivery source. A structured deliverable/result schema can
  be added later without changing task admission.

## 5. Product behavior

### 5.1 Routing

For every eligible group mention or direct message, VoxLoom performs the
existing installation, Agent, capability, Channel, and workspace validation,
then resolves intent.

```text
inbound message
  |
  +-- assistant conversation or read-only code work
  |     -> existing foreground assistant stream
  |
  +-- explicit write-required coding work
        -> prepare CodingTaskBrief
        -> persist CodingTask and message effects
        |
        +-- foreground -> claim this task now, stream, finalize source reply
        |
        +-- background -> finalize acknowledgement, release lane, scheduler runs
```

The current conservative authority rule remains normative: only a Runtime
intent decision selecting coding with `requiresWrite=true` may reach coding
task admission. A read-only plan, review, explanation, or diagnosis remains an
assistant response when the Agent grants `assistant`. A coding-only Agent may
continue to return its existing clarification when the request does not form a
coding task.

### 5.2 Background user experience

A successful background admission sends one finalized message in the source
conversation:

```text
收到，任务已进入后台。

我的理解：<brief.intention>

初步拆解：
1. <brief.steps[0]>
2. <brief.steps[1]>
...

预期交付：<brief.deliverables>

你可以继续聊天。完成后我会在群里提醒你，详细结果发到单聊。
```

The renderer adapts the last line for a direct source conversation to
"你可以继续聊天。完成后我会在这里发送详细结果。" It never promises a
group notification when no source group exists.

The Dispatcher considers the foreground turn complete after the task and its
acceptance delivery effect are durable. Delivery is attempted immediately but
a transient Channel failure does not keep the conversation lane occupied; the
message scheduler retries it.

The background Runtime session never updates the acknowledgement with tool
activity or intermediate reasoning. At terminal state:

1. the source group receives a short status, summary, and textual attribution
   for the originating user; and
2. the originating user receives a direct message containing the full result,
   commit or pull-request links present in the result, verification status, and
   any failure or conflict requiring attention.

For a task originating in a direct conversation, the direct terminal result is
the source conversation and no duplicate group effect exists.

### 5.3 Foreground user experience

Foreground coding still creates a durable `CodingTask`. The source streaming
message first presents the same task understanding and preliminary steps, then
receives only Runtime-approved public output projections. The Dispatcher waits
for the task to reach a terminal state and finalizes the current message with
the result.

Foreground mode deliberately occupies that conversation's serialized
foreground lane. It does not globally serialize other conversations or
background tasks.

If the foreground owner disappears, loses its task lease, or cannot reconcile
the source stream after restart, the normal scheduler reclaims the task. The
task's completion-delivery disposition changes to proactive delivery, and the
result follows the background group/direct notification behavior. Recovery
does not rerun an already accepted Runtime submission.

## 6. Agent configuration

Add the following versioned field:

```ts
export const codingExecutionModeSchema = z.enum(["background", "foreground"]);
export type CodingExecutionMode = z.infer<typeof codingExecutionModeSchema>;

interface AgentCreate {
  // existing fields
  codingExecutionMode: CodingExecutionMode;
}
```

Rules:

- the schema default is `background`;
- `agents` and `agent_revisions` both persist the value;
- every Agent mutation creates the same immutable revision snapshot as today;
- task admission copies the resolved value into the task snapshot;
- a later Agent edit affects only newly admitted tasks;
- the field is harmless when the Agent does not grant `coding`; capability
  checks remain the authority boundary; and
- API and JSON output always return the explicit value after migration.

Operator surfaces add:

```text
voxloom agent add ... --coding-execution-mode background|foreground
voxloom agent update ... --coding-execution-mode background|foreground
```

The administration console Agent form exposes a select labeled "编程任务执行"
with "后台执行（可继续聊天）" and "当前会话执行（等待完成）". Agent cards show
the selected behavior only when the Agent grants coding.

## 7. Task admission contract

### 7.1 Structured brief

```ts
interface CodingTaskBrief {
  schemaVersion: "voxloom.coding-task-brief.v1";
  intention: string;
  steps: string[];
  deliverables: string[];
  source: "model" | "fallback";
}

type CodingTaskPreparation =
  | { status: "ready"; brief: CodingTaskBrief }
  | { status: "clarification_required"; question: string };
```

Validation is strict:

- `intention`: non-empty, at most 500 Unicode characters;
- `steps`: two to five non-empty items, at most 240 characters each;
- `deliverables`: zero to five non-empty items, at most 200 characters each;
- `question`: one non-empty question, at most 500 characters; and
- unknown keys, markup control payloads, and additional prose are rejected.

The preparation input contains only the user request and non-secret display
metadata for the already authorized coding workspace. It does not read
repository content, run tools, choose authority, or reserve Runtime write
execution.

The first slice uses one internal hard deadline of 2.5 seconds. This is not an
operator setting. A timeout, Runtime failure, invalid shape, or invalid bounds
produces a deterministic fallback brief:

- `intention` is a safe, length-bounded rendering of the original request;
- `steps` are inspect current state, implement the requested change, run
  relevant verification, and summarize delivery;
- `deliverables` is empty unless the original request contains a directly
  recognized commit or pull-request deliverable; and
- `source` is `fallback`.

Fallback never blocks an otherwise valid coding task. A model preparation may
narrow a valid coding request to `clarification_required`, but it cannot turn a
non-coding request into a coding task or change execution authority.

### 7.2 Runtime boundary

Add a narrow Runtime host operation rather than overloading the public answer
stream:

```ts
interface CodingTaskPreparationPort {
  prepareCodingTask(input: {
    correlationId: string;
    message: string;
    workspaceDisplayName: string;
  }): Promise<CodingTaskPreparation>;
}
```

`TaskAdmissionService` owns the timeout, validation, fallback, and rendering.
`IntakeRouter` owns capability routing and calls this service only after the
existing intent decision and workspace checks allow a write-enabled task.

## 8. Persistence

### 8.1 Coding task snapshot

New tasks persist:

```ts
interface CodingTaskRecord {
  // existing fields
  executionMode: "background" | "foreground";
  taskBrief: CodingTaskBrief;
  taskBriefDigest: string;
  messageProtocolVersion: 2;
  completionDelivery:
    | "source_stream_pending"
    | "source_stream_delivered"
    | "proactive_required";
}
```

The Agent snapshot also includes `codingExecutionMode`. The brief digest uses
the same canonical JSON and SHA-256 conventions already used for request and
Agent snapshots.

Workspace schema migration adds columns with compatibility defaults:

- existing tasks receive `execution_mode='background'`;
- existing tasks receive `message_protocol_version=1` and remain on the
  legacy single-notification behavior;
- new tasks use protocol version 2;
- an empty compatibility brief is never rendered as a new acknowledgement for
  an old task; and
- existing queued or running tasks are not newly announced or duplicated.

### 8.2 Task message effects

Protocol-version-2 background tasks use independent durable effects.
Foreground tasks continue to use the source inbox's existing `MessageEffect`
while the source stream is owned; they create proactive completion effects
only if recovery can no longer finish that stream.

```ts
type CodingTaskMessageKind =
  | "acceptance"
  | "completion_group"
  | "completion_direct";

interface CodingTaskMessageEffect {
  taskId: string;
  kind: CodingTaskMessageKind;
  state: "pending" | "delivering" | "retry" | "delivered" | "failed";
  attemptCount: number;
  content: string;
  contentDigest: string;
  providerReceipt: string;
  lastError: string;
  revision: number;
  updatedAt: number;
}
```

The workspace database owns content and effect state. The global registry owns
only the minimal claimable schedule keyed by `(taskId, kind)` plus installation,
lease, attempt, and availability fields. This preserves the existing rule that
conversation and task content stays inside the installation workspace.

Background task creation and its initial acceptance effect occur in one
workspace transaction. A foreground task is created without a separate
acceptance effect because the source `MessageEffect` presents the brief.
Registry scheduling remains an idempotent second step, followed by the
existing startup reconciliation pattern. Stable task and effect identities
make callback replay and crash recovery idempotent.

`completion_group` and `completion_direct` are materialized for every
background task at terminal state. They are also materialized for a foreground
task only after its completion-delivery disposition becomes
`proactive_required`.

Legacy `coding_task_notifications` and its schedule continue to drain
protocol-version-1 tasks. They are not rewritten into the new dual-delivery
behavior because doing so could notify users again. Removal of the legacy path
is a later migration after doctor reports no nonterminal legacy effects.

## 9. Execution coordination

Both modes use one extracted execution coordinator around the current private
task-scheduler execution path:

```ts
interface CodingTaskExecutionCoordinator {
  executeClaimed(input: {
    schedule: CodingTaskScheduleRecord;
    installation: ConversationInstallation;
    task: CodingTaskRecord;
    onPublicOutput?: (event: RuntimeOutputEvent) => Promise<void>;
  }): Promise<void>;
}
```

The coordinator owns task transitions, heartbeat, cancellation observation,
stable Runtime submission, integration, terminal persistence, and notification
materialization. `CodingTaskScheduler` becomes one caller instead of owning a
second copy of this behavior.

The registry adds an atomic `admitCodingTaskSchedule` operation. Background
admission inserts or reconciles a normal queued schedule. Foreground admission
inserts and claims the schedule in the same registry transaction, recording
the foreground worker identity and lease before execution starts. This removes
the race in which the general scheduler could claim a foreground task between
schedule creation and a later specific claim. The general scheduler does not
claim a live foreground lease, but it may reclaim it after expiry.

If a crash leaves a foreground workspace task without its global schedule,
startup reconciliation changes `completionDelivery` to
`proactive_required`, creates a queued schedule, and lets the normal scheduler
recover it. It does not attempt to recreate a vanished source stream owner.

Only Runtime public output events may reach `onPublicOutput`. Tool input/output,
private events, hidden reasoning, child-agent internals, credentials, and raw
provider payloads remain excluded.

## 10. Delivery ordering

For a background task:

1. validate authority and workspace;
2. prepare or fall back to a `CodingTaskBrief`;
3. transactionally create the task and acceptance effect in the workspace;
4. idempotently create the task and acceptance schedules in the registry;
5. mark the source inbox complete and release its foreground lane;
6. attempt the acceptance effect immediately;
7. let the scheduler claim and execute the task independently;
8. persist terminal state and materialize group/direct completion effects; and
9. make completion effects claimable only after acceptance is `delivered` or
   permanently `failed`.

Execution does not wait for a healthy Channel. Completion delivery does wait
for the acceptance effect to become terminal so a fast task cannot produce a
completion message before its acknowledgement. A permanently failed
acknowledgement does not suppress the terminal result forever.

Group and direct completion are independent effects. One failure cannot change
the task result or prevent the other effect from completing. A group text
attribution must not be described as a native provider mention unless the
Channel adapter has a documented native-mention contract.

## 11. Failure and recovery behavior

- Intent-preview failure follows the current inbox retry path and never
  defaults to coding authority.
- A missing coding capability, disabled Agent, paused installation, or missing
  authorized workspace fails before task preparation or write execution.
- An essential ambiguity returns one clarification question and creates no
  task, schedule, or message effect.
- Brief timeout, malformed output, or model failure uses the deterministic
  fallback and continues admission.
- Task creation without a global schedule is repaired by startup
  reconciliation; a schedule without its workspace task remains non-executable
  and is retried or surfaced by doctor.
- Inbound callback replay finds the stable task and effects derived from the
  inbox identity and does not create duplicates.
- A foreground process crash leaves a durable lease and stable Runtime
  submission. After expiry the scheduler reclaims the task and changes
  completion delivery to `proactive_required`.
- A terminal task is never rerun to repair message delivery.
- Integration conflict remains visible and never force-applies code.
- Cancellation remains a task transition independent of message delivery.
- A completion effect failure records provider classification and retry state
  without changing terminal task status.

## 12. Component changes

| Area | Intended change |
| --- | --- |
| `src/domain.ts` | Add execution-mode schema and Agent field. |
| `src/storage/registry.ts` | Migrate Agent/revision fields; add atomic task-schedule admission and task-message schedules. |
| `src/runtime/runtime-host.ts` | Add the bounded task-preparation port and public-output forwarding needed by foreground coding. |
| `src/dispatch/intake-router.ts` | Keep authority routing; call task admission only for write-required coding. |
| `src/dispatch/task-admission-service.ts` | New bounded preparation, validation, fallback, and acknowledgement renderer. |
| `src/dispatch/dispatcher.ts` | Select execution mode, release background turns, and coordinate the foreground claim/stream. |
| `src/coding/task-model.ts` | Add mode, brief, message protocol, and delivery disposition fields. |
| `src/coding/task-service.ts` | Persist task/effects and reconcile missing schedules. |
| `src/coding/task-scheduler.ts` | Delegate claimed execution to the shared coordinator. |
| `src/coding/task-execution-coordinator.ts` | New extraction of transitions, heartbeat, cancellation, execution, integration, and terminal effects. |
| `src/coding/notification-service.ts` | Preserve protocol v1; schedule and send protocol-v2 acceptance/group/direct effects. |
| `src/workspaces/workspace-store.ts` | Migrate task fields and add multi-effect persistence. |
| `src/admin/*`, `src/cli.ts` | Expose and validate the Agent execution-mode property. |
| `tests/*` | Add admission, mode, recovery, ordering, migration, and dual-delivery coverage. |

The listed module names are design boundaries. During implementation, a small
existing module may absorb a responsibility when doing so preserves the same
interface and keeps the file understandable; the design does not authorize
unrelated refactoring.

## 13. Verification

### 13.1 Automated acceptance

- Knowledge conversation remains a foreground stream for both Agent modes.
- Read-only planning, review, diagnosis, and repository inspection create no
  CodingTask.
- A write-required request with `background` persists a task and brief, sends
  a finalized acknowledgement, completes the inbox, and leaves the task for
  the scheduler.
- The same request with `foreground` persists and specifically claims the task,
  streams only public output, and finalizes the source response.
- A later Agent mode update does not change an admitted task snapshot.
- Brief timeout, rejection, malformed JSON, excessive lengths, and unknown
  fields all follow the specified clarification or fallback behavior.
- Missing capability or workspace creates no task and no write session.
- Inbound replay creates neither a second task nor duplicate effects.
- Completion effects cannot become claimable before acceptance is terminal.
- Group and direct effects retry independently and do not rerun execution.
- Foreground lease expiry is reclaimed and switches to proactive delivery.
- Process restart, Runtime submission recovery, and notification restart do
  not duplicate edits, commits, pull requests, or messages.
- Protocol-version-1 task notifications retain their historical behavior.
- CLI, Admin API, console serialization, and Agent revision tests cover the new
  property and migration default.

### 13.2 Live Channel acceptance

At least one real DingTalk group run must record redacted evidence for:

1. a knowledge question answering in the current conversation;
2. a background coding request displaying its intent restatement and steps;
3. another message receiving a response while the coding task is active;
4. a short terminal group notification attributed to the originator;
5. a detailed direct result containing the real commit or pull-request link
   and verification status; and
6. replay/reconnect not producing a duplicate acknowledgement or terminal
   notification.

Provider SDK mocks and source tests do not substitute for this live gate.

## 14. Rollout

1. Add schemas, migrations, and read/write compatibility before routing any
   message through the new protocol. Existing Agents read explicitly as
   `background` after migration.
2. Add task preparation and background protocol-v2 admission while retaining
   the protocol-v1 notifier for existing tasks.
3. Extract the shared execution coordinator and add foreground specific claim
   and streaming.
4. Add dual terminal effects and ordering gates.
5. Expose CLI and administration-console configuration.
6. Run source, typecheck, compiled smoke, restart recovery, and the live
   DingTalk acceptance gate.

Each stage must leave old task records readable and must not rewrite delivered
notification history.

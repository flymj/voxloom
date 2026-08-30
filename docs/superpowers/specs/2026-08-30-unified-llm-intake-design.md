# Unified LLM Intake for Synchronous Answers and Coding Tasks

**Author:** VoxLoom engineering

**Date:** 2026-08-30

**Status:** Approved by the user on 2026-08-30

**Scope:** The first decision made for an inbound message handled by an Agent
that has both `assistant` and `coding` capabilities. This specification covers
semantic routing, task-brief generation, deterministic policy enforcement,
crash recovery, and routing telemetry. It does not change Aerie execution or
terminal result delivery.

This specification supersedes the keyword-based repository-question override
in VoxLoom intake. The background Coding Task protocol remains governed by
`2026-08-30-release-quality-background-coding-protocol-design.md`.

## 1. Decision summary

VoxLoom will make one bounded LLM call for intake. That call decides whether the
message should receive an answer now or become a Coding Task. When it chooses a
Coding Task, the same response must include the user-facing intention and task
breakdown needed for durable admission and acknowledgement.

The product flow becomes:

```text
inbound message
  -> one LLM intake decision
       -> sync_answer
            -> main Agent answers in the current conversation
       -> coding_task
            -> persist supplied intention and steps
            -> apply Agent execution-mode policy
            -> acknowledge and dispatch in the background, or run foreground
       -> clarification
            -> ask one bounded question; create no task
```

Semantic routing must not depend on a growing list of phrases such as
“implementation”, “architecture”, or “relationship”. Deterministic code remains
responsible for capability ceilings, workspace availability, write-authority
narrowing, schema validation, sanitization, idempotency, and failure safety. An
LLM decision can select work within granted authority; it cannot grant new
authority.

## 2. Current defect

The current dual-capability flow has two separate decision stages:

1. `resolveIntent` returns `assistant` or `coding`. The deployed call omits the
   Runtime's model-owned intent mode, so this preview uses a deterministic
   classifier rather than an LLM.
2. Only after the first stage selects `coding`, `prepareCodingTask` makes a
   bounded LLM call to generate the intention and steps.

VoxLoom then adds local repository-name and keyword matching to correct false
`assistant` decisions. This creates three problems:

- semantic coverage depends on continually adding vocabulary;
- a bound-repository question can accidentally run synchronously for minutes;
  and
- coding intake performs two conceptual stages even though one model response
  can provide both the route and the acknowledgement brief.

The observed message “我想理解一下 voxloom 和 aerie 的关系” followed this
failure path: the deterministic preview returned conversation, the keyword
override did not recognize “关系”, and the message entered the foreground main
Agent Run instead of creating a Coding Task.

## 3. Product semantics

### 3.1 Model-owned semantic decision

The intake model chooses one of three outcomes:

- `sync_answer`: the request can be answered from general knowledge, current
  conversation memory, or an already-published result without inspecting,
  testing, or changing the bound repository;
- `coding_task`: a trustworthy answer or requested effect requires repository
  inspection, repository-grounded reasoning, tests, execution, or changes; or
- `clarification`: one missing fact prevents a safe choice or a self-contained
  task brief.

Repository architecture, implementation, component relationships, current
behavior, debugging, source review, tests, and mutations are `coding_task` when
their answer depends on the bound repository. A general conceptual question
that merely contains a product name remains eligible for `sync_answer`.

This distinction is expressed in the model instruction and validated through a
versioned response schema. It is not implemented as a phrase list.

### 3.2 Agent execution policy

The model chooses the work kind. The Agent configuration remains the authority
for how Coding Tasks execute:

| Model outcome | Agent coding mode | Effective handling |
| --- | --- | --- |
| `sync_answer` | any | foreground main Agent answer |
| `coding_task` | `background` | durable background Coding Task |
| `coding_task` | `foreground` | durable foreground Coding Task |
| `clarification` | any | finalized clarification response |

The durable intake event records both the model outcome and the effective
handling. This preserves the user's ability to disable asynchronous Coding
Tasks without asking the model to interpret deployment policy.

### 3.3 Capability-specific behavior

- An `assistant`-only Agent skips coding intake and answers synchronously.
- A dual-capability Agent uses unified LLM intake for every substantive message.
- A `coding`-only Agent uses the same intake call to create a task brief. A
  `sync_answer` outcome becomes the existing coding-only refusal rather than a
  hidden assistant execution.
- If the model chooses `coding_task` without an enabled bound workspace,
  VoxLoom returns the existing workspace-unavailable response and creates no
  task.

## 4. Versioned intake contract

The Runtime-facing response is a strict discriminated union:

```ts
type UnifiedIntakeDecision =
  | {
      schemaVersion: "voxloom.intake-decision.v1";
      status: "ready";
      route: "sync_answer";
      confidence: number;
      source: "model";
    }
  | {
      schemaVersion: "voxloom.intake-decision.v1";
      status: "ready";
      route: "coding_task";
      confidence: number;
      requiresWrite: boolean;
      brief: {
        schemaVersion: "voxloom.coding-task-brief.v1";
        intention: string;
        steps: string[];
        deliverables: string[];
        source: "model";
      };
      source: "model";
    }
  | {
      schemaVersion: "voxloom.intake-decision.v1";
      status: "clarification_required";
      question: string;
      source: "model";
    };
```

Bounds remain aligned with the existing acknowledgement protocol:

- intention: 1–500 Unicode code points;
- steps: 2–5 items, each 1–240 code points;
- deliverables: 0–5 items, each 1–200 code points;
- clarification: 1–500 code points;
- confidence: finite number from 0 through 1; and
- no unknown fields, terminal controls, absolute paths, or secrets.

The LLM receives only:

- the current request;
- a bounded, sanitized recent conversation window;
- the Agent's available capability names;
- whether a coding workspace is bound and its public display name; and
- the routing definitions above.

It receives no repository root, credential, provider token, worktree path, or
write grant. The intake call has read-only Runtime capability, may not call
tools, and must not inspect the repository.

## 5. Durable decision and replay

An LLM response is nondeterministic, so the first valid intake decision must be
persisted before either branch executes. Retry and restart reuse that decision
instead of calling the model again.

VoxLoom adds append-only `IntakeDecisionRecorded`, `IntakeDecisionFailed`, and
`IntakeDecisionReplayed` events. Each inbox has exactly one idempotent terminal
decision event (`Recorded` or `Failed`). A later durable inbox processing
attempt may append one replay event keyed by inbox ID and inbox attempt number;
it never calls the model again. A successful private workspace payload contains
the validated, sanitized decision and decision digest. A failure payload
contains only a bounded failure class and timing data. A replay payload contains
only the original decision digest and attempt number. Their telemetry projection
contains only:

- inbox and installation identities;
- proposed route and effective handling;
- confidence bucket;
- decision schema version and digest;
- model identifier or failure class;
- latency and recorded timestamp; and
- whether the decision was replayed.

Raw prompts, absolute paths, secrets, and complete intention text are excluded
from telemetry labels. The original inbound message remains in the existing
installation-owned conversation store.

The processing order is:

1. retain the inbound message;
2. load an existing intake decision by inbox ID and, on a later inbox attempt,
   append one idempotent `IntakeDecisionReplayed` event;
3. if absent, call the intake model once, validate and sanitize the result, and
   append `IntakeDecisionRecorded`;
4. compute effective handling under Agent capabilities, workspace state, and
   coding execution mode;
5. for `sync_answer`, start the foreground main Agent Run;
6. for `coding_task`, admit the task using the decision's existing brief and
   authority request without another preparation call; or
7. for `clarification`, deliver the bounded question and complete the inbox.

If the process stops after step 3, inbox retry resumes at step 4 with the exact
same decision. If it stops during task admission, existing command and event
idempotency prevents a duplicate task or acknowledgement.

## 6. Failure and safety rules

### 6.1 Model failure

For a dual-capability or coding-only Agent, timeout, malformed JSON, unsupported
schema, invalid bounds, or confidence below the configured admission threshold
must not silently fall through to a foreground answer or guess a Coding Task.
VoxLoom records `IntakeDecisionFailed` and sends a concise retry/clarification
response. A new inbound user message may attempt intake again; replay of the
same inbox ID reuses the recorded failure and never makes a second model call.

### 6.2 Authority enforcement

The host applies deterministic constraints after the semantic decision:

- the selected capability must be enabled on the Agent;
- a Coding Task requires an enabled bound workspace;
- `requiresWrite` can request only a fresh permission snapshot, never reuse a
  referenced task's authority;
- explicit user constraints that deny modification are a host-side write veto;
- no model output can enable tools or effects outside the Agent and installation
  policy; and
- all public and durable brief text passes through the public path and secret
  sanitizer.

These are safety constraints, not semantic routing heuristics.

### 6.3 Delivery latency

The acknowledgement cannot be sent before the single intake call returns,
because intention and steps come from that call. The configured timeout and
settlement margin therefore apply to unified intake as one budget. There is no
second model wait before durable admission.

Provider receipt reactions may be applied immediately on inbound acceptance,
but they do not substitute for the finalized acknowledgement.

## 7. Component changes

### 7.1 RuntimeHost

- Replace the product-facing `resolveIntent` plus `prepareCodingTask` sequence
  with `resolveIntake`.
- Use one bounded fast-model Runtime Run with strict instructions and JSON
  output.
- Parse only the versioned union and return no unvalidated model fields.
- Keep legacy methods temporarily only where tests or non-intake consumers
  still require them; remove them from Dispatcher wiring.

This first implementation deliberately does not change FlyClaw Runtime or
Aerie's external protocol. VoxLoom owns the delivery choice, while the LLM call
still executes through the existing Runtime.

### 7.2 IntakeRouter and Dispatcher

- Remove repository-name/semantic-keyword overrides.
- Request or replay one unified decision before branching.
- Pass a returned Coding Task brief directly into task admission.
- Preserve `codingExecutionMode` as the effective execution policy.
- Retain the existing assistant foreground Run, durable task admission,
  acknowledgement, and delivery implementations after the branch point.

### 7.3 Task admission

- Generalize the current preparation timeout/validation service into a unified
  intake decision service.
- Keep acknowledgement rendering and `CodingTaskBrief` unchanged.
- Delete the second preparation call from the coding branch.

### 7.4 Event store and telemetry

- Add the intake decision success/failure event schemas and projector.
- Make inbox identity the idempotency key.
- Expose aggregate counts, route distribution, latency, invalid-result count,
  and replay count without prompt text or private paths.

## 8. Compatibility and rollout

The change requires no migration of existing Coding Tasks. Previously admitted
task events and result references remain valid.

The keyword patch in commit `304e1da` remains deployed until the unified path
passes release gates. The release that activates unified intake removes the
entire semantic marker override, including the temporary “关系/relationship”
addition.

Rollout sequence:

1. introduce the versioned contract and decision parser;
2. add durable intake-decision persistence and replay;
3. switch Dispatcher to unified intake and remove the second preparation call;
4. remove semantic keyword routing;
5. rebuild routing telemetry from intake events;
6. run focused red/green tests, full tests, typecheck, compiled smoke, and
   projection verification; and
7. deploy through the existing candidate/backup/rollback gate.

No provider-side card or Aerie result-contract change is required.

## 9. Acceptance criteria

The implementation is releasable only when all of the following are proven:

1. The exact message “我想理解一下 voxloom 和 aerie 的关系” produces one
   `coding_task` decision and a background read-only task when the Agent's
   coding mode is `background`.
2. No semantic keyword or repository-name override participates in that
   decision.
3. A coding route makes exactly one intake-model call and zero task-preparation
   model calls.
4. The returned intention and steps are the ones persisted in the task and
   displayed in its acknowledgement.
5. A normal knowledge question produces `sync_answer` and then runs the main
   Agent normally.
6. A timeout or malformed response creates neither a foreground answer Run nor
   a Coding Task and returns a visible retry/clarification response.
7. Restart after decision persistence reuses the same decision without another
   model call.
8. Background-disabled Agents preserve foreground Coding Task behavior.
9. Explicit read-only constraints cannot result in a write-capable permission
   snapshot.
10. Decision events and telemetry expose no raw prompt, secret, or absolute
    repository path.
11. All existing background acknowledgement, event projection, result
    delivery, feedback, and recovery release gates continue to pass.

## 10. Deferred work

A later protocol revision may consume FlyClaw Runtime's full model-owned
`IntentResolution` goal and path directly. That would move the unified decision
contract into the shared Runtime and let Aerie, TUI, and VoxLoom use one native
intent representation. It is intentionally deferred so the first release can
remove duplicate calls and keyword routing without coupling three repositories
to a new wire contract.

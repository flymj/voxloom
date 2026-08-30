# Background Coding and Feedback Closure Design

**Status:** Approved by the user on 2026-08-30

**Scope:** Coding-intent admission, Agent execution mode, conversation continuity,
provider cards and feedback, delivery closure, and deployment/runtime consistency.

This document amends
`2026-08-27-coding-task-admission-and-execution-mode-design.md`. Where the two
documents conflict, this document wins.

## Decision summary

VoxLoom distinguishes ordinary knowledge conversation from work that needs a
bound programming workspace.

- A knowledge question is answered in the current conversation.
- Any coding intent that needs repository evidence is admitted as a durable
  CodingTask. This includes read-only architecture explanation, code search,
  review, diagnosis, and implementation work.
- Every coding-capable Agent owns a `codingExecutionMode` property. The default
  is `background`; `foreground` disables asynchronous handoff for that Agent.
- Aerie is the coding executor. The main Agent remains the owner of conversation
  memory, acknowledgement, delivery, and follow-up.
- Public replies never expose repository roots or absolute local paths.

## Task admission and authority

CodingTask snapshots immutable write authority. The two resulting access
classes are:

| Access mode | Examples | Authority | Required closure |
| --- | --- | --- | --- |
| `read_only` | explain architecture, inspect, review, diagnose, plan | repository read only | grounded comments/findings |
| `controlled_write` | edit, test, commit, open PR | repository read/write in isolated worktree | commit or PR plus verification |

The acknowledgement is produced before execution and contains:

1. a short restatement of the user's intention;
2. a concrete task breakdown;
3. whether execution is background or foreground; and
4. where completion will be delivered.

Intent preparation may improve wording, but it cannot grant capabilities or
change the access mode selected by the deterministic router.

## Execution modes

Both modes persist the same CodingTask and use the same scheduler, leases, and
runner.

- `background`: send the acknowledgement, release the conversation lane, and
  notify when the task reaches a terminal state.
- `foreground`: keep the current conversation lane attached to the durable task
  and render its terminal result there. It remains durable and recoverable.

`maxConcurrentTasks` applies to both modes. Capacity exhaustion never creates an
extra executor; it queues the task.

Read-only tasks run in an Aerie session with approval-only authority and do not
create or merge a worktree. Write tasks run in an Aerie-managed worktree and
keep the isolated integration flow.

## Conversation continuity

The main Agent session scope is stable across installation configuration
revisions. Instruction revision remains metadata used to refresh instructions;
it is not part of the conversation identity.

All of the following are retained in the main workspace conversation:

- the original inbound request;
- the task acknowledgement;
- terminal task status and its public result;
- feedback received for that result.

Before every foreground answer, the dispatcher supplies a bounded, chronological
window of recent retained conversation as untrusted context. CodingTask execution
still has a separate Aerie session and cannot become the memory owner.

## Card presentation and feedback

Feishu and DingTalk share a provider-neutral presentation contract:

- a meaningful title;
- the answer or task result in the body;
- compact 👍 and 👎 actions in the footer;
- no ticket action and no duplicated body text in the footer.

Provider callbacks normalize to one `FeedbackEvent`. Processing is idempotent by
provider event ID. A user's later reaction to the same response replaces their
current reaction while the audit event remains durable.

Feedback is stored in the workspace with the response/task/run linkage. Positive
feedback may become a candidate hint for future answers; it is never promoted to
truth without the normal evidence and approval rules. Negative feedback is kept
as a quality signal and follow-up context.

## Completion closure

A terminal notification is not considered successfully delivered unless it has
the closure expected by the task authority:

- `read_only`: concise findings/comments with source-grounding evidence;
- `controlled_write`: commit or PR reference and verification summary.

Group completion is concise. The originator receives the detailed closure. Every
delivery effect is durable and idempotent. If direct delivery cannot be made, the
source conversation receives a non-sensitive fallback.

## Security and deployment invariants

- Public-output sanitization removes repository roots and absolute filesystem
  paths before retention and delivery.
- Aerie receives only the registered repository as its working context;
  read-only sessions receive no write authority.
- A deployed VoxLoom binary records the exact VoxLoom and Runtime source
  revisions used to build it. Doctor separately verifies the configured Aerie
  executable digest, CLI contract, and path firewall before service startup.
- Console and service processes must open the same registry identity. Deployment
  stops both before data migration or binary replacement and verifies the shared
  identity after restart.
- A failed deployment never moves a live data directory while either process has
  it open.

## Acceptance criteria

1. Asking to understand bound-repository architecture creates a read-only
   CodingTask when the Agent is in background mode.
2. Turning background off makes the same durable task complete in the attached
   conversation lane.
3. A follow-up such as “why did it fail?” can see the admitted task and its
   terminal result after configuration changes.
4. Read-only tasks cannot write, integrate, or escape the repository root.
5. Write results contain commit/PR and verification; read-only results contain
   grounded comments.
6. Feishu and DingTalk cards show title, body, and 👍/👎; callbacks are stored once
   and positive feedback is available as a hint candidate.
7. No public response contains an absolute repository path.
8. Remote deployment proves source provenance, Aerie readiness, and registry
   identity before being declared healthy.

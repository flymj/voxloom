# Background Coding and Feedback Closure Implementation Plan

**Goal:** Implement the approved 2026-08-30 design as one end-to-end delivery
slice while preserving the dynamic-memory work already present in the checkout.

**Method:** Each production change starts with a focused failing test. Keep
provider-specific payloads behind normalized channel contracts and keep coding
authority immutable once a task is admitted.

## 1. Preserve and finish conversation-memory work

- Verify the existing conversation observer and workspace history changes.
- Stabilize foreground session scope by removing installation revision.
- Inject a bounded retained-message window into foreground Runtime input.
- Retain task acknowledgement and sanitized terminal results in that history.
- Add regression tests for configuration revision and post-task follow-up.

## 2. Persist execution and authority contracts

- Add Agent `codingExecutionMode`, defaulting to `background`, to domain,
  Registry migrations, CLI, and console.
- Add CodingTask immutable `requiresWrite` authority, structured brief, and
  closure metadata to the workspace schema.
- Preserve stored values through every whitelist mapper and versioned Agent
  update.

## 3. Admit every coding intent as a durable task

- Change routing so read-only repository work becomes `read_only` CodingTask.
- Keep ordinary knowledge questions in the assistant lane.
- Produce deterministic intention and task-step acknowledgement.
- In foreground mode, attach the lane to the task; in background mode, release
  it immediately.

## 4. Enforce execution authority and closure

- Pass read-only versus controlled-write authority to the Aerie executor.
- Skip worktree integration for read-only tasks.
- Reject write events from read-only execution.
- Require grounded comments for read-only completion and commit/PR plus
  verification for write completion.
- Persist and deliver terminal closure idempotently.

## 5. Add provider-neutral cards and feedback

- Extend channel contracts with card title, response identity, and feedback
  callback events.
- Render title/body/👍/👎 in Feishu cards and register `card.action.trigger` on
  the existing long connection.
- Update the DingTalk card template variables/components and register Stream
  card callbacks on the existing connection.
- Store feedback audit events and current reaction in the workspace.
- Feed positive reactions into dynamic-memory candidate generation as hints.

## 6. Close security and deployment gaps

- Sanitize absolute paths before public retention and delivery.
- Add repository-path and public-output firewall regression coverage at the
  VoxLoom/Aerie boundary.
- Make remote deployment update and verify exact VoxLoom/Runtime provenance,
  and verify Aerie readiness before restart.
- Add a safe shared-registry identity health check for console and service.
- Ensure both processes are stopped before any binary/data transition.

## 7. Verification and rollout

- Run focused tests after every red/green cycle.
- Run the full test suite, typecheck, compiled smoke, and dirty-tree review.
- Perform a separate code review pass against the approved design.
- Commit in coherent slices, push, update `30.21.200.104`, then execute live
  DingTalk acceptance for read-only background work, follow-up memory, feedback,
  and path redaction.

The rollout is complete only after live evidence is recorded. A locally passing
implementation is not sufficient to claim the remote service is updated.

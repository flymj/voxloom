# Conversation Steer and FIFO Tasks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reliably deliver every same-sender conversational follow-up to its Agent, steering related work and queuing independent work in arrival order.

**Architecture:** Host-owned durable follow-up receipts bind authenticated conversation lanes and original intake IDs. Runtime classifies ordinary active-run inputs at model boundaries using the same Agent transcript and model, with no execution tools during classification. Typed durable routing events settle host receipts; independent work is admitted from the queue only when its lane is free. Waiting-state classification is a tool-free turn, and final delivery remains immutable.

**Tech Stack:** TypeScript, Bun, SQLite, embedded Flyclaw Runtime, existing executor link.

**Spec:** ../specs/2026-11-08-conversation-steer-todo-design.md (approved by user 2026-11-08).

## Global Constraints

- Lane binds provider, connection/enterprise, conversation, sender, Agent owner/ID, effective principal and authority source.
- Original source text/attachments are immutable; deduplicate source IDs; no silent truncation or dropped messages.
- New messages confer no additional tool or identity authority.
- Final streaming is never withdrawn or restarted for new input.
- Normal work uses the next model boundary; do not terminate an in-flight tool to steer.
- FIFO independent tasks; Loop cycles yield to queued user work between cycles.
- Both repositories publish both independent histories; do not modify unrelated work or frozen Python.

## Review Focus

- Input arrives between classification, completion admission and final delivery: it must land in exactly one durable disposition.
- Duplicate delivery/restart cannot duplicate steer, queued task admission or result delivery.
- Waiting approvals and questions must remain valid while a tool-free message-processing turn runs.
- Attachment routing must preserve the original bytes/references and original authorization scope.
- A permanently waiting Loop must not starve ordinary queued tasks.

### Task 1: Durable host follow-up ledger

**Files:** Create `src/accounts/personal-tools/conversation-followups.ts`, `tests/conversation-followups.test.ts`.

**Interfaces:** `ConversationFollowupStore.open(path)`, `close()`, `receive({laneKey,sourceId,intakeId,targetRequestId,payload})`, `pending(laneKey)`, `markSent(id,requestId)`, `route(id,requestId,{kind,steerText?,todoText?})`, `nextTodo(laneKey)`, `claimTodo(id,requestId)`, `releaseTarget(requestId)`; immutable typed row includes sequence, original payload, delivery state, routing disposition and admitted child request ID. `conversationLaneKey(intake, authority)` consumes trusted source fields, never model text.

- [ ] Write tests for scoped source deduplication/conflict, FIFO, mixed routing, claims/recovery, release of unfinished routing and unchanged original attachments.
- [ ] Run `bun test tests/conversation-followups.test.ts`; observe RED.
- [ ] Implement SQLite transactions and idempotent transitions; avoid dependent changes in coordinator/service.
- [ ] Run the test file; expect PASS; commit this deliverable.

### Task 2: Runtime follow-up ingress and Agent classification

**Files:** Runtime `agent-core/src/agent-run/harness/conversation-followups.ts` (+ test), `run-executor.ts`, `coordinator-admission.ts`, harness native loops, `rpc-server/run-lifecycle.ts`, capability advertisement and stream event kinds.

**Interfaces:** Extend existing `runtime.coding.steer_run` with optional `followup: {id:string,text:string,images?:...}`. Existing plain steer remains unchanged. New policy requires explicit supported opt-in. Accept once by source ID with conflict checking. At next model boundary, classify against the actual Agent transcript with no tools and emit durable `run.input.routed` payload `{followup_id, kind:"steer"|"todo"|"mixed"|"clarify", steer_text?,todo_text?}`. The receipt identifies delivered/classified input separately from completed work. Related input joins the task; independent input is retained as deferred context and does not block task completion. Classification failure keeps input recoverable and cannot silently execute or discard it.

- [ ] Write RED tests for idempotent ingress, related/todo/mixed/unclear decisions, malformed/provider-failed classification, image preservation, completion race and legacy steer behavior.
- [ ] Implement a focused routing generator and queue transitions; do not expose model-generated decisions as host authority or bypass execution gates.
- [ ] Run focused tests, typecheck, legacy native-loop/steer/completion suites and contracts; expect PASS.
- [ ] Commit Runtime deliverable, preserving deployed baseline worktree and unrelated checkouts.

### Task 3: Executor and task-service bridge

**Files:** `src/runtime/runtime-host.ts`, `src/executor/link-server.ts`, `executor-main.ts`, `src/accounts/personal-tools/service.ts`, focused executor/runtime tests.

**Interfaces:** `RuntimeHost.steerRun(runtimeRunId, followup)` and executor `steerRun(runRef, followup)` bind an existing live run; a parent-owned disposition callback verifies follow-up ID, target request and lane before settling the host ledger. Report accepted/read/deferred separately. Advertise support and keep unsupported executors in reliable pending state.

- [ ] Write RED tests for current-owner binding, changed replay refusal, stale/closed run fallback, durable routing callback retries and callback-after-final races.
- [ ] Add the typed bridge and callback; preserve existing resume/question interfaces.
- [ ] Run executor, personal task and RuntimeHost focused suites and typecheck; expect PASS.
- [ ] Commit bridge.

### Task 4: Channel routing and FIFO scheduling

**Files:** `channel-coordinator.ts`, channel-ledger integration, `service.ts`, `src/admin/console-server.ts`, `src/loops/channel-steering.ts`, channel coordinator tests.

**Interfaces:** Receive follow-ups durably before acknowledging. Active same-lane task receives routing input; a routed todo reuses original intake provenance and admission policy. When target ends/final streaming starts, unfinished messages remain pending for the next task. Tool-free message-processing handles waiting states and decides answer versus steer/todo without granting execution tools. Loop cycles release the lane for queued user tasks before another cycle.

- [ ] Replace busy-message rejection tests with RED steering/FIFO assertions; include direct/group parity, sender/Agent isolation, waits, cancellation, mixed input, late final-stream messages and Loop fairness.
- [ ] Implement receive/dispatch/settlement and FIFO promotion with idempotent child admission; revalidate current source and authorization before executing queued work.
- [ ] Run coordinator, channel e2e, streaming and loop regression suites; expect PASS.
- [ ] Commit integration and update operator documentation.

### Task 5: Whole-change review and release

- [ ] Fresh independent review against approved spec and Review Focus. Material findings get RED→GREEN fixes.
- [ ] Run `bun install --frozen-lockfile`, focused/full tests, all typechecks, compiled/default/all builds and compiled deep smoke using pinned release Bun. Runtime full-suite baseline failures are recorded separately, never reported as green.
- [ ] Cherry-pick/push each repo to both remotes with explicit refspecs; verify intended remote heads.
- [ ] Deploy backed-up candidates locally and remotely; verify source provenance, health and executor connectivity. Preserve all messages/queued receipts across restart.

## Execution ledger

Design explicitly approved. Implementation proceeds without another scope approval.
Pre-flight: Task 3 consumes Task 2 ingress/receipt and Task 1 ledger; Task 4 consumes those bridges. Review Focus maps to the tests in Tasks 1–4.

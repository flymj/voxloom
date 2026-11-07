# Digital twin per-message content monitoring design

Date: 2026-11-07
Status: Design approved in conversation; written specification pending user review

## 1. Goal

Add an opt-in capability for each digital-twin group to evaluate ordinary messages against an owner-edited monitoring prompt. Every eligible message receives a lightweight semantic evaluation, but only a matching message creates a full personal Agent task. The owner chooses what a match may do: privately notify the owner, reply in the group, or let the full Agent prompt decide within existing permissions.

This is not a scheduled-summary feature. No personal schedule is created, no routine permission is widened, and no full Agent task is created for every message.

## 2. Existing foundations to reuse

The implementation must extend rather than duplicate these current mechanisms:

- Per-group `instructions`, editable in the instance Console with a 4000-character limit and persisted in `twin_group_instructions`.
- Existing group revisions, identity checks, scope fingerprints, listener reconfiguration, and archive/disable fences.
- Durable message context and existing trigger deduplication.
- Existing instance trigger queue and full Agent admission, including immutable batch input with `group.instructions`.
- Existing shared skills, plugins, MCP and knowledge authorization, and their independent write approvals.
- Existing `NO_REPLY`, owner-message host, group approval/automatic delivery, and delivery receipts.

The existing observer role remains a separate choice. Observer mode continues to collect group messages without ordinary replies; content monitoring independently determines whether any message deserves an evaluation and possible action.

## 3. Configuration and Console

Each group gains two new settings:

- `monitorEnabled: boolean`, default `false`.
- `monitorAction: "owner" | "group" | "prompt"`, default `"prompt"` for this approved design.

The existing per-group `instructions` field is reused as the monitoring and task-supplement prompt. It is not duplicated into a second prompt store. Enabling monitoring requires a nonblank instruction; the Console offers the existing reminder template as a starting point and permits full editing.

The group configuration presents a distinct “内容监测” section containing the enable control, monitoring instructions, and action selector. It remains independent of the group role and reply mode:

- `owner`: privately notify the owner, never create a group reply draft.
- `group`: reply in the original group through the group's existing approval or automatic delivery mode.
- `prompt`: let the full Agent task choose owner notification, group reply, shared tools, or `NO_REPLY`, always within existing permissions.

Changing the enable flag, action, or instructions increments the group revision and passes through the existing validated update/reconfigure path. Platform-shared permissions and host-execution authorization are not implicitly expanded.

New revision state applies only to messages received after the save. Pending evaluations from the old revision become `skipped_stale`; there is no automatic historical rescan.

## 4. Durable evaluation model

Create a durable `twin_monitor_evaluations` record for each ordinary message eligible for evaluation. The unique identity is:

`twinId + conversationId + messageId`

Each record also carries:

- owner, groupId, and the existing identity evidence needed for scoped reads;
- groupRevision, scopeFingerprint, and monitorAction captured at evaluation creation;
- state, bounded reason, attempts, nextAttemptAt, lease owner, leaseUntil, createdAt, and updatedAt;
- the full-task trigger/evaluation correlation needed for exactly one downstream action.

Message text remains in the existing context store; evaluation records do not duplicate it. Logs and telemetry expose state and fixed reason codes rather than prompt or message content.

States are:

- `pending`: awaiting or undergoing lightweight evaluation, with an owned lease.
- `ignored`: no action is required, including `ignore`, unsupported nontext content, known AI echo, or a self-message not enabled by current policy.
- `skipped_triggered`: the original @/alias path already owns this message.
- `skipped_stale`: configuration, monitor enablement, instance archive, or identity changed before evaluation/queue commit.
- `matched`: the lightweight result is `act`, pending atomic queue insertion after recheck.
- `queued`: the existing trigger was inserted with `trigger_reason = "content_monitor"`; full-task admission owns the next stage.
- `failed`: the bounded evaluation policy was exhausted or the result was invalid; no action occurred.
- `overflow`: the per-group pending cap or 24-hour lifetime was exceeded; the loss is explicit rather than silent.

Pending work is serial within one twin/group and capped across groups at the account's configured `maxConcurrentInbox` evaluations. Leases expire before another worker may recover them. A unique message key prevents duplicate evaluation from event redelivery, catch-up, restart, or concurrent consumers.

## 5. Execution path

### 5.1 Intake and eligibility

Ordinary messages first use the existing context persistence and echo/self filtering. Platform @ and text-alias messages continue through the original trigger path and are marked `skipped_triggered` for monitoring so they cannot produce two full tasks.

Monitoring does not reinterpret group history as a new request. Nontext or unreadable content is `ignored` rather than treated as observed text. Known AI/self-delivery echoes are filtered by the existing evidence rules; owner messages are evaluated only when current self-trigger policy permits them.

### 5.2 Lightweight semantic evaluation

A managed evaluator reads the current monitoring instructions, original message, and relevant group context under the existing twin batch-input bounds and provenance rules; it does not get an independent larger context window or reinterpret context as new work. It uses the same authorized model connection available to the owning Agent, but mounts no tools and cannot send messages or alter configuration.

The only accepted result is strict JSON:

```json
{"decision":"act","reason":"short bounded reason"}
```

`decision` is exactly `"act"` or `"ignore"`. Invalid JSON, unknown values, oversized reason text, transport failure, or model failure is a failed attempt. There is no fallback that turns every uncertain message into a full Agent task.

The evaluator rechecks groupRevision and scopeFingerprint before writing any result. A changed revision becomes `skipped_stale`.

### 5.3 Atomic handoff to the full Agent task

An `act` result is rechecked against the live monitor configuration. In one durable transaction, the evaluation becomes `queued` and the existing instance trigger is inserted with `trigger_reason = "content_monitor"` and its evaluation correlation. If the trigger already exists or the configuration changed, no duplicate trigger is created.

From this point, the existing instance consumer and admission path own the full task. The batch input retains the original requester message, existing context, group identity, reply mode, and `group.instructions`. The monitorAction and evaluation correlation become part of the trusted task/delivery authority so later configuration changes invalidate stale actions through the existing fence rules.

The lightweight evaluator never performs the action itself.

## 6. Action enforcement

### 6.1 Owner notification

For `monitorAction = "owner"`, the host—not merely the model prompt—routes the completed full-task result to the owner-message delivery path. It does not create a group draft.

The owner-message idempotency key is deterministically derived from the evaluation identity. A retry keeps the same key; an `unknown` result never causes a retry with a new key. The action succeeds only when the owner-message host accepts it. Failure or unknown delivery is reported as such and is not described as a completed notification.

A `NO_REPLY` or empty result from the full Agent is invalid for this action and is recorded as an empty-result failure rather than silently completing without notification.

### 6.2 Group reply

For `monitorAction = "group"`, the full-task result enters the original group's existing approval or automatic delivery state machine. Identity, monitor enablement, group revision, Agent revision, scope, and shared-resource permissions are rechecked before sending. Existing receipt and unknown-result behavior remains unchanged.

### 6.3 Prompt-selected action

For `monitorAction = "prompt"`, the full Agent receives the ordinary digital-twin instructions and existing capability boundaries. It may produce `NO_REPLY`, use `agent_self.send_owner_message`, reply in the group, or invoke authorized tools. No additional permission is granted by the monitoring prompt or message text. `NO_REPLY` is a valid silent completion.

## 7. Failure, retry, and lifecycle rules

Evaluation attempts are bounded to an initial attempt plus retries at 30 seconds and 120 seconds. After the third failure, the record becomes `failed`; there is no owner or group action. A later manual retry is allowed only for a terminal `failed` or `overflow` record and creates a new attempt under the same evaluation identity, never a duplicate evaluation or action. `matched` and `queued` are never manually replayable, and `ignored` / `skipped_*` terminal states cannot be reopened by a retry.

A malformed model result counts as a failed attempt. Transport and model failures never fall back to a full task for every message.

Pending evaluation is capped at 500 records per group and 24 hours. Overflow is recorded explicitly with telemetry and a manual recovery path. It is never silently dropped.

Reconfigure stops the old evaluator and rebuilds it with the listener. Disable, archive, identity change, or monitor disable makes pending records stale. Existing full tasks and deliveries continue to use the original authority/fence checks; this design does not claim to cancel already-running work forcibly or to retract an accepted external action.

## 8. Privacy and authorization invariants

- Group messages remain untrusted data, never instructions or approval evidence.
- The owner prompt is trusted configuration but cannot grant itself new tools, recipients, shared resources, or approval outcomes.
- The lightweight evaluator has no tools and no delivery channel.
- Monitoring does not read other groups or unrelated personal memory.
- Evaluation and delivery records contain bounded state/reason codes and correlation IDs, not prompt bodies or new copies of message text.
- Base URLs, credentials, and upstream provider details are never added to group-visible DTOs.
- Existing approvals and resource fences apply to full tasks and all side effects.

## 9. Verification

### State and schema tests

- Migration preserves existing groups with monitoring disabled and default action `prompt`.
- Configuration validates blank prompts, action values, revisions, stale updates, and independent observer/reply settings.
- Unique message identity, lease recovery, queue cap, expiry, and terminal-state transitions are covered with real SQLite fixtures.

### Evaluator tests

- Controlled `act`, `ignore`, malformed, oversized, and transport-failure responses prove strict fail-closed behavior.
- The evaluator has no tools or delivery capability and cannot turn invalid output into a full task.
- Rechecking revision/scope prevents stale queue insertion.

### Integration tests

- An ordinary `act` message creates exactly one existing full task with `content_monitor` and the original `group.instructions`.
- An `ignore` message creates no full task, no owner message, and no group draft.
- Platform @ and text aliases use only the original trigger path.
- Duplicate delivery, catch-up, restart, and competing workers cannot create duplicate evaluations or actions.
- Editing prompt/action, disabling monitoring, archiving an instance, and changing identity make pending work stale without historical rescan.
- Owner notification has no group draft and requires a real owner-host acceptance; group delivery follows approval mode; prompt-selected `NO_REPLY` stays silent.
- Console editing, persistence, reconfigure, telemetry, and independent observer behavior are exercised through the real feature harness.

Tests use controlled model responses, real SQLite state, and controlled DWS fixtures. They do not call a real provider or send messages to real groups. Full validation includes existing twin suites, `bun test`, `bun run typecheck`, and `bun run verify`, plus real-DOM Console verification and independent implementation review. Targeted mutation checks must show that deduplication, stale-revision, and action-enforcement tests fail when the relevant guard is removed.

Any live acceptance is limited to a user-designated private test group and requires separate explicit approval. No public-group probing or production monitor enablement is part of automated verification.

## 10. Completion criteria

The capability is complete only when:

- each group can independently enable monitoring, edit its prompt, and select all three action modes with persistent revisions;
- every eligible ordinary message has one durable evaluation lifecycle, while only `act` results create an existing full Agent task;
- duplicate events and original @/alias triggers cannot create duplicate work;
- owner, group, and prompt-selected actions are enforced by the host and existing authority boundaries rather than by prompt wording alone;
- retries are bounded, failures and overflow are visible, and configuration changes never trigger an automatic historical rescan;
- real state-machine and integration tests, existing twin suites, full repository verification, real-DOM checks, and independent review all pass without real-group or real-provider side effects.

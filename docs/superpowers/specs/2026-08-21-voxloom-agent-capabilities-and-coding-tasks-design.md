# VoxLoom agent capabilities and durable coding tasks design

**Date:** 2026-08-21

**Status:** Automated implementation PASS at `d87524d`; real DingTalk provider
acceptance NOT RUN

## 1. Purpose

Slice 4 turns an Agent into a reusable, versioned definition with configurable
`assistant` and `coding` capabilities. A DingTalk group binds one primary Agent
definition and receives one isolated installation. Ordinary questions remain
tool-free assistant runs; coding requests become durable background tasks that
may fan out child AgentRuns without blocking the group conversation.

The product remains one compiled TypeScript executable with the TypeScript
`flyclaw-runtime` embedded in process. No Python process, sidecar, worker
binary, or channel-aware Runtime API is introduced.

## 2. Approved product model

### 2.1 Agent definition

An Agent definition is a reusable, versioned configuration, not a running
group instance. VoxLoom may contain any number of Agent definitions. Each
definition contains:

- a stable `agent_id` and display name;
- model binding;
- instructions;
- a non-empty capability set drawn from `assistant` and `coding`;
- optional concurrency, child-count, runtime, and tool-call limits;
- enabled state; and
- a monotonically increasing revision.

New Agents default to `assistant` only. Agents may be assistant-only,
coding-only, or carry both capabilities. Changing model, instructions,
capabilities, or limits creates a new revision; it never mutates the authority
snapshot of an in-flight Run or task.

### 2.2 Capability semantics

`assistant` permits conversational synthesis over the installation's static
and confirmed dynamic knowledge. It exposes no filesystem, process, Shell,
Git, deployment, remote-effect, or child-Agent tool.

`coding` permits the full configured coding catalog, including repository
read/write, Shell and process execution, tests, Git, local commits, remote
operations, deployment tools, and child AgentRun fan-out. A tool is available
only when both of these are true:

1. the selected capability is `coding`; and
2. its required environment, credentials, and provider configuration are
   present.

An Agent that carries both capabilities does not receive their union on every
message. Runtime intent resolution selects one path for the message. An
assistant path remains tool-free even though the Agent is coding-capable.
Runtime governance, checkpoints, credential scope, and provider policy still
apply after a coding tool becomes visible; capability selection cannot bypass
those controls.

### 2.3 Optional limits

The configuration schema includes nullable limits such as:

- maximum concurrent coding tasks;
- maximum child Agents per task;
- task runtime;
- child runtime; and
- tool-call budget.

All limits default to `null`, meaning unbounded by VoxLoom. Runtime, provider,
operating-system, and credential constraints still apply. The design does not
silently substitute a product default limit.

## 3. Channel, definition, and installation boundaries

The three primary objects have separate ownership:

- a Channel connection owns DingTalk credentials, connection health, inbound
  normalization, and provider rendering;
- an Agent definition owns reusable model, instructions, capabilities, and
  limits; and
- an installation owns one conversation's workspace, knowledge, retained
  messages, dynamic knowledge, coding tasks, Runtime session scopes, and
  audit history.

One DingTalk connection may serve many groups. One Agent definition may be
bound to many groups. One group has at most one active primary Agent binding.
Background child Agents are implementation details of a coding task and do not
become visible group identities or compete for inbound messages.

All provider identifiers and rendering behavior remain in VoxLoom. The
Runtime receives a neutral message, repository, capability, instructions, and
opaque correlation identities. Adding a future Channel provider must require
no AgentRun behavior change.

## 4. Creation and binding flow

The operator flow is fixed:

1. add a DingTalk Channel connection and verify that it is ready;
2. create one or more Agent definitions;
3. add the robot to a group and mention it once so VoxLoom discovers the
   conversation;
4. select the discovered group, one primary Agent definition, static
   knowledge releases, and a pre-authorized coding workspace;
5. choose an Agent revision policy; and
6. bind the group, atomically creating or activating its installation.

A direct conversation keeps the existing default-Agent flow: its first
eligible message atomically creates a direct installation from the
connection's configured default Agent. The same capability, revision,
workspace, task, and recovery rules apply without a manual group-binding step.

The default revision policy is `follow_latest`. An installation may instead
pin an exact Agent revision. A new revision affects only messages and tasks
admitted after the binding resolves that revision. In-flight runs retain their
original immutable snapshot.

Slice 4 provides revision-checked application services and CLI operations for
this flow. Slice 5 presents the same services in the local administration
console. CLI and console must not maintain separate stores or mutation paths.

## 5. Installation lifecycle and data ownership

An installation has these lifecycle states:

- `active`: new eligible messages may reach the Agent;
- `paused`: new Agent work is refused while already admitted work may finish;
  and
- `unbound_retained`: no Agent receives new messages, but the installation and
  its data remain recoverable.

Discovery without binding is not an installation state and never reaches the
Runtime. Permanent deletion is a separate purge operation over one exact
installation workspace and requires explicit destructive confirmation.

Knowledge, retained messages, dynamic knowledge, coding workspace, task
history, and audit belong to the installation, not the Agent definition.
Changing the primary Agent therefore retains all group data and starts a new
foreground Runtime session scope. Old persona dialogue is not continued into
the new Agent session. In-flight tasks finish with the Agent revision and
authority snapshot they captured at admission.

## 6. Message admission and foreground behavior

For every eligible group mention or direct message, VoxLoom:

1. persists and deduplicates the inbound event;
2. applies the configured native processing reaction;
3. resolves the installation and an immutable Agent revision;
4. rejects disabled, paused, unbound, or incapable paths before Runtime work;
5. calls the TypeScript Runtime's intent-resolution preview for an Agent that
   has both capabilities; and
6. selects the assistant or coding path.

Assistant-only Agents select `assistant` without offering coding authority; a
coding request may receive an explanation but cannot create a CodingTask.
Coding-only Agents accept coding work and may issue a concise capability or
clarification response when the request cannot form a task, but they do not
start an assistant knowledge-answer run. An Agent with both capabilities uses
the Runtime-owned intent decision; VoxLoom does not maintain a second keyword
classifier.

An assistant request uses a read-only foreground Runtime session scoped to the
installation and Agent revision. It includes bounded, explicitly untrusted
knowledge context. Output follows the existing native DingTalk streaming-card
lifecycle, and the processing reaction is removed after the first visible
content.

## 7. Durable coding task architecture

### 7.1 Separation from the foreground lane

A coding request is persisted before execution as a `CodingTask`. The task
captures:

- installation, connection, conversation, and source inbox identities;
- the originating DingTalk actor identity and display name;
- the original request and its digest;
- the resolved Agent definition and revision;
- capability, limits, tool-catalog, workspace, and knowledge revisions;
- parent and child Runtime run identities;
- status, attempt, timestamps, and terminal result; and
- completion-notification state.

After persistence, VoxLoom immediately presents a short acknowledgement and
releases the foreground conversation lane. The background task uses an
independent write-enabled Runtime session. A long coding task therefore cannot
occupy the foreground Runtime session or globally serialize the Dispatcher.

The application scheduler claims tasks durably. It may run multiple tasks
concurrently because the default VoxLoom limit is unbounded. Each task uses a
separate Runtime session so the Runtime's per-session pending-work ordering
does not block unrelated foreground or background work.

### 7.2 Fan-out and integration

The background parent Run may use Runtime-owned `agent_task.*` controls to
spawn independent child AgentRuns. Every writable child receives an isolated
worktree and authority no broader than the parent coding snapshot. Child Runs
cannot widen workspace, credentials, tools, or effects.

The parent owns fan-in: it waits for relevant children, evaluates partial or
failed results, runs final verification, and produces the terminal task
result. Integration into the installation coding workspace is serialized.
Conflicting changes fail visibly rather than overwriting concurrent work.

Task and child execution use the TypeScript Runtime's canonical AgentRun,
child-run, worktree, cancellation, event, and receipt contracts. VoxLoom does
not implement a second in-memory subagent system.

## 8. Actor attribution and audit

Every coding task is attributable to the actor who sent the source DingTalk
message. The application audit chain is:

```text
provider event -> inbox -> CodingTask -> parent Run -> child Runs
               -> tool/effect receipts -> integration result -> notification
```

Audit records include stable identities and digests, not provider secrets.
The Runtime stays Channel-blind; provider actor identifiers do not enter its
prompts or tool authority. VoxLoom retains the application-side mapping needed
to answer who requested an action, from which conversation, and which code or
remote effects resulted.

All group members may launch coding tasks when the bound Agent has `coding`.
There is no per-member coding allowlist in Slice 4.

## 9. Completion notification

A terminal task creates a separate durable notification effect. Delivery is:

1. proactive direct message to the originating DingTalk staff user;
2. retry with persisted attempts after transient failures; and
3. fallback to the original group with originator attribution when direct
   delivery is permanently unavailable.

A Channel may render that attribution as a native mention only when its
documented provider contract supports one. The current DingTalk organization
group-send request has no documented at-user field, so VoxLoom renders textual
`@DisplayName` attribution and does not claim a native mention notification.

For a task originating in a direct conversation, the proactive direct message
is also the source conversation; no group fallback exists.

The notification summarizes task status, changes, verification, and any
remaining failure or conflict. A failed task still notifies the originator.
Notification failure never changes the terminal Runtime result, and a process
restart resumes delivery without rerunning the coding task.

## 10. Persistence and recovery

Task prompts, actor attribution, results, and per-task effects live in the
installation workspace database. The global registry may keep a minimal
claimable index containing task and installation identities, scheduling state,
lease, and timestamps; it does not become a cross-group content store.

Cross-database task creation uses an installation-owned task record plus an
idempotent registry scheduling index and startup reconciliation. There is no
claim of one SQLite transaction across two database files.

Stable source identities make callback replay idempotent. Stable task,
session, and Runtime client-request identities make execution recovery
idempotent. Leases permit safe reclamation after a crash. Completion and
notification have independent durable states so a delivery retry cannot rerun
the Runtime or repeat code effects.

## 11. Failure behavior

- A missing required capability is rejected before a coding session or task is
  created.
- Intent-preview failure is retried through the inbox lifecycle and never
  defaults to coding authority.
- Workspace identity, root, or repository mismatches fail closed.
- A child failure is evidence for the parent; the parent may finish only when
  the task's acceptance and verification are satisfied.
- An integration conflict produces an explicit failed or needs-attention task;
  it never force-applies a patch.
- A restart reclaims expired foreground, task, and notification leases without
  duplicating accepted Runtime submissions.
- Pausing or rebinding affects new admission only; an already admitted task
  keeps its immutable snapshot.

## 12. Configuration surfaces

Slice 4 application services and CLI must support:

- create, list, show, update, enable, and disable Agent definitions;
- set `assistant`, `coding`, or both capabilities with revision checks;
- configure nullable limits;
- list discovered conversations;
- bind one primary Agent to a conversation;
- choose `follow_latest` or an exact Agent revision;
- pause, resume, rebind, and unbind-retain an installation;
- bind or replace static knowledge and a pre-authorized coding workspace;
- list, show, retry, and cancel coding tasks where the underlying Runtime
  transition permits it; and
- inspect task attribution and completion-notification status.

Slice 5 builds a local administration console over these exact operations and
revision rules. It does not write SQLite directly.

## 13. Security and isolation

- An assistant run cannot discover or call a coding tool, including through a
  coding-capable Agent definition.
- Coding tools operate only within the installation's pre-authorized coding
  workspace and Runtime authority envelope.
- A message cannot select an arbitrary host path.
- Child authority is attenuated from the parent.
- Credentials remain in the credential store and scoped Runtime gateways.
- Installation databases and workspace directories remain owner-only.
- Another installation cannot query task content, code workspace, knowledge,
  history, actor attribution, or notification state.
- Diagnostics report counts, states, revisions, and digests without messages,
  code excerpts, provider identities, repository paths, or secrets.

## 14. Verification

Automated acceptance must prove:

- multiple Agent definitions coexist and one definition can back several
  isolated installations;
- a group has one active primary Agent;
- default Agent creation grants `assistant` only;
- assistant-only and assistant-selected runs expose no coding tools;
- coding-selected runs receive the configured full coding catalog;
- missing coding capability never creates a CodingTask or write session;
- nullable limits default to unbounded and configured values are enforced;
- a background task can remain active while the same group receives a normal
  assistant response;
- one parent task may fan out children with isolated worktrees and preserve
  originator attribution;
- callback replay, process restart, and notification retry do not duplicate a
  Runtime submission, integration, or terminal notification;
- rebind retains installation data, starts a new foreground session, and
  leaves in-flight task snapshots unchanged;
- another installation cannot read any task or workspace state; and
- the compiled process tree remains Python- and sidecar-free.

The live DingTalk gate must additionally demonstrate acknowledgement,
continued group responsiveness during a real coding task, and terminal direct
notification to the originating user. Until exercised with a real provider,
that gate remains explicitly `NOT RUN`.

Automated evidence is frozen in
`docs/verification/2026-08-21-slice-4-automated-receipt.md`. The provider
receipt remains `NOT RUN` in
`docs/verification/2026-08-21-slice-4-live-receipt.md`. The textual group
fallback is not provider-native mention evidence.

## 15. Out of scope

- more than one visible primary Agent in one group;
- per-member coding allowlists;
- a Runtime dependency on DingTalk, Feishu, cards, or provider actor IDs;
- a separate worker binary or external queue service;
- silently activating provider credentials or deployment tools; and
- claiming the separately designed Slice 5 console or future Feishu adapter
  complete as part of Slice 4.

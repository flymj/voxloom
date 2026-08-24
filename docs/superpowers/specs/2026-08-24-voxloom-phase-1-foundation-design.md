# VoxLoom Foundation: CLI-first automation, resources, and identity target

**Author:** VoxLoom engineering

**Date:** 2026-08-24

**Status:** Active design — Slice 1 implemented in the working tree; later tracks remain proposed

**Scope:** Delivered Slice 1 plus the target architecture for Supervisor, identity aggregates, scheduling, and local resource orchestration

**Language:** English

This document is the implementation contract for growing VoxLoom from a DingTalk Agent host into a grok-bot-class product. It deliberately contains two levels of design: the Slice 1 foundation already present in the uncommitted working tree, and the subsequent identity/scheduler convergence tracks that build on it. HEAD `src/storage/registry.ts` is still `SCHEMA_VERSION` 13; the working tree is 14 with `execution_nodes` / `workspace_pools` / `routines` / `automation_jobs` / `resource_leases`. It does not invent Runtime APIs that contradict `src/runtime/runtime-host.ts`, and it does not reopen product decisions already made (two host modes, scheduling entities, tightening-merge, CLI surface, UI freeze).

### Delivery boundary as of 2026-08-24

The status words in this document are normative:

- **Delivered** means the implementation exists in the current VoxLoom working tree and has at least targeted automated coverage.
- **Proposed** means the behavior is designed here but must not be presented as implemented.
- **Deferred** means it is intentionally outside the current slice.

| Area | Status | Current boundary |
| --- | --- | --- |
| Supervisor lifetime | **Delivered** | `serve` hosts Channel, Dispatcher, coding schedulers, notifications, and the new automation scheduler. `tick --until-idle` wakes without a Channel, drains automation jobs, and exits. |
| Routine automation | **Delivered** | Interval routines create durable `automation_jobs`; a job runs one bounded, read-only assistant execution. Results and failures persist. |
| Local resource orchestration | **Delivered** | ExecutionNode, WorkspacePool, and ResourceLease are schema v14 entities. A default local node/pool is created under the data directory. Assignment is restricted to registered pools; no disk scan occurs. |
| CLI configuration | **Delivered** | Settings, providers, models, skill roots, nodes, workspace pools, routines, jobs, leases, tick, and DingTalk secret rotation have CLI coverage and JSON output. |
| DingTalk restoration | **Delivered, compatibility scope** | Existing Channel/Dispatcher/conversation paths are preserved and regression-tested. Live DingTalk acceptance is **not run** in this working tree. SurfaceBinding has not yet been split from `ConversationInstallation`. |
| Skill reflection | **Delivered** | `skills/voxloom` documents the current operator surface and validates with the skill creator validator. |
| Bot/Team/Template/Thread/SurfaceBinding/Experience | **Proposed** | The object model and migration path are specified below; no new persistence tables or canonical CLI commands for these aggregates exist yet. |
| Unified Job/Run/Checkpoint scheduler | **Proposed** | Slice 1 deliberately keeps `AutomationJob` and the existing coding-task queue separate. Product Run/Checkpoint tables, unified claims, and coding cutover are later work. |
| Remote workers, cron/event triggers, proactive routine delivery | **Deferred** | Nodes may model future capacity, but only local execution runs. Routines are interval-only, and results are inspected through job state/CLI. |
| UI/dashboard | **Deferred** | No UI work is part of this slice or this design's acceptance gate. |

The implementation handoff for the delivered boundary lives at `docs/handoffs/2026-08-24-voxloom-phase-1-foundation-handoff.md`. The remainder of this document defines both the delivered invariants and the target convergence path; the PR plan near the end is future work unless the delivery table marks the area Delivered.

---

## Overview

VoxLoom today is one compiled TypeScript/Bun executable that embeds `@aerie/agent-core` in-process, persists control state in `~/.voxloom/registry.sqlite`, and treats a long-lived `AppHost` plus a DingTalk Stream client as the product. `AgentDefinition` is reusable configuration, not a persistent identity. `ConversationInstallation` fuses a conversation workspace with a DingTalk surface. Coding work is a durable per-installation task queue (`CodingTaskScheduler`). Uncommitted WIP adds a second queue (`AutomationScheduler`) whose `automation_jobs` row fuses Job, Run, and lease owner.

The target architecture makes the **Supervisor** the long-running process, a **Bot** the persistent identity, and a **Job/Run** the bounded recoverable execution unit. Delivered Slice 1 establishes the Supervisor, automation, and local-resource prerequisites; the identity and unified-execution tracks remain proposed. Four tracks share one model:

1. Template → Bot → Team → Thread → Experience
2. Routine → Job → Run → Checkpoint
3. ExecutionNode → WorkspacePool → ResourceLease
4. Restore DingTalk SurfaceBinding; CLI and VoxLoom Skill cover all of the above

`voxloom serve` and `voxloom tick --until-idle` share one Scheduler. Private servers stay up. NAS and developer machines wake every few minutes, drain due work, and exit. UI dashboards stay frozen. DingTalk is trigger and delivery only. CLI, tick, and the background Scheduler are the control plane.

---

## Background & Motivation

### Current state

The shipped object model lives in `src/domain.ts` and `src/storage/registry.ts` (working-tree `SCHEMA_VERSION` 14; last committed version is 13):

| Object | Role today |
| --- | --- |
| `AgentDefinition` | Versioned config: display name, instructions, model, `assistant`/`coding` packs, limits, KnowLoom KB. Closest analog of Bot, but not an identity. |
| `ChannelConnection` | DingTalk credentials, health, default agent, streaming card, reaction emoji. Secrets in `CredentialStore`. |
| `ConversationInstallation` | Fuses Thread + SurfaceBinding: `(provider, connectionId, conversationId)` unique key, isolated `workspaceId`, agent revision policy, optional `codingWorkspaceId`. |
| `CodingWorkspaceDefinition` | Operator-authorized absolute directory. No node, labels, capacity, or lease. |
| `RunReceipt` / table `runs` | Inbox-scoped assistant turn receipt (`inbox_id` PK). Not the product Run. |
| Coding tasks | Workspace SQLite `coding_tasks` plus registry `coding_task_schedule`. Scheduler, integration, and notification are three loops. |
| Automation WIP | `execution_nodes`, `workspace_pools`, `routines` (interval only), fused `automation_jobs`, `resource_leases` tied to `job_id`. |

Runtime remains channel-blind. `GenericRunInput.workspaceRoot` already exists in `src/runtime/runtime-host.ts` and is used by `AutomationScheduler` for read-only routine work. Write sessions still require `repositoryRoot` and refuse `workspaceRoot`.

Control plane mutations already go through revision-checked `AdminService`. `voxloom connect` is a small apply flow over `@aerie/agent-core` (`src/connect-cli.ts`); there is no general desired-state document.

### Pain points

1. **Two schedulers, two work models.** `AppHost.start` in `src/app.ts` starts `Dispatcher`, `CodingTaskScheduler`, `CodingNotificationScheduler`, and `AutomationScheduler`. `voxloom tick` (`src/automation/tick-host.ts`) drains only automation jobs. A NAS wake cannot finish a coding task that was already admitted.
2. **Job fused with Run.** `automation_jobs` stores status, `attempt_count`, `lease_owner`, `lease_until`, result text, and `UNIQUE(routine_id,scheduled_for)` on one row. Crash recovery cannot distinguish “this Job is still open” from “this attempt died.” There is no product Checkpoint table.
3. **Identity is missing.** An Agent is config. A conversation installation is a DingTalk binding plus a workspace. There is no Team policy, no Template, no Experience aggregate, no SurfaceBinding independent of Thread.
4. **Machines are implied.** Coding workspaces and `resource-workspacesDir` are paths. The WIP `ExecutionNode` is local-only, auto-created by `ensureLocalAutomationResources()`, with labels `[local, process.platform, process.arch]` and `maxConcurrentRuns: 1`. Capacity, tools, workspace kinds, and tightening-merge do not exist.
5. **CLI is incomplete relative to the Phase 1 contract.** Missing: `node register`, `worker start`, `routine pause|resume|history`, `job watch`, `lease show`, `resource plan`, `validate|plan|apply`. Already present and kept: `node list|show|configure|enable|disable`, `workspace-pool add|list|show|configure|enable|disable`, `job list|show|plan|cancel|retry` (`job plan` defaults `--node` to the local node), `lease list`, `routine add|list|show|update|enable|disable|run-now`.
6. **Tick cannot be the NAS control plane yet.** No systemd timer unit; only `deploy/systemd/voxloom-serve.service`.

### Why scheduling cannot wait

Bot/Team without leases would keep writing to pre-authorized paths. Coding tasks already occupy machines (exclusive git integration via `coding_integration_leases`). Routines already allocate `resource-workspaces/run-<uuid>`. Phase 1 must make that occupancy first-class so identity work does not bake in a second placement model.

---

## Target Goals & Non-Goals

### Goals

- One Supervisor control loop (`AppHost` / tick host / worker host) whose model calls are bounded Runs through existing `RuntimeHost.run` / `runCodingTask`.
- One Scheduler implementation used by `serve`, `tick --until-idle`, and `worker start`.
- First-class **process role** Supervisor, and first-class persisted entities: Bot, Team, Template, Thread, Experience, Routine, Job, Run, Checkpoint, Trigger, ExecutionNode, WorkspacePool, ResourceLease, SurfaceBinding. Supervisor is not a SQLite table.
- Compatible migration from existing Agent, Installation, CodingWorkspace, CodingTask, and the SCHEMA 14 automation tables. No wipe of `~/.voxloom`.
- Auto-assign workspaces under registered WorkspacePools only, with tightening-merge authorization.
- Restore DingTalk as a SurfaceBinding: trigger + delivery, not an identity container.
- CLI + Skill coverage for the required command set and declarative `validate → plan → apply` with stable `--json`.
- Local scale: 1 executing node, tens of Bots, hundreds of Routines, low tens of concurrent Runs, 30s lease (current `leaseMs` in `AppHost` and `tick-host`).

### Non-Goals (Phase 1)

- UI dashboard changes. `src/admin/console-server.ts` and `src/admin/console-assets.ts` stay frozen. Console may continue to call existing Agent/Installation/task AdminService methods; it must not grow Bot/Team/Routine screens.
- Remote execution. ExecutionNode may be modeled and registered; only `local=true` nodes execute. No worker RPC, no Python sidecar, no second binary.
- Channel-aware Runtime APIs. Runtime still receives generic instructions, repository, capabilities, and opaque correlation ids.
- Moving credentials into directory assignment. `CredentialStore` remains the secret store.
- Multi-Team membership, multi-region placement, GPU scheduling, or network sandbox enforcement beyond recording `networkPolicy` on the merged policy snapshot.
- Making foreground DingTalk assistant streaming a Scheduler Job. Streaming cards, reactions, and inbox leases stay on `Dispatcher` (see Key Decision 4).
- Cron expressions, calendar windows, or a second schedule parser. Schedule Triggers are interval + `firstRunAt` / `nextRunAt`.
- Rewriting Flyclaw Runtime checkpoint internals. Product Checkpoint is a VoxLoom table; Runtime `lookup_submission` remains the idempotent model-call recovery path.

---

## Proposed Design

### Architecture

```mermaid
flowchart TB
  subgraph controlPlane [Control plane - one compiled executable]
    CLI["CLI / Skill / validate-plan-apply"]
    Admin["AdminService revision-checked"]
    Registry["Registry SQLite SCHEMA 15+"]
    Supervisor["Supervisor: AppHost / TickHost / WorkerHost"]
    Scheduler["Scheduler"]
    Planner["Resource Planner tightening-merge"]
  end

  subgraph surfaces [Surfaces]
    DingTalk["DingTalk Channel adapter"]
    Inbox["inbox / outbound / message_effects"]
  end

  subgraph identity [Identity]
    Template
    Bot
    Team
    Thread
    Experience
    SurfaceBinding
  end

  subgraph work [Work]
    Routine
    Trigger
    Job
    Run
    Checkpoint
  end

  subgraph resources [Resources]
    ExecutionNode
    WorkspacePool
    ResourceLease
  end

  Runtime["RuntimeHost in-process channel-blind"]

  CLI --> Admin
  Admin --> Registry
  DingTalk --> Inbox
  Inbox --> Supervisor
  Supervisor --> Scheduler
  Scheduler --> Planner
  Planner --> ResourceLease
  Scheduler --> Run
  Run --> Runtime
  Registry --> identity
  Registry --> work
  Registry --> resources
```

The Supervisor is a process role (serve / tick / worker), not a persisted entity. It is not a model call. `RuntimeHost` already refuses a second in-process Runtime (`activeHost` in `src/runtime/runtime-host.ts`); the Supervisor owns that singleton for the process lifetime.

### Two host modes, one Scheduler

```text
voxloom serve              # Supervisor: Channel/Event + Scheduler + in-process worker
voxloom tick --until-idle  # Supervisor: Scheduler + worker, drain due work, exit
voxloom worker start       # Supervisor: Scheduler + worker, no Channel connect
```

| Mode | Channel / Dispatcher | Scheduler | RuntimeHost | Exit |
| --- | --- | --- | --- | --- |
| `serve` | Yes (`DingTalkAdapter.connect`, `Dispatcher.start`) | Poll forever | Process lifetime | SIGINT/SIGTERM |
| `tick --until-idle` | No | `runUntilIdle` | Process lifetime of the tick | Idle or `--max-jobs` |
| `worker start` | No | Poll forever | Process lifetime | SIGINT/SIGTERM |

Shared code path:

```text
src/supervisor/host.ts          # start/stop Runtime, Registry, Scheduler, optional Channel
src/scheduler/scheduler.ts      # materialize Triggers, claim Runs, heartbeat, reclaim
src/scheduler/planner.ts        # tightening-merge + local placement
src/scheduler/executors/*.ts    # routine-assistant, coding-job
src/automation/tick-host.ts     # becomes a thin wrapper over Supervisor.start({ mode: "tick" })
src/app.ts AppHost              # Supervisor.start({ mode: "serve" })
```

`AutomationScheduler` becomes the Routine executor behind one `Scheduler`. `CodingTaskScheduler` stays running until its schedule rows are backfilled into Jobs/Runs and doctor reports zero stranded `coding_task_schedule` rows (see Track 2 cutover and Track 2 PR T2c). After that cutover, coding execute also sits on the same Scheduler.

**Tick drain set (Phase 1):** reclaim expired Runs/Leases → expire Task Workspace directories past TTL → `materializeDueRoutines` (even while Runs are in flight) → claimable Runs (routine and, after T2c, coding) → ResourceLease heartbeat. CodingExecutor always calls `ensureCodingTaskNotification` after a terminal outcome, including on tick/worker with no Channel. That inserts `coding_notification_schedule` so the next `serve` can deliver. Tick must not call `DingTalkAdapter.send`.

**Worker vs serve on one data dir:** SQLite claim leases already serialize inbox, coding, automation, integration, and outbound work. Two Supervisor processes may compete for Runs; that is allowed. Operators should not run two writers against one bound-repo without the exclusive ResourceLease, which the planner enforces. `RuntimeHost`'s in-process singleton is per process, not per data dir (console + serve already coexist).

### Current → Phase 1 object mapping

| Current | Phase 1 | Migration posture |
| --- | --- | --- |
| Process `AppHost` / `serveApp` | Supervisor | Rename in docs and new module; `AppHost` can remain a type alias for one release. |
| `AgentDefinition` + `agents` / `agent_revisions` | Bot identity + bound Template revision | Keep `agents.agent_id` as durable Bot id. Domain type `Bot`. CLI `bot` canonical, `agent` alias. |
| Agent config fields (instructions, model, packs, limits, KB) | Template | Seed one Template per existing Agent. Bot references `templateId` + follow/pin policy. |
| *(none)* | Team | New aggregate. Existing Bots have `teamId = null`. |
| `ConversationInstallation` workspace + lifecycle | Thread | Keep `installation_id` as `thread_id`. Workspace SQLite stays the Thread store. |
| `installations (provider, connection_id, conversation_id)` | SurfaceBinding | Split into `surface_bindings`. DingTalk lookup becomes binding → Thread. |
| Installation messages, knowledge, coding task ledger | Experience | One Experience per Thread; content remains in Thread Workspace SQLite. Registry row is identity + allocation. |
| `routines` interval row | Routine + Trigger | Add `trigger_kind` / `trigger_spec_json`. Interval becomes `schedule`. |
| `automation_jobs` fused row | Job + Run + ResourceLease(runId) | Split tables. Preserve `UNIQUE(routine_id, scheduled_for)` on Job. |
| `coding_tasks` + `coding_task_schedule` | Job (`kind=coding`) + Run | Job id stays `coding-task:${inboxId}`. Workspace row remains Experience projection. |
| `coding_task_events` | Checkpoint (control-plane subset) + Experience events | Recovery-critical events copied to registry `checkpoints`. Full log stays in workspace. |
| `coding_task_runs` | Runtime child/parent receipts on Experience | Not the product Run. Product Run is the Scheduler attempt. |
| Table `runs` (`inbox_id` PK) | Channel assistant receipt | Unchanged name. Docs call it `RunReceipt`, never product Run. |
| `coding_workspaces` | Authorized repository + optional bound-repo lease target | Table remains. Not a WorkspacePool. Policy may name it. |
| `~/.voxloom/workspaces/<workspaceId>` | Thread Workspace | Register as Thread-kind allocation under the local default pool; keep path. |
| `~/.voxloom/resource-workspaces/run-*` | Task Workspace | Continue allocating under pool `rootPath`. |
| `ensureLocalAutomationResources()` | Local ExecutionNode bootstrap | Keep. Add `node register` for explicit metadata / remote inventory. |
| `ResourceLease.jobId` | `ResourceLease.runId` | Migrate in place; only a Run occupies a machine. |
| `job plan` CLI | `voxloom resource plan --job` | Keep `job plan` as alias; same default `--node` = local node. |
| `node configure` | stays canonical for revision-checked metadata | `node register` is create/refresh only. |

Offline Bots occupy no ExecutionNode. Their Routines and Jobs persist. Only a Run acquires a ResourceLease.

---

### Track 1 — Template, Bot, Team, Thread, Experience, SurfaceBinding

#### Template

Reusable, versioned configuration. Extracted from today's `AgentDefinition` config, not from identity.

```ts
interface Template {
  templateId: string;
  displayName: string;
  instructions: string;
  modelId: string;
  capabilityPacks: Array<"assistant" | "coding">;
  limits: AgentLimits; // existing src/domain.ts agentLimitsSchema
  knowloomKb: string | null;
  resourcePolicy: ResourcePolicy; // see tightening-merge
  enabled: boolean;
  revision: number;
}
```

Mutations increment revision and append `template_revisions`, same pattern as `Registry.#recordCurrentAgentRevision`.

#### Bot

Persistent identity. Least-breakage: evolve `AgentDefinition` in place.

```ts
interface Bot {
  botId: string;          // === agents.agent_id
  displayName: string;
  templateId: string;
  templateRevisionPolicy: "follow_latest" | "pinned";
  pinnedTemplateRevision: number | null;
  teamId: string | null;  // at most one Team
  resourcePolicy: ResourcePolicy | null; // Bot layer; null = skip
  enabled: boolean;
  revision: number;
}
```

`agents` is identity + pointers, not a second config store. After Track 1 lands, `getAgent` / `AgentDefinition` is a JOIN of Bot + the resolved Template revision (`follow_latest` or pinned). `createAgent`, `updateAgent`, and `voxloom connect --agent` write a new Template revision in the same revision-checked transaction as the Bot row. Frozen console keeps posting `agentCreateSchema`; AdminService maps those fields onto Template. Additive JSON keys `templateId` / `teamId` / `botId` (`botId === agentId`) are allowed.

Resolved config at admission:

1. Load Bot (identity, team, policies).
2. Resolve Template revision (follow latest or pinned).
3. Snapshot `{ botId, botRevision, templateId, templateRevision, capabilityPacks, limits, instructions, modelId, knowloomKb, mergedResourcePolicy }` onto the Job.

In-flight Jobs never observe a later Template or Bot edit. This is the same snapshot rule coding tasks already use (`agentSnapshot` / `authoritySnapshot` in `src/coding/task-model.ts`).

CLI: `voxloom bot add|list|show|update|enable|disable` reuses today's Agent flags (`--name --model --instructions --capabilities --knowloom-kb` and limit flags). `voxloom agent …` remains a compatibility alias that speaks Bot JSON with both `botId` and `agentId` equal.

#### Team

Policy and default pools. A Team does not own a machine.

```ts
interface Team {
  teamId: string;
  displayName: string;
  resourcePolicy: ResourcePolicy;
  enabled: boolean;
  revision: number;
}
```

Example policy (operator-facing YAML, stored as JSON in SQLite):

```yaml
resourcePolicy:
  requiredLabels: [linux, trusted]
  preferredWorkspacePool: engineering
  # omit allowedWorkspacePoolIds (null) = unconstrained at this layer.
  # [] would tighten to empty and fail admit.
  maxConcurrentRuns: 6
  workspaceMode: task-worktree   # assistant Routines; coding still bound-repo
  networkPolicy: restricted
  writeExclusive: true
```

`preferredWorkspacePool` is a pool id or a stable pool name unique per node. Phase 1 stores ids; names are display-only unless `apply` resolves them.

#### Thread

Conversation-scoped durable instance, independent of Channel.

```ts
interface Thread {
  threadId: string;       // === installations.installation_id
  workspaceId: string;    // unchanged, UNIQUE
  botId: string;
  state: "active" | "paused" | "unbound_retained";
  botRevisionPolicy: "follow_latest" | "pinned";
  pinnedBotRevision: number | null;
  codingWorkspaceId: string | null; // authorized repo; Phase 1 coding write root
  resourcePolicy: ResourcePolicy | null; // Thread layer in tightening-merge
  enabled: boolean;
  revision: number;
}
```

Lifecycle semantics stay those of Slice 4 (`docs/superpowers/specs/2026-08-21-voxloom-agent-capabilities-and-coding-tasks-design.md` §5): pause refuses new admission; in-flight Jobs finish with their snapshot; unbind retains data.

#### SurfaceBinding

```ts
interface SurfaceBinding {
  bindingId: string;
  threadId: string;
  provider: "dingtalk";
  connectionId: string;
  conversationId: string;
  enabled: boolean;
  revision: number;
}
```

Unique `(provider, connectionId, conversationId)`. One Thread may have one DingTalk binding in Phase 1 (preserves today's 1:1 installation). The unique key moves off `installations`.

Dispatcher change: `Registry.findInstallation(provider, connectionId, conversationId)` becomes `findSurfaceBinding` → `getThread`. Public AdminService may still return a compatibility `ConversationInstallation` view during rollout so frozen console routes keep working.

#### Experience

Durable memory of a Thread: retained messages, static/dynamic knowledge, coding/job history, notification state. Content already lives in `WorkspaceStore` (`src/workspaces/workspace-store.ts`). Phase 1 adds a registry identity so Experience is addressable in CLI/Skill/apply without implying a second content store.

```ts
interface Experience {
  experienceId: string;
  threadId: string;              // UNIQUE
  workspaceKind: "thread";
  workspaceAllocationId: string; // Thread Workspace allocation
  revision: number;
}
```

`voxloom experience show --thread ID` reads AdminService projections already used by `installationKnowledge` and `task list`. No Experience mutation API beyond existing knowledge/task operations.

#### Bot Workspace

Created only after `ensureDefaultWorkspacePool` has a root. Path:

```text
<pool.rootPath>/bot/<botId>/
```

`voxloom agent add` / `bot add` must call `ensureLocalAutomationResources()` (or no-op if the default pool already exists) before mkdir. If the operator has no writable pool (should not happen after `init`), skip the directory; the Bot row still commits. Phase 1 does not write Bot-private files into that directory. It is not the Thread conversation store and not a git repo. Offline Bots keep the directory if created; they still hold no ResourceLease.

---

### Track 2 — Routine, Trigger, Job, Run, Checkpoint

#### Trigger

A Routine has exactly one Trigger in Phase 1.

```ts
type TriggerKind = "schedule" | "event" | "manual" | "channel";

interface Trigger {
  kind: TriggerKind;
  // schedule
  everySeconds?: number;          // existing routines.every_seconds
  nextRunAt?: number;
  // event
  eventKey?: string;              // e.g. "coding.job.completed"
  // channel
  threadId?: string;              // optional filter; channel admission usually bypasses Routine
  // manual has no extra spec
}
```

Materialization:

| Kind | Producer | Job identity |
| --- | --- | --- |
| `schedule` | `Scheduler.materializeDueRoutines` (today `Registry.materializeDueRoutines`) | `UNIQUE(routine_id, scheduled_for)` |
| `manual` | `voxloom routine run-now` (today `enqueueRoutineNow`) | Job `kind=routine`, `source.type=cli`. `scheduled_for` bumped by 1 ms if needed to satisfy `UNIQUE(routine_id, scheduled_for)` (unchanged). |
| `event` | Scheduler hook after terminal Job/Run (Phase 1 persists spec; first consumer is optional `eventKey` match, no fan-out graph) | New Job per firing; no unique on event |
| `channel` | `IntakeRouter` coding admission | Job id `coding-task:${inboxId}` (today `codingTaskIdForInbox`) |

Channel assistant messages do **not** create Jobs. They remain `Dispatcher` foreground Runs with streaming cards (`src/dispatch/stream-delivery.ts`). Channel coding messages do create Jobs.

Routine execution in Phase 1 stays assistant-capable Bots only, matching `Registry.createRoutine` which currently requires `capabilityPacks.includes("assistant")`. Coding Jobs come from channel admission (and `task retry`), not from interval Routines, unless a later PR explicitly adds a coding Routine kind.

#### Job

Durable unit of work. Not an execution attempt.

```ts
type JobKind = "routine" | "coding";
type JobStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

interface Job {
  jobId: string;
  kind: JobKind;
  source: { type: "routine" | "channel" | "cli" | "event"; id: string };
  routineId: string | null;
  routineRevision: number | null;
  scheduledFor: number | null;
  threadId: string | null;
  botId: string;
  botRevision: number;
  templateId: string;
  templateRevision: number;
  payload: {
    message: string;
    codingTaskId?: string;          // === jobId for coding
    codingWorkspaceId?: string;     // authorized repo; required for coding
  };
  resourceRequest: ResourcePolicy | null; // Task explicit layer
  mergedPolicy: ResourcePolicy;           // snapshot at admission
  status: JobStatus;                      // stored rollup; see below
  revision: number;
  createdAt: number;
  updatedAt: number;
}
```

There is no `kind=manual` and no `suspended` status. `run-now` is `kind=routine` with `source.type=cli`.

`UNIQUE(routine_id, scheduled_for)` remains the catch-up de-dupe for schedule Triggers (`INSERT OR IGNORE` in `materializeDueRoutines`). Coding Jobs keep uniqueness via `job_id = coding-task:${inboxId}`.

**Job.status rollup** (written in the same transaction as the Run change; not derived only in memory):

| Latest Run | Job.status |
| --- | --- |
| none (migrated queued fused job only) | `queued` |
| `queued` | `queued` |
| `running` or `cancel_requested` | `running` |
| `completed` | `completed` |
| `failed` and no newer queued Run | `failed` |
| `cancelled` and no newer queued Run | `cancelled` |

New admit (channel, schedule, run-now) inserts Job + Run attempt 1 `queued` in one Registry transaction. The only legal Job-without-Runs case is a migrated fused row that was `queued` with `attempt_count=0`; the first claim inserts Run attempt 1.

Compatibility rollups on `job show --json` for one release (additive, no removals): `attemptCount` = `COUNT(runs)`, `leaseOwner` / `leaseUntil` / `availableAt` / `resultText` / `errorText` copied from the latest Run.

#### Run

One execution attempt. SQLite table: `execution_runs` (avoids collision with inbox `runs`). Domain type: `Run`.

```ts
type RunStatus =
  | "queued"
  | "running"
  | "cancel_requested"
  | "completed"
  | "failed"
  | "cancelled";

interface Run {
  runId: string;
  jobId: string;
  attempt: number;              // 1-based; assigned when the Run row is inserted
  status: RunStatus;
  availableAt: number;          // claim predicate; defer = now + pollMs
  workerId: string | null;      // lease owner while running
  leaseUntil: number | null;
  heartbeatAt: number | null;
  cancelRequested: boolean;
  nodeId: string | null;
  runtimeSessionId: string;
  runtimeRunId: string;
  clientRequestId: string;      // voxloom:${jobId}:run:${runId}
  resultText: string;
  errorText: string;
  startedAt: number | null;
  completedAt: number | null;
  revision: number;
}
```

Claim predicate (today on `automation_jobs`; Phase 1 on `execution_runs`, plus Job-without-Runs as above):

```sql
available_at <= ? AND (
  status = 'queued'
  OR (status IN ('running','cancel_requested') AND lease_until < ?)
)
```

Retry (`voxloom job retry` / `task retry`) creates a **new Run** on the same Job with `availableAt=now`. It does not flip a fused row. Experience `coding_tasks.attemptCount` becomes `COUNT(execution_runs)` for that job id (cumulative, including retries). Today's `requestRetry` resets workspace `attemptCount` to 0; document the JSON change and keep `task show --json` emitting that cumulative count.

Cancel:

- Queued Job with only queued Runs: Job+Run → `cancelled` in one transaction. No Runtime call.
- Running coding Run: set `cancel_requested`, call `cancelCodingTask` when `parentRuntimeRunId` exists, then terminal `cancelled` when the executor observes it (same as `CodingTaskScheduler` today).
- Running routine Run: set `cancel_requested`. `RuntimeHost.run` has **no** cancel API. The executor must not invent one. If the in-process `run()` returns after cancel was requested, mark the Run `cancelled` and **do not** call `complete`. If the process dies, lease expiry reclaims.

Transient executor throws on coding work: mark the Run `failed` (retryable), then enqueue Run N+1 if Thread `maxConcurrentTasks` snapshot and attempt policy allow. `correlationId` passed to `RuntimeHost.run` / `runCodingTask` is `${jobId}:run:${runId}` so `clientRequestId` becomes `voxloom:${jobId}:run:${runId}`. `sessionScopeId` stays job-scoped (`coding-task:${taskId}` or `automation:${routineId}:${jobId}`). Do not encode `attempt_count` or `operator.retry` counts in the id. Retry Run 2 must not `lookup_submission` hit Run 1.

#### Checkpoint

Product recovery points for a Run. This is not Flyclaw's internal session checkpoint.

```ts
interface Checkpoint {
  checkpointId: string;
  runId: string;
  sequence: number;            // UNIQUE(runId, sequence)
  kind:
    | "admitted"
    | "claimed"
    | "lease.acquired"
    | "runtime.started"
    | "heartbeat"
    | "execution.completed"
    | "execution.failed"
    | "integration.started"
    | "integration.completed"
    | "integration.conflict"
    | "notification.enqueued";
  payloadDigest: string;       // sha256 of canonical JSON
  payload: Record<string, unknown>; // small; no secrets, no full transcripts
  createdAt: number;
}
```

Heartbeat Checkpoints are rate-limited: persist at most one per lease period (30s), not every `leaseMs/3` in-memory heartbeat. Coding workspace `coding_task_events` continues as the verbose Experience log; Scheduler writes the control-plane subset above.

Resume rule: an expired running Run is not mutated in place into a new attempt. The reclaim path writes `execution.failed` (reason `lease_expired`), releases the ResourceLease, and enqueues Run N+1 if the Job is still open. Runtime submission for Run N remains idempotent if the same process actually still holds the in-memory work; a new process must not reuse Run N's `clientRequestId`.

#### Routine CLI semantics

| Command | Meaning |
| --- | --- |
| `pause` / `resume` | Canonical. Map to `routines.enabled` (0/1) plus `paused_at`. |
| `enable` / `disable` | Aliases for resume/pause for one release. |
| `history` | Same payload as `job list --routine ID` plus each job's latest Run. |
| `run-now` | Manual Trigger; does not change `next_run_at` (already true). |
| `update` | Revision-checked; may change Trigger spec, Bot, message, pool request. |

---

### Track 3 — ExecutionNode, WorkspacePool, ResourceLease, workspace kinds

#### ExecutionNode

```ts
interface ExecutionNode {
  nodeId: string;
  displayName: string;
  labels: string[];            // [local, linux, gpu, trusted, ...]
  cpuMillis: number | null;
  memoryBytes: number | null;
  diskBytes: number | null;
  maxConcurrentRuns: number;   // existing
  tools: string[];             // advertised capabilities, advisory in Phase 1
  local: boolean;              // UNIQUE(is_local) WHERE is_local=1
  status: "ready" | "disabled" | "offline";
  lastHeartbeatAt: number;
  enabled: boolean;
  revision: number;
}
```

Phase 1 execute filter:

```text
node.local && node.enabled && node.status != "disabled"
&& (now - lastHeartbeatAt) <= 120_000
```

Remote rows (`local=false`) are inventory only. Planner returns `runnable: false, reason: "remote execution is not enabled in Phase 1"`. `lastHeartbeatAt` for remote stays 0.

`voxloom node register`:

- Default: refresh or create the local node (same as `ensureLocalExecutionNode`, but operator-supplied `--name`, `--labels`, `--max-concurrent-runs`).
- `--remote`: insert a non-local inventory node. Cannot set `is_local=1`. Cannot be the claim target.

`voxloom node configure` remains the revision-checked patch for an existing node (`--expected-revision`, same flags as today in `src/cli.ts`). Register is create/refresh; configure is update.

Bootstrap: `voxloom init`, `serve`, `tick`, and `worker start` still call `ensureLocalAutomationResources()`. That function must remain idempotent (it already is).

Local labels today: `["local", process.platform, process.arch]` (`darwin`/`linux`, `arm64`/`x64`). Do **not** auto-add `trusted`. Operators who need Team policies with `requiredLabels: [trusted]` must label the node explicitly. Auto-trusting a laptop would silently satisfy restricted Team policy.

#### WorkspacePool

```ts
interface WorkspacePool {
  workspacePoolId: string;
  nodeId: string;
  displayName: string;
  rootPath: string;            // absolute, UNIQUE, realpath'd
  labels: string[];
  allowedModes: Array<"task-worktree" | "bound-repo" | "thread" | "bot" | "artifact">;
  maxConcurrentLeases: number; // capacity
  cleanupPolicy: {
    taskWorkspaceTtlMs: number;     // default 7d for managed pools
    artifactTtlMs: number;          // default 7d
    deleteThreadWorkspace: false;   // never auto-delete
  };
  enabled: boolean;
  revision: number;
}
```

`createWorkspacePool` already requires an existing directory (`realpathSync` + `lstatSync.isDirectory`). Keep that: VoxLoom never scans the machine for writable directories and never creates pool roots except the managed default `paths.resourceWorkspacesDir` (`ensureDefaultWorkspacePool` already `mkdirSync` that one). The default pool's `allowedModes` must include `bound-repo` and `task-worktree`.

#### Four workspace kinds

| Kind | Purpose | Path rule | Phase 1 executor |
| --- | --- | --- | --- |
| Bot Workspace | Bot-private files | `<pool>/bot/<botId>` after default pool exists | mkdir only; no Run lease |
| Thread Workspace | Experience SQLite | Keep `paths.workspacesDir/<workspaceId>` (not under pool `rootPath`) | Record as `kind=thread` allocation. Do **not** require `thread ∈ allowedModes`. |
| Task Workspace | Per-Run scratch for **read-only routine** Runs | `<pool>/run-<allocationId>` | RoutineExecutor `workspaceRoot` |
| Artifact Workspace | Outputs that outlive a Run | `<pool>/artifact/<jobId>/<runId>` | **Schema-ready, unused.** No copy step in Phase 1 executors. |

Authorized coding repositories stay in `coding_workspaces`. They are not a fifth kind and not a WorkspacePool.

**Coding write path (frozen for Phase 1):** `TaskRunner` continues to pass `repositoryRoot: coding_workspaces.rootPath` (`src/coding/task-runner.ts`). Integration stays `runtime.coding.merge_child_worktree` against that session. The planner takes an exclusive ResourceLease of `workspaceKind: "bound-repo"` on that registered path. The path is **not** required to sit under the pool `rootPath`; the chosen local pool still counts the lease against `maxConcurrentLeases`.

Do **not** register an empty `resource-workspaces/run-*` directory as a write `repositoryRoot`. `RuntimeHost.#ensureSession` already throws on write + `workspaceRoot`.

Phase 1 **kind-specific placement** (see `placementMode` below) ignores parent-layer `workspaceMode` for execution:

- `kind=coding` with an authorized repo → always `bound-repo` on `coding_workspaces.rootPath`.
- `kind=routine` → always `task-worktree` Task Workspace (`workspaceRoot`, read-only). A Team that sets `workspaceMode: task-worktree` for assistant Routines does **not** fail coding admit.

Task-worktree **coding** (clone the authorized repo into a Task Workspace, then merge back) is schema-ready only. Phase 1 rejects it solely when the **Task** layer (`Job.resourceRequest.workspaceMode === "task-worktree"`) asks for it. Template/Team/Bot/Thread `workspaceMode: task-worktree` is a routine preference, not a coding veto.

Write tasks exclusive by default: planner will not place a second write Run on the same authorized repository path. Read-only routine Runs may share a pool up to pool/node caps.

Cleanup: Scheduler tick deletes released Task Workspace directories older than `cleanupPolicy.taskWorkspaceTtlMs` (default 7d). Artifact TTL is recorded but unused. Thread and Bot directories are never auto-deleted. `resource_leases.allocation_path` must **not** stay globally UNIQUE across released rows (today it is UNIQUE and paths accumulate). Replace with a partial unique index `UNIQUE(allocation_path) WHERE state='active'`.

#### ResourceLease

```ts
interface ResourceLease {
  leaseId: string;
  runId: string;
  jobId: string;                 // denormalized; keep for job show / lease list JSON
  nodeId: string;
  workspacePoolId: string;
  workspaceKind: "task" | "artifact" | "bound-repo";
  workspaceAllocationId: string;
  allocationPath: string;
  acquiredAt: number;
  expiresAt: number;             // == current lease_until
  heartbeatAt: number;
  workerId: string;
  state: "active" | "released" | "expired";
}
```

Lease is 30s (`leaseMs` in `AppHost` and `tick-host`). In-memory heartbeat:

- RoutineExecutor: `Math.max(250, floor(leaseMs/3))` (today `AutomationScheduler`)
- CodingExecutor: `Math.max(25, floor(leaseMs/3))` (today `CodingTaskScheduler`)

At 30s both equal 10s. Unify the helper to `Math.max(250, floor(leaseMs/3))` in the shared Scheduler so coding no longer uses the 25 ms floor.

Crash reclaim: `execution_runs.status IN ('running','cancel_requested') AND lease_until < now`. Active leases for that Run flip to `expired`, then a new Run may acquire a new allocation.

Git integration remains serial per Thread via `IntegrationCoordinator` (`src/coding/integration-coordinator.ts`) and `coding_integration_leases`. ResourceLease does not replace that mutex.

---

### Tightening-merge algorithm

Authorization **tightens, never loosens**. Selection (preferred pool) lets the more specific layer win only if that pool remains inside the tightened allow-list.

Fold **least-specific to most-specific**. `mergePolicy(upper, lower)` treats `lower` as the more specific layer. Null layers are skipped.

```text
system → Template → Team → Bot → Thread → Task explicit
```

```ts
interface ResourcePolicy {
  requiredLabels: string[];
  preferredWorkspacePoolId: string | null;
  allowedWorkspacePoolIds: string[] | null; // null = unconstrained at this layer
  maxConcurrentRuns: number | null;         // null = unconstrained at this layer
  workspaceMode: "task-worktree" | "bound-repo" | null;
  networkPolicy: "open" | "restricted" | null;
  writeExclusive: boolean | null;
  authorizedCodingWorkspaceIds: string[] | null;
}

const MODE_RANK = { "bound-repo": 2, "task-worktree": 1 } as const;
const NET_RANK = { restricted: 2, open: 1 } as const;

function uniqueSorted(items: string[]): string[] {
  return [...new Set(items)].sort();
}

function intersectNullable(
  a: string[] | null,
  b: string[] | null,
): string[] | null {
  if (a === null) return b === null ? null : uniqueSorted(b);
  if (b === null) return uniqueSorted(a);
  return uniqueSorted(a.filter((id) => b.includes(id)));
}

function minNullable(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

function tighter<T extends string>(
  a: T | null,
  b: T | null,
  rank: Record<T, number>,
): T | null {
  if (a === null) return b;
  if (b === null) return a;
  return rank[b] >= rank[a] ? b : a;
}

function mergePolicy(upper: ResourcePolicy, lower: ResourcePolicy): ResourcePolicy {
  const requiredLabels = uniqueSorted([
    ...upper.requiredLabels,
    ...lower.requiredLabels,
  ]);

  const allowed = intersectNullable(
    upper.allowedWorkspacePoolIds,
    lower.allowedWorkspacePoolIds,
  );
  if (allowed !== null && allowed.length === 0) {
    throw new PolicyConflictError("allowed workspace pools tighten to empty");
  }

  let preferred = lower.preferredWorkspacePoolId ?? upper.preferredWorkspacePoolId;
  if (preferred !== null && allowed !== null && !allowed.includes(preferred)) {
    preferred = upper.preferredWorkspacePoolId;
    if (preferred !== null && allowed !== null && !allowed.includes(preferred)) {
      preferred = null;
    }
  }

  const authorizedCoding = intersectNullable(
    upper.authorizedCodingWorkspaceIds,
    lower.authorizedCodingWorkspaceIds,
  );
  if (authorizedCoding !== null && authorizedCoding.length === 0) {
    throw new PolicyConflictError("authorized coding workspaces tighten to empty");
  }

  return {
    requiredLabels,
    preferredWorkspacePoolId: preferred,
    allowedWorkspacePoolIds: allowed,
    maxConcurrentRuns: minNullable(upper.maxConcurrentRuns, lower.maxConcurrentRuns),
    workspaceMode: tighter(upper.workspaceMode, lower.workspaceMode, MODE_RANK),
    networkPolicy: tighter(upper.networkPolicy, lower.networkPolicy, NET_RANK),
    writeExclusive:
      upper.writeExclusive === true || lower.writeExclusive === true
        ? true
        : (upper.writeExclusive ?? lower.writeExclusive),
    authorizedCodingWorkspaceIds: authorizedCoding,
  };
}

function systemPolicy(input: {
  localDefaultPoolId: string;
  localPoolIds: string[]; // all enabled WorkspacePools on the local node
}): ResourcePolicy {
  return {
    requiredLabels: ["local"],
    preferredWorkspacePoolId: input.localDefaultPoolId,
    allowedWorkspacePoolIds: input.localPoolIds,
    maxConcurrentRuns: null,
    workspaceMode: null,
    networkPolicy: "restricted",
    writeExclusive: true,
    authorizedCodingWorkspaceIds: null,
  };
}

function foldPolicies(input: {
  template: ResourcePolicy | null;
  team: ResourcePolicy | null;
  bot: ResourcePolicy | null;
  thread: ResourcePolicy | null;
  task: ResourcePolicy | null;
  localDefaultPoolId: string;
  localPoolIds: string[];
}): ResourcePolicy {
  const layers = [input.template, input.team, input.bot, input.thread, input.task];
  return layers
    .filter((p): p is ResourcePolicy => p !== null)
    .reduce(mergePolicy, systemPolicy(input));
}

function placementMode(
  job: { kind: JobKind; payload: Job["payload"]; resourceRequest: ResourcePolicy | null },
  merged: ResourcePolicy,
): "bound-repo" | "task-worktree" {
  if (job.kind === "routine") {
    return "task-worktree";
  }
  const hasRepo =
    job.payload.codingWorkspaceId !== undefined ||
    (merged.authorizedCodingWorkspaceIds !== null &&
      merged.authorizedCodingWorkspaceIds.length > 0);
  if (!hasRepo) {
    throw new PolicyConflictError("coding Job has no authorized repository");
  }
  // Task layer only — parent task-worktree is a routine preference.
  if (job.resourceRequest?.workspaceMode === "task-worktree") {
    throw new PolicyConflictError("task-worktree coding is not enabled");
  }
  return "bound-repo";
}
```

Snapshot `mergedPolicy` **and** this resolved `workspaceMode` onto the Job at admit. Planner uses the resolved mode, not `merged.workspaceMode`.

`localPoolIds` is every enabled pool whose `nodeId` is the local ExecutionNode, not only the managed default.

**When errors fire:** `PolicyConflictError` (empty intersect, coding with no authorized repo, Task-layer task-worktree coding) fails **admit** — no Job row. Parent-layer `workspaceMode: task-worktree` is **not** an admit error. At **claim**, see `claim()`: live capacity defers `Run.availableAt += pollMs` and the transaction tries the next row; if the snapshot forbids every remaining pool, fail that Run (`errorText` policy-stale). Do not place on a pool the snapshot forbids even if Team later loosened.

Placement after merge:

1. Candidate nodes: local, enabled, heartbeat ≤ 120s, labels ⊇ `requiredLabels` (union always includes system `local`).
2. Candidate pools: on that node, enabled, in `allowedWorkspacePoolIds` if set. For `task-worktree` / artifact / bot, `allowedModes` must contain that mode. For `bound-repo`, the pool must include `bound-repo` in `allowedModes`; the git path is `coding_workspaces.rootPath` and need not be under `pool.rootPath`.
3. Prefer `preferredWorkspacePoolId` if still a candidate (Thread beats Team because Thread is folded later).
4. Reject if `writeExclusive` (default true) and an active bound-repo lease exists on the same `allocationPath`.
5. Reject if active leases on the node ≥ `min(node.maxConcurrentRuns, merged.maxConcurrentRuns ?? Infinity)`.
6. Reject if active leases on the pool ≥ `maxConcurrentLeases`.
7. Snapshot `mergedPolicy` plus `placementMode(...)` onto the Job at admit. Routine Jobs snapshot `task-worktree` even if a Team set `bound-repo`. Coding Jobs snapshot `bound-repo` even if a Team set `task-worktree`.

**Concurrency (do not silently cap Slice 4 coding):**

```text
claimCap = min(
  node.maxConcurrentRuns,
  merged.maxConcurrentRuns ?? Infinity,
  pool.maxConcurrentLeases,
)
threadCap = snapshot.limits.maxConcurrentTasks  // null = unbounded per Thread
```

A claim proceeds only if `activeCount < claimCap` and, for coding, active Runs for that `threadId` `< threadCap` when `threadCap !== null`. `maxConcurrentTasks=null` stays unbounded per Bot/Thread (Slice 4 §2.3). The WIP local node `maxConcurrentRuns: 1` applies only to automation today. After coding joins the unified Scheduler it would serialize overnight tasks. **Do not auto-raise the cap.** Doctor warns when the local node is still 1 and any enabled Bot has `coding` with `maxConcurrentTasks=null`. Operators raise it with existing `node configure --max-concurrent-runs` (or `node register` on first create).

Required unit tests:

- `requiredLabels` union includes system `local`
- Thread preferred pool beats Team when both are allowed
- Missing Bot layer is skipped
- Intersect of allowed pools empty → admit `PolicyConflictError`
- Lower preferred pool outside upper allow-list is dropped
- Later loosened Team policy cannot place a Job outside its snapshot
- Team `workspaceMode: task-worktree` + coding Job with `codingWorkspaceId` **admits** and places `bound-repo` (does not throw)
- Routine Job on a Team with `workspaceMode: bound-repo` still places `task-worktree` (no coding repo required)
- Task-layer `resourceRequest.workspaceMode: task-worktree` on a coding Job fails admit (`task-worktree coding is not enabled`)
- `maxConcurrentTasks=null` does not become 1 at the Thread layer

`voxloom resource plan` runs this without inserting a ResourceLease. `--json`:

```json
{
  "jobId": "...",
  "runnable": true,
  "reason": "resource lease is available",
  "nodeId": "...",
  "workspacePoolId": "...",
  "workspaceKind": "bound-repo",
  "workspaceMode": "bound-repo",
  "mergedPolicy": { "requiredLabels": ["local", "linux", "trusted"], "maxConcurrentRuns": 6 }
}
```

`job plan --job ID [--node ID]` is an alias; default node is the local ExecutionNode (today's `automationJobCommand`). This replaces `Registry.planAutomationJob`.

---

### Unified Scheduler

`AutomationScheduler.tick` awaits one job and no-ops while `#active` is set (`src/automation/scheduler.ts`, poll 1000 ms). `CodingTaskScheduler.tick` claims one row and fire-and-forgets into `#active: Map` (`src/coding/task-scheduler.ts`, poll 250 ms). One `tick()` body cannot both await and overlap. Split claim from execute.

```ts
class Scheduler {
  readonly #active = new Map<string, Promise<void>>();
  #claiming = false;

  /** Sync SQLite transaction: reclaim helpers not included. */
  claim(now: number): ClaimedRun | null;
  execute(claimed: ClaimedRun): Promise<void>;
  start(): void;              // setInterval 250 ms
  stop(): Promise<void>;      // wait for #active
  runUntilIdle(maxJobs?: number): Promise<SchedulerTickResult[]>;
}

interface SchedulerTickResult {
  materializedJobs: number;
  claimedRunId: string | null;
  completedRunId: string | null;
  failedRunId: string | null;
  reclaimedRunIds: string[];
  notificationEnqueued: boolean;
}
```

`claim(now)` (single-threaded via `#claiming`; overlapping interval ticks must skip if a claim is in flight). All of the following runs in **one** SQLite transaction, including `planResources` — not after the claim returns:

1. If a queued Job has zero Runs (migrated fused `attempt_count=0`), insert Run attempt 1 in this transaction.
2. Select candidate `execution_runs` rows matching `available_at<=now AND (queued OR ((running OR cancel_requested) AND lease_until<now))` ordered by `available_at, created_at, run_id`.
3. If in-process `activeCount >= claimCap`, return null without mutating remaining rows.
4. For each candidate:
   - Call `planResources` against the Job's **snapshotted** `mergedPolicy` + resolved `workspaceMode`.
   - **Live capacity** (`runnable: false` because node/pool is at cap, exclusive bound-repo lease held, or `claimCap` would be exceeded): `UPDATE execution_runs SET available_at = now + pollMs` on **this** row, then continue to the next candidate. Do not hot-loop the same head row every 250 ms (today `claimAutomationJob` skips without bumping `available_at`).
   - **Policy-stale** (`runnable: false` because every pool in the snapshot is disabled/missing, required labels match no local node, coding snapshot has no authorized repo, or the only remaining targets are remote): fail the Run (`status=failed`, `errorText=policy-stale`), rollup Job, write Checkpoint `execution.failed`, then continue to the next candidate.
   - **Runnable:** insert ResourceLease, set Run `running` with `workerId` / `leaseUntil`, return `{ job, run, lease }`.
5. If no candidate was claimed, return null.

`start()` / serve / worker interval (250 ms, coding's `DEFAULT_POLL_MS`):

1. Reclaim expired Runs/Leases; write Checkpoints; enqueue Run N+1 when the Job is still open.
2. Delete released Task Workspace dirs older than TTL.
3. `materializeDueRoutines(now)` **even when `#active.size > 0`** (today's automation loop skips this while executing; that is a bug to fix).
4. While `activeCount < claimCap`, `claim()` and `void execute(claimed)` into `#active`. Do not await inside the interval callback.

`runUntilIdle` (tick):

1. Same reclaim / cleanup / materialize.
2. `claimed = claim()`; if null and `#active` is empty, return (idle).
3. If claimed, **await** `execute(claimed)` so `--json` can report `completedRunId` / `failedRunId`.
4. Repeat until idle or `--max-jobs`.

`execute`:

1. Heartbeat every `max(250, floor(leaseMs/3))`.
2. On `PersistenceConflictError`: stop heartbeating. If coding and `parentRuntimeRunId !== ""`, call `cancelCodingTask`. **Do not** write complete/fail — the new owner owns the Run. Assistant `RuntimeHost.run` has no cancel API; the loser must ignore a later Runtime result and must not call `completeAutomationJob` / `complete`.
3. RoutineExecutor: `runtime.run({ correlationId: \`${jobId}:run:${runId}\`, requestedCapabilities: ["read"], workspaceRoot })`.
4. CodingExecutor: `TaskRunner` + integration with `repositoryRoot: coding_workspaces.rootPath` and the same `correlationId`. After a terminal Experience task (including failure/cancel), **always** call `ensureCodingTaskNotification` so `coding_notification_schedule` exists. Channel send stays on `CodingNotificationScheduler` in `serve` only.

Executors:

| Job.kind | Executor | Runtime call |
| --- | --- | --- |
| `routine` | `RoutineExecutor` | read + `workspaceRoot` Task Workspace |
| `coding` | `CodingExecutor` | write + `repositoryRoot` bound-repo |

#### Coding cutover (do not stop the old loop first)

`IntakeRouter` still admits on the inbox lane. `CodingTaskService.admit` order:

1. Insert or reuse workspace `coding_tasks` (today).
2. `ensureCodingTaskSchedule` (today).
3. **Same Registry transaction:** `INSERT OR IGNORE` Job `job_id = task_id` + Run attempt 1 if missing.

`reconcileInstallation` (called from `AppHost.start` today) must also create missing Jobs/Runs from recoverable `coding_tasks`. A crash between workspace insert and Job insert is repaired on next serve/tick/worker start.

`CodingTaskScheduler.start` remains until:

- backfill has copied every `coding_task_schedule` row into `jobs`/`execution_runs` (`INSERT OR IGNORE job_id = task_id`; queued schedules → Job queued, Run inserted only if `status` is `running`/`retry`/`cancel_requested` or on first unified claim for pure `queued`);
- doctor reports `strandedCodingSchedules: 0`;
- dual-write has been on for that binary.

Until then, unified Scheduler executes **routine** Jobs only; coding stays on `CodingTaskScheduler`. After cutover, `CodingTaskScheduler.start` is not called; `claimCodingTask` is no longer used. Old schedule rows remain for one release as a compatibility index.

Poll interval: 250 ms in serve/worker; tick is a tight loop without sleep.

---

### Sequence: DingTalk → Job

```mermaid
sequenceDiagram
  participant DT as DingTalk Stream
  participant Adapter as DingTalkAdapter
  participant Reg as Registry
  participant Disp as Dispatcher
  participant Intake as IntakeRouter
  participant Sched as Scheduler
  participant Plan as Resource Planner
  participant RT as RuntimeHost
  participant Notify as NotificationScheduler

  DT->>Adapter: chatbot event
  Adapter->>Reg: acceptEvent (dedupe transport_event_id)
  Disp->>Reg: claimInbox
  Disp->>Reg: findSurfaceBinding then Thread
  Disp->>Reg: resolve Bot + Template snapshot
  alt assistant
    Disp->>RT: run read-only Thread Workspace
    Disp->>Adapter: streaming card / outbound
  else coding
    Intake->>Reg: workspace coding_tasks then schedule then Job+Run id=coding-task:inboxId
    Intake->>Adapter: ack "queued in background"
    Disp->>Reg: completeInbox
    Note over Sched: CodingTaskScheduler until cutover; then unified claim
    Sched->>Reg: claim queued Run
    Sched->>Plan: tightening-merge; coding → bound-repo
    Plan->>Reg: ResourceLease runId jobId on coding_workspaces.rootPath
    Sched->>RT: runCodingTask repositoryRoot=authorized repo
    RT-->>Sched: parent/child receipts
    Sched->>Reg: Checkpoint + ensureCodingTaskNotification
    Notify->>Adapter: serve-only provider send
  end
```

Channel is trigger and delivery. It does not own Thread identity.

### Sequence: tick → Run

```mermaid
sequenceDiagram
  participant Cron as systemd timer / cron
  participant Tick as voxloom tick --until-idle
  participant Sup as Supervisor
  participant Sched as Scheduler
  participant Reg as Registry
  participant RT as RuntimeHost

  Cron->>Tick: start
  Tick->>Sup: ensureLocalAutomationResources
  Tick->>RT: RuntimeHost.start
  loop until idle or maxJobs
    Sched->>Reg: reclaim expired Runs/Leases
    Sched->>Reg: materializeDueRoutines
    Sched->>Sched: claim() transaction: plan + defer capacity or fail policy-stale or lease
    alt nothing claimable
      Tick-->>Cron: exit 0
    else claimed
      Sched->>RT: bounded run (correlationId=jobId:run:runId)
      Sched->>Reg: complete Run, rollup Job, release Lease
      Sched->>Reg: ensureCodingTaskNotification if coding
    end
  end
```

Tick does not call `DingTalkAdapter.connect`. Private servers that need both Channel and drain use `serve`.

### Sequence: crash / lease recovery

```mermaid
sequenceDiagram
  participant W1 as Worker process A
  participant Reg as Registry
  participant RT as RuntimeHost
  participant W2 as Worker process B after crash

  W1->>Reg: claim Run (lease_until=now+30s)
  W1->>Reg: ResourceLease active
  W1->>Reg: Checkpoint claimed, lease.acquired
  W1->>RT: submit clientRequestId=voxloom:job:run:runId
  Note over W1: process dies, heartbeat stops
  W2->>Reg: claim where running and lease_until < now
  W2->>Reg: Checkpoint execution.failed reason=lease_expired
  W2->>Reg: ResourceLease expired
  W2->>Reg: insert Run attempt+1 queued
  W2->>Reg: claim new Run, new Lease, new clientRequestId
  W2->>RT: submit clientRequestId=voxloom:jobId:run:newRunId
  Note over RT: lookup_submission cannot match Run 1
```

If process A is still alive and merely paused past 30s, its next heartbeat fails with `PersistenceConflictError` (already thrown by `heartbeatAutomationJob` / `heartbeatCodingTask`). It must stop heartbeating, call `cancelCodingTask` when a parent run id exists, and **must not** write completion. Assistant `run()` has no cancel API; the loser ignores the later Runtime result. The new owner is the source of truth.

Foreground inbox leases stay 30s on `Dispatcher` and are independent of product Run leases.

---

### Track 4 — CLI, declarative apply, Skill, DingTalk

#### Required CLI (canonical)

```text
voxloom routine add|list|show|pause|resume|run-now|history
voxloom job list|show|retry|cancel|watch
voxloom node register|list|show|configure|enable|disable
voxloom worker start
voxloom workspace-pool add|list|show|configure|enable|disable
voxloom resource plan [--job ID] [--node ID]
voxloom lease list|show
voxloom tick --until-idle
voxloom serve
```

`node configure` stays canonical for revision-checked metadata (`--name --labels --max-concurrent-runs --expected-revision`). `node register` creates or refreshes the local node (or `--remote` inventory). `workspace-pool show` stays. `job plan --job ID [--node ID]` stays as an alias of `resource plan --job` with the same default node = local ExecutionNode.

Additional Phase 1 commands:

```text
voxloom bot add|list|show|update|enable|disable
voxloom template add|list|show|update|enable|disable
voxloom team add|list|show|update|enable|disable
voxloom thread list|show|pause|resume|rebind
voxloom surface list|show
voxloom experience show
voxloom validate -f FILE
voxloom plan -f FILE
voxloom apply -f FILE
```

`bot` / `template add|update` reuse `AGENT_CONFIG_OPTIONS` (`--name --model --instructions --capabilities --knowloom-kb` and limit flags). Team:

```text
voxloom team add --name NAME [--policy-file PATH]
voxloom team update --team ID --expected-revision N [--name NAME] [--policy-file PATH]
```

`--policy-file` is YAML/JSON of `ResourcePolicy`. Equivalent flags: `--required-labels`, `--preferred-workspace-pool`, `--max-concurrent-runs`, `--workspace-mode`, `--network-policy`.

Compatibility aliases:

| Existing | Canonical |
| --- | --- |
| `agent *` | `bot *` (same flags; JSON includes `botId` and `agentId`) |
| `conversation bind` / `installation *` / `group *` | Thread + SurfaceBinding |
| `routine enable\|disable` | `resume\|pause` |
| `job plan` | `resource plan --job` (keep `--node`, default local) |
| `node configure` | stays; not replaced by `register` |
| `workspace-pool show` | stays |
| `task list\|show\|cancel\|retry` | `job *` filtered to `kind=coding`, plus Experience detail |

`job watch --job ID [--timeout MS]` polls until terminal. Default `--timeout` 30_000. Default `--json` prints the final `job show` snapshot. `--json-stream` emits one object per poll. No Runtime output tail.

`job show --json` for one release:

```json
{
  "job": {
    "jobId": "...",
    "kind": "routine",
    "status": "completed",
    "attemptCount": 1,
    "leaseOwner": null,
    "leaseUntil": null,
    "resultText": "...",
    "errorText": ""
  },
  "runs": [{ "runId": "...", "attempt": 1, "status": "completed", "availableAt": 0 }],
  "leases": [{ "leaseId": "...", "jobId": "...", "runId": "..." }]
}
```

`job list` keeps stripping `message` / `resultText` / `errorText` (today's `listAutomationJobs`) and **adds** `kind`. Leases keep `jobId` and add `runId`. JSON fixture tests must assert these rollups so Skill parsers do not break.

`lease show --lease ID` returns one ResourceLease. `lease list [--job ID] [--run ID]` stays.

All mutations remain revision-checked through AdminService (`expectedRevision`). `--json` field names are stable; additive keys are allowed; removals are not. `task show` `attemptCount` is cumulative `COUNT(runs)` after cutover.

#### Declarative validate → plan → apply

Generalize the small apply in `src/connect-cli.ts`. Connect stays the model-credential shortcut. Desired state is a YAML (or JSON) document:

```yaml
apiVersion: voxloom.dev/v1
kind: Instance
spec:
  teams:
    - name: engineering
      resourcePolicy:
        requiredLabels: [linux, trusted]
        preferredWorkspacePool: engineering
        maxConcurrentRuns: 6
        workspaceMode: task-worktree
        networkPolicy: restricted
  templates:
    - name: ops-assistant
      modelId: fixture:model
      instructions: |
        Return a concise status.
      capabilityPacks: [assistant]
  bots:
    - name: nightly-ops
      template: ops-assistant
      team: engineering
  workspacePools:
    - name: engineering
      node: local
      path: /authorized/work
      labels: [linux, trusted, engineering]
      maxConcurrentLeases: 6
      allowedModes: [task-worktree, bound-repo, artifact]
  routines:
    - name: pulse
      bot: nightly-ops
      message: Report current status
      trigger:
        kind: schedule
        everySeconds: 3600
  surfaceBindings: []   # bind still prefers explicit CLI after discovery
```

Rules:

- Names are unique per `(kind)` in `desired_refs(kind, name, id)`. Two Teams named `engineering` is an error.
- `workspacePools` bind to the singleton local ExecutionNode unless `node: local` or a local `nodeId` is set. `createWorkspacePool` still requires that node to exist (`ensureLocalAutomationResources` first).
- Default `spec.prune: false`. Objects missing from the file are **not** deleted or disabled. Routines omitted from the file keep firing. There is no implicit prune in Phase 1.
- `validate`: schema only (zod). Exit **1** on schema error (`{ "ok": false, "errors": [...] }`). Unknown CLI commands stay exit **2** (`runCli` catch). Other apply failures stay 2.
- `plan`: create/update/no-op diff only. Run tightening-merge + `resource plan` for Routines whose `firstRunAt <= now` (omitted `firstRunAt` counts as now). No writes.
- `apply`: AdminService mutations with current revisions. Conflict → exit 2 + `currentRevision`. Secret keys rejected. Channel secrets stay `channel add` / `rotate-secret` / `VOXLOOM_DINGTALK_CLIENT_SECRET`. Template `modelId` must already exist in the Runtime catalog (`voxloom connect` or `provider`/`model` upsert); apply does not store API keys.
- SurfaceBinding apply cannot bind an undiscovered conversation (same as `bindInstallation`).

#### VoxLoom Skill

`skills/voxloom/SKILL.md` and `skills/voxloom/references/cli.md` must cover every Phase 1 entity and command in the same change that lands the CLI. Current Skill still says “Routine currently runs one bounded, read-only assistant Agent job” and “Installation until Bot/Thread migration.” Update the operating contract:

- Supervisor vs bounded Run
- Bot is identity; Template is config; Team is policy
- Auto-allocate only under WorkspacePools
- Tightening-merge
- `serve` vs `tick` vs `worker start`
- Credentials never in apply files

#### DingTalk SurfaceBinding restore

Keep:

- `DingTalkAdapter` normalization, health, streaming cards, reactions
- Inbox dedupe, `message_effects`, outbound leases
- Direct `discoverAndInstallDirect` creating Thread + SurfaceBinding atomically from default Bot
- Group discovery without binding
- Coding notification: proactive DM then group fallback (`src/coding/notification-service.ts`)

Change:

- Persistence split as above
- Hints and CLI copy may say Thread/Bot but frozen UI will still say Agent/Installation
- Channel remains the only provider (`providerSchema = z.literal("dingtalk")`)

#### systemd

Keep `deploy/systemd/voxloom-serve.service`. Add a oneshot unit with the same hardening:

```ini
# deploy/systemd/voxloom-tick.service
[Unit]
Description=VoxLoom tick (drain due Routines/Jobs then exit)
After=network-online.target

[Service]
Type=oneshot
User=voxloom
Group=voxloom
ExecStart=/usr/local/bin/voxloom --data-dir /var/lib/voxloom tick --until-idle --json
TimeoutStartSec=300
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/voxloom
PrivateTmp=true
ProtectKernelTunables=true
ProtectControlGroups=true
RestrictSUIDSGID=true

# deploy/systemd/voxloom-tick.timer
[Unit]
Description=Wake VoxLoom tick every few minutes
[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
Persistent=true
[Install]
WantedBy=timers.target
```

Tick unit is for NAS/dev. Serve unit is for always-on Channel hosts. Do not enable both against the same data dir unless the operator accepts competing workers.

---

## API / Interface Changes

### Domain (`src/domain.ts`)

Add Bot, Team, Template, Thread, Experience, SurfaceBinding, ResourcePolicy types. Keep exporting `AgentDefinition` as:

```ts
/** @deprecated compatibility view of Bot + resolved Template */
export interface AgentDefinition extends AgentCreate {
  agentId: string; // === botId
  enabled: boolean;
  revision: number;
}
```

`ConversationInstallation` remains a compatibility view:

```ts
export interface ConversationInstallation {
  installationId: string; // === threadId
  workspaceId: string;
  provider: Provider;
  connectionId: string;
  conversationId: string;
  agentId: string; // === botId
  state: Thread["state"];
  agentRevisionPolicy: Thread["botRevisionPolicy"];
  pinnedAgentRevision: number | null;
  codingWorkspaceId: string | null;
  knowloomKb: string | null; // dormant since schema v13
  enabled: boolean;
  revision: number;
}
```

Frozen console continues to consume this view.

### AdminService

New revision-checked methods, same `revisionChecked` helper:

- Template/Bot/Team CRUD + enable
- Thread pause/resume/rebind (delegate to current installation methods)
- SurfaceBinding list/get
- Routine pause/resume/history
- Job list/show/retry/cancel/watch-support. `job show` returns `{ job, runs, leases }` with fused rollup fields on `job` (`attemptCount`, `leaseOwner`, `leaseUntil`, `resultText`, `errorText`)
- `planResources(input)` (`job plan` alias, default node = local)
- `validateDesiredState` / `planDesiredState` / `applyDesiredState`
- `registerExecutionNode`
- Lease get-by-id

Do not add parallel mutation paths from CLI or Skill.

### RuntimeHost

No new public methods. Executors must obey existing constraints in `#ensureSession`:

- read + optional `workspaceRoot` (assistant allocation)
- write + `repositoryRoot`, no `workspaceRoot`

Phase 1 coding never passes a Task Workspace as `repositoryRoot`. Bound-repo uses `coding_workspaces.rootPath` only.

### Scheduler ports

Replace `AutomationRuntimePort` with the existing `RuntimePort` used by Dispatcher (`run` + `resolveIntent`) plus `CodingRuntimePort`. One RuntimeHost instance per Supervisor process.

---

## Data Model Changes

Working-tree `SCHEMA_VERSION` is 14 (HEAD is 13). Target 18. **Track PRs must not bump `SCHEMA_VERSION`.** They add `CREATE TABLE IF NOT EXISTS` / `addColumnIfMissing` only (same pattern as the 13→14 no-op: tables exist before the version step records them). Tiny serialized **integrator** PRs bump the integer and run backfill. That is how four tracks stay parallel without conflicting version steps.

**I15 owns the fused-job copy; T2b may not switch readers before I15.** T2a creates empty `jobs` / `execution_runs` / `checkpoints` and **keeps `AutomationScheduler` reading `automation_jobs`**. I15 `INSERT OR IGNORE`s fused rows into `jobs`/`execution_runs` (queued `attempt_count=0` → Job, no Run) and is a **merge gate** for T2b: T2b's Scheduler reads `jobs` only after I15 has landed, so SCHEMA 14 in-flight routines are not stranded in the old table. I15 copy is idempotent (`INSERT OR IGNORE` on `job_id` / `run_id`) so a second open cannot UNIQUE-fail. T2c already waits for I15.

| Integrator | From → to | Lands after | Contents |
| --- | --- | --- | --- |
| I15 | 14 → 15 | Track 2 Job/Run tables | `jobs`, `execution_runs`, `checkpoints`, `resource_leases.run_id` + `job_id`, `routines.trigger_kind` / `trigger_spec_json` |
| I16 | 15 → 16 | Track 3 pool/node columns | node capacity/status/tools; pool `allowed_modes_json` (include `bound-repo`), `cleanup_policy_json`; `workspace_allocations`; partial unique index on active lease paths |
| I17 | 16 → 17 | Track 1 Template/Team | `templates`, `template_revisions`, `teams`; `agents.template_id` / `team_id` / policy / `resource_policy_json` |
| I18 | 17 → 18 | Track 4 SurfaceBinding | `surface_bindings`, `experiences`; Thread `resource_policy_json` |

If I16 would land before I15, the integrator queue serializes: the later PR rebases the `if (current === N)` ladder. Do not pack triggers into I16 or coding backfill into I18.

### I15 backfill — automation_jobs → Job/Run

I15 is the **only** writer that copies `automation_jobs` into `jobs` (`kind=routine`), using `INSERT OR IGNORE`. ResourceLease copy joins through the new Run (`run_id` + keep `job_id`). T2a must not perform this copy.

| Fused `automation_jobs` | Job | `execution_runs` |
| --- | --- | --- |
| `queued` and `attempt_count=0` | `queued` | **none** (claim inserts attempt 1) |
| `running` | `running` | one Run, `attempt = max(attempt_count, 1)`, same `lease_owner` / `lease_until` |
| `completed` / `failed` / `cancelled` | same | one Run, `attempt = max(attempt_count, 1)` — never `attempt_count \|\| 1` in JS on a queued zero |

`jobs` constraints: `UNIQUE(routine_id, scheduled_for)` where `routine_id IS NOT NULL`; `kind CHECK IN ('routine','coding')`. No `suspended`. Do not drop `automation_jobs` until Scheduler reads `jobs`/`execution_runs` only.

Coding schedule backfill is **not** I15/I18. It runs in Track 2 cutover (T2c) as `INSERT OR IGNORE` data repair plus `reconcileInstallation`, after `jobs` exists.

### I16 — node/pool/workspace kinds

- Default pool `allowedModes: ["task-worktree","bound-repo","artifact","bot"]`.
- Thread workspaces recorded as `kind=thread` allocations at `workspacesDir/<id>`; do not move files; do not require `thread ∈ allowedModes`.
- Doctor warning if local `maxConcurrentRuns=1` and any enabled coding Bot has `maxConcurrentTasks=null`.

### I17 — Template / Team / Bot

- Seed one Template per Agent; copy instructions/model/packs/limits/KB/`resourcePolicy` empty (null).
- `getAgent` becomes JOIN Bot + resolved Template. Keep `agents.instructions` etc. as a write-through cache in the same transaction so frozen console and `connect --agent` keep working; Template is authoritative.
- Do not rename `agents.agent_id`.

### I18 — Thread / SurfaceBinding / Experience

- `surface_bindings` from `installations (provider, connection_id, conversation_id)`.
- Keep `installations` table and columns; dual-write in `bindInstallation`.
- `experiences` one row per installation.
- Workspace schema: `workspace_meta.thread_id = installation_id`. Do not rewrite `coding_tasks`.

### Migration safety

- Exclusive transaction in `Registry.open`, same as today.
- Unsupported versions still throw.
- Never delete `credentials.json` or workspace directories.
- `UNIQUE(routine_id, scheduled_for)` copy must not invent new scheduled_for values.
- In-flight fused jobs: if `status='running'` and `lease_until` in the future, migrated Run stays `running` with the same `lease_owner` so a live WIP process can heartbeat; if the WIP binary is replaced mid-run, lease expiry reclaims.
- Queued fused jobs with `attempt_count=0` must not grow a phantom Run attempt 1 at migrate time.

### Storage estimates (local scale)

| Item | Estimate |
| --- | --- |
| Bot / Template / Team rows | tens; < 1 MB |
| Routines | hundreds; < 1 MB |
| Jobs (1 year, hourly routines) | ~ 8e5 rows worst case; keep all in Phase 1; each rollup row ~ 0.5–1 KB plus payload message |
| Checkpoints | ~ 5–15 per Run; heartbeat 1/30s while running |
| Thread Workspace SQLite | unchanged; messages 30-day TTL (`MESSAGE_RETENTION_MS`) |
| Task Workspaces | one directory per concurrent Run; 7-day TTL after release |

SQLite WAL on a NAS is acceptable at low tens of concurrent Runs. Do not introduce a second database for control plane.

---

## Alternatives Considered

### 1. Keep fused `automation_jobs` and add a JSON `attempts` column

**Approach:** Stay on SCHEMA 14 shape; encode Runs as JSON; Checkpoint as event log in the same row.

**Pros:** Smaller migration; current CLI `job show` already returns the fused object plus leases.

**Cons:** Cannot index attempt status; lease reclaim stays ambiguous; coding tasks cannot join this table without another fused shape; product Run/Checkpoint are fake.

**Decision:** Reject. Split tables. The WIP is explicitly a prototype.

### 2. New `bots` table; keep `agents` forever as a duplicate config store

**Approach:** Insert-only Bot identity; AgentDefinition remains the config object the Dispatcher already loads.

**Pros:** Zero Dispatcher churn.

**Cons:** Two sources of truth for instructions/model; revision races; Team policy has nowhere obvious to sit; CLI `agent` vs `bot` diverge.

**Decision:** Reject. Evolve Agent → Bot in place. Template is the authoritative config. `getAgent` is a JOIN. `createAgent` / `updateAgent` / `connect --agent` write Template revisions. `agents.*` config columns are a write-through cache only.

### 3. `worker start` as a required sidecar process even under `serve`

**Approach:** `serve` only connects DingTalk; a second `voxloom worker start` always executes Jobs (systemd `Requires=`).

**Pros:** Matches a future remote worker topology.

**Cons:** Two processes, two RuntimeHosts, two SQLite clients for the happy path; NAS tick would need yet a third unit; violates “one compiled executable is the product” operator simplicity.

**Decision:** Reject for Phase 1. In-process worker is default. `worker start` is optional for Channel-less long-running machines. Remote execution is modeled, not started.

### 4. Make every DingTalk assistant turn a Job

**Approach:** Dispatcher only enqueues Jobs; Scheduler owns streaming.

**Pros:** One execution model.

**Cons:** Streaming cards and reaction state machines (`message_effects`) are inbox-scoped and latency-sensitive; `RunReceipt` is already a different table; UI freeze plus Channel rewrite is out of scope.

**Decision:** Reject for Phase 1. Coding and Routines are Jobs. Assistant streaming stays on Dispatcher.

### 5. Collapse coding workspaces into WorkspacePools

**Approach:** Register the git root as a pool `rootPath`.

**Pros:** One resource type.

**Cons:** Pools are allocation roots with capacity and cleanup; a git working tree must not be auto-wiped by Task TTL; `root_path UNIQUE` would prevent a pool and a coding workspace sharing a path accidentally in confusing ways.

**Decision:** Keep `coding_workspaces` as authorized repositories. Pools allocate Bot/Thread/Task/Artifact workspaces. Bound-repo mode leases the authorized path exclusively.

---

## Security & Privacy Considerations

| Threat | Severity | Mitigation |
| --- | --- | --- |
| Auto-scan of `$HOME` for git repos / writable dirs | High | Forbidden. Allocate only under registered WorkspacePool roots or registered `coding_workspaces`. `createWorkspacePool` / `createCodingWorkspace` require operator absolute paths. |
| Tightening-merge bug loosens Team `requiredLabels` | High | Unit-test the fold: union labels, intersect pools, min concurrency, max restriction on mode/network. Snapshot merged policy on Job; claim cannot place outside snapshot. |
| Write Run on a repo another Thread owns | High | Exclusive ResourceLease on bound-repo path; Thread `authorizedCodingWorkspaceIds` intersect; installation already checks `codingWorkspaceId` at admit. |
| Remote node execution in Phase 1 | High | Planner execute filter requires `local=true`. No worker protocol. |
| Credentials in apply YAML or allocation dirs | High | Apply schema rejects secrets. `CredentialStore` only. Diagnostics already redact URLs/tokens (`safeErrorDetail`). Skill forbids echoing secrets. |
| Lease steal after crash while old process still writes | Medium | Heartbeat `PersistenceConflictError` stops the loser. Runtime `clientRequestId` is per Run. Git mutex remains. |
| Adding `trusted` label by default on laptops | Medium | Do not auto-label `trusted`. Operator opt-in. |
| Experience content leaking across Threads | Medium | Unchanged WorkspaceStore isolation; Experience is a pointer, not a union view. |
| Tick on a shared NAS as root | Medium | systemd unit uses `User=voxloom`, `ProtectSystem=strict`, `ReadWritePaths=/var/lib/voxloom` like serve. |
| Channel in Runtime prompts | Low | Existing contract: Runtime stays channel-blind; actor ids stay in Experience/audit. |

Authz: there is no multi-user RBAC in Phase 1. Anyone who can run CLI against `--data-dir` is the operator. File modes stay owner-only as today.

Network policy is recorded and snapshotted; Phase 1 does not implement a network namespace. Do not claim otherwise in Skill or CLI copy.

---

## Observability

Reuse `audit` table (`Registry.audit`) with new `entity_type` values: `bot`, `template`, `team`, `thread`, `surface_binding`, `job`, `run`, `checkpoint`, `execution_node`, `workspace_pool`, `resource_lease`, `routine`.

Logs (stderr, existing CLI/serve style, no new aggregator):

- Scheduler tick: materialized count, claimed runId, plan reason if not runnable
- Lease reclaim: runId, previous workerId, expiredAt
- PolicyConflictError at admit: Bot/Team/Template ids, not message text

Metrics (Phase 1: counts via `Registry.count` / doctor, not Prometheus):

- Jobs by status, Runs by status, active leases, due routines, node heartbeat age
- `voxloom doctor --deep` extended with data it can actually see: schema version, local node present, default pool present, node heartbeat age, expired-lease count, `strandedCodingSchedules` (schedule rows with no Job after T2c), `maxConcurrentRuns=1` warning when coding Bots are unbounded. Doctor is a separate process (`src/doctor.ts`) and **cannot** observe `AppHost` `setInterval` loops. Serve `AppReadiness` JSON may add `schedulers: ["unified"]` or `["unified","coding"]` during the overlap; that is the in-process assertion, not doctor.

Alerting (operator, not in-process):

- `doctor` non-ok after apply
- Job `failed` visible in `job list --state failed`
- Node heartbeat older than 120s while serve/worker should be up

`--json` on doctor, job show, lease list, resource plan is the machine interface for Skill.

Do not log Routine message bodies, coding request text, or DingTalk tokens. Continue `redact()` on credential paths.

---

## Rollout Plan

Feature flags: none in-process. Rollout is schema version + CLI compatibility aliases + dual-write.

1. Land schema and domain types behind existing commands still talking old names.
2. Four tracks land tables in parallel; integrator PRs bump `SCHEMA_VERSION`.
3. Unified Scheduler drains routine Jobs; coding stays on `CodingTaskScheduler` until T2c backfill + `strandedCodingSchedules=0`.
4. Tick `--until-idle` drains whatever the unified loop owns (routines first; coding after T2c). `ensureCodingTaskNotification` on every terminal coding Run.
5. Identity (Bot/Team/Template) and planner/node PRs do not wait on each other.
6. SurfaceBinding dual-write; `findInstallation` reads bindings first.
7. Freeze console: no route changes. Additive JSON only; do not remove `agentId` / `installationId` / `jobId` on leases.

Rollback:

- SQLite migrations are forward-only (project convention: version steps 1→14 never down-migrate). Rollback = previous binary that understands the new version **or** restore `registry.sqlite` from backup taken before `open()`.
- Each PR that bumps `SCHEMA_VERSION` must keep the previous binary from crashing on `open` only if it already migrated; mixed binaries on the same data dir after a bump require the new code. Document: take a copy of `registry.sqlite` before first Phase 1 binary.
- CLI aliases allow operators to keep scripts.

Staged host rollout:

1. Dev: `tick --until-idle` against temp `--data-dir`
2. NAS: timer unit, no DingTalk
3. Always-on: `serve` replaces dual loops

---

## Open Questions

1. **Should the auto-created local ExecutionNode include a `trusted` label?** Current WIP labels are `local`, `process.platform`, `process.arch`. Adding `trusted` by default would make Team examples with `requiredLabels: [linux, trusted]` match developer laptops without an explicit grant. Recommendation: **no**. Needs a product confirmation if operator onboarding wants the example policy to work on `init` with zero `node register` flags.
2. **CLI rename timing for conversation bind.** Domain names are Thread and SurfaceBinding. Existing operator docs, Skill, frozen console, and tests use `conversation bind` / `installation`. Recommendation: keep `conversation` / `installation` as the DingTalk operator verbs in Phase 1, add `thread` / `surface` as aliases, and switch Skill examples to Thread/SurfaceBinding while still showing the old verbs. Confirm if apply YAML should use `surfaceBindings` only.

Not open (decided in this spec): Supervisor = process role; Agent → Bot JOIN Template; Installation split; CodingTask → Job+Run only after schedule backfill; Phase 1 coding writes stay on `coding_workspaces.rootPath`; Job/Run/Checkpoint split; four workspace kinds with Artifact unused; local bootstrap + `node register` + existing `node configure`; in-process worker default; apply non-destructive; remote nodes inventory-only; assistant streaming is not a Job; no default Team; no auto `trusted`; `job watch` default 30s; schedule Trigger is interval-only; no `suspended`; `run-now` is `kind=routine`.

---

## References

- `src/domain.ts` — `AgentDefinition`, `ConversationInstallation`, `CodingWorkspaceDefinition`, `RunReceipt`
- `src/storage/registry.ts` — working-tree `SCHEMA_VERSION` 14 (HEAD 13), agents, installations, coding_workspaces, execution_nodes, workspace_pools, routines, automation_jobs, resource_leases, coding_task_schedule, inbox `runs`
- `src/app.ts` — `AppHost.start` dual schedulers, `leaseMs: 30_000`
- `src/automation/model.ts`, `scheduler.ts`, `tick-host.ts` — WIP Routine/Job/Lease
- `src/coding/task-model.ts`, `task-scheduler.ts`, `task-service.ts`, `task-runner.ts`, `integration-coordinator.ts`, `notification-service.ts`
- `src/runtime/runtime-host.ts` — `GenericRunInput.workspaceRoot`, write-session rules
- `src/dispatch/dispatcher.ts`, `intake-router.ts`
- `src/admin/admin-service.ts`, `console-server.ts` (frozen)
- `src/cli.ts`, `src/connect-cli.ts`
- `src/workspaces/workspace-store.ts`, `workspace-manager.ts`
- `src/secrets/credential-store.ts`
- `src/config/paths.ts` — `workspacesDir`, `resourceWorkspacesDir`
- `skills/voxloom/SKILL.md`, `skills/voxloom/references/cli.md`
- `deploy/systemd/voxloom-serve.service`
- `tests/automation.test.ts` (untracked WIP)
- `docs/superpowers/specs/2026-08-20-voxloom-dingtalk-vertical-slice-design.md`
- `docs/superpowers/specs/2026-08-21-voxloom-agent-capabilities-and-coding-tasks-design.md`
- `docs/superpowers/specs/2026-08-21-voxloom-admin-console-design.md`

---

## Key Decisions

1. **Supervisor is the `AppHost` / tick / worker control loop. Model calls are bounded Runs.** Never a never-ending model call. `RuntimeHost.run` and `runCodingTask` remain the only model entry points. `serve`, `tick --until-idle`, and `worker start` instantiate the same Supervisor with different lifetime and Channel flags.

2. **`AgentDefinition` evolves into Bot in place. Team is a new aggregate. Template is the authoritative config.** Durable id stays `agents.agent_id` (`botId === agentId`). One Template is seeded per existing Agent. Bot has `resourcePolicy` (nullable) and at most one Team. `getAgent` / `AgentDefinition` is a JOIN of Bot + resolved Template. `createAgent`, `updateAgent`, and `connect --agent` write Template revisions (1:1 in Phase 1) plus a write-through cache on `agents.*` so frozen console HTTP shapes stay valid. `voxloom agent` is a compatibility alias for `voxloom bot`.

3. **`ConversationInstallation` splits into Thread + SurfaceBinding.** `installation_id` becomes `thread_id`. The unique DingTalk triple moves to `surface_bindings`. Dispatcher lookup is binding → Thread. Frozen console still receives the compatibility `ConversationInstallation` view. Direct-message auto-install creates both rows atomically.

4. **CodingTask becomes Job + Run without dropping notifications or git integration, and without stopping `CodingTaskScheduler` first.** Job id remains `coding-task:${inboxId}`. Dual-write Job+Run in the same Registry transaction after the workspace row; `reconcileInstallation` repairs missing Jobs. Backfill every `coding_task_schedule` with `INSERT OR IGNORE` **in the same change** that stops `CodingTaskScheduler.start`. Doctor must show `strandedCodingSchedules: 0` before that stop. CodingExecutor always calls `ensureCodingTaskNotification` (tick/worker included). Provider send stays serve-only. `IntegrationCoordinator` + `coding_integration_leases` stay the serial git mutex. Foreground assistant streaming stays on `Dispatcher` and table `runs` (`RunReceipt`).

5. **Split fused `automation_jobs` into Job, Run (`execution_runs`), and Checkpoint.** ResourceLease keys off `runId` and keeps `jobId` for JSON. `UNIQUE(routine_id, scheduled_for)` stays on Job. `Run.availableAt` is the claim/defer/reclaim clock. Retry inserts a new Run with `correlationId=${jobId}:run:${runId}`. Queued fused rows with `attempt_count=0` migrate without a Run. Crash reclaim expires the Run and Lease, then enqueues Run N+1. No `suspended`. `run-now` is `kind=routine` / `source.type=cli`.

6. **Four workspace kinds collapse today’s path families without treating coding repos as pools. Phase 1 placement is kind-specific.** `kind=coding` with an authorized repo → always `bound-repo` on `coding_workspaces.rootPath`. `kind=routine` → always `task-worktree`. Parent-layer `workspaceMode: task-worktree` (Team example) does not fail coding admit; Task-layer task-worktree coding is the only reject. Default pool `allowedModes` includes `bound-repo`. No filesystem scan. Partial unique index on active lease paths.

7. **Local node bootstrap stays; `node register` is additive.** `ensureLocalAutomationResources()` continues to create the singleton `is_local=1` node and default pool on init/serve/tick/worker. `node register` updates local metadata or inserts remote inventory (`local=false`). Remote nodes never execute in Phase 1.

8. **`worker start` is an optional Channel-less Supervisor, not a sidecar required by `serve`.** Serve and tick run the worker in-process. Two processes may compete on SQLite leases. Do not spawn a child worker from serve.

9. **Declarative config is `apiVersion: voxloom.dev/v1` / `kind: Instance` with `validate → plan → apply`.** Mutations go through AdminService. No secrets in the document. `voxloom connect` remains the model-credential apply. Names resolve through `desired_refs`. `--json` is stable.

10. **Phase 1 models remote ExecutionNodes and refuses to place Runs on them.** Planner reason is explicit. No RPC. Local execute filter: `local && enabled && heartbeat ≤ 120s`. Default local labels do not include `trusted`. Default node `maxConcurrentRuns` stays 1 until the operator runs `node configure` / `node register`; doctor warns when that would serialize previously unbounded coding. `maxConcurrentTasks=null` stays unbounded per Thread. Claim cap is `min(node, merged policy, pool)` AND the Thread limit when set.

Additional locked decisions: UI frozen; DingTalk trigger/delivery only; interval schedule Triggers only; tightening-merge fold order system→Template→Team→Bot→Thread→Task; write exclusive by default; Git integration serial; credentials in CredentialStore; tick enqueues notification rows but does not send DingTalk; no default Team; Artifact unused; `job watch` default 30s; `--json` keeps fused rollup fields and `jobId` on leases; apply `prune: false`.

---

## PR Plan

Four parallel tracks matching the product workstreams. Track PRs **do not bump** `SCHEMA_VERSION`; they add `CREATE TABLE IF NOT EXISTS` / `addColumnIfMissing`. Integrator PRs I15–I18 are the only version bumps (see Data Model). Each track PR includes tests and any operator-visible HELP/Skill snippet it introduces. Console assets are not modified.

```text
Track 2 scheduling          Track 3 resources           Track 1 identity            Track 4 surface+CLI
T2a empty Job/Run tables ─► I15 copy automation_jobs
                            I15 ──────────────────────► T2b Scheduler reader switch
T2c coding backfill+cutover (needs I15; uses T3 planner if landed else numeric plan)
                            T3a node/pool/planner ────► I16
                                                        T1a Bot/Team/Template ────► I17
                                                                                   T4a Thread/Surface ─► I18
                                                                                   T4b validate/plan/apply
                                                                                   T4c Skill/doctor/docs
T2d / T3b / T1b / T4d leftover cutovers after the matching integrator
```

T1a, T2a, T3a, T4a may start on day one. **T2b's merge gate is I15**, not merely T2a's empty tables: T2b switches the Scheduler to `jobs`/`execution_runs` only after I15's `INSERT OR IGNORE` copy. T2c must not merge before I15 and must not stop `CodingTaskScheduler` until backfill+reconcile are in the same PR.

### Track 2 — Routine / Job / Run / Checkpoint / Scheduler

**T2a — Job / Run / Checkpoint schema and Registry API**

- Add empty `jobs`, `execution_runs`, `checkpoints`; add `resource_leases.run_id` (nullable until I15 fills it) + keep `jobId`; `routines.trigger_*` columns default `schedule`.
- **Do not copy `automation_jobs`.** Keep `AutomationScheduler` reading `automation_jobs` so SCHEMA 14 fused rows stay claimable.
- Add Job/Run CRUD functions but do not call them from the live scheduler yet.
- Tests: empty-table open on a SCHEMA 14 fixture still lists/claims fused automation jobs.

**T2b — Unified Scheduler + tick + worker start (merge gate: I15)**

- Switch readers from `automation_jobs` to `jobs`/`execution_runs` **only after I15**. Until I15, this PR must not merge (or must keep a dual-read fallback that I15 then deletes).
- `Scheduler.claim` vs `execute`; 250 ms poll; materialize while Runs are in flight; claim-transaction defer/fail paths.
- `AppHost` starts unified Scheduler instead of `AutomationScheduler` (coding loop stays).
- `tick --until-idle` awaits execute; `worker start` in HELP.
- Full `voxloom-tick.service` + `.timer` (hardening copied from serve).
- Serve readiness `schedulers: ["unified","coding"]`.
- `routine pause|resume|history`; `job watch --timeout` default 30s.
- Tests: I15-copied queued fused job is claimed; live capacity sets `availableAt += pollMs` and the next row can claim; policy-stale fails that Run; retry Run 2 `correlationId` does not `lookup_submission` hit Run 1.

**T2c — CodingTask → Job+Run cutover (same PR stops the old loop)**

- Dual-write admit + extend `reconcileInstallation`.
- Idempotent backfill `coding_task_schedule` → `jobs`/`execution_runs` (`INSERT OR IGNORE job_id=task_id`).
- CodingExecutor = `TaskRunner` + integration + **always** `ensureCodingTaskNotification`.
- Stop `CodingTaskScheduler.start` only after doctor `strandedCodingSchedules=0`.
- Tick can complete a pre-queued coding Job; notification schedule row exists without Channel.
- `task *` still works; `job list` includes `kind=coding`.
- Bound-repo `repositoryRoot = coding_workspaces.rootPath` only.

**T2d** — drop `automation_jobs` after one shipped schema that no longer reads it; remove `CodingTaskScheduler` class.

### Track 3 — ExecutionNode / WorkspacePool / ResourceLease

**T3a — register, pool modes, four kinds, tightening-merge**

- `node register` (local + `--remote`); keep `node configure`.
- Pool `allowedModes` including `bound-repo`, `cleanupPolicy`; Task TTL janitor; partial unique active path index.
- `planResources` + tests listed in Tightening-merge (including coding bound-repo default).
- `voxloom resource plan`; `job plan` alias with default local node; `lease show`.
- Doctor warning for `maxConcurrentRuns=1` vs unbounded coding.

**T3b** — leftover: confirm `ensureLocalAutomationResources` is the only implicit register path.

### Track 1 — Template / Bot / Team / Thread identity (Thread persistence in T4a)

**T1a — Template, Bot, Team domain and CLI**

- Seed Template per Agent; Bot `resourcePolicy`; Team table.
- `getAgent` JOIN; `updateAgent` / `connect --agent` write Template.
- `voxloom bot|template|team` with Agent flags / `--policy-file`.
- `agent` alias JSON `botId` + `agentId`.
- No console copy changes.

### Track 4 — SurfaceBinding, CLI apply, Skill

**T4a — Thread + SurfaceBinding + Experience**

- `surface_bindings` backfill; dual-write bind/unbind/direct-install.
- `experiences` row per Thread.
- `voxloom thread|surface|experience`; keep `conversation bind`.

**T4b — validate / plan / apply**

- `voxloom.dev/v1` Zod schema; `desired_refs` unique per `(kind, name)`.
- Local node default for pools; `prune: false`; `firstRunAt <= now` for immediate plan.
- Exit 1 validate schema; exit 2 unknown command and revision conflict.
- Tests: create, no-op re-apply, revision conflict, secret reject.

**T4c — Skill, doctor data checks, README, alias freeze list**

- Skill covers all four tracks and host modes.
- Doctor: schema, node/pool, heartbeat age, stranded schedules, concurrency warning. No in-process loop assertion.
- JSON fixture for `job show` rollups.

**T4d** — keep installation columns; do not drop console routes.

### Integrators

I15 after T2a **and before T2b**. I16 after T3a, I17 after T1a, I18 after T4a. Rebase the version ladder if they land out of numeric order.

I15 must `INSERT OR IGNORE` fused jobs (queued `attempt_count=0` → Job, no Run) and copy in-flight `resource_leases` onto `run_id`. Tests: a SCHEMA 14 registry with a queued routine and a running fused job is readable by T2b after I15 with no UNIQUE failure on a second `Registry.open`.

Acceptance for the Phase 1 program (not a single PR):

- `bun test`, `typecheck`, `compile`, `smoke:compiled` green
- Existing DingTalk live gate still `NOT RUN` until re-exercised
- `tick --until-idle` completes a due Routine Job **and**, after T2c, a pre-queued coding Job without Channel, with a `coding_notification_schedule` row
- Crash-the-worker: expired lease → new Run, new `clientRequestId`, loser does not complete
- Tightening-merge tests as listed, including bound-repo coding default
- `strandedCodingSchedules=0` before `CodingTaskScheduler` is stopped
- Skill validator + example CLI against temp `--data-dir`
- Console assets diff empty

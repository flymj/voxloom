# VoxLoom Agent Capabilities and Durable Coding Tasks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver Slice 4 as a single TypeScript executable in which reusable Agent definitions can be configured for assistant and/or coding behavior, DingTalk installations keep isolated state, coding requests run as durable concurrent tasks through the TypeScript Flyclaw Runtime, and task completion reliably notifies the originating user.

**Architecture:** VoxLoom remains the application boundary. The global Registry owns definitions, installation routing, and minimal claim indexes; each installation WorkspaceStore owns messages, knowledge, coding-task content, actor attribution, results, and notification state. RuntimeHost exposes neutral read-only assistant sessions, write-enabled per-task sessions, and Runtime intent preview; Dispatcher admits foreground messages without waiting for background coding work, while CodingTaskScheduler owns durable execution, fan-out observation, integration serialization, and notifications.

**Tech Stack:** Bun, TypeScript, Zod, `bun:sqlite`, `@aerie/agent-core` from the pinned local TypeScript `flyclaw-runtime`, DingTalk Stream SDK/OpenAPI, Bun test runner.

## Global Constraints

- Work only in `/Users/flymj/workspace/fly-group/voxloom/.worktrees/dingtalk-slice1`; never run Git or build commands at the multi-repository workspace root.
- Keep the product one compiled TypeScript binary. Do not introduce Python, a sidecar process, a second worker binary, or a channel-aware Runtime API.
- Keep DingTalk identifiers, rendering, actor mapping, and notification fallback in VoxLoom. Pass only neutral message, repository, capability, instruction, model, and opaque correlation data to Runtime.
- Preserve all existing uncommitted `.superpowers/` visual files and unrelated user changes. Stage only files named in the current task.
- Use test-driven development for every behavior: add one failing test, observe the expected failure, implement the minimum behavior, rerun focused tests, then run the task-level regression set.
- Use optimistic revision checks for mutable definitions and installations. An admitted run or task keeps an immutable snapshot even if the definition or binding changes later.
- Never store provider credentials, full messages, code excerpts, actor identifiers, or repository paths in global diagnostics or receipts.
- Default limits are `null`, meaning no VoxLoom-imposed limit. Do not silently invent finite defaults.
- Do not push or merge. Local task commits are allowed. The real DingTalk gate remains `NOT RUN` until it is exercised through the provider.

---

## Task 1: Expand the Agent definition contract and revisioned operations

**Files:**

- Modify: `src/domain.ts`
- Modify: `src/storage/registry.ts`
- Modify: `src/cli.ts`
- Test: `tests/domain.test.ts`
- Test: `tests/registry.test.ts`
- Test: `tests/cli.test.ts`

- [ ] **Step 1: Write failing domain tests for capability sets and nullable limits**

Add cases that prove:

```ts
agentCreateSchema.parse({
  displayName: "Builder",
  instructions: "Help the group",
  modelId: "test-model",
  capabilityPacks: ["assistant", "coding"],
  limits: {
    maxConcurrentTasks: null,
    maxChildAgentsPerTask: null,
    maxTaskRuntimeSeconds: null,
    maxChildRuntimeSeconds: null,
    maxToolCallsPerTask: null,
  },
});
```

Also prove the default is assistant-only; `[]`, duplicates, unknown capabilities, zero, negative, fractional, and unknown limit fields fail.

Run: `bun test tests/domain.test.ts`

Expected: FAIL because `coding` and `limits` are not accepted.

- [ ] **Step 2: Implement the domain schemas**

Add these exported contracts in `src/domain.ts`:

```ts
export type AgentCapability = "assistant" | "coding";

export interface AgentLimits {
  maxConcurrentTasks: number | null;
  maxChildAgentsPerTask: number | null;
  maxTaskRuntimeSeconds: number | null;
  maxChildRuntimeSeconds: number | null;
  maxToolCallsPerTask: number | null;
}
```

Use a strict, non-empty, unique capability array with at most two entries. Use positive-integer-or-null limit fields and materialize every missing limit as `null`.

Run: `bun test tests/domain.test.ts`

Expected: PASS.

- [ ] **Step 3: Write failing Registry tests for immutable revision snapshots**

Test Agent create/get/list round-trip, then call a new revision-checked update and assert:

- all configuration fields round-trip;
- revision increments exactly once;
- stale `expectedRevision` fails without changing the row;
- enable/disable uses the same revision rule; and
- a previously returned snapshot does not change in memory.

Run: `bun test tests/registry.test.ts -t agent`

Expected: FAIL because limits and `updateAgent` do not exist.

- [ ] **Step 4: Migrate the Registry and add application operations**

Bump the Registry schema version with an explicit migration from version 3. Add `limits_json` to `agents`; parse it through the domain schema on reads. Add:

```ts
updateAgent(
  agentId: string,
  expectedRevision: number,
  patch: Partial<Pick<AgentCreate,
    "displayName" | "instructions" | "modelId" |
    "capabilityPacks" | "limits"
  >>,
): AgentDefinition;
```

Reject an empty patch, invalid values, missing rows, and stale revisions. Do not add provider data to Agent definitions.

Run: `bun test tests/registry.test.ts`

Expected: PASS.

- [ ] **Step 5: Write and satisfy CLI contract tests**

Extend commands without introducing a second mutation path:

```text
voxloom agent show --agent ID
voxloom agent update --agent ID --expected-revision N \
  [--name NAME] [--model MODEL] [--instructions TEXT] \
  [--capabilities assistant,coding] \
  [--max-concurrent-tasks N|unbounded] \
  [--max-child-agents N|unbounded] \
  [--max-task-runtime-seconds N|unbounded] \
  [--max-child-runtime-seconds N|unbounded] \
  [--max-tool-calls N|unbounded]
```

Make `agent add` accept the same capability and limit flags while preserving assistant-only/unbounded defaults. JSON output must expose no secrets.

Run: `bun test tests/cli.test.ts`

Expected: PASS.

- [ ] **Step 6: Run Task 1 verification and commit**

Run: `bun test tests/domain.test.ts tests/registry.test.ts tests/cli.test.ts && bun run typecheck`

Expected: all selected tests and strict typecheck pass.

Commit:

```text
feat: configure versioned agent capabilities
```

---

## Task 2: Add installation revision policy, lifecycle, and coding workspace authorization

**Files:**

- Modify: `src/domain.ts`
- Modify: `src/storage/registry.ts`
- Modify: `src/workspaces/workspace-manager.ts`
- Modify: `src/cli.ts`
- Test: `tests/registry.test.ts`
- Test: `tests/cli.test.ts`
- Test: `tests/workspace-store.test.ts`

- [ ] **Step 1: Write failing lifecycle and isolation tests**

Cover one active primary binding per external conversation, default `follow_latest`, exact pinning, pause/resume, unbind-retain, and rebind. Assert that rebind preserves `installationId`, `workspaceId`, retained messages, static/dynamic knowledge, and task database, while changing the resolved Agent snapshot and foreground session scope.

Also prove a host path received from an inbound message cannot become a coding workspace.

Run: `bun test tests/registry.test.ts tests/workspace-store.test.ts`

Expected: FAIL because lifecycle and workspace authorization fields are absent.

- [ ] **Step 2: Add domain contracts and a Registry migration**

Add:

```ts
type InstallationState = "active" | "paused" | "unbound_retained";
type AgentRevisionPolicy = "follow_latest" | "pinned";

interface CodingWorkspaceDefinition {
  codingWorkspaceId: string;
  displayName: string;
  rootPath: string;
  enabled: boolean;
  revision: number;
}
```

Extend installations with `state`, `agentRevisionPolicy`, `pinnedAgentRevision`, and `codingWorkspaceId`. Store authorized coding workspaces as operator-created Registry records. Resolve and snapshot the Agent revision only at message/task admission; never read a moving definition after admission.

- [ ] **Step 3: Implement revision-checked application methods**

Add exact methods for:

- coding workspace create/list/show/enable/disable;
- bind with revision policy and optional authorized coding workspace;
- pause, resume, rebind, and unbind-retain; and
- resolving the immutable Agent revision for a newly admitted message.

Keep purge as a separate exact-installation destructive operation. Do not let unbind delete any workspace directory or SQLite row.

Run: `bun test tests/registry.test.ts tests/workspace-store.test.ts`

Expected: PASS.

- [ ] **Step 4: Expose the same operations through CLI tests**

Add commands:

```text
voxloom coding-workspace add|list|show|enable|disable ...
voxloom group bind ... --revision-policy latest|pinned [--agent-revision N]
  [--coding-workspace ID]
voxloom installation pause|resume|rebind|unbind ... --expected-revision N
```

Require explicit revision input for mutation. Make direct auto-install use `follow_latest` and the connection's configured default Agent.

Run: `bun test tests/cli.test.ts`

Expected: PASS.

- [ ] **Step 5: Run Task 2 verification and commit**

Run: `bun test tests/registry.test.ts tests/workspace-store.test.ts tests/cli.test.ts && bun run typecheck`

Commit:

```text
feat: manage isolated agent installations
```

---

## Task 3: Make Runtime capability selection explicit and fail closed

**Files:**

- Modify: `src/runtime/runtime-host.ts`
- Modify: `src/storage/registry.ts`
- Modify: `src/runtime/pack.ts`
- Test: `tests/runtime-host.test.ts`
- Test: `tests/registry.test.ts`

- [ ] **Step 1: Write failing RuntimeHost tests**

Instrument the in-process scripted gateway and session store to prove:

- assistant input creates a session with `requested_capabilities: ["read"]`;
- coding input first enables only the pre-authorized repository, then creates a session with `requested_capabilities: ["read", "write"]`;
- assistant and coding use different session scopes and repository bindings;
- a stored session with mismatched repository/capabilities fails closed; and
- an assistant run for a dual-capability Agent never sees Shell, Git, filesystem-write, deployment, remote-effect, or `agent_task.*` controls.

Run: `bun test tests/runtime-host.test.ts`

Expected: FAIL because RuntimeHost always creates a read session and has no intent preview.

- [ ] **Step 2: Extend Runtime session identity**

Store `requestedCapabilitiesDigest` with each Runtime session and validate it on reuse. Extend `GenericRunInput` with:

```ts
requestedCapabilities: readonly ("read" | "write")[];
repositoryRoot: string;
```

For assistant runs, force the installation-owned `runtime-root` and `["read"]`. For coding tasks, accept only the root loaded from an enabled `CodingWorkspaceDefinition`; call `runtime.coding.set_repository_write_eligibility` before `runtime.coding.create_session` and request `["read", "write"]`.

- [ ] **Step 3: Add neutral Runtime intent preview**

Add:

```ts
interface IntentPreview {
  selectedCapability: "assistant" | "coding";
  workflow: string;
  confidence: number | null;
}

resolveIntent(input: {
  correlationId: string;
  sessionScopeId: string;
  workspaceId: string;
  instructionRevision: number;
  modelId: string;
  message: string;
}): Promise<IntentPreview>;
```

Create/reuse a read-only preview session and call `runtime.coding.resolve_intent` with `flyclaw.coding.v3`, `intent_mode: "auto"`, and the neutral message. Map the Runtime compatibility decision's write requirement to `coding`; invalid or missing decision fields must throw. Do not add a keyword classifier or default a failure to coding.

Run: `bun test tests/runtime-host.test.ts`

Expected: PASS.

- [ ] **Step 4: Run Task 3 verification and commit**

Run: `bun test tests/runtime-host.test.ts tests/registry.test.ts && bun run typecheck`

Commit:

```text
feat: isolate assistant and coding runtime authority
```

---

## Task 4: Persist installation-owned CodingTasks and a minimal scheduler index

**Files:**

- Create: `src/coding/task-model.ts`
- Create: `src/coding/task-service.ts`
- Modify: `src/workspaces/workspace-store.ts`
- Modify: `src/storage/registry.ts`
- Test: `tests/coding-task.test.ts`
- Test: `tests/workspace-store.test.ts`
- Test: `tests/registry.test.ts`

- [ ] **Step 1: Write failing persistence tests**

Specify task states `queued`, `running`, `cancelling`, `completed`, `failed`, and `cancelled`. A task must capture source inbox, originating actor, request and digest, immutable Agent/capability/limit/tool/workspace/knowledge snapshots, parent/child Runtime identities, integration state, result, and notification state in the installation database.

Prove the global Registry scheduling row contains only task ID, installation ID, state, attempt, lease owner/expiry, due time, and timestamps—never prompt, actor, result, provider secret, or repository path.

Run: `bun test tests/coding-task.test.ts tests/workspace-store.test.ts tests/registry.test.ts`

Expected: FAIL because task persistence is absent.

- [ ] **Step 2: Implement workspace-owned task storage**

Add additive WorkspaceStore migrations for:

- `coding_tasks` immutable admission snapshot and current state;
- `coding_task_runs` parent and child Runtime receipts;
- `coding_task_events` append-only transitions/effects; and
- `coding_task_notifications` delivery state and attempts.

Every query remains scoped to the already-open installation WorkspaceStore. Add compare-and-swap transition methods and stable digests. Do not expose a cross-workspace content query.

- [ ] **Step 3: Implement the minimal global schedule and reconciliation**

Add a Registry `coding_task_schedule` table with claim, heartbeat, complete, retry, cancel-request, and expired-lease recovery methods. `CodingTaskService.admit()` first commits the workspace record, then idempotently inserts the global schedule row. Startup reconciliation scans each installation for locally queued/running tasks missing an index and repairs only the index.

Use a stable task ID derived from the source inbox identity so callback replay cannot create a second task.

Run: `bun test tests/coding-task.test.ts tests/workspace-store.test.ts tests/registry.test.ts`

Expected: PASS.

- [ ] **Step 4: Run Task 4 verification and commit**

Run: `bun test tests/coding-task.test.ts tests/workspace-store.test.ts tests/registry.test.ts && bun run typecheck`

Commit:

```text
feat: persist durable installation coding tasks
```

---

## Task 5: Split foreground intake from background task execution

**Files:**

- Create: `src/dispatch/intake-router.ts`
- Create: `src/coding/task-scheduler.ts`
- Modify: `src/dispatch/dispatcher.ts`
- Modify: `src/app.ts`
- Modify: `tests/helpers/dispatch-fixture.ts`
- Test: `tests/dispatcher.test.ts`
- Test: `tests/coding-task.test.ts`

- [ ] **Step 1: Write failing capability-routing tests**

Cover assistant-only, coding-only, and dual-capability Agents:

- assistant-only never calls intent preview and never creates a CodingTask;
- coding-only creates a task only when the request forms coding work, otherwise gives a bounded clarification/capability response;
- dual capability uses the Runtime preview result; and
- preview failure retries the inbox and creates no write session or task.

Run: `bun test tests/dispatcher.test.ts -t capability`

Expected: FAIL because Dispatcher assumes every admitted message is an assistant run.

- [ ] **Step 2: Implement immutable intake routing**

Create `IntakeRouter` that receives a resolved installation/Agent snapshot and returns either an assistant run plan, a coding-task admission plan, or a safe refusal. It must never own provider rendering or call SQLite directly; inject Registry, Runtime preview, and CodingTaskService ports.

For a coding plan, persist the task before presenting the short acknowledgement. Mark the inbox complete only after task persistence and acknowledgement state are durable.

- [ ] **Step 3: Write the concurrency regression before changing the Dispatcher**

Use deferred promises in `tests/dispatcher.test.ts`:

1. admit coding task A and leave its background Runtime pending;
2. admit an assistant message from the same installation;
3. assert its first visible card output completes while A is still pending;
4. admit a message from a second installation and assert it also completes; and
5. release A and assert one terminal task transition.

Run: `bun test tests/dispatcher.test.ts -t background`

Expected: FAIL because the current global `#queue` serializes all work.

- [ ] **Step 4: Replace the global queue with explicit lanes**

Keep ordered foreground admission per installation while allowing separate installations in parallel. Run CodingTaskScheduler independently from foreground Dispatcher and outbound delivery. Track active promises so `stop()` drains safely. Enforce `maxConcurrentTasks` only when non-null; null must not become an implicit `1`.

Start channel connection before task/outbound delivery claims so persisted effects are deferred rather than exhausted while the provider is unavailable.

Run: `bun test tests/dispatcher.test.ts tests/coding-task.test.ts`

Expected: PASS.

- [ ] **Step 5: Run Task 5 verification and commit**

Run: `bun test tests/dispatcher.test.ts tests/coding-task.test.ts tests/stream-delivery.test.ts && bun run typecheck`

Commit:

```text
feat: run coding tasks outside the chat lane
```

---

## Task 6: Execute coding tasks through canonical Runtime fan-out and serialized integration

**Files:**

- Create: `src/coding/task-runner.ts`
- Create: `src/coding/integration-coordinator.ts`
- Modify: `src/runtime/runtime-host.ts`
- Modify: `src/coding/task-scheduler.ts`
- Modify: `src/runtime/pack.ts`
- Test: `tests/coding-task.test.ts`
- Test: `tests/runtime-host.test.ts`

- [ ] **Step 1: Write failing parent/child execution tests**

Prove each CodingTask receives a distinct `coding-task:<taskId>` write session and stable Runtime `client_request_id`. Model the parent using Runtime `agent_task.spawn/list/wait/cancel`; assert child Runtime run IDs and isolated worktree receipts are persisted under the originating task and actor.

Also prove configured child count/runtime/tool-call limits are passed as authority constraints, while null values are omitted rather than replaced with defaults.

Run: `bun test tests/coding-task.test.ts tests/runtime-host.test.ts -t fan`

Expected: FAIL because no task runner or child receipt projection exists.

- [ ] **Step 2: Implement the neutral coding run API**

Extend RuntimeHost with a coding-task method that:

- loads only an enabled authorized coding workspace;
- uses `["read", "write"]` and the immutable Agent revision;
- supplies the task acceptance, verification, and limit instructions;
- relies on Runtime's canonical child controls and isolated worktrees;
- follows public run/child/effect receipts; and
- resumes by stable submission lookup after restart.

Do not build an in-memory VoxLoom subagent executor.

- [ ] **Step 3: Implement parent fan-in and serialized integration**

TaskRunner waits for the parent terminal decision, records child partial/failure evidence, and performs final verification. IntegrationCoordinator holds one installation-scoped lease only for the integration phase. A conflict becomes an explicit failed/needs-attention result; never force-reset, overwrite, or merge with unresolved conflicts.

Run: `bun test tests/coding-task.test.ts tests/runtime-host.test.ts`

Expected: PASS.

- [ ] **Step 4: Add cancellation and crash recovery tests**

Prove queued cancellation is immediate; running cancellation calls the Runtime transition once; an expired scheduler lease resumes the same Runtime submission; and process restart does not duplicate child Runs, code effects, or integration.

Run: `bun test tests/coding-task.test.ts -t 'cancel|restart|lease'`

Expected: PASS.

- [ ] **Step 5: Run Task 6 verification and commit**

Run: `bun test tests/coding-task.test.ts tests/runtime-host.test.ts && bun run typecheck`

Commit:

```text
feat: execute and fan in runtime coding tasks
```

---

## Task 7: Add durable direct completion notification with group fallback

**Files:**

- Modify: `src/domain.ts`
- Modify: `src/channels/contracts.ts`
- Modify: `src/channels/dingtalk/adapter.ts`
- Modify: `src/channels/dingtalk/openapi.ts`
- Modify: `src/coding/task-scheduler.ts`
- Modify: `src/workspaces/workspace-store.ts`
- Test: `tests/dingtalk.test.ts`
- Test: `tests/coding-task.test.ts`
- Test: `tests/dispatcher.test.ts`

- [ ] **Step 1: Write failing provider-neutral notification tests**

Define a notification target that supports direct-to-originator and optional source-group fallback without leaking DingTalk-specific fields into TaskRunner. Test completed, failed, cancelled, and integration-conflict summaries.

Prove task terminal state and notification terminal state are independent.

Run: `bun test tests/coding-task.test.ts -t notification`

Expected: FAIL because completion notification is not modeled.

- [ ] **Step 2: Extend the Channel contract and DingTalk rendering**

Use the existing DingTalk proactive OTO API with the stored source `senderStaffId`. Add group fallback rendering with an explicit mention of only the originating user. Validate the exact DingTalk SDK request fields in focused unit tests; do not overload undocumented token/emotion fields as idempotency keys.

The channel adapter returns a provider receipt and classifies failures as transient or permanent without persisting secret-bearing responses.

Run: `bun test tests/dingtalk.test.ts`

Expected: PASS.

- [ ] **Step 3: Implement durable delivery and fallback transitions**

On task terminal state, idempotently create one workspace notification effect and one minimal claim index. Retry transient direct failures with persisted attempts. After a classified permanent direct failure, switch once to group mention fallback; a direct-origin task has no group fallback. Restart resumes notification only and cannot rerun Runtime or integration.

Run: `bun test tests/coding-task.test.ts tests/dispatcher.test.ts`

Expected: PASS.

- [ ] **Step 4: Run Task 7 verification and commit**

Run: `bun test tests/dingtalk.test.ts tests/coding-task.test.ts tests/dispatcher.test.ts && bun run typecheck`

Commit:

```text
feat: notify coding task originators durably
```

---

## Task 8: Complete operator flows, recovery diagnostics, and Slice 4 evidence

**Files:**

- Modify: `src/cli.ts`
- Modify: `src/doctor.ts`
- Modify: `scripts/smoke-compiled.ts`
- Modify: `scripts/live-dingtalk-gate.ts`
- Modify: `README.md`
- Modify: `docs/operators/dingtalk.md`
- Create: `docs/verification/2026-08-21-slice-4-automated-receipt.md`
- Create: `docs/verification/2026-08-21-slice-4-live-receipt.md`
- Test: `tests/cli.test.ts`
- Test: `tests/doctor.test.ts`
- Test: `tests/coding-task.test.ts`

- [ ] **Step 1: Write failing task-operation CLI tests**

Add:

```text
voxloom task list [--installation ID] [--state STATE]
voxloom task show --task ID
voxloom task cancel --task ID --expected-revision N
voxloom task retry --task ID --expected-revision N
```

Output attribution, Runtime child receipts, integration state, and notification state only when querying one exact installation/task. Default diagnostics show counts and digests, not content, actor IDs, paths, or secrets.

Run: `bun test tests/cli.test.ts`

Expected: FAIL, then PASS after wiring commands through CodingTaskService.

- [ ] **Step 2: Extend deep doctor and two-process recovery smoke**

Doctor must prove:

- Agent capability defaults and nullable limits;
- assistant tool non-disclosure and coding write authority;
- a pending coding task does not block foreground response;
- same-Agent installations cannot read each other's task content;
- expired task/notification leases resume without duplicate Runtime submission;
- rebind retains installation data but changes foreground session scope; and
- compiled process trees contain no Python or sidecar process.

Use two independent compiled VoxLoom process executions for restart evidence. Do not label manually seeded state as a real Runtime rerun proof.

Run: `bun test tests/doctor.test.ts && bun run compile && bun run smoke:compiled`

Expected: PASS with explicit compiled binary digest and sampled process tree.

- [ ] **Step 3: Update operator documentation**

Document the exact Agent creation, coding-workspace authorization, discovery, binding, revision policy, pause/rebind/unbind, task inspection, and notification fallback flow. Clearly state that all group members may request coding when enabled, and every task records who asked for what.

Document future Channel extension against `ChannelAdapter`, not DingTalk branches in Agent logic.

- [ ] **Step 4: Run full automated verification**

Run in order:

```text
bun test
bun run typecheck
bun run compile
bun run smoke:compiled
git diff --check
```

Expected: all tests and typecheck pass; compiled smoke uses the embedded Runtime source identity and one VoxLoom executable; diff check prints nothing.

- [ ] **Step 5: Write immutable receipts and self-review**

The automated receipt records final VoxLoom commit, exact Runtime commit/source digest, test and assertion counts, compiled binary digest, process tree, commands, and limitations. The live receipt must remain:

```text
Status: NOT RUN
```

until a real DingTalk direct/group test proves acknowledgement, foreground responsiveness while coding remains active, final direct notification, and group mention fallback where safely testable.

Review the complete changed surface: domain, Registry migrations, WorkspaceStore isolation, Runtime authority, Dispatcher concurrency, task recovery, DingTalk notification requests, CLI, build provenance, docs, and untracked files. Fix every concrete finding before final verification.

- [ ] **Step 6: Commit Slice 4 evidence**

Commit implementation documentation first, rebuild the receipt against that commit, then commit only the receipt update:

```text
docs: verify durable coding agent slice
```

Do not include `.superpowers/`, credentials, local databases, compiled binaries, or provider payloads.

---

## Task 9: Slice 4 completion gate and Slice 5 handoff

**Files:**

- Modify: `docs/superpowers/specs/2026-08-21-voxloom-agent-capabilities-and-coding-tasks-design.md`
- Create: `docs/superpowers/specs/2026-08-21-voxloom-admin-console-design.md`

- [ ] **Step 1: Classify Slice 4 honestly**

Mark the implementation complete only if automated acceptance is green and the recorded source/binary identities match the tested checkout. Classify provider acceptance separately as `PASS` or `NOT RUN`; never convert source or mocks into a live claim.

- [ ] **Step 2: Begin Slice 5 from the shared application services**

Inventory the exact services and revision conflicts the console will call. Design the local non-technical administration console around Agent definitions, Channel connections, discovered groups, installations, knowledge, coding workspaces, tasks, attribution, and notification status. The console must never write SQLite directly or create a second configuration model.

- [ ] **Step 3: Commit the Slice 5 design separately**

Commit:

```text
docs: design voxloom administration console
```

Do not claim the console implemented until its own plan and acceptance evidence are complete.

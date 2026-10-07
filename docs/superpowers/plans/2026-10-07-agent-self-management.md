# Agent self-awareness and self-management for general-purpose tasks

**Status:** plan v1, 2026-10-07. Baseline: local `main @ ad8e17c`. Implementation is sliced; each slice is test-first, shippable alone, and committed separately. Memory integration is explicitly out of scope (separate design with visibility scopes).

**Owner direction (2026-10-07):** three components — host-provided self-context per run, a default `voxloom-self-management` Skill, and persistent configuration. The LLM decides how to proceed from Skill text and tool descriptions; the host owns identity, authorization, resource ownership, persistence and execution. An Agent must not modify administrator-controlled group bindings or shared configuration it does not own. Scheduled occurrences enter the same personal-task pipeline as interactive requests, resolve the initiator's currently valid bindings, and deliver to the configured destination. Every operation returns a concrete receipt.

## Source-backed facts the design rests on

| Fact | Where |
|---|---|
| A general-purpose personal task runs in the executor child. The child's RuntimeHost uses `ExecutorSessionStore` (not a Registry), so `host_skills`, `routine`, `group_memory`, `robot_push` are never registered there. The only host capability is `voxloom.machines`. | `src/executor/executor-main.ts:578`, `src/runtime/runtime-host.ts:765-787` |
| The executor strips `hostGrant`, `hostCapabilityBinding`, `memory`, `chatIsolation`, workspace paths from input (`FORBIDDEN_INPUT`). Capability authority comes only from per-dispatch ports the parent passes to `link.dispatchRun({...})`, keyed by the tracked run. | `executor-main.ts:190,319-353`; `src/accounts/personal-tools/service.ts:897-920` (machines port) |
| The machines capability is the template: parent port `machines.forUser(userId)` → `dispatchRun({ machines: { invoke } })` → executor `createMachineCapabilityProvider` with binding subject `voxloom.personal:<clientRequestId>`. | `src/executor/machine-capability.ts`, `src/admin/console-server.ts:613` |
| `buildPersonalAgentRun` injects: Agent instructions, `PERSONAL_TASK_HOST_NOTE`, `taskDeliveryHint`. It does not inject name, model, skills, knowledge, ownership. KBs are forced to `[]` on the wire. Tests assert no scope/conversation ids leak. | `src/accounts/personal-tools/agent-run.ts:19-133`, `tests/personal-agent-run.test.ts:113` |
| Identity on this path: `PersonalTaskRequest.userId` (initiator), `agent{ownerAccountId, agentId, revision}`, `source.provider ∈ web|dingtalk|routine`. `routine` is a placeholder nothing produces yet. | `src/accounts/personal-tools/model.ts:95-148` |
| Agent writes: `Registry.updateAgent(id, expectedRevision, patch)` CAS, wrapped by `AdminService.updateAgent`; HTTP `PATCH /api/admin/v1/agents/:id` with `agentPatchSchema` in the owner's worker. Agents have no account column; ownership = which tenant registry. | `src/storage/registry.ts:3116`, `src/admin/admin-service.ts:395`, `src/admin/console-server.ts:1196-1270` |
| Skills: `AgentSkillManagerService.invoke(context, op, args)` (info/list/install/enable) with CAS, idempotency table, provenance; registered as `hostSkillManagement` only on Registry-backed hosts; bound per run only with a `hostGrant`. Worker admin routes also exist: `GET/POST /agents/:id/skills`, `DELETE .../skills/:name`, `POST .../skills/apply`. The session fence returns true for unknown sessions. | `src/skills/agent-skill-manager.ts`, `runtime-host.ts:2206-2243`, `registry.ts:5870` |
| Default skills today: DWS+a1 bundle pre-deployed under `<dataRoot>/provider-skills/...`, merged into every run's skill scope by `mergeDefaultProviderScope`; never written to `agent.skills`. The only SKILL.md in the repo (`skills/voxloom/`) is operator CLI documentation, not shipped to runs. | `src/skills/default-provider-skills.ts`, `runtime-host.ts:1986-1996` |
| Routines (`src/automation/*`) are tenant-registry objects with actors `operator|conversation`, require a local `assistant` Agent, run read-only with no `hostGrant`, deliver via announcements to a conversation or robot. They cannot target a personal task. Schedule math is reusable: `src/automation/schedule.ts` (`once|interval|daily|weekly`, timezone, `nextRoutineOccurrence`, `summarizeRoutineSchedule`). | `src/automation/routine-service.ts`, `scheduler.ts:160-283`, `schedule.ts` |
| Workers are separate processes; the platform parent reaches a user's worker through `AccountWorkerManager.ensure(userId)` and the gateway's proxy transport with a per-worker token. | `src/accounts/worker-manager.ts`, `src/accounts/gateway.ts:75-160` |
| Personal task trace: `tracer.note(code, message, data, level)`; events show on the task page. | `service.ts` `#note`, `tests/personal-task-flow.test.ts` |

## Global constraints (apply to every slice)

1. **No identity from the model.** The subject Agent, the initiator, the owner and the destination are resolved by the host from the tracked run (`clientRequestId` → `Tracked`), never from tool arguments. Keep `FORBIDDEN_INPUT` intact.
2. **Ownership gate.** Mutating self-management (config update, skill install/enable) is allowed only when `request.agent.ownerAccountId === tracked.userId`, the user is enabled, and the task is live (not final, not retired, not revoked). Otherwise the operation is refused with a stable code (`self_not_owner`) and a Chinese message that says the Agent is shared and only its owner can change it. Schedules are owned by the initiator and are allowed for any Agent the initiator can currently use.
3. **No admin surface.** Nothing here can touch user groups, provisions, installations, PZone access, capability packs, coding execution mode, limits, Agent kind, or another Agent.
4. **Effective next run.** Config and skill changes create a new Agent revision and take effect in subsequent runs; the current run stays frozen (same contract as `host_skills`: `effective: "future_run"`). Receipts say so.
5. **Receipts are durable.** Every mutation writes a `task.self_management` trace note with `{operation, outcome, agent_revision? , schedule_id?, next_run_at?}` (no secrets, no paths) and returns a structured result the model relays.
6. **No recursion.** A routine-origin occurrence (`source.provider === "routine"`) gets the self capability in describe-only form: no config writes, no skill writes, no schedule writes.
7. **Scheduled occurrences are ordinary personal tasks.** Same admission, same policy, same executor, same approval waiting, same trace, same result delivery; `source.provider = "routine"`, `source.connectionScope = "routine:<scheduleId>"`, `messageId` unique per occurrence.
8. **Same-pipeline revalidation per occurrence.** At fire time the host re-checks: user enabled; Agent still visible to the user through the current directory (`agents(userId)`), enabled, local, assistant pack; model resolvable. A failed check records a skipped occurrence with a reason in schedule history and does not create a task. A disabled user pauses the schedule.
9. **Tests first; preserve unrelated dirty files; stage only this slice's files.** Baseline notes: run `bun test <file>` per slice; the full suite takes ~10 minutes and has known environment-only failures (deploy-script, skill-cli, skill-catalog, personal-isolation, personal-fixed-runtime-launch, telemetry-delivery, knowloom-endpoint, doctor, managed-knowledge-e2e). Typecheck: `bun run typecheck:console` separately if `typecheck:server` stops on the two pre-existing `@aerie/agent-core` fixture errors.
10. **Language.** Model-facing instruction text, refusal messages and receipts in Chinese with stable English codes, matching `robot_push`/`machines` style. Code comments and tests in English.

## Model-facing surface

One host capability provider in the executor, `voxloom.agent-self`, namespace `agent_self`, binding subject `voxloom.personal:<clientRequestId>` (same subject as machines so bindings merge). Operations:

| op | available in | does |
|---|---|---|
| `describe` | all personal runs | returns the live self-context (below) plus `available_operations[]` and `unavailable[]{op, code}` |
| `update_config` | interactive, owner only | `{expected_revision, patch}`; patch keys limited to `displayName, serviceProfile, instructions, modelId, thinkingEffort, knowloomKbs`; returns `{agent_revision, effective:"future_run", changed:[keys]}` |
| `skills_list` / `skill_install` / `skills_enable` | interactive, owner only | semantics of `host_skills.list/install/enable` (same args and result shapes, `expected_revision` CAS). See Slice 3 for the transport decision; if `host_skills.*` itself can be exposed on this path, do that instead of duplicating, and keep `agent_self` to describe/config/schedule. |
| `schedule_create` / `schedule_list` / `schedule_update` / `schedule_pause` / `schedule_resume` / `schedule_delete` / `schedule_history` | interactive | personal schedules (Slice 4); `create` returns `{schedule_id, next_run_at, summary, destination}` |

**Self-context block** (host-generated, injected as one instruction section titled `关于你自己` and also returned by `describe`):
- 身份: Agent display name, agent id, revision; "由你的使用者拥有" or "共享 Agent（所有者：<display name>），你不能修改它的配置".
- 模型: resolved model id (the one actually dispatched), thinking effort.
- 技能: enabled skill names from `agent.skills`; plus "默认提供：DWS/a1" when the default provider bundle is present.
- 资源: bound knowledge base count with the truthful note that this execution path currently does not attach them (mirror `run.capability_unavailable`); machines available yes/no.
- 任务来源与回传: `source.provider` and the delivery sentence already produced by `taskDeliveryHint`.
- 可用的自我管理操作: list, and for each unavailable one the reason (not owner / scheduled run / feature not configured).
- No account ids, no paths, no connection scopes, no message ids (keep `tests/personal-agent-run.test.ts:113` green).

**Default Skill** `skills/voxloom-self-management/SKILL.md` (frontmatter `name: voxloom-self-management`), with `references/receipts.md`. Shipped inside the binary (prefer Bun text import `with { type: "text" }`; verify `bun run compile` bundles it) and materialized at parent startup to `<dataRoot>/host-skills/voxloom-self-management/` with a digest check, then merged into the personal run's skill scope the same way `mergeDefaultProviderScope` does. It teaches: read `关于你自己` first; call `agent_self.describe` when unsure; how to run each operation; always relay the receipt verbatim (revision / skill result / schedule id and next time); never claim a change applies to the current run; what to tell the user when refused (`self_not_owner`, `self_scheduled_run`, `self_stale_revision`, `self_model_unavailable`, `self_unavailable`).

## Slices

### Slice 1 — self-context, `agent_self.describe`, default Skill

Files: `src/accounts/personal-tools/agent-run.ts` (self-context builder, pure function `selfContextSection(input)`), `src/accounts/personal-tools/self-context.ts` (new; types + builder + describe projection), `src/executor/self-capability.ts` (new provider, modeled on `machine-capability.ts`), `src/executor/executor-main.ts` (register provider; dispatch record gains `self` port and binding), `src/accounts/personal-tools/service.ts` (parent port `self: { invoke }` on `dispatchRun`, describe handler reading the tracked request), `src/skills/host-skills.ts` (new: embedded default skill materialization + scope merge), `src/runtime/runtime-host.ts` (merge host-skill root for personal runs only; smallest change), `skills/voxloom-self-management/SKILL.md`, `references/receipts.md`.

Tests (write first, run, confirm FAIL, then implement):
- `tests/personal-self-context.test.ts`: section content for owner vs shared Agent; model/effort/skills/KB count present; no ids/scopes/paths; routine-origin marks writes unavailable.
- `tests/personal-self-capability.test.ts`: executor-side provider refuses without binding; `describe` round-trips through the port; forged `client_request_id` refused (mirror `machine-capability.test.ts`).
- `tests/host-skills-bundle.test.ts`: embedded skill materializes deterministically; digest mismatch rewrites; scope includes the root for a personal run and not for conversation runs.
- Existing: `tests/personal-agent-run.test.ts`, `tests/personal-executor-routing.test.ts` (capability inventory now lists `agent_self.describe`), `tests/machine-capability*.test.ts` stay green.

### Slice 2 — `agent_self.update_config`

Parent-side handler: verify ownership gate; resolve the owner worker with `AccountWorkerManager.ensure(ownerAccountId)` and call its `PATCH /api/admin/v1/agents/:id` with `{expectedRevision, ...patch}` through the existing internal transport (find the function the gateway uses; do not open the tenant registry read-write from the parent). Validate `patch` against a strict subset schema before forwarding; `modelId` must resolve through the same resolution `buildPersonalAgentRun` uses for the initiator (shared catalog → managed provisions → private route), else `self_model_unavailable`. Map 409 to `self_stale_revision{current_revision}`. Write the `task.self_management` note. Tests: `tests/personal-self-config.test.ts` (owner ok with revision bump; shared refused; stale; forbidden keys rejected; model not in catalog refused; receipt note recorded; current run unchanged).

### Slice 3 — skills on the personal path

Investigate first and record the decision in the final report: **Option A** register `hostSkillManagement` on the executor RuntimeHost with an `invoke` that forwards over a new `self` port sub-channel to the parent, which forwards to the owner worker where `AgentSkillManagerService.invoke` runs (needs a worker-internal route and a way for the executor to supply a host-skill binding without `hostGrant`: a new trusted field set after sanitize, never accepted from raw input). **Option B** implement `agent_self.skills_list/skill_install/skills_enable` over the worker's existing `/agents/:id/skills*` routes. Prefer A if the binding can be supplied without weakening `FORBIDDEN_INPUT` and `#assertHostSkillIdentity` still holds; otherwise B. Either way: owner-only, CAS on `expected_revision`, `effective: "future_run"`, receipt note. Tests: `tests/personal-self-skills.test.ts` plus `tests/agent-self-skills-runtime.test.ts` and `tests/agent-skill-manager.test.ts` unchanged and green.

### Slice 4 — personal schedules

Store: new tables in the platform-private control store (`src/accounts/personal-tools/control-store.ts`): `personal_schedules(schedule_id, user_id, owner_account_id, agent_id, message, schedule_json, timezone, destination_json, enabled, revision, next_run_at, last_fired_at, created_from_request_id, created_at, updated_at, deleted_at)` and `personal_schedule_runs(schedule_id, scheduled_for, outcome ∈ created|skipped, request_id?, reason?, created_at, UNIQUE(schedule_id, scheduled_for))`. Reuse `normalizeRoutineSchedule` / `nextRoutineOccurrence` / `summarizeRoutineSchedule` from `src/automation/schedule.ts`.

Destination: `{kind:"task_page"}` always; `{kind:"conversation", connectionScope, conversationId}` allowed only when the creating task's `source.provider === "dingtalk"` (copied from the creating request, never from arguments). Robots are out of scope for this slice.

Scheduler: `src/accounts/personal-tools/schedule-host.ts`, started by the platform parent next to the personal service (1s poll like `AutomationScheduler`, single in-flight materialization, `UNIQUE(schedule_id, scheduled_for)` makes firing idempotent). Each due occurrence runs the constraint-8 revalidation, then calls the existing `createTask`/`admitChannelTask` path with `source.provider="routine"` and the destination mapped to the existing `resultDelivery`/channel publish machinery. Missed occurrences while the parent was down: fire once for the latest missed time, skip the rest with reason `missed_while_down` (same policy as routines).

Capability ops as in the table; `schedule_create` args `{message, schedule:{kind,...,timezone?}, destination?: "task_page"|"conversation"}`; the Agent is always the current task's Agent. `schedule_history` returns the last 20 runs with outcome/reason/request id. Tests: `tests/personal-schedule-store.test.ts`, `tests/personal-schedule-host.test.ts` (due → task created with provider routine; skipped reasons; idempotent refire; disabled user pauses; routine-origin task has describe-only self capability), `tests/personal-self-schedule.test.ts` (ops, receipts, ownership of schedules by initiator, no cross-user listing).

### Slice 5 — console visibility

On 我的任务 (`src/admin/console/client/features/personal-tasks/`): a compact "定时" section listing the person's schedules (summary, Agent, next run, destination, state) with pause/resume/delete, reading new parent-only routes under `/api/auth/v1/personal-schedules` (same cookie/Origin/no-store rules as personal tasks). Task rows from routine origin already carry the `定时任务` label. Tests: `tests/console-client/personal-schedules.test.ts`, `tests/personal-http.test.ts` additions. Keep it small; no new page.

### Slice 6 — validation and landing

`bun install --frozen-lockfile`; targeted suites; full `bun test` in the background; `bun run typecheck` (console separately if the server typecheck stops on the pre-existing fixture errors); `bun run verify` because the compiled binary now embeds a skill. Report failures verbatim. Commit per slice on `main`; do not push (the owner submits to both remotes).

## Definition of done

A user, in a web or DingTalk-originated personal task, can say "给自己装这个 skill", "以后用这个模型", or "每天 09:00 跑一次这个检查", and the Agent performs the operation and returns a receipt with the new Agent revision, the skill installation result, or the schedule id with its next execution time. The same requests against a shared Agent are refused with the owner named. Scheduled occurrences appear as ordinary personal tasks tagged 定时任务, run with the initiator's current bindings, and deliver to the configured destination. Nothing in this work changes group bindings, provisions, PZone, or any other Agent.

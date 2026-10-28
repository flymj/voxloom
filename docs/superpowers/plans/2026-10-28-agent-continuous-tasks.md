# Agent Continuous Tasks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Deliver an Agent capability that autonomously reads, acts, waits and checks again across Aone/GitLab, with durable recovery and Workbench/DingTalk control.
**Architecture:** A revisioned Agent flag authorizes a dedicated agent_loop Host Capability. A durable loop service owns cycles, identity and timed wakes; each due cycle invokes the Agent itself with the preserved context and checkpoint. Account plugins retain all external credentials and ordinary tool execution.
**Tech Stack:** TypeScript, Bun, SQLite, Zod, existing embedded Runtime and plugin bridges.
**Dependency update:** The canonical sibling Runtime needs a host-owned all-tool admission/terminal barrier; implement in isolated flyclaw-runtime-loop checkout with TS tests and export/contract verification.
**Spec:** docs/superpowers/specs/2026-10-28-workbench-agent-loop-design.md

## Global Constraints

- Agent itself continually checks; the host never filters external business changes before calling the Agent.
- User chose Terra collaboration and authorized completion; proceed through this plan without another planning approval.
- Agent field: continuousTask: { enabled: boolean }, default { enabled: false }; local Agent only.
- Preserve original conversation and live shared identity; no personal-account fallback and no private delivery fallback.
- Every logical loop has one effective cycle at a time; stable session/checkpoint, durable timer and fenced controls.
- No static business-action allowlist. Native Aone and generic GitLab tools provide authorized operations.
- Preserve unrelated original checkout changes. Work only in the managed agent-continuous-tasks worktree.
- Default validation: frozen install, bun test, typecheck, and bun run verify for shipped binary.
- Submit intended landing commits to both unrelated remote histories by cherry-pick, never merge histories or push same SHA.

## Review Focus

- Pause/stop/config revoke racing an admitted round: no extra cycle or post-revocation tool grant.
- Restart after external write with unknown response: no blind automatic write replay.
- External comments resembling lifecycle commands or approvals: treated as tool data.
- Same Agent used in multiple groups: distinct principal, source identity, workspace and session.
- Browser reload/close and missing plugin credentials: persistent visible state, no false completion.

### Task 1: Agent configuration and revision persistence (root)

**Files:** src/domain.ts, src/storage/registry.ts, src/agent-config-cli.ts, src/admin/console/client/features/agents/{model,view,list}.ts and focused tests.
**Produces:** AgentDefinition.continuousTask.enabled; stored in current rows/revisions, default false, round-trips API and forms. Remote Agents reject enabling it.
- [x] Write configuration/registry tests for default, enable/update/reload and remote refusal; run red.
- [x] Implement schema, migration, row serialization, revision snapshots and config UI.
- [x] Run registry/config/form tests and record evidence.

### Task 2: Durable service, runtime capability and channel integration (Terra core)

**Files:** new src/loops/*; src/executor/{link-server,executor-main}.ts and new capability; src/accounts/personal-tools/{service,model,channel-coordinator}.ts; src/admin/console-server.ts; src/app.ts; src/channels/workbench/adapter.ts; appropriate IPC and focused tests. Own backend routes, not assets.ts or Agent config/storage registry.
**Consumes:** Task 1 Agent flag. Existing PersonalToolsService task/session/authority primitives.
**Produces:** agent_loop.start/wait/complete/state/list/pause/resume/stop via production link; persist loops/cycles/steering; due-loop scheduler starts actual Agent runs. Backend Workbench routes below.
- [x] Write real SQLite tests for create/wait/due/reopen/lease fencing, duplicate start/wake and lifecycle races; observe red.
- [x] Implement store and coordinator: one nonterminal loop per execution conversation; preserve source, authority and stable session. Default minimum wait 15 seconds, report actual wake time.
- [x] Integrate trusted production capability binding, semantic config revoke, clean cycle handoff, and original-channel admission/results. No background business polling, no copied human sender from external content.
- [x] Hook scheduler lifecycle into production Console composition; ensure worker/shared sources and member revocation are revalidated. Running user steering is queued instead of rejected or mistaken for approval.
- [x] Implement authenticated GET/POST /api/workbench/v1/conversations/:cid/loops; GET returns {loops: LoopView[]}, POST accepts {goal, resources?: string[]}. POST /api/workbench/v1/conversations/:cid/loops/:loopId/:action accepts {expectedRevision}, action pause/resume/stop/wake. Use parent gateway/IPC where workers cannot access platform control data.
- [x] LoopView minimum fields: loopId, goal, status, revision, nextWakeAt:number|null, summary:string, updatedAt:number; optional checkpoint,lastError,resources. Explicit status is durable. Return same shape {loop: LoopView} for mutation.
- [x] Add production-boundary and channel tests including no changes still invokes model, dynamic tool sequences, real user vs external text, isolated same-Agent groups, restart, and uncertain-write reconciliation/blocking.
- [x] Run focused tests/typecheck, self-review and provide changed-file/test report. Do not commit or regenerate Console bundle; root coordinates integration.

### Task 3: GitLab generic account plugin (Terra plugin)

**Files:** plugins/gitlab/*, scripts/build-plugin-packages.ts, src/plugins/builtin-packages.ts, src/plugins/builtin-assets.json, plugin tests/docs only. Avoid core/UI owned files; notify root if another integration is necessary.
**Produces:** installable/embedded gitlab plugin using bound instance+token, a generic gitlab api command, usage Skill, account identity/check/revoke. Reuse Gerrit lifecycle pattern.
- [x] Verify GitLab official docs for auth/user/API/pagination and deployed prefixes before code.
- [x] Write protocol/request tests including instance confinement, credential masking, method/body semantics, pagination and unknown writes; observe red.
- [x] Implement generic API bridge; no business-action list, no ambient global account, no redirect credential leak, bounded responses and deadlines.
- [x] Embed plugin and test built adapters from isolated cwd, resource digests and marketplace inventory.
- [x] Run focused tests/typecheck; report files/evidence. Do not commit; root coordinates integration.

### Task 4: Workbench task controls and awareness (root)

**Files:** src/channels/workbench/assets.ts, src/runtime/agent-awareness.ts, relevant product instructions/skills and new tests; src/admin/console/generated.ts generated at integration only.
**Consumes:** Task 2 routes/LoopView. UI uses textContent/escaped content and API access checks.
- [x] Write focused UI/contract tests for one updating card, reload state, next wake, and revision-bound controls; observe red.
- [x] Add create/inspect/pause/resume/stop/wake controls and state display; no no-change chat spam. Maintain bounded progress and Console trace links.
- [x] Add Agent awareness only when capability is actually bound; explain autonomous checks and original-context results.
- [x] Run focused UI tests and regenerate Console only after all source edits finish.

### Task 5: Integration review, validation and submission (root + Terra review)

**Files:** integration fixes, docs/operators/agent-continuous-tasks.md, task evidence.
- [x] Review each ownership slice for spec and quality; fix material findings with focused regressions.
- [x] Validate scripted Agent chooses read/wait/read/write/read/complete, plus source revoke, stop/restart and one card.
- [x] Run frozen install, relevant test groups, typecheck, then complete full suite and verify; compare baseline failures by name. Repair defects in touched chains and report other baseline failures honestly.
- [x] Review whole change with Terra, apply fixes, rerun affected checks; stage only task files.
- [x] Commit complete work and cherry-pick onto other remote line in isolated publishing checkout; push explicit HEAD:master and HEAD:main, verify contents on both. Preserve original checkout dirty state and attach/reuse active implementation worktree.

## Delivery evidence

Implementation and independent Terra review are complete. Validation results, baseline failures and remaining host limitations are recorded in [the verification receipt](../verification/2026-10-28-agent-continuous-tasks.md). A checked validation step records execution and classification; it does not mean the pre-existing full suite is green.

---
status: proposed
created: 2026-10-07
scope: operator-console-information-architecture-and-authorization-model
voxloom_baseline: ad8e17c (local main, one commit ahead of origin/main bd7cf53)
supersedes_in_part: 2026-09-28-console-v2-design.md §4 "Operator settings"; 2026-10-03-task-focused-console-personal-tools-design.md §3.1 "Platform administration"
---

# Operator Console Design

## 1. Decisions

The user made three product decisions on 2026-10-07. This note records them and derives the operator console from them. It is a design note, not an implementation plan and not approval to change production.

1. **A user group owns Agents.** Which Agents a person can use inside VoxLoom is decided by the groups the person belongs to. The PZone setting on an Agent is a different thing: it says whether the external PZone chat interface may reach the Agent. The two are orthogonal.
2. **The operator does not own general-purpose Agents the way a normal account does.** The operator is not a tenant. It has no Agent desk, no personal tasks, no personal resources, and no personal authorizations. Agents are owned by normal accounts; the operator authorizes them.
3. **The operator assigns group rooms.** When a group conversation is discovered on a platform channel, the operator assigns an account-owned Agent to it under 群接入. The Agent owner keeps the Agent's configuration.

Terminology: the code and the shipped shell call this principal the operator (操作者令牌, `session.operator`, 平台操作者). The approved prototypes call it 管理员. They are the same principal; this note says operator.

## 2. First principles

The participant console concentrated because its unit of work is simple: one person, one Agent, one task, one result. Home is one screen, My Tasks is one list, and the Agent desk is one column.

The operator's unit of work is not a task. Everything an operator does reduces to four questions:

| Question | Today's answer is scattered across |
|---|---|
| Who may use this deployment? | 帐号管理, 用户组 |
| What is on offer? | the operator's own Agents list, 共享资源 (providers, channels, knowledge) |
| Who gets what? | the PZone field inside each Agent editor, `groupIds` on knowledge provisions, "share to all tenants" on providers |
| What needs me right now? | nothing; 运行概览 is a first-run wizard under Tasks |

A shell that is optimized for the participant's unit cannot concentrate the operator, because it concentrates on the wrong unit. The operator console must be organized around these four questions and nothing else.

## 3. Source-backed starting point

| Fact | Where |
|---|---|
| The operator shell is the tenant shell with the personal entries removed and a 平台管理 link appended at the bottom with `margin-top: auto`. | `src/admin/console/client/app.ts` `shell()` |
| For an operator, 任务 opens 我的任务, which refuses: "平台模式不能读取个人任务". 我的账号 refuses: "平台模式不能管理个人授权". 个人资源 is listed although the operator has no personal authorizations. | `features/personal-tasks/index.ts:39`, `features/personal-account/index.ts:66` |
| The participant Home picker lists Agents from the PZone directory, not from groups. `GET /api/auth/v1/agents` calls `directory.list(userId)`, which keeps an Agent only when its `pzone_access` is `registered` or `public`, or the caller owns it. | `src/accounts/personal-tools/agents.ts:10`, `src/chat/directory.ts:84` |
| That directory also injects a pseudo-owner `PLATFORM_CHAT_OWNER_ID` named "VoxLoom" for the root registry's Agents. | `src/chat/directory.ts:89` |
| Groups exist with members only. They gate knowledge provisions through `groupIds`. Nothing links a group to an Agent. | `src/accounts/store.ts:42-48`, `src/config/provisions.ts:77` |
| The approved admin prototype had groups own Agents and derived "can use" from membership. It had four entries: Agent 服务, 群接入 (with a pending count), 用户与授权, 运行与平台. | `docs/superpowers/prototypes/console-v2/10-admin.html`, `groupSeed`, `canUse`, `nav()` |
| A platform channel provision is materialized as a DingTalk connection inside each consuming tenant's registry, with client-ID clash checks. Discovered conversations and installations live in that tenant's registry and are bound there to that tenant's Agents. | `src/accounts/provision-applier.ts:192-235`, `src/storage/registry.ts:410,421` |
| Personal tasks already execute an Agent owned by another account by reading the owner's registry read-only and running in the owner's scope. | `src/accounts/personal-tools/agent-run.ts` `loadTenantAgentDefinition` |
| The group-memory plan forbids new console pages for memory and requires the operator's edit, confirm, and reject entries to go through the unified lifecycle service. | `docs/superpowers/plans/2026-09-27-installation-experience-group-memory-1.md` 非目标, M2 |

## 4. Operator information architecture

Four entries, in this order. Nothing else is in the operator sidebar.

### 4.1 用户与授权

Job: who may use this deployment, and who gets what.

- Accounts and invitations, exactly as 帐号管理 today.
- Groups with members, as 用户组 today.
- A grant matrix on each group: the Agents and the knowledge provisions this group may use. The knowledge side is today's `groupIds`, moved from the provision form to the group. The Agent side is new (§5).
- A reverse view on each account: effective Agents and knowledge bases, derived from memberships. Read-only, for support questions.

### 4.2 供给

Job: what is on offer at platform level. This is today's 共享资源 unchanged in content: platform providers and their shared model subset, platform DingTalk channels, knowledge provisions. The only change is that the knowledge provision form no longer carries `groupIds`; the group grants them in 4.1.

### 4.3 群接入

Job: the operator's inbox. A group conversation on a platform channel that has mentioned the robot but has no Agent assigned is a pending item and counts in the sidebar badge, the way the participant's 我的任务 badge counts attention items.

- Pending rooms: conversation name, channel, first message time, the first sender's bound account if any. Action: assign an Agent (§6).
- Active rooms: assigned Agent and owner, revision policy, reply mode, state. Actions: pause, resume, reassign, unbind and retain history.
- Group memory: the operator lifecycle entries the group-memory plan requires (confirm, edit, reject, forget), attached to the room, calling the unified lifecycle service. No separate memory page.

### 4.4 运行与健康

Job: what needs me right now, then evidence. Read-only across all accounts.

- Exceptions first: connections needing attention, failed deliveries, routines that stopped, tasks waiting on an authorization that expired. Unknown stays unknown; no count is rendered as zero to look healthy (console v2 invariant 9).
- Then runs, telemetry, routines, announcements as cross-account read views. These are today's pages under 任务 with the account column added and write actions removed, except the announcement confirmation rules that console v2 §4 already assigns to the operator.

### 4.5 Removed from the operator shell

Agents desk, 任务 (all seven views), 资源 (all seven views), 个人资源, and the top-right 我的账号. The top bar keeps the identity 平台操作者 and 退出登录, and gains the mode switch the task-focused spec §3.1 already requires: 切换到个人账号, which signs the operator out and opens the personal login. Breadcrumb root becomes 平台管理.

### 4.6 Route mapping

Old operator routes are redirected deterministically. Participant routes are untouched.

| Existing route, operator audience | New destination |
|---|---|
| `#agents`, `#agents/new`, `#agents/<id>/edit`, `#agents/<id>` | `#access/agents` (the Agent grant catalog, §5.3); an id opens that Agent's grant row |
| `#platform`, `#platform/accounts`, `#accounts` | `#access/accounts` |
| `#platform/user-groups`, `#groups` | `#access/groups` |
| `#platform/shared-resources`, `#provisions` | `#supply` |
| `#installations`, `#resources/destinations` | `#rooms` |
| `#overview`, `#tasks/overview` | `#health` |
| `#runs`, `#telemetry`, `#routines`, `#announcements` and their `#tasks/...` spellings | `#health/runs`, `#health/diagnostics`, `#health/schedules`, `#health/announcements` |
| `#tasks`, `#tasks/mine`, `#personal/*`, `#account`, `#resources/*` other than destinations | recoverable not-found with a link to `#health`; never a silent reset |

## 5. Authorization model

### 5.1 Two independent switches

| Switch | Owner | Decides |
|---|---|---|
| Group grant: group → (ownerAccountId, agentId) | operator | whether members of the group see and may run this Agent inside VoxLoom: Home picker, personal tasks, group mentions routed to private tasks |
| `pzone_access` on the Agent | Agent owner | whether the external PZone chat interface may list and reach this Agent, and for whom (off, registered, public) |

Neither switch implies the other. An Agent granted to a group with PZone off is usable inside VoxLoom and invisible to PZone. An Agent with PZone public and no group grant is reachable from PZone and absent from every participant's Home.

### 5.2 Participant Agent list

`GET /api/auth/v1/agents` stops using `directory.list`. It returns the union of Agents granted to the caller's groups, plus the Agents the caller owns, each as the sanitized summary the Home picker already consumes (owner, id, revision, name, profile). An Agent is omitted when it is disabled, when its owner account is disabled, or when the owner's registry cannot be read. The `PLATFORM_CHAT_OWNER_ID` pseudo-owner disappears from this list; under decision 2 the platform owns no Agents to list.

The PZone directory keeps its own list for the chat surface. The two code paths must not be re-merged.

### 5.3 Grant catalog and sanitization

The operator grants from a catalog of every enabled account's Agents. The catalog row carries name, service profile, owner display name, enabled flag, revision, and the Agent's current PZone setting. It does not carry instructions, model configuration, knowledge references, skills, or anything else from the Agent definition. The task-focused spec's rule for shared connections applies here: tenants never see other tenants' definitions through a picker, and neither does the operator need to.

A grant references the Agent by (ownerAccountId, agentId). It does not copy the Agent and does not pin a revision; members always run the owner's current revision, matching the `follow_latest` default on installations.

### 5.4 Lifecycle

- Revoking a grant, removing a member, disabling the Agent, or disabling the owner account stops new admissions immediately. Running tasks finish under the already admitted revision, as the task-focused spec §5.6 already defines for revocation.
- Deleting an Agent removes its grants. Deleting a group removes its grants and memberships.
- The Agent owner sees, on their own Agent, the groups it is granted to, read-only. The owner can disable the Agent; the owner cannot edit grants.

## 6. Room assignment under 群接入

### 6.1 Boundary change

Today a platform channel is copied into every consuming tenant registry, and rooms discovered there are bound by that tenant on its own installations page. Decision 2 removes the only tenant the operator had, so a platform channel can no longer be served through a tenant copy that the operator binds.

Under this design a platform channel runs once, at the platform level, in the trusted platform parent. Its discovered conversations and its room assignments are platform records in the platform-private control store, outside every `users/<id>` root, the same store family the task-focused spec §3.5 uses for `personal_task_requests`. They are not written into any tenant registry.

Tenant-owned connections are unchanged. An account that configures its own DingTalk application keeps discovering and binding its own rooms on its own installations page, to its own Agents, exactly as today.

### 6.2 Assignment record

A platform room assignment holds: platform channel key, conversation id and display name, (ownerAccountId, agentId), revision policy, reply mode, task mode, state (pending, active, paused, unbound_retained), who assigned it and when. It is the platform analogue of the tenant `installations` row and carries the same per-room settings so the dispatcher behaves identically.

### 6.3 Execution

A message in a platform room is admitted by the platform parent with the trusted inbound identity rules already in force. The run executes under the Agent owner's tenant, loading the owner's current definition read-only as `loadTenantAgentDefinition` already does for personal tasks, with the owner's knowledge scope and skills. Results return to the room through the platform channel. Group memory for the room lives in a workspace keyed by the platform assignment, not in the owner's tenant, so reassigning the room to another owner's Agent keeps the group's memory with the group and never moves one owner's data into another owner's root.

Room assignment and group grants are independent. A DingTalk group's members are DingTalk identities, not necessarily VoxLoom accounts, so a room is served by assignment alone. When a member's message is routed into a caller-private task, that path keeps its existing admission rules; the room assignment does not widen them.

### 6.4 Owner visibility and consent

The Agent owner sees platform rooms assigned to their Agent on the Agent's destinations tab, read-only, with the channel name and state. The owner may stop serving a room from there; that sets the assignment to paused with reason owner_stopped and puts the room back into the operator's pending list. The owner may not reassign or unbind. Disabling the Agent pauses every assignment.

### 6.5 Migration

Existing provisioned connections inside tenant registries are the only rooms affected. For each such connection, its installations become platform assignments with the same Agent, and the tenant copy is retired through the existing `retired` state in `provision-applier.ts`. This runs once, is reversible until the tenant copy is deleted, and needs its own plan with a doctor check. Tenant-owned connections are not touched.

## 7. Non-goals

- No change to participant routes, the participant shell, or the Agent desk.
- No change to how accounts own, configure, or run Agents.
- No new memory UI; group memory entries under 群接入 call the lifecycle service the group-memory plan defines.
- No change to PZone semantics or to `pzone_access` values.
- No merging of the PZone directory with the participant Agent list.
- No operator ability to read Agent instructions, model settings, knowledge references, or skills through the console.
- Not a permission migration for tenant-owned connections and installations.

## 8. Implementation sequence

Each step is shippable alone and leaves the console truthful about what works.

1. **Group → Agent grants.** Store, admin API, 用户与授权 grant matrix, owner read-only view. Participant list switches to grants. Behind this step the Home picker is correct for the first time.
2. **Operator shell.** Four entries, route mapping, removed entries, mode switch, breadcrumb. Reuses today's accounts, groups, provisions, runs, telemetry, routines, announcements pages with the account column and operator-only write guards.
3. **运行与健康 exceptions.** A platform-level summary endpoint analogous to `/personal-tasks/summary`, feeding the sidebar badge on 群接入 and the exceptions list.
4. **群接入 for tenant-copied platform channels.** Read-only cross-tenant view of rooms on provisioned connections, so the operator can see pending rooms before the boundary change lands.
5. **Platform-run channels and assignments.** The boundary change in §6, with migration. This step needs its own reviewed plan; it touches the dispatcher, the control store, and the worker admission path.

## 9. Verification

- An operator session cannot reach any `#agents`, `#tasks`, `#resources`, `#personal`, or `#account` content; every old route lands on the mapped destination or a recoverable not-found.
- A participant in no group sees only their own Agents on Home, regardless of any Agent's PZone setting. Adding the participant to a group with a grant shows the Agent on the next load; revoking hides it.
- PZone listing is unchanged by grants in both directions.
- The grant catalog response contains no field from the Agent definition beyond the sanitized summary.
- After migration, a message in a previously tenant-copied platform room produces the same reply path and the same memory workspace it had before.

## 10. Open questions

1. Whether a group can be granted an Agent whose owner is a member of that group only, or any account's Agent. Default in this note: any enabled account's Agent, because the operator is the authority and the owner retains the stop control in §6.4.
2. Whether the owner's stop control in §6.4 should also apply to group grants, that is, whether an owner may opt an Agent out of being granted. Default in this note: no; disabling the Agent is the owner's control.
3. The exact exception set for 运行与健康 and which of them are computable from durable facts today. Telemetry's coverage rules apply; anything not durable is listed as unknown.

# Operator console implementation plan

**Status:** plan v1, 2026-10-08. Spec: `docs/superpowers/specs/2026-10-07-operator-console-design.md` (decisions 1-3 and the §10 defaults apply). Baseline: local `main @ 42b27b8`. Sliced, test-first, one commit per slice. Steps P1-P4 are ordinary store, API and console work; P5 is the platform-channel boundary change and is implemented only after the owner has read its section here.

## Facts the slices rest on

| Fact | Where |
|---|---|
| Groups: `account_groups(group_id, name UNIQUE NOCASE, description)` and `account_group_members(group_id, user_id)` in the platform account store; methods `listGroups/createGroup/updateGroup/deleteGroup/setGroupMembers`. No link to Agents. | `src/accounts/store.ts:42-50, 302-380` |
| Group admin API: `GET/POST /api/admin/v1/groups`, `GET/PATCH/DELETE /groups/:id`, `PUT /groups/:id/members`; operator-only, served by the platform parent (`accounts.worker` returns 403 `operator_required`). | `src/accounts/admin-api.ts:7-45`, `src/admin/console-server.ts:1040` |
| Participant Agent list: `GET /api/auth/v1/agents` → `personalAgentViews(directory, userId)` → `TenantAgentDirectory.list(userId)`, filtered by `pzone_access` and injecting the `PLATFORM_CHAT_OWNER_ID` pseudo-owner "VoxLoom". | `src/accounts/personal-tools/agents.ts`, `src/chat/directory.ts:84-118`, `console-server.ts:766` |
| Tenant registries are read cross-account with `tenantRegistryFile(paths, userId)` + `Registry.openReadOnly`; Agents have no account column. | `src/accounts/personal-tools/agent-run.ts:37-44`, `src/chat/directory.ts` |
| Knowledge provisions carry `groupIds`; providers share to all tenants; channels are materialized per tenant by the applier. | `src/config/provisions.ts:77,172`, `src/accounts/provision-applier.ts:192-235` |
| Operator shell, nav entries, breadcrumb, `参与者/operator` branching, feature registry and `operatorOnly` flags. | `src/admin/console/client/app.ts:36-60, 495-590` |
| Route table and audience parsing; `#platform/*` roots; old-route mapping tests. | `src/admin/console/client/core/routes.ts`, `tests/console-client/route-migration.test.ts`, `app.test.ts` |
| Operator-only pages today: `features/accounts`, `features/groups`, `features/provisions`. Personal pages refuse operators with explicit messages. | `features/personal-tasks/index.ts:39`, `features/personal-account/index.ts:66` |
| Attention badge pattern (participant): `GET /personal-tasks/summary` → `attention` count. | `app.ts:591-600` |
| Console-client tests run the real bundle against a small DOM stub. | `tests/console-client/support/*.ts` |

## Global constraints

1. **Operator owns nothing.** No slice gives the operator an Agent desk, tasks, resources or personal pages. Nothing here changes how accounts own, configure or run Agents.
2. **Grants reference, never copy.** A grant is `(group_id, owner_account_id, agent_id)`; members run the owner's current revision. Catalog rows are sanitized summaries (owner display name, id, name, profile, enabled, revision, pzone setting) and never carry instructions, model, knowledge, skills or paths.
3. **Two switches stay independent.** Grants decide the console and personal-task visibility; `pzone_access` decides the PZone chat surface. The PZone directory keeps its own list; the two code paths are never re-merged.
4. **Cross-tenant reads are read-only.** The parent opens tenant registries with `Registry.openReadOnly`; it never writes a tenant registry.
5. **Unknown stays unknown.** Health counts that cannot be computed from durable facts are shown as unknown, never zero.
6. **Deterministic route mapping.** Every old operator route lands on the mapped destination or a recoverable not-found; participant routes are untouched.
7. **Tests first; stage only the slice's files; preserve unrelated dirty docs.** Full-suite and environment caveats as in the self-management plan.

## P1 — Group → Agent grants and the participant list

Store (`src/accounts/store.ts`): table `account_group_agents(group_id REFERENCES account_groups ON DELETE CASCADE, owner_account_id, agent_id, granted_at, PRIMARY KEY(group_id, owner_account_id, agent_id))`, index on `(owner_account_id, agent_id)`. Methods: `setGroupAgents(groupId, refs[])` (replace, ≤ 64), `listGroupAgents(groupId)`, `agentsGrantedTo(userId)` (distinct refs across the user's groups), `groupsGrantedAgent(ref)`, `removeAgentGrants(ref)`. Schema bump follows the store's existing migration style.

API (`src/accounts/admin-api.ts`, operator-only): `GET /groups/:id` includes `agents[]`; `PUT /groups/:id/agents { agents: [{ ownerAccountId, agentId }] }` validating each ref against the catalog (enabled owner, existing local Agent); `GET /api/admin/v1/agent-catalog` returning sanitized rows for every enabled account (new `src/accounts/agent-catalog.ts` reading tenant registries read-only; excludes `PLATFORM_CHAT_OWNER_ID`). `GET /users/:id` gains `effectiveAgents[]` derived from memberships.

Participant list: `personalAgentViews` becomes grants ∪ own Agents (enabled, owner enabled, local), sanitized; `access` field retained for the Home card but no longer a filter. The pseudo-owner disappears from this list. Owner read-only view: parent-only `GET /api/auth/v1/agents/:id/grants` returning group names for an Agent the caller owns.

Tests: `tests/account-groups-agents.test.ts` (store), `tests/accounts-admin-api.test.ts` additions (grants, catalog sanitization, 403 for non-operators), `tests/personal-http.test.ts` (list = grants ∪ own; a public-PZone Agent without a grant is absent; a granted Agent with PZone off is present), `tests/chat-directory*.test.ts` unchanged.

## P2 — Operator shell

Routes (`routes.ts`): operator roots `access` (views `accounts`, `groups`, `agents` = grant catalog), `supply` (today's provisions), `rooms`, `health` (views `exceptions` default, `runs`, `diagnostics`, `schedules`, `announcements`). Mapping table from spec §4.6 implemented in `parseRoute` for the operator audience; participant parsing untouched.

Shell (`app.ts`): operator sidebar = 用户与授权 / 供给 / 群接入 (badge) / 运行与健康; breadcrumb root 平台管理; top bar identity 平台操作者, 切换到个人账号 (signs out, opens the personal login mode), 退出登录. Remove Agents, 任务, 资源, 个人资源, 我的账号 from the operator shell; keep the feature registry entries for participants. 用户与授权 page: accounts and invitations (existing), groups (existing) plus the grant matrix per group (Agent picker from the catalog, knowledge provisions moved from the provision form to the group), and the per-account effective view. 供给: provisions page minus `groupIds` on the knowledge form.

Tests: `tests/console-client/route-migration.test.ts` (every old operator route), `app.test.ts` (shell entries, breadcrumb, mode switch), `groups.test.ts` (matrix), `provisions.test.ts`, `accounts.test.ts`; participant shell tests unchanged.

## P3 — 运行与健康

P3a exceptions: parent route `GET /api/admin/v1/platform/health` (operator-only) aggregating, read-only per enabled tenant: connections needing attention, delivery failures, stopped routines, personal tasks waiting on an authorization that has expired, plus `rooms.pending` for the badge. Each item carries the account display name and a deep link into P3b. Unknowns are reported as `unknown`, never 0. Page `features/health/index.ts` lists exceptions first.

P3b account-scoped read views: an account selector on the health pages; runs, telemetry, routines, announcements reuse the existing feature pages against `GET /api/admin/v1/platform/accounts/:id/<existing path>` served by the parent from that tenant's registry read-only, with write actions hidden (routines pause/resume/run-now and announcement confirmation stay with the tenant; the operator announcement rules from console v2 §4 remain where they are). This avoids multi-registry aggregation in the list views.

Tests: `tests/platform-health.test.ts` (aggregation, unknowns, per-account isolation, operator-only), console-client `health.test.ts`.

## P4 — 群接入, read-only over today's tenant-copied channels

Parent route `GET /api/admin/v1/platform/rooms` (operator-only): for every enabled tenant, installations on provisioned connections (state, Agent, owner) and discovered conversations not yet bound; `pending` feeds the sidebar badge. Page `features/rooms/index.ts` with pending first. No write actions in this slice; the page says that assignment happens on the owning account until P5 lands.

Tests: `tests/platform-rooms.test.ts`, console-client `rooms.test.ts`.

## P5 — Platform-run channels and operator assignment (after owner review)

Boundary change per spec §6. Not started until the owner has read this section. Everything above (P1-P4) stays valid without it.

### Why it is a boundary change

Today a platform DingTalk channel is copied into every consuming tenant registry by `provision-applier.ts`, each tenant worker runs its own stream for the same app, and rooms discovered there are bound by that tenant to that tenant's Agents. Decision 2 removes the tenant the operator had, so a platform channel can no longer be served through a tenant copy that the operator binds. The channel must run once in the trusted platform parent, its rooms must be platform records, and a room's run must execute under the assigned Agent's owner tenant.

### Facts

| Fact | Where |
|---|---|
| Per-tenant materialization of provisioned channels, with client-ID clash checks and a `retired` state. | `src/accounts/provision-applier.ts:192-235`, `src/config/provisions.ts:146` |
| Inbound dispatch for a tenant: `Dispatcher` resolves the installation for `(provider, connectionId, conversationId)`, admits the sender, builds `hostGrant` for human-triggered events, and routes private-task installations into the channel ledger. | `src/dispatch/dispatcher.ts:656, 1189-1289` |
| A personal task already executes an Agent owned by another account: the parent loads the owner's definition read-only and runs under the owner's scope in the executor. | `src/accounts/personal-tools/agent-run.ts:37`, `service.ts` `#runViaExecutor` |
| Group memory for an installation lives in that installation's WorkspaceStore and is the authority (group-memory plan, constraint 1). | `docs/superpowers/plans/2026-09-27-installation-experience-group-memory-1.md` |
| The platform-private control store holds platform records outside every tenant root (schema v9 after the schedules). | `src/accounts/personal-tools/control-store.ts` |

### P5.1 — Platform records

Control store v10: `platform_rooms(room_id PK, channel_key, provider, connection_id, conversation_id, conversation_kind, display_name, first_seen_at, last_seen_at, UNIQUE(channel_key, conversation_id))` and `platform_room_assignments(room_id PK REFERENCES platform_rooms, owner_account_id, agent_id, revision_policy, pinned_agent_revision NULL, reply_mode, task_mode, web_access_enabled, state CHECK IN ('active','paused','unbound_retained'), pause_reason NULL, assigned_by, assigned_at, revision, updated_at)`. Store methods mirror the tenant `installations` API (list, get, assign, reassign, setState, unbind) plus `pendingRooms()`. Operator-only routes under `/api/admin/v1/platform/rooms/:id/(assign|reassign|pause|resume|unbind)` with revision CAS; `assign` validates the Agent through the P1 catalog (enabled owner, enabled local Agent with the packs the room needs).

### P5.2 — Platform channel runtime

The parent runs one `DingTalkChannel` per non-retired platform channel provision, owned by the platform process, using the provision's credentials from the platform credential store. Discovery writes `platform_rooms`. The applier stops materializing platform channels into tenants (new provisions only; existing copies are handled by the migration in P5.5). A tenant-owned DingTalk application keeps working exactly as today.

### P5.3 — Admission and execution for a platform room

A message in an assigned, active room is admitted by the parent with the existing trusted-inbound rules (`humanTriggeredEvent`, sender identity from the channel, no identity from text). The run is built like a personal task of kind `platform_room`: the owner's current definition loaded read-only (or the pinned revision when the policy pins), the owner's knowledge scope and skills, `telemetry.source = "conversation"` with the platform room id, and execution in the owner tenant's executor path, never in the parent. Replies return to the room through the platform channel. `hostGrant` for human-triggered turns carries the platform room as its installation reference so `host_skills`, routine and robot-push grants keep their current eligibility rules; nothing widens them.

Group memory: the room's WorkspaceStore is keyed by `platform:<room_id>` under the platform root, not under any owner tenant, so a reassignment keeps the group's memory with the group and never moves one owner's data into another owner's root. The memory lifecycle operator entries from the group-memory plan attach to the room under 群接入.

Private-task mode (`task_mode = private_task`) in a platform room routes a member's mention into a caller-private personal task through the existing channel ledger path, with the platform room as the source; the P1 grants do not apply to rooms (a room is served by assignment alone), and a caller-private task keeps its own admission rules.

### P5.4 — Owner visibility and consent

The owner's Agent workspace destinations tab lists platform rooms assigned to the Agent, read-only (channel, room name, state), through a parent-only `GET /api/auth/v1/agents/:id/platform-rooms`. The owner may stop serving a room (`POST .../platform-rooms/:roomId/stop`), which sets the assignment to `paused` with `pause_reason = owner_stopped` and returns the room to the operator's pending list; the owner cannot reassign or unbind. Disabling the Agent pauses all its assignments with `pause_reason = agent_disabled`.

### P5.5 — Migration of tenant-copied channels

One-shot, operator-run `voxloom platform migrate-channels --dry-run|--apply`: for each tenant whose provisions state names a provisioned connection, read its installations on that connection, create the `platform_rooms` and `platform_room_assignments` rows with the same Agent, policy and modes, copy the installation's WorkspaceStore (group memory) to `platform:<room_id>` with a digest check, then mark the tenant copy `retired` in the provisions state so the applier disables it on the next reconcile. The tenant copy is deleted only by a later explicit `--purge`, so the step is reversible until then. `doctor` gains a check that every assignment has a readable room workspace and that no tenant still runs a non-retired copy of a platform channel.

### Tests

`tests/platform-rooms-store.test.ts`, `tests/platform-channel-runtime.test.ts` (one stream per provision; a tenant-owned app untouched), `tests/platform-room-dispatch.test.ts` (admission, owner-tenant execution with a fixture executor, reply path, memory workspace location, reassignment keeps memory), `tests/platform-room-owner.test.ts` (owner view, stop control, disabled Agent pauses), `tests/platform-migrate-channels.test.ts` (dry-run plan, apply, idempotent re-run, retired copy disabled, doctor check), and the existing group-memory and dispatcher suites unchanged.

### Risks the owner should weigh before approving

- The DingTalk stream for a platform app moves from N tenant workers to the parent process; a parent restart interrupts every platform room at once.
- Running the owner's Agent for a room the owner did not bind means the owner's model credentials and knowledge scope are used on the operator's decision; the owner's stop control (P5.4) is the only consent mechanism.
- The migration copies group memory databases across roots; it must be rehearsed on a backup first.

## Definition of done (P1-P4)

An operator signs in and sees only 用户与授权, 供给, 群接入 and 运行与健康. A participant's Home lists exactly the Agents their groups were granted plus their own, regardless of PZone settings, and PZone listing is unchanged. The operator can see which rooms are pending and which exceptions need attention, and can read any account's runs and diagnostics without being able to act as that account. Every old operator link resolves deterministically.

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

Boundary change per spec §6. Outline, to be expanded into its own reviewed plan before implementation:
- Platform channel runs once in the parent (DingTalk stream owned by the platform process, not materialized into tenants).
- Control-store tables `platform_rooms` (discovered) and `platform_room_assignments` (ownerAccountId, agentId, revision policy, reply/task mode, state, assigned_by/at).
- Dispatcher admission for platform rooms: trusted inbound identity, run executes under the owner tenant loading the owner's definition read-only (the personal-task precedent), memory workspace keyed by the assignment.
- Owner visibility and stop control (spec §6.4); operator actions assign/reassign/pause/resume/unbind under 群接入.
- Migration of tenant-copied provisioned connections into assignments, with the applier's `retired` state and a doctor check.

## Definition of done (P1-P4)

An operator signs in and sees only 用户与授权, 供给, 群接入 and 运行与健康. A participant's Home lists exactly the Agents their groups were granted plus their own, regardless of PZone settings, and PZone listing is unchanged. The operator can see which rooms are pending and which exceptions need attention, and can read any account's runs and diagnostics without being able to act as that account. Every old operator link resolves deterministically.

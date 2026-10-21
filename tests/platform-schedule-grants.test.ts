import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/storage/registry.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { AgentCatalog } from "../src/accounts/agent-catalog.ts";
import { handleAccountAdminRequest } from "../src/accounts/admin-api.ts";
import { PersonalAgentResolver } from "../src/accounts/personal-tools/agents.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { PersonalScheduleHost } from "../src/accounts/personal-tools/schedule-host.ts";
import { PLATFORM_CHAT_OWNER_ID } from "../src/chat/model.ts";
import { loadTenantAgentDefinition } from "../src/accounts/personal-tools/agent-run.ts";
import { personalWorkspaceScope } from "../src/accounts/personal-tools/workspace-scope.ts";
const cleanup: Array<() => void> = [];
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f(); });

test("an operator's explicit platform grant repairs two existing daily schedules without changing ownership, baselines or past skips; revocation stops the next occurrence", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "platform-schedule-grants-"))); cleanup.push(() => removeBuiltinFixture(root));
  const paths = resolvePaths(root), registry = Registry.open(paths.registryDb); cleanup.push(() => registry.close());
  const accounts = registry.accounts(), user = (await accounts.register({ username: "schedule-owner", password: "Synthetic-password-123" })).user;
  const other = (await accounts.register({ username: "ungranted-user", password: "Synthetic-password-123" })).user;
  const agent = registry.createAgent({ displayName: "Synthetic platform Agent", instructions: "Synthetic", modelId: "fixture:model" });
  const ref = { ownerAccountId: PLATFORM_CHAT_OWNER_ID, agentId: agent.agentId }, catalog = new AgentCatalog(paths, accounts), resolver = new PersonalAgentResolver(catalog, accounts);
  const service = new PersonalToolsService({ platformRoot: root, isUserEnabled: id => accounts.getUser(id)?.enabled === true,
    resolveAgent: (id, selected) => { const current = resolver.get(id, selected); return current?.revision === selected.revision ? { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] } : null; } }); cleanup.push(() => service.close());
  const start = Date.parse("2026-01-08T00:00:00Z"), schedules = service.schedules();
  const plans = ["08:00", "09:30"].map(time => schedules.create({ userId: user.userId, ...ref, message: "Synthetic existing task", createdFromRequestId: "retained-creator",
    destination: { kind: "task_page" }, schedule: { kind: "daily", time, timezone: "Asia/Shanghai" }, now: start }));
  const db = new Database(join(root, "control/personal-tools.sqlite")); cleanup.push(() => db.close());
  const host = new PersonalScheduleHost({ store: schedules, isUserEnabled: id => accounts.getUser(id)?.enabled === true, agents: id => resolver.list(id),
    loadAgent: r => loadTenantAgentDefinition(paths, { ...r, revision: 0 }), resolveModel: () => {},
    admit: async (id, input) => ({ requestId: (await service.admitScheduledTask(id, input)).request.requestId }) }); cleanup.push(() => { void host.stop(); });
  const at = Math.max(...plans.map(p => p.nextRunAt!));
  expect(await host.tick(at)).toEqual({ fired: 0, skipped: 2 });
  const rows = db.query("SELECT * FROM personal_schedules ORDER BY schedule_id").all();
  const skipped = db.query("SELECT * FROM personal_schedule_runs ORDER BY schedule_id,scheduled_for").all();
  const scope = (p: typeof plans[number]) => personalWorkspaceScope({ accountId: user.userId, agent: { ...ref, revision: agent.revision },
    source: { provider: "routine", connectionScope: `routine:${p.scheduleId}`, conversationId: user.userId, messageId: "any-occurrence" }, scheduleId: p.scheduleId });
  const scopes = plans.map(scope);
  const group = accounts.createGroup({ name: "Explicit schedule access" }); accounts.setGroupMembers(group.groupId, [user.userId]);
  const response = await handleAccountAdminRequest(new Request(`http://local/api/admin/v1/groups/${group.groupId}/agents`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ agents: [ref] }),
  }), registry, { catalog });
  expect(response?.status).toBe(200);
  expect(resolver.get(user.userId, ref)).toMatchObject(ref); expect(resolver.get(other.userId, ref)).toBeNull();
  expect(db.query("SELECT * FROM personal_schedules ORDER BY schedule_id").all()).toEqual(rows);
  expect(plans.map(scope)).toEqual(scopes);
  const next = Math.max(...schedules.list(user.userId).map(p => p.nextRunAt!));
  expect(await host.tick(next)).toEqual({ fired: 2, skipped: 0 });
  expect(await host.tick(next)).toEqual({ fired: 0, skipped: 0 });
  const tasks = await service.tasks(user.userId, 10); expect(tasks).toHaveLength(2);
  for (const task of tasks) { expect(task.request.userId).toBe(user.userId); expect(task.request.agent).toMatchObject(ref); }
  expect(db.query("SELECT * FROM personal_schedule_runs WHERE outcome='skipped' ORDER BY schedule_id,scheduled_for").all()).toEqual(skipped);
  accounts.setGroupAgents(group.groupId, []);
  const afterRevoke = Math.max(...schedules.list(user.userId).map(p => p.nextRunAt!));
  expect(await host.tick(afterRevoke)).toEqual({ fired: 0, skipped: 2 });
  expect(await service.tasks(user.userId, 10)).toHaveLength(2);
});

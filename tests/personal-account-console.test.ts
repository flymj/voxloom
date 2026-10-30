import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import type { PersonalAccountView, PersonalTaskPolicy } from "../src/accounts/personal-tools/model.ts";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture(withPolicy = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-account-console-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root, {}); const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const accounts = registry.accounts();
  const a = await accounts.register({ username: "alice", password: "Account-password-123" });
  const b = await accounts.register({ username: "bobby", password: "Account-password-123" });
  const tenantRoot = join(root, "users", a.user.userId); mkdirSync(tenantRoot, { recursive: true, mode: 0o700 });
  const tenant = Registry.open(join(tenantRoot, "registry.sqlite")); cleanups.push(() => tenant.close());
  const agent = tenant.createAgent({ displayName: "Private assistant", modelId: "local:model", pzoneAccess: "off" });
  let policy: PersonalTaskPolicy | null = { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] };
  let policyHook: (() => void) | null = null;
  const host = await startAdminConsole({ paths, port: 0, token: "parent-operator-token", accountWorkers: {
    ensure: async () => { throw new Error("Personal routes must never reach account workers"); }, reconcile: async () => {}, close: async () => {},
  }, ...(withPolicy ? { personalTaskPolicy: () => { policyHook?.(); return policy; } } : {}) });
  cleanups.push(() => host.stop());
  const input = { agent: { ownerAccountId: a.user.userId, agentId: agent.agentId, revision: agent.revision }, input: "Owner private task", idempotencyKey: randomUUID() };
  const call = (session: typeof a | null, path: string, method = "GET", body?: unknown, extra: Record<string, string> = {}) => fetch(host.origin + "/api/auth/v1/" + path, {
    method, headers: { ...(session ? { cookie: `voxloom_session=${session.sessionToken}`, "x-voxloom-account-id": session.user.userId } : {}), origin: host.origin, "content-type": "application/json", ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { root, paths, host, registry, tenant, accounts, a, b, agent, input, call, policyHook: (value: () => void) => { policyHook = value; }, policy: (value: PersonalTaskPolicy | null) => { policy = value; } };
}

test("parent mounts cached personal reads before auth catch-all, with cookie-only authority", async () => {
  const f = await fixture();
  const accounts = await f.call(f.a, "personal-accounts"); expect(accounts.status).toBe(200);
  expect((await accounts.json() as PersonalAccountView[]).map(({ provider, state, capabilities }) => ({ provider, state, capabilities }))).toEqual([
    { provider: "a1", state: "not_connected", capabilities: [{ id: "a1", ready: false, reason: "not_connected" }, { id: "acode", ready: false, reason: "not_connected" }] },
    { provider: "dws", state: "not_connected", capabilities: [{ id: "dws", ready: false, reason: "not_connected" }] },
    { provider: "github", state: "not_connected", capabilities: [{ id: "github", ready: false, reason: "not_connected" }] },
  ]);
  expect(accounts.headers.get("cache-control")).toBe("no-store"); expect(accounts.headers.get("x-content-type-options")).toBe("nosniff");
  expect((await f.call(null, "personal-accounts")).status).toBe(401);
  for (const authorization of ["Bearer parent-operator-token", "Bearer chat-token", ""]) {
    expect((await f.call(f.a, "personal-accounts", "GET", undefined, { authorization })).status).toBe(401);
  }
  expect(await (await f.call(f.a, "personal-tasks")).json()).toEqual([]);
  expect((await f.call(f.a, "personal-tasks", "POST", f.input, { origin: "https://foreign.invalid" })).status).toBe(403);
  expect((await f.call(f.a, "personal-tasks", "POST", f.input, { "x-voxloom-account-id": f.b.user.userId })).status).toBe(409);
  const catalog = await (await f.call(f.a, "plugins")).json() as Array<{ id: string; installation: { revision: number } }>;
  const dws = catalog.find(item => item.id === "dws")!;
  expect((await f.call(f.a, "plugins/dws/installation", "PUT", { installed: true,
    expectedRevision: dws.installation.revision, idempotencyKey: randomUUID() })).status).toBe(200);
  expect((await f.call(f.a, "personal-accounts/dws/authorize", "POST", {})).status).toBe(503);
  f.accounts.logout(f.a.sessionToken); expect((await f.call(f.a, "personal-accounts")).status).toBe(401);
  f.registry.chatDatabase().query("UPDATE account_sessions SET expires_at=0 WHERE user_id=?").run(f.b.user.userId);
  expect((await f.call(f.b, "personal-accounts")).status).toBe(401);
});

test("real console wiring without an injected policy or resolver admits a personal task with the default policy (no executor: unavailable)", async () => {
  const f = await fixture(); // no personalTaskPolicy, no resolveAgent
  const created = await f.call(f.a, "personal-tasks", "POST", f.input);
  expect(created.status).toBe(201);
  const task = await created.json() as { status: string; request: { policy: { revision: number; actionIds: string[] } } };
  expect(task.status).toBe("unavailable"); // no executor configured: admitted, never run in this process
  expect(task.request.policy.actionIds.length).toBeGreaterThan(0);
  expect(task.request.policy.actionIds).toContain("dws.doc.search");
  // The Agent revision is still checked around the default policy.
  expect((await f.call(f.a, "personal-tasks", "POST", { ...f.input, idempotencyKey: randomUUID(), agent: { ...f.input.agent, revision: f.agent.revision + 1 } })).status).toBe(409);
});

test("parent uses current private Agent access, exact revision and explicit host policy for admissions", async () => {
  const f = await fixture(true);
  const created = await f.call(f.a, "personal-tasks", "POST", f.input); expect(created.status).toBe(201);
  const task = await created.json() as { request: { requestId: string }; status: string };
  // No executor is configured: the task is admitted but nothing runs, in this process or anywhere else.
  expect(task.status).toBe("unavailable");
  const replay = await (await f.call(f.a, "personal-tasks", "POST", f.input)).json() as { request: { requestId: string; revision: number } };
  expect(replay.request.requestId).toBe(task.request.requestId); // same admission: same task, no second run
  expect(await (await f.call(f.a, "personal-tasks")).json()).toHaveLength(1);
  const detail = await f.call(f.a, `personal-tasks/${task.request.requestId}`);
  expect(await detail.json()).toMatchObject({ request: { requestId: task.request.requestId, userId: f.a.user.userId }, input: f.input.input });
  for (const id of [task.request.requestId, randomUUID()]) {
    expect((await f.call(f.b, `personal-tasks/${id}`)).status).toBe(404);
    expect((await f.call(f.b, `personal-tasks/${id}/cancel`, "POST", {})).status).toBe(404);
  }
  expect((await f.call(f.b, "personal-tasks", "POST", { ...f.input, idempotencyKey: randomUUID() })).status).toBe(404);
  expect((await f.call(f.a, "personal-tasks", "POST", { ...f.input, agent: { ...f.input.agent, revision: f.agent.revision + 1 } })).status).toBe(409);
  expect((await f.call(f.a, "personal-tasks", "POST", { ...f.input, input: "Changed" })).status).toBe(409);
  f.policy(null); expect((await f.call(f.a, "personal-tasks", "POST", { ...f.input, idempotencyKey: randomUUID() })).status).toBe(503);
  f.policy({ revision: 1, catalogRevision: 99, actionIds: ["dws.doc.search"] });
  expect((await f.call(f.a, "personal-tasks", "POST", { ...f.input, idempotencyKey: randomUUID() })).status).toBe(400);
  f.tenant.setAgentEnabled(f.agent.agentId, false, f.agent.revision);
  expect((await f.call(f.a, "personal-tasks", "POST", f.input)).status).toBe(404);
  expect((await f.call(f.a, `personal-tasks/${task.request.requestId}/cancel`, "POST", {})).status).toBe(204);
  expect(await (await f.call(f.a, `personal-tasks/${task.request.requestId}`)).json()).toMatchObject({ request: { revokedAt: expect.any(Number) } });
  expect((await (await f.call(f.a, `personal-tasks/${task.request.requestId}`)).json() as { status: string }).status).toBe("cancelled");
  expect(existsSync(join(f.root, "control/personal-tools.sqlite"))).toBe(true);
  expect(existsSync(join(f.root, "users", f.a.user.userId, "control/personal-tools.sqlite"))).toBe(false);
  f.accounts.setUserEnabled(f.a.user.userId, false); expect((await f.call(f.a, "personal-accounts")).status).toBe(401);
  await f.host.stop();
  const db = new Database(join(f.root, "control/personal-tools.sqlite"));
  expect(db.query("SELECT count(*) AS n FROM personal_requests").get()).toEqual({ n: 1 });
  expect(db.query("SELECT count(*) AS n FROM personal_runtime_slots").get()).toEqual({ n: 0 }); // nothing ran, so no slot was reserved db.close();
});

test("accountWorker leaf never mounts personal controller or creates private control database", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-leaf-"))); cleanups.push(() => removeAccountTestRoot(root));
  const host = await startAdminConsole({ paths: resolvePaths(root, {}), port: 0, accountWorker: true, token: "leaf-private-token", personalTaskPolicy: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }) });
  cleanups.push(() => host.stop());
  const response = await fetch(host.origin + "/api/auth/v1/personal-accounts", { headers: { authorization: "Bearer leaf-private-token" } });
  expect(response.status).toBe(404); expect(existsSync(join(root, "control/personal-tools.sqlite"))).toBe(false);
});

test("a granted Agent admits separate callers and revoking the grant rejects replay", async () => {
  const f = await fixture(true);
  const group = f.accounts.createGroup({ name: "Team" });
  f.accounts.setGroupMembers(group.groupId, [f.b.user.userId]);
  f.accounts.setGroupAgents(group.groupId, [{ ownerAccountId: f.a.user.userId, agentId: f.agent.agentId }]);
  const input = f.input;
  const aResponse = await f.call(f.a, "personal-tasks", "POST", input);
  const bResponse = await f.call(f.b, "personal-tasks", "POST", input);
  expect(aResponse.status).toBe(201); expect(bResponse.status).toBe(201);
  const aTask = await aResponse.json() as { request: { requestId: string; userId: string } };
  const bTask = await bResponse.json() as { request: { requestId: string; userId: string } };
  expect(aTask.request.userId).toBe(f.a.user.userId); expect(bTask.request.userId).toBe(f.b.user.userId);
  expect(aTask.request.requestId).not.toBe(bTask.request.requestId);
  const ids = async (who: typeof f.a) => (await (await f.call(who, "personal-tasks")).json() as Array<{ request: { requestId: string; userId: string } }>).map(t => [t.request.requestId, t.request.userId]);
  expect(await ids(f.a)).toEqual([[aTask.request.requestId, f.a.user.userId]]);
  expect(await ids(f.b)).toEqual([[bTask.request.requestId, f.b.user.userId]]);
  f.accounts.setGroupAgents(group.groupId, []);
  f.tenant.updateAgent(f.agent.agentId, f.agent.revision, { displayName: "Renamed" });
  expect((await f.call(f.b, "personal-tasks", "POST", input)).status).toBe(404);
  expect((await f.call(f.a, "personal-tasks", "POST", input)).status).toBe(409);
});

test("host callback cannot admit an Agent whose revision changed during policy resolution", async () => {
  const f = await fixture(true);
  f.policyHook(() => { f.tenant.updateAgent(f.agent.agentId, f.agent.revision, { displayName: "Changed" }); });
  expect((await f.call(f.a, "personal-tasks", "POST", f.input)).status).toBe(409);
  expect(await (await f.call(f.a, "personal-tasks")).json()).toEqual([]);
});

test("unsupported private schema startup closes listener and permits subsequent valid restart", async () => {
  const f = await fixture(); const port = Number(new URL(f.host.origin).port); await f.host.stop();
  const path = join(f.root, "control/personal-tools.sqlite");
  let db = new Database(path); db.exec("PRAGMA user_version=3"); db.close();
  const options = { paths: f.paths, port, token: "parent-operator-token", accountWorkers: { ensure: async () => { throw new Error("unused"); }, reconcile: async () => {}, close: async () => {} } };
  await expect(startAdminConsole(options)).rejects.toMatchObject({ code: "UNAVAILABLE" });
  db = new Database(path); expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 3 }); db.exec("DROP TRIGGER personal_capture_eligibility_immutable; DROP TRIGGER personal_consumer_claim_insert; DROP TRIGGER personal_consumer_claim_bind; DROP TRIGGER personal_consumer_intent_immutable; DROP TRIGGER personal_consumer_intent_insert; DROP INDEX personal_claim_consumer; DROP INDEX personal_intent_consumer; ALTER TABLE personal_requests DROP COLUMN plugin_capture_eligible; ALTER TABLE personal_provider_claims DROP COLUMN consumer_request_id; ALTER TABLE personal_provider_claims DROP COLUMN consumer_runtime_ticket; ALTER TABLE personal_process_intents DROP COLUMN consumer_request_id; DROP TABLE personal_plugin_preparations; DROP TABLE personal_plugin_snapshots; DROP TABLE personal_plugin_claim_resources; DROP TABLE personal_plugin_binding_resources; DROP TABLE personal_plugin_commands; DROP TABLE personal_plugin_installations; DROP TABLE plugin_dependency_references; DROP TABLE plugin_dependency_selections; DROP TABLE plugin_dependency_bindings; DROP TABLE plugin_bootstrap; DROP TABLE plugin_lifecycle_history; DROP TABLE plugin_references; DROP TABLE plugin_active; DROP TABLE plugin_versions; DROP TABLE a2a_artifact_links; DROP TABLE a2a_inbound_tasks; DROP TABLE agent_artifact_grants; DROP TABLE agent_artifacts; DROP TABLE agent_waiters; DROP TABLE agent_messages; DROP TABLE agent_calls; DROP TABLE personal_schedule_runs; DROP TABLE personal_schedules; DROP TABLE personal_auth_sessions; ALTER TABLE personal_process_intents DROP COLUMN os_pgid; ALTER TABLE personal_process_intents DROP COLUMN os_start_fingerprint; ALTER TABLE personal_process_intents DROP COLUMN os_boot_id; ALTER TABLE personal_process_intents DROP COLUMN os_boot_time_ms; ALTER TABLE personal_requests DROP COLUMN team_context_json; DROP TABLE twin_drafts; DROP TABLE twin_owner_replies; DROP TABLE twin_result_facts; DROP TABLE twin_trigger_history; DROP TABLE twin_active_tasks; DROP TABLE twin_mcp_audit; DROP TABLE twin_triggers; DROP TABLE twin_context; DROP TABLE twin_events; DROP TABLE twin_candidates; DROP TABLE twin_groups; DROP TABLE twin_configs; DROP TABLE personal_twin_stream_subscriptions; DROP TABLE personal_twin_stream_owners; DROP TABLE personal_twin_stream_fences; DROP INDEX personal_twin_stream_occupation; DROP TRIGGER personal_claim_kind_immutable; DROP INDEX personal_provider_occupation; ALTER TABLE personal_provider_claims DROP COLUMN stream_slot; ALTER TABLE personal_provider_claims DROP COLUMN claim_kind; CREATE UNIQUE INDEX personal_provider_occupation ON personal_provider_claims(user_id,provider) WHERE released_at IS NULL; PRAGMA user_version=4"); db.close();
  const restarted = await startAdminConsole(options); cleanups.push(() => restarted.stop());
  const response = await fetch(restarted.origin + "/api/auth/v1/personal-accounts", { headers: { cookie: `voxloom_session=${f.a.sessionToken}` } });
  expect(response.status).toBe(200);
});

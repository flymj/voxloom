import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { handleAccountAdminRequest } from "../src/accounts/admin-api.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { PersonalTraceStore } from "../src/trace/trace-store.ts";

const fixtures: Array<{ root: string; registry: Registry; stop: () => Promise<void> }> = [];
afterEach(async () => {
  for (const item of fixtures.splice(0)) {
    await item.stop();
    item.registry.close();
    removeAccountTestRoot(item.root);
  }
});

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-account-admin-")));
  const paths = resolvePaths(root);
  const console = await startAdminConsole({ paths, port: 0, token: "operator-fixture-token" });
  const registry = Registry.open(paths.registryDb);
  fixtures.push({ root, registry, stop: () => console.stop() });
  const headers = { authorization: "Bearer operator-fixture-token", origin: console.origin, "content-type": "application/json" };
  const call = (path: string, body?: unknown) => fetch(`${console.origin}/api/admin/v1${path}`, {
    method: body === undefined ? "GET" : "POST", headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { registry, console, call, paths };
}

test("operators read a group task trace by task id with bounded pagination; personal and anonymous sessions cannot", async () => {
  const { registry, console, call, paths } = await fixture();
  const session = await registry.accounts().register({ username: "trace-owner", password: "Trace-owner-pass-123" });
  const owner = session.user.userId;
  const control = PersonalControlStore.open(paths.root, { isUserEnabled: () => true });
  let taskId: string;
  try {
    taskId = control.admitRequest(owner, {
      source: { provider: "dingtalk", connectionScope: "configured-app:org", conversationId: "holmes-group", messageId: "trace-message" },
      agent: { ownerAccountId: owner, agentId: "assistant", revision: 1 }, input: "这个流水为什么失败",
      policy: { revision: 0, catalogRevision: 1, actionIds: ["a1.ci.run.get"] }, idempotencyKey: "trace-admission",
    }, Date.now()).requestId;
  } finally { control.close(); }
  new PersonalTraceStore(paths.root).append(owner, taskId, [
    { at: 1, origin: "host", kind: "task.admitted", level: "info", title: "任务已接收" },
    { at: 2, origin: "runtime", kind: "model.stop", level: "warn", title: "模型返回", detail: { effective_model: "from-security-guard" } },
  ]);
  const path = "/platform/tasks/" + taskId + "/trace";
  const first = await call(path + "?after=0&limit=1");
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({ taskId, total: 2, hasMore: true, nextAfter: 1, steps: [{ seq: 1, title: "任务已接收" }] });
  const next = await (await call(path + "?after=1&limit=1")).json();
  expect(next).toMatchObject({ taskId, total: 2, hasMore: false, nextAfter: 2, steps: [{ seq: 2, detail: { effective_model: "from-security-guard" } }] });
  expect(JSON.stringify(next)).not.toContain(owner);
  expect((await call(path, {})).status).toBe(405);
  for (const query of ["after=-1", "after=1.2", "limit=501", "limit=0", "after=1e9", "userId=other"]) expect((await call(path + "?" + query)).status).toBe(400);
  expect((await call("/platform/tasks/00000000-0000-4000-8000-000000000001/trace")).status).toBe(404);
  expect((await call("/platform/tasks/not-a-uuid/trace")).status).toBe(404);
  expect((await fetch(console.origin + "/api/admin/v1" + path)).status).toBe(401);
  expect((await fetch(console.origin + "/api/admin/v1" + path, { headers: { cookie: "voxloom_session=" + session.sessionToken } })).status).toBe(403);
});

test("account sessions do not authorize administration, while admin reset and disable revoke them", async () => {
  const { registry, console, call } = await fixture();
  const accounts = registry.accounts();
  const session = await accounts.register({ username: "alice", password: "Alice-password-123" });
  const unauthorized = await fetch(`${console.origin}/api/admin/v1/users`, {
    headers: { cookie: `voxloom_session=${session.sessionToken}` },
  });
  expect(unauthorized.status).toBe(403);
  const users = await (await call("/users")).json() as Array<{ userId: string }>;
  expect(users.map((item) => item.userId)).toEqual([session.user.userId]);
  // R2: the listing says how each account was created; a password-less DingTalk account is listed and can get a password from the operator.
  const auto = accounts.registerFromDingTalk({ clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "s1", displayName: "小王" });
  if (auto.outcome !== "created") throw new Error("unreachable");
  const listed = await (await call("/users")).json() as Array<{ userId: string; origin: string }>;
  expect(Object.fromEntries(listed.map((item) => [item.userId, item.origin]))).toEqual({ [session.user.userId]: "console", [auto.user.userId]: "dingtalk" });
  expect((await call(`/users/${auto.user.userId}/reset-password`, { password: "Operator-set-789" })).status).toBe(200);
  expect(accounts.hasPassword(auto.user.userId)).toBe(true);
  expect((await call(`/users/${session.user.userId}/reset-password`, { password: "New-alice-password-456" })).status).toBe(200);
  expect(accounts.getSession(session.sessionToken)).toBeNull();
  const next = await accounts.login({ username: "alice", password: "New-alice-password-456" });
  expect((await call(`/users/${session.user.userId}/disable`, {})).status).toBe(200);
  expect(accounts.getSession(next.sessionToken)).toBeNull();
});

test("platform accounts do not expose the obsolete machine-catalog grant API", async () => {
  const { registry } = await fixture();
  const response = await handleAccountAdminRequest(new Request("http://localhost/api/admin/v1/users/example/knowledge-bases", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kbId: "machine-kb" }),
  }), registry);
  expect(response?.status).toBe(404);
});

test("operator grants and revokes DingTalk tasks without changing other users", async () => {
  const { registry, console, call } = await fixture();
  const accounts = registry.accounts();
  const first = await accounts.register({ username: "task-first", password: "password-long-123" });
  const second = await accounts.register({ username: "task-second", password: "password-long-123" });
  const path = `/users/${first.user.userId}/channel-task-permission`;
  const change = (enabled: boolean) => call(path, { enabled });
  expect((await change(true)).status).toBe(200);
  const users = await (await call("/users")).json() as Array<{ userId: string; channelTaskPermission: { enabled: boolean } }>;
  expect(users.find(user => user.userId === first.user.userId)?.channelTaskPermission).toEqual({ enabled: true });
  expect(users.find(user => user.userId === second.user.userId)?.channelTaskPermission).toEqual({ enabled: true });
  const denied = await fetch(`${console.origin}/api/admin/v1${path}`, { method: "POST", headers: { cookie: `voxloom_session=${first.sessionToken}`, origin: console.origin, "content-type": "application/json" }, body: JSON.stringify({ enabled: false }) });
  expect(denied.status).toBe(403);
  expect((await change(false)).status).toBe(200);
  expect((await change(false)).status).toBe(200);
  expect(accounts.channelTaskPermission(first.user.userId)).toBe(false);
  expect(accounts.channelTaskPermission(second.user.userId)).toBe(true);
  expect((await call("/users/missing/channel-task-permission", { enabled: true })).status).toBe(404);
  expect((await call(path, { enabled: "yes" })).status).toBe(400);
});

test("Agent deletion API checks state and revision, and removes only the current definition", async () => {
  const { registry, console } = await fixture();
  let agent = registry.createAgent({ displayName: "delete-me", modelId: "fixture:model" });
  const remove = (expectedRevision: number) => fetch(`${console.origin}/api/admin/v1/agents/${agent.agentId}`, {
    method: "DELETE", headers: { authorization: "Bearer operator-fixture-token", origin: console.origin, "content-type": "application/json" }, body: JSON.stringify({ expectedRevision }),
  });
  expect((await remove(agent.revision)).status).toBe(409);
  agent = registry.setAgentEnabled(agent.agentId, false, agent.revision);
  expect((await remove(1)).status).toBe(409);
  expect((await remove(agent.revision)).status).toBe(200);
  expect(registry.getAgent(agent.agentId)).toBeNull();
  expect(registry.getAgentRevision(agent.agentId, 1)).not.toBeNull();
});

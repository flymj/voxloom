import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CapabilityShares } from "../src/accounts/capability-shares.ts";
import type { AccountUser } from "../src/accounts/store.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";

const roots: string[] = [];
const registries: Registry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) registry.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const ORIGIN = "http://127.0.0.1:47821";
const X = "11111111-1111-4111-8111-111111111111";
const Y = "22222222-2222-4222-8222-222222222222";
const user = (id: string): AccountUser => ({ userId: id, username: id.slice(0, 4), displayName: id.slice(0, 4), enabled: true });

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-cap-shares-")));
  roots.push(root);
  const registry = Registry.open(resolvePaths(root).registryDb);
  registries.push(registry);
  const agent = registry.createAgent({ displayName: "Helper", instructions: "x", modelId: "fixture:model", capabilityPacks: ["assistant"] });
  registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  const install = (conversationId: string, name: string) => {
    registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId, conversationKind: "group", displayName: name, seenAt: 1 });
    return registry.bindGroup("c1", conversationId, agent.agentId, null);
  };
  const shares = new CapabilityShares({ registry, origin: ORIGIN, auth: { user: (request) => { const id = request.headers.get("x-test-user"); return id === null ? null : user(id); } } });
  const call = (method: string, path: string, as: string | null, headers: Record<string, string> = {}) =>
    shares.handle(new Request(`${ORIGIN}${path}`, { method, headers: { ...(as === null ? {} : { "x-test-user": as }), origin: ORIGIN, ...headers } }));
  return { registry, agent, install, shares, call };
}

test("list shows only installations whose source is the caller and whose mode is not none", async () => {
  const f = setup();
  const a = f.install("g-a", "Group A");
  const b = f.install("g-b", "Group B");
  const c = f.install("g-c", "Group C");
  f.install("g-d", "Group D");
  const accountMode = f.registry.setInstallationGroupSharing(a.installationId, { mode: "account", sourceAccountId: X, pluginIds: ["a1"] }, a.revision, "operator");
  const mcpMode = f.registry.setInstallationGroupSharing(b.installationId, { mode: "mcp", sourceAccountId: X, pluginIds: [] }, b.revision, "operator");
  f.registry.setInstallationSharedMcp(b.installationId, [{ serverId: "crm", tools: [{ name: "lookup", access: "read" }, { name: "submit", access: "write" }], fingerprint: "f", confirmedAt: 1 }], mcpMode.revision);
  f.registry.setInstallationGroupSharing(c.installationId, { mode: "account", sourceAccountId: Y, pluginIds: ["dws"] }, c.revision, "operator");
  f.registry.recordSharedMcpWrite(b.installationId, { outcome: "approved", serverId: "crm", tool: "submit", senderId: "s1" } as never);

  const response = await f.call("GET", "/api/auth/v1/capability-shares", X);
  expect(response!.status).toBe(200);
  const { shares } = await response!.json() as { shares: any[] };
  expect(shares.map((s) => s.installationId).sort()).toEqual([a.installationId, b.installationId].sort());
  const byId = new Map(shares.map((s) => [s.installationId, s]));
  expect(byId.get(a.installationId)).toMatchObject({ conversationName: "Group A", agentName: "Helper", mode: "account", pluginIds: ["a1"], sharedMcp: [], recentUse: [], lastChange: { by: "operator" } });
  expect(byId.get(b.installationId)).toMatchObject({ mode: "mcp", pluginIds: [], sharedMcp: [{ serverId: "crm", tools: [{ name: "lookup", access: "read" }, { name: "submit", access: "write" }] }] });
  expect(byId.get(b.installationId).recentUse[0]).toMatchObject({ serverId: "crm", tool: "submit", outcome: "approved" });
  expect(accountMode.groupShareMode).toBe("account");
  const other = await (await f.call("GET", "/api/auth/v1/capability-shares", Y))!.json() as { shares: any[] };
  expect(other.shares.map((s) => s.installationId)).toEqual([c.installationId]);
});

test("withdraw sets mode none by source_withdrawn, audits it, and the list empties", async () => {
  const f = setup();
  const a = f.install("g-a", "Group A");
  const shared = f.registry.setInstallationGroupSharing(a.installationId, { mode: "account", sourceAccountId: X, pluginIds: ["a1"] }, a.revision, "operator");
  const response = await f.call("POST", `/api/auth/v1/capability-shares/${a.installationId}/withdraw`, X);
  expect(response!.status).toBe(204);
  const after = f.registry.getInstallation(a.installationId)!;
  expect(after).toMatchObject({ groupShareMode: "none", shareSourceAccountId: null, sharedPluginIds: [], sharedMcp: [] });
  expect(after.revision).toBe(shared.revision + 1);
  expect(f.registry.latestGroupSharingChange(a.installationId)).toMatchObject({ by: "source_withdrawn", mode: "none" });
  const list = await (await f.call("GET", "/api/auth/v1/capability-shares", X))!.json() as { shares: unknown[] };
  expect(list.shares).toEqual([]);
  // A second withdraw finds nothing of the caller's.
  expect((await f.call("POST", `/api/auth/v1/capability-shares/${a.installationId}/withdraw`, X))!.status).toBe(404);
});

test("withdraw is 404 for another account's installation, an unshared one, and an unknown id; nothing changes", async () => {
  const f = setup();
  const a = f.install("g-a", "Group A");
  const b = f.install("g-b", "Group B");
  const shared = f.registry.setInstallationGroupSharing(a.installationId, { mode: "mcp", sourceAccountId: X, pluginIds: [] }, a.revision, "operator");
  expect((await f.call("POST", `/api/auth/v1/capability-shares/${a.installationId}/withdraw`, Y))!.status).toBe(404);
  expect((await f.call("POST", `/api/auth/v1/capability-shares/${b.installationId}/withdraw`, X))!.status).toBe(404);
  expect((await f.call("POST", "/api/auth/v1/capability-shares/nope/withdraw", X))!.status).toBe(404);
  expect(f.registry.getInstallation(a.installationId)).toMatchObject({ groupShareMode: "mcp", revision: shared.revision });
});

test("authentication, account marker and origin are enforced", async () => {
  const f = setup();
  const a = f.install("g-a", "Group A");
  f.registry.setInstallationGroupSharing(a.installationId, { mode: "mcp", sourceAccountId: X, pluginIds: [] }, a.revision, "operator");
  expect((await f.call("GET", "/api/auth/v1/capability-shares", null))!.status).toBe(401);
  expect((await f.call("GET", "/api/auth/v1/capability-shares", X, { authorization: "Bearer vlu_x" }))!.status).toBe(401);
  expect((await f.call("GET", "/api/auth/v1/capability-shares", X, { "x-voxloom-account-id": Y }))!.status).toBe(409);
  expect((await f.call("POST", `/api/auth/v1/capability-shares/${a.installationId}/withdraw`, X, { origin: "http://evil.test" }))!.status).toBe(403);
  expect(f.registry.getInstallation(a.installationId)!.groupShareMode).toBe("mcp");
  expect(await f.shares.handle(new Request(`${ORIGIN}/api/auth/v1/me`))).toBeNull();
});

test("account mode shows the source account's latest delegated tasks for that installation only", async () => {
  const f = setup();
  const a = f.install("g-a", "Group A");
  const b = f.install("g-b", "Group B");
  f.registry.setInstallationGroupSharing(a.installationId, { mode: "account", sourceAccountId: X, pluginIds: ["a1"] }, a.revision, "operator");
  f.registry.setInstallationGroupSharing(b.installationId, { mode: "account", sourceAccountId: X, pluginIds: ["a1"] }, b.revision, "operator");
  const asked: Array<[string, string, number]> = [];
  const shares = new CapabilityShares({
    registry: f.registry, origin: ORIGIN, auth: { user: () => user(X) },
    delegatedTasks: (accountId, installationId, limit) => {
      asked.push([accountId, installationId, limit]);
      if (installationId === b.installationId) throw new Error("store unavailable");
      return [{ taskId: "t-1", requesterName: "Ada", subjectSuffix: "9f3a", status: "completed", createdAt: 42 }];
    },
  });
  const byId = new Map(shares.list(X).map((s) => [s.installationId, s]));
  expect(asked.map(([account, , limit]) => [account, limit])).toEqual([[X, 10], [X, 10]]);
  expect(byId.get(a.installationId)!.recentUse).toEqual([{ auditId: "t-1", taskId: "t-1", createdAt: 42, requesterName: "Ada", senderId: "Ada（9f3a）", status: "completed", outcome: "completed" }]);
  expect(byId.get(b.installationId)!.recentUse).toEqual([]);
});

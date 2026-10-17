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
  expect(byId.get(b.installationId)).toMatchObject({ mode: "mcp", pluginIds: [], sharedMcp: [{ serverId: "crm", tools: [{ name: "lookup", access: "read" }, { name: "submit", access: "read", requestedLevel: "write", level: "write" }] }], pending: [{ item: "mcp:crm/submit", level: "write", confirmedLevel: "read" }] });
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
  // The withdrawing account is the audit actor, not just the by string.
  expect(f.registry.latestAuditActor("installation", a.installationId, "installation.group_sharing")).toEqual({ kind: "source_withdrawn", id: X });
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

test("plugin shares list their display name and levels, and the recent use is the installation's delegated plugin calls only (R6-3)", async () => {
  const f = setup();
  const a = f.install("g-a", "Group A");
  const b = f.install("g-b", "Group B");
  f.registry.setInstallationGroupSharing(a.installationId, { mode: "account", sourceAccountId: X, pluginIds: ["a1"] }, a.revision, "operator");
  f.registry.setInstallationGroupSharing(b.installationId, { mode: "account", sourceAccountId: X, pluginIds: ["a1"] }, b.revision, "operator");
  const row = (installationId: string, outcome: string, at?: number) => f.registry.recordPluginAudit({ runRef: "run-1", installationId, pluginId: "a1", actionId: "a1.workitem.get", level: "read", outcome,
    principalAccountId: X, requesterSubjectId: "staff-9f3a", ...(at === undefined ? {} : {}) });
  row(a.installationId, "requested"); row(a.installationId, "ok"); row(b.installationId, "refused_level_above_confirmed");
  const shares = new CapabilityShares({ registry: f.registry, origin: ORIGIN, auth: { user: () => user(X) }, pluginName: id => id === "a1" ? "Aone" : null });
  const byId = new Map(shares.list(X).map((s) => [s.installationId, s]));
  expect(byId.get(a.installationId)!.plugins).toEqual([{ pluginId: "a1", name: "Aone", level: "read", requestedLevel: "read" }]);
  // `requested` is not a use; the finished call and the other group's refusal stay with their own installation.
  expect(byId.get(a.installationId)!.recentUse).toMatchObject([{ kind: "plugin", serverId: "a1", tool: "a1.workitem.get", outcome: "ok", level: "read", senderId: "staff-9f3a" }]);
  expect(byId.get(b.installationId)!.recentUse).toMatchObject([{ kind: "plugin", outcome: "refused_level_above_confirmed" }]);
  // A share that names a plugin with a pending raise lists the plugin item as pending for the source account.
  const raised = f.registry.setInstallationShareSource(a.installationId, { accountId: X, plugins: [{ pluginId: "a1", confirmedLevel: "read", requestedLevel: "write" }], mcp: [], confirmations: [] }, f.registry.getInstallation(a.installationId)!.revision, { actor: { kind: "operator" } } as never);
  void raised;
  expect(new CapabilityShares({ registry: f.registry, origin: ORIGIN, auth: { user: () => user(X) }, pluginName: () => "Aone" }).list(X).find((s) => s.installationId === a.installationId)!.pending)
    .toEqual([{ item: "plugin:a1", level: "write", confirmedLevel: "read" }]);
});

test("MCP-mode rows say which server and which stored credential (last4 / update time) the group uses, never a value", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-cap-shares-cred-")));
  roots.push(root);
  const registry = Registry.open(resolvePaths(root).registryDb);
  registries.push(registry);
  const agent = registry.createAgent({ displayName: "Helper", instructions: "x", modelId: "fixture:model", capabilityPacks: ["assistant"] });
  registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  const share = (conversationId: string, name: string, serverId: string) => {
    registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId, conversationKind: "group", displayName: name, seenAt: 1 });
    const bound = registry.bindGroup("c1", conversationId, agent.agentId, null);
    const mode = registry.setInstallationGroupSharing(bound.installationId, { mode: "mcp", sourceAccountId: X, pluginIds: [] }, bound.revision, "operator");
    registry.setInstallationSharedMcp(bound.installationId, [{ serverId, tools: [{ name: "lookup", access: "read" }], fingerprint: "f", confirmedAt: 1 }], mode.revision);
    return bound.installationId;
  };
  const a = share("g-a", "Group A", "quotes");
  const b = share("g-b", "Group B", "quotes");
  const gone = share("g-c", "Group C", "removed");
  const asked: Array<[string, string]> = [];
  const shares = new CapabilityShares({
    registry, origin: ORIGIN, auth: { user: () => user(X) },
    sharedServer: (accountId, serverId) => {
      asked.push([accountId, serverId]);
      return serverId === "quotes"
        ? { label: "Quotes", credential: { state: "configured", bearer: { last4: "1234", updatedAt: 1_000 }, headers: [{ name: "X-API-Key", last4: "9876", updatedAt: 2_000 }] } }
        : null;
    },
  });
  const response = await shares.handle(new Request(`${ORIGIN}/api/auth/v1/capability-shares`, { method: "GET" }));
  const text = await response!.text();
  const { shares: rows } = JSON.parse(text) as { shares: any[] };
  const byId = new Map(rows.map((row) => [row.installationId, row]));
  for (const id of [a, b]) {
    expect(byId.get(id).sharedMcp).toEqual([{
      serverId: "quotes", label: "Quotes", tools: [{ name: "lookup", access: "read", requestedLevel: "read", level: "read" }],
      credential: { state: "configured", bearer: { last4: "1234", updatedAt: 1_000 }, headers: [{ name: "X-API-Key", last4: "9876", updatedAt: 2_000 }] },
    }]);
  }
  expect(byId.get(a).conversationName).toBe("Group A");
  expect(byId.get(b).conversationName).toBe("Group B");
  // a server that no longer exists in the source's settings keeps its id as the label and has no credential info
  expect(byId.get(gone).sharedMcp[0]).toMatchObject({ serverId: "removed", label: "removed", credential: null });
  expect(asked.every(([accountId]) => accountId === X)).toBe(true);
  expect(text).not.toMatch(/accessToken|"value"|secret/iu);
});

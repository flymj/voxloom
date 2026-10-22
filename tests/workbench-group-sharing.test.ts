import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/storage/registry.ts";
import { WorkbenchGroupSharing, resolveWorkbenchGroupSource } from "../src/channels/workbench/group-sharing.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-workbench-share-"));
  const registry = Registry.open(join(root, "registry.db"));
  cleanup.push(() => { registry.close(); rmSync(root, { recursive: true, force: true }); });
  const accounts = registry.accounts();
  const register = async (username: string) => (await accounts.register({ username, password: "Password-123456" })).user.userId;
  const owner = await register("owner"), member = await register("member"), outsider = await register("outsider");
  const group = accounts.createGroup({ name: "Engineering" });
  accounts.setGroupMembers(group.groupId, [owner, member]);
  const ref = { ownerAccountId: owner, agentId: "shared-agent" };
  return { root, registry, accounts, owner, member, outsider, group, ref };
}

test("Group grants require owner consent before sharing account capabilities", async () => {
  const f = await fixture();
  f.accounts.setGroupAgents(f.group.groupId, [f.ref]);
  expect(f.accounts.workbenchShareFor(f.member, f.ref)).toBeNull();
  f.accounts.setWorkbenchAgentShare(f.owner, f.ref.agentId, [f.group.groupId], ["github"]);
  expect(f.accounts.workbenchShareFor(f.member, f.ref)?.pluginIds).toEqual(["github"]);
  expect(f.accounts.workbenchShareInGroup(f.group.groupId, f.ref)?.pluginIds).toEqual(["github"]);
  const otherGroup = f.accounts.createGroup({ name: "Other" });
  expect(f.accounts.workbenchShareInGroup(otherGroup.groupId, f.ref)).toBeNull();
  expect(f.accounts.workbenchShareFor(f.outsider, f.ref)).toBeNull();
  f.accounts.setGroupMembers(f.group.groupId, [f.owner]);
  expect(f.accounts.workbenchShareFor(f.member, f.ref)).toBeNull();
});

test("sharing replaces selected accounts and can be withdrawn, including a tool-free share", async () => {
  const f = await fixture();
  f.accounts.setWorkbenchAgentShare(f.owner, f.ref.agentId, [f.group.groupId], ["github", "github"]);
  expect(f.accounts.agentsGrantedTo(f.member)).toEqual([]);
  expect(f.accounts.workbenchAgentsGrantedTo(f.member)).toContainEqual(f.ref);
  expect(f.accounts.workbenchShareFor(f.member, f.ref)?.pluginIds).toEqual(["github"]);
  f.accounts.setWorkbenchAgentShare(f.owner, f.ref.agentId, [f.group.groupId], []);
  expect(f.accounts.workbenchShareFor(f.member, f.ref)?.pluginIds).toEqual([]);
  f.accounts.setWorkbenchAgentShare(f.owner, f.ref.agentId, [], []);
  expect(f.accounts.workbenchShareFor(f.member, f.ref)).toBeNull();
});

test("owners can share only to their own groups and cannot alter another owner's share", async () => {
  const f = await fixture();
  expect(() => f.accounts.setWorkbenchAgentShare(f.outsider, f.ref.agentId, [f.group.groupId], ["github"])).toThrow();
  f.accounts.setWorkbenchAgentShare(f.owner, f.ref.agentId, [f.group.groupId], ["github"]);
  f.accounts.setWorkbenchAgentShare(f.member, f.ref.agentId, [], []);
  expect(f.accounts.workbenchShareFor(f.member, f.ref)?.pluginIds).toEqual(["github"]);
  f.accounts.setWorkbenchAgentShare(f.owner, f.ref.agentId, [], []);
  expect(f.accounts.workbenchShareFor(f.member, f.ref)).toBeNull();
});

test("shared Workbench conversations isolate requesters and stamp owner authority with selected accounts", async () => {
  const f = await fixture();
  f.accounts.setWorkbenchAgentShare(f.owner, f.ref.agentId, [f.group.groupId], ["github"]);
  const ledger = ChannelTaskLedger.open(f.root); cleanup.push(() => ledger.close());
  const agent = { ...f.ref, enabled: true, kind: "local", revision: 1, name: "Release helper", ownerDisplayName: "Owner" };
  const sharing = new WorkbenchGroupSharing({ registry: f.registry, catalog: { rowsOf: id => id === f.owner ? [agent as never] : [], get: ref => ref.ownerAccountId === f.owner && ref.agentId === f.ref.agentId ? agent as never : null }, ledger: () => ledger, accountChoices: () => [{ provider: "github", label: "GitHub · owner" }] });
  const member = f.accounts.getUser(f.member)!;
  const entry = sharing.entries(member.userId, "connection")[0]!;
  expect(entry.displayName).toBe("Release helper");
  expect(sharing.entries(f.outsider, "connection")).toEqual([]);
  const request = (path: string, body?: unknown) => new Request(`http://localhost/api/workbench/v1${path}`, { method: body === undefined ? "GET" : "POST", ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  const opened = await sharing.handle(request("/threads", { agentId: entry.agentId }), member, "connection");
  expect(opened?.status).toBe(200);
  const thread = await opened!.json() as { conversationId: string };
  const route = `/conversations/${encodeURIComponent(thread.conversationId)}/messages`;
  expect((await sharing.handle(request(route, { text: "Release status" }), member, "connection"))?.status).toBe(202);
  const intake = ledger.listIntake({ limit: 10 })[0]!;
  expect(intake.hostAccountId).toBe(PLATFORM_OWNER_ACCOUNT_ID);
  expect(intake.agentOwnerId).toBe(f.owner);
  expect(intake.sender.subjectId).toBe(f.member);
  expect(intake.capabilitySource?.pluginIds).toEqual(["github"]);
  expect((await sharing.handle(request(route, { text: "stale login" }), member, "connection", () => false))?.status).toBe(401);
  expect(ledger.listIntake({ limit: 10 })).toHaveLength(1);
  expect(resolveWorkbenchGroupSource(f.accounts, intake)).toEqual({ accountId: f.owner, pluginIds: ["github"] });
  expect((await sharing.handle(request(route), f.accounts.getUser(f.owner)!, "connection"))?.status).toBe(404);
  f.accounts.setGroupMembers(f.group.groupId, [f.owner]);
  expect((await sharing.handle(request(route), member, "connection"))?.status).toBe(404);
  expect(resolveWorkbenchGroupSource(f.accounts, intake)).toHaveProperty("refused");
});

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/storage/registry.ts";
import { Database } from "bun:sqlite";
import { WorkbenchGroupSharing, resolveWorkbenchGroupSource, resolveWorkbenchShareChoices, sharedChildDelegation } from "../src/channels/workbench/group-sharing.ts";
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

const OFF = { knowledge: false, readTools: false };

test("a share stored before the choices existed means neither, and so does a malformed one", async () => {
  const f = await fixture();
  f.accounts.setWorkbenchAgentShare(f.owner, f.ref.agentId, [f.group.groupId], ["github"]);
  const db = new Database(join(f.root, "registry.db"));
  try {
    db.query("UPDATE workbench_agent_shares SET plugin_ids_json='[\"github\"]'").run();
    expect(f.accounts.workbenchShareFor(f.member, f.ref)).toMatchObject({ pluginIds: ["github"], ...OFF });
    expect(f.accounts.workbenchShareInGroup(f.group.groupId, f.ref)).toMatchObject({ pluginIds: ["github"], ...OFF });
    expect(f.accounts.workbenchAgentShare(f.owner, f.ref.agentId)).toMatchObject({ pluginIds: ["github"], ...OFF });
    for (const stored of ['{"pluginIds":["github"],"knowledge":"yes","readTools":1}', '{"knowledge":true}', "7"]) {
      db.query("UPDATE workbench_agent_shares SET plugin_ids_json=?").run(stored);
      expect(f.accounts.workbenchShareFor(f.member, f.ref)).toMatchObject(OFF);
    }
    // A share saved with neither choice is stored exactly as before.
    f.accounts.setWorkbenchAgentShare(f.owner, f.ref.agentId, [f.group.groupId], ["github"], OFF);
    expect(db.query("SELECT plugin_ids_json FROM workbench_agent_shares").get()).toEqual({ plugin_ids_json: '["github"]' });
  } finally { db.close(); }
});

test("the owner's choices are stored per share, every save bumps the revision running tasks are checked against, and withdrawing clears them", async () => {
  const f = await fixture();
  f.accounts.setWorkbenchAgentShare(f.owner, f.ref.agentId, [f.group.groupId], ["github"]);
  const before = f.accounts.workbenchShareFor(f.member, f.ref)!;
  f.accounts.setWorkbenchAgentShare(f.owner, f.ref.agentId, [f.group.groupId], ["github"], { knowledge: true });
  const knowledge = f.accounts.workbenchShareFor(f.member, f.ref)!;
  expect(knowledge).toMatchObject({ pluginIds: ["github"], knowledge: true, readTools: false });
  expect(knowledge.revision).toBeGreaterThan(before.revision);
  f.accounts.setWorkbenchAgentShare(f.owner, f.ref.agentId, [f.group.groupId], ["github"], { readTools: true });
  const readTools = f.accounts.workbenchShareInGroup(f.group.groupId, f.ref)!;
  expect(readTools).toMatchObject({ knowledge: false, readTools: true });
  expect(readTools.revision).toBeGreaterThan(knowledge.revision);
  expect(f.accounts.workbenchAgentShare(f.owner, f.ref.agentId)).toMatchObject({ groupIds: [f.group.groupId], knowledge: false, readTools: true });
  f.accounts.setWorkbenchAgentShare(f.owner, f.ref.agentId, [f.group.groupId], ["github"]);
  expect(f.accounts.workbenchShareFor(f.member, f.ref)).toMatchObject(OFF);
  f.accounts.setWorkbenchAgentShare(f.owner, f.ref.agentId, [f.group.groupId], [], { knowledge: true, readTools: true });
  f.accounts.setWorkbenchAgentShare(f.owner, f.ref.agentId, [], [], { knowledge: true, readTools: true });
  expect(f.accounts.workbenchShareFor(f.member, f.ref)).toBeNull();
});

test("a run learns the choices only for the revision it was admitted with, and a peer carries its own share's choices", async () => {
  const f = await fixture();
  f.accounts.setWorkbenchAgentShare(f.owner, f.ref.agentId, [f.group.groupId], ["github"], { knowledge: true, readTools: true });
  const share = f.accounts.workbenchShareFor(f.member, f.ref)!;
  const request = { agent: { ...f.ref, revision: 1 }, source: { provider: "workbench", connectionScope: "x", conversationId: `shared:${f.member}:${f.owner}:${f.ref.agentId}`, messageId: "m" } } as any;
  const delegation = (over: Record<string, unknown> = {}) => ({ kind: "account_share", installationId: "wbshare:x", pluginIds: ["github"], shareRevision: share.revision,
    requester: { subjectKind: "account", subjectId: f.member, displayName: "Member" }, ...over }) as never;
  const rooms = { shareChoices: () => { throw new Error("a direct share never asks the rooms"); } };
  const deps = { accounts: f.accounts, rooms };
  expect(resolveWorkbenchShareChoices(deps, request, delegation())).toEqual({ knowledge: true, readTools: true });
  expect(sharedChildDelegation(f.accounts, f.member, f.ref)?.shareChoices).toEqual({ knowledge: true, readTools: true });
  // Refusals: a revision the share no longer has, a requester that is not an account, someone outside the Group, another provider.
  expect(resolveWorkbenchShareChoices(deps, request, delegation({ shareRevision: share.revision - 1 }))).toEqual(OFF);
  expect(resolveWorkbenchShareChoices(deps, request, delegation({ requester: { subjectKind: "staff", subjectId: f.member, displayName: "x" } }))).toEqual(OFF);
  expect(resolveWorkbenchShareChoices(deps, request, delegation({ requester: { subjectKind: "account", subjectId: f.outsider, displayName: "x" } }))).toEqual(OFF);
  expect(resolveWorkbenchShareChoices(deps, { ...request, source: { ...request.source, provider: "dingtalk" } }, delegation())).toEqual(OFF);
  // The owner narrows the share: the same run no longer gets anything.
  f.accounts.setWorkbenchAgentShare(f.owner, f.ref.agentId, [f.group.groupId], ["github"], { knowledge: true });
  expect(resolveWorkbenchShareChoices(deps, request, delegation())).toEqual(OFF);
  expect(sharedChildDelegation(f.accounts, f.member, f.ref)?.shareChoices).toEqual({ knowledge: true, readTools: false });
  // Room runs ask the rooms, with the delegation untouched.
  const room = { shareChoices: (_request: unknown, d: { shareRevision?: number | undefined }) => ({ knowledge: d.shareRevision === 5, readTools: false }) };
  const roomRequest = { ...request, source: { ...request.source as object, conversationId: "roomtask:r:u:o:a" } } as any;
  expect(resolveWorkbenchShareChoices({ accounts: f.accounts, rooms: room }, roomRequest, delegation({ shareRevision: 5 }))).toEqual({ knowledge: true, readTools: false });
  expect(resolveWorkbenchShareChoices({ accounts: f.accounts, rooms: room }, roomRequest, delegation({ shareRevision: 6 }))).toEqual(OFF);
});

async function routes(options: { capabilities?: () => Promise<{ knowledge: string[]; tools: Array<{ serverId: string; label: string; readTools: number | null }> }> } = {}) {
  const f = await fixture();
  const agent = { ...f.ref, enabled: true, kind: "local", revision: 1, name: "Release helper", ownerDisplayName: "Owner" };
  const sharing = new WorkbenchGroupSharing({ registry: f.registry, ledger: () => null, accountChoices: () => [{ provider: "github", label: "GitHub · owner" }],
    catalog: { rowsOf: id => id === f.owner ? [agent as never] : [], get: ref => ref.ownerAccountId === f.owner ? agent as never : null },
    ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }) });
  const call = (user: string, method: string, body?: unknown) => sharing.handle(new Request(`http://localhost/api/workbench/v1/shares/${f.ref.agentId}`, { method,
    headers: { "content-type": "application/json", origin: "http://localhost" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), f.accounts.getUser(user)!, "connection");
  return { ...f, call };
}
const OFFERED = { knowledge: ["handbook"], tools: [{ serverId: "docs", label: "Docs", readTools: 3 }] };

test("the share route saves the owner's two choices, shows what each would lend, and a save without them turns them off", async () => {
  const f = await routes({ capabilities: async () => OFFERED });
  const initial = await (await f.call(f.owner, "GET"))!.json() as Record<string, unknown>;
  expect(initial).toMatchObject({ groupIds: [], knowledge: false, readTools: false, capabilities: OFFERED });
  const saved = await f.call(f.owner, "PUT", { groupIds: [f.group.groupId], pluginIds: ["github"], knowledge: true, readTools: true });
  expect(saved!.status).toBe(200);
  expect(await saved!.json()).toMatchObject({ groupIds: [f.group.groupId], pluginIds: ["github"], knowledge: true, readTools: true, capabilities: OFFERED });
  expect(f.accounts.workbenchShareFor(f.member, f.ref)).toMatchObject({ knowledge: true, readTools: true });
  expect(await (await f.call(f.owner, "GET"))!.json()).toMatchObject({ knowledge: true, readTools: true });
  const again = await f.call(f.owner, "PUT", { groupIds: [f.group.groupId], pluginIds: ["github"] });
  expect(await again!.json()).toMatchObject({ knowledge: false, readTools: false });
  expect(f.accounts.workbenchShareFor(f.member, f.ref)).toMatchObject(OFF);
});

test("the share route refuses what it cannot honour: bad types, unknown keys, choices for what the Agent does not have, non-owners", async () => {
  const none = await routes({ capabilities: async () => ({ knowledge: [], tools: [] }) });
  const body = { groupIds: [none.group.groupId], pluginIds: [] };
  for (const bad of [{ knowledge: "yes" }, { readTools: 1 }, { knowledge: null }, { write: true }, { highTools: true }]) {
    expect((await none.call(none.owner, "PUT", { ...body, ...bad }))!.status).toBe(400);
  }
  expect(await (await none.call(none.owner, "PUT", { ...body, knowledge: true }))!.json()).toMatchObject({ code: "capability_unavailable" });
  expect((await none.call(none.owner, "PUT", { ...body, readTools: true }))!.status).toBe(400);
  expect(none.accounts.workbenchShareFor(none.member, none.ref)).toBeNull();
  // Without a capability port at all nothing can be chosen either, and a failing one counts as an Agent with nothing to share.
  for (const f of [await routes(), await routes({ capabilities: async () => { throw new Error("listing failed"); } })]) {
    expect((await f.call(f.owner, "PUT", { groupIds: [f.group.groupId], pluginIds: [], knowledge: true }))!.status).toBe(400);
    expect((await f.call(f.owner, "GET"))!.status).toBe(200);
  }
  // Only the owner's own Agents are reachable; another account gets "not found", and an existing share is untouched.
  const f = await routes({ capabilities: async () => OFFERED });
  await f.call(f.owner, "PUT", { groupIds: [f.group.groupId], pluginIds: [], knowledge: true });
  expect((await f.call(f.member, "PUT", { groupIds: [], pluginIds: [], knowledge: false }))!.status).toBe(404);
  expect((await f.call(f.member, "GET"))!.status).toBe(404);
  expect(f.accounts.workbenchShareFor(f.member, f.ref)).toMatchObject({ knowledge: true });
});

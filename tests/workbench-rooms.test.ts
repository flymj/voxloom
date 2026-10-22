import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/storage/registry.ts";
import { WorkbenchRooms } from "../src/channels/workbench/rooms.ts";
import { ChannelTaskLedger } from "../src/accounts/personal-tools/channel-ledger.ts";
const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
async function fixture(twoAgents = false) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-rooms-")), registry = Registry.open(join(root, "registry.db"));
  const ledger = ChannelTaskLedger.open(root);
  cleanup.push(() => { ledger.close(); registry.close(); rmSync(root, { recursive: true, force: true }); });
  const accounts = registry.accounts();
  const register = async (username: string) => (await accounts.register({ username, password: "Password-123456" })).user;
  const owner = await register("owner"), member = await register("member"), outsider = await register("outsider");
  const group = accounts.createGroup({ name: "Engineering" }); accounts.setGroupMembers(group.groupId, [owner.userId, member.userId]);
  const ref = { ownerAccountId: owner.userId, agentId: "helper" };
  const agent = { ...ref, enabled: true, kind: "local", revision: 2, name: "Helper", ownerDisplayName: "Owner" };
  const ref2 = { ownerAccountId: member.userId, agentId: "other-helper" };
  const agents = [agent, ...(twoAgents ? [{ ...agent, ...ref2 }] : [])];
  let share: { pluginIds: string[]; revision: number } | null = { pluginIds: ["github"], revision: 3 };
  const rooms = new WorkbenchRooms({ registry, ledger: () => ledger, catalog: { rowsOf: id => agents.filter(row => row.ownerAccountId === id) as never, get: r => agents.find(row => row.ownerAccountId === r.ownerAccountId && row.agentId === r.agentId) as never ?? null }, shareInGroup: (id, r) => id === group.groupId && agents.some(row => row.ownerAccountId === r.ownerAccountId && row.agentId === r.agentId) ? share : null });
  const req = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => new Request(`http://localhost/api/workbench/v1${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  const call = (path: string, body?: unknown, user = owner, method?: string) => rooms.handle(req(path, body, method), user, "connection");
  const create = async () => { const response = await call("/rooms", { groupId: group.groupId, title: "Planning", memberIds: [member.userId], agentRefs: [ref] }); expect(response?.status).toBe(201); return ((await response!.json()) as any).room; };
  return { registry, ledger, accounts, owner, member, outsider, ref, ref2, group, rooms, call, create, revoke: () => { share = null; } };
}
test("rooms create human and agent rosters, share history, and enforce creator management", async () => {
  const f = await fixture(), room = await f.create();
  expect(room.memberIds).toContain(f.owner.userId); expect(room.agentRefs).toEqual([f.ref]);
  expect(f.rooms.entries(f.member.userId, "another-connection")[0]?.roomId).toBe(room.roomId);
  expect(f.rooms.entries(f.outsider.userId, "connection")).toEqual([]);
  const route = `/conversations/${encodeURIComponent(room.conversationId)}/messages`;
  expect((await f.call(route, { text: "Discuss only" }))?.status).toBe(202);
  expect(f.ledger.listIntake({ limit: 10 })).toHaveLength(0);
  const history = await (await f.call(route, undefined, f.member))!.json() as any;
  expect(history.messages[0]).toMatchObject({ text: "Discuss only", direction: "assistant", actorDisplayName: f.owner.displayName });
  expect((await f.call(`/rooms/${room.roomId}/members`, { memberIds: [], agentRefs: [] }, f.member, "PUT"))?.status).toBe(404);
  expect((await f.call(`/rooms/${room.roomId}/members`, { memberIds: [], agentRefs: [] }, f.owner, "PUT"))?.status).toBe(200);
  expect((await f.call(route, undefined, f.member))?.status).toBe(404);
});
test("mentions dispatch exact shared owner authority, isolate execution and aggregate results", async () => {
  const f = await fixture(), room = await f.create();
  const route = `/conversations/${encodeURIComponent(room.conversationId)}/messages`;
  expect((await f.call(route, { text: "@Helper help" }, f.member))?.status).toBe(202);
  const intake = f.ledger.listIntake({ limit: 10 })[0]!;
  expect(intake).toMatchObject({ conversationKind: "group", agentOwnerId: f.owner.userId, agentId: "helper", agentRevision: 2, capabilitySource: { accountId: f.owner.userId, pluginIds: ["github"], bindingEpoch: 3 } });
  expect(f.rooms.resolveSource(intake)).toEqual({ accountId: f.owner.userId, pluginIds: ["github"] });
  for (const forged of [
    { ...intake, messageId: "forged" }, { ...intake, installationId: "forged" },
    { ...intake, connectionScope: "workbench:forged" }, { ...intake, conversationKind: "direct" as const },
    { ...intake, sender: { ...intake.sender, subjectId: f.owner.userId } },
    { ...intake, capabilitySource: { ...intake.capabilitySource!, pluginIds: ["admin"] } },
  ]) expect(f.rooms.resolveSource(forged)).toHaveProperty("refused");
  expect(f.rooms.availableExecution("connection", intake.conversationId)).toBe(true);
  f.registry.workbenchPrivate().addMessage({ connectionId: "connection", conversationId: intake.conversationId, itemKey: "result:one", requestId: null, text: "Agent result", now: Date.now() });
  const history = await (await f.call(route))!.json() as any; expect(history.messages.at(-1)).toMatchObject({ text: "Agent result", actorDisplayName: "Helper" });
  await f.call(route, { text: "@Helper owner request" });
  const room2 = await f.create(); await f.call(`/conversations/${encodeURIComponent(room2.conversationId)}/messages`, { text: "@Helper another room" }, f.member);
  expect(new Set(f.ledger.listIntake({ limit: 10 }).map(row => row.conversationId)).size).toBe(3);
  const request = { agent: { ...f.ref, revision: 2 }, source: { provider: "workbench" as const, connectionScope: intake.connectionScope, conversationId: intake.conversationId, messageId: intake.messageId } };
  const delegation = { kind: "account_share" as const, installationId: intake.installationId, requester: { subjectKind: "account" as const, subjectId: f.member.userId, displayName: f.member.displayName }, pluginIds: ["github"], shareRevision: 3 };
  expect(f.rooms.liveDelegation(request, delegation)).toBe(true);
  f.revoke(); expect(f.rooms.resolveSource(intake)).toHaveProperty("refused"); expect(f.rooms.liveDelegation(request, delegation)).toBe(false);
});
test("current Group membership revokes reads and execution; invalid members and shares are refused", async () => {
  const f = await fixture();
  expect((await f.call("/rooms", { groupId: f.group.groupId, title: "Bad", memberIds: [f.outsider.userId], agentRefs: [] }))?.status).toBe(404);
  const room = await f.create(), route = `/conversations/${encodeURIComponent(room.conversationId)}/messages`;
  await f.call(route, { text: "@Helper help" }, f.member); const intake = f.ledger.listIntake({ limit: 1 })[0]!;
  f.accounts.setGroupMembers(f.group.groupId, [f.owner.userId]);
  expect((await f.call(route, { text: "removed" }, f.member))?.status).toBe(404);
  expect(f.rooms.resolveSource(intake)).toHaveProperty("refused"); expect(f.rooms.availableExecution("connection", intake.conversationId)).toBe(false);
  const options = await (await f.call("/rooms/options", undefined, f.outsider))!.json() as any; expect(options.groups).toEqual([]);
});
test("snapshots refresh the roster and removing a room member revokes its persisted task", async () => {
  const f = await fixture(), room = await f.create(), route = `/conversations/${encodeURIComponent(room.conversationId)}/messages`;
  await f.call(route, { text: "@Helper help" }, f.member); const intake = f.ledger.listIntake({ limit: 1 })[0]!;
  const snapshot = await (await f.call(route))!.json() as any; expect(snapshot.memberIds).toContain(f.member.userId); expect(snapshot.members).toHaveLength(3); expect(snapshot.canManage).toBe(true);
  await f.call(`/rooms/${room.roomId}/members`, { memberIds: [], agentRefs: [f.ref] }, f.owner, "PUT");
  expect(f.rooms.resolveSource(intake)).toHaveProperty("refused"); expect(f.rooms.availableExecution("connection", intake.conversationId)).toBe(false);
  const snapshot2 = await (await f.call(route))!.json() as any; expect(snapshot2.memberIds).toEqual([f.owner.userId]);
});
test("oversized messages are rejected without storing or dispatching", async () => {
  const f = await fixture(), room = await f.create(), route = `/conversations/${encodeURIComponent(room.conversationId)}/messages`;
  expect((await f.call(route, { text: "x".repeat(16001) }))?.status).toBe(400);
  expect(f.ledger.listIntake({ limit: 10 })).toHaveLength(0);
  expect((await (await f.call(route))!.json() as any).messages).toEqual([]);
});
test("revoked executions no longer leave the discussion showing a running task", async () => {
  const f = await fixture(), room = await f.create(), route = `/conversations/${encodeURIComponent(room.conversationId)}/messages`;
  await f.call(route, { text: "@Helper help" }, f.member); const intake = f.ledger.listIntake({ limit: 1 })[0]!;
  f.registry.workbenchPrivate().putStatus("connection", intake.conversationId, { requestId: "task", state: "running", since: 1, step: "Working" }, Date.now());
  expect((await (await f.call(route))!.json() as any).task).not.toBeNull();
  f.revoke(); expect((await (await f.call(route))!.json() as any).task).toBeNull();
});
test("duplicate Agent names require distinct handles and dispatch only the selected owner", async () => {
  const f = await fixture(true);
  const response = await f.call("/rooms", { groupId: f.group.groupId, title: "Duplicates", memberIds: [f.member.userId], agentRefs: [f.ref, f.ref2] });
  const room = (await response!.json() as any).room, agents = room.members.filter((row: any) => row.kind === "agent");
  expect(new Set(agents.map((row: any) => row.handle)).size).toBe(2);
  const route = `/conversations/${encodeURIComponent(room.conversationId)}/messages`;
  await f.call(route, { text: "@Helper ambiguous" }); expect(f.ledger.listIntake({ limit: 10 })).toHaveLength(0);
  await f.call(route, { text: `@${agents[1].handle} help` });
  expect(f.ledger.listIntake({ limit: 10 })[0]?.agentOwnerId).toBe(f.member.userId);
});
test("a share in a different Group and ordinary Agent grants cannot authorize a room", async () => {
  const f = await fixture(), other = f.accounts.createGroup({ name: "Other" });
  f.accounts.setGroupMembers(other.groupId, [f.owner.userId, f.member.userId]);
  f.accounts.setGroupAgents(other.groupId, [f.ref]);
  expect((await f.call("/rooms", { groupId: other.groupId, title: "Unauthorized share", memberIds: [], agentRefs: [f.ref] }))?.status).toBe(404);
  const room = await f.create(), route = `/conversations/${encodeURIComponent(room.conversationId)}/messages`;
  await f.call(route, { text: "@Helper help" }); const intake = f.ledger.listIntake({ limit: 1 })[0]!;
  await f.call(`/rooms/${room.roomId}/members`, { memberIds: [f.member.userId], agentRefs: [] }, f.owner, "PUT");
  expect(f.rooms.resolveSource(intake)).toHaveProperty("refused"); expect(f.rooms.availableExecution("connection", intake.conversationId)).toBe(false);
});
test("room input preserves command and short-reply text independently of bounded group context", async () => {
  const f = await fixture(true);
  const response = await f.call("/rooms", { groupId: f.group.groupId, title: "Commands", memberIds: [f.member.userId], agentRefs: [f.ref, f.ref2] });
  const room = (await response!.json() as any).room, agents = room.members.filter((row: any) => row.kind === "agent");
  const route = `/conversations/${encodeURIComponent(room.conversationId)}/messages`;
  await f.call(route, { text: "Earlier discussion" });
  for (const command of ["取消", "新会话", "yes"]) {
    await f.call(route, { text: `@${agents[0].handle} @${agents[1].handle} ${command}` });
    const claimed = f.ledger.claimIntake("test-command-reader", { limit: 20, staleAfterMs: 60_000 });
    expect(claimed).toHaveLength(2); expect(claimed.map(row => row.text)).toEqual([command, command]);
    const intakes = f.ledger.listIntake({ limit: 20 });
    const matching = intakes.filter(row => f.rooms.inputFor(row)?.message === command);
    expect(matching).toHaveLength(2);
    for (const intake of matching) {
      const context = f.rooms.inputFor(intake)!;
      expect(context.message).toBe(command); expect(context.input).toContain("讨论群：Commands"); expect(context.input).toContain("Earlier discussion");
      expect(f.rooms.inputFor({ ...intake, messageId: "forged" })).toBeNull();
      expect(f.rooms.inputFor({ ...intake, sender: { ...intake.sender, subjectId: f.outsider.userId } })).toBeNull();
    }
  }
  f.revoke(); expect(f.rooms.inputFor(f.ledger.listIntake({ limit: 1 })[0]!)).toBeNull();
});

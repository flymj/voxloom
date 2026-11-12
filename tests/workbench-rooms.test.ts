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
  let share: { pluginIds: string[]; revision: number; knowledge?: boolean; readTools?: boolean } | null = { pluginIds: ["github"], revision: 3 };
  const rooms = new WorkbenchRooms({ registry, ledger: () => ledger, catalog: { rowsOf: id => agents.filter(row => row.ownerAccountId === id) as never, get: r => agents.find(row => row.ownerAccountId === r.ownerAccountId && row.agentId === r.agentId) as never ?? null }, shareInGroup: (id, r) => id === group.groupId && agents.some(row => row.ownerAccountId === r.ownerAccountId && row.agentId === r.agentId) ? share : null });
  const req = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => new Request(`http://localhost/api/workbench/v1${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  const call = (path: string, body?: unknown, user = owner, method?: string) => rooms.handle(req(path, body, method), user, "connection");
  const create = async () => { const response = await call("/rooms", { groupId: group.groupId, title: "Planning", memberIds: [member.userId], agentRefs: [ref] }); expect(response?.status).toBe(201); return ((await response!.json()) as any).room; };
  return { registry, ledger, accounts, owner, member, outsider, ref, ref2, group, rooms, call, create, revoke: () => { share = null; }, choose: (choices: { knowledge?: boolean; readTools?: boolean }, revision = 3) => { share = { pluginIds: ["github"], revision, ...choices }; } };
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

test("loop anchors persist exact room authority without dispatching an ordinary chat task", async () => {
  const f = await fixture(), room = await f.create();
  const input = f.rooms.loopAnchor(f.member, "connection", room.conversationId, "持续跟进 issue");
  const anchor = f.ledger.registerLoopAnchor(input);
  expect(anchor.conversationId).toContain("roomtask:");
  expect(anchor.conversationKind).toBe("group");
  expect(f.rooms.resolveSource(anchor)).toEqual({ accountId: f.owner.userId, pluginIds: ["github"] });
  expect(f.rooms.inputFor(anchor)?.message).toBe("持续跟进 issue");
  expect(f.ledger.claimIntake("ordinary", { limit: 10, staleAfterMs: 1000 })).toEqual([]);
  f.revoke(); expect(f.rooms.resolveSource(anchor)).toHaveProperty("refused");
  expect(() => f.rooms.loopAnchor(f.member, "connection", room.conversationId, "another")).toThrow();
  expect(() => f.rooms.loopAnchor(f.outsider, "connection", room.conversationId, "another")).toThrow();
});

test("loop creation refuses an ambiguous room Agent until one is mentioned", async () => {
  const f = await fixture(true), room = await f.create();
  await f.call(`/rooms/${room.roomId}/members`, { memberIds: [f.member.userId], agentRefs: [f.ref, f.ref2] }, f.owner, "PUT");
  expect(() => f.rooms.loopAnchor(f.member, "connection", room.conversationId, "持续跟进")).toThrow();
  const entry = f.rooms.entries(f.member.userId, "connection")[0]!;
  const selected = entry.members.find(member => member.kind === "agent" && member.ownerAccountId === f.owner.userId)!;
  const input = f.rooms.loopAnchor(f.member, "connection", room.conversationId, `@${selected.handle} 持续跟进`);
  expect(input.agentOwnerId).toBe(f.owner.userId); expect(input.agentId).toBe(f.ref.agentId);
});

test("loop visibility is tied to current room membership and the persisted execution source", async () => {
  const f = await fixture(), room = await f.create();
  const intake = f.ledger.registerLoopAnchor(f.rooms.loopAnchor(f.member, "connection", room.conversationId, "持续跟进"));
  expect(f.rooms.canAccessLoop(f.owner.userId, room.conversationId, intake)).toBe(true);
  expect(f.rooms.canAccessLoop(f.outsider.userId, room.conversationId, intake)).toBe(false);
  expect(f.rooms.canAccessLoop(f.owner.userId, "room:other", intake)).toBe(false);
  expect(f.rooms.canAccessLoop(f.owner.userId, room.conversationId, { ...intake, messageId: "forged" })).toBe(false);
  f.revoke(); expect(f.rooms.canAccessLoop(f.owner.userId, room.conversationId, intake)).toBe(false);
});

test("derived loop cycles preserve room provenance and never reinterpret wake data as a human message", async () => {
  const f = await fixture(), room = await f.create();
  const anchor = f.ledger.registerLoopAnchor(f.rooms.loopAnchor(f.member, "connection", room.conversationId, "持续跟进 issue"));
  const messageId = `loop:${crypto.randomUUID()}:2`;
  const input = f.rooms.deriveLoopSource(anchor, messageId, "检查点：继续读取，不要重复回写");
  expect(input.sender).toEqual(anchor.sender); expect(input.capabilitySource).toEqual(anchor.capabilitySource);
  const cycle = f.ledger.registerLoopAnchor(input);
  expect(f.rooms.resolveSource(cycle)).toEqual({ accountId: f.owner.userId, pluginIds: ["github"] });
  expect(f.rooms.inputFor(cycle)?.input).toContain("系统唤醒");
  expect(f.rooms.inputFor(cycle)?.input).toContain("持续跟进 issue");
  expect(f.rooms.deriveLoopSource(anchor, messageId, "检查点：继续读取，不要重复回写")).toEqual(input);
  expect(() => f.rooms.deriveLoopSource(anchor, messageId, "changed replay")).toThrow();
  f.revoke(); expect(() => f.rooms.deriveLoopSource(anchor, `loop:${crypto.randomUUID()}:3`, "again")).toThrow();
});
test("room peers: only a current member gets the roster, each Agent under the room's own share; removal and revoked shares drop out", async () => {
  const f = await fixture(true), room = await f.create();
  await (await f.call(`/rooms/${room.roomId}/members`, { memberIds: [f.member.userId], agentRefs: [f.ref, f.ref2] }, f.owner, "PUT"))!.json();
  const peers = f.rooms.peers(room.roomId, f.member.userId);
  expect(peers.map(peer => peer.ref)).toEqual([f.ref, f.ref2]);
  expect(peers[0]!.delegation).toMatchObject({ pluginIds: ["github"], shareRevision: 3, conversationId: `roomchild:${room.roomId}:${f.member.userId}:${f.ref.ownerAccountId}:helper` });
  expect(f.rooms.peers(room.roomId, f.outsider.userId)).toEqual([]);
  expect(f.rooms.peers("00000000-0000-4000-8000-000000000000", f.member.userId)).toEqual([]);
  await f.call(`/rooms/${room.roomId}/members`, { memberIds: [f.member.userId], agentRefs: [f.ref] }, f.owner, "PUT");
  expect(f.rooms.peers(room.roomId, f.member.userId).map(peer => peer.ref)).toEqual([f.ref]);
  f.revoke();
  expect(f.rooms.peers(room.roomId, f.member.userId)).toEqual([]);
});
test("a peer started by a room lead is live only while membership, roster and the exact share hold; forged ids are refused; its execution is never merged into the room history", async () => {
  const f = await fixture(), room = await f.create();
  const [peer] = f.rooms.peers(room.roomId, f.member.userId);
  const request = { agent: { ...f.ref, revision: 2 }, source: { provider: "workbench" as const, connectionScope: "agent:parent", conversationId: peer!.delegation.conversationId, messageId: "call-1" } };
  const delegation = { kind: "account_share" as const, installationId: peer!.delegation.installationId, requester: { subjectKind: "account" as const, subjectId: f.member.userId, displayName: "M" }, pluginIds: ["github"], shareRevision: 3 };
  expect(f.rooms.liveChildDelegation(request, delegation)).toBe(true);
  // Another requester, another installation, another share revision or plugin set, a non-room id: all refused.
  expect(f.rooms.liveChildDelegation(request, { ...delegation, requester: { ...delegation.requester, subjectId: f.outsider.userId } })).toBe(false);
  expect(f.rooms.liveChildDelegation(request, { ...delegation, installationId: "wbroom:forged" })).toBe(false);
  expect(f.rooms.liveChildDelegation(request, { ...delegation, shareRevision: 4 })).toBe(false);
  expect(f.rooms.liveChildDelegation(request, { ...delegation, pluginIds: ["admin"] })).toBe(false);
  expect(f.rooms.liveChildDelegation({ ...request, source: { ...request.source, conversationId: `roomtask:${room.roomId}:${f.member.userId}:${f.ref.ownerAccountId}:helper` } }, delegation)).toBe(false);
  // A child leaves no execution row and no private transcript: the room history shows only what humans and the lead wrote.
  const route = `/conversations/${encodeURIComponent(room.conversationId)}/messages`;
  f.registry.workbenchPrivate().addMessage({ connectionId: "connection", conversationId: peer!.delegation.conversationId, itemKey: "result:child", requestId: null, text: "CHILD-RESULT", now: Date.now() });
  const history = await (await f.call(route))!.json() as any;
  expect(history.messages.map((row: { text: string }) => row.text)).not.toContain("CHILD-RESULT");
  // Removing the member from the room or the Group ends the child's liveness.
  f.accounts.setGroupMembers(f.group.groupId, [f.owner.userId]);
  expect(f.rooms.liveChildDelegation(request, delegation)).toBe(false);
});

test("a room run and a peer a room lead starts get the choices of the room Group's share, only for the revision they were admitted with", async () => {
  const f = await fixture(), room = await f.create();
  f.choose({ knowledge: true, readTools: true });
  const route = `/conversations/${encodeURIComponent(room.conversationId)}/messages`;
  expect((await f.call(route, { text: "@Helper help" }, f.member))?.status).toBe(202);
  const intake = f.ledger.listIntake({ limit: 10 })[0]!;
  const request = { agent: { ...f.ref, revision: 2 }, source: { provider: "workbench" as const, connectionScope: intake.connectionScope, conversationId: intake.conversationId, messageId: intake.messageId } };
  const delegation = { kind: "account_share" as const, installationId: intake.installationId, requester: { subjectKind: "account" as const, subjectId: f.member.userId, displayName: "M" }, pluginIds: ["github"], shareRevision: 3 };
  expect(f.rooms.shareChoices(request, delegation)).toEqual({ knowledge: true, readTools: true });
  const [peer] = f.rooms.peers(room.roomId, f.member.userId);
  expect(peer!.delegation.shareChoices).toEqual({ knowledge: true, readTools: true });
  const childRequest = { agent: { ...f.ref, revision: 2 }, source: { provider: "workbench" as const, connectionScope: "agent:parent", conversationId: peer!.delegation.conversationId, messageId: "call-1" } };
  const childDelegation = { ...delegation, installationId: peer!.delegation.installationId };
  expect(f.rooms.shareChoices(childRequest, childDelegation)).toEqual({ knowledge: true, readTools: true });
  // Refusals: a forged delegation, another requester, a revision the run was not admitted with.
  expect(f.rooms.shareChoices(request, { ...delegation, installationId: "wbroom:forged" })).toEqual({ knowledge: false, readTools: false });
  expect(f.rooms.shareChoices(request, { ...delegation, requester: { ...delegation.requester, subjectId: f.outsider.userId } })).toEqual({ knowledge: false, readTools: false });
  expect(f.rooms.shareChoices(childRequest, { ...childDelegation, installationId: "wbroom:forged" })).toEqual({ knowledge: false, readTools: false });
  // The owner narrows the share (a new revision): the same runs no longer get anything, exactly as a changed plugin set no longer runs.
  f.choose({ knowledge: true }, 4);
  expect(f.rooms.liveDelegation(request, delegation)).toBe(false);
  expect(f.rooms.shareChoices(request, delegation)).toEqual({ knowledge: false, readTools: false });
  expect(f.rooms.shareChoices(childRequest, childDelegation)).toEqual({ knowledge: false, readTools: false });
  expect(f.rooms.peers(room.roomId, f.member.userId)[0]!.delegation.shareChoices).toEqual({ knowledge: true, readTools: false });
  f.revoke();
  expect(f.rooms.shareChoices(request, delegation)).toEqual({ knowledge: false, readTools: false });
});

test("a share that opts into nothing hands a room run no choices at all", async () => {
  const f = await fixture(), room = await f.create();
  const route = `/conversations/${encodeURIComponent(room.conversationId)}/messages`;
  await f.call(route, { text: "@Helper help" }, f.member);
  const intake = f.ledger.listIntake({ limit: 10 })[0]!;
  const request = { agent: { ...f.ref, revision: 2 }, source: { provider: "workbench" as const, connectionScope: intake.connectionScope, conversationId: intake.conversationId, messageId: intake.messageId } };
  const delegation = { kind: "account_share" as const, installationId: intake.installationId, requester: { subjectKind: "account" as const, subjectId: f.member.userId, displayName: "M" }, pluginIds: ["github"], shareRevision: 3 };
  expect(f.rooms.shareChoices(request, delegation)).toEqual({ knowledge: false, readTools: false });
  expect(f.rooms.peers(room.roomId, f.member.userId)[0]!.delegation.shareChoices).toEqual({ knowledge: false, readTools: false });
});

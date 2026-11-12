// A room's default addressee: who answers a message that mentions nobody. REAL: WorkbenchRooms, the registry and the channel ledger.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/storage/registry.ts";
import { WorkbenchRooms } from "../src/channels/workbench/rooms.ts";
import { ChannelTaskLedger } from "../src/accounts/personal-tools/channel-ledger.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

async function fixture(choices: { knowledge?: boolean; readTools?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-room-default-")), registry = Registry.open(join(root, "registry.db"));
  const ledger = ChannelTaskLedger.open(root);
  cleanup.push(() => { ledger.close(); registry.close(); rmSync(root, { recursive: true, force: true }); });
  const accounts = registry.accounts();
  const register = async (username: string) => (await accounts.register({ username, password: "Password-123456" })).user;
  const owner = await register("owner"), member = await register("member"), outsider = await register("outsider");
  const group = accounts.createGroup({ name: "Engineering" }); accounts.setGroupMembers(group.groupId, [owner.userId, member.userId]);
  const agents = ["Alpha", "Beta", "Gamma"].map((name, index) => ({ ownerAccountId: index % 2 === 0 ? owner.userId : member.userId, agentId: name.toLowerCase(), enabled: true, kind: "local", revision: 2, name, ownerDisplayName: "x" }));
  const ref = (name: string) => { const row = agents.find(item => item.name === name)!; return { ownerAccountId: row.ownerAccountId, agentId: row.agentId }; };
  let shared = new Set(agents.map(row => row.agentId));
  const rooms = new WorkbenchRooms({ registry, ledger: () => ledger,
    catalog: { rowsOf: id => agents.filter(row => row.ownerAccountId === id) as never, get: r => agents.find(row => row.ownerAccountId === r.ownerAccountId && row.agentId === r.agentId) as never ?? null },
    shareInGroup: (id, r) => id === group.groupId && shared.has(r.agentId) ? { pluginIds: ["github"], revision: 3, ...choices } : null });
  const call = (path: string, body?: unknown, user = owner, method?: string) => rooms.handle(new Request(`http://localhost/api/workbench/v1${path}`,
    { method: method ?? (body === undefined ? "GET" : "POST"), ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }), user, "connection");
  const created = await call("/rooms", { groupId: group.groupId, title: "Planning", memberIds: [member.userId], agentRefs: [ref("Alpha"), ref("Beta")] });
  const room = ((await created!.json()) as any).room, route = `/conversations/${encodeURIComponent(room.conversationId)}/messages`;
  const setDefault = (agentRef: unknown, user = owner, roomId = room.roomId) => call(`/rooms/${roomId}/default-agent`, { agentRef }, user, "PUT");
  const say = (text: string, user = member) => call(route, { text }, user);
  const intakes = () => ledger.listIntake({ limit: 50 }).filter(row => row.conversationId.startsWith("roomtask:"));
  const stored = () => (registry.chatDatabase().query("SELECT default_agent_json FROM workbench_discussion_rooms WHERE room_id=?").get(room.roomId) as { default_agent_json: string | null }).default_agent_json;
  return { registry, ledger, owner, member, outsider, group, rooms, call, room, route, ref, setDefault, say, intakes, stored, unshare: (id: string) => { shared = new Set([...shared].filter(x => x !== id)); } };
}

test("only the room's manager sets or clears the default addressee, and only to a roster Agent", async () => {
  const f = await fixture();
  expect(f.room.defaultAgentRef).toBeNull();
  const set = await f.setDefault(f.ref("Alpha"));
  expect(set?.status).toBe(200);
  expect(((await set!.json()) as any).room.defaultAgentRef).toEqual(f.ref("Alpha"));
  // Everyone in the room sees it; nobody else sees the room.
  expect(f.rooms.entries(f.member.userId, "c")[0]!.defaultAgentRef).toEqual(f.ref("Alpha"));
  expect(f.rooms.entries(f.outsider.userId, "c")).toEqual([]);
  expect((await f.setDefault(null, f.member))?.status).toBe(404);
  expect((await f.setDefault(null, f.outsider))?.status).toBe(404);
  expect(f.stored()).toContain("alpha");
  // Not on the roster, malformed, or unknown room: refused in the same style as the roster route, nothing changes.
  expect((await f.setDefault(f.ref("Gamma")))?.status).toBe(404);
  expect((await f.setDefault({ ownerAccountId: f.owner.userId, agentId: "ghost" }))?.status).toBe(404);
  expect((await f.setDefault({ ownerAccountId: "not-a-uuid", agentId: "alpha" }))?.status).toBe(400);
  expect((await f.call(`/rooms/${f.room.roomId}/default-agent`, { agentRef: f.ref("Alpha"), extra: 1 }, f.owner, "PUT"))?.status).toBe(400);
  expect((await f.setDefault(f.ref("Alpha"), f.owner, "00000000-0000-4000-8000-000000000001"))?.status).toBe(404);
  expect(f.rooms.entries(f.member.userId, "c")[0]!.defaultAgentRef).toEqual(f.ref("Alpha"));
  const cleared = await f.setDefault(null);
  expect(((await cleared!.json()) as any).room.defaultAgentRef).toBeNull();
  expect(f.stored()).toBeNull();
});

test("a message that mentions nobody runs the default addressee like a mention; mentions override it; unset runs nothing", async () => {
  const f = await fixture();
  expect((await f.say("没有人被提到"))?.status).toBe(202);
  expect(f.intakes()).toHaveLength(0);
  await f.setDefault(f.ref("Alpha"));
  expect((await f.say("请看下这个 bug", f.member))?.status).toBe(202);
  const [run] = f.intakes();
  expect(f.intakes()).toHaveLength(1);
  expect(run).toMatchObject({ agentOwnerId: f.ref("Alpha").ownerAccountId, agentId: "alpha", conversationKind: "group" });
  expect(f.rooms.inputFor(run!)).toMatchObject({ message: "请看下这个 bug" });
  expect(run!.sender.subjectId).toBe(f.member.userId);
  expect(f.rooms.resolveSource(run!)).toEqual({ accountId: f.owner.userId, pluginIds: ["github"] });
  await f.say("@Beta 你来", f.owner);
  const after = f.intakes();
  expect(after).toHaveLength(2);
  expect(after.filter(row => row.agentId === "beta")).toHaveLength(1);
  expect(after.filter(row => row.agentId === "alpha")).toHaveLength(1);
  // An unknown handle is not a mention of an Agent either: the default answers.
  await f.say("@nobody 在吗", f.owner);
  expect(f.intakes().filter(row => row.agentId === "alpha")).toHaveLength(2);
  const chains = f.registry.chatDatabase().query("SELECT count(*) AS n FROM workbench_discussion_chain_runs WHERE relay=0").get() as { n: number };
  expect(chains.n).toBe(3);
});

test("a default-addressed run joins the chain like a mentioned one and its reply can still hand over to a peer", async () => {
  const f = await fixture();
  await f.setDefault(f.ref("Alpha"));
  await f.say("开始吧");
  const run = f.intakes()[0]!;
  f.rooms.relayReply(run.connectionId, run.conversationId, run.messageId, "我先答。@Beta 请补充。");
  expect(f.intakes().map(row => row.agentId).sort()).toEqual(["alpha", "beta"]);
  const rows = f.registry.chatDatabase().query("SELECT relay,count(*) AS n FROM workbench_discussion_chain_runs GROUP BY relay ORDER BY relay").all() as Array<{ relay: number; n: number }>;
  expect(rows).toEqual([{ relay: 0, n: 1 }, { relay: 1, n: 1 }]);
});

test("removing the Agent from the room clears the default, and it does not come back with the Agent", async () => {
  const f = await fixture();
  await f.setDefault(f.ref("Alpha"));
  await f.call(`/rooms/${f.room.roomId}/members`, { memberIds: [f.member.userId], agentRefs: [f.ref("Beta")] }, f.owner, "PUT");
  expect(f.stored()).toBeNull();
  expect(f.rooms.entries(f.owner.userId, "c")[0]!.defaultAgentRef).toBeNull();
  await f.call(`/rooms/${f.room.roomId}/members`, { memberIds: [f.member.userId], agentRefs: [f.ref("Alpha"), f.ref("Beta")] }, f.owner, "PUT");
  expect(f.rooms.entries(f.owner.userId, "c")[0]!.defaultAgentRef).toBeNull();
  await f.say("还有人吗");
  expect(f.intakes()).toHaveLength(0);
  // Keeping the Agent on the roster keeps the default.
  await f.setDefault(f.ref("Beta"));
  await f.call(`/rooms/${f.room.roomId}/members`, { memberIds: [], agentRefs: [f.ref("Beta")] }, f.owner, "PUT");
  expect(f.rooms.entries(f.owner.userId, "c")[0]!.defaultAgentRef).toEqual(f.ref("Beta"));
});

test("a default whose share is gone is not addressed, and the room reads as if none were set", async () => {
  const f = await fixture();
  await f.setDefault(f.ref("Alpha"));
  f.unshare("alpha");
  expect(f.rooms.entries(f.owner.userId, "c")[0]!.defaultAgentRef).toBeNull();
  await f.say("还有人吗");
  expect(f.intakes()).toHaveLength(0);
});

test("the column is added to a room table that predates it, once, whichever process gets there first", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-room-evolve-")), registry = Registry.open(join(root, "registry.db"));
  cleanup.push(() => { registry.close(); rmSync(root, { recursive: true, force: true }); });
  const db = registry.chatDatabase();
  db.exec(`CREATE TABLE workbench_discussion_rooms(room_id TEXT PRIMARY KEY, group_id TEXT NOT NULL, creator_id TEXT NOT NULL, title TEXT NOT NULL, members_json TEXT NOT NULL, agents_json TEXT NOT NULL)`);
  db.query("INSERT INTO workbench_discussion_rooms VALUES('r1','g1','u1','Old room','[]','[]')").run();
  const options = { registry, ledger: () => null, catalog: { rowsOf: () => [], get: () => null }, shareInGroup: () => null };
  new WorkbenchRooms(options as never); new WorkbenchRooms(options as never);
  const columns = (db.query("PRAGMA table_info(workbench_discussion_rooms)").all() as Array<{ name: string }>).map(row => row.name);
  expect(columns.filter(name => name === "default_agent_json")).toHaveLength(1);
  expect(db.query("SELECT title,default_agent_json FROM workbench_discussion_rooms WHERE room_id='r1'").get()).toEqual({ title: "Old room", default_agent_json: null });
});

test("a default-addressed run gets the choices of the room Group's share like a mention does", async () => {
  for (const choices of [{}, { knowledge: true }]) {
    const f = await fixture(choices);
    await f.setDefault(f.ref("Alpha"));
    await f.say("请看下这个 bug", f.member);
    const run = f.intakes()[0]!;
    const request = { agent: { ownerAccountId: run.agentOwnerId, agentId: run.agentId, revision: 2 }, source: { provider: "workbench" as const, connectionScope: run.connectionScope, conversationId: run.conversationId, messageId: run.messageId } };
    const delegation = { kind: "account_share" as const, installationId: run.installationId, requester: { subjectKind: "account" as const, subjectId: f.member.userId, displayName: "M" }, pluginIds: ["github"], shareRevision: 3 };
    expect(f.rooms.shareChoices(request, delegation)).toEqual({ knowledge: choices.knowledge === true, readTools: false });
  }
});

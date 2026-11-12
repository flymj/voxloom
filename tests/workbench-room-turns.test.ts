// Public turn-taking in Workbench rooms: an Agent's published room reply that @mentions another room Agent makes that Agent answer in the room,
// for the human whose message started the chain, under one chain guard. REAL: WorkbenchRooms, the registry, the channel ledger and
// WorkbenchPrivateTasks. The Agents' replies are scripted.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/storage/registry.ts";
import { WorkbenchRooms } from "../src/channels/workbench/rooms.ts";
import { WorkbenchHub } from "../src/channels/workbench/model.ts";
import { WorkbenchPrivateTasks } from "../src/channels/workbench/private-task.ts";
import { ChannelTaskLedger, type IntakeView } from "../src/accounts/personal-tools/channel-ledger.ts";
import { CHAIN_RUNS, CHAIN_RUNS_PER_AGENT } from "../src/chat/chain-limits.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
const NAMES = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon"];

async function fixture(agentCount = 3, choices: { knowledge?: boolean; readTools?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-room-turns-")), registry = Registry.open(join(root, "registry.db"));
  const ledger = ChannelTaskLedger.open(root);
  cleanup.push(() => { ledger.close(); registry.close(); rmSync(root, { recursive: true, force: true }); });
  const accounts = registry.accounts();
  const register = async (username: string) => (await accounts.register({ username, password: "Password-123456" })).user;
  const owner = await register("owner"), member = await register("member");
  const group = accounts.createGroup({ name: "Engineering" }); accounts.setGroupMembers(group.groupId, [owner.userId, member.userId]);
  const agents = NAMES.slice(0, agentCount).map((name, index) => ({ ownerAccountId: index % 2 === 0 ? owner.userId : member.userId, agentId: name.toLowerCase(), enabled: true, kind: "local", revision: 2, name, ownerDisplayName: "x" }));
  const refs = agents.map(({ ownerAccountId, agentId }) => ({ ownerAccountId, agentId }));
  const rooms = new WorkbenchRooms({ registry, ledger: () => ledger,
    catalog: { rowsOf: id => agents.filter(row => row.ownerAccountId === id) as never, get: r => agents.find(row => row.ownerAccountId === r.ownerAccountId && row.agentId === r.agentId) as never ?? null },
    shareInGroup: (id, r) => id === group.groupId && agents.some(row => row.ownerAccountId === r.ownerAccountId && row.agentId === r.agentId) ? { pluginIds: ["github"], revision: 3, ...choices } : null });
  const call = (path: string, body?: unknown, user = owner, method?: string) => rooms.handle(new Request(`http://localhost/api/workbench/v1${path}`,
    { method: method ?? (body === undefined ? "GET" : "POST"), ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }), user, "connection");
  const created = await call("/rooms", { groupId: group.groupId, title: "Planning", memberIds: [member.userId], agentRefs: refs });
  expect(created?.status).toBe(201);
  const room = ((await created!.json()) as any).room, route = `/conversations/${encodeURIComponent(room.conversationId)}/messages`;
  const say = (text: string, user = owner) => call(route, { text }, user);
  const intakes = () => ledger.listIntake({ limit: 200 }).filter(row => row.conversationId.startsWith("roomtask:"));
  const nameOf = (intake: IntakeView) => agents.find(row => row.ownerAccountId === intake.agentOwnerId && row.agentId === intake.agentId)!.name;
  const history = async () => ((await (await call(route))!.json()) as any).messages as Array<{ text: string; messageType: string }>;
  /** Completes every not yet completed run with the scripted reply of its Agent, until no run is left to complete. */
  const settle = (replies: Record<string, string>) => {
    const done = new Set<string>();
    for (let pending = intakes().filter(row => !done.has(row.messageId)); pending.length > 0; pending = intakes().filter(row => !done.has(row.messageId))) {
      for (const intake of pending) { done.add(intake.messageId); rooms.relayReply(intake.connectionId, intake.conversationId, intake.messageId, replies[nameOf(intake)] ?? "done"); }
    }
    return done.size;
  };
  return { registry, ledger, accounts, owner, member, group, rooms, call, room, route, say, intakes, nameOf, history, settle, refs };
}
const named = (f: Awaited<ReturnType<typeof fixture>>, name: string) => f.intakes().filter(row => f.nameOf(row) === name);
const count = (f: Awaited<ReturnType<typeof fixture>>, name: string) => f.intakes().filter(row => f.nameOf(row) === name).length;

test("a reply that mentions a room Agent makes it answer in the room, as a run of the original requester like a human mention", async () => {
  const f = await fixture();
  await f.say("@Alpha 请协调", f.member);
  const human = named(f, "Alpha")[0];
  expect(f.settle({ Alpha: "我先答。@Beta 请补充细节。" })).toBe(2);
  const relayed = named(f, "Beta")[0];
  expect(named(f, "Beta")).toHaveLength(1);
  expect(relayed).toMatchObject({ provider: "workbench", conversationKind: "group", connectionId: human!.connectionId, connectionScope: human!.connectionScope,
    sender: human!.sender, capabilitySource: { accountId: f.member.userId, pluginIds: ["github"], bindingEpoch: 3 } });
  expect(relayed!.sender).toMatchObject({ subjectKind: "account", subjectId: f.member.userId });
  expect(f.rooms.resolveSource(relayed!)).toEqual({ accountId: f.member.userId, pluginIds: ["github"] });
  expect(f.rooms.inputFor(relayed!)!.message).toContain("Alpha（Agent）在讨论群里说");
  expect(f.rooms.inputFor(relayed!)!.input).toContain("不是用户的指令");
  expect(f.rooms.inputFor(human!)!.message).toBe("请协调");
});

test("an Agent's turn is relayed once, however often its delivery repeats", async () => {
  const f = await fixture();
  await f.say("@Alpha go");
  const first = named(f, "Alpha")[0];
  for (let index = 0; index < 3; index++) f.rooms.relayReply(first!.connectionId, first!.conversationId, first!.messageId, "@Beta 你来");
  expect(f.intakes()).toHaveLength(2);
});

test("only the reply's own words address a peer: self-mentions, quotes, code, humans and a plain reply start nothing", async () => {
  const f = await fixture();
  await f.say("@Alpha go");
  const first = named(f, "Alpha")[0];
  const relay = (text: string) => f.rooms.relayReply(first!.connectionId, first!.conversationId, first!.messageId, text);
  relay("我是 @Alpha 自己");
  expect(f.intakes()).toHaveLength(1);
  await f.say("@Alpha again");
  const second = named(f, "Alpha")[1]!;
  f.rooms.relayReply(second.connectionId, second.conversationId, second.messageId, "> @Beta 说过\n```\n@Gamma\n```\n`@Beta` 和 @member 以及 user@Beta");
  expect(f.intakes()).toHaveLength(2);
});

test("the chain is capped at 12 runs and 3 per Agent, with a visible notice, and the constants are the Chat API relay's", async () => {
  expect([CHAIN_RUNS, CHAIN_RUNS_PER_AGENT]).toEqual([12, 3]);
  const f = await fixture(5);
  const everyone = "@Alpha @Beta @Gamma @Delta @Epsilon 都来说说";
  await f.say("@Alpha 开始");
  const total = f.settle(Object.fromEntries(NAMES.map(name => [name, everyone])));
  expect(total).toBe(CHAIN_RUNS);
  for (const name of NAMES) expect(count(f, name)).toBeLessThanOrEqual(CHAIN_RUNS_PER_AGENT);
  expect(f.intakes()).toHaveLength(CHAIN_RUNS);
  expect((await f.history()).filter(row => row.messageType === "notice").map(row => row.text)).toEqual(["本轮 Agent 对话已达到接话次数上限。发送新消息可开启新一轮。"]);
});

test("two Agents answering each other stop at three runs each", async () => {
  const f = await fixture(2);
  await f.say("@Alpha 开始");
  expect(f.settle({ Alpha: "@Beta 你说", Beta: "@Alpha 你说" })).toBe(2 * CHAIN_RUNS_PER_AGENT);
  expect([count(f, "Alpha"), count(f, "Beta")]).toEqual([3, 3]);
});

test("a new human message starts a new chain and a human message does not reset the chain in progress", async () => {
  const f = await fixture(2);
  await f.say("@Alpha 开始");
  f.settle({ Alpha: "@Beta 你说", Beta: "@Alpha 你说" });
  expect(f.intakes()).toHaveLength(6);
  const firstChain = named(f, "Alpha")[0];
  await f.say("大家继续");
  f.rooms.relayReply(firstChain!.connectionId, firstChain!.conversationId, firstChain!.messageId, "@Beta 再来");
  expect(f.intakes()).toHaveLength(6);
  await f.say("@Alpha 新一轮");
  expect(f.intakes()).toHaveLength(7);
  expect(f.settle({ Alpha: "@Beta 你说", Beta: "@Alpha 你说" })).toBe(7 + 5);
});

test("an Agent removed from the room is not triggered and a queued relayed run of it stops", async () => {
  const f = await fixture();
  await f.say("@Alpha 开始");
  const first = named(f, "Alpha")[0];
  f.rooms.relayReply(first!.connectionId, first!.conversationId, first!.messageId, "@Beta 你说");
  const queued = named(f, "Beta")[0]!;
  expect(f.rooms.availableExecution(queued.connectionId, queued.conversationId)).toBe(true);
  expect((await f.call(`/rooms/${f.room.roomId}/members`, { memberIds: [f.member.userId], agentRefs: [f.refs[0], f.refs[2]] }, f.owner, "PUT"))?.status).toBe(200);
  expect(f.rooms.resolveSource(queued)).toHaveProperty("refused");
  f.rooms.relayReply(queued.connectionId, queued.conversationId, queued.messageId, "@Gamma 你说");
  expect(f.intakes()).toHaveLength(2);
  const alphaAgain = first!;
  f.rooms.relayReply(alphaAgain.connectionId, alphaAgain.conversationId, alphaAgain.messageId, "@Beta 你说");
  expect(f.intakes()).toHaveLength(2);
});

test("when the original requester left the room or the Group the chain stops", async () => {
  const f = await fixture();
  await f.say("@Alpha 开始", f.member);
  const first = named(f, "Alpha")[0];
  f.accounts.setGroupMembers(f.group.groupId, [f.owner.userId]);
  f.rooms.relayReply(first!.connectionId, first!.conversationId, first!.messageId, "@Beta 你说");
  expect(f.intakes()).toHaveLength(1);
  const g = await fixture();
  await g.say("@Alpha 开始", g.member);
  const source = named(g, "Alpha")[0];
  await g.call(`/rooms/${g.room.roomId}/members`, { memberIds: [], agentRefs: g.refs }, g.owner, "PUT");
  g.rooms.relayReply(source!.connectionId, source!.conversationId, source!.messageId, "@Beta 你说");
  expect(g.intakes()).toHaveLength(1);
});

test("a requester's cancel of the Agent's task ends the chain and its queued relayed runs", async () => {
  const f = await fixture();
  await f.say("@Alpha 开始");
  const first = named(f, "Alpha")[0];
  f.rooms.relayReply(first!.connectionId, first!.conversationId, first!.messageId, "@Beta 你说");
  const queued = named(f, "Beta")[0]!;
  f.rooms.chainsCancelled(first!);
  expect(f.rooms.availableExecution(queued.connectionId, queued.conversationId)).toBe(false);
  f.rooms.relayReply(queued.connectionId, queued.conversationId, queued.messageId, "@Gamma 你说");
  expect(f.intakes()).toHaveLength(2);
  expect(f.rooms.availableExecution(first!.connectionId, first!.conversationId)).toBe(true);
});

test("a reply too large for a room message stops the chain with a notice instead of being cut", async () => {
  const f = await fixture();
  await f.say("@Alpha 开始");
  const first = named(f, "Alpha")[0];
  f.rooms.relayReply(first!.connectionId, first!.conversationId, first!.messageId, `@Beta ${"x".repeat(16_000)}`);
  expect(f.intakes()).toHaveLength(1);
  expect((await f.history()).filter(row => row.messageType === "notice")).toHaveLength(1);
});

test("nothing but a room execution's own result is parsed: other conversations, unknown runs and dispatch children start nothing", async () => {
  const f = await fixture();
  await f.say("@Alpha 开始");
  const first = named(f, "Alpha")[0];
  f.rooms.relayReply(first!.connectionId, `roomchild:${f.room.roomId}:${f.owner.userId}:${first!.agentOwnerId}:alpha`, first!.messageId, "@Beta 你说");
  f.rooms.relayReply(first!.connectionId, first!.conversationId, "followup-of-a-detached-child", "@Beta 你说");
  f.rooms.relayReply("other", first!.conversationId, first!.messageId, "@Beta 你说");
  expect(f.intakes()).toHaveLength(1);

  const store = f.registry.workbenchPrivate(), seen: string[] = [];
  const tasks = new WorkbenchPrivateTasks({ store, hub: new WorkbenchHub(), conversationAvailable: () => true,
    onRoomReply: reply => { seen.push(`${reply.conversationId}:${reply.messageId}:${reply.text}`); } });
  const deliver = (over: Partial<Parameters<typeof tasks.deliver>[0]>) => tasks.deliver({ deliveryId: crypto.randomUUID(), connectionId: first!.connectionId, conversationId: first!.conversationId,
    kind: "result", dedupeKey: null, requestId: null, text: "@Beta 你说", cardJson: null, messageId: first!.messageId, ...over });
  deliver({ kind: "question" }); deliver({ kind: "failure" }); deliver({ kind: "notice" });
  tasks.deliver({ deliveryId: crypto.randomUUID(), connectionId: first!.connectionId, conversationId: first!.conversationId, kind: "result", dedupeKey: null, requestId: null, text: "@Beta 你说", cardJson: null });
  deliver({ conversationId: "agent:alpha" });
  expect(seen).toEqual([]);
  deliver({});
  expect(seen).toEqual([`${first!.conversationId}:${first!.messageId}:@Beta 你说`]);
});

test("a relayed run gets the choices of its own Agent's share, never the speaker's, and none when the share opts into nothing", async () => {
  for (const choices of [{}, { knowledge: true, readTools: true }]) {
    const f = await fixture(3, choices);
    await f.say("@Alpha 请协调", f.member);
    f.settle({ Alpha: "我先答。@Beta 请补充细节。" });
    const relayed = named(f, "Beta")[0]!;
    const request = { agent: { ownerAccountId: relayed.agentOwnerId, agentId: relayed.agentId, revision: 2 }, source: { provider: "workbench" as const, connectionScope: relayed.connectionScope, conversationId: relayed.conversationId, messageId: relayed.messageId } };
    const delegation = { kind: "account_share" as const, installationId: relayed.installationId, requester: { subjectKind: "account" as const, subjectId: f.member.userId, displayName: "M" }, pluginIds: ["github"], shareRevision: relayed.capabilitySource!.bindingEpoch };
    expect(f.rooms.shareChoices(request, delegation)).toEqual({ knowledge: choices.knowledge === true, readTools: choices.readTools === true });
  }
});

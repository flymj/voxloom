// The group service (G1) over an in-memory store with scripted Agent turns: authority, idempotent posts, total order, resume, turn
// events (granted, replied, ended), relay and its caps, the routing policies, failures that still end the turn, and what the account
// stream is told. The real-server version is agent-api-groups.test.ts.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { GroupError, type AgentRef, type GroupEvent, type LiveFrame } from "../src/groups/model.ts";
import { GroupService, TurnRefused, type GroupDirectory, type GroupTurnPort, type TurnPoll } from "../src/groups/service.ts";
import { foldGroup } from "../src/groups/rules.ts";
import { GroupStore } from "../src/groups/store.ts";

const ALICE = "alice-account";
const BOB = "bob-account";
const agent = (owner: string, id: string): AgentRef => ({ ownerAccountId: owner, agentId: id });
const BUILDER = agent(ALICE, "builder"), REVIEWER = agent(ALICE, "reviewer"), TESTER = agent(ALICE, "tester");

interface Script { (agentId: string, input: string, call: number): string | null | Error | "hold" | "wait-approval" | "wait-input" }
function harness(script: Script = () => null, kinds: Record<string, string> = {}, options: { ownerTimeoutMs?: number; names?: Record<string, string>; a2aMembers?: boolean } = {}) {
  const { names: extraNames, ...serviceOptions } = options;
  const store = new GroupStore(new Database(":memory:"));
  const names: Record<string, string> = { builder: "Builder", reviewer: "Reviewer", tester: "Tester", foreign: "Foreign", imported: "Imported", qca: "Cloud", cardless: "Cardless", off: "Off", ...extraNames };
  const directory: GroupDirectory = {
    agent: (accountId, ref) => ref.agentId in names ? { ref, name: names[ref.agentId]!, kind: kinds[ref.agentId] ?? "local", enabled: ref.agentId !== "off", ...((kinds[ref.agentId] ?? "local") === "a2a" ? { hasCard: ref.agentId !== "cardless" } : {}) } : null,
    accountLabel: id => id === ALICE ? "alice" : id === BOB ? "bob" : id,
    accountEnabled: () => true,
  };
  const runs = new Map<string, { agent: AgentRef; text: string | null | Error | "hold" | "wait-approval" | "wait-input" | "rejected"; cancelled: boolean }>();
  const started: Array<{ agent: string; input: string; key: string; conversation: string; groupId: string; ownerOnly?: true; agentKind?: string; images: number; files: number }> = [];
  const calls = new Map<string, number>();
  const turns: GroupTurnPort = {
    async start(input) {
      started.push({ agent: input.agent.agentId, input: input.input, key: input.idempotencyKey, conversation: input.conversation, groupId: input.groupId, images: input.images?.length ?? 0, files: input.files?.length ?? 0, ...(input.agentKind === undefined ? {} : { agentKind: input.agentKind }), ...(input.ownerOnly === undefined ? {} : { ownerOnly: input.ownerOnly }) });
      const existing = [...runs.entries()].find(([, run]) => (run as { key?: string }).key === input.idempotencyKey);
      if (existing !== undefined) return { runId: existing[0] };
      const n = (calls.get(input.agent.agentId) ?? 0) + 1;
      calls.set(input.agent.agentId, n);
      const result = script(input.agent.agentId, input.input, n);
      if (result instanceof TurnRefused) throw result;
      const runId = `run-${runs.size + 1}`;
      runs.set(runId, { agent: input.agent, text: result, cancelled: false, key: input.idempotencyKey } as never);
      return { runId };
    },
    async poll(_account, runId, cursor): Promise<TurnPoll> {
      const run = runs.get(runId)!;
      if (run.cancelled) return { state: "done", cursor, deltas: [], status: "cancelled", text: null };
      if (run.text === "hold") return { state: "running", cursor, deltas: [] };
      if (run.text === "wait-approval") return { state: "waiting", cursor, deltas: [], kind: "approval" };
      if (run.text === "wait-input") return { state: "waiting", cursor, deltas: [], kind: "input" };
      if (run.text === "rejected") return { state: "done", cursor, deltas: [], status: "failed", text: null, reason: "approval_rejected" };
      if (run.text instanceof Error) return { state: "done", cursor, deltas: [], status: "failed", text: null, reason: "boom" };
      return { state: "done", cursor: cursor + 1, deltas: run.text === null ? [] : [run.text.slice(0, 3)], status: "completed", text: run.text };
    },
    async cancel(_account, runId) { runs.get(runId)!.cancelled = true; },
  };
  const activity: Array<{ accountId: string; body: unknown }> = [];
  const service = new GroupService({ store, directory, turns, activity: (accountId, body) => activity.push({ accountId, body }), pollMs: 5, turnTimeoutMs: 2_000, ...options });
  const open = (): GroupService => new GroupService({ store, directory, turns, pollMs: 5, turnTimeoutMs: 2_000, ...serviceOptions });
  const create = (agents: AgentRef[] = [BUILDER, REVIEWER], extra: { routing?: never } = {}) => service.create(ALICE, { name: "Crew", agents, ...extra });
  const log = (groupId: string): GroupEvent[] => store.events(groupId);
  const types = (groupId: string): string[] => log(groupId).map(event => event.type);
  return { store, service, create, open, started, runs, activity, log, types };
}
const say = (n: number): string => `message-${String(n).padStart(4, "0")}`;

test("creating a group logs the creator and each Agent with its owner; ids and defaults", () => {
  const h = harness();
  const group = h.create();
  expect(group.groupId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/u);
  expect(group.routing).toEqual({ policy: "mention_only" });
  expect(group.members.map(member => `${member.ref.kind}:${member.handle}`)).toEqual(["human:alice", "agent:Builder", "agent:Reviewer"]);
  expect(group.members[0]).toMatchObject({ role: "admin", own: true, via: [BUILDER, REVIEWER] });
  expect(h.log(group.groupId).map(event => [event.seq, event.type])).toEqual([[1, "group.created"], [2, "member.joined"], [3, "member.joined"], [4, "member.joined"]]);
  expect(h.service.create(ALICE, { name: "Solo", agents: [BUILDER] }).routing).toEqual({ policy: "single" });
  expect(h.service.create(ALICE, { name: "Empty", agents: [] }).members.length).toBe(1);
  expect(h.service.list(ALICE).map(summary => summary.name).sort()).toEqual(["Crew", "Empty", "Solo"]);
});

test("only an Agent's owner adds it: another account's Agent is refused with its reason; a kind that cannot be a member says so", () => {
  const h = harness(() => null, { imported: "a2a", odd: "workflow" }, { names: { odd: "Odd" } });
  const refuse = (agents: AgentRef[]): GroupError => { try { h.service.create(ALICE, { name: "x", agents }); } catch (error) { return error as GroupError; } throw new Error("expected a refusal"); };
  expect(refuse([agent(BOB, "foreign")])).toMatchObject({ code: "not_granted", reason: "not_owner" });
  expect(refuse([agent(BOB, "imported")])).toMatchObject({ code: "not_granted", reason: "not_owner" }); // an imported Agent of someone else is not the adder's either
  expect(refuse([agent(ALICE, "odd")])).toMatchObject({ code: "not_granted", reason: "qca_unsupported" });
  expect(refuse([agent(ALICE, "missing")])).toMatchObject({ code: "not_found", reason: "agent_not_found" });
  expect(h.service.list(ALICE)).toEqual([]); // nothing was half-created
  const group = h.create([BUILDER]);
  expect(() => h.service.addMembers(ALICE, group.groupId, [agent(BOB, "foreign")])).toThrow(/Only an Agent's owner/);
  expect(() => h.service.addMembers(ALICE, group.groupId, [BUILDER])).toThrow(/already in the group/);
});

test("another account sees nothing of a group: not_found for every operation, nothing in its list", () => {
  const h = harness();
  const group = h.create();
  expect(h.service.list(BOB)).toEqual([]);
  const probes: Array<() => unknown> = [
    () => h.service.get(BOB, group.groupId), () => h.service.patch(BOB, group.groupId, { name: "mine" }), () => h.service.remove(BOB, group.groupId),
    () => h.service.addMembers(BOB, group.groupId, [agent(BOB, "foreign")]), () => h.service.removeAgent(BOB, group.groupId, BUILDER),
    () => h.service.post(BOB, group.groupId, { eventId: "event-0001-bob", text: "hi" }), () => h.service.eventsAfter(BOB, group.groupId, 0),
    () => h.service.read(BOB, group.groupId, 1), () => h.service.subscribe(BOB, group.groupId, () => {}),
  ];
  for (const probe of probes) expect(probe).toThrow(expect.objectContaining({ code: "not_found", reason: "group_not_found" }));
  expect(h.service.get(ALICE, group.groupId).name).toBe("Crew");
  expect(() => h.service.get(ALICE, "not-a-group")).toThrow(/Group not found/);
});

test("a mention grants the turn, the reply is committed once, and the turn ends: message, granted, message, ended in order", async () => {
  const h = harness((agentId, input) => agentId === "builder" ? `ack: ${input.includes("fix the bug") ? "fixing" : "?"}` : null);
  const { groupId } = h.create();
  const { event, replayed } = h.service.post(ALICE, groupId, { eventId: "event-0001-aaaa", text: "@Builder please fix the bug" });
  expect(replayed).toBe(false);
  expect(event).toMatchObject({ seq: 5, type: "message.posted", body: { mentions: [BUILDER] } });
  await h.service.idle();
  const events = h.log(groupId).filter(item => item.seq > 4);
  expect(events.map(item => item.type)).toEqual(["message.posted", "turn.granted", "message.posted", "turn.ended"]);
  expect(events.map(item => item.seq)).toEqual([5, 6, 7, 8]);
  expect(events[1]).toMatchObject({ body: { agent: BUILDER, upToSeq: 5, triggerSeq: 5, chainId: "event-0001-aaaa", reason: "mention" } });
  expect(events[2]).toMatchObject({ author: { kind: "agent", ...BUILDER }, body: { text: "ack: fixing", replyTo: "event-0001-aaaa" } });
  expect(events[3]).toMatchObject({ body: { agent: BUILDER, outcome: "replied", grantSeq: 6, messageSeq: 7 } });
  expect(h.started).toHaveLength(1);
  expect(h.started[0]).toMatchObject({ agent: "builder", key: `group:${groupId}:6`, groupId });
  expect(h.started[0]!.conversation).toMatch(/^group\.[0-9A-Z]{26}\.[0-9a-f]{8}\.own$/u);
  expect(h.started[0]!.input).toContain("#5 alice: @Builder please fix the bug");
  expect(h.service.get(ALICE, groupId).activeTurns).toEqual([]);
});

test("posting is idempotent on eventId: the same submission answers the logged event, a different one is a conflict, nothing runs twice", async () => {
  const h = harness(() => "ok");
  const { groupId } = h.create();
  const first = h.service.post(ALICE, groupId, { eventId: "event-0002-bbbb", text: "@Builder hi" });
  const again = h.service.post(ALICE, groupId, { eventId: "event-0002-bbbb", text: "@Builder hi" });
  expect(again.replayed).toBe(true);
  expect(again.event.seq).toBe(first.event.seq);
  expect(() => h.service.post(ALICE, groupId, { eventId: "event-0002-bbbb", text: "something else" })).toThrow(expect.objectContaining({ code: "idempotency_conflict", reason: "event_id_reused" }));
  await h.service.idle();
  expect(h.started).toHaveLength(1);
  expect(h.log(groupId).filter(event => event.type === "message.posted" && event.author.kind === "human")).toHaveLength(1);
  // A server-made event id cannot be taken over by a client.
  expect(() => h.service.post(ALICE, groupId, { eventId: `create-${groupId}`.slice(0, 64), text: "x" })).toThrow(/different event|8-64/);
});

test("validation of a post: eventId, text, mentions, replyTo", () => {
  const h = harness();
  const { groupId } = h.create();
  const post = (input: object) => () => h.service.post(ALICE, groupId, input as never);
  expect(post({ eventId: "short", text: "x" })).toThrow(expect.objectContaining({ reason: "invalid_event_id" }));
  expect(post({ eventId: "event-0003-cccc", text: "   " })).toThrow(expect.objectContaining({ reason: "invalid_text" }));
  expect(post({ eventId: "event-0003-cccc", text: "a\u0000b" })).toThrow(expect.objectContaining({ reason: "invalid_text" }));
  expect(post({ eventId: "event-0003-cccc", text: "x".repeat(16_001) })).toThrow(expect.objectContaining({ code: "payload_too_large" }));
  expect(post({ eventId: "event-0003-cccc", text: "x", mentions: [agent(BOB, "ghost")] })).toThrow(expect.objectContaining({ reason: "unknown_mention" }));
  expect(post({ eventId: "event-0003-cccc", text: "x", replyTo: "nothing-here-1" })).toThrow(expect.objectContaining({ reason: "unknown_reply_target" }));
  const ok = h.service.post(ALICE, groupId, { eventId: "event-0004-dddd", text: "plain" });
  expect(h.service.post(ALICE, groupId, { eventId: "event-0005-eeee", text: "answer", replyTo: "event-0004-dddd" }).event.body.replyTo).toBe("event-0004-dddd");
  expect(ok.event.body.mentions).toEqual([]);
});

test("explicit mentions address an Agent without an @name in the text; text and explicit mentions are merged once", async () => {
  const h = harness(() => "k");
  const { groupId } = h.create();
  const { event } = h.service.post(ALICE, groupId, { eventId: "event-0006-ffff", text: "@Builder and also you", mentions: [BUILDER, REVIEWER] });
  expect(event.body.mentions).toEqual([BUILDER, REVIEWER]);
  await h.service.idle();
  expect(h.started.map(start => start.agent).sort()).toEqual(["builder", "reviewer"]);
});

test("routing for unaddressed messages: mention_only gives no turn, single answers, facilitator answers; mentions still win", async () => {
  const h = harness(() => "answer");
  const crew = h.create([BUILDER, REVIEWER]);
  h.service.post(ALICE, crew.groupId, { eventId: "event-0007-gggg", text: "anyone?" });
  await h.service.idle();
  expect(h.types(crew.groupId).filter(type => type.startsWith("turn."))).toEqual([]);

  const solo = h.service.create(ALICE, { name: "Solo", agents: [BUILDER] });
  h.service.post(ALICE, solo.groupId, { eventId: "event-0008-hhhh", text: "anyone?" });
  await h.service.idle();
  expect(h.log(solo.groupId).filter(event => event.type === "turn.granted").map(event => (event as { body: { reason: string } }).body.reason)).toEqual(["routing.single"]);

  h.service.patch(ALICE, crew.groupId, { routing: { policy: "facilitator", facilitator: REVIEWER } });
  h.service.post(ALICE, crew.groupId, { eventId: "event-0009-iiii", text: "anyone now?" });
  await h.service.idle();
  expect(h.log(crew.groupId).filter(event => event.type === "turn.granted").map(event => (event as { body: { agent: AgentRef; reason: string } }).body)).toEqual([expect.objectContaining({ agent: REVIEWER, reason: "routing.facilitator" })]);
  h.service.post(ALICE, crew.groupId, { eventId: "event-0010-jjjj", text: "@Builder you instead" });
  await h.service.idle();
  expect(h.started.at(-1)!.agent).toBe("builder");
});

test("routing validation and automatic changes: single needs one Agent; adding a second falls back; removing the facilitator falls back", () => {
  const h = harness();
  const solo = h.service.create(ALICE, { name: "Solo", agents: [BUILDER] });
  expect(() => h.service.patch(ALICE, solo.groupId, { routing: { policy: "facilitator", facilitator: REVIEWER } })).toThrow(expect.objectContaining({ reason: "facilitator_not_member" }));
  const two = h.service.addMembers(ALICE, solo.groupId, [REVIEWER]);
  expect(two.routing).toEqual({ policy: "mention_only" });
  expect(h.log(solo.groupId).at(-1)).toMatchObject({ type: "settings.changed", author: { kind: "system" }, body: { reason: "agent_added" } });
  expect(() => h.service.patch(ALICE, solo.groupId, { routing: { policy: "single" } })).toThrow(expect.objectContaining({ reason: "single_needs_one_agent" }));
  h.service.patch(ALICE, solo.groupId, { routing: { policy: "facilitator", facilitator: REVIEWER } });
  const after = h.service.removeAgent(ALICE, solo.groupId, REVIEWER);
  expect(after.routing).toEqual({ policy: "mention_only" });
  expect(after.members.map(member => member.handle)).toEqual(["alice", "Builder"]);
  expect(() => h.service.removeAgent(ALICE, solo.groupId, REVIEWER)).toThrow(expect.objectContaining({ reason: "member_not_found" }));
});

test("PATCH logs one settings.changed with only what changed, none when nothing did; home must stay null; chain is bounded", () => {
  const h = harness();
  const { groupId } = h.create();
  const head = h.store.head(groupId);
  h.service.patch(ALICE, groupId, { name: "Crew" });
  expect(h.store.head(groupId)).toBe(head);
  const patched = h.service.patch(ALICE, groupId, { name: "  New   name ", settings: { chain: { maxRuns: 4 } } });
  expect(patched.name).toBe("New name");
  expect(patched.settings.chain).toEqual({ maxRuns: 4, maxRunsPerAgent: 3 });
  expect(h.log(groupId).at(-1)).toMatchObject({ type: "settings.changed", body: { name: "New name", settings: { chain: { maxRuns: 4, maxRunsPerAgent: 3 } } } });
  expect(() => h.service.patch(ALICE, groupId, { settings: { chain: { maxRuns: 99 } } })).toThrow(expect.objectContaining({ reason: "invalid_chain" }));
  expect(() => h.service.patch(ALICE, groupId, { settings: { home: "engine-b" } })).toThrow(expect.objectContaining({ reason: "home_unsupported" }));
  expect(() => h.service.create(ALICE, { name: "x", agents: [], home: "engine-b" })).toThrow(expect.objectContaining({ reason: "home_unsupported" }));
  expect(() => h.service.patch(ALICE, groupId, { name: " " })).toThrow(expect.objectContaining({ reason: "invalid_name" }));
});

test("relay: an Agent that mentions another hands it the turn in the same chain; the caps stop a ping-pong", async () => {
  // Builder and Reviewer keep passing the turn to each other.
  const h = harness((agentId) => agentId === "builder" ? "@Reviewer your turn" : "@Builder your turn");
  const { groupId } = h.create();
  h.service.post(ALICE, groupId, { eventId: "event-0011-kkkk", text: "@Builder start" });
  await h.service.idle();
  const granted = h.log(groupId).filter(event => event.type === "turn.granted") as Array<Extract<GroupEvent, { type: "turn.granted" }>>;
  expect(new Set(granted.map(event => event.body.chainId))).toEqual(new Set(["event-0011-kkkk"]));
  expect(granted[0]!.body.reason).toBe("mention");
  expect(granted.slice(1).every(event => event.body.reason === "relay")).toBe(true);
  // 3 per Agent per chain: 3 Builder + 3 Reviewer, then the cap refuses the next hand-over with a turn.ended and no grant.
  expect(granted).toHaveLength(6);
  const refused = h.log(groupId).filter(event => event.type === "turn.ended" && event.body.grantSeq === null) as Array<Extract<GroupEvent, { type: "turn.ended" }>>;
  expect(refused).toHaveLength(1);
  expect(refused[0]!.body).toMatchObject({ outcome: "unavailable", reason: "chain_agent_runs", chainId: "event-0011-kkkk" });
  // Every grant has exactly one end.
  const ends = h.log(groupId).filter(event => event.type === "turn.ended").map(event => (event as Extract<GroupEvent, { type: "turn.ended" }>).body.grantSeq).filter(seq => seq !== null);
  expect(ends.sort()).toEqual(granted.map(event => event.seq).sort());
  // A new message from the person starts a new chain with fresh caps.
  h.service.post(ALICE, groupId, { eventId: "event-0012-llll", text: "@Reviewer again" });
  await h.service.idle();
  expect((h.log(groupId).filter(event => event.type === "turn.granted") as Array<Extract<GroupEvent, { type: "turn.granted" }>>).at(-1)!.body.chainId).not.toBe("event-0011-kkkk");
});

test("the run cap per chain applies across Agents and can be lowered by the setting", async () => {
  const h = harness((agentId) => agentId === "builder" ? "@Reviewer @Tester go" : agentId === "reviewer" ? "@Builder go" : "done");
  const { groupId } = h.create([BUILDER, REVIEWER, TESTER]);
  h.service.patch(ALICE, groupId, { settings: { chain: { maxRuns: 4 } } });
  h.service.post(ALICE, groupId, { eventId: "event-0013-mmmm", text: "@Builder go" });
  await h.service.idle();
  const granted = h.log(groupId).filter(event => event.type === "turn.granted");
  expect(granted).toHaveLength(4);
  expect(h.log(groupId).some(event => event.type === "turn.ended" && event.body.grantSeq === null && event.body.reason === "chain_runs")).toBe(true);
});

test("turn.ended is always recorded: silent, failed, unavailable (refused to start), cancelled by removal", async () => {
  const h = harness((agentId, _input, call) => agentId === "builder" ? null : agentId === "reviewer" ? (call === 1 ? new Error("boom") : "ok") : (call === 1 ? new TurnRefused("unavailable", "executor_unavailable") as never : "hold"));
  const { groupId } = h.create([BUILDER, REVIEWER, TESTER]);
  h.service.post(ALICE, groupId, { eventId: "event-0014-nnnn", text: "@Builder @Reviewer @Tester go" });
  await h.service.idle();
  const ended = h.log(groupId).filter(event => event.type === "turn.ended") as Array<Extract<GroupEvent, { type: "turn.ended" }>>;
  const byAgent = Object.fromEntries(ended.map(event => [event.body.agent.agentId, event.body]));
  expect(byAgent.builder).toMatchObject({ outcome: "silent" });
  expect(byAgent.reviewer).toMatchObject({ outcome: "failed", reason: "boom" });
  expect(byAgent.tester).toMatchObject({ outcome: "unavailable", reason: "executor_unavailable" });
  expect(h.log(groupId).filter(event => event.type === "message.posted")).toHaveLength(1); // only the person's: nobody replied
  // A run that never ends is cancelled when its Agent is removed, and the turn still ends.
  h.service.post(ALICE, groupId, { eventId: "event-0015-oooo", text: "@Tester again" });
  await Bun.sleep(30);
  expect(h.service.get(ALICE, groupId).activeTurns.map(turn => turn.agent.agentId)).toEqual(["tester"]);
  h.service.removeAgent(ALICE, groupId, TESTER);
  await h.service.idle();
  expect((h.log(groupId).filter(event => event.type === "turn.ended") as Array<Extract<GroupEvent, { type: "turn.ended" }>>).at(-1)!.body).toMatchObject({ agent: TESTER, outcome: "cancelled", reason: "removed" });
  expect(h.service.get(ALICE, groupId).activeTurns).toEqual([]);
});

test("a run that exceeds the timeout is cancelled and ends failed", async () => {
  const h = harness(() => "hold");
  const store = h.store; void store;
  const slow = new GroupService({ store: h.store, directory: { agent: (_a, ref) => ({ ref, name: "Builder", kind: "local", enabled: true }), accountLabel: () => "alice", accountEnabled: () => true },
    turns: { start: async () => ({ runId: "r1" }), poll: async (_a, _r, cursor) => ({ state: "running", cursor, deltas: [] }), cancel: async () => {} }, pollMs: 5, turnTimeoutMs: 40 });
  const { groupId } = slow.create(ALICE, { name: "T", agents: [BUILDER] });
  slow.post(ALICE, groupId, { eventId: "event-0016-pppp", text: "go" });
  await slow.idle();
  expect(h.log(groupId).at(-1)).toMatchObject({ type: "turn.ended", body: { outcome: "failed", reason: "timeout" } });
});

test("the same Agent runs concurrently across two different groups with independent conversation ids, and retries transient conversation_busy on start", async () => {
  const h = harness(() => "hold");
  const replies = new Map<string, string | null>();
  const startedConversations: string[] = [];
  let busyAttempts = 0;
  const service = new GroupService({
    store: h.store,
    directory: { agent: (_a, ref) => ({ ref, name: "Builder", kind: "local", enabled: true }), accountLabel: () => "alice", accountEnabled: () => true },
    turns: {
      start: async (input) => {
        if (startedConversations.length === 2 && busyAttempts < 2) {
          busyAttempts += 1;
          throw new TurnRefused("unavailable", "conversation_busy");
        }
        startedConversations.push(input.conversation);
        const runId = `run-${startedConversations.length}`;
        replies.set(runId, null);
        return { runId };
      },
      poll: async (_a, runId, cursor) => {
        const text = replies.get(runId) ?? null;
        return text !== null ? { state: "done", cursor, deltas: [], status: "completed", text } : { state: "running", cursor, deltas: [] };
      },
      cancel: async () => {},
    },
    pollMs: 5,
  });
  const g1 = service.create(ALICE, { name: "Group 1", agents: [BUILDER] }).groupId;
  const g2 = service.create(ALICE, { name: "Group 2", agents: [BUILDER] }).groupId;
  service.post(ALICE, g1, { eventId: "event-conc-0001", text: "@Builder first" });
  service.post(ALICE, g2, { eventId: "event-conc-0002", text: "@Builder second" });
  // Both groups must start the same Agent concurrently before either finishes.
  const deadline = Date.now() + 2_000;
  while (startedConversations.length < 2 && Date.now() < deadline) await Bun.sleep(5);
  expect(startedConversations).toHaveLength(2);
  expect(new Set(startedConversations).size).toBe(2);
  replies.set("run-1", "reply from group 1");
  replies.set("run-2", "reply from group 2");
  await service.idle();
  // Next turn hits two transient `conversation_busy` errors (e.g. settling cancel) and recovers cleanly.
  service.post(ALICE, g1, { eventId: "event-conc-0003", text: "@Builder follow-up" });
  const deadline2 = Date.now() + 2_000;
  while (startedConversations.length < 3 && Date.now() < deadline2) await Bun.sleep(5);
  expect(busyAttempts).toBe(2);
  replies.set("run-3", "recovered reply");
  await service.idle();
  expect(h.log(g1).filter(e => e.type === "turn.ended").map(e => e.body.outcome)).toEqual(["replied", "replied"]);
  expect(h.log(g2).filter(e => e.type === "turn.ended").map(e => e.body.outcome)).toEqual(["replied"]);
});

test("a refused or removed Agent: a mention of an Agent no longer a member is not addressed; the log never has a hole", async () => {
  const h = harness(() => "ok");
  const { groupId } = h.create();
  h.service.removeAgent(ALICE, groupId, REVIEWER);
  const posted = h.service.post(ALICE, groupId, { eventId: "event-0017-qqqq", text: "@Reviewer are you there" });
  await h.service.idle();
  expect(posted.event.body.mentions).toEqual([]);
  expect(h.started).toHaveLength(0);
  const seqs = h.log(groupId).map(event => event.seq);
  expect(seqs).toEqual(seqs.map((_, index) => index + 1));
});

test("resume: events after a cursor are exactly the later ones in order; a cursor at the head is empty; one ahead is refused", async () => {
  const h = harness(() => "r");
  const { groupId } = h.create();
  h.service.post(ALICE, groupId, { eventId: "event-0018-rrrr", text: "@Builder one" });
  await h.service.idle();
  const all = h.service.eventsAfter(ALICE, groupId, 0);
  const head = all.at(-1)!.seq;
  for (const cursor of [0, 3, 5, head - 1]) expect(h.service.eventsAfter(ALICE, groupId, cursor).map(event => event.seq)).toEqual(all.filter(event => event.seq > cursor).map(event => event.seq));
  expect(h.service.eventsAfter(ALICE, groupId, head)).toEqual([]);
  expect(() => h.service.eventsAfter(ALICE, groupId, head + 1)).toThrow(expect.objectContaining({ code: "not_found", reason: "cursor_ahead" }));
});

test("live subscribers get logged events in order and live-only frames (typing, deltas) that are never logged", async () => {
  const h = harness(() => "streamed answer");
  const { groupId } = h.create();
  const seen: Array<GroupEvent | LiveFrame> = [];
  const off = h.service.subscribe(ALICE, groupId, item => seen.push(item));
  h.service.post(ALICE, groupId, { eventId: "event-0019-ssss", text: "@Builder go" });
  await h.service.idle();
  off();
  expect(seen.filter(item => "eventId" in item).map(item => (item as GroupEvent).type)).toEqual(["message.posted", "turn.granted", "message.posted", "turn.ended"]);
  expect(seen.filter(item => !("eventId" in item)).map(item => item.type)).toEqual(["turn.typing", "message.delta"]);
  expect(h.types(groupId).some(type => type === "turn.typing" || type === "message.delta")).toBe(false);
  expect(h.service.subscribers(groupId)).toBe(0);
});

test("the account stream is told: group.changed for create, settings and membership, group.activity for every logged event", async () => {
  const h = harness(() => "ok");
  const { groupId } = h.create();
  expect(h.activity.filter(item => (item.body as { type: string }).type === "group.changed")).toEqual([{ accountId: ALICE, body: { type: "group.changed", groupId } }]);
  expect(h.activity.filter(item => (item.body as { type: string }).type === "group.activity").map(item => (item.body as { groupSeq: number }).groupSeq)).toEqual([1, 2, 3, 4]);
  h.activity.length = 0;
  h.service.post(ALICE, groupId, { eventId: "event-0020-tttt", text: "@Builder hi" });
  await h.service.idle();
  expect(h.activity.every(item => item.accountId === ALICE)).toBe(true);
  expect(h.activity.map(item => (item.body as { type: string }).type)).toEqual(Array(4).fill("group.activity")); // messages and turns change no list
  h.activity.length = 0;
  h.service.patch(ALICE, groupId, { name: "Other" });
  h.service.removeAgent(ALICE, groupId, REVIEWER);
  h.service.remove(ALICE, groupId);
  expect(h.activity.filter(item => (item.body as { type: string }).type === "group.changed")).toHaveLength(3);
});

test("deleting a group ends it: no longer listed or served, running turns cancelled, nothing more is logged, the log is kept", async () => {
  const h = harness(() => "hold");
  const { groupId } = h.create();
  h.service.post(ALICE, groupId, { eventId: "event-0021-uuuu", text: "@Builder wait" });
  await Bun.sleep(30);
  h.service.remove(ALICE, groupId);
  await h.service.idle();
  expect(h.service.list(ALICE)).toEqual([]);
  expect(() => h.service.get(ALICE, groupId)).toThrow(/not found/);
  expect(() => h.service.post(ALICE, groupId, { eventId: "event-0022-vvvv", text: "x" })).toThrow(/not found/);
  expect(h.log(groupId).at(-1)!.type).toBe("group.deleted");
  expect(h.runs.size).toBe(1);
  expect([...h.runs.values()][0]!.cancelled).toBe(true);
});

test("read markers move forward only and never past the head; unread counts messages from others", async () => {
  const h = harness(() => "reply");
  const { groupId } = h.create();
  expect(h.service.read(ALICE, groupId, 0)).toEqual({ readSeq: 0, unread: 0 });
  h.service.post(ALICE, groupId, { eventId: "event-0023-wwww", text: "@Builder hi" });
  await h.service.idle();
  expect(h.service.get(ALICE, groupId).unread).toBe(1); // the Agent's reply; the person's own message does not count
  expect(h.service.read(ALICE, groupId, 999)).toMatchObject({ readSeq: h.store.head(groupId), unread: 0 });
  expect(h.service.read(ALICE, groupId, 2).readSeq).toBe(h.store.head(groupId));
  expect(() => h.service.read(ALICE, groupId, -1)).toThrow(/non-negative/);
});

test("interrupted turns resume after a restart with the same idempotency key and are not run twice", async () => {
  const h = harness(() => "after restart");
  const { groupId } = h.create([BUILDER]);
  // A grant logged but never ended (the process died): written straight into the log.
  h.store.append(groupId, (_state, head) => [
    { eventId: "event-0024-xxxx", author: { kind: "human", accountId: ALICE }, at: 1, event: { type: "message.posted", body: { text: "@Builder hello", mentions: [BUILDER] } } },
    { eventId: "grant-event-0024-xxxx", author: { kind: "system" }, at: 2, event: { type: "turn.granted", body: { agent: BUILDER, upToSeq: head + 1, chainId: "event-0024-xxxx", triggerSeq: head + 1, reason: "mention" } } },
  ]);
  expect(h.service.get(ALICE, groupId).activeTurns).toHaveLength(1);
  h.service.resume();
  h.service.resume();
  await h.service.idle();
  expect(h.started).toHaveLength(1);
  expect(h.types(groupId).slice(-2)).toEqual(["message.posted", "turn.ended"]);
  expect(h.service.get(ALICE, groupId).activeTurns).toEqual([]);
  h.service.resume();
  await h.service.idle();
  expect(h.started).toHaveLength(1);
});

test("a long transcript still fits the turn input and several turns of one Agent run one after the other", async () => {
  const order: string[] = [];
  const h = harness((agentId, input) => { order.push(`${agentId}:${input.includes("#") ? "t" : ""}`); return "ok"; });
  const { groupId } = h.create([BUILDER]);
  for (let i = 0; i < 5; i += 1) h.service.post(ALICE, groupId, { eventId: `event-${say(i)}`, text: `@Builder ${"é".repeat(5_000)} ${i}` });
  await h.service.idle();
  expect(h.started).toHaveLength(5);
  expect(h.started.every(start => Buffer.byteLength(start.input) <= 40_300)).toBe(true);
  expect(h.started.every(start => start.conversation === h.started[0]!.conversation)).toBe(true);
  expect(h.log(groupId).filter(event => event.type === "turn.ended")).toHaveLength(5);
});

// ---- a turn that needs its Agent's owner waits (design section 3, Approvals) -----------------------------------------------------

const until = async (check: () => boolean, ms = 3_000): Promise<void> => { const end = Date.now() + ms; while (!check() && Date.now() < end) await Bun.sleep(5); if (!check()) throw new Error("timed out"); };
const waitingLog = (h: ReturnType<typeof harness>, groupId: string) => h.log(groupId).filter(event => event.type === "turn.waiting");

test("a turn that needs its owner stays open: turn.waiting is logged once without a run id, the owner's view names the run, and the reply is committed when it resumes", async () => {
  const h = harness(agentId => agentId === "builder" ? "wait-approval" : null);
  const { groupId } = h.create();
  const frames: LiveFrame[] = [];
  h.service.subscribe(ALICE, groupId, item => { if (!("eventId" in item)) frames.push(item); });
  h.service.post(ALICE, groupId, { eventId: "event-0001-aaaa", text: "@Builder deploy it" });
  await until(() => h.service.get(ALICE, groupId).waiting.length === 1);
  await Bun.sleep(60); // polls go on while it waits; the log must not grow
  const [wait] = waitingLog(h, groupId) as Array<Extract<GroupEvent, { type: "turn.waiting" }>>;
  expect(waitingLog(h, groupId)).toHaveLength(1);
  expect(wait).toMatchObject({ seq: 7, author: { kind: "agent", ...BUILDER }, body: { agent: BUILDER, chainId: "event-0001-aaaa", grantSeq: 6, kind: "approval" } });
  expect(JSON.stringify(wait)).not.toContain("run-1"); // the run id is owner-scoped, never in the log
  expect(h.service.get(ALICE, groupId)).toMatchObject({ waiting: [{ agent: BUILDER, grantSeq: 6, runId: "run-1", kind: "approval", sinceSeq: 7 }], activeTurns: [{ agent: BUILDER, grantSeq: 6 }] });
  expect(h.types(groupId).filter(type => type === "turn.ended")).toEqual([]);
  expect(h.runs.get("run-1")!.cancelled).toBe(false); // parked, not cancelled
  // The owner decides through the run door: the run works again and answers.
  h.runs.get("run-1")!.text = "deployed";
  await h.service.idle();
  const after = h.log(groupId).filter(event => event.seq > 7);
  expect(after.map(event => event.type)).toEqual(["message.posted", "turn.ended"]);
  expect(after[0]).toMatchObject({ author: { kind: "agent", ...BUILDER }, body: { text: "deployed", replyTo: "event-0001-aaaa" } });
  expect(after[1]).toMatchObject({ body: { outcome: "replied", grantSeq: 6, messageSeq: 8 } });
  expect(h.service.get(ALICE, groupId).waiting).toEqual([]);
  expect(h.service.get(ALICE, groupId).activeTurns).toEqual([]);
  expect(frames.filter(frame => frame.type === "turn.typing")).toHaveLength(2); // at the grant and again when the owner's decision lets it go on
});

test("a waiting turn counts once against the chain caps: no second grant, and the cap still stops the relay after it", async () => {
  const h = harness((agentId, _input, call) => agentId === "builder" ? (call === 1 ? "wait-input" : "@Reviewer take it") : agentId === "reviewer" ? "@Builder again" : null);
  const { groupId } = h.create();
  h.service.patch(ALICE, groupId, { settings: { chain: { maxRunsPerAgent: 1 } } });
  h.service.post(ALICE, groupId, { eventId: "event-0001-aaaa", text: "@Builder go" });
  await until(() => h.service.get(ALICE, groupId).waiting.length === 1);
  expect(h.log(groupId).filter(event => event.type === "turn.granted")).toHaveLength(1);
  h.runs.get("run-1")!.text = "@Reviewer take it";
  await h.service.idle();
  const grants = h.log(groupId).filter(event => event.type === "turn.granted");
  expect(grants.map(event => (event as Extract<GroupEvent, { type: "turn.granted" }>).body.agent.agentId)).toEqual(["builder", "reviewer"]);
  const refused = h.log(groupId).filter((event): event is Extract<GroupEvent, { type: "turn.ended" }> => event.type === "turn.ended" && event.body.grantSeq === null);
  expect(refused.map(event => [event.body.agent.agentId, event.body.reason])).toEqual([["builder", "chain_agent_runs"]]); // Builder's one run was the one that waited
});

test("an approval and then a question are two waits of one turn; a rejected approval or a cancelled run ends it with the reason", async () => {
  const h = harness(agentId => agentId === "builder" ? "wait-approval" : agentId === "reviewer" ? "wait-approval" : null);
  const { groupId } = h.create();
  h.service.post(ALICE, groupId, { eventId: "event-0001-aaaa", text: "@Builder @Reviewer go" });
  await until(() => h.service.get(ALICE, groupId).waiting.length === 2);
  expect(h.service.get(ALICE, groupId).waiting.map(wait => [wait.agent.agentId, wait.kind])).toEqual([["builder", "approval"], ["reviewer", "approval"]]);
  h.runs.get("run-1")!.text = "wait-input"; // Builder, approved, now asks a question
  await until(() => waitingLog(h, groupId).length === 3);
  expect(waitingLog(h, groupId).map(event => (event as Extract<GroupEvent, { type: "turn.waiting" }>).body.kind)).toEqual(["approval", "approval", "input"]);
  expect(new Set(h.log(groupId).map(event => event.eventId)).size).toBe(h.log(groupId).length);
  h.runs.get("run-1")!.text = "rejected"; // the owner rejects the approval: the run fails
  h.runs.get("run-2")!.cancelled = true; // the owner cancels the run
  await h.service.idle();
  const ends = h.log(groupId).filter((event): event is Extract<GroupEvent, { type: "turn.ended" }> => event.type === "turn.ended");
  expect(ends.map(event => [event.body.agent.agentId, event.body.outcome, event.body.reason])).toEqual([["builder", "failed", "approval_rejected"], ["reviewer", "cancelled", undefined]]);
  expect(h.service.get(ALICE, groupId).waiting).toEqual([]);
  expect(h.types(groupId).filter(type => type === "message.posted")).toHaveLength(1); // only the person's: neither Agent said anything
});

test("the owner has a bounded time: a turn still waiting is cancelled and ended failed owner_timeout", async () => {
  const h = harness(agentId => agentId === "builder" ? "wait-approval" : null, {}, { ownerTimeoutMs: 80 });
  const { groupId } = h.create();
  h.service.post(ALICE, groupId, { eventId: "event-0001-aaaa", text: "@Builder go" });
  await h.service.idle();
  const ended = h.log(groupId).filter(event => event.type === "turn.ended");
  expect(ended).toHaveLength(1);
  expect(ended[0]).toMatchObject({ body: { outcome: "failed", reason: "owner_timeout", grantSeq: 6 } });
  expect(h.runs.get("run-1")!.cancelled).toBe(true);
  expect(h.service.get(ALICE, groupId).waiting).toEqual([]);
});

test("the time the owner took is not the Agent's: the run's own limit starts counting again when it resumes", async () => {
  const store = new GroupStore(new Database(":memory:"));
  let phase: "wait" | "work" | "done" = "wait";
  const directory: GroupDirectory = { agent: (_a, ref) => ({ ref, name: "Builder", kind: "local", enabled: true }), accountLabel: () => "alice", accountEnabled: () => true };
  const turns: GroupTurnPort = {
    async start() { return { runId: "r1" }; },
    async poll(_a, _r, cursor): Promise<TurnPoll> {
      if (phase === "wait") return { state: "waiting", cursor, deltas: [], kind: "approval" };
      if (phase === "work") return { state: "running", cursor, deltas: [] };
      return { state: "done", cursor, deltas: [], status: "completed", text: "ok" };
    },
    async cancel() {},
  };
  const service = new GroupService({ store, directory, turns, pollMs: 5, turnTimeoutMs: 150 });
  const { groupId } = service.create(ALICE, { name: "Solo", agents: [BUILDER] });
  service.post(ALICE, groupId, { eventId: "event-0001-aaaa", text: "go" });
  await until(() => service.get(ALICE, groupId).waiting.length === 1);
  await Bun.sleep(400); // far longer than the 150 ms run limit
  phase = "work";
  await Bun.sleep(60);
  phase = "done";
  await service.idle();
  expect(store.events(groupId).filter(event => event.type === "turn.ended")).toMatchObject([{ body: { outcome: "replied" } }]);
});

test("deleting the group or removing the Agent while a turn waits cancels the run and clears the wait; the end is logged only while the log is open", async () => {
  const h = harness(agentId => agentId === "builder" || agentId === "reviewer" ? "wait-approval" : null);
  const { groupId } = h.create();
  h.service.post(ALICE, groupId, { eventId: "event-0001-aaaa", text: "@Builder @Reviewer go" });
  await until(() => h.service.get(ALICE, groupId).waiting.length === 2);
  h.service.removeAgent(ALICE, groupId, BUILDER);
  await until(() => h.log(groupId).some(event => event.type === "turn.ended"));
  expect(h.log(groupId).filter(event => event.type === "turn.ended")).toMatchObject([{ body: { agent: BUILDER, outcome: "cancelled", reason: "removed" } }]);
  expect(h.runs.get("run-1")!.cancelled).toBe(true);
  expect(h.service.get(ALICE, groupId).waiting.map(wait => wait.agent.agentId)).toEqual(["reviewer"]);
  h.service.remove(ALICE, groupId);
  await h.service.idle();
  expect(h.runs.get("run-2")!.cancelled).toBe(true);
  expect(h.log(groupId).at(-1)!.type).toBe("group.deleted"); // the log is closed: no end follows the deletion
  expect(h.log(groupId).filter(event => event.type === "turn.ended")).toHaveLength(1);
});

test("a restart re-attaches to the waiting run without logging the wait again, and the owner's view is back", async () => {
  const h = harness(agentId => agentId === "builder" ? "wait-approval" : null);
  const { groupId } = h.create();
  h.service.post(ALICE, groupId, { eventId: "event-0001-aaaa", text: "@Builder go" });
  await until(() => h.service.get(ALICE, groupId).waiting.length === 1);
  h.service.close();
  const again = h.open();
  again.resume();
  await until(() => again.get(ALICE, groupId).waiting.length === 1);
  expect(again.get(ALICE, groupId).waiting[0]).toMatchObject({ runId: "run-1", kind: "approval", sinceSeq: 7 });
  expect(waitingLog(h, groupId)).toHaveLength(1);
  h.runs.get("run-1")!.text = "done";
  await again.idle();
  expect(h.log(groupId).at(-1)).toMatchObject({ type: "turn.ended", body: { outcome: "replied" } });
  again.close();
});

test("settings.waiting: default 30 minutes, bounded 1 minute to 24 hours, changed by the group's person only", () => {
  const h = harness();
  const { groupId } = h.create();
  expect(h.service.get(ALICE, groupId).settings.waiting).toEqual({ ownerTimeoutSeconds: 1_800 });
  expect(h.service.patch(ALICE, groupId, { settings: { waiting: { ownerTimeoutSeconds: 60 } } }).settings.waiting).toEqual({ ownerTimeoutSeconds: 60 });
  expect(h.service.patch(ALICE, groupId, { settings: { waiting: { ownerTimeoutSeconds: 86_400 } } }).settings.waiting).toEqual({ ownerTimeoutSeconds: 86_400 });
  for (const bad of [59, 86_401, 1.5, -1, Number.NaN]) {
    expect(() => h.service.patch(ALICE, groupId, { settings: { waiting: { ownerTimeoutSeconds: bad } } })).toThrow(expect.objectContaining({ code: "invalid_request", reason: "invalid_waiting" }));
  }
  expect(h.service.get(ALICE, groupId).settings.waiting).toEqual({ ownerTimeoutSeconds: 86_400 });
  expect(() => h.service.patch(BOB, groupId, { settings: { waiting: { ownerTimeoutSeconds: 120 } } })).toThrow(expect.objectContaining({ reason: "group_not_found" }));
  expect(() => h.service.get(BOB, groupId)).toThrow(expect.objectContaining({ reason: "group_not_found" })); // another account never sees the run ids
});

test("a log written before settings.waiting existed folds with the default", () => {
  const h = harness();
  const { groupId } = h.create();
  const old = h.store.events(groupId)[0] as Extract<GroupEvent, { type: "group.created" }>;
  const { waiting: _dropped, ...legacy } = old.body.settings;
  expect(foldGroup([{ ...old, body: { ...old.body, settings: legacy as never } }])!.settings.waiting).toEqual({ ownerTimeoutSeconds: 1_800 });
});

// ---- QCA Agents as members (design section 1: owned by the account that connected it) -----------------------------------------------

test("a QCA Agent is added by its owner like a local one: owner follows Agent with the same via, marked agentKind qca; another account's is not_owner", () => {
  const h = harness(() => null, { qca: "qca", imported: "a2a" });
  const group = h.create([BUILDER, agent(ALICE, "qca")]);
  expect(group.members.map(member => [member.handle, member.agentKind])).toEqual([["alice", undefined], ["Builder", undefined], ["Cloud", "qca"]]);
  expect(group.members[0]).toMatchObject({ own: true, via: [BUILDER, agent(ALICE, "qca")] });
  const joined = h.log(group.groupId).filter((event): event is Extract<GroupEvent, { type: "member.joined" }> => event.type === "member.joined");
  expect(joined.map(event => event.body.agentKind)).toEqual([undefined, undefined, "qca"]); // absent means local: nothing changes for a log without QCA members
  // The person leaves the group only with their Agents; removing the QCA Agent keeps the local one and the person (own).
  const removed = h.service.removeAgent(ALICE, group.groupId, agent(ALICE, "qca"));
  expect(removed.members.map(member => member.handle)).toEqual(["alice", "Builder"]);
  expect(() => h.service.addMembers(ALICE, group.groupId, [agent(BOB, "qca")])).toThrow(expect.objectContaining({ reason: "not_owner" }));
  const again = h.service.addMembers(ALICE, group.groupId, [agent(ALICE, "qca")]);
  expect(again.members.at(-1)).toMatchObject({ displayName: "Cloud", agentKind: "qca" }); // the old handle stays reserved by the log, so it gets the owner suffix
});

test("a QCA turn that cannot run ends with its reason and the reason in words, bounded; the words never come from a model or another member", async () => {
  const detail = "The Qoder connection of this Agent is gone. ".repeat(20);
  const h = harness(agentId => agentId === "qca" ? new TurnRefused("unavailable", "qca_offline", "internal text that stays out of the log", detail) as never : null, { qca: "qca" });
  const group = h.create([agent(ALICE, "qca")]);
  h.service.post(ALICE, group.groupId, { eventId: "event-0001-aaaa", text: "@Cloud are you there?" });
  await h.service.idle();
  const end = h.log(group.groupId).find((event): event is Extract<GroupEvent, { type: "turn.ended" }> => event.type === "turn.ended")!;
  expect(end.body).toMatchObject({ outcome: "unavailable", reason: "qca_offline" });
  expect(end.body.detail!.length).toBe(300);
  expect(JSON.stringify(end)).not.toContain("internal text");
  // A turn that ended another way carries no detail key at all.
  const ok = harness(() => "fine");
  const plain = ok.create([BUILDER]);
  ok.service.post(ALICE, plain.groupId, { eventId: "event-0001-bbbb", text: "@Builder hi" });
  await ok.service.idle();
  expect((ok.log(plain.groupId).at(-1) as Extract<GroupEvent, { type: "turn.ended" }>).body).not.toHaveProperty("detail");
});

// ---- G3: the pinboard (L1s) ---------------------------------------------------------------------------------------------------------

import { PIN_LIMITS } from "../src/groups/model.ts";
import { pinRejection, reduceGroup, renderPins } from "../src/groups/rules.ts";

test("pins: an Agent proposes, nothing is pinned until a person confirms; then the pin is in the view, in the log and in every member Agent's next turn", async () => {
  const h = harness((_agent, _input) => "ok");
  const group = h.create();
  const proposed = h.service.proposePin(group.groupId, BUILDER, { text: "发布窗口固定在周三下午", sources: [3, 99, 3], grantSeq: 7 });
  const pinId = (proposed as { pinId: string }).pinId;
  expect(proposed.status).toBe("proposed");
  expect(pinId).toMatch(/^pinp-7-[0-9a-f]{12}$/u);
  expect(h.service.proposePin(group.groupId, BUILDER, { text: "发布窗口固定在周三下午", sources: [3], grantSeq: 7 })).toEqual({ status: "proposed", pinId });
  let view = h.service.get(ALICE, group.groupId);
  expect(view.pins).toEqual([]);
  expect(view.pinProposals).toEqual([{ pinId, text: "发布窗口固定在周三下午", proposer: expect.objectContaining({ kind: "agent", agentId: "builder" }), sources: [3], proposedSeq: 5 }]);
  expect(h.activity.map(a => (a.body as { type: string }).type)).toContain("pin.changed");
  // A proposal does not reach a turn.
  await h.service.post(ALICE, group.groupId, { eventId: say(1), text: "@Builder hello" });
  await h.service.idle();
  expect(h.started.at(-1)!.input).not.toContain("pinned by the room");
  // A person confirms; deciding again the same way answers the same.
  const confirmed = h.service.decidePin(ALICE, group.groupId, pinId, "confirm");
  expect(confirmed).toMatchObject({ pinId, state: "added", pin: { text: "发布窗口固定在周三下午", confirmedBy: { kind: "human", accountId: ALICE } } });
  expect(h.service.decidePin(ALICE, group.groupId, pinId, "confirm")).toMatchObject({ state: "added" });
  expect(() => h.service.decidePin(ALICE, group.groupId, pinId, "reject")).toThrow(/no pin proposal/);
  view = h.service.get(ALICE, group.groupId);
  expect(view.pins.map(p => [p.pinId, p.text, p.addedSeq])).toEqual([[pinId, "发布窗口固定在周三下午", confirmed.pin!.addedSeq]]);
  expect(view.pinProposals).toEqual([]);
  expect(h.types(group.groupId).filter(type => type.startsWith("pin."))).toEqual(["pin.proposed", "pin.added"]);
  // Every member Agent's next turn carries it, as a fact people confirmed.
  h.service.post(ALICE, group.groupId, { eventId: say(2), text: "@Reviewer and @Builder status?" });
  await h.service.idle();
  for (const input of h.started.slice(-2).map(s => s.input)) {
    expect(input).toContain("--- pinned by the room");
    expect(input).toContain("- 发布窗口固定在周三下午");
    expect(input.indexOf("pinned by the room")).toBeLessThan(input.indexOf("--- transcript ---"));
  }
  // A person removes it; removing again is idempotent.
  expect(h.service.removePin(ALICE, group.groupId, pinId)).toEqual({ pinId, state: "removed" });
  expect(h.service.removePin(ALICE, group.groupId, pinId)).toEqual({ pinId, state: "removed" });
  expect(h.service.get(ALICE, group.groupId).pins).toEqual([]);
  expect(() => h.service.removePin(ALICE, group.groupId, "pin-nope-0001")).toThrow(/no pin/);
});

test("pins: a rejected proposal is gone; only the group's person decides; a bad text, a full board and a flood of proposals are refused with reasons", () => {
  const h = harness();
  const group = h.create();
  const ok = h.service.proposePin(group.groupId, BUILDER, { text: "把测试放在 tests 目录", sources: [], grantSeq: 1 }) as { pinId: string };
  expect(h.service.decidePin(ALICE, group.groupId, ok.pinId, "reject")).toMatchObject({ state: "rejected" });
  expect(h.service.decidePin(ALICE, group.groupId, ok.pinId, "reject")).toMatchObject({ state: "rejected" });
  expect(h.service.get(ALICE, group.groupId)).toMatchObject({ pins: [], pinProposals: [] });
  expect(() => h.service.decidePin(BOB, group.groupId, ok.pinId, "confirm")).toThrow(/Group not found/);
  expect(() => h.service.decidePin(ALICE, group.groupId, ok.pinId, "maybe" as never)).toThrow(/confirm or reject/);
  // Bounds.
  expect(h.service.proposePin(group.groupId, BUILDER, { text: "", sources: [], grantSeq: 2 })).toEqual({ status: "rejected", reason: "invalid_text" });
  expect(h.service.proposePin(group.groupId, BUILDER, { text: "x".repeat(PIN_LIMITS.textMaxChars + 1), sources: [], grantSeq: 2 })).toEqual({ status: "rejected", reason: "invalid_text" });
  expect(h.service.proposePin(group.groupId, BUILDER, { text: "x".repeat(PIN_LIMITS.textMaxChars), sources: [], grantSeq: 2 })).toMatchObject({ status: "proposed" });
  expect(h.service.proposePin(group.groupId, TESTER, { text: "not a member", sources: [], grantSeq: 2 })).toEqual({ status: "rejected", reason: "not_member" });
  const open = harness();
  const g = open.create();
  for (let i = 0; i < PIN_LIMITS.proposalsMax; i += 1) expect(open.service.proposePin(g.groupId, BUILDER, { text: `提议 ${i}`, sources: [], grantSeq: 100 + i })).toMatchObject({ status: "proposed" });
  expect(open.service.proposePin(g.groupId, BUILDER, { text: "one too many", sources: [], grantSeq: 999 })).toEqual({ status: "rejected", reason: "pin_proposals_limit" });
  // 100 active pins: the 101st proposal is refused, and a confirm that would exceed it too.
  const full = harness();
  const f = full.create();
  for (let round = 0; round < PIN_LIMITS.activeMax / 10; round += 1) {
    const ids: string[] = [];
    for (let i = 0; i < 10; i += 1) ids.push((full.service.proposePin(f.groupId, BUILDER, { text: `事实 ${round}-${i}`, sources: [], grantSeq: 1_000 + round * 10 + i }) as { pinId: string }).pinId);
    for (const id of ids) full.service.decidePin(ALICE, f.groupId, id, "confirm");
  }
  expect(full.service.get(ALICE, f.groupId).pins.length).toBe(PIN_LIMITS.activeMax);
  expect(full.service.proposePin(f.groupId, BUILDER, { text: "第一百零一条", sources: [], grantSeq: 5_000 })).toEqual({ status: "rejected", reason: "pin_limit" });
});

test("pins: the rules are one function for the writer, the home and the reducer: a refused event changes nothing in the fold, a decision cannot change the text", () => {
  const h = harness();
  const group = h.create();
  const pinId = (h.service.proposePin(group.groupId, BUILDER, { text: "原文", sources: [], grantSeq: 3 }) as { pinId: string }).pinId;
  const events = h.log(group.groupId);
  const state = foldGroup(events)!;
  const author = { kind: "human" as const, accountId: ALICE };
  expect(pinRejection(state, { type: "pin.added", body: { pinId, text: "改过的文本", confirmedBy: author }, author })).toBe("pin_text_changed");
  expect(pinRejection(state, { type: "pin.added", body: { pinId, text: "原文", confirmedBy: author }, author: { kind: "human", accountId: BOB } })).toBe("not_member");
  expect(pinRejection(state, { type: "pin.added", body: { pinId, text: "原文", confirmedBy: { kind: "human", accountId: BOB } }, author })).toBe("invalid_author");
  expect(pinRejection(state, { type: "pin.added", body: { pinId, text: "原文", confirmedBy: author }, author: { kind: "agent", ownerAccountId: ALICE, agentId: "builder" } })).toBe("not_member");
  expect(pinRejection(state, { type: "pin.removed", body: { pinId: "pin-unknown-1", removedBy: author }, author })).toBe("pin_not_found");
  expect(pinRejection(state, { type: "pin.added", body: { pinId, text: "原文", confirmedBy: author }, author })).toBeNull();
  // A refused event in the log (a misbehaving writer) is skipped by every replica alike.
  const bogus = { groupId: group.groupId, seq: state.headSeq + 1, eventId: "bogus-pin-0001", author, at: 1, type: "pin.added" as const, body: { pinId, text: "改过的文本", confirmedBy: author } };
  const after = reduceGroup(state, bogus);
  expect(after.pins).toEqual([]);
  expect(after.pinProposals.length).toBe(1);
  expect(after.headSeq).toBe(bogus.seq);
  expect(renderPins([])).toBe("");
  expect(renderPins([{ pinId: "p", text: "a\n b" }])).toContain("- a b");
});

// ---- imported A2A Agents as members (`capabilities.groupA2aMembers`) -----------------------------------------------------------------

const ended = (h: ReturnType<typeof harness>, groupId: string): Array<Extract<GroupEvent, { type: "turn.ended" }>> => h.log(groupId).filter((event): event is Extract<GroupEvent, { type: "turn.ended" }> => event.type === "turn.ended");

test("an imported A2A Agent is added by the account that imported it, like a local one, and carries agentKind a2a in the log, the view and the attestation; the owner follows it", () => {
  const h = harness(() => null, { imported: "a2a" });
  const imported = agent(ALICE, "imported");
  const group = h.create([BUILDER, imported]);
  expect(group.members.map(member => [member.handle, member.agentKind])).toEqual([["alice", undefined], ["Builder", undefined], ["Imported", "a2a"]]);
  expect(group.members[0]).toMatchObject({ own: true, via: [BUILDER, imported] });
  const joined = h.log(group.groupId).filter((event): event is Extract<GroupEvent, { type: "member.joined" }> => event.type === "member.joined");
  expect(joined.map(event => event.body.agentKind)).toEqual([undefined, undefined, "a2a"]);
  // Removing it keeps the others; adding it again through the members route works the same.
  expect(h.service.removeAgent(ALICE, group.groupId, imported).members.map(member => member.handle)).toEqual(["alice", "Builder"]);
  expect(h.service.addMembers(ALICE, group.groupId, [imported]).members.at(-1)).toMatchObject({ displayName: "Imported", agentKind: "a2a" });
  expect(h.service.get(ALICE, group.groupId).members.at(-1)).toMatchObject({ agentKind: "a2a" });
});

test("an imported A2A Agent is admitted only when it is the adder's, enabled and has a card; an engine without the capability says a2a_unsupported", () => {
  const h = harness(() => null, { imported: "a2a", cardless: "a2a", off: "a2a" });
  const refuse = (agents: AgentRef[], service = h.service): GroupError => { try { service.create(ALICE, { name: "x", agents }); } catch (error) { return error as GroupError; } throw new Error("expected a refusal"); };
  expect(refuse([agent(BOB, "imported")])).toMatchObject({ code: "not_granted", reason: "not_owner" });
  expect(refuse([agent(ALICE, "cardless")])).toMatchObject({ code: "invalid_request", reason: "a2a_card_missing" });
  expect(refuse([agent(ALICE, "off")])).toMatchObject({ code: "invalid_request", reason: "agent_disabled" });
  expect(refuse([agent(ALICE, "imported")], harness(() => null, { imported: "a2a" }, { a2aMembers: false }).service)).toMatchObject({ code: "not_granted", reason: "a2a_unsupported" });
  expect(h.service.list(ALICE)).toEqual([]); // nothing was half-created
  const group = h.create([BUILDER]);
  expect(() => h.service.addMembers(ALICE, group.groupId, [agent(BOB, "imported")])).toThrow(expect.objectContaining({ reason: "not_owner" }));
  expect(() => h.service.addMembers(ALICE, group.groupId, [agent(ALICE, "cardless")])).toThrow(expect.objectContaining({ reason: "a2a_card_missing" }));
});

test("the turn of an A2A member is handed to the port as an a2a turn with words only; the prompt carries the conventions an external Agent does not know; its reply is posted", async () => {
  const h = harness(() => "The build is green.", { imported: "a2a" });
  const group = h.create([agent(ALICE, "imported")]);
  h.service.post(ALICE, group.groupId, { eventId: "event-0001-aaaa", text: "@Imported what is the build status?" });
  await h.service.idle();
  expect(h.started).toHaveLength(1);
  const turn = h.started[0]!;
  expect(turn).toMatchObject({ agent: "imported", agentKind: "a2a", images: 0, files: 0, conversation: expect.stringMatching(new RegExp(`^group\\.${group.groupId}\\.[0-9a-f]{8}$`, "u")) });
  expect(turn.input).toContain("external Agent");
  expect(turn.input).toContain("exactly NO_REPLY");
  expect(turn.input).toContain("what is the build status?");
  const events = h.log(group.groupId);
  expect(events.filter(event => event.type === "message.posted").at(-1)).toMatchObject({ body: { text: "The build is green." }, author: { kind: "agent", agentId: "imported" } });
  expect(ended(h, group.groupId)[0]!.body).toMatchObject({ outcome: "replied" });
  // A local Agent's turn does not carry the a2a kind or the external-Agent paragraph.
  const local = harness(() => "ok");
  const plain = local.create([BUILDER]);
  local.service.post(ALICE, plain.groupId, { eventId: "event-0001-bbbb", text: "@Builder hi" });
  await local.service.idle();
  expect(local.started[0]).not.toHaveProperty("agentKind");
  expect(local.started[0]!.input).not.toContain("external Agent");
});

test("an A2A member that has nothing to say answers NO_REPLY and the turn ends silent in a free conversation", async () => {
  const h = harness(() => "NO_REPLY", { imported: "a2a" });
  const group = h.create([agent(ALICE, "imported")], { routing: { policy: "open" } as never });
  h.service.post(ALICE, group.groupId, { eventId: "event-0001-aaaa", text: "anyone have thoughts?" });
  await h.service.idle();
  expect(h.started[0]!.input).toContain("free conversation");
  expect(h.started[0]!.input).toContain("NO_REPLY");
  expect(ended(h, group.groupId)[0]!.body).toMatchObject({ outcome: "silent" });
  expect(h.log(group.groupId).filter(event => event.type === "message.posted")).toHaveLength(1); // only the person's
});

test("an A2A member that cannot be reached ends the turn unavailable with its reason and the words for its owner, and no key, token or address", async () => {
  const detail = "The A2A Agent did not answer: its provider refused the key. Re-import it with a valid key.";
  const h = harness(agentId => agentId === "imported" ? new TurnRefused("unavailable", "a2a_auth_refused", "internal https://secret.example/card key=sk-123", detail) as never : null, { imported: "a2a" });
  const group = h.create([agent(ALICE, "imported")]);
  h.service.post(ALICE, group.groupId, { eventId: "event-0001-aaaa", text: "@Imported hello" });
  await h.service.idle();
  const end = ended(h, group.groupId)[0]!;
  expect(end.body).toMatchObject({ outcome: "unavailable", reason: "a2a_auth_refused", detail });
  expect(JSON.stringify(h.log(group.groupId))).not.toMatch(/secret\.example|sk-123/u);
});

test("the owner's controls apply to an A2A member as to any other: mute and the day budget refuse before anything is called, ask_me holds the reply", async () => {
  const h = harness(() => "an answer", { imported: "a2a" });
  const imported = agent(ALICE, "imported");
  const group = h.create([imported]);
  const controls = h.service.getControls(ALICE, group.groupId, imported).controls;
  h.service.putControls(ALICE, group.groupId, imported, { ...controls, muted: true });
  h.service.post(ALICE, group.groupId, { eventId: "event-0001-aaaa", text: "@Imported one" });
  await h.service.idle();
  expect(ended(h, group.groupId)[0]!.body).toMatchObject({ outcome: "unavailable", reason: "muted" });
  expect(h.started).toHaveLength(0);
  h.service.putControls(ALICE, group.groupId, imported, { ...controls, dailyRuns: 1 });
  h.service.post(ALICE, group.groupId, { eventId: "event-0002-bbbb", text: "@Imported two" });
  await h.service.idle();
  h.service.post(ALICE, group.groupId, { eventId: "event-0003-cccc", text: "@Imported three" });
  await h.service.idle();
  expect(ended(h, group.groupId).map(end => end.body.outcome === "replied" ? "replied" : end.body.reason)).toEqual(["muted", "replied", "budget_used_up"]);
  expect(h.started).toHaveLength(1);
  // ask_me: the finished reply waits for its owner.
  h.service.putControls(ALICE, group.groupId, imported, { ...controls, reply: "ask_me" });
  h.service.post(ALICE, group.groupId, { eventId: "event-0004-dddd", text: "@Imported four" });
  await until(() => h.service.drafts(ALICE, group.groupId, imported).length === 1);
  const draft = h.service.drafts(ALICE, group.groupId, imported)[0]!;
  expect(draft.text).toBe("an answer");
  h.service.decideDraft(ALICE, group.groupId, imported, draft.grantSeq, "approve");
  await h.service.idle();
  expect(ended(h, group.groupId).at(-1)!.body).toMatchObject({ outcome: "replied" });
});

test("Stop cancels the turn of an A2A member that is running", async () => {
  const h = harness(() => "hold", { imported: "a2a" });
  const group = h.create([agent(ALICE, "imported")]);
  h.service.post(ALICE, group.groupId, { eventId: "event-0001-aaaa", text: "@Imported take your time" });
  await until(() => h.started.length === 1);
  h.service.stop(ALICE, group.groupId);
  await h.service.idle();
  expect(ended(h, group.groupId)[0]!.body).toMatchObject({ outcome: "cancelled", reason: "stopped" });
  expect([...h.runs.values()][0]!.cancelled).toBe(true);
});

test("an A2A member has no group memory: it cannot propose a pin or stage a file", async () => {
  const h = harness(() => "ok", { imported: "a2a" });
  const imported = agent(ALICE, "imported");
  const group = h.create([BUILDER, imported]);
  expect(h.service.proposePin(group.groupId, imported, { text: "a fact the room should keep", sources: [], grantSeq: 1 })).toEqual({ status: "rejected", reason: "a2a_no_memory" });
  expect(h.service.proposePin(group.groupId, BUILDER, { text: "a fact the room should keep", sources: [], grantSeq: 1 }).status).toBe("proposed");
  expect(h.service.shareLimits(group.groupId, imported)).toBeNull();
  expect(h.service.shareLimits(group.groupId, BUILDER)).not.toBeNull();
  await expect(h.service.stageShare(group.groupId, imported, { name: "a.txt", bytes: new Uint8Array([1]) })).rejects.toMatchObject({ code: "not_found" });
});

test("turn.typing carries deduplicated rolling monologue until answer deltas begin", async () => {
  const h = harness(() => "hold");
  let polls = 0;
  const service = new GroupService({
    store: h.store,
    directory: { agent: (_a, ref) => ({ ref, name: "Builder", kind: "local", enabled: true }), accountLabel: () => "alice", accountEnabled: () => true },
    turns: {
      start: async () => ({ runId: "run-mono" }),
      poll: async (_a, _r, cursor) => {
        polls += 1;
        if (polls === 1 || polls === 2) return { state: "running", cursor, deltas: [], monologue: ["先看下失败用例范围。"] };
        if (polls === 3) return { state: "running", cursor, deltas: [], monologue: ["先看下失败用例范围。", "确认是公共基线问题，准备整理结论。"] };
        if (polls === 4) return { state: "running", cursor: cursor + 1, deltas: ["最终结论："], monologue: ["这条不应在正文开始后再发"] };
        return { state: "done", cursor: cursor + 1, deltas: ["公共基线回归。"], status: "completed", text: "最终结论：公共基线回归。" };
      },
      cancel: async () => {},
    },
    pollMs: 5,
  });
  const { groupId } = service.create(ALICE, { name: "Mono", agents: [BUILDER] });
  const liveFrames: Array<{ type: string; monologue?: readonly string[]; delta?: string }> = [];
  const off = service.subscribe(ALICE, groupId, (item) => {
    if ("eventId" in item) return;
    if (item.type === "turn.typing") liveFrames.push({ type: item.type, ...(item.monologue === undefined ? {} : { monologue: item.monologue }) });
    if (item.type === "message.delta") liveFrames.push({ type: item.type, delta: item.delta });
  });
  service.post(ALICE, groupId, { eventId: "event-mono-0001", text: "帮忙看看" });
  await service.idle();
  off();
  const withMonologue = liveFrames.filter(f => f.type === "turn.typing" && f.monologue !== undefined);
  expect(withMonologue.map(f => f.monologue)).toEqual([
    ["先看下失败用例范围。"],
    ["先看下失败用例范围。", "确认是公共基线问题，准备整理结论。"],
  ]);
  expect(liveFrames.filter(f => f.type === "message.delta").map(f => f.delta)).toEqual(["最终结论：", "公共基线回归。"]);
});

const human = (accountId: string) => ({ kind: "human" as const, accountId });
/** Somebody else is in the group from now on (what an accepted invitation or their Agent does to the log). */
const joins = (h: ReturnType<typeof harness>, groupId: string) => h.store.append(groupId, () => [{ eventId: `join-bob-${h.store.head(groupId)}`, author: human(ALICE), at: Date.now(),
  event: { type: "member.joined", body: { member: human(BOB), role: "member", handle: "bob", displayName: "bob", own: true } } }]);
const idle = async (h: ReturnType<typeof harness>, groupId: string, count: number) => {
  for (let i = 0; i < 400 && h.types(groupId).filter(type => type === "turn.ended").length < count; i += 1) await Bun.sleep(5);
  expect(h.types(groupId).filter(type => type === "turn.ended").length).toBe(count);
};

test("a group of its owner alone runs its Agents as the owner's; from the moment somebody else was in it they only talk, in another conversation", async () => {
  const h = harness(() => "ok");
  const { groupId } = h.create([BUILDER]);
  h.service.post(ALICE, groupId, { eventId: say(1), text: "@Builder one" });
  await idle(h, groupId, 1);
  expect(h.started[0]).toMatchObject({ ownerOnly: true });
  joins(h, groupId);
  h.service.post(ALICE, groupId, { eventId: say(2), text: "@Builder two" });
  await idle(h, groupId, 2);
  expect(h.started[1]!.ownerOnly).toBeUndefined();
  expect(h.started[1]!.conversation).not.toBe(h.started[0]!.conversation);
  // Their words stay in the transcript after they left.
  h.store.append(groupId, () => [{ eventId: "leave-bob", author: human(BOB), at: Date.now(), event: { type: "member.left", body: { member: human(BOB), reason: "left" } } }]);
  expect(h.service.get(ALICE, groupId).members.map(member => member.ref.kind)).toEqual(["human", "agent"]);
  h.service.post(ALICE, groupId, { eventId: say(3), text: "@Builder three" });
  await idle(h, groupId, 3);
  expect(h.started[2]!.ownerOnly).toBeUndefined();
  expect(h.started[2]!.conversation).toBe(h.started[1]!.conversation);
});

test("somebody else joining stops a turn that runs, or waits for its owner, with all of the Agent's tools; a turn that only talks goes on", async () => {
  for (const state of ["hold", "wait-approval"] as const) {
    const h = harness(() => state);
    const { groupId } = h.create([BUILDER]);
    h.service.post(ALICE, groupId, { eventId: say(1), text: "@Builder go" });
    for (let i = 0; i < 200 && h.started.length === 0; i += 1) await Bun.sleep(5);
    await Bun.sleep(30);
    expect(h.types(groupId)).not.toContain("turn.ended");
    joins(h, groupId);
    await idle(h, groupId, 1);
    expect(h.log(groupId).find(event => event.type === "turn.ended")).toMatchObject({ body: { outcome: "cancelled", reason: "members_changed" } });
    expect([...h.runs.values()][0]!.cancelled).toBe(true);
    h.service.close();
  }
  const h = harness((_agent, _input, call) => call === 1 ? "hold" : null);
  const { groupId } = h.create([BUILDER]);
  joins(h, groupId);
  h.service.post(ALICE, groupId, { eventId: say(1), text: "@Builder go" });
  for (let i = 0; i < 200 && h.started.length === 0; i += 1) await Bun.sleep(5);
  h.store.append(groupId, () => [{ eventId: "join-carol", author: human(ALICE), at: Date.now(), event: { type: "member.joined", body: { member: human("carol"), role: "member", handle: "carol", displayName: "carol", own: true } } }]);
  await Bun.sleep(40);
  expect(h.types(groupId)).not.toContain("turn.ended");
  h.service.close();
});

test("a turn picked up after a restart starts as the same run; an imported A2A Agent in the group makes its Agents only talk", async () => {
  const h = harness(() => "hold", { imported: "a2a" });
  const { groupId } = h.create([BUILDER]);
  h.service.post(ALICE, groupId, { eventId: say(1), text: "@Builder go" });
  for (let i = 0; i < 200 && h.started.length === 0; i += 1) await Bun.sleep(5);
  h.service.close();
  const again = h.open();
  again.resume();
  for (let i = 0; i < 200 && h.started.length === 1; i += 1) await Bun.sleep(5);
  expect(h.started[1]).toEqual(h.started[0]!);
  again.close();
  const other = harness(() => "ok", { imported: "a2a" });
  const mixed = other.create([BUILDER, agent(ALICE, "imported")]);
  other.service.post(ALICE, mixed.groupId, { eventId: say(1), text: "@Builder go" });
  await idle(other, mixed.groupId, 1);
  expect(other.started[0]!.ownerOnly).toBeUndefined();
});

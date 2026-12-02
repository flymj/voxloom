// The pure rules of the group chat (G1): reducer, owner follows Agent, handles, routing, chain caps, transcript window.
import { expect, test } from "bun:test";
import { admitTurn, cascadeOfRemoving, checkRouting, clampChain, defaultRouting, foldGroup, groupConversationId, grantsOfChain, handleBase, handlesOf, mentionsInText, openGrants, planAddAgents, renderTurnInput, reserveHandle, reduceGroup, routeMessage, routingAfterMembership } from "../src/groups/rules.ts";
import { DEFAULT_SETTINGS, GroupError, type AgentRef, type GroupEvent, type GroupEventBody, type GroupState, type HumanRef, type MemberRef } from "../src/groups/model.ts";

const ALICE: HumanRef = { kind: "human", accountId: "alice" };
const BOB: HumanRef = { kind: "human", accountId: "bob" };
const A: AgentRef = { ownerAccountId: "alice", agentId: "builder" };
const B: AgentRef = { ownerAccountId: "alice", agentId: "reviewer" };
const C: AgentRef = { ownerAccountId: "bob", agentId: "tester" };

/** Builds a log by appending bodies with consecutive seqs. */
function log(...bodies: Array<GroupEventBody & { author?: GroupEvent["author"]; eventId?: string }>): GroupEvent[] {
  return bodies.map((body, index) => ({ groupId: "G".repeat(26), seq: index + 1, eventId: body.eventId ?? `event-${index + 1}-xxxx`, author: body.author ?? ALICE, at: 1000 + index, ...body } as GroupEvent));
}
const created = (routing = { policy: "mention_only" as const }): GroupEventBody => ({ type: "group.created", body: { name: "Crew", routing, settings: DEFAULT_SETTINGS(), creator: ALICE } });
const aliceJoined: GroupEventBody = { type: "member.joined", body: { member: ALICE, role: "admin", handle: "alice", displayName: "alice", own: true } };
const agentJoined = (ref: AgentRef, handle: string, owner: HumanRef = ALICE, extra: object = {}): GroupEventBody => ({ type: "member.joined", body: { member: { kind: "agent", ...ref }, role: "member", handle, displayName: handle, ownerOf: owner, ...extra } });
const stateOf = (...bodies: Array<GroupEventBody>): GroupState => foldGroup(log(...bodies))!;
const keys = (state: GroupState) => state.members.map(member => member.handle);

test("owner follows Agent: adding an Agent adds its owner as a human member via that Agent", () => {
  const state = stateOf(created(), aliceJoined, agentJoined(C, "tester", BOB, { ownerHandle: "bob", ownerDisplayName: "bob" }));
  expect(keys(state)).toEqual(["alice", "bob", "tester"]);
  const bob = state.members.find(member => member.handle === "bob")!;
  expect(bob).toMatchObject({ ref: BOB, own: false, role: "member", via: [C] });
});

test("the owner leaves when their last via Agent leaves; a second Agent keeps them; an own-right member stays", () => {
  const C2: AgentRef = { ownerAccountId: "bob", agentId: "second" };
  const two = stateOf(created(), aliceJoined, agentJoined(C, "tester", BOB, { ownerHandle: "bob" }), agentJoined(C2, "second", BOB));
  expect(two.members.find(member => member.handle === "bob")!.via).toEqual([C, C2]);
  expect(cascadeOfRemoving(two, C)).toEqual([]);
  const one = reduceGroup(two, log(...[] as never[])[0] ?? { groupId: two.groupId, seq: two.headSeq + 1, eventId: "rm-1-xxxxxx", author: ALICE, at: 5, type: "member.removed", body: { member: { kind: "agent", ...C }, by: ALICE, cascade: [] } });
  expect(keys(one)).toEqual(["alice", "bob", "second"]);
  expect(cascadeOfRemoving(one, C2)).toEqual([BOB]);
  const none = reduceGroup(one, { groupId: one.groupId, seq: one.headSeq + 1, eventId: "rm-2-xxxxxx", author: ALICE, at: 6, type: "member.removed", body: { member: { kind: "agent", ...C2 }, by: ALICE, cascade: [BOB] } });
  expect(keys(none)).toEqual(["alice"]);
  // Added in their own right as well: stays after the Agent is gone.
  const own = stateOf(created(), aliceJoined, agentJoined(C, "tester", BOB, { ownerHandle: "bob" }), { type: "member.joined", body: { member: BOB, role: "member", handle: "bob", displayName: "bob", own: true } });
  expect(own.members.find(member => member.handle === "bob")).toMatchObject({ own: true, via: [C] });
  expect(cascadeOfRemoving(own, C)).toEqual([]);
  const stays = reduceGroup(own, { groupId: own.groupId, seq: own.headSeq + 1, eventId: "rm-3-xxxxxx", author: ALICE, at: 7, type: "member.removed", body: { member: { kind: "agent", ...C }, by: ALICE, cascade: [] } });
  expect(keys(stays)).toEqual(["alice", "bob"]);
});

test("a person leaving takes their Agents with them; the creator with own Agents keeps via", () => {
  const state = stateOf(created(), aliceJoined, agentJoined(A, "Builder"), agentJoined(C, "tester", BOB, { ownerHandle: "bob" }));
  expect(state.members.find(member => member.ref.kind === "human" && member.ref.accountId === "alice")).toMatchObject({ own: true, via: [A] });
  const after = reduceGroup(state, { groupId: state.groupId, seq: state.headSeq + 1, eventId: "left-1-xxxxx", author: BOB, at: 9, type: "member.left", body: { member: BOB, reason: "left" } });
  expect(keys(after)).toEqual(["alice", "Builder"]);
});

test("the reducer refuses a hole, a repeat and an event before the group exists", () => {
  const state = stateOf(created(), aliceJoined);
  expect(() => reduceGroup(state, { groupId: state.groupId, seq: 9, eventId: "x-xxxxxxxx", author: ALICE, at: 1, type: "group.deleted", body: { by: ALICE } })).toThrow(/seq 9 after 2/);
  expect(() => reduceGroup(state, { groupId: state.groupId, seq: 3, eventId: "x-xxxxxxxx", author: ALICE, at: 1, type: "group.created", body: { name: "x", routing: { policy: "mention_only" }, settings: DEFAULT_SETTINGS(), creator: ALICE } })).toThrow(/twice/);
  expect(() => reduceGroup(null, { groupId: "g", seq: 1, eventId: "x-xxxxxxxx", author: ALICE, at: 1, type: "group.deleted", body: { by: ALICE } })).toThrow(/before group.created/);
});

test("settings.changed applies name, routing and chain; deletion marks the group", () => {
  let state = stateOf(created(), aliceJoined, agentJoined(A, "Builder"));
  state = reduceGroup(state, { groupId: state.groupId, seq: 4, eventId: "set-1-xxxxx", author: ALICE, at: 1, type: "settings.changed", body: { name: "Renamed", routing: { policy: "single" }, settings: { chain: { maxRuns: 5, maxRunsPerAgent: 1 } } } });
  expect(state).toMatchObject({ name: "Renamed", routing: { policy: "single" }, settings: { chain: { maxRuns: 5, maxRunsPerAgent: 1 }, home: null } });
  state = reduceGroup(state, { groupId: state.groupId, seq: 5, eventId: "del-1-xxxxx", author: ALICE, at: 2, type: "group.deleted", body: { by: ALICE } });
  expect(state.deleted).toBe(true);
});

test("handles are unique: name, then name (owner), then a counter; sanitised; old handles stay reserved", () => {
  expect(reserveHandle(new Set(), "Builder")).toBe("Builder");
  expect(reserveHandle(new Set(["Builder"]), "Builder", "Bob")).toBe("Builder (Bob)");
  expect(reserveHandle(new Set(["Builder", "Builder (Bob)"]), "Builder", "Bob")).toBe("Builder (Bob) #2");
  expect(handleBase("  Code\n@Reviewer\t ", "Agent")).toBe("Code Reviewer");
  expect(handleBase("@@", "Agent")).toBe("Agent");
  expect(Array.from(handleBase("x".repeat(200), "Agent")).length).toBe(64);
  const state = stateOf(created(), aliceJoined, agentJoined(A, "Builder"));
  const plans = planAddAgents(state, new Set(handlesOf(log(created(), aliceJoined, agentJoined(A, "Builder"))).values()), [{ ref: C, name: "Builder", ownerLabel: "bob" }]);
  expect(plans[0]).toMatchObject({ handle: "Builder (bob)", ownerHandle: "bob" });
});

test("planAddAgents refuses a duplicate and a full group, and lists an owner once for two Agents", () => {
  const state = stateOf(created(), aliceJoined, agentJoined(A, "Builder"));
  expect(() => planAddAgents(state, new Set(["alice", "Builder"]), [{ ref: A, name: "Builder", ownerLabel: "alice" }])).toThrow(GroupError);
  const C2: AgentRef = { ownerAccountId: "bob", agentId: "second" };
  const plans = planAddAgents(state, new Set(["alice", "Builder"]), [{ ref: C, name: "T1", ownerLabel: "bob" }, { ref: C2, name: "T2", ownerLabel: "bob" }]);
  expect(plans.map(plan => plan.ownerHandle)).toEqual(["bob", undefined]);
  const many = Array.from({ length: 40 }, (_, index) => ({ ref: { ownerAccountId: "alice", agentId: `a${index}` }, name: `N${index}`, ownerLabel: "alice" }));
  try { planAddAgents(state, new Set(), many); throw new Error("expected a refusal"); } catch (error) { expect((error as GroupError).reason).toBe("member_limit"); }
});

test("mentions use exact member names (longest first, code spans ignored); only Agents are addressed", () => {
  const state = stateOf(created(), aliceJoined, agentJoined(A, "Builder"), agentJoined(B, "Builder Pro"));
  expect(mentionsInText(state, "@Builder Pro please look")).toEqual([B]);
  expect(mentionsInText(state, "@Builder, and @Builder Pro")).toEqual([A, B]);
  expect(mentionsInText(state, "`@Builder` in code, @alice is a person")).toEqual([]);
  expect(mentionsInText(state, "mail@Builder.example")).toEqual([]);
});

test("routing: mentions win; unaddressed follows the policy; an Agent's message without a mention ends the chain", () => {
  const two = stateOf(created(), aliceJoined, agentJoined(A, "Builder"), agentJoined(B, "Reviewer"));
  expect(routeMessage(two, ALICE, [A])).toEqual([{ agent: A, reason: "mention" }]);
  expect(routeMessage(two, ALICE, [])).toEqual([]); // mention_only
  expect(routeMessage(two, { kind: "agent", ...A }, [B])).toEqual([{ agent: B, reason: "relay" }]);
  expect(routeMessage(two, { kind: "agent", ...A }, [A])).toEqual([]); // never a turn on its own message
  expect(routeMessage(two, { kind: "agent", ...A }, [])).toEqual([]);
  expect(routeMessage(two, ALICE, [{ ownerAccountId: "nobody", agentId: "x" }])).toEqual([]); // a non-member is not addressed
  expect(routeMessage(two, ALICE, [A, A, B]).map(target => target.agent)).toEqual([A, B]);
  const facilitated = reduceGroup(two, { groupId: two.groupId, seq: 5, eventId: "set-1-xxxxx", author: ALICE, at: 1, type: "settings.changed", body: { routing: { policy: "facilitator", facilitator: B } } });
  expect(routeMessage(facilitated, ALICE, [])).toEqual([{ agent: B, reason: "routing.facilitator" }]);
  expect(routeMessage(facilitated, ALICE, [A])).toEqual([{ agent: A, reason: "mention" }]);
  expect(routeMessage(facilitated, { kind: "agent", ...A }, [])).toEqual([]);
  const single = stateOf(created({ policy: "single" } as never), aliceJoined, agentJoined(A, "Builder"));
  expect(routeMessage(single, ALICE, [])).toEqual([{ agent: A, reason: "routing.single" }]);
});

test("routing validation and the automatic fallback when the Agents change", () => {
  expect(defaultRouting(0)).toEqual({ policy: "mention_only" });
  expect(defaultRouting(1)).toEqual({ policy: "single" });
  expect(defaultRouting(3)).toEqual({ policy: "mention_only" });
  expect(() => checkRouting({ policy: "single" }, [A, B])).toThrow(/exactly one/);
  expect(() => checkRouting({ policy: "single" }, [A])).not.toThrow();
  expect(() => checkRouting({ policy: "facilitator" }, [A])).toThrow(/must name/);
  expect(() => checkRouting({ policy: "facilitator", facilitator: C }, [A])).toThrow(/must be an Agent of the group/);
  expect(() => checkRouting({ policy: "mention_only", facilitator: A }, [A])).toThrow(/only for the facilitator/);
  expect(routingAfterMembership({ policy: "single" }, [A, B])).toEqual({ routing: { policy: "mention_only" }, reason: "agent_added" });
  expect(routingAfterMembership({ policy: "single" }, [A])).toBeNull();
  expect(routingAfterMembership({ policy: "facilitator", facilitator: B }, [A])).toEqual({ routing: { policy: "mention_only" }, reason: "facilitator_removed" });
  expect(routingAfterMembership({ policy: "mention_only" }, [])).toBeNull();
});

test("chain caps: 12 runs per chain and 3 per Agent by default, lowered by the setting, never raised past the shared maxima", () => {
  const settings = DEFAULT_SETTINGS();
  expect(admitTurn(settings, [A, A], A)).toBe("ok");
  expect(admitTurn(settings, [A, A, A], A)).toBe("chain_agent_runs");
  expect(admitTurn(settings, [A, A, A], B)).toBe("ok");
  const full = Array.from({ length: 12 }, (_, index) => ({ ownerAccountId: "alice", agentId: `a${index % 4}` }));
  expect(admitTurn(settings, full, { ownerAccountId: "alice", agentId: "fresh" })).toBe("chain_runs");
  expect(admitTurn({ ...settings, chain: { maxRuns: 2, maxRunsPerAgent: 1 } }, [A, B], C)).toBe("chain_runs");
  expect(clampChain({ maxRuns: 500, maxRunsPerAgent: 99 })).toEqual({ maxRuns: 12, maxRunsPerAgent: 3 });
  expect(clampChain({ maxRuns: 0, maxRunsPerAgent: -4 })).toEqual({ maxRuns: 1, maxRunsPerAgent: 1 });
  expect(clampChain(undefined)).toEqual({ maxRuns: 12, maxRunsPerAgent: 3 });
});

test("grants of a chain and the grants still open", () => {
  const events = log(created(), aliceJoined, agentJoined(A, "Builder"),
    { type: "message.posted", body: { text: "hi", mentions: [A] } },
    { type: "turn.granted", body: { agent: A, upToSeq: 4, chainId: "c1", triggerSeq: 4, reason: "mention" } },
    { type: "turn.granted", body: { agent: A, upToSeq: 4, chainId: "c2", triggerSeq: 4, reason: "mention" } },
    { type: "turn.ended", body: { agent: A, outcome: "silent", chainId: "c1", grantSeq: 5, triggerSeq: 4 } });
  expect(grantsOfChain(events, "c1")).toEqual([A]);
  expect(openGrants(events).map(grant => grant.seq)).toEqual([6]);
});

test("the transcript window keeps the newest messages within the budget, says what it left out, and always keeps the trigger", () => {
  const body = (text: string): GroupEventBody => ({ type: "message.posted", body: { text, mentions: [] } });
  const events = log(created(), aliceJoined, agentJoined(A, "Builder"), ...Array.from({ length: 30 }, (_, index) => body(`message number ${index} ${"x".repeat(200)}`)));
  const state = foldGroup(events)!;
  const input = renderTurnInput({ state, events, agent: A, triggerSeq: 33, upToSeq: 33, maxBytes: 2_500 });
  expect(Buffer.byteLength(input)).toBeLessThanOrEqual(2_500 + 200);
  expect(input).toContain("#33 alice");
  expect(input).not.toContain("#4 alice");
  expect(input).toMatch(/\[\d+ earlier messages not shown\]/);
  expect(input).toContain('You are "Builder"');
  expect(input).toContain("NO_REPLY");
  // Only what was visible at the grant: a later message is not in the window.
  const earlier = renderTurnInput({ state, events, agent: A, triggerSeq: 10, upToSeq: 10 });
  expect(earlier).not.toContain("#11 ");
  // A trigger larger than the whole budget is clipped, not dropped.
  const huge = log(created(), aliceJoined, agentJoined(A, "Builder"), body("y".repeat(20_000)));
  const clipped = renderTurnInput({ state: foldGroup(huge)!, events: huge, agent: A, triggerSeq: 4, upToSeq: 4, maxBytes: 3_000 });
  expect(clipped).toContain("[clipped]");
  expect(Buffer.byteLength(clipped)).toBeLessThan(4_000);
});

test("the transcript window also respects the executor's 20000 UTF-16 code-unit message limit", () => {
  const body = (text: string): GroupEventBody => ({ type: "message.posted", body: { text, mentions: [] } });
  // ASCII-heavy room: 24 messages of ~1500 ASCII chars fit the 40000-byte window budget (~36KB)
  // but are ~36k code units — over the executor's limit. The unit budget must bind instead.
  const events = log(created(), aliceJoined, agentJoined(A, "Builder"), ...Array.from({ length: 24 }, (_, index) => body(`message ${index} ${"z".repeat(1500)}`)));
  const state = foldGroup(events)!;
  const input = renderTurnInput({ state, events, agent: A, triggerSeq: 27, upToSeq: 27 });
  expect(input.length).toBeLessThanOrEqual(20_000);
  expect(input).toContain("#27 alice");
  expect(input).toMatch(/\[\d+ earlier messages not shown\]/);
  // A trigger alone over the unit limit is clipped, not dropped, even though it fits the byte budget.
  const huge = log(created(), aliceJoined, agentJoined(A, "Builder"), body("w".repeat(25_000)));
  const clipped = renderTurnInput({ state: foldGroup(huge)!, events: huge, agent: A, triggerSeq: 4, upToSeq: 4 });
  expect(clipped).toContain("[clipped]");
  expect(clipped.length).toBeLessThanOrEqual(20_000);
});

test("an Agent's conversation id is group.<id>.<digest>, valid as an Agent API conversation and different per Agent", () => {
  const id = groupConversationId("0123456789ABCDEFGHJKMNPQRS", A);
  expect(id).toMatch(/^group\.[A-Za-z0-9_-]{26}\.[0-9a-f]{8}$/u);
  expect(id.length).toBeLessThanOrEqual(64);
  expect(groupConversationId("0123456789ABCDEFGHJKMNPQRS", B)).not.toBe(id);
  expect(groupConversationId("0123456789ABCDEFGHJKMNPQRS", A)).toBe(id);
});

test("MemberRef helpers do not confuse a person and an Agent with the same id", () => {
  const state = stateOf(created(), aliceJoined, agentJoined({ ownerAccountId: "alice", agentId: "alice" }, "alice agent"));
  expect(state.members.map(member => (member.ref as MemberRef).kind)).toEqual(["human", "agent"]);
});

// The contract's lists are written out by hand (the SDK must be copyable); these keep them equal to the code they describe.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { AGENT_API_GROUPS } from "../src/agents/api/contract.ts";
import { EVENT_TYPES, GROUP_LIMITS, LIVE_FRAME_TYPES, RESERVED_EVENT_TYPES, ROUTING_POLICIES } from "../src/groups/model.ts";

test("the contract's group lists equal the code: event types, live frames, policies, limits, and every reason the code can give", () => {
  const sorted = (values: readonly string[]) => [...values].sort();
  expect([...AGENT_API_GROUPS.eventTypes] as string[]).toEqual(sorted(EVENT_TYPES));
  expect([...AGENT_API_GROUPS.reservedEventTypes] as string[]).toEqual(sorted(RESERVED_EVENT_TYPES));
  expect([...AGENT_API_GROUPS.liveFrameTypes] as string[]).toEqual(sorted(LIVE_FRAME_TYPES));
  expect([...AGENT_API_GROUPS.routingPolicies] as string[]).toEqual(sorted(ROUTING_POLICIES));
  expect(AGENT_API_GROUPS.limits).toMatchObject({ nameMaxChars: GROUP_LIMITS.nameMaxChars, messageMaxChars: GROUP_LIMITS.messageMaxChars, membersMax: GROUP_LIMITS.membersMax, agentsPerRequestMax: GROUP_LIMITS.agentsPerRequestMax, mentionsMax: GROUP_LIMITS.mentionsMax, groupsPerAccountMax: GROUP_LIMITS.groupsPerAccountMax, eventIdPattern: GROUP_LIMITS.eventIdPattern });
  const source = readdirSync(join(import.meta.dir, "../src/groups")).map(name => readFileSync(join(import.meta.dir, "../src/groups", name), "utf8")).join("\n") + readFileSync(join(import.meta.dir, "../src/agents/api/groups-http.ts"), "utf8");
  const reasons = new Set([...source.matchAll(/new GroupError\("[a-z_]+", "([a-z_]+)"/gu)].map(match => match[1]!));
  for (const reason of reasons) expect(AGENT_API_GROUPS.reasons as readonly string[], reason).toContain(reason);
  // The reasons a turn can end with (ports.ts, service.ts): all are in the contract.
  for (const reason of ["executor_unavailable", "agent_unavailable", "conversation_busy", "account_not_connected", "waiting_for_approval", "waiting_for_input", "owner_timeout", "qca_offline", "qca_failed", "qca_needs_input", "qca_egress_denied", "qca_timeout", "qca_start_failed", "qca_unknown_outcome", "start_failed", "poll_failed", "timeout", "removed", "not_member", "run_failed"]) expect(AGENT_API_GROUPS.turnReasons as readonly string[], reason).toContain(reason);
});

test("the transcript of an imported A2A member carries the conventions an external Agent does not know; a local Agent's does not", () => {
  const state = stateOf(created(), aliceJoined, agentJoined(A, "builder", ALICE, { agentKind: "a2a" }), agentJoined(B, "reviewer"), { type: "message.posted", body: { text: "@builder status?", mentions: [A] } } as GroupEventBody);
  const events = log(created(), aliceJoined, agentJoined(A, "builder", ALICE, { agentKind: "a2a" }), agentJoined(B, "reviewer"), { type: "message.posted", body: { text: "@builder status?", mentions: [A] } } as GroupEventBody);
  const external = renderTurnInput({ state, events, agent: A, triggerSeq: 5, upToSeq: 5 });
  expect(external).toContain("You are an external Agent");
  expect(external).toContain("exactly NO_REPLY");
  expect(external).toContain("posted into the room as one plain-text message");
  const open = renderTurnInput({ state, events, agent: A, triggerSeq: 5, upToSeq: 5, reason: "routing.open" });
  expect(open).toContain("You are an external Agent");
  expect(open).toContain("free conversation");
  expect(renderTurnInput({ state, events, agent: B, triggerSeq: 5, upToSeq: 5 })).not.toContain("external Agent");
});

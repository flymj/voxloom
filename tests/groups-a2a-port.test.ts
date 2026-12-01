// An imported A2A Agent as a group member (`capabilities.groupA2aMembers`): the real turn port (`createGroupTurnPort`) and directory over a scripted personal task
// service that stands in for the direct A2A run (no network, no model). The runner itself is covered by its own tests; here is what the group does with its states.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { PersonalControlError } from "../src/accounts/personal-tools/control-validation.ts";
import type { PersonalAgentView } from "../src/accounts/personal-tools/http-contract.ts";
import type { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { A2A_TURN_REASONS, createGroupDirectory, createGroupMemoryDirectory, createGroupTurnPort } from "../src/groups/ports.ts";
import { GroupService, TurnRefused } from "../src/groups/service.ts";
import { GroupStore } from "../src/groups/store.ts";
import type { AgentRef, GroupEvent } from "../src/groups/model.ts";
import { GROUP_A2A_TURN_REASONS, GROUP_MEMBER_AGENT_KINDS, supportsGroupA2aMembers, type Meta } from "../sdk/agent-client/src/index.ts";

const ALICE = "alice-account";
const REMOTE: AgentRef = { ownerAccountId: ALICE, agentId: "remote" };
const CARD = "https://provider.example/.well-known/agent-card.json?key=sk-secret-key";

const view = (over: Partial<PersonalAgentView> = {}): PersonalAgentView => ({
  ownerAccountId: ALICE, agentId: "remote", revision: 3, name: "Remote Helper", access: "off", serviceProfile: null, kind: "a2a", a2aCardUrl: CARD, a2aAuth: "bearer",
  a2aPublished: false, maxTaskRuntimeSeconds: null, ...over,
});

interface Fake {
  agents: Record<string, PersonalAgentView | undefined>;
  created: Array<Record<string, unknown>>;
  cancelled: string[];
  /** What `service.task` answers for the run. */
  task: { status: string; question?: string | null; result?: { text: string } | null };
  /** The run's terminal event reason (the direct run's reason code). */
  terminal: { reason?: string; text?: string };
  deltas: string[];
  createError: unknown;
}
function fake() {
  const state: Fake = { agents: { remote: view() }, created: [], cancelled: [], task: { status: "running" }, terminal: {}, deltas: [], createError: null };
  const service = {
    mcpEntry: () => null,
    agentTakesImages: () => { throw new Error("an A2A Agent is never asked about vision"); },
    storeTaskFiles: () => { throw new Error("no file reaches an A2A Agent"); },
    async createA2aDirectTask(_user: string, input: Record<string, unknown>) {
      if (state.createError !== null) throw state.createError;
      state.created.push(input);
      return { request: { requestId: `req-${state.created.length}` } };
    },
    async task() { return { status: state.task.status, question: state.task.question ?? null, result: state.task.result ?? null, request: { requestId: "req-1" } }; },
    taskEventsPage(_user: string, _id: string, cursor: number) {
      const events = [...state.deltas.map((delta, index) => ({ readSeq: index + 1, event: { kind: "body.delta", outputId: "o", delta } })),
        ...(state.terminal.reason === undefined && state.terminal.text === undefined ? [] : [{ readSeq: state.deltas.length + 1, event: { kind: "body.commit", outputId: "o", text: state.terminal.text ?? "", purpose: "final" } },
          { readSeq: state.deltas.length + 2, event: { kind: "terminal", resultOutputId: state.terminal.text === undefined ? undefined : "o", reasonCode: state.terminal.reason } }])];
      return { expired: false, events: events.filter(item => item.readSeq > cursor) };
    },
    async cancelTask(_user: string, id: string) { state.cancelled.push(id); },
  };
  const agents = { list: () => Object.values(state.agents).filter((item): item is PersonalAgentView => item !== undefined), get: (_user: string, ref: AgentRef) => state.agents[ref.agentId] ?? null };
  const port = createGroupTurnPort({ service: service as unknown as PersonalToolsService, agents });
  return { state, port, agents, service };
}
const startInput = (over: Record<string, unknown> = {}) => ({ accountId: ALICE, agent: REMOTE, input: "the window", idempotencyKey: "group:g:5", conversation: "group.g.abcd1234", groupId: "g", grantSeq: 5, agentKind: "a2a" as const, ...over });

test("start calls the direct A2A run in the group's conversation with the transcript only: images and files never fail it and are never forwarded", async () => {
  const { state, port } = fake();
  const { runId } = await port.start(startInput({
    images: [{ mime: "image/png", filename: "a.png", dataBase64: "AAAA" }], files: [{ filename: "n.txt", mime: "text/plain", bytes: new Uint8Array([1, 2]) }],
  }));
  expect(runId).toBe("a2a:req-1");
  expect(state.created).toHaveLength(1);
  expect(state.created[0]).toMatchObject({ input: "the window", idempotencyKey: "group:g:5", conversation: "group.g.abcd1234", agent: { ownerAccountId: ALICE, agentId: "remote", revision: 3 }, target: { cardUrl: CARD, auth: "bearer" } });
  expect(state.created[0]).not.toHaveProperty("uploads");
  expect(JSON.stringify(state.created[0])).not.toContain("AAAA");
  expect(await port.supportsImages!(ALICE, REMOTE)).toBe(false);
});

test("start refuses with a reason and words when the import is gone, has no card, or this engine cannot call A2A", async () => {
  const gone = fake();
  gone.state.agents.remote = undefined;
  const refusal = await gone.port.start(startInput()).catch(error => error as TurnRefused);
  expect(refusal).toBeInstanceOf(TurnRefused);
  expect(refusal).toMatchObject({ outcome: "unavailable", reason: "a2a_gone" });
  expect((refusal as TurnRefused).detail).toMatch(/no longer imported/);
  const noCard = fake();
  noCard.state.agents.remote = view({ a2aCardUrl: null });
  expect(await noCard.port.start(startInput()).catch(error => error)).toMatchObject({ reason: "a2a_gone" });
  const off = fake();
  off.state.createError = new PersonalControlError("UNAVAILABLE");
  expect(await off.port.start(startInput()).catch(error => error)).toMatchObject({ outcome: "unavailable", reason: "a2a_unavailable" });
  const busy = fake();
  busy.state.createError = new PersonalControlError("conversation_busy");
  expect(await busy.port.start(startInput()).catch(error => error)).toMatchObject({ outcome: "unavailable", reason: "conversation_busy" });
});

test("poll maps the direct run: working, streamed deltas, the committed answer, also after a restart when only the event log remains", async () => {
  const { state, port } = fake();
  expect(await port.poll(ALICE, "a2a:req-1", 0)).toEqual({ state: "running", cursor: 0, deltas: [] });
  state.deltas = ["Hel", "lo"];
  expect(await port.poll(ALICE, "a2a:req-1", 0)).toMatchObject({ state: "running", cursor: 2, deltas: ["Hel", "lo"] });
  state.task = { status: "completed", result: { text: "Hello there" } };
  expect(await port.poll(ALICE, "a2a:req-1", 2)).toMatchObject({ state: "done", status: "completed", text: "Hello there" });
  state.task = { status: "completed", result: null }; // the in-memory result is gone after a restart
  state.terminal = { text: "Hello from the log" };
  expect(await port.poll(ALICE, "a2a:req-1", 2)).toMatchObject({ state: "done", status: "completed", text: "Hello from the log" });
});

test("every way the remote can end maps to a turn outcome with its reason and words, and none of them names a key, a token or an address", async () => {
  const expected: Array<[string, string, "unavailable" | "failed"]> = [
    ["remote_auth_missing", "a2a_key_missing", "unavailable"], ["remote_auth_required", "a2a_auth_refused", "unavailable"], ["remote_unreachable", "a2a_unreachable", "unavailable"],
    ["pin_mismatch", "a2a_certificate", "unavailable"], ["cert_expired", "a2a_certificate", "unavailable"], ["redirect_refused", "a2a_unreachable", "unavailable"],
    ["remote_failed", "a2a_failed", "failed"], ["remote_rejected", "a2a_rejected", "failed"], ["interrupted_by_restart", "a2a_unknown_outcome", "failed"],
    ["something_the_provider_made_up", "a2a_failed", "failed"],
  ];
  const seen = new Set<string>();
  for (const [code, reason, outcome] of expected) {
    const { state, port } = fake();
    state.task = { status: "failed" };
    state.terminal = { reason: code };
    const poll = await port.poll(ALICE, "a2a:req-1", 0);
    const detail = (poll as { detail?: string }).detail ?? "";
    if (outcome === "unavailable") expect(poll).toMatchObject({ state: "refused", outcome, reason });
    else expect(poll).toMatchObject({ state: "done", status: "failed", reason });
    expect(detail.length).toBeGreaterThan(20);
    expect(JSON.stringify(poll)).not.toMatch(/https?:|sk-|bearer|token|provider\.example|something_the_provider/iu);
    seen.add(reason);
  }
  expect([...seen].every(reason => A2A_TURN_REASONS.includes(reason))).toBe(true);
  const auth = await fake().port.poll(ALICE, "a2a:req-1", 0); // sanity: a running run is not an outcome
  expect(auth.state).toBe("running");
  const refused = fake();
  refused.state.task = { status: "failed" }; refused.state.terminal = { reason: "remote_auth_required" };
  expect(await refused.port.poll(ALICE, "a2a:req-1", 0)).toMatchObject({ detail: "The A2A Agent did not answer: its provider refused the key. Re-import it with a valid key." });
});

test("cancelled: by Stop it is `cancelled`; by the provider on its own it is a failure; input-required ends the turn with the question quoted and does not park", async () => {
  const stopped = fake();
  stopped.state.task = { status: "cancelled" }; stopped.state.terminal = { reason: "owner_cancelled" };
  expect(await stopped.port.poll(ALICE, "a2a:req-1", 0)).toMatchObject({ state: "done", status: "cancelled", reason: "cancelled" });
  const provider = fake();
  provider.state.task = { status: "cancelled" }; provider.state.terminal = { reason: "remote_cancelled" };
  expect(await provider.port.poll(ALICE, "a2a:req-1", 0)).toMatchObject({ state: "done", status: "failed", reason: "a2a_cancelled_by_provider" });
  const asking = fake();
  asking.state.task = { status: "waiting_for_input", question: "Which environment?" };
  const poll = await asking.port.poll(ALICE, "a2a:req-1", 0);
  expect(poll).toMatchObject({ state: "refused", outcome: "failed", reason: "a2a_needs_input" });
  expect((poll as { detail: string }).detail).toContain("Which environment?");
  expect((poll as { detail: string }).detail.length).toBeLessThanOrEqual(300);
  await asking.port.cancel(ALICE, "a2a:req-1");
  expect(asking.state.cancelled).toEqual(["req-1"]);
});

test("through the group service: a question ends the turn failed and cancels the parked run; a deleted import ends it unavailable; the room's Stop cancels the run", async () => {
  const f = fake();
  const store = new GroupStore(new Database(":memory:"));
  const directory = createGroupDirectory({ agents: f.agents, accountLabel: () => "alice", accountEnabled: () => true });
  const service = new GroupService({ store, directory, turns: f.port, pollMs: 5, turnTimeoutMs: 3_000 });
  try {
    const group = service.create(ALICE, { name: "Crew", agents: [REMOTE] });
    expect(group.members.at(-1)).toMatchObject({ agentKind: "a2a", displayName: "Remote Helper" });
    const end = (n: number) => store.events(group.groupId).filter((event): event is Extract<GroupEvent, { type: "turn.ended" }> => event.type === "turn.ended")[n]!.body;
    f.state.task = { status: "waiting_for_input", question: "Which environment?" };
    service.post(ALICE, group.groupId, { eventId: "event-0001-aaaa", text: "@Remote_Helper deploy it" });
    await service.idle();
    expect(end(0)).toMatchObject({ outcome: "failed", reason: "a2a_needs_input" });
    expect(end(0).detail).toContain("Which environment?");
    expect(f.state.cancelled).toEqual(["req-1"]);
    // The import is deleted while it is a member: the next granted turn ends unavailable, and the owner can still remove the member.
    f.state.agents.remote = undefined;
    service.post(ALICE, group.groupId, { eventId: "event-0002-bbbb", text: "@Remote_Helper again" });
    await service.idle();
    expect(end(1)).toMatchObject({ outcome: "unavailable", reason: "a2a_gone" });
    expect(service.removeAgent(ALICE, group.groupId, REMOTE).members.some(member => member.ref.kind === "agent")).toBe(false);
    // Stop while the remote is working.
    f.state.agents.remote = view();
    const again = service.addMembers(ALICE, group.groupId, [REMOTE]);
    expect(again.members.at(-1)).toMatchObject({ agentKind: "a2a" });
    f.state.task = { status: "running" };
    service.post(ALICE, group.groupId, { eventId: "event-0003-cccc", text: `@${again.members.at(-1)!.handle} slowly` });
    const until = async (p: () => boolean) => { const stop = Date.now() + 3_000; while (!p() && Date.now() < stop) await Bun.sleep(10); };
    await until(() => f.state.created.length === 2);
    f.state.task = { status: "cancelled" }; f.state.terminal = { reason: "owner_cancelled" };
    service.stop(ALICE, group.groupId);
    await service.idle();
    expect(end(2)).toMatchObject({ outcome: "cancelled", reason: "stopped" });
    expect(f.state.cancelled).toEqual(["req-1", "req-2"]);
  } finally { service.close(); store.close(); }
});

test("group memory does not apply: the memory directory knows no A2A member", () => {
  const store = new GroupStore(new Database(":memory:"));
  const { agents } = fake();
  const directory = createGroupDirectory({ agents, accountLabel: () => "alice", accountEnabled: () => true });
  const service = new GroupService({ store, directory, turns: fake().port });
  try {
    const group = service.create(ALICE, { name: "Crew", agents: [REMOTE] });
    const memory = createGroupMemoryDirectory({ store: () => store });
    expect(memory.info(group.groupId, REMOTE)).toBeNull(); // Dream and notebooks treat it as nothing to remember for
    expect(memory.gone(group.groupId, REMOTE)).toBeNull(); // and nothing is ever purged or archived for it
    expect(memory.info(group.groupId, { ownerAccountId: ALICE, agentId: "someone-else" })).toMatchObject({ gone: true });
  } finally { service.close(); store.close(); }
});

test("the SDK names what the engine sends: the capability helper, the member kinds and every a2a turn reason", () => {
  expect(supportsGroupA2aMembers({ capabilities: { groupA2aMembers: true } } as unknown as Meta)).toBe(true);
  expect(supportsGroupA2aMembers({ capabilities: { groups: true } } as unknown as Meta)).toBe(false);
  expect(supportsGroupA2aMembers(null as unknown as Meta)).toBe(false);
  expect(GROUP_MEMBER_AGENT_KINDS).toEqual(["qca", "a2a"]);
  expect([...GROUP_A2A_TURN_REASONS] as string[]).toEqual([...A2A_TURN_REASONS]);
});

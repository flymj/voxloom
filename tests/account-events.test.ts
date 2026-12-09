// The account event stream's parts that need no server: the per-account ring and resume rule, the watcher that turns "something may have
// changed" into exact events, the SSE framing and backpressure, and the Change observer. The end-to-end test is agent-api-account-events.test.ts.
import { expect, test } from "bun:test";
import { ACCOUNT_EVENTS, AccountEventHub, AccountEventWatcher, openAccountEventStream, parseEventCursor, sseFrame, type AccountEvent, type AccountProbe } from "../src/agents/api/account-events.ts";

const any = (): boolean => true;
const types = (events: readonly { type: string }[]): string[] => events.map(event => event.type);

test("events are numbered per account and delivered live and on replay in order", () => {
  const hub = new AccountEventHub();
  const live: AccountEvent[] = [];
  const first = hub.subscribe("a", null, any, event => live.push(event));
  expect(types(first.initial)).toEqual(["ready"]);
  const cursor = first.initial[0]!.seq;
  hub.publish("a", { type: "models.changed" });
  hub.publish("a", { type: "agent.changed", ownerAccountId: "a", agentId: "x", revision: 3 });
  expect(live.map(event => event.seq)).toEqual([cursor + 1, cursor + 2]);
  expect(live[1]).toMatchObject({ type: "agent.changed", agentId: "x", revision: 3 });
  const resumed = hub.subscribe("a", cursor + 1, any, () => {});
  expect(types(resumed.initial)).toEqual(["ready", "agent.changed"]);
  expect(resumed.initial[0]!.seq).toBe(cursor + 2); // ready always carries the newest cursor
});

test("an account never sees another account's events", () => {
  const hub = new AccountEventHub();
  const seen: AccountEvent[] = [];
  hub.subscribe("bob", null, any, event => seen.push(event));
  hub.publish("alice", { type: "models.changed" });
  hub.publish("alice", { type: "change.pending", changeId: "c1" });
  expect(seen).toEqual([]);
  expect(hub.subscribe("bob", hub.head("bob"), any, () => {}).initial).toHaveLength(1); // only `ready`
  hub.publish("bob", { type: "models.changed" });
  expect(seen).toHaveLength(1);
});

test("a parked inbound task's approval reaches the owner as a management-only a2a.approval event", () => {
  const hub = new AccountEventHub();
  const usage = (type: string): boolean => !(ACCOUNT_EVENTS.managementOnly as readonly string[]).includes(type);
  const live: AccountEvent[] = [];
  hub.subscribe("owner", null, usage, event => live.push(event));
  hub.publish("owner", { type: "a2a.approval", taskId: "t1", ownerAccountId: "owner", approvals: [{ kind: "mcp_tool", tool: "docs_write", serverId: "docs", level: "write", argsSummary: "path=notes.md" }] });
  expect(live).toEqual([]);
  const replay = hub.subscribe("owner", hub.head("owner") - 1, any, () => {}).initial;
  expect(replay.map(event => event.type)).toContain("a2a.approval");
  expect(replay.find(event => event.type === "a2a.approval")).toMatchObject({ taskId: "t1", ownerAccountId: "owner" });
  expect((ACCOUNT_EVENTS.eventTypes as readonly string[])).toContain("a2a.approval");
});
test("a cursor older than the ring, from the future or from another process gets one reset and no replay", () => {
  let now = 1_000_000;
  const hub = new AccountEventHub(() => now);
  for (let i = 0; i < ACCOUNT_EVENTS.ringMax + 5; i += 1) hub.publish("a", { type: "models.changed" });
  const head = hub.head("a");
  // Only the newest ringMax are kept: a cursor before the oldest kept event misses events.
  const stale = hub.subscribe("a", head - ACCOUNT_EVENTS.ringMax - 1, any, () => {});
  expect(types(stale.initial)).toEqual(["ready", "reset"]);
  expect(stale.initial[1]!.seq).toBe(head);
  // Exactly at the floor is still complete.
  const edge = hub.subscribe("a", head - ACCOUNT_EVENTS.ringMax, any, () => {});
  expect(edge.initial).toHaveLength(1 + ACCOUNT_EVENTS.ringMax);
  expect(types(hub.subscribe("a", head + 1, any, () => {}).initial)).toEqual(["ready", "reset"]);
  // A cursor of an earlier process (small numbers) and the explicit 0 are older than this process's base.
  expect(types(hub.subscribe("a", 0, any, () => {}).initial)).toEqual(["ready", "reset"]);
  expect(types(hub.subscribe("fresh", 5, any, () => {}).initial)).toEqual(["ready", "reset"]);
  // Time bound: events older than ringMs leave the ring.
  const caught = hub.head("a");
  now += ACCOUNT_EVENTS.ringMs + 1;
  hub.publish("a", { type: "models.changed" });
  expect(types(hub.subscribe("a", caught, any, () => {}).initial)).toEqual(["ready", "models.changed"]);
  expect(types(hub.subscribe("a", caught - 1, any, () => {}).initial)).toEqual(["ready", "reset"]);
});

test("the scope filter removes management-only events from replay and live delivery", () => {
  const hub = new AccountEventHub();
  const usage = (type: string): boolean => !(ACCOUNT_EVENTS.managementOnly as readonly string[]).includes(type);
  const start = hub.head("a");
  const live: AccountEvent[] = [];
  hub.subscribe("a", null, usage, event => live.push(event));
  hub.publish("a", { type: "models.changed" });
  hub.publish("a", { type: "change.settled", changeId: "c", state: "applied" });
  hub.publish("a", { type: "agent.changed", ownerAccountId: "a", agentId: "x", revision: null });
  expect(types(live)).toEqual(["agent.changed"]);
  expect(types(hub.subscribe("a", start, usage, () => {}).initial)).toEqual(["ready", "agent.changed"]);
  expect(types(hub.subscribe("a", start, any, () => {}).initial)).toEqual(["ready", "models.changed", "change.settled", "agent.changed"]);
});

test("publishing never throws and a failing subscriber blocks neither the writer nor the others", () => {
  const hub = new AccountEventHub();
  const seen: string[] = [];
  hub.subscribe("a", null, any, () => { throw new Error("boom"); });
  hub.subscribe("a", null, any, event => seen.push(event.type));
  expect(() => hub.publish("a", { type: "models.changed" })).not.toThrow();
  expect(seen).toEqual(["models.changed"]);
  hub.nudge(); // no watcher registered: fine
  hub.onNudge(() => { throw new Error("boom"); });
  expect(() => hub.nudge()).not.toThrow();
});

test("a cursor is a non-negative integer from Last-Event-ID or ?after=", () => {
  expect(parseEventCursor(null, null)).toBeNull();
  expect(parseEventCursor("12", "99")).toBe(12); // the header wins, as on the run stream
  expect(parseEventCursor(null, "0")).toBe(0);
  for (const bad of ["-1", "1.5", "abc", "", "1234567890123456"]) expect(() => parseEventCursor(bad, null)).toThrow(TypeError);
});

async function readFrames(stream: ReadableStream<Uint8Array>, until: (text: string) => boolean): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (!until(text)) { const { done, value } = await reader.read(); if (done) break; text += decoder.decode(value, { stream: true }); }
  await reader.cancel();
  return text;
}

test("the SSE body frames ready, replay, live events and keepalives, one JSON line each, and closes on abort", async () => {
  const hub = new AccountEventHub();
  const start = hub.head("a");
  hub.publish("a", { type: "agent.changed", ownerAccountId: "a", agentId: "x", revision: 2 });
  const controller = new AbortController();
  const stream = openAccountEventStream({ hub, accountId: "a", after: start, accept: any, signal: controller.signal, keepaliveMs: 10 });
  setTimeout(() => hub.publish("a", { type: "models.changed" }), 5);
  const text = await readFrames(stream, value => value.includes("event: models.changed") && value.includes(": keepalive"));
  const frames = text.split("\n\n").filter(part => part.startsWith("id:"));
  expect(frames.map(frame => frame.split("\n")[1])).toEqual(["event: ready", "event: agent.changed", "event: models.changed"]);
  for (const frame of frames) {
    const [id, event, data] = frame.split("\n");
    const body = JSON.parse(data!.slice("data: ".length));
    expect(id).toBe(`id: ${body.seq}`);
    expect(event).toBe(`event: ${body.type}`);
  }
  expect(JSON.parse(frames[1]!.split("\n")[2]!.slice(6))).toMatchObject({ ownerAccountId: "a", agentId: "x", revision: 2 });
  expect(hub.subscribers("a")).toBe(0); // the reader cancelled
  controller.abort();
  const second = openAccountEventStream({ hub, accountId: "a", after: null, accept: any, signal: controller.signal });
  expect(await readFrames(second, () => false)).toBe(""); // aborted before start: closed, nothing written
  expect(hub.subscribers("a")).toBe(0);
});

test("a reader that does not drain is closed instead of queueing without bound", async () => {
  const hub = new AccountEventHub();
  const stream = openAccountEventStream({ hub, accountId: "a", after: null, accept: any, signal: new AbortController().signal, backlogMax: 4 });
  expect(hub.subscribers("a")).toBe(1);
  for (let i = 0; i < 20; i += 1) hub.publish("a", { type: "models.changed" });
  expect(hub.subscribers("a")).toBe(0);
  const reader = stream.getReader();
  let frames = 0;
  for (;;) { const { done } = await reader.read(); if (done) break; frames += 1; }
  expect(frames).toBeGreaterThan(0);
  expect(frames).toBeLessThan(20);
});

test("sseFrame is one id, one event name and one data line", () => {
  expect(sseFrame({ type: "reset", seq: 7 })).toBe('id: 7\nevent: reset\ndata: {"type":"reset","seq":7}\n\n');
});

function probes() {
  const state = { agents: new Map<string, number>([["o/a", 1]]), models: "m1" as string | null, agentsThrow: false, modelsThrow: false };
  const probe: AccountProbe = {
    agents: () => { if (state.agentsThrow) throw new Error("registry busy"); return new Map(state.agents); },
    models: () => { if (state.modelsThrow) throw new Error("runtime down"); return state.models; },
  };
  return { state, probe };
}

test("the watcher publishes exact agent and model events, nothing for the baseline, and nothing when nothing changed", async () => {
  const hub = new AccountEventHub();
  const watcher = new AccountEventWatcher(hub);
  const { state, probe } = probes();
  const seen: AccountEvent[] = [];
  await watcher.watch("o", probe);
  hub.subscribe("o", null, any, event => seen.push(event));
  await watcher.compare();
  expect(seen).toEqual([]);
  state.agents.set("o/a", 2);                       // update or rename
  state.agents.set("o/b", 1);                       // create or restore
  await watcher.compare();
  expect(seen.map(event => ({ ...event, seq: 0, at: 0 }))).toEqual([
    { type: "agent.changed", ownerAccountId: "o", agentId: "a", revision: 2, seq: 0, at: 0 },
    { type: "agent.changed", ownerAccountId: "o", agentId: "b", revision: 1, seq: 0, at: 0 },
  ]);
  seen.length = 0;
  await watcher.compare();
  expect(seen).toEqual([]);
  state.agents.delete("o/a");                       // delete
  state.models = "m2";                              // the list GET /models answers changed
  await watcher.compare();
  expect(seen.map(event => event.type)).toEqual(["agent.changed", "models.changed"]);
  expect(seen[0]).toMatchObject({ agentId: "a", revision: null });
  watcher.stop();
});

test("models.changed waits for the endpoint's own answer: a nudge before the catalog moves publishes nothing", async () => {
  const hub = new AccountEventHub();
  const watcher = new AccountEventWatcher(hub);
  const { state, probe } = probes();
  const seen: AccountEvent[] = [];
  await watcher.watch("o", probe);
  hub.subscribe("o", null, any, event => seen.push(event));
  hub.nudge(); // the provisions write happened, the tenant catalog has not been reconciled yet
  await Bun.sleep(ACCOUNT_EVENTS.nudgeDebounceMs + 40);
  expect(seen).toEqual([]);
  state.models = "m2"; // the reconcile finished
  hub.nudge();
  await Bun.sleep(ACCOUNT_EVENTS.nudgeDebounceMs + 40);
  expect(types(seen)).toEqual(["models.changed"]);
  watcher.stop();
});

test("a failing read keeps the baseline: the change is published by the next pass that can read", async () => {
  const hub = new AccountEventHub();
  const watcher = new AccountEventWatcher(hub);
  const { state, probe } = probes();
  const seen: AccountEvent[] = [];
  await watcher.watch("o", probe);
  hub.subscribe("o", null, any, event => seen.push(event));
  state.agentsThrow = true; state.modelsThrow = true;
  state.agents.set("o/a", 5); state.models = "m9";
  await expect(watcher.compare()).resolves.toBeUndefined();
  expect(seen).toEqual([]);
  state.agentsThrow = false; state.modelsThrow = false;
  await watcher.compare();
  expect(types(seen)).toEqual(["agent.changed", "models.changed"]);
  watcher.stop();
});

test("a probe that cannot list models never reports a models change", async () => {
  const hub = new AccountEventHub();
  const watcher = new AccountEventWatcher(hub);
  const seen: AccountEvent[] = [];
  const agents = new Map([["o/a", 1]]);
  await watcher.watch("o", { agents: () => new Map(agents), models: () => null });
  hub.subscribe("o", null, any, event => seen.push(event));
  agents.set("o/a", 2);
  await watcher.compare();
  expect(types(seen)).toEqual(["agent.changed"]);
  watcher.stop();
});

test("an account nobody has listened to for the ring window is no longer watched", async () => {
  let now = 5_000_000;
  const hub = new AccountEventHub(() => now);
  const watcher = new AccountEventWatcher(hub, () => now);
  const reads = { count: 0 };
  await watcher.watch("o", { agents: () => { reads.count += 1; return new Map(); }, models: () => null });
  const baseline = reads.count;
  now += ACCOUNT_EVENTS.ringMs - 1_000;
  await watcher.compare();
  expect(reads.count).toBe(baseline + 1); // still inside the window: a reconnecting client's cursor stays valid
  now += 2_000;
  await watcher.compare();
  expect(reads.count).toBe(baseline + 1); // dropped
  watcher.stop();
});

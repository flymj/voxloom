import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { TelemetryStore } from "../src/telemetry/store.ts";
import type { TelemetryCollectorOptions } from "../src/telemetry/collector.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const runtimeIdentity = "runtime-a";
const binding = (publicRunId = "public-run", startedAt = 1000) => ({ publicRunId, source: "coding" as const, startedAt, agentId: "agent-a" });
// These are the result objects from coding-reads.ts/codingEvents and
// run-reads.ts/codingRunEvents, not child_tail's kind/payload envelopes.
const event = (sequence: number, extra: Record<string, unknown> = {}) => ({
  cursor: sequence + 100, projection_position: sequence + 200, run_id: "physical-stream",
  sequence, contract_version: 2, type: "model.usage", occurred_at: 1000 + sequence,
  data: { status: "observed", input_tokens: 10, output_tokens: 2, cache_semantics: "subset_of_input" }, ...extra,
});
const globalEvent = (sequence: number, publicRunId: string, type = "task.created") => ({
  sequence, event_id: `event-${sequence}`, type, category: "task", aggregate: { type: "task", id: "raw-task" },
  data: { coding_run_id: publicRunId, task_id: "raw-task", agent_id: "untrusted-agent" }, occurred_at: 1000.125 + sequence,
});
const globalPage = (events: unknown[] = [], after = 0, next = after, latest = next) => ({
  events, after_sequence: after, next_sequence: next, latest_sequence: latest, has_more: next < latest,
});
const runPage = (events: unknown[] = [], after = 0, next = after, latest = next, status = "running") => ({
  ...globalPage(events, after, next, latest), run_status: status,
});
async function fixture() {
  expect(await Bun.file(resolve(import.meta.dir, "../src/telemetry/collector.ts")).exists()).toBe(true);
  const { createTelemetryCollector } = await import("../src/telemetry/collector.ts");
  const root = mkdtempSync(join(tmpdir(), "voxloom-collector-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "telemetry.sqlite");
  let store = new TelemetryStore(path), closed = false;
  const close = () => { if (!closed) { store.close(); closed = true; } };
  cleanups.push(close);
  return {
    get store() { return store; },
    close,
    reopen() { close(); store = new TelemetryStore(path); closed = false; },
    collector(options: Omit<TelemetryCollectorOptions, "store" | "runtimeIdentity">) {
      const collector = createTelemetryCollector({ store, runtimeIdentity, ...options });
      cleanups.push(() => collector.stop());
      return collector;
    },
  };
}

test("track registers durable public attribution and drains from its own cursor, not late output", async () => {
  const f = await fixture();
  const requests: number[] = [];
  const collector = f.collector({ dispatch: async (method, params) => {
    if (method === "runtime.coding.events") return globalPage();
    expect(method).toBe("runtime.coding.run_events");
    expect(params.run_id).toBe("public-run");
    requests.push(Number(params.after_sequence));
    return params.after_sequence === 0 ? runPage([event(1), event(2)], 0, 2) : runPage([], 2, 2, 2, "completed");
  } });
  const trace = collector.track(binding());
  expect(trace).toBe(collector.track(binding()));
  f.store.observe(trace, event(2)); // Output callback has already seen a later event.
  expect(f.store.cursor(trace)).toBe(0);
  await collector.drain();
  await collector.drain();
  expect(requests).toEqual([0, 2]);
  expect(f.store.events(trace).map(item => item.sequence)).toEqual([1, 2]);
  expect(f.store.run(trace)).toMatchObject({ publicRunId: "public-run", runtimeIdentity, agentId: "agent-a", sequence: 2, status: "completed", coverage: "retained" });
});

test("discovery retains public IDs before CAS and follows filtered global cursors without inventing attribution", async () => {
  const f = await fixture();
  const requested: string[] = [], resolved: string[] = [], cursors: number[] = [];
  const advance = f.store.advanceGlobalCursor.bind(f.store);
  f.store.advanceGlobalCursor = (identity, expected, next) => {
    expect(f.store.runs().map(run => run.publicRunId).sort()).toEqual(["alias", "public-run"]);
    expect(f.store.runs().every(run => run.source === "unknown" && run.taskId === null && run.agentId === null)).toBe(true);
    return advance(identity, expected, next);
  };
  const collector = f.collector({
    resolveAttribution: async publicRunId => {
      resolved.push(publicRunId);
      return publicRunId === "public-run" ? { agentId: "durable-agent", taskId: "host-task", source: "conversation", startedAt: 900 } : {};
    },
    dispatch: async (method, params) => {
      if (method === "runtime.coding.events") {
        const after = Number(params.after_sequence); cursors.push(after);
        return after === 0 ? globalPage([
          globalEvent(2, "public-run"), globalEvent(5, "alias", "attempt.started"),
          globalEvent(6, "raw-child", "run.child.created"),
          { ...globalEvent(8, "ignored"), data: { run_id: "raw-child", child_id: "raw-child", task_id: "raw-task" } },
        ], 0, 8, 12) : globalPage([], 8, 12, 12);
      }
      requested.push(String(params.run_id));
      return runPage([event(1)], 0, 1, 1, "completed");
    },
  });
  await collector.drain();
  expect(cursors).toEqual([0, 8]);
  expect(f.store.globalCursor(runtimeIdentity)).toBe(12);
  expect(requested.sort()).toEqual(["alias", "public-run"]);
  expect(resolved.sort()).toEqual(["alias", "public-run"]);
  expect(f.store.runs().find(run => run.publicRunId === "public-run")).toMatchObject({ agentId: "durable-agent", taskId: "host-task", source: "conversation", startedAt: 900 });
  expect(f.store.runs().find(run => run.publicRunId === "alias")).toMatchObject({ agentId: null, taskId: null, source: "unknown", startedAt: 1005125 });
  expect(f.store.factCount()).toBe(1); // Public aliases link the same physical stream.
});

test("a crash between discovery registrations replays idempotently after restart", async () => {
  const f = await fixture();
  const errors: unknown[] = [];
  const register = f.store.registerRun.bind(f.store);
  let crash = true;
  f.store.registerRun = input => {
    if (input.publicRunId === "second" && crash) { crash = false; throw new Error("simulated crash before global checkpoint"); }
    return register(input);
  };
  const rpc: TelemetryCollectorOptions["dispatch"] = async (method, params) => method === "runtime.coding.events"
    ? params.after_sequence === 0 ? globalPage([globalEvent(1, "first"), globalEvent(2, "second")], 0, 2) : globalPage([], 2)
    : params.after_sequence === 0 ? runPage([event(1)], 0, 1) : runPage([], 1);
  const first = f.collector({ dispatch: rpc, onError: error => { errors.push(error); } });
  await first.drain();
  expect(errors).toHaveLength(1);
  expect(f.store.globalCursor(runtimeIdentity)).toBe(0);
  expect(f.store.runs().map(run => run.publicRunId)).toEqual(["first"]);
  await first.stop(); f.reopen();
  const replay = f.collector({ dispatch: rpc });
  await replay.drain();
  expect(f.store.globalCursor(runtimeIdentity)).toBe(2);
  expect(f.store.runs().map(run => run.publicRunId).sort()).toEqual(["first", "second"]);
  expect(f.store.factCount()).toBe(1);
  expect(f.store.runs().every(run => run.sequence === 1)).toBe(true);
});

test("restart collects already known runs even without rediscovery and retries durable attribution", async () => {
  const f = await fixture();
  const trace = f.store.registerRun({ runtimeIdentity, publicRunId: "known", source: "unknown", startedAt: 1000 });
  f.store.advanceGlobalCursor(runtimeIdentity, 0, 42);
  // The source high-water mark stays ahead, so this run is not retired.
  f.store.ingestPage(trace, { events: [event(1)], afterSequence: 0, nextSequence: 1, latestSequence: 3, status: "completed" });
  f.reopen();
  let resolveFails = true;
  const errors: unknown[] = [];
  const collector = f.collector({
    onError: error => { errors.push(error); },
    resolveAttribution: async id => {
      expect(id).toBe("known");
      if (resolveFails) { resolveFails = false; throw new Error("mapping temporarily unavailable"); }
      return { agentId: "agent-a", source: "chat", taskId: "host-task" };
    },
    dispatch: async (method, params) => {
      if (method === "runtime.coding.events") { expect(params.after_sequence).toBe(42); return globalPage([], 42); }
      expect(params.run_id).toBe("known");
      return params.after_sequence === 1 ? runPage([event(2)], 1, 2, 3, "completed") : runPage([event(3)], 2, 3, 3, "completed");
    },
  });
  await collector.drain(); await collector.drain(); await collector.drain();
  expect(errors).toHaveLength(1);
  expect(f.store.run(trace)).toMatchObject({ sequence: 3, latestSequence: 3, agentId: "agent-a", source: "chat", taskId: "host-task", coverage: "retained" });
  expect(f.store.events(trace)).toHaveLength(3);
});

type CorruptPage = (page: Record<string, unknown>) => unknown;
const field = (key: string, value: unknown): CorruptPage => page => ({ ...page, [key]: value });
const eventField = (key: string, value: unknown): CorruptPage => page => ({ ...page,
  events: (page.events as Record<string, unknown>[]).map((item, index) => index === 1 ? { ...item, [key]: value } : item),
});
const invalidPages: Array<[string, CorruptPage]> = [
  ["non-object result", () => null], ["missing events", field("events", undefined)],
  ["mismatched after", field("after_sequence", 99)], ["negative after", field("after_sequence", -1)],
  ["string next", field("next_sequence", "3")], ["fractional next", field("next_sequence", 3.5)],
  ["unsafe latest", field("latest_sequence", Number.MAX_SAFE_INTEGER + 1)], ["latest behind next", field("latest_sequence", 2)],
  ["missing latest", field("latest_sequence", undefined)], ["negative next", field("next_sequence", -1)],
  ["non-boolean has_more", field("has_more", "false")], ["missing has_more", field("has_more", undefined)],
  ["inconsistent has_more", field("has_more", true)],
  ["stalled page", page => ({ ...page, events: [], next_sequence: page.after_sequence, has_more: true })],
  ["too many events", page => ({ ...page, events: Array.from({ length: 201 }, () => (page.events as unknown[])[0]) })],
  ["duplicate event sequence", eventField("sequence", 2)], ["event beyond next", eventField("sequence", 4)],
  ["fractional event sequence", eventField("sequence", 2.5)], ["zero event sequence", eventField("sequence", 0)],
  ["missing type", eventField("type", undefined)], ["oversize type", eventField("type", "a".repeat(129))],
  ["missing data", eventField("data", undefined)], ["array data", eventField("data", [])],
  ["null data", eventField("data", null)], ["string data", eventField("data", "private payload")],
  ["negative timestamp", eventField("occurred_at", -1)], ["nonfinite timestamp", eventField("occurred_at", NaN)],
  ["string timestamp", eventField("occurred_at", "1000")], ["unsafe timestamp", eventField("occurred_at", Number.MAX_SAFE_INTEGER)],
];

test.each(invalidPages)("global page rejects %s before any registration or cursor advance", async (_label, corrupt) => {
  const f = await fixture(); const errors: unknown[] = [];
  f.store.advanceGlobalCursor(runtimeIdentity, 0, 1);
  const collector = f.collector({ onError: error => { errors.push(error); }, dispatch: async () =>
    corrupt(globalPage([globalEvent(2, "first"), globalEvent(3, "second")], 1, 3)),
  });
  await collector.drain();
  expect(errors).toHaveLength(1);
  expect(f.store.globalCursor(runtimeIdentity)).toBe(1);
  expect(f.store.runs()).toEqual([]);
});

const invalidRunPages: Array<[string, CorruptPage]> = [
  ...invalidPages,
  ["missing status", field("run_status", undefined)], ["invalid status", field("run_status", "COMPLETED!")],
  ["object status", field("run_status", {})], ["next not last event", field("events", [event(2)])],
  ["missing run_id", eventField("run_id", undefined)], ["mixed physical streams", eventField("run_id", "other-stream")],
  ["negative source cursor", eventField("cursor", -1)], ["fractional source cursor", eventField("cursor", 1.5)],
  ["missing source cursor", page => ({ ...page, events: (page.events as Record<string, unknown>[]).map(({ cursor: _cursor, ...item }) => item) })],
  ["missing projection cursor", page => ({ ...page, events: (page.events as Record<string, unknown>[]).map(({ projection_position: _position, ...item }) => item) })],
  ["invalid projection cursor", eventField("projection_position", "3")],
  ["zero contract", eventField("contract_version", 0)], ["fractional contract", eventField("contract_version", 1.5)],
  ["string contract", eventField("contract_version", "2")],
  ["child-tail envelope", page => ({ ...page, events: [{ ...event(2), kind: "model.usage", payload: {}, type: undefined, data: undefined }] })],
];
test.each(invalidRunPages)("run page rejects %s atomically without blocking another run", async (_label, corrupt) => {
  const f = await fixture(); const errors: unknown[] = [];
  const collector = f.collector({ onError: error => { errors.push(error); }, dispatch: async (method, params) => {
    if (method === "runtime.coding.events") return globalPage();
    return params.run_id === "bad" ? corrupt(runPage([event(2), event(3)], 1, 3)) : runPage([event(1, { run_id: "healthy-stream" })], 0, 1);
  } });
  const bad = collector.track(binding("bad", 2000)), good = collector.track(binding("good"));
  f.store.ingestPage(bad, { events: [event(1)], afterSequence: 0, nextSequence: 1, latestSequence: 1, status: "running" });
  await collector.drain();
  expect(errors).toHaveLength(1);
  expect(f.store.cursor(bad)).toBe(1);
  expect(f.store.events(bad)).toHaveLength(1);
  expect(f.store.cursor(good)).toBe(1);
});

test.each(["not_found", "stale_run_event_sequence"])("source %s marks explicit loss and never regresses retained history", async code => {
  const f = await fixture(); const errors: unknown[] = [];
  let polls = 0;
  const collector = f.collector({ onError: error => { errors.push(error); }, dispatch: async (method, params) => {
    if (method === "runtime.coding.events") return globalPage();
    polls++;
    if (params.run_id !== "healthy") throw Object.assign(new Error("source retention expired"), { code });
    return runPage([], 0, 0, 0, "completed");
  } });
  const retained = collector.track(binding("retained", 3000)), empty = collector.track(binding("empty", 2000)), healthy = collector.track(binding("healthy"));
  f.store.ingestPage(retained, { events: [event(1)], afterSequence: 0, nextSequence: 1, latestSequence: 5, status: "running" });
  await collector.drain(); await collector.drain(); await collector.drain();
  // A purged source is permanent: each run is read at most once, then retired.
  expect(polls).toBe(3);
  expect(errors).toHaveLength(2);
  expect(f.store.run(retained)).toMatchObject({ sequence: 1, latestSequence: 5, coverage: "partial", gap: code });
  expect(f.store.events(retained)).toHaveLength(1);
  expect(f.store.run(empty)).toMatchObject({ sequence: 0, coverage: "unavailable", gap: code });
  expect(f.store.run(healthy)).toMatchObject({ status: "completed", coverage: "unavailable" });
});

test("a regressed source high-water mark flags loss even if still above the retained cursor", async () => {
  const f = await fixture();
  const collector = f.collector({ dispatch: async method => method === "runtime.coding.events" ? globalPage() : runPage([event(2)], 1, 2) });
  const trace = collector.track(binding());
  f.store.ingestPage(trace, { events: [event(1)], afterSequence: 0, nextSequence: 1, latestSequence: 9, status: "running" });
  await collector.drain();
  expect(f.store.run(trace)).toMatchObject({ sequence: 2, latestSequence: 9, coverage: "partial", gap: "source_history_lost" });
});

test("unknown positive contracts are retained as partial metadata, not interpreted or dropped", async () => {
  const f = await fixture();
  const collector = f.collector({ dispatch: async method => method === "runtime.coding.events" ? globalPage() :
    runPage([event(1, { contract_version: 999, data: { input_tokens: 999, messages: "not persisted" } })], 0, 1, 1, "completed"),
  });
  const trace = collector.track(binding()); await collector.drain();
  expect(f.store.run(trace)).toMatchObject({ sequence: 1, coverage: "partial" });
  expect(f.store.events(trace)).toMatchObject([{ contractVersion: 999, unsupportedContract: true, data: {} }]);
});

test("stale global journal errors do not reset discovery or prevent known run collection", async () => {
  const f = await fixture(); const errors: unknown[] = [];
  f.store.advanceGlobalCursor(runtimeIdentity, 0, 100);
  const collector = f.collector({ onError: error => { errors.push(error); }, dispatch: async method => {
    if (method === "runtime.coding.events") throw { code: "stale_event_sequence" };
    return runPage([event(1)], 0, 1);
  } });
  const trace = collector.track(binding()); await collector.drain();
  expect(errors).toHaveLength(1);
  expect(f.store.globalCursor(runtimeIdentity)).toBe(100);
  expect(f.store.cursor(trace)).toBe(1);
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test("overlapping drain callers share one bounded turn and never dispatch concurrently", async () => {
  const f = await fixture(); const gate = deferred();
  let active = 0, maximum = 0, globalCalls = 0;
  const collector = f.collector({ dispatch: async method => {
    active++; maximum = Math.max(active, maximum);
    if (method === "runtime.coding.events") { globalCalls++; await gate.promise; }
    active--;
    return method === "runtime.coding.events" ? globalPage() : runPage([event(1)], 0, 1);
  } });
  const trace = collector.track(binding());
  const first = collector.drain(), second = collector.drain(), third = collector.drain();
  const coalesced = first === second && second === third;
  gate.resolve(); await Promise.all([first, second, third]);
  expect(coalesced).toBe(true);
  expect(maximum).toBe(1);
  expect(globalCalls).toBe(1);
  expect(f.store.cursor(trace)).toBe(1);
});

test("bounded turns page fairly past 1000 persisted runs even with endless source pages", async () => {
  const f = await fixture(); const seen = new Set<string>();
  for (let index = 0; index < 1005; index++) f.store.registerRun({ ...binding(`run-${index}`, index), runtimeIdentity });
  // Rows from other Runtime identities also occupy the store's ordered pages.
  for (let index = 0; index < 50; index++) f.store.registerRun({ ...binding(`foreign-${index}`, 2000 + index), runtimeIdentity: "runtime-b" });
  f.reopen();
  let globals = 0, runs = 0;
  const collector = f.collector({ dispatch: async (method, params) => {
    expect(params.limit).toBe(200);
    const after = Number(params.after_sequence);
    if (method === "runtime.coding.events") {
      globals++;
      return globalPage([globalEvent(after + 1, "irrelevant", "session.updated")], after, after + 1, after + 100);
    }
    runs++;
    const id = String(params.run_id); seen.add(id);
    return runPage([event(after + 1, { run_id: `physical-${id}` })], after, after + 1, after + 100);
  } });
  for (let turn = 0; turn < 18; turn++) {
    globals = 0; runs = 0; await collector.drain();
    expect(globals).toBeLessThanOrEqual(2);
    expect(runs).toBeLessThanOrEqual(64);
  }
  expect(seen.size).toBe(1005);
  expect(seen.has("run-0")).toBe(true);
  expect([...seen].some(id => id.startsWith("foreign-"))).toBe(false);
  expect(f.store.runs(1, 1054)[0]?.sequence).toBeGreaterThan(0);
});

test("stop awaits an in-flight scheduled drain and prevents all later work after store close", async () => {
  const f = await fixture(); const entered = deferred(), release = deferred();
  const errors: unknown[] = [];
  let calls = 0, active = 0, maximum = 0;
  const collector = f.collector({ onError: error => { errors.push(error); }, dispatch: async method => {
    calls++; active++; maximum = Math.max(maximum, active);
    if (method === "runtime.coding.events") { entered.resolve(); await release.promise; }
    active--;
    return method === "runtime.coding.events" ? globalPage() : runPage([event(1)], 0, 1);
  } });
  collector.track(binding());
  collector.start(1); collector.start(1);
  await entered.promise;
  try {
    // Timer delays are intentional here: verify no overlapping periodic work.
    await Bun.sleep(15);
    const stopping = collector.stop();
    let stopped = false; void stopping.then(() => { stopped = true; });
    await Bun.sleep(5);
    expect(stopped).toBe(false);
    release.resolve(); await stopping;
    const callsAtStop = calls;
    f.close();
    expect(collector.track(binding("after-stop"))).toBe("");
    await collector.drain(); collector.start(1);
    await Bun.sleep(10);
    expect(calls).toBe(callsAtStop);
    expect(maximum).toBe(1);
    expect(errors).toEqual([]);
  } finally { release.resolve(); }
});

test("stop cancels a pending timer before its first RPC", async () => {
  const f = await fixture(); let calls = 0;
  const collector = f.collector({ dispatch: async () => { calls++; return globalPage(); } });
  collector.start(20); await collector.stop(); f.close();
  await Bun.sleep(30);
  expect(calls).toBe(0);
});

test.each([0, -1, 0.5, NaN, Infinity, 2 ** 31])("start rejects unsafe interval %s without scheduling or throwing", async interval => {
  const f = await fixture(); const errors: unknown[] = []; let calls = 0;
  const collector = f.collector({ dispatch: async () => { calls++; return globalPage(); }, onError: error => { errors.push(error); } });
  expect(() => collector.start(interval)).not.toThrow();
  await Bun.sleep(5);
  expect(errors).toHaveLength(1); expect(calls).toBe(0);
});

test("periodic RPC failures and rejecting error callbacks never escape or stop later collection", async () => {
  const f = await fixture(); const success = deferred(); let attempts = 0, reports = 0;
  const collector = f.collector({
    onError: async () => { reports++; throw new Error("broken diagnostic sink"); },
    dispatch: async method => {
      if (method === "runtime.coding.events") {
        attempts++;
        if (attempts < 3) throw new Error("offline");
        success.resolve(); return globalPage();
      }
      return runPage([], 0);
    },
  });
  collector.start(1); await success.promise; await collector.stop();
  expect(attempts).toBe(3); expect(reports).toBe(2);
});

test("track and store failures remain best effort even when the diagnostic sink throws", async () => {
  const f = await fixture(); let reports = 0;
  const collector = f.collector({ dispatch: async () => globalPage(), onError: () => { reports++; throw new Error("sink failed"); } });
  f.store.registerRun = () => { throw new Error("storage unavailable"); };
  expect(collector.track(binding())).toBe("");
  f.store.runs = () => { throw new Error("store read unavailable"); };
  await collector.drain();
  expect(reports).toBe(2);
});

test("failure to mark one run gap cannot block another run", async () => {
  const f = await fixture(); const errors: unknown[] = [];
  const collector = f.collector({ onError: error => { errors.push(error); }, dispatch: async (method, params) => {
    if (method === "runtime.coding.events") return globalPage();
    if (params.run_id === "bad") throw { code: "not_found" };
    return runPage([event(1)], 0, 1);
  } });
  collector.track(binding("bad", 2000)); const good = collector.track(binding("good"));
  f.store.markGap = () => { throw new Error("gap write failed"); };
  await collector.drain();
  expect(errors.length).toBeGreaterThan(0);
  expect(f.store.cursor(good)).toBe(1);
});

test("newer arrivals cannot push an unfinished older run out of its fair turn", async () => {
  const f = await fixture(); const seen = new Set<string>();
  for (let index = 0; index < 128; index++) f.store.registerRun({ ...binding(`old-${index}`, index), runtimeIdentity });
  const collector = f.collector({ dispatch: async (method, params) => {
    if (method === "runtime.coding.events") return globalPage();
    seen.add(String(params.run_id)); return runPage([], 0);
  } });
  await collector.drain();
  // More arrivals than the run budget: plain OFFSET += 64 never reaches old-0.
  for (let turn = 0; turn < 3; turn++) {
    for (let index = 0; index < 100; index++) collector.track(binding(`new-${turn}-${index}`, 1000 + 100 * turn + index));
    await collector.drain();
  }
  expect(seen.has("old-0")).toBe(true);
  expect(Array.from({ length: 128 }, (_, index) => `old-${index}`).every(id => seen.has(id))).toBe(true);
});

test("retained source suffixes carry sequence gaps and fractional-second timestamps become milliseconds", async () => {
  const f = await fixture();
  const collector = f.collector({ dispatch: async method => method === "runtime.coding.events" ? globalPage() :
    runPage([event(5, { occurred_at: 1700000000.125 })], 0, 5, 5, "completed"),
  });
  const trace = collector.track(binding()); await collector.drain();
  expect(f.store.run(trace)).toMatchObject({ sequence: 5, coverage: "partial", gap: "sequence_gap" });
  expect(f.store.events(trace)).toMatchObject([{ sequence: 5, occurredAt: 1700000000125 }]);
});

test("a lost global CAS race retains discoveries but does not overwrite a newer checkpoint", async () => {
  const f = await fixture();
  const collector = f.collector({ dispatch: async (method, params) => {
    if (method === "runtime.coding.events") {
      expect(params.after_sequence).toBe(0);
      // Another collector has checkpointed further while this RPC was pending.
      f.store.advanceGlobalCursor(runtimeIdentity, 0, 20);
      return globalPage([globalEvent(2, "discovered")], 0, 2, 10);
    }
    return runPage([event(1)], 0, 1);
  } });
  await collector.drain();
  expect(f.store.globalCursor(runtimeIdentity)).toBe(20);
  expect(f.store.runs()).toMatchObject([{ publicRunId: "discovered", source: "unknown", sequence: 1 }]);
});

test("fair scanning handles equal timestamps and uses bounded store pages", async () => {
  const f = await fixture(); const seen = new Set<string>();
  for (let index = 0; index < 140; index++) f.store.registerRun({ ...binding(`tie-${index}`), runtimeIdentity });
  const read = f.store.runs.bind(f.store); let probes = 0;
  f.store.runs = (limit = 100, offset = 0) => {
    probes++; expect(limit).toBeLessThanOrEqual(64);
    return read(limit, offset);
  };
  const collector = f.collector({ dispatch: async (method, params) => {
    if (method === "runtime.coding.events") return globalPage();
    seen.add(String(params.run_id)); return runPage([], 0);
  } });
  for (let turn = 0; turn < 3; turn++) {
    probes = 0; await collector.drain(); expect(probes).toBeLessThanOrEqual(109);
  }
  expect(seen.size).toBe(140);
});

// A malformed discovery row may never pin the durable cursor, and may never take
// its well-formed siblings on the same page with it.
const malformedRunIds: Array<[string, unknown]> = [
  ["null", null], ["empty", ""], ["control character", "run\u0007id"], ["600 characters", "r".repeat(600)],
  ["leading space", " public-run"], ["trailing newline", "public-run\n"], ["number", 7], ["nested object", { run_id: "public-run" }],
];
test.each(malformedRunIds)("one malformed coding_run_id (%s) is skipped without pinning discovery", async (_label, id) => {
  const f = await fixture(); const errors: unknown[] = [];
  const { telemetryDiagnostic } = await import("../src/telemetry/collector.ts");
  const poisoned = { ...globalEvent(2, "ignored"), data: { coding_run_id: id, task_id: "raw-task" } };
  const collector = f.collector({ onError: error => { errors.push(error); }, dispatch: async (method, params) => {
    if (method === "runtime.coding.events") return Number(params.after_sequence) === 0
      ? globalPage([globalEvent(1, "first"), poisoned, globalEvent(3, "second", "attempt.started")], 0, 3)
      : globalPage([], 3);
    return runPage([event(1)], 0, 1, 1, "completed");
  } });
  await collector.drain(); await collector.drain(); await collector.drain();
  expect(f.store.globalCursor(runtimeIdentity)).toBe(3);
  expect(f.store.runs().map(run => run.publicRunId).sort()).toEqual(["first", "second"]);
  expect(f.store.runs().every(run => run.sequence === 1)).toBe(true);
  expect(errors.map(error => telemetryDiagnostic(error))).toEqual(["telemetry_discovery_row_skipped"]);
});

test("a terminal, fully collected run costs no further RPC or write transaction", async () => {
  const f = await fixture();
  const ingest = spyOn(TelemetryStore.prototype, "ingestPage"), register = spyOn(TelemetryStore.prototype, "registerRun");
  const advance = spyOn(TelemetryStore.prototype, "advanceGlobalCursor"), gap = spyOn(TelemetryStore.prototype, "markGap");
  cleanups.push(() => { ingest.mockRestore(); register.mockRestore(); advance.mockRestore(); gap.mockRestore(); });
  let polls = 0;
  const collector = f.collector({ dispatch: async method => {
    if (method === "runtime.coding.events") return globalPage();
    polls++; return runPage([event(1)], 0, 1, 1, "completed");
  } });
  const trace = collector.track(binding());
  await collector.drain();
  expect(polls).toBe(1);
  expect(f.store.run(trace)).toMatchObject({ status: "completed", sequence: 1, latestSequence: 1, coverage: "retained", gap: null });
  ingest.mockClear(); register.mockClear(); advance.mockClear(); gap.mockClear();
  for (let turn = 0; turn < 5; turn++) await collector.drain();
  expect(polls).toBe(1);
  expect(ingest).not.toHaveBeenCalled();
  expect(register).not.toHaveBeenCalled();
  expect(advance).not.toHaveBeenCalled();
  expect(gap).not.toHaveBeenCalled();
});

test("retirement never hides a run whose collection can still change", async () => {
  const f = await fixture(); const polls: string[] = [];
  const collector = f.collector({ dispatch: async (method, params) => {
    if (method === "runtime.coding.events") return globalPage();
    const id = String(params.run_id), after = Number(params.after_sequence);
    polls.push(id);
    // Terminal, but the source high-water mark is still ahead of the collection.
    return runPage([event(after + 1, { run_id: `stream-${id}` })], after, after + 1, 4, "completed");
  } });
  collector.track(binding("incomplete", 2000));
  const gapped = collector.track(binding("gapped"));
  f.store.markGap(gapped, "sequence_gap");
  await collector.drain(); await collector.drain();
  expect(polls).toEqual(["incomplete", "gapped", "incomplete", "gapped"]);
});

test("a permanent diagnostic is released once, then at most once per window", async () => {
  const { createDiagnosticLimiter } = await import("../src/observability/diagnostic-limiter.ts");
  const release = createDiagnosticLimiter(20);
  expect(release("telemetry_collection_failed")).toBe(true);
  expect(release("telemetry_collection_failed")).toBe(false);
  expect(release("telemetry_discovery_row_skipped")).toBe(true); // Independent codes stay independent.
  await Bun.sleep(25);
  expect(release("telemetry_collection_failed")).toBe(true);
  expect(release("telemetry_collection_failed")).toBe(false);
  // A clock that steps backwards (NTP, VM resume, a mocked future release) must
  // release the code again rather than freeze it for the size of the jump.
  const stepped = createDiagnosticLimiter(60_000);
  setSystemTime(Date.now() + 120_000);
  expect(stepped("telemetry_collection_failed")).toBe(true);
  setSystemTime();
  expect(stepped("telemetry_collection_failed")).toBe(true);
});

import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { TelemetryAttributionStore } from "../src/telemetry/attribution.ts";
import { TelemetryStore } from "../src/telemetry/store.ts";
import type { RuntimeTelemetryOptions } from "../src/telemetry/runtime-telemetry.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { setSystemTime(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const runtimeIdentity = "runtime-a";
const input = (clientRequestId = "request-a") => ({
  runtimeSessionId: "session-a", clientRequestId, source: "conversation" as const,
  startedAt: 1_800_000_000_123, agentId: "host-agent", agentRevision: 7, installationId: "host-installation",
  correlationId: "host-correlation", modelId: "host-model",
});
const page = (after = 0, events: unknown[] = [], next = after) => ({
  events, after_sequence: after, next_sequence: next, latest_sequence: next, has_more: false,
});
const runPage = (after = 0, events: unknown[] = [], next = after) => ({ ...page(after, events, next), run_status: "completed" });
const event = (sequence = 1) => ({
  cursor: sequence + 10, projection_position: sequence + 20,
  run_id: "physical-stream", sequence, contract_version: 2, type: "model.usage", occurred_at: 1_800_000_001.125,
  data: { status: "observed", input_tokens: 10, output_tokens: 2, cache_semantics: "subset_of_input" },
});
const notFound = () => Object.assign(new Error("sensitive RPC failure must not escape"), { code: "not_found" });
const emptyDispatch: RuntimeTelemetryOptions["dispatch"] = async (method, params) => {
  if (method === "runtime.coding.events") return page(Number(params.after_sequence));
  if (method === "runtime.coding.run_events") return runPage(Number(params.after_sequence));
  throw notFound();
};
async function fixture() {
  // Keep the first RED an assertion failure rather than a missing-module error.
  expect(await Bun.file(resolve(import.meta.dir, "../src/telemetry/runtime-telemetry.ts")).exists()).toBe(true);
  const { RuntimeTelemetry } = await import("../src/telemetry/runtime-telemetry.ts");
  const root = mkdtempSync(join(tmpdir(), "voxloom-runtime-telemetry-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    create(options: Partial<RuntimeTelemetryOptions> = {}) {
      const telemetry = new RuntimeTelemetry({ root, runtimeIdentity, dispatch: emptyDispatch, ...options });
      cleanups.push(() => telemetry.close());
      return telemetry;
    },
    ledger() {
      const store = new TelemetryAttributionStore(join(root, "telemetry-submissions.sqlite"));
      cleanups.push(() => store.close());
      return store;
    },
    runs() {
      const store = new TelemetryStore(join(root, "telemetry.sqlite"), { readonly: true });
      try { return store.runs(1000); } finally { store.close(); }
    },
    facts(traceId: string) {
      const store = new TelemetryStore(join(root, "telemetry.sqlite"), { readonly: true });
      try { return store.events(traceId); } finally { store.close(); }
    },
  };
}

test("failed ledger initialization closes the previously opened fact database", async () => {
  const f = await fixture();
  const invalid = new Database(join(f.root, "telemetry-submissions.sqlite"), { create: true });
  invalid.exec("PRAGMA user_version=99"); invalid.close();
  const closed = spyOn(TelemetryStore.prototype, "close");
  cleanups.push(() => closed.mockRestore());
  expect(() => f.create()).toThrow("Unsupported telemetry attribution schema");
  expect(closed).toHaveBeenCalledTimes(1);
});

test("prepare is durable before submission and accepted tracks original attribution before onStarted", async () => {
  const f = await fixture();
  const telemetry = f.create();
  const key = telemetry.prepare(input());
  expect(key).toEqual({ runtimeIdentity, runtimeSessionId: "session-a", clientRequestId: "request-a" });
  const ledger = f.ledger();
  expect(ledger.resolve(key)).toMatchObject({ ...input(), runtimeIdentity, publicRunId: null });
  expect(f.runs()).toEqual([]);
  telemetry.accepted(key, "public-run");
  // This is what a caller's synchronous onStarted observes.
  expect(ledger.resolve(key)?.publicRunId).toBe("public-run");
  expect(f.runs()).toHaveLength(1);
  expect(f.runs()[0]).toMatchObject({
    publicRunId: "public-run", runtimeIdentity, source: "conversation", startedAt: input().startedAt,
    agentId: "host-agent", agentRevision: 7, installationId: "host-installation", taskId: null, attemptId: null,
    correlationId: "host-correlation", modelId: "host-model",
  });
  telemetry.prepare({ ...input(), startedAt: input().startedAt + 100 });
  telemetry.accepted(key, "public-run");
  expect(f.runs()).toHaveLength(1);
  expect(f.runs()[0]?.startedAt).toBe(input().startedAt);
});

const lookup = (clientRequestId: string, publicRunId = `public-${clientRequestId}`, sessionId = "session-a") => ({
  receipt: { run_id: publicRunId, client_request_id: clientRequestId, status: "resolving_intent" },
  run: { run_id: publicRunId, session_id: sessionId, client_request_id: clientRequestId },
});

test("restart reconciles acceptance missing its host callback without resubmitting", async () => {
  const f = await fixture();
  const first = f.create();
  const key = first.prepare(input());
  await first.close();
  expect(f.ledger().resolve(key)?.publicRunId).toBeNull();
  const calls: string[] = [];
  const second = f.create({ dispatch: async (method, params) => {
    calls.push(method);
    if (method === "runtime.coding.lookup_submission") {
      expect(params).toEqual({ session_id: "session-a", client_request_id: "request-a" });
      return lookup("request-a");
    }
    if (method === "runtime.coding.run_events") return runPage(0, [event()], 1);
    return emptyDispatch(method, params);
  } });
  await second.flush();
  expect(f.ledger().resolve(key)?.publicRunId).toBe("public-request-a");
  expect(f.runs()[0]).toMatchObject({ publicRunId: "public-request-a", agentId: "host-agent", startedAt: input().startedAt, sequence: 1 });
  expect(f.facts(f.runs()[0]!.traceId)[0]?.occurredAt).toBe(1_800_000_001_125);
  expect(calls).toEqual(["runtime.coding.lookup_submission", "runtime.coding.events", "runtime.coding.run_events"]);
});

test("restart recovers a ledger binding committed before collector.track even without global rediscovery", async () => {
  const f = await fixture();
  const ledger = f.ledger();
  const record = { ...input(), runtimeIdentity };
  ledger.prepare(record);
  ledger.bind(record, "already-accepted"); // Crash point: no telemetry run yet.
  const calls: string[] = [];
  const telemetry = f.create({ dispatch: async (method, params) => { calls.push(method); return emptyDispatch(method, params); } });
  expect(f.runs()).toEqual([]);
  await telemetry.flush();
  expect(f.runs()[0]).toMatchObject({ publicRunId: "already-accepted", source: "conversation", agentId: "host-agent", taskId: null });
  expect(calls).toEqual(["runtime.coding.events", "runtime.coding.run_events"]);
});

test.each([false, true])("recovery is bounded and fair past 1000 pending rows (bindings shrink queue: %s)", async accepts => {
  const f = await fixture();
  const seen = new Set<string>();
  let lookups = 0;
  const telemetry = f.create({ dispatch: async (method, params) => {
    if (method === "runtime.coding.lookup_submission") {
      const request = String(params.client_request_id); seen.add(request); lookups++;
      if (accepts) return lookup(request);
      throw Object.assign(new Error("not accepted yet"), { code: seen.size % 2 ? "pending" : "not_found" });
    }
    return emptyDispatch(method, params);
  } });
  const ledger = f.ledger();
  for (let index = 0; index < 1005; index++) ledger.prepare({ ...input(`request-${index}`), runtimeIdentity });
  for (let turn = 0; turn < 11; turn++) {
    const previous = lookups;
    await telemetry.flush();
    expect(lookups - previous).toBeGreaterThan(0);
    expect(lookups - previous).toBeLessThanOrEqual(100);
  }
  expect(seen.size).toBe(1005);
  if (accepts) expect(ledger.pending(runtimeIdentity)).toEqual([]);
  else {
    expect(ledger.pending(runtimeIdentity)).toHaveLength(100);
    await telemetry.flush();
    expect(lookups).toBeGreaterThan(1005); // Exhaustion wraps for future retries.
  }
});

const corruptLookups: Array<[string, (value: ReturnType<typeof lookup>) => unknown]> = [
  ["foreign session", value => ({ ...value, run: { ...value.run, session_id: "foreign-session" } })],
  ["foreign request", value => ({ ...value, run: { ...value.run, client_request_id: "foreign-request" } })],
  ["receipt/run disagreement", value => ({ ...value, receipt: { ...value.receipt, run_id: "foreign-run" } })],
  ["foreign receipt request", value => ({ ...value, receipt: { ...value.receipt, client_request_id: "foreign-request" } })],
  ["foreign receipt session", value => ({ ...value, receipt: { ...value.receipt, session_id: "foreign-session" } })],
  ["missing receipt", value => ({ run: value.run })],
  ["missing request", value => ({ ...value, run: { ...value.run, client_request_id: undefined } })],
  ["empty session", value => ({ ...value, run: { ...value.run, session_id: "" } })],
  ["invalid run ID", value => ({ ...value, run: { ...value.run, run_id: " public-run " } })],
  ["pending success", () => ({ status: "pending" })],
  ["null result", () => null],
];
test.each(corruptLookups)("lookup never binds malformed success: %s", async (_label, corrupt) => {
  const f = await fixture();
  const telemetry = f.create({ dispatch: async (method, params) => method === "runtime.coding.lookup_submission"
    ? corrupt(lookup("request-a")) : emptyDispatch(method, params) });
  const key = telemetry.prepare(input());
  await telemetry.flush();
  expect(f.ledger().resolve(key)?.publicRunId).toBeNull();
  expect(f.runs()).toEqual([]);
});

test("get_run resolves only identifiers from its actual public run document and binds own durable attribution", async () => {
  const f = await fixture();
  let reads = 0;
  const publicRun = lookup("request-a", "discovered").run;
  Object.defineProperty(publicRun, "prompt", { get() { throw new Error("must not inspect prompt"); } });
  Object.defineProperty(publicRun, "result_message", { get() { throw new Error("must not inspect output"); } });
  const telemetry = f.create({ dispatch: async (method, params) => {
    if (method === "runtime.coding.get_run") {
      reads++;
      expect(params).toEqual({ run_id: "discovered" });
      return { run: publicRun, task: { task_id: "foreign-runtime-task" } };
    }
    return emptyDispatch(method, params);
  } });
  const key = telemetry.prepare(input());
  expect(await telemetry.resolveAttribution("discovered")).toMatchObject({ source: "conversation", startedAt: input().startedAt, agentId: "host-agent", taskId: null });
  expect(f.ledger().resolve(key)?.publicRunId).toBe("discovered");
  expect(await telemetry.resolveAttribution("discovered")).toMatchObject({ agentId: "host-agent", attemptId: null });
  expect(reads).toBe(1); // Durable forRun wins before any RPC.
});

test.each(["run", "session", "request", "unknown", "conflict"])("get_run does not infer attribution for %s mismatch", async kind => {
  const f = await fixture();
  const publicRun = lookup("request-a", "discovered").run;
  if (kind === "run") publicRun.run_id = "raw-child";
  if (kind === "session") publicRun.session_id = "another-session";
  if (kind === "request" || kind === "unknown") publicRun.client_request_id = "another-request";
  const telemetry = f.create({ dispatch: async (method, params) => method === "runtime.coding.get_run"
    ? { run: { ...publicRun, task_id: "runtime-task", agent_id: "runtime-agent" } } : emptyDispatch(method, params) });
  const key = telemetry.prepare(input());
  if (kind === "conflict") telemetry.accepted(key, "original-public");
  expect(await telemetry.resolveAttribution("discovered")).toBeNull();
  expect(f.ledger().resolve(key)?.publicRunId).toBe(kind === "conflict" ? "original-public" : null);
});

test("runtime identities cannot bind or discover each other's ledger even with reused run/session/request IDs", async () => {
  const f = await fixture();
  const first = f.create();
  const firstKey = first.prepare({ ...input(), agentId: "agent-a" });
  const second = f.create({ runtimeIdentity: "runtime-b", dispatch: async (method, params) => method === "runtime.coding.get_run"
    ? { run: lookup("request-a", "shared-public").run } : emptyDispatch(method, params) });
  expect(() => second.accepted(firstKey, "shared-public")).toThrow();
  expect(f.ledger().resolve(firstKey)?.publicRunId).toBeNull();
  expect(await second.resolveAttribution("shared-public")).toBeNull();
  first.accepted(firstKey, "shared-public");
  const secondKey = second.prepare({ ...input(), agentId: "agent-b" });
  second.accepted(secondKey, "shared-public");
  expect(f.runs().map(run => [run.runtimeIdentity, run.agentId]).sort()).toEqual([["runtime-a", "agent-a"], ["runtime-b", "agent-b"]]);
  expect(await second.resolveAttribution("shared-public")).toMatchObject({ agentId: "agent-b" });
});

test("safe diagnostics and SQLite contain no Runtime prompt, credential, result body or fabricated task", async () => {
  const f = await fixture();
  const secret = "PRIVATE_PROMPT_AND_CREDENTIAL_SENTINEL";
  const errors: string[] = [];
  let fail = false;
  const telemetry = f.create({ onError: code => { errors.push(code); }, dispatch: async (method, params) => {
    if (fail) throw Object.assign(new Error(secret), { code: secret, body: secret });
    if (method === "runtime.coding.lookup_submission") throw notFound();
    if (method === "runtime.coding.get_run") return {
      run: { ...lookup("request-a", "discovered").run, prompt: secret, result_message: secret, token: secret, task_id: "runtime-task", agent_id: "runtime-agent" },
      task: { message: secret }, client_input: { prompt: { text: secret } },
    };
    if (method === "runtime.coding.events" && params.after_sequence === 0) return page(0, [{
      sequence: 1, type: "task.created", occurred_at: 1_800_000_001.125,
      data: { coding_run_id: "discovered", task_id: "runtime-task", agent_id: "runtime-agent", prompt: secret },
    }], 1);
    if (method === "runtime.coding.run_events" && params.after_sequence === 0) return runPage(0, [{ ...event(), prompt: secret, data: { ...event().data, api_key: secret, body: secret } }], 1);
    return emptyDispatch(method, params);
  } });
  telemetry.prepare({ ...input(), prompt: secret } as ReturnType<typeof input>);
  await telemetry.flush();
  expect(f.runs()[0]).toMatchObject({ source: "conversation", agentId: "host-agent", taskId: null, attemptId: null });
  fail = true;
  await telemetry.flush();
  await telemetry.close();
  expect(errors.length).toBeGreaterThan(0);
  expect(errors.every(code => typeof code === "string" && /^telemetry_[a-z_]+$/.test(code))).toBe(true);
  expect(JSON.stringify(errors)).not.toContain(secret);
  for (const name of readdirSync(f.root)) expect(readFileSync(join(f.root, name)).includes(Buffer.from(secret))).toBe(false);
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test("accepted accepts a host session/request key without a caller-supplied runtime identity", async () => {
  const f = await fixture();
  const telemetry = f.create();
  telemetry.prepare(input());
  telemetry.accepted({ runtimeSessionId: "session-a", clientRequestId: "request-a" }, "public-run");
  expect(f.runs()[0]).toMatchObject({ runtimeIdentity, publicRunId: "public-run", agentId: "host-agent" });
});

test("overlapping flush calls coalesce without concurrent Runtime reads", async () => {
  const f = await fixture();
  const entered = deferred(), release = deferred();
  let calls = 0, active = 0, peak = 0;
  const telemetry = f.create({ dispatch: async (method, params) => {
    active++; peak = Math.max(peak, active); calls++;
    if (calls === 1) { entered.resolve(); await release.promise; }
    try { return await emptyDispatch(method, params); } finally { active--; }
  } });
  telemetry.prepare(input());
  const first = telemetry.flush();
  await entered.promise;
  const second = telemetry.flush(), third = telemetry.flush();
  release.resolve();
  await Promise.all([first, second, third]);
  expect(peak).toBe(1);
  expect(calls).toBe(2); // One submission lookup and one global event page.
});

test("close waits for the current flush then final-drains while Runtime is alive and forbids later writes", async () => {
  const f = await fixture();
  const entered = deferred(), release = deferred();
  let alive = true, calls = 0;
  const telemetry = f.create({ dispatch: async (method, params) => {
    expect(alive).toBe(true);
    calls++;
    if (method === "runtime.coding.run_events") {
      // The source high-water mark stays ahead, so the run is never retired and
      // the final drain still has a suffix to collect.
      if (params.after_sequence === 0) {
        entered.resolve(); await release.promise;
        return { events: [event()], after_sequence: 0, next_sequence: 1, latest_sequence: 2, has_more: true, run_status: "running" };
      }
      if (params.after_sequence === 1) return runPage(1, [event(2)], 2);
    }
    return emptyDispatch(method, params);
  } });
  const key = telemetry.prepare(input());
  telemetry.accepted(key, "public-run");
  const flushing = telemetry.flush();
  await entered.promise;
  let closed = false;
  const closing = telemetry.close().then(() => { closed = true; });
  await Promise.resolve();
  expect(closed).toBe(false);
  release.resolve();
  await Promise.all([flushing, closing]);
  alive = false;
  expect(f.runs()[0]).toMatchObject({ sequence: 2, coverage: "retained" });
  const before = calls;
  expect(() => telemetry.prepare(input("late"))).toThrow("telemetry_closed");
  expect(() => telemetry.accepted(key, "late")).toThrow("telemetry_closed");
  expect(await telemetry.resolveAttribution("late")).toBeNull();
  telemetry.start();
  await telemetry.flush();
  await telemetry.close();
  expect(calls).toBe(before);
  expect(f.ledger().resolve({ ...key, clientRequestId: "late" })).toBeNull();
  expect(f.runs()[0]?.sequence).toBe(2);
});

test("start uses one bounded non-overlapping timer and close cancels future scheduling", async () => {
  const f = await fixture();
  const timers: Array<() => unknown> = [];
  const realSetTimeout = globalThis.setTimeout;
  const handles: Array<ReturnType<typeof setTimeout>> = [];
  const clock = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => unknown, delay: number) => {
    expect(delay).toBe(1000);
    timers.push(callback);
    const handle = realSetTimeout(() => {}, 60_000);
    handle.unref(); handles.push(handle);
    return handle;
  }) as typeof setTimeout);
  cleanups.push(() => { clock.mockRestore(); for (const handle of handles) clearTimeout(handle); });
  const entered = deferred(), release = deferred();
  let calls = 0;
  const telemetry = f.create({ dispatch: async (method, params) => {
    if (++calls === 1) { entered.resolve(); await release.promise; }
    return emptyDispatch(method, params);
  } });
  telemetry.start(); telemetry.start();
  expect(timers).toHaveLength(1);
  const ticking = timers[0]!();
  await entered.promise;
  expect(timers).toHaveLength(1);
  release.resolve();
  await ticking;
  expect(timers).toHaveLength(2);
  await telemetry.close();
  const before = calls;
  await timers[1]!(); // A callback already queued before cancellation is harmless.
  expect(calls).toBe(before);
  expect(timers).toHaveLength(2);
});

test("source loss preserves retained metadata and original attribution across restart", async () => {
  const f = await fixture();
  // The first owner never finishes the run, so the source high-water mark stays
  // ahead and a later purge must still be recorded as an explicit loss.
  const partial = (after: number) => ({ events: [event(after + 1)], after_sequence: after, next_sequence: after + 1,
    latest_sequence: 3, has_more: true, run_status: "running" });
  const first = f.create({ dispatch: async (method, params) => method === "runtime.coding.run_events"
    ? partial(Number(params.after_sequence)) : emptyDispatch(method, params) });
  const key = first.prepare({ ...input(), source: "coding", taskId: "real-host-task", attemptId: "real-host-attempt" });
  first.accepted(key, "public-run");
  await first.flush();
  await first.close();
  expect(f.runs()[0]).toMatchObject({ sequence: 2, latestSequence: 3, gap: null });
  const second = f.create({ dispatch: async () => { throw notFound(); } });
  await second.flush();
  expect(f.runs()[0]).toMatchObject({ sequence: 2, coverage: "partial", gap: "not_found", agentId: "host-agent", taskId: "real-host-task", attemptId: "real-host-attempt" });
  expect(f.facts(f.runs()[0]!.traceId)).toHaveLength(2);
});

test("a completed, fully collected run is retired and a later purge cannot degrade it", async () => {
  const f = await fixture();
  const first = f.create({ dispatch: async (method, params) => method === "runtime.coding.run_events" && params.after_sequence === 0
    ? runPage(0, [event()], 1) : emptyDispatch(method, params) });
  const key = first.prepare(input());
  first.accepted(key, "public-run");
  await first.flush();
  await first.close();
  expect(f.runs()[0]).toMatchObject({ sequence: 1, latestSequence: 1, status: "completed", coverage: "retained", gap: null });
  let polls = 0;
  const second = f.create({ dispatch: async (method, params) => {
    if (method === "runtime.coding.run_events") polls++;
    return emptyDispatch(method, params);
  } });
  await second.flush(); await second.close();
  expect(polls).toBe(0);
  expect(f.runs()[0]).toMatchObject({ sequence: 1, coverage: "retained", gap: null });
});

test("later aliased submissions cannot fill missing original task/attempt attribution", async () => {
  const f = await fixture();
  const telemetry = f.create();
  const original = telemetry.prepare(input());
  telemetry.accepted(original, "public-run");
  const later = telemetry.prepare({ ...input("later-request"), source: "coding", taskId: "later-task", attemptId: "later-attempt", startedAt: input().startedAt + 1 });
  telemetry.accepted(later, "public-run");
  await telemetry.flush();
  expect(await telemetry.resolveAttribution("public-run")).toMatchObject({ source: "conversation", taskId: null, attemptId: null });
  expect(f.runs()[0]).toMatchObject({ source: "conversation", startedAt: input().startedAt, taskId: null, attemptId: null });
});

test("a preparation database failure is fail-closed and exposes only a fixed safe diagnostic", async () => {
  const f = await fixture();
  const errors: string[] = [];
  const telemetry = f.create({ onError: code => { errors.push(code); } });
  const db = new Database(join(f.root, "telemetry-submissions.sqlite"));
  cleanups.push(() => db.close());
  db.exec("CREATE TRIGGER simulate_storage_failure BEFORE INSERT ON submissions BEGIN SELECT RAISE(ABORT, 'PRIVATE_DATABASE_FAILURE_SENTINEL'); END");
  expect(() => telemetry.prepare(input())).toThrow("telemetry_prepare_failed");
  expect(errors).toEqual(["telemetry_prepare_failed"]);
  expect(f.ledger().pending(runtimeIdentity)).toEqual([]);
  expect(f.runs()).toEqual([]);
});

test("a binding database failure exposes only a fixed safe diagnostic and does not track", async () => {
  const f = await fixture();
  const errors: string[] = [];
  const telemetry = f.create({ onError: code => { errors.push(code); } });
  const key = telemetry.prepare(input());
  const db = new Database(join(f.root, "telemetry-submissions.sqlite"));
  cleanups.push(() => db.close());
  db.exec("CREATE TRIGGER simulate_storage_failure BEFORE UPDATE ON submissions BEGIN SELECT RAISE(ABORT, 'PRIVATE_DATABASE_FAILURE_SENTINEL'); END");
  expect(() => telemetry.accepted(key, "public-run")).toThrow("telemetry_accept_failed");
  expect(errors).toEqual(["telemetry_accept_failed"]);
  expect(f.ledger().resolve(key)?.publicRunId).toBeNull();
  expect(f.runs()).toEqual([]);
});

test("rejected or still-pending submissions remain silent and cannot replace an accepted reply's original attribution", async () => {
  const f = await fixture();
  const errors: string[] = [];
  const telemetry = f.create({ onError: code => { errors.push(code); }, dispatch: async (method, params) => {
    if (method === "runtime.coding.lookup_submission") throw Object.assign(new Error("private rejected submission"), {
      code: params.client_request_id === "pending" ? "pending" : "not_found",
    });
    if (method === "runtime.coding.run_events" && params.after_sequence === 0) return runPage(0, [event(), event(2)], 2);
    if (method === "runtime.coding.get_run") throw new Error("bound original and reply must not need get_run");
    return emptyDispatch(method, params);
  } });
  const original = telemetry.prepare(input());
  telemetry.accepted(original, "public-original");
  for (const request of ["generated-input", "too-long-reply", "image-reply", "pending"]) telemetry.prepare(input(request));
  const reply = telemetry.prepare({ ...input("reply"), correlationId: "reply-correlation" });
  telemetry.accepted(reply, "public-original"); // Authoritative callback can alias another client_request_id.
  await telemetry.flush();
  expect(f.runs()[0]).toMatchObject({ publicRunId: "public-original", sequence: 2, correlationId: "host-correlation", taskId: null });
  expect(f.ledger().pending(runtimeIdentity)).toHaveLength(4);
  expect(errors).toEqual([]);
});

test("an in-flight direct resolution cannot bind or write after close", async () => {
  const f = await fixture();
  const entered = deferred(), release = deferred();
  const telemetry = f.create({ dispatch: async (method, params) => {
    if (method === "runtime.coding.get_run") { entered.resolve(); await release.promise; return { run: lookup("request-a", "late-public").run }; }
    return emptyDispatch(method, params);
  } });
  const key = telemetry.prepare(input());
  const resolution = telemetry.resolveAttribution("late-public");
  await entered.promise;
  await telemetry.close();
  release.resolve();
  expect(await resolution).toBeNull();
  expect(f.ledger().resolve(key)?.publicRunId).toBeNull();
  expect(f.runs()).toEqual([]);
});

/** Counts every store call that opens a write transaction (synchronous=FULL). */
function writeSpies() {
  const spies = [spyOn(TelemetryStore.prototype, "registerRun"), spyOn(TelemetryStore.prototype, "ingestPage"),
    spyOn(TelemetryStore.prototype, "markGap"), spyOn(TelemetryStore.prototype, "advanceGlobalCursor")];
  cleanups.push(() => { for (const spy of spies) spy.mockRestore(); });
  return { count: () => spies.reduce((total, spy) => total + spy.mock.calls.length, 0), clear: () => { for (const spy of spies) spy.mockClear(); } };
}

test("a terminal, fully collected run costs no further RPC or write transaction", async () => {
  const f = await fixture(); const writes = writeSpies();
  let runEvents = 0;
  const telemetry = f.create({ dispatch: async (method, params) => {
    if (method === "runtime.coding.run_events") { runEvents++; return runPage(0, [event()], 1); }
    return emptyDispatch(method, params);
  } });
  const key = telemetry.prepare(input());
  telemetry.accepted(key, "public-run");
  await telemetry.flush();
  expect(runEvents).toBe(1);
  expect(f.runs()[0]).toMatchObject({ publicRunId: "public-run", status: "completed", sequence: 1, latestSequence: 1, coverage: "retained", gap: null });
  writes.clear();
  for (let turn = 0; turn < 5; turn++) await telemetry.flush();
  expect(runEvents).toBe(1);
  expect(writes.count()).toBe(0);
});

test("the bound-submission replay is a one-shot startup pass, not a per-turn sweep", async () => {
  const f = await fixture(); const writes = writeSpies();
  const ledger = f.ledger();
  for (const request of ["request-a", "request-b", "request-c"]) {
    const record = { ...input(request), runtimeIdentity };
    ledger.prepare(record);
    ledger.bind(record, `public-${request}`); // Crash window: bound but never tracked.
  }
  const telemetry = f.create({ dispatch: emptyDispatch });
  await telemetry.flush();
  expect(f.runs().map(run => run.publicRunId).sort()).toEqual(["public-request-a", "public-request-b", "public-request-c"]);
  expect(writes.count()).toBeGreaterThan(0);
  writes.clear();
  for (let turn = 0; turn < 5; turn++) await telemetry.flush();
  expect(writes.count()).toBe(0);
});

test("an unresolvable discovered run is queried and diagnosed once, not every turn", async () => {
  const f = await fixture(); const errors: string[] = [];
  let getRun = 0, runEvents = 0;
  const telemetry = f.create({ onError: code => { errors.push(code); }, dispatch: async (method, params) => {
    if (method === "runtime.coding.get_run") { getRun++; throw notFound(); }
    if (method === "runtime.coding.events" && params.after_sequence === 0) return page(0, [{
      sequence: 1, type: "task.created", occurred_at: 1_800_000_001.125, data: { coding_run_id: "discovered" },
    }], 1);
    // Stay live so retirement cannot be what bounds the attribution lookups.
    if (method === "runtime.coding.run_events") {
      const after = Number(params.after_sequence); runEvents++;
      return { ...runPage(after, [event(after + 1)], after + 1), run_status: "running" };
    }
    return emptyDispatch(method, params);
  } });
  for (let turn = 0; turn < 5; turn++) await telemetry.flush();
  expect(getRun).toBe(1);
  expect(runEvents).toBe(5);
  expect(errors).toEqual(["telemetry_attribution_failed"]);
  expect(f.runs()[0]).toMatchObject({ publicRunId: "discovered", source: "unknown", sequence: 5 });
});

test("a negatively cached attribution is retried once its window expires", async () => {
  const f = await fixture();
  let getRun = 0;
  const telemetry = f.create({ dispatch: async (method, params) => {
    if (method === "runtime.coding.get_run") { getRun++; throw notFound(); }
    return emptyDispatch(method, params);
  } });
  expect(await telemetry.resolveAttribution("discovered")).toBeNull();
  expect(await telemetry.resolveAttribution("discovered")).toBeNull();
  expect(getRun).toBe(1);
  try {
    setSystemTime(new Date(Date.now() + 61 * 60 * 1000));
    expect(await telemetry.resolveAttribution("discovered")).toBeNull();
    expect(getRun).toBe(2);
  } finally { setSystemTime(); }
});

test("a pruned run that has not finished keeps collecting its remaining facts", async () => {
  const f = await fixture();
  let polls = 0;
  const telemetry = f.create({ dispatch: async (method, params) => {
    if (method !== "runtime.coding.run_events") return emptyDispatch(method, params);
    const after = Number(params.after_sequence);
    polls++;
    // The Run is still open on the first page; the source produces one more fact
    // and only then reports the Run completed.
    return after === 0
      ? { ...runPage(0, [event(1)], 1), run_status: "running" }
      : runPage(after, [event(after + 1)], after + 1);
  } });
  telemetry.accepted(telemetry.prepare(input("live-pruned-run")), "live-pruned-run");
  await telemetry.flush();
  expect(polls).toBe(1);
  const traceId = f.runs()[0]!.traceId;
  const store = new TelemetryStore(join(f.root, "telemetry.sqlite"));
  try { store.db.query("UPDATE telemetry_runs SET gap=? WHERE trace_id=?").run("pruned_before_2026-08-29T00:00:00.000Z", traceId); } finally { store.close(); }
  // A pruned prefix never returns, but it is not an excuse to drop the unread
  // suffix of a Run that is still live.
  await telemetry.flush();
  expect(polls).toBe(2);
  const run = f.runs()[0]!;
  expect(run.status).toBe("completed");
  expect(run.sequence).toBe(2);
  expect(run.gap).toMatch(/^pruned_before_/u);
  expect(f.facts(traceId).map(item => item.sequence)).toEqual([1, 2]);
});

test("a run whose facts retention pruned stays settled and costs no further RPC", async () => {
  const f = await fixture();
  let polls = 0;
  const telemetry = f.create({ dispatch: async (method, params) => {
    if (method === "runtime.coding.run_events") polls++;
    return emptyDispatch(method, params);
  } });
  telemetry.accepted(telemetry.prepare(input("pruned-run")), "pruned-run");
  await telemetry.flush();
  expect(polls).toBe(1);
  const traceId = f.runs()[0]!.traceId;
  // Retention labels the pruned range explicitly on the run row.
  const store = new TelemetryStore(join(f.root, "telemetry.sqlite"));
  try { store.db.query("UPDATE telemetry_runs SET gap=? WHERE trace_id=?").run("pruned_before_2026-08-29T00:00:00.000Z", traceId); } finally { store.close(); }
  for (let turn = 0; turn < 4; turn++) await telemetry.flush();
  expect(polls).toBe(1);
  expect(f.runs().map(run => run.gap)).toEqual(["pruned_before_2026-08-29T00:00:00.000Z"]);
});

test("purged runs are marked once and then cost neither an RPC nor a per-tick warning", async () => {
  const f = await fixture(); const errors: string[] = [];
  let polls = 0;
  const telemetry = f.create({ onError: code => { errors.push(code); }, dispatch: async (method, params) => {
    if (method === "runtime.coding.run_events") { polls++; throw notFound(); }
    return emptyDispatch(method, params);
  } });
  for (const id of ["purged-a", "purged-b", "purged-c"]) telemetry.accepted(telemetry.prepare(input(id)), id);
  for (let turn = 0; turn < 5; turn++) await telemetry.flush();
  expect(polls).toBe(3);
  expect(errors).toEqual(["telemetry_collection_failed"]);
  expect(f.runs().map(run => run.gap)).toEqual(["not_found", "not_found", "not_found"]);
});

interface PreLedgerReceipt {
  inboxId: string; installationId: string; sessionId: string; runId: string;
  clientRequestId: string; createdAt: number; agentId: string; agentRevision: number;
}
const preLedgerRegistry = (root: string, rows: PreLedgerReceipt[]) => {
  const registry = new Database(join(root, "registry.sqlite"), { create: true });
  cleanups.push(() => registry.close());
  registry.exec(`CREATE TABLE runs (inbox_id TEXT, installation_id TEXT, runtime_session_id TEXT,
    runtime_run_id TEXT, client_request_id TEXT, status TEXT, result_text TEXT, error_text TEXT,
    created_at INTEGER, updated_at INTEGER);
    CREATE TABLE installations (installation_id TEXT PRIMARY KEY, agent_id TEXT);
    CREATE TABLE inbox_run_admissions (inbox_id TEXT PRIMARY KEY, agent_revision INTEGER);`);
  for (const row of rows) {
    registry.prepare("INSERT INTO runs VALUES (?,?,?,?,?,?,?,?,?,?)").run(
      row.inboxId, row.installationId, row.sessionId, row.runId, row.clientRequestId, "completed", "", "", row.createdAt, row.createdAt);
    registry.prepare("INSERT OR IGNORE INTO installations VALUES (?,?)").run(row.installationId, row.agentId);
    registry.prepare("INSERT OR IGNORE INTO inbox_run_admissions VALUES (?,?)").run(row.inboxId, row.agentRevision);
  }
  return registry;
};

test("a run submitted before the telemetry ledger existed is attributed from the registry instead of reported failed", async () => {
  const f = await fixture();
  preLedgerRegistry(f.root, [{ inboxId: "inbox-h", installationId: "host-installation", sessionId: "session-a", runId: "run-h", clientRequestId: "voxloom:host-correlation", createdAt: 1_800_000_000_123, agentId: "host-agent", agentRevision: 7 }]);
  const errors: string[] = [];
  const telemetry = f.create({
    onError: code => { errors.push(code); },
    dispatch: async (method, params) => method === "runtime.coding.get_run"
      ? { run: { run_id: "run-h", session_id: "session-a", client_request_id: "voxloom:host-correlation" } }
      : emptyDispatch(method, params),
  });
  const attribution = await telemetry.resolveAttribution("run-h");
  expect(attribution).toMatchObject({
    installationId: "host-installation", agentId: "host-agent", agentRevision: 7,
    correlationId: "host-correlation", startedAt: 1_800_000_000_123,
  });
  expect(errors).not.toContain("telemetry_attribution_failed");
  // The backfill is durable: the second resolution reads the ledger, not the registry.
  expect(await telemetry.resolveAttribution("run-h")).toMatchObject({ correlationId: "host-correlation" });
});

test("a run this host never submitted stays unattributable and is still reported", async () => {
  const f = await fixture();
  preLedgerRegistry(f.root, [{ inboxId: "inbox-f", installationId: "foreign-installation", sessionId: "session-a", runId: "run-f", clientRequestId: "aerie:foreign", createdAt: 1, agentId: "foreign-agent", agentRevision: 1 }]);
  const errors: string[] = [];
  const telemetry = f.create({
    onError: code => { errors.push(code); },
    dispatch: async (method, params) => method === "runtime.coding.get_run"
      ? { run: { run_id: "run-f", session_id: "session-a", client_request_id: "aerie:foreign" } }
      : emptyDispatch(method, params),
  });
  expect(await telemetry.resolveAttribution("run-f")).toBeNull();
  expect(errors).toContain("telemetry_attribution_failed");
});

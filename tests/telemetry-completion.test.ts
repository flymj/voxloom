import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID, createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { rpcServer } from "@aerie/agent-core";
import type { CompletionTelemetryOptions } from "../src/telemetry/completion-collector.ts";
import { TelemetryAttributionStore } from "../src/telemetry/attribution.ts";
import { TelemetryStore } from "../src/telemetry/store.ts";
import { TelemetryQuery } from "../src/telemetry/query.ts";
import { createTelemetryCollector } from "../src/telemetry/collector.ts";

type CompletePromptObservation = rpcServer.CompletePromptObservation;
type CompletePromptObservationPage = rpcServer.CompletePromptObservationPage;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const runtimeIdentity = "runtime-a", identity = `${runtimeIdentity}:complete-prompt-v1`;
const host = () => ({ source: "analysis" as const, startedAt: 1_800_000_000_123, agentId: "host-agent", agentRevision: 7,
  installationId: "host-installation", correlationId: "host-correlation", modelId: "host-model" });
const key = (id: string) => ({ runtimeIdentity: identity, runtimeSessionId: "complete-prompt", clientRequestId: id });
const event = (invocation: string, sequence: number, cursor: number, type: CompletePromptObservation["type"] = "start",
  observation: string | null = null, data: CompletePromptObservation["data"] = {}): CompletePromptObservation => ({
  schema_version: "flyclaw.runtime.complete-prompt-observation.v1", invocation_id: invocation, observation_id: observation,
  request_id: "reused-request", model_id: "runtime-model", sequence, cursor, occurred_at: 1_800_000_001.125, type, data,
});
function source(events: CompletePromptObservation[]): CompletionTelemetryOptions["read"] {
  return ({ afterCursor, limit }) => {
    const rows = events.filter(event => event.cursor > afterCursor);
    const page = rows.slice(0, limit);
    return { events: page, nextCursor: page.at(-1)?.cursor ?? afterCursor, latestCursor: events.at(-1)?.cursor ?? 0, hasMore: rows.length > limit };
  };
}
async function fixture() {
  // The initial RED is an assertion about the missing implementation, not an import error.
  expect(await Bun.file(resolve(import.meta.dir, "../src/telemetry/completion-collector.ts")).exists()).toBe(true);
  const { CompletionTelemetry } = await import("../src/telemetry/completion-collector.ts");
  const root = mkdtempSync(join(tmpdir(), "voxloom-completion-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    create(options: Partial<CompletionTelemetryOptions> = {}) {
      const collector = new CompletionTelemetry({ root, runtimeIdentity, read: source([]), ...options });
      cleanups.push(() => collector.close());
      return collector;
    },
    store() {
      const store = new TelemetryStore(join(root, "telemetry.sqlite"));
      cleanups.push(() => store.close());
      return store;
    },
    ledger() {
      const ledger = new TelemetryAttributionStore(join(root, "telemetry-submissions.sqlite"));
      cleanups.push(() => ledger.close());
      return ledger;
    },
    db(file = "telemetry.sqlite") {
      const db = new Database(join(root, file)); cleanups.push(() => db.close()); return db;
    },
  };
}

test("prepare records a fresh observation UUID before each invocation without inventing public runs", async () => {
  const f = await fixture(), collector = f.create(), ledger = f.ledger(), store = f.store();
  const first = collector.prepare(host()), second = collector.prepare(host());
  expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(second).not.toBe(first);
  expect(ledger.resolve(key(first))).toMatchObject({ ...host(), ...key(first), publicRunId: null });
  expect(ledger.pending(identity)).toHaveLength(2);
  expect(ledger.pending(runtimeIdentity)).toEqual([]);
  expect(store.runs()).toEqual([]);
  await collector.close();
  expect(f.ledger().resolve(key(first))?.startedAt).toBe(host().startedAt);
});

test("interleaved invocations with reused request IDs retain independent attribution, attempts and cursors", async () => {
  const f = await fixture(), events: CompletePromptObservation[] = [], collector = f.create({ read: source(events) });
  expect(typeof collector.flush).toBe("function");
  const a = randomUUID(), b = randomUUID(), oa = collector.prepare(host()), ob = collector.prepare({ ...host(), agentId: "agent-b", source: "intake" });
  events.push(event(a, 1, 1, "start", oa), event(b, 1, 2, "start", ob),
    event(a, 2, 3, "model.request.receipt", oa, { provider_attempt: 1, provider_id: "provider" }),
    event(b, 2, 4, "model.request.started", ob, { provider_attempt: 1, provider_id: "provider" }),
    event(a, 3, 5, "model.request.attempt.failed", oa, { provider_attempt: 1, code: "busy", retryable: true, status_code: 429 }),
    event(a, 4, 6, "model.request.receipt", oa, { provider_attempt: 2, provider_id: "provider" }),
    event(b, 3, 7, "model.usage", ob, { status: "unknown" }),
    event(a, 5, 8, "model.usage", oa, { status: "observed", input_tokens: 10, output_tokens: 2, cache_semantics: "subset_of_input" }),
    event(b, 4, 9, "failed", ob, { status: "failed", code: "failed" }), event(a, 6, 10, "completed", oa, { status: "completed" }));
  await collector.flush();
  const store = f.store(), ledger = f.ledger(), query = new TelemetryQuery(store);
  const runs = store.runs();
  expect(runs).toHaveLength(2);
  const ar = runs.find(run => run.publicRunId === `complete-prompt:${a}`)!, br = runs.find(run => run.publicRunId === `complete-prompt:${b}`)!;
  expect(ar).toMatchObject({ ...host(), runtimeIdentity: identity, sequence: 6, status: "completed", coverage: "retained", taskId: null, attemptId: null });
  expect(br).toMatchObject({ source: "intake", agentId: "agent-b", status: "failed", sequence: 4 });
  expect(ledger.resolve(key(oa))?.publicRunId).toBe(ar.publicRunId);
  expect(ledger.resolve(key(ob))?.publicRunId).toBe(br.publicRunId);
  expect(store.events(ar.traceId)[0]).toMatchObject({ rawRunId: ar.publicRunId, kind: "run.started", contractVersion: 1,
    sourceCursor: 1, projectionPosition: null, occurredAt: 1_800_000_001_125, data: { request_id: "reused-request", model_binding: "runtime-model" } });
  expect(query.detail(ar.traceId).model).toMatchObject({ providerAttemptCount: 2, missingUsageAttemptCount: 1 });
  expect(query.detail(br.traceId).usage.inputTokens.value).toBeNull();
  expect(query.detail(br.traceId).usage.inputTokens.knownMinimum).toBeNull();
  expect(store.globalCursor(identity)).toBe(10);
  expect(store.globalCursor(runtimeIdentity)).toBe(0);
  const codingReads: string[] = [];
  const coding = createTelemetryCollector({ store, runtimeIdentity, dispatch: async (method, params) => {
    codingReads.push(method);
    return { events: [], after_sequence: params.after_sequence, next_sequence: params.after_sequence, latest_sequence: params.after_sequence, has_more: false };
  } });
  await coding.drain(); await coding.stop();
  expect(codingReads).toEqual(["runtime.coding.events"]);
});

test("unprepared and null observation IDs remain unknown; Runtime metadata cannot fabricate host tasks", async () => {
  const f = await fixture(), a = randomUUID(), b = randomUUID();
  const collector = f.create({ read: source([event(a, 1, 1, "start", randomUUID(), { agent_id: "forged", task_id: "forged" }),
    event(b, 1, 2, "completed", null, { status: "completed" })]) });
  await collector.flush();
  const store = f.store();
  expect(store.runs()).toHaveLength(2);
  for (const run of store.runs()) expect(run).toMatchObject({ source: "unknown", agentId: null, taskId: null, attemptId: null, installationId: null, startedAt: 1_800_000_001_125 });
});

test("source fields and receipt/content hashes are discarded before facts or fingerprints are written", async () => {
  const f = await fixture(), a = randomUUID(), secret = "PRIVATE_PROMPT_BYTES", hash = createHash("sha256").update(secret).digest("hex");
  const receipt = event(a, 1, 1, "model.request.receipt", null, { receipt_id: hash, prompt: secret, digest: hash, request_id: "forged-request", model_binding: "forged-model", provider_attempt: 1 });
  Object.defineProperty(receipt, "prompt", { get() { throw new Error("must not inspect prompt"); } });
  const collector = f.create({ read: source([receipt]) });
  await collector.flush();
  const store = f.store();
  expect(store.events(store.runs()[0]!.traceId)[0]!.data).toEqual({ request_id: "reused-request", model_binding: "runtime-model", provider_attempt: 1 });
  await collector.close();
  for (const name of readdirSync(f.root)) {
    const bytes = readFileSync(join(f.root, name));
    expect(bytes.includes(Buffer.from(secret))).toBe(false);
    expect(bytes.includes(Buffer.from(hash))).toBe(false);
  }
});

// Structurally corrupt envelopes and pagination. These may never advance the
// cursor, because identity/cursor position itself is untrustworthy.
const malformed: Array<[string, (page: CompletePromptObservationPage) => void]> = [
  ["schema", p => { p.events[1]!.schema_version = "wrong" as never; }],
  ["invocation UUID", p => { p.events[1]!.invocation_id = "not-a-uuid"; }],
  ["observation UUID", p => { p.events[1]!.observation_id = "request-id"; }],
  ["request ID", p => { p.events[1]!.request_id = ""; }],
  ["model ID", p => { p.events[1]!.model_id = ""; }],
  ["sequence zero", p => { p.events[1]!.sequence = 0; }],
  ["sequence regression", p => { p.events[1]!.sequence = 1; }],
  ["cursor duplicate", p => { p.events[1]!.cursor = 1; }],
  ["timestamp", p => { p.events[1]!.occurred_at = Number.NaN; }],
  ["next cursor", p => { p.nextCursor = 3; }],
  ["latest cursor", p => { p.latestCursor = 1; }],
  ["hasMore mismatch", p => { p.hasMore = true; }],
  ["oversized page", p => { p.events = Array.from({ length: 201 }, (_, i) => event(randomUUID(), 1, i + 1)); p.nextCursor = p.latestCursor = 201; }],
];
test.each(malformed)("whole malformed page is rejected before any binding/facts/cursor: %s", async (_label, corrupt) => {
  const f = await fixture(), a = randomUUID(), errors: string[] = [];
  let page: CompletePromptObservationPage;
  const collector = f.create({ read: () => page, onError: code => { errors.push(code); } });
  const observation = collector.prepare(host());
  page = { events: [event(a, 1, 1, "start", observation), event(a, 2, 2, "completed", observation)], nextCursor: 2, latestCursor: 2, hasMore: false };
  corrupt(page);
  await collector.flush();
  const store = f.store();
  expect(store.runs()).toEqual([]);
  expect(store.factCount()).toBe(0);
  expect(store.globalCursor(identity)).toBe(0);
  expect(f.ledger().resolve(key(observation))?.publicRunId).toBeNull();
  expect(errors).toEqual(["telemetry_completion_collection_failed"]);
});

// A durable cursor may never be pinned by a single row the sanitizer cannot
// interpret: such a row is retained as uninterpreted metadata (or, when even its
// kind is unrepresentable, skipped alone) and the cursor advances past it.
test("one unrecognized observation cannot pin the cursor or drop its well-formed siblings", async () => {
  const f = await fixture(), a = randomUUID(), errors: string[] = [];
  const collector = f.create({ onError: code => { errors.push(code); }, read: source([
    event(a, 1, 1, "start"),
    // Unknown to this host's whitelist but known to the shared normalizer.
    event(a, 2, 2, "tool.started" as never, null, { tool_id: "forged-tool" }),
    // Unknown to both: a plausible future v1 type.
    event(a, 3, 3, "model.request.queued" as never, null, { provider_attempt: 1 }),
    event(a, 4, 4, "completed"),
  ]) });
  await collector.flush(); await collector.flush(); await collector.flush();
  const store = f.store(), run = store.runs()[0]!;
  expect(store.globalCursor(identity)).toBe(4);
  expect(run).toMatchObject({ publicRunId: `complete-prompt:${a}`, status: "completed", sequence: 4, coverage: "partial", gap: null });
  expect(store.events(run.traceId).map(item => [item.sequence, item.kind, item.contractVersion, item.unsupportedContract, item.data])).toEqual([
    [1, "run.started", 1, false, { request_id: "reused-request", model_binding: "runtime-model" }],
    [2, "tool.started", 3, true, {}],
    [3, "model.request.queued", 3, true, {}],
    [4, "run.completed", 1, false, { request_id: "reused-request", model_binding: "runtime-model" }],
  ]);
  expect(errors).toEqual([]);
});

test("an observation whose kind cannot be represented is skipped alone with one fixed diagnostic", async () => {
  const f = await fixture(), a = randomUUID(), errors: string[] = [];
  const collector = f.create({ onError: code => { errors.push(code); }, read: source([
    event(a, 1, 1, "start"), event(a, 2, 2, "x".repeat(200) as never), event(a, 3, 3, "completed"),
  ]) });
  await collector.flush(); await collector.flush();
  const store = f.store(), run = store.runs()[0]!;
  expect(store.globalCursor(identity)).toBe(3);
  expect(store.events(run.traceId).map(item => item.sequence)).toEqual([1, 3]);
  expect(run).toMatchObject({ status: "completed", sequence: 3, coverage: "partial", gap: "sequence_gap" });
  expect(errors).toEqual(["telemetry_completion_row_skipped"]);
});

test("unrepresentable metadata values are dropped per key without rejecting the row, its siblings or its secrets", async () => {
  const f = await fixture(), a = randomUUID(), errors: string[] = [], secret = "PRIVATE_NESTED_PAYLOAD";
  const collector = f.create({ onError: code => { errors.push(code); }, read: source([
    event(a, 1, 1, "model.usage", null, { status: "observed", input_tokens: Infinity, output_tokens: 5, total_tokens: null,
      cache_semantics: "subset_of_input", cache_hit_ratio: Number.NaN } as never),
    event(a, 2, 2, "completed", null, { status: "completed", prompt: { content: secret } } as never),
  ]) });
  await collector.flush();
  const store = f.store(), run = store.runs()[0]!;
  expect(store.globalCursor(identity)).toBe(2);
  expect(store.events(run.traceId).map(item => item.data)).toEqual([
    { request_id: "reused-request", model_binding: "runtime-model", status: "observed", cache_semantics: "subset_of_input", output_tokens: 5 },
    { request_id: "reused-request", model_binding: "runtime-model", status: "completed" },
  ]);
  expect(run).toMatchObject({ status: "completed", sequence: 2, coverage: "retained", gap: null });
  expect(errors).toEqual([]);
  await collector.close();
  for (const name of readdirSync(f.root)) expect(readFileSync(join(f.root, name)).includes(Buffer.from(secret))).toBe(false);
});

test("a permanent page defect is diagnosed once, not once per tick", async () => {
  const f = await fixture(), a = randomUUID(), errors: string[] = [];
  const collector = f.create({ onError: code => { errors.push(code); },
    read: () => ({ events: [event(a, 1, 1)], nextCursor: 1, latestCursor: 2, hasMore: true }) });
  for (let turn = 0; turn < 5; turn++) await collector.flush();
  expect(errors).toEqual(["telemetry_completion_collection_failed"]);
  expect(f.store().globalCursor(identity)).toBe(0);
  expect(f.store().factCount()).toBe(0);
});

test.each(["prepared", "unknown"])("one %s observation cannot bind two invocations, even in one page", async mode => {
  const f = await fixture(), a = randomUUID(), b = randomUUID(), events: CompletePromptObservation[] = [];
  const collector = f.create({ read: source(events) });
  const observation = mode === "prepared" ? collector.prepare(host()) : randomUUID();
  events.push(event(a, 1, 1, "start", observation), event(b, 1, 2, "start", observation));
  await collector.flush();
  const store = f.store();
  expect(store.factCount()).toBe(0); expect(store.runs()).toEqual([]); expect(store.globalCursor(identity)).toBe(0);
  if (mode === "prepared") expect(f.ledger().resolve(key(observation))?.publicRunId).toBeNull();
});

test("persisted observation conflicts roll back unrelated earlier events in the rejected page", async () => {
  const f = await fixture(), a = randomUUID(), b = randomUUID(), c = randomUUID(), events: CompletePromptObservation[] = [];
  const collector = f.create({ read: source(events) }), observation = collector.prepare(host());
  events.push(event(a, 1, 1, "start", observation)); await collector.flush();
  events.push(event(b, 1, 2), event(c, 1, 3, "start", observation)); await collector.flush();
  const store = f.store();
  expect(store.factCount()).toBe(1); expect(store.runs()).toHaveLength(1); expect(store.globalCursor(identity)).toBe(1);
  expect(f.ledger().resolve(key(observation))?.publicRunId).toBe(`complete-prompt:${a}`);
});

test("restarts replay facts committed before the source cursor without duplication or clock changes", async () => {
  const f = await fixture(), a = randomUUID(), events: CompletePromptObservation[] = [], errors: string[] = [];
  let offline = false;
  const first = f.create({ read: options => { if (offline) throw new Error("private"); return source(events)(options); }, onError: code => { errors.push(code); } });
  const observation = first.prepare(host()); events.push(event(a, 1, 1, "start", observation));
  const advance = spyOn(TelemetryStore.prototype, "advanceGlobalCursor").mockImplementation(() => { throw new Error("simulated crash before cursor"); });
  try { await first.flush(); } finally { advance.mockRestore(); }
  const store = f.store();
  expect(store.factCount()).toBe(1); expect(store.globalCursor(identity)).toBe(0);
  offline = true; await first.close();
  const second = f.create({ read: source(events) }); await second.flush();
  expect(store.factCount()).toBe(1); expect(store.globalCursor(identity)).toBe(1);
  events.push(event(a, 2, 2, "completed", observation)); await second.flush();
  expect(store.runs()[0]).toMatchObject({ ...host(), status: "completed", sequence: 2 });
  expect(store.factCount()).toBe(2);
  expect(errors.every(code => code === "telemetry_completion_collection_failed")).toBe(true);
});

test("conflicting replay facts reject the whole page and leave prior facts and cursor untouched", async () => {
  const f = await fixture(), a = randomUUID(), b = randomUUID(), store = f.store();
  const trace = store.registerRun({ runtimeIdentity: identity, publicRunId: `complete-prompt:${a}`, source: "unknown", startedAt: 1_800_000_001_125 });
  store.observe(trace, { run_id: `complete-prompt:${a}`, sequence: 1, cursor: 2, projection_position: null, contract_version: 1,
    type: "model.usage", occurred_at: 1_800_000_001.125, data: { request_id: "reused-request", model_binding: "runtime-model", status: "observed", input_tokens: 20 } });
  const collector = f.create({ read: source([event(b, 1, 1), event(a, 1, 2, "model.usage", null, { status: "observed", input_tokens: 21 })]) });
  await collector.flush();
  expect(store.factCount()).toBe(1); expect(store.runs()).toHaveLength(1); expect(store.globalCursor(identity)).toBe(0);
  expect(store.events(trace)[0]?.data.input_tokens).toBe(20);
});

test("sequence gaps and lost source history retain facts without resetting cursors or guessing zero usage", async () => {
  const f = await fixture(), a = randomUUID(), events = [event(a, 2, 4, "model.request.started", null, { provider_attempt: 1 }), event(a, 4, 6, "completed")];
  const collector = f.create({ read: source(events) }); await collector.flush();
  const store = f.store(), run = store.runs()[0]!;
  expect(run).toMatchObject({ sequence: 4, coverage: "partial", gap: "sequence_gap" });
  expect(new TelemetryQuery(store).detail(run.traceId).usage.inputTokens.value).toBeNull();
  const unrelated = store.registerRun({ runtimeIdentity, publicRunId: "coding-run", source: "coding", startedAt: host().startedAt });
  events.splice(0); await collector.flush();
  expect(store.run(run.traceId)).toMatchObject({ sequence: 4, gap: "source_history_lost", coverage: "partial" });
  expect(store.globalCursor(identity)).toBe(6); expect(store.factCount()).toBe(2);
  expect(store.run(unrelated)?.gap).toBeNull();
});

test("fresh empty source is no invocations, not a missing usage event or synthetic pending run", async () => {
  const f = await fixture(), collector = f.create(); collector.prepare(host()); await collector.flush();
  const store = f.store(), summary = new TelemetryQuery(store).overview({ from: host().startedAt - 1000, to: host().startedAt + 10000 });
  expect(store.runs()).toEqual([]); expect(store.factCount()).toBe(0); expect(store.globalCursor(identity)).toBe(0);
  expect(summary.model.missingUsageAttemptCount).toBe(0); expect(summary.usage.inputTokens.value).toBeNull();
});

test("each flush is bounded to two source pages of 200 events", async () => {
  const f = await fixture(), a = randomUUID(), events = Array.from({ length: 450 }, (_, i) => event(a, i + 1, i + 1, "model.stop", null, { reason: "stop" }));
  const reads: Array<{ afterCursor: number; limit: number }> = [];
  const collector = f.create({ read: options => { reads.push(options); return source(events)(options); } });
  await collector.flush();
  const store = f.store();
  expect(reads).toEqual([{ afterCursor: 0, limit: 200 }, { afterCursor: 200, limit: 200 }]);
  expect(store.factCount()).toBe(400); expect(store.globalCursor(identity)).toBe(400);
  await collector.flush(); expect(store.factCount()).toBe(450); expect(reads).toHaveLength(3);
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve };
}

test("two same-root owners coalesce their own flushes, CAS stale reads, and close only their own handles", async () => {
  const f = await fixture(), entered = deferred(), release = deferred(), a = randomUUID(), events = [event(a, 1, 1)];
  let reads = 0;
  const first = f.create({ read: async options => { const page = await source(events)(options); if (++reads === 1) { entered.resolve(); await release.promise; } return page; } });
  const second = f.create({ read: source(events) });
  const flush = first.flush(); await entered.promise;
  expect(first.flush()).toBe(flush);
  await second.flush();
  const closing = first.close(); expect(first.close()).toBe(closing);
  expect(() => first.prepare(host())).toThrow("telemetry_completion_closed");
  release.resolve(); await Promise.all([flush, closing]);
  const store = f.store(); expect(store.factCount()).toBe(1); expect(store.globalCursor(identity)).toBe(1);
  events.push(event(a, 2, 2, "completed"));
  await second.flush(); expect(store.factCount()).toBe(2);
  const before = reads; first.start(); await first.flush(); await first.close(); expect(reads).toBe(before);
  expect(second.prepare(host())).toMatch(/^[0-9a-f-]{36}$/);
});

test("start schedules one non-overlapping timer; close final-drains and queued ticks cannot write", async () => {
  const f = await fixture(), callbacks: Array<() => unknown> = [], handles: Array<ReturnType<typeof setTimeout>> = [];
  const realTimeout = globalThis.setTimeout;
  const clock = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => unknown, delay: number) => {
    expect(delay).toBe(1000); callbacks.push(callback);
    const handle = realTimeout(() => {}, 60_000); handle.unref(); handles.push(handle); return handle;
  }) as typeof setTimeout);
  cleanups.push(() => { clock.mockRestore(); for (const handle of handles) clearTimeout(handle); });
  const entered = deferred(), release = deferred(), a = randomUUID();
  let reads = 0;
  const collector = f.create({ read: async options => {
    const events = [event(a, 1, 1)];
    if (++reads === 1) { entered.resolve(); await release.promise; } else events.push(event(a, 2, 2, "completed"));
    return source(events)(options);
  } });
  collector.start(); collector.start(); expect(callbacks).toHaveLength(1);
  const ticking = callbacks[0]!(); await entered.promise;
  expect(callbacks).toHaveLength(1);
  release.resolve(); await ticking; expect(callbacks).toHaveLength(2);
  await collector.close(); expect(f.store().factCount()).toBe(2);
  const before = reads; await callbacks[1]!(); collector.start(); await collector.flush(); await collector.close();
  expect(reads).toBe(before); expect(callbacks).toHaveLength(2);
});

test("prepare and collection failures expose only fixed safe codes, including throwing diagnostics", async () => {
  const f = await fixture(), errors: string[] = [];
  const collector = f.create({ read: () => { throw new Error("PRIVATE_READ_FAILURE"); }, onError: async code => { errors.push(code); throw new Error("private callback"); } });
  f.db("telemetry-submissions.sqlite").exec("CREATE TRIGGER fail_prepare BEFORE INSERT ON submissions BEGIN SELECT RAISE(ABORT, 'PRIVATE_STORAGE_FAILURE'); END");
  expect(() => collector.prepare(host())).toThrow("telemetry_completion_prepare_failed");
  await collector.flush();
  expect(errors).toEqual(["telemetry_completion_prepare_failed", "telemetry_completion_collection_failed"]);
  expect(f.store().runs()).toEqual([]);
});

test("source_history_lost remains explicit after a surviving suffix is collected", async () => {
  const f = await fixture(), a = randomUUID(), events = [event(a, 2, 4, "model.request.started")];
  const collector = f.create({ read: source(events) }); await collector.flush();
  events.splice(0); await collector.flush();
  events.push(event(a, 4, 6, "completed")); await collector.flush();
  const store = f.store();
  expect(store.runs()[0]).toMatchObject({ sequence: 4, gap: "source_history_lost", coverage: "partial" });
  expect(store.globalCursor(identity)).toBe(6); expect(store.factCount()).toBe(2);
});

test("hasMore cannot claim an underfilled page under the actual bounded source contract", async () => {
  const f = await fixture(), a = randomUUID(), errors: string[] = [];
  const collector = f.create({ onError: code => { errors.push(code); }, read: () => ({ events: [event(a, 1, 1)], nextCursor: 1, latestCursor: 2, hasMore: true }) });
  await collector.flush();
  expect(f.store().factCount()).toBe(0); expect(f.store().globalCursor(identity)).toBe(0);
  expect(errors).toEqual(["telemetry_completion_collection_failed"]);
});

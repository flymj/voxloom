import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { TelemetryStore } from "../src/telemetry/store.ts";

const fixtures: { root: string; store: TelemetryStore }[] = [];
afterEach(() => { for (const { root, store } of fixtures.splice(0)) { store.close(); rmSync(root, { recursive: true, force: true }); } });
async function fixture() {
  expect(await Bun.file(resolve(import.meta.dir, "../src/telemetry/query.ts")).exists()).toBe(true);
  const { TelemetryQuery } = await import("../src/telemetry/query.ts");
  const root = mkdtempSync(join(tmpdir(), "voxloom-query-"));
  const store = new TelemetryStore(join(root, "telemetry.sqlite")); fixtures.push({ root, store });
  return { store, query: new TelemetryQuery(store), TelemetryQuery, root };
}
const window = { from: 1000, to: 2000 };
const usage = (extra: Record<string, unknown> = {}) => ({ status: "observed", input_tokens: 100, output_tokens: 20, cache_semantics: "subset_of_input", cache_status: "observed", cache_read_tokens: 70, cache_write_tokens: 0, ...extra });
function event(sequence: number, type: string, data: Record<string, unknown> = {}, ms = 1100 + sequence, raw = "raw") {
  return { run_id: raw, sequence, contract_version: 2, type, data, occurred_at: ms / 1000 };
}
function run(store: TelemetryStore, id = "public", agentId: string | null = "agent-a", identity = "runtime-a", startedAt = 1000) {
  return store.registerRun({ publicRunId: id, runtimeIdentity: identity, source: "coding", agentId, startedAt });
}
function ingest(store: TelemetryStore, trace: string, events: ReturnType<typeof event>[], status = "completed") {
  store.ingestPage(trace, { events, afterSequence: 0, nextSequence: events.at(-1)?.sequence ?? 0, latestSequence: events.at(-1)?.sequence ?? 0, status });
}

test("event-time usage deduplicates aliases and separates public started-time counts", async () => {
  const { store, query } = await fixture();
  const first = run(store, "first", "agent-a", "runtime-a", 999);
  const alias = run(store, "alias", null);
  const other = run(store, "other", "agent-a", "runtime-b");
  const facts = [event(1, "model.request.receipt", { request_id: "answer", provider_attempt: 1 }, 999), event(2, "model.usage", usage({ request_id: "answer", cost_microunits: 7 }), 1000)];
  ingest(store, first, facts); ingest(store, alias, facts); ingest(store, other, facts);
  store.observe(first, event(3, "model.usage", usage({ input_tokens: 900 }), 2000));
  const result = query.overview(window);
  expect(result.publicRunCount).toBe(2);
  expect(result.physicalStreamCount).toBe(2);
  expect(result.summary.eventCount).toBe(2);
  expect(result.usage.normalizedTotalTokens).toEqual({ value: 240, knownMinimum: 240, coverage: "observed", overflow: false });
  expect(result.usage.reportedCostMicrounits).toMatchObject({ value: 14, currency: null, provenance: "reported" });
  expect(result.agents).toHaveLength(1);
  expect(result.agents[0]).toMatchObject({ agentId: "agent-a", publicRunCount: 2, physicalStreamCount: 2 });
  expect(query.overview({ ...window, agentId: "agent-a" }).usage.normalizedTotalTokens.value).toBe(240);
});

test("OpenAI subsets and Anthropic separate cache have independent exact math", async () => {
  const { store, query } = await fixture(); const trace = run(store);
  ingest(store, trace, [event(1, "model.usage", usage()), event(2, "model.usage", usage({ input_tokens: 10, output_tokens: 5, total_tokens: 15, cache_semantics: "separate_from_input", cache_read_tokens: 8, cache_write_tokens: 2, context_input_tokens: 999999, reasoning_tokens: 3 }))]);
  const result = query.overview(window);
  expect(result.usage.normalizedInputTokens.value).toBe(120);
  expect(result.usage.normalizedTotalTokens.value).toBe(145);
  expect(result.usage.cacheReadTokens.value).toBe(78);
  expect(result.usage.reasoningTokens).toMatchObject({ value: null, knownMinimum: 3, coverage: "partial" });
  expect(result.usage.reportedCostMicrounits).toMatchObject({ value: null, knownMinimum: null, coverage: "unavailable", currency: null, provenance: "reported" });
});

test("missing usage and partial Anthropic cache are not zero or exact totals", async () => {
  const { store, query } = await fixture(); const trace = run(store);
  ingest(store, trace, [event(1, "model.usage", usage({ input_tokens: 10, output_tokens: 5, cache_semantics: "separate_from_input", cache_status: "unavailable" })), event(2, "model.usage", { status: "unknown" })]);
  expect(query.overview(window).usage.normalizedTotalTokens).toMatchObject({ value: null, knownMinimum: 15, coverage: "partial" });
  const empty = query.overview({ from: 3000, to: 4000 });
  expect(empty.usage.normalizedTotalTokens).toMatchObject({ value: null, knownMinimum: null, coverage: "unavailable" });
  expect(empty.summary.coverage).toBe("unavailable");
});

test("each receipt is an attempt, retries without usage remain unknown, request IDs are stream scoped", async () => {
  const { store, query } = await fixture(); const a = run(store), b = run(store, "b", "agent-b");
  ingest(store, a, [
    event(1, "model.request.receipt", { request_id: "answer", provider_attempt: 1 }),
    event(2, "model.request.started", { request_id: "answer" }),
    event(3, "model.request.attempt.failed", { request_id: "answer", provider_attempt: 1, status: 429, provider_code: "rate_limit" }),
    event(4, "model.request.receipt", { request_id: "answer", provider_attempt: 2 }),
    event(5, "model.usage", usage({ request_id: "answer" })),
  ]);
  ingest(store, b, [event(1, "model.request.receipt", { request_id: "answer", provider_attempt: 1 }, 1101, "raw-b"), event(2, "model.usage", usage({ request_id: "answer", input_tokens: 5 }), 1102, "raw-b")]);
  const overview = query.overview(window);
  expect(overview.model).toMatchObject({ providerAttemptCount: 3, startedFallbackCount: 0, missingUsageAttemptCount: 1, identityCoverage: "observed" });
  expect(overview.usage.normalizedTotalTokens).toMatchObject({ value: null, knownMinimum: 145, coverage: "partial" });
  expect(query.overview({ ...window, agentId: "agent-b" }).usage.normalizedTotalTokens.value).toBe(25);
  const detail = query.detail(a, { limit: 200 });
  expect(detail.stages[2]).toMatchObject({ category: "model", statusCode: 429, providerCode: "rate_limit", attempt: { evidence: "receipt", sequence: 1, providerAttempt: 1 } });
  expect(detail.stages[4]).toMatchObject({ category: "model", attempt: { evidence: "receipt", sequence: 4, providerAttempt: 2 }, usage: { normalizedTotalTokens: 120 } });
});

test("started-only fallback is real evidence with partial identity and no fabricated failed-call usage", async () => {
  const { store, query } = await fixture(); const trace = run(store);
  ingest(store, trace, [event(1, "model.request.started", { request_id: "answer" }), event(2, "model.error", { request_id: "answer", code: "unavailable" })]);
  const result = query.overview(window);
  expect(result.model).toMatchObject({ providerAttemptCount: 0, startedFallbackCount: 1, missingUsageAttemptCount: 1, identityCoverage: "partial" });
  expect(result.usage.normalizedTotalTokens).toMatchObject({ value: null, knownMinimum: null, coverage: "unavailable" });
  expect(query.detail(trace, { limit: 10 }).stages[1]).toMatchObject({ attempt: { evidence: "started", sequence: 1, providerAttempt: null, identityCoverage: "partial" }, usage: null });
});

test("unattributed streams remain null rather than borrowing another agent's request ID", async () => {
  const { store, query } = await fixture(); const known = run(store), unknown = run(store, "unknown", null);
  ingest(store, known, [event(1, "model.usage", usage({ request_id: "answer" }))]);
  ingest(store, unknown, [event(1, "model.usage", usage({ request_id: "answer", input_tokens: 5 }), 1100, "unowned")]);
  const result = query.overview(window);
  expect(result.agents.find(item => item.agentId === null)?.usage.normalizedTotalTokens.value).toBe(25);
  expect(query.overview({ ...window, agentId: "agent-a" }).usage.normalizedTotalTokens.value).toBe(120);
  expect(query.runs(window).items.find(item => item.traceId === unknown)?.agentId).toBeNull();
});

test("detail returns typed safe tool stages with request-to-terminal timing, not imaginary starts", async () => {
  const { store, query } = await fixture(); const trace = run(store);
  ingest(store, trace, [event(1, "tool.requested", { tool_id: "read_file", request_id: "call" }, 1200), event(2, "tool.failed", { tool_id: "read_file", request_id: "call", error_code: "workspace_binding_required", output: "private-output", summary: "private-summary" }, 1225), event(3, "tool.completed", { tool_id: "shell", request_id: "other" }, 1230), event(4, "tool.completed", { tool_id: "shell", request_id: "reported", elapsed_ms: 2.5 }, 1240)]);
  const stages = query.detail(trace, { limit: 200 }).stages;
  expect(stages[1]).toMatchObject({ category: "tool", toolId: "read_file", requestId: "call", errorCode: "workspace_binding_required", duration: { valueMs: 25, evidence: "requested_to_terminal", fromSequence: 1 } });
  expect(stages[2]).toMatchObject({ duration: { valueMs: null, evidence: "unavailable", fromSequence: null } });
  expect(stages[3]).toMatchObject({ duration: { valueMs: 2.5, evidence: "reported_elapsed" } });
  expect(JSON.stringify(stages)).not.toContain("private-");
  expect(stages.every(stage => !("data" in stage) && !("event_json" in stage))).toBe(true);
  expect(query.detail(trace, { limit: 1 }).summary.delivery).toBe("unavailable");
});

test("detail keysets bind exactly to the trace and order ties by raw stream then sequence", async () => {
  const { store, query } = await fixture(); const trace = run(store), alias = run(store, "alias");
  const facts = [event(1, "run.started", {}, 1100, "b"), event(2, "run.completed", {}, 1100, "a"), event(3, "run.completed", {}, 1100, "a"), event(4, "run.completed", {}, 1200, "b")];
  ingest(store, trace, facts); ingest(store, alias, facts);
  const first = query.detail(trace, { limit: 2 });
  expect(first.stages.map(item => [item.rawRunId, item.sequence])).toEqual([["a", 2], ["a", 3]]);
  expect(typeof first.nextCursor).toBe("string");
  store.observe(trace, event(5, "run.started", {}, 1000, "b")); // A late older fact must not shift the keyset.
  const second = query.detail(trace, { limit: 2, after: first.nextCursor! });
  expect(second.stages.map(item => [item.rawRunId, item.sequence])).toEqual([["b", 1], ["b", 4]]);
  expect(second.nextCursor).toBeNull();
  expect(() => query.detail(alias, { after: first.nextCursor! })).toThrow("cursor");
  const parsed = JSON.parse(Buffer.from(first.nextCursor!, "base64url").toString());
  parsed.sequence = 999;
  expect(() => query.detail(trace, { after: Buffer.from(JSON.stringify(parsed)).toString("base64url") })).toThrow("cursor");
});

test("run paging is stable, bounded, and explicitly uses startedAt", async () => {
  const { store, query } = await fixture(); run(store, "old", "agent-a", "runtime-a", 999); const a = run(store, "a"), b = run(store, "b"); run(store, "boundary", "agent-a", "runtime-a", 2000);
  const first = query.runs({ ...window, limit: 1, offset: 0 });
  const second = query.runs({ ...window, limit: 1, offset: 1 });
  expect(first.publicRunCount).toBe(2);
  expect([first.items[0]!.traceId, second.items[0]!.traceId]).toEqual([a, b].sort());
  expect(first.nextOffset).toBe(1); expect(second.nextOffset).toBeNull();
  expect(first.items[0]!.coverage).toBe("pending");
});

test("safe-integer overflow preserves a conservative minimum and never returns a rounded exact sum", async () => {
  const { store, query } = await fixture(); const trace = run(store);
  ingest(store, trace, [event(1, "model.usage", usage({ input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 0, cost_microunits: Number.MAX_SAFE_INTEGER })), event(2, "model.usage", usage({ input_tokens: 1, output_tokens: 0, cost_microunits: 1 }))]);
  const result = query.overview(window);
  expect(result.usage.normalizedTotalTokens).toEqual({ value: null, knownMinimum: Number.MAX_SAFE_INTEGER, coverage: "partial", overflow: true });
  expect(result.usage.reportedCostMicrounits).toMatchObject({ value: null, knownMinimum: Number.MAX_SAFE_INTEGER, overflow: true });
});

test("pending, unavailable, gaps and unsupported contracts are disclosed without invented delivery", async () => {
  const { store, query } = await fixture(); run(store, "pending"); const gone = run(store, "gone"), partial = run(store, "partial");
  ingest(store, gone, []);
  ingest(store, partial, [event(1, "model.usage", usage()), { ...event(2, "model.usage", usage()), contract_version: 99 }]);
  store.markGap(partial, "history_unavailable");
  const result = query.overview(window);
  expect(result.summary).toMatchObject({ coverage: "partial", pendingRunCount: 1, unavailableRunCount: 1, gapRunCount: 1, partialRunCount: 1, unsupportedContractEventCount: 1, delivery: "unavailable" });
  expect(result.usage.normalizedTotalTokens).toMatchObject({ value: null, knownMinimum: 120, coverage: "partial" });
  expect(query.detail(partial, { limit: 10 }).stages[1]).toMatchObject({ unsupportedContract: true, usage: null });
});

test("scan budgets explicitly mark truncated totals instead of loading unlimited history", async () => {
  const { store, query } = await fixture(); const trace = run(store);
  ingest(store, trace, Array.from({ length: 5001 }, (_, i) => event(i + 1, i === 5000 ? "model.usage" : "run.output.delta", i === 5000 ? usage() : {}, 1100)));
  const result = query.overview(window);
  expect(result.summary).toMatchObject({ eventCount: 5001, scannedEventCount: 5000, eventScanLimit: 5000, truncated: true, coverage: "partial" });
  expect(result.usage.normalizedTotalTokens.value).toBeNull();
  expect(query.detail(trace, { limit: 1 }).summary.truncated).toBe(true);
});

test("query works with a read-only connection without changing any SQLite state", async () => {
  const { store, root, TelemetryQuery } = await fixture(); const trace = run(store); ingest(store, trace, [event(1, "model.usage", usage())]);
  const reader = new TelemetryStore(join(root, "telemetry.sqlite"), { readonly: true });
  try {
    const query = new TelemetryQuery(reader);
    expect(query.overview(window).usage.normalizedTotalTokens.value).toBe(120);
    expect(query.runs(window).items).toHaveLength(1);
    expect(query.detail(trace, { limit: 10 }).stages).toHaveLength(1);
    expect(reader.db.query("SELECT total_changes() AS n").get()).toEqual({ n: 0 });
  } finally { reader.close(); }
});

test("provider_attempt selects the matching preceding receipt and lookup crosses time/page boundaries", async () => {
  const { store, query } = await fixture(); const trace = run(store);
  ingest(store, trace, [
    event(1, "model.request.receipt", { request_id: "answer", provider_attempt: 1 }, 900),
    event(2, "model.request.receipt", { request_id: "answer", provider_attempt: 2 }, 950),
    event(3, "model.usage", usage({ request_id: "answer", provider_attempt: 1 }), 1000),
  ]);
  const first = query.detail(trace, { limit: 2 });
  expect(query.detail(trace, { limit: 1, after: first.nextCursor! }).stages[0]).toMatchObject({ attempt: { sequence: 1, providerAttempt: 1 } });
  const overview = query.overview(window);
  expect(overview.model).toMatchObject({ providerAttemptCount: 0, identityCoverage: "observed" });
  expect(overview.usage.normalizedTotalTokens.value).toBe(120);
});

test("cursor round-trips persisted raw IDs without stricter target-identifier assumptions", async () => {
  const { store, query } = await fixture(); const trace = run(store);
  ingest(store, trace, [event(1, "run.started", {}, 1100, " raw "), event(2, "run.completed", {}, 1200, " raw ")]);
  const first = query.detail(trace, { limit: 1 });
  expect(query.detail(trace, { after: first.nextCursor! }).stages.map(row => row.sequence)).toEqual([2]);
});

test("agent group truncation is explicit and never truncates the overall aggregate", async () => {
  const { store, query } = await fixture();
  for (let i = 0; i < 101; i++) {
    const trace = run(store, `public-${i}`, `agent-${i}`);
    ingest(store, trace, [event(1, "model.usage", usage(), 1100, `raw-${i}`)]);
  }
  const overview = query.overview(window);
  expect(overview.agents).toHaveLength(100);
  expect(overview.agentGroupsTruncated).toBe(true);
  expect(overview.agentGroupLimit).toBe(100);
  expect(overview.usage.normalizedTotalTokens.value).toBe(12120);
});

test("started fallback cannot borrow an old completed receipt when a request ID is reused", async () => {
  const { store, query } = await fixture(); const trace = run(store);
  ingest(store, trace, [
    event(1, "model.request.receipt", { request_id: "answer", provider_attempt: 1 }),
    event(2, "model.request.started", { request_id: "answer" }),
    event(3, "model.usage", usage({ request_id: "answer" })),
    event(4, "model.request.started", { request_id: "answer" }),
    event(5, "model.error", { request_id: "answer" }),
  ]);
  expect(query.detail(trace, { limit: 20 }).stages[4]).toMatchObject({ attempt: { evidence: "started", sequence: 4 } });
  expect(query.overview(window).model).toMatchObject({ providerAttemptCount: 1, startedFallbackCount: 1, missingUsageAttemptCount: 1 });
});

test("explicit attempt numbers cannot cross a reused logical request's started boundary", async () => {
  const { store, query } = await fixture(); const trace = run(store);
  ingest(store, trace, [
    event(1, "model.request.receipt", { request_id: "answer", provider_attempt: 1 }),
    event(2, "model.request.started", { request_id: "answer" }),
    event(3, "model.usage", usage({ request_id: "answer", provider_attempt: 1 })),
    event(4, "model.request.started", { request_id: "answer" }),
    event(5, "model.usage", usage({ request_id: "answer", provider_attempt: 1 })),
  ]);
  expect(query.detail(trace, { limit: 20 }).stages[4]).toMatchObject({ attempt: { evidence: "started", sequence: 4, identityCoverage: "partial" } });
  expect(query.overview(window).model.missingUsageAttemptCount).toBe(0);
});

test.each(["model.stop", "model.error"])("%s closes retry receipt scope before a later started-only invocation", async terminal => {
  const { store, query } = await fixture(); const trace = run(store);
  ingest(store, trace, [
    event(1, "model.request.receipt", { request_id: "answer", provider_attempt: 1 }),
    event(2, "model.request.started", { request_id: "answer" }),
    event(3, "model.request.attempt.failed", { request_id: "answer", provider_attempt: 1, status: 429 }),
    event(4, "model.request.receipt", { request_id: "answer", provider_attempt: 2 }),
    event(5, "model.usage", usage({ request_id: "answer" })),
    event(6, terminal, { request_id: "answer", provider_attempt: 2 }),
    event(7, "model.request.started", { request_id: "answer" }),
    event(8, "model.error", { request_id: "answer", provider_attempt: 2 }),
  ]);
  const detail = query.detail(trace, { limit: 20 });
  expect(detail.model).toMatchObject({ providerAttemptCount: 2, startedFallbackCount: 1, missingUsageAttemptCount: 2, identityCoverage: "partial" });
  expect(detail.stages[2]).toMatchObject({ attempt: { evidence: "receipt", sequence: 1 } });
  expect(detail.stages[4]).toMatchObject({ attempt: { evidence: "receipt", sequence: 4 } });
  expect(detail.stages[5]).toMatchObject({ attempt: { evidence: "receipt", sequence: 4 } });
  expect(detail.stages[6]).toMatchObject({ attempt: { evidence: "started", sequence: 7 } });
  expect(detail.stages[7]).toMatchObject({ attempt: { evidence: "started", sequence: 7 }, usage: null });
  expect(query.overview(window).model).toEqual(detail.model);
  expect(detail.usage.normalizedTotalTokens).toMatchObject({ value: null, knownMinimum: 120, coverage: "partial" });

  store.markGap(trace, "history_unavailable");
  expect(query.overview(window).model).toMatchObject({ startedFallbackCount: 1, missingUsageAttemptCount: 2, identityCoverage: "partial", countsCoverage: "partial" });
  const filler = Array.from({ length: 5000 }, (_, index) => event(index + 9, "run.output.delta", {}, 1500));
  store.ingestPage(trace, { events: filler, afterSequence: 8, nextSequence: 5008, latestSequence: 5008, status: "completed" });
  const truncated = query.overview(window);
  expect(truncated.summary).toMatchObject({ truncated: true, scannedEventCount: 5000, coverage: "partial" });
  expect(truncated.model).toMatchObject({ startedFallbackCount: 1, missingUsageAttemptCount: 2, identityCoverage: "partial", countsCoverage: "partial" });
});

test.each(["model.stop", "model.error"])("explicit usage after %s cannot borrow receipts outside its invocation", async terminal => {
  const { store, query } = await fixture(); const trace = run(store);
  ingest(store, trace, [
    event(1, "model.request.receipt", { request_id: "answer", provider_attempt: 2 }, 900),
    event(2, terminal, { request_id: "answer", provider_attempt: 2 }, 950),
    event(3, "model.usage", usage({ request_id: "answer", provider_attempt: 2 }), 1100),
  ]);
  const detail = query.detail(trace, { limit: 20 });
  expect(detail.stages[1]).toMatchObject({ attempt: { evidence: "receipt", sequence: 1 } });
  expect(detail.stages[2]).toMatchObject({ attempt: null });
  expect(query.overview(window).model).toMatchObject({ providerAttemptCount: 0, uncorrelatedUsageEventCount: 1, identityCoverage: "partial" });
});

test("terminal scope still permits out-of-window started evidence for a later usage row", async () => {
  const { store, query } = await fixture(); const trace = run(store);
  ingest(store, trace, [
    event(1, "model.request.receipt", { request_id: "answer", provider_attempt: 2 }, 900),
    event(2, "model.stop", { request_id: "answer" }, 950),
    event(3, "model.request.started", { request_id: "answer" }, 999),
    event(4, "model.usage", usage({ request_id: "answer", provider_attempt: 2 }), 1100),
  ]);
  expect(query.detail(trace, { limit: 20 }).stages[3]).toMatchObject({ attempt: { evidence: "started", sequence: 3 } });
  const overview = query.overview(window);
  expect(overview.model).toMatchObject({ providerAttemptCount: 0, startedFallbackCount: 0, uncorrelatedUsageEventCount: 0, identityCoverage: "partial" });
  expect(overview.usage.normalizedTotalTokens.value).toBe(120);
});

test("terminal boundaries are request, raw-stream and Runtime scoped", async () => {
  const { store, query } = await fixture(); const trace = run(store), other = run(store, "other", "agent-b", "runtime-b");
  ingest(store, trace, [
    event(1, "model.request.receipt", { request_id: "answer", provider_attempt: 1 }),
    event(2, "model.request.started", { request_id: "answer" }),
    event(3, "model.stop", { request_id: "different" }),
    event(4, "model.error", { request_id: "answer" }, 1104, "different-stream"),
    event(5, "model.usage", usage({ request_id: "answer", provider_attempt: 1 })),
  ]);
  ingest(store, other, [event(1, "model.request.started", { request_id: "answer" }), event(2, "model.error", { request_id: "answer" })]);
  expect(query.detail(trace, { limit: 20 }).stages[4]).toMatchObject({ attempt: { evidence: "receipt", sequence: 1 } });
});

test("an overflowing individual usage row still exposes only safe conservative minima", async () => {
  const { store, query } = await fixture(); const trace = run(store);
  ingest(store, trace, [event(1, "model.usage", usage({ input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 2 }))]);
  expect(query.overview(window).usage.normalizedTotalTokens).toEqual({ value: null, knownMinimum: Number.MAX_SAFE_INTEGER, coverage: "partial", overflow: true });
});

test("reported zero cost has explicit provenance on typed usage stages", async () => {
  const { store, query } = await fixture(); const trace = run(store);
  ingest(store, trace, [event(1, "model.usage", usage({ cost_microunits: 0 }))]);
  expect(query.detail(trace, { limit: 10 }).stages[0]).toMatchObject({ usage: { reportedCostMicrounits: 0, costProvenance: "reported", currency: null } });
  expect(query.overview(window).usage.reportedCostMicrounits).toEqual({ value: 0, knownMinimum: 0, coverage: "observed", overflow: false, provenance: "reported", currency: null });
});

test("invalid windows, targets, pagination and cursors throw rather than succeed empty", async () => {
  const { store, query } = await fixture(); const trace = run(store);
  for (const patch of [{ from: undefined }, { to: undefined }, { from: -1 }, { from: 1.5 }, { to: NaN }, { to: Infinity }, { to: Number.MAX_SAFE_INTEGER + 1 }, { from: 2000 }, { from: 2001 }, { to: 1000 + 366 * 86400000 + 1 }, { agentId: "" }, { agentId: " missing " }, { agentId: "not-registered" }]) {
    expect(() => query.overview({ ...window, ...patch } as never)).toThrow();
    expect(() => query.runs({ ...window, ...patch } as never)).toThrow();
  }
  expect(() => query.overview({ from: 0, to: 366 * 86400000 })).not.toThrow();
  for (const limit of [0, -1, 101, 1.5, NaN, Infinity]) expect(() => query.runs({ ...window, limit })).toThrow();
  for (const offset of [-1, 1.5, Infinity]) expect(() => query.runs({ ...window, offset })).toThrow();
  for (const limit of [0, -1, 201, 1.5, NaN]) expect(() => query.detail(trace, { limit })).toThrow();
  for (const target of ["", "x", "a".repeat(64)]) expect(() => query.detail(target, {})).toThrow();
  for (const after of ["", "bad-token", "a".repeat(4097), Buffer.from("{}").toString("base64url")]) expect(() => query.detail(trace, { after })).toThrow();
});

/** Read budget for the console's single synchronous HTTP loop. Measured ~53ms (detail)
 * and ~44ms (overview) for this fixture on the dev machine (Apple Silicon, macOS, bun);
 * the 250ms budget is roughly 5x that measurement to absorb slower machines, and ~8% of
 * the ~1950ms/1964ms the same reads took before the indexed request_id projection and
 * the memoized per-(stream, request_id) attempt resolution (json_extract range scans
 * per model row made every read O(n^2) and stalled every proxied account). */
test("5000-event detail and overview stay inside the synchronous read budget", async () => {
  const { store, query } = await fixture();
  const trace = run(store);
  const events: ReturnType<typeof event>[] = [];
  for (let i = 0; i < 2500; i++) {
    events.push(event(i * 2 + 1, "model.request.receipt", { request_id: `req-${i}`, provider_attempt: 1 }, 1100 + i));
    events.push(event(i * 2 + 2, "model.usage", usage({ request_id: `req-${i}`, provider_attempt: 1 }), 1100 + i));
  }
  ingest(store, trace, events);
  const budgetWindow = { from: 1000, to: 5000 };
  query.detail(trace, { limit: 100 }); query.overview(budgetWindow); // warm prepared statements
  const detailStart = performance.now();
  const detail = query.detail(trace, { limit: 100 });
  const detailMs = performance.now() - detailStart;
  const overviewStart = performance.now();
  const overview = query.overview(budgetWindow);
  const overviewMs = performance.now() - overviewStart;
  expect(detail.summary.eventCount).toBe(5000);
  expect(overview.model.providerAttemptCount).toBe(2500);
  expect(overview.model.missingUsageAttemptCount).toBe(0);
  expect(overview.usage.normalizedTotalTokens.value).toBe(300000);
  expect(detailMs).toBeLessThan(250);
  expect(overviewMs).toBeLessThan(250);
  // The per-row json_extract correlation scan must never come back into the hot loop.
  const source = await Bun.file(resolve(import.meta.dir, "../src/telemetry/query.ts")).text();
  expect(source).not.toMatch(/json_extract\(\s*event_json\s*,\s*'\$\.data\.request_id'\s*\)/u);
});

test("a recorded pruning range is an explicit coverage gap, never silent absence", async () => {
  const { store, query } = await fixture();
  const trace = run(store); ingest(store, trace, [event(1, "model.usage", usage())]);
  store.db.query("UPDATE telemetry_retention SET pruned_before=? WHERE name='window'").run(1050);
  const reason = `pruned_before_${new Date(1050).toISOString()}`;
  const wide = query.overview(window);
  expect(wide.summary.gapReasons).toContain(reason);
  expect(wide.summary.coverage).toBe("partial");
  expect(wide.usage.normalizedTotalTokens.coverage).toBe("partial");
  const narrow = query.overview({ from: 1060, to: 2000 });
  expect(narrow.summary.gapReasons.some(item => item.startsWith("pruned_before_"))).toBe(false);
  expect(narrow.summary.coverage).toBe("observed");
  // Detail surfaces the range when the registration itself predates it.
  expect(query.detail(trace).summary.gapReasons).toContain(reason);
  expect(query.detail(trace).summary.coverage).toBe("partial");
});

test("overview exposes per-source availability so a silent completion source stays visible", async () => {
  const { store, query } = await fixture();
  const trace = run(store); ingest(store, trace, [event(1, "model.usage", usage())]);
  const codingOnly = query.overview(window);
  // Healthy coding facts keep summary.coverage exact while the completion source is silent.
  expect(codingOnly.summary.coverage).toBe("observed");
  expect(codingOnly.sources).toEqual([
    { source: "coding", availability: "observed" },
    { source: "completion", availability: "unavailable" },
  ]);
  const completion = store.registerRun({ publicRunId: "cp-run", runtimeIdentity: "runtime-a:complete-prompt-v1", source: "chat", agentId: "agent-a", startedAt: 1000 });
  ingest(store, completion, [event(1, "run.completed", {}, 1200)]);
  expect(query.overview(window).sources).toEqual([
    { source: "coding", availability: "observed" },
    { source: "completion", availability: "observed" },
  ]);
  expect(query.overview({ from: 5000, to: 6000 }).sources).toEqual([
    { source: "coding", availability: "unavailable" },
    { source: "completion", availability: "unavailable" },
  ]);
  expect(query.overview({ ...window, agentId: "agent-a" }).sources[1]).toEqual({ source: "completion", availability: "observed" });
});

test("code fields reaching the DTO enforce the strict code-token charset", async () => {
  const { store, query } = await fixture(); const trace = run(store);
  ingest(store, trace, [
    event(1, "model.error", { request_id: "answer", code: "upstream/5xx:timeout" }),
    event(2, "model.error", { request_id: "answer-2", code: "rate_limit" }),
    event(3, "tool.failed", { request_id: "call", tool_id: "read_file", error_code: "workspace_binding_required" }),
  ]);
  const stages = query.detail(trace, { limit: 10 }).stages;
  // `code` passes the sanitizer's general charset (it allows / and :), so the DTO
  // boundary must reject it as a code instead of leaking a path-bearing producer string.
  expect(stages[0]).toMatchObject({ category: "model", errorCode: null });
  expect(stages[1]).toMatchObject({ category: "model", errorCode: "rate_limit" });
  expect(stages[2]).toMatchObject({ category: "tool", errorCode: "workspace_binding_required" });
  expect(JSON.stringify(stages)).not.toContain("upstream/5xx");
});

test("public query failures carry stable codes and unchanged wire messages", async () => {
  const { store, query } = await fixture(); const trace = run(store);
  const caught = (call: () => unknown) => {
    try { call(); throw new Error("expected a query failure"); } catch (error) { return error as { code?: string; message: string }; }
  };
  expect(caught(() => query.detail(trace, { after: "bad-token" }))).toMatchObject({ code: "invalid_cursor", message: "Invalid telemetry cursor" });
  expect(caught(() => query.detail("f".repeat(64), {}))).toMatchObject({ code: "unknown_trace", message: "Unknown telemetry trace target" });
  expect(caught(() => query.overview({ ...window, agentId: "not-registered" }))).toMatchObject({ code: "unknown_agent", message: "Unknown telemetry agent target" });
  expect(caught(() => query.detail("x", {}))).toMatchObject({ code: "invalid_trace_target", message: "Invalid telemetry trace target" });
});

test("query accumulator and normalizeUsage share one cache-minimum arithmetic", async () => {
  const { store, query } = await fixture(); const trace = run(store);
  ingest(store, trace, [event(1, "model.usage", { status: "observed", output_tokens: 5, cache_semantics: "separate_from_input", cache_status: "observed", cache_read_tokens: 8, cache_write_tokens: 2 })]);
  const result = query.overview(window);
  // Unknown input with known separate cache tokens: the cache remains a lower bound on
  // both sides of the shared helper (normalizeUsage.minimumTotalTokens pins the same 15).
  expect(result.usage.normalizedInputTokens).toMatchObject({ value: null, knownMinimum: 10, coverage: "partial" });
  expect(result.usage.normalizedTotalTokens).toMatchObject({ value: null, knownMinimum: 15, coverage: "partial" });
  expect(query.detail(trace, { limit: 10 }).stages[0]).toMatchObject({ usage: { normalizedTotalTokens: null, minimumTotalTokens: 15 } });
});

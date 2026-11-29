import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runCli } from "../src/cli.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { aggregateCache, parseSince, prefixStabilityFromManifests, renderCacheReport, runCacheReport } from "../src/telemetry/cache-report.ts";
import { normalizeUsage } from "../src/telemetry/normalize.ts";
import type { CacheUsageRow } from "../src/telemetry/query.ts";
import { TelemetryStore } from "../src/telemetry/store.ts";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const tmp = () => { const r = mkdtempSync(join(tmpdir(), "cache-report-")); roots.push(r); return r; };

const usageData = (extra: Record<string, unknown> = {}) => ({ status: "observed", input_tokens: 100, output_tokens: 20, cache_semantics: "subset_of_input", cache_status: "observed", cache_read_tokens: 70, cache_write_tokens: 0, ...extra });
const row = (extra: Record<string, unknown> = {}, id: Partial<CacheUsageRow> = {}): CacheUsageRow =>
  ({ agentId: "a", providerId: "p", apiFormat: "anthropic", modelBinding: "m", upstreamModel: "u", purpose: "chat", usage: normalizeUsage(usageData(extra)), ...id });

test("subset and separate semantics, unknown semantics and unavailable cache stay out of the ratio", () => {
  const { total, groups } = aggregateCache([
    row(), // subset: input 100, read 70
    row({ input_tokens: 10, cache_semantics: "separate_from_input", cache_read_tokens: 8, cache_write_tokens: 2 }), // normalized 20, read 8, write 2
    row({ cache_semantics: "unknown" }), // observed but no semantics: excluded from ratio
    row({ cache_status: "unavailable" }), // unavailable
    row({}, { usage: normalizeUsage({ status: "unknown" }) }), // no usage at all
  ]);
  expect(groups).toHaveLength(1);
  expect(total).toMatchObject({ requests: 5, cacheObserved: 3, cacheUnavailable: 2, unavailableShare: 0.4, unknownSemanticsRequests: 1,
    ratioRequests: 2, ratioInputTokens: 120, cacheReadTokens: 70 + 8 + 70, cacheWriteTokens: 2 });
  expect(total.hitRatio).toBeCloseTo(78 / 120, 10);
  // subset 100 + separate 20 + unavailable-cache subset 100 (known input, cache unavailable) -> unknown-semantics adds none
  expect(total.normalizedInputTokens).toBe(100 + 20 + 100);
});

test("cache hit numerators and denominators use the same requests in each group and in total", () => {
  const { total, groups } = aggregateCache([
    row(),
    row({ input_tokens: null, cache_read_tokens: 90 }),
    row({ cache_semantics: "unknown", cache_read_tokens: 95 }),
    row({ cache_status: "unavailable" }),
    row({ input_tokens: 200, cache_read_tokens: 60 }, { agentId: "b" }),
  ]);

  expect(groups).toMatchObject([
    { agentId: "a", cacheReadTokens: 255, ratioRequests: 1, ratioInputTokens: 100, hitRatio: 0.7 },
    { agentId: "b", cacheReadTokens: 60, ratioRequests: 1, ratioInputTokens: 200, hitRatio: 0.3 },
  ]);
  expect(total).toMatchObject({ cacheReadTokens: 315, ratioRequests: 2, ratioInputTokens: 300 });
  expect(total.hitRatio).toBeCloseTo(130 / 300, 10);
});

test("zero denominators produce null ratios and null share, never NaN", () => {
  expect(aggregateCache([]).total).toMatchObject({ requests: 0, unavailableShare: null, hitRatio: null });
  const { total } = aggregateCache([row({ cache_semantics: "unknown" }), row({ input_tokens: 0, cache_read_tokens: 0 })]);
  expect(total.hitRatio).toBeNull();
  expect(total.ratioRequests).toBe(1);
  expect(total.ratioInputTokens).toBe(0);
});

test("groups split by agent, model and purpose; missing identity is 'unknown'", () => {
  const { groups } = aggregateCache([row(), row({}, { agentId: "b" }), row({}, { modelBinding: null }), row()]);
  expect(groups.map(g => [g.agentId, g.modelBinding, g.requests])).toEqual([["a", "m", 2], ["a", "unknown", 1], ["b", "m", 1]]);
});

test("prefix stability counts identical consecutive digests per agent and per session", () => {
  const agents = prefixStabilityFromManifests([
    { agentId: "a", runtimeSessionId: "s1", prefixDigest: "x" }, { agentId: "b", runtimeSessionId: "s9", prefixDigest: "q" },
    { agentId: "a", runtimeSessionId: "s2", prefixDigest: "x" }, { agentId: "a", runtimeSessionId: "s1", prefixDigest: "y" },
    { agentId: "a", runtimeSessionId: "s2", prefixDigest: "x" }, { agentId: null, runtimeSessionId: null, prefixDigest: null },
  ]);
  const a = agents.find(x => x.agentId === "a")!;
  expect(a).toMatchObject({ runs: 4, pairs: 3, identicalPairs: 1, sameSessionPairs: 2, sameSessionIdenticalPairs: 1 });
  expect(a.stablePrefixReuseRate).toBeCloseTo(1 / 3, 10);
  expect(agents.find(x => x.agentId === "b")).toMatchObject({ runs: 1, pairs: 0, stablePrefixReuseRate: null, sameSessionReuseRate: null });
  expect(agents.find(x => x.agentId === "unknown")).toBeUndefined();
});

test("parseSince accepts m/h/d and refuses the rest", () => {
  expect(parseSince(undefined)).toBe(86_400_000);
  expect(parseSince("90m")).toBe(5_400_000);
  expect(parseSince("7d")).toBe(7 * 86_400_000);
  for (const bad of ["", "7", "0h", "5w", "999d", "-1d"]) expect(() => parseSince(bad)).toThrow();
});

const NOW = 2_000_000_000_000;
const event = (sequence: number, type: string, data: Record<string, unknown>, ms: number, raw = "raw") => ({ run_id: raw, sequence, contract_version: 2, type, data, occurred_at: ms / 1000 });
function seedTelemetry(root: string, NOW = 2_000_000_000_000, file = "telemetry.sqlite") {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  const store = new TelemetryStore(join(root, file));
  const trace = store.registerRun({ publicRunId: "pub", runtimeIdentity: "rt", source: "chat", agentId: "agent-a", startedAt: NOW - 1000 });
  const events = [
    event(1, "model.request.receipt", { request_id: "r1", provider_attempt: 1, provider_id: "anthropic-main", model_binding: "claude-bind", upstream_model: "claude-up", api_format: "anthropic", purpose: "chat" }, NOW - 900),
    event(2, "model.usage", usageData({ request_id: "r1", cache_semantics: "separate_from_input", input_tokens: 10, cache_read_tokens: 80, cache_write_tokens: 10, secret_note: "TOP-SECRET-BODY", message: "TOP-SECRET-BODY" }), NOW - 800),
    event(3, "model.usage", usageData({ request_id: "r2", provider_id: "oai", model_binding: "gpt-bind", api_format: "openai", cache_status: "unavailable" }), NOW - 700),
    event(4, "model.usage", usageData({ request_id: "old" }), NOW - 10 * 86_400_000), // outside the window
  ];
  store.ingestPage(trace, { events, afterSequence: 0, nextSequence: 4, latestSequence: 4, status: "completed" });
  store.close();
}
function seedRegistry(path: string) {
  const db = new Database(path, { create: true });
  db.exec(`CREATE TABLE run_context_manifests(inbox_id TEXT PRIMARY KEY, installation_id TEXT, runtime_session_id TEXT, runtime_run_id TEXT, manifest_json TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE inbox_run_admissions(inbox_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL);`);
  [["i1", "x", NOW - 500], ["i2", "x", NOW - 400], ["i3", "y", NOW - 300], ["old", "z", NOW - 99_999_999]].forEach(([id, digest, at]) => {
    db.query("INSERT INTO run_context_manifests VALUES(?,?,?,?,?,?)").run(id as string, "inst", "sess", null, JSON.stringify({ prefixDigest: digest, blocks: [{ name: "SECRET-BLOCK" }] }), at as number);
    db.query("INSERT INTO inbox_run_admissions VALUES(?,?)").run(id as string, "agent-a");
  });
  db.close();
}

test("window filtering, identity fallback from the request receipt, and no free text in the report", () => {
  const root = tmp(); seedTelemetry(root); seedRegistry(join(root, "registry.sqlite"));
  const report = runCacheReport({ root, registryDb: join(root, "registry.sqlite"), sinceMs: 86_400_000, now: NOW });
  expect(report.telemetry).toEqual({ availability: "available", reason: null, truncated: false });
  expect(report.total).toMatchObject({ requests: 2, cacheObserved: 1, cacheUnavailable: 1, unavailableShare: 0.5, cacheReadTokens: 80, cacheWriteTokens: 10, ratioInputTokens: 100 });
  expect(report.total!.hitRatio).toBeCloseTo(0.8, 10);
  const anthropic = report.groups.find(g => g.apiFormat === "anthropic")!;
  expect(anthropic).toMatchObject({ agentId: "agent-a", providerId: "anthropic-main", modelBinding: "claude-bind", upstreamModel: "claude-up", purpose: "chat", requests: 1 });
  expect(report.groups.find(g => g.apiFormat === "openai")).toMatchObject({ providerId: "oai", modelBinding: "gpt-bind", cacheUnavailable: 1 });
  expect(report.prefixStability).toEqual({ status: "recorded", agents: [expect.objectContaining({ agentId: "agent-a", runs: 3, pairs: 2, identicalPairs: 1 })] });
  const wide = runCacheReport({ root, sinceMs: 30 * 86_400_000, now: NOW });
  expect(wide.total!.requests).toBe(3);
  expect(wide.prefixStability).toEqual({ status: "not_recorded", reason: "registry_unavailable" });
  for (const text of [JSON.stringify(report), renderCacheReport(report), renderCacheReport(wide)]) {
    expect(text).not.toContain("TOP-SECRET-BODY");
    expect(text).not.toContain("SECRET-BLOCK");
    expect(text).not.toContain("prefixDigest");
  }
  expect(renderCacheReport(wide)).toContain("Prefix stability: not recorded");
});

test("no telemetry store: unavailable, creates nothing", () => {
  const root = tmp();
  const report = runCacheReport({ root, now: NOW });
  expect(report.telemetry).toMatchObject({ availability: "unavailable", reason: "not_collected" });
  expect(report.total).toBeNull();
  expect(Bun.file(join(root, "telemetry.sqlite")).size).toBe(0);
});

test("CLI: ops cache-report --json shape", async () => {
  const dataDir = tmp();
  const paths = resolvePaths(dataDir, {});
  mkdirSync(paths.root, { recursive: true });
  seedTelemetry(paths.root, Date.now());
  const result = await runCli(["--data-dir", dataDir, "ops", "cache-report", "--since", "7d", "--json"]);
  expect(result.code).toBe(0);
  const parsed = JSON.parse(result.stdout);
  expect(Object.keys(parsed).sort()).toEqual(["groups", "notes", "prefixStability", "schema", "telemetry", "total", "window"]);
  expect(parsed.schema).toBe("voxloom.cache-report.v1");
  expect(Object.keys(parsed.groups[0]).sort()).toEqual(["agentId", "apiFormat", "cacheObserved", "cacheReadTokens", "cacheUnavailable", "cacheWriteTokens", "hitRatio", "modelBinding", "normalizedInputTokens", "providerId", "purpose", "ratioInputTokens", "ratioRequests", "requests", "unavailableShare", "unknownSemanticsRequests", "upstreamModel"]);
  expect(result.stdout).not.toContain("TOP-SECRET-BODY");
  const text = await runCli(["--data-dir", dataDir, "ops", "cache-report"]);
  expect(text.code).toBe(0);
  expect(text.stdout).toContain("Prompt cache report");
  expect((await runCli(["--data-dir", dataDir, "ops", "cache-report", "--since", "5w"])).code).not.toBe(0);
});

test("local executor mode: usage written under <data>/local-executor is read by default, and merged with the Console store", () => {
  const root = tmp();
  seedTelemetry(root, NOW, "local-executor/telemetry.sqlite");
  const only = runCacheReport({ root, now: NOW });
  expect(only.telemetry.availability).toBe("available");
  expect(only.total!.requests).toBeGreaterThan(0);
  seedTelemetry(root, NOW);
  const both = runCacheReport({ root, now: NOW });
  expect(both.total!.requests).toBe(only.total!.requests * 2);
});

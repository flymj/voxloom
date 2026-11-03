import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
async function fixture() {
  expect(await Bun.file(resolve(import.meta.dir, "../src/telemetry/store.ts")).exists()).toBe(true);
  const { TelemetryStore } = await import("../src/telemetry/store.ts");
  const root = mkdtempSync(join(tmpdir(), "voxloom-telemetry-")); roots.push(root);
  return { TelemetryStore, path: join(root, "telemetry.sqlite") };
}
const binding = (publicRunId = "public-run", runtimeIdentity = "runtime-a") => ({ runtimeIdentity, publicRunId, agentId: "agent-a", agentRevision: 3, installationId: "installation-a", source: "coding" as const, modelId: "p:m", startedAt: 1000 });
const event = (sequence: number, data: unknown = { status: "observed", input_tokens: 10, output_tokens: 2, cache_status: "unavailable", cache_semantics: "subset_of_input" }) => ({ run_id: "raw-run", sequence, cursor: sequence + 10, projection_position: sequence + 20, contract_version: 2, type: "model.usage", data, occurred_at: (1000 + sequence) / 1000 });
const page = (events: unknown[], afterSequence = 0, nextSequence = events.length, latestSequence = nextSequence) => ({ events, afterSequence, nextSequence, latestSequence, status: "completed" });

test("registering unchanged attribution does not rewrite a retained run", async () => {
  const f = await fixture();
  const store = new f.TelemetryStore(f.path);
  try {
    const input = { ...binding(), agentId: null, source: "unknown" as const };
    const trace = store.registerRun(input);
    const before = store.db.query("SELECT total_changes() AS count").get();
    expect(store.registerRun(input)).toBe(trace);
    expect(store.db.query("SELECT total_changes() AS count").get()).toEqual(before);
    store.registerRun(binding());
    expect(store.run(trace)?.agentId).toBe("agent-a");
  } finally { store.close(); }
});

test("polling an unchanged telemetry page does not rewrite the run", async () => {
  const f = await fixture();
  const store = new f.TelemetryStore(f.path);
  try {
    const trace = store.registerRun(binding());
    const idle = { ...page([]), status: "running" };
    store.ingestPage(trace, idle);
    const before = store.db.query("SELECT total_changes() AS count").get();
    store.ingestPage(trace, idle);
    expect(store.db.query("SELECT total_changes() AS count").get()).toEqual(before);
    store.ingestPage(trace, page([]));
    expect(store.run(trace)?.status).toBe("completed");
  } finally { store.close(); }
});

test("stored event timestamps use milliseconds without rescaling host run attribution", async () => {
  const f = await fixture(); let store = new f.TelemetryStore(f.path);
  const startedAt = Date.now(), occurredAt = startedAt + 123;
  const trace = store.registerRun({ ...binding(), startedAt });
  store.ingestPage(trace, page([{ ...event(1), occurred_at: occurredAt / 1000 }]));
  store.close(); store = new f.TelemetryStore(f.path);
  expect(store.run(trace)?.startedAt).toBe(startedAt);
  expect(store.events(trace)[0]?.occurredAt).toBe(occurredAt);
  expect(store.db.query("SELECT occurred_at FROM telemetry_events").get()).toEqual({ occurred_at: occurredAt });
  store.close();
});

test("telemetry facts persist separately from raw content and retain public/raw identities", async () => {
  const f = await fixture(); let store = new f.TelemetryStore(f.path);
  const trace = store.registerRun(binding());
  store.ingestPage(trace, page([event(1, { status: "observed", input_tokens: 10, output_tokens: 2, cache_semantics: "subset_of_input", messages: ["private-prompt-never-persist"], api_key: "private-key-never-persist" })]));
  expect(store.run(trace)).toMatchObject({ publicRunId: "public-run", runtimeIdentity: "runtime-a", agentId: "agent-a", sequence: 1, status: "completed" });
  expect(store.events(trace)).toMatchObject([{ rawRunId: "raw-run", sequence: 1 }]); store.close();
  store = new f.TelemetryStore(f.path); expect(store.events(trace)).toHaveLength(1); expect(store.cursor(trace)).toBe(1); store.close();
  expect(readFileSync(f.path).includes(Buffer.from("private-prompt-never-persist"))).toBe(false);
  expect(readFileSync(f.path).includes(Buffer.from("private-key-never-persist"))).toBe(false);
});

test("replayed pages are idempotent but conflicting source content is rejected atomically", async () => {
  const f = await fixture(); const store = new f.TelemetryStore(f.path); const trace = store.registerRun(binding());
  store.ingestPage(trace, page([event(1)])); store.ingestPage(trace, page([event(1)]));
  expect(store.events(trace)).toHaveLength(1);
  expect(() => store.ingestPage(trace, page([event(1, { status: "observed", input_tokens: 99, output_tokens: 2 })]))).toThrow();
  expect(store.cursor(trace)).toBe(1); expect(store.events(trace)[0]!.data.input_tokens).toBe(10); store.close();
});

test("live observation never moves the collector cursor past uncollected history", async () => {
  const f = await fixture(); const store = new f.TelemetryStore(f.path); const trace = store.registerRun(binding());
  store.observe(trace, event(2)); expect(store.cursor(trace)).toBe(0);
  store.ingestPage(trace, page([event(1), event(2)])); expect(store.cursor(trace)).toBe(2);
  expect(store.events(trace).map(item => item.sequence)).toEqual([1, 2]); store.close();
});

test("runtime data identities separate equal raw IDs and aliases do not duplicate facts", async () => {
  const f = await fixture(); const store = new f.TelemetryStore(f.path);
  const first = store.registerRun(binding()), alias = store.registerRun(binding("public-alias")), other = store.registerRun(binding("public-run", "runtime-b"));
  store.ingestPage(first, page([event(1)])); store.ingestPage(alias, page([event(1)])); store.ingestPage(other, page([event(1)]));
  expect(store.events(first)).toHaveLength(1); expect(store.events(alias)).toHaveLength(1);
  expect(store.factCount()).toBe(2); expect(first).not.toBe(other); store.close();
});

test("cursor is advanced only with a valid completely accepted page", async () => {
  const f = await fixture(); const store = new f.TelemetryStore(f.path); const trace = store.registerRun(binding());
  expect(() => store.ingestPage(trace, page([event(1), { ...event(2), contract_version: "wrong" }], 0, 2))).toThrow();
  expect(store.cursor(trace)).toBe(0); expect(store.events(trace)).toEqual([]);
  expect(() => store.ingestPage(trace, page([event(3)], 2, 3))).toThrow();
  expect(() => store.ingestPage(trace, page([event(2), event(1)], 0, 2))).toThrow(); store.close();
});

test.each([
  { name: "missing prefix", initial: [] as number[], incoming: [3] },
  { name: "interior hole", initial: [] as number[], incoming: [1, 3] },
  { name: "hole between pages", initial: [1], incoming: [3] },
])("$name commits facts and a durable sequence_gap without a backfill loop", async ({ initial, incoming }) => {
  const f = await fixture(); let store = new f.TelemetryStore(f.path); const trace = store.registerRun(binding());
  if (initial.length) store.ingestPage(trace, page(initial.map(sequence => event(sequence))));
  const missing = page(incoming.map(sequence => event(sequence)), initial.length, 3);
  store.ingestPage(trace, missing);
  expect(store.run(trace)).toMatchObject({ sequence: 3, latestSequence: 3, coverage: "partial", gap: "sequence_gap" });
  expect(store.events(trace).map(item => item.sequence)).toEqual([...initial, ...incoming]);
  store.close(); store = new f.TelemetryStore(f.path);
  store.ingestPage(trace, page([], 3, 3));
  store.ingestPage(trace, page([event(4)], 3, 4));
  store.ingestPage(trace, missing);
  expect(store.run(trace)).toMatchObject({ sequence: 4, latestSequence: 4, coverage: "partial", gap: "sequence_gap" });
  expect(store.events(trace).map(item => item.sequence)).toEqual([...initial, ...incoming, 4]);
  store.close();
});

test.each([
  { name: "prefix", observed: [1, 2], incoming: [3] },
  { name: "interior", observed: [2], incoming: [1, 3] },
])("live facts fill a page's omitted $name without a false sequence gap", async ({ observed, incoming }) => {
  const f = await fixture(); const store = new f.TelemetryStore(f.path); const trace = store.registerRun(binding());
  for (const sequence of observed) store.observe(trace, event(sequence));
  expect(store.cursor(trace)).toBe(0);
  store.ingestPage(trace, page(incoming.map(sequence => event(sequence)), 0, 3));
  expect(store.run(trace)).toMatchObject({ sequence: 3, coverage: "retained", gap: null });
  expect(store.events(trace).map(item => item.sequence)).toEqual([1, 2, 3]);
  store.close();
});

test("out-of-order live events do not declare loss ahead of the collected cursor", async () => {
  const f = await fixture(); const store = new f.TelemetryStore(f.path); const trace = store.registerRun(binding());
  store.observe(trace, event(4));
  store.ingestPage(trace, page([event(1)], 0, 1, 4));
  expect(store.run(trace)).toMatchObject({ sequence: 1, coverage: "retained", gap: null });
  store.ingestPage(trace, page([event(2), event(3), event(4)], 1, 4));
  store.ingestPage(trace, page([event(3)], 0, 3)); // Earlier facts still exist locally.
  expect(store.run(trace)).toMatchObject({ sequence: 4, coverage: "retained", gap: null });
  expect(store.factCount()).toBe(4); store.close();
});

test("only the same physical Runtime stream can fill missing sequence positions", async () => {
  const f = await fixture(); const store = new f.TelemetryStore(f.path);
  const first = store.registerRun(binding()), alias = store.registerRun(binding("alias"));
  store.ingestPage(first, page([event(1), event(2)]));
  store.ingestPage(alias, page([event(3)], 0, 3));
  expect(store.run(alias)).toMatchObject({ coverage: "retained", gap: null });
  const other = store.registerRun(binding("other", "runtime-b"));
  store.observe(other, { ...event(1), run_id: "another-stream" });
  store.observe(other, { ...event(2), run_id: "another-stream" });
  store.ingestPage(other, page([event(3)], 0, 3));
  expect(store.run(other)).toMatchObject({ sequence: 3, coverage: "partial", gap: "sequence_gap" });
  store.close();
});

test("sequence gap, appended facts and cursor roll back together if checkpointing fails", async () => {
  const f = await fixture(); const store = new f.TelemetryStore(f.path); const trace = store.registerRun(binding());
  store.db.exec(`CREATE TRIGGER fail_gap_checkpoint BEFORE UPDATE ON telemetry_runs
    WHEN NEW.gap='sequence_gap' BEGIN SELECT RAISE(ABORT, 'checkpoint failed'); END;`);
  expect(() => store.ingestPage(trace, page([event(3)], 0, 3))).toThrow("checkpoint failed");
  expect(store.run(trace)).toMatchObject({ sequence: 0, latestSequence: 0, coverage: "pending", gap: null });
  expect(store.factCount()).toBe(0);
  expect(store.events(trace)).toEqual([]);
  store.db.exec("DROP TRIGGER fail_gap_checkpoint");
  store.ingestPage(trace, page([event(3)], 0, 3));
  expect(store.run(trace)).toMatchObject({ sequence: 3, coverage: "partial", gap: "sequence_gap" });
  store.close();
});

test("source history gaps and unknown stream versions are retained as incomplete coverage", async () => {
  const f = await fixture(); const store = new f.TelemetryStore(f.path); const trace = store.registerRun(binding());
  store.ingestPage(trace, page([{ ...event(1), contract_version: 99 }]));
  expect(store.run(trace)?.coverage).toBe("partial");
  store.markGap(trace, "history_unavailable"); expect(store.run(trace)).toMatchObject({ coverage: "partial", gap: "history_unavailable" });
  expect(store.events(trace)).toHaveLength(1); store.close();
});

test("global discovery cursor is compare-and-set and independent for each Runtime identity", async () => {
  const f = await fixture(); const store = new f.TelemetryStore(f.path);
  expect(store.globalCursor("runtime-a")).toBe(0);
  expect(store.advanceGlobalCursor("runtime-a", 0, 12)).toBe(true);
  expect(store.advanceGlobalCursor("runtime-a", 0, 99)).toBe(false);
  expect(store.globalCursor("runtime-a")).toBe(12); expect(store.globalCursor("runtime-b")).toBe(0);
  expect(() => store.advanceGlobalCursor("runtime-a", 12, 11)).toThrow(); store.close();
  const reopened = new f.TelemetryStore(f.path); expect(reopened.globalCursor("runtime-a")).toBe(12); reopened.close();
});

test("read-only telemetry readers cannot change facts and run paging is bounded", async () => {
  const f = await fixture(); const writer = new f.TelemetryStore(f.path);
  const first = writer.registerRun(binding("first")); writer.registerRun({ ...binding("second"), startedAt: 2000 });
  writer.ingestPage(first, page([event(1)])); writer.close();
  const reader = new f.TelemetryStore(f.path, { readonly: true });
  expect(reader.runs(1, 0)[0]?.publicRunId).toBe("second"); expect(reader.runs(1, 1)[0]?.publicRunId).toBe("first");
  expect(reader.events(first)).toHaveLength(1);
  expect(() => reader.registerRun(binding("forbidden"))).toThrow();
  expect(() => reader.runs(1001)).toThrow(); expect(() => reader.runs(1, -1)).toThrow(); reader.close();
});

test("receipt content hashes never persist or participate in fact equality", async () => {
  const f = await fixture(); const store = new f.TelemetryStore(f.path); const trace = store.registerRun(binding());
  const receipt = (digest: string) => ({ ...event(1, { request_id: "answer", provider_attempt: 1, receipt_id: `model-request:${digest}`, request_digest: digest, message_digest: digest, tool_schema_digest: digest, options_digest: digest, tool_exposure_digest: digest, request_artifact_handle: `artifact:${digest}`, provider_request_artifact_handle: `artifact:${digest}` }), type: "model.request.receipt" });
  const first = "a".repeat(64), second = "b".repeat(64);
  store.observe(trace, receipt(first));
  expect(() => store.ingestPage(trace, page([receipt(second)]))).not.toThrow();
  expect(store.factCount()).toBe(1);
  expect(store.events(trace)[0]?.data).toEqual({ request_id: "answer", provider_attempt: 1 });
  store.close();
  const bytes = readFileSync(f.path);
  expect(bytes.includes(Buffer.from(first))).toBe(false);
  expect(bytes.includes(Buffer.from(second))).toBe(false);
});

test("metadata equality ignores discarded raw content but rejects changed contract versions", async () => {
  const f = await fixture(); const store = new f.TelemetryStore(f.path); const trace = store.registerRun(binding());
  const first = event(1, { status: "observed", input_tokens: 10, output_tokens: 2, private_text: "first private text" });
  store.ingestPage(trace, page([first]));
  store.ingestPage(trace, page([event(1, { output_tokens: 2, input_tokens: 10, status: "observed", private_text: "second private text" })]));
  expect(store.factCount()).toBe(1);
  expect(() => store.ingestPage(trace, page([{ ...first, contract_version: 1 }]))).toThrow();
  store.close();
});

test("aliases cannot assign the same physical stream to conflicting Agents or installations", async () => {
  const f = await fixture(); const store = new f.TelemetryStore(f.path);
  const first = store.registerRun(binding("first")); store.ingestPage(first, page([event(1)]));
  const wrong = store.registerRun({ ...binding("wrong"), agentId: "agent-b" });
  expect(() => store.ingestPage(wrong, page([event(1)]))).toThrow();
  expect(store.events(wrong)).toEqual([]);
  const unknown = store.registerRun({ runtimeIdentity: "runtime-a", publicRunId: "unknown", source: "unknown", startedAt: 1000 });
  store.ingestPage(unknown, page([event(1)]));
  expect(() => store.registerRun({ ...binding("unknown"), installationId: "installation-b" })).toThrow();
  expect(store.run(unknown)?.installationId).toBeNull(); store.close();
});

test("run registration enriches missing attribution but never reassigns an existing owner", async () => {
  const f = await fixture(); const store = new f.TelemetryStore(f.path);
  const trace = store.registerRun({ runtimeIdentity: "runtime-a", publicRunId: "public-run", source: "unknown", startedAt: 1100 });
  expect(store.registerRun(binding())).toBe(trace);
  expect(store.run(trace)).toMatchObject({ agentId: "agent-a", startedAt: 1000 });
  expect(() => store.registerRun({ ...binding(), agentId: "agent-b" })).toThrow();
  expect(store.run(trace)?.agentId).toBe("agent-a"); store.close();
});

test("fresh databases open at schema v2 with the indexed request_id projection", async () => {
  const f = await fixture(); const store = new f.TelemetryStore(f.path);
  expect(store.db.query("PRAGMA user_version").get()).toEqual({ user_version: 2 });
  const trace = store.registerRun(binding());
  store.ingestPage(trace, page([{ ...event(1), type: "model.request.receipt", data: { request_id: "answer", provider_attempt: 1 } }]));
  expect(store.db.query("SELECT request_id FROM telemetry_events").get()).toEqual({ request_id: "answer" });
  expect(store.db.query("SELECT 1 FROM sqlite_master WHERE type='index' AND name='telemetry_events_request'").get()).toBeTruthy();
  expect(store.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='telemetry_retention'").get()).toBeTruthy();
  store.close();
  // A readonly open at v1 is refused without repair; only v2 is served.
  const legacyPath = join(dirname(f.path), "legacy.sqlite");
  const legacy = new Database(legacyPath, { create: true });
  legacy.exec("PRAGMA user_version=1;"); legacy.close();
  expect(() => new f.TelemetryStore(legacyPath, { readonly: true })).toThrow("Telemetry schema is not initialized");
});

test("v1 databases migrate on open: backfilled indexed request_id, byte-identical dedup", async () => {
  const f = await fixture();
  const raw = { run_id: "raw-run", sequence: 1, cursor: 11, projection_position: 21, contract_version: 2, type: "model.request.receipt", data: { request_id: "answer", provider_attempt: 1 }, occurred_at: 1.001 };
  // Produce the canonical projected bytes (fingerprint + event_json) with a v2 writer.
  const source = new f.TelemetryStore(join(dirname(f.path), "source.sqlite"));
  const trace = source.registerRun(binding());
  source.ingestPage(trace, page([raw]));
  const projected = source.db.query("SELECT fingerprint, event_json, occurred_at, kind, unsupported_contract FROM telemetry_events")
    .get() as { fingerprint: string; event_json: string; occurred_at: number; kind: string; unsupported_contract: number };
  source.close();
  // Build the exact v1 shape (no request_id column) around those bytes.
  const legacy = new Database(f.path, { create: true });
  legacy.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE telemetry_runs (
      trace_id TEXT PRIMARY KEY, runtime_identity TEXT NOT NULL, public_run_id TEXT NOT NULL,
      agent_id TEXT, agent_revision INTEGER, installation_id TEXT, task_id TEXT, attempt_id TEXT,
      correlation_id TEXT, model_id TEXT, source TEXT NOT NULL, started_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', sequence INTEGER NOT NULL DEFAULT 0,
      latest_sequence INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
      coverage TEXT NOT NULL DEFAULT 'pending', gap TEXT,
      UNIQUE(runtime_identity, public_run_id));
    CREATE TABLE telemetry_events (
      runtime_identity TEXT NOT NULL, raw_run_id TEXT NOT NULL, sequence INTEGER NOT NULL,
      fingerprint TEXT NOT NULL, event_json TEXT NOT NULL, occurred_at INTEGER NOT NULL,
      kind TEXT NOT NULL, unsupported_contract INTEGER NOT NULL,
      PRIMARY KEY(runtime_identity, raw_run_id, sequence));
    CREATE TABLE telemetry_stream_links (trace_id TEXT NOT NULL, runtime_identity TEXT NOT NULL, raw_run_id TEXT NOT NULL,
      PRIMARY KEY(trace_id, runtime_identity, raw_run_id));
    CREATE TABLE telemetry_global_cursors(runtime_identity TEXT PRIMARY KEY, cursor INTEGER NOT NULL);
    PRAGMA user_version=1;`);
  legacy.query(`INSERT INTO telemetry_runs(trace_id,runtime_identity,public_run_id,agent_id,agent_revision,installation_id,source,started_at,updated_at,sequence,latest_sequence,status,coverage)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(trace, "runtime-a", "public-run", "agent-a", 3, "installation-a", "coding", 1000, 1000, 1, 1, "completed", "retained");
  legacy.query("INSERT INTO telemetry_events(runtime_identity,raw_run_id,sequence,fingerprint,event_json,occurred_at,kind,unsupported_contract) VALUES('runtime-a','raw-run',1,?,?,?,?,?)")
    .run(projected.fingerprint, projected.event_json, projected.occurred_at, projected.kind, projected.unsupported_contract);
  legacy.query("INSERT INTO telemetry_stream_links VALUES(?,?,?)").run(trace, "runtime-a", "raw-run");
  legacy.close();
  const store = new f.TelemetryStore(f.path);
  expect(store.db.query("PRAGMA user_version").get()).toEqual({ user_version: 2 });
  // The projection is backfilled from the persisted JSON and indexed.
  expect(store.db.query("SELECT request_id, fingerprint FROM telemetry_events").get()).toEqual({ request_id: "answer", fingerprint: projected.fingerprint });
  expect(store.db.query("SELECT 1 FROM sqlite_master WHERE type='index' AND name='telemetry_events_request'").get()).toBeTruthy();
  // Dedup semantics for already-projected rows are byte-identical: an exact replay is a
  // no-op against the migrated fingerprint, and a changed fact still conflicts.
  store.ingestPage(trace, page([raw]));
  expect(store.factCount()).toBe(1);
  expect(store.events(trace)[0]?.data).toEqual({ request_id: "answer", provider_attempt: 1 });
  expect(() => store.ingestPage(trace, page([{ ...raw, data: { ...raw.data, provider_attempt: 2 } }]))).toThrow("Conflicting");
  expect(store.factCount()).toBe(1);
  store.close();
});

test("retention prunes expired facts beyond the per-stream minimum and records the gap explicitly", async () => {
  const f = await fixture(); const day = 86_400_000, now = Date.now();
  const at = (ms: number, sequence: number, rawRunId = "raw-run") => ({ ...event(sequence), run_id: rawRunId, occurred_at: ms / 1000 });
  let store = new f.TelemetryStore(f.path);
  const mixed = store.registerRun({ ...binding("mixed"), startedAt: now - 40 * day });
  store.ingestPage(mixed, page(Array.from({ length: 70 }, (_, i) => at(now - 40 * day + (i + 1) * 1000, i + 1)), 0, 70, 70));
  store.ingestPage(mixed, { events: [at(now, 71)], afterSequence: 70, nextSequence: 71, latestSequence: 71, status: "completed" });
  const stale = store.registerRun({ ...binding("stale"), startedAt: now - 40 * day });
  const fresh = store.registerRun({ ...binding("fresh"), startedAt: now - day });
  store.ingestPage(fresh, page([at(now - day, 1, "raw-fresh")], 0, 1, 1));
  expect(store.factCount()).toBe(72);
  store.close();
  // Backdate the hourly gate so reopening performs the maintenance pass.
  const gate = new Database(f.path); gate.query("UPDATE telemetry_retention SET last_checked_at=?").run(now - 2 * 3_600_000); gate.close();
  store = new f.TelemetryStore(f.path);
  // The newest 64 rows of the expired stream survive (per-stream minimum), the six
  // beyond it are gone, the recent fact and run are untouched, and the expired
  // event-less registration is deleted.
  expect(store.factCount()).toBe(65);
  expect(store.events(mixed).map(item => item.sequence)).toEqual(Array.from({ length: 64 }, (_, i) => i + 8));
  expect(store.run(stale)).toBeNull();
  expect(store.run(fresh)).toMatchObject({ gap: null, coverage: "retained" });
  const pruned = store.run(mixed)!;
  expect(pruned.gap).toMatch(/^pruned_before_\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);
  expect(pruned.coverage).toBe("partial");
  const marker = store.db.query("SELECT pruned_before FROM telemetry_retention WHERE name='window'").get() as { pruned_before: number | null };
  expect(marker.pruned_before).not.toBeNull();
  expect(Math.abs(marker.pruned_before! - (Date.now() - 30 * day))).toBeLessThan(120_000);
  // A second open within the hour does no delete work even with freshly seeded expired rows.
  const second = store.registerRun({ ...binding("second"), startedAt: now - 40 * day });
  store.ingestPage(second, page(Array.from({ length: 70 }, (_, i) => at(now - 40 * day + i * 1000, i + 1, "raw-second")), 0, 70, 70));
  store.close();
  store = new f.TelemetryStore(f.path);
  expect(store.events(second).map(item => item.sequence)).toEqual(Array.from({ length: 70 }, (_, i) => i + 1));
  expect(store.run(second)?.gap).toBeNull();
  store.close();
  // Once the gate expires again, the same rows are pruned down to the minimum.
  const gate2 = new Database(f.path); gate2.query("UPDATE telemetry_retention SET last_checked_at=?").run(Date.now() - 2 * 3_600_000); gate2.close();
  store = new f.TelemetryStore(f.path);
  expect(store.events(second)).toHaveLength(64);
  expect(store.run(second)?.gap).toMatch(/^pruned_before_/u);
  store.close();
});

test("a poll after pruning keeps the retention gap instead of relabelling it as a sequence gap", async () => {
  const f = await fixture(); const day = 86_400_000, now = Date.now();
  const at = (ms: number, sequence: number) => ({ ...event(sequence), run_id: "raw-run", occurred_at: ms / 1000 });
  let store = new f.TelemetryStore(f.path);
  const mixed = store.registerRun({ ...binding("mixed"), startedAt: now - 40 * day });
  store.ingestPage(mixed, page(Array.from({ length: 70 }, (_, i) => at(now - 40 * day + (i + 1) * 1000, i + 1)), 0, 70, 70));
  store.ingestPage(mixed, { events: [at(now, 71)], afterSequence: 70, nextSequence: 71, latestSequence: 71, status: "completed" });
  store.close();
  const gate = new Database(f.path); gate.query("UPDATE telemetry_retention SET last_checked_at=?").run(now - 2 * 3_600_000); gate.close();
  store = new f.TelemetryStore(f.path);
  const pruned = store.run(mixed)!;
  expect(pruned.gap).toMatch(/^pruned_before_/u);
  expect(pruned.coverage).toBe("partial");
  // Retention deleted this run's prefix, so a re-read of an already committed
  // suffix finds COUNT(*) < MAX(sequence). Reporting that as a source sequence
  // gap would blame the Runtime for our own pruning.
  store.ingestPage(mixed, { events: [], afterSequence: 71, nextSequence: 71, latestSequence: 71, status: "completed" });
  expect(store.run(mixed)!.gap).toBe(pruned.gap);
  expect(store.run(mixed)!.coverage).toBe("partial");
  store.close();
});

test("retention prunes the sibling submissions ledger with the same window and never creates it", async () => {
  const f = await fixture(); const day = 86_400_000, now = Date.now();
  const ledgerPath = join(dirname(f.path), "telemetry-submissions.sqlite");
  let store = new f.TelemetryStore(f.path);
  store.close();
  expect(existsSync(ledgerPath)).toBe(false);
  const ledger = new Database(ledgerPath, { create: true });
  ledger.exec(`CREATE TABLE submissions (
    runtime_identity TEXT NOT NULL, session_id TEXT NOT NULL, client_request_id TEXT NOT NULL,
    public_run_id TEXT, started_at INTEGER NOT NULL, attribution_json TEXT NOT NULL,
    PRIMARY KEY(runtime_identity,session_id,client_request_id));`);
  const insert = ledger.query("INSERT INTO submissions(runtime_identity,session_id,client_request_id,started_at,attribution_json) VALUES(?,?,?,?,?)");
  for (let i = 0; i < 70; i++) insert.run("runtime-a", "s", `old-${i}`, now - 40 * day + i, "{}");
  for (let i = 0; i < 3; i++) insert.run("runtime-a", "s", `recent-${i}`, now - i, "{}");
  insert.run("runtime-b", "s", "quiet-only-history", now - 40 * day, "{}");
  ledger.close();
  const gate = new Database(f.path); gate.query("UPDATE telemetry_retention SET last_checked_at=?").run(now - 2 * 3_600_000); gate.close();
  store = new f.TelemetryStore(f.path);
  const check = new Database(ledgerPath, { readonly: true });
  // Expired rows beyond the per-identity minimum are gone (64 kept: 61 old + 3 recent);
  // a quiet identity never loses its only history.
  expect(check.query("SELECT COUNT(*) AS n FROM submissions WHERE runtime_identity='runtime-a'").get()).toEqual({ n: 64 });
  expect(check.query("SELECT COUNT(*) AS n FROM submissions WHERE runtime_identity='runtime-b'").get()).toEqual({ n: 1 });
  check.close(); store.close();
});

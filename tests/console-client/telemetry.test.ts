import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { TelemetryStore } from "../../src/telemetry/store.ts";
import { TelemetryQuery } from "../../src/telemetry/query.ts";
import { deferred, featureHarness, flush } from "./support/feature-harness.ts";

const modulePath = "./features/telemetry/index.ts";
const roots: Array<{ root: string; store: TelemetryStore }> = [];
afterEach(() => { for (const { root, store } of roots.splice(0)) { store.close(); rmSync(root, { recursive: true, force: true }); } });
const wire = (data: unknown) => ({ schemaVersion: "voxloom.telemetry.v1", availability: "available", data });
const unavailable = { schemaVersion: "voxloom.telemetry.v1", availability: "unavailable", reason: "not_collected", data: null };
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-telemetry-client-")), store = new TelemetryStore(join(root, "telemetry.sqlite"));
  roots.push({ root, store });
  const query = new TelemetryQuery(store), at = Date.now() - 3600000;
  const register = (publicRunId: string, agentId: string | null, startedAt = at) => store.registerRun({ runtimeIdentity: "runtime-test", publicRunId, agentId, source: "coding", startedAt });
  const event = (sequence: number, type: string, data: Record<string, unknown> = {}, raw = "raw-main") => ({ run_id: raw, sequence, contract_version: 2, type, data, occurred_at: (at + sequence * 10) / 1000 });
  const usage = { request_id: "request-a", status: "observed", input_tokens: 100, output_tokens: 20, total_tokens: 120, cache_semantics: "separate_from_input", cache_status: "observed", cache_read_tokens: 70, cache_write_tokens: 5, cost_microunits: 7, context_input_tokens: 9999999 };
  const events = [
    event(1, "run.started"),
    event(2, "model.request.receipt", { request_id: "request-a", provider_attempt: 1, provider_id: "provider-a", model_binding: "binding-a", upstream_model: "upstream-a", api_format: "anthropic" }),
    event(3, "model.request.started", { request_id: "request-a" }),
    event(4, "model.request.attempt.failed", { request_id: "request-a", provider_attempt: 1, status: 429, provider_code: "rate_limit", duration_ms: 2.5 }),
    event(5, "model.request.receipt", { request_id: "request-a", provider_attempt: 2 }),
    event(6, "model.usage", usage),
    event(7, "model.request.started", { request_id: "fallback" }),
    event(8, "tool.requested", { request_id: "tool-request", tool_id: "read_file" }),
    event(9, "tool.completed", { request_id: "tool-request", tool_id: "read_file", status: "completed" }),
    ...Array.from({ length: 49 }, (_, i) => event(10 + i, "run.started")),
    event(59, "future.kind", { authorization: "provider-secret" }),
    event(60, "run.completed", { status: "completed" }),
  ];
  const ingest = (trace: string, facts = events) => store.ingestPage(trace, { events: facts, afterSequence: 0, nextSequence: facts.at(-1)!.sequence, latestSequence: facts.at(-1)!.sequence, status: "completed" });
  const trace = register("public-main", "agent-a", at + 1000); ingest(trace);
  for (let i = 0; i < 22; i++) { const alias = register("alias-" + i, null, at + i); ingest(alias); }
  const b = register("public-b", "agent-b"); ingest(b, [event(1, "model.usage", { status: "unknown" }, "raw-b")]);
  const unknown = register("unattributed", null); ingest(unknown, [event(1, "model.usage", { ...usage, input_tokens: 10, output_tokens: 5, cache_semantics: "subset_of_input", cost_microunits: undefined }, "raw-unknown")]);
  const request = async (path: string) => {
    if (path === "/agents") return [{ agentId: "agent-a", displayName: "Alpha", instructions: "private-agent-instructions" }, { agentId: "agent-b", displayName: "Beta" }];
    const url = new URL(path, "https://fixture.invalid"), p = url.searchParams;
    const window = { from: Number(p.get("from")), to: Number(p.get("to")), ...(p.has("agentId") ? { agentId: p.get("agentId")! } : {}) };
    if (url.pathname === "/telemetry/overview") return wire(query.overview(window));
    if (url.pathname === "/telemetry/runs") return wire(query.runs({ ...window, limit: Number(p.get("limit")), offset: Number(p.get("offset")) }));
    if (url.pathname.startsWith("/telemetry/runs/")) return wire(query.detail(url.pathname.split("/").at(-1)!, { limit: Number(p.get("limit")), ...(p.has("after") ? { after: p.get("after")! } : {}) }));
    throw new Error("Unexpected route " + path);
  };
  return { store, query, trace, at, request };
}
async function harness(request: (path: string, options?: any) => Promise<unknown>) {
  expect(await Bun.file(resolve(import.meta.dir, "../../src/admin/console/client/features/telemetry/index.ts")).exists()).toBe(true);
  return featureHarness(modulePath, "createTelemetryPage", request);
}
async function openAgent(h: Awaited<ReturnType<typeof harness>>) { h.button("查看 Agent Alpha").click(); await flush(); }
async function openRun(h: Awaited<ReturnType<typeof harness>>) { h.button("查看运行 public-main").click(); await flush(); }

test("delivery evidence has a separate bounded section, never claims aggregate coverage or platform publication", async () => {
  const f = fixture();
  const delivery = { coverage: "partial", association: { conversation: "unavailable", coding: "task_attempt", routine: "unavailable", announcement: "unavailable" }, evidence: ["durable_event"], truncated: true,
    notes: ["task_attempt_not_one_model_run", "worker_dispatcher_projection_not_platform_publication"], records: [{ source: "coding", evidence: "durable_event", id: "delivery-1", kind: "CodingDeliveryFailed", state: "outcome_unknown", occurredAt: f.at, timestampBasis: "producer_reported", sequence: 1, attemptCount: 2, providerSequence: null, receipt: "robot:receipt", receiptKind: "host_generated", errorCode: "outcome_unknown", taskId: "task", attemptId: "attempt", announcementId: null, targetId: null, jobId: null, jobAttempt: null, allocationId: null, agentId: null, agentRevision: null, body: "PRIVATE BODY" }] };
  const h = await harness(async path => { const response: any = await f.request(path); if (path.startsWith("/telemetry/runs/")) response.data.delivery = delivery; return response; });
  await h.page.refresh(); await openAgent(h); await openRun(h);
  const section = h.byId("telemetry-delivery");
  expect(section.textContent).toContain("部分历史"); expect(section.textContent).toContain("截断");
  expect(section.textContent).toContain("CodingDeliveryFailed"); expect(section.textContent).toContain("outcome_unknown");
  expect(section.textContent).toContain("宿主生成"); expect(section.textContent).toContain("producer_reported");
  expect(section.textContent).toContain("不是物理发送次数"); expect(section.textContent).toContain("不证明平台发布");
  expect(section.textContent).not.toContain("PRIVATE BODY"); expect(h.page.node.textContent).not.toContain("未接入");
  expect(h.page.node.textContent).toContain("汇总投递：不可用");
  expect(h.byId("telemetry-stages").querySelectorAll("details")).toHaveLength(50);
  h.button("下一页阶段").click(); await flush();
  expect(h.byId("telemetry-delivery").textContent).toContain("CodingDeliveryFailed");
  expect(h.byId("telemetry-stages").querySelectorAll("details")).toHaveLength(10);
});

test("malformed delivery records do not replace verified detail or expose arbitrary JSON", async () => {
  const f = fixture(); let malformed = false;
  const h = await harness(async path => { const response: any = await f.request(path); if (malformed && path.startsWith("/telemetry/runs/")) response.data.delivery = { coverage: "partial", records: [{ body: "PRIVATE BODY" }] }; return response; });
  await h.page.refresh(); await openAgent(h); await openRun(h);
  expect(h.byId("telemetry-delivery").textContent).toContain("不可用");
  malformed = true; h.button("下一页阶段").click(); await flush();
  expect(h.byId("telemetry-message").textContent).toContain("读取失败");
  expect(h.byId("telemetry-detail").textContent).not.toContain("PRIVATE BODY");
  expect(h.byId("telemetry-stages").querySelectorAll("details")).toHaveLength(50);
});

const deliveryRecord = (source: string, extra: Record<string, unknown> = {}) => ({
  source, evidence: "latest_snapshot", id: "record-1", kind: "outbound", state: "completed", occurredAt: 1, timestampBasis: "host_recorded",
  sequence: null, attemptCount: 1, providerSequence: null, receipt: null, receiptKind: null, errorCode: null, taskId: null, attemptId: null,
  announcementId: null, targetId: null, jobId: null, jobAttempt: null, allocationId: null, agentId: null, agentRevision: null, ...extra });
const association = { conversation: "run", coding: "unavailable", routine: "unavailable", announcement: "announcement" };

test("per-source association is displayed with its own record count and never borrows coverage", async () => {
  const f = fixture();
  const mixed = { coverage: "partial", association: { ...association, conversation: "ambiguous" }, evidence: ["latest_snapshot"], truncated: false, notes: ["partial_history"],
    records: [deliveryRecord("announcement", { id: "event-1", kind: "target_delivered", announcementId: "a-1", targetId: "t-1" })] };
  const h = await harness(async path => { const response: any = await f.request(path); if (path.startsWith("/telemetry/runs/")) response.data.delivery = mixed; return response; });
  await h.page.refresh(); await openAgent(h); await openRun(h);
  const section = h.byId("telemetry-delivery");
  expect(section.textContent).toContain("会话 ambiguous（0 条）");
  expect(section.textContent).toContain("公告 announcement（1 条）");
  expect(section.textContent).toContain("编码任务 unavailable（0 条）");
  expect(section.textContent).toContain("歧义关联");
  expect(section.textContent).toContain("部分历史");
  expect(section.textContent).not.toContain("没有可安全关联的投递证据");
});

test("a linked source without retained records is shown as unknown, not as coverage or zero sends", async () => {
  const f = fixture();
  const linked = { coverage: "unavailable", association, evidence: [], truncated: false, notes: ["no_retained_delivery_link"], records: [] };
  const h = await harness(async path => { const response: any = await f.request(path); if (path.startsWith("/telemetry/runs/")) response.data.delivery = linked; return response; });
  await h.page.refresh(); await openAgent(h); await openRun(h);
  const section = h.byId("telemetry-delivery");
  expect(section.textContent).toContain("覆盖：不可用");
  expect(section.textContent).toContain("会话 run（0 条）");
  expect(section.textContent).toContain("已关联但没有保留投递记录");
  expect(section.textContent).toContain("不是零次发送");
  expect(section.textContent).toContain("没有可安全关联的投递证据");
});

test("a scalar, unknown or record-inconsistent association structure is rejected instead of rendered", async () => {
  const f = fixture(); let corrupt: ((value: any) => any) | null = null;
  const base = { coverage: "partial", association, evidence: ["latest_snapshot", "durable_event"], truncated: false, notes: [],
    records: [deliveryRecord("outbound"), deliveryRecord("announcement", { evidence: "durable_event", id: "event-1", kind: "target_delivered", announcementId: "a-1", targetId: "t-1" })] };
  const h = await harness(async path => { const response: any = await f.request(path); if (path.startsWith("/telemetry/runs/")) response.data.delivery = corrupt ? corrupt(structuredClone(base)) : base; return response; });
  await h.page.refresh(); await openAgent(h); await openRun(h);
  const shown = h.byId("telemetry-detail").textContent;
  expect(shown).toContain("会话 run（1 条）");
  const broken = [
    (d: any) => ({ ...d, association: "run" }),
    (d: any) => ({ ...d, association: { ...d.association, coding: "invented" } }),
    (d: any) => ({ ...d, association: { ...d.association, conversation: "unavailable" } }),
    (d: any) => ({ ...d, association: { ...d.association, announcement: "ambiguous" } }),
    (d: any) => ({ ...d, association: { conversation: "run", coding: "task_attempt", routine: "routine_execution" } }),
    (d: any) => ({ ...d, records: d.records.map((r: any) => ({ ...r, errorCode: "PRIVATE ERROR: /Users/operator/.voxloom" })) }),
    (d: any) => ({ ...d, records: [...d.records, deliveryRecord("routine", { jobId: "job" })] }),
  ];
  for (const mutate of broken) {
    corrupt = mutate; h.button("下一页阶段").click(); await flush();
    expect(h.byId("telemetry-message").textContent).toContain("读取失败");
    expect(h.byId("telemetry-detail").textContent).toBe(shown);
    expect(h.page.node.textContent).not.toContain("PRIVATE ERROR");
  }
});

test("lazy browser bundle reads real SQLite DTOs, separates aliases from streams and requires explicit Agent selection", async () => {
  const f = fixture(), h = await harness(f.request);
  expect(h.calls).toHaveLength(0);
  expect(h.page.isDirty()).toBe(false);
  await h.page.refresh();
  expect(h.byId("telemetry-public-count").textContent).toContain("25");
  expect(h.byId("telemetry-stream-count").textContent).toContain("3");
  expect(h.byId("telemetry-comparison").textContent).toContain("Alpha");
  expect(h.byId("telemetry-comparison").textContent).toContain("未归属 Agent");
  expect(h.calls.some(c => c.path.startsWith("/telemetry/runs"))).toBe(false);
  const url = new URL(h.calls.find(c => c.path.startsWith("/telemetry/overview"))!.path, "https://fixture.invalid");
  expect(Number(url.searchParams.get("to")) - Number(url.searchParams.get("from"))).toBe(7 * 86400000);
  expect(h.page.node.textContent).toContain("UTC");
  await openAgent(h);
  expect(h.byId("telemetry-runs").textContent).toContain("public-main");
  expect(h.byId("telemetry-runs").textContent).not.toContain("public-b");
  expect(h.page.node.textContent).not.toContain("private-agent-instructions");
  expect(h.calls.every(c => !c.options?.method || c.options.method === "GET")).toBe(true);
  expect(await h.page.beforeLeave()).toBe(true);
});

test("known minima, raw totals, cache arithmetic, missing cost and fallback attempts remain truthful", async () => {
  const f = fixture(), h = await harness(f.request); await h.page.refresh(); await openAgent(h);
  expect(h.byId("telemetry-normalizedInputTokens").textContent).toContain("至少 175");
  expect(h.byId("telemetry-outputTokens").textContent).toContain("至少 20");
  expect(h.byId("telemetry-normalizedTotalTokens").textContent).toContain("至少 195");
  expect(h.byId("telemetry-reportedTotalTokens").textContent).toContain("至少 120");
  expect(h.byId("telemetry-reportedCostMicrounits").textContent).toContain("至少 7");
  expect(h.page.node.textContent).toContain("receipt 尝试：2");
  expect(h.page.node.textContent).toContain("started 回退：1");
  expect(h.page.node.textContent).toContain("扫描内已见尚未关联用量的尝试：2");
  expect(h.page.node.textContent).toContain("投递：不可用");
  expect(h.page.node.textContent).toContain("并非全部 Runtime 指标");
  expect(h.page.node.textContent).not.toMatch(/9999999|￥|¥|\$|花费|账单金额/);
  h.input("telemetry-agent", "agent-b", "change"); h.button("应用筛选").click(); await flush();
  expect(h.byId("telemetry-normalizedTotalTokens").textContent).toContain("不可用");
  expect(h.byId("telemetry-reportedCostMicrounits").textContent).toContain("未计价");
});

test("run and bounded stage pagination retain fixed window and typed receipt/tool timing evidence", async () => {
  const f = fixture(), h = await harness(f.request); await h.page.refresh(); await openAgent(h);
  const first = new URL(h.calls.find(c => c.path.startsWith("/telemetry/runs?"))!.path, "https://fixture.invalid");
  await openRun(h);
  expect(h.byId("telemetry-detail").textContent).toContain("provider-a");
  expect(h.byId("telemetry-detail").textContent).toContain("providerAttempt 2");
  expect(h.byId("telemetry-detail").textContent).toContain("started · sequence 7");
  expect(h.byId("telemetry-detail").textContent).toContain("rate_limit");
  expect(h.byId("telemetry-detail").textContent).toContain("reported_duration");
  expect(h.byId("telemetry-detail").textContent).toContain("requested_to_terminal");
  expect(h.byId("telemetry-detail").textContent).toContain("read_file");
  expect(h.byId("telemetry-stages").querySelectorAll("details")).toHaveLength(50);
  h.button("下一页阶段").click(); await flush();
  expect(h.byId("telemetry-stages").querySelectorAll("details")).toHaveLength(10);
  expect(h.byId("telemetry-stages").textContent).toContain("future.kind");
  expect(h.calls.some(c => c.path.includes("&after="))).toBe(true);
  expect(h.byId("telemetry-detail").textContent).not.toContain("provider-secret");
  h.button("返回阶段首页").click(); await flush();
  expect(h.byId("telemetry-stages").querySelectorAll("details")).toHaveLength(50);
  h.button("下一页运行").click(); await flush();
  expect(h.byId("telemetry-detail").textContent).toBe("");
  const last = new URL(h.calls.filter(c => c.path.startsWith("/telemetry/runs?")).at(-1)!.path, "https://fixture.invalid");
  expect(last.searchParams.get("offset")).toBe("20");
  expect(last.searchParams.get("from")).toBe(first.searchParams.get("from"));
  expect(last.searchParams.get("to")).toBe(first.searchParams.get("to"));
  h.button("上一页运行").click(); await flush();
  expect(h.byId("telemetry-runs").textContent).toContain("public-main");
});

test("time changes apply explicitly, invalid bounds issue no request, reset fences selected data", async () => {
  const f = fixture(), h = await harness(f.request); await h.page.refresh(); await openAgent(h); await openRun(h);
  const count = h.calls.length;
  h.input("telemetry-from", "2026-01-02T00:00:00"); h.input("telemetry-to", "2026-01-01T00:00:00");
  expect(h.calls).toHaveLength(count);
  h.button("应用筛选").click(); await flush(); expect(h.calls).toHaveLength(count);
  expect(h.byId("telemetry-message").textContent).toContain("366");
  h.input("telemetry-from", "2020-01-01T00:00:00"); h.input("telemetry-to", "2026-01-01T00:00:00");
  h.button("应用筛选").click(); await flush(); expect(h.calls).toHaveLength(count);
  h.button("重置为最近 7 天").click(); await flush();
  expect(h.byId("telemetry-detail").textContent).toBe("");
  expect(h.byId("telemetry-runs").textContent).toContain("选择 Agent");
});

test("not-collected database differs from an available zero-run window; diagnostics are visible", async () => {
  const f = fixture(); let mode = "unavailable";
  const h = await harness(async path => {
    if (path === "/agents") return [];
    if (mode === "unavailable") return unavailable;
    const response: any = await f.request(path);
    if (mode === "zero") response.data = f.query.overview({ ...response.data.window, from: response.data.window.from, to: response.data.window.from + 1 });
    if (mode === "zero") response.data.window = { from: Number(new URL(path, "https://fixture.invalid").searchParams.get("from")), to: Number(new URL(path, "https://fixture.invalid").searchParams.get("to")) };
    if (mode === "warnings") Object.assign(response.data.summary, { truncated: true, gapRunCount: 1, gapReasons: ["purged_history"], unsupportedContractEventCount: 2, pendingRunCount: 1, partialRunCount: 1, unavailableRunCount: 1, diagnosticsTruncated: true, coverage: "partial" });
    return response;
  });
  await h.page.refresh(); expect(h.page.node.textContent).toContain("尚未采集"); expect(h.page.node.textContent).not.toContain("已登记运行：0");
  mode = "zero"; await h.page.refresh(); expect(h.byId("telemetry-public-count").textContent).toContain("0"); expect(h.page.node.textContent).toContain("当前时间范围没有已登记运行");
  mode = "warnings"; await h.page.refresh();
  for (const text of ["截断", "purged_history", "不支持的契约事件：2", "待采集运行：1", "不可用运行：1", "部分运行：1"]) expect(h.page.node.textContent).toContain(text);
});

test("newer refresh wins, same-scope errors preserve valid data without exposing raw errors", async () => {
  const f = fixture(), old = deferred<unknown>(); let block = false, fail = false;
  const h = await harness(async path => { if (path.startsWith("/telemetry/overview") && fail) throw new Error("Bearer provider-secret"); if (path.startsWith("/telemetry/overview") && block) { block = false; return old.promise; } return f.request(path); });
  await h.page.refresh(); block = true; const stale = h.page.refresh();
  expect(h.byId("telemetry-public-count").textContent).toContain("25");
  await h.page.refresh(); old.reject(new Error("late-secret")); await stale;
  expect(h.byId("telemetry-message").textContent).not.toContain("失败");
  fail = true; await h.page.refresh();
  expect(h.byId("telemetry-public-count").textContent).toContain("25");
  expect(h.byId("telemetry-message").textContent).toContain("读取失败");
  expect(h.page.node.textContent).not.toMatch(/provider-secret|late-secret/);
});

test("Agent changes fence late list and detail responses, and detached controls cannot read", async () => {
  const f = fixture(), late = deferred<unknown>(); let block = false;
  const h = await harness(async path => { if (block && path.startsWith("/telemetry/runs/")) return late.promise; return f.request(path); });
  await h.page.refresh(); await openAgent(h); const oldButton = h.button("查看运行 public-main");
  block = true; oldButton.click(); await flush();
  h.input("telemetry-agent", "agent-b", "change"); h.button("应用筛选").click(); await flush();
  late.resolve(wire(f.query.detail(f.trace))); await flush();
  expect(h.byId("telemetry-detail").textContent).toBe("");
  expect(h.byId("telemetry-runs").textContent).toContain("public-b");
  const count = h.calls.length; oldButton.click(); await flush(); expect(h.calls).toHaveLength(count);
  h.dispose(); expect(h.page.node.textContent).toBe("");
});

test("disposed account cannot publish late errors/results into a newly created account page", async () => {
  const f = fixture(), late = deferred<unknown>();
  const old = await harness(async path => path === "/agents" ? [] : late.promise); const pending = old.page.refresh(); old.dispose();
  const fresh = await harness(async path => path === "/agents" ? [] : unavailable); await fresh.page.refresh();
  late.resolve(wire(f.query.overview({ from: f.at - 1, to: f.at + 2000 }))); await pending;
  expect(old.page.node.textContent).toBe(""); expect(fresh.page.node.textContent).toContain("尚未采集"); expect(fresh.page.node.textContent).not.toContain("Alpha");
});

test("malformed DTOs and mismatched scope are safe errors, not raw HTML or replacement data", async () => {
  const f = fixture(); let mutate: (value: any) => any = value => value;
  const h = await harness(async path => path === "/agents" ? f.request(path) : mutate(await f.request(path)));
  await h.page.refresh();
  const corruptions = [
    (r: any) => ({ ...r, schemaVersion: "future" }),
    (r: any) => { r.data.usage.outputTokens = { value: "<img src=x>", coverage: "observed" }; return r; },
    (r: any) => { r.data.window.agentId = "another-account"; return r; },
    (r: any) => { r.data.agents = "not-an-array"; return r; },
    (r: any) => { r.data.usage.reportedCostMicrounits.currency = "USD"; return r; },
  ];
  for (const corruption of corruptions) {
    mutate = corruption; await h.page.refresh();
    expect(h.byId("telemetry-message").textContent).toContain("读取失败");
    expect(h.byId("telemetry-public-count").textContent).toContain("25");
    expect(h.page.node.textContent).not.toMatch(/<img|another-account|USD/);
  }
});

test("incomplete scans label attempt counts as minima and unsupported stages expose no inferred fields", async () => {
  const f = fixture(); f.store.markGap(f.trace, "purged_history");
  const h = await harness(f.request); await h.page.refresh();
  expect(h.byId("telemetry-comparison").textContent).toContain("至少 2 / 至少 1");
  await openAgent(h);
  expect(h.page.node.textContent).toContain("receipt 尝试：至少 2");
  expect(h.page.node.textContent).toContain("started 回退：至少 1");
  expect(h.page.node.textContent).toContain("purged_history");
  const unsupported = f.store.registerRun({ publicRunId: "unsupported", runtimeIdentity: "runtime-test", agentId: "agent-a", source: "coding", startedAt: f.at + 2000 });
  f.store.ingestPage(unsupported, { events: [{ run_id: "unsupported-raw", sequence: 1, contract_version: 3, type: "model.usage", occurred_at: f.at / 1000, data: { input_tokens: 123456, authorization: "private-key" } }], afterSequence: 0, nextSequence: 1, latestSequence: 1, status: "completed" });
  await h.page.refresh(); h.button("查看运行 unsupported").click(); await flush();
  expect(h.byId("telemetry-detail").textContent).toContain("不支持的契约");
  expect(h.byId("telemetry-detail").textContent).not.toMatch(/123456|private-key/);
});

test("same-scope page failures retain data; refresh and filter reset fence late list results and errors", async () => {
  const f = fixture(), late = deferred<unknown>(); let delayedPath = "", block = false, reject = false;
  const h = await harness(async path => {
    if (path.startsWith("/telemetry/runs?") && block) { delayedPath = path; block = false; return late.promise; }
    if (path.startsWith("/telemetry/runs?") && reject) throw new Error("private-http-body");
    return f.request(path);
  });
  await h.page.refresh(); await openAgent(h); await openRun(h);
  const original = h.byId("telemetry-runs").textContent;
  reject = true; h.button("下一页运行").click(); await flush();
  expect(h.byId("telemetry-runs").textContent).toBe(original);
  expect(h.byId("telemetry-detail").textContent).toBe("");
  expect(h.byId("telemetry-message").textContent).toContain("读取失败");
  expect(h.page.node.textContent).not.toContain("private-http-body");
  reject = false; block = true; h.button("下一页运行").click(); await flush();
  h.button("重置为最近 7 天").click(); await flush();
  late.resolve(await f.request(delayedPath)); await flush();
  expect(h.byId("telemetry-runs").textContent).toContain("选择 Agent");
  expect(h.byId("telemetry-runs").textContent).not.toContain("alias-");
  expect(h.byId("telemetry-message").textContent).not.toContain("失败");
});

test("refresh invalidates old stage reads while preserving displayed detail on same-scope failure", async () => {
  const f = fixture(), late = deferred<unknown>(); let block = false, fail = false;
  const h = await harness(async path => {
    if (fail && path.startsWith("/telemetry/overview")) throw new Error("unavailable");
    if (block && path.startsWith("/telemetry/runs/")) return late.promise;
    return f.request(path);
  });
  await h.page.refresh(); await openAgent(h); await openRun(h);
  const shown = h.byId("telemetry-detail").textContent;
  fail = true; await h.page.refresh(); expect(h.byId("telemetry-detail").textContent).toBe(shown);
  fail = false; block = true; h.button("下一页阶段").click(); await flush();
  expect(h.byId("telemetry-detail").textContent).toBe(shown);
  await h.page.refresh(); late.reject(new Error("late-provider-secret")); await flush();
  expect(h.byId("telemetry-detail").textContent).toBe("");
  expect(h.byId("telemetry-message").textContent).toBe("");
});

test("malformed list/detail cannot replace verified data or invent duration/cursor evidence", async () => {
  const f = fixture(); let corrupt: ((response: any) => any) | null = null, target = "/telemetry/runs/";
  const h = await harness(async path => { const response = await f.request(path); return corrupt && path.startsWith(target) ? corrupt(response) : response; });
  await h.page.refresh(); await openAgent(h); await openRun(h);
  const shown = h.byId("telemetry-detail").textContent;
  const brokenDetails = [
    (r: any) => { r.data.run.agentId = "foreign-agent"; return r; },
    (r: any) => { r.data.stages[0].category = "invented"; return r; },
    (r: any) => { r.data.stages[0] = { ...r.data.stages[0], category: "tool", requestId: "x", toolId: "x", status: null, errorCode: null, duration: { valueMs: 10, evidence: "unavailable", fromSequence: null } }; return r; },
    (r: any) => { r.data.stages.reverse(); return r; },
    (r: any) => { r.data.nextCursor = "<img>"; return r; },
  ];
  for (const mutate of brokenDetails) {
    corrupt = mutate; h.button("下一页阶段").click(); await flush();
    expect(h.byId("telemetry-message").textContent).toContain("读取失败");
    expect(h.byId("telemetry-detail").textContent).toBe(shown);
  }
  target = "/telemetry/runs?"; corrupt = r => { r.data.nextOffset = r.data.offset; return r; };
  const listed = h.byId("telemetry-runs").textContent; h.button("下一页运行").click(); await flush();
  expect(h.byId("telemetry-message").textContent).toContain("读取失败");
  expect(h.byId("telemetry-runs").textContent).toBe(listed);
});

test("changing account identity without disposal erases local state and stops reads", async () => {
  const f = fixture(), h = await harness(f.request); await h.page.refresh(); await openAgent(h); await openRun(h);
  const oldRefresh = h.button("刷新遥测"), count = h.calls.length;
  h.context.session = { ...h.context.session, user: { userId: "new-account" } };
  oldRefresh.click(); await flush();
  expect(h.page.node.textContent).toBe(""); expect(h.calls).toHaveLength(count);
  expect(h.page.isBusy()).toBe(false);
});

test("display-name failure uses IDs, and unknown payload fields never reach native DOM", async () => {
  const f = fixture();
  const h = await harness(async path => {
    if (path === "/agents") throw new Error("secret-registry-body");
    const r: any = await f.request(path);
    r.data.authorization = "provider-secret"; r.data.raw = "<script>secret</script>";
    if (r.data.stages) for (const s of r.data.stages) { s.rawPayload = "private-prompt"; s.authorization = "private-key"; }
    return r;
  });
  await h.page.refresh(); h.button("查看 Agent agent-a").click(); await flush(); await openRun(h);
  expect(h.page.node.textContent).toContain("显示名不可用");
  expect(h.page.node.textContent).not.toMatch(/secret-registry|provider-secret|<script>|private-prompt|private-key/);
});

test("cursor continuation rejects repeated earlier stages rather than presenting them as a new page", async () => {
  const f = fixture();
  const h = await harness(async path => {
    if (path.includes("&after=")) return wire({ ...f.query.detail(f.trace, { limit: 50 }), nextCursor: null });
    return f.request(path);
  });
  await h.page.refresh(); await openAgent(h); await openRun(h);
  const shown = h.byId("telemetry-detail").textContent; h.button("下一页阶段").click(); await flush();
  expect(h.byId("telemetry-message").textContent).toContain("读取失败");
  expect(h.byId("telemetry-detail").textContent).toBe(shown);
});

test("exact subset cache values, partial separate cache and overflow use server quantities without addition", async () => {
  const f = fixture(), trace = f.store.registerRun({ publicRunId: "cache-facts", runtimeIdentity: "runtime-test", agentId: "agent-c", source: "conversation", startedAt: f.at });
  const usage = (sequence: number, data: Record<string, unknown>) => ({ sequence, run_id: "cache-raw", contract_version: 2, type: "model.usage", occurred_at: (f.at + sequence) / 1000, data: { status: "observed", ...data } });
  f.store.ingestPage(trace, { afterSequence: 0, nextSequence: 1, latestSequence: 1, status: "completed", events: [usage(1, { input_tokens: 10, output_tokens: 5, cache_semantics: "subset_of_input", cache_status: "observed", cache_read_tokens: 8, cache_write_tokens: 0 })] });
  const h = await harness(f.request); await h.page.refresh(); h.button("查看 Agent agent-c").click(); await flush();
  expect(h.byId("telemetry-normalizedInputTokens").textContent).toContain("Tokens10");
  expect(h.byId("telemetry-normalizedTotalTokens").textContent).toContain("Tokens15");
  expect(h.byId("telemetry-reportedTotalTokens").textContent).toContain("不可用");
  expect(h.byId("telemetry-reportedCostMicrounits").textContent).toContain("不可用");
  f.store.ingestPage(trace, { afterSequence: 1, nextSequence: 2, latestSequence: 2, status: "completed", events: [usage(2, { input_tokens: 10, output_tokens: 5, cache_semantics: "separate_from_input", cache_status: "unavailable" })] });
  await h.page.refresh(); expect(h.byId("telemetry-normalizedTotalTokens").textContent).toContain("至少 30");
  f.store.ingestPage(trace, { afterSequence: 2, nextSequence: 3, latestSequence: 3, status: "completed", events: [usage(3, { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 1, cache_semantics: "subset_of_input" })] });
  await h.page.refresh(); expect(h.byId("telemetry-normalizedInputTokens").textContent).toContain("溢出下界");
});

test("versionless unavailable responses cannot replace same-scope verified overview, list or detail", async () => {
  const f = fixture(); let brokenTarget = "";
  const h = await harness(async path => brokenTarget && path.startsWith(brokenTarget)
    ? { availability: "unavailable", reason: "not_collected", data: null }
    : f.request(path));
  await h.page.refresh(); await openAgent(h); await openRun(h);
  const shown = () => ["telemetry-overview", "telemetry-runs", "telemetry-detail"].map(id => h.byId(id).textContent);
  const verified = shown();
  brokenTarget = "/telemetry/overview"; await h.page.refresh();
  expect(h.byId("telemetry-message").textContent).toContain("读取失败");
  expect(shown()).toEqual(verified);
  brokenTarget = "/telemetry/runs?"; await h.page.refresh();
  expect(h.byId("telemetry-message").textContent).toContain("读取失败");
  expect(shown()).toEqual(verified);
  brokenTarget = "/telemetry/runs/"; h.button("下一页阶段").click(); await flush();
  expect(h.byId("telemetry-message").textContent).toContain("读取失败");
  expect(shown()).toEqual(verified);
});

test("scan-budget zero counters are scan-local, missing usage is unknown, unsupported counts include unscanned events", async () => {
  const f = fixture(), startedAt = f.at - 60000;
  const trace = f.store.registerRun({ publicRunId: "budget-run", runtimeIdentity: "runtime-test", agentId: "agent-budget", source: "coding", startedAt });
  const event = (sequence: number, type: string, data: Record<string, unknown> = {}, contract_version = 2) => ({ run_id: "budget-raw", sequence, contract_version, type, data, occurred_at: (startedAt + sequence) / 1000 });
  const events = [event(1, "model.request.receipt", { request_id: "late-usage", provider_attempt: 1 }),
    ...Array.from({ length: 4999 }, (_, i) => event(i + 2, "run.started")),
    event(5001, "model.usage", { request_id: "late-usage", status: "observed", input_tokens: 10, output_tokens: 2, cache_semantics: "subset_of_input" }),
    event(5002, "future.kind", {}, 3)];
  f.store.ingestPage(trace, { events, afterSequence: 0, nextSequence: 5002, latestSequence: 5002, status: "completed" });
  const dto = f.query.overview({ from: startedAt, to: f.at, agentId: "agent-budget" });
  expect(dto.summary).toMatchObject({ truncated: true, scannedEventCount: 5000, eventCount: 5002, unsupportedContractEventCount: 1 });
  expect(dto.usage.eventCount).toBe(0);
  expect(dto.model).toMatchObject({ uncorrelatedUsageEventCount: 0, missingUsageAttemptCount: 1 });
  // The apparent missing usage is actually retained just beyond the scan budget.
  expect(f.query.overview({ from: startedAt + 5001, to: f.at, agentId: "agent-budget" }).usage.eventCount).toBe(1);
  const h = await harness(f.request); await h.page.refresh(); h.button("查看 Agent agent-budget").click(); await flush();
  const check = (id: string) => {
    const text = h.byId(id).textContent;
    expect(text).toContain("扫描内已见用量事件：0（部分/截断）");
    expect(text).toContain("扫描内已见未关联用量事件：0（部分/截断）");
    expect(text).toContain("扫描内已见尚未关联用量的尝试：1（部分/截断）");
    expect(text).toContain("不是缺失用量总数或下界");
    expect(text).toContain("保留范围内不支持的契约事件：1（含未扫描事件）");
  };
  check("telemetry-overview"); h.button("查看运行 budget-run").click(); await flush(); check("telemetry-detail");
});

test("partial non-truncated scans qualify their local counters", async () => {
  const f = fixture(); f.store.markGap(f.trace, "purged_history");
  const h = await harness(f.request); await h.page.refresh(); await openAgent(h);
  expect(h.byId("telemetry-overview").textContent).toContain("扫描内已见用量事件：1（部分）");
  expect(h.byId("telemetry-overview").textContent).toContain("扫描内已见未关联用量事件：0（部分）");
  expect(h.byId("telemetry-overview").textContent).toContain("扫描内已见尚未关联用量的尝试：2（部分）");
});

test("registration labels do not imply public sharing and explain separately counted aliases", async () => {
  const f = fixture(), h = await harness(f.request); await h.page.refresh();
  const oldLabel = "公开" + "运行";
  expect(h.byId("telemetry-public-count").textContent).toContain("已登记运行");
  expect(h.byId("telemetry-public-count").textContent).toContain("别名单独计数");
  expect(h.page.node.textContent).toContain("登记不代表公开共享");
  expect(h.page.node.textContent).not.toContain(oldLabel);
  h.button("查看全部已登记运行").click(); await flush();
  expect(h.byId("telemetry-runs").textContent).toContain("已登记运行 25");
  expect(h.page.node.textContent).not.toContain(oldLabel);
  await openRun(h); expect(h.byId("telemetry-detail").textContent).not.toContain(oldLabel);
});

test("read-only loading remains cancellable without shell mutation busy state", async () => {
  const f = fixture(), pending = deferred<unknown>(); let requestPath = "";
  const h = await harness(async path => { if (path.startsWith("/telemetry/overview")) { requestPath = path; return pending.promise; } return f.request(path); });
  const refresh = h.page.refresh();
  expect(h.page.node.getAttribute("aria-busy")).toBe("true");
  expect(h.page.isBusy()).toBe(false);
  expect(await h.page.beforeLeave()).toBe(true);
  h.dispose(); pending.resolve(await f.request(requestPath)); await refresh;
  expect(h.page.node.textContent).toBe("");
});

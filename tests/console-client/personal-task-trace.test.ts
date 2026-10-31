// 执行轨迹: the owner's step trace of a personal task in the Console.
import { describe, expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";

const owner = "c59e39d3-9e1a-4fd4-9fb3-23c9d2399cdd", other = "7a1c1f0e-5e3b-4a39-8f5d-3a3a2c2c9b11";
const id = "69e72947-4cc6-4ba9-a9ee-d9f6513906ae";
const task = (status: string, extra: Record<string, unknown> = {}): any => ({
  request: { requestId: id, userId: owner, source: { provider: "web", connectionScope: "private", conversationId: "c", messageId: "m" }, agent: { ownerAccountId: other, agentId: "a-one", revision: 3 }, policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }, inputDigest: "a".repeat(64), audience: "private", accountPins: [], createdAt: Date.now() - 60_000, revision: 5, revokedAt: null },
  input: "整理本周周报", status, approvals: [], title: "整理本周周报", attention: null, result: null, question: null, ...extra });
const step = (seq: number, kind: string, extra: Record<string, unknown> = {}) => ({ seq, at: 1_700_000_000_000 + seq * 1000, origin: "runtime", kind, level: "info", title: kind, ...extra });
const failedSteps = [
  step(1, "task.admitted", { origin: "host", title: "任务已接收，准备执行", detail: { input: "整理本周周报" } }),
  step(2, "model.tool.request.completed", { title: "模型调用工具 read_file", detail: { name: "read_file", arguments: { path: "a.txt" } } }),
  step(3, "tool.failed", { level: "warn", title: "工具失败 read_file：not_found", detail: { error_code: "not_found" } }),
  step(4, "run.failed", { level: "error", title: "运行失败：provider_stream_failed", detail: { code: "provider_stream_failed", message: "upstream 502 bad gateway" } }),
  step(5, "task.finished", { origin: "host", level: "error", title: "任务失败：runtime_failed", detail: { final: "failed", reason: "runtime_failed" } }),
];

async function open(status: string, pages: (after: number) => unknown, extra: Record<string, unknown> = {}, initialTab?: "telemetry") {
  const handler = async (path: string, options?: any) => {
    if (options?.method) return undefined;
    if (path === "/api/auth/v1/agents") return [];
    if (path === "/api/auth/v1/personal-tasks/summary") return { all: 1, attention: 0, running: 0, done: 0 };
    if (path.startsWith("/api/auth/v1/personal-tasks?")) return [task(status, extra)];
    const trace = /\/personal-tasks\/([0-9a-f-]+)\/trace\?after=(\d+)&limit=500$/.exec(path);
    if (trace) { const value = pages(Number(trace[2])); if (value instanceof Error) throw value; return value; }
    if (path === "/api/auth/v1/personal-tasks/" + id) return task(status, extra);
    throw new Error("unexpected " + path);
  };
  const h = await featureHarness("./features/personal-tasks/index.ts", "createPersonalTasksPage", handler, false, [id, initialTab], owner);
  await h.page.refresh(); await flush();
  return h;
}
const cls = (h: any, name: string) => h.page.node.querySelectorAll("." + name);
const tab = (h: any, name: string) => cls(h, "detail-tabs")[0].querySelectorAll("button").find((b: any) => b.textContent === name);
const traceCalls = (h: any) => h.calls.filter((c: any) => c.path.includes("/trace?")).map((c: any) => c.path.split("/trace")[1]);
const page = (steps: unknown[], hasMore = false) => ({ taskId: id, steps, nextAfter: (steps.at(-1) as any)?.seq ?? 0, hasMore, total: steps.length });

describe("执行轨迹", () => {
  test("digital twin task DTO opens owner Telemetry without weakening source validation", async () => {
    const request = { ...task("completed").request, source: { provider: "digital_twin", connectionScope: "private", conversationId: "twin-group", messageId: "message-id" } };
    const h = await open("completed", () => page(failedSteps), { request, result: { text: "@kafe 补收验证成功", completedAt: Date.now() } }, "telemetry");
    expect(h.page.node.textContent).not.toContain("个人任务读取失败");
    await flush();
    expect(cls(h, "telemetry-row")).toHaveLength(5);
    expect(traceCalls(h)).toEqual(["?after=0&limit=500"]);
    expect(h.calls.some(call => call.path.startsWith("/api/admin"))).toBe(false);
    h.dispose();
    const invalid = await open("completed", () => page([]), { request: { ...request, source: { ...request.source, provider: "unknown_source" } } });
    expect(invalid.page.node.textContent).toContain("个人任务读取失败");
    expect(traceCalls(invalid)).toEqual([]);
    invalid.dispose();
  });

  test("task telemetry uses one row per event and opens readable details and complete trace", async () => {
    const h = await open("failed", after => page(failedSteps.filter(item => item.seq > after)));
    tab(h, "Telemetry").click(); await flush();
    const rows = cls(h, "telemetry-row");
    expect(rows).toHaveLength(5);
    expect(cls(h, "telemetry-scroll")).toHaveLength(1);
    expect(cls(h, "telemetry-table")[0].querySelectorAll("pre")).toHaveLength(0);
    rows[3].click();
    const dialog = cls(h, "telemetry-dialog")[0];
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).toContain("upstream 502 bad gateway");
    expect(dialog.querySelectorAll("pre")).toHaveLength(0);
    h.button("关闭").click();
    expect(cls(h, "telemetry-dialog")).toHaveLength(0);
    h.button("只看异常").click();
    h.button("完整 trace").click();
    expect(cls(h, "telemetry-dialog")[0].querySelectorAll("pre")[0].textContent).toContain("provider_stream_failed");
    expect(cls(h, "telemetry-dialog")[0].querySelectorAll("pre")[0].textContent).toContain("整理本周周报");
    h.dispose();
    expect(cls(h, "telemetry-dialog")).toHaveLength(0);
  });

  test("running task is not read until Telemetry is opened; event rows filter by severity and refresh incrementally", async () => {
    const h = await open("running", after => page(failedSteps.filter(item => item.seq > after)));
    expect(traceCalls(h)).toEqual([]);
    tab(h, "Telemetry").click(); await flush();
    expect(traceCalls(h)).toEqual(["?after=0&limit=500"]);
    const rows = cls(h, "telemetry-row");
    expect(rows).toHaveLength(5);
    expect(rows[3].className).toBe("telemetry-row error");
    expect(rows[3].textContent).toContain("运行失败：provider_stream_failed");
    expect(rows[3].textContent).toContain("run.failed");
    expect(rows[0].textContent).toContain("task.admitted");
    expect(rows[2].textContent).toContain("提醒");
    expect(cls(h, "trace-status")[0].textContent).toBe("共 5 步");
    // 只看异常 keeps warnings and errors; 刷新轨迹 only asks for steps it has not seen.
    h.button("只看异常").click();
    expect(cls(h, "telemetry-row").map((row: any) => row.className)).toEqual(["telemetry-row warn", "telemetry-row error", "telemetry-row error"]);
    h.button("刷新轨迹").click(); await flush();
    expect(traceCalls(h).at(-1)).toBe("?after=5&limit=500");
    h.dispose();
  });

  test("a stopped task explains itself on request: 查看原因 shows the error steps", async () => {
    const h = await open("failed", after => page(failedSteps.filter(item => item.seq > after)));
    expect(cls(h, "result")[0].textContent).toContain("任务已停止");
    h.button("查看原因").click(); await flush();
    const reasons = cls(h, "trace-reasons")[0];
    expect(reasons.querySelectorAll(".trace-step").map((row: any) => row.querySelectorAll(".timeline-head")[0].children[0].textContent)).toEqual(["运行失败：provider_stream_failed", "任务失败：runtime_failed"]);
    expect(reasons.textContent).toContain("完整步骤见「Telemetry」。");
    h.dispose();
  });

  test("pages are followed; a failed or malformed read says so and never guesses", async () => {
    const paged = await open("completed", after => after === 0 ? page(failedSteps.slice(0, 2), true) : page(failedSteps.slice(2).filter(item => item.seq > after)), { result: { text: "ok", completedAt: Date.now() } });
    tab(paged, "Telemetry").click(); await flush();
    expect(traceCalls(paged)).toEqual(["?after=0&limit=500", "?after=2&limit=500"]);
    expect(cls(paged, "telemetry-row")).toHaveLength(5);
    paged.dispose();
    for (const bad of [new Error("down"), { ...page(failedSteps), taskId: other }, page([{ ...failedSteps[0], level: "fatal" }]), page([failedSteps[1], failedSteps[0]])]) {
      const h = await open("failed", () => bad);
      tab(h, "Telemetry").click(); await flush();
      expect(cls(h, "telemetry-row")).toHaveLength(0);
      expect(cls(h, "trace-status")[0].textContent).toBe("轨迹读取失败，请重试。");
      h.dispose();
    }
  });

  test("a running task follows new steps by itself and stops at the final step", async () => {
    let available = 2;
    const h = await open("running", after => page(failedSteps.slice(0, available).filter(item => item.seq > after)));
    tab(h, "Telemetry").click(); await flush();
    expect(cls(h, "telemetry-row")).toHaveLength(2);
    expect(cls(h, "trace-status")[0].textContent).toBe("共 2 步 · 自动刷新中");
    available = 5;
    await new Promise(resolve => setTimeout(resolve, 2_700)); await flush();
    expect(cls(h, "telemetry-row")).toHaveLength(5);
    expect(cls(h, "trace-status")[0].textContent).toBe("共 5 步");
    const calls = traceCalls(h).length;
    await new Promise(resolve => setTimeout(resolve, 2_700)); await flush();
    expect(traceCalls(h)).toHaveLength(calls); // the finished trace is not polled again
    h.dispose();
  }, 15_000);

  test("manual retry after a temporary read failure resumes following a running task", async () => {
    let unavailable = true, available = 2;
    const h = await open("running", after => unavailable ? new Error("temporarily unavailable") : page(failedSteps.slice(0, available).filter(item => item.seq > after)));
    try {
      tab(h, "Telemetry").click(); await flush();
      expect(cls(h, "trace-status")[0].textContent).toBe("轨迹读取失败，请重试。");
      unavailable = false;
      h.button("刷新轨迹").click(); await flush();
      expect(cls(h, "trace-status")[0].textContent).toBe("共 2 步 · 自动刷新中");
      available = 5;
      await new Promise(resolve => setTimeout(resolve, 2_700)); await flush();
      expect(cls(h, "telemetry-row")).toHaveLength(5);
      expect(cls(h, "trace-status")[0].textContent).toBe("共 5 步");
    } finally { h.dispose(); }
  }, 10_000);
});

 test("failure reason is visible without clicking a diagnostics button", async () => {
  const h = await open("failed", () => page(failedSteps));
  expect(cls(h, "trace-reasons")[0].textContent).toContain("upstream 502 bad gateway");
  expect(traceCalls(h)).toEqual(["?after=0&limit=500"]);
  h.dispose();
});

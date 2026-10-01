import { describe, expect, test } from "bun:test";
import { deferred, featureHarness, flush } from "./support/feature-harness.ts";
// Static imports stay on the DOM-free contract module; the panel itself is only ever
// loaded by path through the harness, so browser types never enter the server program.
import {
  clipForDisplay, describeFailure, logStatusKey, logStatusLabels, mergeFragments,
  parseRunLogDownload, parseRunLogPage,
} from "../../src/admin/console/client/features/ops/log-panel-model.ts";

// Synthetic owner-scoped fixtures. The archive itself is server-side; the panel may
// only ever see the public projection, so nothing here carries a path or a digest.
const boardId = "11111111-1111-4111-8111-111111111111";
const taskId = "task-1";
const base = `/ops/boards/${boardId}/tasks/${taskId}/log`;
const flags = { schemaVersion: 1, executionAvailable: false, manualEffectApprovalAvailable: false };
const manifest = (status: string, extra: Record<string, unknown> = {}) => ({
  status, sealedAt: status === "recording" ? null : 5000, inputBytes: 120,
  retainedContentBytes: 100, eventCount: 3, gaps: [], ...extra,
});
const fragment = (index: number, content: string, extra: Record<string, unknown> = {}) => ({
  index, part: 0, stream: "stdout", timestamp: 1_800_000_000_000 + index,
  source: "runtime-remote:attempt-1", callId: "call-1", content, ...extra,
});
const page = (status: string, events: unknown[], nextCursor: string | null, extra: Record<string, unknown> = {}) => ({
  ...flags, status, manifest: status === "not_started" ? null : manifest(status, extra), events, nextCursor,
});
const download = (content = "alpha\nbeta\n") => ({
  ...flags, filename: `ops-run-log-${taskId}.log`, contentType: "text/plain; charset=utf-8",
  content, bytes: content.length, status: "complete", eventCount: 3, fragments: 2,
});
const unexpected = (path: string): never => { throw new Error(`Unexpected ${path}`); };

async function panel(handler: (path: string) => unknown, environment: Record<string, unknown> = {}) {
  const saved: Array<Record<string, unknown>> = [];
  const h = await featureHarness("./features/ops/log-panel.ts", "createOpsLogPanel",
    async (path: string) => handler(path), false,
    [{ save: (file: unknown) => { saved.push(file as Record<string, unknown>); }, ...environment }]);
  const text = () => h.page.node.textContent as string;
  const paths = () => h.calls.map(call => call.path);
  const buttons = () => h.page.node.querySelectorAll("button").filter((node: any) => !node.hidden);
  return {
    ...h, saved, text, paths, buttons,
    async open(task = taskId) { h.page.bind(boardId, task); await flush(); },
  };
}
const onePage = (status: string, events: unknown[] = [fragment(0, "retained")], nextCursor: string | null = null, extra: Record<string, unknown> = {}) =>
  (path: string) => path === `${base}?limit=20` ? page(status, events, nextCursor, extra) : unexpected(path);

describe("Run log projections fail closed", () => {
  test("every archive status maps to a badge key and nothing is reported as complete", () => {
    expect(["", "not_started", "recording", "complete", "incomplete", "future"].map(logStatusKey))
      .toEqual(["pending", "not_started", "recording", "complete", "incomplete", "unknown"]);
    // A missing label would render "undefined" into the badge, so the mapping is total.
    for (const key of ["pending", "not_started", "recording", "complete", "incomplete", "unknown"] as const) {
      expect(typeof logStatusLabels[key]).toBe("string");
      expect(logStatusLabels[key].length).toBeGreaterThan(0);
    }
  });
  test("fragment merge is strictly ordered, bounded and refuses a replayed or jumped index", () => {
    expect(mergeFragments([fragment(0, "a")] as any, [fragment(1, "b")] as any).events.map(e => e.index)).toEqual([0, 1]);
    expect(() => mergeFragments([fragment(1, "a")] as any, [fragment(1, "b")] as any)).toThrow();
    expect(() => mergeFragments([fragment(3, "a")] as any, [fragment(2, "b")] as any)).toThrow();
    const trimmed = mergeFragments([], Array.from({ length: 10 }, (_, i) => fragment(i, "x")) as any, 4);
    expect(trimmed.events.map(e => e.index)).toEqual([6, 7, 8, 9]);
    expect(trimmed.trimmed).toBe(true);
    expect(mergeFragments([], [fragment(0, "x")] as any, 4).trimmed).toBe(false);
  });
  test("display clipping is bounded and never splits a surrogate pair", () => {
    expect(clipForDisplay("abc", 10)).toBe("abc");
    expect(clipForDisplay("abcdef", 3)).toBe("abc");
    expect(clipForDisplay("🚀🚀🚀", 2)).toHaveLength(2); // one whole rocket, not a lone surrogate
    expect(clipForDisplay("🚀🚀🚀", 1)).toBe("");
  });
  test("page and download contracts reject malformed or non-complete payloads", () => {
    expect(parseRunLogPage(page("complete", [fragment(0, "a")], null)).manifest?.eventCount).toBe(3);
    expect(parseRunLogPage(page("not_started", [], null)).manifest).toBeNull();
    expect(parseRunLogPage(page("complete", [fragment(0, "a")], "cursor")).nextCursor).toBe("cursor");
    for (const value of [
      page("complete", [fragment(0, "a")], "not base64!"),
      page("not_started", [fragment(0, "a")], null),
      { ...flags, status: "complete", manifest: null, events: [], nextCursor: null },
      { ...flags, status: "complete", manifest: manifest("complete"), events: [null], nextCursor: null },
      { ...flags, status: 5, manifest: null, events: [], nextCursor: null },
      { ...flags, status: "complete", manifest: { ...manifest("complete"), gaps: null }, events: [], nextCursor: null },
      { schemaVersion: 2, status: "complete", manifest: manifest("complete"), events: [], nextCursor: null },
      null,
    ]) expect(() => parseRunLogPage(value)).toThrow();
    expect(parseRunLogDownload(download("abc")).bytes).toBe(3);
    for (const value of [
      { ...download(), status: "incomplete" }, { ...download(), status: "recording" },
      { ...download(), filename: "../../etc/passwd" }, { ...download(), filename: "" },
      { ...download(), contentType: "text/html" }, { ...download(), bytes: "3" },
      { ...download(), content: 5 }, null,
    ]) expect(() => parseRunLogDownload(value)).toThrow();
  });
  test("failures are described from static codes and statuses, never from server text", () => {
    expect(describeFailure({ name: "AbortError" })).toContain("取消");
    const leaked = describeFailure({ status: 404, code: "request_failed", message: "/private/var/secret run-logs CORRUPT" });
    expect(leaked).not.toContain("/private");
    expect(leaked).not.toContain("run-logs");
    expect(describeFailure({ status: 409, code: "request_failed" })).toContain("不完整");
    expect(describeFailure({ status: 400, code: "invalid_cursor" })).toContain("失效");
    expect(describeFailure({ status: 500 })).toContain("读取失败");
    expect(describeFailure(new Error("日志片段顺序不一致，请重新读取"))).toContain("顺序");
  });
});

describe("Run log panel renders archive facts only", () => {
  test("badge, byte/event counts and gap warnings come from the manifest, not the task state", async () => {
    const gaps = [{ reason: "run_limit", afterSequence: 2, bytes: 4096, unknown: true }];
    const h = await panel(onePage("incomplete", [fragment(0, "retained")], null, { gaps }));
    await h.open();
    expect(h.paths()).toEqual([`${base}?limit=20`]);
    expect(h.page.node.querySelector(".ops-log-badge").dataset.opsLogStatus).toBe("incomplete");
    const text = h.text();
    for (const value of ["运行日志", "不完整", "输入 120 字节", "保留 100 字节", "事件 3", "已加载片段 1",
      "日志缺口", "单次运行配额用尽", "位置 2 之后", "4096 字节未保留", "后续内容未知", "retained",
      "片段 0.0", "runtime-remote:attempt-1", "call-1", "缺口不会自动填补"]) {
      expect(text).toContain(value);
    }
    expect(h.page.node.querySelectorAll(".ops-log-warning").length).toBeGreaterThan(0);
    expect(h.page.node.querySelectorAll(".ops-log-content")[0].className).toContain("ops-log-content");
    // An incomplete archive is readable but never offered as a complete download.
    expect(h.button("下载日志").disabled).toBe(true);
    expect(h.page.node.querySelectorAll("a")).toHaveLength(0);
    expect(h.page.node.querySelectorAll("img")).toHaveLength(0);
    h.dispose();
  });
  test("recording, complete, not started and unknown statuses are distinguishable", async () => {
    const cases: Array<[string, unknown, string, boolean]> = [
      ["recording", page("recording", [fragment(0, "partial")], null), "记录中", true],
      ["complete", page("complete", [fragment(0, "done")], null), "完整", false],
      ["not_started", page("not_started", [], null), "尚未开始", true],
      ["unknown", { ...flags, status: "future", manifest: manifest("future"), events: [], nextCursor: null }, "未知日志状态", true],
    ];
    for (const [name, payload, label, disabled] of cases) {
      const h = await panel(path => path === `${base}?limit=20` ? payload : unexpected(path));
      await h.open();
      expect(h.page.node.querySelector(".ops-log-badge").dataset.opsLogStatus).toBe(name);
      expect(h.text()).toContain(label);
      expect(h.button("下载日志").disabled).toBe(disabled);
      if (name === "recording") expect(h.text()).toContain("仍在记录中");
      if (name === "not_started") expect(h.text()).toContain("任务尚未绑定运行");
      if (name === "unknown") expect(h.text()).toContain("未知日志状态");
      h.dispose();
    }
  });
  test("load more follows the cursor and appends without refetching earlier pages", async () => {
    const pages = new Map<string, unknown>([
      [`${base}?limit=2`, page("complete", [fragment(0, "a"), fragment(1, "b")], "cursor-2")],
      [`${base}?cursor=cursor-2&limit=2`, page("complete", [fragment(2, "c")], null)],
    ]);
    const h = await panel(path => pages.get(path) ?? unexpected(path), { pageSize: 2 });
    await h.open();
    expect(h.paths()).toEqual([`${base}?limit=2`]);
    expect(h.text()).toContain("已加载片段 2");
    expect(h.text()).toContain("仅按游标分页读取");
    h.button("加载更多").click(); await flush();
    expect(h.paths()).toEqual([`${base}?limit=2`, `${base}?cursor=cursor-2&limit=2`]);
    expect(h.page.node.querySelectorAll(".ops-log-event")).toHaveLength(3);
    expect(h.text()).toContain("已加载片段 3");
    expect(h.buttons().map((node: any) => node.textContent)).toEqual(["刷新日志", "下载日志"]);
    expect(h.paths().filter(path => path === `${base}?limit=2`)).toHaveLength(1);
    h.dispose();
  });
  test("download requests the export URL once and hands the verified bytes to the saver", async () => {
    const h = await panel(path => path === `${base}?limit=20` ? page("complete", [fragment(0, "alpha\n")], null)
      : path === `${base}/export` ? download() : unexpected(path));
    await h.open();
    expect(h.button("下载日志").disabled).toBe(false);
    h.button("下载日志").click(); await flush();
    expect(h.paths()).toEqual([`${base}?limit=20`, `${base}/export`]);
    expect(h.saved).toEqual([{ filename: `ops-run-log-${taskId}.log`, contentType: "text/plain; charset=utf-8", content: "alpha\nbeta\n", bytes: 11 }]);
    expect(h.text()).toContain("已导出");
    // A refused export states the reason and never fabricates a file.
    const refused = await panel(path => path === `${base}?limit=20` ? page("complete", [], null)
      : path === `${base}/export` ? (() => { throw { status: 409, code: "request_failed" }; })() : unexpected(path));
    await refused.open();
    refused.button("下载日志").click(); await flush();
    expect(refused.saved).toEqual([]);
    expect(refused.text()).toContain("不完整");
    refused.dispose(); h.dispose();
  });
  test("display caps are explicit and no request ever asks for the whole archive", async () => {
    const pages = new Map<string, unknown>([
      [`${base}?limit=20`, page("complete", Array.from({ length: 6 }, (_, i) => fragment(i, `line-${i}`)), "next")],
      [`${base}?cursor=next&limit=20`, page("complete", [fragment(6, "x".repeat(5000))], null)],
    ]);
    const h = await panel(path => pages.get(path) ?? unexpected(path), { maxEvents: 4, maxChars: 100 });
    await h.open();
    expect(h.text()).toContain("浏览器仅保留最近 4 个片段");
    expect(h.page.node.querySelectorAll(".ops-log-event")).toHaveLength(4);
    h.button("加载更多").click(); await flush();
    expect(h.page.node.querySelectorAll(".ops-log-event")).toHaveLength(4);
    expect(h.text()).toContain("仅显示前 100 字符");
    expect(h.text()).toContain("完整内容请下载导出");
    expect(h.text()).not.toContain("x".repeat(200));
    expect(h.paths()).toEqual([`${base}?limit=20`, `${base}?cursor=next&limit=20`]);
    for (const call of h.calls) expect(call.path).toContain("limit=20");
    h.dispose();
  });
  test("rebinding the same task keeps the pages already read and reset clears them", async () => {
    const h = await panel(onePage("complete"));
    await h.open();
    const count = h.calls.length;
    h.page.bind(boardId, taskId); await flush();
    h.page.bind(boardId, taskId); await flush();
    expect(h.calls).toHaveLength(count);
    expect(h.text()).toContain("已加载片段 1");
    h.page.reset(); await flush();
    expect(h.text()).toContain("尚未读取");
    expect(h.calls).toHaveLength(count);
    h.dispose();
  });
  test("a late response renders nothing after dispose", async () => {
    const wait = deferred<unknown>();
    const h = await panel(path => path === `${base}?limit=20` ? wait.promise : unexpected(path));
    h.page.bind(boardId, taskId); await flush();
    expect(h.text()).toContain("正在读取运行日志");
    h.dispose(); await flush();
    expect(h.page.node.textContent).toBe("");
    wait.resolve(page("complete", [fragment(0, "late")], null)); await flush();
    expect(h.page.node.textContent).toBe("");
    expect(h.page.node.querySelectorAll(".ops-log-event")).toHaveLength(0);
    expect(h.saved).toEqual([]);
  });
  test("a late response for a switched-away task cannot render into the new detail", async () => {
    const first = deferred<unknown>();
    const other = `/ops/boards/${boardId}/tasks/task-2/log`;
    const h = await panel(path => {
      if (path === `${base}?limit=20`) return first.promise;
      if (path === `${other}?limit=20`) return page("complete", [fragment(0, "second-task")], null);
      if (path === `${base}/export`) return download("first-task-export");
      return unexpected(path);
    });
    h.page.bind(boardId, taskId); await flush();
    h.page.bind(boardId, "task-2"); await flush();
    expect(h.text()).toContain("second-task");
    first.resolve(page("complete", [fragment(0, "first-task-late")], null)); await flush();
    expect(h.text()).not.toContain("first-task-late");
    expect(h.text()).toContain("second-task");
    expect(h.paths()).not.toContain(`${base}/export`);
    // The stale task's export button is gone with its detail; nothing can fetch it.
    expect(h.buttons().map((node: any) => node.textContent)).toEqual(["刷新日志", "下载日志"]);
    h.dispose();
  });
  test("a failing read keeps the panel explicit and offers a reload instead of invented content", async () => {
    let fail = true;
    const h = await panel(path => {
      if (path !== `${base}?limit=20`) return unexpected(path);
      if (fail) { fail = false; throw { status: 404, code: "request_failed" }; }
      return page("complete", [fragment(0, "recovered")], null);
    });
    await h.open();
    expect(h.text()).toContain("没有可读取的运行日志");
    expect(h.text()).not.toContain("recovered");
    expect(h.page.node.querySelectorAll(".ops-log-event")).toHaveLength(0);
    h.button("刷新日志").click(); await flush();
    expect(h.paths()).toEqual([`${base}?limit=20`, `${base}?limit=20`]);
    expect(h.text()).toContain("recovered");
    h.dispose();
  });
});

// Integration through the real board page: the panel lives inside the existing task
// detail, survives its 2s re-render without refetching, and exports through the page's
// own guarded read wrapper.
const agentId = "22222222-2222-4222-8222-222222222222";
const availability = { schemaVersion: 1, executionAvailable: false, manualEffectApprovalAvailable: false };
const board = { provider: "board", boardId, displayName: "Lab board", enabled: true, revision: 1 };
const snapshot = { agentRevision: 4, skills: [], knowledgeBases: [], targets: [] };
// The task is still running while its archive is already sealed complete: log
// completeness is independent of task state, and neither implies the other.
const task = {
  taskId, scope: { provider: "board", boardId, agentId, installationId: "installation-1", bindingEpoch: 2, operatorId: "user_test" },
  clientRequestId: "request-1", requestDigest: "b".repeat(64), prompt: "Inspect the machine", explicitTargetIds: [],
  snapshot, retryOfTaskId: null, status: "running", revision: 4, eventCursor: 4, grantId: null, runId: "run-1",
  sessionId: "session-1", runtimeSource: "ops-host", pendingActionId: null, createdAt: 1000, updatedAt: 1000,
  observedAt: 1000, executionAt: 1500, terminalAt: null, cancellationRequestedAt: null, stateEventAt: null,
  result: null, error: null, terminalEvidence: [], terminalOrigin: null, dispatch: null,
  logCapture: { state: "complete", references: [] }, delivery: { state: "not_requested" },
};
const detail = { ...availability, task, events: { items: [], nextCursor: null }, grants: [], grantAudit: [], pendingAction: null };
const detailPath = `/ops/boards/${boardId}/tasks/${taskId}?limit=100`;
class Clock {
  now = 0; id = 0; jobs = new Map<number, { at: number; fn: () => void }>();
  setTimeout = (fn: () => void, delay: number) => { const id = ++this.id; this.jobs.set(id, { at: this.now + delay, fn }); return id; };
  clearTimeout = (id: number) => { this.jobs.delete(id); };
  async tick(ms: number) { this.now += ms; for (const [id, job] of [...this.jobs]) if (job.at <= this.now) { this.jobs.delete(id); job.fn(); } await flush(); }
}

describe("Run log panel inside the board task detail", () => {
  test("renders in the detail, keeps its pages across polls and exports through the page", async () => {
    const clock = new Clock();
    const h = await featureHarness("./features/ops/index.ts", "createOpsPage", async (path: string) => {
      if (path === "/ops/boards") return { ...availability, boards: [board] };
      if (path === "/agents") return [];
      if (path === `/ops/boards/${boardId}`) return { ...availability, board, bindings: [] };
      if (path === `/ops/boards/${boardId}/tasks?limit=50`) return { ...availability, items: [task], nextCursor: null };
      if (path === detailPath) return detail;
      if (path === `${base}?limit=20`) return page("complete", [fragment(0, "archived-output")], null);
      if (path === `${base}/export`) return download("archived-output");
      return unexpected(path);
    }, false, [{ clock }]);
    const text = () => h.page.node.textContent as string;
    await h.page.refresh(); await flush();
    h.input("ops-board", boardId, "change"); await flush();
    expect(h.page.node.querySelector(".ops-log")).toBe(null);
    h.button(task.prompt).click(); await flush();

    const slot = h.page.node.querySelector(".ops-log");
    expect(slot).not.toBe(null);
    // The panel is mounted inside the existing detail section, not beside it.
    expect(slot.closest(".ops-detail")).not.toBe(null);
    expect(text()).toContain("运行日志");
    expect(text()).toContain("archived-output");
    expect(text()).toContain("完整");
    expect(h.page.node.querySelector(".ops-log-badge").dataset.opsLogStatus).toBe("complete");
    const logReads = () => h.calls.filter(call => call.path === `${base}?limit=20`).length;
    const detailReads = () => h.calls.filter(call => call.path === detailPath).length;
    expect(logReads()).toBe(1); expect(detailReads()).toBe(1);

    // The detail re-renders on every poll; the log must not be refetched or lost.
    await clock.tick(2000);
    expect(detailReads()).toBe(2); expect(logReads()).toBe(1);
    expect(text()).toContain("archived-output");
    expect(h.page.node.querySelectorAll(".ops-log-event")).toHaveLength(1);

    h.button("下载日志").click(); await flush();
    expect(h.calls.filter(call => call.path === `${base}/export`)).toHaveLength(1);
    expect(text()).toContain("已导出");
    h.dispose();
    expect(clock.jobs.size).toBe(0);
    expect(h.page.node.textContent).toBe("");
  });

  test("switching tasks rebinds the panel and a late page cannot render into the new detail", async () => {
    const first = deferred<unknown>();
    const otherTaskId = "task-2";
    const otherBase = `/ops/boards/${boardId}/tasks/${otherTaskId}/log`;
    const other = { ...task, taskId: otherTaskId, clientRequestId: "request-2", prompt: "Second task" };
    const h = await featureHarness("./features/ops/index.ts", "createOpsPage", async (path: string) => {
      if (path === "/ops/boards") return { ...availability, boards: [board] };
      if (path === "/agents") return [];
      if (path === `/ops/boards/${boardId}`) return { ...availability, board, bindings: [] };
      if (path === `/ops/boards/${boardId}/tasks?limit=50`) return { ...availability, items: [task, other], nextCursor: null };
      if (path === detailPath) return detail;
      if (path === `/ops/boards/${boardId}/tasks/${otherTaskId}?limit=100`) return { ...detail, task: other };
      if (path === `${base}?limit=20`) return first.promise;
      if (path === `${otherBase}?limit=20`) return page("incomplete", [fragment(0, "second-task-output")], null, { gaps: [{ reason: "interrupted", afterSequence: 1, bytes: 0, unknown: true }] });
      return unexpected(path);
    }, false, []);
    const text = () => h.page.node.textContent as string;
    await h.page.refresh(); await flush();
    h.input("ops-board", boardId, "change"); await flush();
    h.button(task.prompt).click(); await flush();
    expect(text()).toContain("正在读取运行日志");
    h.button(other.prompt).click(); await flush();
    expect(text()).toContain("second-task-output");
    expect(text()).toContain("不完整");
    expect(text()).toContain("写入被中断");
    first.resolve(page("complete", [fragment(0, "first-task-late")], null)); await flush();
    expect(text()).not.toContain("first-task-late");
    expect(text()).toContain("second-task-output");
    h.dispose();
  });
});

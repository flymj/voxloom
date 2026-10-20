import { describe, expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";
import { EVENT_PAGE_LIMIT, eventPage, type LoggedEventView, type StreamEventView } from "../../src/admin/console/client/features/personal-tasks/event-stream.ts";

const logged = (readSeq: number, event: StreamEventView): LoggedEventView => ({ readSeq, at: 1_800_000_000_000 + readSeq, event });
const bad = (value: unknown): StreamEventView => value as StreamEventView;
const tick = (ms = 6) => new Promise(resolve => setTimeout(resolve, ms));
const httpError = (status: number): Error => Object.assign(new Error(`request failed (${status})`), { status });
const source = { taskId: "t", runRound: 1, sourceSeq: 1 };
const withSource = (page: { events: LoggedEventView[]; next: number | null }) => ({ events: page.events.map(item => ({ ...item, source })), next: page.next });

describe("eventPage", () => {
  test("a valid page keeps readSeq, at and the event, and drops source", () => {
    const page = eventPage(withSource({ events: [logged(1, { kind: "stage", code: "run_started" }), logged(2, { kind: "body.commit", outputId: "o1", text: "done" })], next: 2 }));
    expect(page).toEqual({ events: [logged(1, { kind: "stage", code: "run_started" }), logged(2, { kind: "body.commit", outputId: "o1", text: "done" })], next: 2 });
  });
  test("an empty page with a null next is valid", () => {
    expect(eventPage({ events: [], next: null })).toEqual({ events: [], next: null });
  });
  test("malformed pages are errors, never guesses", () => {
    const badPages: unknown[] = [
      {}, { events: {}, next: null }, { events: [{}], next: null },
      { events: [logged(0, { kind: "status", code: "running" })], next: null },
      { events: [logged(2, { kind: "status", code: "running" }), logged(2, { kind: "status", code: "running" })], next: null },
      { events: [logged(3, { kind: "status", code: "running" }), logged(2, { kind: "status", code: "running" })], next: null },
      { events: [{ readSeq: 1, at: 1 }], next: null },
      { events: [logged(1, bad({ kind: "nope" }))], next: null },
      { events: [logged(1, bad({ kind: "body.delta", outputId: "o1" }))], next: null },
      { events: [logged(1, bad({ kind: "terminal", code: "completed", resultOutputId: 7 }))], next: null },
      { events: [logged(1, { kind: "stage", code: "x".repeat(65) })], next: null },
      { events: [], next: "2" }, { events: [], next: 0 },
      { events: [], next: 5 }, { events: [logged(2, { kind: "status", code: "running" })], next: 1 },
      { events: Array.from({ length: EVENT_PAGE_LIMIT + 1 }, (_unused, i) => logged(i + 1, { kind: "status", code: "running" })), next: null },
    ];
    for (const value of badPages) expect(() => eventPage(value)).toThrow();
  });
});

const owner = "c59e39d3-9e1a-4fd4-9fb3-23c9d2399cdd", other = "7a1c1f0e-5e3b-4a39-8f5d-3a3a2c2c9b11";
const id = "69e72947-4cc6-4ba9-a9ee-d9f6513906ae";
const task = (status: string, extra: Record<string, unknown> = {}): any => ({
  request: { requestId: id, userId: owner, source: { provider: "web", connectionScope: "private", conversationId: "c", messageId: "m" }, agent: { ownerAccountId: other, agentId: "a-one", revision: 3 }, policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }, inputDigest: "a".repeat(64), audience: "private", accountPins: [], createdAt: Date.now() - 5 * 60_000, revision: 5, revokedAt: null },
  input: "整理本周周报", status, approvals: [], title: "整理本周周报", attention: null, result: null, question: null, ...extra });
const agentsValue = [{ ownerAccountId: other, agentId: "a-one", revision: 3, name: "周报助手", access: "use", serviceProfile: null }];
const summary = { all: 1, attention: 0, running: 1, done: 0 };

interface Setup { status?: string; statusNow?: () => string; pages?: Record<number, unknown>; pageNow?: (after: number) => unknown; extra?: Record<string, unknown>; revisionNow?: () => number }
const statusOf = (setup: Setup) => setup.statusNow?.() ?? setup.status ?? "running";
const revise = (setup: Setup, value: any) => { const rev = setup.revisionNow?.(); if (rev !== undefined) value.request.revision = rev; return value; };
async function openPage(setup: Setup = {}) {
  const handler = async (path: string, options?: any) => {
    if (options?.method) return undefined;
    if (path === "/api/auth/v1/agents") return agentsValue;
    if (path === "/api/auth/v1/personal-tasks/summary") return summary;
    if (path.startsWith("/api/auth/v1/personal-tasks?")) return [revise(setup, task(statusOf(setup), setup.extra))];
    if (path === "/api/auth/v1/personal-tasks/" + id) return revise(setup, task(statusOf(setup), setup.extra));
    if (path.startsWith("/api/auth/v1/personal-tasks/" + id + "/events")) {
      const after = Number(/after=(\d+)/.exec(path)?.[1] ?? 0);
      if (setup.pageNow) { const page = setup.pageNow(after); if (page instanceof Error) throw page; return page; }
      const page = setup.pages?.[after];
      if (page instanceof Error) throw page;
      return page ?? { events: [], next: null };
    }
    throw new Error("unexpected " + path);
  };
  const h = await featureHarness("./features/personal-tasks/index.ts", "createPersonalTasksPage", handler, false, [id], owner);
  await h.page.refresh(); await flush();
  return h;
}
const panel = (h: any) => h.page.node.querySelectorAll(".stream-panel")[0] ?? null;
const panelText = (h: any) => (panel(h)?.textContent ?? "") as string;
const eventCalls = (h: any) => h.calls.filter((c: any) => c.path.includes("/events")).map((c: any) => c.path);
const taskCalls = (h: any) => h.calls.filter((c: any) => c.path === "/api/auth/v1/personal-tasks/" + id).length;
const pagePath = (after: number) => "/api/auth/v1/personal-tasks/" + id + "/events?after=" + after + "&limit=" + EVENT_PAGE_LIMIT;

describe("detail page live panel", () => {
  test("a live task mounts the panel and pages the event log once", async () => {
    const h = await openPage({ pages: { 0: withSource({ events: [logged(1, { kind: "status", code: "running" }), logged(2, { kind: "stage", code: "reply_started" })], next: 2 }) } });
    expect(eventCalls(h)).toEqual([pagePath(0), pagePath(2)]);
    expect(panelText(h)).toContain("正在生成回复");
    expect(panelText(h)).not.toContain("正在核对已获取的信息");
    expect(panelText(h)).toContain("自动刷新中");
    expect(h.page.node.textContent).not.toContain("正在执行中");
  });
  test("draft, commit, question and terminal fold across pages of one refresh", async () => {
    const h = await openPage({ pages: {
      0: withSource({ events: [logged(1, { kind: "stage", code: "tool_batch" }), logged(2, { kind: "body.start", outputId: "o1" }), logged(3, { kind: "body.delta", outputId: "o1", delta: "草稿" })], next: 3 }),
      3: withSource({ events: [logged(4, { kind: "body.commit", outputId: "o1", text: "最终回答" }), logged(5, { kind: "question", text: "哪个项目?" }), logged(6, { kind: "terminal", code: "completed", resultOutputId: "o1" })], next: null }),
    } });
    expect(panelText(h)).toContain("正在执行步骤"); expect(panelText(h)).toContain("最终回答");
    expect(panelText(h)).not.toContain("正在核对");
    expect(panelText(h)).toContain("哪个项目?"); expect(panelText(h)).toContain("本轮运行已结束");
    expect(panelText(h)).not.toContain("生成中");
  });
  test("failure shows concrete reason while retaining earlier public progress", async () => {
    const h = await openPage({ pages: { 0: withSource({ events: [logged(1, { kind: "body.commit", outputId: "o1", text: "已读取机器清单" }), logged(2, { kind: "terminal", code: "failed", reasonCode: "personal_tools_unavailable" })], next: null }) } });
    expect(panelText(h)).toContain("已读取机器清单");
    expect(panelText(h)).toContain("具体原因：personal_tools_unavailable");
  });
  test("an uncommitted draft stays visible with the follow hint", async () => {
    const h = await openPage({ pages: { 0: withSource({ events: [logged(1, { kind: "status", code: "running" }), logged(2, { kind: "body.start", outputId: "o1" }), logged(3, { kind: "body.delta", outputId: "o1", delta: "半句话" })], next: null }) } });
    expect(panelText(h)).toContain("半句话"); expect(panelText(h)).toContain("生成中");
    expect(panelText(h)).toContain("执行中"); expect(panelText(h)).toContain("自动刷新中");
  });
  test("a reset clears the draft and a later commit renders as committed", async () => {
    const h = await openPage({ pages: { 0: withSource({ events: [logged(1, { kind: "body.start", outputId: "o1" }), logged(2, { kind: "body.delta", outputId: "o1", delta: "旧草稿" }), logged(3, { kind: "body.reset", outputId: "o1", reasonCode: "retry" }), logged(4, { kind: "body.commit", outputId: "o1", text: "重写的回答" })], next: null }) } });
    const committed = panel(h)?.querySelectorAll(".stream-committed") ?? [];
    expect(committed).toHaveLength(1); expect(committed[0]?.textContent).toBe("重写的回答");
    const cleared = panel(h)?.querySelectorAll(".stream-candidate") ?? [];
    expect(cleared).toHaveLength(1); expect((cleared[0] as any).hidden).toBe(true);
    expect(panelText(h)).not.toContain("旧草稿"); expect(panelText(h)).not.toContain("生成中");
  });
  test("an uncommitted draft lives in the polite candidate paragraph", async () => {
    const h = await openPage({ pages: { 0: withSource({ events: [logged(1, { kind: "body.start", outputId: "o1" }), logged(2, { kind: "body.delta", outputId: "o1", delta: "半句话" })], next: null }) } });
    const candidate = panel(h)?.querySelectorAll(".stream-candidate") ?? [];
    expect(candidate).toHaveLength(1); expect(candidate[0]?.textContent).toBe("半句话（生成中）");
    expect(candidate[0]?.getAttribute("aria-live")).toBe("polite");
    expect(panel(h)?.querySelectorAll(".stream-committed")).toHaveLength(0);
  });
  test("a terminal event ends the follow and reloads the task exactly once", async () => {
    const h = await openPage({ pages: { 0: withSource({ events: [logged(1, { kind: "stage", code: "run_started" }), logged(2, { kind: "terminal", code: "completed" })], next: null }) } });
    await tick(20); await flush();
    expect(panelText(h)).toContain("本轮运行已结束");
    expect(taskCalls(h)).toBe(2);
    await tick(20); await flush();
    expect(taskCalls(h)).toBe(2);
  });
  test("a second run of the same task re-arms the terminal refresh", async () => {
    let status = "running", round = 1;
    const h = await openPage({ statusNow: () => status, pageNow: () => round === 1
      ? withSource({ events: [logged(1, { kind: "terminal", code: "completed" })], next: null })
      : withSource({ events: [logged(1, { kind: "status", code: "running" }), logged(2, { kind: "terminal", code: "completed" })], next: null }) });
    await tick(20); await flush();
    expect(taskCalls(h)).toBe(2);
    status = "completed"; await h.page.refresh(); await flush();
    const before = taskCalls(h); expect(before).toBeGreaterThanOrEqual(3);
    round = 2; status = "running"; await h.page.refresh(); await flush(); await tick(20); await flush();
    expect(taskCalls(h)).toBeGreaterThanOrEqual(before + 2);
    expect(panelText(h)).toContain("本轮运行已结束");
  });
  test("a new round under a still-live server re-arms through the revision key", async () => {
    let round = 1, revision = 5;
    const h = await openPage({ revisionNow: () => revision, pageNow: () => round === 1
      ? withSource({ events: [logged(1, { kind: "terminal", code: "completed" })], next: null })
      : withSource({ events: [logged(1, { kind: "status", code: "running" }), logged(2, { kind: "terminal", code: "completed" })], next: null }) });
    await tick(20); await flush();
    expect(taskCalls(h)).toBe(2);
    round = 2; revision = 6; await h.page.refresh(); await flush(); await tick(20); await flush();
    expect(taskCalls(h)).toBeGreaterThanOrEqual(4);
    expect(panelText(h)).toContain("本轮运行已结束");
  });
  test("a finished task mounts no panel and reads no events", async () => {
    const h = await openPage({ status: "completed", extra: { result: { text: "结果", completedAt: Date.now() } } });
    expect(panel(h)).toBeNull(); expect(eventCalls(h)).toEqual([]);
  });
  test("an expired or forbidden event page is said plainly, stops and never reloads", async () => {
    const gone = await openPage({ pages: { 0: httpError(410) } });
    await tick(20); await flush();
    expect(panelText(gone)).toContain("实时事件已过期");
    expect(panelText(gone)).toContain("已停止自动刷新"); expect(panelText(gone)).not.toContain("正在读取");
    expect(eventCalls(gone)).toHaveLength(1);
    expect(taskCalls(gone)).toBe(1);
    const denied = await openPage({ pages: { 0: httpError(403) } });
    await tick(20); await flush();
    expect(panelText(denied)).toContain("无权读取此任务的实时事件");
    expect(eventCalls(denied)).toHaveLength(1);
    expect(taskCalls(denied)).toBe(1);
  });
});

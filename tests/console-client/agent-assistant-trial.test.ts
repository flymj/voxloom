import { describe, test, expect } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";
import { fakeAgent } from "./support/app-harness.ts";

const ID = "agent_fake_one", OWNER = "c59e39d3-9e1a-4fd4-9fb3-23c9d2399cdd";
const tid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const agent = (extra: Record<string, unknown> = {}) => fakeAgent({ agentId: ID, displayName: "客服助手", revision: 3, ...extra });
const dto = (id: string, status: string, extra: Record<string, unknown> = {}, input = "q"): any => ({ request: { requestId: id, userId: OWNER, source: { provider: "web", connectionScope: "private", conversationId: "c", messageId: "m" }, agent: { ownerAccountId: OWNER, agentId: ID, revision: 3 }, policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }, inputDigest: "a".repeat(64), accountPins: [], audience: "private", createdAt: 1700000000000, revision: 1, revokedAt: null }, status, approvals: [], input, question: null, ...extra });
const done = (id: string, text: string) => dto(id, "completed", { result: { text, completedAt: 1700000001000 } });

/** A fake server: POST creates the next task; GET answers from `states`. */
function server(opts: { current?: () => ReturnType<typeof agent>; states?: Map<string, any>; postError?: (n: number) => unknown } = {}) {
  let n = 0; const states = opts.states ?? new Map<string, any>(), created: any[] = [];
  const handler = (path: string, options: any) => {
    if (path === "/agents") return [opts.current ? opts.current() : agent()];
    if (path.includes("/revisions?")) return { revisions: [] };
    if (path === "/api/auth/v1/personal-tasks" && options?.method === "POST") {
      const error = opts.postError?.(n + 1); if (error) throw error;
      const id = tid(++n); created.push({ id, body: options.body });
      if (!states.has(id)) states.set(id, dto(id, "running", {}, options.body.input));
      return dto(id, "queued", {}, options.body.input);
    }
    const match = /^\/api\/auth\/v1\/personal-tasks\/(.+)$/.exec(path);
    if (match) { const value = states.get(match[1]!); if (!value) throw Object.assign(new Error("nf"), { status: 404, code: "not_found" }); return typeof value === "function" ? value() : value; }
    return undefined;
  };
  return { handler, states, created };
}
/** Controllable sleep between polls. */
function sleeper() { const waits: Array<() => void> = []; return { sleep: () => new Promise<void>(go => waits.push(go)), release() { waits.splice(0).forEach(go => go()); }, get pending() { return waits.length; } }; }
const foldHead = (h: any) => h.page.node.querySelectorAll("button").find((b: any) => b.className === "vl-fold-head" && b.textContent.includes("试运行对比"));
async function open(handler: (path: string, options?: any) => unknown, opts: Record<string, unknown> = {}, operator = false, unfold = true) {
  const h = await featureHarness("./features/agent-assistant/index.ts", "createAgentAssistantPage", async (path, options) => handler(path, options) ?? {}, operator, [ID, { tickMs: 0, ...opts }], OWNER);
  await h.page.refresh(); await flush();
  if (unfold) foldHead(h).click();
  return h;
}
const text = (h: any) => h.page.node.textContent as string;
const posts = (h: any) => h.calls.filter((c: any) => c.options?.method === "POST" && c.path === "/api/auth/v1/personal-tasks");
const ask = (h: any, ...questions: string[]) => questions.forEach((q, i) => h.input(`trial-question-${i + 1}`, q));
const panel = (h: any) => h.page.node.querySelectorAll("section").find((n: any) => n.getAttribute("aria-label") === "试运行对比");

describe("试运行对比: fold and named fields", () => {
  test("it is a closed fold; opening it shows 示例问题 / 期望要点 / 补充上下文 as named fields", async () => {
    const h = await open(server().handler, {}, false, false);
    expect(foldHead(h)).toBeDefined(); expect(panel(h).querySelector(".vl-fold-body") ?? panel(h).children.find((n: any) => n.className === "vl-fold-body")).toBeDefined();
    expect(h.document.body.querySelectorAll("button").some((b: any) => b.textContent === "记录改前回答" && !b.ancestors().some((p: any) => p.hidden))).toBe(false);
    foldHead(h).click();
    for (const label of ["示例问题", "示例问题 2（可选）", "示例问题 3（可选）", "期望要点", "补充上下文"]) expect(panel(h).querySelectorAll("label").some((n: any) => n.textContent === label), label).toBe(true);
    expect(h.button("记录改前回答")).toBeDefined(); h.dispose();
  });
  test("补充上下文 prefixes every question that is sent, and 期望要点 is shown with the comparison but never sent", async () => {
    const s = server(); const h = await open(s.handler);
    ask(h, "怎么退货？"); h.input("trial-context", "客户是会员"); h.input("trial-expectation", "提到七天无理由");
    h.button("记录改前回答").click(); await flush();
    expect(posts(h)[0].options.body.input).toBe("客户是会员\n\n怎么退货？");
    expect(JSON.stringify(posts(h)[0].options.body)).not.toContain("七天无理由");
    expect(text(h)).toContain("问题 1：怎么退货？"); expect(text(h)).toContain("期望要点：提到七天无理由");
    h.dispose();
  });
});

describe("试运行对比: availability", () => {
  test.each([
    ["a2a agent", { kind: "a2a", modelId: "a2a:remote", a2aCardUrl: "https://example.com/card.json" }], ["qca agent", { kind: "qca", modelId: "qca:remote", capabilityPacks: ["coding"], qcaAgentId: "agent_remote", qcaEnvironmentId: "env_remote" }], ["disabled agent", { enabled: false }], ["no assistant pack", { capabilityPacks: ["coding"] }],
  ])("%s shows the reason and no trial buttons", async (_name, extra) => {
    const h = await open(server({ current: () => agent(extra as any) }).handler);
    expect(text(h)).toContain("仅本地、已启用并包含 assistant 能力的 Agent 支持试运行");
    expect(panel(h).querySelectorAll("button").filter((b: any) => b.className !== "vl-fold-head" && !b.hidden && !b.ancestors().some((p: any) => p.hidden))).toHaveLength(0);
    h.dispose();
  });
  test("an operator session gets the operator message and no buttons", async () => {
    const h = await open(server().handler, {}, true);
    expect(text(h)).toContain("平台操作者会话不能创建个人任务");
    expect(() => h.button("记录改前回答")).toThrow();
    h.dispose();
  });
  test("an eligible agent shows both buttons; 改后 needs a baseline first", async () => {
    const h = await open(server().handler);
    expect(h.button("记录改前回答").disabled).toBe(false); expect(h.button("运行改后回答").disabled).toBe(true);
    h.button("记录改前回答").click(); await flush();
    expect(text(h)).toContain("请至少填写一条示例问题"); expect(posts(h)).toHaveLength(0);
    h.dispose();
  });
});

describe("试运行对比: baseline, after and comparison", () => {
  test("baseline posts one task per question at the current revision with distinct idempotency keys, then renders answers", async () => {
    const s = server(), sl = sleeper();
    s.states.set(tid(1), dto(tid(1), "running", {}, "问题一")); s.states.set(tid(2), done(tid(2), "二的回答 <b>x</b>"));
    const h = await open(s.handler, { sleep: sl.sleep });
    ask(h, "问题一", "  问题二  ", "");
    h.button("记录改前回答").click(); await flush();
    expect(posts(h)).toHaveLength(2);
    expect(posts(h)[0].options.body).toMatchObject({ agent: { ownerAccountId: OWNER, agentId: ID, revision: 3 }, input: "问题一" });
    expect(posts(h)[1].options.body.input).toBe("问题二");
    expect(posts(h)[0].options.body.idempotencyKey).not.toBe(posts(h)[1].options.body.idempotencyKey);
    expect(text(h)).toContain("改前（revision 3）"); expect(text(h)).toContain("运行中"); expect(text(h)).toContain("二的回答 <b>x</b>"); // plain text, never HTML
    expect(h.button("记录改前回答").disabled).toBe(true);
    s.states.set(tid(1), done(tid(1), "一的回答")); sl.release(); await flush();
    expect(text(h)).toContain("一的回答"); expect(text(h)).not.toContain("运行中");
    expect(h.button("记录改前回答").disabled).toBe(false); expect(h.button("运行改后回答").disabled).toBe(false);
    h.dispose();
  });
  test("after apply, 改后 reruns the same questions against the new revision and both columns render with task links", async () => {
    let revision = 3;
    const s = server({ current: () => agent({ revision }) });
    s.states.set(tid(1), done(tid(1), "旧回答")); s.states.set(tid(2), done(tid(2), "新回答"));
    const h = await open((path, options) => {
      if (path.endsWith("/assistant/message")) return { reply: "好", revision: 3, proposal: { patch: { displayName: "新" }, rationale: "r", items: [{ key: "displayName", field: "displayName", tier: "direct", before: "客服助手", after: "新" }], confirmKeys: [], skipped: [] } };
      if (path.endsWith("/assistant/apply")) { revision = 4; return { agent: agent({ revision: 4 }), items: [] }; }
      return s.handler(path, options);
    });
    ask(h, "怎么退货");
    h.button("记录改前回答").click(); await flush();
    h.input("assistant-input", "改名"); h.button("发送").click(); await flush();
    h.button("应用修改").click(); await flush();
    expect(text(h)).toContain("revision 4");
    h.button("运行改后回答").click(); await flush();
    expect(posts(h)).toHaveLength(2);
    expect(posts(h)[1].options.body).toMatchObject({ agent: { ownerAccountId: OWNER, agentId: ID, revision: 4 }, input: "怎么退货" });
    const t = text(h);
    for (const part of ["改前（revision 3）", "改后（revision 4）", "旧回答", "新回答", "问题 1：怎么退货"]) expect(t).toContain(part);
    const links = panel(h).querySelectorAll("a").filter((a: any) => a.textContent === "查看任务");
    expect(links.map((a: any) => a.getAttribute("href"))).toEqual(["#tasks/" + tid(1), "#tasks/" + tid(2)]);
    links[1].click(); expect(h.navigations).toEqual(["#tasks/" + tid(2)]);
    h.dispose();
  });
  test("the 改后 column is labelled with the revision actually used when someone else changed the Agent", async () => {
    let revision = 3;
    const s = server({ current: () => agent({ revision }) });
    s.states.set(tid(1), done(tid(1), "a")); s.states.set(tid(2), done(tid(2), "b"));
    const h = await open(s.handler);
    ask(h, "q"); h.button("记录改前回答").click(); await flush();
    revision = 9; await h.page.refresh(); await flush();
    h.button("运行改后回答").click(); await flush();
    expect(posts(h)[1].options.body.agent.revision).toBe(9);
    expect(text(h)).toContain("改前（revision 3）"); expect(text(h)).toContain("改后（revision 9）");
    h.dispose();
  });
  test("running applies are not blocked: the trial does not mark the page busy", async () => {
    const s = server(); s.states.set(tid(1), dto(tid(1), "running"));
    const h = await open(s.handler, { sleep: sleeper().sleep });
    ask(h, "q"); h.button("记录改前回答").click(); await flush();
    expect(h.page.isBusy()).toBe(false); expect(h.page.isDirty()).toBe(false); expect(await h.page.beforeLeave()).toBe(true);
    h.dispose();
  });
});

describe("试运行对比: failures, limits and disposal", () => {
  test("failed, cancelled, waiting and create-error cells show their reason", async () => {
    const s = server({ postError: n => n === 4 ? Object.assign(new Error("x"), { status: 429, code: "too_many", message: "并发任务已达上限" }) : null });
    s.states.set(tid(1), dto(tid(1), "failed")); s.states.set(tid(2), dto(tid(2), "cancelled")); s.states.set(tid(3), dto(tid(3), "waiting_for_approval"));
    const h = await open(s.handler);
    ask(h, "a", "b", "c"); h.button("记录改前回答").click(); await flush();
    for (const part of ["执行失败", "任务执行失败，原因见任务详情", "已取消", "正在等待授权、确认或回复"]) expect(text(h)).toContain(part);
    h.dispose();
    const s2 = server({ postError: () => Object.assign(new Error("x"), { status: 429, code: "too_many", message: "并发任务已达上限" }) });
    const h2 = await open(s2.handler);
    ask(h2, "a"); h2.button("记录改前回答").click(); await flush();
    expect(text(h2)).toContain("未能运行"); expect(text(h2)).toContain("未能创建任务：并发任务已达上限");
    expect(h2.button("记录改前回答").disabled).toBe(false);
    h2.dispose();
  });
  test("a completed task whose text is no longer held says so", async () => {
    const s = server(); s.states.set(tid(1), dto(tid(1), "completed"));
    const h = await open(s.handler); ask(h, "a"); h.button("记录改前回答").click(); await flush();
    expect(text(h)).toContain("回答文本未保留在服务器上");
    h.dispose();
  });
  test("polling is bounded by the task's runtime plus margin and then points to 我的任务", async () => {
    let clock = 1_000_000;
    const s = server({ current: () => agent({ limits: { ...agent().limits, maxTaskRuntimeSeconds: 10 } }) });
    const sl = sleeper(); s.states.set(tid(1), dto(tid(1), "running"));
    const h = await open(s.handler, { sleep: sl.sleep, now: () => clock, marginMs: 5000 });
    ask(h, "q"); h.button("记录改前回答").click(); await flush();
    expect(text(h)).toContain("运行中");
    clock += 14_000; sl.release(); await flush(); expect(text(h)).toContain("运行中"); // still within 10s + 5s
    clock += 2_000; sl.release(); await flush();
    expect(text(h)).toContain("仍在运行，可在我的任务中查看"); expect(sl.pending).toBe(0);
    h.dispose();
  });
  test("an unbounded task stays observed beyond five minutes until it completes", async () => {
    let clock = 1_000_000;
    const s = server({ current: () => agent({ limits: { ...agent().limits, maxTaskRuntimeSeconds: null } }) });
    const sl = sleeper(); s.states.set(tid(1), dto(tid(1), "running"));
    const h = await open(s.handler, { sleep: sl.sleep, now: () => clock, marginMs: 5000 });
    try {
      ask(h, "q"); h.button("记录改前回答").click(); await flush();
      clock += 24 * 60 * 60 * 1000; sl.release(); await flush();
      expect(text(h)).toContain("运行中");
      expect(h.button("记录改前回答").disabled).toBe(true);
      expect(sl.pending).toBe(1);

      s.states.set(tid(1), done(tid(1), "长任务的最终回答")); sl.release(); await flush();
      expect(text(h)).toContain("长任务的最终回答");
      expect(text(h)).not.toContain("运行中");
      expect(sl.pending).toBe(0);
    } finally { h.dispose(); }
  });
  test("repeated read failures end the cell instead of polling forever", async () => {
    const s = server(); s.states.set(tid(1), () => { throw Object.assign(new Error("x"), { status: 500, code: "server_error", message: "服务异常" }); });
    const sl = sleeper(); const h = await open(s.handler, { sleep: sl.sleep });
    ask(h, "q"); h.button("记录改前回答").click(); await flush();
    for (let i = 0; i < 3; i++) { sl.release(); await flush(); }
    expect(text(h)).toContain("读取任务状态失败：服务异常");
    h.dispose();
  });
  test("disposing the page stops polling", async () => {
    const s = server(), sl = sleeper(); s.states.set(tid(1), dto(tid(1), "running"));
    const h = await open(s.handler, { sleep: sl.sleep });
    ask(h, "q"); h.button("记录改前回答").click(); await flush();
    const before = h.calls.filter((c: any) => c.path.endsWith(tid(1))).length;
    h.dispose(); sl.release(); await flush();
    expect(h.calls.filter((c: any) => c.path.endsWith(tid(1))).length).toBe(before);
  });
  test("填入最近的对话内容 copies the last chat message into question 1", async () => {
    const h = await open((path) => path.endsWith("/assistant/message") ? { reply: "好", revision: 3 } : server().handler(path, undefined));
    h.input("assistant-input", "把语气改简洁"); h.button("发送").click(); await flush();
    h.button("填入最近的对话内容").click();
    expect(h.byId("trial-question-1").value).toBe("把语气改简洁");
    h.dispose();
  });
});

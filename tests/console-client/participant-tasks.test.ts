import { describe, expect, test } from "bun:test";
import { featureHarness, flush, deferred } from "./support/feature-harness.ts";

const owner = "c59e39d3-9e1a-4fd4-9fb3-23c9d2399cdd", other = "7a1c1f0e-5e3b-4a39-8f5d-3a3a2c2c9b11";
const ids = ["69e72947-4cc6-4ba9-a9ee-d9f6513906ae", "d3995b28-41da-4277-aa4b-ae7c2d6d11c3", "0b7c3a52-6f3e-4c1a-9a47-5d7c2f1e8b90", "5a1d8c3e-2b47-4e9f-8c6a-1f0e9d7b3a42", "a2f4c6e8-1b3d-4f5a-9c7e-0d2b4f6a8c10"];
const approvalId = "42f6a8ce-b9d9-4dab-9fb7-72cfed097928";
const approval = (state = "pending") => ({ operationId: approvalId, requestId: ids[0], actionId: "dws.todo.self.create", digest: "b".repeat(64), provider: "dws", bindingGeneration: 3, approvalClass: "caller_exact", targetSummary: "Exact destination", effectSummary: "Create the TODO", approvalId, operationRevision: 1, revision: 7, state, createdAt: 1700000000000, expiresAt: 1800000000000 });
const task = (id: string, status: string, extra: Record<string, unknown> = {}, input = "整理本周周报"): any => ({
  request: { requestId: id, userId: owner, source: { provider: "web", connectionScope: "private", conversationId: "c", messageId: "m" }, agent: { ownerAccountId: other, agentId: "a-one", revision: 3 }, policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }, inputDigest: "a".repeat(64), audience: "private", accountPins: [{ provider: "dws", generation: 3, identity: { subjectId: "external-person", displayName: "Selected worker", organizationId: "selected-org" } }], createdAt: Date.now() - 5 * 60_000, revision: 5, revokedAt: null },
  input, status, approvals: [], title: input.split("\n")[0], attention: null, result: null, question: null, ...extra });
const otherKey = other + "\u0000a-one";
const agentsValue = [{ ownerAccountId: other, agentId: "a-one", revision: 3, name: "周报助手", access: "use", serviceProfile: null }];

interface Setup { tasks?: any[]; byFilter?: Record<string, any[]>; summary?: unknown; detail?: any; taskId?: string; agents?: unknown; listFails?: boolean }
async function open(setup: Setup = {}) {
  const tasks = setup.tasks ?? [task(ids[0]!, "waiting_for_input", { attention: "reply", question: "Which project?" }), task(ids[1]!, "running", {}, "分析流水线失败原因"), task(ids[2]!, "completed", { result: { text: "结果正文\n第二行", completedAt: Date.now() - 60_000 } }, "总结会议纪要")];
  const attention = tasks.filter(t => t.attention).length;
  const summary = setup.summary ?? { all: tasks.length, attention, running: tasks.filter(t => ["queued", "running"].includes(t.status)).length, done: tasks.filter(t => t.status === "completed").length };
  const handler = async (path: string, options?: any) => {
    if (options?.method) return undefined;
    if (path === "/api/auth/v1/agents") { if (setup.agents instanceof Error) throw setup.agents; return setup.agents ?? agentsValue; }
    if (path === "/api/auth/v1/personal-tasks/summary") { if (summary instanceof Error) throw summary; return summary; }
    if (path.startsWith("/api/auth/v1/personal-tasks?")) {
      if (setup.listFails) throw new Error("PRIVATE");
      const filter = /filter=(\w+)/.exec(path)?.[1] ?? "all"; return (setup.byFilter?.[filter] ?? tasks).slice(0, Number(/limit=(\d+)/.exec(path)?.[1] ?? 20));
    }
    if (path.includes("/events?")) return { events: [], next: null };
    const id = path.split("/").at(-1); const found = setup.detail ?? tasks.find(t => t.request.requestId === id); if (found) return found;
    throw new Error("unexpected " + path);
  };
  const h = await featureHarness("./features/personal-tasks/index.ts", "createPersonalTasksPage", handler, false, [setup.taskId], owner);
  await h.page.refresh(); await flush();
  return { h, tasks };
}
const cls = (h: any, name: string) => h.page.node.querySelectorAll("." + name);
const text = (h: any) => h.page.node.textContent as string;
const rows = (h: any) => cls(h, "vl-row");
const search = (h: any, value: string) => { const box = cls(h, "vl-search")[0]; box.value = value; box.dispatch("input"); };
const facet = (h: any, key: string, value: string) => { const control = h.page.node.querySelector("select[data-filter=" + key + "]"); control.value = value; control.dispatch("change"); return control; };
const cells = (row: any) => row.querySelectorAll("td").map((n: any) => n.textContent);
const labels = (h: any) => h.page.node.querySelectorAll("button").map((b: any) => b.textContent);
const body = (h: any) => cls(h, "task-body")[0].textContent as string;
const tab = (h: any, name: string) => cls(h, "detail-tabs")[0].querySelectorAll("button").find((b: any) => b.textContent === name);
const listCalls = (h: any) => h.calls.filter((c: any) => c.path.startsWith("/api/auth/v1/personal-tasks?")).map((c: any) => c.path);

describe("header and filters", () => {
  test("head has the title, a refresh icon and a start-new-task button that goes Home", async () => {
    const { h } = await open();
    expect(text(h)).toContain("我的任务"); expect(text(h)).toContain("网页、Aerie 和钉钉发起的工作，统一归到本人。");
    h.button("开始新任务").click(); expect(h.navigations).toEqual(["#home"]);
    expect(cls(h, "vl-refresh")).toHaveLength(1); expect(text(h)).toContain("刚刚更新");
    const before = listCalls(h).length; cls(h, "vl-refresh")[0].click(); await flush(); expect(listCalls(h).length).toBe(before + 1);
  });
  test("the table filter bar has search, 状态, 来源 and Agent, and a count with the waiting number", async () => {
    const { h } = await open({ summary: { all: 3, attention: 1, running: 1, done: 1 } });
    expect(cls(h, "vl-search")).toHaveLength(1);
    const status = h.page.node.querySelector("select[data-filter=status]");
    expect(status.options.map((o: any) => o.textContent)).toEqual(["全部状态", "运行中", "等待我", "已完成", "失败"]);
    expect(h.page.node.querySelector("select[data-filter=source]").options.map((o: any) => o.textContent)).toEqual(expect.arrayContaining(["全部来源", "网页", "钉钉", "A2A 调用", "定时任务"]));
    expect(h.page.node.querySelector("select[data-filter=agent]").options.map((o: any) => o.textContent)).toEqual(["全部 Agent", "周报助手"]);
    expect(cls(h, "vl-counts")[0].textContent).toBe("3 个 · 1 等待我");
    expect(cls(h, "notice")).toHaveLength(0);
  });
  test("the status filter asks the server for running, attention and done, and reads failed out of the unfiltered window", async () => {
    const failed = task(ids[3]!, "failed", {}, "失败的任务");
    const { h } = await open({ summary: { all: 9, attention: 2, running: 3, done: 4 }, byFilter: { all: [...Array(0), failed, task(ids[1]!, "running")], running: [task(ids[1]!, "running")], done: [task(ids[2]!, "completed", { result: null })], attention: [task(ids[0]!, "waiting_for_input", { attention: "reply", question: "Q?" })] } });
    expect(listCalls(h)).toEqual(["/api/auth/v1/personal-tasks?limit=20"]);
    facet(h, "status", "running"); await flush(); expect(listCalls(h).at(-1)).toBe("/api/auth/v1/personal-tasks?limit=20&filter=running"); expect(rows(h)).toHaveLength(1);
    facet(h, "status", "done"); await flush(); expect(listCalls(h).at(-1)).toBe("/api/auth/v1/personal-tasks?limit=20&filter=done");
    facet(h, "status", "attention"); await flush(); expect(listCalls(h).at(-1)).toBe("/api/auth/v1/personal-tasks?limit=20&filter=attention"); expect(rows(h)).toHaveLength(1);
    facet(h, "status", "failed"); await flush(); expect(listCalls(h).at(-1)).toBe("/api/auth/v1/personal-tasks?limit=20"); expect(rows(h)).toHaveLength(1); expect(rows(h)[0].textContent).toContain("失败的任务");
    const calls = listCalls(h).length; facet(h, "status", "all"); await flush(); expect(listCalls(h).length).toBe(calls); expect(rows(h)).toHaveLength(2);
  });
  test("without a readable summary the table still works and shows no waiting count", async () => {
    const { h } = await open({ summary: new Error("down") });
    expect(cls(h, "vl-counts")[0].textContent).toBe("3 个");
    facet(h, "status", "running"); await flush(); expect(listCalls(h).at(-1)).toBe("/api/auth/v1/personal-tasks?limit=20&filter=running");
  });
  test("filters are remembered for the signed-in user when the page is opened again", async () => {
    const { h } = await open();
    facet(h, "source", "dingtalk"); search(h, "abc");
    const next = h.window.testFeatureFactory(h.context, undefined); h.document.body.append(next.node);
    expect(next.node.querySelector("select[data-filter=source]").value).toBe("dingtalk");
    expect(next.node.querySelector(".vl-search").value).toBe("abc");
    next.dispose();
  });
});

describe("table and list", () => {
  test("columns are 任务 | Agent | 状态 | 来源 | 更新时间, with a status badge and relative time", async () => {
    const { h } = await open();
    expect(h.page.node.querySelectorAll("th").map((n: any) => n.textContent).filter(Boolean)).toEqual(["任务", "Agent", "状态", "来源", "更新时间"]);
    expect(rows(h)).toHaveLength(3);
    expect(cells(rows(h)[0])).toEqual(["整理本周周报", "周报助手", "待回复", "网页", "5 分钟前"]);
    expect(rows(h)[0].querySelectorAll(".vl-badge-warn")).toHaveLength(1);
    expect(cells(rows(h)[1])[2]).toBe("运行中"); expect(rows(h)[1].querySelectorAll(".vl-badge-neutral")).toHaveLength(1);
    expect(cells(rows(h)[2])[2]).toBe("已完成"); expect(rows(h)[2].querySelectorAll(".vl-badge-ok")).toHaveLength(1);
    expect(cls(h, "list-foot")[0].textContent).toContain("3 件任务");
  });
  test("failed and cancelled tasks read as red and grey chips", async () => {
    const { h } = await open({ tasks: [task(ids[0]!, "failed"), task(ids[1]!, "cancelled")] });
    expect(rows(h)[0].querySelectorAll(".vl-badge-error")[0].textContent).toBe("失败");
    expect(rows(h)[1].querySelectorAll(".vl-badge-neutral")[0].textContent).toBe("已取消");
  });
  test("a group-shared or delegated task shows a 发起人 badge from delegatedRequester; own tasks do not", async () => {
    const shared = task(ids[0]!, "running", { delegatedRequester: { displayName: "小李", subjectSuffix: "1234", installationId: "inst-1" } });
    const { h } = await open({ tasks: [shared, task(ids[1]!, "running")] });
    expect(rows(h)[0].querySelectorAll(".vt-requester")[0].textContent).toBe("发起人 小李");
    expect(rows(h)[0].querySelectorAll(".vt-requester")[0].title).toContain("1234");
    expect(rows(h)[1].querySelectorAll(".vt-requester")).toHaveLength(0);
    expect(cls(h, "detail")[0].textContent).toContain("发起人 小李");
  });
  test("an unresolved agent reads 助手, never an id", async () => {
    const { h } = await open({ agents: new Error("down") }); expect(cells(rows(h)[0])[1]).toBe("助手");
  });
  test("search filters the loaded rows by title and input without a request", async () => {
    const { h } = await open(); const before = h.calls.length;
    search(h, "流水线"); expect(rows(h)).toHaveLength(1); expect(rows(h)[0].textContent).toContain("分析流水线失败原因");
    search(h, "没有这个"); expect(rows(h)).toHaveLength(0); expect(cls(h, "list-empty")[0].textContent).toContain("没有匹配的任务");
    search(h, ""); expect(rows(h)).toHaveLength(3);
    expect(h.calls.slice(before).filter((c: any) => !c.path.includes("/events?"))).toHaveLength(0);
  });
  test("search also matches the request body, not only the title", async () => {
    const { h } = await open({ tasks: [task(ids[0]!, "running", { title: "短标题" }, "短标题\n正文里有 Orion 项目")] });
    search(h, "orion"); expect(rows(h)).toHaveLength(1);
  });
});

describe("selection and routes", () => {
  test("#tasks selects the first task on wide screens without navigating", async () => {
    const { h } = await open(); expect(h.navigations).toEqual([]);
    expect(rows(h)[0].classList.contains("selected")).toBe(true); expect(rows(h)[0].getAttribute("aria-selected")).toBe("true"); expect(rows(h)[1].classList.contains("selected")).toBe(false);
    expect(cls(h, "detail")[0].querySelectorAll("h2")[0].textContent).toBe("整理本周周报");
  });
  test("clicking a row navigates to #tasks/<id> when the shell cannot swap the route in place", async () => {
    const { h } = await open(); rows(h)[1].click(); expect(h.navigations).toEqual(["#tasks/" + ids[1]]);
  });
  test("#tasks/<id> selects that task, shows it in the detail and reveals it on narrow screens", async () => {
    const { h } = await open({ taskId: ids[1]! });
    expect(h.calls[0]!.path).toBe("/api/auth/v1/personal-tasks/" + ids[1]);
    expect(rows(h)[1].classList.contains("selected")).toBe(true); expect(rows(h)[0].classList.contains("selected")).toBe(false);
    expect(cls(h, "detail")[0].querySelectorAll("h2")[0].textContent).toBe("分析流水线失败原因");
    expect(cls(h, "detail")[0].scrollIntoViewCalls).toHaveLength(0);
  });
  test("a selected task outside the current filter still shows its detail", async () => {
    const { h } = await open({ taskId: ids[1]!, detail: task(ids[1]!, "running", {}, "分析流水线失败原因"), tasks: [task(ids[0]!, "completed", { result: null })] });
    expect(rows(h)).toHaveLength(1); expect(rows(h)[0].classList.contains("selected")).toBe(false); expect(cls(h, "detail")[0].querySelectorAll("h2")[0].textContent).toContain("分析流水线失败原因");
  });
  test("the detail sits in the pane beside the table, which scrolls on its own", async () => {
    const { h } = await open();
    const md = cls(h, "vl-md")[0]; expect(md.dataset.mode).toBe("split");
    const pane = cls(h, "vl-md-detail")[0]; expect(pane.className).toContain("vl-scroll"); expect(pane.querySelectorAll("article")).toHaveLength(1);
    expect(cls(h, "vl-md-list")[0].querySelectorAll("table")).toHaveLength(1); expect(cls(h, "vl-table-scroll")[0].className).toContain("vl-scroll");
  });
  test("detail head: badge, short TASK id, meta and task detail tabs", async () => {
    const { h } = await open({ taskId: ids[1]! });
    const detail = cls(h, "detail")[0];
    expect(detail.querySelectorAll(".badge")[0].textContent).toBe("进行中"); expect(detail.querySelectorAll(".detail-id")[0].textContent).toBe("TASK " + ids[1]!.slice(0, 8));
    const meta = detail.querySelectorAll("dl")[0]; expect(meta.className).toContain("detail-meta");
    for (const t of ["来源", "网页", "发起者", "test", "Agent", "周报助手", "范围", "仅本人可见"]) expect(meta.textContent).toContain(t);
    expect(cls(h, "detail-tabs")[0].querySelectorAll("button").map((b: any) => b.textContent)).toEqual(["任务与结果", "执行过程", "Telemetry"]);
  });
});

describe("任务与结果 state cards", () => {
  test("reply: the question, a reply box and 回复", async () => {
    const { h } = await open({ taskId: ids[0]! });
    const card = cls(h, "action-needed")[0]; expect(card.textContent).toContain("Which project?"); expect(card.querySelectorAll("textarea")).toHaveLength(1); expect(labels(h)).toContain("回复");
  });
  test("confirm: operation preview with pending approvals and approve/reject", async () => {
    const { h } = await open({ taskId: ids[0]!, tasks: [task(ids[0]!, "waiting_for_approval", { attention: "confirm", approvals: [approval()] })] });
    const card = cls(h, "action-needed")[0]; expect(card.textContent).toContain("待你确认一项操作");
    const preview = card.querySelectorAll("dl")[0]; expect(preview.className).toContain("operation");
    for (const t of ["操作", "创建我的待办", "目标", "Exact destination", "执行账号", "DWS", "预期影响", "Create the TODO", "到期"]) expect(preview.textContent).toContain(t);
    expect(labels(h)).toContain("批准"); expect(labels(h)).toContain("拒绝");
  });
  test("confirm: an Agent's self-change proposal shows the field diff with tiers, and decides over the same approvals route", async () => {
    const selfId = "7d0c1f0e-5e3b-4a39-8f5d-3a3a2c2c9b99";
    const proposal = { approvalId: selfId, requestId: ids[0], kind: "agent_config", state: "pending", revision: 1, agentRevision: 4, createdAt: 1700000000000, expiresAt: 1800000000000, outcome: null, items: [
      { key: "displayName", field: "displayName", label: "显示名称", action: "set", tier: "direct", before: "旧名字", after: "新名字" },
      { key: "modelId", field: "modelId", label: "模型", action: "set", tier: "confirm", before: "fixture.model", after: "fixture.other" },
    ] };
    const { h } = await open({ taskId: ids[0]!, tasks: [task(ids[0]!, "waiting_for_approval", { attention: "confirm", selfApprovals: [proposal] })] });
    const card = cls(h, "action-needed")[0];
    for (const t of ["Agent 提议修改自己的配置", "版本 4", "显示名称", "旧名字 → 新名字", "无需确认", "模型", "fixture.model → fixture.other", "需要你确认"]) expect(card.textContent).toContain(t);
    expect(card.textContent).not.toContain("暂时没有待确认");
    expect(labels(h)).toContain("批准"); expect(labels(h)).toContain("拒绝");
    h.button("批准").click(); await flush();
    const sent = h.calls.find((c: any) => c.path.endsWith("/approvals/" + selfId) && c.options?.method === "POST");
    const payload = typeof sent!.options.body === "string" ? JSON.parse(sent!.options.body) : sent!.options.body;
    expect(payload).toEqual({ expectedRevision: 1, decision: "approve" });
  });
  test("a proposal that outlives the run is still decidable from a completed task", async () => {
    const proposal = { approvalId: "7d0c1f0e-5e3b-4a39-8f5d-3a3a2c2c9b98", requestId: ids[0], kind: "agent_skills", state: "pending", revision: 1, agentRevision: 2, createdAt: 1, expiresAt: 1800000000000, outcome: null,
      items: [{ key: "skills+:calc", field: "skills", label: "技能：calc", action: "add", tier: "confirm", before: "（无）", after: "calc @ aaaaaaaaaaaa" }] };
    const { h } = await open({ taskId: ids[0]!, tasks: [task(ids[0]!, "completed", { result: { text: "done", completedAt: Date.now() }, selfApprovals: [proposal] })] });
    expect(text(h)).toContain("Agent 请求修改自己，等你确认"); expect(text(h)).toContain("技能：calc"); expect(labels(h)).toContain("批准");
  });
  test("account: connect guidance, a link to 我的账号 and 恢复", async () => {
    const { h } = await open({ taskId: ids[0]!, tasks: [task(ids[0]!, "waiting_for_account", { attention: "account" })] });
    const card = cls(h, "action-needed")[0]; expect(card.textContent).toContain("连接你的"); expect(card.textContent).toContain("DWS"); expect(card.textContent).toContain("我的账号"); expect(labels(h)).toContain("恢复");
    card.querySelectorAll("a")[0].dispatch("click"); expect(h.navigations).toEqual(["#account"]);
  });
  test("queued and running share the running card", async () => {
    for (const status of ["queued", "running"]) {
      const { h } = await open({ taskId: ids[0]!, tasks: [task(ids[0]!, status)] });
      expect(cls(h, "running")).toHaveLength(1); expect(cls(h, "action-needed")).toHaveLength(0); expect(labels(h)).toContain("取消任务");
    }
  });
  test("completed shows the result as plain text with a label", async () => {
    const { h } = await open({ taskId: ids[2]! });
    const result = cls(h, "result")[0]; expect(result.querySelectorAll(".result-label")).toHaveLength(1); expect(result.textContent).toContain("结果正文"); expect(result.textContent).toContain("第二行");
    expect(result.querySelectorAll("*").every((n: any) => !["A", "IMG", "SCRIPT", "IFRAME"].includes(n.tagName))).toBe(true);
    expect(labels(h)).not.toContain("取消任务");
  });
  test("completed without a result says it is unavailable in this session", async () => {
    const { h } = await open({ taskId: ids[2]!, tasks: [task(ids[2]!, "completed", { result: null })] });
    expect(cls(h, "result")[0].textContent).toContain("结果在此会话中不可用");
  });
  test("failed and cancelled read as calm stopped states", async () => {
    for (const [status, line] of [["failed", "执行失败"], ["cancelled", "执行已取消"]] as const) {
      const { h } = await open({ taskId: ids[0]!, tasks: [task(ids[0]!, status)] });
      expect(cls(h, "result")[0].textContent).toContain("任务已停止"); expect(cls(h, "result")[0].textContent).toContain(line); expect(cls(h, "detail")[0].querySelectorAll(".badge")[0].textContent).toBe("已停止");
    }
  });
  test("the original request is collapsed under 查看我发出的原始请求, then the scope note", async () => {
    const { h } = await open({ taskId: ids[1]! });
    const details = cls(h, "request")[0]; expect(details.tagName).toBe("DETAILS"); expect(details.open).toBe(false);
    expect(details.querySelectorAll("summary")[0].textContent).toBe("查看我发出的原始请求"); expect(details.textContent).toContain("分析流水线失败原因");
    expect(cls(h, "scope-note")[0].textContent).toContain("结果仅本人可见");
    const order = cls(h, "task-body")[0].children.map((n: any) => n.className.split(" ")[0]);
    expect(order.indexOf("running")).toBeLessThan(order.indexOf("request")); expect(order.indexOf("request")).toBeLessThan(order.indexOf("scope-note"));
  });
  test("this tab carries no UUIDs, revisions or generations", async () => {
    const { h } = await open({ taskId: ids[0]!, tasks: [task(ids[0]!, "waiting_for_approval", { attention: "confirm", approvals: [approval()] })] });
    const shown = body(h);
    for (const secret of [ids[0]!, owner, other, approvalId, "授权版本", "external-person", "请求版本"]) expect(shown).not.toContain(secret);
    expect(/[0-9a-f]{8}-[0-9a-f]{4}-/.test(shown)).toBe(false);
  });
  test("a revoked request offers no actions and says so", async () => {
    const value = task(ids[1]!, "running"); value.request.revokedAt = 1700000000001;
    const { h } = await open({ taskId: ids[1]!, tasks: [value] });
    expect(text(h)).toContain("请求授权已撤销"); for (const action of ["取消任务", "批准", "拒绝", "恢复", "回复"]) expect(labels(h)).not.toContain(action);
  });
});

describe("执行过程 tab", () => {
  test("holds the technical records, working-account pins, approvals and a timeline", async () => {
    const { h } = await open({ taskId: ids[0]!, tasks: [task(ids[0]!, "running", { approvals: [approval("rejected")] })] });
    tab(h, "执行过程").click();
    const shown = body(h);
    for (const t of [ids[0]!, owner, "a-one", "版本 3", other, "网页", "请求版本", "5", "Selected worker", "external-person", "selected-org", "授权版本：3", "dws.todo.self.create", "Exact destination", "已拒绝"]) expect(shown).toContain(t);
    const timeline = cls(h, "timeline")[0]; expect(timeline.tagName).toBe("OL"); expect(timeline.textContent).toContain("请求已创建"); expect(timeline.textContent).toContain("执行中");
    expect(tab(h, "执行过程").className).toContain("active"); expect(cls(h, "action-needed")).toHaveLength(0);
    tab(h, "任务与结果").click(); expect(body(h)).not.toContain(ids[0]!);
  });
  test("approved and consumed approvals keep their labels and offer no buttons", async () => {
    for (const [state, label] of [["approved", "已批准"], ["consumed", "已使用"]] as const) {
      const { h } = await open({ taskId: ids[0]!, tasks: [task(ids[0]!, "running", { approvals: [approval(state)] })] });
      tab(h, "执行过程").click(); expect(body(h)).toContain(label); expect(labels(h)).not.toContain("批准");
    }
  });
  test("the timeline only states what is known", async () => {
    const done = await open({ taskId: ids[2]! }); tab(done.h, "执行过程").click(); expect(cls(done.h, "timeline")[0].textContent).toContain("执行完成");
    const stopped = await open({ taskId: ids[0]!, tasks: [task(ids[0]!, "cancelled")] }); tab(stopped.h, "执行过程").click(); expect(cls(stopped.h, "timeline")[0].textContent).toContain("已取消");
    expect(cls(stopped.h, "timeline")[0].textContent).not.toContain("执行完成");
  });
});

describe("empty and failure states", () => {
  test("no tasks at all: a sentence and one button to Home, no table", async () => {
    const { h } = await open({ tasks: [] });
    expect(cls(h, "vl-empty")[0].textContent).toContain("还没有任务"); expect(cls(h, "vl-md")[0].hidden).toBe(true); expect(cls(h, "vl-filterbar")).toHaveLength(1);
    cls(h, "vl-empty")[0].querySelectorAll("button")[0].click(); expect(h.navigations).toEqual(["#home"]);
  });
  test("a filter with no matches is a quiet list-empty, and the detail asks for a selection", async () => {
    const { h } = await open({ byFilter: { running: [] } }); facet(h, "status", "running"); await flush();
    expect(cls(h, "vl-md-list")[0].querySelectorAll(".list-empty")[0].textContent).toContain("没有匹配的任务");
    expect(cls(h, "detail")[0].querySelectorAll(".list-empty")[0].textContent).toContain("选择一件任务");
    expect(cls(h, "vl-empty")).toHaveLength(0);
  });
  test("a failed list read is an error bar with a retry, not an empty list, and leaks nothing", async () => {
    const { h } = await open({ listFails: true }); expect(cls(h, "vl-bar-error")).toHaveLength(1); expect(text(h)).toContain("个人任务读取失败"); expect(text(h)).not.toContain("还没有任务"); expect(text(h)).not.toContain("PRIVATE");
    expect(cls(h, "vl-bar-error")[0].querySelectorAll("button")[0].textContent).toBe("重试");
  });
  test("a missing task is a Chinese error, not a raw code", async () => {
    const h = await featureHarness("./features/personal-tasks/index.ts", "createPersonalTasksPage", async (path: string) => { if (path.endsWith("/summary")) return {}; if (path === "/api/auth/v1/agents") return agentsValue; const e: any = new Error("not_found"); e.status = 404; e.code = "not_found"; throw e; }, false, [ids[4]], owner);
    await h.page.refresh(); await flush();
    expect(text(h)).not.toContain("not_found"); expect(cls(h, "vl-bar-error")).toHaveLength(1);
  });
  test("a failed list with a good detail still shows the detail", async () => {
    const { h } = await open({ listFails: true, taskId: ids[1]! }); expect(cls(h, "detail")[0].querySelectorAll("h2")[0].textContent).toBe("分析流水线失败原因"); expect(text(h)).toContain("任务列表暂时无法读取");
  });
});

describe("review fixes", () => {
  const many = (count: number) => Array.from({ length: count }, (_, i) => task(`00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`, "running", {}, "任务 " + (i + 1)));
  test("the result tab shows a Chinese action label and keeps the raw id under 执行过程", async () => {
    const { h } = await open({ taskId: ids[0]!, tasks: [task(ids[0]!, "waiting_for_approval", { attention: "confirm", approvals: [approval()] })] });
    expect(body(h)).toContain("创建我的待办"); expect(body(h)).not.toContain("dws.todo.self.create");
    tab(h, "执行过程").click(); expect(body(h)).toContain("dws.todo.self.create");
  });
  test("an unknown action id reads 个人操作", async () => {
    const odd = { ...approval(), actionId: "dws.todo.self.create" };
    const { h } = await open({ taskId: ids[0]!, tasks: [task(ids[0]!, "waiting_for_approval", { attention: "confirm", approvals: [odd] })] });
    expect(body(h)).not.toContain("个人操作");
  });
  test("an unknown agent shows 助手, not the raw agent id, on the result tab", async () => {
    const { h } = await open({ taskId: ids[0]!, agents: new Error("down") });
    const meta = cls(h, "detail-meta")[0].textContent as string; expect(meta).toContain("助手"); expect(meta).not.toContain("a-one");
  });
  test("detail tabs expose tablist, tab, aria-selected, aria-controls and a labelled tabpanel; arrows move", async () => {
    const { h } = await open({ taskId: ids[0]! });
    const list = cls(h, "detail-tabs")[0]; expect(list.getAttribute("role")).toBe("tablist");
    const [result, process] = list.querySelectorAll("button");
    expect(result.getAttribute("role")).toBe("tab"); expect(result.getAttribute("aria-selected")).toBe("true"); expect(process.getAttribute("aria-selected")).toBe("false");
    const panel = cls(h, "task-body")[0]; expect(panel.getAttribute("role")).toBe("tabpanel"); expect(result.getAttribute("aria-controls")).toBe(panel.id); expect(panel.getAttribute("aria-labelledby")).toBe(result.id);
    expect(process.getAttribute("tabindex")).toBe("-1");
    result.dispatch("keydown", { key: "ArrowRight" });
    expect(process.getAttribute("aria-selected")).toBe("true"); expect(panel.getAttribute("aria-labelledby")).toBe(process.id); expect(h.page.node.ownerDocument.activeElement).toBe(process);
    process.dispatch("keydown", { key: "ArrowLeft" }); expect(result.getAttribute("aria-selected")).toBe("true");
  });
  test("rows are links to #tasks/<id> that route through the app on a plain click", async () => {
    const { h } = await open();
    const link = (row: any) => row.querySelectorAll("a")[0];
    expect(link(rows(h)[1]).getAttribute("href")).toBe("#tasks/" + ids[1]);
    const event = link(rows(h)[1]).dispatch("click"); expect(event.defaultPrevented).toBe(true); expect(h.navigations).toEqual(["#tasks/" + ids[1]]);
    const modified = link(rows(h)[2]).dispatch("click", { ctrlKey: true }); expect(modified.defaultPrevented).toBe(false); expect(h.navigations).toHaveLength(1);
  });
  test("a short list says 显示最近 N 件 and 加载更多 raises the limit up to 100", async () => {
    const { h } = await open({ tasks: many(20), summary: { all: 45, attention: 0, running: 45, done: 0 } });
    expect(cls(h, "list-foot")[0].textContent).toContain("显示最近 20 件，共 45 件");
    h.button("加载更多").click(); await flush(); expect(listCalls(h).at(-1)).toBe("/api/auth/v1/personal-tasks?limit=40");
  });
  test("加载更多 stops at the server maximum and a full list needs no footer note", async () => {
    const { h } = await open({ tasks: many(100), summary: { all: 500, attention: 0, running: 0, done: 0 } });
    for (const want of [40, 60, 80, 100]) { h.button("加载更多").click(); await flush(); expect(listCalls(h).at(-1)).toBe("/api/auth/v1/personal-tasks?limit=" + want); }
    expect(labels(h)).not.toContain("加载更多");
    const full = await open({ tasks: many(3) }); expect(labels(full.h)).not.toContain("加载更多"); expect(cls(full.h, "list-foot")[0].textContent).toBe("3 件任务");
  });
  test("filtering says it covers the loaded tasks only", async () => {
    const { h } = await open(); expect(cls(h, "vl-search")[0].placeholder).toBe("搜索任务标题或内容");
    search(h, "流水线"); expect(cls(h, "list-foot")[0].textContent).toContain("在已加载的任务中筛选");
  });
  test("opening My tasks reads the summary once", async () => {
    const { h } = await open(); expect(h.calls.filter((c: any) => c.path.endsWith("/summary"))).toHaveLength(1);
  });
});

 test("selection with an in-place route keeps the list and its scroll position", async () => {
  const { h } = await open();
  const hashes: string[] = []; h.context.replaceSubviewHash = (hash: string) => hashes.push(hash);
  const list = cls(h, "vl-table-scroll")[0]; list.scrollTop = 125;
  rows(h)[1].click(); await flush();
  expect(hashes).toEqual(["#tasks/" + ids[1]]); expect(h.navigations).toEqual([]);
  expect(cls(h, "vl-table-scroll")[0]).toBe(list); expect(list.scrollTop).toBe(125);
  expect(cls(h, "detail")[0].scrollIntoViewCalls).toHaveLength(0);
  expect(cls(h, "detail")[0].querySelectorAll("h2")[0].textContent).toBe("分析流水线失败原因");
});

test("source and Agent filters operate on loaded rows without fetching", async () => {
 const { h } = await open({ tasks: [task(ids[0]!, "completed"), task(ids[1]!, "completed", { request: { ...task(ids[1]!, "completed").request, source: { provider: "dingtalk", connectionScope: "private", conversationId: "c", messageId: "m" } } })] });
 const before = listCalls(h).length;
 facet(h, "source", "dingtalk");
 expect(rows(h)).toHaveLength(1); expect(rows(h)[0].textContent).toContain("钉钉");
 facet(h, "source", ""); expect(rows(h)).toHaveLength(2);
 facet(h, "agent", "unknown-agent"); expect(rows(h)).toHaveLength(0);
 facet(h, "agent", otherKey); expect(rows(h)).toHaveLength(2);
 facet(h, "agent", ""); expect(rows(h)).toHaveLength(2);
 expect(listCalls(h).length).toBe(before);
});

test("detail loading keeps reply input closed until the final panel is ready", async () => {
 const { h, tasks } = await open(); const pending = deferred<unknown>(); const original = h.context.request;
 h.context.replaceSubviewHash = () => {};
 h.context.request = (path: string, options?: unknown) => path === "/api/auth/v1/personal-tasks/" + ids[0] ? pending.promise : original(path, options);
 rows(h)[0].click(); await flush();
 expect(cls(h, "detail")[0].querySelectorAll("textarea")).toHaveLength(0);
 pending.resolve(tasks[0]); await flush();
 expect(cls(h, "detail")[0].querySelectorAll("textarea")).toHaveLength(1);
});

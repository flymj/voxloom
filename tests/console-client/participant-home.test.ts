import { describe, expect, test } from "bun:test";
import { featureHarness, flush, deferred } from "./support/feature-harness.ts";
import { taskBadge, taskStates } from "../../src/admin/console/client/features/personal-tasks/badge.ts";

/** Plain objects: the feature bundle has its own ApiError class, so it must not rely on instanceof. */
class ApiError extends Error { constructor(readonly status: number, readonly code: string, message: string) { super(message); } }
const owner = "c59e39d3-9e1a-4fd4-9fb3-23c9d2399cdd", otherOwner = "7a1c1f0e-5e3b-4a39-8f5d-3a3a2c2c9b11";
const taskA = "69e72947-4cc6-4ba9-a9ee-d9f6513906ae", taskB = "d3995b28-41da-4277-aa4b-ae7c2d6d11c3";
const profile = (extra: Record<string, unknown> = {}) => ({ portrait: "engineering", specialty: "工程协作", tagline: "代码与流水线", intro: "帮你查需求、看流水线。", example: "帮我看看这条流水线为什么失败", ...extra });
const agent = (id: string, extra: Record<string, unknown> = {}) => ({ ownerAccountId: otherOwner, agentId: id, revision: 3, name: "助手 " + id, access: "use", serviceProfile: profile(), ...extra });
const agents = [agent("a-one"), agent("a-two", { revision: 8, serviceProfile: profile({ portrait: "research", specialty: "资料研究", example: "整理这周的行业动态" }) }), agent("a-bare", { serviceProfile: null })];
const task = (id: string, status: string, extra: Record<string, unknown> = {}, agentId = "a-one"): any => ({
  request: { requestId: id, userId: owner, source: { provider: "web", connectionScope: "private", conversationId: "c", messageId: "m" }, agent: { ownerAccountId: otherOwner, agentId, revision: 3 }, policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }, inputDigest: "a".repeat(64), audience: "private", accountPins: [], createdAt: Date.now() - 5 * 60_000, revision: 2, revokedAt: null },
  input: "整理本周周报", status, approvals: [], title: "整理本周周报", attention: null, result: null, ...extra });
interface Setup { agents?: unknown; tasks?: unknown; waiting?: unknown; create?: (body: any) => unknown; decide?: (path: string, body: any) => unknown }
const recentPath = "/api/auth/v1/personal-tasks?limit=30", waitingPath = "/api/auth/v1/personal-tasks?limit=20&filter=attention";
async function open(setup: Setup = {}, storage: Record<string, string> = {}) {
  const posts: any[] = [], decisions: Array<{ path: string; body: any }> = [];
  let agentList: unknown = setup.agents ?? agents;
  let tasksValue: unknown = setup.tasks ?? [], waitingValue: unknown = setup.waiting ?? [];
  const handler = async (path: string, options?: any) => {
    if (options?.method === "POST" && path.includes("/approvals/")) { decisions.push({ path, body: options.body }); const result = (setup.decide ?? (() => ({})))(path, options.body); if (result instanceof Error) throw result; return result; }
    if (options?.method === "POST") { posts.push(options.body); const result = (setup.create ?? (() => task(taskA, "queued")))(options.body); if (result instanceof Error) throw result; return result; }
    if (path === "/api/auth/v1/agents") { if (agentList instanceof Error) throw agentList; return agentList; }
    if (path === recentPath) { if (tasksValue instanceof Error) throw tasksValue; return tasksValue; }
    if (path === waitingPath) { if (waitingValue instanceof Error) throw waitingValue; return waitingValue; }
    throw new Error("unexpected " + path);
  };
  const h = await featureHarness("./features/home/index.ts", "createHomePage", handler, false, [], owner);
  const store = new Map(Object.entries(storage));
  h.window.localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } };
  await h.page.refresh(); await flush();
  return { h, posts, decisions, store, setAgents: (value: unknown) => { agentList = value; }, setTasks: (value: unknown, waiting?: unknown) => { tasksValue = value; if (waiting !== undefined) waitingValue = waiting; } };
}
const picker = (h: any) => h.byId("home-agent");
const optionNames = (h: any) => picker(h).options.map((n: any) => n.textContent);
const chosen = (h: any) => picker(h).value;
const pick = (h: any, key: string) => { picker(h).value = key; picker(h).dispatch("change"); };
const keyOf = (id: string) => otherOwner + "\u0000" + id;
const submit = (h: any) => h.button("开始");
const type = (h: any, value: string) => h.input("home-input", value);
const cls = (h: any, name: string) => h.page.node.querySelectorAll("." + name);

describe("composer row", () => {
  test("one compact row: agent select, input and 开始, no radio list", async () => {
    const { h } = await open();
    expect(h.page.node.querySelectorAll("input").filter((n: any) => n.type === "radio")).toEqual([]);
    expect(cls(h, "pick-service").length).toBe(0);
    const row = cls(h, "vh-composer")[0];
    expect(row.children.map((n: any) => n.tagName)).toEqual(["SELECT", "TEXTAREA", "BUTTON"]);
    expect(h.byId("home-input").getAttribute("placeholder")).toBe("这次要做什么……");
    expect(submit(h).textContent).toBe("开始");
    expect(optionNames(h)).toEqual(["助手 a-one · 工程协作", "助手 a-two · 资料研究", "助手 a-bare"]);
  });
  test("defaults to the first agent, and the last choice is remembered per user and restored; storage failure is harmless", async () => {
    const first = await open();
    expect(chosen(first.h)).toBe(keyOf("a-one"));
    pick(first.h, keyOf("a-two"));
    const entries = [...first.store.entries()];
    expect(entries.length).toBe(1); expect(entries[0]![0]).toContain(owner);
    const again = await open({}, Object.fromEntries(entries));
    expect(chosen(again.h)).toBe(keyOf("a-two"));
    const stale = await open({}, { [entries[0]![0]]: "gone\u0000nothing" });
    expect(chosen(stale.h)).toBe(keyOf("a-one"));
    const broken = await open();
    broken.h.window.localStorage = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } };
    pick(broken.h, keyOf("a-bare"));
    expect(chosen(broken.h)).toBe(keyOf("a-bare"));
  });
  test("no agents shows the first-use state with a quiet link to configuration and hides the row", async () => {
    const { h } = await open({ agents: [] });
    expect(cls(h, "first-use").length).toBe(1);
    expect(h.page.node.textContent).toContain("暂时没有可用的助手");
    expect(cls(h, "vh-composer")[0].hidden).toBe(true);
    expect(cls(h, "vh-composer")[0].querySelectorAll("button")[0].disabled).toBe(true);
    const link = cls(h, "first-use")[0].querySelectorAll("button")[0];
    expect(link.textContent).toBe("管理 Agents");
    link.click(); expect(h.navigations).toEqual(["#agents"]);
  });
  test("a failed agent read reports it instead of claiming there are none", async () => {
    const { h } = await open({ agents: new ApiError(500, "x", "boom") });
    expect(h.page.node.textContent).not.toContain("暂时没有可用的助手");
    expect(h.page.node.textContent).toContain("助手列表暂时无法读取");
    const garbage = await open({ agents: [{ nope: 1 }] });
    expect(garbage.h.page.node.textContent).toContain("助手列表暂时无法读取");
  });
  test("the selected agent's example is offered under the row; using it selects nothing new and never overwrites a draft", async () => {
    const { h, posts } = await open();
    const example = cls(h, "pick-prompt")[0];
    expect(example.textContent).toBe("你可以问：帮我看看这条流水线为什么失败");
    pick(h, keyOf("a-two"));
    expect(cls(h, "pick-prompt")[0].textContent).toBe("你可以问：整理这周的行业动态");
    cls(h, "pick-prompt")[0].click();
    expect(h.byId("home-input").value).toBe("整理这周的行业动态");
    type(h, "先看这个"); cls(h, "pick-prompt")[0].click();
    expect(h.byId("home-input").value).toBe("先看这个\n整理这周的行业动态");
    expect(submit(h).disabled).toBe(false); expect(posts).toEqual([]);
    pick(h, keyOf("a-bare")); expect(cls(h, "pick-prompt")[0].hidden).toBe(true);
  });
  test("submit sends the exact body with the selected revision and navigates to the task", async () => {
    const { h, posts } = await open();
    pick(h, keyOf("a-two"));
    type(h, "  整理本周周报  "); submit(h).click(); await flush();
    expect(posts.length).toBe(1);
    expect(Object.keys(posts[0]).sort()).toEqual(["agent", "idempotencyKey", "input"]);
    expect(posts[0].agent).toEqual({ ownerAccountId: otherOwner, agentId: "a-two", revision: 8 });
    expect(posts[0].input).toBe("  整理本周周报  ");
    expect(typeof posts[0].idempotencyKey).toBe("string"); expect(posts[0].idempotencyKey.length).toBeGreaterThan(8);
    expect(h.navigations).toEqual(["#tasks/" + taskA]);
  });
  test("Enter submits and releases the navigation guard before opening the task conversation", async () => {
    const { h, posts } = await open();
    let busyOnNavigate: boolean | undefined;
    const navigate = h.navigations.push.bind(h.navigations);
    h.navigations.push = (...paths: string[]) => { busyOnNavigate = h.page.isBusy(); return navigate(...paths); };
    type(h, "看看流水线");
    h.byId("home-input").dispatch("keydown", { key: "Enter" }); await flush();
    expect(posts).toHaveLength(1);
    expect(h.navigations).toEqual(["#tasks/" + taskA]);
    expect(busyOnNavigate).toBe(false);
  });
  test("Shift+Enter and IME confirmation never submit", async () => {
    const { h, posts } = await open(); type(h, "中文草稿");
    for (const event of [{ key: "Enter", shiftKey: true }, { key: "Enter", isComposing: true }, { key: "Enter", keyCode: 229 }]) {
      h.byId("home-input").dispatch("keydown", event); await flush();
    }
    expect(posts).toHaveLength(0);
    expect(h.byId("home-input").value).toBe("中文草稿");
  });
  test("Ctrl+Enter in the input submits", async () => {
    const { h, posts } = await open();
    type(h, "快速提交");
    h.byId("home-input").dispatch("keydown", { key: "Enter", ctrlKey: true }); await flush();
    expect(posts.length).toBe(1);
  });
  test("a double submit is one request; an identical retry reuses the key, a changed draft gets a new one", async () => {
    const posts: any[] = [];
    let fail = true;
    const { h } = await open({ create: body => { posts.push(body); return fail ? new ApiError(500, "x", "boom") : task(taskA, "queued"); } });
    type(h, "第一件事"); submit(h).click(); submit(h).click(); await flush();
    expect(posts.length).toBe(1);
    expect(h.page.node.textContent).toContain("任务未能提交");
    submit(h).click(); await flush();
    expect(posts.length).toBe(2); expect(posts[1].idempotencyKey).toBe(posts[0].idempotencyKey);
    type(h, "第一件事，补充一点"); submit(h).click(); await flush();
    expect(posts.length).toBe(3); expect(posts[2].idempotencyKey).not.toBe(posts[0].idempotencyKey);
    fail = false;
  });
  test("the button is disabled while in flight, while empty and past 65536 characters", async () => {
    const gate = deferred<unknown>();
    const posts: any[] = [];
    const pending = await featureHarness("./features/home/index.ts", "createHomePage", async (path: string, options?: any) => {
      if (options?.method === "POST") { posts.push(options.body); return gate.promise; }
      return path === "/api/auth/v1/agents" ? agents : [];
    }, false, [], owner);
    await pending.page.refresh(); await flush();
    expect(pending.button("开始").disabled).toBe(true);
    pending.input("home-input", "   "); expect(pending.button("开始").disabled).toBe(true);
    pending.input("home-input", "x".repeat(65537)); expect(pending.button("开始").disabled).toBe(true);
    expect(pending.page.node.textContent).toContain("65536");
    pending.input("home-input", "x".repeat(65536)); expect(pending.button("开始").disabled).toBe(false);
    pending.button("开始").click(); await flush();
    expect(pending.button("开始").disabled).toBe(true);
    expect(pending.byId("home-input").disabled).toBe(true);
    expect(pending.byId("home-agent").disabled).toBe(true);
    gate.resolve(task(taskB, "queued")); await flush();
    expect(pending.navigations).toEqual(["#tasks/" + taskB]);
  });
  test("409 reloads the agents and asks for a re-submit with the new revision", async () => {
    let calls = 0;
    const ctl = await open({ create: () => { calls++; return calls === 1 ? new ApiError(409, "conflict", "stale") : task(taskA, "queued"); } });
    type(ctl.h, "做点事"); submit(ctl.h).click(); ctl.setAgents([agent("a-one", { revision: 4 })]);
    await flush();
    expect(ctl.h.page.node.textContent).toContain("助手已更新，请重新提交。");
    expect(ctl.h.calls.filter((c: any) => c.path === "/api/auth/v1/agents").length).toBe(2);
    expect(ctl.h.byId("home-input").value).toBe("做点事");
    expect(ctl.h.navigations).toEqual([]);
    submit(ctl.h).click(); await flush();
    expect(ctl.posts[1].agent.revision).toBe(4); expect(ctl.posts[1].idempotencyKey).not.toBe(ctl.posts[0].idempotencyKey);
    expect(ctl.h.navigations).toEqual(["#tasks/" + taskA]);
  });
  test("503 and other failures show safe text without leaking server detail", async () => {
    const down = await open({ create: () => new ApiError(503, "unavailable", "secret-detail") });
    type(down.h, "x"); submit(down.h).click(); await flush();
    expect(down.h.page.node.textContent).toContain("个人任务暂不可用。"); expect(down.h.page.node.textContent).not.toContain("secret-detail");
    expect(submit(down.h).disabled).toBe(false);
    const other = await open({ create: () => new ApiError(500, "weird", "secret-detail") });
    type(other.h, "x"); submit(other.h).click(); await flush();
    expect(other.h.page.node.textContent).toContain("任务未能提交"); expect(other.h.page.node.textContent).not.toContain("secret-detail");
    const net = await open({ create: () => new Error("network secret") });
    type(net.h, "x"); submit(net.h).click(); await flush();
    expect(net.h.page.node.textContent).not.toContain("network secret"); expect(net.h.page.node.textContent).toContain("任务未能提交");
  });
});

const approval = (extra: Record<string, unknown> = {}) => ({ approvalId: "11111111-2222-4333-8444-555555555555", requestId: taskA, operationId: "0f0f0f0f-2222-4333-8444-555555555555", actionId: "dws.doc.search", provider: "dws", targetSummary: "周报文档", effectSummary: "搜索你的钉钉文档", digest: "b".repeat(64), bindingGeneration: 1, approvalClass: "admission", operationRevision: 1, createdAt: Date.now(), revision: 2, state: "pending", expiresAt: Date.now() + 3600_000, ...extra });
const need = (h: any) => cls(h, "vh-need-row");

describe("需要你处理", () => {
  test("lists approvals, questions, account and failures, each with 去处理 to the task, newest first", async () => {
    const t = Date.now();
    const waiting = [
      task(taskA, "waiting_for_approval", { attention: "confirm", title: "审批任务", approvals: [approval()], request: { ...task(taskA, "x").request, createdAt: t - 1000 } }),
      task("aaaaaaaa-2222-4333-8444-555555555555", "waiting_for_input", { attention: "reply", title: "追问任务", question: "要哪一周的？\n补充说明", request: { ...task(taskA, "x").request, requestId: "aaaaaaaa-2222-4333-8444-555555555555", createdAt: t - 2000 } }),
      task("bbbbbbbb-2222-4333-8444-555555555555", "waiting_for_account", { attention: "account", title: "授权任务", request: { ...task(taskA, "x").request, requestId: "bbbbbbbb-2222-4333-8444-555555555555", createdAt: t - 3000 } }),
    ];
    const failedRecent = task(taskB, "failed", { title: "失败任务", request: { ...task(taskA, "x").request, requestId: taskB, createdAt: t - 4000 } });
    const old = task("cccccccc-2222-4333-8444-555555555555", "failed", { title: "很久前失败", request: { ...task(taskA, "x").request, requestId: "cccccccc-2222-4333-8444-555555555555", createdAt: t - 30 * 86_400_000 } });
    const { h } = await open({ waiting, tasks: [...waiting, failedRecent, old] });
    expect(h.calls.map((c: any) => c.path)).toEqual(expect.arrayContaining([recentPath, waitingPath]));
    expect(h.page.node.textContent).toContain("需要你处理（4）");
    const rows = need(h);
    expect(rows.map((r: any) => r.querySelectorAll("strong")[0].textContent)).toEqual(["审批任务", "追问任务", "授权任务", "失败任务"]);
    expect(rows[0].textContent).toContain("审批"); expect(rows[0].textContent).toContain("搜索你的钉钉文档");
    expect(rows[1].textContent).toContain("追问"); expect(rows[1].textContent).toContain("要哪一周的？"); expect(rows[1].textContent).not.toContain("补充说明");
    expect(rows[2].textContent).toContain("需要先连接工作账号");
    expect(rows[3].textContent).toContain("执行失败");
    expect(rows[3].querySelectorAll(".vl-badge-error").length).toBe(1);
    expect(rows[1].querySelectorAll(".vl-badge-warn").length).toBe(1);
    expect(h.page.node.textContent).not.toContain("很久前失败".concat("，可以"));
    const goto = (row: any) => row.querySelectorAll("button").find((b: any) => b.textContent === "去处理");
    goto(rows[1]).click(); expect(h.navigations).toEqual(["#tasks/aaaaaaaa-2222-4333-8444-555555555555"]);
    // Only a single plain approval offers inline decisions.
    expect(rows[0].querySelectorAll("button").map((b: any) => b.textContent)).toEqual(["批准", "拒绝", "去处理"]);
    expect(rows[1].querySelectorAll("button").map((b: any) => b.textContent)).toEqual(["去处理"]);
  });
  test("a waiting task seen by both reads is listed once; a failed attention read still shows what the recent window proves", async () => {
    const waiting = task(taskA, "waiting_for_input", { attention: "reply", question: "问题？" });
    const both = await open({ waiting: [waiting], tasks: [waiting] });
    expect(need(both.h).length).toBe(1);
    const only = await open({ waiting: new ApiError(500, "x", "boom"), tasks: [waiting] });
    expect(need(only.h).length).toBe(1);
    const none = await open({ waiting: new ApiError(500, "x", "boom"), tasks: new ApiError(500, "x", "boom") });
    expect(none.h.page.node.textContent).toContain("需要你处理的事项暂时无法读取");
    expect(none.h.page.node.textContent).toContain("最近任务暂时无法读取");
    expect(cls(none.h, "vh-composer").length).toBe(1);
  });
  test("nothing waiting reads as a quiet sentence with a zero count", async () => {
    const { h } = await open({ tasks: [task(taskA, "running")] });
    expect(h.page.node.textContent).toContain("需要你处理（0）");
    expect(h.page.node.textContent).toContain("现在没有需要你处理的事");
    expect(need(h).length).toBe(0);
  });
  test("inline 批准 and 拒绝 post the approval's own revision and reload; a 409 says the state changed", async () => {
    const waiting = task(taskA, "waiting_for_approval", { attention: "confirm", approvals: [approval()] });
    const ctl = await open({ waiting: [waiting], tasks: [waiting] });
    const yes = need(ctl.h)[0].querySelectorAll("button").find((b: any) => b.textContent === "批准");
    yes.click(); await flush();
    expect(ctl.decisions).toEqual([{ path: "/api/auth/v1/personal-tasks/" + taskA + "/approvals/11111111-2222-4333-8444-555555555555", body: { expectedRevision: 2, decision: "approve" } }]);
    expect(ctl.h.page.node.textContent).toContain("已提交，已刷新。");
    expect(ctl.h.calls.filter((c: any) => c.path === recentPath).length).toBe(2);
    const stale = await open({ waiting: [waiting], tasks: [waiting], decide: () => new ApiError(409, "revision_conflict", "PRIVATE") });
    need(stale.h)[0].querySelectorAll("button").find((b: any) => b.textContent === "拒绝").click(); await flush();
    expect(stale.decisions[0]!.body).toEqual({ expectedRevision: 2, decision: "reject" });
    expect(stale.h.page.node.textContent).toContain("状态已变化，已刷新。"); expect(stale.h.page.node.textContent).not.toContain("PRIVATE");
    const broken = await open({ waiting: [waiting], tasks: [waiting], decide: () => new Error("secret network") });
    need(broken.h)[0].querySelectorAll("button").find((b: any) => b.textContent === "批准").click(); await flush();
    expect(broken.h.page.node.textContent).not.toContain("secret network"); expect(broken.h.page.node.textContent).toContain("操作未完成");
  });
  test("a task never shows a 发起人 chip any more (R6-3: a group member's task is the member's own)", async () => {
    const waiting = task(taskA, "waiting_for_input", { attention: "reply", question: "?", delegatedRequester: { displayName: "小李", subjectSuffix: "1234", installationId: "inst" } });
    const { h } = await open({ waiting: [waiting], tasks: [waiting] });
    expect(need(h)[0].textContent).not.toContain("发起人");
  });
});

describe("最近任务", () => {
  test("renders up to ten rows, newest first as served, with title, agent name, status badge and time; rows and 查看全部 navigate", async () => {
    const many = Array.from({ length: 14 }, (_, i) => task("00000000-0000-4000-8000-" + String(i).padStart(12, "0"), "completed", { title: "任务 " + i }));
    const { h } = await open({ tasks: many });
    const rows = cls(h, "recent-row");
    expect(rows.length).toBe(10);
    expect(rows.map((r: any) => r.querySelectorAll(".recent-title")[0].textContent)).toEqual(many.slice(0, 10).map(t => t.title));
    const list = cls(h, "recent-list")[0]; expect(list.className).toContain("vh-recent-list");
    const two = await open({ tasks: [task(taskA, "waiting_for_input", { attention: "reply" }), task(taskB, "completed", {}, "a-two")] });
    const r = cls(two.h, "recent-row");
    expect(r[0].textContent).toContain("整理本周周报"); expect(r[0].textContent).toContain("助手 a-one"); expect(r[0].textContent).toContain("待回复"); expect(r[0].textContent).toContain("5 分钟前");
    expect(r[0].querySelectorAll(".vl-badge-warn").length).toBe(1);
    expect(r[1].textContent).toContain("助手 a-two"); expect(r[1].querySelectorAll(".vl-badge-ok")[0].textContent).toBe("已完成");
    expect(r[1].tagName.toLowerCase()).toBe("a"); expect(r[1].getAttribute("href")).toBe("#tasks/" + taskB);
    r[1].click(); expect(two.h.navigations).toEqual(["#tasks/" + taskB]);
    const all = cls(two.h, "recent-all")[0]; expect(all.textContent).toBe("查看全部");
    all.dispatch("click"); expect(two.h.navigations.at(-1)).toBe("#tasks");
  });
  test("unknown agents omit the name; no tasks is a sentence and one button that focuses the input; unreadable tasks do not break the page", async () => {
    const unknown = await open({ tasks: [task(taskA, "running", {}, "ghost")] });
    expect(cls(unknown.h, "recent-row")[0].textContent).not.toContain("ghost"); expect(cls(unknown.h, "recent-row")[0].textContent).toContain("运行中");
    const none = await open({ tasks: [] });
    expect(cls(none.h, "recent-row").length).toBe(0); expect(none.h.page.node.textContent).toContain("还没有任务");
    none.h.button("开始第一个任务").click(); expect(none.h.document.activeElement).toBe(none.h.byId("home-input"));
    const failed = await open({ tasks: new ApiError(503, "unavailable", "x") });
    expect(picker(failed.h).options.length).toBe(3); expect(failed.h.page.node.textContent).toContain("最近任务暂时无法读取");
  });
  test("a rehearsal task carries the badge", async () => {
    const { h } = await open({ tasks: [task(taskA, "running", { rehearsal: true })] });
    expect(cls(h, "recent-row")[0].textContent).toContain("演练");
  });
});

describe("badge mapping", () => {
  test("covers all 10 statuses", () => {
    const expected: Record<string, [string, string]> = {
      waiting_for_account: ["待授权", "wait"], waiting_for_approval: ["待确认", "wait"], waiting_for_input: ["待回复", "wait"],
      queued: ["进行中", ""], running: ["进行中", ""], completed: ["运行已结束", ""], failed: ["已停止", ""], cancelled: ["已停止", ""],
      unknown: ["状态未知", ""], unavailable: ["暂不可用", ""],
    };
    expect([...taskStates].sort() as string[]).toEqual(Object.keys(expected).sort());
    for (const state of taskStates) expect(taskBadge({ state, attention: null })).toEqual({ label: expected[state]![0], tone: expected[state]![1] as any });
  });
  test("attention decides the waiting label", () => {
    expect(taskBadge({ state: "waiting_for_input", attention: "reply" })).toEqual({ label: "待回复", tone: "wait" });
    expect(taskBadge({ state: "waiting_for_approval", attention: "confirm" })).toEqual({ label: "待确认", tone: "wait" });
    expect(taskBadge({ state: "waiting_for_account", attention: "account" })).toEqual({ label: "待授权", tone: "wait" });
    expect(taskBadge({ state: "running", attention: "reply" })).toEqual({ label: "待回复", tone: "wait" });
  });
});

describe("participant boundaries", () => {
  test("Home has no admin or configuration controls", async () => {
    const { h } = await open({ tasks: [task(taskA, "running")] });
    const labels = h.page.node.querySelectorAll("button").map((b: any) => b.textContent).join("|");
    for (const forbidden of ["创建 Agent", "我创建的", "编辑", "启用", "停用", "删除", "模型"]) expect(labels).not.toContain(forbidden);
    expect(h.page.node.textContent).not.toContain("我创建的");
    expect(h.page.node.textContent).not.toContain("revision");
  });
  test("an operator session reads nothing", async () => {
    const op = await featureHarness("./features/home/index.ts", "createHomePage", async () => { throw new Error("must not read"); }, true, [], owner);
    await op.page.refresh(); await flush();
    expect(op.calls).toEqual([]);
  });
});

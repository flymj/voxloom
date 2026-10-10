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
interface Setup { agents?: unknown; tasks?: unknown; create?: (body: any) => unknown }
async function open(setup: Setup = {}, storage: Record<string, string> = {}) {
  const posts: any[] = [];
  let agentList: unknown = setup.agents ?? agents;
  const handler = async (path: string, options?: any) => {
    if (options?.method === "POST") { posts.push(options.body); const result = (setup.create ?? (() => task(taskA, "queued")))(options.body); if (result instanceof Error) throw result; return result; }
    if (path === "/api/auth/v1/agents") { if (agentList instanceof Error) throw agentList; return agentList; }
    if (path === "/api/auth/v1/personal-tasks?limit=5") { const value = setup.tasks ?? []; if (value instanceof Error) throw value; return value; }
    throw new Error("unexpected " + path);
  };
  const h = await featureHarness("./features/home/index.ts", "createHomePage", handler, false, [], owner);
  const store = new Map(Object.entries(storage));
  h.window.localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } };
  await h.page.refresh(); await flush();
  return { h, posts, store, setAgents: (value: unknown) => { agentList = value; } };
}
const radios = (h: any) => h.page.node.querySelectorAll("input").filter((n: any) => n.type === "radio");
const checkedNames = (h: any) => radios(h).filter((n: any) => n.checked).map((n: any) => n.parentNode.querySelectorAll("strong")[0].textContent);
const submit = (h: any) => h.button("开始任务");
const type = (h: any, value: string) => h.input("home-input", value);
const cls = (h: any, name: string) => h.page.node.querySelectorAll("." + name);

describe("capability summary", () => {
  test("the card summary is intro, else tagline, else specialty, like members and teams read it", async () => {
    const { h } = await open({ agents: [
      agent("i", { serviceProfile: profile({ intro: "介绍文字", tagline: "标语" }) }),
      agent("t", { serviceProfile: profile({ intro: "", tagline: "只有标语" }) }),
      agent("s", { serviceProfile: profile({ intro: "", tagline: "", specialty: "只有方向" }) }),
    ] });
    const intros = cls(h, "pick-intro").map((n: any) => n.textContent);
    // The specialty already labels the card, so a specialty-only summary is not repeated under it.
    expect(intros).toEqual(["介绍文字", "只有标语"]);
    h.dispose();
  });
});

describe("assistant picker", () => {
  test("renders the agents as radio cards with portrait, specialty, intro and example", async () => {
    const { h } = await open();
    expect(radios(h).length).toBe(3);
    expect(cls(h, "pick-service").length).toBe(3);
    const first = cls(h, "pick-service")[0];
    expect(first.querySelectorAll(".agent-portrait").length).toBe(1);
    for (const text of ["助手 a-one", "工程协作", "帮你查需求、看流水线。"]) expect(first.textContent).toContain(text);
    // The example sits beside the radio label, so it does not join the radio's accessible name.
    expect(first.textContent).not.toContain("你可以问"); expect(cls(h, "pick-prompt")[0].textContent).toBe("你可以问：帮我看看这条流水线为什么失败"); expect(cls(h, "pick-prompt")[0].closest("label")).toBeNull();
    expect(first.querySelectorAll("input")[0].name).toBe(radios(h)[1].name);
    expect(cls(h, "agent-portrait").length).toBe(2);
    expect(h.page.node.getAttribute("data-feature") ?? "home").toBe("home");
  });
  test("an agent without a profile shows its name only", async () => {
    const { h } = await open();
    const bare = cls(h, "pick-service")[2];
    expect(bare.textContent).toBe("助手 a-bare");
    expect(bare.querySelectorAll(".agent-portrait").length).toBe(0);
    const blank = await open({ agents: [agent("blank", { serviceProfile: { portrait: "", specialty: "", tagline: "", intro: "", example: "" } })] });
    expect(cls(blank.h, "pick-service")[0].textContent).toBe("助手 blank");
  });
  test("selection is single, defaults to the first agent and follows keyboard (change) events", async () => {
    const { h } = await open();
    expect(checkedNames(h)).toEqual(["助手 a-one"]);
    const second = radios(h)[1]; second.checked = true; second.dispatch("change");
    expect(checkedNames(h)).toEqual(["助手 a-two"]);
    expect(radios(h).every((r: any) => r.getAttribute("name") === radios(h)[0].getAttribute("name"))).toBe(true);
    expect(cls(h, "pick-list")[0].getAttribute("role")).toBe("radiogroup");
  });
  test("the last selection is remembered per user and restored; storage failure is harmless", async () => {
    const first = await open();
    const radio = radios(first.h)[1]; radio.checked = true; radio.dispatch("change");
    const entries = [...first.store.entries()];
    expect(entries.length).toBe(1); expect(entries[0]![0]).toContain(owner);
    const again = await open({}, Object.fromEntries(entries));
    expect(checkedNames(again.h)).toEqual(["助手 a-two"]);
    const stale = await open({}, { [entries[0]![0]]: "gone\u0000nothing" });
    expect(checkedNames(stale.h)).toEqual(["助手 a-one"]);
    const broken = await open();
    broken.h.window.localStorage = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } };
    const r = radios(broken.h)[2]; r.checked = true; r.dispatch("change");
    expect(checkedNames(broken.h)).toEqual(["助手 a-bare"]);
  });
  test("no agents shows the first-use state with a quiet link to configuration", async () => {
    const { h } = await open({ agents: [] });
    expect(cls(h, "first-use").length).toBe(1);
    expect(h.page.node.textContent).toContain("暂时没有可用的助手");
    expect(radios(h).length).toBe(0);
    expect(submit(h).disabled).toBe(true);
    const link = cls(h, "first-use")[0].querySelectorAll("button")[0];
    expect(link.textContent).toBe("创建与配置 Agent");
    link.click(); expect(h.navigations).toEqual(["#agents"]);
  });
  test("a failed agent read reports it instead of claiming there are none", async () => {
    const { h } = await open({ agents: new ApiError(500, "x", "boom") });
    expect(cls(h, "first-use").length).toBe(0);
    expect(h.page.node.textContent).toContain("助手列表暂时无法读取");
    const garbage = await open({ agents: [{ nope: 1 }] });
    expect(garbage.h.page.node.textContent).toContain("助手列表暂时无法读取");
  });
});

describe("composer", () => {
  test("has the placeholder, the note line and the submit button", async () => {
    const { h } = await open();
    expect(h.byId("home-input").getAttribute("placeholder")).toBe("告诉它要做什么，或者补充这次工作的背景…");
    expect(h.page.node.textContent).toContain("进度和结果会保存在「我的任务」");
    expect(h.page.node.querySelectorAll("h1")[0].textContent).toBe("选一个助手，直接开始");
  });
  test("clicking an example inserts it, selects its agent and does not submit", async () => {
    const { h, posts } = await open();
    cls(h, "pick-prompt")[1].click();
    expect(h.byId("home-input").value).toBe("整理这周的行业动态");
    expect(checkedNames(h)).toEqual(["助手 a-two"]);
    expect(submit(h).disabled).toBe(false); expect(posts).toEqual([]);
  });
  test("an example never overwrites a draft: it goes on a new line", async () => {
    const { h } = await open();
    type(h, "先看这个"); cls(h, "pick-prompt")[1].click();
    expect(h.byId("home-input").value).toBe("先看这个\n整理这周的行业动态");
    expect(checkedNames(h)).toEqual(["助手 a-two"]);
  });
  test("submit sends the exact body with the selected revision and navigates to the task", async () => {
    const { h, posts } = await open();
    const second = radios(h)[1]; second.checked = true; second.dispatch("change");
    type(h, "  整理本周周报  "); submit(h).click(); await flush();
    expect(posts.length).toBe(1);
    expect(Object.keys(posts[0]).sort()).toEqual(["agent", "idempotencyKey", "input"]);
    expect(posts[0].agent).toEqual({ ownerAccountId: otherOwner, agentId: "a-two", revision: 8 });
    expect(posts[0].input).toBe("  整理本周周报  ");
    expect(typeof posts[0].idempotencyKey).toBe("string"); expect(posts[0].idempotencyKey.length).toBeGreaterThan(8);
    expect(h.navigations).toEqual(["#tasks/" + taskA]);
  });
  test("a double submit is one request; an identical retry reuses the key, a changed draft gets a new one", async () => {
    const gate = deferred<unknown>(); const posts: any[] = [];
    let fail = true;
    const { h } = await open({ create: body => { posts.push(body); return fail ? new ApiError(500, "x", "boom") : task(taskA, "queued"); } });
    void gate;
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
    expect(pending.button("开始任务").disabled).toBe(true);
    pending.input("home-input", "   "); expect(pending.button("开始任务").disabled).toBe(true);
    pending.input("home-input", "x".repeat(65537)); expect(pending.button("开始任务").disabled).toBe(true);
    expect(pending.page.node.textContent).toContain("65536");
    pending.input("home-input", "x".repeat(65536)); expect(pending.button("开始任务").disabled).toBe(false);
    pending.button("开始任务").click(); await flush();
    expect(pending.button("开始任务").disabled).toBe(true);
    expect(pending.byId("home-input").disabled).toBe(true);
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

describe("recent tasks", () => {
  test("renders up to five rows with title, agent name, badge and time; rows and 查看全部 navigate", async () => {
    const tasks = [task(taskA, "waiting_for_input", { attention: "reply" }), task(taskB, "completed", {}, "a-two")];
    const { h } = await open({ tasks });
    expect(h.calls.some((c: any) => c.path === "/api/auth/v1/personal-tasks?limit=5")).toBe(true);
    const rows = cls(h, "recent-row");
    expect(rows.length).toBe(2);
    expect(rows[0].textContent).toContain("整理本周周报"); expect(rows[0].textContent).toContain("助手 a-one"); expect(rows[0].textContent).toContain("待回复"); expect(rows[0].textContent).toContain("5 分钟前");
    expect(rows[0].querySelectorAll(".badge")[0].className).toBe("badge wait");
    expect(rows[1].textContent).toContain("助手 a-two"); expect(rows[1].querySelectorAll(".badge")[0].className).toBe("badge");
    expect(rows[1].tagName.toLowerCase()).toBe("a"); expect(rows[1].getAttribute("href")).toBe("#tasks/" + taskB);
    rows[1].click(); expect(h.navigations).toEqual(["#tasks/" + taskB]);
    const all = cls(h, "recent-all")[0]; expect(all.textContent).toBe("查看全部");
    all.dispatch("click"); expect(h.navigations.at(-1)).toBe("#tasks");
  });
  test("unknown agents omit the name; no tasks shows a muted line; unreadable tasks do not break the page", async () => {
    const unknown = await open({ tasks: [task(taskA, "running", {}, "ghost")] });
    expect(cls(unknown.h, "recent-row")[0].textContent).not.toContain("ghost"); expect(cls(unknown.h, "recent-row")[0].textContent).toContain("进行中");
    const none = await open({ tasks: [] });
    expect(cls(none.h, "recent-row").length).toBe(0); expect(none.h.page.node.textContent).toContain("还没有任务");
    const failed = await open({ tasks: new ApiError(503, "unavailable", "x") });
    expect(radios(failed.h).length).toBe(3); expect(failed.h.page.node.textContent).toContain("最近任务暂时无法读取");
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

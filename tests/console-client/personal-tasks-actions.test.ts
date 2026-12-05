import { expect, test } from "bun:test";
import { featureHarness, deferred, flush } from "./support/feature-harness.ts";
import { harness, tick } from "./support/app-harness.ts";

const owner = "c59e39d3-9e1a-4fd4-9fb3-23c9d2399cdd", taskId = "69e72947-4cc6-4ba9-a9ee-d9f6513906ae", approvalId = "42f6a8ce-b9d9-4dab-9fb7-72cfed097928";
const approval = (state = "pending") => ({ operationId: approvalId, requestId: taskId, actionId: "dws.todo.self.create", digest: "b".repeat(64), provider: "dws", bindingGeneration: 3, approvalClass: "caller_exact", targetSummary: "Exact destination", effectSummary: "Create the TODO", approvalId, operationRevision: 1, revision: 7, state, createdAt: 1700000000000, expiresAt: 1800000000000 });
const task = (status: string, extra: Record<string, unknown> = {}, revision = 5): any => ({ request: { requestId: taskId, userId: owner, source: { provider: "web", connectionScope: "private", conversationId: "c", messageId: "m" }, agent: { ownerAccountId: owner, agentId: "agent-one", revision: 4 }, policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }, inputDigest: "a".repeat(64), accountPins: [{ provider: "dws", generation: null, identity: null }], audience: "private", createdAt: 1700000000000, revision, revokedAt: null }, status, approvals: [], input: "Original private request", question: null, ...extra });
const path = "/api/auth/v1/personal-tasks/" + taskId;
async function open(handler: (path: string, options?: any) => Promise<unknown>) {
  const h = await featureHarness("./features/personal-tasks/index.ts", "createPersonalTasksPage", handler, false, [taskId], owner); await h.page.refresh(); return h;
}
const posts = (h: any) => h.calls.filter((c: any) => c.options?.method === "POST");
const buttons = (h: any) => h.page.node.querySelectorAll("button").map((b: any) => b.textContent);
async function click(h: any, text: string) { h.button(text).click(); await flush(); }
const reading = (value: any) => async (p: string, o?: any) => o?.method ? undefined : p.includes("/events?") ? { events: [], next: null } : p.includes("personal-tasks?") ? [value] : p.endsWith("/summary") ? { all: 1, attention: 0, running: 1, done: 0 } : p === "/api/auth/v1/agents" ? [] : value;

const copy: Record<string, string> = { waiting_for_account: "工作账号", waiting_for_approval: "具体操作等待你确认", waiting_for_input: "需要你回复", queued: "已排队", running: "执行中", completed: "本轮运行已结束", failed: "执行失败", cancelled: "执行已取消", unknown: "无法确认", unavailable: "执行功能暂不可用" };
for (const status of Object.keys(copy)) test(`status ${status} has its own copy; only unavailable keeps the unavailable note`, async () => {
  const h = await open(reading(task(status, status === "waiting_for_input" ? { question: "Which project?" } : {})));
  expect(h.page.node.textContent).toContain(copy[status]!);
  expect(h.page.node.textContent.includes("执行功能暂不可用")).toBe(status === "unavailable");
  expect(h.page.node.textContent.includes("当前不能作出决定")).toBe(status === "unavailable");
  const live = ["waiting_for_account", "waiting_for_approval", "waiting_for_input", "queued", "running"].includes(status);
  expect(buttons(h).includes("取消任务")).toBe(live); h.dispose();
});

/** The only buttons the read-only task page has: head, filters and detail tabs. No owner command is among them. */
const layoutButtons = ["⟳", "开始新任务", "任务与结果", "执行过程", "Telemetry"];
test("pending approval shows frozen facts and approve/reject send the APPROVAL revision", async () => {
  const h = await open(reading(task("waiting_for_approval", { approvals: [approval()] })));
  for (const text of ["创建我的待办", "DWS", "Exact destination", "Create the TODO", "待确认", "到期"]) expect(h.page.node.textContent).toContain(text);
  await click(h, "批准");
  expect(posts(h)).toEqual([{ path: path + "/approvals/" + approvalId, options: { method: "POST", body: { expectedRevision: 7, decision: "approve" } } }]);
  expect(h.calls.at(-1)?.options?.method).toBeUndefined(); // reloaded afterwards
  await click(h, "拒绝");
  expect(posts(h)[1]).toEqual({ path: path + "/approvals/" + approvalId, options: { method: "POST", body: { expectedRevision: 7, decision: "reject" } } }); h.dispose();
});

test("rejected, approved and consumed approvals show their label and no decision buttons", async () => {
  for (const [state, label] of [["rejected", "已拒绝"], ["approved", "已批准"], ["consumed", "已使用"]] as const) {
    const h = await open(reading(task("running", { approvals: [approval(state)] })));
    h.page.node.querySelectorAll(".detail-tabs")[0].querySelectorAll("button").find((b: any) => b.textContent === "执行过程").click(); // approval records live in 执行过程
    expect(h.page.node.textContent).toContain(label); expect(buttons(h)).not.toContain("批准"); expect(buttons(h)).not.toContain("拒绝"); h.dispose();
  }
});

test("unavailable shows frozen approval without decision buttons", async () => {
  const h = await open(reading(task("unavailable", { approvals: [approval()] })));
  expect(h.page.node.textContent).toContain("Exact destination"); expect(buttons(h)).not.toContain("批准"); expect(buttons(h)).not.toContain("恢复"); h.dispose();
});

test("waiting for an account resumes with the task revision", async () => {
  const h = await open(reading(task("waiting_for_account", {}, 9)));
  expect(h.page.node.textContent).toContain("先连接所需的工作账号");
  await click(h, "恢复"); expect(posts(h)).toEqual([{ path: path + "/resume", options: { method: "POST", body: { expectedRevision: 9 } } }]); h.dispose();
});

test("waiting for input shows the question and replies with the task revision and trimmed text", async () => {
  const h = await open(reading(task("waiting_for_input", { question: "Which project?\n- A\n- B" }, 4)));
  expect(h.page.node.textContent).toContain("Which project?"); expect(h.page.node.textContent).toContain("- B");
  h.input("personal-task-reply", "  Project Orion \n"); await click(h, "回复");
  expect(posts(h)).toEqual([{ path: path + "/reply", options: { method: "POST", body: { expectedRevision: 4, message: "Project Orion" } } }]); h.dispose();
});

test("empty and over-long replies are blocked client-side; 4000 characters pass", async () => {
  const h = await open(reading(task("waiting_for_input", { question: "Which?" })));
  h.input("personal-task-reply", "   "); await click(h, "回复"); expect(h.page.node.textContent).toContain("请输入回复内容");
  h.input("personal-task-reply", "x".repeat(4001)); await click(h, "回复"); expect(h.page.node.textContent).toContain("4000"); expect(posts(h)).toEqual([]);
  expect(h.byId("personal-task-reply").value).toHaveLength(4001); // the draft is kept
  h.input("personal-task-reply", "界".repeat(4000)); await click(h, "回复"); expect(posts(h)).toHaveLength(1); h.dispose();
});

test("cancel asks first, then posts an empty body; declining sends nothing", async () => {
  const h = await open(reading(task("running")));
  await click(h, "取消任务"); await click(h, "返回"); expect(posts(h)).toEqual([]);
  await click(h, "取消任务"); await click(h, "确认取消"); expect(posts(h)).toEqual([{ path: path + "/cancel", options: { method: "POST", body: {} } }]); h.dispose();
});

test("every control is disabled while an action is in flight and a second click is ignored", async () => {
  const gate = deferred<unknown>(); let first = true;
  const h = await open(async (p, o) => o?.method ? (first = false, gate.promise) : p.includes("/events?") ? { events: [], next: null } : task("waiting_for_approval", { approvals: [approval()] }));
  const approve = h.button("批准"); approve.click(); await flush(); void first;
  expect(approve.disabled).toBe(true); expect(h.button("拒绝").disabled).toBe(true); expect(h.button("取消任务").disabled).toBe(true); expect(h.page.isBusy()).toBe(true); expect(await h.page.beforeLeave()).toBe(false);
  approve.dispatch("click"); await flush(); expect(posts(h)).toHaveLength(1);
  gate.resolve(undefined); await flush(); expect(h.page.isBusy()).toBe(false); expect(h.page.node.textContent).toContain("已提交"); h.dispose();
});

const session = Response.json({ operator: false, user: { userId: owner, username: "owner", enabled: true } });
async function app(onPost: () => Response, read: () => unknown) {
  return (harness as any)({ hash: "#tasks/" + taskId, stored: { "voxloom.console.auth-mode": "" }, transport: (p: string, init: any) => p.endsWith("/session") ? Promise.resolve(session.clone()) : p.includes("/events?") ? Promise.resolve(Response.json({ events: [], next: null })) : p.includes("/personal-tasks/" + taskId) ? Promise.resolve(init.method === "POST" ? onPost() : Response.json(read())) : undefined }) as any;
}
const appPosts = (h: any) => h.calls.filter((c: any) => c.init.method === "POST");

test("a 409 reloads the task and says the state changed", async () => {
  let status = "waiting_for_account";
  const h = await app(() => { status = "running"; return Response.json({ code: "conflict", message: "PRIVATE" }, { status: 409 }); }, () => task(status));
  h.button("恢复").click(); await tick(); await tick();
  expect(h.root.textContent).toContain("状态已变化，已刷新"); expect(h.root.textContent).toContain("执行中"); expect(h.root.textContent).not.toContain("PRIVATE");
  expect(h.root.querySelectorAll("button").map((b: any) => b.textContent)).not.toContain("恢复"); expect(appPosts(h)).toHaveLength(1);
});

for (const [status, text] of [[400, "无效"], [404, "未找到"], [500, "操作未完成"]] as const) test(`a ${status} shows safe text, keeps the controls and does not reload`, async () => {
  const h = await app(() => Response.json({ code: "x", message: "PRIVATE_SERVER_TEXT" }, { status }), () => task("waiting_for_account"));
  const reads = h.calls.filter((c: any) => c.init.method === "GET" && c.path.endsWith(taskId)).length;
  h.button("恢复").click(); await tick(); await tick();
  expect(h.root.textContent).toContain(text); expect(h.root.textContent).not.toContain("PRIVATE"); expect(h.button("恢复").disabled).toBe(false);
  expect(h.calls.filter((c: any) => c.init.method === "GET" && c.path.endsWith(taskId))).toHaveLength(reads);
});

test("a revoked request offers no actions", async () => {
  const value = task("running"); value.request.revokedAt = 1700000000001;
  const h = await open(reading(value)); expect(buttons(h)).toEqual(layoutButtons);
  expect(h.page.node.textContent).toContain("请求授权已撤销"); h.dispose();
});

test("a question outside waiting_for_input is rejected as malformed", async () => {
  const h = await open(reading(task("running", { question: "PRIVATE" }))); expect(h.page.node.textContent).not.toContain("PRIVATE"); expect(h.page.node.textContent).toMatch(/读取失败/); h.dispose();
});

test("a task command refreshes the 我的任务 nav badge without a navigation", async () => {
  let attention = 1, summaries = 0;
  const h = await (harness as any)({ hash: "#tasks/" + taskId, stored: { "voxloom.console.auth-mode": "" }, transport: (p: string, init: any) =>
    p.endsWith("/session") ? Promise.resolve(session.clone())
      : p.endsWith("/personal-tasks/summary") ? (summaries++, Promise.resolve(Response.json({ all: 1, attention, running: 0, done: 0 })))
        : p.includes("/personal-tasks/" + taskId) ? Promise.resolve(init.method === "POST" ? (attention = 0, Response.json(task("running"))) : Response.json(task(attention ? "waiting_for_account" : "running")))
          : undefined });
  expect(h.button("我的任务").textContent).toBe("我的任务1，1 件待处理");
  const before = summaries; h.button("恢复").click(); await tick(); await tick();
  expect(summaries).toBeGreaterThan(before); expect(h.location.hash).toBe("#tasks/" + taskId);
  expect(h.button("我的任务").textContent).toBe("我的任务");
});

// D6: owner-private operation summaries in 任务与结果; technical ids only in 执行过程.
const opId = "7a1c0d3e-2b4f-4c55-9a10-0e1f2a3b4c5d", opId2 = "8b2d1e4f-3c50-4d66-8b21-1f2a3b4c5d6e";
const op = (extra: Record<string, unknown>) => ({ operationId: opId, actionId: "dws.doc.search", outcome: "completed", result: null, truncated: false, completedAt: 1700000100000, ...extra });
const tabs = (h: any, label: string) => h.page.node.querySelectorAll(".detail-tabs")[0].querySelectorAll("button").find((b: any) => b.textContent === label).click();

test("a doc search shows titles and https links, not raw ids or JSON", async () => {
  const result = { success: true, result: [{ title: "Roadmap Q4", nodeId: "n1", url: "https://alidocs.dingtalk.com/i/nodes/n1" }, { title: "No link doc" }, { title: "Bad link", url: "javascript:alert(1)" }] };
  const h = await open(reading(task("completed", { result: { text: "Done", completedAt: 1700000200000 }, operations: [op({ result })] })));
  const text = h.page.node.textContent;
  for (const expected of ["个人操作", "搜索文档", "已完成", "Roadmap Q4", "No link doc", "Bad link"]) expect(text).toContain(expected);
  for (const forbidden of ["dws.doc.search", opId, "nodeId"]) expect(text).not.toContain(forbidden);
  const links = h.page.node.querySelectorAll(".operation-hits")[0].querySelectorAll("a");
  expect(links).toHaveLength(1); expect(links[0].href).toBe("https://alidocs.dingtalk.com/i/nodes/n1");
  expect(h.page.node.querySelectorAll(".operation-hits")[0].querySelectorAll("li")).toHaveLength(3);
  tabs(h, "执行过程"); expect(h.page.node.textContent).toContain("dws.doc.search"); expect(h.page.node.textContent).toContain(opId); h.dispose();
});

test("an unrecognized read result is a collapsed, truncated JSON block", async () => {
  const result = { content: "x".repeat(9000) };
  const h = await open(reading(task("completed", { operations: [op({ actionId: "dws.doc.fetch", result, truncated: true })] })));
  const details = h.page.node.querySelectorAll(".operation-json");
  expect(details).toHaveLength(1); expect(details[0].getAttribute("open")).toBeNull();
  expect(h.page.node.textContent).toContain("读取文档"); expect(h.page.node.textContent).toContain("已截断");
  expect(details[0].querySelectorAll("pre")[0].textContent.length).toBeLessThan(4100); h.dispose();
});

test("a write shows 已创建 and its receipt in details; failed, unknown and cancelled have their own labels", async () => {
  const h = await open(reading(task("running", { operations: [
    op({ actionId: "dws.todo.self.create", result: { success: true, result: { taskId: "receipt-1" } } }),
    op({ operationId: opId2, actionId: "dws.todo.self.create", outcome: "unknown" }),
  ] })));
  const text = h.page.node.textContent;
  expect(text).toContain("创建我的待办"); expect(text).toContain("已创建"); expect(text).toContain("receipt-1"); expect(text).toContain("结果未知"); expect(text).toContain("不要直接重试"); h.dispose();
  for (const [outcome, label] of [["failed", "失败"], ["cancelled", "已取消"]] as const) {
    const g = await open(reading(task("running", { operations: [op({ outcome })] })));
    expect(g.page.node.querySelectorAll(".operation-outcome")[0].textContent).toBe(label); g.dispose();
  }
});

test("tasks without operations (lists, older servers) render no operation section; malformed operations are rejected", async () => {
  const h = await open(reading(task("completed", {})));
  expect(h.page.node.querySelectorAll(".operations")).toHaveLength(0); h.dispose();
  const bad = await open(reading(task("completed", { operations: [op({ outcome: "failed", result: { leaked: 1 } })] })));
  expect(bad.page.node.querySelectorAll(".operations")).toHaveLength(0); bad.dispose();
});

test("failed task retry is an editable new request using the current agent revision, not resume", async () => {
  const h = await open(async (p, o) => {
    if (p === "/api/auth/v1/agents") return [{ ownerAccountId: owner, agentId: "agent-one", revision: 6, name: "助手" }];
    if (o?.method) return task("queued");
    return task("failed");
  });
  await click(h, "重新发起");
  expect(posts(h)).toEqual([]);
  expect(h.byId("personal-task-retry").value).toBe("Original private request");
  h.input("personal-task-retry", "Only finish the missing summary");
  await click(h, "提交新任务");
  const sent = posts(h);
  expect(sent).toHaveLength(1);
  expect(sent[0].path).toBe("/api/auth/v1/personal-tasks");
  expect(sent[0].options.body.agent.revision).toBe(6);
  expect(sent[0].options.body.input).toBe("Only finish the missing summary");
  expect(typeof sent[0].options.body.idempotencyKey).toBe("string");
  h.dispose();
});

test("an uncertain retry response keeps its idempotency key and the editable request", async () => {
  const h = await open(async (p, o) => {
    if (p === "/api/auth/v1/agents") return [{ ownerAccountId: owner, agentId: "agent-one", revision: 6, name: "助手" }];
    if (o?.method) throw new Error("connection lost after submission");
    return task("failed");
  });
  await click(h, "重新发起");
  await click(h, "提交新任务");
  expect(h.page.node.textContent).toContain("新任务提交未确认");
  expect(h.byId("personal-task-retry").value).toBe("Original private request");
  await click(h, "提交新任务");
  expect(posts(h)).toHaveLength(2);
  expect(posts(h)[1].options.body.idempotencyKey).toBe(posts(h)[0].options.body.idempotencyKey);
  h.dispose();
});

test("unknown or revoked task offers no restart that could repeat an uncertain operation", async () => {
  for (const value of [task("unknown"), task("failed", { request: { ...task("failed").request, revokedAt: 1700000000100 } })]) {
    const h = await open(reading(value));
    expect(buttons(h)).not.toContain("重新发起");
    expect(posts(h)).toEqual([]);
    h.dispose();
  }
});

// C11: 「发布结果」 on a completed task whose result was kept private.
const digestOf = "c".repeat(64);
const publishable = (targets: Array<[string, string]>, available = true) => ({ available, conversationKind: "group", tainted: true, digest: digestOf, targets: targets.map(([target, state]) => ({ target, state })) });
const publishing = (state: unknown, calls: { posts: any[] } = { posts: [] }) => async (p: string, o?: any) => {
  if (p === path + "/publish") { if (o?.method === "POST") { calls.posts.push(o.body); return publishable([["conversation", "queued"]], false); } return state; }
  return o?.method ? undefined : task("completed", { result: { text: "SECRET RESULT 原文", completedAt: 1700000200000 } });
};
test("publish: the section appears only when something is available, the dialog shows the exact text, confirm sends target and digest", async () => {
  const calls = { posts: [] as any[] };
  const h = await open(publishing(publishable([["conversation", "available"], ["robot", "available"]]), calls)); await flush(); await flush();
  expect(h.page.node.textContent).toContain("发布结果");
  expect(h.page.node.textContent).toContain("此任务使用了个人数据");
  expect(buttons(h)).toContain("发布到群"); expect(buttons(h)).toContain("发布到机器人");
  await click(h, "发布到群");
  expect(h.document.body.textContent).toContain("SECRET RESULT 原文");
  expect(calls.posts).toEqual([]);
  await click(h, "返回"); expect(calls.posts).toEqual([]);
  await click(h, "发布到群"); await click(h, "确认发布");
  expect(calls.posts).toEqual([{ target: "conversation", digest: digestOf }]);
  expect(h.page.node.textContent).toContain("群：已排队");
  expect(buttons(h)).not.toContain("发布到群"); h.dispose();
});
test("publish: published targets show their state; nothing available means no section; a failed read shows nothing", async () => {
  const h = await open(publishing(publishable([["conversation", "sent"], ["robot", "failed"]], false))); await flush(); await flush();
  expect(h.page.node.textContent).toContain("群：已发送"); expect(h.page.node.textContent).toContain("机器人：发送失败");
  expect(buttons(h).some((b: string) => b.startsWith("发布到"))).toBe(false); h.dispose();
  const none = await open(publishing(publishable([], false))); await flush(); await flush();
  expect(none.page.node.textContent).not.toContain("发布结果"); none.dispose();
  const failing = await open(async (p: string, o?: any) => { if (p === path + "/publish") throw new Error("503"); return o?.method ? undefined : task("completed", { result: { text: "Done", completedAt: 1 } }); }); await flush(); await flush();
  expect(failing.page.node.textContent).not.toContain("发布结果"); failing.dispose();
});
test("publish: nothing is fetched for a task that is not completed", async () => {
  const h = await open(reading(task("running"))); await flush(); await flush();
  expect(h.calls.some((c: any) => String(c.path).endsWith("/publish"))).toBe(false); h.dispose();
});

test("linked history displays its retained task but cannot reply, cancel or approve with the target account", async () => {
  const h = await open(reading(task("waiting_for_input", { linkedHistory: true, question: "Original question" })));
  expect(h.page.node.textContent).toContain("已关联帐号的历史任务");
  expect(h.page.node.textContent).toContain("Original private request");
  for (const action of ["回复", "取消任务", "批准", "重试"]) expect(buttons(h)).not.toContain(action);
  expect(posts(h)).toEqual([]);
  h.dispose();
});

test("a twin write review identifies the selected DWS profile and hides its storage id", async () => {
  const provider="dws-11111111-1111-4111-8111-111111111111";
  const dto=task("waiting_for_approval",{approvals:[{...approval(),provider}]});
  dto.request.accountPins=[{provider,generation:3,identity:{organizationId:"org",subjectId:"member",displayName:"项目账号"}}];
  const h=await open(reading(dto));
  try {
    expect(h.page.node.textContent).toContain("项目账号（11111111）");
    expect(h.page.node.textContent).not.toContain(provider);
    expect(buttons(h)).toContain("批准");
  } finally {h.dispose();}
});

import { expect, test } from "bun:test";
import { plugin, pluginRows } from "./support/plugin-fixtures.ts";
import { featureHarness, deferred, flush } from "./support/feature-harness.ts";
import { harness, tick } from "./support/app-harness.ts";
import { parseRoute, canonicalHash } from "../../src/admin/console/client/core/routes.ts";

const owner = "c59e39d3-9e1a-4fd4-9fb3-23c9d2399cdd", taskId = "69e72947-4cc6-4ba9-a9ee-d9f6513906ae", tokenId = "42f6a8ce-b9d9-4dab-9fb7-72cfed097928";
const key = "vlu_" + "x".repeat(43), expiresAt = 1800000000000;
const token = () => ({ tokenId, accountId: "user_test", audience: "https://console.test", scope: "chat", createdAt: expiresAt - 14 * 86400000, expiresAt, revoked: false });
export const task = () => ({ request: { requestId: taskId, userId: owner, source: { provider: "web", connectionScope: "private", conversationId: "conversation-one", messageId: "message-one" }, agent: { ownerAccountId: owner, agentId: "agent-one", revision: 4 }, policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }, inputDigest: "a".repeat(64), accountPins: [{ provider: "dws", generation: null, identity: null }], audience: "private", createdAt: 1700000000000, revision: 1, revokedAt: null }, status: "unavailable", approvals: [], input: "Original private request" });
const accounts = () => [{ provider: "a1", generation: 0, state: "not_connected", identity: null, checkedAt: null, capabilities: [{ id: "a1", ready: false, reason: null }, { id: "acode", ready: false, reason: null }] }, { provider: "dws", generation: 3, state: "connected", identity: { subjectId: "person-subject", displayName: "Work person", organizationId: "org-one" }, checkedAt: 1700000000000, capabilities: [{ id: "dws", ready: true, reason: null }] }];
async function click(h: any, text: string) { h.button(text).click(); await flush(); }
/** 创建 Key: open the drawer, then issue (the type select lives in the drawer). */
async function issueKey(h: any) { await click(h, "＋ 创建 Key"); await click(h, "创建"); }

// Issuing twice, storing the secret, or keeping a retained control after close is a credential leak.
/** The only buttons the read-only task page has: head, filters and detail tabs. No owner command is among them. */
const layoutButtons = ["⟳", "开始新任务", "任务与结果", "执行过程", "Telemetry"];
test("Key issue uses strict empty body, shows once, scrubs retained control on close, and revokes exact metadata", async () => {
  let issued = false, revoked = false;
  const h = await featureHarness("./features/personal-account/access-keys.ts", "createAccessKeys", async (path, options) => {
    if (options?.method === "POST") { issued = true; return { token: key, tokenId, expiresAt }; }
    if (options?.method === "DELETE") { revoked = true; return undefined; }
    return { tokens: issued ? [{ ...token(), revoked }] : [] };
  });
  await h.page.refresh(); expect(h.page.node.textContent).toContain("14 天");
  await issueKey(h); expect(h.calls.filter(c => c.options?.method === "POST")).toEqual([{ path: "/api/auth/v1/tokens", options: { method: "POST", body: {} } }]);
  const control = h.byId("personal-key-once"); expect(control.value).toBe(key); expect(control.getAttribute("readonly")).toBe("");
  expect(h.notices).toEqual([]); await click(h, "关闭"); expect(control.value).toBe(""); expect(h.document.body.textContent).not.toContain(key);
  await click(h, "吊销"); expect(h.calls.filter(c => c.options?.method === "DELETE")).toEqual([{ path: "/api/auth/v1/tokens/" + tokenId, options: { method: "DELETE" } }]);
  expect(h.page.node.textContent).toContain("已吊销"); h.dispose();
});

for (const mutation of ["POST", "DELETE"] as const) test(`unknown Key ${mutation} stays locked until explicit successful metadata reread`, async () => {
  let rejectRead = false;
  const h = await featureHarness("./features/personal-account/access-keys.ts", "createAccessKeys", async (_path, options) => {
    if (options?.method) throw new Error("PRIVATE_TRANSPORT"); if (rejectRead) throw new Error("PRIVATE_READ"); return { tokens: [token()] };
  });
  await h.page.refresh(); if (mutation === "POST") await issueKey(h); else await click(h, "吊销");
  expect(h.page.node.textContent).toContain("结果未确认"); expect(h.button("＋ 创建 Key").disabled).toBe(true); h.button("＋ 创建 Key").dispatch("click"); await flush(); expect(h.document.body.querySelector(".vl-drawer")).toBeNull(); expect(h.calls.filter(c => c.options?.method)).toHaveLength(1);
  rejectRead = true; await h.page.refresh(); h.button("＋ 创建 Key").dispatch("click"); await flush(); expect(h.document.body.querySelector(".vl-drawer")).toBeNull(); expect(h.calls.filter(c => c.options?.method)).toHaveLength(1);
  rejectRead = false; await h.page.refresh(); await issueKey(h); expect(h.calls.filter(c => c.options?.method)).toHaveLength(2); expect(h.page.node.textContent).not.toContain("PRIVATE"); h.dispose();
});

test("cross-account Key metadata cannot create rows or enable actions", async () => {
  const h = await featureHarness("./features/personal-account/access-keys.ts", "createAccessKeys", async () => ({ tokens: [{ ...token(), accountId: "foreign", token: "PRIVATE" }] }));
  await h.page.refresh(); expect(h.page.node.textContent).toContain("读取失败"); expect(h.page.node.textContent).not.toContain("foreign"); h.button("＋ 创建 Key").dispatch("click"); await flush(); expect(h.document.body.querySelector(".vl-drawer")).toBeNull(); expect(h.calls.filter(c => c.options?.method)).toEqual([]); h.dispose();
});

for (const reset of ["close", "account", "operator", "dispose"] as const) test(`one-time Key is scrubbed after ${reset}`, async () => {
  const h = await featureHarness("./features/personal-account/access-keys.ts", "createAccessKeys", async (_p, o) => o?.method ? { token: key, tokenId, expiresAt } : { tokens: [] });
  await h.page.refresh(); await issueKey(h); const control = h.byId("personal-key-once");
  if (reset === "close") await click(h, "关闭"); else if (reset === "dispose") h.dispose(); else { if (reset === "account") h.context.session.user.userId = "next"; else h.context.session.operator = true; expect(h.page.isBusy()).toBe(false); }
  expect(control.value).toBe(""); expect(await h.page.beforeLeave()).toBe(true); h.dispose();
});

test("late Key issuance and retained stale buttons cannot act after account switch", async () => {
  const gate = deferred<unknown>();
  const h = await featureHarness("./features/personal-account/access-keys.ts", "createAccessKeys", async (_p, o) => o?.method ? gate.promise : { tokens: [] });
  await h.page.refresh(); await click(h, "＋ 创建 Key"); const stale = h.button("创建"); stale.click(); await flush(); expect(h.page.isBusy()).toBe(true); expect(await h.page.beforeLeave()).toBe(false);
  h.context.session.user.userId = "next"; gate.resolve({ token: key, tokenId, expiresAt }); await flush(); stale.dispatch("click"); await flush();
  expect(h.page.node.textContent).toBe(""); expect(h.page.node.querySelectorAll("input")).toHaveLength(0); expect(h.document.body.querySelector(".vl-drawer")).toBeNull(); expect(h.calls.filter(c => c.options?.method)).toHaveLength(1); expect(await h.page.beforeLeave()).toBe(true); h.dispose();
});

test("installed plugin list shows cached identity without issuing account commands and scrubs retained rows", async () => {
  const h = await featureHarness("./features/personal-account/working-accounts.ts", "createWorkingAccounts", async () => accounts().map(account => ({...plugin(account.provider), account})));
  await h.page.refresh(); expect(h.page.node.textContent).toContain("已安装"); expect(h.page.node.textContent).toContain("Work person");
  expect(pluginRows(h)).toHaveLength(2);
  expect(h.calls.map(c => c.path)).toEqual(["/api/auth/v1/plugins"]);
  expect(h.calls.some(c => c.options?.method)).toBe(false);
  const retained = h.page.node.querySelectorAll("*"); h.dispose(); expect(retained.every((n: any) => !n.textContent.includes("Work person"))).toBe(true);
});

for (const feature of [["personal-account/access-keys", "createAccessKeys"], ["personal-account/working-accounts", "createWorkingAccounts"], ["personal-tasks/index", "createPersonalTasksPage"]]) test(`operator ${feature[0]} makes no personal requests`, async () => {
  const h = await featureHarness("./features/" + feature[0] + ".ts", feature[1]!, async () => { throw new Error("must not call"); }, true);
  await h.page.refresh(); expect(h.calls).toEqual([]); if (feature[0] === "personal-account/working-accounts") expect(h.page.node.textContent).toBe(""); else expect(h.page.node.textContent).toContain("平台模式"); h.dispose();
});

async function tasksHarness(reply: (p: string) => Promise<unknown>, id?: string) {
  const h = await featureHarness("./features/personal-tasks/index.ts", "createPersonalTasksPage", reply, false, [id], owner); return h;
}
test("owner task list navigates actual ID and detail shows request/account separately without execution controls", async () => {
  const h = await tasksHarness(async () => [task()]); await h.page.refresh(); expect(h.calls[0]?.path).toBe("/api/auth/v1/personal-tasks?limit=20");
  h.page.node.querySelectorAll(".vl-row")[0].click(); await flush(); expect(h.navigations).toEqual(["#tasks/" + taskId]); h.dispose();
  const d = await tasksHarness(async () => task(), taskId); await d.page.refresh(); expect(d.calls[0]?.path).toBe("/api/auth/v1/personal-tasks/" + taskId);
  expect(d.page.node.textContent).toContain("请求已保留，执行尚不可用");
  d.page.node.querySelectorAll(".detail-tabs")[0].querySelectorAll("button").find((b: any) => b.textContent === "执行过程").click(); // IDs and account pins are execution records
  expect(d.page.node.textContent).toContain(owner); expect(d.page.node.textContent).toContain("agent-one"); expect(d.page.node.textContent).toContain("DWS");
  expect(d.page.node.querySelectorAll("button").some((b: any) => /批准|取消任务|继续执行/.test(b.textContent))).toBe(false); d.dispose();
});
for (const change of ["owner", "id", "oversized", "status", "approval"] as const) test(`task ${change} mismatch is generic and never displayed`, async () => {
  const value: any = task(); if (change === "owner") value.request.userId = "d49e39d3-9e1a-4fd4-9fb3-23c9d2399cdd"; if (change === "id") value.request.requestId = tokenId;
  if (change === "oversized") value.input = "PRIVATE".repeat(12000); if (change === "status") value.status = "PRIVATE"; if (change === "approval") value.approvals = [{ requestId: tokenId, targetSummary: "PRIVATE" }];
  const h = await tasksHarness(async () => value, taskId); await h.page.refresh(); expect(h.page.node.textContent).not.toContain("PRIVATE"); expect(h.page.node.textContent).not.toContain("Original private request"); expect(h.page.node.textContent).toMatch(/未找到|读取失败/); h.dispose();
});

test("late task list cannot restore old account or leave stale navigation usable", async () => {
  let hold = false; const gate = deferred<unknown>(); const h = await tasksHarness(async () => hold ? gate.promise : [task()]);
  await h.page.refresh(); const stale = h.page.node.querySelectorAll(".vl-row")[0], retained = h.page.node.querySelectorAll("*"); hold = true; const pending = h.page.refresh();
  h.context.session.user.userId = "next"; gate.resolve([task()]); await pending; stale.dispatch("click"); await flush(); expect(h.navigations).toEqual([]); expect(h.page.node.textContent).toBe(""); expect(retained.every((n: any) => !n.textContent.includes("Original private request"))).toBe(true); h.dispose();
});

test("tasks default My tasks sends the retired overview to Home and canonical deep-link reload", async () => {
  expect(parseRoute("#tasks")).toMatchObject({ page: "feature", root: "tasks", view: "mine", key: "personalTasks" }); expect(canonicalHash("#overview", "participant")).toBe("#home"); expect(canonicalHash("#tasks/overview", "participant")).toBe("#home");
  const h = await harness({ hash: "#tasks/" + taskId, stored: { "voxloom.console.auth-mode": "" }, transport: path => path.endsWith("/session") ? Promise.resolve(Response.json({ operator: false, user: { userId: owner, username: "owner", enabled: true } })) : path.endsWith("/personal-tasks/" + taskId) ? Promise.resolve(Response.json(task())) : undefined });
  expect(h.root.textContent).toContain("Original private request"); expect(h.root.querySelectorAll("*").some(n => n.getAttribute("data-feature") === "personalTasks")).toBe(true);
  expect(h.calls.some(c => /ops|boards/.test(c.path))).toBe(false); h.button("我的任务").click(); await tick(); expect(h.location.hash).toBe("#tasks"); // the list is the page now; there is no separate back button
});

// A failed read is not evidence of an empty Key list, and old once-only controls must be fenced.
test("failed Key read does not claim no keys exist", async () => {
  const h = await featureHarness("./features/personal-account/access-keys.ts", "createAccessKeys", async () => { throw new Error("PRIVATE"); });
  await h.page.refresh(); expect(h.page.node.textContent).toContain("读取失败"); expect(h.page.node.textContent).not.toContain("还没有访问 Key"); h.dispose();
});
test("a retained close control from an older issue cannot clear a later Key", async () => {
  let issued = 0;
  const h = await featureHarness("./features/personal-account/access-keys.ts", "createAccessKeys", async (_p, o) => o?.method ? { token: "vlu_" + String(++issued).repeat(43), tokenId, expiresAt } : { tokens: [] });
  await h.page.refresh(); await issueKey(h); const stale = h.button("关闭"), first = h.byId("personal-key-once"); await click(h, "关闭"); await issueKey(h);
  const second = h.byId("personal-key-once"); expect(first.value).toBe(""); stale.dispatch("click"); await flush(); expect(second.value).toBe("vlu_" + "2".repeat(43)); h.dispose(); expect(second.value).toBe("");
});

test("Key metadata drops returned credentials and stale revoke controls cannot act after reread", async () => {
  const h = await featureHarness("./features/personal-account/access-keys.ts", "createAccessKeys", async () => ({ tokens: [{ ...token(), token: key, secret: "PRIVATE_LIST_SECRET", label: "PRIVATE_LABEL" }] }));
  await h.page.refresh(); expect(h.page.node.textContent).not.toContain("PRIVATE"); expect(h.page.node.textContent).not.toContain(key); expect(h.page.node.querySelectorAll("input")).toHaveLength(0);
  const stale = h.button("吊销"); await h.page.refresh(); stale.dispatch("click"); await flush(); expect(h.calls.filter(c => c.options?.method)).toEqual([]); h.dispose();
});

test("task approval target/effect and selected external identity stay read-only and extra results are discarded", async () => {
  const value: any = task(); value.request.accountPins = [{ provider: "dws", generation: 3, identity: { subjectId: "external-person", displayName: "Selected worker", organizationId: "selected-org" } }];
  value.approvals = [{ operationId: tokenId, requestId: taskId, actionId: "dws.todo.self.create", digest: "b".repeat(64), provider: "dws", bindingGeneration: 3, approvalClass: "caller_exact", targetSummary: "Exact selected destination", effectSummary: "Create the requested TODO", approvalId: tokenId, operationRevision: 1, revision: 1, state: "pending", createdAt: 1700000000000, expiresAt }];
  value.runtimeId = "PRIVATE_RUNTIME"; value.receipt = "PRIVATE_RECEIPT"; value.rawOutput = "PRIVATE_RESULT";
  const h = await tasksHarness(async () => value, taskId); await h.page.refresh(); h.page.node.querySelectorAll(".detail-tabs")[0].querySelectorAll("button").find((b: any) => b.textContent === "执行过程").click(); expect(h.page.node.textContent).toContain("Exact selected destination"); expect(h.page.node.textContent).toContain("Create the requested TODO"); expect(h.page.node.textContent).toContain("Selected worker"); expect(h.page.node.textContent).toContain("external-person"); expect(h.page.node.textContent).not.toContain("PRIVATE");
  expect(h.calls.every(c => !c.options?.method)).toBe(true); expect(h.page.node.querySelectorAll("button").map((b: any) => b.textContent)).toEqual([...layoutButtons.slice(0, 2), "重试", ...layoutButtons.slice(2)]); h.dispose(); // the trace controls only read
});

for (const status of ["not_connected", "connected", "expired", "revoking", "unsupported"]) test(`cached work account ${status} is not inferred from capability readiness`, async () => {
  const value = accounts(); value[0]!.state = status;
  const h = await featureHarness("./features/personal-account/working-accounts.ts", "createWorkingAccounts", async () => value.map(account => ({...plugin(account.provider), account}))); await h.page.refresh();
  pluginRows(h)[0].click(); await flush();
  expect(h.page.node.querySelector(".plugin-account-summary")?.textContent).toContain(({ not_connected: "尚未连接", connected: "已连接", expired: "账号已过期", revoking: "正在断开", unsupported: "暂不支持" } as any)[status]);
  expect(h.calls.every(c => c.path === "/api/auth/v1/plugins" && !c.options?.method)).toBe(true); h.dispose();
});

for (const invalidation of ["operator", "dispose"]) test(`late owner task detail is scrubbed on ${invalidation}`, async () => {
  const gate = deferred<unknown>(), h = await tasksHarness(async () => gate.promise, taskId), pending = h.page.refresh(); expect(h.page.isBusy()).toBe(true); expect(await h.page.beforeLeave()).toBe(false);
  if (invalidation === "operator") h.context.session.operator = true; else h.dispose(); gate.resolve(task()); await pending; expect(h.page.node.textContent).toBe(""); expect(h.page.isBusy()).toBe(false); expect(await h.page.beforeLeave()).toBe(true); h.dispose();
});

test("unavailable owner request revocation is not execution cancellation or completion", async () => {
  const value = task(); value.request.revokedAt = 1700000000001 as any;
  const h = await tasksHarness(async () => value, taskId); await h.page.refresh(); expect(h.page.node.textContent).toContain("请求授权已撤销"); expect(h.page.node.textContent).toContain("请求已保留，执行尚不可用"); expect(h.page.node.querySelectorAll("dd").map((n: any) => n.textContent)).not.toContain("执行已取消"); expect(h.page.node.querySelectorAll("dd").map((n: any) => n.textContent)).not.toContain("执行已完成"); h.dispose();
});

test("empty task list remains a successful read distinct from malformed or failed metadata", async () => {
  const h = await tasksHarness(async () => []); await h.page.refresh(); expect(h.page.node.textContent).toContain("还没有任务"); expect(h.page.node.textContent).not.toContain("读取失败"); h.dispose();
});

test("task selection replaces its list entry and Back/Forward keeps old rows inert", async () => {
  const h = await harness({ hash: "#home", stored: { "voxloom.console.auth-mode": "" }, transport: path => path.endsWith("/session") ? Promise.resolve(Response.json({ operator: false, user: { userId: owner, username: "owner", enabled: true } })) : path.endsWith("/personal-tasks?limit=20") ? Promise.resolve(Response.json([task()])) : path.endsWith("/personal-tasks/" + taskId) ? Promise.resolve(Response.json(task())) : undefined });
  await tick(); h.button("我的任务").click(); await tick(); const oldList = h.document.body.querySelectorAll("tr").find((b: any) => b.className.split(" ").includes("vl-row")); oldList.click(); await tick(); expect(h.location.hash).toBe("#tasks/" + taskId);
  expect(h.history.entries.map(entry => entry.hash)).toEqual(["#home", "#tasks/" + taskId]);
  h.history.back(); await tick(); expect(h.location.hash).toBe("#home"); h.history.forward(); await tick(); expect(h.location.hash).toBe("#tasks/" + taskId); oldList.dispatch("click"); await tick(); expect(h.location.hash).toBe("#tasks/" + taskId);
  expect(h.calls.filter(c => c.path.includes("personal-tasks")).map(c => c.init.method).every(method => method === "GET")).toBe(true);
});

test("a known rejected Key POST can retry explicitly without replaying or requiring unknown-outcome recovery", async () => {
  let posts = 0;
  const h = await harness({ hash: "#account", stored: { "voxloom.console.auth-mode": "" }, transport: (path, init) => path.endsWith("/tokens") ? Promise.resolve(init.method === "POST" ? (posts++, Response.json({ code: "invalid_request" }, { status: 400 })) : Response.json({ tokens: [] })) : undefined });
  const reads = h.calls.filter(c => c.path.endsWith("/tokens") && c.init.method === "GET").length; h.button("＋ 创建 Key").click(); await tick(); h.button("创建").click(); await tick(); expect(h.root.textContent).toContain("操作被拒绝"); expect(posts).toBe(1); expect(h.button("＋ 创建 Key").disabled).toBe(false); h.button("＋ 创建 Key").click(); await tick(); h.button("创建").click(); await tick(); expect(posts).toBe(2); expect(h.calls.filter(c => c.path.endsWith("/tokens") && c.init.method === "GET")).toHaveLength(reads);
});

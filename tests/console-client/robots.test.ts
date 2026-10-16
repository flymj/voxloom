import { expect, test } from "bun:test";
import { featureHarness, flush, deferred, TestNode } from "./support/feature-harness.ts";
const modulePath = "./features/robots/index.ts";
const robot = { robotId: "r1", provider: "dingtalk_robot", createdAt: 0, updatedAt: 0, lastError: "", sendsLastMinute: 0, displayName: "Local label", aliases: ["Alias"], enabled: true, revision: 5, securityMode: "sign", credentialStatus: "ok", credentialGeneration: 2, ratePerMinute: 15, health: "unknown", blockedUntil: 0, bindingCount: 1 };
const binding = { bindingId: "b1", createdAt: 0, updatedAt: 0, robotId: "r1", agentId: "a1", enabled: true, revision: 6, confirmMode: "always", requesterHourlyQuota: 8, dailyCap: 70 };
const agents = [{ agentId: "a1", kind: "local", enabled: true, displayName: "Agent" }, { agentId: "a2", kind: "local", enabled: true, displayName: "Other" }];
function robotResponse(path: string, options: any) {
  const { expectedRevision, accessToken: _token, secret: _secret, keyword: _keyword, ...patch } = options.body;
  if (path === "/robot-bindings") return { binding: { ...binding, ...patch, revision: 1 }, impact: { agentId: patch.agentId, conversationCount: 3, autoBindingChannels: ["Future channel"], message: "All members" } };
  if (path.startsWith("/robot-bindings/")) return { ...binding, ...patch, revision: expectedRevision + (path.endsWith("/unbind") ? 0 : 1) };
  if (path.endsWith("/remove")) return { robotId: "r1", removed: true };
  return { ...robot, ...patch, revision: (expectedRevision ?? 0) + 1, credentialGeneration: path.endsWith("/rotate") ? 3 : 2 };
}
async function setup(write?: (path: string, options: any) => Promise<unknown>, extra: Record<string, unknown> = {}) {
  return featureHarness(modulePath, "createRobotsPage", async (path, options) => {
    if (options?.method) return write ? write(path, options) : robotResponse(path, options);
    if (extra[path] !== undefined) return typeof extra[path] === "function" ? (extra[path] as any)() : extra[path];
    if (path === "/robots") return [robot]; if (path === "/robots/r1") return { robot, bindings: [binding] };
    if (path === "/robot-bindings") return [binding];
    if (path === "/agents") return agents;
    if (path.startsWith("/robot-bindings/impact?agentId=")) return { agentId: path.split("=")[1], conversationCount: 3, autoBindingChannels: ["Future channel"], message: "All members" };
    throw Error("unexpected route " + path);
  });
}
type H = Awaited<ReturnType<typeof setup>>;
const writes = (h: { calls: Array<{ path: string; options?: any }> }) => h.calls.filter(c => c.options?.method);
const rowOf = (h: { page: any }, id = "r1") => (h.page.node.querySelectorAll("tr") as TestNode[]).find(r => r.dataset.rowId === id)!;
async function pick(h: { page: any }, id = "r1") { rowOf(h, id).click(); await flush(); }
const body = (h: H) => h.document.body.textContent as string;
const menu = async (h: H, label: string) => { (rowOf(h).querySelectorAll(".vl-row-menu")[0] as TestNode).click(); (rowOf(h).querySelectorAll(".vl-menu-item") as TestNode[]).find(n => n.textContent === label)!.click(); await flush(); };
const dialogButton = (h: H, label: string) => (h.document.body.querySelectorAll("dialog").at(-1)!.querySelectorAll("button") as TestNode[]).find(b => b.textContent === label)!;

test("the list shows 名称 · 目标 · 绑定的 Agent · 状态, with one primary action and no 4-button header", async () => {
  const h = await setup(); await h.page.refresh(); await flush();
  expect(h.page.node.querySelectorAll("th").map((n: TestNode) => n.textContent)).toEqual(["名称", "目标", "绑定的 Agent", "状态", ""]);
  const t = rowOf(h).textContent; expect(t).toContain("Local label"); expect(t).toContain("Alias"); expect(t).toContain("固定钉钉群"); expect(t).toContain("加签"); expect(t).toContain("Agent"); expect(t).toContain("未检查");
  expect(h.page.node.querySelectorAll(".vl-page-actions")[0]!.querySelectorAll("button").map((b: TestNode) => b.textContent)).toEqual(["⟳", "添加群机器人"]);
  expect(h.page.node.querySelectorAll("h1")[0]!.textContent).toBe("推送机器人"); expect(h.page.node.textContent).not.toContain("接受最新状态");
  expect(h.page.node.textContent).not.toContain("Agent 推送绑定"); expect(h.page.node.textContent).toContain("1 个机器人 · 1 个 Agent 绑定"); h.dispose();
});
test("status badges separate stopped, credential trouble, cooling down, unchecked and usable", async () => {
  const rows = [{ ...robot, robotId: "ok", health: "ready" }, { ...robot, robotId: "off", enabled: false }, { ...robot, robotId: "cred", credentialStatus: "missing" }, { ...robot, robotId: "cool", blockedUntil: Date.now() + 60_000 }, { ...robot, robotId: "susp", health: "suspended" }, { ...robot, robotId: "new" }];
  const h = await setup(undefined, { "/robots": rows, "/robot-bindings": [] }); await h.page.refresh(); await flush();
  for (const [id, label] of [["ok", "可用"], ["off", "已停用"], ["cred", "凭据需处理"], ["cool", "冷却中"], ["susp", "冷却中"], ["new", "未检查"]] as const) expect(rowOf(h, id).textContent).toContain(label);
  expect(rowOf(h, "new").textContent).toContain("—"); h.dispose();
});
test("an empty list explains robots in one sentence with one button; a failed read is not an empty list", async () => {
  const e = await setup(undefined, { "/robots": [], "/robot-bindings": [] }); await e.page.refresh(); await flush();
  expect(e.page.node.textContent).toContain("群机器人是固定钉钉群的 Webhook"); expect(e.page.node.querySelectorAll(".vl-empty")[0]!.querySelectorAll("button").map((b: TestNode) => b.textContent)).toEqual(["添加群机器人"]); e.dispose();
  const f = await setup(undefined, { "/robots": () => { throw Object.assign(new Error("Failed to fetch"), { status: 503, code: "request_failed" }); } }); await f.page.refresh(); await flush();
  expect(f.page.node.textContent).toContain("读取失败"); expect(f.page.node.textContent).not.toContain("还没有") ; expect(f.page.node.textContent).not.toContain("Failed to fetch"); expect(f.page.node.textContent).not.toContain("request_failed"); f.dispose();
});
test("the detail pane holds the former orphan 「Agent 推送绑定」 heading as a section of the robot", async () => {
  const h = await setup(); await h.page.refresh(); await pick(h);
  const detail = h.page.node.querySelectorAll(".vl-md-detail")[0]!; expect(detail.className).toContain("vl-scroll");
  expect(detail.textContent).toContain("Agent 推送绑定"); expect(detail.textContent).toContain("每次二次确认"); expect(detail.textContent).toContain("每人每小时 8 条"); expect(detail.textContent).toContain("每日 70 条");
  for (const label of ["编辑", "轮换凭据", "停用", "测试发送", "删除", "添加推送目标", "修改策略", "解绑"]) expect(detail.querySelectorAll("button").some((b: TestNode) => b.textContent === label)).toBe(true);
  h.dispose();
});
test("the row menu offers 测试发送, 编辑 and 删除", async () => {
  const h = await setup(); await h.page.refresh(); (rowOf(h).querySelectorAll(".vl-row-menu")[0] as TestNode).click();
  expect((rowOf(h).querySelectorAll(".vl-menu-item") as TestNode[]).map(n => n.textContent)).toEqual(["测试发送", "编辑", "删除"]); h.dispose();
});

for (const mode of ["sign", "keyword"]) test(mode + " creates write-only credentials in the drawer without test sends", async () => {
  const h = await setup(); expect(h.calls).toHaveLength(0); await h.page.refresh(); h.button("添加群机器人").click(); await flush();
  h.input("robot-securityMode", mode, "change"); h.input("robot-displayName", "New robot"); h.input("robot-accessToken", "webhook-token"); h.input("robot-" + (mode === "sign" ? "secret" : "keyword"), "key"); h.button("保存机器人").click(); await flush();
  expect(writes(h)[0]?.options.body).toEqual({ displayName: "New robot", aliases: [], ratePerMinute: 15, securityMode: mode, accessToken: "webhook-token", [mode === "sign" ? "secret" : "keyword"]: "key" }); expect(writes(h)).toHaveLength(1);
  expect(h.document.body.querySelectorAll(".vl-drawer")).toHaveLength(0); expect(body(h)).toContain("群机器人已添加"); h.dispose();
});
test("switching the security mode wipes credentials; failed validation wipes partial secrets", async () => {
  const h = await setup(); await h.page.refresh(); h.button("添加群机器人").click(); await flush();
  h.input("robot-displayName", "Keep"); h.input("robot-accessToken", "partial"); h.input("robot-securityMode", "keyword", "change");
  expect(h.byId("robot-accessToken").value).toBe(""); expect(h.byId("robot-displayName").value).toBe("Keep");
  h.input("robot-accessToken", "partial"); h.button("保存机器人").click(); await flush(); expect(writes(h)).toHaveLength(0); expect(h.byId("robot-accessToken").value).toBe(""); h.dispose();
});
test("one drawer adds a robot or a push target through a kind switch", async () => {
  const h = await setup(); await h.page.refresh(); h.button("添加群机器人").click(); await flush();
  expect(h.byId("robot-add-kind").options.map((o: TestNode) => o.value)).toEqual(["robot", "binding"]);
  h.input("robot-add-kind", "binding", "change");
  h.input("robot-binding-agentId", "a2", "change"); h.input("robot-binding-robotId", "r1", "change"); h.button("保存推送策略").click(); await flush(); h.button("确认 Agent 全部会话影响").click(); await flush();
  expect(writes(h)[0]?.options.body).toEqual({ agentId: "a2", robotId: "r1", confirmMode: "always", requesterHourlyQuota: 10, dailyCap: 100 });
  expect(h.document.body.querySelectorAll(".vl-drawer")).toHaveLength(0); h.dispose();
});
test("添加推送目标 in the detail preselects its robot", async () => {
  const h = await setup(); await h.page.refresh(); await pick(h); h.button("添加推送目标").click(); await flush();
  expect(h.byId("robot-add-kind").value).toBe("binding"); expect(h.byId("robot-binding-robotId").value).toBe("r1"); h.dispose();
});
test("edit, rotate, enable and remove use actual routes and complete credentials", async () => {
  const h = await setup(); await h.page.refresh(); await menu(h, "编辑"); expect(h.calls.some(c => c.path === "/robots/r1")).toBe(true);
  h.input("robot-displayName", "Edited"); h.input("robot-ratePerMinute", "12"); h.button("保存机器人").click(); await flush(); expect(writes(h)[0]?.options.body).toEqual({ expectedRevision: 5, displayName: "Edited", aliases: ["Alias"], ratePerMinute: 12 });
  await pick(h); h.button("轮换凭据").click(); await flush(); await flush(); h.button("保存凭据").click(); await flush(); expect(writes(h)).toHaveLength(1);
  h.input("robot-accessToken", "new-token"); h.input("robot-secret", "new-key"); h.button("保存凭据").click(); await flush(); expect(writes(h)[1]?.options.body).toEqual({ expectedRevision: 5, securityMode: "sign", accessToken: "new-token", secret: "new-key" });
  await pick(h); h.button("停用").click(); await flush(); h.button("确认停用").click(); await flush(); expect(writes(h)[2]?.options.body).toEqual({ expectedRevision: 5, enabled: false });
  await menu(h, "删除"); expect(body(h)).toContain("1 个 Agent 绑定"); h.button("确认删除").click(); await flush(); expect(writes(h)[3]?.path).toBe("/robots/r1/remove"); h.dispose();
});
test("binding policy reads complete Agent impact and always means every request confirmation", async () => {
  const h = await setup(); await h.page.refresh(); await pick(h); h.button("修改策略").click(); await flush();
  expect(h.byId("robot-binding-confirmMode").value).toBe("always"); expect(body(h)).toContain("每次二次确认");
  h.input("robot-binding-dailyCap", "80"); h.button("保存推送策略").click(); await flush(); expect(writes(h)).toHaveLength(0);
  expect(h.calls.some(c => c.path === "/robot-bindings/impact?agentId=a1")).toBe(true); expect(body(h)).toContain("Future channel");
  h.button("确认 Agent 全部会话影响").click(); await flush(); expect(writes(h)[0]?.options.body).toEqual({ expectedRevision: 6, confirmMode: "always", requesterHourlyQuota: 8, dailyCap: 80 });
  await pick(h); (h.page.node.querySelectorAll("button") as TestNode[]).find(b => b.textContent === "停用" && b.parentNode!.className.includes("vc-item-actions"))!.click(); await flush(); h.button("确认 Agent 全部会话影响").click(); await flush(); expect(writes(h)[1]?.options.body).toEqual({ expectedRevision: 6, enabled: false });
  await pick(h); h.button("解绑").click(); await flush(); h.button("确认 Agent 全部会话影响").click(); await flush(); expect(writes(h)[2]?.path).toBe("/robot-bindings/b1/unbind"); h.dispose();
});
for (const rejected of ["qca", "unsaved"] as const) test(`${rejected} Agent cannot form a robot binding`, async () => {
  const h = await setup(undefined, { "/robot-bindings": [], "/agents": [{ agentId: "a1", kind: "local", enabled: true, displayName: "Saved local" }, { agentId: "qca", kind: "qca", enabled: true, displayName: "Remote" }, { agentId: "disabled", kind: "local", enabled: false, displayName: "Disabled" }] });
  await h.page.refresh(); h.button("添加群机器人").click(); await flush(); h.input("robot-add-kind", "binding", "change");
  expect(h.byId("robot-binding-agentId").options.map((o: TestNode) => o.value)).toEqual(["", "a1"]); const before = h.calls.length;
  h.input("robot-binding-agentId", rejected === "qca" ? "qca" : "unsaved-draft", "change"); h.input("robot-binding-robotId", "r1", "change"); h.button("保存推送策略").click(); await flush();
  expect(h.calls).toHaveLength(before); expect(writes(h)).toHaveLength(0);
  h.input("robot-binding-agentId", "a1", "change"); h.input("robot-binding-robotId", "r1", "change"); h.button("保存推送策略").click(); await flush();
  expect(writes(h)).toHaveLength(0); h.button("确认 Agent 全部会话影响").click(); await flush(); expect(writes(h)).toHaveLength(1); expect(writes(h)[0]?.options.body.agentId).toBe("a1"); h.dispose();
});
for (const action of ["test", "remove", "binding-edit"] as const) for (const identity of ["account-change", "signed-out"] as const) test(`confirmation ${action} after ${identity} performs zero writes`, async () => {
  const h = await setup();
  try {
    await h.page.refresh(); await pick(h);
    if (action === "test") h.button("测试发送").click(); else if (action === "remove") h.button("删除").click();
    else { h.button("修改策略").click(); await flush(); h.input("robot-binding-dailyCap", "80"); h.button("保存推送策略").click(); }
    await flush();
    const confirm = dialogButton(h, action === "test" ? "确认真实发送并接受重复风险" : action === "remove" ? "确认删除" : "确认 Agent 全部会话影响");
    expect(writes(h)).toHaveLength(0); const before = h.calls.length;
    if (identity === "account-change") { h.context.session = { status: "ready", operator: false, busy: false, user: { userId: "different-account", username: "different", enabled: true } }; h.context.isCurrent = () => false; }
    else h.context.session = { status: "signed_out", operator: false, busy: false, user: null };
    confirm.click(); await flush(); expect(h.calls).toHaveLength(before); expect(writes(h)).toHaveLength(0); expect(h.notices).toEqual([]);
  } finally { h.dispose(); }
});

// --- test send ---
test("in-flight robot test: double clicks produce one POST", async () => {
  const wait = deferred<unknown>(), h = await setup(() => wait.promise);
  try {
    await h.page.refresh(); await pick(h); const send = h.button("测试发送"); send.click(); send.click(); await flush();
    expect(h.document.body.querySelectorAll("dialog")).toHaveLength(1); expect(writes(h)).toHaveLength(0);
    const confirm = dialogButton(h, "确认真实发送并接受重复风险"); confirm.click(); confirm.click(); await flush(); expect(h.page.isBusy()).toBe(true);
    send.click(); send.dispatch("click"); await flush();
    expect(writes(h)).toEqual([{ path: "/robots/r1/test", options: { method: "POST", body: { expectedRevision: 5, expectedSecretGeneration: 2 } } }]);
    wait.resolve({ robotId: "r1", outcome: "delivered", message: "delivered", robot }); await flush();
    expect(h.page.isBusy()).toBe(false); expect(writes(h)).toHaveLength(1);
  } finally { wait.resolve({ outcome: "outcome_unknown" }); h.dispose(); }
});
test("a test freezes the robot target; unknown is never success; every retry needs duplicate-risk consent", async () => {
  const h = await setup(async () => ({ outcome: "unknown", message: "https://bad?access_token=secret" })); await h.page.refresh();
  await menu(h, "测试发送"); expect(writes(h)).toHaveLength(0); expect(body(h)).toContain("本地名称不是可信群名");
  h.button("确认真实发送并接受重复风险").click(); await flush(); expect(writes(h)[0]).toEqual({ path: "/robots/r1/test", options: { method: "POST", body: { expectedRevision: 5, expectedSecretGeneration: 2 } } });
  expect(body(h)).toContain("可能已经送达"); expect(body(h)).not.toContain("access_token");
  await menu(h, "测试发送"); expect(body(h)).toContain("重复发送风险"); expect(writes(h)).toHaveLength(1); h.button("确认真实发送并接受重复风险").click(); await flush(); expect(writes(h)).toHaveLength(2); h.dispose();
});
test("a test receipt updates the returned robot's health and rate usage", async () => {
  const h = await setup(async () => ({ outcome: "delivered", robot: { ...robot, health: "ready", sendsLastMinute: 2 } })); await h.page.refresh(); await pick(h);
  h.button("测试发送").click(); await flush(); h.button("确认真实发送并接受重复风险").click(); await flush();
  expect(rowOf(h).textContent).toContain("可用"); expect(h.page.node.textContent).toContain("最近一分钟 2 条"); expect(body(h)).toContain("测试消息已送达"); h.dispose();
});
for (const [outcome, reason] of [["delivered", "已送达"], ["transient", "暂时失败"], ["throttled", "钉钉限流"], ["rate_limited", "每分钟限额"], ["blocked", "仍在冷却"], ["robot_rejected", "机器人被拒绝"], ["message_rejected", "消息被拒绝"], ["outcome_unknown", "可能已经送达"]] as const) test(`robot outcome matrix: ${outcome}`, async () => {
  const h = await setup(async () => ({ robotId: robot.robotId, outcome, message: "<b>detail</b> access_token=private-token", robot: { ...robot, lastError: "access_token=private-token" } })); await h.page.refresh();
  await menu(h, "测试发送"); dialogButton(h, "取消").click(); await flush(); expect(writes(h)).toHaveLength(0);
  await menu(h, "测试发送"); expect(body(h)).toContain("重复发送风险"); dialogButton(h, "确认真实发送并接受重复风险").click(); await flush();
  expect(writes(h)).toEqual([{ path: "/robots/r1/test", options: { method: "POST", body: { expectedRevision: 5, expectedSecretGeneration: 2 } } }]);
  const t = body(h); expect(t).toContain(reason); expect(t.includes("测试消息已送达")).toBe(outcome === "delivered"); if (outcome !== "delivered" && outcome !== "outcome_unknown") expect(t).toContain("未送达");
  expect(t).not.toContain("<b>detail</b>"); expect(t).not.toContain("private-token"); expect(h.document.body.querySelector("b")).toBeNull(); expect(writes(h)).toHaveLength(1); h.dispose();
});
test("Escape on the real-send authorization sends nothing", async () => {
  const h = await setup(); await h.page.refresh(); await menu(h, "测试发送");
  h.document.body.querySelectorAll("dialog").at(-1)!.dispatch("cancel"); await flush(); expect(writes(h)).toHaveLength(0); expect(h.page.isBusy()).toBe(false); h.dispose();
});
test("a test 409 is known not sent and surfaces the conflict bar", async () => {
  const h = await setup(async () => { throw { status: 409, code: "revision_conflict", message: "x" }; }); await h.page.refresh(); await pick(h); h.button("测试发送").click(); await flush(); h.button("确认真实发送并接受重复风险").click(); await flush();
  expect(body(h)).toContain("本次未发送"); expect(h.page.node.textContent).toContain("内容已在别处更新"); expect(body(h)).not.toContain("接受最新状态"); h.dispose();
});

// --- conflicts and errors ---
test("a 409 on a robot edit shows the conflict bar in the detail; 载入最新 reloads", async () => {
  let fail = true;
  const h = await setup(async (path, options) => { if (fail) throw { status: 409, code: "revision_conflict", message: "x" }; return robotResponse(path, options); });
  await h.page.refresh(); await pick(h); h.button("停用").click(); await flush(); h.button("确认停用").click(); await flush();
  expect(h.page.node.textContent).toContain("内容已在别处更新"); fail = false; const reads = h.calls.filter(c => c.path === "/robots").length;
  h.button("载入最新").click(); await flush(); expect(h.calls.filter(c => c.path === "/robots").length).toBe(reads + 1); expect(h.page.node.textContent).not.toContain("内容已在别处更新"); h.dispose();
});
test("查看差异 lists what changed on the robot", async () => {
  let changed = false;
  const h = await setup(async () => { changed = true; throw { status: 409, code: "revision_conflict" }; }, { "/robots": () => [changed ? { ...robot, displayName: "Renamed", revision: 6 } : robot] });
  await h.page.refresh(); await pick(h); h.button("停用").click(); await flush(); h.button("确认停用").click(); await flush();
  h.button("查看差异").click(); await flush(); expect(body(h)).toContain("名称：Local label → Renamed"); h.dispose();
});
test("failures are Chinese: no request_failed, no English exception text", async () => {
  const h = await setup(async () => { throw Object.assign(new Error("ECONNREFUSED 127.0.0.1:9"), { status: 500, code: "request_failed" }); });
  await h.page.refresh(); await pick(h); h.button("停用").click(); await flush(); h.button("确认停用").click(); await flush();
  expect(body(h)).toContain("操作失败，请重试"); expect(body(h)).not.toContain("request_failed"); expect(body(h)).not.toContain("ECONNREFUSED"); h.dispose();
});
test("HTTP uncertainty and only 'delivered' is success", async () => {
  const h = await setup(async () => { throw new Error("socket hang up"); }); await h.page.refresh(); await menu(h, "测试发送"); h.button("确认真实发送并接受重复风险").click(); await flush();
  expect(body(h)).toContain("结果未知，可能已经送达"); expect(body(h)).not.toContain("测试消息已送达"); expect(body(h)).not.toContain("socket"); h.dispose();
});
test("enabled-state, keyword rotation and intent policy keep their actual payloads", async () => {
  const h = await setup(undefined, { "/robots": [{ ...robot, securityMode: "keyword" }], "/robots/r1": { robot: { ...robot, securityMode: "keyword" }, bindings: [binding] } });
  await h.page.refresh(); await pick(h); h.button("轮换凭据").click(); await flush(); await flush();
  h.input("robot-accessToken", "t"); h.input("robot-keyword", "kw"); h.button("保存凭据").click(); await flush(); expect(writes(h)[0]?.options.body).toEqual({ expectedRevision: 5, securityMode: "keyword", accessToken: "t", keyword: "kw" });
  await pick(h); h.button("修改策略").click(); await flush(); h.input("robot-binding-confirmMode", "intent", "change"); h.button("保存推送策略").click(); await flush(); h.button("确认 Agent 全部会话影响").click(); await flush();
  expect(writes(h)[1]?.options.body).toMatchObject({ confirmMode: "intent", expectedRevision: 6 }); h.dispose();
});
test("a missing or mismatched impact never allows a policy write", async () => {
  const h = await setup(undefined, { "/robot-bindings/impact?agentId=a1": { agentId: "other", conversationCount: 1, autoBindingChannels: [], message: "x" } });
  await h.page.refresh(); await pick(h); h.button("修改策略").click(); await flush(); h.input("robot-binding-dailyCap", "80"); h.button("保存推送策略").click(); await flush(); expect(writes(h)).toHaveLength(0); h.dispose();
});
test("a read-only session and a disposed page cannot write", async () => {
  const ro = await setup(); ro.context.session = { status: "ready", operator: false, user: null }; await ro.page.refresh(); await pick(ro);
  expect(ro.button("停用").disabled).toBe(true); expect(ro.button("测试发送").disabled).toBe(true); ro.button("添加群机器人").click(); await flush(); expect(ro.document.body.querySelectorAll(".vl-drawer")).toHaveLength(0); ro.dispose();
  const h = await setup(); await h.page.refresh(); await pick(h); const old = h.button("停用"); h.dispose(); old.click(); await flush(); expect(writes(h)).toHaveLength(0);
});
test("a late read after disposal never paints", async () => {
  const wait = deferred<unknown>(); const h = await featureHarness(modulePath, "createRobotsPage", () => wait.promise);
  const loading = h.page.refresh(); h.dispose(); wait.resolve([robot]); await loading; expect(h.page.node.textContent).not.toContain("Local label");
});

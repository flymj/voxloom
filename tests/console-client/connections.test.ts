import { expect, test } from "bun:test";
import { featureHarness, flush, deferred, TestNode } from "./support/feature-harness.ts";
const modulePath = "./features/connections/index.ts";
const pzoneValidAddresses = ["https://plaza.example:8443", "https://plaza.example/@pzone", "http://127.0.0.1:8140"];
const pzoneInvalidAddresses = ["not a URL", "ftp://plaza.example", "https://@plaza.example", "https://user:private-token@plaza.example", "https://plaza.example?token=private-token", "https://plaza.example#private-token", "https://plaza.example?", "https://plaza.example#", "https://plaza.example/@pzone?", "https://plaza.example/@pzone#"];
const pzoneInvalidHandles = ["@scout", "SCOUT", "a", "contains space", "a".repeat(21)];
const channel = (provider = "dingtalk") => ({ connectionId: "c1", provider, displayName: "Connection", clientId: provider === "pzone" ? "https://gateway.example" : "app", robotCode: "bot", enabled: true, revision: 4, secretGeneration: 2, healthState: "ready", healthCheckedAt: 0, healthStale: false, defaultAgentId: null, streamingCardTemplateId: "qa", codingCardTemplateId: "code", streamingCardContentKey: "body", reactionEmoji: "processing" });
const agents = [{ agentId: "a1", displayName: "Local", kind: "local", enabled: true, revision: 3, knowloomKbs: [] }, { agentId: "remote", displayName: "Remote", kind: "qca", enabled: true }, { agentId: "disabled", displayName: "Disabled", kind: "local", enabled: false }];
const discovered = [{ provider: "dingtalk", connectionId: "c1", conversationId: "g1", displayName: "Group", conversationKind: "group", lastSeenAt: Date.now() - 5 * 60_000 }, { provider: "dingtalk", connectionId: "c1", conversationId: "g2", displayName: "Bound group", conversationKind: "group" }, { provider: "dingtalk", connectionId: "other", conversationId: "x", displayName: "Elsewhere", conversationKind: "group" }];
const boundInstallation = { installationId: "i2", provider: "dingtalk", connectionId: "c1", conversationId: "g2", state: "active", agentId: "a1" };
function connectionResponse(provider: string, path: string, options: any) {
  const { expectedRevision, clientSecret: _secret, ...patch } = options.body;
  return { ...channel(provider), ...patch, revision: (expectedRevision ?? 0) + 1, ...(path.endsWith("/disable") ? { enabled: false } : path.endsWith("/enable") ? { enabled: true } : {}) };
}
async function setup(provider = "dingtalk", write?: (path: string, options: any) => Promise<unknown>, extra: Record<string, unknown> = {}) {
  return featureHarness(modulePath, "createConnectionsPage", async (path, options) => {
    if (options?.method) return write ? write(path, options) : connectionResponse(provider, path, options);
    if (extra[path] !== undefined) return typeof extra[path] === "function" ? (extra[path] as any)() : extra[path];
    if (path === "/channels") return [channel(provider)];
    if (path === "/agents") return agents;
    if (path === "/conversations/discovered") return discovered;
    if (path === "/installations") return [boundInstallation];
    return [];
  });
}
type H = Awaited<ReturnType<typeof setup>>;
const writes = (h: { calls: Array<{ path: string; options?: any }> }) => h.calls.filter(c => c.options?.method);
const rowOf = (h: { page: any }, id: string) => (h.page.node.querySelectorAll("tr") as TestNode[]).find(r => r.dataset.rowId === id)!;
async function pick(h: { page: any }, id = "c1") { rowOf(h, id).click(); await flush(); }
const text = (h: { page: any }) => h.page.node.textContent as string;
const add = async (h: H) => { h.button("接入连接").click(); await flush(); };

for (const provider of ["dingtalk", "feishu", "workbench", "pzone"]) {
  test(provider + " creation in the drawer uses the actual channel schema and never sends", async () => {
    const h = await setup(provider); expect(h.calls).toHaveLength(0); await h.page.refresh();
    await add(h); h.input("connection-provider", provider, "change");
    h.input("connection-displayName", "New");
    if (provider !== "workbench") { h.input("connection-clientId", provider === "pzone" ? "https://gateway.example" : "appid"); h.input("connection-clientSecret", "new-secret"); }
    if (["pzone", "dingtalk"].includes(provider)) h.input("connection-robotCode", "bot");
    h.button("保存连接").click(); await flush();
    if (provider === "workbench") { expect(writes(h)).toHaveLength(0); expect(h.document.body.textContent).toContain("单例"); }
    else { expect(writes(h)[0]?.path).toBe("/channels"); expect(writes(h)[0]?.options.body).toEqual({ provider, displayName: "New", clientId: provider === "pzone" ? "https://gateway.example" : "appid", clientSecret: "new-secret", ...(provider === "feishu" ? {} : { robotCode: "bot" }) }); }
    expect(writes(h).some(c => c.path.endsWith("smoke"))).toBe(false); h.dispose();
  });
  test(provider + " patch from the detail form preserves hidden fields and empty secret", async () => {
    const h = await setup(provider); await h.page.refresh(); await pick(h);
    expect(h.byId("connection-clientSecret").value).toBe(""); h.input("connection-displayName", "Edited");
    h.button("保存连接").click(); await flush();
    expect(writes(h)[0]?.options.body).toEqual({ expectedRevision: 4, displayName: "Edited", clientId: channel(provider).clientId, ...(provider === "dingtalk" || provider === "pzone" ? { robotCode: "bot" } : {}), streamingCardTemplateId: "qa", codingCardTemplateId: "code", streamingCardContentKey: "body", reactionEmoji: "processing" });
    if (provider === "pzone") expect(h.document.body.textContent).not.toContain("问答卡片模板 ID"); h.dispose();
  });
}
test("a saved connection is selected and confirmed; the drawer closes", async () => {
  const h = await setup("dingtalk", async (path, options) => ({ ...connectionResponse("dingtalk", path, options), connectionId: "c9", displayName: "New" }), { "/channels": [channel("dingtalk")] });
  await h.page.refresh(); await add(h); h.input("connection-displayName", "New"); h.input("connection-clientId", "appid"); h.input("connection-clientSecret", "s"); h.input("connection-robotCode", "bot"); h.button("保存连接").click(); await flush();
  expect(writes(h)[0]!.path).toBe("/channels"); expect(h.document.body.querySelectorAll(".vl-drawer")).toHaveLength(0); expect(h.document.body.textContent).toContain("连接已接入"); h.dispose();
});
test("the add drawer shows the 填写 → 保存 stepper and stays on 填写 when the form is invalid", async () => {
  const h = await setup(); await h.page.refresh(); await add(h);
  const steps = h.document.body.querySelectorAll(".vl-step"); expect(steps.map((s: TestNode) => s.textContent)).toEqual(["填写", "保存"]); expect(steps[0]!.className).toContain("current");
  h.input("connection-displayName", "Draft"); h.button("保存连接").click(); await flush();
  expect(writes(h)).toHaveLength(0); expect(h.document.body.querySelectorAll(".vl-step")[0]!.className).toContain("current");
  h.dispose();
});
test("PZone create/edit DOM keeps provider labels, native URL input and write-only token", async () => {
  const h = await setup("pzone"); await h.page.refresh(); await add(h); h.input("connection-provider", "pzone", "change");
  for (const t of ["PZone 网关地址", "Bot Handle", "Bot Token", "无需卡片模板"]) expect(h.document.body.textContent).toContain(t);
  expect(h.byId("connection-clientId").type).toBe("url"); expect(h.byId("connection-clientId").value).toBe(""); expect(h.byId("connection-clientSecret").type).toBe("password"); expect(h.byId("connection-clientSecret").required).toBe(true);
  expect(h.document.body.querySelector("#connection-streamingCardTemplateId")).toBeNull(); expect(h.document.body.textContent).not.toContain("AppKey"); expect(h.document.body.textContent).not.toContain("Robot Code");
  h.dispose();
  const e = await setup("pzone"); await e.page.refresh(); await pick(e);
  expect(e.byId("connection-clientId").value).toBe("https://gateway.example"); expect(e.byId("connection-clientSecret").value).toBe(""); expect(e.byId("connection-clientSecret").required).toBe(false); expect(text(e)).toContain("留空保持现有凭据"); e.dispose();
});
for (const [index, address] of pzoneInvalidAddresses.entries()) test(`PZone malformed URL ${index} is rejected in the rendered form without a write`, async () => {
  const h = await setup("pzone"); await h.page.refresh(); await pick(h); h.input("connection-clientId", address); h.input("connection-robotCode", "scout_2"); h.input("connection-clientSecret", "private-token"); h.button("保存连接").click(); await flush();
  expect(writes(h)).toHaveLength(0); expect(h.page.isDirty()).toBe(true); expect(h.byId("connection-clientSecret").value).toBe(""); expect(text(h)).not.toContain("private-token"); h.dispose();
});
for (const [index, handle] of pzoneInvalidHandles.entries()) test(`PZone malformed handle ${index} is rejected before any request`, async () => {
  const h = await setup("pzone"); await h.page.refresh(); await pick(h); h.input("connection-clientId", "http://127.0.0.1:8140"); h.input("connection-robotCode", handle); h.button("保存连接").click(); await flush(); expect(writes(h)).toHaveLength(0); expect(text(h)).toContain("Bot Handle"); h.dispose();
});
for (const address of pzoneValidAddresses) test(`PZone valid URL remains accepted: ${address}`, async () => {
  const h = await setup("pzone"); await h.page.refresh(); await pick(h); h.input("connection-clientId", address); h.input("connection-robotCode", "scout_2"); h.button("保存连接").click(); await flush();
  expect(writes(h)[0]?.options.body).toMatchObject({ clientId: address, robotCode: "scout_2", streamingCardTemplateId: "qa", codingCardTemplateId: "code", streamingCardContentKey: "body", reactionEmoji: "processing" }); expect(writes(h)[0]?.options.body).not.toHaveProperty("clientSecret"); expect(h.page.isDirty()).toBe(false); h.dispose();
});
test("hostile PZone server data stays literal DOM data and never prefills its secret", async () => {
  const hostile = '\"><script>alert(1)</script>';
  const h = await setup("pzone", undefined, { "/channels": [{ ...channel("pzone"), clientId: hostile, displayName: hostile, clientSecret: "must-not-prefill" }] });
  await h.page.refresh(); await pick(h); expect(h.byId("connection-clientId").value).toBe(hostile); expect(h.byId("connection-displayName").value).toBe(hostile); expect(h.document.body.querySelector("script")).toBeNull(); expect(h.byId("connection-clientSecret").value).toBe(""); expect(text(h)).not.toContain("must-not-prefill"); h.button("保存连接").click(); await flush(); expect(writes(h)).toHaveLength(0); h.dispose();
});
test("presentation edits preserve hidden PZone values while replacing only an entered token", async () => {
  const h = await setup("pzone"); await h.page.refresh(); await pick(h); h.input("connection-displayName", "Renamed"); h.input("connection-clientSecret", "new-test-token"); h.button("保存连接").click(); await flush();
  expect(writes(h)[0]?.options.body).toEqual({ expectedRevision: 4, displayName: "Renamed", clientId: "https://gateway.example", robotCode: "bot", clientSecret: "new-test-token", streamingCardTemplateId: "qa", codingCardTemplateId: "code", streamingCardContentKey: "body", reactionEmoji: "processing" }); expect(h.page.isDirty()).toBe(false); h.dispose();
});

// --- list and detail ---
test("the list shows 连接 · 渠道 · 状态 · 默认 Agent · 会话数 with Chinese status badges", async () => {
  const rows = [{ ...channel(), defaultAgentId: "a1" }, { ...channel("feishu"), connectionId: "c2", displayName: "Off", enabled: false }, { ...channel(), connectionId: "c3", displayName: "Stale", healthStale: true }, { ...channel(), connectionId: "c4", displayName: "Connecting", healthState: "connecting" }, { ...channel(), connectionId: "c5", displayName: "Bad", healthState: "degraded" }];
  const h = await setup("dingtalk", undefined, { "/channels": rows }); await h.page.refresh(); await flush();
  expect(h.page.node.querySelectorAll("th").map((n: TestNode) => n.textContent)).toEqual(["连接", "渠道", "状态", "默认 Agent", "会话数", ""]);
  expect(rowOf(h, "c1").textContent).toContain("钉钉"); expect(rowOf(h, "c1").textContent).toContain("已连接"); expect(rowOf(h, "c1").textContent).toContain("Local"); expect(rowOf(h, "c1").textContent).toContain("2");
  expect(rowOf(h, "c2").textContent).toContain("飞书"); expect(rowOf(h, "c2").textContent).toContain("已停用"); expect(rowOf(h, "c2").textContent).toContain("未设置");
  expect(rowOf(h, "c3").textContent).toContain("状态过期"); expect(rowOf(h, "c4").textContent).toContain("连接中"); expect(rowOf(h, "c5").textContent).toContain("连接异常");
  expect(text(h)).toContain("5 个连接 · 4 已启用"); expect(text(h)).not.toContain("stale"); expect(text(h)).not.toContain("接受最新状态");
  expect(h.page.node.querySelectorAll(".vl-page-actions")[0]!.querySelectorAll("button").map((b: TestNode) => b.textContent)).toEqual(["⟳", "接入连接"]); h.dispose();
});
test("an empty list explains connections in one sentence with one button; a failed read is not an empty list", async () => {
  const e = await setup("dingtalk", undefined, { "/channels": [] }); await e.page.refresh(); await flush();
  expect(text(e)).toContain("连接让钉钉、飞书等渠道的消息进入 VoxLoom"); expect(e.page.node.querySelectorAll(".vl-empty")[0]!.querySelectorAll("button").map((b: TestNode) => b.textContent)).toEqual(["接入连接"]);
  e.page.node.querySelectorAll(".vl-empty")[0]!.querySelectorAll("button")[0]!.click(); await flush(); expect(e.document.body.querySelectorAll(".vl-drawer")).toHaveLength(1); e.dispose();
  const f = await setup("dingtalk", undefined, { "/channels": () => { throw Object.assign(new Error("Failed to fetch"), { status: 0 }); } }); await f.page.refresh(); await flush();
  expect(text(f)).toContain("读取失败"); expect(text(f)).toContain("操作失败，请重试"); expect(text(f)).not.toContain("Failed to fetch"); expect(text(f)).not.toContain("连接让钉钉"); f.dispose();
});
test("the detail pane shows the settings form, default Agent and the discovered sessions of this connection only", async () => {
  const h = await setup(); await h.page.refresh(); await pick(h);
  const heads = h.page.node.querySelectorAll(".vl-fold-head").map((n: TestNode) => n.textContent); for (const t of ["连接设置", "默认 Agent", "已发现的会话"]) expect(heads.some((x: string) => x.includes(t))).toBe(true);
  expect(text(h)).toContain("Group"); expect(text(h)).toContain("Bound group"); expect(text(h)).not.toContain("Elsewhere");
  expect(text(h)).toContain("待绑定"); expect(text(h)).toContain("已绑定"); expect(text(h)).toContain("5 分钟前");
  expect(h.page.node.querySelectorAll(".vl-md-detail")[0]!.className).toContain("vl-scroll"); expect(text(h)).not.toContain("实例"); h.dispose();
});
test("a discovered session offers 绑定, which opens the shared binding drawer preselected to it", async () => {
  const h = await setup("dingtalk", undefined, { "/coding-workspaces": [], "/knowloom/kbs": { kbs: [] } }); await h.page.refresh(); await pick(h);
  h.button("绑定").click(); await flush(); await flush();
  expect(h.document.body.querySelectorAll(".vl-drawer")).toHaveLength(1); expect(h.byId("installation-connectionId").value).toBe("c1"); expect(h.byId("installation-conversationId").value).toBe("g1");
  h.dispose();
});
test("default Agent is separate, facade-only; enable/disable use CAS", async () => {
  const h = await setup(); await h.page.refresh(); await pick(h);
  expect(h.byId("connection-defaultAgentId").options.map((o: TestNode) => o.value)).toEqual(["", "a1"]);
  h.button("保存默认 Agent").click(); await flush(); expect(writes(h)).toHaveLength(0);
  h.input("connection-defaultAgentId", "a1", "change"); h.button("保存默认 Agent").click(); await flush();
  expect(writes(h)[0]?.path).toBe("/channels/c1/default-agent"); expect(writes(h)[0]?.options.body).toEqual({ expectedRevision: 4, defaultAgentId: "a1" });
  h.button("停用").click(); await flush(); expect(writes(h)[1]).toEqual({ path: "/channels/c1/disable", options: { method: "POST", body: { expectedRevision: 4 } } }); h.dispose();
});
test("the default-agent and enable receipts must confirm the requested change", async () => {
  const h = await setup("dingtalk", async () => ({ ...channel(), revision: 5 })); await h.page.refresh(); await pick(h);
  h.input("connection-defaultAgentId", "a1", "change"); h.button("保存默认 Agent").click(); await flush();
  expect(writes(h)).toHaveLength(1); expect(h.document.body.textContent).toContain("回执不完整或不匹配"); h.dispose();
});
test("row menu offers 编辑, 启用/停用, 发送测试 and 删除; non-chat providers have no test", async () => {
  const h = await setup(); await h.page.refresh(); (rowOf(h, "c1").querySelectorAll(".vl-row-menu")[0] as TestNode).click();
  expect((rowOf(h, "c1").querySelectorAll(".vl-menu-item") as TestNode[]).map(n => n.textContent)).toEqual(["编辑", "停用", "发送测试", "删除"]); h.dispose();
  const w = await setup("workbench"); await w.page.refresh(); (rowOf(w, "c1").querySelectorAll(".vl-row-menu")[0] as TestNode).click();
  expect((rowOf(w, "c1").querySelectorAll(".vl-menu-item") as TestNode[]).map(n => n.textContent)).toEqual(["编辑", "停用", "删除"]); w.dispose();
});

// --- conflicts, drafts, errors ---
test("a 409 on the settings form shows the conflict bar, keeps the draft, and 载入最新 reloads", async () => {
  let fail = true;
  const h = await setup("dingtalk", async (path, options) => { if (fail) throw { status: 409, code: "revision_conflict", message: "x" }; return connectionResponse("dingtalk", path, options); });
  await h.page.refresh(); await pick(h); h.input("connection-displayName", "Draft"); h.input("connection-clientSecret", "private"); h.button("保存连接").click(); await flush();
  expect(text(h)).toContain("内容已在别处更新"); expect(h.document.body.textContent).not.toContain("接受最新状态");
  expect(h.byId("connection-clientSecret").value).toBe(""); expect(h.byId("connection-displayName").value).toBe("Draft"); expect(h.page.isDirty()).toBe(true);
  fail = false; h.button("载入最新").click(); await flush(); expect(h.byId("connection-displayName").value).toBe("Connection"); expect(text(h)).not.toContain("内容已在别处更新"); expect(h.page.isDirty()).toBe(false); h.dispose();
});
test("查看差异 compares the visible settings with the latest read", async () => {
  let changed = false;
  const h = await setup("dingtalk", async () => { changed = true; throw { status: 409, code: "revision_conflict" }; }, { "/channels": () => [changed ? { ...channel(), displayName: "Renamed elsewhere", revision: 5 } : channel()] });
  await h.page.refresh(); await pick(h); h.input("connection-displayName", "Draft"); h.button("保存连接").click(); await flush();
  h.button("查看差异").click(); await flush(); expect(h.document.body.textContent).toContain("名称：Connection → Renamed elsewhere"); h.dispose();
});
test("401 keeps the dirty draft and clears the secret; nothing is replayed", async () => {
  const h = await setup("pzone", async () => { throw { status: 401, code: "unauthorized", message: "x" }; }); await h.page.refresh(); await pick(h);
  h.input("connection-displayName", "draft"); h.input("connection-clientSecret", "private"); h.button("保存连接").click(); await flush();
  expect(h.byId("connection-clientSecret").value).toBe(""); expect(h.page.isDirty()).toBe(true); await h.page.refresh(); expect(writes(h)).toHaveLength(1); expect(h.byId("connection-displayName").value).toBe("draft"); h.dispose();
});
for (const result of [{}, { ...channel(), revision: 5, connectionId: "wrong" }, { ...channel(), revision: 4 }, { ...channel(), revision: 5, enabled: undefined }]) test("an invalid successful channel response keeps the draft and clears the secret " + JSON.stringify(result), async () => {
  const h = await setup("dingtalk", async () => Object.keys(result).length ? { ...result, displayName: "Draft" } : result); await h.page.refresh(); await pick(h); h.input("connection-displayName", "Draft"); h.input("connection-clientSecret", "private"); h.button("保存连接").click(); await flush();
  expect(h.page.isDirty()).toBe(true); expect(h.byId("connection-displayName").value).toBe("Draft"); expect(h.byId("connection-clientSecret").value).toBe(""); expect(writes(h)).toHaveLength(1); h.dispose();
});
test("a dirty settings form asks before another connection is selected", async () => {
  const h = await setup("dingtalk", undefined, { "/channels": [channel(), { ...channel(), connectionId: "c2", displayName: "Second" }] }); await h.page.refresh(); await pick(h); h.input("connection-displayName", "Draft");
  await pick(h, "c2"); expect(h.document.body.textContent).toContain("有未保存的更改"); h.button("继续编辑").click(); await flush(); expect(h.byId("connection-displayName").value).toBe("Draft");
  await pick(h, "c2"); h.button("放弃并离开").click(); await flush(); expect(h.byId("connection-displayName").value).toBe("Second"); h.dispose();
});
test("the page leave guard follows the settings draft; disposal and detached controls are safe", async () => {
  const h = await setup(); await h.page.refresh(); await pick(h); const old = h.button("停用");
  h.input("connection-clientSecret", "private"); const leaving = h.page.beforeLeave(); await flush(); h.button("继续编辑").click(); expect(await leaving).toBe(false);
  const save = h.button("保存连接"), secret = h.byId("connection-clientSecret");
  h.dispose(); old.click(); save.click(); await flush(); expect(writes(h)).toHaveLength(0); expect(secret.value).toBe("");
});
test("a late read cannot publish after the account changed", async () => {
  const wait = deferred<unknown>(); const h = await featureHarness(modulePath, "createConnectionsPage", () => wait.promise);
  const refresh = h.page.refresh(); h.dispose(); wait.resolve([channel()]); await refresh; expect(h.page.node.textContent).not.toContain("Connection");
});
test("a read-only session cannot mutate", async () => {
  const h = await setup(); h.context.session = { status: "ready", operator: false, user: null }; await h.page.refresh(); await pick(h);
  const actions = h.page.node.querySelectorAll("button").filter((b: TestNode) => ["接入连接", "停用", "发送测试", "删除", "保存默认 Agent", "绑定"].includes(b.textContent));
  expect(actions.length).toBeGreaterThan(3); expect(actions.filter((b: TestNode) => b.textContent !== "接入连接").every((b: TestNode) => b.disabled)).toBe(true);
  h.button("接入连接").click(); await flush(); expect(h.document.body.querySelectorAll(".vl-drawer")).toHaveLength(0); h.dispose();
});

// --- delete ---
test("delete is blocked while sessions are bound, otherwise confirmed with the revision and refreshed", async () => {
  const h = await setup("dingtalk", async () => ({ deleted: true, connectionId: "c1" })); await h.page.refresh(); await pick(h);
  h.button("删除").click(); await flush(); expect(writes(h)).toHaveLength(0); expect(h.document.body.textContent).toContain("仍有 1 个已绑定的会话"); expect(h.document.body.textContent).toContain("请先在「会话」页解绑");
  h.dispose();
  const free = await setup("dingtalk", async () => ({ deleted: true, connectionId: "c1" }), { "/installations": [] }); await free.page.refresh(); await pick(free);
  free.button("删除").click(); await flush(); expect(free.document.body.textContent).toContain("清除 2 个已发现会话"); expect(writes(free)).toHaveLength(0);
  free.button("确认删除").click(); await flush(); expect(writes(free)[0]).toEqual({ path: "/channels/c1", options: { method: "DELETE", body: { expectedRevision: 4 } } }); expect(free.document.body.textContent).toContain("已删除连接"); free.dispose();
});
test("a channel_bound rejection is explained in Chinese", async () => {
  const h = await setup("dingtalk", async () => { throw { status: 409, code: "channel_bound", message: "x" }; }, { "/installations": [] }); await h.page.refresh(); await pick(h);
  h.button("删除").click(); await flush(); h.button("确认删除").click(); await flush(); expect(h.document.body.textContent).toContain("该连接仍有已绑定的会话"); h.dispose();
});

// --- send test ---
test("Feishu smoke requires an exclusive target, consent, and handles uncertainty without leaking details", async () => {
  const h = await setup("feishu", async () => { throw Error("https://secret.example?token=private"); }); await h.page.refresh(); await pick(h);
  h.button("发送测试").click(); await flush(); expect(h.document.body.textContent).toContain("Open ID");
  h.input("connection-conversationId", "g1", "change"); h.input("connection-userId", "ou_user"); h.button("授权发送测试").click(); await flush(); expect(writes(h)).toHaveLength(0);
  h.input("connection-conversationId", "", "change"); h.button("授权发送测试").click(); await flush(); expect(writes(h)).toHaveLength(0);
  h.button("确认真实发送并接受重复风险").click(); await flush(); expect(writes(h)[0]?.options.body).toEqual({ conversationId: null, userId: "ou_user", expectedRevision: 4, expectedSecretGeneration: 2 });
  expect(h.document.body.textContent).toContain("可能已经送达"); expect(h.document.body.textContent).not.toContain("secret.example"); h.dispose();
});
test("a successful smoke is announced once and never sent again automatically", async () => {
  const h = await setup("feishu", async () => ({ ok: true, via: "card", providerMessageId: "provider-message-id" }));
  await h.page.refresh(); await pick(h); h.button("发送测试").click(); await flush(); h.input("connection-userId", "ou_user"); h.button("授权发送测试").click(); await flush(); h.button("确认真实发送并接受重复风险").click(); await flush();
  expect(h.document.body.textContent).toContain("测试消息已送达"); expect(writes(h)).toHaveLength(1); expect(h.document.body.querySelectorAll(".vl-drawer")).toHaveLength(0); h.dispose();
});
test("a DingTalk group smoke posts the chosen discovered group", async () => {
  const h = await setup(); await h.page.refresh(); await pick(h); h.button("发送测试").click(); await flush(); h.input("connection-conversationId", "g1", "change"); h.button("授权发送测试").click(); await flush(); h.button("确认真实发送并接受重复风险").click(); await flush();
  expect(writes(h)[0]?.options.body).toEqual({ conversationId: "g1", userId: null, expectedRevision: 4, expectedSecretGeneration: 2 }); h.dispose();
});
test("smoke consent cannot authorize a now-read-only session; declining sends nothing", async () => {
  const h = await setup(); await h.page.refresh(); await pick(h); h.button("发送测试").click(); await flush(); h.input("connection-userId", "user"); h.button("授权发送测试").click(); await flush();
  h.context.session = { status: "ready", operator: false, user: null }; h.button("确认真实发送并接受重复风险").click(); await flush(); expect(writes(h)).toHaveLength(0); h.dispose();
  const d = await setup(); await d.page.refresh(); await pick(d); d.button("发送测试").click(); await flush(); d.input("connection-userId", "user"); d.button("授权发送测试").click(); await flush(); (d.document.body.querySelectorAll("dialog").at(-1)!.querySelectorAll("button") as TestNode[]).find(b => b.textContent === "取消")!.click(); await flush();
  expect(writes(d)).toHaveLength(0); expect(d.document.body.textContent).toContain("已取消"); d.dispose();
});
test("every smoke confirmation names the duplicate-send risk", async () => {
  for (let mount = 0; mount < 2; mount++) {
    const h = await setup("dingtalk", async () => { throw Error("network"); }); await h.page.refresh(); await pick(h); h.button("发送测试").click(); await flush(); h.input("connection-userId", "user"); h.button("授权发送测试").click(); await flush();
    expect(h.document.body.textContent).toContain("之前结果未知"); expect(h.document.body.textContent).toContain("重复发送风险"); h.button("确认真实发送并接受重复风险").click(); await flush(); expect(writes(h)).toHaveLength(1); h.dispose();
  }
});
test("a smoke 409 is known not sent and surfaces the conflict bar", async () => {
  const h = await setup("feishu", async () => { throw { status: 409, code: "revision_conflict", message: "x" }; }); await h.page.refresh(); await pick(h); h.button("发送测试").click(); await flush(); h.input("connection-userId", "ou_user"); h.button("授权发送测试").click(); await flush(); h.button("确认真实发送并接受重复风险").click(); await flush();
  expect(writes(h)[0]?.options.body).toMatchObject({ expectedRevision: 4, expectedSecretGeneration: 2 }); expect(h.document.body.textContent).toContain("本次未发送"); expect(h.document.body.textContent).not.toContain("可能已经送达"); expect(text(h)).toContain("内容已在别处更新"); h.dispose();
});
test("the smoke drawer asks before discarding a typed target and never offers save-and-leave", async () => {
  const h = await setup(); await h.page.refresh(); await pick(h); h.button("发送测试").click(); await flush(); h.input("connection-userId", "user");
  const leaving = h.page.beforeLeave(); await flush(); expect(h.document.body.textContent).not.toContain("保存并离开"); h.button("继续编辑").click(); await flush(); expect(await leaving).toBe(false); expect(writes(h)).toHaveLength(0); h.dispose();
});

test("service-contract fixture rejects stale smoke CAS before its injected transport", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs"), { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const { AdminService } = await import("../../src/admin/admin-service.ts"), { Registry } = await import("../../src/storage/registry.ts"), { CredentialStore } = await import("../../src/secrets/credential-store.ts"), { WorkspaceManager } = await import("../../src/workspaces/workspace-manager.ts"), { resolvePaths } = await import("../../src/config/paths.ts");
  const root = mkdtempSync(join(tmpdir(), "vox-connections-contract-")), paths = resolvePaths(root), registry = Registry.open(paths.registryDb), workspaces = new WorkspaceManager(paths.workspacesDir);
  let deliveries = 0;
  const admin = new AdminService({ registry, workspaces, credentials: CredentialStore.open(paths.credentialsFile), dingTalkSmoke: async input => { deliveries++; return { ok: true, via: "card", providerMessageId: "fixture-delivery", target: input.target, message: { text: "fixture", format: "text" } }; } });
  let h: Awaited<ReturnType<typeof featureHarness>> | undefined;
  try {
    for (const address of pzoneInvalidAddresses) {
      const before = admin.listChannels().length;
      let error: unknown;
      try { admin.createChannel({ provider: "pzone", displayName: "Rejected fixture", clientId: address, robotCode: "scout_2", clientSecret: "private-token" }); } catch (failure) { error = failure; }
      expect(error).toBeInstanceOf(Error); expect(String(error)).not.toContain("private-token"); expect(admin.listChannels()).toHaveLength(before);
    }
    for (const [index, address] of pzoneValidAddresses.entries()) {
      const fixture = admin.createChannel({ provider: "pzone", displayName: "PZone fixture " + index, clientId: address, robotCode: "scout_" + index, clientSecret: "not-a-real-token" });
      expect(fixture.clientId).toBe(address); expect(fixture).not.toHaveProperty("clientSecret");
    }
    const connection = admin.createChannel({ provider: "dingtalk", displayName: "Fixture", clientId: "fixture-app", robotCode: "fixture-bot", clientSecret: "not-a-real-secret" });
    const { parseConnectionMutation } = await import("../../src/admin/console/client/features/connections/model.ts");
    expect(parseConnectionMutation(connection, { provider: "dingtalk", fields: { displayName: "Fixture" } }).connectionId).toBe(connection.connectionId);
    h = await featureHarness(modulePath, "createConnectionsPage", async (path, options) => {
      if (!options?.method) return path === "/channels" ? admin.listChannels() : [];
      expect(options.body.expectedRevision).toBeNumber(); expect(options.body.expectedSecretGeneration).toBeNumber();
      try { return await admin.smokeTestChannel({ ...options.body, connectionId: connection.connectionId }); } catch (error) { if (error instanceof Error && error.message.includes("revision conflict")) throw { status: 409 }; throw error; }
    });
    await h.page.refresh(); await pick(h, connection.connectionId); h.button("发送测试").click(); await flush(); h.input("connection-userId", "fixture-user"); h.button("授权发送测试").click(); await flush();
    const updated = admin.configureChannel({ connectionId: connection.connectionId, expectedRevision: connection.revision, displayName: "Changed", streamingCardTemplateId: null, codingCardTemplateId: null, streamingCardContentKey: "content", reactionEmoji: null });
    h.button("确认真实发送并接受重复风险").click(); await flush(); expect(deliveries).toBe(0); expect(h.document.body.textContent).toContain("本次未发送"); expect(h.page.node.textContent).toContain("内容已在别处更新");
    h.button("载入最新").click(); await flush(); h.button("发送测试").click(); await flush(); h.input("connection-userId", "fixture-user"); h.button("授权发送测试").click(); await flush(); h.button("确认真实发送并接受重复风险").click(); await flush();
    expect(deliveries).toBe(1); expect(writes(h)[1]?.options.body).toMatchObject({ expectedRevision: updated.revision, expectedSecretGeneration: updated.secretGeneration });
    expect(parseConnectionMutation(updated, { provider: "dingtalk", connectionId: connection.connectionId, revision: connection.revision, fields: { displayName: "Changed" } }).revision).toBe(updated.revision);
    const agent = admin.createAgent({ displayName: "Fixture Agent", modelId: "fixture:model" });
    const assigned = admin.setChannelDefaultAgent({ connectionId: connection.connectionId, expectedRevision: updated.revision, defaultAgentId: agent.agentId });
    expect(parseConnectionMutation(assigned, { provider: "dingtalk", connectionId: connection.connectionId, revision: updated.revision, fields: { defaultAgentId: agent.agentId } }).defaultAgentId).toBe(agent.agentId);
  } finally { h?.dispose(); workspaces.close(); registry.close(); rmSync(root, { recursive: true, force: true }); }
});

import { afterEach, expect, test } from "bun:test";
import { ApiError } from "../../src/admin/console/client/core/errors.ts";
import { featureHarness, flush, deferred, setHarnessFeatures, TestNode } from "./support/feature-harness.ts";
const modulePath = "./features/installations/index.ts";
/** Operator fixtures exercise platform sessions; account fixtures exercise their own tenant sessions. */
const operatorHarness = (exportName: string, request: (path: string, options?: any) => Promise<unknown>) => featureHarness(modulePath, exportName, request, true);
const installation = { installationId: "i1", workspaceId: "workspace-i1", provider: "dingtalk", connectionId: "c1", conversationId: "g1", agentId: "a1", state: "active", enabled: true, revision: 7, agentRevisionPolicy: "follow_latest", pinnedAgentRevision: null, dreamTimeOverride: null, replyMode: "mention_only", taskMode: "conversation", webAccess: "inherit" };
const KEY = JSON.stringify(["c1", "g1"]), NEW_KEY = JSON.stringify(["c2", "g2"]);
function installationResponse(path: string, options: any, current: any = installation) {
  const { expectedRevision, enabled: _enabled, ...patch } = options.body;
  const state = path.endsWith("/pause") ? "paused" : path.endsWith("/unbind") ? "unbound_retained" : path.endsWith("/resume") || path.endsWith("/rebind") || path.endsWith("/bind") ? "active" : current.state;
  return { ...current, ...patch, revision: (expectedRevision ?? 0) + 1, state, enabled: state === "active", webAccess: path.endsWith("/web-access") ? options.body.webAccess : current.webAccess };
}
const channels = [{ connectionId: "c1", provider: "dingtalk", displayName: "钉钉主连接" }, { connectionId: "c2", provider: "feishu", displayName: "飞书测试" }];
const agentsList = [{ agentId: "a1", displayName: "Agent", enabled: true, kind: "local", revision: 9, knowloomKbs: ["kb1"] }, { agentId: "a2", displayName: "Other", enabled: true, kind: "local", revision: 3, knowloomKbs: [] }];
async function setup(write?: (path: string, options: any) => Promise<unknown>, extra: Record<string, unknown> = {}, operator = true, userEnabled = true) {
  return featureHarness(modulePath, "createInstallationsPage", async (path, options) => {
    if (options?.method) return write ? write(path, options) : installationResponse(path, options);
    if (extra[path] !== undefined) return typeof extra[path] === "function" ? (extra[path] as any)() : extra[path];
    if (path === "/installations") return [installation, { ...installation, installationId: "chat", provider: "chat" }];
    if (path === "/conversations/discovered") return [{ provider: "dingtalk", connectionId: "c1", conversationId: "g1", displayName: "Existing" }, { provider: "feishu", connectionId: "c2", conversationId: "g2", displayName: "New" }];
    if (path === "/agents") return agentsList;
    if (path === "/channels") return channels;
    if (path === "/knowloom/kbs") return { markdown: "", kbs: [{ kbId: "kb1", name: "One", queryable: true }, { kbId: "kb2", name: "Two", queryable: false }] };
    if (path.endsWith("/knowledge")) return { installationId: "i1", dynamicCandidates: [], staticBundles: [] };
    if (path.endsWith("/dream-journal")) return { installationId: "i1", dreamState: { lastDreamDay: "2026-09-28", cursorRecordedAt: 123, cursorMessageId: "cursor-message" }, journal: [{ dreamId: "d1", dreamDay: "2026-09-28", rangeStartAt: 1, rangeEndAt: 2, status: "completed", summary: "Summary", errorText: "", entryCount: 3, messageCount: 4, chunkCount: 2, runtimeRunIds: ["all-fields"], createdAt: 3 }] };
    throw new Error("Unexpected " + path);
  }, operator, [], "user_test", userEnabled);
}
type H = Awaited<ReturnType<typeof setup>>;
const writes = (h: { calls: Array<{ path: string; options?: any }> }) => h.calls.filter(c => c.options?.method);
const rowOf = (h: H, key: string) => h.page.node.querySelectorAll("tr").find((r: TestNode) => r.dataset.rowId === key)!;
async function pick(h: { page: any }, key = KEY) { (h.page.node.querySelectorAll("tr") as TestNode[]).find(r => r.dataset.rowId === key)!.click(); await flush(); }
async function openFold(h: { page: any }, title: string) {
  const head = (h.page.node.querySelectorAll(".vl-fold-head") as TestNode[]).find(n => n.textContent.includes(title));
  if (head && !(head.parentNode as TestNode).className.includes("open")) { head.click(); await flush(); }
}
const menu = async (h: H, key: string, label: string) => { (rowOf(h, key).querySelectorAll(".vl-row-menu")[0] as TestNode).click(); (rowOf(h, key).querySelectorAll(".vl-menu-item") as TestNode[]).find(n => n.textContent === label)!.click(); await flush(); };
const bindingDrawerOpen = async (h: H) => { h.button("绑定新会话").click(); await flush(); };
async function newBinding(h: H) { await bindingDrawerOpen(h); h.input("installation-connectionId", "c2", "change"); h.input("installation-conversationId", "g2", "change"); h.input("installation-agentId", "a1", "change"); }
const text = (h: H) => h.page.node.textContent as string;

test("the list shows the five columns, Chinese status badges, sharing badges and counts; chat sessions stay out", async () => {
  const paused = { ...installation, installationId: "i3", connectionId: "c1", conversationId: "g3", state: "paused", groupShareMode: "mcp", sharedMcp: [{ serverId: "s", tools: ["t"], status: "active" }] };
  const retained = { ...installation, installationId: "i4", connectionId: "c1", conversationId: "g4", state: "unbound_retained" };
  const h = await setup(undefined, {
    "/installations": [{ ...installation, groupShareMode: "account" }, paused, retained, { ...installation, installationId: "chat", provider: "chat", conversationId: "cc" }],
    "/conversations/discovered": [{ provider: "dingtalk", connectionId: "c1", conversationId: "g1", displayName: "Existing" }, { provider: "feishu", connectionId: "c2", conversationId: "g2", displayName: "New" }, { provider: "chat", connectionId: "chat", conversationId: "cc", displayName: "Excluded chat" }],
  });
  await h.page.refresh(); await flush();
  const heads = h.page.node.querySelectorAll("th").map((n: TestNode) => n.textContent);
  expect(heads).toEqual(["会话", "渠道 / 连接", "Agent", "状态", "共享", ""]);
  expect(text(h)).toContain("4 个会话 · 1 已绑定 · 1 已暂停 · 1 待绑定");
  expect(rowOf(h, KEY).textContent).toContain("已绑定"); expect(rowOf(h, KEY).textContent).toContain("钉钉主连接"); expect(rowOf(h, KEY).textContent).toContain("账号能力");
  expect(rowOf(h, KEY).textContent).toContain("Agent");
  // g1 is bound and discovered; g3 is bound but not discovered any more.
  expect(rowOf(h, JSON.stringify(["c1", "g3"])).textContent).toContain("已暂停"); expect(rowOf(h, JSON.stringify(["c1", "g3"])).textContent).toContain("未发现"); expect(rowOf(h, JSON.stringify(["c1", "g3"])).textContent).toContain("MCP");
  expect(rowOf(h, JSON.stringify(["c1", "g4"])).textContent).toContain("已解绑保留");
  expect(rowOf(h, NEW_KEY).textContent).toContain("待绑定"); expect(rowOf(h, NEW_KEY).textContent).toContain("飞书测试");
  expect(text(h)).not.toContain("Excluded chat"); expect(text(h)).not.toContain("实例"); expect(text(h)).not.toContain("接受最新状态");
  expect(writes(h)).toHaveLength(0); h.dispose();
});
test("the list scrolls inside its pane and the page head keeps one primary action and a refresh", async () => {
  const h = await setup(); await h.page.refresh(); await flush();
  expect(h.page.node.className).toContain("vl-page");
  expect(h.page.node.querySelectorAll(".vl-table-scroll")).toHaveLength(1); expect(h.page.node.querySelectorAll(".vl-md-detail")[0]!.className).toContain("vl-scroll");
  const actions = h.page.node.querySelectorAll(".vl-page-actions")[0]!.querySelectorAll("button").map((b: TestNode) => b.textContent);
  expect(actions).toEqual(["⟳", "绑定新会话"]); expect(h.page.node.querySelectorAll("h1")[0]!.textContent).toBe("会话");
  h.dispose();
});
test("an empty account shows one sentence and one button, a failed read is not an empty list", async () => {
  const e = await setup(undefined, { "/installations": [], "/conversations/discovered": [] }); await e.page.refresh(); await flush();
  expect(text(e)).toContain("会话是渠道里的一个群或单聊"); expect(e.page.node.querySelectorAll(".vl-empty")[0]!.querySelectorAll("button").map((b: TestNode) => b.textContent)).toEqual(["绑定新会话"]);
  expect(e.page.node.querySelectorAll("th").length).toBeGreaterThan(0); e.dispose();
  const f = await setup(undefined, { "/installations": () => { throw { status: 503, code: "request_failed", message: "Service Unavailable" }; } }); await f.page.refresh(); await flush();
  expect(text(f)).toContain("读取失败"); expect(text(f)).not.toContain("会话是渠道里的一个群"); expect(text(f)).not.toContain("request_failed"); expect(text(f)).not.toContain("Service Unavailable"); expect(text(f)).toContain("操作失败，请重试");
  f.dispose();
});
test("?agent= in the hash narrows the list to that Agent's sessions until cleared", async () => {
  const other = { ...installation, installationId: "i2", conversationId: "g2b", agentId: "a2" };
  const h = await setup(undefined, { "/installations": [installation, other], "/conversations/discovered": [{ provider: "dingtalk", connectionId: "c1", conversationId: "g1", displayName: "Existing" }, { provider: "dingtalk", connectionId: "c1", conversationId: "g2b", displayName: "Second" }] });
  h.window.location.hash = "#channels/sessions?agent=a2";
  await h.page.refresh(); await flush();
  expect(h.page.node.querySelectorAll("tr").filter((r: TestNode) => r.dataset.rowId)).toHaveLength(1);
  expect(text(h)).toContain("Second"); expect(text(h)).not.toContain("Existing"); expect(text(h)).toContain("仅显示 Agent「Other」的会话");
  h.button("显示全部").click(); await flush();
  expect(h.page.node.querySelectorAll("tr").filter((r: TestNode) => r.dataset.rowId)).toHaveLength(2); expect(text(h)).not.toContain("仅显示 Agent");
  h.dispose();
});
test("the detail pane holds the folds 绑定, 群知识, 群共享; the binding's collapsed 高级 fold has no repository grants", async () => {
  const h = await setup(); await h.page.refresh(); await pick(h);
  const heads = h.page.node.querySelectorAll(".vl-fold-head").map((n: TestNode) => n.textContent);
  for (const title of ["绑定", "群知识", "群共享"]) expect(heads.some((t: string) => t.includes(title))).toBe(true);
  expect(heads.filter((t: string) => t.includes("代码仓库"))).toEqual([]); expect(h.document.body.textContent).not.toContain("代码仓库");
  expect(h.byId("installation-agentId").value).toBe("a1");
  // 高级 is one collapsed fold inside the form: revision policy and the dream time are in it; the Agent, reply mode and web access are not.
  const advanced = h.page.node.querySelectorAll(".vl-fold").find((n: TestNode) => n.dataset.fold === "advanced")!;
  expect(advanced).toBeTruthy(); expect(advanced.className).not.toContain("open");
  const inside = (id: string) => advanced.querySelectorAll("*").some((n: TestNode) => n.id === id);
  for (const id of ["installation-agentRevisionPolicy", "installation-pinnedAgentRevision", "installation-dreamTimeOverride"]) expect(inside(id), id).toBe(true);
  for (const id of ["installation-defaultRepositoryId", "installation-repository-w1"]) expect(h.document.body.querySelectorAll("*").some((n: TestNode) => n.id === id), id).toBe(false);
  for (const id of ["installation-agentId", "installation-replyMode", "installation-webAccess"]) expect(inside(id), id).toBe(false);
  expect(advanced.textContent).toContain("高级 · 跟随最新"); expect(advanced.textContent).not.toContain("仓库");
  expect(h.page.node.querySelectorAll(".vl-md-detail")[0]!.querySelectorAll("h2")[0]!.textContent).toBe("Existing");
  expect(text(h)).toContain("钉钉 · 钉钉主连接"); h.dispose();
});
test("a disabled account sees a read-only session summary", async () => {
  const item = { ...installation, webAccess: "off", replyMode: "adaptive", groupShareMode: "mcp", sharedMcp: [{ serverId: "s", tools: ["t"], status: "active" }] };
  const h = await setup(undefined, { "/installations": [item], "/grants?family=skill": { grants: [{ grantId: "g", family: "skill", revision: 1, status: "active", principal: { kind: "account", accountId: "me" }, audience: { ref: "i1" }, items: [{ kind: "skill_library" }] }] } }, false, false);
  await h.page.refresh(); await flush();
  expect(h.page.node.querySelectorAll("button").map((n: TestNode) => n.textContent)).not.toContain("绑定新会话");
  expect(rowOf(h, KEY).querySelectorAll(".vl-row-menu")).toHaveLength(0);
  await pick(h);
  const detail = h.page.node.querySelectorAll(".vl-md-detail")[0]!.textContent as string;
  for (const expected of ["绑定的 Agent", "Agent", "回复方式", "自适应回复", "网页访问", "关闭（来自本会话）", "共享来源", "共享 Skill", "1 项授权"]) expect(detail).toContain(expected);
  const controls = h.page.node.querySelectorAll("input,select,textarea") as TestNode[];
  expect(controls.filter(n => n.id.startsWith("installation-") || n.id.startsWith("share-"))).toEqual([]);
  expect(h.page.node.querySelectorAll(".vl-fold-head")).toHaveLength(0);
  const labels = (h.page.node.querySelectorAll(".vl-md-detail")[0]!.querySelectorAll("button") as TestNode[]).map(n => n.textContent);
  for (const forbidden of ["暂停", "恢复", "解绑", "绑定", "保存绑定", "保存回复方式", "保存网页访问"]) expect(labels).not.toContain(forbidden);
  expect(writes(h)).toHaveLength(0); h.dispose();
});
test("an enabled account binds its own discovered conversation with its own Agent", async () => {
  const h = await setup(undefined, {}, false); await h.page.refresh(); await pick(h, NEW_KEY);
  expect(text(h)).not.toContain("由平台管理员绑定");
  expect(h.page.node.querySelectorAll("button").map((n: TestNode) => n.textContent)).toContain("绑定新会话");
  await menu(h, NEW_KEY, "绑定");
  h.input("installation-agentId", "a2", "change");
  h.button("保存绑定").click(); await flush();
  expect(writes(h)).toHaveLength(1);
  expect(writes(h)[0]).toMatchObject({ path: "/installations/bind", options: { body: { connectionId: "c2", conversationId: "g2", agentId: "a2", expectedRevision: null } } });
  expect(h.calls.some(c => c.path === "/settings")).toBe(false); h.dispose();
});
test("an enabled account edits and controls its own session without operator access", async () => {
  const h = await setup(undefined, {}, false); await h.page.refresh(); await pick(h);
  h.input("installation-agentId", "a2", "change"); h.button("保存绑定").click(); await flush();
  expect(writes(h)[0]).toMatchObject({ path: "/installations/i1/rebind", options: { body: { agentId: "a2", expectedRevision: 7 } } });
  await menu(h, KEY, "暂停");
  expect(writes(h)[1]).toMatchObject({ path: "/installations/i1/pause", options: { body: { expectedRevision: 7 } } });
  await menu(h, KEY, "解绑"); h.button("确认解绑").click(); await flush();
  expect(writes(h)[2]?.path).toBe("/installations/i1/unbind"); h.dispose();
  const paused = await setup(undefined, { "/installations": [{ ...installation, state: "paused", enabled: false }] }, false);
  await paused.page.refresh(); await menu(paused, KEY, "恢复");
  expect(writes(paused)[0]?.path).toBe("/installations/i1/resume"); paused.dispose();
});
test("编辑 in the row menu selects the session and opens its binding fold", async () => {
  const h = await setup(); await h.page.refresh(); await menu(h, KEY, "编辑");
  expect(h.byId("installation-agentId").value).toBe("a1"); expect(h.page.node.querySelectorAll(".vl-md")[0]!.dataset.selected).toBe("1"); h.dispose();
});
test("row menu pause, resume and unbind use the action routes with the row revision; unbind asks first", async () => {
  const h = await setup(); await h.page.refresh(); await flush();
  await menu(h, KEY, "暂停"); expect(writes(h)[0]).toMatchObject({ path: "/installations/i1/pause", options: { body: { expectedRevision: 7 } } });
  await menu(h, KEY, "解绑"); expect(writes(h)).toHaveLength(1); expect(h.document.body.textContent).toContain("解绑「Existing」后保留历史");
  h.button("确认解绑").click(); await flush(); expect(writes(h)[1]!.path).toBe("/installations/i1/unbind");
  expect(h.document.body.textContent).toContain("已解绑，历史已保留"); h.dispose();
});
test("a bound row shows 恢复 for a paused session", async () => {
  const h = await setup(undefined, { "/installations": [{ ...installation, state: "paused" }] }); await h.page.refresh(); await flush();
  await menu(h, KEY, "恢复"); expect(writes(h)[0]!.path).toBe("/installations/i1/resume"); h.dispose();
});

// --- binding editor (drawer for a new binding, detail pane for an existing one) ---
for (const mode of ["new", "rebind"] as const) test(`cutover installation ${mode} picker excludes QCA and rejects its forced selection`, async () => {
  const h = await operatorHarness("createInstallationsPage", async (path, options) => {
    if (options?.method) return installationResponse(path, options);
    if (path === "/installations") return [installation];
    if (path === "/conversations/discovered") return [{ provider: "feishu", connectionId: "c2", conversationId: "g2", conversationKind: "group", displayName: "New group", lastSeenAt: 1 }, { provider: "dingtalk", connectionId: "c1", conversationId: "g1", displayName: "Bound" }];
    if (path === "/agents") return [{ agentId: "a1", kind: "local", enabled: true, displayName: "Saved local", revision: 9 }, { agentId: "qca", kind: "qca", enabled: true, displayName: "Remote", revision: 2 }, { agentId: "disabled", kind: "local", enabled: false, displayName: "Disabled", revision: 1 }];
    throw Error("Unexpected request " + path);
  });
  try {
    await h.page.refresh(); if (mode === "new") await bindingDrawerOpen(h); else await pick(h);
    expect(h.byId("installation-agentId").options.map((option: TestNode) => option.value)).toEqual(["", "a1"]);
    if (mode === "new") { h.input("installation-connectionId", "c2", "change"); h.input("installation-conversationId", "g2", "change"); }
    const before = h.calls.length; h.input("installation-agentId", "qca", "change"); h.button("保存绑定").click(); await flush(); expect(h.calls).toHaveLength(before); expect(writes(h)).toHaveLength(0);
    h.input("installation-agentId", "a1", "change"); h.button("保存绑定").click(); await flush(); expect(writes(h)).toHaveLength(1); expect(writes(h)[0]?.options.body.agentId).toBe("a1");
    expect(writes(h)[0]?.path).toBe(mode === "new" ? "/installations/bind" : "/installations/i1/rebind");
  } finally { h.dispose(); }
});
test("binding a new session opens a drawer, then closes it, selects the new row and confirms", async () => {
  const h = await setup(); await h.page.refresh(); await newBinding(h);
  expect(h.document.body.querySelectorAll(".vl-drawer")).toHaveLength(1);
  h.button("保存绑定").click(); await flush();
  expect(writes(h)[0]!.path).toBe("/installations/bind"); expect(h.document.body.querySelectorAll(".vl-drawer")).toHaveLength(0);
  expect(h.document.body.textContent).toContain("已绑定"); expect(h.page.node.querySelectorAll(".vl-md")[0]!.dataset.selected).toBe("1");
  h.dispose();
});
test("an unbound row offers 绑定 in its menu, preselected to that conversation", async () => {
  const h = await setup(); await h.page.refresh(); await flush();
  await menu(h, NEW_KEY, "绑定");
  expect(h.byId("installation-connectionId").value).toBe("c2"); expect(h.byId("installation-conversationId").value).toBe("g2");
  expect(h.byId("installation-conversationId").options.map((option: TestNode) => option.value)).toContain("g2"); h.dispose();
});
test("the drawer without discovered sessions explains how sessions appear and links to 入站连接", async () => {
  const h = await setup(undefined, { "/conversations/discovered": [{ provider: "dingtalk", connectionId: "c1", conversationId: "g1", displayName: "Existing" }] }); await h.page.refresh();
  await bindingDrawerOpen(h); expect(h.document.body.textContent).toContain("还没有可绑定的会话");
  h.button("前往入站连接").click(); await flush(); expect(h.navigations).toEqual(["#channels/connections"]); h.dispose();
});
test("the binding form lists knowloom bases as checkboxes seeded from the chosen agent", async () => {
  const h = await setup(); await h.page.refresh(); await bindingDrawerOpen(h);
  expect(h.byId("installation-kb-kb1").tagName).toBe("INPUT"); expect((h.byId("installation-kb-kb1") as any).checked).toBe(false);
  h.input("installation-agentId", "a1", "change"); expect((h.byId("installation-kb-kb1") as any).checked).toBe(true); expect((h.byId("installation-kb-kb2") as any).checked).toBe(false);
  h.input("installation-agentId", "a2", "change"); expect((h.byId("installation-kb-kb1") as any).checked).toBe(false); h.dispose();
});
test("knowledge bases render as one dense grid with a single explanation; there is no repository section", async () => {
  const h = await setup(); await h.page.refresh(); await bindingDrawerOpen(h);
  const section = (name: string): TestNode => h.document.body.querySelectorAll(".form-section").find((node: TestNode) => node.getAttribute("data-section") === name)!;
  const list = section("kbs").querySelectorAll(".check-cell") as TestNode[];
  expect(list.map(n => n.textContent)).toEqual(["Onekb1", "Twokb2不可查询"]);
  const hints = (h.document.body.querySelectorAll(".hint") as TestNode[]).map(node => node.textContent);
  expect(hints.filter(t => t.includes("知识作用域"))).toHaveLength(1);
  expect(section("kbs").querySelectorAll(".section-count")[0]!.textContent).toBe("已选 0 / 2");
  h.input("installation-agentId", "a1", "change"); expect(section("kbs").querySelectorAll(".section-count")[0]!.textContent).toBe("已选 1 / 2");
  h.button("全选").click(); expect((h.byId("installation-kb-kb2") as TestNode).checked).toBe(true);
  expect(section("repos")).toBeUndefined(); h.dispose();
});
test("saving a binding with changed knowledge bases patches the agent first with CAS", async () => {
  const h = await setup(async (path, options) => path === "/agents/a1" ? { agentId: "a1", revision: 10, knowloomKbs: options.body.knowloomKbs } : installationResponse(path, options));
  await h.page.refresh(); await newBinding(h);
  const kb2 = h.byId("installation-kb-kb2") as any; kb2.checked = true; kb2.dispatch("change");
  h.button("保存绑定").click(); await flush();
  expect(writes(h)).toHaveLength(2);
  expect(writes(h)[0]).toEqual({ path: "/agents/a1", options: { method: "PATCH", body: { expectedRevision: 9, knowloomKbs: ["kb1", "kb2"] } } });
  expect(writes(h)[1]?.path).toBe("/installations/bind"); h.dispose();
});
test("an agent knowledge patch conflict aborts before the bind write and keeps the draft", async () => {
  const h = await setup(async (path, options) => { if (path === "/agents/a1") throw new ApiError(409, "revision_conflict", "内容已变化，请核对最新版本。"); return installationResponse(path, options); });
  await h.page.refresh(); await newBinding(h);
  const kb2 = h.byId("installation-kb-kb2") as any; kb2.checked = true; kb2.dispatch("change");
  h.button("保存绑定").click(); await flush();
  expect(writes(h)).toHaveLength(1); expect(writes(h)[0]?.path).toBe("/agents/a1");
  expect(h.page.isDirty()).toBe(true); expect(h.document.body.textContent).toContain("保存未完成"); h.dispose();
});
test("binding editor uses the visible-KB picker and keeps the Agent PATCH payload an array of refs", async () => {
  const visible = { kbs: [
    { ref: "kb1", source: "self", sourceId: "self", label: "self", kbId: "kb1", name: "One", queryable: true, docs: 1 },
    { ref: "p:k/kb9", source: "provisioned", sourceId: "p:k", label: "Platform", kbId: "kb9", name: "Nine", queryable: true, docs: 2 },
  ], sources: [] };
  const h = await setup(async (path, options) => path === "/agents/a1" ? { agentId: "a1", revision: 10, knowloomKbs: options.body.knowloomKbs } : installationResponse(path, options), { "/knowledge/visible": visible, "/knowloom/kbs": () => { throw new Error("legacy catalog must not be needed"); } });
  try {
    await h.page.refresh(); await newBinding(h);
    const boxes = h.document.body.querySelectorAll("input").filter((n: TestNode) => n.name === "kb-ref");
    expect(boxes.map((b: TestNode) => b.value)).toEqual(["kb1", "p:k/kb9"]); expect(boxes[0]!.checked).toBe(true); expect(h.document.body.textContent).toContain("平台共享"); expect((boxes[1]!.parentNode as TestNode & { title: string }).title).toContain("共享 · Platform");
    boxes[1]!.checked = true; boxes[1]!.dispatch("change"); expect(h.page.isDirty()).toBe(true);
    h.button("保存绑定").click(); await flush();
    expect(writes(h)[0]).toEqual({ path: "/agents/a1", options: { method: "PATCH", body: { expectedRevision: 9, knowloomKbs: ["kb1", "p:k/kb9"] } } });
    expect(writes(h)[1]?.path).toBe("/installations/bind");
  } finally { h.dispose(); }
});
test("the visible-KB picker also serves the detail pane's binding form", async () => {
  const visible = { kbs: [{ ref: "kb1", source: "self", sourceId: "self", label: "self", kbId: "kb1", name: "One", queryable: true, docs: 1 }], sources: [] };
  const h = await setup(undefined, { "/knowledge/visible": visible }); await h.page.refresh(); await pick(h);
  const boxes = h.page.node.querySelectorAll("input").filter((n: TestNode) => n.name === "kb-ref");
  expect(boxes.map((b: TestNode) => b.value)).toEqual(["kb1"]); expect(boxes[0]!.checked).toBe(true); h.dispose();
});
test("pinned existing revision is retained until explicit upgrade to current revision", async () => {
  const pinned = { ...installation, agentRevisionPolicy: "pinned", pinnedAgentRevision: 2 };
  const h = await setup(async (path, options) => installationResponse(path, options, pinned), { "/installations": [pinned] });
  await h.page.refresh(); await pick(h); const pin = h.byId("installation-pinnedAgentRevision"); expect(pin.value).toBe("2"); expect(pin.options.map((o: TestNode) => o.value)).toEqual(["2", "9"]);
  h.input("installation-dreamTimeOverride", "none"); h.button("保存绑定").click(); await flush(); expect(writes(h)[0]?.options.body.pinnedAgentRevision).toBe(2);
  await pick(h); h.input("installation-pinnedAgentRevision", "9", "change"); h.button("保存绑定").click(); await flush(); expect(writes(h)[1]?.options.body.pinnedAgentRevision).toBe(9);
  await pick(h); h.input("installation-pinnedAgentRevision", "8", "change"); h.button("保存绑定").click(); await flush(); expect(writes(h)).toHaveLength(2); h.dispose();
});
test("new binding follows the real schema and carries no repository fields", async () => {
  const h = await setup(); expect(h.calls).toHaveLength(0); await h.page.refresh(); await newBinding(h);
  h.button("保存绑定").click(); await flush(); expect(writes(h)[0]?.options.body).toEqual({ connectionId: "c2", conversationId: "g2", agentId: "a1", agentRevisionPolicy: "follow_latest", pinnedAgentRevision: null, dreamTimeOverride: null, expectedRevision: null });
  h.dispose();
});
test("rebind uses the installation revision and sends no repository fields", async () => {
  const h = await setup(); await h.page.refresh(); await pick(h);
  h.input("installation-dreamTimeOverride", "none"); h.button("保存绑定").click(); await flush();
  expect(writes(h)[0]?.path).toBe("/installations/i1/rebind"); expect(writes(h)[0]?.options.body).toMatchObject({ expectedRevision: 7, dreamTimeOverride: "none" }); expect(writes(h)[0]?.options.body).not.toHaveProperty("repositoryBindings");
  expect(h.document.body.textContent).toContain("绑定已保存"); h.dispose();
});
test("changing Agent or connection clears incompatible choices", async () => {
  const h = await setup(); await h.page.refresh(); await newBinding(h);
  h.input("installation-agentId", "a2", "change");
  h.input("installation-connectionId", "c1", "change"); expect(h.byId("installation-conversationId").value).toBe(""); expect(h.byId("installation-agentId").value).toBe(""); h.dispose();
});
test("invalid installation responses keep the draft and make no second write", async () => {
  for (const result of [{}, { ...installation, revision: 8, installationId: "wrong" }, { ...installation, revision: 7 }]) {
    const h = await setup(async () => Object.keys(result).length ? { ...result, dreamTimeOverride: "10:00" } : result); await h.page.refresh(); await pick(h);
    h.input("installation-dreamTimeOverride", "10:00"); h.button("保存绑定").click(); await flush();
    expect(h.page.isDirty()).toBe(true); expect(h.byId("installation-dreamTimeOverride").value).toBe("10:00"); expect(writes(h)).toHaveLength(1); h.dispose();
  }
});

// --- behaviour controls (reply mode, web access, task mode) ---
test("reply mode saves through its own route and echoes the requested value", async () => {
  const h = await setup(); await h.page.refresh(); await pick(h);
  h.button("保存回复方式").click(); await flush(); expect(writes(h)).toHaveLength(0);
  h.input("installation-replyMode", "adaptive", "change"); h.button("保存回复方式").click(); await flush();
  expect(writes(h)[0]).toMatchObject({ path: "/installations/i1/reply-mode", options: { body: { expectedRevision: 7, replyMode: "adaptive" } } }); h.dispose();
});
test("web access expansion asks first; closing does not", async () => {
  const h = await setup(); await h.page.refresh(); await pick(h);
  h.input("installation-webAccess", "on", "change"); h.button("保存网页访问").click(); await flush(); expect(writes(h)).toHaveLength(0);
  expect(h.document.body.textContent).toContain("搜索和访问外网"); h.button("确认开启").click(); await flush();
  expect(writes(h)[0]).toMatchObject({ path: "/installations/i1/web-access", options: { body: { expectedRevision: 7, webAccess: "on" } } });
  h.dispose();
  const on = await setup(async (path, options) => installationResponse(path, options, { ...installation, webAccess: "on" }), { "/installations": [{ ...installation, webAccess: "on" }] });
  await on.page.refresh(); await pick(on); on.input("installation-webAccess", "off", "change"); on.button("保存网页访问").click(); await flush();
  expect(writes(on)[0]?.options.body).toEqual({ expectedRevision: 7, webAccess: "off" }); on.dispose();
});
test("web access is three-state and shows where the effective value comes from", async () => {
  const h = await setup(); await h.page.refresh(); await pick(h);
  const select = h.byId("installation-webAccess");
  expect(select.value).toBe("inherit"); expect(select.options.map((option: TestNode) => option.textContent)).toEqual(["跟随平台设置", "开启", "关闭"]);
  h.input("installation-webAccess", "off", "change"); h.button("保存网页访问").click(); await flush();
  expect(writes(h)[0]).toMatchObject({ path: "/installations/i1/web-access", options: { body: { expectedRevision: 7, webAccess: "off" } } }); h.dispose();
  const off = await setup(async (path, options) => installationResponse(path, options, { ...installation, webAccess: "off" }), { "/installations": [{ ...installation, webAccess: "off" }] });
  await off.page.refresh(); await pick(off); expect(off.document.body.textContent).toContain("当前生效：关闭（来自本会话）");
  off.input("installation-webAccess", "inherit", "change"); off.button("保存网页访问").click(); await flush();
  expect(writes(off)[0]?.options.body).toEqual({ expectedRevision: 7, webAccess: "inherit" }); off.dispose();
});
test("task mode select shows the current value and sends only the changed value to the dedicated route", async () => {
  const h = await setup(); await h.page.refresh(); await pick(h);
  const select = h.byId("installation-taskMode");
  expect(select.value).toBe("conversation"); expect(select.options.map((option: TestNode) => option.textContent)).toEqual(["普通对话", "私有任务（发起人身份）", "仅问答（所有人只读直答）"]);
  expect(text(h)).toContain("私有任务模式下，发给 Agent 的请求会成为发起人本人的私有任务，使用发起人自己绑定的工作账号。");
  h.button("保存任务模式").click(); await flush(); expect(writes(h)).toHaveLength(0);
  h.input("installation-taskMode", "private_task", "change"); h.button("保存任务模式").click(); await flush();
  expect(writes(h)).toHaveLength(1); expect(writes(h)[0]?.path).toBe("/installations/i1/task-mode");
  expect(writes(h)[0]?.options.body).toEqual({ expectedRevision: 7, taskMode: "private_task" }); h.dispose();
});
test("a task mode receipt that does not echo the requested mode is reported in Chinese", async () => {
  const h = await setup(async (path, options) => ({ ...installationResponse(path, options), taskMode: "conversation" }));
  await h.page.refresh(); await pick(h); h.input("installation-taskMode", "private_task", "change"); h.button("保存任务模式").click(); await flush();
  expect(writes(h)).toHaveLength(1); expect(h.document.body.textContent).toContain("未得到匹配的状态确认"); h.dispose();
});
test("an action receipt that does not confirm the requested state is rejected", async () => {
  const h = await setup(async () => ({ ...installation, revision: 8 })); await h.page.refresh(); await menu(h, KEY, "暂停");
  expect(writes(h)).toHaveLength(1); expect(h.document.body.textContent).toContain("未得到匹配的状态确认"); expect(rowOf(h, KEY).textContent).toContain("已绑定"); h.dispose();
});

// --- conflicts, errors, drafts ---
test("a 409 revision conflict shows the conflict bar instead of an accept button; 载入最新 reloads and drops the draft", async () => {
  let fail = true;
  const h = await setup(async (path, options) => { if (fail) throw new ApiError(409, "revision_conflict", "内容已变化，请核对最新版本。"); return installationResponse(path, options); });
  await h.page.refresh(); await pick(h);
  h.input("installation-dreamTimeOverride", "10:30"); h.button("保存绑定").click(); await flush();
  expect(text(h)).toContain("内容已在别处更新"); expect(h.document.body.textContent).not.toContain("接受最新状态"); expect(h.page.node.querySelectorAll(".vl-bar-warn")).toHaveLength(1);
  expect(h.byId("installation-dreamTimeOverride").value).toBe("10:30");
  fail = false; h.button("载入最新").click(); await flush();
  expect(text(h)).not.toContain("内容已在别处更新"); expect(h.byId("installation-dreamTimeOverride").value).toBe(""); expect(h.page.isDirty()).toBe(false);
  expect(h.calls.filter(c => c.path === "/installations")).toHaveLength(2); h.dispose();
});
test("查看差异 lists what changed elsewhere without reloading", async () => {
  const h = await setup(async () => { throw new ApiError(409, "revision_conflict", "x"); }, { "/installations": () => [installation] });
  await h.page.refresh(); await pick(h); h.input("installation-dreamTimeOverride", "10:30"); h.button("保存绑定").click(); await flush();
  const reads = h.calls.filter(c => c.path === "/installations").length;
  h.button("查看差异").click(); await flush();
  expect(h.document.body.textContent).toContain("可见设置没有差异"); expect(h.calls.filter(c => c.path === "/installations")).toHaveLength(reads + 1); h.button("知道了").click(); await flush(); h.dispose();
});
test("an action conflict on the row menu surfaces the conflict bar in the detail", async () => {
  const h = await setup(async () => { throw new ApiError(409, "revision_conflict", "x"); }); await h.page.refresh(); await pick(h);
  await menu(h, KEY, "暂停"); expect(text(h)).toContain("内容已在别处更新"); h.dispose();
});
test("failures are Chinese: no request_failed, no English exception text, no absolute path", async () => {
  const h = await setup(async () => { throw Object.assign(new Error("ENOENT /srv/voxloom/data/registry.db"), { status: 500, code: "request_failed" }); });
  await h.page.refresh(); await menu(h, KEY, "暂停");
  const shown = h.document.body.textContent as string;
  expect(shown).toContain("操作失败，请重试"); expect(shown).not.toContain("request_failed"); expect(shown).not.toContain("ENOENT"); expect(shown).not.toContain("/srv/"); h.dispose();
});
test("a dirty binding draft asks before another session is selected, and keeps the draft when staying", async () => {
  const other = { ...installation, installationId: "i2", conversationId: "g2b", agentId: "a2" };
  const h = await setup(undefined, { "/installations": [installation, other], "/conversations/discovered": [{ provider: "dingtalk", connectionId: "c1", conversationId: "g1", displayName: "Existing" }, { provider: "dingtalk", connectionId: "c1", conversationId: "g2b", displayName: "Second" }] });
  await h.page.refresh(); await pick(h); h.input("installation-dreamTimeOverride", "09:00");
  await pick(h, JSON.stringify(["c1", "g2b"])); expect(h.document.body.textContent).toContain("有未保存的更改");
  h.button("继续编辑").click(); await flush(); expect(h.byId("installation-dreamTimeOverride").value).toBe("09:00"); expect(h.page.isDirty()).toBe(true);
  await pick(h, JSON.stringify(["c1", "g2b"])); h.button("放弃并离开").click(); await flush();
  expect(h.byId("installation-agentId").value).toBe("a2"); expect(h.page.isDirty()).toBe(false); h.dispose();
});
test("the page leave guard follows the detail draft", async () => {
  const h = await setup(); await h.page.refresh(); await pick(h); h.input("installation-dreamTimeOverride", "09:00");
  const leaving = h.page.beforeLeave(); await flush(); h.button("放弃并离开").click(); await flush(); expect(await leaving).toBe(true); h.dispose();
});
test("read-only sessions cannot write: detail actions are disabled and the bind drawer refuses", async () => {
  const ro = await setup(); ro.context.session = { status: "ready", operator: false, user: null }; await ro.page.refresh(); await pick(ro);
  expect(ro.button("暂停").disabled).toBe(true); expect(ro.button("保存回复方式").disabled).toBe(true);
  ro.button("绑定新会话").click(); await flush(); expect(ro.document.body.querySelectorAll(".vl-drawer")).toHaveLength(0); expect(writes(ro)).toHaveLength(0); ro.dispose();
});
test("401 keeps permission drafts; a late write after disposal cannot publish", async () => {
  const h = await setup(async () => { throw new ApiError(401, "unauthorized", "登录已失效，请重新登录。"); }); await h.page.refresh(); await pick(h);
  h.input("installation-dreamTimeOverride", "12:00"); h.button("保存绑定").click(); await flush(); expect(writes(h)).toHaveLength(1); expect(h.page.isDirty()).toBe(true); expect(h.byId("installation-dreamTimeOverride").value).toBe("12:00"); h.dispose();
  const wait = deferred<unknown>(); const late = await setup(() => wait.promise); await late.page.refresh(); await newBinding(late); late.button("保存绑定").click(); await flush(); late.dispose(); wait.resolve(installation); await flush();
  expect(late.notices).toHaveLength(0); expect(late.calls.filter(c => c.path === "/installations")).toHaveLength(1);
});
test("an older read cannot overwrite a newer one, and a disposed page ignores its late read", async () => {
  const wait = deferred<unknown>(); const late = await operatorHarness("createInstallationsPage", () => wait.promise);
  const loading = late.page.refresh(); late.dispose(); wait.resolve([]); await loading; expect(late.page.node.textContent).not.toContain("Existing");
});

// --- group knowledge, journal ---
test("the 群知识 fold mounts the conversation knowledge for THIS session only, on first open", async () => {
  const h = await setup(undefined, { "/installations/i1/knowledge": { installationId: "i1", staticBundles: [], dynamicCandidates: [{ candidateId: "cand1", status: "pending", kind: "lesson", title: "记住周报", content: "每周五发周报", revision: 2, sourceMessageIds: ["m1"], sourceRuntimeRunId: "run1", createdAt: 1 }] } });
  await h.page.refresh(); await pick(h);
  expect(h.calls.some(c => c.path.endsWith("/knowledge"))).toBe(false);
  await openFold(h, "群知识"); await flush();
  expect(h.calls.filter(c => c.path === "/installations/i1/knowledge")).toHaveLength(1);
  expect(text(h)).toContain("记住周报"); expect(text(h)).toContain("动态经验"); expect(text(h)).toContain("静态副本");
  expect(h.page.node.querySelectorAll("select").some((s: TestNode) => s.id === "knowledge-installation")).toBe(false);
  expect(text(h)).not.toContain("实例"); h.dispose();
});
test("group knowledge confirmation inside the detail posts to the selected session", async () => {
  const cand = { candidateId: "cand1", status: "pending", kind: "lesson", title: "记住周报", content: "每周五发周报", revision: 2, sourceMessageIds: ["m1"], sourceRuntimeRunId: "run1", createdAt: 1 };
  const h = await setup(async (path, options) => path.endsWith("/confirm") ? { ...cand, status: "active", revision: 3 } : installationResponse(path, options), { "/installations/i1/knowledge": { installationId: "i1", dynamicCandidates: [cand], staticBundles: [] } });
  await h.page.refresh(); await pick(h); await openFold(h, "群知识"); await flush();
  h.button("确认生效 记住周报").click(); await flush(); h.button("确认操作").click(); await flush();
  expect(writes(h)[0]).toMatchObject({ path: "/installations/i1/knowledge/candidates/cand1/confirm", options: { body: { expectedRevision: 2 } } }); h.dispose();
});
test("the 自省日志 fold reads the journal lazily and shows every field", async () => {
  const h = await setup(); await h.page.refresh(); await pick(h);
  expect(h.calls.some(c => c.path.endsWith("/dream-journal"))).toBe(false);
  await openFold(h, "自省日志"); await flush();
  for (const t of ["最近梦境日", "游标消息", "游标记录时间", "消息范围", "消息数", "分段数", "沉淀知识数", "运行记录", "记录时间", "cursor-message", "all-fields"]) expect(text(h)).toContain(t);
  expect(text(h)).not.toContain("实例"); h.dispose();
});
test("a failed journal read is explained in Chinese inside the fold", async () => {
  const h = await setup(undefined, { "/installations/i1/dream-journal": () => { throw new Error("boom"); } }); await h.page.refresh(); await pick(h); await openFold(h, "自省日志"); await flush();
  expect(text(h)).toContain("自省日志读取失败"); expect(text(h)).not.toContain("boom"); h.dispose();
});

// --- service contract ---
test("service-contract fixture keeps the pin until an explicit upgrade and has no repository state", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs"), { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const { AdminService } = await import("../../src/admin/admin-service.ts"), { Registry } = await import("../../src/storage/registry.ts"), { CredentialStore } = await import("../../src/secrets/credential-store.ts"), { WorkspaceManager } = await import("../../src/workspaces/workspace-manager.ts"), { resolvePaths } = await import("../../src/config/paths.ts");
  const root = mkdtempSync(join(tmpdir(), "vox-installations-contract-")), paths = resolvePaths(root), registry = Registry.open(paths.registryDb), workspaces = new WorkspaceManager(paths.workspacesDir), admin = new AdminService({ registry, workspaces, credentials: CredentialStore.open(paths.credentialsFile) });
  let h: Awaited<ReturnType<typeof featureHarness>> | undefined;
  try {
    let agent = admin.createAgent({ displayName: "Fixture", modelId: "fixture:model" }); agent = admin.updateAgent(agent.agentId, agent.revision, { displayName: "Fixture 2" });
    const connection = admin.createChannel({ provider: "workbench", displayName: "Fixture", clientId: "", clientSecret: "" });
    registry.discover({ provider: "workbench", connectionId: connection.connectionId, conversationId: "fixture-group", conversationKind: "group", displayName: "Fixture group", seenAt: 123 });
    const installation = admin.bindInstallation({ connectionId: connection.connectionId, conversationId: "fixture-group", agentId: agent.agentId, agentRevisionPolicy: "pinned", pinnedAgentRevision: 2, expectedRevision: null });
    while (agent.revision < 9) agent = admin.updateAgent(agent.agentId, agent.revision, { displayName: "Fixture " + (agent.revision + 1) });
    h = await operatorHarness("createInstallationsPage", async (path, options) => options?.method ? admin.rebindInstallation({ ...options.body, installationId: installation.installationId }) : path === "/installations" ? admin.listInstallations() : path === "/agents" ? admin.listAgents() : admin.listDiscoveredConversations());
    await h.page.refresh(); const key = JSON.stringify([connection.connectionId, "fixture-group"]); await pick(h, key);
    h.input("installation-dreamTimeOverride", "03:00"); h.button("保存绑定").click(); await flush(); expect(admin.installation(installation.installationId)).toMatchObject({ pinnedAgentRevision: 2, dreamTimeOverride: "03:00" }); expect(admin.installation(installation.installationId)).not.toHaveProperty("repositoryBindings");
    await pick(h, key); h.input("installation-pinnedAgentRevision", "9", "change"); h.button("保存绑定").click(); await flush(); expect(admin.installation(installation.installationId).pinnedAgentRevision).toBe(9);
  } finally { h?.dispose(); workspaces.close(); registry.close(); rmSync(root, { recursive: true, force: true }); }
});

// 共享来源 section (R6-1): one source, plugins, MCP tools with a judged level, a chosen level and a per-tool status.
const tools = [{ name: "get_quote", tier: "read", share: "read", description: "Quote" }, { name: "submit_order", tier: "write", share: "write", description: "Order" }, { name: "list_items", tier: "read", share: "read", description: "" }, { name: "drop_all", tier: "write", share: "denied", description: "" }];
const candidates = [{ accountId: "acc1", displayName: "Alice", plugins: [{ id: "calendar", label: "Calendar" }, { id: "mail", label: "Mail" }], knowledgeBases: [{ kbId: "kb_a", name: "Handbook" }, { kbId: "kb_b", name: "Guide" }], mcpServers: [{ serverId: "alice-crm", label: "Alice CRM" }] }];
const sourceOf = (over: Record<string, unknown> = {}) => ({ accountId: null, plugins: [], mcp: [], confirmations: [], ...over });
const quotesShare = (toolRows: Array<Record<string, unknown>>, confirmations: unknown[] = []) => sourceOf({ mcp: [{ serverId: "quotes", tools: toolRows }], confirmations });
async function sharedSetup(opts: { kind?: string; shareSource?: unknown; shared?: any[]; extra?: Record<string, unknown>; readOnly?: boolean; cands?: any[] | (() => unknown); put?: (path: string, options: any) => Promise<unknown> } = {}) {
  const item = { ...installation, sharedMcp: opts.shared ?? [], shareSource: opts.shareSource ?? null, groupShareMode: opts.shareSource ? "mcp" : "none", ...opts.extra };
  const convo = { provider: "dingtalk", connectionId: "c1", conversationId: "g1", displayName: "Existing", ...(opts.kind ? { conversationKind: opts.kind } : {}) };
  return operatorHarness("createInstallationsPage", async (path, options) => {
    if (options?.method === "PUT" && opts.put) return opts.put(path, options);
    if (options?.method === "PUT" && path.endsWith("/share-source")) return { ...item, revision: item.revision + 1, shareSource: options.body.shareSource };
    if (options?.method) return installationResponse(path, options);
    if (path === "/installations") return [item];
    if (path === "/conversations/discovered") return [convo];
    if (path === "/agents") return [{ agentId: "a1", displayName: "Agent", enabled: true, kind: "local", revision: 9, knowloomKbs: [] }];
    if (path === "/mcp/servers") return { servers: [{ serverId: "quotes", label: "Quotes", profile: "generic" }, { serverId: "kb", label: "KB", profile: "knowloom" }] };
    if (path.startsWith("/mcp/servers/quotes/tools")) return { server: { serverId: "quotes", readOnly: opts.readOnly ?? true }, tools };
    if (path.startsWith("/mcp/servers/alice-crm/tools")) return { server: { serverId: "alice-crm", readOnly: false }, tools };
    if (path.endsWith("/group-sharing/candidates")) return typeof opts.cands === "function" ? opts.cands() : { candidates: opts.cands ?? candidates };
    if (path === "/knowledge/visible") return null;
    return [];
  });
}
type SH = Awaited<ReturnType<typeof sharedSetup>>;
async function openEditor(h: SH) { await h.page.refresh(); await pick(h); await openFold(h, "群共享"); }
const put = (h: SH) => h.calls.filter(c => c.options?.method === "PUT");
async function addQuotes(h: SH, ...names: string[]) {
  h.button("添加服务").click(); await flush();
  h.input("share-source-server", "quotes", "change"); h.button("读取工具").click(); await flush();
  for (const n of names) { const box = h.byId("share-source-tool-" + n); box.checked = true; box.dispatch("change"); }
}
function tick(h: SH, id: string, on = true) { const box = h.byId(id); box.checked = on; box.dispatch("change"); return box; }
test("the 共享来源 section shows for group and unknown kind, hides for direct", async () => {
  for (const [kind, shown] of [["group", true], [undefined, true], ["direct", false]] as const) {
    const h = await sharedSetup(kind ? { kind } : {}); await openEditor(h);
    expect(h.page.node.textContent.includes("共享来源")).toBe(shown); expect(h.page.node.textContent).not.toContain("选定 MCP 能力"); h.dispose();
  }
});
test("nothing shared: enabling shows the source picker, the host scope is the default, and tools get a judged level and a share level", async () => {
  const h = await sharedSetup({ kind: "group", readOnly: false }); await openEditor(h);
  expect(h.page.node.textContent).toContain("当前状态：未共享"); expect(h.document.getElementById("share-source-account")).toBeNull();
  tick(h, "share-source-enabled");
  expect(h.byId("share-source-account").options.map((o: TestNode) => o.textContent)).toEqual(["仅主机范围", "Alice"]);
  await addQuotes(h, "get_quote", "submit_order");
  expect(h.document.getElementById("share-source-tool-drop_all")).toBeNull();
  expect(h.byId("share-source-server").options.map((o: TestNode) => o.value)).toEqual(["", "quotes"]);
  // the table: 工具 / 判定级别 / 共享级别 / 状态; a read tool can only be shared read, a write tool as write or high
  const heads = h.page.node.querySelectorAll("th").map((n: TestNode) => n.textContent); for (const t of ["工具", "判定级别", "共享级别", "状态"]) expect(heads).toContain(t);
  expect(h.byId("share-level-quotes-get_quote").options.map((o: TestNode) => o.value)).toEqual(["read"]);
  expect(h.byId("share-level-quotes-submit_order").options.map((o: TestNode) => o.value)).toEqual(["write", "high"]);
  expect(h.button("保存共享来源").disabled).toBe(true); tick(h, "share-source-ack"); expect(h.button("保存共享来源").disabled).toBe(false);
  h.button("保存共享来源").click(); await flush();
  expect(put(h)).toHaveLength(1); expect(put(h)[0]!.path).toBe("/installations/i1/share-source");
  expect(put(h)[0]!.options.body).toEqual({
    shareSource: { accountId: null, plugins: [], mcp: [{ serverId: "quotes", tools: [{ name: "get_quote", requestedLevel: "read" }, { name: "submit_order", requestedLevel: "write" }] }] },
    expectedRevision: 7, acknowledged: ["account_share", "group_share", "group_share_write"],
  });
  h.dispose();
});
const selfCandidate = { accountId: "self-account", displayName: "本人", plugins: [{ id: "dws", label: "钉钉" }, { id: "a1", label: "A1" }, { id: "github", label: "GitHub" }], mcpServers: [] };
test("a sole self candidate preserves saved host scope until explicitly selected and saved", async () => {
  const h = await sharedSetup({ kind: "group", shareSource: sourceOf(), cands: [selfCandidate], extra: { sharingStatus: "active", shareSourceDisplayName: "仅主机范围" } });
  try {
    await openEditor(h);
    expect(h.byId("share-source-account").value).toBe("");
    expect(h.byId("share-source-account").options.map((o: TestNode) => [o.value, o.textContent])).toEqual([["", "仅主机范围"], ["self-account", "本人"]]);
    expect(h.page.node.textContent).toContain("来源：仅主机范围");
    expect(h.document.getElementById("share-source-plugin-dws")).toBeNull();
    expect(h.button("保存共享来源").disabled).toBe(true);
    expect(put(h)).toHaveLength(0);
    h.input("share-source-account", "self-account", "change");
    for (const id of ["dws", "a1", "github"]) expect(h.byId("share-source-plugin-" + id).checked).toBe(false);
    expect(h.document.getElementById("share-source-plugin-ids")).toBeNull();
    tick(h, "share-source-plugin-dws"); tick(h, "share-source-plugin-github");
    expect(h.button("保存共享来源").disabled).toBe(true);
    expect(put(h)).toHaveLength(0);
    tick(h, "share-source-ack");
    expect(h.button("保存共享来源").disabled).toBe(false);
    expect(put(h)).toHaveLength(0);
    h.button("保存共享来源").click(); await flush();
    expect(put(h)).toHaveLength(1);
    expect(put(h)[0]!.options.body).toEqual({ shareSource: { accountId: "self-account", plugins: [{ pluginId: "dws", requestedLevel: "read" }, { pluginId: "github", requestedLevel: "read" }], mcp: [] }, expectedRevision: 7, acknowledged: ["account_share", "group_share"] });
  } finally { h.dispose(); }
});
test("a saved self source reloads its selected plugins without enabling others or saving", async () => {
  const h = await sharedSetup({ kind: "group", shareSource: sourceOf({ accountId: "self-account", plugins: [{ pluginId: "a1", requestedLevel: "write", confirmedLevel: "read" }] }), cands: [selfCandidate], extra: { sharingStatus: "active", shareSourceDisplayName: "本人" } });
  try {
    await openEditor(h);
    expect(h.byId("share-source-account").value).toBe("self-account");
    expect(h.byId("share-source-plugin-a1").checked).toBe(true);
    expect(h.byId("share-level-plugin-a1").value).toBe("write");
    expect(h.page.node.textContent).toContain("待来源确认（当前仍为只读）");
    for (const id of ["dws", "github"]) expect(h.byId("share-source-plugin-" + id).checked).toBe(false);
    expect(h.document.getElementById("share-source-plugin-ids")).toBeNull();
    expect(h.button("保存共享来源").disabled).toBe(true);
    expect(put(h)).toHaveLength(0);
  } finally { h.dispose(); }
});
test("raising a tool to write or high shows the section 9.1 wording and needs the acknowledgement; high sends its key", async () => {
  const base = quotesShare([{ name: "submit_order", level: "write", requestedLevel: "write", confirmedLevel: "write" }]);
  const h = await sharedSetup({ kind: "group", shareSource: base, readOnly: false, shared: [{ serverId: "quotes", tools: [{ name: "submit_order", access: "write" }], status: "active" }] }); await openEditor(h);
  expect(h.button("保存共享来源").disabled).toBe(true);
  h.input("share-level-quotes-submit_order", "high", "change");
  expect(h.page.node.textContent).toContain("群里任何成员都能以该帐号身份执行这些写操作，不会再逐次询问");
  expect(h.button("保存共享来源").disabled).toBe(true); tick(h, "share-source-ack"); expect(h.button("保存共享来源").disabled).toBe(false);
  h.button("保存共享来源").click(); await flush();
  expect(put(h)[0]!.options.body.acknowledged).toEqual(["account_share", "group_share", "group_share_write", "group_share_high"]);
  expect(put(h)[0]!.options.body.shareSource.mcp[0].tools).toEqual([{ name: "submit_order", requestedLevel: "high" }]); h.dispose();
});
test("per-tool status: 只读, 待来源确认 and 已确认 with who and when; shrinking needs no acknowledgement", async () => {
  const at = 1_700_000_000_000;
  const shareSource = quotesShare([
    { name: "get_quote", level: "read", requestedLevel: "read", confirmedLevel: "read" },
    { name: "submit_order", level: "write", requestedLevel: "write", confirmedLevel: "read" },
    { name: "refund", level: "write", requestedLevel: "write", confirmedLevel: "write" },
  ], [{ item: "mcp:quotes/refund", level: "write", confirmedBy: { kind: "account", id: "acc1" }, confirmedAt: at, fingerprint: "f" }]);
  const h = await sharedSetup({ kind: "group", shareSource: { ...shareSource, accountId: "acc1" }, shared: [{ serverId: "quotes", tools: [], status: "needs_reconfirm" }], extra: { shareSourceAccountId: "acc1", shareSourceDisplayName: "Alice", sharingStatus: "active" } });
  await openEditor(h);
  const cell = (tool: string) => h.page.node.querySelectorAll("tr").find((r: TestNode) => r.dataset.tool === "quotes/" + tool)!.textContent;
  expect(cell("get_quote")).toContain("只读"); expect(cell("submit_order")).toContain("待来源确认"); expect(cell("refund")).toContain("已确认"); expect(cell("refund")).toContain("来源帐号本人");
  expect(h.page.node.textContent).toContain("需重新确认"); expect(h.page.node.textContent).toContain("来源：Alice");
  expect(h.button("保存共享来源").disabled).toBe(true);
  (h.page.node.querySelectorAll("button") as TestNode[]).filter(b => b.textContent === "移除").pop()!.click(); await flush();
  expect(h.document.getElementById("share-source-ack")).toBeNull(); expect(h.button("保存共享来源").disabled).toBe(false);
  h.button("保存共享来源").click(); await flush();
  expect(put(h)[0]!.options.body).toEqual({ shareSource: { accountId: "acc1", plugins: [], mcp: [{ serverId: "quotes", tools: [{ name: "get_quote", requestedLevel: "read" }, { name: "refund", requestedLevel: "write" }] }] }, expectedRevision: 7 });
  h.dispose();
});
test("a server 409 confirmation_required shows its preview and requires the checkbox again", async () => {
  const { ApiError } = await import("../../src/admin/console/client/core/errors.ts");
  const h = await sharedSetup({ kind: "group", put: async () => { throw new ApiError(409, "confirmation_required", "x", undefined, undefined, { preview: "SERVER-PREVIEW-TEXT", changes: ["group_share_write"] }); } });
  await openEditor(h); tick(h, "share-source-enabled"); await addQuotes(h, "get_quote");
  tick(h, "share-source-ack");
  h.button("保存共享来源").click(); await flush();
  expect(h.page.node.textContent).toContain("SERVER-PREVIEW-TEXT"); expect(h.byId("share-source-ack").checked).toBe(false);
  expect(h.button("保存共享来源").disabled).toBe(true); h.dispose();
});
test("revision conflict shows a Chinese message; shared_mcp_* errors have Chinese texts", async () => {
  const { responseError } = await import("../../src/admin/console/client/core/errors.ts");
  expect(responseError(400, { code: "shared_mcp_tool_not_read_only", message: "en" }).message).toContain("只读");
  expect(responseError(409, { code: "confirmation_required", details: { preview: "P", changes: ["a"] } }).extra).toEqual({ preview: "P", changes: ["a"] });
  const { ApiError } = await import("../../src/admin/console/client/core/errors.ts");
  const h = await sharedSetup({ kind: "group", put: async () => { throw new ApiError(409, "revision_conflict", "x"); } });
  await openEditor(h); tick(h, "share-source-enabled"); await addQuotes(h, "get_quote"); tick(h, "share-source-ack");
  h.button("保存共享来源").click(); await flush();
  expect(h.page.node.textContent).toContain("内容已变化"); h.dispose();
});
test("an account source's tools come from its candidates and are fetched with ?source=", async () => {
  const h = await sharedSetup({ kind: "group", shareSource: sourceOf({ accountId: "acc1" }), extra: { shareSourceAccountId: "acc1", shareSourceDisplayName: "Alice", sharingStatus: "active" } }); await openEditor(h);
  expect(h.page.node.textContent).toContain("当前状态：生效"); expect(h.page.node.textContent).toContain("Alice");
  h.button("添加服务").click(); await flush();
  expect(h.calls.some(c => c.path === "/mcp/servers")).toBe(false);
  expect(h.byId("share-source-server").options.map((o: TestNode) => o.value)).toEqual(["", "alice-crm"]);
  h.input("share-source-server", "alice-crm", "change"); h.button("读取工具").click(); await flush();
  expect(h.calls.some(c => c.path === "/mcp/servers/alice-crm/tools?source=acc1")).toBe(true);
  h.dispose();
});
test("a read-only server locks its write tools with a hint", async () => {
  const h = await sharedSetup({ kind: "group", readOnly: true }); await openEditor(h); tick(h, "share-source-enabled");
  await addQuotes(h);
  const box = h.byId("share-source-tool-submit_order"); expect(box.disabled).toBe(true);
  box.checked = true; box.dispatch("change"); expect(h.document.getElementById("share-level-quotes-submit_order")).toBeNull();
  expect(h.page.node.textContent).toContain("该服务为只读，需先在「MCP 服务」中开启写入");
  expect(h.byId("share-source-tool-get_quote").disabled).toBe(false); h.dispose();
});
test("plugins: multi-select the source's plugins; the account_share 409 shows its preview; plugins and MCP tools can be saved together", async () => {
  const { ApiError } = await import("../../src/admin/console/client/core/errors.ts");
  let first = true;
  const h = await sharedSetup({ kind: "group", put: async (_p, options) => {
    if (first) { first = false; throw new ApiError(409, "confirmation_required", "x", undefined, undefined, { preview: "ACCOUNT-PREVIEW", changes: ["account_share"] }); }
    return { ...installation, revision: 8, shareSource: options.body.shareSource };
  } });
  await openEditor(h); tick(h, "share-source-enabled");
  expect(h.document.getElementById("share-source-plugin-calendar")).toBeNull();
  h.input("share-source-account", "acc1", "change");
  tick(h, "share-source-plugin-calendar"); tick(h, "share-source-plugin-mail");
  tick(h, "share-source-ack");
  h.button("保存共享来源").click(); await flush();
  expect(h.page.node.textContent).toContain("ACCOUNT-PREVIEW"); expect(h.button("保存共享来源").disabled).toBe(true);
  tick(h, "share-source-ack"); h.button("保存共享来源").click(); await flush();
  expect(put(h)).toHaveLength(2);
  expect(put(h)[1]!.options.body.shareSource).toEqual({ accountId: "acc1", plugins: [{ pluginId: "calendar", requestedLevel: "read" }, { pluginId: "mail", requestedLevel: "read" }], mcp: [] });
  h.dispose();
  const g = await sharedSetup({ kind: "group", readOnly: false }); await openEditor(g); tick(g, "share-source-enabled");
  g.input("share-source-account", "acc1", "change"); tick(g, "share-source-plugin-mail");
  g.button("添加服务").click(); await flush(); g.input("share-source-server", "alice-crm", "change"); g.button("读取工具").click(); await flush();
  tick(g, "share-source-tool-get_quote");
  expect(g.page.node.textContent).not.toContain("暂不支持同时共享插件和 MCP 工具");
  tick(g, "share-source-ack"); expect(g.button("保存共享来源").disabled).toBe(false);
  g.button("保存共享来源").click(); await flush();
  expect(put(g)[0]!.options.body.shareSource).toEqual({ accountId: "acc1", plugins: [{ pluginId: "mail", requestedLevel: "read" }], mcp: [{ serverId: "alice-crm", tools: [{ name: "get_quote", requestedLevel: "read" }] }] });
  g.dispose();
});
test("plugin levels (R6-3): a level select per shared plugin, the same acknowledgements as MCP tools, and a per-plugin status", async () => {
  const saved = sourceOf({ accountId: "acc1", plugins: [{ pluginId: "calendar", confirmedLevel: "read", requestedLevel: "write" }, { pluginId: "mail", confirmedLevel: "write" }],
    confirmations: [{ item: "plugin:mail", level: "write", confirmedBy: { kind: "account", id: "acc1" }, confirmedAt: 1700000000000, fingerprint: "" }] });
  const h = await sharedSetup({ kind: "group", shareSource: saved, extra: { sharingStatus: "active", shareSourceDisplayName: "Alice" } });
  await openEditor(h);
  // saved levels show; the plugin the sharer has not yet confirmed says so, the confirmed one says by whom
  expect(h.byId("share-level-plugin-calendar").value).toBe("write"); expect(h.byId("share-level-plugin-mail").value).toBe("write");
  expect(h.page.node.textContent).toContain("待来源确认（当前仍为只读）"); expect(h.page.node.textContent).toContain("已确认 · 来源帐号本人");
  expect(h.button("保存共享来源").disabled).toBe(true); // nothing changed yet
  // raising a read plugin to high needs the write AND high acknowledgements; lowering to read needs none
  h.byId("share-level-plugin-calendar").value = "high"; h.byId("share-level-plugin-calendar").dispatch("change");
  expect(h.page.node.textContent).toContain("群里任何成员都能以该帐号身份执行这些写操作");
  expect(h.button("保存共享来源").disabled).toBe(true); tick(h, "share-source-ack"); expect(h.button("保存共享来源").disabled).toBe(false);
  h.button("保存共享来源").click(); await flush();
  expect(put(h)[0]!.options.body).toEqual({ shareSource: { accountId: "acc1", plugins: [{ pluginId: "calendar", requestedLevel: "high" }, { pluginId: "mail", requestedLevel: "write" }], mcp: [] }, expectedRevision: 7,
    acknowledged: ["account_share", "group_share", "group_share_write", "group_share_high"] });
  h.dispose();
  const narrower = await sharedSetup({ kind: "group", shareSource: saved, extra: { sharingStatus: "active", shareSourceDisplayName: "Alice" } });
  await openEditor(narrower);
  narrower.byId("share-level-plugin-mail").value = "read"; narrower.byId("share-level-plugin-mail").dispatch("change");
  expect(narrower.document.getElementById("share-source-ack")).toBeNull(); expect(narrower.button("保存共享来源").disabled).toBe(false);
  narrower.button("保存共享来源").click(); await flush();
  expect(put(narrower)[0]!.options.body).toEqual({ shareSource: { accountId: "acc1", plugins: [{ pluginId: "calendar", requestedLevel: "write" }, { pluginId: "mail", requestedLevel: "read" }], mcp: [] }, expectedRevision: 7 });
  narrower.dispose();
});
test("sharing status labels, including the withdrawn state", async () => {
  for (const [status, label] of [["active", "生效"], ["inactive_source_disabled", "来源账号已停用"], ["inactive_no_plugins", "未选择插件"], ["withdrawn", "已被来源账号撤回"], ["none", "未共享"]] as const) {
    const withdrawn = status === "withdrawn" || status === "none";
    const h = await sharedSetup({ kind: "group", shareSource: withdrawn ? null : sourceOf({ accountId: "acc1" }), extra: { sharingStatus: status, shareSourceDisplayName: "Alice" } });
    await openEditor(h); expect(h.page.node.textContent).toContain("当前状态：" + label); h.dispose();
  }
});
test("停止共享 withdraws the whole configuration without an acknowledgement", async () => {
  const h = await sharedSetup({ kind: "group", shareSource: quotesShare([{ name: "get_quote", level: "read", requestedLevel: "read", confirmedLevel: "read" }]) }); await openEditor(h);
  h.button("停止共享").click(); await flush();
  expect(put(h)).toHaveLength(1); expect(put(h)[0]!.options.body).toEqual({ shareSource: null, expectedRevision: 7 }); h.dispose();
});
test("new group-sharing error codes have Chinese messages", async () => {
  const { responseError } = await import("../../src/admin/console/client/core/errors.ts");
  for (const code of ["group_share_invalid", "group_share_source_invalid", "group_share_source_must_be_host", "group_share_plugin_not_installed", "group_share_direct_conversation", "group_share_provider_unsupported", "group_share_unavailable", "shared_mcp_server_read_only", "shared_mcp_tool_not_write"]) {
    expect(responseError(400, { code, message: "en" }).message).toMatch(/[一-鿿]/);
  }
});

afterEach(() => setHarnessFeatures(undefined));
test("R13: without the group-memory feature the session detail has no 群知识 or 自省日志 fold and the editor has no dream-time field", async () => {
  setHarnessFeatures(["teams"]);
  const h = await setup(); await h.page.refresh(); await pick(h);
  const heads = h.page.node.querySelectorAll(".vl-fold-head").map((n: TestNode) => n.textContent);
  expect(heads.some((t: string) => t.includes("绑定"))).toBe(true);
  for (const title of ["群知识", "自省日志"]) expect(heads.some((t: string) => t.includes(title)), title).toBe(false);
  const ids = h.page.node.querySelectorAll("*").map((n: TestNode) => n.id);
  expect(ids).toContain("installation-agentRevisionPolicy");
  expect(ids).not.toContain("installation-dreamTimeOverride");
  expect(h.calls.some((call: { path: string }) => call.path.includes("/dream-journal") || call.path.endsWith("/i1/knowledge"))).toBe(false);
  h.dispose();
  setHarnessFeatures(["group-memory"]);
  const on = await setup(); await on.page.refresh(); await pick(on);
  const onHeads = on.page.node.querySelectorAll(".vl-fold-head").map((n: TestNode) => n.textContent);
  for (const title of ["群知识", "自省日志"]) expect(onHeads.some((t: string) => t.includes(title)), title).toBe(true);
  on.dispose();
});

test("shared-only group routing is explicit, persisted and preserved by the unified editor", async () => {
  const h = await sharedSetup({ kind: "group", shareSource: sourceOf() });
  await h.page.refresh(); await pick(h, JSON.stringify(["c1", "g1"]));
  expect(h.byId("share-source-shared-only").checked).toBe(false);
  tick(h, "share-source-shared-only");
  h.button("保存共享来源").click(); await flush();
  expect(put(h).at(-1)!.options.body.shareSource).toMatchObject({ sharedOnly: true, plugins: [] });
  h.dispose();
  const saved = await sharedSetup({ kind: "group", shareSource: sourceOf({ sharedOnly: true }) });
  await saved.page.refresh(); await pick(saved, JSON.stringify(["c1", "g1"]));
  expect(saved.byId("share-source-shared-only").checked).toBe(true);
  tick(saved, "share-source-shared-only", false); saved.button("保存共享来源").click(); await flush();
  expect(put(saved).at(-1)!.options.body.shareSource.sharedOnly).not.toBe(true); saved.dispose();
});


test("ingress settings save group prompt and selected skills without patching the Agent", async () => {
  const h = await setup(undefined, { "/installations/i1/skill-choices": { skills: [{ name: "ci-check", origin: "account_library" }] } });
  await h.page.refresh(); await pick(h); await openFold(h, "接入配置"); await flush();
  h.input("installation-policy-extraPrompt", "只说明 CI 的已确认事实", "input");
  h.input("installation-policy-skillMode", "selected", "change");
  h.input("installation-policy-skills", JSON.stringify(["ci-check"]), "input");
  h.button("保存接入配置").click(); await flush();
  const sent = writes(h);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.path).toBe("/installations/i1/run-policy");
  expect(sent[0]!.options.body).toEqual({ expectedRevision: 7, runPolicy: { extraPrompt: "只说明 CI 的已确认事实", skillMode: "selected", skills: ["ci-check"] } });
  expect(sent.some(c => c.path.startsWith("/agents/"))).toBe(false);
});


test("failed skill choices never enable all skills and preserve a saved selection", async () => {
  const runPolicy = { extraPrompt: "群要求", skillMode: "selected", skills: ["saved-skill"] };
  const h = await setup(undefined, { "/installations": [{ ...installation, runPolicy }], "/installations/i1/skill-choices": () => { throw new Error("offline"); } });
  await h.page.refresh(); await pick(h); await openFold(h, "接入配置"); await flush();
  expect(h.byId("installation-policy-skillMode").value).toBe("selected");
  expect(h.byId("installation-policy-skills").value).toBe(JSON.stringify(["saved-skill"]));
  expect(text(h)).toContain("不会自动改为全部启用");
  h.input("installation-policy-extraPrompt", "改过的群要求", "input");
  h.button("保存接入配置").click(); await flush();
  expect(writes(h)[0]!.options.body.runPolicy).toEqual({ ...runPolicy, extraPrompt: "改过的群要求" });
});

test("a stale ingress policy keeps the draft and does not patch the Agent", async () => {
  const h = await setup(async () => { throw new ApiError(409, "revision_conflict", "changed"); }, { "/installations/i1/skill-choices": { skills: [] } });
  await h.page.refresh(); await pick(h); await openFold(h, "接入配置"); await flush();
  h.input("installation-policy-extraPrompt", "保留这段草稿", "input");
  h.button("保存接入配置").click(); await flush();
  expect(h.byId("installation-policy-extraPrompt").value).toBe("保留这段草稿");
  expect(writes(h)).toHaveLength(1);
  expect(writes(h)[0]!.path).toBe("/installations/i1/run-policy");
});

// K2: knowledge in the share config. Checked KBs become a grant on save (effective at once, no confirmation); a live grant is echoed by shareId.
test("knowledge: offered KB checkboxes become a grant on save; a live grant is echoed by shareId and can be removed", async () => {
  const h = await sharedSetup({ kind: "group", readOnly: false }); await openEditor(h);
  tick(h, "share-source-enabled"); h.input("share-source-account", "acc1", "change");
  expect(h.page.node.textContent).toContain("保存后立即生效");
  expect(h.page.node.textContent).toContain("Handbook");
  tick(h, "share-source-kb-acc1-kb_a"); tick(h, "share-source-kb-acc1-kb_b");
  // The draft names its owner and says it applies at once, not after the owner confirms.
  expect(h.page.node.textContent).toContain("Alice · kb_a、kb_b");
  expect(h.page.node.textContent).toContain("新增知识库（只读检索，保存后立即生效，无需来源帐号确认）：「Alice」kb_a、kb_b");
  tick(h, "share-source-ack"); h.button("保存共享来源").click(); await flush();
  expect(put(h)[0]!.options.body.shareSource.knowledge).toEqual([{ accountId: "acc1", kbIds: ["kb_a", "kb_b"] }]);
  h.dispose();

  const saved = { accountId: "acc1", plugins: [], mcp: [], confirmations: [], knowledge: [{ accountId: "acc1", kbIds: ["kb_a"], shareId: "sh-1", confirmedAt: 2 }] };
  const g = await sharedSetup({ kind: "group", readOnly: false, shareSource: saved }); await openEditor(g);
  expect(g.page.node.textContent).toContain("Alice · kb_a"); expect(g.page.node.textContent).toContain("已生效");
  expect(g.button("保存共享来源").disabled).toBe(true);
  (g.page.node.querySelectorAll("button") as TestNode[]).find(b => b.textContent === "移除")!.click(); await flush();
  expect(g.button("保存共享来源").disabled).toBe(false);
  g.button("保存共享来源").click(); await flush();
  // Removing the last KB of a grant drops the grant, so the body no longer echoes it: the server withdraws that share.
  expect(put(g)[0]!.options.body.shareSource.knowledge).toEqual([]);
  g.dispose();
});

test("a detached checkbox cannot add a KB behind the account now picked", async () => {
  const h = await sharedSetup({cands: [...candidates, {accountId:"acc2", displayName:"Bob", plugins:[], mcpServers:[], knowledgeBases:[]}]}); await openEditor(h);
  tick(h,"share-source-enabled"); h.input("share-source-account","acc1","change");
  const stale = h.byId("share-source-kb-acc1-kb_a");
  h.input("share-source-account","acc2","change");
  // The old account's list is gone; a node left over from it cannot add a KB for it any more.
  stale.checked = true; stale.dispatch("change");
  expect(h.page.node.textContent).not.toContain("Handbook"); expect(h.page.node.textContent).not.toContain("「Alice」kb_a");
  expect(h.page.node.textContent).toContain("该帐号当前没有愿意共享的知识库，或暂时无法读取。"); h.dispose();
});

test("drafts of several accounts coexist: switching the picker keeps the other account's choice", async () => {
  const h = await sharedSetup({cands: [...candidates, {accountId:"acc2", displayName:"Bob", plugins:[], mcpServers:[], knowledgeBases:[{kbId:"kb_b", name:"Bob guide"}, {kbId:"kb_c", name:"Bob notes"}]}]}); await openEditor(h);
  tick(h,"share-source-enabled"); h.input("share-source-account","acc1","change"); tick(h,"share-source-kb-acc1-kb_a"); tick(h,"share-source-kb-acc1-kb_b");
  h.input("share-source-kb-account","acc2","change"); tick(h,"share-source-kb-acc2-kb_b"); tick(h,"share-source-kb-acc2-kb_c");
  h.input("share-source-kb-account","acc1","change");
  expect(h.byId("share-source-kb-acc1-kb_a").checked).toBe(true); expect(h.byId("share-source-kb-acc1-kb_b").checked).toBe(true);
  // Both accounts' KBs are in the review line, and each is granted for its own owner on save.
  expect(h.page.node.textContent).toContain("「Alice」kb_a、kb_b；「Bob」kb_b、kb_c");
  tick(h,"share-source-ack"); h.button("保存共享来源").click(); await flush();
  expect(put(h)[0]!.options.body.shareSource.knowledge).toEqual([{ accountId: "acc1", kbIds: ["kb_a", "kb_b"] }, { accountId: "acc2", kbIds: ["kb_b", "kb_c"] }]);
  h.dispose();
});

test("detached draft removal cannot remove the current source's choice", async () => {
  const h = await sharedSetup({cands: [...candidates, {accountId:"acc2", displayName:"Bob", plugins:[], mcpServers:[], knowledgeBases:[{kbId:"kb_a", name:"Bob handbook"}]}]}); await openEditor(h);
  tick(h,"share-source-enabled"); h.input("share-source-account","acc1","change"); tick(h,"share-source-kb-acc1-kb_a");
  const stale = h.button("取消");
  h.input("share-source-account","acc2","change"); tick(h,"share-source-kb-acc2-kb_a"); stale.click();
  expect(h.page.node.textContent).toContain("Bob · kb_a"); h.dispose();
});

test("knowledge offer withdrawn after selection shows actionable Chinese feedback", async () => {
  const h = await sharedSetup({put: async () => { throw {status: 409, code: "group_share_knowledge_unavailable", message: "Knowledge offer unavailable"}; }}); await openEditor(h);
  tick(h,"share-source-enabled"); h.input("share-source-account","acc1","change"); tick(h,"share-source-kb-acc1-kb_a"); tick(h,"share-source-ack");
  h.button("保存共享来源").click(); await flush();
  expect(h.page.node.textContent).toContain("所选知识库已不再由该帐号提供或暂时无法读取，请重新读取共享目录后选择。");
  expect(h.page.node.textContent).not.toContain("Knowledge offer unavailable"); h.dispose();
});


test("page refresh reloads offered knowledge while preserving binding and sharing drafts", async () => {
  let offered = candidates;
  const h = await sharedSetup({ cands: () => ({ candidates: offered }) }); await openEditor(h);
  h.input("installation-dreamTimeOverride", "09:00");
  tick(h, "share-source-enabled"); h.input("share-source-account", "acc1", "change");
  tick(h, "share-source-kb-acc1-kb_a"); tick(h, "share-source-plugin-mail");
  offered = [{ ...candidates[0]!, knowledgeBases: [...candidates[0]!.knowledgeBases, { kbId: "kb_new", name: "New offer" }] }];
  h.button("⟳").click(); await flush();
  expect(h.page.node.textContent).toContain("New offer");
  expect(h.byId("installation-dreamTimeOverride").value).toBe("09:00");
  expect(h.byId("share-source-kb-acc1-kb_a").checked).toBe(true);
  expect(h.byId("share-source-plugin-mail").checked).toBe(true);
  h.dispose();
});

test("page refresh preserves a sharing-only draft and ignores an older offered catalog", async () => {
  const older = deferred<unknown>(); let reads = 0;
  const h = await sharedSetup({ cands: () => ++reads === 2 ? older.promise : ({ candidates: reads > 2 ? [{...candidates[0]!, knowledgeBases: [{kbId: "kb_latest", name: "Latest offer"}]}] : candidates }) });
  await openEditor(h); tick(h, "share-source-enabled"); h.input("share-source-account", "acc1", "change");
  tick(h, "share-source-kb-acc1-kb_a");
  h.button("⟳").click(); await flush();
  h.button("⟳").click(); await flush();
  expect(h.page.node.textContent).toContain("Latest offer");
  older.resolve({candidates}); await flush();
  expect(h.page.node.textContent).toContain("Latest offer");
  expect(h.page.node.textContent).toContain("Alice · kb_a");
  expect(h.button("保存共享来源").disabled).toBe(true);
  expect(h.page.isDirty()).toBe(true); h.dispose();
});


test("late offered knowledge cannot repaint a disposed sharing detail", async () => {
  const late = deferred<unknown>(); let reads = 0;
  const h = await sharedSetup({cands: () => ++reads === 1 ? {candidates} : late.promise});
  await openEditor(h); tick(h, "share-source-enabled"); h.input("share-source-account", "acc1", "change");
  h.button("⟳").click(); await flush(); h.dispose();
  late.resolve({candidates: [{...candidates[0]!, knowledgeBases: [{kbId: "late", name: "Late offer"}]}]}); await flush();
  expect(h.page.node.textContent).not.toContain("Late offer");
});

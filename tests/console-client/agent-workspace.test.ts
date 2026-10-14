import { expect, test } from "bun:test";
import { deferred, fakeAgent, harness, tick, type NodeStub } from "./support/app-harness.ts";
import { featureHarness, flush } from "./support/feature-harness.ts";
import type { Connection } from "../../src/admin/console/client/features/connections/model.ts";
import type { Installation, Conversation } from "../../src/admin/console/client/features/installations/model.ts";
import type { Routine } from "../../src/admin/console/client/features/routines/model.ts";

const agent = fakeAgent({ knowloomKbs: ["team-knowledge"], skills: [{ name: "review-code", digest: "a".repeat(64) }], capabilityPacks: ["assistant", "coding"] });
const connection: Connection = { connectionId: "connection_one", provider: "dingtalk", displayName: "研发协作入口", clientId: "app-fixture", robotCode: "robot-fixture", enabled: true, revision: 4, secretGeneration: 1, healthState: "connecting", healthStale: false, healthCheckedAt: 100, defaultAgentId: null, streamingCardTemplateId: null, codingCardTemplateId: null, streamingCardContentKey: "content", reactionEmoji: null };
const conversation: Conversation = { provider: "dingtalk", connectionId: connection.connectionId, conversationId: "group_one", displayName: "研发讨论群", conversationKind: "group", firstSeenAt: 100, lastSeenAt: 200 };
const installation: Installation & { workspaceId: string; knowloomKb: null } = { installationId: "installation_one", workspaceId: "workspace_history", knowloomKb: null, provider: "dingtalk", connectionId: connection.connectionId, conversationId: conversation.conversationId, agentId: agent.agentId, state: "active", enabled: true, revision: 2, agentRevisionPolicy: "follow_latest", pinnedAgentRevision: null, repositoryBindings: [], codingWorkspaceId: null, dreamTimeOverride: null, replyMode: "mention_only", taskMode: "conversation", webAccessEnabled: false };
const routine: Routine = { routineId: "routine_one", agentId: agent.agentId, displayName: "团队例行总结", message: "Summarize", revision: 3, status: "paused", enabled: false, schedule: { kind: "daily", timezone: "Asia/Shanghai", time: "09:30" }, scheduleLabel: "每天 09:30", nextRunAt: null, delivery: { kind: "none" }, owner: { kind: "console" } };
const base = "/api/admin/v1";
const route = "#agents/" + agent.agentId;
const initialData = (): Record<string, any> => ({ "/knowledge/visible": { kbs: [{ ref: "team-knowledge", source: "self", name: "团队知识库" }] }, "/agents": [agent], "/channels": [connection], "/conversations/discovered": [conversation], "/installations": [], "/coding-workspaces": [], "/routines": [routine, { ...routine, routineId: "other", agentId: "other", displayName: "Other Agent schedule" }] });
function receipt(body: any) {
  const { expectedRevision, ...fields } = body;
  return { ...installation, ...fields, revision: (expectedRevision ?? 0) + 1, repositoryBindings: fields.repositoryBindings.map((r: any, ordinal: number) => ({ ...r, bindingId: "binding_" + ordinal, revision: 1, ordinal })), codingWorkspaceId: fields.repositoryBindings.find((r: any) => r.isDefault)?.codingWorkspaceId ?? null };
}
// Test-local DOM additions for the real overlay scrubber; no harness or provider changes.
function overlayDom(h: Awaited<ReturnType<typeof harness>>) {
  for (const method of ["createElement", "createTextNode"]) {
    const create = h.document[method];
    h.document[method] = (...args: any[]) => {
      const node = create(...args);
      Object.defineProperties(node, { childNodes: { get: () => node.children }, nodeType: { get: () => node.tagName === "#text" ? 3 : 1 } });
      node.getAttributeNames = () => [...node.attributes.keys()]; node.defaultValue = ""; return node;
    };
  }
}
async function setup(overrides: Record<string, any> = {}, custom?: (path: string, init: any, data: Record<string, any>) => Promise<Response> | undefined, operator = false) {
  const data = { ...initialData(), ...overrides };
  const h = await harness({ hash: route, agents: [agent], ...(operator ? { stored: { "voxloom.console.token": "fixture-operator" } } : {}), transport(path, init) {
    const short = path.startsWith(base) ? path.slice(base.length) : path;
    const result = custom?.(short, init, data); if (result) return result;
    if (operator && path.endsWith("/session")) return Promise.resolve(Response.json({ operator: true, user: null }));
    if (init.method === "GET" && Object.hasOwn(data, short)) return Promise.resolve(data[short]).then(value => Response.json(value));
    if (short === "/channels" && init.method === "POST") { const body = JSON.parse(init.body), saved = { ...connection, ...body, connectionId: "connection_created", revision: 1 }; data[short] = [saved]; return Promise.resolve(Response.json(saved)); }
    if (short.startsWith("/channels/") && init.method === "PATCH") { const saved = { ...connection, ...JSON.parse(init.body), revision: connection.revision + 1 }; data["/channels"] = [saved]; return Promise.resolve(Response.json(saved)); }
    if (/^\/installations\/(bind|installation_one\/rebind)$/.test(short) && init.method === "POST") { const saved = receipt(JSON.parse(init.body)); data["/installations"] = [saved]; return Promise.resolve(Response.json(saved)); }
    return undefined;
  } });
  overlayDom(h);
  if (operator) { h.button("操作者令牌").click(); await tick(); h.button("使用本机已保存令牌").click(); await tick(); }
  else await h.login();
  h.location.hash = route; await tick(); await tick();
  const page = h.root.querySelectorAll("*").find(n => n.getAttribute("data-feature") === "agentWorkspace")!;
  expect(page).toBeTruthy();
  return { ...h, data, page };
}
type Harness = Awaited<ReturnType<typeof setup>>;
const options = (node: NodeStub) => node.querySelectorAll("option").map(n => [n.value, n.textContent]);
const writes = (h: Harness) => h.calls.filter(c => c.init.method !== "GET" && !c.path.endsWith("/login"));
function noExecution(h: Harness) {
  expect(h.calls.some(c => /\/smoke|\/run(?:s)?(?:\/|$)|\/personal\/|\/integrations|\/auth\/v1\/dingtalk/.test(c.path))).toBe(false);
  expect(h.page.textContent).not.toContain("Agent 验证通过"); expect(h.page.textContent).not.toContain("任务已启动");
}
async function locations(h: Harness) { h.button("使用位置").click(); await tick(); await tick(); }
async function selectTarget(h: Harness) { await locations(h); h.input("workspace-connection", connection.connectionId, "change"); await tick(); h.input("workspace-conversation", conversation.conversationId, "change"); await tick(); }
async function binding(h: Harness) { await selectTarget(h); h.button("配置此会话").click(); await tick(); await tick(); }

test("workspace entry keeps list selection and uses exact owned Agent list, saved capabilities and honest use gate", async () => {
  const h = await setup();
  expect(h.location.hash).toBe(route); expect(h.button("创建与配置 Agent").getAttribute("aria-current")).toBe("page");
  expect(h.root.querySelectorAll("*").find(n => n.className === "breadcrumbs")?.textContent).toContain("创建与配置 Agent");
  expect(h.page.textContent).toContain("Fake Agent"); expect(h.page.textContent).toContain("v3"); expect(h.page.textContent).toContain("fake-user");
  expect(h.page.textContent).toContain("调用者账号"); expect(h.page.textContent).toContain("尚未接入");
  expect(h.page.querySelectorAll("textarea")).toHaveLength(0); expect(h.page.querySelectorAll("button").some(n => /运行|Run|开始任务/.test(n.textContent) && !n.disabled)).toBe(false);
  h.button("能力").click(); await tick(); expect(h.page.textContent).toContain("fake-model"); expect(h.page.textContent).toContain("团队知识库"); expect(h.page.textContent).not.toContain("team-knowledge"); expect(h.page.textContent).toContain("review-code"); expect(h.page.textContent).toContain("coding"); expect(h.page.textContent).toContain("所有使用位置");
  h.button("完整配置").click(); await tick(); expect(h.location.hash).toBe(route + "/edit");
  expect(h.calls.some(c => c.path === base + "/agents/" + agent.agentId)).toBe(false); expect(writes(h)).toEqual([]);
  h.history.back(); await tick(); h.button("返回 Agents").click(); await tick(); expect(h.location.hash).toBe(route + "/edit");
});

test("routines are lazy, Agent-filtered, DTO-status read-only and hand off via existing route", async () => {
  const h = await setup(); expect(h.calls.some(c => c.path === base + "/routines")).toBe(false);
  h.button("定时任务").click(); await tick(); expect(h.page.textContent).toContain(routine.displayName); expect(h.page.textContent).toContain("已暂停"); expect(h.page.textContent).not.toContain("Other Agent schedule");
  h.button("管理会话推送计划").click(); await tick(); expect(h.location.hash).toBe("#tasks/schedules"); expect(writes(h)).toEqual([]);
});

test("locations distinguish connection health from bindings, exclude outbound/foreign/mapped candidates and only GET on recheck", async () => {
  const h = await setup({ "/channels": [connection, { ...connection, connectionId: "robot_out", provider: "outbound-robot", displayName: "Outbound only" }], "/conversations/discovered": [conversation, { ...conversation, connectionId: "foreign", conversationId: "foreign", displayName: "Foreign" }, { ...conversation, conversationId: "mapped", displayName: "Other owner" }], "/installations": [{ ...installation, installationId: "other", conversationId: "mapped", agentId: "other" }] });
  await selectTarget(h); expect(options(h.byId("workspace-connection"))).toEqual([["", "请选择钉钉连接"], [connection.connectionId, connection.displayName + " · " + connection.connectionId]]);
  expect(options(h.byId("workspace-conversation"))).toEqual([["", "请选择已发现会话"], [conversation.conversationId, conversation.displayName + " · " + conversation.conversationId]]);
  expect(h.page.textContent).toContain("已启用"); expect(h.page.textContent).toContain("后台正在连接"); expect(h.page.textContent).toContain("尚未完成端到端验证");
  const before = h.calls.length; h.button("重新检查").click(); await tick(); await tick();
  expect(h.calls.slice(before).every(c => c.init.method === "GET")).toBe(true); expect(writes(h)).toEqual([]); noExecution(h);
});

test("saved non-DingTalk destinations retain human names without entering the DingTalk setup picker", async () => {
  const h = await setup({ "/channels": [connection, { ...connection, provider: "feishu", connectionId: "feishu_one", displayName: "飞书协作入口" }], "/conversations/discovered": [conversation, { ...conversation, provider: "feishu", connectionId: "feishu_one", conversationId: "feishu_group", displayName: "飞书研发群" }], "/installations": [{ ...installation, provider: "feishu", connectionId: "feishu_one", conversationId: "feishu_group" }] });
  await locations(h); expect(h.page.textContent).toContain("飞书协作入口"); expect(h.page.textContent).toContain("飞书研发群");
  expect(options(h.byId("workspace-connection")).map(o => o[0])).toEqual(["", connection.connectionId]); expect(writes(h)).toEqual([]);
});

test("empty setup has one primary next action, then configures the newly discovered group through both real editors", async () => {
  const h = await setup({ "/channels": [], "/conversations/discovered": [] }); await locations(h);
  const primary = h.page.querySelectorAll("button").filter(n => n.className.split(" ").includes("primary") && !n.hidden && !n.ancestors().some(p => p.hidden));
  expect(primary.map(n => n.textContent)).toEqual(["添加钉钉连接"]);
  h.button("添加钉钉连接").click(); await tick(); h.input("connection-displayName", "New inbound"); h.input("connection-clientId", "new-app"); h.input("connection-robotCode", "new-robot"); h.input("connection-clientSecret", "fixture-secret"); h.button("保存连接").click(); await tick(); await tick();
  h.data["/conversations/discovered"] = [{ ...conversation, connectionId: "connection_created" }]; h.button("重新检查").click(); await tick(); await tick(); h.input("workspace-conversation", conversation.conversationId, "change"); await tick(); h.button("配置此会话").click(); await tick(); await tick();
  expect(h.byId("installation-connectionId").value).toBe("connection_created"); expect(h.byId("installation-agentId").value).toBe(agent.agentId);
  h.button("保存绑定").click(); await tick(); await tick(); expect(h.page.textContent).toContain("已配置的会话"); expect(h.page.textContent).not.toContain("fixture-secret"); expect(h.location.hash).toBe(route); expect(h.page.isConnected).toBe(true);
  expect(writes(h).map(c => c.path)).toEqual([base + "/channels", base + "/installations/bind"]); noExecution(h);
});

test.each([false, true])("connection overlay save=%s keeps workspace node and returns only a read-back connection, not a new Agent", async save => {
  const h = await setup({ "/channels": [] }); await locations(h); const page = h.page;
  h.button("添加钉钉连接").click(); await tick(); expect(h.page).toBe(page); expect(page.isConnected).toBe(true); expect(h.location.hash).toBe(route);
  const secret = h.input("connection-clientSecret", "fixture-secret"); h.input("connection-displayName", "New inbound"); h.input("connection-clientId", "new-app"); h.input("connection-robotCode", "new-robot");
  if (save) { h.button("保存连接").click(); await tick(); await tick(); expect(h.byId("workspace-connection").value).toBe("connection_created"); expect(writes(h).map(c => c.path)).toEqual([base + "/channels"]); expect(h.page.textContent).toContain("后台正在连接"); }
  else { h.button("关闭").click(); await tick(); h.button("继续编辑").click(); await tick(); expect(secret.value).toBe("fixture-secret"); h.button("关闭").click(); await tick(); h.button("放弃并离开").click(); await tick(); expect(writes(h)).toEqual([]); }
  expect(secret.value).toBe(""); expect(page.isConnected).toBe(true); expect(h.location.hash).toBe(route); expect(h.root.querySelectorAll("dialog")).toHaveLength(0); noExecution(h);
});

test("inline binding fixes Agent/connection/conversation, default repo NONE, uses real pin and body, validates readback before configured", async () => {
  const h = await setup(); await binding(h);
  expect(h.root.querySelectorAll("dialog")).toHaveLength(0); expect(h.byId("installation").ancestors()).toContain(h.page);
  for (const [key, value] of [["agentId", agent.agentId], ["connectionId", connection.connectionId], ["conversationId", conversation.conversationId]]) { const control = h.byId("installation-" + key); expect(control.disabled).toBe(true); expect(control.value).toBe(value!); }
  expect(options(h.byId("installation-pinnedAgentRevision"))).toEqual([["3", "3（当前修订）"]]);
  expect(h.byId("installation").querySelectorAll("input").some(n => n.type === "checkbox" || n.type === "password")).toBe(false);
  h.input("installation-agentRevisionPolicy", "pinned", "change"); h.button("保存绑定").click(); await tick(); await tick();
  expect(writes(h).map(c => [c.path, c.body])).toEqual([[base + "/installations/bind", { connectionId: connection.connectionId, conversationId: conversation.conversationId, agentId: agent.agentId, agentRevisionPolicy: "pinned", pinnedAgentRevision: 3, repositoryBindings: [], dreamTimeOverride: null, expectedRevision: null }]]);
  expect(h.page.textContent).toContain("已配置的会话"); expect(h.page.textContent).toContain(conversation.displayName); expect(h.page.textContent).toContain("尚未完成端到端验证");
  expect(h.calls.some(c => c.path === base + "/coding-workspaces")).toBe(true); expect(h.calls.filter(c => c.path === base + "/installations").length).toBeGreaterThan(1); noExecution(h);
});

test("existing installation is editable only explicitly for this Agent; retains old pin and CAS", async () => {
  const h = await setup({ "/installations": [{ ...installation, agentRevisionPolicy: "pinned", pinnedAgentRevision: 1, state: "paused", enabled: false }] });
  await locations(h); expect(h.page.textContent).toContain("已暂停"); h.button("编辑会话 · " + conversation.displayName).click(); await tick(); await tick();
  expect(options(h.byId("installation-pinnedAgentRevision")).map(o => o[0])).toEqual(["1", "3"]);
  h.input("installation-dreamTimeOverride", "none"); h.button("保存绑定").click(); await tick(); await tick(); expect(writes(h)[0]?.path).toBe(base + "/installations/installation_one/rebind"); expect(writes(h)[0]?.body).toMatchObject({ expectedRevision: 2, pinnedAgentRevision: 1, agentId: agent.agentId }); noExecution(h);
});

test.each(["能力", "配置连接", "创建与配置 Agent"])("dirty binding Stay protects inline draft before %s", async action => {
  const h = await setup(); await binding(h); const draft = h.input("installation-dreamTimeOverride", "10:30");
  h.button(action).click(); await tick(); h.button("继续编辑").click(); await tick();
  expect(h.byId("installation-dreamTimeOverride")).toBe(draft); expect(draft.value).toBe("10:30"); expect(h.location.hash).toBe(route); expect(h.root.querySelectorAll("dialog")).toHaveLength(0); expect(writes(h)).toEqual([]);
});

test("busy binding blocks tabs, connection setup, selection, navigation and logout without dropping a write", async () => {
  const gate = deferred<Response>(); const h = await setup({}, (path, init) => path === "/installations/bind" && init.method === "POST" ? gate.promise : undefined); await binding(h);
  h.input("installation-dreamTimeOverride", "11:00"); h.button("保存绑定").click(); await tick();
  for (const action of ["能力", "配置连接", "添加钉钉连接", "创建与配置 Agent", "退出登录"]) { h.button(action).click(); await tick(); }
  h.input("workspace-connection", "", "change"); await tick(); expect(h.byId("workspace-connection").value).toBe(connection.connectionId);
  expect(h.location.hash).toBe(route); expect(h.byId("installation").isConnected).toBe(true); expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(true); expect(h.calls.some(c => c.path.endsWith("/logout"))).toBe(false);
  const saved = receipt(writes(h)[0]?.body); h.data["/installations"] = [saved]; gate.resolve(Response.json(saved)); await tick(); await tick(); expect(writes(h)).toHaveLength(1); noExecution(h);
});

test("connection save then discovery failure retains selected connection and never replays POST", async () => {
  let fail = false;
  const h = await setup({ "/channels": [] }, (path, init) => fail && path === "/conversations/discovered" ? Promise.resolve(Response.json({ message: "raw-server-secret" }, { status: 500 })) : undefined);
  await locations(h); h.button("添加钉钉连接").click(); await tick(); h.input("connection-displayName", "New inbound"); h.input("connection-clientId", "new-app"); h.input("connection-robotCode", "new-robot"); h.input("connection-clientSecret", "fixture-secret");
  fail = true; h.button("保存连接").click(); await tick(); await tick();
  expect(h.byId("workspace-connection").value).toBe("connection_created"); expect(h.page.textContent).toContain("连接已保存"); expect(h.page.textContent).not.toContain("raw-server-secret");
  h.button("重新检查").click(); await tick(); await tick(); expect(writes(h)).toHaveLength(1); expect(h.byId("workspace-connection").value).toBe("connection_created");
  fail = false; h.button("重新检查").click(); await tick(); await tick(); expect(writes(h)).toHaveLength(1); noExecution(h);
});

test.each(["missing", "wrongAgent", "wrongRevision"])("binding readback %s cannot claim configuration and recheck never replays the write", async mismatch => {
  const h = await setup({}, (path, init, data) => {
    if (path === "/installations/bind" && init.method === "POST") { const saved = receipt(JSON.parse(init.body)); data["/installations"] = mismatch === "missing" ? [] : [{ ...saved, ...(mismatch === "wrongAgent" ? { agentId: "other" } : { revision: saved.revision + 1 }) }]; return Promise.resolve(Response.json(saved)); }
    return undefined;
  });
  await binding(h); h.button("保存绑定").click(); await tick(); await tick();
  expect(h.page.textContent).not.toContain("已配置的会话"); expect(h.page.textContent).toContain("尚未确认");
  h.button("重新检查").click(); await tick(); await tick(); expect(writes(h)).toHaveLength(1); noExecution(h);
});

test.each(["http", "malformed"])("installation read %s failure is unknown until success, preserves prior rows, and recovers to a real empty list", async failure => {
  let fail = true;
  const h = await setup({ "/installations": [installation] }, (path, init) => fail && path === "/installations" && init.method === "GET"
    ? Promise.resolve(Response.json({ message: "raw-server-secret" }, { status: failure === "http" ? 500 : 200 })) : undefined);
  await locations(h);
  expect(h.page.textContent).toContain("未能读取已保存的使用位置"); expect(h.page.textContent).not.toContain("尚无已保存的使用位置"); expect(h.page.textContent).not.toContain("raw-server-secret");
  fail = false; h.button("重新检查").click(); await tick(); await tick();
  expect(h.button("编辑会话 · " + conversation.displayName).isConnected).toBe(true); expect(h.page.textContent).not.toContain("未能读取已保存的使用位置");
  fail = true; h.button("重新检查").click(); await tick(); await tick();
  expect(h.button("编辑会话 · " + conversation.displayName).disabled).toBe(true); expect(h.page.textContent).toContain("使用位置读取未完成"); expect(h.page.textContent).not.toContain("尚无已保存的使用位置");
  fail = false; h.data["/installations"] = []; h.button("重新检查").click(); await tick(); await tick();
  expect(h.page.textContent).toContain("尚无已保存的使用位置"); expect(h.page.textContent).not.toContain("未能读取已保存的使用位置"); expect(h.page.querySelectorAll("button").some(n => n.textContent.startsWith("编辑会话 · "))).toBe(false);
  expect(writes(h)).toEqual([]); noExecution(h);
});

test("successful empty installation read remains distinct from a failed discovery read", async () => {
  const h = await setup({}, path => path === "/conversations/discovered" ? Promise.resolve(Response.json({ message: "raw-server-secret" }, { status: 500 })) : undefined);
  await locations(h); expect(h.page.textContent).toContain("尚无已保存的使用位置"); expect(h.page.textContent).toContain("使用位置读取未完成"); expect(h.page.textContent).not.toContain("未能读取已保存的使用位置"); expect(writes(h)).toEqual([]);
});

test("removed connection invalidates candidate while retaining selected ID; health detail never leaks", async () => {
  const h = await setup(); await selectTarget(h); h.data["/channels"] = []; h.button("重新检查").click(); await tick(); await tick();
  expect(h.byId("workspace-connection").value).toBe(connection.connectionId); expect(h.button("配置此会话").disabled).toBe(true); expect(h.page.textContent).toContain("不可用");
  h.data["/channels"] = [{ ...connection, healthState: "degraded", healthStale: true, healthDetail: "raw-server-secret" }]; h.button("重新检查").click(); await tick(); await tick();
  expect(h.page.textContent).toContain("健康信息已过期"); expect(h.page.textContent).not.toContain("raw-server-secret"); noExecution(h);
});

test("Agent revision read-through cannot silently replace the active binding revision", async () => {
  const h = await setup(); await binding(h); const draft = h.input("installation-dreamTimeOverride", "12:00");
  h.data["/agents"] = [{ ...agent, revision: 9 }]; h.button("重新读取").click(); await tick(); await tick();
  expect(h.page.textContent).toContain("Agent 配置已变化"); expect(h.byId("installation-dreamTimeOverride")).toBe(draft); expect(h.page.textContent).toContain("v3");
  h.button("重新读取 Agent").click(); await tick(); h.button("留在此处核对").click(); await tick(); expect(draft.value).toBe("12:00");
  h.button("重新读取 Agent").click(); await tick(); h.button("离开编辑器").click(); await tick(); await tick(); expect(h.page.textContent).toContain("v9"); expect(writes(h)).toEqual([]);
});

test.each(["revised", "disabled", "removed"])("child refresh of %s Agent immediately disables parent setup controls and preserves the binding draft", async change => {
  const h = await setup(); await binding(h);
  const form = h.byId("installation"), draft = h.input("installation-dreamTimeOverride", "12:30");
  const controls = [h.button("添加钉钉连接"), h.button("配置连接")];
  expect(controls.every(control => !control.disabled)).toBe(true);
  h.data["/agents"] = change === "removed" ? [] : [{ ...agent, ...(change === "revised" ? { revision: 9 } : { enabled: false }) }];
  h.button("重新读取").click(); await tick(); await tick();
  expect(controls.map(control => control.disabled)).toEqual([true, true]);
  expect(h.button("配置此会话").disabled).toBe(true); expect(h.byId("workspace-conversation").disabled).toBe(true);
  expect(h.page.textContent).toContain("Agent 配置已变化"); expect(h.page.textContent).toContain("v3");
  expect(h.byId("installation")).toBe(form); expect(h.byId("installation-dreamTimeOverride")).toBe(draft); expect(draft.value).toBe("12:30");
  const before = h.calls.length;
  for (const control of controls) { control.disabled = false; control.click(); await tick(); await tick(); }
  expect(Boolean(h.document.getElementById("connection"))).toBe(false); expect(h.root.querySelectorAll("dialog")).toHaveLength(0);
  expect(h.calls.length).toBe(before); expect(writes(h)).toEqual([]); expect(draft.value).toBe("12:30"); noExecution(h);
});

test.each(["connection", "binding"])("session reset scrubs %s draft and fences late completion", async kind => {
  const gate = deferred<Response>(); const h = await setup({}, (path, init) => init.method === "POST" && path === (kind === "connection" ? "/channels" : "/installations/bind") ? gate.promise : undefined);
  let draft: NodeStub;
  if (kind === "connection") { await locations(h); h.button("添加钉钉连接").click(); await tick(); h.input("connection-displayName", "Old connection"); h.input("connection-clientId", "old-app"); h.input("connection-robotCode", "old-robot"); draft = h.input("connection-clientSecret", "old-secret"); h.button("保存连接").click(); }
  else { await binding(h); draft = h.input("installation-dreamTimeOverride", "13:00"); h.button("保存绑定").click(); }
  await tick(); const request = writes(h)[0]!; h.store.set("voxloom.console.logout-epoch", "reset-workspace"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" }); await tick(); expect(draft.value).toBe(""); expect(h.page.textContent).toBe("");
  await h.login(); const before = h.calls.length; gate.resolve(Response.json(kind === "connection" ? { ...connection, ...request.body, revision: 1 } : receipt(request.body))); await tick(); await tick();
  expect(h.location.hash).toBe(route + "/edit"); expect(h.calls.length).toBe(before); expect(h.root.textContent).not.toContain("Old connection"); expect(h.root.querySelectorAll("dialog")).toHaveLength(0);
});

test("an operator following an Agent workspace link opens its configuration without participant workspace reads", async () => {
  const h = await harness({ hash: route, stored: { "voxloom.console.token": "fixture-operator" }, transport: (path) =>
    path.endsWith("/session") ? Promise.resolve(Response.json({ operator: true, user: null })) : path.includes("/agent-catalog") ? Promise.resolve(Response.json({ agents: [] })) : path.endsWith("/groups") ? Promise.resolve(Response.json([])) : undefined });
  h.button("操作者令牌").click(); await tick(); h.button("使用本机已保存令牌").click(); await tick();
  h.location.hash = route; await tick(); await tick(); await tick();
  expect(h.location.hash).toBe(route + "/edit");
  expect(h.byId("field-displayName").value).toBe(agent.displayName);
  expect(h.button("保存配置")).toBeTruthy();
  expect(h.root.querySelectorAll("*").some(node => node.getAttribute?.("data-feature") === "agentWorkspace")).toBe(false);
  expect(h.calls.some(c => /\/(installations|channels|workspaces)(\?|$)/.test(c.path))).toBe(false);
  expect(h.calls.filter(c => c.init.method && c.init.method !== "GET" && !c.path.endsWith("/logout"))).toEqual([]);
});

test("connection overlay navigation uses host dirty-leave guard and preserves the workspace on Stay", async () => {
  const h = await setup(); await locations(h); h.button("配置连接").disabled = false;
  h.input("workspace-connection", connection.connectionId, "change"); await tick(); h.button("配置连接").click(); await tick();
  const draft = h.input("connection-displayName", "Keep connection draft");
  h.button("创建与配置 Agent").click(); await tick(); h.button("继续编辑").click(); await tick();
  expect(draft.value).toBe("Keep connection draft"); expect(h.page.isConnected).toBe(true); expect(h.location.hash).toBe(route);
  h.button("创建与配置 Agent").click(); await tick(); h.button("放弃并离开").click(); await tick(); await tick();
  expect(h.location.hash).toBe(route + "/edit"); expect(draft.value).toBe(""); expect(h.page.isConnected).toBe(false); expect(writes(h)).toEqual([]);
});

test("explicit Agent reload fences child writes while awaiting a new revision", async () => {
  const gate = deferred<Response>(); let hold = false;
  const h = await setup({}, (path, init) => hold && path === "/agents" && init.method === "GET" ? gate.promise : undefined);
  await binding(h); const oldSave = h.button("保存绑定"); hold = true;
  h.button("重新读取 Agent").click(); await tick(); oldSave.click(); await tick(); expect(writes(h)).toEqual([]);
  gate.resolve(Response.json([{ ...agent, revision: 8 }])); await tick(); await tick();
  expect(h.page.textContent).toContain("v8"); expect(oldSave.isConnected).toBe(false); expect(writes(h)).toEqual([]);
});

for (const unavailable of ["missing", "disabled", "qca"]) test("workspace unavailable Agent " + unavailable + " never offers binding or a fabricated run", async () => {
  const h = await setup();
  h.data["/agents"] = unavailable === "missing" ? [] : [{ ...agent, ...(unavailable === "disabled" ? { enabled: false } : { kind: "qca", qcaAgentId: "agent_remote", qcaEnvironmentId: "env_remote", skills: [], modelId: "qca:remote", capabilityPacks: ["coding"] }) }];
  h.button("重新读取 Agent").click(); await tick(); await tick(); await selectTarget(h);
  expect(h.button("配置此会话").disabled).toBe(true); expect(h.document.getElementById("installation")).toBeNull(); expect(writes(h)).toEqual([]); noExecution(h);
  for (const action of ["添加钉钉连接", "配置连接"]) {
    const control = h.button(action), disabled = control.disabled, before = h.calls.length;
    // A retained or programmatically re-enabled control must hit the same guard.
    control.disabled = false; control.click(); await tick(); await tick();
    expect(Boolean(h.document.getElementById("connection"))).toBe(false); expect(h.root.querySelectorAll("dialog")).toHaveLength(0);
    expect(h.calls.length).toBe(before); expect(writes(h)).toEqual([]); expect(disabled).toBe(true);
  }
});

test("late destination reads cannot paint another selected Agent or resurrect a dead page", async () => {
  const gate = deferred<Response>(); let hold = false;
  const h = await setup({}, path => hold && path === "/channels" ? gate.promise : undefined);
  hold = true; h.button("使用位置").click(); await tick(); h.location.hash = "#agents/second_agent"; await tick();
  gate.resolve(Response.json([{ ...connection, displayName: "Obsolete channel" }])); await tick(); await tick();
  expect(h.location.hash).toBe("#agents/second_agent"); expect(h.page.textContent).toBe(""); expect(h.root.textContent).not.toContain("Obsolete channel"); expect(writes(h)).toEqual([]);
});

test("standalone factory reports unsupported overlay port without navigating; dead principal permits leave but no callbacks", async () => {
  expect(await Bun.file(import.meta.dir + "/../../src/admin/console/client/features/agents/workspace.ts").exists()).toBe(true);
  const data = initialData(); const h = await featureHarness("./features/agents/workspace.ts", "createAgentWorkspace", async path => data[path], false, [agent.agentId]);
  try {
    await h.page.refresh(); h.button("使用位置").click(); await flush(); h.button("添加钉钉连接").click(); await flush(); expect(h.page.node.textContent).toContain("不支持"); expect(h.navigations).toEqual([]);
    const old = h.button("添加钉钉连接"); h.context.session.user.userId = "another-user"; old.click(); await flush(); expect(await h.page.beforeLeave()).toBe(true); expect(h.navigations).toEqual([]);
  } finally { h.dispose(); }
});


test("workspace presents saved public profile copy and approved portrait without instructions", async () => {
  const profile = { portrait: "research", specialty: "资料阅读", tagline: "证据可查", intro: "梳理授权材料中的事实与分歧。", example: "比较两份方案的依据。" };
  const h = await setup({ "/agents": [{ ...agent, serviceProfile: profile, instructions: "Hidden internal execution instructions" }] });
  for (const value of [profile.specialty, profile.tagline, profile.intro, profile.example]) expect(h.page.textContent).toContain(value);
  expect(h.page.querySelectorAll("*").map(n => n.getAttribute("data-portrait"))).toContain("research");
  expect(h.page.textContent).not.toContain("Hidden internal execution instructions");
  expect(writes(h)).toEqual([]);
});

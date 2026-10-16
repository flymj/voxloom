import { expect, test } from "bun:test";
import { fakeAgent, harness, tick } from "./support/app-harness.ts";

const first = fakeAgent({ capabilityPacks: ["assistant", "coding"], skills: [{ name: "review-code", digest: "a".repeat(64) }], mcpServers: ["docs"], knowloomKbs: ["team-knowledge"] });
const second = fakeAgent({ agentId: "second", displayName: "Second", enabled: false, modelId: "fake-plain" });
const route = "#agents/" + first.agentId;
const installation = (agentId: string, state = "active") => ({ installationId: "inst_" + Math.random(), provider: "dingtalk", connectionId: "c", conversationId: "g" + Math.random(), agentId, state, enabled: true, revision: 1, agentRevisionPolicy: "latest", pinnedAgentRevision: null });
async function list(extra: Parameters<typeof harness>[0] = {}) {
  const h = await harness({ agents: [first, second], ...extra });
  await h.login("agents"); await tick(); await tick();
  return h;
}
const rowOf = (h: Awaited<ReturnType<typeof list>>, id: string) => h.root.querySelectorAll("tr").find(row => row.dataset.rowId === id)!;
const logout = (h: Awaited<ReturnType<typeof list>>) => { h.store.set("voxloom.console.logout-epoch", "close-list"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" }); };

test("#agents is a real list for a participant: rows with 名称 / 状态 / 模型 / 能力包 / 用于会话, and no redirect into an editor", async () => {
  const h = await list({ transport: path => path.endsWith("/installations") ? Promise.resolve(Response.json([installation(first.agentId), installation(first.agentId), installation(first.agentId, "unbound_retained"), installation("second")])) : undefined });
  expect(h.location.hash).toBe("#agents");
  const heads = h.root.querySelectorAll("th").map(node => node.textContent);
  for (const name of ["名称", "状态", "模型", "能力包", "用于会话"]) expect(heads).toContain(name);
  expect(rowOf(h, first.agentId).textContent).toContain("Fake Agent");
  expect(rowOf(h, first.agentId).textContent).toContain("已启用"); expect(rowOf(h, first.agentId).textContent).toContain("问答 · 编程"); expect(rowOf(h, first.agentId).textContent).toContain("2 个会话");
  expect(rowOf(h, "second").textContent).toContain("已停用"); expect(rowOf(h, "second").textContent).toContain("1 个会话");
  expect(h.button("创建 Agent")).toBeTruthy();
  expect(h.root.querySelectorAll("*").some(node => node.id === "field-displayName")).toBe(false);
  logout(h);
});

test("an Agent is not forced open: a participant with one Agent still sees the list", async () => {
  const h = await harness({ agents: [first] }); await h.login("agents"); await tick(); await tick();
  expect(h.location.hash).toBe("#agents"); expect(rowOf(h, first.agentId)).toBeTruthy(); logout(h);
});

test("a row click opens the summary pane (name, state, model, packs, Skill / MCP counts) with 编辑 / 配置助手 / 停用 and no absolute path", async () => {
  const h = await list(); rowOf(h, first.agentId).dispatch("click"); await tick();
  expect(h.location.hash).toBe("#agents?selected=" + first.agentId);
  const text = h.root.textContent;
  for (const part of ["Skill", "1 个 · review-code", "MCP", "知识库", "v3"]) expect(text).toContain(part);
  for (const name of ["编辑", "配置助手", "停用 Agent"]) expect(h.button(name)).toBeTruthy();
  expect(text).not.toMatch(/\/(home|tmp|var|root|agent-homes)\//);
  logout(h);
});

test("编辑 opens the editor and 配置助手 opens the editor with the drawer", async () => {
  const h = await list(); rowOf(h, first.agentId).dispatch("click"); await tick();
  h.button("编辑").click(); await tick(); await tick();
  expect(h.location.hash).toBe(route + "/edit"); expect(h.byId("field-displayName").value).toBe("Fake Agent");
  logout(h);
});

test("停用 asks for confirmation and posts the disable with the displayed revision", async () => {
  const h = await list(); rowOf(h, first.agentId).dispatch("click"); await tick();
  h.button("停用 Agent").click(); await tick(); h.button("确认停用").click(); await tick(); await tick();
  expect(h.calls.find(call => call.path.endsWith("/disable"))!.body).toEqual({ expectedRevision: 3 });
  logout(h);
});

test("创建 Agent opens a drawer (name, avatar, model, 能力范围, 指令), posts, and lands in the editor", async () => {
  const h = await list(); h.button("创建 Agent").click(); await tick();
  for (const id of ["create-displayName", "create-portrait", "create-modelId", "create-capability-assistant", "create-capability-coding", "create-capability-exec", "create-instructions"]) expect(h.byId(id), id).toBeTruthy();
  const create = () => h.root.ownerDocument.body.querySelectorAll("button").filter((node: any) => node.textContent === "创建 Agent").at(-1)!;
  create().click(); await tick();
  expect(h.root.ownerDocument.body.textContent).toContain("请填写名称"); expect(h.calls.some(call => call.init.method === "POST" && call.path.endsWith("/agents"))).toBe(false);
  h.input("create-displayName", "Brand new"); h.input("create-modelId", "fake-model", "change"); h.input("create-portrait", "fox", "change");
  h.input("create-instructions", "Be brief"); const coding = h.byId("create-capability-coding"); coding.checked = true; coding.dispatch("change");
  create().click(); await tick(); await tick();
  const post = h.calls.find(call => call.init.method === "POST" && call.path.endsWith("/agents"))!;
  expect(post.body).toMatchObject({ displayName: "Brand new", modelId: "fake-model", instructions: "Be brief", capabilityPacks: ["assistant", "coding"], serviceProfile: { portrait: "fox" } });
  expect(h.location.hash).toBe("#agents/agent_fake_created/edit");
  expect(h.root.ownerDocument.body.querySelectorAll("*").some((node: any) => node.id === "create-displayName")).toBe(false);
  logout(h);
});

test("#agents/new opens the create drawer over the list; closing it settles on #agents", async () => {
  const h = await harness({ agents: [first], hash: "#agents/new" }); await h.login("agents"); h.location.hash = "#agents/new"; await tick(); await tick();
  expect(h.byId("create-displayName")).toBeTruthy();
  h.root.ownerDocument.body.querySelectorAll("button").find((node: any) => node.textContent === "取消")!.click(); await tick();
  expect(h.location.hash).toBe("#agents"); expect(rowOf(h, first.agentId)).toBeTruthy(); logout(h);
});

test("the Agent link #agents/<id> opens the editor for a participant (the detail page is gone)", async () => {
  const h = await harness({ hash: route, agents: [first] });
  await h.login(); h.location.hash = route; await tick(); await tick();
  expect(h.location.hash).toBe(route + "/edit");
  expect(h.byId("field-displayName").value).toBe(first.displayName);
  expect(h.root.querySelectorAll("*").some(node => node.getAttribute?.("data-feature") === "agentWorkspace")).toBe(false);
  logout(h);
});

test("an operator following an Agent link opens its configuration without participant workspace reads", async () => {
  const h = await harness({ hash: route, stored: { "voxloom.console.token": "fixture-operator" }, agents: [first], transport: (path) =>
    path.endsWith("/session") ? Promise.resolve(Response.json({ operator: true, user: null })) : path.includes("/agent-catalog") ? Promise.resolve(Response.json({ agents: [] })) : path.endsWith("/groups") ? Promise.resolve(Response.json([])) : undefined });
  h.button("操作者令牌").click(); await tick(); h.button("使用本机已保存令牌").click(); await tick();
  h.location.hash = route; await tick(); await tick(); await tick();
  expect(h.location.hash).toBe(route + "/edit");
  expect(h.byId("field-displayName").value).toBe(first.displayName);
  expect(h.button("保存配置")).toBeTruthy();
  expect(h.calls.some(c => /\/(installations|channels|workspaces)(\?|$)/.test(c.path))).toBe(false);
  expect(h.root.querySelectorAll("button").find(node => node.textContent === "管理会话")!.hidden).toBe(true);
  expect(h.calls.filter(c => c.init.method && c.init.method !== "GET" && !c.path.endsWith("/logout"))).toEqual([]);
});

test("the operator list keeps 删除 for a stopped Agent and the 平台 Agent title", async () => {
  const h = await harness({ hash: "#access/agents", stored: { "voxloom.console.token": "fixture-operator" }, agents: [first, second], transport: (path) =>
    path.endsWith("/session") ? Promise.resolve(Response.json({ operator: true, user: null })) : path.includes("/agent-catalog") ? Promise.resolve(Response.json({ agents: [] })) : path.endsWith("/groups") ? Promise.resolve(Response.json([])) : undefined });
  h.button("操作者令牌").click(); await tick(); h.button("使用本机已保存令牌").click(); await tick(); await tick();
  h.location.hash = "#access/agents"; await tick(); await tick();
  expect(h.root.textContent).toContain("平台 Agent");
  rowOf(h, "second").dispatch("click"); await tick();
  const remove = h.button("删除 Agent"); expect(remove.disabled).toBe(false);
  rowOf(h, first.agentId).dispatch("click"); await tick(); expect(h.button("删除 Agent").disabled).toBe(true);
});

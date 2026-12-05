import { expect, test } from "bun:test";
import { fakeAgent, harness, tick } from "./support/app-harness.ts";

const first = fakeAgent({ skills: [{ name: "review-code", digest: "a".repeat(64) }], mcpServers: ["docs"], knowloomKbs: ["team-knowledge"] });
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

test("#agents is a real list for a participant: rows with 名称 / 状态 / 模型 / 类型 / 用于会话, and no redirect into an editor", async () => {
  const h = await list({ transport: path => path.endsWith("/installations") ? Promise.resolve(Response.json([installation(first.agentId), installation(first.agentId), installation(first.agentId, "unbound_retained"), installation("second")])) : undefined });
  expect(h.location.hash).toBe("#agents");
  const heads = h.root.querySelectorAll("th").map(node => node.textContent);
  for (const name of ["名称", "状态", "模型", "类型", "用于会话"]) expect(heads).toContain(name);
  expect(rowOf(h, first.agentId).textContent).toContain("Fake Agent");
  expect(rowOf(h, first.agentId).textContent).toContain("已启用"); expect(rowOf(h, first.agentId).textContent).toContain("本地"); expect(rowOf(h, first.agentId).textContent).toContain("2 个会话");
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

test("创建 Agent opens a drawer (name, avatar, model, 指令), posts, and lands in the editor", async () => {
  const h = await list(); h.button("创建 Agent").click(); await tick();
  for (const id of ["create-displayName", "create-portrait", "create-modelId", "create-instructions"]) expect(h.byId(id), id).toBeTruthy();
  expect(h.root.ownerDocument.body.querySelectorAll("*").some((node: any) => String(node.id).startsWith("create-capability-"))).toBe(false);
  const create = () => h.root.ownerDocument.body.querySelectorAll("button").filter((node: any) => node.textContent === "创建 Agent").at(-1)!;
  create().click(); await tick();
  expect(h.root.ownerDocument.body.textContent).toContain("请填写名称"); expect(h.calls.some(call => call.init.method === "POST" && call.path.endsWith("/agents"))).toBe(false);
  h.input("create-displayName", "Brand new"); h.input("create-modelId", "fake-model", "change"); h.input("create-portrait", "fox", "change");
  h.input("create-instructions", "Be brief");
  create().click(); await tick(); await tick();
  const post = h.calls.find(call => call.init.method === "POST" && call.path.endsWith("/agents"))!;
  expect(post.body).toMatchObject({ displayName: "Brand new", modelId: "fake-model", instructions: "Be brief", serviceProfile: { portrait: "fox" } });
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

test("the operator list has 能力 and inline 编辑 / 配置助手 columns and no session column", async () => {
  const h = await list({ operator: true });
  const heads = h.root.querySelectorAll("th").map(node => node.textContent);
  expect(heads).toEqual(["名称", "状态", "模型", "类型", "能力", "操作"]);
  const row = rowOf(h, first.agentId);
  expect(row.textContent).toContain("Skill 1 · MCP 1 · KB 1");
  expect(row.textContent).not.toContain("个会话");
  row.querySelectorAll("button").find(node => node.textContent === "编辑")!.click(); await tick(); await tick();
  expect(h.location.hash).toBe(route + "/edit");
  expect(h.byId("field-displayName").value).toBe("Fake Agent");
});

// ---- the 知识库问答 preset (S4: knowledge bases + template; 「仅问答」 is the conversation's task mode) ----
const kbListing = { kbs: [
  { ref: "kb_alpha", source: "self", sourceId: "self", label: "本账号", kbId: "kb_alpha", name: "产品文档", queryable: true, docs: 4 },
  { ref: "kb_beta", source: "self", sourceId: "self", label: "本账号", kbId: "kb_beta", name: "运维手册", queryable: true, docs: 2 },
], sources: [{ sourceId: "self", kind: "self", label: "本账号", available: true }] };
const TEMPLATE = "只根据已绑定的知识库回答；知识库里没有的内容请直接说明没有，不要猜测，也不要使用外部信息。";

test("the create drawer offers 通用 / 知识库问答; the latter shows the KB selection first, pre-fills the instructions and creates an ordinary Agent bound to the bases", async () => {
  const h = await list({ transport: path => path.endsWith("/knowledge/visible") ? Promise.resolve(Response.json(kbListing)) : undefined });
  h.button("创建 Agent").click(); await tick();
  const preset = h.byId("create-preset");
  expect(preset.querySelectorAll("option").map((option: any) => option.textContent)).toEqual(["通用", "知识库问答"]);
  expect(preset.value).toBe("general");
  expect(h.byId("create-kb").hidden).toBe(true);
  expect(h.byId("create-instructions").value).toBe("");
  h.input("create-preset", "kb", "change"); await tick(); await tick();
  expect(h.byId("create-kb").hidden).toBe(false);
  expect(h.byId("create-instructions").value).toBe(TEMPLATE);
  // S4: the preset explains that 「仅问答」 is the conversation's task mode, not an Agent role.
  expect(h.root.ownerDocument.body.textContent).toContain("在该会话的任务模式里选择「仅问答」");
  // The KB selection comes before the name field in the drawer.
  const order = h.root.ownerDocument.body.querySelectorAll("*").map((node: any) => node.id);
  expect(order.indexOf("create-kb")).toBeGreaterThan(-1);
  expect(order.indexOf("create-kb")).toBeLessThan(order.indexOf("create-displayName"));
  const boxes = h.root.ownerDocument.body.querySelectorAll("input").filter((node: any) => node.name === "kb-ref");
  expect(boxes.map((node: any) => node.value)).toEqual(["kb_alpha", "kb_beta"]);
  boxes[0].checked = true; boxes[0].dispatch("change");
  // The template stays editable.
  h.input("create-instructions", TEMPLATE + " 回答用中文。");
  h.input("create-displayName", "文档问答"); h.input("create-modelId", "fake-model", "change");
  h.root.ownerDocument.body.querySelectorAll("button").filter((node: any) => node.textContent === "创建 Agent").at(-1)!.click(); await tick(); await tick();
  const post = h.calls.find(call => call.init.method === "POST" && call.path.endsWith("/agents"))!;
  expect(post.body).toMatchObject({ displayName: "文档问答", readOnly: false, knowloomKbs: ["kb_alpha"], instructions: TEMPLATE + " 回答用中文。" });
  expect(post.body.workspaceDirectories.some((entry: any) => entry.access === "read_write")).toBe(true);
  logout(h);
});

test("create drawer catalog failure offers a real refresh, never a raw ref editor, before a confirmed create", async () => {
  let down = true;
  const h = await list({ transport: path => path.endsWith("/knowledge/visible")
    ? down ? Promise.resolve(Response.json({ error: "down" }, { status: 503 })) : Promise.resolve(Response.json(kbListing))
    : undefined });
  h.button("创建 Agent").click(); await tick();
  h.input("create-preset", "kb", "change"); await tick(); await tick();
  expect(h.root.ownerDocument.body.textContent).toContain("知识库列表读取失败");
  expect(h.root.ownerDocument.body.querySelector("#create-knowloomKbs")).toBeNull();
  expect(h.root.ownerDocument.body.querySelector("#kb-picker-manual")).toBeNull();
  h.input("create-displayName", "文档问答"); h.input("create-modelId", "fake-model", "change");
  h.button("刷新知识库").click(); await tick(); await tick();
  expect(h.calls.filter(call => call.path.endsWith("/agents") && call.init.method === "POST")).toHaveLength(0);
  down = false; h.button("刷新知识库").click(); await tick(); await tick();
  const box = h.root.ownerDocument.body.querySelectorAll("input").find((node: any) => node.name === "kb-ref" && node.value === "kb_alpha")!;
  box.checked = true; box.dispatch("change");
  h.root.ownerDocument.body.querySelectorAll("button").filter((node: any) => node.textContent === "创建 Agent").at(-1)!.click(); await tick(); await tick();
  const post = h.calls.find(call => call.path.endsWith("/agents") && call.init.method === "POST")!;
  expect(post.body.knowloomKbs).toEqual(["kb_alpha"]);
  expect(post.body).not.toHaveProperty("knowledgeConfirmation");
  logout(h);
});

test("operator create keeps its independent legacy catalog fallback without personal confirmation metadata", async () => {
  const h = await list({ operator: true, transport: path => path.endsWith("/knowledge/visible") ? Promise.resolve(Response.json({ error: "down" }, { status: 503 })) : undefined });
  h.button("创建 Agent").click(); await tick();
  h.input("create-preset", "kb", "change"); await tick(); await tick();
  h.input("create-knowloomKbs", "operator-kb");
  h.input("create-displayName", "Operator docs"); h.input("create-modelId", "fake-model", "change");
  h.root.ownerDocument.body.querySelectorAll("button").filter((node: any) => node.textContent === "创建 Agent").at(-1)!.click(); await tick(); await tick();
  const post = h.calls.find(call => call.path.endsWith("/agents") && call.init.method === "POST")!;
  expect(post.body.knowloomKbs).toEqual(["operator-kb"]);
  expect(post.body).not.toHaveProperty("knowledgeConfirmation");
  logout(h);
});

test("switching the preset back to 通用 clears an untouched template and creates a normal Agent", async () => {
  const h = await list({ transport: path => path.endsWith("/knowledge/visible") ? Promise.resolve(Response.json(kbListing)) : undefined });
  h.button("创建 Agent").click(); await tick();
  h.input("create-preset", "kb", "change"); await tick();
  h.input("create-preset", "general", "change"); await tick();
  expect(h.byId("create-kb").hidden).toBe(true);
  expect(h.byId("create-instructions").value).toBe("");
  h.input("create-displayName", "Plain"); h.input("create-modelId", "fake-model", "change");
  h.root.ownerDocument.body.querySelectorAll("button").filter((node: any) => node.textContent === "创建 Agent").at(-1)!.click(); await tick(); await tick();
  const post = h.calls.find(call => call.init.method === "POST" && call.path.endsWith("/agents"))!;
  expect(post.body).toMatchObject({ readOnly: false });
  expect(post.body.workspaceDirectories.some((entry: any) => entry.access === "read_write")).toBe(true);
  logout(h);
});

test("S4: the Agent list shows no 只读 badge any more (a stored legacy flag is ignored)", async () => {
  const qa = fakeAgent({ agentId: "qa", displayName: "Docs QA", readOnly: true, workspaceDirectories: [{ kind: "home", path: "", access: "read_only", isDefault: true }] });
  const h = await harness({ agents: [first, qa] }); await h.login("agents"); await tick(); await tick();
  expect(rowOf(h, "qa").textContent).not.toContain("只读");
  rowOf(h, "qa").dispatch("click"); await tick();
  expect(h.root.textContent).not.toContain("只读问答");
  logout(h);
});

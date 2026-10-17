import { expect, test } from "bun:test";
import { fakeAgent, harness, tick } from "./support/app-harness.ts";

const mcpAvailable = { servers: [{ serverId: "docs", label: "Docs", readOnly: true, credentialConfigured: true, credentialState: "configured" }] };
async function editor(extra: Parameters<typeof harness>[0] = {}, agents = [fakeAgent(), fakeAgent({ agentId: "second", displayName: "Second" })]) {
  const h = await harness({ agents, ...extra });
  await h.login(); await tick();
  h.location.hash = "#agents/agent_fake_one/edit"; await tick(); await tick();
  return h;
}
const done = (h: Awaited<ReturnType<typeof editor>>) => { h.store.set("voxloom.console.logout-epoch", "close-desk"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" }); };
const body = (h: Awaited<ReturnType<typeof editor>>) => h.root.ownerDocument.body.textContent as string;

test("the participant editor has the section list, no session-binding block and no workspace reads", async () => {
  const h = await editor();
  expect(h.location.hash).toBe("#agents/agent_fake_one/edit");
  for (const id of ["field-displayName", "field-modelId", "field-capability-exec", "field-instructions", "field-workspace-path"]) expect(h.document.getElementById(id), id).toBeTruthy();
  // R9: the service profile (avatar, 介绍) is the operator's.
  for (const id of ["field-service-portrait", "field-kind", "field-pzoneAccess"]) expect(h.root.querySelectorAll("*").some((node: any) => node.id === id), id).toBe(false);
  const text = h.root.textContent;
  for (const gone of ["会话与代码仓库", "添加会话", "workspace-connection", "真实任务执行尚未接入"]) expect(text).not.toContain(gone);
  expect(h.document.getElementById("workspace-connection")).toBeNull();
  expect(h.calls.some(call => /\/(channels|conversations\/discovered|coding-workspaces)$/.test(call.path))).toBe(false);
  expect(h.calls.filter(call => call.init.method !== "GET" && !call.path.includes("/auth/"))).toHaveLength(0);
  expect(text).toContain("已用于"); expect(text).toContain("管理会话");
  done(h);
});

test("leaving a dirty editor asks first; Stay keeps the live draft, discarding returns to the list", async () => {
  const h = await editor();
  h.input("field-displayName", "Unsaved name");
  h.button("‹ Agents").click(); await tick(); h.button("继续编辑").click(); await tick();
  expect(h.document.getElementById("field-displayName")!.value).toBe("Unsaved name"); expect(h.location.hash).toBe("#agents/agent_fake_one/edit");
  h.button("‹ Agents").click(); await tick(); h.button("放弃并离开").click(); await tick();
  expect(h.location.hash).toBe("#agents"); expect(h.root.textContent).toContain("Second");
  done(h);
});

test("saving sends the PATCH with the displayed revision and the editor reflects the new revision", async () => {
  const h = await editor();
  h.input("field-displayName", "Saved name");
  h.button("保存配置").click(); await tick(); await tick();
  const patch = h.calls.find(call => call.init.method === "PATCH")!;
  expect(patch.body).toEqual({ expectedRevision: 3, displayName: "Saved name" });
  expect(h.document.getElementById("field-displayName")!.value).toBe("Saved name");
  expect(h.root.textContent).toContain("配置已同步"); expect(h.root.textContent).toContain("v4");
  done(h);
});

test("a revision conflict on save shows the conflict bar instead of a raw error", async () => {
  const h = await editor({ transport: (_path, init) => init.method === "PATCH" ? Promise.resolve(Response.json({ code: "revision_conflict" }, { status: 409 })) : undefined });
  h.input("field-displayName", "Mine"); h.button("保存配置").click(); await tick(); await tick();
  expect(h.root.textContent).toContain("内容已在别处更新"); expect(h.button("载入最新")).toBeTruthy(); expect(h.document.getElementById("field-displayName")!.value).toBe("Mine");
  done(h);
});

test("the header 停用 Agent confirms, disables and refreshes the editor", async () => {
  const h = await editor(); h.button("停用 Agent").click(); await tick(); h.button("确认停用").click(); await tick(); await tick();
  expect(h.calls.some(call => call.path.endsWith("/disable"))).toBe(true);
  expect(h.root.textContent).toContain("启用 Agent"); expect(h.root.textContent).toContain("已停用");
  done(h);
});

test("an enable/disable request holds the whole form until it settles", async () => {
  let resolve!: (response: Response) => void;
  const gate = new Promise<Response>(done => { resolve = done; });
  const h = await editor({ transport: path => path.endsWith("/disable") ? gate : undefined });
  h.button("停用 Agent").click(); await tick(); h.button("确认停用").click(); await tick();
  expect(h.byId("field-displayName").ancestors().find(node => node.tagName.toLowerCase() === "fieldset")!.disabled).toBe(true);
  resolve(Response.json(fakeAgent({ enabled: false, revision: 4 }))); await tick(); await tick();
  expect(h.byId("field-displayName").ancestors().find(node => node.tagName.toLowerCase() === "fieldset")!.disabled).toBe(false);
  done(h);
});

test("header links: 管理会话 → #channels/sessions?agent=<id>, 定时任务 → #tasks/schedules; the session count comes from /installations", async () => {
  const inst = (agentId: string) => ({ installationId: "i" + Math.random(), provider: "dingtalk", connectionId: "c", conversationId: "g", agentId, state: "active", enabled: true, revision: 1, agentRevisionPolicy: "latest", pinnedAgentRevision: null });
  const h = await editor({ transport: path => path.endsWith("/installations") ? Promise.resolve(Response.json([inst("agent_fake_one"), inst("agent_fake_one")])) : undefined });
  await tick(); expect(h.root.textContent).toContain("已用于 2 个会话");
  h.button("定时任务").click(); await tick(); expect(h.location.hash).toBe("#tasks/schedules");
  h.location.hash = "#agents/agent_fake_one/edit"; await tick(); await tick();
  h.button("管理会话").click(); await tick(); expect(h.location.hash).toBe("#channels/sessions?agent=agent_fake_one");
  done(h);
});

test("试一试 preselects this Agent on Home and jumps there", async () => {
  const h = await editor();
  h.button("试一试").click(); await tick();
  expect(h.location.hash).toBe("#home");
  expect(h.window.localStorage.getItem("voxloom.console.home-agent:user_fake")).toBe("user_fake\u0000agent_fake_one");
  done(h);
});

test("配置助手 opens a drawer over the editor without leaving it; the draft survives", async () => {
  const h = await editor();
  h.input("field-displayName", "Draft kept");
  h.button("配置助手").click(); await tick();
  expect(h.location.hash).toBe("#agents/agent_fake_one/edit");
  expect(h.byId("assistant-input")).toBeTruthy(); expect(body(h)).toContain("修改提议");
  h.root.ownerDocument.body.querySelectorAll("button").find((node: any) => node.getAttribute("aria-label") === "关闭")!.click(); await tick();
  expect(h.root.ownerDocument.body.querySelectorAll("*").some((node: any) => node.id === "assistant-input")).toBe(false);
  expect(h.byId("field-displayName").value).toBe("Draft kept");
  done(h);
});

test("#agents/<id>/assistant opens the editor with the drawer open and settles on the edit route when closed", async () => {
  const h = await harness({ agents: [fakeAgent()] }); await h.login(); await tick();
  h.location.hash = "#agents/agent_fake_one/assistant"; await tick(); await tick(); await tick();
  expect(h.byId("field-displayName").value).toBe("Fake Agent"); expect(h.byId("assistant-input")).toBeTruthy();
  h.root.ownerDocument.body.querySelectorAll("button").find((node: any) => node.getAttribute("aria-label") === "关闭")!.click(); await tick();
  expect(h.location.hash).toBe("#agents/agent_fake_one/edit");
  done(h);
});

test("历史 lists the revisions from the editor header with 查看", async () => {
  const revisions = [{ revision: 3, createdAt: Date.UTC(2026, 9, 9), changedKeys: ["displayName"], source: "assistant" }, { revision: 2, createdAt: Date.UTC(2026, 9, 8), changedKeys: [], source: "console" }];
  const h = await editor({ transport: path => path.includes("/revisions?") ? Promise.resolve(Response.json({ revisions })) : undefined });
  h.button("历史").click(); await tick();
  expect(h.calls.filter(call => call.path.includes("/revisions?"))).toHaveLength(1);
  expect(body(h)).toContain("revision 3"); expect(body(h)).toContain("当前");
  expect(h.root.ownerDocument.body.querySelectorAll("button").some((node: any) => node.getAttribute("aria-label") === "查看 revision 2 的配置")).toBe(true);
  done(h);
});

test("MCP: ticking a service shows 已挂载 and the first save asks for acknowledgement, then retries with acknowledged", async () => {
  let patches = 0;
  const h = await editor({ transport: (path, init) => {
    if (path.endsWith("/mcp/available")) return Promise.resolve(Response.json(mcpAvailable));
    if (init.method === "PATCH" && patches++ === 0) return Promise.resolve(Response.json({ code: "confirmation_required", changes: ["mcpServers+:docs"] }, { status: 409 }));
    return undefined;
  } });
  await tick();
  expect(h.root.textContent).toContain("MCP · 已挂载 0/1"); expect(h.root.textContent).toContain("Docs");
  const box = h.byId("field-mcp-docs"); box.checked = true; box.dispatch("change");
  expect(h.root.textContent).toContain("MCP · 已挂载 1/1");
  h.button("保存配置").click(); await tick(); await tick();
  h.button("确认添加并保存").click(); await tick(); await tick();
  const bodies = h.calls.filter(call => call.init.method === "PATCH").map(call => call.body);
  expect(bodies).toHaveLength(2); expect(bodies[0]).toMatchObject({ mcpServers: ["docs"] }); expect(bodies[1]).toMatchObject({ mcpServers: ["docs"], acknowledged: ["mcpServers+:docs"] });
  done(h);
});

test("no rendered text carries an absolute path from the Agent's workspace fixtures", async () => {
  const secret = "/srv/voxloom-secret-root/data/projects/repo-x";
  const h = await editor({}, [fakeAgent({ workspaceDirectories: [{ kind: "home", path: "", access: "read_write", isDefault: true }, { kind: "path", path: secret, access: "read_only", isDefault: false }],
    workspaceStatus: { sandbox: "off", writeAllowed: false, override: false, shellSecretsSealed: true, reason: "x (voxloom config set --workspace-write-without-sandbox true)", directories: [{ id: "h", kind: "home", label: "home", path: "/srv/voxloom-secret-root/data/agent-homes/a", configuredAccess: "read_write", effectiveAccess: "read_only", isDefault: true, exists: true }] } })]);
  const text = body(h);
  expect(text).not.toContain("voxloom-secret-root"); expect(text).not.toContain("voxloom config"); expect(text).not.toContain("agent-homes");
  expect(text).toContain("projects/repo-x"); expect(text).toContain("工作目录（自动创建）"); expect(text).toContain("未启用沙箱：工作目录按只读生效，可在设置中开启无沙箱写入");
  done(h);
});

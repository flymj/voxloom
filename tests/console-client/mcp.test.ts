import { expect, test } from "bun:test";
import { responseError } from "../../src/admin/console/client/core/errors.ts";
import { featureHarness, flush } from "./support/feature-harness.ts";

const modulePath = "./features/mcp/index.ts";
const SECRET = "tok-SECRET-123";
const docs = { serverId: "docs", label: "Docs", url: "https://mcp.example.org:8443/mcp?x=1", transport: "streamable-http", auth: { kind: "bearer", headless: false }, headerNames: ["X-Team"], timeoutMs: 20000, readOnly: true, tools: { deny: ["drop_*"], confirm: ["send_*"] }, credentialConfigured: true, createdAt: "2026-10-01" };
const crm = { serverId: "crm", label: "CRM", url: "https://crm.example.org/mcp", transport: "streamable-http", auth: { kind: "oauth", headless: true, clientId: "cid" }, headerNames: [], timeoutMs: 30000, readOnly: false, credentialConfigured: false, createdAt: "2026-10-01" };
const web = { serverId: "web", label: "Web", url: "https://web.example.org/mcp", transport: "streamable-http", auth: { kind: "oauth", headless: false, clientId: "cid" }, headerNames: [], timeoutMs: 30000, readOnly: true, credentialConfigured: false, createdAt: "2026-10-01" };
/** Rejections are plain objects built the way the Console maps server bodies, so they match the bundle's structural check. */
const reject = (status: number, body: Record<string, unknown>) => { const e = responseError(status, body); return { status: e.status, code: e.code, message: e.message, extra: e.extra }; };

async function setup(handler: (path: string, options: any) => unknown = () => undefined, list: any[] = [docs, crm, web], operator = false) {
  const h = await featureHarness(modulePath, "createMcpPage", async (path, options) => {
    const custom = await handler(path, options); if (custom !== undefined) return custom;
    if (path === "/mcp/servers" && !options?.method) return { servers: list };
    if (options?.method === "PUT" || options?.method === "POST") return { ...docs };
    if (options?.method === "DELETE") return {};
    throw new Error("Unexpected " + options?.method + " " + path);
  }, operator);
  await h.page.refresh(); await flush(); return h;
}
const dialogButton = (h: Awaited<ReturnType<typeof setup>>, label: string) => h.document.body.querySelectorAll("dialog").at(-1)!.querySelectorAll("button").find((b: any) => b.textContent === label)!;
const writes = (h: Awaited<ReturnType<typeof setup>>) => h.calls.filter(c => c.options?.method && c.options.method !== "GET");
const row = (h: Awaited<ReturnType<typeof setup>>, id: string) => h.page.node.querySelectorAll(".kb-source-row").find((r: any) => r.getAttribute("data-server-id") === id)!;
const rowButton = (h: Awaited<ReturnType<typeof setup>>, id: string, label: string) => row(h, id).querySelectorAll("button").find((b: any) => b.textContent === label)!;

test("list shows host, auth, read/write tier, credential state and filter summary without secrets or path", async () => {
  const h = await setup();
  const text = h.page.node.textContent;
  expect(text).toContain("Docs"); expect(text).toContain("mcp.example.org:8443"); expect(text).not.toContain("/mcp?x=1");
  expect(row(h, "docs").textContent).toContain("Bearer"); expect(row(h, "docs").textContent).toContain("只读"); expect(row(h, "docs").textContent).toContain("凭证已配置");
  expect(row(h, "docs").textContent).toContain("屏蔽 1 · 需确认 1"); expect(row(h, "docs").textContent).toContain("X-Team");
  expect(row(h, "crm").textContent).toContain("可写"); expect(row(h, "crm").textContent).toContain("凭证未配置"); expect(row(h, "crm").textContent).toContain("OAuth（无头）"); expect(row(h, "crm").textContent).toContain("无过滤");
  expect(h.page.node.querySelectorAll("input").every((i: any) => i.value === "")).toBe(true);
  h.dispose();
});
test("operator and participant use the same page with scope-specific titles", async () => {
  const p = await setup(); expect(p.page.node.textContent).toContain("我的 MCP"); p.dispose();
  const o = await setup(undefined, [docs], true); expect(o.page.node.textContent).toContain("MCP 服务"); expect(o.page.node.textContent).not.toContain("我的 MCP"); o.dispose();
});
test("a failed read is not an empty list", async () => {
  const h = await setup(path => { if (path === "/mcp/servers") throw { status: 503 }; return undefined; });
  expect(h.page.node.textContent).toContain("读取失败"); expect(h.page.node.textContent).not.toContain("尚未添加"); h.dispose();
});
test("add bearer server sends the bearer once, clears the password field and defaults to read-only", async () => {
  const h = await setup();
  h.button("添加 MCP 服务").click(); await flush();
  expect(h.byId("mcp-form-allowWrite").checked).toBe(false);
  h.input("mcp-form-serverId", "new-one"); h.input("mcp-form-label", "New"); h.input("mcp-form-url", "https://n.example.org/mcp");
  h.input("mcp-form-authKind", "bearer", "change"); h.input("mcp-form-bearer", SECRET); h.input("mcp-form-headers", "X-Team=alpha"); h.input("mcp-form-toolsDeny", "drop_*\nrm_*");
  const bearerField = h.byId("mcp-form-bearer");
  h.button("保存 MCP 服务").click(); await flush();
  expect(writes(h)).toEqual([{ path: "/mcp/servers/new-one", options: { method: "PUT", body: { label: "New", url: "https://n.example.org/mcp", auth: { kind: "bearer" }, readOnly: true, headers: { "X-Team": "alpha" }, tools: { deny: ["drop_*", "rm_*"] }, bearer: SECRET } } }]);
  expect(bearerField.value).toBe(""); expect(h.page.node.textContent).not.toContain(SECRET);
  h.dispose();
});
test("client validation: id format and secret-looking headers never reach the server", async () => {
  const h = await setup();
  h.button("添加 MCP 服务").click(); await flush();
  h.input("mcp-form-serverId", "Bad Id"); h.input("mcp-form-label", "L"); h.input("mcp-form-url", "https://n.example.org/mcp");
  h.button("保存 MCP 服务").click(); await flush(); expect(writes(h)).toHaveLength(0);
  h.input("mcp-form-serverId", "ok"); h.input("mcp-form-headers", "Authorization=Bearer x"); h.button("保存 MCP 服务").click(); await flush();
  expect(writes(h)).toHaveLength(0); expect(h.page.node.textContent).toContain("仅限非机密");
  h.dispose();
});
test("OAuth fields appear only for OAuth and build the auth object including headless", async () => {
  const h = await setup();
  h.button("添加 MCP 服务").click(); await flush();
  const field = (key: string) => h.byId("mcp-form-" + key).closest(".field")!;
  expect(field("clientId").hidden).toBe(true); expect(field("bearer").hidden).toBe(true);
  h.input("mcp-form-authKind", "oauth", "change"); expect(field("clientId").hidden).toBe(false); expect(field("bearer").hidden).toBe(true);
  h.input("mcp-form-serverId", "oa"); h.input("mcp-form-label", "OA"); h.input("mcp-form-url", "https://o.example.org/mcp");
  h.input("mcp-form-clientId", "cid"); h.input("mcp-form-scopes", "read write"); h.input("mcp-form-headlessEndpoint", "https://o.example.org/headless"); h.input("mcp-form-headlessTool", "redeem"); h.input("mcp-form-headlessCodeArgument", "code");
  h.button("保存 MCP 服务").click(); await flush();
  expect(writes(h)[0]!.options.body.auth).toEqual({ kind: "oauth", clientId: "cid", scopes: ["read", "write"], headless: { endpoint: "https://o.example.org/headless", tool: "redeem", codeArgument: "code" } });
  expect(writes(h)[0]!.options.body).not.toHaveProperty("bearer");
  h.dispose();
});
test("editing without a bearer or headers sends neither key; the id is fixed; changing auth kind warns about the credential", async () => {
  const h = await setup();
  rowButton(h, "docs", "编辑").click(); await flush();
  expect(h.byId("mcp-form-serverId").disabled).toBe(true); expect(h.page.node.textContent).toContain("留空则保持不变");
  h.input("mcp-form-label", "Docs 2"); h.button("保存 MCP 服务").click(); await flush();
  const body = writes(h)[0]!.options.body;
  expect(writes(h)[0]!.path).toBe("/mcp/servers/docs"); expect(body).not.toHaveProperty("bearer"); expect(body).not.toHaveProperty("headers");
  expect(body).toMatchObject({ label: "Docs 2", readOnly: true, timeoutMs: 20000, tools: { deny: ["drop_*"], confirm: ["send_*"] } });
  rowButton(h, "docs", "编辑").click(); await flush();
  const warn = () => h.page.node.textContent.includes("会丢弃该服务已保存的凭证");
  h.input("mcp-form-authKind", "none", "change"); expect(warn()).toBe(true);
  h.dispose();
});
test("clearing headers on edit sends an empty object", async () => {
  const h = await setup();
  rowButton(h, "docs", "编辑").click(); await flush();
  h.byId("mcp-form-clearHeaders").checked = true; h.byId("mcp-form-clearHeaders").dispatch("change");
  h.button("保存 MCP 服务").click(); await flush();
  expect(writes(h)[0]!.options.body.headers).toEqual({});
  h.dispose();
});
test("allowing writes needs the acknowledgement dialog; cancel keeps the draft, confirm resubmits with acknowledged", async () => {
  let asked = 0;
  const h = await setup((path, options) => {
    if (options?.method === "PUT") { if (!options.body.acknowledged) { asked++; throw reject(409, { code: "confirmation_required", changes: ["write"] }); } return { ...crm }; }
    return undefined;
  });
  h.button("添加 MCP 服务").click(); await flush();
  h.input("mcp-form-serverId", "w"); h.input("mcp-form-label", "W"); h.input("mcp-form-url", "https://w.example.org/mcp");
  h.byId("mcp-form-allowWrite").checked = true; h.byId("mcp-form-allowWrite").dispatch("change");
  h.button("保存 MCP 服务").click(); await flush();
  expect(h.document.body.textContent).toContain("钉钉"); expect(h.document.body.textContent).toContain("确认");
  dialogButton(h, "取消").click(); await flush();
  expect(writes(h)).toHaveLength(1); expect(h.page.node.textContent).toContain("已取消"); expect(h.page.isDirty()).toBe(true);
  h.button("保存 MCP 服务").click(); await flush(); dialogButton(h, "确认并保存").click(); await flush();
  expect(writes(h).at(-1)!.options.body).toMatchObject({ readOnly: false, acknowledged: ["write"] });
  expect(asked).toBe(2); expect(h.notices).toContain("MCP 服务已保存。");
  h.dispose();
});
test("delete confirms, sends a JSON body, and lists agents when the service is in use", async () => {
  let inUse = true;
  const h = await setup((path, options) => { if (options?.method === "DELETE" && inUse) throw reject(409, { code: "in_use", agents: [{ agentId: "a1", displayName: "Reader" }, "Writer"] }); return undefined; });
  rowButton(h, "docs", "删除").click(); await flush(); dialogButton(h, "取消").click(); await flush(); expect(writes(h)).toHaveLength(0);
  rowButton(h, "docs", "删除").click(); await flush(); dialogButton(h, "确认删除").click(); await flush();
  expect(writes(h)[0]).toEqual({ path: "/mcp/servers/docs", options: { method: "DELETE", body: {} } });
  expect(h.page.node.textContent).toContain("仍被助手使用"); expect(h.page.node.textContent).toContain("Reader、Writer");
  inUse = false; rowButton(h, "docs", "删除").click(); await flush(); dialogButton(h, "确认删除").click(); await flush();
  expect(h.page.node.textContent).toContain("已删除");
  h.dispose();
});
test("test connection renders the tool table with read-only, write-confirm and blocked tiers", async () => {
  const h = await setup((path, options) => path === "/mcp/servers/docs/test" ? { ok: true, serverInfo: { name: "DocsSrv" }, tools: [
    { name: "search", readOnlyHint: true, confirm: false, allowed: true }, { name: "send_mail", readOnlyHint: false, confirm: true, allowed: true }, { name: "drop_table", confirm: false, allowed: false }] } : undefined);
  rowButton(h, "docs", "测试连接").click(); await flush();
  expect(writes(h)[0]).toEqual({ path: "/mcp/servers/docs/test", options: { method: "POST", body: {} } });
  const t = h.page.node.textContent;
  for (const head of ["工具名", "只读", "写操作（需确认）", "已屏蔽"]) expect(t).toContain(head);
  const cells = (name: string) => h.page.node.querySelectorAll("tr").find((r: any) => r.getAttribute("data-tool") === name)!.querySelectorAll("td").map((c: any) => c.textContent);
  expect(cells("search")).toEqual(["search", "是", "—", "—"]); expect(cells("send_mail")).toEqual(["send_mail", "否", "需确认", "—"]); expect(cells("drop_table")).toEqual(["drop_table", "未声明", "—", "已屏蔽"]);
  h.dispose();
});
test("failed test shows a reason text", async () => {
  const h = await setup(path => path.endsWith("/test") ? { ok: false, reason: "not_authenticated", tools: [] } : undefined);
  rowButton(h, "docs", "测试连接").click(); await flush(); expect(h.page.node.textContent).toContain("尚未配置凭证"); h.dispose();
});
test("bearer credential dialog posts the token once and clears it; clear credential asks first", async () => {
  const h = await setup();
  rowButton(h, "docs", "凭证").click(); await flush();
  const secretField = h.byId("mcp-credential-secret");
  h.input("mcp-credential-secret", SECRET); h.button("保存凭证").click(); await flush();
  expect(writes(h)[0]).toEqual({ path: "/mcp/servers/docs/credential", options: { method: "POST", body: { bearer: SECRET } } });
  expect(h.page.node.textContent).not.toContain(SECRET); expect(secretField.value).toBe("");
  rowButton(h, "docs", "凭证").click(); await flush(); h.button("清除凭证").click(); await flush(); dialogButton(h, "取消").click(); await flush();
  expect(writes(h)).toHaveLength(1);
  h.button("清除凭证").click(); await flush(); dialogButton(h, "确认清除").click(); await flush();
  expect(writes(h)[1]).toEqual({ path: "/mcp/servers/docs/credential", options: { method: "POST", body: { clear: true } } });
  h.dispose();
});
test("headless OAuth takes a one-time code and surfaces rejected codes in Chinese", async () => {
  let n = 0;
  const h = await setup((path, options) => { if (path.endsWith("/credential") && ++n === 1) throw reject(422, { code: "headless_code_rejected", message: "RAW" }); return undefined; });
  rowButton(h, "crm", "凭证").click(); await flush();
  expect(h.page.node.textContent).toContain("一次性授权码");
  h.input("mcp-credential-secret", "code-1"); h.button("保存凭证").click(); await flush();
  expect(writes(h)[0]!.options.body).toEqual({ code: "code-1" }); expect(h.page.node.textContent).toContain("授权码被拒绝"); expect(h.page.node.textContent).not.toContain("RAW");
  h.input("mcp-credential-secret", "code-2"); h.button("保存凭证").click(); await flush();
  expect(writes(h)[1]!.options.body).toEqual({ code: "code-2" });
  h.dispose();
});
test("browser OAuth: begin shows the URL, finish sends flowId and the pasted code; expired flows need a restart", async () => {
  let finishes = 0;
  const h = await setup((path, options) => {
    if (path.endsWith("/oauth/begin")) return { flowId: "flow-1", url: "https://auth.example.org/authorize?state=s" };
    if (path.endsWith("/oauth/finish")) { if (++finishes === 1) throw reject(410, { code: "flow_expired" }); return { ...web, credentialConfigured: true }; }
    return undefined;
  });
  rowButton(h, "web", "凭证").click(); await flush();
  h.input("mcp-credential-secret", "pasted"); h.button("完成授权").click(); await flush();
  expect(writes(h)).toHaveLength(0); expect(h.page.node.textContent).toContain("开始授权");
  h.button("开始授权").click(); await flush();
  expect(writes(h)[0]).toEqual({ path: "/mcp/servers/web/oauth/begin", options: { method: "POST", body: {} } });
  expect(h.page.node.textContent).toContain("https://auth.example.org/authorize?state=s");
  const link = h.page.node.querySelectorAll("a")[0]!; expect(link.getAttribute("rel")).toContain("noopener");
  h.input("mcp-credential-secret", "http://localhost/cb?code=abc"); h.button("完成授权").click(); await flush();
  expect(writes(h)[1]).toEqual({ path: "/mcp/servers/web/oauth/finish", options: { method: "POST", body: { flowId: "flow-1", code: "http://localhost/cb?code=abc" } } });
  expect(h.page.node.textContent).toContain("授权流程已过期");
  h.input("mcp-credential-secret", "again"); h.button("完成授权").click(); await flush();
  expect(writes(h)).toHaveLength(2); // the expired flow id was dropped: a new 开始授权 is required
  h.button("开始授权").click(); await flush(); h.input("mcp-credential-secret", "again"); h.button("完成授权").click(); await flush();
  expect(writes(h).at(-1)!.options.body).toEqual({ flowId: "flow-1", code: "again" });
  expect(h.page.node.textContent).toContain("凭证已保存");
  h.dispose();
});
test("an open form makes the page dirty and leaving asks first", async () => {
  const h = await setup(); h.button("添加 MCP 服务").click(); await flush(); expect(h.page.isDirty()).toBe(false);
  h.input("mcp-form-label", "typed"); expect(h.page.isDirty()).toBe(true);
  const leaving = h.page.beforeLeave(); await flush(); h.button("放弃并离开").click(); expect(await leaving).toBe(true); h.dispose();
});
test("error mapping gives Chinese text for MCP codes and never echoes server messages", () => {
  for (const [status, code, text] of [[409, "in_use", "仍被助手使用"], [410, "flow_expired", "已过期"], [400, "mcp_server_unknown", "不存在或不可用"], [422, "unsupported", "不支持"], [409, "already_exists", "已存在"], [400, "limit_reached", "上限"], [422, "headless_response_unrecognised", "无法识别"], [400, "invalid_code", "授权码无效"]] as const) {
    const e = responseError(status, { code, message: "RAW SERVER TEXT" });
    expect(e.code).toBe(code); expect(e.message).toContain(text); expect(e.message).not.toContain("RAW");
  }
  expect(responseError(409, { code: "confirmation_required", changes: ["mcpServers+:crm"] }).extra).toEqual({ changes: ["mcpServers+:crm"] });
});

test("editing a headless OAuth server without touching OAuth fields re-sends the same auth object", async () => {
  const full = { ...crm, auth: { kind: "oauth", headless: true, clientId: "cid", resource: "https://crm.example.org/mcp", authorizationServer: "https://auth.example.org/", scopes: ["read", "write"],
    headlessConfig: { endpoint: "https://crm.example.org/headless", tool: "redeem", codeArgument: "otp" } }, readOnly: true };
  const h = await setup(undefined, [full]);
  rowButton(h, "crm", "编辑").click(); await flush();
  h.input("mcp-form-label", "CRM 2"); h.button("保存 MCP 服务").click(); await flush();
  expect(writes(h)[0]!.options.body.auth).toEqual({ kind: "oauth", clientId: "cid", resource: "https://crm.example.org/mcp", authorizationServer: "https://auth.example.org/", scopes: ["read", "write"],
    headless: { endpoint: "https://crm.example.org/headless", tool: "redeem", codeArgument: "otp" } });
  h.dispose();
});

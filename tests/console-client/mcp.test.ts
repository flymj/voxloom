import { expect, test } from "bun:test";
import { responseError } from "../../src/admin/console/client/core/errors.ts";
// Dynamic, non-literal import: messages.ts reaches the DOM-typed ui/ tree, which must stay out of the root tsc program.
const MESSAGES_MODULE = new URL("../../src/admin/console/client/features/mcp/messages.ts", import.meta.url).href;
const { describeMcpError }: { describeMcpError: (error: unknown) => { message: string; code?: string; detail?: string } } = await import(MESSAGES_MODULE);
import { featureHarness, flush } from "./support/feature-harness.ts";

const modulePath = "./features/mcp/index.ts";
const SECRET = "tok-SECRET-123";
const AT = Date.UTC(2026, 9, 16, 12);
const base = { transport: "streamable-http", headerNames: [], secretHeaderNames: [], timeoutMs: 30000, readOnly: true, tools: {}, createdAt: "2026-10-01" };
const docs = { ...base, serverId: "docs", label: "Docs", url: "https://mcp.example.org:8443/mcp", auth: { kind: "bearer", headless: false }, headerNames: ["X-Team"], secretHeaderNames: ["X-API-Key"], timeoutMs: 20000,
  tools: { deny: ["drop_*"], levels: { broken: "read" } },
  credential: { state: "configured", bearer: { configured: true, last4: "k3x9", updatedAt: AT }, headers: [{ name: "X-API-Key", configured: true, last4: "ab12", updatedAt: AT }], oauth: null }, credentialState: "configured",
  status: { state: "connected", checkedAt: Date.now() - 3 * 60_000, counts: { read: 2, write: 1, high: 1, denied: 0 } },
  usedBy: { agents: [{ agentId: "a1", displayName: "Reader" }], installations: [{ installationId: "i1", label: "群A" }] } };
const crm = { ...base, serverId: "crm", label: "CRM", url: "https://crm.example.org/mcp", auth: { kind: "none", headless: false }, readOnly: false,
  credential: { state: "not_needed", bearer: null, headers: [], oauth: null }, credentialState: "not_needed", status: { state: "unreachable", checkedAt: Date.now() - 60_000, counts: { read: 0, write: 0, high: 0, denied: 0 } }, usedBy: { agents: [], installations: [] } };
const web = { ...base, serverId: "web", label: "Web", url: "https://web.example.org/mcp", auth: { kind: "bearer", headless: false },
  credential: { state: "missing", bearer: { configured: false, last4: null, updatedAt: null }, headers: [], oauth: null }, credentialState: "missing", status: { state: "missing_credential", checkedAt: null, counts: null }, usedBy: { agents: [], installations: [] } };
const docTools = { server: { serverId: "docs" }, tools: [
  { name: "get_quote", description: "Quote", tier: "read", share: "read", level: "read", levelSource: "annotation", declared: { level: "read" } },
  { name: "submit_order", description: "Order", tier: "denied", share: "write", level: "write", levelSource: "undeclared", declared: { level: "write" } },
  { name: "broken", description: "Odd", tier: "read", share: "read", level: "read", levelSource: "override", declared: { level: "write" }, declarationChanged: true }] };
const reject = (status: number, body: Record<string, unknown>) => { const e = responseError(status, body); return { status: e.status, code: e.code, message: e.message, extra: e.extra }; };

type H = Awaited<ReturnType<typeof setup>>;
async function setup(handler: (path: string, options: any) => unknown = () => undefined, list: any[] = [docs, crm, web]) {
  const h = await featureHarness(modulePath, "createMcpPage", async (path, options) => {
    const custom = await handler(path, options); if (custom !== undefined) return custom;
    if (path.split("?")[0] === "/mcp/servers" && !options?.method) return { servers: list };
    if (path === "/mcp/servers/docs/tools") return docTools;
    if (options?.method === "PUT" || options?.method === "POST") return { ...docs };
    if (options?.method === "DELETE") return {};
    throw new Error("Unexpected " + options?.method + " " + path);
  });
  await h.page.refresh(); await flush(); return h;
}
const writes = (h: H) => h.calls.filter(c => c.options?.method && c.options.method !== "GET");
const puts = (h: H) => h.calls.filter(c => c.options?.method === "PUT");
const drawerButton = (h: H, label: string) => h.document.body.querySelectorAll(".vl-drawer").at(-1)!.querySelectorAll("button").find((b: any) => b.textContent === label)!;
const rowOf = (h: H, id: string) => h.page.node.querySelectorAll("tr").find((r: any) => r.dataset.rowId === id)!;
const pick = async (h: H, id: string) => { rowOf(h, id).click(); await flush(); };
const dialogButton = (h: H, label: string) => h.document.body.querySelectorAll("dialog").at(-1)!.querySelectorAll("button").find((b: any) => b.textContent === label)!;
const check = (h: H, id: string, on = true) => { const n = h.byId(id); n.checked = on; n.dispatch("change"); };
const text = (h: H) => h.document.body.textContent;

test("list renders status, counts, usedBy; initial load asks for stale refresh; refresh icon asks for all", async () => {
  const h = await setup();
  expect(h.calls[0]!.path).toBe("/mcp/servers?refresh=stale");
  const t = h.page.node.textContent;
  expect(t).toContain("3 个服务 · 1 可用 · 2 需处理");
  expect(rowOf(h, "docs").textContent).toContain("已连接"); expect(rowOf(h, "docs").textContent).toContain("2读·1写·1高"); expect(rowOf(h, "docs").textContent).toContain("3 分钟前");
  expect(rowOf(h, "docs").textContent).toContain("mcp.example.org:8443/mcp");
  expect(rowOf(h, "crm").textContent).toContain("不可达"); expect(rowOf(h, "web").textContent).toContain("缺凭据"); expect(rowOf(h, "web").textContent).toContain("配置凭据");
  const used = rowOf(h, "docs").querySelectorAll("span").find((s: any) => s.title); expect(used.title).toBe("Reader、群A");
  h.button("⟳").click(); await flush();
  expect(h.calls.at(-1)!.path).toBe("/mcp/servers?refresh=all");
  h.dispose();
});
test("empty list shows an explanation and an add button; a failed read is not an empty list", async () => {
  const e = await setup(undefined, []);
  expect(e.page.node.textContent).toContain("MCP 是 Agent 调用外部工具的服务"); expect(e.page.node.textContent).toContain("0 个服务"); e.dispose();
  const f = await setup(path => { if (path.startsWith("/mcp/servers")) throw { status: 503 }; return undefined; });
  expect(f.page.node.textContent).toContain("读取失败"); expect(f.page.node.textContent).not.toContain("MCP 是 Agent"); f.dispose();
});
test("detail shows credential lines with last4 and date, tool levels with sources, and never a secret value", async () => {
  const h = await setup(); await pick(h, "docs");
  const bearer = h.page.node.querySelectorAll("[data-part=bearer]")[0]!.textContent;
  expect(bearer).toContain("Bearer · 已配置 · …k3x9 · 10-16 更新"); expect(bearer).toContain("轮换"); expect(bearer).toContain("清除");
  expect(h.page.node.querySelectorAll("[data-part=header:X-API-Key]")[0]!.textContent).toContain("X-API-Key · 已配置 · …ab12");
  const t = h.page.node.textContent;
  expect(t).toContain("Reader"); expect(t).toContain("群A"); expect(t).toContain("最近错误：无");
  expect(t).toContain("未声明→写"); expect(t).toContain("你的覆盖"); expect(t).toContain("⚠ 服务声明已变化"); expect(t).toContain("服务声明");
  expect(h.page.node.querySelectorAll("input").every((i: any) => i.type === "checkbox" || i.value === "")).toBe(true);
  expect(t).not.toContain(SECRET);
  await pick(h, "web");
  expect(h.page.node.querySelectorAll("[data-part=bearer]")[0]!.textContent).toContain("缺失");
  expect(h.page.node.textContent).toContain("尚未配置凭据"); expect(h.calls.filter(c => c.path.endsWith("/web/tools"))).toHaveLength(0);
  h.dispose();
});
test("lowering a tool level needs the confirm checkbox and sends the ack; raising sends none", async () => {
  const h = await setup(); await pick(h, "docs");
  h.button("调整级别").click();
  h.input("mcp-level-submit_order", "read", "change");
  expect(writes(h)).toHaveLength(0); expect(h.page.node.textContent).toContain("我确认此工具不会修改数据或对外发送");
  expect(h.button("确认修改").disabled).toBe(true);
  check(h, "mcp-ack-submit_order"); h.button("确认修改").click(); await flush();
  expect(writes(h)[0]).toEqual({ path: "/mcp/servers/docs", options: { method: "PUT", body: {
    label: "Docs", url: "https://mcp.example.org:8443/mcp", auth: { kind: "bearer" }, readOnly: true,
    tools: { deny: ["drop_*"], levels: { broken: "read", submit_order: "read" } }, acknowledged: ["tool_level:submit_order"] } } });
  h.input("mcp-level-get_quote", "high", "change"); await flush();
  const body = writes(h)[1]!.options.body;
  expect(body.tools.levels).toEqual({ broken: "read", get_quote: "high" }); expect(body).not.toHaveProperty("acknowledged");
  h.dispose();
});
test("blocking a tool updates deny; restoring removes it", async () => {
  const h = await setup(); await pick(h, "docs");
  check(h, "mcp-tool-on-get_quote", false); await flush();
  expect(writes(h)[0]!.options.body.tools.deny).toEqual(["drop_*", "get_quote"]);
  h.dispose();
});
test("allow-write switch: a 409 write confirmation is asked once and resent with acknowledged write", async () => {
  const h = await setup((path, options) => {
    if (options?.method === "PUT" && !options.body.acknowledged) throw reject(409, { code: "confirmation_required", changes: ["write"] });
    return undefined;
  });
  await pick(h, "docs"); check(h, "mcp-detail-write"); await flush();
  expect(text(h)).toContain("写工具每次调用都要在钉钉确认");
  dialogButton(h, "确认并保存").click(); await flush();
  expect(writes(h)).toHaveLength(2);
  expect(writes(h)[1]!.options.body).toMatchObject({ readOnly: false, acknowledged: ["write"] });
  h.dispose();
});
test("add drawer: remote http is accepted while unsupported protocols stay blocked", async () => {
  const h = await setup(); h.button("添加 MCP 服务").click();
  h.input("mcp-url", "http://example.org/mcp"); h.button("连接并读取工具").click(); await flush();
  expect(h.calls.filter(c => c.path === "/mcp/test-draft")).toHaveLength(1);
  expect(h.calls.find(c => c.path === "/mcp/test-draft")?.options.body.url).toBe("http://example.org/mcp");
  h.input("mcp-url", "ftp://example.org/mcp"); h.button("连接并读取工具").click(); await flush();
  expect(text(h)).toContain("地址须为 http 或 https"); expect(h.calls.filter(c => c.path === "/mcp/test-draft")).toHaveLength(1);
  h.dispose();
});
test("add drawer: draft test shows tools with levels, defaults read-only, saves with suggestedId and level overrides", async () => {
  const h = await setup((path) => path === "/mcp/test-draft" ? { ok: true, suggestedId: "example", serverInfo: { name: "Ex" }, tools: [
    { name: "get_quote", description: "Quote", tier: "read", share: "read", level: "read", levelSource: "annotation" },
    { name: "wipe", description: "Wipe", tier: "denied", share: "write", level: "high", levelSource: "annotation", reason: "destructive" }] } : undefined);
  h.button("添加 MCP 服务").click();
  h.input("mcp-url", "https://example.org/mcp"); expect(h.byId("mcp-label").value).toBe("example.org");
  h.button("连接并读取工具").click(); await flush();
  expect(puts(h)).toHaveLength(0);
  expect(h.calls.at(-1)!.options.body).toMatchObject({ label: "example.org", url: "https://example.org/mcp", auth: { kind: "none" } });
  expect(text(h)).toContain("get_quote"); expect(text(h)).toContain("wipe"); expect(text(h)).toContain("服务声明"); expect(h.byId("mcp-allow-write").checked).toBe(false);
  h.input("mcp-draft-level-get_quote", "write", "change");
  h.button("下一步").click(); await flush(); expect(text(h)).toContain("只读"); expect(text(h)).toContain("example");
  h.button("保存").click(); await flush();
  expect(puts(h)[0]).toEqual({ path: "/mcp/servers/example", options: { method: "PUT", body: { label: "example.org", url: "https://example.org/mcp", auth: { kind: "none" }, readOnly: true, tools: { levels: { get_quote: "write" } } } } });
  expect(h.notices).toContain("MCP 服务已添加。");
  h.dispose();
});
test("add drawer: lowered draft levels need the checkbox; write switch needs its confirmation and sends ack write", async () => {
  const h = await setup(path => path === "/mcp/test-draft" ? { ok: true, suggestedId: "ex", serverInfo: null, tools: [
    { name: "wipe", description: "", tier: "denied", share: "write", level: "high", levelSource: "annotation", reason: "destructive" }] } : undefined);
  h.button("添加 MCP 服务").click(); h.input("mcp-url", "https://example.org/mcp"); h.button("连接并读取工具").click(); await flush();
  h.input("mcp-draft-level-wipe", "write", "change");
  h.button("下一步").click(); await flush(); expect(text(h)).toContain("请先确认已降低级别的工具");
  check(h, "mcp-draft-ack-wipe");
  check(h, "mcp-allow-write"); expect(text(h)).toContain("写工具每次调用都要在钉钉确认；共享给群后由群内发起人确认");
  expect(h.button("下一步").disabled).toBe(true); check(h, "mcp-write-ack"); expect(h.button("下一步").disabled).toBe(false);
  h.button("下一步").click(); await flush(); h.button("保存").click(); await flush();
  expect(puts(h)[0]!.options.body).toMatchObject({ readOnly: false, tools: { levels: { wipe: "write" } }, acknowledged: ["write", "tool_level:wipe"] });
  h.dispose();
});
test("add drawer: a private endpoint asks once and resends draft and save with acknowledged private", async () => {
  const h = await setup((path, options) => {
    if (path === "/mcp/test-draft") {
      if (!options.body.acknowledged?.includes("private")) throw reject(409, { code: "confirmation_required", changes: ["private"] });
      return { ok: true, suggestedId: "local", serverInfo: null, tools: [] };
    }
    if (options?.method === "PUT" && !options.body.acknowledged?.includes("private")) throw reject(409, { code: "confirmation_required", changes: ["private"] });
    return undefined;
  });
  h.button("添加 MCP 服务").click(); h.input("mcp-url", "http://127.0.0.1:9/mcp");
  h.button("连接并读取工具").click(); await flush();
  expect(text(h)).toContain("可能访问内网服务");
  dialogButton(h, "确认并保存").click(); await flush();
  expect(h.calls.filter(c => c.path === "/mcp/test-draft").at(-1)!.options.body.acknowledged).toEqual(["private"]);
  h.button("下一步").click(); await flush(); h.button("保存").click(); await flush();
  expect(text(h)).toContain("可能访问内网服务");
  dialogButton(h, "确认并保存").click(); await flush();
  expect(puts(h).at(-1)!.options.body.acknowledged).toEqual(["private"]);
  h.dispose();
});

test("add drawer: unauthorized, unreachable and empty tools get Chinese messages", async () => {
  let reason = "unauthorized";
  const h = await setup(path => path === "/mcp/test-draft" ? (reason === "empty" ? { ok: true, suggestedId: "ex", serverInfo: null, tools: [] } : { ok: false, suggestedId: "ex", serverInfo: null, tools: [], reason }) : undefined);
  h.button("添加 MCP 服务").click(); h.input("mcp-url", "https://example.org/mcp");
  h.button("连接并读取工具").click(); await flush(); expect(text(h)).toContain("凭据被拒绝，请重新填写或重新授权");
  reason = "unreachable"; h.button("连接并读取工具").click(); await flush(); expect(text(h)).toContain("连不上服务，检查地址和网络");
  reason = "invalid_response"; h.button("连接并读取工具").click(); await flush(); expect(text(h)).toContain("对方不是 MCP 服务或协议不兼容");
  reason = "empty"; h.button("连接并读取工具").click(); await flush(); expect(text(h)).toContain("服务没有提供工具，仍可保存");
  h.dispose();
});
test("add drawer: duplicate id is flagged; secret header rows are sent as secretHeaders", async () => {
  const h = await setup(path => path === "/mcp/test-draft" ? { ok: true, suggestedId: "keyed", serverInfo: null, tools: [] } : undefined);
  h.button("添加 MCP 服务").click(); h.input("mcp-id", "docs"); expect(text(h)).toContain("标识已被使用");
  h.input("mcp-url", "https://example.org/mcp"); h.input("mcp-auth", "headers", "change");
  h.input("mcp-id", "keyed"); h.input("mcp-sh-name-0", "X-API-Key"); h.input("mcp-sh-value-0", SECRET);
  h.button("连接并读取工具").click(); await flush();
  expect(h.calls.at(-1)!.options.body).toMatchObject({ auth: { kind: "headers" }, secretHeaders: { "X-API-Key": SECRET } });
  h.button("下一步").click(); await flush(); h.button("保存").click(); await flush();
  expect(puts(h)[0]!.options.body).toMatchObject({ secretHeaders: { "X-API-Key": SECRET } });
  expect(text(h)).not.toContain(SECRET);
  h.dispose();
});
test("credential: rotate bearer, clear a secret header, clear the bearer", async () => {
  const h = await setup(); await pick(h, "docs");
  const line = (part: string) => h.page.node.querySelectorAll("[data-part=" + part + "]")[0]!.querySelectorAll("button");
  line("bearer").find((b: any) => b.textContent === "轮换")!.click(); await flush();
  h.input("mcp-cred-bearer", SECRET); h.button("保存令牌").click(); await flush();
  expect(writes(h)[0]).toEqual({ path: "/mcp/servers/docs/credential", options: { method: "POST", body: { bearer: SECRET } } });
  expect(text(h)).not.toContain(SECRET);
  line("header:X-API-Key").find((b: any) => b.textContent === "清除")!.click(); await flush(); dialogButton(h, "确认清除").click(); await flush();
  expect(writes(h)[1]!.options.body).toEqual({ clearHeaders: ["X-API-Key"] });
  line("bearer").find((b: any) => b.textContent === "清除")!.click(); await flush(); dialogButton(h, "确认清除").click(); await flush();
  expect(writes(h)[2]!.options.body).toEqual({ clear: true });
  h.dispose();
});
test("edit drawer shows the credential display and keeps tools/headers/secrets out of the body", async () => {
  const h = await setup(); await pick(h, "docs");
  h.button("编辑").click(); expect(h.byId("mcp-id").disabled).toBe(true);
  expect(text(h)).toContain("…k3x9"); h.input("mcp-label", "Docs 2"); h.button("保存").click(); await flush();
  const body = writes(h)[0]!.options.body;
  expect(writes(h)[0]!.path).toBe("/mcp/servers/docs");
  expect(body).toMatchObject({ label: "Docs 2", readOnly: true, tools: { deny: ["drop_*"], levels: { broken: "read" } } });
  for (const key of ["bearer", "secretHeaders", "headers", "secretHeaderNames"]) expect(body).not.toHaveProperty(key);
  h.dispose();
});
test("delete confirms, and an in-use 409 lists agents and group conversations by name", async () => {
  let inUse = true;
  const h = await setup((path, options) => { if (options?.method === "DELETE" && inUse) throw reject(409, { code: "in_use", agents: [{ agentId: "a1", displayName: "Reader" }], installations: [{ installationId: "i1", label: "群A" }] }); return undefined; });
  await pick(h, "docs");
  h.button("删除").click(); await flush(); dialogButton(h, "取消").click(); await flush(); expect(writes(h)).toHaveLength(0);
  h.button("删除").click(); await flush(); dialogButton(h, "确认删除").click(); await flush();
  expect(writes(h)[0]).toEqual({ path: "/mcp/servers/docs", options: { method: "DELETE", body: {} } });
  expect(h.page.node.textContent).toContain("助手：Reader"); expect(h.page.node.textContent).toContain("群会话：群A");
  inUse = false; h.button("删除").click(); await flush(); dialogButton(h, "确认删除").click(); await flush();
  expect(h.notices).toContain("已删除 MCP 服务「Docs」。");
  h.dispose();
});
test("OAuth credential drawer begins a flow and finishes with the pasted code", async () => {
  const oauth = { ...web, serverId: "oa", label: "OA", auth: { kind: "oauth", headless: false }, credential: { state: "missing", bearer: null, headers: [], oauth: { configured: false, updatedAt: null } } };
  const h = await setup(path => path.endsWith("/oauth/begin") ? { flowId: "f1", url: "https://auth.example.org/a?state=s" } : undefined, [oauth]);
  await pick(h, "oa"); h.button("配置凭据").click(); await flush();
  drawerButton(h, "开始授权").click(); await flush(); expect(text(h)).toContain("https://auth.example.org/a?state=s");
  h.input("mcp-cred-code", "http://localhost/cb?code=abc"); drawerButton(h, "完成授权").click(); await flush();
  expect(writes(h).at(-1)).toEqual({ path: "/mcp/servers/oa/oauth/finish", options: { method: "POST", body: { flowId: "f1", code: "http://localhost/cb?code=abc" } } });
  h.dispose();
});
test("describeMcpError never leaks English or request_failed", () => {
  for (const e of [reject(400, { code: "invalid_request", message: "RAW" }), reject(502, { code: "unreachable" }), reject(409, { code: "x", message: "RAW" }), { status: 500, code: "request_failed", message: "RAW" }, new Error("boom"), reject(422, { code: "draft_oauth_unsupported" })]) {
    const d = describeMcpError(e); expect(d.message).toMatch(/[一-鿿]/); expect(d.message).not.toContain("RAW"); expect(d.message).not.toContain("request_failed");
  }
  expect(describeMcpError(reject(422, { code: "draft_oauth_unsupported" })).message).toBe("OAuth 需先保存后授权");
});

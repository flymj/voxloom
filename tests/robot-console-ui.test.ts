import { expect, test } from "bun:test";
import { CONSOLE_HTML, CONSOLE_JS } from "../src/admin/console-assets.ts";

const agent = { agentId: "agent-uuid", kind: "local", enabled: true, displayName: "发布助手", capabilityPacks: ["assistant"], instructions: "Help", revision: 2 };
const robot = { robotId: "robot-uuid", displayName: "运维群", aliases: ["ops"], securityMode: "sign", credentialStatus: "ok", ratePerMinute: 15, sendsLastMinute: 2, health: "unknown", blockedUntil: 0, bindingCount: 1, revision: 3, enabled: true };
const binding = { bindingId: "binding-uuid", agentId: agent.agentId, robotId: robot.robotId, enabled: true, confirmMode: "intent", requesterHourlyQuota: 10, dailyCap: 100, revision: 4 };
const impact = { agentId: agent.agentId, conversationCount: 7, autoBindingChannels: ["自动渠道"], message: "所有能使用此 Agent 的会话都可以请求推送" };
type Request = { path: string; method: string; body: any; options: any };
type Stub = (request: Request) => Response | Promise<Response> | undefined;
function defaults(path: string) {
  if (path.endsWith("/session")) return { user: { userId: "alice", displayName: "Alice" }, operator: false };
  if (path.endsWith("/overview")) return { agents: {}, channels: {}, installations: {}, tasks: { states: {} } };
  if (path.endsWith("/tasks")) return { total: 0, states: {} };
  if (path.endsWith("/agents")) return [agent];
  if (path.endsWith("/robots")) return [robot];
  if (path.includes("/robot-bindings/impact?")) return impact;
  if (path.includes("/robot-bindings")) return [binding];
  if (path.endsWith("/robots/" + robot.robotId)) return { robot, bindings: [binding] };
  if (path.endsWith("/models")) return { providers: {}, catalog: {} };
  return [];
}
function attrs(source: string) {
  return Object.fromEntries([...source.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(match => [match[1]!, match[2] ?? ""]));
}
// Minimal DOM, including parsed current form fields. Only HTTP is stubbed;
// event handlers and all rendering/submission logic come from the shipped JS.
function harness(stub?: Stub) {
  const nodes = new Map<string, any>(), calls: Request[] = [], stored = new Map<string, string>();
  let fields: any[] = [], currentForm: any = null;
  function node(selector: string): any {
    if (!nodes.has(selector)) {
      let html = "";
      const n: any = { value: "", defaultValue: "", textContent: "", hidden: false, disabled: false, open: false, dataset: {}, style: {}, listeners: new Map(), classList: { toggle() {}, add() {}, remove() {} },
        addEventListener(name: string, cb: Function) { this.listeners.set(name, cb); }, focus() {}, setAttribute() {}, removeAttribute() {}, reset() {}, reportValidity: () => true,
        querySelector: node, querySelectorAll: () => [], replaceChildren() { this.innerHTML = ""; },
        close() { this.open = false; this.listeners.get("close")?.(); }, showModal() { this.open = true; },
      };
      Object.defineProperty(n, "innerHTML", { get: () => html, set: (value: string) => {
        html = value;
        if (selector !== "#editor-body") return;
        if (currentForm) currentForm.isConnected = false;
        fields = [];
        const form = value.match(/<form\b([^>]*)>/);
        currentForm = form ? { ...node("#editor-form"), dataset: {} } : null;
        if (currentForm) {
          nodes.set("#editor-form", currentForm);
          currentForm.dataset = Object.fromEntries(Object.entries(attrs(form![1]!)).filter(([key]) => key.startsWith("data-")).map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase()), value]));
          currentForm.isConnected = true;
          const ownFields = fields;
          currentForm.querySelectorAll = (selector: string) => select(ownFields, selector);
          currentForm.querySelector = (selector: string) => select(ownFields, selector)[0] || null;
        }
        for (const match of value.matchAll(/<(input|select|textarea)\b([^>]*)(?:>([\s\S]*?)<\/\1>)?/g)) {
          const a = attrs(match[2]!); if (!a.name) continue;
          const options = [...(match[3] || "").matchAll(/<option\b([^>]*)>/g)].map(m => attrs(m[1]!));
          const f: any = { ...a, value: a.value ?? ((options.find(o => "selected" in o) || options[0])?.value ?? match[3] ?? ""), defaultValue: a.value || "", checked: "checked" in a, disabled: "disabled" in a, dataset: {}, closest: () => currentForm };
          fields.push(f);
        }
      }});
      nodes.set(selector, n);
    }
    return nodes.get(selector);
  }
  function select(list: any[], selector: string) { return list.filter(f => {
    const name = selector.match(/name="([^"]+)"/)?.[1];
    return (!name || f.name === name) && (!selector.includes(":checked") || f.checked) && (!selector.includes('type="password"') || f.type === "password");
  }); }
  const query = (selector: string) => select(fields, selector);
  node("#editor-body").querySelectorAll = (s: string) => query(s);
  node("#editor-form").querySelectorAll = (s: string) => query(s);
  node("#editor-form").querySelector = (s: string) => query(s)[0] || null;
  const document = { querySelector: node, querySelectorAll: () => [], body: node("body"), listeners: new Map(), addEventListener(name: string, cb: Function) { this.listeners.set(name, cb); } };
  const confirmations: string[] = [];
  const window = { location: { hash: "", pathname: "/", search: "" }, scrollTo() {}, confirm: (message: string) => { confirmations.push(message); return true; }, localStorage: { getItem: (k: string) => stored.get(k), setItem: (k: string, v: string) => stored.set(k, v), removeItem: (k: string) => stored.delete(k) } };
  const source = CONSOLE_JS.replace(/(?:restoreSession|boot)\(\);\s*$/, "");
  const ui = new Function("document", "window", "location", "fetch", "history", "FormData", "setTimeout", source + "\nreturn { state, boot, render, openForm, submitForm, closeDialog, clearSession };")(document, window, window.location, async (path: string, options: any) => {
    const request = { path, method: options.method, body: options.body ? JSON.parse(options.body) : undefined, options }; calls.push(request);
    return await stub?.(request) ?? Response.json(defaults(path));
  }, { replaceState() {} }, function(form: any) {
    if (form.values) return form.values;
    const data = new FormData(); for (const f of form.querySelectorAll("input, select, textarea")) if (!f.disabled && (f.type !== "checkbox" || f.checked)) data.append(f.name, f.value); return data;
  }, () => 0);
  Object.assign(ui.state, { user: { userId: "alice" }, agents: [agent], view: "agents", overview: defaults("/overview") });
  const click = (dataset: Record<string, string>) => document.listeners.get("click")({ target: { closest: () => ({ dataset, closest: () => currentForm }) } });
  const change = async (name: string, value: string) => { const f = query(`[name="${name}"]`)[0]; expect(f).toBeDefined(); f.value = value; await document.listeners.get("change")({ target: f }); };
  function fill(values: Record<string, string>) { for (const [name, value] of Object.entries(values)) { const f = query(`[name="${name}"]`)[0]; expect(f).toBeDefined(); f.value = value; } }
  const submit = () => ui.submitForm(currentForm);
  return { ui, node, calls, click, change, fill, submit, query, window, confirmations, stored, document, form: () => currentForm };
}
async function elements(html: string, selector: string) {
  const values: Record<string, string>[] = [];
  await new HTMLRewriter().on(selector, { element(e) { values.push(Object.fromEntries(e.attributes)); } }).transform(new Response(html)).text();
  return values;
}
const tick = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

for (const operator of [false, true]) test(`群机器人 navigation and public read routes, operator=${operator}`, async () => {
  const h = harness(); h.ui.state.operator = operator;
  expect(await elements(CONSOLE_HTML, '[data-view="robots"]')).toEqual([expect.not.objectContaining({ hidden: "" })]);
  await h.click({ view: "robots" });
  expect(h.calls.some(c => c.path.endsWith("/robots") && c.method === "GET")).toBe(true);
  const html = h.node("#content").innerHTML;
  for (const text of ["群机器人", "单向", "推送目标", "运维群", "ops", "未测试", "15", "2", "绑定", "冷却"]) expect(html).toContain(text);
  expect(html).not.toContain("正常");
  await h.click({ action: "robot-edit", id: robot.robotId });
  expect(h.calls.some(c => c.path.endsWith("/robots/" + robot.robotId))).toBe(true);
  expect(h.query('input[type="password"]')).toHaveLength(0);
});

test("optional robot read failure is recoverable, not an empty success or global disconnect", async () => {
  let fail = true;
  const h = harness(r => r.path.endsWith("/robots") ? Response.json(fail ? { message: "private failure" } : [], { status: fail ? 503 : 200 }) : undefined);
  await h.click({ view: "robots" });
  expect(h.node("#content").innerHTML).toContain("读取失败"); expect(h.ui.state.stale).toBe(false);
  expect(h.node("#content").innerHTML).not.toContain("还没有群机器人");
  fail = false; await h.click({ action: "robots-refresh" });
  expect(h.node("#content").innerHTML).toContain("还没有群机器人");
  await h.click({ action: "robot-create" }); expect(h.node("#editor-title").textContent).toContain("添加");
});

for (const mode of ["sign", "keyword"]) test(`register ${mode}: masked empty fields, exact POST, cleared and no test send`, async () => {
  const h = harness(r => r.method === "POST" ? Response.json(robot) : undefined);
  await h.click({ action: "robot-create" });
  expect(h.query('[name="securityMode"]')[0].value).toBe("sign");
  expect(h.query('[name="ratePerMinute"]')[0]).toMatchObject({ value: "15", max: "19" });
  if (mode === "keyword") {
    h.fill({ accessToken: "discard-token", secret: "SECdiscard" }); const detached = h.query('input[type="password"]');
    await h.change("securityMode", "keyword");
    expect(detached.every(f => f.value === "")).toBe(true);
  }
  const credentials = h.query('input[type="password"]');
  expect(credentials).toHaveLength(2); expect(credentials.every(f => f.value === "")).toBe(true);
  h.fill({ displayName: "运维群", aliases: "ops, 运维", accessToken: "dummy-access", [mode === "sign" ? "secret" : "keyword"]: "dummy-security" });
  await h.submit();
  expect(h.calls.filter(c => c.method === "POST")).toEqual([expect.objectContaining({ path: "/api/admin/v1/robots", body: { displayName: "运维群", aliases: ["ops", "运维"], securityMode: mode, accessToken: "dummy-access", [mode === "sign" ? "secret" : "keyword"]: "dummy-security", ratePerMinute: 15 } })]);
  expect(credentials.every(f => f.value === "" && f.defaultValue === "")).toBe(true);
  expect(h.node("#editor").open).toBe(false); expect(JSON.stringify(h.ui.state)).not.toContain("dummy-"); expect(h.stored.size).toBe(0);
});

test("metadata PATCH never contains credentials; rotation 409 closes, clears, reloads and never retries", async () => {
  const h = harness(r => r.path.endsWith("/rotate") ? Response.json({ message: "dummy-access SECdummy" }, { status: 409 }) : undefined);
  await h.click({ action: "robot-edit", id: robot.robotId });
  h.fill({ displayName: "改名", aliases: "new", ratePerMinute: "19" }); await h.submit();
  expect(h.calls.find(c => c.method === "PATCH")?.body).toEqual({ expectedRevision: 3, displayName: "改名", aliases: ["new"], ratePerMinute: 19 });
  await h.click({ action: "robot-rotate", id: robot.robotId });
  expect(h.query('input[type="password"]').every(f => f.value === "")).toBe(true);
  h.fill({ accessToken: "dummy-access", secret: "SECdummy" }); const fields = h.query('input[type="password"]'); await h.submit();
  const rotations = h.calls.filter(c => c.path.endsWith("/rotate")); expect(rotations).toHaveLength(1);
  expect(rotations[0]?.body).toEqual({ expectedRevision: 3, securityMode: "sign", accessToken: "dummy-access", secret: "SECdummy" });
  expect(fields.every(f => f.value === "")).toBe(true); expect(h.node("#editor").open).toBe(false);
  expect(h.node("#toast").textContent).toContain("重新"); expect(h.node("#toast").textContent).not.toContain("dummy");
  expect(h.calls.at(-1)?.method).toBe("GET");
});

for (const outcome of ["delivered", "transient", "throttled", "rate_limited", "blocked", "robot_rejected", "message_rejected", "outcome_unknown"]) test(`explicit test confirmation and outcome=${outcome}`, async () => {
  const h = harness(r => r.path.endsWith("/test") ? Response.json({ robotId: robot.robotId, outcome, message: "<b>detail</b> access_token=private-token", robot }) : undefined);
  await h.click({ view: "robots" }); h.calls.length = 0;
  h.window.confirm = () => false; await h.click({ action: "robot-test", id: robot.robotId }); expect(h.calls).toEqual([]);
  h.window.confirm = message => { h.confirmations.push(message); return true; }; await h.click({ action: "robot-test", id: robot.robotId });
  expect(h.confirmations[0]).toContain("发送");
  expect(h.calls.filter(c => c.method === "POST")).toEqual([expect.objectContaining({ path: "/api/admin/v1/robots/robot-uuid/test", body: {} })]);
  const text = h.node("#editor-title").textContent + h.node("#editor-body").innerHTML;
  expect(text).toContain(outcome === "delivered" ? "已送达" : outcome === "outcome_unknown" ? "可能已经送达" : "未送达");
  expect(text).not.toContain("<b>detail</b>"); expect(text).not.toContain("private-token");
  if (outcome === "outcome_unknown") expect(text).toContain("不会自动重试");
});

test("test network failure does not report delivered or retry; remove confirms and toggle uses revision", async () => {
  const h = harness(r => r.path.endsWith("/test") ? Promise.reject(new Error("dummy-secret")) : undefined);
  await h.click({ view: "robots" }); await h.click({ action: "robot-test", id: robot.robotId });
  expect(h.node("#toast").textContent).not.toContain("dummy-secret"); expect(h.node("#toast").textContent).toContain("可能");
  await h.click({ action: "robot-toggle", id: robot.robotId }); expect(h.calls.find(c => c.method === "PATCH")?.body).toEqual({ expectedRevision: 3, enabled: false });
  h.window.confirm = () => false; await h.click({ action: "robot-remove", id: robot.robotId }); expect(h.calls.some(c => c.path.endsWith("/remove"))).toBe(false);
  h.window.confirm = () => true; await h.click({ action: "robot-remove", id: robot.robotId }); expect(h.calls.find(c => c.path.endsWith("/remove"))?.body).toEqual({ expectedRevision: 3 });
});

test("Agent bindings load authoritative impact, no default robot, POST and independent policy PATCH/unbind", async () => {
  const spare = { ...robot, robotId: "spare", displayName: "发布群" };
  const h = harness(r => r.path.endsWith("/robots") ? Response.json([robot, spare, { ...robot, robotId: "disabled", enabled: false }]) : r.method === "POST" && r.path.endsWith("/robot-bindings") ? Response.json({ binding, impact }) : undefined);
  h.ui.render(); expect(h.node("#content").innerHTML).toContain('data-action="agent-robots"');
  await h.click({ action: "agent-robots", id: agent.agentId });
  expect(h.calls.some(c => c.path === "/api/admin/v1/robot-bindings/impact?agentId=agent-uuid")).toBe(true);
  const panel = h.node("#editor-body").innerHTML;
  for (const text of ["7", "自动渠道", "所有", "Chat", "把结论推送到", "运维群"]) expect(panel).toContain(text);
  await h.click({ action: "robot-binding-add" });
  const options = await elements(h.node("#editor-body").innerHTML, 'select[name="robotId"] option');
  expect(options.map(o => o.value)).toEqual(["", "spare"]); expect(options.some(o => "selected" in o && o.value)).toBe(false);
  h.fill({ robotId: "spare", confirmMode: "always", requesterHourlyQuota: "12", dailyCap: "120" }); await h.submit();
  expect(h.calls.find(c => c.method === "POST" && c.path.endsWith("/robot-bindings"))?.body).toEqual({ agentId: agent.agentId, robotId: "spare", confirmMode: "always", requesterHourlyQuota: 12, dailyCap: 120 });
  await h.click({ action: "agent-robots", id: agent.agentId }); await h.click({ action: "robot-binding-edit", id: binding.bindingId });
  h.fill({ confirmMode: "always", requesterHourlyQuota: "20", dailyCap: "200" }); await h.submit();
  expect(h.calls.find(c => c.method === "PATCH")?.body).toEqual({ expectedRevision: 4, confirmMode: "always", requesterHourlyQuota: 20, dailyCap: 200 });
  await h.click({ action: "agent-robots", id: agent.agentId }); await h.click({ action: "robot-binding-toggle", id: binding.bindingId });
  expect(h.calls.filter(c => c.method === "PATCH").at(-1)?.body).toEqual({ expectedRevision: 4, enabled: false });
  await h.click({ action: "agent-robots", id: agent.agentId }); h.window.confirm = () => false;
  await h.click({ action: "robot-binding-unbind", id: binding.bindingId }); expect(h.calls.some(c => c.path.endsWith("/unbind"))).toBe(false);
  h.window.confirm = () => true; await h.click({ action: "robot-binding-unbind", id: binding.bindingId });
  expect(h.calls.find(c => c.path.endsWith("/unbind"))?.body).toEqual({ expectedRevision: 4 });
  expect(h.calls.some(c => c.method === "PATCH" && c.path.includes("/agents/"))).toBe(false);
});

test("QCA and unsaved Agents explain unavailable push bindings", async () => {
  const h = harness(); h.ui.state.agents = [{ ...agent, kind: "qca" }]; h.ui.render();
  expect(h.node("#content").innerHTML).toContain("QCA");
  await h.click({ action: "agent-robots", id: agent.agentId }); expect(h.calls).toEqual([]); expect(h.node("#toast").textContent).toContain("QCA");
  h.ui.openForm("agent", null); expect(h.node("#editor-body").innerHTML).toContain("保存后");
});

for (const interruption of ["close", "another", "account"]) test(`impact loading cannot enable writes or reopen after ${interruption}`, async () => {
  let finish!: (response: Response) => void;
  const h = harness(r => r.path.includes("/impact?") ? new Promise(resolve => { finish = resolve; }) : undefined);
  const pending = h.click({ action: "agent-robots", id: agent.agentId }); await tick();
  expect(h.node("#editor-body").innerHTML).toContain("读取");
  await h.click({ action: "robot-binding-add" }); expect(h.node("#editor-body").innerHTML).not.toContain('name="robotId"');
  if (interruption === "account") { h.ui.clearSession(); h.ui.state.user = { userId: "bob" }; }
  else h.ui.closeDialog();
  if (interruption === "another") await h.click({ action: "robot-create" });
  const html = h.node("#editor-body").innerHTML;
  finish(Response.json(impact)); await pending;
  expect(h.node("#editor-body").innerHTML).toBe(html); expect(h.calls.every(c => c.method === "GET")).toBe(true);
  if (interruption === "account") { expect(h.ui.state.robots).toEqual([]); expect(h.ui.state.robotBindings).toEqual([]); expect(h.ui.state.robotImpact).toBeNull(); }
});

for (const status of [200, 409, 503]) test(`old in-flight robot write ${status} cannot affect another session and doubles are blocked`, async () => {
  let finish!: (response: Response) => void;
  const h = harness(r => r.method === "POST" ? new Promise(resolve => { finish = resolve; }) : undefined);
  await h.click({ action: "robot-create" }); h.fill({ displayName: "x", accessToken: "dummy-access", secret: "SECdummy" }); const form = h.form();
  const pending = h.submit(); await h.ui.submitForm(form); expect(h.calls.filter(c => c.method === "POST")).toHaveLength(1);
  h.ui.clearSession(); h.ui.state.user = { userId: "bob" }; await h.click({ action: "robot-create" }); h.ui.state.busy = true;
  h.fill({ accessToken: "next-account" }); const html = h.node("#editor-body").innerHTML;
  finish(Response.json(status === 200 ? robot : { message: "old private failure" }, { status })); await pending.catch((e: Error) => expect(e.name).toBe("AbortError"));
  expect(h.ui.state.busy).toBe(true); expect(h.node("#editor-body").innerHTML).toBe(html); expect(h.query('[name="accessToken"]')[0].value).toBe("next-account"); expect(h.node("#toast").textContent).toBe("");
  expect(h.calls[0]?.options.headers["x-voxloom-account-id"]).toBe("alice");
});

test("Escape and closed/stale forms clear credentials and cannot submit", async () => {
  const h = harness(); await h.click({ action: "robot-create" }); h.fill({ accessToken: "dummy", secret: "SECdummy" }); const form = h.form(), secrets = h.query('input[type="password"]');
  h.node("#editor").listeners.get("cancel")?.({ preventDefault() {} });
  expect(secrets.every(f => f.value === "")).toBe(true); await h.ui.submitForm(form).catch(() => {}); expect(h.calls).toEqual([]);
});

test("announcement form uses canonical robot/installation targets, default none and drafts only", async () => {
  const h = harness(r => r.path.includes("/announcements/targets?") ? Response.json([
    { kind: "robot", targetId: "robot:robot-uuid", robotId: robot.robotId, displayName: "运维群" },
    { kind: "installation", targetId: "installation:inst", installationId: "inst", displayName: "研发群", conversationKind: "group", provider: "dingtalk" },
  ]) : undefined);
  h.ui.state.selectedAnnouncementAgent = agent.agentId; await h.click({ view: "announcements" }); await h.click({ action: "announcement-create" });
  const inputs = h.query('[name="announcementTarget"]'); expect(inputs.map(f => f.value)).toEqual(["robot:robot-uuid", "installation:inst"]); expect(inputs.every(f => !f.checked)).toBe(true);
  expect(h.node("#editor-body").innerHTML).toContain("机器人"); inputs[0].checked = true; h.fill({ prompt: "请发布" }); await h.submit();
  const draft = h.calls.find(c => c.method === "POST")!; expect(draft.path).toBe("/api/admin/v1/announcements/drafts"); expect(draft.body.targets).toEqual(["robot:robot-uuid"]); expect(draft.body).not.toHaveProperty("installationIds"); expect(h.calls.some(c => c.path.endsWith("/confirm"))).toBe(false);
});

test("saved robot with refresh failure reports saved, never invites a duplicate save", async () => {
  const h = harness(r => r.method === "POST" ? Response.json(robot) : r.path.endsWith("/robots") ? Response.json({}, { status: 503 }) : undefined);
  await h.click({ action: "robot-create" }); h.fill({ displayName: "运维群", accessToken: "dummy", secret: "SECdummy" }); await h.submit();
  expect(h.node("#toast").textContent).toContain("已保存"); expect(h.node("#toast").textContent).toContain("读取失败");
  expect(h.node("#editor").open).toBe(false); expect(h.calls.filter(c => c.method === "POST")).toHaveLength(1);
});

for (const kind of ["robot-create", "robot-rotate"]) test(`${kind} invalid credentials fail locally and wipe fields`, async () => {
  const h = harness(); if (kind === "robot-rotate") await h.click({ action: kind, id: robot.robotId }); else await h.click({ action: kind });
  h.fill({ accessToken: "dummy" }); const inputs = h.query('input[type="password"]'); const before = h.calls.length; await h.submit();
  expect(h.calls.length).toBe(before); expect(inputs.every(f => f.value === "")).toBe(true); expect(h.node("#toast").textContent).not.toContain("dummy");
});

for (const status of [400, 503]) test(`registration failure ${status} clears secrets and uses safe errors`, async () => {
  const h = harness(r => r.method === "POST" ? Response.json({ message: "<img src=x> dummy-secret" }, { status }) : undefined);
  await h.click({ action: "robot-create" }); h.fill({ displayName: "x", accessToken: "dummy", secret: "SECdummy" }); const secrets = h.query('input[type="password"]'); await h.submit();
  expect(secrets.every(f => f.value === "")).toBe(true); expect(h.node("#editor").open).toBe(false); expect(h.node("#toast").textContent).not.toContain("dummy-secret");
});

for (const action of ["robot-edit", "robot-test"]) test(`late ${action} completion cannot replace a newer dialog`, async () => {
  let finish!: (response: Response) => void;
  const h = harness(r => r.path.endsWith("/test") || r.path.endsWith("/robots/robot-uuid") ? new Promise(resolve => { finish = resolve; }) : undefined);
  await h.click({ view: "robots" }); const pending = h.click({ action, id: robot.robotId }); await tick();
  h.ui.closeDialog(); h.ui.openForm("agent", null); const html = h.node("#editor-body").innerHTML;
  finish(Response.json({ robot, bindings: [binding], outcome: "delivered" })); await pending;
  expect(h.node("#editor-body").innerHTML).toBe(html);
});

test("test sends are busy/stale guarded even when delegated handlers are called directly", async () => {
  let finish!: (response: Response) => void;
  const h = harness(r => r.path.endsWith("/test") ? new Promise(resolve => { finish = resolve; }) : undefined);
  await h.click({ view: "robots" }); h.ui.state.stale = true; await h.click({ action: "robot-test", id: robot.robotId });
  expect(h.calls.some(c => c.method === "POST")).toBe(false); h.ui.state.stale = false;
  const pending = h.click({ action: "robot-test", id: robot.robotId }); await h.click({ action: "robot-test", id: robot.robotId });
  expect(h.calls.filter(c => c.method === "POST")).toHaveLength(1); finish(Response.json({ robot, outcome: "delivered" })); await pending;
});

test("account transition while confirming a test never sends the old snapshot into the new account", async () => {
  const h = harness(); await h.click({ view: "robots" });
  h.window.confirm = () => { h.ui.clearSession(); h.ui.state.user = { userId: "bob" }; return true; };
  await h.click({ action: "robot-test", id: robot.robotId }); expect(h.calls.some(c => c.method === "POST")).toBe(false);
});

test("account transition during binding confirmation cancels the prepared write", async () => {
  const h = harness(r => r.path.endsWith("/robots") ? Response.json([robot, { ...robot, robotId: "spare" }]) : undefined);
  await h.click({ action: "agent-robots", id: agent.agentId }); await h.click({ action: "robot-binding-add" }); h.fill({ robotId: "spare" });
  h.window.confirm = () => { h.ui.clearSession(); h.ui.state.user = { userId: "bob" }; return true; };
  await h.submit(); expect(h.calls.some(c => c.method === "POST")).toBe(false);
});

test("operator robot writes use bearer identity and late results cannot restore a cleared operator session", async () => {
  let finish!: (response: Response) => void;
  const h = harness(r => r.method === "POST" ? new Promise(resolve => { finish = resolve; }) : undefined);
  Object.assign(h.ui.state, { operator: true, token: "fixture-operator", user: null });
  await h.click({ action: "robot-create" }); h.fill({ displayName: "x", accessToken: "dummy", secret: "SECdummy" }); const pending = h.submit();
  expect(h.calls[0]?.options.headers.Authorization).toBe("Bearer fixture-operator"); expect(h.calls[0]?.options.headers).not.toHaveProperty("x-voxloom-account-id");
  h.ui.clearSession(); finish(Response.json(robot)); await pending.catch((e: Error) => expect(e.name).toBe("AbortError"));
  expect(h.ui.state.robots).toEqual([]); expect(h.node("#editor").open).toBe(false); expect(h.node("#toast").textContent).toBe("");
});

test("old detached form cannot submit into a newer editor in the same session", async () => {
  const h = harness(); await h.click({ action: "robot-create" }); h.fill({ displayName: "x", accessToken: "dummy", secret: "SECdummy" }); const old = h.form();
  h.ui.closeDialog(); await h.click({ action: "robot-create" }); await h.ui.submitForm(old); expect(h.calls).toEqual([]);
});

test("binding impact failure does not open add controls and can be retried", async () => {
  let fail = true;
  const h = harness(r => r.path.includes("/impact?") && fail ? Response.json({}, { status: 503 }) : undefined);
  await h.click({ action: "agent-robots", id: agent.agentId }); expect(h.node("#editor-title").textContent).toContain("读取失败");
  await h.click({ action: "robot-binding-add" }); expect(h.form()).toBeNull();
  fail = false; await h.click({ action: "agent-robots", id: agent.agentId }); expect(h.node("#editor-body").innerHTML).toContain("7 个会话");
});

test("older announcement target response cannot overwrite the selected Agent's options", async () => {
  let finish!: (response: Response) => void;
  const h = harness(r => r.path.includes("/targets?agentId=old") ? new Promise(resolve => { finish = resolve; }) : r.path.includes("/targets?agentId=new") ? Response.json([{ targetId: "robot:new", kind: "robot", displayName: "New" }]) : undefined);
  h.ui.state.selectedAnnouncementAgent = "old"; const pending = h.click({ view: "announcements" }); await tick();
  h.ui.state.selectedAnnouncementAgent = "new"; await h.click({ view: "announcements" }); finish(Response.json([{ targetId: "robot:old", kind: "robot" }])); await pending;
  await h.click({ action: "announcement-create" }); expect(h.query('[name="announcementTarget"]').map(f => f.value)).toEqual(["robot:new"]);
});

for (const action of ["robot-remove", "robot-binding-unbind", "robot-test"]) {
  for (const interruption of ["account", "dialog"]) test(`${action} confirmation fails closed after ${interruption} changes`, async () => {
    const h = harness();
    if (action === "robot-binding-unbind") await h.click({ action: "agent-robots", id: agent.agentId }); else await h.click({ view: "robots" });
    h.calls.length = 0;
    h.window.confirm = () => {
      if (interruption === "account") { h.ui.clearSession(); h.ui.state.user = { userId: "bob" }; }
      else h.ui.closeDialog();
      h.ui.openForm("robot-create", null); h.fill({ accessToken: "new-dialog-credential" });
      return true;
    };
    await h.click({ action, id: action === "robot-binding-unbind" ? binding.bindingId : robot.robotId });
    expect(h.calls.filter(c => c.method !== "GET")).toEqual([]);
    expect(h.node("#editor-title").textContent).toBe("添加群机器人");
    expect(h.query('[name="accessToken"]')[0].value).toBe("new-dialog-credential");
    expect(h.node("#toast").textContent).toBe("");
  });
}

for (const unknown of [true, false]) test(`robot announcement ${unknown ? "unknown" : "definite failure"} shows reason and appropriate retry confirmation`, async () => {
  const h = harness();
  const target = { kind: "robot", targetId: "delivery-uuid", robotId: robot.robotId, displayName: "运维群", status: "dead_letter", lastError: (unknown ? "outcome_unknown: " : "message_rejected: ") + '<img src=x onerror="alert(1)"> detail' };
  h.ui.state.view = "announcements";
  h.ui.state.announcements = [{ announcementId: "failed-push", origin: "admin", status: "dead_letter", revision: 9, body: "Release", targets: [target], targetCount: 1, deliveredCount: 0 }];
  h.ui.render(); const html = h.node("#content").innerHTML;
  expect(html).toContain("&lt;img"); expect(html).not.toContain("<img"); expect(html).toContain("detail");
  expect(html).toContain(unknown ? "结果待核对" : "投递失败");
  if (unknown) { expect(html).toContain("可能已送达"); expect(html).not.toContain(">重试失败目标<"); }
  else expect(html).not.toContain("可能已送达");
  const [retry] = await elements(html, '[data-action="announcement-retry"]'); expect(retry).toBeDefined();
  if (unknown) { expect(retry!["data-confirm"]).toContain("核对群消息"); expect(retry!["data-confirm"]).toContain("可能重复"); }
  else expect(retry!["data-confirm"]).toBe("确认重新向“运维群”发送吗？");
  const data = { action: "announcement-retry", id: "failed-push", target: "delivery-uuid", confirm: retry!["data-confirm"]! };
  h.window.confirm = () => false; await h.click(data); expect(h.calls).toEqual([]);
  h.window.confirm = message => { h.confirmations.push(message); return true; }; await h.click(data);
  expect(h.confirmations).toEqual([retry!["data-confirm"]!]);
  expect(h.calls.filter(c => c.method === "POST")).toEqual([expect.objectContaining({ path: "/api/admin/v1/announcements/failed-push/targets/delivery-uuid/retry", body: { commandId: expect.any(String) } })]);
});

test("unknown robot retry requires its warning even without a button-supplied confirmation", async () => {
  const h = harness(); h.ui.state.announcements = [{ announcementId: "failed-push", targets: [{ kind: "robot", targetId: "delivery-uuid", displayName: "运维群", status: "dead_letter", lastError: "outcome_unknown: connection lost" }] }];
  h.window.confirm = message => { h.confirmations.push(message); return false; };
  await h.click({ action: "announcement-retry", id: "failed-push", target: "delivery-uuid" });
  expect(h.calls).toEqual([]); expect(h.confirmations).toHaveLength(1); expect(h.confirmations[0]).toContain("核对群消息"); expect(h.confirmations[0]).toContain("可能重复");
});

test("robot announcement credential-looking diagnostics are not echoed", () => {
  const h = harness(); h.ui.state.view = "announcements";
  h.ui.state.announcements = [{ announcementId: "failure", status: "dead_letter", body: "Release", targets: [{ kind: "robot", targetId: "target", displayName: "运维群", status: "dead_letter", lastError: "outcome_unknown: access_token=private-token SECprivate" }] }];
  h.ui.render(); const html = h.node("#content").innerHTML;
  expect(html).toContain("详情已隐藏"); expect(html).not.toContain("private-token"); expect(html).not.toContain("SECprivate"); expect(html).toContain("可能已送达");
});

test("agent-request drafts show requester guidance and refuse admin edit/confirm even direct handlers", async () => {
  const h = harness(); h.ui.state.view = "announcements"; h.ui.state.announcements = [{ announcementId: "request", origin: "agent_request", status: "draft", body: "Pending push", targets: [], targetCount: 1, deliveredCount: 0 }]; h.ui.render();
  const html = h.node("#content").innerHTML; expect(html).toContain("发起人"); expect(html).not.toContain('data-action="announcement-edit"'); expect(html).not.toContain('data-action="announcement-confirm"');
  await h.click({ action: "announcement-edit", id: "request" }); await h.click({ action: "announcement-confirm", id: "request", revision: "1" });
  expect(h.node("#editor").open).toBe(false); expect(h.calls).toEqual([]);
});

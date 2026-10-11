import { expect, test } from "bun:test";
import { featureHarness, flush, deferred } from "./support/feature-harness.ts";
import { catalogPath, plugin, session, sessionId, stepId, connected } from "./support/plugin-fixtures.ts";
const modulePath = "./features/personal-account/resources.ts";
async function panel(request: (path: string, options?: any) => Promise<unknown>, item = plugin()) {
  return featureHarness(modulePath, "createPersonalResourcesPage", async (path, options) => path === catalogPath ? [item] : request(path, options), false, [{view: "manage", pluginId: item.id, pollMs: 10}]);
}
test("reopen reads owner catalog session without new authorization and close only aborts locally", async () => {
  const item = plugin(); item.activeAuthSessionId = sessionId;
  const h = await panel(async () => session(), item);
  await h.page.refresh(); expect(h.page.node.textContent).toContain("CODE-OLD"); h.dispose();
  expect(h.calls.filter(c => c.options?.method === "POST" || c.options?.method === "DELETE")).toHaveLength(0);
  const reopened = await panel(async () => session(), item); await reopened.page.refresh(); expect(reopened.page.node.textContent).toContain("CODE-OLD"); reopened.dispose();
});
test("held poll after route disposal scrubs retained prompt and cannot restart polling", async () => {
  const wait = deferred<any>(); const item = plugin(); item.activeAuthSessionId = sessionId; let reads = 0; let signal: AbortSignal | undefined;
  const h = await panel(async (_path, options) => { if (++reads === 1) return session(); signal = options.signal; return wait.promise; }, item);
  await h.page.refresh(); const code = h.page.node.querySelector(".plugin-user-code"); await Bun.sleep(20); h.dispose(); wait.resolve(session()); await flush();
  expect(signal?.aborted).toBe(true); expect(code.textContent).toBe(""); expect(h.page.node.textContent).not.toContain("CODE-OLD"); const n = reads; await Bun.sleep(20); expect(reads).toBe(n);
});
test("same-session input fences held poll and scrubs detached callback; duplicate submit sends once", async () => {
  const wait = deferred<any>(); const item = plugin(); item.activeAuthSessionId = sessionId; let reads = 0;
  const original = session(); original.step = {kind: "browser_authorization", id: stepId, revision: 1, expiresAt: original.expiresAt, authorizationUrl: "https://example.com/auth", acceptsCallback: true};
  const next = session(); next.step.revision = 2; next.step.verificationUrl = "https://example.com/new";
  const h = await panel(async (path) => { if (path.endsWith("/input")) return next; if (++reads === 1) return original; return wait.promise; }, item);
  await h.page.refresh(); const input = h.input("plugin-auth-input", "https://callback.example/?code=secret"); await Bun.sleep(20);
  h.button("提交").click(); h.button("提交").click(); await flush(); wait.resolve(original); await flush();
  expect(input.value).toBe(""); expect(h.page.node.querySelector("a").getAttribute("href")).toBe("https://example.com/new"); expect(h.calls.filter(c => c.path.endsWith("/input"))).toHaveLength(1); h.dispose();
});
test("unknown input result rereads session without resubmitting or starting login", async () => {
  const item = plugin(); item.activeAuthSessionId = sessionId; const state = session(); state.step = {kind: "browser_authorization", id: stepId, revision: 1, expiresAt: state.expiresAt, authorizationUrl: "https://example.com/auth", acceptsCallback: true};
  const h = await panel(async path => { if (path.endsWith("/input")) throw new Error("lost response"); return state; }, item);
  await h.page.refresh(); h.input("plugin-auth-input", "opaque callback"); h.button("提交").click(); await flush();
  expect(h.calls.filter(c => c.path.endsWith("/input"))).toHaveLength(1); expect(h.calls.filter(c => c.path.endsWith(sessionId))).toHaveLength(2); expect(h.calls.filter(c => c.path.endsWith("/auth"))).toHaveLength(0); h.dispose();
});
test("config renders text boolean select union and retained removed account can disconnect", async () => {
  const item = plugin(); item.configFields = [{type: "text", key: "tenant", label: "Tenant", required: true, default: "demo"}, {type: "boolean", key: "enabled", label: "Enabled", required: false, default: true}, {type: "select", key: "region", label: "Region", required: true, options: [{value: "cn", label: "China"}], default: "cn"}];
  const h = await panel(async path => path.endsWith("/config") ? item : connected(), item); await h.page.refresh();
  expect(h.byId("plugin-config-tenant").value).toBe("demo"); expect(h.byId("plugin-config-enabled").checked).toBe(true); expect(h.byId("plugin-config-region").value).toBe("cn"); h.button("保存配置").click(); await flush(); expect(h.calls.find(c => c.path.endsWith("/config"))?.options.body.config).toEqual({tenant: "demo", enabled: true, region: "cn"}); h.dispose();
  item.installation.installed = false; item.availability.global = "removed"; item.account = connected(); const removed = await panel(async () => connected(), item); await removed.page.refresh(); removed.button("断开账号").click(); await flush(); expect(removed.calls.some(c => c.path.endsWith("/account") && c.options.method === "DELETE")).toBe(true); removed.dispose();
});
test("owner switch while held poll immediately aborts and scrubs previous code", async () => {
  const wait = deferred<any>(); const item = plugin(); item.activeAuthSessionId = sessionId; let reads = 0; let signal: AbortSignal | undefined;
  const h = await panel(async (_path, options) => { if (++reads === 1) return session(); signal = options.signal; return wait.promise; }, item);
  await h.page.refresh(); const code = h.page.node.querySelector(".plugin-user-code"); await Bun.sleep(20); h.context.session.user.userId = "next-owner"; await h.page.refresh();
  expect(signal?.aborted).toBe(true); expect(code.textContent).toBe(""); wait.resolve(session()); await flush(); expect(h.page.node.textContent).not.toContain("CODE-OLD"); h.dispose();
});
test("same code with new step revision/link replaces callback binding and scrubs defaultValue", async () => {
  const item = plugin(); item.activeAuthSessionId = sessionId; let reads = 0; const first = session(); first.step = {kind: "browser_authorization", id: stepId, revision: 1, expiresAt: first.expiresAt, authorizationUrl: "https://example.com/first", acceptsCallback: true};
  const next = structuredClone(first); next.step.revision = 2; next.step.authorizationUrl = "https://example.com/second";
  const h = await panel(async () => ++reads === 1 ? first : next, item); await h.page.refresh(); const old = h.input("plugin-auth-input", "secret"); (old as any).defaultValue = "secret-default"; await Bun.sleep(20);
  expect(old.value).toBe(""); expect((old as any).defaultValue).toBe(""); expect(h.page.node.querySelector("a").getAttribute("href")).toBe("https://example.com/second"); h.input("plugin-auth-input", "new callback"); h.button("提交").click(); await flush(); expect(h.calls.find(c => c.path.endsWith("/input"))?.options.body.expectedRevision).toBe(2); h.dispose();
});
test("cancel fences held poll and only explicit cancellation sends DELETE", async () => {
  const wait = deferred<any>(); const item = plugin(); item.activeAuthSessionId = sessionId; let reads = 0;
  const h = await panel(async (path, options) => { if (options.method === "DELETE") { item.activeAuthSessionId = null; return undefined; } if (++reads === 1) return session(); return wait.promise; }, item);
  await h.page.refresh(); const code = h.page.node.querySelector(".plugin-user-code"); await Bun.sleep(20); h.button("取消授权").click(); await flush(); wait.resolve(session()); await flush();
  expect(code.textContent).toBe(""); expect(h.page.node.textContent).not.toContain("CODE-OLD"); expect(h.calls.filter(c => c.options?.method === "DELETE")).toHaveLength(1); h.dispose();
});
test("plugin switch fences held poll and reads new owner catalog without auto-auth", async () => {
  const wait = deferred<any>(); const first = plugin("first"), second = plugin("second"); first.activeAuthSessionId = sessionId; let reads = 0; let signal: AbortSignal | undefined;
  const h = await featureHarness(modulePath, "createPersonalResourcesPage", async (path, options) => { if (path === catalogPath) return [first, second]; if (++reads === 1) return session("first"); signal = options.signal; return wait.promise; }, false, [{view: "manage", pluginId: "first", pollMs: 10}]);
  await h.page.refresh(); await Bun.sleep(20); h.button("已安装").click(); await flush(); const secondRow = h.page.node.querySelectorAll(".plugin-row").find((n: any) => n.dataset.pluginId === "second"); secondRow.querySelector("button").click(); await flush(); wait.resolve(session("first")); await flush();
  expect(signal?.aborted).toBe(true); expect(h.page.node.textContent).toContain("Plugin second"); expect(h.page.node.textContent).not.toContain("CODE-OLD"); expect(h.calls.filter(c => c.path.endsWith("/auth"))).toHaveLength(0); h.dispose();
});
test("lost auth-start result discovers owner active session and never starts another login", async () => {
  const item = plugin(); const h = await panel(async path => { if (path.endsWith("/auth")) { item.activeAuthSessionId = sessionId; throw new Error("lost after commit"); } return session(); }, item);
  await h.page.refresh(); h.button("连接账号").click(); await flush(); expect(h.page.node.textContent).toContain("CODE-OLD"); expect(h.calls.filter(c => c.path.endsWith("/auth"))).toHaveLength(1); expect(h.calls.filter(c => c.path.endsWith(sessionId))).toHaveLength(1); h.dispose();
});
test("required boolean configuration permits false and expired prompts clear codes", async () => {
  const item = plugin(); item.configFields = [{type: "boolean", key: "enabled", label: "Enabled", required: true, default: false}];
  const h = await panel(async () => item, item); await h.page.refresh(); expect(h.byId("plugin-config-enabled").required).toBe(false); h.dispose();
  const expired = plugin(); expired.activeAuthSessionId = sessionId; const prompt = session(); prompt.step.expiresAt = Date.now() - 1;
  const e = await panel(async () => prompt, expired); await e.page.refresh(); expect(e.page.node.textContent).not.toContain("CODE-OLD"); expect(e.page.node.textContent).toContain("已过期"); expect(e.button("连接账号")).toBeTruthy(); e.dispose();
});
test("uninstall clears held prompt, retains authorization and rereads committed installation", async () => {
  const wait = deferred<any>(); const item = plugin(); item.activeAuthSessionId = sessionId; item.account = connected(); let reads = 0; let signal: AbortSignal | undefined;
  const h = await panel(async (path, options) => { if (path.endsWith("/installation")) { expect(options.body.installed).toBe(false); item.installation.installed = false; item.installation.revision++; item.activeAuthSessionId = null; return item; } if (++reads === 1) return session(); signal = options.signal; return wait.promise; }, item);
  await h.page.refresh(); const code = h.page.node.querySelector(".plugin-user-code"); await Bun.sleep(20); h.button("卸载插件").click(); await flush(); wait.resolve(session()); await flush(); expect(signal?.aborted).toBe(true); expect(code.textContent).toBe(""); expect(h.page.node.textContent).not.toContain("CODE-OLD"); expect(h.button("断开账号")).toBeTruthy(); expect(h.calls.filter(c => c.options?.method === "DELETE" || c.path.endsWith("/auth"))).toHaveLength(0); h.dispose();
});
test("optional unselected select is omitted from the full replacement config", async () => {
  const item = plugin(); item.configFields = [{type: "select", key: "region", label: "Region", required: false, options: [{value: "cn", label: "China"}]}];
  const h = await panel(async () => item, item); await h.page.refresh(); h.button("保存配置").click(); await flush(); expect(h.calls.find(c => c.path.endsWith("/config"))?.options.body.config).toEqual({}); h.dispose();
});
test("held poll new step preserves configuration draft and dirty state while scrubbing callback", async () => {
  const held = deferred<any>(), polling = deferred<void>(); const item = plugin(); item.activeAuthSessionId = sessionId; item.installation.config = {tenant: "saved"}; item.configFields = [{type: "text", key: "tenant", label: "Tenant", required: false}];
  const first = session(); first.step = {kind: "browser_authorization", id: stepId, revision: 1, expiresAt: first.expiresAt, authorizationUrl: "https://example.com/first", acceptsCallback: true};
  const next = structuredClone(first); next.step.revision = 2; next.step.authorizationUrl = "https://example.com/second"; let reads = 0;
  const h = await panel(async () => { if (++reads === 1) return first; polling.resolve(); return held.promise; }, item);
  try { await h.page.refresh(); const draft = h.input("plugin-config-tenant", "unsaved-value"), callback = h.input("plugin-auth-input", "private callback"); (callback as any).defaultValue = "private default"; await polling.promise; held.resolve(next); await flush();
    expect(h.byId("plugin-config-tenant")).toBe(draft); expect(draft.value).toBe("unsaved-value"); expect(h.page.isDirty()).toBe(true); expect(callback.value).toBe(""); expect((callback as any).defaultValue).toBe(""); expect(h.page.node.querySelector("a").getAttribute("href")).toBe("https://example.com/second");
    h.context.dialogs.ask = async () => "stay"; expect(await h.page.beforeLeave()).toBe(false); expect(draft.value).toBe("unsaved-value"); h.dispose(); expect(draft.value).toBe("");
  } finally { h.dispose(); }
});
for (const action of ["检查连接", "取消授权"] as const) test(`${action} preserves unsaved config until explicit discard`, async () => {
  const item = plugin(); item.activeAuthSessionId = sessionId; item.account = connected(); item.installation.config = {tenant: "saved"}; item.configFields = [{type: "text", key: "tenant", label: "Tenant", required: false}];
  const h = await panel(async (path, options) => { if (path.endsWith("/check")) return item.account; if (options.method === "DELETE") { item.activeAuthSessionId = null; return undefined; } return session(); }, item);
  try { await h.page.refresh(); const draft = h.input("plugin-config-tenant", "unsaved-value"); h.button(action).click(); await flush(); expect(h.byId("plugin-config-tenant")).toBe(draft); expect(draft.value).toBe("unsaved-value"); expect(h.page.isDirty()).toBe(true);
    h.context.dialogs.ask = async () => "leave"; expect(await h.page.beforeLeave()).toBe(true); expect(draft.value).toBe(""); expect(h.page.isDirty()).toBe(false);
  } finally { h.dispose(); }
});

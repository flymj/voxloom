import { expect, test } from "bun:test";
import { WORKBENCH_HTML, WORKBENCH_JS, WORKBENCH_CSS } from "../src/channels/workbench/assets.ts";
import { CONSOLE_HTML, CONSOLE_JS } from "../src/admin/console-assets.ts";
import { workbenchMarkdownBrowserSource } from "../src/channels/workbench/markdown.ts";

type FetchStub = (path: string, options: RequestInit) => Promise<Response>;
const user = { userId: "alice", username: "alice", displayName: "Alice", enabled: true };
const views = ["overview", "agents", "channels", "installations", "knowledge", "workspaces", "announcements", "tasks", "config"];
function baseResponse(path: string) {
  if (path.endsWith("/session")) return { user, operator: false, agents: [], connectionId: "local" };
  if (path.endsWith("/overview")) return { agents: {}, channels: {}, installations: {}, tasks: { states: {} } };
  if (path.endsWith("/models")) return { providers: {}, catalog: {} };
  if (path.endsWith("/tasks")) return { total: 0, states: {} };
  if (path.endsWith("/settings")) return {};
  if (path.endsWith("/status")) return { reachable: false };
  return [];
}

// Execute the shipped scripts with a minimal DOM.
function harness(kind: "console" | "workbench", fetcher: FetchStub = async path => Response.json(baseResponse(path)), hash = "") {
  const nodes = new Map<string, any>();
  function node(selector: string): any {
    if (!nodes.has(selector)) nodes.set(selector, {
      value: "", innerHTML: "", textContent: "", hidden: false, disabled: false,
      dataset: {}, style: {}, open: false, classList: { toggle() {}, add() {}, remove() {} },
      listeners: new Map(),
      addEventListener(name: string, callback: Function) { this.listeners.set(name, callback); },
      focus() {}, select() {}, setAttribute(name: string, value: string) { this[name] = value; }, removeAttribute() {},
      querySelector: node, querySelectorAll: () => [], replaceChildren() { this.innerHTML = ""; },
      reportValidity: () => true,
      reset() {}, close() { this.open = false; this.listeners.get("close")?.({ target: this }); }, showModal() { this.open = true; },
    });
    return nodes.get(selector);
  }
  const stored = new Map<string, string>();
  const window = { location: { hash, pathname: "/", search: "", href: `https://vox.example:47823/${hash}`, protocol: "https:", hostname: "vox.example", port: "47823" }, localStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  }, confirm: () => true, scrollTo() {} };
  const document = { querySelector: node, querySelectorAll: (selector: string) => selector === ".nav-item" ? [...views, "accounts"].map(view => { const n = node(`[data-view="${view}"]`); n.dataset.view = view; return n; }) : [], body: node("body"), listeners: new Map(), addEventListener(name: string, callback: Function) { this.listeners.set(name, callback); } };
  const exports = kind === "console"
    ? "state, accountState, api, boot, loadBase, loadConfig, ensureModels, ensureQcaCatalog, loadKnowledge, loadKnowloomKbs, loadTasks, loadAnnouncementTargets, refreshAccounts, openForm, submitForm, openAccountForm, submitAccountForm, closeDialog, render"
    : "state, api, boot, openAgent, renderTranscript, applyWorkbenchEvent";
  const source = (kind === "console" ? CONSOLE_JS : WORKBENCH_JS).replace(/(?:restoreSession|boot)\(\);\s*$/, "");
  const ui = new Function("document", "window", "location", "fetch", "history", "FormData", "setTimeout", source + `
    return { ${exports},
      restoreSession: typeof restoreSession === "function" ? restoreSession : null,
      logout: typeof logout === "function" ? logout : null,
      setAuthMode: typeof setAuthMode === "function" ? setAuthMode : null,
      clearSession: typeof clearSession === "function" ? clearSession : null,
      authenticationBody: typeof authenticationBody === "function" ? authenticationBody : null };
  `)(document, window, window.location, fetcher, { replaceState() {} }, function(form: { values: FormData }) { return form.values; }, () => 0);
  const click = (dataset: Record<string, string>) => document.listeners.get("click")({ target: { closest: () => ({ dataset, closest: () => form("agent") }) } });
  function form(kind: string, values: Record<string, string> = {}) {
    const result = node("form:" + kind); result.dataset = { kind, generation: String(ui.state.generation) }; result.values = new FormData();
    for (const [key, value] of Object.entries(values)) result.values.set(key, value);
    return result;
  }
  return { ui, nodes, node, stored, window, document, click, form };
}
function workbench(fetcher?: FetchStub) { return harness("workbench", fetcher); }

async function renderedAttributes(html: string, selector: string) {
  const elements: Array<Record<string, string>> = [];
  await new HTMLRewriter().on(selector, {
    element(element) { elements.push(Object.fromEntries(element.attributes)); },
  }).transform(new Response(html)).text();
  return elements;
}

test("Agent editor shows the selected model's effort levels and saves the edited choice", async () => {
  const requests: Array<{ path: string; options: RequestInit }> = [];
  const { ui, node, form } = harness("console", async (path, options) => {
    requests.push({ path, options });
    return Response.json(baseResponse(path));
  });
  Object.assign(ui.state, { user, models: {
    providers: {},
    catalog: { "bailian:qwen3.8-27b": { model: "qwen3.8-27b" } },
    reasoningProfiles: { "bailian:qwen3.8-27b": { param_format: "openai_reasoning_effort", levels: ["low", "medium", "xhigh"], default: "xhigh" } },
  } });
  ui.openForm("agent", { agentId: "agent-1", revision: 3, kind: "local", displayName: "Qwen", modelId: "bailian:qwen3.8-27b", thinkingEffort: "medium", instructions: "Help", capabilityPacks: ["assistant"], limits: {} });
  const options = await renderedAttributes(node("#editor-body").innerHTML, 'select[name="thinkingEffort"] option');
  expect(options.map(option => option.value)).toEqual(["", "low", "medium", "xhigh"]);
  expect(options.find(option => option.value === "medium")).toHaveProperty("selected");
  expect(node("#editor-body").innerHTML).toContain("保持当前默认行为");
  expect(node("#editor-body").innerHTML).toContain("直连聊天保持关闭");

  const edit = form("agent", { kind: "local", displayName: "Qwen", modelId: "bailian:qwen3.8-27b", thinkingEffort: "medium", instructions: "Help", assistant: "on" });
  edit.dataset.objectId = "agent-1";
  edit.dataset.revision = "3";
  await ui.submitForm(edit);
  expect(requests[0]?.path).toBe("/api/admin/v1/agents/agent-1");
  expect(JSON.parse(String(requests[0]?.options.body))).toMatchObject({ thinkingEffort: "medium", expectedRevision: 3 });
});

test("changing Agent model rebuilds effort choices and preserves a compatible selection", async () => {
  const { ui, node, form, document } = harness("console");
  Object.assign(ui.state, { user, models: {
    providers: {},
    catalog: { "bailian:qwen3.8-27b": {}, "moonshot:kimi-k3": {} },
    reasoningProfiles: {
      "bailian:qwen3.8-27b": { param_format: "openai_reasoning_effort", levels: ["low", "medium", "xhigh"] },
      "moonshot:kimi-k3": { param_format: "moonshot_reasoning_effort", levels: ["low", "high", "max"] },
    },
  } });
  ui.openForm("agent", { agentId: "agent-1", revision: 3, kind: "local", displayName: "Helper", modelId: "bailian:qwen3.8-27b", thinkingEffort: "low", instructions: "Help", capabilityPacks: ["assistant"], limits: {} });
  const edit = form("agent", { kind: "local", displayName: "Helper", modelId: "moonshot:kimi-k3", thinkingEffort: "low", instructions: "Help", assistant: "on" });
  edit.dataset.objectId = "agent-1";
  edit.dataset.revision = "3";
  await document.listeners.get("change")({ target: { name: "modelId", value: "moonshot:kimi-k3", closest: () => edit } });
  const options = await renderedAttributes(node("#editor-body").innerHTML, 'select[name="thinkingEffort"] option');
  expect(options.map(option => option.value)).toEqual(["", "low", "high", "max"]);
  expect(options.find(option => option.value === "low")).toHaveProperty("selected");
  expect(node("#editor-form").dataset.objectId).toBe("agent-1");
  expect(node("#editor-form").dataset.revision).toBe("3");
});

test("Agent editor omits effort selection for unsupported models and remote QCA", async () => {
  const requests: Array<{ path: string; options: RequestInit }> = [];
  const { ui, node, form } = harness("console", async (path, options) => {
    requests.push({ path, options });
    return Response.json(baseResponse(path));
  });
  Object.assign(ui.state, { user, models: {
    providers: {}, catalog: { "anthropic:claude": {} },
    reasoningProfiles: { "anthropic:claude": { param_format: "anthropic_thinking", levels: ["low", "high"] } },
  } });
  ui.openForm("agent", { kind: "local", displayName: "Helper", modelId: "anthropic:claude", thinkingEffort: null, instructions: "Help", capabilityPacks: ["assistant"], limits: {} });
  expect(node("#editor-body").innerHTML).not.toContain('name="thinkingEffort"');
  ui.openForm("agent", { kind: "qca", displayName: "Remote", modelId: "qca:remote", thinkingEffort: "high", instructions: "Help", capabilityPacks: ["coding"], limits: {} });
  expect(node("#editor-body").innerHTML).not.toContain('name="thinkingEffort"');
  await ui.submitForm(form("agent", { kind: "qca", displayName: "Remote", instructions: "Help", qcaAgentId: "a", qcaEnvironmentId: "e" }));
  expect(JSON.parse(String(requests[0]?.options.body)).thinkingEffort).toBeNull();
});

test("editing an Agent can retain or clear saved effort when model metadata is unavailable", async () => {
  const requests: Array<{ path: string; options: RequestInit }> = [];
  const { ui, node, form } = harness("console", async (path, options) => {
    requests.push({ path, options });
    return Response.json(baseResponse(path));
  });
  Object.assign(ui.state, { user, models: { providers: {}, catalog: { "custom:reasoner": {} } } });
  ui.openForm("agent", { agentId: "agent-1", revision: 3, kind: "local", displayName: "Helper", modelId: "custom:reasoner", thinkingEffort: "high", instructions: "Help", capabilityPacks: ["assistant"], limits: {} });
  const options = await renderedAttributes(node("#editor-body").innerHTML, 'select[name="thinkingEffort"] option');
  expect(options.map(option => option.value)).toEqual(["", "high"]);
  expect(options.find(option => option.value === "high")).toHaveProperty("selected");
  expect(node("#editor-body").innerHTML).toContain("当前模型未提供可选档位");
  const edit = form("agent", { kind: "local", displayName: "Helper", modelId: "custom:reasoner", thinkingEffort: "high", instructions: "Help", assistant: "on" });
  edit.dataset.objectId = "agent-1";
  edit.dataset.revision = "3";
  await ui.submitForm(edit);
  expect(JSON.parse(String(requests[0]?.options.body)).thinkingEffort).toBe("high");
  const cleared = form("agent", { kind: "local", displayName: "Helper", modelId: "custom:reasoner", thinkingEffort: "", instructions: "Help", assistant: "on" });
  cleared.dataset.objectId = "agent-1";
  cleared.dataset.revision = "4";
  await ui.submitForm(cleared);
  const writes = requests.filter(request => request.path === "/api/admin/v1/agents/agent-1");
  expect(JSON.parse(String(writes[1]?.options.body)).thinkingEffort).toBeNull();
});

for (const kind of ["provider", "provision-provider"] as const) test(`console ${kind} creation allows an empty API key and submits it`, async () => {
  const requests: Array<{ path: string; options: RequestInit }> = [];
  const { ui, node, form } = harness("console", async (path, options) => {
    requests.push({ path, options });
    return Response.json(baseResponse(path));
  });
  ui.state.user = user;
  ui.state.operator = kind === "provision-provider";
  ui.openForm(kind, null);
  const inputs = await renderedAttributes(node("#editor-body").innerHTML, "input[name]");
  const keyInput = inputs.find(input => input.name === "apiKey");
  expect(keyInput).toBeDefined();
  expect(keyInput).not.toHaveProperty("required");
  expect(inputs.find(input => input.name === "providerId")).toHaveProperty("required");

  await ui.submitForm(form(kind, {
    providerId: "local", label: "Local", baseUrl: "http://127.0.0.1:8000/v1", apiFormat: "openai", apiKey: "", models: "local-model", shareModels: "on",
  }));
  expect(requests[0]?.path).toBe(kind === "provider" ? "/api/admin/v1/models/providers/local" : "/api/admin/v1/provisions/providers");
  expect(JSON.parse(String(requests[0]?.options.body))).toMatchObject({
    label: "Local", baseUrl: "http://127.0.0.1:8000/v1", apiFormat: "openai", apiKey: "",
  });
  expect(node("#editor").open).toBe(false);
});

test("console provider edit keeps the API key blank and optional when credentials are already configured", async () => {
  const { ui, node } = harness("console");
  ui.state.user = user;
  ui.openForm("provider", { providerId: "existing", credential_status: "available" });
  const [keyInput] = await renderedAttributes(node("#editor-body").innerHTML, 'input[name="apiKey"]');
  expect(keyInput).toMatchObject({ value: "", type: "password" });
  expect(keyInput).not.toHaveProperty("required");
});

for (const [credential, degraded] of [["not_configured", false], ["available", false], ["missing", true]] as const) test(`console provider ${credential} has the appropriate credential health`, async () => {
  const { ui, node } = harness("console");
  Object.assign(ui.state, { user, view: "config", models: { providers: { local: { label: "Local", credential_status: credential } }, catalog: {} } });
  ui.render();
  const [provider] = await renderedAttributes(node("#content").innerHTML, "article.object-card");
  expect(provider).toBeDefined();
  expect(provider!.class!.split(" ").includes("is-degraded")).toBe(degraded);
});

test("console provision without an API key is not degraded", async () => {
  const { ui, node } = harness("console");
  Object.assign(ui.state, { user, operator: true, view: "provisions", provisions: { revision: 1, providers: [{ providerId: "local", label: "Local", baseUrl: "http://127.0.0.1:8000/v1", apiFormat: "openai", apiKeyConfigured: false, models: ["local-model"], sharedModels: ["local-model"] }], channels: [] } });
  ui.render();
  const [provider] = await renderedAttributes(node("#content").innerHTML, "article.object-card");
  expect(provider).toBeDefined();
  expect(provider!.class!.split(" ")).not.toContain("is-degraded");
});

test("full console and chat entry keep labelled local CSP-safe forms", () => {
  expect(() => new Function(WORKBENCH_JS)).not.toThrow();
  expect(() => new Function(CONSOLE_JS)).not.toThrow();
  for (const html of [WORKBENCH_HTML, CONSOLE_HTML]) {
    for (const name of ["username", "password", "invitationCode", "displayName", "token"]) expect(html).toContain(`name="${name}"`);
    expect(html).toContain('minlength="10"');
    expect(html).not.toMatch(/\son\w+=|\sstyle=|<style[\s>]|<script(?![^>]*\bsrc=)/i);
    expect(html).not.toMatch(/(?:src|href)="https?:\/\//i);
  }
  expect(WORKBENCH_CSS).toContain(":focus-visible");
  expect(WORKBENCH_JS.replace(workbenchMarkdownBrowserSource(), "")).not.toContain('style="');
  expect(WORKBENCH_HTML).toContain("管理控制台");
  expect(WORKBENCH_HTML).not.toContain("我的 Agents");
  expect(WORKBENCH_HTML).not.toContain("personal-dialog");
  expect(WORKBENCH_JS).not.toMatch(/\/api\/user\/v1|personalAgentBody|renderPersonalEditor|data-personal|管理员配置|仅提供问答/);
});

test("console repository selection saves explicit permissions and a selected default", async () => {
  const requests: Array<{ path: string; options: RequestInit }> = [];
  const { ui, node, form } = harness("console", async (path, options) => {
    requests.push({ path, options });
    return Response.json(baseResponse(path));
  });
  const agent = { agentId: "agent", displayName: "Builder", kind: "local", revision: 2, capabilityPacks: ["coding"] };
  Object.assign(ui.state, { user, agents: [agent], workspaces: [
    { codingWorkspaceId: "a", displayName: "Alpha", enabled: true },
    { codingWorkspaceId: "b", displayName: "Bravo", enabled: true },
  ] });
  ui.openForm("rebind", { installationId: "installation", revision: 3, agentId: "agent", codingWorkspaceId: "b", repositoryBindings: [
    { codingWorkspaceId: "a", accessMode: "read_only", isDefault: false },
    { codingWorkspaceId: "b", accessMode: "controlled_write", isDefault: true },
  ] });
  const selected = await renderedAttributes(node("#editor-body").innerHTML, "select[name^='repository:'] option[selected]");
  expect(selected.map(item => item.value)).toEqual(["read_only", "controlled_write"]);
  await ui.submitForm(form("rebind", { installationId: "installation", revision: "3", agentId: "agent", agentRevisionPolicy: "follow_latest",
    "repository:a": "read_only", "repository:b": "controlled_write", defaultRepositoryId: "b", dreamTimeOverride: "" }));
  expect(requests[0]?.path).toBe("/api/admin/v1/installations/installation/rebind");
  expect(JSON.parse(String(requests[0]?.options.body))).toMatchObject({ repositoryBindings: [
    { codingWorkspaceId: "a", accessMode: "read_only", isDefault: false },
    { codingWorkspaceId: "b", accessMode: "controlled_write", isDefault: true },
  ] });
  expect(JSON.parse(String(requests[0]?.options.body))).not.toHaveProperty("codingWorkspaceId");
});

for (const kind of ["console", "workbench"] as const) {
  test(`${kind} cookie bootstrap ignores stored operator and exposes current identity`, async () => {
    const calls: Array<{ path: string; options: RequestInit }> = [];
    const { ui, stored, node } = harness(kind, async (path, options) => { calls.push({ path, options }); return Response.json(baseResponse(path)); });
    stored.set(`voxloom.${kind}.token`, "legacy-operator");
    expect(ui.restoreSession).toBeFunction();
    await ui.restoreSession();
    expect(calls[0]?.path).toBe(`/api/${kind === "console" ? "admin" : "workbench"}/v1/session`);
    expect(calls.every(call => call.options.credentials === "same-origin" && !(call.options.headers as any).Authorization)).toBe(true);
    expect(ui.state.user).toEqual(user);
    expect(node(kind === "console" ? "#current-user" : "#who-name").textContent).toContain("Alice");
    expect(node("#login-veil").hidden).toBe(true);
    if (kind === "console") expect(node('[data-view="accounts"]').hidden).toBe(true);
  });

  test(`${kind} unauthenticated first visit defaults to account login`, async () => {
    const { ui, node } = harness(kind, async () => Response.json({}, { status: 401 }));
    expect(ui.restoreSession).toBeFunction();
    await ui.restoreSession();
    expect(ui.state.authMode).toBe("login");
    expect(node("#login-veil").hidden).toBe(false);
    expect(node("#login-hint").textContent).not.toMatch(/失效|不正确/);
  });

  test(`${kind} registration posts shared auth contract without storing secrets`, async () => {
    const requests: Array<{ path: string; options: RequestInit }> = [];
    const { ui, node, stored, form } = harness(kind, async (path, options) => { requests.push({ path, options }); return Response.json(path.includes("/auth/") ? { user } : baseResponse(path)); });
    expect(ui.setAuthMode).toBeFunction(); ui.setAuthMode("register");
    expect(node("#registration-fields").disabled).toBe(false);
    expect(node("#operator-fields").disabled).toBe(true);
    expect(node("#login-password").minLength).toBe(10);
    node("#login-form").values = form("auth", { username: " alice ", password: "private-password", invitationCode: " invite " }).values;
    await node("#login-form").listeners.get("submit")({ preventDefault() {} });
    expect(requests[0]?.path).toBe("/api/auth/v1/register");
    expect(JSON.parse(String(requests[0]?.options.body))).toEqual({ username: "alice", password: "private-password", invitationCode: "invite" });
    expect(requests.every(request => !(request.options.headers as any).Authorization)).toBe(true);
    expect(ui.state.user).toEqual(user);
    expect(node("#login-password").value).toBe(""); expect(stored.size).toBe(0);
  });

  test(`${kind} logout immediately purges secrets and invalidates cookie even for operator`, async () => {
    const calls: Array<{ path: string; options: RequestInit }> = [];
    const { ui, node, stored } = harness(kind, async (path, options) => { calls.push({ path, options }); return Response.json({}); });
    expect(ui.logout).toBeFunction();
    Object.assign(ui.state, { user, operator: true, token: "root", agents: [{ agentId: "private" }] });
    stored.set(`voxloom.${kind}.token`, "root"); node("#login-password").value = "private-password";
    const pending = ui.logout();
    expect(ui.state.agents).toEqual([]); expect(ui.state.user).toBeNull();
    expect(node("#login-password").value).toBe("");
    await pending;
    expect(calls[0]?.path).toBe("/api/auth/v1/logout"); expect(calls[0]?.options.body).toBe("{}");
    expect(calls[0]?.options.headers).not.toHaveProperty("Authorization"); expect(stored.size).toBe(0);
  });

  for (const status of [200, 401]) test(`${kind} late former-account ${status} cannot affect next account`, async () => {
    let finish!: (response: Response) => void;
    const { ui } = harness(kind, () => new Promise(resolve => { finish = resolve; }));
    expect(ui.clearSession).toBeFunction();
    const pending = ui.api("/session"); ui.clearSession(); ui.state.user = { userId: "next" };
    finish(Response.json({ user, agents: [{ agentId: "private" }] }, { status }));
    await expect(pending).rejects.toHaveProperty("name", "AbortError");
    expect(ui.state.user).toEqual({ userId: "next" }); expect(ui.state.agents).toEqual([]);
  });
}

test("console integration settings use real field helpers, configured status and account-safe submission", async () => {
  const calls: Array<{ path: string; options: RequestInit }> = [];
  const dto = { qcaEndpoint: "https://own.example/api", qcaTokenConfigured: true, exaApiKeyConfigured: false, braveApiKeyConfigured: true };
  const { ui, node, click, form } = harness("console", async (path, options) => {
    calls.push({ path, options }); return Response.json(path.endsWith("/integrations") ? dto : baseResponse(path));
  });
  await ui.boot(); await click({ view: "config" });
  expect(calls.some(call => call.path === "/api/admin/v1/integrations")).toBe(true);
  expect(node("#content").innerHTML).toContain("集成凭据");
  await click({ action: "integrations" });
  const html = node("#editor-body").innerHTML;
  expect(html).toContain('name="qcaEndpoint" value="https://own.example/api"');
  for (const key of ["qcaToken", "exaApiKey", "braveApiKey"]) {
    expect(html).toContain(`type="password" name="${key}" value=""`);
  }
  expect(html).toContain("已配置"); expect(html).toContain("未配置");
  expect(html).toContain("重新连接"); expect(html).toContain("中断");
  expect(html).not.toMatch(/\son\w+=|\sstyle=|<script/);
  calls.length = 0;
  await ui.submitForm(form("integrations", { qcaEndpoint: dto.qcaEndpoint, qcaToken: "", exaApiKey: " own-key ", braveApiKey: "  " }));
  expect(calls[0]?.path).toBe("/api/admin/v1/integrations"); expect(calls[0]?.options.method).toBe("PATCH");
  expect(JSON.parse(String(calls[0]?.options.body))).toEqual({ qcaEndpoint: dto.qcaEndpoint, exaApiKey: "own-key" });
  expect(node("#editor-body").innerHTML).toBe("");
  expect(ui.state.qcaCatalog).toBeNull();
  ui.clearSession(); expect(ui.state.integrations).toBeNull();
});

test("late integration config responses and stale secret forms cannot cross account generations", async () => {
  let resolve!: (response: Response) => void;
  let requested = false;
  const { ui, form } = harness("console", async (path) => {
    if (path.endsWith("/integrations")) { requested = true; return new Promise(done => { resolve = done; }); }
    return Response.json(baseResponse(path));
  });
  const staleForm = form("integrations", { qcaToken: "old-secret" });
  const pending = ui.loadConfig();
  for (let i = 0; i < 30 && !requested; i++) await Promise.resolve();
  expect(requested).toBe(true);
  ui.clearSession(); ui.state.user = { userId: "next" };
  resolve(Response.json({ qcaEndpoint: "https://old.example", qcaTokenConfigured: true }));
  await expect(pending).rejects.toHaveProperty("name", "AbortError");
  expect(ui.state.integrations).toBeNull();
  await expect(ui.submitForm(staleForm)).rejects.toHaveProperty("name", "AbortError");
});

for (const kind of ["console", "workbench"] as const) {
  test(`${kind} binds resource requests to the displayed account, including logout after clearing UI`, async () => {
    const requests: Array<{ path: string; options: RequestInit }> = [];
    const { ui } = harness(kind, async (path, options) => { requests.push({ path, options }); return Response.json({}); });
    Object.assign(ui.state, { user, operator: false });
    await ui.api(kind === "console" ? "/models/providers/self" : "/conversations/a/messages", { method: "POST", body: { value: "private" } });
    expect(requests[0]?.options.headers).toHaveProperty("x-voxloom-account-id", user.userId);
    await ui.logout();
    expect(requests.at(-1)?.options.headers).toHaveProperty("x-voxloom-account-id", user.userId);
  });

  test(`${kind} clears a stale tab on account-cookie mismatch without logging out the other account`, async () => {
    const requests: string[] = [];
    const { ui, node } = harness(kind, async (path) => { requests.push(path); return Response.json({ code: "account_changed", message: "Account changed" }, { status: 409 }); });
    Object.assign(ui.state, { user, operator: false, agents: [{ agentId: "private" }], messages: [{ text: "private" }] });
    await expect(ui.api(kind === "console" ? "/agents" : "/conversations/a/events", kind === "workbench" ? { stream: true } : {})).rejects.toThrow();
    expect(ui.state.user).toBeNull();
    expect(ui.state.agents).toEqual([]);
    expect(node("#login-veil").hidden).toBe(false);
    expect(requests.some((path) => path.endsWith("/logout"))).toBe(false);
  });
}

test("console explicit hash bearer enables platform navigation only after session", async () => {
  const calls: Array<{ path: string; options: RequestInit }> = [];
  const { ui, node } = harness("console", async (path, options) => { calls.push({ path, options }); return Response.json(path.endsWith("/session") ? { operator: true, user: null } : baseResponse(path)); }, "#token=explicit-root");
  expect(ui.restoreSession).toBeFunction(); await ui.restoreSession();
  expect(calls[0]?.options.headers).toHaveProperty("Authorization", "Bearer explicit-root");
  expect(node('[data-view="accounts"]').hidden).toBe(false);
});

test("account QCA setup guidance points to its own integration settings", () => {
  const { ui, node } = harness("console");
  Object.assign(ui.state, { user, operator: false, qcaCatalog: { status: "unused", endpointConfigured: false, tokenConfigured: false, agents: [], environments: [], issues: [] } });
  ui.openForm("agent", null);
  expect(node("#editor-body").innerHTML).toContain("集成凭据");
  expect(node("#editor-body").innerHTML).not.toContain("重启 console");
});

test("account workspace form starts in its own authorized project directory", async () => {
  const calls: string[] = [];
  const { ui, node, click } = harness("console", async (path) => {
    calls.push(path);
    return Response.json({ rootPath: "/private/account-alice/projects" });
  });
  Object.assign(ui.state, { user, operator: false });
  await click({ action: "workspace-create" });
  expect(calls).toEqual(["/api/admin/v1/workspace-root"]);
  expect(node("#editor-body").innerHTML).toContain('value="/private/account-alice/projects"');
  expect(node("#editor-body").innerHTML).toContain("本帐号");
});

test("console normal user retains every navigation and original editor", async () => {
  const { ui, node, click } = harness("console"); await ui.boot();
  for (const view of views) {
    expect(CONSOLE_HTML).toContain(`data-view="${view}"`);
    await click({ view }); expect(ui.state.view).toBe(view);
    expect(node("#content").innerHTML).not.toBe(""); expect(node("#toast").textContent).toBe("");
  }
  await click({ view: "accounts" }); expect(ui.state.view).not.toBe("accounts");
  ui.state.workspaces = [{ codingWorkspaceId: "repo", displayName: "Repository", enabled: true }];
  const fields: Record<string, string[]> = {
    agent: ["kind", "instructions", "modelId", "assistant", "coding", "codingExecutionMode", "maxToolCallsPerTask", "dreamTime"],
    "channel-create": ["provider", "clientId", "clientSecret"], "channel-configure": ["clientSecret", "streamingCardTemplateId"],
    "channel-default-agent": ["defaultAgentId"], "channel-smoke": ["conversationId", "userId"],
    bind: ["agentId", "repository:repo", "defaultRepositoryId", "dreamTimeOverride"], rebind: ["agentRevisionPolicy"],
    workspace: ["rootPath"], "announcement-draft": ["prompt"], "announcement-edit": ["body"],
    provider: ["providerId", "apiKey", "apiFormat", "baseUrl"], "model-create": ["modelId", "providerId", "upstreamModel"],
    "model-edit": ["modelId", "capabilities"], "knowloom-endpoint": ["knowloomMcpUrl"], "dispatch-concurrency": ["maxConcurrentInbox"],
    "knowloom-query": ["kb", "mode", "question"], "knowledge-import": ["releaseDir"], "candidate-edit": ["candidateId", "content"],
  };
  for (const [kind, names] of Object.entries(fields)) {
    ui.openForm(kind, ["agent", "provider", "model-create"].includes(kind) ? null : { provider: "dingtalk", connectionId: "c" });
    for (const name of names) expect(node("#editor-body").innerHTML).toContain(`name="${name}"`);
  }
  ui.openForm("agent", { kind: "qca", capabilityPacks: ["coding"], limits: {} });
  expect(node("#editor-body").innerHTML).toContain('name="qcaAgentId"');
  expect(CONSOLE_JS).toContain("自行管理");
});

for (const kind of ["provider", "model-create", "model-edit", "dispatch-concurrency", "knowloom-endpoint"]) {
  test(`account ${kind} writes use unchanged complete admin API`, async () => {
    const calls: Array<{ path: string; options: RequestInit }> = [];
    const { ui, form } = harness("console", async (path, options) => { calls.push({ path, options }); return Response.json(baseResponse(path)); });
    await ui.boot(); calls.length = 0;
    await ui.submitForm(form(kind, { providerId: "mine", modelId: "mine:model", apiKey: "private-key", baseUrl: "https://provider.example/v1", upstreamModel: "model", capabilities: "tool_use", maxConcurrentInbox: "8", knowloomMcpUrl: "http://localhost:8100/mcp" }));
    const write = calls[0]!;
    expect(write.path).toBe(kind === "provider" ? "/api/admin/v1/models/providers/mine" : kind.startsWith("model") ? "/api/admin/v1/models/mine%3Amodel" : "/api/admin/v1/settings");
    expect(write.options.method).toBe(kind.includes("concurrency") || kind.includes("endpoint") ? "PATCH" : "PUT");
    expect(write.options.headers).not.toHaveProperty("Authorization");
    if (kind === "provider") expect(JSON.parse(String(write.options.body)).apiKey).toBe("private-key");
  });
}

test("console 401 clears every account cache, selected id, form and invitation secret", async () => {
  const { ui, node } = harness("console", async () => Response.json({}, { status: 401 }));
  const arrays = ["agents", "channels", "discovered", "installations", "workspaces", "announcements", "announcementTargets"];
  const nullable = ["overview", "scopedTasks", "taskDetail", "knowledge", "settings", "models", "knowloomStatus", "knowloomKbs", "qcaCatalog"];
  const strings = ["selectedAnnouncementAgent", "selectedKnowledgeInstallation", "selectedTaskInstallation", "modelsError", "knowloomError", "qcaCatalogError"];
  for (const key of arrays) ui.state[key] = [{ secret: "old" }];
  for (const key of nullable) ui.state[key] = { secret: "old" };
  for (const key of strings) ui.state[key] = "old";
  ui.state.user = user; ui.accountState.users = [user]; ui.accountState.invitations = [{ code: "old" }];
  node("#editor").open = true; node("#editor-body").innerHTML = "private key and invitation"; node("#content").innerHTML = "private";
  node("#toast").textContent = "private"; node("#live-region").textContent = "private";
  await expect(ui.api("/models")).rejects.toHaveProperty("status", 401);
  for (const key of arrays) expect(ui.state[key]).toEqual([]);
  for (const key of nullable) expect(ui.state[key]).toBeNull();
  for (const key of strings) expect(ui.state[key]).toBe("");
  expect(ui.state.aggregateTasks).toEqual({ total: 0, states: {} });
  expect(ui.accountState.users).toBeNull(); expect(ui.accountState.invitations).toEqual([]);
  expect(node("#editor").open).toBe(false); expect(node("#editor-body").innerHTML).toBe("");
  expect(node("#content").innerHTML).toBe(""); expect(node("#toast").textContent).toBe(""); expect(node("#live-region").textContent).toBe("");
  expect(node("#login-veil").hidden).toBe(false);
});

for (const loader of ["loadBase", "loadConfig", "ensureModels", "ensureQcaCatalog", "loadKnowledge", "loadKnowloomKbs", "loadTasks", "loadAnnouncementTargets", "refreshAccounts"]) {
  for (const status of [200, 401]) test(`console ${loader} rejects old ${status} without restoring caches`, async () => {
    const finishes: Array<(response: Response) => void> = [];
    const { ui, node } = harness("console", () => new Promise(resolve => finishes.push(resolve)));
    expect(ui.clearSession).toBeFunction();
    Object.assign(ui.state, { user, operator: true, selectedKnowledgeInstallation: "old", selectedTaskInstallation: "old", selectedAnnouncementAgent: "old" });
    const pending = ui[loader](); ui.clearSession(); ui.state.user = { userId: "next" };
    for (const finish of finishes) finish(Response.json({ secret: "old" }, { status }));
    await Promise.resolve(pending).catch((error: Error) => expect(error.name).toBe("AbortError"));
    expect(JSON.stringify(ui.state)).not.toContain('"old"'); expect(JSON.stringify(ui.accountState)).not.toContain('"old"');
    expect(ui.state.user).toEqual({ userId: "next" }); expect(node("#editor").open).toBe(false);
    expect(node("#toast").textContent).toBe("");
  });
}

for (const action of ["agent-create", "qca-catalog-refresh", "provider-discover", "provider-import", "model-test", "task-detail", "dream-journal", "config-refresh"]) {
  test(`console stale ${action} action cannot reopen a dialog or render former data`, async () => {
    let finish!: (response: Response) => void;
    const { ui, node, click } = harness("console", () => new Promise(resolve => { finish = resolve; }));
    expect(ui.clearSession).toBeFunction(); ui.state.user = user;
    const pending = click({ action, id: "old" });
    ui.clearSession(); ui.state.user = { userId: "next" };
    finish(Response.json({ models: [{ label: "old" }], secret: "old" }));
    await pending.catch((error: Error) => expect(error.name).toBe("AbortError"));
    expect(node("#editor").open).toBe(false); expect(node("#editor-body").innerHTML).toBe("");
    expect(node("#content").innerHTML).toBe(""); expect(node("#toast").textContent).toBe("");
    expect(ui.state.user).toEqual({ userId: "next" });
  });
}

for (const kind of ["console", "workbench"] as const) {
  for (const action of ["login", "restore", "logout"]) test(`${kind} stale ${action} never clears the next login form or busy state`, async () => {
    let finish!: (response: Response) => void;
    const { ui, node, form } = harness(kind, () => new Promise(resolve => { finish = resolve; }));
    node("#login-form").values = form("auth", { username: "alice", password: "private-password" }).values;
    const pending = action === "restore" ? ui.restoreSession() : action === "logout" ? ui.logout() : node("#login-form").listeners.get("submit")({ preventDefault() {} });
    ui.clearSession(); ui.state.user = { userId: "next" }; node("#login-password").value = "new-password"; node("#login-submit").disabled = true;
    finish(Response.json({ user })); await pending;
    expect(ui.state.user).toEqual({ userId: "next" });
    expect(node("#login-password").value).toBe("new-password"); expect(node("#login-submit").disabled).toBe(true);
  });
}

test("console stale detached forms cannot submit credentials into the next account", async () => {
  const calls: string[] = [];
  const { ui, form, node } = harness("console", async path => { calls.push(path); return Response.json(baseResponse(path)); });
  ui.state.user = user;
  ui.openForm("provider", null);
  expect(node("#editor-body").innerHTML).toContain('data-generation="0"');
  const former = form("provider", { providerId: "former", apiKey: "former-secret" }); former.dataset.generation = "0";
  ui.clearSession(); ui.state.user = { userId: "next" };
  await expect(ui.submitForm(former)).rejects.toHaveProperty("name", "AbortError");
  expect(calls).toEqual([]);
});

for (const status of [200, 401, 409]) test(`console stale provider submission ${status} cannot alter next dialog or busy state`, async () => {
  let finish!: (response: Response) => void;
  const { ui, node, form } = harness("console", () => new Promise(resolve => { finish = resolve; })); ui.state.user = user;
  const pending = ui.submitForm(form("provider", { providerId: "former", apiKey: "former-secret" }));
  ui.clearSession(); ui.state.user = { userId: "next" }; ui.state.busy = true;
  node("#editor").open = true; node("#editor-body").innerHTML = "next form";
  finish(Response.json({ message: "former failure" }, { status }));
  await expect(pending).rejects.toHaveProperty("name", "AbortError");
  expect(ui.state.busy).toBe(true); expect(node("#editor").open).toBe(true);
  expect(node("#editor-body").innerHTML).toBe("next form"); expect(node("#toast").textContent).toBe("");
});

test("a queued close event cannot clear a newly opened console editor", () => {
  const { ui, node } = harness("console"); ui.state.user = user;
  ui.openForm("provider", null); ui.closeDialog(); ui.openForm("model-create", null);
  const current = node("#editor-body").innerHTML;
  node("#editor").listeners.get("close")();
  expect(node("#editor-body").innerHTML).toBe(current);
});

for (const kind of ["console", "workbench"] as const) test(`${kind} delayed JSON parsing cannot return former-account data`, async () => {
  let finish!: (value: object) => void;
  const { ui } = harness(kind, async () => ({ status: 200, ok: true, json: () => new Promise(resolve => { finish = resolve; }) }) as Response);
  const pending = ui.api("/session"); await Promise.resolve();
  ui.clearSession(); ui.state.user = { userId: "next" }; finish({ user });
  await expect(pending).rejects.toHaveProperty("name", "AbortError"); expect(ui.state.user).toEqual({ userId: "next" });
});

for (const status of [200, 401]) test(`late invitation ${status} cannot disclose a code to another account`, async () => {
  let finish!: (response: Response) => void;
  const { ui, node, form } = harness("console", () => new Promise(resolve => { finish = resolve; })); ui.state.operator = true;
  const pending = ui.submitAccountForm(form("invitation-create", { maxUses: "1", expiresAt: new Date(Date.now() + 86400000).toISOString() }));
  ui.clearSession(); ui.state.user = { userId: "next" };
  finish(Response.json({ code: "former-invitation" }, { status }));
  await expect(pending).rejects.toHaveProperty("name", "AbortError");
  expect(node("#editor").open).toBe(false); expect(node("#editor-body").innerHTML).toBe("");
});

test("console close clears detached input secrets including invitation codes", () => {
  const { ui, node } = harness("console");
  const secret = { value: "secret", defaultValue: "secret" };
  node("#editor-body").querySelectorAll = () => [secret];
  ui.closeDialog(); expect(secret.value).toBe(""); expect(secret.defaultValue).toBe("");
});

test("platform account forms retain invites/reset/disable but remove root KB grants", async () => {
  const { ui, node, form } = harness("console", async path => Response.json(path.endsWith("/invitations") ? { code: "one-time-secret" } : []));
  ui.state.operator = true;
  await ui.openAccountForm("invitation-create");
  await ui.submitAccountForm(form("invitation-create", { maxUses: "1", expiresAt: new Date(Date.now() + 86400000).toISOString() }));
  expect(node("#editor-body").innerHTML).toContain("one-time-secret");
  ui.closeDialog(); expect(node("#editor-body").innerHTML).toBe("");
  for (const endpoint of ["/users", "/invitations", "/reset-password", "/revoke", "/disable"]) expect(CONSOLE_JS).toContain(endpoint);
  expect(CONSOLE_JS).not.toMatch(/account-grant|授权知识库|accountState\.catalog/);
});

test("workbench console link derives same host/protocol and carries no bearer", async () => {
  const { ui, node } = workbench(); await ui.boot();
  expect(node("#console-link").href).toBe("https://vox.example:47821/");
  expect(node("#console-link").href).not.toContain("token");
  const alternate = workbench(async () => Response.json({ user, operator: false, agents: [], consoleOrigin: "https://console.example/" }));
  await alternate.ui.boot(); expect(alternate.node("#console-link").href).toBe("https://console.example/");
});

test("chat own messages use isolated local-operator while peer/team behavior remains", () => {
  const { ui, node } = workbench();
  Object.assign(ui.state, { user, agents: [{ agentId: "a", displayName: "A" }, { agentId: "b", displayName: "B" }], selectedAgentId: "a", messages: [{ messageId: "one", direction: "inbound", actorId: "local-operator", text: "Mine" }] });
  ui.renderTranscript(); expect(node("#transcript").innerHTML).toContain('class="msg is-user"');
  expect(node("#transcript").innerHTML).not.toContain("委派"); expect(node("#team-chips").innerHTML).toContain("@B");
  ui.applyWorkbenchEvent({ type: "inbound", inboxId: "peer", senderId: "b", senderDisplayName: "B", text: "Delegate" });
  ui.renderTranscript(); expect(node("#transcript").innerHTML).toContain("B 委派");
});

for (const eventFirst of [true, false]) test(`message ack and SSE deduplicate local actor with eventFirst=${eventFirst}`, async () => {
  let current: any;
  const inbound = { type: "inbound", inboxId: "same-inbox", senderId: "local-operator", senderDisplayName: "我", text: "A message" };
  const { ui, node } = workbench(async () => { if (eventFirst) current.applyWorkbenchEvent(inbound); return Response.json({ inboxId: "same-inbox" }); }); current = ui;
  Object.assign(ui.state, { user, agents: [{ agentId: "a", conversationId: "agent:a", displayName: "A" }], selectedAgentId: "a", messages: [] });
  node("#draft").value = "A message";
  await node("#composer").listeners.get("submit")({ preventDefault() {} });
  if (!eventFirst) ui.applyWorkbenchEvent(inbound);
  expect(ui.state.messages).toHaveLength(1); expect(ui.state.messages[0]).toMatchObject({ messageId: "same-inbox", actorId: "local-operator" });
  ui.applyWorkbenchEvent({ ...inbound, inboxId: "other-tab" }); expect(ui.state.messages).toHaveLength(2);
});

for (const newer of ["", "Second message"]) test(`failed chat send preserves draft with newer=${Boolean(newer)}`, async () => {
  let finish!: (response: Response) => void;
  const { ui, node } = workbench(() => new Promise(resolve => { finish = resolve; }));
  Object.assign(ui.state, { user, agents: [{ agentId: "a", conversationId: "agent:a", displayName: "A" }], selectedAgentId: "a" });
  node("#draft").value = "First message";
  const pending = node("#composer").listeners.get("submit")({ preventDefault() {} });
  node("#draft").value = newer; finish(Response.json({ message: "Unavailable" }, { status: 400 })); await pending;
  expect(node("#draft").value).toBe(newer || "First message");
  expect(ui.state.messages.some((message: { text: string }) => message.text.includes("First message"))).toBe(true);
});

test("chat 401 clears drafts, message caches and active SSE", async () => {
  const { ui, node } = workbench(async () => Response.json({}, { status: 401 }));
  const abort = new AbortController(); Object.assign(ui.state, { user, abort, agents: [{ agentId: "old" }], messages: [{ text: "private" }], selectedAgentId: "old" });
  node("#draft").value = "private draft";
  await expect(ui.api("/session")).rejects.toHaveProperty("status", 401);
  expect(abort.signal.aborted).toBe(true); expect(ui.state.messages).toEqual([]); expect(ui.state.agents).toEqual([]);
  expect(ui.state.selectedAgentId).toBe(""); expect(node("#draft").value).toBe("");
});


test("console preserves the selected Skill version and submits only explicit choices", async () => {
  const requests: Array<{ path: string; options: RequestInit }> = [];
  const { ui, node, form } = harness("console", async (path, options) => {
    requests.push({ path, options }); return Response.json(baseResponse(path));
  });
  ui.state.user = user;
  ui.state.agentSkillCatalog = { agent: [{ name: "research", digest: "new-digest", description: "Read sources" }, { name: "other", digest: "other-digest", description: "Other skill" }] };
  ui.openForm("agent", { agentId: "agent", displayName: "A", kind: "local", revision: 4, modelId: "m", capabilityPacks: ["assistant"], limits: {}, skills: [{ name: "research", digest: "old-digest" }] });
  const html = node("#editor-body").innerHTML;
  const options = await renderedAttributes(html, 'select[name="agentSkill"][data-skill-name="research"] option');
  expect(options.find(option => Object.hasOwn(option, "selected"))?.value).toBe("old-digest");
  expect(options.map(option => option.value)).toEqual(["", "new-digest", "old-digest"]);
  const data = form("agent", { displayName: "A", modelId: "m", assistant: "on", codingExecutionMode: "background", kind: "local" });
  data.dataset.objectId = "agent"; data.dataset.revision = "4";
  data.querySelectorAll = (selector: string) => selector === 'select[name="agentSkill"]' ? [
    { value: "new-digest", dataset: { skillName: "research" } }, { value: "", dataset: { skillName: "other" } },
  ] : [];
  await ui.submitForm(data);
  expect(requests[0]?.path).toBe("/api/admin/v1/agents/agent");
  expect(JSON.parse(String(requests[0]?.options.body))).toMatchObject({ expectedRevision: 4, skills: [{ name: "research", digest: "new-digest" }] });
  ui.clearSession();
  expect(ui.state.agentSkillCatalog).toEqual({});
});

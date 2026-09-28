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
function harness(kind: "console" | "workbench", fetcher: FetchStub = async path => Response.json(baseResponse(path)), hash = "", runtime: { crypto?: Partial<Crypto> } = globalThis) {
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
  const window = { listeners: new Map<string, Function>(), addEventListener(name: string, callback: Function) { this.listeners.set(name, callback); }, location: { hash, pathname: "/", search: "", href: `https://vox.example:47823/${hash}`, protocol: "https:", hostname: "vox.example", port: "47823" }, localStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  }, confirm: () => true, scrollTo() {} };
  const document = { querySelector: node, querySelectorAll: (selector: string) => selector === ".nav-item" ? [...views, "accounts"].map(view => { const n = node(`[data-view="${view}"]`); n.dataset.view = view; return n; }) : [], body: node("body"), listeners: new Map(), addEventListener(name: string, callback: Function) { this.listeners.set(name, callback); } };
  const exports = kind === "console"
    ? "state, accountState, api, boot, loadBase, loadConfig, ensureModels, ensureQcaCatalog, loadKnowledge, loadKnowloomKbs, loadTasks, loadAnnouncementTargets, refreshAccounts, openForm, submitForm, openAccountForm, submitAccountForm, closeDialog, render"
    : "state, api, boot, openAgent, renderTranscript, applyWorkbenchEvent";
  const source = (kind === "console" ? CONSOLE_JS : WORKBENCH_JS).replace(/(?:restoreSession|boot)\(\);\s*$/, "");
  const ui = new Function("document", "window", "location", "fetch", "history", "FormData", "setTimeout", "globalThis", source + `
    return { ${exports},
      restoreSession: typeof restoreSession === "function" ? restoreSession : null,
      logout: typeof logout === "function" ? logout : null,
      setAuthMode: typeof setAuthMode === "function" ? setAuthMode : null,
      clearSession: typeof clearSession === "function" ? clearSession : null,
      authenticationBody: typeof authenticationBody === "function" ? authenticationBody : null };
  `)(document, window, window.location, fetcher, { replaceState() {} }, function(form: { values: FormData }) { return form.values; }, () => 0, runtime);
  const click = (dataset: Record<string, string>) => document.listeners.get("click")({ target: { closest: () => ({ dataset, closest: () => form("agent") }) } });
  function form(kind: string, values: Record<string, string> = {}) {
    const result = node("form:" + kind); result.dataset = { kind, generation: String(ui.state.generation) }; result.values = new FormData();
    for (const [key, value] of Object.entries(values)) result.values.set(key, value);
    return result;
  }
  return { ui, nodes, node, stored, window, document, click, form };
}
function workbench(fetcher?: FetchStub) { return harness("workbench", fetcher); }

function savedLoginRecord(stored: Map<string, string>, mode: string, token = "") {
  const record = stored.get("voxloom.console.saved-login-epoch");
  expect(record).toBeString();
  expect(JSON.parse(record!)).toEqual({ epoch: stored.get("voxloom.console.logout-epoch") || "", mode, tokenHash: token ? new Bun.CryptoHasher("sha256").update(token).digest("hex") : "", id: expect.any(String) });
  if (token) expect(record).not.toContain(token);
  return record!;
}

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
    expect(node("#login-password").value).toBe("");
    if (kind === "console") expect([...stored.entries()]).toEqual([["voxloom.console.auth-mode", "account"], ["voxloom.console.saved-login-epoch", savedLoginRecord(stored, "account")]]);
    else expect(stored.size).toBe(0);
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
    expect(calls[0]?.options.headers).not.toHaveProperty("Authorization");
    if (kind === "console") {
      expect([...stored.entries()]).toEqual([["voxloom.console.logout-epoch", expect.any(String)], ["voxloom.console.auth-mode", "signed_out"]]);
      expect(stored.get("voxloom.console.logout-epoch")).toBeTruthy();
    } else expect(stored.size).toBe(0);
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

test("console restores an explicitly remembered operator without repasting the token", async () => {
  const calls: Array<{ path: string; options: RequestInit }> = [];
  const { ui, stored, node } = harness("console", async (path, options) => {
    calls.push({ path, options });
    return Response.json(path.endsWith("/session") ? { operator: true, user: null } : baseResponse(path));
  });
  stored.set("voxloom.console.auth-mode", "operator");
  stored.set("voxloom.console.token", "remembered-fixture");
  await ui.restoreSession();
  expect(calls[0]?.path).toBe("/api/admin/v1/session");
  expect(calls[0]?.options.headers).toHaveProperty("Authorization", "Bearer remembered-fixture");
  expect(ui.state.operator).toBe(true);
  expect(ui.state.user).toBeNull();
  expect(ui.state.token).toBe("remembered-fixture");
  expect(node("#login-token").value).toBe("");
  expect(node("#login-veil").hidden).toBe(true);
});

test("console expired personal mode never falls back to a stale operator token", async () => {
  const calls: Array<{ path: string; options: RequestInit }> = [];
  const { ui, stored, node } = harness("console", async (path, options) => {
    calls.push({ path, options }); return Response.json({}, { status: 401 });
  });
  stored.set("voxloom.console.auth-mode", "account");
  stored.set("voxloom.console.token", "stale-fixture");
  await ui.restoreSession();
  expect(calls.map(call => call.path)).toEqual(["/api/admin/v1/session"]);
  expect(calls[0]?.options.headers).not.toHaveProperty("Authorization");
  expect(calls[0]?.options.credentials).toBe("same-origin");
  expect(ui.state.user).toBeNull();
  expect(ui.state.operator).toBe(false);
  expect(ui.state.token).toBe("");
  expect(ui.state.authMode).toBe("login");
  expect(node("#login-veil").hidden).toBe(false);
});

test("console legacy operator cache remains cookie-first and offers explicit recovery after 401", async () => {
  const calls: Array<{ path: string; options: RequestInit }> = [];
  const { ui, stored, node, form } = harness("console", async (path, options) => {
    calls.push({ path, options });
    if (!(options.headers as any).Authorization) return Response.json({}, { status: 401 });
    return Response.json(path.endsWith("/session") ? { operator: true, user: null } : baseResponse(path));
  });
  stored.set("voxloom.console.token", "legacy-fixture");
  await ui.restoreSession();
  expect(calls.map(call => call.path)).toEqual(["/api/admin/v1/session"]);
  expect(calls[0]?.options.headers).not.toHaveProperty("Authorization");
  expect(calls[0]?.options.credentials).toBe("same-origin");
  expect(stored.get("voxloom.console.token")).toBe("legacy-fixture");
  expect(stored.has("voxloom.console.auth-mode")).toBe(false);
  expect(ui.state.authMode).toBe("login");
  expect(ui.state.user).toBeNull();
  expect(ui.state.operator).toBe(false);
  expect(node("#login-hint").textContent).toContain("保存的操作者令牌");
  expect(node("#login-hint").textContent).toContain("无需重新粘贴");
  node("#operator-toggle").listeners.get("click")();
  expect(node("#login-token").value).toBe("legacy-fixture");
  node("#login-form").values = form("auth").values;
  calls.length = 0;
  await node("#login-form").listeners.get("submit")({ preventDefault() {} });
  expect(calls[0]?.path).toBe("/api/admin/v1/session");
  expect(calls[0]?.options.headers).toHaveProperty("Authorization", "Bearer legacy-fixture");
  expect(ui.state.operator).toBe(true);
  expect(ui.state.token).toBe("legacy-fixture");
  expect(node("#login-veil").hidden).toBe(true);
  expect(node("#login-token").value).toBe("");
  savedLoginRecord(stored, "operator", "legacy-fixture");
});

test("console saved signed-out mode never probes a cookie or saved token", async () => {
  const calls: string[] = [];
  const { ui, stored, node } = harness("console", async path => {
    calls.push(path); return Response.json(baseResponse(path));
  });
  stored.set("voxloom.console.auth-mode", "signed_out");
  stored.set("voxloom.console.token", "signed-out-fixture");
  await ui.restoreSession();
  expect(calls).toEqual([]);
  expect(ui.state.user).toBeNull();
  expect(ui.state.operator).toBe(false);
  expect(ui.state.authMode).toBe("login");
  expect(node("#login-veil").hidden).toBe(false);
});

test("console rejects a personal session for remembered operator mode before private reads", async () => {
  const calls: string[] = [];
  const { ui, stored, node } = harness("console", async path => {
    calls.push(path); return Response.json(baseResponse(path));
  });
  stored.set("voxloom.console.auth-mode", "operator");
  stored.set("voxloom.console.token", "mismatched-fixture");
  await ui.restoreSession();
  expect(calls).toEqual(["/api/admin/v1/session"]);
  expect(ui.state.user).toBeNull();
  expect(ui.state.operator).toBe(false);
  expect(ui.state.token).toBe("");
  expect(node("#login-veil").hidden).toBe(false);
  expect(node("#login-hint").textContent).toContain("登录身份发生变化");
});

test("console explicit operator login remains usable when saving preferences fails", async () => {
  const writes: Array<[string, string]> = [];
  const { ui, stored, node, window } = harness("console", async path =>
    Response.json(path.endsWith("/session") ? { operator: true, user: null } : baseResponse(path)), "#token=storage-failure-fixture");
  stored.set("voxloom.console.auth-mode", "operator");
  stored.set("voxloom.console.token", "storage-failure-fixture");
  window.localStorage.setItem = (key, value) => { writes.push([key, value]); throw new Error("fixture storage unavailable"); };
  await ui.restoreSession();
  expect(ui.state.operator).toBe(true);
  expect(ui.state.token).toBe("storage-failure-fixture");
  expect(ui.state.user).toBeNull();
  expect(node("#login-veil").hidden).toBe(true);
  expect(node("#toast").textContent).toContain("无法确认");
  expect(node("#toast").textContent).not.toContain("storage-failure-fixture");
  expect(writes).toEqual([["voxloom.console.auth-mode", "signed_out"]]);
  expect(stored.has("voxloom.console.token")).toBe(false);
});

test("console remembered operator without a token requires input instead of probing a cookie", async () => {
  const calls: string[] = [];
  const { ui, stored, node } = harness("console", async path => {
    calls.push(path); return Response.json(baseResponse(path));
  });
  stored.set("voxloom.console.auth-mode", "operator");
  await ui.restoreSession();
  expect(calls).toEqual([]);
  expect(ui.state.authMode).toBe("operator");
  expect(ui.state.user).toBeNull();
  expect(ui.state.operator).toBe(false);
  expect(node("#login-veil").hidden).toBe(false);
  expect(node("#login-token").value).toBe("");
});

test("console unreadable saved mode fails closed instead of treating signed-out as absent", async () => {
  const calls: string[] = [];
  const { ui, stored, node, window } = harness("console", async path => {
    calls.push(path); return Response.json(baseResponse(path));
  });
  stored.set("voxloom.console.auth-mode", "signed_out");
  window.localStorage.getItem = key => {
    if (key === "voxloom.console.auth-mode") throw new Error("fixture preference unavailable");
    return stored.get(key) ?? null;
  };
  await ui.restoreSession();
  expect(calls).toEqual([]);
  expect(ui.state.user).toBeNull();
  expect(ui.state.operator).toBe(false);
  expect(node("#login-veil").hidden).toBe(false);
  expect(node("#login-hint").textContent).toContain("无法读取");
});

test("console failed hash-token persistence disarms legacy credentials before the next restore", async () => {
  const calls: Array<{ path: string; options: RequestInit }> = [];
  const { ui, stored, node, window } = harness("console", async (path, options) => {
    calls.push({ path, options });
    return Response.json(path.endsWith("/session") ? { operator: true, user: null } : baseResponse(path));
  }, "#token=new-fixture");
  stored.set("voxloom.console.token", "old-fixture");
  window.localStorage.setItem = (key, value) => {
    if (key === "voxloom.console.token") throw new Error("fixture token write failed");
    return stored.set(key, value);
  };
  await ui.restoreSession();
  expect(calls[0]?.options.headers).toHaveProperty("Authorization", "Bearer new-fixture");
  expect(ui.state.operator).toBe(true);
  expect(ui.state.token).toBe("new-fixture");
  expect(node("#login-veil").hidden).toBe(true);
  expect(stored.get("voxloom.console.auth-mode")).toBe("signed_out");
  expect(stored.has("voxloom.console.token")).toBe(false);
  expect(node("#toast").textContent).toContain("无法确认");
  expect(node("#toast").textContent).not.toMatch(/new-fixture|old-fixture/);
  window.location.hash = "";
  calls.length = 0;
  await ui.restoreSession();
  expect(calls).toEqual([]);
  expect(ui.state.user).toBeNull();
  expect(ui.state.operator).toBe(false);
  expect(node("#login-veil").hidden).toBe(false);
});

test("console visibility changes cannot refresh private data before operator session validation", async () => {
  let finish!: (response: Response) => void;
  const calls: string[] = [];
  const { ui, node, document } = harness("console", async path => {
    calls.push(path);
    if (path.endsWith("/session")) return new Promise(resolve => { finish = resolve; });
    return Response.json(baseResponse(path));
  }, "#token=visibility-fixture");
  const pending = ui.restoreSession();
  expect(node("#shell").inert).toBe(true);
  document.listeners.get("visibilitychange")();
  const beforeSession = [...calls];
  finish(Response.json({ operator: true, user: null }));
  await pending;
  expect(beforeSession).toEqual(["/api/admin/v1/session"]);
  expect(calls).toContain("/api/admin/v1/agents");
  expect(ui.state.operator).toBe(true);
  expect(node("#shell").inert).toBe(false);
});

test("console failed logout clears UI immediately and warns about both network and local storage", async () => {
  const calls: Array<{ path: string; options: RequestInit }> = [];
  const { ui, stored, node, window } = harness("console", async (path, options) => {
    calls.push({ path, options }); throw new Error("logout-fixture network failure");
  });
  Object.assign(ui.state, { user, operator: true, token: "logout-fixture", agents: [{ agentId: "private-fixture" }] });
  stored.set("voxloom.console.auth-mode", "operator");
  stored.set("voxloom.console.token", "logout-fixture");
  node("#login-token").value = "logout-fixture";
  node("#login-password").value = "password-fixture";
  node("#content").innerHTML = "private fixture content";
  window.localStorage.removeItem = () => { throw new Error("logout-fixture removal failure"); };
  window.localStorage.setItem = () => { throw new Error("logout-fixture write failure"); };
  const pending = ui.logout();
  expect(ui.state.user).toBeNull();
  expect(ui.state.operator).toBe(false);
  expect(ui.state.token).toBe("");
  expect(ui.state.agents).toEqual([]);
  expect(node("#login-token").value).toBe("");
  expect(node("#login-password").value).toBe("");
  expect(node("#content").innerHTML).toBe("");
  expect(node("#login-veil").hidden).toBe(false);
  expect(node("#shell").inert).toBe(true);
  await pending;
  expect(calls.map(call => call.path)).toEqual(["/api/auth/v1/logout"]);
  expect(calls[0]?.options.headers).toHaveProperty("x-voxloom-account-id", user.userId);
  expect(calls[0]?.options.headers).not.toHaveProperty("Authorization");
  expect(node("#login-hint").textContent).toContain("退出请求未确认");
  expect(node("#login-hint").textContent).toContain("本机");
  expect(node("#login-hint").textContent).not.toContain("logout-fixture");
});

test("console failed legacy-token recovery never claims the removed token is still available", async () => {
  const calls: Array<{ path: string; options: RequestInit }> = [];
  const { ui, stored, node, window } = harness("console", async (path, options) => {
    calls.push({ path, options }); return Response.json({}, { status: 401 });
  });
  stored.set("voxloom.console.token", "removed-legacy-fixture");
  window.localStorage.setItem = () => { throw new Error("fixture storage unavailable"); };
  await ui.restoreSession();
  expect(calls.map(call => call.path)).toEqual(["/api/admin/v1/session"]);
  expect(calls[0]?.options.headers).not.toHaveProperty("Authorization");
  expect(stored.has("voxloom.console.token")).toBe(false);
  expect(stored.has("voxloom.console.auth-mode")).toBe(false);
  expect(ui.state.authMode).toBe("login");
  expect(node("#login-hint").textContent).toContain("无法恢复");
  expect(node("#login-hint").textContent).not.toMatch(/无需重新粘贴|本机有保存/);
  expect(node("#login-hint").textContent).not.toContain("removed-legacy-fixture");
});

test("console unknown saved mode stays cookie-first and remembers the verified personal session", async () => {
  const calls: Array<{ path: string; options: RequestInit }> = [];
  const { ui, stored, node } = harness("console", async (path, options) => {
    calls.push({ path, options }); return Response.json(baseResponse(path));
  });
  stored.set("voxloom.console.auth-mode", "unknown-fixture");
  stored.set("voxloom.console.token", "unknown-mode-fixture");
  await ui.restoreSession();
  expect(calls[0]?.path).toBe("/api/admin/v1/session");
  expect(calls.every(call => call.options.credentials === "same-origin" && !(call.options.headers as any).Authorization)).toBe(true);
  expect(ui.state.user).toEqual(user);
  expect(ui.state.operator).toBe(false);
  expect(node("#login-veil").hidden).toBe(true);
  expect([...stored.entries()]).toEqual([["voxloom.console.auth-mode", "account"], ["voxloom.console.saved-login-epoch", savedLoginRecord(stored, "account")]]);
});

for (const mode of ["login", "operator"] as const) test(`console explicit ${mode} disarms storage before replacing credentials and arming the verified mode`, async () => {
  const calls: Array<{ path: string; options: RequestInit }> = [];
  const writes: Array<[string, string, string?]> = [];
  const { ui, stored, node, window, form } = harness("console", async (path, options) => {
    calls.push({ path, options });
    return Response.json(path.includes("/auth/") ? { user } : path.endsWith("/session") && mode === "operator" ? { operator: true, user: null } : baseResponse(path));
  });
  stored.set("voxloom.console.auth-mode", "operator");
  stored.set("voxloom.console.token", "former-fixture");
  window.localStorage.setItem = (key, value) => { writes.push(["set", key, value]); return stored.set(key, value); };
  window.localStorage.removeItem = key => { writes.push(["remove", key]); return stored.delete(key); };
  ui.setAuthMode(mode);
  node("#login-token").value = "manual-fixture";
  node("#login-form").values = form("auth", { username: "alice", password: "password-fixture" }).values;
  await node("#login-form").listeners.get("submit")({ preventDefault() {} });
  expect(writes).toEqual([
    ["set", "voxloom.console.auth-mode", "signed_out"],
    ["set", "voxloom.console.saved-login-epoch", savedLoginRecord(stored, mode === "operator" ? "operator" : "account", mode === "operator" ? "manual-fixture" : "")],
    mode === "operator" ? ["set", "voxloom.console.token", "manual-fixture"] : ["remove", "voxloom.console.token"],
    ["set", "voxloom.console.auth-mode", mode === "operator" ? "operator" : "account"],
  ]);
  expect(calls[0]?.path).toBe(mode === "operator" ? "/api/admin/v1/session" : "/api/auth/v1/login");
  for (const call of calls) {
    if (mode === "operator") expect(call.options.headers).toHaveProperty("Authorization", "Bearer manual-fixture");
    else expect(call.options.headers).not.toHaveProperty("Authorization");
  }
  expect(ui.state.operator).toBe(mode === "operator");
  expect(ui.state.user).toEqual(mode === "operator" ? null : user);
  expect(node("#login-veil").hidden).toBe(true);
  expect(node("#login-token").value).toBe("");
  expect(stored.get("voxloom.console.token")).toBe(mode === "operator" ? "manual-fixture" : undefined);
});

for (const mode of ["login", "operator"] as const) test(`console explicit ${mode} rejects the opposite session role before loading private data`, async () => {
  const calls: string[] = [];
  const { ui, stored, node, form } = harness("console", async path => {
    calls.push(path);
    return Response.json(path.endsWith("/session") && mode === "login" ? { operator: true, user: null } : baseResponse(path));
  });
  ui.setAuthMode(mode);
  node("#login-token").value = "mismatched-manual-fixture";
  node("#login-form").values = form("auth", { username: "alice", password: "password-fixture" }).values;
  await node("#login-form").listeners.get("submit")({ preventDefault() {} });
  expect(calls).toEqual(mode === "operator" ? ["/api/admin/v1/session"] : ["/api/auth/v1/login", "/api/admin/v1/session"]);
  expect(ui.state.user).toBeNull();
  expect(ui.state.operator).toBe(false);
  expect(ui.state.token).toBe("");
  expect(node("#shell").inert).toBe(true);
  expect(node("#login-veil").hidden).toBe(false);
  expect(node("#login-hint").textContent).toContain("登录身份发生变化");
  expect(stored.size).toBe(0);
});

test("console a failed final mode write removes the new token and leaves auto-restore disarmed", async () => {
  const { ui, stored, node, window } = harness("console", async path =>
    Response.json(path.endsWith("/session") ? { operator: true, user: null } : baseResponse(path)), "#token=arm-failure-fixture");
  const writes: Array<[string, string]> = [];
  window.localStorage.setItem = (key, value) => {
    writes.push([key, value]);
    if (key === "voxloom.console.auth-mode" && value === "operator") throw new Error("fixture final mode write failed");
    return stored.set(key, value);
  };
  await ui.restoreSession();
  const record = savedLoginRecord(stored, "operator", "arm-failure-fixture");
  expect(writes).toEqual([
    ["voxloom.console.auth-mode", "signed_out"],
    ["voxloom.console.saved-login-epoch", record],
    ["voxloom.console.token", "arm-failure-fixture"],
    ["voxloom.console.auth-mode", "operator"],
  ]);
  expect([...stored.entries()]).toEqual([["voxloom.console.auth-mode", "signed_out"], ["voxloom.console.saved-login-epoch", record]]);
  expect(ui.state.operator).toBe(true);
  expect(ui.state.token).toBe("arm-failure-fixture");
  expect(node("#login-veil").hidden).toBe(true);
  expect(node("#toast").textContent).toContain("无法确认");
  expect(node("#toast").textContent).not.toContain("arm-failure-fixture");
});

test("console confirmed logout still warns when a local credential could not be removed", async () => {
  const { ui, stored, node, window } = harness("console", async () => Response.json({}));
  Object.assign(ui.state, { user, operator: false });
  stored.set("voxloom.console.token", "retained-logout-fixture");
  window.localStorage.removeItem = () => { throw new Error("fixture removal unavailable"); };
  await ui.logout();
  expect(ui.state.user).toBeNull();
  expect(ui.state.operator).toBe(false);
  expect(stored.get("voxloom.console.auth-mode")).toBe("signed_out");
  expect(node("#login-hint").textContent).toContain("退出请求已完成");
  expect(node("#login-hint").textContent).toContain("无法确认本机");
  expect(node("#login-hint").textContent).not.toContain("retained-logout-fixture");
});

const logoutEpochKey = "voxloom.console.logout-epoch";
const savedLoginEpochKey = "voxloom.console.saved-login-epoch";

test("console cross-tab logout fences a pending restore before any private reads or rearming", async () => {
  const calls: string[] = [];
  let finish!: (response: Response) => void;
  const a = harness("console", async path => {
    calls.push(path);
    return path.endsWith("/session") ? new Promise(resolve => { finish = resolve; }) : Response.json(baseResponse(path));
  });
  const b = harness("console", async () => Response.json({}));
  a.window.localStorage = b.window.localStorage;
  b.stored.set("voxloom.console.auth-mode", "operator");
  b.stored.set("voxloom.console.token", "fenced-fixture");
  Object.assign(b.ui.state, { operator: true, token: "fenced-fixture" });
  const pending = a.ui.restoreSession();
  await b.ui.logout();
  const afterLogout = [...b.stored.entries()];
  finish(Response.json({ operator: true, user: null }));
  await pending;
  expect(calls).toEqual(["/api/admin/v1/session"]);
  expect([...b.stored.entries()]).toEqual(afterLogout);
  expect(b.stored.get("voxloom.console.auth-mode")).toBe("signed_out");
  expect(b.stored.has("voxloom.console.token")).toBe(false);
  expect(b.stored.get(logoutEpochKey)).toBeTruthy();
  expect(a.ui.state.user).toBeNull();
  expect(a.ui.state.operator).toBe(false);
  expect(a.node("#shell").inert).toBe(true);
  calls.length = 0;
  await a.ui.restoreSession();
  expect(calls).toEqual([]);
});

test("console old restore cannot overwrite a post-logout login or clear a new form", async () => {
  let finish!: (response: Response) => void;
  const a = harness("console", async path => path.endsWith("/session") ? new Promise(resolve => { finish = resolve; }) : Response.json(baseResponse(path)), "#token=old-fence-fixture");
  const b = harness("console", async path => Response.json(path.endsWith("/session") ? { operator: true, user: null } : baseResponse(path)));
  a.window.localStorage = b.window.localStorage;
  const pending = a.ui.restoreSession();
  await b.ui.logout();
  const epoch = b.stored.get(logoutEpochKey);
  expect(a.window.listeners.get("storage")).toBeFunction();
  a.window.listeners.get("storage")!({ key: logoutEpochKey, newValue: epoch, storageArea: a.window.localStorage });
  a.ui.setAuthMode("register");
  a.node("#login-password").value = "next-form-fixture";
  b.window.location.hash = "#token=new-fence-fixture";
  await b.ui.restoreSession();
  const afterLogin = [...b.stored.entries()];
  finish(Response.json({ operator: true, user: null }));
  await pending;
  expect([...b.stored.entries()]).toEqual(afterLogin);
  expect(b.stored.get("voxloom.console.token")).toBe("new-fence-fixture");
  expect(b.stored.get("voxloom.console.auth-mode")).toBe("operator");
  expect(a.node("#login-password").value).toBe("next-form-fixture");
  expect(a.ui.state.authMode).toBe("register");
});

test("console manual login also fences a session response after another tab logs out", async () => {
  let finish!: (response: Response) => void;
  const calls: string[] = [];
  const a = harness("console", async path => {
    calls.push(path);
    return path.endsWith("/session") ? new Promise(resolve => { finish = resolve; }) : Response.json(baseResponse(path));
  });
  const b = harness("console", async () => Response.json({}));
  a.window.localStorage = b.window.localStorage;
  a.ui.setAuthMode("operator");
  a.node("#login-token").value = "manual-fenced-fixture";
  a.node("#login-form").values = a.form("auth").values;
  const pending = a.node("#login-form").listeners.get("submit")({ preventDefault() {} });
  await b.ui.logout();
  finish(Response.json({ operator: true, user: null }));
  await pending;
  expect(calls).toEqual(["/api/admin/v1/session"]);
  expect(a.ui.state.operator).toBe(false);
  expect(b.stored.get("voxloom.console.auth-mode")).toBe("signed_out");
  expect(b.stored.has("voxloom.console.token")).toBe(false);
});

test("console logout interleaved with credential writes cannot arm an old epoch for the next visit", async () => {
  const calls: string[] = [];
  const a = harness("console", async path => {
    calls.push(path); return Response.json(path.endsWith("/session") ? { operator: true, user: null } : baseResponse(path));
  }, "#token=interleave-fixture");
  const b = harness("console", async () => Response.json({}));
  a.window.localStorage = b.window.localStorage;
  const write = b.window.localStorage.setItem;
  let logout: Promise<void> | undefined;
  b.window.localStorage.setItem = (key, value) => {
    if (key === "voxloom.console.token" && !logout) logout = b.ui.logout();
    return write(key, value);
  };
  await a.ui.restoreSession();
  await logout;
  expect(logout).toBeDefined();
  expect(a.ui.state.operator).toBe(false);
  a.window.location.hash = "";
  calls.length = 0;
  await a.ui.restoreSession();
  expect(calls).toEqual([]);
  expect(a.node("#shell").inert).toBe(true);
});

test("console a storage logout event clears only this tab, not another tab's newly saved token", async () => {
  const a = harness("console");
  const b = harness("console", async path => Response.json(path.endsWith("/session") ? { operator: true, user: null } : baseResponse(path)));
  a.window.localStorage = b.window.localStorage;
  await a.ui.restoreSession();
  await b.ui.logout();
  b.window.location.hash = "#token=other-tab-fixture";
  await b.ui.restoreSession();
  const snapshot = [...b.stored.entries()];
  expect(a.window.listeners.get("storage")).toBeFunction();
  a.window.listeners.get("storage")!({ key: logoutEpochKey, newValue: b.stored.get(logoutEpochKey), storageArea: a.window.localStorage });
  expect(a.ui.state.user).toBeNull();
  expect(a.node("#content").innerHTML).toBe("");
  expect(a.node("#shell").inert).toBe(true);
  expect([...b.stored.entries()]).toEqual(snapshot);
});

for (const action of ["restore", "hash", "login"] as const) test(`console ${action} fails closed when the logout epoch cannot be read`, async () => {
  const calls: string[] = [];
  const h = harness("console", async path => { calls.push(path); return Response.json(baseResponse(path)); }, action === "hash" ? "#token=epoch-read-fixture" : "");
  h.window.localStorage.getItem = key => { if (key === logoutEpochKey) throw new Error("fixture epoch unavailable"); return h.stored.get(key) ?? null; };
  h.node("#login-form").values = h.form("auth", { username: "alice", password: "password-fixture" }).values;
  if (action === "login") await h.node("#login-form").listeners.get("submit")({ preventDefault() {} });
  else await h.ui.restoreSession();
  expect(calls).toEqual([]);
  expect(h.ui.state.user).toBeNull();
  expect(h.ui.state.operator).toBe(false);
  expect(h.node("#login-hint").textContent).toContain("无法读取");
});

for (const failure of ["unreadable", "mismatch"] as const) test(`console saved login epoch ${failure} cannot restore a cookie or operator`, async () => {
  const calls: string[] = [];
  const h = harness("console", async path => { calls.push(path); return Response.json(baseResponse(path)); });
  h.stored.set(logoutEpochKey, "current-epoch-fixture");
  h.stored.set("voxloom.console.auth-mode", "operator");
  h.stored.set("voxloom.console.token", "old-epoch-fixture");
  h.stored.set(savedLoginEpochKey, "old-epoch-fixture");
  if (failure === "unreadable") h.window.localStorage.getItem = key => { if (key === savedLoginEpochKey) throw new Error("fixture saved epoch unavailable"); return h.stored.get(key) ?? null; };
  await h.ui.restoreSession();
  expect(calls).toEqual([]);
  expect(h.ui.state.operator).toBe(false);
  expect(h.node("#login-veil").hidden).toBe(false);
});

for (const key of [logoutEpochKey, "voxloom.console.auth-mode"]) test(`console confirmed server logout with failed ${key} cleanup requires manual cleanup, not retry`, async () => {
  const h = harness("console", async () => Response.json({}));
  h.ui.state.user = user;
  h.window.localStorage.setItem = (name, value) => { if (name === key) throw new Error("fixture write unavailable"); return h.stored.set(name, value); };
  await h.ui.logout();
  expect(h.node("#login-hint").textContent).toContain("无法确认本机");
  expect(h.node("#login-hint").textContent).toContain("手动清理浏览器站点数据");
  expect(h.node("#logout-retry").hidden).toBe(true);
});

test("console failed saved epoch write never arms credentials", async () => {
  const h = harness("console", async path => Response.json(path.endsWith("/session") ? { operator: true, user: null } : baseResponse(path)), "#token=epoch-write-fixture");
  h.window.localStorage.setItem = (key, value) => { if (key === savedLoginEpochKey) throw new Error("fixture write unavailable"); return h.stored.set(key, value); };
  await h.ui.restoreSession();
  expect(h.ui.state.operator).toBe(true);
  expect(h.stored.get("voxloom.console.auth-mode")).toBe("signed_out");
  expect(h.stored.has("voxloom.console.token")).toBe(false);
  expect(h.node("#toast").textContent).toContain("无法确认");
});

test("console retry logout is a CSP-safe visible veil button bound to the failed account", async () => {
  const buttons = await renderedAttributes(CONSOLE_HTML, "#login-veil #logout-retry");
  expect(buttons).toHaveLength(1);
  expect(buttons[0]).toMatchObject({ type: "button", hidden: "" });
  expect(await renderedAttributes(CONSOLE_HTML, "#shell #logout-retry")).toEqual([]);
  const calls: Array<{ path: string; options: RequestInit }> = [];
  const h = harness("console", async (path, options) => {
    calls.push({ path, options });
    if (calls.length === 1) throw new Error("fixture offline");
    return Response.json({});
  });
  h.ui.state.user = user;
  await h.ui.logout();
  expect(h.node("#shell").inert).toBe(true);
  expect(h.node("#login-veil").hidden).toBe(false);
  expect(h.node("#logout-retry").hidden).toBe(false);
  expect(h.node("#logout-retry").disabled).toBe(false);
  const writes: string[] = [];
  const snapshot = [...h.stored.entries()];
  h.window.localStorage.setItem = (key, value) => { writes.push(key); return h.stored.set(key, value); };
  h.window.localStorage.removeItem = key => { writes.push(key); return h.stored.delete(key); };
  await h.node("#logout-retry").listeners.get("click")();
  expect(calls.map(call => call.path)).toEqual(["/api/auth/v1/logout", "/api/auth/v1/logout"]);
  expect(calls[1]?.options.headers).toHaveProperty("x-voxloom-account-id", user.userId);
  expect(calls[1]?.options.headers).not.toHaveProperty("Authorization");
  expect(writes).toEqual([]);
  expect([...h.stored.entries()]).toEqual(snapshot);
  expect(h.node("#logout-retry").hidden).toBe(true);
});

test("console a new local login invalidates the old logout retry and its account target", async () => {
  const calls: string[] = [];
  const h = harness("console", async path => { calls.push(path); if (path.endsWith("/logout")) throw new Error("fixture offline"); return Response.json(baseResponse(path)); });
  h.ui.state.user = user;
  await h.ui.logout();
  expect(h.node("#logout-retry").listeners.get("click")).toBeFunction();
  h.node("#login-form").values = h.form("auth", { username: "alice", password: "password-fixture" }).values;
  await h.node("#login-form").listeners.get("submit")({ preventDefault() {} });
  const snapshot = [...h.stored.entries()];
  calls.length = 0;
  await h.node("#logout-retry").listeners.get("click")();
  expect(calls).toEqual([]);
  expect([...h.stored.entries()]).toEqual(snapshot);
  expect(h.ui.state.user).toEqual(user);
  expect(h.node("#logout-retry").hidden).toBe(true);
});

test("console retry carries the original account guard when a different Cookie account has appeared", async () => {
  let attempts = 0;
  let cookieUser = "alice";
  const h = harness("console", async (_path, options) => {
    if (++attempts === 1) throw new Error("fixture offline");
    if ((options.headers as any)["x-voxloom-account-id"] !== cookieUser) return Response.json({ code: "account_changed" }, { status: 409 });
    cookieUser = "";
    return Response.json({});
  });
  h.ui.state.user = user;
  await h.ui.logout();
  cookieUser = "bob";
  expect(h.node("#logout-retry").listeners.get("click")).toBeFunction();
  await h.node("#logout-retry").listeners.get("click")();
  expect(cookieUser).toBe("bob");
  expect(h.node("#logout-retry").hidden).toBe(true);
  expect(h.node("#login-hint").textContent).toContain("帐号");
});

test("console unknown operator Cookie identity requires manual cleanup with no automatic retry or storage writes", async () => {
  const calls: string[] = [];
  const h = harness("console", async path => { calls.push(path); throw new Error("fixture offline"); });
  Object.assign(h.ui.state, { operator: true, token: "unknown-account-fixture" });
  h.stored.set("voxloom.console.token", "unknown-account-fixture");
  await h.ui.logout();
  expect(h.ui.state.operator).toBe(false);
  expect(h.ui.state.token).toBe("");
  expect(h.stored.has("voxloom.console.token")).toBe(false);
  expect(h.node("#logout-retry").hidden).toBe(true);
  expect(h.node("#login-hint").textContent).toContain("服务器退出未确认");
  expect(h.node("#login-hint").textContent).toContain("手动清理本站浏览数据");
  const writes: string[] = [];
  const snapshot = [...h.stored.entries()];
  h.window.localStorage.setItem = (key, value) => { writes.push(key); return h.stored.set(key, value); };
  h.window.localStorage.removeItem = key => { writes.push(key); return h.stored.delete(key); };
  await h.node("#logout-retry").listeners.get("click")();
  expect(calls).toEqual(["/api/auth/v1/logout"]);
  expect(writes).toEqual([]);
  expect([...h.stored.entries()]).toEqual(snapshot);
});

test("console newer cross-tab logout invalidates a previously visible retry without touching newer storage", async () => {
  const calls: string[] = [];
  const a = harness("console", async path => { calls.push(path); throw new Error("fixture offline"); });
  const b = harness("console", async () => Response.json({}));
  a.window.localStorage = b.window.localStorage;
  a.ui.state.user = user;
  await a.ui.logout();
  expect(a.node("#logout-retry").listeners.get("click")).toBeFunction();
  await b.ui.logout();
  const snapshot = [...b.stored.entries()];
  a.window.listeners.get("storage")!({ key: logoutEpochKey, newValue: b.stored.get(logoutEpochKey), storageArea: a.window.localStorage });
  calls.length = 0;
  await a.node("#logout-retry").listeners.get("click")();
  expect(calls).toEqual([]);
  expect([...b.stored.entries()]).toEqual(snapshot);
  expect(a.node("#logout-retry").hidden).toBe(true);
});

test("console recorded login restores only with its matching epoch mode and token", async () => {
  const calls: Array<{ path: string; options: RequestInit }> = [];
  const h = harness("console", async (path, options) => { calls.push({ path, options }); return Response.json(path.endsWith("/session") ? { operator: true, user: null } : baseResponse(path)); });
  await h.ui.logout();
  h.window.location.hash = "#token=bound-fixture";
  await h.ui.restoreSession();
  savedLoginRecord(h.stored, "operator", "bound-fixture");
  h.window.location.hash = "";
  calls.length = 0;
  await h.ui.restoreSession();
  expect(calls[0]?.options.headers).toHaveProperty("Authorization", "Bearer bound-fixture");
  expect(h.ui.state.operator).toBe(true);
  h.stored.set("voxloom.console.token", "torn-fixture");
  calls.length = 0;
  await h.ui.restoreSession();
  expect(calls).toEqual([]);
  expect(h.ui.state.operator).toBe(false);
});

test("console delayed logout storage event cannot cancel a newer explicit login bound to current epoch", async () => {
  const h = harness("console", async path => Response.json(path.endsWith("/session") ? { operator: true, user: null } : baseResponse(path)));
  await h.ui.logout();
  h.window.location.hash = "#token=newer-event-fixture";
  await h.ui.restoreSession();
  const snapshot = [...h.stored.entries()];
  h.window.listeners.get("storage")!({ key: logoutEpochKey, newValue: "obsolete-event-fixture", storageArea: h.window.localStorage });
  expect(h.ui.state.operator).toBe(true);
  expect(h.node("#shell").inert).toBe(false);
  expect([...h.stored.entries()]).toEqual(snapshot);
});

test("console explicit hash bypasses unreadable preferences but never bypasses the logout fence", async () => {
  const h = harness("console", async path => Response.json(path.endsWith("/session") ? { operator: true, user: null } : baseResponse(path)), "#token=hash-priority-fixture");
  h.window.localStorage.getItem = key => { if (key === "voxloom.console.auth-mode") throw new Error("fixture preference unavailable"); return h.stored.get(key) ?? null; };
  await h.ui.restoreSession();
  expect(h.ui.state.operator).toBe(true);
  expect(h.ui.state.token).toBe("hash-priority-fixture");
});

for (const status of [200, 401]) test(`console logout while base data is pending blocks ${status} from saving or clearing newer credentials`, async () => {
  let finish!: (response: Response) => void;
  let reached!: () => void;
  const waiting = new Promise<void>(resolve => { reached = resolve; });
  const a = harness("console", async path => {
    if (path.endsWith("/agents")) { reached(); return new Promise(resolve => { finish = resolve; }); }
    return Response.json(path.endsWith("/session") ? { operator: true, user: null } : baseResponse(path));
  }, "#token=old-base-fixture");
  const b = harness("console", async path => Response.json(path.endsWith("/session") ? { operator: true, user: null } : baseResponse(path)));
  a.window.localStorage = b.window.localStorage;
  const pending = a.ui.restoreSession();
  await waiting;
  await b.ui.logout();
  b.window.location.hash = "#token=new-base-fixture";
  await b.ui.restoreSession();
  const snapshot = [...b.stored.entries()];
  finish(Response.json([], { status }));
  await pending;
  expect([...b.stored.entries()]).toEqual(snapshot);
  expect(a.ui.state.user).toBeNull();
  expect(a.ui.state.operator).toBe(false);
  expect(a.node("#shell").inert).toBe(true);
});

test("console retry becomes invalid when another tab logs in even before storage events arrive", async () => {
  const calls: string[] = [];
  const a = harness("console", async path => { calls.push(path); throw new Error("fixture offline"); });
  const b = harness("console", async path => Response.json(path.endsWith("/session") ? { operator: true, user: null } : baseResponse(path)));
  a.window.localStorage = b.window.localStorage;
  a.ui.state.user = user;
  await a.ui.logout();
  b.window.location.hash = "#token=retry-new-login-fixture";
  await b.ui.restoreSession();
  const snapshot = [...b.stored.entries()];
  calls.length = 0;
  await a.node("#logout-retry").listeners.get("click")();
  expect(calls).toEqual([]);
  expect([...b.stored.entries()]).toEqual(snapshot);
  expect(a.node("#logout-retry").hidden).toBe(true);
});

test("console an in-flight retry cannot reopen the retry entry or wipe the next login form", async () => {
  let finish!: (response: Response) => void;
  let attempts = 0;
  const h = harness("console", async path => {
    if (!path.endsWith("/logout")) return Response.json(baseResponse(path));
    if (++attempts === 1) throw new Error("fixture offline");
    return new Promise(resolve => { finish = resolve; });
  });
  h.ui.state.user = user;
  await h.ui.logout();
  const pending = h.node("#logout-retry").listeners.get("click")();
  expect(h.node("#logout-retry").disabled).toBe(true);
  await h.node("#logout-retry").listeners.get("click")();
  expect(attempts).toBe(2);
  h.ui.clearSession();
  h.ui.setAuthMode("register");
  h.node("#login-password").value = "new-login-form-fixture";
  h.node("#login-submit").disabled = true;
  finish(Response.json({ message: "fixture unavailable" }, { status: 503 }));
  await pending;
  expect(h.node("#login-password").value).toBe("new-login-form-fixture");
  expect(h.node("#login-submit").disabled).toBe(true);
  expect(h.node("#logout-retry").hidden).toBe(true);
});

test("console confirmed server logout never repairs a failed epoch write through the retry handler", async () => {
  const calls: string[] = [];
  const h = harness("console", async path => { calls.push(path); return Response.json({}); });
  const write = h.window.localStorage.setItem;
  h.window.localStorage.setItem = (key, value) => { if (key === logoutEpochKey) throw new Error("fixture unavailable"); return write(key, value); };
  h.ui.state.user = user;
  await h.ui.logout();
  const writes: string[] = [];
  const snapshot = [...h.stored.entries()];
  h.window.localStorage.setItem = (key, value) => { writes.push(key); return write(key, value); };
  h.window.localStorage.removeItem = key => { writes.push(key); return h.stored.delete(key); };
  await h.node("#logout-retry").listeners.get("click")();
  expect(calls).toEqual(["/api/auth/v1/logout"]);
  expect(writes).toEqual([]);
  expect([...h.stored.entries()]).toEqual(snapshot);
  expect(h.stored.has(logoutEpochKey)).toBe(false);
  expect(h.stored.has("voxloom.console.token")).toBe(false);
  expect(h.node("#login-hint").textContent).toContain("无法确认本机");
  expect(h.node("#login-hint").textContent).toContain("手动清理浏览器站点数据");
  expect(h.node("#logout-retry").hidden).toBe(true);
});

test("console retry fails closed while its local logout context cannot be read", async () => {
  const calls: string[] = [];
  const h = harness("console", async path => { calls.push(path); throw new Error("fixture offline"); });
  h.ui.state.user = user;
  await h.ui.logout();
  expect(h.node("#logout-retry").hidden).toBe(false);
  h.window.localStorage.getItem = () => { throw new Error("fixture storage unreadable"); };
  h.stored.set(logoutEpochKey, "new-unreadable-epoch-fixture");
  h.stored.set("voxloom.console.auth-mode", "operator");
  h.stored.set("voxloom.console.token", "new-unreadable-token-fixture");
  const snapshot = [...h.stored.entries()];
  calls.length = 0;
  await h.node("#logout-retry").listeners.get("click")();
  expect([...h.stored.entries()]).toEqual(snapshot);
  expect(calls).toEqual([]);
  expect(h.node("#login-hint").textContent).toContain("无法读取本机");
});

test("console clearing the account generation immediately hides the obsolete logout retry", async () => {
  const h = harness("console", async () => { throw new Error("fixture offline"); });
  h.ui.state.user = user;
  await h.ui.logout();
  expect(h.node("#logout-retry").hidden).toBe(false);
  h.ui.clearSession();
  h.ui.state.user = { userId: "bob" };
  expect(h.node("#logout-retry").hidden).toBe(true);
});

test("console a logout already observed by the session fence is not replayed onto a newly edited form", async () => {
  let finish!: (response: Response) => void;
  const a = harness("console", async path => path.endsWith("/session") ? new Promise(resolve => { finish = resolve; }) : Response.json(baseResponse(path)), "#token=event-fence-fixture");
  const b = harness("console", async () => Response.json({}));
  a.window.localStorage = b.window.localStorage;
  const pending = a.ui.restoreSession();
  await b.ui.logout();
  finish(Response.json({ operator: true, user: null }));
  await pending;
  a.ui.setAuthMode("register");
  a.node("#login-password").value = "edited-after-fence-fixture";
  a.window.listeners.get("storage")!({ key: logoutEpochKey, newValue: b.stored.get(logoutEpochKey), storageArea: a.window.localStorage });
  expect(a.node("#login-password").value).toBe("edited-after-fence-fixture");
  expect(a.ui.state.authMode).toBe("register");
});

test("console a real personal network retry never rewrites its persisted logout epoch", async () => {
  let epochWrites = 0;
  const calls: RequestInit[] = [];
  const h = harness("console", async (_path, options) => { calls.push(options); throw new Error("fixture offline"); });
  h.ui.state.user = user;
  const write = h.window.localStorage.setItem;
  h.window.localStorage.setItem = (key, value) => { if (key === logoutEpochKey) epochWrites++; return write(key, value); };
  await h.ui.logout();
  expect(h.node("#logout-retry").hidden).toBe(false);
  await h.node("#logout-retry").listeners.get("click")();
  expect(calls).toHaveLength(2);
  expect(calls[1]?.headers).toHaveProperty("x-voxloom-account-id", user.userId);
  expect(epochWrites).toBe(1);
});

for (const change of ["login", "logout"] as const) test(`console retry never mutates shared storage when another tab's ${change} interleaves after its precheck`, async () => {
  const calls: Array<{ path: string; options: RequestInit }> = [];
  const h = harness("console", async (path, options) => {
    calls.push({ path, options });
    if (calls.length === 1) throw new Error("fixture offline");
    return Response.json({ code: "account_changed" }, { status: 409 });
  });
  h.ui.state.user = user;
  await h.ui.logout();
  expect(h.node("#logout-retry").hidden).toBe(false);
  const writes: string[] = [];
  h.window.localStorage.setItem = (key, value) => { writes.push(key); return h.stored.set(key, value); };
  h.window.localStorage.removeItem = key => { writes.push(key); return h.stored.delete(key); };
  const read = h.window.localStorage.getItem;
  let switched = false;
  let newerSnapshot: Array<[string, string]> = [];
  h.window.localStorage.getItem = key => {
    const original = read(key);
    if (!switched && key === "voxloom.console.auth-mode") {
      switched = true;
      if (change === "logout") h.stored.set(logoutEpochKey, "new-logout-epoch-fixture");
      h.stored.set("voxloom.console.auth-mode", "operator");
      h.stored.set("voxloom.console.token", "new-precheck-token-fixture");
      h.stored.set(savedLoginEpochKey, JSON.stringify({ epoch: h.stored.get(logoutEpochKey), mode: "operator", tokenHash: new Bun.CryptoHasher("sha256").update("new-precheck-token-fixture").digest("hex"), id: "new-login-record-fixture" }));
      newerSnapshot = [...h.stored.entries()];
    }
    return original;
  };
  await h.node("#logout-retry").listeners.get("click")();
  expect(switched).toBe(true);
  expect(writes).toEqual([]);
  expect([...h.stored.entries()]).toEqual(newerSnapshot);
  expect(calls.length).toBeLessThanOrEqual(2);
  for (const call of calls.slice(1)) {
    expect(call.path).toBe("/api/auth/v1/logout");
    expect(call.options.headers).toHaveProperty("x-voxloom-account-id", user.userId);
    expect(call.options.headers).not.toHaveProperty("Authorization");
  }
  expect(h.node("#logout-retry").hidden).toBe(true);
  const attempts = calls.length;
  await h.node("#logout-retry").listeners.get("click")();
  expect(calls).toHaveLength(attempts);
  expect(writes).toEqual([]);
  expect([...h.stored.entries()]).toEqual(newerSnapshot);
});

test("console successful personal retry preserves the original storage failure warning without repairing storage", async () => {
  const calls: string[] = [];
  const h = harness("console", async path => {
    calls.push(path);
    if (calls.length === 1) throw new Error("fixture offline");
    return Response.json({});
  });
  h.ui.state.user = user;
  h.stored.set("voxloom.console.token", "uncleared-retry-fixture");
  h.window.localStorage.removeItem = () => { throw new Error("fixture remove failed"); };
  await h.ui.logout();
  expect(h.node("#logout-retry").hidden).toBe(false);
  const snapshot = [...h.stored.entries()];
  const writes: string[] = [];
  h.window.localStorage.setItem = (key, value) => { writes.push(key); return h.stored.set(key, value); };
  h.window.localStorage.removeItem = key => { writes.push(key); return h.stored.delete(key); };
  await h.node("#logout-retry").listeners.get("click")();
  expect(calls).toEqual(["/api/auth/v1/logout", "/api/auth/v1/logout"]);
  expect(writes).toEqual([]);
  expect([...h.stored.entries()]).toEqual(snapshot);
  expect(h.node("#login-hint").textContent).toContain("退出请求已完成");
  expect(h.node("#login-hint").textContent).toContain("无法确认本机");
  expect(h.node("#login-hint").textContent).toContain("手动清理浏览器站点数据");
  expect(h.node("#login-hint").textContent).not.toContain("uncleared-retry-fixture");
  expect(h.node("#logout-retry").hidden).toBe(true);
});

for (const [label, token] of [
  ["ASCII", "abc"],
  ["55-byte padding boundary", "a".repeat(55)],
  ["56-byte standard vector", "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"],
  ["63-byte boundary", "a".repeat(63)],
  ["64-byte block", "a".repeat(64)],
  ["65-byte boundary", "a".repeat(65)],
  ["multiple blocks", "fixture-".repeat(128)],
  ["Unicode UTF-8", "操作者-fixture-\u{1d11e}-e\u0301"],
] as const) test(`console without SubtleCrypto remembers and reopens an operator with a Bun-compatible ${label} fingerprint`, async () => {
  const response: FetchStub = async path => Response.json(path.endsWith("/session") ? { operator: true, user: null } : baseResponse(path));
  const h = harness("console", response, "", { crypto: {} });
  Object.assign(h.window.location, { protocol: "http:", hostname: "192.0.2.1", port: "47821", href: "http://192.0.2.1:47821/" });
  h.ui.setAuthMode("operator");
  h.node("#login-token").value = token;
  h.node("#login-form").values = h.form("auth").values;
  await h.node("#login-form").listeners.get("submit")({ preventDefault() {} });
  expect(h.ui.state.operator).toBe(true);
  expect(h.stored.get("voxloom.console.auth-mode")).toBe("operator");
  expect(JSON.parse(h.stored.get(savedLoginEpochKey)!)).toEqual({ epoch: "", mode: "operator", tokenHash: new Bun.CryptoHasher("sha256").update(token).digest("hex"), id: expect.any(String) });
  expect(h.node("#toast").textContent).toBe("");
  expect(h.node("#login-token").value).toBe("");

  const calls: Array<{ path: string; options: RequestInit }> = [];
  const reopened = harness("console", async (path, options) => { calls.push({ path, options }); return response(path, options); }, "", { crypto: {} });
  reopened.window.localStorage = h.window.localStorage;
  await reopened.ui.restoreSession();
  expect(calls[0]?.path).toBe("/api/admin/v1/session");
  expect(calls[0]?.options.headers).toHaveProperty("Authorization", "Bearer " + token);
  expect(reopened.ui.state.operator).toBe(true);
  expect(reopened.ui.state.token).toBe(token);
  expect(reopened.node("#login-veil").hidden).toBe(true);
  expect(reopened.node("#toast").textContent).toBe("");
});

test("console fingerprint persistence also works when crypto is entirely absent", async () => {
  const h = harness("console", async path => Response.json(path.endsWith("/session") ? { operator: true, user: null } : baseResponse(path)), "#token=no-crypto-fixture", {});
  await h.ui.restoreSession();
  expect(h.stored.get("voxloom.console.auth-mode")).toBe("operator");
  savedLoginRecord(h.stored, "operator", "no-crypto-fixture");
  expect(h.node("#toast").textContent).toBe("");
});

test("console without SubtleCrypto still rejects a torn saved record before any request", async () => {
  const h = harness("console", async path => Response.json(path.endsWith("/session") ? { operator: true, user: null } : baseResponse(path)), "#token=intact-hash-fixture");
  await h.ui.restoreSession();
  savedLoginRecord(h.stored, "operator", "intact-hash-fixture");
  h.stored.set("voxloom.console.token", "torn-hash-fixture");
  const calls: string[] = [];
  const reopened = harness("console", async path => { calls.push(path); return Response.json(baseResponse(path)); }, "", { crypto: {} });
  reopened.window.localStorage = h.window.localStorage;
  await reopened.ui.restoreSession();
  expect(calls).toEqual([]);
  expect(reopened.ui.state.operator).toBe(false);
  expect(reopened.ui.state.user).toBeNull();
  expect(reopened.node("#login-veil").hidden).toBe(false);
});

test("console without SubtleCrypto keeps the existing empty fingerprint sentinel for personal mode", async () => {
  const h = harness("console", undefined, "", { crypto: {} });
  await h.ui.restoreSession();
  savedLoginRecord(h.stored, "account");
  expect(h.stored.has("voxloom.console.token")).toBe(false);
  expect(h.ui.state.user).toEqual(user);
  expect(h.node("#toast").textContent).toBe("");
});

for (const nextMode of ["login", "operator"] as const) for (const status of [200, 401]) test(`console late operator restore ${status} cannot override a same-epoch explicit ${nextMode}`, async () => {
  let personal = false;
  const b = harness("console", async path => Response.json(path.endsWith("/session") && !personal ? { operator: true, user: null } : baseResponse(path)), "#token=initial-epoch-fixture");
  await b.ui.restoreSession();
  b.window.location.hash = "";
  const originalEpoch = b.stored.get(logoutEpochKey);
  const calls: string[] = [];
  let finish!: (response: Response) => void;
  let started!: () => void;
  const requested = new Promise<void>(resolve => { started = resolve; });
  const a = harness("console", async path => {
    calls.push(path);
    if (path.endsWith("/session")) { started(); return new Promise(resolve => { finish = resolve; }); }
    return Response.json(baseResponse(path));
  });
  a.window.localStorage = b.window.localStorage;
  const pending = a.ui.restoreSession();
  await requested;
  personal = nextMode === "login";
  b.ui.setAuthMode(nextMode);
  b.node("#login-token").value = "new-same-epoch-fixture";
  b.node("#login-form").values = b.form("auth", { username: "alice", password: "password-fixture" }).values;
  await b.node("#login-form").listeners.get("submit")({ preventDefault() {} });
  expect(b.ui.state.operator).toBe(!personal);
  expect(b.stored.get(logoutEpochKey)).toBe(originalEpoch);
  const snapshot = [...b.stored.entries()];
  finish(Response.json({ operator: true, user: null }, { status }));
  await pending;
  expect(calls).toEqual(["/api/admin/v1/session"]);
  expect([...b.stored.entries()]).toEqual(snapshot);
  expect(a.ui.state.user).toBeNull();
  expect(a.ui.state.operator).toBe(false);
  expect(a.ui.state.token).toBe("");
  expect(a.node("#shell").inert).toBe(true);
  expect(b.ui.state.user).toEqual(personal ? user : null);
  expect(b.stored.get("voxloom.console.auth-mode")).toBe(personal ? "account" : "operator");
  expect(b.stored.get("voxloom.console.token")).toBe(personal ? undefined : "new-same-epoch-fixture");
});

for (const mode of ["account", "operator"] as const) test(`console verified ${mode} auto-restore performs zero shared writes and preserves other tabs' records`, async () => {
  const response: FetchStub = async path => Response.json(path.endsWith("/session") && mode === "operator" ? { operator: true, user: null } : baseResponse(path));
  const a = harness("console", response, mode === "operator" ? "#token=stable-record-fixture" : "");
  await a.ui.restoreSession();
  const snapshot = [...a.stored.entries()];
  const writes: string[] = [];
  a.window.localStorage.setItem = (key, value) => { writes.push(key); return a.stored.set(key, value); };
  a.window.localStorage.removeItem = key => { writes.push(key); return a.stored.delete(key); };
  const b = harness("console", response);
  b.window.localStorage = a.window.localStorage;
  await b.ui.restoreSession();
  expect(b.ui.state.operator).toBe(mode === "operator");
  expect(b.ui.state.user).toEqual(mode === "operator" ? null : user);
  expect(writes).toEqual([]);
  expect([...a.stored.entries()]).toEqual(snapshot);
  await expect(a.ui.api("/session")).resolves.toMatchObject({ operator: mode === "operator" });
  expect(a.node("#login-veil").hidden).toBe(true);
});

for (const status of [200, 401]) test(`console late private ${status} after a same-epoch login clears only the former tab`, async () => {
  let deferAgents = false;
  let finish!: (response: Response) => void;
  const a = harness("console", async path => {
    if (deferAgents && path.endsWith("/agents")) return new Promise(resolve => { finish = resolve; });
    return Response.json(path.endsWith("/session") ? { operator: true, user: null } : baseResponse(path));
  }, "#token=former-private-fixture");
  await a.ui.restoreSession();
  deferAgents = true;
  const pending = a.ui.api("/agents");
  const b = harness("console", async path => Response.json(path.endsWith("/session") ? { operator: true, user: null } : baseResponse(path)));
  b.window.localStorage = a.window.localStorage;
  b.ui.setAuthMode("operator");
  b.node("#login-token").value = "next-private-fixture";
  b.node("#login-form").values = b.form("auth").values;
  await b.node("#login-form").listeners.get("submit")({ preventDefault() {} });
  const snapshot = [...a.stored.entries()];
  finish(Response.json([{ agentId: "former-agent-fixture" }], { status }));
  await expect(pending).rejects.toHaveProperty("name", "AbortError");
  expect([...a.stored.entries()]).toEqual(snapshot);
  expect(a.ui.state.operator).toBe(false);
  expect(a.ui.state.agents).toEqual([]);
  expect(a.node("#content").innerHTML).toBe("");
  expect(b.ui.state.token).toBe("next-private-fixture");
});

test("console legacy cookie migration cannot overwrite a same-epoch explicit login", async () => {
  let finish!: (response: Response) => void;
  const calls: string[] = [];
  const a = harness("console", async path => {
    calls.push(path);
    return path.endsWith("/session") ? new Promise(resolve => { finish = resolve; }) : Response.json(baseResponse(path));
  });
  const b = harness("console", async path => Response.json(path.endsWith("/session") ? { operator: true, user: null } : baseResponse(path)));
  a.window.localStorage = b.window.localStorage;
  const pending = a.ui.restoreSession();
  b.ui.setAuthMode("operator");
  b.node("#login-token").value = "explicit-over-legacy-fixture";
  b.node("#login-form").values = b.form("auth").values;
  await b.node("#login-form").listeners.get("submit")({ preventDefault() {} });
  const snapshot = [...b.stored.entries()];
  finish(Response.json(baseResponse("/session")));
  await pending;
  expect(calls).toEqual(["/api/admin/v1/session"]);
  expect([...b.stored.entries()]).toEqual(snapshot);
  expect(a.ui.state.user).toBeNull();
  expect(a.ui.state.operator).toBe(false);
});

test("console a failed record write cannot adopt or clear another login's record", async () => {
  const h = harness("console", async path => Response.json(path.endsWith("/session") ? { operator: true, user: null } : baseResponse(path)), "#token=failed-owner-fixture");
  const nextRecord = JSON.stringify({ epoch: "", mode: "operator", tokenHash: new Bun.CryptoHasher("sha256").update("other-record-fixture").digest("hex"), id: "other-owner-fixture" });
  h.window.localStorage.setItem = (key, value) => {
    if (key === savedLoginEpochKey) {
      h.stored.set(savedLoginEpochKey, nextRecord);
      h.stored.set("voxloom.console.auth-mode", "operator");
      h.stored.set("voxloom.console.token", "other-record-fixture");
      throw new Error("fixture save failed");
    }
    return h.stored.set(key, value);
  };
  await h.ui.restoreSession();
  expect(h.ui.state.operator).toBe(false);
  expect(h.ui.state.token).toBe("");
  expect(h.node("#shell").inert).toBe(true);
  expect(h.stored.get(savedLoginEpochKey)).toBe(nextRecord);
  expect(h.stored.get("voxloom.console.token")).toBe("other-record-fixture");
  expect(h.stored.get("voxloom.console.auth-mode")).toBe("operator");
});

test("console explicit hash bearer enables platform navigation only after session", async () => {
  const calls: Array<{ path: string; options: RequestInit }> = [];
  let finish!: (response: Response) => void;
  const { ui, node, document } = harness("console", async (path, options) => {
    calls.push({ path, options });
    return path.endsWith("/session") ? new Promise(resolve => { finish = resolve; }) : Response.json(baseResponse(path));
  }, "#token=explicit-root");
  const pending = ui.restoreSession();
  expect(node("#shell").inert).toBe(true);
  expect(node("#login-veil").hidden).toBe(false);
  expect(node('[data-view="accounts"]').hidden).toBe(true);
  expect(node('[data-view="provisions"]').hidden).toBe(true);
  expect(node("#content").innerHTML).toBe("");
  document.listeners.get("visibilitychange")();
  expect(calls.map(call => call.path)).toEqual(["/api/admin/v1/session"]);
  expect(calls[0]?.options.headers).toHaveProperty("Authorization", "Bearer explicit-root");
  finish(Response.json({ operator: true, user: null }));
  await pending;
  expect(calls.some(call => call.path.endsWith("/agents"))).toBe(true);
  expect(node("#shell").inert).toBe(false);
  expect(node('[data-view="accounts"]').hidden).toBe(false);
  expect(node('[data-view="provisions"]').hidden).toBe(false);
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

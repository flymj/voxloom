import { expect, test } from "bun:test";
import { WORKBENCH_HTML, WORKBENCH_JS, WORKBENCH_CSS } from "../src/channels/workbench/assets.ts";
import { workbenchMarkdownBrowserSource } from "../src/channels/workbench/markdown.ts";

// The `console` halves of this suite were ported to direct controller/app tests
// before being deleted here, per delivery plan A6 ("remove old raw-function
// slicing only after direct-controller tests replace it"). Nothing below reads
// src/admin/console-assets.ts any more. Destinations:
//   tests/console-client/session.test.ts        restore/login/logout protocol,
//     saved-login record and epoch ownership, storage write order, cross-tab and
//     in-flight fences, unreadable-storage fail-closed, published user copy.
//   tests/console-client/request-core.test.ts  request paths, headers, init
//     policy, account fencing, 401/409 rejection, bounded binary reads.
//   tests/console-client/app.test.ts            real-bundle DOM: the shell and
//     operator navigation stay closed until the session verifies, logout retry
//     controls, saved-operator recovery, form purging on reset.
//   tests/console-client/build.test.ts          the CSP-safe static shell.
//   tests/console-client/sha256.test.ts and session-storage.test.ts  the portable
//     token fingerprint, including origins without crypto.subtle.
//   tests/console-server.test.ts                the generated assets are served
//     through the src/admin/console-assets.ts facade over HTTP.
// Only the workbench and chat halves remain; they still drive WORKBENCH_JS.

type FetchStub = (path: string, options: RequestInit) => Promise<Response>;
const user = { userId: "alice", username: "alice", displayName: "Alice", enabled: true };
function baseResponse(path: string) {
  if (path.endsWith("/session")) return { user, operator: false, agents: [], connectionId: "local" };
  if (path.endsWith("/overview")) return { agents: {}, channels: {}, installations: {}, tasks: { states: {} } };
  if (path.endsWith("/models")) return { providers: {}, catalog: {} };
  if (path.endsWith("/tasks")) return { total: 0, states: {} };
  if (path.endsWith("/settings")) return {};
  if (path.endsWith("/status")) return { reachable: false };
  return [];
}

// Execute the shipped workbench script with a minimal DOM.
function harness(fetcher: FetchStub = async path => Response.json(baseResponse(path))) {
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
  const window = { listeners: new Map<string, Function>(), addEventListener(name: string, callback: Function) { this.listeners.set(name, callback); }, location: { hash: "", pathname: "/", search: "", href: "https://vox.example:47823/", protocol: "https:", hostname: "vox.example", port: "47823" }, localStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  }, confirm: () => true, scrollTo() {} };
  const document = { querySelector: node, querySelectorAll: () => [], body: node("body"), listeners: new Map(), addEventListener(name: string, callback: Function) { this.listeners.set(name, callback); } };
  const source = WORKBENCH_JS.replace(/(?:restoreSession|boot)\(\);\s*$/, "");
  const ui = new Function("document", "window", "location", "fetch", "history", "FormData", "setTimeout", "globalThis", source + `
    return { state, api, boot, openAgent, renderTranscript, renderThreads, applyWorkbenchEvent,
      restoreSession: typeof restoreSession === "function" ? restoreSession : null,
      logout: typeof logout === "function" ? logout : null,
      setAuthMode: typeof setAuthMode === "function" ? setAuthMode : null,
      clearSession: typeof clearSession === "function" ? clearSession : null,
      authenticationBody: typeof authenticationBody === "function" ? authenticationBody : null };
  `)(document, window, window.location, fetcher, { replaceState() {} }, function(form: { values: FormData }) { return form.values; }, () => 0, globalThis);
  function form(kind: string, values: Record<string, string> = {}) {
    const result = node("form:" + kind); result.dataset = { kind, generation: String(ui.state.generation) }; result.values = new FormData();
    for (const [key, value] of Object.entries(values)) result.values.set(key, value);
    return result;
  }
  return { ui, node, stored, window, document, form };
}

test("chat entry keeps labelled local CSP-safe forms", () => {
  // The console shell half of this gate moved: the generated v2 shell is a
  // static document validated at build time (tests/console-client/build.test.ts)
  // and served-asset assertions live in tests/console-server.test.ts.
  expect(() => new Function(WORKBENCH_JS)).not.toThrow();
  const html = WORKBENCH_HTML;
  for (const name of ["username", "password", "invitationCode", "displayName", "token"]) expect(html).toContain(`name="${name}"`);
  expect(html).toContain('minlength="10"');
  expect(html).not.toMatch(/\son\w+=|\sstyle=|<style[\s>]|<script(?![^>]*\bsrc=)/i);
  expect(html).not.toMatch(/(?:src|href)="https?:\/\//i);
  expect(WORKBENCH_CSS).toContain(":focus-visible");
  expect(WORKBENCH_JS.replace(workbenchMarkdownBrowserSource(), "")).not.toContain('style="');
  expect(WORKBENCH_HTML).toContain("管理控制台");
  expect(WORKBENCH_HTML).not.toContain("我的 Agents");
  expect(WORKBENCH_HTML).not.toContain("personal-dialog");
  expect(WORKBENCH_JS).not.toMatch(/\/api\/user\/v1|personalAgentBody|renderPersonalEditor|data-personal|管理员配置|仅提供问答/);
});

test("workbench cookie bootstrap ignores stored operator and exposes current identity", async () => {
  const calls: Array<{ path: string; options: RequestInit }> = [];
  const { ui, stored, node } = harness(async (path, options) => { calls.push({ path, options }); return Response.json(baseResponse(path)); });
  stored.set("voxloom.workbench.token", "legacy-operator");
  expect(ui.restoreSession).toBeFunction();
  await ui.restoreSession();
  expect(calls[0]?.path).toBe("/api/workbench/v1/session");
  expect(calls.every(call => call.options.credentials === "same-origin" && !(call.options.headers as any).Authorization)).toBe(true);
  expect(ui.state.user).toEqual(user);
  expect(node("#who-name").textContent).toContain("Alice");
  expect(node("#login-veil").hidden).toBe(true);
});

test("workbench unauthenticated first visit defaults to account login", async () => {
  const { ui, node } = harness(async () => Response.json({}, { status: 401 }));
  expect(ui.restoreSession).toBeFunction();
  await ui.restoreSession();
  expect(ui.state.authMode).toBe("login");
  expect(node("#login-veil").hidden).toBe(false);
  expect(node("#login-hint").textContent).not.toMatch(/失效|不正确/);
});

test("workbench registration posts shared auth contract without storing secrets", async () => {
  const requests: Array<{ path: string; options: RequestInit }> = [];
  const { ui, node, stored, form } = harness(async (path, options) => { requests.push({ path, options }); return Response.json(path.includes("/auth/") ? { user } : baseResponse(path)); });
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
  expect(stored.size).toBe(0);
});

test("workbench logout immediately purges secrets and invalidates cookie even for operator", async () => {
  const calls: Array<{ path: string; options: RequestInit }> = [];
  const { ui, node, stored } = harness(async (path, options) => { calls.push({ path, options }); return Response.json({}); });
  expect(ui.logout).toBeFunction();
  Object.assign(ui.state, { user, operator: true, token: "root", agents: [{ agentId: "private" }] });
  stored.set("voxloom.workbench.token", "root"); node("#login-password").value = "private-password";
  const pending = ui.logout();
  expect(ui.state.agents).toEqual([]); expect(ui.state.user).toBeNull();
  expect(node("#login-password").value).toBe("");
  await pending;
  expect(calls[0]?.path).toBe("/api/auth/v1/logout"); expect(calls[0]?.options.body).toBe("{}");
  expect(calls[0]?.options.headers).not.toHaveProperty("Authorization");
  expect(stored.size).toBe(0);
});

for (const status of [200, 401]) test(`workbench late former-account ${status} cannot affect next account`, async () => {
  let finish!: (response: Response) => void;
  const { ui } = harness(() => new Promise(resolve => { finish = resolve; }));
  expect(ui.clearSession).toBeFunction();
  const pending = ui.api("/session"); ui.clearSession(); ui.state.user = { userId: "next" };
  finish(Response.json({ user, agents: [{ agentId: "private" }] }, { status }));
  await expect(pending).rejects.toHaveProperty("name", "AbortError");
  expect(ui.state.user).toEqual({ userId: "next" }); expect(ui.state.agents).toEqual([]);
});

test("workbench binds resource requests to the displayed account, including logout after clearing UI", async () => {
  const requests: Array<{ path: string; options: RequestInit }> = [];
  const { ui } = harness(async (path, options) => { requests.push({ path, options }); return Response.json({}); });
  Object.assign(ui.state, { user, operator: false });
  await ui.api("/conversations/a/messages", { method: "POST", body: { value: "private" } });
  expect(requests[0]?.options.headers).toHaveProperty("x-voxloom-account-id", user.userId);
  await ui.logout();
  expect(requests.at(-1)?.options.headers).toHaveProperty("x-voxloom-account-id", user.userId);
});

test("workbench clears a stale tab on account-cookie mismatch without logging out the other account", async () => {
  const requests: string[] = [];
  const { ui, node } = harness(async (path) => { requests.push(path); return Response.json({ code: "account_changed", message: "Account changed" }, { status: 409 }); });
  Object.assign(ui.state, { user, operator: false, agents: [{ agentId: "private" }], messages: [{ text: "private" }] });
  await expect(ui.api("/conversations/a/events", { stream: true })).rejects.toThrow();
  expect(ui.state.user).toBeNull();
  expect(ui.state.agents).toEqual([]);
  expect(node("#login-veil").hidden).toBe(false);
  expect(requests.some((path) => path.endsWith("/logout"))).toBe(false);
});

for (const action of ["login", "restore", "logout"]) test(`workbench stale ${action} never clears the next login form or busy state`, async () => {
  let finish!: (response: Response) => void;
  const { ui, node, form } = harness(() => new Promise(resolve => { finish = resolve; }));
  node("#login-form").values = form("auth", { username: "alice", password: "private-password" }).values;
  const pending = action === "restore" ? ui.restoreSession() : action === "logout" ? ui.logout() : node("#login-form").listeners.get("submit")({ preventDefault() {} });
  ui.clearSession(); ui.state.user = { userId: "next" }; node("#login-password").value = "new-password"; node("#login-submit").disabled = true;
  finish(Response.json({ user })); await pending;
  expect(ui.state.user).toEqual({ userId: "next" });
  expect(node("#login-password").value).toBe("new-password"); expect(node("#login-submit").disabled).toBe(true);
});

test("workbench delayed JSON parsing cannot return former-account data", async () => {
  let finish!: (value: object) => void;
  const { ui } = harness(async () => ({ status: 200, ok: true, json: () => new Promise(resolve => { finish = resolve; }) }) as Response);
  const pending = ui.api("/session"); await Promise.resolve();
  ui.clearSession(); ui.state.user = { userId: "next" }; finish({ user });
  await expect(pending).rejects.toHaveProperty("name", "AbortError"); expect(ui.state.user).toEqual({ userId: "next" });
});

test("workbench console link derives same host/protocol and carries no bearer", async () => {
  const { ui, node } = harness(); await ui.boot();
  expect(node("#console-link").href).toBe("https://vox.example:47821/");
  expect(node("#console-link").href).not.toContain("token");
  const alternate = harness(async () => Response.json({ user, operator: false, agents: [], consoleOrigin: "https://console.example/" }));
  await alternate.ui.boot(); expect(alternate.node("#console-link").href).toBe("https://console.example/");
});

test("chat own messages use isolated local-operator while peer/team behavior remains", () => {
  const { ui, node } = harness();
  Object.assign(ui.state, { user, agents: [{ agentId: "a", displayName: "A" }, { agentId: "b", displayName: "B" }], selectedAgentId: "a", messages: [{ messageId: "one", direction: "inbound", actorId: "local-operator", text: "Mine" }] });
  ui.renderTranscript(); expect(node("#transcript").innerHTML).toContain('class="msg is-user"');
  expect(node("#transcript").innerHTML).not.toContain("委派"); expect(node("#team-chips").innerHTML).toContain("@B");
  ui.applyWorkbenchEvent({ type: "inbound", inboxId: "peer", senderId: "b", senderDisplayName: "B", text: "Delegate" });
  ui.renderTranscript(); expect(node("#transcript").innerHTML).toContain("B 委派");
});

for (const eventFirst of [true, false]) test(`message ack and SSE deduplicate local actor with eventFirst=${eventFirst}`, async () => {
  let current: any;
  const inbound = { type: "inbound", inboxId: "same-inbox", senderId: "local-operator", senderDisplayName: "我", text: "A message" };
  const { ui, node } = harness(async () => { if (eventFirst) current.applyWorkbenchEvent(inbound); return Response.json({ inboxId: "same-inbox" }); }); current = ui;
  Object.assign(ui.state, { user, agents: [{ agentId: "a", conversationId: "agent:a", displayName: "A" }], selectedAgentId: "a", messages: [] });
  node("#draft").value = "A message";
  await node("#composer").listeners.get("submit")({ preventDefault() {} });
  if (!eventFirst) ui.applyWorkbenchEvent(inbound);
  expect(ui.state.messages).toHaveLength(1); expect(ui.state.messages[0]).toMatchObject({ messageId: "same-inbox", actorId: "local-operator" });
  ui.applyWorkbenchEvent({ ...inbound, inboxId: "other-tab" }); expect(ui.state.messages).toHaveLength(2);
});

for (const newer of ["", "Second message"]) test(`failed chat send preserves draft with newer=${Boolean(newer)}`, async () => {
  let finish!: (response: Response) => void;
  const { ui, node } = harness(() => new Promise(resolve => { finish = resolve; }));
  Object.assign(ui.state, { user, agents: [{ agentId: "a", conversationId: "agent:a", displayName: "A" }], selectedAgentId: "a" });
  node("#draft").value = "First message";
  const pending = node("#composer").listeners.get("submit")({ preventDefault() {} });
  node("#draft").value = newer; finish(Response.json({ message: "Unavailable" }, { status: 400 })); await pending;
  expect(node("#draft").value).toBe(newer || "First message");
  expect(ui.state.messages.some((message: { text: string }) => message.text.includes("First message"))).toBe(true);
});

test("chat 401 clears drafts, message caches and active SSE", async () => {
  const { ui, node } = harness(async () => Response.json({}, { status: 401 }));
  const abort = new AbortController(); Object.assign(ui.state, { user, abort, agents: [{ agentId: "old" }], messages: [{ text: "private" }], selectedAgentId: "old" });
  node("#draft").value = "private draft";
  await expect(ui.api("/session")).rejects.toHaveProperty("status", 401);
  expect(abort.signal.aborted).toBe(true); expect(ui.state.messages).toEqual([]); expect(ui.state.agents).toEqual([]);
  expect(ui.state.selectedAgentId).toBe(""); expect(node("#draft").value).toBe("");
});

// ---- Sidebar team tree (slice D) ----
const teamAgents = [
  { agentId: "lead", displayName: "幕僚长", capabilityPacks: ["assistant"], conversationId: "agent:lead", lastMessage: { text: "团队最后一句", direction: "outbound", occurredAt: 1 } },
  { agentId: "coder", displayName: "研发助手", capabilityPacks: ["assistant"], conversationId: "agent:coder", lastMessage: null },
  { agentId: "solo", displayName: "独行侠", capabilityPacks: ["assistant"], conversationId: "agent:solo", lastMessage: null },
];
const teamFixture = (enabled = true) => ({ teamId: "t1", name: "产品组", enabled, revision: 1, coordinatorAgentId: "lead", conversationId: "agent:lead", lastMessage: { text: "团队最后一句", direction: "outbound", occurredAt: 1 }, members: [
  { agentId: "lead", ownerAccountId: "o", role: "", displayName: "幕僚长", openable: true, isCoordinator: true },
  { agentId: "coder", ownerAccountId: "o", role: "研发", displayName: "研发助手", openable: true, isCoordinator: false },
  { agentId: "far", ownerAccountId: "o", role: "远端", displayName: "远端专家", openable: false, isCoordinator: false },
] });
function sidebarClick(node: (selector: string) => any, kind: "toggle" | "button", dataset: Record<string, string>) {
  const target = { closest: (selector: string) => (selector.includes("data-toggle-team") ? (kind === "toggle" ? { dataset } : null) : (kind === "button" ? { dataset } : null)) };
  node("#thread-list").listeners.get("click")({ target });
}

test("sidebar renders a team node with indented members, then standalone Agents", async () => {
  const { ui, node } = harness();
  Object.assign(ui.state, { user, agents: teamAgents, teams: [teamFixture()] });
  ui.renderThreads();
  const html = node("#thread-list").innerHTML as string;
  expect(html).toContain('data-team="t1"'); expect(html).toContain("<svg"); expect(html).toContain("产品组");
  expect(html).toContain("团队最后一句");
  expect(html).toContain('role="group"'); expect(html).toContain('aria-expanded="true"');
  // coordinator first with the badge, then role members with their role text
  expect(html.indexOf("协调</em>")).toBeGreaterThan(-1);
  expect(html.indexOf("幕僚长")).toBeLessThan(html.indexOf("研发助手"));
  expect(html).toContain("<small>研发</small>");
  // standalone section lists only Agents outside enabled teams
  const standalone = html.slice(html.indexOf("rail-heading"));
  expect(standalone).toContain("Agents"); expect(standalone).toContain("独行侠");
  expect(standalone).not.toContain("研发助手");
});

test("non-openable team member is greyed, explained and not a button", () => {
  const { ui, node } = harness();
  Object.assign(ui.state, { user, agents: teamAgents, teams: [teamFixture()] });
  ui.renderThreads();
  const html = node("#thread-list").innerHTML as string;
  expect(html).toContain('aria-disabled="true"'); expect(html).toContain("无法在此打开");
  expect(html).not.toContain('data-agent="far"');
});

test("disabled team shows a badge and its members stay standalone-free", () => {
  const { ui, node } = harness();
  Object.assign(ui.state, { user, agents: teamAgents, teams: [teamFixture(false)] });
  ui.renderThreads();
  const html = node("#thread-list").innerHTML as string;
  expect(html).toContain("已停用");
  // a disabled team does not claim its members: they also appear under Agents
  expect(html.slice(html.indexOf("rail-heading"))).toContain("研发助手");
});

test("clicking a team opens the coordinator conversation with team header and team-only chips", async () => {
  const calls: Array<{ path: string; body: any }> = [];
  const { ui, node } = harness(async (path, options) => {
    if (path === "/api/workbench/v1/threads") { calls.push({ path, body: JSON.parse(String(options.body)) }); return Response.json({ conversationId: "agent:lead", installationId: "i", messages: [] }); }
    return Response.json(baseResponse(path));
  });
  Object.assign(ui.state, { user, agents: teamAgents, teams: [teamFixture()] });
  ui.renderThreads();
  sidebarClick(node, "button", { agent: "lead", team: "t1" });
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(calls).toEqual([{ path: "/api/workbench/v1/threads", body: { agentId: "lead" } }]);
  expect(ui.state.selectedAgentId).toBe("lead"); expect(ui.state.selectedTeamId).toBe("t1");
  expect(node("#stage-title").textContent).toBe("团队 · 产品组");
  const chips = node("#team-chips").innerHTML as string;
  expect(chips).toContain("@研发助手"); expect(chips).not.toContain("@独行侠"); expect(chips).not.toContain("@远端专家");
  // a member opens its own 1:1 conversation with the usual header and all-Agent chips
  sidebarClick(node, "button", { agent: "coder" });
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(ui.state.selectedTeamId).toBe(""); expect(node("#stage-title").textContent).toBe("研发助手");
  expect(node("#team-chips").innerHTML).toContain("@独行侠");
});

test("team collapse is remembered per viewer and survives a storage failure", () => {
  const { ui, node, stored, window } = harness();
  Object.assign(ui.state, { user, agents: teamAgents, teams: [teamFixture()] });
  ui.renderThreads();
  sidebarClick(node, "toggle", { toggleTeam: "t1" });
  expect(JSON.parse(stored.get("voxloom.workbench.collapsed-teams")!)).toEqual(["t1"]);
  expect(node("#thread-list").innerHTML).toContain('aria-expanded="false"');
  expect(node("#thread-list").innerHTML).toContain(" hidden");
  ui.renderThreads(); expect(node("#thread-list").innerHTML).toContain('aria-expanded="false"');
  sidebarClick(node, "toggle", { toggleTeam: "t1" });
  expect(node("#thread-list").innerHTML).toContain('aria-expanded="true"');
  window.localStorage.getItem = () => { throw new Error("blocked"); };
  expect(() => ui.renderThreads()).not.toThrow();
});

test("search filters teams and standalone Agents together", () => {
  const { ui, node } = harness();
  Object.assign(ui.state, { user, agents: teamAgents, teams: [teamFixture()], filter: "研发" });
  ui.renderThreads();
  let html = node("#thread-list").innerHTML as string;
  expect(html).toContain("研发助手"); expect(html).not.toContain("独行侠"); expect(html).not.toContain("远端专家");
  ui.state.filter = "独行"; ui.renderThreads(); html = node("#thread-list").innerHTML;
  expect(html).toContain("独行侠"); expect(html).not.toContain("产品组");
});

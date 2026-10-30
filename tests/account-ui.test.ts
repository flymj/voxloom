import { expect, test } from "bun:test";
import { WORKBENCH_HTML, WORKBENCH_JS, WORKBENCH_CSS, WORKBENCH_MARKDOWN_JS, WORKBENCH_IME_JS } from "../src/channels/workbench/assets.ts";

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
  if (path.endsWith("/loops")) return { loops: [], enabled: false };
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
  let document: any;
  let created = 0;
  // Tree-aware element for the transcript container and every created row: children, ordering and an innerHTML that serialises them.
  function treeElement(base: any, tag: string) {
    let html = "";
    Object.defineProperties(base, Object.getOwnPropertyDescriptors({
      tagName: tag, className: "", parentNode: null as any, children: [] as any[], htmlWrites: 0,
      get innerHTML() {
        if (this.tagName === "#container" && this.children.length === 0) return html;
        return html + this.children.map((child: any) => `<${child.tagName} class="${child.className}">${child.innerHTML}</${child.tagName}>`).join("");
      },
      set innerHTML(value: string) { html = value; this.htmlWrites += 1; for (const child of this.children) child.parentNode = null; this.children = []; },
      get firstChild() { return this.children[0] ?? null; },
      get nextSibling() { const list = this.parentNode?.children ?? []; return list[list.indexOf(this) + 1] ?? null; },
      appendChild(child: any) { return this.insertBefore(child, null); },
      insertBefore(child: any, ref: any) {
        child.remove();
        child.parentNode = this;
        const at = ref ? this.children.indexOf(ref) : -1;
        if (at < 0) this.children.push(child); else this.children.splice(at, 0, child);
        return child;
      },
      remove() { if (this.parentNode) this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1); this.parentNode = null; },
    }));
    return base;
  }
  function node(selector: string): any {
    if (!nodes.has(selector)) nodes.set(selector, {
      value: "", innerHTML: "", textContent: "", hidden: false, disabled: false,
      ownerDocument: document, dataset: {}, style: {}, open: false, classList: { toggle() {}, add() {}, remove() {} },
      listeners: new Map(),
      addEventListener(name: string, callback: Function) { this.listeners.set(name, callback); },
      focus() {}, select() {}, setAttribute(name: string, value: string) { this[name] = value; }, removeAttribute() {},
      querySelector: node, querySelectorAll: () => [], append() {}, appendChild() {}, remove() {}, replaceChildren() { this.innerHTML = ""; },
      reportValidity: () => true,
      reset() {}, close() { this.open = false; this.listeners.get("close")?.({ target: this }); }, showModal() { this.open = true; },
    });
    const created = nodes.get(selector);
    if (!created.tagName && (selector === "#transcript-inner" || selector.startsWith("created:"))) {
      const tag = selector === "#transcript-inner" ? "#container" : selector.split(":")[1]!;
      treeElement(created, tag);
    }
    return created;
  }
  const stored = new Map<string, string>();
  const window = { listeners: new Map<string, Function>(), addEventListener(name: string, callback: Function) { this.listeners.set(name, callback); }, location: { hash: "", pathname: "/", search: "", href: "https://vox.example:47823/", protocol: "https:", hostname: "vox.example", port: "47823" }, localStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  }, confirm: () => true, scrollTo() {} };
  document = { querySelector: node, querySelectorAll: () => [], createElement: (tag: string) => node(`created:${tag}:${++created}`), body: null as any, listeners: new Map(), all: [] as Array<[string, Function]>, addEventListener(name: string, callback: Function) { this.listeners.set(name, callback); this.all.push([name, callback]); } };
  document.body = node("body");
  const navigatorStub: any = {};
  const testGlobal = Object.assign(Object.create(globalThis), { setTimeout: () => 0, clearTimeout: () => {} });
  // The page loads the bundle before workbench.js; do the same so the real renderer runs.
  new Function("globalThis", WORKBENCH_MARKDOWN_JS)(testGlobal);
  const source = WORKBENCH_JS.replace(/(?:restoreSession|boot)\(\);\s*$/, "");
  const ui = new Function("document", "window", "location", "fetch", "history", "FormData", "setTimeout", "globalThis", "navigator", source + `
    return { state, api, boot, openAgent, renderTranscript, renderThreads, applyWorkbenchEvent, formatRailTime,
      restoreSession: typeof restoreSession === "function" ? restoreSession : null,
      logout: typeof logout === "function" ? logout : null,
      setAuthMode: typeof setAuthMode === "function" ? setAuthMode : null,
      clearSession: typeof clearSession === "function" ? clearSession : null,
      authenticationBody: typeof authenticationBody === "function" ? authenticationBody : null };
  `)(document, window, window.location, fetcher, { replaceState() {} }, function(form: { values: FormData }) { return form.values; }, () => 0, testGlobal, navigatorStub);
  function form(kind: string, values: Record<string, string> = {}) {
    const result = node("form:" + kind); result.dataset = { kind, generation: String(ui.state.generation) }; result.values = new FormData();
    for (const [key, value] of Object.entries(values)) result.values.set(key, value);
    return result;
  }
  return { ui, node, stored, window, document, form, navigatorStub };
}

test("chat entry keeps labelled local CSP-safe forms", () => {
  // The console shell half of this gate moved: the generated v2 shell is a
  // static document validated at build time (tests/console-client/build.test.ts)
  // and served-asset assertions live in tests/console-server.test.ts.
  expect(() => new Function(WORKBENCH_JS)).not.toThrow();
  const html = WORKBENCH_HTML;
  for (const name of ["username", "password", "displayName", "token"]) expect(html).toContain(`name="${name}"`);
  expect(html).not.toContain('name="invitationCode"');
  expect(html).not.toContain("邀请码");
  expect(html).toContain('minlength="10"');
  expect(html).not.toMatch(/\son\w+=|\sstyle=|<style[\s>]|<script(?![^>]*\bsrc=)/i);
  expect(html).not.toMatch(/(?:src|href)="https?:\/\//i);
  expect(WORKBENCH_CSS).toContain(":focus-visible");
  expect(WORKBENCH_JS).not.toContain('style="');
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

test("workbench registration needs no invitation and posts shared auth contract without storing secrets", async () => {
  const requests: Array<{ path: string; options: RequestInit }> = [];
  const { ui, node, stored, form } = harness(async (path, options) => { requests.push({ path, options }); return Response.json(path.includes("/auth/") ? { user } : baseResponse(path)); });
  expect(ui.setAuthMode).toBeFunction(); ui.setAuthMode("register");
  expect(node("#registration-fields").disabled).toBe(false);
  expect(node("#operator-fields").disabled).toBe(true);
  expect(node("#login-password").minLength).toBe(10);
  expect(node("#register-toggle").textContent).not.toContain("邀请码");
  node("#login-form").values = form("auth", { username: " alice ", password: "private-password", displayName: " Alice " }).values;
  await node("#login-form").listeners.get("submit")({ preventDefault() {} });
  expect(requests[0]?.path).toBe("/api/auth/v1/register");
  expect(JSON.parse(String(requests[0]?.options.body))).toEqual({ username: "alice", password: "private-password", displayName: "Alice" });
  expect(requests[0]?.options.credentials).toBe("same-origin");
  expect(requests.every(request => !(request.options.headers as any).Authorization)).toBe(true);
  expect(ui.state.user).toEqual(user);
  expect(node("#login-password").value).toBe("");
  expect(stored.size).toBe(0);
});

test("workbench registration omits blank display name and keeps the ten-character password minimum", async () => {
  const requests: Array<{ path: string; options: RequestInit }> = [];
  const { ui, node, form } = harness(async (path, options) => { requests.push({ path, options }); return Response.json(path.includes("/auth/") ? { user } : baseResponse(path)); });
  ui.setAuthMode("register");
  node("#login-form").values = form("auth", { username: "alice", password: "123456789", displayName: " " }).values;
  await node("#login-form").listeners.get("submit")({ preventDefault() {} });
  expect(requests).toEqual([]); expect(node("#login-hint").textContent).toContain("10");
  node("#login-form").values = form("auth", { username: "alice", password: "1234567890", displayName: " " }).values;
  await node("#login-form").listeners.get("submit")({ preventDefault() {} });
  expect(JSON.parse(String(requests[0]?.options.body))).toEqual({ username: "alice", password: "1234567890" });
  expect(ui.state.user).toEqual(user);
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

test("user messages render Markdown inside .msg.is-user .md", () => {
  const { ui, node } = harness();
  Object.assign(ui.state, { user, agents: [{ agentId: "a", displayName: "A" }], selectedAgentId: "a", messages: [{ messageId: "one", direction: "inbound", actorId: "local-operator", text: "**bold** <b>x</b>" }] });
  ui.renderTranscript();
  const html = node("#transcript-inner").innerHTML as string;
  expect(html).toMatch(/<article class="msg is-user"><div class="md"><p><strong>bold<\/strong> &lt;b&gt;x&lt;\/b&gt;<\/p>/);
});

test("transcript renders streaming rows without highlighting open fences", () => {
  const { ui, node } = harness();
  Object.assign(ui.state, { user, agents: [{ agentId: "a", displayName: "A" }], selectedAgentId: "a", messages: [], stream: { content: "```ts\nconst a = 1;" } });
  ui.renderTranscript();
  const html = node("#transcript-inner").innerHTML as string;
  expect(html).toContain('<figure class="code">');
  expect(html).not.toContain("hljs-keyword");
});

test("copy button delegation uses the clipboard API and falls back to execCommand", async () => {
  const { node, navigatorStub, document } = harness();
  const code = { textContent: "const a = 1;\n" };
  const button: any = { textContent: "复制", closest: (sel: string) => sel === "figure" ? { querySelector: () => code } : sel.startsWith("button.copy") ? button : null };
  const handler = node("#transcript").listeners.get("click") as (event: unknown) => void;
  const written: string[] = [];
  navigatorStub.clipboard = { writeText: (text: string) => { written.push(text); return Promise.resolve(); } };
  handler({ target: button });
  await Promise.resolve(); await Promise.resolve();
  expect(written).toEqual(["const a = 1;\n"]);
  expect(button.textContent).toBe("已复制");

  // Clipboard rejects: temporary textarea + execCommand.
  button.textContent = "复制";
  navigatorStub.clipboard = { writeText: () => Promise.reject(new Error("denied")) };
  let executed = "";
  (document as any).execCommand = (name: string) => { executed = name; return true; };
  handler({ target: button });
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  expect(executed).toBe("copy");
  expect(button.textContent).toBe("已复制");

  // No clipboard API at all.
  button.textContent = "复制"; executed = ""; delete navigatorStub.clipboard;
  handler({ target: button });
  expect(executed).toBe("copy");
  expect(button.textContent).toBe("已复制");
});

test("chat own messages use isolated local-operator while peer/team behavior remains", () => {
  const { ui, node } = harness();
  Object.assign(ui.state, { user, agents: [{ agentId: "a", displayName: "A" }, { agentId: "b", displayName: "B" }], selectedAgentId: "a", messages: [{ messageId: "one", direction: "inbound", actorId: "local-operator", text: "Mine" }] });
  ui.renderTranscript(); expect(node("#transcript-inner").innerHTML).toContain('class="msg is-user"');
  expect(node("#transcript-inner").innerHTML).not.toContain("委派"); expect(node("#team-chips").innerHTML).toContain("@B");
  ui.applyWorkbenchEvent({ type: "inbound", inboxId: "peer", senderId: "b", senderDisplayName: "B", text: "Delegate" });
  ui.renderTranscript(); expect(node("#transcript-inner").innerHTML).toContain("B 委派");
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
  expect(ui.state.messages.some((message: { messageType: string; retryText: string }) => message.messageType === "notice" && message.retryText === "First message")).toBe(true);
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
  { agentId: "lead", displayName: "幕僚长", conversationId: "agent:lead", lastMessage: { text: "团队最后一句", direction: "outbound", occurredAt: 1 } },
  { agentId: "coder", displayName: "研发助手", conversationId: "agent:coder", lastMessage: null },
  { agentId: "solo", displayName: "独行侠", conversationId: "agent:solo", lastMessage: null },
];
const teamFixture = (enabled = true) => ({ teamId: "t1", name: "产品组", enabled, revision: 1, coordinatorAgentId: "lead", conversationId: "agent:lead", lastMessage: { text: "团队最后一句", direction: "outbound", occurredAt: 1 }, members: [
  { agentId: "lead", ownerAccountId: "o", role: "", displayName: "幕僚长", openable: true, isCoordinator: true },
  { agentId: "coder", ownerAccountId: "o", role: "研发", displayName: "研发助手", openable: true, isCoordinator: false },
  { agentId: "far", ownerAccountId: "o", role: "远端", displayName: "远端专家", openable: false, isCoordinator: false },
] });
function sidebarClick(node: (selector: string) => any, kind: "toggle" | "section" | "create" | "button", dataset: Record<string, string> = {}) {
  const target = { closest: (selector: string) => {
    if (selector.includes("data-toggle-team")) return kind === "toggle" ? { dataset } : null;
    if (selector.includes("data-toggle-section")) return kind === "section" ? { dataset } : null;
    if (selector.includes("room-create")) return kind === "create" ? { dataset } : null;
    return kind === "button" ? { dataset } : null;
  } };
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
  const standalone = html.slice(html.indexOf('data-rail-group="direct"'));
  expect(standalone).toContain("私聊"); expect(standalone).toContain("独行侠");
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
  expect(html.slice(html.indexOf('data-rail-group="direct"'))).toContain("研发助手");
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
  expect(JSON.parse(stored.get("voxloom.workbench.rail.collapsed")!)).toEqual({ sections: [], teams: ["t1"] });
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

// ---- Private-task running state and approval cards (workbench slice W3) ----
const wbAgent = { agentId: "a", conversationId: "agent:a", displayName: "A", installationId: "inst-a", taskMode: "private_task", installationRevision: 4 };
const wbState = (since: number, over: Record<string, unknown> = {}) => ({ requestId: "r1", state: "running", since, step: "个人操作开始 dws.doc.search", ...over });
const card = (over: Record<string, unknown> = {}) => ({ kind: "approval", requestId: "r1", approvalId: "ap1", approvalKind: "agent_config", revision: 2, expiresAt: Date.now() + 125_000, state: "pending",
  items: [{ label: "模型", action: "change", tier: "confirm", before: "fixture.model", after: "fixture.other" }, { label: "显示名称", action: "change", tier: "direct", before: "A", after: "B" }], ...over });

test("a running private task shows 任务执行中 with the elapsed time, the latest host step and the usual busy chrome", () => {
  const { ui, node } = harness();
  Object.assign(ui.state, { user, agents: [wbAgent], selectedAgentId: "a", messages: [{ messageId: "m", direction: "inbound", actorId: "local-operator", text: "go" }] });
  ui.applyWorkbenchEvent({ type: "status", phase: "task", requestId: "r1", state: "running", since: Date.now() - 125_000, step: "个人操作开始 dws.doc.search" });
  ui.renderTranscript();
  const html = node("#transcript-inner").innerHTML as string;
  expect(html).toMatch(/任务执行中 · 已用 2 分 \d+ 秒/);
  expect(html).toContain("个人操作开始 dws.doc.search");
  expect(html).toContain('class="thinking"');
  expect(node("#stage-status").textContent).toMatch(/任务执行中 · 已用 2 分/);
  // under a minute: seconds only
  ui.applyWorkbenchEvent({ type: "status", phase: "task", requestId: "r1", state: "running", since: Date.now() - 7_000, step: "" });
  ui.renderTranscript();
  expect(node("#transcript-inner").innerHTML).toMatch(/任务执行中 · 已用 \d+ 秒/);
  expect(node("#transcript-inner").innerHTML).not.toContain("thinking-step");
});

for (const [state, text] of [["queued", "排队中"], ["waiting_for_input", "等待你回答"], ["waiting_for_approval", "等待你批准（见下方卡片）"], ["account_needed", "需要连接账号"]] as const) {
  test(`private task state ${state} reads 「${text}」 without a running timer`, () => {
    const { ui, node } = harness();
    Object.assign(ui.state, { user, agents: [wbAgent], selectedAgentId: "a", messages: [] });
    ui.applyWorkbenchEvent({ type: "status", phase: "task", requestId: "r1", state, since: Date.now() - 60_000, step: "stale step" });
    ui.renderTranscript();
    expect(node("#transcript-inner").innerHTML).toContain(text);
    expect(node("#transcript-inner").innerHTML).not.toContain("已用");
    expect(node("#transcript-inner").innerHTML).not.toContain("stale step");
  });
}

test("the running state outlives intermediate messages and ends only with the matching done event", () => {
  const { ui, node } = harness();
  Object.assign(ui.state, { user, agents: [wbAgent], selectedAgentId: "a", messages: [] });
  ui.applyWorkbenchEvent({ type: "status", phase: "task", requestId: "r1", state: "waiting_for_input", since: 1, step: "" });
  ui.applyWorkbenchEvent({ type: "finalized", presentation: { kind: "text", text: "任务需要你回复：\nWhich project?", format: "text" } });
  ui.renderTranscript();
  expect(node("#transcript-inner").innerHTML).toContain("Which project?");
  expect(node("#transcript-inner").innerHTML).toContain("等待你回答");
  ui.applyWorkbenchEvent({ type: "status", phase: "task", requestId: "other", state: "done", since: 0, step: "" });
  expect(ui.state.task).not.toBeNull();
  ui.applyWorkbenchEvent({ type: "finalized", presentation: { kind: "text", text: "Done", format: "text" } });
  ui.applyWorkbenchEvent({ type: "status", phase: "task", requestId: "r1", state: "done", since: 0, step: "" });
  ui.renderTranscript();
  expect(ui.state.task).toBeNull();
  expect(node("#transcript-inner").innerHTML).not.toContain("thinking");
  expect(node("#stage-status").textContent).toBe("");
});

test("a reload restores the running state and an ordinary pending reply from the snapshot; a finished conversation shows neither", () => {
  const { ui, node } = harness();
  Object.assign(ui.state, { user, agents: [wbAgent], selectedAgentId: "a" });
  const history = [{ messageId: "m", direction: "inbound", actorId: "local-operator", text: "go" }];
  ui.applyWorkbenchEvent({ type: "snapshot", messages: history, task: wbState(Date.now() - 65_000), busy: null });
  ui.renderTranscript();
  expect(node("#transcript-inner").innerHTML).toMatch(/任务执行中 · 已用 1 分 \d+ 秒/);
  // an ordinary conversation whose last message is still unanswered keeps its busy indicator across the reload
  ui.applyWorkbenchEvent({ type: "snapshot", messages: history, task: null, busy: { label: "正在思考", since: 1 } });
  ui.renderTranscript();
  expect(node("#transcript-inner").innerHTML).toContain("正在思考");
  expect(node("#stage-status").textContent).toBe("正在思考");
  // ... until the host says nothing is pending
  ui.applyWorkbenchEvent({ type: "snapshot", messages: [...history, { direction: "assistant", actorId: "a", text: "answer", messageType: "text" }], task: null, busy: null });
  ui.renderTranscript();
  expect(node("#transcript-inner").innerHTML).not.toContain("thinking");
  expect(node("#stage-status").textContent).toBe("");
});

test("an ordinary conversation keeps its busy indicator through partial stream output until it is finalized", () => {
  const { ui, node } = harness();
  Object.assign(ui.state, { user, agents: [wbAgent], selectedAgentId: "a", messages: [] });
  ui.applyWorkbenchEvent({ type: "status", phase: "thinking", label: "正在思考" });
  ui.applyWorkbenchEvent({ type: "start", streamId: "s", content: "正在整理答案…" });
  ui.renderTranscript();
  expect(node("#transcript-inner").innerHTML).toContain("thinking");
  ui.applyWorkbenchEvent({ type: "delta", streamId: "s", content: "partial answer", final: false });
  ui.renderTranscript();
  expect(node("#transcript-inner").innerHTML).toContain("partial answer");
  expect(ui.state.stream).not.toBeNull();
  ui.applyWorkbenchEvent({ type: "delta", streamId: "s", content: "partial answer, complete", final: true });
  ui.renderTranscript();
  expect(ui.state.stream).toBeNull();
  expect(node("#stage-status").textContent).toBe("");
});

test("an approval card renders host items as text with the change, the confirmation tier, the countdown and two buttons", () => {
  const { ui, node } = harness();
  Object.assign(ui.state, { user, agents: [wbAgent], selectedAgentId: "a", messages: [] });
  ui.applyWorkbenchEvent({ type: "approval", card: card() });
  ui.renderTranscript();
  const html = node("#transcript-inner").innerHTML as string;
  expect(html).toContain("需要你确认一项操作");
  expect(html).toContain("模型"); expect(html).toContain("fixture.model → fixture.other");
  expect(html).toContain("需要你确认"); expect(html).toContain("无需确认");
  expect(html).toMatch(/剩余 2:0\d/);
  expect((html.match(/data-approval-act=/g) ?? []).length).toBe(2);
  expect(html).toContain('data-approval-act="approve"'); expect(html).toContain('data-approval-act="reject"');
  expect(html).not.toMatch(/data-approval-act="[^"]*"[^>]*\sdisabled/);
  // a DWS approval shows its summary instead of items
  ui.applyWorkbenchEvent({ type: "approval", card: card({ approvalId: "ap2", approvalKind: "dws", items: undefined, summary: { target: "待办", effect: "创建一条待办" } }) });
  ui.renderTranscript();
  expect(node("#transcript-inner").innerHTML).toContain("创建一条待办");
});

test("card text is escaped and no button is ever built from message text", () => {
  const { ui, node } = harness();
  const evil = '<img src=x onerror=alert(1)>"\'';
  Object.assign(ui.state, { user, agents: [wbAgent], selectedAgentId: "a", messages: [
    { messageId: "t", direction: "assistant", actorId: "a", messageType: "text", text: '<button data-approval-act="approve" data-approval-id="ap9">批准</button>' },
  ] });
  ui.applyWorkbenchEvent({ type: "approval", card: card({ approvalId: 'ap"1', items: [{ label: evil, action: "set", tier: "confirm", before: evil, after: evil }] }) });
  ui.renderTranscript();
  const html = node("#transcript-inner").innerHTML as string;
  expect(html).not.toContain("<img"); expect(html).not.toContain('onerror=alert(1)>');
  expect(html).toContain("&lt;img src=x");
  expect(html).not.toContain('data-approval-id="ap9"');
  expect(html).not.toContain('data-approval-id="ap"1"');
  expect((html.match(/<button/g) ?? []).length).toBe(2);
});

test("approve posts the card's request and revision, disables both buttons while submitting, and the outcome event replaces the buttons", async () => {
  const calls: Array<{ path: string; body: any }> = [];
  let finish!: (response: Response) => void;
  const { ui, node } = harness((path, options) => { calls.push({ path, body: JSON.parse(String(options.body)) }); return new Promise<Response>(resolve => { finish = resolve; }); });
  Object.assign(ui.state, { user, agents: [wbAgent], selectedAgentId: "a", messages: [] });
  ui.applyWorkbenchEvent({ type: "approval", card: card() });
  ui.renderTranscript();
  const click = (act: string) => node("#transcript").listeners.get("click")({ target: { closest: () => ({ dataset: { approvalAct: act, approvalId: "ap1" } }) } });
  click("approve");
  expect(ui.state.submitting).toEqual({ ap1: true });
  expect(node("#transcript-inner").innerHTML).toMatch(/data-approval-act="approve"[^>]*disabled/);
  expect(node("#transcript-inner").innerHTML).toMatch(/data-approval-act="reject"[^>]*disabled/);
  expect(node("#transcript-inner").innerHTML).toContain("正在提交");
  click("reject"); // a second click while submitting is ignored
  expect(calls).toEqual([{ path: "/api/workbench/v1/conversations/agent%3Aa/private-tasks/r1/approvals/ap1", body: { decision: "approve", expectedRevision: 2 } }]);
  finish(Response.json({ accepted: true }, { status: 202 }));
  await new Promise(resolve => setTimeout(resolve, 5));
  // accepted: the card stays "submitting" until the host's outcome arrives
  expect(ui.state.submitting).toEqual({ ap1: true });
  ui.applyWorkbenchEvent({ type: "approval", card: card({ state: "approved" }) });
  ui.renderTranscript();
  expect(node("#transcript-inner").innerHTML).toContain("已批准");
  expect(node("#transcript-inner").innerHTML).not.toContain("data-approval-act");
  expect(ui.state.submitting).toEqual({});
  for (const [state, text] of [["rejected", "已拒绝"], ["expired", "已过期或已变化"]] as const) {
    ui.applyWorkbenchEvent({ type: "approval", card: card({ state }) }); ui.renderTranscript();
    expect(node("#transcript-inner").innerHTML).toContain(text);
  }
});

test("a refused or failed decision re-enables a still-valid card; a 409 or 404 marks it 已过期或已变化", async () => {
  for (const [status, expired] of [[503, false], [409, true], [404, true]] as const) {
    const { ui, node } = harness(async () => Response.json({ message: "no" }, { status }));
    Object.assign(ui.state, { user, agents: [wbAgent], selectedAgentId: "a", messages: [] });
    ui.applyWorkbenchEvent({ type: "approval", card: card() });
    ui.renderTranscript();
    await node("#transcript").listeners.get("click")({ target: { closest: () => ({ dataset: { approvalAct: "reject", approvalId: "ap1" } }) } });
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(ui.state.submitting).toEqual({});
    if (expired) expect(node("#transcript-inner").innerHTML).toContain("已过期或已变化"); else expect(node("#transcript-inner").innerHTML).toContain('data-approval-act="approve"');
  }
});

test("an expired card keeps no live buttons and a reload restores cards from the history", () => {
  const { ui, node } = harness();
  Object.assign(ui.state, { user, agents: [wbAgent], selectedAgentId: "a" });
  ui.applyWorkbenchEvent({ type: "snapshot", messages: [{ messageId: "private:approval:ap1", direction: "assistant", actorId: "a", messageType: "approval_card", text: "t", card: card({ expiresAt: Date.now() - 1000 }) }], task: null, busy: null });
  ui.renderTranscript();
  expect(node("#transcript-inner").innerHTML).toContain("已过期");
  expect(node("#transcript-inner").innerHTML).toMatch(/data-approval-act="approve"[^>]*disabled/);
  ui.applyWorkbenchEvent({ type: "snapshot", messages: [{ messageId: "private:approval:ap1", direction: "assistant", actorId: "a", messageType: "approval_card", text: "t", card: card({ state: "rejected" }) }], task: null, busy: null });
  ui.renderTranscript();
  expect(node("#transcript-inner").innerHTML).toContain("已拒绝");
});

test("the 私有任务 switch shows for a signed-in owner only, explains itself, and posts the installation revision", async () => {
  const calls: Array<{ path: string; body: any }> = [];
  const { ui, node } = harness(async (path, options) => { calls.push({ path, body: JSON.parse(String(options.body)) }); return Response.json({ taskMode: "conversation", installationRevision: 5 }); });
  Object.assign(ui.state, { user, agents: [{ ...wbAgent }], selectedAgentId: "a", messages: [] });
  ui.renderTranscript();
  const toggle = node("#task-mode-toggle");
  expect(toggle.hidden).toBe(false);
  expect(toggle.textContent).toBe("私有任务：开");
  expect(toggle["aria-pressed"]).toBe("true");
  expect(toggle.title).toContain("私有任务"); expect(toggle.title).toContain("你本人");
  toggle.listeners.get("click")();
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(calls).toEqual([{ path: "/api/workbench/v1/conversations/agent%3Aa/task-mode", body: { taskMode: "conversation", expectedRevision: 4 } }]);
  expect(ui.state.agents[0]).toMatchObject({ taskMode: "conversation", installationRevision: 5 });
  expect(node("#task-mode-toggle").textContent).toBe("私有任务：关");
  // the operator token has no account to run a task as
  ui.state.operator = true; ui.renderTranscript();
  expect(node("#task-mode-toggle").hidden).toBe(true);
});

test("rail footer renders the workspace line per source", () => {
  const { ui, node } = harness();
  const agent = (workspace: unknown) => ({ agentId: "a", conversationId: "agent:a", displayName: "A", workspace });
  const render = (workspace: unknown) => { Object.assign(ui.state, { user, agents: [agent(workspace)], selectedAgentId: "a", messages: [] }); ui.renderTranscript(); return node("#workspace-row"); };
  let row = render({ source: "agent", writeAllowed: true, sandbox: "active", reason: "沙箱已启用：工作目录可写", directories: [
    { label: "默认工作目录", path: "/x", access: "read_write", isDefault: true }, { label: "repo-a", path: "/y", access: "read_only", isDefault: false }] });
  expect(row.innerHTML).toBe("工作目录 · 默认工作目录（读写，默认） · repo-a（只读）"); expect(row.hidden).toBe(false);
  row = render({ source: "agent", writeAllowed: false, sandbox: "off", reason: "未启用沙箱 <b>", directories: [{ label: "默认工作目录", path: "/x", access: "read_only", isDefault: true }] });
  expect(row.innerHTML).toBe("工作目录 · 默认工作目录（只读，默认） · 未启用沙箱 &lt;b&gt;");
  row = render({ source: "none", writeAllowed: false, sandbox: "", reason: "", directories: [] });
  expect(row.innerHTML).toBe("工作目录 · 无");
  row = render({ source: "bindings", writeAllowed: true, sandbox: "", reason: "", directories: [{ label: "repo-b", path: "/z", access: "read_write", isDefault: true }] });
  expect(row.innerHTML).toBe("工作目录 · repo-b（读写，默认）");
  row = render(undefined); expect(row.hidden).toBe(true);
});

// ---- Rail information architecture (S2) ----
const NOW = new Date(2026, 9, 30, 15, 0).getTime();
const at = (days: number, h = 10, m = 5) => new Date(2026, 9, 30 - days, h, m).getTime();
const railRoom = (id: string, name: string, occurredAt: number | null, extra: Record<string, unknown> = {}) => ({
  agentId: id, displayName: name, isRoom: true, members: [{ kind: "human" }, { kind: "agent" }], ownerDisplayName: "产研组",
  lastMessage: occurredAt === null ? null : { text: "摘要" + name, direction: "assistant", occurredAt }, ...extra });
const railAgent = (id: string, name: string, occurredAt: number | null, extra: Record<string, unknown> = {}) => ({
  agentId: id, displayName: name, lastMessage: occurredAt === null ? null : { text: "说了" + name, direction: "assistant", occurredAt }, ...extra });
function groupHtml(html: string, section: string) {
  const start = html.indexOf(`data-rail-group="${section}"`);
  if (start < 0) return "";
  const next = html.indexOf("data-rail-group=", start + 10);
  return html.slice(start, next < 0 ? undefined : next);
}

test("rail renders 群聊, 团队, 私聊 in order with counts, rooms by recency then title", () => {
  const { ui, node } = harness();
  Object.assign(ui.state, { user, teams: [teamFixture()], agents: [
    ...teamAgents,
    railRoom("r-none-b", "乙群", null), railRoom("r-old", "旧群", 100), railRoom("r-none-a", "甲群", null), railRoom("r-new", "新群", 900),
  ] });
  ui.renderThreads();
  const html = node("#thread-list").innerHTML as string;
  const order = ["rooms", "teams", "direct"].map(s => html.indexOf(`data-rail-group="${s}"`));
  expect(order[0]!).toBeGreaterThanOrEqual(0); expect(order[0]!).toBeLessThan(order[1]!); expect(order[1]!).toBeLessThan(order[2]!);
  expect(groupHtml(html, "rooms")).toContain("群聊</span><span class=\"count\">(4)");
  const rooms = groupHtml(html, "rooms");
  const pos = ["新群", "旧群", "甲群", "乙群"].map(n => rooms.indexOf(`<strong>${n}</strong>`));
  expect(pos.every(p => p >= 0)).toBe(true); expect([...pos].sort((a, b) => a - b)).toEqual(pos);
  expect(rooms).toContain("room-avatar"); expect(rooms).toContain("2 位成员 · 产研组"); expect(rooms).toContain("摘要新群");
  // team members never repeat in 私聊
  const direct = groupHtml(html, "direct");
  expect(direct).toContain("独行侠"); expect(direct).not.toContain("研发助手"); expect(direct).not.toContain("幕僚长");
  expect(direct).toContain("(1)");
});

test("rail direct group puts own Agents before shared, each by recency; shared rows carry the pill", () => {
  const { ui, node } = harness();
  Object.assign(ui.state, { user, teams: [], agents: [
    railAgent("s1", "共享新", 900, { shared: true, ownerDisplayName: "王五" }),
    railAgent("o1", "自有旧", 100), railAgent("o2", "自有新", 500), railAgent("o3", "无消息", null),
  ] });
  ui.renderThreads();
  const html = node("#thread-list").innerHTML as string;
  expect(html).not.toContain('data-rail-group="rooms"'); expect(html).not.toContain('data-rail-group="teams"');
  const names = ["自有新", "自有旧", "无消息", "共享新"].map(n => html.indexOf(`<strong>${n}`));
  expect([...names].sort((a, b) => a - b)).toEqual(names);
  expect(html).toContain("组内共享 · 王五"); expect(html).toContain('<em class="badge is-shared">共享</em>');
  expect(html).toContain("还没有消息");
  expect(html).toContain('<i class="dot" hidden></i>');
});

test("rail room subtitle marks the viewer's own last message", () => {
  const { ui, node } = harness();
  Object.assign(ui.state, { user, teams: [], agents: [railRoom("r", "讨论", 5, { lastMessage: { text: "我的话", direction: "inbound", occurredAt: 5 } })] });
  ui.renderThreads();
  expect(node("#thread-list").innerHTML).toContain("我：我的话");
});

test("rail group visibility: operator without rooms has no 群聊; sharing members get an empty header with the new-room button", () => {
  const { ui, node } = harness();
  Object.assign(ui.state, { user, teams: [], agents: [railAgent("a", "助手", 1)], operator: true, sharingAvailable: true });
  ui.renderThreads();
  let html = node("#thread-list").innerHTML as string;
  expect(html).not.toContain('data-rail-group="rooms"'); expect(html).not.toContain("room-create");
  Object.assign(ui.state, { operator: false, sharingAvailable: false });
  ui.renderThreads(); html = node("#thread-list").innerHTML;
  expect(html).not.toContain('data-rail-group="rooms"');
  Object.assign(ui.state, { sharingAvailable: true });
  ui.renderThreads(); html = node("#thread-list").innerHTML;
  const rooms = groupHtml(html, "rooms");
  expect(rooms).toContain("群聊"); expect(rooms).toContain("(0)"); expect(rooms).toContain('id="room-create"');
  // with rooms but no sharing, the group shows without the button
  Object.assign(ui.state, { sharingAvailable: false, agents: [railRoom("r", "群", 1)] });
  ui.renderThreads(); html = node("#thread-list").innerHTML;
  expect(groupHtml(html, "rooms")).toContain("群"); expect(html).not.toContain("room-create");
  expect(html).toContain("还没有可对话的 Agent");
});

test("the group-header + opens the room editor through the list click handler", async () => {
  const calls: string[] = [];
  const { ui, node } = harness(async path => { calls.push(path); return Response.json(baseResponse(path)); });
  Object.assign(ui.state, { user, teams: [], agents: [], sharingAvailable: true });
  ui.renderThreads();
  sidebarClick(node, "create");
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(calls.some(path => path.includes("/rooms/options"))).toBe(true);
});

test("rail group folds persist as { sections, teams } and a search forces everything open", () => {
  const { ui, node, stored } = harness();
  Object.assign(ui.state, { user, teams: [teamFixture()], agents: [...teamAgents, railRoom("r", "周报讨论", 5)] });
  ui.renderThreads();
  sidebarClick(node, "section", { toggleSection: "rooms" });
  expect(JSON.parse(stored.get("voxloom.workbench.rail.collapsed")!)).toEqual({ sections: ["rooms"], teams: [] });
  let html = node("#thread-list").innerHTML as string;
  expect(groupHtml(html, "rooms")).toContain('aria-expanded="false"'); expect(groupHtml(html, "rooms")).toContain(" hidden");
  sidebarClick(node, "toggle", { toggleTeam: "t1" });
  expect(JSON.parse(stored.get("voxloom.workbench.rail.collapsed")!)).toEqual({ sections: ["rooms"], teams: ["t1"] });
  // search: forced open, only hits, counts follow the hits
  ui.state.filter = "周报"; ui.renderThreads(); html = node("#thread-list").innerHTML;
  expect(groupHtml(html, "rooms")).toContain('aria-expanded="true"'); expect(groupHtml(html, "rooms")).toContain("(1)");
  expect(html).not.toContain('data-rail-group="teams"'); expect(html).not.toContain('data-rail-group="direct"');
  ui.state.filter = "研发"; ui.renderThreads(); html = node("#thread-list").innerHTML;
  expect(groupHtml(html, "teams")).toContain('aria-expanded="true"'); expect(groupHtml(html, "teams")).toContain("研发助手");
  expect(html).not.toContain('data-rail-group="rooms"');
  ui.state.filter = "没有这个"; ui.renderThreads();
  expect(node("#thread-list").innerHTML).toContain("没有匹配的 Agent");
  // unfolding via a second click removes the section again
  ui.state.filter = ""; sidebarClick(node, "section", { toggleSection: "rooms" });
  expect(JSON.parse(stored.get("voxloom.workbench.rail.collapsed")!).sections).toEqual([]);
});

test("the legacy collapsed-teams array migrates into the new shape", () => {
  const { ui, node, stored } = harness();
  stored.set("voxloom.workbench.collapsed-teams", JSON.stringify(["t1"]));
  Object.assign(ui.state, { user, teams: [teamFixture()], agents: teamAgents });
  ui.renderThreads();
  expect(groupHtml(node("#thread-list").innerHTML, "teams")).toContain('aria-expanded="false" aria-controls="team-members-t1"');
  sidebarClick(node, "section", { toggleSection: "direct" });
  expect(JSON.parse(stored.get("voxloom.workbench.rail.collapsed")!)).toEqual({ sections: ["direct"], teams: ["t1"] });
});

test("formatRailTime: today, yesterday, weekday, same year, other year, missing", () => {
  const { ui } = harness();
  const f = ui.formatRailTime;
  expect(f(at(0, 9, 5), NOW)).toBe("09:05");
  expect(f(at(1, 23, 59), NOW)).toBe("昨天");
  expect(f(at(2), NOW)).toBe("周三"); // 2026-10-28
  expect(f(at(6), NOW)).toBe("周六"); // 2026-10-24
  expect(f(at(7), NOW)).toBe("10-23");
  expect(f(new Date(2026, 0, 3, 8).getTime(), NOW)).toBe("01-03");
  expect(f(new Date(2025, 11, 31, 8).getTime(), NOW)).toBe("2025-12-31");
  expect(f(undefined, NOW)).toBe(""); expect(f(null, NOW)).toBe("");
});


// ---- Transcript reconcile, anatomy, scroll anchoring (S5) ----
const rowsOf = (node: (s: string) => any) => node("#transcript-inner").children as any[];
const stamp = (day: number, hour: number, minute: number) => new Date(2026, 9, day, hour, minute, 7).getTime();
function chstamp(messages: any[], extra: Record<string, unknown> = {}) {
  const h = harness();
  Object.assign(h.ui.state, { user, agents: [{ agentId: "a", displayName: "A", conversationId: "agent:a" }], selectedAgentId: "a", messages, ...extra });
  return h;
}

test("reconcile keeps unchanged rows and repaints only the changed one", () => {
  const { ui, node } = chstamp([
    { messageId: "m1", direction: "assistant", actorId: "a", actorDisplayName: "A", text: "one", occurredAt: stamp(29, 10, 0) },
    { messageId: "m2", direction: "assistant", actorId: "a", actorDisplayName: "A", text: "two", occurredAt: stamp(29, 10, 30) },
  ]);
  ui.renderTranscript();
  const [first, second] = rowsOf(node);
  const writes = [first.htmlWrites, second.htmlWrites];
  ui.state.messages[1].text = "two edited";
  ui.renderTranscript();
  const after = rowsOf(node);
  expect(after[0]).toBe(first); expect(after[1]).toBe(second);
  expect(first.htmlWrites).toBe(writes[0]);
  expect(second.htmlWrites).toBe(writes[1] + 1);
  expect(second.innerHTML).toContain("two edited");
  ui.state.messages.shift();
  ui.renderTranscript();
  expect(rowsOf(node)).toHaveLength(1); expect(rowsOf(node)[0]).toBe(second);
});

test("streaming deltas mutate only the stream row's .md", () => {
  const { ui, node } = chstamp([{ messageId: "m1", direction: "inbound", actorId: "local-operator", text: "hi", occurredAt: stamp(29, 10, 0) }]);
  ui.applyWorkbenchEvent({ type: "delta", streamId: "s1", content: "partial" });
  ui.renderTranscript();
  const [user_, stream] = rowsOf(node);
  const userWrites = user_.htmlWrites, streamWrites = stream.htmlWrites, md = stream.children[0];
  const mdWrites = md.htmlWrites;
  ui.applyWorkbenchEvent({ type: "delta", streamId: "s1", content: "partial and more" });
  ui.renderTranscript();
  expect(rowsOf(node)[1]).toBe(stream);
  expect(stream.htmlWrites).toBe(streamWrites); expect(user_.htmlWrites).toBe(userWrites);
  expect(md.htmlWrites).toBe(mdWrites + 1); expect(md.innerHTML).toContain("partial and more");
});

test("date separators sit only between messages of different local days", () => {
  const { ui, node } = chstamp([
    { messageId: "m1", direction: "assistant", actorId: "a", text: "x", occurredAt: stamp(28, 9, 0) },
    { messageId: "m2", direction: "assistant", actorId: "a", text: "y", occurredAt: stamp(28, 15, 0) },
    { messageId: "m3", direction: "assistant", actorId: "a", text: "z", occurredAt: stamp(29, 9, 0) },
  ]);
  ui.renderTranscript();
  expect(rowsOf(node).map(row => row.className)).toEqual(["msg is-bot", "msg is-bot", "date-sep", "msg is-bot"]);
  expect(rowsOf(node)[2].innerHTML).toBe("<span>2026-10-29</span>");
});

test("same-actor messages within five minutes merge their header", () => {
  const msg = (id: string, minute: number) => ({ messageId: id, direction: "assistant", actorId: "a", actorDisplayName: "A", text: id, occurredAt: stamp(29, 10, minute) });
  const near = chstamp([msg("m1", 0), msg("m2", 2)]);
  near.ui.renderTranscript();
  expect(rowsOf(near.node)[0].className).toBe("msg is-bot"); expect(rowsOf(near.node)[1].className).toBe("msg is-bot is-continued");
  expect(rowsOf(near.node)[1].innerHTML).not.toContain("msg-head");
  expect(rowsOf(near.node)[0].innerHTML).toContain("10:00");
  const far = chstamp([msg("m1", 0), msg("m2", 10)]);
  far.ui.renderTranscript();
  expect(rowsOf(far.node).every(row => !row.className.includes("is-continued") && row.innerHTML.includes("msg-head"))).toBe(true);
  // A message inserted before the second one changes whether it keeps its header.
  near.ui.state.messages.splice(1, 0, { ...msg("mx", 1), actorId: "other" });
  near.ui.renderTranscript();
  expect(rowsOf(near.node)[2].className).toBe("msg is-bot");
});

test("a failed send renders a notice whose retry button restores the draft", async () => {
  const { ui, node } = harness(async () => Response.json({ message: "Unavailable" }, { status: 400 }));
  Object.assign(ui.state, { user, agents: [{ agentId: "a", conversationId: "agent:a", displayName: "A" }], selectedAgentId: "a" });
  node("#draft").value = "retry **me**";
  await node("#composer").listeners.get("submit")({ preventDefault() {} });
  node("#draft").value = "";
  const notice = rowsOf(node).find(row => row.className === "notice");
  expect(notice.innerHTML).toContain("data-retry"); expect(notice.innerHTML).not.toContain("<strong>");
  const id = ui.state.messages.find((m: any) => m.messageType === "notice").messageId;
  let focused = false; node("#draft").focus = () => { focused = true; };
  node("#transcript").listeners.get("click")({ target: { closest: (sel: string) => sel.includes("data-retry") ? { dataset: { retry: id } } : null } });
  expect(node("#draft").value).toBe("retry **me**"); expect(focused).toBe(true);
  expect(ui.state.messages.some((m: any) => m.messageType === "notice")).toBe(false);
  expect(rowsOf(node).some(row => row.className === "notice")).toBe(false);
});

test("room Agent speakers get an AI badge and people do not", () => {
  const { ui, node } = harness();
  Object.assign(ui.state, { user, agents: [{ agentId: "room:r", isRoom: true, displayName: "R", conversationId: "room:r", members: [{ id: "u2", kind: "human" }, { id: "o:bot", kind: "agent" }] }], selectedAgentId: "room:r", messages: [
    { messageId: "m1", direction: "assistant", actorId: "u2", actorDisplayName: "李雷", text: "hi", occurredAt: stamp(29, 10, 0) },
    { messageId: "m2", direction: "assistant", actorId: "o:bot", actorDisplayName: "Bot", text: "hello", occurredAt: stamp(29, 10, 20) },
  ] });
  ui.renderTranscript();
  expect(rowsOf(node)[0].innerHTML).not.toContain('class="ai"'); expect(rowsOf(node)[1].innerHTML).toContain('<i class="ai">AI</i>');
});

test("the new-messages button appears away from the bottom and hides after use", () => {
  const { ui, node } = chstamp([{ messageId: "m1", direction: "assistant", actorId: "a", text: "x", occurredAt: stamp(29, 10, 0) }]);
  const scroller = node("#transcript");
  for (const [name, value] of [["scrollHeight", 1000], ["clientHeight", 400], ["scrollTop", 100]] as const) Object.defineProperty(scroller, name, { value, writable: true, configurable: true });
  ui.renderTranscript();
  expect(scroller.scrollTop).toBe(1000); // first frame of a conversation sticks to the bottom
  scroller.scrollTop = 100; scroller.listeners.get("scroll")();
  expect(node("#jump-new").hidden).toBe(true);
  ui.applyWorkbenchEvent({ type: "message", content: "fresh" });
  ui.renderTranscript();
  expect(scroller.scrollTop).toBe(100); expect(node("#jump-new").hidden).toBe(false);
  node("#jump-new").listeners.get("click")();
  expect(scroller.scrollTop).toBe(1000); expect(node("#jump-new").hidden).toBe(true);
  // At the bottom again: new content follows.
  scroller.scrollTop = 600; scroller.listeners.get("scroll")();
  ui.applyWorkbenchEvent({ type: "message", content: "more" }); ui.renderTranscript();
  expect(scroller.scrollTop).toBe(1000); expect(node("#jump-new").hidden).toBe(true);
});

test("switching conversation drops the previous rows", () => {
  const { ui, node } = chstamp([{ messageId: "m1", direction: "assistant", actorId: "a", text: "old chat", occurredAt: stamp(29, 10, 0) }]);
  ui.renderTranscript();
  const old = rowsOf(node)[0];
  ui.state.agents.push({ agentId: "b", displayName: "B", conversationId: "agent:b" });
  Object.assign(ui.state, { selectedAgentId: "b", selection: ui.state.selection + 1, messages: [{ messageId: "m1", direction: "assistant", actorId: "b", text: "new chat", occurredAt: stamp(29, 11, 0) }] });
  ui.renderTranscript();
  expect(rowsOf(node)).toHaveLength(1); expect(rowsOf(node)[0]).not.toBe(old);
  expect(node("#transcript-inner").innerHTML).not.toContain("old chat");
  ui.state.messages = []; ui.state.selection += 1; ui.renderTranscript();
  expect(node("#transcript-inner").innerHTML).toContain("empty-copy"); expect(rowsOf(node)).toHaveLength(0);
});

// S6 composer: structure, send enablement, shortcuts, single autosize bound.
function composerHarness() {
  const h = harness();
  const { ui, node } = h;
  Object.assign(ui.state, { user, agents: [{ agentId: "a", conversationId: "agent:a", displayName: "A" }], selectedAgentId: "a", messages: [] });
  const classes = new Set<string>(); const attrs = new Map<string, string>();
  const send = node("#send");
  send.classList = { toggle: (name: string, on: boolean) => { if (on) classes.add(name); else classes.delete(name); }, add() {}, remove() {} };
  send.setAttribute = (name: string, value: string) => attrs.set(name, value);
  send.removeAttribute = (name: string) => { attrs.delete(name); };
  let submits = 0;
  node("#composer").requestSubmit = () => { submits++; };
  const key = (event: Record<string, unknown>) => {
    const full = { key: "Enter", shiftKey: false, isComposing: false, keyCode: 13, defaultPrevented: false, target: node("#draft"),
      preventDefault() { this.defaultPrevented = true; }, ...event };
    node("#draft").listeners.get("keydown")(full);
    return full;
  };
  return { ...h, send, classes, attrs, key, submits: () => submits };
}

test("composer markup keeps the IME anchor around the draft and adds the box, bar and foot", () => {
  const html = WORKBENCH_HTML;
  const form = html.slice(html.indexOf('<form class="composer"'), html.indexOf("</form>", html.indexOf('<form class="composer"')));
  expect(form).toContain('id="composer" data-web-ime-anchor');
  expect(form.indexOf('id="draft"')).toBeGreaterThan(-1);
  for (const cls of ["composer-box", "composer-bar", "composer-ime"]) expect(form).toContain(cls);
  // The foot sits outside the IME anchor (below the form) so the fixed hint has room beneath the anchor.
  const area = html.slice(html.indexOf('<div class="composer-area">'), html.indexOf("</main>"));
  expect(area.indexOf("composer-foot")).toBeGreaterThan(area.indexOf("</form>"));
  expect(form).toMatch(/id="attach"[^>]*aria-disabled="true"/);
  expect(form).not.toMatch(/id="attach"[^>]*\sdisabled/);
  expect(form).not.toContain("附件稍后支持");
});

test("send button follows agent, draft text and the sending window", async () => {
  const { ui, node, send, classes, attrs } = composerHarness();
  ui.renderTranscript();
  expect(send.disabled).toBe(true);
  node("#draft").value = "   ";
  node("#draft").listeners.get("input")();
  expect(send.disabled).toBe(true);
  node("#draft").value = "hello";
  node("#draft").listeners.get("input")();
  expect(send.disabled).toBe(false);
  ui.state.activity = "正在发送";
  ui.renderTranscript();
  expect(send.disabled).toBe(true);
  expect(classes.has("is-sending")).toBe(true); expect(attrs.get("aria-busy")).toBe("true");
  ui.state.activity = "正在思考";
  ui.renderTranscript();
  expect(send.disabled).toBe(false);
  expect(classes.has("is-sending")).toBe(false); expect(attrs.has("aria-busy")).toBe(false);
});

test("Enter, Ctrl+Enter and Meta+Enter send; Shift+Enter and composing Enter do not", () => {
  const { key, submits } = composerHarness();
  expect(key({}).defaultPrevented).toBe(true); expect(submits()).toBe(1);
  key({ ctrlKey: true }); expect(submits()).toBe(2);
  key({ metaKey: true }); expect(submits()).toBe(3);
  expect(key({ shiftKey: true }).defaultPrevented).toBe(false); expect(submits()).toBe(3);
  key({ isComposing: true, ctrlKey: true }); key({ keyCode: 229, metaKey: true }); key({ isComposing: true });
  expect(submits()).toBe(3);
});

test("draft autosize uses only the computed max-height", () => {
  const { node } = composerHarness();
  const draft = node("#draft");
  Object.defineProperty(draft, "scrollHeight", { value: 500, configurable: true });
  const g = globalThis as any;
  const previous = g.getComputedStyle;
  try {
    g.getComputedStyle = () => ({ maxHeight: "300px" });
    draft.listeners.get("input")(); expect(draft.style.height).toBe("300px");
    g.getComputedStyle = () => ({ maxHeight: "none" });
    draft.listeners.get("input")(); expect(draft.style.height).toBe("500px");
  } finally { if (previous) g.getComputedStyle = previous; else delete g.getComputedStyle; }
  expect(WORKBENCH_JS).not.toContain("128");
});

test("no ancestor of the draft gets transform, filter, contain or will-change", () => {
  const rules = WORKBENCH_CSS.replace(/\/\*[\s\S]*?\*\//g, "").match(/[^{}]+\{[^}]*\}/g) ?? [];
  for (const rule of rules) {
    const selector = rule.slice(0, rule.indexOf("{"));
    if (!/(^|[\s,])(\.shell|\.rail|\.stage|\.transcript-wrap|\.composer|\.composer-box)\s*(,|$)/.test(selector.trim())) continue;
    expect(rule).not.toMatch(/transform|filter|contain:|will-change/);
  }
});

// ---- Stage head subtitle, action overflow and mobile drawer (S7) ----
test("stage subtitle: room and team are fixed text; a direct Agent shows busy, else the last message time", () => {
  const { ui, node } = harness();
  Object.assign(ui.state, { user, teams: [teamFixture()], agents: [...teamAgents, railRoom("room:r", "R", null)], selectedAgentId: "room:r", messages: [] });
  ui.renderTranscript();
  expect(node("#stage-status").textContent).toBe("2 位成员 · 产研组");
  Object.assign(ui.state, { selectedAgentId: "lead", selectedTeamId: "t1" });
  ui.renderTranscript();
  expect(node("#stage-status").textContent).toBe("团队 · 协调人 幕僚长");
  ui.state.agents.find((item: any) => item.agentId === "coder").lastMessage = { text: "hi", direction: "assistant", occurredAt: Date.now() };
  Object.assign(ui.state, { selectedAgentId: "coder", selectedTeamId: "" });
  ui.renderTranscript();
  expect(node("#stage-status").textContent).toMatch(/^最近 \d\d:\d\d$/);
  ui.applyWorkbenchEvent({ type: "status", phase: "thinking", label: "正在思考" });
  ui.renderTranscript();
  expect(node("#stage-status").textContent).toBe("正在思考");
});

test("the overflow menu exists, is hidden by default and layout is a no-op without layout metrics", () => {
  expect(WORKBENCH_HTML).toMatch(/<details class="head-menu" id="head-menu" hidden>/);
  const { ui, node } = harness();
  Object.assign(ui.state, { user, agents: [wbAgent], selectedAgentId: "a" });
  ui.renderTranscript();
  expect(node("#head-menu").hidden).toBe(false); // the harness stub never applies the HTML attribute; the page ships it hidden
  expect(node("#head-popover").innerHTML).toBe("");
});

test("the mobile drawer toggles, closes on backdrop, Escape and thread selection", async () => {
  const { ui, node, document } = harness(async path => Response.json(path.includes("/open") ? { conversationId: "agent:a", messages: [] } : baseResponse(path)));
  const classes = new Set<string>();
  node("#shell").classList = { toggle: (name: string, force: boolean) => { if (force) classes.add(name); else classes.delete(name); return force; }, contains: (name: string) => classes.has(name), add() {}, remove() {} };
  node("#rail-backdrop").hidden = true;
  const toggle = node("#toggle-threads");
  toggle.listeners.get("click")();
  expect(classes.has("threads-open")).toBe(true);
  expect(toggle["aria-expanded"]).toBe("true");
  expect(node("#rail-backdrop").hidden).toBe(false);
  node("#rail-backdrop").listeners.get("click")();
  expect(classes.has("threads-open")).toBe(false);
  expect(toggle["aria-expanded"]).toBe("false");
  expect(node("#rail-backdrop").hidden).toBe(true);
  toggle.listeners.get("click")();
  for (const [name, callback] of document.all) if (name === "keydown") callback({ key: "Escape" });
  expect(classes.has("threads-open")).toBe(false);
  expect(node("#rail-backdrop").hidden).toBe(true);
  toggle.listeners.get("click")();
  Object.assign(ui.state, { user, agents: [wbAgent] });
  await ui.openAgent("a").catch(() => {});
  expect(classes.has("threads-open")).toBe(false);
});

test("browser scripts parse as ES modules (no duplicate top-level declarations)", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { pathToFileURL } = await import("node:url");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "voxloom-module-parse-"));
  const sources: Record<string, string> = { workbench: WORKBENCH_JS, markdown: WORKBENCH_MARKDOWN_JS, ime: WORKBENCH_IME_JS };
  for (const [name, source] of Object.entries(sources)) {
    const file = join(dir, `${name}.mjs`);
    writeFileSync(file, source);
    try { await import(pathToFileURL(file).href); } catch (error) { expect(error instanceof SyntaxError, `${name}: ${String(error)}`).toBe(false); }
  }
});

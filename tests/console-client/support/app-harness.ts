import { expect } from "bun:test";
import { resolve } from "node:path";
import { buildConsoleBundle } from "../../../scripts/lib/console-bundle.ts";
import { emptyAgentDraft } from "../../../src/admin/console/client/features/agents/model.ts";

// A deliberately small DOM event harness. Real app/controller/bundle; only the
// browser and transport are substituted. No DOM types leak into server TS.
export class NodeStub {
  children: NodeStub[] = []; parentNode: NodeStub | null = null;
  attributes = new Map<string, string>(); listeners = new Map<string, Array<(event: any) => void>>();
  value = ""; checked = false; disabled = false; hidden = false; open = false;
  validity = { badInput: false }; dataset: Record<string, string> = {}; style: Record<string, string> = {};
  type = ""; name = ""; id = ""; className = ""; scrollTop = 0; returnValue = "";
  private text = "";
  constructor(public tagName: string, public ownerDocument: any) {}
  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(""); }
  get childNodes(): NodeStub[] { return this.children; }
  get isConnected(): boolean { return this === this.ownerDocument.body || !!this.parentNode?.isConnected; }
  set textContent(value: string) { this.replaceChildren(); this.text = value; }
  set innerHTML(_value: string) { throw new Error("HTML injection sink used"); }
  append(...nodes: Array<NodeStub | string>) { for (const item of nodes) { const child = typeof item === "string" ? this.ownerDocument.createTextNode(item) : item; child.remove(); child.parentNode = this; this.children.push(child); } }
  appendChild(node: NodeStub) { this.append(node); return node; }
  prepend(...nodes: Array<NodeStub | string>) { const made = nodes.map(item => typeof item === "string" ? this.ownerDocument.createTextNode(item) : item); for (const child of made) { child.remove(); child.parentNode = this; } this.children.unshift(...made); }
  replaceChildren(...nodes: NodeStub[]) { for (const child of this.children) child.parentNode = null; this.children = []; this.text = ""; this.append(...nodes); }
  remove() { if (this.parentNode) { this.parentNode.children = this.parentNode.children.filter(child => child !== this); this.parentNode = null; } }
  setAttribute(key: string, value: string) { this.attributes.set(key, value); if (["id", "name", "type", "class"].includes(key)) (this as any)[key === "class" ? "className" : key] = value; }
  getAttribute(key: string) { return this.attributes.get(key) ?? null; }
  removeAttribute(key: string) { this.attributes.delete(key); }
  addEventListener(type: string, callback: (event: any) => void) { const callbacks = this.listeners.get(type) ?? []; callbacks.push(callback); this.listeners.set(type, callbacks); }
  removeEventListener(type: string, callback: (event: any) => void) { this.listeners.set(type, (this.listeners.get(type) ?? []).filter(fn => fn !== callback)); }
  dispatch(type: string, extra: Record<string, unknown> = {}) { const event = { target: this, currentTarget: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...extra }; for (const callback of [...(this.listeners.get(type) ?? [])]) callback(event); return event; }
  click() { if (!this.disabled && !this.ancestors().some(node => node.tagName === "FIELDSET" && node.disabled)) this.dispatch("click"); }
  ancestors(): NodeStub[] { return this.parentNode ? [this.parentNode, ...this.parentNode.ancestors()] : []; }
  focus() { this.ownerDocument.activeElement = this; }
  showModal() { this.open = true; }
  close(value = "") { this.open = false; this.returnValue = value; queueMicrotask(() => this.dispatch("close")); }
  reportValidity() { return true; }
  querySelectorAll(selector: string): NodeStub[] { const all = this.children.flatMap(child => [child, ...child.querySelectorAll("*")]); return all.filter(node => selector === "*" || selector.split(",").some(part => part.trim().startsWith("#") ? node.id === part.trim().slice(1) : node.tagName.toLowerCase() === part.trim())); }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
}
const bundle = buildConsoleBundle(resolve(import.meta.dir, "../../.."));
export const fakeAgent = (patch: Record<string, unknown> = {}) => ({ ...emptyAgentDraft(), agentId: "agent_fake_one", displayName: "Fake Agent", modelId: "fake-model", instructions: "Fake instructions", enabled: true, revision: 3, ...patch });
export const fakeCatalog = { catalog: { "fake-model": { label: "Fake model" }, "fake-plain": { label: "Fake plain" } }, reasoningProfiles: { "fake-model": { param_format: "openai_reasoning_effort", levels: ["low", "high"] } } };
export const fakeQcaCatalog = { kind: "qca", status: "ready", endpointConfigured: true, tokenConfigured: true, issues: [], agents: [{ id: "agent_fake_remote", name: "Fake remote", version: 3 }], environments: [{ id: "env_fake_remote", name: "Fake environment" }] };
export const tick = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
export const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; };

export async function harness(options: { agents?: ReturnType<typeof fakeAgent>[]; catalog?: unknown; hash?: string; stored?: Record<string, string>; failStorageWrites?: boolean; operator?: boolean; transport?: (path: string, init: any) => Promise<Response> | undefined } = {}) {
  const document: any = { activeElement: null };
  document.createElement = (tag: string) => new NodeStub(tag.toUpperCase(), document);
  document.createTextNode = (text: string) => { const node = new NodeStub("#text", document); node.textContent = text; return node; };
  // Namespaces are a browser concern; the stub models an SVG node like any other.
  document.createElementNS = (_namespace: string, tag: string) => document.createElement(tag);
  const root: NodeStub = document.createElement("main"); root.id = "console-root";
  document.body = document.createElement("body"); document.body.append(root);
  document.getElementById = (id: string) => [root, ...document.body.querySelectorAll("*")].find((node: NodeStub) => node.id === id) ?? null;
  document.querySelectorAll = (selector: string) => document.body.querySelectorAll(selector);
  const window = new NodeStub("WINDOW", document) as any;
  const store = new Map([["voxloom.console.auth-mode", "signed_out"], ...(options.operator ? [["voxloom.console.token", "fixture-operator"] as [string, string]] : []), ...Object.entries(options.stored ?? {})]);
  window.localStorage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { if (options.failStorageWrites) throw new Error("fake storage unavailable"); store.set(key, value); }, removeItem: (key: string) => { if (options.failStorageWrites) throw new Error("fake storage unavailable"); store.delete(key); } };
  // Native stack semantics: push truncates Forward, replace changes only the
  // current entry, go moves asynchronously and emits popstate even for equal
  // hashes. A manual fragment edit appends an unmarked history entry.
  const entries: Array<{ hash: string; state: any }> = [{ hash: options.hash ?? "#agents", state: null }];
  let index = 0, holdGo = false;
  const pendingGo: Array<() => void> = [];
  const hashFrom = (url: string) => url.includes("#") ? url.slice(url.indexOf("#")) : "";
  const emitHash = (oldHash: string, newHash: string) => { if (oldHash !== newHash) window.dispatch("hashchange", { oldURL: "https://fake.invalid/" + oldHash, newURL: "https://fake.invalid/" + newHash }); };
  const location: any = {
    pathname: "/", search: "",
    get hash() { return entries[index]!.hash; },
    set hash(value: string) {
      const oldHash = entries[index]!.hash;
      if (value === oldHash) return;
      entries.splice(index + 1); entries.push({ hash: value, state: null }); index++;
      queueMicrotask(() => emitHash(oldHash, value));
    },
    assign(url: string) { location.assigned = url; },
  };
  const history = {
    get state() { return structuredClone(entries[index]!.state); },
    get length() { return entries.length; },
    get index() { return index; },
    get entries() { return structuredClone(entries); },
    replaceState(state: unknown, _title: string, url: string) { entries[index] = { hash: hashFrom(url), state: structuredClone(state) }; },
    pushState(state: unknown, _title: string, url: string) { entries.splice(index + 1); entries.push({ hash: hashFrom(url), state: structuredClone(state) }); index++; },
    go(delta: number) {
      const move = () => {
        const next = index + delta;
        if (next < 0 || next >= entries.length || next === index) return;
        const oldHash = entries[index]!.hash; index = next;
        window.dispatch("popstate", { state: structuredClone(entries[index]!.state) });
        emitHash(oldHash, entries[index]!.hash);
      };
      if (holdGo) pendingGo.push(move); else queueMicrotask(move);
    },
    pauseGo() { holdGo = true; },
    flushGo() { pendingGo.shift()?.(); },
    get pendingGoCount() { return pendingGo.length; },
    back() { history.go(-1); },
    forward() { history.go(1); },
  };
  Object.assign(window, { location, history, scrollY: 0, scrollTo: () => {} });
  const calls: Array<{ path: string; body: any; init: any; hash: string }> = [];
  let agents = options.agents ?? [fakeAgent()];
  const fetch = async (path: string, init: any) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ path, body, init, hash: location.hash });
    const custom = options.transport?.(path, init); if (custom) return custom;
    if (path.endsWith("/session")) return Response.json(options.operator ? { operator: true, user: null } : { operator: false, user: { userId: "user_fake", username: "fake-user", enabled: true } });
    if (path.endsWith("/login") || path.endsWith("/register") || path.endsWith("/logout")) return Response.json({ userId: "user_fake" });
    if (path.endsWith("/models")) return Response.json(options.catalog ?? fakeCatalog);
    if (path.endsWith("/qca/catalog")) return Response.json(fakeQcaCatalog);
    if (path.endsWith("/agents") && init.method === "GET") return Response.json(agents);
    if (path.endsWith("/agents") && init.method === "POST") { const saved = fakeAgent({ ...body, agentId: "agent_fake_created", instructions: body.instructions || "Fake server default", revision: 1 }); agents = [...agents, saved]; return Response.json(saved); }
    if (init.method === "PATCH") { const saved = fakeAgent({ ...agents[0], ...body, revision: 4 }); agents = [saved]; return Response.json(saved); }
    if (/\/(enable|disable)$/.test(path)) { const saved = fakeAgent({ enabled: path.endsWith("/enable"), revision: 4 }); return Response.json(saved); }
    return Response.json({ error: "unexpected fake request" }, { status: 500 });
  };
  window.fetch = fetch;
  new Function("document", "window", "location", "history", "fetch", (await bundle).js)(document, window, location, history, fetch);
  await tick();
  const byId = (id: string): NodeStub => { const node = document.getElementById(id); expect(node, `missing #${id}`).toBeTruthy(); return node; };
  const button = (text: string): NodeStub => { const node = document.body.querySelectorAll("button").find((node: NodeStub) => { if (node.ancestors().some(parent => parent.hidden)) return false; if (node.textContent === text) return true; const badge = node.children.find(child => child.className === "nav-count"); return !!badge && node.textContent === text + badge.textContent; }); expect(node, `missing button ${text}`).toBeTruthy(); return node; };
  // The participant's avatar block is a menu (我的账号, 退出登录); open it, then find the item.
  const menuButton = (text: string): NodeStub => {
    const menu = document.body.querySelectorAll("div").find((node: NodeStub) => node.getAttribute("role") === "menu");
    if (menu?.hidden) document.body.querySelectorAll("button").find((node: NodeStub) => node.getAttribute("aria-haspopup") === "menu")?.click();
    return button(text);
  };
  const input = (id: string, value: string, event = "input") => { const node = byId(id); node.value = value; node.dispatch(event); return node; };
  /** Studio editor: activate a section so its buttons are visible. No-op on the participant's stacked layout. */
  const section = (id: string) => { document.body.querySelectorAll("button").find((node: NodeStub) => node.dataset.target === id)?.click(); };
  /** Studio capability sub-tab (skills / mcp / knowledge). No-op where there are no sub-tabs. */
  const tab = (id: string) => { document.body.querySelectorAll("button").find((node: NodeStub) => node.dataset.tab === id)?.click(); };
  // A participant who logs in now lands on Home. Most suites exercise the Agent editor, so by default login() steps
  // onto the first Agent's editor by replacing the landing entry (no extra history entry; the Agents list no longer
  // redirects, this is only the test shortcut). Pass "agents" for the list, or "home" to keep the real landing.
  const login = async (landing: "editor" | "agents" | "home" = "editor") => {
    if (options.operator) { button("操作者令牌").click(); await tick(); button("使用本机已保存令牌").click(); await tick(); await tick(); }
    else { input("auth-username", "fake-user"); input("auth-password", "fake-password-only"); byId("auth-form").dispatch("submit"); await tick(); }
    if (landing !== "home" && (location.hash === "#home" || (options.operator && location.hash === "#health"))) {
      const target = landing === "editor" && agents.length ? "#agents/" + encodeURIComponent(agents[0]!.agentId) + "/edit" : "#agents";
      history.replaceState(history.state, "", target); window.dispatch("popstate"); await tick();
    }
  };
  return { root, document, window, location, history, calls, store, byId, button, menuButton, input, login, section, tab };
}

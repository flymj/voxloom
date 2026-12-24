import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildConsoleBundle } from "../../../scripts/lib/console-bundle.ts";

export class TestNode {
  children: TestNode[] = []; parentNode: TestNode | null = null;
  attributes = new Map<string, string>(); listeners = new Map<string, Array<(event: any) => void>>();
  value = ""; checked = false; disabled = false; hidden = false; open = false; selected = false; required = false;
  validity = { badInput: false }; dataset: Record<string, string> = {}; style: Record<string, string> = {};
  type = ""; name = ""; id = ""; className = ""; scrollTop = 0; returnValue = ""; private text = "";
  constructor(public tagName: string, public ownerDocument: any) {}
  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(""); }
  set textContent(value: string) { this.replaceChildren(); this.text = String(value); }
  set innerHTML(_value: string) { throw new Error("Unsafe HTML injection sink"); }
  get isConnected(): boolean { return this === this.ownerDocument.body || !!this.parentNode?.isConnected; }
  get childNodes(): TestNode[] { return this.children; }
  get nodeType(): number { return this.tagName === "#text" ? 3 : 1; }
  get options(): TestNode[] { return this.children.filter(child => child.tagName === "OPTION"); }
  get classList() {
    const node = this;
    return { add(...names: string[]) { node.className = [...new Set([...node.className.split(/\s+/).filter(Boolean), ...names])].join(" "); },
      remove(...names: string[]) { node.className = node.className.split(/\s+/).filter(value => !names.includes(value)).join(" "); },
      toggle(name: string, force?: boolean) { const add = force ?? !node.className.split(/\s+/).includes(name); if (add) this.add(name); else this.remove(name); return add; },
      contains(name: string) { return node.className.split(/\s+/).includes(name); } };
  }
  append(...nodes: Array<TestNode | string>) { for (const item of nodes) { const child = typeof item === "string" ? this.ownerDocument.createTextNode(item) : item; child.remove(); child.parentNode = this; this.children.push(child); } }
  appendChild(node: TestNode) { this.append(node); return node; }
  replaceChildren(...nodes: TestNode[]) { for (const child of this.children) child.parentNode = null; this.children = []; this.text = ""; this.append(...nodes); }
  remove() { if (this.parentNode) { this.parentNode.children = this.parentNode.children.filter(child => child !== this); this.parentNode = null; } }
  setAttribute(key: string, value: string) { this.attributes.set(key, String(value)); if (["id", "name", "type", "class"].includes(key)) (this as any)[key === "class" ? "className" : key] = value; }
  getAttribute(key: string) { return this.attributes.get(key) ?? (["id", "name", "type", "class"].includes(key) ? String((this as any)[key === "class" ? "className" : key]) : null); }
  getAttributeNames() { return [...new Set([...this.attributes.keys(), ...(["id", "class", "type", "name"].filter(key => !!this.getAttribute(key)))])]; }
  hasAttribute(key: string) { return this.attributes.has(key); }
  removeAttribute(key: string) { this.attributes.delete(key); }
  addEventListener(type: string, callback: (event: any) => void) { const callbacks = this.listeners.get(type) ?? []; callbacks.push(callback); this.listeners.set(type, callbacks); }
  removeEventListener(type: string, callback: (event: any) => void) { this.listeners.set(type, (this.listeners.get(type) ?? []).filter(fn => fn !== callback)); }
  dispatch(type: string, extra: Record<string, unknown> = {}) {
    const event: { target: TestNode; currentTarget: TestNode; defaultPrevented: boolean; propagationStopped: boolean; preventDefault(): void; stopPropagation(): void; [key: string]: unknown } = { target: this, currentTarget: this, defaultPrevented: false, propagationStopped: false,
      preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.propagationStopped = true; }, ...extra };
    for (const node of [this, ...this.ancestors()]) { event.currentTarget = node; for (const callback of [...(node.listeners.get(type) ?? [])]) callback(event); if (event.propagationStopped) break; }
    return event;
  }
  click() { if (!this.disabled && !this.ancestors().some(node => node.tagName === "FIELDSET" && node.disabled)) { const event = this.dispatch("click"); if (!event.defaultPrevented && this.type === "submit") this.closest("form")?.dispatch("submit"); } }
  ancestors(): TestNode[] { return this.parentNode ? [this.parentNode, ...this.parentNode.ancestors()] : []; }
  focus() { this.ownerDocument.activeElement = this; }
  select() {}
  /** Records reveal requests; `connected` catches reveals fired before the
   *  node was inserted, which are silent no-ops in a real browser. */
  scrollIntoViewCalls: Array<{ options: Record<string, unknown> | undefined; connected: boolean }> = [];
  scrollIntoView(options?: Record<string, unknown>) { this.scrollIntoViewCalls.push({ options, connected: this.isConnected }); }
  showModal() { this.open = true; }
  close(value = "") { this.open = false; this.returnValue = value; queueMicrotask(() => this.dispatch("close")); }
  reportValidity() { return true; }
  matches(selector: string): boolean {
    return selector.split(",").some(raw => {
      const part = raw.trim(); if (part === "*") return this.tagName !== "#text";
      if (part.startsWith("#")) return this.id === part.slice(1);
      if (part.startsWith(".")) return this.className.split(/\s+/).includes(part.slice(1));
      const match = /^([\w-]+)?(?:\[([\w-]+)(?:=["']?([^"'\]]+)["']?)?\])?$/.exec(part);
      if (!match || (match[1] && this.tagName.toLowerCase() !== match[1].toLowerCase())) return false;
      if (!match[2]) return true;
      const key = match[2], value = key.startsWith("data-") ? this.dataset[key.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] : this.getAttribute(key);
      return match[3] === undefined ? value != null : value === match[3];
    });
  }
  closest(selector: string) { return [this, ...this.ancestors()].find(node => node.matches(selector)) ?? null; }
  querySelectorAll(selector: string): TestNode[] { return this.children.flatMap(child => [child, ...child.querySelectorAll("*")]).filter(node => node.matches(selector)); }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
}

const bundles = new Map<string, Promise<string>>();
async function featureBundle(modulePath: string, exportName: string): Promise<string> {
  const key = modulePath + ":" + exportName;
  let promise = bundles.get(key);
  if (!promise) {
    promise = (async () => {
      const root = await mkdtemp(join(tmpdir(), "voxloom-feature-test-"));
      try {
        const client = join(root, "src/admin/console/client");
        await cp(resolve(import.meta.dir, "../../../src/admin/console/client"), client, { recursive: true });
        await writeFile(join(client, "entry.ts"), `import { ${exportName} } from ${JSON.stringify(modulePath)};\nimport { createDialogs } from './ui/dialog.ts';\nimport { setEnabledFeatures } from './core/features.ts';\nimport { ApiError } from './core/errors.ts';\nObject.assign(window, { testFeatureFactory: ${exportName}, testDialogs: createDialogs, testSetFeatures: setEnabledFeatures, testApiError: ApiError });\n`);
        return (await buildConsoleBundle(root)).js;
      } finally { await rm(root, { recursive: true, force: true }); }
    })(); bundles.set(key, promise);
  }
  return promise;
}
/** The enabled-feature list the next featureHarness page sees (undefined = every feature, like a server that sends none). */
let harnessFeatures: string[] | undefined;
export function setHarnessFeatures(list: string[] | undefined): void { harnessFeatures = list; }
export async function flush() { for (let i = 0; i < 60; i++) await Promise.resolve(); }
export function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
export async function featureHarness(modulePath: string, exportName: string, request: (path: string, options?: any) => Promise<unknown>, operator = false, argumentsAfterContext: unknown[] = [], userId = "user_test", userEnabled = true) {
  const document: any = { activeElement: null };
  document.createElement = (tag: string) => new TestNode(tag.toUpperCase(), document);
  document.createTextNode = (text: string) => { const node = new TestNode("#text", document); node.textContent = text; return node; };
  // Namespaces are a browser concern; the stub models an SVG node like any other.
  document.createElementNS = (_namespace: string, tag: string) => document.createElement(tag);
  document.body = document.createElement("body");
  document.getElementById = (id: string) => document.body.querySelector("#" + id);
  document.querySelectorAll = (selector: string) => document.body.querySelectorAll(selector);
  document.querySelector = (selector: string) => document.body.querySelector(selector);
  const window: any = new TestNode("WINDOW", document); window.location = { hash: "", pathname: "/", search: "" };
  window.scrollTo = () => {};
  new Function("window", "document", await featureBundle(modulePath, exportName))(window, document);
  window.testSetFeatures(harnessFeatures);
  let alive = true;
  const notices: string[] = [], navigations: string[] = [], calls: Array<{ path: string; options: any }> = [];
  const guard = () => { if (!alive) throw new DOMException("Stale feature", "AbortError"); };
  const context: any = { session: { status: "ready", user: operator ? null : { userId, username: "test", enabled: userEnabled }, operator, busy: false },
    guard, isCurrent: () => alive, dialogs: window.testDialogs(document.body), notify: (text: string) => { guard(); notices.push(text); }, navigate: (hash: string) => { guard(); navigations.push(hash); },
    request: async (path: string, options?: any) => { guard(); calls.push({ path, options }); const result = await request(path, options); guard(); return result; } };
  const page: any = window.testFeatureFactory(context, ...argumentsAfterContext); document.body.append(page.node);
  const byId = (id: string): TestNode => { const node = document.getElementById(id); if (!node) throw new Error("Missing #" + id); return node; };
  const button = (text: string): TestNode => {
    const node = document.body.querySelectorAll("button").find((item: TestNode) =>
      (item.textContent === text || item.getAttribute("aria-label") === text) &&
      !item.hidden && !item.ancestors().some(parent => parent.hidden));
    if (!node) throw new Error("Missing button " + text);
    return node;
  };
  // Studio editor navigation: activate a section / capability sub-tab (no-ops on pages without them).
  const section = (id: string) => { document.body.querySelectorAll("button").find((item: TestNode) => item.dataset.target === id)?.click(); };
  const tab = (id: string) => { document.body.querySelectorAll("button").find((item: TestNode) => item.dataset.tab === id)?.click(); };
  return { page, context, document, window, byId, button, section, tab, calls, notices, navigations,
    input(id: string, value: string, event = "input") { const node = byId(id); node.value = value; node.dispatch(event); return node; },
    dispose() { alive = false; page.dispose(); context.dialogs.reset(); },
  };
}

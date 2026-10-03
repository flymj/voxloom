import { afterEach, expect, test } from "bun:test";
import { TestNode, deferred, flush } from "./support/feature-harness.ts";

// Dynamic paths keep browser DOM types out of the server TypeScript program.
// No bundle or shared harness is modified. This fixture does NOT prove native
// top-layer, keyboard focus trapping, layout, or browser focus restoration.
const client = import.meta.dir + "/../../src/admin/console/client";
const restorers: Array<() => void> = [];
afterEach(() => { for (const restore of restorers.splice(0).reverse()) restore(); });

class EditorNode extends TestNode {
  get childNodes() { return this.children; }
  get nodeType() { return this.tagName === "#text" ? 3 : 1; }
  getAttributeNames() { return [...this.attributes.keys()]; }
  get href() { return this.getAttribute("href") ?? ""; }
  set href(value: string) { this.setAttribute("href", value); }
  defaultValue = ""; defaultChecked = false;
}

async function fixture(request: (path: string, options?: any) => Promise<unknown> = async () => ({})) {
  const document: any = { activeElement: null };
  document.createElement = (tag: string) => new EditorNode(tag.toUpperCase(), document);
  document.createTextNode = (text: string) => { const node = new EditorNode("#text", document); node.textContent = text; return node; };
  document.body = document.createElement("body");
  for (const [key, value] of Object.entries({ document, window: { matchMedia: () => ({ matches: true }) } })) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    restorers.push(() => { if (prior) Object.defineProperty(globalThis, key, prior); else Reflect.deleteProperty(globalThis, key); });
  }
  const { createDialogs } = await import(client + "/ui/dialog.ts");
  const { createWorkflowScope } = await import(client + "/core/workflow.ts");
  const { createContextualEditorHost } = await import(client + "/ui/contextual-editor.ts");
  const { createFeatureForm } = await import(client + "/ui/feature-form.ts");
  let alive = true;
  const notices: string[] = [], navigations: string[] = [], calls: Array<{ path: string; options: any }> = [];
  const guard = () => { if (!alive) throw new DOMException("Stale fixture", "AbortError"); };
  const context: any = {
    session: { status: "ready", mode: "login", user: { userId: "user_one", username: "one", enabled: true }, operator: false,
      busy: false, message: "", warning: "", canRetryLogout: false, canUseSavedOperator: false },
    guard, isCurrent: () => alive, dialogs: createDialogs(document.body),
    request: async (path: string, options?: any) => { calls.push({ path, options }); return request(path, options); },
    notify: (message: string) => { notices.push(message); }, navigate: (hash: string) => { navigations.push(hash); },
  };
  const parent = createFeatureForm(context, { id: "agent-draft", title: "Agent", fields: [{ key: "name", label: "Name" }], initial: { name: "Original" }, submit: async () => ({}) });
  let parentDisposals = 0;
  const parentDispose = parent.dispose; parent.dispose = () => { parentDisposals++; parentDispose(); };
  document.body.append(parent.node);
  const draft = parent.node.querySelector("input") as EditorNode;
  draft.value = "Unsaved Agent"; draft.dispatch("input"); draft.focus();
  const hostNode = document.createElement("div"); document.body.append(hostNode);
  const host = createContextualEditorHost(context, hostNode);
  restorers.push(() => { host.dispose(); parentDispose(); context.dialogs.reset(); });
  return { document, context, host, hostNode, parent, draft, notices, navigations, calls, createWorkflowScope, createFeatureForm,
    invalidate() { alive = false; }, parentDisposals: () => parentDisposals,
    dialog: () => hostNode.querySelector(".contextual-editor"),
    button(label: string) { const found = document.body.querySelectorAll("button").find((node: TestNode) => node.textContent === label); if (!found) throw new Error("Missing button " + label); return found; },
  };
}

function editor(h: Awaited<ReturnType<typeof fixture>>, overrides: Record<string, any> = {}) {
  const node = h.document.createElement("section") as EditorNode;
  let disposed = 0;
  const page: any = { node, isDirty: () => false, isBusy: () => false, beforeLeave: async () => true, refresh: async () => {}, dispose: () => { disposed++; }, ...overrides };
  let context: any, actions: any;
  return { node, page, disposals: () => disposed, get context() { return context; }, get actions() { return actions; },
    open() { return h.host.open({ purpose: "agent.dependency", title: "Set up dependency", description: "Keep the Agent draft here.", create(ctx: any, local: any) { context = ctx; actions = local; return page; } }); },
  };
}

function parentIntact(h: Awaited<ReturnType<typeof fixture>>) {
  expect(h.parent.node.isConnected).toBe(true);
  expect(h.draft.value).toBe("Unsaved Agent");
  expect(h.parent.isDirty()).toBe(true);
  expect(h.parentDisposals()).toBe(0);
  expect(h.navigations).toEqual([]);
}

test("workflow owns a local lifetime while the parent remains current", async () => {
  const h = await fixture();
  const scope = h.createWorkflowScope(h.context, "  Agent dependency  ");
  expect(scope.purpose).toBe("Agent dependency");
  expect(scope.principal).toEqual({ kind: "account", userId: "user_one" });
  expect(Object.isFrozen(scope)).toBe(true);
  expect(Object.isFrozen(scope.principal)).toBe(true);
  scope.dispose();
  expect(scope.context.isCurrent()).toBe(false);
  expect(h.context.isCurrent()).toBe(true);
  expect(() => scope.context.guard()).toThrow();
  await expect(scope.context.request("/must-not-write", { method: "POST" })).rejects.toThrow();
  expect(h.calls).toEqual([]);
});

test("opening a separate native dialog preserves the parent's mounted draft", async () => {
  const h = await fixture(), e = editor(h);
  const result = e.open();
  const dialog = h.dialog();
  expect(dialog).not.toBeNull();
  expect(dialog.open).toBe(true);
  expect(dialog.className).toContain("confirm-dialog");
  expect(dialog.getAttribute("aria-labelledby")).toBeTruthy();
  expect(e.node.isConnected).toBe(true);
  parentIntact(h);
  await e.actions.cancel();
  expect(await result).toEqual({ status: "cancelled" });
  expect(e.disposals()).toBe(1);
  parentIntact(h);
});

test("workflow captures only a ready public principal and a bounded plain-text purpose", async () => {
  const h = await fixture();
  const scope = h.createWorkflowScope(h.context, "Agent   dependency");
  h.context.session.user.userId = "another-user";
  expect(scope.principal).toEqual({ kind: "account", userId: "user_one" });
  expect(scope.context.isCurrent()).toBe(false);
  h.context.session.operator = true; h.context.session.user = null; h.context.session.token = "operator-secret";
  const operator = h.createWorkflowScope(h.context, "dependency");
  expect(operator.principal).toEqual({ kind: "operator" });
  expect(JSON.stringify(operator)).not.toContain("operator-secret");
  for (const purpose of ["", " ", "x".repeat(121), "https://callback.test?code=secret", "<script>"]) {
    expect(() => h.createWorkflowScope(h.context, purpose)).toThrow();
  }
  h.context.session.status = "signed_out";
  expect(() => h.createWorkflowScope(h.context, "dependency")).toThrow();
});

test("resource validation accepts only bounded own enumerable data and copies the reference", async () => {
  const h = await fixture(), scope = h.createWorkflowScope(h.context, "dependency");
  expect(typeof scope.validateResource).toBe("function");
  const source = { resourceId: "resource_1", revision: 0 };
  const saved = scope.validateResource(source);
  source.resourceId = "changed";
  expect(saved).toEqual({ resourceId: "resource_1", revision: 0 });
  expect(Object.isFrozen(saved)).toBe(true);
  let getters = 0;
  const accessor = { get resourceId() { getters++; return "resource_1"; }, revision: 1 };
  const invalid = [null, [], "resource_1", {}, { resourceId: "r" }, { resourceId: "r", revision: -1 },
    { resourceId: "r", revision: 1.1 }, { resourceId: "r", revision: Number.MAX_SAFE_INTEGER + 1 },
    { resourceId: "r", revision: NaN }, { resourceId: "r", revision: "1" },
    { resourceId: "", revision: 1 }, { resourceId: " ", revision: 1 }, { resourceId: "r".repeat(257), revision: 1 },
    { resourceId: "https://callback.test?code=secret", revision: 1 },
    { resourceId: "r", revision: 1, token: "secret" }, { resourceId: "r", revision: 1, callbackUrl: "secret" },
    { resourceId: "r", revision: 1, [Symbol("secret")]: "hidden" }, accessor,
    Object.assign(Object.create({ token: "inherited" }), { resourceId: "r", revision: 1 }),
    Object.defineProperty({ resourceId: "r", revision: 1 }, "secret", { value: "hidden" }),
    Object.defineProperty({ revision: 1 }, "resourceId", { value: "r", enumerable: false }),
  ];
  for (const value of invalid) expect(() => scope.validateResource(value)).toThrow();
  expect(getters).toBe(0);
  scope.dispose();
  expect(() => scope.validateResource({ resourceId: "r", revision: 1 })).toThrow();
});

for (const succeeds of [true, false]) test(`scope fences late request ${succeeds ? "success" : "failure"} without retrying unknown writes`, async () => {
  const pending = deferred<unknown>(), h = await fixture(() => pending.promise);
  const scope = h.createWorkflowScope(h.context, "dependency");
  const outcome = scope.context.request("/write", { method: "POST" }).catch((error: Error) => error);
  scope.dispose();
  if (succeeds) pending.resolve({ token: "late-secret" }); else pending.reject(new Error("unknown-outcome-secret"));
  expect((await outcome).name).toBe("AbortError");
  expect(h.calls).toHaveLength(1);
  expect(() => scope.context.notify("late-notice")).toThrow();
  expect(() => scope.context.navigate("#elsewhere")).toThrow();
  expect(h.notices).toEqual([]); expect(h.navigations).toEqual([]);
});

test("scope fences dialog results and checks the underlying guard as well as isCurrent", async () => {
  const h = await fixture(), pending = deferred<string>();
  let questions = 0;
  h.context.dialogs.ask = () => { questions++; return pending.promise; };
  const scope = h.createWorkflowScope(h.context, "dependency");
  const answer = scope.context.dialogs.ask("Question", "Message", [["yes", "Yes"]], "yes").catch((error: Error) => error);
  scope.dispose(); pending.resolve("yes");
  expect((await answer).name).toBe("AbortError");
  await expect(scope.context.dialogs.ask("Late", "Late", [["yes", "Yes"]], "yes")).rejects.toThrow();
  expect(questions).toBe(1);
  const guarded = h.createWorkflowScope(h.context, "dependency");
  h.context.guard = () => { throw new Error("guard-secret"); };
  expect(guarded.context.isCurrent()).toBe(false);
  await expect(guarded.context.request("/no-write")).rejects.toThrow();
  expect(h.calls).toEqual([]);
});

test("save returns only a validated public reference even while the editor is busy", async () => {
  const h = await fixture(), e = editor(h, { isBusy: () => true });
  const result = e.open();
  expect(e.actions).toBeDefined();
  expect(e.actions.complete({ resourceId: "r", revision: 2, token: "secret" })).toBe(false);
  expect(h.dialog().open).toBe(true);
  expect(e.actions.complete({ resourceId: "r", revision: 2 })).toBe(true);
  expect(await result).toEqual({ status: "saved", resource: { resourceId: "r", revision: 2 } });
  expect(h.dialog()).toBeNull(); expect(e.disposals()).toBe(1);
  expect(e.context.isCurrent()).toBe(false);
  parentIntact(h);
});

test("double open refuses to discard active work; old callbacks and close events cannot settle the next editor", async () => {
  const h = await fixture(), first = editor(h, { isBusy: () => true }), second = editor(h);
  const result = first.open(), oldDialog = h.dialog();
  expect(first.actions).toBeDefined();
  const oldHeadingId = oldDialog.getAttribute("aria-labelledby");
  await expect(second.open()).rejects.toThrow();
  expect(first.disposals()).toBe(0);
  first.actions.complete({ resourceId: "first", revision: 1 });
  expect(first.actions.complete({ resourceId: "duplicate", revision: 2 })).toBe(false);
  expect(await result).toEqual({ status: "saved", resource: { resourceId: "first", revision: 1 } });
  const next = second.open(); let settled = false; void next.then(() => { settled = true; });
  expect(h.dialog().getAttribute("aria-labelledby")).not.toBe(oldHeadingId);
  oldDialog.dispatch("close"); first.actions.complete({ resourceId: "stale", revision: 3 });
  await first.actions.cancel(); await flush();
  expect(settled).toBe(false); expect(second.node.isConnected).toBe(true);
  await second.actions.cancel(); expect(await next).toEqual({ status: "cancelled" });
});

test("dirty stay/discard and Escape use the real form's awaited leave guard without navigating", async () => {
  const h = await fixture(); let form: any;
  const result = h.host.open({ purpose: "dependency", title: "Dependency", create(ctx: any) {
    form = h.createFeatureForm(ctx, { id: "dependency", title: "Dependency", autoScroll: false, leaveBehavior: "discard_only",
      fields: [{ key: "name", label: "Name" }], initial: { name: "Original" }, submit: async () => ({}) });
    // Forms are building blocks, not FeaturePages: the page supplies refresh.
    return { ...form, refresh: async () => {} };
  } });
  expect(form).toBeDefined();
  const control = form.node.querySelector("input"); control.value = "Draft"; control.dispatch("input");
  expect(h.dialog().dispatch("cancel").defaultPrevented).toBe(true);
  await flush(); h.button("继续编辑").click(); await flush();
  expect(control.value).toBe("Draft"); expect(h.dialog().open).toBe(true);
  expect(h.dialog().querySelectorAll('[role="status"]').some((node: TestNode) => !!node.textContent)).toBe(true);
  const leaving = h.host.beforeLeave(); await flush(); h.button("放弃并离开").click();
  expect(await leaving).toBe(true); expect(await result).toEqual({ status: "cancelled" });
  parentIntact(h);
});

test("busy dismissal is refused and concurrent close attempts share one guard", async () => {
  const h = await fixture(), pending = deferred<boolean>(); let guards = 0, busy = true;
  const e = editor(h, { isBusy: () => busy, beforeLeave: () => { guards++; return pending.promise; } });
  const result = e.open();
  expect(typeof h.host.close).toBe("function");
  const closing = h.host.close(); expect(h.host.beforeLeave()).toBe(closing);
  await flush(); expect(guards).toBe(1); pending.resolve(true);
  expect(await closing).toBe(false); expect(h.dialog().open).toBe(true);
  busy = false; expect(await e.actions.cancel()).toBe(true);
  expect(await result).toEqual({ status: "cancelled" });
  expect(() => e.context.navigate("#agents")).toThrow(); parentIntact(h);
});

test("native unexpected close reopens guarded work and cancels truthfully when allowed", async () => {
  const h = await fixture(); let allow = false;
  const e = editor(h, { beforeLeave: async () => allow }), result = e.open();
  expect(h.dialog()).not.toBeNull();
  const dialog = h.dialog(); dialog.close(); await flush();
  expect(dialog.open).toBe(true); expect(e.disposals()).toBe(0);
  allow = true; dialog.close(); await flush();
  expect(await result).toEqual({ status: "cancelled" }); expect(e.disposals()).toBe(1);
});

test("forced account reset invalidates before disposal, scrubs retained nodes, and fences late writes", async () => {
  const pending = deferred<unknown>(), h = await fixture(() => pending.promise), e = editor(h, { isBusy: () => true });
  const secret = h.document.createElement("input"), text = h.document.createElement("textarea"), select = h.document.createElement("select");
  const link = h.document.createElement("a"), code = h.document.createTextNode("authorization-code");
  secret.value = secret.defaultValue = "api-secret"; secret.setAttribute("value", "api-secret");
  text.value = text.defaultValue = "callback-secret"; select.value = "selected-secret";
  link.href = "https://callback.test?code=secret"; link.setAttribute("title", "secret-title"); link.append(code);
  e.node.append(secret, text, select, link);
  const result = e.open(); expect(e.context).toBeDefined();
  const late = e.context.request("/unknown-write", { method: "POST" }).then(() => {
    e.context.notify("late"); e.actions.complete({ resourceId: "late", revision: 1 });
  }).catch((error: Error) => error);
  let disposedCurrent: boolean | undefined;
  const dispose = e.page.dispose;
  e.page.dispose = () => { disposedCurrent = e.context.isCurrent(); dispose(); };
  const newFocus = h.document.createElement("button"); h.document.body.append(newFocus); newFocus.focus();
  h.invalidate(); h.host.reset();
  expect(await result).toEqual({ status: "cancelled" }); expect(disposedCurrent).toBe(false);
  for (const node of [secret, text, select]) expect(node.value).toBe("");
  expect(secret.defaultValue).toBe(""); expect(secret.getAttribute("value")).toBeNull();
  expect(code.textContent).toBe(""); expect(link.textContent).toBe(""); expect(link.href).toBe(""); expect(link.getAttribute("title")).toBeNull();
  expect(e.node.isConnected).toBe(false); expect(e.disposals()).toBe(1);
  pending.resolve({ token: "late-secret" }); expect((await late).name).toBe("AbortError");
  expect(h.calls).toHaveLength(1); expect(h.notices).toEqual([]);
  expect(e.actions.complete({ resourceId: "late", revision: 1 })).toBe(false);
  expect(h.document.activeElement).toBe(newFocus);
  expect(await h.host.beforeLeave()).toBe(true); parentIntact(h);
});

for (const mode of ["current", "detached", "stale"] as const) test(`focus restoration requires a current connected origin (${mode})`, async () => {
  const h = await fixture(), e = editor(h), result = e.open();
  expect(e.context).toBeDefined();
  const other = h.document.createElement("button"); h.document.body.append(other); other.focus();
  if (mode === "detached") h.draft.remove();
  if (mode === "stale") h.invalidate();
  await h.host.close(); expect(await result).toEqual({ status: "cancelled" });
  expect(h.document.activeElement).toBe(mode === "current" ? h.draft : other);
});

for (const failure of ["create", "showModal", "refresh"] as const) test(`${failure} failure leaves no modal or pending result and never shows raw errors`, async () => {
  const h = await fixture(); let disposals = 0;
  if (failure === "showModal") {
    const create = h.document.createElement;
    h.document.createElement = (tag: string) => { const node = create(tag); if (tag === "dialog") node.showModal = () => { throw new Error("credential-in-modal-error"); }; return node; };
  }
  const result = h.host.open({ purpose: "dependency", title: "<b>Plain text</b>", create() {
    if (failure === "create") throw new Error("credential-in-create-error");
    return { node: h.document.createElement("section"), isDirty: () => false, isBusy: () => false, beforeLeave: async () => true,
      refresh: async () => { if (failure === "refresh") throw new Error("credential-in-refresh-error"); }, dispose: () => { disposals++; } };
  } });
  expect(await result).toEqual({ status: "cancelled" });
  expect(h.dialog()).toBeNull(); expect(disposals).toBe(failure === "create" ? 0 : 1);
  expect(h.notices.join(" ")).not.toContain("credential");
  expect(h.notices.length).toBeGreaterThan(0);
  parentIntact(h);
});

test("real form can complete from onSaved before its busy flag clears", async () => {
  const h = await fixture(); let form: any, wasBusy = false;
  const result = h.host.open({ purpose: "dependency", title: "Dependency", create(ctx: any, actions: any) {
    form = h.createFeatureForm(ctx, { id: "saved", title: "Dependency", autoScroll: false, fields: [{ key: "name", label: "Name" }],
      submit: async (_values: unknown, context: any) => context.request("/write", { method: "POST" }),
      onSaved: () => { wasBusy = form.isBusy(); actions.complete({ resourceId: "saved", revision: 1 }); } });
    return { ...form, refresh: async () => {} };
  } });
  expect(form).toBeDefined();
  await form.save(); expect(wasBusy).toBe(true);
  expect(await result).toEqual({ status: "saved", resource: { resourceId: "saved", revision: 1 } });
  expect(h.calls).toHaveLength(1); parentIntact(h);
});

test("context-specific styles widen the existing dialog and bound its scrolling without a new theme", async () => {
  const css = await Bun.file(client + "/styles/components.css").text();
  expect(/\.contextual-editor\s*\{[^}]*width:\s*min\(760px,/u.test(css)).toBe(true);
  expect(/\.contextual-editor\s+\.dialog-content\s*\{[^}]*overflow:\s*auto/u.test(css)).toBe(true);
  expect(/@media\s*\(max-width:\s*560px\)\s*\{\s*\.contextual-editor/u.test(css)).toBe(true);
});

test("live editor navigation is rejected; supported Close remains local", async () => {
  const h = await fixture(), e = editor(h), result = e.open();
  expect(() => e.context.navigate("#agents")).toThrow();
  expect(h.navigations).toEqual([]); expect(e.node.isConnected).toBe(true);
  h.button("关闭").click(); await flush();
  expect(await result).toEqual({ status: "cancelled" }); parentIntact(h);
});

test("forced reset cancels a pending local question without disturbing the parent's dialog owner", async () => {
  const h = await fixture(); let form: any;
  const parentQuestion = h.context.dialogs.ask("Parent question", "Parent message", [["yes", "Parent answer"]], "yes");
  const result = h.host.open({ purpose: "dependency", title: "Dependency", create(ctx: any) {
    form = h.createFeatureForm(ctx, { id: "pending-discard", title: "Dependency", autoScroll: false, fields: [{ key: "name", label: "Name" }], submit: async () => ({}) });
    return { ...form, refresh: async () => {} };
  } });
  const control = form.node.querySelector("input"); control.value = "Unsaved secret"; control.dispatch("input");
  const closing = h.host.close(); await flush();
  expect(h.button("继续编辑").isConnected).toBe(true);
  h.invalidate(); h.host.reset();
  expect(await result).toEqual({ status: "cancelled" }); expect(await closing).toBe(true);
  expect(control.value).toBe(""); expect(await h.host.beforeLeave()).toBe(true);
  expect(h.hostNode.children).toEqual([]);
  h.button("Parent answer").click(); expect(await parentQuestion).toBe("yes");
});

for (const action of ["complete", "reset"] as const) test(`synchronous factory ${action} still disposes its returned page once`, async () => {
  const h = await fixture(), e = editor(h); let ctx: any;
  const secret = h.document.createElement("textarea"); secret.value = "secret"; e.node.append(secret);
  const result = h.host.open({ purpose: "dependency", title: "Dependency", create(context: any, actions: any) {
    ctx = context;
    if (action === "complete") { expect(actions.complete({ resourceId: "sync", revision: 1 })).toBe(true); expect(actions.complete({ resourceId: "duplicate", revision: 1 })).toBe(false); }
    else h.host.reset();
    return e.page;
  } });
  expect(await result).toEqual(action === "complete" ? { status: "saved", resource: { resourceId: "sync", revision: 1 } } : { status: "cancelled" });
  expect(e.disposals()).toBe(1); expect(secret.value).toBe(""); expect(h.dialog()).toBeNull(); expect(ctx.isCurrent()).toBe(false);
  h.host.dispose(); expect(e.disposals()).toBe(1); parentIntact(h);
});

test("dispose failures and late refresh failures cannot retain secret nodes or affect the next editor", async () => {
  const pending = deferred<void>(), h = await fixture(); let disposals = 0;
  const e = editor(h, { refresh: () => pending.promise, dispose: () => { disposals++; throw new Error("dispose-secret"); } });
  const result = e.open(); await flush();
  const oldText = h.document.createTextNode("secret-code"); e.node.append(oldText);
  expect(await h.host.close()).toBe(true); expect(await result).toEqual({ status: "cancelled" });
  const next = editor(h), nextResult = next.open();
  pending.reject(new Error("refresh-secret")); await flush();
  expect(oldText.textContent).toBe(""); expect(disposals).toBe(1); expect(next.node.isConnected).toBe(true); expect(h.notices).toEqual([]);
  h.host.dispose(); expect(await nextResult).toEqual({ status: "cancelled" });
  await expect(editor(h).open()).rejects.toThrow();
});

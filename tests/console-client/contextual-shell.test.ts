import { afterEach, expect, test } from "bun:test";
import { buildFixture } from "../helpers/isolated-build.ts";
import { resolve } from "node:path";
import ts from "typescript";
import { emptyAgentDraft } from "../../src/admin/console/client/features/agents/model.ts";
import { deferred, tick, type harness } from "./support/app-harness.ts";

const client = resolve(import.meta.dir, "../../src/admin/console/client");
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

// Only this in-memory entry/factory is substituted. App, session, history,
// dialogs, workflow and forms run their real code. No production test API,
// shared harness edit, generated asset, provider, or native-browser claim.
const bundle = buildFixture({
  config: { entrypoints: [client + "/entry.ts"], target: "browser", format: "iife" }, output: "text",
  plugins: [{ name: "contextual-shell-fixture", rules: [
    { kind: "onLoad", filter: /\/client\/entry\.ts$/.source, result: { loader: "ts", resolveDir: client, contents: `
      import { startConsole } from "./app.ts";
      import { createFeatureForm } from "./ui/feature-form.ts";
      import { createContextualEditorHost } from "./ui/contextual-editor.ts";
      window.contextualFixture = { createFeatureForm, createContextualEditorHost,
        shell: startConsole(document.getElementById("console-root")) };
    ` } },
    { kind: "onLoad", filter: /\/features\/overview\/index\.ts$/.source, result: { loader: "js", contents:
      "export const createOverviewPage = context => window.contextualFixture.createFeature(context);" } },
    { kind: "onResolve", filter: /^voxloom:agent-instructions$/.source, result: { path: "instructions", namespace: "fixture" } },
    { kind: "onLoad", filter: /.*/.source, namespace: "fixture", result: { loader: "js", contents: 'export const BUILTIN_AGENT_INSTRUCTIONS = "Fixture instructions";' } },
  ] }],
}).then(result => {
  if (!result.success) throw new Error(result.logs.join("\n"));
  return result.outputText!;
});

// Evaluate an isolated copy of the existing app harness with the test bundle
// supplied at its existing bundle dependency. Its DOM/history/transport logic
// is unchanged; module caches and the ordinary app tests remain untouched.
async function localHarness(options: Parameters<typeof harness>[0] = {}): Promise<Awaited<ReturnType<typeof harness>>> {
  const source = await Bun.file(resolve(import.meta.dir, "support/app-harness.ts")).text();
  const code = ts.transpileModule(source.replaceAll("import.meta.dir", "harnessDirectory"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const js = await bundle;
  const dependencies: Record<string, unknown> = {
    "bun:test": { expect }, "node:path": { resolve },
    "../../../scripts/lib/console-bundle.ts": { buildConsoleBundle: async () => ({ js }) },
    "../../../src/admin/console/client/features/agents/model.ts": { emptyAgentDraft },
  };
  const exports: any = {};
  new Function("exports", "require", "harnessDirectory", code)(exports, (path: string) => {
    if (!(path in dependencies)) throw new Error("Unexpected harness dependency: " + path);
    return dependencies[path];
  }, resolve(import.meta.dir, "support"));
  return exports.harness(options);
}

async function fixture(options: Parameters<typeof harness>[0] = {}) {
  const h = await localHarness(options), api = h.window.contextualFixture;
  cleanups.push(() => api.shell.dispose());
  // Supply only the DOM APIs needed by the reviewed secret scrubber, locally.
  for (const method of ["createElement", "createTextNode"] as const) {
    const create = h.document[method];
    h.document[method] = (...args: any[]) => {
      const node = create(...args);
      Object.defineProperties(node, {
        childNodes: { get: () => node.children }, nodeType: { get: () => node.tagName === "#text" ? 3 : 1 },
      });
      node.getAttributeNames = () => [...node.attributes.keys()];
      node.defaultValue = "";
      return node;
    };
  }
  const events: string[] = [], parents: any[] = [];
  api.createFeature = (context: any) => {
    const form = api.createFeatureForm(context, { id: "parent", title: "Parent task", autoScroll: false,
      fields: [{ key: "draft", label: "Parent draft" }], initial: { draft: "Original" }, submit: async () => ({}) });
    const parent = { context, form, disposals: 0, refreshes: 0, disposedCurrent: true,
      page: { ...form, refresh: async () => { parent.refreshes++; },
        beforeLeave: () => { events.push("parent-leave"); return form.beforeLeave(); },
        dispose: () => { events.push("parent-dispose"); parent.disposals++; parent.disposedCurrent = context.isCurrent(); form.dispose(); },
      } };
    parents.push(parent); return parent.page;
  };
  return { ...h, api, events, parents, parent: () => parents.at(-1),
    async mount() { await h.login(); h.location.hash = "#overview"; await tick(); return parents.at(-1); },
    overlay: () => h.root.querySelectorAll("dialog").find(node => node.className.includes("contextual-editor")),
    resetAccount() { h.store.set("voxloom.console.logout-epoch", "reset-" + parents.length); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" }); },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function editor(h: Fixture, overrides: Record<string, any> = {}) {
  const e: any = { context: null, actions: null, form: null, disposals: 0, disposedCurrent: true, refreshes: 0 };
  e.options = { purpose: "task.dependency", title: "Dependency", create(context: any, actions: any) {
    e.context = context; e.actions = actions;
    e.form = h.api.createFeatureForm(context, { id: "dependency", title: "Dependency", autoScroll: false,
      fields: [{ key: "draft", label: "Dependency draft" }, { key: "secret", label: "Secret", kind: "password" }],
      initial: { draft: "Original" }, submit: async () => ({}), ...overrides.definition });
    e.page = { ...e.form, refresh: async () => { e.refreshes++; },
      beforeLeave: () => { h.events.push("overlay-leave"); return e.form.beforeLeave(); },
      dispose: () => { h.events.push("overlay-dispose"); e.disposals++; e.disposedCurrent = context.isCurrent(); e.form.dispose(); },
      ...overrides.page };
    return e.page;
  } };
  e.open = () => {
    expect(typeof h.parent().context.openEditor).toBe("function");
    const result = h.parent().context.openEditor(e.options);
    // Attach a handler immediately: force-reset deliberately rejects this port.
    void result.catch(() => {}); return result;
  };
  return e;
}
function intact(h: Fixture, parent: any) {
  expect(parent.page.node.isConnected).toBe(true); expect(parent.context.isCurrent()).toBe(true);
  expect(parent.disposals).toBe(0); expect(parent.refreshes).toBe(1);
}
async function expectOpeningBlocked(h: Fixture) {
  const attempted = editor(h, { page: { isDirty: () => true, isBusy: () => true } });
  let outcome: any;
  void attempted.open().then((value: unknown) => { outcome = value; }, (error: unknown) => { outcome = error; });
  await tick();
  expect(outcome).toBeInstanceOf(Error); expect(outcome.message).toContain("页面正在切换");
  expect(attempted.context).toBeNull(); expect(attempted.disposals).toBe(0);
  expect(h.overlay()).toBeUndefined();
}

test("feature port opens locally, returns only public references, and never exposes nested setup", async () => {
  const h = await fixture(), parent = await h.mount();
  const draft = h.input("parent-draft", "Unsaved parent"); draft.focus();
  const history = h.history.entries, calls = h.calls.length, e = editor(h), result = e.open();
  await tick(); intact(h, parent); expect(e.refreshes).toBe(1);
  expect(h.location.hash).toBe("#tasks/overview"); expect(h.history.entries).toEqual(history);
  expect(h.byId("parent-draft")).toBe(draft); expect(draft.value).toBe("Unsaved parent");
  expect(e.context.openEditor).toBeUndefined(); expect(() => e.context.navigate("#agents")).toThrow();
  await expect(parent.context.openEditor(e.options)).rejects.toThrow();
  expect(e.actions.complete({ resourceId: "r1", revision: 2, authorizationCode: "secret" })).toBe(false);
  expect(h.overlay()?.open).toBe(true);
  expect(e.actions.complete({ resourceId: "r1", revision: 2 })).toBe(true);
  expect(await result).toEqual({ status: "saved", resource: { resourceId: "r1", revision: 2 } });
  expect(h.overlay()).toBeUndefined(); expect(e.disposals).toBe(1); expect(e.disposedCurrent).toBe(false);
  expect(h.document.activeElement).toBe(draft); expect(h.calls.length).toBe(calls); intact(h, parent);
  const next = editor(h), cancelled = next.open(); await next.actions.cancel();
  expect(await cancelled).toEqual({ status: "cancelled" }); expect(h.history.entries).toEqual(history); intact(h, parent);
});

test("host state queries delegate only to a current active page and become false on close/reset/dispose", async () => {
  const h = await fixture(); await h.mount();
  let live = true, guardLive = true, dirty = false, busy = false, reads = 0;
  const context = { ...h.parent().context, isCurrent: () => live, guard: () => { if (!guardLive) throw new Error("stale"); } };
  const host = h.api.createContextualEditorHost(context, h.root);
  cleanups.push(() => host.dispose());
  for (const query of ["isOpen", "isDirty", "isBusy"]) expect(typeof host[query]).toBe("function");
  const state = () => [host.isOpen(), host.isDirty(), host.isBusy()];
  expect(Object.isFrozen(host)).toBe(true); expect(state()).toEqual([false, false, false]);
  const e = editor(h, { page: { isDirty: () => { reads++; return dirty; }, isBusy: () => { reads++; return busy; } } });
  const result = host.open(e.options); expect(state()).toEqual([true, false, false]);
  dirty = busy = true; expect(state()).toEqual([true, true, true]);
  const before = reads; guardLive = false; expect(state()).toEqual([false, false, false]); expect(reads).toBe(before);
  guardLive = true; live = false; expect(state()).toEqual([false, false, false]); expect(reads).toBe(before);
  live = true; host.reset(); expect(await result).toEqual({ status: "cancelled" }); expect(state()).toEqual([false, false, false]);
  dirty = busy = false; const next = host.open(e.options); await host.close(); await next;
  expect(state()).toEqual([false, false, false]); host.dispose(); expect(state()).toEqual([false, false, false]);
});

test("button leave asks the overlay first, Stay preserves both drafts, then parent guard still runs", async () => {
  const h = await fixture(), parent = await h.mount(), e = editor(h), result = e.open();
  const parentDraft = h.input("parent-draft", "Parent unsaved"), draft = h.input("dependency-draft", "Overlay unsaved"); draft.focus();
  const history = h.history.entries;
  expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(true);
  h.button("首页").click(); await tick(); expect(h.events).toEqual(["overlay-leave"]);
  h.button("继续编辑").click(); await tick();
  expect(h.history.entries).toEqual(history); expect(h.location.hash).toBe("#tasks/overview");
  expect(h.document.activeElement).toBe(draft); expect(draft.value).toBe("Overlay unsaved"); intact(h, parent);
  h.button("首页").click(); await tick(); h.button("放弃并离开").click(); await tick();
  expect(await result).toEqual({ status: "cancelled" }); expect(h.events.slice(-2)).toEqual(["overlay-dispose", "parent-leave"]);
  h.button("继续编辑").click(); await tick(); expect(parentDraft.value).toBe("Parent unsaved"); intact(h, parent);
  h.button("首页").click(); await tick(); h.button("放弃并离开").click(); await tick();
  expect(h.location.hash).toBe("#home"); expect(parent.disposals).toBe(1); expect(parent.disposedCurrent).toBe(false);
});

for (const movement of ["back", "forward", "hash"] as const) test(`${movement} Stay restores the SOURCE history and focus before asking the overlay`, async () => {
  const h = await fixture(); await h.mount();
  if (movement === "forward") { h.button("首页").click(); await tick(); h.history.back(); await tick(); }
  h.events.length = 0;
  const parent = h.parent(), e = editor(h), result = e.open();
  const draft = h.input("dependency-draft", "Keep overlay"); draft.focus();
  const index = h.history.index, original = h.history.entries;
  const previousHash = original[index - 1]!.hash;
  const move = () => movement === "hash" ? h.location.hash = "#home" : h.history[movement]();
  move(); await tick();
  // A manual hash entry acquires its position on first observation, as usual.
  const expected = h.history.entries;
  expect(expected.slice(0, original.length)).toEqual(original);
  expect(expected.length).toBe(original.length + (movement === "hash" ? 1 : 0));
  expect(h.history.index).toBe(index); expect(h.events.at(-1)).toBe("overlay-leave");
  h.button("继续编辑").click(); await tick();
  expect(h.history.entries).toEqual(expected); expect(h.document.activeElement).toBe(draft);
  expect(draft.value).toBe("Keep overlay"); expect(h.events).not.toContain("parent-leave"); intact(h, parent);
  if (movement === "hash") h.history.forward(); else move();
  await tick(); h.button("放弃并离开").click(); await tick();
  expect(await result).toEqual({ status: "cancelled" }); expect(h.location.hash).toBe(movement === "back" ? previousHash : "#home");
  expect(h.history.entries).toEqual(expected); expect(h.events.slice(-3)).toEqual(["overlay-dispose", "parent-leave", "parent-dispose"]);
});

test("clean open overlay does not block navigation or unload, but still closes before its parent", async () => {
  const h = await fixture(), parent = await h.mount(), e = editor(h), result = e.open();
  expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(false);
  h.button("首页").click(); await tick();
  expect(await result).toEqual({ status: "cancelled" }); expect(h.location.hash).toBe("#home");
  expect(h.events).toEqual(["overlay-leave", "overlay-dispose", "parent-leave", "parent-dispose"]);
  expect(parent.disposals).toBe(1);
  await expect(parent.context.openEditor(e.options)).rejects.toMatchObject({ name: "AbortError" });
});

test("even a clean overlay refusal restores the source before its awaited hook, without stranding Back", async () => {
  const h = await fixture(), parent = await h.mount(), gate = deferred<boolean>();
  let sourceIndex: number | undefined, allow = false;
  const e = editor(h, { page: { beforeLeave: () => { sourceIndex = h.history.index; return allow ? Promise.resolve(true) : gate.promise; } } });
  const result = e.open(), history = h.history.entries;
  const draft = h.byId("dependency-draft"); draft.focus();
  h.history.back(); await tick(); expect(sourceIndex).toBe(1); intact(h, parent);
  expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(false);
  gate.resolve(false); await tick();
  expect(h.history.index).toBe(1); expect(h.history.entries).toEqual(history);
  expect(h.document.activeElement).toBe(draft); expect(h.events).toEqual([]); intact(h, parent);
  allow = true; h.history.back(); await tick();
  expect(await result).toEqual({ status: "cancelled" }); expect(h.history.index).toBe(0);
  expect(h.history.entries).toEqual(history); expect(parent.disposals).toBe(1);
});

test("a completed result is still fenced if the account resets before the port resumes", async () => {
  const h = await fixture(); await h.mount(); const e = editor(h), result = e.open();
  expect(e.actions.complete({ resourceId: "finished", revision: 1 })).toBe(true);
  h.resetAccount(); await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(e.disposals).toBe(1); expect(h.root.querySelectorAll("dialog")).toHaveLength(0);
});

test("overlay-only dirty state protects beforeunload without requests", async () => {
  const h = await fixture(); await h.mount(); const e = editor(h), result = e.open();
  h.input("dependency-draft", "Overlay only"); const calls = h.calls.length;
  expect(h.parent().form.isDirty()).toBe(false); expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(true);
  expect(h.calls.length).toBe(calls);
  const closing = e.actions.cancel(); await tick(); h.button("放弃并离开").click(); await closing; await result;
  expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(false);
});

test("busy clean overlay blocks buttons, logout, Back and unload, then releases without remounting", async () => {
  const h = await fixture(), parent = await h.mount(); let busy = true;
  const e = editor(h, { page: { isBusy: () => busy } }), result = e.open(), history = h.history.entries;
  expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(true);
  h.button("首页").click(); await tick(); h.menuButton("退出登录").click(); await tick();
  expect(h.root.textContent).toContain("当前编辑器有进行中的操作");
  h.history.back(); await tick(); expect(h.history.index).toBe(1); expect(h.history.entries).toEqual(history);
  expect(h.calls.some(call => call.path.endsWith("/logout"))).toBe(false); expect(h.events).toEqual([]); intact(h, parent);
  busy = false; h.button("首页").click(); await tick(); await result;
  expect(h.location.hash).toBe("#home"); expect(parent.disposals).toBe(1);
});

test("overlay Save-and-leave waits for delayed Back source restoration before pushing", async () => {
  const h = await fixture(), parent = await h.mount(), gate = deferred<unknown>();
  const previousHash = h.history.entries[h.history.index - 1]!.hash;
  let e: any;
  e = editor(h, { definition: { submit: () => gate.promise, onSaved: () => { e.actions.complete({ resourceId: "saved", revision: 1 }); } } });
  const result = e.open(); h.input("dependency-draft", "Save locally");
  h.button("首页").click(); await tick(); h.button("保存并离开").click(); await tick();
  h.history.pauseGo(); h.history.back(); h.history.flushGo(); await tick();
  expect(h.history.index).toBe(0); expect(h.history.pendingGoCount).toBe(1);
  gate.resolve({}); await tick(); expect(await result).toEqual({ status: "saved", resource: { resourceId: "saved", revision: 1 } });
  expect(h.history.entries.map(entry => entry.hash)).toEqual([previousHash, "#tasks/overview"]); intact(h, parent);
  h.history.flushGo(); await tick();
  expect(h.history.entries.map(entry => entry.hash)).toEqual([previousHash, "#tasks/overview", "#home"]);
  expect(h.history.index).toBe(2); expect(parent.disposals).toBe(1);
});

for (const reset of ["account", "dispose"] as const) test(`${reset} invalidates and disposes overlay BEFORE parent, scrubbing retained secrets without awaiting reads`, async () => {
  const gate = deferred<Response>(); let userId = "first";
  const h = await fixture({ transport: (path) => {
    if (path.endsWith("/session")) return Promise.resolve(Response.json({ operator: false, user: { userId, username: userId, enabled: true } }));
    if (path.endsWith("/login")) return Promise.resolve(Response.json({ userId }));
    if (path === "/fixture-pending") return gate.promise;
    return undefined;
  } });
  const parent = await h.mount(), e = editor(h), result = e.open(), open = parent.context.openEditor;
  const secret = h.input("dependency-secret", "old-authorization-code"), text = h.document.createTextNode("retained-secret");
  e.page.node.append(text); const dialog = h.overlay()!;
  const pending = e.context.request("/fixture-pending").then(() => e.context.notify("obsolete result")).catch((error: Error) => error);
  const calls = h.calls.length;
  if (reset === "account") h.resetAccount(); else h.api.shell.dispose();
  expect(h.events.slice(-2)).toEqual(["overlay-dispose", "parent-dispose"]);
  expect(parent.disposedCurrent).toBe(false); expect(e.disposedCurrent).toBe(false);
  expect(secret.value).toBe(""); expect(text.textContent).toBe(""); expect(dialog.isConnected).toBe(false);
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  await expect(open(e.options)).rejects.toMatchObject({ name: "AbortError" }); expect(h.calls.length).toBe(calls);
  if (reset === "account") { userId = "second"; await h.mount(); h.input("parent-draft", "New principal draft"); }
  const before = h.calls.length, focus = h.document.activeElement;
  gate.resolve(Response.json({ authorizationCode: "old-authorization-code" }));
  expect((await pending).name).toBe("AbortError"); await tick();
  expect(e.actions.complete({ resourceId: "late", revision: 1 })).toBe(false); dialog.dispatch("close"); await tick();
  expect(h.document.activeElement).toBe(focus); expect(h.root.textContent).not.toContain("obsolete result");
  expect(h.root.textContent).not.toContain("old-authorization-code"); expect(h.calls.length).toBe(before);
  expect(e.disposals).toBe(1); expect(parent.disposals).toBe(1);
  if (reset === "account") { expect(h.byId("parent-draft").value).toBe("New principal draft"); expect(h.parent().context.session.user.userId).toBe("second"); }
});

test("account reset during overlay leave cannot resume old navigation or its result in the new principal", async () => {
  const h = await fixture(); await h.mount(); const e = editor(h), result = e.open();
  const draft = h.input("dependency-draft", "Old question"); h.button("首页").click(); await tick();
  const question = h.root.querySelectorAll("dialog").find(node => node !== h.overlay())!;
  h.resetAccount(); await tick(); await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(draft.value).toBe(""); expect(h.root.querySelectorAll("dialog")).toHaveLength(0);
  await h.mount(); question.dispatch("close"); await tick();
  expect(h.location.hash).toBe("#tasks/overview"); expect(h.parent().context.isCurrent()).toBe(true);
});

test("feature factory and contextual port exist only after session readiness", async () => {
  const gate = deferred<Response>();
  const h = await fixture({ hash: "#tasks/overview", stored: { "voxloom.console.auth-mode": "" },
    transport: path => path.endsWith("/session") ? gate.promise : undefined });
  expect(h.parents).toHaveLength(0); expect(h.overlay()).toBeUndefined();
  expect(h.calls.map(call => call.path)).toEqual(["/api/admin/v1/session"]);
  gate.resolve(Response.json({ operator: false, user: { userId: "ready", username: "ready", enabled: true } })); await tick();
  expect(h.parents).toHaveLength(1); expect(typeof h.parent().context.openEditor).toBe("function");
  const e = editor(h), result = e.open(); await e.actions.cancel(); expect(await result).toEqual({ status: "cancelled" });
});

for (const failure of ["throw", "null", "node", "isDirty", "isBusy", "beforeLeave", "refresh", "dispose", "sync-refresh"] as const) {
  test(`feature construction ${failure} invalidates its orphan overlay and offers a guarded sanitized retry`, async () => {
    const h = await fixture(), create = h.api.createFeature, e = editor(h);
    let context: any, result: Promise<unknown> | undefined, secret: any, retainedText: any, attempts = 0;
    h.api.createFeature = (ctx: any) => {
      if (++attempts > 1) return create(ctx);
      context = ctx;
      result = ctx.openEditor(e.options); void result!.catch(() => {});
      secret = h.input("dependency-secret", "orphan-authorization-code");
      retainedText = h.document.createTextNode("orphan-retained-secret"); e.page.node.append(retainedText);
      if (failure === "throw") throw new Error("factory-private-exception");
      if (failure === "null") return null;
      const page = create(ctx);
      if (failure === "sync-refresh") return { ...page, refresh() { throw new Error("refresh-private-exception"); } };
      return { ...page, [failure]: failure === "node" ? {} : undefined };
    };
    await h.login(); h.location.hash = "#overview"; await tick();
    expect(context.isCurrent()).toBe(false);
    expect(e.context.isCurrent()).toBe(false); expect(e.disposedCurrent).toBe(false); expect(e.disposals).toBe(1);
    if (!["throw", "null", "dispose"].includes(failure)) {
      expect(h.events).toEqual(["overlay-dispose", "parent-dispose"]); expect(h.parent().disposedCurrent).toBe(false);
    }
    expect(secret.value).toBe(""); expect(retainedText.textContent).toBe(""); expect(h.overlay()).toBeUndefined();
    expect(h.root.textContent).not.toContain("private-exception"); expect(h.root.textContent).not.toContain("orphan-");
    expect(h.root.textContent).toContain("页面未能加载"); expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(false);
    await expect(result!).rejects.toMatchObject({ name: "AbortError" });
    await expect(context.openEditor(e.options)).rejects.toMatchObject({ name: "AbortError" });
    const retry = h.button("重试"), history = h.history.entries;
    if (failure === "throw") {
      h.button("首页").click(); await tick();
      expect(h.location.hash).toBe("#home"); retry.click(); await tick(); expect(attempts).toBe(1);
      await expect(context.openEditor(e.options)).rejects.toMatchObject({ name: "AbortError" });
    } else {
      retry.click(); await tick(); expect(attempts).toBe(2); expect(h.history.entries).toEqual(history);
      expect(h.parent().context.isCurrent()).toBe(true); expect(h.root.textContent).not.toContain("页面未能加载");
      retry.click(); await tick(); expect(attempts).toBe(2);
      h.button("首页").click(); await tick(); expect(h.location.hash).toBe("#home");
    }
    expect(h.overlay()).toBeUndefined(); expect(h.root.querySelectorAll("dialog")).toHaveLength(0);
    expect(h.calls.every(call => call.init.method === "GET" || call.path.endsWith("/login"))).toBe(true);
  });
}

for (const movement of ["button", "back"] as const) {
  for (const allowed of [false, true]) test(`${movement} rejects new dirty/busy setup throughout deferred parent leave (allowed=${allowed})`, async () => {
    const h = await fixture(), parent = await h.mount(), gate = deferred<boolean>();
    const draft = h.input("parent-draft", "Protected parent"); draft.focus();
    let leaves = 0;
    parent.page.beforeLeave = () => { leaves++; return gate.promise; };
    const history = h.history.entries, calls = h.calls.length;
    const previousHash = history[h.history.index - 1]!.hash;
    if (movement === "button") h.button("首页").click(); else h.history.back();
    await tick(); expect(leaves).toBe(1); expect(h.history.index).toBe(1);
    await expectOpeningBlocked(h);
    // Same-route navigation is a no-op, not permission to unlock this leave.
    parent.context.navigate("#tasks/overview"); await tick(); await expectOpeningBlocked(h);
    expect(h.history.entries).toEqual(history); expect(draft.value).toBe("Protected parent");
    expect(h.document.activeElement).toBe(draft); expect(h.calls.length).toBe(calls); intact(h, parent);
    gate.resolve(allowed); await tick();
    if (allowed) {
      expect(h.location.hash).toBe(movement === "button" ? "#home" : previousHash); expect(parent.disposals).toBe(1);
    } else {
      expect(h.history.entries).toEqual(history); expect(h.history.index).toBe(1); intact(h, parent);
      const next = editor(h), result = next.open(); await next.actions.cancel();
      expect(await result).toEqual({ status: "cancelled" }); intact(h, parent);
    }
  });

  test(`${movement} fences an old overlay result's chained setup before checking parent leave`, async () => {
    const h = await fixture(), parent = await h.mount(), gate = deferred<boolean>();
    h.input("parent-draft", "Protected parent"); parent.page.beforeLeave = () => gate.promise;
    const first = editor(h), second = editor(h, { page: { isDirty: () => true, isBusy: () => true } });
    const result = first.open(); let outcome: any;
    void result.then(() => parent.context.openEditor(second.options)).then((value: unknown) => { outcome = value; }, (error: unknown) => { outcome = error; });
    if (movement === "button") h.button("首页").click(); else h.history.back();
    await tick();
    expect(await result).toEqual({ status: "cancelled" }); expect(first.disposals).toBe(1);
    expect(outcome).toBeInstanceOf(Error); expect(outcome.message).toContain("页面正在切换");
    expect(second.context).toBeNull(); expect(h.overlay()).toBeUndefined(); intact(h, parent);
    gate.resolve(false); await tick();
    const next = editor(h), nextResult = next.open(); await next.actions.cancel();
    expect(await nextResult).toEqual({ status: "cancelled" }); intact(h, parent);
  });

  test(`${movement} old-account leave completion cannot unlock the new feature's pending leave`, async () => {
    const h = await fixture(), old = await h.mount(), oldGate = deferred<boolean>();
    h.input("parent-draft", "Old principal"); old.page.beforeLeave = () => oldGate.promise;
    if (movement === "button") h.button("首页").click(); else h.history.back();
    await tick(); h.resetAccount(); await h.mount();
    const parent = h.parent(); expect(parent).not.toBe(old);
    // A pending old transaction must not block a fresh feature's port either.
    const fresh = editor(h), freshResult = fresh.open(); await fresh.actions.cancel(); await freshResult;
    const newGate = deferred<boolean>(); h.input("parent-draft", "New principal");
    parent.page.beforeLeave = () => newGate.promise;
    if (movement === "button") h.button("首页").click(); else h.history.back();
    await tick(); await expectOpeningBlocked(h);
    oldGate.resolve(true); await tick(); await expectOpeningBlocked(h);
    expect(h.location.hash).toBe("#tasks/overview"); expect(h.byId("parent-draft").value).toBe("New principal"); intact(h, parent);
    newGate.resolve(false); await tick();
    const next = editor(h), result = next.open(); await next.actions.cancel();
    expect(await result).toEqual({ status: "cancelled" }); intact(h, parent);
  });
}

test("overlapping same-feature leaves remain locked until every pending leave has settled", async () => {
  const h = await fixture(), parent = await h.mount(), first = deferred<boolean>(), second = deferred<boolean>();
  h.input("parent-draft", "Overlapping leaves"); let leaves = 0;
  parent.page.beforeLeave = () => ++leaves === 1 ? first.promise : second.promise;
  h.button("首页").click(); await tick(); h.menuButton("我的账号").click(); await tick(); expect(leaves).toBe(2);
  first.resolve(false); await tick(); await expectOpeningBlocked(h); intact(h, parent);
  second.resolve(false); await tick();
  const next = editor(h), result = next.open(); await next.actions.cancel();
  expect(await result).toEqual({ status: "cancelled" }); expect(h.location.hash).toBe("#tasks/overview"); intact(h, parent);
});

test("same-hash navigation without a leave transaction keeps setup available", async () => {
  const h = await fixture(), parent = await h.mount(), history = h.history.entries;
  parent.context.navigate("#tasks/overview"); await tick(); expect(h.events).toEqual([]);
  const e = editor(h), result = e.open(); await e.actions.cancel(); expect(await result).toEqual({ status: "cancelled" });
  expect(h.history.entries).toEqual(history); intact(h, parent);
});

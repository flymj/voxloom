import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createPlatformKnowledgePage } from "../../src/admin/console/client/features/knowledge/platform.ts";
import { openKnowledgeProvisionEditor, type KnowledgeProvisionEditorHost } from "../../src/admin/console/client/features/knowledge/provision-editor.ts";
import { createFeatureForm, type FeatureFormDefinition } from "../../src/admin/console/client/ui/feature-form.ts";

const accountId = "11111111-1111-4111-8111-111111111111";
const disabledAccountId = "33333333-3333-4333-8333-333333333333";
const flush = async () => { for (let index = 0; index < 60; index++) await Promise.resolve(); };

test("native select options, required validity and recovery survive a real source remount", async () => {
  const window = new Window({ url: "http://console.test/" });
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const oldDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "window", { configurable: true, value: window });
  Object.defineProperty(globalThis, "document", { configurable: true, value: window.document });
  const state = {
    revision: 9,
    providers: [], channels: [],
    knowledge: [{ knowledgeId: "k1", label: "既有供给", source: { kind: "platform" }, kbIds: ["kb-existing"], groupIds: [], distributedAccounts: 0 }],
  };
  const calls: Array<{ path: string; options?: any }> = [];
  let alive = true, failUnknown = true;
  const context: any = {
    session: { operator: true, user: null },
    isCurrent: () => alive,
    guard: () => { if (!alive) throw new window.DOMException("stale", "AbortError"); },
    dialogs: { ask: async () => "yes" },
    notify: () => {}, navigate: () => {},
    request: async (path: string, options?: any) => {
      calls.push({ path, options });
      if (options?.method === "PUT" && failUnknown) {
        failUnknown = false;
        throw new Error("network outcome unknown");
      }
      if (path === "/provisions") return state;
      if (path === "/users") return [
        { userId: accountId, username: "enabled", displayName: "启用账号", enabled: true },
        { userId: disabledAccountId, username: "disabled", displayName: "停用账号", enabled: false },
      ];
      if (path === "/groups") return [{ groupId: "g1", name: "研发" }];
      if (path === "/knowledge/visible") return { kbs: [], sources: [] };
      if (path === "/knowledge/catalog?source=platform") return { kbs: [{ kbId: "kb-platform", name: "平台库", queryable: true, docs: 1 }], sharing: { available: true } };
      if (path === `/knowledge/catalog?source=account&accountId=${accountId}`) return { kbs: [{ kbId: "kb-account", name: "账号库", queryable: true, docs: 1 }], sharing: { available: true } };
      throw new Error("unexpected request " + path);
    },
  };
  const page = createPlatformKnowledgePage(context);
  window.document.body.append(page.node);
  const button = (label: string): HTMLButtonElement => {
    const found = Array.from(window.document.querySelectorAll("button")).find(node => node.textContent === label && !node.hidden);
    if (!found) throw new Error("Missing native button " + label);
    return found as HTMLButtonElement;
  };
  const byId = <T extends HTMLElement = HTMLElement>(id: string): T => {
    const found = window.document.getElementById(id);
    if (!found) throw new Error("Missing native control " + id);
    return found as T;
  };
  try {
    await page.refresh(); await flush();
    button("新增知识库供给").click(); await flush();
    const initialForm = byId<HTMLFormElement>("provision-knowledge");
    expect(initialForm.reportValidity()).toBe(false);
    expect(byId<HTMLInputElement>("provision-knowledge-knowledgeId").validity.valueMissing).toBe(true);
    const initialSource = byId<HTMLSelectElement>("provision-knowledge-source");
    const disabledOption = Array.from(initialSource.options).find((option: any) => option.value === `account:${disabledAccountId}`)!;
    expect((disabledOption as any).disabled).toBe(true);
    expect(initialSource.options[0]!.disabled).toBe(false);

    byId<HTMLInputElement>("provision-knowledge-knowledgeId").value = "native-remount";
    const label = byId<HTMLInputElement>("provision-knowledge-label");
    label.value = "原生 remount 草稿";
    label.dispatchEvent(new window.Event("input", { bubbles: true }));
    const kb = byId<HTMLInputElement>("provision-knowledge-kb:kb-platform");
    kb.checked = true; kb.dispatchEvent(new window.Event("change", { bubbles: true }));
    expect(initialForm.reportValidity()).toBe(true);
    button("保存").click(); await flush();
    expect(calls.filter(call => call.options?.method === "PUT")).toHaveLength(1);

    initialSource.value = `account:${accountId}`;
    initialSource.dispatchEvent(new window.Event("change", { bubbles: true }));
    await flush();
    const remountedForm = byId<HTMLFormElement>("provision-knowledge");
    expect(remountedForm).not.toBe(initialForm);
    expect(remountedForm.reportValidity()).toBe(true);
    expect(byId<HTMLInputElement>("provision-knowledge-label").value).toBe("原生 remount 草稿");
    expect(byId<HTMLSelectElement>("provision-knowledge-source").value).toBe(`account:${accountId}`);
    expect((Array.from(byId<HTMLSelectElement>("provision-knowledge-source").options).find((option: any) => option.value === `account:${disabledAccountId}`) as any).disabled).toBe(true);
    expect(byId<HTMLInputElement>("provision-knowledge-kb:kb-account").checked).toBe(false);
    expect(remountedForm.textContent).toContain("读取最新状态");
    button("读取最新状态").click(); await flush();
    expect(byId<HTMLInputElement>("provision-knowledge-label").value).toBe("原生 remount 草稿");
    expect(remountedForm.textContent).toContain("草稿已保留");
    expect(calls.filter(call => call.options?.method === "PUT")).toHaveLength(1);
  } finally {
    alive = false;
    page.dispose();
    await window.happyDOM.close();
    if (oldWindow) Object.defineProperty(globalThis, "window", oldWindow); else delete (globalThis as any).window;
    if (oldDocument) Object.defineProperty(globalThis, "document", oldDocument); else delete (globalThis as any).document;
  }
});

test("the shared editor rejects every invalid CAS revision before host.write", async () => {
  const window = new Window({ url: "http://console.test/" });
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const oldDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "window", { configurable: true, value: window });
  Object.defineProperty(globalThis, "document", { configurable: true, value: window.document });
  let revision: unknown = 9, writes = 0;
  let form: ReturnType<typeof createFeatureForm> | undefined;
  const context: any = {
    session: { operator: true, user: null }, isCurrent: () => true, guard: () => {},
    dialogs: { ask: async () => "yes" }, notify: () => {}, navigate: () => {},
    request: async (path: string) => {
      if (path === "/knowledge/catalog?source=platform") return { kbs: [{ kbId: "kb-platform", name: "平台库", queryable: true, docs: 1 }], sharing: { available: true } };
      throw new Error("unexpected request " + path);
    },
  };
  const host: KnowledgeProvisionEditorHost = {
    epoch: 1, users: [], groups: [],
    revision: () => revision as number,
    find: () => undefined,
    guard: () => {}, clear: () => {}, setLoading: () => {},
    open(definition: FeatureFormDefinition) {
      form = createFeatureForm(context, definition);
      window.document.body.append(form.node);
      return form;
    },
    reload: async () => {},
    write: async () => { writes++; return {}; },
  };
  try {
    await openKnowledgeProvisionEditor(context, host);
    if (!form) throw new Error("editor did not open");
    const byId = <T extends HTMLElement = HTMLElement>(id: string): T => window.document.getElementById(id) as T;
    byId<HTMLInputElement>("provision-knowledge-knowledgeId").value = "invalid-cas";
    byId<HTMLInputElement>("provision-knowledge-label").value = "非法修订";
    const kb = byId<HTMLInputElement>("provision-knowledge-kb:kb-platform");
    kb.checked = true; kb.dispatchEvent(new window.Event("change", { bubbles: true }));
    for (const invalid of [0, -1, "9", undefined]) {
      revision = invalid;
      expect(await form.save(), String(invalid)).toBe(false);
      expect(writes).toBe(0);
      expect(form.node.textContent).toContain("有效修订");
    }
  } finally {
    form?.dispose();
    await window.happyDOM.close();
    if (oldWindow) Object.defineProperty(globalThis, "window", oldWindow); else delete (globalThis as any).window;
    if (oldDocument) Object.defineProperty(globalThis, "document", oldDocument); else delete (globalThis as any).document;
  }
});

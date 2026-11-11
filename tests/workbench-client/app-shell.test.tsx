import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import type { Root } from "react-dom/client";

import { click, createWorkbenchDom, type WorkbenchDom } from "../helpers/workbench-dom.ts";

const SKIN_KEY = "voxloom.workbench.skin";
const GLOBALS = ["history", "location", "getComputedStyle", "HTMLInputElement", "HTMLFormElement", "FormData", "InputEvent", "FocusEvent", "CompositionEvent", "MutationObserver", "window", "document", "navigator", "localStorage", "matchMedia", "HTMLElement", "Node", "Element", "Event", "MouseEvent", "KeyboardEvent", "IS_REACT_ACT_ENVIRONMENT"] as const;

let dom: WorkbenchDom;
const saved = new Map<string, PropertyDescriptor | undefined>();

beforeAll(() => {
  dom = createWorkbenchDom();
  const window = dom.window as unknown as Record<string, unknown>;
  const values: Record<string, unknown> = {
    window: dom.window,
    document: dom.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    matchMedia: dom.window.matchMedia.bind(dom.window),
    history: dom.window.history,
    location: dom.window.location,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    HTMLInputElement: window["HTMLInputElement"],
    HTMLFormElement: window["HTMLFormElement"],
    FormData: window["FormData"],
    InputEvent: window["InputEvent"],
    FocusEvent: window["FocusEvent"],
    CompositionEvent: window["CompositionEvent"],
    MutationObserver: window["MutationObserver"],
    HTMLElement: window["HTMLElement"],
    Node: window["Node"],
    Element: window["Element"],
    Event: window["Event"],
    MouseEvent: window["MouseEvent"],
    KeyboardEvent: window["KeyboardEvent"],
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const name of GLOBALS) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value: values[name], configurable: true, writable: true });
  }
});

afterAll(async () => {
  for (const name of GLOBALS) {
    const original = saved.get(name);
    if (original) Object.defineProperty(globalThis, name, original);
    else delete (globalThis as Record<string, unknown>)[name];
  }
  await dom.destroy();
});

let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  dom.document.body.innerHTML = "";
  dom.window.localStorage.clear();
  delete dom.document.documentElement.dataset["skin"];
});

async function mountApp(): Promise<void> {
  const { createRoot } = await import("react-dom/client");
  const { App } = await import("../../src/channels/workbench/client/shell/App.tsx");
  const { createWorkbenchRuntime } = await import("../../src/channels/workbench/client/state/StoreProvider.tsx");
  const { createWorkbenchStore } = await import("../../src/channels/workbench/client/state/store.ts");
  const runtime = createWorkbenchRuntime(createWorkbenchStore(), { fetch: (async () => Response.json({ connectionId: "c", user: { userId: "u", username: "u", displayName: "U", enabled: true }, operator: false, agents: [], teams: [] })) as unknown as typeof fetch });
  const host = dom.document.createElement("div");
  host.id = "root";
  dom.document.body.append(host);
  root = createRoot(host as unknown as HTMLElement);
  await act(async () => { root!.render(<App runtime={runtime} />); await new Promise((resolve) => setTimeout(resolve, 0)); });
}

describe("workbench client shell", () => {
  test("renders both panes with the conversation title as the page heading", async () => {
    const { setLocale } = await import("../../src/channels/workbench/client/omb/lib/i18n.ts");
    setLocale("zh-CN");
    await mountApp();
    expect(dom.document.querySelector("h1")?.textContent).toBe("选择一个 Agent");
    expect(dom.document.querySelector("aside")?.getAttribute("aria-label")).toBe("会话列表");
    expect(dom.document.querySelector("main")?.getAttribute("aria-label")).toBe("对话");
    expect(dom.document.querySelector("svg")).not.toBeNull();
  });

  test("the skin picker paints and persists the chosen skin", async () => {
    await mountApp();
    act(() => click(dom, dom.document.querySelector('button[aria-label="帐号菜单"]')!));
    const option = (id: string) => dom.document.querySelector(`[data-skin-option="${id}"]`)!;
    act(() => click(dom, option("daylight")));
    expect(dom.document.documentElement.dataset["skin"]).toBe("daylight");
    expect(dom.window.localStorage.getItem(SKIN_KEY)).toBe("daylight");
    expect(option("daylight").getAttribute("aria-pressed")).toBe("true");
    act(() => click(dom, option("midnight")));
    expect(dom.document.documentElement.dataset["skin"]).toBe("midnight");
    expect(dom.window.localStorage.getItem(SKIN_KEY)).toBe("midnight");
    expect(option("daylight").getAttribute("aria-pressed")).toBe("false");
  });

  test("initSkin paints the stored choice and falls back to the system skin", async () => {
    const { initSkin } = await import("../../src/channels/workbench/client/omb/lib/skins.ts");
    dom.window.localStorage.setItem(SKIN_KEY, "pop");
    expect(initSkin()).toBe("pop");
    expect(dom.document.documentElement.dataset["skin"]).toBe("pop");
    dom.window.localStorage.setItem(SKIN_KEY, "no-such-skin");
    expect(initSkin()).toBe("system");
    expect(["midnight", "daylight"]).toContain(dom.document.documentElement.dataset["skin"]!);
  });
});

describe("workbench client i18n", () => {
  test("zh by default, en when the browser language is English", async () => {
    const { t, setLocale, activeLocale } = await import("../../src/channels/workbench/client/omb/lib/i18n.ts");
    expect(activeLocale()).toBe("zh");
    expect(setLocale(undefined)).toBe("zh");
    expect(t("wb.skin.title")).toBe("外观");
    expect(setLocale("en-US")).toBe("en");
    expect(t("wb.skin.title")).toBe("Appearance");
    expect(dom.document.documentElement.lang).toBe("en");
    expect(setLocale("zh-CN")).toBe("zh");
    expect(dom.document.documentElement.lang).toBe("zh-CN");
    expect(t("skins.tagline.midnight")).toContain("深色");
  });

  test("both packs cover the same keys and no brand words", async () => {
    const [ombEn, ombZh, wbEn, wbZh] = await Promise.all([
      import("../../src/channels/workbench/client/omb/locales/en.json"),
      import("../../src/channels/workbench/client/omb/locales/zh.json"),
      import("../../src/channels/workbench/client/locales/en.json"),
      import("../../src/channels/workbench/client/locales/zh.json"),
    ]);
    expect(Object.keys(ombZh.default).sort()).toEqual(Object.keys(ombEn.default).sort());
    expect(Object.keys(wbZh.default).sort()).toEqual(Object.keys(wbEn.default).sort());
    for (const key of Object.keys(wbEn.default)) expect(key.startsWith("wb.")).toBe(true);
    expect(JSON.stringify([ombEn, ombZh])).not.toMatch(/maus/i);
  });
});

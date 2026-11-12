import { describe, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";

import { Toast, TOAST_MS } from "../../src/channels/workbench/client/shell/Toast.tsx";
import { click } from "../helpers/workbench-dom.ts";
import { mockFetch, useClientDom, waitFor, type HElement, type HForm, type HInput } from "../helpers/workbench-client-app.tsx";
import { directAgent, roomEntry, sessionOf, TEAM_AGENTS, teamEntry, threadOf } from "../helpers/workbench-client-fixtures.ts";
import type { SessionResponse } from "../../src/channels/workbench/client/transport/types.ts";

const app = useClientDom();
const $ = (selector: string) => app.dom().document.querySelector(selector) as HElement | null;
const toggle = () => $('button[aria-controls="workbench-rail"]')!;
const press = (key: string) => act(() => { app.dom().document.body.dispatchEvent(new (app.dom().window.KeyboardEvent)("keydown", { key, bubbles: true, cancelable: true })); });

async function mountSession(session: SessionResponse = sessionOf([directAgent("a", "甲"), directAgent("b", "乙")])) {
  const recorded = mockFetch((call) => (call.path.endsWith("/session") ? Response.json(session) : Response.json(threadOf((call.body as { agentId: string }).agentId))));
  const runtime = await app.mount(recorded.fetch);
  return { ...runtime, calls: recorded.calls };
}

describe("drawer", () => {
  test("the toggle opens and closes the rail; the backdrop and Escape close it", async () => {
    const { store } = await mountSession();
    const rail = $("aside")!;
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(rail.getAttribute("data-drawer-open")).toBe("false");
    expect($("[data-rail-backdrop]")).toBeNull();
    act(() => click(app.dom(), toggle()));
    expect(store.getState().rail.drawerOpen).toBe(true);
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(rail.getAttribute("data-drawer-open")).toBe("true");
    act(() => click(app.dom(), $("[data-rail-backdrop]")!));
    expect(store.getState().rail.drawerOpen).toBe(false);
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect($("[data-rail-backdrop]")).toBeNull();
    act(() => click(app.dom(), toggle()));
    press("Escape");
    expect(store.getState().rail.drawerOpen).toBe(false);
    expect($("[data-rail-backdrop]")).toBeNull();
  });

  test("choosing a conversation closes the drawer", async () => {
    const { store } = await mountSession();
    act(() => click(app.dom(), toggle()));
    act(() => click(app.dom(), $('[data-agent="a"]')!));
    await app.settle();
    expect(store.getState().rail.drawerOpen).toBe(false);
    expect(store.getState().activeAgentId).toBe("a");
  });

  test("the rail is hidden below the breakpoint unless the drawer is open, with no transform to disturb text input", async () => {
    await mountSession();
    const classes = $("aside")!.getAttribute("class")!;
    expect(classes).toContain("max-[720px]:hidden");
    expect(classes).toContain("max-[720px]:data-[drawer-open=true]:flex");
    expect(classes).not.toMatch(/translate|transform/);
  });

  test("signing out closes the drawer", async () => {
    const { store } = await mountSession();
    act(() => click(app.dom(), toggle()));
    act(() => store.dispatch({ type: "session/cleared" }));
    await app.settle();
    expect(store.getState().rail.drawerOpen).toBe(false);
  });
});

describe("stage", () => {
  test("nothing selected: the prompt to pick; a plain Agent: its name and its own first-message copy", async () => {
    await mountSession(sessionOf([directAgent("a", "甲")], { }));
    await app.settle();
    // one Agent is opened at once
    expect($("main h1")!.textContent).toBe("甲");
    expect($("main")!.textContent).toContain("给 甲 发一条消息。");
  });

  test("with several Agents nothing is open at first", async () => {
    await mountSession();
    expect($("main h1")!.textContent).toBe("选择一个 Agent");
    expect($("main")!.textContent).toContain("从左侧选择一个 Agent，开始对话。通过管理控制台管理模型、Agents、渠道与知识库。");
  });

  test("room and team wording", async () => {
    const { context } = await mountSession(sessionOf([...TEAM_AGENTS, roomEntry("room:r", "周会", null)], { teams: [teamEntry()] }));
    const { openAgent } = await import("../../src/channels/workbench/client/state/actions.ts");
    await act(async () => { await openAgent(context, "room:r", null); });
    expect($("main h1")!.textContent).toBe("讨论 · 周会");
    expect($("main")!.textContent).toContain("与群成员一起讨论，@Agent 时由它回复。");
    await act(async () => { await openAgent(context, "lead", "t1"); });
    expect($("main h1")!.textContent).toBe("团队 · 产品组");
    expect($("main")!.textContent).toContain("给 幕僚长 发一条消息。");
    expect($("main")!.textContent).not.toContain("转交");
    expect($("main header svg")).not.toBeNull();
  });
});

describe("toast", () => {
  test("a live region that shows the message and clears after the timeout", async () => {
    expect(TOAST_MS).toBe(4000);
    const dismissed: number[] = [];
    const host = app.dom().document.createElement("div");
    app.dom().document.body.append(host);
    const root = createRoot(host as unknown as HTMLElement);
    act(() => root.render(<Toast toast={null} onDismiss={() => {}} />));
    expect(host.querySelector('[role="status"]')).not.toBeNull();
    expect(host.querySelector('[role="status"]')!.textContent).toBe("");
    act(() => root.render(<Toast toast={{ id: 1, text: "出错了" }} onDismiss={(id) => dismissed.push(id)} durationMs={15} />));
    expect(host.querySelector('[role="status"]')!.textContent).toBe("出错了");
    await waitFor(() => dismissed.length > 0, "the toast to be dismissed");
    expect(dismissed).toEqual([1]);
    act(() => root.unmount());
  });

  test("a new message restarts the timer instead of inheriting the old one", async () => {
    // The toast's timers are held by hand, so which one is still armed does not depend on how fast this machine runs.
    const MS = 4321;
    const armed: Array<{ fn: () => void; cancelled: boolean }> = [];
    const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
    const spies = [
      spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
        if (ms !== MS) return realSet(fn, ms, ...rest);
        const timer = { fn, cancelled: false };
        armed.push(timer);
        return timer as never;
      }) as never),
      spyOn(globalThis, "clearTimeout").mockImplementation(((handle: unknown) => {
        if (handle && typeof handle === "object" && "cancelled" in handle) (handle as { cancelled: boolean }).cancelled = true;
        else realClear(handle as never);
      }) as never),
    ];
    const dismissed: number[] = [];
    const host = app.dom().document.createElement("div");
    app.dom().document.body.append(host);
    const root = createRoot(host as unknown as HTMLElement);
    try {
      act(() => root.render(<Toast toast={{ id: 1, text: "a" }} onDismiss={(id) => dismissed.push(id)} durationMs={MS} />));
      act(() => root.render(<Toast toast={{ id: 2, text: "b" }} onDismiss={(id) => dismissed.push(id)} durationMs={MS} />));
      expect(armed.map((timer) => timer.cancelled)).toEqual([true, false]);
      for (const timer of armed.filter((t) => !t.cancelled)) act(() => timer.fn());
      expect(dismissed).toEqual([2]);
    } finally {
      for (const spy of spies) spy.mockRestore();
      act(() => root.unmount());
    }
  });

  test("the store raises the toast the shell shows and a dismissal clears it", async () => {
    const { store } = await mountSession();
    act(() => store.dispatch({ type: "toast/show", text: "请求失败" }));
    expect($('[role="status"]:not(.sr-only)')!.textContent).toBe("请求失败");
    act(() => store.dispatch({ type: "toast/dismiss", id: store.getState().toast!.id }));
    expect($('[role="status"]:not(.sr-only)')!.textContent).toBe("");
  });
});

describe("text input ancestors", () => {
  const forbidden = /(^|\s)(?:-?translate-|transform|filter|blur-|will-change|contain-|backdrop-|scale-|rotate-)/;
  function ancestorClasses(node: HElement): string[] {
    const found: string[] = [];
    for (let current: HElement | null = node.parentElement as HElement | null; current; current = current.parentElement as HElement | null) found.push(current.getAttribute("class") ?? "");
    return found;
  }

  test("neither the search box nor the login fields sit under a transform, filter, containment or will-change", async () => {
    await mountSession();
    const search = $("input[type=search]")!;
    for (const classes of ancestorClasses(search)) expect(classes).not.toMatch(forbidden);
  });

  test("the login card has none either", async () => {
    await app.mount(mockFetch(() => Response.json({}, { status: 401 })).fetch);
    for (const classes of ancestorClasses($('input[name="username"]')!)) expect(classes).not.toMatch(forbidden);
  });
});

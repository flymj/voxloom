import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";

import { openPanels, stubHeaderLayout, type Panels, focused } from "../helpers/workbench-client-panels.tsx";
import { useClientDom } from "../helpers/workbench-client-app.tsx";

const app = useClientDom();
let restore: (() => void) | null = null;
afterEach(() => { restore?.(); restore = null; });

const SHARES = (call: { path: string }) => (call.path.endsWith("/shares/a") ? Response.json({ groupIds: [], pluginIds: [], groups: [], accounts: [] }) : undefined);
const more = (o: Panels) => o.$("[data-stage-more]");
const inline = (o: Panels) => o.$$("[data-action-key]").map((node) => node.dataset["actionKey"]);
const menu = (o: Panels) => o.$$('[role="menu"] [role^="menuitem"]').map((node) => node.textContent);
const layout = (width: number, button = 100) => {
  const slot = { width };
  restore = stubHeaderLayout(app, slot, button);
  return slot;
};
const open = () => openPanels(app, { session: { sharingAvailable: true }, routes: [SHARES] });

describe("the actions of the header", () => {
  test("with room for all of them they are buttons and there is no more menu", async () => {
    layout(400);
    const o = await open();
    expect(inline(o)).toEqual(["task-mode", "loops", "share"]);
    expect(more(o)).toBeNull();
  });

  test("with no layout at all (width 0) every action stays in the header", async () => {
    const o = await open();
    expect(inline(o)).toEqual(["task-mode", "loops", "share"]);
    expect(more(o)).toBeNull();
  });

  test("the last actions move into the menu first and the order is kept", async () => {
    layout(150);
    const o = await open();
    expect(inline(o)).toEqual(["task-mode"]);
    expect(more(o)).not.toBeNull();
    await o.click(more(o));
    expect(menu(o)).toEqual(["持续任务", "组内共享"]);
  });

  test("when not even one fits, only the more button remains", async () => {
    layout(60);
    const o = await open();
    expect(inline(o)).toEqual([]);
    await o.click(more(o));
    expect(menu(o)).toEqual(["私有任务：开", "持续任务", "组内共享"]);
  });

  test("a resize brings them back and sends them away again", async () => {
    const slot = layout(60);
    const o = await open();
    expect(inline(o)).toEqual([]);
    slot.width = 400;
    act(() => { app.dom().window.dispatchEvent(new (app.dom().window.Event)("resize")); });
    expect(inline(o)).toEqual(["task-mode", "loops", "share"]);
    slot.width = 250;
    act(() => { app.dom().window.dispatchEvent(new (app.dom().window.Event)("resize")); });
    expect(inline(o)).toEqual(["task-mode", "loops"]);
    expect(more(o)).not.toBeNull();
  });

  test("a rooms's roster action lands last, after the others", async () => {
    layout(150);
    const { roomEntry } = await import("../helpers/workbench-client-fixtures.ts");
    const o = await openPanels(app, { agents: [roomEntry("room:r", "周会", null)], session: { sharingAvailable: true } });
    expect(inline(o)).toEqual(["loops"]);
    await o.click(more(o));
    expect(menu(o)).toEqual(["群成员"]);
  });
});

describe("the more menu", () => {
  test("is a button with aria-haspopup, aria-expanded and a label", async () => {
    layout(60);
    const o = await open();
    const button = more(o)!;
    expect(button.getAttribute("aria-label")).toBe("更多");
    expect(button.getAttribute("aria-haspopup")).toBe("menu");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    await o.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(o.$('[role="menu"]')!.getAttribute("aria-label")).toBe("更多");
  });

  test("a switch keeps its state in the menu, and choosing a row runs it and closes the menu", async () => {
    layout(60);
    const o = await open();
    await o.click(more(o));
    const task = o.byText('[role="menuitemcheckbox"]', "私有任务：开")!;
    expect(task.getAttribute("aria-checked")).toBe("true");
    const loops = o.byText('[role^="menuitem"]', "持续任务")!;
    expect(loops.getAttribute("aria-checked")).toBe("false");
    await o.click(loops);
    expect(more(o)!.getAttribute("aria-expanded")).toBe("false");
    expect(o.$("[data-loop-panel]")).not.toBeNull();
    await o.click(more(o));
    expect(o.byText('[role^="menuitem"]', "持续任务")!.getAttribute("aria-checked")).toBe("true");
  });

  test("Escape closes it and the focus returns to the button", async () => {
    layout(60);
    const o = await open();
    await o.click(more(o));
    o.press(o.$('[role="menu"]')!, "Escape");
    await app.settle();
    expect(more(o)!.getAttribute("aria-expanded")).toBe("false");
    expect(focused(app)).toBe(more(o));
  });

  test("an outside press closes it", async () => {
    layout(60);
    const o = await open();
    await o.click(more(o));
    act(() => { o.$("main h1")!.dispatchEvent(new (app.dom().window.Event)("pointerdown", { bubbles: true })); });
    expect(more(o)!.getAttribute("aria-expanded")).toBe("false");
  });

  test("arrows, Home and End walk the rows; ArrowDown on the closed button opens it on the first row", async () => {
    layout(60);
    const o = await open();
    more(o)!.focus();
    o.press(more(o)!, "ArrowDown");
    await app.settle();
    const rows = o.$$('[role^="menuitem"]');
    expect(rows).toHaveLength(3);
    expect(focused(app)).toBe(rows[0]);
    o.press(rows[0]!, "ArrowDown");
    expect(focused(app)).toBe(rows[1]);
    o.press(rows[1]!, "End");
    expect(focused(app)).toBe(rows[2]);
    o.press(rows[2]!, "ArrowDown");
    expect(focused(app)).toBe(rows[0]);
    o.press(rows[0]!, "ArrowUp");
    expect(focused(app)).toBe(rows[2]);
    o.press(rows[2]!, "Home");
    expect(focused(app)).toBe(rows[0]);
  });

  test("a dialog opened from the menu hands the focus back to the more button when it closes", async () => {
    layout(60);
    const o = await open();
    await o.click(more(o));
    await o.click(o.byText('[role^="menuitem"]', "组内共享"));
    expect(o.$('[role="dialog"] h2')!.textContent).toBe("共享 甲");
    o.press(o.$('[role="dialog"]')!, "Escape");
    await app.settle();
    expect(o.$('[role="dialog"] h2')).toBeNull();
    expect(focused(app)).toBe(more(o));
  });

  test("a disabled row cannot be chosen: the switch waits while its change is on its way", async () => {
    layout(60);
    let release!: (response: Response) => void;
    const o = await openPanels(app, { session: { sharingAvailable: true }, routes: [(call) => (call.path.endsWith("/task-mode") ? new Promise<Response>((resolve) => { release = resolve; }) : undefined)] });
    await o.click(more(o));
    await o.click(o.byText('[role="menuitemcheckbox"]', "私有任务：开"));
    await o.click(more(o));
    expect((o.byText('[role="menuitemcheckbox"]', "私有任务：开") as unknown as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { release(Response.json({ taskMode: "conversation", installationRevision: 4 })); });
    await app.settle();
    expect(o.byText('[role="menuitemcheckbox"]', "私有任务：关")).not.toBeNull();
  });
});

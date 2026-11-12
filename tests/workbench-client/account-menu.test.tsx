import { describe, expect, test } from "bun:test";

import { WORKBENCH_APP_CSS } from "../../src/channels/workbench/client/generated.ts";
import { openPanels, focused } from "../helpers/workbench-client-panels.tsx";
import { useClientDom } from "../helpers/workbench-client-app.tsx";

const app = useClientDom();
const trigger = (o: Awaited<ReturnType<typeof openPanels>>) => o.$('button[aria-label="帐号菜单"]')!;

describe("the account menu", () => {
  test("a labelled menu button; the menu shows the display name, the Console link and sign-out as menu items", async () => {
    const o = await openPanels(app);
    expect(trigger(o).getAttribute("aria-haspopup")).toBe("menu");
    expect(o.$('[role="menu"]')).toBeNull();
    await o.click(trigger(o));
    const menu = o.$('[role="menu"]')!;
    expect(menu.getAttribute("aria-label")).toBe("帐号菜单");
    expect([...menu.querySelectorAll('[role="menuitem"]')].map((node) => node.textContent)).toEqual(["管理控制台", "退出登录"]);
    expect(menu.querySelector('[role="presentation"]')!.textContent).toBe("Alice");
    expect(o.$("#console-link")!.getAttribute("role")).toBe("menuitem");
    expect(o.$$('[data-skin-option]').length).toBeGreaterThan(2);
  });

  test("the operator is named as the local operator", async () => {
    const o = await openPanels(app, { session: { operator: true, user: null }, url: "http://127.0.0.1/#token=root" });
    await o.click(trigger(o));
    expect(o.$('[role="menu"] [role="presentation"]')!.textContent).toBe("本地操作者");
  });

  test("the arrow keys move between the menu items and Escape closes it with the focus on the button", async () => {
    const o = await openPanels(app);
    trigger(o).focus();
    o.press(trigger(o), "ArrowDown");
    await app.settle();
    const items = o.$$('[role="menuitem"]');
    expect(focused(app)).toBe(items[0]);
    o.press(items[0]!, "ArrowDown");
    expect(focused(app)).toBe(items[1]);
    o.press(items[1]!, "Escape");
    await app.settle();
    expect(trigger(o).getAttribute("aria-expanded")).toBe("false");
    expect(focused(app)).toBe(trigger(o));
  });

  test("choosing sign-out closes the menu and signs out", async () => {
    const o = await openPanels(app, { routes: [(call) => (call.path === "/api/auth/v1/logout" ? new Response(null, { status: 204 }) : undefined)] });
    await o.click(trigger(o));
    await o.click(o.byText('[role="menuitem"]', "退出登录"));
    expect(o.to("/api/auth/v1/logout", "POST")).toHaveLength(1);
    expect(o.store.getState().auth.phase).toBe("signed-out");
  });
});

describe("the drawer", () => {
  test("the header button names the rail it opens; the IME hint is hidden while the drawer is open", async () => {
    const o = await openPanels(app);
    const button = o.$('button[aria-controls="workbench-rail"]')!;
    expect(button.getAttribute("aria-label")).toBe("会话列表");
    expect(button.getAttribute("class")).toContain("max-[720px]:flex");
    expect(o.$("#workbench-rail")).not.toBeNull();
    expect(WORKBENCH_APP_CSS).toMatch(/body:has\(\[data-drawer-open=["']?true["']?\]\)>\.wb-ime-hint\{display:none\}/);
  });

  test("Escape in an open dialog closes the dialog and leaves the drawer alone", async () => {
    const o = await openPanels(app, { session: { sharingAvailable: true }, routes: [(call) => (call.path.endsWith("/shares/a") ? Response.json({ groupIds: [], pluginIds: [], groups: [], accounts: [] }) : undefined)] });
    await o.click(o.$('button[aria-controls="workbench-rail"]')!);
    expect(o.store.getState().rail.drawerOpen).toBe(true);
    await o.click(o.$('[data-action-key="share"]'));
    o.press(o.$('[role="dialog"]')!, "Escape");
    await app.settle();
    expect(o.store.getState().rail.drawerOpen).toBe(true);
    expect(o.byText("h2", "共享 甲")).toBeNull();
  });
});

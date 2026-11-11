import { describe, expect, test } from "bun:test";
import { act } from "react";

import { directAgent } from "../helpers/workbench-client-fixtures.ts";
import { openPanels, type Route, focused } from "../helpers/workbench-client-panels.tsx";
import { useClientDom } from "../helpers/workbench-client-app.tsx";

const app = useClientDom();
const CONFIG = {
  groupIds: ["g1"], pluginIds: ["github"],
  groups: [{ groupId: "g1", name: "产研组" }, { groupId: "g2", name: "设计组" }],
  accounts: [{ provider: "github", label: "GitHub" }, { provider: "jira", label: "Jira" }],
};
const shares = (over: { get?: () => Response; put?: (body: unknown) => Response } = {}): Route => (call) => {
  if (!call.path.endsWith("/shares/a")) return undefined;
  return call.method === "PUT" ? (over.put ?? (() => Response.json(CONFIG)))(call.body) : (over.get ?? (() => Response.json(CONFIG)))();
};
const share = (o: Awaited<ReturnType<typeof openPanels>>) => o.$('[data-action-key="share"]');
const dialog = (o: Awaited<ReturnType<typeof openPanels>>) => o.$('[role="dialog"]');
const rows = (o: Awaited<ReturnType<typeof openPanels>>) => o.$$('[role="dialog"] [role="checkbox"]');
const open = (extra: { sharingAvailable?: boolean } = {}, routes: Route[] = [shares()]) => openPanels(app, { session: { sharingAvailable: true, ...extra }, routes });

describe("who may see the toggle", () => {
  test("the owner of an Agent, when sharing exists on the server", async () => {
    const o = await open();
    expect(share(o)!.textContent).toBe("组内共享");
  });

  test("not when the server has no sharing", async () => {
    expect(share(await open({ sharingAvailable: false }))).toBeNull();
  });

  test("not on someone else's shared Agent", async () => {
    const shared = { ...directAgent("s", "共享"), shared: true, ownerDisplayName: "他", sourceAgentId: "s", ownerAccountId: "o", capabilityPacks: [] } as never;
    const o = await openPanels(app, { agents: [shared], session: { sharingAvailable: true } });
    expect(share(o)).toBeNull();
  });

  test("not for the operator token", async () => {
    const o = await openPanels(app, { session: { sharingAvailable: true, operator: true, user: null }, url: "http://127.0.0.1/#token=root" });
    expect(share(o)).toBeNull();
  });
});

describe("the dialog", () => {
  test("opens after a GET of the Agent's share, with the saved choice ticked and the accounts listed", async () => {
    const o = await open();
    await o.click(share(o));
    expect(o.to("/shares/a", "GET")).toHaveLength(1);
    expect(dialog(o)!.getAttribute("aria-modal")).toBe("true");
    expect(o.$('[role="dialog"] h2')!.textContent).toBe("共享 甲");
    expect(rows(o).map((row) => [row.textContent, row.getAttribute("aria-checked")])).toEqual([
      ["产研组", "true"], ["设计组", "false"], ["GitHub", "true"], ["Jira", "false"],
    ]);
    expect(dialog(o)!.textContent).toContain("组成员可以在 Workbench 调用这个 Agent");
    expect(dialog(o)!.textContent).toContain("未选账号时仅共享 Agent");
  });

  test("saving PUTs the ticked groups and accounts, closes, and does not reload the session", async () => {
    const bodies: unknown[] = [];
    const o = await open({}, [shares({ put: (body) => { bodies.push(body); return Response.json(CONFIG); } })]);
    await o.click(share(o));
    const sessionCalls = o.to("/session").length;
    await o.click(rows(o)[1]!);
    await o.click(rows(o)[2]!);
    await o.click(rows(o)[3]!);
    await o.click(o.byText('[role="dialog"] button', "保存"));
    expect(bodies).toEqual([{ groupIds: ["g1", "g2"], pluginIds: ["jira"] }]);
    expect(dialog(o)).toBeNull();
    expect(o.to("/session").length).toBe(sessionCalls);
  });

  test("a failed save keeps the dialog open with the server's words and lets the owner retry", async () => {
    const o = await open({}, [shares({ put: () => Response.json({ code: "account_unavailable", message: "Select a connected account." }, { status: 400 }) })]);
    await o.click(share(o));
    await o.click(o.byText('[role="dialog"] button', "保存"));
    expect(dialog(o)).not.toBeNull();
    expect(o.$('[role="dialog"] [role="status"]')!.textContent).toBe("Select a connected account.");
    expect((o.byText('[role="dialog"] button', "保存") as unknown as HTMLButtonElement).disabled).toBe(false);
  });

  test("a failed read opens nothing and shows the error", async () => {
    const o = await open({}, [shares({ get: () => Response.json({ code: "not_found", message: "Agent not found." }, { status: 404 }) })]);
    await o.click(share(o));
    expect(dialog(o)).toBeNull();
    expect(o.store.getState().toast!.text).toBe("Agent not found.");
  });

  test("no groups and no accounts say what to do instead", async () => {
    const o = await open({}, [shares({ get: () => Response.json({ groupIds: [], pluginIds: [], groups: [], accounts: [] }) })]);
    await o.click(share(o));
    expect(dialog(o)!.textContent).toContain("你还没有加入 Group，请联系管理员在控制台添加成员。");
    expect(dialog(o)!.textContent).toContain("暂无已连接账号，可先在控制台连接账号。");
  });

  test("Escape and Cancel close it and the focus goes back to the toggle", async () => {
    const o = await open();
    share(o)!.focus();
    await o.click(share(o));
    o.press(dialog(o)!, "Escape");
    await app.settle();
    expect(dialog(o)).toBeNull();
    expect(focused(app)).toBe(share(o));
    await o.click(share(o));
    await o.click(o.byText('[role="dialog"] button', "取消"));
    expect(dialog(o)).toBeNull();
    expect(o.to("/shares/a", "PUT")).toHaveLength(0);
  });

  test("signing out closes it", async () => {
    const o = await open();
    await o.click(share(o));
    act(() => o.store.dispatch({ type: "session/cleared" }));
    await app.settle();
    expect(o.byText("h2", "共享 甲")).toBeNull();
  });
});

import { describe, expect, test } from "bun:test";
import { act } from "react";

import { directAgent, threadOf } from "../helpers/workbench-client-fixtures.ts";
import { openPanels, submitTwice, type Route, focused } from "../helpers/workbench-client-panels.tsx";
import { useClientDom } from "../helpers/workbench-client-app.tsx";

const app = useClientDom();
const CONFIG = {
  groupIds: ["g1"], pluginIds: ["github"], knowledge: false, readTools: true,
  capabilities: { knowledge: ["handbook", "faq"], tools: [{ serverId: "docs", label: "Docs", readTools: 3 }, { serverId: "wiki", label: "Wiki", readTools: null }] },
  groups: [{ groupId: "g1", name: "产研组" }, { groupId: "g2", name: "设计组" }],
  accounts: [{ provider: "github", label: "GitHub" }, { provider: "jira", label: "Jira" }],
};
const shares = (over: { get?: () => Response; put?: (body: unknown) => Response | Promise<Response> } = {}): Route => (call) => {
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
      ["产研组", "true"], ["设计组", "false"], ["GitHub", "true"], ["Jira", "false"], ["知识库", "false"], ["只读工具", "true"],
    ]);
    expect(dialog(o)!.textContent).toContain("组成员可以在 Workbench 调用这个 Agent");
    expect(dialog(o)!.textContent).toContain("未选账号时仅共享 Agent");
  });

  test("changing the target hides the previous choices until the new share loads", async () => {
    const next = Promise.withResolvers<Response>();
    const o = await open({}, [
      shares(),
      (call) => call.path.endsWith("/shares/b") ? next.promise : undefined,
    ]);
    await o.click(share(o));
    expect(dialog(o)!.textContent).toContain("产研组");

    act(() => o.store.dispatch({ type: "thread/opened", agentId: "b", teamId: null, thread: threadOf("b") }));
    expect(o.to("/shares/b", "GET")).toHaveLength(1);
    expect(dialog(o)).toBeNull();

    await act(async () => {
      next.resolve(Response.json({ ...CONFIG, groups: [{ groupId: "new", name: "新团队" }], groupIds: [] }));
    });
    expect(dialog(o)!.textContent).toContain("共享 乙");
    expect(rows(o)[0]!.textContent).toBe("新团队");
    expect(rows(o)[0]!.getAttribute("aria-checked")).toBe("false");
  });

  test("saving PUTs the ticked groups and accounts, closes, and does not reload the session", async () => {
    const bodies: unknown[] = [];
    const o = await open({}, [shares({ put: (body) => { bodies.push(body); return Response.json(CONFIG); } })]);
    await o.click(share(o));
    const sessionCalls = o.to("/session").length;
    await o.click(rows(o)[1]!);
    await o.click(rows(o)[2]!);
    await o.click(rows(o)[3]!);
    await submitTwice(app, o.$('form[role="dialog"]')!);
    expect(bodies).toEqual([{ groupIds: ["g1", "g2"], pluginIds: ["jira"], knowledge: false, readTools: true }]);
    expect(dialog(o)).toBeNull();
    expect(o.to("/session").length).toBe(sessionCalls);
  });

  test("the abilities that travel with the share list what would be lent and are sent as the owner set them", async () => {
    const bodies: unknown[] = [];
    const o = await open({}, [shares({ put: (body) => { bodies.push(body); return Response.json(CONFIG); } })]);
    await o.click(share(o));
    const text = dialog(o)!.textContent!;
    expect(text).toContain("随共享提供的能力");
    expect(text).toContain("群成员通过这个 Agent 提问时，它可以查阅它的知识库。知识库内容可能出现在回答里。");
    expect(text).toContain("它可以用自己的只读工具查询数据，使用的是你的帐号凭据；写入和高风险操作不会开放。");
    expect(o.$$('[role="dialog"] li').map((item) => item.textContent)).toEqual(["handbook", "faq", "Docs（3 个只读工具）", "Wiki（只读工具数暂不可知）"]);
    await o.click(rows(o)[4]!);
    await o.click(rows(o)[5]!);
    expect(rows(o).slice(4).map((row) => row.getAttribute("aria-checked"))).toEqual(["true", "false"]);
    await o.click(o.byText('[role="dialog"] button', "保存"));
    expect(bodies).toEqual([{ groupIds: ["g1"], pluginIds: ["github"], knowledge: true, readTools: false }]);
  });

  test("an Agent without knowledge or read tools shows the switches disabled and never claims them, even if the saved share did", async () => {
    const bodies: unknown[] = [];
    const bare = { ...CONFIG, knowledge: true, readTools: true, capabilities: { knowledge: [], tools: [] } };
    const o = await open({}, [shares({ get: () => Response.json(bare), put: (body) => { bodies.push(body); return Response.json(bare); } })]);
    await o.click(share(o));
    const abilities = rows(o).slice(4);
    expect(abilities.map((row) => [row.getAttribute("aria-checked"), (row as unknown as HTMLButtonElement).disabled])).toEqual([["false", true], ["false", true]]);
    expect(dialog(o)!.textContent).toContain("这个 Agent 没有知识库");
    expect(dialog(o)!.textContent).toContain("这个 Agent 没有可开放的 MCP 服务（未挂载，或需要凭据但尚未配置）");
    await o.click(abilities[0]!);
    expect(abilities[0]!.getAttribute("aria-checked")).toBe("false");
    await o.click(o.byText('[role="dialog"] button', "保存"));
    expect(bodies).toEqual([{ groupIds: ["g1"], pluginIds: ["github"], knowledge: false, readTools: false }]);
  });

  test("a server that predates the abilities (no fields) opens with both off", async () => {
    const o = await open({}, [shares({ get: () => Response.json({ groupIds: [], pluginIds: [], groups: [], accounts: [] }) })]);
    await o.click(share(o));
    expect(rows(o).map((row) => [row.textContent, row.getAttribute("aria-checked")])).toEqual([["知识库这个 Agent 没有知识库", "false"], ["只读工具这个 Agent 没有可开放的 MCP 服务（未挂载，或需要凭据但尚未配置）", "false"]]);
  });

  test("a failed save keeps the dialog open with the server's words and lets the owner retry", async () => {
    const o = await open({}, [shares({ put: () => Response.json({ code: "account_unavailable", message: "Select a connected account." }, { status: 400 }) })]);
    await o.click(share(o));
    await o.click(o.byText('[role="dialog"] button', "保存"));
    expect(dialog(o)).not.toBeNull();
    expect(o.$('[role="dialog"] [role="status"]')!.textContent).toBe("Select a connected account.");
    expect((o.byText('[role="dialog"] button', "保存") as unknown as HTMLButtonElement).disabled).toBe(false);
  });

  for (const completion of ["success", "failure"]) test(`a late save ${completion} leaves a reopened share editor alone`, async () => {
    const pending = Promise.withResolvers<Response>();
    const o = await open({}, [shares({ put: () => pending.promise })]);
    await o.click(share(o));
    await o.click(o.byText('[role="dialog"] button', "保存"));
    await o.click(o.byText('[role="dialog"] button', "取消"));
    await o.click(share(o));
    await o.click(rows(o)[1]!);

    await act(async () => {
      pending.resolve(completion === "success" ? Response.json(CONFIG) : Response.json({ message: "Stale failure" }, { status: 400 }));
    });
    expect(o.to("/shares/a", "PUT")).toHaveLength(1);
    expect(rows(o)[1]!.getAttribute("aria-checked")).toBe("true");
    expect(dialog(o)!.textContent).not.toContain("Stale failure");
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

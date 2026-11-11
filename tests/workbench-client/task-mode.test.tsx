import { describe, expect, test } from "bun:test";
import { act } from "react";

import { directAgent, roomEntry, sessionOf } from "../helpers/workbench-client-fixtures.ts";
import { openPanels, type Route } from "../helpers/workbench-client-panels.tsx";
import { useClientDom } from "../helpers/workbench-client-app.tsx";

const app = useClientDom();
const toggle = (o: Awaited<ReturnType<typeof openPanels>>) => o.$('[data-action-key="task-mode"]');
const taskRoute = (answer: (body: Record<string, unknown>) => Response | Promise<Response>): Route => (call) => (call.path.endsWith("/task-mode") ? answer(call.body as Record<string, unknown>) : undefined);

describe("visibility", () => {
  test("a signed-in owner sees it on an Agent's own conversation, with the old hint as its title", async () => {
    const o = await openPanels(app);
    const button = toggle(o)!;
    expect(button.textContent).toBe("私有任务：开");
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(button.getAttribute("title")).toContain("开启后，你在这个会话里发的消息会作为你本人的私有任务执行");
  });

  test("not for the operator token", async () => {
    const operator = await openPanels(app, { session: { operator: true, user: null }, url: "http://127.0.0.1/#token=root" });
    expect(toggle(operator)).toBeNull();
  });

  test("not for a shared Agent", async () => {
    const shared = { ...directAgent("s", "共享"), shared: true, ownerDisplayName: "他", sourceAgentId: "s", ownerAccountId: "o", capabilityPacks: [] } as never;
    const o = await openPanels(app, { agents: [shared] });
    expect(o.$("main h1")!.textContent).toBe("共享");
    expect(toggle(o)).toBeNull();
  });

  test("not for a room", async () => {
    const o = await openPanels(app, { agents: [roomEntry("room:r", "周会", null)] });
    expect(toggle(o)).toBeNull();
  });

  test("not before the conversation has an installation", async () => {
    const o = await openPanels(app, { thread: { installationId: null } });
    expect(toggle(o)).toBeNull();
  });
});

describe("switching", () => {
  test("sends the other mode with the revision it holds and follows the answer, then uses the new revision", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const o = await openPanels(app, {
      routes: [taskRoute((body) => {
        bodies.push(body);
        return Response.json(body["taskMode"] === "conversation" ? { taskMode: "conversation", installationRevision: 4 } : { taskMode: "private_task", installationRevision: 5 });
      })],
    });
    await o.click(toggle(o));
    expect(o.to("/conversations/agent%3Aa/task-mode", "POST")).toHaveLength(1);
    expect(bodies[0]).toEqual({ taskMode: "conversation", expectedRevision: 3 });
    expect(toggle(o)!.textContent).toBe("私有任务：关");
    expect(toggle(o)!.getAttribute("aria-pressed")).toBe("false");
    await o.click(toggle(o));
    expect(bodies[1]).toEqual({ taskMode: "private_task", expectedRevision: 4 });
    expect(toggle(o)!.getAttribute("aria-pressed")).toBe("true");
  });

  test("the screen does not flip before the server answers and the button waits meanwhile", async () => {
    let release!: (response: Response) => void;
    const o = await openPanels(app, { routes: [taskRoute(() => new Promise<Response>((resolve) => { release = resolve; }))] });
    act(() => { toggle(o)!.dispatchEvent(new (app.dom().window.MouseEvent)("click", { bubbles: true })); });
    await app.settle();
    expect(toggle(o)!.getAttribute("aria-pressed")).toBe("true");
    expect((toggle(o) as unknown as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { release(Response.json({ taskMode: "conversation", installationRevision: 4 })); });
    await app.settle();
    expect(toggle(o)!.getAttribute("aria-pressed")).toBe("false");
    expect((toggle(o) as unknown as HTMLButtonElement).disabled).toBe(false);
  });

  test("when the server answers another mode than the one asked for, the screen shows the server's", async () => {
    const o = await openPanels(app, { routes: [taskRoute(() => Response.json({ taskMode: "answer_only", installationRevision: 4 }))] });
    await o.click(toggle(o));
    expect(o.store.getState().session!.agents.find((agent) => agent.agentId === "a")!.taskMode).toBe("answer_only");
    expect(toggle(o)!.getAttribute("aria-pressed")).toBe("false");
  });

  test("a revision conflict reloads the session, shows the refreshed state and says why", async () => {
    const o = await openPanels(app, { routes: [taskRoute(() => Response.json({ code: "revision_conflict", message: "The conversation changed; reload and try again." }, { status: 409 }))] });
    const before = o.to("/session").length;
    o.setSession(sessionOf([directAgent("a", "甲", null, { installationId: "inst-a", taskMode: "conversation", installationRevision: 9 }), directAgent("b", "乙")]));
    await o.click(toggle(o));
    expect(o.to("/session").length).toBe(before + 1);
    expect(toggle(o)!.getAttribute("aria-pressed")).toBe("false");
    expect(o.store.getState().session!.agents.find((agent) => agent.agentId === "a")!.installationRevision).toBe(9);
    expect(o.store.getState().toast!.text).toBe("内容已变化，已为你刷新，请重试。");
    expect(o.store.getState().activeAgentId).toBe("a");
  });

  test("another failure leaves the state alone, shows the server's text and re-enables the button", async () => {
    const o = await openPanels(app, { routes: [taskRoute(() => Response.json({ code: "x", message: "出错了" }, { status: 500 }))] });
    await o.click(toggle(o));
    expect(o.store.getState().toast!.text).toBe("出错了");
    expect(toggle(o)!.getAttribute("aria-pressed")).toBe("true");
    expect((toggle(o) as unknown as HTMLButtonElement).disabled).toBe(false);
  });
});

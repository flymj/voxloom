import { describe, expect, test } from "bun:test";

import { useClientDom, waitFor, type HElement } from "../helpers/workbench-client-app.tsx";
import { nativeInput, openComposer } from "../helpers/workbench-client-composer.tsx";
import { openPanels, type Route } from "../helpers/workbench-client-panels.tsx";
import { roomEntry } from "../helpers/workbench-client-fixtures.ts";
import { WORKBENCH_APP_CSS } from "../../src/channels/workbench/client/generated.ts";
import { ancestorViolations, ancestorsOf } from "../helpers/workbench-client-css.ts";
import { defaultAddressee } from "../../src/channels/workbench/client/state/cards.ts";

const app = useClientDom();
const $ = (selector: string) => app.dom().document.querySelector(selector) as HElement | null;
const BOT = { ownerAccountId: "o", agentId: "bot" };
const members = [
  { id: "u", kind: "human" as const, handle: "u", displayName: "小李" },
  { id: "o:bot", kind: "agent" as const, handle: "bot", displayName: "合同助手", ...BOT },
  { id: "o:two", kind: "agent" as const, handle: "two", displayName: "财务助手", ownerAccountId: "o", agentId: "two" },
];
const OPTIONS = { groups: [{ groupId: "g", name: "产研组", members: [{ userId: "alice", displayName: "Alice" }], agents: [] }] };
const route = (match: string, method: string, answer: (body: unknown) => Response): Route => (call) => (call.path.endsWith(match) && call.method === method ? answer(call.body) : undefined);

describe("which Agent is the default addressee", () => {
  test("it is the room Agent the reference names, and none when unset or no longer on the roster", () => {
    expect(defaultAddressee(roomEntry("r", "r", 1, { members, defaultAgentRef: BOT }))?.displayName).toBe("合同助手");
    expect(defaultAddressee(roomEntry("r", "r", 1, { members, defaultAgentRef: null }))).toBeNull();
    expect(defaultAddressee(roomEntry("r", "r", 1, { members, defaultAgentRef: { ownerAccountId: "o", agentId: "gone" } }))).toBeNull();
  });
});

describe("the composer and the header", () => {
  test("the placeholder and the subtitle name the default addressee; without one they say what they said before", async () => {
    const withDefault = await openComposer(app, { agents: [roomEntry("r1", "周会", 1, { members, defaultAgentRef: BOT })], open: "r1" });
    expect(withDefault.textarea().placeholder).toBe("默认由 合同助手 回答，@ 可指定其他 Agent");
    expect($("[data-stage-status]")!.textContent).toBe("3 位成员 · 产研组 · 默认 合同助手");
  });

  test("a room with none keeps the plain placeholder and subtitle", async () => {
    const plain = await openComposer(app, { agents: [roomEntry("r1", "周会", 1, { members, defaultAgentRef: null })], open: "r1" });
    expect(plain.textarea().placeholder).toBe("在 周会 讨论，@Agent 请它回复");
    expect($("[data-stage-status]")!.textContent).toBe("3 位成员 · 产研组");
  });

  test("the placeholder follows a change of the default in the session", async () => {
    const o = await openComposer(app, { agents: [roomEntry("r1", "周会", 1, { members, defaultAgentRef: null })], open: "r1" });
    const { act } = await import("react");
    act(() => o.store.dispatch({ type: "room/updated", room: roomEntry("r1", "周会", 1, { members, defaultAgentRef: { ownerAccountId: "o", agentId: "two" } }) }));
    await waitFor(() => o.textarea().placeholder === "默认由 财务助手 回答，@ 可指定其他 Agent", "the new placeholder");
  });
});

describe("the room dialog's 默认回答者", () => {
  const room = (canManage: boolean, defaultAgentRef: typeof BOT | null) => roomEntry("room:r1", "周会", 1, { roomId: "r1", canManage, members, defaultAgentRef });
  const open = (canManage: boolean, defaultAgentRef: typeof BOT | null, routes: Route[] = []) => openPanels(app, {
    agents: [room(canManage, defaultAgentRef)], session: { sharingAvailable: true },
    routes: [route("/rooms/options", "GET", () => Response.json(OPTIONS)), route("/rooms/r1", "GET", () => Response.json({ room: room(canManage, defaultAgentRef) })), ...routes],
  });
  const select = () => $("[data-room-default]") as unknown as HTMLSelectElement;
  const choose = async (o: Awaited<ReturnType<typeof open>>, value: string) => {
    select().value = value;
    const { act } = await import("react");
    act(() => { select().dispatchEvent(new (app.dom().window.Event)("change", { bubbles: true }) as never); });
    await app.settle();
  };

  test("everyone sees the choice among the room's Agents and the none option; the current one is selected", async () => {
    const o = await open(false, BOT);
    await o.click($('[data-action-key="members"]'));
    expect($('[role="dialog"]')!.textContent).toContain("默认回答者");
    expect([...select().options].map((option) => [option.value, option.textContent])).toEqual([["", "无（只有 @ 时才回答）"], ["o:bot", "合同助手"], ["o:two", "财务助手"]]);
    expect(select().value).toBe("o:bot");
    expect(select().disabled).toBe(true);
  });

  test("nothing above the choice, or above the composer's textarea while the dialog is open, can move the IME panel's coordinate space", async () => {
    const o = await open(true, BOT);
    await o.click($('[data-action-key="members"]'));
    expect(ancestorViolations(ancestorsOf(select() as unknown as HElement), [WORKBENCH_APP_CSS])).toEqual([]);
    expect(ancestorViolations(ancestorsOf($("form[data-web-ime-anchor] textarea")!), [WORKBENCH_APP_CSS])).toEqual([]);
  });

  test("the manager changes it: the PUT carries the Agent's reference and the session entry follows the answer", async () => {
    const bodies: unknown[] = [];
    const o = await open(true, null, [route("/rooms/r1/default-agent", "PUT", (body) => { bodies.push(body); return Response.json({ room: room(true, { ownerAccountId: "o", agentId: "two" }) }); })]);
    await o.click($('[data-action-key="members"]'));
    expect(select().disabled).toBe(false);
    expect(select().value).toBe("");
    await choose(o, "o:two");
    expect(bodies).toEqual([{ agentRef: { ownerAccountId: "o", agentId: "two" } }]);
    const entry = o.store.getState().session!.agents.find((agent) => agent.agentId === "room:r1") as { defaultAgentRef: unknown };
    expect(entry.defaultAgentRef).toEqual({ ownerAccountId: "o", agentId: "two" });
    expect(select().value).toBe("o:two");
  });

  test("choosing none clears it with a null reference", async () => {
    const bodies: unknown[] = [];
    const o = await open(true, BOT, [route("/rooms/r1/default-agent", "PUT", (body) => { bodies.push(body); return Response.json({ room: room(true, null) }); })]);
    await o.click($('[data-action-key="members"]'));
    await choose(o, "");
    expect(bodies).toEqual([{ agentRef: null }]);
    expect(select().value).toBe("");
  });

  test("a refused change says so and keeps the earlier choice", async () => {
    const o = await open(true, BOT, [route("/rooms/r1/default-agent", "PUT", () => Response.json({ code: "not_found" }, { status: 404 }))]);
    await o.click($('[data-action-key="members"]'));
    await choose(o, "o:two");
    expect($('[role="dialog"]')!.textContent).toContain("设置默认回答者失败，请重试。");
    expect(select().value).toBe("o:bot");
  });
});

import { describe, expect, test } from "bun:test";
import { act } from "react";
import { openAgent, refreshSession } from "../../src/channels/workbench/client/state/actions.ts";

import { directAgent, roomEntry, sessionOf, threadOf } from "../helpers/workbench-client-fixtures.ts";
import { fill, openPanels, submitTwice, type Panels, type Route, focused } from "../helpers/workbench-client-panels.tsx";
import { useClientDom, type HInput } from "../helpers/workbench-client-app.tsx";

const app = useClientDom();
const ME = "alice";
const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const OPTIONS = {
  groups: [
    {
      groupId: "g1", name: "产研组",
      members: [{ userId: ME, displayName: "Alice" }, { userId: "bob", displayName: "Bob" }],
      agents: [{ ownerAccountId: "bob", agentId: "helper", name: "助手", ownerDisplayName: "Bob" }],
    },
    { groupId: "g2", name: "设计组", members: [{ userId: ME, displayName: "Alice" }, { userId: "cy", displayName: "Cy" }], agents: [] },
  ],
};
const ROOM = { agentId: "room:r1", roomId: "r1", displayName: "周会", groupId: "g1", memberIds: [ME, "bob"], agentRefs: [{ ownerAccountId: "bob", agentId: "helper" }], canManage: true };
const route = (match: string, method: string, answer: (body: unknown) => Response | Promise<Response>): Route => (call) => (call.path.endsWith(match) && call.method === method ? answer(call.body) : undefined);
const options = (data: unknown = OPTIONS) => route("/rooms/options", "GET", () => Response.json(data));
const rows = (o: Panels) => o.$$('[role="dialog"] [role="checkbox"]');
const title = (o: Panels) => o.$('[role="dialog"] input') as unknown as HInput;
const save = (o: Panels) => o.byText('[role="dialog"] button', "创建讨论") ?? o.byText('[role="dialog"] button', "保存成员");
const create = (o: Panels) => o.$('[data-room-create]');

const sharedSession = { sharingAvailable: true };
const withRoom = (routes: Route[] = [options()]) => openPanels(app, { agents: [directAgent("a", "甲"), roomEntry("r0", "旧群", 1)], session: sharedSession, routes });

describe("creating", () => {
  test("the + in the rail loads the options and opens a dialog for a new discussion", async () => {
    const o = await withRoom();
    await o.click(create(o));
    expect(o.to("/rooms/options", "GET")).toHaveLength(1);
    expect(o.$('[role="dialog"] h2')!.textContent).toBe("新建讨论");
    expect(o.$("[role=dialog] input")!.getAttribute("maxlength")).toBe("120");
    expect(o.$$('[role="dialog"] select option').map((option) => option.textContent)).toEqual(["产研组", "设计组"]);
    expect(rows(o).map((row) => [row.textContent, row.getAttribute("aria-checked"), (row as unknown as HTMLButtonElement).disabled])).toEqual([
      ["Alice（我）", "true", true], ["Bob", "false", false], ["助手 · Bob", "false", false],
    ]);
    expect(focused(app)).toBe(title(o));
    expect(o.store.getState().roomEditorOpen).toBe(true);
  });

  test("saving POSTs the room, closes the dialog, reloads the session and opens the new room", async () => {
    const bodies: unknown[] = [];
    const o = await withRoom([options(), route("/rooms", "POST", (body) => { bodies.push(body); return Response.json({ room: { ...ROOM, agentId: "room:new", roomId: "new", displayName: "新群" } }, { status: 201 }); })]);
    o.setSession({ connectionId: "c1", user: { userId: ME, username: ME, displayName: "Alice", enabled: true }, operator: false, sharingAvailable: true, agents: [directAgent("a", "甲"), roomEntry("room:new", "新群", 2)], teams: [] });
    await o.click(create(o));
    fill(app, title(o) as never, "  新群  ");
    await o.click(rows(o)[1]!);
    await o.click(rows(o)[2]!);
    const sessions = o.to("/session").length;
    await submitTwice(app, o.$('form[role="dialog"]')!);
    expect(bodies).toEqual([{ groupId: "g1", title: "新群", memberIds: [ME, "bob"], agentRefs: [{ ownerAccountId: "bob", agentId: "helper" }] }]);
    expect(o.$('[role="dialog"] h2')).toBeNull();
    expect(o.store.getState().roomEditorOpen).toBe(false);
    expect(o.to("/session").length).toBe(sessions + 1);
    expect(o.calls.filter((call) => call.path.endsWith("/threads")).at(-1)!.body).toEqual({ agentId: "room:new" });
    expect(o.store.getState().activeAgentId).toBe("room:new");
  });

  test("a dismissed room save refreshes the rail without replacing the open share editor", async () => {
    const pending = Promise.withResolvers<Response>();
    const o = await withRoom([
      options(),
      route("/rooms", "POST", () => pending.promise),
      route("/shares/a", "GET", () => Response.json({ groupIds: [], pluginIds: [], groups: [], accounts: [] })),
    ]);
    await o.click(create(o));
    fill(app, title(o) as never, "新群");
    await o.click(save(o));
    await o.click(o.byText('[role="dialog"] button', "取消"));
    await o.click(o.$('[data-action-key="share"]'));

    const sessions = o.to("/session").length;
    const threads = o.to("/threads", "POST").length;
    o.setSession({ connectionId: "c1", user: { userId: ME, username: ME, displayName: "Alice", enabled: true }, operator: false, sharingAvailable: true, agents: [directAgent("a", "甲"), roomEntry("new", "新群", 2)], teams: [] });
    await act(async () => {
      pending.resolve(Response.json({ room: { ...ROOM, agentId: "room:new", roomId: "new" } }, { status: 201 }));
    });
    await app.settle();

    expect(o.to("/session")).toHaveLength(sessions + 1);
    expect(o.store.getState().session?.agents.some((agent) => agent.displayName === "新群")).toBe(true);
    expect(o.to("/threads", "POST")).toHaveLength(threads);
    expect(o.store.getState().activeAgentId).toBe("a");
    expect(o.$('[role="dialog"] h2')!.textContent).toBe("共享 甲");
  });

  test("a committed save closes immediately while readback is pending and a newer editor keeps navigation", async () => {
    const refresh = Promise.withResolvers<Response>();
    let holdRefresh = false;
    const o = await withRoom([
      options(),
      (call) => holdRefresh && call.path.endsWith("/session") ? refresh.promise : undefined,
      route("/rooms", "POST", () => Response.json({ room: { ...ROOM, agentId: "room:new", roomId: "new" } }, { status: 201 })),
    ]);
    await o.click(create(o));
    fill(app, title(o) as never, "第一份讨论");
    holdRefresh = true;
    const sessions = o.to("/session").length;
    await o.click(save(o));
    expect(o.$('[role="dialog"]')).toBeNull();
    expect(o.to("/session")).toHaveLength(sessions + 1);

    await o.click(create(o));
    fill(app, title(o) as never, "第二份讨论");
    await act(async () => {
      refresh.resolve(Response.json({ connectionId: "c1", user: { userId: ME, username: ME, enabled: true }, operator: false, sharingAvailable: true, agents: [directAgent("a", "甲"), roomEntry("new", "新群", 2)], teams: [] }));
    });
    expect(o.store.getState().activeAgentId).toBe("a");
    expect(o.to("/threads", "POST").some((call) => (call.body as { agentId: string }).agentId === "room:new")).toBe(false);
    expect(title(o).value).toBe("第二份讨论");
  });

  for (const lateStatus of [200, 401, 409, 500]) test(`reverse room readbacks retain both rooms and the newer selection (late status=${lateStatus})`, async () => {
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    const followedBy = [first.promise, second.promise];
    const a = directAgent("a", "甲");
    const savedRooms = [roomEntry("room:first", "第一份讨论", 1), roomEntry("room:second", "第二份讨论", 2)];
    let saved = 0;
    const o = await openPanels(app, {
      agents: [a],
      session: sharedSession,
      routes: [
        options(),
        route("/rooms", "POST", () => Response.json({ room: savedRooms[saved++] }, { status: 201 })),
        (call) => saved > 0 && call.path.endsWith("/session") ? followedBy.shift() : undefined,
      ],
    });
    const sessions = o.to("/session").length;
    for (const room of savedRooms) {
      await o.click(create(o));
      fill(app, title(o) as never, room.displayName);
      await o.click(save(o));
      expect(o.$('[role="dialog"]')).toBeNull();
    }
    expect(o.to("/rooms", "POST")).toHaveLength(2);
    expect(o.to("/session")).toHaveLength(sessions + 2);

    await act(async () => { second.resolve(Response.json(sessionOf([a, ...savedRooms], sharedSession))); });
    expect(o.store.getState().activeAgentId).toBe("room:second");

    await act(async () => {
      first.resolve(lateStatus === 200
        ? Response.json(sessionOf([a, savedRooms[0]!], sharedSession))
        : Response.json({ code: "account_changed" }, { status: lateStatus }));
    });
    expect(o.store.getState().session?.agents.map((agent) => agent.agentId)).toEqual(["a", "room:first", "room:second"]);
    expect(o.store.getState().activeAgentId).toBe("room:second");
    expect(o.$('[data-agent="room:first"]')).not.toBeNull();
    expect(o.$('[data-agent="room:second"][aria-current="true"]')).not.toBeNull();
    expect(o.store.getState().toast).toBeNull();

    o.setSession(sessionOf([a, savedRooms[0]!], sharedSession));
    await act(async () => { await refreshSession(o.context); });
    expect(o.store.getState().activeAgentId).toBeNull();
    expect(o.$('[data-agent="room:second"]')).toBeNull();
  });

  for (const scenario of ["listed", "revoked", "changed account"]) test(`room readback preserves a pending selection only for the same account with access (${scenario})`, async () => {
    const stillListed = scenario !== "revoked";
    const userId = scenario === "changed account" ? "bob" : ME;
    const refreshed = Promise.withResolvers<Response>();
    const selected = Promise.withResolvers<Response>();
    let holdRefresh = false;
    const a = directAgent("a", "甲");
    const b = directAgent("b", "乙");
    const o = await openPanels(app, {
      agents: [a, b],
      session: sharedSession,
      routes: [
        options(),
        route("/rooms", "POST", () => Response.json({ room: { ...ROOM, agentId: "room:new", roomId: "new" } }, { status: 201 })),
        (call) => holdRefresh && call.path.endsWith("/session") ? refreshed.promise : undefined,
        (call) => call.path.endsWith("/threads") && (call.body as { agentId: string }).agentId === "b" ? selected.promise : undefined,
      ],
    });
    await o.click(create(o));
    fill(app, title(o) as never, "周会");
    holdRefresh = true;
    await o.click(save(o));

    let opening!: Promise<void>;
    act(() => { opening = openAgent(o.context, "b", null); });
    expect(o.store.getState().activeAgentId).toBeNull();
    await act(async () => {
      refreshed.resolve(Response.json({ connectionId: "c1", user: { userId, username: userId, enabled: true }, operator: false, sharingAvailable: true, agents: [a, ...(stillListed ? [b] : []), roomEntry("new", "新群", 2)], teams: [] }));
    });
    expect(o.store.getState().session?.agents.some((agent) => agent.displayName === "新群")).toBe(true);
    await act(async () => {
      selected.resolve(Response.json(threadOf("b")));
      await opening;
    });
    expect(o.store.getState().activeAgentId).toBe(scenario === "listed" ? "b" : null);
    expect(o.to("/threads", "POST").some((call) => (call.body as { agentId: string }).agentId === "room:new")).toBe(false);
  });

  for (const switchAgent of [false, true]) test(`room-open failure reports only to the current selection (switch=${switchAgent})`, async () => {
    const opening = Promise.withResolvers<Response>();
    const o = await withRoom([
      options(),
      route("/rooms", "POST", () => Response.json({ room: { ...ROOM, agentId: "room:new", roomId: "new" } }, { status: 201 })),
      (call) => call.path.endsWith("/threads") && (call.body as { agentId: string }).agentId === "room:new" ? opening.promise : undefined,
    ]);
    await o.click(create(o));
    fill(app, title(o) as never, "周会");
    await o.click(save(o));
    expect(o.to("/threads", "POST").at(-1)!.body).toEqual({ agentId: "room:new" });
    if (switchAgent) {
      await act(async () => { await openAgent(o.context, "a", null); });
      expect(o.store.getState().activeAgentId).toBe("a");
    }
    await act(async () => { opening.resolve(Response.json({ message: "无法打开周会" }, { status: 500 })); });
    expect(o.store.getState().toast?.text).toBe(switchAgent ? undefined : "无法打开周会");
  });

  test("a newer editor still owns the screen when the saved room opens late", async () => {
    const opening = Promise.withResolvers<Response>();
    const o = await withRoom([
      options(),
      route("/rooms", "POST", () => Response.json({ room: { ...ROOM, agentId: "room:new", roomId: "new" } }, { status: 201 })),
      (call) => call.path.endsWith("/threads") && (call.body as { agentId: string }).agentId === "room:new" ? opening.promise : undefined,
    ]);
    await o.click(create(o));
    fill(app, title(o) as never, "周会");
    await o.click(save(o));
    expect(o.to("/threads", "POST").at(-1)!.body).toEqual({ agentId: "room:new" });
    await o.click(create(o));
    fill(app, title(o) as never, "另一次讨论");
    await act(async () => { opening.resolve(Response.json(threadOf("room:new"))); });
    expect(o.store.getState().activeAgentId).toBeNull();
    expect(title(o).value).toBe("另一次讨论");
  });

  test("an empty title sends nothing", async () => {
    const o = await withRoom();
    await o.click(create(o));
    await o.click(save(o));
    expect(o.to("/rooms", "POST")).toHaveLength(0);
    expect(o.$('[role="dialog"] h2')).not.toBeNull();
  });

  test("another group starts from an empty roster", async () => {
    const o = await withRoom();
    await o.click(create(o));
    await o.click(rows(o)[1]!);
    expect(rows(o)[1]!.getAttribute("aria-checked")).toBe("true");
    fill(app, o.$('[role="dialog"] select')!, "g2");
    await app.settle();
    expect(rows(o).map((row) => row.textContent)).toEqual(["Alice（我）", "Cy"]);
    expect(o.$('[role="dialog"]')!.textContent).toContain("暂无共享到本 Group 的 Agent");
    expect(rows(o).map((row) => row.getAttribute("aria-checked"))).toEqual(["true", "false"]);
  });

  test("a failed save keeps the dialog and shows the server's words", async () => {
    const o = await withRoom([options(), route("/rooms", "POST", () => Response.json({ code: "not_found", message: "Not found." }, { status: 404 }))]);
    await o.click(create(o));
    fill(app, title(o) as never, "x");
    await o.click(save(o));
    expect(o.$('[role="dialog"] [role="status"]')!.textContent).toBe("Not found.");
    expect(o.store.getState().activeAgentId).toBe("a");
  });

  test("an account in no group is told so and cannot save", async () => {
    const o = await withRoom([options({ groups: [] })]);
    await o.click(create(o));
    expect(o.$('[role="dialog"]')!.textContent).toContain("你尚未加入 Group，请联系管理员添加成员。");
    expect((save(o) as unknown as HTMLButtonElement).disabled).toBe(true);
    expect(o.$('[role="dialog"]')!.textContent).toContain("请先加入一个 Group。");
  });

  test("a failed options read opens nothing, shows the error and clears the flag", async () => {
    const o = await withRoom([route("/rooms/options", "GET", () => Response.json({ code: "x", message: "不可用" }, { status: 500 }))]);
    await o.click(create(o));
    expect(o.$('[role="dialog"] h2')).toBeNull();
    expect(o.store.getState().toast!.text).toBe("不可用");
    expect(o.store.getState().roomEditorOpen).toBe(false);
  });

  test("members stop at 64 and Agents at 16", async () => {
    const members = Array.from({ length: 70 }, (_, index) => ({ userId: UUID(index), displayName: `成员${index}` }));
    const agents = Array.from({ length: 20 }, (_, index) => ({ ownerAccountId: UUID(index), agentId: `a${index}`, name: `智能体${index}`, ownerDisplayName: "他" }));
    const o = await withRoom([options({ groups: [{ groupId: "g1", name: "大组", members: [{ userId: ME, displayName: "Alice" }, ...members], agents }] })]);
    await o.click(create(o));
    const people = () => o.$$('[role="group"][aria-label="成员"] [role="checkbox"]');
    for (const row of people().slice(1, 63)) o.tap(row);
    await app.settle();
    expect(people().filter((row) => row.getAttribute("aria-checked") === "true")).toHaveLength(63);
    await o.click(people()[63]!);
    expect(people().filter((row) => row.getAttribute("aria-checked") === "true")).toHaveLength(64);
    expect((people()[65] as unknown as HTMLButtonElement).disabled).toBe(true);
    expect(o.$('[role="dialog"]')!.textContent).toContain("最多 64 位成员。");
    const bots = () => o.$$('[role="group"][aria-label="Agent"] [role="checkbox"]');
    for (const row of bots().slice(0, 16)) o.tap(row);
    await app.settle();
    expect(bots().filter((row) => row.getAttribute("aria-checked") === "true")).toHaveLength(16);
    expect((bots()[16] as unknown as HTMLButtonElement).disabled).toBe(true);
    expect(o.$('[role="dialog"]')!.textContent).toContain("最多 16 个 Agent。");
  });

  test("Enter that commits an IME composition does not submit the title field", async () => {
    const o = await withRoom();
    await o.click(create(o));
    fill(app, title(o) as never, "ni");
    const event = new (app.dom().window.KeyboardEvent)("keydown", { key: "Enter", bubbles: true, cancelable: true });
    Object.defineProperty(event, "isComposing", { value: true });
    act(() => { title(o).dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
  });
});

describe("the members of an existing room", () => {
  const edit = (o: Panels) => o.$('[data-action-key="members"]');
  const room = (over: Record<string, unknown> = {}) => roomEntry("room:r1", "周会", 1, { roomId: "r1", ...over });
  const open = (canManage: boolean, routes: Route[] = []) => openPanels(app, {
    agents: [room({ canManage })],
    session: sharedSession,
    routes: [options(), route("/rooms/r1", "GET", () => Response.json({ room: { ...ROOM, canManage } })), ...routes],
  });

  test("the header has a members action for every room; the creator can edit", async () => {
    const bodies: unknown[] = [];
    const o = await open(true, [route("/rooms/r1/members", "PUT", (body) => { bodies.push(body); return Response.json({ room: ROOM }); })]);
    expect(edit(o)!.textContent).toBe("群成员");
    await o.click(edit(o));
    expect(o.to("/rooms/options", "GET")).toHaveLength(1);
    expect(o.to("/rooms/r1", "GET")).toHaveLength(1);
    expect(o.$('[role="dialog"] h2')!.textContent).toBe("群成员 · 周会");
    expect(title(o).disabled).toBe(true);
    expect((o.$('[role="dialog"] select') as unknown as HTMLSelectElement).disabled).toBe(true);
    expect(rows(o).map((row) => row.getAttribute("aria-checked"))).toEqual(["true", "true", "true"]);
    await o.click(rows(o)[1]!);
    await o.click(o.byText('[role="dialog"] button', "保存成员"));
    expect(bodies).toEqual([{ memberIds: [ME], agentRefs: [{ ownerAccountId: "bob", agentId: "helper" }] }]);
    expect(o.to("/rooms", "POST")).toHaveLength(0);
    expect(o.$('[role="dialog"] h2')).toBeNull();
    expect(o.calls.filter((call) => call.path.endsWith("/threads")).at(-1)!.body).toEqual({ agentId: "room:r1" });
  });

  test("a member who cannot manage sees the roster read-only, with no save button", async () => {
    const o = await open(false);
    await o.click(edit(o));
    expect(rows(o).every((row) => (row as unknown as HTMLButtonElement).disabled)).toBe(true);
    expect(save(o)).toBeNull();
    expect(o.byText('[role="dialog"] button', "取消")).not.toBeNull();
  });

  test("closing returns the focus to the action", async () => {
    const o = await open(true);
    edit(o)!.focus();
    await o.click(edit(o));
    o.press(o.$('[role="dialog"]')!, "Escape");
    await app.settle();
    expect(o.$('[role="dialog"] h2')).toBeNull();
    expect(focused(app)).toBe(edit(o));
  });
});

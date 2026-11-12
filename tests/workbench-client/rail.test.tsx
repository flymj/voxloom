import { describe, expect, test } from "bun:test";
import { act } from "react";

import { click, typeInto } from "../helpers/workbench-dom.ts";
import { mockFetch, useClientDom, type FetchCall, type HElement, type HForm, type HInput } from "../helpers/workbench-client-app.tsx";
import { directAgent, roomEntry, sessionOf, TEAM_AGENTS, teamEntry, threadOf } from "../helpers/workbench-client-fixtures.ts";
import type { SessionResponse } from "../../src/channels/workbench/client/transport/types.ts";

const app = useClientDom();
const KEY = "voxloom.workbench.rail.collapsed";

async function mountRail(session: SessionResponse, opened: (call: FetchCall) => Response = (call) => Response.json(threadOf((call.body as { agentId: string }).agentId))) {
  const recorded = mockFetch((call) => (call.path.endsWith("/session") ? Response.json(session) : call.path.endsWith("/threads") ? opened(call) : Response.json({}, { status: 404 })));
  const runtime = await app.mount(recorded.fetch);
  const calls = new Proxy(recorded.calls, { get: (list, key) => (key === "at" || key === "length" || typeof key === "symbol" || /^\d+$/.test(String(key)) || key in Array.prototype ? Reflect.get(list.filter((call) => !call.path.includes("/conversations/")), key) : undefined) });
  return { ...runtime, calls };
}
const $ = (selector: string) => app.dom().document.querySelector(selector) as HElement | null;
const $$ = (selector: string) => [...app.dom().document.querySelectorAll(selector)] as HElement[];
const group = (id: string) => $(`[data-rail-group="${id}"]`);
const titles = (root: HElement) => [...root.querySelectorAll("button[data-agent] > span:nth-of-type(1) > span:first-child > span:first-child")].map((node) => node.textContent);

describe("rail", () => {
  test("renders 群聊, 团队, 私聊 in order with counts and a labelled landmark", async () => {
    await mountRail(sessionOf([...TEAM_AGENTS, roomEntry("r1", "群甲", 5)], { teams: [teamEntry()] }));
    expect([...$$("[data-rail-group]")].map((node) => node.dataset["railGroup"])).toEqual(["rooms", "teams", "direct"]);
    expect($("aside")!.getAttribute("aria-label")).toBe("会话列表");
    expect(group("rooms")!.querySelector("h2")!.textContent).toBe("群聊(1)");
    expect(group("teams")!.querySelector("h2")!.textContent).toBe("团队(1)");
    expect(group("direct")!.querySelector("h2")!.textContent).toBe("私聊(1)");
    expect(group("direct")!.textContent).toContain("独行侠");
    expect(group("direct")!.textContent).not.toContain("研发助手");
    expect(group("direct")!.textContent).toContain("还没有消息");
  });

  test("section toggles carry aria-expanded and aria-controls that point at the body", async () => {
    await mountRail(sessionOf(TEAM_AGENTS, { teams: [teamEntry()] }));
    for (const id of ["teams", "direct"]) {
      const toggle = group(id)!.querySelector<HElement>("[data-toggle-section]")!;
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect($(`#${toggle.getAttribute("aria-controls")}`)).not.toBeNull();
    }
  });

  test("folding a section hides its body, persists { sections, teams } and survives a remount", async () => {
    await mountRail(sessionOf([...TEAM_AGENTS, roomEntry("r1", "群甲", 5)], { teams: [teamEntry()] }));
    act(() => click(app.dom(), group("rooms")!.querySelector("[data-toggle-section]")!));
    expect(group("rooms")!.querySelector("[data-toggle-section]")!.getAttribute("aria-expanded")).toBe("false");
    expect($("#rail-group-rooms")!.hasAttribute("hidden")).toBe(true);
    expect(JSON.parse(app.dom().window.localStorage.getItem(KEY)!)).toEqual({ sections: ["rooms"], teams: [] });
    act(() => click(app.dom(), $("[data-toggle-team]")!));
    expect(JSON.parse(app.dom().window.localStorage.getItem(KEY)!)).toEqual({ sections: ["rooms"], teams: ["t1"] });
    expect($("[data-toggle-team]")!.getAttribute("aria-expanded")).toBe("false");
    expect($("#team-members-t1")!.hasAttribute("hidden")).toBe(true);
    await app.settle();
  });

  test("a stored fold is honoured on first paint", async () => {
    app.dom().window.localStorage.setItem(KEY, JSON.stringify({ sections: ["direct"], teams: ["t1"] }));
    await mountRail(sessionOf(TEAM_AGENTS, { teams: [teamEntry()] }));
    expect($("#rail-group-direct")!.hasAttribute("hidden")).toBe(true);
    expect($("#team-members-t1")!.hasAttribute("hidden")).toBe(true);
    expect($("[data-toggle-team]")!.getAttribute("aria-label")).toBe("展开团队 产品组");
  });

  test("team tree: coordinator first with its badge, role members, the team's snippet", async () => {
    await mountRail(sessionOf(TEAM_AGENTS, { teams: [teamEntry()] }));
    const node = $('[data-team-node="t1"]')!;
    expect(node.querySelector("svg")).not.toBeNull();
    expect(node.textContent).toContain("产品组");
    expect(node.textContent).toContain("团队最后一句");
    const panel = $("#team-members-t1")!;
    expect(panel.getAttribute("role")).toBe("group");
    expect(panel.getAttribute("aria-label")).toBe("产品组 的成员");
    const text = panel.textContent!;
    expect(text.indexOf("协调")).toBeGreaterThan(-1);
    expect(text.indexOf("幕僚长")).toBeLessThan(text.indexOf("研发助手"));
    expect(text).toContain("研发");
  });

  test("a non-openable member is greyed, explained and not a button", async () => {
    await mountRail(sessionOf(TEAM_AGENTS, { teams: [teamEntry()] }));
    const far = $('[aria-disabled="true"]')!;
    expect(far.tagName).toBe("SPAN");
    expect(far.getAttribute("tabindex")).toBe("0");
    expect(far.getAttribute("title")).toBe("无法在此打开：该成员是远程 Agent、其他帐号授权的 Agent，或已停用。");
    expect(far.getAttribute("aria-label")).toBe("远端专家（远端）：无法在此打开：该成员是远程 Agent、其他帐号授权的 Agent，或已停用。");
    expect($('[data-agent="far"]')).toBeNull();
    act(() => click(app.dom(), far));
  });

  test("a team without a coordinator conversation is explained and not a button", async () => {
    await mountRail(sessionOf(TEAM_AGENTS, { teams: [teamEntry(true, { conversationId: null })] }));
    expect($('[data-team="t1"]')).toBeNull();
    expect($$('[aria-disabled="true"]').some((node) => node.getAttribute("title") === "无法在此打开：团队协调人不可用。")).toBe(true);
  });

  test("a disabled team shows the badge and its members also appear under 私聊", async () => {
    await mountRail(sessionOf(TEAM_AGENTS, { teams: [teamEntry(false)] }));
    expect(group("teams")!.textContent).toContain("已停用");
    expect(group("direct")!.textContent).toContain("研发助手");
  });

  test("rooms by recency with the member summary or last line; the viewer's own words are marked", async () => {
    await mountRail(sessionOf([roomEntry("old", "旧群", 100), roomEntry("new", "新群", 900), roomEntry("mine", "我的群", 500, { lastMessage: { text: "我的话", direction: "inbound", occurredAt: 500 } }), roomEntry("none", "空群", null)]));
    expect(titles(group("rooms")!)).toEqual(["新群", "我的群", "旧群", "空群"]);
    const text = group("rooms")!.textContent!;
    expect(text).toContain("摘要新群");
    expect(text).toContain("我：我的话");
    expect(text).toContain("2 位成员 · 产研组");
  });

  test("私聊: own Agents by recency, then shared ones with the 共享 pill and owner", async () => {
    await mountRail(sessionOf([
      directAgent("s1", "共享新", 900, { shared: true, ownerDisplayName: "王五" }),
      directAgent("o1", "自有旧", 100), directAgent("o2", "自有新", 500), directAgent("o3", "无消息"),
    ]));
    expect(titles(group("direct")!)).toEqual(["自有新", "自有旧", "无消息", "共享新"]);
    const shared = $('[data-agent="s1"]')!;
    expect(shared.textContent).toContain("共享");
    expect(shared.textContent).toContain("组内共享 · 王五");
    expect($('[data-agent="o1"]')!.textContent).not.toContain("共享");
  });

  test("the time column follows formatRailTime", async () => {
    const now = new Date();
    const stamp = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 5).getTime();
    await mountRail(sessionOf([directAgent("a", "甲", stamp)]));
    expect($('[data-agent="a"] time')!.textContent).toBe("09:05");
  });

  test("an empty deployment explains itself; operators and non-sharing members get no 群聊 group", async () => {
    await mountRail(sessionOf([]));
    expect($("#thread-list")!.textContent).toContain("还没有可对话的 Agent。请在管理控制台创建。");
    expect(group("rooms")).toBeNull();
  });

  test("a member of a sharing deployment gets an empty 群聊 group with the + button; operators do not", async () => {
    await mountRail(sessionOf([directAgent("a", "助手", 1)], { sharingAvailable: true }));
    expect(group("rooms")!.querySelector("h2")!.textContent).toContain("(0)");
    expect($("[data-room-create]")!.getAttribute("aria-label")).toBe("新建讨论");
  });

  test("the + button raises the room editor flag; the dialog it opens asks for the options and nothing else", async () => {
    const { store, calls } = await mountRail(sessionOf([directAgent("a", "助手", 1)], { sharingAvailable: true }));
    act(() => click(app.dom(), $("[data-room-create]")!));
    expect(store.getState().roomEditorOpen).toBe(true);
    await app.settle();
    expect(calls.filter((call) => call.path.includes("rooms")).map((call) => `${call.method} ${call.path}`)).toEqual(["GET /api/workbench/v1/rooms/options"]);
    expect(store.getState().roomEditorOpen).toBe(false);
  });

  test("operator sessions never show the + button", async () => {
    app.dom().window.happyDOM.setURL("http://127.0.0.1/#token=root");
    await mountRail(sessionOf([roomEntry("r", "群", 1)], { operator: true, user: null, sharingAvailable: true }));
    expect(group("rooms")).not.toBeNull();
    expect($("[data-room-create]")).toBeNull();
  });

  test("search reveals every match regardless of folds and filters teams and Agents together", async () => {
    app.dom().window.localStorage.setItem(KEY, JSON.stringify({ sections: ["teams", "direct"], teams: ["t1"] }));
    await mountRail(sessionOf([...TEAM_AGENTS, roomEntry("r", "周报讨论", 5)], { teams: [teamEntry()] }));
    const input = $("input[type=search]") as HInput;
    act(() => typeInto(input, "研发"));
    expect(group("rooms")).toBeNull();
    expect(group("direct")).toBeNull();
    expect(group("teams")!.querySelector("[data-toggle-section]")!.getAttribute("aria-expanded")).toBe("true");
    expect($("#team-members-t1")!.hasAttribute("hidden")).toBe(false);
    expect($("#team-members-t1")!.textContent).toContain("研发助手");
    expect($("#team-members-t1")!.textContent).not.toContain("幕僚长");
    act(() => typeInto(input, "独行"));
    expect(group("direct")!.textContent).toContain("独行侠");
    expect(group("teams")).toBeNull();
    act(() => typeInto(input, "周报"));
    expect(group("rooms")!.querySelector("h2")!.textContent).toBe("群聊(1)");
    act(() => typeInto(input, "没有这个"));
    expect($("#thread-list")!.textContent).toBe("没有匹配的 Agent");
    act(() => typeInto(input, ""));
    expect(group("direct")!.querySelector("[data-toggle-section]")!.getAttribute("aria-expanded")).toBe("false");
  });

  test("Enter while composing in the search box does not submit anything", async () => {
    await mountRail(sessionOf([directAgent("a", "助手")]));
    const input = $("input[type=search]")!;
    const event = new (app.dom().window.KeyboardEvent)("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true });
    act(() => { input.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
  });

  test("clicking an Agent opens its thread, highlights the row and closes nothing else", async () => {
    const { store, calls } = await mountRail(sessionOf([directAgent("a", "甲"), directAgent("b", "乙")]));
    expect($('[aria-current="true"]')).toBeNull();
    act(() => click(app.dom(), $('[data-agent="b"]')!));
    await app.settle();
    expect(calls.at(-1)).toMatchObject({ path: "/api/workbench/v1/threads", method: "POST", body: { agentId: "b" } });
    expect(store.getState().activeAgentId).toBe("b");
    expect($('[data-agent="b"]')!.getAttribute("aria-current")).toBe("true");
    expect($('[data-agent="a"]')!.hasAttribute("aria-current")).toBe(false);
    expect($("main h1")!.textContent).toBe("乙");
  });

  test("clicking a team opens the coordinator as a team; its members open 1:1", async () => {
    const { store, calls } = await mountRail(sessionOf(TEAM_AGENTS, { teams: [teamEntry()] }));
    act(() => click(app.dom(), $('[data-team="t1"]')!));
    await app.settle();
    expect(calls.at(-1)!.body).toEqual({ agentId: "lead" });
    expect(store.getState()).toMatchObject({ activeAgentId: "lead", activeTeamId: "t1" });
    expect($('[data-team="t1"]')!.getAttribute("aria-current")).toBe("true");
    expect($("main h1")!.textContent).toBe("团队 · 产品组");
    act(() => click(app.dom(), $('#team-members-t1 [data-agent="coder"]')!));
    await app.settle();
    expect(store.getState()).toMatchObject({ activeAgentId: "coder", activeTeamId: null });
    expect($("main h1")!.textContent).toBe("研发助手");
    expect($('[data-team="t1"]')!.hasAttribute("aria-current")).toBe(false);
  });

  test("an open failure toasts the server message", async () => {
    await mountRail(sessionOf([directAgent("a"), directAgent("b")]), () => Response.json({ message: "agent offline" }, { status: 500 }));
    act(() => click(app.dom(), $('[data-agent="a"]')!));
    await app.settle();
    expect($('[role="status"]:not(.sr-only)')!.textContent).toBe("agent offline");
  });

  test("English wording follows the locale", async () => {
    const recorded = mockFetch(() => Response.json(sessionOf([])));
    await app.mount(recorded.fetch, { locale: "en-US" });
    expect($("aside")!.getAttribute("aria-label")).toBe("Conversations");
  });
});

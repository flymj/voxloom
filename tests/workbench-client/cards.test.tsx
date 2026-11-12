import { describe, expect, test } from "bun:test";
import { act } from "react";

import { click } from "../helpers/workbench-dom.ts";
import { useClientDom, waitFor, type HElement } from "../helpers/workbench-client-app.tsx";
import { nativeInput, openComposer } from "../helpers/workbench-client-composer.tsx";
import { openPanels, type Route } from "../helpers/workbench-client-panels.tsx";
import { CARD, cardOf, directAgent, fullCardOf, roomEntry } from "../helpers/workbench-client-fixtures.ts";
import { cardCaption, cardHasContent, cardSearchText } from "../../src/channels/workbench/client/state/cards.ts";
import { popoverPlace } from "../../src/channels/workbench/client/rail/card-place.ts";

const app = useClientDom();
const $ = (selector: string) => app.dom().document.querySelector(selector) as HElement | null;
const $$ = (selector: string) => [...app.dom().document.querySelectorAll(selector)] as HElement[];
const cardRoute = (card = fullCardOf(), seen: string[] = []): Route => (call) => {
  if (!call.path.includes("/agents/") || !call.path.endsWith("/card")) return undefined;
  seen.push(call.path);
  return Response.json({ card });
};
const members = [{ id: "u", kind: "human" as const, handle: "u", displayName: "小李" }, { id: "o:bot", kind: "agent" as const, handle: "bot", displayName: "合同助手", ownerAccountId: "o", agentId: "bot" }];

describe("card helpers", () => {
  test("a caption is the specialty and the first strengths; content means any text or a record", () => {
    expect(cardCaption(CARD, 2)).toBe("合同审阅 · 风险条款 · 违约责任");
    expect(cardCaption(cardOf({ specialty: "" }), 1)).toBe("风险条款");
    expect(cardCaption(null, 2)).toBe("");
    expect(cardHasContent(cardOf({ specialty: "", tagline: "", strengths: [], whenToCall: "", notFor: "", record: "x" }))).toBe(true);
    expect(cardHasContent(cardOf({ specialty: "", tagline: "", strengths: [], whenToCall: "", notFor: "", record: undefined as never }))).toBe(false);
    expect(cardSearchText(CARD)).toContain("违约责任");
  });
});

describe("where a card popover goes", () => {
  const viewport = { width: 1280, height: 800 };
  test("under the button when it fits, over it when the room below is too small, and never taller than the room it has", () => {
    expect(popoverPlace({ right: 275, top: 100, bottom: 124 }, 220, viewport)).toEqual({ left: 19, top: 128, maxHeight: 664 });
    const above = popoverPlace({ right: 275, top: 560, bottom: 584 }, 400, viewport);
    expect(above).toEqual({ left: 19, bottom: 244, maxHeight: 548 });
    expect(above.top).toBeUndefined();
    // A card taller than either side takes the larger one and scrolls inside it.
    expect(popoverPlace({ right: 275, top: 300, bottom: 324 }, 1178, viewport)).toEqual({ left: 19, top: 328, maxHeight: 464 });
  });

  test("it stays inside the viewport sideways on a narrow screen", () => {
    expect(popoverPlace({ right: 40, top: 10, bottom: 34 }, 100, { width: 390, height: 844 }).left).toBe(8);
    expect(popoverPlace({ right: 400, top: 10, bottom: 34 }, 100, { width: 390, height: 844 }).left).toBe(126);
  });
});

describe("the rail", () => {
  test("a row shows the specialty quietly after the name and an info button that opens the compact card", async () => {
    const o = await openPanels(app, { agents: [directAgent("a", "甲", 1, { card: CARD }), directAgent("b", "乙", 2)] });
    const row = $('[data-agent="a"]')!;
    expect(row.querySelector("[data-row-specialty]")!.textContent).toBe("合同审阅");
    expect($('[data-agent="b"]')!.querySelector("[data-row-specialty]")).toBeNull();
    expect($$("[data-card-info]")).toHaveLength(1);
    expect($("[data-card-info]")!.getAttribute("aria-label")).toBe("查看 甲 的名片");
    expect($("[data-card-popover]")).toBeNull();
    await o.click($("[data-card-info]"));
    const popover = $("[data-card-popover]")!;
    expect(popover.textContent).toContain("逐条核对条款");
    expect(popover.textContent).toContain("需要审阅合同文本时");
    expect(popover.textContent).toContain("近30天被委派 6 次");
    expect(o.to("/card")).toHaveLength(0);
  });

  test("a card taller than the room scrolls inside itself, and Escape from inside it puts the focus back on the info button", async () => {
    const o = await openPanels(app, { agents: [directAgent("a", "甲", 1, { card: CARD })] });
    const button = $("[data-card-info]")!;
    await o.click(button);
    const popover = $("[data-card-popover]")!;
    expect(popover.className).toContain("fixed");
    expect(popover.className).toContain("overflow-y-auto");
    expect(popover.style.maxHeight).not.toBe("");
    const full = $("[data-card-full]")!;
    act(() => { full.focus(); });
    act(() => { app.dom().document.dispatchEvent(new (app.dom().window.KeyboardEvent)("keydown", { key: "Escape", bubbles: true, cancelable: true })); app.dom().window.dispatchEvent(new (app.dom().window.KeyboardEvent)("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    await waitFor(() => $("[data-card-popover]") === null, "the popover to close");
    expect(app.dom().document.activeElement).toBe(button);
  });

  test("查看完整名片 loads the full card from the card route into a dialog with tags, hints, examples, facts and the record as given", async () => {
    const seen: string[] = [];
    const o = await openPanels(app, { agents: [directAgent("a", "甲", 1, { card: CARD })], routes: [cardRoute(fullCardOf({ name: "甲" }), seen)] });
    await o.click($("[data-card-info]"));
    await o.click($("[data-card-full]"));
    await waitFor(() => $("[data-full-card]") !== null, "the full card");
    expect(seen).toEqual(["/api/workbench/v1/agents/a/card"]);
    expect($('[role="dialog"] h2')!.textContent).toBe("名片 · 甲");
    const text = $("[data-full-card]")!.textContent!;
    for (const part of ["合同审阅", "风险条款", "何时找它", "不适合", "审阅一份采购合同", "文档解析", "法务知识库", "飞书", "所有者：Alice"]) expect(text).toContain(part);
    expect($$("[data-card-strengths] li").map((tag) => tag.textContent)).toEqual(CARD.strengths);
    expect($("[data-card-record]")!.textContent).toBe(CARD.record!);
  });

  test("an Agent with no record gets the note that this is not a bad sign", async () => {
    const o = await openPanels(app, { agents: [directAgent("a", "甲", 1, { card: cardOf({ record: undefined as never }) })], routes: [cardRoute(fullCardOf({ recordLine: undefined as never }))] });
    await o.click($("[data-card-info]"));
    await o.click($("[data-card-full]"));
    await waitFor(() => $("[data-full-card]") !== null, "the full card");
    expect($("[data-card-record]")).toBeNull();
    expect($("[data-full-card]")!.textContent).toContain("近期没有被委派的记录，这不代表表现不好。");
  });

  test("a shared Agent's card is asked for under its shared id, as one encoded path segment", async () => {
    const seen: string[] = [];
    const o = await openPanels(app, { agents: [directAgent("shared:o:x", "共享", 1, { card: CARD, shared: true })], routes: [cardRoute(fullCardOf(), seen)] });
    await o.click($("[data-card-info]"));
    await o.click($("[data-card-full]"));
    await waitFor(() => seen.length === 1, "the card request");
    expect(seen[0]).toBe("/api/workbench/v1/agents/shared%3Ao%3Ax/card");
  });
});

describe("an Agent without a profile", () => {
  test("shows nothing extra in the rail and no info button", async () => {
    await openPanels(app, { agents: [directAgent("a", "甲", 1), directAgent("b", "乙", 2, { card: cardOf({ specialty: "", tagline: "", strengths: [], whenToCall: "", notFor: "", record: undefined as never }) })] });
    expect($$("[data-row-specialty]")).toHaveLength(0);
    expect($$("[data-card-info]")).toHaveLength(0);
    expect($("[data-agent=\"a\"]")!.textContent).not.toContain("尚未填写");
  });

  test("the full card says the owner has not filled it in and, for the owner, links to the Console Agent page", async () => {
    const empty = { profileFilled: false, specialty: "", tagline: "", intro: "", strengths: [], whenToCall: "", notFor: "", examples: [], skills: [], knowledge: [], tools: [], recordLine: undefined as never };
    const o = await openPanels(app, { agents: [directAgent("a", "甲", 1)], routes: [cardRoute(fullCardOf({ ...empty, isOwner: true }))], url: "http://127.0.0.1:47823/" });
    await o.click($("[data-header-card]"));
    await waitFor(() => $("[data-full-card]") !== null, "the full card");
    expect($("[data-full-card]")!.textContent).toContain("所有者还没有填写这位 Agent 的名片。");
    expect($("[data-card-console]")!.getAttribute("href")).toMatch(/#agents\/a$/u);
    expect($("[data-card-console]")!.getAttribute("href")).toContain("47821");
  });

  test("a viewer who is not the owner gets no link", async () => {
    const o = await openPanels(app, { agents: [directAgent("a", "甲", 1)], routes: [cardRoute(fullCardOf({ profileFilled: false, isOwner: false, strengths: [], specialty: "", tagline: "", intro: "", whenToCall: "", notFor: "", examples: [] }))] });
    await o.click($("[data-header-card]"));
    await waitFor(() => $("[data-full-card]") !== null, "the full card");
    expect($("[data-card-console]")).toBeNull();
  });

  test("a card that cannot be loaded says so", async () => {
    const o = await openPanels(app, { agents: [directAgent("a", "甲", 1)], routes: [(call) => (call.path.endsWith("/card") ? Response.json({ code: "not_found" }, { status: 404 }) : undefined)] });
    await o.click($("[data-header-card]"));
    await waitFor(() => ($("[role=\"dialog\"]")?.textContent ?? "").includes("名片暂不可用"), "the failure note");
  });
});

describe("the header", () => {
  test("the title and the avatar open the full card of the current Agent", async () => {
    const seen: string[] = [];
    const o = await openPanels(app, { agents: [directAgent("a", "甲", 1)], routes: [cardRoute(fullCardOf(), seen)] });
    expect($$("[data-header-card]")).toHaveLength(2);
    // Two controls for one action: the avatar is a pointer shortcut, only the title is a tab stop with a name.
    expect($$("[data-header-card]").map((node) => node.tabIndex)).toEqual([-1, 0]);
    expect($$("[data-header-card]")[0]!.getAttribute("aria-hidden")).toBe("true");
    await o.click($$("[data-header-card]")[1]!);
    await waitFor(() => $("[data-full-card]") !== null, "the full card");
    expect(seen).toEqual(["/api/workbench/v1/agents/a/card"]);
  });

  test("for a room it opens the members with each Agent's compact card, and the full card of one Agent is asked for within the room", async () => {
    const seen: string[] = [];
    const room = roomEntry("r1", "周会", 1, { members, cards: { "o:bot": CARD }, defaultAgentRef: { ownerAccountId: "o", agentId: "bot" } });
    const o = await openPanels(app, { agents: [room], routes: [cardRoute(fullCardOf(), seen)] });
    await o.click($("[data-header-card]"));
    expect($('[role="dialog"] h2')!.textContent).toBe("群成员 · 周会");
    const agent = $('[data-room-agent="o:bot"]')!;
    expect(agent.textContent).toContain("合同助手");
    expect(agent.textContent).toContain("逐条核对条款");
    expect(agent.textContent).toContain("默认回答者");
    expect($('[role="dialog"]')!.textContent).toContain("小李");
    await o.click(agent.querySelector("[data-card-full]") as HElement);
    await waitFor(() => $("[data-full-card]") !== null, "the full card");
    expect(seen).toEqual(["/api/workbench/v1/agents/room%3Ar1%3Ao%3Abot/card"]);
  });
});

describe("the room dialog's Agent choices", () => {
  test("each Agent shows its specialty and up to three strengths", async () => {
    const options = { groups: [{ groupId: "g1", name: "产研组", members: [{ userId: "alice", displayName: "Alice" }],
      agents: [{ ownerAccountId: "bob", agentId: "h", name: "助手", ownerDisplayName: "Bob", card: CARD }, { ownerAccountId: "bob", agentId: "k", name: "空白", ownerDisplayName: "Bob" }] }] };
    const o = await openPanels(app, { agents: [directAgent("a", "甲", 1)], session: { sharingAvailable: true }, routes: [(call) => (call.path.endsWith("/rooms/options") ? Response.json(options) : undefined)] });
    await o.click($("[data-room-create]"));
    const rows = $$('[role="dialog"] [role="checkbox"]').map((row) => row.textContent);
    expect(rows).toContain("助手 · Bob合同审阅 · 风险条款 · 违约责任 · 保密协议");
    expect(rows).toContain("空白 · Bob");
  });
});

describe("the @ menu and the chips", () => {
  const roomOf = () => openComposer(app, { agents: [roomEntry("r1", "周会", 1, { members, cards: { "o:bot": CARD } })], open: "r1" });

  test("each Agent row shows the specialty and two strengths, and the chip carries them", async () => {
    const o = await roomOf();
    expect($("[data-mention=\"bot\"] [data-chip-caption]")!.textContent).toBe("合同审阅 · 风险条款 · 违约责任");
    nativeInput(app, o.textarea(), "@");
    expect($$('[role="option"] [data-menu-caption]').map((node) => node.textContent)).toEqual(["合同审阅 · 风险条款 · 违约责任"]);
  });

  test("filtering also matches the specialty and every strength, not only the name", async () => {
    const o = await roomOf();
    for (const query of ["合同", "保密", "采购"]) {
      nativeInput(app, o.textarea(), `@${query}`);
      expect($$('[role="option"]')).toHaveLength(1);
    }
    nativeInput(app, o.textarea(), "@不存在");
    expect($$('[role="option"]')).toHaveLength(0);
    nativeInput(app, o.textarea(), "@bot");
    expect($$('[role="option"]')).toHaveLength(1);
    act(() => click(app.dom(), $$('[role="option"]')[0]!));
    expect(o.textarea().value).toBe("@bot ");
  });

  test("an Agent without a card keeps a plain row", async () => {
    const o = await openComposer(app, { agents: [roomEntry("r1", "周会", 1, { members })], open: "r1" });
    nativeInput(app, o.textarea(), "@");
    expect($$('[role="option"]')).toHaveLength(1);
    expect($$("[data-menu-caption]")).toHaveLength(0);
    expect($("[data-chip-caption]")).toBeNull();
  });
});

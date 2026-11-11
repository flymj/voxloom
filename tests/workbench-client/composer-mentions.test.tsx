import { describe, expect, test } from "bun:test";
import { act } from "react";

import { parseWorkbenchMention } from "../../src/channels/workbench/team.ts";
import { mentionChoicesForQuery, mentionQueryAt, mentionRanges } from "../../src/channels/workbench/client/omb/lib/mentions.ts";
import type { WorkbenchStoredMessage } from "../../src/channels/workbench/client/transport/types.ts";
import { click } from "../helpers/workbench-dom.ts";
import { useClientDom, type HElement } from "../helpers/workbench-client-app.tsx";
import { composition, keyDown, nativeInput, openComposer } from "../helpers/workbench-client-composer.tsx";
import { directAgent, roomEntry, teamEntry, TEAM_AGENTS } from "../helpers/workbench-client-fixtures.ts";

const app = useClientDom();
const $ = (selector: string) => app.dom().document.querySelector(selector) as HElement | null;
const $$ = (selector: string) => [...app.dom().document.querySelectorAll(selector)] as HElement[];
const chips = () => $$("[data-mention]").map((chip) => chip.dataset["mention"]);
const options = () => $$('[role="option"]');
const teamOpen = () => openComposer(app, { agents: TEAM_AGENTS, teams: [teamEntry()], open: "lead", team: "t1" });

describe("mention logic", () => {
  test("query at the caret needs a boundary before the at-sign and stays short", () => {
    expect(mentionQueryAt("请 @研发", 5)).toEqual({ start: 2, query: "研发" });
    expect(mentionQueryAt("mail a@b", 8)).toBeNull();
    expect(mentionQueryAt("（@研", 3)).toEqual({ start: 1, query: "研" });
    expect(mentionQueryAt("@a b@c", 6)).toBeNull();
    expect(mentionQueryAt(`@${"x".repeat(25)}`, 26)).toBeNull();
    expect(mentionChoicesForQuery([{ name: "研发助手" }, { name: "幕僚长" }], "研").map((c) => c.name)).toEqual(["研发助手"]);
    expect(mentionChoicesForQuery([{ name: "幕僚长" }], "幕僚长 ")).toEqual([]);
  });

  test("ranges: longest name wins, a longer word does not match, agrees with the server's leading mention", () => {
    const peers = [{ name: "研发" }, { name: "研发助手" }];
    expect(mentionRanges("@研发助手 看", peers)).toEqual([{ start: 0, end: 5 }]);
    expect(mentionRanges("@研发助手们", [{ name: "研发助手" }])).toEqual([]);
    expect(mentionRanges("x@研发", peers)).toEqual([]);
    for (const text of ["@研发助手 请看", "@Bot_1 hi", "  @幕僚长\n做事"]) {
      const parsed = parseWorkbenchMention(text)!;
      const at = text.indexOf("@");
      expect(mentionRanges(text, [{ name: parsed.token }])[0]).toEqual({ start: at, end: at + parsed.token.length + 1 });
    }
  });
});

describe("mention chips", () => {
  test("a team offers its other openable members; a click appends @name and a space, focusing the box", async () => {
    const o = await teamOpen();
    expect(chips()).toEqual(["研发助手"]);
    act(() => click(app.dom(), $("[data-mention]")!));
    expect(o.textarea().value).toBe("@研发助手 ");
    expect(app.dom().document.activeElement).toBe(o.textarea());
    nativeInput(app, o.textarea(), "请看");
    act(() => click(app.dom(), $("[data-mention]")!));
    expect(o.textarea().value).toBe("请看 @研发助手 ");
    expect(o.store.getState().drafts["agent:lead"]).toBe("请看 @研发助手 ");
  });

  test("a plain Agent offers every other own Agent; a room offers its Agent handles", async () => {
    await openComposer(app, { agents: [directAgent("a", "甲"), directAgent("b", "乙"), directAgent("c", "丙")] });
    expect(chips()).toEqual(["乙", "丙"]);
  });

  test("room chips are the Agent members' handles", async () => {
    const o = await openComposer(app, { agents: [roomEntry("r1", "周会", 1)], open: "r1" });
    expect(chips()).toEqual(["bot"]);
    act(() => click(app.dom(), $("[data-mention]")!));
    expect(o.textarea().value).toBe("@bot ");
  });
});

describe("the @ menu", () => {
  test("typing @ opens it with the colleagues; typing narrows it; a click picks", async () => {
    const o = await openComposer(app, { agents: [...TEAM_AGENTS.slice(0, 2), directAgent("q", "乙乙")], teams: [], open: "lead" });
    nativeInput(app, o.textarea(), "你好 @");
    expect($('[role="listbox"]')!.getAttribute("aria-label")).toBe("提及同事");
    expect(options().map((option) => option.querySelector("span span")!.textContent)).toEqual(["研发助手", "乙乙"]);
    nativeInput(app, o.textarea(), "你好 @乙");
    expect(options().map((option) => option.querySelector("span span")!.textContent)).toEqual(["乙乙"]);
    act(() => click(app.dom(), options()[0]!));
    expect(o.textarea().value).toBe("你好 @乙乙 ");
    expect(o.posts()).toHaveLength(0);
  });

  test("arrows move and wrap, Enter and Tab pick without sending, Escape dismisses until the next edit", async () => {
    const o = await teamOpen();
    o.context.dispatch({ type: "draft/set", conversationId: "agent:lead", text: "" });
    nativeInput(app, o.textarea(), "@");
    expect(options()).toHaveLength(1);
    expect(keyDown(app, o.textarea(), { key: "ArrowDown" }).defaultPrevented).toBe(true);
    expect(options()[0]!.getAttribute("aria-selected")).toBe("true");
    expect(keyDown(app, o.textarea(), { key: "Escape" }).defaultPrevented).toBe(true);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 260)); });
    expect($('[role="listbox"]')).toBeNull();
    nativeInput(app, o.textarea(), "@研");
    expect(options()).toHaveLength(1);
    expect(keyDown(app, o.textarea(), { key: "Enter", keyCode: 13 }).defaultPrevented).toBe(true);
    expect(o.textarea().value).toBe("@研发助手 ");
    expect(o.posts()).toHaveLength(0);
    nativeInput(app, o.textarea(), "说 @");
    keyDown(app, o.textarea(), { key: "Tab" });
    expect(o.textarea().value).toBe("说 @研发助手 ");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 260)); });
  });

  test("while an input method composes, Enter and the arrows are left to it", async () => {
    const o = await teamOpen();
    nativeInput(app, o.textarea(), "@");
    keyDown(app, o.textarea(), { key: "Enter", keyCode: 229 });
    composition(app, o.textarea(), "compositionstart");
    expect(keyDown(app, o.textarea(), { key: "ArrowDown", keyCode: 40 }).defaultPrevented).toBe(false);
    expect(keyDown(app, o.textarea(), { key: "Enter", keyCode: 13 }).defaultPrevented).toBe(false);
    composition(app, o.textarea(), "compositionend");
    expect(o.textarea().value).toBe("@");
    expect(o.posts()).toHaveLength(0);
  });

  test("a direct Agent with no colleagues opens no menu", async () => {
    const o = await openComposer(app, { agents: [directAgent("a", "甲")] });
    nativeInput(app, o.textarea(), "@");
    expect($('[role="listbox"]')).toBeNull();
  });
});

describe("mentions in rendered messages", () => {
  const msg = (text: string): WorkbenchStoredMessage => ({ messageId: "m1", direction: "assistant", actorId: "lead", actorDisplayName: "幕僚长", text, messageType: "text", occurredAt: Date.now() });

  test("a colleague's name after an at-sign is marked as a text element; code, links and mid-word are not", async () => {
    await openComposer(app, {
      agents: TEAM_AGENTS, teams: [teamEntry()], open: "lead", team: "t1",
      messages: [msg("@研发助手 请看 (@研发助手) `@研发助手` [@研发助手](https://x.y/) a@研发助手 <b>x</b>")],
    });
    const marked = $$("[data-transcript] .mention-highlight");
    expect(marked.map((node) => node.textContent)).toEqual(["@研发助手", "@研发助手"]);
    expect(marked.every((node) => node.tagName === "SPAN")).toBe(true);
    expect($("[data-transcript] b")).toBeNull();
    expect($("[data-transcript]")!.textContent).toContain("<b>x</b>");
  });

  test("with no colleagues nothing is marked", async () => {
    await openComposer(app, { agents: [directAgent("a", "甲")], messages: [msg("@甲 你好")] });
    expect($$(".mention-highlight")).toHaveLength(0);
  });
});

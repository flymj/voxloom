import { describe, expect, test } from "bun:test";
import { act } from "react";

import { openAgent } from "../../src/channels/workbench/client/state/actions.ts";
import { click } from "../helpers/workbench-dom.ts";
import { useClientDom, type HElement } from "../helpers/workbench-client-app.tsx";
import { composition, keyDown, nativeInput, openComposer } from "../helpers/workbench-client-composer.tsx";
import { directAgent, roomEntry, teamEntry, TEAM_AGENTS } from "../helpers/workbench-client-fixtures.ts";

const app = useClientDom();
const $ = (selector: string) => app.dom().document.querySelector(selector) as HElement | null;
const $$ = (selector: string) => [...app.dom().document.querySelectorAll(selector)] as HElement[];
const rows = () => $$("[data-transcript] > article").map((row) => row.textContent ?? "");

describe("keys", () => {
  test("Enter, Ctrl+Enter and Cmd+Enter send; Shift+Enter keeps the newline", async () => {
    const o = await openComposer(app);
    nativeInput(app, o.textarea(), "一");
    expect(keyDown(app, o.textarea(), { key: "Enter", shiftKey: true }).defaultPrevented).toBe(false);
    expect(o.posts()).toHaveLength(0);
    for (const [index, modifier] of [{}, { ctrlKey: true }, { metaKey: true }].entries()) {
      nativeInput(app, o.textarea(), `消息${index}`);
      expect(keyDown(app, o.textarea(), { key: "Enter", keyCode: 13, ...modifier }).defaultPrevented).toBe(true);
      await app.settle();
    }
    expect(o.posts().map((call) => call.body)).toEqual([{ text: "消息0" }, { text: "消息1" }, { text: "消息2" }]);
  });

  test("Enter never sends while an input method composes: isComposing, keyCode 229, compositionstart..end, the late Safari Enter", async () => {
    const o = await openComposer(app);
    nativeInput(app, o.textarea(), "你好");
    keyDown(app, o.textarea(), { key: "Enter", keyCode: 13, isComposing: true });
    keyDown(app, o.textarea(), { key: "Enter", keyCode: 229 });
    composition(app, o.textarea(), "compositionstart");
    keyDown(app, o.textarea(), { key: "Enter", keyCode: 13 });
    composition(app, o.textarea(), "compositionend");
    keyDown(app, o.textarea(), { key: "Enter", keyCode: 229 });
    await app.settle();
    expect(o.posts()).toHaveLength(0);
    expect(o.textarea().value).toBe("你好");
    keyDown(app, o.textarea(), { key: "Enter", keyCode: 13 });
    await app.settle();
    expect(o.posts()).toHaveLength(1);
  });

  test("a composition that starts before the composer exists is still seen: the guard listens on the document", async () => {
    const o = await openComposer(app);
    nativeInput(app, o.textarea(), "x");
    composition(app, app.dom().document.body, "compositionstart");
    keyDown(app, o.textarea(), { key: "Enter", keyCode: 13 });
    expect(o.posts()).toHaveLength(0);
    composition(app, app.dom().document.body, "compositionend");
  });

  test("a key the IME bundle consumes in the capture phase never reaches the composer", async () => {
    const o = await openComposer(app);
    nativeInput(app, o.textarea(), "ni");
    const consume = (event: { preventDefault(): void; stopPropagation(): void }) => { event.preventDefault(); event.stopPropagation(); };
    app.dom().document.addEventListener("keydown", consume as never, true);
    try {
      keyDown(app, o.textarea(), { key: "Enter", keyCode: 13 });
    } finally {
      (app.dom().document as unknown as EventTarget).removeEventListener("keydown", consume as never, true);
    }
    expect(o.posts()).toHaveLength(0);
    expect(o.textarea().value).toBe("ni");
  });

  test("blank text does not send, and a send in flight blocks a second Enter", async () => {
    let release: () => void = () => {};
    const o = await openComposer(app, { post: () => new Promise((resolve) => { release = () => resolve(Response.json({ inboxId: "in-1" }, { status: 202 })); }) });
    nativeInput(app, o.textarea(), "  \n ");
    keyDown(app, o.textarea(), { key: "Enter" });
    expect(o.posts()).toHaveLength(0);
    nativeInput(app, o.textarea(), "第一条");
    keyDown(app, o.textarea(), { key: "Enter" });
    nativeInput(app, o.textarea(), "第二条");
    keyDown(app, o.textarea(), { key: "Enter" });
    expect(o.posts()).toHaveLength(1);
    expect(o.textarea().value).toBe("第二条");
    await act(async () => { release(); });
    await app.settle();
  });
});

describe("sending", () => {
  test("the draft is trimmed, cleared and posted; the row, the spinner and the status come from the send in flight", async () => {
    let release: () => void = () => {};
    const o = await openComposer(app, { post: () => new Promise((resolve) => { release = () => resolve(Response.json({ inboxId: "in-9", duplicate: false, transportEventId: "t" }, { status: 202 })); }) });
    nativeInput(app, o.textarea(), "  你好 **世界**\n");
    expect(o.sendButton().disabled).toBe(false);
    keyDown(app, o.textarea(), { key: "Enter" });
    expect(o.posts()[0]!.path).toBe("/api/workbench/v1/conversations/agent%3Aa/messages");
    expect(o.posts()[0]!.body).toEqual({ text: "你好 **世界**" });
    expect(o.textarea().value).toBe("");
    expect(o.sendButton().disabled).toBe(true);
    expect(o.sendButton().getAttribute("aria-busy")).toBe("true");
    expect(o.sendButton().querySelector(".animate-spin")).not.toBeNull();
    expect($("[data-stage-status]")!.textContent).toContain("正在发送");
    expect(rows().some((row) => row.includes("你好"))).toBe(false);
    await act(async () => { release(); });
    await app.settle();
    expect(rows()[0]).toContain("你好 世界");
    expect(o.sendButton().getAttribute("aria-busy")).toBeNull();
    expect(o.store.getState().conversations["agent:a"]!.submitting).toBe(false);
    expect(o.store.getState().conversations["agent:a"]!.messages[0]).toMatchObject({ messageId: "in-9", direction: "inbound", actorId: "local-operator", actorDisplayName: "我" });
  });

  test("the stream's own inbound for the accepted message adds nothing, whichever arrives first", async () => {
    const o = await openComposer(app);
    nativeInput(app, o.textarea(), "一");
    keyDown(app, o.textarea(), { key: "Enter" });
    await app.settle();
    o.event("agent:a", { type: "inbound", inboxId: "in-1", text: "一", senderId: "local-operator", senderDisplayName: "我" });
    expect(o.store.getState().conversations["agent:a"]!.messages.filter((message) => message.messageId === "in-1")).toHaveLength(1);

  });

  test("and when the stream's inbound arrives before the answer to the POST", async () => {
    let release: () => void = () => {};
    const early = await openComposer(app, { post: () => new Promise((resolve) => { release = () => resolve(Response.json({ inboxId: "in-2" }, { status: 202 })); }) });
    nativeInput(app, early.textarea(), "二");
    keyDown(app, early.textarea(), { key: "Enter" });
    early.event("agent:a", { type: "inbound", inboxId: "in-2", text: "二", senderId: "u", senderDisplayName: "u" });
    await act(async () => { release(); });
    await app.settle();
    expect(early.store.getState().conversations["agent:a"]!.messages.filter((message) => message.messageId === "in-2")).toHaveLength(1);
  });

  test("a refused send leaves a notice with the reason, gives the text back as the draft, and retry removes the notice", async () => {
    const o = await openComposer(app, { post: () => Response.json({ code: "INVALID_INPUT", message: "x" }, { status: 400 }) });
    nativeInput(app, o.textarea(), "要发的话");
    keyDown(app, o.textarea(), { key: "Enter" });
    await app.settle();
    const notice = $('[data-row="notice"]')!;
    expect(notice.textContent).toContain(" · 消息未送出");
    expect(o.textarea().value).toBe("要发的话");
    expect(o.store.getState().conversations["agent:a"]).toMatchObject({ submitting: false, busy: null });
    expect(o.sendButton().disabled).toBe(false);
    nativeInput(app, o.textarea(), "改过的话");
    act(() => click(app.dom(), $("[data-retry]")!));
    expect($('[data-row="notice"]')).toBeNull();
    expect(o.textarea().value).toBe("要发的话");
    expect(app.dom().document.activeElement).toBe(o.textarea());
  });

  test("a failure keeps what was typed while the send was out", async () => {
    const o = await openComposer(app, { post: () => Response.json({ message: "服务繁忙" }, { status: 503 }) });
    nativeInput(app, o.textarea(), "旧");
    keyDown(app, o.textarea(), { key: "Enter" });
    nativeInput(app, o.textarea(), "新");
    await app.settle();
    expect(o.textarea().value).toBe("新");
    expect($('[data-row="notice"]')!.textContent).toContain("服务繁忙 · 消息未送出");
    act(() => click(app.dom(), $("[data-retry]")!));
    expect(o.textarea().value).toBe("旧");
  });

  test("a reply that arrives after switching conversation changes nothing", async () => {
    let release: () => void = () => {};
    const o = await openComposer(app, { post: () => new Promise((resolve) => { release = () => resolve(Response.json({ inboxId: "late" }, { status: 202 })); }) });
    nativeInput(app, o.textarea(), "x");
    keyDown(app, o.textarea(), { key: "Enter" });
    await act(async () => { await openAgent(o.context, "b", null); });
    await act(async () => { release(); });
    await app.settle();
    expect(Object.keys(o.store.getState().conversations)).toEqual(["agent:b"]);
    expect(o.store.getState().conversations["agent:b"]!.messages).toEqual([]);
  });

  test("a 401 ends the session and leaves no notice", async () => {
    const gone = await openComposer(app, { post: () => Response.json({}, { status: 401 }) });
    nativeInput(app, gone.textarea(), "y");
    keyDown(app, gone.textarea(), { key: "Enter" });
    await app.settle();
    expect(gone.store.getState().auth.phase).toBe("signed-out");
    expect($('[data-row="notice"]')).toBeNull();
  });
});

describe("drafts and states", () => {
  test("each conversation keeps its own draft for the session", async () => {
    const o = await openComposer(app);
    nativeInput(app, o.textarea(), "写给甲");
    await act(async () => { await openAgent(o.context, "b", null); });
    await app.settle();
    expect(o.textarea().value).toBe("");
    nativeInput(app, o.textarea(), "写给乙");
    await act(async () => { await openAgent(o.context, "a", null); });
    await app.settle();
    expect(o.textarea().value).toBe("写给甲");
    expect(o.store.getState().drafts).toEqual({ "agent:a": "写给甲", "agent:b": "写给乙" });
    expect(app.dom().window.localStorage.length).toBe(0);
    act(() => o.context.dispatch({ type: "session/cleared" }));
    expect(o.store.getState().drafts).toEqual({});
  });

  test("with nothing open the box is disabled and asks for an Agent; the send button needs text", async () => {
    const o = await openComposer(app, { agents: [directAgent("a", "甲"), directAgent("b", "乙")], open: "a" });
    act(() => o.context.dispatch({ type: "conversation/closed" }));
    await app.settle();
    expect(o.textarea().disabled).toBe(true);
    expect(o.textarea().placeholder).toBe("先选择一个 Agent");
    expect(o.sendButton().disabled).toBe(true);
    await act(async () => { await openAgent(o.context, "a", null); });
    await app.settle();
    expect(o.textarea().disabled).toBe(false);
    expect(o.sendButton().disabled).toBe(true);
    nativeInput(app, o.textarea(), " ");
    expect(o.sendButton().disabled).toBe(true);
    nativeInput(app, o.textarea(), "好");
    expect(o.sendButton().disabled).toBe(false);
  });

  test("placeholder of an Agent with no colleagues", async () => {
    const o = await openComposer(app, { agents: [directAgent("a", "甲")] });
    expect(o.textarea().placeholder).toBe("给 甲 发消息");
  });

  test("placeholder of an Agent with colleagues", async () => {
    const o = await openComposer(app, { agents: [directAgent("a", "甲"), directAgent("b", "乙")] });
    expect(o.textarea().placeholder).toBe("给 甲 发消息，或 @同事 转交");
  });

  test("placeholder of a team", async () => {
    const o = await openComposer(app, { agents: TEAM_AGENTS, teams: [teamEntry()], open: "lead", team: "t1" });
    expect(o.textarea().placeholder).toBe("给 团队 产品组 发消息，或 @同事 转交");
  });

  test("placeholder of a room", async () => {
    const o = await openComposer(app, { agents: [roomEntry("r1", "周会", 1)], open: "r1" });
    expect(o.textarea().placeholder).toBe("在 周会 讨论，@Agent 请它回复");
  });

  test("a shared Agent offers no colleagues", async () => {
    const shared = directAgent("s", "共享甲", null, { shared: true, ownerDisplayName: "产研组", groupId: "g" });
    const o = await openComposer(app, { agents: [shared, directAgent("b", "乙")], open: "s" });
    expect(o.textarea().placeholder).toBe("给 共享甲 发消息");
    expect($("[data-mention-chips]")).toBeNull();
  });
});

describe("autosize", () => {
  test("the height follows the text up to the stylesheet's max-height", async () => {
    const o = await openComposer(app);
    const input = o.textarea();
    input.style.maxHeight = "120px";
    let scrollHeight = 60;
    Object.defineProperty(input, "scrollHeight", { get: () => scrollHeight, configurable: true });
    nativeInput(app, input, "一行");
    expect(input.style.height).toBe("60px");
    scrollHeight = 400;
    nativeInput(app, input, "很多行\n".repeat(20));
    expect(input.style.height).toBe("120px");
    scrollHeight = 30;
    nativeInput(app, input, "");
    expect(input.style.height).toBe("30px");
  });
});

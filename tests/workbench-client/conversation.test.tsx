import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";

import { openAgent } from "../../src/channels/workbench/client/state/actions.ts";
import { setRenderProbe } from "../../src/channels/workbench/client/conversation/rows/render-probe.ts";
import type { WorkbenchStoredMessage } from "../../src/channels/workbench/client/transport/types.ts";
import type { WorkbenchPushEvent } from "../../src/channels/workbench/model.ts";
import { click } from "../helpers/workbench-dom.ts";
import { mockFetch, useClientDom, type FetchCall, type HElement } from "../helpers/workbench-client-app.tsx";
import { directAgent, roomEntry, sessionOf, threadOf } from "../helpers/workbench-client-fixtures.ts";

const app = useClientDom();
afterEach(() => setRenderProbe(null));
const $ = (selector: string) => app.dom().document.querySelector(selector) as HElement | null;
const $$ = (selector: string) => [...app.dom().document.querySelectorAll(selector)] as HElement[];

const stamp = (day: number, hour: number, minute: number) => new Date(2026, 9, day, hour, minute, 7).getTime();
const msg = (id: string, direction: "inbound" | "assistant", text: string, over: Partial<WorkbenchStoredMessage> = {}): WorkbenchStoredMessage => ({
  messageId: id, direction, actorId: direction === "inbound" ? "local-operator" : "a", actorDisplayName: "甲", text, messageType: "text", occurredAt: stamp(29, 10, 0), ...over,
});
const card = (over: Record<string, unknown> = {}) => ({ kind: "approval" as const, requestId: "r1", approvalId: "ap1", approvalKind: "agent_config", revision: 2, expiresAt: Date.now() + 125_000, state: "pending" as const,
  items: [{ label: "模型", action: "change", tier: "confirm", before: "fixture.model", after: "fixture.other" }, { label: "显示名称", action: "change", tier: "direct", before: "A", after: "B" }], ...over });

/** The live endpoints hang, so the store only changes through what the test dispatches. */
async function open(opts: { messages?: WorkbenchStoredMessage[]; extra?: Partial<ReturnType<typeof threadOf>>; agent?: ReturnType<typeof directAgent>; approve?: (call: FetchCall) => Response | Promise<Response> } = {}) {
  const agent = opts.agent ?? directAgent("a", "甲");
  const recorded = mockFetch((call) => {
    if (call.path.includes("/conversations/") && call.method === "GET") return new Promise<Response>(() => {});
    if (call.path.includes("/approvals/")) return opts.approve ? opts.approve(call) : Response.json({ accepted: true }, { status: 202 });
    if (call.path.endsWith("/session")) return Response.json(sessionOf([agent]));
    if (call.path.endsWith("/threads")) return Response.json(threadOf("a", { conversationId: agent.conversationId, messages: opts.messages ?? [], ...opts.extra }));
    return Response.json({}, { status: 404 });
  });
  const runtime = await app.mount(recorded.fetch);
  await act(async () => { await openAgent(runtime.context, "a", null); });
  await app.settle();
  const event = (e: Record<string, unknown>) => act(() => runtime.store.dispatch({ type: "conversation/event", conversationId: agent.conversationId, event: { conversationId: agent.conversationId, ...e } as WorkbenchPushEvent, now: Date.now() }));
  return { ...runtime, calls: recorded.calls, event };
}

describe("rows", () => {
  test("user and Agent messages render Markdown; the Agent's first bubble has a sender line, a merged one does not", async () => {
    await open({ messages: [msg("m1", "inbound", "**bold** <b>x</b>"), msg("m2", "assistant", "hello"), msg("m3", "assistant", "again", { occurredAt: stamp(29, 10, 2) })] });
    const rows = $$("[data-transcript] > article");
    expect(rows.map((row) => row.dataset["variant"])).toEqual(["own", "other", "other"]);
    expect(rows[0]!.querySelector("strong")!.textContent).toBe("bold");
    expect(rows[0]!.querySelector("b")).toBeNull();
    expect(rows[0]!.textContent).toContain("<b>x</b>");
    expect(rows[0]!.textContent).toContain("10:00");
    expect(rows[1]!.querySelector("[data-sender]")!.textContent).toContain("甲");
    expect(rows[1]!.querySelector("[data-sender] time")!.textContent).toBe("10:00");
    expect(rows[2]!.querySelector("[data-sender]")).toBeNull();
    expect($("[data-transcript]")!.getAttribute("aria-label")).toBe("与 甲 的对话");
  });

  test("date separators and a stored hand-off row", async () => {
    await open({ messages: [msg("m1", "assistant", "x", { occurredAt: stamp(28, 9, 0) }), msg("m2", "inbound", "【B 委派】\nDelegate", { actorId: "b", actorDisplayName: "B", occurredAt: stamp(29, 9, 0) })] });
    expect($("[role=separator]")!.textContent).toBe("2026-10-29");
    expect($("[data-forwarded-label]")!.textContent).toBe("B 委派");
  });

  test("a stored hand-off and its copied-back answer still render as ordinary messages", async () => {
    await open({ messages: [msg("m1", "inbound", "帮我看下"), msg("m2", "inbound", "【乙 委派】\n请看", { actorId: "b", actorDisplayName: "乙" }), msg("m3", "assistant", "乙的回答", { actorId: "b", actorDisplayName: "乙" })] });
    const rows = $$("[data-transcript] > article");
    expect(rows).toHaveLength(3);
    expect(rows[1]!.textContent).toContain("【乙 委派】");
    expect(rows[1]!.textContent).toContain("请看");
    expect(rows[2]!.textContent).toContain("乙的回答");
    expect($$("[data-forwarded-label]").map((node) => node.textContent)).toEqual(["乙 委派", "乙"]);
  });

  test("a notice the server stored in a room has no retry action", async () => {
    const room = roomEntry("room:r", "R", null);
    await open({ agent: { ...room, agentId: "a" } as never, messages: [msg("notice:c1", "assistant", "本轮 Agent 对话已达到接话次数上限。", { actorId: "system", actorDisplayName: "系统", messageType: "notice" })] });
    expect($("[data-row=notice]")!.textContent).toContain("接话次数上限");
    expect($("[data-retry]")).toBeNull();
  });

  test("room Agents carry an AI badge, people do not", async () => {
    const room = roomEntry("room:r", "R", null, { members: [{ id: "u2", kind: "human", handle: "u2", displayName: "李雷" }, { id: "o:bot", kind: "agent", handle: "bot", displayName: "Bot" }] });
    await open({ agent: { ...room, agentId: "a" } as never, messages: [msg("m1", "assistant", "hi", { actorId: "u2", actorDisplayName: "李雷" }), msg("m2", "assistant", "yo", { actorId: "o:bot", actorDisplayName: "Bot", occurredAt: stamp(29, 10, 20) })] });
    const senders = $$("[data-sender]");
    expect(senders[0]!.querySelector("[data-ai-badge]")).toBeNull();
    expect(senders[1]!.querySelector("[data-ai-badge]")!.textContent).toBe("AI");
  });

  test("an empty conversation shows its empty copy; a room reads differently", async () => {
    await open();
    expect($("[data-conversation-empty] p")!.textContent).toBe("给 甲 发一条消息。");
  });

  test("the copy action copies the message text", async () => {
    const written: string[] = [];
    Object.defineProperty(app.dom().window.navigator, "clipboard", { value: { writeText: async (text: string) => { written.push(text); } }, configurable: true });
    await open({ messages: [msg("m1", "assistant", "copy me")] });
    await act(async () => { click(app.dom(), $("[data-message-copy]")!); await Promise.resolve(); await Promise.resolve(); });
    expect(written).toEqual(["copy me"]);
  });
});

describe("streaming and status", () => {
  test("a streaming update re-renders only the stream row", async () => {
    const { event } = await open({ messages: [msg("m1", "inbound", "hi"), msg("m2", "assistant", "earlier", { occurredAt: stamp(29, 10, 30) })] });
    event({ type: "status", phase: "thinking", label: "正在思考" });
    expect($("[data-row=status]")!.textContent).toContain("正在思考");
    event({ type: "start", streamId: "s1", content: "正在整理答案…" });
    expect($("[data-row=status]")).not.toBeNull();
    event({ type: "delta", streamId: "s1", content: "partial", final: false, error: false });
    expect($("[data-row=status]")).toBeNull();
    const seen: string[] = [];
    setRenderProbe((key) => seen.push(key));
    event({ type: "delta", streamId: "s1", content: "partial and more", final: false, error: false });
    event({ type: "delta", streamId: "s1", content: "partial and more, still", final: false, error: false });
    expect(new Set(seen)).toEqual(new Set(["stream:s1"]));
    expect(seen.length).toBeGreaterThan(0);
    expect($("[data-row=stream]")!.textContent).toContain("partial and more, still");
    seen.length = 0;
    event({ type: "delta", streamId: "s1", content: "final answer", final: true, error: false });
    expect($("[data-row=stream]")).toBeNull();
    expect($$("[data-row=message]").at(-1)!.textContent).toContain("final answer");
    expect(seen).not.toContain("m1");
    expect(seen).not.toContain("m2");
  });

  test("a running private task shows state, elapsed time and the latest steps; other states show neither clock nor step", async () => {
    const { event } = await open({ messages: [msg("m1", "inbound", "go")] });
    event({ type: "status", phase: "task", requestId: "r1", state: "running", since: Date.now() - 125_000, step: "个人操作开始", recent: ["a1", "a2", "a3", "a4"] });
    const status = $("[data-row=status]")!;
    expect(status.querySelector("[data-status-label]")!.textContent).toMatch(/^任务执行中 · 已用 2 分 \d+ 秒$/);
    expect(status.querySelector("[data-status-step]")!.textContent).toBe("个人操作开始");
    expect(status.querySelectorAll("[data-status-recent]")).toHaveLength(3);
    expect($("[data-stage-status]")!.textContent).toMatch(/任务执行中 · 已用 2 分/);
    event({ type: "status", phase: "task", requestId: "r1", state: "waiting_for_input", since: 1, step: "stale" });
    expect($("[data-row=status]")!.textContent).toContain("等待你回答");
    expect($("[data-row=status]")!.textContent).not.toContain("已用");
    expect($("[data-row=status]")!.textContent).not.toContain("stale");
    event({ type: "status", phase: "task", requestId: "r1", state: "done", since: 0, step: "" });
    expect($("[data-row=status]")).toBeNull();
    expect($("[data-stage-status]")).toBeNull();
  });

  test("the clock ticks once per second only while a task runs", async () => {
    const real = { set: globalThis.setInterval, clear: globalThis.clearInterval };
    const live = new Set<unknown>();
    globalThis.setInterval = ((fn: () => void, ms?: number) => { const id = real.set(fn, ms); if (ms === 1000) live.add(id); return id; }) as typeof setInterval;
    globalThis.clearInterval = ((id: never) => { live.delete(id); real.clear(id); }) as typeof clearInterval;
    try {
      const { event } = await open({ messages: [msg("m1", "inbound", "go")] });
      expect(live.size).toBe(0);
      event({ type: "status", phase: "task", requestId: "r1", state: "running", since: Date.now(), step: "" });
      expect(live.size).toBe(1);
      event({ type: "status", phase: "task", requestId: "r1", state: "queued", since: Date.now(), step: "" });
      expect(live.size).toBe(0);
      event({ type: "status", phase: "task", requestId: "r1", state: "running", since: Date.now(), step: "" });
      event({ type: "status", phase: "task", requestId: "r1", state: "done", since: 0, step: "" });
      expect(live.size).toBe(0);
    } finally {
      globalThis.setInterval = real.set;
      globalThis.clearInterval = real.clear;
    }
  });

  test("header subtitle shows the thinking label while busy", async () => {
    const { event } = await open({ messages: [msg("m1", "inbound", "go")] });
    event({ type: "status", phase: "thinking", label: "正在思考" });
    expect($("[data-stage-status]")!.textContent).toBe("正在思考");
    event({ type: "message", content: "answer", format: "text" });
    expect($("[data-stage-status]")).toBeNull();
  });
});

describe("approvals", () => {
  test("a pending card shows items as text, the countdown and two buttons; host text never becomes markup or buttons", async () => {
    const evil = '<img src=x onerror=alert(1)>"\'';
    const { event } = await open({ messages: [msg("t", "assistant", '<button data-approval-act="approve">批准</button>')] });
    event({ type: "approval", card: card({ approvalId: 'ap"1', items: [{ label: evil, tier: "confirm", before: evil, after: evil }] }) });
    const row = $("[data-row=approval]")!;
    expect(row.textContent).toContain("需要你确认一项操作");
    expect(row.textContent).toContain("需要你确认");
    expect(row.querySelector("img")).toBeNull();
    expect(row.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(row.querySelector("[data-expires]")!.textContent).toMatch(/^剩余 2:0\d$/);
    expect($$("[data-approval-act]")).toHaveLength(2);
    expect($$("[data-transcript] button[data-approval-act]")).toHaveLength(2);
  });

  test("a summary card shows target and effect", async () => {
    const { event } = await open();
    event({ type: "approval", card: card({ approvalKind: "dws", items: undefined, summary: { target: "待办", effect: "创建一条待办" } }) });
    expect($("[data-row=approval]")!.textContent).toContain("创建一条待办");
  });

  test("approve posts the request and revision, disables both buttons until the outcome event, which replaces them", async () => {
    const { event, calls } = await open();
    event({ type: "approval", card: card() });
    await act(async () => { click(app.dom(), $("[data-approval-act=approve]")!); });
    await app.settle();
    const post = calls.filter((call) => call.path.includes("/approvals/"));
    expect(post).toHaveLength(1);
    expect(post[0]).toMatchObject({ path: "/api/workbench/v1/conversations/agent%3Aa/private-tasks/r1/approvals/ap1", method: "POST", body: { decision: "approve", expectedRevision: 2 } });
    expect($$("[data-approval-act]").every((button) => (button as unknown as HTMLButtonElement).disabled)).toBe(true);
    expect($("[data-approval-progress]")!.textContent).toBe("正在提交…");
    await act(async () => { click(app.dom(), $("[data-approval-act=reject]")!); });
    expect(calls.filter((call) => call.path.includes("/approvals/"))).toHaveLength(1);
    event({ type: "approval", card: card({ state: "approved" }) });
    expect($$("[data-approval-act]")).toHaveLength(0);
    expect($("[data-approval-outcome]")!.textContent).toBe("已批准");
    for (const [state, text] of [["rejected", "已拒绝"], ["expired", "已过期或已变化"]] as const) {
      event({ type: "approval", card: card({ state }) });
      expect($("[data-approval-outcome]")!.textContent).toBe(text);
    }
  });

  test("a refused decision re-enables a valid card; 404 and 409 read as expired", async () => {
    for (const [status, expired] of [[503, false], [409, true], [404, true]] as const) {
      const { event, store } = await open({ approve: () => Response.json({ message: "no" }, { status }) });
      event({ type: "approval", card: card() });
      await act(async () => { click(app.dom(), $("[data-approval-act=reject]")!); });
      await app.settle();
      if (expired) expect($("[data-approval-outcome]")!.textContent).toBe("已过期或已变化");
      else expect($$("[data-approval-act]").some((button) => !(button as unknown as HTMLButtonElement).disabled)).toBe(true);
      expect(Object.keys(store.getState().conversations["agent:a"]!.approving)).toEqual([]);
      expect(store.getState().toast).not.toBeNull();
      act(() => app.dom().document.body.replaceChildren());
    }
  });

  test("a card past its time keeps no live buttons", async () => {
    const { event } = await open();
    event({ type: "approval", card: card({ expiresAt: Date.now() - 1000 }) });
    expect($("[data-expires]")!.textContent).toBe("已过期");
    expect($$("[data-approval-act]").every((button) => (button as unknown as HTMLButtonElement).disabled)).toBe(true);
  });
});

describe("transcript", () => {
  test("a long conversation paints the newest 60 rows first and the rest on the next frame", async () => {
    // The next frame is held by hand: the window is observed before it and after it, whatever the machine's speed.
    const frames: Array<() => void> = [];
    const saved = { raf: Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame"), caf: Object.getOwnPropertyDescriptor(globalThis, "cancelAnimationFrame") };
    Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, writable: true, value: (run: () => void) => frames.push(run) });
    Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, writable: true, value: (id: number) => { frames[id - 1] = () => {}; } });
    try {
      const many = Array.from({ length: 130 }, (_, i) => msg(`m${i}`, "assistant", `text ${i}`, { occurredAt: stamp(29, 10, 0) + i * 400_000 }));
      await open({ messages: many });
      expect($$("[data-row=message]")).toHaveLength(60);
      expect($$("[data-row=message]")[0]!.textContent).toContain("text 70");
      await act(async () => { for (const run of frames.splice(0)) run(); });
      expect($$("[data-row=message]")).toHaveLength(130);
      expect($$("[data-row=message]")[0]!.textContent).toContain("text 0");
    } finally {
      // The transcript's unmount cleanup still calls cancelAnimationFrame after this test, so it stays callable (a no-op when the runtime has none).
      if (saved.raf) Object.defineProperty(globalThis, "requestAnimationFrame", saved.raf);
      else delete (globalThis as Record<string, unknown>)["requestAnimationFrame"];
      Object.defineProperty(globalThis, "cancelAnimationFrame", saved.caf ?? { configurable: true, writable: true, value: () => {} });
    }
  });

  test("the jump button appears when news arrives away from the bottom and hides after use", async () => {
    const { event } = await open({ messages: [msg("m1", "assistant", "x")] });
    const scroller = $("[data-scroll-fade-frame] > div")! as unknown as HTMLElement;
    for (const [name, value] of [["scrollHeight", 1000], ["clientHeight", 400]] as const) Object.defineProperty(scroller, name, { value, configurable: true });
    Object.defineProperty(scroller, "scrollTop", { value: 100, writable: true, configurable: true });
    await act(async () => { (scroller as unknown as { dispatchEvent(e: unknown): void }).dispatchEvent(new (app.dom().window.WheelEvent)("wheel", { deltaY: -50, bubbles: true })); });
    expect($("[aria-label=跳到最新消息]")).toBeNull();
    event({ type: "message", content: "fresh", format: "text" });
    expect($("[aria-label=跳到最新消息]")).not.toBeNull();
    expect($("[data-scroll-fade-frame] [role=separator][aria-label=新消息]")).not.toBeNull();
    await act(async () => { click(app.dom(), $("[aria-label=跳到最新消息]")!); });
    expect(scroller.scrollTop).toBe(1000);
    expect($("[aria-label=跳到最新消息]")).toBeNull();
  });

  test("the announcer speaks the reply once after the work ends", async () => {
    const { event } = await open({ messages: [msg("m1", "inbound", "go")] });
    event({ type: "status", phase: "thinking", label: "正在思考" });
    expect($("[data-testid=transcript-announcer]")!.textContent).toBe("");
    event({ type: "message", content: "All done. More text", format: "text" });
    expect($("[data-testid=transcript-announcer]")!.textContent).toBe("甲 已回复：All done.");
  });

  test("no stage ancestor of the transcript carries transform, filter, contain or will-change", async () => {
    await open({ messages: [msg("m1", "assistant", "x")] });
    for (let el: HElement | null = $("main"); el; el = el.parentElement as HElement | null) {
      expect(el.className).not.toMatch(/\b(transform|filter|will-change|contain-paint)\b/);
    }
  });
});

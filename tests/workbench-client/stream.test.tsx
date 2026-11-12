import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";

import { openAgent } from "../../src/channels/workbench/client/state/actions.ts";
import { Transcript } from "../../src/channels/workbench/client/conversation/Transcript.tsx";
import type { ConversationState } from "../../src/channels/workbench/client/state/store.ts";
import { frameData, RETRY_MS } from "../../src/channels/workbench/client/transport/stream.ts";
import { click } from "../helpers/workbench-dom.ts";
import { mockFetch, useClientDom, type HElement } from "../helpers/workbench-client-app.tsx";
import { directAgent, roomEntry, sessionOf, threadOf, WORKSPACE } from "../helpers/workbench-client-fixtures.ts";

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
/** The live loop updates the store on its own schedule, so these tests read the store outside act instead of wrapping every gap. */
const unscripted = () => { actEnvironment.IS_REACT_ACT_ENVIRONMENT = false; };
afterEach(() => { actEnvironment.IS_REACT_ACT_ENVIRONMENT = true; });

const app = useClientDom();
const sse = (...frames: string[]) => new Response(new ReadableStream({ start(c) { for (const f of frames) c.enqueue(new TextEncoder().encode(f)); c.close(); } }), { headers: { "content-type": "text/event-stream" } });


describe("sse frames", () => {
  test("data lines are read, comments and heartbeats are not", () => {
    expect(frameData('event: workbench\ndata: {"a":1}')).toBe('{"a":1}');
    expect(frameData("data:{}")).toBe("{}");
    expect(frameData(": ping")).toBeNull();
    expect(frameData(": connected\r\n")).toBeNull();
  });
});

describe("live transport", () => {
  test("an agent conversation loads /messages, then reads /events (split frames included) and reconnects after RETRY_MS", async () => {
    const agent = directAgent("a", "甲");
    let eventsCalls = 0;
    const { fetch, calls } = mockFetch((call) => {
      if (call.path.endsWith("/session")) return Response.json(sessionOf([agent, directAgent("z", "乙")]));
      if (call.path.endsWith("/threads")) return Response.json(threadOf("a"));
      if (call.path.endsWith("/messages")) return Response.json({ messages: [], busy: null, task: null, stream: null });
      if (call.path.endsWith("/events")) {
        eventsCalls += 1;
        const frame = JSON.stringify({ type: "inbound", conversationId: "agent:a", inboxId: `i${eventsCalls}`, text: "t", senderId: "local-operator", senderDisplayName: "我" });
        return eventsCalls === 1 ? sse(`: connected\n\nevent: workbench\nda`, `ta: ${frame}\n\n`) : new Response(new ReadableStream({ start() {} }));
      }
      return Response.json({}, { status: 404 });
    });
    const runtime = await app.mount(fetch);
    unscripted();
    await openAgent(runtime.context, "a", null);
    await wait(RETRY_MS + 300);
    const conversation = runtime.store.getState().conversations["agent:a"]!;
    expect(conversation.loaded).toBe(true);
    const paths = calls.map((call) => call.path.replace("/api/workbench/v1", ""));
    expect(paths.filter((path) => path === "/conversations/agent%3Aa/messages").length).toBeGreaterThanOrEqual(2);
    expect(eventsCalls).toBeGreaterThanOrEqual(2);
  });

  test("a room or shared Agent is polled at /messages, never /events, and its roster updates the session", async () => {
    const room = roomEntry("room:r", "R", null);
    let polls = 0;
    const { fetch, calls } = mockFetch((call) => {
      if (call.path.endsWith("/session")) return Response.json(sessionOf([room, directAgent("z", "乙")]));
      if (call.path.endsWith("/threads")) return Response.json({ ...threadOf("r"), conversationId: "room:r", members: room.members });
      if (call.path.endsWith("/messages")) {
        polls += 1;
        return Response.json({ messages: [], busy: null, task: null, stream: null, members: [...room.members, { id: "n", kind: "human", handle: "n", displayName: "新人" }], memberIds: [], agentRefs: [], canManage: true });
      }
      return Response.json({}, { status: 404 });
    });
    const runtime = await app.mount(fetch);
    unscripted();
    await openAgent(runtime.context, "room:r", null);
    await wait(RETRY_MS + 300);
    expect(polls).toBeGreaterThanOrEqual(2);
    expect(calls.some((call) => call.path.endsWith("/events"))).toBe(false);
    const entry = runtime.store.getState().session!.agents.find((a) => a.agentId === "room:r") as typeof room;
    expect(entry.members).toHaveLength(3);
    expect(entry.canManage).toBe(true);
  });

  test("a 404 for a shared conversation closes it and reloads the session", async () => {
    const room = roomEntry("room:r", "R", null);
    let sessions = 0;
    const { fetch } = mockFetch((call) => {
      if (call.path.endsWith("/session")) { sessions += 1; return Response.json(sessionOf(sessions === 1 ? [room, directAgent("z", "乙")] : [directAgent("z", "乙")])); }
      if (call.path.endsWith("/threads")) return Response.json({ ...threadOf("r"), conversationId: "room:r" });
      return Response.json({ code: "not_found" }, { status: 404 });
    });
    const runtime = await app.mount(fetch);
    unscripted();
    await openAgent(runtime.context, "room:r", null);
    await wait(100);
    expect(sessions).toBe(2);
    expect(runtime.store.getState().activeAgentId).toBeNull();
    expect(runtime.store.getState().session!.agents.map((a) => a.agentId)).toEqual(["z"]);
  });

  test("closing the conversation stops requests", async () => {
    const agent = directAgent("a", "甲");
    const { fetch, calls } = mockFetch((call) => {
      if (call.path.endsWith("/session")) return Response.json(sessionOf([agent, directAgent("z", "乙")]));
      if (call.path.endsWith("/threads")) return Response.json(threadOf("a"));
      return Response.json({ code: "x" }, { status: 500 });
    });
    const runtime = await app.mount(fetch);
    unscripted();
    await openAgent(runtime.context, "a", null);
    await wait(50);
    runtime.context.dispatch({ type: "conversation/closed" });
    const count = calls.length;
    await wait(RETRY_MS + 200);
    expect(calls.length).toBe(count);
  });
});

describe("notice rows", () => {
  test("a failed send renders its text as text with a retry button that calls back", async () => {
    app.dom();
    const state: ConversationState = {
      messages: [{ messageId: "n1", direction: "inbound", actorId: "", actorDisplayName: "", text: "发送失败 <b>x</b>", messageType: "notice", occurredAt: 1, retryText: "again" } as never],
      stream: null, busy: null, task: null, submitting: false, approving: {}, localSeq: 0, taskMode: "conversation", installationRevision: null, workspace: WORKSPACE, loaded: true,
    };
    const retried: string[] = [];
    const host = app.dom().document.createElement("div");
    app.dom().document.body.append(host);
    const root = createRoot(host as unknown as HTMLElement);
    act(() => root.render(<Transcript conversationId="agent:a" conversation={state} agent={directAgent("a", "甲")} user={null} empty={null} onDecide={() => {}} onRetry={(id) => retried.push(id)} />));
    const row = host.querySelector("[data-row=notice]") as HElement;
    expect(row.textContent).toContain("发送失败 <b>x</b>");
    expect(row.querySelector("b")).toBeNull();
    act(() => click(app.dom(), row.querySelector("button")!));
    expect(retried).toEqual(["n1"]);
    act(() => root.unmount());
  });

  test("a notice the host stores (a room's chain cap) is calm information, not an error with a retry", () => {
    app.dom();
    const state: ConversationState = {
      messages: [{ messageId: "notice:chain", direction: "assistant", actorId: "system", actorDisplayName: "系统", text: "本轮 Agent 对话已达到接话次数上限。", messageType: "notice", occurredAt: 1 } as never],
      stream: null, busy: null, task: null, submitting: false, approving: {}, localSeq: 0, taskMode: "conversation", installationRevision: null, workspace: WORKSPACE, loaded: true,
    };
    const host = app.dom().document.createElement("div");
    app.dom().document.body.append(host);
    const root = createRoot(host as unknown as HTMLElement);
    act(() => root.render(<Transcript conversationId="agent:a" conversation={state} agent={directAgent("a", "甲")} user={null} empty={null} onDecide={() => {}} onRetry={() => {}} />));
    const row = host.querySelector("[data-row=notice]") as HElement;
    expect(row.dataset["tone"]).toBe("info");
    expect(row.textContent).toContain("接话次数上限");
    expect(row.querySelector("button")).toBeNull();
    expect(row.querySelector('[role="alert"]')).toBeNull();
    act(() => root.unmount());
  });
});

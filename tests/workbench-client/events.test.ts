import { describe, expect, test } from "bun:test";

import type { WorkbenchPushEvent } from "../../src/channels/workbench/model.ts";
import { applySnapshot, foldEvent, hasVisibleAnswer } from "../../src/channels/workbench/client/state/events.ts";
import { conversationBusy, type ConversationState } from "../../src/channels/workbench/client/state/store.ts";
import { WORKSPACE } from "../helpers/workbench-client-fixtures.ts";

const ACTOR = { agentId: "a", displayName: "A" };
const base: ConversationState = { messages: [], stream: null, busy: null, task: null, submitting: false, approving: {}, localSeq: 0, taskMode: "private_task", installationRevision: 1, workspace: WORKSPACE, loaded: true };
const fold = (conversation: ConversationState, event: Record<string, unknown>, now = 1000) => foldEvent(conversation, { conversationId: "agent:a", ...event } as WorkbenchPushEvent, ACTOR, now);
const card = (over: Record<string, unknown> = {}) => ({ kind: "approval" as const, requestId: "r1", approvalId: "ap1", approvalKind: "agent_config", revision: 2, expiresAt: 9e12, state: "pending" as const, ...over });
const msg = (id: string, direction: "inbound" | "assistant", text = id, over: Record<string, unknown> = {}) => ({ messageId: id, direction, actorId: direction === "inbound" ? "local-operator" : "a", actorDisplayName: "", text, messageType: "text", occurredAt: 1, ...over });

describe("foldEvent", () => {
  test("start and delta replace the stream with the full content; the placeholder keeps the busy state", () => {
    let c = fold(base, { type: "status", phase: "thinking", label: "正在思考" });
    expect(c.busy).toEqual({ label: "正在思考", since: 1000 });
    c = fold(c, { type: "start", streamId: "s", content: "正在整理答案…" });
    expect(c.stream).toEqual({ streamId: "s", content: "正在整理答案…" });
    expect(c.busy).not.toBeNull();
    expect(conversationBusy(c)).toBe(true);
    c = fold(c, { type: "delta", streamId: "s", content: "part", final: false, error: false });
    expect(c.busy).toBeNull();
    c = fold(c, { type: "delta", streamId: "s", content: "part, more", final: false, error: false });
    expect(c.stream!.content).toBe("part, more");
    expect(c.messages).toHaveLength(0);
  });

  test("a final delta stores the answer as the Agent's message and clears the stream", () => {
    const c = fold(fold(base, { type: "start", streamId: "s", content: "x" }), { type: "delta", streamId: "s", content: "done", final: true, error: false });
    expect(c.stream).toBeNull();
    expect(c.messages).toEqual([{ direction: "assistant", text: "done", messageType: "text", actorId: "a", actorDisplayName: "A", messageId: "local:1", occurredAt: 1000 }]);
    expect(c.localSeq).toBe(1);
  });

  test("a final delta with no visible answer stores nothing", () => {
    expect(fold(base, { type: "delta", streamId: "s", content: "正在整理答案…", final: true, error: true }).messages).toEqual([]);
  });

  test("thinking does not replace a visible stream", () => {
    const streaming = fold(base, { type: "delta", streamId: "s", content: "text", final: false });
    expect(fold(streaming, { type: "status", phase: "thinking", label: "x" }).busy).toBeNull();
  });

  test("task status: set, replaced, done for another request keeps it, done for its own clears task and stream", () => {
    let c = fold(base, { type: "status", phase: "task", requestId: "r1", state: "running", since: 5, step: "s1", recent: ["a"] });
    expect(c.task).toEqual({ requestId: "r1", state: "running", since: 5, step: "s1", recent: ["a"] });
    c = fold(c, { type: "status", phase: "task", requestId: "r1", state: "waiting_for_input", since: 5 });
    expect(c.task).toMatchObject({ state: "waiting_for_input", step: "", recent: [] });
    expect(fold(c, { type: "status", phase: "task", requestId: "other", state: "done", since: 0, step: "" }).task).not.toBeNull();
    const streaming = fold(c, { type: "start", streamId: "s", content: "x" });
    const done = fold(streaming, { type: "status", phase: "task", requestId: "r1", state: "done", since: 0, step: "" });
    expect(done.task).toBeNull();
    expect(done.stream).toBeNull();
  });

  test("inbound is de-duplicated by inbox id, also against an acknowledged optimistic row", () => {
    const event = { type: "inbound", inboxId: "in1", senderId: "local-operator", senderDisplayName: "我", text: "hi" };
    const once = fold(base, event);
    expect(once.messages[0]).toMatchObject({ messageId: "in1", direction: "inbound", actorId: "local-operator", text: "hi" });
    expect(fold(once, event)).toBe(once);
    expect(fold(once, { ...event, inboxId: "other-tab" }).messages).toHaveLength(2);
    const optimistic = { ...base, messages: [msg("in1", "inbound", "hi")] };
    expect(fold(optimistic, event)).toBe(optimistic);
  });

  test("a retired or unknown event kind changes nothing", () => {
    const working = { ...base, stream: { streamId: "s", content: "x" }, busy: { label: "b", since: 1 } };
    expect(fold(working, { type: "peer", agentId: "b", displayName: "B", text: "hello" })).toBe(working);
  });

  test("message and finalized add the Agent's text and end the stream and busy state", () => {
    const working = { ...base, stream: { streamId: "s", content: "x" }, busy: { label: "b", since: 1 } };
    expect(fold(working, { type: "message", content: "plain", format: "text" }).messages[0]).toMatchObject({ text: "plain", actorId: "a" });
    expect(fold(working, { type: "finalized", presentation: { kind: "text", text: "T", format: "text" } }).messages[0]!.text).toBe("T");
    expect(fold(working, { type: "finalized", presentation: { kind: "result_card", title: "t", body: "B", responseId: "r", feedback: ["positive", "negative"] } }).messages[0]!.text).toBe("B");
    const empty = fold(working, { type: "message", content: "", format: "text" });
    expect(empty.messages).toEqual([]);
    expect(empty.stream).toBeNull();
  });

  test("approval: new card becomes a row, same id replaces it, a lower revision is ignored, settling ends the submitting flag", () => {
    let c = fold(base, { type: "approval", card: card() });
    expect(c.messages[0]).toMatchObject({ messageId: "private:approval:ap1", messageType: "approval_card", actorId: "a" });
    c = { ...c, approving: { ap1: true } };
    expect(fold(c, { type: "approval", card: card({ revision: 1, state: "approved" }) })).toBe(c);
    const pendingAgain = fold(c, { type: "approval", card: card({ revision: 3 }) });
    expect(pendingAgain.messages).toHaveLength(1);
    expect(pendingAgain.approving).toEqual({ ap1: true });
    const settled = fold(c, { type: "approval", card: card({ state: "approved" }) });
    expect(settled.messages).toHaveLength(1);
    expect(settled.messages[0]!.card!.state).toBe("approved");
    expect(settled.approving).toEqual({});
  });

  test("snapshot replaces the history, drops the stream when the last row is the Agent's, and restores live state", () => {
    const streaming = { ...base, stream: { streamId: "s", content: "x" }, approving: { ap1: true as const } };
    const c = fold(streaming, { type: "snapshot", messages: [msg("m", "assistant")], busy: null, task: null });
    expect(c.stream).toBeNull();
    expect(c.approving).toEqual({});
    const waiting = fold(base, { type: "snapshot", messages: [msg("m", "inbound")], busy: { label: "", since: 3 }, task: { requestId: "r", state: "running", since: 1, step: "" }, stream: { streamId: "s", content: "so far" } });
    expect(waiting.busy).toEqual({ label: "正在思考", since: 3 });
    expect(waiting.task!.requestId).toBe("r");
    expect(waiting.stream).toEqual({ streamId: "s", content: "so far" });
  });

  test("snapshots keep unchanged row objects, client notices and the same state when nothing changed", () => {
    const messages = [msg("m1", "inbound"), msg("m2", "assistant")];
    const first = applySnapshot(base, messages);
    const notice = { messageId: "n", direction: "assistant" as const, actorId: "", actorDisplayName: "", text: "failed", messageType: "notice", occurredAt: 2 };
    const withNotice = { ...first, messages: [...first.messages, notice] };
    const again = applySnapshot(withNotice, messages.map((m) => ({ ...m })));
    expect(again).toBe(withNotice);
    const changed = applySnapshot(withNotice, [messages[0]!, { ...messages[1]!, text: "edited" }]);
    expect(changed.messages[0]).toBe(first.messages[0]);
    expect(changed.messages.at(-1)).toBe(notice);
    expect(changed.messages[1]!.text).toBe("edited");
  });

  test("a notice the host stores comes back in every snapshot and stays one row, the same object, beside a client notice", () => {
    const stored = { messageId: "notice:chain", direction: "assistant" as const, actorId: "system", actorDisplayName: "系统", text: "本轮 Agent 对话已达到接话次数上限。", messageType: "notice", occurredAt: 3 };
    const local = { messageId: "local:1", direction: "assistant" as const, actorId: "", actorDisplayName: "", text: "failed", messageType: "notice", occurredAt: 4 };
    const first = applySnapshot(base, [msg("m1", "inbound"), stored]);
    const withLocal = { ...first, messages: [...first.messages, local] };
    const again = applySnapshot(withLocal, [msg("m1", "inbound"), { ...stored }]);
    expect(again).toBe(withLocal);
    let latest = again;
    for (let round = 0; round < 3; round += 1) latest = applySnapshot(latest, [msg("m1", "inbound"), { ...stored }]);
    expect(latest.messages.filter((m) => m.messageType === "notice").map((m) => m.messageId)).toEqual(["notice:chain", "local:1"]);
  });

  test("sequences of the private-task stream: question, waiting state, final answer, done", () => {
    let c = fold(base, { type: "inbound", inboxId: "i", senderId: "local-operator", senderDisplayName: "我", text: "go" });
    c = fold(c, { type: "status", phase: "task", requestId: "r1", state: "waiting_for_input", since: 1, step: "" });
    c = fold(c, { type: "finalized", presentation: { kind: "text", text: "Which project?", format: "text" } });
    expect(c.task).not.toBeNull();
    c = fold(c, { type: "finalized", presentation: { kind: "text", text: "Done", format: "text" } });
    c = fold(c, { type: "status", phase: "task", requestId: "r1", state: "done", since: 0, step: "" });
    expect(c.task).toBeNull();
    expect(c.messages.map((m) => m.text)).toEqual(["go", "Which project?", "Done"]);
  });

  test("hasVisibleAnswer", () => {
    expect([hasVisibleAnswer(""), hasVisibleAnswer("  "), hasVisibleAnswer("正在整理答案…"), hasVisibleAnswer(undefined), hasVisibleAnswer("x")]).toEqual([false, false, false, false, true]);
  });
});

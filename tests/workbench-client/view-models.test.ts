import { beforeEach, describe, expect, test } from "bun:test";

import { setLocale } from "../../src/channels/workbench/client/omb/lib/i18n.ts";
import type { ConversationState } from "../../src/channels/workbench/client/state/store.ts";
import { activityLabel, headerSubtitle, needsClock, OPEN_WINDOW, taskLabel, transcriptRows, type TranscriptRow } from "../../src/channels/workbench/client/state/view-models.ts";
import type { SessionAgent } from "../../src/channels/workbench/client/transport/types.ts";
import { ALICE, directAgent, roomEntry, teamEntry, WORKSPACE } from "../helpers/workbench-client-fixtures.ts";

beforeEach(() => setLocale("zh-CN"));
const empty: ConversationState = { messages: [], stream: null, busy: null, task: null, submitting: false, approving: {}, localSeq: 0, taskMode: "private_task", installationRevision: 1, workspace: WORKSPACE, loaded: true };
const agent = directAgent("a", "A");
const stamp = (day: number, hour: number, minute: number) => new Date(2026, 9, day, hour, minute, 7).getTime();
const m = (id: string, over: Record<string, unknown> = {}) => ({ messageId: id, direction: "assistant" as const, actorId: "a", actorDisplayName: "A", text: id, messageType: "text", occurredAt: stamp(29, 10, 0), ...over });
const rows = (messages: unknown[], over: Partial<ConversationState> = {}, who: SessionAgent = agent, now = stamp(29, 12, 0), limit = 0): TranscriptRow[] =>
  transcriptRows({ ...empty, messages: messages as ConversationState["messages"], ...over }, { agent: who, user: ALICE, limit }, now);
const card = (over: Record<string, unknown> = {}) => ({ kind: "approval" as const, requestId: "r1", approvalId: "ap1", approvalKind: "x", revision: 2, expiresAt: 9e12, state: "pending" as const, ...over });

describe("transcriptRows", () => {
  test("date separators sit only between messages of different local days", () => {
    const r = rows([m("m1", { occurredAt: stamp(28, 9, 0) }), m("m2", { occurredAt: stamp(28, 15, 0) }), m("m3", { occurredAt: stamp(29, 9, 0) })]);
    expect(r.map((row) => row.kind)).toEqual(["message", "message", "date", "message"]);
    expect(r[2]).toMatchObject({ key: "date:2026-10-29", label: "2026-10-29" });
  });

  test("same-speaker messages within five minutes merge; farther or interrupted ones do not", () => {
    const near = rows([m("m1"), m("m2", { occurredAt: stamp(29, 10, 2) })]) as Array<{ merged: boolean; showSender: boolean; joinBelow: boolean }>;
    expect(near.map((row) => row.merged)).toEqual([false, true]);
    expect(near.map((row) => row.showSender)).toEqual([true, false]);
    expect(near[0]!.joinBelow).toBe(true);
    const far = rows([m("m1"), m("m2", { occurredAt: stamp(29, 10, 10) })]) as Array<{ merged: boolean }>;
    expect(far.every((row) => !row.merged)).toBe(true);
    const split = rows([m("m1"), m("mx", { actorId: "other", occurredAt: stamp(29, 10, 1) }), m("m2", { occurredAt: stamp(29, 10, 2) })]) as Array<{ merged: boolean }>;
    expect(split[2]!.merged).toBe(false);
  });

  test("own messages (operator id, account id or no actor) and stored rows another Agent authored", () => {
    const r = rows([
      m("o1", { direction: "inbound", actorId: "local-operator" }),
      m("o2", { direction: "inbound", actorId: ALICE.userId }),
      m("o3", { direction: "inbound", actorId: "" }),
      m("p1", { direction: "inbound", actorId: "b", actorDisplayName: "B" }),
      m("p2", { actorId: "b", actorDisplayName: "B" }),
    ]) as Array<{ variant: string; name: string }>;
    expect(r.map((row) => row.variant)).toEqual(["own", "own", "own", "forwarded", "forwarded"]);
    expect(r[3]!.name).toBe("B 委派");
    expect(r[4]!.name).toBe("B");
  });

  test("room speakers: AI badge for Agent actors only, and no forwarded rows", () => {
    const room = roomEntry("room:r", "R", null, { members: [{ id: "u2", kind: "human", handle: "u2", displayName: "李雷" }, { id: "o:bot", kind: "agent", handle: "bot", displayName: "Bot" }] });
    const r = rows([m("m1", { actorId: "u2", actorDisplayName: "李雷" }), m("m2", { actorId: "o:bot", actorDisplayName: "Bot", occurredAt: stamp(29, 10, 20) }), m("m3", { direction: "inbound", actorId: "u3" })], {}, room) as Array<{ isAgent: boolean; variant: string }>;
    expect(r.map((row) => row.isAgent)).toEqual([false, true, false]);
    expect(r[2]!.variant).toBe("other");
  });

  test("notice and approval rows break merging and carry host data", () => {
    const r = rows([m("m1"), { ...m("n1"), messageType: "notice", direction: "inbound", retryText: "again" }, m("private:approval:ap1", { messageType: "approval_card", card: card() }), m("m2", { occurredAt: stamp(29, 10, 1) })], { approving: { ap1: true } });
    expect(r.map((row) => row.key)).toEqual(["m1", "notice:n1", "approval:ap1", "m2"]);
    expect(r[1]).toMatchObject({ kind: "notice", retryText: "again" });
    expect(r[2]).toMatchObject({ kind: "approval", submitting: true, sender: "A" });
    expect(r[3]).toMatchObject({ merged: false });
  });

  test("duplicate keys get a suffix", () => {
    expect(rows([m("x"), m("x")]).map((row) => row.key)).toEqual(["x", "x#2"]);
  });

  test("a visible stream is a stream row merged with a recent Agent message; the placeholder shows the thinking row", () => {
    const now = stamp(29, 10, 2);
    const live = rows([m("m1")], { stream: { streamId: "s1", content: "part" } }, agent, now);
    expect(live.at(-1)).toMatchObject({ kind: "stream", key: "stream:s1", content: "part", merged: true, showSender: false });
    const late = rows([m("m1")], { stream: { streamId: "s1", content: "part" } }, agent, stamp(29, 11, 0));
    expect(late.at(-1)).toMatchObject({ merged: false, showSender: true });
    const thinking = rows([m("m1", { direction: "inbound", actorId: "" })], { stream: { streamId: "s1", content: "正在整理答案…" }, busy: { label: "正在思考", since: 1 } });
    expect(thinking.at(-1)).toMatchObject({ kind: "status", key: "thinking", label: "正在思考", task: null });
  });

  test("the window keeps the newest rows", () => {
    const many = Array.from({ length: OPEN_WINDOW + 5 }, (_, i) => m(`m${i}`, { occurredAt: stamp(29, 10, 0) + i * 400_000 }));
    const windowed = rows(many, {}, agent, stamp(29, 23, 0), OPEN_WINDOW);
    expect(windowed).toHaveLength(OPEN_WINDOW);
    expect(windowed[0]!.key).toBe("m5");
    expect(rows(many)).toHaveLength(OPEN_WINDOW + 5);
  });

  test("stable keys: unchanged messages keep their row values across rebuilds", () => {
    const messages = [m("m1"), m("m2", { occurredAt: stamp(29, 10, 1) })];
    const [a, b] = [rows(messages), rows(messages)];
    expect(a).toEqual(b);
    expect((a[0] as { message: unknown }).message).toBe(messages[0]!);
  });
});

describe("task and header text", () => {
  const task = (state: string, since: number) => ({ requestId: "r", state: state as never, since, step: "s" });
  test("running shows the elapsed time, other states do not", () => {
    expect(taskLabel(task("running", 1000), 126_000)).toBe("任务执行中 · 已用 2 分 5 秒");
    expect(taskLabel(task("running", 1000), 8_000)).toBe("任务执行中 · 已用 7 秒");
    expect(taskLabel(task("running", 1000), 8_000, false)).toBe("任务执行中");
    for (const [state, text] of [["queued", "排队中"], ["waiting_for_input", "等待你回答"], ["waiting_for_approval", "等待你批准（见下方卡片）"], ["account_needed", "需要连接账号"]] as const) {
      expect(taskLabel(task(state, 0), 60_000)).toBe(text);
    }
  });

  test("activity label: task, host label, default", () => {
    expect(activityLabel({ ...empty, task: task("queued", 0) }, 0)).toBe("排队中");
    expect(activityLabel({ ...empty, busy: { label: "查资料", since: 1 } }, 0)).toBe("查资料");
    expect(activityLabel(empty, 0)).toBe("正在思考");
  });

  test("subtitle: room and team fixed, direct busy or last time", () => {
    const room = roomEntry("room:r", "R", null);
    const lead = directAgent("lead", "幕僚长", 1);
    const agents = [lead, directAgent("coder", "研发助手")];
    expect(headerSubtitle({ agent: room, team: null, agents: [room], conversation: empty, now: 0 })).toBe("2 位成员 · 产研组");
    expect(headerSubtitle({ agent: lead, team: teamEntry(), agents, conversation: empty, now: 0 })).toBe("团队 · 协调人 幕僚长");
    const direct = directAgent("c", "C", Date.now());
    expect(headerSubtitle({ agent: direct, team: null, agents, conversation: empty, now: Date.now() })).toMatch(/^最近 \d\d:\d\d$/);
    expect(headerSubtitle({ agent: direct, team: null, agents, conversation: { ...empty, busy: { label: "正在思考", since: 1 } }, now: 0 })).toBe("正在思考");
  });

  test("needsClock: a running task or a pending card", () => {
    expect(needsClock(empty)).toBe(false);
    expect(needsClock({ ...empty, task: task("running", 0) })).toBe(true);
    expect(needsClock({ ...empty, task: task("queued", 0) })).toBe(false);
    expect(needsClock({ ...empty, messages: [m("c", { messageType: "approval_card", card: card() }) as never] })).toBe(true);
  });
});

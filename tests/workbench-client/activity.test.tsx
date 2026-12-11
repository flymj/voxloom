import { describe, expect, test } from "bun:test";
import { afterEach } from "bun:test";

import { placeActivity } from "../../src/channels/workbench/client/state/view-models.ts";
import { callIsOpen, callIsWorking, groupCalls } from "../../src/channels/workbench/client/state/activity.ts";
import type { WorkbenchActivityCall, WorkbenchStoredMessage } from "../../src/channels/workbench/client/transport/types.ts";
import { useClientDom, waitFor, type HElement } from "../helpers/workbench-client-app.tsx";
import { callOf, directAgent } from "../helpers/workbench-client-fixtures.ts";
import { openPanels, stubHeaderLayout, type Route } from "../helpers/workbench-client-panels.tsx";

const app = useClientDom();
let restore: (() => void) | null = null;
afterEach(() => { restore?.(); restore = null; });
const $ = (selector: string) => app.dom().document.querySelector(selector) as HElement | null;
const $$ = (selector: string) => [...app.dom().document.querySelectorAll(selector)] as HElement[];

const T0 = new Date(2026, 9, 29, 10, 0, 0).getTime();
const msg = (id: string, direction: "inbound" | "assistant", text: string, at: number, over: Partial<WorkbenchStoredMessage> = {}): WorkbenchStoredMessage => ({
  messageId: id, direction, actorId: "a", actorDisplayName: "甲", text, messageType: "text", occurredAt: at, ...over,
});
const list = (calls: WorkbenchActivityCall[], seen: string[] = []): Route => (call) => {
  if (!call.path.endsWith("/activity") || call.method !== "GET") return undefined;
  seen.push(call.path);
  return Response.json({ calls });
};

describe("which calls are open", () => {
  test("submitted, running, input and authorization waits are open; only the first two are working", () => {
    for (const state of ["submitted", "running", "input_required", "auth_required"] as const) expect(callIsOpen({ state })).toBe(true);
    for (const state of ["completed", "failed", "cancelled", "unknown"] as const) expect(callIsOpen({ state })).toBe(false);
    expect(["submitted", "running", "input_required"].map((state) => callIsWorking({ state } as never))).toEqual([true, true, false]);
  });
  test("calls group by the lead's task in the order they started", () => {
    const groups = groupCalls([callOf("c3", { taskId: "t2", startedAt: 30 }), callOf("c1", { startedAt: 10 }), callOf("c2", { startedAt: 20 })]);
    expect(groups.map((g) => [g.taskId, g.calls.map((c) => c.callId)])).toEqual([["task-1", ["c1", "c2"]], ["t2", ["c3"]]]);
  });
});

describe("placement", () => {
  const messages = [
    msg("m1", "inbound", "问", T0, { actorId: "me" }),
    msg("m2", "assistant", "先看", T0 + 1000, { requestId: "task-1", messageType: "text" }),
    msg("m3", "assistant", "审批", T0 + 2000, { requestId: "task-1", messageType: "approval_card" }),
    msg("m4", "assistant", "答案", T0 + 3000, { requestId: "task-1" }),
    msg("m5", "assistant", "无关", T0 + 4000),
  ];
  test("a task with stored answers shows its calls right after the last text message of that task", () => {
    const placed = placeActivity(messages, [callOf("c1")]);
    expect([...placed.after.keys()]).toEqual([3]);
    expect(placed.after.get(3)!.calls.map((c) => c.callId)).toEqual(["c1"]);
    expect(placed.byTime).toEqual([]);
  });
  test("a task whose id is on no stored message is placed by time", () => {
    const placed = placeActivity(messages, [callOf("c9", { taskId: "running-task", state: "running", result: undefined as never })]);
    expect(placed.after.size).toBe(0);
    expect(placed.byTime.map((g) => g.taskId)).toEqual(["running-task"]);
  });
  test("a person's message or an assistant message without the id never anchors a group", () => {
    const placed = placeActivity([msg("m1", "inbound", "问", T0, { requestId: "task-1" }), msg("m2", "assistant", "答", T0 + 1)], [callOf("c1")]);
    expect(placed.after.size).toBe(0);
    expect(placed.byTime).toHaveLength(1);
  });
});

describe("the transcript", () => {
  const thread = { messages: [msg("m1", "inbound", "帮我查", T0, { actorId: "me" }), msg("m2", "assistant", "结论如下", T0 + 5000, { requestId: "task-1" }), msg("m3", "assistant", "另一条", T0 + 9000)] };
  const order = () => $$("[data-row]").map((row) => row.dataset["row"]);

  test("a group sits after its task's answer, folded, and opens to its calls with state chips, then a call opens to the request and the result", async () => {
    const calls = [callOf("c1", { startedAt: T0 + 1000 }), callOf("c2", { targetName: "数据助手", state: "failed", result: undefined as never, startedAt: T0 + 2000, brief: "查表" })];
    const o = await openPanels(app, { agents: [directAgent("a", "甲")], thread, routes: [list(calls)] });
    await waitFor(() => $("[data-row=\"activity\"]") !== null, "the activity row");
    const kinds = order();
    const at = kinds.indexOf("activity");
    expect($$("[data-row]")[at - 1]!.textContent).toContain("结论如下");
    expect($$("[data-row]")[at + 1]!.textContent).toContain("另一条");
    expect($("[data-activity-label]")!.textContent).toBe("调用了 2 位同事");
    expect($("[data-activity-toggle]")!.getAttribute("aria-expanded")).toBe("false");
    expect($$("[data-activity-call]")).toHaveLength(0);
    await o.click($("[data-activity-toggle]"));
    expect($$("[data-activity-call]")).toHaveLength(2);
    expect($$("[data-call-state]").map((chip) => chip.textContent)).toEqual(["已完成", "失败"]);
    expect($("[data-activity-call=\"c1\"]")!.textContent).toContain("研发助手");
    expect($("[data-activity-call=\"c1\"]")!.textContent).toContain("核对第三条");
    expect($("[data-activity-result]")).toBeNull();
    await o.click($("[data-activity-call=\"c1\"] button"));
    expect($("[data-activity-result]")).not.toBeNull();
    expect($("[data-activity-result]")!.textContent).toContain("第三条没有问题");
  });

  test("a running call shows the working indicator, its group says so, and a helper of another account is named with its owner", async () => {
    const o = await openPanels(app, { agents: [directAgent("a", "甲")], thread, routes: [list([callOf("c1", { taskId: "live", state: "running", targetOwnerName: "Bob", result: undefined as never, startedAt: T0 + 6000 })])] });
    await waitFor(() => $("[data-row=\"activity\"]") !== null, "the activity row");
    expect($("[data-activity-toggle]")!.getAttribute("aria-label")).toContain("进行中");
    await o.click($("[data-activity-toggle]"));
    expect($("[data-activity-call]")).not.toBeNull();
    expect($("[data-call-working]")).not.toBeNull();
    expect($("[data-activity-call]")!.textContent).toContain("研发助手（Bob）");
  });

  test("a task that has no stored message yet is placed by the time of its first call, between the messages", async () => {
    await openPanels(app, { agents: [directAgent("a", "甲")], thread, routes: [list([callOf("c1", { taskId: "pending", state: "running", startedAt: T0 + 7000 })])] });
    await waitFor(() => $("[data-row=\"activity\"]") !== null, "the activity row");
    const rows = $$("[data-row]");
    const at = rows.findIndex((row) => row.dataset["row"] === "activity");
    expect(rows[at - 1]!.textContent).toContain("结论如下");
    expect(rows[at + 1]!.textContent).toContain("另一条");
  });

  test("a chain notice and an activity row sit side by side without either swallowing the other", async () => {
    const withNotice = { messages: [...thread.messages, msg("n1", "assistant", "本轮 Agent 对话已达到接话次数上限。", T0 + 9500, { messageType: "notice", actorId: "system" })] };
    await openPanels(app, { agents: [directAgent("a", "甲")], thread: withNotice, routes: [list([callOf("c1")])] });
    await waitFor(() => $("[data-row=\"activity\"]") !== null, "the activity row");
    expect(order().filter((kind) => kind === "activity")).toHaveLength(1);
    expect($("[data-row=\"notice\"]")?.textContent ?? "").toContain("接话次数上限");
  });
});

describe("the header action and the panel", () => {
  const widen = () => { restore = stubHeaderLayout(app, { width: 600 }, 100); };

  test("there is no 协作 action while the conversation has no activity", async () => {
    widen();
    await openPanels(app, { agents: [directAgent("a", "甲")], routes: [list([])] });
    expect($('[data-action-key="activity"]')).toBeNull();
  });

  test("协作 · n lists the calls newest first, flags background calls, and cancels one that may be cancelled", async () => {
    widen();
    const posts: string[] = [];
    const calls = [callOf("c1", { startedAt: 1, state: "completed" }), callOf("c2", { startedAt: 2, state: "running", detached: true, canCancel: true, result: undefined as never, targetName: "夜间助手" })];
    const cancel: Route = (call) => {
      if (!call.path.endsWith("/activity/c2/cancel") || call.method !== "POST") return undefined;
      posts.push(call.path);
      return Response.json({ call: { ...calls[1]!, state: "cancelled", canCancel: false } });
    };
    const o = await openPanels(app, { agents: [directAgent("a", "甲")], routes: [cancel, list(calls)] });
    await waitFor(() => $('[data-action-key="activity"]') !== null, "the action");
    expect($('[data-action-key="activity"]')!.textContent).toBe("协作 · 2");
    expect($("[data-activity-panel]")).toBeNull();
    await o.click($('[data-action-key="activity"]'));
    const lines = $$("[data-activity-panel] [data-activity-call]");
    expect(lines.map((line) => line.dataset["activityCall"])).toEqual(["c2", "c1"]);
    expect(lines[0]!.querySelector("[data-call-background]")!.textContent).toBe("后台");
    expect($$("[data-call-cancel]").map((b) => b.dataset["callCancel"])).toEqual(["c2"]);
    await o.click($("[data-call-cancel]"));
    await waitFor(() => posts.length === 1 && $("[data-call-cancel]") === null, "the cancel");
    expect(posts).toEqual(["/api/workbench/v1/conversations/agent%3Aa/activity/c2/cancel"]);
    expect($("[data-activity-call=\"c2\"] [data-call-state]")!.textContent).toBe("已取消");
  });

  test("a failed cancel is reported and leaves the call as it was", async () => {
    widen();
    const calls = [callOf("c2", { state: "running", canCancel: true, result: undefined as never })];
    const o = await openPanels(app, { agents: [directAgent("a", "甲")], routes: [(call) => (call.path.endsWith("/cancel") ? Response.json({ code: "not_found" }, { status: 404 }) : undefined), list(calls)] });
    await waitFor(() => $('[data-action-key="activity"]') !== null, "the action");
    await o.click($('[data-action-key="activity"]'));
    await o.click($("[data-call-cancel]"));
    await waitFor(() => o.store.getState().toast !== null, "the toast");
    expect($("[data-activity-call=\"c2\"]")!.dataset["state"]).toBe("running");
  });

  test("协作 arriving after the header was fitted moves into the menu instead of pushing the other actions out of the header", async () => {
    restore = stubHeaderLayout(app, { width: 150 }, 100);
    const loopsEnabled: Route = (call) => (call.path.includes("/loops") && call.method === "GET" ? Response.json({ loops: [], enabled: true }) : undefined);
    const o = await openPanels(app, { agents: [directAgent("a", "甲")], routes: [loopsEnabled, list([callOf("c1", { state: "completed" })])] });
    await waitFor(() => o.store.getState().session !== null && $('[data-stage-more]') !== null, "the menu button");
    await o.click($("[data-stage-more]"));
    await waitFor(() => $$('[role="menu"] [role^="menuitem"]').some((item) => item.textContent === "协作 · 1"), "协作 in the menu");
    expect($$("[data-action-key]")).toHaveLength(1);
  });

  test("a cancel the server answers without settling the call is reported too", async () => {
    widen();
    const calls = [callOf("c2", { state: "running", canCancel: true, result: undefined as never })];
    const o = await openPanels(app, { agents: [directAgent("a", "甲")], routes: [(call) => (call.path.endsWith("/cancel") ? Response.json({ call: calls[0] }) : undefined), list(calls)] });
    await waitFor(() => $('[data-action-key="activity"]') !== null, "the action");
    await o.click($('[data-action-key="activity"]'));
    await o.click($("[data-call-cancel]"));
    await waitFor(() => o.store.getState().toast !== null, "the toast");
    expect(o.store.getState().toast?.text).toContain("取消失败");
    expect($("[data-activity-call=\"c2\"]")!.dataset["state"]).toBe("running");
  });

  test("the list is read when the conversation opens, and again only while something is open", async () => {
    const seen: string[] = [];
    await openPanels(app, { agents: [directAgent("a", "甲"), directAgent("b", "乙")], routes: [list([callOf("c1")], seen)] });
    await waitFor(() => seen.length >= 1, "the first read");
    expect(seen).toEqual(["/api/workbench/v1/conversations/agent%3Aa/activity"]);
  });
});

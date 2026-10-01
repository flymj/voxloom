import { describe, expect, test } from "bun:test";
import { deferred, featureHarness, flush } from "./support/feature-harness.ts";
// Static imports stay on the DOM-free contract module; the panel itself is only ever
// loaded by path through the harness, so browser types never enter the server program.
import {
  SUBSCRIPTION_TRANSITIONS, TRANSITION_LABELS, parseRobotOption, parseSubscription, parseSubscriptionPage,
} from "../../src/admin/console/client/features/ops/subscriptions-model.ts";

const boardId = "11111111-1111-4111-8111-111111111111";
const agentId = "22222222-2222-4222-8222-222222222222";
const otherAgentId = "33333333-2222-4222-8222-222222222222";
const installationId = "installation-1";
const flags = { schemaVersion: 1, executionAvailable: false, manualEffectApprovalAvailable: false };
const collectionPath = `/ops/boards/${boardId}/subscriptions`;
const taskOptions = [{ taskId: "task-1", prompt: "Inspect the machine", status: "running" }];

const robotView = (robotId: string, displayName: string, enabled = true) => ({ robotId, displayName, enabled });
function subscription(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    subscriptionId: "sub-1", boardId, installationId, agentId, taskScope: null, robotId: "robot-1",
    enabled: true, eventFilter: { transitions: ["running", "completed"], includeProgress: true },
    rateCapPerMinute: 10, coalesceWindowMs: 5000, revision: 1, createdAt: 1000, updatedAt: 1000, ...over,
  };
}
const httpError = (status: number): never => { const error = new Error("http") as Error & { status: number }; error.status = status; throw error; };

/** A small stateful stand-in for the ops subscription API. It honors revisions so a
 * stale write conflicts the way the server does, and records nothing beyond the rows. */
function api(initial: Array<Record<string, unknown>> = [], robots = [robotView("robot-1", "Ops 群机器人"), robotView("robot-2", "备用机器人", false)]) {
  const rows = [...initial];
  let seq = rows.length;
  return (path: string, options: { method?: string; body?: any } = {}): unknown => {
    const method = options.method ?? "GET";
    if (path === "/robots") return robots;
    if (path === collectionPath && method === "GET") return { ...flags, subscriptions: rows };
    if (path === collectionPath && method === "POST") {
      const body = options.body ?? {};
      const row = subscription({ subscriptionId: `sub-${++seq}`, robotId: body.robotId, taskScope: body.taskScope ?? null,
        eventFilter: body.eventFilter ?? { transitions: [...SUBSCRIPTION_TRANSITIONS], includeProgress: true },
        rateCapPerMinute: body.rateCapPerMinute ?? 10, coalesceWindowMs: body.coalesceWindowMs ?? 5000, revision: 1 });
      rows.push(row);
      return { ...flags, subscription: row };
    }
    const single = /^\/ops\/subscriptions\/([^/]+)$/u.exec(path);
    if (single !== null) {
      const id = decodeURIComponent(single[1]!);
      const index = rows.findIndex(row => row.subscriptionId === id);
      if (index < 0) httpError(404);
      const row = rows[index]!;
      if (options.body?.expectedRevision !== undefined && options.body.expectedRevision !== row.revision) httpError(409);
      if (method === "PATCH") {
        const body = options.body ?? {};
        const next = { ...row,
          ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
          ...(body.eventFilter === undefined ? {} : { eventFilter: body.eventFilter }),
          ...(body.rateCapPerMinute === undefined ? {} : { rateCapPerMinute: body.rateCapPerMinute }),
          ...(body.coalesceWindowMs === undefined ? {} : { coalesceWindowMs: body.coalesceWindowMs }),
          revision: Number(row.revision) + 1, updatedAt: 2000 };
        rows[index] = next;
        return { ...flags, subscription: next };
      }
      if (method === "DELETE") { rows.splice(index, 1); return { ...flags, deleted: true }; }
    }
    throw new Error(`Unexpected ${method} ${path}`);
  };
}
async function panel(handler: (path: string, options?: any) => unknown) {
  const h = await featureHarness("./features/ops/subscriptions.ts", "createOpsSubscriptionPanel",
    async (path: string, options?: any) => handler(path, options), false, []);
  return {
    ...h,
    text: () => h.page.node.textContent as string,
    posts: () => h.calls.filter(call => call.options?.method === "POST"),
    patches: () => h.calls.filter(call => call.options?.method === "PATCH"),
    deletes: () => h.calls.filter(call => call.options?.method === "DELETE"),
    async bind(agent = agentId, installation = installationId) { h.page.bind(boardId, agent, installation, taskOptions); await flush(); },
  };
}

describe("Subscription projections fail closed", () => {
  test("the transition label map is total over the wire enum", () => {
    for (const transition of SUBSCRIPTION_TRANSITIONS) {
      expect(typeof TRANSITION_LABELS[transition]).toBe("string");
      expect(TRANSITION_LABELS[transition]!.length).toBeGreaterThan(0);
    }
  });
  test("parseSubscription accepts a well-formed row and rejects scope or contract drift", () => {
    expect(parseSubscription(subscription(), boardId).robotId).toBe("robot-1");
    expect(parseSubscription(subscription({ taskScope: "task-9" }), boardId).taskScope).toBe("task-9");
    for (const value of [
      null,
      subscription({ boardId: "other" }),
      subscription({ eventFilter: { transitions: ["bogus"], includeProgress: true } }),
      subscription({ eventFilter: { transitions: [], includeProgress: true } }),
      subscription({ revision: 0 }),
      subscription({ rateCapPerMinute: 0 }),
      subscription({ enabled: "yes" }),
      { ...subscription(), eventFilter: null },
    ]) expect(() => parseSubscription(value, boardId)).toThrow();
  });
  test("the page envelope is validated before any row is projected", () => {
    expect(parseSubscriptionPage({ ...flags, subscriptions: [subscription()] }, boardId)).toHaveLength(1);
    expect(() => parseSubscriptionPage({ schemaVersion: 2, subscriptions: [] }, boardId)).toThrow();
    expect(() => parseSubscriptionPage({ ...flags, subscriptions: [subscription({ boardId: "other" })] }, boardId)).toThrow();
    expect(() => parseSubscriptionPage(null, boardId)).toThrow();
  });
  test("parseRobotOption keeps only the display facts", () => {
    expect(parseRobotOption(robotView("robot-1", "Ops"))).toEqual({ robotId: "robot-1", displayName: "Ops", enabled: true });
    expect(() => parseRobotOption({ robotId: "r" })).toThrow();
  });
});

describe("Subscription panel is an owner-scoped, opt-in surface", () => {
  test("without a board and agent it invites selection and reads nothing", async () => {
    const h = await panel(api());
    expect(h.text()).toContain("选择看板和已绑定的本地 Agent");
    expect(h.calls).toHaveLength(0);
    h.dispose();
  });
  test("it lists only the selected agent's subscriptions and renders their real facts", async () => {
    const h = await panel(api([subscription(), subscription({ subscriptionId: "sub-2", agentId: otherAgentId, robotId: "robot-2" })]));
    await h.bind();
    expect(h.calls.some(call => call.path === collectionPath)).toBe(true);
    const text = h.text();
    expect(text).toContain("Ops 群机器人");
    expect(text).toContain("全部任务");
    expect(text).toContain("开始执行");
    expect(text).toContain("执行完成");
    expect(text).toContain("每分钟 10 条");
    expect(text).toContain("已启用");
    // The other agent's subscription is on the same board but must not appear here.
    expect(text).not.toContain("备用机器人");
    expect(h.page.node.querySelectorAll(".ops-subscription-row")).toHaveLength(1);
    h.dispose();
  });
  test("without an active binding it still shows rows but refuses to create", async () => {
    const h = await panel(api([subscription()]));
    await h.bind(agentId, "");
    expect(h.text()).toContain("没有生效的看板绑定");
    expect(h.button("新增推送订阅").disabled).toBe(true);
    expect(h.page.node.querySelectorAll(".ops-subscription-row")).toHaveLength(1);
    h.dispose();
  });
  test("creating a subscription posts the owner's explicit choices after confirmation", async () => {
    const h = await panel(api());
    await h.bind();
    h.button("新增推送订阅").click(); await flush();
    // The save button stays disabled until a robot is chosen.
    expect(h.button("创建订阅").disabled).toBe(true);
    h.input("ops-subscription-robot", "robot-1", "change");
    const running = h.byId("ops-subscription-running"); running.checked = false; running.dispatch("change");
    h.input("ops-subscription-rate", "20");
    h.input("ops-subscription-coalesce", "1000");
    expect(h.button("创建订阅").disabled).toBe(false);
    h.button("创建订阅").click(); await flush();
    // Nothing is written until the owner confirms the summarized choice.
    expect(h.posts()).toHaveLength(0);
    expect(h.document.querySelector("dialog")!.textContent).toContain("Ops 群机器人");
    h.button("确认创建").click(); await flush();
    expect(h.posts()).toHaveLength(1);
    expect(h.posts()[0]!.options.body).toEqual({
      installationId, agentId, robotId: "robot-1", taskScope: null,
      eventFilter: { transitions: ["waiting", "cancelling", "completed", "failed", "cancelled", "unknown_outcome"], includeProgress: true },
      rateCapPerMinute: 20, coalesceWindowMs: 1000,
    });
    expect(h.text()).toContain("推送订阅已创建");
    expect(h.page.node.querySelectorAll(".ops-subscription-row")).toHaveLength(1);
    h.dispose();
  });
  test("toggling enabled is a revision-checked patch, not a recreate", async () => {
    const h = await panel(api([subscription()]));
    await h.bind();
    h.button("停用").click(); await flush();
    expect(h.patches()).toHaveLength(1);
    expect(h.patches()[0]!.options.body).toEqual({ expectedRevision: 1, enabled: false });
    expect(h.text()).toContain("已停用");
    h.dispose();
  });
  test("deleting confirms first and requires the deleted receipt", async () => {
    const h = await panel(api([subscription()]));
    await h.bind();
    h.button("删除").click(); await flush();
    expect(h.deletes()).toHaveLength(0);
    h.button("确认删除").click(); await flush();
    expect(h.deletes()).toHaveLength(1);
    expect(h.deletes()[0]!.options.body).toEqual({ expectedRevision: 1 });
    expect(h.text()).toContain("推送订阅已删除");
    expect(h.page.node.querySelectorAll(".ops-subscription-row")).toHaveLength(0);
    h.dispose();
  });
  test("a stale revision conflict is reported and never silently retried", async () => {
    let conflict = true;
    const base = api([subscription()]);
    const h = await panel((path, options) => {
      if (path.startsWith("/ops/subscriptions/") && (options?.method ?? "GET") === "PATCH" && conflict) { conflict = false; httpError(409); }
      return base(path, options);
    });
    await h.bind();
    h.button("停用").click(); await flush();
    expect(h.text()).toContain("修订冲突");
    expect(h.patches()).toHaveLength(1);
    h.dispose();
  });
  test("rebinding to another agent re-reads and filters to that agent", async () => {
    const h = await panel(api([subscription(), subscription({ subscriptionId: "sub-2", agentId: otherAgentId, robotId: "robot-2" })]));
    await h.bind(agentId);
    expect(h.text()).toContain("Ops 群机器人");
    expect(h.text()).not.toContain("备用机器人");
    await h.bind(otherAgentId);
    expect(h.text()).toContain("备用机器人");
    expect(h.text()).not.toContain("Ops 群机器人");
    h.dispose();
  });
  test("a late collection response renders nothing after dispose", async () => {
    const wait = deferred<unknown>();
    const h = await panel(path => path === collectionPath ? wait.promise : path === "/robots" ? [] : httpError(404));
    h.page.bind(boardId, agentId, installationId, taskOptions); await flush();
    h.dispose(); await flush();
    expect(h.page.node.textContent).toBe("");
    wait.resolve({ ...flags, subscriptions: [subscription()] }); await flush();
    expect(h.page.node.textContent).toBe("");
    expect(h.page.node.querySelectorAll(".ops-subscription-row")).toHaveLength(0);
  });
  test("an in-flight write abandoned by a scope change releases the busy latch", async () => {
    const inflight = deferred<unknown>();
    const base = api([subscription()]);
    const h = await panel((path, options) => {
      if (path.startsWith("/ops/subscriptions/") && (options?.method ?? "GET") === "PATCH") return inflight.promise;
      return base(path, options);
    });
    await h.bind(agentId);
    h.button("停用").click(); await flush();
    // The write is in flight: controls are frozen.
    expect(h.button("刷新订阅").disabled).toBe(true);
    // Switching scope abandons the write; the latch must release even though the
    // stale response has not settled and never will be applied.
    await h.bind(otherAgentId);
    expect(h.button("刷新订阅").disabled).toBe(false);
    inflight.resolve({ ...flags, subscription: subscription({ revision: 2, enabled: false }) }); await flush();
    // The stale response must not re-freeze or re-message the new scope.
    expect(h.button("刷新订阅").disabled).toBe(false);
    expect(h.text()).not.toContain("推送订阅已停用");
    h.dispose();
  });
});

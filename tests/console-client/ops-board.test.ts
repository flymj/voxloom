import { describe, expect, test } from "bun:test";
import { deferred, featureHarness, flush } from "./support/feature-harness.ts";
import { columnFor, mergeEvents, keepSnapshot, BoundedPoller, SubmissionIntent, parseTask, type PollTimerHandle, type Task } from "../../src/admin/console/client/features/ops/model.ts";

// Synthetic owner-scoped fixtures; no Runtime, SSH or external messages are exercised.
const boardId = "11111111-1111-4111-8111-111111111111", agentId = "22222222-2222-4222-8222-222222222222";
const scope = { provider: "board", boardId, agentId, installationId: "installation-1", bindingEpoch: 2, operatorId: "user_test" } as const;
const snapshot = { agentRevision: 4, skills: [{ name: "inspect", digest: "a".repeat(64) }], knowledgeBases: [{ kbId: "lab", revision: null }], targets: [{ targetId: "lab", configVersion: 3 }] };
const task: Task = { taskId: "task-1", scope, clientRequestId: "request-1", prompt: "Inspect <img src=x> without assuming success", explicitTargetIds: ["lab"], snapshot, retryOfTaskId: null, status: "queued", revision: 4, eventCursor: 4, grantId: null, runId: null, sessionId: null, pendingActionId: null, createdAt: 1000, updatedAt: 1000, observedAt: 1000, executionAt: null, terminalAt: null, cancellationRequestedAt: null, result: null, error: null, logCapture: { state: "unavailable" }, delivery: { state: "not_requested" } };
const event = (cursor: number, source = "runtime", eventId = `event-${cursor}`) => ({ taskId: task.taskId, cursor, source, eventId, revision: cursor, observedAt: 1000, eventAt: 900, kind: "progress", data: { kind: "progress", text: "Reading observed output" } });

class Clock {
  now = 0; id = 0; jobs = new Map<number, { at: number; fn: () => void }>();
  setTimeout = (fn: () => void, delay: number): PollTimerHandle => { const id = ++this.id; this.jobs.set(id, { at: this.now + delay, fn }); return id as unknown as PollTimerHandle; };
  clearTimeout = (id: PollTimerHandle) => { this.jobs.delete(id as unknown as number); };
  async tick(ms: number) { this.now += ms; for (const [id, job] of [...this.jobs]) if (job.at <= this.now) { this.jobs.delete(id); job.fn(); } await flush(); }
}

describe("Ops board pure safety rules", () => {
  test("validates malformed and cross-board records without inventing failure", () => {
    expect(parseTask(task, boardId).status).toBe("queued"); expect(parseTask({ ...task, status: "future" }, boardId).status).toBe("future");
    for (const value of [null, {}, { ...task, scope: { ...scope, boardId: "other" } }, { ...task, revision: 0 }, { ...task, snapshot: { ...snapshot, skills: null } }, { ...task, result: { summary: "done" } }]) expect(() => parseTask(value, boardId)).toThrow();
  });
  test("groups lifecycle without coercing unknown states or unknown outcomes", () => {
    expect(["queued", "running", "cancelling", "waiting", "unknown_outcome", "completed", "failed", "cancelled"].map(columnFor)).toEqual(["pending", "executing", "executing", "attention", "attention", "ended", "ended", "ended"]);
    expect(columnFor("future_state")).toBe(null);
  });
  test("rejects stale snapshots and preserves an unknown terminal", () => {
    expect(keepSnapshot(task as any, { ...task, revision: 3 } as any)).toBe(task);
    const unknown = { ...task, status: "unknown_outcome", terminalAt: 123 };
    expect(() => keepSnapshot(unknown as any, { ...task, revision: 5, status: "cancelled" } as any)).toThrow();
  });
  test("event replay is namespaced, bounded and detects gaps", () => {
    expect(mergeEvents([event(1)] as any, [event(1), event(2, "other", "event-1")] as any).map(e => e.source)).toEqual(["runtime", "other"]);
    expect(() => mergeEvents([event(1)] as any, [event(3)] as any)).toThrow();
    expect(mergeEvents([], Array.from({ length: 100 }, (_, i) => event(i + 1)) as any, 20)).toHaveLength(20);
  });
  test("pending submission owns an immutable complete payload and never regenerates on lookup", () => {
    const payload = { boardId, agentId, expectedBindingEpoch: 2, expectedAgentRevision: 4, prompt: "Inspect", targets: [{ targetId: "lab", configVersion: 3 }], grant: { mode: "full_control", durationMs: 60000 } };
    const intent = new SubmissionIntent(payload as any, "stable-id"); payload.prompt = "changed"; payload.targets[0]!.configVersion = 99;
    expect(intent.payload.prompt).toBe("Inspect"); expect(intent.payload.targets[0]!.configVersion).toBe(3);
    expect(intent.payload.clientRequestId).toBe("stable-id"); expect(intent.payload).toBe(intent.payload);
  });
  test("polls at 5s/2s, never overlaps, pauses, immediately resumes and disposes", async () => {
    const clock = new Clock(), pending = deferred<void>(); let reads = 0, visible = true, current = true;
    const poller = new BoundedPoller(async () => { reads++; if (reads === 1) await pending.promise; }, () => visible && current, 5000, clock);
    void poller.refresh(); await flush(); await clock.tick(15000); expect(reads).toBe(1);
    pending.resolve(); await flush(); await clock.tick(4999); expect(reads).toBe(1); await clock.tick(1); expect(reads).toBe(2);
    visible = false; poller.pause(); await clock.tick(30000); expect(reads).toBe(2);
    visible = true; await poller.refresh(); expect(reads).toBe(3); poller.dispose(); await clock.tick(30000); expect(reads).toBe(3);
    const detail = new BoundedPoller(async () => { reads++; }, () => current, 2000, clock); await detail.refresh(); await clock.tick(2000); expect(reads).toBe(5);
    current = false; await clock.tick(2000); expect(reads).toBe(5); expect(clock.jobs.size).toBe(0); detail.dispose();
  });
  test("read failures exponentially back off to 30s without clearing data", async () => {
    const clock = new Clock(); let reads = 0;
    const poller = new BoundedPoller(async () => { reads++; throw new Error("offline"); }, () => true, 5000, clock);
    await poller.refresh(); await clock.tick(9999); expect(reads).toBe(1); await clock.tick(1); expect(reads).toBe(2);
    await clock.tick(20000); expect(reads).toBe(3); await clock.tick(30000); expect(reads).toBe(4); expect([...clock.jobs.values()][0]!.at - clock.now).toBe(30000); poller.dispose();
  });
});

describe("Ops board factual DOM", () => {
  test("four columns keep unknown outcome under attention, with no invented progress or unsafe links", async () => {
    const h = await featureHarness("./features/ops/view.ts", "taskBoard", async () => ({}), false, [[task, { ...task, taskId: "unknown", status: "unknown_outcome" }, { ...task, taskId: "future", status: "future_state" }], () => {}, true]);
    const text = h.page.node.textContent;
    for (const label of ["待开始", "执行中", "需要关注", "已结束", "远程结果未知", "数据契约", "数据已过期", "暂无执行反馈"]) expect(text).toContain(label);
    expect(h.page.node.querySelectorAll(".ops-column")).toHaveLength(4); expect(h.page.node.querySelectorAll("a")).toHaveLength(0); expect(h.page.node.querySelectorAll("img")).toHaveLength(0);
    expect(h.page.node.querySelectorAll(".ops-attention")[0].textContent).toContain("unknown");
  });
  test("details separate execution, result, delivery and logs and show original facts only", async () => {
    const detail = { task: { ...task, status: "completed", result: { summary: "Insufficient evidence", quality: "unverified", limitations: ["Remote effects not checked"], references: [{ id: "/private/log" }] }, delivery: { state: "failed" }, logCapture: { state: "partial" } }, events: { items: [event(4)], nextCursor: null }, grants: [], grantAudit: [], pendingAction: null, manualEffectApprovalAvailable: false };
    const h = await featureHarness("./features/ops/view.ts", "taskDetail", async () => ({}), false, [detail]);
    const text = h.page.node.textContent;
    for (const value of [task.prompt, "Insufficient evidence", "Remote effects not checked", "unverified", "failed", "partial", "日志 API 尚未接入", "公开 Agent 更新", "Reading observed output", "inspect", "lab", "未固定内容版本"]) expect(text).toContain(value);
    expect(h.page.node.querySelectorAll("a")).toHaveLength(0); expect(h.page.node.querySelectorAll("img")).toHaveLength(0); expect(text).not.toContain("/private/log");
  });
});

const availability = { schemaVersion: 1, executionAvailable: false, manualEffectApprovalAvailable: false };
const board = { provider: "board", boardId, displayName: "Lab board", enabled: true, revision: 1 };
const binding = { boardId, agentId, conversationId: "board-conversation", installationId: "installation-1", workspaceId: "workspace-1", bindingEpoch: 2, state: "active", enabled: true, revision: 3 };
const agent = { agentId, displayName: "Investigator", kind: "local", enabled: true, revision: 4, capabilityPacks: ["exec"], skills: snapshot.skills, knowledgeBases: snapshot.knowledgeBases };
const target = { binding: { agentId, targetId: "lab", enabled: true, revision: 2 }, target: { targetId: "lab", displayName: "Lab machine", configVersion: 3, user: "operator", host: "lab.invalid", port: 22, enforcement: "supervised", enabled: true, pathScopes: ["/srv"] }, eligible: true, reason: "eligible" };
const base = `/ops/boards/${boardId}`;
const actions = { cancel: true, retry: false, issueGrant: false, narrowGrant: false, revokeGrant: false };
const fullDetail = { ...availability, task, events: { items: [], nextCursor: null }, grants: [], grantAudit: [], pendingAction: null, actions };
async function setup(handler?: (path: string, options: any) => unknown, available = false, environment?: unknown) {
  return featureHarness("./features/ops/index.ts", "createOpsPage", async (path, options) => {
    const result = await handler?.(path, options); if (result !== undefined) return result;
    const flags = { ...availability, executionAvailable: available };
    if (path === "/ops/boards") return { ...flags, boards: [board] };
    if (path === "/agents") return [agent, { ...agent, agentId: "qca", kind: "qca" }, { ...agent, agentId: "disabled", enabled: false }];
    if (path === base) return { ...flags, board, bindings: [binding] };
    if (path === `${base}/agents/${agentId}/composer`) return { ...flags, board, binding, agent, targets: [target] };
    if (path === `${base}/tasks?limit=50`) return { ...flags, items: [task], nextCursor: null };
    if (path === `${base}/tasks/task-1?limit=100`) return { ...fullDetail, ...flags };
    throw new Error(`Unexpected ${path}`);
  }, false, environment ? [environment] : []);
}
async function selectBoard(h: Awaited<ReturnType<typeof setup>>) { await h.page.refresh(); h.input("ops-board", boardId, "change"); await flush(); }
async function compose(h: Awaited<ReturnType<typeof setup>>) { await selectBoard(h); h.input("ops-agent", agentId, "change"); await flush(); h.input("ops-prompt", "Inspect the machine"); const check = h.byId("ops-target-lab"); check.checked = true; check.dispatch("change"); }
async function openDetail(h: Awaited<ReturnType<typeof setup>>) { await selectBoard(h); h.button(task.prompt).click(); await flush(); }
const posts = (h: Awaited<ReturnType<typeof setup>>) => h.calls.filter(call => call.options?.method === "POST" || call.options?.method === "DELETE");

describe("Ops board scoped owner workflow (synthetic HTTP fixtures)", () => {
  test("selection reads never bind; local enabled Agents only and unavailable executor disables dispatch", async () => {
    const h = await setup(); await compose(h);
    expect(posts(h)).toHaveLength(0); expect(h.byId("ops-agent").options.map(option => option.value)).toEqual(["", agentId]);
    expect(h.byId("ops-grant-mode").value).toBe(""); expect(h.button("提交任务").disabled).toBe(true); expect(h.page.node.textContent).toContain("执行器尚不可用");
    expect(h.page.node.textContent).toContain("operator@lab.invalid"); expect(h.page.node.textContent).toContain("v3"); expect(h.page.isDirty()).toBe(true); h.dispose();
  });
  test("empty or malformed responses never create fabricated tasks", async () => {
    const empty = await setup(path => path === "/ops/boards" ? { ...availability, boards: [] } : undefined); await empty.page.refresh(); expect(empty.page.node.textContent).toContain("创建看板"); empty.dispose();
    const h = await setup(path => path === `${base}/tasks?limit=50` ? { ...availability, items: [null], nextCursor: null } : undefined); await selectBoard(h); expect(h.page.node.textContent).toContain("数据"); expect(posts(h)).toHaveLength(0); h.dispose();
  });
  test("explicit bind and unbind send exact retained-slot CAS", async () => {
    let active = false;
    const h = await setup((path, options) => {
      if (path === base) return { ...availability, board, bindings: [{ ...binding, enabled: active, state: active ? "active" : "unbound" }] };
      if (path === `${base}/agents/${agentId}`) { active = options.method === "POST"; return { ...availability, binding: { ...binding, enabled: active } }; }
    });
    await selectBoard(h); h.input("ops-agent", agentId, "change"); await flush(); expect(posts(h)).toHaveLength(0);
    h.button("绑定 Agent").click(); await flush(); h.button("确认绑定").click(); await flush(); expect(posts(h)[0]?.options.body).toEqual({ expectedRevision: 3 });
    h.button("解除绑定").click(); await flush(); h.button("确认解除").click(); await flush(); expect(posts(h)[1]?.options.method).toBe("DELETE"); expect(posts(h)[1]?.options.body).toEqual({ expectedRevision: 3 }); h.dispose();
  });
  test("full-control consent includes machine/account/version/finite expiry and protects double submit", async () => {
    const pending = deferred<unknown>(); const h = await setup(path => path === `${base}/tasks` ? pending.promise : undefined, true);
    await compose(h); h.input("ops-grant-mode", "full_control", "change"); h.input("ops-grant-minutes", "30"); h.button("提交任务").click(); await flush();
    const dialog = h.document.querySelector("dialog").textContent; for (const value of ["operator@lab.invalid", "v3", "30", "共享账号", "不是沙箱", "撤销"]) expect(dialog).toContain(value);
    expect(posts(h)).toHaveLength(0); h.button("确认授权并提交").click(); await flush(); h.button("提交任务").click(); await flush(); expect(posts(h)).toHaveLength(1); expect(h.page.isBusy()).toBe(true); expect(await h.page.beforeLeave()).toBe(false);
    expect(posts(h)[0]?.options.body).toMatchObject({ agentId, expectedBindingEpoch: 2, expectedAgentRevision: 4, prompt: "Inspect the machine", targets: [{ targetId: "lab", configVersion: 3 }], grant: { mode: "full_control", durationMs: 1800000 } });
    const accepted = { ...task, clientRequestId: posts(h)[0]!.options.body.clientRequestId, prompt: "Inspect the machine" };
    pending.resolve({ ...availability, task: accepted, duplicate: false }); await flush(); expect(h.page.node.textContent).toContain("等待开始"); expect(h.page.isBusy()).toBe(false); h.dispose();
  });
  test("submission timeout locks the same complete intent and only offers read-only lookup", async () => {
    const h = await setup(path => { if (path === `${base}/tasks`) throw new Error("timeout"); if (path === `${base}/tasks/lookup`) return { ...availability, task: null }; }, true);
    await compose(h); h.button("提交任务").click(); await flush(); h.button("确认提交").click(); await flush();
    expect(h.page.node.textContent).toContain("接单尚未确认"); expect(h.button("提交任务").disabled).toBe(true); expect(h.byId("ops-prompt").disabled).toBe(true);
    h.button("查询同一请求").click(); await flush(); expect(posts(h)).toHaveLength(2); expect(posts(h)[1]?.options.body).toEqual(posts(h)[0]?.options.body);
    h.button("查询同一请求").click(); await flush(); expect(posts(h)[2]?.options.body).toEqual(posts(h)[0]?.options.body); expect(posts(h).filter(call => call.path === `${base}/tasks`)).toHaveLength(1); h.dispose();
  });
  test("wrong acceptance identity is uncertain rather than clearing original intent", async () => {
    const h = await setup(path => path === `${base}/tasks` ? { ...availability, task, duplicate: false } : undefined, true); await compose(h); h.button("提交任务").click(); await flush(); h.button("确认提交").click(); await flush(); expect(h.page.node.textContent).toContain("接单尚未确认"); expect(h.byId("ops-prompt").value).toBe("Inspect the machine"); expect(h.button("提交任务").disabled).toBe(true); h.dispose();
  });
  test("dispose aborts hanging reads immediately and removes all timeout jobs", async () => {
    const wait = deferred<unknown>(), clock = new Clock(); const h = await setup(path => path === "/ops/boards" ? wait.promise : undefined, false, { clock }); const refreshing = h.page.refresh(); await flush(); h.dispose(); await flush(); expect(clock.jobs.size).toBe(0); await refreshing; expect(h.page.node.textContent).toBe("");
  });
  test("cancel races preserve confirmed completion and unknown outcome", async () => {
    for (const status of ["completed", "unknown_outcome"]) {
      const h = await setup(path => path === `${base}/tasks/task-1/cancel` ? { ...availability, task: { ...task, revision: 5, eventCursor: 5, status, terminalAt: 2000 } } : undefined);
      await openDetail(h); h.button("请求取消").click(); await flush(); h.button("确认取消").click(); await flush();
      expect(posts(h)[0]?.options.body).toEqual({ expectedRevision: 4 }); expect(h.page.node.textContent).toContain(status === "completed" ? "执行完成" : "远程结果未知"); h.dispose();
    }
  });
  test("409 reloads facts but requires explicit acceptance before any second CAS write", async () => {
    let writes = 0;
    const h = await setup(path => { if (path.endsWith("/cancel")) { writes++; throw { status: 409 }; } if (path === `${base}/tasks/task-1?limit=100`) return { ...fullDetail, task: { ...task, revision: writes ? 5 : 4 } }; });
    await openDetail(h); h.button("请求取消").click(); await flush(); h.button("确认取消").click(); await flush(); expect(writes).toBe(1); expect(h.button("请求取消").disabled).toBe(true);
    h.button("接受最新事实").click(); await flush(); expect(writes).toBe(1); h.button("请求取消").click(); await flush(); h.button("确认取消").click(); await flush(); expect(posts(h)[1]?.options.body.expectedRevision).toBe(5); h.dispose();
  });
  test("real pending grant uses exact task/action anchors and full-control consent", async () => {
    const pendingAction = { actionId: "action-1", taskId: task.taskId, revision: 2, kind: "grant", status: "pending", ownerOperatorId: "user_test", prompt: "Choose finite target authority", expiresAt: Date.now() + 600000 };
    const waiting = { ...fullDetail, task: { ...task, status: "waiting", pendingActionId: "action-1" }, pendingAction, actions: { ...actions, issueGrant: true } };
    const h = await setup(path => path === `${base}/tasks/task-1?limit=100` ? waiting : path === `${base}/tasks/task-1/grant` ? { ...availability, task } : undefined);
    await openDetail(h); h.button("处理待授权操作").click(); await flush(); expect(posts(h)).toHaveLength(0);
    expect(h.byId("ops-detail-grant-mode").value).toBe(""); h.input("ops-detail-grant-mode", "full_control", "change"); h.input("ops-detail-grant-minutes", "10"); h.button("签发任务授权").click(); await flush();
    expect(h.document.querySelector("dialog").textContent).toContain("operator@lab.invalid"); h.button("确认签发授权").click(); await flush();
    expect(posts(h)[0]?.options.body).toEqual({ expectedRevision: 4, choice: { mode: "full_control", durationMs: 600000 }, pendingAction: { actionId: "action-1", expectedRevision: 2 } }); h.dispose();
  });
  test("revoke-only and revoke-and-cancel retain exact grant CAS and unknown terminal", async () => {
    const grant = { grantId: "grant-1", taskId: task.taskId, revision: 7, expiresAt: Date.now() + 600000, revokedAt: null, issuer: { operatorId: "user_test" }, scope: { targetIds: snapshot.targets, operationKinds: ["exec", "handle_read", "handle_cancel"], sideEffectCeiling: "mutating", pathScopes: ["/srv"] } };
    for (const [label, confirm, mode] of [["仅撤销授权", "确认仅撤销", "revoke_only"], ["撤销并请求取消", "确认撤销并取消", "revoke_and_cancel"]]) {
      const h = await setup(path => path === `${base}/tasks/task-1?limit=100` ? { ...fullDetail, task: { ...task, grantId: "grant-1", status: "unknown_outcome", terminalAt: 2000 }, grants: [grant], actions: { ...actions, revokeGrant: true } } : path.endsWith("/grant/revoke") ? { ...availability, task: { ...task, grantId: "grant-1", status: "unknown_outcome", terminalAt: 2000, revision: 5 }, grant: { ...grant, revision: 8, revokedAt: Date.now() } } : undefined);
      await openDetail(h); h.button(label!).click(); await flush(); h.button(confirm!).click(); await flush(); expect(posts(h)[0]?.options.body).toEqual({ expectedRevision: 4, grantId: "grant-1", expectedGrantRevision: 7, mode }); expect(h.page.node.textContent).toContain("远程结果未知"); h.dispose();
    }
  });
  test("grant narrowing and reissue are separate explicit actions with grant revision", async () => {
    const grant = { grantId: "grant-1", taskId: task.taskId, revision: 7, expiresAt: Date.now() + 600000, revokedAt: null, issuer: { operatorId: "user_test" }, scope: { targetIds: snapshot.targets, operationKinds: ["exec", "read", "collect", "handle_read", "handle_cancel"], sideEffectCeiling: "mutating", pathScopes: ["/srv"] } };
    const h = await setup(path => path === `${base}/tasks/task-1?limit=100` ? { ...fullDetail, task: { ...task, grantId: "grant-1" }, grants: [grant], actions: { ...actions, narrowGrant: true, issueGrant: true } } : path.endsWith("/grant/narrow") ? { ...availability, grant: { ...grant, revision: 8 } } : path.endsWith("/grant") ? { ...availability, task } : undefined);
    await openDetail(h); h.button("收窄为只读").click(); await flush(); h.button("确认收窄").click(); await flush();
    expect(posts(h)[0]?.options.body).toEqual({ grantId: "grant-1", expectedGrantRevision: 7, restriction: { scope: { ...grant.scope, operationKinds: ["read", "collect", "handle_read"], sideEffectCeiling: "read_only" } } });
    h.button("重新签发授权").click(); await flush(); h.input("ops-detail-grant-mode", "read_only", "change"); h.input("ops-detail-grant-minutes", "5"); h.button("签发任务授权").click(); await flush(); h.button("确认签发授权").click(); await flush(); expect(posts(h)[1]?.options.body.supersedes).toEqual({ grantId: "grant-1", expectedRevision: 7 }); h.dispose();
  });
  test("explicit retry creates a new linked intent and never reuses old permission", async () => {
    const h = await setup(path => path === `${base}/tasks/task-1?limit=100` ? { ...fullDetail, task: { ...task, status: "unknown_outcome" }, actions: { ...actions, retry: true } } : path.endsWith("/retry") ? (() => { throw new Error("timeout"); })() : path.endsWith("/lookup") ? { ...availability, task: null } : undefined, true);
    await openDetail(h); h.button("新建重试任务").click(); await flush(); expect(h.document.querySelector("dialog").textContent).toContain("重复"); h.button("我理解，准备新任务").click(); await flush(); expect(h.byId("ops-grant-mode").value).toBe(""); expect(h.byId("ops-target-lab").checked).toBe(false);
    h.button("提交任务").click(); await flush(); h.button("确认提交").click(); await flush(); expect(posts(h)[0]?.path).toBe(`${base}/tasks/task-1/retry`); expect(posts(h)[0]?.options.body.clientRequestId).not.toBe(task.clientRequestId);
    h.button("查询同一请求").click(); await flush(); expect(posts(h)[1]?.options.body).toEqual({ ...posts(h)[0]?.options.body, predecessorTaskId: task.taskId }); h.dispose();
  });
  test("scope guard after confirmation refuses writes and stale detached cards cannot fetch", async () => {
    const h = await setup(); await openDetail(h); const old = h.button(task.prompt); h.input("ops-board", "", "change"); await flush(); const count = h.calls.length; old.click(); await flush(); expect(h.calls).toHaveLength(count); h.dispose();
    const next = await setup(); await openDetail(next); next.button("请求取消").click(); await flush(); next.context.guard = () => { throw new DOMException("account changed", "AbortError"); }; next.button("确认取消").click(); await flush(); expect(posts(next)).toHaveLength(0); next.dispose();
  });
  test("unknown status disables mutations even when service flags are inconsistent", async () => {
    const h = await setup(path => path === `${base}/tasks/task-1?limit=100` ? { ...fullDetail, task: { ...task, status: "future_state" } } : undefined); await openDetail(h); expect(h.button("请求取消").disabled).toBe(true); expect(h.page.node.textContent).toContain("数据契约"); h.dispose();
  });
  test("page polls active detail at 2s and board at 5s, hidden pauses and disposal removes timers", async () => {
    const clock = new Clock(); let visible = true;
    const h = await setup(undefined, false, { clock, visible: () => visible }); await openDetail(h);
    const boardReads = () => h.calls.filter(call => call.path === `${base}/tasks?limit=50`).length;
    const detailReads = () => h.calls.filter(call => call.path === `${base}/tasks/task-1?limit=100`).length;
    expect(boardReads()).toBe(1); expect(detailReads()).toBe(1); await clock.tick(2000); expect(detailReads()).toBe(2); expect(boardReads()).toBe(1);
    await clock.tick(3000); expect(boardReads()).toBe(2); visible = false; h.window.dispatch("visibilitychange"); const count = h.calls.length; await clock.tick(30000); expect(h.calls).toHaveLength(count);
    visible = true; h.window.dispatch("visibilitychange"); await flush(); expect(h.calls.length).toBeGreaterThan(count); h.dispose(); expect(clock.jobs.size).toBe(0); await clock.tick(30000); expect(h.page.node.textContent).toBe("");
  });
  test("terminal details stop automatic polling but support explicit readonly reload", async () => {
    const clock = new Clock(); const h = await setup(path => path === `${base}/tasks/task-1?limit=100` ? { ...fullDetail, task: { ...task, status: "unknown_outcome" } } : undefined, false, { clock }); await openDetail(h);
    const reads = () => h.calls.filter(call => call.path === `${base}/tasks/task-1?limit=100`).length;
    await clock.tick(2000); expect(reads()).toBe(1); h.button("重新读取任务").click(); await flush(); expect(reads()).toBe(2); h.dispose();
  });
  test("resource changes before confirmation lock draft instead of silently advancing versions", async () => {
    let reads = 0; const h = await setup(path => path.endsWith("/composer") ? { ...availability, executionAvailable: true, board, binding, agent: { ...agent, revision: ++reads === 1 ? 4 : 5 }, targets: [target] } : undefined, true);
    await compose(h); h.button("提交任务").click(); await flush(); expect(posts(h)).toHaveLength(0); expect(h.document.querySelectorAll("dialog")).toHaveLength(0); expect(h.page.node.textContent).toContain("上下文已变化"); expect(h.byId("ops-prompt").value).toBe("Inspect the machine"); h.dispose();
  });
  test("changing board clears prior task grant account details and stale editor cannot issue", async () => {
    const pendingAction = { actionId: "action-1", taskId: task.taskId, revision: 2, kind: "grant", status: "pending", ownerOperatorId: "user_test", prompt: "Grant", expiresAt: Date.now() + 600000 };
    const h = await setup(path => path === `${base}/tasks/task-1?limit=100` ? { ...fullDetail, task: { ...task, pendingActionId: "action-1" }, pendingAction, actions: { ...actions, issueGrant: true } } : undefined); await openDetail(h); h.button("处理待授权操作").click(); await flush(); const old = h.button("签发任务授权"); h.input("ops-board", "", "change"); await flush(); expect(h.page.node.textContent).not.toContain("operator@lab.invalid"); old.click(); await flush(); expect(posts(h)).toHaveLength(0); h.dispose();
  });
  test("scope change and disposal fence delayed reads and pending dialogs", async () => {
    const wait = deferred<unknown>(); const h = await setup(path => path === `${base}/tasks/task-1?limit=100` ? wait.promise : undefined); await selectBoard(h); h.button(task.prompt).click(); await flush(); h.input("ops-board", "", "change"); await flush(); wait.resolve(fullDetail); await flush(); expect(h.page.node.textContent).not.toContain("原始 Prompt"); h.dispose();
    const next = await setup(); await openDetail(next); next.button("请求取消").click(); await flush(); next.page.dispose(); await flush(); expect(next.document.querySelectorAll("dialog")).toHaveLength(0); expect(next.page.node.textContent).toBe(""); expect(posts(next)).toHaveLength(0);
  });
});

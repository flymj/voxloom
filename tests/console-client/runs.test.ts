import { describe, expect, test } from "bun:test";
import { deferred, featureHarness, flush } from "./support/feature-harness.ts";

const task = { taskId: "t1", installationId: "i1", status: "failed", revision: 4, attemptCount: 2, requestDigest: "digest-safe", integrationState: "conflict", notificationState: "failed", admittedAt: 1, startedAt: 2, completedAt: 3, updatedAt: 4, actorId: "actor", actorDisplayName: "Person", request: "<img src=x onerror=bad()>", resultText: "FULL RESULT", errorText: "FULL ERROR" };
const detail = { task, logicalTask: { latestAttemptId: "attempt-2", intention: "Original intention" }, attempts: [{ attempt: { attemptId: "attempt-2", revision: 6, attemptNumber: 2, status: "failed" }, authority: { accessMode: "read_only", repositories: [{ repositoryId: "repo", displayName: "Repository", accessMode: "read_only", bindingRevision: 3 }] }, result: { summary: "Result summary", facts: ["fact"], gaps: ["gap"] }, runs: [{ runId: "run", status: "failed", receipt: { proof: "receipt-value" } }], deliveries: [{ state: "dead_letter", lastError: "outcome_unknown" }] }], schedule: { status: "failed" }, runs: [], events: [{ eventType: "failure", detail: { reason: "legacy event" } }], notification: { state: "failed", providerReceipt: "notify-receipt", lastError: "delivery failed" }, messageEffects: [{ state: "pending" }], incidentTimeline: { events: [{ eventType: "TaskFailed", causationEventId: "cause-id", globalPosition: 19 }], projection: { divergent: true, lag: 3 }, execution: { lifecycle: "failed", quality: "with_gaps" }, delivery: { acceptance: "delivered", terminal: "unknown" } } };
async function setup(handler?: (p: string, o: any) => any) {
  return featureHarness("./features/runs/index.ts", "createRunsPage", async (p, o) => {
    const result = await handler?.(p, o); if (result !== undefined) return result;
    if (p === "/installations") return [{ installationId: "i1", displayName: "Room One" }, { installationId: "i2", displayName: "Room Two" }];
    if (p === "/tasks") return { total: 1, states: { failed: 1 } };
    if (p.startsWith("/tasks?")) return { installationId: p.includes("i2") ? "i2" : "i1", tasks: p.includes("i2") ? [] : [task] };
    if (p === "/tasks/t1") return detail;
    throw new Error("Unexpected " + p);
  });
}
async function open(h: Awaited<ReturnType<typeof setup>>) { await h.page.refresh(); h.input("runs-installation", "i1", "change"); await flush(); h.button("查看任务 t1").click(); await flush(); }

describe("scoped run records", () => {
  test("pending task acceptance survives reselect reload and refresh until explicitly accepted", async () => {
    let writes = 0; const h = await setup(p => { if (p.endsWith("/retry")) { if (++writes === 1) throw { status: 409 }; return {}; } if (p === "/tasks/t1") return { ...detail, task: { ...task, revision: writes ? 5 : 4 } }; });
    await open(h); h.button("重试任务").click(); await flush(); h.button("确认重试").click(); await flush();
    h.button("查看任务 t1").click(); await flush(); expect(h.button("重试任务").disabled).toBe(true);
    h.button("重新读取任务").click(); await flush(); expect(h.button("重试任务").disabled).toBe(true);
    h.button("刷新记录").click(); await flush(); h.button("查看任务 t1").click(); await flush(); expect(h.button("重试任务").disabled).toBe(true); expect(writes).toBe(1);
    h.button("使用最新修订继续").click(); await flush(); expect(h.button("重试任务").disabled).toBe(false); h.button("重试任务").click(); await flush(); expect(writes).toBe(1); h.button("确认重试").click(); await flush(); expect(writes).toBe(2); expect(h.calls.filter(c => c.path.endsWith("/retry"))[1]?.options.body.expectedRevision).toBe(5); h.dispose();
  });
  test("task acceptance is object-scoped across selection and unknown-outcome rereads", async () => {
    const h = await setup(p => { if (p === "/tasks?installationId=i1") return { installationId: "i1", tasks: [task, { ...task, taskId: "t2" }] }; if (p === "/tasks/t2") return { ...detail, task: { ...task, taskId: "t2" } }; if (p.endsWith("/retry")) throw new Error("unconfirmed outcome"); });
    await open(h); h.button("重试任务").click(); await flush(); h.button("确认重试").click(); await flush();
    h.button("查看任务 t2").click(); await flush(); expect(h.button("重试任务").disabled).toBe(false);
    h.button("查看任务 t1").click(); await flush(); expect(h.button("重试任务").disabled).toBe(true); h.button("使用最新修订继续").click(); await flush(); expect(h.button("重试任务").disabled).toBe(false); expect(h.calls.filter(c => c.path.endsWith("/retry"))).toHaveLength(1); h.dispose();
    const next = await setup(); await open(next); expect(next.button("重试任务").disabled).toBe(false); next.dispose();
  });
  test("unconfirmed mutation outcome cannot accept an unread stale revision", async () => {
    const h = await setup(p => { if (p.endsWith("/retry")) throw new Error("connection lost"); }); await open(h); h.button("重试任务").click(); await flush(); h.button("确认重试").click(); await flush();
    const accept = h.page.node.querySelectorAll("button").find((b: any) => b.textContent === "使用最新修订继续"); expect(accept === undefined || accept.disabled).toBe(true);
    h.button("重新读取任务").click(); await flush(); h.button("使用最新修订继续").click(); await flush(); expect(h.button("重试任务").disabled).toBe(false); expect(h.calls.filter(c => c.path.endsWith("/retry"))).toHaveLength(1); h.dispose();
  });
  test("dispose closes pending action dialog and account guard prevents sending after confirmation", async () => {
    const h = await setup(); await open(h); h.button("重试任务").click(); await flush(); h.page.dispose(); expect(h.document.querySelectorAll("dialog")).toHaveLength(0); await flush(); expect(h.calls.some(c => c.options?.method === "POST")).toBe(false);
    const h2 = await setup(); await open(h2); h2.button("重试任务").click(); await flush(); h2.context.guard = () => { throw new DOMException("account changed", "AbortError"); }; h2.button("确认重试").click(); await flush(); expect(h2.calls.some(c => c.options?.method === "POST")).toBe(false); h2.dispose();
  });
  test("global summary never fetches private list before explicit scope selection", async () => {
    const h = await setup(); expect(h.calls).toHaveLength(0); await h.page.refresh(); expect(h.calls.map(c => c.path).sort()).toEqual(["/installations", "/tasks"]); expect(h.page.node.textContent).not.toContain("Person");
    h.input("runs-installation", "i1", "change"); await flush(); expect(h.page.node.textContent).toContain("digest-safe"); expect(h.page.node.textContent).toContain("conflict"); expect(h.page.node.textContent).not.toContain("FULL RESULT");
    h.input("runs-state", "failed", "change"); await flush(); expect(h.calls.at(-1)?.path).toBe("/tasks?installationId=i1&state=failed"); h.dispose();
  });
  test("detail presents actor, full safe text, authority, receipts, causal events and projection", async () => {
    const h = await setup(); await open(h); const text = h.page.node.textContent;
    for (const value of ["Person", "FULL RESULT", "FULL ERROR", "attempt-2", "Repository", "receipt-value", "notify-receipt", "cause-id", "需要核对", "未知", "<img src=x onerror=bad()>"]) expect(text).toContain(value);
    expect(h.page.node.querySelectorAll("img")).toHaveLength(0); expect(text).not.toContain("TTFT"); expect(h.button("取消任务").disabled).toBe(true); h.dispose();
  });
  test("retry sends latest attempt CAS only after explicit confirmation", async () => {
    const h = await setup(p => p.endsWith("/retry") ? {} : undefined); await open(h); h.button("重试任务").click(); await flush(); expect(h.calls.filter(c => c.options?.method === "POST")).toHaveLength(0);
    h.button("确认重试").click(); await flush(); expect(h.calls.find(c => c.path.endsWith("/retry"))?.options.body).toEqual({ expectedRevision: 4, expectedAttemptId: "attempt-2", expectedAttemptRevision: 6 }); h.dispose();
  });
  test("409 rereads detail, locks actions until explicit acceptance, never retries automatically", async () => {
    let changed = false;
    const h = await setup((p, o) => { if (p.endsWith("/retry")) { changed = true; throw { status: 409 }; } if (p === "/tasks/t1" && changed) return { ...detail, task: { ...task, revision: 5 }, attempts: [{ ...detail.attempts[0], attempt: { attemptId: "attempt-3", revision: 8 } }], logicalTask: { latestAttemptId: "attempt-3" } }; });
    await open(h); h.button("重试任务").click(); await flush(); h.button("确认重试").click(); await flush(); expect(h.calls.filter(c => c.path === "/tasks/t1")).toHaveLength(2); expect(h.button("重试任务").disabled).toBe(true);
    h.button("使用最新修订继续").click(); await flush(); expect(h.button("重试任务").disabled).toBe(false); expect(h.calls.filter(c => c.path.endsWith("/retry"))).toHaveLength(1);
    h.button("重试任务").click(); await flush(); h.button("确认重试").click(); await flush(); expect(h.calls.filter(c => c.path.endsWith("/retry"))[1]?.options.body).toEqual({ expectedRevision: 5, expectedAttemptId: "attempt-3", expectedAttemptRevision: 8 }); h.dispose();
  });
  test("scope change immediately clears detail and rejects late previous-scope response", async () => {
    const pending = deferred<any>(); let reads = 0; const h = await setup(p => p === "/tasks/t1" && ++reads === 1 ? pending.promise : undefined);
    await h.page.refresh(); h.input("runs-installation", "i1", "change"); await flush(); const old = h.button("查看任务 t1"); old.click(); await flush(); h.input("runs-installation", "i2", "change"); await flush(); pending.resolve(detail); await flush();
    expect(h.page.node.textContent).not.toContain("Person"); old.click(); await flush(); expect(h.calls.filter(c => c.path === "/tasks/t1")).toHaveLength(1); h.dispose();
  });
  test("queued cancellation is guarded and pending write blocks leave and scope changes", async () => {
    const pending = deferred<any>(); const h = await setup(p => p === "/tasks/t1" ? { ...detail, task: { ...task, status: "queued" } } : p.endsWith("/cancel") ? pending.promise : undefined); await open(h);
    expect(h.button("重试任务").disabled).toBe(true); h.button("取消任务").click(); await flush(); h.button("确认取消").click(); await flush(); expect(await h.page.beforeLeave()).toBe(false); expect(h.byId("runs-installation").disabled).toBe(true);
    pending.resolve({}); await flush(); expect(h.page.isBusy()).toBe(false); h.dispose();
  });
  test("unknown task states cannot enable mutation and dispose prevents late updates", async () => {
    const h = await setup(p => p === "/tasks/t1" ? { ...detail, task: { ...task, status: "future_state" } } : undefined); await open(h); expect(h.button("取消任务").disabled).toBe(true); expect(h.button("重试任务").disabled).toBe(true); expect(h.page.node.textContent).toContain("未知"); const old = h.button("重新读取任务"); h.dispose(); old.click(); await flush(); expect(h.page.node.textContent).toBe("");
    const wait = deferred<any>(); const h2 = await setup(p => p === "/tasks" ? wait.promise : undefined); const refresh = h2.page.refresh(); h2.dispose(); wait.resolve({ total: 10, states: {} }); await refresh; expect(h2.page.node.textContent).toBe("");
  });
});

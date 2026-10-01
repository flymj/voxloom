import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpsTaskStore } from "../src/ops/ops-task-store.ts";
import { OPS_TASK_TABLES_DDL, type OpsTaskScope } from "../src/ops/ops-task-schema.ts";

const databases: Database[] = [];
const roots: string[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const scope: OpsTaskScope = {
  provider: "board", boardId: "board-1", installationId: "installation-1", bindingEpoch: 1,
  agentId: "agent-1", operatorId: "operator-1",
};
function admission(clientRequestId = "request-1", owner = scope) {
  return {
    scope: owner, clientRequestId, prompt: "Inspect the service", explicitTargetIds: ["target-1"],
    snapshot: {
      agentRevision: 3, skills: [{ name: "inspect", digest: "a".repeat(64) }],
      knowledgeBases: [{ kbId: "kb-1", revision: "rev-1" }], targets: [{ targetId: "target-1", configVersion: 2 }],
    },
  };
}
function fixture(path = ":memory:") {
  const db = new Database(path);
  databases.push(db);
  db.exec(OPS_TASK_TABLES_DDL);
  db.exec(OPS_TASK_TABLES_DDL);
  let now = 100;
  const store = new OpsTaskStore(db, { now: () => now });
  return { db, store, setNow: (value: number) => { now = value; } };
}

test("acceptance survives a real SQLite reopen without installing schema_meta", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-ops-task-"));
  roots.push(root);
  const path = join(root, "tasks.sqlite");
  const { db, store } = fixture(path);
  const accepted = store.admit(admission());
  expect(accepted.duplicate).toBe(false);
  expect(accepted.task).toMatchObject({ scope, prompt: "Inspect the service", status: "queued", revision: 1, eventCursor: 1 });
  expect(db.query("SELECT name FROM sqlite_master WHERE name='schema_meta'").get()).toBeNull();
  databases.splice(databases.indexOf(db), 1);
  db.close();
  const reopened = fixture(path).store;
  expect(reopened.get(accepted.task.taskId)).toEqual(accepted.task);
  expect(reopened.admit(admission())).toEqual({ task: accepted.task, duplicate: true });
});

test("request replay compares original intent, retains accepted snapshot, and rejects conflicting intent", () => {
  const { store } = fixture();
  const input = admission();
  const accepted = store.admit(input).task;
  input.snapshot.agentRevision = 4;
  input.snapshot.targets[0]!.configVersion = 7;
  expect(store.admit(input)).toEqual({ task: accepted, duplicate: true });
  expect(() => store.admit({ ...input, prompt: "Restart it" })).toThrow(/request.*conflict/i);
  expect(() => store.admit({ ...input, explicitTargetIds: ["target-2"] })).toThrow(/request.*conflict/i);
  expect(store.get(accepted.taskId)?.snapshot.agentRevision).toBe(3);
});

test("request identity cannot dedupe across a board, installation, epoch, agent, or operator", () => {
  const { store } = fixture();
  const accepted = store.admit(admission()).task;
  for (const changed of [
    { boardId: "board-2" }, { installationId: "installation-2" }, { bindingEpoch: 2 },
  ]) {
    const otherScope = { ...scope, ...changed };
    const other = store.admit(admission("request-1", otherScope)).task;
    expect(other.taskId).not.toBe(accepted.taskId);
    expect(store.getScoped(accepted.taskId, otherScope)).toBeNull();
    expect(store.listBoard(otherScope).items.map((task) => task.taskId)).toEqual([other.taskId]);
  }
  for (const changed of [{ agentId: "agent-2" }, { operatorId: "operator-2" }]) {
    const otherScope = { ...scope, ...changed };
    expect(() => store.admit(admission("request-1", otherScope))).toThrow(/scope|request.*conflict/i);
    expect(store.getScoped(accepted.taskId, otherScope)).toBeNull();
    expect(store.listBoard(otherScope).items).toEqual([]);
  }
});

test("strict bounded snapshots reject invented credential fields without writing a task", () => {
  const { store } = fixture();
  const input = admission();
  expect(() => store.admit({ ...input, snapshot: { ...input.snapshot, privateKey: "secret" } } as never)).toThrow();
  expect(() => store.admit({ ...input, snapshot: { ...input.snapshot, targets: [{ ...input.snapshot.targets[0], credential: "secret" }] } } as never)).toThrow();
  expect(() => store.admit({ ...input, invented: true } as never)).toThrow();
  expect(() => store.admit({ ...input, prompt: "x".repeat(32_769) })).toThrow();
  expect(() => store.admit({ ...input, explicitTargetIds: ["target-1", "target-1"] })).toThrow();
  expect(store.listBoard(scope).items).toEqual([]);
});

test("configured KB references and explicitly unpinned revisions survive durable acceptance", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-ops-kb-refs-"));
  roots.push(root);
  const path = join(root, "tasks.sqlite");
  const { db, store } = fixture(path);
  const input = admission();
  const knowledgeBases = [
    { kbId: "团队知识库/值班 指南", revision: null },
    { kbId: "./configured/研发资料", revision: null },
    { kbId: "kb://租户/服务 A", revision: "内容版本/α-1" },
  ];
  const accepted = store.admit({ ...input, snapshot: { ...input.snapshot, knowledgeBases } }).task;
  expect(accepted.snapshot.knowledgeBases).toEqual(knowledgeBases);
  expect(accepted.snapshot.knowledgeBases).toHaveLength(3);
  databases.splice(databases.indexOf(db), 1);
  db.close();
  const reopened = fixture(path).store;
  expect(reopened.get(accepted.taskId)?.snapshot.knowledgeBases).toEqual(knowledgeBases);
  expect(reopened.getScoped(accepted.taskId, scope)).toEqual(accepted);
});

test("configured KB reference strings are bounded and reject empty or control-bearing input", () => {
  const { store } = fixture();
  const input = admission();
  const boundary = { kbId: "界".repeat(512), revision: "版".repeat(512) };
  expect(store.admit({ ...input, snapshot: { ...input.snapshot, knowledgeBases: [boundary] } }).task.snapshot.knowledgeBases).toEqual([boundary]);
  const invalid = ["", "   ", "x".repeat(513), "kb\u0000ref", "kb\nref", "kb\rref", "kb\tref", "kb\u001bref", "kb\u007fref", "kb\u0085ref", "kb\u2028ref", "kb\u2029ref"];
  for (const [index, value] of invalid.entries()) {
    for (const knowledgeBase of [{ kbId: value, revision: null }, { kbId: "configured-kb", revision: value }]) {
      expect(() => store.admit({ ...input, clientRequestId: `invalid-${index}`, snapshot: { ...input.snapshot, knowledgeBases: [knowledgeBase] } })).toThrow();
    }
  }
  expect(store.listBoard(scope).items).toHaveLength(1);
});

test("KB snapshot revision must be explicit and cannot carry invented resolution authority", () => {
  const { store } = fixture();
  const input = admission();
  const valid = { kbId: "知识/服务", revision: null };
  expect(store.admit({ ...input, snapshot: { ...input.snapshot, knowledgeBases: [valid] } }).task.snapshot.knowledgeBases).toEqual([valid]);
  for (const knowledgeBase of [
    { kbId: "kb-1" }, { kbId: "kb-1", revision: undefined }, { kbId: "kb-1", revision: 1 },
    { ...valid, resolvedPath: "/private/content" }, { ...valid, privateKey: "not-a-reference" },
  ]) {
    expect(() => store.admit({ ...input, clientRequestId: "invalid", snapshot: { ...input.snapshot, knowledgeBases: [knowledgeBase] } } as never)).toThrow();
  }
  expect(() => store.admit({ ...input, clientRequestId: "too-many", snapshot: { ...input.snapshot, knowledgeBases: Array.from({ length: 65 }, (_, i) => ({ kbId: `kb-${i}`, revision: null })) } })).toThrow();
  expect(store.listBoard(scope).items).toHaveLength(1);
});

test("KB snapshot replay retains every original reference and null revision rather than newly resolved content", () => {
  const { store } = fixture();
  const input = admission();
  const original = [{ kbId: "知识/原始资料", revision: null }, { kbId: "./旧资料", revision: "已钉版本/1" }];
  const accepted = store.admit({ ...input, snapshot: { ...input.snapshot, knowledgeBases: original } }).task;
  const history = store.history(accepted.taskId, scope);
  const replay = { ...input, snapshot: { ...input.snapshot, knowledgeBases: [{ kbId: "重新解析/其他资料", revision: "new-content-revision" }] } };
  expect(store.admit(replay)).toEqual({ task: accepted, duplicate: true });
  const { snapshot, ...request } = input;
  expect(store.lookupRequest(request)?.snapshot.knowledgeBases).toEqual(original);
  expect(store.get(accepted.taskId)?.snapshot.knowledgeBases).toEqual(original);
  expect(store.history(accepted.taskId, scope)).toEqual(history);
});

test("board pages are stable and bounded", () => {
  const { store } = fixture();
  const ids = Array.from({ length: 4 }, (_, i) => store.admit(admission(`request-${i}`)).task.taskId);
  const first = store.listBoard(scope, { limit: 2 });
  const second = store.listBoard(scope, { limit: 2, after: first.nextCursor! });
  expect([...first.items, ...second.items].map((task) => task.taskId)).toEqual(ids);
  expect(second.nextCursor).toBeNull();
  expect(() => store.listBoard(scope, { limit: 101 })).toThrow();
});

function bound() {
  const f = fixture();
  const accepted = f.store.admit(admission()).task;
  const reserved = f.store.reserveDispatch(reservation(accepted.taskId, accepted.revision));
  const task = f.store.attachRun({ ...reservation(accepted.taskId, reserved.revision), runId: "run-1", sessionId: "session-1" });
  return { ...f, task };
}
function event(taskId: string, eventId: string, eventAt = 50) {
  return { taskId, scope, source: "runtime-1", runId: "run-1", sessionId: "session-1", eventId, eventAt };
}
const reference = { scope, kind: "artifact" as const, id: "artifact-1" };
const result = { summary: "Inspection complete", quality: "partial" as const, limitations: ["One target unavailable"], references: [reference] };

test("control changes use CAS and terminal tasks cannot receive grants or another run", () => {
  const { store, task } = bound();
  expect(() => store.attachGrant({ taskId: task.taskId, scope, expectedRevision: 1, grantId: "grant-1" })).toThrow(/revision/i);
  const granted = store.attachGrant({ taskId: task.taskId, scope, expectedRevision: task.revision, grantId: "grant-1" });
  expect(granted.revision).toBe(task.revision + 1);
  expect(() => store.attachRun({ taskId: task.taskId, scope, expectedRevision: granted.revision, source: "runtime-1", submissionId: "submission-1", runId: "run-2", sessionId: "session-1" })).toThrow(/run/i);
  const failed = store.projectRuntimeEvent({ ...event(task.taskId, "failed"), kind: "terminal", status: "failed", evidence: [reference], error: { code: "runtime_failed", message: "Execution failed" } }).task;
  expect(() => store.attachGrant({ taskId: task.taskId, scope, expectedRevision: failed.revision, grantId: "grant-2" })).toThrow(/terminal/i);
  expect(() => store.attachRun({ taskId: task.taskId, scope, expectedRevision: failed.revision, source: "runtime-1", submissionId: "submission-1", runId: "run-2", sessionId: "session-2" })).toThrow(/terminal/i);
  expect(() => store.requestCancellation({ taskId: task.taskId, scope, expectedRevision: failed.revision })).toThrow(/terminal/i);
});

test("progress advances cursor and observation time without invalidating a user CAS", () => {
  const { store, task, setNow } = bound();
  setNow(200);
  const progressed = store.projectRuntimeEvent({ ...event(task.taskId, "chunk-1", 70), kind: "progress", text: "Checking" }).task;
  expect(progressed).toMatchObject({ revision: task.revision, eventCursor: task.eventCursor + 1, observedAt: 200, executionAt: 70 });
  const cancelled = store.requestCancellation({ taskId: task.taskId, scope, expectedRevision: task.revision });
  expect(cancelled.status).toBe("cancelling");
  expect(cancelled.cancellationRequestedAt).toBe(200);
  expect(cancelled.revision).toBe(task.revision + 1);
});

test("Runtime ingestion checks full source/run scope and deduplicates content globally by source and ID", () => {
  const { store, task } = bound();
  const input = { ...event(task.taskId, "chunk-1"), kind: "progress" as const, text: "a" };
  const first = store.projectRuntimeEvent(input);
  expect(store.projectRuntimeEvent(input)).toEqual({ task: first.task, duplicate: true });
  expect(() => store.projectRuntimeEvent({ ...input, text: "b" })).toThrow(/event.*conflict/i);
  for (const patch of [
    { scope: { ...scope, boardId: "elsewhere" } }, { scope: { ...scope, operatorId: "other" } },
    { source: "other-runtime" }, { runId: "other-run" }, { sessionId: "other-session" },
  ]) expect(() => store.projectRuntimeEvent({ ...input, ...patch })).toThrow(/scope|binding/i);
  const another = store.admit(admission("another")).task;
  const reserved = store.reserveDispatch(reservation(another.taskId, another.revision, "submission-2"));
  store.attachRun({ ...reservation(another.taskId, reserved.revision, "submission-2"), runId: "run-2", sessionId: "session-2" });
  expect(() => store.projectRuntimeEvent({ ...input, taskId: another.taskId, runId: "run-2", sessionId: "session-2" })).toThrow(/event.*conflict/i);
});

test("late nonterminal events append without rolling state or execution time backward", () => {
  const { store, task, setNow } = bound();
  const waiting = store.projectRuntimeEvent({ ...event(task.taskId, "wait", 80), kind: "waiting" }).task;
  setNow(300);
  const late = store.projectRuntimeEvent({ ...event(task.taskId, "run", 40), kind: "running" }).task;
  expect(late.status).toBe("waiting");
  expect(late.revision).toBe(waiting.revision);
  expect(late.eventCursor).toBe(waiting.eventCursor + 1);
  expect(late.executionAt).toBe(80);
  expect(late.observedAt).toBe(300);
});

test("completion requires a published nonempty result and first terminal payload wins", () => {
  const { store, task } = bound();
  const terminal = { ...event(task.taskId, "complete"), kind: "terminal" as const, status: "completed" as const, evidence: [reference] };
  expect(() => store.projectRuntimeEvent(terminal)).toThrow(/result/i);
  expect(() => store.publishResult({ ...event(task.taskId, "empty"), result: { references: [], limitations: [] } })).toThrow();
  store.publishResult({ ...event(task.taskId, "result"), result });
  const completed = store.projectRuntimeEvent(terminal).task;
  expect(completed.status).toBe("completed");
  expect(completed.result).toEqual(result);
  const later = store.projectRuntimeEvent({ ...event(task.taskId, "late-fail", 60), kind: "terminal", status: "failed", evidence: [reference], error: { code: "late", message: "late failure" } }).task;
  expect(later).toMatchObject({ status: "completed", result, error: null, terminalAt: completed.terminalAt, revision: completed.revision });
  const republished = store.publishResult({ ...event(task.taskId, "new-result", 90), result: { ...result, summary: "Overwrite" } }).task;
  expect(republished.result).toEqual(result);
  expect(republished.revision).toBe(completed.revision);
});

test.each(["queued", "running", "waiting"] as const)("%s accepts terminal evidence without ordered intermediate delivery", (state) => {
  const { store, task } = bound();
  if (state !== "queued") store.projectRuntimeEvent({ ...event(task.taskId, "state", 100), kind: state });
  store.publishResult({ ...event(task.taskId, "result", 110), result });
  expect(store.projectRuntimeEvent({ ...event(task.taskId, "complete", 90), kind: "terminal", status: "completed", evidence: [reference] }).task.status).toBe("completed");
});

test("a failed tool is evidence, not a failed task", () => {
  const { store, task } = bound();
  const projected = store.projectRuntimeEvent({ ...event(task.taskId, "tool"), kind: "tool_failed", error: { code: "tool_exit", message: "Tool exited with 1" } }).task;
  expect(projected.status).toBe("queued");
  expect(projected.error).toBeNull();
  expect(projected.revision).toBe(task.revision);
});

test("cancel acknowledgement and late progress preserve intent while completion can win", () => {
  const { store, task, setNow } = bound();
  const cancelling = store.requestCancellation({ taskId: task.taskId, scope, expectedRevision: task.revision });
  for (const kind of ["cancellation_acknowledged", "running", "waiting"] as const) {
    expect(store.projectRuntimeEvent({ ...event(task.taskId, kind), kind }).task.status).toBe("cancelling");
  }
  expect(store.projectRuntimeEvent({ ...event(task.taskId, "chunk"), kind: "progress", text: "Finishing" }).task.status).toBe("cancelling");
  setNow(9_000_000);
  expect(store.get(task.taskId)?.status).toBe("cancelling");
  store.publishResult({ ...event(task.taskId, "result"), result });
  const completed = store.projectRuntimeEvent({ ...event(task.taskId, "complete"), kind: "terminal", status: "completed", evidence: [reference] }).task;
  expect(completed.status).toBe("completed");
  expect(completed.cancellationRequestedAt).toBe(cancelling.cancellationRequestedAt);
});

test.each(["cancelled", "unknown_outcome"] as const)("%s requires actual bound terminal evidence, never wall time", (status) => {
  const { store, task, setNow } = bound();
  setNow(9_000_000);
  expect(store.get(task.taskId)?.status).toBe("queued");
  const input = { ...event(task.taskId, "terminal"), kind: "terminal" as const, status, evidence: [reference] };
  expect(() => store.projectRuntimeEvent({ ...input, evidence: [] })).toThrow();
  expect(store.projectRuntimeEvent(input).task.status).toBe(status);
});

test("results and logs accept scoped references, not path authority; delivery is independent", () => {
  const { store, task } = bound();
  expect(() => store.publishResult({ ...event(task.taskId, "result"), result: { ...result, references: [{ ...reference, scope: { ...scope, bindingEpoch: 2 } }] } })).toThrow(/scope/i);
  expect(() => store.projectRuntimeEvent({ ...event(task.taskId, "log"), kind: "logs", capture: { state: "complete", references: [], path: "/tmp/raw.log" } } as never)).toThrow();
  const captured = store.projectRuntimeEvent({ ...event(task.taskId, "log"), kind: "logs", capture: { state: "partial", references: [{ ...reference, kind: "log" }] } }).task;
  const delivered = store.projectRuntimeEvent({ ...event(task.taskId, "delivery"), kind: "delivery", delivery: { state: "failed" } }).task;
  expect(delivered.logCapture).toEqual(captured.logCapture);
  expect(delivered.delivery.state).toBe("failed");
  expect(delivered.status).toBe("queued");
  expect(delivered.revision).toBe(task.revision);
  expect(() => store.projectRuntimeEvent({ ...event(task.taskId, "unsafe"), kind: "progress", text: "x".repeat(32_769) })).toThrow();
  expect(() => store.projectRuntimeEvent({ ...event(task.taskId, "unsafe", NaN), kind: "progress", text: "x" })).toThrow();
  expect(() => store.projectRuntimeEvent({ ...event(task.taskId, "unsafe"), kind: "progress", text: "ok", payload: { anything: true } } as never)).toThrow();
});

test("events/history are scoped, cursor-paginated, bounded, durable and append-only", () => {
  const { store, task, db } = bound();
  for (let i = 0; i < 4; i++) store.projectRuntimeEvent({ ...event(task.taskId, `chunk-${i}`, i), kind: "progress", text: `part ${i}` });
  const one = store.events(task.taskId, scope, { limit: 3 });
  const two = store.history(task.taskId, scope, { limit: 4, after: one.nextCursor! });
  expect([...one.items, ...two.items].map((e) => e.cursor)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  expect(two.nextCursor).toBeNull();
  expect(two.items[0]).toMatchObject({ eventAt: 0, observedAt: 100 });
  expect(() => store.events(task.taskId, { ...scope, boardId: "other" })).toThrow(/scope/i);
  expect(() => store.events(task.taskId, scope, { limit: 101 })).toThrow();
  expect(() => store.events(task.taskId, scope, { after: -1 })).toThrow();
  expect(() => db.run("DELETE FROM ops_task_events WHERE task_id=?", [task.taskId])).toThrow(/immutable/i);
});

function question(taskId: string, expectedRevision: number) {
  return { taskId, scope, expectedRevision, actionId: "question-1", kind: "question" as const,
    ownerOperatorId: scope.operatorId, prompt: "Which service?", expiresAt: 500, sourceEventId: "checkpoint-1" };
}

test("only the active question owner with current task/action revisions may answer once", () => {
  const { store, task } = bound();
  const pending = store.createPendingAction(question(task.taskId, task.revision));
  expect(pending.task).toMatchObject({ status: "waiting", pendingActionId: "question-1", revision: task.revision + 1 });
  expect(pending.action).toMatchObject({ actionId: "question-1", revision: 1, status: "pending" });
  const answer = { taskId: task.taskId, scope, expectedRevision: pending.task.revision, actionId: "question-1", expectedActionRevision: 1,
    operatorId: scope.operatorId, sourceEventId: "reply-1", response: { kind: "question" as const, text: "Service A" } };
  expect(() => store.answerPendingAction({ ...answer, operatorId: "other" })).toThrow(/owner/i);
  expect(() => store.answerPendingAction({ ...answer, expectedRevision: 1 })).toThrow(/revision/i);
  expect(() => store.answerPendingAction({ ...answer, expectedActionRevision: 2 })).toThrow(/revision/i);
  expect(() => store.answerPendingAction({ ...answer, actionId: "other" })).toThrow(/active/i);
  expect(() => store.createPendingAction({ ...question(task.taskId, pending.task.revision), actionId: "question-2" })).toThrow(/active/i);
  const progressed = store.projectRuntimeEvent({ ...event(task.taskId, "chunk"), kind: "progress", text: "Still checking" }).task;
  expect(progressed.revision).toBe(pending.task.revision);
  const replied = store.answerPendingAction(answer);
  expect(replied.task).toMatchObject({ status: "queued", pendingActionId: null, revision: pending.task.revision + 1, grantId: null });
  expect(replied.action).toMatchObject({ revision: 2, status: "answered", response: answer.response, answeredAt: 100, answerSourceEventId: "reply-1" });
  expect(() => store.answerPendingAction({ ...answer, expectedRevision: replied.task.revision, expectedActionRevision: 2 })).toThrow(/active/i);
  expect(store.getAction(task.taskId, scope, "question-1")).toEqual(replied.action);
  expect(() => store.getAction(task.taskId, { ...scope, bindingEpoch: 2 }, "question-1")).toThrow(/scope/i);
});

test("expired questions cannot accept replies or be silently replaced", () => {
  const { store, task, setNow } = bound();
  expect(() => store.createPendingAction({ ...question(task.taskId, task.revision), ownerOperatorId: "other" })).toThrow(/owner/i);
  expect(() => store.createPendingAction({ ...question(task.taskId, task.revision), expiresAt: 100 })).toThrow(/expir/i);
  const pending = store.createPendingAction(question(task.taskId, task.revision));
  setNow(500);
  expect(() => store.answerPendingAction({ taskId: task.taskId, scope, expectedRevision: pending.task.revision, actionId: "question-1", expectedActionRevision: 1,
    operatorId: scope.operatorId, sourceEventId: "reply", response: { kind: "question", text: "Service A" } })).toThrow(/expir/i);
  expect(() => store.createPendingAction({ ...question(task.taskId, pending.task.revision), actionId: "question-2", expiresAt: 600 })).toThrow(/active/i);
  expect(store.get(task.taskId)?.status).toBe("waiting");
});

test.each(["grant", "approval"] as const)("%s answers persist facts without issuing permissions or resuming execution", (kind) => {
  const { store, task } = bound();
  const pending = store.createPendingAction({ ...question(task.taskId, task.revision), kind });
  const answer = { taskId: task.taskId, scope, expectedRevision: pending.task.revision, actionId: "question-1", expectedActionRevision: 1,
    operatorId: scope.operatorId, sourceEventId: "reply", response: { kind, decision: "approve" as const } };
  expect(() => store.answerPendingAction({ ...answer, response: { kind: "question", text: "yes" } })).toThrow(/kind/i);
  const replied = store.answerPendingAction(answer);
  expect(replied.task.grantId).toBeNull();
  expect(replied.task.status).toBe("queued");
});

test("initial grant answer queues the task for separate grant attachment and dispatch", () => {
  const { store } = fixture();
  const accepted = store.admit(admission()).task;
  const pending = store.createPendingAction({ ...question(accepted.taskId, accepted.revision), kind: "grant" });
  const answered = store.answerPendingAction({ taskId: accepted.taskId, scope, expectedRevision: pending.task.revision,
    actionId: pending.action.actionId, expectedActionRevision: pending.action.revision, operatorId: scope.operatorId,
    sourceEventId: "grant-reply", response: { kind: "grant", decision: "approve" } });
  expect(answered.task).toMatchObject({ status: "queued", pendingActionId: null, revision: pending.task.revision + 1,
    grantId: null, dispatch: null, runId: null, executionAt: null });
  expect(store.get(accepted.taskId)).toEqual(answered.task);
  // The host issues the grant separately; accepting the response did not issue it.
  const granted = store.attachGrant({ taskId: accepted.taskId, scope, expectedRevision: answered.task.revision, grantId: "host-issued-grant" });
  const reserved = store.reserveDispatch(reservation(accepted.taskId, granted.revision));
  const attached = store.attachRun({ ...reservation(accepted.taskId, reserved.revision), runId: "run-1", sessionId: "session-1" });
  expect(attached.status).toBe("queued");
  expect(store.projectRuntimeEvent({ ...event(accepted.taskId, "started"), kind: "running" }).task.status).toBe("running");
});

test("question answer queues an existing run until actual Runtime continuation is observed", () => {
  const { store, task } = bound();
  const running = store.projectRuntimeEvent({ ...event(task.taskId, "started", 50), kind: "running" }).task;
  const pending = store.createPendingAction(question(task.taskId, running.revision));
  const answered = store.answerPendingAction({ taskId: task.taskId, scope, expectedRevision: pending.task.revision,
    actionId: pending.action.actionId, expectedActionRevision: pending.action.revision, operatorId: scope.operatorId,
    sourceEventId: "question-reply", response: { kind: "question", text: "Service A" } });
  expect(answered.task).toMatchObject({ status: "queued", pendingActionId: null, runId: "run-1", revision: pending.task.revision + 1, executionAt: 50 });
  const progress = store.projectRuntimeEvent({ ...event(task.taskId, "output", 100), kind: "progress", text: "Buffered output" }).task;
  expect(progress.status).toBe("queued");
  expect(progress.revision).toBe(answered.task.revision);
  expect(() => store.reserveDispatch(reservation(task.taskId, progress.revision, "another-submission"))).toThrow(/reserved/i);
  const resumed = store.projectRuntimeEvent({ ...event(task.taskId, "resumed", 110), kind: "running" }).task;
  expect(resumed.status).toBe("running");
  expect(resumed.revision).toBe(answered.task.revision + 1);
});

test.each(["grant", "approval"] as const)("%s denial queues executor input rather than granting permission or inventing a terminal outcome", (kind) => {
  const { store, task } = bound();
  const pending = store.createPendingAction({ ...question(task.taskId, task.revision), kind });
  const answered = store.answerPendingAction({ taskId: task.taskId, scope, expectedRevision: pending.task.revision,
    actionId: pending.action.actionId, expectedActionRevision: pending.action.revision, operatorId: scope.operatorId,
    sourceEventId: "denied", response: { kind, decision: "deny" } });
  expect(answered.task).toMatchObject({ status: "queued", pendingActionId: null, grantId: null, error: null, terminalAt: null });
  expect(answered.action.response).toEqual({ kind, decision: "deny" });
  expect(store.requestCancellation({ taskId: task.taskId, scope, expectedRevision: answered.task.revision }).status).toBe("cancelling");
});

test.each(["before", "after"] as const)("cancellation %s a question answer remains cancelling and cannot be erased by the reply", (order) => {
  const { store, task } = bound();
  const pending = store.createPendingAction(question(task.taskId, task.revision));
  const reply = { taskId: task.taskId, scope, expectedRevision: pending.task.revision, actionId: pending.action.actionId,
    expectedActionRevision: pending.action.revision, operatorId: scope.operatorId, sourceEventId: "reply", response: { kind: "question" as const, text: "A" } };
  let revision = pending.task.revision;
  if (order === "after") {
    const answered = store.answerPendingAction(reply);
    expect(answered.task.status).toBe("queued");
    revision = answered.task.revision;
  }
  const cancelling = store.requestCancellation({ taskId: task.taskId, scope, expectedRevision: revision });
  expect(() => store.answerPendingAction({ ...reply, expectedRevision: cancelling.revision, expectedActionRevision: 2 })).toThrow(/active/i);
  expect(store.get(task.taskId)).toEqual(cancelling);
  const progress = store.projectRuntimeEvent({ ...event(task.taskId, "late-progress"), kind: "progress", text: "Late output" }).task;
  expect(progress.status).toBe("cancelling");
  expect(progress.cancellationRequestedAt).toBe(cancelling.cancellationRequestedAt);
});

test("terminal evidence closes pending questions; neither new questions nor replies can mutate a terminal task", () => {
  const { store, task } = bound();
  store.createPendingAction(question(task.taskId, task.revision));
  const ended = store.projectRuntimeEvent({ ...event(task.taskId, "end"), kind: "terminal", status: "cancelled", evidence: [reference] }).task;
  expect(ended.pendingActionId).toBeNull();
  expect(store.getAction(task.taskId, scope, "question-1")?.status).toBe("closed");
  expect(() => store.createPendingAction({ ...question(task.taskId, ended.revision), actionId: "question-2" })).toThrow(/terminal/i);
  expect(() => store.answerPendingAction({ taskId: task.taskId, scope, expectedRevision: ended.revision, actionId: "question-1", expectedActionRevision: 1,
    operatorId: scope.operatorId, sourceEventId: "reply", response: { kind: "question", text: "Service A" } })).toThrow(/terminal/i);
  expect(store.history(task.taskId, scope).items.some((entry) => entry.kind === "action_created")).toBe(true);
});

test("retry is a new scoped task linked to a terminal predecessor, with prior history intact", () => {
  const { store, task } = bound();
  expect(() => store.admit({ ...admission("retry"), retryOfTaskId: task.taskId })).toThrow(/terminal/i);
  const prior = store.projectRuntimeEvent({ ...event(task.taskId, "failed"), kind: "terminal", status: "failed", evidence: [reference], error: { code: "failure", message: "Failed" } }).task;
  const history = store.history(task.taskId, scope);
  expect(() => store.admit({ ...admission("retry", { ...scope, bindingEpoch: 2 }), retryOfTaskId: task.taskId })).toThrow(/scope/i);
  const retried = store.admit({ ...admission("retry"), retryOfTaskId: task.taskId }).task;
  expect(retried.taskId).not.toBe(task.taskId);
  expect(retried).toMatchObject({ retryOfTaskId: task.taskId, status: "queued", revision: 1, grantId: null, runId: null, result: null });
  expect(store.get(task.taskId)).toEqual(prior);
  expect(store.history(task.taskId, scope)).toEqual(history);
});

test("two SQLite connections preserve CAS and terminal event dedupe across reopen", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-ops-task-events-"));
  roots.push(root);
  const path = join(root, "tasks.sqlite");
  const first = fixture(path);
  const second = fixture(path);
  const accepted = first.store.admit(admission()).task;
  const stale = second.store.getScoped(accepted.taskId, scope)!;
  const reserved = first.store.reserveDispatch(reservation(accepted.taskId, accepted.revision));
  const task = first.store.attachRun({ ...reservation(accepted.taskId, reserved.revision), runId: "run-1", sessionId: "session-1" });
  expect(() => second.store.requestCancellation({ taskId: task.taskId, scope, expectedRevision: stale.revision })).toThrow(/revision/i);
  first.store.publishResult({ ...event(task.taskId, "result"), result });
  const input = { ...event(task.taskId, "complete"), kind: "terminal" as const, status: "completed" as const, evidence: [reference] };
  const ended = first.store.projectRuntimeEvent(input).task;
  const history = first.store.events(task.taskId, scope);
  for (const f of [first, second]) {
    databases.splice(databases.indexOf(f.db), 1);
    f.db.close();
  }
  const reopened = fixture(path).store;
  expect(reopened.getScoped(task.taskId, scope)).toEqual(ended);
  expect(reopened.events(task.taskId, scope)).toEqual(history);
  expect(reopened.projectRuntimeEvent(input)).toEqual({ task: ended, duplicate: true });
  expect(() => reopened.projectRuntimeEvent({ ...input, eventAt: 51 })).toThrow(/event.*conflict/i);
});

test("oversize UTF-8 feedback rolls back atomically and does not consume its event ID", () => {
  const { store, task } = bound();
  const input = { ...event(task.taskId, "large"), kind: "progress" as const, text: "界".repeat(30_000) };
  expect(() => store.projectRuntimeEvent(input)).toThrow(/65536/i);
  expect(store.get(task.taskId)).toEqual(task);
  expect(store.projectRuntimeEvent({ ...input, text: "small" }).duplicate).toBe(false);
  expect(store.events(task.taskId, scope).items).toHaveLength(4);
});

test("oversize action rejection preserves both response and task", () => {
  const { store, task } = bound();
  const pending = store.createPendingAction({ ...question(task.taskId, task.revision), prompt: "x".repeat(32_000) });
  const reply = { taskId: task.taskId, scope, expectedRevision: pending.task.revision, actionId: pending.action.actionId,
    expectedActionRevision: 1, operatorId: scope.operatorId, sourceEventId: "reply", response: { kind: "question" as const, text: "x".repeat(32_000) } };
  // Each text is within its field limit, but the combined action record is bounded too.
  expect(() => store.answerPendingAction({ ...reply, response: { ...reply.response, text: "界".repeat(20_000) } })).toThrow(/65536/i);
  expect(store.get(task.taskId)).toEqual(pending.task);
  expect(store.getAction(task.taskId, scope, pending.action.actionId)).toEqual(pending.action);
  expect(store.answerPendingAction({ ...reply, response: { ...reply.response, text: "A" } }).action.status).toBe("answered");
});

function reservation(taskId: string, expectedRevision: number, submissionId = "submission-1") {
  return { taskId, scope, expectedRevision, source: "runtime-1", submissionId };
}

test("attachRun cannot retrospectively invent a dispatch reservation", () => {
  const { store } = fixture();
  const task = store.admit(admission()).task;
  expect(() => store.attachRun({ taskId: task.taskId, scope, expectedRevision: 1, source: "runtime-1", runId: "run-1", sessionId: "session-1" } as never))
    .toThrow(/dispatch|submission/i);
  expect(() => store.attachRun({ ...reservation(task.taskId, task.revision), runId: "run-1", sessionId: "session-1" })).toThrow(/reservation/i);
  expect(store.get(task.taskId)).toEqual(task);
});

test.each(["queued", "initial-grant"] as const)("never-dispatched %s cancellation is local terminal evidence, not a fake Runtime run", (phase) => {
  const { store } = fixture();
  let task = store.admit(admission()).task;
  if (phase === "initial-grant") task = store.createPendingAction({ ...question(task.taskId, task.revision), kind: "grant" }).task;
  const control = { taskId: task.taskId, scope, expectedRevision: task.revision, sourceEventId: "human-cancel" };
  expect(() => store.cancelUndispatched({ ...control, expectedRevision: 99 })).toThrow(/revision/i);
  const cancelled = store.cancelUndispatched(control);
  expect(cancelled).toMatchObject({ status: "cancelled", revision: task.revision + 1, pendingActionId: null,
    dispatch: null, runId: null, sessionId: null, runtimeSource: null, executionAt: null,
    terminalOrigin: { kind: "never_dispatched", sourceEventId: "human-cancel" } });
  const last = store.history(task.taskId, scope).items.at(-1)!;
  expect(last).toMatchObject({ kind: "cancelled_undispatched", source: "ops-store", eventAt: null });
  if (phase === "initial-grant") {
    const closed = store.getAction(task.taskId, scope, "question-1")!;
    expect(closed).toMatchObject({ status: "closed", revision: 2, closedByEventId: last.eventId });
    expect(last.data).toMatchObject({ action: closed });
  }
  expect(() => store.reserveDispatch(reservation(task.taskId, cancelled.revision))).toThrow(/terminal/i);
  expect(() => store.cancelUndispatched({ ...control, expectedRevision: cancelled.revision })).toThrow(/terminal/i);
  const history = store.history(task.taskId, scope);
  expect(store.admit({ ...admission("retry-local"), retryOfTaskId: task.taskId }).task.status).toBe("queued");
  expect(store.history(task.taskId, scope)).toEqual(history);
});

test("a durable reservation prevents false local cancellation even before a run ID exists", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-ops-reservation-"));
  roots.push(root);
  const path = join(root, "tasks.sqlite");
  const first = fixture(path);
  const accepted = first.store.admit(admission()).task;
  const reserved = first.store.reserveDispatch(reservation(accepted.taskId, accepted.revision));
  expect(reserved).toMatchObject({ status: "queued", revision: 2, runId: null,
    dispatch: { state: "reserved", submissionId: "submission-1", source: "runtime-1", reservedAt: 100, boundAt: null } });
  const store = fixture(path).store;
  expect(store.get(accepted.taskId)).toEqual(reserved);
  expect(() => store.cancelUndispatched({ taskId: accepted.taskId, scope, expectedRevision: reserved.revision, sourceEventId: "cancel" })).toThrow(/dispatch|reserv/i);
  expect(() => store.reserveDispatch(reservation(accepted.taskId, reserved.revision, "other"))).toThrow(/reserv/i);
  const cancelling = store.requestCancellation({ taskId: reserved.taskId, scope, expectedRevision: reserved.revision });
  expect(cancelling.status).toBe("cancelling");
  const attached = store.attachRun({ ...reservation(accepted.taskId, cancelling.revision), runId: "run-1", sessionId: "session-1" });
  expect(attached.status).toBe("cancelling");
  expect(attached.dispatch?.state).toBe("bound");
  expect(() => store.cancelUndispatched({ taskId: attached.taskId, scope, expectedRevision: attached.revision, sourceEventId: "cancel" })).toThrow(/dispatch|reserv/i);
  const ended = store.projectRuntimeEvent({ ...event(attached.taskId, "real-cancel"), kind: "terminal", status: "cancelled", evidence: [reference] }).task;
  expect(ended).toMatchObject({ status: "cancelled", terminalOrigin: { kind: "runtime", source: "runtime-1", eventId: "real-cancel" } });
});

test("attachRun matches the exact reserved submission and source with current CAS", () => {
  const { store } = fixture();
  const task = store.admit(admission()).task;
  const reserved = store.reserveDispatch(reservation(task.taskId, task.revision));
  const input = { ...reservation(task.taskId, reserved.revision), runId: "run-1", sessionId: "session-1" };
  expect(() => store.attachRun({ ...input, submissionId: "other" })).toThrow(/reservation/i);
  expect(() => store.attachRun({ ...input, source: "other" })).toThrow(/reservation/i);
  expect(() => store.attachRun({ ...input, expectedRevision: task.revision })).toThrow(/revision/i);
  expect(store.get(task.taskId)).toEqual(reserved);
  const bound = store.attachRun(input);
  expect(bound.revision).toBe(reserved.revision + 1);
  const other = store.admit(admission("other")).task;
  expect(() => store.reserveDispatch(reservation(other.taskId, other.revision))).toThrow();
  expect(store.get(other.taskId)).toEqual(other);
});

test("cancellation intent closes the active anchor and blocks later dispatch or human replies", () => {
  const { store } = fixture();
  const accepted = store.admit(admission()).task;
  const pending = store.createPendingAction(question(accepted.taskId, accepted.revision));
  const task = store.requestCancellation({ taskId: accepted.taskId, scope, expectedRevision: pending.task.revision });
  expect(task).toMatchObject({ status: "cancelling", pendingActionId: null, revision: pending.task.revision + 1 });
  const closure = store.history(task.taskId, scope).items.at(-1)!;
  expect(store.getAction(task.taskId, scope, "question-1")).toMatchObject({ status: "closed", closedByEventId: closure.eventId });
  expect(() => store.reserveDispatch(reservation(task.taskId, task.revision))).toThrow(/cancel/i);
  expect(() => store.createPendingAction({ ...question(task.taskId, task.revision), actionId: "new" })).toThrow(/cancel/i);
  expect(() => store.answerPendingAction({ taskId: task.taskId, scope, expectedRevision: task.revision, actionId: "question-1",
    expectedActionRevision: 2, operatorId: scope.operatorId, sourceEventId: "reply", response: { kind: "question", text: "A" } })).toThrow(/active/i);
  expect(store.cancelUndispatched({ taskId: task.taskId, scope, expectedRevision: task.revision, sourceEventId: "cancel-confirm" }).status).toBe("cancelled");
});

test("original request lookup needs no snapshot and cannot accept or dispatch work", () => {
  const { store } = fixture();
  const input = admission();
  const { snapshot, ...request } = input;
  expect(store.lookupRequest(request)).toBeNull();
  expect(store.listBoard(scope).items).toEqual([]);
  const accepted = store.admit(input).task;
  const history = store.history(accepted.taskId, scope);
  expect(store.lookupRequest(request)).toEqual(accepted);
  expect(() => store.lookupRequest({ ...request, prompt: "Different" })).toThrow(/request.*conflict/i);
  expect(() => store.lookupRequest({ ...request, explicitTargetIds: ["other"] })).toThrow(/request.*conflict/i);
  expect(() => store.lookupRequest({ ...request, retryOfTaskId: accepted.taskId })).toThrow(/request.*conflict/i);
  for (const changed of [{ boardId: "other" }, { installationId: "other" }, { bindingEpoch: 2 }]) {
    expect(store.lookupRequest({ ...request, scope: { ...scope, ...changed } })).toBeNull();
  }
  expect(() => store.lookupRequest({ ...request, scope: { ...scope, operatorId: "other" } })).toThrow(/scope/i);
  expect(() => store.lookupRequest({ ...request, snapshot } as never)).toThrow();
  expect(store.get(accepted.taskId)).toEqual(accepted);
  expect(store.history(accepted.taskId, scope)).toEqual(history);
});

function replacement(taskId: string, expectedRevision: number, kind: "question" | "grant" | "approval" = "question") {
  return { taskId, scope, expectedRevision, actionId: "question-1", expectedActionRevision: 1, operatorId: scope.operatorId,
    replacement: { actionId: "renewed-1", kind, ownerOperatorId: scope.operatorId, prompt: "Verified new checkpoint", expiresAt: 700, sourceEventId: "checkpoint-2" } };
}

test.each(["grant", "question", "approval"] as const)("expired %s is explicitly replaced by a new anchor; only the new anchor can be answered", (kind) => {
  const { store, setNow } = fixture();
  const accepted = store.admit(admission()).task;
  const pending = store.createPendingAction({ ...question(accepted.taskId, accepted.revision), kind });
  setNow(500);
  const input = replacement(accepted.taskId, pending.task.revision, kind);
  const replaced = store.replacePendingAction(input);
  expect(replaced.task).toMatchObject({ status: "waiting", revision: pending.task.revision + 1, pendingActionId: "renewed-1", grantId: null, runId: null });
  expect(replaced.action).toMatchObject({ actionId: "renewed-1", revision: 1, status: "pending", expiresAt: 700, createdAt: 500 });
  expect(replaced.previousAction).toMatchObject({ actionId: "question-1", revision: 2, status: "closed", closedAt: 500 });
  const last = store.history(accepted.taskId, scope).items.at(-1)!;
  expect(last).toMatchObject({ kind: "action_replaced", data: { action: replaced.action, previousAction: replaced.previousAction } });
  expect(replaced.previousAction.closedByEventId).toBe(last.eventId);
  const response = kind === "question" ? { kind, text: "A" } : { kind, decision: "approve" as const };
  const answer = { taskId: accepted.taskId, scope, expectedRevision: replaced.task.revision, actionId: "question-1", expectedActionRevision: 2,
    operatorId: scope.operatorId, sourceEventId: "reply-2", response };
  expect(() => store.answerPendingAction(answer)).toThrow(/active/i);
  expect(() => store.replacePendingAction({ ...input, expectedRevision: replaced.task.revision, expectedActionRevision: 2 })).toThrow(/active/i);
  const answered = store.answerPendingAction({ ...answer, actionId: "renewed-1", expectedActionRevision: 1 });
  expect(answered.action.status).toBe("answered");
  expect(answered.task).toMatchObject({ status: "queued", pendingActionId: null, grantId: null, runId: null });
  expect(() => store.answerPendingAction({ ...answer, actionId: "renewed-1", expectedActionRevision: 2, expectedRevision: answered.task.revision })).toThrow(/active/i);
});

test("replacement checks owner, scope, both revisions, new identity, kind and future expiry before changing the old anchor", () => {
  const { store, task } = bound();
  const pending = store.createPendingAction(question(task.taskId, task.revision));
  const input = replacement(task.taskId, pending.task.revision);
  for (const patch of [
    { operatorId: "other" }, { scope: { ...scope, bindingEpoch: 2 } }, { expectedRevision: 1 },
    { expectedActionRevision: 2 }, { actionId: "missing" },
    { replacement: { ...input.replacement, actionId: input.actionId } },
    { replacement: { ...input.replacement, ownerOperatorId: "other" } },
    { replacement: { ...input.replacement, sourceEventId: "checkpoint-1" } },
    { replacement: { ...input.replacement, kind: "grant" as const } },
    { replacement: { ...input.replacement, expiresAt: 100 } },
  ]) {
    expect(() => store.replacePendingAction({ ...input, ...patch })).toThrow();
    expect(store.get(task.taskId)).toEqual(pending.task);
    expect(store.getAction(task.taskId, scope, "question-1")).toEqual(pending.action);
  }
  const replaced = store.replacePendingAction(input);
  const history = store.history(task.taskId, scope);
  expect(() => store.replacePendingAction(input)).toThrow(/revision/i);
  expect(store.history(task.taskId, scope)).toEqual(history);
  store.projectRuntimeEvent({ ...event(task.taskId, "end"), kind: "terminal", status: "failed", evidence: [reference] });
  expect(() => store.replacePendingAction({ ...input, expectedRevision: replaced.task.revision + 1 })).toThrow(/terminal/i);
});

/** RAISE(ABORT) aborts this INSERT only, not preceding writes. The transaction must
 * roll those back. The trigger first proves it sees the new task/action projection. */
function failHistoryAfterWrites(db: Database, actionPredicate = "1") {
  db.exec(`CREATE TEMP TRIGGER fail_ops_history BEFORE INSERT ON ops_task_events BEGIN
    SELECT CASE WHEN EXISTS(SELECT 1 FROM ops_tasks WHERE task_id=NEW.task_id
      AND json_extract(document_json,'$.revision')=json_extract(NEW.document_json,'$.revision')
      AND json_extract(document_json,'$.eventCursor')=NEW.cursor) AND (${actionPredicate})
      THEN RAISE(ABORT,'injected history INSERT failure after writes')
      ELSE RAISE(ABORT,'history attempted before expected writes') END;
  END;`);
}
function actionStatusSql(actionId: string, status: string) {
  return `EXISTS(SELECT 1 FROM ops_task_actions WHERE task_id=NEW.task_id AND action_id='${actionId}' AND json_extract(document_json,'$.status')='${status}')`;
}

test("actual history INSERT failure rolls back new admission", () => {
  const { db, store } = fixture();
  failHistoryAfterWrites(db);
  expect(() => store.admit(admission())).toThrow("injected history INSERT failure after writes");
  expect(store.listBoard(scope).items).toEqual([]);
  expect(db.query("SELECT COUNT(*) AS n FROM ops_task_events").get()).toEqual({ n: 0 });
  db.exec("DROP TRIGGER fail_ops_history");
  expect(store.admit(admission()).duplicate).toBe(false);
});

test("actual history INSERT failure rolls back dispatch reservation", () => {
  const { db, store } = fixture();
  const task = store.admit(admission()).task;
  const history = store.history(task.taskId, scope);
  failHistoryAfterWrites(db);
  expect(() => store.reserveDispatch(reservation(task.taskId, task.revision))).toThrow("injected history INSERT failure after writes");
  expect(store.get(task.taskId)).toEqual(task);
  expect(store.history(task.taskId, scope)).toEqual(history);
  db.exec("DROP TRIGGER fail_ops_history");
  expect(store.reserveDispatch(reservation(task.taskId, task.revision)).dispatch?.state).toBe("reserved");
});

test("actual history INSERT failure rolls back new action and task reference", () => {
  const { db, store } = fixture();
  const task = store.admit(admission()).task;
  failHistoryAfterWrites(db, actionStatusSql("question-1", "pending"));
  expect(() => store.createPendingAction(question(task.taskId, task.revision))).toThrow("injected history INSERT failure after writes");
  expect(store.get(task.taskId)).toEqual(task);
  expect(store.getAction(task.taskId, scope, "question-1")).toBeNull();
  expect(store.history(task.taskId, scope).items).toHaveLength(1);
  db.exec("DROP TRIGGER fail_ops_history");
  expect(store.createPendingAction(question(task.taskId, task.revision)).action.status).toBe("pending");
});

test.each(["answer", "cancel-intent", "cancel-local", "replace", "runtime-terminal"] as const)("actual history INSERT failure rolls back %s task and all action writes", (operation) => {
  const { db, store } = fixture();
  let task = store.admit(admission()).task;
  if (operation === "runtime-terminal") {
    const reserved = store.reserveDispatch(reservation(task.taskId, task.revision));
    task = store.attachRun({ ...reservation(task.taskId, reserved.revision), runId: "run-1", sessionId: "session-1" });
  }
  const pending = store.createPendingAction(question(task.taskId, task.revision));
  const history = store.history(task.taskId, scope);
  const control = { taskId: task.taskId, scope, expectedRevision: pending.task.revision };
  const perform = () => {
    switch (operation) {
      case "answer": return store.answerPendingAction({ ...control, actionId: "question-1", expectedActionRevision: 1,
        operatorId: scope.operatorId, sourceEventId: "reply", response: { kind: "question", text: "A" } });
      case "cancel-intent": return store.requestCancellation(control);
      case "cancel-local": return store.cancelUndispatched({ ...control, sourceEventId: "cancel" });
      case "replace": return store.replacePendingAction(replacement(task.taskId, pending.task.revision));
      case "runtime-terminal": return store.projectRuntimeEvent({ ...event(task.taskId, "terminal"), kind: "terminal", status: "cancelled", evidence: [reference] });
    }
  };
  failHistoryAfterWrites(db, actionStatusSql("question-1", operation === "answer" ? "answered" : "closed") +
    (operation === "replace" ? ` AND ${actionStatusSql("renewed-1", "pending")}` : ""));
  expect(perform).toThrow("injected history INSERT failure after writes");
  expect(store.get(task.taskId)).toEqual(pending.task);
  expect(store.getAction(task.taskId, scope, "question-1")).toEqual(pending.action);
  expect(store.getAction(task.taskId, scope, "renewed-1")).toBeNull();
  expect(store.history(task.taskId, scope)).toEqual(history);
  db.exec("DROP TRIGGER fail_ops_history");
  expect(perform).not.toThrow();
});

// Negative control on ONE fixture instance, never shared source: without BEGIN/
// ROLLBACK this exact injected INSERT failure leaves both preceding writes visible.
test("history failure injection detects absent transaction protection", () => {
  const { db, store } = fixture();
  const task = store.admit(admission()).task;
  const pending = store.createPendingAction(question(task.taskId, task.revision));
  Object.defineProperty(db, "transaction", { value: (fn: () => unknown) => ({ immediate: fn }) });
  failHistoryAfterWrites(db, actionStatusSql("question-1", "answered"));
  expect(() => store.answerPendingAction({ taskId: task.taskId, scope, expectedRevision: pending.task.revision, actionId: "question-1", expectedActionRevision: 1,
    operatorId: scope.operatorId, sourceEventId: "reply", response: { kind: "question", text: "A" } })).toThrow("injected history INSERT failure after writes");
  expect(store.get(task.taskId)?.pendingActionId).toBeNull();
  expect(store.getAction(task.taskId, scope, "question-1")?.status).toBe("answered");
  expect(store.history(task.taskId, scope).items).toHaveLength(2);
});

test("Runtime cancellation acknowledgement closes an active question without claiming cancellation completed", () => {
  const { store, task } = bound();
  const pending = store.createPendingAction(question(task.taskId, task.revision));
  const ack = store.projectRuntimeEvent({ ...event(task.taskId, "cancel-ack"), kind: "cancellation_acknowledged" }).task;
  expect(ack).toMatchObject({ status: "cancelling", pendingActionId: null, revision: pending.task.revision + 1, terminalOrigin: null });
  expect(store.getAction(task.taskId, scope, "question-1")).toMatchObject({ status: "closed", closedByEventId: "cancel-ack" });
});

test("replacement cannot reuse any retired action or checkpoint identity", () => {
  const { store } = fixture();
  const task = store.admit(admission()).task;
  const pending = store.createPendingAction(question(task.taskId, task.revision));
  const replaced = store.replacePendingAction(replacement(task.taskId, pending.task.revision));
  const input = { ...replacement(task.taskId, replaced.task.revision), actionId: "renewed-1" };
  expect(() => store.replacePendingAction({ ...input, replacement: { ...input.replacement, actionId: "question-1", sourceEventId: "checkpoint-3" } })).toThrow();
  expect(() => store.replacePendingAction({ ...input, replacement: { ...input.replacement, actionId: "renewed-2", sourceEventId: "checkpoint-1" } })).toThrow();
  expect(store.get(task.taskId)).toEqual(replaced.task);
  expect(store.getAction(task.taskId, scope, "renewed-1")).toEqual(replaced.action);
  expect(store.getAction(task.taskId, scope, "renewed-2")).toBeNull();
});

function rejectionEvidence() {
  return { kind: "rejected_before_acceptance" as const, sourceEventId: "admission-rejected", fenceId: "admission-fence-1", eventAt: 120,
    references: [reference], error: { code: "admission_denied", message: "Runtime definitively rejected this submission" } };
}

test("an owner-elected unknown outcome requires a durable cancellation request", () => {
  const { store, setNow } = fixture();
  const accepted = store.admit(admission()).task;
  const reserved = store.reserveDispatch(reservation(accepted.taskId, accepted.revision));
  const unconfirmed = { kind: "unconfirmed_execution" as const, sourceEventId: "owner-unconfirmed",
    fenceId: "submission-1", eventAt: 120, references: [reference] };

  // Without an owner decision the host may not end a submission it never saw
  // rejected: a timeout is not evidence, and this store refuses to invent any.
  expect(() => store.settleUnacceptedDispatch({ ...reservation(accepted.taskId, reserved.revision), evidence: unconfirmed }))
    .toThrow(/cancellation/i);
  expect(store.get(accepted.taskId)).toMatchObject({ status: "queued", dispatch: { state: "reserved" } });

  const cancelling = store.requestCancellation({ taskId: accepted.taskId, scope, expectedRevision: reserved.revision });
  setNow(200);
  const settled = store.settleUnacceptedDispatch({ ...reservation(accepted.taskId, cancelling.revision), evidence: unconfirmed });
  expect(settled).toMatchObject({ status: "unknown_outcome", runId: null, sessionId: null, runtimeSource: null,
    error: null, terminalAt: 120, observedAt: 200, terminalEvidence: [reference],
    terminalOrigin: { kind: "unaccepted_dispatch", source: "runtime-1", eventId: "owner-unconfirmed",
      submissionId: "submission-1", fenceId: "submission-1" },
    dispatch: { state: "closed", submissionId: "submission-1", closedAt: 200, settlement: unconfirmed } });
  expect(settled.cancellationRequestedAt).not.toBeNull();
  expect(store.history(accepted.taskId, scope).items.at(-1)).toMatchObject({ kind: "dispatch_unaccepted", eventId: "owner-unconfirmed" });
  // The fence is closed and single-use: a late acceptance can no longer bind.
  expect(() => store.attachRun({ ...reservation(settled.taskId, settled.revision), runId: "late-run", sessionId: "late-session" }))
    .toThrow(/terminal|closed/i);
});

test("host-local proof that no execution was offered settles as a failure carrying the real reason", () => {
  const { store } = fixture();
  const accepted = store.admit(admission()).task;
  const reserved = store.reserveDispatch(reservation(accepted.taskId, accepted.revision));
  const evidence = { kind: "execution_never_offered" as const, sourceEventId: "host-unoffered", fenceId: "submission-1",
    eventAt: 130, references: [reference], error: { code: "binding_unavailable", message: "no task context could be bound" } };
  const settled = store.settleUnacceptedDispatch({ ...reservation(accepted.taskId, reserved.revision), evidence });
  expect(settled).toMatchObject({ status: "failed", runId: null, error: evidence.error, terminalAt: 130,
    terminalOrigin: { kind: "unaccepted_dispatch", eventId: "host-unoffered", fenceId: "submission-1" },
    dispatch: { state: "closed", settlement: evidence } });
});

test("definitive Runtime rejection settles a cancelling unaccepted reservation and permits only an explicit linked retry", () => {
  const { store, setNow } = fixture();
  const accepted = store.admit(admission()).task;
  const reserved = store.reserveDispatch(reservation(accepted.taskId, accepted.revision));
  const cancelling = store.requestCancellation({ taskId: accepted.taskId, scope, expectedRevision: reserved.revision });
  expect(() => store.cancelUndispatched({ taskId: accepted.taskId, scope, expectedRevision: cancelling.revision, sourceEventId: "cancel" })).toThrow(/dispatch/i);
  setNow(200);
  const input = { ...reservation(accepted.taskId, cancelling.revision), evidence: rejectionEvidence() };
  const settled = store.settleUnacceptedDispatch(input);
  expect(settled).toMatchObject({ status: "failed", revision: cancelling.revision + 1, eventCursor: cancelling.eventCursor + 1,
    runId: null, sessionId: null, runtimeSource: null, executionAt: null, observedAt: 200, terminalAt: 120,
    error: input.evidence.error, terminalEvidence: [reference],
    terminalOrigin: { kind: "unaccepted_dispatch", source: "runtime-1", eventId: "admission-rejected", submissionId: "submission-1", fenceId: "admission-fence-1" },
    dispatch: { state: "closed", submissionId: "submission-1", closedAt: 200, settlement: input.evidence } });
  const history = store.history(accepted.taskId, scope);
  expect(history.items.at(-1)).toMatchObject({ kind: "dispatch_unaccepted", source: "runtime-1", eventId: "admission-rejected", eventAt: 120, observedAt: 200 });
  expect(() => store.settleUnacceptedDispatch({ ...input, expectedRevision: settled.revision,
    evidence: { kind: "cancelled_before_acceptance", sourceEventId: "late-cancel", fenceId: "another-fence", eventAt: 130, references: [reference] } })).toThrow(/terminal/i);
  expect(() => store.attachRun({ ...reservation(settled.taskId, settled.revision), runId: "late-run", sessionId: "late-session" })).toThrow(/terminal|closed/i);
  const retry = store.admit({ ...admission("explicit-retry"), retryOfTaskId: settled.taskId }).task;
  expect(retry).toMatchObject({ status: "queued", retryOfTaskId: settled.taskId, dispatch: null });
  expect(() => store.reserveDispatch(reservation(retry.taskId, retry.revision))).toThrow();
  expect(store.reserveDispatch(reservation(retry.taskId, retry.revision, "submission-2")).dispatch?.state).toBe("reserved");
  expect(store.get(settled.taskId)).toEqual(settled);
  expect(store.history(settled.taskId, scope)).toEqual(history);
});

test("definitive cancel-before-acceptance durably closes the exact reservation and active action without a Runtime run", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-ops-unaccepted-"));
  roots.push(root);
  const path = join(root, "tasks.sqlite");
  const { store, db, setNow } = fixture(path);
  const accepted = store.admit(admission()).task;
  const reserved = store.reserveDispatch(reservation(accepted.taskId, accepted.revision));
  const pending = store.createPendingAction(question(accepted.taskId, reserved.revision));
  setNow(200);
  const evidence = { kind: "cancelled_before_acceptance" as const, sourceEventId: "admission-cancelled", fenceId: "cancel-fence", eventAt: 150, references: [reference] };
  const settled = store.settleUnacceptedDispatch({ ...reservation(accepted.taskId, pending.task.revision), evidence });
  expect(settled).toMatchObject({ status: "cancelled", pendingActionId: null, runId: null, sessionId: null, executionAt: null,
    revision: pending.task.revision + 1, terminalAt: 150, dispatch: { state: "closed", closedAt: 200, settlement: evidence } });
  const closed = store.getAction(accepted.taskId, scope, "question-1");
  expect(closed).toMatchObject({ status: "closed", revision: 2, closedByEventId: evidence.sourceEventId });
  const history = store.history(accepted.taskId, scope);
  expect(history.items.at(-1)?.data).toMatchObject({ action: closed, evidence });
  databases.splice(databases.indexOf(db), 1);
  db.close();
  const reopened = fixture(path).store;
  expect(reopened.get(accepted.taskId)).toEqual(settled);
  expect(reopened.getAction(accepted.taskId, scope, "question-1")).toEqual(closed);
  expect(reopened.history(accepted.taskId, scope)).toEqual(history);
  expect(() => reopened.attachRun({ ...reservation(settled.taskId, settled.revision), runId: "late-run", sessionId: "late-session" })).toThrow(/terminal|closed/i);
});

test("unaccepted settlement requires the exact scope, reservation, control revision and scoped fenced evidence", () => {
  const { store } = fixture();
  const accepted = store.admit(admission()).task;
  const initial = { ...reservation(accepted.taskId, accepted.revision), evidence: rejectionEvidence() };
  expect(() => store.settleUnacceptedDispatch(initial)).toThrow(/reservation/i);
  const reserved = store.reserveDispatch(reservation(accepted.taskId, accepted.revision));
  const input = { ...initial, expectedRevision: reserved.revision };
  for (const patch of [
    { expectedRevision: accepted.revision }, { source: "other" }, { submissionId: "other" },
    { scope: { ...scope, operatorId: "other" } },
    { evidence: { ...input.evidence, references: [{ ...reference, scope: { ...scope, bindingEpoch: 2 } }] } },
    { evidence: { ...input.evidence, references: [] } },
    { evidence: { ...input.evidence, fenceId: "" } },
  ]) {
    expect(() => store.settleUnacceptedDispatch({ ...input, ...patch })).toThrow();
    expect(store.get(accepted.taskId)).toEqual(reserved);
  }
  const { fenceId, ...withoutFence } = input.evidence;
  expect(() => store.settleUnacceptedDispatch({ ...input, evidence: withoutFence } as never)).toThrow();
  const { sourceEventId, ...withoutEvent } = input.evidence;
  expect(() => store.settleUnacceptedDispatch({ ...input, evidence: withoutEvent } as never)).toThrow();
  expect(store.settleUnacceptedDispatch(input).status).toBe("failed");
});

test.each(["timeout", "not_found", "uncertain"] as const)("%s evidence cannot settle or clear a reserved submission", (kind) => {
  const { store, setNow } = fixture();
  const accepted = store.admit(admission()).task;
  const reserved = store.reserveDispatch(reservation(accepted.taskId, accepted.revision));
  const cancelling = store.requestCancellation({ taskId: accepted.taskId, scope, expectedRevision: reserved.revision });
  const history = store.history(accepted.taskId, scope);
  setNow(99_000_000);
  expect(() => store.settleUnacceptedDispatch({ ...reservation(accepted.taskId, cancelling.revision), evidence: { ...rejectionEvidence(), kind } } as never))
    .toThrow(/Invalid discriminator/i);
  expect(store.get(accepted.taskId)).toEqual(cancelling);
  expect(store.history(accepted.taskId, scope)).toEqual(history);
  expect(() => store.cancelUndispatched({ taskId: accepted.taskId, scope, expectedRevision: cancelling.revision, sourceEventId: "cancel" })).toThrow(/dispatch/i);
  expect(() => store.reserveDispatch(reservation(accepted.taskId, cancelling.revision, "new-submission"))).toThrow(/cancel|reserv/i);
  expect(() => store.admit({ ...admission("unsafe-retry"), retryOfTaskId: accepted.taskId })).toThrow(/terminal/i);
});

test("a run attachment winning the race forbids unaccepted settlement even with a fresh revision", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-ops-settlement-race-"));
  roots.push(root);
  const path = join(root, "tasks.sqlite");
  const first = fixture(path).store;
  const second = fixture(path).store;
  const task = first.admit(admission()).task;
  const reserved = first.reserveDispatch(reservation(task.taskId, task.revision));
  const input = { ...reservation(task.taskId, reserved.revision), evidence: rejectionEvidence() };
  const attached = second.attachRun({ ...reservation(task.taskId, reserved.revision), runId: "run-1", sessionId: "session-1" });
  expect(() => first.settleUnacceptedDispatch(input)).toThrow(/revision/i);
  expect(() => first.settleUnacceptedDispatch({ ...input, expectedRevision: attached.revision })).toThrow(/run|bound/i);
  expect(first.get(task.taskId)).toEqual(attached);
});

test("history INSERT failure rolls back admission settlement, reservation closure and action closure together", () => {
  const { db, store } = fixture();
  const task = store.admit(admission()).task;
  const reserved = store.reserveDispatch(reservation(task.taskId, task.revision));
  const pending = store.createPendingAction(question(task.taskId, reserved.revision));
  const history = store.history(task.taskId, scope);
  const input = { ...reservation(task.taskId, pending.task.revision), evidence: rejectionEvidence() };
  failHistoryAfterWrites(db, actionStatusSql("question-1", "closed") +
    " AND EXISTS(SELECT 1 FROM ops_tasks WHERE task_id=NEW.task_id AND json_extract(document_json,'$.dispatch.state')='closed')");
  expect(() => store.settleUnacceptedDispatch(input)).toThrow("injected history INSERT failure after writes");
  expect(store.get(task.taskId)).toEqual(pending.task);
  expect(store.getAction(task.taskId, scope, "question-1")).toEqual(pending.action);
  expect(store.history(task.taskId, scope)).toEqual(history);
  db.exec("DROP TRIGGER fail_ops_history");
  expect(store.settleUnacceptedDispatch(input).status).toBe("failed");
});

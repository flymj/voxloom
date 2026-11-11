import { expect, test } from "bun:test";
import { createTaskConnectorCapabilityProvider, taskConnectorBindingForDispatch } from "../src/executor/task-connector-capability.ts";
import {
  TASK_CONNECTOR_NAMESPACE, TASK_CONNECTOR_OPERATIONS, TASK_CONNECTOR_PROVIDER_ID, taskConnectorArgsSchemas, taskConnectorResultSchema,
} from "../src/task-connector/tool-protocol.ts";

const binding = taskConnectorBindingForDispatch({ enabled: true, personal: {}, clientRequestId: "request", instructionRevision: 1 })!;
const baseRun = () => ({ runRef: "run", personal: {}, taskConnectorEnabled: true, taskConnectorBinding: binding, final: false, cancelled: false, deadlineAt: null as number | null });
const context = (over: Record<string, unknown> = {}) => ({ provider_id: TASK_CONNECTOR_PROVIDER_ID, subject_id: binding.subject_id, subject_revision: 1, session_id: "s", run_id: "r", client_request_id: "request", origin_client_request_id: "request", call_id: "c", signal: new AbortController().signal, ...over }) as never;

test("protocol ids and schemas", () => {
  expect(TASK_CONNECTOR_PROVIDER_ID).toBe("voxloom.task-connector");
  expect(TASK_CONNECTOR_NAMESPACE).toBe("task_connector");
  expect([...TASK_CONNECTOR_OPERATIONS]).toEqual(["create_task", "list_targets"]);
  const create = taskConnectorArgsSchemas.create_task;
  expect(create.safeParse({ title: "t", body: "b" }).success).toBe(true);
  expect(create.safeParse({ title: "t", body: "b", target: "inst-1" }).success).toBe(true);
  expect(create.safeParse({ title: "", body: "b" }).success).toBe(false);
  expect(create.safeParse({ title: "x".repeat(201), body: "b" }).success).toBe(false);
  expect(create.safeParse({ title: "t", body: "x".repeat(8001) }).success).toBe(false);
  expect(create.safeParse({ title: "t", body: "b", assignee: "me" }).success).toBe(false);
  expect(taskConnectorArgsSchemas.list_targets.safeParse({}).success).toBe(true);
  expect(taskConnectorArgsSchemas.list_targets.safeParse({ a: 1 }).success).toBe(false);
  expect(taskConnectorResultSchema.safeParse({ a: "x".repeat(70000) }).success).toBe(false);
});

test("binding is null when disabled, without personal identity or without a revision", () => {
  expect(taskConnectorBindingForDispatch({ enabled: false, personal: {}, clientRequestId: "r", instructionRevision: 1 })).toBeNull();
  expect(taskConnectorBindingForDispatch({ enabled: true, personal: null, clientRequestId: "r", instructionRevision: 1 })).toBeNull();
  expect(taskConnectorBindingForDispatch({ enabled: true, personal: {}, clientRequestId: "r", instructionRevision: 0 })).toBeNull();
  expect(binding.grants).toEqual([{ provider_id: TASK_CONNECTOR_PROVIDER_ID, operations: ["create_task", "list_targets"] }]);
});

test("provider passes parsed args through and refuses unsafe states before the port", async () => {
  const run = baseRun(); const calls: unknown[] = [];
  const p = createTaskConnectorCapabilityProvider({ runForClientRequestId: () => run, async invoke(...a) { calls.push(a); return { status: "created" }; } });
  expect(p.namespace).toBe("task_connector");
  expect(await p.invoke(context(), "create_task", { title: "t", body: "b" })).toEqual({ status: "created" });
  expect((calls[0] as unknown[]).slice(0, 3)).toEqual(["run", "create_task", { title: "t", body: "b" }]);
  await expect(p.invoke(context(), "create_task", { title: "t", body: "b", user: "other" })).rejects.toMatchObject({ code: "task_connector_invalid_input" });
  await expect(p.invoke(context(), "nope", {})).rejects.toMatchObject({ code: "task_connector_unavailable" });
  await expect(p.invoke(context({ subject_id: "other" }), "list_targets", {})).rejects.toMatchObject({ code: "task_connector_unavailable" });
  await expect(p.invoke(context({ subject_revision: 2 }), "list_targets", {})).rejects.toMatchObject({ code: "task_connector_unavailable" });
  run.taskConnectorEnabled = false;
  await expect(p.invoke(context(), "list_targets", {})).rejects.toMatchObject({ code: "task_connector_unavailable" });
  run.taskConnectorEnabled = true; run.deadlineAt = Date.now() - 1;
  await expect(p.invoke(context(), "list_targets", {})).rejects.toMatchObject({ code: "task_connector_timed_out" });
  run.deadlineAt = null; run.cancelled = true;
  await expect(p.invoke(context(), "list_targets", {})).rejects.toMatchObject({ code: "task_connector_cancelled" });
  const aborted = new AbortController(); aborted.abort();
  run.cancelled = false;
  await expect(p.invoke(context({ signal: aborted.signal }), "list_targets", {})).rejects.toMatchObject({ code: "task_connector_cancelled" });
  expect(calls).toHaveLength(1);
});

test("provider maps port errors and oversize results", async () => {
  const run = baseRun(); let mode = 0;
  const p = createTaskConnectorCapabilityProvider({ runForClientRequestId: () => run, async invoke() {
    if (mode === 0) throw Object.assign(new Error("x"), { code: "task_connector_unavailable" });
    if (mode === 1) throw new Error("boom");
    return { a: "x".repeat(70000) };
  } });
  await expect(p.invoke(context(), "list_targets", {})).rejects.toMatchObject({ code: "task_connector_unavailable" });
  mode = 1; await expect(p.invoke(context(), "list_targets", {})).rejects.toMatchObject({ code: "task_connector_failed" });
  mode = 2; await expect(p.invoke(context(), "list_targets", {})).rejects.toMatchObject({ code: "task_connector_failed" });
});

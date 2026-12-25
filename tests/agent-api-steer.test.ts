import { afterEach, expect, test } from "bun:test";
import type { llmGateway } from "@aerie/agent-core";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { gatewayTexts, runFixtureCleanups, setup } from "./agent-api-fixture.ts";
import { irrevocableOnlyRuntime } from "./helpers/irrevocable-only-runtime.ts";

afterEach(runFixtureCleanups);

test("owner can steer the same live run, and repeating a receipt cannot add the message twice", async () => {
  const stage = "Summarize the public notes already in the conversation.";
  const input = { inputId: "desktop-message-1", message: "Read the workspace file fabric.txt and report its contents." };
  const evidence = "FABRIC-CONTENT-FROM-WORKSPACE";
  const readCall = "steered-fabric-read";
  const initialItem = { id: "summary", title: "Summarize the public notes", status: "in_progress" };
  const objective = "Inspect fabric.txt for its exact contents";
  const entered = Promise.withResolvers<void>();
  const boundary = Promise.withResolvers<void>();
  const planningRequests: llmGateway.ModelRequest[] = [];
  const runtimeEvents: Record<string, unknown>[] = [];
  let workTurns = 0;
  let actionRequests = 0;
  async function* replan(request: llmGateway.ModelRequest): AsyncGenerator<llmGateway.ModelStreamEvent> {
    planningRequests.push(request);
    const { current_plan } = JSON.parse(String(request.messages.at(-1)?.content)) as { current_plan: Array<{ id: string; status: string }> };
    yield { kind: "model.content.delta", payload: { delta: JSON.stringify({ kind: "revise", steps: [
      { title: objective, kind: "investigate" },
      ...current_plan.filter(item => item.status !== "completed" && item.status !== "skipped").map(item => ({ id: item.id })),
    ], skip: [] }) } };
    yield { kind: "model.stop", payload: { reason: "stop" } };
  }
  async function* work(request: llmGateway.ModelRequest): AsyncGenerator<llmGateway.ModelStreamEvent> {
    const messages = JSON.stringify(request.messages);
    const turn = ++workTurns;
    if (turn === 1) {
      yield { kind: "model.tool.request.completed", payload: { index: 0, call_id: "initial-plan", name: "control.submit_plan", arguments: JSON.stringify({ items: [initialItem] }) } };
      yield { kind: "model.stop", payload: { reason: "tool_calls" } };
      return;
    }
    if (turn === 2) {
      entered.resolve();
      await boundary.promise;
    } else if (messages.includes(input.message) && !messages.includes(readCall)) {
      actionRequests += 1;
      yield { kind: "model.tool.request.completed", payload: { index: 0, call_id: readCall, name: "read_file", arguments: '{"path":"fabric.txt"}' } };
      yield { kind: "model.stop", payload: { reason: "tool_calls" } };
      return;
    }
    yield { kind: "model.content.delta", payload: { delta: messages.includes(evidence) ? `Read fabric.txt: ${evidence}` : "The initial notes are ready." } };
    yield { kind: "model.stop", payload: { reason: "stop" } };
  }
  const f = await setup({
    modelStream: request => request.purpose === "steer_replan" ? replan(request) : request.purpose === "agent" ? work(request) : undefined,
    onRuntimeEvent: event => runtimeEvents.push(event),
  });
  const created = await f.run(stage, { conversation: "steer" });
  const id = created.body.run.taskId;
  const runPath = `/runs/${id}`;
  const path = `${runPath}/steer`;
  try {
    await entered.promise;
    writeFileSync(join(f.paths.resourceWorkspacesDir, "personal", id, "runtime-root", "fabric.txt"), evidence);
    expect((await f.api(await f.mcpToken(f.bob), "POST", path, input)).status).toBe(404);
    expect((await f.api(f.token, "POST", path, input)).body).toEqual({ status: "accepted" });
    expect((await f.api(f.token, "POST", path, input)).body).toEqual({ status: "accepted" });
  } finally { boundary.resolve(); }
  const result = await f.finish(id);
  expect(result.status).toBe("completed");
  expect(planningRequests).toHaveLength(1);
  expect(planningRequests[0]?.tool_schemas).toEqual([]);
  expect(JSON.parse(String(planningRequests[0]?.messages.at(-1)?.content))).toMatchObject({
    current_plan: [initialItem], new_steering: [input.message],
  });
  expect(actionRequests).toBe(1);
  const activity = await f.api(f.token, "GET", `${runPath}/activity`);
  const reads = (activity.body.items as Array<{ name?: string }>).filter(item => item.name === "read_file");
  expect(reads).toContainEqual(expect.objectContaining({ kind: "tool", phase: "completed" }));
  const planEvents = runtimeEvents.filter(event => event.type === "plan.updated");
  expect(planEvents[0]).toMatchObject({ data: { source_tool: "control.submit_plan", items: [initialItem] } });
  const revisedPlan = planEvents.find(event => (event.data as { source_tool?: string }).source_tool === "steer");
  expect(revisedPlan).toMatchObject({ data: { items: [expect.objectContaining({ title: objective }), expect.objectContaining({ id: initialItem.id })] } });
  const planIndex = runtimeEvents.indexOf(revisedPlan!);
  const actionIndex = runtimeEvents.findIndex(event => event.type === "tool.requested" && (event.data as { tool_id?: string }).tool_id === "read_file");
  expect(actionIndex).toBeGreaterThan(planIndex);
  const toolMessages = gatewayTexts.flatMap(text => (JSON.parse(text) as Array<{ role: string }>).filter(message => message.role === "tool"));
  expect(toolMessages).toContainEqual(expect.objectContaining({ content: expect.stringContaining(evidence) }));
  const history = await f.api(f.token, "GET", "/conversations/steer/runs");
  expect(history.body.runs).toHaveLength(1);
  expect(history.body.runs[0].steers).toEqual([expect.objectContaining({ id: input.inputId, text: input.message })]);
}, 20_000);

// Only a Runtime without verbatim delivery streams the answer from a model, which is what leaves time to interrupt it.
test("interrupting a streaming answer preserves its public prefix and starts one new turn", async () => {
  const oldRuntime = irrevocableOnlyRuntime();
  const gate = Promise.withResolvers<void>();
  const f = await setup({ pauseDelivery: () => gate.promise, afterCancel: gate.resolve });
  const created = await f.run("PAUSE-FIRST-DELIVERY", { conversation: "interrupt" });
  const id = created.body.run.taskId;
  const response = await fetch(f.parent.origin + "/api/agent/v1/runs/" + id + "/events", { headers: { authorization: "Bearer " + f.token } });
  const reader = response.body!.getReader();
  let text = "";
  try {
    while (!text.includes("The part you already saw.")) {
      const { done, value } = await reader.read();
      if (done) throw new Error("Final delivery ended before its first delta");
      text += new TextDecoder().decode(value);
    }
    const input = { inputId: "interruption-1", message: "CHANGE-DIRECTION", continueDelivery: true };
    const path = `/runs/${id}/steer`;
    const receipt = await f.api(f.token, "POST", path, input);
    expect(receipt.body).toMatchObject({ status: "continued", previous: { taskId: id, status: "cancelled", result: { text: "The part you already saw." } } });
    const next = receipt.body.run.taskId;
    expect((await f.api(f.token, "POST", path, input)).body.run.taskId).toBe(next);
    const outcome = await f.finish(next);
    if (outcome.status !== "completed") console.error("Continuation events", (await f.sse(`/runs/${next}/events`)).messages);
    expect(outcome.status).toBe("completed");
    const history = (await f.api(f.token, "GET", "/conversations/interrupt/runs")).body.runs;
    expect(history.map((entry: any) => entry.input)).toEqual(["PAUSE-FIRST-DELIVERY", "CHANGE-DIRECTION"]);
    expect(history[0].run.result.text).toBe("The part you already saw.");
    expect(gatewayTexts.some(entry => entry.includes("CHANGE-DIRECTION") && entry.includes("The part you already saw."))).toBe(true);
  } finally { gate.resolve(); await reader.cancel(); oldRuntime.mockRestore(); }
}, 20_000);

test("a message sent while the Agent waits for its own sub-Agent is taken at once, not refused until the wait ends", async () => {
  const input = { inputId: "while-waiting-1", message: "SKIP-THE-WAIT and tell me what you know.", continueDelivery: true };
  const childDone = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  const read = Promise.withResolvers<void>();
  async function* reply(delta: string): AsyncGenerator<llmGateway.ModelStreamEvent> {
    yield { kind: "model.content.delta", payload: { delta } };
    yield { kind: "model.stop", payload: { reason: "stop" } };
  }
  async function* call(id: string, name: string, args: unknown): AsyncGenerator<llmGateway.ModelStreamEvent> {
    yield { kind: "model.tool.request.completed", payload: { index: 0, call_id: id, name, arguments: JSON.stringify(args) } };
    yield { kind: "model.stop", payload: { reason: "tool_calls" } };
  }
  async function* child(): AsyncGenerator<llmGateway.ModelStreamEvent> { await childDone.promise; yield* reply("Child finished."); }
  let waits = 0;
  const f = await setup({
    onRuntimeEvent: event => { if (event.type === "run.suspended") waiting.resolve(); },
    modelStream: request => {
      if (request.purpose === "steer_replan") return reply('{"kind":"keep"}');
      if (request.purpose !== "agent") return undefined;
      const text = JSON.stringify(request.messages);
      if (!JSON.stringify(request.tool_schemas).includes("agent_task.spawn")) return child(); // a sub-Agent cannot start its own
      const childId = /child_run_id\\*":\s*\\*"([^"\\]+)/.exec(text)?.[1];
      if (childId === undefined) return call("spawn-1", "agent_task.spawn", { profile: "review.read_only", purpose: "Look at the notes" });
      if (text.includes("SKIP-THE-WAIT")) { read.resolve(); childDone.resolve(); }
      if (waits === 0 || !text.includes("Child finished.")) return call(`wait-${waits += 1}`, "agent_task.wait", { child_run_id: childId, timeout_seconds: 60 });
      return reply("Here is what I know.");
    },
  });
  const created = await f.run("PARENT-TURN", { conversation: "steer-waiting" });
  const id = created.body.run.taskId;
  try {
    await waiting.promise;
    expect((await f.api(f.token, "GET", `/runs/${id}`)).body.run.status).toBe("running");
    expect((await f.api(f.token, "POST", `/runs/${id}/steer`, input)).body).toEqual({ status: "accepted" });
    await read.promise;
  } finally { childDone.resolve(); }
  expect((await f.finish(id)).status).toBe("completed");
  const history = (await f.api(f.token, "GET", "/conversations/steer-waiting/runs")).body.runs;
  expect(history).toHaveLength(1);
  expect(history[0].steers).toEqual([expect.objectContaining({ id: input.inputId, text: input.message })]);
}, 30_000);

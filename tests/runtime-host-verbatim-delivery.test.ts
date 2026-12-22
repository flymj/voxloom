// `verbatim_v1` through a real in-process Runtime: the checked answer reaches the client byte for byte, in large deltas, without a
// delivery model call, and stays published once across a host restart or a failed stream write.
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { llmGateway, persistence } from "@aerie/agent-core";
import { resolvePaths } from "../src/config/paths.ts";
import type { RuntimeOutputEvent } from "../src/domain.ts";
import { ANSWER_DELIVERY_TEXT, RuntimeHost, type GenericRunInput } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

/** Longer than two Runtime deltas, with astral characters and no trailing newline. */
const ANSWER = `${"结论 💾：保持 `a  b` 与缩进。\n\n  - 第二行\t尾随空格 \n".repeat(400)}${"💾".repeat(5_000)}尾部`;

async function boot(root: string, requests: llmGateway.ModelRequest[], answer = ANSWER) {
  const paths = resolvePaths(root);
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({ schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } } }));
  const registry = Registry.open(paths.registryDb);
  const host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: { async *astream(request) {
    requests.push(request);
    if (request.purpose === "completion_confirmation") yield { kind: "model.content.delta", payload: { delta: '{"aligned":true,"gaps":[]}' } };
    else yield { kind: "model.content.delta", payload: { delta: answer } };
    yield { kind: "model.stop", payload: { reason: "stop" } };
  } } });
  let closed = false;
  const close = async () => { if (closed) return; closed = true; await host.close(); registry.close(); };
  cleanup.push(close);
  return { host, close };
}

function root(): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "vox-verbatim-")));
  cleanup.push(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

const input: GenericRunInput = { correlationId: "event-1", sessionScopeId: "scope-1", workspaceId: "workspace-1", instructionRevision: 1,
  requestedCapabilities: ["read"], instructions: ["Answer."], modelId: "fixture:model", message: "请给出完整结论" };
const deltas = (events: RuntimeOutputEvent[]) => events.flatMap(event => event.kind === "delta" ? [event.delta] : []);
const executionCalls = (requests: llmGateway.ModelRequest[]) => requests.filter(request => request.purpose !== "completion_confirmation");

function expectPublishedOnce(events: RuntimeOutputEvent[]): void {
  expect(events.filter(event => event.kind === "started")).toHaveLength(1);
  expect(events.filter(event => event.kind === "accepted")).toHaveLength(1);
  expect(events.filter(event => event.kind === "discarded")).toEqual([]);
  expect(new Set(events.map(event => event.outputId)).size).toBe(1);
  expect(deltas(events).join("")).toBe(ANSWER);
}

test("the client receives the checked answer byte for byte, in large deltas, with no delivery model call", async () => {
  const requests: llmGateway.ModelRequest[] = [];
  const { host } = await boot(root(), requests);
  const output: RuntimeOutputEvent[] = [];
  const result = await host.run(input, { onOutput: async event => { output.push(event); } });
  expect(result.status).toBe("completed");
  expect(result.resultText).toBe(ANSWER);
  expectPublishedOnce(output);
  expect(deltas(output).length).toBeGreaterThan(1);
  for (const delta of deltas(output)) {
    expect(delta.length).toBeLessThanOrEqual(4_096);
    expect(delta.isWellFormed()).toBe(true);
  }
  expect(requests.filter(request => request.purpose === "final_delivery")).toEqual([]);
  expect(executionCalls(requests)).toHaveLength(1);
}, 30_000);

test("a host that restarts mid-publication resumes from its cursor without repeating or regenerating the answer", async () => {
  const dir = root();
  const requests: llmGateway.ModelRequest[] = [];
  const first = await boot(dir, requests);
  const seen: RuntimeOutputEvent[] = [];
  await expect(first.host.run(input, { onOutput: async event => {
    seen.push(event);
    if (event.kind === "delta") throw new Error("host stopped");
  } })).rejects.toThrow("host stopped");
  await first.close();
  const second = await boot(dir, requests);
  const rest: RuntimeOutputEvent[] = [];
  const result = await second.host.run(input, { afterSequence: Number(seen.at(-1)!.sequence), onOutput: async event => { rest.push(event); } });
  expect(result.status).toBe("completed");
  expect(result.resultText).toBe(ANSWER);
  expectPublishedOnce([...seen, ...rest]);
  expect(executionCalls(requests)).toHaveLength(1);
}, 30_000);

test("a failed stream write during publication still reaches the client exactly once", async () => {
  const requests: llmGateway.ModelRequest[] = [];
  const { host } = await boot(root(), requests);
  const original = persistence.RuntimeEventJournal.prototype.appendRunStreamEvent;
  let written = 0, failures = 0;
  const spy = spyOn(persistence.RuntimeEventJournal.prototype, "appendRunStreamEvent").mockImplementation(function (this: persistence.RuntimeEventJournal, options) {
    // Fail on the second answer delta, when a prefix is already durable.
    if (options.kind === "run.output.delta" && String(options.payload.output_id).endsWith(":final-delivery-v1") && ++written === 2) {
      failures += 1;
      throw new Error("injected write failure");
    }
    return original.call(this, options);
  });
  cleanup.push(() => spy.mockRestore());
  const output: RuntimeOutputEvent[] = [];
  const result = await host.run(input, { onOutput: async event => { output.push(event); } });
  expect(failures).toBe(1);
  expect(result.status).toBe("completed");
  expect(result.resultText).toBe(ANSWER);
  expectPublishedOnce(output);
  expect(executionCalls(requests)).toHaveLength(1);
}, 30_000);

test.each([
  { row: "with its pending row", dropRow: false },
  { row: "when the pending row cannot be written either", dropRow: true },
])("an answer the Runtime cannot save is reported as undelivered, then delivered once after a retry ($row)", async ({ dropRow }) => {
  const requests: llmGateway.ModelRequest[] = [];
  const { host } = await boot(root(), requests);
  const original = persistence.RuntimeEventJournal.prototype.appendRunStreamEvent;
  let broken = true;
  const spy = spyOn(persistence.RuntimeEventJournal.prototype, "appendRunStreamEvent").mockImplementation(function (this: persistence.RuntimeEventJournal, options) {
    const answerRow = options.kind === "run.output.delta" && String(options.payload.output_id).endsWith(":final-delivery-v1");
    if (broken && (answerRow || (dropRow && options.kind === "run.suspended"))) throw new Error("injected write failure");
    return original.call(this, options);
  });
  cleanup.push(() => spy.mockRestore());

  const output: RuntimeOutputEvent[] = [];
  let cursor = 0;
  const options = { onOutput: async (event: RuntimeOutputEvent) => { output.push(event); }, onEvent: (event: Record<string, unknown>) => { cursor = Number(event.sequence); } };
  const pending = await host.run(input, options);
  expect(pending).toMatchObject({ status: "partial", answerDelivery: "verbatim_delivery_pending",
    resultText: ANSWER_DELIVERY_TEXT.verbatim_delivery_pending, errorText: "" });
  expect(await host.runStatus(pending.runtimeRunId)).toBe("verbatim_delivery_pending");
  expect(deltas(output)).toEqual([]);
  // Asking again before any retry answers at once instead of following a Run that will not move.
  expect((await host.run(input, { ...options, afterSequence: cursor })).answerDelivery).toBe("verbatim_delivery_pending");

  broken = false;
  // The Runtime retries when another Run is claimed in the session.
  await host.run({ ...input, correlationId: "event-2", message: "继续" });
  const delivered = await host.run(input, { ...options, afterSequence: cursor });
  expect(delivered).toMatchObject({ runtimeRunId: pending.runtimeRunId, status: "completed", resultText: ANSWER });
  expect(delivered.answerDelivery).toBeUndefined();
  expectPublishedOnce(output);
  expect(executionCalls(requests)).toHaveLength(2);
}, 30_000);

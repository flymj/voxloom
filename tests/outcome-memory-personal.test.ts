// Outcome memory in the personal task flow. REAL: PersonalToolsService (in-process), PersonalMemoryManager, WorkspaceStore, the trace projector.
// FAKE: the Runtime (records its input, replays scripted tool events through options.onEvent).
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelTaskLedger } from "../src/accounts/personal-tools/channel-ledger.ts";
import { ScheduleConversationDelivery } from "../src/accounts/personal-tools/schedule-conversation.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { personalMemoryDir, resolvePaths } from "../src/config/paths.ts";
import { withFeatures } from "../src/config/features.ts";
import { outcomeTargetKey } from "../src/knowledge/outcome-observer.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import { Registry } from "../src/storage/registry.ts";
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";

const A = "22222222-2222-4222-8222-222222222222";
const B = "33333333-3333-4333-8333-333333333333";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) { try { await c(); } catch { /* best effort */ } } });
const until = async (check: () => boolean) => { for (let i = 0; i < 400; i += 1) { if (check()) return; await Bun.sleep(10); } throw new Error("timeout"); };

async function world(withMemory: boolean) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-memory-wiring-")));
  cleanups.push(() => removeBuiltinFixture(root));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent1 = registry.createAgent({ displayName: "One", modelId: "fixture.model", instructions: "Be brief." });
  const agent2 = registry.createAgent({ displayName: "Two", modelId: "fixture.model", instructions: "Be brief." });
  const manager = new PersonalMemoryManager(personalMemoryDir(paths)); cleanups.push(() => manager.close());
  const runs: Array<Record<string, any>> = [];
  const state: { status: string; text: string; gate: Promise<void> | null; events: Array<Record<string, unknown>> } = { status: "completed", text: "done", gate: null, events: [] };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    ...(withMemory ? { personalMemory: manager } : {}),
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: {
      paths, loadAgent: (_p, ref) => registry.getAgent(ref.agentId),
      inProcessForTests: { runtime: async () => ({
        run: async (input: Record<string, any>, options?: { onEvent?: (event: Record<string, unknown>) => void }) => { runs.push(input); if (state.gate !== null) await state.gate; for (const event of state.events) options?.onEvent?.(event); return { runtimeRunId: `rt-${runs.length}`, runtimeSessionId: "s", status: state.status, resultText: state.text }; },
        runStatus: async () => state.status,
        cancelCodingTask: async () => {},
      }) as never },
    },
  });
  cleanups.push(() => service.close());
  const ref = (agent: { agentId: string; revision: number }) => ({ ownerAccountId: A, agentId: agent.agentId, revision: agent.revision });
  const policy = { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] as never };
  const ask = async (user: string, agent: { agentId: string; revision: number }, text: string, extra: Record<string, unknown> = {}) => {
    const before = runs.length;
    const view = await service.admitChannelTask(user, {
      source: { provider: "dingtalk", connectionScope: "dingtalk:app:corp", conversationId: "c1", messageId: randomUUID() },
      agent: ref(agent), input: text, policy, idempotencyKey: randomUUID(), ...extra,
    } as never);
    await until(() => runs.length === before + 1);
    return view;
  };
  const settle = async (id: string, user: string) => {
    await until(() => JSON.stringify(service.trace(user, id, { after: 0, limit: 500 })).length > 0);
    for (let i = 0; i < 100; i += 1) {
      const steps = JSON.stringify(await service.trace(user, id, { after: 0, limit: 500 }));
      if (steps.includes("task.finished")) return steps;
      await Bun.sleep(10);
    }
    throw new Error("task did not finish");
  };
  return { root, registry, service, runs, state, agent1, agent2, manager, ask, settle };
}
const TARGET_KEY = outcomeTargetKey({ kind: "mcp", id: "docs:search" });
const call = { sequence: 1, type: "model.tool.request.completed", data: { call_id: "c1", name: "docs__search", arguments: { query: "x" } } };
const failed = { sequence: 2, type: "tool.failed", data: { request_id: "c1", tool_id: "docs__search", status: "failed", error_code: "mcp_tool_failed", summary: "HTTP 503 upstream unavailable", output: "" } };
const succeeded = { sequence: 2, type: "tool.completed", data: { request_id: "c1", tool_id: "docs__search", status: "completed", summary: "ok" } };
const QUESTION = "帮我查一下文档";

test("outcome memory: failure is remembered, injected as a suffix block, retired on success, and absent afterwards", async () => {
  const w = await world(true);
  const store = w.manager.open({ accountId: A, agentId: w.agent1.agentId });
  const outcomes = () => store.memory().list().filter(entry => entry.kind === "outcome" && entry.status === "active");

  w.state.events = [call, failed];
  const first = await w.ask(A, w.agent1, QUESTION);
  const steps1 = await w.settle(first.request.requestId, A);
  expect(steps1).toContain("memory.outcomes.recorded");
  expect(outcomes()).toHaveLength(1);
  expect(store.outcomeIndex().get(TARGET_KEY)).toMatchObject({ failures: 1, lastCode: "unreachable" });
  expect((w.runs[0]!.instructions as string[]).join("\n")).not.toContain("MEMORY_OUTCOMES");

  w.state.events = [call, failed];
  const second = await w.ask(A, w.agent1, QUESTION);
  const steps2 = await w.settle(second.request.requestId, A);
  // The host did not block the second attempt: the run was dispatched and reminded.
  expect(w.runs).toHaveLength(2);
  const blocks = w.runs[1]!.instructionBlocks as Array<{ name: string; text: string; stability: string }>;
  const block = blocks.find(item => item.name === "memory_outcomes")!;
  expect(block.stability).toBe("suffix");
  expect(block.text).toContain("MEMORY_OUTCOMES");
  expect(block.text).toContain("docs:search");
  expect(block.text).toContain("可以再试");
  expect(block.text).toContain("不是禁止");
  expect(w.runs[1]!.instructions).toEqual(blocks.map(item => item.text));
  expect(steps2).toContain("memory.personal.injected");
  expect(store.outcomeIndex().get(TARGET_KEY)?.failures).toBe(2);
  expect(outcomes()).toHaveLength(1);

  w.state.events = [call, succeeded];
  await w.settle((await w.ask(A, w.agent1, QUESTION)).request.requestId, A);
  expect(outcomes()).toHaveLength(0);
  const row = store.outcomeIndex().get(TARGET_KEY)!;
  expect(row.candidateId).toBeNull();
  expect(row.lastSucceededAt).not.toBeNull();

  w.state.events = [];
  await w.settle((await w.ask(A, w.agent1, QUESTION)).request.requestId, A);
  expect((w.runs[3]!.instructions as string[]).join("\n")).not.toContain("MEMORY_OUTCOMES");
});

test("outcome memory: a failed run still records, and another agent's store stays empty", async () => {
  const w = await world(true);
  w.state.status = "failed";
  w.state.events = [call, failed];
  await w.settle((await w.ask(A, w.agent1, QUESTION)).request.requestId, A);
  expect(w.manager.open({ accountId: A, agentId: w.agent1.agentId }).outcomeIndex().get(TARGET_KEY)?.failures).toBe(1);
  expect(w.manager.open({ accountId: A, agentId: w.agent2.agentId }).outcomeIndex().count()).toBe(0);
});

test("outcome memory off: nothing is recorded or injected", () => withFeatures(["personal-memory"], async () => {
  const w = await world(true);
  w.state.events = [call, failed];
  await w.settle((await w.ask(A, w.agent1, QUESTION)).request.requestId, A);
  await w.settle((await w.ask(A, w.agent1, QUESTION)).request.requestId, A);
  expect(w.manager.open({ accountId: A, agentId: w.agent1.agentId }).outcomeIndex().count()).toBe(0);
  expect((w.runs[1]!.instructions as string[]).join("\n")).not.toContain("MEMORY_OUTCOMES");
}));

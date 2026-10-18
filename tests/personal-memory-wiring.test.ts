// S5b-2a: private tasks learn into and inject from the owner x agent personal memory store. REAL: PersonalToolsService (in-process),
// PersonalMemoryManager, WorkspaceStore. FAKE: the Runtime (records its input, returns a fixed result).
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { personalMemoryDir, resolvePaths } from "../src/config/paths.ts";
import { withFeatures } from "../src/config/features.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import { Registry } from "../src/storage/registry.ts";
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";

const A = "22222222-2222-4222-8222-222222222222";
const B = "33333333-3333-4333-8333-333333333333";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) { try { await c(); } catch { /* best effort */ } } });
const until = async (check: () => boolean) => { for (let i = 0; i < 400; i += 1) { if (check()) return; await Bun.sleep(10); } throw new Error("timeout"); };

const FACT = "杭州的发布流水线用的是蓝绿部署";
const ASK = "问题已经解决了，根因是缓存配置过期";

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
  const state = { status: "completed", text: FACT };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    ...(withMemory ? { personalMemory: manager } : {}),
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: {
      paths, loadAgent: (_p, ref) => registry.getAgent(ref.agentId),
      inProcessForTests: { runtime: async () => ({
        run: async (input: Record<string, any>) => { runs.push(input); return { runtimeRunId: `rt-${runs.length}`, runtimeSessionId: "s", status: state.status, resultText: state.text }; },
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
  return { service, runs, state, agent1, agent2, manager, ask, settle };
}
const memoryBlock = (run: Record<string, any>): string | undefined => (run.instructions as string[]).find(text => text.startsWith("personal_memory"));

test("feature off: no store is opened and the instructions are unchanged", () => withFeatures([], async () => {
  const w = await world(true);
  const view = await w.ask(A, w.agent1, ASK);
  await w.settle(view.request.requestId, A);
  expect(memoryBlock(w.runs[0]!)).toBeUndefined();
  expect(w.manager.open({ accountId: A, agentId: w.agent1.agentId }).memory().list()).toHaveLength(0);
  expect(w.manager.open({ accountId: A, agentId: w.agent1.agentId }).listConversationMessages()).toHaveLength(0);
}));

test("feature on: request and result are retained, the fact becomes a personal observation, and a later task is injected with it", async () => {
  const w = await world(true);
  const first = await w.ask(A, w.agent1, ASK);
  const steps = await w.settle(first.request.requestId, A);
  const store = w.manager.open({ accountId: A, agentId: w.agent1.agentId });
  const messages = store.listConversationMessages();
  expect(messages.map(m => m.direction)).toEqual(["inbound", "assistant"]);
  expect(messages[0]!.text).toBe(ASK);
  const entries = store.memory().list();
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({ status: "active", tier: "observation", use: "retrieval" });
  expect((entries[0] as any).claimedBy ?? (entries[0] as any).claimed_by).toBe(A);
  // Trace steps exist and carry no bodies.
  expect(steps).toContain("memory.personal.injected");
  expect(steps).toContain("memory.personal.learned");
  expect(steps).not.toContain(FACT);
  expect(memoryBlock(w.runs[0]!)).toBeUndefined();

  const second = await w.ask(A, w.agent1, "杭州的发布流水线用的什么部署方式？");
  await w.settle(second.request.requestId, A);
  const block = memoryBlock(w.runs[1]!);
  expect(block).toContain(FACT);
  expect(block).toContain("个人记忆");
  expect(JSON.stringify(await w.service.trace(A, second.request.requestId, { after: 0, limit: 500 }))).not.toContain(FACT);
});

test("another owner or another agent sees nothing", async () => {
  const w = await world(true);
  await w.settle((await w.ask(A, w.agent1, ASK)).request.requestId, A);
  await w.settle((await w.ask(B, w.agent1, "杭州的发布流水线用的什么部署方式？")).request.requestId, B);
  await w.settle((await w.ask(A, w.agent2, "杭州的发布流水线用的什么部署方式？")).request.requestId, A);
  expect(memoryBlock(w.runs[1]!)).toBeUndefined();
  expect(memoryBlock(w.runs[2]!)).toBeUndefined();
});

test("a group-sourced task retains only the owner's request text", async () => {
  const w = await world(true);
  const view = await w.ask(A, w.agent1, ASK, {
    installation: { installationId: "inst-1", hostAccountId: "platform" },
    requester: { kind: "account", accountId: A },
    source: { provider: "dingtalk", connectionScope: "dingtalk:app:corp", conversationId: "g1", messageId: randomUUID() },
  });
  await w.settle(view.request.requestId, A);
  const store = w.manager.open({ accountId: A, agentId: w.agent1.agentId });
  const text = JSON.stringify(store.listConversationMessages());
  expect(text).toContain(ASK);
  // Only the owner's request is retained; nothing else of the group conversation (here, the task's own source ids) reaches the store.
  expect(text).not.toContain("g1");
  expect(text).not.toContain("inst-1");
  expect(store.listConversationMessages().every(m => m.actorId === A || m.direction === "assistant")).toBe(true);
  expect(store.listConversationMessages().filter(m => m.direction === "inbound")).toHaveLength(1);
});

test("a partial result is not learned", async () => {
  const w = await world(true);
  w.state.status = "partial";
  const view = await w.ask(A, w.agent1, ASK);
  await w.settle(view.request.requestId, A);
  const store = w.manager.open({ accountId: A, agentId: w.agent1.agentId });
  expect(store.memory().list()).toHaveLength(0);
  expect(store.listConversationMessages().map(m => m.direction)).toEqual(["inbound"]);
});

// S5b-2a: private tasks learn into and inject from the owner x agent personal memory store. REAL: PersonalToolsService (in-process),
// PersonalMemoryManager, WorkspaceStore. FAKE: the Runtime (records its input, returns a fixed result).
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

async function world(withMemory: boolean, extra: Record<string, unknown> = {}) {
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
  const state: { status: string; text: string; gate: Promise<void> | null } = { status: "completed", text: FACT, gate: null };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    ...(withMemory ? { personalMemory: manager } : {}),
    ...extra,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: {
      paths, loadAgent: (_p, ref) => registry.getAgent(ref.agentId),
      inProcessForTests: { runtime: async () => ({
        run: async (input: Record<string, any>) => { runs.push(input); if (state.gate !== null) await state.gate; return { runtimeRunId: `rt-${runs.length}`, runtimeSessionId: "s", status: state.status, resultText: state.text }; },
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
const memoryBlock = (run: Record<string, any>): string | undefined => (run.instructions as string[]).filter(text => text.startsWith("MEMORY_")).join("\n\n") || undefined;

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

test("a group-sourced task (also one stored before the conversation kind was recorded) neither reads nor feeds personal memory", async () => {
  const w = await world(true);
  const view = await w.ask(A, w.agent1, ASK, {
    installation: { installationId: "inst-1", hostAccountId: "platform" },
    requester: { kind: "account", accountId: A },
    source: { provider: "dingtalk", connectionScope: "dingtalk:app:corp", conversationId: "g1", messageId: randomUUID() },
  });
  await w.settle(view.request.requestId, A);
  const store = w.manager.open({ accountId: A, agentId: w.agent1.agentId });
  // Fail closed: no recorded kind with an installation counts as group, so nothing of the group conversation reaches the store.
  expect(store.listConversationMessages()).toHaveLength(0);
  expect(store.memory().list()).toHaveLength(0);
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

const OPERATOR = { actorId: "operator", role: "operator" } as never;

test("a result completing after a forget is kept as an unknown-epoch record and never learned", async () => {
  const w = await world(true);
  const first = await w.ask(A, w.agent1, ASK);
  await w.settle(first.request.requestId, A);
  const store = w.manager.open({ accountId: A, agentId: w.agent1.agentId });
  const [entry] = store.memory().list();
  let release!: () => void;
  w.state.gate = new Promise<void>(resolve => { release = resolve; });
  w.state.text = "另一个已解决的事实：灰度发布窗口是周二晚上";
  const second = await w.ask(A, w.agent1, "灰度发布的窗口问题已经解决了，结论是周二晚上");
  store.memory().forget(entry!.candidateId ?? (entry as any).candidate_id, OPERATOR);
  const epochAfterForget = store.memory().forgetEpoch();
  release();
  const steps = await w.settle(second.request.requestId, A);
  expect(steps).toContain("memory.personal.learn_skipped");
  expect(steps).toContain("forget_epoch_changed");
  expect(steps).not.toContain("memory.personal.learned");
  expect(store.memory().list().filter(e => e.status !== "forgotten")).toHaveLength(0);
  const assistant = store.listConversationMessages().filter(m => m.direction === "assistant");
  expect(assistant).toHaveLength(2);
  // The late answer is stored with unknown epoch: it is never admissible as learning input at the current epoch.
  expect(store.memory().forgetEpoch()).toBe(epochAfterForget);
  const late = assistant.find(m => m.text.includes("灰度发布窗口"))!;
  expect(store.memory().messageSourceEpoch(late.messageId)).toBeNull();
  expect(store.memory().learningSnapshot().messages.some(m => m.messageId === late.messageId)).toBe(false);
});

test('a scheduled group occurrence neither reads existing personal memory nor records new personal memory', async () => {
  const w = await world(true);
  await w.settle((await w.ask(A, w.agent1, ASK)).request.requestId, A);
  const store = w.manager.open({ accountId: A, agentId: w.agent1.agentId });
  const beforeMessages = store.listConversationMessages().length, beforeMemory = store.memory().list().length;
  const count = w.runs.length;
  w.registry.createConnection({ connectionId: 'memory-bot', clientId: 'app', displayName: 'Bot', robotCode: 'robot', secretRef: 'unused', secretGeneration: 1 });
  w.registry.discover({ provider: 'dingtalk', connectionId: 'memory-bot', conversationId: 'group', conversationKind: 'group', displayName: 'G', seenAt: 1 });
  const installation = w.registry.bindGroup('memory-bot', 'group', w.agent1.agentId, null);
  const ledger = ChannelTaskLedger.open(w.root); cleanups.push(() => ledger.close());
  const delivery = new ScheduleConversationDelivery({ ledger, store: w.service.schedules(), installation: (_host, id) => w.registry.getInstallation(id), connection: (_host, id) => w.registry.getConnection(id), resolveSender: () => ({ userId: A }) });
  w.service.setScheduleConversations(delivery, async () => null);
  const source = { kind: 'conversation' as const, provider: 'dingtalk' as const, installationId: installation.installationId, hostAccountId: A, connectionId: 'memory-bot', connectionScope: 'dingtalk:app:corp', conversationId: 'group', conversationKind: 'group' as const, agentId: w.agent1.agentId, ownerAccountId: A, bindingEpoch: installation.bindingEpoch,
    recipient: { clientId: 'app', corpId: 'corp', subjectKind: 'staff' as const, subjectId: 'owner', displayName: 'Owner' } };
  const schedule = w.service.schedules().create({ userId: A, ownerAccountId: A, agentId: w.agent1.agentId, message: 'group memory question', schedule: { kind: 'interval', everySeconds: 900 }, executionSource: source, destination: { kind: 'task_page' }, createdFromRequestId: 'fixture-group-creator', now: 1000 });
  w.service.schedules().materializeDue(schedule.nextRunAt!);
  const scheduleId = schedule.scheduleId;
  const view = await w.service.admitChannelTask(A, {
    source: { provider: 'routine', connectionScope: 'dingtalk:app:corp', conversationId: 'group', messageId: `schedule:${scheduleId}:${schedule.nextRunAt}` },
    scheduleOrigin: { scheduleId, scheduledFor: schedule.nextRunAt!, userId: A }, requester: { kind: 'schedule', scheduleId },
    installation: { installationId: installation.installationId, hostAccountId: A, conversationKind: 'group' },
    agent: { ownerAccountId: A, agentId: w.agent1.agentId, revision: w.agent1.revision }, input: '杭州的发布流水线用的什么部署方式？',
    idempotencyKey: randomUUID(), policy: { revision: 1, catalogRevision: 1, actionIds: ['dws.doc.search'] },
  });
  await w.settle(view.request.requestId, A);
  expect(w.runs).toHaveLength(count + 1);
  expect(memoryBlock(w.runs[count]!)).toBeUndefined();
  expect(store.listConversationMessages()).toHaveLength(beforeMessages);
  expect(store.memory().list()).toHaveLength(beforeMemory);
  expect(view.request.source).toMatchObject({ provider: 'routine' });
});

test("memory goes into suffix instructionBlocks; the original instructions stay prefix blocks, in order", async () => {
  const w = await world(true);
  await w.settle((await w.ask(A, w.agent1, ASK)).request.requestId, A);
  await w.settle((await w.ask(A, w.agent1, "杭州的发布流水线用的什么部署方式？")).request.requestId, A);
  const run = w.runs[1]!;
  const blocks = run.instructionBlocks as Array<{ name: string; text: string; stability: string }>;
  expect(Array.isArray(blocks)).toBe(true);
  expect(run.instructions).toEqual(blocks.map(block => block.text));
  const memory = blocks.filter(block => block.name.startsWith("memory_"));
  expect(memory.length).toBeGreaterThan(0);
  expect(memory.every(block => block.stability === "suffix" && block.text.startsWith(block.name.toUpperCase()))).toBe(true);
  expect(memory.map(block => block.name)).toContain("memory_retrieval");
  const rest = blocks.filter(block => !block.name.startsWith("memory_"));
  expect(rest.every(block => block.stability === "prefix")).toBe(true);
  // Memory blocks come after every prefix block.
  expect(blocks.slice(0, rest.length).map(block => block.name)).toEqual(rest.map(block => block.name));
  // No memory: the first run carries no memory blocks.
  expect((w.runs[0]!.instructionBlocks ?? []).some((block: { name: string }) => block.name.startsWith("memory_"))).toBe(false);
});

// ---- P1-1 / P1-5: atomic facts, sensitive entries ----
import { planForegroundMemory } from "../src/knowledge/memory-profile.ts";
import type { FactExtractorPort } from "../src/knowledge/fact-extractor.ts";

const STATEMENT = "用户杭州的发布流水线使用蓝绿部署";
const extractorReturning = (body: string | Error, seen: Array<Record<string, unknown>> = []): FactExtractorPort => ({
  complete: async input => { seen.push(input as never); if (body instanceof Error) throw body; return body; },
});

test("with an extractor the facts are recorded with fact_type, the transcript chunk is not, and the next task injects the fact", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const json = JSON.stringify({ facts: [{ type: "fact", statement: STATEMENT, subject: "发布", confidence: 0.9 }] });
  const w = await world(true, { factExtractor: extractorReturning(json, seen), memoryModelFor: () => "fixture.model" });
  const first = await w.ask(A, w.agent1, ASK);
  const store = w.manager.open({ accountId: A, agentId: w.agent1.agentId });
  await until(() => store.memory().list().length > 0);
  const steps = await w.settle(first.request.requestId, A);
  const entries = store.memory().list();
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({ origin: "extractor", factType: "fact", subject: "发布", confidence: 0.9, status: "active", tier: "observation", sensitive: false });
  expect(seen[0]).toMatchObject({ modelId: "fixture.model", ownerAccountId: A });
  expect(steps).toContain("memory.extract.recorded");
  expect(steps).not.toContain(STATEMENT);

  const second = await w.ask(A, w.agent1, "杭州的发布流水线用的什么部署方式？");
  await w.settle(second.request.requestId, A);
  expect(memoryBlock(w.runs[1]!)).toContain(STATEMENT);
});

test("an extractor that throws falls back to the transcript chunk as an episode and traces memory.extract.failed", async () => {
  const w = await world(true, { factExtractor: extractorReturning(new Error("boom")) });
  const first = await w.ask(A, w.agent1, ASK);
  const store = w.manager.open({ accountId: A, agentId: w.agent1.agentId });
  await until(() => store.memory().list().length > 0);
  const steps = await w.settle(first.request.requestId, A);
  expect(store.memory().list()[0]).toMatchObject({ factType: "episode", origin: "qa_accumulator" });
  expect(steps).toContain("memory.extract.failed");
});

test("a sensitive fact is stored flagged and injected in the owner's own run, but dropped when allowSensitive is false", async () => {
  const sensitive = "用户的家庭住址在杭州西湖区";
  const json = JSON.stringify({ facts: [{ type: "fact", statement: sensitive, confidence: 0.8 }, { type: "fact", statement: "用户的 token=sk-abcdefghijklmnopqrstuvwx1234", confidence: 0.9 }] });
  const w = await world(true, { factExtractor: extractorReturning(json) });
  const first = await w.ask(A, w.agent1, ASK);
  const store = w.manager.open({ accountId: A, agentId: w.agent1.agentId });
  await until(() => store.memory().list().length > 0);
  await w.settle(first.request.requestId, A);
  const entries = store.memory().list();
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({ sensitive: true, status: "active" });
  const now = Date.now();
  const visible = store.memory().listVisible(now, ["active"]);
  const dropped = planForegroundMemory({ entries: visible, retrieval: visible, senderId: A, now });
  expect(dropped.selection).toHaveLength(0);
  expect(planForegroundMemory({ entries: visible, retrieval: visible, senderId: A, now, allowSensitive: true }).selection.length).toBeGreaterThan(0);
  const second = await w.ask(A, w.agent1, "我的家庭住址在杭州哪里？");
  await w.settle(second.request.requestId, A);
  expect(memoryBlock(w.runs[1]!) ?? "").toContain(sensitive);
});

const PERSON_FACT = "用户希望被称呼为小罗";
const personJson = JSON.stringify({ facts: [{ type: "preference", statement: PERSON_FACT, confidence: 0.9 }, { type: "procedure", statement: "用户发布前总是先跑冒烟脚本 smoke-all", confidence: 0.8 }] });

test("P2-3: a preference learned under Agent 1 goes to the person store and is injected into Agent 2's run, not another account's", async () => {
  const w = await world(true, { factExtractor: extractorReturning(personJson) });
  const first = await w.ask(A, w.agent1, ASK);
  const agentStore = w.manager.open({ accountId: A, agentId: w.agent1.agentId });
  await until(() => agentStore.memory().list().length > 0 && w.manager.hasPerson(A));
  await w.settle(first.request.requestId, A);
  expect(w.manager.openPerson(A).memory().list().map(e => e.content)).toEqual([PERSON_FACT]);
  expect(agentStore.memory().list().map(e => e.content)).toEqual(["用户发布前总是先跑冒烟脚本 smoke-all"]);

  const other = await w.ask(A, w.agent2, "你好，今天有什么安排");
  const steps = await w.settle(other.request.requestId, A);
  const block = memoryBlock(w.runs[1]!)!;
  expect(block).toContain("MEMORY_PERSON");
  expect(block).toContain(PERSON_FACT);
  expect(block).not.toContain("smoke-all");
  expect(steps).toContain("memory.personal.injected");
  expect(steps).not.toContain(PERSON_FACT);
  expect(w.runs[1]!.instructionBlocks.some((b: any) => b.name === "memory_person" && b.stability === "suffix")).toBe(true);

  const stranger = await w.ask(B, w.agent2, "你好，今天有什么安排");
  await w.settle(stranger.request.requestId, B);
  expect(memoryBlock(w.runs[2]!) ?? "").not.toContain(PERSON_FACT);
});

test("P2-3: a group-sourced task never receives the person layer, and a forget there removes it from the next run", async () => {
  const w = await world(true, { factExtractor: extractorReturning(personJson) });
  const first = await w.ask(A, w.agent1, ASK);
  await until(() => w.manager.hasPerson(A));
  await w.settle(first.request.requestId, A);
  const group = await w.ask(A, w.agent2, "你好，今天有什么安排", {
    installation: { installationId: "inst-1", hostAccountId: "platform" },
    requester: { kind: "account", accountId: A },
    source: { provider: "dingtalk", connectionScope: "dingtalk:app:corp", conversationId: "g1", messageId: randomUUID() },
  });
  await w.settle(group.request.requestId, A);
  expect(memoryBlock(w.runs[1]!)).toBeUndefined();

  const id = w.manager.openPerson(A).memory().list()[0]!.candidateId;
  w.service.personalMemoryService()!.forget({ accountId: A, agentId: w.agent1.agentId }, id);
  const after = await w.ask(A, w.agent2, "你好，今天有什么安排");
  await w.settle(after.request.requestId, A);
  expect(memoryBlock(w.runs[2]!) ?? "").not.toContain(PERSON_FACT);
});

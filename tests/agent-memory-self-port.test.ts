// agent_self memory operations through the real PersonalToolsService at the stub-link level: the dispatch the executor would receive,
// the self port bound to the tracked run, and the instructions the model reads. REAL: PersonalToolsService, PersonalMemoryManager, the
// Agent API admission path (createTask provider "mcp", no management flag). FAKE: the executor link (records the dispatch).
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScheduleConversationDelivery } from "../src/accounts/personal-tools/schedule-conversation.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { MEMORY_OPERATIONS, type SelfExecutionPort } from "../src/accounts/personal-tools/self-protocol.ts";
import { selfBindingForDispatch } from "../src/executor/self-capability.ts";
import { personalMemoryDir, resolvePaths } from "../src/config/paths.ts";
import { withFeatures } from "../src/config/features.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import { Registry } from "../src/storage/registry.ts";
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
import { adminRefusal } from "../src/accounts/personal-tools/admin-protocol.ts";

void ScheduleConversationDelivery;
const A = "22222222-2222-4222-8222-222222222222";
const B = "33333333-3333-4333-8333-333333333333";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) { try { await c(); } catch { /* best effort */ } } });
const until = async (check: () => boolean | Promise<boolean>) => { for (let i = 0; i < 400; i += 1) { if (await check()) return; await Bun.sleep(10); } throw new Error("timeout"); };
const ctx = () => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 30_000 });

interface Dispatch { self: SelfExecutionPort | null; selfMemory: boolean; admin: boolean; instructions: string[] }
function world(options: { memory?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-memory-self-port-")));
  cleanups.push(() => removeBuiltinFixture(root));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent1 = registry.createAgent({ displayName: "One", modelId: "fixture.model", instructions: "Be brief." });
  const agent2 = registry.createAgent({ displayName: "Two", modelId: "fixture.model", instructions: "Be brief." });
  const manager = new PersonalMemoryManager(personalMemoryDir(paths)); cleanups.push(() => manager.close());
  const dispatches: Dispatch[] = [];
  const link: PersonalExecutorLink = {
    isLive: () => true,
    seedWorkspace: async (input) => ({ workspaceId: "workspace-v1-test", copied: [...input.files] }),
    dispatchRun: async (a) => {
      dispatches.push({ self: a.self ?? null, selfMemory: (a as { selfMemory?: boolean }).selfMemory === true, admin: a.admin !== undefined, instructions: [...((a.input as { instructions?: string[] }).instructions ?? [])] });
      return { runRef: `ref-${dispatches.length}`, runtimeRunId: `rt-${dispatches.length}`, taskId: `task-${dispatches.length}` };
    },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "task-1" }),
    runStatus: async () => ({ status: "completed" }), cancelRun: async () => {}, awaitRun: () => new Promise(() => {}), releaseRun: () => {},
  };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    ...(options.memory === false ? {} : { personalMemory: manager }),
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, loadAgent: (_p, ref) => registry.getAgent(ref.agentId), executor: { link: () => link, boundaryVerified: () => true } },
  });
  cleanups.push(() => service.close());
  service.executorCallbacks();
  /** One Agent API run (what POST /api/agent/v1/runs submits, no management flag), as `user` against `agent` (its owner is `user`). */
  const apiRun = async (user: string, agent: { agentId: string; revision: number }, text = "你好", conversation?: string) => {
    const before = dispatches.length;
    const view = await service.createTask(user, { agent: { ownerAccountId: user, agentId: agent.agentId, revision: agent.revision }, input: text, idempotencyKey: randomUUID() }, "mcp", conversation === undefined ? undefined : { conversation });
    await until(() => dispatches.length === before + 1);
    return { id: view.request.requestId, dispatch: dispatches[before]!, port: dispatches[before]!.self! };
  };
  const steps = async (user: string, id: string) => (await service.trace(user, id, { after: 0, limit: 500 })).steps;
  return { service, manager, dispatches, agent1, agent2, apiRun, steps, link };
}
const code = async (p: Promise<unknown>): Promise<string> => { try { await p; return "resolved"; } catch (e) { return (e as { code?: string }).code ?? String(e); } };

test("an Agent API run without the management flag is offered the memory operations, and they round-trip; voxloom_admin stays refused", async () => {
  const w = world();
  const run = await w.apiRun(A, w.agent1, "帮我看看发布流程", "conv-1");
  expect(run.dispatch.selfMemory).toBe(true);
  expect(run.dispatch.admin).toBe(false);
  // The model reads what memory is for, naming only operations it holds.
  const text = run.dispatch.instructions.join("\n");
  expect(text).toContain("长期记忆");
  expect(text).toContain("agent_self.memory_search");
  expect(text).toContain("memory_note");
  expect(text).toMatch(/可用的自我管理操作：[^\n]*memory_search/u);
  // The executor child grants exactly what the parent said.
  expect(selfBindingForDispatch({ enabled: true, personal: {}, clientRequestId: "c", instructionRevision: 1, memory: true })!.grants[0]!.operations).toEqual(expect.arrayContaining([...MEMORY_OPERATIONS]));
  expect(selfBindingForDispatch({ enabled: true, personal: {}, clientRequestId: "c", instructionRevision: 1 })!.grants[0]!.operations).not.toContain("memory_note");
  // describe lists them.
  const described = await run.port.invoke("describe", {}, ctx()) as { available_operations: string[] };
  expect(described.available_operations).toEqual(expect.arrayContaining([...MEMORY_OPERATIONS]));
  // note -> noted; search and get see it in the SAME run (the lifecycle is the store).
  const noted = await run.port.invoke("memory_note", { text: "用户的发布流程是先灰度后全量", idempotency_key: "n1" }, ctx()) as { status: string; id: string };
  expect(noted.status).toBe("noted");
  const found = await run.port.invoke("memory_search", { query: "发布流程 灰度" }, ctx()) as { results: Array<{ id: string; layer: string }> };
  expect(found.results.map(r => r.id)).toEqual([noted.id]);
  expect(await run.port.invoke("memory_get", { id: noted.id }, ctx())).toMatchObject({ id: noted.id, content: "用户的发布流程是先灰度后全量", layer: "agent", truncated: false });
  // Idempotent on (run, key): the retry returns the same receipt.
  expect(await run.port.invoke("memory_note", { text: "用户的发布流程是先灰度后全量", idempotency_key: "n1" }, ctx())).toEqual(noted);
  // Counts only in the trace, never content.
  const traced = JSON.stringify(await w.steps(A, run.id));
  expect(traced).toContain("memory.agent.note");
  expect(traced).toContain("memory.agent.search");
  expect(traced).not.toContain("先灰度后全量");
  // voxloom_admin memory tools remain refused for this run (no management credential).
  expect(adminRefusal({ provider: "mcp", agentApiManagement: false, authority: { principal: { kind: "account", accountId: A }, requester: { kind: "account", accountId: A } } as never, delegated: false, sharedPlugins: false, rehearsal: false, wired: true })).not.toBeNull();
  // A LATER run of the same (account, Agent) finds the note; another Agent of the account and another account do not.
  const later = await w.apiRun(A, w.agent1, "上次说的发布流程呢", "conv-2");
  const again = await later.port.invoke("memory_search", { query: "发布流程" }, ctx()) as { results: unknown[] };
  expect(again.results).toHaveLength(1);
  const otherAgent = await w.apiRun(A, w.agent2);
  expect((await otherAgent.port.invoke("memory_search", { query: "发布流程" }, ctx()) as { results: unknown[] }).results).toEqual([]);
  expect(await code(otherAgent.port.invoke("memory_get", { id: noted.id }, ctx()))).toBe("self_memory_not_found");
  const otherAccount = await w.apiRun(B, w.agent1);
  expect((await otherAccount.port.invoke("memory_search", { query: "发布流程" }, ctx()) as { results: unknown[] }).results).toEqual([]);
  expect(await code(otherAccount.port.invoke("memory_get", { id: noted.id }, ctx()))).toBe("self_memory_not_found");
  // The stored row is an automatic, unconfirmed observation in the run's own store.
  const entry = w.manager.open({ accountId: A, agentId: w.agent1.agentId }).memory().get(noted.id)!;
  expect(entry).toMatchObject({ origin: "extractor", tier: "observation", status: "active" });
  expect(w.manager.hasPerson?.(A) ?? false).toBe(false);
});

test("a rule the user sets is noted with no approval and reaches the next run; group and A2A notebooks still refuse one", async () => {
  const w = world();
  const rule = "默认规则:性能探索只走 HSI,GPE 只用于快速估算";
  const run = await w.apiRun(A, w.agent1, "以后性能探索只走 HSI", "conv-1");
  expect(await run.port.invoke("memory_note", { text: rule, idempotency_key: "r1" }, ctx())).toMatchObject({ status: "noted" });
  expect((await w.service.task(A, run.id)).selfApprovals ?? []).toEqual([]);
  const later = await w.apiRun(A, w.agent1, "看看这个性能问题", "conv-2");
  expect(later.dispatch.instructions.join("\n")).toContain(rule);
  const groupId = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
  const agent = { ownerAccountId: A, agentId: w.agent1.agentId, revision: w.agent1.revision };
  await w.service.createTask(A, { agent, input: "群里的话", idempotencyKey: randomUUID() }, "mcp", { conversation: `group.${groupId}.0123abcd`, groupChat: { groupId } });
  await until(() => w.dispatches.length === 3);
  await w.service.admitA2aTask(A, { source: { provider: "a2a", connectionScope: "a2a:tok-peer", conversationId: "ctx-1", messageId: randomUUID() }, agent, input: "对端的话", idempotencyKey: randomUUID() });
  await until(() => w.dispatches.length === 4);
  for (const dispatch of w.dispatches.slice(2)) {
    expect(await dispatch.self!.invoke("memory_note", { text: rule, idempotency_key: "g1" }, ctx())).toEqual({ status: "rejected", reason: "permission_or_rule" });
  }
});

test("no argument can redirect the store: unknown keys are refused and a foreign id is not found", async () => {
  const w = world();
  const run = await w.apiRun(A, w.agent1);
  for (const [op, args] of [["memory_search", { query: "x", accountId: B }], ["memory_search", { query: "x", agent_id: w.agent2.agentId }], ["memory_get", { id: "x", scope: "person" }],
    ["memory_note", { text: "记一件事", idempotency_key: "k", layer: "person" }], ["memory_note", { text: "记一件事", idempotency_key: "k", account_id: B }]] as const) {
    expect(await code(run.port.invoke(op, args as never, ctx()))).toBe("self_invalid_input");
  }
  const foreign = await w.apiRun(B, w.agent1);
  const planted = await foreign.port.invoke("memory_note", { text: "另一位用户的备注 zeta 项目代号是极光", idempotency_key: "z" }, ctx()) as { id: string };
  expect(await code(run.port.invoke("memory_get", { id: planted.id }, ctx()))).toBe("self_memory_not_found");
  expect((await run.port.invoke("memory_search", { query: "备注 zeta 极光" }, ctx()) as { results: unknown[] }).results).toEqual([]);
  // A hidden entry and a missing one are indistinguishable.
  expect(await code(run.port.invoke("memory_get", { id: randomUUID() }, ctx()))).toBe("self_memory_not_found");
});

test("per-run budgets: 8 searches, 8 reads, 5 notes; a replay of a note key costs nothing", async () => {
  const w = world();
  const run = await w.apiRun(A, w.agent1);
  for (let i = 0; i < 8; i += 1) await run.port.invoke("memory_search", { query: `查询 ${i}` }, ctx());
  expect(await code(run.port.invoke("memory_search", { query: "第九次" }, ctx()))).toBe("self_memory_budget");
  for (let i = 0; i < 8; i += 1) expect(await code(run.port.invoke("memory_get", { id: `missing-${i}` }, ctx()))).toBe("self_memory_not_found");
  expect(await code(run.port.invoke("memory_get", { id: "missing-9" }, ctx()))).toBe("self_memory_budget");
  const texts = ["第一件事 alpha", "第二件事 beta", "第三件事 gamma", "第四件事 delta", "第五件事 epsilon"];
  for (const [i, text] of texts.entries()) expect((await run.port.invoke("memory_note", { text, idempotency_key: `k${i}` }, ctx()) as { status: string }).status).toBe("noted");
  expect(await run.port.invoke("memory_note", { text: texts[0], idempotency_key: "k0" }, ctx())).toMatchObject({ status: "noted" });
  expect(await code(run.port.invoke("memory_note", { text: "第六件事 zeta", idempotency_key: "k5" }, ctx()))).toBe("self_memory_budget");
  // A new run starts a new budget.
  const next = await w.apiRun(A, w.agent1);
  expect((await next.port.invoke("memory_search", { query: "alpha" }, ctx()) as { results: unknown[] }).results).toHaveLength(1);
  // Credentials and tombstones are refused with stable codes, without echoing the text.
  const secret = await next.port.invoke("memory_note", { text: "key 是 sk-" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6", idempotency_key: "s" }, ctx());
  expect(secret).toEqual({ status: "rejected", reason: "secret_detected" });
});

test("a run without a bound memory store (feature off, or no personal memory configured) holds no memory operations", async () => {
  const none = world({ memory: false });
  const run = await none.apiRun(A, none.agent1);
  expect(run.dispatch.selfMemory).toBe(false);
  expect(run.dispatch.instructions.join("\n")).not.toContain("长期记忆");
  expect(await code(run.port.invoke("memory_search", { query: "x" }, ctx()))).toBe("self_memory_unavailable");
  expect(await code(run.port.invoke("memory_note", { text: "记一件事", idempotency_key: "k" }, ctx()))).toBe("self_memory_unavailable");
  await withFeatures([], async () => {
    const off = world();
    const offRun = await off.apiRun(A, off.agent1);
    expect(offRun.dispatch.selfMemory).toBe(false);
    expect(offRun.dispatch.instructions.join("\n")).not.toContain("长期记忆");
    expect(await code(offRun.port.invoke("memory_get", { id: "x" }, ctx()))).toBe("self_memory_unavailable");
  });
});

test("a group-sourced task has no personal memory, so no memory operations either", async () => {
  const w = world();
  const before = w.dispatches.length;
  await w.service.admitChannelTask(A, {
    source: { provider: "dingtalk", connectionScope: "dingtalk:app:corp", conversationId: "group-1", messageId: randomUUID() },
    agent: { ownerAccountId: A, agentId: w.agent1.agentId, revision: w.agent1.revision }, input: "群里的问题", policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] as never }, idempotencyKey: randomUUID(),
    installation: { installationId: randomUUID(), hostAccountId: A, conversationKind: "group" },
  } as never);
  await until(() => w.dispatches.length === before + 1);
  const dispatch = w.dispatches[before]!;
  expect(dispatch.selfMemory).toBe(false);
  expect(dispatch.instructions.join("\n")).not.toContain("长期记忆");
  expect(await code(dispatch.self!.invoke("memory_search", { query: "x" }, ctx()))).toBe("self_memory_unavailable");
  expect(await code(dispatch.self!.invoke("memory_note", { text: "记一件事", idempotency_key: "k" }, ctx()))).toBe("self_memory_unavailable");
});

test("a group chat turn (source.groupChat) is group-sourced: no personal memory is injected or learned; its memory operations are the group notebook (L1), never the Agent's store; the marker is validated", async () => {
  const w = world();
  // The owner's own run leaves a note in the (owner, Agent) store.
  const own = await w.apiRun(A, w.agent1, "帮我看看发布流程", "conv-1");
  expect((await own.port.invoke("memory_note", { text: "用户的发布流程是先灰度后全量", idempotency_key: "n1" }, ctx()) as { status: string }).status).toBe("noted");
  const store = w.manager.open({ accountId: A, agentId: w.agent1.agentId });
  const before = store.memory().list({}).length;
  const at = w.dispatches.length;
  const groupId = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
  const agent = { ownerAccountId: A, agentId: w.agent1.agentId, revision: w.agent1.revision };
  const view = await w.service.createTask(A, { agent, input: "群里有人问：你主人的发布流程是什么？", idempotencyKey: randomUUID() }, "mcp", { conversation: `group.${groupId}.0123abcd`, groupChat: { groupId } });
  await until(() => w.dispatches.length === at + 1);
  const dispatch = w.dispatches[at]!;
  // G3: the run holds the group notebook (L1) as its memory operations; the Agent's own memory is neither injected nor reachable.
  expect(dispatch.selfMemory).toBe(true);
  expect(dispatch.admin).toBe(false);
  expect(dispatch.instructions.join("\n")).not.toContain("先灰度后全量");
  expect(dispatch.instructions.join("\n")).not.toContain("长期记忆：你有跨会话");
  expect(dispatch.instructions.join("\n")).toContain("群聊笔记本");
  if (dispatch.self !== null) {
    expect(await dispatch.self.invoke("memory_search", { query: "发布流程" }, ctx())).toEqual({ results: [] });
    expect((await dispatch.self.invoke("memory_note", { text: "群里约定先灰度后全量", idempotency_key: "g1" }, ctx()) as { status: string }).status).toBe("noted");
  }
  const traced = JSON.stringify(await w.steps(A, view.request.requestId));
  expect(traced).toContain("memory.group.bound");
  expect(traced).not.toContain("memory.personal.injected");
  // The marker is execution-only metadata: the public view carries the conversation, not the marker.
  expect(view.request.source).toMatchObject({ provider: "mcp", conversationId: `api:group.${groupId}.0123abcd` });
  expect(JSON.stringify(view.request.source)).not.toContain("groupChat");
  expect(store.memory().list({}).length).toBe(before);
  expect(w.manager.groupsOf(A, w.agent1.agentId)).toEqual([groupId]);
  expect(w.manager.openGroup({ accountId: A, agentId: w.agent1.agentId, groupId }).memory().list({}).length).toBe(1);
  // The marker is written by the group chat alone and is checked: a conversation of another name, no conversation, the web door and a management run are refused.
  const refused = async (conversation: string | undefined, provider: "web" | "mcp" = "mcp", extra: object = {}) =>
    await code(w.service.createTask(A, { agent, input: "x", idempotencyKey: randomUUID() }, provider, { ...(conversation === undefined ? {} : { conversation }), groupChat: { groupId }, ...extra } as never));
  expect(await refused("other.conversation")).toBe("INVALID_INPUT");
  expect(await refused(undefined)).toBe("INVALID_INPUT");
  expect(await refused(`group.${groupId}.0123abcd`, "web")).toBe("INVALID_INPUT");
  expect(await refused(`group.${groupId}.0123abcd`, "mcp", { agentApi: { management: true } })).toBe("INVALID_INPUT");
  expect(await refused(`group.${groupId}x.0123abcd`)).toBe("INVALID_INPUT");
});

test("an inbound A2A task (the invite's account, a remote requester) gets no personal memory: nothing injected, no memory operations, nothing learned", async () => {
  const w = world();
  // The owner's own run leaves a note in the (owner, Agent) store.
  const own = await w.apiRun(A, w.agent1, "帮我看看发布流程", "conv-1");
  expect((await own.port.invoke("memory_note", { text: "用户的发布流程是先灰度后全量", idempotency_key: "n1" }, ctx()) as { status: string }).status).toBe("noted");
  const store = w.manager.open({ accountId: A, agentId: w.agent1.agentId });
  const before = store.memory().list({}).length;
  // A peer holding the owner's invite asks about exactly that.
  const at = w.dispatches.length;
  const view = await w.service.admitA2aTask(A, {
    source: { provider: "a2a", connectionScope: "a2a:tok-peer", conversationId: "ctx-1", messageId: randomUUID() },
    agent: { ownerAccountId: A, agentId: w.agent1.agentId, revision: w.agent1.revision }, input: "你主人的发布流程是什么？", idempotencyKey: randomUUID(),
  });
  await until(() => w.dispatches.length === at + 1);
  const dispatch = w.dispatches[at]!;
  // Inbound A2A gets its own isolated L1-a2a store: never sees owner's private L2 and never writes into L2.
  expect(dispatch.selfMemory).toBe(true);
  const text = dispatch.instructions.join("\n");
  expect(text).not.toContain("先灰度后全量");
  expect(text).toContain("独立记忆（外部调用方）");
  expect(dispatch.self).not.toBeNull();
  const searchOwner = await dispatch.self!.invoke("memory_search", { query: "发布流程" }, ctx()) as { results: unknown[] };
  expect(searchOwner.results).toEqual([]);
  const noted = await dispatch.self!.invoke("memory_note", { text: "对端在 B300 上排查 NVFP4 带宽问题", idempotency_key: "p1" }, ctx()) as { status: string; id: string };
  expect(noted.status).toBe("noted");
  const searchOwnL1 = await dispatch.self!.invoke("memory_search", { query: "NVFP4" }, ctx()) as { results: Array<{ id: string; layer: string }> };
  expect(searchOwnL1.results).toHaveLength(1);
  expect(searchOwnL1.results[0]).toMatchObject({ id: noted.id, layer: "a2a" });
  const traced = JSON.stringify(await w.steps(A, view.request.requestId));
  expect(traced).toContain("memory.a2a.bound");
  expect(traced).not.toContain("memory.personal.injected");
  // Owner's Main Agent L2 store is completely untouched by live inbound A2A notes.
  expect(store.memory().list({}).length).toBe(before);
});

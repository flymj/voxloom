import { preparePluginResources } from "../src/executor/plugin-resources.ts";
// R6-3: a group that shares plugins. A member's message runs as the member (their own task); a plugin action the member cannot run with
// their own connection is executed under the share source's connection when the share's confirmed level covers it, and the result returns to
// the member's run. REAL: PersonalToolsService + PersonalControlStore + the parent port + Registry installation re-check + plugin_audit.
// Only the provider driver is a recording double (see tests/helpers/shared-plugin-world.ts); the legacy "run the whole task as the source
// account" path (#handleShared / delegatedPolicy / capabilitySource) no longer exists.
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HIGH_LEVEL_ACTIONS } from "../src/accounts/personal-tools/control-validation.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { ScheduleConversationDelivery } from "../src/accounts/personal-tools/schedule-conversation.ts";
import { ChannelTaskCoordinator } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { setLogWriterForTest } from "../src/observability/logger.ts";
import { writeSettings } from "../src/config/settings.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { PluginRegistry } from "../src/plugins/registry.ts";
import { Registry } from "../src/storage/registry.ts";
import { createPersonalSharedPlugins } from "../src/accounts/personal-tools/shared-plugin-layer.ts";
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
import { writePluginPackage } from "./helpers/plugin-package.ts";
import { MEMBER, OTHER, READ_ACTION, SOURCE, WRITE_ACTION, sharedPluginWorld, type SharedPluginWorld } from "./helpers/shared-plugin-world.ts";

const U1 = "22222222-2222-4222-8222-222222222222";
const delegation = (over: Partial<import("../src/accounts/personal-tools/team-snapshot.ts").TaskDelegation> = {}): import("../src/accounts/personal-tools/team-snapshot.ts").TaskDelegation => ({ kind: "account_share", installationId: "wbshare:inst-1", pluginIds: ["example"], requester: { subjectKind: "account", subjectId: U1, displayName: "Ada" }, ...over });
const X = "11111111-1111-4111-8111-111111111111";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { HIGH_LEVEL_ACTIONS.clear(); for (const cleanup of cleanups.splice(0).reverse()) { try { await cleanup(); } catch { /* best effort */ } } });
const until = async (check: () => boolean | Promise<boolean>) => { for (let i = 0; i < 400; i += 1) { if (await check()) return; await Bun.sleep(10); } throw new Error("timeout"); };

type Dispatch = Parameters<PersonalExecutorLink["dispatchRun"]>[0];

/** A world with account X (plugins `example` and `other` installed), an Agent owned by X with MCP and knowledge configured, and a recording executor. */
async function world(options: { agentOwner?: string; basicWeb?: boolean; shareLive?: () => boolean; privateMcp?: boolean; ready?: () => Promise<boolean>;
  choices?: (request: { source: { conversationId: string } }) => { knowledge: boolean; readTools: boolean }; mcpLease?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "account-share-run-")));
  cleanups.push(() => removeBuiltinFixture(root));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief.", mcpServers: ["notes"], knowloomKbs: ["kb-1"] });
  const owner = options.agentOwner ?? X;

  // Plugins are installed for X before the service opens the same control store.
  const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
  const plugins = new PluginRegistry(store.plugins());
  for (const id of ["example", "other"]) {
    const pkg = await plugins.installDirectory(writePluginPackage(root, { id }));
    await plugins.activate(pkg.ref, 0);
    store.installations().setInstalled(X, id, { installed: true, expectedRevision: 0, idempotencyKey: `install-${id}` });
  }
  store.close();

  const dispatches: Dispatch[] = [];
  const state = { await: Promise.withResolvers<{ status: string; waitingStatus?: string; resultText?: string }>(), cancelled: 0, resumes: [] as string[], bindings: [] as Promise<string>[] };
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async (args) => {
      dispatches.push(args);
      // The parent only learns the run once the executor binds it.
      if (args.personal) state.bindings.push(args.personal.bind({ runtimeRunId: `rt-${dispatches.length}`, executionRunId: `task-${dispatches.length}` }));
      return { runRef: `ref-${dispatches.length}`, runtimeRunId: `rt-${dispatches.length}`, taskId: `task-${dispatches.length}` };
    },
    resumeRun: async (_ref, wire) => { state.resumes.push(JSON.stringify(wire)); return { runtimeRunId: "rt-1", taskId: "task-1" }; },
    runStatus: async () => ({ status: "completed" }),
    cancelRun: async () => { state.cancelled += 1; },
    awaitRun: () => state.await.promise,
    releaseRun: () => {},
  };
  const calls = { knowledge: 0, knowledgeSources: [] as unknown[], knowledgeInputs: [] as Array<Record<string, any>>, mcp: 0, machines: 0, mcpIds: [] as string[][], mcpInputs: [] as Array<Record<string, any>> };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    ...(options.shareLive === undefined ? {} : { isWorkbenchShareLive: options.shareLive }),
    ...(options.choices === undefined ? {} : { workbenchShareChoices: (request: { source: { conversationId: string } }) => options.choices!(request) }),
    ownerDisplayName: id => id === X ? "Xavier" : null,
    sharedPlugins: createPersonalSharedPlugins({installation: (_host,id) => registry.getInstallation(id),accountEnabled:()=>true,record:()=>{}}),
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    machines: () => { calls.machines += 1; return { invoke: async () => ({}) } as never; },
    agentCalls: { callableAgents: () => [] },
    execution: {
      paths, loadAgent: (_p, ref) => registry.getAgent(ref.agentId),
      executor: { link: () => link, boundaryVerified: options.ready ?? (() => true) },
      knowledge: async input => { calls.knowledge += 1; calls.knowledgeSources.push(input.source); calls.knowledgeInputs.push(input as never); return { grant: { kbIds: ["kb-1"] }, close: async () => {} } as never; },
      mcp: { supportsWebAccess: options.basicWeb === true, prepare: async (input: {serverIds: readonly string[]}) => { calls.mcp += 1; calls.mcpIds.push([...input.serverIds]); calls.mcpInputs.push(input as never); return options.mcpLease === true ? { grant: { url: "http://127.0.0.1:9/mcp", token: "t".repeat(43), servers: [{ serverId: "notes", label: "Notes", readOnly: true }] }, close: async () => {} } as never : null; }, list: () => options.privateMcp ? [{ serverId: "private-owner-mcp", label: "Owner private service", readOnly: true }] : [], tools: async () => ({ ok: false, reason: "failed" }), close: async () => {} } as never,
    },
  });
  cleanups.push(() => service.close());
  service.executorCallbacks();
  // The ordinary (control) channel run marks its reply private before attaching MCP or knowledge.
  service.setChannelPublisher({ protectKnowledge: () => {} } as never);
  return { root, registry, agent, owner, service, link, dispatches, state, calls };
}
type World = Awaited<ReturnType<typeof world>>;
const ALL_ACTIONS = ["a1.ci.run.get", "a1.workitem.get", "acode.project.get", "dws.doc.fetch", "dws.doc.search", "dws.todo.self.create"] as never;
const admit = (w: World, extra: { messageId?: string; installation?: { installationId: string; hostAccountId: string }; requester?: {kind:"channel_member";accountId:string;sender:{clientId:string;corpId:string;subjectKind:"staff";subjectId:string;displayName:string}} } = {}) => w.service.admitChannelTask(X, {
  source: { provider: "dingtalk", connectionScope: "dingtalk:app:corp", conversationId: "g1", messageId: extra.messageId ?? randomUUID() },
  agent: { ownerAccountId: w.owner, agentId: w.agent.agentId, revision: w.agent.revision },
  input: "do the thing", policy: { revision: 1, catalogRevision: 1, actionIds: ALL_ACTIONS }, idempotencyKey: randomUUID(),
  ...(extra.installation === undefined ? {} : { installation: extra.installation }),
  ...(extra.requester === undefined ? {} : { requester: extra.requester }),
});
const waitDispatch = async (w: World, count: number) => { await until(() => w.dispatches.length >= count); return w.dispatches[count - 1]!; };

test.each([1, 2])('executor readiness gate %s preserves scheduled source authority', async gateNumber => {
 for (const change of ['withdraw', 'replace', 'disable-direct'] as const) {
  const entered = Promise.withResolvers<void>(), ready = Promise.withResolvers<boolean>();
  let gates = 0;
  const w = await world({ agentOwner: PLATFORM_OWNER_ACCOUNT_ID, ready: async () => { if (++gates !== gateNumber) return true; entered.resolve(); return ready.promise; } });
  const kind = change === 'disable-direct' ? 'direct' : 'group';
  w.registry.createConnection({ connectionId: 'source-bot', displayName: 'Bot', clientId: 'app', robotCode: 'robot', secretRef: 'unused', secretGeneration: 1 });
  w.registry.discover({ provider: 'dingtalk', connectionId: 'source-bot', conversationId: 'source-chat', conversationKind: kind, displayName: 'Source', seenAt: 1 });
  let installation = w.registry.bindGroup('source-bot', 'source-chat', w.agent.agentId, null);
  if (kind === 'group') installation = w.registry.setInstallationGroupSharing(installation.installationId, { mode: 'account', sourceAccountId: X, pluginIds: ['example'] }, installation.revision, 'operator');
  const ledger = ChannelTaskLedger.open(w.root); cleanups.push(() => ledger.close());
  const delivery = new ScheduleConversationDelivery({ ledger, store: w.service.schedules(), installation: (_host, id) => w.registry.getInstallation(id),
    connection: (_host, id) => w.registry.getConnection(id), resolveSender: () => ({ userId: X }) });
  const coordinator = new ChannelTaskCoordinator({ ledger, tasks: w.service, schedules: delivery, resolveSender: () => ({ userId: X }),
    admission: () => ({ allowed: true }), loadAgent: ref => w.registry.getAgent(ref.agentId), policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: ALL_ACTIONS }) });
  w.service.setScheduleConversations(delivery, (user, input) => delivery.admitOccurrence(user, input, id => coordinator.admitScheduleIntake(id)));
  const now = Date.now(), source = { kind: 'conversation' as const, provider: 'dingtalk' as const, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID,
    installationId: installation.installationId, connectionId: 'source-bot', connectionScope: 'dingtalk:app:corp', conversationId: 'source-chat', conversationKind: kind,
    recipient: { clientId: 'app', corpId: 'corp', subjectKind: 'staff' as const, subjectId: 'staff', displayName: 'Owner' }, agentId: w.agent.agentId, ownerAccountId: X,
    ...(kind === 'group' ? { executionBinding: { epoch: installation.bindingEpoch, mode: installation.groupShareMode, shareSourceAccountId: installation.shareSourceAccountId } } : {}) };
  const address = source;
  const plan = w.service.schedules().create({ userId: X, ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, agentId: w.agent.agentId, message: 'read report', schedule: { kind: 'interval', everySeconds: 900 }, executionSource: source,
    destination: { ...address, deliveryTarget: 'initiator', robotCode: 'robot', consent: { at: now, requestId: 'creator' } }, createdFromRequestId: 'creator', now });
  w.service.schedules().materializeDue(plan.nextRunAt!);
  const pending = w.service.admitScheduledTask(X, { scheduleId: plan.scheduleId, scheduledFor: plan.nextRunAt!, agent: { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, agentId: w.agent.agentId, revision: w.agent.revision }, input: plan.message });
  await entered.promise;
  if (change === 'disable-direct') w.registry.unbindInstallation(installation.installationId, installation.revision);
  else w.registry.setInstallationGroupSharing(installation.installationId, { mode: change === 'withdraw' ? 'none' : 'account', sourceAccountId: change === 'withdraw' ? null : U1, pluginIds: change === 'withdraw' ? [] : ['example'] }, installation.revision, 'operator');
  ready.resolve(true);
  const task = await pending;
  await until(async () => w.dispatches.length > 0 || ['failed', 'cancelled'].includes((await w.service.task(X, task.request.requestId)).status));
  expect(w.dispatches).toEqual([]);
  expect(w.calls.knowledge).toBe(0); expect(w.calls.mcp).toBe(0);
 }
});

test("scheduled executor workspace and knowledge scene survive a cross-Agent delivery edit", async () => {
  const w = await world({ agentOwner: PLATFORM_OWNER_ACCOUNT_ID });
  w.registry.createConnection({ connectionId: "source-bot", displayName: "Bot", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  for (const [id, kind] of [["original-chat", "direct"], ["delivery-group", "group"]] as const) {
    w.registry.discover({ provider: "dingtalk", connectionId: "source-bot", conversationId: id, conversationKind: kind, displayName: id, seenAt: 1 });
  }
  const source = w.registry.bindGroup("source-bot", "original-chat", w.agent.agentId, null);
  const other = w.registry.createAgent({ displayName: "Delivery Agent", modelId: "fixture.model" });
  const target = w.registry.bindGroup("source-bot", "delivery-group", other.agentId, null);
  const ledger = ChannelTaskLedger.open(w.root); cleanups.push(() => ledger.close());
  const delivery = new ScheduleConversationDelivery({ ledger, store: w.service.schedules(),
    installation: (_host, id) => w.registry.getInstallation(id), connection: (_host, id) => w.registry.getConnection(id), resolveSender: () => ({ userId: X }) });
  const coordinator = new ChannelTaskCoordinator({ ledger, tasks: w.service, schedules: delivery, resolveSender: () => ({ userId: X }),
    admission: () => ({ allowed: true }), loadAgent: ref => w.registry.getAgent(ref.agentId), policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: ALL_ACTIONS }) });
  w.service.setScheduleConversations(delivery, (user, input) => delivery.admitOccurrence(user, input, id => coordinator.admitScheduleIntake(id)));
  const now = Date.now(), recipient = { clientId: "app", corpId: "corp", subjectKind: "staff" as const, subjectId: "staff", displayName: "Owner" };
  const destination = { kind: "conversation" as const, provider: "dingtalk" as const, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID,
    installationId: source.installationId, connectionId: "source-bot", connectionScope: "dingtalk:app:corp", conversationId: "original-chat", conversationKind: "direct" as const,
    recipient, agentId: w.agent.agentId, ownerAccountId: X, consent: { at: now, requestId: "creating-request" } };
  const schedule = w.service.schedules().create({ userId: X, ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, agentId: w.agent.agentId, message: "daily report",
    schedule: { kind: "interval", everySeconds: 900 }, destination, createdFromRequestId: "creating-request", now });
  const execute = async (scheduledFor: number) => {
    w.service.schedules().materializeDue(scheduledFor);
    return await w.service.admitScheduledTask(X, { scheduleId: schedule.scheduleId, scheduledFor, agent: { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, agentId: w.agent.agentId, revision: w.agent.revision }, input: "daily report" });
  };
  const first = await execute(schedule.nextRunAt!), firstDispatch = await waitDispatch(w, 1);
  w.state.await.resolve({ status: "completed", resultText: "report" });
  await until(async () => (await w.service.task(X, first.request.requestId)).status === "completed");
  const changed = w.service.schedules().update(X, schedule.scheduleId, 1, { destination: { ...destination,
    installationId: target.installationId, conversationId: "delivery-group", conversationKind: "group", agentId: other.agentId,
    deliveryTarget: "initiator", robotCode: "robot", executionBinding: { epoch: target.bindingEpoch, mode: target.groupShareMode, shareSourceAccountId: target.shareSourceAccountId } } }, now + 1);
  const second = await execute(changed.nextRunAt!), secondDispatch = await waitDispatch(w, 2);
  expect(firstDispatch.workspace).toBeDefined();
  expect(secondDispatch.workspace).toEqual(firstDispatch.workspace);
  expect(second.request.source).toMatchObject({ conversationId: "original-chat" });
  expect(w.calls.knowledgeSources.at(-1)).toMatchObject({ conversationId: "original-chat", installation: { installationId: source.installationId, conversationKind: "direct" } });
  expect(second.request.agent.agentId).toBe(w.agent.agentId);
  expect(w.calls.knowledge).toBe(2);
  expect(ledger.findScheduleIntake(schedule.scheduleId, changed.nextRunAt!)?.agentId).toBe(w.agent.agentId);
});

describe("a delegated run through the service", () => {
  test("Workbench group calls run as the Agent owner with only selected plugins", async () => {
    const w = await world({ privateMcp: true });
    const task = await w.service.admitChannelTask(X, {
      source: { provider: "workbench", connectionScope: "workbench:shared", conversationId: `shared:${U1}:${X}:${w.agent.agentId}`, messageId: randomUUID() },
      agent: { ownerAccountId: X, agentId: w.agent.agentId, revision: w.agent.revision },
      input: "check release", policy: { revision: 1, catalogRevision: 1, actionIds: ALL_ACTIONS }, idempotencyKey: randomUUID(),
      delegation: delegation({ requester: { subjectKind: "account", subjectId: U1, displayName: "Ada" } }),
    });
    expect(task.request.userId).toBe(X);
    const run = await waitDispatch(w, 1);
    expect(run.input.agentId).toBe(w.agent.agentId);
    expect(run.input.knowloomKbs ?? []).toEqual([]);
    expect(run.input.mcpServers ?? []).toEqual([]);
    expect(run.plugins!.snapshot.map(entry => entry.ref.pluginId)).toEqual(["example"]);
    expect(run.agents).toBeUndefined();
    expect(run.machines).toBeUndefined();
    expect((run.input.instructions as string[]).join("\n")).toContain("发起人是 Ada");
    expect((run.input.instructions as string[]).join("\n")).not.toContain("使用共享 Agent 也不会切换到其所有者的账号");
    expect(w.calls.knowledge).toBe(0);
    const ctx = { runId: "rt-1", callId: "c1", signal: new AbortController().signal } as never;
    const described = await run.self!.invoke("describe", {}, ctx);
    expect(JSON.stringify(described)).not.toContain("private-owner-mcp");
    expect(described.available_operations).toEqual(["describe"]);
    for (const operation of ["info", "list"]) await expect(run.skills!.invoke(operation as never, {}, ctx)).rejects.toMatchObject({ code: "self_unavailable" });
  });
  test("withdrawn Workbench sharing fences executor tool calls immediately", async () => {
    let live = true;
    const w = await world({ shareLive: () => live });
    await w.service.admitChannelTask(X, {
      source: { provider: "workbench", connectionScope: "workbench:shared", conversationId: `shared:${U1}:${X}:${w.agent.agentId}`, messageId: randomUUID() },
      agent: { ownerAccountId: X, agentId: w.agent.agentId, revision: w.agent.revision }, input: "check release",
      policy: { revision: 1, catalogRevision: 1, actionIds: ALL_ACTIONS }, idempotencyKey: randomUUID(),
      delegation: delegation({ requester: { subjectKind: "account", subjectId: U1, displayName: "Ada" } }),
    });
    const run = await waitDispatch(w, 1);
    const admissionRef = await w.state.bindings[0]!;
    live = false;
    await expect(run.self!.invoke("describe", {}, { runId: "rt-1", callId: "c1", signal: new AbortController().signal } as never)).rejects.toMatchObject({ code: "self_unavailable" });
    const callbacks = w.service.executorCallbacks()!;
    const binding = { admissionRef }, context = { runtimeRunId: "rt-1", executionRunId: "task-1", callId: "legacy-call", deadlineAt: null, signal: new AbortController().signal };
    const action = { actionId: "dws.doc.search", arguments: { query: "private" } };
    expect(await callbacks.parentPort.authorize(binding, context, action, "pre")).toEqual({ status: "deny", code: "personal_request_revoked" });
    const events = [];
    for await (const event of callbacks.parentPort.execute(binding, { ...context, attemptId: "attempt", leaseGeneration: 1, cancellationRevision: 0 }, action)) events.push(event);
    expect(events).toMatchObject([{ kind: "failed", payload: { error_code: "personal_request_revoked" } }]);
    await expect(callbacks.nativeCli!({ runRef: "ref-1" }, "gh", ["issue", "list"], { signal: context.signal })).rejects.toThrow("personal_request_revoked");
  });
});

describe("what a delegated run's share lends", () => {
  const OFF = { knowledge: false, readTools: false };
  const through = (w: World, conversationId = `shared:${U1}:${X}:${w.agent.agentId}`) => w.service.admitChannelTask(X, {
    source: { provider: "workbench", connectionScope: "workbench:shared", conversationId, messageId: randomUUID() },
    agent: { ownerAccountId: X, agentId: w.agent.agentId, revision: w.agent.revision }, input: "check release",
    policy: { revision: 1, catalogRevision: 1, actionIds: ALL_ACTIONS }, idempotencyKey: randomUUID(),
    delegation: delegation({ requester: { subjectKind: "account", subjectId: U1, displayName: "Ada" } }),
  });
  const text = (run: Dispatch) => (run.input.instructions as string[]).join("\n");

  test("a share that opts into nothing, and a host that cannot say, run exactly as before", async () => {
    for (const options of [{}, { choices: () => OFF }, { choices: () => { throw new Error("lookup failed"); } }]) {
      const w = await world(options);
      await through(w);
      const run = await waitDispatch(w, 1);
      expect(run.input.knowloomKbs ?? []).toEqual([]);
      expect(run.input.mcpServers ?? []).toEqual([]);
      expect(run.knowledge).toBeUndefined();
      expect(run.mcp).toBeUndefined();
      expect(w.calls.knowledge).toBe(0);
      expect(w.calls.mcp).toBe(0);
      expect(text(run)).not.toContain("共享人开放了");
      expect(text(run)).toContain("只可使用明确共享的账号与插件：example。结果只回到发起人的 Workbench 私有会话");
    }
  });

  test("knowledge on: the Agent's own knowledge bases are attached under the owner's account and nothing else is", async () => {
    const w = await world({ choices: () => ({ knowledge: true, readTools: false }) });
    await through(w);
    const run = await waitDispatch(w, 1);
    expect(w.calls.knowledge).toBe(1);
    expect(w.calls.knowledgeInputs[0]).toMatchObject({ userId: X, requestedKbIds: ["kb-1"], agent: { ownerAccountId: X, agentId: w.agent.agentId } });
    expect(JSON.stringify(w.calls.knowledgeInputs[0]!.userId)).not.toContain(U1);
    expect(run.input.knowloomKbs).toEqual(["kb-1"]);
    expect(run.knowledge).toBeDefined();
    expect(w.calls.mcp).toBe(0);
    expect(run.input.mcpServers ?? []).toEqual([]);
    expect(text(run)).toContain("共享人开放了本 Agent 自己的 1 个知识库（只读）");
    expect(text(run)).not.toContain("MCP 服务（");
  });

  test("read tools on: the Agent's own MCP servers are mounted for the owner under a read ceiling that dies with the share", async () => {
    let live = true;
    const w = await world({ choices: () => ({ knowledge: false, readTools: true }), mcpLease: true, shareLive: () => live, privateMcp: true });
    await through(w);
    const run = await waitDispatch(w, 1);
    expect(w.calls.knowledge).toBe(0);
    expect(w.calls.mcp).toBe(1);
    const input = w.calls.mcpInputs[0]!;
    expect(input.serverIds).toEqual(["notes"]);
    expect(input).toMatchObject({ ownerAccountId: X, principalAccountId: X, readCeiling: true });
    expect(input.restrict).toBeUndefined();
    expect(input.layers).toBeUndefined();
    expect(JSON.stringify(input.serverIds)).not.toContain("private-owner-mcp");
    expect(text(run)).toContain("共享人开放了本 Agent 自己的 MCP 服务（notes）中的只读工具");
    expect(text(run)).toContain("写入和高风险操作不可用");
    expect(text(run)).toContain("MCP 服务：已挂载 1 个");
    expect(run.input.knowloomKbs ?? []).toEqual([]);
    expect(input.guard("notes", null)).toBe(true);
    expect(input.guard("notes", "get_quote")).toBe(true);
    live = false;
    expect(input.guard("notes", null)).toBe(false);
    expect(input.guard("notes", "get_quote")).toBe(false);
  });

  test("each run is shaped by its own share: a peer a lead starts does not inherit the lead's choices", async () => {
    const w = await world({ choices: request => request.source.conversationId.startsWith("sharedchild:") ? OFF : { knowledge: true, readTools: true }, mcpLease: true });
    await through(w);
    const lead = await waitDispatch(w, 1);
    expect(lead.input.knowloomKbs).toEqual(["kb-1"]);
    expect(w.calls.mcpIds).toEqual([["notes"]]);
    await through(w, `sharedchild:${U1}:${X}:${w.agent.agentId}`);
    const peer = await waitDispatch(w, 2);
    expect(peer.input.knowloomKbs ?? []).toEqual([]);
    expect(w.calls.knowledge).toBe(1);
    expect(w.calls.mcp).toBe(1);
  });

  test("the requester's own knowledge and MCP never enter the run, whatever the share lends", async () => {
    const w = await world({ choices: () => ({ knowledge: true, readTools: true }), mcpLease: true, privateMcp: true });
    await through(w);
    await waitDispatch(w, 1);
    expect(w.calls.knowledgeInputs.every(input => input.userId === X)).toBe(true);
    expect(w.calls.mcpInputs.every(input => input.ownerAccountId === X && input.principalAccountId === X)).toBe(true);
    expect(JSON.stringify([w.calls.knowledgeInputs.map(input => input.requestedKbIds), w.calls.mcpIds])).toBe(JSON.stringify([[["kb-1"]], [["notes"]]]));
  });
});

describe("web access of a member's own run follows the trusted installation", () => {
  for (const globalWeb of [false, true]) for (const groupWeb of [false, true]) {
    test(`a group that shares plugins: the binding decides (${globalWeb}/${groupWeb}) and the policy is not narrowed`, async () => {
      const w = await world();
      writeSettings(resolvePaths(w.root), { webAccessEnabled: globalWeb });
      w.registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
      w.registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g1", conversationKind: "group", displayName: "G", seenAt: 1 });
      let binding = w.registry.bindGroup("c1", "g1", w.agent.agentId, null);
      binding = w.registry.setInstallationGroupSharing(binding.installationId, { mode: "account", sourceAccountId: X, pluginIds: ["a1"] }, binding.revision, "operator");
      binding = w.registry.setInstallationWebAccess(binding.installationId, groupWeb ? "on" : "off", binding.revision);
      const view = await admit(w, { installation: { installationId: binding.installationId, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID } });
      const run = await waitDispatch(w, 1);
      expect(run.input.webAccessEnabled).toBe(groupWeb);
      // The run is an ordinary one: the whole policy, the Agent's MCP and knowledge, and no delegation marker anywhere.
      expect(view.request.policy.actionIds).toEqual(["a1.ci.run.get", "a1.workitem.get", "acode.project.get", "dws.doc.fetch", "dws.doc.search", "dws.todo.self.create"]);
      expect(run.knowledge).toBeDefined();
      expect(view.request.userId).toBe(X);
    });
  }
  for (const kind of ["direct", "group"] as const) for (const enabled of [false, true]) test(`ordinary personal channel web follows its binding (${kind}/${enabled})`, async () => {
    const w = await world();
    w.registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
    w.registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g1", conversationKind: kind, displayName: "G", seenAt: 1 });
    let binding = w.registry.bindGroup("c1", "g1", w.agent.agentId, null);
    binding = w.registry.setInstallationWebAccess(binding.installationId, enabled ? "on" : "off", binding.revision);
    await admit(w, { installation: { installationId: binding.installationId, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID } });
    expect((await waitDispatch(w, 1)).input.webAccessEnabled).toBe(enabled);
  });
  for (const globalWeb of [false, true]) test(`an inheriting binding follows the operator setting at run time (${globalWeb})`, async () => {
    const w = await world();
    writeSettings(resolvePaths(w.root), { webAccessEnabled: globalWeb });
    w.registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
    w.registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g1", conversationKind: "group", displayName: "G", seenAt: 1 });
    const binding = w.registry.bindGroup("c1", "g1", w.agent.agentId, null);
    expect(binding.webAccess).toBe("inherit");
    await admit(w, { installation: { installationId: binding.installationId, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID } });
    expect((await waitDispatch(w, 1)).input.webAccessEnabled).toBe(globalWeb);
    writeSettings(resolvePaths(w.root), { webAccessEnabled: !globalWeb });
    await admit(w, { installation: { installationId: binding.installationId, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID } });
    expect((await waitDispatch(w, 2)).input.webAccessEnabled).toBe(!globalWeb);
  });
  test("an Agent-selected reserved web ID cannot bypass a disabled binding", async () => {
    const w = await world({ basicWeb: true });
    w.agent = w.registry.updateAgent(w.agent.agentId, w.agent.revision, { mcpServers: ["notes", "voxloom-web"] });
    await admit(w);
    expect((await waitDispatch(w, 1)).input.webAccessEnabled).toBe(false);
    expect(w.calls.mcpIds).toEqual([["notes"]]);
  });
  test("without a trusted installation web stays off", async () => {
    const w = await world();
    writeSettings(resolvePaths(w.root), { webAccessEnabled: true });
    await admit(w);
    expect((await waitDispatch(w, 1)).input.webAccessEnabled).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------- delegated plugin actions
const open = (w: SharedPluginWorld, over: Parameters<SharedPluginWorld["admit"]>[1] = {}) => w.admit(MEMBER, over);
const routeStep = async (w: SharedPluginWorld, requestId: string) => (await w.steps(requestId)).filter(step => step.kind === "tool.route");

describe("(a) a member without their own connection reads through the sharer", () => {
  test("the call runs under the source account, the result returns to the member's run, and the member's task is untouched", async () => {
    const w = await sharedPluginWorld(cleanups);
    const requestId = await open(w);
    const run = await w.bind();
    const { pre, events } = await w.act(run, "c1", READ_ACTION);
    expect(pre.status).toBe("allow");
    expect(w.terminal(events)).toMatchObject({ kind: "completed", payload: { result: { servedFor: SOURCE, action: "dws.doc.search" } } });
    // The driver saw the SOURCE as the account; the member's own request holds no operation and no personal-data mark.
    expect(w.driverCalls).toHaveLength(1);
    expect(w.driverCalls[0]).toMatchObject({ userId: SOURCE, actionId: "dws.doc.search", args: { query: "release notes" } });
    expect(w.driverCalls[0]!.requestId).not.toBe(requestId);
    expect((await w.service.channelTaskOutcome(MEMBER, requestId)).usedPersonalData).toBe(false);
    expect((await w.service.task(MEMBER, requestId)).operations ?? []).toEqual([]);
  });

  test("audit: principal = the sharer, requester = the member; trace: tool.route identity shared, reason shared_plugin_read", async () => {
    const w = await sharedPluginWorld(cleanups);
    const requestId = await open(w);
    await w.act(await w.bind(), "c1", READ_ACTION);
    expect(w.audit()).toMatchObject([{ runRef: requestId, installationId: w.installation().installationId, pluginId: "dws", actionId: "dws.doc.search", level: "read", outcome: "ok",
      principalAccountId: SOURCE, requesterSubjectId: "staff-ada-1001" }]);
    expect(w.audit()[0]!.correlationId).toBeTruthy();
    const [route] = await routeStep(w, requestId);
    expect(route!.detail).toMatchObject({ tool: "dws.doc.search", server: "dws", level: "read", identity: "shared", reason: "shared_plugin_read", outcome: "ok",
      principal_account_id: SOURCE, requester_subject_id: "staff-ada-1001" });
    expect((await w.steps(requestId)).find(step => step.kind === "authority.resolved")!.title).toContain(`principal=account:${MEMBER}`);
  });

  test("every delegated call also writes a plugin_action_delegated log line with ids only", async () => {
    const lines: string[] = [];
    const restore = setLogWriterForTest(line => { lines.push(line); });
    cleanups.push(restore);
    const w = await sharedPluginWorld(cleanups);
    const requestId = await open(w);
    await w.act(await w.bind(), "c1", READ_ACTION);
    const record = lines.map(line => JSON.parse(line) as Record<string, unknown>).find(entry => entry.msg === "plugin_action_delegated")!;
    expect(record).toMatchObject({ level: "info", share_level: "read", component: "personal-service", installation_id: w.installation().installationId, plugin_id: "dws", action_id: "dws.doc.search", outcome: "ok",
      principal_account_id: SOURCE, requester_subject_id: "staff-ada-1001" });
    expect(record.correlation_id).toBe(w.audit()[0]!.correlationId);
    expect(JSON.stringify(record)).not.toContain("release notes");
    void requestId;
  });

  test("the sharer's scope request is hidden from the sharer's task list and carries the member as requester", async () => {
    const w = await sharedPluginWorld(cleanups);
    await open(w);
    await w.act(await w.bind(), "c1", READ_ACTION);
    expect(await w.service.tasks(SOURCE, 20)).toEqual([]);
    const store = PersonalControlStore.open(w.root, { isUserEnabled: () => true });
    try {
      const found = store.inspectTasks({ correlationId: w.audit()[0]!.correlationId! });
      const scope = found.find(task => task.userId === SOURCE)!;
      expect(scope.requester).toMatchObject({ kind: "channel_member", subject_id: "staff-ada-1001" });
      expect(found.find(task => task.userId === MEMBER)!.requester).toMatchObject({ kind: "channel_member", account_id: MEMBER });
    } finally { store.close(); }
  });

  test("the model's inspection says the shared plugin is ready for the member, and not for a write above the share", async () => {
    const w = await sharedPluginWorld(cleanups);
    await open(w);
    const run = await w.bind();
    const ready = (actionId: string) => w.callbacks.readiness({ runRef: "ref-1" }, actionId);
    expect(await ready("dws.doc.search")).toMatchObject({ state: "connected", capabilityReady: true });
    expect(await ready("dws.todo.self.create")).toMatchObject({ capabilityReady: false });
    expect((run.run.input as { instructions: string[] }).instructions.join("\n")).toContain("已授权插件：dws（只读）");
  });

  test("an action of a plugin the group does not share is not delegated", async () => {
    const w = await sharedPluginWorld(cleanups, { plugins: ["a1"] });
    const requestId = await open(w);
    const { pre } = await w.act(await w.bind(), "c1", READ_ACTION);
    expect(pre).toMatchObject({ status: "deny", code: "personal_shared_scope_required" });
    expect(w.driverCalls).toEqual([]);
    expect(w.audit()).toMatchObject([{outcome:"refused_plugin_not_shared"}]);
    expect((await routeStep(w, requestId))[0]!.detail).toMatchObject({identity:"shared",outcome:"refused_level"});
  });
});

describe("a group share takes priority over personal connections", () => {
  test("a connected member uses the shared identity and the call is audited", async () => {
    const w = await sharedPluginWorld(cleanups, { memberConnected: true });
    const requestId = await open(w);
    const { events } = await w.act(await w.bind(), "c1", READ_ACTION);
    expect(w.terminal(events)?.kind).toBe("completed");
    expect(w.driverCalls).toMatchObject([{ userId: SOURCE }]);
    expect(w.audit()).toMatchObject([{ principalAccountId: SOURCE, runRef: requestId }]);
    expect((await routeStep(w, requestId))[0]!.detail).toMatchObject({ identity: "shared", reason: "shared_plugin_read" });
  });
  test("a connected member's write still needs shared confirmation", async () => {
    const w = await sharedPluginWorld(cleanups, { memberConnected: true, level: "write" });
    const requestId = await open(w);
    const pending = w.act(await w.bind(), "w1", WRITE_ACTION);
    await until(async () => (await w.service.channelTaskOutcome(MEMBER, requestId)).mcpConfirmation != null);
    const held = (await w.service.channelTaskOutcome(MEMBER, requestId)).mcpConfirmation!;
    expect(w.driverCalls).toEqual([]);
    expect((await w.service.task(MEMBER, requestId)).approvals).toEqual([]);
    expect(w.audit()).toMatchObject([{ outcome: "requested", principalAccountId: SOURCE }]);
    await w.service.decideMcpConfirmation(MEMBER, requestId, held.code, "reject");
    expect((await pending).pre.status).toBe("deny");
  });
  test("without a configured share the personal route remains available", async () => {
    const w = await sharedPluginWorld(cleanups, { unshared: true, memberConnected: true });
    const requestId = await open(w);
    expect(w.terminal((await w.act(await w.bind(), "own", READ_ACTION)).events)?.kind).toBe("completed");
    expect(w.driverCalls).toMatchObject([{ userId: MEMBER, requestId }]);
    expect((await w.service.channelTaskOutcome(MEMBER, requestId)).usedPersonalData).toBe(true);
  });
});

describe("(b)/(c) a write above the confirmed level never reaches the sharer; the personal route is never used", () => {
  test("not installed by the member: denied at once without prompting a personal connection", async () => {
    const w = await sharedPluginWorld(cleanups, { level: "read" });
    const requestId = await open(w);
    const { pre, events } = await w.act(await w.bind(), "w1", WRITE_ACTION);
    expect(pre).toMatchObject({ status: "deny", code: "personal_shared_scope_required" });
    expect(events).toEqual([]);
    expect(w.driverCalls).toEqual([]);
    expect(w.service.connectionNeeded(MEMBER, requestId)).toBeNull();
    expect(w.audit()).toMatchObject([{ actionId: "dws.todo.self.create", level: "write", outcome: "refused_level_above_confirmed", principalAccountId: SOURCE, requesterSubjectId: "staff-ada-1001" }]);
    expect((await routeStep(w, requestId))[0]!.detail).toMatchObject({ identity: "shared", reason: "refused_shared_plugin", level: "write" });
  });

  test("installed but disconnected members also receive a scope refusal", async () => {
    const w = await sharedPluginWorld(cleanups, { level: "read", memberInstalled: true });
    const requestId = await open(w);
    expect((await w.act(await w.bind(), "w1", WRITE_ACTION)).pre).toMatchObject({status:"deny",code:"personal_shared_scope_required"});
    expect(w.service.connectionNeeded(MEMBER, requestId)).toBeNull();
    expect(w.driverCalls).toEqual([]);
  });

  test("a read action of a plugin shared only partly is still refused when the confirmed level is lower than the action's", async () => {
    // Level read shares dws reads; the write is refused above, the read below still works in the same run.
    const w = await sharedPluginWorld(cleanups, { level: "read" });
    await open(w);
    const run = await w.bind();
    await w.act(run, "w1", WRITE_ACTION);
    const { events } = await w.act(run, "r1", READ_ACTION);
    expect(w.terminal(events)?.kind).toBe("completed");
    expect(w.driverCalls.map(call => [call.userId, call.actionId])).toEqual([[SOURCE, "dws.doc.search"]]);
  });
});

describe("a write the sharer confirmed still needs the member's own 「确认 CODE」", () => {
  const confirmation = async (w: SharedPluginWorld, requestId: string) => {
    await until(() => w.service.channelTaskOutcome(MEMBER, requestId).then(outcome => outcome.mcpConfirmation != null) as never);
    return (await w.service.channelTaskOutcome(MEMBER, requestId)).mcpConfirmation!;
  };
  test("approved: the write runs under the sharer, is audited requested / approved / ok, and the confirmation names the sharer", async () => {
    const w = await sharedPluginWorld(cleanups, { level: "write" });
    const requestId = await open(w);
    const run = await w.bind();
    const pending = w.act(run, "w1", WRITE_ACTION);
    await until(async () => (await w.service.channelTaskOutcome(MEMBER, requestId)).mcpConfirmation != null);
    const held = (await w.service.channelTaskOutcome(MEMBER, requestId)).mcpConfirmation!;
    expect(held).toMatchObject({ serverId: "dws", tool: "dws.todo.self.create", level: "write" });
    expect(held.agentName).toContain("Xavier");
    expect(w.driverCalls).toEqual([]);
    expect(await w.service.decideMcpConfirmation(MEMBER, requestId, held.code, "approve")).toBe(true);
    const { events } = await pending;
    expect(w.terminal(events)?.kind).toBe("completed");
    expect(w.driverCalls).toMatchObject([{ userId: SOURCE, actionId: "dws.todo.self.create" }]);
    expect(w.audit().map(row => row.outcome)).toEqual(["requested", "approved", "ok"]);
    expect(w.audit().every(row => row.principalAccountId === SOURCE && row.requesterSubjectId === "staff-ada-1001")).toBe(true);
    expect((await routeStep(w, requestId))[0]!.detail).toMatchObject({ identity: "shared", reason: "shared_confirmed", level: "write" });
  });

  test("rejected: nothing reaches the sharer", async () => {
    const w = await sharedPluginWorld(cleanups, { level: "write" });
    const requestId = await open(w);
    const run = await w.bind();
    const pending = w.act(run, "w1", WRITE_ACTION);
    const held = await confirmation(w, requestId);
    expect(await w.service.decideMcpConfirmation(MEMBER, requestId, held.code, "reject")).toBe(true);
    expect((await pending).pre).toMatchObject({ status: "deny", code: "personal_approval_rejected" });
    expect(w.driverCalls).toEqual([]);
    expect(w.audit().map(row => row.outcome)).toEqual(["requested", "rejected"]);
  });

  test("another account cannot confirm the member's write", async () => {
    const w = await sharedPluginWorld(cleanups, { level: "write" });
    const requestId = await open(w);
    const run = await w.bind();
    const pending = w.act(run, "w1", WRITE_ACTION);
    const held = await confirmation(w, requestId);
    expect(await w.service.decideMcpConfirmation(OTHER, requestId, held.code, "approve")).toBe(false);
    expect(await w.service.decideMcpConfirmation(SOURCE, requestId, held.code, "approve")).toBe(false);
    await w.service.cancelTask(MEMBER, requestId).catch(() => undefined);
    await pending;
    expect(w.driverCalls).toEqual([]);
  });

  test("a high-risk action is shared only at confirmedLevel high, and at most 2 per run", async () => {
    HIGH_LEVEL_ACTIONS.add("dws.todo.self.create");
    const lower = await sharedPluginWorld(cleanups, { level: "write" });
    await open(lower);
    expect((await lower.act(await lower.bind(), "h1", WRITE_ACTION)).pre).toMatchObject({ status: "deny", code: "personal_shared_scope_required" });
    expect(lower.audit()[0]).toMatchObject({ level: "high", outcome: "refused_level_above_confirmed" });
    const w = await sharedPluginWorld(cleanups, { level: "high" });
    const requestId = await open(w);
    const run = await w.bind();
    for (const n of [1, 2]) {
      const pending = w.act(run, `h${n}`, WRITE_ACTION);
      await until(async () => (await w.service.channelTaskOutcome(MEMBER, requestId)).mcpConfirmation != null);
      const held = (await w.service.channelTaskOutcome(MEMBER, requestId)).mcpConfirmation!;
      expect(held.level).toBe("high");
      await w.service.decideMcpConfirmation(MEMBER, requestId, held.code, "approve");
      expect(w.terminal((await pending).events)?.kind).toBe("completed");
    }
    expect((await w.act(run, "h3", WRITE_ACTION)).pre).toMatchObject({ status: "deny", code: "personal_delegated_limit" });
    expect(w.audit().at(-1)).toMatchObject({ level: "high", outcome: "budget_exceeded" });
  });
});

describe("the share is re-read on every call", () => {
  test("a disabled source refuses without requesting personal login", async () => {
    const w = await sharedPluginWorld(cleanups, { memberConnected: true });
    const requestId = await open(w);
    const run = await w.bind();
    w.enabled.delete(SOURCE);
    expect((await w.act(run, "c1", READ_ACTION)).pre).toMatchObject({status:"deny",code:"personal_shared_scope_required"});
    expect(w.service.connectionNeeded(MEMBER, requestId)).toBeNull();
    expect(w.driverCalls).toEqual([]);
    expect(w.audit()).toMatchObject([{outcome:"refused_source_disabled",principalAccountId:SOURCE}]);
  });

  test("a source disabled before dispatch still fences the personal route", async () => {
    const w = await sharedPluginWorld(cleanups);
    w.enabled.delete(SOURCE);
    const requestId = await open(w);
    const { pre } = await w.act(await w.bind(), "c1", READ_ACTION);
    expect(pre).toMatchObject({ status: "deny" });
    expect((await w.steps(requestId)).some(step => step.kind === "plugins.shared")).toBe(true);
    expect(w.driverCalls).toEqual([]);
  });

  test.each([
    ["the share is withdrawn", (w: SharedPluginWorld) => { w.registry.setInstallationShareSource(w.installation().installationId, null, w.installation().revision, { actor: { kind: "operator" } }); }, "refused_share_withdrawn"],
    ["the plugin is no longer shared", (w: SharedPluginWorld) => { w.share("read", ["a1"]); }, "refused_plugin_not_shared"],
    ["the share changed (a different source account)", (w: SharedPluginWorld) => { w.share("read", ["dws"], OTHER); }, "refused_share_withdrawn"],
    ["the sharer raised the confirmed level (fingerprint changed since the run was prepared)", (w: SharedPluginWorld) => { w.share("write"); }, "refused_share_changed"],
  ])("%s: the next call is refused and never reaches the sharer", async (_name, change, outcome) => {
    const w = await sharedPluginWorld(cleanups);
    const requestId = await open(w);
    const run = await w.bind();
    expect(w.terminal((await w.act(run, "c1", READ_ACTION)).events)?.kind).toBe("completed");
    change(w);
    const controller = new AbortController();
    const pending = w.act(run, "c2", READ_ACTION, controller.signal);
    await until(() => w.audit().length >= 2);
    controller.abort();
    await pending;
    expect(w.driverCalls).toHaveLength(1);
    expect(w.audit().at(-1)).toMatchObject({ outcome });
    void requestId;
  });

  test("a delegated call is refused when the share changes between authorization and execution", async () => {
    const w = await sharedPluginWorld(cleanups);
    await open(w);
    const run = await w.bind();
    const ctx = { ...run.ids, callId: "late", deadlineAt: null, signal: new AbortController().signal };
    const action = READ_ACTION as never;
    expect((await w.callbacks.parentPort.authorize(run.binding, ctx, action, "pre")).status).toBe("allow");
    w.registry.setInstallationShareSource(w.installation().installationId, null, w.installation().revision, { actor: { kind: "operator" } });
    expect(await w.callbacks.parentPort.authorize(run.binding, ctx, action, "post")).toMatchObject({ status: "deny", code: "personal_authority_changed" });
    const events: unknown[] = [];
    for await (const event of w.callbacks.parentPort.execute(run.binding, { ...ctx, attemptId: "a", leaseGeneration: 1, cancellationRevision: 0 } as never, action)) events.push(event);
    expect(events).toMatchObject([{ kind: "failed", payload: { error_code: "personal_authority_changed" } }]);
    expect(w.driverCalls).toEqual([]);
  });

  test("an unconnected sharer cannot serve a call", async () => {
    const w = await sharedPluginWorld(cleanups, { sourceConnected: false });
    await open(w);
    const run = await w.bind();
    const { events } = await w.act(run, "c1", READ_ACTION);
    expect(w.terminal(events)).toMatchObject({ kind: "failed", payload: { error_code: "personal_delegated_source_not_connected" } });
    expect(w.driverCalls).toEqual([]);
    expect(w.audit().at(-1)).toMatchObject({ outcome: "failed", detail: { code: "personal_delegated_source_not_connected" } });
  });
});

describe("caps per run", () => {
  test("16 delegated calls; the 17th is denied and audited as over budget", async () => {
    const w = await sharedPluginWorld(cleanups);
    await open(w);
    const run = await w.bind();
    for (let n = 1; n <= 16; n += 1) expect(w.terminal((await w.act(run, `c${n}`, READ_ACTION)).events)?.kind).toBe("completed");
    expect((await w.act(run, "c17", READ_ACTION)).pre).toMatchObject({ status: "deny", code: "personal_delegated_limit" });
    expect(w.driverCalls).toHaveLength(16);
    expect(w.audit().at(-1)).toMatchObject({ outcome: "budget_exceeded" });
  });

  test("4 delegated writes; the 5th is denied before the member is even asked", async () => {
    const w = await sharedPluginWorld(cleanups, { level: "write" });
    const requestId = await open(w);
    const run = await w.bind();
    for (let n = 1; n <= 4; n += 1) {
      const pending = w.act(run, `w${n}`, WRITE_ACTION);
      await until(async () => (await w.service.channelTaskOutcome(MEMBER, requestId)).mcpConfirmation != null);
      const held = (await w.service.channelTaskOutcome(MEMBER, requestId)).mcpConfirmation!;
      await w.service.decideMcpConfirmation(MEMBER, requestId, held.code, "approve");
      expect(w.terminal((await pending).events)?.kind).toBe("completed");
    }
    expect((await w.act(run, "w5", WRITE_ACTION)).pre).toMatchObject({ status: "deny", code: "personal_delegated_limit" });
    expect(w.driverCalls).toHaveLength(4);
  });
});

describe("the installation rides on the task (R6-3 gap from R6-2)", () => {
  test("source_json records {installationId, hostAccountId}", async () => {
    const w = await sharedPluginWorld(cleanups);
    const requestId = await open(w);
    const db = new Database(join(w.root, "control/personal-tools.sqlite"), { readonly: true });
    let source: { installation?: unknown };
    try { source = JSON.parse((db.query("SELECT source_json FROM personal_requests WHERE request_id=?").get(requestId) as { source_json: string }).source_json); }
    finally { db.close(); }
    expect((await w.service.task(MEMBER, requestId)).request.source.installation).toBeUndefined();
    expect(source.installation).toEqual({ installationId: w.installation().installationId, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID });
  });

  test("a self task admitted while the executor was down starts after a restart with its shared plugin layer rebuilt from the stored row alone", async () => {
    const w = await sharedPluginWorld(cleanups);
    w.executor.live = false;
    const requestId = await open(w, { key: "fixed-message" });
    expect(w.dispatches).toHaveLength(0);
    await w.restart();
    w.executor.live = true;
    // The coordinator's replay carries no installation option: the stored row is the only source.
    expect(await open(w, { key: "fixed-message", withInstallation: false })).toBe(requestId);
    const run = await w.bind();
    expect((await w.steps(requestId)).filter(step => step.kind === "plugins.shared").length).toBe(1);
    const { events } = await w.act(run, "c1", READ_ACTION);
    expect(w.terminal(events)).toMatchObject({ kind: "completed", payload: { result: { servedFor: SOURCE } } });
    expect(w.audit().at(-1)).toMatchObject({ runRef: requestId, outcome: "ok", requesterSubjectId: "staff-ada-1001" });
    // The requester came back from the row too (channel member), so the shared layer could be built at all.
    expect((await w.steps(requestId)).find(step => step.kind === "authority.resolved")!.title).toContain("requester=channel_member:staff:staff-ada-1001");
  });
});

describe("a member's task is never run as the source account", () => {
  test("principal = member, the sharer sees no task of the member, another account cannot see it", async () => {
    const w = await sharedPluginWorld(cleanups);
    const requestId = await open(w);
    expect((await w.service.task(MEMBER, requestId)).request.userId).toBe(MEMBER);
    await expect(w.service.task(SOURCE, requestId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(w.service.task(OTHER, requestId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await w.service.tasks(SOURCE, 20)).toEqual([]);
  });
});

describe("group shared identity is authoritative", () => {
  for (const sender of [MEMBER, SOURCE]) test(`configured share takes priority for ${sender === SOURCE ? "the sharer" : "a connected member"}`, async () => {
    const w = await sharedPluginWorld(cleanups, { memberConnected: true });
    const requestId = await w.admit(sender);
    const result = await w.act(await w.bind(), "shared-first", READ_ACTION);
    expect(w.terminal(result.events)?.kind).toBe("completed");
    expect(w.driverCalls).toMatchObject([{ userId: SOURCE }]);
    expect((await w.service.channelTaskOutcome(sender, requestId)).usedPersonalData).toBe(false);
    expect((await w.steps(requestId, sender)).find(s => s.kind === "tool.route")?.detail).toMatchObject({ identity: "shared" });
  });
  test("above-level calls refuse even when the member is connected", async () => {
    const w = await sharedPluginWorld(cleanups, { memberConnected: true });
    const requestId = await w.admit();
    const { pre, events } = await w.act(await w.bind(), "over-share", WRITE_ACTION);
    expect(pre).toMatchObject({ status: "deny", code: "personal_shared_scope_required" });
    expect(events).toEqual([]);
    expect(w.driverCalls).toEqual([]);
    expect(w.service.connectionNeeded(MEMBER, requestId)).toBeNull();
  });
  test("unshared plugins refuse instead of executing the member's account", async () => {
    const w = await sharedPluginWorld(cleanups, { memberConnected: true });
    await w.admit();
    const { pre } = await w.act(await w.bind(), "unshared-plugin", { actionId: "a1.ci.run.get", arguments: { repository: "team/repo", runId: "2" } });
    expect(pre).toMatchObject({ status: "deny", code: "personal_shared_scope_required" });
    expect(w.driverCalls).toEqual([]);
  });
});

for (const plugins of [[], [{ pluginId: "example", confirmedLevel: "read" as const, requestedLevel: "read" as const }]])
  test(`shared group identity mounts its platform Agent's bound knowledge (${plugins.length} shared plugins)`, async () => {
    const w = await world({ agentOwner: PLATFORM_OWNER_ACCOUNT_ID });
    w.registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
    w.registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g1", conversationKind: "group", displayName: "G", seenAt: 1 });
    const binding = w.registry.bindGroup("c1", "g1", w.agent.agentId, null);
    w.registry.setInstallationShareSource(binding.installationId, { accountId: X, plugins, mcp: [], confirmations: [] }, binding.revision, { actor: { kind: "account", id: X } });
    await admit(w, { installation: { installationId: binding.installationId, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID }, requester: { kind: "channel_member", accountId: X, sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "owner", displayName: "Owner" } } });
    const run = await waitDispatch(w, 1);
    expect(w.calls.knowledge).toBe(1);
    expect(run.input.knowloomKbs).toEqual(["kb-1"]);
    expect(run.knowledge?.kbIds).toEqual(["kb-1"]);
    const described = await run.self!.invoke("describe", {}, { signal: new AbortController().signal, deadlineAt: null });
    expect(described.resources).toMatchObject({ knowledge_bases: 1, knowledge_attached: true });
    expect(w.calls.mcpIds).toEqual([]);
    expect(run.plugins).toBeUndefined();
  });

test("shared group identity never mounts the sharer's personal knowledge, MCP or command packages", async () => {
  const w = await world();
  w.registry.createConnection({connectionId:"c1",displayName:"Chat",clientId:"app",robotCode:"robot",secretRef:"unused",secretGeneration:1});
  w.registry.discover({provider:"dingtalk",connectionId:"c1",conversationId:"g1",conversationKind:"group",displayName:"G",seenAt:1});
  const binding=w.registry.bindGroup("c1","g1",w.agent.agentId,null);
  w.registry.setInstallationShareSource(binding.installationId,{accountId:X,plugins:[{pluginId:"example",confirmedLevel:"read",requestedLevel:"read"}],mcp:[],confirmations:[]},binding.revision,{actor:{kind:"account",id:X}});
  await admit(w,{installation:{installationId:binding.installationId,hostAccountId:PLATFORM_OWNER_ACCOUNT_ID},requester:{kind:"channel_member",accountId:X,sender:{clientId:"app",corpId:"corp",subjectKind:"staff",subjectId:"owner",displayName:"Owner"}}});
  const run=await waitDispatch(w,1);
  expect(w.calls.knowledge).toBe(0);
  expect(w.calls.mcpIds).toEqual([]);
  expect(run.plugins).toBeUndefined();
  expect(run.nativeCliGuidance).toBeUndefined();
  expect(run.input.knowloomKbs).toEqual([]);
  expect(run.agents).toBeDefined();
  const context = { signal: new AbortController().signal, deadlineAt: null };
  // Shared plugin credentials do not grant another Agent, but they no longer remove the delegation tool itself.
  expect(await run.agents!.invoke("list", {}, { ...context, toolCallId: randomUUID() })).toMatchObject({ targets: [] });
  const created = await run.self!.invoke("schedule_create", { message: "shared-scope reminder", schedule: { kind: "daily", time: "15:00", timezone: "Asia/Shanghai" } }, context);
  expect(w.service.schedules().get(X, String(created.schedule_id))).toMatchObject({ userId: X, ownerAccountId: X, agentId: w.agent.agentId });
  expect(await run.self!.invoke("schedule_list", {}, context)).toMatchObject({ schedules: [{ schedule_id: created.schedule_id }] });
  const described = await run.self!.invoke("describe", {}, context);
  expect(described.available_operations).toEqual(expect.arrayContaining(["schedule_create", "schedule_list"]));
  expect(described.available_operations).not.toContain("update_config");
  expect(described.available_operations).not.toContain("mcp_list");
  const selfInstructions = (run.input.instructions as string[]).find(section => section.startsWith("关于你自己\n"))!;
  expect(selfInstructions.split("- 可用的自我管理操作：")[1]!.split("。不可用：")[0]).not.toContain("mcp_list");
  for (const operation of ["update_config", "mcp_list"])
    await expect(run.self!.invoke(operation as never, {}, context)).rejects.toMatchObject({code:"self_unavailable"});
  expect((run.input.hostCapabilityBinding as {grants?:Array<{provider_id:string}>} | undefined)?.grants?.some(grant => grant.provider_id === "voxloom.agent-call")).not.toBe(true);
});
test("shared plugin schedules belong to the initiating member, never to the credential sharer", async () => {
  const w = await sharedPluginWorld(cleanups);
  await w.admit();
  await w.bind();
  const run = w.dispatches[0]!;
  const context = { signal: new AbortController().signal, deadlineAt: null };
  const schedule = { kind: "daily", time: "15:00", timezone: "Asia/Shanghai" };
  const foreign = w.service.schedules().create({ userId: SOURCE, ownerAccountId: SOURCE, agentId: "private-agent", message: "sharer private reminder", schedule,
    destination: { kind: "task_page" }, createdFromRequestId: "sharer-private", now: Date.now() });
  const created = await run.self!.invoke("schedule_create", { message: "member reminder", schedule }, context);
  expect(w.service.schedules().get(MEMBER, String(created.schedule_id))).toMatchObject({ userId: MEMBER, message: "member reminder" });
  expect(w.service.schedules().get(SOURCE, String(created.schedule_id))).toBeNull();
  const list = await run.self!.invoke("schedule_list", {}, context);
  expect(list).toMatchObject({ schedules: [{ schedule_id: created.schedule_id, message: "member reminder" }] });
  expect(JSON.stringify(list)).not.toContain("sharer private reminder");
  await expect(run.self!.invoke("schedule_delete", { schedule_id: foreign.scheduleId, expected_revision: 1 }, context)).rejects.toMatchObject({ code: "self_schedule_not_found" });
});
test("the legacy native CLI bridge explicitly refuses a shared run instead of using the sender", async () => {
  const w=await sharedPluginWorld(cleanups,{memberConnected:true});
  await w.admit();await w.bind();
  const result=await w.callbacks.nativeCli!({runRef:"ref-1"},"dws",["doc","get","x"],{signal:new AbortController().signal});
  expect(result).toMatchObject({status:"failed",reason:"personal_shared_scope_required"});
  expect(result.stderr).toContain("本群仅使用配置的共享身份");
  expect(w.driverCalls).toEqual([]);
});

for (const changed of ["arguments", "requester_disabled", "no_authorization"] as const) test(`shared calls refuse ${changed} without a personal fallback`, async () => {
  const w=await sharedPluginWorld(cleanups,{memberConnected:true});await w.admit();const run=await w.bind();
  const ctx={...run.ids,callId:"fixed-call",deadlineAt:null,signal:new AbortController().signal};
  if(changed!=="no_authorization")expect((await w.callbacks.parentPort.authorize(run.binding,ctx,READ_ACTION as never,"pre")).status).toBe("allow");
  if(changed==="requester_disabled")w.enabled.delete(MEMBER);
  const action=changed==="arguments"?{...READ_ACTION,arguments:{query:"different target"}}:READ_ACTION;
  const events:unknown[]=[];
  for await(const event of w.callbacks.parentPort.execute(run.binding,{...ctx,attemptId:"a",leaseGeneration:1,cancellationRevision:0} as never,action as never))events.push(event);
  expect(events.at(-1)).toMatchObject({kind:"failed",payload:{error_code:changed==="arguments"?"personal_operation_conflict":changed==="requester_disabled"?"personal_request_revoked":"personal_shared_scope_required"}});
  expect(w.driverCalls).toEqual([]);
});

for (const mode of ["wrong_run", "aborted", "deadline"] as const) test(`shared authority refuses ${mode} before source execution`, async () => {
  const w = await sharedPluginWorld(cleanups, {memberConnected:true});
  await w.admit(); const run = await w.bind();
  const controller = new AbortController(); if (mode === "aborted") controller.abort();
  const ctx = {...run.ids, ...(mode === "wrong_run" ? {runtimeRunId:"other-run"} : {}), callId:mode, deadlineAt:mode === "deadline" ? Date.now()-1 : null, signal:controller.signal};
  expect(await w.callbacks.parentPort.authorize(run.binding,ctx,READ_ACTION as never,"pre")).toMatchObject({status:"deny",code:mode === "wrong_run" ? "personal_binding_invalid" : mode === "aborted" ? "personal_authorization_aborted" : "personal_deadline_exceeded"});
  expect(w.driverCalls).toEqual([]);
});


test("a full shared identity exposes its installed command bindings without an action whitelist", async () => {
  const w=await sharedPluginWorld(cleanups,{plugins:["a1"],level:"high",memberConnected:true,nativeCommands:true});
  await w.admit();const {run}=await w.bind();
  expect(run.plugins?.snapshot.flatMap(e=>e.commandBindings.map(b=>b.alias))).toContain("a1");
  expect(run.plugins?.snapshot.some(e=>e.ref.pluginId==="dws")).toBe(false);
  expect(run.nativeCliGuidance).toContain("共享身份");
});


for(const sender of [MEMBER,SOURCE]) test(`general shared command runs as source, not caller ${sender}`,async()=>{
  const w=await sharedPluginWorld(cleanups,{plugins:["a1"],level:"high",memberConnected:true,nativeCommands:true});
  const requestId=await w.admit(sender);const {run}=await w.bind();
  const p=run.plugins!;
  const ready=await preparePluginResources({root:join(w.root,"executor-prepared"),preparationId:"test-shared",packages:p.packages});
  p.prepared({sessionId:"session",preparationId:"test-shared",receipts:ready.receipts});
  const binding=p.snapshot.flatMap(e=>e.commandBindings).find(b=>b.alias==="a1")!;
  for(const args of [["repo","mr","diff","30541020","src/new-file.ts"],["future-plugin-feature","not-in-any-catalog"]]) {
    const result=await p.execute(binding.id,args,{signal:new AbortController().signal});
    expect(result).toMatchObject({status:"completed",returncode:0});
    expect(result.stdout).toContain(SOURCE);
    expect(result.stdout).not.toContain(MEMBER);
    expect(result.stdout).toContain(args.join("><"));
  }
  expect((await w.service.channelTaskOutcome(sender,requestId)).usedPersonalData).toBe(false);
  w.share("high",[]);
  const refused=await p.execute(binding.id,["repo","mr","diff","30541020"],{signal:new AbortController().signal});
  expect(refused).toMatchObject({status:"failed",reason:"personal_shared_scope_required"});
});


for(const state of ["caller_disabled","source_disabled","source_changed","aborted","identity_override"] as const) test(`shared command does not fall back after ${state}`,async()=>{
  const w=await sharedPluginWorld(cleanups,{plugins:["a1"],level:"high",memberConnected:true,nativeCommands:true});
  await w.admit();const {run}=await w.bind();const p=run.plugins!;
  const ready=await preparePluginResources({root:join(w.root,"receiver"),preparationId:"ready",packages:p.packages});
  p.prepared({sessionId:"s",preparationId:"ready",receipts:ready.receipts});
  const binding=p.snapshot.flatMap(e=>e.commandBindings).find(b=>b.alias==="a1")!;
  if(state==="caller_disabled")w.enabled.delete(MEMBER);
  if(state==="source_disabled")w.enabled.delete(SOURCE);
  if(state==="source_changed")w.share("high",["a1"],OTHER);
  const controller=new AbortController();if(state==="aborted")controller.abort();
  const result=await p.execute(binding.id,state==="identity_override"?["--config","/other-user/config","repo","mr","diff","1"]:["repo","mr","diff","1"],{signal:controller.signal});
  expect(result.status).not.toBe("completed");
  expect(result.stdout).toBe("");
});


test("mixed sharing prepares all source packages while exposing only full-identity commands",async()=>{
  const w=await sharedPluginWorld(cleanups,{plugins:["a1","dws"],level:"high",nativeCommands:true});
  const installation=w.installation();
  w.registry.setInstallationShareSource(installation.installationId,{...installation.shareSource!,plugins:installation.shareSource!.plugins.map(p=>p.pluginId==="dws"?{...p,requestedLevel:"read",confirmedLevel:"read"}:p)},installation.revision,{actor:{kind:"account",id:SOURCE}});
  await w.admit();const {run}=await w.bind();const p=run.plugins!;
  expect(p.snapshot.map(e=>e.ref.pluginId).sort()).toEqual(["a1","dws"]);
  expect(p.snapshot.find(e=>e.ref.pluginId==="dws")?.commandBindings).toEqual([]);
  const ready=await preparePluginResources({root:join(w.root,"receiver"),preparationId:"mixed",packages:p.packages});
  p.prepared({sessionId:"s",preparationId:"mixed",receipts:ready.receipts});
  const binding=p.snapshot.flatMap(e=>e.commandBindings).find(b=>b.alias==="a1")!;
  const result=await p.execute(binding.id,["any","new","command"],{signal:new AbortController().signal});
  expect(result).toMatchObject({status:"completed",returncode:0});
  expect(result.stdout).toContain(SOURCE);
});


test("a shared command discards output when the share is withdrawn before completion",async()=>{
  const w=await sharedPluginWorld(cleanups,{plugins:["a1"],level:"high",nativeCommands:true});
  await w.admit();const {run}=await w.bind();const p=run.plugins!;
  const ready=await preparePluginResources({root:join(w.root,"receiver"),preparationId:"held",packages:p.packages});p.prepared({sessionId:"s",preparationId:"held",receipts:ready.receipts});
  const binding=p.snapshot.flatMap(e=>e.commandBindings).find(b=>b.alias==="a1")!;
  const execution=p.execute(binding.id,["hold"],{signal:new AbortController().signal});
  const account=(await w.service.accounts(SOURCE)).find(a=>a.provider==="a1")!;
  const config=join(w.root,"personal-auth",SOURCE,"a1",`generation-${account.generation}`,"a1");
  await w.until(()=>existsSync(join(config,"started")));
  w.share("high",[]);writeFileSync(join(config,"release"),"release");
  expect(await execution).toMatchObject({status:"failed",reason:"personal_shared_scope_required",stdout:"",stderr:expect.any(String)});
});

test("production shared inspection never marks unimplemented A1 wrappers ready", async () => {
 const w=await sharedPluginWorld(cleanups,{plugins:["a1"],productionDriver:true});
 await open(w);await w.bind();
 expect(await w.callbacks.readiness({runRef:"ref-1"},"a1.ci.run.get")).toEqual({state:"unknown",capabilityReady:false,reason:"personal_provider_unavailable"});
 expect(JSON.stringify(w.dispatches[0]!.personal!.policyInput)).not.toContain("a1.ci.run.get");
});

test("shared readiness does not confuse a configured share with a connected source account", async () => {
 const w=await sharedPluginWorld(cleanups,{sourceConnected:false});
 await open(w);await w.bind();
 expect(await w.callbacks.readiness({runRef:"ref-1"},"dws.doc.search")).toMatchObject({capabilityReady:false});
});


test('shared identity command preserves stdin without using the member credentials', async()=>{
  const w=await sharedPluginWorld(cleanups,{plugins:['a1'],level:'high',memberConnected:true,nativeCommands:true});
  await w.admit(MEMBER);const {run}=await w.bind();const p=run.plugins!;
  const ready=await preparePluginResources({root:join(w.root,'executor-prepared-stdin'),preparationId:'test-shared-stdin',packages:p.packages});
  p.prepared({sessionId:'session',preparationId:'test-shared-stdin',receipts:ready.receipts});
  const binding=p.snapshot.flatMap(e=>e.commandBindings).find(b=>b.alias==='a1')!;
  const body='共享身份的完整正文\r\n'+ '数据🙂'.repeat(2000);
  const result=await p.execute(binding.id,['stdin-echo'],{signal:new AbortController().signal,stdinBase64:Buffer.from(body).toString('base64')});
  expect(result).toMatchObject({status:'completed',returncode:0});
  expect(result.stdout).toContain(SOURCE);expect(result.stdout).not.toContain(MEMBER);expect(result.stdout.endsWith(body)).toBe(true);
  w.share('high',[]);
  expect(await p.execute(binding.id,['stdin-echo'],{signal:new AbortController().signal,stdinBase64:Buffer.from(body).toString('base64')})).toMatchObject({status:'failed',reason:'personal_shared_scope_required',stdout:''});
});

for (const transport of ["plugin", "legacy"] as const) test(`Workbench ${transport} command discards owner output after sharing is withdrawn`, async () => {
  // Reuse the real connected A1 package and held CLI probe; this task has no DingTalk shared layer.
  const w = await sharedPluginWorld(cleanups, { plugins: ["a1"], nativeCommands: true });
  await w.service.close();
  let live = true;
  const dispatches: Dispatch[] = [];
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async args => { dispatches.push(args); return { runRef: "wb-ref", runtimeRunId: "wb-rt", taskId: "wb-task" }; },
    resumeRun: async () => ({ runtimeRunId: "wb-rt", taskId: "wb-task" }),
    runStatus: async () => ({ status: "running" }), cancelRun: async () => {},
    awaitRun: () => new Promise(() => {}), releaseRun: () => {},
  };
  const service = new PersonalToolsService({ platformRoot: w.root, isUserEnabled: () => true,
    isWorkbenchShareLive: () => live, nativeCliMultiUser: true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ALL_ACTIONS }),
    execution: { paths: w.paths, loadAgent: () => w.agent, executor: { mode: "local", link: () => link, boundaryVerified: () => true } },
  });
  cleanups.push(() => service.close());
  const callbacks = service.executorCallbacks()!;
  await service.admitChannelTask(SOURCE, {
    source: { provider: "workbench", connectionScope: "workbench:shared", conversationId: `shared:${MEMBER}:${SOURCE}:${w.agent.agentId}`, messageId: randomUUID() },
    agent: { ownerAccountId: SOURCE, agentId: w.agent.agentId, revision: w.agent.revision }, input: "hold command",
    policy: { revision: 1, catalogRevision: 1, actionIds: ALL_ACTIONS }, idempotencyKey: randomUUID(),
    delegation: delegation({ pluginIds: ["a1"] }),
  });
  await until(() => dispatches.length === 1);
  const run = dispatches[0]!;
  await run.personal!.bind({ runtimeRunId: "wb-rt", executionRunId: "wb-task" });
  const plugin = run.plugins!;
  const ready = await preparePluginResources({ root: join(w.root, "workbench-command-prepared"), preparationId: "workbench-command", packages: plugin.packages });
  plugin.prepared({ sessionId: "session", preparationId: "workbench-command", receipts: ready.receipts });
  const binding = plugin.snapshot.flatMap(entry => entry.commandBindings).find(binding => binding.alias === "a1")!;
  expect(binding).toBeDefined();
  const signal = new AbortController().signal;
  const execution = transport === "plugin" ? plugin.execute(binding.id, ["hold"], { signal })
    : callbacks.nativeCli!({ runRef: "wb-ref" }, "a1", ["hold"], { signal });
  const account = (await service.accounts(SOURCE)).find(account => account.provider === "a1")!;
  const config = join(w.root, "personal-auth", SOURCE, "a1", `generation-${account.generation}`, "a1");
  await until(() => existsSync(join(config, "started")));
  live = false;
  writeFileSync(join(config, "release"), "release");
  expect(await execution).toMatchObject({ status: "failed", reason: "personal_request_revoked", stdout: "", stderr: "" });
});

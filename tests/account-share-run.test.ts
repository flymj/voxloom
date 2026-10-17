// S8: running a task on a group-shared account. REAL: PersonalToolsService + PersonalControlStore + ChannelTaskLedger + ChannelTaskCoordinator
// + Registry installation re-check. The executor link is a stub that records exactly what a delegated run receives.
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelTaskCoordinator, SHARED_TASKS_PER_INSTALLATION, sharedPlan, type ChannelTaskCoordinatorPorts } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID, type ChannelSender, type SubmitIntakeInput } from "../src/accounts/personal-tools/channel-ledger.ts";
import { resolveShareSource } from "../src/accounts/personal-tools/channel-share-source.ts";
import { inspectChannelSender } from "../src/accounts/channel-sender-context.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { PersonalControlError } from "../src/accounts/personal-tools/control-validation.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import type { TaskDelegation } from "../src/accounts/personal-tools/team-snapshot.ts";
import { writeSettings } from "../src/config/settings.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { PluginRegistry } from "../src/plugins/registry.ts";
import { Registry } from "../src/storage/registry.ts";
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
import { writePluginPackage } from "./helpers/plugin-package.ts";

const X = "11111111-1111-4111-8111-111111111111";
const U1 = "22222222-2222-4222-8222-222222222222";
const Y = "33333333-3333-4333-8333-333333333333";
const SHARED_AGENT_SENTENCE = "使用共享 Agent 也不会切换到其所有者的账号";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) { try { await cleanup(); } catch { /* best effort */ } } });
const until = async (check: () => boolean | Promise<boolean>) => { for (let i = 0; i < 400; i += 1) { if (await check()) return; await Bun.sleep(10); } throw new Error("timeout"); };

type Dispatch = Parameters<PersonalExecutorLink["dispatchRun"]>[0];

/** A world with account X (plugins `example` and `other` installed), an Agent owned by X with MCP and knowledge configured, and a recording executor. */
async function world(options: { agentOwner?: string; basicWeb?: boolean } = {}) {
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
  const state = { await: Promise.withResolvers<{ status: string; waitingStatus?: string; resultText?: string }>(), cancelled: 0, resumes: [] as string[] };
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async (args) => {
      dispatches.push(args);
      // The parent only learns the run once the executor binds it.
      void args.personal?.bind({ runtimeRunId: `rt-${dispatches.length}`, executionRunId: `task-${dispatches.length}` });
      return { runRef: `ref-${dispatches.length}`, runtimeRunId: `rt-${dispatches.length}`, taskId: `task-${dispatches.length}` };
    },
    resumeRun: async (_ref, wire) => { state.resumes.push(JSON.stringify(wire)); return { runtimeRunId: "rt-1", taskId: "task-1" }; },
    runStatus: async () => ({ status: "completed" }),
    cancelRun: async () => { state.cancelled += 1; },
    awaitRun: () => state.await.promise,
    releaseRun: () => {},
  };
  const calls = { knowledge: 0, mcp: 0, machines: 0, mcpIds: [] as string[][] };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    ownerDisplayName: id => id === X ? "Xavier" : null,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    machines: () => { calls.machines += 1; return { invoke: async () => ({}) } as never; },
    agentCalls: { callableAgents: () => [] },
    execution: {
      paths, loadAgent: (_p, ref) => registry.getAgent(ref.agentId),
      executor: { link: () => link, boundaryVerified: () => true },
      knowledge: async () => { calls.knowledge += 1; return { grant: { kbIds: ["kb-1"] }, close: async () => {} } as never; },
      mcp: { supportsWebAccess: options.basicWeb === true, prepare: async (input: {serverIds: readonly string[]}) => { calls.mcp += 1; calls.mcpIds.push([...input.serverIds]); return null; }, list: () => [], tools: async () => ({ ok: false, reason: "failed" }), close: async () => {} } as never,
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
const delegation = (over: Partial<TaskDelegation> = {}): TaskDelegation => ({
  kind: "account_share", installationId: "inst-1", pluginIds: ["example"],
  requester: { subjectKind: "staff", subjectId: "staff-id1-9f3a", displayName: "Ada" }, ...over,
});
const admit = (w: World, extra: { delegation?: TaskDelegation; messageId?: string; installation?: { installationId: string; hostAccountId: string } } = {}) => w.service.admitChannelTask(X, {
  source: { provider: "dingtalk", connectionScope: "dingtalk:app:corp", conversationId: "g1", messageId: extra.messageId ?? randomUUID() },
  agent: { ownerAccountId: w.owner, agentId: w.agent.agentId, revision: w.agent.revision },
  input: "do the thing", policy: { revision: 1, catalogRevision: 1, actionIds: ALL_ACTIONS }, idempotencyKey: randomUUID(),
  ...(extra.delegation === undefined ? {} : { delegation: extra.delegation }),
  ...(extra.installation === undefined ? {} : { installation: extra.installation }),
});
const waitDispatch = async (w: World, count: number) => { await until(() => w.dispatches.length >= count); return w.dispatches[count - 1]!; };

describe("a delegated run through the service", () => {
  for (const globalWeb of [false, true]) for (const groupWeb of [false, true]) {
    test(`shared web depends only on the trusted binding (${globalWeb}/${groupWeb})`, async () => {
      const w = await world();
      writeSettings(resolvePaths(w.root), { webAccessEnabled: globalWeb });
      w.registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
      w.registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g1", conversationKind: "group", displayName: "G", seenAt: 1 });
      let binding = w.registry.bindGroup("c1", "g1", w.agent.agentId, null);
      binding = w.registry.setInstallationGroupSharing(binding.installationId, { mode: "account", sourceAccountId: X, pluginIds: ["a1"] }, binding.revision, "operator");
      binding = w.registry.setInstallationWebAccess(binding.installationId, groupWeb ? "on" : "off", binding.revision);
      await admit(w, { delegation: delegation({ installationId: binding.installationId, pluginIds: ["a1"] }), installation: { installationId: binding.installationId, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID } });
      const run = await waitDispatch(w, 1);
      expect(run.input.webAccessEnabled).toBe(groupWeb);
      expect((run.personal!.policyInput as { allowedActionIds: string[] }).allowedActionIds).toContain("a1.ci.run.get");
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
  test("shared web without a trusted installation remains off", async () => {
    const w = await world();
    writeSettings(resolvePaths(w.root), { webAccessEnabled: true });
    await admit(w, { delegation: delegation() });
    expect((await waitDispatch(w, 1)).input.webAccessEnabled).toBe(false);
  });
  test("it gets no MCP, knowledge, machines or agent_call, and only the selected plugins' read actions", async () => {
    const w = await world();
    const control = await admit(w);
    const controlRun = await waitDispatch(w, 1);
    await until(() => w.calls.knowledge === 1 && w.calls.mcp === 1);
    // The control task proves the fixture would otherwise have attached all of them.
    expect(controlRun.machines).toBeDefined();
    expect(controlRun.agents).toBeDefined();
    expect(control.delegatedRequester).toBeUndefined();
    const before = { ...w.calls };

    const view = await admit(w, { delegation: delegation({ pluginIds: ["a1"] }) });
    const run = await waitDispatch(w, 2);
    expect(run.mcp).toBeUndefined();
    expect(run.knowledge).toBeUndefined();
    expect(run.machines).toBeUndefined();
    expect(run.agents).toBeUndefined();
    expect(w.calls.knowledge).toBe(before.knowledge);
    expect(w.calls.mcp).toBe(before.mcp);
    expect((run.input as { mcpServers?: unknown }).mcpServers).toBeUndefined();
    expect((run.input as { knowloomKbs?: unknown }).knowloomKbs).toBeUndefined();
    // Policy: provider a1 reads only; the dws actions and the caller_exact write are gone, in the stored request and on the wire.
    expect(view.request.policy.actionIds).toEqual(["a1.ci.run.get", "a1.workitem.get", "acode.project.get"]);
    expect((run.personal!.policyInput as { allowedActionIds: string[] }).allowedActionIds).toEqual(["a1.ci.run.get", "a1.workitem.get", "acode.project.get"]);
    expect((run.personal!.policyInput as { allowedActionIds: string[] }).allowedActionIds).not.toContain("dws.todo.self.create");
  });

  test("a delegation naming no legacy provider runs with an empty policy", async () => {
    const w = await world();
    const view = await admit(w, { delegation: delegation({ pluginIds: ["example"] }) });
    expect(view.request.policy.actionIds).toEqual([]);
    const run = await waitDispatch(w, 1);
    expect((run.personal!.policyInput as { allowedActionIds: string[] }).allowedActionIds).toEqual([]);
  });

  test("the plugin snapshot holds only the selected plugins that are still installed", async () => {
    const w = await world();
    await admit(w, { delegation: delegation({ pluginIds: ["example", "ghost"] }) });
    const run = await waitDispatch(w, 1);
    expect(run.plugins!.snapshot.map(entry => entry.ref.pluginId)).toEqual(["example"]);
    await admit(w);
    const all = await waitDispatch(w, 2);
    expect(all.plugins!.snapshot.map(entry => entry.ref.pluginId).sort()).toEqual(["example", "other"]);
  });

  test("the instructions name the shared account, the requester and the plugins in place of the shared-Agent note", async () => {
    const w = await world();
    await admit(w, { delegation: delegation({ pluginIds: ["example", "other"] }) });
    const run = await waitDispatch(w, 1);
    const section = (run.input.instructions as string[]).find(text => text.startsWith("本轮账号与服务"))!;
    expect(section).toContain("不要要求群成员注册");
    expect(section).toContain("网页访问");
    expect(section).toContain("本轮以共享账号 Xavier 的身份运行，发起人是 Ada；只可使用共享插件 example、other；结果公开在本群。");
    expect(section).not.toContain(SHARED_AGENT_SENTENCE);
    await admit(w);
    const plain = (await waitDispatch(w, 2)).input.instructions as string[];
    expect(plain.find(text => text.startsWith("本轮账号与服务"))).toContain(SHARED_AGENT_SENTENCE);
  });

  test("self-modification, schedules, MCP and skill writes are refused; describe still answers", async () => {
    const w = await world();
    await admit(w, { delegation: delegation() });
    const run = await waitDispatch(w, 1);
    const ctx = { runId: "rt-1", callId: "c1", signal: new AbortController().signal } as never;
    for (const operation of ["update_config", "schedule_create", "schedule_list", "mcp_list", "mcp_tools"]) {
      await expect(run.self!.invoke(operation as never, {}, ctx)).rejects.toMatchObject({ code: "self_unavailable" });
    }
    for (const operation of ["install", "enable"]) {
      await expect(run.skills!.invoke(operation as never, {}, ctx)).rejects.toMatchObject({ code: "self_unavailable" });
    }
    const described = await run.self!.invoke("describe", {}, ctx) as { available_operations?: string[]; resources: { machines_available: boolean; knowledge_bases: number } };
    expect(described.resources.machines_available).toBe(false);
    expect(described.resources.knowledge_bases).toBe(0);
    expect(described.available_operations ?? []).not.toContain("update_config");
  });

  test("the owner's task view says who asked; ordinary tasks carry nothing", async () => {
    const w = await world();
    const delegated = await admit(w, { delegation: delegation() });
    const plain = await admit(w);
    expect(delegated.delegatedRequester).toEqual({ displayName: "Ada", subjectSuffix: "9f3a", installationId: "inst-1" });
    expect((await w.service.task(X, delegated.request.requestId)).delegatedRequester).toEqual(delegated.delegatedRequester!);
    const listed = await w.service.tasks(X, 10);
    expect(listed.find(task => task.request.requestId === plain.request.requestId)!.delegatedRequester).toBeUndefined();
    expect(listed.find(task => task.request.requestId === delegated.request.requestId)!.delegatedRequester).toEqual(delegated.delegatedRequester!);
    expect(w.service.delegatedTasks(X, "inst-1", 10)).toEqual([expect.objectContaining({ taskId: delegated.request.requestId, requesterName: "Ada", subjectSuffix: "9f3a" })]);
    expect(w.service.delegatedTasks(X, "inst-other", 10)).toEqual([]);
  });

  test("a malformed delegation or a non-DingTalk source is refused before anything is stored", async () => {
    const w = await world();
    await expect(admit(w, { delegation: delegation({ pluginIds: [] }) })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(admit(w, { delegation: { ...delegation(), kind: "other" } as never })).rejects.toBeInstanceOf(PersonalControlError);
    await expect(w.service.admitChannelTask(X, {
      source: { provider: "workbench", connectionScope: "workbench:wb:x", conversationId: "c", messageId: "m" },
      agent: { ownerAccountId: w.owner, agentId: w.agent.agentId, revision: w.agent.revision },
      input: "x", policy: { revision: 1, catalogRevision: 1, actionIds: ALL_ACTIONS }, idempotencyKey: randomUUID(), delegation: delegation(),
    })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(await w.service.tasks(X, 10)).toEqual([]);
  });

  test("the same admission replays to the same task and keeps its delegation", async () => {
    const w = await world();
    const source = { provider: "dingtalk" as const, connectionScope: "dingtalk:app:corp", conversationId: "g1", messageId: "fixed" };
    const input = { source, agent: { ownerAccountId: w.owner, agentId: w.agent.agentId, revision: w.agent.revision }, input: "same", policy: { revision: 1, catalogRevision: 1, actionIds: ALL_ACTIONS }, idempotencyKey: "key-1", delegation: delegation() };
    const first = await w.service.admitChannelTask(X, input);
    const again = await w.service.admitChannelTask(X, input);
    expect(again.request.requestId).toBe(first.request.requestId);
    expect(again.delegatedRequester).toEqual(first.delegatedRequester!);
    await Bun.sleep(30);
    expect(w.dispatches).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------- source re-check

describe("resolving the capability source", () => {
  function platform() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "account-share-source-")));
    cleanups.push(() => removeBuiltinFixture(root));
    const registry = Registry.open(resolvePaths(root).registryDb); cleanups.push(() => registry.close());
    const agent = registry.createAgent({ displayName: "A", modelId: "fixture:model", instructions: "x", capabilityPacks: ["assistant"] });
    registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
    registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g1", conversationKind: "group", displayName: "G", seenAt: 1 });
    let installation = registry.bindGroup("c1", "g1", agent.agentId, null);
    const enabled = new Map<string, boolean>([[X, true], [Y, true], [U1, true]]);
    const share = (patch: { mode: "none" | "account" | "mcp"; source: string | null; pluginIds: string[] }) => {
      installation = registry.setInstallationGroupSharing(installation.installationId, { mode: patch.mode, sourceAccountId: patch.source, pluginIds: patch.pluginIds }, installation.revision, "operator");
      return installation;
    };
    const stamped = share({ mode: "account", source: X, pluginIds: ["a1", "dws"] });
    const intake = (over: { hostAccountId?: string; capabilitySource?: { accountId: string; pluginIds: string[]; bindingEpoch: number } | null } = {}) => ({
      hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, installationId: installation.installationId,
      capabilitySource: { accountId: X, pluginIds: ["a1", "dws"], bindingEpoch: stamped.bindingEpoch }, ...over,
    });
    const resolve = (i = intake()) => resolveShareSource({ intake: i, accountEnabled: id => enabled.get(id) === true, installation: id => registry.getInstallation(id) });
    return { registry, agent, share, intake, resolve, enabled, stamped, installationId: () => installation.installationId };
  }

  test("a current account-mode installation resolves to its source and the registry's CURRENT plugin list", () => {
    const p = platform();
    expect(p.resolve()).toEqual({ accountId: X, pluginIds: ["a1", "dws"] });
    p.share({ mode: "account", source: X, pluginIds: ["github"] });
    expect(p.resolve()).toEqual({ accountId: X, pluginIds: ["github"] });
  });
  test.each([
    ["withdrawn (mode none)", (p: ReturnType<typeof platform>) => { p.share({ mode: "none", source: null, pluginIds: [] }); }],
    ["switched to MCP sharing", (p: ReturnType<typeof platform>) => { p.share({ mode: "mcp", source: X, pluginIds: [] }); }],
    ["rebound to another source account", (p: ReturnType<typeof platform>) => { p.share({ mode: "account", source: Y, pluginIds: ["a1"] }); }],
    ["source account disabled", (p: ReturnType<typeof platform>) => { p.enabled.set(X, false); }],
  ])("refused after the installation was %s", (_name, change) => {
    const p = platform();
    change(p);
    expect(p.resolve()).toHaveProperty("refused");
  });
  test("a stamp from before a rebind (older binding epoch), a missing installation or a source-less intake is refused", () => {
    const p = platform();
    expect(p.resolve(p.intake({ capabilitySource: { accountId: X, pluginIds: ["a1"], bindingEpoch: p.stamped.bindingEpoch + 1 } }))).toHaveProperty("refused");
    expect(p.resolve({ ...p.intake(), installationId: "gone" })).toHaveProperty("refused");
    expect(p.resolve(p.intake({ capabilitySource: null }))).toEqual({ refused: "no_source" });
  });
  test("a paused installation is refused", () => {
    const p = platform();
    const current = p.registry.getInstallation(p.installationId())!;
    p.registry.pauseInstallation(current.installationId, current.revision);
    expect(p.resolve()).toHaveProperty("refused");
  });
  test("an account host may name only its own account; a forged source is refused and the intake's list is used", () => {
    const p = platform();
    const host = (accountId: string, source: string) => p.resolve({ hostAccountId: accountId, installationId: "tenant-installation",
      capabilitySource: { accountId: source, pluginIds: ["a1"], bindingEpoch: 1 } });
    expect(host(U1, U1)).toEqual({ accountId: U1, pluginIds: ["a1"] });
    expect(host(U1, X)).toEqual({ refused: "source_mismatch" });
  });
  test("an account host whose own account is disabled is refused", () => {
    const p = platform();
    p.enabled.set(U1, false);
    expect(p.resolve({ hostAccountId: U1, installationId: "tenant-installation", capabilitySource: { accountId: U1, pluginIds: ["a1"], bindingEpoch: 1 } })).toEqual({ refused: "source_disabled" });
  });
});

// ---------------------------------------------------------------------------------------------------------------- coordinator

const AGENT_OWNER = PLATFORM_OWNER_ACCOUNT_ID;
const member = (n: number, name = `Member${n}`): ChannelSender => ({ clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: `staff-id${n}-${1000 + n}`, displayName: name });

async function shared(options: { refuse?: string; deny?: string; bound?: Record<string, string> } = {}) {
  const w = await world({ agentOwner: AGENT_OWNER });
  const ledger = ChannelTaskLedger.open(w.root); cleanups.push(() => ledger.close());
  let guestAsked = 0;
  const knobs = { refuse: options.refuse, deny: options.deny };
  const bound = options.bound ?? {};
  const ports = (): ChannelTaskCoordinatorPorts => ({
    ledger, tasks: w.service, owner: "t",
    resolveSender: sender => bound[sender.subjectId] === undefined ? null : { userId: bound[sender.subjectId]! },
    resolveCapabilitySource: () => knobs.refuse !== undefined ? { refused: knobs.refuse } : { accountId: X, pluginIds: ["example"] },
    admission: ({ userId }) => knobs.deny !== undefined ? { allowed: false, reason: knobs.deny } : userId === X ? { allowed: true } : { allowed: false, reason: "sender_not_allowed" },
    loadAgent: ref => w.registry.getAgent(ref.agentId),
    policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: ALL_ACTIONS }),
    guestAnswer: async () => { guestAsked += 1; return { answer: "guest", authenticationRequired: false }; },
  });
  const coordinator = new ChannelTaskCoordinator(ports());
  let n = 0;
  const submit = (sender: ChannelSender, text: string, over: Partial<SubmitIntakeInput> = {}) => ledger.submitIntake({
    provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", installationId: "inst-1", conversationId: "g1",
    conversationKind: "group", messageId: `m-${++n}`, sender, agentOwnerId: AGENT_OWNER, agentId: w.agent.agentId, agentRevision: w.agent.revision,
    ingressRobotCode: "robot", text, capabilitySource: { accountId: X, pluginIds: ["example"], bindingEpoch: 1 }, ...over,
  }).intakeId;
  const pump = async (done: () => boolean) => {
    for (let i = 0; i < 300; i += 1) { await coordinator.tick(); if (done()) return; await Bun.sleep(20); }
    throw new Error("pump timeout");
  };
  const settled = async (id: string) => { await pump(() => ledger.getIntake(id)?.state === "settled"); return ledger.getIntake(id)!; };
  const texts = (id: string) => ledger.listDeliveries({ intakeId: id });
  const seen = new Map<string, string>();
  const bodyOf = (id: string, dedupe: string): string => {
    for (let more = true; more;) {
      const batch = [PLATFORM_OWNER_ACCOUNT_ID].flatMap(hostAccountId => ledger.claimDeliveries("test", { hostAccountId, limit: 100 }));
      more = batch.length > 0;
      for (const d of batch) { seen.set(`${d.intakeId}|${d.dedupeKey}`, d.text); ledger.settleDelivery("test", d.deliveryId, { status: "sent" }); }
    }
    const hit = seen.get(`${id}|${dedupe}`);
    if (hit === undefined) throw new Error(`no delivery ${dedupe}`);
    return hit;
  };
  const finishAll = (status = "completed", resultText = "SHARED-RESULT") => {
    w.state.await.resolve({ status, resultText });
    w.state.await = Promise.withResolvers();
  };
  return { ...w, ledger, knobs, ports, coordinator, submit, pump, settled, texts, bodyOf, finishAll, guestAsked: () => guestAsked };
}

describe("a shared-account message through the coordinator", () => {
  test("an unbound and a bound member are both admitted as the source account; the requester is kept and nobody is parked", async () => {
    const f = await shared({ bound: { [member(2).subjectId]: U1 } });
    const unbound = f.submit(member(1, "Ada"), "please");
    const bound = f.submit(member(2, "Bea"), "please too");
    const a = await f.settled(unbound), b = await f.settled(bound);
    for (const row of [a, b]) expect(row).toMatchObject({ outcome: "task", userId: X });
    expect(f.guestAsked()).toBe(0);
    const viewA = await f.service.task(X, a.requestId!), viewB = await f.service.task(X, b.requestId!);
    expect(viewA.delegatedRequester).toMatchObject({ displayName: "Ada", subjectSuffix: "1001" });
    expect(viewB.delegatedRequester).toMatchObject({ displayName: "Bea", subjectSuffix: "1002" });
    // The bound member's own account never owns the task.
    expect(await f.service.tasks(U1, 10)).toEqual([]);
    expect(f.dispatches).toHaveLength(2);
    // The delegation that reached the service came from the coordinator's resolution, not from the intake alone.
    expect((f.dispatches[0]!.plugins!.snapshot).map(entry => entry.ref.pluginId)).toEqual(["example"]);
  });

  test("members get separate private sessions; cancel and follow-up act only on the sender's own task", async () => {
    const f = await shared();
    const ada = member(1, "Ada"), bea = member(2, "Bea");
    const a1 = await f.settled(f.submit(ada, "ada task"));
    const b1 = await f.settled(f.submit(bea, "bea task"));
    expect(f.dispatches).toHaveLength(2);
    expect(f.dispatches[0]!.session!.key).not.toBe(f.dispatches[1]!.session!.key);
    const scope = (m: ChannelSender) => ({ userId: X, agentOwnerId: AGENT_OWNER, agentId: f.agent.agentId, connectionScope: a1.connectionScope, conversationId: `g1#member:${m.subjectId}` });
    expect(f.ledger.openSession(scope(ada)).sessionKey).toBe(f.dispatches[0]!.session!.key);
    expect(f.ledger.openSession(scope(bea)).sessionKey).toBe(f.dispatches[1]!.session!.key);

    // Bea cancels: only Bea's task ends.
    const cancel = await f.settled(f.submit(bea, "取消"));
    expect(cancel).toMatchObject({ outcome: "command", reason: "cancelled", requestId: b1.requestId });
    expect((await f.service.task(X, b1.requestId!)).status).toBe("cancelled");
    expect(["running", "queued"]).toContain((await f.service.task(X, a1.requestId!)).status);
    // Bea has nothing left to cancel and cannot touch Ada's.
    const again = await f.settled(f.submit(bea, "取消"));
    expect(again).toMatchObject({ outcome: "command", reason: "nothing_to_cancel" });
    expect(["running", "queued"]).toContain((await f.service.task(X, a1.requestId!)).status);
    // Ada's own second message while her task is live is a follow-up, not a new task and not a slot.
    const second = await f.settled(f.submit(ada, "more"));
    expect(second).toMatchObject({ outcome: "rejected", reason: "task_in_progress" });
    expect(f.dispatches).toHaveLength(2);
  });

  test("at most two shared tasks per installation run at once; a finished one frees its slot", async () => {
    const f = await shared();
    expect(SHARED_TASKS_PER_INSTALLATION).toBe(2);
    await f.settled(f.submit(member(1), "one"));
    await f.settled(f.submit(member(2), "two"));
    const third = await f.settled(f.submit(member(3, "Cy"), "three"));
    expect(third).toMatchObject({ outcome: "rejected", reason: "share_busy" });
    expect(f.bodyOf(third.intakeId, "rejected")).toBe("本群共享任务较多，请稍后再试。");
    expect(f.dispatches).toHaveLength(2);
    // Another installation has its own budget.
    const other = await f.settled(f.submit(member(4), "elsewhere", { installationId: "inst-2" }));
    expect(other.outcome).toBe("task");
    f.finishAll();
    await f.pump(() => f.ledger.listIntake({ limit: 20 }).filter(r => r.outcome === "task").every(r => f.texts(r.intakeId).some(d => d.dedupeKey === "result")));
    const retry = await f.settled(f.submit(member(3, "Cy"), "three again"));
    expect(retry.outcome).toBe("task");
  });

  test("a refused source answers once in the group and settles rejected without a task", async () => {
    const f = await shared({ refuse: "source_changed" });
    const id = f.submit(member(1), "hi");
    const row = await f.settled(id);
    expect(row).toMatchObject({ outcome: "rejected", reason: "share_unavailable", userId: null });
    expect(f.bodyOf(id, "rejected")).toBe("本群共享的账号能力当前不可用。");
    expect(f.dispatches).toHaveLength(0);
    expect(f.guestAsked()).toBe(0);
  });
  test("with no resolver wired every shared intake is refused", async () => {
    const f = await shared();
    const bare = new ChannelTaskCoordinator({ ...f.ports(), resolveCapabilitySource: undefined as never });
    const id = f.submit(member(1), "hi");
    for (let i = 0; i < 20 && f.ledger.getIntake(id)!.state !== "settled"; i += 1) { await bare.tick(); await Bun.sleep(10); }
    expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "rejected", reason: "share_unavailable" });
  });
  test("a source account that cannot run tasks gets the stable group reply and no guest answer", async () => {
    const f = await shared({ deny: "dedicated_executor_required" });
    const id = f.submit(member(1), "hi");
    const row = await f.settled(id);
    expect(row).toMatchObject({ outcome: "rejected", reason: "dedicated_executor_required" });
    expect(f.bodyOf(id, "rejected")).toBe("本群共享账号当前不能运行任务。");
    expect(f.guestAsked()).toBe(0);
    expect(f.dispatches).toHaveLength(0);
  });
  test("a shared intake outside a DingTalk group is refused", async () => {
    const f = await shared();
    const row = await f.settled(f.submit(member(1), "hi", { conversationKind: "direct" }));
    expect(row).toMatchObject({ outcome: "rejected", reason: "share_unavailable" });
  });

  test("the whole result is public in the group, even after the member session was marked private", async () => {
    const f = await shared();
    const ada = member(1, "Ada");
    const row = await f.settled(f.submit(ada, "show me"));
    const session = f.ledger.openSession({ userId: X, agentOwnerId: AGENT_OWNER, agentId: f.agent.agentId, connectionScope: row.connectionScope, conversationId: `g1#member:${ada.subjectId}` });
    f.ledger.markSessionTainted(session.scopeKey, session.epoch);
    f.finishAll("completed", "FULL-TEXT-FOR-EVERYONE");
    await f.pump(() => f.texts(row.intakeId).some(d => d.dedupeKey === "result"));
    const out = f.texts(row.intakeId);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: "result", targetKind: "conversation", audience: "public", dedupeKey: "result" });
    expect(out.some(d => d.targetKind === "direct" || d.targetKind === "robot" || d.dedupeKey.endsWith(":private"))).toBe(false);
    expect(f.bodyOf(row.intakeId, "result")).toContain("FULL-TEXT-FOR-EVERYONE");
  });

  test("a question is asked in the group and addressed to the requester, with no private copy", async () => {
    const f = await shared();
    const row = await f.settled(f.submit(member(1, "Ada"), "need input"));
    await until(() => f.dispatches.length === 1);
    f.state.await.resolve({ status: "running", waitingStatus: "waiting_user", resultText: "Which project?" });
    f.state.await = Promise.withResolvers();
    await f.pump(() => f.texts(row.intakeId).some(d => d.kind === "question"));
    const questions = f.texts(row.intakeId).filter(d => d.kind === "question");
    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatchObject({ targetKind: "conversation", audience: "public" });
    const text = f.bodyOf(row.intakeId, "question:1");
    expect(text.startsWith("@Ada ")).toBe(true);
    expect(text).toContain("Which project?");
    // Only Ada's answer reaches that task.
    const reply = await f.settled(f.submit(member(1, "Ada"), "the roadmap"));
    expect(reply).toMatchObject({ outcome: "reply", requestId: row.requestId });
  });
});

describe("delivery plans", () => {
  test("sharedPlan: full text to the group; questions and waiting states are addressed to the requester", () => {
    expect(sharedPlan("result", "RESULT", "Ada")).toEqual({ targetKind: "conversation", audience: "public", text: "RESULT", dedupeSuffix: "" });
    expect(sharedPlan("question", "Which?", "Ada").text).toBe("@Ada Which?");
    expect(sharedPlan("approval_needed", "wait", " Ada ").text).toBe("@Ada wait");
    expect(sharedPlan("question", "Which?", "").text).toBe("Which?");
    expect(sharedPlan("failure", "boom", "Ada").text).toBe("boom");
  });
});

// ---------------------------------------------------------------------------------------------------------------- sender probe

describe("the sender probe for account sharing", () => {
  const settings = (over: Partial<{ channelTaskAccess: "allowlist" | "bound_users"; channelTaskUsers: string[] }> = {}) => ({ channelTaskAccess: "allowlist" as const, channelTaskUsers: [] as string[], ...over });
  const accounts = (enabled: Record<string, boolean>) => ({
    getUser: (id: string) => enabled[id] === undefined ? null : ({ userId: id, enabled: enabled[id] }),
    dingtalkBindings: () => ({ resolve: () => { throw new Error("the sender's own binding must not be consulted"); } }),
  }) as never;
  const input = (over: Partial<SubmitIntakeInput> = {}): SubmitIntakeInput => ({
    provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "c", installationId: "i", conversationId: "g", conversationKind: "group", messageId: "m",
    sender: member(1), agentOwnerId: AGENT_OWNER, agentId: "a", agentRevision: 1, text: "t", capabilitySource: { accountId: X, pluginIds: ["a1"], bindingEpoch: 1 }, ...over,
  });

  test("an unbound member sees the source account as bound; personalExecution follows the source's admission", () => {
    expect(inspectChannelSender(input(), accounts({ [X]: true }), settings({ channelTaskAccess: "bound_users" }))).toEqual({ bound: true, personalExecution: true });
    expect(inspectChannelSender(input(), accounts({ [X]: true }), settings())).toEqual({ bound: true, personalExecution: false });
    expect(inspectChannelSender(input(), accounts({ [X]: true }), settings({ channelTaskUsers: [X] }))).toEqual({ bound: true, personalExecution: true });
  });
  test("a disabled or unknown source, a forged account host and a non-DingTalk probe are not bound", () => {
    expect(inspectChannelSender(input(), accounts({ [X]: false }), settings())).toEqual({ bound: false, personalExecution: false });
    expect(inspectChannelSender(input(), accounts({}), settings())).toEqual({ bound: false, personalExecution: false });
    expect(inspectChannelSender(input({ hostAccountId: U1 }), accounts({ [X]: true }), settings({ channelTaskAccess: "bound_users" }))).toEqual({ bound: false, personalExecution: false });
    expect(inspectChannelSender(input({ hostAccountId: U1, capabilitySource: { accountId: U1, pluginIds: ["a1"], bindingEpoch: 1 } }), accounts({ [U1]: true }), settings({ channelTaskAccess: "bound_users" })))
      .toEqual({ bound: true, personalExecution: true });
  });
  test("services are the source's selected plugins only", async () => {
    const f = await world();
    // X has no connected accounts, so the shared list is empty rather than the sender's or the unshared plugins'.
    expect(inspectChannelSender(input(), accounts({ [X]: true }), settings({ channelTaskAccess: "bound_users" }), f.root)).toEqual({ bound: true, personalExecution: true, services: [] });
  });
});

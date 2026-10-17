// R6-3: a group that shares plugins. A member's message runs as the member (their own task); a plugin action the member cannot run with
// their own connection is executed under the share source's connection when the share's confirmed level covers it, and the result returns to
// the member's run. REAL: PersonalToolsService + PersonalControlStore + the parent port + Registry installation re-check + plugin_audit.
// Only the provider driver is a recording double (see tests/helpers/shared-plugin-world.ts); the legacy "run the whole task as the source
// account" path (#handleShared / delegatedPolicy / capabilitySource) no longer exists.
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HIGH_LEVEL_ACTIONS } from "../src/accounts/personal-tools/control-validation.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { setLogWriterForTest } from "../src/observability/logger.ts";
import { writeSettings } from "../src/config/settings.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { PluginRegistry } from "../src/plugins/registry.ts";
import { Registry } from "../src/storage/registry.ts";
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
import { writePluginPackage } from "./helpers/plugin-package.ts";
import { MEMBER, OTHER, READ_ACTION, SOURCE, WRITE_ACTION, sharedPluginWorld, type SharedPluginWorld } from "./helpers/shared-plugin-world.ts";

const X = "11111111-1111-4111-8111-111111111111";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { HIGH_LEVEL_ACTIONS.clear(); for (const cleanup of cleanups.splice(0).reverse()) { try { await cleanup(); } catch { /* best effort */ } } });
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
const admit = (w: World, extra: { messageId?: string; installation?: { installationId: string; hostAccountId: string } } = {}) => w.service.admitChannelTask(X, {
  source: { provider: "dingtalk", connectionScope: "dingtalk:app:corp", conversationId: "g1", messageId: extra.messageId ?? randomUUID() },
  agent: { ownerAccountId: w.owner, agentId: w.agent.agentId, revision: w.agent.revision },
  input: "do the thing", policy: { revision: 1, catalogRevision: 1, actionIds: ALL_ACTIONS }, idempotencyKey: randomUUID(),
  ...(extra.installation === undefined ? {} : { installation: extra.installation }),
});
const waitDispatch = async (w: World, count: number) => { await until(() => w.dispatches.length >= count); return w.dispatches[count - 1]!; };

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
    expect((run.run.input as { instructions: string[] }).instructions.join("\n")).toContain("本群共享了插件 dws（只读）");
  });

  test("an action of a plugin the group does not share is not delegated", async () => {
    const w = await sharedPluginWorld(cleanups, { plugins: ["a1"] });
    const requestId = await open(w);
    const { pre } = await w.act(await w.bind(), "c1", READ_ACTION);
    expect(pre).toMatchObject({ status: "deny", code: "personal_authority_changed" });
    expect(w.driverCalls).toEqual([]);
    expect(w.audit()).toEqual([]);
    expect(await routeStep(w, requestId)).toEqual([]);
  });
});

describe("(a) a member with their own connection keeps their own identity", () => {
  test("the member's connection executes the call; nothing is delegated or audited", async () => {
    const w = await sharedPluginWorld(cleanups, { memberConnected: true });
    const requestId = await open(w);
    const { events } = await w.act(await w.bind(), "c1", READ_ACTION);
    expect(w.terminal(events)?.kind).toBe("completed");
    expect(w.driverCalls).toMatchObject([{ userId: MEMBER, requestId }]);
    expect(w.audit()).toEqual([]);
    expect((await routeStep(w, requestId))[0]!.detail).toMatchObject({ identity: "self", reason: "self_connected" });
  });

  test("a write needs no share at all: the member's own approval path runs and the sharer is never involved", async () => {
    const w = await sharedPluginWorld(cleanups, { memberConnected: true, level: "write" });
    const requestId = await open(w);
    const run = await w.bind();
    const controller = new AbortController();
    const pending = w.act(run, "w1", WRITE_ACTION, controller.signal);
    await until(async () => (await w.service.task(MEMBER, requestId)).approvals.length > 0);
    // caller_exact: the member's own owner-approval hold; the sharer's connection was never used and nothing was audited.
    expect(w.driverCalls).toEqual([]);
    expect(w.audit()).toEqual([]);
    expect((await routeStep(w, requestId))[0]!.detail).toMatchObject({ identity: "self", reason: "self_connected" });
    controller.abort();
    await pending;
  });
});

describe("(b)/(c) a write above the confirmed level never reaches the sharer; the member is asked to connect", () => {
  test("not installed by the member: denied at once and the connect hook names the plugin", async () => {
    const w = await sharedPluginWorld(cleanups, { level: "read" });
    const requestId = await open(w);
    const { pre, events } = await w.act(await w.bind(), "w1", WRITE_ACTION);
    expect(pre).toMatchObject({ status: "deny", code: "personal_authority_changed" });
    expect(events).toEqual([]);
    expect(w.driverCalls).toEqual([]);
    expect(w.service.connectionNeeded(MEMBER, requestId)).toBe("dws");
    expect(w.audit()).toMatchObject([{ actionId: "dws.todo.self.create", level: "write", outcome: "refused_level_above_confirmed", principalAccountId: SOURCE, requesterSubjectId: "staff-ada-1001" }]);
    expect((await routeStep(w, requestId))[0]!.detail).toMatchObject({ identity: "shared", reason: "refused_shared_plugin", level: "write" });
  });

  test("installed but not connected: the call waits for the member's own account (scene D) and nothing runs on the sharer", async () => {
    const w = await sharedPluginWorld(cleanups, { level: "read", memberInstalled: true });
    const requestId = await open(w);
    const run = await w.bind();
    const controller = new AbortController();
    const pending = w.act(run, "w1", WRITE_ACTION, controller.signal);
    await until(() => w.service.connectionNeeded(MEMBER, requestId) === "dws");
    expect(w.driverCalls).toEqual([]);
    controller.abort();
    expect((await pending).pre).toMatchObject({ status: "deny" });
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
    expect((await lower.act(await lower.bind(), "h1", WRITE_ACTION)).pre).toMatchObject({ status: "deny", code: "personal_authority_changed" });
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
  test("a source that was disabled after the run began is refused and the member is asked to connect", async () => {
    const w = await sharedPluginWorld(cleanups, { memberInstalled: true });
    const requestId = await open(w);
    const run = await w.bind();
    w.enabled.delete(SOURCE);
    const controller = new AbortController();
    const pending = w.act(run, "c1", READ_ACTION, controller.signal);
    await until(() => w.service.connectionNeeded(MEMBER, requestId) === "dws");
    controller.abort();
    await pending;
    expect(w.driverCalls).toEqual([]);
    expect(w.audit()).toMatchObject([{ outcome: "refused_source_disabled", principalAccountId: SOURCE }]);
  });

  test("a source that is disabled before the run starts mounts no layer at all", async () => {
    const w = await sharedPluginWorld(cleanups);
    w.enabled.delete(SOURCE);
    const requestId = await open(w);
    const { pre } = await w.act(await w.bind(), "c1", READ_ACTION);
    expect(pre).toMatchObject({ status: "deny" });
    expect((await w.steps(requestId)).some(step => step.kind === "plugins.shared")).toBe(false);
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
    const request = (await w.service.task(MEMBER, requestId)).request;
    expect(request.source.installation).toEqual({ installationId: w.installation().installationId, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID });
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

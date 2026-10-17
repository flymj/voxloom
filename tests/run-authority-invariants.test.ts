// G1 regression baseline: asserts current behaviour; inconsistencies are recorded with NOTE, not fixed.
//
// One table-driven describe per admission kind (docs/superpowers/plans/2026-10-14-run-authority-g0-g1.md, "G0 不变量矩阵"). Every row asserts,
// through public behaviour only, four things: the principal (whose account / claims / snapshot the run uses), who may confirm or decide,
// who receives the results, and which gates are closed. Fixtures are copied (not shared) from the suites named at each row, so this file
// passes before and after the G1 refactor of service / coordinator / console-server / dispatcher.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decideWorkbenchAdmission, resolveWorkbenchSender } from "../src/accounts/personal-tools/channel-admission.ts";
import { ChannelTaskCoordinator, type ChannelTaskCoordinatorPorts } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID, type ChannelSender, type SubmitIntakeInput } from "../src/accounts/personal-tools/channel-ledger.ts";
import { mcpConfirmationText } from "../src/accounts/personal-tools/channel-messages.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { McpApprovals } from "../src/accounts/personal-tools/mcp-approvals.ts";
import { PersonalScheduleHost, type ScheduleHostOptions } from "../src/accounts/personal-tools/schedule-host.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import type { TaskDelegation } from "../src/accounts/personal-tools/team-snapshot.ts";
import { normalizeDingTalkCallback } from "../src/channels/dingtalk/payload.ts";
import { CodingTaskService } from "../src/coding/task-service.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { resolvePaths, type VoxLoomPaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { writeSettings, type McpServerConfig } from "../src/config/settings.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { createSharedMcpConfirmationRouter, type SharedMcpPrompt, type SharedMcpRunContext } from "../src/dispatch/shared-mcp-confirm.ts";
import type { InstallationSharedMcpServer } from "../src/domain.ts";
import type { McpMountHost } from "../src/mcp/mount-host.ts";
import type { McpGrantRestriction } from "../src/mcp/mount-server.ts";
import { sharedMcpFingerprint } from "../src/mcp/shared-mcp.ts";
import { PluginRegistry } from "../src/plugins/registry.ts";
import { Registry } from "../src/storage/registry.ts";
import { PersonalTraceStore } from "../src/trace/trace-store.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";
import { groupSelfRunWorld, MEMBER_ACCOUNT, OPEN_STAFF, REGISTERED_STAFF, SHARE_SOURCE, type GroupSelfRunWorld } from "./helpers/group-self-run.ts";
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
import { writePluginPackage } from "./helpers/plugin-package.ts";

const X = "11111111-1111-4111-8111-111111111111";
const U1 = "22222222-2222-4222-8222-222222222222";
const Y = "33333333-3333-4333-8333-333333333333";
setDefaultTimeout(30_000); // the stub-executor worlds install plugins on disk; a loaded machine needs headroom
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) { try { await cleanup(); } catch { /* best effort */ } } });
const until = async (check: () => boolean | Promise<boolean>) => { for (let i = 0; i < 400; i += 1) { if (await check()) return; await Bun.sleep(10); } throw new Error("timeout"); };

type Dispatch = Parameters<PersonalExecutorLink["dispatchRun"]>[0];
const ALL_ACTIONS = ["a1.ci.run.get", "a1.workitem.get", "acode.project.get", "dws.doc.fetch", "dws.doc.search", "dws.todo.self.create"] as never;
const pluginIdsOf = (run: Dispatch) => run.plugins!.snapshot.map(entry => entry.ref.pluginId).sort();

// ------------------------------------------------------------------------------------------------------------------ stub-executor world
// Copied from tests/account-share-run.test.ts: real PersonalToolsService + control store; the executor link is a recording stub.

async function world(options: { agentOwner?: string } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "run-authority-")));
  cleanups.push(() => removeBuiltinFixture(root));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief.", mcpServers: ["notes"], knowloomKbs: ["kb-1"] });
  const agentB = registry.createAgent({ displayName: "Helper", modelId: "fixture.model", instructions: "Help." });
  const owner = options.agentOwner ?? X;

  const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
  const plugins = new PluginRegistry(store.plugins());
  for (const id of ["example", "other"]) {
    const pkg = await plugins.installDirectory(writePluginPackage(root, { id }));
    await plugins.activate(pkg.ref, 0);
    store.installations().setInstalled(X, id, { installed: true, expectedRevision: 0, idempotencyKey: `install-${id}` });
  }
  store.close();

  const enabled = new Set([X, U1, Y]);
  const dispatches: Dispatch[] = [];
  const state = { await: Promise.withResolvers<{ status: string; waitingStatus?: string; resultText?: string }>(), cancelled: 0 };
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async (args) => {
      dispatches.push(args);
      void args.personal?.bind({ runtimeRunId: `rt-${dispatches.length}`, executionRunId: `task-${dispatches.length}` });
      return { runRef: `ref-${dispatches.length}`, runtimeRunId: `rt-${dispatches.length}`, taskId: `task-${dispatches.length}` };
    },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "task-1" }),
    runStatus: async () => ({ status: "completed" }),
    cancelRun: async () => { state.cancelled += 1; },
    awaitRun: () => state.await.promise,
    releaseRun: () => {},
  };
  const calls = { knowledge: 0, mcp: 0, machines: 0 };
  const callable = { list: [{ ownerAccountId: X, agentId: agentB.agentId, revision: agentB.revision, name: "Helper", summary: "helps", maxTaskRuntimeSeconds: 300 }] as Array<never> };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: id => enabled.has(id),
    ownerDisplayName: id => id === X ? "Xavier" : null,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    machines: () => { calls.machines += 1; return { invoke: async () => ({}) } as never; },
    agentCalls: { callableAgents: () => callable.list },
    execution: {
      paths, loadAgent: (_p, ref) => registry.getAgent(ref.agentId),
      executor: { link: () => link, boundaryVerified: () => true },
      knowledge: async () => { calls.knowledge += 1; return { grant: { kbIds: ["kb-1"] }, close: async () => {} } as never; },
      mcp: { prepare: async () => { calls.mcp += 1; return null; }, list: () => [], tools: async () => ({ ok: false, reason: "failed" }), close: async () => {} } as never,
    },
  });
  cleanups.push(() => service.close());
  service.executorCallbacks();
  service.setChannelPublisher({ protectKnowledge: () => {} } as never);
  const finishAll = (status = "completed", resultText = "RESULT") => { state.await.resolve({ status, resultText }); state.await = Promise.withResolvers(); };
  return { root, registry, agent, agentB, owner, service, link, dispatches, state, calls, enabled, callable, finishAll };
}
type World = Awaited<ReturnType<typeof world>>;
const agentRef = (w: World) => ({ ownerAccountId: w.owner, agentId: w.agent.agentId, revision: w.agent.revision });
const waitDispatch = async (w: World, count: number) => { await until(() => w.dispatches.length >= count); return w.dispatches[count - 1]!; };
const delegation = (over: Partial<TaskDelegation> = {}): TaskDelegation => ({
  kind: "account_share", installationId: "inst-1", pluginIds: ["example"],
  requester: { subjectKind: "staff", subjectId: "staff-id1-9f3a", displayName: "Ada" }, ...over,
});
const member = (n: number, name = `Member${n}`): ChannelSender => ({ clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: `staff-id${n}-${1000 + n}`, displayName: name });

// ------------------------------------------------------------------------------------------------------------------ coordinator over the stub world
// Copied from tests/account-share-run.test.ts (shared()) and tests/personal-channel-coordinator.test.ts (own tasks, MCP confirmation).

type CoordinatorKind = "own" | "shared" | "workbench";
async function coordinatorWorld(kind: CoordinatorKind, options: { bound?: Record<string, string>; agentOwner?: string } = {}) {
  const w = await world({ agentOwner: options.agentOwner ?? (kind === "shared" ? PLATFORM_OWNER_ACCOUNT_ID : X) });
  const ledger = ChannelTaskLedger.open(w.root); cleanups.push(() => ledger.close());
  const bound = options.bound ?? {};
  let guestAsked = 0;
  const basePorts = (tasks: ChannelTaskCoordinatorPorts["tasks"] = w.service): ChannelTaskCoordinatorPorts => {
    const common = {
      ledger, tasks, owner: "t",
      loadAgent: (ref: { agentId: string }) => w.registry.getAgent(ref.agentId),
      policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: ALL_ACTIONS }),
      ...(kind === "shared" ? { guestAnswer: async () => { guestAsked += 1; return { answer: "guest", authenticationRequired: false }; } } : {}),
    };
    if (kind === "workbench") {
      return { ...common,
        resolveSender: (s: ChannelSender, intake: { hostAccountId: string; agentOwnerId: string; provider: string }) => intake.provider === "workbench" ? resolveWorkbenchSender(s, intake as never, id => w.enabled.has(id)) : null,
        admission: ({ userId, intake }: { userId: string; intake: never }) => decideWorkbenchAdmission({ userId, intake, userEnabled: w.enabled.has(userId) }) } as never;
    }
    return { ...common,
      resolveSender: (s: ChannelSender) => bound[s.subjectId] === undefined ? null : { userId: bound[s.subjectId]! },
      ...(kind === "shared" ? { resolveCapabilitySource: () => ({ accountId: X, pluginIds: ["example"] }) } : {}),
      admission: ({ userId }: { userId: string }) => w.enabled.has(userId) ? { allowed: true } : { allowed: false, reason: "sender_not_allowed" },
    } as never;
  };
  const coordinator = new ChannelTaskCoordinator(basePorts());
  let n = 0;
  const submit = (sender: ChannelSender, text: string, over: Partial<SubmitIntakeInput> = {}) => ledger.submitIntake({
    provider: kind === "workbench" ? "workbench" : "dingtalk",
    hostAccountId: kind === "workbench" ? X : PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", installationId: "inst-1",
    conversationId: "g1", conversationKind: kind === "workbench" ? "direct" : "group", messageId: `m-${++n}`, sender,
    agentOwnerId: w.owner, agentId: w.agent.agentId, agentRevision: w.agent.revision, ingressRobotCode: "robot", text,
    ...(kind === "shared" ? { capabilitySource: { accountId: X, pluginIds: ["example"], bindingEpoch: 1 } } : {}), ...over,
  }).intakeId;
  const pump = async (done: () => boolean, c: ChannelTaskCoordinator = coordinator) => {
    for (let i = 0; i < 300; i += 1) { await c.tick(); if (done()) return; await Bun.sleep(20); }
    throw new Error("pump timeout");
  };
  const settled = async (id: string, c?: ChannelTaskCoordinator) => { await pump(() => ledger.getIntake(id)?.state === "settled", c); return ledger.getIntake(id)!; };
  const deliveries = (id: string) => ledger.listDeliveries({ intakeId: id });
  const seen = new Map<string, string>();
  const bodyOf = (id: string, dedupe: string): string => {
    for (let more = true; more;) {
      const batch = [PLATFORM_OWNER_ACCOUNT_ID, X, U1, Y].flatMap(hostAccountId => ledger.claimDeliveries("test", { hostAccountId, limit: 100 }));
      more = batch.length > 0;
      for (const d of batch) { seen.set(`${d.intakeId}|${d.dedupeKey}`, d.text); ledger.settleDelivery("test", d.deliveryId, { status: "sent" }); }
    }
    const hit = seen.get(`${id}|${dedupe}`);
    if (hit === undefined) throw new Error(`no delivery ${dedupe}`);
    return hit;
  };
  return { ...w, ledger, coordinator, basePorts, submit, pump, settled, deliveries, bodyOf, guestAsked: () => guestAsked };
}

// ================================================================================================================== row 1
describe("row 1 Console private task (createTask)", () => {
  // Existing coverage: personal-task-flow.test.ts (real runtime). Matrix-only here: principal == requester == session user, others locked out.
  const create = (w: World, user = X, extra: Record<string, unknown> = {}) => w.service.createTask(user, { agent: agentRef(w), input: "console task", idempotencyKey: randomUUID(), ...extra } as never);

  test("principal and requester are the session user; no gate is closed", async () => {
    const w = await world();
    const view = await create(w);
    const run = await waitDispatch(w, 1);
    expect(view.request.userId).toBe(X);
    expect(view.request.source).toMatchObject({ provider: "web", conversationId: X });
    expect(view.delegatedRequester).toBeUndefined();
    // principal X: X's installed plugins are the run's snapshot, and the ordinary gates stay open.
    expect(pluginIdsOf(run)).toEqual(["example", "other"]);
    expect(run.machines).toBeDefined();
    expect(run.agents).toBeDefined();
    expect(run.self).toBeDefined();
    await until(() => w.calls.knowledge === 1 && w.calls.mcp === 1);
    expect(w.calls.knowledge).toBe(1);
    expect(w.calls.mcp).toBe(1);
  });

  test("another user cannot see, list, decide, reply to or cancel the task", async () => {
    const w = await world();
    const view = await create(w);
    const id = view.request.requestId;
    await waitDispatch(w, 1);
    await expect(w.service.task(U1, id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await w.service.tasks(U1, 20)).toEqual([]);
    expect((await w.service.tasks(X, 20)).map(t => t.request.requestId)).toEqual([id]);
    await expect(w.service.decideApproval(U1, id, "approval-1", 1, "approve")).rejects.toBeDefined();
    await expect(w.service.replyTask(U1, id, 1, "hijack")).rejects.toBeDefined();
    await expect(w.service.cancelTask(U1, id)).rejects.toBeDefined();
    expect(w.state.cancelled).toBe(0);
    expect(w.service.decideMcpConfirmation).toBeDefined();
    expect(await w.service.decideMcpConfirmation(U1, id, "ABCDEF", "approve")).toBe(false);
    // The owner still sees it, untouched.
    expect(["queued", "running"]).toContain((await w.service.task(X, id)).status);
  });

  test("the owner cancels their own task", async () => {
    const w = await world();
    const view = await create(w);
    await waitDispatch(w, 1);
    await w.service.cancelTask(X, view.request.requestId);
    expect((await w.service.task(X, view.request.requestId)).status).toBe("cancelled");
  });

  test("the same idempotency key from another user is a separate task for that user (no cross-account replay)", async () => {
    const w = await world();
    const key = randomUUID();
    const mine = await create(w, X, { idempotencyKey: key });
    await waitDispatch(w, 1);
    expect(await w.service.tasks(U1, 20)).toEqual([]);
    expect((await w.service.task(X, mine.request.requestId)).request.userId).toBe(X);
  });
});

// ================================================================================================================== row 2
describe("row 2 DingTalk own private task", () => {
  // Existing coverage: personal-channel-coordinator.test.ts (direct/group deliveries, write-tier MCP confirmation by reply).
  const ADA = member(1, "Ada"), BEA = member(2, "Bea");

  test("a bound sender's task runs as the bound account; results go to the sender, not to other accounts", async () => {
    const f = await coordinatorWorld("own", { bound: { [ADA.subjectId]: X } });
    const id = f.submit(ADA, "hello");
    const row = await f.settled(id);
    expect(row).toMatchObject({ outcome: "task", userId: X });
    const run = await waitDispatch(f, 1);
    expect(pluginIdsOf(run)).toEqual(["example", "other"]); // X's own installation, no delegation filter
    expect(run.machines).toBeDefined();
    expect(run.agents).toBeDefined();
    const view = await f.service.task(X, row.requestId!);
    expect(view.request.userId).toBe(X);
    expect(view.request.source).toMatchObject({ provider: "dingtalk", conversationId: "g1" });
    expect(view.delegatedRequester).toBeUndefined();
    await expect(f.service.task(U1, row.requestId!)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(f.guestAsked()).toBe(0);
  });

  test("an unbound sender never runs as the bound account: it is parked with no task", async () => {
    const f = await coordinatorWorld("own", { bound: { [ADA.subjectId]: X } });
    const id = f.submit(BEA, "hello");
    await f.pump(() => f.ledger.getIntake(id)?.outcome === "pending_binding");
    expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "pending_binding", userId: null });
    expect(f.dispatches).toHaveLength(0);
    expect(await f.service.tasks(X, 20)).toEqual([]);
  });

  test("group with personal data: the group gets the safe summary, the full text goes privately to the sender", async () => {
    const f = await coordinatorWorld("own", { bound: { [ADA.subjectId]: X } });
    const first = await f.settled(f.submit(ADA, "warm up"));
    f.finishAll("completed", "WARM");
    await f.pump(() => f.deliveries(first.intakeId).some(d => d.dedupeKey.startsWith("result")));
    // The session turns private (a knowledge read) before the next task.
    const session = f.ledger.openSession({ userId: X, agentOwnerId: f.owner, agentId: f.agent.agentId, connectionScope: first.connectionScope, conversationId: "g1" });
    f.ledger.markSessionTainted(session.scopeKey, session.epoch);
    const id = f.submit(ADA, "personal question");
    await f.settled(id);
    f.finishAll("completed", "SECRET-FULL-TEXT");
    await f.pump(() => f.deliveries(id).filter(d => d.dedupeKey.startsWith("result")).length >= 2);
    const out = f.deliveries(id);
    expect(out.map(d => [d.dedupeKey, d.targetKind, d.audience])).toEqual([["result:private", "direct", "initiator"], ["result", "conversation", "conversation"]]);
    expect(out[0]!.recipient).toMatchObject({ subjectId: ADA.subjectId });
    expect(f.bodyOf(id, "result")).not.toContain("SECRET-FULL-TEXT");
    expect(f.bodyOf(id, "result:private")).toContain("SECRET-FULL-TEXT");
  });

  test("「确认 CODE」 decides only from the same sender; another member's reply changes nothing", async () => {
    const f = await coordinatorWorld("own", { bound: { [ADA.subjectId]: X } });
    const approvals = new McpApprovals();
    const proxied = new Proxy(f.service, {
      get(target, prop) {
        if (prop === "channelTaskOutcome") return async (u: string, id: string) => {
          const outcome = await target.channelTaskOutcome(u, id);
          const pending = approvals.firstPending(u, id);
          return pending === null ? outcome : { ...outcome, status: "waiting_for_approval" as const, mcpConfirmation: { approvalId: pending.approvalId, agentName: pending.agentName,
            serverId: pending.serverId, tool: pending.tool, argsSummary: pending.argsSummary, code: pending.code, minutes: 4 } };
        };
        if (prop === "decideMcpConfirmation") return async (u: string, id: string, code: string, decision: "approve" | "reject") => approvals.decideByCode(u, id, code, decision) !== null;
        const v = (target as unknown as Record<string | symbol, unknown>)[prop];
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const c = new ChannelTaskCoordinator(f.basePorts(proxied as never));
    const first = f.submit(ADA, "run it");
    await f.settled(first, c);
    const requestId = f.ledger.getIntake(first)!.requestId!;
    const created = approvals.create({ userId: X, requestId, agentName: "Assistant", serverId: "quotes", tool: "submit_order", argsSummary: '{"symbol":"AAPL"}' });
    const code = created.view.code;
    await f.pump(() => f.deliveries(first).filter(d => d.dedupeKey.startsWith("mcp:")).length >= 2, c);
    const out = f.deliveries(first).filter(d => d.dedupeKey.startsWith("mcp:"));
    const direct = out.find(d => d.targetKind === "direct")!, group = out.find(d => d.targetKind === "conversation")!;
    expect(direct.recipient).toMatchObject({ subjectId: ADA.subjectId });
    expect(f.bodyOf(first, direct.dedupeKey)).toBe(mcpConfirmationText({ agentName: "Assistant", serverId: "quotes", tool: "submit_order", argsSummary: '{"symbol":"AAPL"}', code, minutes: 4 }));
    expect(f.bodyOf(first, group.dedupeKey)).not.toContain(code); // the group sees the content-free line only

    // Bea (another member of the group) tries the code: nothing is decided.
    const foreign = f.submit(BEA, `确认 ${code}`);
    await f.settled(foreign, c);
    expect(approvals.list(X, requestId)[0]!.state).toBe("pending");
    expect(f.ledger.getIntake(foreign)).not.toMatchObject({ reason: "mcp_confirmed" });
    expect(f.ledger.getIntake(foreign)).toMatchObject({ userId: null });
    // Ada's own reply decides, on her task, as X.
    const mine = f.submit(ADA, `确认 ${code.toLowerCase()}`);
    await f.settled(mine, c);
    expect(f.ledger.getIntake(mine)).toMatchObject({ outcome: "command", reason: "mcp_confirmed", userId: X, requestId });
    expect(approvals.list(X, requestId)[0]!.state).toBe("approved");
    expect(await created.settled).toBe("approved");
  });
});

// ================================================================================================================== row 3
describe("row 3 group shared MCP (dispatcher foreground)", () => {
  // Existing coverage: dispatcher-shared-mcp.test.ts, shared-mcp-confirm.test.ts. Fixture copied from the former.
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
  const server = (patch: Partial<McpServerConfig> = {}) => ({
    serverId: "crm", label: "CRM", url: "https://crm.example.test/mcp", transport: "streamable-http" as const,
    auth: { kind: "none" as const }, readOnly: true, createdAt: new Date().toISOString(), ...patch,
  });
  const GRANT = { url: "http://127.0.0.1:4242/mcp", token: "T".repeat(43), servers: [{ serverId: "crm", label: "CRM", readOnly: true, tools: [{ name: "lookup", tier: "read" as const }] }] };

  function setup(options: { shared?: boolean; mode?: "none" | "mcp" | "account"; source?: string | null; sourceConfig?: ReturnType<typeof server> } = {}) {
    const f = makeDispatchFixture();
    const root = realpathSync(mkdtempSync(join(tmpdir(), "run-authority-mcp-")));
    roots.push(root);
    const paths: VoxLoomPaths = resolvePaths(root);
    writeSettings(paths, { mcpServers: [server()] });
    const bound = f.bind("conv", "Assistant", "Answer", { conversationKind: "group" });
    const config = options.sourceConfig ?? server();
    if (options.source) writeSettings(prepareAccountTenant(paths, options.source).paths, { mcpServers: [config] });
    const entry: InstallationSharedMcpServer = { serverId: "crm", tools: [{ name: "lookup", access: "read" }], fingerprint: sharedMcpFingerprint({ ...config, auth: config.auth }), confirmedAt: 1 };
    const sharing = options.shared === false ? bound : f.registry.setInstallationGroupSharing(bound.installationId, { mode: options.mode ?? "mcp", sourceAccountId: options.source ?? null, pluginIds: options.mode === "account" ? ["a1"] : [] }, bound.revision, "operator");
    // R6-1: shared tools exist only with a share source, so "none" has none (before, they sat inert in the legacy column)
    const installation = options.shared === false ? bound : options.mode === "none" ? sharing : f.registry.setInstallationSharedMcp(sharing.installationId, [entry], sharing.revision);
    const connection = f.registry.getConnection("c1")!;
    const event = normalizeDingTalkCallback("c1", JSON.stringify({
      conversationType: "2", conversationId: "conv", msgId: "msg-1", senderStaffId: "staff-1", senderId: "open-1",
      senderCorpId: "corp-1", senderNick: "Somebody", msgtype: "text", text: { content: "查一下客户" }, isInAtList: true,
    }), 1, connection).event;
    const prepares: Array<{ runRef: string; serverIds: readonly string[]; ownerAccountId: string; restrict?: McpGrantRestriction | undefined; confirmation?: unknown }> = [];
    const host = {
      list: () => [{ serverId: "crm", label: "CRM", readOnly: true, credentialConfigured: true }],
      tools: async () => ({ ok: false as const, reason: "failed" as const }),
      prepare: async (input: (typeof prepares)[number]) => { prepares.push(input); return { grant: GRANT, close: async () => {} }; },
      close: async () => {},
    } as unknown as McpMountHost;
    const confirmations = createSharedMcpConfirmationRouter({ send: prompt => dispatcher.sendSharedMcpPrompt(prompt), audit: () => {}, countApprovedSince: () => 0 });
    let submissions = 0;
    const traces = new PersonalTraceStore(root);
    const dispatcher: Dispatcher = new Dispatcher({
      ...f.dependencies, paths, trace: traces, sharedMcp: { host, ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, confirmations },
      privateTaskIntake: { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, port: { inspectSender: () => ({ bound: false, services: [] }) as never, async submit() { submissions++; return { created: true }; } } },
    });
    return { f, paths, installation, event, prepares, dispatcher, confirmations, submissions: () => submissions, traces };
  }

  test("owner scope is the platform; the grant is read-only with web off and only listed tools visible", async () => {
    const h = setup();
    h.f.registry.acceptEvent(h.event);
    await h.dispatcher.tick();
    expect(h.prepares).toHaveLength(1);
    const prepare = h.prepares[0]!;
    expect(prepare.ownerAccountId).toBe(PLATFORM_OWNER_ACCOUNT_ID);
    expect(prepare.serverIds).toEqual(["crm"]);
    expect(prepare.restrict).toMatchObject({ context: { installationId: h.installation.installationId, senderId: h.event.senderId } });
    expect([...prepare.restrict!.tools.get("crm")!]).toEqual([["lookup", "read"]]);
    const guard = prepare.restrict!.guard!;
    expect(guard("crm", "lookup")).toBe(true);
    expect(guard("crm", "delete")).toBe(false); // unlisted tool
    expect(guard("other", null)).toBe(false); // unlisted server
    const run = h.f.runtime.calls[0]!;
    expect(run.externalMcp).toEqual(GRANT);
    expect(run.webAccessEnabled).toBe(false);
    expect(run.requestedCapabilities).toEqual(["read"]);
  });

  test("mode mcp with source X mounts X's scope (X's server config), and withdrawing the source revokes the grant", async () => {
    // NOTE: the owner scope of the grant is X, but the run itself is still the host process: no personal plugin resources are attached.
    const sourceConfig = server({ url: "https://x-crm.example.test/mcp" });
    const h = setup({ source: X, sourceConfig });
    h.f.registry.acceptEvent(h.event);
    await h.dispatcher.tick();
    expect(h.prepares).toHaveLength(1);
    expect(h.prepares[0]!.ownerAccountId).toBe(X);
    const guard = h.prepares[0]!.restrict!.guard!;
    expect(guard("crm", "lookup")).toBe(true);
    writeSettings(prepareAccountTenant(h.paths, X).paths, { mcpServers: [server({ url: "https://other.example.test/mcp" })] });
    expect(guard("crm", "lookup")).toBe(false);
    writeSettings(prepareAccountTenant(h.paths, X).paths, { mcpServers: [sourceConfig] });
    expect(guard("crm", "lookup")).toBe(true);
    const current = h.f.registry.getInstallation(h.installation.installationId)!;
    h.f.registry.setInstallationGroupSharing(h.installation.installationId, { mode: "account", sourceAccountId: X, pluginIds: ["a1"] }, current.revision, "operator");
    expect(guard("crm", "lookup")).toBe(false);
    expect(h.f.runtime.calls[0]!).not.toHaveProperty("pluginResources");
  });

  test("R6-1: the restriction handed to the mount carries the CONFIRMED level; an operator-requested write under another account stays read until that account confirms", async () => {
    const sourceConfig = server({ url: "https://x-crm.example.test/mcp", readOnly: false });
    const h = setup({ source: X, sourceConfig });
    const id = h.installation.installationId;
    const share = h.f.registry.getInstallation(id)!;
    const config = { ...sourceConfig, auth: sourceConfig.auth };
    const asked = h.f.registry.setInstallationShareSource(id, {
      accountId: X, plugins: [], confirmations: [],
      mcp: [{ serverId: "crm", fingerprint: sharedMcpFingerprint(config), confirmedAt: 1, tools: [
        { name: "lookup", level: "read", requestedLevel: "read", confirmedLevel: "read" },
        { name: "submit", level: "write", requestedLevel: "write", confirmedLevel: "read" },
      ] }],
    }, share.revision, { actor: { kind: "operator", id: "ops" } });
    expect(asked.shareSource!.mcp[0]!.tools[1]).toMatchObject({ requestedLevel: "write", confirmedLevel: "read" });
    h.f.registry.acceptEvent(h.event);
    await h.dispatcher.tick();
    const pending = h.prepares[0]!.restrict!;
    // toolLevel(write) > confirmedLevel(read): the mount is told "read", under which a write-tier tool is neither visible nor callable
    expect([...pending.tools.get("crm")!]).toEqual([["lookup", "read"], ["submit", "read"]]);
    const confirmed = h.f.registry.confirmShareItems(id, X, [{ item: "mcp:crm/submit", level: "write" }], { acknowledged: ["share_write"] });
    expect(confirmed.shareSource!.mcp[0]!.tools[1]!.confirmedLevel).toBe("write");
    // a run already in flight keeps what it captured: its guard no longer matches the upgraded entry
    expect(pending.guard!("crm", "submit")).toBe(false);
    h.f.registry.acceptEvent({ ...h.event, transportEventId: "evt-2" });
    await h.dispatcher.tick();
    const later = h.prepares.at(-1)!.restrict!;
    expect([...later.tools.get("crm")!]).toEqual([["lookup", "read"], ["submit", "write"]]);
  });

  test("account sharing without an owner refuses rather than falling back to a foreground answer", async () => {
    const h = setup({ mode: "account" });
    const { inboxId } = h.f.registry.acceptEvent(h.event);
    await h.dispatcher.tick();
    expect(h.submissions()).toBe(0);
    expect(h.f.registry.getRun(inboxId)).toMatchObject({ resultText: expect.stringContaining("本群共享工具暂不可用"), status: "failed" });
    expect(h.prepares).toHaveLength(0);
    expect(h.f.runtime.calls).toHaveLength(0);
  });

  test("row 9 foreground shared read-only (public_read, no group share): no personal plugin resources and no external MCP", async () => {
    for (const variant of [{ shared: false }, { mode: "none" as const }]) {
      const h = setup(variant);
      h.f.registry.acceptEvent(h.event);
      await h.dispatcher.tick();
      const label = JSON.stringify(variant);
      expect(h.prepares, label).toEqual([]);
      expect(h.f.runtime.calls, label).toHaveLength(1);
      const run = h.f.runtime.calls[0]!;
      expect(run, label).not.toHaveProperty("externalMcp");
      expect(run, label).not.toHaveProperty("pluginResources");
      expect(run.sessionScopeId, label).toStartWith(`${h.installation.installationId}:foreground`);
      // No share closes web access; the host's configured value is kept.
      expect(run.webAccessEnabled, label).toBe(h.installation.webAccess === "on");
    }
  });

  test("O3/O2 every dispatcher group run writes exactly one authority.resolved, with principal host or the share source and the sender as requester", async () => {
    for (const variant of [{}, { shared: false }, { source: X }] as const) {
      const h = setup(variant);
      h.f.registry.acceptEvent(h.event);
      await h.dispatcher.tick();
      const label = JSON.stringify(variant);
      const files = h.traces.listOwners("installation", h.installation.installationId);
      expect(files, label).toHaveLength(1);
      const steps = h.traces.readFrom({ ownerKind: "installation", ownerId: h.installation.installationId, fileId: files[0]!.fileId }).steps;
      const resolved = steps.filter(step => step.kind === "authority.resolved");
      expect(resolved, label).toHaveLength(1);
      const detail = resolved[0]!.detail as { principal: Record<string, unknown>; requester: Record<string, unknown> };
      expect(detail.principal, label).toEqual("source" in variant
        ? { kind: "account", account_id: X } : { kind: "host", account_id: PLATFORM_OWNER_ACCOUNT_ID });
      expect(detail.requester, label).toMatchObject({ kind: "channel_member", subject_id: h.event.senderId });
      expect(steps.findIndex(step => step.kind === "authority.resolved"), label).toBeLessThan(steps.findIndex(step => step.kind === "run.prepared"));
    }
  });

  test("the confirmation is bound to the initiating sender, conversation and run (router)", async () => {
    const prompts: SharedMcpPrompt[] = [];
    const audits: string[] = [];
    const router = createSharedMcpConfirmationRouter({ send: p => { prompts.push(p); }, audit: (_i, d) => { audits.push(d.outcome); }, countApprovedSince: () => 0 });
    const context: SharedMcpRunContext = { installationId: "inst-1", connectionId: "c1", conversationId: "conv", senderId: "staff-1", senderDisplayName: "小王", hostLabel: "平台" };
    router.register("run-1", context);
    const pending = router.port.request({ runRef: "run-1", serverId: "crm", tool: "submit", argsSummary: "id=7", signal: new AbortController().signal });
    await Bun.sleep(5);
    const code = /确认 ([A-Z0-9]{6})」/u.exec(prompts[0]!.text)![1]!;
    const reply = (text: string, patch: Record<string, string> = {}) => ({ connectionId: "c1", conversationId: "conv", senderId: "staff-1", text, ...patch });
    expect(prompts[0]!.text).toContain("@小王");
    expect(prompts[0]!.context).toMatchObject({ connectionId: "c1", conversationId: "conv" });
    expect(router.decideReply(reply(`确认 ${code}`, { senderId: "staff-2" }))).toBeNull();
    expect(router.decideReply(reply(`确认 ${code}`, { conversationId: "other" }))).toBeNull();
    expect(router.decideReply(reply(`确认 ${code}`, { connectionId: "c2" }))).toBeNull();
    expect(audits).toEqual(["requested"]);
    expect(router.decideReply(reply(`确认 ${code}`))).toBe("approved");
    await expect(pending).resolves.toBe("approved");
    expect(audits).toEqual(["requested", "approved"]);
    // An unregistered run is rejected outright.
    await expect(router.port.request({ runRef: "ghost", serverId: "crm", tool: "submit", argsSummary: "", signal: new AbortController().signal })).resolves.toBe("rejected");
  });
});

// ================================================================================================================== row 4
describe("row 4 account share (delegation)", () => {
  // Existing coverage: account-share-run.test.ts. Matrix: principal X, requester kept, public delivery, every gate closed.
  const admit = (w: World, over: { delegation?: TaskDelegation; messageId?: string } = {}) => w.service.admitChannelTask(X, {
    source: { provider: "dingtalk", connectionScope: "dingtalk:app:corp", conversationId: "g1", messageId: over.messageId ?? randomUUID() },
    agent: agentRef(w), input: "do the thing", policy: { revision: 1, catalogRevision: 1, actionIds: ALL_ACTIONS }, idempotencyKey: randomUUID(),
    ...(over.delegation === undefined ? {} : { delegation: over.delegation }),
  });

  test("principal is the source account X; the requester is kept on the task, only X can see it", async () => {
    const w = await world();
    const view = await admit(w, { delegation: delegation() });
    const run = await waitDispatch(w, 1);
    expect(view.request.userId).toBe(X);
    expect(view.delegatedRequester).toEqual({ displayName: "Ada", subjectSuffix: "9f3a", installationId: "inst-1" });
    expect(pluginIdsOf(run)).toEqual(["example"]); // only the shared plugin, not X's whole installation
    expect((await w.service.task(X, view.request.requestId)).delegatedRequester).toEqual(view.delegatedRequester!);
    await expect(w.service.task(U1, view.request.requestId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await w.service.tasks(U1, 20)).toEqual([]);
    // The requester has no account-side power: confirming an MCP code or cancelling as another account does nothing.
    expect(await w.service.decideMcpConfirmation(U1, view.request.requestId, "ABCDEF", "approve")).toBe(false);
    await expect(w.service.cancelTask(U1, view.request.requestId)).rejects.toBeDefined();
    expect(w.state.cancelled).toBe(0);
  });

  test("every gate is closed: MCP, knowledge, machines, agent_call, self writes, schedules and skill writes", async () => {
    const w = await world();
    await admit(w); // control task proves the gates are otherwise open
    const control = await waitDispatch(w, 1);
    await until(() => w.calls.knowledge === 1 && w.calls.mcp === 1);
    expect(control.machines).toBeDefined();
    expect(control.agents).toBeDefined();
    const before = { ...w.calls };
    await admit(w, { delegation: delegation() });
    const run = await waitDispatch(w, 2);
    expect(run.mcp).toBeUndefined();
    expect(run.knowledge).toBeUndefined();
    expect(run.machines).toBeUndefined();
    expect(run.agents).toBeUndefined();
    expect(w.calls).toEqual(before);
    const ctx = { runId: "rt-2", callId: "c1", signal: new AbortController().signal } as never;
    for (const operation of ["update_config", "schedule_create", "schedule_list", "mcp_list", "mcp_tools"]) {
      await expect(run.self!.invoke(operation as never, {}, ctx)).rejects.toMatchObject({ code: "self_unavailable" });
    }
    for (const operation of ["install", "enable"]) await expect(run.skills!.invoke(operation as never, {}, ctx)).rejects.toMatchObject({ code: "self_unavailable" });
    // NOTE: the executor input of a delegated run names no Agent MCP servers or knowledge bases either.
    expect((run.input as { mcpServers?: unknown }).mcpServers).toBeUndefined();
    expect((run.input as { knowloomKbs?: unknown }).knowloomKbs).toBeUndefined();
  });

  test("write actions are dropped from the policy (the requester cannot approve them)", async () => {
    const w = await world();
    const view = await admit(w, { delegation: delegation({ pluginIds: ["a1"] }) });
    expect(view.request.policy.actionIds).toEqual(["a1.ci.run.get", "a1.workitem.get", "acode.project.get"]);
    expect(view.request.policy.actionIds).not.toContain("dws.todo.self.create");
  });

  describe("through the coordinator", () => {
    test("results are public in the group, questions are addressed to the requester, nothing is sent privately", async () => {
      const f = await coordinatorWorld("shared");
      const ada = member(1, "Ada");
      const asked = f.submit(ada, "need input");
      const row = await f.settled(asked);
      expect(row).toMatchObject({ outcome: "task", userId: X });
      await until(() => f.dispatches.length === 1);
      f.state.await.resolve({ status: "running", waitingStatus: "waiting_user", resultText: "Which project?" });
      f.state.await = Promise.withResolvers();
      await f.pump(() => f.deliveries(asked).some(d => d.kind === "question"));
      const question = f.deliveries(asked).find(d => d.kind === "question")!;
      expect(question).toMatchObject({ targetKind: "conversation", audience: "public" });
      expect(f.bodyOf(asked, "question:1").startsWith("@Ada ")).toBe(true);
      // Ada answers; the task finishes with the full text, public.
      const reply = await f.settled(f.submit(ada, "the roadmap"));
      expect(reply).toMatchObject({ outcome: "reply", requestId: row.requestId });
      f.finishAll("completed", "SHARED-FULL");
      await f.pump(() => f.deliveries(asked).some(d => d.dedupeKey === "result"));
      expect(f.deliveries(asked).filter(d => d.kind === "result")).toMatchObject([{ targetKind: "conversation", audience: "public" }]);
      expect(f.deliveries(asked).some(d => d.targetKind === "direct" || d.dedupeKey.endsWith(":private"))).toBe(false);
      expect(f.bodyOf(asked, "result")).toContain("SHARED-FULL");
    });

    test("a bound member is still admitted as the source account X, never as their own account", async () => {
      const f = await coordinatorWorld("shared", { bound: { [member(2).subjectId]: U1 } });
      const row = await f.settled(f.submit(member(2, "Bea"), "hi"));
      expect(row).toMatchObject({ outcome: "task", userId: X });
      expect(await f.service.tasks(U1, 20)).toEqual([]);
      expect((await f.service.task(X, row.requestId!)).delegatedRequester).toMatchObject({ displayName: "Bea" });
    });
  });
});

// ================================================================================================================== gap 2
describe("gap: delegated #liveTask matches the sender and is checked against the principal", () => {
  const ada = member(1, "Ada"), bea = member(2, "Bea");

  test("another member can neither cancel nor continue a member's live task; each gets their own", async () => {
    const f = await coordinatorWorld("shared");
    const a = await f.settled(f.submit(ada, "ada task"));
    expect(f.dispatches).toHaveLength(1);
    // Bea cancels: she has no live task of her own.
    const cancel = await f.settled(f.submit(bea, "取消"));
    expect(cancel).toMatchObject({ outcome: "command", reason: "nothing_to_cancel" });
    expect(cancel.requestId).toBeNull();
    expect(f.state.cancelled).toBe(0);
    expect(["queued", "running"]).toContain((await f.service.task(X, a.requestId!)).status);
    // Bea writes: a new task, not a reply to Ada's.
    const talk = await f.settled(f.submit(bea, "continue please"));
    expect(talk.outcome).toBe("task");
    expect(talk.requestId).not.toBe(a.requestId);
    expect(f.dispatches).toHaveLength(2);
    // Both tasks are the principal's (X); the requester differs.
    const viewA = await f.service.task(X, a.requestId!), viewB = await f.service.task(X, talk.requestId!);
    expect(viewA.delegatedRequester).toMatchObject({ displayName: "Ada", subjectSuffix: "1001" });
    expect(viewB.delegatedRequester).toMatchObject({ displayName: "Bea", subjectSuffix: "1002" });
    // Ada, on the other hand, is told her task is in progress rather than getting a second one.
    expect(await f.settled(f.submit(ada, "more"))).toMatchObject({ outcome: "rejected", reason: "task_in_progress" });
    // Ada's own cancel ends exactly her task.
    expect(await f.settled(f.submit(ada, "取消"))).toMatchObject({ outcome: "command", reason: "cancelled", requestId: a.requestId });
    expect((await f.service.task(X, a.requestId!)).status).toBe("cancelled");
    expect(["queued", "running"]).toContain((await f.service.task(X, talk.requestId!)).status);
  });

  test("a question is answered only by its asker, even when the other member is bound to an account", async () => {
    const f = await coordinatorWorld("shared", { bound: { [bea.subjectId]: U1 } });
    const asked = f.submit(ada, "need input");
    const row = await f.settled(asked);
    await until(() => f.dispatches.length === 1);
    f.state.await.resolve({ status: "running", waitingStatus: "waiting_user", resultText: "Which?" });
    f.state.await = Promise.withResolvers();
    await f.pump(() => f.deliveries(asked).some(d => d.kind === "question"));
    const intruder = await f.settled(f.submit(bea, "my answer"));
    expect(intruder.outcome).toBe("task"); // a task of her own, not a reply
    expect(intruder.userId).toBe(X); // principal X even though Bea is bound to U1
    expect(intruder.requestId).not.toBe(row.requestId);
    expect((await f.service.task(X, row.requestId!)).status).toBe("waiting_for_input");
    const real = await f.settled(f.submit(ada, "the roadmap"));
    expect(real).toMatchObject({ outcome: "reply", requestId: row.requestId });
  });

  test("the live task is checked against the resolved principal: a source that now resolves to another account hides it", async () => {
    // NOTE: #liveTask requires the row's userId to equal the freshly resolved user. If the share source changes mid-task, the
    // sender no longer sees the old task (取消 says nothing_to_cancel) even though it is still running for X.
    const f = await coordinatorWorld("shared");
    const a = await f.settled(f.submit(ada, "ada task"));
    expect(a.userId).toBe(X);
    const moved = new ChannelTaskCoordinator({ ...f.basePorts(), resolveCapabilitySource: () => ({ accountId: Y, pluginIds: ["example"] }) } as never);
    const cancel = await f.settled(f.submit(ada, "取消"), moved);
    expect(cancel).toMatchObject({ outcome: "command", reason: "nothing_to_cancel" });
    expect(f.state.cancelled).toBe(0);
    expect(["queued", "running"]).toContain((await f.service.task(X, a.requestId!)).status);
  });
});

// ================================================================================================================== row 5
describe("row 5 Workbench", () => {
  // Existing coverage: personal-channel-coordinator.test.ts "workbench intake", workbench-private-task-coordinator.test.ts.
  const account = (id: string): ChannelSender => ({ clientId: "wb", corpId: id, subjectKind: "account", subjectId: id, displayName: "Ada" });

  test.each([
    ["the account is host and Agent owner", account(X), { hostAccountId: X, agentOwnerId: X }, () => true, { userId: X }],
    ["another account than the host", account(U1), { hostAccountId: X, agentOwnerId: X }, () => true, null],
    ["a foreign Agent owner", account(X), { hostAccountId: X, agentOwnerId: U1 }, () => true, null],
    ["a foreign host", account(X), { hostAccountId: U1, agentOwnerId: X }, () => true, null],
    ["corp id not equal to the account", { ...account(X), corpId: "corp" }, { hostAccountId: X, agentOwnerId: X }, () => true, null],
    ["a DingTalk staff sender", { ...account(X), subjectKind: "staff" as const }, { hostAccountId: X, agentOwnerId: X }, () => true, null],
    ["a disabled account", account(X), { hostAccountId: X, agentOwnerId: X }, () => false, null],
  ])("resolveWorkbenchSender: %s", (_name, sender, intake, enabled, expected) => {
    expect(resolveWorkbenchSender(sender, intake, enabled)).toEqual(expected);
  });

  test.each([
    [X, { hostAccountId: X, agentOwnerId: X }, true, { allowed: true }],
    [X, { hostAccountId: X, agentOwnerId: U1 }, true, { allowed: false, reason: "workbench_agent_not_own" }],
    [X, { hostAccountId: U1, agentOwnerId: X }, true, { allowed: false, reason: "workbench_agent_not_own" }],
    [X, { hostAccountId: X, agentOwnerId: X }, false, { allowed: false, reason: "workbench_user_disabled" }],
  ])("decideWorkbenchAdmission: user %s intake %j enabled=%s", (userId, intake, userEnabled, expected) => {
    expect(decideWorkbenchAdmission({ userId, intake, userEnabled })).toEqual(expected as never);
  });

  test("the signed-in account's task runs as that account; a foreign sender or Agent owner is refused and never runs", async () => {
    const f = await coordinatorWorld("workbench");
    const mine = await f.settled(f.submit(account(X), "hello"));
    expect(mine).toMatchObject({ outcome: "task", userId: X });
    const view = await f.service.task(X, mine.requestId!);
    expect(view.request.userId).toBe(X);
    expect(view.request.source).toMatchObject({ provider: "workbench" });
    expect(view.delegatedRequester).toBeUndefined();
    expect(f.dispatches).toHaveLength(1);
    expect(pluginIdsOf(f.dispatches[0]!)).toEqual(["example", "other"]);
    // Decisions for another account are refused at the service.
    await expect(f.service.decideApproval(U1, mine.requestId!, "approval-1", 1, "approve")).rejects.toBeDefined();
    await expect(f.service.task(U1, mine.requestId!)).rejects.toMatchObject({ code: "NOT_FOUND" });
    for (const [label, over] of [["sender is another account", { sender: account(U1) }], ["foreign Agent owner", { agentOwnerId: U1 }]] as const) {
      const id = f.submit(over.sender ?? account(X), label, "agentOwnerId" in over ? { agentOwnerId: over.agentOwnerId } : {});
      const row = await f.settled(id);
      expect(row, label).toMatchObject({ outcome: "rejected", reason: "workbench_identity_unavailable" });
      expect(row.requestId, label).toBeNull();
    }
    expect(f.dispatches).toHaveLength(1);
    expect((await f.service.tasks(U1, 20)).length).toBe(0);
  });

  test("results go to the signed-in account only, never to a public conversation", async () => {
    const f = await coordinatorWorld("workbench");
    const id = f.submit(account(X), "hello");
    await f.settled(id);
    f.finishAll("completed", "WB-RESULT");
    await f.pump(() => f.deliveries(id).some(d => d.kind === "result"));
    const out = f.deliveries(id).filter(d => d.kind === "result");
    expect(out).toHaveLength(1);
    expect(out[0]!.audience).not.toBe("public");
    expect(out[0]!.recipient).toMatchObject({ subjectKind: "account", subjectId: X });
    expect(f.bodyOf(id, out[0]!.dedupeKey)).toContain("WB-RESULT");
  });
});

// ================================================================================================================== row 6
describe("row 6 A2A", () => {
  // Existing coverage: agent-a2a-inbound.test.ts (real HTTP). Matrix: the key's account is the principal, tasks are scoped to the key.
  const admit = (w: World, token: string, user = X) => w.service.admitA2aTask(user, {
    source: { provider: "a2a", connectionScope: `a2a:${token}`, conversationId: `ctx-${token}`, messageId: randomUUID() },
    agent: agentRef(w), input: "a2a task", idempotencyKey: randomUUID(),
  });

  test("the task runs as the key's account with that account's plugins and open gates; others cannot see it", async () => {
    const w = await world();
    const view = await admit(w, "tok-a");
    const run = await waitDispatch(w, 1);
    expect(view.request.userId).toBe(X);
    expect(view.request.source).toMatchObject({ provider: "a2a", connectionScope: "a2a:tok-a" });
    expect(view.delegatedRequester).toBeUndefined();
    expect(pluginIdsOf(run)).toEqual(["example", "other"]);
    // NOTE: gates are those of the key account's own task (agent_call and machines stay open); the key only narrows which Agents may be called.
    expect(run.agents).toBeDefined();
    expect(run.machines).toBeDefined();
    await expect(w.service.task(U1, view.request.requestId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await w.service.tasks(U1, 20)).toEqual([]);
  });

  test("the inbound store scopes tasks to the key: another key sees nothing, the owning key sees its own", async () => {
    const w = await world();
    const view = await admit(w, "tok-a");
    const store = w.service.a2aInbound()!;
    store.upsertTask({ taskId: "t-1", contextId: "ctx-tok-a", tokenId: "tok-a", userId: X, ownerAccountId: X, agentId: w.agent.agentId, requestId: view.request.requestId, messageId: "m-1", taskJson: "{}", state: "working" });
    expect(store.getForToken("tok-b", "t-1")).toBeNull();
    expect(store.listForToken("tok-b", { limit: 10 })).toEqual([]);
    expect(store.getForToken("tok-a", "t-1")).toMatchObject({ userId: X, requestId: view.request.requestId });
    expect(store.listForToken("tok-a", { limit: 10 }).map(r => r.taskId)).toEqual(["t-1"]);
    // Another key cannot overwrite the row either.
    store.upsertTask({ taskId: "t-1", contextId: "ctx-tok-b", tokenId: "tok-b", userId: U1, ownerAccountId: X, agentId: w.agent.agentId, requestId: null, messageId: "m-x", taskJson: "{\"hijack\":1}", state: "completed" });
    expect(store.get("t-1")).toMatchObject({ tokenId: "tok-a", userId: X, state: "working" });
  });

  test("a non-A2A source is refused before anything is stored", async () => {
    const w = await world();
    await expect(w.service.admitA2aTask(X, { source: { provider: "dingtalk", connectionScope: "a2a:tok", conversationId: "c", messageId: "m" }, agent: agentRef(w), input: "x", idempotencyKey: randomUUID() }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(await w.service.tasks(X, 20)).toEqual([]);
  });
});

// ================================================================================================================== row 7
describe("row 7 Scheduled", () => {
  // Existing coverage: personal-schedule-host.test.ts. Fixture copied from it.
  const NOW = Date.parse("2026-10-07T00:00:00Z");
  function scheduleFixture() {
    const path = realpathSync(mkdtempSync(join(tmpdir(), "run-authority-schedule-")));
    cleanups.push(() => removeBuiltinFixture(path));
    const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
    cleanups.push(() => { try { control.close(); } catch { /* closed */ } });
    const store = control.schedules();
    const admitted: Array<{ userId: string; input: Record<string, unknown> }> = [];
    const enabledUsers = new Set([X, U1]);
    const options: ScheduleHostOptions = {
      store,
      admit: async (userId, input) => { admitted.push({ userId, input: { ...input } }); return { requestId: `req-${admitted.length}` }; },
      isUserEnabled: userId => enabledUsers.has(userId),
      agents: () => [{ ownerAccountId: X, agentId: "agent-1", revision: 7 }],
      loadAgent: () => ({ agentId: "agent-1", enabled: true, kind: "local", capabilityPacks: ["assistant"], modelId: "fixture.model", revision: 7 }) as never,
      resolveModel: () => {}, now: () => NOW,
    };
    const host = new PersonalScheduleHost(options);
    const create = (userId: string) => store.create({ userId, ownerAccountId: X, agentId: "agent-1", message: "run the check", schedule: { kind: "daily", time: "09:00", timezone: "Asia/Shanghai" },
      destination: { kind: "task_page" }, createdFromRequestId: "req-0", now: NOW });
    return { store, host, admitted, enabledUsers, create };
  }

  test("an occurrence is admitted as the schedule owner; a disabled owner is skipped and their schedules paused", async () => {
    const f = scheduleFixture();
    const mine = f.create(X), other = f.create(U1);
    f.enabledUsers.delete(X);
    expect(await f.host.tick(mine.nextRunAt! + 10)).toEqual({ fired: 1, skipped: 1 });
    expect(f.admitted.map(a => a.userId)).toEqual([U1]);
    expect(f.admitted[0]!.input).toMatchObject({ scheduleId: other.scheduleId, input: "run the check" });
    expect(f.store.listRuns(X, mine.scheduleId, 20).map(r => [r.outcome, r.reason])).toEqual([["skipped", "user_disabled"]]);
    expect(f.store.get(X, mine.scheduleId)).toMatchObject({ enabled: false, nextRunAt: null });
    expect(f.store.get(U1, other.scheduleId)).toMatchObject({ enabled: true });
    // A schedule is only visible to its owner.
    expect(f.store.get(X, other.scheduleId)).toBeNull();
    expect(f.store.listRuns(X, other.scheduleId, 20)).toEqual([]);
  });

  test("the admitted task is the owner's: routine source, no requester account, only the owner sees it", async () => {
    const w = await world();
    const scheduleId = randomUUID();
    const view = await w.service.admitScheduledTask(X, { scheduleId, scheduledFor: 1_800_000_000_000, agent: agentRef(w), input: "scheduled" });
    const run = await waitDispatch(w, 1);
    expect(view.request.userId).toBe(X);
    expect(view.request.source).toMatchObject({ provider: "routine", connectionScope: `routine:${scheduleId}`, conversationId: X });
    expect(view.delegatedRequester).toBeUndefined();
    expect(pluginIdsOf(run)).toEqual(["example", "other"]);
    await expect(w.service.task(U1, view.request.requestId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    // The same occurrence replays to the same task.
    const again = await w.service.admitScheduledTask(X, { scheduleId, scheduledFor: 1_800_000_000_000, agent: agentRef(w), input: "scheduled" });
    expect(again.request.requestId).toBe(view.request.requestId);
    // A disabled owner cannot be admitted at the service either.
    w.enabled.delete(X);
    await expect(w.service.admitScheduledTask(X, { scheduleId: randomUUID(), scheduledFor: 1_800_000_000_001, agent: agentRef(w), input: "scheduled" })).rejects.toBeDefined();
  });
});

// ================================================================================================================== row 8
describe("row 8 agent_call child", () => {
  // Existing coverage: agent-call-local.test.ts (real runtime). Matrix: the child is the parent's principal and nothing wider.
  const ctx = (toolCallId: string) => ({ toolCallId, signal: new AbortController().signal, deadlineAt: null }) as never;

  test("the child runs as the parent's account, is invisible to others, and starts with the same plugin snapshot", async () => {
    const w = await world();
    const parent = await w.service.createTask(X, { agent: agentRef(w), input: "parent", idempotencyKey: randomUUID() } as never);
    const parentRun = await waitDispatch(w, 1);
    const result = await parentRun.agents!.invoke("submit", { target: { agent_id: w.agentB.agentId, owner_account_id: X }, message: "please help" }, ctx("tool-1")) as { call_id: string };
    expect(result.call_id).toBeDefined();
    const childRun = await waitDispatch(w, 2);
    const detail = await w.service.task(X, parent.request.requestId);
    const childId = detail.collaboration!.children[0]!.childRequestId!;
    const child = await w.service.task(X, childId);
    expect(child.request.userId).toBe(X);
    expect(child.request.source).toMatchObject({ provider: "agent", conversationId: parent.request.requestId });
    expect(child.delegatedRequester).toBeUndefined();
    expect(child.collaboration?.parent).toMatchObject({ parentRequestId: parent.request.requestId });
    expect(pluginIdsOf(childRun)).toEqual(pluginIdsOf(parentRun));
    await expect(w.service.task(U1, childId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await w.service.tasks(U1, 20)).toEqual([]);
    expect(await w.service.decideMcpConfirmation(U1, childId, "ABCDEF", "approve")).toBe(false);
  });

  test("a target outside the callable set and another account's Agent are refused; no child is started", async () => {
    const w = await world();
    const parent = await w.service.createTask(X, { agent: agentRef(w), input: "parent", idempotencyKey: randomUUID() } as never);
    const run = await waitDispatch(w, 1);
    await expect(run.agents!.invoke("submit", { target: { agent_id: w.agent.agentId, owner_account_id: X }, message: "self?" }, ctx("tool-1"))).rejects.toMatchObject({ code: "agent_call_not_permitted" });
    await expect(run.agents!.invoke("submit", { target: { agent_id: w.agentB.agentId, owner_account_id: U1 }, message: "foreign owner" }, ctx("tool-2"))).rejects.toMatchObject({ code: "agent_call_not_permitted" });
    w.callable.list = [];
    await expect(run.agents!.invoke("submit", { target: { agent_id: w.agentB.agentId, owner_account_id: X }, message: "withdrawn" }, ctx("tool-3"))).rejects.toMatchObject({ code: "agent_call_not_permitted" });
    await Bun.sleep(30);
    expect(w.dispatches).toHaveLength(1);
    expect((await w.service.task(X, parent.request.requestId)).collaboration!.children).toEqual([]);
  });

  test("a delegated (account share) parent has no agent_call port at all, so a child can never widen a shared run", async () => {
    const w = await world();
    await w.service.admitChannelTask(X, {
      source: { provider: "dingtalk", connectionScope: "dingtalk:app:corp", conversationId: "g1", messageId: randomUUID() }, agent: agentRef(w), input: "x",
      policy: { revision: 1, catalogRevision: 1, actionIds: ALL_ACTIONS }, idempotencyKey: randomUUID(), delegation: delegation(),
    });
    const run = await waitDispatch(w, 1);
    expect(run.agents).toBeUndefined();
  });
});

// ================================================================================================================== gap 3
describe("gap: a coding task records the sender as its actor", () => {
  // Existing coverage: coding-task.test.ts. Minimal fixture copied from it.
  function codingWorld() {
    const root = mkdtempSync(join(tmpdir(), "run-authority-coding-"));
    const codeRoot = mkdtempSync(join(tmpdir(), "run-authority-repo-"));
    const registry = Registry.open(join(root, "registry.sqlite"));
    const workspaces = new WorkspaceManager(join(root, "workspaces"));
    cleanups.push(() => { workspaces.close(); registry.close(); rmSync(root, { recursive: true, force: true }); rmSync(codeRoot, { recursive: true, force: true }); });
    const agent = registry.createAgent({
      displayName: "Builder", instructions: "Build and verify.", modelId: "fixture:model", capabilityPacks: ["assistant", "coding"],
      limits: { maxConcurrentTasks: null, maxChildAgentsPerTask: 5, maxTaskRuntimeSeconds: 600, maxChildRuntimeSeconds: 180, maxToolCallsPerTask: 200 },
    });
    registry.createConnection({ connectionId: "c1", displayName: "DingTalk", clientId: `app-${randomUUID()}`, robotCode: "robot", secretRef: "dingtalk/c1", secretGeneration: 1 });
    registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "group-x", conversationKind: "group", displayName: "group-x", seenAt: 1 });
    const codingWorkspace = registry.createCodingWorkspace({ displayName: "Repository", rootPath: codeRoot });
    const installation = registry.bindGroup("c1", "group-x", agent.agentId, null, { codingWorkspaceId: codingWorkspace.codingWorkspaceId });
    const accept = (senderId: string, name: string, n: number) => registry.getInbox(registry.acceptEvent({
      provider: "dingtalk", connectionId: "c1", transportEventId: `event-${n}`, conversationId: "group-x", conversationKind: "group", conversationTitle: "group-x",
      senderId, senderDisplayName: name, senderKind: "human", mentioned: true, messageType: "text", text: `请修改 README ${n}`, occurredAt: 10 + n, receivedAt: 11 + n,
    }).inboxId)!;
    return { registry, workspaces, agent, installation, codingWorkspace, accept };
  }

  test("actorId, the permission snapshot's authorizedBy and the owner of the work are the sender who asked, per task", () => {
    const f = codingWorld();
    const service = new CodingTaskService(f.registry, f.workspaces);
    const admit = (inbox: ReturnType<typeof f.accept>) => service.admit({ installation: f.installation, inbox, agent: f.agent, codingWorkspace: f.codingWorkspace, admittedAt: 20 });
    const ada = admit(f.accept("staff-ada", "Ada", 1));
    const bea = admit(f.accept("staff-bea", "Bea", 2));
    expect(ada).toMatchObject({ actorId: "staff-ada", actorDisplayName: "Ada" });
    expect(bea).toMatchObject({ actorId: "staff-bea", actorDisplayName: "Bea" });
    expect(ada.taskId).not.toBe(bea.taskId);
    const store = f.workspaces.open(f.installation);
    for (const [task, sender] of [[ada, "staff-ada"], [bea, "staff-bea"]] as const) {
      const logical = store.getLogicalCodingTask(task.taskId)!;
      const attempt = store.getCodingTaskAttempt(logical.latestAttemptId)!;
      expect(store.getCodingPermissionSnapshot(attempt.permissionSnapshotId)).toMatchObject({ authorizedBy: sender, capabilities: ["coding"] });
    }
    // A replay of the same inbox keeps the first actor.
    expect(admit(f.registry.getInbox(ada.sourceInboxId)!)).toEqual(ada);
    // NOTE: the coding actor is the channel sender id (a staff id), not a VoxLoom account id; no account principal is recorded here.
    expect(ada.actorId).not.toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/u);
  });
});

// ================================================================================================================== O3 identity step
describe("O3 every admitted personal task has exactly one authority.resolved step", () => {
  const stepsOf = async (w: World, userId: string, taskId: string) => {
    await until(async () => (await w.service.trace(userId, taskId, { after: 0, limit: 200 })).steps.some(step => step.kind === "run.prepared"));
    return (await w.service.trace(userId, taskId, { after: 0, limit: 200 })).steps;
  };
  const requesterRow = (w: World, taskId: string) => {
    const db = new Database(join(w.root, "control", "personal-tools.sqlite"), { readonly: true });
    try { return JSON.parse((db.query("SELECT requester_json FROM personal_requests WHERE request_id=?").get(taskId) as { requester_json: string }).requester_json) as Record<string, unknown>; }
    finally { db.close(); }
  };
  const resolvedOf = (steps: Array<{ kind: string; detail?: Record<string, unknown> | undefined }>) => {
    const found = steps.filter(step => step.kind === "authority.resolved");
    expect(found).toHaveLength(1);
    expect(steps.findIndex(step => step.kind === "task.admitted")).toBeLessThan(steps.findIndex(step => step.kind === "authority.resolved"));
    return found[0]!.detail as { principal: Record<string, unknown>; requester: Record<string, unknown>; delegation: Record<string, unknown> | null };
  };

  test("Console task: principal and requester are the session user; requester is persisted", async () => {
    const w = await world();
    const view = await w.service.createTask(X, { agent: agentRef(w), input: "console", idempotencyKey: randomUUID() } as never);
    const detail = resolvedOf(await stepsOf(w, X, view.request.requestId));
    expect(detail.principal).toEqual({ kind: "account", account_id: view.request.userId });
    expect(detail.requester).toEqual({ kind: "account", account_id: X });
    expect(detail.delegation).toBeNull();
    expect(requesterRow(w, view.request.requestId)).toEqual(detail.requester);
  });

  test("A2A key: requester is the key id, never an account", async () => {
    const w = await world();
    const view = await w.service.admitA2aTask(X, { source: { provider: "a2a", connectionScope: "a2a:tok-a", conversationId: "ctx", messageId: randomUUID() }, agent: agentRef(w), input: "a2a", idempotencyKey: randomUUID() });
    const detail = resolvedOf(await stepsOf(w, X, view.request.requestId));
    expect(detail.principal).toEqual({ kind: "account", account_id: X });
    expect(detail.requester).toEqual({ kind: "a2a_key", subject_kind: "token", subject_id: "tok-a" });
    expect(requesterRow(w, view.request.requestId)).toEqual(detail.requester);
  });

  test("scheduled occurrence: requester is the schedule", async () => {
    const w = await world();
    const scheduleId = randomUUID();
    const view = await w.service.admitScheduledTask(X, { scheduleId, scheduledFor: 1_800_000_000_000, agent: agentRef(w), input: "scheduled" });
    const detail = resolvedOf(await stepsOf(w, X, view.request.requestId));
    expect(detail.requester).toEqual({ kind: "schedule", subject_kind: "schedule", subject_id: scheduleId });
    expect(requesterRow(w, view.request.requestId)).toEqual(detail.requester);
  });

  test("delegated account-share task: principal is the source account, delegation and requester carry ids only", async () => {
    const w = await world();
    const view = await w.service.admitChannelTask(X, {
      source: { provider: "dingtalk", connectionScope: "dingtalk:app:corp", conversationId: "g1", messageId: randomUUID() },
      agent: agentRef(w), input: "shared", policy: { revision: 1, catalogRevision: 1, actionIds: ALL_ACTIONS }, idempotencyKey: randomUUID(), delegation: delegation(),
    });
    const steps = await stepsOf(w, X, view.request.requestId);
    const detail = resolvedOf(steps);
    expect(detail.principal).toEqual({ kind: "account", account_id: X });
    expect(detail.requester).toEqual({ kind: "channel_member", subject_kind: "staff", subject_id: "staff-id1-9f3a" });
    expect(detail.delegation).toEqual({ kind: "account_share", installation_id: "inst-1", source_account_id: X });
    expect(requesterRow(w, view.request.requestId)).toEqual(detail.requester);
    expect(JSON.stringify(steps)).not.toContain("Ada");
  });

  test("own DingTalk task through the coordinator: principal matches personal_requests.user_id", async () => {
    const ADA = member(1, "Ada");
    const f = await coordinatorWorld("own", { bound: { [ADA.subjectId]: X } });
    const row = await f.settled(f.submit(ADA, "hello"));
    const view = await f.service.task(X, row.requestId!);
    const detail = resolvedOf(await stepsOf(f, X, row.requestId!));
    expect(detail.principal).toEqual({ kind: "account", account_id: view.request.userId });
    expect(detail.requester).toEqual({ kind: "channel_member", subject_kind: "staff", subject_id: ADA.subjectId, account_id: X });
  });

  test("R2 an auto-provisioned requester runs as its new account: principal and requester.account_id are that account, nothing is shared", async () => {
    const BEA = member(2, "Bea");
    const f = await coordinatorWorld("own", { bound: {} });
    const bound: Record<string, string> = {};
    const base = f.basePorts();
    // The store is replaced by a map here: the first contact creates the binding of BEA to U1 (an enabled account).
    const c = new ChannelTaskCoordinator({ ...base,
      resolveSender: (s: ChannelSender) => bound[s.subjectId] === undefined ? null : { userId: bound[s.subjectId]! },
      provisionDingTalkAccount: (identity) => { bound[identity.subjectId] = U1; return { userId: U1, outcome: "created" }; } });
    const row = await f.settled(f.submit(BEA, "hello"), c);
    expect(row).toMatchObject({ outcome: "task", userId: U1 });
    const detail = resolvedOf(await stepsOf(f, U1, row.requestId!));
    expect(detail.principal).toEqual({ kind: "account", account_id: U1 });
    expect(detail.requester).toEqual({ kind: "channel_member", subject_kind: "staff", subject_id: BEA.subjectId, account_id: U1 });
    expect(detail.delegation).toBeNull();
    // the account is the requester's alone: another account cannot read the task
    await expect(f.service.task(X, row.requestId!)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

// ================================================================================================================== R6-2 group routing
describe("R6-2 group routing: reads with the sharer, writes with yourself", () => {
  const eventually = async (w: GroupSelfRunWorld, check: () => boolean | Promise<boolean>, label: string) => {
    for (let i = 0; i < 500 && !(await check()); i += 1) { await w.coordinator.tick().catch(() => {}); await Bun.sleep(10); }
    expect(await check(), label).toBe(true);
  };
  const taskRows = (w: GroupSelfRunWorld) => w.ledger.listIntake({ limit: 20 }).filter(row => row.requestId !== null);
  const personalSteps = async (w: GroupSelfRunWorld, requestId: string) => (await w.service.trace(MEMBER_ACCOUNT, requestId, { after: 0, limit: 300 })).steps;

  test.each([["the host's own scope", null], ["a share source account", SHARE_SOURCE]] as const)("(a)(b) a registered member's message in an MCP-only group is exactly one task of their own account; its shared MCP calls run as %s for that member", async (_label, source) => {
    const w = await groupSelfRunWorld(cleanups, { source });
    const sent = await w.send("m1", "查一下行情");
    await eventually(w, () => w.dispatches.length === 1, "dispatch");
    // (a) one task, principal = requester account, nothing started in the foreground
    const rows = taskRows(w);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: "task", userId: MEMBER_ACCOUNT });
    expect(w.f.runtime.calls).toHaveLength(0);
    const view = await w.service.task(MEMBER_ACCOUNT, rows[0]!.requestId!);
    expect(view.request.userId).toBe(MEMBER_ACCOUNT);
    const steps = await personalSteps(w, rows[0]!.requestId!);
    const resolved = steps.find(step => step.kind === "authority.resolved")!.detail as { principal: Record<string, unknown>; requester: Record<string, unknown>; delegation: unknown };
    expect(resolved.principal).toEqual({ kind: "account", account_id: MEMBER_ACCOUNT });
    expect(resolved.requester).toMatchObject({ kind: "channel_member", subject_id: REGISTERED_STAFF, account_id: MEMBER_ACCOUNT });
    expect(resolved.delegation).toBeNull();
    // the dispatcher's trace names the route
    const routed = w.groupTrace(sent.inboxId).find(step => step.kind === "route.decided");
    expect(routed?.detail).toEqual({ route: "self_task", reason: "sender_registered" });
    expect(w.groupTrace(sent.inboxId).map(step => step.kind)).not.toContain("intent.classified");
    // (b) the shared calls: principal = share source (or the host), requester = the member's subject
    const grant = w.dispatches[0]!.mcp!;
    expect((await w.call(grant, "quotes__get_quote")).isError).toBe(false);
    const expectedPrincipal = source ?? PLATFORM_OWNER_ACCOUNT_ID;
    expect(w.mountAudit).toHaveLength(1);
    expect(w.mountAudit[0]).toMatchObject({ serverId: "quotes", tool: "get_quote", outcome: "ok", principalAccountId: expectedPrincipal, requesterSubjectId: REGISTERED_STAFF });
    expect(w.f.registry.listMcpAudit({ runRef: rows[0]!.requestId! })).toMatchObject([{ tool: "get_quote", outcome: "ok", principalAccountId: expectedPrincipal, requesterSubjectId: REGISTERED_STAFF }]);
    // O4: the call is routed to the shared identity and recorded in the member's task trace, beside (not instead of) the audit row
    const route = (await personalSteps(w, rows[0]!.requestId!)).find(step => step.kind === "tool.route")!;
    expect(route.detail).toEqual({ tool: "get_quote", server: "quotes", level: "read", identity: "shared", reason: "read_default", outcome: "ok", principal_account_id: expectedPrincipal, requester_subject_id: REGISTERED_STAFF });
    // reads of the group's share are not private data: nothing taints the session
    expect(w.protectedRequests).toEqual([]);
  });

  test("(c) a shared tool above the confirmed level is refused as refused_level, says whose identity it needs, and never reaches the upstream", async () => {
    // The sharer confirmed everything at read only: submit_order (judged write) and purge_all (judged high) are above it.
    const w = await groupSelfRunWorld(cleanups, { confirmed: { get_quote: "read", submit_order: "read", purge_all: "read" } });
    await w.send("m1", "下单");
    await eventually(w, () => w.dispatches.length === 1, "dispatch");
    const grant = w.dispatches[0]!.mcp!;
    const listed = ((await w.rpc(grant, "tools/list")).tools as Array<{ name: string }>).map(tool => tool.name);
    expect(listed).toEqual(["quotes__get_quote"]);
    const refused = await w.call(grant, "quotes__submit_order");
    expect(refused).toEqual({ isError: true, text: "这个操作（quotes/submit_order）需要用你本人的身份执行：共享人只授权了只读。请在管理台「个人资源 → MCP」连接你自己的 quotes，或让群管理员向共享人申请写权限。" });
    expect(w.upstream("submit_order")).toBe(0);
    expect(w.mountAudit.at(-1)).toMatchObject({ tool: "submit_order", level: "write", outcome: "refused_level", principalAccountId: PLATFORM_OWNER_ACCOUNT_ID, requesterSubjectId: REGISTERED_STAFF });
    expect((await w.call(grant, "quotes__purge_all")).isError).toBe(true);
    expect(w.upstream("purge_all")).toBe(0);
    const requestId = taskRows(w)[0]!.requestId!;
    const routes = (await personalSteps(w, requestId)).filter(step => step.kind === "tool.route").map(step => step.detail as Record<string, unknown>);
    expect(routes.map(detail => [detail.tool, detail.reason, detail.identity])).toEqual([["submit_order", "refused_shared_readonly", "shared"], ["purge_all", "refused_shared_readonly", "shared"]]);
    // nothing was asked of the member: the refusal happens before any confirmation
    expect(((await w.service.task(MEMBER_ACCOUNT, requestId)).mcpApprovals ?? [])).toEqual([]);
  });

  test("(d) an open sender in the same group never produces a task and never gets write capabilities", async () => {
    const w = await groupSelfRunWorld(cleanups);
    const sent = await w.send("m1", "清空数据", OPEN_STAFF);
    for (let i = 0; i < 10; i += 1) { await w.coordinator.tick(); await Bun.sleep(10); }
    expect(w.ledger.listIntake({ limit: 20 })).toEqual([]);
    expect(w.dispatches).toHaveLength(0);
    expect(w.f.runtime.calls).toHaveLength(1);
    const run = w.f.runtime.calls[0]!;
    expect(run.requestedCapabilities).toEqual(["read"]);
    expect(run.hostGrant).toBeUndefined();
    expect(run.instructions.join("\n")).toContain("请私聊我（点我的头像），我会在私聊里引导你注册并继续。");
    expect(w.groupTrace(sent.inboxId).find(step => step.kind === "route.decided")?.detail).toEqual({ route: "shared_read", reason: "sender_open" });
  });

  test("(d2) an open sender's shared MCP calls are routed to the shared identity in the group-run trace, and a write waits for the in-group confirmation", async () => {
    const w = await groupSelfRunWorld(cleanups);
    const outcomes: string[] = [];
    w.f.runtime.beforeComplete = async input => {
      if (input.message !== "查并下单") return;
      const grant = input.externalMcp!;
      outcomes.push((await w.call(grant, "quotes__get_quote")).isError ? "error" : "ok");
    };
    const sent = await w.send("m1", "查并下单", OPEN_STAFF);
    expect(outcomes).toEqual(["ok"]);
    const route = w.groupTrace(sent.inboxId).find(step => step.kind === "tool.route")!;
    expect(route.detail).toEqual({ tool: "get_quote", server: "quotes", level: "read", identity: "shared", reason: "read_default", outcome: "ok", principal_account_id: PLATFORM_OWNER_ACCOUNT_ID, requester_subject_id: OPEN_STAFF });
    expect(w.ledger.listIntake({ limit: 5 })).toEqual([]);
  });

  test("(e) a legacy account-mode group still short-circuits every request to the shared run", async () => {
    const w = await groupSelfRunWorld(cleanups);
    const current = w.f.registry.getInstallation(w.installation.installationId)!;
    const shared = w.f.registry.setInstallationGroupSharing(current.installationId, { mode: "account", sourceAccountId: SHARE_SOURCE, pluginIds: ["a1"] }, current.revision, "operator");
    for (const [msg, staff] of [["m1", REGISTERED_STAFF], ["m2", OPEN_STAFF]] as const) {
      const sent = await w.send(msg, "查 CI", staff);
      expect(w.groupTrace(sent.inboxId).find(step => step.kind === "route.decided")?.detail).toEqual({ route: "shared_read", reason: "legacy_account_mode" });
    }
    const intakes = w.ledger.listIntake({ limit: 20 });
    expect(intakes).toHaveLength(2);
    for (const row of intakes) expect(row.capabilitySource).toEqual({ accountId: SHARE_SOURCE, pluginIds: ["a1"], bindingEpoch: shared.bindingEpoch });
    expect(w.f.runtime.calls).toHaveLength(0);
  });
});

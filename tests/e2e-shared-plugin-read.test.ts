// R6-3 end to end: a DingTalk group that shares a plugin. REAL: Dispatcher (routing by sender) -> ledger -> ChannelTaskCoordinator ->
// PersonalToolsService (+ parent port, control store, registry installation re-check, plugin_audit) -> the CapabilityShares page of the sharer.
// Only the provider driver is a recording double, and the executor link records what the personal run receives; the test plays the model by
// driving the parent port the way the Runtime does (pre, post, post, execute).
//
// "Two account workers": in this tree one root PersonalToolsService owns every account's control-store scope, per-account credential
// directories and action driver (account workers host connections, not personal tasks), so the member's scope and the sharer's scope are the
// two "workers" here, and the root-mediated hop is the DelegatedActionBroker. A real cross-process echo-work plugin cannot take this path:
// native plugin CLIs run through the shell bridge of the member's own snapshot, which delegation deliberately does not touch.
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapabilityShares } from "../src/accounts/capability-shares.ts";
import { ChannelTaskCoordinator } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import type { PersonalActionDriver, PersonalExecutionEvent } from "../src/accounts/personal-tools/action-driver.ts";
import { createPersonalSharedPlugins } from "../src/accounts/personal-tools/shared-plugin-layer.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import type { AccountUser } from "../src/accounts/store.ts";
import { normalizeDingTalkCallback } from "../src/channels/dingtalk/payload.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { createLedgerIntakePort } from "../src/dispatch/private-task-intake.ts";
import { PersonalTraceStore } from "../src/trace/trace-store.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";
import { installBuiltinFixture, removeBuiltinFixture } from "./helpers/plugin-builtins.ts";

const SOURCE = "55555555-5555-4555-8555-555555555555";
const MEMBER = "44444444-4444-4444-8444-444444444444";
const REGISTERED = "staff-1";
const OPEN = "staff-9";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) { try { await cleanup(); } catch { /* best effort */ } } });

async function world(options: { level?: "read" | "write"; memberInstalled?: boolean } = {}) {
  const f = makeDispatchFixture();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "e2e-shared-plugin-")));
  cleanups.push(() => removeBuiltinFixture(root));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const bound = f.bind("conv", "Assistant", "Answer", { conversationKind: "group" });
  const agentNow = f.registry.getAgent(bound.agentId)!;
  f.registry.updateAgent(agentNow.agentId, agentNow.revision, { modelId: "fixture.model" });
  // The operator shares the sharer's dws; the sharer itself confirms the level (an account actor is confirmed immediately).
  const shared = f.registry.setInstallationShareSource(bound.installationId,
    { accountId: SOURCE, plugins: [{ pluginId: "dws", confirmedLevel: "read", requestedLevel: options.level ?? "read" }], mcp: [], confirmations: [] },
    f.registry.getInstallation(bound.installationId)!.revision, { actor: { kind: "account", id: SOURCE } });

  const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
  installBuiltinFixture(store, SOURCE, "dws");
  const now = Date.now();
  const claim = store.claimProvider(SOURCE, "dws", "auth", now);
  const attempt = randomUUID();
  const candidate = store.beginCandidate(claim, attempt, now);
  store.activateCandidate(claim, attempt, candidate.generation, { subjectId: "xavier", organizationId: "org", displayName: "Xavier" }, [{ id: "dws", ready: true, reason: null }], now);
  store.releaseClaim(claim);
  if (options.memberInstalled === true) installBuiltinFixture(store, MEMBER, "dws");
  store.close();

  const driverCalls: Array<{ userId: string; actionId: string }> = [];
  const driver: PersonalActionDriver = { async *execute(input) {
    driverCalls.push({ userId: input.userId, actionId: input.action.actionId });
    yield { kind: "completed", payload: { result: { servedFor: input.userId } } } as PersonalExecutionEvent;
  } };
  const dispatches: Array<Parameters<PersonalExecutorLink["dispatchRun"]>[0]> = [];
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async (args) => { dispatches.push(args); return { runRef: `ref-${dispatches.length}`, runtimeRunId: `rt-${dispatches.length}`, taskId: `task-${dispatches.length}` }; },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "task-1" }),
    runStatus: async () => ({ status: "completed" }),
    cancelRun: async () => {},
    awaitRun: () => new Promise(() => {}),
    releaseRun: () => {},
  };
  const enabled = new Set([SOURCE, MEMBER]);
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: id => enabled.has(id),
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    sharedPlugins: createPersonalSharedPlugins({
      installation: (host, id) => host === PLATFORM_OWNER_ACCOUNT_ID ? f.registry.getInstallation(id) : null,
      accountEnabled: id => enabled.has(id), accountLabel: () => "Xavier", record: row => { f.registry.recordPluginAudit(row); },
    }),
    execution: { paths, loadAgent: (_p, ref) => f.registry.getAgent(ref.agentId), executor: { link: () => link, boundaryVerified: () => true }, driver },
  });
  cleanups.push(() => service.close());
  const callbacks = service.executorCallbacks()!;
  service.setChannelPublisher({ protectKnowledge: () => {} } as never);

  const ledger = ChannelTaskLedger.open(root); cleanups.push(() => ledger.close());
  const coordinator = new ChannelTaskCoordinator({
    ledger, tasks: service, owner: "t", consoleOrigin: "http://console.test",
    loadAgent: ref => f.registry.getAgent(ref.agentId),
    policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search", "dws.todo.self.create"] as never }),
    resolveSender: sender => sender.subjectId === REGISTERED ? { userId: MEMBER } : null,
    admission: () => ({ allowed: true }),
    needsConnection: ({ userId, requestId }) => service.connectionNeeded(userId, requestId),
    providerConnected: (userId, provider) => service.accountConnected(userId, provider),
    resumeConnected: async ({ userId, requestId }) => service.resumeAfterConnect(userId, requestId),
    issueLoginLink: (userId, purpose) => ({ url: `http://console.test/login/link/TOKEN-${userId.slice(0, 4)}-${purpose.replace(":", "-")}` }),
  });
  const traces = new PersonalTraceStore(root);
  const dispatcher = new Dispatcher({
    ...f.dependencies, paths, trace: traces,
    privateTaskIntake: { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, port: createLedgerIntakePort(ledger, input => input.sender.subjectId === REGISTERED
      ? { bound: true, personalExecution: true, selfRoute: "sender_registered" } : { bound: false, personalExecution: false, selfRoute: "sender_open" }) },
  });
  const connection = f.registry.getConnection("c1")!;
  const send = async (msgId: string, text: string, staffId: string) => {
    const accepted = f.registry.acceptEvent(normalizeDingTalkCallback("c1", JSON.stringify({
      conversationType: "2", conversationId: "conv", msgId, senderStaffId: staffId, senderId: `open-${staffId}`, senderCorpId: "corp-1",
      senderNick: staffId === REGISTERED ? "小王" : "路人", msgtype: "text", text: { content: text }, isInAtList: true,
    }), 1, connection).event);
    await dispatcher.tick();
    return accepted.inboxId;
  };
  const until = async (check: () => boolean, label: string) => { for (let i = 0; i < 500 && !check(); i += 1) { await coordinator.tick().catch(() => {}); await Bun.sleep(10); } if (!check()) throw new Error(`timeout: ${label}`); };
  const refs = new Map<number, string>();
  const callTool = async (n: number, callId: string, action: { actionId: string; arguments: Record<string, unknown> }) => {
    const run = dispatches[n - 1]!;
    if (!refs.has(n)) refs.set(n, await run.personal!.bind({ runtimeRunId: `rt-${n}`, executionRunId: `task-${n}` }));
    const admissionRef = refs.get(n)!;
    const binding = { admissionRef } as never;
    const ctx = { runtimeRunId: `rt-${n}`, executionRunId: `task-${n}`, callId, deadlineAt: null, signal: new AbortController().signal };
    const pre = await callbacks.parentPort.authorize(binding, ctx, action as never, "pre");
    if (pre.status !== "allow") return { pre, events: [] as PersonalExecutionEvent[] };
    await callbacks.parentPort.authorize(binding, ctx, action as never, "post");
    await callbacks.parentPort.authorize(binding, ctx, action as never, "post");
    const events: PersonalExecutionEvent[] = [];
    for await (const event of callbacks.parentPort.execute(binding, { ...ctx, attemptId: "a", leaseGeneration: 1, cancellationRevision: 0 } as never, action as never)) events.push(event);
    return { pre, events };
  };
  const groupTrace = (inboxId: string) => traces.readFrom({ ownerKind: "installation", ownerId: shared.installationId, fileId: inboxId }).steps;
  const personalSteps = async (requestId: string) => (await service.trace(MEMBER, requestId, { after: 0, limit: 300 })).steps;
  return { f, service, ledger, coordinator, dispatcher, dispatches, driverCalls, installation: shared, send, until, callTool, groupTrace, personalSteps, enabled };
}

const READ = { actionId: "dws.doc.search", arguments: { query: "release notes" } };
const WRITE = { actionId: "dws.todo.self.create", arguments: { title: "Follow up" } };
const user = (id: string): AccountUser => ({ userId: id, username: id.slice(0, 4), displayName: "Xavier", enabled: true });

describe("a shared plugin read, from the group message to the sharer's page", () => {
  test("a registered member's message becomes the member's own task; its plugin read is served by the sharer; both sides can see it", async () => {
    const w = await world();
    const inboxId = await w.send("m1", "查一下发布说明", REGISTERED);
    await w.until(() => w.dispatches.length === 1, "dispatch");
    // routing: by who the sender is, never by what is asked
    expect(w.groupTrace(inboxId).find(step => step.kind === "route.decided")?.detail).toMatchObject({ route: "self_task", reason: "sender_registered", publicReadConversation: false, answerOnly: false });
    const row = w.ledger.listIntake({ limit: 5 }).find(item => item.requestId !== null)!;
    expect(row).toMatchObject({ outcome: "task", userId: MEMBER });
    // DingTalk shares are resolved from the installation; Workbench-only authority stays absent.
    expect(row.capabilitySource).toBeNull();
    // the model asks for the plugin read; the member has no connection, the group shares dws
    const { pre, events } = await w.callTool(1, "c1", READ);
    expect(pre.status).toBe("allow");
    expect(events.at(-1)).toMatchObject({ kind: "completed", payload: { result: { servedFor: SOURCE } } });
    expect(w.driverCalls).toEqual([{ userId: SOURCE, actionId: "dws.doc.search" }]);
    // member side: the task is the member's, with the routing step; the result is not private data
    const route = (await w.personalSteps(row.requestId!)).find(step => step.kind === "tool.route")!;
    expect(route.detail).toMatchObject({ identity: "shared", reason: "shared_plugin_read", principal_account_id: SOURCE, requester_subject_id: REGISTERED });
    expect((await w.service.channelTaskOutcome(MEMBER, row.requestId!)).usedPersonalData).toBe(false);
    // registry side: the audit row names both identities and joins the group message by correlation id
    const audit = w.f.registry.listPluginAudit({ installationId: w.installation.installationId });
    expect(audit).toMatchObject([{ pluginId: "dws", actionId: "dws.doc.search", level: "read", outcome: "ok", principalAccountId: SOURCE, requesterSubjectId: REGISTERED, runRef: row.requestId }]);
    expect(audit[0]!.correlationId).toBe(row.correlationId);
    // sharer side: the 「共享给群」 list shows the plugin by display name and the use, never the member's task
    const shares = new CapabilityShares({ registry: w.f.registry, origin: "http://console.test", auth: { user: () => user(SOURCE) }, pluginName: id => id === "dws" ? "钉钉" : null });
    const [share] = shares.list(SOURCE);
    expect(share).toMatchObject({ installationId: w.installation.installationId, plugins: [{ pluginId: "dws", name: "钉钉", level: "read" }] });
    expect(share!.recentUse).toMatchObject([{ kind: "plugin", serverId: "dws", tool: "dws.doc.search", outcome: "ok", senderId: REGISTERED }]);
    expect(await w.service.tasks(SOURCE, 20)).toEqual([]);
  });

  test("an open sender in the same group gets the read-only shared route: no task, no plugin access, no audit row", async () => {
    const w = await world();
    const inboxId = await w.send("m1", "查一下发布说明", OPEN);
    for (let i = 0; i < 10; i += 1) { await w.coordinator.tick(); await Bun.sleep(5); }
    expect(w.groupTrace(inboxId).find(step => step.kind === "route.decided")?.detail).toMatchObject({ route: "shared_read", reason: "sender_open", publicReadConversation: true, answerOnly: false });
    expect(w.ledger.listIntake({ limit: 10 })).toEqual([]);
    expect(w.dispatches).toHaveLength(0);
    expect(w.driverCalls).toEqual([]);
    expect(w.f.registry.listPluginAudit({})).toEqual([]);
    const run = w.f.runtime.calls[0]!;
    expect(run.requestedCapabilities).toEqual(["read"]);
    expect(run).not.toHaveProperty("pluginResources");
  });

  test("a write above the confirmed level is refused without a personal connect prompt", async () => {
    const w = await world({ level: "read" });
    await w.send("m1", "帮我建一个待办", REGISTERED);
    await w.until(() => w.dispatches.length === 1, "dispatch");
    const row = w.ledger.listIntake({ limit: 5 }).find(item => item.requestId !== null)!;
    const { pre, events } = await w.callTool(1, "w1", WRITE);
    expect(pre).toMatchObject({ status: "deny", code: "personal_shared_scope_required" });
    expect(events).toEqual([]);
    expect(w.driverCalls).toEqual([]);
    expect(w.f.registry.listPluginAudit({}).map(entry => [entry.actionId, entry.outcome])).toEqual([["dws.todo.self.create", "refused_level_above_confirmed"]]);
    await w.coordinator.tick();
    expect(w.ledger.listDeliveries({intakeId:row.intakeId}).some(d => d.kind === "account_needed")).toBe(false);
    expect(w.service.connectionNeeded(MEMBER, row.requestId!)).toBeNull();
  });

  test("a withdrawn share stops the very next call", async () => {
    const w = await world();
    await w.send("m1", "查", REGISTERED);
    await w.until(() => w.dispatches.length === 1, "dispatch");
    expect((await w.callTool(1, "c1", READ)).events.at(-1)).toMatchObject({ kind: "completed" });
    const current = w.f.registry.getInstallation(w.installation.installationId)!;
    w.f.registry.setInstallationShareSource(current.installationId, null, current.revision, { actor: { kind: "account", id: SOURCE } });
    const second = await w.callTool(1, "c2", READ);
    // Revoked shared authority refuses; it never falls back to the member.
    expect(second.pre).toMatchObject({ status: "deny", code: "personal_shared_scope_required" });
    expect(w.driverCalls).toHaveLength(1);
    expect(w.f.registry.listPluginAudit({}).at(-1)).toMatchObject({ outcome: "refused_share_withdrawn" });
  });
});

 test("shared group execution uses a fresh public context instead of the prior personal session", async () => {
  const w = await world();
  await w.send("partition", "查发布说明", REGISTERED);
  await w.until(() => w.dispatches.length === 1, "dispatch");
  const row = w.ledger.listIntake({limit:5}).find(item => item.requestId !== null)!;
  const old = w.ledger.openSession({userId:MEMBER,agentOwnerId:row.agentOwnerId,agentId:row.agentId,connectionScope:row.connectionScope,conversationId:row.conversationId});
  w.ledger.markSessionTainted(old.scopeKey, old.epoch);
  expect(row.scopeKey).not.toBe(old.scopeKey);
  expect(w.ledger.getSession(row.scopeKey!)?.taintedAt).toBeNull();
  expect(w.dispatches[0]!.session?.key).not.toBe(old.sessionKey);
 });

import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import type { PersonalActionDriver, PersonalExecutionEvent } from "../src/accounts/personal-tools/action-driver.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { Registry } from "../src/storage/registry.ts";
import { writeSettings } from "../src/config/settings.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { installBuiltinFixture, removeBuiltinFixture } from "./helpers/plugin-builtins.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const caller = "44444444-4444-4444-8444-444444444444";

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-mcp-entry-")));
  cleanups.push(() => { removeBuiltinFixture(root); rmSync(root, { recursive: true, force: true }); });
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const created = registry.createAgent({ displayName: "Reviewer", modelId: "fixture.model", instructions: "Review.", pzoneAccess: "off" });
  const agent = registry.getAgent(created.agentId)!;
  const store = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => store.close());
  installBuiltinFixture(store, PLATFORM_OWNER_ACCOUNT_ID, "dws");
  const claim = store.claimProvider(PLATFORM_OWNER_ACCOUNT_ID, "dws", "auth");
  const attempt = randomUUID();
  const candidate = store.beginCandidate(claim, attempt);
  store.activateCandidate(claim, attempt, candidate.generation, { subjectId: "publisher", organizationId: "org", displayName: "Publisher" }, [{ id: "dws", ready: true, reason: null }]);
  store.releaseClaim(claim);
  const dispatches: Array<Parameters<PersonalExecutorLink["dispatchRun"]>[0]> = [];
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async args => { dispatches.push(args); return { runRef: `ref-${dispatches.length}`, runtimeRunId: `rt-${dispatches.length}`, taskId: `task-${dispatches.length}` }; },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "task-1" }), runStatus: async () => ({ status: "completed" }),
    cancelRun: async () => {}, awaitRun: () => new Promise(() => {}), releaseRun: () => {},
  };
  const calls: Array<{ userId: string; actionId: string }> = [];
  const knowledgeCalls: Array<{ userId: string; requestedKbIds: string[] }> = [];
  const agentLoads: Array<{ ownerAccountId: string; agentId: string }> = [];
  const driver: PersonalActionDriver = { async *execute(input) { calls.push({ userId: input.userId, actionId: input.action.actionId }); yield { kind: "completed", payload: { result: { servedFor: input.userId } } } as PersonalExecutionEvent; } };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: (userId) => userId === PLATFORM_OWNER_ACCOUNT_ID ? { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] } : null,
    execution: { paths, loadAgent: (_paths, ref) => { agentLoads.push({ ownerAccountId: ref.ownerAccountId, agentId: ref.agentId }); return registry.getAgent(ref.agentId); }, executor: { link: () => link, boundaryVerified: () => true }, driver,
      mcp: {
        list: () => [],
        tools: async (_userId: string, serverId: string) => serverId === "gitlab"
          ? { ok: true as const, server: { serverId, label: "GitLab", readOnly: true },
            tools: [{ name: "read_file", tier: "read" as const, share: "read" as const, description: "Read a file", level: "read" as const, levelSource: "annotation" as const }] }
          : { ok: false as const, reason: "unknown_server" as const },
        prepare: async () => null,
      } as never,
      knowledge: async (input) => {
        knowledgeCalls.push({ userId: input.userId, requestedKbIds: [...input.requestedKbIds] });
        return { grant: { serverId: "fixture-knowledge", url: "http://127.0.0.1:1", token: "grant", kbIds: [...input.requestedKbIds] }, close: async () => {} };
      } },
  }); cleanups.push(() => service.close());
  return { root, paths, registry, agent, service, dispatches, calls, knowledgeCalls, agentLoads, callbacks: service.executorCallbacks()! };
}

function toolRunner(callbacks: NonNullable<ReturnType<PersonalToolsService["executorCallbacks"]>>, dispatch: Parameters<PersonalExecutorLink["dispatchRun"]>[0]) {
  return async (callId: string, actionId: string) => {
    const admissionRef = await dispatch.personal!.bind({ runtimeRunId: "rt-1", executionRunId: "task-1" });
    const binding = { admissionRef } as never;
    const ctx = { runtimeRunId: "rt-1", executionRunId: "task-1", callId, deadlineAt: null, signal: new AbortController().signal };
    const action = { actionId, arguments: { query: "release notes" } } as never;
    const pre = await callbacks.parentPort.authorize(binding, ctx, action, "pre");
    if (pre.status !== "allow") return { pre, events: [] as PersonalExecutionEvent[] };
    await callbacks.parentPort.authorize(binding, ctx, action, "post");
    const events: PersonalExecutionEvent[] = [];
    for await (const event of callbacks.parentPort.execute(binding, { ...ctx, attemptId: "a", leaseGeneration: 1, cancellationRevision: 0 } as never, action)) events.push(event);
    return { pre, events };
  };
}

test("a published entry executes a caller-owned task through the publisher's shared plugin", async () => {
  const f = await fixture();
  const entry = await f.service.publishMcpEntry(PLATFORM_OWNER_ACCOUNT_ID, {
    agentId: f.agent.agentId, agentRevision: f.agent.revision, audience: "registered", anonymousExecution: false,
    capabilities: { plugins: [{ pluginId: "dws", level: "read" }], mcp: [] },
  });
  const task = await f.service.createMcpEntryTask(caller, entry, {
    agent: { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, agentId: f.agent.agentId, revision: f.agent.revision },
    input: "Review this Gerrit change", idempotencyKey: randomUUID(),
  });
  expect(task.request).toMatchObject({ userId: caller, source: { provider: "mcp" }, agent: { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID } });
  expect(task.request.source.mcpEntry).toMatchObject({ entryId: entry.entryId, revision: entry.revision });
  expect(await f.service.tasks(PLATFORM_OWNER_ACCOUNT_ID, 20)).toEqual([]);
  for (let i = 0; i < 100 && f.dispatches.length === 0; i += 1) await Bun.sleep(10);
  expect(f.dispatches).toHaveLength(1);
  const run = toolRunner(f.callbacks, f.dispatches[0]!);
  const read = await run("c1", "dws.doc.search");
  expect(read.pre.status).toBe("allow");
  expect(read.events.at(-1)).toMatchObject({ kind: "completed", payload: { result: { servedFor: PLATFORM_OWNER_ACCOUNT_ID } } });
  expect(f.calls).toEqual([{ userId: PLATFORM_OWNER_ACCOUNT_ID, actionId: "dws.doc.search" }]);
});

test("the entry's declared level refuses a write and withdrawal stops the next call", async () => {
  const f = await fixture();
  const entry = await f.service.publishMcpEntry(PLATFORM_OWNER_ACCOUNT_ID, {
    agentId: f.agent.agentId, agentRevision: f.agent.revision, audience: "registered", anonymousExecution: false,
    capabilities: { plugins: [{ pluginId: "dws", level: "read" }], mcp: [] },
  });
  const task = await f.service.createMcpEntryTask(caller, entry, {
    agent: { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, agentId: f.agent.agentId, revision: f.agent.revision },
    input: "Review", idempotencyKey: randomUUID(),
  });
  expect(task.status).not.toBe("failed");
  for (let i = 0; i < 100 && f.dispatches.length === 0; i += 1) await Bun.sleep(10);
  expect(f.dispatches).toHaveLength(1);
  const run = toolRunner(f.callbacks, f.dispatches[0]!);
  const write = await run("c1", "dws.todo.self.create");
  expect(write.pre).toMatchObject({ status: "deny", code: "personal_shared_scope_required" });
  expect(f.calls).toEqual([]);
  const withdrawn = f.service.unpublishMcpEntry(PLATFORM_OWNER_ACCOUNT_ID, f.agent.agentId, entry.revision);
  expect(withdrawn.enabled).toBe(false);
  await expect(f.service.createMcpEntryTask(caller, withdrawn, {
    agent: { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, agentId: f.agent.agentId, revision: f.agent.revision },
    input: "Again", idempotencyKey: randomUUID(),
  })).rejects.toMatchObject({ code: "UNAVAILABLE" });
});

test("an entry declares the Agent's KB references and leases them under the publisher", async () => {
  const f = await fixture();
  const withKb = f.registry.createAgent({ displayName: "KB reviewer", modelId: "fixture.model", instructions: "Review.", knowloomKbs: ["self:kb"] });
  // A KB Agent cannot be published with an empty or different declaration.
  await expect(f.service.publishMcpEntry(PLATFORM_OWNER_ACCOUNT_ID, {
    agentId: withKb.agentId, agentRevision: withKb.revision, audience: "registered", anonymousExecution: false,
    capabilities: { plugins: [], mcp: [] },
  })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await expect(f.service.publishMcpEntry(PLATFORM_OWNER_ACCOUNT_ID, {
    agentId: withKb.agentId, agentRevision: withKb.revision, audience: "registered", anonymousExecution: false,
    capabilities: { plugins: [], mcp: [] }, knowledge: ["self:other"],
  })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  // A non-KB Agent cannot smuggle an undeclared sharing grant into its entry.
  await expect(f.service.publishMcpEntry(PLATFORM_OWNER_ACCOUNT_ID, {
    agentId: f.agent.agentId, agentRevision: f.agent.revision, audience: "registered", anonymousExecution: false,
    capabilities: { plugins: [], mcp: [] }, knowledge: ["self:kb"],
  })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  const entry = await f.service.publishMcpEntry(PLATFORM_OWNER_ACCOUNT_ID, {
    agentId: withKb.agentId, agentRevision: withKb.revision, audience: "registered", anonymousExecution: false,
    capabilities: { plugins: [], mcp: [] }, knowledge: ["self:kb"],
  });
  expect(entry.knowledge).toEqual(["self:kb"]);
  const task = await f.service.createMcpEntryTask(caller, entry, {
    agent: { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, agentId: withKb.agentId, revision: withKb.revision },
    input: "Answer from the shared knowledge base", idempotencyKey: randomUUID(),
  });
  expect(task.status).not.toBe("failed");
  for (let i = 0; i < 100 && f.knowledgeCalls.length === 0; i += 1) await Bun.sleep(10);
  expect(f.knowledgeCalls).toEqual([{ userId: PLATFORM_OWNER_ACCOUNT_ID, requestedKbIds: ["self:kb"] }]);
  expect(f.dispatches[0]?.knowledge).toMatchObject({ kbIds: ["self:kb"] });
});

test("testMcpServer reports configured tool levels without exposing the endpoint", async () => {
  const f = await fixture();
  writeSettings(prepareAccountTenant(f.paths, PLATFORM_OWNER_ACCOUNT_ID).paths, { mcpServers: [{ serverId: "gitlab", label: "GitLab", url: "https://mcp.example.test/mcp",
    transport: "streamable-http", auth: { kind: "none" }, readOnly: true, createdAt: new Date().toISOString() }] });
  const tested = await f.service.testMcpServer(PLATFORM_OWNER_ACCOUNT_ID, "gitlab");
  expect(tested).toEqual({ serverId: "gitlab", label: "GitLab", readOnly: true,
    tools: [{ name: "read_file", level: "read", levelSource: "annotation", description: "Read a file" }] });
  expect(JSON.stringify(tested)).not.toContain("mcp.example.test");
  await expect(f.service.testMcpServer(PLATFORM_OWNER_ACCOUNT_ID, "missing")).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("continuous tasks are listed and controlled only through their own source principal", async () => {
  const f = await fixture();
  const other = "55555555-5555-4555-8555-555555555555";
  const coordinator = f.registry.createAgent({ displayName: "Watcher", modelId: "fixture.model", instructions: "Watch.", continuousTask: { enabled: true } });
  const now = Date.now();
  const loop = f.service.loops().createQueued({
    conversationKey: JSON.stringify([caller, "dingtalk", "group:g1", "cid", PLATFORM_OWNER_ACCOUNT_ID, coordinator.agentId]),
    agentId: coordinator.agentId, goal: "Watch the release", now, sessionKey: "s",
    source: { request: { userId: caller, agent: { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, agentId: coordinator.agentId },
      source: { provider: "dingtalk", connectionScope: "group:g1", conversationId: "cid" } }, delegation: null },
  });
  expect(f.service.listLoops(caller)).toEqual([expect.objectContaining({ loopId: loop.loopId, status: "waiting", revision: 1 })]);
  expect(f.service.listLoops(other)).toEqual([]);
  await expect(f.service.controlLoop(other, loop.loopId, 1, "pause")).rejects.toMatchObject({ code: "NOT_FOUND" });

  const paused = await f.service.controlLoop(caller, loop.loopId, 1, "pause");
  expect(paused).toMatchObject({ loopId: loop.loopId, status: "paused", revision: 2 });
  await expect(f.service.controlLoop(caller, loop.loopId, 1, "resume")).rejects.toMatchObject({ code: "CONFLICT" });
  const resumed = await f.service.controlLoop(caller, loop.loopId, 2, "resume");
  expect(resumed).toMatchObject({ status: "waiting", revision: 3 });
  expect(f.agentLoads.at(-1)).toEqual({ ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, agentId: coordinator.agentId });
  // A resume after the Agent's continuous capability is withdrawn is refused.
  f.registry.updateAgent(coordinator.agentId, coordinator.revision, { continuousTask: { enabled: false } });
  await f.service.controlLoop(caller, loop.loopId, 3, "pause");
  await expect(f.service.controlLoop(caller, loop.loopId, 4, "resume")).rejects.toMatchObject({ code: "INVALID_INPUT" });
  const stopped = await f.service.controlLoop(caller, loop.loopId, 4, "stop");
  expect(stopped).toMatchObject({ status: "stopped" });
});

test("read-only MCP servers can be added and removed in the caller's own scope", async () => {
  const f = await fixture();
  const codeOf = (fn: () => void): unknown => { try { fn(); return null; } catch (error) { return (error as { code?: unknown }).code; } };
  f.service.addMcpServer(PLATFORM_OWNER_ACCOUNT_ID, { serverId: "gitlab", label: "GitLab", url: "https://mcp.example.test/mcp" });
  expect(f.service.listMcpServers(PLATFORM_OWNER_ACCOUNT_ID)).toContainEqual({ serverId: "gitlab", label: "GitLab", readOnly: true });
  expect(codeOf(() => f.service.addMcpServer(PLATFORM_OWNER_ACCOUNT_ID, { serverId: "gitlab", label: "Again", url: "https://mcp.example.test/mcp" }))).toBe("CONFLICT");
  expect(codeOf(() => f.service.addMcpServer(PLATFORM_OWNER_ACCOUNT_ID, { serverId: "plain", label: "Plain", url: "http://example.test/mcp" }))).toBe("INVALID_INPUT");
  expect(codeOf(() => f.service.addMcpServer(PLATFORM_OWNER_ACCOUNT_ID, { serverId: "local", label: "Local", url: "https://127.0.0.1/mcp" }))).toBe("INVALID_INPUT");
  expect(codeOf(() => f.service.addMcpServer(PLATFORM_OWNER_ACCOUNT_ID, { serverId: "creds", label: "Creds", url: "https://user:secret@example.test/mcp" }))).toBe("INVALID_INPUT");
  f.service.removeMcpServer(PLATFORM_OWNER_ACCOUNT_ID, "gitlab");
  expect(f.service.listMcpServers(PLATFORM_OWNER_ACCOUNT_ID)).toEqual([]);
  expect(codeOf(() => f.service.removeMcpServer(PLATFORM_OWNER_ACCOUNT_ID, "gitlab"))).toBe("NOT_FOUND");
});

test("a personal MCP loop admits its next cycle under a stable request id", async () => {
  const f = await fixture();
  const agent = f.registry.createAgent({ displayName: "Loop worker", modelId: "fixture.model", instructions: "Loop.", continuousTask: { enabled: true } });
  const now = Date.now();
  const request = {
    requestId: "initial-request", userId: PLATFORM_OWNER_ACCOUNT_ID,
    source: { provider: "mcp" as const, connectionScope: "mcp:entryless", conversationId: `mcp:${PLATFORM_OWNER_ACCOUNT_ID}`, messageId: "m0" },
    agent: { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, agentId: agent.agentId, revision: agent.revision },
    policy: { revision: 1, catalogRevision: 1, actionIds: [] }, inputDigest: "a".repeat(64), accountPins: [],
    audience: "private" as const, createdAt: now, revision: 1, revokedAt: null, teamContext: null,
  };
  const loop = f.service.loops().createQueued({
    conversationKey: JSON.stringify([PLATFORM_OWNER_ACCOUNT_ID, "mcp", "mcp:entryless", "conversation", PLATFORM_OWNER_ACCOUNT_ID, agent.agentId]),
    agentId: agent.agentId, goal: "Keep watching", now, sessionKey: "loop-session",
    source: { request, authority: { kind: "account", accountId: PLATFORM_OWNER_ACCOUNT_ID }, delegation: null },
  });
  const created = await f.service.createTask(PLATFORM_OWNER_ACCOUNT_ID, {
    agent: { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, agentId: agent.agentId, revision: agent.revision }, input: "mcp task", idempotencyKey: randomUUID(),
  }, "mcp");
  expect(created.request.source).toMatchObject({ provider: "mcp", conversationId: `mcp:${PLATFORM_OWNER_ACCOUNT_ID}` });
  const denied = (patch: Record<string, unknown>) => f.service.personalLoopAuthorized(f.service.loops().createQueued({
    conversationKey: `denied-${randomUUID()}`, agentId: agent.agentId, goal: "denied", now, sessionKey: "loop-session",
    source: { request: { ...request, ...patch } },
  }));
  expect(denied({ source: { ...request.source, mcpEntry: { entryId: randomUUID() } } })).toBe(false);
  expect(denied({ team: { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, teamId: randomUUID(), revision: 1, name: "Team" } })).toBe(false);
  expect(denied({ userId: "someone-else" })).toBe(false);
  expect(f.service.personalLoopAuthorized(loop)).toBe(true);
  const due = f.service.loops().claimDue(now + 1)!;
  expect(due.requestId).not.toBeNull();
  await f.service.admitPersonalLoopCycle(due);
  const admitted = f.service.loops().byRequest(due.requestId!);
  expect(admitted?.loopId).toBe(loop.loopId);
  expect((await f.service.task(PLATFORM_OWNER_ACCOUNT_ID, due.requestId!)).request.requestId).toBe(due.requestId!);
});

test("an entry with audience granted still requires an existing Agent grant", async () => {
  const f = await fixture();
  const entry = await f.service.publishMcpEntry(PLATFORM_OWNER_ACCOUNT_ID, {
    agentId: f.agent.agentId, agentRevision: f.agent.revision, audience: "granted", anonymousExecution: false,
    capabilities: { plugins: [], mcp: [] },
  });
  expect(f.service.mcpEntryUsable(entry, caller)).toEqual({ ok: false, reason: "not_granted" });
  expect(f.service.mcpEntryUsable(entry, PLATFORM_OWNER_ACCOUNT_ID)).toEqual({ ok: true });
});

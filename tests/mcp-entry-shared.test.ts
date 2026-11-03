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
  const disabledUsers = new Set<string>();
  const isUserEnabled = (userId: string) => !disabledUsers.has(userId);
  const store = PersonalControlStore.open(root, { isUserEnabled }); cleanups.push(() => store.close());
  installBuiltinFixture(store, PLATFORM_OWNER_ACCOUNT_ID, "dws");
  const claim = store.claimProvider(PLATFORM_OWNER_ACCOUNT_ID, "dws", "auth");
  const attempt = randomUUID();
  const candidate = store.beginCandidate(claim, attempt);
  store.activateCandidate(claim, attempt, candidate.generation, { subjectId: "publisher", organizationId: "org", displayName: "Publisher" }, [{ id: "dws", ready: true, reason: null }]);
  store.releaseClaim(claim);
  const dispatches: Array<Parameters<PersonalExecutorLink["dispatchRun"]>[0]> = [];
  const cancelledRuns: string[] = [];
  const completions = new Map<string, ReturnType<typeof Promise.withResolvers<Awaited<ReturnType<PersonalExecutorLink["awaitRun"]>>>>>();
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async args => {
      dispatches.push(args);
      completions.set(`ref-${dispatches.length}`, Promise.withResolvers());
      return { runRef: `ref-${dispatches.length}`, runtimeRunId: `rt-${dispatches.length}`, taskId: `task-${dispatches.length}` };
    },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "task-1" }), runStatus: async () => ({ status: "completed" }),
    cancelRun: async runRef => { cancelledRuns.push(runRef); }, awaitRun: runRef => completions.get(runRef)!.promise, releaseRun: () => {},
  };
  const calls: Array<{ userId: string; actionId: string }> = [];
  const knowledgeCalls: Array<{ userId: string; requestedKbIds: string[] }> = [];
  const agentLoads: Array<{ ownerAccountId: string; agentId: string }> = [];
  const driver: PersonalActionDriver = { async *execute(input) { calls.push({ userId: input.userId, actionId: input.action.actionId }); yield { kind: "completed", payload: { result: { servedFor: input.userId } } } as PersonalExecutionEvent; } };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled,
    resolveAgent: (userId, { ownerAccountId, agentId, revision: expectedRevision }) => {
      if (userId !== PLATFORM_OWNER_ACCOUNT_ID || ownerAccountId !== PLATFORM_OWNER_ACCOUNT_ID || !isUserEnabled(userId)) return null;
      const definition = registry.getAgent(agentId);
      return definition?.enabled && definition.revision === expectedRevision
        ? { revision: definition.revision, catalogRevision: 1, actionIds: ["dws.doc.search"] } : null;
    },
    execution: { paths, loadAgent: (_paths, ref) => {
      agentLoads.push({ ownerAccountId: ref.ownerAccountId, agentId: ref.agentId });
      return ref.ownerAccountId === PLATFORM_OWNER_ACCOUNT_ID ? registry.getAgent(ref.agentId) : null;
    }, executor: { link: () => link, boundaryVerified: () => true }, driver,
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
  return { root, paths, registry, store, agent, service, dispatches, cancelledRuns, completions, calls, knowledgeCalls, agentLoads, disabledUsers, callbacks: service.executorCallbacks()! };
}

async function dispatchedLoop(f: Awaited<ReturnType<typeof fixture>>, index = 0) {
  for (let i = 0; i < 100 && !f.dispatches[index]?.loop; i += 1) await Bun.sleep(10);
  expect(f.dispatches[index]?.loop).toBeDefined();
  return f.dispatches[index]!.loop!;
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
  // Plain http to a remote host is accepted, and a loopback endpoint needs no extra acknowledgement.
  f.service.addMcpServer(PLATFORM_OWNER_ACCOUNT_ID, { serverId: "plain", label: "Plain", url: "http://example.test/mcp" });
  f.service.addMcpServer(PLATFORM_OWNER_ACCOUNT_ID, { serverId: "local", label: "Local", url: "https://127.0.0.1/mcp" });
  expect(f.service.listMcpServers(PLATFORM_OWNER_ACCOUNT_ID).map(item => item.serverId).sort()).toEqual(["gitlab", "local", "plain"]);
  // Still refused: a scheme other than http/https, credentials in the URL, and a private host without the acknowledgement.
  expect(codeOf(() => f.service.addMcpServer(PLATFORM_OWNER_ACCOUNT_ID, { serverId: "ftp", label: "FTP", url: "ftp://example.test/mcp" }))).toBe("INVALID_INPUT");
  expect(codeOf(() => f.service.addMcpServer(PLATFORM_OWNER_ACCOUNT_ID, { serverId: "creds", label: "Creds", url: "https://user:secret@example.test/mcp" }))).toBe("INVALID_INPUT");
  expect(codeOf(() => f.service.addMcpServer(PLATFORM_OWNER_ACCOUNT_ID, { serverId: "lan", label: "LAN", url: "http://10.0.0.5/mcp" }))).toBe("INVALID_INPUT");
  f.service.removeMcpServer(PLATFORM_OWNER_ACCOUNT_ID, "gitlab");
  f.service.removeMcpServer(PLATFORM_OWNER_ACCOUNT_ID, "plain");
  f.service.removeMcpServer(PLATFORM_OWNER_ACCOUNT_ID, "local");
  expect(f.service.listMcpServers(PLATFORM_OWNER_ACCOUNT_ID)).toEqual([]);
  expect(codeOf(() => f.service.removeMcpServer(PLATFORM_OWNER_ACCOUNT_ID, "gitlab"))).toBe("NOT_FOUND");
});

test("port-level: a personal MCP loop admits its next cycle under a stable request id", async () => {
  const f = await fixture();
  const original = f.registry.createAgent({ displayName: "Loop worker", modelId: "fixture.model", instructions: "Loop.", continuousTask: { enabled: true } });
  const agent = f.registry.updateAgent(original.agentId, original.revision, { instructions: "Watch release updates." });
  await expect(f.service.createTask(PLATFORM_OWNER_ACCOUNT_ID, {
    agent: { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, agentId: agent.agentId, revision: original.revision }, input: "stale task", idempotencyKey: randomUUID(),
  }, "mcp")).rejects.toMatchObject({ code: "UNAVAILABLE" });
  expect(f.dispatches).toHaveLength(0);
  const created = await f.service.createTask(PLATFORM_OWNER_ACCOUNT_ID, {
    agent: { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, agentId: agent.agentId, revision: agent.revision }, input: "mcp task", idempotencyKey: randomUUID(),
  }, "mcp");
  expect(created.request.source).toMatchObject({ provider: "mcp", conversationId: `mcp:${PLATFORM_OWNER_ACCOUNT_ID}` });
  const port = await dispatchedLoop(f);
  const ctx = { toolCallId: randomUUID(), signal: new AbortController().signal, deadlineAt: null };
  const started = await port.invoke("start", { goal: "Keep watching" }, ctx);
  const loop = f.service.loops().byRequest(created.request.requestId)!;
  expect(loop).toMatchObject({ loopId: started.loopId, status: "running", generation: 1,
    source: { request: { requestId: created.request.requestId, userId: PLATFORM_OWNER_ACCOUNT_ID, agent: created.request.agent } } });
  expect(f.service.personalLoopAuthorized(loop)).toBe(true);

  // Port-level only: the fake executor never ends; explicitly settle its real wait intent before claiming.
  const waited = await port.invoke("wait", { delay_seconds: 15, checkpoint: "release-1", summary: "No update yet" }, ctx);
  const settled = f.service.loops().settle(loop.loopId, loop.generation, created.request.requestId, Date.now());
  expect(settled).toMatchObject({ status: "waiting", nextWakeAt: waited.wake_at });
  const due = f.service.loops().claimDue(waited.wake_at as number)!;
  expect(due).toMatchObject({ loopId: loop.loopId, generation: 2 });
  expect(due.requestId).not.toBeNull();
  expect(due.requestId).not.toBe(created.request.requestId);
  expect(f.service.personalLoopAuthorized(due)).toBe(true);
  await f.service.admitPersonalLoopCycle(due);
  const admitted = f.service.loops().byRequest(due.requestId!);
  expect(admitted).toMatchObject({ loopId: loop.loopId, conversationKey: loop.conversationKey, sessionKey: loop.sessionKey });
  expect((await f.service.task(PLATFORM_OWNER_ACCOUNT_ID, due.requestId!)).request.requestId).toBe(due.requestId!);
  const nextPort = await dispatchedLoop(f, 1);
  expect(await nextPort.invoke("state", {}, ctx)).toMatchObject({ loop: { loopId: loop.loopId, status: "running" } });
});

test("port-level: a shared continuous Agent exposes a loop to its caller and withdrawal revokes it", async () => {
  const f = await fixture();
  const agent = f.registry.createAgent({ displayName: "Shared watcher", modelId: "fixture.model", instructions: "Watch.", continuousTask: { enabled: true } });
  const entry = await f.service.publishMcpEntry(PLATFORM_OWNER_ACCOUNT_ID, {
    agentId: agent.agentId, agentRevision: agent.revision, audience: "registered", anonymousExecution: false,
    capabilities: { plugins: [], mcp: [] },
  });
  const task = await f.service.createMcpEntryTask(caller, entry, {
    agent: { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, agentId: agent.agentId, revision: agent.revision },
    input: "Keep watching", idempotencyKey: randomUUID(),
  });
  const port = await dispatchedLoop(f);
  const ctx = { toolCallId: randomUUID(), signal: new AbortController().signal, deadlineAt: null };
  const started = await port.invoke("start", { goal: "Watch the shared release" }, ctx);
  const loop = f.service.loops().byRequest(task.request.requestId)!;
  expect(loop).toMatchObject({ loopId: started.loopId, status: "running",
    source: { request: { requestId: task.request.requestId, userId: caller,
      agent: { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID }, source: { provider: "mcp", mcpEntry: { entryId: entry.entryId, revision: entry.revision, fingerprint: entry.fingerprint } } } } });
  expect(f.service.personalLoopAuthorized(loop)).toBe(true);
  expect(f.service.listLoops(caller)).toContainEqual(expect.objectContaining({ loopId: loop.loopId }));
  expect(f.service.listLoops(PLATFORM_OWNER_ACCOUNT_ID)).toEqual([]);

  expect(f.service.unpublishMcpEntry(PLATFORM_OWNER_ACCOUNT_ID, agent.agentId, entry.revision).enabled).toBe(false);
  expect(f.service.personalLoopAuthorized(loop)).toBe(false);
  await expect(port.invoke("start", { goal: "Keep watching after withdrawal" }, ctx)).rejects.toThrow("loop_unavailable");
  await expect(port.invoke("wait", { delay_seconds: 15, checkpoint: "withdrawn", summary: "Must not schedule" }, ctx)).rejects.toThrow("loop_unavailable");
  expect(f.service.loops().get(loop.loopId)).toEqual(loop);
  expect(f.dispatches).toHaveLength(1);
});

test("port-level: disabled caller or publisher and unrelated task IDs cannot gain loop authority", async () => {
  const f = await fixture();
  const agent = f.registry.createAgent({ displayName: "Isolated watcher", modelId: "fixture.model", instructions: "Watch.", continuousTask: { enabled: true } });
  const entry = await f.service.publishMcpEntry(PLATFORM_OWNER_ACCOUNT_ID, {
    agentId: agent.agentId, agentRevision: agent.revision, audience: "registered", anonymousExecution: false,
    capabilities: { plugins: [], mcp: [] },
  });
  const create = () => f.service.createMcpEntryTask(caller, entry, {
    agent: { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, agentId: agent.agentId, revision: agent.revision },
    input: "Watch independently", idempotencyKey: randomUUID(),
  });
  const first = await create();
  const port = await dispatchedLoop(f);
  const ctx = { toolCallId: randomUUID(), signal: new AbortController().signal, deadlineAt: null };
  await port.invoke("start", { goal: "First task's loop" }, ctx);
  const loop = f.service.loops().byRequest(first.request.requestId)!;
  expect(f.service.personalLoopAuthorized(loop)).toBe(true);

  const second = await create();
  expect(second.request.requestId).not.toBe(first.request.requestId);
  expect(second.request.source.conversationId).toBe(first.request.source.conversationId);
  expect(second.request.source.connectionScope).toBe(first.request.source.connectionScope);
  const otherPort = await dispatchedLoop(f, 1);
  expect(await otherPort.invoke("list", {}, ctx)).toEqual({ loops: [] });
  await expect(otherPort.invoke("state", {}, ctx)).rejects.toThrow("loop_not_found");
  // Valid control arguments must not reach the first task, even for the same caller and Agent.
  for (const operation of ["pause", "resume", "stop"] as const) {
    await expect(otherPort.invoke(operation, { expected_revision: loop.revision }, ctx)).rejects.toThrow("loop_not_found");
  }
  await expect(otherPort.invoke("wait", { delay_seconds: 15, checkpoint: "other", summary: "Must not settle another task" }, ctx)).rejects.toThrow("loop_not_found");
  await expect(otherPort.invoke("complete", { summary: "Must not complete another task" }, ctx)).rejects.toThrow("loop_not_found");
  await expect(f.service.controlLoop(PLATFORM_OWNER_ACCOUNT_ID, loop.loopId, loop.revision, "pause")).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(f.service.loops().get(loop.loopId)).toEqual(loop);

  const secondStarted = await otherPort.invoke("start", { goal: "Second task's loop" }, ctx);
  const secondLoop = f.service.loops().byRequest(second.request.requestId)!;
  expect(secondStarted.loopId).toBe(secondLoop.loopId);
  expect(secondLoop.loopId).not.toBe(loop.loopId);
  expect(secondLoop.conversationKey).not.toBe(loop.conversationKey);
  expect(secondLoop.sessionKey).not.toBe(loop.sessionKey);
  expect(await otherPort.invoke("pause", { expected_revision: secondLoop.revision }, ctx)).toMatchObject({ loop: { loopId: secondLoop.loopId, status: "pausing" } });
  expect(f.service.loops().get(loop.loopId)).toEqual(loop);

  for (const disabled of [caller, PLATFORM_OWNER_ACCOUNT_ID]) {
    f.disabledUsers.add(disabled);
    try {
      expect(f.service.personalLoopAuthorized(loop)).toBe(false);
      await expect(port.invoke("start", { goal: "Must not restart while disabled" }, ctx)).rejects.toThrow("loop_unavailable");
      await expect(port.invoke("wait", { delay_seconds: 15, checkpoint: "disabled", summary: "Must not schedule" }, ctx)).rejects.toThrow("loop_unavailable");
      expect(f.service.loops().get(loop.loopId)).toEqual(loop);
    } finally {
      f.disabledUsers.delete(disabled);
    }
    expect(f.service.personalLoopAuthorized(loop)).toBe(true);
  }
});

test("port-level: a published child loop keeps the originating installation scope on its next cycle", async () => {
  const f = await fixture();
  const agent = f.registry.createAgent({ displayName: "Scoped watcher", modelId: "fixture.model", instructions: "Watch.", continuousTask: { enabled: true } });
  f.registry.createConnection({ connectionId: "loop-channel", displayName: "Channel", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  f.registry.discover({ provider: "dingtalk", connectionId: "loop-channel", conversationId: "group", conversationKind: "group", displayName: "Group", seenAt: 1 });
  const binding = f.registry.bindGroup("loop-channel", "group", agent.agentId, null);
  const ingressContext = {
    policy: { extraPrompt: "Original scope", skillMode: "none" as const, skills: [] }, webAccessEnabled: false, restricted: true,
    bindingEpoch: binding.bindingEpoch, installation: { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, installationId: binding.installationId },
  };
  const entry = await f.service.publishMcpEntry(PLATFORM_OWNER_ACCOUNT_ID, {
    agentId: agent.agentId, agentRevision: agent.revision, audience: "registered", capabilities: { plugins: [], mcp: [] },
  });
  const task = await f.service.createMcpEntryTask(caller, entry, {
    agent: { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, agentId: agent.agentId, revision: agent.revision }, input: "Watch", idempotencyKey: randomUUID(),
  }, { requestId: randomUUID(), requester: { kind: "account", accountId: caller }, teamContext: '{"schemaVersion":1,"team":null}', deadlineCapAt: null, ingressContext });
  const port = await dispatchedLoop(f);
  const ctx = { toolCallId: randomUUID(), signal: new AbortController().signal, deadlineAt: null };
  await port.invoke("start", { goal: "Keep scope" }, ctx);
  const loop = f.service.loops().byRequest(task.request.requestId)!;
  const waited = await port.invoke("wait", { delay_seconds: 15, checkpoint: "scoped", summary: "waiting" }, ctx);
  f.service.loops().settle(loop.loopId, loop.generation, task.request.requestId, Date.now());
  const due = f.service.loops().claimDue(Number(waited.wake_at))!;
  await f.service.admitPersonalLoopCycle(due);
  await dispatchedLoop(f, 1);
  expect(f.store.readRequest(caller, due.requestId!).source.ingressContext).toEqual(ingressContext);
  expect(f.dispatches[1]!.input.webAccessEnabled).toBe(false);
  expect(f.dispatches[1]!.input.skills).toEqual([]);
});

for (const completion of [false, true]) for (const nextCycle of [false, true]) test(`port-level: parent ending revokes its child's loop (completion=${completion}, nextCycle=${nextCycle})`, async () => {
  const f = await fixture();
  const childAgent = f.registry.createAgent({ displayName: "Child watcher", modelId: "fixture.model", instructions: "Watch.", continuousTask: { enabled: true } });
  const publish = (agentId: string) => f.service.publishMcpEntry(PLATFORM_OWNER_ACCOUNT_ID, {
    agentId, agentRevision: 1, audience: "registered", capabilities: { plugins: [], mcp: [] },
  });
  const parentEntry = await publish(f.agent.agentId), childEntry = await publish(childAgent.agentId);
  const create = (entry: typeof parentEntry) => ({ agent: { ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, agentId: entry.agentId, revision: 1 }, input: "Watch", idempotencyKey: randomUUID() });
  const parent = await f.service.createMcpEntryTask(caller, parentEntry, create(parentEntry));
  const child = await f.service.createMcpEntryTask(caller, childEntry, create(childEntry), {
    requestId: randomUUID(), requester: { kind: "parent_task", requestId: parent.request.requestId },
    teamContext: '{"schemaVersion":1,"team":null}', deadlineCapAt: Date.now() + 60_000,
  });
  const port = await dispatchedLoop(f, 1);
  const ctx = { toolCallId: randomUUID(), signal: new AbortController().signal, deadlineAt: null };
  await port.invoke("start", { goal: "Child work" }, ctx);
  const loop = f.service.loops().byRequest(child.request.requestId)!;
  const wait = await port.invoke("wait", { delay_seconds: 15, checkpoint: "waiting", summary: "waiting" }, ctx);
  f.service.loops().settle(loop.loopId, 1, child.request.requestId, Date.now());
  expect(f.service.personalLoopAuthorized(loop)).toBe(true);
  if (nextCycle) {
    const due = f.service.loops().claimDue(Number(wait.wake_at))!;
    await f.service.admitPersonalLoopCycle(due);
    await dispatchedLoop(f, 2);
    expect(Number((f.dispatches[2]!.input.limits as { max_wall_seconds: number }).max_wall_seconds)).toBeLessThanOrEqual(60);
    expect(f.store.readRequest(caller, due.requestId!).source.provider).toBe("agent");
  }
  if (completion) {
    f.completions.get("ref-1")!.resolve({ status: "completed", resultText: "Done" });
    for (let i = 0; i < 100 && (await f.service.task(caller, parent.request.requestId)).status !== "completed"; i++) await Bun.sleep(10);
    expect((await f.service.task(caller, parent.request.requestId)).status).toBe("completed");
  } else await f.service.cancelTask(caller, parent.request.requestId);
  expect(f.service.personalLoopAuthorized(loop)).toBe(false);
  if (nextCycle) expect(f.cancelledRuns).toContain("ref-3");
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

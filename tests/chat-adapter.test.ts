import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatAdapter, ensureChatConnection } from "../src/channels/chat/adapter.ts";
import type { MessageTarget, StreamUpdate } from "../src/channels/contracts.ts";
import { runtimeConversationId, type ChatRun, type WorkerChatOutput } from "../src/chat/model.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import type { CodingTaskRecord } from "../src/coding/task-model.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-chat-adapter-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  cleanups.push(() => workspaces.close());
  const credentials = CredentialStore.open(paths.credentialsFile);
  const connection = ensureChatConnection(registry, credentials);
  const agent = registry.createAgent({ displayName: "Shared", modelId: "fixture:model", pzoneAccess: "public" });
  const options = { registry, credentials, workspaces, acceptInbound: async (event: Parameters<Registry["acceptEvent"]>[0]) => {
    const accepted = registry.acceptEvent(event);
    return { inboxId: accepted.inboxId, duplicate: !accepted.inserted };
  } };
  const adapter = new ChatAdapter(options);
  await adapter.connect(connection);
  cleanups.push(() => adapter.disconnect(connection.connectionId));
  const run = (overrides: Partial<ChatRun> = {}): ChatRun => ({
    runId: crypto.randomUUID(), roomId: crypto.randomUUID(), messageId: crypto.randomUUID(),
    ownerAccountId: "owner-account", agentId: agent.agentId, agentRevision: agent.revision,
    author: { id: "human:visitor-account", kind: "human", handle: "visitor", displayName: "Visitor" },
    body: "Please help", createdAt: Date.now(), status: "queued", cursor: 0, ...overrides,
  });
  const target = (input: ChatRun): MessageTarget => ({
    connectionId: connection.connectionId, conversationId: runtimeConversationId(input.roomId, input.agentId),
    inboundTransportEventId: input.messageId, senderId: input.author.id, conversationKind: "direct",
  });
  return { root, paths, registry, workspaces, credentials, connection, agent, adapter, options, run, target };
}

function request(path = "", body?: unknown) {
  return new Request(`http://127.0.0.1/internal/chat/runs${path}`, {
    method: body === undefined ? "GET" : "POST",
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
}

async function submit(adapter: ChatAdapter, run: ChatRun) {
  const response = await adapter.handle(request("", run));
  expect(response?.status).toBe(202);
  return await response!.json() as { runId: string; inboxId: string; duplicate: boolean };
}

async function events(adapter: ChatAdapter, run: ChatRun, after = 0) {
  const response = await adapter.handle(request(`/${run.runId}/events?after=${after}`));
  expect(response?.status).toBe(200);
  return await response!.json() as { events: Array<{ sequence: number; output: WorkerChatOutput }>; complete: boolean };
}

function streamUpdate(connectionId: string, overrides: Partial<StreamUpdate> = {}): StreamUpdate {
  return { connectionId, streamId: "stream-one", operationId: "op-one", contentKey: "content", content: "Hello", full: true, final: false, error: false, ...overrides };
}

test("system chat connection is stable and distinct from management channels", async () => {
  const f = await fixture();
  expect(ensureChatConnection(f.registry, f.credentials)).toEqual(f.connection);
  expect(f.registry.listConnections()).toHaveLength(1);
  expect(f.connection.provider).toBe("chat");
  expect(f.adapter.capabilities(f.connection.connectionId)).toMatchObject({ streamingMessage: true, directSend: true, reaction: false });
});

test("run admission binds separate workspaces for each room and target agent", async () => {
  const f = await fixture();
  const second = f.registry.createAgent({ displayName: "Second", modelId: "fixture:model", pzoneAccess: "public" });
  const firstRun = f.run();
  const runs = [firstRun, f.run(), f.run({ roomId: firstRun.roomId, agentId: second.agentId, agentRevision: second.revision })];
  const workspaces = new Set<string>();
  for (const run of runs) {
    const accepted = await submit(f.adapter, run);
    const installation = f.registry.findInstallation("chat", f.connection.connectionId, f.target(run).conversationId)!;
    expect(installation.agentId).toBe(run.agentId);
    workspaces.add(installation.workspaceId);
    expect(f.registry.getInbox(accepted.inboxId)?.event).toMatchObject({
      provider: "chat", transportEventId: run.messageId, conversationId: f.target(run).conversationId,
      senderId: run.author.id, senderKind: "human", text: run.body, mentioned: true,
    });
  }
  expect(workspaces.size).toBe(3);
});

test("concurrent run retries preserve the inbox and binding while mismatched replays are rejected", async () => {
  const f = await fixture();
  const run = f.run();
  const [first, replay] = await Promise.all([submit(f.adapter, run), submit(f.adapter, { ...run, status: "running", cursor: 5 })]);
  expect(first.inboxId).toBe(replay.inboxId);
  expect(f.registry.findInstallation("chat", f.connection.connectionId, f.target(run).conversationId)?.revision).toBe(1);
  expect((await f.adapter.handle(request("", { ...run, body: "Different input" })))?.status).toBe(409);
  expect((await f.adapter.handle(request("", { ...run, runId: crypto.randomUUID() })))?.status).toBe(409);
});

test("new admission rejects private foreign callers, stale revisions, disabled agents and forged authors", async () => {
  const f = await fixture();
  const run = f.run();
  for (const invalid of [
    { ...run, author: { ...run.author, kind: "agent" } }, { ...run, body: " " },
    { ...run, agentRevision: run.agentRevision + 1 }, { ...run, arbitrary: true },
  ]) expect((await f.adapter.handle(request("", invalid)))?.status).toBeGreaterThanOrEqual(400);
  const privateAgent = f.registry.updateAgent(f.agent.agentId, f.agent.revision, { pzoneAccess: "off" });
  expect((await f.adapter.handle(request("", { ...run, agentRevision: privateAgent.revision })))?.status).toBe(403);
  await submit(f.adapter, { ...run, agentRevision: privateAgent.revision, author: { ...run.author, id: "human:owner-account" } });
  const disabled = f.registry.setAgentEnabled(privateAgent.agentId, false, privateAgent.revision);
  expect((await f.adapter.handle(request("", f.run({ agentRevision: disabled.revision, author: { ...run.author, id: "human:owner-account" } }))))?.status).toBe(403);
});

test("account workers reject run bindings for another owner", async () => {
  const f = await fixture();
  const old = process.env.VOXLOOM_ACCOUNT_ID;
  process.env.VOXLOOM_ACCOUNT_ID = "actual-owner";
  try {
    expect((await f.adapter.handle(request("", f.run())))?.status).toBe(403);
    await submit(f.adapter, f.run({ ownerAccountId: "actual-owner" }));
  } finally {
    if (old === undefined) delete process.env.VOXLOOM_ACCOUNT_ID;
    else process.env.VOXLOOM_ACCOUNT_ID = old;
  }
});

test("stream output and operation deduplication survive adapter and database reopen", async () => {
  const f = await fixture();
  const run = f.run();
  await submit(f.adapter, run);
  await f.adapter.startStream({ target: f.target(run), streamId: "stream-one", templateId: "chat-stream", contentKey: "content", content: "", title: "Reply", feedbackEnabled: false });
  const update = streamUpdate(f.connection.connectionId);
  await f.adapter.updateStream(update);
  await f.adapter.updateStream(update);
  const registry = Registry.open(f.paths.registryDb);
  cleanups.push(() => registry.close());
  const reopened = new ChatAdapter({ ...f.options, registry });
  await reopened.connect(f.connection);
  cleanups.push(() => reopened.disconnect(f.connection.connectionId));
  await reopened.updateStream(update);
  await reopened.updateStream(streamUpdate(f.connection.connectionId, { operationId: "op-two", content: " there", full: false, final: true }));
  const page = await events(reopened, run);
  expect(page.events.map((entry) => entry.output.body)).toEqual(["", "Hello", "Hello there"]);
  expect(page.events.map((entry) => entry.output.streamSeq)).toEqual([1, 2, 3]);
  expect(page.events.at(-1)?.output.state).toBe("published");
  expect(new Set(page.events.map((entry) => entry.output.messageKey)).size).toBe(1);
  expect((await events(reopened, run, page.events[1]!.sequence)).events).toEqual([page.events[2]!]);
  await expect(reopened.updateStream({ ...update, content: "Changed replay" })).rejects.toThrow();
});

test("plain and finalized retry sends retain stable message identities and route coding inbox targets", async () => {
  const f = await fixture();
  const run = f.run();
  const accepted = await submit(f.adapter, run);
  const first = await f.adapter.send(f.target(run), { text: "Reply", format: "text" });
  expect(await f.adapter.send(f.target(run), { text: "Reply", format: "text" })).toEqual(first);
  const final = { target: { ...f.target(run), inboundTransportEventId: accepted.inboxId }, idempotencyKey: "completion-key", replyToMessageId: accepted.inboxId, presentation: { kind: "text" as const, text: "Coding done", format: "markdown" as const } };
  const delivered = await f.adapter.sendFinalized(final);
  expect(await f.adapter.sendFinalized(final)).toEqual(delivered);
  expect((await events(f.adapter, run)).events.map((entry) => entry.output.body)).toEqual(["Reply", "Coding done"]);
  await expect(f.adapter.send({ ...f.target(run), conversationId: "another-room" }, { text: "Leak", format: "text" })).rejects.toThrow();
});

test("completion waits for the inbox and queued outbound delivery", async () => {
  const f = await fixture();
  const run = f.run();
  const accepted = await submit(f.adapter, run);
  expect((await events(f.adapter, run)).complete).toBe(false);
  const outbound = f.registry.enqueueOutbound({ inboxId: accepted.inboxId, connectionId: f.connection.connectionId, conversationId: f.target(run).conversationId, inboundTransportEventId: run.messageId, body: { text: "Result", format: "text" }, availableAt: Date.now() });
  f.registry.completeInbox(accepted.inboxId);
  expect((await events(f.adapter, run)).complete).toBe(false);
  f.registry.completeOutbound(outbound.outboundId, "receipt");
  expect((await events(f.adapter, run)).complete).toBe(true);
});

test("outputs larger than the platform event contract are rejected before spooling", async () => {
  const f = await fixture(); const run = f.run(); await submit(f.adapter, run);
  await expect(f.adapter.send(f.target(run), { text: "x".repeat(64_001), format: "text" })).rejects.toThrow();
  expect((await events(f.adapter, run)).events).toEqual([]);
  await f.adapter.send(f.target(run), { text: "x".repeat(64_000), format: "text" });
  expect((await events(f.adapter, run)).events[0]!.output.body.length).toBe(64_000);
});

test("cancelled runs stop queued work, suppress output and remain cancelled after restart", async () => {
  const f = await fixture();
  const run = f.run();
  const accepted = await submit(f.adapter, run);
  expect((await f.adapter.handle(request(`/${run.runId}/cancel`, {})))?.status).toBe(204);
  expect(f.registry.getInbox(accepted.inboxId)?.status).toBe("completed");
  expect(f.adapter.admitInbox(accepted.inboxId)).toBe(false);
  await f.adapter.send(f.target(run), { text: "Late output", format: "text" });
  const reopened = new ChatAdapter(f.options);
  await reopened.connect(f.connection);
  cleanups.push(() => reopened.disconnect(f.connection.connectionId));
  await submit(reopened, run);
  await reopened.send(f.target(run), { text: "Later output", format: "text" });
  expect(await events(reopened, run)).toEqual({ events: [], complete: true });
});

test("cancellation reaches a runtime that starts after the durable cancellation marker", async () => {
  const f = await fixture();
  const cancelled: Array<{ runId: string; operationId: string }> = [];
  const adapter = new ChatAdapter({ ...f.options, cancelRuntime: async (runId, operationId) => { cancelled.push({ runId, operationId }); } });
  await adapter.connect(f.connection);
  cleanups.push(() => adapter.disconnect(f.connection.connectionId));
  const run = f.run();
  const accepted = await submit(adapter, run);
  await adapter.handle(request(`/${run.runId}/cancel`, {}));
  await adapter.onRuntimeStarted(accepted.inboxId, { runtimeSessionId: "runtime-session", runtimeRunId: "runtime-run" });
  expect(cancelled).toEqual([{ runId: "runtime-run", operationId: `chat-cancel:${run.runId}:runtime-run` }]);
});

test("publication changes cancel queued admission permanently even when republished", async () => {
  const f = await fixture();
  const run = f.run();
  const accepted = await submit(f.adapter, run);
  const disabled = f.registry.updateAgent(f.agent.agentId, f.agent.revision, { pzoneAccess: "off" });
  expect(f.adapter.admitInbox(accepted.inboxId)).toBe(false);
  f.registry.updateAgent(disabled.agentId, disabled.revision, { pzoneAccess: "public" });
  expect(f.adapter.admitInbox(accepted.inboxId)).toBe(false);
  await f.adapter.send(f.target(run), { text: "Obsolete output", format: "text" });
  expect((await events(f.adapter, run)).events).toEqual([]);
});

async function codingTask(f: Awaited<ReturnType<typeof fixture>>, run: ChatRun, inboxId: string) {
  const installation = f.registry.findInstallation("chat", f.connection.connectionId, f.target(run).conversationId)!;
  const workspace = f.workspaces.open(installation);
  const taskId = `coding-task:${inboxId}`;
  const record: CodingTaskRecord = {
    taskId, installationId: installation.installationId, sourceInboxId: inboxId,
    connectionId: f.connection.connectionId, conversationId: f.target(run).conversationId, conversationKind: "direct",
    actorId: run.author.id, actorDisplayName: run.author.displayName, request: run.body, requestDigest: "fixture-digest",
    agentId: f.agent.agentId, agentRevision: f.agent.revision,
    agentSnapshot: { displayName: f.agent.displayName, instructions: f.agent.instructions, modelId: f.agent.modelId,
      thinkingEffort: null,
      capabilityPacks: ["coding"], codingExecutionMode: "background", limits: f.agent.limits, discloseCodePaths: false },
    agentSnapshotDigest: "snapshot-digest", codingWorkspaceId: "fixture-coding-workspace", codingWorkspaceRevision: 1,
    codingWorkspaceRootDigest: "root-digest", authoritySnapshot: { capabilities: ["coding"], requiresWrite: false,
      limits: f.agent.limits, toolCatalogDigest: "tools-digest", knowledgeRevisions: [] },
    executionMode: "background", taskBrief: { schemaVersion: "voxloom.coding-task-brief.v1", intention: run.body,
      steps: ["Inspect"], deliverables: ["Report"], source: "fallback" }, taskBriefDigest: "brief-digest",
    messageProtocolVersion: 2, completionDelivery: "proactive_required", status: "queued", executorKind: "aerie",
    executorIdentity: "fixture-aerie", delegate: null, attemptCount: 0, revision: 1, runtimeSessionId: "",
    parentRuntimeRunId: "", resumeId: "", childRuntimeRunIds: [], integrationState: "pending", resultText: "", errorText: "",
    notificationState: "pending", publicProjection: { schemaVersion: "voxloom.coding-public-projection.v1",
      intention: run.body, status: "queued", summary: "", resumable: false }, publicProjectionDigest: "public-digest",
    admittedAt: Date.now(), startedAt: null, completedAt: null, updatedAt: Date.now(),
  };
  const task = workspace.createCodingTask(record);
  f.registry.ensureCodingTaskSchedule({ taskId, installationId: installation.installationId, availableAt: Date.now() });
  return { task, installation, workspace };
}

test("background coding keeps the run open until execution and its delivery both finish", async () => {
  const f = await fixture();
  const run = f.run();
  const accepted = await submit(f.adapter, run);
  const { task, workspace } = await codingTask(f, run, accepted.inboxId);
  f.registry.completeInbox(accepted.inboxId);
  expect((await events(f.adapter, run)).complete).toBe(false);
  const finished = workspace.transitionCodingTask({ taskId: task.taskId, expectedRevision: task.revision,
    expectedStatus: "queued", nextStatus: "completed", updatedAt: Date.now(), eventType: "fixture.completed", detail: {} });
  expect((await events(f.adapter, run)).complete).toBe(false);
  workspace.transitionCodingTask({ taskId: task.taskId, expectedRevision: finished.revision,
    expectedStatus: "completed", nextStatus: "completed", updatedAt: Date.now(), eventType: "fixture.delivered", detail: {},
    patch: { notificationState: "delivered" } });
  expect((await events(f.adapter, run)).complete).toBe(true);
});

test("cancellation stops background coding even when intake admits it after cancellation", async () => {
  const f = await fixture();
  const run = f.run();
  const accepted = await submit(f.adapter, run);
  await f.adapter.handle(request(`/${run.runId}/cancel`, {}));
  const { task, workspace } = await codingTask(f, run, accepted.inboxId);
  const deadline = Date.now() + 2_000;
  while (f.registry.getCodingTaskSchedule(task.taskId)?.status !== "cancelled" && Date.now() < deadline) await Bun.sleep(10);
  expect(f.registry.getCodingTaskSchedule(task.taskId)?.status).toBe("cancelled");
  expect(workspace.getCodingTask(task.taskId)?.status).toBe("cancelled");
});

test("terminal runs remain incomplete while an output page is truncated", async () => {
  const f = await fixture();
  const run = f.run();
  const accepted = await submit(f.adapter, run);
  for (let index = 0; index < 101; index += 1) await f.adapter.send(f.target(run), { text: `Output ${index}`, format: "text" });
  f.registry.completeInbox(accepted.inboxId);
  const first = await events(f.adapter, run);
  expect(first.events).toHaveLength(100);
  expect(first.complete).toBe(false);
  const final = await events(f.adapter, run, first.events.at(-1)!.sequence);
  expect(final.events).toHaveLength(1);
  expect(final.complete).toBe(true);
});

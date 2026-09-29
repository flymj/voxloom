import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatAdapter, ensureChatConnection } from "../src/channels/chat/adapter.ts";
import { WorkbenchAdapter } from "../src/channels/workbench/adapter.ts";
import { ensureWorkbenchConnection } from "../src/channels/workbench/ensure.ts";
import { agentActorId, runtimeConversationId, type ChatActor, type ChatMessage, type ChatRun } from "../src/chat/model.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { FakeRuntime } from "./helpers/dispatch-fixture.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-chat-context-"));
  const paths = resolvePaths(root, {}), registry = Registry.open(paths.registryDb);
  const credentials = CredentialStore.open(paths.credentialsFile), workspaces = new WorkspaceManager(paths.workspacesDir);
  cleanups.push(() => { workspaces.close(); registry.close(); rmSync(root, { recursive: true, force: true }); });
  const connection = ensureChatConnection(registry, credentials);
  const agents = ["First", "Second"].map(displayName => registry.createAgent({
    displayName, instructions: "Follow the room conversation.", modelId: "fixture:model", pzoneAccess: "public",
  }));
  const members: ChatActor[] = agents.map((agent, index) => ({
    id: agentActorId({ ownerAccountId: "owner", agentId: agent.agentId }), kind: "agent",
    handle: `a${index + 1}`, displayName: agent.displayName, ownerAccountId: "owner", agentId: agent.agentId,
  }));
  const author: ChatActor = { id: "human:visitor", kind: "human", handle: "visitor", displayName: "Visitor" };
  const adapter = new ChatAdapter({ registry, credentials, workspaces, acceptInbound: async event => {
    const result = registry.acceptEvent(event); return { inboxId: result.inboxId, duplicate: !result.inserted };
  } });
  await adapter.connect(connection);
  cleanups.push(() => adapter.disconnect(connection.connectionId));
  const message = (roomId: string, actor: ChatActor, body: string): ChatMessage & { author: ChatActor } => ({
    id: crypto.randomUUID(), roomId, actorId: actor.id, author: actor, body,
    state: "published", streamSeq: 0, createdAt: 100, updatedAt: 100,
  });
  const run = (overrides: Partial<ChatRun> = {}): ChatRun => {
    const roomId = overrides.roomId ?? crypto.randomUUID();
    const trigger = message(roomId, overrides.author ?? author, overrides.body ?? "@a1 CURRENT_TRIGGER");
    return { runId: crypto.randomUUID(), roomId, messageId: trigger.id, author: trigger.author, body: trigger.body,
      ownerAccountId: "owner", agentId: agents[0]!.agentId, agentRevision: agents[0]!.revision,
      createdAt: 100, status: "queued", cursor: 0, chainId: crypto.randomUUID(), initiatorUserId: "visitor", roomKind: "group",
      context: { kind: "group", title: "Shared room", members: [author, ...members], messages: [trigger] }, ...overrides };
  };
  return { registry, credentials, workspaces, connection, agents, members, author, adapter, message, run };
}

async function post(adapter: ChatAdapter, run: ChatRun) {
  return (await adapter.handle(new Request("http://127.0.0.1/internal/chat/runs", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(run),
  })))!;
}

test("one group message fans out to two Agents in the same worker without sharing an inbox", async () => {
  const f = await fixture(), first = f.run();
  const second = { ...first, runId: crypto.randomUUID(), agentId: f.agents[1]!.agentId, agentRevision: f.agents[1]!.revision };
  const inboxes: string[] = [];
  for (const run of [first, second]) {
    const response = await post(f.adapter, run);
    expect(response.status).toBe(202);
    const admitted = await response.json() as { inboxId: string; duplicate: boolean };
    inboxes.push(admitted.inboxId);
    const transport = createHash("sha256").update(JSON.stringify([run.messageId, run.agentId])).digest("hex");
    expect(f.registry.getInbox(admitted.inboxId)?.event).toMatchObject({ transportEventId: transport, senderKind: "human", conversationKind: "group" });
    expect(await (await post(f.adapter, { ...run, cursor: 20, status: "running" })).json()).toMatchObject({ inboxId: admitted.inboxId, duplicate: true });
    expect((await post(f.adapter, { ...run, runId: crypto.randomUUID() })).status).toBe(409);
  }
  expect(new Set(inboxes).size).toBe(2);
});

test("canonical Chat dispatch uses the immutable full room snapshot once as user data", async () => {
  const f = await fixture(), run = f.run(), context = run.context!;
  const departed: ChatActor = { id: "agent:another:departed", ownerAccountId: "another", agentId: "departed", kind: "agent", handle: "a9", displayName: "Earlier Agent" };
  context.messages.unshift(f.message(run.roomId, f.author, "QUIET_WITHOUT_MENTION"), f.message(run.roomId, departed, "OTHER_AGENT_REPLY"));
  const accepted = await post(f.adapter, run);
  expect(accepted.status).toBe(202);
  const { inboxId } = await accepted.json() as { inboxId: string };
  // Mutation after admission cannot change the durable execution snapshot.
  context.messages[0]!.body = "MUTATED_AFTER_ADMISSION";
  const installation = f.registry.findInstallation("chat", f.connection.connectionId, runtimeConversationId(run.roomId, run.agentId))!;
  const workspace = f.workspaces.open(installation);
  workspace.retainInboundMessage({ inboxId: "local-inbox", messageType: "text", actorId: "local-only", actorDisplayName: "Hidden",
    text: "WORKER_LOCAL_HISTORY_MUST_NOT_APPEAR", occurredAt: 99, recordedAt: 99, expectsReply: true });
  const runtime = new FakeRuntime(); runtime.runResultText = "Room response";
  let knowledgeCalls = 0;
  const dispatcher = new Dispatcher({ registry: f.registry, workspaces: f.workspaces, channels: f.adapter, runtime,
    workerId: "chat-context-test", leaseMs: 30_000, maxAttempts: 2,
    knowledge: { build: async () => { knowledgeCalls++; return "LOCAL_KNOWLEDGE_CONTEXT"; } },
    admitInbox: id => f.adapter.admitInbox(id), onRuntimeStarted: (id, started) => f.adapter.onRuntimeStarted(id, started) });
  cleanups.push(() => dispatcher.stop());
  await dispatcher.tick();
  expect(runtime.calls).toHaveLength(1);
  const input = runtime.calls[0]!;
  expect(input).toMatchObject({ correlationId: inboxId, chatIsolation: true, requestedCapabilities: ["read"],
    agentId: run.agentId, telemetry: { source: "chat", installationId: installation.installationId } });
  expect(input).not.toHaveProperty("hostGrant");
  expect(input).not.toHaveProperty("telemetry.taskId");
  expect(input).not.toHaveProperty("telemetry.attemptId");
  expect(knowledgeCalls).toBe(0);
  for (const text of ["QUIET_WITHOUT_MENTION", "OTHER_AGENT_REPLY", "CURRENT_TRIGGER"]) {
    expect(input.message.split(text)).toHaveLength(2);
    expect(input.instructions.join("\n")).not.toContain(text);
  }
  expect(input.message).toContain('"handle": "a1"');
  expect(input.message).toContain('"handle": "a2"');
  expect(input.instructions.join("\n")).toContain("@handle");
  expect(JSON.stringify(input)).not.toContain("WORKER_LOCAL_HISTORY_MUST_NOT_APPEAR");
  expect(JSON.stringify(input)).not.toContain("LOCAL_KNOWLEDGE_CONTEXT");
  expect(JSON.stringify(input)).not.toContain("MUTATED_AFTER_ADMISSION");
  expect(input.instructions.join("\n")).not.toContain("RECENT_CONVERSATION_CONTEXT");
  const other = f.run({ roomId: "different-room", body: "OTHER_ROOM_ONLY" });
  expect((await post(f.adapter, other)).status).toBe(202);
  await dispatcher.tick();
  expect(runtime.calls).toHaveLength(2);
  expect(runtime.calls[1]!.message).toContain("OTHER_ROOM_ONLY");
  expect(JSON.stringify(runtime.calls[1])).not.toContain("QUIET_WITHOUT_MENTION");
  expect(JSON.stringify(runtime.calls[1])).not.toContain("OTHER_AGENT_REPLY");
});

test("Agent-authored triggers remain bots and direct private authorization follows the human initiator", async () => {
  const f = await fixture(), agentAuthor = f.members[1]!;
  const group = f.run({ author: agentAuthor, body: "@a1 Peer handoff" });
  const accepted = await post(f.adapter, group);
  expect(accepted.status).toBe(202);
  const { inboxId } = await accepted.json() as { inboxId: string };
  expect(f.registry.getInbox(inboxId)?.event).toMatchObject({ senderId: agentAuthor.id, senderKind: "bot" });
  const runtime = new FakeRuntime(); runtime.runResultText = "Reply to the peer";
  const dispatcher = new Dispatcher({ registry: f.registry, workspaces: f.workspaces, channels: f.adapter, runtime,
    workerId: "chat-peer-test", leaseMs: 30_000, maxAttempts: 2, admitInbox: id => f.adapter.admitInbox(id) });
  cleanups.push(() => dispatcher.stop());
  await dispatcher.tick();
  expect(runtime.calls).toHaveLength(1);
  const prompt = JSON.parse(runtime.calls[0]!.message.slice("CHAT_ROOM_CONTEXT\n".length));
  expect(prompt.current_sender).toEqual(agentAuthor);
  expect(prompt.assistant).toEqual(f.members[0]);
  expect(prompt.trigger_message_id).toBe(group.messageId);
  const privateAgent = f.registry.updateAgent(f.agents[0]!.agentId, f.agents[0]!.revision, { pzoneAccess: "off" });
  const privateRun = f.run({ author: agentAuthor, agentRevision: privateAgent.revision, initiatorUserId: "owner", roomKind: "direct" });
  privateRun.context!.kind = "direct";
  expect((await post(f.adapter, privateRun)).status).toBe(202);
  const denied = { ...privateRun, runId: crypto.randomUUID(), initiatorUserId: "visitor" };
  expect((await post(f.adapter, denied)).status).toBe(403);
  const inGroup = f.run({ agentRevision: privateAgent.revision, initiatorUserId: "owner", author: { ...f.author, id: "human:owner" } });
  expect((await post(f.adapter, inGroup)).status).toBe(403);
  expect(f.adapter.admitInbox(inboxId)).toBe(false);
});

test("worker rejects cross-room, unpublished, oversized and mismatched immutable contexts", async () => {
  const f = await fixture();
  for (const mutate of [
    (run: ChatRun) => { run.context!.messages[0]!.roomId = "foreign-room"; },
    (run: ChatRun) => { run.context!.messages[0]!.state = "streaming"; },
    (run: ChatRun) => { run.context!.messages[0]!.body = "not the trigger"; },
    (run: ChatRun) => { run.context!.messages[0]!.author = f.members[0]!; },
    (run: ChatRun) => { run.context!.messages.unshift(...Array.from({ length: 5 }, () => f.message(run.roomId, f.author, "x".repeat(64_000)))); },
    (run: ChatRun) => { delete run.initiatorUserId; },
    (run: ChatRun) => { run.context!.messages = []; },
  ]) {
    const run = f.run(); mutate(run);
    expect((await post(f.adapter, run)).status).toBe(400);
  }
  const large = f.run({ body: "汉".repeat(60_000) });
  expect(Buffer.byteLength(JSON.stringify(large))).toBeGreaterThan(300_000);
  expect((await post(f.adapter, large)).status).toBe(202);
});

test("real worker HTTP accepts a full Chat snapshot while other APIs retain their body limit", async () => {
  const f = await fixture();
  const leaf = new WorkbenchAdapter({ registry: f.registry, credentials: f.credentials, workspaces: f.workspaces,
    chat: f.adapter, accountWorker: true, listen: { port: 0 }, acceptInbound: async event => {
      const result = f.registry.acceptEvent(event); return { inboxId: result.inboxId, duplicate: !result.inserted };
    } });
  await leaf.connect(ensureWorkbenchConnection(f.registry, f.credentials));
  cleanups.push(() => leaf.stopListening());
  const location = new URL(leaf.openUrl()!);
  const token = new URLSearchParams(location.hash.slice(1)).get("token")!;
  const headers = { authorization: `Bearer ${token}`, origin: location.origin, "content-type": "application/json" };
  const large = f.run({ body: "汉".repeat(60_000) });
  const body = JSON.stringify(large);
  expect(Buffer.byteLength(body)).toBeGreaterThan(300_000);
  const accepted = await fetch(`${location.origin}/internal/chat/runs`, { method: "POST", headers, body });
  expect(accepted.status).toBe(202);
  expect((await fetch(`${location.origin}/api/workbench/v1/threads`, {
    method: "POST", headers, body: JSON.stringify({ agentId: f.agents[0]!.agentId, padding: "x".repeat(129 * 1024) }),
  })).status).toBe(413);
});

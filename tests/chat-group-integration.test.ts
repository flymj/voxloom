import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import type { AccountWorkerPool } from "../src/accounts/worker-manager.ts";
import { ChatAdapter, ensureChatConnection } from "../src/channels/chat/adapter.ts";
import { WorkbenchAdapter } from "../src/channels/workbench/adapter.ts";
import { ensureWorkbenchConnection } from "../src/channels/workbench/ensure.ts";
import { ChatCoordinator } from "../src/chat/coordinator.ts";
import { TenantAgentDirectory } from "../src/chat/directory.ts";
import { humanActor, runtimeConversationId, type ChatActor, type ChatMessage, type ChatRun } from "../src/chat/model.ts";
import { ChatStore } from "../src/chat/store.ts";
import { ChatWorkerClient } from "../src/chat/worker-client.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { FakeRuntime } from "./helpers/dispatch-fixture.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function resources(root: string) {
  const paths = resolvePaths(root, {});
  const registry = Registry.open(paths.registryDb);
  const credentials = CredentialStore.open(paths.credentialsFile);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  cleanups.push(() => { workspaces.close(); registry.close(); });
  return {
    paths, registry, credentials, workspaces,
    acceptInbound: async (event: Parameters<Registry["acceptEvent"]>[0]) => {
      const accepted = registry.acceptEvent(event);
      return { inboxId: accepted.inboxId, duplicate: !accepted.inserted };
    },
  };
}

interface Prompt {
  assistant: ChatActor;
  current_sender: ChatActor;
  trigger_message_id: string;
  members: ChatActor[];
  messages: Array<ChatMessage & { author: ChatActor }>;
}
function prompt(message: string): Prompt {
  expect(message.startsWith("CHAT_ROOM_CONTEXT\n")).toBe(true);
  return JSON.parse(message.slice("CHAT_ROOM_CONTEXT\n".length)) as Prompt;
}

test("shared group handoff crosses the real worker and dispatcher with authored full history and isolated Agent workspaces", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-group-e2e-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const platform = resources(root);
  const accounts = platform.registry.accounts();
  const invitation = accounts.createInvitation({ maxUses: 2 });
  const alice = (await accounts.register({ username: "alice", password: "alice-fixture-password", invitationCode: invitation.code })).user;
  const bob = (await accounts.register({ username: "bob", password: "bob-fixture-password", invitationCode: invitation.code })).user;
  const worker = resources(prepareAccountTenant(platform.paths, alice.userId).root);
  const definitions = ["研究助手", "Code Reviewer"].map(displayName => worker.registry.createAgent({
    displayName, instructions: "Discuss the shared Room with its members.", modelId: "fixture:model", pzoneAccess: "public",
  }));
  const directory = new TenantAgentDirectory(platform.paths, accounts);
  const agents = definitions.map(agent => directory.get(bob.userId, { ownerAccountId: alice.userId, agentId: agent.agentId })!);
  expect(agents.every(agent => agent?.ownerAccountId === alice.userId)).toBe(true);

  const adapter = new ChatAdapter(worker);
  const connection = ensureChatConnection(worker.registry, worker.credentials);
  await adapter.connect(connection);
  cleanups.push(() => adapter.disconnect(connection.connectionId));
  // The real account-worker HTTP surface authenticates ChatWorkerClient before
  // forwarding to ChatAdapter. Only the model is simulated below.
  const leaf = new WorkbenchAdapter({ ...worker, accountWorker: true, chat: adapter, listen: { port: 0 } });
  await leaf.connect(ensureWorkbenchConnection(worker.registry, worker.credentials));
  cleanups.push(() => leaf.stopListening());
  const url = new URL(leaf.openUrl()!);
  const destination = { origin: url.origin, token: new URLSearchParams(url.hash.slice(1)).get("token")! };
  const workerOwners: string[] = [];
  const workers: AccountWorkerPool = {
    ensure: async ownerId => { workerOwners.push(ownerId); return destination; },
    reconcile: async () => {}, close: async () => {},
  };
  const execution = new ChatWorkerClient(workers);
  const store = new ChatStore(platform.registry.chatDatabase());
  const coordinator = new ChatCoordinator(store, directory, execution);
  cleanups.push(() => coordinator.close());
  const runtime = new FakeRuntime();
  const dispatcher = new Dispatcher({
    registry: worker.registry, workspaces: worker.workspaces, runtime, channels: adapter,
    workerId: "group-integration", leaseMs: 30_000, maxAttempts: 2,
    admitInbox: inboxId => adapter.admitInbox(inboxId),
    onRuntimeStarted: (inboxId, started) => adapter.onRuntimeStarted(inboxId, started),
  });
  cleanups.push(() => dispatcher.stop());

  const room = store.createGroup(alice, { title: "Shared review", humans: [bob], agents });
  const [first, second] = agents.map(agent => room.members.find(member => member.id === agent.id)!);
  expect([first!.handle, second!.handle]).toEqual(["研究助手", "Code Reviewer"]);
  const aliceNote = "ALICE_PLAIN_CONTEXT: compare the two designs.";
  const bobNote = "BOB_PLAIN_CONTEXT: keep the migration small.";
  expect(store.admitMessage(alice, room.id, aliceNote, "alice-context", []).runs).toHaveLength(0);
  expect(store.admitMessage(bob, room.id, bobNote, "bob-context", []).runs).toHaveLength(0);
  await coordinator.tick();
  await dispatcher.tick();
  expect(runtime.calls).toHaveLength(0);

  const question = "@研究助手 HUMAN_TRIGGER: suggest the first step.";
  const admitted = store.admitMessage(bob, room.id, question, "human-trigger", [agents[0]!]);
  expect(admitted.runs).toHaveLength(1);
  const repeated = store.admitMessage(bob, room.id, question, "human-trigger", [agents[0]!]);
  expect(repeated.message.id).toBe(admitted.message.id);
  const firstReply = "AGENT_A_REPLY: stage the migration. @Code Reviewer check the plan.";
  const secondReply = "AGENT_B_REPLY: the staged plan fits the shared constraints.";
  runtime.runResultText = firstReply;

  // No background timer drives either side: every admitted call is executed by
  // the real Dispatcher, then polled and relayed by the real Coordinator.
  for (let attempt = 0; attempt < 8; attempt++) {
    await coordinator.tick();
    await dispatcher.tick();
    await coordinator.tick();
    if (runtime.calls.length >= 1) runtime.runResultText = secondReply;
    if (store.messages(bob.userId, room.id).messages.some(message => message.body === secondReply && message.state === "published")) break;
  }
  expect(runtime.calls).toHaveLength(2);
  const [firstInput, secondInput] = runtime.calls;
  const firstPrompt = prompt(firstInput!.message);
  const secondPrompt = prompt(secondInput!.message);
  expect(firstPrompt.assistant).toEqual(first!);
  expect(firstPrompt.current_sender).toEqual(humanActor(bob));
  expect(firstPrompt.messages.map(message => message.body)).toEqual([aliceNote, bobNote, question]);
  expect(secondPrompt.assistant).toEqual(second!);
  expect(secondPrompt.current_sender).toEqual(first!);
  expect(secondPrompt.messages.map(message => message.body)).toEqual([aliceNote, bobNote, question, firstReply]);
  expect(secondPrompt.messages.map(message => message.author.id)).toEqual([
    humanActor(alice).id, humanActor(bob).id, humanActor(bob).id, first!.id,
  ]);
  expect(secondPrompt.members).toEqual(room.members);
  expect(secondPrompt.trigger_message_id).toBe(secondPrompt.messages.at(-1)!.id);
  for (const input of runtime.calls) {
    expect(input).toMatchObject({ chatIsolation: true, requestedCapabilities: ["read"] });
    expect(input.instructions.join("\n")).not.toContain(aliceNote);
    expect(input.message.split(aliceNote)).toHaveLength(2);
    expect(input.message.split(bobNote)).toHaveLength(2);
  }

  const installations = definitions.map(agent => worker.registry.findInstallation(
    "chat", connection.connectionId, runtimeConversationId(room.id, agent.agentId),
  )!);
  expect(installations.every(Boolean)).toBe(true);
  expect(new Set(installations.map(installation => installation.workspaceId)).size).toBe(2);
  expect(new Set(installations.map(installation => installation.installationId)).size).toBe(2);
  expect(runtime.calls.map(input => input.workspaceId)).toEqual(installations.map(installation => installation.workspaceId));
  expect(new Set(runtime.calls.map(input => input.sessionScopeId)).size).toBe(2);
  expect(new Set(workerOwners)).toEqual(new Set([alice.userId]));

  const workerRuns = worker.registry.chatDatabase().query(
    "SELECT run_id,inbox_id,request_json FROM worker_chat_runs ORDER BY rowid",
  ).all() as Array<{ run_id: string; inbox_id: string; request_json: string }>;
  expect(workerRuns).toHaveLength(2);
  expect(new Set(workerRuns.map(run => run.inbox_id)).size).toBe(2);
  expect(worker.registry.getInbox(workerRuns[1]!.inbox_id)?.event).toMatchObject({
    senderId: first!.id, senderKind: "bot", conversationKind: "group",
  });
  const relayed = JSON.parse(workerRuns[1]!.request_json) as ChatRun;
  expect(relayed).toMatchObject({ author: first, initiatorUserId: bob.userId, chainId: admitted.runs[0]!.chainId });
  for (const run of workerRuns) {
    expect(store.getRun(run.run_id)?.status).toBe("completed");
    // Real HTTP admission retries must preserve inboxes and must not execute
    // the model or append either Agent response a second time.
    await execution.dispatch(store.getRun(run.run_id)!);
  }
  for (let attempt = 0; attempt < 3; attempt++) { await dispatcher.tick(); await coordinator.tick(); }
  expect(runtime.calls).toHaveLength(2);
  expect(store.activeRuns()).toHaveLength(0);
  expect(store.pendingRelays()).toHaveLength(0);
  const history = store.messages(bob.userId, room.id).messages;
  expect(history.map(message => message.body)).toEqual([aliceNote, bobNote, question, firstReply, secondReply]);
  expect(history.map(message => message.actorId)).toEqual([
    humanActor(alice).id, humanActor(bob).id, humanActor(bob).id, first!.id, second!.id,
  ]);
  expect(history.every(message => message.state === "published")).toBe(true);
  expect(new Set(history.map(message => message.id)).size).toBe(5);
  expect(store.messages(alice.userId, room.id).messages).toEqual(history);
}, 15_000);

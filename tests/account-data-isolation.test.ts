import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { DreamService } from "../src/dream/dream-service.ts";
import { citeAllHandles } from "./helpers/dream-handles.ts";
import { WORKBENCH_SENDER_ID } from "../src/channels/workbench/model.ts";
import type { ChannelEvent } from "../src/domain.ts";
import * as runtimeHost from "../src/runtime/runtime-host.ts";
import { REGISTRY_SCHEMA_VERSION, Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeSettings } from "../src/config/settings.ts";
import { agentHomePath } from "../src/workspaces/agent-workspaces.ts";
import { FakeChannel, FakeRuntime } from "./helpers/dispatch-fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function worker(account: string) {
  const root = mkdtempSync(join(tmpdir(), `voxloom-account-data-${account}-`));
  const path = join(root, "registry.sqlite");
  const registry = Registry.open(path);
  const db = new Database(path, { strict: true });
  const workspaces = new WorkspaceManager(join(root, "workspaces"));
  cleanups.push(() => { workspaces.close(); db.close(); registry.close(); rmSync(root, { recursive: true, force: true }); });
  registry.createConnection({ connectionId: "wb", provider: "workbench", displayName: "Workbench",
    clientId: "wb", robotCode: "wb", secretRef: "wb/fixture", secretGeneration: 1 });
  registry.configureConnection("wb", { defaultAgentId: null, streamingCardTemplateId: "stream",
    streamingCardContentKey: "content", reactionEmoji: null }, 1);
  const created = registry.createAgent({ displayName: "Developer", instructions: `${account} private instructions`,
    modelId: "fixture:model", dreamTime: "02:00",
    knowloomKbs: [`${account}-kb`] });
  // Deliberately collide persisted IDs as well as names across independent files.
  // Only temporary fixture databases are changed; all subsequent operations use Registry.
  const agentId = "00000000-0000-4000-8000-000000000001";
  db.query("UPDATE agents SET agent_id=? WHERE agent_id=?").run(agentId, created.agentId);
  db.query("UPDATE agent_revisions SET agent_id=? WHERE agent_id=?").run(agentId, created.agentId);
  // R12: write authority comes from the Agent's working directory (the auto-created home), not a bound repository.
  const paths = resolvePaths(join(root, "data"));
  writeSettings(paths, { workspaceWriteWithoutSandbox: true });
  const coding = { rootPath: agentHomePath(paths, "00000000-0000-4000-8000-000000000001") };
  registry.discover({ provider: "workbench", connectionId: "wb", conversationId: "chat",
    conversationKind: "group", displayName: "Chat", seenAt: 1 });
  const bound = registry.bindGroup("wb", "chat", agentId, null,
    { dreamTimeOverride: "03:00" });
  db.query("UPDATE installations SET installation_id=?,workspace_id=? WHERE installation_id=?")
    .run("00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000003", bound.installationId);
  const installation = registry.getInstallation("00000000-0000-4000-8000-000000000002")!;
  const agent = registry.getAgent(agentId)!;
  const peer = registry.createAgent({ displayName: `${account} colleague`, modelId: "fixture:model" });
  const delegate = registry.createAgent({ displayName: "Cloud delegate", modelId: "fixture:model",
    kind: "qca", qcaAgentId: "agent_remote", qcaEnvironmentId: "env_remote" });
  const runtime = new FakeRuntime();
  const channel = new FakeChannel(0);
  const knowledge: Array<readonly string[] | string | null | undefined> = [];
  const dependencies = { registry, workspaces, runtime, paths, channels: channel, workerId: account,
    leaseMs: 100, maxAttempts: 3,
    knowledge: { build: (_store: unknown, _query: string, kbs?: readonly string[] | string | null) => {
      knowledge.push(kbs); return `${account} private knowledge`;
    } },
  };
  const accept = (text: string, transportEventId = "shared-event", mentioned = true, senderId = `user:${account}`) => {
    const event: ChannelEvent = { provider: "workbench", connectionId: "wb", conversationId: "chat",
      conversationKind: "group", conversationTitle: "Chat", transportEventId,
      senderId, senderDisplayName: account, mentioned,
      messageType: "text", text, occurredAt: 1, receivedAt: 1 };
    return registry.acceptEvent(event);
  };
  return { root, path, db, registry, workspaces, installation, agent, peer, delegate,
    coding, runtime, channel, knowledge, dependencies, accept };
}

test("account-prefixed senders use ordinary intake, full Runtime authority and streaming in separate workers", async () => {
  const alice = worker("alice");
  const bob = worker("bob");
  for (const [own, other] of [[alice, bob], [bob, alice]] as const) {
    const accepted = own.accept(`${own.agent.instructions} question`);
    await new Dispatcher(own.dependencies).tick(1_000);
    expect(own.runtime.intakeCalls).toHaveLength(1);
    expect(own.runtime.calls).toHaveLength(1);
    expect(own.runtime.calls[0]).toMatchObject({ workspaceId: "00000000-0000-4000-8000-000000000003",
      requestedCapabilities: ["read", "write"], repositoryRoot: realpathSync(own.coding.rootPath),
      knowloomKbs: own.agent.knowloomKbs });
    const instructions = own.runtime.calls[0]!.instructions.join("\n");
    expect(instructions).not.toContain(own.peer.displayName);
    expect(instructions).toContain(own.agent.instructions);
    expect(instructions).not.toContain(other.peer.displayName);
    expect(instructions).not.toContain(other.agent.instructions);
    // Bound KBs travel on the Runtime input above; the legacy local builder gets no remote KBs.
    expect(own.knowledge).toEqual([[]]);
    expect(own.channel.starts).toHaveLength(1);
    expect(own.channel.updates.some((update) => update.final)).toBe(true);
    expect(own.registry.getRun(accepted.inboxId)?.status).toBe("completed");
    expect(own.workspaces.open(own.installation).listConversationMessages()).toHaveLength(2);
  }
  expect(alice.path).not.toBe(bob.path);
  expect(alice.agent.agentId).toBe(bob.agent.agentId);
  expect(alice.installation.installationId).toBe(bob.installation.installationId);
  expect(alice.accept("duplicate").inserted).toBe(false);
  expect(bob.accept("duplicate").inserted).toBe(false);
  // Behavioral assertions above prevent API deletion alone from satisfying this regression.
  for (const name of ["ownership", "assignKnowledgeBase", "listAgentsForUser"]) {
    expect(name in Registry.prototype).toBe(false);
  }
  for (const name of ["boundedAccountCompletionInput", "completeAccountPrompt"]) {
    expect(name in runtimeHost).toBe(false);
  }
  expect("completeAccountConversation" in runtimeHost.RuntimeHost.prototype).toBe(false);
});

test("ordinary observer and dream knowledge stay in each account workspace", async () => {
  const alice = worker("alice");
  const bob = worker("bob");
  for (const [own, other] of [[alice, bob], [bob, alice]] as const) {
    own.runtime.knowledgeResult = { sourceRuntimeRunId: "shared-observer", kind: "suggestion",
      title: own.agent.instructions, content: `${own.agent.instructions} knowledge`,
      confidence: 0.95, sourceMessageIds: [] };
    // Only the canonical local operator is human-triggered on Workbench.
    own.accept(`我建议 ${own.agent.instructions}`, "suggestion", false, WORKBENCH_SENDER_ID);
    await new Dispatcher(own.dependencies).tick(1_000);
    expect(own.runtime.knowledgeCalls).toHaveLength(1);
    const store = own.workspaces.open(own.installation);
    expect(store.listDynamicCandidates()).toHaveLength(1);
    expect(store.listDynamicCandidates()[0]?.title).toBe(own.agent.instructions);
    const dreamInputs: runtimeHost.GenericRunInput[] = [];
    const dream = new DreamService({ registry: own.registry, workspaces: own.workspaces,
      now: () => 2_000, runtime: { run: async (input) => {
        dreamInputs.push(input);
        return { correlationId: input.correlationId, runtimeSessionId: "shared-dream-session",
          runtimeRunId: "shared-dream-run", status: "completed", errorText: "",
          resultText: citeAllHandles(JSON.stringify({ summary: own.agent.instructions,
            entries: [{ title: "Dream", content: `${own.agent.instructions} distilled` }] }), input.message) };
      } } });
    expect((await dream.dream(own.installation, own.agent, "2026-09-01")).status).toBe("completed");
    expect(dreamInputs).toHaveLength(1);
    expect(dreamInputs[0]!.message).toContain(own.agent.instructions);
    expect(dreamInputs[0]!.message).not.toContain(other.agent.instructions);
    // One human source (the local operator): the Dream entry is an active expiring observation (S3b-1).
    expect(store.listDynamicCandidates().some((candidate) => candidate.origin === "dream" && candidate.status === "active" && candidate.tier === "observation")).toBe(true);
    expect(JSON.stringify(store.listDreamJournal())).not.toContain(other.agent.instructions);
  }
});

test("independent full Agent records retain revisions, enabled checks and QCA facade constraints", () => {
  const alice = worker("alice");
  const bob = worker("bob");
  const updated = alice.registry.updateAgent(alice.agent.agentId, 1,
    { instructions: "changed only alice", dreamTime: "04:00" });
  expect(updated).toMatchObject({ revision: 2, dreamTime: "04:00" });
  expect(bob.registry.getAgent(bob.agent.agentId)).toEqual(bob.agent);
  expect(() => alice.registry.updateAgent(alice.agent.agentId, 1, { displayName: "stale" })).toThrow();
  const pinned = alice.registry.rebindInstallation(alice.installation.installationId, alice.agent.agentId, 1,
    { agentRevisionPolicy: "pinned", pinnedAgentRevision: 1 });
  expect(alice.registry.resolveInstallationAgent(pinned)).toEqual(alice.agent);
  expect(() => alice.registry.rebindInstallation(pinned.installationId, alice.agent.agentId, 1)).toThrow();
  expect(() => alice.registry.rebindInstallation(pinned.installationId, alice.agent.agentId, 2,
    { agentRevisionPolicy: "pinned", pinnedAgentRevision: 999 })).toThrow();
  alice.registry.setAgentEnabled(alice.agent.agentId, false, 2);
  expect(alice.registry.resolveInstallationAgent(pinned)).toBeNull();
  expect(bob.registry.resolveInstallationAgent(bob.installation)).toEqual(bob.agent);
  expect(() => alice.registry.bindGroup("wb", "chat", alice.agent.agentId, 2)).toThrow();
  for (const own of [alice, bob]) {
    expect(own.registry.getAgentRevision(own.delegate.agentId, 1)).toMatchObject({ kind: "qca",
      qcaAgentId: "agent_remote", qcaEnvironmentId: "env_remote" });
    expect(() => own.registry.rebindInstallation(own.installation.installationId, own.delegate.agentId,
      own.registry.getInstallation(own.installation.installationId)!.revision)).toThrow();
    const connection = own.registry.getConnection("wb")!;
    expect(() => own.registry.configureConnection("wb", { defaultAgentId: own.delegate.agentId,
      streamingCardTemplateId: "stream", streamingCardContentKey: "content" }, connection.revision)).toThrow();
    expect(own.registry.getAgent(own.delegate.agentId)?.kind).toBe("qca");
  }
});

test("worker connections retain ordinary non-workbench default Agent and direct discovery", () => {
  const own = worker("alice");
  for (const provider of ["dingtalk", "feishu", "pzone"] as const) {
    const connection = own.registry.createConnection({ connectionId: provider, provider, displayName: provider,
      clientId: provider === "pzone" ? "https://gateway.example" : provider,
      robotCode: provider, secretRef: `${provider}/fixture`, secretGeneration: 1 });
    own.registry.configureConnection(provider, { defaultAgentId: own.agent.agentId,
      streamingCardTemplateId: "stream", streamingCardContentKey: "content" }, connection.revision);
    const result = own.registry.discoverAndInstallDirect({ provider, connectionId: provider,
      conversationId: "same-direct", conversationKind: "direct", conversationTitle: "Direct",
      transportEventId: "same-event", senderId: "user:alice", senderDisplayName: "Alice",
      mentioned: false, messageType: "text", text: "hello", occurredAt: 1, receivedAt: 1 });
    expect(result.installation?.agentId).toBe(own.agent.agentId);
  }
});

test("Registry initialization sets a five-second busy timeout before WAL and migrations", () => {
  const exec = spyOn(Database.prototype, "exec");
  try {
    worker("alice");
    const statements = exec.mock.calls.map(([sql]) => sql);
    const timeout = statements.indexOf("PRAGMA busy_timeout=5000");
    expect(timeout).toBeGreaterThanOrEqual(0);
    expect(timeout).toBeLessThan(statements.indexOf("PRAGMA journal_mode=WAL"));
  } finally { exec.mockRestore(); }
});

test("schema 34 keeps shared identity additive without creating or dropping prototype ownership tables", async () => {
  const own = worker("identity");
  const user = (await own.registry.accounts().register({ 
    username: "alice", password: "correct horse battery staple" })).user;
  expect(own.registry.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
  expect(own.db.query("SELECT name FROM sqlite_master WHERE name='resource_owners'").all()).toEqual([]);
  own.db.exec("CREATE TABLE resource_owners(resource_kind TEXT,resource_id TEXT,owner_user_id TEXT)");
  own.db.query("INSERT INTO resource_owners VALUES('agent',?,?)").run(own.agent.agentId, user.userId);
  own.db.exec("UPDATE schema_meta SET version=33");
  const reopened = Registry.open(own.path);
  try {
    expect(reopened.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect(reopened.accounts().getUser(user.userId)).toEqual(user);
    expect(reopened.getAgent(own.agent.agentId)).toEqual(own.agent);
    expect(reopened.resolveInstallationAgent(own.installation)).toEqual(own.agent);
    expect(own.db.query("SELECT * FROM resource_owners").all()).toEqual([
      { resource_kind: "agent", resource_id: own.agent.agentId, owner_user_id: user.userId },
    ]);
  } finally { reopened.close(); }
});

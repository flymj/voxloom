import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdminService } from "../src/admin/admin-service.ts";
import { CONSOLE_JS } from "../src/admin/console-assets.ts";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { inspectCodingProtocolRelease, inspectConnectionReadiness } from "../src/doctor.ts";
import { channelEventSchema } from "../src/domain.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const roots: string[] = [];
const closables: Array<{ close(): void }> = [];
afterEach(() => {
  for (const resource of closables.splice(0).reverse()) resource.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-chat-publication-"));
  roots.push(root);
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  closables.push(registry, workspaces);
  const admin = new AdminService({ registry, workspaces, credentials: CredentialStore.open(paths.credentialsFile) });
  return { paths, registry, admin };
}

function chatFixture() {
  const value = fixture();
  const agent = value.registry.createAgent({ displayName: "Shared", modelId: "m", pzoneAccess: "public" });
  const channel = value.registry.createConnection({ provider: "chat", displayName: "System chat", clientId: "system-chat", robotCode: "chat", secretRef: "chat/internal", secretGeneration: 1 });
  value.registry.discover({ provider: "chat", connectionId: channel.connectionId, conversationId: "visitor-room:agent", conversationKind: "direct", displayName: "Private visitor room", seenAt: 1 });
  const installation = value.registry.bindGroup(channel.connectionId, "visitor-room:agent", agent.agentId, null);
  value.registry.ensureCodingTaskSchedule({ taskId: "visitor-task", installationId: installation.installationId, availableAt: 1 });
  return { ...value, agent, channel, installation };
}

test("publication defaults off and each scope survives edits, disablement, revisions and reopening", () => {
  const { registry, paths } = fixture();
  const agent = registry.createAgent({ displayName: "Unpublished by default", modelId: "m" });
  expect(agent.pzoneAccess).toBe("off");
  const registeredAgent = registry.updateAgent(agent.agentId, agent.revision, { pzoneAccess: "registered" });
  const publicAgent = registry.updateAgent(agent.agentId, registeredAgent.revision, { pzoneAccess: "public" });
  const renamed = registry.updateAgent(agent.agentId, publicAgent.revision, { displayName: "Renamed" });
  const disabled = registry.setAgentEnabled(agent.agentId, false, renamed.revision);
  expect(disabled.pzoneAccess).toBe("public");
  expect(registry.getAgentRevision(agent.agentId, 1)?.pzoneAccess).toBe("off");
  expect(registry.getAgentRevision(agent.agentId, 2)?.pzoneAccess).toBe("registered");
  expect(registry.getAgentRevision(agent.agentId, 3)?.pzoneAccess).toBe("public");
  const reopened = Registry.open(paths.registryDb);
  closables.push(reopened);
  expect(reopened.getAgent(agent.agentId)).toEqual(disabled);
  expect(() => registry.updateAgent(agent.agentId, disabled.revision, { pzoneAccess: "private" as "registered" })).toThrow();
});

test("remote Agents cannot publish or remain published after conversion", () => {
  const { registry } = fixture();
  const remote = { displayName: "Remote", modelId: "m", kind: "qca" as const, qcaAgentId: "agent_remote", qcaEnvironmentId: "env_remote" };
  expect(() => registry.createAgent({ ...remote, pzoneAccess: "public" })).toThrow("front");
  const agent = registry.createAgent({ displayName: "Local", modelId: "m", pzoneAccess: "registered" });
  expect(() => registry.updateAgent(agent.agentId, agent.revision, remote)).toThrow("front");
  expect(registry.getAgent(agent.agentId)).toEqual(agent);
  expect(registry.updateAgent(agent.agentId, agent.revision, { ...remote, pzoneAccess: "off" }).pzoneAccess).toBe("off");
});

test("v36 migration closes old publication and preserves provider records while enabling chat persistence", () => {
  const { registry, paths } = fixture();
  const agent = registry.createAgent({ displayName: "Existing", modelId: "m" });
  const original = registry.createConnection({ provider: "dingtalk", displayName: "Existing", clientId: "legacy", robotCode: "robot", secretRef: "legacy", secretGeneration: 2 });
  const legacy = new Database(paths.registryDb, { strict: true });
  closables.push(legacy);
  // Reconstruct the two constrained v36 tables and remove new Agent columns.
  for (const table of ["agents", "agent_revisions"]) {
    const columns = legacy.query(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (columns.some((column) => column.name === "pzone_access")) legacy.exec(`ALTER TABLE ${table} DROP COLUMN pzone_access`);
  }
  for (const table of ["connections", "agent_announcement_delivery_schedule"]) {
    const row = legacy.query("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table) as { sql: string };
    legacy.exec(`ALTER TABLE ${table} RENAME TO ${table}_fixture; ${row.sql.replace(",'chat'", "")}; INSERT INTO ${table} SELECT * FROM ${table}_fixture; DROP TABLE ${table}_fixture;`);
  }
  legacy.exec("UPDATE schema_meta SET version=36");
  const migrated = Registry.open(paths.registryDb);
  closables.push(migrated);
  expect(migrated.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
  expect(migrated.getAgent(agent.agentId)?.pzoneAccess).toBe("off");
  expect(migrated.getAgentRevision(agent.agentId, 1)?.pzoneAccess).toBe("off");
  expect(migrated.getConnection(original.connectionId)).toEqual(original);
  const chat = migrated.createConnection({ provider: "chat", displayName: "Chat", clientId: "chat", robotCode: "chat", secretRef: "chat", secretGeneration: 1 });
  const event = channelEventSchema.parse({ provider: "chat", connectionId: chat.connectionId, conversationId: "room:agent", conversationKind: "direct", transportEventId: "message", senderId: "human", senderDisplayName: "Visitor", conversationTitle: "", mentioned: true, messageType: "text", text: "hello", occurredAt: 1, receivedAt: 1 });
  expect(migrated.acceptEvent(event).inserted).toBe(true);
  expect(migrated.acceptEvent(event).inserted).toBe(false);
  const constraints = legacy.query("SELECT sql FROM sqlite_master WHERE name='agent_announcement_delivery_schedule'").get() as { sql: string };
  expect(constraints.sql).toContain("'chat'");
});

test("v40 migration keeps owner-only and signed-in agents from becoming anonymous-public", () => {
  const { registry, paths } = fixture();
  const ownerOnly = registry.createAgent({ displayName: "Owner only", modelId: "m" });
  const signedIn = registry.createAgent({ displayName: "Signed in", modelId: "m" });
  registry.close();
  closables.splice(closables.indexOf(registry), 1);
  const legacy = new Database(paths.registryDb, { strict: true });
  closables.push(legacy);
  for (const table of ["agents", "agent_revisions"] as const) {
    const row = legacy.query("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table) as { sql: string };
    const oldSql = row.sql.replace("('off','registered','public')", "('off','private','public')");
    legacy.exec(`ALTER TABLE ${table} RENAME TO ${table}_current; ${oldSql}; INSERT INTO ${table} SELECT * FROM ${table}_current; DROP TABLE ${table}_current;`);
    legacy.query(`UPDATE ${table} SET pzone_access='private' WHERE agent_id=?`).run(ownerOnly.agentId);
    legacy.query(`UPDATE ${table} SET pzone_access='public' WHERE agent_id=?`).run(signedIn.agentId);
  }
  legacy.query("UPDATE schema_meta SET version=40 WHERE singleton=1").run();
  legacy.close();
  closables.splice(closables.indexOf(legacy), 1);

  const migrated = Registry.open(paths.registryDb);
  closables.push(migrated);
  expect(migrated.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
  expect(migrated.getAgent(ownerOnly.agentId)).toMatchObject({ agentId: ownerOnly.agentId, revision: ownerOnly.revision, pzoneAccess: "off" });
  expect(migrated.getAgent(signedIn.agentId)).toMatchObject({ agentId: signedIn.agentId, revision: signedIn.revision, pzoneAccess: "registered" });
  expect(migrated.getAgentRevision(ownerOnly.agentId, 1)?.pzoneAccess).toBe("off");
  expect(migrated.getAgentRevision(signedIn.agentId, 1)?.pzoneAccess).toBe("registered");
  const schema = migrated.chatDatabase().query("SELECT sql FROM sqlite_master WHERE name='agents'").get() as { sql: string };
  expect(schema.sql).toContain("'registered'");
  expect(schema.sql).not.toContain("'private'");
  expect(migrated.createAgent({ displayName: "Explicit public", modelId: "m", pzoneAccess: "public" }).pzoneAccess).toBe("public");
});

test("account admin hides chat connections, discoveries, installations and task counts", () => {
  const { admin, agent } = chatFixture();
  expect(admin.listChannels()).toEqual([]);
  expect(admin.listDiscoveredConversations()).toEqual([]);
  expect(admin.listInstallations()).toEqual([]);
  expect(admin.listAnnouncementTargets(agent.agentId)).toEqual([]);
  expect(admin.listTasks({ installationId: null, state: null })).toEqual({ total: 0, states: {} });
  expect(admin.overview()).toMatchObject({ channels: { total: 0 }, installations: { total: 0 }, tasks: { total: 0 } });
});

test("guessed chat IDs cannot expose content or mutate installations or system connections", async () => {
  const { admin, registry, channel, installation, agent } = chatFixture();
  const id = installation.installationId;
  for (const read of [
    () => admin.channel(channel.connectionId),
    () => admin.installation(id),
    () => admin.installationKnowledge(id),
    () => admin.dreamJournal(id),
    () => admin.staticKnowledgeBundle(id, "bundle"),
    () => admin.dynamicKnowledgeCandidate(id, "candidate"),
    () => admin.searchKnowledge(id, "secret"),
    () => admin.listTasks({ installationId: id, state: null }),
    () => admin.taskDetail("visitor-task"),
    () => admin.setInstallationState(id, "pause", installation.revision),
    () => admin.setInstallationReplyMode(id, "adaptive", installation.revision),
    () => admin.setInstallationWebAccess(id, true, installation.revision),
    () => admin.rebindInstallation({ installationId: id, agentId: agent.agentId, expectedRevision: installation.revision }),
    () => admin.bindInstallation({ connectionId: channel.connectionId, conversationId: installation.conversationId, agentId: agent.agentId, agentRevisionPolicy: "follow_latest", pinnedAgentRevision: null, codingWorkspaceId: null, expectedRevision: installation.revision }),
    () => admin.configureChannel({ connectionId: channel.connectionId, expectedRevision: channel.revision, streamingCardTemplateId: null, streamingCardContentKey: "content", reactionEmoji: null }),
    () => admin.setChannelEnabled(channel.connectionId, false, channel.revision),
    () => admin.setChannelDefaultAgent({ connectionId: channel.connectionId, expectedRevision: channel.revision, defaultAgentId: agent.agentId }),
  ]) expect(read).toThrow("not found");
  await expect(admin.smokeTestChannel({ connectionId: channel.connectionId, conversationId: installation.conversationId, userId: null })).rejects.toThrow("not found");
  expect(registry.getInstallation(id)).toEqual(installation);
  expect(registry.getConnection(channel.connectionId)).toEqual(channel);
  expect(() => admin.createChannel({ provider: "chat", displayName: "Forged", clientId: "forged", robotCode: "chat", clientSecret: "secret" })).toThrow("system-managed");
});

test("Agent editor exposes publication scope alongside bound capabilities and knowledge", () => {
  expect(CONSOLE_JS).toContain('field("pzoneAccess"');
  expect(CONSOLE_JS).toContain('value: "off"');
  expect(CONSOLE_JS).toContain('value: "registered"');
  expect(CONSOLE_JS).toContain('value: "public"');
  expect(CONSOLE_JS).toContain("对外服务范围");
});

test("system chat needs neither an external credential nor a card template", () => {
  const { paths, registry, channel } = chatFixture();
  expect(channel).toMatchObject({ streamingCardTemplateId: "chat-stream", reactionEmoji: null });
  expect(registry.getConnection(channel.connectionId)).toMatchObject({ streamingCardTemplateId: "chat-stream", reactionEmoji: null });
  expect(inspectConnectionReadiness(registry, CredentialStore.open(paths.credentialsFile)).issues).toEqual([]);
  expect(inspectCodingProtocolRelease(paths, registry).providerPresentationViolationCount).toBe(0);
});

test("worker admin HTTP rejects guessed chat IDs and accepts publication edits", async () => {
  const { paths, agent, channel, installation } = chatFixture();
  const console = await startAdminConsole({ paths, port: 0, accountWorker: true, token: "test-worker-admin-token" });
  const headers = { authorization: "Bearer test-worker-admin-token", origin: console.origin, "content-type": "application/json" };
  try {
    for (const route of [
      "/installations", "/channels", "/conversations/discovered", "/tasks",
    ]) {
      const response = await fetch(`${console.origin}/api/admin/v1${route}`, { headers });
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).not.toContain(installation.installationId);
      expect(body).not.toContain(channel.connectionId);
      expect(body).not.toContain("Private visitor room");
    }
    for (const route of [
      `/installations/${installation.installationId}/knowledge`,
      `/installations/${installation.installationId}/dream-journal`,
      `/tasks?installationId=${installation.installationId}`,
      "/tasks/visitor-task",
    ]) {
      const response = await fetch(`${console.origin}/api/admin/v1${route}`, { headers });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ code: "not_found", message: "Item not found." });
    }
    const pause = await fetch(`${console.origin}/api/admin/v1/installations/${installation.installationId}/pause`, {
      method: "POST", headers, body: JSON.stringify({ expectedRevision: installation.revision }),
    });
    expect(pause.status).toBe(404);
    const forgedChannel = await fetch(`${console.origin}/api/admin/v1/channels`, {
      method: "POST", headers, body: JSON.stringify({ provider: "chat", displayName: "Forged" }),
    });
    expect(forgedChannel.status).toBe(400);
    const edited = await fetch(`${console.origin}/api/admin/v1/agents/${agent.agentId}`, {
      method: "PATCH", headers, body: JSON.stringify({ pzoneAccess: "registered", expectedRevision: agent.revision }),
    });
    expect(edited.status).toBe(200);
    expect(await edited.json()).toMatchObject({ pzoneAccess: "registered", revision: agent.revision + 1 });
  } finally {
    await console.stop();
  }
});

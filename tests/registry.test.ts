import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  PersistenceConflictError,
  REGISTRY_SCHEMA_VERSION,
  Registry,
  RevisionConflictError,
} from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import type { AgentKind } from "../src/domain.ts";
import { canFrontConversation } from "../src/qca/remote-agent.ts";
import { registryContinuityDigest, registryContinuitySnapshot } from "../src/deploy/registry-continuity.ts";

const roots: string[] = [];
const registries: Registry[] = [];

afterEach(() => {
  for (const registry of registries.splice(0)) registry.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function createRegistry(): Registry {
  const root = mkdtempSync(join(tmpdir(), "voxloom-registry-"));
  roots.push(root);
  const registry = Registry.open(join(root, "registry.sqlite"));
  registries.push(registry);
  return registry;
}

function mentionedEvent(transportEventId = "m1") {
  return {
    provider: "dingtalk" as const,
    connectionId: "c1",
    transportEventId,
    conversationId: "g1",
    conversationKind: "group" as const,
    conversationTitle: "G",
    senderId: "u1",
    senderDisplayName: "U",
    mentioned: true,
    messageType: "text" as const,
    text: "hi",
    occurredAt: 1,
    receivedAt: 2,
  };
}

function directEvent(conversationId: string, transportEventId: string) {
  return {
    ...mentionedEvent(transportEventId),
    conversationId,
    conversationKind: "direct" as const,
    conversationTitle: "",
    mentioned: false,
  };
}

function pzoneEvent(overrides: {
  conversationId: string;
  transportEventId: string;
  mentioned?: boolean;
}) {
  return {
    provider: "pzone" as const,
    connectionId: "p1",
    transportEventId: overrides.transportEventId,
    conversationId: overrides.conversationId,
    conversationKind: "group" as const,
    conversationTitle: "Plaza topic",
    senderId: "u1",
    senderDisplayName: "U",
    mentioned: overrides.mentioned ?? true,
    messageType: "text" as const,
    text: overrides.mentioned === false ? "plain observation" : "@scout hi",
    occurredAt: 1,
    receivedAt: 2,
  };
}

function createAgentAndConnection(registry: Registry) {
  const agent = registry.createAgent({
    displayName: "Default",
    instructions: "Answer.",
    modelId: "fixture:model",
  });
  const connection = registry.createConnection({
    connectionId: "c1",
    displayName: "D",
    clientId: "app-1",
    robotCode: "robot-1",
    secretRef: "dingtalk/c1",
    secretGeneration: 1,
  });
  return { agent, connection };
}

describe("registry", () => {
  test("persists thinking effort across current and historical Agent definitions", () => {
    const registry = createRegistry();
    const created = registry.createAgent({ displayName: "Thinker", modelId: "fixture:model", thinkingEffort: "high" });
    expect(registry.getAgent(created.agentId)?.thinkingEffort).toBe("high");
    expect(registry.getAgentRevision(created.agentId, 1)?.thinkingEffort).toBe("high");
    const updated = registry.updateAgent(created.agentId, 1, { thinkingEffort: "ultra" });
    expect(updated.thinkingEffort).toBe("ultra");
    expect(registry.getAgentRevision(created.agentId, 1)?.thinkingEffort).toBe("high");
    expect(registry.getAgentRevision(created.agentId, 2)?.thinkingEffort).toBe("ultra");
    expect(registryContinuitySnapshot((registry.chatDatabase().query("PRAGMA database_list").all() as Array<{ file: string }>)[0]!.file).agents[0]?.thinkingEffort).toBe("ultra");
    const cleared = registry.updateAgent(created.agentId, 2, { thinkingEffort: null });
    expect(cleared.thinkingEffort).toBeNull();
    expect(registry.getAgentRevision(created.agentId, 3)?.thinkingEffort).toBeNull();
  });

  test("persists an external A2A Agent and migrates v57 rows to carry empty A2A columns", () => {
    const root = mkdtempSync(join(tmpdir(), "voxloom-registry-v57-a2a-"));
    roots.push(root);
    const path = join(root, "registry.sqlite");
    const first = Registry.open(path);
    const local = first.createAgent({ displayName: "Legacy", modelId: "fixture:model" });
    const created = first.createAgent({
      displayName: "Remote A2A", modelId: "a2a:remote", kind: "a2a",
      a2aCardUrl: "https://agent.example.com/.well-known/agent-card.json", a2aAuth: "bearer", a2aSkills: ["summarize"],
    });
    expect(created).toMatchObject({ kind: "a2a", a2aAuth: "bearer", a2aSkills: ["summarize"], skills: [] });
    const updated = first.updateAgent(created.agentId, 1, { a2aCardUrl: "http://127.0.0.1:9000/card.json", a2aAuth: "none", a2aSkills: [] });
    expect(updated).toMatchObject({ revision: 2, a2aCardUrl: "http://127.0.0.1:9000/card.json", a2aAuth: "none", a2aSkills: [] });
    expect(first.getAgentRevision(created.agentId, 1)).toMatchObject({ a2aAuth: "bearer", a2aSkills: ["summarize"] });
    expect(() => first.createAgent({ displayName: "Bad", modelId: "a2a:remote", kind: "a2a", a2aCardUrl: "ftp://example.com/card" })).toThrow();
    expect(() => first.createAgent({ displayName: "Bad", modelId: "a2a:remote", kind: "a2a" })).toThrow();
    expect(() => first.createAgent({ displayName: "Bad", modelId: "fixture:model", a2aCardUrl: "https://agent.example.com/c" })).toThrow();
    expect(() => first.updateAgent(local.agentId, 1, { kind: "a2a", modelId: "a2a:remote", a2aCardUrl: "https://agent.example.com/c" })).not.toThrow();
    expect(canFrontConversation({ kind: "a2a" })).toBe(false);
    first.close();
    const legacy = new Database(path, { strict: true });
    for (const table of ["agents", "agent_revisions"]) {
      legacy.exec(`ALTER TABLE ${table} DROP COLUMN a2a_card_url; ALTER TABLE ${table} DROP COLUMN a2a_auth; ALTER TABLE ${table} DROP COLUMN a2a_skills_json;`);
    }
    legacy.exec("UPDATE schema_meta SET version=57 WHERE singleton=1; UPDATE agents SET kind='local'; UPDATE agent_revisions SET kind='local';");
    legacy.close();
    const upgraded = Registry.open(path);
    registries.push(upgraded);
    expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect(upgraded.getAgent(created.agentId)).toMatchObject({ a2aCardUrl: "", a2aAuth: "none", a2aSkills: [] });
    expect(upgraded.getAgentRevision(created.agentId, 1)).toMatchObject({ a2aCardUrl: "", a2aAuth: "none" });
  });

  test("round-trips the A2A published flag and migrates v58 agents and access keys", () => {
    const root = mkdtempSync(join(tmpdir(), "voxloom-registry-v58-publish-"));
    roots.push(root);
    const path = join(root, "registry.sqlite");
    const first = Registry.open(path);
    const created = first.createAgent({ displayName: "Published", modelId: "fixture:model", a2aPublished: true });
    expect(created.a2aPublished).toBe(true);
    expect(first.createAgent({ displayName: "Plain", modelId: "fixture:model" }).a2aPublished).toBe(false);
    const updated = first.updateAgent(created.agentId, 1, { a2aPublished: false });
    expect(updated.a2aPublished).toBe(false);
    expect(first.getAgentRevision(created.agentId, 1)?.a2aPublished).toBe(true);
    expect(first.updateAgent(created.agentId, 2, { a2aPublished: true }).a2aPublished).toBe(true);
    expect(() => first.createAgent({ displayName: "Bad", modelId: "a2a:remote", kind: "a2a", a2aCardUrl: "https://agent.example.com/c", a2aPublished: true })).toThrow();
    expect(() => first.createAgent({ displayName: "Bad", modelId: "fixture:model", kind: "qca", qcaAgentId: "agent_x", qcaEnvironmentId: "env_x", a2aPublished: true })).toThrow();
    first.close();
    const legacy = new Database(path, { strict: true });
    for (const table of ["agents", "agent_revisions"]) legacy.exec(`ALTER TABLE ${table} DROP COLUMN a2a_published;`);
    legacy.exec(`DROP INDEX account_access_tokens_user; DROP TABLE account_access_tokens;
      CREATE TABLE account_access_tokens (
        token_id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
        token_digest TEXT NOT NULL UNIQUE, audience TEXT NOT NULL, scope TEXT NOT NULL CHECK (scope = 'chat'),
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
      INSERT INTO app_users(user_id,username,display_name,password_hash,enabled,created_at) VALUES('u1','old','Old','x',1,1);
      INSERT INTO account_access_tokens VALUES('t1','u1','${"a".repeat(64)}','https://o.test','chat',1,2,0);
      UPDATE schema_meta SET version=58 WHERE singleton=1;`);
    legacy.close();
    const upgraded = Registry.open(path);
    registries.push(upgraded);
    expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect(upgraded.getAgent(created.agentId)?.a2aPublished).toBe(false);
    expect(upgraded.getAgentRevision(created.agentId, 1)?.a2aPublished).toBe(false);
    const migrated = new Database(path, { strict: true });
    try {
      expect(migrated.query("SELECT * FROM account_access_tokens").all()).toEqual([{
        token_id: "t1", user_id: "u1", token_digest: "a".repeat(64), audience: "https://o.test",
        scope: "chat", preset: "management", agents_json: "[]", created_at: 1, expires_at: 2, last_used_at: null, revoked: 0, revoked_at: null,
      }]);
      expect(migrated.query("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(() => migrated.exec("UPDATE account_access_tokens SET preset='invalid' WHERE token_id='t1'")).toThrow();
      migrated.exec("PRAGMA foreign_keys=ON");
      expect(() => migrated.exec("UPDATE account_access_tokens SET user_id='missing' WHERE token_id='t1'")).toThrow();
    } finally { migrated.close(); }
    const keys = upgraded.accounts().listAccessTokens("u1");
    expect(keys).toEqual([{
      tokenId: "t1", accountId: "u1", audience: "https://o.test", scope: "chat", preset: "management",
      agents: [], createdAt: 1, expiresAt: 2, revoked: false,
    }]);
    const a2a = upgraded.accounts().issueAccessToken("u1", "https://o.test", Date.now(), { scope: "a2a", agents: [{ ownerAccountId: "u1", agentId: "x" }] });
    expect(a2a).toMatchObject({ scope: "a2a", preset: "management" });
    const mcp = upgraded.accounts().issueAccessToken("u1", "https://o.test", Date.now(), { scope: "mcp", preset: "usage" });
    expect(upgraded.accounts().getMcpAccessPrincipal(mcp.token, "https://o.test"))
      .toMatchObject({ tokenId: mcp.tokenId, user: { userId: "u1" }, preset: "usage" });
    expect(upgraded.accounts().getMcpAccessPrincipal(a2a.token, "https://o.test")).toBeNull();
    expect(upgraded.accounts().getA2aAccessToken(mcp.token, "https://o.test")).toBeNull();
    const beforeReopen = upgraded.accounts().listAccessTokens("u1");
    upgraded.close();
    registries.splice(registries.indexOf(upgraded), 1);
    const reopened = Registry.open(path);
    registries.push(reopened);
    expect(reopened.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect(reopened.accounts().listAccessTokens("u1")).toEqual(beforeReopen);
    expect(reopened.accounts().getA2aAccessToken(a2a.token, "https://o.test"))
      .toEqual({ tokenId: a2a.tokenId, userId: "u1", agents: [{ ownerAccountId: "u1", agentId: "x" }] });
    expect(reopened.accounts().getMcpAccessPrincipal(mcp.token, "https://o.test"))
      .toMatchObject({ tokenId: mcp.tokenId, preset: "usage" });
  });

  test("round-trips workspace directories and routine workspaceWrite, and migrates v62 rows", () => {
    const root = mkdtempSync(join(tmpdir(), "voxloom-registry-v62-workspaces-"));
    roots.push(root);
    const path = join(root, "registry.sqlite");
    const first = Registry.open(path);
    const plain = first.createAgent({ displayName: "Plain", modelId: "fixture:model" });
    expect(plain.workspaceDirectories).toEqual([{ kind: "home", path: "", access: "read_write", isDefault: true }]);
    const created = first.createAgent({
      displayName: "Dirs", modelId: "fixture:model", workspaceDirectories: [{ kind: "path", path: "/srv/repo/", access: "read_only" }],
    });
    expect(created.workspaceDirectories).toEqual([
      { kind: "home", path: "", access: "read_write", isDefault: true },
      { kind: "path", path: "/srv/repo", access: "read_only", isDefault: false },
    ]);
    const updated = first.updateAgent(created.agentId, 1, {
      workspaceDirectories: [{ kind: "path", path: "/srv/repo", access: "read_write", isDefault: true }],
    });
    expect(updated.workspaceDirectories.map(item => [item.kind, item.isDefault])).toEqual([["home", false], ["path", true]]);
    expect(first.getAgentRevision(created.agentId, 1)?.workspaceDirectories[1]).toMatchObject({ access: "read_only" });
    expect(() => first.updateAgent(created.agentId, 2, {
      workspaceDirectories: [{ kind: "path", path: "relative" }],
    })).toThrow();
    first.close();
    const legacy = new Database(path, { strict: true });
    for (const table of ["agents", "agent_revisions"]) legacy.exec(`ALTER TABLE ${table} DROP COLUMN workspace_directories_json;`);
    legacy.exec("ALTER TABLE routines DROP COLUMN workspace_write; UPDATE schema_meta SET version=62 WHERE singleton=1;");
    legacy.close();
    const upgraded = Registry.open(path);
    registries.push(upgraded);
    expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect(upgraded.getAgent(created.agentId)?.workspaceDirectories)
      .toEqual([{ kind: "home", path: "", access: "read_write", isDefault: true }]);
    expect(upgraded.getAgentRevision(created.agentId, 1)?.workspaceDirectories)
      .toEqual([{ kind: "home", path: "", access: "read_write", isDefault: true }]);
    const column = (upgraded.chatDatabase().query("SELECT workspace_directories_json AS value FROM agents LIMIT 1").get() as { value: string }).value;
    expect(column).toBe("[]");
  });

  test("migrates v41 thinking effort columns with null defaults and stable continuity", () => {
    const root = mkdtempSync(join(tmpdir(), "voxloom-registry-v41-thinking-"));
    roots.push(root);
    const path = join(root, "registry.sqlite");
    const first = Registry.open(path);
    first.createAgent({ displayName: "Legacy", modelId: "fixture:model" });
    first.close();
    const legacy = new Database(path, { strict: true });
    legacy.exec(`ALTER TABLE agents DROP COLUMN thinking_effort;
      ALTER TABLE agent_revisions DROP COLUMN thinking_effort;
      UPDATE schema_meta SET version=41 WHERE singleton=1;`);
    legacy.close();
    const before = registryContinuityDigest(path);
    const upgraded = Registry.open(path);
    registries.push(upgraded);
    expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect(upgraded.listAgents()[0]?.thinkingEffort).toBeNull();
    expect(upgraded.getAgentRevision(upgraded.listAgents()[0]!.agentId, 1)?.thinkingEffort).toBeNull();
    expect(registryContinuityDigest(path)).toBe(before);
    expect((upgraded.chatDatabase().query("SELECT thinking_effort FROM agents").get() as { thinking_effort: string | null }).thinking_effort).toBeNull();
  });
  test("migrates a v1 registry without changing existing identities", () => {
    const root = mkdtempSync(join(tmpdir(), "voxloom-registry-v1-"));
    roots.push(root);
    const path = join(root, "registry.sqlite");
    const legacy = new Database(path, { create: true, strict: true });
    legacy.exec(`
      CREATE TABLE schema_meta(
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        version INTEGER NOT NULL
      );
      INSERT INTO schema_meta(singleton,version) VALUES(1,1);
      CREATE TABLE agents(
        agent_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        instructions TEXT NOT NULL,
        model_id TEXT NOT NULL,
        capability_packs TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO agents VALUES(
        '00000000-0000-4000-8000-000000000001',
        'Legacy','Answer.','fixture:model','["assistant"]',1,3,1,2
      );
      CREATE TABLE connections(
        connection_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL CHECK(provider='dingtalk'),
        display_name TEXT NOT NULL,
        client_id TEXT NOT NULL UNIQUE,
        robot_code TEXT NOT NULL,
        secret_ref TEXT NOT NULL,
        secret_generation INTEGER NOT NULL,
        enabled INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        health TEXT NOT NULL DEFAULT 'stopped',
        health_detail TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );
      INSERT INTO connections VALUES(
        'legacy-c','dingtalk','Legacy DingTalk','legacy-app','legacy-robot',
        'dingtalk/legacy-c',1,1,4,'ready','',2
      );
    `);
    legacy.close();

    const registry = Registry.open(path);
    registries.push(registry);

    expect(registry.getAgent("00000000-0000-4000-8000-000000000001")).toMatchObject({
      displayName: "Legacy",
      revision: 3,
      kind: "local",
      qcaAgentId: "",
      qcaEnvironmentId: "",
    });
    // Prove the migrated tables physically carry the qca columns: a fresh qca
    // Agent must persist and read back on the migrated database, not just fall
    // through zod defaults.
    expect(
      registry.createAgent({
        displayName: "Migrated Remote",
        instructions: "Delegate.",
        modelId: "qca:remote",
        kind: "qca",
        qcaAgentId: "agent_00o8tennlspa8gg24bn9",
        qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
      }),
    ).toMatchObject({
      kind: "qca",
      qcaAgentId: "agent_00o8tennlspa8gg24bn9",
      qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
    });
    expect(registry.getConnection("legacy-c")).toMatchObject({
      connectionId: "legacy-c",
      revision: 4,
      defaultAgentId: null,
      streamingCardTemplateId: null,
      codingCardTemplateId: null,
      streamingCardContentKey: "content",
      reactionEmoji: "👀",
    });
    expect(registry.count("message_effects")).toBe(0);
    expect(registry.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
  });

  test("migrates a v22 message effect without losing its reaction state", () => {
    const root = mkdtempSync(join(tmpdir(), "voxloom-registry-v22-"));
    roots.push(root);
    const path = join(root, "registry.sqlite");
    const legacy = new Database(path, { create: true, strict: true });
    legacy.exec(`
      CREATE TABLE schema_meta(
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        version INTEGER NOT NULL
      );
      INSERT INTO schema_meta(singleton,version) VALUES(1,22);
      CREATE TABLE message_effects(
        inbox_id TEXT PRIMARY KEY,
        reaction_state TEXT NOT NULL DEFAULT 'not_requested',
        runtime_cursor INTEGER NOT NULL DEFAULT 0,
        output_id TEXT NOT NULL DEFAULT '',
        output_disposition TEXT NOT NULL DEFAULT 'none',
        out_track_id TEXT NOT NULL UNIQUE,
        card_state TEXT NOT NULL DEFAULT 'not_created',
        provider_sequence INTEGER NOT NULL DEFAULT 0,
        content TEXT NOT NULL DEFAULT '',
        content_digest TEXT NOT NULL,
        last_error TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );
      INSERT INTO message_effects VALUES(
        'inbox-v22','applied',7,'output-v22','accepted','track-v22',
        'delivered',3,'answer','sha256:legacy','','123'
      );
    `);
    legacy.close();

    const registry = Registry.open(path);
    registries.push(registry);
    expect(registry.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect(registry.getMessageEffect("inbox-v22")).toMatchObject({
      reactionState: "applied",
      reactionReceipt: "",
      runtimeCursor: 7,
      outputId: "output-v22",
      cardState: "delivered",
      allowedPathLiterals: [],
    });
  });

  test("ignores the legacy capability_packs / coding_execution_mode columns and writes constants into them", () => {
    const root = mkdtempSync(join(tmpdir(), "voxloom-registry-mode-"));
    roots.push(root);
    const path = join(root, "registry.sqlite");
    const registry = Registry.open(path);
    registries.push(registry);

    const created = registry.createAgent({
      displayName: "Builder",
      instructions: "Build.",
      modelId: "fixture:model",
    });
    expect(registry.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect("capabilityPacks" in created).toBe(false);
    expect("codingExecutionMode" in created).toBe(false);
    expect(registry.count("coding_task_message_schedule")).toBe(0);

    const raw = new Database(path, { strict: true });
    raw.query(
      "UPDATE agents SET capability_packs='[\"coding\",\"exec\"]',coding_execution_mode='foreground' WHERE agent_id=?",
    ).run(created.agentId);
    raw.query(
      "UPDATE agent_revisions SET capability_packs='[\"coding\"]',coding_execution_mode='foreground' WHERE agent_id=? AND revision=1",
    ).run(created.agentId);
    raw.close();

    // Stored rows that still carry packs or a mode read back as the plain general Agent.
    expect(registry.getAgent(created.agentId)).toEqual(created);
    expect(registry.getAgentRevision(created.agentId, 1)).toMatchObject({ displayName: "Builder" });
    expect("capabilityPacks" in (registry.getAgentRevision(created.agentId, 1) ?? {})).toBe(false);
  });

  test("persists per-Agent path disclosure and keeps it in the revision snapshot", () => {
    const registry = createRegistry();

    const quiet = registry.createAgent({
      displayName: "Quiet",
      instructions: "Answer.",
      modelId: "fixture:model",
    });
    expect(quiet.discloseKnowledgeSources).toBe(false);
    expect(quiet.discloseCodePaths).toBe(false);

    // Set one at a time: a create that always writes both, or that swaps the two
    // columns, passes an all-or-nothing fixture and fails this one.
    const knowledgeOnly = registry.createAgent({
      displayName: "Cites",
      instructions: "Answer.",
      modelId: "fixture:model",
      discloseKnowledgeSources: true,
    });
    expect(knowledgeOnly).toMatchObject({
      discloseKnowledgeSources: true,
      discloseCodePaths: false,
    });

    const codeOnly = registry.createAgent({
      displayName: "Shows code",
      instructions: "Answer.",
      modelId: "fixture:model",
      discloseCodePaths: true,
    });
    expect(codeOnly).toMatchObject({
      discloseKnowledgeSources: false,
      discloseCodePaths: true,
    });
    expect(registry.getAgentRevision(codeOnly.agentId, 1)).toMatchObject({
      discloseKnowledgeSources: false,
      discloseCodePaths: true,
    });

    const disclosed = registry.createAgent({
      displayName: "Open",
      instructions: "Answer.",
      modelId: "fixture:model",
      discloseKnowledgeSources: true,
      discloseCodePaths: true,
    });
    expect(registry.getAgent(disclosed.agentId)).toMatchObject({
      discloseKnowledgeSources: true,
      discloseCodePaths: true,
    });
    expect(registry.getAgentRevision(disclosed.agentId, 1)).toMatchObject({
      discloseKnowledgeSources: true,
      discloseCodePaths: true,
    });

    const updated = registry.updateAgent(disclosed.agentId, 1, { discloseCodePaths: false });
    expect(updated).toMatchObject({
      discloseKnowledgeSources: true,
      discloseCodePaths: false,
      revision: 2,
    });
    expect(registry.getAgentRevision(disclosed.agentId, 1)).toMatchObject({
      discloseCodePaths: true,
    });
    expect(registry.getAgentRevision(disclosed.agentId, 2)).toMatchObject({
      discloseCodePaths: false,
    });
  });

  test("migrates revision-keyed Runtime sessions to the latest durable scope mapping", () => {
    const root = mkdtempSync(join(tmpdir(), "voxloom-registry-v17-runtime-"));
    roots.push(root);
    const path = join(root, "registry.sqlite");
    const legacy = new Database(path, { create: true, strict: true });
    legacy.exec(`
      CREATE TABLE schema_meta(
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        version INTEGER NOT NULL
      );
      INSERT INTO schema_meta(singleton,version) VALUES(1,17);
      CREATE TABLE runtime_sessions(
        session_scope_id TEXT NOT NULL,
        instruction_revision INTEGER NOT NULL,
        repository_id TEXT NOT NULL,
        runtime_session_id TEXT NOT NULL,
        requested_capabilities_digest TEXT NOT NULL,
        repository_root_digest TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(session_scope_id,instruction_revision)
      );
      INSERT INTO runtime_sessions VALUES
        ('scope-1',1,'repo-1','session-1','cap-1','root-1',10),
        ('scope-1',2,'repo-2','session-2','cap-2','root-2',20),
        ('scope-2',1,'repo-3','session-3','cap-3','root-3',30);
    `);
    legacy.close();

    const registry = Registry.open(path);
    registries.push(registry);
    expect(registry.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect(registry.count("runtime_sessions")).toBe(2);
    expect(registry.getRuntimeSession("scope-1")).toMatchObject({
      createdInstructionRevision: 2,
      runtimeSessionId: "session-2",
      generation: 1,
      createdAt: 20,
      updatedAt: 20,
    });
  });

  test("migrates legacy partial schedules without retaining partial in storage", () => {
    const root = mkdtempSync(join(tmpdir(), "voxloom-registry-v21-partial-"));
    roots.push(root);
    const path = join(root, "registry.sqlite");
    const legacy = new Database(path, { create: true, strict: true });
    legacy.exec(`
      CREATE TABLE schema_meta(
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        version INTEGER NOT NULL
      );
      INSERT INTO schema_meta(singleton,version) VALUES(1,21);
      CREATE TABLE coding_task_schedule(
        task_id TEXT PRIMARY KEY,
        installation_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN (
          'queued','running','retry','cancel_requested','waiting','partial',
          'completed','failed','cancelled'
        )),
        attempt_count INTEGER NOT NULL,
        lease_owner TEXT,
        lease_until INTEGER,
        available_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO coding_task_schedule VALUES(
        'legacy-task','legacy-installation','partial',1,NULL,NULL,10,10,20
      );
    `);
    legacy.close();

    const registry = Registry.open(path);
    registries.push(registry);
    expect(registry.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect(registry.getCodingTaskSchedule("legacy-task")?.status).toBe("completed");
    const raw = new Database(path, { strict: true });
    const scheduleSql = raw.query(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='coding_task_schedule'",
    ).get() as { sql: string };
    expect(scheduleSql.sql).not.toContain("'partial'");
    raw.close();
  });

  test("migrates a v10 registry and persists dream schedule fields", () => {
    const root = mkdtempSync(join(tmpdir(), "voxloom-registry-v10-"));
    roots.push(root);
    const path = join(root, "registry.sqlite");
    const legacy = new Database(path, { create: true, strict: true });
    legacy.exec(`
      CREATE TABLE schema_meta(
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        version INTEGER NOT NULL
      );
      INSERT INTO schema_meta(singleton,version) VALUES(1,10);
      CREATE TABLE agents(
        agent_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        instructions TEXT NOT NULL,
        model_id TEXT NOT NULL,
        capability_packs TEXT NOT NULL,
        limits_json TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO agents VALUES(
        '00000000-0000-4000-8000-000000000010',
        'Legacy v10','Answer.','fixture:model','["assistant"]',
        '{"maxConcurrentTasks":null,"maxChildAgentsPerTask":null,"maxTaskRuntimeSeconds":null,"maxChildRuntimeSeconds":null,"maxToolCallsPerTask":null}',
        1,2,1,2
      );
      CREATE TABLE agent_revisions(
        agent_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        display_name TEXT NOT NULL,
        instructions TEXT NOT NULL,
        model_id TEXT NOT NULL,
        capability_packs TEXT NOT NULL,
        limits_json TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(agent_id, revision)
      );
      INSERT INTO agent_revisions VALUES(
        '00000000-0000-4000-8000-000000000010',2,
        'Legacy v10','Answer.','fixture:model','["assistant"]',
        '{"maxConcurrentTasks":null,"maxChildAgentsPerTask":null,"maxTaskRuntimeSeconds":null,"maxChildRuntimeSeconds":null,"maxToolCallsPerTask":null}',
        1,2
      );
      CREATE TABLE installations(
        installation_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL UNIQUE,
        provider TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'active',
        agent_revision_policy TEXT NOT NULL DEFAULT 'follow_latest',
        pinned_agent_revision INTEGER,
        coding_workspace_id TEXT,
        enabled INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(provider, connection_id, conversation_id)
      );
      INSERT INTO installations VALUES(
        'legacy-inst','legacy-ws','dingtalk','c1','g1',
        '00000000-0000-4000-8000-000000000010',
        'active','follow_latest',NULL,NULL,1,3,1,2
      );
    `);
    legacy.close();

    const registry = Registry.open(path);
    registries.push(registry);

    const migratedAgent = registry.getAgent("00000000-0000-4000-8000-000000000010");
    expect(migratedAgent).toMatchObject({
      displayName: "Legacy v10",
      revision: 2,
      dreamTime: null,
      knowloomKbs: [],
    });
    expect(
      registry.getAgentRevision("00000000-0000-4000-8000-000000000010", 2),
    ).toMatchObject({ dreamTime: null });
    expect(registry.getInstallation("legacy-inst")).toMatchObject({
      installationId: "legacy-inst",
      workspaceId: "legacy-ws",
      revision: 3,
      dreamTimeOverride: null,
    });

    const scheduled = registry.updateAgent(
      migratedAgent!.agentId,
      migratedAgent!.revision,
      { dreamTime: "03:30" },
    );
    expect(scheduled.dreamTime).toBe("03:30");
    expect(
      registry.getAgentRevision(scheduled.agentId, scheduled.revision),
    ).toMatchObject({ dreamTime: "03:30" });

    const overridden = registry.rebindInstallation(
      "legacy-inst",
      scheduled.agentId,
      3,
      { dreamTimeOverride: "none" },
    );
    expect(overridden.dreamTimeOverride).toBe("none");
    expect(() =>
      registry.rebindInstallation("legacy-inst", scheduled.agentId, overridden.revision, {
        dreamTimeOverride: "25:00",
      }),
    ).toThrow();
    expect(() =>
      registry.updateAgent(scheduled.agentId, scheduled.revision, { dreamTime: "9:5" }),
    ).toThrow();
  });

  test("migrates a v27 single KnowLoom binding into a KB list", () => {
    const root = mkdtempSync(join(tmpdir(), "voxloom-registry-v27-kb-"));
    roots.push(root);
    const path = join(root, "registry.sqlite");
    const legacy = new Database(path, { create: true, strict: true });
    legacy.exec(`
      CREATE TABLE schema_meta(
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        version INTEGER NOT NULL
      );
      INSERT INTO schema_meta(singleton,version) VALUES(1,27);
      CREATE TABLE agents(
        agent_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        instructions TEXT NOT NULL,
        model_id TEXT NOT NULL,
        capability_packs TEXT NOT NULL,
        coding_execution_mode TEXT NOT NULL DEFAULT 'background',
        limits_json TEXT NOT NULL,
        knowloom_kb TEXT,
        dream_time TEXT,
        enabled INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO agents VALUES(
        '00000000-0000-4000-8000-000000000027',
        'Legacy v27','Answer.','fixture:model','["assistant"]','background',
        '{"maxConcurrentTasks":null,"maxChildAgentsPerTask":null,"maxTaskRuntimeSeconds":null,"maxChildRuntimeSeconds":null,"maxToolCallsPerTask":null}',
        'kb_cuda',NULL,1,1,1,1
      );
      CREATE TABLE agent_revisions(
        agent_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        display_name TEXT NOT NULL,
        instructions TEXT NOT NULL,
        model_id TEXT NOT NULL,
        capability_packs TEXT NOT NULL,
        coding_execution_mode TEXT NOT NULL DEFAULT 'background',
        limits_json TEXT NOT NULL,
        knowloom_kb TEXT,
        dream_time TEXT,
        enabled INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(agent_id, revision)
      );
      INSERT INTO agent_revisions VALUES(
        '00000000-0000-4000-8000-000000000027',1,
        'Legacy v27','Answer.','fixture:model','["assistant"]','background',
        '{"maxConcurrentTasks":null,"maxChildAgentsPerTask":null,"maxTaskRuntimeSeconds":null,"maxChildRuntimeSeconds":null,"maxToolCallsPerTask":null}',
        'kb_cuda',NULL,1,1
      );
    `);
    legacy.close();

    const registry = Registry.open(path);
    registries.push(registry);
    expect(registry.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect(registry.getAgent("00000000-0000-4000-8000-000000000027")).toMatchObject({
      knowloomKbs: ["kb_cuda"],
    });
    expect(
      registry.getAgentRevision("00000000-0000-4000-8000-000000000027", 1),
    ).toMatchObject({ knowloomKbs: ["kb_cuda"] });
  });

  test("migrates a v34 Agent registry with path disclosure left closed", () => {
    const root = mkdtempSync(join(tmpdir(), "voxloom-registry-v34-disclosure-"));
    roots.push(root);
    const path = join(root, "registry.sqlite");
    const legacy = new Database(path, { create: true, strict: true });
    legacy.exec(`
      CREATE TABLE schema_meta(
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        version INTEGER NOT NULL
      );
      INSERT INTO schema_meta(singleton,version) VALUES(1,34);
      CREATE TABLE agents(
        agent_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        instructions TEXT NOT NULL,
        model_id TEXT NOT NULL,
        capability_packs TEXT NOT NULL,
        coding_execution_mode TEXT NOT NULL DEFAULT 'background',
        limits_json TEXT NOT NULL,
        knowloom_kb TEXT,
        knowloom_kbs TEXT NOT NULL DEFAULT '[]',
        dream_time TEXT,
        kind TEXT NOT NULL DEFAULT 'local',
        qca_agent_id TEXT NOT NULL DEFAULT '',
        qca_environment_id TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO agents VALUES(
        '00000000-0000-4000-8000-000000000034',
        'Legacy v34','Answer.','fixture:model','["assistant"]','background',
        '{"maxConcurrentTasks":null,"maxChildAgentsPerTask":null,"maxTaskRuntimeSeconds":null,"maxChildRuntimeSeconds":null,"maxToolCallsPerTask":null}',
        NULL,'[]',NULL,'local','','',1,1,1,1
      );
      CREATE TABLE agent_revisions(
        agent_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        display_name TEXT NOT NULL,
        instructions TEXT NOT NULL,
        model_id TEXT NOT NULL,
        capability_packs TEXT NOT NULL,
        coding_execution_mode TEXT NOT NULL DEFAULT 'background',
        limits_json TEXT NOT NULL,
        knowloom_kb TEXT,
        knowloom_kbs TEXT NOT NULL DEFAULT '[]',
        dream_time TEXT,
        kind TEXT NOT NULL DEFAULT 'local',
        qca_agent_id TEXT NOT NULL DEFAULT '',
        qca_environment_id TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(agent_id, revision)
      );
      INSERT INTO agent_revisions VALUES(
        '00000000-0000-4000-8000-000000000034',1,
        'Legacy v34','Answer.','fixture:model','["assistant"]','background',
        '{"maxConcurrentTasks":null,"maxChildAgentsPerTask":null,"maxTaskRuntimeSeconds":null,"maxChildRuntimeSeconds":null,"maxToolCallsPerTask":null}',
        NULL,'[]',NULL,'local','','',1,1
      );
    `);
    legacy.close();

    const registry = Registry.open(path);
    registries.push(registry);
    expect(registry.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect(registry.getAgent("00000000-0000-4000-8000-000000000034")).toMatchObject({
      discloseKnowledgeSources: false,
      discloseCodePaths: false,
    });
    expect(
      registry.getAgentRevision("00000000-0000-4000-8000-000000000034", 1),
    ).toMatchObject({ discloseKnowledgeSources: false, discloseCodePaths: false });
  });

  test("deduplicates one transport event transactionally", () => {
    const registry = createRegistry();

    expect(registry.acceptEvent(mentionedEvent()).inserted).toBe(true);
    expect(registry.acceptEvent(mentionedEvent()).inserted).toBe(false);
    expect(registry.count("inbox")).toBe(1);
    expect(registry.countDuplicateDeliveries("dingtalk", "c1", "m1")).toBe(1);
  });

  test("rejects stale Agent mutations", () => {
    const registry = createRegistry();
    const agent = registry.createAgent({
      displayName: "A",
      instructions: "Answer.",
      modelId: "fixture:model",
    });

    registry.setAgentEnabled(agent.agentId, false, agent.revision);

    expect(() =>
      registry.setAgentEnabled(agent.agentId, true, agent.revision),
    ).toThrow(RevisionConflictError);
  });

  test("updates an Agent configuration with an immutable revision snapshot", () => {
    const registry = createRegistry();
    const created = registry.createAgent({
      displayName: "A",
      instructions: "Answer.",
      modelId: "fixture:model",
    });

    const updated = registry.updateAgent(created.agentId, created.revision, {
      displayName: "Builder",
      instructions: "Answer and code.",
      modelId: "fixture:builder",
      limits: {
        maxConcurrentTasks: 3,
        maxChildAgentsPerTask: null,
        maxTaskRuntimeSeconds: 600,
        maxChildRuntimeSeconds: 180,
        maxToolCallsPerTask: null,
      },
    });

    expect(created).toMatchObject({
      displayName: "A",
      revision: 1,
    });
    expect(updated).toMatchObject({
      displayName: "Builder",
      instructions: "Answer and code.",
      modelId: "fixture:builder",
      limits: {
        maxConcurrentTasks: 3,
        maxChildAgentsPerTask: null,
        maxTaskRuntimeSeconds: 600,
        maxChildRuntimeSeconds: 180,
        maxToolCallsPerTask: null,
      },
      revision: 2,
    });
    expect(registry.listAgents()).toContainEqual(updated);
    expect(() =>
      registry.updateAgent(created.agentId, created.revision, {
        displayName: "Stale",
      }),
    ).toThrow(RevisionConflictError);
    expect(() =>
      registry.updateAgent(created.agentId, updated.revision, {}),
    ).toThrow("Agent update requires at least one field");
    expect(registry.getAgent(created.agentId)).toEqual(updated);
  });

  test("switching a group to a different Agent allocates an isolated workspace", () => {
    const registry = createRegistry();
    const firstAgent = registry.createAgent({
      displayName: "A",
      instructions: "A",
      modelId: "fixture:model",
    });
    const secondAgent = registry.createAgent({
      displayName: "B",
      instructions: "B",
      modelId: "fixture:model",
    });
    registry.createConnection({
      connectionId: "c1",
      displayName: "D",
      clientId: "app-1",
      robotCode: "robot-1",
      secretRef: "dingtalk/c1",
      secretGeneration: 1,
    });
    registry.discover({
      provider: "dingtalk",
      connectionId: "c1",
      conversationId: "g1",
      conversationKind: "group",
      displayName: "G",
      seenAt: 1,
    });

    const first = registry.bindGroup("c1", "g1", firstAgent.agentId, null);
    const workspacesRoot = mkdtempSync(join(tmpdir(), "voxloom-rebind-memory-"));
    roots.push(workspacesRoot);
    const manager = new WorkspaceManager(workspacesRoot);
    const oldStore = manager.open(first);
    oldStore.memory().create({ origin: "operator", sourceRuntimeRunId: "legacy", title: "Old Agent memory", content: "Private baseline", learning: null,
      activate: { tier: "confirmed", actor: { actorId: null, role: "operator", via: "cli" }, use: "profile" }, createdAt: 1 });
    const same = registry.rebindInstallation(first.installationId, first.agentId, first.revision);
    expect(same.workspaceId).toBe(first.workspaceId);
    const rebound = registry.bindGroup(
      "c1",
      "g1",
      secondAgent.agentId,
      same.revision,
    );

    expect(rebound.workspaceId).not.toBe(first.workspaceId);
    expect(rebound.installationId).toBe(first.installationId);
    expect(rebound.agentId).toBe(secondAgent.agentId);
    expect(manager.open(rebound).memory().list()).toHaveLength(0);
    expect(oldStore.memory().list().map(entry => entry.content)).toEqual(["Private baseline"]);
    const third = registry.rebindInstallation(rebound.installationId, firstAgent.agentId, rebound.revision);
    expect(third.workspaceId).not.toBe(rebound.workspaceId);
    expect(third.workspaceId).not.toBe(first.workspaceId);
    expect(manager.open(third).memory().list()).toHaveLength(0);
    expect(manager.open(first).memory().list()).toHaveLength(1);
    const unchanged = registry.bindGroup("c1", "g1", firstAgent.agentId, third.revision);
    expect(unchanged.workspaceId).toBe(third.workspaceId);
    manager.close();
  });

  test("pins Agent revisions and retains installation data through lifecycle changes", () => {
    const registry = createRegistry();
    const codeRoot = mkdtempSync(join(tmpdir(), "voxloom-code-root-"));
    roots.push(codeRoot);
    mkdirSync(join(codeRoot, "repo"));
    const codingWorkspace = registry.createCodingWorkspace({
      displayName: "Product repository",
      rootPath: join(codeRoot, "repo"),
    });
    const firstAgent = registry.createAgent({
      displayName: "First v1",
      instructions: "Original instructions.",
      modelId: "fixture:model",
    });
    const firstAgentV2 = registry.updateAgent(firstAgent.agentId, firstAgent.revision, {
      displayName: "First v2",
    });
    const secondAgent = registry.createAgent({
      displayName: "Second",
      instructions: "Replacement instructions.",
      modelId: "fixture:model",
    });
    registry.createConnection({
      connectionId: "c1",
      displayName: "D",
      clientId: "app-1",
      robotCode: "robot-1",
      secretRef: "dingtalk/c1",
      secretGeneration: 1,
    });
    registry.discover({
      provider: "dingtalk",
      connectionId: "c1",
      conversationId: "g1",
      conversationKind: "group",
      displayName: "G",
      seenAt: 1,
    });

    const pinned = registry.bindGroup("c1", "g1", firstAgent.agentId, null, {
      agentRevisionPolicy: "pinned",
      pinnedAgentRevision: firstAgent.revision,
    });
    expect(pinned).toMatchObject({
      state: "active",
      enabled: true,
      agentRevisionPolicy: "pinned",
      pinnedAgentRevision: 1,
    });
    expect(registry.resolveInstallationAgent(pinned)).toMatchObject({
      displayName: "First v1",
      revision: 1,
    });
    expect(firstAgentV2.revision).toBe(2);

    const paused = registry.pauseInstallation(
      pinned.installationId,
      pinned.revision,
    );
    expect(paused).toMatchObject({ state: "paused", enabled: false });
    const resumed = registry.resumeInstallation(
      paused.installationId,
      paused.revision,
    );
    expect(resumed).toMatchObject({ state: "active", enabled: true });
    const rebound = registry.rebindInstallation(
      resumed.installationId,
      secondAgent.agentId,
      resumed.revision,
      { agentRevisionPolicy: "follow_latest"},
    );
    expect(rebound).toMatchObject({
      installationId: pinned.installationId,
      agentId: secondAgent.agentId,
      state: "active",
      agentRevisionPolicy: "follow_latest",
      pinnedAgentRevision: null,
    });
    expect(registry.resolveInstallationAgent(rebound)).toMatchObject({
      displayName: "Second",
      revision: 1,
    });

    const unbound = registry.unbindInstallation(
      rebound.installationId,
      rebound.revision,
    );
    expect(unbound).toMatchObject({
      installationId: pinned.installationId,
      workspaceId: rebound.workspaceId,
      state: "unbound_retained",
      enabled: false,
    });
    expect(() =>
      registry.pauseInstallation(unbound.installationId, rebound.revision),
    ).toThrow(RevisionConflictError);
    expect(() =>
      registry.createCodingWorkspace({ displayName: "Unsafe", rootPath: "repo" }),
    ).toThrow("absolute");
  });

  test("auto-installs direct conversations once and never silently rebinds them", () => {
    const registry = createRegistry();
    const { agent: firstAgent, connection } = createAgentAndConnection(registry);
    const secondAgent = registry.createAgent({
      displayName: "Second",
      instructions: "Answer differently.",
      modelId: "fixture:model",
    });
    const configured = registry.configureConnection(
      connection.connectionId,
      {
        defaultAgentId: firstAgent.agentId,
        streamingCardTemplateId: "template-v1",
        streamingCardContentKey: "content",
      },
      connection.revision,
    );

    const first = registry.discoverAndInstallDirect(directEvent("d1", "dm-1"));
    const redelivery = registry.discoverAndInstallDirect(directEvent("d1", "dm-1"));
    const other = registry.discoverAndInstallDirect(directEvent("d2", "dm-2"));
    expect(first.installation).not.toBeNull();
    expect(first.installation).toMatchObject({
      state: "active",
      agentRevisionPolicy: "follow_latest",
      pinnedAgentRevision: null,
    });
    expect(redelivery.installation).toEqual(first.installation);
    expect(other.installation).not.toBeNull();
    expect(other.installation?.installationId).not.toBe(first.installation?.installationId);
    expect(other.installation?.workspaceId).not.toBe(first.installation?.workspaceId);

    const reconfigured = registry.configureConnection(
      connection.connectionId,
      {
        defaultAgentId: secondAgent.agentId,
        streamingCardTemplateId: "template-v1",
        streamingCardContentKey: "content",
      },
      configured.revision,
    );
    expect(registry.discoverAndInstallDirect(directEvent("d1", "dm-3")).installation?.agentId)
      .toBe(firstAgent.agentId);
    expect(registry.discoverAndInstallDirect(directEvent("d3", "dm-4")).installation?.agentId)
      .toBe(secondAgent.agentId);

    registry.setAgentEnabled(secondAgent.agentId, false, secondAgent.revision);
    expect(registry.discoverAndInstallDirect(directEvent("d4", "dm-5")).installation)
      .toBeNull();
    expect(reconfigured.defaultAgentId).toBe(secondAgent.agentId);
  });

  test("auto-installs mentioned PZone threads from the channel default Agent", () => {
    const registry = createRegistry();
    const firstAgent = registry.createAgent({
      displayName: "Plaza",
      instructions: "Answer plaza questions.",
      modelId: "fixture:model",
    });
    const secondAgent = registry.createAgent({
      displayName: "Plaza v2",
      instructions: "Answer differently.",
      modelId: "fixture:model",
    });
    const connection = registry.createConnection({
      connectionId: "p1",
      provider: "pzone",
      displayName: "Plaza",
      clientId: "https://gateway.example",
      robotCode: "scout",
      secretRef: "pzone/p1",
      secretGeneration: 1,
    });
    const configured = registry.configureConnection(
      connection.connectionId,
      {
        defaultAgentId: firstAgent.agentId,
        streamingCardTemplateId: connection.streamingCardTemplateId,
        streamingCardContentKey: connection.streamingCardContentKey,
      },
      connection.revision,
    );

    expect(registry.discoverAndInstallPzone(
      pzoneEvent({ conversationId: "root-quiet", transportEventId: "q1", mentioned: false }),
    ).installation).toBeNull();

    const first = registry.discoverAndInstallPzone(
      pzoneEvent({ conversationId: "root-1", transportEventId: "m1" }),
    );
    expect(first.installation).toMatchObject({
      agentId: firstAgent.agentId,
      state: "active",
      agentRevisionPolicy: "follow_latest",
      pinnedAgentRevision: null,
    });
    expect(registry.discoverAndInstallPzone(
      pzoneEvent({ conversationId: "root-1", transportEventId: "m2" }),
    ).installation).toEqual(first.installation);

    const other = registry.discoverAndInstallPzone(
      pzoneEvent({ conversationId: "root-2", transportEventId: "m3" }),
    );
    expect(other.installation?.installationId).not.toBe(first.installation?.installationId);
    expect(other.installation?.workspaceId).not.toBe(first.installation?.workspaceId);

    registry.configureConnection(
      connection.connectionId,
      {
        defaultAgentId: secondAgent.agentId,
        streamingCardTemplateId: connection.streamingCardTemplateId,
        streamingCardContentKey: connection.streamingCardContentKey,
      },
      configured.revision,
    );
    expect(registry.discoverAndInstallPzone(
      pzoneEvent({ conversationId: "root-1", transportEventId: "m4" }),
    ).installation?.agentId).toBe(firstAgent.agentId);
    expect(registry.discoverAndInstallPzone(
      pzoneEvent({ conversationId: "root-3", transportEventId: "m5" }),
    ).installation?.agentId).toBe(secondAgent.agentId);

    expect(() => registry.discoverAndInstallPzone(mentionedEvent())).toThrow(
      "pzone group event required",
    );
    expect(() =>
      registry.discoverAndInstallDirect(
        pzoneEvent({ conversationId: "root-1", transportEventId: "m6" }),
      ),
    ).toThrow("direct conversation event required");
  });

  test("persists a remote Agent identity across revisions", () => {
    const registry = createRegistry();
    const remote = registry.createAgent({
      displayName: "Remote specialist",
      instructions: "Roster display only.",
      modelId: "qca:remote",
      kind: "qca",
      qcaAgentId: "agent_00o8tennlspa8gg24bn9",
      qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
    });
    expect(remote).toMatchObject({
      kind: "qca",
      qcaAgentId: "agent_00o8tennlspa8gg24bn9",
      qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
    });

    const updated = registry.updateAgent(remote.agentId, remote.revision, {
      displayName: "Remote specialist v2",
    });
    expect(updated).toMatchObject({
      kind: "qca",
      qcaAgentId: "agent_00o8tennlspa8gg24bn9",
      qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
      revision: 2,
    });
    expect(registry.getAgentRevision(remote.agentId, 1)).toMatchObject({
      kind: "qca",
      qcaAgentId: "agent_00o8tennlspa8gg24bn9",
      qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
    });

    expect(() =>
      registry.createAgent({
        displayName: "Broken remote",
        instructions: "Roster display only.",
        modelId: "qca:remote",
        kind: "qca",
      }),
    ).toThrow();
  });

  test("refuses to make a remote Agent a conversation facade", () => {
    const registry = createRegistry();
    const { agent, connection } = createAgentAndConnection(registry);
    const remote = registry.createAgent({
      displayName: "Remote specialist",
      instructions: "Roster display only.",
      modelId: "qca:remote",
      kind: "qca",
      qcaAgentId: "agent_00o8tennlspa8gg24bn9",
      qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
    });
    registry.discover({
      provider: "dingtalk",
      connectionId: "c1",
      conversationId: "g1",
      conversationKind: "group",
      displayName: "G",
      seenAt: 1,
    });

    expect(() => registry.bindGroup("c1", "g1", remote.agentId, null)).toThrow(
      /remote Agent/,
    );
    const installation = registry.bindGroup("c1", "g1", agent.agentId, null);
    expect(() =>
      registry.rebindInstallation(
        installation.installationId,
        remote.agentId,
        installation.revision,
      ),
    ).toThrow(/remote Agent/);
    expect(() =>
      registry.configureConnection(
        connection.connectionId,
        {
          defaultAgentId: remote.agentId,
          streamingCardTemplateId: null,
          streamingCardContentKey: "content",
        },
        connection.revision,
      ),
    ).toThrow(/remote Agent/);
  });

  test("refuses to let an unrecognised Agent kind front a conversation", () => {
    // The enum is closed today, so the third case needs a cast. The polarity is
    // what this pins: assertConversationFacadeAgent is expressed in terms of
    // canFrontConversation, so a predicate written as `kind !== "qca"` would make
    // a future third kind frontable *and* silently disarm the Registry's last line
    // of defence at the same moment. Written as `kind === "local"` it refuses the
    // new kind until someone opts it in, and the refusal is loud.
    expect(canFrontConversation({ kind: "local" })).toBe(true);
    expect(canFrontConversation({ kind: "qca" })).toBe(false);
    expect(canFrontConversation({ kind: "hosted" as AgentKind })).toBe(false);
  });

  test("refuses to convert a referenced Agent to remote until it is released", () => {
    const registry = createRegistry();
    const { agent, connection } = createAgentAndConnection(registry);
    registry.discover({
      provider: "dingtalk",
      connectionId: "c1",
      conversationId: "g1",
      conversationKind: "group",
      displayName: "G",
      seenAt: 1,
    });
    const installation = registry.bindGroup("c1", "g1", agent.agentId, null);
    const remotePatch = {
      kind: "qca" as const,
      qcaAgentId: "agent_00o8tennlspa8gg24bn9",
      qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
    };

    expect(() =>
      registry.updateAgent(agent.agentId, agent.revision, remotePatch),
    ).toThrow(/remote/);

    registry.unbindInstallation(installation.installationId, installation.revision);
    const configured = registry.configureConnection(
      connection.connectionId,
      {
        defaultAgentId: agent.agentId,
        streamingCardTemplateId: null,
        streamingCardContentKey: "content",
      },
      connection.revision,
    );
    expect(() =>
      registry.updateAgent(agent.agentId, agent.revision, remotePatch),
    ).toThrow(/remote/);

    registry.configureConnection(
      connection.connectionId,
      {
        defaultAgentId: null,
        streamingCardTemplateId: null,
        streamingCardContentKey: "content",
      },
      configured.revision,
    );
    expect(
      registry.updateAgent(agent.agentId, agent.revision, remotePatch),
    ).toMatchObject({ kind: "qca", qcaAgentId: "agent_00o8tennlspa8gg24bn9" });
  });

  test("persists monotonic message effects and replacement candidates", () => {
    const registry = createRegistry();
    const accepted = registry.acceptEvent(directEvent("d1", "dm-effects"));
    const first = registry.ensureMessageEffect(accepted.inboxId);
    const replay = registry.ensureMessageEffect(accepted.inboxId);
    expect(replay.outTrackId).toBe(first.outTrackId);
    expect(replay.runtimeCursor).toBe(0);
    expect(replay.allowedPathLiterals).toBeNull();
    expect(
      registry.captureMessageAllowedPathLiterals(accepted.inboxId, [
        "/docs/install.sh",
        "scripts/setup.sh",
        "/docs/install.sh",
      ]).allowedPathLiterals,
    ).toEqual(["/docs/install.sh", "scripts/setup.sh"]);
    expect(
      registry.captureMessageAllowedPathLiterals(accepted.inboxId, ["/later/path"])
        .allowedPathLiterals,
    ).toEqual(["/docs/install.sh", "scripts/setup.sh"]);

    expect(
      registry.recordReactionState(
        accepted.inboxId,
        "applied",
        "",
        "reaction-1",
      ),
    ).toMatchObject({ reactionReceipt: "reaction-1" });
    registry.recordOutputEvent(accepted.inboxId, {
      sequence: 10,
      kind: "started",
      outputId: "candidate-1",
      occurredAt: 1,
    });
    registry.recordOutputEvent(accepted.inboxId, {
      sequence: 11,
      kind: "delta",
      outputId: "candidate-1",
      delta: "Discard me",
      occurredAt: 2,
    });
    expect(() =>
      registry.recordOutputEvent(accepted.inboxId, {
        sequence: 11,
        kind: "delta",
        outputId: "candidate-1",
        delta: "duplicate cursor",
        occurredAt: 2,
      }),
    ).toThrow(PersistenceConflictError);
    registry.recordOutputEvent(accepted.inboxId, {
      sequence: 12,
      kind: "discarded",
      outputId: "candidate-1",
      reasonCode: "completion_rejected",
      occurredAt: 3,
    });
    registry.recordOutputEvent(accepted.inboxId, {
      sequence: 13,
      kind: "started",
      outputId: "candidate-2",
      occurredAt: 4,
    });
    expect(() =>
      registry.recordOutputEvent(accepted.inboxId, {
        sequence: 14,
        kind: "started",
        outputId: "candidate-3",
        occurredAt: 5,
      }),
    ).toThrow(PersistenceConflictError);
    registry.recordOutputEvent(accepted.inboxId, {
      sequence: 14,
      kind: "delta",
      outputId: "candidate-2",
      delta: "Keep me",
      occurredAt: 5,
    });
    registry.recordOutputEvent(accepted.inboxId, {
      sequence: 15,
      kind: "accepted",
      outputId: "candidate-2",
      occurredAt: 6,
    });
    registry.recordCardState(accepted.inboxId, {
      status: "delivered",
      providerSequence: 1,
      content: "Keep me",
    });
    registry.recordReactionState(
      accepted.inboxId,
      "failed",
      "https://secret.example/path?access_token=do-not-store".repeat(100),
    );

    const effect = registry.getMessageEffect(accepted.inboxId);
    expect(effect).toMatchObject({
      reactionState: "failed",
      runtimeCursor: 15,
      outputId: "candidate-2",
      outputDisposition: "accepted",
      content: "Keep me",
      cardState: "delivered",
      providerSequence: 1,
    });
    expect(effect?.contentDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(effect?.lastError.length).toBeLessThanOrEqual(500);
    expect(effect?.lastError).not.toContain("secret.example");
    expect(effect?.lastError).not.toContain("do-not-store");
  });

  test("settles an intermediate progress stream and reopens a replacement candidate", () => {
    const registry = createRegistry();
    const accepted = registry.acceptEvent(directEvent("d1", "dm-progress"));

    registry.recordOutputEvent(accepted.inboxId, {
      sequence: 10,
      kind: "started",
      outputId: "candidate-1",
      occurredAt: 1,
    });
    registry.recordOutputEvent(accepted.inboxId, {
      sequence: 11,
      kind: "delta",
      outputId: "candidate-1",
      delta: "我先查一下知识库",
      occurredAt: 2,
    });
    // The Runtime settles the tool-turn prose without claiming acceptance.
    registry.recordOutputEvent(accepted.inboxId, {
      sequence: 12,
      kind: "progress",
      outputId: "candidate-1",
      occurredAt: 3,
    });
    expect(registry.getMessageEffect(accepted.inboxId)).toMatchObject({
      runtimeCursor: 12,
      outputId: "candidate-1",
      outputDisposition: "progressed",
      content: "我先查一下知识库",
    });
    // A settled stream no longer accepts deltas: the kernel closed it.
    expect(() =>
      registry.recordOutputEvent(accepted.inboxId, {
        sequence: 13,
        kind: "delta",
        outputId: "candidate-1",
        delta: "late",
        occurredAt: 4,
      }),
    ).toThrow(PersistenceConflictError);
    // A later "started" reopens a replacement candidate stream.
    registry.recordOutputEvent(accepted.inboxId, {
      sequence: 13,
      kind: "started",
      outputId: "candidate-2",
      occurredAt: 4,
    });
    registry.recordOutputEvent(accepted.inboxId, {
      sequence: 14,
      kind: "delta",
      outputId: "candidate-2",
      delta: "最终答案",
      occurredAt: 5,
    });
    registry.recordOutputEvent(accepted.inboxId, {
      sequence: 15,
      kind: "accepted",
      outputId: "candidate-2",
      occurredAt: 6,
    });
    expect(registry.getMessageEffect(accepted.inboxId)).toMatchObject({
      runtimeCursor: 15,
      outputId: "candidate-2",
      outputDisposition: "accepted",
      content: "最终答案",
    });
  });

  test("reclaims an expired inbox lease", () => {
    const registry = createRegistry();
    const accepted = registry.acceptEvent(mentionedEvent());

    expect(registry.claimInbox("worker-a", 10, 100)?.inboxId).toBe(
      accepted.inboxId,
    );
    expect(registry.claimInbox("worker-b", 50, 100)).toBeNull();
    expect(registry.claimInbox("worker-b", 111, 100)?.inboxId).toBe(
      accepted.inboxId,
    );
  });

  describe("inbox terminal writes are fenced by the lease", () => {
    const lease = (owner: string, attempt: number) => ({ owner, attempt });

    test("the current holder completes, retries and dead-letters its own claim", () => {
      const registry = createRegistry();
      const accepted = registry.acceptEvent(mentionedEvent());
      const claimed = registry.claimInbox("worker-a", 10, 100)!;
      expect(registry.retryInbox(accepted.inboxId, lease("worker-a", claimed.attemptCount), "e", 0)).toBe(true);
      expect(registry.getInbox(accepted.inboxId)?.status).toBe("retry");
      const second = registry.claimInbox("worker-a", 20, 100)!;
      expect(registry.completeInbox(accepted.inboxId, lease("worker-a", second.attemptCount))).toBe(true);
      expect(registry.getInbox(accepted.inboxId)?.status).toBe("completed");
      const other = registry.acceptEvent({ ...mentionedEvent(), transportEventId: "m-dead" });
      const third = registry.claimInbox("worker-a", 30, 100)!;
      expect(third.inboxId).toBe(other.inboxId);
      expect(registry.deadLetterInbox(other.inboxId, lease("worker-a", third.attemptCount), "boom")).toBe(true);
      expect(registry.getInbox(other.inboxId)?.status).toBe("dead");
    });

    test.each([
      ["a different owner re-claimed", "worker-b"],
      ["the same owner re-claimed", "worker-a"],
    ])("a stale holder cannot write after %s", (_name, secondOwner) => {
      const registry = createRegistry();
      const accepted = registry.acceptEvent(mentionedEvent());
      const first = registry.claimInbox("worker-a", 10, 100)!;
      const second = registry.claimInbox(secondOwner, 111, 100)!;
      expect(second.attemptCount).toBe(first.attemptCount + 1);
      const stale = lease("worker-a", first.attemptCount);
      expect(registry.completeInbox(accepted.inboxId, stale)).toBe(false);
      expect(registry.retryInbox(accepted.inboxId, stale, "late", 0)).toBe(false);
      expect(registry.deadLetterInbox(accepted.inboxId, stale, "late")).toBe(false);
      expect(registry.getInbox(accepted.inboxId)).toMatchObject({
        status: "processing", leaseOwner: secondOwner, attemptCount: second.attemptCount, lastError: "",
      });
      expect(registry.completeInbox(accepted.inboxId, lease(secondOwner, second.attemptCount))).toBe(true);
    });

    test("a terminal write on a row that is not processing changes nothing", () => {
      const registry = createRegistry();
      const accepted = registry.acceptEvent(mentionedEvent());
      expect(registry.completeInbox(accepted.inboxId, lease("worker-a", 0))).toBe(false);
      expect(registry.getInbox(accepted.inboxId)?.status).toBe("pending");
    });

    test("the unclaimed entry point completes pending and retry rows and refuses processing ones", () => {
      const registry = createRegistry();
      const pending = registry.acceptEvent(mentionedEvent());
      expect(registry.completeUnclaimedInbox(pending.inboxId)).toBe(true);
      expect(registry.getInbox(pending.inboxId)?.status).toBe("completed");
      expect(registry.completeUnclaimedInbox(pending.inboxId)).toBe(false);

      const retry = registry.acceptEvent({ ...mentionedEvent(), transportEventId: "m-retry" });
      const claimed = registry.claimInbox("worker-a", 10, 100)!;
      registry.retryInbox(retry.inboxId, lease("worker-a", claimed.attemptCount), "e", 0);
      expect(registry.completeUnclaimedInbox(retry.inboxId)).toBe(true);

      const leased = registry.acceptEvent({ ...mentionedEvent(), transportEventId: "m-leased" });
      const held = registry.claimInbox("worker-a", 10, 100)!;
      expect(held.inboxId).toBe(leased.inboxId);
      expect(registry.completeUnclaimedInbox(leased.inboxId)).toBe(false);
      expect(registry.getInbox(leased.inboxId)).toMatchObject({ status: "processing", leaseOwner: "worker-a" });
    });

    test("the lease-less requeue refuses a live lease and accepts an expired one", () => {
      const registry = createRegistry();
      const accepted = registry.acceptEvent(mentionedEvent());
      registry.claimInbox("worker-a", 10, 100);
      expect(registry.requeueInboxWithoutLease(accepted.inboxId, "x", 0, 50)).toBe(false);
      expect(registry.getInbox(accepted.inboxId)?.status).toBe("processing");
      expect(registry.requeueInboxWithoutLease(accepted.inboxId, "x", 0, 111)).toBe(true);
      expect(registry.getInbox(accepted.inboxId)).toMatchObject({ status: "retry", leaseOwner: null });
    });
  });

  test("foreground claim admission is atomic and capacity bounded", () => {
    const registry = createRegistry();
    const first = registry.admitCodingTaskSchedule({
      taskId: "task-foreground-1",
      installationId: "installation-a",
      availableAt: 10,
      claim: {
        owner: "dispatcher-a",
        now: 10,
        leaseMs: 100,
        maxConcurrentTasks: 1,
      },
    });

    expect(first).toMatchObject({
      disposition: "foreground_owned",
      schedule: {
        status: "running",
        attemptCount: 1,
        leaseOwner: "dispatcher-a",
        leaseUntil: 110,
      },
    });
    expect(
      registry.admitCodingTaskSchedule({
        taskId: "task-foreground-1",
        installationId: "installation-a",
        availableAt: 11,
        claim: {
          owner: "dispatcher-b",
          now: 11,
          leaseMs: 100,
          maxConcurrentTasks: 1,
        },
      }),
    ).toMatchObject({
      disposition: "existing",
      schedule: { leaseOwner: "dispatcher-a", leaseUntil: 110 },
    });
    expect(
      registry.admitCodingTaskSchedule({
        taskId: "task-foreground-2",
        installationId: "installation-a",
        availableAt: 12,
        claim: {
          owner: "dispatcher-b",
          now: 12,
          leaseMs: 100,
          maxConcurrentTasks: 1,
        },
      }),
    ).toMatchObject({
      disposition: "foreground_deferred",
      schedule: {
        status: "queued",
        attemptCount: 0,
        leaseOwner: null,
      },
    });
    expect(registry.countLiveCodingTaskLeases("installation-a", 12)).toBe(1);
  });

  test("leases attempt and delivery schedules independently and reclaims expiry", () => {
    const registry = createRegistry();

    expect(registry.ensureCodingAttemptSchedule({
      attemptId: "attempt-a",
      installationId: "installation-a",
      availableAt: 10,
    })).toMatchObject({
      attemptId: "attempt-a",
      status: "queued",
      attemptCount: 0,
    });
    expect(registry.ensureCodingAttemptSchedule({
      attemptId: "attempt-waiting",
      installationId: "installation-a",
      availableAt: 10,
    })).toMatchObject({ status: "queued" });
    registry.completeCodingAttemptSchedule("attempt-waiting", "waiting_user", 11, {
      expectedStatus: "queued",
    });

    expect(registry.claimCodingAttempt("worker-a", 12, 50)).toMatchObject({
      attemptId: "attempt-a",
      status: "running",
      attemptCount: 1,
      leaseOwner: "worker-a",
      leaseUntil: 62,
    });
    expect(registry.claimCodingAttempt("worker-b", 61, 50)).toBeNull();
    expect(registry.claimCodingAttempt("worker-b", 63, 50)).toMatchObject({
      attemptId: "attempt-a",
      attemptCount: 2,
      leaseOwner: "worker-b",
    });
    registry.completeCodingAttemptSchedule("attempt-a", "completed", 64);
    expect(registry.claimCodingAttempt("worker-c", 65, 50)).toBeNull();

    const deliverySchedule = registry.ensureCodingDeliverySchedule({
      deliveryId: "delivery-a",
      attemptId: "attempt-a",
      installationId: "installation-a",
      availableAt: 20,
    });
    expect(deliverySchedule).toMatchObject({
      deliveryId: "delivery-a",
      attemptId: "attempt-a",
      status: "pending",
    });
    expect(deliverySchedule.responseId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(registry.getCodingDeliveryByResponseId(deliverySchedule.responseId))
      .toEqual(deliverySchedule);
    expect(registry.claimCodingDelivery("delivery-worker", 20, 40)).toMatchObject({
      deliveryId: "delivery-a",
      status: "processing",
      leaseOwner: "delivery-worker",
    });
    registry.completeCodingDeliverySchedule("delivery-a", "completed", 21);

    expect(registry.count("coding_attempt_schedule")).toBe(2);
    expect(registry.count("coding_delivery_schedule")).toBe(1);
    expect(() => registry.ensureCodingAttemptSchedule({
      attemptId: "attempt-a",
      installationId: "installation-b",
      availableAt: 10,
    })).toThrow(PersistenceConflictError);
    expect(JSON.stringify(registry.listCodingAttemptSchedules())).not.toContain(
      "repository",
    );
  });

  test("coding attempt claims share queue, lease, and cancellation boundaries across connections", () => {
    const queue = createRegistry();
    const targeted = Registry.open(join(roots.at(-1)!, "registry.sqlite"));
    registries.push(targeted);
    for (const attemptId of ["attempt-b", "attempt-a"]) {
      queue.ensureCodingAttemptSchedule({ attemptId, installationId: "installation-a", availableAt: 10 });
    }

    expect(queue.claimCodingAttempt("queue-worker", 9, 10)).toBeNull();
    expect(targeted.claimCodingAttemptFor("attempt-b", "target-worker", 9, 10)).toBeNull();
    expect(targeted.claimCodingAttemptFor("attempt-b", "target-worker", 10, 10)).toMatchObject({
      attemptId: "attempt-b", leaseOwner: "target-worker", leaseUntil: 20, attemptCount: 1,
    });
    expect(queue.claimCodingAttempt("queue-worker", 10, 10)).toMatchObject({
      attemptId: "attempt-a", leaseOwner: "queue-worker", leaseUntil: 20, attemptCount: 1,
    });
    expect(queue.claimCodingAttempt("queue-worker", 20, 10)).toBeNull();
    expect(targeted.claimCodingAttemptFor("attempt-a", "target-worker", 20, 10)).toBeNull();

    expect(queue.requestCodingAttemptCancellation("attempt-a", 20)).toMatchObject({
      status: "cancel_requested", leaseOwner: "queue-worker", leaseUntil: 20,
    });
    expect(queue.claimCodingAttempt("queue-worker", 20, 10)).toBeNull();
    expect(targeted.claimCodingAttemptFor("attempt-a", "target-worker", 20, 10)).toBeNull();
    expect(targeted.claimCodingAttemptFor("attempt-a", "target-worker", 21, 10)).toMatchObject({
      status: "cancel_requested", leaseOwner: "target-worker", leaseUntil: 31, attemptCount: 2,
    });
    expect(queue.claimCodingAttempt("queue-worker", 21, 10)).toMatchObject({
      attemptId: "attempt-b", status: "running", leaseOwner: "queue-worker", attemptCount: 2,
    });

    queue.retryCodingAttemptSchedule("attempt-b", 35);
    expect(queue.claimCodingAttempt("queue-worker", 31, 10)).toBeNull();
    expect(queue.claimCodingAttempt("queue-worker", 32, 10)).toMatchObject({
      attemptId: "attempt-a", status: "cancel_requested", leaseOwner: "queue-worker", attemptCount: 3,
    });
    queue.completeCodingAttemptSchedule("attempt-a", "cancelled", 33);
    expect(targeted.claimCodingAttemptFor("attempt-a", "target-worker", 35, 10)).toBeNull();
    expect(queue.claimCodingAttempt("queue-worker", 34, 10)).toBeNull();
    expect(targeted.claimCodingAttemptFor("attempt-b", "target-worker", 34, 10)).toBeNull();
    expect(targeted.claimCodingAttemptFor("attempt-b", "target-worker", 35, 10)).toMatchObject({
      status: "running", leaseOwner: "target-worker", leaseUntil: 45, attemptCount: 3,
    });
  });

  test("persists one Runtime session per durable scope across instruction revisions", () => {
    const registry = createRegistry();
    const record = {
      boundEpoch: null,
      invalidatedAt: null,
      sessionScopeId: "scope-1",
      createdInstructionRevision: 2,
      repositoryId: "repository-1",
      runtimeSessionId: "session-1",
      requestedCapabilitiesDigest: "sha256:capabilities",
      repositoryRootDigest: "sha256:root",
      generation: 1,
      createdAt: 10,
      updatedAt: 10,
    };

    // M4: a session written without an explicit mode is tracked precisely.
    const stored = { ...record, trackingMode: "precise" as const };
    expect(registry.recordRuntimeSession(record)).toEqual(record);
    expect(registry.recordRuntimeSession(record)).toEqual(stored);
    expect(registry.getRuntimeSession("scope-1")).toEqual(stored);
    expect(registry.count("runtime_sessions")).toBe(1);
    expect(() =>
      registry.recordRuntimeSession({ ...record, runtimeSessionId: "session-2" }),
    ).toThrow(PersistenceConflictError);

    const replacement = {
      ...record,
      repositoryId: "repository-2",
      runtimeSessionId: "session-2",
      repositoryRootDigest: "sha256:new-root",
      generation: 2,
      updatedAt: 20,
    };
    expect(registry.replaceRuntimeSession(replacement, 1)).toEqual({ ...replacement, trackingMode: "precise" });
    expect(registry.getRuntimeSession("scope-1")).toEqual({ ...replacement, trackingMode: "precise" });
    expect(() => registry.replaceRuntimeSession({
      ...replacement,
      runtimeSessionId: "session-stale",
      generation: 3,
      updatedAt: 30,
    }, 1)).toThrow(PersistenceConflictError);
  });

  test("retries outbound without reopening the completed inbox", () => {
    const registry = createRegistry();
    const accepted = registry.acceptEvent(mentionedEvent());
    registry.completeUnclaimedInbox(accepted.inboxId);
    const outbound = registry.enqueueOutbound({
      inboxId: accepted.inboxId,
      connectionId: "c1",
      conversationId: "g1",
      inboundTransportEventId: "m1",
      body: { text: "answer", format: "text" },
      availableAt: 10,
    });

    const first = registry.claimOutbound("sender-a", 10, 100)!;
    expect(first.outboundId).toBe(outbound.outboundId);
    expect(registry.retryOutbound(outbound.outboundId, { owner: "sender-a", attempt: first.attemptCount }, "timeout", 20)).toBe(true);
    expect(registry.claimOutbound("sender-b", 19, 100)).toBeNull();
    expect(registry.claimOutbound("sender-b", 20, 100, ["c1"])).toBeNull();
    const second = registry.claimOutbound("sender-b", 20, 100)!;
    expect(second.body.text).toBe("answer");
    expect(second.resentAfterUnknown).toBe(0); // a normal retry is not an uncertain resend
    expect(registry.completeOutbound(outbound.outboundId, { owner: "sender-b", attempt: second.attemptCount }, "provider-1")).toBe(true);
    expect(registry.getInbox(accepted.inboxId)?.status).toBe("completed");
  });

  test("outbound terminal writes are fenced by the claim; an expired processing row is re-claimed and counted", () => {
    const registry = createRegistry();
    const accepted = registry.acceptEvent(mentionedEvent());
    registry.completeUnclaimedInbox(accepted.inboxId);
    {
      const outbound = registry.enqueueOutbound({
        inboxId: accepted.inboxId, connectionId: "c1", conversationId: "g1", inboundTransportEventId: "m1",
        body: { text: "answer", format: "text" }, availableAt: 10,
      });
      expect(outbound.resentAfterUnknown).toBe(0);
      const a = registry.claimOutbound("sender-a", 10, 100)!;
      const leaseA = { owner: "sender-a", attempt: a.attemptCount };
      expect(registry.claimOutbound("sender-b", 50, 100)).toBeNull(); // live lease
      const b = registry.claimOutbound("sender-b", 111, 100)!; // expired: re-claimed
      expect(b).toMatchObject({ attemptCount: 2, resentAfterUnknown: 1, leaseOwner: "sender-b" });
      // The stale holder changes nothing, whatever it tries.
      expect(registry.completeOutbound(outbound.outboundId, leaseA, "late")).toBe(false);
      expect(registry.retryOutbound(outbound.outboundId, leaseA, "late", 0)).toBe(false);
      expect(registry.deadLetterOutbound(outbound.outboundId, leaseA, "late")).toBe(false);
      expect(registry.deferOutbound(outbound.outboundId, leaseA, "late", 0)).toBe(false);
      expect(registry.getOutbound(outbound.outboundId)).toMatchObject({ status: "processing", leaseOwner: "sender-b", attemptCount: 2 });
      // Same owner string re-claiming: the attempt number still tells the claims apart.
      const c = registry.claimOutbound("sender-b", 300, 100)!;
      expect(c).toMatchObject({ attemptCount: 3, resentAfterUnknown: 2 });
      expect(registry.completeOutbound(outbound.outboundId, { owner: "sender-b", attempt: b.attemptCount }, "late")).toBe(false);
      expect(registry.completeOutbound(outbound.outboundId, { owner: "sender-b", attempt: c.attemptCount }, "ok")).toBe(true);
      expect(registry.getOutbound(outbound.outboundId)).toMatchObject({ status: "completed", providerReceipt: "ok", resentAfterUnknown: 2 });
      // Terminal rows accept nothing, including the unleased entry point.
      expect(registry.retryOutbound(outbound.outboundId, { owner: "sender-b", attempt: c.attemptCount }, "x", 0)).toBe(false);
      expect(registry.completeOutboundWithoutLease(outbound.outboundId, "again")).toBe(false);
    }
  });

  test("v87 outbound rows gain the resend counter at zero on upgrade", () => {
    const root = mkdtempSync(join(tmpdir(), "voxloom-registry-"));
    roots.push(root);
    const file = join(root, "registry.sqlite");
    const first = Registry.open(file);
    const accepted = first.acceptEvent(mentionedEvent());
    first.completeUnclaimedInbox(accepted.inboxId);
    const outbound = first.enqueueOutbound({
      inboxId: accepted.inboxId, connectionId: "c1", conversationId: "g1", inboundTransportEventId: "m1",
      body: { text: "answer", format: "text" }, availableAt: 10,
    });
    first.close();
    const old = new Database(file);
    old.exec("ALTER TABLE outbound DROP COLUMN resent_after_unknown; UPDATE schema_meta SET version=87 WHERE singleton=1");
    old.close();
    const upgraded = Registry.open(file);
    registries.push(upgraded);
    expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect(upgraded.getOutbound(outbound.outboundId)).toMatchObject({ status: "pending", resentAfterUnknown: 0 });
  });

  test("a deferred outbound claim is not counted as an attempt or as an uncertain resend", () => {
    const registry = createRegistry();
    const accepted = registry.acceptEvent(mentionedEvent());
    registry.completeUnclaimedInbox(accepted.inboxId);
    {
      const outbound = registry.enqueueOutbound({
        inboxId: accepted.inboxId, connectionId: "c1", conversationId: "g1", inboundTransportEventId: "m1",
        body: { text: "answer", format: "text" }, availableAt: 10,
      });
      const a = registry.claimOutbound("s", 10, 100)!;
      expect(registry.deferOutbound(outbound.outboundId, { owner: "s", attempt: a.attemptCount }, "channel down", 20)).toBe(true);
      expect(registry.claimOutbound("s", 20, 100)).toMatchObject({ attemptCount: 1, resentAfterUnknown: 0 });
    }
  });

  test("treats outbound scheduling time as retry metadata, not message identity", () => {
    const registry = createRegistry();
    const accepted = registry.acceptEvent(mentionedEvent());
    const input = {
      inboxId: accepted.inboxId,
      connectionId: "c1",
      conversationId: "g1",
      inboundTransportEventId: "m1",
      body: { text: "answer", format: "text" as const },
      availableAt: 10,
    };

    const first = registry.enqueueOutbound(input);
    const replay = registry.enqueueOutbound({ ...input, availableAt: 99 });

    expect(replay.outboundId).toBe(first.outboundId);
    expect(replay.availableAt).toBe(10);
  });

  test("rate-limits setup hints and unbinds with a revision check", () => {
    const registry = createRegistry();
    const agent = registry.createAgent({
      displayName: "A",
      instructions: "A",
      modelId: "fixture:model",
    });
    registry.createConnection({
      connectionId: "c1",
      displayName: "D",
      clientId: "app-1",
      robotCode: "robot-1",
      secretRef: "dingtalk/c1",
      secretGeneration: 1,
    });
    registry.discover({
      provider: "dingtalk",
      connectionId: "c1",
      conversationId: "g1",
      conversationKind: "group",
      displayName: "G",
      seenAt: 1,
    });

    expect(registry.claimSetupHint("dingtalk", "c1", "g1", 100, 50)).toBe(true);
    expect(registry.claimSetupHint("dingtalk", "c1", "g1", 120, 50)).toBe(false);
    expect(registry.claimSetupHint("dingtalk", "c1", "g1", 151, 50)).toBe(true);

    const installation = registry.bindGroup("c1", "g1", agent.agentId, null);
    const unbound = registry.unbindGroup(
      installation.installationId,
      installation.revision,
    );
    expect(unbound.enabled).toBe(false);
    expect(() =>
      registry.unbindGroup(installation.installationId, installation.revision),
    ).toThrow(RevisionConflictError);
  });

  test("deleteConnection clears connection-scoped rows and refuses while bound", () => {
    const registry = createRegistry();
    const { agent, connection } = createAgentAndConnection(registry);
    const enabled = registry.setConnectionEnabled(connection.connectionId, true, connection.revision);
    registry.discover({
      provider: "dingtalk",
      connectionId: connection.connectionId,
      conversationId: "g1",
      conversationKind: "group",
      displayName: "G",
      seenAt: 1,
    });
    registry.setChannelCursor(connection.connectionId, "scope-a", 7);
    const installation = registry.bindGroup(connection.connectionId, "g1", agent.agentId, null);
    expect(() => registry.deleteConnection(connection.connectionId, enabled.revision)).toThrow(/bound conversations/u);
    registry.unbindGroup(installation.installationId, installation.revision);
    registry.deleteConnection(connection.connectionId, enabled.revision);
    expect(registry.getConnection(connection.connectionId)).toBeNull();
    expect(registry.getDiscovered(connection.connectionId, "g1")).toBeNull();
    expect(registry.getChannelCursor(connection.connectionId, "scope-a")).toBeNull();
    expect(registry.listInstallations()).toEqual([]);
    expect(() => registry.deleteConnection(connection.connectionId, enabled.revision)).toThrow(/not found/u);
  });
});

test("deletion unbind uses CAS and records history while preserving other knowledge references", () => {
  const registry = createRegistry();
  const agent = registry.createAgent({ displayName: "Reader", modelId: "fixture:model", knowloomKbs: ["kb1", "kb2", "u:other/kb1"] });
  expect(() => registry.detachDeletedKnowledge(agent.agentId, agent.revision + 1, "kb1")).toThrow(RevisionConflictError);
  registry.detachDeletedKnowledge(agent.agentId, agent.revision, "kb1");
  expect(registry.getAgent(agent.agentId)?.knowloomKbs).toEqual(["kb2", "u:other/kb1"]);
  expect(registry.getAgent(agent.agentId)?.revision).toBe(agent.revision + 1);
  expect(registry.agentRevisionHistory(agent.agentId, 5)[0]?.definition.knowloomKbs).toEqual(["kb2", "u:other/kb1"]);
});

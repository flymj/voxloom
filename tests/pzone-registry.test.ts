import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AdminService } from "../src/admin/admin-service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import {
  channelConnectionIdentity,
  normalizePzoneBaseUrl,
  pzoneCursorScope,
  type ChannelConnection,
} from "../src/domain.ts";
import { inspectConnectionReadiness } from "../src/doctor.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { REGISTRY_SCHEMA_VERSION, Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const roots: string[] = [];
const closables: Array<{ close(): void }> = [];

afterEach(() => {
  for (const resource of closables.splice(0).reverse()) resource.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function pathsFixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-pzone-registry-"));
  roots.push(root);
  return resolvePaths(root);
}

function fixture() {
  const paths = pathsFixture();
  const registry = Registry.open(paths.registryDb);
  const credentials = CredentialStore.open(paths.credentialsFile);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  closables.push(registry, workspaces);
  const admin = new AdminService({ registry, credentials, workspaces });
  return { paths, registry, credentials, admin };
}

function createBot(registry: Registry, robotCode: string, clientId = "https://gateway.example") {
  return registry.createConnection({
    provider: "pzone",
    displayName: robotCode,
    clientId,
    robotCode,
    secretRef: `pzone/${robotCode.trim()}`,
    secretGeneration: 1,
  });
}

function configureBot(
  registry: Registry,
  current: ChannelConnection,
  patch: Partial<Parameters<Registry["configureConnection"]>[1]>,
) {
  return registry.configureConnection(current.connectionId, {
    defaultAgentId: current.defaultAgentId,
    streamingCardTemplateId: current.streamingCardTemplateId,
    streamingCardContentKey: current.streamingCardContentKey,
    ...patch,
  }, current.revision);
}

test("PZone URLs canonicalize host, port, path and trailing slash without accepting credentials", () => {
  expect(normalizePzoneBaseUrl(" HTTPS://Gateway.Example:443/api/../v1/// "))
    .toBe("https://gateway.example/v1");
  expect(normalizePzoneBaseUrl("http://Gateway.Example:80/"))
    .toBe("http://gateway.example");
  expect(normalizePzoneBaseUrl("https://gateway.example:8443/api/"))
    .toBe("https://gateway.example:8443/api");
  for (const input of [
    "not-a-url", "ftp://gateway.example", "https://user:private-token@gateway.example",
    "https://@gateway.example", "https://gateway.example?token=private-token",
    "https://gateway.example#private-token", "https://gateway.example?", "https://gateway.example#",
  ]) {
    expect(() => normalizePzoneBaseUrl(input))
      .toThrow("PZone base URL must be an HTTP(S) URL without userinfo, query, or fragment");
    try {
      normalizePzoneBaseUrl(input);
    } catch (error) {
      expect(String(error)).not.toContain("private-token");
    }
  }
});

test("connection identities retain non-PZone uniqueness and cursor tuples are unambiguous", () => {
  const bot = { provider: "pzone" as const, clientId: "https://GATEWAY.example:443/", robotCode: " helper " };
  expect(channelConnectionIdentity(bot)).toBe(channelConnectionIdentity({
    ...bot, clientId: "https://gateway.example", robotCode: "helper",
  }));
  expect(channelConnectionIdentity(bot)).not.toBe(channelConnectionIdentity({ ...bot, robotCode: "other" }));
  expect(channelConnectionIdentity({ ...bot, provider: "dingtalk" })).toBe(
    channelConnectionIdentity({ ...bot, provider: "feishu", robotCode: "different" }),
  );
  expect(channelConnectionIdentity(bot)).not.toBe(channelConnectionIdentity({ ...bot, provider: "dingtalk" }));
  expect(pzoneCursorScope(bot.clientId, bot.robotCode, "events"))
    .toBe(pzoneCursorScope("https://gateway.example", "helper", "events"));
  expect(pzoneCursorScope(bot.clientId, bot.robotCode, "events"))
    .not.toBe(pzoneCursorScope(bot.clientId, bot.robotCode, "feed"));
  expect(pzoneCursorScope("https://gateway.example/a", "b/c", "events"))
    .not.toBe(pzoneCursorScope("https://gateway.example/a/b", "c", "events"));
});

test("registry allows multiple bots per gateway but rejects canonical duplicate bot identities", () => {
  const { registry, paths } = fixture();
  const first = createBot(registry, " helper ", " HTTPS://Gateway.Example:443/ ");
  const second = createBot(registry, "other", "https://gateway.example///");
  expect(first).toMatchObject({
    clientId: "https://gateway.example", robotCode: "helper", streamingCardTemplateId: "pzone-stream",
  });
  expect(second.clientId).toBe(first.clientId);
  expect(() => createBot(registry, "helper", "https://gateway.example/"))
    .toThrow("PZone bot handle already exists for this gateway");
  expect(() => configureBot(registry, second, { robotCode: " helper " }))
    .toThrow("PZone bot handle already exists for this gateway");
  expect(registry.getConnection(second.connectionId)).toEqual(second);
  expect(createBot(registry, "helper", "https://other.example").robotCode).toBe("helper");
  expect(() => createBot(registry, "bad-url", "https://user:token@gateway.example"))
    .toThrow("PZone base URL");

  const ding = registry.createConnection({
    provider: "dingtalk", displayName: "IM", clientId: first.clientId,
    robotCode: "robot", secretRef: "dingtalk/im", secretGeneration: 1,
  });
  expect(() => registry.createConnection({
    provider: "feishu", displayName: "IM 2", clientId: ding.clientId,
    robotCode: "app", secretRef: "feishu/im", secretGeneration: 1,
  })).toThrow("Feishu App ID already exists");

  // Database indexes enforce the same identity boundaries, not only preflight.
  const raw = new Database(paths.registryDb, { strict: true });
  try {
    expect(() => raw.query("UPDATE connections SET robot_code=? WHERE connection_id=?")
      .run(first.robotCode, second.connectionId)).toThrow("UNIQUE constraint failed");
  } finally {
    raw.close();
  }
  const custom = configureBot(registry, first, { streamingCardTemplateId: "custom-presentation" });
  expect(custom.streamingCardTemplateId).toBe("custom-presentation");
  const cleared = configureBot(registry, custom, { streamingCardTemplateId: null });
  expect(cleared.streamingCardTemplateId).toBe("pzone-stream");
  expect(configureBot(registry, cleared, { streamingCardTemplateId: "  " }).streamingCardTemplateId)
    .toBe("pzone-stream");
});

test("admin checks bot identity before storing credentials and preserves cursor namespaces on rotation", () => {
  const { admin, registry, credentials, paths } = fixture();
  const first = admin.createChannel({
    provider: "pzone", displayName: "First", clientId: " HTTPS://Gateway.Example:443/ ",
    robotCode: " helper ", clientSecret: "original-private-token",
  });
  const second = admin.createChannel({
    provider: "pzone", displayName: "Second", clientId: "https://gateway.example",
    robotCode: "other", clientSecret: "second-private-token",
  });
  expect(first.streamingCardTemplateId).toBe("pzone-stream");
  const credentialFile = readFileSync(paths.credentialsFile, "utf8");
  expect(() => admin.createChannel({
    provider: "pzone", displayName: "Duplicate", clientId: "https://GATEWAY.example///",
    robotCode: " helper ", clientSecret: "duplicate-private-token",
  })).toThrow("PZone bot handle already exists for this gateway");
  expect(() => admin.createChannel({
    provider: "pzone", displayName: "Invalid", clientId: "https://gateway.example?token=private-token",
    robotCode: "third", clientSecret: "third-private-token",
  })).toThrow("PZone base URL");
  expect(() => admin.configureChannel({
    connectionId: second.connectionId, expectedRevision: second.revision,
    robotCode: "helper", clientSecret: "rejected-private-token",
    streamingCardTemplateId: null, streamingCardContentKey: "content", reactionEmoji: null,
  })).toThrow("PZone bot handle already exists for this gateway");
  expect(readFileSync(paths.credentialsFile, "utf8")).toBe(credentialFile);

  const scopes = ["events", "feed"] as const;
  for (const scope of scopes) {
    registry.setChannelCursor(first.connectionId, pzoneCursorScope(first.clientId, first.robotCode, scope), 42);
  }
  const rotated = admin.configureChannel({
    connectionId: first.connectionId, expectedRevision: first.revision,
    clientId: "https://GATEWAY.example:443///", robotCode: " helper ",
    clientSecret: "rotated-private-token", displayName: "Renamed",
    streamingCardTemplateId: null, streamingCardContentKey: "body", reactionEmoji: null,
  });
  expect(rotated.secretGeneration).toBe(2);
  expect(rotated.streamingCardTemplateId).toBe("pzone-stream");
  const stored = registry.getConnection(first.connectionId)!;
  expect(credentials.getDingTalkSecret(stored.secretRef).value).toBe("rotated-private-token");
  expect(JSON.stringify(rotated)).not.toContain("private-token");
  for (const scope of scopes) {
    expect(registry.getChannelCursor(rotated.connectionId, pzoneCursorScope(rotated.clientId, rotated.robotCode, scope)))
      .toBe(42);
  }
  const ordinary = configureBot(registry, stored, { displayName: "New display", streamingCardContentKey: "content" });
  for (const scope of scopes) {
    expect(registry.getChannelCursor(ordinary.connectionId, pzoneCursorScope(ordinary.clientId, ordinary.robotCode, scope)))
      .toBe(42);
  }
  const moved = configureBot(registry, ordinary, { clientId: " https://new-gateway.example/ " });
  const renamed = configureBot(registry, moved, { robotCode: " next-helper " });
  for (const connection of [moved, renamed]) {
    for (const scope of scopes) {
      expect(registry.getChannelCursor(connection.connectionId, pzoneCursorScope(connection.clientId, connection.robotCode, scope)) ?? 0)
        .toBe(0);
    }
  }
  for (const scope of scopes) {
    expect(registry.getChannelCursor(first.connectionId, pzoneCursorScope(first.clientId, first.robotCode, scope)))
      .toBe(42);
  }
});

function createV30(path: string): void {
  const db = new Database(path, { create: true, strict: true });
  db.exec(`
    CREATE TABLE schema_meta(singleton INTEGER PRIMARY KEY CHECK(singleton=1),version INTEGER NOT NULL);
    INSERT INTO schema_meta VALUES(1,30);
    CREATE TABLE connections(
      connection_id TEXT PRIMARY KEY,
      provider TEXT NOT NULL CHECK(provider IN ('dingtalk','feishu','workbench','pzone')),
      display_name TEXT NOT NULL,
      client_id TEXT NOT NULL UNIQUE,
      robot_code TEXT NOT NULL,
      secret_ref TEXT NOT NULL,
      secret_generation INTEGER NOT NULL,
      enabled INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      health TEXT NOT NULL DEFAULT 'stopped',
      health_detail TEXT NOT NULL DEFAULT '',
      default_agent_id TEXT,
      streaming_card_template_id TEXT,
      coding_card_template_id TEXT,
      streaming_card_content_key TEXT NOT NULL DEFAULT 'content',
      reaction_emotion_id TEXT,
      reaction_background_id TEXT,
      reaction_emoji TEXT,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO connections VALUES
      ('p1','pzone','First',' HTTPS://Gateway.Example:443/// ',' helper ','pzone/p1',7,1,9,'ready','healthy','agent1',NULL,'coding-custom','body','emotion','background',NULL,123),
      ('p2','pzone','Second','https://gateway.example',' other ','pzone/p2',3,0,8,'stopped','','agent2','custom-template',NULL,'content',NULL,NULL,'custom-reaction',124),
      ('p3','pzone','Third','https://other.example/','helper','pzone/p3',1,1,1,'stopped','',NULL,'  ',NULL,'content',NULL,NULL,NULL,125),
      ('d1','dingtalk','IM','im-client','im-robot','dingtalk/d1',4,1,6,'ready','detail',NULL,NULL,NULL,'content',NULL,NULL,NULL,126);
    CREATE TABLE channel_cursors(
      connection_id TEXT NOT NULL,scope TEXT NOT NULL,value INTEGER NOT NULL,updated_at INTEGER NOT NULL,
      PRIMARY KEY(connection_id,scope)
    );
    INSERT INTO channel_cursors VALUES
      ('p1','events',42,100),('p1','feed',13,101),('p2','events',9,102),
      ('p1','unrelated-scope',5,103),('d1','events',6,104);
  `);
  db.close();
}

test("v30 migration preserves configuration and moves PZone cursors to canonical bot namespaces", () => {
  const paths = pathsFixture();
  createV30(paths.registryDb);
  const before = new Database(paths.registryDb, { strict: true });
  const original = before.query("SELECT * FROM connections ORDER BY connection_id").all() as Array<Record<string, unknown>>;
  before.close();
  const registry = Registry.open(paths.registryDb);
  closables.push(registry);
  expect(registry.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
  const raw = new Database(paths.registryDb, { strict: true });
  try {
    for (const row of original) {
      const actual = raw.query("SELECT * FROM connections WHERE connection_id=?").get(String(row.connection_id));
      expect(actual).toEqual(row.provider === "pzone" ? {
        ...row,
        health_checked_at: 0,
        client_id: normalizePzoneBaseUrl(String(row.client_id)),
        robot_code: String(row.robot_code).trim(),
        streaming_card_template_id: typeof row.streaming_card_template_id === "string" && row.streaming_card_template_id.trim()
          ? row.streaming_card_template_id : "pzone-stream",
      } : { ...row, health_checked_at: 0 });
    }
    const cursors = raw.query("SELECT * FROM channel_cursors ORDER BY connection_id,scope").all();
    expect(cursors).toHaveLength(5);
    expect(cursors).toContainEqual({
      connection_id: "p1", scope: pzoneCursorScope("https://gateway.example", "helper", "events"), value: 42, updated_at: 100,
    });
  } finally {
    raw.close();
  }
  expect(registry.getChannelCursor("p1", pzoneCursorScope("https://gateway.example/", " helper ", "feed"))).toBe(13);
  expect(registry.getChannelCursor("p2", pzoneCursorScope("https://gateway.example", "other", "events"))).toBe(9);
  expect(registry.getChannelCursor("p1", "events")).toBeNull();
  expect(registry.getChannelCursor("p1", "feed")).toBeNull();
  expect(registry.getChannelCursor("p1", "unrelated-scope")).toBe(5);
  expect(registry.getChannelCursor("d1", "events")).toBe(6);
  expect(createBot(registry, "third", "https://gateway.example/").streamingCardTemplateId).toBe("pzone-stream");
  expect(() => createBot(registry, "helper", "https://gateway.example/"))
    .toThrow("PZone bot handle already exists for this gateway");
  const reopened = Registry.open(paths.registryDb);
  closables.push(reopened);
  expect(reopened.getChannelCursor("p1", pzoneCursorScope("https://gateway.example", "helper", "events"))).toBe(42);
});

test("v30 migration rolls back rather than discarding canonical duplicate bots", () => {
  const paths = pathsFixture();
  createV30(paths.registryDb);
  const raw = new Database(paths.registryDb, { strict: true });
  try {
    raw.query("UPDATE connections SET robot_code='helper' WHERE connection_id='p2'").run();
    expect(() => Registry.open(paths.registryDb)).toThrow("Duplicate PZone bot identity prevents registry migration");
    expect(raw.query("SELECT version FROM schema_meta").get()).toEqual({ version: 30 });
    expect(raw.query("SELECT client_id,streaming_card_template_id FROM connections WHERE connection_id='p1'").get())
      .toEqual({ client_id: " HTTPS://Gateway.Example:443/// ", streaming_card_template_id: null });
    expect(raw.query("SELECT value FROM channel_cursors WHERE connection_id='p1' AND scope='events'").get())
      .toEqual({ value: 42 });
    expect(raw.query("SELECT count(*) AS count FROM connections").get()).toEqual({ count: 4 });
  } finally {
    raw.close();
  }
});

test("doctor accepts multiple PZone bots without tenant templates and detects canonical duplicate bots", () => {
  const { admin, registry, credentials, paths } = fixture();
  const bots = ["helper", "other"].map((robotCode) => admin.createChannel({
    provider: "pzone", displayName: robotCode, clientId: "https://gateway.example",
    robotCode, clientSecret: "doctor-private-token",
  }));
  expect(inspectConnectionReadiness(registry, credentials)).toMatchObject({
    ok: true, enabledConnections: 2, duplicateClientIdCount: 0, issues: [],
  });
  const raw = new Database(paths.registryDb, { strict: true });
  try {
    // Legacy records may still carry null/blank templates; presentation is builtin.
    raw.exec("UPDATE connections SET streaming_card_template_id=NULL WHERE provider='pzone'");
    expect(inspectConnectionReadiness(registry, credentials).ok).toBe(true);
    raw.exec("UPDATE connections SET streaming_card_template_id='' WHERE provider='pzone'");
    expect(inspectConnectionReadiness(registry, credentials).ok).toBe(true);
    // Simulate externally written, noncanonical identity data for diagnostics.
    raw.query("UPDATE connections SET client_id=?,robot_code=? WHERE connection_id=?")
      .run("https://GATEWAY.example:443/", " helper ", bots[1]!.connectionId);
    const report = inspectConnectionReadiness(registry, credentials);
    expect(report).toMatchObject({ ok: false, duplicateClientIdCount: 1 });
    expect(report.issues).toContain("duplicate channel connection identities");
    expect(JSON.stringify(report)).not.toContain("gateway.example");
    expect(JSON.stringify(report)).not.toContain("doctor-private-token");
    raw.query("UPDATE connections SET client_id=? WHERE connection_id=?")
      .run("https://user:private-token@gateway.example", bots[1]!.connectionId);
    const invalid = inspectConnectionReadiness(registry, credentials);
    expect(invalid.ok).toBe(false);
    expect(invalid.issues.some((issue) => issue.includes("invalid PZone base URL"))).toBe(true);
    expect(JSON.stringify(invalid)).not.toContain("private-token");
  } finally {
    raw.close();
  }
});

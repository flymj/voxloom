import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ACCOUNT_SCHEMA, AccountStore } from "../src/accounts/store.ts";
import { AccountWorkerManager, type AccountWorkerSpawnOptions } from "../src/accounts/worker-manager.ts";
import * as tenant from "../src/accounts/tenant-layout.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readProvisionsStateRoot, readSharedProvisionsRoot, writeProvisionsStateRoot, writeSharedProvisionsRoot } from "../src/config/provisions.ts";
import { Registry } from "../src/storage/registry.ts";
import { ChatWorkerPool } from "../src/chat/worker-pool.ts";
import { PLATFORM_CHAT_OWNER_ID } from "../src/chat/model.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function fixture(notifyReady = true) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-chat-pool-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root, {});
  const db = new Database(":memory:"); db.exec(ACCOUNT_SCHEMA); cleanups.push(() => db.close());
  const accounts = new AccountStore(db), userId = crypto.randomUUID();
  db.query("INSERT INTO app_users VALUES(?,?,?,'unused',1,0,'console')").run(userId, "owner", "Owner");
  const layout = tenant.prepareAccountTenant(paths, userId);
  const owner = Registry.open(layout.paths.registryDb); cleanups.push(() => owner.close());
  const agent = owner.createAgent({
    displayName: "Public",
    modelId: "visible:model",
    pzoneAccess: "public",
    skills: [{ name: "visitor-guide", digest: "a".repeat(64) }],
  });
  const disabled = owner.createAgent({ displayName: "Disabled", instructions: "Owner private instructions", modelId: "private:model" });
  owner.setAgentEnabled(disabled.agentId, false, disabled.revision);
  owner.chatDatabase().exec("CREATE TABLE owner_private_history(secret TEXT)");
  owner.chatDatabase().query("INSERT INTO owner_private_history VALUES(?)").run("private owner history");
  mkdirSync(layout.paths.runtimeDataDir, { recursive: true });
  const models = {
    schema_version: "flyclaw.runtime.models.v1",
    providers: { visible: { label: "Visible", base_url: "https://model.example.test", credential_ref: "file:visible" },
      private: { label: "Private", base_url: "https://private.example.test", credential_ref: "file:private" } },
    catalog: { "visible:model": { id: "visible:model", provider: "visible", model: "selected", capabilities: ["text_generation"] },
      "private:model": { id: "private:model", provider: "private", model: "private" } },
    purposes: { privateAnalysis: "private:model" },
  };
  writeFileSync(join(layout.paths.runtimeDataDir, "runtime-models.json"), JSON.stringify(models));
  writeFileSync(join(layout.paths.runtimeDataDir, "runtime-credentials.json"), JSON.stringify({ visible: "selected-model-key", private: "owner-private-key" }));
  writeFileSync(join(layout.paths.runtimeDataDir, "private-session.json"), "private owner session");
  writeFileSync(layout.paths.credentialsFile, JSON.stringify({ schemaVersion: 1, values: { bot: { value: "private-bot-token", generation: 1 } } }));
  writeFileSync(join(layout.root, "integrations.json"), JSON.stringify({ qcaToken: "private-qca-token" }));
  writeFileSync(join(layout.root, "settings.json"), JSON.stringify({ schemaVersion: 1, knowloomMcpUrl: "http://127.0.0.1:8100/mcp", webAccessEnabled: true, maxConcurrentInbox: 3 }));
  const command = spyOn(tenant, "accountWorkerCommand").mockImplementation((value, kind) => ["fake-worker", value.root, kind]);
  cleanups.push(() => command.mockRestore());
  const starts: Array<{ options: AccountWorkerSpawnOptions; stopped: boolean }> = [];
  const pool = new ChatWorkerPool({ paths, accounts, spawn(options) {
    const exited = Promise.withResolvers<number>();
    const child = { options, stopped: false }; starts.push(child);
    if (notifyReady) queueMicrotask(() => options.ipc({ type: "ready", origin: `http://127.0.0.1:${46000 + starts.length}`, token: "a".repeat(32) }));
    return { pid: 123456789, exited: exited.promise, stderr: null,
      disconnect() { child.stopped = true; exited.resolve(0); }, kill() { child.stopped = true; exited.resolve(0); } };
  } });
  cleanups.push(() => pool.close());
  const oldSandbox = process.env.VOXLOOM_ACCOUNT_SANDBOX;
  process.env.VOXLOOM_ACCOUNT_SANDBOX = "1";
  cleanups.push(() => { if (oldSandbox === undefined) delete process.env.VOXLOOM_ACCOUNT_SANDBOX; else process.env.VOXLOOM_ACCOUNT_SANDBOX = oldSandbox; });
  const destination = resolvePaths(join(root, "chat-sandboxes", "users", userId), {});
  return { paths, layout, owner, agent, models, accounts, userId, pool, starts, destination, command };
}

test("chat workers use separate sandbox data and project only enabled local agents and selected model credentials", async () => {
  const f = fixture();
  const [first, replay] = await Promise.all([f.pool.ensure(f.userId), f.pool.ensure(f.userId)]);
  expect(first).toEqual(replay); expect(f.starts).toHaveLength(1);
  expect(f.starts[0]!.options.cwd).toBe(f.destination.root);
  expect(f.starts[0]!.options.env).toMatchObject({ VOXLOOM_ACCOUNT_ID: f.userId, VOXLOOM_CHAT_WORKER: "1" });
  expect(f.starts[0]!.options.env).not.toHaveProperty("VOXLOOM_QCA_PAT");
  const projected = Registry.open(f.destination.registryDb);
  try {
    expect(projected.listAgents().filter(agent => agent.enabled)).toEqual([f.agent]);
    expect(projected.count("inbox")).toBe(0); expect(projected.listInstallations()).toEqual([]);
    expect(projected.chatDatabase().query("SELECT name FROM sqlite_master WHERE name='owner_private_history'").get()).toBeNull();
  } finally { projected.close(); }
  const models = JSON.parse(readFileSync(join(f.destination.runtimeDataDir, "runtime-models.json"), "utf8"));
  expect(Object.keys(models.catalog)).toEqual(["visible:model"]);
  expect(Object.keys(models.providers)).toEqual(["visible"]);
  expect(JSON.parse(readFileSync(join(f.destination.runtimeDataDir, "runtime-credentials.json"), "utf8"))).toEqual({ visible: "selected-model-key" });
  expect(existsSync(join(f.destination.runtimeDataDir, "private-session.json"))).toBe(false);
  expect(existsSync(f.destination.credentialsFile)).toBe(false);
  expect(existsSync(join(f.destination.root, "integrations.json"))).toBe(false);
  expect(existsSync(join(f.destination.root, "provisions.json"))).toBe(false);
  expect(JSON.parse(readFileSync(join(f.destination.root, "settings.json"), "utf8"))).toMatchObject({ knowloomMcpUrl: "", webAccessEnabled: false, maxConcurrentInbox: 3 });
  expect(statSync(join(f.destination.runtimeDataDir, "runtime-credentials.json")).mode & 0o777).toBe(0o600);
});

test("chat workers project an Agent thinking effort into the sandbox revision", async () => {
  const f = fixture();
  f.owner.updateAgent(f.agent.agentId, f.agent.revision, { thinkingEffort: "high" });
  await f.pool.ensure(f.userId);
  const projected = Registry.open(f.destination.registryDb);
  try {
    expect(projected.getAgent(f.agent.agentId)?.thinkingEffort).toBe("high");
    expect(projected.getAgentRevision(f.agent.agentId, 2)?.thinkingEffort).toBe("high");
  } finally { projected.close(); }
});

test("chat workers read an unmigrated v41 Agent with the default effort", async () => {
  const f = fixture();
  f.owner.chatDatabase().exec(`ALTER TABLE agents DROP COLUMN thinking_effort;
    ALTER TABLE agent_revisions DROP COLUMN thinking_effort;
    UPDATE schema_meta SET version=41 WHERE singleton=1;`);
  await f.pool.ensure(f.userId);
  const projected = Registry.open(f.destination.registryDb);
  try {
    expect(projected.getAgent(f.agent.agentId)?.thinkingEffort).toBeNull();
  } finally { projected.close(); }
});

test("platform Agents run in an isolated chat worker with only published definitions and required model secrets", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-platform-chat-pool-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root, {});
  const platform = Registry.open(paths.registryDb);
  cleanups.push(() => platform.close());
  const accounts = platform.accounts();
  const publicAgent = platform.createAgent({ displayName: "Public", modelId: "visible:model", pzoneAccess: "public" });
  const registeredAgent = platform.createAgent({ displayName: "Registered", modelId: "visible:model", pzoneAccess: "registered" });
  platform.createAgent({ displayName: "Private", modelId: "private:model", pzoneAccess: "off" });
  const disabled = platform.createAgent({ displayName: "Disabled", modelId: "private:model", pzoneAccess: "public" });
  platform.setAgentEnabled(disabled.agentId, false, disabled.revision);
  platform.chatDatabase().exec("CREATE TABLE platform_private_history(secret TEXT)");
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1",
    providers: {
      visible: { label: "Visible", base_url: "https://model.example.test", credential_ref: "file:visible" },
      private: { label: "Private", base_url: "https://private.example.test", credential_ref: "file:private" },
    },
    catalog: {
      "visible:model": { id: "visible:model", provider: "visible", model: "selected", capabilities: ["text_generation"] },
      "private:model": { id: "private:model", provider: "private", model: "private" },
    },
  }));
  writeFileSync(join(paths.runtimeDataDir, "runtime-credentials.json"), JSON.stringify({ visible: "selected-key", private: "must-not-copy" }));
  writeFileSync(join(paths.runtimeDataDir, "private-session.json"), "must-not-copy");
  const command = spyOn(tenant, "accountWorkerCommand").mockImplementation((value, kind) => ["fake-worker", value.root, kind]);
  cleanups.push(() => command.mockRestore());
  const starts: Array<{ options: AccountWorkerSpawnOptions; stopped: boolean }> = [];
  const pool = new ChatWorkerPool({ paths, accounts, spawn(options) {
    const exited = Promise.withResolvers<number>();
    const child = { options, stopped: false }; starts.push(child);
    queueMicrotask(() => options.ipc({ type: "ready", origin: "http://127.0.0.1:47001", token: "a".repeat(32) }));
    return { pid: 123456789, exited: exited.promise, stderr: null,
      disconnect() { child.stopped = true; exited.resolve(0); }, kill() { child.stopped = true; exited.resolve(0); } };
  } });
  cleanups.push(() => pool.close());
  const destination = resolvePaths(join(root, "chat-sandboxes", "users", PLATFORM_CHAT_OWNER_ID), {});

  expect(accounts.listUsers()).toEqual([]);
  expect(await pool.ensure(PLATFORM_CHAT_OWNER_ID)).toEqual({ origin: "http://127.0.0.1:47001", token: "a".repeat(32) });
  expect(starts).toHaveLength(1);
  expect(starts[0]!.options.cwd).toBe(destination.root);
  expect(starts[0]!.options.env).toMatchObject({ VOXLOOM_ACCOUNT_ID: PLATFORM_CHAT_OWNER_ID, VOXLOOM_CHAT_WORKER: "1" });
  const projected = Registry.open(destination.registryDb);
  try {
    expect(projected.listAgents().filter(agent => agent.enabled).map(agent => agent.agentId).sort())
      .toEqual([publicAgent.agentId, registeredAgent.agentId].sort());
    expect(projected.getAgent(publicAgent.agentId)?.pzoneAccess).toBe("public");
    expect(projected.chatDatabase().query("SELECT name FROM sqlite_master WHERE name='platform_private_history'").get()).toBeNull();
  } finally { projected.close(); }
  const models = JSON.parse(readFileSync(join(destination.runtimeDataDir, "runtime-models.json"), "utf8"));
  expect(Object.keys(models.providers)).toEqual(["visible"]);
  expect(Object.keys(models.catalog)).toEqual(["visible:model"]);
  expect(JSON.parse(readFileSync(join(destination.runtimeDataDir, "runtime-credentials.json"), "utf8"))).toEqual({ visible: "selected-key" });
  expect(existsSync(join(destination.runtimeDataDir, "private-session.json"))).toBe(false);
  expect(existsSync(destination.credentialsFile)).toBe(false);
  expect(accounts.listUsers()).toEqual([]);
  platform.chatDatabase().query("UPDATE schema_meta SET version=40 WHERE singleton=1").run();
  expect((platform.chatDatabase().query("SELECT version FROM schema_meta WHERE singleton=1").get() as { version: number }).version).toBe(40);
  await pool.ensure(PLATFORM_CHAT_OWNER_ID);
  expect(starts).toHaveLength(1);
  const refreshed = Registry.open(destination.registryDb);
  try {
    expect(refreshed.getAgent(publicAgent.agentId)?.pzoneAccess).toBe("registered");
    expect(refreshed.getAgent(registeredAgent.agentId)).toBeNull();
    expect(refreshed.listAgents().some(agent => agent.displayName === "Private")).toBe(false);
  } finally { refreshed.close(); }
  await pool.reconcile();
  expect(starts[0]!.stopped).toBe(false);
  await expect(pool.ensure(crypto.randomUUID())).rejects.toThrow();
  platform.updateAgent(publicAgent.agentId, publicAgent.revision, { pzoneAccess: "off" });
  platform.createAgent({ displayName: "Broken public", modelId: "missing:model", pzoneAccess: "public" });
  await expect(pool.ensure(PLATFORM_CHAT_OWNER_ID)).rejects.toThrow("Published chat agent model is unavailable");
  const failed = Registry.open(destination.registryDb);
  try {
    expect(failed.getAgent(publicAgent.agentId)).toBeNull();
    expect(failed.chatDatabase().query("SELECT * FROM agent_revisions WHERE agent_id=?").all(publicAgent.agentId)).toEqual([]);
  } finally { failed.close(); }
  expect(JSON.parse(readFileSync(join(destination.runtimeDataDir, "runtime-credentials.json"), "utf8"))).toEqual({});
  const clearedModels = JSON.parse(readFileSync(join(destination.runtimeDataDir, "runtime-models.json"), "utf8"));
  expect(clearedModels.providers).toEqual({});
  expect(clearedModels.catalog).toEqual({});
});

test("virtual platform owner is accepted only by a chat-only worker manager", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-platform-chat-manager-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const db = new Database(":memory:"); db.exec(ACCOUNT_SCHEMA); cleanups.push(() => db.close());
  const paths = resolvePaths(root, {}), accounts = new AccountStore(db);
  const ordinary = new AccountWorkerManager({ paths, accounts, kind: "serve", spawn() { throw new Error("must not spawn"); } });
  cleanups.push(() => ordinary.close());
  await expect(ordinary.ensure(PLATFORM_CHAT_OWNER_ID)).rejects.toThrow("Account unavailable");
  const children: Array<{ stopped: boolean }> = [];
  const chatOnly = new AccountWorkerManager({ paths, accounts, kind: "serve", chatOnly: true, provisions: false, spawn(options) {
    const exited = Promise.withResolvers<number>();
    const child = { stopped: false }; children.push(child);
    queueMicrotask(() => options.ipc({ type: "ready", origin: "http://127.0.0.1:47002", token: "b".repeat(32) }));
    return { pid: 123456789, exited: exited.promise, stderr: null,
      disconnect() { child.stopped = true; exited.resolve(0); }, kill() { child.stopped = true; exited.resolve(0); } };
  } });
  cleanups.push(() => chatOnly.close());
  expect(await chatOnly.ensure(PLATFORM_CHAT_OWNER_ID)).toEqual({ origin: "http://127.0.0.1:47002", token: "b".repeat(32) });
  await chatOnly.reconcile();
  expect(children).toHaveLength(1);
  expect(children[0]!.stopped).toBe(false);
  expect(accounts.listUsers()).toEqual([]);
});

test("platform chat projection canonicalizes symlinked data and removes withdrawn definitions", async () => {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-platform-chat-alias-"));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const actual = join(base, "data"), alias = join(base, "alias");
  mkdirSync(actual);
  symlinkSync(actual, alias);
  const source = resolvePaths(actual, {});
  const platform = Registry.open(source.registryDb);
  cleanups.push(() => platform.close());
  const agent = platform.createAgent({ displayName: "Public", modelId: "visible:model", pzoneAccess: "public" });
  mkdirSync(source.runtimeDataDir);
  writeFileSync(join(source.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    providers: { visible: { label: "Visible", base_url: "https://model.example.test", credential_ref: "" } },
    catalog: { "visible:model": { id: "visible:model", provider: "visible", model: "chat" } },
  }));
  const starts: AccountWorkerSpawnOptions[] = [];
  const pool = new ChatWorkerPool({ paths: resolvePaths(alias, {}), accounts: platform.accounts(), spawn(options) {
    starts.push(options);
    const exited = Promise.withResolvers<number>();
    queueMicrotask(() => options.ipc({ type: "ready", origin: "http://127.0.0.1:47003", token: "c".repeat(32) }));
    return { pid: 123456789, exited: exited.promise, stderr: null,
      disconnect() { exited.resolve(0); }, kill() { exited.resolve(0); } };
  } });
  cleanups.push(() => pool.close());

  expect(await pool.ensure(PLATFORM_CHAT_OWNER_ID)).toEqual({ origin: "http://127.0.0.1:47003", token: "c".repeat(32) });
  expect(starts).toHaveLength(1);
  expect(starts[0]!.cwd).toBe(join(actual, "chat-sandboxes", "users", PLATFORM_CHAT_OWNER_ID));
  const projected = Registry.open(join(starts[0]!.cwd, "registry.sqlite"));
  try {
    expect(projected.getAgent(agent.agentId)?.pzoneAccess).toBe("public");
    projected.chatDatabase().exec("CREATE TABLE visitor_history(body TEXT); INSERT INTO visitor_history VALUES('retained')");
  }
  finally { projected.close(); }
  platform.updateAgent(agent.agentId, agent.revision, { pzoneAccess: "off" });
  await pool.ensure(PLATFORM_CHAT_OWNER_ID);
  const withdrawn = Registry.open(join(starts[0]!.cwd, "registry.sqlite"));
  try {
    expect(withdrawn.getAgent(agent.agentId)).toBeNull();
    expect(withdrawn.chatDatabase().query("SELECT * FROM agent_revisions WHERE agent_id=?").all(agent.agentId)).toEqual([]);
    expect(withdrawn.chatDatabase().query("SELECT body FROM visitor_history").all()).toEqual([{ body: "retained" }]);
  } finally { withdrawn.close(); }
});

test("access refresh keeps owner-only agents callable and does not delete worker history", async () => {
  const f = fixture(); await f.pool.ensure(f.userId);
  const projected = Registry.open(f.destination.registryDb);
  try {
    projected.chatDatabase().exec("CREATE TABLE visitor_history(body TEXT)");
    projected.chatDatabase().query("INSERT INTO visitor_history VALUES('visitor private message')").run();
    const revised = f.owner.updateAgent(f.agent.agentId, f.agent.revision, { instructions: "New instructions" });
    await f.pool.ensure(f.userId);
    expect(projected.getAgent(f.agent.agentId)).toEqual(revised);
    const ownerOnly = f.owner.updateAgent(revised.agentId, revised.revision, { pzoneAccess: "off" });
    await f.pool.ensure(f.userId);
    expect(projected.getAgent(revised.agentId)).toMatchObject({ enabled: true, pzoneAccess: "off" });
    f.owner.setAgentEnabled(ownerOnly.agentId, false, ownerOnly.revision);
    await f.pool.ensure(f.userId);
    expect(projected.getAgent(revised.agentId)).toMatchObject({ enabled: false, pzoneAccess: "off" });
    expect(projected.chatDatabase().query("SELECT * FROM visitor_history").all()).toEqual([{ body: "visitor private message" }]);
    expect(f.owner.chatDatabase().query("SELECT name FROM sqlite_master WHERE name='visitor_history'").get()).toBeNull();
  } finally { projected.close(); }
});

test("worker projection keeps pre-migration v40 public agents registered-only", async () => {
  const f = fixture();
  f.owner.chatDatabase().query("UPDATE schema_meta SET version=40 WHERE singleton=1").run();
  await f.pool.ensure(f.userId);
  const projected = Registry.open(f.destination.registryDb);
  try {
    expect(projected.getAgent(f.agent.agentId)?.pzoneAccess).toBe("registered");
  } finally { projected.close(); }
});

test("an incomplete owner-only draft does not block a configured published agent", async () => {
  const f = fixture();
  const draft = f.owner.createAgent({ displayName: "Draft", modelId: "missing:model" });
  await f.pool.ensure(f.userId);
  const projected = Registry.open(f.destination.registryDb);
  try {
    expect(projected.getAgent(f.agent.agentId)?.enabled).toBe(true);
    expect(projected.getAgent(draft.agentId)).toBeNull();
  } finally { projected.close(); }
});

test("chat projects only selected managed provider ownership, including runtime aliases", async () => {
  const f = fixture();
  f.models.providers.visible.base_url = "http://127.0.0.1:43111/p/platform-source";
  writeFileSync(join(f.layout.paths.runtimeDataDir, "runtime-models.json"), JSON.stringify(f.models));
  const provision = (providerId: string) => ({ providerId, label: providerId, apiFormat: "openai" as const, models: ["selected"] });
  writeSharedProvisionsRoot(f.layout.root, { schemaVersion: 1, revision: 5,
    providers: [provision("platform-source"), provision("private"), provision("collision")],
    channels: [{ key: "bot", displayName: "Bot", clientId: "bot-id", robotCode: "bot", clientSecret: "never-project-this" }],
  });
  writeProvisionsStateRoot(f.layout.root, { digest: "source", appliedAt: "now", errors: ["private diagnostic"],
    providers: { "platform-source": { digest: "source", models: ["selected"], runtimeProviderId: "visible" },
      private: { digest: "private", models: ["selected"] } },
    channels: { bot: { digest: "bot", connectionId: "private-connection", retired: false } },
  });
  await f.pool.ensure(f.userId);
  expect(readSharedProvisionsRoot(f.destination.root).providers.map(provider => provider.providerId)).toEqual(["platform-source"]);
  expect(readSharedProvisionsRoot(f.destination.root).channels).toEqual([]);
  expect(Object.keys(readProvisionsStateRoot(f.destination.root)!.providers)).toEqual(["platform-source"]);
  expect(readProvisionsStateRoot(f.destination.root)!.providers["platform-source"]?.runtimeProviderId).toBe("visible");
  expect(readProvisionsStateRoot(f.destination.root)!.channels).toEqual({});
  expect(readProvisionsStateRoot(f.destination.root)!.errors).toEqual([]);
  const projectedText = readFileSync(join(f.destination.root, "provisions.json"), "utf8") + readFileSync(join(f.destination.root, "provisions-state.json"), "utf8");
  for (const excluded of ["never-project-this", "private", "collision", "bot-id"]) expect(projectedText).not.toContain(excluded);
  writeProvisionsStateRoot(f.layout.root, { digest: "source", appliedAt: "now", errors: [], providers: {}, channels: {} });
  await f.pool.ensure(f.userId);
  expect(f.starts).toHaveLength(2); expect(f.starts[0]!.stopped).toBe(true);
  expect(readSharedProvisionsRoot(f.destination.root).providers).toEqual([]);
  expect(readProvisionsStateRoot(f.destination.root)).toBeNull();
});

test("chat refuses symlinked managed ownership metadata", async () => {
  const f = fixture();
  symlinkSync(f.layout.paths.credentialsFile, join(f.layout.root, "provisions.json"));
  await expect(f.pool.ensure(f.userId)).rejects.toThrow("Unsafe chat projection path");
  expect(f.starts).toHaveLength(0);
});

test("model credential rotation restarts only the separate chat worker and preserves its durable data", async () => {
  const f = fixture(); await f.pool.ensure(f.userId);
  writeFileSync(join(f.destination.root, "visitor-marker.txt"), "retained");
  writeFileSync(join(f.layout.paths.runtimeDataDir, "runtime-credentials.json"), JSON.stringify({ visible: "rotated-key", private: "owner-private-key" }));
  await Promise.all([f.pool.ensure(f.userId), f.pool.ensure(f.userId)]);
  expect(f.starts).toHaveLength(2); expect(f.starts[0]!.stopped).toBe(true);
  expect(readFileSync(join(f.destination.root, "visitor-marker.txt"), "utf8")).toBe("retained");
  expect(JSON.parse(readFileSync(join(f.destination.runtimeDataDir, "runtime-credentials.json"), "utf8"))).toEqual({ visible: "rotated-key" });
});

test("unrelated model secrets never restart or enter a chat worker, while missing selected credentials stop it", async () => {
  const f = fixture(); await f.pool.ensure(f.userId);
  writeFileSync(join(f.layout.paths.runtimeDataDir, "runtime-credentials.json"), JSON.stringify({ visible: "selected-model-key", private: "unrelated-rotation" }));
  await f.pool.ensure(f.userId);
  expect(f.starts).toHaveLength(1);
  expect(readFileSync(join(f.destination.runtimeDataDir, "runtime-credentials.json"), "utf8")).not.toContain("unrelated");
  writeFileSync(join(f.layout.paths.runtimeDataDir, "runtime-credentials.json"), JSON.stringify({ private: "private-only" }));
  await expect(f.pool.ensure(f.userId)).rejects.toThrow();
  expect(f.starts[0]!.stopped).toBe(true); expect(f.starts).toHaveLength(1);
});

test("chat starts through the ordinary worker command with OS sandboxing explicitly disabled", async () => {
  const f = fixture(); process.env.VOXLOOM_ACCOUNT_SANDBOX = "0";
  // Exercise the actual command selection; only process spawning is replaced.
  f.command.mockRestore();
  const worker = await f.pool.ensure(f.userId);
  expect(worker).toEqual({ origin: "http://127.0.0.1:46001", token: "a".repeat(32) });
  expect(f.starts).toHaveLength(1);
  expect(f.starts[0]!.options.cmd[0]).toBe(process.execPath);
  expect(f.starts[0]!.options.cmd.slice(-5)).toEqual(["--data-dir", f.destination.root, "account-worker", "--kind", "serve"]);
  expect(f.starts[0]!.options.cwd).toBe(f.destination.root);
  expect(f.starts[0]!.options.env).toMatchObject({ VOXLOOM_ACCOUNT_ID: f.userId, VOXLOOM_CHAT_WORKER: "1" });
  const projected = Registry.open(f.destination.registryDb);
  try {
    expect(projected.listAgents().filter(agent => agent.enabled)).toEqual([f.agent]);
    expect(projected.chatDatabase().query("SELECT name FROM sqlite_master WHERE name='owner_private_history'").get()).toBeNull();
  } finally { projected.close(); }
  expect(existsSync(join(f.destination.runtimeDataDir, "private-session.json"))).toBe(false);
  expect(existsSync(join(f.destination.root, "integrations.json"))).toBe(false);
  expect(await f.pool.ensure(f.userId)).toEqual(worker);
  expect(f.starts).toHaveLength(1);
});

test("disabled owners stop their chat worker and cannot be started again", async () => {
  const f = fixture(); await f.pool.ensure(f.userId);
  f.accounts.setUserEnabled(f.userId, false); await f.pool.reconcile();
  expect(f.starts[0]!.stopped).toBe(true);
  await expect(f.pool.ensure(f.userId)).rejects.toThrow();
  expect(f.starts).toHaveLength(1);
});

test("closing the chat pool cancels pending readiness and refuses subsequent admission", async () => {
  const f = fixture(false);
  const pending = f.pool.ensure(f.userId);
  const closing = f.pool.close();
  await expect(pending).rejects.toThrow();
  await closing;
  expect(f.starts[0]!.stopped).toBe(true);
  await expect(f.pool.ensure(f.userId)).rejects.toThrow();
});

test("symlinked source credentials and destination runtime directories fail closed", async () => {
  const f = fixture();
  rmSync(join(f.layout.paths.runtimeDataDir, "runtime-credentials.json"));
  symlinkSync(f.layout.paths.credentialsFile, join(f.layout.paths.runtimeDataDir, "runtime-credentials.json"));
  await expect(f.pool.ensure(f.userId)).rejects.toThrow(); expect(f.starts).toEqual([]);
  rmSync(join(f.layout.paths.runtimeDataDir, "runtime-credentials.json"));
  writeFileSync(join(f.layout.paths.runtimeDataDir, "runtime-credentials.json"), JSON.stringify({ visible: "model-key" }));
  mkdirSync(f.destination.root, { recursive: true });
  symlinkSync(f.layout.paths.runtimeDataDir, f.destination.runtimeDataDir);
  await expect(f.pool.ensure(f.userId)).rejects.toThrow(); expect(f.starts).toEqual([]);
});

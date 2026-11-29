import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdminService } from "../src/admin/admin-service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsStateRoot, writeSharedProvisionsRoot } from "../src/config/provisions.ts";
import { executeTenantAgentTool } from "../src/mcp/inbound/agent-writes.ts";
import { MCP_TOOLS, type McpPrincipal, type ToolOutcome } from "../src/mcp/inbound/tools.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const principal: McpPrincipal = { userId: "alice", displayName: "Alice" };
const request = { name: "Helper", model: "test:model", idempotencyKey: "create-1" };
const unknownCode = "idempotency_reconciliation_required";

function fixture(legacy?: { response: unknown; createdAt: number }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-mcp-idempotency-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  if (legacy !== undefined) {
    const db = new Database(paths.registryDb, { create: true });
    db.exec(`CREATE TABLE mcp_tool_idempotency (
      principal TEXT NOT NULL, tool TEXT NOT NULL, idem_key TEXT NOT NULL,
      response_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(response_json)),
      created_at INTEGER NOT NULL, PRIMARY KEY (principal, tool, idem_key)
    )`);
    db.query("INSERT INTO mcp_tool_idempotency VALUES(?,?,?,?,?)")
      .run(principal.userId, "create_agent", request.idempotencyKey, JSON.stringify(legacy.response), legacy.createdAt);
    db.close();
  }
  let catalog: () => Promise<Record<string, unknown>> = async () => ({
    catalog: {
      "shared:first": { provider: "shared", model: "first" },
      "shared:second": { provider: "shared", model: "second" },
    },
  });
  const open = () => {
    const registry = Registry.open(paths.registryDb);
    let closed = false;
    const close = () => { if (!closed) { registry.close(); closed = true; } };
    cleanups.push(close);
    const accounts = registry.accounts();
    const admin = new AdminService({
      registry, paths, ownerAccountId: principal.userId,
      workspaces: new WorkspaceManager(paths.workspacesDir), credentials: CredentialStore.open(paths.credentialsFile),
      runtimeConfig: async () => ({ config: await catalog() }),
    });
    const deps = { admin, accounts, ownerAccountId: principal.userId, provisionsRoot: root };
    const call = (args: Record<string, unknown>, caller = principal, tool = "create_agent") => executeTenantAgentTool(tool, args, caller, deps);
    return { registry, db: registry.chatDatabase(), accounts, admin, call, close };
  };
  const setDefault = (model: "first" | "second") => {
    writeSharedProvisionsRoot(root, {
      schemaVersion: 1, revision: model === "first" ? 1 : 2, channels: [], knowledge: [],
      defaultModel: { providerId: "shared", model },
      providers: [{ providerId: "shared", label: "Shared", apiFormat: "openai", models: ["first", "second"] }],
    });
    writeProvisionsStateRoot(root, {
      digest: "fixture", appliedAt: "fixture", errors: [], channels: {},
      providers: { shared: { digest: "fixture", models: ["first", "second"], runtimeProviderId: "shared", modelIds: { first: "shared:first", second: "shared:second" } } },
    });
  };
  return { ...open(), open, paths, setDefault, setCatalog: (load: typeof catalog) => { catalog = load; } };
}

function payload(result: ToolOutcome): Record<string, unknown> {
  expect(result.isError).toBe(false);
  return result.payload as Record<string, unknown>;
}
function errorCode(result: ToolOutcome): unknown {
  expect(result.isError).toBe(true);
  return (result.payload as Record<string, unknown>).code;
}
function records(db: Database) {
  return db.query("SELECT * FROM mcp_tool_idempotency ORDER BY idem_key").all() as Array<{
    principal: string; tool: string; idem_key: string; request_digest: string | null; response_json: string; created_at: number;
  }>;
}
function expectOneAgent(f: ReturnType<typeof fixture>, result: ToolOutcome) {
  const saved = payload(result);
  expect(f.registry.listAgents().map(agent => agent.agentId)).toEqual([saved.agentId as string]);
  expect(records(f.db)).toHaveLength(1);
  expect(JSON.parse(records(f.db)[0]!.response_json)).toEqual(saved);
  expect(records(f.db)[0]!.request_digest).toMatch(/^[a-f0-9]{64}$/u);
}

test("create_agent schema and validation require an explicit idempotencyKey", async () => {
  const f = fixture();
  expect(errorCode(await f.call({ name: "Missing key", model: "test:model" }))).toBe("invalid_arguments");
  expect(MCP_TOOLS.find(tool => tool.name === "create_agent")!.inputSchema.required).toContain("idempotencyKey");
  expect(f.registry.count("agents")).toBe(0);
  expect(records(f.db)).toEqual([]);
});

test("same canonical content replays exactly one persisted Agent", async () => {
  const f = fixture();
  const first = await f.call({ ...request, instructions: "Be precise.", access: "off", a2aPublished: false });
  const replay = await f.call({ a2aPublished: false, access: "off", instructions: "Be precise.", idempotencyKey: request.idempotencyKey, model: request.model, name: request.name });
  expect(replay).toEqual(first);
  expectOneAgent(f, first);
});

test("legacy nested configuration replays the v1 digest of equivalent flat options", async () => {
  const f = fixture();
  const limits = { maxConcurrentTasks: 2 };
  const first = await f.call({
    ...request,
    discloseCodePaths: false,
    configuration: { discloseCodePaths: true, limits },
  });
  const digest = createHash("sha256").update(JSON.stringify({
    version: 1, name: request.name, model: request.model, instructions: null, access: null, a2aPublished: null,
    configuration: { limits, discloseCodePaths: false },
  })).digest("hex");
  expect(records(f.db)[0]!.request_digest).toBe(digest);
  expect(await f.call({ ...request, discloseCodePaths: false, limits })).toEqual(first);
  expectOneAgent(f, first);
});

test.each([
  { name: "Different" }, { model: "test:other" }, { instructions: "Different" },
  { access: "public" }, { a2aPublished: true },
])("same key with different request selection conflicts: %j", async change => {
  const f = fixture();
  const first = await f.call(request);
  expect(errorCode(await f.call({ ...request, ...change }))).toBe("idempotency_conflict");
  expectOneAgent(f, first);
});

test("overlapping same-key creates through separate Registry connections do not double-write", async () => {
  const f = fixture();
  const other = f.open();
  const results = await Promise.all([f.call(request), other.call(request)]);
  expect(results[1]).toEqual(results[0]!);
  expectOneAgent(f, results[0]!);
  expect(other.registry.count("agents")).toBe(1);
});

test.each(["ABORT", "IGNORE"])("receipt persistence %s rolls back the Agent and claim, then retry creates one", async failure => {
  const f = fixture();
  f.db.exec(`CREATE TRIGGER fail_receipt BEFORE UPDATE OF response_json ON mcp_tool_idempotency
    WHEN NEW.response_json <> '{}' BEGIN SELECT RAISE(${failure}${failure === "ABORT" ? ", 'receipt unavailable'" : ""}); END`);
  const failed = await f.call(request);
  expect(f.registry.count("agents")).toBe(0);
  expect(f.db.query("SELECT COUNT(*) AS n FROM agent_revisions").get()).toEqual({ n: 0 });
  expect(records(f.db)).toEqual([]);
  expect(errorCode(failed)).toBe("internal_error");
  f.db.exec("DROP TRIGGER fail_receipt");
  const retried = await f.call(request);
  expectOneAgent(f, retried);
  expect(await f.call(request)).toEqual(retried);
});

test("closing and reopening the tenant database replays the stored receipt", async () => {
  const f = fixture();
  const first = await f.call(request);
  payload(first);
  f.close();
  const restarted = f.open();
  expect(await restarted.call(request)).toEqual(first);
  expect(restarted.registry.count("agents")).toBe(1);
  expect(records(restarted.db)[0]!.request_digest).toMatch(/^[a-f0-9]{64}$/u);
});

test.each([6 * 60_000, 31 * 86_400_000])("completed receipts survive %i ms and unrelated claims", async age => {
  const f = fixture();
  const first = await f.call(request);
  payload(first);
  f.db.query("UPDATE mcp_tool_idempotency SET created_at=?").run(Date.now() - age);
  // Claiming any other key used to globally delete receipts older than 30 days.
  expect(f.accounts.claimMcpIdempotency("other", "create_agent", "unrelated")).toBe(true);
  expect(await f.call(request)).toEqual(first);
  expect(f.registry.count("agents")).toBe(1);
  expect(records(f.db)).toHaveLength(2);
});

for (const response of [{}, { agentId: "old-agent", name: "private old content", modelId: "test:old" }]) {
  test.each([6 * 60_000, 31 * 86_400_000])(`legacy ${Object.keys(response).length === 0 ? "empty claim" : "completed receipt"} is preserved and requires reconciliation after %i ms`, async age => {
    const createdAt = Date.now() - age;
    const f = fixture({ response, createdAt });
    const existing = f.admin.createAgent({ displayName: "Existing side effect", modelId: "test:model" });
    const before = records(f.db)[0]!;
    // Different contents must not expose an unverified historical success either.
    const first = await f.call(request);
    expect(errorCode(first)).toBe(unknownCode);
    expect(await f.call({ ...request, name: "Another request" })).toEqual(first);
    expect(JSON.stringify(first)).not.toContain("private old content");
    expect(f.accounts.claimMcpIdempotency("other", "create_agent", "unrelated")).toBe(true);
    expect(f.accounts.claimMcpIdempotency(principal.userId, "create_agent", request.idempotencyKey)).toBe(false);
    expect(await f.call(request)).toEqual(first);
    expect(f.registry.listAgents().map(agent => agent.agentId)).toEqual([existing.agentId]);
    expect(records(f.db).find(row => row.idem_key === request.idempotencyKey)).toEqual({ ...before, request_digest: null });
    f.close();
    const restarted = f.open();
    expect(await restarted.call(request)).toEqual(first);
    expect(records(restarted.db)).toHaveLength(2);
  });
}

test("a digest-bearing hollow receipt with an existing Agent is never reclaimed", async () => {
  const f = fixture();
  const first = await f.call(request);
  payload(first);
  f.db.query("UPDATE mcp_tool_idempotency SET response_json='{}', created_at=?").run(Date.now() - 31 * 86_400_000);
  expect(errorCode(await f.call(request))).toBe(unknownCode);
  expect(f.registry.count("agents")).toBe(1);
  expect(records(f.db)).toHaveLength(1);
  expect(records(f.db)[0]!.response_json).toBe("{}");
});

test("replay freezes the originally selected default even when defaults change or catalog fails", async () => {
  const f = fixture();
  f.setDefault("first");
  const args = { name: request.name, idempotencyKey: request.idempotencyKey };
  const first = await f.call(args);
  expect(payload(first)).toMatchObject({ modelId: "platform:default", effectiveModelId: "shared:first", modelSource: "platform_default" });
  f.setDefault("second");
  expect(await f.call(args)).toEqual(first);
  expect(errorCode(await f.call({ ...args, model: "shared:first" }))).toBe("idempotency_conflict");
  f.setCatalog(async () => { throw new Error("catalog offline"); });
  expect(await f.call(args)).toEqual(first);
  expectOneAgent(f, first);
});

test("idempotency is rechecked after async default resolution, even if that resolution fails", async () => {
  const f = fixture();
  f.setDefault("first");
  let entered!: () => void;
  const resolving = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  f.setCatalog(async () => { entered(); await waiting; throw new Error("catalog went away"); });
  const args = { name: request.name, idempotencyKey: request.idempotencyKey };
  const pending = f.call(args);
  await resolving;
  // A separate invocation wins while the first one is awaiting its catalog.
  f.setCatalog(async () => ({ catalog: { "shared:first": { provider: "shared", model: "first" } } }));
  const winner = await f.open().call(args);
  release();
  expect(payload(winner)).toMatchObject({ modelId: "platform:default", effectiveModelId: "shared:first" });
  expect(await pending).toEqual(winner);
  expectOneAgent(f, winner);
});

test("unavailable default creates neither Agent nor claim, so a later retry can succeed", async () => {
  const f = fixture();
  const args = { name: request.name, idempotencyKey: request.idempotencyKey };
  expect(errorCode(await f.call(args))).toBe("default_model_unavailable");
  expect(f.registry.count("agents")).toBe(0);
  expect(records(f.db)).toEqual([]);
  f.setDefault("first");
  expectOneAgent(f, await f.call(args));
});

test.each([
  { caller: { userId: "bobby", displayName: "Bob" }, code: "forbidden" },
  { caller: { ...principal, anonymous: true as const }, code: "auth_required" },
  { caller: { userId: "", displayName: "anonymous" }, code: "auth_required" },
])("tenant writer rejects mismatched or anonymous principal: %j", async ({ caller, code }) => {
  const f = fixture();
  expect(errorCode(await f.call(request, caller))).toBe(code);
  expect(f.registry.count("agents")).toBe(0);
  expect(records(f.db)).toEqual([]);
  const agent = f.admin.createAgent({ displayName: "Owner", modelId: "test:model" });
  const ref = `${principal.userId}/${agent.agentId}`;
  expect(errorCode(await f.call({ ref, expectedRevision: 1, enabled: false }, caller, "update_agent"))).toBe(code);
  expect(errorCode(await f.call({ ref, expectedRevision: 1 }, caller, "delete_agent"))).toBe(code);
  expect(f.registry.getAgent(agent.agentId)).toEqual(agent);
});

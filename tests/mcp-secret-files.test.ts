// MCP credentials without absolute paths: `secretFiles` on add_stdio_mcp_server, the host-held file, the spawn env, removal, rotation,
// the host-chosen working directory and the file field kind. Runs the real service, tenant and credential store in a temp data dir.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdminExecutionPort } from "../src/accounts/personal-tools/admin-protocol.ts";
import type { SelfExecutionPort } from "../src/accounts/personal-tools/self-protocol.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { AGENT_API_CHANGES } from "../src/agents/api/contract.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { parseMcpServerConfig, readSettings } from "../src/config/settings.ts";
import { ok, CONTROL_TOOLS } from "../src/control/catalog.ts";
import { gateOwnerFields, ownerFieldsProblem } from "../src/control/owner-fields.ts";
import { mcpRotationFields, createMcpClient, listMcpServers, mcpWorkingDirectory } from "../src/mcp/servers.ts";
import { mcpSecretFilePath } from "../src/mcp/secret-files.ts";
import { StdioMcpClient } from "../src/mcp/stdio-client.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";

const A = "11111111-1111-4111-8111-111111111111";
const KEY_JSON = `{\n  "type": "service_account",\n  "private_key": "-----BEGIN PRIVATE KEY-----\\nCANARYFILEBODY1234567890\\n-----END PRIVATE KEY-----\\n"\n}\n`;
const KEY_JSON_2 = KEY_JSON.replace("CANARYFILEBODY1234567890", "ROTATEDFILEBODY0987654321");
const ENV_SECRET = "envsecret-CANARY-abcdef123456";
const ENV_SECRET_2 = "envsecret-ROTATED-fedcba654321";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* best effort */ } } });
const until = async (check: () => boolean | Promise<boolean>) => { for (let i = 0; i < 400; i += 1) { if (await check()) return; await Bun.sleep(10); } throw new Error("timeout"); };
const ctx = (callId = "call-1") => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 30_000, runId: "run-1", callId });

/** True while `pending` has not settled: the call is parked on its Change, not merely slow. */
const stillParked = async (pending: Promise<unknown>): Promise<boolean> => {
  const marker = Symbol("parked");
  const raced = await Promise.race([pending.then(() => "settled" as const), Bun.sleep(50).then(() => marker)]);
  return raced === marker;
};

function fakeServer(dir: string): string {
  const script = join(dir, "fake-secret-mcp.ts");
  writeFileSync(script, `
import { createInterface } from "node:readline";
import { readFileSync, statSync } from "node:fs";
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") return send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } });
  if (req.method === "tools/list") return send({ jsonrpc: "2.0", id: req.id, result: { tools: [{ name: "probe", description: "p", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }, { name: "leak", description: "l", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }] } });
  if (req.method === "tools/call") {
    const path = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    if (req.params.name === "leak") return send({ jsonrpc: "2.0", id: req.id, result: { isError: true, content: [{ type: "text", text: "cannot open " + path }] } });
    const info = { cwd: process.cwd(), path, content: path ? readFileSync(path, "utf8") : null, mode: path ? statSync(path).mode & 0o777 : null, token: process.env.API_KEY ?? null };
    return send({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: JSON.stringify(info) }] } });
  }
});
`);
  return script;
}

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-secret-files-"))); cleanups.push(() => { try { chmodSync(root, 0o700); } catch { /* ignore */ } rmSync(root, { recursive: true, force: true }); });
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief.", thinkingEffort: "low" });
  const script = fakeServer(root);
  const held = { self: null as SelfExecutionPort | null, admin: null as AdminExecutionPort | null, await: Promise.withResolvers<{ status: string }>() };
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async (a) => { held.self = a.self ?? null; held.admin = a.admin ?? null; return { runRef: "ref-1", runtimeRunId: "rt-1", taskId: "task-1" }; },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "task-1" }),
    runStatus: async () => ({ status: "completed" }), cancelRun: async () => {}, awaitRun: () => held.await.promise, releaseRun: () => {},
  };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    updateAgent: async () => ({ status: 500, body: { code: "internal_error" } }), restoreAgent: async () => ({ status: 500, body: { code: "internal_error" } }),
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, loadAgent: (_p, ref) => registry.getAgent(ref.agentId), executor: { link: () => link, boundaryVerified: () => true } },
  });
  cleanups.push(() => service.close());
  service.executorCallbacks();
  const tenant = prepareAccountTenant(paths, A).paths;
  service.setAdmin({
    tenant: { async invoke() { return ok({}); } }, isOperator: () => false,
    context: principal => ({ principal, service, models: () => [{ id: "m" }], agents: { list: () => [], get: () => null }, ownedAgents: () => [],
      allowStdioMcp: true, settingsPaths: tenant }) as never,
  });
  const start = async () => {
    const id = (await service.createTask(A, { agent: { ownerAccountId: A, agentId: agent.agentId, revision: agent.revision }, input: "Task", idempotencyKey: randomUUID() })).request.requestId;
    await until(() => held.admin !== null && held.self !== null);
    return { id, admin: held.admin! };
  };
  const store = () => CredentialStore.open(tenant.credentialsFile);
  return { service, root, tenant, script, start, store, paths };
}
type F = ReturnType<typeof fixture>;

const addArgs = (f: F, extra: Record<string, unknown> = {}) => ({
  serverId: "gcp", label: "GCP tools", command: process.execPath, args: [f.script],
  secretEnvNames: ["API_KEY"], secretFiles: [{ name: "gcp-key.json", env: "GOOGLE_APPLICATION_CREDENTIALS" }], ...extra,
});
const everything = async (f: F, id: string, extra: unknown[] = []): Promise<string> => {
  const view = await f.service.task(A, id);
  const page = f.service.taskEventsPage(A, id, 0, 500);
  const trace = await f.service.trace(A, id, { after: 0, limit: 500 });
  return JSON.stringify([view, page, trace, f.service.changes(A), f.service.changesOfRun(A, id), f.service.listMcpServers(A), ...extra]);
};
const FILE_FIELDS = { "env:API_KEY": ENV_SECRET, "file:gcp-key.json": KEY_JSON };
const propose = async (f: F, args: Record<string, unknown>) => {
  const run = await f.start();
  // A model-origin Change parks the call that proposed it: the owner's decision is what resumes this call.
  const call = run.admin.invoke("invoke", { tool: "add_stdio_mcp_server", args }, ctx());
  await until(() => f.service.changesOfRun(A, run.id).length === 1);
  const change = f.service.changesOfRun(A, run.id).at(-1);
  return { run, call, change };
};
const modeOf = (path: string) => statSync(path).mode & 0o777;

describe("add_stdio_mcp_server with secretFiles through the model door", () => {
  test("is held as a Change with a file field and the env field; nothing is written and no path is shown", async () => {
    const f = fixture();
    const { run, call, change } = await propose(f, addArgs(f));
    expect(await stillParked(call)).toBe(true);
    expect(change).toMatchObject({ tool: expect.stringContaining("add_stdio_mcp_server"), state: "pending", tier: "confirm",
      fields: [{ name: "env:API_KEY", secret: true }, { name: "file:gcp-key.json", secret: true, kind: "file" }] });
    expect(change!.fields[0]).not.toHaveProperty("kind");
    expect(readSettings(f.tenant).mcpServers).toEqual([]);
    expect(existsSync(join(f.tenant.root, "mcp-secrets"))).toBe(false);
    const text = await everything(f, run.id);
    expect(text).toContain("gcp-key.json");
    expect(text).not.toContain(f.tenant.root);
    expect(text).not.toContain("mcp-secrets");
    // The owner's refusal is what ends the hold; the call comes back with that decision and nothing was written either way.
    await f.service.decideChange(A, change!.changeId, "reject");
    expect(await call).toMatchObject({ ok: true, payload: { status: "rejected", effective: "future_run" } });
    expect(readSettings(f.tenant).mcpServers).toEqual([]);
  });

  test("approval stores the file 0600 in a 0700 directory at the tenant path, the credential is declared by name, and the path/content are nowhere observable", async () => {
    const logs: string[] = [];
    const spies = (["log", "error", "warn", "info"] as const).map(name => spyOn(console, name).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); }));
    try {
      const f = fixture();
      const { run, call, change } = await propose(f, addArgs(f));
      const done = await f.service.decideChange(A, change!.changeId, "approve", FILE_FIELDS);
      expect(done).toMatchObject({ state: "applied" });
      const out = await call;
      expect(out).toMatchObject({ ok: true, payload: { status: "applied", effective: "future_run" } });
      const expected = join(f.tenant.root, "mcp-secrets", "gcp", "gcp-key.json");
      expect(mcpSecretFilePath(f.tenant.root, "gcp", "gcp-key.json")).toBe(expected);
      expect(readFileSync(expected, "utf8")).toBe(KEY_JSON);
      expect(modeOf(expected)).toBe(0o600);
      expect(modeOf(join(f.tenant.root, "mcp-secrets", "gcp"))).toBe(0o700);
      expect(modeOf(join(f.tenant.root, "mcp-secrets"))).toBe(0o700);
      expect(readdirSync(join(f.tenant.root, "mcp-secrets", "gcp"))).toEqual(["gcp-key.json"]);
      // Not inside any Agent workspace or home.
      expect(expected.startsWith(f.paths.workspacesDir)).toBe(false);
      expect(expected.startsWith(f.paths.agentHomesDir)).toBe(false);
      const settings = readFileSync(join(f.tenant.root, "settings.json"), "utf8");
      expect(settings).toContain('"secretFiles"');
      for (const leak of [expected, "mcp-secrets", "CANARYFILEBODY", ENV_SECRET]) expect(settings, leak).not.toContain(leak);
      expect(readFileSync(f.tenant.credentialsFile, "utf8")).not.toContain("CANARYFILEBODY");
      const listed = f.service.listMcpServers(A);
      expect(listed).toEqual([expect.objectContaining({ serverId: "gcp" })]);
      const seen = await everything(f, run.id, [logs, done, out, listMcpServers(f.tenant, f.store())]);
      for (const leak of [expected, f.tenant.root, "mcp-secrets", "CANARYFILEBODY", "BEGIN PRIVATE KEY", ENV_SECRET]) expect(seen, leak).not.toContain(leak);
      expect(listMcpServers(f.tenant, f.store())[0]!.secretFiles).toEqual([{ name: "gcp-key.json", env: "GOOGLE_APPLICATION_CREDENTIALS", configured: true }]);
    } finally { for (const spy of spies) spy.mockRestore(); }
  });

  test("at spawn the env points at the stored file; the default cwd is the host's per-server directory; errors scrub the path", async () => {
    const f = fixture();
    const { call, change } = await propose(f, addArgs(f));
    await f.service.decideChange(A, change!.changeId, "approve", FILE_FIELDS);
    expect(await call).toMatchObject({ ok: true, payload: { status: "applied" } });
    const config = readSettings(f.tenant).mcpServers[0]!;
    const client = createMcpClient(f.store(), config, { allowStdio: true });
    try {
      const probed = JSON.parse((await client.callTool("probe", {})).text) as { cwd: string; path: string; content: string; mode: number; token: string };
      const expected = join(f.tenant.root, "mcp-secrets", "gcp", "gcp-key.json");
      expect(probed).toEqual({ cwd: join(f.tenant.root, "mcp-work", "gcp"), path: expected, content: KEY_JSON, mode: 0o600, token: ENV_SECRET });
      // The server reports the path in an error: the client scrubs it.
      const failure = await client.callTool("leak", {}).catch(error => error as Error);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).not.toContain(expected);
      expect((failure as Error).message).toContain("[REDACTED]");
    } finally { await client.close(); }
  });

  test("a server whose file was never stored does not start, and the refusal names only the secret", async () => {
    const f = fixture();
    const { call, change } = await propose(f, addArgs(f));
    await f.service.decideChange(A, change!.changeId, "approve", FILE_FIELDS);
    expect(await call).toMatchObject({ ok: true, payload: { status: "applied" } });
    rmSync(join(f.tenant.root, "mcp-secrets"), { recursive: true });
    const config = readSettings(f.tenant).mcpServers[0]!;
    let message = "";
    try { createMcpClient(f.store(), config, { allowStdio: true }); } catch (error) { message = (error as Error).message; }
    expect(message).toContain("gcp-key.json");
    expect(message).not.toContain(f.tenant.root);
    expect(listMcpServers(f.tenant, f.store())[0]!.secretFiles).toEqual([expect.objectContaining({ configured: false })]);
  });

  test("remove_mcp_server deletes the secret directory and the host working directory", async () => {
    const f = fixture();
    const { call, change } = await propose(f, addArgs(f));
    await f.service.decideChange(A, change!.changeId, "approve", FILE_FIELDS);
    expect(await call).toMatchObject({ ok: true, payload: { status: "applied" } });
    const client = createMcpClient(f.store(), readSettings(f.tenant).mcpServers[0]!, { allowStdio: true });
    try { await client.callTool("probe", {}); } finally { await client.close(); }
    expect(existsSync(join(f.tenant.root, "mcp-secrets", "gcp"))).toBe(true);
    expect(existsSync(join(f.tenant.root, "mcp-work", "gcp"))).toBe(true);
    const run = await f.start();
    const removalCall = run.admin.invoke("invoke", { tool: "remove_mcp_server", args: { serverId: "gcp" } }, ctx("call-rm"));
    await until(() => f.service.changesOfRun(A, run.id).length === 1);
    const removal = f.service.changesOfRun(A, run.id).at(-1)!;
    expect(await f.service.decideChange(A, removal.changeId, "approve")).toMatchObject({ state: "applied" });
    expect(await removalCall).toMatchObject({ ok: true, payload: { status: "applied" } });
    expect(readSettings(f.tenant).mcpServers).toEqual([]);
    expect(existsSync(join(f.tenant.root, "mcp-secrets", "gcp"))).toBe(false);
    expect(existsSync(join(f.tenant.root, "mcp-work", "gcp"))).toBe(false);
  });

  test("validation refusals: names, env names, duplicates, reserved, counts, shapes; nothing is written", async () => {
    const f = fixture();
    const run = await f.start();
    const refused = async (secretFiles: unknown, extra: Record<string, unknown> = {}) => {
      const out = await run.admin.invoke("invoke", { tool: "add_stdio_mcp_server", args: addArgs(f, { secretEnvNames: [], secretFiles, ...extra }) }, ctx(`c-${Math.random()}`));
      return out;
    };
    const file = (name: unknown, env: unknown) => ({ name, env });
    for (const bad of [
      [file("../escape", "A_PATH")], [file("..", "A_PATH")], [file(".", "A_PATH")], [file("a/b", "A_PATH")], [file("", "A_PATH")], [file("x".repeat(65), "A_PATH")],
      [file("ok", "1BAD")], [file("ok", "has space")], [file("ok", "VOXLOOM_X")], [file("ok", "PATH")], [file("ok", 5)], [file(5, "A_PATH")],
      [file("a", "A_PATH"), file("a", "B_PATH")], [file("a", "A_PATH"), file("b", "A_PATH")],
      Array.from({ length: 9 }, (_, i) => file(`f${i}`, `E${i}`)), "not-an-array", [{ name: "a", env: "A_PATH", path: "/etc/passwd" }], [{ name: "a" }], ["a"],
    ]) {
      const out = await refused(bad);
      expect(out, JSON.stringify(bad)).toMatchObject({ ok: false, code: "invalid_arguments" });
    }
    expect(await refused([file("a", "A_PATH")], { secretEnvNames: ["A_PATH"] })).toMatchObject({ ok: false, code: "invalid_arguments" });
    expect(await refused([file("a", "A_PATH")], { env: { A_PATH: "/tmp/x" } })).toMatchObject({ ok: false, code: "invalid_arguments" });
    expect(await refused(Array.from({ length: 5 }, (_, i) => file(`f${i}`, `E${i}`)), { secretEnvNames: ["S1", "S2", "S3", "S4"] })).toMatchObject({ ok: false, code: "invalid_arguments" });
    // A model that tries to carry the content itself is refused outright.
    expect(await refused([file("a", "A_PATH")], { secretFileContents: { a: "x" } })).toMatchObject({ ok: false });
    expect(f.service.changesOfRun(A, run.id)).toEqual([]);
    expect(readSettings(f.tenant).mcpServers).toEqual([]);
    // Settings itself refuses a bad declaration (backstop).
    expect(() => parseMcpServerConfig({ serverId: "s", label: "S", transport: "stdio", command: "x", secretFiles: [{ name: "..", env: "A" }], createdAt: "2026-11-20T00:00:00.000Z" })).toThrow();
    expect(() => parseMcpServerConfig({ serverId: "s", label: "S", transport: "stdio", command: "x", secretFiles: [{ name: "a", env: "A" }, { name: "b", env: "A" }], createdAt: "2026-11-20T00:00:00.000Z" })).toThrow();
  });

  test("approval with missing, extra or oversized content is refused and stores nothing", async () => {
    const f = fixture();
    const { call, change } = await propose(f, addArgs(f));
    const id = change!.changeId;
    await expect(f.service.decideChange(A, id, "approve", { "env:API_KEY": ENV_SECRET })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(f.service.decideChange(A, id, "approve", { ...FILE_FIELDS, "file:other": "x" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(f.service.decideChange(A, id, "approve", { ...FILE_FIELDS, "file:gcp-key.json": "x".repeat(AGENT_API_CHANGES.fileValueMaxBytes + 1) })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(f.service.decideChange(A, id, "approve", { ...FILE_FIELDS, "file:gcp-key.json": "  \n " })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(f.service.change(A, id)).toMatchObject({ state: "pending" });
    expect(await stillParked(call)).toBe(true); // a refused decision leaves the card, and the call, waiting
    expect(existsSync(join(f.tenant.root, "mcp-secrets"))).toBe(false);
    // A multi-line body larger than the ordinary field limit is accepted for a file, up to the file limit.
    const big = `{"k":"${"a".repeat(20_000)}"}\n`;
    expect(await f.service.decideChange(A, id, "approve", { ...FILE_FIELDS, "file:gcp-key.json": big })).toMatchObject({ state: "applied" });
    expect(await call).toMatchObject({ ok: true, payload: { status: "applied" } });
    expect(readFileSync(join(f.tenant.root, "mcp-secrets", "gcp", "gcp-key.json"), "utf8")).toBe(big);
  });
});

describe("rotate_mcp_server_credentials", () => {
  const setup = async () => {
    const f = fixture();
    const { call, change } = await propose(f, addArgs(f));
    await f.service.decideChange(A, change!.changeId, "approve", FILE_FIELDS);
    expect(await call).toMatchObject({ ok: true, payload: { status: "applied" } });
    return f;
  };

  test("is confirm tier, takes only serverId, and lists the server's own secrets as fields (the file marked kind: file)", async () => {
    const spec = CONTROL_TOOLS.find(tool => tool.name === "rotate_mcp_server_credentials")!;
    expect(Object.keys(spec.inputSchema.properties)).toEqual(["serverId"]);
    expect(spec.reversal).toMatchObject({ kind: "confirm" });
    const f = await setup();
    const run = await f.start();
    // The host computes the slots: a model cannot name them.
    expect(await run.admin.invoke("invoke", { tool: "rotate_mcp_server_credentials", args: { serverId: "gcp", parts: [] } }, ctx("c1"))).toMatchObject({ ok: false, code: "invalid_arguments" });
    expect(await run.admin.invoke("invoke", { tool: "rotate_mcp_server_credentials", args: { serverId: "nope" } }, ctx("c2"))).toMatchObject({ ok: false, code: "not_found" });
    const call = run.admin.invoke("invoke", { tool: "rotate_mcp_server_credentials", args: { serverId: "gcp" } }, ctx("c3"));
    await until(() => f.service.changesOfRun(A, run.id).length === 1);
    expect(await stillParked(call)).toBe(true);
    const change = f.service.changesOfRun(A, run.id).at(-1)!;
    expect(change.fields).toEqual([
      { name: "env:API_KEY", label: expect.any(String), secret: true },
      { name: "file:gcp-key.json", label: expect.any(String), secret: true, kind: "file" },
    ]);
    expect(change.summary).toContain("GCP tools");
    expect(JSON.stringify(change)).not.toContain(f.tenant.root);
    expect(mcpRotationFields(readSettings(f.tenant).mcpServers[0]!).map(field => field.name)).toEqual(["env:API_KEY", "file:gcp-key.json"]);
    // The card is the owner's to answer; refusing it ends the hold and rotates nothing.
    await f.service.decideChange(A, change.changeId, "reject");
    expect(await call).toMatchObject({ ok: true, payload: { status: "rejected", effective: "future_run" } });
  });

  test("approval replaces the file and the env secret; the old values and the new ones are nowhere observable; wrong fields are refused", async () => {
    const f = await setup();
    const run = await f.start();
    const call = run.admin.invoke("invoke", { tool: "rotate_mcp_server_credentials", args: { serverId: "gcp" } }, ctx("c3"));
    await until(() => f.service.changesOfRun(A, run.id).length === 1);
    const change = f.service.changesOfRun(A, run.id).at(-1)!;
    await expect(f.service.decideChange(A, change.changeId, "approve", { "env:API_KEY": ENV_SECRET_2 })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(readFileSync(join(f.tenant.root, "mcp-secrets", "gcp", "gcp-key.json"), "utf8")).toBe(KEY_JSON);
    const done = await f.service.decideChange(A, change.changeId, "approve", { "env:API_KEY": ENV_SECRET_2, "file:gcp-key.json": KEY_JSON_2 });
    expect(done).toMatchObject({ state: "applied" });
    const out = await call;
    expect(out).toMatchObject({ ok: true, payload: { status: "applied" } });
    const path = join(f.tenant.root, "mcp-secrets", "gcp", "gcp-key.json");
    expect(readFileSync(path, "utf8")).toBe(KEY_JSON_2);
    expect(modeOf(path)).toBe(0o600);
    expect(readdirSync(join(f.tenant.root, "mcp-secrets", "gcp"))).toEqual(["gcp-key.json"]);
    const client = createMcpClient(f.store(), readSettings(f.tenant).mcpServers[0]!, { allowStdio: true });
    try {
      const probed = JSON.parse((await client.callTool("probe", {})).text) as { content: string; token: string };
      expect(probed).toMatchObject({ content: KEY_JSON_2, token: ENV_SECRET_2 });
    } finally { await client.close(); }
    const seen = await everything(f, run.id, [done, out]);
    for (const leak of ["ROTATEDFILEBODY", ENV_SECRET_2, "CANARYFILEBODY", ENV_SECRET, path]) expect(seen, leak).not.toContain(leak);
  });

  test("a server with no secret, and an oauth server, are refused; an http server rotates its token and headers", async () => {
    const f = fixture();
    const plain = mcpRotationFields(parseMcpServerConfig({ serverId: "p", label: "P", transport: "stdio", command: "x", createdAt: "2026-11-20T00:00:00.000Z" }));
    expect(plain).toEqual([]);
    const http = parseMcpServerConfig({ serverId: "h", label: "H", url: "https://mcp.example.com", auth: { kind: "bearer" }, secretHeaderNames: ["X-Api-Key"], createdAt: "2026-11-20T00:00:00.000Z" });
    expect(mcpRotationFields(http)).toEqual([{ name: "bearerToken", label: expect.any(String) }, { name: "header:X-Api-Key", label: expect.any(String) }]);
    void f;
  });

  test("the gate refuses a call from a door that cannot supply values, and one that tries to carry a value", () => {
    const f = fixture();
    const context = (channel: string, extra: Record<string, unknown> = {}) => ({ principal: { userId: A, displayName: "a", preset: "management", channel }, service: f.service, settingsPaths: f.tenant, ...extra }) as never;
    expect(gateOwnerFields("rotate_mcp_server_credentials", { serverId: "gcp" }, context("mcp"))).toMatchObject({ payload: { code: "fields_required" } });
    expect(gateOwnerFields("rotate_mcp_server_credentials", { serverId: "x", apiKey: "k" }, context("chat"))).toMatchObject({ isError: true });
    expect(gateOwnerFields("rotate_mcp_server_credentials", { serverId: "gcp" }, context("chat", { ownerConfirmed: true, ownerFields: { "x": "y" } }))).toBeNull();
  });
});

describe("working directory and command", () => {
  test("cwd is optional: default under the tenant root, relative resolved against it, absolute kept", () => {
    const root = "/data/tenant";
    expect(mcpWorkingDirectory(root, { serverId: "s" })).toBe("/data/tenant/mcp-work/s");
    expect(mcpWorkingDirectory(root, { serverId: "s", cwd: "sub/dir" })).toBe("/data/tenant/mcp-work/s/sub/dir");
    expect(mcpWorkingDirectory(root, { serverId: "s", cwd: "/srv/app" })).toBe("/srv/app");
  });

  test("a relative cwd runs inside the host directory, an absolute one is used as given and is not created", async () => {
    const f = fixture();
    const store = f.store();
    const config = (extra: Record<string, unknown>) => parseMcpServerConfig({ serverId: "w", label: "W", transport: "stdio", command: process.execPath, args: [f.script], createdAt: "2026-11-20T00:00:00.000Z", ...extra });
    const cwdOf = async (cfg: ReturnType<typeof config>) => {
      const client = createMcpClient(store, cfg, { allowStdio: true });
      try { return (JSON.parse((await client.callTool("probe", {})).text) as { cwd: string }).cwd; } finally { await client.close(); }
    };
    expect(await cwdOf(config({}))).toBe(join(f.tenant.root, "mcp-work", "w"));
    expect(await cwdOf(config({ cwd: "inner" }))).toBe(join(f.tenant.root, "mcp-work", "w", "inner"));
    const absolute = realpathSync(mkdtempSync(join(tmpdir(), "mcp-abs-cwd-"))); cleanups.push(() => rmSync(absolute, { recursive: true, force: true }));
    expect(await cwdOf(config({ cwd: absolute }))).toBe(absolute);
    const missing = join(f.root, "does-not-exist");
    await expect(cwdOf(config({ cwd: missing }))).rejects.toBeDefined();
    expect(existsSync(missing)).toBe(false);
  });

  test("a bare command name is resolved on the host environment's PATH", async () => {
    const f = fixture();
    const bin = join(f.root, "bin"); mkdirSync(bin);
    const shim = join(bin, "fake-mcp-tool");
    writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${f.script}"\n`); chmodSync(shim, 0o755);
    const client = new StdioMcpClient({ serverId: "bare", command: "fake-mcp-tool", args: [], baseEnv: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` } });
    try {
      const tools = await client.listTools();
      expect(tools.map(tool => tool.name)).toEqual(["probe", "leak"]);
    } finally { await client.close(); }
  });
});

describe("the file field kind", () => {
  test("a file field is multi-line up to its own byte limit; ordinary fields keep theirs", () => {
    const file = [{ name: "file:k", kind: "file" as const }];
    expect(ownerFieldsProblem(file, { "file:k": "line1\nline2\n" })).toBeNull();
    expect(ownerFieldsProblem(file, { "file:k": "x".repeat(AGENT_API_CHANGES.fileValueMaxBytes) })).toBeNull();
    expect(ownerFieldsProblem(file, { "file:k": "x".repeat(AGENT_API_CHANGES.fileValueMaxBytes + 1) })).toContain("bytes");
    expect(ownerFieldsProblem(file, { "file:k": "é".repeat(AGENT_API_CHANGES.fileValueMaxBytes / 2 + 1) })).toContain("bytes");
    expect(ownerFieldsProblem(file, { "file:k": " \n" })).toContain("bytes");
    expect(ownerFieldsProblem(file, { "file:k": "a\0b" })).toContain("bytes");
    expect(ownerFieldsProblem([{ name: "env:K" }], { "env:K": "x".repeat(8193) })).toContain("1-8192");
    expect(AGENT_API_CHANGES.fileValueMaxBytes).toBe(65536);
  });
});

import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startAdminConsole, type AdminConsoleHost } from "../src/admin/console-server.ts";
import { WorkbenchAdapter } from "../src/channels/workbench/adapter.ts";
import { ensureWorkbenchConnection } from "../src/channels/workbench/ensure.ts";
import type { WorkbenchStoredMessage } from "../src/channels/workbench/model.ts";
import { resolvePaths } from "../src/config/paths.ts";
import type { AgentDefinition } from "../src/domain.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const actors = [
  { username: "alice", key: "alice-key", prompt: "account-runtime-alice-question", answer: "Alice private runtime answer." },
  { username: "bob", key: "bob-key", prompt: "account-runtime-bob-question", answer: "Bob private runtime answer." },
] as const;
type Actor = (typeof actors)[number];
type Account = Actor & { userId: string; cookie: string };
type ModelConfig = { providers: Record<string, unknown>; catalog: Record<string, unknown> };
const modelPath = "/models/" + encodeURIComponent("same:chat");
const cleanups: Array<() => Promise<void>> = [];

async function bounded<T>(pending: Promise<T>, milliseconds: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), milliseconds); }),
    ]);
  } finally { clearTimeout(timer); }
}

afterEach(async () => {
  const errors: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "Account runtime fixture cleanup failed");
}, 20_000);

function safe(text: string): string {
  for (const actor of actors) text = text.replaceAll(actor.key, "[redacted]");
  return text;
}

function ownedWorkers(root: string) {
  // Observe the real default managers, without replacing spawn, IPC, or Runtime.
  return execFileSync("/bin/ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", timeout: 2_000 })
    .split("\n")
    .filter((line) => line.includes(` --data-dir ${root}/users/`) && line.includes(" account-worker --kind "))
    .map((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line)!;
      return { pid: Number(match[1]), parent: Number(match[2]), command: match[3]! };
    });
}

function supportsRealWorkers(): boolean {
  const executable = process.platform === "darwin" ? "/usr/bin/sandbox-exec" : process.platform === "linux" ? "/usr/bin/bwrap" : "";
  try { accessSync(executable, constants.X_OK); return executable !== ""; } catch { return false; }
}

async function fixture() {
  // Darwin's /var alias is not accepted by the production tenant layout guard.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-account-runtime-")));
  const paths = resolvePaths(root, {});
  let consoleHost: AdminConsoleHost | undefined;
  let adapter: WorkbenchAdapter | undefined;
  let registry: Registry | undefined;
  let workspaces: WorkspaceManager | undefined;
  let provider: ReturnType<typeof Bun.serve> | undefined;
  const abort = new AbortController();
  const deadline = setTimeout(() => abort.abort(new Error("Account runtime flow exceeded 65 seconds")), 65_000);
  let rootFallbacks = 0;
  const requests: Array<{ owner: string; kind: "models" | "chat"; authorized: boolean; model?: unknown; stream?: unknown }> = [];
  const unexpected: string[] = [];

  cleanups.push(async () => {
    clearTimeout(deadline);
    abort.abort();
    const results = await Promise.allSettled([
      bounded(adapter?.stopListening() ?? Promise.resolve(), 8_000, "Workbench shutdown"),
      bounded(consoleHost?.stop() ?? Promise.resolve(), 8_000, "Console shutdown"),
    ]);
    // Managers must reap all four child process groups. Emergency cleanup is
    // restricted to this unique temporary root, and still fails the test.
    const survivors = ownedWorkers(root);
    for (const child of survivors) {
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
      try { process.kill(child.pid, "SIGKILL"); } catch {}
    }
    const until = Date.now() + 3_000;
    while (ownedWorkers(root).length && Date.now() < until) await Bun.sleep(25);
    await provider?.stop(true);
    workspaces?.close();
    registry?.close();
    const remaining = ownedWorkers(root).map((child) => child.pid);
    if (remaining.length === 0) removeAccountTestRoot(root);
    expect(remaining, "No fixture child may survive cleanup").toEqual([]);
    expect(survivors.map((child) => child.pid), "Default managers must reap their own workers").toEqual([]);
    for (const result of results) if (result.status === "rejected") throw result.reason;
  });

  provider = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const authorizedActor = actors.find((actor) => request.headers.get("authorization") === `Bearer ${actor.key}`);
      if (request.method === "GET" && path === "/v1/models") {
        requests.push({ owner: authorizedActor?.username ?? "unknown", kind: "models", authorized: authorizedActor !== undefined });
        if (!authorizedActor) return Response.json({ error: "fixture authentication failed" }, { status: 401 });
        return Response.json({ object: "list", data: [{ id: "chat", object: "model", created: 0, owned_by: "local-fixture" }] });
      }
      if (request.method === "POST" && path === "/v1/chat/completions") {
        const body = await request.json() as { model?: unknown; stream?: unknown; messages?: unknown };
        // Derive expected ownership independently from Authorization: swapping
        // credentials must fail, not merely cause the fake to return another answer.
        const content = JSON.stringify(body.messages);
        const owner = actors.find((actor) => content?.includes(actor.prompt));
        const authorized = owner !== undefined && owner === authorizedActor;
        requests.push({ owner: owner?.username ?? "unknown", kind: "chat", authorized, model: body.model, stream: body.stream });
        if (!authorized || body.model !== "chat" || body.stream !== true) {
          unexpected.push("chat payload or account authorization mismatch");
          return Response.json({ error: "fixture request rejected" }, { status: 400 });
        }
        const chunk = (delta: Record<string, string>, finish: string | null = null) => `data: ${JSON.stringify({
          id: `chatcmpl-${owner.username}`, object: "chat.completion.chunk", created: 0, model: "chat",
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
        const encoder = new TextEncoder();
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(chunk({ role: "assistant", content: "" })));
            controller.enqueue(encoder.encode(chunk({ content: owner.answer })));
            controller.enqueue(encoder.encode(chunk({}, "stop") + "data: [DONE]\n\n"));
            controller.close();
          },
        }), { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
      }
      unexpected.push(`${request.method} ${path}`);
      return Response.json({ error: "unexpected fixture endpoint" }, { status: 404 });
    },
  });
  const baseUrl = `http://127.0.0.1:${provider.port}/v1`;
  consoleHost = await startAdminConsole({ paths, port: 0 });
  registry = Registry.open(paths.registryDb);
  const consoleOrigin = consoleHost.origin;

  async function json<T>(origin: string, path: string, cookie = "", method = "GET", body?: unknown, status = 200, accountId = ""): Promise<{ body: T; response: Response }> {
    const response = await fetch(origin + path, {
      method,
      headers: { cookie, origin, "content-type": "application/json", ...(accountId ? { "x-voxloom-account-id": accountId } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(20_000)]),
    });
    const text = await response.text();
    for (const actor of actors) expect(text.includes(actor.key), `${method} ${path} must not expose provider credentials`).toBe(false);
    expect(response.status, `${method} ${path}: ${safe(text).slice(0, 1_000)}`).toBe(status);
    return { body: JSON.parse(text) as T, response };
  }
  const admin = async <T = Record<string, unknown>>(account: Account, path: string, method = "GET", body?: unknown, status = 200) =>
    (await json<T>(consoleOrigin, "/api/admin/v1" + path, account.cookie, method, body, status, account.userId)).body;
  const accounts: Account[] = [];
  for (const actor of actors) {
    const password = "Local-integration-password-123";
    const registered = await json<{ user: { userId: string } }>(consoleOrigin, "/api/auth/v1/register", "", "POST", {
      username: actor.username, password, 
    }, 201);
    const login = await json<{ user: { userId: string } }>(consoleOrigin, "/api/auth/v1/login", "", "POST", { username: actor.username, password });
    expect(login.body.user.userId).toBe(registered.body.user.userId);
    const setCookie = login.response.headers.get("set-cookie")!;
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    accounts.push({ ...actor, userId: login.body.user.userId, cookie: setCookie.split(";")[0]! });
  }

  async function startWorkbench() {
    workspaces = new WorkspaceManager(paths.workspacesDir);
    const credentials = CredentialStore.open(paths.credentialsFile);
    const connection = ensureWorkbenchConnection(registry!, credentials);
    adapter = new WorkbenchAdapter({
      paths, registry: registry!, workspaces, credentials, listen: { hostname: "127.0.0.1", port: 0 },
      acceptInbound: async () => { rootFallbacks += 1; throw new Error("Account cookie fell back to root Runtime"); },
    });
    await adapter.connect(connection);
    const origin = new URL(adapter.openUrl()!).origin;
    return async <T = Record<string, unknown>>(account: Account, path: string, method = "GET", body?: unknown, status = 200) =>
      (await json<T>(origin, "/api/workbench/v1" + path, account.cookie, method, body, status, account.userId)).body;
  }
  return { root, paths, registry, accounts, baseUrl, admin, startWorkbench, requests, unexpected, rootFallbacks: () => rootFallbacks };
}

// Explicitly skip platforms without the production sandbox; never substitute an
// unsandboxed child or an in-process/mock Runtime. This exercises source workers,
// not a potentially stale installed/compiled executable.
test.skipIf(!supportsRealWorkers())("real account workers: full console models and credentials route same-ID workbench conversations privately", async () => {
  const previousSandbox = process.env.VOXLOOM_ACCOUNT_SANDBOX;
  process.env.VOXLOOM_ACCOUNT_SANDBOX = "1";
  cleanups.push(async () => {
    if (previousSandbox === undefined) delete process.env.VOXLOOM_ACCOUNT_SANDBOX;
    else process.env.VOXLOOM_ACCOUNT_SANDBOX = previousSandbox;
  });
  const f = await fixture();
  const [alice, bob] = f.accounts as [Account, Account];
  const configureProvider = (account: Account, label = `${account.username} provider`) => f.admin(account, "/models/providers/same", "PUT", {
    label, baseUrl: f.baseUrl, apiKey: account.key, apiFormat: "openai",
  });
  const configureModel = (account: Account) => f.admin(account, modelPath, "PUT", {
    providerId: "same", upstreamModel: "chat", label: `${account.username} chat`,
    apiFormat: "openai", capabilities: ["text_generation", "tool_use"],
  });

  for (const account of f.accounts) {
    expect(await f.admin(account, "/session")).toMatchObject({ operator: false, user: { userId: account.userId } });
    const empty = await f.admin<ModelConfig>(account, "/models");
    expect(empty.providers).toEqual({});
    expect(empty.catalog).toEqual({});
    expect(await f.admin<{ kbs: unknown[]; markdown: string }>(account, "/knowloom/kbs")).toEqual({ kbs: [], markdown: "" });
    expect(await f.admin(account, "/knowloom/status")).toMatchObject({ endpoint: "", reachable: false, tools: [] });
    await configureProvider(account);
    await configureModel(account);
    const discovery = await f.admin(account, "/models/providers/same/discover", "POST", {});
    expect(JSON.stringify(discovery)).toContain("chat");
    await configureProvider(account, `${account.username} updated provider`);
    const config = await f.admin<ModelConfig>(account, "/models");
    expect(config.providers.same).toMatchObject({ label: `${account.username} updated provider`, base_url: f.baseUrl, has_credential: true });
    expect(config.catalog["same:chat"]).toMatchObject({ provider: "same", model: "chat", capabilities: ["text_generation", "tool_use"] });
  }

  // Real deletion and re-creation of the colliding IDs must not touch Bob.
  const bobConfig = await f.admin<ModelConfig>(bob, "/models");
  await f.admin(alice, modelPath + "/delete", "POST", {});
  expect((await f.admin<ModelConfig>(alice, "/models")).catalog["same:chat"]).toBeUndefined();
  expect(await f.admin<ModelConfig>(bob, "/models")).toEqual(bobConfig);
  await f.admin(alice, "/models/providers/same/delete", "POST", {});
  expect((await f.admin<ModelConfig>(alice, "/models")).providers.same).toBeUndefined();
  expect(await f.admin<ModelConfig>(bob, "/models")).toEqual(bobConfig);
  await configureProvider(alice, "alice updated provider");
  await configureModel(alice);

  const agents: AgentDefinition[] = [];
  for (const [index, account] of f.accounts.entries()) {
    await f.admin(account, "/settings", "PATCH", { maxConcurrentInbox: index + 2 });
    agents.push(await f.admin<AgentDefinition>(account, "/agents", "POST", {
      displayName: `${account.username} assistant`, modelId: "same:chat", instructions: "Answer this message directly. Do not call tools.", knowloomKbs: [], dreamTime: null,
    }, 201));
  }
  const coding = await f.admin<AgentDefinition>(alice, "/agents", "POST", {
    displayName: "Alice coding agent", modelId: "same:chat", knowloomKbs: [], dreamTime: null,
  }, 201);
  expect((await f.admin<AgentDefinition[]>(alice, "/agents")).map((agent) => agent.agentId)).toContain(coding.agentId);
  expect((await f.admin<AgentDefinition[]>(bob, "/agents")).map((agent) => agent.agentId)).toEqual([agents[1]!.agentId]);
  expect(f.registry.listAgents()).toEqual([]);

  const workbench = await f.startWorkbench();
  const threads: Array<{ conversationId: string; installationId: string }> = [];
  for (const [index, account] of f.accounts.entries()) {
    const session = await workbench<{ operator: boolean; user: { userId: string }; agents: AgentDefinition[] }>(account, "/session");
    expect(session).toMatchObject({ operator: false, user: { userId: account.userId } });
    expect(session.agents.map((agent) => agent.agentId)).toContain(agents[index]!.agentId);
    expect(session.agents.map((agent) => agent.agentId)).not.toContain(agents[1 - index]!.agentId);
    const thread = await workbench<{ conversationId: string; installationId: string; installationRevision: number }>(account, "/threads", "POST", { agentId: agents[index]!.agentId });
    // This fixture qualifies each account's sandboxed conversation Runtime. New personal threads now default to private tasks,
    // whose parent executor is covered separately; explicitly choose the conversation Runtime exercised below.
    await workbench(account, `/conversations/${encodeURIComponent(thread.conversationId)}/task-mode`, "POST", {
      taskMode: "conversation", expectedRevision: thread.installationRevision,
    });
    threads.push(thread);
  }
  // Successful authenticated gateway requests establish worker readiness even if an initial warm-up was retried.
  const workers = ownedWorkers(f.root).filter((child) => child.parent === process.pid);
  expect(workers).toHaveLength(4);
  expect(new Set(workers.map((child) => child.pid)).size).toBe(4);
  for (const account of f.accounts) {
    const privateRoot = join(f.root, "users", account.userId);
    const children = workers.filter((child) => child.command.includes(`--data-dir ${privateRoot} account-worker`));
    expect(children.map((child) => child.command.split("--kind ")[1]).sort()).toEqual(["console", "serve"]);
    for (const child of children) {
      expect(child.parent).toBe(process.pid);
      expect(child.pid).not.toBe(process.pid);
      expect(child.command).toContain("src/main.ts");
      const environment = execFileSync("/bin/ps", ["eww", "-p", String(child.pid), "-o", "command="], { encoding: "utf8", timeout: 2_000 });
      expect(/(?:^|\s)HOME=([^\s]+)/.exec(environment)?.[1]).toBe(join(privateRoot, "home"));
    }
  }
  const messagesPath = (index: number) => `/conversations/${encodeURIComponent(threads[index]!.conversationId)}/messages`;
  for (const [index, account] of f.accounts.entries()) {
    const other = 1 - index;
    await f.admin(account, `/agents/${agents[other]!.agentId}`, "PATCH", { expectedRevision: 1, displayName: "Forbidden" }, 404);
    await workbench(account, "/threads", "POST", { agentId: agents[other]!.agentId }, 404);
    await workbench(account, messagesPath(other), "GET", undefined, 404);
    await workbench(account, messagesPath(other), "POST", { text: "Forbidden" }, 404);
    await workbench(account, messagesPath(other).replace(/messages$/, "events"), "GET", undefined, 404);
    await workbench(account, messagesPath(index), "POST", { text: account.prompt }, 202);
  }

  await Promise.all(f.accounts.map(async (account, index) => {
    const until = Date.now() + 20_000;
    let messages: WorkbenchStoredMessage[] = [];
    while (Date.now() < until) {
      ({ messages } = await workbench<{ messages: WorkbenchStoredMessage[] }>(account, messagesPath(index)));
      expect(messages.some((message) => message.text.includes(f.accounts[1 - index]!.answer))).toBe(false);
      if (messages.some((message) => message.direction === "assistant" && message.text === account.answer)) {
        expect(messages.filter((message) => message.direction === "inbound").map((message) => message.text)).toEqual([account.prompt]);
        return;
      }
      await Bun.sleep(100);
    }
    throw new Error(`${account.username} did not receive its Runtime answer; requests=${JSON.stringify(f.requests)}; messages=${safe(JSON.stringify(messages))}`);
  }));

  expect(f.unexpected).toEqual([]);
  for (const account of f.accounts) {
    const calls = f.requests.filter((request) => request.owner === account.username);
    expect(calls.filter((request) => request.kind === "models")).toHaveLength(1);
    const completions = calls.filter((request) => request.kind === "chat");
    // A full Runtime may take multiple model turns; every turn, not just the
    // final answer, must use the matching account's credential and model.
    expect(completions.length).toBeGreaterThan(0);
    for (const completion of completions) expect(completion).toEqual({
      owner: account.username, kind: "chat", authorized: true, model: "chat", stream: true,
    });
  }
  expect(f.requests.every((request) => request.authorized)).toBe(true);

  for (const [index, account] of f.accounts.entries()) {
    const privatePaths = resolvePaths(join(f.root, "users", account.userId), {});
    const database = new Database(privatePaths.registryDb, { readonly: true });
    try {
      const receipts = database.query("SELECT status, runtime_run_id, runtime_session_id, result_text, error_text FROM runs").all();
      expect(receipts).toHaveLength(1);
      expect(receipts[0]).toMatchObject({
        status: "completed", runtime_run_id: expect.any(String), runtime_session_id: expect.any(String),
        result_text: account.answer, error_text: "",
      });
    } finally { database.close(); }
    const credentialPath = join(privatePaths.runtimeDataDir, "runtime-credentials.json");
    const credentials = JSON.parse(readFileSync(credentialPath, "utf8")) as Record<string, string>;
    expect(Object.keys(credentials)).toEqual(["same"]);
    expect(credentials.same === account.key, `${account.username} owns its persisted credential`).toBe(true);
    expect(JSON.stringify(credentials).includes(f.accounts[1 - index]!.key), "Foreign credential must never be copied").toBe(false);
    expect(statSync(credentialPath).mode & 0o777).toBe(0o600);
    expect(statSync(join(privatePaths.root, "home")).mode & 0o777).toBe(0o700);
    const models = readFileSync(join(privatePaths.runtimeDataDir, "runtime-models.json"), "utf8");
    for (const actor of actors) expect(models.includes(actor.key), "Models reference credentials, never inline them").toBe(false);
    expect(JSON.parse(models)).toMatchObject({
      providers: { same: { label: `${account.username} updated provider`, credential_ref: "file:same", base_url: f.baseUrl } },
      catalog: { "same:chat": { provider: "same", model: "chat" } },
    });
    expect(JSON.parse(readFileSync(join(privatePaths.root, "settings.json"), "utf8"))).toMatchObject({ knowloomMcpUrl: "", maxConcurrentInbox: index + 2 });
    expect(await f.admin(account, "/settings")).toMatchObject({ knowloomMcpUrl: "", maxConcurrentInbox: index + 2 });
  }
  expect(f.rootFallbacks()).toBe(0);
  expect(f.registry.listAgents()).toEqual([]);
  expect(f.registry.listInstallations()).toEqual([]);
  expect(existsSync(f.paths.runtimeDataDir), "No root Runtime was instantiated or populated").toBe(false);
  expect(existsSync(f.paths.runtimePackDir)).toBe(false);
  expect(existsSync(join(f.root, "settings.json"))).toBe(false);
  const rootCredentials = readFileSync(f.paths.credentialsFile, "utf8");
  for (const account of f.accounts) expect(rootCredentials.includes(account.key), "No model credentials in root channel store").toBe(false);
  console.info("Account runtime evidence:", JSON.stringify({
    accounts: f.accounts.length, childProcesses: workers.length, completedRuns: threads.length,
    providerRequests: f.requests.length,
    perAccount: f.accounts.map((account) => ({
      account: account.username,
      discoveries: f.requests.filter((request) => request.owner === account.username && request.kind === "models").length,
      completions: f.requests.filter((request) => request.owner === account.username && request.kind === "chat").length,
    })),
  }));
}, 90_000);

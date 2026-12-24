// Shared real-server fixture for the Agent API tests (agent-api.test.ts, agent-client.test.ts, cli-ask.test.ts):
// real parent console + real account workers, real PersonalToolsService and RuntimeHost. Only the model is scripted.
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { expect } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { llmGateway } from "@aerie/agent-core";
import { startAdminConsole, type AdminConsoleHost } from "../src/admin/console-server.ts";
import type { PersonalHostOptions, PersonalRuntimePort } from "../src/accounts/personal-tools/service.ts";
import { writeProvisionsStateRoot, writeSharedProvisionsRoot } from "../src/config/provisions.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import type { ComputerHub } from "../src/personal/computers/hub.ts";
import { ComputerHubs } from "../src/personal/computers/hubs.ts";
import { Registry } from "../src/storage/registry.ts";

type Cleanup = () => void | Promise<void>;
const fixtureCleanups: Cleanup[] = [];
export const gatewayTexts: string[] = [];

async function runCleanups(cleanups: Cleanup[]): Promise<void> {
  const errors: unknown[] = [];
  for (const stop of cleanups.splice(0).reverse()) {
    try { await stop(); } catch (error) { errors.push(error); }
  }
  if (errors.length > 0) throw new AggregateError(errors, "Agent API fixture cleanup failed");
}

/** Call from each test file's `afterEach`. */
export async function runFixtureCleanups(): Promise<void> { await runCleanups(fixtureCleanups); }

interface McpReply { status: number; body: any; sessionId?: string }
interface ToolReply { isError: boolean; payload: any }

type WorkerConsole = Pick<AdminConsoleHost, "origin" | "token" | "stop">;

interface FixtureOptions {
  startWorker?: (options: Parameters<typeof startAdminConsole>[0]) => Promise<WorkerConsole>;
  beforeModel?: (text: string) => Promise<void>;
  modelStream?: (request: llmGateway.ModelRequest) => AsyncIterable<llmGateway.ModelStreamEvent> | undefined;
  onRuntimeEvent?: (event: Record<string, unknown>) => void;
  pauseDelivery?: () => Promise<void>;
  afterCancel?: () => void;
  /** Executor console options (the model-sync seam only; there is no link configured). */
  executor?: NonNullable<Parameters<typeof startAdminConsole>[0]["executor"]>;
  a2aIngress?: (root: string, ownerId: string) => NonNullable<Parameters<typeof startAdminConsole>[0]["a2aIngress"]>;
  sshA2aIngress?: (root: string, ownerId: string) => NonNullable<Parameters<typeof startAdminConsole>[0]["sshA2aIngress"]>;
  /** Personal mode's computers of alice; the fixture never starts the hub's socket. */
  computers?: (root: string) => ComputerHub;
  /** Runs before the console starts, on its data directory. */
  prepare?: (root: string) => void;
  port?: number;
  codingModels?: Array<Record<string, unknown>>;
  /** The fixture's model declares image input (`image_input`), so a run may carry images. */
  vision?: boolean;
}

export async function fixture(options: FixtureOptions = {}) {
  const cleanups: Cleanup[] = [];
  try {
    const started = await startFixture(options, cleanups);
    fixtureCleanups.push(() => runCleanups(cleanups));
    return started;
  } catch (error) {
    try { await runCleanups(cleanups); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], "Agent API fixture startup and cleanup failed"); }
    throw error;
  }
}

async function startFixture(options: FixtureOptions, cleanups: Cleanup[]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-agent-api-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(join(root, "platform"));
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const accounts = registry.accounts();
  const leaves = new Map<string, { origin: string; token: string; root: string; models: { providers: Record<string, unknown>; catalog: Record<string, unknown> } }>();
  const leafRegistries = new Map<string, Registry>();
  const sessions = [];
  for (const username of ["alice", "bobby"]) {
    const session = await accounts.register({ username, password: "Account-password-123" });
    sessions.push(session);
    const leafPaths = resolvePaths(join(paths.root, "users", session.user.userId));
    mkdirSync(leafPaths.root, { recursive: true });
    writeFileSync(join(leafPaths.root, "settings.json"), JSON.stringify({ schemaVersion: 1, knowloomMcpUrl: "" }));
    const leafRegistry = Registry.open(leafPaths.registryDb);
    cleanups.push(() => leafRegistry.close());
    leafRegistries.set(session.user.userId, leafRegistry);
    const models = {
      providers: { shared: { label: "Shared" } } as Record<string, unknown>,
      catalog: { "shared:gpt-x": { provider: "shared", model: "gpt-x" } } as Record<string, unknown>,
    };
    const previousAccount = process.env.VOXLOOM_ACCOUNT_ID;
    let leaf: WorkerConsole;
    try {
      process.env.VOXLOOM_ACCOUNT_ID = session.user.userId;
      leaf = await (options.startWorker ?? startAdminConsole)({
        paths: leafPaths, port: 0, accountWorker: true, token: `private-${username}-console-token`,
        qcaReadiness: async () => ({ kind: "qca", status: "unused", endpointConfigured: false, tokenConfigured: false, agents: [], environments: [], issues: [] }),
        runtimeConfig: async (method) => method === "runtime.config.get" ? { config: models }
          : method === "runtime.config.coding_models" && options.codingModels !== undefined ? { models: options.codingModels }
          : { ok: true },
      });
    } finally {
      if (previousAccount === undefined) delete process.env.VOXLOOM_ACCOUNT_ID;
      else process.env.VOXLOOM_ACCOUNT_ID = previousAccount;
    }
    cleanups.push(() => leaf.stop());
    writeSharedProvisionsRoot(leafPaths.root, {
      schemaVersion: 1, revision: 2, channels: [], knowledge: [], defaultModel: { providerId: "shared", model: "gpt-x" },
      providers: [{ providerId: "shared", label: "Shared", apiFormat: "openai", models: ["gpt-x"] }],
    });
    // Match a provisioned tenant: the catalog alone does not prove this is a managed shared model.
    writeProvisionsStateRoot(leafPaths.root, {
      digest: "fixture", appliedAt: "fixture", errors: [], channels: {},
      providers: { shared: { digest: "fixture", models: ["gpt-x"], runtimeProviderId: "shared", modelIds: { "gpt-x": "shared:gpt-x" } } },
    });
    mkdirSync(join(leafPaths.root, "runtime"), { recursive: true });
    writeFileSync(join(leafPaths.root, "runtime", "runtime-models.json"), JSON.stringify({
      providers: { shared: { base_url: "http://127.0.0.1:9/p/shared", api_key: "secret-key" } },
      catalog: { "shared:gpt-x": { provider: "shared", model: "gpt-x", label: "GPT X", capabilities: options.vision === true ? ["text_generation", "image_input"] : ["text_generation"] } },
    }));
    leaves.set(session.user.userId, { origin: leaf.origin, token: leaf.token, root: leafPaths.root, models });
  }
  const pool = { ensure: async (id: string) => leaves.get(id)!, reconcile: async () => {}, close: async () => {} };
  const aliceId = sessions[0]!.user.userId;
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { shared: { label: "Shared" } },
    catalog: { "shared:gpt-x": { id: "shared:gpt-x", provider: "shared", label: "Shared", capabilities: options.vision === true ? ["text_generation", "image_input"] : ["text_generation"] } },
  }));
  const gateway: llmGateway.ModelGateway = {
    async *astream(request) {
      if (request.purpose === "completion_confirmation") {
        yield { kind: "model.content.delta", payload: { delta: '{"aligned":true,"gaps":[]}' } };
        yield { kind: "model.stop", payload: { reason: "stop" } };
        return;
      }
      const text = JSON.stringify(request.messages);
      gatewayTexts.push(text);
      const scripted = options.modelStream?.(request);
      if (scripted !== undefined) { yield* scripted; return; }
      await options.beforeModel?.(text);
      if (text.includes("HOLD")) {
        const signal = (request as { signal?: AbortSignal }).signal;
        while (signal?.aborted !== true) await Bun.sleep(20);
        return;
      }
      if (request.purpose === "final_delivery" && text.includes("PAUSE-FIRST-DELIVERY") && !text.includes("CHANGE-DIRECTION") && options.pauseDelivery !== undefined) {
        yield { kind: "model.content.delta", payload: { delta: "The part you already saw." } };
        await options.pauseDelivery();
        return;
      }
      // STREAM scripts several deltas so a client can be seen assembling the answer.
      for (const delta of text.includes("STREAM") ? ["Hel", "lo ", "wor", "ld."] : text.includes("NOREPLY-MARK") ? ["NO_REPLY"] : ["Done."]) yield { kind: "model.content.delta", payload: { delta } };
      yield { kind: "model.stop", payload: { reason: "stop" } };
    },
  };
  let runtime: RuntimeHost | null = null;
  options.prepare?.(paths.root);
  const parent = await startAdminConsole({
    paths, port: options.port ?? 0, accountWorkers: pool, token: "platform-console-token",
    // The Agent API's /models reads effort profiles through the platform admin's runtime port, not the leaves'.
    ...(options.codingModels === undefined ? {} : { runtimeConfig: async (method: string) => method === "runtime.config.coding_models" ? { models: options.codingModels } : { ok: true } }),
    ...(options.executor === undefined ? {} : { executor: options.executor }),
    ...(options.computers === undefined ? {} : { computers: new ComputerHubs({ root: paths.root, owner: { id: aliceId, hub: options.computers(paths.root) } }) }),
    ...(options.a2aIngress === undefined ? {} : { a2aIngress: options.a2aIngress(root, aliceId) }),
    ...(options.sshA2aIngress === undefined ? {} : { sshA2aIngress: options.sshA2aIngress(root, aliceId) }),
    personalInProcessFactory: async (host: PersonalHostOptions): Promise<PersonalRuntimePort> => {
      if (runtime === null) {
        runtime = await RuntimeHost.start({
          paths, sessionStore: leafRegistries.get(aliceId)!, modelGateway: gateway,
          personalExecution: host.personalExecution, generalPersonalTools: host.generalPersonalTools,
          hostCapabilities: host.hostCapabilities ?? [],
        });
        cleanups.push(() => runtime!.close());
      }
      return {
        run: (input, hooks) => runtime!.run(input, options.onRuntimeEvent === undefined ? hooks : {
          ...hooks,
          onEvent: event => { hooks?.onEvent?.(event); options.onRuntimeEvent!(event); },
        }),
        runStatus: (id) => runtime!.runStatus(id),
        steerDirect: (id, message) => runtime!.steerDirect(id, message),
        cancelCodingTask: async (input) => { await runtime!.cancelCodingTask(input); options.afterCancel?.(); },
      };
    },
  });
  cleanups.push(() => parent.stop());
  const [alice, bob] = sessions;
  const cookieCall = (session: NonNullable<typeof alice>, path: string, method = "GET", body?: unknown) => fetch(parent.origin + path, {
    method, headers: { cookie: `voxloom_session=${session.sessionToken}`, "x-voxloom-account-id": session.user.userId, origin: parent.origin, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const rpc = async (token: string | null, method: string, params: unknown, id: string | number | null = 1, sessionId?: string): Promise<McpReply> => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    if (sessionId !== undefined) headers["mcp-session-id"] = sessionId;
    const response = await fetch(`${parent.origin}/api/mcp/v1`, {
      method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, params }),
    });
    const text = await response.text();
    return { status: response.status, body: text === "" ? null : JSON.parse(text), ...(response.headers.get("mcp-session-id") === null ? {} : { sessionId: response.headers.get("mcp-session-id")! }) };
  };
  const call = async (token: string, name: string, args: Record<string, unknown>): Promise<ToolReply> => {
    const reply = await rpc(token, "tools/call", { name, arguments: args });
    const result = reply.body?.result;
    if (result === undefined) throw new Error(`no tools/call result: ${JSON.stringify(reply)}`);
    return { isError: result.isError === true, payload: JSON.parse(result.content[0].text) };
  };
  const mcpToken = async (session: NonNullable<typeof alice>) => {
    const issued = await cookieCall(session, "/api/auth/v1/tokens", "POST", { scope: "mcp" });
    expect(issued.status).toBe(201);
    const body = await issued.json() as { token: string; scope: string };
    expect(body.scope).toBe("mcp");
    return body.token;
  };
  return { root, paths, registry, accounts, leaves, pool, parent, alice: alice!, bob: bob!, cookieCall, rpc, call, mcpToken };
}


export const TERMINAL = ["completed", "failed", "cancelled"];

export async function setup(options?: Parameters<typeof fixture>[0]) {
  const f = await fixture(options);
  const token = await f.mcpToken(f.alice);
  const created = await f.call(token, "create_agent", { idempotencyKey: randomUUID(), name: "接口助手" });
  expect(created.isError).toBe(false);
  const agent = { ownerAccountId: f.alice.user.userId, agentId: created.payload.agentId as string };
  const api = async (bearer: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${f.parent.origin}/api/agent/v1${path}`, {
      method, headers: { ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, body: text.startsWith("{") ? JSON.parse(text) : null };
  };
  const run = async (input: string, extra: Record<string, unknown> = {}, key: string = randomUUID()) =>
    await api(token, "POST", "/runs", { agent, input, idempotencyKey: key, ...extra });
  const finish = async (id: string) => {
    let view = (await api(token, "GET", `/runs/${id}`)).body.run;
    for (let i = 0; i < 400 && !TERMINAL.includes(view.status); i += 1) { await Bun.sleep(25); view = (await api(token, "GET", `/runs/${id}`)).body.run; }
    return view;
  };
  const sse = async (path: string, headers: Record<string, string> = {}) => {
    const response = await fetch(`${f.parent.origin}/api/agent/v1${path}`, { headers: { authorization: `Bearer ${token}`, ...headers } });
    const text = await response.text(); // the stream closes by itself after the terminal event
    const messages = text.split("\n\n").filter(part => part.trim() !== "" && !part.startsWith(":"));
    return { response, text, messages };
  };
  return { ...f, token, agent, api, run, finish, sse };
}


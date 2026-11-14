// Agent API end to end (fixture construction mirrors tests/mcp-inbound.test.ts); inbound MCP endpoint end to end: real parent console + real account workers, real PersonalToolsService and
// RuntimeHost. Only the model is scripted. The endpoint authenticates personal `mcp`-scoped access tokens,
// never cookies, and forwards tenant-owned Agent writes to the account worker.
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { AgentApiHttp } from "../src/agents/api/http.ts";
import type { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import type { llmGateway } from "@aerie/agent-core";
import { startAdminConsole } from "../src/admin/console-server.ts";
import type { PersonalHostOptions, PersonalRuntimePort } from "../src/accounts/personal-tools/service.ts";
import { writeProvisionsStateRoot, writeSharedProvisionsRoot } from "../src/config/provisions.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

setDefaultTimeout(60_000);
const cleanups: Array<() => void | Promise<void>> = [];
const gatewayTexts: string[] = [];
afterEach(async () => { for (const stop of cleanups.splice(0).reverse()) await stop(); });

interface McpReply { status: number; body: any; sessionId?: string }
interface ToolReply { isError: boolean; payload: any }

async function fixture() {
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
    process.env.VOXLOOM_ACCOUNT_ID = session.user.userId;
    const leaf = await startAdminConsole({
      paths: leafPaths, port: 0, accountWorker: true, token: `private-${username}-console-token`,
      qcaReadiness: async () => ({ kind: "qca", status: "unused", endpointConfigured: false, tokenConfigured: false, agents: [], environments: [], issues: [] }),
      runtimeConfig: async (method) => method === "runtime.config.get" ? { config: models } : { ok: true },
    });
    if (previousAccount === undefined) delete process.env.VOXLOOM_ACCOUNT_ID; else process.env.VOXLOOM_ACCOUNT_ID = previousAccount;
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
      catalog: { "shared:gpt-x": { provider: "shared", model: "gpt-x", label: "GPT X", capabilities: ["text_generation"] } },
    }));
    leaves.set(session.user.userId, { origin: leaf.origin, token: leaf.token, root: leafPaths.root, models });
  }
  const pool = { ensure: async (id: string) => leaves.get(id)!, reconcile: async () => {}, close: async () => {} };
  const aliceId = sessions[0]!.user.userId;
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { shared: { label: "Shared" } },
    catalog: { "shared:gpt-x": { id: "shared:gpt-x", provider: "shared", label: "Shared", capabilities: ["text_generation"] } },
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
      if (text.includes("HOLD")) {
        const signal = (request as { signal?: AbortSignal }).signal;
        while (signal?.aborted !== true) await Bun.sleep(20);
        return;
      }
      yield { kind: "model.content.delta", payload: { delta: "Done." } };
      yield { kind: "model.stop", payload: { reason: "stop" } };
    },
  };
  let runtime: RuntimeHost | null = null;
  const parent = await startAdminConsole({
    paths, port: 0, accountWorkers: pool, token: "platform-console-token",
    personalInProcessFactory: async (host: PersonalHostOptions): Promise<PersonalRuntimePort> => {
      runtime = await RuntimeHost.start({
        paths, sessionStore: leafRegistries.get(aliceId)!, modelGateway: gateway,
        personalExecution: host.personalExecution, generalPersonalTools: host.generalPersonalTools,
        hostCapabilities: host.hostCapabilities ?? [],
      });
      cleanups.push(() => runtime!.close());
      return {
        run: (...args) => runtime!.run(...args),
        runStatus: (id) => runtime!.runStatus(id),
        cancelCodingTask: (input) => runtime!.cancelCodingTask(input),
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


const TERMINAL = ["completed", "failed", "cancelled"];

async function setup() {
  const f = await fixture();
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

test("meta needs no credential and discloses neither paths nor accounts", async () => {
  const f = await setup();
  const meta = await f.api(null, "GET", "/meta");
  expect(meta.status).toBe(200);
  expect(meta.body).toMatchObject({ product: "voxloom", api: { agent: { major: 1, revision: 1 } },
    capabilities: { runs: true, events: "sse", tokenStreaming: true, context: true, files: true, approvals: true } });
  expect(typeof meta.body.version).toBe("string");
  expect(meta.headers.get("cache-control")).toBe("no-store");
  expect(meta.headers.get("x-content-type-options")).toBe("nosniff");
  for (const secret of [f.paths.root, f.root, f.alice.user.userId, "alice"]) expect(meta.text).not.toContain(secret);
  expect((await f.api(null, "POST", "/meta", {})).status).toBe(405);
});

test("only an mcp-scoped bearer authenticates; cookies, chat and a2a keys are refused", async () => {
  const f = await setup();
  expect((await f.api(null, "GET", "/agents")).body.code).toBe("unauthorized");
  expect((await f.api("vlu_" + "A".repeat(43), "GET", "/agents")).status).toBe(401);
  expect((await f.api("not-a-key", "GET", "/agents")).status).toBe(401);
  const chat = (await (await f.cookieCall(f.alice, "/api/auth/v1/tokens", "POST", {})).json() as { token: string }).token;
  expect((await f.api(chat, "GET", "/agents")).status).toBe(401);
  const a2a = f.accounts.issueAccessToken(f.alice.user.userId, f.parent.origin, Date.now(), { scope: "a2a", agents: [f.agent] } as never);
  expect((await f.api(a2a.token, "GET", "/agents")).status).toBe(401);
  const cookie = await f.cookieCall(f.alice, "/api/agent/v1/agents");
  expect(cookie.status).toBe(401);
  expect((await cookie.json() as { code: string }).code).toBe("unauthorized");
  expect((await f.api(f.token, "DELETE", "/agents")).status).toBe(405);
  expect((await f.api(f.token, "GET", "/nothing")).status).toBe(404);
});

test("agents lists what the key holder can run, in the MCP row shape; usage preset may use every route", async () => {
  const f = await setup();
  const listed = await f.api(f.token, "GET", "/agents");
  expect(listed.status).toBe(200);
  const mcp = await f.call(f.token, "list_agents", {});
  expect(listed.body.agents).toEqual(mcp.payload.agents);
  expect(listed.body.agents.find((row: { agentId: string }) => row.agentId === f.agent.agentId)).toMatchObject({ kind: "local", callable: { submitTask: true } });
  const usage = await (await f.cookieCall(f.alice, "/api/auth/v1/tokens", "POST", { scope: "mcp", preset: "usage" })).json() as { token: string };
  expect((await f.api(usage.token, "GET", "/agents")).status).toBe(200);
  const created = await f.api(usage.token, "POST", "/runs", { agent: f.agent, input: "MARK-OK", idempotencyKey: randomUUID() });
  expect(created.status).toBe(201);
});

test("creating a run returns the MCP task view; replay is idempotent and a different body conflicts", async () => {
  const f = await setup();
  const key = randomUUID();
  const first = await f.run("MARK-OK", {}, key);
  expect(first.status).toBe(201);
  expect(first.headers.get("cache-control")).toBe("no-store");
  const id = first.body.run.taskId as string;
  expect(first.body.run).toMatchObject({ input: "MARK-OK", agent: { ownerAccountId: f.agent.ownerAccountId, agentId: f.agent.agentId } });
  const viaMcp = await f.call(f.token, "get_task", { taskId: id });
  expect(Object.keys(first.body.run).sort()).toEqual(Object.keys(viaMcp.payload).sort());
  expect((await f.api(f.token, "GET", `/runs/${id}`)).body.run.taskId).toBe(id);
  const replay = await f.run("MARK-OK", {}, key);
  expect(replay.body.run.taskId).toBe(id);
  const conflict = await f.run("another input", {}, key);
  expect(conflict.status).toBe(409);
  expect(conflict.body.code).toBe("idempotency_conflict");
  await f.finish(id);
});

test("another account's run and Agent are not found; Agents the caller cannot run are not leaked", async () => {
  const f = await setup();
  const mine = await f.run("MARK-OK");
  const bobToken = await f.mcpToken(f.bob);
  const foreign = await f.api(bobToken, "GET", `/runs/${mine.body.run.taskId}`);
  expect(foreign.status).toBe(404);
  expect(foreign.body.code).toBe("not_found");
  expect((await f.api(bobToken, "GET", `/runs/${mine.body.run.taskId}/events`)).status).toBe(404);
  expect((await f.api(bobToken, "POST", `/runs/${mine.body.run.taskId}/cancel`, undefined)).status).toBe(404);
  const call = await f.api(bobToken, "POST", "/runs", { agent: f.agent, input: "hi", idempotencyKey: randomUUID() });
  expect(call.status).toBe(404);
  expect(call.text).not.toContain(f.root);
  await f.finish(mine.body.run.taskId);
});

test("events replay the stored log with readSeq ids, resume without duplicates, and close after the terminal event", async () => {
  const f = await setup();
  const created = await f.run("MARK-OK");
  const id = created.body.run.taskId as string;
  await f.finish(id);
  const all = await f.sse(`/runs/${id}/events`);
  expect(all.response.headers.get("content-type")).toContain("text/event-stream");
  expect(all.messages.length).toBeGreaterThan(1);
  const parsed = all.messages.map(message => {
    const lines = message.split("\n");
    return { id: lines[0]!.slice(4), event: lines[1]!.slice(7), data: JSON.parse(lines[2]!.slice(6)) };
  });
  for (const item of parsed) {
    expect(item.event).toBe("run");
    expect(Number(item.id)).toBe(item.data.readSeq);
    expect(Object.keys(item.data).sort()).toEqual(["at", "event", "readSeq"]);
  }
  const seqs = parsed.map(item => item.data.readSeq);
  expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  expect(new Set(seqs).size).toBe(seqs.length);
  expect(parsed[parsed.length - 1]!.data.event.kind).toBe("terminal");
  expect(parsed.filter(item => item.data.event.kind === "terminal")).toHaveLength(1);
  // The same events as the MCP door's log.
  const mcpEvents = await f.call(f.token, "task_events", { taskId: id });
  expect(mcpEvents.payload.events.map((event: { readSeq: number }) => event.readSeq)).toEqual(seqs);

  const mid = seqs[Math.floor(seqs.length / 2)]!;
  const resumed = await f.sse(`/runs/${id}/events`, { "last-event-id": String(mid) });
  expect(resumed.messages.map(message => Number(message.split("\n")[0]!.slice(4)))).toEqual(seqs.filter(seq => seq > mid));
  const byQuery = await f.sse(`/runs/${id}/events?after=${mid}`);
  expect(byQuery.messages).toEqual(resumed.messages);
  expect((await f.sse(`/runs/${id}/events`, { "last-event-id": String(seqs[seqs.length - 1]) })).messages).toEqual([]);
  expect((await f.api(f.token, "GET", `/runs/${id}/events?after=-1`)).status).toBe(400);
});

test("a live stream follows a running task to its terminal event and stops when the client leaves", async () => {
  const f = await setup();
  const created = await f.run("HOLD please");
  const id = created.body.run.taskId as string;
  const controller = new AbortController();
  const response = await fetch(`${f.parent.origin}/api/agent/v1/runs/${id}/events`, { headers: { authorization: `Bearer ${f.token}` }, signal: controller.signal });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const first = await reader.read();
  expect(new TextDecoder().decode(first.value)).toContain("event: run");
  const cancelled = await f.api(f.token, "POST", `/runs/${id}/cancel`);
  expect(cancelled.status).toBe(200);
  let text = "";
  for (let i = 0; i < 200; i += 1) {
    const chunk = await reader.read();
    if (chunk.done) break;
    text += new TextDecoder().decode(chunk.value);
  }
  expect(text).toContain('"kind":"terminal"');
  controller.abort();
  expect((await f.finish(id)).status).toBe("cancelled");
});

test("reply is refused with a revision or state conflict, and cancel returns the run view", async () => {
  const f = await setup();
  const created = await f.run("HOLD please");
  const id = created.body.run.taskId as string;
  for (let i = 0; i < 400 && (await f.api(f.token, "GET", `/runs/${id}`)).body.run.status === "queued"; i += 1) await Bun.sleep(25);
  expect((await f.api(f.token, "POST", `/runs/${id}/reply`, { expectedRevision: 1 })).status).toBe(400);
  expect((await f.api(f.token, "POST", `/runs/${id}/reply`, { expectedRevision: 1, message: "x", extra: 1 })).body.code).toBe("invalid_request");
  const cancelled = await f.api(f.token, "POST", `/runs/${id}/cancel`);
  expect(cancelled.status).toBe(200);
  expect(cancelled.body.run.taskId).toBe(id);
  expect((await f.finish(id)).status).toBe("cancelled");
  const late = await f.api(f.token, "POST", `/runs/${id}/reply`, { expectedRevision: 1, message: "too late" });
  expect(late.status).toBe(409);
  expect(["revision_conflict", "invalid_request"]).toContain(late.body.code);
  expect((await f.api(f.token, "POST", `/runs/${id}/approvals/a`, { expectedRevision: 1, decision: "maybe" })).status).toBe(400);
});

test("context is rendered into the admitted task input; limits are enforced", async () => {
  const f = await setup();
  const created = await f.run("Summarise", { context: [{ kind: "selection", label: "a.ts:1-2", text: "const a = ```x```;" }, { kind: "note", label: "cwd", text: "/work" }] });
  expect(created.status).toBe(201);
  expect(created.body.run.input.startsWith("Summarise\n\n---\nThe calling application attached the following context.")).toBe(true);
  expect(created.body.run.input).toContain("[selection] a.ts:1-2\n````\nconst a = ```x```;\n````");
  expect(created.body.run.input).toContain("[note] cwd\n```\n/work\n```");
  const bad = (context: unknown) => f.run("x", { context });
  expect((await bad([{ kind: "other", label: "l", text: "t" }])).body.code).toBe("invalid_request");
  expect((await bad([{ kind: "note", label: "two\nlines", text: "t" }])).body.code).toBe("invalid_request");
  expect((await bad([{ kind: "note", label: "l", text: "t", extra: 1 }])).body.code).toBe("invalid_request");
  expect((await bad(Array.from({ length: 9 }, () => ({ kind: "note", label: "l", text: "t" })))).body.code).toBe("invalid_request");
  expect((await bad([{ kind: "note", label: "l", text: "t".repeat(32_001) }])).status).toBe(413);
  expect((await bad([{ kind: "note", label: "l", text: "t".repeat(32_000) }, { kind: "note", label: "l", text: "t".repeat(32_000) }, { kind: "note", label: "l", text: "t" }])).status).toBe(413);
  const tooBig = await f.run("i".repeat(64_000), { context: [{ kind: "note", label: "l", text: "t".repeat(2_000) }] });
  expect(tooBig.status).toBe(413);
  expect(tooBig.body.code).toBe("payload_too_large");
  await f.finish(created.body.run.taskId);
});

test("invalid bodies: unknown fields, bad media type, malformed JSON and oversize bodies", async () => {
  const f = await setup();
  const base = { agent: f.agent, input: "x", idempotencyKey: randomUUID() };
  expect((await f.api(f.token, "POST", "/runs", { ...base, teamId: "t" })).body.code).toBe("invalid_request");
  expect((await f.api(f.token, "POST", "/runs", { ...base, agent: { ...f.agent, revision: 1 } })).body.code).toBe("invalid_request");
  expect((await f.api(f.token, "POST", "/runs", { ...base, input: "" })).body.code).toBe("invalid_request");
  expect((await f.api(f.token, "POST", "/runs", { ...base, idempotencyKey: undefined })).body.code).toBe("invalid_request");
  expect((await f.api(f.token, "POST", "/runs", "{")).body.code).toBe("invalid_request");
  expect((await f.api(f.token, "POST", "/runs", "[]")).body.code).toBe("invalid_request");
  const text = await fetch(`${f.parent.origin}/api/agent/v1/runs`, { method: "POST", headers: { authorization: `Bearer ${f.token}`, "content-type": "text/plain" }, body: "x" });
  expect(text.status).toBe(415);
  const files = await f.api(f.token, "POST", "/runs", { ...base, files: [{ name: "a.txt", mediaType: "text/plain", contentBase64: Buffer.from("hello").toString("base64") }] });
  expect(files.status).toBe(201);
  expect(files.body.run.files).toEqual([{ name: "a.txt", mediaType: "text/plain", sizeBytes: 5 }]);
  expect((await f.api(f.token, "POST", "/runs", { ...base, idempotencyKey: randomUUID(), files: [{ name: "../a", mediaType: "text/plain", contentBase64: "" }] })).body.code).toBe("invalid_request");
  await f.finish(files.body.run.taskId);
});

// Unit-level: the host-only approvals, expired logs and error mapping need states the scripted model cannot produce.
function fakeApi(service: unknown) {
  return new AgentApiHttp({
    authenticate: request => request.headers.get("authorization") === "Bearer k" ? { userId: "u1", displayName: "u1" } : null,
    service: service as PersonalToolsService,
    context: () => ({ service: service as PersonalToolsService, agents: { list: () => [], get: () => null } }),
  });
}
const call = async (api: AgentApiHttp, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> =>
  (await api.handle(new Request(`http://x/api/agent/v1${path}`, { method, headers: { authorization: "Bearer k", ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })))!;

test("a body over the cap is refused with payload_too_large by the bounded read, declared length or not", async () => {
  const api = fakeApi({});
  const big = JSON.stringify({ input: "x".repeat(5 * 1024 * 1024) });
  const declared = await call(api, "POST", "/runs", JSON.parse(big));
  expect(declared.status).toBe(413);
  // No usable content-length: a streamed body is bounded by the bytes actually read.
  const chunked = await api.handle(new Request("http://x/api/agent/v1/runs", { method: "POST", headers: { authorization: "Bearer k", "content-type": "application/json" },
    body: new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(big)); controller.close(); } }), duplex: "half" } as RequestInit))!;
  expect(chunked!.status).toBe(413);
  expect((await chunked!.json() as { code: string }).code).toBe("payload_too_large");
});

test("an Agent's own configuration or write-tier MCP approval is host-only here too", async () => {
  const decided: string[] = [];
  const view = { request: { requestId: "t1", revision: 1, agent: { ownerAccountId: "u1", agentId: "a", revision: 1 }, createdAt: 0, revokedAt: null, team: null },
    status: "waiting_for_approval", title: "", input: "", question: null, result: null, attention: null, approvals: [{ approvalId: "op" }],
    selfApprovals: [{ approvalId: "self" }], mcpApprovals: [{ approvalId: "mcp" }] };
  const api = fakeApi({ task: async () => view, decideApproval: async (_u: string, _t: string, approvalId: string) => { decided.push(approvalId); return view; } });
  for (const approvalId of ["self", "mcp"]) {
    const response = await call(api, "POST", `/runs/t1/approvals/${approvalId}`, { expectedRevision: 1, decision: "approve" });
    expect(response.status).toBe(409);
    expect((await response.json() as { code: string }).code).toBe("confirmation_required");
  }
  expect(decided).toEqual([]);
  const allowed = await call(api, "POST", "/runs/t1/approvals/op", { expectedRevision: 1, decision: "reject" });
  expect(allowed.status).toBe(200);
  expect(decided).toEqual(["op"]);
});

test("an expired log yields one events_expired error event and closes; service failures map to the closed set", async () => {
  const view = { request: { requestId: "t1", revision: 1, agent: { ownerAccountId: "u1", agentId: "a", revision: 1 }, createdAt: 0, revokedAt: null, team: null },
    status: "running", title: "", input: "", question: null, result: null, attention: null, approvals: [] };
  const api = fakeApi({ task: async () => view, taskEventsPage: () => ({ events: [], next: null, expired: true }) });
  const response = await call(api, "GET", "/runs/t1/events", undefined, { "last-event-id": "5" });
  expect(await response.text()).toBe('event: error\ndata: {"code":"events_expired"}\n\n');
  const { PersonalControlError } = await import("../src/accounts/personal-tools/control-validation.ts");
  const failing = fakeApi({ task: async () => { throw new PersonalControlError("UNAVAILABLE", "secret /path/to/db"); } });
  const failed = await call(failing, "GET", "/runs/t1");
  expect(failed.status).toBe(503);
  expect(await failed.text()).not.toContain("secret");
  const broken = fakeApi({ task: async () => { throw new Error("boom /home/x"); } });
  const internal = await call(broken, "GET", "/runs/t1");
  expect(internal.status).toBe(500);
  expect(await internal.text()).not.toContain("boom");
});

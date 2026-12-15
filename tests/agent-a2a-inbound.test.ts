import { installAccountTestPlugin, removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
// S3-E: inbound A2A endpoint end to end. Real in-process RuntimeHost + PersonalToolsService + control store; the model and the
// driver are scripted. The server is mounted on Bun.serve and driven by the SDK client over real HTTP/SSE.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Role, TaskState } from "@a2a-js/sdk";
import type { Message, StreamResponse, Task } from "@a2a-js/sdk";
import { ClientFactory, ClientFactoryOptions, DefaultAgentCardResolver, JsonRpcTransportFactory } from "@a2a-js/sdk/client";
import type { llmGateway } from "@aerie/agent-core";
import type { PersonalActionDriver } from "../src/accounts/personal-tools/action-driver.ts";
import { rpcPost } from "./helpers/a2a-wire.ts";
import { A2aInboundServer, type A2aClientIdentity } from "../src/accounts/personal-tools/a2a-server.ts";
import { AGENT_ARTIFACT_LIMITS } from "../src/accounts/personal-tools/agent-artifact-protocol.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import type { PersonalAgentView, PersonalTaskView } from "../src/accounts/personal-tools/http-contract.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { DEFAULT_AGENT_SERVICE_PROFILE } from "../src/domain.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const identity = { subjectId: "person", organizationId: "org", displayName: "Alice" };
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type Step = { tool: "personal" | "ask" | "publish" | "list" | "read"; args: Record<string, unknown> | ((input: string) => Record<string, unknown>) };
/** The n-th (default last) revision_id the task input names ("可读取的产物：<name> revision_id=<id>"). */
const lastRevision = (input: string): Record<string, unknown> => ({ revision_id: [...input.matchAll(/revision_id=([0-9a-f-]{36})/g)].at(-1)![1], materialize: true });
const ASK: Step = { tool: "ask", args: { prompt: "Which project?" } };
const CREATE: Step = { tool: "personal", args: { actionId: "dws.todo.self.create", arguments: { title: "Review" } } };
const FINAL = "Final answer for the client.";
const PROGRESS = "先核对请求中的约束，再整理适用方案和需要注意的边界。";
const FILE_BYTES = Buffer.from([0, 1, 2, 255, 254, 128, 65, 66]);
const flat = (name: string) => name.replace(/[._-]/g, "");

const schemaName = (schema: unknown): string => { const s = schema as { function?: { name?: string }; name?: string }; return String(s.function?.name ?? s.name ?? ""); };
const toolCall = (name: string, args: Record<string, unknown>, id: string, progress?: string): llmGateway.ModelStreamEvent[] => {
  const json = JSON.stringify(args);
  return [
    { kind: "model.request.started", payload: { request_id: id } },
    ...(progress === undefined ? [] : [{ kind: "model.content.delta" as const, payload: { delta: progress } }]),
    { kind: "model.tool.request.started", payload: { index: 0, call_id: id, name } },
    { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: id, delta: json } },
    { kind: "model.tool.request.completed", payload: { index: 0, call_id: id, name, arguments: json } },
    { kind: "model.stop", payload: { reason: "tool_calls" } },
  ];
};

test("SDK exchanges attachments and recovers cached history without downloading again", async () => {
  const { createA2aBackend } = await import("../sdk/agent-client/src/a2a.ts");
  const f = await fixture();
  const store = new Map<string, Uint8Array>();
  const options = { agentUrl: f.rpcUrl, token: Object.keys(f.tokens)[0]!, artifactCache: {
    async get(run: string, id: string) { return store.get(`${run}:${id}`) ?? null; },
    async put(run: string, id: string, data: Uint8Array) { store.set(`${run}:${id}`, data); },
  } };
  const backend = createA2aBackend(options);
  const conversation = crypto.randomUUID();
  const run = await backend.startRun({ agent: { ownerAccountId: USER, agentId: f.agent.agentId }, conversation, input: "MARK-9 publish things", files: [
    { name: "image.png", mediaType: "image/png", contentBase64: "iVBORw0KGgo=" },
    { name: "memo.txt", mediaType: "text/plain", contentBase64: "YQ==" },
  ] });
  for await (const _ of backend.events(run.taskId)) { /* consume to completion */ }
  const result = await backend.getRun(run.taskId);
  expect(result.artifacts?.map(a => a.name)).toEqual(["image.png", "memo.txt", "evidence.bin"]);
  let downloads = 0;
  const reopened = createA2aBackend({ ...options, fetch: (async (url, init) => {
    if (String(url).includes('/a2a/artifacts/')) { downloads++; return new Response(null, {status:410}); }
    return fetch(url, init);
  }) as typeof fetch });
  const history = await reopened.conversationRuns(conversation);
  const file = history.runs[0]!.run.artifacts!.at(-1)!;
  expect(Buffer.from((await reopened.getRunArtifactContent!(run.taskId, file.revisionId)).bytes)).toEqual(FILE_BYTES);
  expect(downloads).toBe(0);
});

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-a2a-inbound-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture:model", instructions: "Be brief. SECRET-INSTRUCTIONS" });
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const scripts: Record<string, Step[]> = { "MARK-3": [{ tool: "list", args: {} }], "MARK-4": [ASK], "MARK-8": [CREATE], "MARK-22": [], "MARK-20": [{ tool: "list", args: {} }, { tool: "read", args: lastRevision }], "MARK-21": [ASK, { tool: "read", args: lastRevision }], "MARK-9": [
    { tool: "publish", args: { kind: "json", name: "findings", description: "structured findings", data: { open: 2, hosts: ["a", "b"] }, source: { machine: "m1" } } },
    { tool: "publish", args: { kind: "file", name: "evidence.bin", media_type: "application/x-voxloom-test", path: "out/evidence.bin" } },
  ] };
  const hold = new Set<string>();
  /** What the scripted model saw: the latest request text and tool results per marker, and the bytes of every materialized file. */
  const seen = { input: {} as Record<string, string>, results: [] as string[], files: [] as string[], count: {} as Record<string, number> };
  const gateway: llmGateway.ModelGateway = {
    async *astream(request) {
      const delivery = checkedDeliveryAnswer(request.messages, request.tool_schemas);
      if (delivery !== null) {
        yield { kind: "model.content.delta", payload: { delta: delivery } };
        yield { kind: "model.stop", payload: { reason: "stop" } };
        return;
      }
      if (request.purpose === "completion_confirmation") {
        yield { kind: "model.content.delta", payload: { delta: '{"aligned":true,"gaps":[]}' } };
        yield { kind: "model.stop", payload: { reason: "stop" } };
        return;
      }
      // The run workspace is allocated by the service; seed the file a "publish" step reads (as personal-task-flow does).
      const base = join(paths.resourceWorkspacesDir, "personal");
      try { for (const dir of readdirSync(base)) { mkdirSync(join(base, dir, "runtime-root", "out"), { recursive: true }); writeFileSync(join(base, dir, "runtime-root", "out", "evidence.bin"), FILE_BYTES); } } catch { /* none yet */ }
      const text = JSON.stringify(request.messages);
      const marker = [...text.matchAll(/MARK-\d+/gu)].at(-1)?.[0];
      if (marker === undefined) { yield { kind: "model.content.delta", payload: { delta: "Done." } }; yield { kind: "model.stop", payload: { reason: "stop" } }; return; }
      seen.count[marker] = (seen.count[marker] ?? 0) + 1;
      for (let i = 0; i < 400 && hold.has(marker) && (request as { signal?: AbortSignal }).signal?.aborted !== true; i += 1) await Bun.sleep(25);
      seen.input[marker] = text;
      const toolResults = request.messages.filter(m => m.role === "tool").map(m => typeof m.content === "string" ? m.content : JSON.stringify(m.content));
      seen.results.splice(0, seen.results.length, ...toolResults);
      const index = toolResults.length;
      for (const result of toolResults) {
        const rel = /"path"\s*:\s*"([^"]+)"/u.exec(result)?.[1];
        if (rel === undefined) continue;
        const base = join(paths.resourceWorkspacesDir, "personal");
        try { for (const dir of readdirSync(base)) { try { seen.files.push(readFileSync(join(base, dir, "runtime-root", rel), "utf8")); } catch { /* other task's workspace */ } } } catch { /* none */ }
      }
      const step = scripts[marker]?.[index];
      if (step !== undefined) {
        const names = request.tool_schemas.map(schemaName);
        const name = step.tool === "ask" ? "ask_user_question" : step.tool === "publish" || step.tool === "list" || step.tool === "read" ? names.find(n => flat(n) === `agentartifacts${step.tool}`) : names.find(n => n.startsWith("personal_tools_execute"));
        expect(name).toBeDefined();
        yield* toolCall(name!, typeof step.args === "function" ? step.args(text) : step.args, `call-${marker}-${index}`, marker === "MARK-3" ? PROGRESS : undefined);
        return;
      }
      // The answer arrives in three deltas: a partial body must never reach the wire.
      for (const part of ["Final answer ", "for the ", "client."]) yield { kind: "model.content.delta", payload: { delta: part } };
      yield { kind: "model.stop", payload: { reason: "stop" } };
    },
  };
  const driverCalls: unknown[] = [];
  const driver: PersonalActionDriver = { async *execute(input) { driverCalls.push(input.action); yield { kind: "completed", payload: { ok: true } }; } };
  let host: RuntimeHost | null = null;
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search", "dws.todo.self.create"] }),
    agentCalls: { callableAgents: () => [] },
    execution: {
      paths, driver,
      inProcessForTests: { runtime: async () => ({
        run: (...a: Parameters<RuntimeHost["run"]>) => host!.run(...a),
        runStatus: (id: string) => host!.runStatus(id),
        cancelCodingTask: (...a: Parameters<RuntimeHost["cancelCodingTask"]>) => host!.cancelCodingTask(...a),
      }) as never },
      loadAgent: (_paths, ref) => registry.getAgent(ref.agentId),
    },
  });
  cleanups.push(() => service.close());
  const inner = service.hostOptions()!;
  host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway, personalExecution: inner.personalExecution, generalPersonalTools: inner.generalPersonalTools, hostCapabilities: inner.hostCapabilities ?? [] });
  cleanups.push(() => { hold.clear(); }, () => host!.close());
  const side = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => side.close());
  installAccountTestPlugin(side, USER, "dws");
  const claim = side.claimProvider(USER, "dws", "auth");
  const attempt = randomUUID(); const candidate = side.beginCandidate(claim, attempt);
  side.activateCandidate(claim, attempt, candidate.generation, identity, [{ id: "dws", ready: true, reason: null }]);
  side.releaseClaim(claim);

  const published = { value: true };
  const view = (): PersonalAgentView => ({ ownerAccountId: USER, agentId: agent.agentId, revision: agent.revision, name: "Assistant", access: "off",
    serviceProfile: { ...DEFAULT_AGENT_SERVICE_PROFILE, intro: "Helps with tasks", specialty: "ops", strengths: ["incident triage", "ops"], example: "Why is the queue stuck?", examples: ["Summarise last night's alerts"] }, kind: "local", a2aCardUrl: null, a2aAuth: "none", a2aPublished: published.value, maxTaskRuntimeSeconds: 300 });
  const grant = [{ ownerAccountId: USER, agentId: agent.agentId }];
  const tokens: Record<string, A2aClientIdentity> = {
    "vlu_token-a": { tokenId: "tok-a", userId: USER, agents: grant },
    "vlu_token-b": { tokenId: "tok-b", userId: USER, agents: grant },
    "vlu_token-none": { tokenId: "tok-none", userId: USER, agents: [] },
  };
  let server: A2aInboundServer | null = null;
  const approvalNotices: Array<{ taskId: string; ownerAccountId: string; approvals: Array<{ kind: string; tool: string; serverId: string; level: string; argsSummary: string }> }> = [];
  const makeServer = (base: string) => new A2aInboundServer({
    origin: base, service, store: service.a2aInbound(), publishedTtlMs: 0, pollMs: 40, watchMs: 100,
    authenticate: request => tokens[/^Bearer (\S+)$/u.exec(request.headers.get("authorization") ?? "")?.[1] ?? ""] ?? null,
    resolveAgent: () => view(),
    publishedAgent: id => id === agent.agentId && published.value ? { ownerAccountId: USER, view: view() } : null,
    onApprovalNeeded: notice => { approvalNotices.push(notice); },
  });
  const http = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 30, fetch: async request => (await server!.handle(request)) ?? new Response("nope", { status: 404 }) });
  cleanups.push(() => http.stop(true));
  const base = `http://127.0.0.1:${http.port}`;
  server = makeServer(base);
  service.setRunEventRetain(id => server!.retains(id));

  cleanups.push(() => server!.close());
  /** A parent-process restart without killing this one: the old server stops following, a new instance (empty memory) serves the same URL. */
  const restart = async (): Promise<A2aInboundServer> => {
    await server!.close();
    server = makeServer(base);
    service.setRunEventRetain(id => server!.retains(id));
    return server;
  };
  const rpcUrl = `${base}/a2a/agents/${agent.agentId}`;
  const clientFor = async (token: string) => {
    const fetchImpl = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const headers = new Headers(init?.headers); headers.set("Authorization", `Bearer ${token}`);
      return fetch(input, { ...init, headers });
    }) as typeof fetch;
    const factory = new ClientFactory(ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      transports: [new JsonRpcTransportFactory({ fetchImpl })], cardResolver: new DefaultAgentCardResolver({ fetchImpl }),
    }));
    return factory.createFromUrl(`${rpcUrl}/.well-known/agent-card.json`, ""); // the Card lives under the Agent's own path, so the full URL and no suffix
  };
  const message = (text: string, extra: Partial<Message> = {}): Message => ({
    messageId: randomUUID(), contextId: "", taskId: "", role: Role.ROLE_USER, parts: [{ content: { $case: "text", value: text }, metadata: undefined, filename: "", mediaType: "" }],
    metadata: undefined, extensions: [], referenceTaskIds: [], ...extra });
  const request = (msg: Message) => ({ tenant: "", message: msg, configuration: undefined, metadata: undefined });
  const until = async (id: string, pick: (view: PersonalTaskView) => boolean): Promise<PersonalTaskView> => {
    for (let i = 0; i < 800; i += 1) { const v = await service.task(USER, id); if (pick(v)) return v; await Bun.sleep(25); }
    throw new Error("timeout: " + (await service.task(USER, id)).status);
  };
  const inbound = service.a2aInbound();
  return { service, side, agent, scripts, hold, seen, driverCalls, published, base, rpcUrl, clientFor, message, request, until, inbound, server: server!, tokens, restart, approvalNotices };
}

const kindOf = (ev: StreamResponse): string => {
  const p = ev.payload;
  if (p?.$case === "task") return `task:${TaskState[p.value.status!.state]}`;
  if (p?.$case === "statusUpdate") return `status:${TaskState[p.value.status!.state]}`;
  if (p?.$case === "artifactUpdate") return `artifact:${p.value.artifact!.parts.map(part => part.content?.$case === "text" ? part.content.value : "").join("")}`;
  return p?.$case ?? "?";
};
const textOf = (m: Message | undefined): string => (m?.parts ?? []).map(p => p.content?.$case === "text" ? p.content.value : "").join("");
async function collect(stream: AsyncIterable<StreamResponse>, stopWhen?: (ev: StreamResponse) => Promise<boolean> | boolean): Promise<StreamResponse[]> {
  const out: StreamResponse[] = [];
  for await (const ev of stream) { out.push(ev); if (stopWhen !== undefined && await stopWhen(ev)) break; }
  return out;
}
const taskIdOf = (events: StreamResponse[]): string => { const t = events.find(e => e.payload?.$case === "task"); if (t?.payload?.$case !== "task") throw new Error("no task event"); return t.payload.value.id; };

test("1 the Card is public, names the real RPC URL, and carries no instructions, model or paths", async () => {
  const f = await fixture();
  const res = await fetch(`${f.rpcUrl}/.well-known/agent-card.json`);
  expect(res.status).toBe(200);
  const raw = await res.text();
  const card = JSON.parse(raw);
  expect(card.name).toBe("Assistant");
  expect(card.description).toBe("Helps with tasks");
  expect(card.supportedInterfaces).toEqual([expect.objectContaining({ url: f.rpcUrl, protocolBinding: "JSONRPC", protocolVersion: "1.0" })]);
  expect(card.capabilities).toMatchObject({ streaming: true });
  // Tags: specialty first, then strengths without repeating it; examples: the single example, then the list.
  expect(card.skills[0]).toMatchObject({ id: "default", tags: ["ops", "incident triage"], examples: ["Why is the queue stuck?", "Summarise last night's alerts"] });
  expect(JSON.stringify(card.securitySchemes)).toContain("bearer");
  for (const secret of ["SECRET-INSTRUCTIONS", "fixture:model", "Be brief", USER, tmpdir()]) expect(raw).not.toContain(secret);
  expect(await f.clientFor("vlu_token-a")).toBeDefined(); // the SDK client resolves the same Card and picks JSON-RPC
  expect((await fetch(`${f.base}/a2a/nothing`)).status).toBe(404);
  expect((await fetch(`${f.base}/other`)).status).toBe(404);
}, 60_000);

test("2 auth: no token 401, key without this Agent 403, wrong content type 415, unpublished 404 card and 403 RPC", async () => {
  const f = await fixture();
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ListTasks", params: {} });
  const post = (token: string | null, type = "application/json") => fetch(f.rpcUrl, { method: "POST", body,
    headers: { "content-type": type, "A2A-Version": "1.0", ...(token === null ? {} : { Authorization: `Bearer ${token}` }) } });
  const noToken = await post(null);
  expect(noToken.status).toBe(401);
  expect(noToken.headers.get("www-authenticate")).toBe("Bearer");
  expect((await post("vlu_unknown")).status).toBe(401);
  expect((await post("vlu_token-none")).status).toBe(403);
  expect((await post("vlu_token-a", "text/plain")).status).toBe(415);
  expect((await post("vlu_token-a")).status).toBe(200);
  const unknownMethod = await (await fetch(f.rpcUrl, { method: "POST", headers: { "content-type": "application/json", "A2A-Version": "1.0", Authorization: "Bearer vlu_token-a" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "CreateTaskPushNotificationConfig", params: {} }) })).json() as { error: { code: number } };
  expect(unknownMethod.error.code).toBe(-32601);
  f.published.value = false;
  expect((await fetch(`${f.rpcUrl}/.well-known/agent-card.json`)).status).toBe(404);
  expect((await post("vlu_token-a")).status).toBe(403);
}, 60_000);

test("3 streaming: SUBMITTED, WORKING, one committed artifact, COMPLETED; no partial body ever on the wire", async () => {
  const f = await fixture();
  const client = await f.clientFor("vlu_token-a");
  const events = await collect(client.sendMessageStream(f.request(f.message("MARK-3 please answer"))));
  const kinds = events.map(kindOf);
  expect(kinds[0]).toBe("task:TASK_STATE_SUBMITTED");
  expect(kinds).toContain("status:TASK_STATE_WORKING");
  expect(kinds.at(-1)).toBe("status:TASK_STATE_COMPLETED");
  const progress = events.filter(ev => ev.payload?.$case === "statusUpdate")
    .map(ev => textOf(ev.payload?.$case === "statusUpdate" ? ev.payload.value.status?.message : undefined));
  expect(progress).not.toContain("已开始处理本次请求。");
  // External A2A subscribers receive human-intent monologue from trace, never raw tool-stage chatter.
  expect(progress).toContain(PROGRESS);
  expect(progress).not.toContain("正在执行步骤");
  expect(progress).not.toContain("步骤已返回");
  const artifacts = kinds.filter(k => k.startsWith("artifact:"));
  expect(artifacts).toEqual([`artifact:${FINAL}`]);
  expect(kinds.indexOf(`artifact:${FINAL}`)).toBeLessThan(kinds.indexOf("status:TASK_STATE_COMPLETED"));
  for (const ev of events) if (ev.payload?.$case === "statusUpdate") expect(textOf(ev.payload.value.status?.message)).not.toContain("Final");
  const id = taskIdOf(events);
  const fetched = await client.getTask({ tenant: "", id, historyLength: 50 } as never);
  expect(TaskState[fetched.status!.state]).toBe("TASK_STATE_COMPLETED");
  expect(fetched.artifacts.map(a => textOf({ parts: a.parts } as Message))).toEqual([FINAL]);
  const row = f.inbound.get(id)!;
  expect(row.terminalProjected).toBe(true);
  expect(row.requestId).not.toBeNull();
  expect((await f.service.task(USER, row.requestId!)).request.source.provider).toBe("a2a");
}, 60_000);

test("4 input-required: the question is INPUT_REQUIRED, a follow-up on the same task completes it", async () => {
  const f = await fixture();
  const client = await f.clientFor("vlu_token-a");
  const events = await collect(client.sendMessageStream(f.request(f.message("MARK-4 need a project"))));
  const last = events.at(-1)!;
  expect(kindOf(last)).toBe("status:TASK_STATE_INPUT_REQUIRED");
  expect(last.payload?.$case === "statusUpdate" ? textOf(last.payload.value.status?.message) : "").toBe("Which project?");
  const task = events.find(e => e.payload?.$case === "task")!.payload!.value as Task;
  const row = f.inbound.get(task.id)!;
  expect(row.terminalProjected).toBe(false);
  expect(f.server.retains(row.requestId!)).toBe(true); // parked: its log stays
  const second = await client.sendMessage(f.request(f.message("Project Orion", { taskId: task.id, contextId: task.contextId })));
  expect("status" in second ? TaskState[(second as Task).status!.state] : "message").toBe("TASK_STATE_COMPLETED");
  expect(textOf({ parts: (second as Task).artifacts[0]!.parts } as Message)).toBe(FINAL);
  expect(f.inbound.get(task.id)!.terminalProjected).toBe(true);
  expect(f.server.retains(row.requestId!)).toBe(false);
  // A finished task takes no more input (SDK-level refusal, still the same task).
  await expect(client.sendMessage(f.request(f.message("again", { taskId: task.id, contextId: task.contextId })))).rejects.toBeDefined();
}, 60_000);

test("5 cancelTask on a running task: CANCELED on the wire and the personal task is cancelled", async () => {
  const f = await fixture();
  f.hold.add("MARK-5");
  const client = await f.clientFor("vlu_token-a");
  const events = await collect(client.sendMessageStream(f.request(f.message("MARK-5 slow"))), ev => kindOf(ev) === "status:TASK_STATE_WORKING");
  const id = taskIdOf(events);
  const canceled = await client.cancelTask({ tenant: "", id } as never);
  expect(TaskState[canceled.status!.state]).toBe("TASK_STATE_CANCELED");
  const row = f.inbound.get(id)!;
  expect((await f.until(row.requestId!, v => v.status === "cancelled")).status).toBe("cancelled");
  expect(f.inbound.get(id)!.terminalProjected).toBe(true);
  // Cancelling a finished task is refused by the protocol layer, not applied twice.
  expect((await client.cancelTask({ tenant: "", id } as never)).status!.state).toBe(TaskState.TASK_STATE_CANCELED);
  f.hold.clear();
}, 60_000);

test("6 isolation: another key sees TaskNotFound for get, cancel and subscribe, and its list is its own", async () => {
  const f = await fixture();
  const a = await f.clientFor("vlu_token-a");
  const b = await f.clientFor("vlu_token-b");
  const events = await collect(a.sendMessageStream(f.request(f.message("MARK-6 mine"))));
  const id = taskIdOf(events);
  const notFound = async (run: () => Promise<unknown>) => {
    let caught: unknown = null;
    try { const out = run(); await out; } catch (e) { caught = e; }
    expect(caught).not.toBeNull();
    const text = `${(caught as { name?: string }).name} ${(caught as { code?: number }).code} ${(caught as Error).message}`;
    expect(text).toMatch(/-32001|TaskNotFound/u);
    expect(text).not.toContain(id.slice(0, 8) + "_"); // no ids beyond what the caller sent
  };
  await notFound(() => b.getTask({ tenant: "", id, historyLength: 1 } as never));
  await notFound(() => b.cancelTask({ tenant: "", id } as never));
  await notFound(() => collect(b.resubscribeTask({ tenant: "", id } as never)));
  await notFound(() => b.sendMessage(f.request(f.message("hijack", { taskId: id }))));
  const listB = await b.listTasks({ tenant: "", contextId: "", status: 0, pageToken: "", statusTimestampAfter: undefined } as never);
  expect(listB.tasks).toEqual([]);
  const listA = await a.listTasks({ tenant: "", contextId: "", status: 0, pageToken: "", statusTimestampAfter: undefined } as never);
  expect(listA.tasks.map(t => t.id)).toEqual([id]);
  await collect(b.sendMessageStream(f.request(f.message("MARK-6 theirs"))));
  expect((await a.listTasks({ tenant: "", contextId: "", status: 0, pageToken: "", statusTimestampAfter: undefined } as never)).tasks).toHaveLength(1);
  expect((await b.listTasks({ tenant: "", contextId: "", status: 0, pageToken: "", statusTimestampAfter: undefined } as never)).tasks).toHaveLength(1);
}, 60_000);

test("7 replaying the same messageId returns the same task and starts no second personal task", async () => {
  const f = await fixture();
  const client = await f.clientFor("vlu_token-a");
  const msg = f.message("MARK-7 once");
  const first = await client.sendMessage(f.request(msg)) as Task;
  expect(TaskState[first.status!.state]).toBe("TASK_STATE_COMPLETED");
  const before = (await f.service.tasks(USER, 50)).length;
  const again = await client.sendMessage(f.request({ ...msg })) as Task;
  expect(again.id).toBe(first.id);
  expect(TaskState[again.status!.state]).toBe("TASK_STATE_COMPLETED");
  expect((await f.service.tasks(USER, 50)).length).toBe(before);
  // The same message id from another key is a different submission.
  const other = await (await f.clientFor("vlu_token-b")).sendMessage(f.request({ ...msg })) as Task;
  expect(other.id).not.toBe(first.id);
}, 60_000);

test("8 inbound permission denial ends the underlying task without executing the write", async () => {
  const f = await fixture();
  const client = await f.clientFor("vlu_token-a");
  let id = "";
  for await (const ev of client.sendMessageStream(f.request(f.message("MARK-8 write something")))) {
    if (ev.payload?.$case === "task") id = ev.payload.value.id;
    expect(kindOf(ev)).not.toBe("status:TASK_STATE_AUTH_REQUIRED");
  }
  const requestId = f.inbound.get(id)!.requestId!;
  const view = await f.until(requestId, v => v.status === "cancelled" || v.status === "failed");
  expect(view.approvals.some(a => a.state === "pending")).toBe(false);
  expect(f.driverCalls).toHaveLength(0);
}, 60_000);

test("9 SubscribeToTask on a running task: the snapshot first, then the later events", async () => {
  const f = await fixture();
  f.hold.add("MARK-9");
  const client = await f.clientFor("vlu_token-a");
  const first = await collect(client.sendMessageStream(f.request(f.message("MARK-9 slow"))), ev => kindOf(ev) === "status:TASK_STATE_WORKING");
  const id = taskIdOf(first); // the first connection is dropped here; the server keeps projecting
  const sub = client.resubscribeTask({ tenant: "", id } as never);
  const seen: string[] = [];
  let released = false;
  for await (const ev of sub) {
    seen.push(kindOf(ev));
    if (!released) { released = true; f.hold.clear(); }
  }
  expect(seen[0]).toMatch(/^task:TASK_STATE_(SUBMITTED|WORKING)$/u);
  expect(seen.at(-1)).toBe("status:TASK_STATE_COMPLETED");
  expect(seen).toContain(`artifact:${FINAL}`);
  expect(TaskState[(await client.getTask({ tenant: "", id, historyLength: 1 } as never)).status!.state]).toBe("TASK_STATE_COMPLETED");
}, 60_000);

test("10 retention: a task is retained until its terminal is projected, and pruning honours it", async () => {
  const f = await fixture();
  const created = await f.service.createTask(USER, { agent: { ownerAccountId: USER, agentId: f.agent.agentId, revision: 1 }, input: "MARK-10 local", idempotencyKey: randomUUID() });
  const requestId = created.request.requestId;
  await f.until(requestId, v => v.status === "completed");
  expect(f.service.runEventLog.terminal(requestId)).not.toBeNull();
  // An inbound row bound to a finished personal task whose terminal has not been projected yet.
  f.inbound.upsertTask({ taskId: "inbound-1", contextId: "ctx", tokenId: "tok-a", userId: USER, ownerAccountId: USER, agentId: f.agent.agentId,
    requestId, messageId: "m-10", taskJson: JSON.stringify({ id: "inbound-1", contextId: "ctx", status: { state: "TASK_STATE_WORKING" }, artifacts: [], history: [] }), state: "TASK_STATE_WORKING" });
  expect(f.server.retains(requestId)).toBe(true);
  expect(f.inbound.activeRequestIds().has(requestId)).toBe(true);
  const farFuture = Date.now() + 40 * 86_400_000;
  f.service.runEventLog.prune(farFuture);
  expect(f.service.runEventLog.terminal(requestId)).not.toBeNull();
  f.inbound.setProjection("inbound-1", 99, true);
  expect(f.server.retains(requestId)).toBe(false);
  f.service.runEventLog.prune(farFuture);
  expect(f.service.runEventLog.terminal(requestId)).toBeNull();
}, 60_000);

test("12 published revisions are announced: json as a data part, a file as one url part behind a short-lived object link", async () => {
  const f = await fixture();
  const client = await f.clientFor("vlu_token-a");
  const events = await collect(client.sendMessageStream(f.request(f.message("MARK-9 publish things"))));
  const updates = events.flatMap(e => e.payload?.$case === "artifactUpdate" ? [e.payload.value.artifact!] : []);
  const json = updates.find(a => a.name === "findings")!;
  const file = updates.find(a => a.name === "evidence.bin")!;
  expect(json.parts).toHaveLength(1);
  expect(json.parts[0]!.content).toEqual({ $case: "data", value: { open: 2, hosts: ["a", "b"] } });
  expect(json.description).toBe("structured findings");
  const meta = (a: typeof json) => (a.metadata as { voxloom: Record<string, unknown> }).voxloom;
  expect(meta(json)).toMatchObject({ revision_id: json.artifactId, kind: "json", source: { machine: "m1" } });
  expect(meta(json).sha256).toMatch(/^[0-9a-f]{64}$/);
  // the final answer artifact is still there and distinguishable
  expect(updates.some(a => a.name === "result" && a.parts[0]!.content?.$case === "text")).toBe(true);
  expect(kindOf(events.at(-1)!)).toBe("status:TASK_STATE_COMPLETED");
  // artifacts were announced before the terminal status
  const order = events.map(kindOf);
  expect(order.indexOf("status:TASK_STATE_COMPLETED")).toBeGreaterThan(order.findIndex(k => k.startsWith("artifact:")));

  expect(file.parts).toHaveLength(1);
  const part = file.parts[0]!;
  expect(part.content?.$case).toBe("url");
  expect(part.filename).toBe("evidence.bin");
  expect(part.mediaType).toBe("application/x-voxloom-test");
  expect(meta(file)).toMatchObject({ revision_id: file.artifactId, kind: "file", size_bytes: FILE_BYTES.length });
  const url = (part.content as { value: string }).value;
  expect(url).toMatch(new RegExp(`^${f.base}/a2a/artifacts/[A-Za-z0-9_-]{43}$`));
  // the link carries neither a path nor a credential
  expect(url).not.toContain(tmpdir());

  const first = await fetch(url); // no Authorization: the token is the capability
  expect(first.status).toBe(200);
  expect(first.headers.get("content-type")).toBe("application/x-voxloom-test");
  expect(first.headers.get("content-disposition")).toBe('attachment; filename="evidence.bin"');
  expect(first.headers.get("cache-control")).toBe("no-store");
  expect(first.headers.get("x-content-type-options")).toBe("nosniff");
  expect(Buffer.from(await first.arrayBuffer()).equals(FILE_BYTES)).toBe(true);
  expect(createHash("sha256").update(FILE_BYTES).digest("hex")).toBe(meta(file).sha256 as string);
  expect((await fetch(url)).status).toBe(200); // repeatable within the TTL

  const forged = `${f.base}/a2a/artifacts/${"A".repeat(43)}`;
  expect((await fetch(forged)).status).toBe(404);
  expect((await fetch(`${f.base}/a2a/artifacts/short`)).status).toBe(404);
  expect((await fetch(url, { method: "POST" })).status).toBe(405);

  expect(f.service.a2aArtifactLinks().revokeForRevision(file.artifactId, Date.now())).toBe(1);
  expect((await fetch(url)).status).toBe(404); // revocation only stops future downloads
  expect((await fetch(url)).status).toBe(404);
}, 60_000);

test("13 a revision is announced once: a later poll or a follow-up does not repeat it, and the projection survives in the row", async () => {
  const f = await fixture();
  const client = await f.clientFor("vlu_token-a");
  const events = await collect(client.sendMessageStream(f.request(f.message("MARK-9 publish things"))));
  const id = taskIdOf(events);
  const record = f.inbound.get(id)!;
  expect(f.inbound.projectedRevisions(id).size).toBe(2);
  expect(f.service.artifactsFor(record.requestId!).map(r => r.revisionId).sort()).toEqual([...f.inbound.projectedRevisions(id)].sort());
  f.inbound.markRevisionProjected(id, [...f.inbound.projectedRevisions(id)][0]!);
  expect(f.inbound.projectedRevisions(id).size).toBe(2);
  const task = await client.getTask({ tenant: "", id, historyLength: 0, metadata: undefined } as never);
  expect(task.artifacts.filter(a => a.name === "evidence.bin")).toHaveLength(1);
}, 60_000);

// ---- H1: restart resilience (inbound) ----
const started = async (f: Awaited<ReturnType<typeof fixture>>, marker: string) => {
  f.hold.add(marker);
  const client = await f.clientFor("vlu_token-a");
  const first = await collect(client.sendMessageStream(f.request(f.message(`${marker} slow`))), ev => kindOf(ev) === "status:TASK_STATE_WORKING");
  const id = taskIdOf(first); // the first connection is dropped here
  const row = f.inbound.get(id)!;
  expect(row.requestId).not.toBeNull();
  return { client, id, requestId: row.requestId! };
};
const stateOfTask = async (client: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>["clientFor"]>>, id: string) =>
  TaskState[(await client.getTask({ tenant: "", id, historyLength: 10 } as never)).status!.state];

test("14 restart: a task that finished while the server was down is projected to COMPLETED with its answer, and is no longer retained", async () => {
  const f = await fixture();
  const { client, id, requestId } = await started(f, "MARK-14");
  await f.restart(); // the old server stops following; the personal task keeps running
  f.hold.clear();
  await f.until(requestId, v => v.status === "completed");
  expect(f.inbound.get(id)!.terminalProjected).toBe(false);
  const second = await f.restart();
  expect(second.retains(requestId)).toBe(true);
  expect(await second.resume()).toEqual({ scanned: 1, projected: 1, resumed: 0, skipped: 0 });
  const task = await client.getTask({ tenant: "", id, historyLength: 10 } as never);
  expect(TaskState[task.status!.state]).toBe("TASK_STATE_COMPLETED");
  expect(task.artifacts.flatMap(a => a.parts.map(p => p.content?.$case === "text" ? p.content.value : ""))).toContain(FINAL);
  expect(f.inbound.get(id)!.terminalProjected).toBe(true);
  expect(second.retains(requestId)).toBe(false);
  // e: nothing is left to do, a second pass is a no-op
  expect(await second.resume()).toEqual({ scanned: 0, projected: 0, resumed: 0, skipped: 0 });
  expect((await client.getTask({ tenant: "", id, historyLength: 10 } as never)).artifacts).toHaveLength(task.artifacts.length);
}, 60_000);

test("15 restart: a task still running is followed by the new instance, which finishes the projection", async () => {
  const f = await fixture();
  const { client, id } = await started(f, "MARK-15");
  const second = await f.restart();
  expect(await second.resume()).toEqual({ scanned: 1, projected: 0, resumed: 1, skipped: 0 });
  expect(await second.resume()).toMatchObject({ resumed: 0, projected: 0 }); // already followed: not started twice
  expect(await stateOfTask(client, id)).not.toBe("TASK_STATE_COMPLETED");
  f.hold.clear();
  for (let i = 0; i < 200 && f.inbound.get(id)!.terminalProjected === false; i += 1) await Bun.sleep(50);
  expect(await stateOfTask(client, id)).toBe("TASK_STATE_COMPLETED");
  expect(f.inbound.get(id)!.terminalProjected).toBe(true);
}, 60_000);

test("16 restart: SubscribeToTask on a resumed running task gets the stored snapshot, then the later events", async () => {
  const f = await fixture();
  const { client, id } = await started(f, "MARK-16");
  const second = await f.restart();
  await second.resume();
  const seen: string[] = [];
  let released = false;
  for await (const ev of client.resubscribeTask({ tenant: "", id } as never)) {
    seen.push(kindOf(ev));
    if (!released) { released = true; f.hold.clear(); }
  }
  expect(seen[0]).toMatch(/^task:TASK_STATE_(SUBMITTED|WORKING)$/u);
  expect(seen).toContain(`artifact:${FINAL}`);
  expect(seen.at(-1)).toBe("status:TASK_STATE_COMPLETED");
  expect(await stateOfTask(client, id)).toBe("TASK_STATE_COMPLETED");
}, 60_000);

test("17 restart: a row whose admission never recorded a personal task becomes REJECTED; a parked question is left alone", async () => {
  const f = await fixture();
  const base = { contextId: "ctx", tokenId: "tok-a", userId: USER, ownerAccountId: USER, agentId: f.agent.agentId };
  const json = (id: string, state: string) => JSON.stringify({ id, contextId: "ctx", status: { state }, artifacts: [], history: [] });
  f.inbound.upsertTask({ ...base, taskId: "orphan-1", requestId: null, messageId: "m-17a", taskJson: json("orphan-1", "TASK_STATE_SUBMITTED"), state: "TASK_STATE_SUBMITTED" });
  f.inbound.upsertTask({ ...base, taskId: "parked-1", requestId: null, messageId: "m-17b", taskJson: json("parked-1", "TASK_STATE_INPUT_REQUIRED"), state: "TASK_STATE_INPUT_REQUIRED" });
  const second = await f.restart();
  expect(await second.resume()).toEqual({ scanned: 2, projected: 0, resumed: 0, skipped: 1 });
  const client = await f.clientFor("vlu_token-a");
  expect(await stateOfTask(client, "orphan-1")).toBe("TASK_STATE_REJECTED");
  expect(f.inbound.get("orphan-1")!.terminalProjected).toBe(true);
  expect(f.inbound.get("parked-1")).toMatchObject({ state: "TASK_STATE_INPUT_REQUIRED", terminalProjected: false });
}, 60_000);

// ---------------------------------------------------------------- H2 inbound files

const filePart = (content: { $case: "raw"; value: Buffer } | { $case: "url"; value: string }, filename: string, mediaType: string): Message["parts"][number] =>
  ({ content, metadata: undefined, filename, mediaType });
const withParts = (f: Awaited<ReturnType<typeof fixture>>, text: string, ...files: Message["parts"]): Message => {
  const base = f.message(text);
  return { ...base, parts: [...(text === "" ? [] : base.parts), ...files] };
};
const CSV = "host,threads\nweb-1,812\nweb-2,40\n";
function fileServer() {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
    const path = new URL(request.url).pathname;
    seenAuth.push(request.headers.get("authorization"));
    if (path === "/ok.csv") return new Response(CSV, { headers: { "Content-Type": "text/csv; charset=utf-8" } });
    if (path === "/redirect") return new Response(null, { status: 302, headers: { Location: "/ok.csv" } });
    return new Response("no", { status: 404 });
  } });
  cleanups.push(() => server.stop(true));
  return { base: `http://127.0.0.1:${server.port}` };
}
const seenAuth: Array<string | null> = [];
const revisionsOf = (f: Awaited<ReturnType<typeof fixture>>, requestId: string) => f.service.artifactStore()!.list(requestId, { limit: 50 });

test("18 a raw file part is imported: the Agent lists and reads it; the revision is external and produced by the A2A task", async () => {
  const f = await fixture();
  const client = await f.clientFor("vlu_token-a");
  const done = await client.sendMessage(f.request(withParts(f, "MARK-20 analyse the samples",
    filePart({ $case: "raw", value: Buffer.from(CSV) }, "../samples.csv", "text/csv"))));
  const task = done as Task;
  expect(TaskState[task.status!.state]).toBe("TASK_STATE_COMPLETED");
  const row = f.inbound.get(task.id)!;
  expect(f.seen.input["MARK-20"]).toContain("可读取的产物：samples.csv revision_id=");
  expect(f.seen.results.join("\n")).toContain("samples.csv"); // agent_artifacts.list saw it
  expect(f.seen.files).toContain(CSV); // agent_artifacts.read(materialize) delivered the bytes
  const [rev] = revisionsOf(f, row.requestId!);
  expect(rev).toMatchObject({ name: "samples.csv", mediaType: "text/csv", kind: "file", producerRequestId: task.id, callId: null });
  expect(rev!.source).toMatchObject({ remote: { task_id: task.id } });
  expect(f.service.artifactStore()!.toView(rev!, row.requestId!).origin).toBe("external");
  // the imported file is the client's input, not the task's output: it is not announced back
  expect((task.artifacts ?? []).map(a => a.name)).toEqual(["result"]);
}, 60_000);

test("19 a loopback url file part is fetched without credentials; a private host stays an external reference and the task still runs", async () => {
  const f = await fixture();
  const files = fileServer();
  const client = await f.clientFor("vlu_token-a");
  const ok = await client.sendMessage(f.request(withParts(f, "MARK-20 use the url", filePart({ $case: "url", value: `${files.base}/ok.csv?sig=SECRET` }, "", ""))));
  expect(TaskState[(ok as Task).status!.state]).toBe("TASK_STATE_COMPLETED");
  const [rev] = revisionsOf(f, f.inbound.get((ok as Task).id)!.requestId!);
  expect(rev).toMatchObject({ name: "attachment-1", mediaType: "text/csv" });
  expect(f.seen.files).toContain(CSV);
  expect(seenAuth.every(value => value === null)).toBe(true);
  expect(JSON.stringify(rev!.source)).not.toContain("SECRET"); // the query string is never kept

  const before = seenAuth.length;
  const refused = await client.sendMessage(f.request(withParts(f, "MARK-22 private host", filePart({ $case: "url", value: "http://10.0.0.5/ok.csv" }, "x.csv", "text/csv"))));
  expect(TaskState[(refused as Task).status!.state]).toBe("TASK_STATE_COMPLETED");
  expect(seenAuth.length).toBe(before); // not even requested
  expect(revisionsOf(f, f.inbound.get((refused as Task).id)!.requestId!)).toEqual([]);
  expect(f.seen.input["MARK-22"]).toContain("外部引用（未导入）：x.csv");
}, 60_000);

test("20 a redirecting url is not followed", async () => {
  const f = await fixture();
  const files = fileServer();
  const client = await f.clientFor("vlu_token-a");
  const task = await client.sendMessage(f.request(withParts(f, "MARK-22 redirect", filePart({ $case: "url", value: `${files.base}/redirect` }, "r.csv", "text/csv")))) as Task;
  expect(TaskState[task.status!.state]).toBe("TASK_STATE_COMPLETED");
  expect(revisionsOf(f, f.inbound.get(task.id)!.requestId!)).toEqual([]);
  expect(f.seen.input["MARK-22"]).toContain("外部引用（未导入）：r.csv");
}, 60_000);

test("21 an oversize raw part is only a reference next to text; alone it rejects the message", async () => {
  const f = await fixture();
  const client = await f.clientFor("vlu_token-a");
  const big = Buffer.alloc(AGENT_ARTIFACT_LIMITS.fileMaxBytes + 1);
  const withText = await client.sendMessage(f.request(withParts(f, "MARK-22 big file", filePart({ $case: "raw", value: big }, "big.bin", "application/octet-stream")))) as Task;
  expect(TaskState[withText.status!.state]).toBe("TASK_STATE_COMPLETED");
  expect(revisionsOf(f, f.inbound.get(withText.id)!.requestId!)).toEqual([]);
  expect(f.seen.input["MARK-22"]).toContain("外部引用（未导入）：big.bin");
  const alone = await client.sendMessage(f.request(withParts(f, "", filePart({ $case: "raw", value: big }, "big.bin", "application/octet-stream")))) as Task;
  expect(TaskState[alone.status!.state]).toBe("TASK_STATE_REJECTED");
  expect(textOf(alone.status!.message)).toBe("附件无法导入且没有文字说明");
  expect(f.inbound.get(alone.id)!.requestId).toBeNull();
}, 60_000);

test("22 a reply with a raw part on an INPUT_REQUIRED task: the resumed task can read the new revision", async () => {
  const f = await fixture();
  const client = await f.clientFor("vlu_token-a");
  const first = await collect(client.sendMessageStream(f.request(f.message("MARK-21 need data"))));
  expect(kindOf(first.at(-1)!)).toBe("status:TASK_STATE_INPUT_REQUIRED");
  const task = first.find(e => e.payload?.$case === "task")!.payload!.value as Task;
  const second = await client.sendMessage(f.request({ ...withParts(f, "here it is", filePart({ $case: "raw", value: Buffer.from(CSV) }, "answer.csv", "text/csv")), taskId: task.id, contextId: task.contextId })) as Task;
  expect(TaskState[second.status!.state]).toBe("TASK_STATE_COMPLETED");
  expect(f.seen.files).toContain(CSV);
  const row = f.inbound.get(task.id)!;
  const [rev] = revisionsOf(f, row.requestId!);
  expect(rev).toMatchObject({ name: "answer.csv", producerRequestId: task.id });
}, 60_000);

// ---- H3: question/reply consistency ----
const parked = async (f: Awaited<ReturnType<typeof fixture>>) => {
  const client = await f.clientFor("vlu_token-a");
  const events = await collect(client.sendMessageStream(f.request(f.message("MARK-4 need a project"))));
  expect(kindOf(events.at(-1)!)).toBe("status:TASK_STATE_INPUT_REQUIRED");
  const task = events.find(e => e.payload?.$case === "task")!.payload!.value as Task;
  return { client, task, requestId: f.inbound.get(task.id)!.requestId! };
};
const waitFor = async (check: () => Promise<boolean> | boolean, ms = 6000) => { for (let i = 0; i < ms / 50 && !(await check()); i += 1) await Bun.sleep(50); };

test("23 an answer given in the Console is projected: a subscriber sees WORKING, the artifact and COMPLETED", async () => {
  const f = await fixture();
  const { client, task, requestId } = await parked(f);
  const seen: string[] = [];
  const subscriber = (async () => { for await (const ev of client.resubscribeTask({ tenant: "", id: task.id } as never)) seen.push(kindOf(ev)); })();
  await waitFor(() => seen.length > 0);
  expect(seen[0]).toBe("task:TASK_STATE_INPUT_REQUIRED");
  const view = await f.service.task(USER, requestId);
  expect(view.status).toBe("waiting_for_input");
  await f.service.replyTask(USER, requestId, view.request.revision, "Project Orion");
  await waitFor(async () => await stateOfTask(client, task.id) === "TASK_STATE_COMPLETED");
  expect(await stateOfTask(client, task.id)).toBe("TASK_STATE_COMPLETED");
  await subscriber;
  expect(seen).toContain("status:TASK_STATE_WORKING");
  expect(seen).toContain(`artifact:${FINAL}`);
  expect(seen.at(-1)).toBe("status:TASK_STATE_COMPLETED");
  expect(f.inbound.get(task.id)!.terminalProjected).toBe(true);
}, 60_000);

test("24 a cancel in the Console is projected as CANCELED", async () => {
  const f = await fixture();
  const { client, task, requestId } = await parked(f);
  await f.service.cancelTask(USER, requestId);
  await waitFor(async () => await stateOfTask(client, task.id) === "TASK_STATE_CANCELED");
  expect(await stateOfTask(client, task.id)).toBe("TASK_STATE_CANCELED");
  expect(f.inbound.get(task.id)!.terminalProjected).toBe(true);
}, 60_000);

test("25 the same follow-up messageId twice returns the same Task and replies to the personal task once", async () => {
  const f = await fixture();
  const { client, task } = await parked(f);
  const reply = f.message("Project Orion", { taskId: task.id, contextId: task.contextId });
  const first = await client.sendMessage(f.request(reply)) as Task;
  expect(TaskState[first.status!.state]).toBe("TASK_STATE_COMPLETED");
  const asked = f.seen.count["MARK-4"];
  const again = await client.sendMessage(f.request({ ...reply })) as Task; // also after the task finished: the answer is the snapshot, not a terminal-state error
  expect(again.id).toBe(first.id);
  expect(TaskState[again.status!.state]).toBe("TASK_STATE_COMPLETED");
  expect(f.seen.count["MARK-4"]).toBe(asked);
  expect(asked).toBe(2); // the question turn and the one resumed turn
  expect(again.history.filter(m => m.messageId === reply.messageId)).toHaveLength(1);
}, 60_000);

test("26 a second, different reply while one is being applied gets -32004 reply_in_flight; the first completes", async () => {
  const f = await fixture();
  const { client, task } = await parked(f);
  f.hold.add("MARK-4"); // the resumed turn waits, so the first reply stays in flight
  const params = (text: string) => ({ message: { messageId: randomUUID(), role: "ROLE_USER", parts: [{ text }], taskId: task.id, contextId: task.contextId } });
  const headers = { Authorization: "Bearer vlu_token-a" };
  const first = client.sendMessage(f.request(f.message("Project Orion", { taskId: task.id, contextId: task.contextId })));
  await waitFor(() => (f.seen.count["MARK-4"] ?? 0) >= 2);
  const refused = await (await rpcPost(f.rpcUrl, "SendMessage", params("Project Vega"), headers)).json() as { error?: { code: number; message: string } };
  expect(refused.error).toMatchObject({ code: -32004, message: "reply_in_flight" });
  const streamed = await (await rpcPost(f.rpcUrl, "SendStreamingMessage", params("Project Vega"), headers)).text();
  expect(streamed).toContain("-32004");
  f.hold.clear();
  expect(TaskState[((await first) as Task).status!.state]).toBe("TASK_STATE_COMPLETED");
  expect(f.seen.count["MARK-4"]).toBe(2);
}, 60_000);

test("27 the same first messageId sent concurrently: one task, one personal task", async () => {
  const f = await fixture();
  const client = await f.clientFor("vlu_token-a");
  const msg = f.message("MARK-7 once");
  const [a, b] = await Promise.all([client.sendMessage(f.request(msg)), client.sendMessage(f.request({ ...msg }))]) as [Task, Task];
  expect(b.id).toBe(a.id);
  expect(f.inbound.listForToken("tok-a", { limit: 50 })).toHaveLength(1);
  expect((await f.service.tasks(USER, 50)).length).toBe(1);
}, 60_000);

test("28 inbound permission denial reports a safe reason to the caller without notifying the owner", async () => {
  const f = await fixture();
  const client = await f.clientFor("vlu_token-a");
  let last: StreamResponse | undefined;
  for await (const ev of client.sendMessageStream(f.request(f.message("MARK-8 write something")))) {
    last = ev;
    expect(f.approvalNotices).toHaveLength(0);
  }
  const status = last?.payload?.$case === "statusUpdate" ? last.payload.value.status : undefined;
  expect(status?.state).toBe(TaskState.TASK_STATE_FAILED);
  expect(textOf(status?.message)).toContain("权限不足");
  const data = status?.message?.parts.find(p => p.content?.$case === "data")?.content;
  expect(data?.$case === "data" && data.value).toEqual({ reason: "permission_denied" });
}, 60_000);

test("29 multi-turn A2A within the same contextId reuses the durable session, while distinct contexts and callers stay isolated", async () => {
  const f = await fixture();
  const a = await f.clientFor("vlu_token-a");
  const b = await f.clientFor("vlu_token-b");
  const ctx1 = `ctx-${randomUUID()}`;
  const ctx2 = `ctx-${randomUUID()}`;
  const t1 = await a.sendMessage(f.request(f.message("MARK-30 first turn mentions nvfp4 gemm", { contextId: ctx1 }))) as Task;
  expect(TaskState[t1.status!.state]).toBe("TASK_STATE_COMPLETED");
  const t2 = await a.sendMessage(f.request(f.message("MARK-31 follow up on previous topic", { contextId: ctx1 }))) as Task;
  expect(TaskState[t2.status!.state]).toBe("TASK_STATE_COMPLETED");
  // Turn 2 in the same (token, contextId) sees Turn 1's conversation history in the resumed runtime session.
  expect(f.seen.input["MARK-31"]).toContain("nvfp4 gemm");
  // Different contextId for the same caller starts a clean session without Turn 1.
  const t3 = await a.sendMessage(f.request(f.message("MARK-32 brand new context", { contextId: ctx2 }))) as Task;
  expect(TaskState[t3.status!.state]).toBe("TASK_STATE_COMPLETED");
  expect(f.seen.input["MARK-32"]).not.toContain("nvfp4 gemm");
  // Different caller reusing the exact same contextId string also starts a clean isolated session.
  const t4 = await b.sendMessage(f.request(f.message("MARK-33 another caller same contextId", { contextId: ctx1 }))) as Task;
  expect(TaskState[t4.status!.state]).toBe("TASK_STATE_COMPLETED");
  expect(f.seen.input["MARK-33"]).not.toContain("nvfp4 gemm");
}, 60_000);

test("30 concurrent new task on the same A2A contextId is rejected cleanly as conversation_busy without corrupting the active turn", async () => {
  const f = await fixture();
  f.hold.add("MARK-34");
  const a = await f.clientFor("vlu_token-a");
  const ctx1 = `ctx-${randomUUID()}`;
  const firstEvents = await collect(a.sendMessageStream(f.request(f.message("MARK-34 slow turn", { contextId: ctx1 }))), ev => kindOf(ev) === "status:TASK_STATE_WORKING");
  const firstId = taskIdOf(firstEvents);
  const busy = await a.sendMessage(f.request(f.message("MARK-35 concurrent same context", { contextId: ctx1 }))) as Task;
  expect(TaskState[busy.status!.state]).toBe("TASK_STATE_REJECTED");
  expect(textOf(busy.status!.message)).toContain("仍在处理中");
  f.hold.clear();
  for (let i = 0; i < 200 && f.inbound.get(firstId)!.terminalProjected === false; i += 1) await Bun.sleep(50);
  expect(await stateOfTask(a, firstId)).toBe("TASK_STATE_COMPLETED");
  // Once the first turn completes, the next turn on the same contextId succeeds.
  const after = await a.sendMessage(f.request(f.message("MARK-36 after completion", { contextId: ctx1 }))) as Task;
  expect(TaskState[after.status!.state]).toBe("TASK_STATE_COMPLETED");
  expect(f.seen.input["MARK-36"]).toContain("MARK-34 slow turn");
}, 60_000);

// S2-E: agent_call to a remote A2A Agent, end to end. Real in-process RuntimeHost + PersonalToolsService + control store;
// the model is scripted and the remote peer is a reference A2A server (SDK DefaultRequestHandler on Bun.serve).
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Role, TaskState } from "@a2a-js/sdk";
import type { AgentCard, Message, Part, Task } from "@a2a-js/sdk";
import { AgentEvent, DefaultRequestHandler, InMemoryTaskStore, JsonRpcTransportHandler, defaultServerCallContextBuilder, validateVersion } from "@a2a-js/sdk/server";
import type { AgentExecutor, ExecutionEventBus, RequestContext } from "@a2a-js/sdk/server";
import type { llmGateway } from "@aerie/agent-core";
import { AGENT_ARTIFACT_LIMITS } from "../src/accounts/personal-tools/agent-artifact-protocol.ts";
import type { AgentCallState } from "../src/accounts/personal-tools/agent-call-protocol.ts";
import { AgentCallCoordinator } from "../src/accounts/personal-tools/agent-calls.ts";
import { A2aCallAdapter, POLL_MAX_CONSECUTIVE_FAILURES, validateCardUrl } from "../src/accounts/personal-tools/a2a-client.ts";
import type { CallableAgent } from "../src/accounts/personal-tools/agent-calls.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import type { PersonalTaskView } from "../src/accounts/personal-tools/http-contract.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

// ---------------------------------------------------------------- reference A2A peer
const textOf = (m: Message | undefined): string => (m?.parts ?? []).map(p => p.content?.$case === "text" ? p.content.value : "").join("");
const reply = (ctx: RequestContext, text: string): Message => ({ messageId: randomUUID(), contextId: ctx.contextId, taskId: ctx.taskId, role: Role.ROLE_AGENT,
  parts: [{ content: { $case: "text", value: text }, metadata: undefined, filename: "", mediaType: "" }], metadata: undefined, extensions: [], referenceTaskIds: [] });

class PeerExecutor implements AgentExecutor {
  hanging = new Map<string, () => void>();
  cancelled: string[] = [];
  received: string[] = [];
  receivedParts: Part[][] = [];
  /** URLs the "arts" scenario points at; set by the test once the servers are up. */
  urls = { same: "", httpsOther: "", httpOther: "" };
  async execute(ctx: RequestContext, bus: ExecutionEventBus): Promise<void> {
    const text = textOf(ctx.userMessage);
    this.received.push(text);
    this.receivedParts.push([...ctx.userMessage.parts]);
    const now = new Date().toISOString();
    const status = (state: TaskState, message?: Message) => AgentEvent.statusUpdate({ taskId: ctx.taskId, contextId: ctx.contextId, status: { state, message, timestamp: now }, metadata: undefined } as never);
    if (text.startsWith("direct")) { bus.publish(AgentEvent.message({ ...reply(ctx, "direct reply"), taskId: "" })); return; }
    if (ctx.task === undefined) bus.publish(AgentEvent.task({ id: ctx.taskId, contextId: ctx.contextId, status: { state: TaskState.TASK_STATE_SUBMITTED, message: undefined, timestamp: now }, artifacts: [], history: [ctx.userMessage], metadata: undefined } as Task));
    else bus.publish(AgentEvent.task(ctx.task));
    bus.publish(status(TaskState.TASK_STATE_WORKING));
    if (text.startsWith("ask") && ctx.task === undefined) { bus.publish(status(TaskState.TASK_STATE_INPUT_REQUIRED, reply(ctx, "which host?"))); return; }
    if (text.startsWith("hang")) {
      await new Promise<void>(resolve => { this.hanging.set(ctx.taskId, resolve); });
      bus.publish(status(TaskState.TASK_STATE_CANCELED));
      return;
    }
    if (text.startsWith("later")) {
      // Works until the test releases it (or the caller cancels it), then answers like the echo scenario.
      await new Promise<void>(resolve => { this.hanging.set(ctx.taskId, resolve); });
      if (this.cancelled.includes(ctx.taskId)) { bus.publish(status(TaskState.TASK_STATE_CANCELED)); return; }
      bus.publish(AgentEvent.artifactUpdate({ taskId: ctx.taskId, contextId: ctx.contextId, artifact: { artifactId: "a1", name: "echo", description: "", parts: [{ content: { $case: "text", value: `echo:${text}` }, metadata: undefined, filename: "", mediaType: "" }], metadata: undefined, extensions: [] }, append: false, lastChunk: true, metadata: undefined } as never));
      bus.publish(status(TaskState.TASK_STATE_COMPLETED));
      return;
    }
    if (text.startsWith("arts")) {
      const part = (content: Part["content"], filename = "", mediaType = ""): Part => ({ content, metadata: undefined, filename, mediaType });
      const art = (artifactId: string, name: string, parts: Part[]) => bus.publish(AgentEvent.artifactUpdate({ taskId: ctx.taskId, contextId: ctx.contextId,
        artifact: { artifactId, name, description: `desc ${name}`, parts, metadata: undefined, extensions: [] }, append: false, lastChunk: true, metadata: undefined } as never));
      art("a-raw", "blob.bin", [part({ $case: "raw", value: Buffer.from([1, 2, 3]) }, "blob.bin", "application/octet-stream")]);
      art("a-same", "same.bin", [part({ $case: "url", value: this.urls.same }, "same.bin", "application/x-same")]);
      art("a-https", "other https", [part({ $case: "url", value: this.urls.httpsOther }, "other.bin", "application/octet-stream")]);
      art("a-http", "other http", [part({ $case: "url", value: this.urls.httpOther }, "elsewhere.bin", "application/octet-stream")]);
      art("a-big", "too big", [part({ $case: "raw", value: Buffer.alloc(AGENT_ARTIFACT_LIMITS.fileMaxBytes + 1, 7) }, "big.bin", "application/octet-stream")]);
      art("a-data", "datum", [part({ $case: "data", value: { k: 1, nested: { ok: true } } })]);
      art("a-text", "summary", [part({ $case: "text", value: "peer summary" })]);
      // A second, different text artifact: with several texts none of them is "the answer", so both become revisions.
      art("a-notes", "notes", [part({ $case: "text", value: "peer notes" })]);
      bus.publish(status(TaskState.TASK_STATE_COMPLETED));
      return;
    }
    bus.publish(AgentEvent.artifactUpdate({ taskId: ctx.taskId, contextId: ctx.contextId, artifact: { artifactId: "a1", name: "echo", description: "", parts: [{ content: { $case: "text", value: `echo:${text}` }, metadata: undefined, filename: "", mediaType: "" }], metadata: undefined, extensions: [] }, append: false, lastChunk: true, metadata: undefined } as never));
    bus.publish(status(TaskState.TASK_STATE_COMPLETED));
  }
  async cancelTask(taskId: string): Promise<void> { this.cancelled.push(taskId); this.hanging.get(taskId)?.(); }
}

function peer(options: { bearer?: boolean; streaming?: boolean; failGetTaskAfter?: number } = {}) {
  const executor = new PeerExecutor();
  let port = 0;
  const card = (): AgentCard => ({
    name: "peer", description: "reference peer", version: "0.0.1", provider: undefined, documentationUrl: undefined,
    supportedInterfaces: [{ url: `http://127.0.0.1:${port}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0", tenant: "" }],
    capabilities: { streaming: options.streaming ?? true, pushNotifications: false, extensions: [], extendedAgentCard: false },
    securitySchemes: {}, securityRequirements: [], defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"],
    skills: [{ id: "echo", name: "echo", description: "echo", tags: ["t"], examples: [], inputModes: [], outputModes: [], securityRequirements: [] }], signatures: [],
  } as unknown as AgentCard);
  const store = new InMemoryTaskStore();
  const rpc = new JsonRpcTransportHandler(new DefaultRequestHandler(card(), store, executor));
  const seenAuth: Array<string | null> = [];
  const fileHits: Array<{ path: string; auth: string | null }> = [];
  const getTaskCalls = { count: 0 };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      seenAuth.push(req.headers.get("authorization"));
      if (url.pathname.startsWith("/files/")) {
        fileHits.push({ path: url.pathname, auth: req.headers.get("authorization") });
        return new Response(Buffer.from([9, 8, 7]), { headers: { "content-type": "application/x-served" } });
      }
      if (options.bearer && req.headers.get("authorization") !== "Bearer secret-token") return new Response("no", { status: 401 });
      if (req.method === "GET" && url.pathname === "/.well-known/agent-card.json") return Response.json(card());
      if (req.method === "POST" && url.pathname === "/a2a") {
        const body = await req.text();
        if (options.failGetTaskAfter !== undefined && /"method"\s*:\s*"(?:GetTask|tasks\/get)"/.test(body) && ++getTaskCalls.count > options.failGetTaskAfter) return new Response("boom", { status: 500 });
        const handler = new DefaultRequestHandler(card(), store, executor);
        const context = defaultServerCallContextBuilder({ headers: Object.fromEntries(req.headers.entries()), ...(req.headers.get("A2A-Version") ? { requestedVersion: req.headers.get("A2A-Version")! } : {}) } as never);
        validateVersion(context.requestedVersion, await handler.getAgentCard(), "JSONRPC");
        const out = await rpc.handle(body, context);
        if (typeof (out as AsyncGenerator)?.[Symbol.asyncIterator] === "function") {
          const stream = out as AsyncGenerator<unknown>;
          return new Response(new ReadableStream({ async start(c) { try { for await (const e of stream) c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(e)}\n\n`)); } finally { c.close(); } } }),
            { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
        }
        return Response.json(out);
      }
      return new Response("not found", { status: 404 });
    },
  });
  port = server.port!;
  cleanups.push(() => { for (const resolve of executor.hanging.values()) resolve(); server.stop(true); });
  return { options, executor, port, cardUrl: `http://127.0.0.1:${port}/.well-known/agent-card.json`, seenAuth, fileHits, getTaskCalls };
}

// ---------------------------------------------------------------- in-process service fixture (as agent-call-local.test.ts)
type Args = Record<string, unknown> | ((toolResults: string[]) => Record<string, unknown>);
type Step = { tool: "call" | "submit" | "wait" | "send_input" | "cancel" | "list" | "art_publish" | "art_list"; args: Args };
const MARK = "AGENT-ALPHA-MARK";
const schemaName = (schema: unknown): string => { const s = schema as { function?: { name?: string }; name?: string }; return String(s.function?.name ?? s.name ?? ""); };
const flat = (name: string) => name.replace(/[._-]/g, "");
const toolCall = (name: string, args: Record<string, unknown>, id: string): llmGateway.ModelStreamEvent[] => {
  const json = JSON.stringify(args);
  return [
    { kind: "model.request.started", payload: { request_id: id } },
    { kind: "model.tool.request.started", payload: { index: 0, call_id: id, name } },
    { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: id, delta: json } },
    { kind: "model.tool.request.completed", payload: { index: 0, call_id: id, name, arguments: json } },
    { kind: "model.stop", payload: { reason: "tool_calls" } },
  ];
};
const callIdOf = (results: string[]): string => {
  const found = /"call_id"\s*:\s*"([0-9a-f-]{36})"/.exec(results.at(-1) ?? "");
  if (!found) throw new Error("no call_id in the last tool result");
  return found[1]!;
};

async function fixture(options: { remotes: CallableAgent[]; token?: () => string | null; pollMs?: number }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-call-a2a-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const created = registry.createAgent({ displayName: "Alpha", modelId: "fixture:model", instructions: `Be brief. ${MARK}` });
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const script: { steps: Step[] } = { steps: [] };
  const lastResults: { value: string[] } = { value: [] };
  const gateway: llmGateway.ModelGateway = {
    async *astream(request) {
      const results = request.messages.filter(m => m.role === "tool").map(m => String(m.content));
      if (!JSON.stringify(request.messages).includes(MARK)) { yield { kind: "model.content.delta", payload: { delta: "Done." } }; yield { kind: "model.stop", payload: { reason: "stop" } }; return; }
      lastResults.value = results;
      const step = script.steps[results.length];
      if (!step) { yield { kind: "model.content.delta", payload: { delta: "A-DONE" } }; yield { kind: "model.stop", payload: { reason: "stop" } }; return; }
      const wanted = request.tool_schemas.map(schemaName).find(n => flat(n) === (step.tool.startsWith("art_") ? `agentartifacts${step.tool.slice(4)}` : `agentcall${step.tool.replace(/_/g, "")}`));
      expect(wanted).toBeDefined();
      yield* toolCall(wanted!, typeof step.args === "function" ? step.args(results) : step.args, `call-alpha-${results.length}`);
    },
  };
  let host: RuntimeHost | null = null;
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    agentCalls: {
      callableAgents: () => [{ ownerAccountId: USER, agentId: created.agentId, revision: created.revision, name: "Alpha", summary: "alpha", maxTaskRuntimeSeconds: 300 }, ...options.remotes],
      a2a: { token: options.token ?? (() => "secret-token"), allowInsecureLoopback: true, ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }) },
    },
    execution: {
      paths,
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
  host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway, personalExecution: inner.personalExecution,
    generalPersonalTools: inner.generalPersonalTools, hostCapabilities: inner.hostCapabilities ?? [] });
  cleanups.push(() => host!.close());
  const side = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => side.close());
  const run = async (steps: Step[]) => {
    script.steps = steps;
    const task = await service.createTask(USER, { agent: { ownerAccountId: USER, agentId: created.agentId, revision: created.revision }, input: "go", idempotencyKey: randomUUID() });
    const id = task.request.requestId;
    let view: PersonalTaskView = task;
    for (let i = 0; i < 1200; i += 1) { view = await service.task(USER, id); if (view.status === "completed" || view.status === "failed") break; await Bun.sleep(25); }
    expect(view.status).toBe("completed");
    return { id, calls: side.collaboration().listByParent(USER, id), results: lastResults.value };
  };
  return { run, refsOf: (callId: string) => side.collaboration().get(USER, callId)?.externalRefs ?? [] };
}

const remoteAgent = (agentId: string, cardUrl: string, auth: "none" | "bearer" = "none"): CallableAgent =>
  ({ ownerAccountId: USER, agentId, revision: 1, name: agentId, summary: "remote", maxTaskRuntimeSeconds: 300, kind: "a2a", a2aCardUrl: cardUrl, a2aAuth: auth });
const to = (agentId: string) => ({ agent_id: agentId, owner_account_id: USER });
const MSG = "please echo this";

test("1 call a remote echo agent: completed with the artifact text, row is a2a with a remote task id", async () => {
  const p = peer();
  const f = await fixture({ remotes: [remoteAgent("remote-echo", p.cardUrl)] });
  const { calls, results } = await f.run([{ tool: "call", args: { target: to("remote-echo"), message: MSG } }]);
  expect(results.join("")).toContain(`echo:${MSG}`);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ state: "completed", childKind: "a2a", childRequestId: null, resultText: `echo:${MSG}` });
  expect(calls[0]!.remoteTaskId).toBeTruthy();
  expect(p.executor.received).toEqual([MSG]);
}, 60_000);

test("1b the answer artifact is not also stored as a text revision", async () => {
  const p = peer();
  const f = await fixture({ remotes: [remoteAgent("remote-echo", p.cardUrl)] });
  const { calls, results } = await f.run([
    { tool: "call", args: { target: to("remote-echo"), message: MSG } },
    { tool: "art_list", args: { limit: 100 } },
  ]);
  expect(calls[0]).toMatchObject({ state: "completed", resultText: `echo:${MSG}` });
  expect(jsonOf(results[0]!).output.artifacts).toBeUndefined();
  expect(jsonOf(results[1]!).output.artifacts).toEqual([]);
}, 60_000);

test("2 input-required: the remote question reaches A, send_input completes on the same task", async () => {
  const p = peer();
  const f = await fixture({ remotes: [remoteAgent("remote-echo", p.cardUrl)] });
  const { calls, results } = await f.run([
    { tool: "call", args: { target: to("remote-echo"), message: "ask something" } },
    { tool: "send_input", args: r => ({ call_id: callIdOf(r), message: "host-7" }) },
  ]);
  expect(results[0]).toContain("input_required");
  expect(results[0]).toContain("which host?");
  expect(results[1]).toContain("echo:host-7");
  expect(calls[0]).toMatchObject({ state: "completed", childKind: "a2a" });
  expect(p.executor.received).toEqual(["ask something", "host-7"]);
}, 60_000);

test("3 cancel: a hanging remote task is cancelled on the remote and the call ends cancelled", async () => {
  const p = peer();
  const f = await fixture({ remotes: [remoteAgent("remote-echo", p.cardUrl)] });
  const { calls } = await f.run([
    { tool: "submit", args: { target: to("remote-echo"), message: "hang" } },
    { tool: "cancel", args: r => ({ call_id: callIdOf(r) }) },
  ]);
  expect(calls[0]).toMatchObject({ state: "cancelled", reason: "caller_cancelled" });
  expect(p.executor.cancelled).toHaveLength(1);
}, 60_000);

test("4 direct message reply completes without a remote task id", async () => {
  const p = peer();
  const f = await fixture({ remotes: [remoteAgent("remote-echo", p.cardUrl)] });
  const { calls, results } = await f.run([{ tool: "call", args: { target: to("remote-echo"), message: "direct please" } }]);
  expect(results.join("")).toContain("direct reply");
  expect(calls[0]).toMatchObject({ state: "completed", childKind: "a2a", remoteTaskId: null, resultText: "direct reply" });
}, 60_000);

test("5a bearer: the token is sent with every request to the card origin", async () => {
  const p = peer({ bearer: true });
  const f = await fixture({ remotes: [remoteAgent("remote-bearer", p.cardUrl, "bearer")] });
  const done = await f.run([{ tool: "call", args: { target: to("remote-bearer"), message: MSG } }]);
  expect(done.calls[0]).toMatchObject({ state: "completed" });
  expect(p.seenAuth.length).toBeGreaterThan(1);
  expect(p.seenAuth.every(value => value === "Bearer secret-token")).toBe(true);
}, 60_000);

test("5b bearer without a stored token fails with remote_auth_missing and sends nothing", async () => {
  const p = peer({ bearer: true });
  const f = await fixture({ remotes: [remoteAgent("remote-bearer", p.cardUrl, "bearer")], token: () => null });
  const failed = await f.run([{ tool: "call", args: { target: to("remote-bearer"), message: MSG } }]);
  expect(failed.calls[0]).toMatchObject({ state: "failed", reason: "remote_auth_missing" });
  expect(p.seenAuth).toHaveLength(0);
}, 60_000);

test("5c a card that rejects the unauthenticated request is remote_unreachable and the secret never reaches the model", async () => {
  const p = peer({ bearer: true });
  const f = await fixture({ remotes: [remoteAgent("remote-bearer", p.cardUrl, "none")] });
  const refused = await f.run([{ tool: "call", args: { target: to("remote-bearer"), message: MSG } }]);
  expect(refused.calls[0]).toMatchObject({ state: "failed", reason: "remote_unreachable" });
  expect(JSON.stringify(refused.results)).not.toContain("secret-token");
}, 60_000);

test("6 unreachable card URL: failed remote_unreachable, nothing retried", async () => {
  const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x") });
  const url = `http://127.0.0.1:${closed.port}/.well-known/agent-card.json`;
  closed.stop(true);
  const f = await fixture({ remotes: [remoteAgent("remote-echo", url)] });
  const { calls } = await f.run([{ tool: "call", args: { target: to("remote-echo"), message: MSG } }]);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ state: "failed", reason: "remote_unreachable", remoteTaskId: null });
}, 60_000);

test("7 http to a non-loopback host is refused as remote_card_invalid even with allowInsecureLoopback", async () => {
  const f = await fixture({ remotes: [remoteAgent("remote-echo", "http://example.com/.well-known/agent-card.json")] });
  const { calls } = await f.run([{ tool: "call", args: { target: to("remote-echo"), message: MSG } }]);
  expect(calls[0]).toMatchObject({ state: "failed", reason: "remote_card_invalid" });
}, 60_000);

test("8 a card without streaming is driven by sendMessage + getTask polling", async () => {
  const p = peer({ streaming: false });
  const f = await fixture({ remotes: [remoteAgent("remote-echo", p.cardUrl)] });
  const { calls } = await f.run([{ tool: "call", args: { target: to("remote-echo"), message: MSG } }]);
  expect(calls[0]).toMatchObject({ state: "completed", resultText: `echo:${MSG}` });
}, 60_000);

test("8b polling gives up after consecutive GetTask failures: failed remote_unreachable, no cancel sent", async () => {
  const p = peer({ streaming: false, failGetTaskAfter: 1 });
  const f = await fixture({ remotes: [remoteAgent("remote-echo", p.cardUrl)], pollMs: 30 });
  const { calls } = await f.run([{ tool: "call", args: { target: to("remote-echo"), message: "hang" } }]);
  expect(calls[0]).toMatchObject({ state: "failed", reason: "remote_unreachable" });
  // one good poll, then exactly POLL_MAX_CONSECUTIVE_FAILURES failing ones, then it stops
  expect(p.getTaskCalls.count).toBe(1 + POLL_MAX_CONSECUTIVE_FAILURES);
  expect(p.executor.cancelled).toEqual([]);
}, 60_000);

test("9 validateCardUrl policy", () => {
  const adapter = (allow: boolean) => new A2aCallAdapter({ store: null as never, token: () => null, allowInsecureLoopback: allow });
  expect(adapter(false).validateCardUrl("https://agents.example.com/.well-known/agent-card.json")).toBe(true);
  expect(adapter(false).validateCardUrl("http://127.0.0.1:1/card")).toBe(false);
  expect(adapter(true).validateCardUrl("http://127.0.0.1:1/card")).toBe(true);
  expect(adapter(true).validateCardUrl("http://localhost:1/card")).toBe(true);
  expect(adapter(true).validateCardUrl("http://example.com/card")).toBe(false);
  expect(adapter(true).validateCardUrl("https://user:pw@example.com/card")).toBe(false);
  expect(adapter(true).validateCardUrl("ftp://example.com/card")).toBe(false);
  expect(adapter(true).validateCardUrl("not a url")).toBe(false);
  expect(adapter(true).validateCardUrl(`https://example.com/${"a".repeat(2100)}`)).toBe(false);
  expect(validateCardUrl("https://example.com/c", false)?.hostname).toBe("example.com");
});

// ---------------------------------------------------------------- S4-B artifact exchange
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const revisionOf = (results: string[]): string => {
  const found = /"revision_id"\s*:\s*"([0-9a-f-]{36})"/.exec(results.at(-1) ?? "");
  if (!found) throw new Error("no revision_id in the last tool result");
  return found[1]!;
};
const jsonOf = (text: string): any => JSON.parse(text);

test("10 returned content is imported as external revisions; what is not imported stays an external_reference", async () => {
  const p = peer({ bearer: true });
  const other = peer(); // a second origin the policy must never fetch from
  p.executor.urls = { same: `http://127.0.0.1:${p.port}/files/same.bin?x=1`, httpsOther: "https://other.example/files/other.bin", httpOther: `http://127.0.0.1:${other.port}/files/x.bin` };
  const f = await fixture({ remotes: [remoteAgent("remote-arts", p.cardUrl, "bearer")] });
  const { calls, results } = await f.run([
    { tool: "call", args: { target: to("remote-arts"), message: "arts please" } },
    { tool: "art_list", args: { limit: 100 } },
  ]);
  expect(calls[0]).toMatchObject({ state: "completed", childKind: "a2a" });
  const status = jsonOf(results[0]!).output;
  const byName = (list: any[], name: string) => list.find(a => a.name === name);
  const refs = status.artifacts as any[];
  // saved ones carry no external_reference flag
  for (const name of ["blob.bin", "same.bin", "datum", "summary", "notes"]) expect(byName(refs, name)).toBeDefined();
  for (const name of ["blob.bin", "same.bin", "datum", "summary", "notes"]) expect(byName(refs, name).external_reference).toBeUndefined();
  // references carry no ids at all (nothing behind them to read); saved ones carry both
  for (const name of ["other.bin", "elsewhere.bin", "big.bin"]) { expect(byName(refs, name).artifact_id).toBeUndefined(); expect(byName(refs, name).revision_id).toBeUndefined(); }
  expect(byName(refs, "blob.bin").revision_id).toMatch(/^[0-9a-f-]{36}$/);
  // not saved: other origin (https keeps its url), other origin over http (no url), oversize
  expect(byName(refs, "other.bin")).toMatchObject({ external_reference: true, url: "https://other.example/files/other.bin", kind: "file", size_bytes: 0 });
  expect(byName(refs, "elsewhere.bin")).toMatchObject({ external_reference: true, kind: "file" });
  expect(byName(refs, "elsewhere.bin").url).toBeUndefined();
  expect(byName(refs, "big.bin")).toMatchObject({ external_reference: true, size_bytes: AGENT_ARTIFACT_LIMITS.fileMaxBytes + 1 });
  expect(other.fileHits).toEqual([]); // the other origin was never contacted
  // the same-origin download carried the bearer and followed no redirect
  expect(p.fileHits).toEqual([{ path: "/files/same.bin", auth: "Bearer secret-token" }]);

  const listed = jsonOf(results[1]!).output.artifacts as any[];
  expect(listed.map(a => a.name).sort()).toEqual(["datum", "blob.bin", "same.bin", "summary", "notes"].sort());
  for (const view of listed) {
    expect(view.origin).toBe("external");
    expect(view.source.remote).toMatchObject({ task_id: calls[0]!.remoteTaskId, context_id: expect.any(String) });
    expect(view.call_id).toBe(calls[0]!.callId);
  }
  const raw = listed.find(a => a.name === "blob.bin");
  expect(raw).toMatchObject({ kind: "file", size_bytes: 3, sha256: sha(Buffer.from([1, 2, 3])), source: { remote: { artifact_id: "a-raw" } } });
  const same = listed.find(a => a.name === "same.bin");
  expect(same).toMatchObject({ kind: "file", media_type: "application/x-same", size_bytes: 3, sha256: sha(Buffer.from([9, 8, 7])), source: { remote: { artifact_id: "a-same" } } });
  expect(same.source.remote.url).toBe(`http://127.0.0.1:${p.port}/files/same.bin?x=1`);
  expect(listed.find(a => a.name === "datum")).toMatchObject({ kind: "json", description: "desc datum" });
  // references are durable on the call, not in the artifact store
  expect(f.refsOf(calls[0]!.callId).map(r => r.name).sort()).toEqual(["big.bin", "elsewhere.bin", "other.bin"]);
}, 60_000);

test("11 the artifacts argument forwards a readable json revision to the remote as a data part; text goes as a text part", async () => {
  const p = peer();
  const f = await fixture({ remotes: [remoteAgent("remote-echo", p.cardUrl)] });
  const { calls } = await f.run([
    { tool: "art_publish", args: { kind: "json", name: "plan", data: { x: 1, list: ["a"] } } },
    { tool: "art_publish", args: { kind: "text", name: "notes", text: "remember this" } },
    { tool: "call", args: r => ({ target: to("remote-echo"), message: MSG, artifacts: [revisionOf(r.slice(0, 1)), revisionOf(r)] }) },
  ]);
  expect(calls[0]).toMatchObject({ state: "completed" });
  const parts = p.executor.receivedParts[0]!;
  expect(parts).toHaveLength(3);
  expect(parts[0]!.content).toEqual({ $case: "text", value: MSG });
  expect(parts[1]).toMatchObject({ content: { $case: "data", value: { x: 1, list: ["a"] } }, filename: "plan", mediaType: "application/json" });
  expect(parts[2]).toMatchObject({ content: { $case: "text", value: "remember this" }, filename: "notes" });
}, 60_000);

test("12 a file revision cannot be handed to an external Agent in this slice (agent_call_not_permitted); unreadable ones neither", async () => {
  const revision = "33333333-3333-4333-8333-333333333333";
  const make = (kind: "file" | "text") => new AgentCallCoordinator({
    store: null as never, callableAgents: () => [{ ownerAccountId: USER, agentId: "r", revision: 1, name: "r", summary: "", maxTaskRuntimeSeconds: 300, kind: "a2a", a2aCardUrl: "http://127.0.0.1:1/c" }],
    startChild: async () => { throw new Error("unused"); }, replyChild: async () => undefined, cancelChild: async () => undefined,
    remote: { start: async () => undefined, sendInput: async () => undefined, cancel: async () => undefined },
    artifacts: { canRead: () => true, describe: () => ({ kind, name: "n", sizeBytes: 1 }) as never, grant: () => undefined, listByProducer: () => [],
      readText: () => ({ record: {} as never, text: "t" }), readJson: () => ({ record: {} as never, data: {} }) },
  });
  const parent = { userId: USER, requestId: "req", agent: { ownerAccountId: USER, agentId: "a" }, deadlineAt: () => Date.now() + 60_000, runRound: () => 1, isLive: () => true };
  const invoke = (c: AgentCallCoordinator) => c.port(parent).invoke("submit", { target: { agent_id: "r", owner_account_id: USER }, message: "m", artifacts: [revision] }, { toolCallId: "t1", signal: new AbortController().signal, deadlineAt: null });
  await expect(invoke(make("file"))).rejects.toMatchObject({ code: "agent_call_not_permitted" });
});

// ---------------------------------------------------------------- H1 restart resilience (outbound)
// A restart is simulated without killing the process: the first adapter forgets a call (dropEntry) or a fresh adapter is built over the same store.
async function restartRig() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-call-a2a-restart-")));
  const control = PersonalControlStore.open(root, { isUserEnabled: () => true });
  const store = control.collaboration();
  cleanups.push(() => { control.close(); rmSync(root, { recursive: true, force: true }); });
  const woken: string[] = [];
  const adapters: A2aCallAdapter[] = [];
  const adapter = (over: { now?: () => number } = {}) => {
    const created = new A2aCallAdapter({ store, token: () => "secret-token", allowInsecureLoopback: true, pollMs: 30, onChange: id => woken.push(id), ...over });
    adapters.push(created); cleanups.push(() => created.close());
    return created;
  };
  const call = (cardUrl: string, deadlineAt = Date.now() + 120_000) => {
    const { record } = store.createCall({ userId: USER, parentRequestId: randomUUID(), parentToolCallId: "t1", callerOwnerAccountId: USER, callerAgentId: "caller",
      target: { ownerAccountId: USER, agentId: "remote" }, chainId: randomUUID(), depth: 1, path: [], deadlineAt, now: Date.now(), childKind: "a2a" });
    store.recordRemoteTarget(record.callId, { cardUrl, auth: "none" }, Date.now());
    return { callId: record.callId, start: (first: ReturnType<typeof adapter>, message: string) =>
      first.start({ userId: USER, callId: record.callId, target: { ownerAccountId: USER, agentId: "remote", cardUrl, auth: "none" }, message, deadlineAt }) };
  };
  const get = (callId: string) => store.get(USER, callId)!;
  const until = async (callId: string, state: AgentCallState) => { for (let i = 0; i < 200 && get(callId).state !== state; i += 1) await Bun.sleep(25); expect(get(callId).state).toBe(state); };
  return { store, adapter, call, get, until, woken };
}

test("13 sendInput after the in-memory state is gone is rebuilt from the row and reaches the remote task", async () => {
  const p = peer();
  const r = await restartRig();
  const first = r.adapter();
  const c = r.call(p.cardUrl);
  await c.start(first, "ask something");
  await r.until(c.callId, "input_required");
  expect(r.get(c.callId)).toMatchObject({ remoteCardUrl: p.cardUrl, remoteAuth: "none" });
  first.dropEntry(c.callId);
  await r.adapter().sendInput(c.callId, "host-7");
  await r.until(c.callId, "completed");
  expect(r.get(c.callId).resultText).toBe("echo:host-7");
  expect(p.executor.received).toEqual(["ask something", "host-7"]);
}, 60_000);

test("14 cancel after the in-memory state is gone reaches the remote task", async () => {
  const p = peer();
  const r = await restartRig();
  const first = r.adapter();
  const c = r.call(p.cardUrl);
  await c.start(first, "hang");
  first.dropEntry(c.callId);
  await r.adapter().cancel(c.callId);
  expect(r.get(c.callId)).toMatchObject({ state: "cancelled", reason: "caller_cancelled" });
  expect(p.executor.cancelled).toEqual([r.get(c.callId).remoteTaskId!]);
}, 60_000);

test("14b sendInput / cancel on a call without a remote task: a2a_no_task, local cancel", async () => {
  const p = peer();
  const r = await restartRig();
  const c = r.call(p.cardUrl);
  const adapter = r.adapter();
  await expect(adapter.sendInput(c.callId, "x")).rejects.toThrow("a2a_no_task");
  await adapter.cancel(c.callId);
  expect(r.get(c.callId)).toMatchObject({ state: "cancelled", reason: "caller_cancelled" });
  expect(p.executor.received).toEqual([]);
}, 60_000);

test("15 reconcile: a task that finished while nobody was subscribed is applied with its artifact text, and waiters wake", async () => {
  // Non-streaming submit: the reference server keeps running the task after the first client is gone (a streamed request ties it to the connection).
  const p = peer({ streaming: false });
  const r = await restartRig();
  const first = r.adapter();
  const c = r.call(p.cardUrl);
  await c.start(first, "later");
  const taskId = r.get(c.callId).remoteTaskId!;
  first.dropEntry(c.callId);
  p.executor.hanging.get(taskId)!();
  await Bun.sleep(100);
  r.woken.length = 0;
  const outcome = await r.adapter().reconcile();
  expect(outcome).toEqual({ checked: 1, settled: 1, resubscribed: 0, failed: 0 });
  expect(r.get(c.callId)).toMatchObject({ state: "completed", resultText: "echo:later", remoteReconcileReason: null });
  expect(r.get(c.callId).remoteReconciledAt).not.toBeNull();
  expect(r.woken).toContain(c.callId);
  expect((await r.adapter().reconcile()).checked).toBe(0);
}, 60_000);

test("16 reconcile: a task still working is resubscribed and its later completion is applied", async () => {
  const p = peer({ streaming: false });
  const r = await restartRig();
  const first = r.adapter();
  const c = r.call(p.cardUrl);
  await c.start(first, "later");
  const taskId = r.get(c.callId).remoteTaskId!;
  first.dropEntry(c.callId);
  p.options.streaming = true; // the restarted parent finds a streaming peer: SubscribeToTask is used
  const outcome = await r.adapter().reconcile();
  expect(outcome).toEqual({ checked: 1, settled: 0, resubscribed: 1, failed: 0 });
  expect(r.get(c.callId)).toMatchObject({ state: "running", remoteReconcileReason: null });
  p.executor.hanging.get(taskId)!();
  await r.until(c.callId, "completed");
  expect(r.get(c.callId).resultText).toBe("echo:later");
}, 60_000);

test("17 reconcile: an input_required task is applied as such", async () => {
  const p = peer();
  const r = await restartRig();
  const first = r.adapter();
  const c = r.call(p.cardUrl);
  await c.start(first, "ask something");
  await r.until(c.callId, "input_required");
  r.store.transition(c.callId, "running", { now: Date.now() }); // as if the parent had answered and crashed before the remote reacted
  first.dropEntry(c.callId);
  expect(await r.adapter().reconcile()).toEqual({ checked: 1, settled: 1, resubscribed: 0, failed: 0 });
  expect(r.get(c.callId)).toMatchObject({ state: "input_required", question: "which host?" });
}, 60_000);

test("18 reconcile: an unreachable remote leaves the state unchanged and notes reconcile_failed", async () => {
  const p = peer();
  const r = await restartRig();
  const first = r.adapter();
  const c = r.call(p.cardUrl);
  await c.start(first, "later");
  first.dropEntry(c.callId);
  // A second running call whose card URL points at a closed port.
  const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x") });
  const dead = `http://127.0.0.1:${closed.port}/.well-known/agent-card.json`;
  closed.stop(true);
  const other = r.call(dead);
  r.store.bindRemote(other.callId, { taskId: "t-gone", contextId: "c-gone" }, Date.now());
  r.store.transition(other.callId, "running", { now: Date.now() });
  const outcome = await r.adapter().reconcile();
  expect(outcome).toMatchObject({ checked: 2, failed: 1, resubscribed: 1 });
  expect(r.get(other.callId)).toMatchObject({ state: "running", remoteReconcileReason: "reconcile_failed" });
  expect(r.get(other.callId).remoteReconciledAt).not.toBeNull();
}, 60_000);

test("19 reconcile: an expired deadline fails with remote_timeout, unless the remote already has a final state", async () => {
  const p = peer();
  const r = await restartRig();
  const first = r.adapter();
  const stuck = r.call(p.cardUrl), done = r.call(p.cardUrl);
  await stuck.start(first, "later");
  await done.start(first, "later");
  const doneTask = r.get(done.callId).remoteTaskId!;
  first.dropEntry(stuck.callId); first.dropEntry(done.callId);
  p.executor.hanging.get(doneTask)!();
  await Bun.sleep(100);
  const outcome = await r.adapter({ now: () => Date.now() + 3_600_000 }).reconcile();
  expect(outcome.checked).toBe(2);
  expect(r.get(stuck.callId)).toMatchObject({ state: "failed", reason: "remote_timeout" });
  expect(r.get(done.callId)).toMatchObject({ state: "completed", resultText: "echo:later" });
}, 60_000);

test("20 reconcile skips a call of unknown outcome and never resends", async () => {
  const p = peer();
  const r = await restartRig();
  const c = r.call(p.cardUrl);
  r.store.transition(c.callId, "unknown", { now: Date.now(), reason: "submission_unknown" });
  expect(await r.adapter().reconcile()).toEqual({ checked: 0, settled: 0, resubscribed: 0, failed: 0 });
  expect(r.get(c.callId).state).toBe("unknown");
  expect(p.executor.received).toEqual([]);
}, 60_000);

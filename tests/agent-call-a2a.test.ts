// S2-E: agent_call to a remote A2A Agent, end to end. Real in-process RuntimeHost + PersonalToolsService + control store;
// the model is scripted and the remote peer is a reference A2A server (SDK DefaultRequestHandler on Bun.serve).
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Role, TaskState } from "@a2a-js/sdk";
import type { AgentCard, Message, Task } from "@a2a-js/sdk";
import { AgentEvent, DefaultRequestHandler, InMemoryTaskStore, JsonRpcTransportHandler, defaultServerCallContextBuilder, validateVersion } from "@a2a-js/sdk/server";
import type { AgentExecutor, ExecutionEventBus, RequestContext } from "@a2a-js/sdk/server";
import type { llmGateway } from "@aerie/agent-core";
import { A2aCallAdapter, validateCardUrl } from "../src/accounts/personal-tools/a2a-client.ts";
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
  async execute(ctx: RequestContext, bus: ExecutionEventBus): Promise<void> {
    const text = textOf(ctx.userMessage);
    this.received.push(text);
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
    bus.publish(AgentEvent.artifactUpdate({ taskId: ctx.taskId, contextId: ctx.contextId, artifact: { artifactId: "a1", name: "echo", description: "", parts: [{ content: { $case: "text", value: `echo:${text}` }, metadata: undefined, filename: "", mediaType: "" }], metadata: undefined, extensions: [] }, append: false, lastChunk: true, metadata: undefined } as never));
    bus.publish(status(TaskState.TASK_STATE_COMPLETED));
  }
  async cancelTask(taskId: string): Promise<void> { this.cancelled.push(taskId); this.hanging.get(taskId)?.(); }
}

function peer(options: { bearer?: boolean; streaming?: boolean } = {}) {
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
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      seenAuth.push(req.headers.get("authorization"));
      if (options.bearer && req.headers.get("authorization") !== "Bearer secret-token") return new Response("no", { status: 401 });
      if (req.method === "GET" && url.pathname === "/.well-known/agent-card.json") return Response.json(card());
      if (req.method === "POST" && url.pathname === "/a2a") {
        const handler = new DefaultRequestHandler(card(), store, executor);
        const context = defaultServerCallContextBuilder({ headers: Object.fromEntries(req.headers.entries()), ...(req.headers.get("A2A-Version") ? { requestedVersion: req.headers.get("A2A-Version")! } : {}) } as never);
        validateVersion(context.requestedVersion, await handler.getAgentCard(), "JSONRPC");
        const out = await rpc.handle(await req.text(), context);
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
  return { executor, port, cardUrl: `http://127.0.0.1:${port}/.well-known/agent-card.json`, seenAuth };
}

// ---------------------------------------------------------------- in-process service fixture (as agent-call-local.test.ts)
type Args = Record<string, unknown> | ((toolResults: string[]) => Record<string, unknown>);
type Step = { tool: "call" | "submit" | "wait" | "send_input" | "cancel" | "list"; args: Args };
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

async function fixture(options: { remotes: CallableAgent[]; token?: () => string | null }) {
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
      const wanted = request.tool_schemas.map(schemaName).find(n => flat(n) === `agentcall${step.tool.replace(/_/g, "")}`);
      expect(wanted).toBeDefined();
      yield* toolCall(wanted!, typeof step.args === "function" ? step.args(results) : step.args, `call-alpha-${results.length}`);
    },
  };
  let host: RuntimeHost | null = null;
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    agentCalls: {
      callableAgents: () => [{ ownerAccountId: USER, agentId: created.agentId, revision: created.revision, name: "Alpha", summary: "alpha" }, ...options.remotes],
      a2a: { token: options.token ?? (() => "secret-token"), allowInsecureLoopback: true },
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
  return { run };
}

const remoteAgent = (agentId: string, cardUrl: string, auth: "none" | "bearer" = "none"): CallableAgent =>
  ({ ownerAccountId: USER, agentId, revision: 1, name: agentId, summary: "remote", kind: "a2a", a2aCardUrl: cardUrl, a2aAuth: auth });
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

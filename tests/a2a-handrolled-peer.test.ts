import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
// S4-C: interoperability without the SDK on the PEER side.
//  (a) outbound: a hand-rolled A2A 1.0 server (raw JSON-RPC on Bun.serve, manual SSE) is a callable `a2a` target of a scripted local Agent;
//  (b) inbound: a hand-rolled client (raw fetch + a tiny SSE parser) drives our A2aInboundServer.
// Nothing here imports @a2a-js/sdk.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { llmGateway } from "@aerie/agent-core";
import { A2aInboundServer, type A2aClientIdentity } from "../src/accounts/personal-tools/a2a-server.ts";
import type { CallableAgent } from "../src/accounts/personal-tools/agent-calls.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import type { PersonalAgentView, PersonalTaskView } from "../src/accounts/personal-tools/http-contract.ts";
import type { PersonalActionDriver } from "../src/accounts/personal-tools/action-driver.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { DEFAULT_AGENT_SERVICE_PROFILE } from "../src/domain.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";
import { agentMessage, isTerminalStatusUpdate, rpcError, rpcPost, rpcResult, sseEvents, sseFrame, streamResults, textOfParts, wireMessage } from "./helpers/a2a-wire.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const identity = { subjectId: "person", organizationId: "org", displayName: "Alice" };
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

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
const modelsFile = (paths: ReturnType<typeof resolvePaths>) => {
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
};

// ================================================================ (a) hand-rolled peer server
type PeerTask = { id: string; contextId: string; state: string; artifacts: unknown[]; history: unknown[]; statusMessage?: unknown; release?: () => void; polls: number };
const stamp = () => new Date().toISOString();
const taskJson = (t: PeerTask) => ({ id: t.id, contextId: t.contextId, status: { state: t.state, ...(t.statusMessage ? { message: t.statusMessage } : {}), timestamp: stamp() }, artifacts: t.artifacts, history: t.history });
const echoArtifact = (text: string) => ({ artifactId: "a1", name: "echo", parts: [{ text: `echo:${text}` }] });
// This scripted peer echoes user inputs; the full wire message, including product context, remains in history.
const peerInputText = (message: { parts?: Array<Record<string, unknown>> } | undefined) =>
  textOfParts({ parts: (message?.parts ?? []).filter(part => part.filename !== "voxloom-context.txt") });

function handRolledPeer(options: { bearer?: boolean; streaming?: boolean } = {}) {
  const streaming = options.streaming ?? true;
  const tasks = new Map<string, PeerTask>();
  const log = { received: [] as string[], methods: [] as string[], versions: [] as Array<string | null>, auth: [] as Array<string | null>, cancelled: [] as string[] };
  let port = 0;
  const card = () => ({
    name: "hand-rolled", description: "raw JSON-RPC peer", version: "0.0.1",
    supportedInterfaces: [{ url: `http://127.0.0.1:${port}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    capabilities: { streaming, pushNotifications: false }, securitySchemes: {}, securityRequirements: [],
    defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"],
    skills: [{ id: "echo", name: "echo", description: "echo", tags: ["t"] }],
  });
  const stream = (producer: (write: (payload: unknown) => void, done: () => void) => void | Promise<void>) => new Response(new ReadableStream({
    async start(controller) {
      const write = (result: unknown) => { try { controller.enqueue(sseFrame(rpcResult(1, result))); } catch { /* client went away */ } };
      const done = () => { try { controller.close(); } catch { /* already closed */ } };
      await producer(write, done);
    },
  }), { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
  const status = (t: PeerTask, final: boolean) => ({ statusUpdate: { taskId: t.id, contextId: t.contextId, status: { state: t.state, ...(t.statusMessage ? { message: t.statusMessage } : {}), timestamp: stamp() }, final } });

  const send = (id: number | string, params: any, wantStream: boolean): Response => {
    const message = params.message;
    const text = peerInputText(message);
    log.received.push(text);
    if (text.startsWith("direct")) {
      const reply = agentMessage("direct reply");
      return wantStream ? stream((write, done) => { write({ message: reply }); done(); }) : Response.json(rpcResult(id, { message: reply }));
    }
    let task = message.taskId ? tasks.get(message.taskId) : undefined;
    const followUp = task !== undefined;
    if (!task) {
      task = { id: randomUUID(), contextId: randomUUID(), state: "TASK_STATE_SUBMITTED", artifacts: [], history: [message], polls: 0 };
      tasks.set(task.id, task);
    } else task.history.push(message);
    const t = task;
    const finish = () => { t.artifacts = [echoArtifact(text)]; t.state = "TASK_STATE_COMPLETED"; t.statusMessage = undefined; };
    const park = () => { t.state = "TASK_STATE_INPUT_REQUIRED"; t.statusMessage = agentMessage("which host?", t.id, t.contextId); };
    if (!wantStream) {
      t.state = "TASK_STATE_WORKING"; t.statusMessage = undefined;
      if (text.startsWith("ask") && !followUp) park();
      return Response.json(rpcResult(id, { task: taskJson(t) }));
    }
    return stream(async (write, done) => {
      if (!followUp) write({ task: taskJson(t) });
      t.state = "TASK_STATE_WORKING"; t.statusMessage = undefined;
      write(status(t, false));
      await Bun.sleep(20);
      if (text.startsWith("ask") && !followUp) { park(); write(status(t, true)); return done(); }
      if (text.startsWith("hang")) {
        await new Promise<void>(resolve => { t.release = resolve; setTimeout(resolve, 20_000); });
        t.state = "TASK_STATE_CANCELED"; write(status(t, true)); return done();
      }
      finish();
      write({ artifactUpdate: { taskId: t.id, contextId: t.contextId, artifact: t.artifacts[0], append: false, lastChunk: true } });
      write(status(t, true));
      done();
    });
  };

  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 30,
    async fetch(req) {
      const url = new URL(req.url);
      log.auth.push(req.headers.get("authorization"));
      if (options.bearer && req.headers.get("authorization") !== "Bearer secret-token") return new Response("no", { status: 401 });
      if (req.method === "GET" && url.pathname === "/.well-known/agent-card.json") return Response.json(card());
      if (req.method !== "POST" || url.pathname !== "/a2a") return new Response("not found", { status: 404 });
      log.versions.push(req.headers.get("a2a-version"));
      const body = await req.json() as { id: number | string; method: string; params: any };
      log.methods.push(body.method);
      switch (body.method) {
        case "SendMessage": return send(body.id, body.params, false);
        case "SendStreamingMessage": return send(body.id, body.params, true);
        case "GetTask": {
          const t = tasks.get(body.params.id);
          if (!t) return Response.json(rpcError(body.id, -32001, "Task not found"));
          t.polls += 1;
          if (t.state === "TASK_STATE_WORKING" && !t.history.some(m => peerInputText(m as never).startsWith("hang")) && t.polls >= 2) {
            t.artifacts = [echoArtifact(peerInputText(t.history.at(-1) as never))]; t.state = "TASK_STATE_COMPLETED";
          }
          return Response.json(rpcResult(body.id, taskJson(t)));
        }
        case "CancelTask": {
          const t = tasks.get(body.params.id);
          if (!t) return Response.json(rpcError(body.id, -32001, "Task not found"));
          if (["TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED"].includes(t.state)) return Response.json(rpcError(body.id, -32002, "Task not cancelable"));
          log.cancelled.push(t.id);
          t.state = "TASK_STATE_CANCELED"; t.release?.();
          return Response.json(rpcResult(body.id, taskJson(t)));
        }
        default: return Response.json(rpcError(body.id, -32601, "Method not found"));
      }
    },
  });
  port = server.port!;
  cleanups.push(() => { for (const t of tasks.values()) t.release?.(); server.stop(true); });
  return { log, tasks, cardUrl: `http://127.0.0.1:${port}/.well-known/agent-card.json` };
}

// ---------------------------------------------------------------- local scripted caller
type Step = { tool: "call" | "submit" | "wait" | "send_input" | "cancel" | "get" | "art_list"; args: Record<string, unknown> | ((toolResults: string[]) => Record<string, unknown>) };
const MARK = "AGENT-ALPHA-MARK";

async function outboundFixture(options: { remotes: CallableAgent[]; token?: () => string | null; publicOrigin?: string | null }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "a2a-handrolled-out-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const created = registry.createAgent({ displayName: "Alpha", modelId: "fixture:model", instructions: `Be brief. ${MARK}` });
  modelsFile(paths);
  const script: { steps: Step[] } = { steps: [] };
  const last: { results: string[] } = { results: [] };
  const gateway: llmGateway.ModelGateway = {
    async *astream(request) {
      const results = request.messages.filter(m => m.role === "tool").map(m => String(m.content));
      const delivery = checkedDeliveryAnswer(request.messages, request.tool_schemas);
      if (delivery !== null) {
        yield { kind: "model.content.delta", payload: { delta: delivery } };
        yield { kind: "model.stop", payload: { reason: "stop" } };
        return;
      }
      if (!JSON.stringify(request.messages).includes(MARK)) { yield { kind: "model.content.delta", payload: { delta: "Done." } }; yield { kind: "model.stop", payload: { reason: "stop" } }; return; }
      last.results = results;
      const step = script.steps[results.length];
      if (!step) { yield { kind: "model.content.delta", payload: { delta: "A-DONE" } }; yield { kind: "model.stop", payload: { reason: "stop" } }; return; }
      const wanted = request.tool_schemas.map(schemaName).find(n => flat(n) === (step.tool === "art_list" ? "agentartifactslist" : `agentcall${step.tool.replace(/_/g, "")}`));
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
      a2a: { token: options.token ?? (() => "secret-token"), ...(options.publicOrigin === undefined ? {} : { publicOrigin: options.publicOrigin }) },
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
  const current = { id: "" };
  const run = async (steps: Step[]) => {
    script.steps = steps;
    const task = await service.createTask(USER, { agent: { ownerAccountId: USER, agentId: created.agentId, revision: created.revision }, input: "go", idempotencyKey: randomUUID() });
    const id = task.request.requestId;
    current.id = id;
    let view: PersonalTaskView = task;
    for (let i = 0; i < 1200; i += 1) { view = await service.task(USER, id); if (view.status === "completed" || view.status === "failed") break; await Bun.sleep(25); }
    expect(view.status).toBe("completed");
    return { id, calls: side.collaboration().listByParent(USER, id), results: last.results };
  };
  // A file revision owned by the running parent task (call from a step's args function: the task exists by then).
  const publishFile = (name: string, bytes: Uint8Array, mediaType: string): string => service.artifactStore()!.publish({
    userId: USER, producerRequestId: current.id, kind: "file", name, mediaType, content: { bytes, sha256: createHash("sha256").update(bytes).digest("hex") }, now: Date.now() }).revisionId;
  return { run, publishFile };
}

const remoteAgent = (agentId: string, cardUrl: string, auth: "none" | "bearer" = "none"): CallableAgent =>
  ({ ownerAccountId: USER, agentId, revision: 1, name: agentId, summary: "remote", maxTaskRuntimeSeconds: 300, kind: "a2a", a2aCardUrl: cardUrl, a2aAuth: auth });
const to = (agentId: string) => ({ agent_id: agentId, owner_account_id: USER });

test("a1 streaming: working, an artifactUpdate text part, completed; the peer saw A2A-Version 1.0 and the bearer", async () => {
  const p = handRolledPeer({ bearer: true });
  const f = await outboundFixture({ remotes: [remoteAgent("raw", p.cardUrl, "bearer")] });
  const { calls, results } = await f.run([{ tool: "call", args: { target: to("raw"), message: "please echo" } }]);
  expect(calls[0]).toMatchObject({ state: "completed", childKind: "a2a", resultText: "echo:please echo" });
  expect(calls[0]!.remoteTaskId).toBeTruthy();
  expect(results.join("")).toContain("echo:please echo");
  expect(p.log.methods).toContain("SendStreamingMessage");
  expect(p.log.methods).not.toContain("SendMessage");
  expect(p.log.versions.length).toBeGreaterThan(0);
  expect(p.log.versions.every(v => v === "1.0")).toBe(true);
  expect(p.log.auth.length).toBeGreaterThan(1);
  expect(p.log.auth.every(v => v === "Bearer secret-token")).toBe(true);
}, 60_000);

// One Runtime host per test: each variant below is its own test.
const wireParts = async (publicOrigin: string | null) => {
  const bytes = Buffer.from("hello, peer\n");
  const p = handRolledPeer();
  const f = await outboundFixture({ remotes: [remoteAgent("raw", p.cardUrl)], publicOrigin });
  const { calls } = await f.run([
    { tool: "art_list", args: { limit: 1 } },
    { tool: "call", args: () => ({ target: to("raw"), message: "please echo", artifacts: [f.publishFile("hello.txt", bytes, "application/x-hello")] }) },
  ]);
  expect(calls[0]).toMatchObject({ state: "completed" });
  return { bytes, parts: ([...p.tasks.values()][0]!.history[0] as { parts: Array<Record<string, unknown>> }).parts };
};

test("a1b with a public origin a file is a {url, filename, mediaType} part on the raw JSON wire", async () => {
  const { parts } = await wireParts("https://voxloom.example.test");
  expect(parts).toHaveLength(3);
  expect(parts[1]).toMatchObject({ filename: "hello.txt", mediaType: "application/x-hello" });
  expect(String(parts[1]!.url)).toMatch(/^https:\/\/voxloom\.example\.test\/a2a\/artifacts\/[A-Za-z0-9_-]{43}$/);
  expect(parts[1]!.raw).toBeUndefined();
  expect(parts[2]).toMatchObject({ filename: "voxloom-context.txt", mediaType: "text/plain" });
  expect(parts[2]!.text).not.toMatch(/定时任务|scheduled tasks|reload/i);
  expect(parts[2]!.text).toContain("接收方可使用自己的授权能力");
}, 60_000);

test("a1c without one it is a {raw (base64), filename, mediaType} part", async () => {
  const { parts, bytes } = await wireParts(null);
  expect(parts[1]).toMatchObject({ filename: "hello.txt", mediaType: "application/x-hello" });
  expect(Buffer.from(String(parts[1]!.raw), "base64").equals(bytes)).toBe(true);
  expect(parts[1]!.url).toBeUndefined();
}, 60_000);

test("a2 SendMessage answered by a direct { message } completes without a remote task id", async () => {
  const p = handRolledPeer();
  const f = await outboundFixture({ remotes: [remoteAgent("raw", p.cardUrl)] });
  const { calls } = await f.run([{ tool: "call", args: { target: to("raw"), message: "direct please" } }]);
  expect(calls[0]).toMatchObject({ state: "completed", childKind: "a2a", remoteTaskId: null, resultText: "direct reply" });
}, 60_000);

test("a3 input-required: the question reaches the caller, send_input with the same taskId completes", async () => {
  const p = handRolledPeer();
  const f = await outboundFixture({ remotes: [remoteAgent("raw", p.cardUrl)] });
  const { calls, results } = await f.run([
    { tool: "call", args: { target: to("raw"), message: "ask something" } },
    { tool: "send_input", args: r => ({ call_id: callIdOf(r), message: "host-7" }) },
  ]);
  expect(results[0]).toContain("input_required");
  expect(results[0]).toContain("which host?");
  expect(results[1]).toContain("echo:host-7");
  expect(calls[0]).toMatchObject({ state: "completed", childKind: "a2a" });
  expect(p.log.received).toEqual(["ask something", "host-7"]);
  // The follow-up carried the first task's id, so the peer holds exactly one task.
  expect(p.tasks.size).toBe(1);
  expect([...p.tasks.values()][0]!.history).toHaveLength(2);
}, 60_000);

test("a4 GetTask is used to read back state; CancelTask on a hanging task ends the call cancelled", async () => {
  const p = handRolledPeer();
  const f = await outboundFixture({ remotes: [remoteAgent("raw", p.cardUrl)] });
  const { calls } = await f.run([
    { tool: "submit", args: { target: to("raw"), message: "hang" } },
    { tool: "get", args: r => ({ call_id: callIdOf(r) }) },
    { tool: "cancel", args: r => ({ call_id: callIdOf(r) }) },
  ]);
  expect(calls[0]).toMatchObject({ state: "cancelled", reason: "caller_cancelled" });
  expect(p.log.methods).toContain("CancelTask");
  expect(p.log.cancelled).toHaveLength(1);
  expect(p.tasks.get(p.log.cancelled[0]!)!.state).toBe("TASK_STATE_CANCELED");
}, 60_000);

test("a5 a card advertising streaming:false is driven by SendMessage + GetTask polling", async () => {
  const p = handRolledPeer({ streaming: false, bearer: true });
  const f = await outboundFixture({ remotes: [remoteAgent("raw", p.cardUrl, "bearer")] });
  const { calls } = await f.run([{ tool: "call", args: { target: to("raw"), message: "poll me" } }]);
  expect(calls[0]).toMatchObject({ state: "completed", resultText: "echo:poll me" });
  expect(p.log.methods).not.toContain("SendStreamingMessage");
  expect(p.log.methods[0]).toBe("SendMessage");
  expect(p.log.methods).toContain("GetTask");
  expect(p.log.versions.every(v => v === "1.0")).toBe(true);
  expect(p.log.auth.every(v => v === "Bearer secret-token")).toBe(true);
}, 60_000);

test("a6 non-streaming input-required then follow-up works over SendMessage/GetTask", async () => {
  const p = handRolledPeer({ streaming: false });
  const f = await outboundFixture({ remotes: [remoteAgent("raw", p.cardUrl)] });
  const asked = await f.run([
    { tool: "call", args: { target: to("raw"), message: "ask again" } },
    { tool: "send_input", args: r => ({ call_id: callIdOf(r), message: "host-9" }) },
  ]);
  expect(asked.results[0]).toContain("which host?");
  expect(asked.results[1]).toContain("echo:host-9");
  expect(p.log.methods).not.toContain("SendStreamingMessage");
}, 60_000);

test("a7 non-streaming cancel of a hanging task goes through CancelTask", async () => {
  const p = handRolledPeer({ streaming: false });
  const f = await outboundFixture({ remotes: [remoteAgent("raw", p.cardUrl)] });
  const cancelled = await f.run([
    { tool: "submit", args: { target: to("raw"), message: "hang" } },
    { tool: "cancel", args: r => ({ call_id: callIdOf(r) }) },
  ]);
  expect(cancelled.calls[0]).toMatchObject({ state: "cancelled" });
  expect(p.log.methods).toContain("CancelTask");
}, 60_000);

// ================================================================ (b) hand-rolled client against A2aInboundServer
const ASK = { tool: "ask", args: { prompt: "Which project?" } } as const;
const FINAL = "Final answer for the client.";

async function inboundFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "a2a-handrolled-in-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture:model", instructions: "Be brief. SECRET-INSTRUCTIONS" });
  modelsFile(paths);
  const hold = new Set<string>();
  /** The latest request text the scripted model saw per marker. */
  const seenInput: Record<string, string> = {};
  const gateway: llmGateway.ModelGateway = {
    async *astream(request) {
      const text = JSON.stringify(request.messages);
      const delivery = checkedDeliveryAnswer(request.messages, request.tool_schemas);
      if (delivery !== null) {
        yield { kind: "model.content.delta", payload: { delta: delivery } };
        yield { kind: "model.stop", payload: { reason: "stop" } };
        return;
      }
      const marker = /MARK-\d+/u.exec(text)?.[0];
      if (marker !== undefined) seenInput[marker] = text;
      if (marker === undefined) { yield { kind: "model.content.delta", payload: { delta: "Done." } }; yield { kind: "model.stop", payload: { reason: "stop" } }; return; }
      for (let i = 0; i < 400 && hold.has(marker) && (request as { signal?: AbortSignal }).signal?.aborted !== true; i += 1) await Bun.sleep(25);
      const index = request.messages.filter(m => m.role === "tool").length;
      if (marker === "MARK-4" && index === 0) { yield* toolCall("ask_user_question", ASK.args, "call-ask"); return; }
      for (const part of ["Final answer ", "for the ", "client."]) yield { kind: "model.content.delta", payload: { delta: part } };
      yield { kind: "model.stop", payload: { reason: "stop" } };
    },
  };
  const driver: PersonalActionDriver = { async *execute() { yield { kind: "completed", payload: { ok: true } }; } };
  let host: RuntimeHost | null = null;
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    agentCalls: { callableAgents: () => [] }, // turns on the collaboration store, hence artifact import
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
  const view = (): PersonalAgentView => ({ ownerAccountId: USER, agentId: agent.agentId, revision: agent.revision, name: "Assistant", access: "off",
    serviceProfile: { ...DEFAULT_AGENT_SERVICE_PROFILE, intro: "Helps with tasks", specialty: "ops" }, kind: "local", a2aCardUrl: null, a2aAuth: "none", a2aPublished: true, maxTaskRuntimeSeconds: 300 });
  const grant = [{ ownerAccountId: USER, agentId: agent.agentId }];
  const tokens: Record<string, A2aClientIdentity> = {
    "vlu_token-a": { tokenId: "tok-a", userId: USER, agents: grant },
    "vlu_token-b": { tokenId: "tok-b", userId: USER, agents: grant },
  };
  let server: A2aInboundServer | null = null;
  const http = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 30, fetch: async request => (await server!.handle(request)) ?? new Response("nope", { status: 404 }) });
  cleanups.push(() => http.stop(true));
  const base = `http://127.0.0.1:${http.port}`;
  server = new A2aInboundServer({
    origin: base, service, store: service.a2aInbound(), publishedTtlMs: 0, pollMs: 40,
    authenticate: request => tokens[/^Bearer (\S+)$/u.exec(request.headers.get("authorization") ?? "")?.[1] ?? ""] ?? null,
    resolveAgent: () => view(),
    publishedAgent: id => id === agent.agentId ? { ownerAccountId: USER, view: view() } : null,
  });
  service.setRunEventRetain(id => server!.retains(id));
  const cardUrl = `${base}/a2a/agents/${agent.agentId}/.well-known/agent-card.json`;
  const auth = (token = "vlu_token-a") => ({ Authorization: `Bearer ${token}` });
  /** The raw client: discover the RPC URL from the Card exactly as an integrator would. */
  const discover = async () => {
    const card = await (await fetch(cardUrl)).json() as { supportedInterfaces: Array<{ url: string }> };
    return { card, rpcUrl: card.supportedInterfaces[0]!.url };
  };
  const until = async (id: string, pick: (v: PersonalTaskView) => boolean) => {
    for (let i = 0; i < 800; i += 1) { const v = await service.task(USER, id); if (pick(v)) return v; await Bun.sleep(25); }
    throw new Error("timeout");
  };
  return { service, hold, seenInput, discover, auth, until, inbound: service.a2aInbound() };
}

/** Stream a message and collect results until the stream ends or `stop` matches. */
async function streamUntil(res: Response, stop: (r: Record<string, any>) => boolean = isTerminalStatusUpdate): Promise<Array<Record<string, any>>> {
  const out: Array<Record<string, any>> = [];
  for await (const r of streamResults(res)) { out.push(r); if (stop(r)) break; }
  return out;
}
const noKind = (value: unknown): void => { expect(JSON.stringify(value)).not.toMatch(/"kind"\s*:/); };

test("b1 raw client: card -> SendStreamingMessage -> GetTask, with 1.0 names and no kind fields", async () => {
  const f = await inboundFixture();
  const { card, rpcUrl } = await f.discover();
  expect(card.supportedInterfaces[0]).toMatchObject({ protocolBinding: "JSONRPC", protocolVersion: "1.0" });
  const res = await rpcPost(rpcUrl, "SendStreamingMessage", { message: wireMessage("MARK-1 hello") }, f.auth());
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  const events = await streamUntil(res);
  expect(events[0]!.task.status.state).toBe("TASK_STATE_SUBMITTED");
  const states = events.filter(e => e.statusUpdate).map(e => e.statusUpdate.status.state);
  expect(states).toContain("TASK_STATE_WORKING");
  expect(states.at(-1)).toBe("TASK_STATE_COMPLETED");
  const artifacts = events.filter(e => e.artifactUpdate).map(e => textOfParts(e.artifactUpdate.artifact));
  expect(artifacts).toEqual([FINAL]);
  for (const e of events) { noKind(e); expect(JSON.stringify(e)).not.toMatch(/\$case/); }
  expect(events[0]!.task.artifacts ?? []).toEqual([]);
  const taskId = events[0]!.task.id as string;
  const got = await (await rpcPost(rpcUrl, "GetTask", { id: taskId }, f.auth(), 7)).json() as any;
  expect(got.id).toBe(7);
  const t = got.result.task ?? got.result;
  expect(t.id).toBe(taskId);
  expect(t.status.state).toBe("TASK_STATE_COMPLETED");
  expect(t.artifacts.map(textOfParts)).toEqual([FINAL]);
  noKind(t);
}, 60_000);

test("b2 input-required then SendMessage follow-up with the same taskId/contextId completes the same task", async () => {
  const f = await inboundFixture();
  const { rpcUrl } = await f.discover();
  const events = await streamUntil(await rpcPost(rpcUrl, "SendStreamingMessage", { message: wireMessage("MARK-4 need a project") }, f.auth()),
    r => r.statusUpdate?.status.state === "TASK_STATE_INPUT_REQUIRED");
  const last = events.at(-1)!.statusUpdate;
  expect(last.status.state).toBe("TASK_STATE_INPUT_REQUIRED");
  expect(textOfParts(last.status.message)).toBe("Which project?");
  const { id, contextId } = events[0]!.task as { id: string; contextId: string };
  const second = await (await rpcPost(rpcUrl, "SendMessage", { message: wireMessage("Project Orion", { taskId: id, contextId }) }, f.auth(), 2)).json() as any;
  expect(second.error).toBeUndefined();
  const task = second.result.task;
  expect(task.id).toBe(id);
  expect(task.contextId).toBe(contextId);
  expect(task.status.state).toBe("TASK_STATE_COMPLETED");
  expect(task.artifacts.map(textOfParts)).toEqual([FINAL]);
  noKind(task);
}, 60_000);

test("b3 CancelTask on a running task returns CANCELED and the personal task is cancelled", async () => {
  const f = await inboundFixture();
  const { rpcUrl } = await f.discover();
  f.hold.add("MARK-5");
  const events = await streamUntil(await rpcPost(rpcUrl, "SendStreamingMessage", { message: wireMessage("MARK-5 slow") }, f.auth()), r => r.statusUpdate?.status.state === "TASK_STATE_WORKING");
  const id = events[0]!.task.id as string;
  const canceled = await (await rpcPost(rpcUrl, "CancelTask", { id }, f.auth(), 3)).json() as any;
  expect(canceled.error).toBeUndefined();
  expect((canceled.result.task ?? canceled.result).status.state).toBe("TASK_STATE_CANCELED");
  const requestId = f.inbound.get(id)!.requestId!;
  expect((await f.until(requestId, v => v.status === "cancelled")).status).toBe("cancelled");
  f.hold.clear();
}, 60_000);

test("b4 errors: unknown method -32601, foreign task id -32001, missing bearer 401, unknown task -32001", async () => {
  const f = await inboundFixture();
  const { rpcUrl } = await f.discover();
  const wrong = await (await rpcPost(rpcUrl, "NoSuchMethod", {}, f.auth())).json() as any;
  expect(wrong.error.code).toBe(-32601);
  const events = await streamUntil(await rpcPost(rpcUrl, "SendStreamingMessage", { message: wireMessage("MARK-6 mine") }, f.auth()));
  const id = events[0]!.task.id as string;
  for (const method of ["GetTask", "CancelTask"]) {
    const foreign = await (await rpcPost(rpcUrl, method, { id }, f.auth("vlu_token-b"))).json() as any;
    expect(foreign.error.code).toBe(-32001);
    expect(JSON.stringify(foreign)).not.toContain(USER);
  }
  const missing = await (await rpcPost(rpcUrl, "GetTask", { id: randomUUID() }, f.auth())).json() as any;
  expect(missing.error.code).toBe(-32001);
  const unauth = await rpcPost(rpcUrl, "GetTask", { id }, {});
  expect(unauth.status).toBe(401);
  expect(unauth.headers.get("www-authenticate")).toBe("Bearer");
  // The owner of the task still sees it.
  const own = await (await rpcPost(rpcUrl, "GetTask", { id }, f.auth())).json() as any;
  expect((own.result.task ?? own.result).status.state).toBe("TASK_STATE_COMPLETED");
}, 60_000);

test("b5 raw client: a {text} part plus a {raw (base64), mediaType, filename} part is imported and the task completes", async () => {
  const f = await inboundFixture();
  const { rpcUrl } = await f.discover();
  const csv = "host,threads\nweb-1,812\n";
  const message = { ...wireMessage("MARK-7 look at the attachment"), parts: [{ text: "MARK-7 look at the attachment" },
    { raw: Buffer.from(csv).toString("base64"), mediaType: "text/csv", filename: "samples.csv" }] };
  const res = await (await rpcPost(rpcUrl, "SendMessage", { message }, f.auth(), 5)).json() as any;
  expect(res.error).toBeUndefined();
  const task = res.result.task ?? res.result;
  expect(task.status.state).toBe("TASK_STATE_COMPLETED");
  expect(f.seenInput["MARK-7"]).toContain("可读取的产物：samples.csv revision_id=");
  const requestId = f.inbound.get(task.id)!.requestId!;
  const [rev] = f.service.artifactStore()!.list(requestId, { limit: 10 });
  expect(rev).toMatchObject({ name: "samples.csv", mediaType: "text/csv", sizeBytes: Buffer.byteLength(csv) });
  expect(Buffer.from(f.service.artifactStore()!.readBytes(requestId, rev!.revisionId).bytes).toString("utf8")).toBe(csv);
  // a url part to a private address is refused by policy and only listed
  const refused = { ...wireMessage("MARK-7 b"), parts: [{ text: "MARK-7 b" }, { url: "https://10.0.0.5/secret.csv?token=T", filename: "s.csv" }] };
  const second = await (await rpcPost(rpcUrl, "SendMessage", { message: refused }, f.auth(), 6)).json() as any;
  expect((second.result.task ?? second.result).status.state).toBe("TASK_STATE_COMPLETED");
  expect(f.seenInput["MARK-7"]).toContain("外部引用（未导入）：s.csv https://10.0.0.5/secret.csv");
  expect(f.seenInput["MARK-7"]).not.toContain("token=T");
}, 60_000);

test("b6 SubscribeToTask on the raw wire: the snapshot first, then the later events; a finished task is UnsupportedOperation", async () => {
  const f = await inboundFixture();
  const { rpcUrl } = await f.discover();
  f.hold.add("MARK-7");
  const started = await streamUntil(await rpcPost(rpcUrl, "SendStreamingMessage", { message: wireMessage("MARK-7 slow") }, f.auth()), r => r.statusUpdate?.status.state === "TASK_STATE_WORKING");
  const id = started[0]!.task.id as string;
  const res = await rpcPost(rpcUrl, "SubscribeToTask", { id }, f.auth(), 11);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  const frames: Array<Record<string, any>> = [];
  let released = false;
  for await (const frame of sseEvents(res)) {
    const envelope = frame as { jsonrpc: string; id: number; result: Record<string, any> };
    expect(envelope).toMatchObject({ jsonrpc: "2.0", id: 11 });
    frames.push(envelope.result);
    if (!released) { released = true; f.hold.clear(); }
  }
  expect(frames[0]!.task.id).toBe(id);
  expect(["TASK_STATE_SUBMITTED", "TASK_STATE_WORKING"]).toContain(frames[0]!.task.status.state);
  expect(frames.slice(1).every(r => r.statusUpdate !== undefined || r.artifactUpdate !== undefined)).toBe(true);
  expect(frames.at(-1)!.statusUpdate.status.state).toBe("TASK_STATE_COMPLETED");
  expect(frames.filter(r => r.artifactUpdate).map(r => textOfParts(r.artifactUpdate.artifact))).toEqual([FINAL]);
  for (const r of frames) noKind(r);
  // The task is finished now: the SDK refuses to subscribe (-32004), as an error frame on the stream.
  const late = [] as unknown[];
  for await (const frame of sseEvents(await rpcPost(rpcUrl, "SubscribeToTask", { id }, f.auth(), 12))) late.push(frame);
  expect(late).toHaveLength(1);
  expect((late[0] as { id: number; error: { code: number } })).toMatchObject({ id: 12, error: { code: -32004 } });
  // Another key cannot subscribe to it at all.
  const foreign = [] as unknown[];
  for await (const frame of sseEvents(await rpcPost(rpcUrl, "SubscribeToTask", { id }, f.auth("vlu_token-b"), 13))) foreign.push(frame);
  expect((foreign[0] as { error: { code: number } }).error.code).toBe(-32001);
}, 60_000);

test("b7 ListTasks on the raw wire: paging, filters and per-key isolation", async () => {
  const f = await inboundFixture();
  const { rpcUrl } = await f.discover();
  const submit = async (token: string, text: string, contextId?: string) =>
    (await streamUntil(await rpcPost(rpcUrl, "SendStreamingMessage", { message: wireMessage(text, contextId ? { contextId } : {}) }, f.auth(token))))[0]!.task as { id: string; contextId: string };
  const mine = [await submit("vlu_token-a", "MARK-8 one"), await submit("vlu_token-a", "MARK-8 two", "ctx-shared"), await submit("vlu_token-a", "MARK-8 three")];
  const theirs = [await submit("vlu_token-b", "MARK-8 other")];
  const list = async (token: string, params: Record<string, unknown>) => ((await (await rpcPost(rpcUrl, "ListTasks", params, f.auth(token), 21)).json()) as any);
  const page1 = await list("vlu_token-a", { pageSize: 2 });
  expect(page1).toMatchObject({ jsonrpc: "2.0", id: 21 });
  expect(Object.keys(page1.result).sort()).toEqual(expect.arrayContaining(["nextPageToken", "pageSize", "tasks", "totalSize"]));
  expect(page1.result.tasks).toHaveLength(2);
  expect(page1.result.pageSize).toBe(2);
  expect(page1.result.totalSize).toBe(3);
  expect(page1.result.nextPageToken).not.toBe("");
  const page2 = await list("vlu_token-a", { pageSize: 2, pageToken: page1.result.nextPageToken });
  expect(page2.result.tasks).toHaveLength(1);
  expect(page2.result.nextPageToken ?? "").toBe("");
  const listed = [...page1.result.tasks, ...page2.result.tasks].map((t: { id: string }) => t.id).sort();
  expect(listed).toEqual(mine.map(t => t.id).sort());
  for (const t of [...page1.result.tasks, ...page2.result.tasks]) { noKind(t); expect(t.artifacts ?? []).toEqual([]); } // artifacts are left out unless asked for
  // Filters.
  const byContext = await list("vlu_token-a", { contextId: "ctx-shared" });
  expect(byContext.result.tasks.map((t: { id: string }) => t.id)).toEqual([mine[1]!.id]);
  const done = await list("vlu_token-a", { status: "TASK_STATE_COMPLETED" });
  expect(done.result.tasks).toHaveLength(3);
  expect((await list("vlu_token-a", { status: "TASK_STATE_WORKING" })).result.tasks).toHaveLength(0);
  const withArtifacts = await list("vlu_token-a", { includeArtifacts: true, pageSize: 1 });
  expect(withArtifacts.result.tasks[0].artifacts.map(textOfParts)).toEqual([FINAL]);
  // The other key sees only its own task, and none of ours.
  const other = await list("vlu_token-b", {});
  expect(other.result.tasks.map((t: { id: string }) => t.id)).toEqual([theirs[0]!.id]);
  expect(other.result.totalSize).toBe(1);
  // Bad parameters are -32602-class errors, not an empty list.
  expect((await list("vlu_token-a", { pageSize: 0 })).error.code).toBeLessThan(0);
}, 60_000);

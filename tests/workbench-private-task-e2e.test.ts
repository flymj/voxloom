import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { bootstrapBuiltinPlugins } from "../src/plugins/builtin-packages.ts";
import { createPersonalCredentialDirs } from "../src/accounts/personal-tools/credential-dirs.ts";
import { LoopScheduler } from "../src/loops/scheduler.ts";
import { Database } from "bun:sqlite";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
// Workbench private tasks end to end (slices W1+W2): the DingTalk C12 harness with a workbench connection and a signed-in account. REAL: Dispatcher, ledger, ChannelTaskCoordinator, PrivateTaskDeliveryPump,
// PersonalToolsService and the REAL agent-executor child process. Fakes: the DingTalk channel adapter (records sends),
// the upstream model behind the real LLM proxy, the provider action driver and the identity table.
import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PersonalActionDriver } from "../src/accounts/personal-tools/action-driver.ts";
import { decideWorkbenchAdmission, resolveWorkbenchSender } from "../src/accounts/personal-tools/channel-admission.ts";
import { ChannelTaskCoordinator } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { ChannelTaskLedger } from "../src/accounts/personal-tools/channel-ledger.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { startPersonalExecutorLink } from "../src/admin/console-server.ts";
import { ensureLlmProxy } from "../src/admin/llm-proxy.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { AdminService } from "../src/admin/admin-service.ts";
import { WorkbenchAdapter } from "../src/channels/workbench/adapter.ts";
import { ensureWorkbenchConnection } from "../src/channels/workbench/ensure.ts";
import { workbenchConversationId, type WorkbenchPushEvent } from "../src/channels/workbench/model.ts";
import { handlePrivateTaskDecision } from "../src/accounts/private-task-channel.ts";
import type { SelfUpdateAgent } from "../src/accounts/personal-tools/self-config.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { PrivateTaskDeliveryPump, createChannelDeliverySend } from "../src/dispatch/private-task-delivery.ts";
import { StreamDeliveryPump } from "../src/dispatch/stream-pump.ts";
import { createChannelStreamingPorts } from "../src/admin/channel-streaming-ports.ts";
import { createRootStreamPort, createWorkerStreamHandler } from "../src/accounts/private-task-channel.ts";
import { PRIVATE_TASK_ACCOUNT_REQUIRED_TEXT, createLedgerIntakePort } from "../src/dispatch/private-task-intake.ts";
import { WORKBENCH_SENDER_ID } from "../src/channels/workbench/model.ts";
import type { ChannelEvent } from "../src/domain.ts";
import type { ExecutorLinkServer } from "../src/executor/link-server.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";
import { McpInboundHttp } from "../src/mcp/inbound/http.ts";
import { executeInboundTool } from "../src/mcp/inbound/execute.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import { createPersonalMemoryService } from "../src/knowledge/personal-memory-service.ts";
import { personalMemoryDir } from "../src/config/paths.ts";
import { withFeatures } from "../src/config/features.ts";

const U1 = "11111111-1111-4111-8111-111111111111", U2 = "22222222-2222-4222-8222-222222222222", U3 = "33333333-3333-4333-8333-333333333333";
const SECRET = "channel-e2e-secret-0123456789abcdef";
const UPSTREAM_KEY = "sk-live-UPSTREAM-KEY-e2e-9f8e7d6c5b4a39281716";
const GID = process.getgid!();
const REPO = join(import.meta.dir, "..");
const cleanups: Array<() => void | Promise<void>> = [];
const releases: Array<() => void> = [];
// Unblock simulated upstream requests before stopping services that await them.
afterEach(async () => { for (const release of releases.splice(0)) release(); const errors: unknown[] = []; for (const cleanup of cleanups.splice(0).reverse()) { try { await cleanup(); } catch (error) { errors.push(error); } } if (errors.length) throw new AggregateError(errors, "fixture cleanup failed"); });
const tmp = (prefix: string) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix))); cleanups.push(() => removeAccountTestRoot(dir)); return dir; };

type Step = "search" | "ask" | "fail" | "hold" | "self" | "break" | "live" | "memory_note" | "memory_search";
/** Stops a streamed model response until the test calls `upstream.go()`. */
const HOLD = Symbol("hold");
/** Scripted task text by tool-result count; terminal text is replayed as chunks during checked final delivery. */
type Streams = Record<string, Record<number, Array<string | typeof HOLD>>>;
/** Upstream script per marker found in the conversation text; the final answer is `Done <marker>` unless `streams` gives it text. */
function fakeUpstream(scripts: Record<string, Step[]>, selfCall?: () => Record<string, unknown>, streams: Streams = {}, loop?: { url: string; commands?: string[] }) {
  const log = { requests: [] as string[], deliveries: [] as string[], loopErrors: [] as string[], tools: new Set<string>() };
  let loopStep = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  releases.push(release);
  let go!: () => void;
  const streamGate = new Promise<void>((resolve) => { go = resolve; });
  releases.push(go);
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/chat/completions") return new Response("no", { status: 404 });
      const body = await request.json() as { messages: Array<{ role: string; content?: unknown }>; tools?: Array<{ function?: { name?: string } }>; stream?: boolean };
      const checkedAnswer = checkedDeliveryAnswer(body.messages, body.tools);
      if (checkedAnswer !== null) {
        log.deliveries.push(JSON.stringify(body.messages));
        // Keep chunk boundaries and delivery holds while echoing exactly the answer Runtime checked.
        const parts = Object.values(streams).flatMap(turns => Object.values(turns)).find(parts => parts.filter(part => part !== HOLD).join("") === checkedAnswer) ?? [checkedAnswer];
        const chunk = (content: string) => ({ id: "delivery", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] });
        if (body.stream === false) return Response.json({ id: "delivery", object: "chat.completion", model: "m", choices: [{ index: 0, message: { role: "assistant", content: checkedAnswer }, finish_reason: "stop" }] });
        return new Response(new ReadableStream<Uint8Array>({ async start(controller) {
          for (const part of parts) {
            if (part === HOLD) { await streamGate; continue; }
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk(part))}\n\n`));
            await Bun.sleep(60);
          }
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ ...chunk(""), choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`));
          controller.close();
        } }), { headers: { "content-type": "text/event-stream" } });
      }
      let confirmation: Record<string, unknown> | null = null;
      try { confirmation = JSON.parse(String(body.messages.findLast(message => message.role === "user")?.content)); } catch {}
      if ((body.tools?.length ?? 0) === 0 && typeof confirmation?.final_answer === "string" && Array.isArray(confirmation?.goals) && Array.isArray(confirmation?.actions)) {
        const message = { role: "assistant", content: '{"aligned":true,"gaps":[]}' };
        if (body.stream === false) return Response.json({ id: "confirmation", object: "chat.completion", model: "m", choices: [{ index: 0, message, finish_reason: "stop" }] });
        const event = { id: "confirmation", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: message, finish_reason: null }] };
        return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      if (loop) {
        log.requests.push(JSON.stringify(body.messages));
        const plans: Array<{ operation?: string; args?: Record<string, unknown>; final?: string }> = [
          { operation: "start", args: { goal: "持续跟进 LOOP-REAL issue" } },
          { operation: "run_command", args: { purpose: "检查外部 issue 并核对结果", command: (loop.commands?.[0] ?? "/usr/bin/curl -sf " + loop.url + "/issue") } },
          { operation: "wait", args: { delay_seconds: 15, checkpoint: "LOOP-REAL checked issue once; read before writing", summary: "等待下一轮检查" } },
          { final: "已保存检查点。" },
          { operation: "run_command", args: { purpose: "检查外部 issue 并核对结果", command: (loop.commands?.[1] ?? "/usr/bin/curl -sf " + loop.url + "/issue") } },
          { operation: "run_command", args: { purpose: "检查外部 issue 并核对结果", command: (loop.commands?.[2] ?? "/usr/bin/curl -sf -X POST " + loop.url + "/comment --data 'processed'") } },
          { operation: "run_command", args: { purpose: "核对写入结果", command: (loop.commands?.[3] ?? "/usr/bin/curl -sf " + loop.url + "/comment/42") } },
          { operation: "complete", args: { summary: "LOOP-REAL 已读取两轮并回写评论" } },
          { final: "LOOP-REAL 已处理。" },
        ];
        const plan = plans[loopStep++];
        if (!plan) { log.loopErrors.push("Unexpected extra loop model turn " + loopStep); return new Response("Unexpected extra loop model turn", { status: 500 }); }
        const names = (body.tools ?? []).map(t => t.function?.name ?? "");
        const name = plan.operation === "run_command" ? names.find(n => n === "bash") : names.find(n => n.startsWith("agent_loop_" + plan.operation + "_"));
        if (plan.operation && !name) { log.loopErrors.push("Missing loop tool " + plan.operation + ": " + names.join(",")); return new Response(log.loopErrors.at(-1), { status: 500 }); }
        const message = name ? { role: "assistant", tool_calls: [{ id: `loop-call-${loopStep}`, type: "function", function: { name, arguments: JSON.stringify(plan.args) } }] } : { role: "assistant", content: plan.final };
        const finish = name ? "tool_calls" : "stop";
        if (body.stream === false) return Response.json({ id: "loop", object: "chat.completion", model: "m", choices: [{ index: 0, message, finish_reason: finish }] });
        const chunk = { id: "loop", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: message, finish_reason: null }] };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      const text = JSON.stringify(body.messages);
      log.requests.push(text);
      for (const tool of body.tools ?? []) log.tools.add(String(tool.function?.name ?? ""));
      const marker = Object.keys(scripts).filter((m) => text.includes(m)).sort((a, b) => text.lastIndexOf(b) - text.lastIndexOf(a))[0];
      const plan = marker === undefined ? undefined : scripts[marker]!;
      const index = body.messages.filter((m) => m.role === "tool").length;
      const step = plan?.[index];
      if (step === "fail") return new Response("upstream down", { status: 500 });
      if (step === "hold") await gate;
      const names = (body.tools ?? []).map((t) => String(t.function?.name ?? ""));
      const name = step === "search" ? names.find((n) => n.startsWith("personal_tools_execute")) : step === "ask" ? names.find((n) => n.startsWith("ask_user_question"))
        : step === "self" ? names.find((n) => n.includes("update_config"))
        : step === "memory_note" || step === "memory_search" ? names.find((n) => /agent.?self.*memory.?(note|search)/u.test(n) && n.includes(step === "memory_note" ? "note" : "search")) : undefined;
      const args = step === "search" ? { actionId: "dws.doc.search", arguments: { query: "roadmap" } } : step === "self" ? selfCall?.() ?? {}
        : step === "memory_note" ? { text: "团队的发布评审人是 Chen", idempotency_key: "e2e-note-1" } : step === "memory_search" ? { query: "发布评审人 Chen" } : { prompt: "Which project?" };
      const chunk = (delta: Record<string, unknown>, finish: string | null) => ({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
      const streamed = marker === undefined ? undefined : streams[marker]?.[index];
      if (streamed !== undefined && body.stream !== false && (name !== undefined || step === "break" || step === "live")) {
        const sse = (c: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(c)}\n\n`);
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            for (const part of streamed) {
              if (part === HOLD) { await streamGate; continue; }
              controller.enqueue(sse(chunk({ role: "assistant", content: part }, null)));
              await Bun.sleep(60);
            }
            // Stop the fixture server to break the socket: controller.error() becomes a clean HTTP EOF in Bun.
            if (step === "break") { void server.stop(true); return; }
            if (name !== undefined) controller.enqueue(sse(chunk({ tool_calls: [{ index: 0, id: `call-${log.requests.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, null)));
            controller.enqueue(sse(chunk({}, name !== undefined ? "tool_calls" : "stop")));
            controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      const chunks = name !== undefined
        ? [chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call-${log.requests.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, null), chunk({}, "tool_calls")]
        : [chunk({ role: "assistant", content: streamed?.filter(part => part !== HOLD).join("") ?? `Done ${marker ?? "plain"}` }, null), chunk({}, "stop")];
      if (body.stream === false) return Response.json({ id: "c1", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: chunks[0]!.choices[0]!.delta, finish_reason: name ? "tool_calls" : "stop" }] });
      return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, log, go };
}

async function harness(scripts: Record<string, Step[]>, options: { memory?: boolean; workbench?: boolean; stream?: Streams; loop?: { url: string; commands?: string[] }; plugin?: { id: "a1" | "gitlab"; binary: string; token: string; baseUrl?: string }; irrevocableOnly?: boolean } = {}) {
  const dispatch = makeDispatchFixture({ provider: "workbench" });
  const root = tmp("wb-e2e-");
  const paths = resolvePaths(root);
  let selfAgent: { agentId: string; revision: number } | null = null;
  const upstream = fakeUpstream(scripts, () => ({ expected_revision: selfAgent!.revision, patch: { knowloomKbs: ["kb-e2e"], displayName: "Renamed by self" } }), options.stream ?? {}, options.loop);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: upstream.url, apiKey: UPSTREAM_KEY, apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const proxy = ensureLlmProxy(root); cleanups.push(() => proxy.stop());
  const registry = dispatch.registry;
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief.", continuousTask: { enabled: options.loop !== undefined } });
  selfAgent = agent;
  // The owner worker's self-apply, as the Console serves it: classified, acknowledged, audited with source "self" and the approving user.
  const credentials = CredentialStore.open(join(tmp("wb-cred-"), "credentials.json"));
  const admin = new AdminService({ registry, workspaces: dispatch.workspaceManager, credentials });
  const updateAgent: SelfUpdateAgent = async (_owner, agentId, body) => {
    try {
      const result = admin.applyAgentAssistantPatch({ agentId, expectedRevision: body.expectedRevision, patch: body.patch as never, acknowledged: body.acknowledged, source: "self", actor: body.actor });
      return { status: 200, body: { revision: result.agent.revision, items: result.items } };
    } catch (error) {
      const name = error instanceof Error ? error.constructor.name : "";
      if (name === "AdminRevisionConflictError") return { status: 409, body: { code: "revision_conflict" } };
      if (name === "AdminConfirmationRequiredError") return { status: 409, body: { code: "confirmation_required", items: (error as unknown as { items: unknown }).items } };
      throw error;
    }
  };
  const driver: PersonalActionDriver = { async *execute() { yield { kind: "completed", payload: { ok: true } }; } };
  let server: ExecutorLinkServer | null = null;
  const enabled = new Map<string, boolean>([[U1, true], [U2, true]]);
  if (options.plugin) {
    const plugin = options.plugin, store = PersonalControlStore.open(root, {isUserEnabled: id => id === U1 || id === U2});
    try {
      const prefix = plugin.id === "a1" ? "A1" : "GITLAB";
      const sha = createHash("sha256").update(readFileSync(plugin.binary)).digest("hex");
      bootstrapBuiltinPlugins(store, {[`VOXLOOM_${prefix}_BINARY`]:plugin.binary,[`VOXLOOM_${prefix}_SHA256`]:sha});
      store.installations().setInstalled(U1,plugin.id,{installed:true,expectedRevision:0,idempotencyKey:randomUUID()});
      if (plugin.id === "gitlab") {
        if (!plugin.baseUrl) throw Error("GitLab fixture requires an instance");
        store.installations().configure(U1,plugin.id,{baseUrl:plugin.baseUrl},1);
      }
      const claim=store.claimProvider(U1,plugin.id,"auth"), attempt=randomUUID(), candidate=store.beginCandidate(claim,attempt);
      const dir=createPersonalCredentialDirs(root).ensureGenerationDir(U1,plugin.id,candidate.generation).dir;
      if (plugin.id === "gitlab") writeFileSync(join(dir,"connection.json"),JSON.stringify({baseUrl:plugin.baseUrl,token:plugin.token}),{mode:0o600});
      else writeFileSync(join(dir,"a1-token"),plugin.token,{mode:0o600});
      store.activateCandidate(claim,attempt,candidate.generation,{subjectId:"fixture",displayName:"Fixture",organizationId:null},(plugin.id === "a1" ? ["a1","acode"] : ["gitlab"]).map(id=>({id,ready:true,reason:null})));
      store.releaseClaim(claim);
    } finally {store.close();}
  }
  const memoryManager = options.memory === true ? new PersonalMemoryManager(personalMemoryDir(paths)) : undefined;
  if (memoryManager !== undefined) cleanups.push(() => memoryManager.close());
  const service = new PersonalToolsService({
    platformRoot: root, ...(memoryManager === undefined ? {} : { personalMemory: memoryManager }), ...(options.plugin ? {nativeCliOwner: U1} : {}), isUserEnabled: (userId) => enabled.get(userId) === true, ...(options.workbench === true ? { updateAgent } : {}),
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, executor: { ...(options.plugin ? {mode: "local" as const} : {}), link: () => server, boundaryVerified: () => true }, driver, loadAgent: (_p, ref) => registry.getAgent(ref.agentId) },
  });
  cleanups.push(() => service.close());
  const linkDir = tmp("exe-link-"); chmodSync(linkDir, 0o750);
  const executorRoot = tmp("exe-root-"); chmodSync(executorRoot, 0o700);
  const secretFile = join(tmp("exe-sec-"), "secret"); writeFileSync(secretFile, `${SECRET}\n`, { mode: 0o600 });
  server = await startPersonalExecutorLink({ config: { linkDir, linkGroupGid: GID, secretFile }, callbacks: service.executorCallbacks()!, platformRoot: root });
  expect(server).not.toBeNull();
  cleanups.push(() => server!.stop());
  await (async () => {
    const stderr = { text: "" };
    const proc = Bun.spawn([process.execPath, ...(options.irrevocableOnly ? ["--preload", join(REPO, "tests/helpers/irrevocable-only-preload.ts")] : []), join(REPO, "src/main.ts"), "agent-executor", "--data-dir", executorRoot, "--link", join(linkDir, "executor.sock"), "--secret-file", secretFile],
      { cwd: REPO, env: { PATH: process.env.PATH ?? "", HOME: executorRoot, VOXLOOM_EXECUTOR_ALLOW_SAME_UID_LINK: "1" }, stdout: "pipe", stderr: "pipe" });
    cleanups.push(() => { proc.kill("SIGKILL"); });
    void (async () => { for await (const c of proc.stderr as ReadableStream<Uint8Array>) stderr.text += new TextDecoder().decode(c); })();
    const end = Date.now() + 60_000;
    while (!server!.isLive()) { if (Date.now() > end) throw new Error("executor did not connect: " + stderr.text.slice(0, 300)); await Bun.sleep(25); }
  })();

  // The ledger is the platform's; this account's serve worker hosts the workbench and the Console consumes the rows.
  const ledger = ChannelTaskLedger.open(root); cleanups.push(() => ledger.close());
  const bind = (conversationId: string, mode: "private_task" | "conversation") => {
    registry.discover({ provider: "workbench", connectionId: "c1", conversationId, conversationKind: "direct", displayName: conversationId, seenAt: 1 });
    const bound = registry.bindGroup("c1", conversationId, agent.agentId, null, {});
    return mode === "private_task" ? registry.setInstallationTaskMode(bound.installationId, "private_task", bound.revision) : bound;
  };
  const coordinator = new ChannelTaskCoordinator({
    ledger, tasks: service, owner: "wb-e2e",
    // The Console's wiring: a workbench conversation is chosen for streaming whenever the installation produces run events.
    ...(options.stream === undefined ? {} : { streaming: createChannelStreamingPorts({ service, getConnection: () => null, verdictPath: join(root, "no-e0-verdict.json") }) }),
    resolveSender: (s, intake) => intake.provider === "workbench" ? resolveWorkbenchSender(s, intake, (id) => enabled.get(id) === true) : null,
    admission: ({ userId, intake }) => decideWorkbenchAdmission({ userId, intake, userEnabled: enabled.get(userId) === true }),
    loadAgent: (ref) => registry.getAgent(ref.agentId),
    policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
  });
  service.setChannelPublisher(coordinator);
  // `workbench: true` runs the account worker's real workbench half too: the adapter (HTTP, hub, tenant store), its private-task
  // sink for deliveries, and the decision hop to the root, which here is the real IPC handler over the same ledger.
  let live: null | {
    adapter: WorkbenchAdapter; origin: string; headers: Record<string, string>; connectionId: string; conversationId: string; events: WorkbenchPushEvent[];
  } = null;
  let sink: ReturnType<WorkbenchAdapter["privateTaskSink"]> = null;
  if (options.workbench === true) {
    // The fixture's connection "c1" is the workbench connection; give it the credential the adapter reads.
    const connection = ensureWorkbenchConnection(registry, credentials);
    credentials.putDingTalkSecret(connection.secretRef, "e2e-workbench-token");
    const adapter = new WorkbenchAdapter({
      credentials,
      acceptInbound: async (event) => { const accepted = registry.acceptEvent(event); return { inboxId: accepted.inboxId, duplicate: !accepted.inserted }; },
      listen: { hostname: "127.0.0.1", port: 0 }, registry, workspaces: dispatch.workspaceManager, accountWorker: true,
    });
    await adapter.connect(connection);
    cleanups.push(() => adapter.disconnect(connection.connectionId));
    const url = adapter.openUrl()!; const origin = url.slice(0, url.indexOf("/#"));
    const token = decodeURIComponent(new URL(url).hash.replace(/^#token=/, ""));
    const conversationId = workbenchConversationId(agent.agentId);
    const events: WorkbenchPushEvent[] = [];
    cleanups.push(adapter.hub.subscribe(conversationId, (event) => events.push(event)));
    adapter.setPrivateTaskDecider(async (input) => {
      const replies: Array<{ result: string; code?: string }> = [];
      handlePrivateTaskDecision({ type: "private_task_decision", requestId: "e2e", input }, { accountId: U1, allowed: () => true, ledger: () => ledger, send: (m) => replies.push(m as never) });
      return replies[0]?.result === "ok" ? "ok" : (replies[0]?.code ?? "decision_failed") as never;
    });
    sink = adapter.privateTaskSink();
    live = { adapter, origin, connectionId: connection.connectionId, conversationId, events, headers: { authorization: `Bearer ${token}`, origin, "content-type": "application/json" } };
  }
  const pump = new PrivateTaskDeliveryPump({ ledger, hostAccountId: U1, send: createChannelDeliverySend(dispatch.channel, undefined, sink ?? undefined), owner: "wb-e2e-pump" });
  // The serve root's stream pump, wired to the account worker over the real stream envelopes (root port -> worker handler), as app.ts does.
  // The worker's own channel adapter must never see a workbench stream: it throws if it does.
  let streamPump: StreamDeliveryPump | null = null;
  const streamOps: string[] = [];
  if (options.stream !== undefined) {
    let toWorker: (message: unknown) => boolean = () => false;
    const rootPort = createRootStreamPort((message) => { toWorker(message); });
    const refuse = async (): Promise<never> => { throw new Error("the worker's channel adapter must not carry a workbench stream"); };
    toWorker = createWorkerStreamHandler({ startStream: refuse, updateStream: refuse, sendFinalized: refuse, capabilities: () => { throw new Error("no capabilities"); } },
      (message) => { rootPort.receive(message); }, { workbench: sink! });
    streamPump = new StreamDeliveryPump({
      ledger, throttleMs: 50, previewThrottleMs: 20,
      log: { readPage: (id, after, limit) => service.runEventLog.readPage(ledger.getIntake(id)?.requestId ?? id, after, limit), finalBody: (id) => service.runEventLog.finalBody(ledger.getIntake(id)?.requestId ?? id) },
      send: {
        capabilities: () => { throw new Error("a preview never asks for capabilities"); },
        startStream: (input) => { streamOps.push("start"); return rootPort.port.startStream(input); },
        updateStream: (input) => { streamOps.push(input.final ? "final" : "update"); return rootPort.port.updateStream(input); },
        sendFinalized: (input) => { streamOps.push("finalized"); return rootPort.port.sendFinalized(input); },
      },
      preview: (record) => ledger.getIntake(record.intakeId)?.provider === "workbench",
      visibility: () => ({ conversationKind: "direct", tainted: false, epoch: 0, approvalActive: true, recipientAddressable: true }),
    });
    streamPump.start();
    cleanups.push(() => streamPump!.stop());
  }
  // `account: U1` is the account worker's own configuration; the root process / a root bearer session has none.
  const dispatcherFor = (account: string | null) => new Dispatcher({
    ...dispatch.dependencies,
    privateTaskIntake: { port: createLedgerIntakePort(ledger), hostAccountId: U1, ...(account === null ? {} : { workbenchAccountId: account }) },
  });
  const dispatcher = dispatcherFor(U1);
  let n = 0;
  const say = (conversationId: string, text: string, senderId = WORKBENCH_SENDER_ID) => registry.acceptEvent({
    provider: "workbench", connectionId: "c1", transportEventId: `e-${++n}`, conversationId, conversationKind: "direct", conversationTitle: conversationId,
    senderId, senderDisplayName: "Operator", mentioned: true, messageType: "text", text, occurredAt: 0, receivedAt: 0,
  } as ChannelEvent);
  const sends = () => dispatch.channel.sent.map((s) => ({ target: JSON.stringify(s.target), kind: (s.target as { conversationKind?: string }).conversationKind ?? "", text: s.message.text }));
  const tick = async (d: Dispatcher = dispatcher) => { await d.tick(); await coordinator.tick(); await pump.tick(); };
  const settle = async (done: () => boolean, ms = 90_000) => {
    const end = Date.now() + ms;
    for (;;) { await tick(); if (done()) return; if (Date.now() > end) throw new Error("timeout; sends=" + JSON.stringify(sends())); await Bun.sleep(25); }
  };
  const quiet = async (rounds = 12, d: Dispatcher = dispatcher) => { for (let i = 0; i < rounds; i += 1) { await tick(d); await Bun.sleep(25); } };
  const intakes = () => ledger.listIntake({ limit: 100 });
  const taskIds = () => intakes().map((r) => r.requestId).filter((id): id is string => id !== null);
  const trace = async (user: string, id: string) => (await service.trace(user, id, { after: 0, limit: 500 })).steps.map((s) => s.kind);
  cleanups.push(async () => {
    const db = new Database(join(root, "control/personal-tools.sqlite"), { readonly: true });
    try {
      const active = db.query<{ user_id: string; request_id: string }, []>("SELECT r.user_id,r.request_id FROM personal_requests r JOIN personal_runtime_slots s USING(request_id) WHERE s.phase <> 'closed'").all();
      for (const row of active) await service.cancelTask(row.user_id, row.request_id);
      const end = Date.now() + 10_000;
      while ((db.query("SELECT count(*) AS count FROM personal_runtime_slots WHERE phase <> 'closed'").get() as { count: number }).count) {
        if (Date.now() > end) throw new Error("private-task fixture runtime closure not observed");
        await Bun.sleep(10);
      }
      await service.drain();
    } finally { db.close(); }
  });
  return { memoryManager, dispatch, registry, service, ledger, coordinator, upstream, bind, say, sends, settle, quiet, tick, intakes, taskIds, trace, dispatcherFor, enabled, agent, admin, streamOps, live: live as typeof live };
}

const textsTo = (h: Awaited<ReturnType<typeof harness>>, needle: string) => h.sends().filter((s) => s.target.includes(needle)).map((s) => s.text);

describe("workbench private tasks end to end (real executor child)", () => {
  test("task, memory, question, 新会话, refusals and the untouched conversation mode", async () => {
    const h = await harness({ "M-HELLO": [], "M-MEM": [], "M-ASK": ["ask"], "M-FRESH": [] });
    h.bind("priv", "private_task"); h.bind("plain", "conversation");
    const results = (conversation: string) => textsTo(h, conversation);

    // the signed-in user's message is their own personal task; the answer comes back into the same workbench conversation
    h.say("priv", "M-HELLO please");
    await h.settle(() => results("priv").some((t) => t.includes("Done M-HELLO")));
    expect(results("priv")[0]).not.toContain("Done");
    const first = h.taskIds()[0]!;
    expect(h.intakes()[0]).toMatchObject({ provider: "workbench", userId: U1, hostAccountId: U1, agentOwnerId: U1, outcome: "task",
      connectionScope: "workbench:c1:" + U1, sender: { clientId: "c1", corpId: U1, subjectKind: "account", subjectId: U1 } });
    expect((await h.service.task(U1, first)).request.source).toMatchObject({ provider: "workbench", conversationId: "priv" });
    await h.quiet(4);
    const steps = await h.trace(U1, first);
    for (const kind of ["channel.ingress", "task.admitted", "run.settled", "channel.delivered"]) expect(steps).toContain(kind);
    expect((await h.service.tasks(U2, 50)).length).toBe(0);
    // finalized delivery to the account's 1:1 target, never a group
    expect(h.sends().find((s) => s.text.includes("Done M-HELLO"))!.kind).toBe("direct");
    // the private task never ran the in-process conversation
    expect(h.dispatch.runtime.calls).toHaveLength(0);

    // the same conversation continues the session
    h.say("priv", "M-MEM follow up");
    await h.settle(() => results("priv").some((t) => t.includes("Done M-MEM")));
    expect(h.upstream.log.requests.filter((r) => r.includes("M-MEM")).at(-1)!).toContain("M-HELLO");

    // question -> the next message answers it on the SAME task
    h.say("priv", "M-ASK start");
    await h.settle(() => results("priv").some((t) => t.includes("Which project?")));
    const asked = new Set(h.taskIds()).size;
    h.say("priv", "Project Atlas");
    await h.settle(() => results("priv").some((t) => t.includes("Done M-ASK")));
    expect(new Set(h.taskIds()).size).toBe(asked);

    // 新会话: the next task does not see the earlier context
    h.say("priv", "新会话");
    await h.settle(() => results("priv").some((t) => t.includes("已开始新会话")));
    h.say("priv", "M-FRESH again");
    await h.settle(() => results("priv").some((t) => t.includes("Done M-FRESH")));
    expect(h.upstream.log.requests.filter((r) => r.includes("M-FRESH")).at(-1)!).not.toContain("M-HELLO");

    // another user's account or a foreign Agent never becomes a task (rows as a compromised or confused writer would leave them)
    const tasksBefore = h.taskIds().length;
    const forged = (messageId: string, over: Record<string, unknown>) => h.ledger.submitIntake({
      provider: "workbench", hostAccountId: U1, connectionId: "c1", installationId: "inst", conversationId: "priv", conversationKind: "direct", messageId,
      sender: { clientId: "c1", corpId: U1, subjectKind: "account", subjectId: U1, displayName: "x" }, agentOwnerId: U1, agentId: h.agent.agentId,
      agentRevision: h.agent.revision, text: "M-HELLO forged", ...over,
    } as never).intakeId;
    const foreignSender = forged("f1", { sender: { clientId: "c1", corpId: U2, subjectKind: "account", subjectId: U2, displayName: "x" } });
    const foreignAgent = forged("f2", { agentOwnerId: U2 });
    await h.settle(() => [foreignSender, foreignAgent].every((id) => h.ledger.getIntake(id)?.state === "settled"));
    for (const id of [foreignSender, foreignAgent]) expect(h.ledger.getIntake(id)).toMatchObject({ outcome: "rejected", reason: "workbench_identity_unavailable" });
    expect(h.taskIds().length).toBe(tasksBefore);
    expect((await h.service.tasks(U2, 50)).length).toBe(0);

    // a disabled account is refused at admission time
    h.enabled.set(U1, false);
    const disabled = forged("f3", {});
    await h.settle(() => h.ledger.getIntake(disabled)?.state === "settled");
    expect(h.ledger.getIntake(disabled)).toMatchObject({ outcome: "rejected" });
    h.enabled.set(U1, true);

    // a non-private workbench conversation is untouched: no intake row, the conversation runtime runs
    const rows = h.intakes().length;
    h.dispatch.runtime.calls.length = 0;
    h.say("plain", "hello there");
    await h.quiet(20);
    expect(h.intakes().length).toBe(rows);
    expect(h.dispatch.runtime.calls.length).toBeGreaterThan(0);
  }, 300_000);

  test("an injected personal memory block rides the real executor's host additions without breaking the instruction contract", () => withFeatures(["personal-memory"], async () => {
    const h = await harness({ "M-MEMRUN": [] }, { memory: true });
    h.bind("priv", "private_task");
    // a profile entry the next message injects as a suffix block (what 记住： writes)
    createPersonalMemoryService({ manager: h.memoryManager! }).remember({ accountId: U1, agentId: h.agent.agentId }, { text: "团队使用 pnpm 管理依赖（而不是 npm/yarn）。" });
    h.say("priv", "M-MEMRUN 用什么管依赖");
    await h.settle(() => textsTo(h, "priv").some((t) => t.includes("Done M-MEMRUN")));
    const id = h.taskIds()[0]!;
    const steps = JSON.stringify((await h.service.trace(U1, id, { after: 0, limit: 500 })).steps);
    expect(steps).toContain("memory.personal.injected");
    expect(steps).not.toContain("executor_run_failed");
    expect(steps).not.toContain("differ from their instructionBlocks");
    expect(h.upstream.log.requests.filter((r) => r.includes("M-MEMRUN")).at(-1)!).toContain("pnpm");
  }), 300_000);

  test("C1: a pending un-offered skill draft rides the real executor as a MEMORY_SKILL_DRAFTS suffix block, once, without breaking the instruction contract", () => withFeatures(["personal-memory"], async () => {
    const h = await harness({ "M-DRAFT": [], "M-AGAIN": [] }, { memory: true });
    h.service.setAdmin({ context: () => null, tenant: null });
    h.bind("priv", "private_task");
    const memory = h.memoryManager!.open({ accountId: U1, agentId: h.agent.agentId }).memory();
    const draft = memory.addSkillCandidate({ name: "memory-smoke-all", description: "你多次提到的做法：发布前跑冒烟。", body: "# t\n\n1. a\n", sourceIds: ["src-e2e"], createdAt: 1 })!;
    h.say("priv", "M-DRAFT 帮我看看");
    await h.settle(() => textsTo(h, "priv").some((t) => t.includes("Done M-DRAFT")));
    const id = h.taskIds()[0]!;
    const steps = JSON.stringify((await h.service.trace(U1, id, { after: 0, limit: 500 })).steps);
    expect(steps).not.toContain("executor_run_failed");
    expect(steps).not.toContain("differ from their instructionBlocks");
    const request = h.upstream.log.requests.filter((r) => r.includes("M-DRAFT")).at(-1)!;
    expect(request).toContain("MEMORY_SKILL_DRAFTS");
    expect(request).toContain("memory-smoke-all");
    expect(request).toContain("dismiss_skill_candidate");
    expect(memory.auditEvents(["skill_candidate.offered"]).map((e) => e.detail)).toEqual([{ candidateId: draft.candidateId }]);
    h.say("priv", "M-AGAIN 再问一个");
    await h.settle(() => textsTo(h, "priv").some((t) => t.includes("Done M-AGAIN")));
    expect(h.upstream.log.requests.filter((r) => r.includes("M-AGAIN")).at(-1)!).not.toContain("MEMORY_SKILL_DRAFTS");
  }), 300_000);

  test("C3: a run that holds propose_skill_revision carries the 技能修订 awareness rule through the real executor and completes; without admin it does not", () => withFeatures(["personal-memory"], async () => {
    const h = await harness({ "M-REV": [], "M-NOREV": [] }, { memory: true });
    h.service.setAdmin({ context: () => null, tenant: null });
    h.bind("priv", "private_task");
    h.say("priv", "M-REV 帮我写周报");
    await h.settle(() => textsTo(h, "priv").some((t) => t.includes("Done M-REV")));
    const steps = JSON.stringify((await h.service.trace(U1, h.taskIds()[0]!, { after: 0, limit: 500 })).steps);
    expect(steps).not.toContain("executor_run_failed");
    expect(steps).not.toContain("differ from their instructionBlocks");
    const request = h.upstream.log.requests.filter((r) => r.includes("M-REV")).at(-1)!;
    expect(request).toContain("技能修订：");
    expect(request).toContain("propose_skill_revision");
  }), 300_000);

  test("C3: without the admin wiring the same run carries no 技能修订 rule", () => withFeatures(["personal-memory"], async () => {
    const h = await harness({ "M-NOREV": [] }, { memory: true });
    h.bind("priv", "private_task");
    h.say("priv", "M-NOREV 帮我写周报");
    await h.settle(() => textsTo(h, "priv").some((t) => t.includes("Done M-NOREV")));
    expect(h.upstream.log.requests.filter((r) => r.includes("M-NOREV")).at(-1)!).not.toContain("技能修订：");
  }), 300_000);

  test("agent_self memory operations register with the real Runtime in the executor child and a scripted model call to memory_note and memory_search round-trips; a run without a store is not offered them", () => withFeatures(["personal-memory"], async () => {
    const h = await harness({ "M-AGMEM": ["memory_note", "memory_search"] }, { memory: true });
    h.bind("priv", "private_task");
    h.say("priv", "M-AGMEM 记一下评审的事");
    await h.settle(() => textsTo(h, "priv").some((t) => t.includes("Done M-AGMEM")));
    const id = h.taskIds()[0]!;
    const steps = JSON.stringify((await h.service.trace(U1, id, { after: 0, limit: 500 })).steps);
    expect(steps).not.toContain("executor_run_failed");
    expect(steps).toContain("memory.agent.note");
    expect(steps).toContain("memory.agent.search");
    // The host's own memory.agent.* steps carry counts only (the model's tool-call arguments are traced by the Runtime as for any tool).
    const hostSteps = JSON.stringify((await h.service.trace(U1, id, { after: 0, limit: 500 })).steps.filter(step => String(step.kind).startsWith("memory.agent.")));
    expect(hostSteps).not.toContain("发布评审人");
    // The Runtime offered the model the three operations (registered under the 32-operation provider cap, granted by the parent's flag).
    const offered = [...h.upstream.log.tools].filter(name => /memory/u.test(name));
    expect(offered.some(name => name.includes("memory_note") || name.includes("memorynote"))).toBe(true);
    expect(offered.some(name => name.includes("memory_search") || name.includes("memorysearch"))).toBe(true);
    expect(offered.some(name => name.includes("memory_get") || name.includes("memoryget"))).toBe(true);
    // The note was written by the parent (automatic, unconfirmed) and the model's second call read it back through the link.
    const entries = h.memoryManager!.open({ accountId: U1, agentId: h.agent.agentId }).memory().list().filter(entry => entry.content === "团队的发布评审人是 Chen");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ origin: "extractor", tier: "observation", status: "active" });
    const last = h.upstream.log.requests.filter((r) => r.includes("M-AGMEM")).at(-1)!;
    expect(last).toContain("short_code");
    expect(last).toMatch(/layer[\\"]+:\s*[\\"]+agent/u);
    expect(last).toContain("长期记忆");
  }), 300_000);

  test("a private task without a personal memory store is not offered the memory operations", async () => {
    const h = await harness({ "M-NOMEM": [] });
    h.bind("priv", "private_task");
    h.say("priv", "M-NOMEM hello");
    await h.settle(() => textsTo(h, "priv").some((t) => t.includes("Done M-NOMEM")));
    expect([...h.upstream.log.tools].some(name => /memory.?(note|search|get)/u.test(name))).toBe(false);
    expect(h.upstream.log.requests.filter((r) => r.includes("M-NOMEM")).at(-1)!).not.toContain("长期记忆：");
  }, 300_000);

  test("cancel while a task is held running delivers the cancelled text", async () => {
    const h = await harness({ "M-HOLD": ["hold"] });
    h.bind("priv", "private_task");
    h.say("priv", "M-HOLD long job");
    await h.settle(() => h.taskIds().length === 1);
    const id = h.taskIds()[0]!;
    await h.quiet(8);
    h.say("priv", "取消");
    await h.settle(() => textsTo(h, "priv").some((t) => t.includes("取消")), 60_000);
    expect(textsTo(h, "priv")).not.toContain("已接收，正在为你处理。");
    expect((await h.service.task(U1, id)).status).toBe("cancelled");
  }, 120_000);

  test("a root bearer session is told to sign in and nothing is written", async () => {
    const h = await harness({});
    h.bind("priv", "private_task");
    const root = h.dispatcherFor(null);
    h.say("priv", "M-HELLO as root");
    for (let i = 0; i < 20 && !textsTo(h, "priv").includes(PRIVATE_TASK_ACCOUNT_REQUIRED_TEXT); i += 1) { await h.tick(root); await Bun.sleep(25); }
    expect(textsTo(h, "priv")).toEqual([PRIVATE_TASK_ACCOUNT_REQUIRED_TEXT]);
    expect(h.intakes()).toEqual([]);
    expect(h.dispatch.runtime.calls).toHaveLength(0);
  }, 120_000);

  test("another operator surface (a teammate peer) is not taken as the account's message", async () => {
    const h = await harness({});
    h.bind("priv", "private_task");
    h.say("priv", "M-HELLO from a peer", "agent:teammate");
    await h.quiet(10);
    expect(h.intakes()).toEqual([]);
  }, 120_000);
});

describe("approval cards in the workbench conversation (real executor child, real workbench adapter)", () => {
  test("default private mode, send a task that proposes a capability-widening self change, see the card and the running state, approve it in the conversation, and a reload keeps everything", async () => {
    const h = await harness({ "M-SELF": ["self", "hold"] }, { workbench: true });
    const w = h.live!;
    const api = (path: string, init: RequestInit = {}) => fetch(`${w.origin}/api/workbench/v1${path}`, { headers: w.headers, ...init });
    const post = (path: string, body: unknown) => api(path, { method: "POST", body: JSON.stringify(body) });
    const cid = encodeURIComponent(w.conversationId);
    const read = async () => await (await api(`/conversations/${cid}/messages`)).json() as { messages: Array<Record<string, any>>; task: Record<string, any> | null; busy: unknown };

    // A new personal conversation is private by default; explicitly enabling it again remains supported.
    const opened = await (await post("/threads", { agentId: h.agent.agentId })).json() as { taskMode: string; installationRevision: number };
    expect(opened.taskMode).toBe("private_task");
    const on = await post(`/conversations/${cid}/task-mode`, { taskMode: "private_task", expectedRevision: opened.installationRevision });
    expect(on.status).toBe(200);
    expect((await on.json() as { taskMode: string }).taskMode).toBe("private_task");

    // the message goes through the real workbench ingest, the dispatcher and the coordinator
    expect((await post(`/conversations/${cid}/messages`, { text: "M-SELF please widen yourself" })).status).toBe(202);
    const card = async () => (await read()).messages.find((m) => m.messageType === "approval_card" && m.card.state === "pending")?.card;
    let pending: Record<string, any> | undefined;
    for (let i = 0; i < 600 && pending === undefined; i += 1) { await h.tick(); pending = await card(); if (pending === undefined) await Bun.sleep(25); }
    expect(pending).toBeDefined();
    expect(pending!.approvalKind).toBe("agent_config");
    expect(pending!.items).toContainEqual(expect.objectContaining({ tier: "confirm", after: expect.stringContaining("kb-e2e") }));
    expect(pending!.items).toContainEqual(expect.objectContaining({ tier: "direct", before: "Assistant", after: "Renamed by self" }));
    // nothing is written before the decision
    expect(h.registry.getAgent(h.agent.agentId)!.displayName).toBe("Assistant");

    // the conversation shows the task as still running, waiting for the approval, across a reload
    await h.quiet(4);
    expect((await read()).task).toMatchObject({ state: "waiting_for_approval", requestId: pending!.requestId });
    expect(w.events.filter((e) => e.type === "status" && e.phase === "task").map((e) => (e as { state: string }).state)).toContain("running");
    // the card text came from the host: the model's words (the Agent name it chose) are in the diff only as the proposed value
    expect(JSON.stringify(pending)).not.toContain("M-SELF");

    // approve in the conversation: the browser route -> worker -> IPC handler -> ledger -> coordinator -> service
    const path = `/conversations/${cid}/private-tasks/${pending!.requestId}/approvals/${encodeURIComponent(pending!.approvalId)}`;
    expect((await post(path, { decision: "approve", expectedRevision: pending!.revision + 7 })).status).toBe(202); // stale revision: accepted by the route, settled as changed
    let settled: Record<string, any> | undefined;
    for (let i = 0; i < 400 && settled === undefined; i += 1) {
      await h.tick(); await Bun.sleep(10);
      settled = (await read()).messages.find((m) => m.card?.approvalId === pending!.approvalId && m.card.state !== "pending")?.card;
    }
    expect(settled!.state).toBe("expired"); // 已过期或已变化
    expect(h.registry.getAgent(h.agent.agentId)!.displayName).toBe("Assistant");
    // a decision is final for its approval: the card cannot be decided again from the page
    expect((await post(path, { decision: "approve", expectedRevision: pending!.revision })).status).toBe(409);
  }, 240_000);

  test("approve with the card's own revision writes the change as source self, settles the card, and the final result clears the running state", async () => {
    const h = await harness({ "M-SELF": ["self", "hold"] }, { workbench: true });
    const w = h.live!;
    const api = (path: string, init: RequestInit = {}) => fetch(`${w.origin}/api/workbench/v1${path}`, { headers: w.headers, ...init });
    const post = (path: string, body: unknown) => api(path, { method: "POST", body: JSON.stringify(body) });
    const cid = encodeURIComponent(w.conversationId);
    const read = async () => await (await api(`/conversations/${cid}/messages`)).json() as { messages: Array<Record<string, any>>; task: Record<string, any> | null };
    const opened = await (await post("/threads", { agentId: h.agent.agentId })).json() as { installationRevision: number };
    await post(`/conversations/${cid}/task-mode`, { taskMode: "private_task", expectedRevision: opened.installationRevision });
    await post(`/conversations/${cid}/messages`, { text: "M-SELF go" });
    let pending: Record<string, any> | undefined;
    for (let i = 0; i < 3600 && pending === undefined; i += 1) { await h.tick(); pending = (await read()).messages.find((m) => m.messageType === "approval_card")?.card; if (pending === undefined) await Bun.sleep(25); }
    expect(pending).toBeDefined();

    const path = `/conversations/${cid}/private-tasks/${pending!.requestId}/approvals/${encodeURIComponent(pending!.approvalId)}`;
    expect((await post(path, { decision: "approve", expectedRevision: pending!.revision })).status).toBe(202);
    let approved: Record<string, any> | undefined;
    for (let i = 0; i < 400 && approved === undefined; i += 1) {
      await h.tick(); await Bun.sleep(10);
      approved = (await read()).messages.find((m) => m.card?.approvalId === pending!.approvalId && m.card.state !== "pending")?.card;
    }
    expect(approved!.state).toBe("approved");
    expect(h.registry.getAgent(h.agent.agentId)).toMatchObject({ displayName: "Renamed by self", knowloomKbs: ["kb-e2e"] });
    expect(h.admin.listAgentRevisions(h.agent.agentId, 5)[0]).toMatchObject({ source: "self" });
    const steps = await h.trace(U1, pending!.requestId);
    expect(steps).toContain("channel.approval_decision");

    // the approval is done, the task is still running (the upstream is held): the conversation keeps saying so
    await h.quiet(4);
    expect((await read()).task).toMatchObject({ requestId: pending!.requestId });
    expect(["running", "waiting_for_approval"]).toContain((await read()).task!.state);
    // release the upstream: the result arrives in the conversation, stored, and the running state and the card's buttons are gone
    for (const release of releases) release();
    for (let i = 0; i < 2400; i += 1) {
      await h.tick(); await Bun.sleep(10);
      if ((await read()).messages.some((m) => m.messageType === "text" && String(m.text).includes("Done M-SELF"))) break;
    }
    const after = await read();
    expect(after.messages.some((m) => String(m.text).includes("Done M-SELF"))).toBe(true);
    expect(after.task).toBeNull();
    expect(w.events.filter((e) => e.type === "status" && e.phase === "task").at(-1)).toMatchObject({ state: "done" });
    // the result and the card never entered the workspace transcript
    const installation = h.registry.findInstallation("workbench", w.connectionId, w.conversationId)!;
    expect(h.dispatch.workspaceManager.open(installation).listConversationMessages().some((m) => m.text.includes("Done M-SELF"))).toBe(false);
  }, 240_000);
});

describe("streamed answers in the workbench conversation (real executor child, real workbench adapter, real stream pump over the worker envelopes)", () => {
  type Harness = Awaited<ReturnType<typeof harness>>;
  const session = async (h: Harness) => {
    const w = h.live!;
    const api = (path: string, init: RequestInit = {}) => fetch(`${w.origin}/api/workbench/v1${path}`, { headers: w.headers, ...init });
    const post = (path: string, body: unknown) => api(path, { method: "POST", body: JSON.stringify(body) });
    const cid = encodeURIComponent(w.conversationId);
    const read = async () => await (await api(`/conversations/${cid}/messages`)).json() as { messages: Array<Record<string, any>>; task: Record<string, any> | null; stream: { streamId: string; content: string } | null };
    const opened = await (await post("/threads", { agentId: h.agent.agentId })).json() as { installationRevision: number };
    expect((await post(`/conversations/${cid}/task-mode`, { taskMode: "private_task", expectedRevision: opened.installationRevision })).status).toBe(200);
    const say = async (text: string) => expect((await post(`/conversations/${cid}/messages`, { text })).status).toBe(202);
    const until = async (done: () => boolean | Promise<boolean>, what: string, ms = 90_000) => {
      const end = Date.now() + ms;
      for (;;) { await h.tick(); if (await done()) return; if (Date.now() > end) throw new Error(`timeout waiting for ${what}; events=${JSON.stringify(w.events.slice(-12))}`); await Bun.sleep(15); }
    };
    const deltas = () => w.events.flatMap((e) => (e.type === "start" || e.type === "delta") ? [e as Extract<WorkbenchPushEvent, { type: "start" | "delta" }>] : []);
    const answers = async (needle: string) => (await read()).messages.filter((m) => m.messageType === "text" && m.direction === "assistant" && String(m.text).includes(needle));
    return { w, api, post, cid, read, say, until, deltas, answers };
  };
  const visible = (events: Array<{ content: string }>) => events.map((e) => e.content).filter((c) => c.trim() !== "");

  test("irrevocable_v1 Runtime: the answer arrives token by token in order, is stored once, and nothing of it reaches the transcript, memory or peers", async () => {
    // Turn 1 produces private provisional words and asks a question; turn 2 streams the checked final answer.
    const h = await harness({ "M-STREAM": ["ask"] }, { workbench: true, irrevocableOnly: true, stream: { "M-STREAM": { 0: ["Let me ", "check first."], 1: ["Hel", "lo, ", "stream", "ed ", "world"] } } });
    const s = await session(h);
    await s.say("M-STREAM please");
    await s.until(async () => (await s.read()).messages.some((m) => String(m.text).includes("Which project?")), "the question");
    // Provisional task prose stays private; only the question is delivered before a checked answer exists.
    expect(visible(s.deltas()).some((c) => c.includes("Let me"))).toBe(false);
    expect((await s.read()).stream).toBeNull();
    const beforeAnswer = s.deltas().length;
    await s.say("Project Atlas");
    await s.until(async () => (await s.answers("Hello, streamed world")).length > 0, "the stored answer");
    await h.quiet(10);

    // After the question the final answer grows by prefix, in order, and no delta is a terminal message.
    const second = visible(s.deltas().slice(beforeAnswer));
    expect(second.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < second.length; i += 1) expect(second[i]!.startsWith(second[i - 1]!)).toBe(true);
    expect(second.every((c) => "Hello, streamed world".startsWith(c) || c === "")).toBe(true);
    expect(s.deltas().some((e) => e.type === "delta" && e.final)).toBe(false);
    // the running state kept being reported while the answer streamed in
    expect(s.w.events.some((e) => e.type === "status" && e.phase === "task" && e.state === "running")).toBe(true);

    // exactly one stored copy of the answer and of the question, one finalized event each; the stream preceded the answer
    expect(await s.answers("Hello, streamed world")).toHaveLength(1);
    expect(await s.answers("Which project?")).toHaveLength(1);
    const finals = s.w.events.filter((e) => e.type === "finalized");
    expect(finals.filter((e) => JSON.stringify((e as { presentation: unknown }).presentation).includes("Hello, streamed world"))).toHaveLength(1);
    const firstDelta = s.w.events.findIndex((e, i) => i >= beforeAnswer && e.type === "delta" && e.content.includes("Hel"));
    const finalIndex = s.w.events.findIndex((e) => e.type === "finalized" && JSON.stringify(e).includes("Hello, streamed world"));
    expect(firstDelta).toBeGreaterThanOrEqual(0);
    expect(firstDelta).toBeLessThan(finalIndex);

    // the live answer is gone, the running state is gone, and the stream record is finished
    const after = await s.read();
    expect(after.stream).toBeNull();
    expect(after.task).toBeNull();
    const id = h.taskIds()[0]!;
    const record = h.ledger.listIntake({ limit: 10 }).map((i) => h.ledger.streamRecord(i.intakeId)).find((r) => r !== null)!;
    expect(record).toMatchObject({ mode: "streaming", hostAccountId: U1, connectionId: s.w.connectionId });
    expect(record.terminalVersion).not.toBeNull();
    expect(h.ledger.pendingStreamIds()).toEqual([]);
    expect((await h.service.task(U1, id)).status).toBe("completed");
    expect(h.streamOps).not.toContain("finalized");
    expect(h.streamOps.at(-1)).toBe("final");

    // privacy: not in the workspace transcript, not in any shared room
    const installation = h.registry.findInstallation("workbench", s.w.connectionId, s.w.conversationId)!;
    const transcript = h.dispatch.workspaceManager.open(installation).listConversationMessages();
    expect(transcript.some((m) => m.direction !== "inbound" && (m.text.includes("Let me") || m.text.includes("world")))).toBe(false);
    expect(h.dispatch.runtime.calls).toHaveLength(0);
  }, 240_000);

  test("irrevocable_v1 Runtime: a reload while the answer streams shows the text so far, and the stream goes on to the one stored answer", async () => {
    const h = await harness({ "M-RELOAD": [] }, { workbench: true, irrevocableOnly: true, stream: { "M-RELOAD": { 0: ["First half ", HOLD, "second half"] } } });
    const s = await session(h);
    await s.say("M-RELOAD please");
    await s.until(() => visible(s.deltas()).some((c) => c.includes("First half")), "the first part of the answer");

    // a fresh page load: the snapshot (messages route and event stream) carries the text so far and the running task
    const reloaded = await s.read();
    expect(reloaded.task).toMatchObject({ state: "running" });
    expect(reloaded.stream?.content).toContain("First half");
    expect(reloaded.messages.some((m) => String(m.text).includes("First half"))).toBe(false); // transient, not stored
    const events = await s.api(`/conversations/${s.cid}/events`);
    const reader = events.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    expect(first).toContain('"type":"snapshot"');
    expect(first).toContain("First half");

    // the model goes on: the page that reloaded sees the rest arrive, and the answer is stored exactly once
    h.upstream.go();
    await s.until(async () => (await s.answers("First half second half")).length > 0, "the stored answer");
    await h.quiet(8);
    expect(visible(s.deltas()).some((c) => c.includes("second half"))).toBe(true);
    expect(await s.answers("First half second half")).toHaveLength(1);
    const done = await s.read();
    expect(done.stream).toBeNull();
    expect(done.messages.filter((m) => String(m.text).includes("First half"))).toHaveLength(1);
  }, 240_000);

  test("irrevocable_v1 Runtime: 取消 while the answer streams stops it: the cancelled text replaces the live answer and no text arrives afterwards", async () => {
    const h = await harness({ "M-CANCEL": [] }, { workbench: true, irrevocableOnly: true, stream: { "M-CANCEL": { 0: ["Working on ", HOLD, "never shown"] } } });
    const s = await session(h);
    await s.say("M-CANCEL long job");
    await s.until(() => visible(s.deltas()).some((c) => c.includes("Working on")), "the first part of the answer");
    await s.say("取消");
    await s.until(async () => (await s.read()).messages.some((m) => m.messageType === "text" && String(m.text).includes("取消")), "the cancelled text");
    const id = h.taskIds()[0]!;
    expect((await h.service.task(U1, id)).status).toBe("cancelled");
    await h.quiet(10);
    h.upstream.go(); // a model that ignored the cancel must not bring text back
    await h.quiet(20);
    const after = await s.read();
    expect(after.stream).toBeNull();
    expect(after.task).toBeNull();
    expect(visible(s.deltas()).some((c) => c.includes("never shown"))).toBe(false);
    expect(after.messages.some((m) => String(m.text).includes("never shown"))).toBe(false);
    // the stream ended with the task, and the cancelled text is stored once
    const record = h.ledger.listIntake({ limit: 10 }).map((i) => h.ledger.streamRecord(i.intakeId)).find((r) => r !== null)!;
    expect(record.terminalVersion).not.toBeNull();
    expect(h.ledger.pendingStreamIds()).toEqual([]);
    expect(after.messages.filter((m) => String(m.text).includes("取消") && m.direction === "assistant")).toHaveLength(1);
  }, 240_000);

  // With `verbatim_v1` the Runtime publishes the checked answer itself, at once. "live" streams the model's own draft, so
  // HOLD stops the run before completion.
  test("verbatim_v1: the answer appears complete only once checked, is stored once, and nothing of it reaches the transcript, memory or peers", async () => {
    const answer = "Hello, streamed world";
    const h = await harness({ "M-VERB": ["ask", "live"] }, { workbench: true, stream: { "M-VERB": { 0: ["Let me ", "check first."], 1: ["Hel", "lo, ", HOLD, "stream", "ed ", "world"] } } });
    const s = await session(h);
    await s.say("M-VERB please");
    await s.until(async () => (await s.read()).messages.some((m) => String(m.text).includes("Which project?")), "the question");
    const beforeAnswer = s.deltas().length;
    const requests = h.upstream.log.requests.length;
    await s.say("Project Atlas");
    await s.until(() => h.upstream.log.requests.length > requests, "the model writing its draft");
    await h.quiet(10);
    expect(visible(s.deltas()).some((c) => c.includes("Let me") || c.includes("Hel"))).toBe(false);
    expect((await s.read()).stream).toBeNull();
    expect(await s.answers("Hel")).toHaveLength(0);

    h.upstream.go();
    await s.until(async () => (await s.answers(answer)).length > 0, "the stored answer");
    await h.quiet(10);
    // whatever was shown live was the whole answer, never a part of it
    expect(visible(s.deltas().slice(beforeAnswer)).filter((c) => c !== answer)).toEqual([]);
    expect(h.upstream.log.deliveries).toEqual([]);
    expect((await s.answers(answer)).map((m) => m.text)).toEqual([answer]);
    expect(s.w.events.filter((e) => e.type === "finalized" && JSON.stringify(e).includes(answer))).toHaveLength(1);
    const after = await s.read();
    expect(after.stream).toBeNull();
    expect(after.task).toBeNull();
    expect(h.ledger.pendingStreamIds()).toEqual([]);
    expect((await h.service.task(U1, h.taskIds()[0]!)).status).toBe("completed");
    const installation = h.registry.findInstallation("workbench", s.w.connectionId, s.w.conversationId)!;
    const transcript = h.dispatch.workspaceManager.open(installation).listConversationMessages();
    expect(transcript.some((m) => m.direction !== "inbound" && (m.text.includes("Let me") || m.text.includes("world")))).toBe(false);
    expect(h.dispatch.runtime.calls).toHaveLength(0);
  }, 240_000);

  test("verbatim_v1: a reload before completion shows the running task and none of the draft, and the answer is stored once", async () => {
    const h = await harness({ "M-VRELOAD": ["live"] }, { workbench: true, stream: { "M-VRELOAD": { 0: ["First half ", HOLD, "second half"] } } });
    const s = await session(h);
    await s.say("M-VRELOAD please");
    await s.until(() => h.upstream.log.requests.length > 0, "the model writing its draft");
    await h.quiet(10);
    const reloaded = await s.read();
    expect(reloaded.task).toMatchObject({ state: "running" });
    expect(reloaded.stream).toBeNull();
    expect(reloaded.messages.some((m) => m.direction === "assistant" && String(m.text).includes("First half"))).toBe(false);
    const events = await s.api(`/conversations/${s.cid}/events`);
    const reader = events.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    expect(first).toContain('"type":"snapshot"');
    expect(first).not.toContain("second half");

    h.upstream.go();
    await s.until(async () => (await s.answers("First half second half")).length > 0, "the stored answer");
    await h.quiet(8);
    expect(await s.answers("First half")).toHaveLength(1);
    expect((await s.read()).stream).toBeNull();
    expect(h.upstream.log.deliveries).toEqual([]);
  }, 240_000);

  test("verbatim_v1: 取消 before completion leaves no answer", async () => {
    const h = await harness({ "M-VCANCEL": ["live"] }, { workbench: true, stream: { "M-VCANCEL": { 0: ["Working on ", HOLD, "never shown"] } } });
    const s = await session(h);
    await s.say("M-VCANCEL long job");
    await s.until(() => h.upstream.log.requests.length > 0, "the model writing its draft");
    await s.say("取消");
    await s.until(async () => (await s.read()).messages.some((m) => m.direction === "assistant" && String(m.text).includes("取消")), "the cancelled text");
    await h.quiet(10);
    h.upstream.go();
    await h.quiet(20);
    expect((await h.service.task(U1, h.taskIds()[0]!)).status).toBe("cancelled");
    const after = await s.read();
    expect(after.stream).toBeNull();
    expect(after.task).toBeNull();
    expect(visible(s.deltas()).some((c) => c.includes("Working on") || c.includes("never shown"))).toBe(false);
    expect(after.messages.some((m) => m.direction === "assistant" && (String(m.text).includes("Working on") || String(m.text).includes("never shown")))).toBe(false);
    expect(h.ledger.pendingStreamIds()).toEqual([]);
  }, 240_000);

  test("verbatim_v1: 取消 after completion does not remove the answer", async () => {
    const h = await harness({ "M-VDONE": [] }, { workbench: true, stream: { "M-VDONE": { 0: ["Finished ", "answer"] } } });
    const s = await session(h);
    await s.say("M-VDONE please");
    await s.until(async () => (await s.answers("Finished answer")).length > 0, "the stored answer");
    await h.quiet(10);
    const id = h.taskIds()[0]!;
    await s.say("取消");
    await s.until(async () => (await s.answers("当前没有进行中的任务")).length > 0, "the reply that there is nothing to cancel");
    await h.quiet(10);
    expect((await h.service.task(U1, id)).status).toBe("completed");
    expect((await s.answers("Finished answer")).map((m) => m.text)).toEqual(["Finished answer"]);
  }, 240_000);

  test("a failure after a streamed turn ends the stream with the failure text, never the partial text as an answer", async () => {
    const h = await harness({ "M-FAIL": ["break"] }, { workbench: true, stream: { "M-FAIL": { 0: ["Looking it up for you"] } } });
    const s = await session(h);
    await s.say("M-FAIL please");
    await s.until(async () => (await h.service.task(U1, h.taskIds()[0] ?? "x").catch(() => ({ status: "" }))).status === "failed", "the failed task", 120_000);
    await s.until(async () => (await s.read()).task === null && (await s.read()).messages.some((m) => m.direction === "assistant" && m.messageType === "text"), "the failure message");
    await h.quiet(8);
    const after = await s.read();
    expect(after.stream).toBeNull();
    expect(after.task).toBeNull();
    // the partial turn was only ever a live text; the stored conversation holds the failure notice, not the turn
    expect(after.messages.some((m) => String(m.text).includes("Looking it up for you"))).toBe(false);
    expect(after.messages.filter((m) => m.direction === "assistant" && m.messageType === "text").length).toBeGreaterThanOrEqual(1);
    const record = h.ledger.listIntake({ limit: 10 }).map((i) => h.ledger.streamRecord(i.intakeId)).find((r) => r !== null)!;
    expect(record.terminalVersion).not.toBeNull();
    expect(h.ledger.pendingStreamIds()).toEqual([]);
    expect(s.w.events.filter((e) => e.type === "status" && e.phase === "task").at(-1)).toMatchObject({ state: "done" });
  }, 240_000);

  test("a stream that cannot reach the worker leaves the conversation exactly as without streaming: the answer is delivered and stored once", async () => {
    const h = await harness({ "M-BROKEN": [] }, { workbench: true, stream: { "M-BROKEN": { 0: ["Plain ", "answer ", "text"] } } });
    // the account worker is unreachable for streams (not for deliveries): the pump's sends all fail
    h.streamOps.length = 0;
    const s = await session(h);
    const real = h.live!.adapter.privateTaskSink()!;
    const originalStart = real.startPreview.bind(real), originalUpdate = real.updatePreview.bind(real);
    real.startPreview = () => { throw new Error("worker stream down"); };
    real.updatePreview = () => { throw new Error("worker stream down"); };
    cleanups.push(() => { real.startPreview = originalStart; real.updatePreview = originalUpdate; });
    await s.say("M-BROKEN please");
    await s.until(async () => (await s.answers("Plain answer text")).length > 0, "the stored answer");
    await h.quiet(10);
    expect(await s.answers("Plain answer text")).toHaveLength(1);
    expect(visible(s.deltas())).toEqual([]);
    expect((await s.read()).task).toBeNull();
    expect(h.streamOps).not.toContain("finalized");
  }, 240_000);
});


test("published MCP Agent autonomously starts, waits and completes across real executor cycles", async () => {
  let reads = 0, writes = 0, checks = 0;
  const external = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/issue") { reads++; return Response.json({ iid: 7, text: "unchanged issue" }); }
    if (request.method === "POST" && path === "/comment") { writes++; return Response.json({ id: 42 }); }
    if (path === "/comment/42") { checks++; return Response.json({ id: 42, body: "processed" }); }
    return new Response("missing", { status: 404 });
  } });
  cleanups.push(() => external.stop(true));
  const h = await harness({}, { loop: { url: `http://127.0.0.1:${external.port}` } });
  const entry = await h.service.publishMcpEntry(U1, {
    agentId: h.agent.agentId, agentRevision: h.agent.revision, audience: "registered", capabilities: { plugins: [], mcp: [] },
  });
  const http = new McpInboundHttp({
    authenticate: () => ({ ok: true, principal: { userId: U2, displayName: "caller", preset: "usage" } }),
    execute: (principal, name, args) => executeInboundTool(name, args, {
      principal, service: h.service, agents: { list: () => [], get: () => null },
    }),
  });
  const response = await http.handle(new Request("http://127.0.0.1/api/mcp/v1", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "submit_task", arguments: {
      agent: `${U1}/${h.agent.agentId}`, input: "持续跟进 LOOP-REAL issue", idempotencyKey: randomUUID(),
    } } }),
  }));
  const rpc = await response!.json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
  expect(rpc.result.isError).not.toBe(true);
  const submitted = JSON.parse(rpc.result.content[0]!.text) as { taskId: string };
  await h.settle(() => {
    if (h.upstream.log.loopErrors.length) throw new Error(h.upstream.log.loopErrors.join("\n"));
    return h.service.loops().byCycleRequest(submitted.taskId)?.status === "waiting";
  }, 60_000);
  const waiting = h.service.loops().byCycleRequest(submitted.taskId)!;
  expect(reads).toBe(1); expect(writes).toBe(0);
  expect(waiting.checkpoint).toContain("read before writing");
  expect((await h.service.task(U2, submitted.taskId)).request.source.mcpEntry?.entryId).toBe(entry.entryId);
  await expect(h.service.task(U1, submitted.taskId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  const scheduler = new LoopScheduler(h.service.loops(), {
    authorize: async loop => h.service.personalLoopAuthorized(loop), admit: loop => h.service.admitPersonalLoopCycle(loop),
  });
  expect(await scheduler.tick(waiting.nextWakeAt!)).toBe(true);
  await h.settle(() => {
    if (h.upstream.log.loopErrors.length) throw new Error(h.upstream.log.loopErrors.join("\n"));
    const state = h.service.loops().get(waiting.loopId);
    if (state?.status === "blocked" || state?.status === "paused") throw new Error(`loop ${state.status}: ${state.lastError}`);
    return state?.status === "completed";
  }, 60_000).catch(async error => {
    const tasks = await h.service.tasks(U2, 20);
    const traces = await Promise.all(tasks.map(task => h.service.trace(U2, task.request.requestId, { after: 0, limit: 100 })));
    throw new Error(`${String(error)}; traces=${JSON.stringify(traces)}`);
  });
  expect(reads).toBe(2); expect(writes).toBe(1); expect(checks).toBe(1);
  expect(h.service.loops().get(waiting.loopId)?.summary).toContain("已读取两轮");
  const tasks = await h.service.tasks(U2, 20);
  expect(tasks).toHaveLength(2);
  expect(tasks.every(task => task.request.agent.ownerAccountId === U1 && task.request.source.mcpEntry?.entryId === entry.entryId)).toBe(true);
  expect(h.upstream.log.requests.some(text => text.includes("read before writing"))).toBe(true);
}, 150_000);

test("continuous Agent uses the production executor to read, wait, read unchanged state, write and complete", async () => {
  let reads = 0, writes = 0, checks = 0;
  const external = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    if (new URL(request.url).pathname === "/issue") { reads++; return Response.json({ iid: 7, text: "unchanged issue" }); }
    if (request.method === "POST" && new URL(request.url).pathname === "/comment") { writes++; return Response.json({ id: 42 }); }
    if (request.method === "GET" && new URL(request.url).pathname === "/comment/42") { checks++; return Response.json({ id:42, body:"processed" }); }
    return new Response("missing", { status: 404 });
  } });
  cleanups.push(() => external.stop(true));
  const h = await harness({}, { loop: { url: `http://127.0.0.1:${external.port}` } });
  const conversation = "loop-real"; h.bind(conversation, "private_task"); h.say(conversation, "持续跟进 LOOP-REAL issue");
  let loopId = "";
  await h.settle(() => {
    if (h.upstream.log.loopErrors.length) throw new Error(h.upstream.log.loopErrors.join("\n"));
    const first = h.taskIds()[0]; const loop = first ? h.service.loops().byCycleRequest(first) : null;
    if (loop?.status !== "waiting") return false; loopId = loop.loopId; return true;
  }, 60_000);
  if (reads !== 1) throw new Error("No external read: " + h.upstream.log.requests.map(raw => (JSON.parse(raw) as Array<{role:string;content?:unknown}>).filter(m => m.role === "tool").map(m => String(m.content).slice(0, 1200))).slice(-3).flat().join(" | "));
  expect(reads).toBe(1); expect(writes).toBe(0);
  const waiting = h.service.loops().get(loopId)!; expect(waiting.checkpoint).toContain("read before writing");
  const scheduler = new LoopScheduler(h.service.loops(), { authorize: loop => h.coordinator.validateLoopSource(loop), admit: loop => h.coordinator.admitLoopCycle(loop) });
  expect(await scheduler.tick(waiting.nextWakeAt!)).toBe(true);
  await h.settle(() => h.service.loops().get(loopId)?.status === "completed", 60_000);
  expect(reads).toBe(2); expect(writes).toBe(1); expect(checks).toBe(1);
  expect(h.upstream.log.requests.some(text => text.includes("read before writing"))).toBe(true);
  expect(h.service.loops().get(loopId)?.summary).toContain("已读取两轮");
}, 150_000);

for (const provider of ['a1', 'gitlab'] as const) test(`continuous Agent uses the bound ${provider} command across two cycles and checks its write`, async () => {
  const dir=tmp(`loop-${provider}-`), token=`synthetic-${provider}-token`, calls:Array<{method:string;path:string;token:string|null}> = [];
  let tls: {cert:ReturnType<typeof Bun.file>;key:ReturnType<typeof Bun.file>}|undefined;
  let binary:string;
  if(provider==='gitlab') {
    const config=join(dir,'openssl.cnf'), cert=join(dir,'ca.pem'), key=join(dir,'key.pem');
    writeFileSync(config,'[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=127.0.0.1\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature,keyEncipherment,keyCertSign\n');
    const made=Bun.spawnSync(['/usr/bin/openssl','req','-x509','-newkey','rsa:2048','-nodes','-days','1','-keyout',key,'-out',cert,'-config',config],{stdout:'pipe',stderr:'pipe'});
    if(made.exitCode!==0)throw Error('TLS fixture setup failed: '+made.stderr.toString());
    tls={cert:Bun.file(cert),key:Bun.file(key)};
    binary=join(dir,'bun-with-fixture-ca');
    const quote=(s:string)=>"'"+s.replaceAll("'", "'\\''")+"'";
    writeFileSync(binary,`#!/bin/sh\nexport SSL_CERT_FILE=${quote(cert)}\nexport NODE_EXTRA_CA_CERTS=${quote(cert)}\nexec ${quote(process.execPath)} "$@"\n`,{mode:0o700});
  } else binary=join(dir,'a1-fixture');
  const external=Bun.serve({hostname:'127.0.0.1',port:0,...(tls ? {tls}:{}), async fetch(request) {
    const path=new URL(request.url).pathname, credential=request.headers.get(provider==='gitlab'?'private-token':'x-a1-token');
    calls.push({method:request.method,path,token:credential});
    if(credential!==token)return Response.json({message:'unauthorized'},{status:401});
    const issue=provider==='gitlab'?'/api/v4/projects/1/issues/7':'/workitem/7';
    const comment=provider==='gitlab'?`${issue}/notes`:`${issue}/comments`;
    if(path===issue && request.method==='GET')return Response.json({iid:7,title:'unchanged issue'});
    if(path===comment && request.method==='POST')return Response.json({id:42,body:'processed'},{status:201});
    if(path===`${comment}/42` && request.method==='GET')return Response.json({id:42,body:'processed'});
    return Response.json({message:'missing'},{status:404});
  }});cleanups.push(()=>external.stop(true));
  const url=`${tls?'https':'http'}://127.0.0.1:${external.port}`;
  if(provider==='a1') {
    writeFileSync(binary,`#!/bin/sh\ntoken=$(/bin/cat "$A1_CONFIG_DIR/../a1-token") || exit 8\ncase "$*" in\n  'project workitem get 7') exec /usr/bin/curl -sf -H "X-A1-Token: $token" '${url}/workitem/7';;\n  'project workitem comment 7') exec /usr/bin/curl -sf -X POST -H "X-A1-Token: $token" '${url}/workitem/7/comments' --data 'processed';;\n  'project workitem comment get 7 42') exec /usr/bin/curl -sf -H "X-A1-Token: $token" '${url}/workitem/7/comments/42';;\n  *) echo fixture-unexpected-command >&2; exit 9;;\nesac\n`,{mode:0o700});
  }
  const commands=provider==='gitlab' ? [
    'gitlab api projects/1/issues/7', 'gitlab api projects/1/issues/7',
    `gitlab api projects/1/issues/7/notes --method POST --data '{"body":"processed"}'`, 'gitlab api projects/1/issues/7/notes/42',
  ] : ['a1 project workitem get 7','a1 project workitem get 7','a1 project workitem comment 7','a1 project workitem comment get 7 42'];
  const h=await harness({}, {loop:{url,commands},plugin:{id:provider,binary,token,...(provider==='gitlab'?{baseUrl:url}: {})}});
  const conversation=`loop-bound-${provider}`;h.bind(conversation,'private_task');h.say(conversation,'持续跟进 LOOP-REAL issue');
  let loopId='';
  await h.settle(()=>{if(h.upstream.log.loopErrors.length)throw Error(h.upstream.log.loopErrors.join('\n'));const first=h.taskIds()[0],loop=first?h.service.loops().byCycleRequest(first):null;if(loop?.status!=='waiting')return false;loopId=loop.loopId;return true;},60000);
  if(calls.length!==1) throw Error('Expected initial plugin read; tool output: '+h.upstream.log.requests.map(raw=>(JSON.parse(raw) as Array<{role:string;content?:unknown}>).filter(m=>m.role==='tool').map(m=>String(m.content).slice(0,1200))).slice(-3).flat().join(' | '));
  expect(calls.map(c=>c.method)).toEqual(['GET']);
  const waiting=h.service.loops().get(loopId)!;
  const scheduler=new LoopScheduler(h.service.loops(),{authorize:loop=>h.coordinator.validateLoopSource(loop),admit:loop=>h.coordinator.admitLoopCycle(loop)});
  expect(await scheduler.tick(waiting.nextWakeAt!)).toBe(true);
  await h.settle(()=>h.service.loops().get(loopId)?.status==='completed',60000);
  const issue=provider==='gitlab'?'/api/v4/projects/1/issues/7':'/workitem/7', comment=provider==='gitlab'?`${issue}/notes`:`${issue}/comments`;
  expect(calls).toEqual([{method:'GET',path:issue,token},{method:'GET',path:issue,token},{method:'POST',path:comment,token},{method:'GET',path:`${comment}/42`,token}]);
  expect(h.upstream.log.requests.some(text=>text.includes('read before writing'))).toBe(true);
},150000);

import {installBuiltinFixture,removeBuiltinFixture} from './helpers/plugin-builtins.ts';
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
// E4: personal tasks routed through the agent executor.
// REAL pieces: PersonalToolsService + PersonalControlStore + parent port + executor link server + LLM proxy, and the
// REAL `voxloom agent-executor` child process (same uid, VOXLOOM_EXECUTOR_ALLOW_SAME_UID_LINK=1). Only the upstream model
// (behind the real LLM proxy) and the provider action driver are fakes.
import type { InvokeAgentSkills } from "../src/accounts/personal-tools/self-skills.ts";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { llmGateway } from "@aerie/agent-core";
import { executeInboundTool } from "../src/mcp/inbound/execute.ts";
import { z } from 'zod';
import { LinkChannel, bunLinkSocketHandlers } from '../src/executor/link-channel.ts';
import { TwinHost } from '../src/accounts/personal-tools/digital-twin/composition.ts';
import { ManagedTwinDwsPort } from '../src/accounts/personal-tools/digital-twin/managed-port.ts';
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTenantAgentDefinition } from "../src/accounts/personal-tools/agent-run.ts";
import type { PersonalActionDriver } from "../src/accounts/personal-tools/action-driver.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import type { PersonalTaskView } from "../src/accounts/personal-tools/http-contract.ts";
import type { PersonalActionId, PersonalProvider } from "../src/accounts/personal-tools/model.ts";
import { createDwsProviderRuntime } from "../src/accounts/personal-tools/provider-runtime.ts";
import {
  PERSONAL_BOUNDARY_UNVERIFIED, PERSONAL_EXECUTOR_UNAVAILABLE, PersonalToolsService,
  type PersonalBoundaryVerifier, type PersonalExecutorLink,
} from "../src/accounts/personal-tools/service.ts";
import { applyTenantProvisions } from "../src/accounts/provision-applier.ts";
import { readPrivateModelRoute, resolvePrivateModelUpstream } from "../src/accounts/private-model-route.ts";
import { readExecutorSecret, resolveExecutorConfig, startPersonalExecutorLink } from "../src/admin/console-server.ts";
import { ensureLlmProxy } from "../src/admin/llm-proxy.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { buildExecutorModelConfig, linkSchemas, type ExecutorLinkServer } from "../src/executor/link-server.ts";
import { LOOPBACK_ORIGIN } from "../src/executor/model-connection.ts";
import { awaitExecutorExecution } from "../src/executor/executor-main.ts";
import { RuntimeHost, type RuntimeRunResult } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";
import type { MachineExecutionPort } from "../src/accounts/machine-protocol.ts";
import { preparePersonalKnowledge } from "../src/knowledge/personal-knowledge.ts";
import { stableMountKey, stableScopeServerId } from "../src/knowledge/stable-scope-names.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";

const A = "11111111-1111-4111-8111-111111111111";
const identity = { subjectId: "person", organizationId: "org", displayName: "Alice" };
const SECRET = "executor-routing-secret-0123456789abcdef";
const UPSTREAM_KEY = "sk-live-UPSTREAM-KEY-9f8e7d6c5b4a39281716";
const GID = process.getgid!();
const REPO = join(import.meta.dir, "..");
const cleanups: Array<() => void | Promise<void>> = [];
let hostStarts: ReturnType<typeof spyOn> | null = null;
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) { try { await cleanup(); } catch { /* best effort */ } }
  hostStarts?.mockRestore(); hostStarts = null;
});
const tmp = (prefix: string) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix))); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };

type Step = { tool: "personal" | "ask"; args: Record<string, unknown> } | { tool: "knowledge"; operation: string; args: Record<string, unknown> } | { tool: "named"; match: RegExp; args: (seen: string[]) => Record<string, unknown> };
const SEARCH: Step = { tool: "personal", args: { actionId: "dws.doc.search", arguments: { query: "roadmap" } } };
const ASK: Step = { tool: "ask", args: { prompt: "Which project?" } };
const create = (marker: string): Step => ({ tool: "personal", args: { actionId: "dws.todo.self.create", arguments: { title: `Review ${marker}` } } });

/** Fake upstream model provider (the real LLM proxy forwards to it with the admin-only key). */
function fakeUpstream(scripts: Record<string, Step[]>) {
  const log = { auth: [] as string[], requests: 0, toolNames: new Set<string>(), toolResults: [] as string[], knowledgeServerId: "", lastMessages: "" };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== "/chat/completions") return new Response("no", { status: 404 });
      log.auth.push(request.headers.get("authorization") ?? "");
      log.requests += 1;
      const body = await request.json() as { messages: Array<{ role: string; content?: unknown }>; tools?: Array<{ function?: { name?: string } }>; stream?: boolean; response_format?: { type?: string } };
      const text = JSON.stringify(body.messages);
      const delivery = checkedDeliveryAnswer(body.messages, body.tools);
      let confirmationPayload: Record<string, unknown> | null = null;
      try { confirmationPayload = JSON.parse(String(body.messages.findLast(message => message.role === "user")?.content)) as Record<string, unknown>; } catch {}
      const confirmation = (body.tools?.length ?? 0) === 0 && confirmationPayload !== null
        && typeof confirmationPayload.final_answer === "string" && Array.isArray(confirmationPayload.goals) && Array.isArray(confirmationPayload.actions);
      if (!confirmation && delivery === null) log.lastMessages = text;
      const messageTexts = body.messages.map(message => JSON.stringify(message));
      const markerIndex = body.messages.findLastIndex((message, i) => message.role === "user" && Object.keys(scripts).some(marker => messageTexts[i]!.includes(marker)));
      const marker = markerIndex < 0 ? undefined : Object.keys(scripts).find(marker => messageTexts[markerIndex]!.includes(marker));
      const step = marker === undefined || delivery !== null ? undefined : scripts[marker]![body.messages.slice(markerIndex).filter((m) => m.role === "tool").length];
      const names = (body.tools ?? []).map((t) => String(t.function?.name ?? ""));
      for (const n of names) log.toolNames.add(n);
      if (!confirmation && delivery === null) log.toolResults = (body.messages as Array<{ role: string; content?: unknown }>).filter((m) => m.role === "tool").map((m) => JSON.stringify(m.content));
      const nativeName = step?.tool === "knowledge" ? `mcp.${log.knowledgeServerId}.${step.operation}` : "";
      // The provider's public function name is bounded; the full MCP operation lives behind a hash suffix.
      const knowledgeName = nativeName.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 51) + "_" + createHash("sha256").update(`flyclaw.${nativeName}@1`).digest("hex").slice(0, 12);
      const name = step === undefined ? undefined : step.tool === "knowledge" ? names.find(n => n === knowledgeName) : step.tool === "named" ? names.find((n) => step.match.test(n)) : step.tool === "personal" ? names.find((n) => n.startsWith("personal_tools_execute")) : "ask_user_question";
      if (!confirmation && step !== undefined && step.tool === "named" && name === undefined) log.toolNames.add("NO_MATCH:" + step.match.source);
      const chunk = (delta: Record<string, unknown>, finish: string | null) => ({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
      const chunks = confirmation
        ? [chunk({ role: "assistant", content: '{"aligned":true,"gaps":[]}' }, null), chunk({}, "stop")]
        : step !== undefined && name !== undefined
        ? [chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call-${log.requests}`, type: "function", function: { name, arguments: JSON.stringify(step.tool === "named" ? step.args([...log.toolNames]) : step.args) } }] }, null), chunk({}, "tool_calls")]
        : [chunk({ role: "assistant", content: delivery ?? (text.includes("Fixture evidence: frost is blue")
          ? "Frost is blue. [Design source](https://example.test/manual#design)" : "Done.") }, null), chunk({}, "stop")];
      if (body.stream === false) {
        const m = chunks[0]!.choices[0]!.delta as Record<string, unknown>;
        return Response.json({ id: "c1", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: m, finish_reason: step ? "tool_calls" : "stop" }] });
      }
      return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, log };
}

async function fixture(options: { scripts?: Record<string, Step[]>; maxTaskRuntimeSeconds?: number | null; connect?: PersonalProvider[]; spawn?: boolean; mode?: "local" | "isolated"; boundary?: PersonalBoundaryVerifier; knowloomKbs?: string[]; mcpServers?: string[]; mcpHost?: import("../src/mcp/mount-host.ts").McpMountHost; mcpTtlMs?: number; realKnowledge?: boolean; knowledgeCloseFails?: boolean; machines?: (userId: string) => MachineExecutionPort; invokeAgentSkills?: InvokeAgentSkills; mutateDispatch?: (input: Record<string, unknown>) => Record<string, unknown>; nativeCliOwner?: string | null | (() => string | null); nativeCliMultiUser?: boolean; userId?: string; actionIds?: string[]; dwsHost?: boolean; dedicated?: () => boolean; park?: boolean } = {}) {
  hostStarts = spyOn(RuntimeHost, "start"); // the parent process must never start a Runtime for a personal task
  const root = tmp("personal-exec-");
  const paths = resolvePaths(root);
  const upstream = fakeUpstream(options.scripts ?? {});
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: upstream.url, apiKey: UPSTREAM_KEY, apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const proxy = ensureLlmProxy(root);
  cleanups.push(() => proxy.stop());
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  let userId = options.userId ?? A, agentRegistry = registry;
  const kbCalls: string[] = [];
  const kbSecret = "UPSTREAM-KNOWLEDGE-" + "z".repeat(40);
  if (options.realKnowledge) {
    const accounts = registry.accounts();
    userId = (await accounts.register({ username: "researcher", password: "Fixture-password-1234" })).user.userId;
    const tenant = prepareAccountTenant(paths, userId);
    agentRegistry = Registry.open(tenant.paths.registryDb); cleanups.push(() => agentRegistry.close());
    const kb = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${kbSecret}`) return new Response(null, { status: 401 });
      const body = await request.json() as { id: unknown; params: { name: string } };
      kbCalls.push(body.params.name);
      const text = body.params.name === "list_kbs" ? JSON.stringify({ schema: "knowloom.kb-list.v1", status: "completed", knowledge_bases:
        ["manual", "secret-other"].map(kb_id => ({ kb_id, name: kb_id, document_count: 1, state: "ready", queryable: true, reason_codes: [], active_job_id: null })) })
        : "Fixture evidence: frost is blue. [Design source](https://example.test/manual#design)";
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }] } });
    } });
    cleanups.push(() => kb.stop(true));
    mkdirSync(join(tenant.root, "knowloom"), { recursive: true });
    writeFileSync(join(tenant.root, "knowloom/endpoint.json"), JSON.stringify({ schema: "voxloom.knowloom.endpoint.v1", url: `http://127.0.0.1:${kb.port}/mcp/`, token: kbSecret }));
  }
  const agent = agentRegistry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief.", limits: {maxTaskRuntimeSeconds: options.maxTaskRuntimeSeconds ?? null}, ...(options.knowloomKbs === undefined ? {} : { knowloomKbs: options.knowloomKbs }), ...(options.mcpServers === undefined ? {} : { mcpServers: options.mcpServers }) });

  const driverCalls: Array<{ userId: string; action: unknown }> = [];
  const driver: PersonalActionDriver = {
    async *execute(input) { driverCalls.push({ userId: input.userId, action: input.action }); yield { kind: "completed", payload: { ok: true } }; },
  };
  let server: ExecutorLinkServer | null = null;
  const calls = { dispatch: [] as Array<Record<string, unknown>>, dispatchArgs: [] as Array<Record<string, unknown>>, resume: 0, resumeDeadlines: [] as Array<number | null | undefined>, cancel: 0, runRefs: [] as string[], release: [] as string[], cancelParked: [] as string[] };
  // Observation only: forwards to the real link server.
  const observed: PersonalExecutorLink = {
    isLive: () => server?.isLive() === true,
    dispatchRun: (input) => {
      calls.dispatch.push(input.input);
      calls.dispatchArgs.push(input as unknown as Record<string, unknown>);
      if (input.knowledge) upstream.log.knowledgeServerId = input.knowledge.serverId;
      const dispatched = server!.dispatchRun({ ...input, input: options.mutateDispatch?.(input.input) ?? input.input });
      void dispatched.then((r) => { calls.runRefs.push(r.runRef); }, () => { /* refused dispatches are asserted by the tests */ });
      return dispatched;
    },
    resumeRun: (ref, input, deadline) => { calls.resume += 1; calls.resumeDeadlines.push(deadline); return server!.resumeRun(ref, input, deadline); },
    runStatus: (ref) => server!.runStatus(ref),
    cancelRun: (ref) => { calls.cancel += 1; return server!.cancelRun(ref); },
    awaitRun: (ref) => server!.awaitRun(ref),
    releaseRun: (ref) => server!.releaseRun(ref),
    // C1.2: only a fixture that asks for it advertises park support; every other scenario keeps exercising the legacy shape.
    ...(options.park !== true ? {} : {
      parkSupport: () => server!.parkSupport(),
      // Step 3: the executor's real Runtime advertises personal_authority_resume, so an approval wait parks instead of holding.
      authoritySupport: () => server!.authoritySupport?.() ?? null,
      parkStableScopes: () => server!.parkStableScopes(),
      releaseParkedRun: (ref: string) => { calls.release.push(ref); return server!.releaseParkedRun(ref); },
      cancelParkedRun: (runtimeRunId: string) => { calls.cancelParked.push(runtimeRunId); return server!.cancelParkedRun(runtimeRunId); },
    }),
  };
  const serviceOptions: ConstructorParameters<typeof PersonalToolsService>[0] = {
    platformRoot: root, isUserEnabled: () => true,
    ...(options.mcpTtlMs === undefined ? {} : { mcpConfirmationTtlMs: options.mcpTtlMs }),
    ...(options.machines === undefined ? {} : { machines: options.machines }),
    ...(options.invokeAgentSkills === undefined ? {} : { invokeAgentSkills: options.invokeAgentSkills }),
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: (options.actionIds ?? ["dws.doc.search", "dws.todo.self.create"]) as PersonalActionId[] }),
    ...(options.nativeCliOwner !== undefined ? { nativeCliOwner: options.nativeCliOwner } : {}),
    ...(options.nativeCliMultiUser !== undefined ? { nativeCliMultiUser: options.nativeCliMultiUser } : {}),
    ...(options.dwsHost ? { dws: { create: (store: PersonalControlStore) => createDwsProviderRuntime({ platformRoot: root, store }) } } : {}),
    execution: { paths, ...(options.mcpHost === undefined ? {} : { mcp: options.mcpHost }),
      ...(options.realKnowledge ? { knowledge: async (input: Parameters<NonNullable<import("../src/accounts/personal-tools/service.ts").PersonalExecutionWiring["knowledge"]>>[0]) => {
        const lease = await preparePersonalKnowledge({ ...input, platformPaths: paths });
        return options.knowledgeCloseFails ? { grant: lease.grant, close: async () => { await lease.close(); throw new Error("PRIVATE-CLEANUP-DETAIL"); } } : lease;
      } } : {}),
      executor: { link: () => (server === null ? null : observed), ...(options.mode ? { mode: options.mode } : {}),
      ...(options.dedicated === undefined ? {} : { dedicated: () => options.dedicated!() ? { link: () => server === null ? null : observed, boundaryVerified: options.boundary ?? (() => true) } : null }),
      boundaryVerified: options.boundary ?? (() => true) /* explicit test seam: production default is never-verified */ }, driver, loadAgent: (_p, ref) => registry.getAgent(ref.agentId) ?? loadTenantAgentDefinition(_p, ref) },
  };
  let service = new PersonalToolsService(serviceOptions as never);
  cleanups.push(() => service.close());

  const linkDir = tmp("exe-link-"); chmodSync(linkDir, 0o750);
  const executorRoot = tmp("exe-root-"); chmodSync(executorRoot, 0o700);
  const secretFile = join(tmp("exe-sec-"), "secret"); writeFileSync(secretFile, `${SECRET}\n`, { mode: 0o600 });
  const startLink = async () => {
    server = await startPersonalExecutorLink({
      config: { linkDir, linkGroupGid: GID, secretFile },
      callbacks: service.executorCallbacks()!, platformRoot: root,
    });
    expect(server).not.toBeNull();
  };
  await startLink();
  cleanups.push(() => server!.stop());

  const stderr = { text: "" };
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  const spawnExecutor = async () => {
    const entry = process.env.VOXLOOM_TEST_EXECUTOR_BINARY === undefined
      ? [process.execPath, join(REPO, "src/main.ts")]
      : [process.env.VOXLOOM_TEST_EXECUTOR_BINARY];
    proc = Bun.spawn([...entry, "agent-executor", "--data-dir", executorRoot, "--link", join(linkDir, "executor.sock"), "--secret-file", secretFile],
      { cwd: REPO, env: { PATH: process.env.PATH ?? "", HOME: executorRoot, VOXLOOM_EXECUTOR_ALLOW_SAME_UID_LINK: "1" }, stdout: "pipe", stderr: "pipe" });
    cleanups.push(() => { proc!.kill("SIGKILL"); });
    void (async () => { for await (const c of proc!.stderr as ReadableStream<Uint8Array>) stderr.text += new TextDecoder().decode(c); })();
    const end = Date.now() + 60_000;
    while (!server!.isLive()) { if (Date.now() > end) throw new Error("executor did not connect: " + stderr.text.slice(0, 300)); await Bun.sleep(25); }
  };
  if (options.spawn !== false) await spawnExecutor();
  if (options.park === true && options.spawn !== false) { const end = Date.now() + 30_000; while (server!.parkSupport() !== true || server!.authoritySupport?.() === null) { if (Date.now() > end) throw new Error("park support was not reported"); await Bun.sleep(25); } }

  const side = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => side.close());
  const installedProviders = new Set<string>();
  const connect = (provider: PersonalProvider, who: typeof identity = identity) => {
    // A reconnect keeps the installation (installing again would bump the grant, a different and legitimately refused change).
    if (!installedProviders.has(provider)) { installBuiltinFixture(side,userId,provider); installedProviders.add(provider); }
    const claim = side.claimProvider(userId, provider, "auth");
    const attempt = randomUUID(); const candidate = side.beginCandidate(claim, attempt);
    side.activateCandidate(claim, attempt, candidate.generation, who,
      (provider === "a1" ? ["a1", "acode"] as const : ["dws"] as const).map((id) => ({ id, ready: true, reason: null })));
    side.releaseClaim(claim);
  };
  for (const provider of options.connect ?? ["dws"]) connect(provider);
  const input = (marker: string) => ({ agent: { ownerAccountId: userId, agentId: agent.agentId, revision: agent.revision }, input: `Task ${marker}`, idempotencyKey: randomUUID() });
  const until = async (id: string, pick: (view: PersonalTaskView) => boolean, ms = 90_000): Promise<PersonalTaskView> => {
    const end = Date.now() + ms;
    for (;;) {
      const view = await service.task(userId, id);
      if (pick(view)) return view;
      if (Date.now() > end) {
        // Say why: the task's own trace holds the reason a bare status never shows.
        const why = await service.trace(userId, id, { after: 0, limit: 500 }).then((page) => page.steps.filter((step) => step.level !== "info").map((step) => `${step.kind}:${JSON.stringify(step.detail ?? {})}`).join(" | "), () => "trace unavailable");
        throw new Error(`timeout: ${view.status} stderr=${stderr.text.slice(0, 300)} trace=${why.slice(0, 1500)}`);
      }
      await Bun.sleep(25);
    }
  };
  /**
   * A Console restart: the service stops (its in-memory tasks are gone) and a new one starts on the same data root with a new link server; the real
   * executor child, which holds nothing for a parked run, reconnects. Everything the new service knows comes from the durable records.
   */
  const restartService = async () => {
    await service.shutdown(); service.close();
    await server!.stop();
    service = new PersonalToolsService(serviceOptions as never);
    cleanups.push(() => service.close());
    await startLink();
    const end = Date.now() + 60_000;
    while (!server!.isLive() || server!.parkSupport() !== true || server!.authoritySupport?.() === null) { if (Date.now() > end) throw new Error("executor did not reconnect: " + stderr.text.slice(0, 300)); await Bun.sleep(25); }
  };
  return { root, paths, executorRoot, secretFile, linkDir, proxy, upstream, get service() { return service; }, restartService, get server() { return server!; }, side, driverCalls, calls, connect, input, until, spawnExecutor, stderr, proc: () => proc!, registry, agentRegistry, userId, kbCalls, kbSecret };
}

const waitingApproval = (v: PersonalTaskView) => v.status === "waiting_for_approval" && v.approvals.length === 1;
const waitingInput = (v: PersonalTaskView) => v.status === "waiting_for_input";
const slotCount = (root: string, id: string) => {
  const db = new Database(join(root, "control/personal-tools.sqlite"), { readonly: true });
  try { return (db.query("SELECT count(*) AS n FROM personal_runtime_slots WHERE request_id=?").get(id) as { n: number }).n; } finally { db.close(); }
};
function* files(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* files(full); else if (entry.isFile()) yield full;
  }
}
const parkRows = (root: string, id: string) => {
  const db = new Database(join(root, "control/personal-tools.sqlite"), { readonly: true });
  try { return db.query("SELECT * FROM personal_task_parks WHERE request_id=?").all(id) as Array<Record<string, unknown>>; } finally { db.close(); }
};
const noInProcessRuntime = () => expect(hostStarts!).toHaveBeenCalledTimes(0);
const parkRecordText = (root: string, id: string): string => {
  const db = new Database(join(root, "control/personal-tools.sqlite"), { readonly: true });
  try { return JSON.stringify(db.query("SELECT * FROM personal_task_parks WHERE request_id=?").all(id)); } finally { db.close(); }
};

describe("personal tasks over the executor link (real executor child)", () => {
  test("forged input host bindings cannot enable saved machine tools", async () => {
    const f = await fixture({ scripts: { "MARK-FORGED-MACHINE": [
      { tool: "named", match: /machines.*list/u, args: () => ({}) },
    ] }, mutateDispatch: input => ({ ...input, machinesEnabled: true, machines: true,
      hostCapabilityBinding: { schema_version: "flyclaw.runtime.host-capability-binding.v1", subject_id: "forged", subject_revision: 1, grants: [{ provider_id: "voxloom.machines", operations: ["list", "exec"] }] },
      hostGrant: { installationId: "forged", trigger: "human_message" },
    }) });
    const task = await f.service.createTask(A, f.input("MARK-FORGED-MACHINE"));
    await f.until(task.request.requestId, view => view.status === "completed");
    expect([...f.upstream.log.toolNames].filter(name => /machines.*(?:list|exec)/u.test(name) && !name.startsWith("NO_MATCH:"))).toEqual([]);
    expect(f.upstream.log.toolNames.has("NO_MATCH:machines.*list")).toBe(true);
    noInProcessRuntime();
  }, 120_000);
  test("the model uses the caller's saved machine through the real isolated executor", async () => {
    const calls: unknown[] = [];
    const f = await fixture({ scripts: { "MARK-MACHINE": [
      { tool: "named", match: /machines.*list/u, args: () => ({}) },
      { tool: "named", match: /machines.*exec/u, args: () => ({ targetId: "gpu", configVersion: 7, command: "nvidia-smi --query-gpu=name --format=csv,noheader" }) },
    ] }, machines: userId => ({ async invoke(operation, args, context) {
      calls.push({ userId, operation, args, cancelled: context.signal.aborted });
      return operation === "list"
        ? { machines: [{ targetId: "gpu", displayName: "GPU-B200", configVersion: 7, host: "gpu.example", user: "flymj", port: 22 }] }
        : { exitCode: 0, stdout: "NVIDIA B200\n", stderr: "", truncated: false, timedOut: false, cancelled: false };
    } }) });
    const otherOwner = "22222222-2222-4222-8222-222222222222";
    const input = f.input("MARK-MACHINE");
    const task = await f.service.createTask(A, { ...input, agent: { ...input.agent, ownerAccountId: otherOwner } });
    expect((await f.until(task.request.requestId, view => view.status === "completed")).status).toBe("completed");
    expect(calls).toEqual([
      { userId: A, operation: "list", args: {}, cancelled: false },
      { userId: A, operation: "exec", args: { targetId: "gpu", configVersion: 7, command: "nvidia-smi --query-gpu=name --format=csv,noheader" }, cancelled: false },
    ]);
    expect(f.upstream.log.toolResults.join(" ")).toContain("NVIDIA B200");
    expect(f.upstream.log.toolNames.has("NO_MATCH:machines.*list")).toBe(false);
    expect(JSON.stringify(f.calls.dispatch)).not.toMatch(/credentials|identityFile|knownHostsFile|machine-directory/);
    noInProcessRuntime();
  }, 120_000);
  test("agent_self.describe answers from the tracked run for a shared Agent and leaks no identifiers", async () => {
    const f = await fixture({ scripts: { "MARK-SELF": [{ tool: "named", match: /agent_self.*describe/u, args: () => ({}) }] } });
    const otherOwner = "22222222-2222-4222-8222-222222222222";
    // The shared Agent owner's account must not be the task initiator's account snapshot.
    installBuiltinFixture(f.side,otherOwner,"github");    const ownerClaim = f.side.claimProvider(otherOwner, "github", "auth");
    const ownerAttempt = randomUUID(), ownerCandidate = f.side.beginCandidate(ownerClaim, ownerAttempt);
    f.side.activateCandidate(ownerClaim, ownerAttempt, ownerCandidate.generation, { subjectId: "OWNER-SECRET", displayName: "OWNER-SECRET", organizationId: null }, [{ id: "github", ready: true, reason: null }]);
    f.side.releaseClaim(ownerClaim);
    const input = f.input("MARK-SELF");
    const task = await f.service.createTask(A, { ...input, agent: { ...input.agent, ownerAccountId: otherOwner } });
    expect((await f.until(task.request.requestId, view => view.status === "completed")).status).toBe("completed");
    const results = f.upstream.log.toolResults.join(" ");
    expect(results).toContain("shared");
    expect(results).toContain("fixture.model");
    expect(results).toContain("self_not_owner");
    expect(results).toContain("connected_accounts");
    expect(results).not.toContain("OWNER-SECRET");
    const section = (f.calls.dispatch[0]!.instructions as string[]).find(row => row.startsWith("本轮账号与服务\n"));
    expect(section).toBeDefined();
    const snapshot = JSON.parse(section!.split("\n")[1]!);
    expect(snapshot.services.find((row: { provider: string }) => row.provider === "github")).toBeUndefined();
    expect(snapshot.services.find((row: { provider: string }) => row.provider === "dws")).toMatchObject({ connection: "connected", native_cli: null, personal_actions: ["dws.doc.search", "dws.todo.self.create"] });
    expect(results).not.toContain(otherOwner);
    expect(f.upstream.log.toolNames.has("NO_MATCH:agent_self.*describe")).toBe(false);
    noInProcessRuntime();
  }, 120_000);
  test("agent_self.describe refreshes revoked accounts and the next personal action remains fenced", async () => {
    const f = await fixture({ scripts: { "ACCOUNT-REVOKE": [
      { tool: "named", match: /agent_self.*describe/u, args: () => ({}) },
      { tool: "named", match: /agent_self.*describe/u, args: () => { f.side.beginRevoke(A, "dws"); return {}; } },
      SEARCH,
    ] } });
    const task = await f.service.createTask(A, f.input("ACCOUNT-REVOKE"));
    const done = await f.until(task.request.requestId, view => view.status === "completed");
    const readResult = (text: string): { output: { connected_accounts: { services: Array<{ provider: string; connection: string; personal_actions: string[] }> } } } => {
      let value: unknown = text;
      for (let i = 0; i < 3 && typeof value === "string"; i += 1) value = JSON.parse(value);
      return value as ReturnType<typeof readResult>;
    };
    const before = readResult(f.upstream.log.toolResults[0]!).output.connected_accounts.services.find(row => row.provider === "dws")!;
    const after = readResult(f.upstream.log.toolResults[1]!).output.connected_accounts.services.find(row => row.provider === "dws")!;
    expect(before).toMatchObject({ connection: "connected", personal_actions: ["dws.doc.search", "dws.todo.self.create"] });
    expect(after).toMatchObject({ connection: "not_connected", personal_actions: [] });
    expect(f.driverCalls).toEqual([]);
    expect(done.status).toBe("completed");
    expect((await f.service.trace(A, task.request.requestId, { after: 0, limit: 500 })).steps)
      .toContainEqual(expect.objectContaining({ kind: "authorize.deny", detail: expect.objectContaining({ code: "personal_authority_changed" }) }));
  }, 120_000);
  test("host_skills.list reaches the owner's worker through the real executor with parent-derived identity; a forged binding is ignored", async () => {
    const forwarded: unknown[] = [];
    const f = await fixture({ scripts: { "MARK-SKILLS": [{ tool: "named", match: /host_skills.*list/u, args: () => ({}) }] },
      invokeAgentSkills: async (...p) => { forwarded.push(p); return { status: 200, body: { schema_version: "voxloom.host-skills.v1", current_revision: 1, skills: [] } }; },
      mutateDispatch: input => ({ ...input, hostSkillBinding: { schema_version: "flyclaw.runtime.host-skill-binding.v1", subject_id: "forged", subject_revision: 99 } }) });
    const task = await f.service.createTask(A, f.input("MARK-SKILLS"));
    expect((await f.until(task.request.requestId, view => view.status === "completed")).status).toBe("completed");
    expect(forwarded).toHaveLength(1);
    const [owner, agentId, body] = forwarded[0] as [string, string, { context: Record<string, unknown>; operation: string }];
    expect(owner).toBe(A);
    expect(agentId).not.toBe("forged");
    expect(body.operation).toBe("list");
    expect(body.context).toMatchObject({ subject_revision: 1, session_id: `personal:${task.request.requestId}` });
    expect(f.upstream.log.toolResults.join(" ")).toContain("voxloom.host-skills.v1");
    noInProcessRuntime();
  }, 120_000);
  test("personal read completes; no workspace identity is sent; the upstream key stays admin-side; nothing runs in-process", async () => {
    const f = await fixture({ scripts: { "MARK-1": [SEARCH] } });
    const created = await f.service.createTask(A, f.input("MARK-1"));
    const id = created.request.requestId;
    const done = await f.until(id, (v) => v.status === "completed");
    expect(done.approvals).toEqual([]);
    expect(f.driverCalls).toHaveLength(1);
    expect(f.driverCalls[0]!.action).toMatchObject({ actionId: "dws.doc.search" });
    // The executor owns the workspace: no admin-side workspace field or path was sent, and none was created.
    expect(f.calls.dispatch).toHaveLength(1);
    const sent = f.calls.dispatch[0]!;
    expect("workspaceRoot" in sent || "workspaceId" in sent).toBe(false);
    expect(JSON.stringify(sent)).not.toContain(f.root);
    expect(sent.requestedCapabilities).toEqual(["read", "write"]); // E7: executor-verified dispatch; the executor owns the root
    expect(existsSync(join(f.paths.resourceWorkspacesDir, "personal"))).toBe(false);
    // The model call reached the upstream through the proxy with the admin-only key; the executor never held it.
    expect(f.upstream.log.requests).toBeGreaterThanOrEqual(2);
    expect(f.upstream.log.auth.every((a) => a === `Bearer ${UPSTREAM_KEY}`)).toBe(true);
    for (const file of files(f.executorRoot)) {
      const bytes = readFileSync(file).toString("latin1");
      expect(bytes.includes(UPSTREAM_KEY)).toBe(false);
      expect(bytes.includes(SECRET)).toBe(false);
    }
    expect(JSON.stringify(done)).not.toMatch(/admissionRef|proofDigest|runRef|vox-executor/);
    // The released personal read is a durable host fact: this is what marks a channel session as having touched personal data.
    expect((await f.service.channelTaskOutcome(A, id)).usedPersonalData).toBe(true);
    // Step trace: host, executor and Runtime steps of the one run, in one owner-only record, with nothing secret in it.
    const steps = (await f.service.trace(A, id, { after: 0, limit: 500 })).steps;
    const kinds = steps.map((step) => step.kind);
    for (const kind of ["task.admitted", "run.dispatch", "executor.run.accepted", "run.dispatched", "run.started", "model.tool.request.completed",
      "run.bound", "operation.completed", "run.completed", "executor.run.settled", "run.settled", "task.finished"]) expect(kinds).toContain(kind);
    expect(kinds.indexOf("executor.run.settled")).toBeLessThan(kinds.indexOf("run.settled"));
    expect(kinds.at(-1)).toBe("task.finished");
    expect(new Set(steps.map((step) => step.origin))).toEqual(new Set(["host", "executor", "runtime"]));
    const traced = JSON.stringify(steps);
    expect(traced).not.toMatch(/admissionRef|proofDigest|runRef|vox-executor/);
    for (const hidden of [UPSTREAM_KEY, SECRET, f.root, f.executorRoot]) expect(traced).not.toContain(hidden);
    noInProcessRuntime();
  }, 180_000);


  test("bound knowledge without a usable parent grant fails explicitly instead of dropping bindings", async () => {
    const f = await fixture({ knowloomKbs: ["kb-one"] });
    const task = await f.service.createTask(A, f.input("MARK-KB-UNAVAILABLE"));
    const done = await f.until(task.request.requestId, v => ["completed", "failed"].includes(v.status));
    expect(done.status).toBe("failed");
    expect(f.calls.dispatch).toHaveLength(0);
    const trace = await f.service.trace(A, task.request.requestId, { after: 0, limit: 500 });
    expect(JSON.stringify(trace)).toContain("personal_knowledge_unavailable");
  }, 120_000);

  test("real personal executor discovers native KB tools, reads cited evidence and revokes its endpoint at completion", async () => {
    const f = await fixture({ realKnowledge: true, knowloomKbs: ["manual"], scripts: { "MARK-KB-LIVE": [
      { tool: "knowledge", operation: "list_kbs", args: {} },
      { tool: "knowledge", operation: "search", args: { kb: "manual", question: "frost" } },
      { tool: "knowledge", operation: "get_document", args: { kb: "manual", doc_id: "design" } },
    ] } });
    const task = await f.service.createTask(f.userId, f.input("MARK-KB-LIVE"));
    const done = await f.until(task.request.requestId, v => ["completed", "failed"].includes(v.status));
    expect(done.status).toBe("completed");
    expect(done.result?.text).toContain("[Design source](https://example.test/manual#design)");
    expect(f.kbCalls).toContain("search"); expect(f.kbCalls).toContain("get_document");
    expect(f.upstream.log.toolResults.join(" ")).not.toContain("secret-other");
    const grant = f.calls.dispatchArgs[0]!.knowledge as { url: string; token: string };
    expect(grant).toBeDefined(); expect(grant.token).not.toBe(f.kbSecret);
    await expect(fetch(grant.url, { method: "POST", headers: { Authorization: `Bearer ${grant.token}` }, body: "{}" })).rejects.toThrow();
    const trace = JSON.stringify(await f.service.trace(f.userId, task.request.requestId, { after: 0, limit: 500 }));
    expect(trace).not.toContain(grant.token); expect(trace).not.toContain(f.kbSecret);
    for (const file of files(f.executorRoot)) expect(readFileSync(file).includes(Buffer.from(f.kbSecret))).toBe(false);
    noInProcessRuntime();
  }, 120_000);

  test("knowledge grant remains usable across a clarification and is closed on cancellation", async () => {
    const f = await fixture({ realKnowledge: true, knowloomKbs: ["manual"], scripts: { "MARK-KB-WAIT": [
      { tool: "knowledge", operation: "search", args: { kb: "manual", question: "frost" } }, ASK,
    ] } });
    const task = await f.service.createTask(f.userId, f.input("MARK-KB-WAIT"));
    await f.until(task.request.requestId, waitingInput);
    const grant = f.calls.dispatchArgs[0]!.knowledge as { url: string; token: string };
    const probe = () => fetch(grant.url, { method: "POST", headers: { Authorization: `Bearer ${grant.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"list_kbs",arguments:{}}}) });
    expect((await probe()).status).toBe(200);
    await f.service.cancelTask(f.userId, task.request.requestId);
    await expect(probe()).rejects.toThrow();
  }, 120_000);

  test("knowledge cleanup failure cannot strand cancellation or expose cleanup details", async () => {
    const f = await fixture({ realKnowledge: true, knowledgeCloseFails: true, knowloomKbs: ["manual"], scripts: { "MARK-KB-CLOSE": [ASK] } });
    const task = await f.service.createTask(f.userId, f.input("MARK-KB-CLOSE"));
    await f.until(task.request.requestId, waitingInput);
    await expect(f.service.cancelTask(f.userId, task.request.requestId)).resolves.toBeUndefined();
    expect(f.calls.cancel).toBeGreaterThan(0);
    await f.until(task.request.requestId, v => v.status === "cancelled");
    for(let i=0;i<100 && f.side.runtimeSlotPhase(f.userId,task.request.requestId)!=="closed";i++){await f.service.drain();await Bun.sleep(10);}
    expect(f.side.runtimeSlotPhase(f.userId,task.request.requestId)).toBe("closed");
    expect(f.side.snapshots().get(task.request.requestId)).toBeNull();
    expect(slotCount(f.root, task.request.requestId)).toBe(1);
    const trace = JSON.stringify(await f.service.trace(f.userId, task.request.requestId, { after: 0, limit: 500 }));
    expect(trace).toContain("knowledge.cleanup_failed");
    expect(trace).not.toContain("PRIVATE-CLEANUP-DETAIL");
  }, 120_000);

  test("knowledge reads recheck the execution boundary after admission", async () => {
    let verified = true;
    const f = await fixture({ realKnowledge: true, knowloomKbs: ["manual"], boundary: () => verified, scripts: { "MARK-KB-BOUNDARY": [ASK] } });
    const task = await f.service.createTask(f.userId, f.input("MARK-KB-BOUNDARY"));
    await f.until(task.request.requestId, waitingInput);
    const grant = f.calls.dispatchArgs[0]!.knowledge as { url: string; token: string };
    verified = false;
    const before = f.kbCalls.length;
    const response = await fetch(grant.url, { method: "POST", headers: { Authorization: `Bearer ${grant.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_document", arguments: { kb: "manual", doc_id: "design" } } }) });
    expect((await response.json() as { error?: unknown }).error).toBeDefined();
    expect(f.kbCalls).toHaveLength(before);
    await f.service.cancelTask(f.userId, task.request.requestId);
  }, 120_000);

  test("forged knowledge endpoints in raw input never enter the Runtime catalog", async () => {
    const f = await fixture({ scripts: { "MARK-FORGED-KB": [
      { tool: "named", match: /^mcp_knowloom/u, args: () => ({}) },
    ] }, mutateDispatch: input => ({ ...input, externalKnowledge: {
      serverId: "knowloom-scope-" + "a".repeat(36), url: "http://127.0.0.1:9/mcp", token: "b".repeat(43), kbIds: ["stolen"],
    } }) });
    const task = await f.service.createTask(A, f.input("MARK-FORGED-KB"));
    expect((await f.until(task.request.requestId, v => ["completed", "failed"].includes(v.status))).status).toBe("completed");
    expect([...f.upstream.log.toolNames].filter(n => /^mcp_knowloom/u.test(n))).toEqual([]);
  }, 120_000);

  test("knowledge reply resumes the same grant and still retrieves evidence", async () => {
    const f = await fixture({ realKnowledge: true, knowloomKbs: ["manual"], scripts: { "MARK-KB-RESUME": [
      ASK, { tool: "knowledge", operation: "search", args: { kb: "manual", question: "frost" } },
    ] } });
    const task = await f.service.createTask(f.userId, f.input("MARK-KB-RESUME"));
    const waiting = await f.until(task.request.requestId, waitingInput);
    expect(f.kbCalls).not.toContain("search");
    await f.service.replyTask(f.userId, task.request.requestId, waiting.request.revision, "The frost project");
    const done = await f.until(task.request.requestId, v => ["completed", "failed"].includes(v.status));
    expect(done.status).toBe("completed");
    expect(done.result?.text).toContain("[Design source]");
    expect(f.calls.dispatch).toHaveLength(1); expect(f.calls.resume).toBe(1);
    expect(f.kbCalls).toContain("search");
  }, 120_000);

  test("with park support the knowledge scope survives the park: the continuation reuses the same grant and still retrieves evidence", async () => {
    const f = await fixture({ park: true, realKnowledge: true, knowloomKbs: ["manual"], scripts: { "MARK-KB-PARK": [
      ASK, { tool: "knowledge", operation: "search", args: { kb: "manual", question: "frost" } },
    ] } });
    const task = await f.service.createTask(f.userId, f.input("MARK-KB-PARK"));
    const waiting = await f.until(task.request.requestId, waitingInput);
    expect(f.kbCalls).not.toContain("search");
    await f.service.replyTask(f.userId, task.request.requestId, (await f.service.task(f.userId, task.request.requestId)).request.revision, "The frost project");
    const done = await f.until(task.request.requestId, v => ["completed", "failed"].includes(v.status));
    expect(done.status).toBe("completed");
    expect(done.result?.text).toContain("[Design source]");
    expect(f.calls.dispatch).toHaveLength(2); expect(f.calls.resume).toBe(0);
    expect((f.calls.dispatchArgs[1]!.knowledge as { token: string }).token).toBe((f.calls.dispatchArgs[0]!.knowledge as { token: string }).token);
    expect(f.kbCalls).toContain("search");
    expect(waiting.status).toBe("waiting_for_input");
  }, 120_000);

  const restartExecutor = async (f: Awaited<ReturnType<typeof fixture>>) => {
    f.proc().kill("SIGKILL");
    for (let i = 0; i < 1200 && f.server.isLive(); i += 1) await Bun.sleep(25);
    expect(f.server.isLive()).toBe(false);
    await f.spawnExecutor();
    const end = Date.now() + 30_000;
    while (f.server.parkSupport() !== true) { if (Date.now() > end) throw new Error("park support was not reported"); await Bun.sleep(25); }
  };

  test("C1e: the real executor child is killed and restarted while the task is parked: the reply continues the SAME Runtime run", async () => {
    const f = await fixture({ scripts: { "MARK-RESTART-PARK": [ASK, SEARCH] }, park: true });
    const created = await f.service.createTask(A, f.input("MARK-RESTART-PARK"));
    const id = created.request.requestId;
    await f.until(id, waitingInput);
    await restartExecutor(f);
    // The parked task is still waiting: the executor's loss did not end it.
    expect((await f.service.task(A, id)).status).toBe("waiting_for_input");
    await f.service.replyTask(A, id, (await f.service.task(A, id)).request.revision, "Project Orion");
    const done = await f.until(id, (v) => ["completed", "failed"].includes(v.status), 60_000);
    expect(done.status, JSON.stringify(done)).toBe("completed");
    expect(f.calls.dispatch).toHaveLength(2);
    expect(f.calls.runRefs[1]).toBe(f.calls.runRefs[0]);
    expect(f.calls.cancel).toBe(0);
    expect(f.calls.cancelParked).toEqual([]);
    noInProcessRuntime();
  }, 240_000);

  test("C1e: a parked task that holds a knowledge scope continues after the executor child restarts (the same grant is re-registered) and still retrieves evidence", async () => {
    const f = await fixture({ park: true, realKnowledge: true, knowloomKbs: ["manual"], scripts: { "MARK-KB-RESTART": [
      ASK, { tool: "knowledge", operation: "search", args: { kb: "manual", question: "frost" } },
    ] } });
    const task = await f.service.createTask(f.userId, f.input("MARK-KB-RESTART"));
    await f.until(task.request.requestId, waitingInput);
    expect(f.kbCalls).not.toContain("search");
    await restartExecutor(f);
    await f.service.replyTask(f.userId, task.request.requestId, (await f.service.task(f.userId, task.request.requestId)).request.revision, "The frost project");
    const done = await f.until(task.request.requestId, v => ["completed", "failed"].includes(v.status), 60_000);
    expect(done.status, JSON.stringify(done)).toBe("completed");
    expect(done.result?.text).toContain("[Design source]");
    expect(f.kbCalls).toContain("search");
    expect((f.calls.dispatchArgs[1]!.knowledge as { token: string }).token).toBe((f.calls.dispatchArgs[0]!.knowledge as { token: string }).token);
  }, 240_000);

  const parkedKnowledgeTask = async (f: Awaited<ReturnType<typeof fixture>>, marker: string) => {
    const task = await f.service.createTask(f.userId, f.input(marker));
    const id = task.request.requestId;
    await f.until(id, waitingInput);
    expect(f.kbCalls).not.toContain("search");
    return id;
  };

  for (const alsoExecutor of [false, true]) {
    test(`C1e-2: a task parked on a question while holding a real knowledge scope continues after the Console SERVICE restarts (executor child ${alsoExecutor ? "killed and restarted too" : "kept alive"}): same server id, fresh bearer and URL, same Runtime run, evidence retrieved`, async () => {
      const f = await fixture({ park: true, realKnowledge: true, knowloomKbs: ["manual"], scripts: { "MARK-KB-SVC": [
        ASK, { tool: "knowledge", operation: "search", args: { kb: "manual", question: "frost" } },
      ] } });
      const id = await parkedKnowledgeTask(f, "MARK-KB-SVC");
      const first = f.calls.dispatchArgs[0]!.knowledge as { serverId: string; token: string; url: string };
      expect(first.serverId).toBe(stableScopeServerId(id));
      // Identifiers only in the durable record: no bearer, no listener URL.
      expect(parkRecordText(f.root, id)).toContain(first.serverId);
      expect(parkRecordText(f.root, id)).not.toContain(first.token);
      expect(parkRecordText(f.root, id)).not.toContain(first.url);
      await f.restartService();
      if (alsoExecutor) await restartExecutor(f);
      expect((await f.service.task(f.userId, id)).status).toBe("waiting_for_input");
      await f.service.replyTask(f.userId, id, (await f.service.task(f.userId, id)).request.revision, "The frost project");
      const done = await f.until(id, v => ["completed", "failed"].includes(v.status), 90_000);
      expect(done.status, JSON.stringify(done)).toBe("completed");
      expect(done.result?.text).toContain("[Design source]");
      expect(f.kbCalls).toContain("search");
      expect(f.calls.dispatch).toHaveLength(2);
      expect(f.calls.runRefs[1]).toBe(f.calls.runRefs[0]);
      const second = f.calls.dispatchArgs[1]!.knowledge as { serverId: string; token: string; url: string };
      expect(second.serverId).toBe(first.serverId);
      expect(second.token).not.toBe(first.token);
      expect(second.url).not.toBe(first.url);
      expect(f.calls.cancelParked).toEqual([]);
      noInProcessRuntime();
    }, 300_000);
  }

  test("C1e-2: the knowledge base is unbound from the Agent after the Console service restarted: the reply ends the task park_scope_revoked (the real Runtime host refuses), the parked run is cancelled by id", async () => {
    const f = await fixture({ park: true, realKnowledge: true, knowloomKbs: ["manual"], scripts: { "MARK-KB-REVOKE": [
      ASK, { tool: "knowledge", operation: "search", args: { kb: "manual", question: "frost" } },
    ] } });
    const id = await parkedKnowledgeTask(f, "MARK-KB-REVOKE");
    await f.restartService();
    const agent = f.agentRegistry.listAgents().find(candidate => candidate.displayName === "Assistant")!;
    f.agentRegistry.updateAgent(agent.agentId, agent.revision, { knowloomKbs: [] });
    await f.service.replyTask(f.userId, id, (await f.service.task(f.userId, id)).request.revision, "The frost project");
    const done = await f.until(id, v => ["completed", "failed"].includes(v.status), 90_000);
    expect(done.status).toBe("failed");
    expect((await f.service.channelTaskOutcome(f.userId, id)).reason).toBe("park_scope_revoked");
    expect(f.kbCalls).not.toContain("search");
    await f.until(id, v => v.status === "failed");
    for (let i = 0; i < 200 && f.calls.cancelParked.length === 0 && f.calls.cancel === 0; i += 1) await Bun.sleep(25);
    expect(f.calls.cancelParked.length + f.calls.cancel).toBeGreaterThanOrEqual(1);
  }, 300_000);

  test("with park support, cancelling a parked task cancels the released Runtime run by id and frees its session", async () => {
    const f = await fixture({ scripts: { "MARK-CANCEL-PARK": [ASK, SEARCH] }, park: true });
    const created = await f.service.createTask(A, f.input("MARK-CANCEL-PARK"));
    const id = created.request.requestId;
    await f.until(id, waitingInput);
    await f.service.cancelTask(A, id);
    await f.until(id, (v) => v.status === "cancelled");
    expect(f.calls.cancelParked).toHaveLength(1);
    expect(f.calls.cancel).toBe(0);
    expect(f.side.runtimeSlotPhase(A, id)).toBe("closed");
    expect(f.driverCalls).toHaveLength(0);
  }, 180_000);

  test("channel tasks automatically renew KB access; removing a binding prevents reuse of an expired task credential", async () => {
    const f = await fixture({ realKnowledge: true, knowloomKbs: ["manual"], scripts: { "MARK-KB-CHANNEL": [
      { tool: "knowledge", operation: "search", args: { kb: "manual", question: "frost" } },
    ], "MARK-KB-NEXT": [{ tool: "knowledge", operation: "get_document", args: { kb: "manual", doc_id: "design" } }], "MARK-NO-KB": [] } });
    const protectedRequests: string[] = [];
    f.service.setChannelPublisher({
      protectKnowledge: (userId, requestId) => { expect(userId).toBe(f.userId); protectedRequests.push(requestId); },
      publishState: () => null, publish: () => { throw new Error("no sends in this fixture"); },
    });
    const firstInput = f.input("MARK-KB-CHANNEL");
    const admit = (input: typeof firstInput) => f.service.admitChannelTask(f.userId, { ...input,
      source: { provider: "dingtalk", connectionScope: "fixture-channel", conversationId: "fixture-room", messageId: input.idempotencyKey },
      policy: { revision: input.agent.revision, catalogRevision: 1, actionIds: ["dws.doc.search"] }, session: { key: "a".repeat(64) },
    });
    const first = await admit(firstInput);
    expect((await f.until(first.request.requestId, v => ["completed", "failed"].includes(v.status))).status).toBe("completed");
    expect(protectedRequests).toContain(first.request.requestId);
    const next = await admit(f.input("MARK-KB-NEXT"));
    const continued = await f.until(next.request.requestId, v => ["completed", "failed"].includes(v.status));
    expect(continued.status).toBe("completed");
    expect(continued.result?.text).toContain("[Design source]");
    expect(f.kbCalls).toContain("get_document");
    expect(f.calls.dispatchArgs[1]!.knowledge).not.toEqual(f.calls.dispatchArgs[0]!.knowledge);
    const count = f.kbCalls.length;
    const revised = f.agentRegistry.updateAgent(firstInput.agent.agentId, firstInput.agent.revision, { knowloomKbs: [] });
    f.upstream.log.toolNames.clear();
    const second = await admit({ ...f.input("MARK-NO-KB"), agent: { ...firstInput.agent, revision: revised.revision } });
    expect((await f.until(second.request.requestId, v => ["completed", "failed"].includes(v.status))).status).toBe("completed");
    expect(f.calls.dispatchArgs[2]!.knowledge).toBeUndefined();
    expect(f.calls.dispatchArgs[0]!.session).toEqual(f.calls.dispatchArgs[1]!.session);
    expect(f.calls.dispatchArgs[1]!.session).toEqual(f.calls.dispatchArgs[2]!.session);
    expect([...f.upstream.log.toolNames].filter(n => /^mcp_knowloom/u.test(n))).toEqual([]);
    expect(f.kbCalls).toHaveLength(count);
  }, 120_000);

  test("a group installation's bound knowledge bases are reported group-authorized; the same read without an installation is private", async () => {
    const f = await fixture({ realKnowledge: true, knowloomKbs: ["manual"], scripts: {
      "MARK-KB-GROUP": [{ tool: "knowledge", operation: "search", args: { kb: "manual", question: "frost" } }],
      "MARK-KB-DM": [{ tool: "knowledge", operation: "search", args: { kb: "manual", question: "frost" } }],
    } });
    const scopes: Array<{ requestId: string; scope: unknown }> = [];
    f.service.setChannelPublisher({
      protectKnowledge: (_userId, requestId, scope) => { scopes.push({ requestId, scope }); },
      publishState: () => null, publish: () => { throw new Error("no sends in this fixture"); },
    });
    const admit = (marker: string, installation?: { installationId: string; hostAccountId: string }) => {
      const input = f.input(marker);
      return f.service.admitChannelTask(f.userId, { ...input,
        source: { provider: "dingtalk", connectionScope: "fixture-channel", conversationId: "fixture-room", messageId: input.idempotencyKey },
        policy: { revision: input.agent.revision, catalogRevision: 1, actionIds: ["dws.doc.search"] }, session: { key: "a".repeat(64) },
        ...(installation === undefined ? {} : { installation }),
      });
    };
    const group = await admit("MARK-KB-GROUP", { installationId: "inst-1", hostAccountId: f.userId });
    expect((await f.until(group.request.requestId, v => ["completed", "failed"].includes(v.status))).status).toBe("completed");
    const direct = await admit("MARK-KB-DM");
    expect((await f.until(direct.request.requestId, v => ["completed", "failed"].includes(v.status))).status).toBe("completed");
    const of = (id: string) => scopes.filter(entry => entry.requestId === id).map(entry => entry.scope);
    expect(of(group.request.requestId).length).toBeGreaterThan(0);
    expect(of(group.request.requestId).every(scope => JSON.stringify(scope) === JSON.stringify({ groupAuthorized: true }))).toBe(true);
    expect(of(direct.request.requestId).length).toBeGreaterThan(0);
    expect(of(direct.request.requestId).every(scope => scope === undefined)).toBe(true);
  }, 120_000);

  test("capability inventory: tools the model is offered inside an executor run (read+write, verified boundary)", async () => {
    const f = await fixture({ scripts: { "MARK-INV": [SEARCH] } });
    const created = await f.service.createTask(A, f.input("MARK-INV"));
    const done = await f.until(created.request.requestId, (v) => ["completed", "failed", "cancelled"].includes(v.status));
    expect(done.status).toBe("completed");
    expect(f.calls.dispatch[0]!.requestedCapabilities).toEqual(["read", "write"]);
    const names = [...f.upstream.log.toolNames].filter((n) => !n.startsWith("NO_MATCH:")).sort();
    if (process.env.PRINT_TOOL_INVENTORY === "1") console.log("TOOLS " + JSON.stringify(names));
    for (const n of ["read_file", "write_file", "bash"]) expect(names).toContain(n);
    expect(names.some((n) => n.startsWith("personal_tools_execute"))).toBe(true);
    expect(names).toContain("ask_user_question");
    expect(names.some((n) => /agent_self.*describe/u.test(n))).toBe(true);
    noInProcessRuntime();
  }, 180_000);

  test("basic web search and fetch reach the real isolated executor without account opt-in", async () => {
    const { createMcpMountHost } = await import("../src/mcp/mount-host.ts");
    const { CredentialStore } = await import("../src/secrets/credential-store.ts");
    const { writeAccountIntegrationSettings } = await import("../src/config/account-integrations.ts");
    const { McpClient } = await import("../src/mcp/client.ts");
    const { mcpRunGrantSchema } = await import("../src/executor/mcp-mount.ts");
    let real: import("../src/mcp/mount-host.ts").McpMountHost;
    const host = { supportsWebAccess: true, prepare: (args: Parameters<typeof real.prepare>[0]) => real.prepare(args),
      list: (owner: string) => real.list(owner), tools: (owner: string, id: string, signal?: AbortSignal) => real.tools(owner, id, signal), close: async () => {} };
    const f = await fixture({ mcpHost: host, scripts: { "MARK-BASIC-WEB": [
      { tool: "named", match: /voxloom-web__web_search_/u, args: () => ({ query: "public research" }) },
      { tool: "named", match: /voxloom-web__web_fetch_/u, args: () => ({ url: "https://example.com/" }) },
    ] } });
    const own = prepareAccountTenant(f.paths, A).paths;
    writeAccountIntegrationSettings(own, { braveApiKey: "test-web-key" });
    const fetched: string[] = [];
    real = createMcpMountHost({ paths: f.paths, credentials: CredentialStore.open(f.paths.credentialsFile), audit: () => {},
      webAccess: { fetchImpl: (async (url: string | URL | Request) => {
        fetched.push(String(url));
        if (String(url).includes("api.search.brave.com")) return Response.json({ web: { results: [{ title: "Executor web result", url: "https://example.com/", description: "public evidence" }] } });
        return new Response("<html><body>Executor fetched content</body></html>", { headers: { "content-type": "text/html" } });
      }) as typeof fetch } });
    cleanups.push(() => real.close());
    const task = await f.service.createTask(A, f.input("MARK-BASIC-WEB"));
    const done = await f.until(task.request.requestId, v => ["completed", "failed"].includes(v.status));
    expect(done.status).toBe("completed");
    expect([...f.upstream.log.toolNames].filter(n => n.startsWith("NO_MATCH:")), JSON.stringify([...f.upstream.log.toolNames])).toEqual([]);
    expect(f.upstream.log.toolResults.join("\n")).toContain("Executor web result");
    expect(f.upstream.log.toolResults.join("\n")).toContain("Executor fetched content");
    expect(f.upstream.log.lastMessages).toContain("基础网页访问");
    const grant = mcpRunGrantSchema.parse(f.calls.dispatchArgs[0]!.mcp);
    expect(f.upstream.log.lastMessages).not.toContain(grant.token);
    expect(JSON.stringify(f.calls.dispatchArgs)).not.toContain("test-web-key");
    const before = fetched.length;
    const revoked = new McpClient({ url: grant.url, tokenProvider: { header: async () => `Bearer ${grant.token}` } });
    try { await expect(revoked.listTools()).rejects.toThrow(); } finally { await revoked.close(); }
    expect(fetched).toHaveLength(before);
    noInProcessRuntime();
  }, 180_000);

  const named = (match: RegExp, args: Record<string, unknown>): Step => ({ tool: "named", match, args: () => args });
  const WRITE = (path: string, content: string) => named(/^write_file$/, { path, content });
  const BASH = (command: string) => named(/^bash$/, { command, purpose: "check workspace" });
  const READ = (path: string) => named(/^read_file$/, { path });

  test("trusted digital twin group runs Bash in its workspace without a shared provider", async () => {
    const f = await fixture({ mode: "local", nativeCliOwner: () => A, scripts: { "TWIN-BASH": [BASH("printf twin-bash-ok")] } });
    const account = f.side.accounts(f.userId).find(item => item.provider === "dws")!;
    const identity = { ownerAccountId: f.userId, organizationId: account.identity!.organizationId!, subjectId: account.identity!.subjectId, generation: account.generation };
    const store = f.side.digitalTwins();
    store.saveConfig(f.userId, { agentId: f.input("x").agent.agentId, identity }, 0);
    store.saveConfig(f.userId, { agentId: f.input("x").agent.agentId, identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "group", name: "Group" }], Date.now());
    const [selected] = store.selectGroups(identity, [candidate!.id], Date.now());
    const group = store.updateGroup(f.userId, selected!.id, { enabled: true, hostExecutionAuthorized: true }, 1);
    const event = { conversationId: "group", messageId: "m1", senderId: "member", text: "TWIN-BASH" };
    store.ingest(identity, { type: "message", ...event }, "self", Date.now(), f.input("x").agent.revision);
    store.ingest(identity, { type: "mention", ...event }, "self", Date.now(), f.input("x").agent.revision);
    const created = await f.service.admitDigitalTwinTask({ group, trigger: store.pendingTriggers(identity)[0]!, agent: f.input("x").agent });
    const done = await f.until(created.request.requestId, v => ["completed", "failed", "cancelled"].includes(v.status));
    expect(done.status).toBe("completed");
    expect(f.upstream.log.toolResults.join(" ")).toContain("twin-bash-ok");
    expect(f.driverCalls).toEqual([]);
    expect(f.calls.dispatch[0]!.requestedCapabilities).toEqual(["read", "write"]);
  }, 180_000);

  test("E7: ordinary write + command around a personal read in one run; one personal execute; the file lives under the executor root", async () => {
    const f = await fixture({ scripts: { "MARK-7": [WRITE("notes.txt", "hello-e7\n"), BASH("cat notes.txt && pwd"), SEARCH, READ("notes.txt")] } });
    const created = await f.service.createTask(A, f.input("MARK-7"));
    const id = created.request.requestId;
    const done = await f.until(id, (v) => ["completed", "failed", "cancelled"].includes(v.status));
    expect(done.status).toBe("completed");
    expect(f.calls.dispatch).toHaveLength(1);
    expect(f.calls.dispatch[0]!.requestedCapabilities).toEqual(["read", "write"]);
    expect(f.driverCalls).toHaveLength(1); // exactly one personal execute
    expect(f.driverCalls[0]!.action).toMatchObject({ actionId: "dws.doc.search" });
    const written = [...files(join(f.executorRoot, "workspaces", "accounts"))].filter((p) => p.endsWith("/notes.txt"));
    expect(written).toHaveLength(1);
    expect(readFileSync(written[0]!, "utf8")).toBe("hello-e7\n");
    // Nothing was written into the admin root's workspaces, and no Runtime started in the admin process.
    expect(existsSync(join(f.paths.resourceWorkspacesDir, "personal"))).toBe(false);
    // The command and the read-back both saw the content; the command ran inside the executor workspace.
    const results = f.upstream.log.toolResults.join("\n");
    expect(results).toContain("hello-e7");
    expect(results).toContain(join(f.executorRoot, "workspaces", "accounts"));
    noInProcessRuntime();
  }, 180_000);

  test("E7 (NOT an OS-boundary proof; E6 covers that - same uid here): the run's command sees the executor workspace as its cwd, not the admin tree", async () => {
    const f = await fixture({ scripts: { "MARK-8": [BASH("pwd; echo CWD_IS=$PWD; ls -la .")] } });
    const created = await f.service.createTask(A, f.input("MARK-8"));
    const done = await f.until(created.request.requestId, (v) => ["completed", "failed", "cancelled"].includes(v.status));
    expect(done.status).toBe("completed");
    const results = f.upstream.log.toolResults.join("\n");
    const cwd = /CWD_IS=(\/[^\s"\\]+)/.exec(results)?.[1];
    expect(cwd).toBeDefined();
    expect(cwd!.startsWith(join(f.executorRoot, "workspaces", "accounts") + "/")).toBe(true);
    expect(cwd!.startsWith(f.root)).toBe(false);
    expect(join(f.root, "control", "personal-tools.sqlite").startsWith(cwd!)).toBe(false);
    noInProcessRuntime();
  }, 180_000);

  const quiet = async (hold: () => boolean | Promise<boolean>, ms: number) => {
    const end = Date.now() + ms;
    for (;;) {
      if (!(await hold())) throw new Error("negative condition broke during the quiet window");
      if (Date.now() >= end) return;
      await Bun.sleep(25);
    }
  };

  test("E7: gate closed means no dispatch at all, so no write capability is ever requested", async () => {
    const f = await fixture({ scripts: { "MARK-9": [WRITE("x.txt", "no")] }, boundary: () => false });
    const created = await f.service.createTask(A, f.input("MARK-9"));
    expect(created.status).toBe("unavailable");
    await quiet(() => f.calls.dispatch.length === 0 && ![...files(f.executorRoot)].some((p) => p.endsWith("/x.txt")), 300);
    expect(f.calls.dispatch).toHaveLength(0);
    expect([...files(f.executorRoot)].some((p) => p.endsWith("/x.txt"))).toBe(false);
    noInProcessRuntime();
  }, 180_000);

  test("write waits for approval, approve executes exactly once, completes", async () => {
    const f = await fixture({ scripts: { "MARK-2": [create("MARK-2")] } });
    const created = await f.service.createTask(A, f.input("MARK-2"));
    const id = created.request.requestId;
    const waiting = await f.until(id, waitingApproval);
    expect(f.driverCalls).toHaveLength(0);
    const approval = waiting.approvals[0]!;
    await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve");
    const done = await f.until(id, (v) => v.status === "completed");
    expect(f.driverCalls).toHaveLength(1);
    expect(f.driverCalls[0]!.action).toMatchObject({ actionId: "dws.todo.self.create" });
    expect(f.side.runtimeSlotPhase(A, id)).toBe("closed");
    expect(done.approvals.map((a) => a.state)).not.toContain("pending");
    // A duplicate approval after the run ended never executes again.
    await expect(f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve")).rejects.toMatchObject({ code: "CONFLICT" });
    await quiet(() => f.driverCalls.length === 1, 100);
    expect(f.driverCalls).toHaveLength(1);
    noInProcessRuntime();
  }, 180_000);

  test("park path (real executor + real Runtime): approval parks the run, approve resumes the same run and executes exactly once", async () => {
    const f = await fixture({ scripts: { "MARK-PARK-2": [create("MARK-PARK-2")] }, park: true });
    const created = await f.service.createTask(A, f.input("MARK-PARK-2"));
    const id = created.request.requestId;
    const waiting = await f.until(id, waitingApproval);
    // Parked, not held: the round closed, the executor released the run, nothing executed.
    // The approval is visible the moment the port answers wait; the round closes when the run result reaches the parent.
    for (let i = 0; i < 400 && f.side.runtimeSlotPhase(A, id) !== "closed"; i += 1) await Bun.sleep(25);
    expect(f.side.runtimeSlotPhase(A, id)).toBe("closed");
    expect(f.calls.release).toEqual(f.calls.runRefs);
    expect(f.driverCalls).toHaveLength(0);
    expect(f.server.authoritySupport?.()).toBe(true);
    expect(parkRows(f.root, id)).toMatchObject([{ kind: "approval", wait_revision: 1, approval_id: waiting.approvals[0]!.approvalId }]);
    const approval = waiting.approvals[0]!;
    await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve");
    const done = await f.until(id, (v) => v.status === "completed");
    expect(f.driverCalls).toHaveLength(1);
    expect(f.driverCalls[0]!.action).toMatchObject({ actionId: "dws.todo.self.create" });
    // One continuation dispatch for the SAME Runtime run; no executor resume, no cancel.
    expect(f.calls.dispatch).toHaveLength(2);
    expect(f.calls.resume).toBe(0);
    expect(f.calls.runRefs[1]).toBe(f.calls.runRefs[0]);
    expect(f.calls.dispatchArgs[1]!.continuation).toMatchObject({ runRef: f.calls.runRefs[0], personalAuthority: { op: "resume" } });
    expect(f.calls.cancel).toBe(0);
    expect(f.calls.cancelParked).toEqual([]);
    expect(done.approvals.map((a) => a.state)).not.toContain("pending");
    await expect(f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve")).rejects.toMatchObject({ code: "CONFLICT" });
    await quiet(() => f.driverCalls.length === 1, 100);
    expect(f.driverCalls).toHaveLength(1);
    for (let i = 0; i < 400 && f.side.runtimeSlotPhase(A, id) !== "closed"; i += 1) await Bun.sleep(25);
    expect(f.side.runtimeSlotPhase(A, id)).toBe("closed");
    noInProcessRuntime();
  }, 180_000);

  test("park path (real executor): reject denies the call over the same run, the model sees the denial, nothing executes", async () => {
    const f = await fixture({ scripts: { "MARK-PARK-3": [create("MARK-PARK-3")] }, park: true });
    const created = await f.service.createTask(A, f.input("MARK-PARK-3"));
    const id = created.request.requestId;
    const waiting = await f.until(id, waitingApproval);
    for (let i = 0; i < 400 && f.side.runtimeSlotPhase(A, id) !== "closed"; i += 1) await Bun.sleep(25);
    expect(f.side.runtimeSlotPhase(A, id)).toBe("closed");
    const approval = waiting.approvals[0]!;
    
    await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "reject");
    const done = await f.until(id, (v) => v.status === "completed" || v.status === "failed");
    expect(done.status).toBe("completed");
    expect(done.approvals.map((a) => a.state)).toEqual(["rejected"]);
    expect(f.driverCalls).toHaveLength(0);
    expect(f.calls.dispatch).toHaveLength(2);
    expect(f.calls.runRefs[1]).toBe(f.calls.runRefs[0]);
    expect(f.calls.dispatchArgs[1]!.continuation).toMatchObject({ personalAuthority: { op: "deny_call" } });
    expect(f.upstream.log.toolResults.join(" ")).toMatch(/denied/u);
    noInProcessRuntime();
  }, 180_000);

  test("park path (real executor): a Console restart between the park and the approval loses nothing; the approval resumes the same Runtime run once", async () => {
    const f = await fixture({ scripts: { "MARK-PARK-4": [create("MARK-PARK-4")] }, park: true });
    const created = await f.service.createTask(A, f.input("MARK-PARK-4"));
    const id = created.request.requestId;
    const waiting = await f.until(id, waitingApproval);
    for (let i = 0; i < 400 && f.side.runtimeSlotPhase(A, id) !== "closed"; i += 1) await Bun.sleep(25);
    expect(f.side.runtimeSlotPhase(A, id)).toBe("closed");
    expect(parkRows(f.root, id)).toHaveLength(1);
    const approval = waiting.approvals[0]!;
    await f.restartService();
    // Not in memory any more, but the durable record says what it waits for.
    const after = await f.until(id, waitingApproval);
    expect(after.approvals[0]!.approvalId).toBe(approval.approvalId);
    expect(f.driverCalls).toHaveLength(0);
    await f.service.decideApproval(A, id, approval.approvalId, after.approvals[0]!.revision, "approve");
    await f.until(id, (v) => v.status === "completed");
    expect(f.driverCalls).toHaveLength(1);
    expect(f.calls.runRefs[1]).toBe(f.calls.runRefs[0]);
    expect(f.calls.resume).toBe(0);
    expect(f.calls.cancel).toBe(0);
    expect(parkRows(f.root, id)).toHaveLength(0);
    noInProcessRuntime();
  }, 180_000);

  // Finding: an approval park records the stable scope names, so a real knowledge scope survives a Console SERVICE restart under the frozen name.
  const approvalHoldingKnowledge = async (marker: string) => {
    const f = await fixture({ park: true, realKnowledge: true, knowloomKbs: ["manual"], scripts: { [marker]: [
      { tool: "knowledge", operation: "search", args: { kb: "manual", question: "frost" } }, create(marker),
    ] } });
    const created = await f.service.createTask(f.userId, f.input(marker));
    const id = created.request.requestId;
    const waiting = await f.until(id, waitingApproval);
    for (let i = 0; i < 400 && f.side.runtimeSlotPhase(f.userId, id) !== "closed"; i += 1) await Bun.sleep(25);
    expect(f.side.runtimeSlotPhase(f.userId, id)).toBe("closed");
    return { f, id, approval: waiting.approvals[0]! };
  };

  test("approval x real knowledge scope x Console service restart: the record carries the stable scope name, the approval re-prepares the scope under it (fresh bearer), the call executes once on the same Runtime run", async () => {
    const { f, id, approval } = await approvalHoldingKnowledge("MARK-APPR-KB");
    const first = f.calls.dispatchArgs[0]!.knowledge as { serverId: string; token: string; url: string };
    expect(first.serverId).toBe(stableScopeServerId(id));
    expect(f.kbCalls).toContain("search");
    expect(parkRecordText(f.root, id)).toContain(first.serverId);
    expect(parkRecordText(f.root, id)).not.toContain(first.token);
    expect(parkRecordText(f.root, id)).not.toContain(first.url);
    await f.restartService();
    const after = await f.until(id, waitingApproval);
    expect(f.driverCalls).toHaveLength(0);
    await f.service.decideApproval(f.userId, id, approval.approvalId, after.approvals[0]!.revision, "approve");
    const done = await f.until(id, v => ["completed", "failed"].includes(v.status), 90_000);
    expect(done.status, JSON.stringify(done)).toBe("completed");
    expect(f.driverCalls).toHaveLength(1);
    expect(f.calls.dispatch).toHaveLength(2);
    expect(f.calls.runRefs[1]).toBe(f.calls.runRefs[0]);
    expect(f.calls.dispatchArgs[1]!.continuation).toMatchObject({ personalAuthority: { op: "resume" } });
    const second = f.calls.dispatchArgs[1]!.knowledge as { serverId: string; token: string; url: string };
    expect(second.serverId).toBe(first.serverId);
    expect(second.token).not.toBe(first.token);
    expect(second.url).not.toBe(first.url);
    expect(f.calls.cancelParked).toEqual([]);
    expect(parkRows(f.root, id)).toHaveLength(0);
    noInProcessRuntime();
  }, 300_000);

  test("approval x real knowledge scope x Console service restart, then the knowledge base is unbound: the approval ends the task park_scope_revoked and nothing executes", async () => {
    const { f, id, approval } = await approvalHoldingKnowledge("MARK-APPR-KB-REVOKE");
    await f.restartService();
    const after = await f.until(id, waitingApproval);
    const agent = f.agentRegistry.listAgents().find(candidate => candidate.displayName === "Assistant")!;
    f.agentRegistry.updateAgent(agent.agentId, agent.revision, { knowloomKbs: [] });
    await f.service.decideApproval(f.userId, id, approval.approvalId, after.approvals[0]!.revision, "approve").catch(() => undefined);
    const done = await f.until(id, v => ["completed", "failed"].includes(v.status), 90_000);
    expect(done.status).toBe("failed");
    expect((await f.service.channelTaskOutcome(f.userId, id)).reason).toBe("park_scope_revoked");
    expect(f.driverCalls).toHaveLength(0);
    for (let i = 0; i < 200 && f.calls.cancelParked.length === 0 && f.calls.cancel === 0; i += 1) await Bun.sleep(25);
    expect(f.calls.cancelParked.length + f.calls.cancel).toBeGreaterThanOrEqual(1);
  }, 300_000);

  test("reject: zero driver calls, the run ends normally", async () => {
    const f = await fixture({ scripts: { "MARK-3": [create("MARK-3")] } });
    const created = await f.service.createTask(A, f.input("MARK-3"));
    const id = created.request.requestId;
    const waiting = await f.until(id, waitingApproval);
    const approval = waiting.approvals[0]!;
    await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "reject");
    const done = await f.until(id, (v) => v.status === "completed" || v.status === "failed");
    expect(done.status).toBe("completed");
    expect(done.approvals.map((a) => a.state)).toEqual(["rejected"]);
    expect(f.driverCalls).toHaveLength(0);
    noInProcessRuntime();
  }, 180_000);

  test("cancel while waiting for approval: cancelled, zero driver calls, slot closed, run cancelled over the link", async () => {
    const f = await fixture({ scripts: { "MARK-4": [create("MARK-4")] } });
    const created = await f.service.createTask(A, f.input("MARK-4"));
    const id = created.request.requestId;
    await f.until(id, waitingApproval);
    await f.service.cancelTask(A, id);
    const done = await f.until(id, (v) => v.status === "cancelled");
    await quiet(async () => (await f.service.task(A, id)).status === "cancelled", 150);
    expect((await f.service.task(A, id)).status).toBe("cancelled");
    expect(done.approvals).toEqual([]);
    expect(f.driverCalls).toHaveLength(0);
    expect(f.calls.cancel).toBeGreaterThanOrEqual(1);
    expect(f.side.runtimeSlotPhase(A, id)).toBe("closed");
    noInProcessRuntime();
  }, 180_000);

  test("an absent account stays denied for the captured run; a fresh admission after connection succeeds", async () => {
    const f = await fixture({ scripts: { "MARK-5": [SEARCH] }, connect: [] });
    const created = await f.service.createTask(A, f.input("MARK-5"));
    const id = created.request.requestId;
    await f.until(id, (v) => v.status === "completed");
    expect(f.driverCalls).toHaveLength(0);
    expect((await f.service.trace(A, id, { after: 0, limit: 500 })).steps)
      .toContainEqual(expect.objectContaining({ kind: "authorize.deny", detail: expect.objectContaining({ code: "personal_authority_changed" }) }));
    f.connect("dws");
    const current = await f.service.task(A, id);
    await expect(f.service.resumeTask(A, id, current.request.revision)).rejects.toMatchObject({ code: "CONFLICT" });
    const fresh = await f.service.createTask(A, f.input("MARK-5"));
    await f.until(fresh.request.requestId, (v) => v.status === "completed");
    expect(f.driverCalls).toHaveLength(1);
    noInProcessRuntime();
  }, 180_000);

  // C1 reverses the S3.5 decision for an account that WAS pinned: it parks, and a reconnect as the same principal continues the call. An account that
  // was never connected at admission (null pin, nothing says whose account it would be) is still denied, as the next test pins.
  const disconnectDws = (f: { side: PersonalControlStore }) => { const r = f.side.beginRevoke(A, "dws"); f.side.finishRevoke(A, "dws", r.generation); };
  test("park path (real executor + real Runtime): a pinned account disconnected before the call parks on the account; the same-principal reconnect continues the SAME run and the write executes once", async () => {
    const f = await fixture({ scripts: { "MARK-PARK-RECONNECT": [ASK, create("MARK-PARK-RECONNECT")] }, park: true });
    const created = await f.service.createTask(A, f.input("MARK-PARK-RECONNECT"));
    const id = created.request.requestId;
    const asked = await f.until(id, waitingInput);
    disconnectDws(f);
    await f.service.replyTask(A, id, asked.request.revision, "Project Orion");
    await f.until(id, (v) => v.status === "waiting_for_account");
    expect(parkRows(f.root, id)).toMatchObject([{ kind: "account", provider: "dws" }]);
    expect(f.driverCalls).toHaveLength(0);
    expect(f.service.connectionNeeded(A, id)).toBe("dws");
    f.connect("dws");
    expect(await f.service.resumeAfterConnect(A, id)).toBe(true);
    const waiting = await f.until(id, waitingApproval); // the write still needs the owner's exact approval, now for the new generation
    expect(f.driverCalls).toHaveLength(0);
    for (let i = 0; i < 400 && (f.side.runtimeSlotPhase(A, id) !== "closed" || parkRows(f.root, id).length === 0); i += 1) await Bun.sleep(25); // the second park record exists
    expect(parkRows(f.root, id)).toMatchObject([{ kind: "approval" }]);
    const approval = waiting.approvals[0]!;
    await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve");
    await f.until(id, (v) => v.status === "completed");
    expect(f.driverCalls).toHaveLength(1);
    expect(f.driverCalls[0]!.action).toMatchObject({ actionId: "dws.todo.self.create" });
    await quiet(() => f.driverCalls.length === 1, 100);
    expect(f.driverCalls).toHaveLength(1);
    expect(f.calls.cancel).toBe(0);
    noInProcessRuntime();
  }, 240_000);

  test("park path (real executor + real Runtime): a reconnect as ANOTHER principal never inherits the call: it is denied (account_identity_changed) and nothing executes", async () => {
    const f = await fixture({ scripts: { "MARK-PARK-OTHER": [ASK, create("MARK-PARK-OTHER")] }, park: true });
    const created = await f.service.createTask(A, f.input("MARK-PARK-OTHER"));
    const id = created.request.requestId;
    const asked = await f.until(id, waitingInput);
    disconnectDws(f);
    await f.service.replyTask(A, id, asked.request.revision, "Project Orion");
    await f.until(id, (v) => v.status === "waiting_for_account");
    f.connect("dws", { subjectId: "someone-else", organizationId: "org", displayName: "Mallory" });
    expect(await f.service.resumeAfterConnect(A, id)).toBe(true);
    await f.until(id, (v) => v.status === "completed");
    expect(f.driverCalls).toHaveLength(0);
    expect(parkRows(f.root, id)).toHaveLength(0);
    expect(JSON.stringify((await f.service.trace(A, id, { after: 0, limit: 500 })).steps)).toContain("account_identity_changed");
    noInProcessRuntime();
  }, 240_000);

  test("park path (real executor): an account never connected at admission (null pin) is still denied for the captured run, it does not park (no wait record, the task ends)", async () => {
    const f = await fixture({ scripts: { "MARK-PARK-ACCT": [SEARCH] }, connect: [], park: true });
    const created = await f.service.createTask(A, f.input("MARK-PARK-ACCT"));
    const id = created.request.requestId;
    await f.until(id, (v) => v.status === "completed");
    expect(f.driverCalls).toHaveLength(0);
    expect(parkRows(f.root, id)).toHaveLength(0);
    expect(f.calls.dispatch).toHaveLength(1);
    const steps = (await f.service.trace(A, id, { after: 0, limit: 500 })).steps;
    expect(steps).toContainEqual(expect.objectContaining({ kind: "authorize.deny", detail: expect.objectContaining({ code: "personal_authority_changed" }) }));
    expect(steps.map((step) => step.kind)).not.toContain("task.waiting_for_account");
    noInProcessRuntime();
  }, 180_000);

  test("question parks the task; the reply resumes the SAME run (one dispatch, one resume, one slot)", async () => {
    const f = await fixture({ scripts: { "MARK-6": [ASK, SEARCH] } });
    const created = await f.service.createTask(A, f.input("MARK-6"));
    const id = created.request.requestId;
    const waiting = await f.until(id, waitingInput);
    expect(waiting.question).toContain("Which project?");
    expect(f.side.runtimeSlotPhase(A, id)).toBe("bound");
    expect(f.driverCalls).toHaveLength(0);
    await f.service.replyTask(A, id, waiting.request.revision, "Project Orion");
    const done = await f.until(id, (v) => v.status === "completed");
    expect(done.question).toBeNull();
    expect(f.calls.dispatch).toHaveLength(1);
    expect(f.calls.resume).toBe(1);
    expect(f.calls.dispatch[0]!.limits).toEqual({});
    expect((f.calls.dispatchArgs[0]!.personal as {deadlineAt: unknown}).deadlineAt).toBeNull();
    expect(f.calls.resumeDeadlines).toEqual([null]);
    expect(slotCount(f.root, id)).toBe(1);
    expect(f.driverCalls).toHaveLength(1);
    expect(f.side.runtimeSlotPhase(A, id)).toBe("closed");
    noInProcessRuntime();
  }, 180_000);

  test("with park support the question closes the round and the reply continues the SAME run (two dispatches, one release, slot generations 1 and 2)", async () => {
    const f = await fixture({ scripts: { "MARK-6P": [ASK, SEARCH] }, park: true });
    const created = await f.service.createTask(A, f.input("MARK-6P"));
    const id = created.request.requestId;
    const waiting = await f.until(id, waitingInput);
    expect(waiting.question).toContain("Which project?");
    expect(f.side.runtimeSlotPhase(A, id)).toBe("closed");
    expect(f.calls.release).toEqual(f.calls.runRefs);
    expect(f.driverCalls).toHaveLength(0);
    const claims = () => { const db = new Database(join(f.root, "control/personal-tools.sqlite"), { readonly: true }); try { return db.query("SELECT generation,phase FROM personal_runtime_claims WHERE request_id=? ORDER BY generation").all(id); } finally { db.close(); } };
    expect(claims()).toEqual([{ generation: 1, phase: "closed" }]);
    await f.service.replyTask(A, id, (await f.service.task(A, id)).request.revision, "Project Orion");
    const done = await f.until(id, (v) => v.status === "completed");
    expect(done.question).toBeNull();
    expect(f.calls.dispatch).toHaveLength(2);
    expect(f.calls.resume).toBe(0);
    expect(f.calls.runRefs[1]).toBe(f.calls.runRefs[0]);
    const base = String((f.calls.dispatch[0] as { correlationId: string }).correlationId);
    expect(f.calls.dispatchArgs[0]!.continuation).toBeUndefined();
    expect(f.calls.dispatchArgs[1]!.continuation).toMatchObject({ baseCorrelationId: base, runRef: f.calls.runRefs[0] });
    expect(f.calls.cancel).toBe(0);
    expect(f.calls.cancelParked).toEqual([]);
    expect(f.driverCalls).toHaveLength(1);
    for (let i = 0; i < 400 && !claims().every(c => (c as { phase: string }).phase === "closed"); i += 1) await Bun.sleep(25);
    expect(claims()).toEqual([{ generation: 1, phase: "closed" }, { generation: 2, phase: "closed" }]);
    expect(f.side.runtimeSlotPhase(A, id)).toBe("closed");
    noInProcessRuntime();
  }, 180_000);

  test("finite task deadline remains finite and refreshes on a question reply", async () => {
    const f = await fixture({ scripts: { "FINITE-REPLY": [ASK, SEARCH] }, maxTaskRuntimeSeconds: 30 });
    const created = await f.service.createTask(A, f.input("FINITE-REPLY"));
    const waiting = await f.until(created.request.requestId, waitingInput);
    const initial = (f.calls.dispatchArgs[0]!.personal as {deadlineAt: number}).deadlineAt;
    expect(f.calls.dispatch[0]!.limits).toEqual({max_wall_seconds: 30});
    expect(initial).toBeGreaterThan(Date.now());
    await f.service.replyTask(A, created.request.requestId, waiting.request.revision, "Project Orion");
    await f.until(created.request.requestId, v => v.status === "completed");
    expect(f.calls.resumeDeadlines[0]).toBeGreaterThan(initial);
    expect(f.driverCalls).toHaveLength(1);
    noInProcessRuntime();
  }, 180_000);

  test("cancelled parked executor observes later original-owner closure through the real link",async()=>{
    const f=await fixture({scripts:{"PARK-CANCEL-CLOSURE":[ASK]}}),id=(await f.service.createTask(A,f.input("PARK-CANCEL-CLOSURE"))).request.requestId;
    await f.until(id,waitingInput);const runRef=f.calls.runRefs[0]!;expect((await f.server.awaitRun(runRef)).waitingStatus).toBe("waiting_user");
    await f.server.cancelRun(runRef);
    await expect(f.server.resumeRun(runRef,f.calls.dispatch[0]!)).rejects.toThrow();
    await f.service.cancelTask(A,id);await f.until(id,v=>v.status==="cancelled");
    for(let i=0;i<100 && f.side.runtimeSlotPhase(A,id)!=="closed";i++){await f.service.drain();await Bun.sleep(10);}
    expect(f.side.runtimeSlotPhase(A,id)).toBe("closed");expect(f.side.snapshots().get(id)).toBeNull();
    await expect(f.server.awaitRun(runRef)).rejects.toThrow();await expect(f.server.cancelRun(runRef)).rejects.toThrow();
    noInProcessRuntime();
  },120_000);

  test("executor killed while an approval is pending: task failed, approvals cleared, slot fenced", async () => {
    const f = await fixture({ scripts: { "MARK-7": [create("MARK-7")] } });
    const created = await f.service.createTask(A, f.input("MARK-7"));
    const id = created.request.requestId;
    await f.until(id, waitingApproval);
    f.proc().kill("SIGKILL");
    const failed = await f.until(id, (v) => v.status === "failed", 30_000);
    expect(failed.approvals).toEqual([]);
    expect(["closed", "cleanup_pending"]).toContain(f.side.runtimeSlotPhase(A, id) as string);
    expect(f.driverCalls).toHaveLength(0);
    expect(f.server.isLive()).toBe(false);
    // Nothing else can be decided or answered, and no replacement run starts in this process.
    await expect(f.service.replyTask(A, id, failed.request.revision, "x")).rejects.toMatchObject({ code: "CONFLICT" });
    // The view says only `failed`; the trace says the executor went away.
    expect((await f.service.trace(A, id, { after: 0, limit: 500 })).steps.at(-1)).toMatchObject({ kind: "task.finished", level: "error", detail: { final: "failed", reason: "executor_disconnected" } });
    noInProcessRuntime();
  }, 180_000);

  test("executor killed while a question is parked: the task fails (no awaiter was left to notice)", async () => {
    const f = await fixture({ scripts: { "MARK-8": [ASK, SEARCH] } });
    const created = await f.service.createTask(A, f.input("MARK-8"));
    const id = created.request.requestId;
    await f.until(id, waitingInput);
    f.proc().kill("SIGKILL");
    const failed = await f.until(id, (v) => v.status === "failed", 30_000);
    expect(failed.question).toBeNull();
    expect(f.side.runtimeSlotPhase(A, id)).toBe("cleanup_pending");
    expect(f.side.snapshots().get(id)).not.toBeNull();
    noInProcessRuntime();
  }, 180_000);

  test("no executor: admitted but unavailable, nothing runs anywhere; replaying the admission after the executor connects starts it once", async () => {
    const f = await fixture({ scripts: { "MARK-9": [SEARCH] }, spawn: false });
    const body = f.input("MARK-9");
    const created = await f.service.createTask(A, body);
    const id = created.request.requestId;
    expect(created.status).toBe("unavailable");
    expect((await f.service.task(A, id)).status).toBe("unavailable");
    expect(slotCount(f.root, id)).toBe(0);
    expect(f.calls.dispatch).toHaveLength(0);
    await expect(f.service.resumeTask(A, id, created.request.revision)).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await f.service.trace(A, id, { after: 0, limit: 10 })).steps).toMatchObject([{ kind: "task.not_started", level: "error", detail: { reason: PERSONAL_EXECUTOR_UNAVAILABLE } }]);
    noInProcessRuntime();
    await f.spawnExecutor();
    const replay = await f.service.createTask(A, body);
    expect(replay.request.requestId).toBe(id);
    await f.until(id, (v) => v.status === "completed");
    expect(f.driverCalls).toHaveLength(1);
    noInProcessRuntime();
  }, 180_000);

  test("live executor but unverified boundary: tasks are admitted but unavailable and nothing dispatches; passing the gate then starts a replay", async () => {
    let verified = false;
    const f = await fixture({ scripts: { "MARK-11": [SEARCH] }, boundary: () => verified });
    const body = f.input("MARK-11");
    const created = await f.service.createTask(A, body);
    const id = created.request.requestId;
    expect(created.status).toBe("unavailable");
    expect(f.server.isLive()).toBe(true);
    expect(slotCount(f.root, id)).toBe(0);
    expect(f.calls.dispatch).toHaveLength(0);
    verified = true;
    await f.service.createTask(A, body);
    await f.until(id, (v) => v.status === "completed");
    expect(f.driverCalls).toHaveLength(1);
    noInProcessRuntime();
  }, 180_000);

  test("account capability readiness needs a live session AND a passed boundary verification; tasks do not", async () => {
    const dead = await fixture({ spawn: false, boundary: () => false });
    const ready = (views: Awaited<ReturnType<PersonalToolsService["accounts"]>>) => views.flatMap((a) => a.capabilities);
    expect(ready(await dead.service.accounts(A)).every((c) => !c.ready)).toBe(true);
    expect(ready(await dead.service.accounts(A)).find((c) => c.id === "dws")).toMatchObject({ ready: false, reason: PERSONAL_EXECUTOR_UNAVAILABLE });
    await dead.spawnExecutor();
    // Live session, default verifier (E6 not present): still not ready, with the fixed reason.
    expect(ready(await dead.service.accounts(A)).find((c) => c.id === "dws")).toMatchObject({ ready: false, reason: PERSONAL_BOUNDARY_UNVERIFIED });
    expect((await dead.service.accounts(A)).find((a) => a.provider === "dws")!.state).toBe("connected");
  }, 180_000);

  test("explicit local mode needs a live link but no OS boundary report", async () => {
    const f = await fixture({ mode: "local", spawn: false, boundary: () => false, scripts: { "LOCAL-MODE": [SEARCH] } });
    const capability = async () => (await f.service.accounts(A)).find(a => a.provider === "dws")!.capabilities.find(c => c.id === "dws");
    expect(await capability()).toMatchObject({ ready: false, reason: PERSONAL_EXECUTOR_UNAVAILABLE });
    await f.spawnExecutor();
    expect(await capability()).toMatchObject({ ready: true, reason: null });
    const created = await f.service.createTask(A, f.input("LOCAL-MODE"));
    const id = created.request.requestId;
    await f.until(id, view => view.status === "completed");
    expect(f.driverCalls).toHaveLength(1);
    const steps = (await f.service.trace(A, id, { after: 0, limit: 500 })).steps;
    expect(steps.some(step => step.detail?.execution_mode === "local" && step.detail?.boundary_verified === false)).toBe(true);
  }, 180_000);

  test("native CLI gate: only the pinned user's local-mode run reaches the host", async () => {
    const parked = async (marker: string, owner: string | null) => {
      const f = await fixture({ mode: "local", spawn: false, boundary: () => false, scripts: { [marker]: [ASK] }, ...(owner === null ? {} : { nativeCliOwner: owner }) });
      await f.spawnExecutor();
      const created = await f.service.createTask(A, f.input(marker));
      await f.until(created.request.requestId, waitingInput);
      const callbacks = f.service.executorCallbacks()!;
      expect(callbacks).not.toBeNull();
      const call = (ref: string) => callbacks.nativeCli!({ runRef: ref }, "dws", ["doc", "search"], { signal: new AbortController().signal });
      // The LLM proxy is a per-process singleton: release this fixture's so the next scenario routes to its own upstream.
      const release = () => f.proxy.stop();
      return { runRef: f.calls.runRefs[0]!, call, release };
    };
    // No pin at all: every native run refuses before any host is consulted.
    const unpinned = await parked("NATIVE-GATE-UNPINNED", null);
    expect(await unpinned.call(unpinned.runRef)).toMatchObject({ status: "failed", reason: "native_cli_requires_single_user_local_mode" });
    await unpinned.release();
    // A pin naming someone else: the tracked run's owner is not the pinned user, same refusal.
    const wrongPin = await parked("NATIVE-GATE-WRONG", randomUUID());
    expect(await wrongPin.call(wrongPin.runRef)).toMatchObject({ status: "failed", reason: "native_cli_requires_single_user_local_mode" });
    await wrongPin.release();
    // The pinned owner reaches the builtin host; this synthetic binding has no credential directory.
    const pinned = await parked("NATIVE-GATE-PINNED", A);
    expect(await pinned.call(pinned.runRef)).toMatchObject({ status: "failed", reason: "plugin_credentials_missing" });
    // An unknown run never reaches the gate at all.
    await expect(pinned.call("run-absent")).rejects.toThrow("personal_binding_invalid");
    await pinned.release();
  }, 180_000);

  test("explicit local multi-user bridge accepts each tracked owner without a single-user pin", async () => {
    for (const userId of [A, "22222222-2222-4222-8222-222222222222"]) {
      const f = await fixture({ userId, mode: "local", nativeCliMultiUser: true,
        spawn: false, boundary: () => false, scripts: { MULTIUSER: [ASK] } });
      await f.spawnExecutor();
      const created = await f.service.createTask(userId, f.input("MULTIUSER"));
      await f.until(created.request.requestId, waitingInput);
      const call = (runRef: string) => f.service.executorCallbacks()!.nativeCli!(
        { runRef }, "dws", ["doc", "search"], { signal: new AbortController().signal });
      // The correct user's host is reached; synthetic credentials are deliberately absent.
      expect(await call(f.calls.runRefs[0]!)).toMatchObject({ status: "failed", reason: "plugin_credentials_missing" });
      await expect(call("untracked-multiuser-run")).rejects.toThrow("personal_binding_invalid");
      await f.proxy.stop();
    }
  }, 180_000);

  test("multi-user opt-in never enables native CLI in isolated mode", async () => {
    const f = await fixture({ mode: "isolated", nativeCliMultiUser: true,
      scripts: { ISOLATEDMULTI: [ASK] } });
    const created = await f.service.createTask(A, f.input("ISOLATEDMULTI"));
    await f.until(created.request.requestId, waitingInput);
    expect(f.calls.dispatchArgs[0]!.nativeCliGuidance).toBeUndefined();
    expect(await f.service.executorCallbacks()!.nativeCli!(
      { runRef: f.calls.runRefs[0]! }, "dws", ["doc", "search"],
      { signal: new AbortController().signal })).toMatchObject({
        status: "failed", reason: "native_cli_requires_single_user_local_mode" });
  }, 180_000);

  test("native guidance and legacy wrapper stripping ride the dispatch wire only while the bridge is live", async () => {
    const actionIds = ["dws.doc.search", "a1.workitem.get", "acode.project.get"];
    const policyOf = (wire: Record<string, unknown>) => (wire.personal as { policyInput: { allowedActionIds: string[] } }).policyInput.allowedActionIds;
    const live = await fixture({ mode: "local", spawn: false, boundary: () => false, scripts: { "GUID-LIVE": [ASK] }, nativeCliOwner: A, actionIds, dwsHost: true });
    await live.spawnExecutor();
    const liveTask = await live.service.createTask(A, live.input("GUID-LIVE"));
    await live.until(liveTask.request.requestId, waitingInput);
    const liveWire = live.calls.dispatchArgs[0]!;
    expect(typeof liveWire.nativeCliGuidance).toBe("string");
    expect(policyOf(liveWire)).toEqual(["dws.doc.search"]);
    live.proxy.stop();

    const dark = await fixture({ mode: "local", spawn: false, boundary: () => false, scripts: { "GUID-DARK": [ASK] }, actionIds });
    await dark.spawnExecutor();
    const darkTask = await dark.service.createTask(A, dark.input("GUID-DARK"));
    await dark.until(darkTask.request.requestId, waitingInput);
    const darkWire = dark.calls.dispatchArgs[0]!;
    expect(darkWire.nativeCliGuidance).toBeUndefined();
    expect(policyOf(darkWire)).toEqual([...actionIds].sort());
    const darkSection = (dark.calls.dispatch[0]!.instructions as string[]).find(row => row.startsWith("本轮账号与服务\n"))!;
    const darkAccounts = JSON.parse(darkSection.split("\n")[1]!);
    expect(darkAccounts.services.every((row: { native_cli: unknown }) => row.native_cli === null)).toBe(true);
    dark.proxy.stop();
  }, 180_000);

  test("a dedicated target keeps native CLI unavailable even with a pinned local-mode owner", async () => {
    let dedicated = true;
    const actionIds = ["dws.doc.search", "a1.workitem.get", "acode.project.get"];
    const f = await fixture({ mode: "local", spawn: false, boundary: () => true,
      scripts: { "NATIVE-DEDICATED": [ASK] }, nativeCliOwner: A, nativeCliMultiUser: true, actionIds, dwsHost: true, dedicated: () => dedicated });
    await f.spawnExecutor();
    const created = await f.service.createTask(A, f.input("NATIVE-DEDICATED"));
    await f.until(created.request.requestId, waitingInput);
    const wire = f.calls.dispatchArgs[0]!;
    expect(wire.nativeCliGuidance).toBeUndefined();
    expect((wire.personal as { policyInput: { allowedActionIds: string[] } }).policyInput.allowedActionIds).toEqual([...actionIds].sort());
    const call = () => f.service.executorCallbacks()!.nativeCli!({ runRef: f.calls.runRefs[0]! }, "dws", ["doc", "search"], { signal: new AbortController().signal });
    expect(await call()).toMatchObject({ status: "failed", reason: "native_cli_requires_single_user_local_mode" });
    // Removing the live dedicated configuration cannot widen this already-dispatched run's captured target.
    dedicated = false;
    expect(await call()).toMatchObject({ status: "failed", reason: "native_cli_requires_single_user_local_mode" });
    f.proxy.stop();
  }, 180_000);

  test("a resolver pin re-evaluates the single-user invariant on every native call", async () => {
    let pin: string | null = null;
    const f = await fixture({ mode: "local", spawn: false, boundary: () => false, scripts: { "PIN-LIVE": [ASK] }, nativeCliOwner: () => pin });
    await f.spawnExecutor();
    const created = await f.service.createTask(A, f.input("PIN-LIVE"));
    await f.until(created.request.requestId, waitingInput);
    const call = (ref: string) => f.service.executorCallbacks()!.nativeCli!({ runRef: ref }, "dws", ["doc", "search"], { signal: new AbortController().signal });
    const runRef = f.calls.runRefs[0]!;
    expect(await call(runRef)).toMatchObject({ status: "failed", reason: "native_cli_requires_single_user_local_mode" });
    pin = A;
    expect(await call(runRef)).toMatchObject({ status: "failed", reason: "plugin_credentials_missing" });
    f.proxy.stop();
  }, 180_000);

  test("account capability is ready when the session is live and the verifier passes", async () => {
    const f = await fixture({ boundary: async () => true });
    expect(((await f.service.accounts(A)).find((a) => a.provider === "dws")!).capabilities.find((c) => c.id === "dws")).toMatchObject({ ready: true, reason: null });
    const throwing = await fixture({ boundary: () => { throw new Error("report unreadable"); } });
    expect(((await throwing.service.accounts(A)).find((a) => a.provider === "dws")!).capabilities.find((c) => c.id === "dws")).toMatchObject({ ready: false, reason: PERSONAL_BOUNDARY_UNVERIFIED });
  }, 180_000);

  test("model.config written into the executor root is the non-secret config and contains no key-like value", async () => {
    const f = await fixture({ scripts: { "MARK-10": [SEARCH] } });
    await f.until((await f.service.createTask(A, f.input("MARK-10"))).request.requestId, (v) => v.status === "completed");
    for (const name of ["runtime/runtime-models.json", "provisions.json", "provisions-state.json"]) {
      const text = readFileSync(join(f.executorRoot, name), "utf8");
      expect(text.length).toBeGreaterThan(10);
      expect(text).not.toContain(UPSTREAM_KEY);
      expect(text).not.toContain(f.proxy.url);
      expect(text).not.toContain("api_key");
    }
    const models = JSON.parse(readFileSync(join(f.executorRoot, "runtime/runtime-models.json"), "utf8"));
    expect(models.providers.fixture).toMatchObject({ api_format: "openai" });
    expect(models.catalog["fixture.model"]).toMatchObject({ model: "model", api_format: "openai", provider: "fixture" });
    noInProcessRuntime();
  }, 180_000);

  test("personal task using a user-owned private model routes via /u/<grantId>, uses owner credentials, and never leaks them to the executor", async () => {
    const f = await fixture({ scripts: {} });
    const userSecretKey = "sk-user-secret-test-key-5555";
    const userUpstreamSeen: Array<{ auth: string | null; userAgent: string | null; session: string | null; body: Record<string, unknown> }> = [];
    const userUpstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (req.method !== "POST") return new Response("no", { status: 404 });
        userUpstreamSeen.push({ auth: req.headers.get("authorization"), userAgent: req.headers.get("user-agent"), session: req.headers.get("x-opencode-session"), body: await req.json() as Record<string, unknown> });
        const chunk = (delta: Record<string, unknown>, finish: string | null) => ({
          id: "c1", object: "chat.completion.chunk", created: 1, model: "custom-model",
          choices: [{ index: 0, delta, finish_reason: finish }],
        });
        const chunks = [
          chunk({ role: "assistant", content: "Done with private model." }, null),
          chunk({}, "stop"),
        ];
        return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    cleanups.push(() => userUpstream.stop(true));

    const tenantRoot = join(f.root, "users", A);
    mkdirSync(join(tenantRoot, "runtime"), { recursive: true });
    writeFileSync(join(tenantRoot, "runtime", "runtime-models.json"), JSON.stringify({
      providers: { "my-custom-provider": { base_url: `http://127.0.0.1:${userUpstream.port}/v1`, credential_ref: "file:key", api_format: "openai", request_profile: "opencode-zen" } },
      catalog: { "my-custom-provider.my-model": { provider: "my-custom-provider", model: "custom-model", api_format: "openai" } },
    }));
    writeFileSync(join(tenantRoot, "runtime", "runtime-credentials.json"), JSON.stringify({ key: userSecretKey }));

    const tenantRegistry = Registry.open(join(tenantRoot, "registry.sqlite"));
    const privateAgent = tenantRegistry.createAgent({ displayName: "Private Agent", modelId: "my-custom-provider.my-model", instructions: "Owner instructions." });
    tenantRegistry.close();

    const created = await f.service.createTask(A, {
      agent: { ownerAccountId: A, agentId: privateAgent.agentId, revision: privateAgent.revision },
      input: "Task with private model",
      idempotencyKey: randomUUID(),
    });
    const id = created.request.requestId;

    const done = await f.until(id, (v) => v.status === "completed" || v.status === "failed");
    expect(done.status).toBe("completed");
    expect(done.result?.text).toContain("Done with private model.");

    // Upstream received request with user credentials and upstream model name
    expect(userUpstreamSeen.length).toBeGreaterThanOrEqual(1);
    expect(userUpstreamSeen[0]!.auth).toBe(`Bearer ${userSecretKey}`);
    expect(userUpstreamSeen[0]!.body.model).toBe("custom-model");
    expect(userUpstreamSeen[0]!.userAgent).toBe(llmGateway.ZEN_FREE_TIER_USER_AGENT);
    expect(llmGateway.isZenFreeTierSession(userUpstreamSeen[0]!.session)).toBe(true);
    expect(userUpstreamSeen[0]!.body.stream).toBe(true);
    expect(f.calls.dispatchArgs[0]).toMatchObject({ privateModel: { route: { requestProfile: "opencode-zen" } } });

    // Credentials never exist on the executor filesystem
    const executorFiles = [...readdirSync(f.executorRoot, { recursive: true })].map(String);
    for (const rel of executorFiles) {
      const full = join(f.executorRoot, rel);
      try {
        const stat = statSync(full);
        if (stat.isFile()) {
          const content = readFileSync(full, "utf8");
          expect(content).not.toContain(userSecretKey);
        }
      } catch { /* ignore non-files / unreadable */ }
    }
    noInProcessRuntime();
  }, 180_000);
  test("personal task using an anthropic private model routes through the Runtime's /v1 messages suffix", async () => {
    const f = await fixture({ scripts: {} });
    const userSecretKey = "sk-user-secret-anthropic-7777";
    const userUpstreamSeen: Array<{ path: string; apiKey: string | null; body: Record<string, unknown> }> = [];
    const userUpstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (req.method !== "POST") return new Response("no", { status: 404 });
        userUpstreamSeen.push({ path: new URL(req.url).pathname, apiKey: req.headers.get("x-api-key"), body: await req.json() as Record<string, unknown> });
        const events: Array<[string, unknown]> = [
          ["message_start", { type: "message_start", message: { id: "msg-1", type: "message", role: "assistant", model: "custom-model", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } }],
          ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
          ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done with private model." } }],
          ["content_block_stop", { type: "content_block_stop", index: 0 }],
          ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }],
          ["message_stop", { type: "message_stop" }],
        ];
        const stream = events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      },
    });
    cleanups.push(() => userUpstream.stop(true));

    const tenantRoot = join(f.root, "users", A);
    mkdirSync(join(tenantRoot, "runtime"), { recursive: true });
    writeFileSync(join(tenantRoot, "runtime", "runtime-models.json"), JSON.stringify({
      providers: { "my-anthropic-provider": { base_url: `http://127.0.0.1:${userUpstream.port}`, credential_ref: "file:key", api_format: "anthropic" } },
      catalog: { "my-anthropic-provider.my-model": { provider: "my-anthropic-provider", model: "custom-model", api_format: "anthropic" } },
    }));
    writeFileSync(join(tenantRoot, "runtime", "runtime-credentials.json"), JSON.stringify({ key: userSecretKey }));

    const tenantRegistry = Registry.open(join(tenantRoot, "registry.sqlite"));
    const privateAgent = tenantRegistry.createAgent({ displayName: "Private Anthropic Agent", modelId: "my-anthropic-provider.my-model", instructions: "Owner instructions." });
    tenantRegistry.close();

    const created = await f.service.createTask(A, {
      agent: { ownerAccountId: A, agentId: privateAgent.agentId, revision: privateAgent.revision },
      input: "Task with private anthropic model",
      idempotencyKey: randomUUID(),
    });
    const id = created.request.requestId;

    const done = await f.until(id, (v) => v.status === "completed" || v.status === "failed");
    expect(done.status).toBe("completed");
    expect(done.result?.text).toContain("Done with private model.");

    expect(userUpstreamSeen.length).toBeGreaterThanOrEqual(1);
    expect(userUpstreamSeen[0]!.path).toBe("/v1/messages");
    expect(userUpstreamSeen[0]!.apiKey).toBe(userSecretKey);
    expect(userUpstreamSeen[0]!.body.model).toBe("custom-model");

    const executorFiles = [...readdirSync(f.executorRoot, { recursive: true })].map(String);
    for (const rel of executorFiles) {
      const full = join(f.executorRoot, rel);
      try {
        const stat = statSync(full);
        if (stat.isFile()) {
          const content = readFileSync(full, "utf8");
          expect(content).not.toContain(userSecretKey);
        }
      } catch { /* ignore non-files / unreadable */ }
    }
    noInProcessRuntime();
  }, 180_000);
});

describe("model.token origin validation (parent schema and executor relay use the same rule)", () => {
  test("only loopback http origins with an explicit port and no path/userinfo are accepted", () => {
    for (const ok of ["http://127.0.0.1:41234", "http://localhost:8080", "http://[::1]:9"]) {
      expect(linkSchemas.modelToken.safeParse({ token: "t", url: ok }).success).toBe(true);
      expect(LOOPBACK_ORIGIN.test(ok)).toBe(true);
    }
    for (const bad of ["https://127.0.0.1:1", "http://10.0.0.5:80", "http://evil.example.com:80", "http://127.0.0.1", "http://127.0.0.1:1/", "http://127.0.0.1:1/p/x",
      "http://user@127.0.0.1:1", "http://127.0.0.1.evil.com:1", "http://127.0.0.1:0", "file:///etc/passwd", ""]) {
      expect(linkSchemas.modelToken.safeParse({ token: "t", url: bad }).success).toBe(false);
      expect(LOOPBACK_ORIGIN.test(bad)).toBe(false);
    }
  });
});

describe("model.config content", () => {
  const SECRETS = ["sk-ant-api03-ZZZZZZZZZZZZZZZZZZZZZZZZZZ", "super-channel-secret-value", "tenant-cred-ref-secret"];
  test("request profiles survive shared config redaction and strict wire validation", () => {
    const root = tmp("model-profile-");
    const provider = { providerId: "zen-alias", label: "Zen", baseUrl: "https://opencode.ai/zen/v1", apiKey: "", apiFormat: "openai" as const, models: ["model-free"], sharedModels: ["model-free"] };
    writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [provider] });
    const config = buildExecutorModelConfig(root);
    expect(config.runtimeModels.providers["zen-alias"]).toMatchObject({ base_url: "http://127.0.0.1/p/zen-alias", request_profile: "opencode-zen" });
    expect(config.provisions.providers[0]).toMatchObject({ requestProfile: "opencode-zen" });
    for (const invalid of ["zen", null, 1]) {
      const badRuntime = structuredClone(config);
      (badRuntime.runtimeModels.providers["zen-alias"] as Record<string, unknown>).request_profile = invalid;
      expect(linkSchemas.modelConfig.safeParse(badRuntime).success).toBe(false);
      const badProvisions = structuredClone(config);
      (badProvisions.provisions.providers[0] as Record<string, unknown>).requestProfile = invalid;
      expect(linkSchemas.modelConfig.safeParse(badProvisions).success).toBe(false);
    }
    writeProvisionsRoot(root, { schemaVersion: 1, revision: 2, channels: [], providers: [{ ...provider, baseUrl: "https://opencode.ai/zen/go/v1" }] });
    const goConfig = buildExecutorModelConfig(root);
    expect(goConfig.runtimeModels.providers["zen-alias"]).toMatchObject({ request_profile: "opencode-go" });
    expect(linkSchemas.modelConfig.safeParse(goConfig).success).toBe(true);
  });

  test("private routes infer original upstream profile and respect explicit values", () => {
    const root = tmp("private-profile-");
    mkdirSync(join(root, "runtime"));
    const write = (provider: Record<string, unknown>) => writeFileSync(join(root, "runtime", "runtime-models.json"), JSON.stringify({ providers: { renamed: provider }, catalog: { own: { provider: "renamed", model: "model-free" } } }));
    write({ base_url: "https://opencode.ai/zen/v1" });
    expect(readPrivateModelRoute(root, "own")).toMatchObject({ providerId: "renamed", requestProfile: "opencode-zen" });
    write({ base_url: "https://opencode.ai/zen/v1", request_profile: "standard" });
    expect(readPrivateModelRoute(root, "own")).toMatchObject({ requestProfile: "standard" });
    write({ base_url: "http://127.0.0.1:1234/v1", request_profile: "opencode-zen" });
    const route = readPrivateModelRoute(root, "own")!;
    expect(route).toMatchObject({ requestProfile: "opencode-zen" });
    expect(resolvePrivateModelUpstream(route)).toMatchObject({ requestProfile: "opencode-zen" });
    for (const invalid of ["zen", null, 1]) {
      write({ base_url: "https://opencode.ai/zen/v1", request_profile: invalid });
      expect(() => readPrivateModelRoute(root, "own")).toThrow("personal_model_unavailable");
    }
  });
  test("built from the shared-provider view only: no key, upstream host, credential_ref or channel secret", () => {
    const root = tmp("model-config-");
    writeProvisionsRoot(root, { schemaVersion: 1, revision: 3, providers: [
      { providerId: "alpha", label: "Alpha", baseUrl: "https://secret-upstream.example.com/v1", apiKey: SECRETS[0]!, apiFormat: "anthropic", models: ["m-1", "m 2/weird"], sharedModels: ["m-1", "m 2/weird"] },
      { providerId: "private", label: "Private", baseUrl: "https://private.example.com", apiKey: "sk-private-KEY-0123456789abcdef0123", apiFormat: "openai", models: ["p"], sharedModels: [] },
    ], channels: [{ key: "k", displayName: "Robot", clientId: "cid", robotCode: "rc", clientSecret: SECRETS[1]! }] });
    // An admin runtime config with a credential reference sits next to it; it must not be read.
    mkdirSync(join(root, "runtime"), { recursive: true });
    writeFileSync(join(root, "runtime", "runtime-models.json"), JSON.stringify({ providers: { alpha: { api_key: SECRETS[2], credential_ref: SECRETS[2] } } }));
    const config = buildExecutorModelConfig(root);
    const text = JSON.stringify(config);
    for (const secret of SECRETS) expect(text).not.toContain(secret);
    for (const needle of ["secret-upstream", "private.example", "sk-private", "credential_ref", "api_key", "apiKey", "clientSecret", "robotCode", "Bearer"]) expect(text).not.toContain(needle);
    expect(/sk-[A-Za-z0-9_-]{8,}/.test(text)).toBe(false);
    expect(/[A-Za-z0-9+/_-]{40,}/.test(text.replace(/[0-9a-f]{64}/g, ""))).toBe(false); // no long opaque token-like run (sha256 digests excepted)
    expect(Object.keys(config.runtimeModels.providers)).toEqual(["alpha"]); // private providers are not shared
    expect(config.provisions.channels).toEqual([]);
    expect(config.provisionsState.channels).toEqual({});
    expect(text.length).toBeLessThan(600_000);
  });

  test("catalog ids equal the ids applyTenantProvisions gives a tenant for the same shared providers", async () => {
    const root = tmp("model-config-drift-");
    writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
      { providerId: "alpha", label: "Alpha", baseUrl: "https://u.example.com", apiKey: "k", apiFormat: "openai", models: ["gpt-x", "weird model/name", "a".repeat(150)], sharedModels: ["gpt-x", "weird model/name", "a".repeat(150)] },
    ] });
    const tenantRoot = tmp("model-config-tenant-");
    const { distributeProvisions } = await import("../src/config/provisions.ts");
    distributeProvisions(root, tenantRoot);
    const registry = Registry.open(join(tenantRoot, "registry.sqlite")); cleanups.push(() => registry.close());
    const upserts: string[] = [];
    await applyTenantProvisions({
      root: tenantRoot, registry, credentials: {} as never, proxy: { url: "http://127.0.0.1:1", token: "t" },
      runtimeConfig: async (method, params) => {
        if (method === "runtime.config.get") return { config: { providers: {}, catalog: {} } };
        if (method === "runtime.config.upsert_model") upserts.push(String(params?.model_id));
        return {};
      },
    });
    expect(upserts.length).toBe(3);
    expect(Object.keys(buildExecutorModelConfig(root).runtimeModels.catalog).sort()).toEqual([...upserts].sort());
  });
});

describe("bind lifecycle (stub link)", () => {
  /** A link whose dispatch drives the service's `bind` by hand. */
  function stubFixture(boundaryVerified: () => boolean = () => true) {
    const root = tmp("personal-stub-");
    const paths = resolvePaths(root);
    writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
      { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
    ] });
    const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
    const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief." });
    const state = { live: true, dispatches: [] as Array<{ session?: { key: string } | null; workspace?: { version: number; accountId: string; agentOwnerId: string; agentId: string; contextKey: string } }>, binds: [] as Array<(ids: { runtimeRunId: string; executionRunId: string }) => Promise<string>>, cancelled: 0, released: 0, ended: [] as string[],
      await: Promise.withResolvers<{ status: string; waitingStatus?: string; resultText?: string }>() };
    const link: PersonalExecutorLink = {
      isLive: () => state.live,
      dispatchRun: async (args) => { const { personal } = args; state.dispatches.push(args); state.binds.push(personal!.bind); return { runRef: "run-ref-1", runtimeRunId: "rt-run-1", taskId: "task-1" }; },
      resumeRun: async () => ({ runtimeRunId: "rt-run-1", taskId: "task-1" }),
      runStatus: async () => ({ status: "completed" }),
      cancelRun: async () => { if(state.released)throw new Error("run_unknown");state.cancelled += 1; },
      awaitRun: () => { if(state.released)return Promise.reject(new Error("run_unknown"));return state.await.promise; },
      releaseRun: () => { state.released += 1; },
    };
    let selectedLink=link;
    const service = new PersonalToolsService({
      platformRoot: root, isUserEnabled: () => true,
      resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
      execution: { paths, executor: { link: () => selectedLink, boundaryVerified }, loadAgent: (_p, ref) => registry.getAgent(ref.agentId) },
    });
    cleanups.push(() => service.close());
    const callbacks = service.executorCallbacks()!;
    const side = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => side.close());
    const input = () => ({ agent: { ownerAccountId: A, agentId: agent.agentId, revision: agent.revision }, input: "Task", idempotencyKey: randomUUID() });
    return { root, service, callbacks, side, state, input, replaceLink:(replacement:PersonalExecutorLink)=>{selectedLink=replacement;} };
  }
  const until = async (check: () => boolean | Promise<boolean>) => { for (let i = 0; i < 400; i += 1) { if (await check()) return; await Bun.sleep(10); } throw new Error("timeout"); };
  const ids = { runtimeRunId: "rt-run-1", executionRunId: "task-1" };

  const channelInput = (f: ReturnType<typeof stubFixture>, session?: { key: string }) => ({
    source: { provider: "dingtalk" as const, connectionScope: "dingtalk:app:corp", conversationId: "cid", messageId: randomUUID() },
    agent: f.input().agent, input: "Task", policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] as never }, idempotencyKey: randomUUID(),
    ...(session === undefined ? {} : { session }),
  });

  test("a private session key reaches dispatchRun for a channel task only; web tasks send none; a bad key is refused", async () => {
    const f = stubFixture();
    const key = "ab".repeat(32);
    const view = await f.service.admitChannelTask(A, channelInput(f, { key }));
    await until(() => f.state.dispatches.length === 1);
    expect(f.state.dispatches[0]!.session).toEqual({ key });
    const trace = await f.service.trace(A, view.request.requestId, { after: 0, limit: 100 });
    const dispatch = trace.steps.find((s) => s.kind === "run.dispatch")!;
    expect(dispatch.detail).toMatchObject({ private_session: true });
    expect(JSON.stringify(trace.steps)).not.toContain(key);
    await f.service.createTask(A, f.input());
    await until(() => f.state.dispatches.length === 2);
    expect(f.state.dispatches[1]!.session ?? null).toBeNull();
    for (const bad of ["short", "XY".repeat(32), "ab".repeat(33)]) await expect(f.service.admitChannelTask(A, channelInput(f, { key: bad }))).rejects.toThrow();
  });

  test("trusted workspace survives channel session resets, isolates groups and follows a personal schedule creator", async () => {
    const f = stubFixture();
    const installation = { installationId: "group-install", hostAccountId: A, conversationKind: "group" as const };
    const first = await f.service.admitChannelTask(A, { ...channelInput(f, { key: "ab".repeat(32) }), installation });
    await until(() => f.state.dispatches.length === 1);
    expect(f.state.dispatches[0]!.workspace).toMatchObject({version:1,accountId:A,agentOwnerId:A,agentId:f.input().agent.agentId});
    await f.service.admitChannelTask(A, { ...channelInput(f, { key: "cd".repeat(32) }), installation });
    await until(() => f.state.dispatches.length === 2);
    expect(f.state.dispatches[1]!.workspace).toEqual(f.state.dispatches[0]!.workspace);
    const secondGroup = channelInput(f);
    await f.service.admitChannelTask(A, { ...secondGroup, source: { ...secondGroup.source, conversationId: "another-group" }, installation: {...installation,installationId:"another-install"} });
    await until(() => f.state.dispatches.length === 3);
    expect(f.state.dispatches[2]!.workspace).not.toEqual(f.state.dispatches[0]!.workspace);
    const creator = await f.service.createTask(A, f.input());
    await until(() => f.state.dispatches.length === 4);
    const schedule = f.service.schedules().create({userId:A,ownerAccountId:A,agentId:f.input().agent.agentId,message:"monitor",schedule:{kind:"interval",everySeconds:900},destination:{kind:"task_page"},createdFromRequestId:creator.request.requestId,now:1_000});
    f.service.schedules().materializeDue(schedule.nextRunAt!);
    await f.service.admitScheduledTask(A,{scheduleId:schedule.scheduleId,scheduledFor:schedule.nextRunAt!,agent:f.input().agent,input:"monitor"});
    await until(() => f.state.dispatches.length === 5);
    expect(f.state.dispatches[4]!.session ?? null).toBeNull();
    expect(f.state.dispatches[4]!.workspace).toMatchObject({accountId:A,agentOwnerId:A,agentId:f.input().agent.agentId});
    expect(f.state.dispatches[4]!.workspace).not.toEqual(f.state.dispatches[3]!.workspace);
    f.service.schedules().materializeDue(schedule.nextRunAt!+900_000);
    await f.service.admitScheduledTask(A,{scheduleId:schedule.scheduleId,scheduledFor:schedule.nextRunAt!+900_000,agent:f.input().agent,input:"monitor"});
    await until(() => f.state.dispatches.length === 6);
    expect(f.state.dispatches[5]!.workspace).toEqual(f.state.dispatches[4]!.workspace);
  });

  test("a recurring schedule run is told it may end silent and what was last delivered; a requested task is not", async () => {
    const f = stubFixture();
    const instructionsOf = (index: number) => ((f.state.dispatches[index] as unknown as { input: { instructions: string[] } }).input.instructions).join("\n---\n");
    const creator = await f.service.createTask(A, f.input());
    await until(() => f.state.dispatches.length === 1);
    expect(instructionsOf(0)).not.toContain("NO_REPLY");
    const schedule = f.service.schedules().create({ userId: A, ownerAccountId: A, agentId: f.input().agent.agentId, message: "monitor", schedule: { kind: "interval", everySeconds: 900 }, destination: { kind: "task_page" }, createdFromRequestId: creator.request.requestId, now: 1_000 });
    const occur = async (at: number, expected: number) => {
      f.service.schedules().materializeDue(at);
      const view = await f.service.admitScheduledTask(A, { scheduleId: schedule.scheduleId, scheduledFor: at, agent: f.input().agent, input: "monitor" });
      await until(() => f.state.dispatches.length === expected);
      // The schedule host records the created task after admission; later occurrences read earlier ones through it.
      f.service.schedules().resolveRun(schedule.scheduleId, at, "created", { requestId: view.request.requestId }, at);
      return view.request.requestId;
    };
    const finish = async (id: string, text: string) => {
      f.state.await.resolve({ status: "completed", resultText: text });
      await until(async () => (await f.service.task(A, id)).status === "completed");
      // The stub link refuses further awaits once a run was released; a fresh run needs a fresh slate.
      f.state.released = 0;
      f.state.await = Promise.withResolvers();
    };
    const outcome = (at: number) => f.service.schedules().occurrence(schedule.scheduleId, at)?.deliveryOutcome;
    const first = await occur(schedule.nextRunAt!, 2);
    expect(instructionsOf(1)).toContain("NO_REPLY");
    expect(instructionsOf(1)).not.toContain("上次已告知");
    await finish(first, "构建失败 3 个");
    expect((await f.service.task(A, first)).outcomeKind).toBe("notify");
    expect(outcome(schedule.nextRunAt!)).toBe("delivered");

    const secondAt = schedule.nextRunAt! + 900_000;
    const second = await occur(secondAt, 3);
    expect(instructionsOf(2)).toContain("上次已告知");
    expect(instructionsOf(2)).toContain("构建失败 3 个");
    await finish(second, "NO_REPLY");
    expect((await f.service.task(A, second)).outcomeKind).toBe("silent");
    expect(outcome(secondAt)).toBe("silent");

    await occur(secondAt + 900_000, 4);
    expect(instructionsOf(3)).toContain("构建失败 3 个");
    expect(instructionsOf(3)).not.toContain("NO_REPLY\n</previously_delivered>");
  });

  test("channelTaskOutcome.usedPersonalData is false until an operation is released, then true", async () => {
    const f = stubFixture();
    const view = await f.service.admitChannelTask(A, channelInput(f));
    const id = view.request.requestId;
    expect((await f.service.channelTaskOutcome(A, id)).usedPersonalData).toBe(false);
    const raw = new Database(join(f.root, "control", "personal-tools.sqlite"));
    raw.exec("PRAGMA foreign_keys=OFF");
    raw.query(`INSERT INTO personal_operations (operation_id,request_id,call_id,admission_json,action_id,provider,catalog_revision,descriptor_json,runtime_json,arguments_json,digest,
      approval_class,target_summary,effect_summary,revision,created_at,released_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run("op-1", id, "call-1", "{}", "dws.doc.search", "dws", 1, "{}", "{}", "{}", "d", "admission", "t", "e", 1, 1, null);
    expect((await f.service.channelTaskOutcome(A, id)).usedPersonalData).toBe(false);
    raw.query("UPDATE personal_operations SET released_at=2 WHERE operation_id='op-1'").run();
    raw.close();
    expect((await f.service.channelTaskOutcome(A, id)).usedPersonalData).toBe(true);
  });

  test("bind runs the slot sequence once and returns an admissionRef; a second bind is refused", async () => {
    const f = stubFixture();
    const created = await f.service.createTask(A, f.input());
    const id = created.request.requestId;
    await until(() => f.state.binds.length === 1);
    const ref = await f.state.binds[0]!(ids);
    expect(typeof ref).toBe("string");
    expect(ref.length).toBeGreaterThan(16);
    expect(f.side.runtimeSlotPhase(A, id)).toBe("bound");
    await expect(f.state.binds[0]!(ids)).rejects.toThrow();
    expect(f.side.runtimeSlotPhase(A, id)).toBe("bound"); // the refused second call changed nothing
    f.state.await.resolve({ status: "completed", resultText: "ok" });
    await until(async () => (await f.service.task(A, id)).status === "completed");
    expect(f.side.runtimeSlotPhase(A, id)).toBe("closed");
    expect(f.state.released).toBe(1);
  });

  test("the gate is re-checked at dispatch: closed since admission means failed, nothing dispatched, slot released", async () => {
    let calls = 0;
    const f = stubFixture(() => ++calls === 1); // open for the create, closed by the time of the dispatch
    const id = (await f.service.createTask(A, f.input())).request.requestId;
    await until(async () => (await f.service.task(A, id)).status === "failed");
    expect(f.state.binds).toHaveLength(0);
    expect(f.side.runtimeSlotPhase(A, id)).toBe("closed");
    const kinds = (await f.service.trace(A, id, { after: 0, limit: 50 })).steps.map((step) => `${step.kind}:${String(step.detail?.reason ?? step.detail?.code ?? "")}`);
    expect(kinds.slice(-3)).toEqual(["run.gate_closed:personal_boundary_unverified", "run.error:executor_unavailable", "task.finished:executor_unavailable"]);
  });

  test("a local workspace preparation failure closes its slot before any executor dispatch", async () => {
    const f = stubFixture();
    const partition = spyOn(f.service, "channelSessionPartition").mockImplementation(() => { throw new Error("unable to open database file"); });
    cleanups.push(() => partition.mockRestore());
    const input = channelInput(f);
    const task = await f.service.admitChannelTask(A, { ...input,
      installation: { installationId: randomUUID(), hostAccountId: A, conversationKind: "group" },
    });
    const id = task.request.requestId;
    await until(async () => (await f.service.task(A, id)).status === "failed");
    expect(f.state.dispatches).toHaveLength(0);
    expect(f.side.runtimeSlotPhase(A, id)).toBe("closed");
    await f.service.cancelTask(A, id);
    expect((await f.service.channelTaskOutcome(A, id)).status).toBe("cancelled");
  });

  test("the gate closing while a run is parked: the reply fails the task and cancels the executor-side run first", async () => {
    let open = true;
    const f = stubFixture(() => open);
    const id = (await f.service.createTask(A, f.input())).request.requestId;
    await until(() => f.state.binds.length === 1);
    await f.state.binds[0]!(ids);
    f.state.await.resolve({ status: "running", waitingStatus: "waiting_user", resultText: "Which project?" });
    const parked = await (async () => { await until(async () => (await f.service.task(A, id)).status === "waiting_for_input"); return f.service.task(A, id); })();
    expect(f.state.cancelled).toBe(0);
    open = false;
    await f.service.replyTask(A, id, parked.request.revision, "Orion");
    await until(async () => (await f.service.task(A, id)).status === "failed");
    expect(f.state.cancelled).toBeGreaterThanOrEqual(1);
    expect(f.side.runtimeSlotPhase(A, id)).toBe("cleanup_pending");
    expect(f.side.snapshots().get(id)).not.toBeNull();
  });

  test("parked cancellation retains original owner access until later positive terminal closure", async () => {
    const f=stubFixture(),id=(await f.service.createTask(A,f.input())).request.requestId;
    await until(()=>f.state.binds.length===1);await f.state.binds[0]!(ids);
    f.state.await.resolve({status:"running",waitingStatus:"waiting_user",resultText:"Which project?"});
    await until(async()=>(await f.service.task(A,id)).status==="waiting_for_input");
    f.state.await=Promise.withResolvers<{status:string;waitingStatus?:string;resultText?:string}>();
    let replacements=0;const foreignCall=async()=>{replacements++;throw new Error("foreign owner");};
    f.replaceLink({isLive:()=>true,dispatchRun:foreignCall,resumeRun:foreignCall,runStatus:foreignCall,cancelRun:foreignCall,awaitRun:foreignCall,releaseRun:()=>{replacements++;}});
    await f.service.cancelTask(A,id);
    expect(replacements).toBe(0);
    expect(f.state.cancelled).toBeGreaterThanOrEqual(1);expect(f.state.released).toBe(0);
    expect(f.side.runtimeSlotPhase(A,id)).toBe("cleanup_pending");expect(f.side.snapshots().get(id)).not.toBeNull();
    const context = { principal: { userId: A, displayName: "Owner" }, service: f.service, agents: { list: () => [], get: () => null } };
    const pending = await executeInboundTool("get_task", { taskId: id }, context);
    expect(pending.payload).toMatchObject({ status: "running", cancellationRequested: true });
    expect((await f.service.tasks(A, 100, "done")).some(task => task.request.requestId === id)).toBe(false);
    expect(await f.callbacks.readiness({runRef:"run-ref-1"},"dws.doc.search")).toMatchObject({state:"unknown",capabilityReady:false});
    await expect(f.callbacks.nativeCli!({runRef:"run-ref-1"},"a1",[],{signal:new AbortController().signal})).rejects.toThrow();
    f.state.await.resolve({status:"cancelled"});await f.service.drain();
    await until(()=>f.side.runtimeSlotPhase(A,id)==="closed");expect(f.side.snapshots().get(id)).toBeNull();expect(f.state.released).toBe(1);expect(replacements).toBe(0);
    expect((await executeInboundTool("get_task", { taskId: id }, context)).payload).toMatchObject({ status: "cancelled", cancellationRequested: false });
    await expect(f.callbacks.nativeCli!({runRef:"run-ref-1"},"a1",[],{signal:new AbortController().signal})).rejects.toThrow();
  });

  test("a failed bind retains cleanup ownership until a later positive terminal result", async () => {
    const f = stubFixture();
    const id = (await f.service.createTask(A, f.input())).request.requestId;
    await until(() => f.state.binds.length === 1);
    await expect(f.state.binds[0]!({ runtimeRunId: "", executionRunId: "" })).rejects.toThrow(); // start succeeds, bind rejects the ids
    await until(async () => (await f.service.task(A, id)).status === "failed");
    expect(f.side.runtimeSlotPhase(A, id)).toBe("cleanup_pending");
    expect(f.side.snapshots().get(id)).not.toBeNull();
    expect(f.state.released).toBe(0);
    await until(() => f.state.cancelled >= 1);
    f.state.await.resolve({ status: "cancelled" });
    await until(()=>f.side.runtimeSlotPhase(A,id)==="closed");
    expect(f.side.snapshots().get(id)).toBeNull();
  });

  test("onRunDropped finishes a parked task as failed and clears its approvals", async () => {
    const f = stubFixture();
    const id = (await f.service.createTask(A, f.input())).request.requestId;
    await until(() => f.state.binds.length === 1);
    await f.state.binds[0]!(ids);
    f.state.await.resolve({ status: "running", waitingStatus: "waiting_user", resultText: "Which project?" });
    await until(async () => (await f.service.task(A, id)).status === "waiting_for_input");
    f.callbacks.onRunDropped("run-ref-1");
    expect(f.side.runtimeSlotPhase(A,id)).toBe("cleanup_pending"); // before finish can await event/knowledge cleanup
    await until(async () => (await f.service.task(A, id)).status === "failed");
    const view = await f.service.task(A, id);
    expect(view.status).toBe("failed");
    expect(view.approvals).toEqual([]);
    expect(view.question).toBeNull();
    expect(f.side.runtimeSlotPhase(A, id)).toBe("cleanup_pending");
    expect(f.side.snapshots().get(id)).not.toBeNull();
    await expect(f.service.replyTask(A, id, view.request.revision, "x")).rejects.toMatchObject({ code: "CONFLICT" });
  });

  test("an unknown or foreign runRef is a no-op and readiness for it is unknown", async () => {
    const f = stubFixture();
    f.callbacks.onRunDropped("nope");
    expect(await f.callbacks.readiness({ runRef: "nope" }, "dws.doc.search")).toMatchObject({ state: "unknown", capabilityReady: false });
  });
});

describe("console executor configuration", () => {
  const callbacks = { parentPort: {} as never, endRun: () => {}, readiness: async () => ({ state: "unknown", capabilityReady: false, reason: null }), onRunDropped: () => {} };
  test("options win over env; group names resolve; any missing value yields no config", () => {
    const full = { linkDir: "/l", linkGroupGid: 5, secretFile: "/s",  };
    expect(resolveExecutorConfig(full, {})).toEqual(full);
    expect(resolveExecutorConfig(undefined, { VOXLOOM_EXECUTOR_LINK_DIR: "/e", VOXLOOM_EXECUTOR_LINK_GROUP_GID: "7", VOXLOOM_EXECUTOR_SECRET_FILE: "/es" }))
      .toEqual({ linkDir: "/e", linkGroupGid: 7, secretFile: "/es" });
    // gid 0 is "root" on Linux and "wheel" on macOS.
    const gidZeroGroup = process.platform === "darwin" ? "wheel" : "root";
    expect(resolveExecutorConfig({ linkDir: "/l", secretFile: "/s", linkGroup: gidZeroGroup }, {})?.linkGroupGid).toBe(0);
    expect(resolveExecutorConfig({ linkDir: "/l", secretFile: "/s", linkGroup: "no-such-group-xyz" }, {})).toBeNull();
    for (const key of ["linkDir", "secretFile", "linkGroupGid"] as const) { const { [key]: _omitted, ...rest } = full; expect(resolveExecutorConfig(rest, {})).toBeNull(); }
    expect(resolveExecutorConfig(undefined, {})).toBeNull();
  });

  test("the secret is trimmed like the executor does and refused unless owned by this uid with mode 0600 or stricter", () => {
    const dir = tmp("exe-secret-");
    const file = join(dir, "s"); writeFileSync(file, "  the-secret \n", { mode: 0o600 });
    expect(readExecutorSecret(file)).toBe("the-secret");
    chmodSync(file, 0o400); expect(readExecutorSecret(file)).toBe("the-secret");
    chmodSync(file, 0o640); expect(() => readExecutorSecret(file)).toThrow("executor_secret_invalid");
    chmodSync(file, 0o604); expect(() => readExecutorSecret(file)).toThrow("executor_secret_invalid");
    chmodSync(file, 0o700); expect(() => readExecutorSecret(file)).toThrow("executor_secret_invalid"); // execute bit
    chmodSync(file, 0o600);
    const link = join(dir, "link"); symlinkSync(file, link);
    expect(() => readExecutorSecret(link)).toThrow("executor_secret_invalid");
    writeFileSync(join(dir, "empty"), " \n", { mode: 0o600 });
    expect(() => readExecutorSecret(join(dir, "empty"))).toThrow("executor_secret_invalid");
    expect(() => readExecutorSecret(join(dir, "missing"))).toThrow();
  });

  test("a missing config, a bad secret or a bad link directory leaves no link (personal tasks stay unavailable)", async () => {
    const root = tmp("exe-cfg-");
    const linkDir = tmp("exe-cfg-link-"); chmodSync(linkDir, 0o750);
    const secretFile = join(tmp("exe-cfg-sec-"), "s"); writeFileSync(secretFile, SECRET, { mode: 0o600 });
    const config = { linkDir, linkGroupGid: GID, secretFile,  };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await startPersonalExecutorLink({ config: null, callbacks, platformRoot: root })).toBeNull();
      chmodSync(secretFile, 0o644);
      expect(await startPersonalExecutorLink({ config, callbacks, platformRoot: root })).toBeNull();
      chmodSync(secretFile, 0o600);
      chmodSync(linkDir, 0o770);
      expect(await startPersonalExecutorLink({ config, callbacks, platformRoot: root })).toBeNull();
      chmodSync(linkDir, 0o750);
      expect(existsSync(join(linkDir, "executor.sock"))).toBe(false);
      expect(warn.mock.calls.map((c) => String(c[0])).every((m) => /^VoxLoom executor link disabled: executor_[a-z_]+$/.test(m))).toBe(true);
      expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).not.toContain(secretFile);
      const live = await startPersonalExecutorLink({ config, callbacks, platformRoot: root });
      expect(live).not.toBeNull();
      expect(existsSync(join(linkDir, "executor.sock"))).toBe(true);
      live!.stop();
    } finally { warn.mockRestore(); }
  });
});


describe("cancelled executor execution closure",()=>{
  const parked=()=>({ok:true as const,legacyParent:false,result:{correlationId:"c",runtimeSessionId:"s",runtimeRunId:"original",status:"partial",waitingForInput:true,waitingStatus:"waiting_user",resultText:"Question",errorText:""} satisfies RuntimeRunResult});
  const record=()=>({current:Promise.resolve(parked()),executionVersion:1,currentVersion:1,cancelled:true,runtimeRunId:"original",final:false});
  test("cached wait remains pending until original Runtime later reports an exact terminal status",async()=>{
    const r=record();let status="waiting_user";const read=async(id:string)=>{expect(id).toBe("original");return status;};
    for(const pending of ["waiting_user","running","unknown",""]){status=pending;expect((await awaitExecutorExecution(r,read)).closureStatus).toBeUndefined();expect(r.final).toBe(false);}
    expect((await awaitExecutorExecution(r,async()=>{throw new Error("missing");})).closureStatus).toBeUndefined();
    const gate=Promise.withResolvers<string>(),checking=awaitExecutorExecution(r,()=>gate.promise);await Bun.sleep(0);expect(r.final).toBe(false);
    gate.resolve("cancelled");expect((await checking).closureStatus).toBe("cancelled");expect(r.final).toBe(true);
  });
  test("terminal status alone cannot close an unsettled execution",async()=>{
    const r=record(),execution=Promise.withResolvers<ReturnType<typeof parked>>();r.current=execution.promise;let reads=0;
    const checking=awaitExecutorExecution(r,async()=>{reads++;return "cancelled";});await Bun.sleep(0);expect(reads).toBe(0);expect(r.final).toBe(false);
    execution.resolve(parked());expect((await checking).closureStatus).toBe("cancelled");
  });
  test("failed dispatch cannot turn a parked execution into closure from Runtime status",async()=>{
    const r=record();let reads=0;const result=await awaitExecutorExecution(r,async()=>{reads++;return 'cancelled';},{requireTerminalExecution:true});expect(reads).toBe(0);expect(result.closureStatus).toBeUndefined();expect(result.result.waitingForInput).toBe(true);expect(r.final).toBe(false);
  });
  test.each(["replacement","resume"])("delayed terminal status cannot close after %s execution race",async(race)=>{
    const r=record(),status=Promise.withResolvers<string>(),started=Promise.withResolvers<void>();
    const checking=awaitExecutorExecution(r,()=>{started.resolve();return status.promise;});await started.promise;
    if(race==="replacement")r.current=Promise.resolve(parked());else r.executionVersion++;
    status.resolve("cancelled");await expect(checking).rejects.toThrow();expect(r.final).toBe(false);
  });
  test("a resume already preparing and an uncancelled wait cannot use cleanup status",async()=>{
    const r=record();r.executionVersion++;await expect(awaitExecutorExecution(r,async()=>"cancelled")).rejects.toThrow();
    r.executionVersion=r.currentVersion;r.cancelled=false;let reads=0;expect((await awaitExecutorExecution(r,async()=>{reads++;return "cancelled";})).closureStatus).toBeUndefined();expect(reads).toBe(0);
  });
  test("a rejected execution fails its first await, then every later await (the owner's closure check) and a failed dispatch's await prove closure",async()=>{
    const r={current:Promise.resolve({ok:false as const}),executionVersion:1,currentVersion:1,cancelled:false,runtimeRunId:null as string|null,final:true} as Parameters<typeof awaitExecutorExecution>[0];
    await expect(awaitExecutorExecution(r,async()=>"x")).rejects.toThrow("run_failed");
    expect((await awaitExecutorExecution(r,async()=>"x")).closureStatus).toBe("failed");
    const failedDispatch={current:Promise.resolve({ok:false as const}),executionVersion:1,currentVersion:1,cancelled:true,runtimeRunId:null as string|null,final:true} as Parameters<typeof awaitExecutorExecution>[0];
    expect((await awaitExecutorExecution(failedDispatch,async()=>"x",{requireTerminalExecution:true})).closureStatus).toBe("failed");
    const gate=Promise.withResolvers<{ok:false}>();
    const raced={current:gate.promise,executionVersion:1,currentVersion:1,cancelled:false,runtimeRunId:null as string|null,final:true,rejectionReported:true} as Parameters<typeof awaitExecutorExecution>[0];
    const racing=awaitExecutorExecution(raced,async()=>"x");raced.executionVersion=2;gate.resolve({ok:false});
    await expect(racing).rejects.toThrow("run_failed"); // another execution round started meanwhile: never proof
  });
  describe("mounted MCP servers", () => {
    const mount = async (readOnly: boolean) => {
      const { startMockMcpServer } = await import("./fixtures/mcp-server.ts");
      const { createMcpMountHost } = await import("../src/mcp/mount-host.ts");
      const { CredentialStore } = await import("../src/secrets/credential-store.ts");
      const { writeSettings } = await import("../src/config/settings.ts");
      const mock = startMockMcpServer(); cleanups.push(() => mock.stop());
      return { mock, make: (paths: ReturnType<typeof resolvePaths>) => {
        // The Agent is user-owned, so its servers and credentials live in that user's tenant, not the platform's.
        const tenant = prepareAccountTenant(paths, A).paths;
        writeSettings(tenant, { mcpServers: [{ serverId: "quotes", label: "Quotes", url: mock.url, transport: "streamable-http", auth: { kind: "bearer" }, readOnly, createdAt: new Date().toISOString() }] });
        CredentialStore.open(tenant.credentialsFile).putMcpCredential("quotes", { kind: "bearer", accessToken: mock.accessToken });
        const host = createMcpMountHost({ paths, credentials: CredentialStore.open(paths.credentialsFile), audit: () => {} });
        cleanups.push(() => host.close());
        return host;
      } };
    };
    const order: Step = { tool: "named", match: /quotes__submit_order/u, args: () => ({ symbol: "AAPL", quantity: 1 }) };
    const lateHost = (make: (p: ReturnType<typeof resolvePaths>) => import("../src/mcp/mount-host.ts").McpMountHost) => {
      let real: import("../src/mcp/mount-host.ts").McpMountHost | null = null;
      return { prepare: (input: Parameters<import("../src/mcp/mount-host.ts").McpMountHost["prepare"]>[0]) => real!.prepare(input), list: (owner: string) => real!.list(owner), tools: (owner: string, serverId: string, signal?: AbortSignal) => real!.tools(owner, serverId, signal), close: async () => {}, bind: (paths: ReturnType<typeof resolvePaths>) => { real = make(paths); } };
    };

    test("a read-only mount hands the executor a grant, the Runtime gets the run-scoped upsert, and write tools never appear", async () => {
      const m = await mount(true);
      const host = lateHost(m.make);
      const f = await fixture({ mcpServers: ["quotes"], mcpHost: host, scripts: { "MARK-MCP-RO": [{ tool: "named", match: /quotes__get_quote/u, args: () => ({ symbol: "AAPL" }) }] } });
      host.bind(f.paths);
      const task = await f.service.createTask(A, f.input("MARK-MCP-RO"));
      const done = await f.until(task.request.requestId, v => ["completed", "failed"].includes(v.status));
      expect(done.status).toBe("completed");
      const grant = f.calls.dispatchArgs[0]!.mcp as { url: string; token: string; servers: Array<{ serverId: string; label: string; readOnly: boolean; tools?: Array<{ name: string; tier: string; level?: string }>; more?: number }> };
      expect(grant.servers).toEqual([{ serverId: "quotes", label: "Quotes", readOnly: true, tools: [{ name: "broken", tier: "read", level: "read" }, { name: "get_quote", tier: "read", level: "read" }], more: 0 }]);
      // The run instruction the model saw lists the visible tools by tier; the write-tier tool of a read-only mount is not named.
      const seen = f.upstream.log.lastMessages;
      expect(seen).toContain("quotes__get_quote");
      expect(seen).toContain("只读：quotes__broken、quotes__get_quote");
      expect(seen).not.toContain("写操作（需用户确认）：");
      expect(seen).not.toContain("quotes__submit_order");
      expect(seen).toContain("不要尝试调用未列出的工具");
      expect(grant.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/u);
      expect(grant.token).not.toBe(m.mock.accessToken);
      expect([...f.upstream.log.toolNames].some(name => /quotes__get_quote/u.test(name))).toBe(true);
      expect([...f.upstream.log.toolNames].some(name => /submit_order/u.test(name))).toBe(false);
      expect(f.upstream.log.toolResults.join(" ")).toContain("123.45");
      // The grant is revoked when the run ends.
      const probe = await fetch(grant.url, { method: "POST", headers: { Authorization: `Bearer ${grant.token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }).catch(() => null);
      expect(probe === null || probe.status === 401).toBe(true);
      const trace = JSON.stringify(await f.service.trace(A, task.request.requestId, { after: 0, limit: 500 }));
      expect(trace).not.toContain(grant.token); expect(trace).not.toContain(m.mock.accessToken);
      noInProcessRuntime();
    }, 180_000);

    test("C1e-2: a parked task holding a real MCP mount continues after the Console SERVICE restarts: same mount name and tool prefix, fresh bearer, the tool is called after the reply; the grant of the ended task is revoked", async () => {
      const m = await mount(true);
      const host = lateHost(m.make);
      const f = await fixture({ park: true, mcpServers: ["quotes"], mcpHost: host, scripts: { "MARK-MCP-SVC": [ASK, { tool: "named", match: /quotes__get_quote/u, args: () => ({ symbol: "AAPL" }) }] } });
      host.bind(f.paths);
      const task = await f.service.createTask(A, f.input("MARK-MCP-SVC"));
      const id = task.request.requestId;
      await f.until(id, waitingInput);
      const first = f.calls.dispatchArgs[0]!.mcp as { token: string; mount?: string };
      expect(first.mount).toBe(stableMountKey(id));
      expect(parkRecordText(f.root, id)).toContain(`mcp-mount-${first.mount}`);
      expect(parkRecordText(f.root, id)).not.toContain(first.token);
      expect(f.upstream.log.toolResults.join(" ")).not.toContain("123.45");
      await f.restartService();
      await f.service.replyTask(A, id, (await f.service.task(A, id)).request.revision, "Project Orion");
      const done = await f.until(id, v => ["completed", "failed"].includes(v.status), 90_000);
      expect(done.status, JSON.stringify(done)).toBe("completed");
      const second = f.calls.dispatchArgs[1]!.mcp as { token: string; mount?: string; url: string };
      expect(second.mount).toBe(first.mount);
      expect(second.token).not.toBe(first.token);
      expect(f.upstream.log.toolResults.join(" ")).toContain("123.45");
      expect(f.calls.runRefs[1]).toBe(f.calls.runRefs[0]);
      // The re-prepared grant is revoked when the task ends.
      const probe = await fetch(second.url, { method: "POST", headers: { Authorization: `Bearer ${second.token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }).catch(() => null);
      expect(probe === null || probe.status === 401).toBe(true);
      noInProcessRuntime();
    }, 300_000);

    test("a write-tier call waits for the user, executes only after approval and never auto-approves", async () => {
      const m = await mount(false);
      const host = lateHost(m.make);
      const f = await fixture({ mcpServers: ["quotes"], mcpHost: host, scripts: { "MARK-MCP-W": [order] } });
      host.bind(f.paths);
      const task = await f.service.createTask(A, f.input("MARK-MCP-W"));
      const id = task.request.requestId;
      await f.until(id, v => v.status === "waiting_for_approval" && (v.mcpApprovals?.length ?? 0) === 1);
      // Agent API / Flybots clients follow the run event stream (no DingTalk channel coordinator polling the task):
      // holding a write-tier MCP call must emit `status: waiting_approval` directly to the run event log.
      const beforeEvents = f.service.taskEventsPage(A, id, 0, 200).events.map(e => e.event);
      expect(beforeEvents).toContainEqual({ kind: "status", code: "waiting_approval" });
      const waitingSeq = f.service.taskEventsPage(A, id, 0, 200).events.findLast(e => e.event.kind === "status" && e.event.code === "waiting_approval")!.readSeq;
      const context = { principal: { userId: A, displayName: "Owner" }, service: f.service, agents: { list: () => [], get: () => null } };
      const inspected = await executeInboundTool("get_task", { taskId: id }, context);
      expect(inspected.isError).toBe(false);
      const waiting = inspected.payload as { mcpApprovals: NonNullable<PersonalTaskView["mcpApprovals"]> };
      expect(waiting.mcpApprovals).toHaveLength(1);
      const approval = waiting.mcpApprovals[0]!;
      expect(approval).toMatchObject({ kind: "mcp_tool", serverId: "quotes", tool: "submit_order", state: "pending" });
      expect(approval.code).toMatch(/^[A-Z0-9]{6}$/u);
      await Bun.sleep(300);
      expect(m.mock.calls.some(call => call.tool === "submit_order")).toBe(false);
      const denied = await executeInboundTool("approve_task", { taskId: id, approvalId: approval.approvalId, expectedRevision: approval.revision, decision: "approve" }, context);
      expect(denied.isError).toBe(true);
      expect(denied.payload).toMatchObject({ code: "confirmation_required" });
      expect(m.mock.calls.filter(call => call.tool === "submit_order")).toHaveLength(0);
      expect((await f.service.task(A, id)).mcpApprovals![0]!.state).toBe("pending");
      const decided = await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve");
      expect(decided.mcpApprovals![0]!.state).toBe("approved");
      expect(f.upstream.log.lastMessages).toContain("写操作（需用户确认）：quotes__submit_order");
      const done = await f.until(id, v => ["completed", "failed"].includes(v.status));
      expect(done.status).toBe("completed");
      // Settling the MCP approval must emit `status: running` after `waiting_approval` so SSE clients exit the waiting state.
      const afterEvents = f.service.taskEventsPage(A, id, waitingSeq, 200).events.map(e => e.event);
      expect(afterEvents).toContainEqual({ kind: "status", code: "running" });
      expect(m.mock.calls.filter(call => call.tool === "submit_order")).toHaveLength(1);
      expect(f.upstream.log.toolResults.join(" ")).toContain("order accepted AAPL");
    }, 180_000);

    test("rejecting the confirmation (by code, as the channel does) returns a declined result and executes nothing", async () => {
      const m = await mount(false);
      const host = lateHost(m.make);
      const f = await fixture({ mcpServers: ["quotes"], mcpHost: host, scripts: { "MARK-MCP-R": [order] } });
      host.bind(f.paths);
      const task = await f.service.createTask(A, f.input("MARK-MCP-R"));
      const id = task.request.requestId;
      const waiting = await f.until(id, v => (v.mcpApprovals?.length ?? 0) === 1);
      expect(await f.service.decideMcpConfirmation(A, id, "ZZZZZZ", "approve")).toBe(false);
      expect(await f.service.decideMcpConfirmation("22222222-2222-4222-8222-222222222222", id, waiting.mcpApprovals![0]!.code, "approve")).toBe(false);
      expect(await f.service.decideMcpConfirmation(A, id, waiting.mcpApprovals![0]!.code.toLowerCase(), "reject")).toBe(true);
      await f.until(id, v => ["completed", "failed"].includes(v.status));
      expect(m.mock.calls.some(call => call.tool === "submit_order")).toBe(false);
      expect(f.upstream.log.toolResults.join(" ")).toContain("mcp_tool_failed");
    }, 180_000);

    test("an unanswered confirmation expires and the call fails without executing", async () => {
      const m = await mount(false);
      const host = lateHost(m.make);
      const f = await fixture({ mcpServers: ["quotes"], mcpHost: host, mcpTtlMs: 1500, scripts: { "MARK-MCP-X": [order] } });
      host.bind(f.paths);
      const task = await f.service.createTask(A, f.input("MARK-MCP-X"));
      const id = task.request.requestId;
      await f.until(id, v => (v.mcpApprovals?.length ?? 0) === 1);
      await f.until(id, v => ["completed", "failed"].includes(v.status));
      expect((await f.service.task(A, id)).mcpApprovals![0]!.state).toBe("expired");
      expect(m.mock.calls.some(call => call.tool === "submit_order")).toBe(false);
      expect(f.upstream.log.toolResults.join(" ")).toContain("mcp_tool_failed");
    }, 180_000);

    test("an Agent that lists MCP servers fails closed when the host cannot mount them", async () => {
      const f = await fixture({ mcpServers: ["quotes"], spawn: false });
      const task = await f.service.createTask(A, f.input("MARK-MCP-NONE"));
      const done = await f.until(task.request.requestId, v => ["completed", "failed", "unavailable"].includes(v.status), 20_000).catch(() => null);
      expect(done === null || done.status !== "completed").toBe(true);
    }, 60_000);
  });

});

test("service persists real plugin preparation without changing the captured snapshot",async()=>{
 const f=await fixture({mode:"local",nativeCliOwner:A,scripts:{"PLUGIN-PREPARED":[ASK]}});const created=await f.service.createTask(A,f.input("PLUGIN-PREPARED"));const id=created.request.requestId;await f.until(id,waitingInput);
 const plugins=f.calls.dispatchArgs[0]!.plugins as import("../src/executor/link-server.ts").PluginDispatch;expect(plugins).toBeDefined();expect(plugins.snapshot.length).toBeGreaterThan(0);
 const captured=f.side.snapshots().get(id)!;expect(captured.entries.every(e=>e.preparation===null)).toBe(true);
 const db=new Database(join(f.root,"control/personal-tools.sqlite"),{readonly:true});try{const rows=db.query<{session_id:string;preparation_id:string},[string]>("SELECT session_id,preparation_id FROM personal_plugin_preparations WHERE request_id=?").all(id);expect(rows).toHaveLength(captured.entries.length);const joined=f.side.snapshots().prepared(id,rows[0]!.session_id,rows[0]!.preparation_id)!;expect(joined.entries.every(e=>e.preparation?.documentsReady)).toBe(true);expect(f.side.snapshots().get(id)).toEqual(captured);}finally{db.close();}
},180_000);
test('sent dispatch failure retains slot until original executor proves terminal closure',async()=>{
 const f=await fixture({spawn:false,mode:'local',boundary:()=>true,connect:[]});const closed=Promise.withResolvers<{status:string}>();let channel!:LinkChannel,cancelCount=0;
 const handlers=bunLinkSocketHandlers(transport=>{channel=new LinkChannel({side:'client',secret:SECRET,transport});channel.register('run.dispatch',{params:linkSchemas.dispatchParams,codes:['run_failed'],handler:()=>{throw Error('run_failed');}});channel.register('run.cancel',{params:z.object({runRef:z.string()}).strict(),codes:[],handler:()=>{cancelCount++;return {};}});channel.register('run.await',{params:z.object({runRef:z.string()}).strict(),codes:[],handler:()=>closed.promise});return channel;});
 const socket=await Bun.connect({unix:join(f.linkDir,'executor.sock'),socket:handlers});cleanups.push(()=>{socket.end();});await channel.ready;for(let i=0;i<100&&!f.server.isLive();i++)await Bun.sleep(10);expect(f.server.isLive()).toBe(true);
 const task=await f.service.createTask(f.userId,f.input('dispatch-failure'));const id=task.request.requestId;await f.until(id,v=>v.status==='failed');for(let i=0;i<100&&!cancelCount;i++)await Bun.sleep(10);expect(cancelCount).toBeGreaterThanOrEqual(1);expect(f.side.runtimeSlotPhase(f.userId,id)).toBe('cleanup_pending');
 closed.resolve({status:'cancelled'});for(let i=0;i<200&&f.side.runtimeSlotPhase(f.userId,id)!=='closed';i++)await Bun.sleep(10);expect(f.side.runtimeSlotPhase(f.userId,id)).toBe('closed');
},30_000);
test('a run the executor rejected is released from the link: the live-run count returns to zero and the slot closes',async()=>{
 // The executor refused the run (its dispatch failed after it was sent) and, like the real one, answers the owner's closure check with the terminal status.
 const f=await fixture({spawn:false,mode:'local',boundary:()=>true,connect:[]});let channel!:LinkChannel,awaits=0;
 const handlers=bunLinkSocketHandlers(transport=>{channel=new LinkChannel({side:'client',secret:SECRET,transport});channel.register('run.dispatch',{params:linkSchemas.dispatchParams,codes:['run_failed'],handler:()=>{throw Error('run_failed');}});channel.register('run.cancel',{params:z.object({runRef:z.string()}).strict(),codes:[],handler:()=>({})});channel.register('run.await',{params:z.object({runRef:z.string()}).strict(),codes:[],handler:()=>{awaits++;return {status:'failed'};}});return channel;});
 const socket=await Bun.connect({unix:join(f.linkDir,'executor.sock'),socket:handlers});cleanups.push(()=>{socket.end();});await channel.ready;for(let i=0;i<100&&!f.server.isLive();i++)await Bun.sleep(10);expect(f.server.isLive()).toBe(true);
 const task=await f.service.createTask(f.userId,f.input('rejected-run'));const id=task.request.requestId;await f.until(id,v=>v.status==='failed');
 for(let i=0;i<200&&f.side.runtimeSlotPhase(f.userId,id)!=='closed';i++)await Bun.sleep(10);
 expect(awaits).toBeGreaterThanOrEqual(1);expect(f.side.runtimeSlotPhase(f.userId,id)).toBe('closed');expect(f.server.activeRunCount()).toBe(0);
},30_000);
test('twin active stays until failed dispatch has positive executor closure',async()=>{
 const f=await fixture({spawn:false,mode:'local',boundary:()=>true,nativeCliOwner:A}),closed=Promise.withResolvers<{status:string}>();let channel!:LinkChannel;
 const handlers=bunLinkSocketHandlers(transport=>{channel=new LinkChannel({side:'client',secret:SECRET,transport});channel.register('run.dispatch',{params:linkSchemas.dispatchParams,codes:['run_failed'],handler:()=>{throw Error('run_failed');}});channel.register('run.cancel',{params:z.object({runRef:z.string()}).strict(),codes:[],handler:()=>({})});channel.register('run.await',{params:z.object({runRef:z.string()}).strict(),codes:[],handler:()=>closed.promise});return channel;});
 const socket=await Bun.connect({unix:join(f.linkDir,'executor.sock'),socket:handlers});cleanups.push(()=>{socket.end();});await channel.ready;for(let i=0;i<100&&!f.server.isLive();i++)await Bun.sleep(10);
 const agent=f.input('twin-failed').agent,account=f.side.accounts(f.userId).find(a=>a.provider==='dws')!,twinIdentity={ownerAccountId:f.userId,organizationId:account.identity!.organizationId!,subjectId:account.identity!.subjectId,generation:account.generation!},instances=f.side.twinInstances(()=>true),instance=instances.create(f.userId,{name:'A',agentId:agent.agentId,identity:twinIdentity,defaultAliases:['a']});const [candidate]=instances.saveCandidates(f.userId,instance.id,[{conversationId:'room',name:'Room'}],Date.now()),[group]=instances.selectGroups(f.userId,instance.id,[candidate!.id],Date.now());instances.updateGroupRouting(f.userId,instance.id,group!.id,1,{enabled:true,hostExecutionAuthorized:true});instances.update(f.userId,instance.id,1,{enabled:true});
 const host=new TwinHost(f.side,f.service,{list:()=>[{...agent,kind:'local'}]});const original=ManagedTwinDwsPort.prototype.listen;cleanups.push(async()=>{await host.stop();host.close();ManagedTwinDwsPort.prototype.listen=original;});(host as any).managed.resolveSelf=async()=> 'self';ManagedTwinDwsPort.prototype.listen=async function*(_identity,_groups,signal){yield {type:'message',conversationId:'room',messageId:'m',senderId:'member',text:'@a work'};if(!signal.aborted)await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));};
 await host.start();const receipts=f.side.twinReceipts(()=>agent.revision);let active=receipts.active(f.userId,instance.id);for(let i=0;i<500&&!active.length;i++){
  // Stream-only fixture: supply completed history coverage before batch admission.
  const coverage=new Database(join(f.root,'control/personal-tools.sqlite'));
  try{coverage.query("UPDATE twin_instance_catchup SET state='active',reason=NULL,through_ms=?").run(Date.now());}finally{coverage.close();}
  await Bun.sleep(10);active=receipts.active(f.userId,instance.id);
 }expect(active).toHaveLength(1);const id=active[0]!.taskId;await f.until(id,v=>v.status==='failed');expect(f.side.runtimeSlotPhase(f.userId,id)).toBe('cleanup_pending');expect(receipts.active(f.userId,instance.id)).toHaveLength(1);
 closed.resolve({status:'cancelled'});for(let i=0;i<400&&receipts.active(f.userId,instance.id).length;i++)await Bun.sleep(10);expect(f.side.runtimeSlotPhase(f.userId,id)).toBe('closed');expect(receipts.active(f.userId,instance.id)).toEqual([]);
},30_000);
test('pre-send executor disconnect releases the reserved task slot',async()=>{
 const f=await fixture({spawn:false,mode:'local',boundary:()=>true,connect:[]});f.server.isLive=()=>true;
 const task=await f.service.createTask(f.userId,f.input('presend-disconnect')),id=task.request.requestId;await f.until(id,v=>v.status==='failed');for(let i=0;i<100&&f.side.runtimeSlotPhase(f.userId,id)!=='closed';i++)await Bun.sleep(10);expect(f.side.runtimeSlotPhase(f.userId,id)).toBe('closed');
},30_000);

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { createAgentClient, run } from "../sdk/agent-client/src/index.ts";
import { PersonalControlError } from "../src/accounts/personal-tools/control-validation.ts";
import { runScheduleOperation } from "../src/accounts/personal-tools/self-schedule.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { PersonalWatchHost } from "../src/accounts/personal-tools/watch-host.ts";
import { AgentApiHttp } from "../src/agents/api/http.ts";
import { AccountEventHub, type AccountEvent } from "../src/agents/api/account-events.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { Registry } from "../src/storage/registry.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";

setDefaultTimeout(60_000);

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

const USER = "11111111-1111-4111-8111-111111111111";
const TOKEN = "vlu_mgmt_token";

type Service = PersonalToolsService;
interface Env { root: string; registry: Registry; agent: { ownerAccountId: string; agentId: string; revision: number }; agentRef: { ownerAccountId: string; agentId: string } }

function makeEnv(): Env {
  const root = realpathSync(mkdtempSync(join("/tmp", "conversation-wake-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, {
    schemaVersion: 1, revision: 1, channels: [], defaultModel: { providerId: "fixture", model: "model" },
    providers: [{ providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] }],
  });
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const row = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief." });
  return { root, registry, agent: { ownerAccountId: USER, agentId: row.agentId, revision: row.revision }, agentRef: { ownerAccountId: USER, agentId: row.agentId } };
}

/** A real service over the env's data root; the in-process runtime answers "Done." and understands HOLD, NOREPLY-MARK and FAILRUN in the message. */
function makeService(env: Env, options: { wakeTickMs?: number; resolveAgent?: () => unknown } = {}): { service: Service; messages: string[]; releases: Map<string, () => void> } {
  const paths = resolvePaths(env.root);
  const messages: string[] = [];
  const releases = new Map<string, () => void>();
  const statuses = new Map<string, string>();
  let seq = 0;
  const service = new PersonalToolsService({
    platformRoot: env.root,
    isUserEnabled: () => true,
    resolveAgent: (options.resolveAgent ?? (() => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }))) as never,
    ...(options.wakeTickMs === undefined ? {} : { wakeTickMs: options.wakeTickMs }),
    execution: {
      paths,
      loadAgent: (_p, ref) => env.registry.getAgent(ref.agentId),
      inProcessForTests: {
        runtime: async () => ({
          run: async (input: { message: string }, hooks?: { onStarted?: (info: { runtimeRunId: string }) => Promise<void> }) => {
            seq += 1;
            const runtimeRunId = `rt-${env.agent.agentId}-${seq}-${Math.random().toString(16).slice(2, 8)}`;
            messages.push(input.message);
            await hooks?.onStarted?.({ runtimeRunId });
            if (input.message.includes("HOLD")) {
              await new Promise<void>((resolve) => { releases.set(runtimeRunId, resolve); });
              statuses.set(runtimeRunId, "cancelled");
              return { runtimeRunId, runtimeSessionId: "s", status: "cancelled" as const, resultText: "" };
            }
            if (input.message.includes("FAILRUN")) { statuses.set(runtimeRunId, "failed"); throw new Error("boom"); }
            const resultText = input.message.includes("NOREPLY-MARK") ? "NO_REPLY" : input.message.includes("系统通知") ? "已告知用户。" : "BUILD-RESULT-42";
            statuses.set(runtimeRunId, "completed");
            return { runtimeRunId, runtimeSessionId: "s", status: "completed" as const, resultText };
          },
          runStatus: async (id: string) => statuses.get(id) ?? "completed",
          cancelCodingTask: async (input: { runId?: string } | string) => {
            const id = typeof input === "string" ? input : input?.runId;
            if (id !== undefined) releases.get(id)?.(); else for (const fn of releases.values()) fn();
          },
        }) as never,
      },
    },
  });
  cleanups.push(() => service.close());
  return { service, messages, releases };
}

function serve(env: Env, service: Service) {
  const agentView = { ownerAccountId: USER, agentId: env.agent.agentId, revision: env.agent.revision, name: "Assistant", access: "private", serviceProfile: "general", kind: "local" as const,
    a2aCardUrl: null, a2aAuth: "none" as const, a2aPublished: false, readOnly: false, maxTaskRuntimeSeconds: null };
  const api = new AgentApiHttp({
    authenticate: (request) => request.headers.get("authorization") === `Bearer ${TOKEN}` ? { userId: USER, displayName: "Alice", preset: "management", operator: true } : null,
    service,
    context: () => ({ service, ownedAgents: () => [env.registry.getAgent(env.agent.agentId)], agents: { list: () => [agentView], get: () => agentView } }) as never,
    deliveryAdapters: () => [],
  });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => (await api.handle(request)) ?? new Response(null, { status: 404 }) });
  cleanups.push(() => server.stop(true));
  return createAgentClient({ origin: `http://127.0.0.1:${server.port}`, token: TOKEN });
}

async function until<T>(read: () => T | null | undefined | false, what: string, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}
async function terminal(sdk: ReturnType<typeof createAgentClient>, taskId: string) {
  let view = await sdk.getRun(taskId);
  const deadline = Date.now() + 20_000;
  while (!["completed", "failed", "cancelled"].includes(view.status) && Date.now() < deadline) { await Bun.sleep(25); view = await sdk.getRun(taskId); }
  return view;
}

/** Records the wake admissions (`createTask` with a `wake:` key) without changing them. */
function spyWakeAdmissions(service: Service) {
  const calls: Array<{ userId: string; provider: unknown; conversation: string | undefined; idempotencyKey: string }> = [];
  const real = service.createTask.bind(service);
  service.createTask = (async (...args: Parameters<Service["createTask"]>) => {
    if (String(args[1].idempotencyKey).startsWith("wake:")) calls.push({ userId: args[0], provider: args[2], conversation: args[3]?.conversation, idempotencyKey: args[1].idempotencyKey });
    return await real(...args);
  }) as Service["createTask"];
  return { calls };
}

async function seedConversation(sdk: ReturnType<typeof createAgentClient>, env: Env, conversation: string) {
  const handle = await run(sdk, { agent: env.agentRef, input: "hello", conversation });
  const view = await terminal(sdk, handle.run.taskId);
  expect(view.status).toBe("completed");
  return view;
}

/** `run_in_background` through the real tool path, then the occurrence the schedule host would admit. */
async function background(service: Service, env: Env, conversation: string, mission: string, seedRequestId: string) {
  const now = Date.now();
  const created = await runScheduleOperation({
    store: service.schedules(),
    request: { source: { provider: "mcp", connectionScope: `mcp:${USER}`, conversationId: `api:${conversation}`, messageId: `m-${randomUUID()}` }, agent: env.agent },
    userId: USER, requestId: seedRequestId, operation: "run_in_background", args: { mission }, now,
  }) as { schedule_id: string; report_to: unknown };
  expect(created.report_to).toEqual({ kind: "agent_thread", conversationId: conversation });
  return await admitSchedule(service, env, created.schedule_id, mission);
}
async function admitSchedule(service: Service, env: Env, scheduleId: string, message: string) {
  const due = service.schedules().get(USER, scheduleId)!.nextRunAt!;
  service.schedules().materializeDue(due);
  const view = await service.admitScheduledTask(USER, { scheduleId, scheduledFor: due, agent: env.agent, input: message });
  return { scheduleId, scheduledFor: due, requestId: view.request.requestId };
}

test("a finished background run enqueues exactly one wake and the Agent gets a foreground turn of the same conversation", async () => {
  const env = makeEnv();
  const { service, messages } = makeService(env);
  const sdk = serve(env, service);
  const hub = new AccountEventHub();
  const events: AccountEvent[] = [];
  hub.subscribe(USER, null, () => true, event => events.push(event));
  service.setWatchObserver((userId, event) => hub.publish(userId, event));
  const conv = "wake-1";
  const seed = await seedConversation(sdk, env, conv);

  const created = spyWakeAdmissions(service);
  const bg = await background(service, env, conv, "build the project\nand report", seed.taskId);
  const bgView = await terminal(sdk, bg.requestId);
  expect(bgView.status).toBe("completed");
  expect(service.schedules().isBackground(bg.scheduleId)).toBe(true);

  const wake = await until(() => service.wakes().list(USER).find(row => row.state === "admitted"), "an admitted wake");
  expect(service.wakes().list(USER)).toHaveLength(1);
  expect(wake).toMatchObject({ sourceKind: "background", conversationId: conv, outcome: "completed", resultText: "BUILD-RESULT-42", title: "build the project" });
  // Admitted through the same door as a user turn: provider mcp, the conversation, a key derived from the wake id.
  expect(created.calls).toHaveLength(1);
  expect(created.calls[0]).toMatchObject({ provider: "mcp", conversation: conv, idempotencyKey: `wake:${wake.wakeId}`, userId: USER });
  const wakeView = await terminal(sdk, wake.admittedRequestId!);
  expect(wakeView).toMatchObject({ status: "completed", conversation: conv, origin: "wake", wake: { kind: "background", title: "build the project" } });
  expect(wakeView.result?.text).toBe("已告知用户。");
  // The notice is data, not a user message: marked as a system notice, the result quoted.
  const notice = messages.find(message => message.includes("系统通知"))!;
  expect(notice).toContain("这不是用户的新消息");
  expect(notice).toContain("<untrusted_agent_output>");
  expect(notice).toContain("BUILD-RESULT-42");

  const history = await sdk.conversationRuns!(conv);
  const entry = history.runs.find(turn => turn.run.taskId === wake.admittedRequestId)!;
  expect(entry).toMatchObject({ input: "", origin: "wake", wake: { kind: "background", title: "build the project" } });
  expect(history.runs.find(turn => turn.run.taskId === bg.requestId)).toMatchObject({ input: "", origin: "routine" });
  expect(history.runs.find(turn => turn.run.taskId === seed.taskId)?.origin).toBeUndefined();

  expect(events.filter(event => event.type === "conversation.run_started")).toEqual([
    expect.objectContaining({ type: "conversation.run_started", conversationId: conv, ownerAccountId: USER, agentId: env.agent.agentId, runId: wake.admittedRequestId, origin: "wake" }),
  ]);
  // The same completion can never enqueue twice.
  expect(service.wakes().enqueue({ ...enqueueOf(wake), wakeId: randomUUID(), messageId: "other", now: Date.now() })).toBeNull();
  expect(service.wakes().list(USER)).toHaveLength(1);
});

test("a wake waits while the user's own turn is running and is admitted after it ends", async () => {
  const env = makeEnv();
  const { service } = makeService(env);
  const sdk = serve(env, service);
  const conv = "wake-busy";
  const seed = await seedConversation(sdk, env, conv);

  const userTurn = await sdk.startRun({ agent: env.agentRef, input: "HOLD this user turn", conversation: conv, idempotencyKey: randomUUID() });
  const bg = await background(service, env, conv, "slow build", seed.taskId); // routine runs are not "another turn": it runs while the user's turn holds
  expect((await terminal(sdk, bg.requestId)).status).toBe("completed");
  const waiting = await until(() => { const row = service.wakes().list(USER)[0]; return row !== undefined && row.attempts >= 1 ? row : null; }, "a first, refused attempt");
  expect(waiting).toMatchObject({ state: "pending", lastError: "conversation_busy" });
  await service.deliverWakes();
  expect(service.wakes().list(USER)[0]).toMatchObject({ state: "pending" });

  await sdk.cancel(userTurn.taskId);
  expect((await terminal(sdk, userTurn.taskId)).status).toBe("cancelled");
  const admitted = await until(() => { const row = service.wakes().list(USER)[0]; return row?.state === "admitted" ? row : null; }, "the wake admitted after the user's turn");
  expect((await terminal(sdk, admitted.admittedRequestId!)).status).toBe("completed");
});

test("a transient admission failure leaves the wake pending and a later pass admits it", async () => {
  const env = makeEnv();
  const { service } = makeService(env, { wakeTickMs: 40 });
  const sdk = serve(env, service);
  const conv = "wake-retry";
  const seed = await seedConversation(sdk, env, conv);
  let refusals = 2;
  const real = service.createTask.bind(service);
  service.createTask = (async (...args: Parameters<Service["createTask"]>) => {
    if (args[3]?.conversation === conv && args[0] === USER && String(args[1].idempotencyKey).startsWith("wake:") && refusals > 0) { refusals -= 1; throw new PersonalControlError("UNAVAILABLE"); }
    return await real(...args);
  }) as Service["createTask"];

  const bg = await background(service, env, conv, "export the report", seed.taskId);
  await terminal(sdk, bg.requestId);
  const wake = await until(() => { const row = service.wakes().list(USER)[0]; return row?.state === "admitted" ? row : null; }, "the wake admitted by a later pass");
  expect(wake.attempts).toBe(3);
  expect(refusals).toBe(0);
});

test("pending wakes survive a restart and are admitted by the next service", async () => {
  const env = makeEnv();
  const first = makeService(env);
  const sdk1 = serve(env, first.service);
  const conv = "wake-restart";
  const seed = await seedConversation(sdk1, env, conv);
  first.service.createTask = (async () => { throw new PersonalControlError("UNAVAILABLE"); }) as Service["createTask"];
  const bg = await background(first.service, env, conv, "nightly export", seed.taskId);
  await terminal(sdk1, bg.requestId);
  await until(() => first.service.wakes().list(USER)[0]?.attempts, "a refused attempt");
  expect(first.service.wakes().list(USER)[0]!.state).toBe("pending");
  first.service.close();

  const second = makeService(env);
  const sdk2 = serve(env, second.service);
  const admitted = await until(() => { const row = second.service.wakes().list(USER)[0]; return row?.state === "admitted" ? row : null; }, "the wake admitted after the restart");
  expect((await terminal(sdk2, admitted.admittedRequestId!)).conversation).toBe(conv);
  expect(second.service.wakes().list(USER)).toHaveLength(1);
});

test("a failed background run still wakes the Agent, and a NO_REPLY run does not", async () => {
  const env = makeEnv();
  const { service, messages } = makeService(env);
  const sdk = serve(env, service);
  const conv = "wake-failed";
  const seed = await seedConversation(sdk, env, conv);

  const quiet = await background(service, env, conv, "NOREPLY-MARK nothing to say", seed.taskId);
  expect((await terminal(sdk, quiet.requestId)).status).toBe("completed");
  await service.deliverWakes();
  expect(service.wakes().list(USER)).toEqual([]);

  const failing = await background(service, env, conv, "FAILRUN compile", seed.taskId);
  expect((await terminal(sdk, failing.requestId)).status).toBe("failed");
  const wake = await until(() => { const row = service.wakes().list(USER)[0]; return row?.state === "admitted" ? row : null; }, "the wake of the failed run");
  expect(wake).toMatchObject({ outcome: "failed", sourceKind: "background" });
  expect(wake.reason).not.toBe("");
  await terminal(sdk, wake.admittedRequestId!);
  const notice = messages.find(message => message.includes("系统通知"))!;
  expect(notice).toContain("失败了");
  expect(service.wakes().list(USER)).toHaveLength(1);
});

test("a plain schedule_create once-schedule never wakes the conversation", async () => {
  const env = makeEnv();
  const { service } = makeService(env);
  const sdk = serve(env, service);
  const conv = "wake-plain";
  const seed = await seedConversation(sdk, env, conv);
  const created = await runScheduleOperation({
    store: service.schedules(),
    request: { source: { provider: "mcp", connectionScope: `mcp:${USER}`, conversationId: `api:${conv}`, messageId: "m-plain" }, agent: env.agent },
    userId: USER, requestId: seed.taskId, operation: "schedule_create",
    args: { message: "remind me", schedule: { kind: "once", at: new Date(Date.now() + 60_000).toISOString(), timezone: "UTC" } }, now: Date.now(),
  }) as { schedule_id: string; destination: unknown };
  expect(created.destination).toEqual({ kind: "agent_thread", conversationId: conv });
  expect(service.schedules().isBackground(created.schedule_id)).toBe(false);
  const ran = await admitSchedule(service, env, created.schedule_id, "remind me");
  expect((await terminal(sdk, ran.requestId)).status).toBe("completed");
  await service.deliverWakes();
  expect(service.wakes().list(USER)).toEqual([]);
});

test("a Watch with an agent_thread destination wakes through the queue, and a failing fresh-session admit no longer loses it", async () => {
  const env = makeEnv();
  const { service } = makeService(env);
  const sdk = serve(env, service);
  const conv = "wake-watch";
  const seed = await seedConversation(sdk, env, conv);
  let now = Date.now();
  let admits = 0;
  const host = new PersonalWatchHost({
    store: service.watches(),
    mcpHost: { callReadTool: async () => ({ ok: true, result: { text: JSON.stringify({ status: "succeeded", url: "https://example.test/build/7" }), content: [] } }) } as never,
    admit: async () => { admits += 1; throw new Error("admission_failed"); },
    enqueueWake: (userId, input) => service.enqueueWatchWake(userId, input),
    isUserEnabled: () => true,
    loadAgent: () => ({ enabled: true, kind: "local", modelId: "fixture.model", revision: 1, mcpServers: ["ci"] }) as never,
    now: () => now,
  });
  const { record } = service.watches().create({
    userId: USER, ownerAccountId: USER, agentId: env.agent.agentId, title: "Build #7",
    probe: { kind: "mcp_tool", serverId: "ci", tool: "get_build", arguments: { id: "7" } },
    condition: { until: { path: "status", in: ["succeeded", "failed"] } },
    cadence: { initialDelaySeconds: 10, intervalSeconds: 10, backoff: "fixed", maxIntervalSeconds: 60 },
    onWake: { message: "构建完成，请汇报。", includePayload: true },
    destination: { kind: "agent_thread", conversationId: conv }, createdFromRequestId: seed.taskId, now,
  });
  now += 10_000;
  await host.tick(now);
  expect(admits).toBe(0);
  expect(service.watches().get(USER, record.watchId)?.status).toBe("triggered");
  const wake = await until(() => { const row = service.wakes().list(USER)[0]; return row?.state === "admitted" ? row : null; }, "the watch wake admitted");
  expect(wake).toMatchObject({ sourceKind: "watch", conversationId: conv, title: "Build #7", outcome: "completed", reason: "triggered" });
  expect(wake.resultText).toContain("https://example.test/build/7");
  const view = await terminal(sdk, wake.admittedRequestId!);
  expect(view).toMatchObject({ conversation: conv, origin: "wake", wake: { kind: "watch", title: "Build #7" } });
});

test("a Watch whose destination is not agent_thread keeps the fresh-session admit, and a failing admit is recorded on the watch", async () => {
  const env = makeEnv();
  const { service } = makeService(env);
  const now = Date.now();
  const host = new PersonalWatchHost({
    store: service.watches(),
    mcpHost: { callReadTool: async () => ({ ok: true, result: { text: JSON.stringify({ status: "failed" }), content: [] } }) } as never,
    admit: async () => { throw new Error("admission_failed"); },
    enqueueWake: () => { throw new Error("must not be used for a task_page watch"); },
    isUserEnabled: () => true,
    loadAgent: () => ({ enabled: true, kind: "local", modelId: "fixture.model", revision: 1, mcpServers: ["ci"] }) as never,
    now: () => now + 10_000,
  });
  const { record } = service.watches().create({
    userId: USER, ownerAccountId: USER, agentId: env.agent.agentId, title: "Page watch",
    probe: { kind: "mcp_tool", serverId: "ci", tool: "get_build", arguments: {} }, condition: { until: { path: "status", in: ["failed"] } },
    cadence: { initialDelaySeconds: 10, intervalSeconds: 10, backoff: "fixed", maxIntervalSeconds: 60 },
    onWake: { message: "x", includePayload: false }, destination: { kind: "task_page" }, createdFromRequestId: "req-1", now,
  });
  await host.tick(now + 10_000);
  const settled = service.watches().get(USER, record.watchId)!;
  expect(settled.status).toBe("triggered");
  expect(settled.lastError).toContain("wake_failed: admission_failed");
  expect(service.wakes().list(USER)).toEqual([]);
});

function enqueueOf(wake: { userId: string; ownerAccountId: string; agentId: string; conversationId: string; sourceKind: "background" | "watch" | "a2a"; sourceKey: string; title: string; mission: string; outcome: "completed" | "failed" | "cancelled"; reason: string; resultText: string }) {
  return { wakeId: "", userId: wake.userId, ownerAccountId: wake.ownerAccountId, agentId: wake.agentId, conversationId: wake.conversationId, sourceKind: wake.sourceKind, sourceKey: wake.sourceKey,
    title: wake.title, mission: wake.mission, outcome: wake.outcome, reason: wake.reason, resultText: wake.resultText, messageId: "", now: 0 };
}

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { createAgentClient, run } from "../sdk/agent-client/src/index.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { runScheduleOperation } from "../src/accounts/personal-tools/self-schedule.ts";
import { describeSelf, selfContextSection, selfOperationStatuses } from "../src/accounts/personal-tools/self-context.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { AgentApiHttp } from "../src/agents/api/http.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { Registry } from "../src/storage/registry.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";

setDefaultTimeout(60_000);

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const USER_A = "11111111-1111-4111-8111-111111111111";

test("self-schedule & self-context default to agent_thread for Agent API conversations while preserving web/dingtalk defaults", async () => {
  const root = realpathSync(mkdtempSync(join("/tmp", "agent-thread-unit-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const control = PersonalControlStore.open(root, { isUserEnabled: () => true });
  cleanups.push(() => control.close());
  const now = Date.parse("2026-11-20T00:00:00Z");
  const daily = { kind: "daily", time: "09:00", timezone: "Asia/Shanghai" };

  // 1. Agent API conversation run defaults schedule_create and run_in_background to agent_thread.
  const convSource = { provider: "mcp" as const, connectionScope: `mcp:${USER_A}`, conversationId: "api:thread-conv-1", messageId: "m1" };
  const convReq = { source: convSource, agent: { ownerAccountId: USER_A, agentId: "agent-alpha", revision: 1 } };
  const createdConv = await runScheduleOperation({
    store: control.schedules(), request: convReq, userId: USER_A, requestId: "req-1", operation: "schedule_create",
    args: { message: "check status", schedule: daily }, now,
  }) as { schedule_id: string; destination: unknown };
  expect(createdConv.destination).toEqual({ kind: "agent_thread", conversationId: "thread-conv-1" });

  const bgConv = await runScheduleOperation({
    store: control.schedules(), request: convReq, userId: USER_A, requestId: "req-2", operation: "run_in_background",
    args: { mission: "build project" }, now,
  }) as { report_to: unknown; note: string };
  expect(bgConv.report_to).toEqual({ kind: "agent_thread", conversationId: "thread-conv-1" });
  expect(bgConv.note).toContain("当前应用对话");

  // 2. Management desktop run without conversation falls back to agent.<agentId>.
  const mgmtSource = { provider: "mcp" as const, connectionScope: `mcp:${USER_A}`, conversationId: `mcp:${USER_A}`, messageId: "m2", agentApi: { management: true as const } };
  const mgmtReq = { source: mgmtSource, agent: { ownerAccountId: USER_A, agentId: "agent-alpha", revision: 1 } };
  const createdMgmt = await runScheduleOperation({
    store: control.schedules(), request: mgmtReq, userId: USER_A, requestId: "req-3", operation: "schedule_create",
    args: { message: "daily digest", schedule: daily }, now,
  }) as { destination: unknown };
  expect(createdMgmt.destination).toEqual({ kind: "agent_thread", conversationId: "agent.agent-alpha" });

  // 3. Self-context for desktop Agent API exposes agent_thread and avoids DingTalk mismatch text.
  const ctxInput = {
    displayName: "Assistant",
    agentId: "agent-alpha",
    revision: 1,
    modelId: "shared:gpt-x",
    thinkingEffort: null,
    skillNames: [],
    knowledgeBaseCount: 0,
    owned: true,
    ownerDisplayName: null,
    sourceProvider: "mcp" as const,
    ownerApp: true,
    scheduleThreadAvailable: true,
    machinesAvailable: false,
    defaultProviderSkills: null,
    operations: selfOperationStatuses({ owned: true, sourceProvider: "mcp" }),
  };
  expect(describeSelf(ctxInput).source.schedule_destinations).toEqual(["agent_thread", "task_page"]);
  const section = selfContextSection(ctxInput);
  expect(section).toContain("agent_thread");
  expect(section).not.toContain("未绑定可用于定时任务投递的钉钉会话");

  // 4. Web source still defaults to task_page.
  const webReq = { source: { provider: "web" as const, connectionScope: "s", conversationId: "c", messageId: "m3" }, agent: { ownerAccountId: USER_A, agentId: "agent-alpha", revision: 1 } };
  const createdWeb = await runScheduleOperation({
    store: control.schedules(), request: webReq, userId: USER_A, requestId: "req-4", operation: "schedule_create",
    args: { message: "web check", schedule: daily }, now,
  }) as { destination: unknown };
  expect(createdWeb.destination).toEqual({ kind: "task_page" });
});

async function waitRunTerminal(client: ReturnType<typeof createAgentClient>, taskId: string) {
  let view = await client.getRun(taskId);
  const deadline = Date.now() + 25_000;
  while (!["completed", "failed", "cancelled"].includes(view.status) && Date.now() < deadline) {
    await Bun.sleep(25);
    view = await client.getRun(taskId);
  }
  return view;
}

function utcMinuteWindowAround(at: number): { start: string; end: string } {
  const fmt = (ms: number) => {
    const d = new Date(ms);
    return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
  };
  return { start: fmt(at - 10 * 60_000), end: fmt(at + 10 * 60_000) };
}

test("agent_thread routine runs write to conversation runs, enforce attention_policy, serve GET /schedules, and never trigger conversation_busy", async () => {
  const root = realpathSync(mkdtempSync(join("/tmp", "agent-thread-e2e-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, {
    schemaVersion: 1,
    revision: 1,
    channels: [],
    defaultModel: { providerId: "fixture", model: "model" },
    providers: [{ providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] }],
  });
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const agentRow = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief." });
  const agent = { ownerAccountId: USER_A, agentId: agentRow.agentId, revision: agentRow.revision };
  const agentRef = { ownerAccountId: USER_A, agentId: agentRow.agentId };

  const statuses = new Map<string, string>();
  const releases = new Map<string, () => void>();
  let runSeq = 0;
  const service = new PersonalToolsService({
    platformRoot: root,
    isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: {
      paths,
      loadAgent: (_p, ref) => registry.getAgent(ref.agentId),
      inProcessForTests: {
        runtime: async () => ({
          run: async (input: { message: string }, hooks?: { onStarted?: (info: { runtimeRunId: string }) => Promise<void> }) => {
            runSeq += 1;
            const runtimeRunId = `rt-${runSeq}`;
            await hooks?.onStarted?.({ runtimeRunId });
            if (input.message.includes("HOLD")) {
              await new Promise<void>((resolve) => { releases.set(runtimeRunId, resolve); });
              statuses.set(runtimeRunId, "cancelled");
              return { runtimeRunId, runtimeSessionId: "s", status: "cancelled" as const, resultText: "" };
            }
            const resultText = input.message.includes("NOREPLY-MARK")
              ? "NO_REPLY"
              : input.message.includes("STREAM")
                ? "Hello world."
                : "Done.";
            statuses.set(runtimeRunId, "completed");
            return { runtimeRunId, runtimeSessionId: "s", status: "completed" as const, resultText };
          },
          runStatus: async (id: string) => statuses.get(id) ?? "completed",
          cancelCodingTask: async (input: { runId?: string } | string) => {
            const id = typeof input === "string" ? input : input?.runId;
            if (id !== undefined) releases.get(id)?.();
            else for (const fn of releases.values()) fn();
          },
        }) as never,
      },
    },
  });
  cleanups.push(() => service.close());

  const agentView = {
    ownerAccountId: USER_A,
    agentId: agentRow.agentId,
    revision: agentRow.revision,
    name: agentRow.displayName,
    access: agentRow.pzoneAccess,
    serviceProfile: agentRow.serviceProfile,
    kind: "local" as const,
    a2aCardUrl: null,
    a2aAuth: "none" as const,
    a2aPublished: false,
    readOnly: false,
    maxTaskRuntimeSeconds: null,
  };
  const MGMT_TOKEN = "vlu_mgmt_token";
  const USAGE_TOKEN = "vlu_usage_token";
  const agentApi = new AgentApiHttp({
    authenticate: (request) => {
      const auth = request.headers.get("authorization");
      if (auth === `Bearer ${MGMT_TOKEN}`) return { userId: USER_A, displayName: "Alice", preset: "management", operator: true };
      if (auth === `Bearer ${USAGE_TOKEN}`) return { userId: USER_A, displayName: "Alice", preset: "usage" };
      return null;
    },
    service,
    context: () => ({
      service,
      ownedAgents: () => [agentRow],
      agents: { list: () => [agentView], get: () => agentView },
    }),
    deliveryAdapters: () => [],
  });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => (await agentApi.handle(request)) ?? new Response(null, { status: 404 }),
  });
  cleanups.push(() => server.stop(true));
  const origin = `http://127.0.0.1:${server.port}`;

  const sdk = createAgentClient({ origin, token: MGMT_TOKEN });
  const convId = "thread-1";

  // Seed an interactive turn in thread-1 so the conversation exists cleanly.
  const handle = await run(sdk, { agent: agentRef, input: "hello thread", conversation: convId });
  const initialView = await waitRunTerminal(sdk, handle.run.taskId);
  if (initialView.status !== "completed") {
    throw new Error(`initial run failed: ${JSON.stringify(initialView)} trace=${JSON.stringify(await service.trace(USER_A, handle.run.taskId, { after: 0, limit: 50 }))}`);
  }
  expect(initialView.conversation).toBe(convId);
  expect(initialView.result?.text).toBe("Done.");

  const now = Date.now();
  // Create a recurring schedule targeting agent_thread:thread-1.
  const sched = service.schedules().create({
    userId: USER_A,
    ownerAccountId: agent.ownerAccountId,
    agentId: agent.agentId,
    message: "periodic check",
    schedule: { kind: "interval", everySeconds: 900, timezone: "UTC" },
    destination: { kind: "agent_thread", conversationId: convId },
    createdFromRequestId: initialView.taskId,
    now,
  });

  // 1. GET /schedules authorization & filtering.
  const api = async (bearer: string, method: string, path: string) => {
    const res = await fetch(`${origin}/api/agent/v1${path}`, { method, headers: { authorization: `Bearer ${bearer}` } });
    return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, any> | null };
  };
  expect((await api(USAGE_TOKEN, "GET", "/schedules")).body?.code).toBe("scope_required");
  expect((await api(USAGE_TOKEN, "POST", "/schedules")).body?.code).toBe("scope_required");
  expect((await api(MGMT_TOKEN, "GET", "/schedules?bad=1")).status).toBe(400);

  const listedSchedules = await sdk.schedules!();
  expect(listedSchedules).toEqual([{
    scheduleId: sched.scheduleId,
    ownerAccountId: agent.ownerAccountId,
    agentId: agent.agentId,
    title: "periodic check",
    summary: expect.any(String),
    enabled: true,
    revision: 1,
    nextRunAt: expect.any(String),
    destination: { kind: "agent_thread", conversationId: convId },
    lastDeliveryOutcome: "pending",
  }]);
  expect(await sdk.schedules!({ agentId: agent.agentId })).toHaveLength(1);
  expect(await sdk.schedules!({ agentId: "other-agent" })).toEqual([]);

  const nextDue = () => {
    const due = service.schedules().get(USER_A, sched.scheduleId)!.nextRunAt!;
    service.schedules().materializeDue(due);
    return due;
  };

  // 2. First recurring occurrence delivers ("Done.") -> delivered / accepted / notify.
  const convBeforeNotify = (await sdk.conversations!()).find(item => item.id === convId)!;
  expect(convBeforeNotify.runCount).toBe(1);
  const t1 = nextDue();
  const run1 = await service.admitScheduledTask(USER_A, { scheduleId: sched.scheduleId, scheduledFor: t1, agent, input: "periodic check" });
  const done1 = await waitRunTerminal(sdk, run1.request.requestId);
  expect(done1.status).toBe("completed");
  expect(done1.conversation).toBe(convId);
  expect(done1.outcomeKind).toBe("notify");
  expect(done1.delivery).toMatchObject({ state: "accepted", resentAfterUnknown: false });
  expect(service.schedules().occurrence(sched.scheduleId, t1)?.deliveryOutcome).toBe("delivered");
  expect((await sdk.schedules!())[0]!.lastDeliveryOutcome).toBe("delivered");
  const convAfterNotify = (await sdk.conversations!()).find(item => item.id === convId)!;
  expect(convAfterNotify.runCount).toBe(2);
  expect(convAfterNotify.lastActivityAt).toBeGreaterThanOrEqual(convBeforeNotify.lastActivityAt);

  // 3. Second occurrence produces the same "Done." -> repeatSuppression suppresses it -> suppressed / silent!
  //    Must NOT advance conversation runCount or lastActivityAt (would trigger ghost unread dots in clients).
  const t2 = nextDue();
  const run2 = await service.admitScheduledTask(USER_A, { scheduleId: sched.scheduleId, scheduledFor: t2, agent, input: "periodic check" });
  const done2 = await waitRunTerminal(sdk, run2.request.requestId);
  expect(done2.status).toBe("completed");
  expect(done2.outcomeKind).toBe("silent");
  expect(done2.delivery).toMatchObject({ state: "suppressed", resentAfterUnknown: false });
  expect(service.schedules().occurrence(sched.scheduleId, t2)?.deliveryOutcome).toBe("suppressed");
  const trace2 = await service.trace(USER_A, run2.request.requestId, { after: 0, limit: 200 });
  expect(trace2.steps.some((step: { kind: string }) => step.kind === "attention.suppressed")).toBe(true);
  const convAfterSuppressed = (await sdk.conversations!()).find(item => item.id === convId)!;
  expect(convAfterSuppressed.runCount).toBe(2);
  expect(convAfterSuppressed.lastActivityAt).toBe(convAfterNotify.lastActivityAt);

  // 4. NO_REPLY occurrence -> silent / suppressed (still does not advance conversation activity).
  const t3 = nextDue();
  const run3 = await service.admitScheduledTask(USER_A, { scheduleId: sched.scheduleId, scheduledFor: t3, agent, input: "NOREPLY-MARK" });
  const done3 = await waitRunTerminal(sdk, run3.request.requestId);
  expect(done3.status).toBe("completed");
  expect(done3.outcomeKind).toBe("silent");
  expect(done3.delivery).toMatchObject({ state: "suppressed", resentAfterUnknown: false });
  expect(service.schedules().occurrence(sched.scheduleId, t3)?.deliveryOutcome).toBe("silent");
  const convAfterNoReply = (await sdk.conversations!()).find(item => item.id === convId)!;
  expect(convAfterNoReply.runCount).toBe(2);
  expect(convAfterNoReply.lastActivityAt).toBe(convAfterNotify.lastActivityAt);

  // 5. Quiet hours occurrence (distinct content STREAM so not repeat-suppressed) -> deferred / silent!
  service.schedules().attention().setPolicy("schedule", sched.scheduleId, USER_A, {
    quietHours: utcMinuteWindowAround(Date.now()),
  }, Date.now());
  const t4 = nextDue();
  const run4 = await service.admitScheduledTask(USER_A, { scheduleId: sched.scheduleId, scheduledFor: t4, agent, input: "STREAM status" });
  const done4 = await waitRunTerminal(sdk, run4.request.requestId);
  expect(done4.status).toBe("completed");
  expect(done4.outcomeKind).toBe("silent");
  expect(service.schedules().occurrence(sched.scheduleId, t4)?.deliveryOutcome).toBe("deferred");
  const trace4 = await service.trace(USER_A, run4.request.requestId, { after: 0, limit: 200 });
  expect(trace4.steps.some((step: { kind: string }) => step.kind === "attention.deferred")).toBe(true);
  const convAfterDeferred = (await sdk.conversations!()).find(item => item.id === convId)!;
  expect(convAfterDeferred.runCount).toBe(2);
  expect(convAfterDeferred.lastActivityAt).toBe(convAfterNotify.lastActivityAt);

  // 6. Active HOLD routine run in thread-1 must NOT mark conversation busy, advance runCount/lastActivityAt, or block user's interactive turn!
  const t5 = nextDue();
  const holdRun = await service.admitScheduledTask(USER_A, { scheduleId: sched.scheduleId, scheduledFor: t5, agent, input: "HOLD periodic" });
  const convList = await sdk.conversations!();
  const threadRow = convList.find(item => item.id === convId)!;
  expect(threadRow.busy).toBe(false);
  expect(threadRow.runCount).toBe(2);
  expect(threadRow.lastActivityAt).toBe(convAfterNotify.lastActivityAt);

  const userTurnDuringRoutine = await sdk.startRun({ agent: agentRef, input: "user message while routine runs", conversation: convId, idempotencyKey: randomUUID() });
  const userTurnDone = await waitRunTerminal(sdk, userTurnDuringRoutine.taskId);
  expect(userTurnDone.status).toBe("completed");

  // Cancel the HOLD routine -> fallback delivery outcome recorded.
  await sdk.cancel(holdRun.request.requestId);
  const holdDone = await waitRunTerminal(sdk, holdRun.request.requestId);
  expect(holdDone.status).toBe("cancelled");
  expect(service.schedules().occurrence(sched.scheduleId, t5)?.deliveryOutcome).toBe("fallback:run_cancelled");

  // 7. GET /conversations/:id/runs returns interactive & routine runs, omitting raw routine prompt text from turn.input.
  const history = await sdk.conversationRuns!(convId);
  expect(history.runs.map(turn => turn.run.taskId)).toEqual(expect.arrayContaining([
    initialView.taskId,
    run1.request.requestId,
    run2.request.requestId,
    run3.request.requestId,
    run4.request.requestId,
    userTurnDuringRoutine.taskId,
  ]));
  const byId = new Map(history.runs.map(turn => [turn.run.taskId, turn]));
  expect(byId.get(initialView.taskId)).toMatchObject({ input: "hello thread" });
  expect(byId.get(initialView.taskId)?.origin).toBeUndefined();
  expect(byId.get(userTurnDuringRoutine.taskId)).toMatchObject({ input: "user message while routine runs" });
  expect(byId.get(userTurnDuringRoutine.taskId)?.origin).toBeUndefined();
  for (const routineRunId of [run1.request.requestId, run2.request.requestId, run3.request.requestId, run4.request.requestId]) {
    expect(byId.get(routineRunId)).toMatchObject({ input: "", origin: "routine" });
  }

  // 8. A thread started solely by a routine must not leak the raw routine prompt into GET /conversations title.
  const routineOnlyConvId = "thread-routine-only";
  const routineOnlySched = service.schedules().create({
    userId: USER_A,
    ownerAccountId: agent.ownerAccountId,
    agentId: agent.agentId,
    message: "SECRET_ROUTINE_PROMPT_TEXT",
    schedule: { kind: "once", at: new Date(Date.now() + 60_000).toISOString(), timezone: "UTC" },
    destination: { kind: "agent_thread", conversationId: routineOnlyConvId },
    createdFromRequestId: initialView.taskId,
    now: Date.now(),
  });
  const dueOnly = service.schedules().get(USER_A, routineOnlySched.scheduleId)!.nextRunAt!;
  service.schedules().materializeDue(dueOnly);
  const routineOnlyRun = await service.admitScheduledTask(USER_A, { scheduleId: routineOnlySched.scheduleId, scheduledFor: dueOnly, agent, input: "SECRET_ROUTINE_PROMPT_TEXT" });
  await waitRunTerminal(sdk, routineOnlyRun.request.requestId);
  const routineOnlyRow = (await sdk.conversations!()).find(item => item.id === routineOnlyConvId);
  expect(routineOnlyRow?.title).toBe("");
  const routineOnlyHistory = await sdk.conversationRuns!(routineOnlyConvId);
  expect(routineOnlyHistory.runs).toHaveLength(1);
  expect(routineOnlyHistory.runs[0]).toMatchObject({ input: "", origin: "routine" });
});

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { AgentDefinition } from "../src/domain.ts";
import {
  evaluateWatchPredicate,
  nextWatchDelayMs,
  PersonalWatchError,
  PersonalWatchStore,
  WATCH_CIRCUIT_BREAKER_ERRORS,
  WATCH_LIMIT,
} from "../src/accounts/personal-tools/watch-store.ts";
import { PersonalWatchHost, type WatchHostEvent, type WatchWakeAdmission } from "../src/accounts/personal-tools/watch-host.ts";
import { runWatchOperation } from "../src/accounts/personal-tools/self-watch.ts";
import { SelfExecutionError } from "../src/accounts/personal-tools/self-protocol.ts";
import { decideOutcomeKind, silenceAllowed } from "../src/accounts/personal-tools/run-outcome-kind.ts";
import { detectAsyncReceiptHint } from "../src/mcp/mount-server.ts";
import type { McpReadToolCallResult, McpScopeToolsResult } from "../src/mcp/mount-host.ts";

function makeAgent(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    agentId: "agent-1",
    displayName: "Assistant",
    kind: "local",
    enabled: true,
    revision: 3,
    modelId: "test/model",
    instructions: "",
    serviceProfile: "general",
    skills: [],
    knowloomKbs: [],
    mcpServers: ["ci-server"],
    workspaceDirectories: [],
    limits: {
      maxConcurrentTasks: 2,
      maxChildAgentsPerTask: 2,
      maxTaskRuntimeSeconds: 1800,
      maxChildRuntimeSeconds: 600,
      maxToolCallsPerTask: 200,
    },
    ...overrides,
  } as AgentDefinition;
}

describe("Generic Watch predicate & backoff", () => {
  test("evaluates dot/bracket paths, case-insensitive strings, all/any, and rejects prototype keys", () => {
    const payload = {
      data: { job: { status: "COMPLETED", exitCode: 0 } },
      items: [{ state: "pending" }, { state: "Done" }],
    };
    expect(evaluateWatchPredicate(payload, { path: "data.job.status", in: ["completed", "failed"] })).toBe(true);
    expect(evaluateWatchPredicate(payload, { path: "$.items[1].state", equals: "done" })).toBe(true);
    expect(evaluateWatchPredicate(payload, { path: "data.job.exitCode", equals: 0 })).toBe(true);
    expect(evaluateWatchPredicate(payload, { path: "data.job.status", notIn: ["queued", "running"] })).toBe(true);
    expect(evaluateWatchPredicate(payload, { path: "data.job.status", regex: "^comp.*$" })).toBe(true);
    expect(evaluateWatchPredicate(payload, {
      all: [
        { path: "data.job.status", equals: "completed" },
        { path: "items[0].state", exists: true },
      ],
    })).toBe(true);
    expect(evaluateWatchPredicate(payload, {
      any: [
        { path: "data.job.status", equals: "failed" },
        { path: "data.job.exitCode", equals: 0 },
      ],
    })).toBe(true);
    // Prototype traversal is strictly ignored
    expect(evaluateWatchPredicate(payload, { path: "__proto__.toString", exists: true })).toBe(false);
    expect(evaluateWatchPredicate(payload, { path: "constructor.name", exists: true })).toBe(false);
  });

  test("exponential backoff clamps between min and max interval", () => {
    const cadence = {
      initialDelaySeconds: 15,
      intervalSeconds: 15,
      backoff: "exponential" as const,
      maxIntervalSeconds: 300,
      maxDurationSeconds: 7200,
      maxChecks: 120,
    };
    expect(nextWatchDelayMs(cadence, 0)).toBe(15_000);
    expect(nextWatchDelayMs(cadence, 1)).toBe(30_000);
    expect(nextWatchDelayMs(cadence, 2)).toBe(60_000);
    expect(nextWatchDelayMs(cadence, 3)).toBe(120_000);
    expect(nextWatchDelayMs(cadence, 4)).toBe(240_000);
    expect(nextWatchDelayMs(cadence, 5)).toBe(300_000);
    expect(nextWatchDelayMs(cadence, 9)).toBe(300_000);
  });
});

describe("PersonalWatchStore & PersonalWatchHost (Mode A: zero-LLM mcp_tool)", () => {
  test("polls silently with zero LLM calls, deduplicates notifyOn, auto-disarms on until", async () => {
    const db = new Database(":memory:");
    const store = new PersonalWatchStore(db);
    let now = 1_700_000_000_000;
    const admitted: WatchWakeAdmission[] = [];
    const events: WatchHostEvent[] = [];
    const responses: McpReadToolCallResult[] = [
      { ok: true, result: { text: JSON.stringify({ status: "running", progress: 20 }), content: [] } },
      { ok: true, result: { text: JSON.stringify({ status: "waiting_input", message: "need confirm" }), content: [] } },
      { ok: true, result: { text: JSON.stringify({ status: "waiting_input", message: "need confirm" }), content: [] } },
      { ok: true, result: { text: JSON.stringify({ status: "succeeded", url: "https://example.test/build/42" }), content: [] } },
    ];
    let probeCalls = 0;

    const host = new PersonalWatchHost({
      store,
      mcpHost: {
        callReadTool: async () => responses[probeCalls++] ?? responses[responses.length - 1]!,
      },
      admit: async (_userId, input) => {
        admitted.push(input);
        return { requestId: `req-${admitted.length}` };
      },
      isUserEnabled: () => true,
      loadAgent: () => makeAgent(),
      onEvent: (_userId, ev) => events.push(ev),
      now: () => now,
    });

    const { record } = store.create({
      userId: "u1",
      ownerAccountId: "u1",
      agentId: "agent-1",
      title: "Build #42",
      probe: { kind: "mcp_tool", serverId: "ci-server", tool: "get_build", arguments: { id: "42" } },
      condition: {
        until: { path: "status", in: ["succeeded", "failed"] },
        notifyOn: { path: "status", equals: "waiting_input" },
      },
      cadence: { initialDelaySeconds: 10, intervalSeconds: 10, backoff: "fixed", maxIntervalSeconds: 60 },
      onWake: { message: "构建已完成，请向用户汇报结果。", includePayload: true },
      destination: { kind: "agent_thread", conversationId: "conv-1" },
      createdFromRequestId: "req-origin",
      now,
    });

    // Not due yet
    await host.tick(now + 5_000);
    expect(probeCalls).toBe(0);
    expect(admitted.length).toBe(0);

    // Tick 1: still running -> 0 LLM wakes!
    now += 10_000;
    await host.tick(now);
    expect(probeCalls).toBe(1);
    expect(admitted.length).toBe(0);
    expect(store.get("u1", record.watchId)?.status).toBe("active");
    expect(store.get("u1", record.watchId)?.checksRun).toBe(1);

    // Tick 2: notifyOn matches -> 1 intermediate wake, still active!
    now += 10_000;
    await host.tick(now);
    expect(probeCalls).toBe(2);
    expect(admitted.length).toBe(1);
    expect(admitted[0]?.kind).toBe("notify");
    expect(store.get("u1", record.watchId)?.status).toBe("active");

    // Tick 3: same notifyOn payload -> deduplicated, no extra wake!
    now += 10_000;
    await host.tick(now);
    expect(probeCalls).toBe(3);
    expect(admitted.length).toBe(1);

    // Tick 4: until matches -> auto-disarms & wakes Agent with payload
    now += 10_000;
    await host.tick(now);
    expect(probeCalls).toBe(4);
    expect(admitted.length).toBe(2);
    expect(admitted[1]?.kind).toBe("triggered");
    expect(admitted[1]?.input).toContain("https://example.test/build/42");
    const final = store.get("u1", record.watchId)!;
    expect(final.status).toBe("triggered");
    expect(final.nextCheckAt).toBeNull();
    expect(final.triggeredRequestId).toBe("req-2");
    expect(events.some((e) => e.type === "watch.triggered" && e.watchId === record.watchId)).toBe(true);

    // Tick 5: already disarmed -> never probes or wakes again
    now += 60_000;
    await host.tick(now);
    expect(probeCalls).toBe(4);
    expect(admitted.length).toBe(2);
  });

  test("refuses non-read tool fatally and trips circuit breaker on consecutive transient errors", async () => {
    const db = new Database(":memory:");
    const store = new PersonalWatchStore(db);
    let now = 1_700_000_000_000;
    const admitted: WatchWakeAdmission[] = [];

    // 1. Fatal non-read refusal
    let mode: "not_read" | "unreachable" = "not_read";
    const host = new PersonalWatchHost({
      store,
      mcpHost: {
        callReadTool: async () =>
          mode === "not_read"
            ? { ok: false, reason: "refused_not_read", detail: "tool is write-tier" }
            : { ok: false, reason: "unreachable", detail: "timeout" },
      },
      admit: async (_u, input) => {
        admitted.push(input);
        return { requestId: `req-${admitted.length}` };
      },
      isUserEnabled: () => true,
      loadAgent: () => makeAgent(),
      now: () => now,
    });

    const w1 = store.create({
      userId: "u1",
      ownerAccountId: "u1",
      agentId: "agent-1",
      title: "Mutating tool check",
      probe: { kind: "mcp_tool", serverId: "ci-server", tool: "trigger_deploy", arguments: {} },
      condition: { until: { path: "done", equals: true } },
      cadence: { initialDelaySeconds: 0, intervalSeconds: 10, backoff: "fixed" },
      onWake: { message: "done", includePayload: false },
      destination: { kind: "task_page" },
      createdFromRequestId: "r1",
      now,
    }).record;

    await host.tick(now);
    expect(store.get("u1", w1.watchId)?.status).toBe("failed");
    expect(admitted.length).toBe(1);
    expect(admitted[0]?.kind).toBe("failed");

    // 2. Circuit breaker after WATCH_CIRCUIT_BREAKER_ERRORS transient failures
    mode = "unreachable";
    const w2 = store.create({
      userId: "u1",
      ownerAccountId: "u1",
      agentId: "agent-1",
      title: "Flaky upstream",
      probe: { kind: "mcp_tool", serverId: "ci-server", tool: "get_status", arguments: {} },
      condition: { until: { path: "done", equals: true } },
      cadence: { initialDelaySeconds: 0, intervalSeconds: 10, backoff: "fixed" },
      onWake: { message: "done", includePayload: false },
      destination: { kind: "task_page" },
      createdFromRequestId: "r2",
      now,
    }).record;

    for (let i = 0; i < WATCH_CIRCUIT_BREAKER_ERRORS - 1; i += 1) {
      await host.tick(now);
      expect(store.get("u1", w2.watchId)?.status).toBe("active");
      expect(store.get("u1", w2.watchId)?.consecutiveErrors).toBe(i + 1);
      now += 10_000;
    }
    await host.tick(now);
    expect(store.get("u1", w2.watchId)?.status).toBe("failed");
    expect(admitted.length).toBe(2);
    expect(admitted[1]?.kind).toBe("failed");
  });

  test("expires active watches past maxDurationSeconds and enforces per-user limit", async () => {
    const db = new Database(":memory:");
    const store = new PersonalWatchStore(db);
    let now = 1_700_000_000_000;
    const admitted: WatchWakeAdmission[] = [];
    const host = new PersonalWatchHost({
      store,
      admit: async (_u, input) => {
        admitted.push(input);
        return { requestId: `req-${admitted.length}` };
      },
      isUserEnabled: () => true,
      loadAgent: () => makeAgent(),
      now: () => now,
    });

    const created = store.create({
      userId: "u1",
      ownerAccountId: "u1",
      agentId: "agent-1",
      title: "Short watch",
      probe: { kind: "agent_check", instruction: "check" },
      cadence: { initialDelaySeconds: 120, intervalSeconds: 60, maxDurationSeconds: 60 },
      onWake: { message: "done", includePayload: false },
      destination: { kind: "task_page" },
      createdFromRequestId: "r0",
      now,
    }).record;

    await host.tick(now + 61_000);
    expect(store.get("u1", created.watchId)?.status).toBe("expired");
    expect(admitted.length).toBe(1);
    expect(admitted[0]?.kind).toBe("expired");

    // Limit check (20 active max)
    for (let i = 0; i < WATCH_LIMIT; i += 1) {
      store.create({
        userId: "u2",
        ownerAccountId: "u2",
        agentId: "agent-1",
        title: `w-${i}`,
        probe: { kind: "agent_check", instruction: "check" },
        onWake: { message: "done", includePayload: false },
        destination: { kind: "task_page" },
        createdFromRequestId: `req-${i}`,
        now,
      });
    }
    expect(() =>
      store.create({
        userId: "u2",
        ownerAccountId: "u2",
        agentId: "agent-1",
        title: "overflow",
        probe: { kind: "agent_check", instruction: "check" },
        onWake: { message: "done", includePayload: false },
        destination: { kind: "task_page" },
        createdFromRequestId: "req-overflow",
        now,
      }),
    ).toThrow(PersonalWatchError);
  });
});

describe("Mode B (agent_check), self-watch security & NO_REPLY silence", () => {
  test("agent_check allows watch_resolve continue/done, supports NO_REPLY silence, and blocks write-tier creation", async () => {
    const db = new Database(":memory:");
    const store = new PersonalWatchStore(db);
    const now = 1_700_000_000_000;
    const mcpHost = {
      tools: async (_owner: string, serverId: string): Promise<McpScopeToolsResult> => ({
        ok: true,
        server: { serverId, label: "Generic Server", readOnly: false },
        tools: [
          { name: "get_job", tier: "read", share: "read", description: "read job", level: "read", levelSource: "undeclared", declared: { level: "read" } },
          { name: "cancel_job", tier: "write", share: "write", description: "cancel", level: "write", levelSource: "undeclared", declared: { level: "write" } },
        ],
      }),
    };

    const interactiveReq = {
      source: { provider: "mcp" as const, connectionScope: "mcp:u1", conversationId: "api:conv-1", messageId: "m1", agentApi: { management: true as const } },
      agent: { ownerAccountId: "u1", agentId: "agent-1", revision: 1 },
    };

    // Write tool rejected at creation
    await expect(
      runWatchOperation({
        store,
        mcpHost,
        mountedMcpIds: ["ci-server"],
        request: interactiveReq,
        userId: "u1",
        requestId: "req-1",
        operation: "watch_create",
        args: {
          title: "Bad probe",
          probe: { kind: "mcp_tool", serverId: "ci-server", tool: "cancel_job", arguments: {} },
          condition: { until: { path: "status", equals: "done" } },
          on_wake: { message: "done" },
        },
        signal: new AbortController().signal,
        now,
      }),
    ).rejects.toMatchObject({ code: "self_watch_probe_forbidden" } satisfies Partial<SelfExecutionError>);

    // Valid agent_check watch creation
    const created = await runWatchOperation({
      store,
      mcpHost,
      mountedMcpIds: ["ci-server"],
      request: interactiveReq,
      userId: "u1",
      requestId: "req-2",
      operation: "watch_create",
      args: {
        title: "Wait for deployment verification",
        probe: { kind: "agent_check", instruction: "Inspect deployment health" },
        on_wake: { message: "Tell the user whether deployment is healthy." },
      },
      signal: new AbortController().signal,
      now,
    });
    const watchId = created.watch_id as string;
    expect(created.mode).toBe("agent_check");
    expect((created.destination as { kind: string }).kind).toBe("agent_thread");

    // Simulate watch-originated agent_check run
    const watchReq = {
      source: {
        provider: "routine" as const,
        connectionScope: `watch:${watchId}`,
        conversationId: "api:conv-1",
        messageId: `watch:${watchId}:check:1`,
        watch: { watchId, mode: "agent_check" as const, checkNumber: 1 },
      },
      agent: interactiveReq.agent,
    };

    // Silence is allowed on watch runs so NO_REPLY stays hidden
    expect(silenceAllowed({ watch: watchReq.source.watch, provider: "routine" })).toBe(true);
    expect(decideOutcomeKind({ status: "completed", text: "NO_REPLY", silenceAllowed: true })).toBe("silent");

    // Recursive watch_create inside agent_check is refused
    await expect(
      runWatchOperation({
        store,
        mcpHost,
        mountedMcpIds: ["ci-server"],
        request: watchReq,
        userId: "u1",
        requestId: "req-check-1",
        operation: "watch_create",
        args: {
          title: "Nested",
          probe: { kind: "agent_check", instruction: "loop" },
          on_wake: { message: "loop" },
        },
        signal: new AbortController().signal,
        now: now + 60_000,
      }),
    ).rejects.toMatchObject({ code: "self_scheduled_run" });

    // watch_resolve continue reschedules
    const cont = await runWatchOperation({
      store,
      request: watchReq,
      userId: "u1",
      requestId: "req-check-1",
      operation: "watch_resolve",
      args: { watch_id: watchId, outcome: "continue", next_delay_seconds: 90, summary: "still warming up" },
      signal: new AbortController().signal,
      now: now + 60_000,
    });
    expect(cont.status).toBe("active");
    expect(store.get("u1", watchId)?.lastProbeSummary).toBe("still warming up");

    // watch_resolve done disarms cleanly
    const done = await runWatchOperation({
      store,
      request: watchReq,
      userId: "u1",
      requestId: "req-check-2",
      operation: "watch_resolve",
      args: { watch_id: watchId, outcome: "done", summary: "all green" },
      signal: new AbortController().signal,
      now: now + 150_000,
    });
    expect(done.status).toBe("completed");
    expect(store.get("u1", watchId)?.nextCheckAt).toBeNull();
  });

  test("a running agent_check defers its own next check without delaying another watch", async () => {
    const db = new Database(":memory:");
    const store = new PersonalWatchStore(db);
    const now = 1_700_000_000_000;
    const admitted: string[] = [];
    const running = new Set<string>();
    const host = new PersonalWatchHost({
      store,
      isCheckInFlight: async (_userId: string, requestId: string) => running.has(requestId),
      admit: async (_userId, input) => {
        admitted.push(input.watchId);
        const requestId = `req-${admitted.length}`;
        running.add(requestId);
        return { requestId };
      },
      isUserEnabled: () => true,
      loadAgent: () => makeAgent(),
    });
    const create = (title: string, initialDelaySeconds: number) => store.create({
      userId: "u1", ownerAccountId: "u1", agentId: "agent-1", title,
      probe: { kind: "agent_check", instruction: "check" },
      cadence: { initialDelaySeconds, intervalSeconds: 10, backoff: "fixed" },
      onWake: { message: "report", includePayload: false },
      destination: { kind: "task_page" }, createdFromRequestId: "req-origin", now,
    }).record.watchId;
    const first = create("first", 10);
    const other = create("other", 20);
    await host.tick(now + 10_000);
    await host.tick(now + 20_000);
    expect(admitted).toEqual([first, other]);
    expect(store.get("u1", first)?.checksRun).toBe(1);
    running.delete("req-1");
    await host.tick(now + 22_000);
    expect(admitted).toEqual([first, other, first]);
    db.close();
  });

  test("agent_check prompt requires ending the watch and closing spawned resources when the target is terminal", async () => {
    const db = new Database(":memory:");
    const store = new PersonalWatchStore(db);
    const now = 1_700_000_000_000;
    const admitted: WatchWakeAdmission[] = [];
    const host = new PersonalWatchHost({
      store,
      admit: async (_userId, input) => {
        admitted.push(input);
        return { requestId: `req-${admitted.length}` };
      },
      isUserEnabled: () => true,
      loadAgent: () => makeAgent(),
      now: () => now,
    });
    store.create({
      userId: "u1",
      ownerAccountId: "u1",
      agentId: "agent-1",
      title: "等所有者完成登录",
      probe: { kind: "agent_check", instruction: "检查登录是否完成" },
      cadence: { initialDelaySeconds: 10, intervalSeconds: 10, backoff: "fixed" },
      onWake: { message: "告知用户登录结果", includePayload: false },
      destination: { kind: "agent_thread", conversationId: "conv-1" },
      createdFromRequestId: "req-origin",
      now,
    });
    await host.tick(now + 10_000);
    expect(admitted.length).toBe(1);
    const prompt = admitted[0]!.input;
    expect(prompt).toContain("必须传 outcome=\"done\" 立即结束监控");
    expect(prompt).toContain("关闭仅为它打开的浏览器会话/窗口");
    expect(prompt).toContain("不得再弹窗");
  });
});

describe("Watch lifecycle follows its originating task", () => {
  test("cancelForRequest cancels only that task's active watches and disarms them durably", async () => {
    const db = new Database(":memory:");
    const store = new PersonalWatchStore(db);
    const now = 1_700_000_000_000;
    const make = (requestId: string, title: string) => store.create({
      userId: "u1",
      ownerAccountId: "u1",
      agentId: "agent-1",
      title,
      probe: { kind: "agent_check", instruction: "check" },
      cadence: { initialDelaySeconds: 10, intervalSeconds: 10, backoff: "fixed" },
      onWake: { message: "report", includePayload: false },
      destination: { kind: "task_page" },
      createdFromRequestId: requestId,
      now,
    }).record;
    const mine = make("req-A", "本任务的监控");
    const settled = make("req-A", "已完成的监控");
    store.resolveFromAgent("u1", settled.watchId, { outcome: "done", now });
    const other = make("req-B", "别的任务的监控");
    const stranger = store.create({
      userId: "u2",
      ownerAccountId: "u2",
      agentId: "agent-1",
      title: "别人的监控",
      probe: { kind: "agent_check", instruction: "check" },
      onWake: { message: "report", includePayload: false },
      destination: { kind: "task_page" },
      createdFromRequestId: "req-A",
      now,
    }).record;

    const cancelled = store.cancelForRequest("u1", "req-A", now + 1_000);
    expect(cancelled.map((row) => row.watchId)).toEqual([mine.watchId]);
    expect(store.get("u1", mine.watchId)?.status).toBe("cancelled");
    expect(store.get("u1", mine.watchId)?.nextCheckAt).toBeNull();
    expect(store.get("u1", settled.watchId)?.status).toBe("completed");
    expect(store.get("u1", other.watchId)?.status).toBe("active");
    expect(store.get("u2", stranger.watchId)?.status).toBe("active");

    const admitted: WatchWakeAdmission[] = [];
    const host = new PersonalWatchHost({
      store,
      admit: async (_userId, input) => {
        admitted.push(input);
        return { requestId: `req-${admitted.length}` };
      },
      isUserEnabled: () => true,
      loadAgent: () => makeAgent(),
      now: () => now + 60_000,
    });
    await host.tick(now + 60_000);
    expect(admitted.some((entry) => entry.watchId === mine.watchId)).toBe(false);
    expect(store.cancelForRequest("u1", "req-A", now + 2_000)).toEqual([]);
  });
});

describe("Generic MCP async receipt heuristic (vendor-agnostic)", () => {
  test("emits soft hint for non-terminal JSON receipt when server has read tools, ignores terminal states", () => {
    const queued = detectAsyncReceiptHint({
      serverId: "any-mcp-server",
      hasReadTools: true,
      result: {
        text: JSON.stringify({ jobId: "job-99", status: "queued" }),
        content: [],
      },
    });
    expect(queued).not.toBeNull();
    expect(queued).toContain("agent_self.watch_create");
    expect(queued).toContain("any-mcp-server");

    // Nested envelope also works
    const nested = detectAsyncReceiptHint({
      serverId: "another-server",
      hasReadTools: true,
      result: {
        text: "",
        content: [],
        structuredContent: { data: { run_id: "r-12", state: "in_progress" } },
      },
    });
    expect(nested).not.toBeNull();

    // Terminal state does not trigger hint
    expect(
      detectAsyncReceiptHint({
        serverId: "any-mcp-server",
        hasReadTools: true,
        result: { text: JSON.stringify({ jobId: "job-99", status: "completed" }), content: [] },
      }),
    ).toBeNull();

    // No read tools on server -> no mcp_tool watch hint
    expect(
      detectAsyncReceiptHint({
        serverId: "write-only",
        hasReadTools: false,
        result: { text: JSON.stringify({ jobId: "job-99", status: "queued" }), content: [] },
      }),
    ).toBeNull();

    // Standard MCP Task handle triggers mcp_task hint even without separate read tools
    const mcpTask = detectAsyncReceiptHint({
      serverId: "tasks-server",
      hasReadTools: false,
      result: {
        text: "{}",
        content: [],
        task: { taskId: "mcp-t-7", status: "working" },
      },
    });
    expect(mcpTask).not.toBeNull();
    expect(mcpTask).toContain("mcp_task");
    expect(mcpTask).toContain("mcp-t-7");
  });
});

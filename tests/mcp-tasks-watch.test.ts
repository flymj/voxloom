import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { AgentDefinition } from "../src/domain.ts";
import { McpClient, type McpProgressNotification, type McpTaskStatusNotification } from "../src/mcp/client.ts";
import { PersonalWatchStore } from "../src/accounts/personal-tools/watch-store.ts";
import { PersonalWatchHost, type WatchWakeAdmission } from "../src/accounts/personal-tools/watch-host.ts";
import { runWatchOperation } from "../src/accounts/personal-tools/self-watch.ts";
import { AgentApiHttp } from "../src/agents/api/http.ts";
import { AccountEventHub } from "../src/agents/api/account-events.ts";
import { createAgentClient, supportsWatches } from "../sdk/agent-client/src/index.ts";

function makeAgent(): AgentDefinition {
  return {
    agentId: "agent-1",
    displayName: "Assistant",
    kind: "local",
    enabled: true,
    revision: 2,
    modelId: "test/model",
    instructions: "",
    serviceProfile: "general",
    skills: [],
    knowloomKbs: [],
    mcpServers: ["tasks-mcp"],
    workspaceDirectories: [],
    limits: {
      maxConcurrentTasks: 2,
      maxChildAgentsPerTask: 2,
      maxTaskRuntimeSeconds: 1800,
      maxChildRuntimeSeconds: 600,
      maxToolCallsPerTask: 200,
    },
  } as unknown as AgentDefinition;
}

describe("Phase 3: MCP Tasks protocol, SSE progress notifications, and Watch integration", () => {
  test("McpClient supports capabilities.tasks, SSE progress/task-status notifications, tasks/get, and tasks/result", async () => {
    const progressEvents: McpProgressNotification[] = [];
    const statusEvents: McpTaskStatusNotification[] = [];
    let pollStep = 0;

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id?: number; method: string; params?: Record<string, unknown> };
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (body.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-06-18",
              serverInfo: { name: "mock-tasks-mcp", version: "1.0" },
              capabilities: { tools: {}, tasks: { requests: { tools: { call: {} } } } },
            },
          });
        }
        if (body.method === "tools/call") {
          // Respond with SSE stream emitting notifications/progress + notifications/tasks/status + CreateTaskResult
          const sse = [
            `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "p-1", progress: 1, total: 3, message: "queued" } })}\n\n`,
            `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tasks/status", params: { taskId: "task-abc", status: "working", statusMessage: "compiling" } })}\n\n`,
            `data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { task: { taskId: "task-abc", status: "working", pollInterval: 15000 } } })}\n\n`,
          ].join("");
          return new Response(sse, { headers: { "content-type": "text/event-stream" } });
        }
        if (body.method === "tasks/get") {
          pollStep += 1;
          if (pollStep === 1) {
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: { taskId: "task-abc", status: "working", statusMessage: "step 1/2", pollInterval: 12000 },
            });
          }
          if (pollStep === 2) {
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: { taskId: "task-abc", status: "input_required", statusMessage: "approval needed" },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { taskId: "task-abc", status: "completed", statusMessage: "all done" },
          });
        }
        if (body.method === "tasks/result") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ artifact: "report.pdf", ok: true }) }],
              structuredContent: { artifact: "report.pdf", ok: true },
            },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "method not found" } });
      },
    });

    try {
      const client = new McpClient({
        url: `http://127.0.0.1:${server.port}/mcp`,
        onProgress: (ev) => progressEvents.push(ev),
        onTaskStatus: (ev) => statusEvents.push(ev),
      });
      await client.initialize();
      expect(client.supportsTasks).toBe(true);

      const callRes = await client.callTool("run_long_job", { target: "demo" }, { task: { ttl: 60000 } });
      expect(callRes.task?.taskId).toBe("task-abc");
      expect(callRes.task?.status).toBe("working");
      expect(progressEvents).toEqual([{ progressToken: "p-1", progress: 1, total: 3, message: "queued" }]);
      expect(statusEvents).toEqual([{ taskId: "task-abc", status: "working", statusMessage: "compiling" }]);

      // Drive PersonalWatchHost Mode C (mcp_task) directly against this real mock MCP Tasks server
      const db = new Database(":memory:");
      const store = new PersonalWatchStore(db);
      let now = 1_700_000_000_000;
      const admitted: WatchWakeAdmission[] = [];
      const host = new PersonalWatchHost({
        store,
        mcpHost: {
          pollTask: async (_owner, _serverId, taskId, signal) => {
            const opts = signal === undefined ? {} : { signal };
            const task = await client.getTask(taskId, opts);
            if (task.status === "completed") {
              const result = await client.getTaskResult(taskId, opts);
              return { ok: true, task, result };
            }
            return { ok: true, task };
          },
        },
        admit: async (_u, input) => {
          admitted.push(input);
          return { requestId: `req-${admitted.length}` };
        },
        isUserEnabled: () => true,
        loadAgent: () => makeAgent(),
        now: () => now,
      });

      const { record } = store.create({
        userId: "u1",
        ownerAccountId: "u1",
        agentId: "agent-1",
        title: "MCP Task demo",
        probe: { kind: "mcp_task", serverId: "tasks-mcp", taskId: "task-abc" },
        cadence: { initialDelaySeconds: 0, intervalSeconds: 10 },
        onWake: { message: "MCP 任务已完成，请汇报结果。", includePayload: true },
        destination: { kind: "agent_thread", conversationId: "conv-tasks" },
        createdFromRequestId: "r-init",
        now,
      });

      // Poll 1: working -> silent, honors pollInterval (12000ms)
      await host.tick(now);
      expect(admitted.length).toBe(0);
      expect(store.get("u1", record.watchId)?.nextCheckAt).toBe(now + 12_000);

      // Poll 2: input_required -> notifies Agent once while remaining active
      now += 12_000;
      await host.tick(now);
      expect(admitted.length).toBe(1);
      expect(admitted[0]?.kind).toBe("notify");
      expect(store.get("u1", record.watchId)?.status).toBe("active");

      // Poll 3: completed -> fetches tasks/result, disarms, wakes Agent with payload
      now += 60_000;
      await host.tick(now);
      expect(admitted.length).toBe(2);
      expect(admitted[1]?.kind).toBe("triggered");
      expect(admitted[1]?.input).toContain("report.pdf");
      expect(store.get("u1", record.watchId)?.status).toBe("triggered");
      await client.close();
    } finally {
      await server.stop(true);
    }
  });
});

describe("Phase 2 & 3: Agent API /watches, SDK client, and push wake webhook", () => {
  test("lists, checks, cancels watches via SDK and triggers event watch atomically via wake token", async () => {
    const db = new Database(":memory:");
    const store = new PersonalWatchStore(db);
    const events = new AccountEventHub();
    const now = 1_700_000_000_000;
    const admitted: WatchWakeAdmission[] = [];

    const host = new PersonalWatchHost({
      store,
      admit: async (_u, input) => {
        admitted.push(input);
        return { requestId: `req-${admitted.length}` };
      },
      isUserEnabled: () => true,
      loadAgent: () => makeAgent(),
      onEvent: (userId, ev) => events.publish(userId, ev),
      now: () => now,
    });

    // Create an event watch via runWatchOperation -> returns one-time wake_path
    const created = await runWatchOperation({
      store,
      request: {
        source: { provider: "mcp", connectionScope: "mcp:u1", conversationId: "api:conv-push", messageId: "m1", agentApi: { management: true } },
        agent: { ownerAccountId: "u1", agentId: "agent-1", revision: 2 },
      },
      userId: "u1",
      requestId: "r-push",
      operation: "watch_create",
      args: {
        title: "External webhook build",
        probe: { kind: "event", description: "Wait for CI callback" },
        on_wake: { message: "收到构建回调，汇报给用户。", includePayload: true },
      },
      signal: new AbortController().signal,
      now,
    });
    const wakePath = created.wake_path as string;
    expect(wakePath).toMatch(/^\/api\/agent\/v1\/watches\/wake\/[A-Za-z0-9_-]{32,}$/u);

    // Also create a second active watch to cancel via SDK
    const second = store.create({
      userId: "u1",
      ownerAccountId: "u1",
      agentId: "agent-1",
      title: "Second watch",
      probe: { kind: "agent_check", instruction: "check" },
      onWake: { message: "done", includePayload: false },
      destination: { kind: "task_page" },
      createdFromRequestId: "r-2",
      now,
    }).record;

    const api = new AgentApiHttp({
      authenticate: (req) => req.headers.get("authorization") === "Bearer test-mgmt-token"
        ? { userId: "u1", displayName: "User 1", preset: "management" }
        : null,
      service: { watches: () => store } as never,
      context: () => ({ agents: { list: () => [] } }) as never,
      events,
      watches: {
        checkNow: (userId, watchId) => host.checkNow(userId, watchId),
        wakeByToken: (token, payload) => host.wakeByToken(token, payload),
      },
    });

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => (await api.handle(req)) ?? new Response("not found", { status: 404 }),
    });

    try {
      const origin = `http://127.0.0.1:${server.port}`;
      const client = createAgentClient({ origin, token: "test-mgmt-token" });
      const meta = await client.meta();
      expect(supportsWatches(meta)).toBe(true);

      // List watches via SDK — must NEVER expose wake token
      const listed = await client.listWatches!();
      expect(listed.length).toBe(2);
      expect(JSON.stringify(listed)).not.toContain(wakePath.split("/").pop()!);

      // Cancel second watch via SDK
      const cancelled = await client.cancelWatch!(second.watchId);
      expect(cancelled.status).toBe("cancelled");

      // Bad wake token -> 404
      const badRes = await fetch(`${origin}/api/agent/v1/watches/wake/invalid-token-0000000000000000`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "ok" }),
      });
      expect(badRes.status).toBe(404);

      // Valid wake token (no Authorization header needed!) -> triggers immediately & disarms
      const goodRes = await fetch(`${origin}${wakePath}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ build: 99, passed: true }),
      });
      expect(goodRes.status).toBe(200);
      const goodJson = (await goodRes.json()) as { ok: boolean; status: string; alreadySettled?: boolean };
      expect(goodJson.ok).toBe(true);
      expect(goodJson.status).toBe("triggered");
      expect(goodJson.alreadySettled).toBeUndefined();
      expect(admitted.length).toBe(1);
      expect(admitted[0]?.input).toContain('"build": 99');

      // Replay of same wake token -> idempotent alreadySettled, no second wake
      const replayRes = await fetch(`${origin}${wakePath}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ build: 99, passed: true }),
      });
      expect(replayRes.status).toBe(200);
      expect(((await replayRes.json()) as { alreadySettled?: boolean }).alreadySettled).toBe(true);
      expect(admitted.length).toBe(1);
    } finally {
      api.close();
      await server.stop(true);
    }
  });
});

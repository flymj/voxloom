// A desktop schedule (agent_thread or task_page) has no channel intake. Mounting the agent's own MCP server must not
// write a channel visibility fence: that fence throws, and the run used to die as personal_mcp_visibility_unavailable
// before the model. A DingTalk message still fail-closes when the fence cannot be written. No model is called.
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import type { McpMountHost } from "../src/mcp/mount-host.ts";
import { Registry } from "../src/storage/registry.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const NOW = Date.parse("2026-10-07T00:00:00Z");
const ONCE = { kind: "once" as const, at: "2026-10-20T15:00:00", timezone: "Asia/Shanghai" };
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) { try { await cleanup(); } catch { /* best effort */ } } });

function scenario() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sched-desktop-mcp-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief.", mcpServers: ["playwright"] });
  const fences: string[] = [];
  const prepared: string[][] = [];
  const runs: unknown[] = [];
  const pending = Promise.withResolvers<{ status: string; resultText: string }>();
  cleanups.push(() => pending.resolve({ status: "cancelled", resultText: "" }));
  const mcp = {
    supportsWebAccess: false,
    list: () => [{ serverId: "playwright", label: "Playwright", readOnly: true, credentialConfigured: false }],
    tools: async () => { throw new Error("tools are not listed at schedule start"); },
    prepare: async (input: { serverIds: readonly string[] }) => {
      prepared.push([...input.serverIds]);
      return {
        grant: {
          url: "http://127.0.0.1:9/mcp",
          token: "a".repeat(43),
          servers: input.serverIds.map(serverId => ({ serverId, label: serverId, readOnly: true })),
        },
        close: async () => {},
      };
    },
    close: async () => {},
  } as McpMountHost;
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, loadAgent: (_p, ref) => registry.getAgent(ref.agentId), mcp,
      executor: { boundaryVerified: () => true, link: () => ({
        isLive: () => true,
        dispatchRun: async (input) => { runs.push(input); return { runRef: "run", runtimeRunId: "rt", taskId: "task" }; },
        resumeRun: async () => ({ runtimeRunId: "rt", taskId: "task" }),
        runStatus: async () => ({ status: "completed" }),
        cancelRun: async () => {},
        awaitRun: () => pending.promise,
        releaseRun: () => {},
      }) } },
  });
  cleanups.push(() => service.close());
  service.executorCallbacks();
  service.setChannelPublisher({ protectKnowledge: (_userId: string, requestId: string) => { fences.push(requestId); throw new Error("no channel intake"); } } as never);
  const agentRef = { ownerAccountId: USER, agentId: agent.agentId, revision: agent.revision };
  const materialize = (destination: { kind: "agent_thread"; conversationId: string } | { kind: "task_page" }) => {
    const created = service.schedules().create({
      userId: USER, ownerAccountId: USER, agentId: agent.agentId, message: "check", schedule: ONCE, destination,
      createdFromRequestId: randomUUID(), now: NOW,
    });
    if (created.nextRunAt === null) throw new Error("the fixture schedule has no next run");
    const fired = service.schedules().materializeDue(created.nextRunAt + 10).find(item => item.schedule.scheduleId === created.scheduleId);
    if (fired === undefined) throw new Error("the occurrence was not materialized");
    const row = service.schedules().occurrence(created.scheduleId, fired.scheduledFor);
    if (row === null) throw new Error("the occurrence row is missing");
    return { scheduleId: created.scheduleId, scheduledFor: fired.scheduledFor, row };
  };
  const settled = async (requestId: string) => {
    for (let n = 0; n < 400; n += 1) {
      const view = await service.task(USER, requestId);
      if (runs.length > 0 || view.status === "failed") return view;
      await Bun.sleep(10);
    }
    throw new Error("the task neither ran nor failed");
  };
  const steps = async (requestId: string) => (await service.trace(USER, requestId, { after: 0, limit: 200 })).steps;
  return { service, agentRef, fences, prepared, runs, materialize, settled, steps };
}

test("an agent_thread schedule mounts the agent's own MCP server without a channel fence", async () => {
  const f = scenario();
  const occurrence = f.materialize({ kind: "agent_thread", conversationId: "thread-1" });
  expect(occurrence.row.destination).toEqual({ kind: "agent_thread", conversationId: "thread-1" });
  const admitted = await f.service.admitScheduledTask(USER, { scheduleId: occurrence.scheduleId, scheduledFor: occurrence.scheduledFor, agent: f.agentRef, input: "run the check" });
  const view = await f.settled(admitted.request.requestId);
  expect(view.status).not.toBe("failed");
  expect(f.fences).toEqual([]);
  expect(f.prepared).toEqual([["playwright"]]);
  expect(f.runs).toHaveLength(1);
  expect(f.service.schedules().occurrence(occurrence.scheduleId, occurrence.scheduledFor)?.deliveryOutcome).toBe("pending");
  const trace = await f.steps(admitted.request.requestId);
  expect(trace.some(step => step.kind === "mcp.attached")).toBe(true);
  expect(JSON.stringify(trace)).not.toContain("personal_mcp_visibility_unavailable");
});

test("a task_page schedule still records delivered at admission, and the run mounts MCP instead of failing", async () => {
  const f = scenario();
  const occurrence = f.materialize({ kind: "task_page" });
  expect(occurrence.row.destination).toEqual({ kind: "task_page" });
  expect(occurrence.row.deliveryOutcome).toBe("pending");
  const admitted = await f.service.admitScheduledTask(USER, { scheduleId: occurrence.scheduleId, scheduledFor: occurrence.scheduledFor, agent: f.agentRef, input: "run the check" });
  expect(f.service.schedules().occurrence(occurrence.scheduleId, occurrence.scheduledFor)?.deliveryOutcome).toBe("delivered");
  const view = await f.settled(admitted.request.requestId);
  expect(view.status).not.toBe("failed");
  expect(f.fences).toEqual([]);
  expect(f.prepared).toEqual([["playwright"]]);
  expect(f.runs).toHaveLength(1);
  expect(f.service.schedules().occurrence(occurrence.scheduleId, occurrence.scheduledFor)?.deliveryOutcome).toBe("delivered");
  const trace = await f.steps(admitted.request.requestId);
  expect(trace.some(step => step.kind === "mcp.attached")).toBe(true);
  expect(JSON.stringify(trace)).not.toContain("personal_mcp_visibility_unavailable");
});

test("a DingTalk message with the same MCP server still fails closed when the visibility fence cannot be written", async () => {
  const f = scenario();
  const admitted = await f.service.admitChannelTask(USER, {
    agent: f.agentRef, input: "look it up", idempotencyKey: randomUUID(),
    source: { provider: "dingtalk", connectionScope: "dingtalk:app:corp", conversationId: "conversation", messageId: randomUUID() },
    policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] },
  });
  const view = await f.settled(admitted.request.requestId);
  expect(view.status).toBe("failed");
  expect(f.fences).toEqual([admitted.request.requestId]);
  expect(f.prepared).toEqual([]);
  expect(f.runs).toEqual([]);
  const trace = await f.steps(admitted.request.requestId);
  expect(trace.find(step => step.kind === "mcp.mount_failed")?.detail).toEqual({ reason: "personal_mcp_visibility_unavailable", error: "Error" });
  expect(JSON.stringify(trace)).not.toContain("no channel intake");
});

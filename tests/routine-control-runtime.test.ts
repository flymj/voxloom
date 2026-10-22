import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { llmGateway } from "@aerie/agent-core";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { RuntimeHost, type GenericRunInput } from "../src/runtime/runtime-host.ts";
import { robotTokenFingerprint } from "../src/notify/robot-store.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { RoutineBroker } from "../src/automation/routine-broker.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

function call(name: string): llmGateway.ModelStreamEvent[] {
  return [
    { kind: "model.tool.request.started", payload: { index: 0, call_id: "list", name } },
    { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: "list", delta: "{}" } },
    { kind: "model.tool.request.completed", payload: { index: 0, call_id: "list", name, arguments: "{}" } },
    { kind: "model.stop", payload: { reason: "tool_calls" } },
  ];
}

test("human conversation gets independent schedule capability without any robot binding", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-routine-runtime-")));
  const paths = resolvePaths(join(root, "data"));
  const registry = Registry.open(paths.registryDb);
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture:model" });
  registry.createConnection({ connectionId: "c", displayName: "Fixture", clientId: "fixture", robotCode: "fixture", secretRef: "fixture", secretGeneration: 1 });
  registry.discover({ provider: "dingtalk", connectionId: "c", conversationId: "group", conversationKind: "group", displayName: "Group", seenAt: 1 });
  const installation = registry.bindGroup("c", "group", agent.agentId, null);
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({ schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } }, catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } } }));
  const requests: llmGateway.ModelRequest[] = [];
  let tool = "schedule.list";
  const host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: { async *astream(request) {
    requests.push(request);
    if (!request.messages.some(message => message.role === "tool")) yield* call(tool);
    else {
      yield { kind: "model.content.delta", payload: { delta: "Done." } };
      yield { kind: "model.stop", payload: { reason: "stop" } };
    }
  } } });
  const input = (id: string, source?: string): GenericRunInput => ({
    agentId: agent.agentId, skills: [], instructionRevision: agent.revision, correlationId: id, sessionScopeId: id, workspaceId: installation.workspaceId,
    requestedCapabilities: ["read"], modelId: agent.modelId, instructions: ["Probe"], message: "列出定时任务", limits: { max_wall_seconds: 30, max_effects: 16 },
    ...(source === undefined ? {} : { hostGrant: { source: source as "conversation", sourceId: id, installationId: installation.installationId, senderId: "alice", senderDisplayName: "Alice", requestText: "列出定时任务" } }),
  });
  const status = () => JSON.parse(String(requests.findLast(request => request.purpose !== "completion_confirmation")!.messages.findLast(message => message.role === "tool")!.content)).status;
  try {
    expect((await host.run(input("human", "conversation"))).status).toBe("completed");
    expect(status()).toBe("completed");
    expect(registry.getRoutineGrant("voxloom:human")).toMatchObject({ agentId: agent.agentId, senderId: "alice" });
    expect(registry.notifyRobots().getGrant("voxloom:human")).toBeNull();
    for (const source of [undefined, "automation", "dream", "observer", "team", "chat", "coding_task"]) {
      requests.length = 0;
      const id = `denied:${source ?? "scheduled"}`;
      expect((await host.run(input(id, source))).status).toBe("completed");
      expect(status()).toBe("failed");
      expect(registry.getRoutineGrant(`voxloom:${id}`)).toBeNull();
    }
    tool = "host_skills.info";
    requests.length = 0;
    expect((await host.run(input("automation-config", "automation"))).status).toBe("completed");
    expect(status()).toBe("failed");
    tool = "schedule.list";
    const robot = registry.notifyRobots().createRobot({ displayName: "Robot", securityMode: "sign", secretRef: "fake", secretGeneration: 1, tokenFingerprint: robotTokenFingerprint("fake") });
    registry.notifyRobots().bind({ agentId: agent.agentId, robotId: robot.robotId });
    requests.length = 0;
    expect((await host.run(input("both-schedule", "conversation"))).status).toBe("completed");
    expect(status()).toBe("completed");
    expect(registry.notifyRobots().getGrant("voxloom:both-schedule")).not.toBeNull();
    tool = "robot_push.list";
    requests.length = 0;
    expect((await host.run(input("both-robot", "conversation"))).status).toBe("completed");
    expect(status()).toBe("completed");
    expect(registry.getRoutineGrant("voxloom:both-robot")).not.toBeNull();
  } finally { await host.close(); registry.close(); rmSync(root, { recursive: true, force: true }); }
}, 120_000);

test("dispatcher accepts exact human confirmation before mention gate but never bot confirmation", async () => {
  const f = makeDispatchFixture();
  const installation = f.bind("group", "Agent", "Answer");
  const agent = f.registry.getAgent(installation.agentId)!;
  const now = Date.parse("2026-09-26T00:00:00Z");
  f.acceptText("group", "seed", false, "创建定时任务");
  const dispatcher = new Dispatcher(f.dependencies);
  await dispatcher.tick(now);
  f.registry.recordRoutineGrant({ clientRequestId: "human", agentId: agent.agentId, agentRevision: agent.revision, installationId: installation.installationId, senderId: "user", senderDisplayName: "User", requestText: "创建定时任务" });
  const broker = new RoutineBroker({ registry: f.registry, now: () => now });
  const request = broker.invoke({ subject_id: agent.agentId, run_id: "human", client_request_id: "human", call_id: "create" }, "create", { displayName: "Report", message: "Read status", schedule: { kind: "daily", time: "10:00" } });
  const pending = f.registry.getRoutineRequest(String(request.request_id))!;
  const text = `确认定时 ${pending.confirmCode}`;
  f.registry.acceptEvent({ provider: "dingtalk", connectionId: "c1", conversationId: "group", conversationKind: "group", conversationTitle: "group", transportEventId: "bot", senderId: "user", senderDisplayName: "Bot", senderKind: "bot", mentioned: false, messageType: "text", text, occurredAt: now, receivedAt: now });
  await dispatcher.tick(now + 1);
  expect(f.registry.listRoutines()).toEqual([]);
  f.acceptText("group", "human-confirm", false, text);
  await dispatcher.tick(now + 2);
  expect(f.registry.listRoutines()).toHaveLength(1);
  expect(f.registry.getRoutineRequest(pending.requestId)!.status).toBe("confirmed");
  expect(f.runtime.calls).toHaveLength(0);
  f.acceptText("group", "human-replay", false, text);
  await dispatcher.tick(now + 3);
  expect(f.registry.listRoutines()).toHaveLength(1);
  expect(f.runtime.calls).toHaveLength(0);
});

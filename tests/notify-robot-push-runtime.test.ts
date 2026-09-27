import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { llmGateway } from "@aerie/agent-core";
import { resolvePaths } from "../src/config/paths.ts";
import { robotTokenFingerprint } from "../src/notify/robot-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { RuntimeHost, type GenericRunInput } from "../src/runtime/runtime-host.ts";

function call(name: string, args: Record<string, unknown>, id: string): llmGateway.ModelStreamEvent[] {
  const argumentsText = JSON.stringify(args);
  return [
    { kind: "model.tool.request.started", payload: { index: 0, call_id: id, name } },
    { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: id, delta: argumentsText } },
    { kind: "model.tool.request.completed", payload: { index: 0, call_id: id, name, arguments: argumentsText } },
    { kind: "model.stop", payload: { reason: "tool_calls" } },
  ];
}
const done: llmGateway.ModelStreamEvent[] = [
  { kind: "model.content.delta", payload: { delta: "Done." } },
  { kind: "model.stop", payload: { reason: "stop" } },
];

test("robot_push is bound only to human-triggered runs of Agents with robot bindings", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-robot-push-runtime-")));
  const paths = resolvePaths(join(root, "data"));
  const registry = Registry.open(paths.registryDb);
  const bound = registry.createAgent({ displayName: "Alpha", modelId: "fixture:model" });
  const unbound = registry.createAgent({ displayName: "Bravo", modelId: "fixture:model" });
  const robot = registry.notifyRobots().createRobot({
    displayName: "运维群", securityMode: "sign", secretRef: "notify-robot:r1", secretGeneration: 1,
    tokenFingerprint: robotTokenFingerprint("token"),
  });
  registry.notifyRobots().bind({ agentId: bound.agentId, robotId: robot.robotId });
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const requests: llmGateway.ModelRequest[] = [];
  const gateway: llmGateway.ModelGateway = { async *astream(request) {
    requests.push(request);
    if (!request.messages.some(message => message.role === "tool")) {
      yield* call("robot_push.send", { robot: "运维群", title: "构建完成", text: "全部通过" }, "push");
    } else { yield* done; }
  } };
  const host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway });
  const input = (agent: typeof bound, id: string, grant: boolean): GenericRunInput => ({
    ...(grant ? { hostGrant: { source: "conversation" as const, sourceId: id, installationId: "installation-1", senderId: "member", senderDisplayName: "小王", requestText: "把结果推送到运维群" } } : {}),
    agentId: agent.agentId, skills: agent.skills, instructionRevision: agent.revision,
    correlationId: id, sessionScopeId: `${agent.agentId}:${id}`, workspaceId: agent.agentId,
    requestedCapabilities: ["read"], modelId: agent.modelId, instructions: ["Probe."],
    message: id, limits: { max_wall_seconds: 30, max_effects: 16 },
  });
  const toolStatuses = () => requests.at(-1)!.messages.filter(item => item.role === "tool").map(item => JSON.parse(String(item.content)).status);
  try {
    expect((await host.run(input(bound, "dream:installation-1:1", false))).status).toBe("completed");
    expect(toolStatuses()).toEqual(["failed"]);
    expect(JSON.stringify(requests[0]!.messages)).not.toContain("robot_push.send");
    requests.length = 0;

    expect((await host.run(input(unbound, "inbox-unbound", true))).status).toBe("completed");
    expect(toolStatuses()).toEqual(["failed"]);
    expect(registry.notifyRobots().getGrant("voxloom:inbox-unbound")).toBeNull();
    requests.length = 0;

    expect((await host.run(input(bound, "inbox-human", true))).status).toBe("completed");
    expect(toolStatuses()).toEqual(["completed"]);
    expect(JSON.stringify(requests[0]!.messages)).toContain("群机器人推送（robot_push）");
    const grant = registry.notifyRobots().getGrant("voxloom:inbox-human");
    expect(grant).toMatchObject({ agentId: bound.agentId, senderId: "member", ownerSurface: false });
    const queued = registry.announcements().list().filter((item) => item.origin === "agent_request");
    expect(queued).toEqual([expect.objectContaining({ status: "queued", title: "构建完成", agentId: bound.agentId })]);
    expect(queued[0]!.request).toMatchObject({ senderId: "member", intentAnchor: "robot_name" });
  } finally { await host.close(); registry.close(); rmSync(root, { recursive: true, force: true }); }
}, 60_000);

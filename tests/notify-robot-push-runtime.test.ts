import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { llmGateway } from "@aerie/agent-core";
import { resolvePaths } from "../src/config/paths.ts";
import { robotTokenFingerprint } from "../src/notify/robot-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { RuntimeHost, type GenericRunInput } from "../src/runtime/runtime-host.ts";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { AnnouncementScheduler } from "../src/announcements/scheduler.ts";
import { RobotDeliverySink } from "../src/notify/robot-sink.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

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
  registry.createConnection({ connectionId:"source",displayName:"Source",clientId:"source",robotCode:"source",secretRef:"fixture",secretGeneration:1 });
  registry.discover({provider:"dingtalk",connectionId:"source",conversationId:"group",conversationKind:"group",displayName:"Group",seenAt:Date.now()});
  const installation = registry.bindGroup("source","group",bound.agentId,null);
  // A distinct installation owned by the unbound agent, so a human-triggered run
  // for it never references an installation owned by a different agent (which the
  // knowledge-scope authority check treats as a hard identity conflict).
  registry.discover({provider:"dingtalk",connectionId:"source",conversationId:"group-bravo",conversationKind:"group",displayName:"Bravo Group",seenAt:Date.now()});
  const unboundInstallation = registry.bindGroup("source","group-bravo",unbound.agentId,null);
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
    ...(grant ? { hostGrant: { source: "conversation" as const, sourceId: id, installationId: agent.agentId === bound.agentId ? installation.installationId : unboundInstallation.installationId, senderId: "member", senderDisplayName: "小王", requestText: "把结果推送到运维群" } } : {}),
    agentId: agent.agentId, skills: agent.skills, instructionRevision: agent.revision,
    correlationId: id, sessionScopeId: `${agent.agentId}:${id}`, workspaceId: agent.agentId,
    requestedCapabilities: ["read"], modelId: agent.modelId, instructions: ["Probe."],
    message: id, limits: { max_wall_seconds: 30, max_effects: 16 },
  });
  const toolStatuses = () => requests.findLast(request => request.purpose !== "completion_confirmation")!.messages.filter(item => item.role === "tool").map(item => JSON.parse(String(item.content)).status);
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
  } finally { await host.close(); registry.close(); removeAccountTestRoot(root); }
}, 60_000);

test("console registration and binding reach the Agent tool and durable robot delivery", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-robot-console-flow-")));
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  const paths = resolvePaths(join(root, "data"));
  const registry = Registry.open(paths.registryDb);
  const credentials = CredentialStore.open(paths.credentialsFile);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  let consoleHost: Awaited<ReturnType<typeof startAdminConsole>> | undefined;
  let runtime: RuntimeHost | undefined;
  let scheduler: AnnouncementScheduler | undefined;
  const token = "fixture-console-auth-not-real";
  const webhookToken = "fake-webhook-console-flow-0123456789";
  const secret = "SECfakeconsoleflow0123456789";
  const posted: Array<Record<string, any>> = [];
  try {
    consoleHost = await startAdminConsole({ paths, hostname: "127.0.0.1", port: 0, token });
    const html = await (await fetch(consoleHost.origin)).text();
    // The served shell is the generated V2 client; robot management itself is
    // exercised through its API below, never through legacy bundle markup.
    expect(html).toContain("VoxLoom 控制台");
    expect(html).toContain('src="/assets/console.js"');
    const write = async (path: string, body: Record<string, unknown>) => {
      const response = await fetch(consoleHost!.origin + "/api/admin/v1" + path, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, origin: consoleHost!.origin, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.ok).toBe(true);
      return await response.json() as Record<string, any>;
    };
    const agent = await write("/agents", { displayName: "发布助手", modelId: "fixture:model" });
    const robot = await write("/robots", {
      displayName: "发布通知群", securityMode: "sign",
      accessToken: `https://oapi.dingtalk.com/robot/send?access_token=${webhookToken}`, secret,
    });
    expect(JSON.stringify(robot)).not.toContain(webhookToken);
    expect(JSON.stringify(robot)).not.toContain(secret);
    const bound = await write("/robot-bindings", {
      agentId: agent.agentId, robotId: robot.robotId,
      confirmMode: "intent", requesterHourlyQuota: 10, dailyCap: 100,
    });
    expect(bound.binding.agentId).toBe(agent.agentId);
    expect(bound.impact.message).toContain("都可以请求");

    registry.createConnection({ connectionId: "fixture", displayName: "Fixture", clientId: "fixture", robotCode: "fixture", secretRef: "fixture", secretGeneration: 1 });
    registry.discover({ provider: "dingtalk", connectionId: "fixture", conversationId: "source-group", conversationKind: "group", displayName: "发起会话", seenAt: Date.now() });
    const installation = registry.bindGroup("fixture", "source-group", agent.agentId, null);
    mkdirSync(paths.runtimeDataDir, { recursive: true });
    writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
      schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
      catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
    }));
    const requests: llmGateway.ModelRequest[] = [];
    runtime = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: { async *astream(request) {
      requests.push(request);
      if (!request.messages.some(item => item.role === "tool")) {
        yield* call("robot_push.send", { robot: "发布通知群", title: "分析完成", text: "这是本地集成测试的分析结论。", links: [{ title: "查看详情", url: "https://example.com/report" }] }, "console-push");
      } else { yield* done; }
    } } });
    const result = await runtime.run({
      agentId: agent.agentId, skills: [], instructionRevision: agent.revision,
      correlationId: "console-flow", sessionScopeId: "console-flow", workspaceId: installation.workspaceId,
      requestedCapabilities: ["read"], modelId: agent.modelId, instructions: ["Push only as requested."],
      message: "分析完成后把结论推送到发布通知群", limits: { max_wall_seconds: 30, max_effects: 16 },
      hostGrant: { source: "conversation", sourceId: "fixture-inbox", installationId: installation.installationId, senderId: "requester", senderDisplayName: "测试发起人", requestText: "分析完成后把结论推送到发布通知群" },
    });
    expect(result.status).toBe("completed");
    const toolResults = requests.findLast(request => request.purpose !== "completion_confirmation")!.messages.filter(item => item.role === "tool").map(item => JSON.parse(String(item.content)));
    expect(toolResults).toEqual([expect.objectContaining({ status: "completed", output: expect.objectContaining({ status: "queued" }) })]);
    const queued = registry.announcements().list().find(item => item.origin === "agent_request")!;
    expect(queued.status).toBe("queued");
    expect(queued.targets[0]).toMatchObject({ kind: "robot", robotId: robot.robotId });
    scheduler = new AnnouncementScheduler({
      registry, workspaces, workerId: "console-flow-delivery", leaseMs: 30_000, maxAttempts: 5,
      knownSecrets: () => credentials.redactionSecrets(),
      channels: { async send() { throw new Error("this explicit push must not need a confirmation message"); } },
      robots: new RobotDeliverySink({ registry, credentials, transport: async (_url, init) => {
        posted.push(JSON.parse(String(init.body)));
        return { status: 200, text: async () => '{"errcode":0,"errmsg":"ok"}' };
      } }),
    });
    await scheduler.tick();
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ msgtype: "actionCard", actionCard: { singleURL: "https://example.com/report" } });
    expect(JSON.stringify(posted)).not.toContain(webhookToken);
    expect(registry.announcements().get(queued.announcementId)?.status).toBe("completed");
    expect(workspaces.open(installation).listConversationMessages().some(item => item.text.includes("已推送到群机器人"))).toBe(true);
  } finally {
    await scheduler?.stop();
    await runtime?.close();
    await consoleHost?.stop();
    workspaces.close(); registry.close(); removeAccountTestRoot(root);
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
}, 60_000);

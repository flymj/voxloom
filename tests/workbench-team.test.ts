import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WorkbenchAdapter } from "../src/channels/workbench/adapter.ts";
import { ensureWorkbenchConnection } from "../src/channels/workbench/ensure.ts";
import {
  workbenchConversationId,
} from "../src/channels/workbench/model.ts";
import {
  parseWorkbenchMention,
  parseWorkbenchTeamDecision,
  resolveWorkbenchTeammate,
  workbenchHandoffNote,
  workbenchPeerTaskText,
  workbenchTeamInstruction,
  workbenchTeamRouteInstruction,
} from "../src/channels/workbench/team.ts";
import { CAPABILITY_MISSING_TEXT } from "../src/accounts/agent-capability.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import type { AgentDefinition, ChannelEvent } from "../src/domain.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { FakeRuntime } from "./helpers/dispatch-fixture.ts";

const roots: string[] = [];
const live: Array<{ adapter: WorkbenchAdapter; connectionId: string }> = [];
const closers: Array<() => void> = [];

afterEach(async () => {
  for (const item of live.splice(0)) {
    await item.adapter.disconnect(item.connectionId);
  }
  for (const close of closers.splice(0)) close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function agent(name: string, id = crypto.randomUUID()): AgentDefinition {
  return {
    agentId: id,
    displayName: name,
    serviceProfile: { portrait: "engineering", specialty: "", tagline: "", intro: "", example: "" },
    instructions: `${name} 负责自己的事。`,
    modelId: "fixture:model",
    memoryModelId: null,
    backupModelId: null,
    a2aCardUrl: "",
    a2aAuth: "none" as const,
    a2aSkills: [],
    a2aPublished: false,
    workspaceDirectories: [{ kind: "home", path: "", access: "read_write", isDefault: true }],
    mcpServers: [],
    readOnly: false,
    continuousTask: { enabled: false },
    thinkingEffort: null,
    limits: {
      maxConcurrentTasks: null,
      maxChildAgentsPerTask: null,
      maxTaskRuntimeSeconds: null,
      maxChildRuntimeSeconds: null,
      maxToolCallsPerTask: null,
    },
    knowloomKbs: [],
    discloseKnowledgeSources: false,
    discloseCodePaths: false,
    pzoneAccess: "off",
    dreamTime: null,
    kind: "local" as const,
    qcaAgentId: "",
    qcaEnvironmentId: "",
    skills: [],
    enabled: true,
    revision: 1,
  };
}

test("parses @mentions and team-route JSON without touching IM channels", () => {
  const lead = agent("幕僚长");
  const coder = agent("研发助手");
  expect(parseWorkbenchMention("@研发助手 看一下发布流程")).toEqual({
    token: "研发助手",
    rest: "看一下发布流程",
  });
  expect(resolveWorkbenchTeammate([lead, coder], "研发", lead.agentId)?.displayName)
    .toBe("研发助手");
  expect(parseWorkbenchTeamDecision(
    '{"action":"delegate","agentId":"' + coder.agentId + '","brief":"修 CI","note":"交给研发"}',
  )).toEqual({
    action: "delegate",
    agentId: coder.agentId,
    brief: "修 CI",
    note: "交给研发",
  });
  expect(parseWorkbenchTeamDecision("plain answer")).toEqual({ action: "handle" });
  expect(workbenchPeerTaskText("幕僚长", "修 CI")).toContain("幕僚长 委派");
  expect(workbenchHandoffNote("研发助手", "修 CI")).toContain("研发助手");
});

test("operator @mention hands work to a teammate and copies the answer back", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-workbench-team-"));
  roots.push(root);
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  const credentials = CredentialStore.open(paths.credentialsFile);
  const inbound: ChannelEvent[] = [];
  const connection = ensureWorkbenchConnection(registry, credentials);
  const adapter = new WorkbenchAdapter({
    credentials,
    acceptInbound: async (event) => {
      inbound.push(event);
      const accepted = registry.acceptEvent(event);
      return { inboxId: accepted.inboxId, duplicate: !accepted.inserted };
    },
    listen: { enabled: false },
    registry,
    workspaces,
  });
  const runtime = new FakeRuntime();
  const originalRun = runtime.run.bind(runtime);
  runtime.run = async (input, options) => {
    if (input.sessionScopeId.endsWith("team-route")) {
      return {
        correlationId: input.correlationId,
        runtimeSessionId: `session:${input.sessionScopeId}`,
        runtimeRunId: `run:${input.correlationId}`,
        status: "completed",
        resultText: '{"action":"handle"}',
        errorText: "",
      };
    }
    return await originalRun(input, options);
  };
  try {
    await adapter.connect(connection);
    live.push({ adapter, connectionId: connection.connectionId });
    const lead = registry.createAgent({
      displayName: "幕僚长",
      instructions: "协调同事。",
      modelId: "fixture:model",
    });
    const coder = registry.createAgent({
      displayName: "研发助手",
      instructions: "处理代码。",
      modelId: "fixture:model",
    });
    adapter.openAgentThread(connection.connectionId, lead.agentId);
    adapter.openAgentThread(connection.connectionId, coder.agentId);
    const dispatcher = new Dispatcher({
      registry,
      runtime,
      channels: adapter,
      workbench: adapter,
      workerId: "workbench-team",
      leaseMs: 1_000,
      maxAttempts: 3,
      workspaces,
    });
    await adapter.ingest({
      connectionId: connection.connectionId,
      conversationId: workbenchConversationId(lead.agentId),
      text: "@研发助手 检查发布流程",
      conversationTitle: "幕僚长",
    });
    await dispatcher.tick();
    expect(inbound.some((event) =>
      event.conversationId === workbenchConversationId(coder.agentId) &&
      event.senderId === lead.agentId &&
      event.replyToConversationId === workbenchConversationId(lead.agentId)
    )).toBe(true);
    await dispatcher.tick();
    await dispatcher.tick();
    const leadMessages = workspaces.open(
      registry.findInstallation(
        "workbench",
        connection.connectionId,
        workbenchConversationId(lead.agentId),
      )!,
    ).listConversationMessages();
    expect(leadMessages.some((message) => message.text.includes("已转交给 研发助手"))).toBe(true);
    expect(leadMessages.some((message) =>
      message.actorId === coder.agentId && message.direction === "assistant"
    )).toBe(true);
  } finally {
    workspaces.close();
    registry.close();
  }
});

test("current Agent can delegate to a teammate without an @mention", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-workbench-delegate-"));
  roots.push(root);
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  const credentials = CredentialStore.open(paths.credentialsFile);
  const inbound: ChannelEvent[] = [];
  const connection = ensureWorkbenchConnection(registry, credentials);
  const adapter = new WorkbenchAdapter({
    credentials,
    acceptInbound: async (event) => {
      inbound.push(event);
      const accepted = registry.acceptEvent(event);
      return { inboxId: accepted.inboxId, duplicate: !accepted.inserted };
    },
    listen: { enabled: false },
    registry,
    workspaces,
  });
  const lead = registry.createAgent({
    displayName: "幕僚长",
    instructions: "协调同事。",
    modelId: "fixture:model",
  });
  const coder = registry.createAgent({
    displayName: "研发助手",
    instructions: "处理代码。",
    modelId: "fixture:model",
  });
  const runtime = new FakeRuntime();
  const analysisCalls: typeof runtime.calls = [];
  const originalRun = runtime.run.bind(runtime);
  runtime.run = async (input, options) => {
    if (input.sessionScopeId.endsWith("team-route")) {
      analysisCalls.push(input);
      return {
        correlationId: input.correlationId,
        runtimeSessionId: `session:${input.sessionScopeId}`,
        runtimeRunId: `run:${input.correlationId}`,
        status: "completed" as const,
        resultText: JSON.stringify({
          action: "delegate",
          agentId: coder.agentId,
          brief: "检查发布流程",
          note: "这件事交给研发助手。",
        }),
        errorText: "",
      };
    }
    return await originalRun(input, options);
  };
  try {
    await adapter.connect(connection);
    live.push({ adapter, connectionId: connection.connectionId });
    adapter.openAgentThread(connection.connectionId, lead.agentId);
    adapter.openAgentThread(connection.connectionId, coder.agentId);
    const dispatcher = new Dispatcher({
      registry,
      runtime,
      channels: adapter,
      workbench: adapter,
      workerId: "workbench-delegate",
      leaseMs: 1_000,
      maxAttempts: 3,
      workspaces,
    });
    await adapter.ingest({
      connectionId: connection.connectionId,
      conversationId: workbenchConversationId(lead.agentId),
      text: "仓库发布流程要怎么改？",
      conversationTitle: "幕僚长",
    });
    await dispatcher.tick();
    const installation = registry.findInstallation(
      "workbench", connection.connectionId, workbenchConversationId(lead.agentId),
    )!;
    expect(analysisCalls).toHaveLength(1);
    expect(analysisCalls[0]).toMatchObject({
      agentId: lead.agentId,
      telemetry: { source: "analysis", installationId: installation.installationId },
    });
    expect(analysisCalls[0]).not.toHaveProperty("hostGrant");
    expect(analysisCalls[0]).not.toHaveProperty("telemetry.taskId");
    expect(analysisCalls[0]).not.toHaveProperty("telemetry.attemptId");
    expect(inbound.some((event) =>
      event.conversationId === workbenchConversationId(coder.agentId) &&
      event.text.includes("检查发布流程")
    )).toBe(true);
    await dispatcher.tick();
    await dispatcher.tick();
    const leadMessages = workspaces.open(
      registry.findInstallation(
        "workbench",
        connection.connectionId,
        workbenchConversationId(lead.agentId),
      )!,
    ).listConversationMessages();
    expect(leadMessages.some((message) => message.text.includes("研发助手"))).toBe(true);
  } finally {
    workspaces.close();
    registry.close();
  }
});

// Shared setup for the two remote-Agent roster tests. The rule that makes a
// remote Agent ineligible as a teammate lives on canFrontConversation; what is
// worth repeating here is that adapter.connect below can throw, so teardown is
// registered with the module-level closers rather than left to a test's finally.
async function teamWithRemoteAgent(workerId: string) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-workbench-remote-"));
  roots.push(root);
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  closers.push(() => {
    workspaces.close();
    registry.close();
  });
  const credentials = CredentialStore.open(paths.credentialsFile);
  const inbound: ChannelEvent[] = [];
  const connection = ensureWorkbenchConnection(registry, credentials);
  const adapter = new WorkbenchAdapter({
    credentials,
    acceptInbound: async (event) => {
      inbound.push(event);
      const accepted = registry.acceptEvent(event);
      return { inboxId: accepted.inboxId, duplicate: !accepted.inserted };
    },
    listen: { enabled: false },
    registry,
    workspaces,
  });
  const lead = registry.createAgent({
    displayName: "幕僚长",
    instructions: "协调同事。",
    modelId: "fixture:model",
  });
  const coder = registry.createAgent({
    displayName: "研发助手",
    instructions: "处理代码。",
    modelId: "fixture:model",
  });
  const remote = registry.createAgent({
    displayName: "远端编码专家",
    instructions: "在远端环境里执行编码工作。",
    modelId: "fixture:model",
    kind: "qca",
    qcaAgentId: "agent_00o8tennlspa8gg24bn9",
    qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
  });
  await adapter.connect(connection);
  live.push({ adapter, connectionId: connection.connectionId });
  adapter.openAgentThread(connection.connectionId, lead.agentId);
  adapter.openAgentThread(connection.connectionId, coder.agentId);
  return { registry, workspaces, adapter, connection, inbound, lead, coder, remote, workerId };
}

test("does not offer a remote Agent to either workbench team roster", async () => {
  const value = await teamWithRemoteAgent("workbench-roster");
  const runtime = new FakeRuntime();
  const originalRun = runtime.run.bind(runtime);
  // The override returns without calling originalRun, so FakeRuntime.calls never
  // sees the team-route input. Capture its instruction here instead.
  let teamRouteRoster = "";
  runtime.run = async (input, options) => {
    if (input.sessionScopeId.endsWith("team-route")) {
      teamRouteRoster = input.instructions.join("\n");
      return {
        correlationId: input.correlationId,
        runtimeSessionId: `session:${input.sessionScopeId}`,
        runtimeRunId: `run:${input.correlationId}`,
        status: "completed" as const,
        resultText: '{"action":"handle"}',
        errorText: "",
      };
    }
    return await originalRun(input, options);
  };
  const dispatcher = new Dispatcher({
    registry: value.registry,
    runtime,
    channels: value.adapter,
    workbench: value.adapter,
    workerId: value.workerId,
    leaseMs: 1_000,
    maxAttempts: 3,
    workspaces: value.workspaces,
  });
  await value.adapter.ingest({
    connectionId: value.connection.connectionId,
    conversationId: workbenchConversationId(value.lead.agentId),
    text: "仓库发布流程要怎么改？",
    conversationTitle: "幕僚长",
  });
  await dispatcher.tick();

  // The local teammate stays available; only the remote Agent is withdrawn.
  expect(teamRouteRoster).toContain(value.coder.displayName);
  expect(teamRouteRoster).not.toContain(value.remote.displayName);
  expect(teamRouteRoster).not.toContain(value.remote.agentId);

  const operatorFacing = runtime.calls
    .flatMap((call) => call.instructions)
    .find((instruction) => instruction.startsWith("WORKBENCH_TEAM")) ?? "";
  expect(operatorFacing).toContain(value.coder.displayName);
  expect(operatorFacing).not.toContain(value.remote.displayName);
  expect(operatorFacing).not.toContain(value.remote.agentId);
});

test("does not hand work to a remote Agent the team-route model named anyway", async () => {
  const value = await teamWithRemoteAgent("workbench-remote-handoff");
  const runtime = new FakeRuntime();
  const originalRun = runtime.run.bind(runtime);
  runtime.run = async (input, options) => {
    if (input.sessionScopeId.endsWith("team-route")) {
      return {
        correlationId: input.correlationId,
        runtimeSessionId: `session:${input.sessionScopeId}`,
        runtimeRunId: `run:${input.correlationId}`,
        status: "completed" as const,
        resultText: JSON.stringify({
          action: "delegate",
          agentId: value.remote.agentId,
          brief: "在远端实现 isPalindrome。",
          note: "这件事交给远端编码专家。",
        }),
        errorText: "",
      };
    }
    return await originalRun(input, options);
  };
  const dispatcher = new Dispatcher({
    registry: value.registry,
    runtime,
    channels: value.adapter,
    workbench: value.adapter,
    workerId: value.workerId,
    leaseMs: 1_000,
    maxAttempts: 3,
    workspaces: value.workspaces,
  });
  const posted = await value.adapter.ingest({
    connectionId: value.connection.connectionId,
    conversationId: workbenchConversationId(value.lead.agentId),
    text: "请在远端实现一个 isPalindrome 函数。",
    conversationTitle: "幕僚长",
  });
  await dispatcher.tick();

  // Three assertions for three distinct faults. lastError and status catch the
  // one seen in production: openAgentThread throws, the error is classified
  // retryable and the message is parked. getRun would not — it is still null on
  // the first attempt because the backoff grows, and production needed five
  // attempts to reach a terminal receipt.
  const inbox = value.registry.getInbox(posted.inboxId)!;
  expect(inbox.lastError).toBe("");
  expect(inbox.status).toBe("completed");
  // The only assertion that catches the handoff *succeeding*. Remove the
  // Registry guard as well and the throw disappears: lastError stays empty, the
  // inbox completes, a note is retained under the facade, and nothing else here
  // moves.
  expect(value.inbound.some((event) =>
    event.conversationId === workbenchConversationId(value.remote.agentId)
  )).toBe(false);
  const leadMessages = value.workspaces.open(
    value.registry.findInstallation(
      "workbench",
      value.connection.connectionId,
      workbenchConversationId(value.lead.agentId),
    )!,
  ).listConversationMessages();
  expect(leadMessages.some((message) => message.direction === "assistant")).toBe(true);
});

test("the teammate rosters describe peers from their public profile and never from their private instructions", () => {
  const agent = (agentId: string, displayName: string, intro: string) => ({
    agentId, displayName, instructions: `PRIVATE-${agentId} 绝不外传的内部指令`,
    serviceProfile: { portrait: "engineering", specialty: "", tagline: "", intro, example: "" },
  }) as unknown as AgentDefinition;
  const current = agent("me", "幕僚长", "");
  const mates = [agent("coder", "研发助手", "负责代码实现和评审。"), agent("blank", "空白同事", "")];
  for (const text of [workbenchTeamInstruction(current, mates), workbenchTeamRouteInstruction(current, mates)]) {
    expect(text).toContain("负责代码实现和评审。");
    expect(text).toContain(CAPABILITY_MISSING_TEXT);
    expect(text).not.toContain("PRIVATE-");
    expect(text).not.toContain("绝不外传");
  }
});

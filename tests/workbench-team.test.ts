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
} from "../src/channels/workbench/team.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import type { AgentDefinition, ChannelEvent } from "../src/domain.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { FakeRuntime } from "./helpers/dispatch-fixture.ts";

const roots: string[] = [];
const live: Array<{ adapter: WorkbenchAdapter; connectionId: string }> = [];

afterEach(async () => {
  for (const item of live.splice(0)) {
    await item.adapter.disconnect(item.connectionId);
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function agent(name: string, id = crypto.randomUUID()): AgentDefinition {
  return {
    agentId: id,
    displayName: name,
    instructions: `${name} 负责自己的事。`,
    modelId: "fixture:model",
    capabilityPacks: ["assistant"] as AgentDefinition["capabilityPacks"],
    codingExecutionMode: "background" as const,
    limits: {
      maxConcurrentTasks: null,
      maxChildAgentsPerTask: null,
      maxTaskRuntimeSeconds: null,
      maxChildRuntimeSeconds: null,
      maxToolCallsPerTask: null,
    },
    knowloomKbs: [],
    dreamTime: null,
    kind: "local" as const,
    qcaAgentId: "",
    qcaEnvironmentId: "",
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
      capabilityPacks: ["assistant"],
    });
    const coder = registry.createAgent({
      displayName: "研发助手",
      instructions: "处理代码。",
      modelId: "fixture:model",
      capabilityPacks: ["assistant"],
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
    capabilityPacks: ["assistant"],
  });
  const coder = registry.createAgent({
    displayName: "研发助手",
    instructions: "处理代码。",
    modelId: "fixture:model",
    capabilityPacks: ["assistant"],
  });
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

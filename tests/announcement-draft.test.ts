import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AdminService } from "../src/admin/admin-service.ts";
import { RuntimeAnnouncementDraftPort, type AnnouncementDraftInput } from "../src/announcements/draft-service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import type { GenericRunInput } from "../src/runtime/runtime-host.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("announcement draft sends the selected Agent thinking effort to Runtime", async () => {
  const calls: GenericRunInput[] = [];
  const port = new RuntimeAnnouncementDraftPort({
    async run(input) {
      calls.push(input);
      return {
        correlationId: input.correlationId,
        runtimeSessionId: "session-draft",
        runtimeRunId: "run-draft",
        status: "completed",
        resultText: "## 发布内容",
        errorText: "",
      };
    },
  });
  const agentId = crypto.randomUUID();
  const draft = await port.generate({
    correlationId: "draft-thinking",
    agent: {
      agentId,
      revision: 2,
      displayName: "发布助手",
      instructions: "简明写作",
      modelId: "fixture:model",
      thinkingEffort: "medium",
    },
    prompt: "发布更新",
    targets: [
      { displayName: "产品群", conversationKind: "group" },
      { displayName: "开发群", conversationKind: "group" },
    ],
  });

  expect(draft).toBe("## 发布内容");
  expect(calls[0]?.thinkingEffort).toBe("medium");
  expect(calls[0]).toMatchObject({ agentId, telemetry: { source: "analysis" } });
  expect(calls[0]).not.toHaveProperty("telemetry.installationId");
  expect(calls[0]).not.toHaveProperty("telemetry.taskId");
  expect(calls[0]).not.toHaveProperty("telemetry.attemptId");
  expect(calls[0]).not.toHaveProperty("hostGrant");
});

function fixture(output = "## VoxLoom 2.0\n\n欢迎升级。") {
  const root = mkdtempSync(join(tmpdir(), "voxloom-announcement-draft-"));
  roots.push(root);
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  const credentials = CredentialStore.open(paths.credentialsFile);
  const agent = registry.createAgent({
    displayName: "发布助手",
    instructions: "表达清晰，突出升级价值。",
    modelId: "fixture:model",
    capabilityPacks: ["assistant"],
  });
  const foreignAgent = registry.createAgent({
    displayName: "其他助手",
    instructions: "Answer.",
    modelId: "fixture:model",
  });
  registry.createConnection({
    connectionId: "connection-1",
    displayName: "DingTalk",
    clientId: "announcement-client-1",
    robotCode: "robot-1",
    secretRef: "dingtalk/announcement",
    secretGeneration: 1,
  });
  const makeInstallation = (
    conversationId: string,
    conversationKind: "group" | "direct",
    agentId: string,
  ) => {
    registry.discover({
      provider: "dingtalk",
      connectionId: "connection-1",
      conversationId,
      conversationKind,
      displayName: conversationId === "group-a" ? "产品更新群" : "一对一沟通",
      seenAt: 10,
    });
    const installation = registry.bindGroup(
      "connection-1",
      conversationId,
      agentId,
      null,
    );
    registry.acceptEvent({
      provider: "dingtalk",
      connectionId: "connection-1",
      transportEventId: `event-${conversationId}`,
      conversationId,
      conversationKind,
      conversationTitle: conversationId,
      senderId: `sender-${conversationId}`,
      senderDisplayName: "成员",
      mentioned: true,
      messageType: "text",
      text: "历史私聊内容不得进入广播草稿",
      occurredAt: 10,
      receivedAt: 10,
    });
    return installation;
  };
  const group = makeInstallation("group-a", "group", agent.agentId);
  const direct = makeInstallation("direct-a", "direct", agent.agentId);
  const foreign = makeInstallation("group-foreign", "group", foreignAgent.agentId);
  const generated: AnnouncementDraftInput[] = [];
  const service = new AdminService({
    registry,
    workspaces,
    credentials,
    announcementDraft: {
      async generate(input) {
        generated.push(input);
        return output;
      },
    },
  });
  return {
    registry,
    workspaces,
    service,
    agent,
    group,
    direct,
    foreign,
    generated,
  };
}

describe("Agent announcement drafts", () => {
  test("freezes active same-Agent targets without exposing conversation history", async () => {
    const value = fixture();
    try {
      value.registry.discover({
        provider: "dingtalk",
        connectionId: "connection-1",
        conversationId: "group-without-address",
        conversationKind: "group",
        displayName: "尚无可信地址",
        seenAt: 10,
      });
      value.registry.bindGroup(
        "connection-1",
        "group-without-address",
        value.agent.agentId,
        null,
      );
      expect(value.service.listAnnouncementTargets(value.agent.agentId)).toEqual([
        expect.objectContaining({
          installationId: value.group.installationId,
          displayName: "产品更新群",
          conversationKind: "group",
        }),
        expect.objectContaining({
          installationId: value.direct.installationId,
          displayName: "一对一沟通",
          conversationKind: "direct",
        }),
      ]);

      const draft = await value.service.createAnnouncementDraft({
        commandId: "draft-command",
        agentId: value.agent.agentId,
        installationIds: [
          value.group.installationId,
          value.direct.installationId,
        ],
        prompt: "发布 VoxLoom 2.0，突出异步任务更稳定",
      });

      expect(draft).toMatchObject({
        agentId: value.agent.agentId,
        agentRevision: value.agent.revision,
        status: "draft",
        body: "## VoxLoom 2.0\n\n欢迎升级。",
        targetCount: 2,
      });
      expect(value.generated).toHaveLength(1);
      expect(value.generated[0]).toEqual({
        correlationId: draft.announcementId,
        agent: {
          agentId: value.agent.agentId,
          revision: value.agent.revision,
          displayName: "发布助手",
          instructions: "表达清晰，突出升级价值。",
          modelId: "fixture:model",
          thinkingEffort: null,
        },
        prompt: "发布 VoxLoom 2.0，突出异步任务更稳定",
        targets: [
          { displayName: "产品更新群", conversationKind: "group" },
          { displayName: "一对一沟通", conversationKind: "direct" },
        ],
      });
      const serialized = JSON.stringify(value.generated[0]);
      expect(serialized).not.toContain("历史私聊内容");
      expect(serialized).not.toContain("codingWorkspace");
      expect(serialized).not.toContain("rootPath");
    } finally {
      value.workspaces.close();
      value.registry.close();
    }
  });

  test("rejects foreign targets and empty model output before creating a draft", async () => {
    const foreign = fixture();
    try {
      await expect(foreign.service.createAnnouncementDraft({
        commandId: "foreign-command",
        agentId: foreign.agent.agentId,
        installationIds: [foreign.foreign.installationId],
        prompt: "不应发送",
      })).rejects.toThrow("not bound to the selected Agent");
      expect(foreign.generated).toHaveLength(0);
      expect(foreign.registry.announcements().list()).toEqual([]);
    } finally {
      foreign.workspaces.close();
      foreign.registry.close();
    }

    const empty = fixture("   ");
    try {
      await expect(empty.service.createAnnouncementDraft({
        commandId: "empty-command",
        agentId: empty.agent.agentId,
        installationIds: [empty.group.installationId],
        prompt: "生成空内容",
      })).rejects.toThrow("empty announcement draft");
      expect(empty.registry.announcements().list()).toEqual([]);
    } finally {
      empty.workspaces.close();
      empty.registry.close();
    }
  });

  test("rejects a draft command id already used by another announcement event", async () => {
    const value = fixture();
    try {
      const draft = await value.service.createAnnouncementDraft({
        commandId: "first-draft",
        agentId: value.agent.agentId,
        installationIds: [value.group.installationId],
        prompt: "首次草稿",
      });
      value.service.confirmAnnouncement({
        commandId: "shared-command",
        announcementId: draft.announcementId,
        expectedRevision: draft.revision,
      });

      await expect(value.service.createAnnouncementDraft({
        commandId: "shared-command",
        agentId: value.agent.agentId,
        installationIds: [value.group.installationId],
        prompt: "不得错误重放成旧广播",
      })).rejects.toThrow("conflicts with another event");
      expect(value.generated).toHaveLength(1);
    } finally {
      value.workspaces.close();
      value.registry.close();
    }
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { AnnouncementScheduler } from "../src/announcements/scheduler.ts";
import { ChannelSendError, type MessageTarget } from "../src/channels/contracts.ts";
import { resolvePaths } from "../src/config/paths.ts";
import type { OutboundMessage } from "../src/domain.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(options: {
  body?: string;
  discloseCodePaths?: boolean;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-announcement-scheduler-"));
  roots.push(root);
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  const agent = registry.createAgent({
    displayName: "版本助手",
    instructions: "发布版本消息。",
    modelId: "fixture:model",
    discloseCodePaths: options.discloseCodePaths ?? false,
  });
  registry.createConnection({
    connectionId: "connection-1",
    displayName: "DingTalk",
    clientId: "scheduler-client",
    robotCode: "robot",
    secretRef: "dingtalk/scheduler",
    secretGeneration: 1,
  });
  const createTarget = (id: string, kind: "group" | "direct") => {
    registry.discover({
      provider: "dingtalk",
      connectionId: "connection-1",
      conversationId: id,
      conversationKind: kind,
      displayName: id,
      seenAt: 1,
    });
    const installation = registry.bindGroup(
      "connection-1",
      id,
      agent.agentId,
      null,
    );
    registry.acceptEvent({
      provider: "dingtalk",
      connectionId: "connection-1",
      transportEventId: `event-${id}`,
      conversationId: id,
      conversationKind: kind,
      conversationTitle: id,
      senderId: `sender-${id}`,
      senderDisplayName: "成员",
      mentioned: true,
      messageType: "text",
      text: "hello",
      occurredAt: 1,
      receivedAt: 1,
    });
    return installation;
  };
  const first = createTarget("group-1", "group");
  const second = createTarget("direct-1", "direct");
  const store = registry.announcements();
  store.createDraft({
    commandId: "create",
    announcementId: "announcement-1",
    agentId: agent.agentId,
    agentRevision: agent.revision,
    agentDisplayName: agent.displayName,
    prompt: "发布 2.0",
    body: options.body ?? "## 2.0 已发布\n\n欢迎更新。",
    targets: [first, second].map((installation, index) => ({
      targetId: `target-${index + 1}`,
      installationId: installation.installationId,
      provider: installation.provider,
      connectionId: installation.connectionId,
      conversationId: installation.conversationId,
      conversationKind: index === 0 ? "group" : "direct",
      senderId: index === 0 ? "sender-group-1" : "sender-direct-1",
      displayName: index === 0 ? "产品群" : "研发同学",
    })),
    now: 10,
  });
  store.confirm({
    commandId: "confirm",
    announcementId: "announcement-1",
    expectedRevision: 1,
    now: 20,
  });
  return { registry, workspaces, store, agent, first, second };
}

describe("announcement scheduler", () => {
  test("delivers targets independently and retains one Agent memory per conversation", async () => {
    const value = fixture();
    const calls: Array<{ target: MessageTarget; message: OutboundMessage }> = [];
    let directAttempts = 0;
    const scheduler = new AnnouncementScheduler({
      registry: value.registry,
      workspaces: value.workspaces,
      channels: {
        async send(target, message) {
          calls.push({ target, message });
          if (target.conversationKind === "direct" && directAttempts++ === 0) {
            throw new ChannelSendError("transient", "temporary outage");
          }
          return {
            providerMessageId: `provider-${target.conversationId}-${directAttempts}`,
            mode: "proactive",
          };
        },
      },
      workerId: "announcement-worker",
      leaseMs: 1_000,
      maxAttempts: 3,
    });
    try {
      expect(await scheduler.tick(100)).toBe(true);
      expect(await scheduler.tick(101)).toBe(true);
      expect(value.store.get("announcement-1")).toMatchObject({
        status: "queued",
        deliveredCount: 1,
        failedCount: 0,
      });
      expect(await scheduler.tick(1_102)).toBe(true);
      expect(value.store.get("announcement-1")).toMatchObject({
        status: "completed",
        deliveredCount: 2,
        failedCount: 0,
      });
      expect(calls.map((call) => call.message)).toEqual([
        { format: "markdown", text: "## 2.0 已发布\n\n欢迎更新。" },
        { format: "markdown", text: "## 2.0 已发布\n\n欢迎更新。" },
        { format: "markdown", text: "## 2.0 已发布\n\n欢迎更新。" },
      ]);
      expect(calls[0]?.target).toMatchObject({
        connectionId: "connection-1",
        conversationId: "group-1",
        conversationKind: "group",
        senderId: "sender-group-1",
      });
      for (const installation of [value.first, value.second]) {
        expect(
          value.workspaces.open(installation).listConversationMessages().filter(
            (message) => message.messageType === "announcement",
          ),
        ).toEqual([
          expect.objectContaining({
            direction: "assistant",
            actorId: value.agent.agentId,
            actorDisplayName: "版本助手",
            text: "## 2.0 已发布\n\n欢迎更新。",
          }),
        ]);
      }
      expect(await scheduler.tick(2_000)).toBe(false);
    } finally {
      value.workspaces.close();
      value.registry.close();
    }
  });

  test("sanitizes delivery with the frozen Agent disclosure policy", async () => {
    const machinePath = `${homedir()}/private/announcement.txt`;
    const value = fixture({
      discloseCodePaths: true,
      body: [
        "```",
        "include /etc/nginx/nginx.conf;",
        `state = ${machinePath}`,
        "token=announcement-secret",
        "```",
      ].join("\n"),
    });
    value.registry.updateAgent(value.agent.agentId, value.agent.revision, {
      discloseCodePaths: false,
    });
    const sent: OutboundMessage[] = [];
    const scheduler = new AnnouncementScheduler({
      registry: value.registry,
      workspaces: value.workspaces,
      channels: {
        async send(_target, message) {
          sent.push(message);
          return { providerMessageId: "provider-safe", mode: "proactive" };
        },
      },
      workerId: "announcement-worker",
      leaseMs: 1_000,
      maxAttempts: 3,
      knownSecrets: () => ["announcement-secret"],
    });
    try {
      expect(await scheduler.tick(100)).toBe(true);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.text).toContain("/etc/nginx/nginx.conf");
      expect(sent[0]?.text).toContain("本地文件");
      expect(sent[0]?.text).not.toContain(machinePath);
      expect(sent[0]?.text).not.toContain("announcement-secret");
      const retained = value.workspaces.open(value.first).listConversationMessages()
        .filter((message) => message.messageType === "announcement");
      expect(retained[0]?.text).toBe(sent[0]?.text);
    } finally {
      value.workspaces.close();
      value.registry.close();
    }
  });

  test("dead-letters permanent failures without changing successful targets", async () => {
    const value = fixture();
    const scheduler = new AnnouncementScheduler({
      registry: value.registry,
      workspaces: value.workspaces,
      channels: {
        async send(target) {
          if (target.conversationKind === "direct") {
            throw new ChannelSendError("permanent", "recipient blocked the bot");
          }
          return { providerMessageId: "group-receipt", mode: "proactive" };
        },
      },
      workerId: "announcement-worker",
      leaseMs: 1_000,
      maxAttempts: 3,
    });
    try {
      await scheduler.tick(100);
      await scheduler.tick(101);
      expect(value.store.get("announcement-1")).toMatchObject({
        status: "partial",
        deliveredCount: 1,
        failedCount: 1,
        targets: [
          expect.objectContaining({ status: "delivered" }),
          expect.objectContaining({
            status: "dead_letter",
            lastError: "recipient blocked the bot",
          }),
        ],
      });
      expect(
        value.workspaces.open(value.second).listConversationMessages().filter(
          (message) => message.messageType === "announcement",
        ),
      ).toEqual([]);
    } finally {
      value.workspaces.close();
      value.registry.close();
    }
  });

  test("recovers Agent memory after delivery without sending the provider message twice", async () => {
    const value = fixture();
    const calls: MessageTarget[] = [];
    let failMemoryOnce = true;
    const scheduler = new AnnouncementScheduler({
      registry: value.registry,
      workspaces: {
        open(installation) {
          if (
            installation.installationId === value.first.installationId &&
            failMemoryOnce
          ) {
            failMemoryOnce = false;
            throw new Error("workspace temporarily unavailable");
          }
          return value.workspaces.open(installation);
        },
      },
      channels: {
        async send(target) {
          calls.push(target);
          return { providerMessageId: "provider-once", mode: "proactive" };
        },
      },
      workerId: "announcement-worker",
      leaseMs: 1_000,
      maxAttempts: 3,
    });
    try {
      expect(await scheduler.tick(100)).toBe(true);
      expect(value.store.get("announcement-1")?.targets[0]).toMatchObject({
        status: "delivered",
        memoryRetained: false,
      });
      expect(calls).toHaveLength(1);

      expect(await scheduler.tick(101)).toBe(true);
      expect(await scheduler.tick(102)).toBe(true);
      expect(value.store.get("announcement-1")?.targets[0]).toMatchObject({
        status: "delivered",
        memoryRetained: true,
      });
      expect(calls).toHaveLength(2);
      expect(calls.filter((target) => target.conversationId === "group-1"))
        .toHaveLength(1);
      expect(
        value.workspaces.open(value.first).listConversationMessages().filter(
          (message) => message.messageType === "announcement",
        ),
      ).toHaveLength(1);
    } finally {
      value.workspaces.close();
      value.registry.close();
    }
  });
});

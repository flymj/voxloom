import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Registry } from "../src/storage/registry.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-announcement-store-"));
  roots.push(root);
  const registry = Registry.open(join(root, "registry.sqlite"));
  return { registry, store: registry.announcements() };
}

function targets() {
  return [
    {
      targetId: "target-group",
      installationId: "installation-group",
      provider: "dingtalk" as const,
      connectionId: "connection-1",
      conversationId: "conversation-group",
      conversationKind: "group" as const,
      senderId: "sender-group",
      displayName: "产品群",
    },
    {
      targetId: "target-direct",
      installationId: "installation-direct",
      provider: "feishu" as const,
      connectionId: "connection-2",
      conversationId: "conversation-direct",
      conversationKind: "direct" as const,
      senderId: "sender-direct",
      displayName: "研发同学",
    },
  ];
}

describe("durable Agent announcements", () => {
  test("rebuilds projections from immutable events and deduplicates commands", () => {
    const { registry, store } = fixture();
    try {
      const created = store.createDraft({
        commandId: "command-create",
        announcementId: "announcement-1",
        agentId: "agent-1",
        agentRevision: 7,
        agentDisplayName: "VoxLoom",
        prompt: "发布 2.0 版本",
        body: "## VoxLoom 2.0\n\n欢迎更新。",
        targets: targets(),
        now: 1_000,
      });
      const replayed = store.createDraft({
        commandId: "command-create",
        announcementId: "announcement-1",
        agentId: "agent-1",
        agentRevision: 7,
        agentDisplayName: "VoxLoom",
        prompt: "发布 2.0 版本",
        body: "## VoxLoom 2.0\n\n欢迎更新。",
        targets: targets(),
        now: 1_000,
      });
      expect(replayed).toEqual(created);
      expect(store.listEvents("announcement-1")).toHaveLength(1);

      const edited = store.editDraft({
        commandId: "command-edit",
        announcementId: "announcement-1",
        expectedRevision: 1,
        body: "## VoxLoom 2.0\n\n现在升级，体验更稳定的异步任务。",
        now: 1_100,
      });
      expect(edited.revision).toBe(2);

      const confirmed = store.confirm({
        commandId: "command-confirm",
        announcementId: "announcement-1",
        expectedRevision: 2,
        now: 1_200,
      });
      expect(confirmed.status).toBe("queued");
      expect(confirmed.targets.map((target) => target.status)).toEqual([
        "pending",
        "pending",
      ]);

      const first = store.claimDelivery({
        workerId: "worker-1",
        leaseMs: 1_000,
        now: 1_300,
      });
      expect(first?.target.targetId).toBe("target-group");
      store.settleDelivery({
        announcementId: "announcement-1",
        targetId: "target-group",
        workerId: "worker-1",
        outcome: "delivered",
        providerMessageId: "provider-message-1",
        error: "",
        now: 1_400,
      });
      store.markMemoryRetained({
        announcementId: "announcement-1",
        targetId: "target-group",
        now: 1_450,
      });

      const second = store.claimDelivery({
        workerId: "worker-1",
        leaseMs: 1_000,
        now: 1_500,
      });
      expect(second?.target.targetId).toBe("target-direct");
      store.settleDelivery({
        announcementId: "announcement-1",
        targetId: "target-direct",
        workerId: "worker-1",
        outcome: "permanent_failure",
        providerMessageId: "",
        error: "recipient unavailable",
        now: 1_600,
      });

      const before = store.get("announcement-1");
      expect(before).toMatchObject({
        status: "partial",
        deliveredCount: 1,
        failedCount: 1,
      });
      expect(before?.targets).toEqual([
        expect.objectContaining({
          targetId: "target-group",
          status: "delivered",
          providerMessageId: "provider-message-1",
          memoryRetained: true,
        }),
        expect.objectContaining({
          targetId: "target-direct",
          status: "dead_letter",
          lastError: "recipient unavailable",
        }),
      ]);

      store.rebuildProjection("announcement-1");
      expect(store.get("announcement-1")).toEqual(before);
      expect(store.listEvents("announcement-1").map((event) => event.type)).toEqual([
        "draft_created",
        "draft_edited",
        "confirmed",
        "target_claimed",
        "target_delivered",
        "target_memory_retained",
        "target_claimed",
        "target_dead_lettered",
      ]);
    } finally {
      registry.close();
    }
  });

  test("reclaims expired leases and explicitly retries dead-letter targets", () => {
    const { registry, store } = fixture();
    try {
      store.createDraft({
        commandId: "create-2",
        announcementId: "announcement-2",
        agentId: "agent-1",
        agentRevision: 1,
        agentDisplayName: "Agent",
        prompt: "通知",
        body: "正文",
        targets: [targets()[0]!],
        now: 10,
      });
      store.confirm({
        commandId: "confirm-2",
        announcementId: "announcement-2",
        expectedRevision: 1,
        now: 20,
      });
      expect(store.claimDelivery({ workerId: "worker-a", leaseMs: 10, now: 30 }))
        .not.toBeNull();
      expect(store.claimDelivery({ workerId: "worker-b", leaseMs: 10, now: 35 }))
        .toBeNull();
      expect(store.claimDelivery({ workerId: "worker-b", leaseMs: 10, now: 41 }))
        .toMatchObject({ target: { attemptCount: 2, leaseOwner: "worker-b" } });
      store.settleDelivery({
        announcementId: "announcement-2",
        targetId: "target-group",
        workerId: "worker-b",
        outcome: "permanent_failure",
        providerMessageId: "",
        error: "blocked",
        now: 42,
      });
      const retried = store.retryTarget({
        commandId: "retry-2",
        announcementId: "announcement-2",
        targetId: "target-group",
        now: 50,
      });
      expect(retried.targets[0]).toMatchObject({
        status: "pending",
        attemptCount: 2,
        lastError: "",
      });
    } finally {
      registry.close();
    }
  });
});

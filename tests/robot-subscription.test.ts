import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/storage/registry.ts";
import { RobotSubscriptionRevisionError, type RobotSubscriptionStore } from "../src/ops/robot-subscription.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function openRegistry(label: string) {
  const root = mkdtempSync(join(tmpdir(), `vox-robot-sub-${label}-`));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const registry = Registry.open(join(root, "registry.sqlite"));
  cleanups.push(() => registry.close());
  return registry;
}

describe("RobotSubscriptionStore", () => {
  test("create and get a subscription with defaults", () => {
    const registry = openRegistry("create");
    const store = registry.robotSubscriptions();
    const sub = store.create({
      boardId: "board-1", installationId: "inst-1", agentId: "agent-1", robotId: "robot-1",
      now: 1000,
    });
    expect(sub.subscriptionId).toBeString();
    expect(sub.boardId).toBe("board-1");
    expect(sub.installationId).toBe("inst-1");
    expect(sub.agentId).toBe("agent-1");
    expect(sub.robotId).toBe("robot-1");
    expect(sub.taskScope).toBeNull();
    expect(sub.enabled).toBeTrue();
    expect(sub.revision).toBe(1);
    expect(sub.createdAt).toBe(1000);
    expect(sub.eventFilter.transitions).toContain("completed");
    expect(sub.eventFilter.includeProgress).toBeTrue();
    expect(sub.rateCapPerMinute).toBe(10);
    expect(sub.coalesceWindowMs).toBe(5_000);

    const fetched = store.get(sub.subscriptionId);
    expect(fetched).toEqual(sub);
  });

  test("create with taskScope scopes to a single task", () => {
    const registry = openRegistry("task-scope");
    const store = registry.robotSubscriptions();
    const sub = store.create({
      boardId: "board-1", installationId: "inst-1", agentId: "agent-1",
      taskScope: "task-123", robotId: "robot-1", now: 2000,
    });
    expect(sub.taskScope).toBe("task-123");
  });

  test("CAS: update with correct revision succeeds, wrong revision throws", () => {
    const registry = openRegistry("cas");
    const store = registry.robotSubscriptions();
    const sub = store.create({
      boardId: "board-1", installationId: "inst-1", agentId: "agent-1", robotId: "robot-1", now: 1000,
    });
    expect(sub.revision).toBe(1);

    const updated = store.update({ subscriptionId: sub.subscriptionId, expectedRevision: 1, enabled: false, now: 2000 });
    expect(updated.revision).toBe(2);
    expect(updated.enabled).toBeFalse();
    expect(updated.updatedAt).toBe(2000);

    expect(() => store.update({ subscriptionId: sub.subscriptionId, expectedRevision: 1, enabled: true }))
      .toThrow(RobotSubscriptionRevisionError);
  });

  test("CAS: update event filter and rate cap", () => {
    const registry = openRegistry("filter");
    const store = registry.robotSubscriptions();
    const sub = store.create({
      boardId: "board-1", installationId: "inst-1", agentId: "agent-1", robotId: "robot-1", now: 1000,
    });
    const updated = store.update({
      subscriptionId: sub.subscriptionId, expectedRevision: 1,
      eventFilter: { transitions: ["completed", "failed"], includeProgress: false },
      rateCapPerMinute: 5, coalesceWindowMs: 10_000, now: 2000,
    });
    expect(updated.eventFilter.transitions).toEqual(["completed", "failed"]);
    expect(updated.eventFilter.includeProgress).toBeFalse();
    expect(updated.rateCapPerMinute).toBe(5);
    expect(updated.coalesceWindowMs).toBe(10_000);
  });

  test("disable retains history, stops future queries from listActive", () => {
    const registry = openRegistry("disable");
    const store = registry.robotSubscriptions();
    const sub = store.create({
      boardId: "board-1", installationId: "inst-1", agentId: "agent-1", robotId: "robot-1", now: 1000,
    });
    const active = store.listActive("board-1", "inst-1", "agent-1");
    expect(active.length).toBe(1);

    const disabled = store.disable(sub.subscriptionId, 1, 2000);
    expect(disabled.enabled).toBeFalse();

    const activeAfter = store.listActive("board-1", "inst-1", "agent-1");
    expect(activeAfter.length).toBe(0);

    // Still retrievable by ID
    expect(store.get(sub.subscriptionId)).not.toBeNull();
  });

  test("delete removes the row but respects CAS", () => {
    const registry = openRegistry("delete");
    const store = registry.robotSubscriptions();
    const sub = store.create({
      boardId: "board-1", installationId: "inst-1", agentId: "agent-1", robotId: "robot-1", now: 1000,
    });
    expect(() => store.delete(sub.subscriptionId, 99)).toThrow(RobotSubscriptionRevisionError);
    store.delete(sub.subscriptionId, 1);
    expect(store.get(sub.subscriptionId)).toBeNull();
  });

  test("scope isolation: subscriptions never cross boards or installations", () => {
    const registry = openRegistry("scope");
    const store = registry.robotSubscriptions();
    store.create({ boardId: "board-A", installationId: "inst-A", agentId: "agent-1", robotId: "robot-1", now: 1000 });
    store.create({ boardId: "board-B", installationId: "inst-B", agentId: "agent-1", robotId: "robot-1", now: 1000 });
    store.create({ boardId: "board-A", installationId: "inst-A", agentId: "agent-2", robotId: "robot-2", now: 1000 });

    const scopeA = store.listForScope("board-A", "inst-A");
    expect(scopeA.length).toBe(2);

    const scopeB = store.listForScope("board-B", "inst-B");
    expect(scopeB.length).toBe(1);

    const activeAgent1A = store.listActive("board-A", "inst-A", "agent-1");
    expect(activeAgent1A.length).toBe(1);
    expect(activeAgent1A[0]!.agentId).toBe("agent-1");

    // A subscription from board-B is not visible in board-A scope
    const crossScope = store.listForScope("board-A", "inst-B");
    expect(crossScope.length).toBe(0);
  });

  test("unique constraint prevents duplicate (board, installation, agent, taskScope, robot)", () => {
    const registry = openRegistry("unique");
    const store = registry.robotSubscriptions();
    store.create({ boardId: "board-1", installationId: "inst-1", agentId: "agent-1", robotId: "robot-1", now: 1000 });
    expect(() => store.create({
      boardId: "board-1", installationId: "inst-1", agentId: "agent-1", robotId: "robot-1", now: 2000,
    })).toThrow();
  });

  test("listForRobot returns only enabled subscriptions for a robot", () => {
    const registry = openRegistry("list-robot");
    const store = registry.robotSubscriptions();
    const sub1 = store.create({ boardId: "board-1", installationId: "inst-1", agentId: "agent-1", robotId: "robot-X", now: 1000 });
    store.create({ boardId: "board-2", installationId: "inst-2", agentId: "agent-2", robotId: "robot-X", now: 1000 });
    store.create({ boardId: "board-1", installationId: "inst-1", agentId: "agent-1", robotId: "robot-Y", now: 1000 });

    const forX = store.listForRobot("robot-X");
    expect(forX.length).toBe(2);

    store.disable(sub1.subscriptionId, 1, 2000);
    const forXAfter = store.listForRobot("robot-X");
    expect(forXAfter.length).toBe(1);
  });

  test("subscriptions survive registry reopen", () => {
    const root = mkdtempSync(join(tmpdir(), "vox-robot-sub-persist-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, "registry.sqlite");
    const registry = Registry.open(path);
    const store = registry.robotSubscriptions();
    const sub = store.create({
      boardId: "board-1", installationId: "inst-1", agentId: "agent-1", robotId: "robot-1", now: 1000,
    });
    registry.close();

    const reopened = Registry.open(path);
    cleanups.push(() => reopened.close());
    const fetched = reopened.robotSubscriptions().get(sub.subscriptionId);
    expect(fetched).toEqual(sub);
  });
});

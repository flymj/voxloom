import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/storage/registry.ts";
import type { RobotSubscription } from "../src/ops/robot-subscription.ts";
import {
  deliverOutbox,
  projectOutboxItems,
  redactSecrets,
  truncateText,
  type OutboxItem,
  type OutboxSender,
  type ProjectedItem,
  type SendOutcome,
  type TaskEventForProjection,
  type TaskFacts,
} from "../src/ops/robot-outbox.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function openRegistry(label: string) {
  const root = mkdtempSync(join(tmpdir(), `vox-robot-outbox-${label}-`));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const registry = Registry.open(join(root, "registry.sqlite"));
  cleanups.push(() => registry.close());
  return registry;
}

function makeSubscription(overrides: Partial<RobotSubscription> = {}): RobotSubscription {
  return {
    subscriptionId: "sub-1",
    boardId: "board-1",
    installationId: "inst-1",
    agentId: "agent-1",
    taskScope: null,
    robotId: "robot-1",
    enabled: true,
    eventFilter: {
      transitions: ["running", "waiting", "cancelling", "completed", "failed", "cancelled", "unknown_outcome"],
      includeProgress: true,
    },
    rateCapPerMinute: 10,
    coalesceWindowMs: 5_000,
    revision: 1,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeTaskFacts(overrides: Partial<TaskFacts> = {}): TaskFacts {
  return {
    taskId: "task-1",
    status: "running",
    prompt: "Build the project and run tests",
    createdAt: 500,
    explicitTargetIds: ["target-a"],
    targetDisplayNames: { "target-a": "Build Server" },
    result: null,
    ...overrides,
  };
}

function makeEvent(cursor: number, kind: string, eventId: string, data: Record<string, unknown> = {}, observedAt = 1000): TaskEventForProjection {
  return { cursor, source: "runtime", eventId, kind, observedAt, eventAt: observedAt, data, taskId: "task-1" };
}

describe("projectOutboxItems", () => {
  test("projects lifecycle events as items", () => {
    const sub = makeSubscription();
    const events = [
      makeEvent(1, "running", "ev-1"),
      makeEvent(2, "waiting", "ev-2"),
    ];
    const items = projectOutboxItems({
      subscription: sub, events, taskFacts: makeTaskFacts(), now: 2000,
      existingSourceEventIds: new Set(),
    });
    expect(items.length).toBe(2);
    expect(items[0]!.kind).toBe("lifecycle");
    expect(items[1]!.kind).toBe("lifecycle");
    expect(items[0]!.sourceEventId).toBe("ev-1");
    expect(items[1]!.sourceEventId).toBe("ev-2");
  });

  test("duplicate source events are not projected twice", () => {
    const sub = makeSubscription();
    const events = [makeEvent(1, "running", "ev-1")];
    const items = projectOutboxItems({
      subscription: sub, events, taskFacts: makeTaskFacts(), now: 2000,
      existingSourceEventIds: new Set(["ev-1"]),
    });
    expect(items.length).toBe(0);
  });

  test("coalescing window collapses multiple progress events into one", () => {
    const sub = makeSubscription({ coalesceWindowMs: 5_000 });
    const events = [
      makeEvent(1, "progress", "ev-1", { text: "step 1" }, 1000),
      makeEvent(2, "progress", "ev-2", { text: "step 2" }, 2000),
      makeEvent(3, "progress", "ev-3", { text: "step 3" }, 3000),
    ];
    const items = projectOutboxItems({
      subscription: sub, events, taskFacts: makeTaskFacts(), now: 4000,
      existingSourceEventIds: new Set(),
    });
    // All within the window: coalesce into one item with latest text
    expect(items.length).toBe(1);
    expect(items[0]!.kind).toBe("progress");
    expect(items[0]!.suppressedCount).toBe(2);
    expect(items[0]!.sourceEventId).toBe("ev-3");
    expect(items[0]!.message.body).toContain("step 3");
  });

  test("coalescing never collapses lifecycle or terminal events", () => {
    const sub = makeSubscription({ coalesceWindowMs: 10_000 });
    const events = [
      makeEvent(1, "progress", "ev-1", { text: "working" }, 1000),
      makeEvent(2, "waiting", "ev-2", {}, 1500),
      makeEvent(3, "progress", "ev-3", { text: "resumed" }, 2000),
      makeEvent(4, "terminal", "ev-4", { status: "completed" }, 2500),
    ];
    const items = projectOutboxItems({
      subscription: sub, events, taskFacts: makeTaskFacts({ status: "completed" }), now: 3000,
      existingSourceEventIds: new Set(),
    });
    // progress(1), lifecycle(waiting), progress(3), terminal(4) - all separate
    expect(items.length).toBe(4);
    expect(items[0]!.kind).toBe("progress");
    expect(items[1]!.kind).toBe("lifecycle");
    expect(items[2]!.kind).toBe("progress");
    expect(items[3]!.kind).toBe("terminal");
    // None coalesced
    expect(items.every((i) => i.suppressedCount === 0)).toBeTrue();
  });

  test("terminal events always produce their own item regardless of filter", () => {
    const sub = makeSubscription({
      eventFilter: { transitions: ["completed"], includeProgress: false },
    });
    const events = [
      makeEvent(1, "progress", "ev-1", { text: "working" }),
      makeEvent(2, "terminal", "ev-2", { status: "completed" }),
    ];
    const items = projectOutboxItems({
      subscription: sub, events, taskFacts: makeTaskFacts({ status: "completed" }), now: 2000,
      existingSourceEventIds: new Set(),
    });
    expect(items.length).toBe(1);
    expect(items[0]!.kind).toBe("terminal");
    expect(items[0]!.message.state).toBe("completed");
  });

  test("unknown_outcome is pushed as distinct state, never worded as success/failure/cancellation", () => {
    const sub = makeSubscription();
    const events = [makeEvent(1, "terminal", "ev-1", { status: "unknown_outcome" })];
    const items = projectOutboxItems({
      subscription: sub, events, taskFacts: makeTaskFacts({ status: "unknown_outcome" }), now: 2000,
      existingSourceEventIds: new Set(),
    });
    expect(items.length).toBe(1);
    expect(items[0]!.kind).toBe("terminal");
    expect(items[0]!.message.state).toBe("unknown_outcome");
    // Verify wording is distinct
    const body = items[0]!.message.body;
    expect(body).toContain("outcome unknown");
    expect(body).not.toContain("completed");
    expect(body).not.toContain("failed");
    expect(body).not.toContain("cancelled");
  });

  test("cancellation_requested is worded as requested, not confirmed", () => {
    const sub = makeSubscription();
    const events = [makeEvent(1, "cancellation_requested", "ev-1")];
    const items = projectOutboxItems({
      subscription: sub, events, taskFacts: makeTaskFacts({ status: "cancelling" }), now: 2000,
      existingSourceEventIds: new Set(),
    });
    expect(items.length).toBe(1);
    expect(items[0]!.message.body).toContain("Cancellation requested");
    expect(items[0]!.message.state).toBe("cancelling");
    // Not confirmed
    expect(items[0]!.message.body.toLowerCase()).not.toContain("confirmed");
  });

  test("event filter excludes unselected transitions", () => {
    const sub = makeSubscription({
      eventFilter: { transitions: ["completed"], includeProgress: false },
    });
    const events = [
      makeEvent(1, "running", "ev-1"),
      makeEvent(2, "waiting", "ev-2"),
      makeEvent(3, "terminal", "ev-3", { status: "completed" }),
    ];
    const items = projectOutboxItems({
      subscription: sub, events, taskFacts: makeTaskFacts({ status: "completed" }), now: 2000,
      existingSourceEventIds: new Set(),
    });
    expect(items.length).toBe(1);
    expect(items[0]!.sourceEventId).toBe("ev-3");
  });

  test("redacts known secrets from message content", () => {
    const sub = makeSubscription();
    const events = [makeEvent(1, "progress", "ev-1", { text: "deploying with key sk-secret-123 to prod" })];
    const items = projectOutboxItems({
      subscription: sub, events, taskFacts: makeTaskFacts(), now: 2000,
      existingSourceEventIds: new Set(), knownSecrets: ["sk-secret-123"],
    });
    expect(items[0]!.message.body).not.toContain("sk-secret-123");
    expect(items[0]!.message.body).toContain("[REDACTED]");
  });

  test("truncates over-long prompt with explicit marker", () => {
    const sub = makeSubscription();
    const longPrompt = "x".repeat(500);
    const events = [makeEvent(1, "running", "ev-1")];
    const items = projectOutboxItems({
      subscription: sub, events, taskFacts: makeTaskFacts({ prompt: longPrompt }), now: 2000,
      existingSourceEventIds: new Set(), promptBound: 200,
    });
    expect(items[0]!.message.body).toContain("…[truncated]");
    expect(items[0]!.message.body.length).toBeLessThan(longPrompt.length);
  });

  test("order is preserved by cursor", () => {
    const sub = makeSubscription({ coalesceWindowMs: 0 }); // No coalescing
    const events = [
      makeEvent(5, "running", "ev-5"),
      makeEvent(2, "progress", "ev-2", { text: "early" }),
      makeEvent(8, "terminal", "ev-8", { status: "failed" }),
    ];
    const items = projectOutboxItems({
      subscription: sub, events, taskFacts: makeTaskFacts({ status: "failed" }), now: 2000,
      existingSourceEventIds: new Set(),
    });
    expect(items.map((i) => i.cursor)).toEqual([2, 5, 8]);
  });
});

describe("redactSecrets and truncateText", () => {
  test("redactSecrets replaces all occurrences", () => {
    expect(redactSecrets("key=abc123 and abc123 again", ["abc123"])).toBe("key=[REDACTED] and [REDACTED] again");
  });
  test("redactSecrets handles empty secrets", () => {
    expect(redactSecrets("hello", [""])).toBe("hello");
  });
  test("truncateText within bound is unchanged", () => {
    expect(truncateText("short", 100)).toBe("short");
  });
  test("truncateText beyond bound adds marker", () => {
    const result = truncateText("a".repeat(300), 200);
    expect(result.length).toBe(200 + "…[truncated]".length);
    expect(result.endsWith("…[truncated]")).toBeTrue();
  });
});

describe("RobotOutboxStore", () => {
  test("enqueue items and dedup by sourceEventId", () => {
    const registry = openRegistry("enqueue");
    const subStore = registry.robotSubscriptions();
    const outbox = registry.robotOutbox();
    const sub = subStore.create({
      boardId: "board-1", installationId: "inst-1", agentId: "agent-1", robotId: "robot-1", now: 1000,
    });

    const items: ProjectedItem[] = [{
      outboxId: "out-1", subscriptionId: sub.subscriptionId, sourceEventId: "ev-1",
      taskId: "task-1", kind: "lifecycle",
      message: { title: "test", body: "body", state: "running", phaseText: "", targetNames: [], elapsedMs: 0, resultSummary: null, limitations: [] },
      suppressedCount: 0, cursor: 1, createdAt: 1000,
    }];

    const first = outbox.enqueue(items, 1000);
    expect(first.length).toBe(1);
    expect(first[0]!.status).toBe("pending");

    // Duplicate enqueue is idempotent
    const second = outbox.enqueue(items, 2000);
    expect(second.length).toBe(0);
  });

  test("pendingForSubscription returns eligible items ordered by cursor", () => {
    const registry = openRegistry("pending");
    const subStore = registry.robotSubscriptions();
    const outbox = registry.robotOutbox();
    const sub = subStore.create({
      boardId: "board-1", installationId: "inst-1", agentId: "agent-1", robotId: "robot-1", now: 1000,
    });

    const items: ProjectedItem[] = [
      { outboxId: "out-1", subscriptionId: sub.subscriptionId, sourceEventId: "ev-1", taskId: "task-1", kind: "lifecycle",
        message: { title: "t", body: "b", state: "running", phaseText: "", targetNames: [], elapsedMs: 0, resultSummary: null, limitations: [] },
        suppressedCount: 0, cursor: 3, createdAt: 1000 },
      { outboxId: "out-2", subscriptionId: sub.subscriptionId, sourceEventId: "ev-2", taskId: "task-1", kind: "terminal",
        message: { title: "t", body: "b", state: "completed", phaseText: "", targetNames: [], elapsedMs: 0, resultSummary: null, limitations: [] },
        suppressedCount: 0, cursor: 1, createdAt: 1000 },
    ];
    outbox.enqueue(items, 1000);

    const pending = outbox.pendingForSubscription(sub.subscriptionId, 2000);
    expect(pending.length).toBe(2);
    expect(pending[0]!.cursor).toBe(1); // Ordered by cursor
    expect(pending[1]!.cursor).toBe(3);
  });

  test("highestCursor tracks the max cursor for resume", () => {
    const registry = openRegistry("cursor");
    const subStore = registry.robotSubscriptions();
    const outbox = registry.robotOutbox();
    const sub = subStore.create({
      boardId: "board-1", installationId: "inst-1", agentId: "agent-1", robotId: "robot-1", now: 1000,
    });
    expect(outbox.highestCursor(sub.subscriptionId)).toBe(0);

    outbox.enqueue([{
      outboxId: "out-1", subscriptionId: sub.subscriptionId, sourceEventId: "ev-1", taskId: "task-1", kind: "lifecycle",
      message: { title: "t", body: "b", state: "running", phaseText: "", targetNames: [], elapsedMs: 0, resultSummary: null, limitations: [] },
      suppressedCount: 0, cursor: 7, createdAt: 1000,
    }], 1000);
    expect(outbox.highestCursor(sub.subscriptionId)).toBe(7);
  });

  test("cursor resumes correctly after a reopen", () => {
    const root = mkdtempSync(join(tmpdir(), "vox-outbox-resume-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, "registry.sqlite");
    const registry = Registry.open(path);
    const subStore = registry.robotSubscriptions();
    const outbox = registry.robotOutbox();
    const sub = subStore.create({
      boardId: "board-1", installationId: "inst-1", agentId: "agent-1", robotId: "robot-1", now: 1000,
    });
    outbox.enqueue([{
      outboxId: "out-1", subscriptionId: sub.subscriptionId, sourceEventId: "ev-1", taskId: "task-1", kind: "lifecycle",
      message: { title: "t", body: "b", state: "running", phaseText: "", targetNames: [], elapsedMs: 0, resultSummary: null, limitations: [] },
      suppressedCount: 0, cursor: 5, createdAt: 1000,
    }], 1000);
    outbox.markSent("out-1", 1500);
    registry.close();

    const reopened = Registry.open(path);
    cleanups.push(() => reopened.close());
    const outbox2 = reopened.robotOutbox();
    expect(outbox2.highestCursor(sub.subscriptionId)).toBe(5);
    expect(outbox2.sourceEventIds(sub.subscriptionId).has("ev-1")).toBeTrue();
    const history = outbox2.history(sub.subscriptionId);
    expect(history.length).toBe(1);
    expect(history[0]!.status).toBe("sent");
  });
});

describe("deliverOutbox", () => {
  function stubSender(outcome: SendOutcome): OutboxSender & { calls: OutboxItem[] } {
    const calls: OutboxItem[] = [];
    return {
      calls,
      async send(item) { calls.push(item); return outcome; },
    };
  }

  test("sender success records item as sent", async () => {
    const registry = openRegistry("deliver-ok");
    const subStore = registry.robotSubscriptions();
    const outbox = registry.robotOutbox();
    const sub = subStore.create({
      boardId: "board-1", installationId: "inst-1", agentId: "agent-1", robotId: "robot-1", now: 1000,
    });
    outbox.enqueue([{
      outboxId: "out-1", subscriptionId: sub.subscriptionId, sourceEventId: "ev-1", taskId: "task-1", kind: "lifecycle",
      message: { title: "t", body: "b", state: "running", phaseText: "", targetNames: [], elapsedMs: 0, resultSummary: null, limitations: [] },
      suppressedCount: 0, cursor: 1, createdAt: 1000,
    }], 1000);

    const sender = stubSender({ kind: "delivered" });
    const processed = await deliverOutbox({ outbox, subscription: sub, sender, now: 2000 });
    expect(processed).toBe(1);
    expect(sender.calls.length).toBe(1);

    const item = outbox.get("out-1")!;
    expect(item.status).toBe("sent");
    expect(item.sentAt).toBe(2000);
    expect(item.attemptCount).toBe(1);
  });

  test("sender timeout records uncertain, NOT sent, increments attempt", async () => {
    const registry = openRegistry("deliver-timeout");
    const subStore = registry.robotSubscriptions();
    const outbox = registry.robotOutbox();
    const sub = subStore.create({
      boardId: "board-1", installationId: "inst-1", agentId: "agent-1", robotId: "robot-1", now: 1000,
    });
    outbox.enqueue([{
      outboxId: "out-1", subscriptionId: sub.subscriptionId, sourceEventId: "ev-1", taskId: "task-1", kind: "lifecycle",
      message: { title: "t", body: "b", state: "running", phaseText: "", targetNames: [], elapsedMs: 0, resultSummary: null, limitations: [] },
      suppressedCount: 0, cursor: 1, createdAt: 1000,
    }], 1000);

    const sender = stubSender({ kind: "timeout" });
    await deliverOutbox({ outbox, subscription: sub, sender, now: 2000 });

    const item = outbox.get("out-1")!;
    expect(item.status).toBe("pending"); // Still pending, NOT sent
    expect(item.sentAt).toBeNull();
    expect(item.attemptCount).toBe(1);
    expect(item.nextEligibleAt).toBeGreaterThan(2000); // Backoff applied
  });

  test("sender failure records as failed with error", async () => {
    const registry = openRegistry("deliver-fail");
    const subStore = registry.robotSubscriptions();
    const outbox = registry.robotOutbox();
    const sub = subStore.create({
      boardId: "board-1", installationId: "inst-1", agentId: "agent-1", robotId: "robot-1", now: 1000,
    });
    outbox.enqueue([{
      outboxId: "out-1", subscriptionId: sub.subscriptionId, sourceEventId: "ev-1", taskId: "task-1", kind: "lifecycle",
      message: { title: "t", body: "b", state: "running", phaseText: "", targetNames: [], elapsedMs: 0, resultSummary: null, limitations: [] },
      suppressedCount: 0, cursor: 1, createdAt: 1000,
    }], 1000);

    const sender = stubSender({ kind: "failed", error: "webhook_rejected" });
    await deliverOutbox({ outbox, subscription: sub, sender, now: 2000 });

    const item = outbox.get("out-1")!;
    expect(item.status).toBe("failed");
    expect(item.lastError).toBe("webhook_rejected");
    expect(item.attemptCount).toBe(1);
  });

  test("rate cap defers items with backoff, does not drop", async () => {
    const registry = openRegistry("rate-cap");
    const subStore = registry.robotSubscriptions();
    const outbox = registry.robotOutbox();
    const sub = subStore.create({
      boardId: "board-1", installationId: "inst-1", agentId: "agent-1", robotId: "robot-1",
      rateCapPerMinute: 2, now: 1000,
    });

    // Enqueue 4 items
    const items: ProjectedItem[] = [1, 2, 3, 4].map((i) => ({
      outboxId: `out-${i}`, subscriptionId: sub.subscriptionId, sourceEventId: `ev-${i}`,
      taskId: "task-1", kind: "lifecycle" as const,
      message: { title: "t", body: "b", state: "running", phaseText: "", targetNames: [], elapsedMs: 0, resultSummary: null, limitations: [] },
      suppressedCount: 0, cursor: i, createdAt: 1000,
    }));
    outbox.enqueue(items, 1000);

    const sender = stubSender({ kind: "delivered" });
    await deliverOutbox({ outbox, subscription: sub, sender, now: 2000 });

    // First 2 sent, next 2 deferred due to rate cap
    expect(outbox.get("out-1")!.status).toBe("sent");
    expect(outbox.get("out-2")!.status).toBe("sent");
    expect(outbox.get("out-3")!.status).toBe("pending"); // Deferred, not dropped
    expect(outbox.get("out-3")!.nextEligibleAt).toBeGreaterThan(2000);
    expect(outbox.get("out-4")!.status).toBe("pending");
  });

  test("disabled subscription stops pushes but keeps history", async () => {
    const registry = openRegistry("disabled");
    const subStore = registry.robotSubscriptions();
    const outbox = registry.robotOutbox();
    const sub = subStore.create({
      boardId: "board-1", installationId: "inst-1", agentId: "agent-1", robotId: "robot-1", now: 1000,
    });
    outbox.enqueue([{
      outboxId: "out-1", subscriptionId: sub.subscriptionId, sourceEventId: "ev-1", taskId: "task-1", kind: "lifecycle",
      message: { title: "t", body: "b", state: "running", phaseText: "", targetNames: [], elapsedMs: 0, resultSummary: null, limitations: [] },
      suppressedCount: 0, cursor: 1, createdAt: 1000,
    }], 1000);

    const disabledSub = subStore.disable(sub.subscriptionId, 1, 1500);
    const sender = stubSender({ kind: "delivered" });
    const processed = await deliverOutbox({ outbox, subscription: disabledSub, sender, now: 2000 });

    expect(processed).toBe(0);
    expect(sender.calls.length).toBe(0);
    // History is still there
    expect(outbox.get("out-1")!.status).toBe("pending");
    expect(outbox.history(sub.subscriptionId).length).toBe(1);
  });

  test("failed send never mutates underlying task state", async () => {
    const registry = openRegistry("no-task-mutation");
    const subStore = registry.robotSubscriptions();
    const outbox = registry.robotOutbox();
    const sub = subStore.create({
      boardId: "board-1", installationId: "inst-1", agentId: "agent-1", robotId: "robot-1", now: 1000,
    });
    outbox.enqueue([{
      outboxId: "out-1", subscriptionId: sub.subscriptionId, sourceEventId: "ev-1", taskId: "task-1", kind: "terminal",
      message: { title: "t", body: "b", state: "failed", phaseText: "", targetNames: [], elapsedMs: 0, resultSummary: null, limitations: [] },
      suppressedCount: 0, cursor: 1, createdAt: 1000,
    }], 1000);

    const sender = stubSender({ kind: "failed", error: "network" });
    await deliverOutbox({ outbox, subscription: sub, sender, now: 2000 });

    // Outbox item is failed but the subscription and registry are unaffected
    expect(outbox.get("out-1")!.status).toBe("failed");
    // Subscription is still enabled and unchanged
    expect(subStore.get(sub.subscriptionId)!.enabled).toBeTrue();
    expect(subStore.get(sub.subscriptionId)!.revision).toBe(1);
  });
});

// Regression locks for review findings: every field the sender re-emits must be
// redacted, redaction must precede truncation, the coalesce window must be measured
// between event observations, cursors must resume per task, superseded-epoch items
// must never deliver, and an uncertain send must end the batch.
describe("review regressions: redaction, coalescing, cursors, epochs, rate cap", () => {
  const SECRET = "dingtalk-secret-value-abcdef123456";
  test("every re-emitted field is redacted, not just title and body", () => {
    const sub = makeSubscription();
    const facts = makeTaskFacts({
      prompt: "inspect",
      result: { summary: `done with ${SECRET} in output`, limitations: [`limit ${SECRET}`] },
      targetDisplayNames: { "target-a": `node ${SECRET}` },
    });
    const events = [makeEvent(1, "progress", "ev-1", { text: `working on ${SECRET}` }, 1000)];
    const items = projectOutboxItems({ subscription: sub, events, taskFacts: facts, now: 2000,
      existingSourceEventIds: new Set(), knownSecrets: [SECRET] });
    expect(items).toHaveLength(1);
    const message = items[0]!.message;
    for (const field of [message.body, message.phaseText, message.resultSummary ?? "", ...message.limitations, ...message.targetNames]) {
      expect(field).not.toContain(SECRET);
    }
    expect(message.phaseText).toContain("[REDACTED]");
    expect(message.resultSummary).toContain("[REDACTED]");
    expect(message.limitations[0]).toContain("[REDACTED]");
    expect(message.targetNames[0]).toContain("[REDACTED]");
  });

  test("redaction runs before truncation so a boundary-straddling secret cannot leak a prefix", () => {
    const sub = makeSubscription();
    // The secret starts just inside a tight prompt bound: truncating first would cut
    // it and leave a prefix that no longer matches the full value for redaction.
    const prompt = "x".repeat(190) + SECRET + "y".repeat(40);
    const events = [makeEvent(1, "progress", "ev-1", { text: "step" }, 1000)];
    const items = projectOutboxItems({ subscription: sub, events, taskFacts: makeTaskFacts({ prompt }), now: 2000,
      existingSourceEventIds: new Set(), knownSecrets: [SECRET], promptBound: 200 });
    const body = items[0]!.message.body;
    expect(body).not.toContain(SECRET);
    expect(body).not.toContain(SECRET.slice(0, 12));
  });

  test("progress events outside the coalesce window are separate items", () => {
    const sub = makeSubscription({ coalesceWindowMs: 5_000 });
    const events = [
      makeEvent(1, "progress", "ev-1", { text: "a" }, 1000),
      makeEvent(2, "progress", "ev-2", { text: "b" }, 10_000), // 9s after window start
      makeEvent(3, "progress", "ev-3", { text: "c" }, 12_000), // within 5s of ev-2
    ];
    const items = projectOutboxItems({ subscription: sub, events, taskFacts: makeTaskFacts(), now: 20_000,
      existingSourceEventIds: new Set() });
    // ev-2 opens a new window (9s after ev-1); ev-3 lands inside it and is folded in,
    // so the coalesced item carries the newest event id and one suppressed event.
    expect(items.map(item => item.sourceEventId)).toEqual(["ev-1", "ev-3"]);
    expect(items[1]!.suppressedCount).toBe(1);
    expect(items[1]!.message.body).toContain("c");
    expect(items[1]!.cursor).toBe(3);
  });

  test("cursors resume per task, not from a subscription-wide maximum", () => {
    const registry = openRegistry("cursor-per-task");
    const outbox = registry.robotOutbox();
    const sub = registry.robotSubscriptions().create({ boardId: "b", installationId: "i", agentId: "a", robotId: "r", now: 1 });
    const message = { title: "t", body: "b", state: "running", phaseText: "", targetNames: [], elapsedMs: 0, resultSummary: null, limitations: [] };
    outbox.enqueue([
      { outboxId: "o1", subscriptionId: sub.subscriptionId, sourceEventId: "e1", taskId: "task-1", kind: "lifecycle", message, suppressedCount: 0, cursor: 5, createdAt: 1 },
      { outboxId: "o2", subscriptionId: sub.subscriptionId, sourceEventId: "e2", taskId: "task-2", kind: "lifecycle", message, suppressedCount: 0, cursor: 1, createdAt: 1 },
    ], 1);
    expect(outbox.highestCursor(sub.subscriptionId)).toBe(5);
    expect(outbox.highestCursorForTask(sub.subscriptionId, "task-2")).toBe(1);
    expect(outbox.highestCursorForTask(sub.subscriptionId, "task-3")).toBe(0);
  });

  test("items projected under a superseded binding epoch are abandoned, never sent", async () => {
    const registry = openRegistry("epoch-guard");
    const outbox = registry.robotOutbox();
    const sub = registry.robotSubscriptions().create({ boardId: "b", installationId: "i", agentId: "a", robotId: "r", now: 1 });
    const message = { title: "t", body: "b", state: "running", phaseText: "", targetNames: [], elapsedMs: 0, resultSummary: null, limitations: [] };
    outbox.enqueue([{ outboxId: "o1", subscriptionId: sub.subscriptionId, sourceEventId: "e1", taskId: "old-task", kind: "lifecycle", message, suppressedCount: 0, cursor: 1, createdAt: 1 }], 1);
    const calls: OutboxItem[] = [];
    const processed = await deliverOutbox({ outbox, subscription: sub, now: 2,
      sender: { async send(item) { calls.push(item); return { kind: "delivered" }; } },
      expectedEpoch: 2, epochOfTask: () => 1 });
    expect(calls).toHaveLength(0);
    expect(processed).toBe(1);
    expect(outbox.get("o1")!.status).toBe("failed");
  });

  test("an uncertain send ends the batch so the per-minute cap holds", async () => {
    const registry = openRegistry("timeout-stops-batch");
    const outbox = registry.robotOutbox();
    const sub = registry.robotSubscriptions().create({ boardId: "b", installationId: "i", agentId: "a", robotId: "r", now: 1 });
    const message = { title: "t", body: "b", state: "running", phaseText: "", targetNames: [], elapsedMs: 0, resultSummary: null, limitations: [] };
    outbox.enqueue([
      { outboxId: "o1", subscriptionId: sub.subscriptionId, sourceEventId: "e1", taskId: "t", kind: "lifecycle", message, suppressedCount: 0, cursor: 1, createdAt: 1 },
      { outboxId: "o2", subscriptionId: sub.subscriptionId, sourceEventId: "e2", taskId: "t", kind: "lifecycle", message, suppressedCount: 0, cursor: 2, createdAt: 1 },
    ], 1);
    const calls: OutboxItem[] = [];
    const processed = await deliverOutbox({ outbox, subscription: sub, now: 2,
      sender: { async send(item) { calls.push(item); return { kind: "timeout" }; } } });
    expect(calls.map(item => item.outboxId)).toEqual(["o1"]);
    expect(processed).toBe(1);
    expect(outbox.get("o2")!.status).toBe("pending");
  });
});

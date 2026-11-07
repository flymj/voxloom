import { expect, test } from "bun:test";
import { monitorFixture } from "./helpers/twin-monitor.ts";
import { TwinMonitorStore } from "../src/accounts/personal-tools/digital-twin/monitor-store.ts";

const storeFor = (db: ReturnType<typeof monitorFixture>["db"]) => new TwinMonitorStore(db, () => 1);

test("one message has one durable evaluation across duplicate intake", () => {
  const f = monitorFixture(), store = storeFor(f.db);
  const first = store.enqueue(f.group, f.event, 1_000);
  const second = store.enqueue(f.group, f.event, 1_100);
  expect(second.evaluationId).toBe(first.evaluationId);
  expect(store.countPending(f.group.twinId, f.group.id)).toBe(1);
  expect(first.evaluationId).toMatch(/^[a-f0-9]{32}$/);
  f.close();
});

test("matched handoff inserts one existing trigger with monitor authority", () => {
  const f = monitorFixture(), store = storeFor(f.db);
  const evaluation = store.enqueue(f.group, f.event, 1_000);
  const lease = store.claimNext(f.group.twinId, f.group.id, 2_000, "worker-a", 5_000)!;
  expect(lease.evaluationId).toBe(evaluation.evaluationId);
  store.queueMatched(lease.evaluationId, "worker-a", "release incident", 2_100);
  expect(store.get(evaluation.evaluationId)).toMatchObject({ state: "queued" });
  const trigger = f.db.query("SELECT trigger_reason,evaluation_id,monitor_action,config_revision,group_revision,agent_revision FROM twin_instance_triggers WHERE twin_id=? AND evaluation_id=?")
    .get(f.instance.id, evaluation.evaluationId)!;
  expect(trigger).toEqual({ trigger_reason: "content_monitor", evaluation_id: evaluation.evaluationId, monitor_action: "prompt", config_revision: 1, group_revision: 2, agent_revision: 1 });
  expect(f.db.query("SELECT count(*) AS n FROM twin_instance_triggers").get()).toEqual({ n: 1 });
  f.close();
});

test("a live lease is exclusive and an expired lease can be recovered", () => {
  const f = monitorFixture(), store = storeFor(f.db);
  store.enqueue(f.group, f.event, 1_000);
  expect(store.claimNext(f.group.twinId, f.group.id, 2_000, "worker-a", 5_000)?.leaseOwner).toBe("worker-a");
  expect(store.claimNext(f.group.twinId, f.group.id, 2_001, "worker-b", 5_000)).toBeNull();
  expect(store.claimNext(f.group.twinId, f.group.id, 7_001, "worker-b", 5_000)?.leaseOwner).toBe("worker-b");
  f.close();
});

test("three failures exhaust retries with bounded backoff and manual retry resets attempts", () => {
  const f = monitorFixture(), store = storeFor(f.db);
  const evaluation = store.enqueue(f.group, f.event, 1_000);
  store.claimNext(f.group.twinId, f.group.id, 2_000, "worker", 5_000);
  expect(store.recordFailure(evaluation.evaluationId, "worker", "one", 2_100)).toMatchObject({ state: "pending", attempts: 1, nextAttemptAt: 32_100 });
  store.claimNext(f.group.twinId, f.group.id, 32_100, "worker", 5_000);
  expect(store.recordFailure(evaluation.evaluationId, "worker", "two", 32_200)).toMatchObject({ state: "pending", attempts: 2, nextAttemptAt: 152_200 });
  store.claimNext(f.group.twinId, f.group.id, 152_200, "worker", 5_000);
  expect(store.recordFailure(evaluation.evaluationId, "worker", "three", 152_300)).toMatchObject({ state: "failed", attempts: 3 });
  expect(store.retry(evaluation.evaluationId, 152_400)).toMatchObject({ state: "pending", attempts: 0 });
  f.close();
});

test("terminal states reject retry and a changed prompt becomes stale", () => {
  const f = monitorFixture(), store = storeFor(f.db);
  store.skip(f.group, f.event, "overflow", "retry fixture", 1_000);
  const evaluation = store.list(f.group.twinId, 1)[0]!;
  f.instances.updateGroupRouting(f.identity.ownerAccountId, f.group.twinId, f.group.id, f.group.revision, { instructions: "新的监测 prompt" });
  expect(store.retry(evaluation.evaluationId, 2_000)).toMatchObject({ state: "skipped_stale" });
  expect(store.claimNext(f.group.twinId, f.group.id, 2_000, "worker", 5_000)).toBeNull();
  f.close();
});

test("queueMatched rejects a prompt edit after the lease was issued", () => {
  const f = monitorFixture(), store = storeFor(f.db);
  const evaluation = store.enqueue(f.group, f.event, 1_000);
  store.claimNext(f.group.twinId, f.group.id, 2_000, "worker-a", 5_000);
  f.instances.updateGroupRouting(f.identity.ownerAccountId, f.group.twinId, f.group.id, f.group.revision, { instructions: "changed prompt" });
  expect(() => store.queueMatched(evaluation.evaluationId, "worker-a", "stale", 2_100)).not.toThrow();
  expect(store.get(evaluation.evaluationId)).toMatchObject({ state: "skipped_stale" });
  expect(f.db.query("SELECT count(*) AS n FROM twin_instance_triggers").get()).toEqual({ n: 0 });
  f.close();
});

test("pending work over 24 hours and the 500-record cap overflow explicitly", () => {
  const f = monitorFixture(), store = storeFor(f.db);
  const old = store.enqueue(f.group, f.event, 1_000);
  const later = { ...f.event, messageId: "message-2" };
  store.enqueue(f.group, later, 1_000 + 86_400_001);
  expect(store.get(old.evaluationId)).toMatchObject({ state: "overflow" });
  for (let index = 1; index < 500; index++) store.enqueue(f.group, { ...f.event, messageId: `bulk-${index}` }, 2_000 + 86_400_000);
  expect(store.countPending(f.group.twinId, f.group.id)).toBe(500);
  const overflow = store.enqueue(f.group, { ...f.event, messageId: "bulk-overflow" }, 3_000 + 86_400_000);
  expect(overflow.state).toBe("overflow");
  store.skip(f.group, later, "ignored", "free one slot", 3_500 + 86_400_000);
  expect(store.retry(overflow.evaluationId, 4_000 + 86_400_000).state).toBe("pending");
  expect(store.countPending(f.group.twinId, f.group.id)).toBe(500);
  f.close();
});

test("expired pending work overflows at the claim boundary without a new message", () => {
  const f = monitorFixture(), store = storeFor(f.db);
  const old = store.enqueue(f.group, f.event, 1_000);
  expect(store.claimNext(f.group.twinId, f.group.id, 1_000 + 86_400_001, "worker-expired", 5_000)).toBeNull();
  expect(store.get(old.evaluationId)).toMatchObject({ state: "overflow", reason: "evaluation_expired", leaseOwner: null, leaseUntil: null });
  f.close();
});

test("enqueue expiry clears a recovered lease along with the pending state", () => {
  const f = monitorFixture(), store = storeFor(f.db);
  const old = store.enqueue(f.group, f.event, 1_000);
  store.claimNext(f.group.twinId, f.group.id, 1_100, "worker-expired", 30_000);
  store.enqueue(f.group, { ...f.event, messageId: "new-message" }, 1_101 + 86_400_000);
  expect(store.get(old.evaluationId)).toMatchObject({ state: "overflow", reason: "evaluation_expired", leaseOwner: null, leaseUntil: null });
  f.close();
});

test("telemetry rows never include the monitor prompt", () => {
  const f = monitorFixture(), store = storeFor(f.db);
  const evaluation = store.enqueue(f.group, f.event, 1_000);
  expect(JSON.stringify(store.list(f.group.twinId, 50))).not.toContain(f.group.instructions);
  store.skip(f.group, { ...f.event, messageId: "ignored-message" }, "ignored", "not relevant", 1_100);
  const skipped = store.list(f.group.twinId, 50).find(row => row.messageId === "ignored-message")!;
  expect(() => store.retry(skipped.evaluationId, 1_200)).toThrow();
  expect(() => store.retry(evaluation.evaluationId, 1_200)).toThrow();
  f.close();
});

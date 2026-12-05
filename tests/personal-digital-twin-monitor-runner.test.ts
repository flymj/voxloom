import { expect, test } from "bun:test";
import { actEvaluator, ignoreEvaluator, monitorFixture } from "./helpers/twin-monitor.ts";
import { TwinMonitorRunner } from "../src/accounts/personal-tools/digital-twin/monitor-runner.ts";
import { MonitorEvaluationError } from "../src/accounts/personal-tools/digital-twin/monitor-model.ts";

const route = (state: "pending_body" | "pending_mention" | "routed_alias" | "suppressed" | "expired" = "pending_mention", recipients: Array<{ twinId: string; groupId: string }> = []) => ({ state, recipients, expiresAt: 10_000 });

test("observer evaluates the new message with only recent earlier context from its current group", async () => {
  const f = monitorFixture(), ident = JSON.stringify(f.identity);
  const insert = f.db.query("INSERT INTO twin_instance_context(twin_id,identity_json,conversation_id,message_id,message_json,context_epoch) VALUES(?,?,?,?,?,?)");
  f.db.query("DELETE FROM twin_instance_context").run();
  f.db.query("UPDATE twin_groups SET default_receiver=0,alias_override_json='[]' WHERE id=?").run(f.group.id);
  const put = (id: string, conversationId = "room", epoch = "") => insert.run(f.instance.id, ident, conversationId, id, JSON.stringify({ ...f.event, messageId: id, conversationId }), epoch);
  put("old-epoch", "room", "retired");
  put("other-group", "elsewhere");
  for (let i = 0; i < 13; i++) put("earlier-" + i);
  put(f.event.messageId);
  put("arrived-later");
  const calls: Array<readonly string[]> = [];
  const evaluator: import("../src/accounts/personal-tools/digital-twin/monitor-model.ts").MonitorEvaluator = {
    evaluate: async (_group, _event, _signal, context = []) => {
      calls.push(context.map(message => message.messageId));
      return { decision: "act", reason: "latest message asks about the ongoing incident" };
    },
  };
  const runner = new TwinMonitorRunner(f.db, { evaluator, maxConcurrentInbox: 1, now: () => 1_000 });
  try {
    runner.observe(f.identity, f.event, route(), "self");
    await runner.drain();
    expect(calls).toEqual([Array.from({ length: 12 }, (_, i) => "earlier-" + (i + 1))]);
    expect(f.db.query("SELECT count(*) AS n FROM twin_instance_triggers").get()).toEqual({ n: 1 });
  } finally { await runner.stop(); f.close(); }
});

test("ordinary ignore creates no trigger and act creates exactly one", async () => {
  const ignored = monitorFixture(), ignoreRunner = new TwinMonitorRunner(ignored.db, { evaluator: ignoreEvaluator, maxConcurrentInbox: 2, now: () => 1_000 });
  ignoreRunner.observe(ignored.identity, ignored.event, route(), "self");
  await ignoreRunner.drain();
  expect(ignored.db.query("SELECT count(*) AS n FROM twin_instance_triggers").get()).toEqual({ n: 0 });
  expect(ignored.db.query("SELECT state FROM twin_monitor_evaluations").get()).toEqual({ state: "ignored" });
  await ignoreRunner.stop(); ignored.close();

  const f = monitorFixture(), runner = new TwinMonitorRunner(f.db, { evaluator: actEvaluator, maxConcurrentInbox: 2, now: () => 1_000 });
  runner.observe(f.identity, f.event, route(), "self");
  runner.observe(f.identity, f.event, route(), "self");
  await runner.drain();
  expect(f.db.query("SELECT count(*) AS n FROM twin_instance_triggers").get()).toEqual({ n: 1 });
  expect(f.db.query("SELECT state FROM twin_monitor_evaluations").get()).toEqual({ state: "queued" });
  await runner.stop(); f.close();
});

test("pending_body defers evaluation until the body arrives", async () => {
  const f = monitorFixture(), runner = new TwinMonitorRunner(f.db, { evaluator: actEvaluator, maxConcurrentInbox: 1, now: () => 1_000 });
  runner.observe(f.identity, f.event, route("pending_body"), "self");
  await runner.drain();
  expect(f.db.query("SELECT count(*) AS n FROM twin_monitor_evaluations").get()).toEqual({ n: 0 });
  runner.observe(f.identity, f.event, route("pending_mention"), "self");
  await runner.drain();
  expect(f.db.query("SELECT state FROM twin_monitor_evaluations").get()).toEqual({ state: "queued" });
  await runner.stop(); f.close();
});

test("an original alias recipient is skipped rather than evaluated twice", async () => {
  const f = monitorFixture(), runner = new TwinMonitorRunner(f.db, { evaluator: actEvaluator, maxConcurrentInbox: 1, now: () => 1_000 });
  runner.observe(f.identity, f.event, route("routed_alias", [{ twinId: f.instance.id, groupId: f.group.id }]), "self");
  await runner.drain();
  expect(f.db.query("SELECT state FROM twin_monitor_evaluations").get()).toEqual({ state: "skipped_triggered" });
  expect(f.db.query("SELECT count(*) AS n FROM twin_instance_triggers").get()).toEqual({ n: 0 });
  await runner.stop(); f.close();
});

test("durable active evidence suppresses a duplicate alias even without recipients", async () => {
  const f = monitorFixture(), runner = new TwinMonitorRunner(f.db, { evaluator: actEvaluator, maxConcurrentInbox: 1, now: () => 1_000 });
  f.db.query("INSERT INTO twin_instance_active VALUES(?,?,?,?,?)").run(f.instance.id, JSON.stringify(f.identity), f.event.conversationId, f.event.messageId, "task-original");
  runner.observe(f.identity, f.event, route("suppressed"), "self");
  await runner.drain();
  expect(f.db.query("SELECT state FROM twin_monitor_evaluations").get()).toEqual({ state: "skipped_triggered" });
  await runner.stop(); f.close();
});

test("three failed evaluations stop automatic retries", async () => {
  let now = 1_000, calls = 0;
  const f = monitorFixture(), runner = new TwinMonitorRunner(f.db, { evaluator: { evaluate: async () => { calls++; throw new MonitorEvaluationError("monitor_invalid_result"); } }, maxConcurrentInbox: 1, now: () => now });
  runner.observe(f.identity, f.event, route(), "self");
  await runner.drain();
  expect(f.db.query("SELECT attempts,next_attempt_at FROM twin_monitor_evaluations").get()).toEqual({ attempts: 1, next_attempt_at: 31_000 });
  await runner.drain(); expect(calls).toBe(1);
  now = 31_000; await runner.drain();
  expect(f.db.query("SELECT attempts,next_attempt_at FROM twin_monitor_evaluations").get()).toEqual({ attempts: 2, next_attempt_at: 151_000 });
  now = 151_000; await runner.drain();
  expect(f.db.query("SELECT state,attempts FROM twin_monitor_evaluations").get()).toEqual({ state: "failed", attempts: 3 });
  expect(calls).toBe(3);
  await runner.stop(); f.close();
});

test("a prompt edit makes pending work stale without a model call", async () => {
  const f = monitorFixture(), runner = new TwinMonitorRunner(f.db, { evaluator: actEvaluator, maxConcurrentInbox: 1, now: () => 1_000 });
  runner.observe(f.identity, f.event, route(), "self");
  f.instances.updateGroupRouting(f.identity.ownerAccountId, f.group.twinId, f.group.id, f.group.revision, { instructions: "changed" });
  await runner.drain();
  expect(f.db.query("SELECT state FROM twin_monitor_evaluations").get()).toEqual({ state: "skipped_stale" });
  expect(f.db.query("SELECT count(*) AS n FROM twin_instance_triggers").get()).toEqual({ n: 0 });
  await runner.stop(); f.close();
});

test("runner is scoped by owner identity and refuses a wrong-twin retry", async () => {
  const f = monitorFixture(), store = new (await import("../src/accounts/personal-tools/digital-twin/monitor-store.ts")).TwinMonitorStore(f.db, () => 1);
  const otherOwner = "22222222-2222-4222-8222-222222222222", otherIdentity = { ...f.identity, ownerAccountId: otherOwner };
  const otherInstance = f.instances.create(otherOwner, { name: "Other", agentId: "agent", identity: otherIdentity, defaultAliases: ["other"] });
  const [candidate] = f.instances.saveCandidates(otherOwner, otherInstance.id, [{ conversationId: "room", name: "Other" }], 1_000);
  const [selected] = f.instances.selectGroups(otherOwner, otherInstance.id, [candidate!.id], 1_001);
  const otherGroup = f.instances.updateGroupRouting(otherOwner, otherInstance.id, selected!.id, 1, { instructions: "other monitor", monitorEnabled: true, monitorAction: "prompt" });
  f.db.query("UPDATE twin_instances SET enabled=1 WHERE id=?").run(otherInstance.id);
  f.db.query("UPDATE twin_groups SET enabled=1,host_execution_authorized=1 WHERE id=?").run(otherGroup.id);
  const otherEvent = { ...f.event, messageId: "other-owner-message" };
  f.db.query("INSERT INTO twin_instance_context(twin_id,identity_json,conversation_id,message_id,message_json,context_epoch) VALUES(?,?,?,?,?,?)")
    .run(otherInstance.id, JSON.stringify(otherIdentity), "room", otherEvent.messageId, JSON.stringify(otherEvent), "");
  const firstEvaluation = store.enqueue(f.group, f.event, 1_000), secondEvaluation = store.enqueue(otherGroup, otherEvent, 1_000);
  const runner = new TwinMonitorRunner(f.db, { identity: f.identity, evaluator: actEvaluator, maxConcurrentInbox: 1, now: () => 1_000 });
  await runner.drain();
  expect(store.get(firstEvaluation.evaluationId)).toMatchObject({ state: "queued" });
  expect(store.get(secondEvaluation.evaluationId)).toMatchObject({ state: "pending", attempts: 0 });
  store.skip(otherGroup, otherEvent, "overflow", "retry fixture", 1_100);
  expect(() => runner.retry(secondEvaluation.evaluationId)).toThrow();
  expect(store.get(secondEvaluation.evaluationId)).toMatchObject({ state: "overflow", attempts: 0 });
  await runner.stop(); f.close();
});

test("startup and backoff wake automatically without a manual drain", async () => {
  let now = 1_000;
  const f = monitorFixture(), store = new (await import("../src/accounts/personal-tools/digital-twin/monitor-store.ts")).TwinMonitorStore(f.db, () => 1);
  store.enqueue(f.group, f.event, now);
  let calls = 0;
  const runner = new TwinMonitorRunner(f.db, { identity: f.identity, evaluator: { evaluate: async () => { calls++; throw new Error("transport"); } }, maxConcurrentInbox: 1, now: () => now, scheduler: { setTimeout: handler => setTimeout(handler, 1), clearTimeout: () => {} } });
  await Bun.sleep(15);
  expect(store.list(f.group.twinId, 1)[0]).toMatchObject({ state: "pending", attempts: 1 });
  now = 31_000;
  await Bun.sleep(15);
  expect(store.list(f.group.twinId, 1)[0]).toMatchObject({ state: "pending", attempts: 2 });
  expect(calls).toBe(2);
  await runner.stop(); f.close();
});

test("a stale oldest row does not block the next valid evaluation", async () => {
  const f = monitorFixture(), store = new (await import("../src/accounts/personal-tools/digital-twin/monitor-store.ts")).TwinMonitorStore(f.db, () => 1);
  const stale = store.enqueue(f.group, f.event, 1_000);
  const currentGroup = f.instances.updateGroupRouting(f.identity.ownerAccountId, f.group.twinId, f.group.id, f.group.revision, { instructions: "changed" });
  const next = store.enqueue(currentGroup, { ...f.event, messageId: "next-valid" }, 1_100);
  f.db.query("INSERT INTO twin_instance_context(twin_id,identity_json,conversation_id,message_id,message_json,context_epoch) VALUES(?,?,?,?,?,?)")
    .run(f.instance.id, JSON.stringify(f.identity), "room", "next-valid", JSON.stringify({ ...f.event, messageId: "next-valid" }), "");
  const runner = new TwinMonitorRunner(f.db, { identity: f.identity, evaluator: actEvaluator, maxConcurrentInbox: 1, now: () => 2_000 });
  await runner.drain();
  expect(store.get(stale.evaluationId)).toMatchObject({ state: "skipped_stale" });
  expect(store.get(next.evaluationId)).toMatchObject({ state: "queued" });
  await runner.stop(); f.close();
});

test("a non-anchor member of an admitted batch is deduplicated durably", async () => {
  const f = monitorFixture(), runner = new TwinMonitorRunner(f.db, { identity: f.identity, evaluator: actEvaluator, maxConcurrentInbox: 1, now: () => 1_000 });
  const source = { provider: "digital_twin", conversationId: "room", messageId: "anchor", digitalTwin: { twinId: f.instance.id, batchMessageIds: ["anchor", f.event.messageId] } };
  f.db.query("INSERT INTO personal_requests(request_id,user_id,source_key,idempotency_key,admission_json,source_json,agent_json,input,input_digest,policy_json,catalog_revision,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("task-batch", f.identity.ownerAccountId, "source", "idem", "{}", JSON.stringify(source), "{}", "", "digest", "{}", 1, 1);
  runner.observe(f.identity, f.event, route("suppressed"), "self");
  await runner.drain();
  expect(f.db.query("SELECT state FROM twin_monitor_evaluations").get()).toEqual({ state: "skipped_triggered" });
  await runner.stop(); f.close();
});

test("telemetry uses reason codes and never echoes the monitor prompt", async () => {
  const { TwinReceipts } = await import("../src/accounts/personal-tools/digital-twin/receipts.ts");
  const { TwinMonitorStore } = await import("../src/accounts/personal-tools/digital-twin/monitor-store.ts");
  const f = monitorFixture(), store = new TwinMonitorStore(f.db, () => 1), evaluation = store.enqueue(f.group, f.event, 1_000);
  store.claimNext(f.group.twinId, f.group.id, 2_000, "worker", 5_000);
  store.recordFailure(evaluation.evaluationId, "worker", f.group.instructions, 2_100);
  const receipts = new TwinReceipts(f.db, () => true, () => 1);
  const telemetry = receipts.telemetry(f.identity.ownerAccountId, f.instance.id, 3_000);
  expect(JSON.stringify(telemetry)).not.toContain(f.group.instructions);
  expect(telemetry.messages[0]?.monitorReason).toBe("monitor_completion_failed");
  f.close();
});

test("stop aborts without consuming an attempt and restart recovers the pending evaluation", async () => {
  let now = 1_000;
  const f = monitorFixture();
  const first = new TwinMonitorRunner(f.db, { evaluator: { evaluate: async (_g, _e, signal) => new Promise((_resolve, reject) => {
    if (signal.aborted) { reject(new Error("aborted")); return; }
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  }) }, maxConcurrentInbox: 1, now: () => now });
  first.observe(f.identity, f.event, route(), "self");
  await Bun.sleep(5);
  await first.stop();
  expect(f.db.query("SELECT state,attempts,lease_owner FROM twin_monitor_evaluations").get()).toEqual({ state: "pending", attempts: 0, lease_owner: null });
  const second = new TwinMonitorRunner(f.db, { evaluator: actEvaluator, maxConcurrentInbox: 1, now: () => now });
  await second.drain();
  expect(f.db.query("SELECT state FROM twin_monitor_evaluations").get()).toEqual({ state: "queued" });
  await second.stop(); f.close();
});

test("identity change retires retryable old work without pumping the old identity", async () => {
  const f = monitorFixture(), store = new (await import("../src/accounts/personal-tools/digital-twin/monitor-store.ts")).TwinMonitorStore(f.db, () => 1);
  const event = (messageId: string) => ({ ...f.event, messageId });
  const context = (twinId: string, identity: typeof f.identity, value: ReturnType<typeof event>) => f.db.query("INSERT INTO twin_instance_context(twin_id,identity_json,conversation_id,message_id,message_json,context_epoch) VALUES(?,?,?,?,?,?)")
    .run(twinId, JSON.stringify(identity), "room", value.messageId, JSON.stringify(value), "");
  const failedEvent = event("old-failed"); context(f.instance.id, f.identity, failedEvent);
  const failed = store.enqueue(f.group, failedEvent, 1_000);
  for (const [attempt, now] of [1_000, 31_000, 151_000].entries()) {
    const lease = store.claimNext(f.instance.id, f.group.id, now, `worker-${attempt}`, 5_000)!;
    expect(lease.evaluationId).toBe(failed.evaluationId);
    store.recordFailure(failed.evaluationId, lease.leaseOwner!, "monitor_completion_failed", now);
  }
  expect(store.get(failed.evaluationId)).toMatchObject({ state: "failed", attempts: 3 });
  const pendingEvent = event("old-pending"); context(f.instance.id, f.identity, pendingEvent);
  const pending = store.enqueue(f.group, pendingEvent, 200_000);
  const overflowEvent = event("old-overflow"); context(f.instance.id, f.identity, overflowEvent);
  const overflow = store.enqueue(f.group, overflowEvent, 200_000);
  store.skip(f.group, overflowEvent, "overflow", "evaluation_overflow", 200_000);

  const currentIdentity = { ...f.identity, generation: 2 };
  const currentTwin = f.instances.create(f.identity.ownerAccountId, { name: "Current", agentId: "agent", identity: currentIdentity, defaultAliases: ["current"] });
  const [candidate] = f.instances.saveCandidates(f.identity.ownerAccountId, currentTwin.id, [{ conversationId: "room", name: "Current" }], 200_000);
  const [selected] = f.instances.selectGroups(f.identity.ownerAccountId, currentTwin.id, [candidate!.id], 200_001);
  const currentGroup = f.instances.updateGroupRouting(f.identity.ownerAccountId, currentTwin.id, selected!.id, 1, { instructions: "current monitor", monitorEnabled: true, monitorAction: "prompt" });
  f.db.query("UPDATE twin_instances SET enabled=1 WHERE id=?").run(currentTwin.id);
  f.db.query("UPDATE twin_groups SET enabled=1,host_execution_authorized=1 WHERE id=?").run(currentGroup.id);
  const currentEvent = event("current-pending"); context(currentTwin.id, currentIdentity, currentEvent);
  const current = store.enqueue(currentGroup, currentEvent, 200_002);

  // Starting a second verified profile for the same owner must preserve outstanding
  // evaluations from the other connected identity.
  store.markIdentityStale(currentIdentity, 200_002, [currentIdentity, f.identity]);
  expect(store.get(pending.evaluationId)?.state).toBe("pending");
  store.markIdentityStale(currentIdentity, 200_003);
  expect(store.get(failed.evaluationId)).toMatchObject({ state: "skipped_stale" });
  expect(store.get(pending.evaluationId)).toMatchObject({ state: "skipped_stale" });
  expect(store.get(overflow.evaluationId)).toMatchObject({ state: "skipped_stale" });
  expect(store.get(current.evaluationId)).toMatchObject({ state: "pending" });
  let calls = 0;
  const oldRunner = new TwinMonitorRunner(f.db, { identity: f.identity, evaluator: { evaluate: async () => { calls++; return { decision: "act" as const, reason: "must not run" }; } }, maxConcurrentInbox: 1, now: () => 200_004 });
  await oldRunner.drain();
  expect(calls).toBe(0);
  await oldRunner.stop(); f.close();
});

import { expect, test } from "bun:test";
import { actEvaluator, ignoreEvaluator, monitorFixture } from "./helpers/twin-monitor.ts";
import { TwinMonitorRunner } from "../src/accounts/personal-tools/digital-twin/monitor-runner.ts";
import { MonitorEvaluationError } from "../src/accounts/personal-tools/digital-twin/monitor-model.ts";

const route = (state: "pending_body" | "pending_mention" | "routed_alias" | "suppressed" | "expired" = "pending_mention", recipients: Array<{ twinId: string; groupId: string }> = []) => ({ state, recipients, expiresAt: 10_000 });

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

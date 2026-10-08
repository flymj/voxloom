import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";
import type { RoutineCreate } from "../src/automation/model.ts";

const scratch: string[] = [];
const registries: Registry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) registry.close();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-routine-store-"));
  scratch.push(dir);
  const path = join(dir, "registry.sqlite");
  const registry = Registry.open(path);
  registries.push(registry);
  const agent = registry.createAgent({ displayName: "Read agent", modelId: "fixture:model", instructions: "Read only", capabilityPacks: ["assistant"] });
  const local = registry.ensureLocalExecutionNode();
  const node = registry.updateExecutionNode(local.nodeId, local.revision, { maxConcurrentRuns: 5 });
  const pool = registry.createWorkspacePool({ nodeId: node.nodeId, displayName: "pool", rootPath: dir, labels: [], maxConcurrentLeases: 5 });
  const now = Date.now();
  const create = (patch: Partial<RoutineCreate> = {}) => registry.createRoutine({ displayName: "Report", agentId: agent.agentId, message: "Read report", everySeconds: 60, firstRunAt: now, workspacePoolId: pool.workspacePoolId, ...patch });
  return { registry, path, agent, node, pool, now, create };
}

describe("scheduled routine storage", () => {
  test("prevents overlapping due and manual jobs, advances past missed periods", () => {
    const { registry, create, now } = fixture();
    const routine = create();
    const [job] = registry.materializeDueRoutines(now);
    expect(registry.enqueueRoutineNow(routine.routineId, now + 1).jobId).toBe(job!.jobId);
    expect(registry.materializeDueRoutines(now + 600_000)).toEqual([]);
    expect(registry.getRoutine(routine.routineId)!.nextRunAt).toBe(now + 660_000);
    expect(registry.getRoutine(routine.routineId)!.lastEnqueuedAt).toBe(now);
  });

  test("persists schedule/immutable owner and delivery snapshots; soft deletion retains history", () => {
    const { registry, create, now } = fixture();
    const owner = { kind: "conversation" as const, installationId: "i", senderId: "s", senderDisplayName: "Sender" };
    const routine = create({ owner, delivery: { kind: "robot", robotId: "r" }, schedule: { kind: "daily", time: "09:00", timezone: "UTC" } });
    expect(routine).toMatchObject({ owner, deletedAt: null, schedule: { kind: "daily" } });
    const job = registry.enqueueRoutineNow(routine.routineId, now);
    expect(job.delivery).toEqual({ kind: "robot", robotId: "r" });
    const renamed = registry.updateRoutine(routine.routineId, routine.revision, { displayName: "Renamed" });
    expect(registry.getAutomationJob(job.jobId)!.status).toBe("queued");
    expect(() => registry.updateRoutine(routine.routineId, renamed.revision, { owner: { kind: "operator" } } as never)).toThrow();
    const changed = registry.updateRoutine(routine.routineId, renamed.revision, { delivery: { kind: "none" } });
    expect(changed.owner).toEqual(owner);
    expect(registry.getAutomationJob(job.jobId)).toMatchObject({ status: "cancelled", delivery: { kind: "robot", robotId: "r" }, errorText: expect.stringContaining("changed") });
    const deleted = registry.deleteRoutine(routine.routineId, changed.revision);
    expect(deleted).toMatchObject({ enabled: false, deletedAt: expect.any(Number) });
    expect(registry.listRoutines()).toEqual([]);
    expect(registry.listRoutines({ includeDeleted: true })).toHaveLength(1);
    expect(() => registry.enqueueRoutineNow(routine.routineId, now)).toThrow();
    expect(() => registry.updateRoutine(routine.routineId, deleted.revision, { message: "new" })).toThrow();
    expect(() => registry.setRoutineEnabled(routine.routineId, true, deleted.revision)).toThrow();
  });

  test("once run-now consumes due occurrence but cancelled/failed jobs can be manually retried", () => {
    const { registry, create, now } = fixture();
    const routine = create({ schedule: { kind: "once", at: new Date(now + 60_000).toISOString(), timezone: "UTC" } });
    const job = registry.enqueueRoutineNow(routine.routineId, now);
    expect(registry.getRoutine(routine.routineId)).toMatchObject({ enabled: true, lastEnqueuedAt: now });
    registry.cancelAutomationJob(job.jobId, job.revision, now + 1);
    expect(registry.materializeDueRoutines(now + 120_000)).toEqual([]);
    const retry = registry.enqueueRoutineNow(routine.routineId, now + 120_001);
    expect(retry.jobId).not.toBe(job.jobId);
    expect(registry.materializeDueRoutines(now + 180_000)).toEqual([]);
  });

  test("run-now checks expected revision atomically without moving recurring due time", () => {
    const { registry, create, now } = fixture();
    const routine = create();
    expect(() => registry.enqueueRoutineNow(routine.routineId, now, routine.revision + 1)).toThrow();
    expect(registry.listAutomationJobs()).toEqual([]);
    registry.enqueueRoutineNow(routine.routineId, now, routine.revision);
    expect(registry.getRoutine(routine.routineId)!.nextRunAt).toBe(routine.nextRunAt);
  });

  test("calendar materialization jumps past now and once does not auto-disable", () => {
    const { registry, create, now } = fixture();
    const at = now + 60_000;
    const once = create({ schedule: { kind: "once", at: new Date(at).toISOString(), timezone: "UTC" } });
    expect(registry.getRoutine(once.routineId)!.nextRunAt).toBe(at);
    expect(registry.materializeDueRoutines(at)).toHaveLength(1);
    expect(registry.getRoutine(once.routineId)!.enabled).toBe(true);
    expect(registry.materializeDueRoutines(at + 1)).toEqual([]);
    const daily = create({ schedule: { kind: "daily", time: "09:00", timezone: "Asia/Shanghai" } });
    const overdue = daily.nextRunAt + 20 * 86_400_000;
    expect(registry.materializeDueRoutines(overdue)).toHaveLength(1);
    expect(registry.getRoutine(daily.routineId)!.nextRunAt).toBe(daily.nextRunAt + 21 * 86_400_000);
  });

  test("pause cancels queued work; claim rejects unavailable agents and honors active leases", () => {
    const { registry, create, agent, node, now, path } = fixture();
    const routine = create();
    const queued = registry.enqueueRoutineNow(routine.routineId, now);
    const paused = registry.setRoutineEnabled(routine.routineId, false, routine.revision);
    expect(registry.getAutomationJob(queued.jobId)!.status).toBe("cancelled");
    expect(() => registry.enqueueRoutineNow(routine.routineId, now)).toThrow();
    registry.setRoutineEnabled(routine.routineId, true, paused.revision);
    const active = registry.enqueueRoutineNow(routine.routineId, now + 1);
    const claim = registry.claimAutomationJob("one", node.nodeId, now + 1, 60_000)!;
    const other = Registry.open(path); registries.push(other);
    expect(other.claimAutomationJob("two", node.nodeId, now + 2, 60_000)).toBeNull();
    expect(other.enqueueRoutineNow(routine.routineId, now + 3).jobId).toBe(active.jobId);
    expect(claim.job.attemptCount).toBe(1);
    registry.completeAutomationJob(active.jobId, "one", "done", now + 4);
    const pending = registry.enqueueRoutineNow(routine.routineId, now + 5);
    registry.setAgentEnabled(agent.agentId, false, agent.revision);
    expect(registry.claimAutomationJob("two", node.nodeId, now + 6, 60_000)).toBeNull();
    expect(registry.getAutomationJob(pending.jobId)).toMatchObject({ status: "cancelled", errorText: expect.stringContaining("Agent") });
  });

  test("expired claim reuses stable allocation and retry resets delivery markers", () => {
    const { registry, create, node, now } = fixture();
    const routine = create({ delivery: { kind: "conversation", installationId: "i" } });
    const job = registry.enqueueRoutineNow(routine.routineId, now);
    const first = registry.claimAutomationJob("one", node.nodeId, now, 1_000)!;
    const recovered = registry.claimAutomationJob("two", node.nodeId, now + 1_001, 1_000)!;
    expect(recovered.lease.allocationId).toBe(first.lease.allocationId);
    expect(recovered.lease.allocationPath).toBe(first.lease.allocationPath);
    expect(recovered.job.attemptCount).toBe(2);
    const failed = registry.failAutomationJob(job.jobId, "two", "failed", now + 1_002);
    expect(registry.recordAutomationDelivery(job.jobId, failed.attemptCount, "failure-announcement")).toBe(true);
    expect(registry.retryAutomationJob(job.jobId, failed.revision, now + 1_003)).toMatchObject({ deliveryAnnouncementId: "", deliveryError: "", status: "queued" });
  });

  test("injected creation time validates new schedules and historical schedules survive edits", () => {
    const { registry, agent, pool } = fixture();
    const now = Date.parse("2026-01-01T00:00Z");
    const input = { displayName: "Past clock", agentId: agent.agentId, message: "read", everySeconds: 60, workspacePoolId: pool.workspacePoolId, firstRunAt: now, schedule: { kind: "interval" as const, everySeconds: 60, startAt: "2026-01-01T00:01:00Z", timezone: "UTC" } };
    const routine = registry.createRoutine(input, now);
    expect(routine.nextRunAt).toBe(now + 60_000);
    expect(registry.updateRoutine(routine.routineId, routine.revision, { displayName: "renamed" }).schedule).toEqual(routine.schedule);
    expect(() => registry.createRoutine(input, now + 120_000)).toThrow();
  });

  test("busy once defers until the existing immutable run finishes", () => {
    const { registry, create, node, now } = fixture();
    const routine = create();
    const active = registry.enqueueRoutineNow(routine.routineId, now);
    registry.claimAutomationJob("worker", node.nodeId, now, 120_000);
    const changed = registry.updateRoutine(routine.routineId, routine.revision, { schedule: { kind: "once", at: new Date(now + 60_000).toISOString(), timezone: "UTC" } }, now);
    expect(registry.materializeDueRoutines(now + 60_000)).toEqual([]);
    expect(registry.getRoutine(changed.routineId)!.lastEnqueuedAt).toBeNull();
    registry.completeAutomationJob(active.jobId, "worker", "old report", now + 60_001);
    expect(registry.materializeDueRoutines(now + 60_002)).toHaveLength(1);
    expect(registry.materializeDueRoutines(now + 120_000)).toEqual([]);
  });

  test("legacy queued duplicates cannot overlap across registry connections", () => {
    const { registry, create, node, now, path } = fixture();
    const routine = create();
    const first = registry.enqueueRoutineNow(routine.routineId, now);
    registry.claimAutomationJob("one", node.nodeId, now, 60_000);
    const raw = new Database(path);
    const duplicateId = crypto.randomUUID();
    raw.query(`INSERT INTO automation_jobs(job_id,routine_id,routine_revision,agent_id,agent_revision,message,requested_workspace_pool_id,status,attempt_count,scheduled_for,available_at,created_at,updated_at)
      SELECT ?,routine_id,routine_revision,agent_id,agent_revision,message,requested_workspace_pool_id,'queued',0,scheduled_for+1,available_at,created_at,updated_at FROM automation_jobs WHERE job_id=?`).run(duplicateId, first.jobId);
    raw.close();
    const other = Registry.open(path); registries.push(other);
    expect(other.claimAutomationJob("two", node.nodeId, now + 1, 60_000)).toBeNull();
    registry.completeAutomationJob(first.jobId, "one", "done", now + 2);
    expect(other.claimAutomationJob("two", node.nodeId, now + 3, 60_000)!.job.jobId).toBe(duplicateId);
  });

  test("agent/message/schedule edits cancel queued snapshots; tombstones preserve running history", () => {
    const { registry, create, node, now } = fixture();
    const otherAgent = registry.createAgent({ displayName: "Other", modelId: "fixture:model", instructions: "Read", capabilityPacks: ["assistant"] });
    for (const patch of [{ agentId: otherAgent.agentId }, { message: "new message" }, { schedule: { kind: "daily" as const, time: "12:00", timezone: "UTC" } }]) {
      const routine = create();
      const queued = registry.enqueueRoutineNow(routine.routineId, now);
      registry.updateRoutine(routine.routineId, routine.revision, patch, now);
      expect(registry.getAutomationJob(queued.jobId)).toMatchObject({ status: "cancelled", message: "Read report", errorText: "routine configuration changed" });
    }
    const routine = create({ delivery: { kind: "robot", robotId: "robot" } });
    const active = registry.enqueueRoutineNow(routine.routineId, now);
    registry.claimAutomationJob("worker", node.nodeId, now, 60_000);
    registry.deleteRoutine(routine.routineId, routine.revision);
    expect(registry.getAutomationJob(active.jobId)!.status).toBe("running");
    expect(registry.completeAutomationJob(active.jobId, "worker", "immutable result", now + 1)).toMatchObject({ resultText: "immutable result", delivery: { kind: "robot", robotId: "robot" } });
  });

  test("result delivery is a durable idempotent outbox marker", () => {
    const { registry, create, node, now } = fixture();
    const routine = create({ delivery: { kind: "conversation", installationId: "installation" } });
    const job = registry.enqueueRoutineNow(routine.routineId, now);
    expect(job).toMatchObject({ deliveryAnnouncementId: "", deliveryError: "" });
    expect(registry.listUnpublishedAutomationJobs()).toEqual([]);
    registry.claimAutomationJob("worker", node.nodeId, now, 60_000);
    const completed = registry.completeAutomationJob(job.jobId, "worker", "result", now + 1);
    expect(registry.listUnpublishedAutomationJobs().map((j) => j.jobId)).toEqual([job.jobId]);
    expect(registry.recordAutomationDelivery(job.jobId, completed.attemptCount, "announcement")).toBe(true);
    expect(registry.recordAutomationDelivery(job.jobId, completed.attemptCount, "announcement")).toBe(true);
    expect(registry.recordAutomationDelivery(job.jobId, completed.attemptCount, "other", "late error")).toBe(false);
    expect(registry.getAutomationJob(job.jobId)).toMatchObject({ resultText: "result", deliveryAnnouncementId: "announcement", deliveryError: "" });
    expect(registry.listUnpublishedAutomationJobs()).toEqual([]);
  });

  for (const settlement of [
    { label: "announcement", announcementId: "attempt-a-announcement", error: "" },
    { label: "error", announcementId: "", error: "attempt-a-delivery-error" },
  ]) test(`stale ${settlement.label} publisher cannot settle a retried job's new attempt`, () => {
    const { registry, create, node, now, path } = fixture();
    const other = Registry.open(path); registries.push(other);
    const routine = create({ delivery: { kind: "conversation", installationId: "i" } });
    const job = registry.enqueueRoutineNow(routine.routineId, now);
    registry.claimAutomationJob("attempt-a", node.nodeId, now, 1_000);
    const failed = registry.failAutomationJob(job.jobId, "attempt-a", "first failure", now + 1);
    const observedA = registry.listUnpublishedAutomationJobs()[0]!;
    other.retryAutomationJob(job.jobId, failed.revision, now + 2);
    other.claimAutomationJob("attempt-b", node.nodeId, now + 2, 1_000);
    const completedB = other.completeAutomationJob(job.jobId, "attempt-b", "second result", now + 3);
    expect(completedB.attemptCount).toBe(observedA.attemptCount + 1);

    const staleAccepted = registry.recordAutomationDelivery(job.jobId, observedA.attemptCount, settlement.announcementId, settlement.error);
    expect(other.getAutomationJob(job.jobId)).toMatchObject({ resultText: "second result", deliveryAnnouncementId: "", deliveryError: "" });
    expect(staleAccepted).toBe(false);
    expect(other.listUnpublishedAutomationJobs()).toEqual([completedB]);
    expect(other.recordAutomationDelivery(job.jobId, completedB.attemptCount, "attempt-b-announcement")).toBe(true);
    expect(other.recordAutomationDelivery(job.jobId, completedB.attemptCount, "attempt-b-announcement")).toBe(true);
    expect(registry.recordAutomationDelivery(job.jobId, observedA.attemptCount, "attempt-b-announcement")).toBe(false);
    expect(other.getAutomationJob(job.jobId)).toMatchObject({ deliveryAnnouncementId: "attempt-b-announcement", deliveryError: "" });
    expect(other.listUnpublishedAutomationJobs()).toEqual([]);
  });

  test("v43 forward migration preserves legacy defaults and creates durable control tables", () => {
    const { registry, create, now, path } = fixture();
    const routine = create();
    const job = registry.enqueueRoutineNow(routine.routineId, now);
    const raw = new Database(path);
    for (const column of ["schedule_json", "owner_json", "delivery_json", "deleted_at"]) raw.exec(`ALTER TABLE routines DROP COLUMN ${column}`);
    for (const column of ["delivery_json", "delivery_announcement_id", "delivery_error"]) raw.exec(`ALTER TABLE automation_jobs DROP COLUMN ${column}`);
    raw.exec("DROP TABLE routine_requests; DROP TABLE routine_run_grants; UPDATE schema_meta SET version=43");
    raw.close();
    const upgraded = Registry.open(path); registries.push(upgraded);
    expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION); // current registry version (board channel + robot subscriptions + service profiles)
    expect(upgraded.getRoutine(routine.routineId)).toMatchObject({ schedule: null, owner: { kind: "operator" }, delivery: { kind: "none" }, deletedAt: null });
    expect(upgraded.getAutomationJob(job.jobId)).toMatchObject({ delivery: { kind: "none" }, deliveryAnnouncementId: "", deliveryError: "" });
    expect(upgraded.listPendingRoutineRequests(now)).toEqual([]);
  });
});

describe("bounded automation lists", () => {
  test("job filters run before pagination and pages preserve existing history order", () => {
    const { registry, create, node, now } = fixture();
    const routine = create();
    const foreign = create();
    const failedIds: string[] = [];
    for (let index = 0; index < 5; index++) {
      const at = now + index * 10;
      const job = registry.enqueueRoutineNow(routine.routineId, at);
      registry.claimAutomationJob("worker", node.nodeId, at, 1_000);
      if (index % 2 === 0) {
        registry.failAutomationJob(job.jobId, "worker", `failure ${index}`, at + 1);
        failedIds.unshift(job.jobId);
      } else registry.completeAutomationJob(job.jobId, "worker", `result ${index}`, at + 1);
      const other = registry.enqueueRoutineNow(foreign.routineId, at + 2);
      registry.claimAutomationJob("worker", node.nodeId, at + 2, 1_000);
      registry.failAutomationJob(other.jobId, "worker", "foreign failure", at + 3);
    }
    const first = registry.listAutomationJobs({ routineId: routine.routineId, status: "failed", limit: 2, offset: 0 });
    const second = registry.listAutomationJobs({ routineId: routine.routineId, status: "failed", limit: 2, offset: 2 });
    expect(first.map((job) => job.jobId)).toEqual(failedIds.slice(0, 2));
    expect(second.map((job) => job.jobId)).toEqual(failedIds.slice(2));
    expect([...first, ...second].map((job) => job.jobId)).toEqual(failedIds);
    expect(registry.listAutomationJobs({ routineId: routine.routineId, status: "failed", offset: 1 }).map((job) => job.jobId)).toEqual(failedIds.slice(1));
    expect(registry.listAutomationJobs({ routineId: "missing", limit: 1 })).toEqual([]);
    expect(registry.listAutomationJobs()).toHaveLength(10);
  });

  test("job summary projection omits task/results but retains complete errors for redaction", () => {
    const { registry, create, node, now } = fixture();
    const message = "message ".repeat(1_000);
    const result = "large durable result ".repeat(100_000);
    const error = "large error ".repeat(1_000);
    const routine = create({ message, delivery: { kind: "conversation", installationId: "i" } });
    const job = registry.enqueueRoutineNow(routine.routineId, now);
    registry.claimAutomationJob("worker", node.nodeId, now, 1_000);
    const completed = registry.completeAutomationJob(job.jobId, "worker", result, now + 1);
    const summary = registry.listAutomationJobs({ routineId: routine.routineId, summary: true, limit: 1 });
    expect(summary[0]!.resultText.length).toBe(0);
    expect(summary).toEqual([
      { ...completed, message: "", resultText: "", messageTruncated: true, errorTextTruncated: false },
    ]);
    expect(registry.getAutomationJob(job.jobId)!.resultText).toBe(result);
    expect(registry.listAutomationJobs()[0]).toEqual(completed);
    const next = registry.enqueueRoutineNow(routine.routineId, now + 2);
    registry.claimAutomationJob("worker", node.nodeId, now + 2, 1_000);
    const failed = registry.failAutomationJob(next.jobId, "worker", error, now + 3);
    expect(failed.errorText.length).toBeGreaterThan(300);
    expect(registry.listAutomationJobs({ routineId: routine.routineId, status: "failed", summary: true })).toEqual([
      { ...failed, message: "", resultText: "", messageTruncated: true, errorTextTruncated: false },
    ]);
    const shortRoutine = create();
    registry.enqueueRoutineNow(shortRoutine.routineId, now + 4);
    expect(registry.listAutomationJobs({ routineId: shortRoutine.routineId, summary: true })[0]).toMatchObject({ message: "", messageTruncated: true, errorTextTruncated: false });
  });

  test("owner filtering precedes routine pagination and keeps foreign rows out of the page", () => {
    const { registry, agent, pool, now } = fixture();
    const owner = { kind: "conversation" as const, installationId: "group-a", senderId: "sender-a", senderDisplayName: "A" };
    const filter = { agentId: agent.agentId, installationId: owner.installationId, senderId: owner.senderId };
    const foreignAgent = registry.createAgent({ displayName: "foreign", modelId: "fixture:model", instructions: "Read", capabilityPacks: ["assistant"] });
    let sequence = 0;
    const add = (patch: Partial<RoutineCreate> = {}) => registry.createRoutine({ displayName: "Listed", agentId: agent.agentId, message: "long message ".repeat(100), everySeconds: 60, firstRunAt: now, workspacePoolId: pool.workspacePoolId, ...patch }, now + sequence++);
    add();
    add({ owner: { ...owner, installationId: "group-b" } });
    add({ owner: { ...owner, senderId: "sender-b" } });
    add({ owner, agentId: foreignAgent.agentId });
    const first = add({ owner });
    add({ owner: { ...owner, installationId: "group-b" } });
    const deleted = add({ owner });
    registry.deleteRoutine(deleted.routineId, deleted.revision);
    const second = add({ owner });
    const third = add({ owner });
    const ids = [first, second, third].map((routine) => routine.routineId);
    expect(registry.listRoutines({ owner: filter, limit: 2 }).map((routine) => routine.routineId)).toEqual(ids.slice(0, 2));
    expect(registry.listRoutines({ owner: filter, limit: 2, offset: 2 }).map((routine) => routine.routineId)).toEqual(ids.slice(2));
    expect(registry.listRoutines({ owner: filter, offset: 1 }).map((routine) => routine.routineId)).toEqual(ids.slice(1));
    expect(registry.listRoutines({ owner: filter, includeDeleted: true, limit: 2, offset: 1 }).map((routine) => routine.routineId)).toEqual([deleted.routineId, second.routineId]);
    expect(registry.listRoutines({ owner: { ...filter, installationId: "no-such-group" }, limit: 2 })).toEqual([]);
    expect(registry.listRoutines({ owner: { ...filter, senderId: "no-such-sender" }, limit: 2 })).toEqual([]);
    expect(registry.listRoutines({ owner: filter, summary: true, limit: 1 })).toEqual([{ ...first, message: "", messageTruncated: true }]);
    expect(registry.getRoutine(first.routineId)!.message).toBe(first.message);
    expect(registry.listRoutines()).toHaveLength(8);
  });

  test("SQL-filtered lists never map excluded snapshots", () => {
    const { registry, create, agent, now, path } = fixture();
    const owner = { kind: "conversation" as const, installationId: "group", senderId: "sender", senderDisplayName: "Sender" };
    const selected = create({ owner });
    const foreign = create();
    const selectedJob = registry.enqueueRoutineNow(selected.routineId, now);
    const foreignJob = registry.enqueueRoutineNow(foreign.routineId, now + 1);
    const raw = new Database(path);
    raw.query("UPDATE routines SET schedule_json='not-json' WHERE routine_id=?").run(foreign.routineId);
    raw.query("UPDATE automation_jobs SET delivery_json='not-json' WHERE job_id=?").run(foreignJob.jobId);
    raw.close();
    expect(registry.listAutomationJobs({ routineId: selected.routineId, limit: 1 })).toEqual([selectedJob]);
    expect(registry.listRoutines({ owner: { agentId: agent.agentId, installationId: owner.installationId, senderId: owner.senderId }, limit: 1 })).toEqual([selected]);
  });

  test("list pagination rejects invalid and unbounded values", () => {
    const { registry } = fixture();
    for (const limit of [0, -1, 1.5, 1_001, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => registry.listRoutines({ limit })).toThrow();
      expect(() => registry.listAutomationJobs({ limit })).toThrow();
    }
    for (const offset of [-1, 1.5, 1_000_001, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => registry.listRoutines({ offset })).toThrow();
      expect(() => registry.listAutomationJobs({ offset })).toThrow();
    }
    expect(registry.listRoutines({ limit: 1_000, offset: 1_000_000 })).toEqual([]);
    expect(registry.listAutomationJobs({ limit: 1_000, offset: 1_000_000 })).toEqual([]);
  });
});

const requestInput = (now: number) => ({ commandId: "command", agentId: "agent", installationId: "installation", senderId: "sender", senderDisplayName: "Sender", operation: "create" as const, payload: { message: "read" }, confirmCode: "123456", now, expiresAt: now + 60_000 });

describe("routine grants and confirmation storage", () => {
  test("grant replay cannot rebind identity and prune removes old grants", () => {
    const { registry, now } = fixture();
    const input = { clientRequestId: "client", agentId: "agent", agentRevision: 1, installationId: "installation", senderId: "sender", senderDisplayName: "Sender", requestText: "read", createdAt: now };
    registry.recordRoutineGrant(input);
    registry.recordRoutineGrant(input);
    expect(registry.getRoutineGrant("client")).toEqual(input);
    expect(() => registry.recordRoutineGrant({ ...input, senderId: "attacker" })).toThrow();
    registry.pruneRoutineGrants(now + 1);
    expect(registry.getRoutineGrant("client")).toBeNull();
  });

  test("request command replay, pending code collisions, prompt attempts and expiry", () => {
    const { registry, now } = fixture();
    const request = registry.createRoutineRequest(requestInput(now));
    expect(registry.createRoutineRequest(requestInput(now)).requestId).toBe(request.requestId);
    expect(() => registry.createRoutineRequest({ ...requestInput(now), commandId: "different" })).toThrow();
    expect(registry.findRoutineRequestByCode({ installationId: "installation", senderId: "sender", code: "123456" })!.requestId).toBe(request.requestId);
    expect(registry.findRoutineRequestByCode({ installationId: "installation", senderId: "other", code: "123456" })).toBeNull();
    expect(registry.claimRoutineRequestPrompt(request.requestId, now, 100)).toBe(1);
    registry.recordRoutineRequestPrompt({ requestId: request.requestId, expectedAttempt: 1, now, outcome: "retry", nextAt: now + 100 });
    expect(registry.listPendingRoutineRequests(now)).toEqual([]);
    expect(registry.listPendingRoutineRequests(now + 100)).toHaveLength(1);
    expect(registry.claimRoutineRequestPrompt(request.requestId, now + 100, 100)).toBe(2);
    registry.recordRoutineRequestPrompt({ requestId: request.requestId, expectedAttempt: 2, now: now + 100, outcome: "sent" });
    expect(registry.getRoutineRequest(request.requestId)).toMatchObject({ promptAttempts: 2, promptedAt: now + 100 });
    expect(registry.listPendingRoutineRequests(now + 101)).toEqual([]);
    registry.expireRoutineRequests(now + 60_000);
    expect(registry.getRoutineRequest(request.requestId)!.status).toBe("expired");
    expect(registry.createRoutineRequest({ ...requestInput(now + 60_000), commandId: "different" }).status).toBe("pending");
  });

  test("resolution authorizes identity, rolls callback failures back and confirms exactly once", () => {
    const { registry, create, now } = fixture();
    const request = registry.createRoutineRequest(requestInput(now));
    const resolution = { requestId: request.requestId, installationId: "installation", senderId: "sender", decision: "confirm" as const, now: now + 1 };
    expect(() => registry.resolveRoutineRequest({ ...resolution, senderId: "other" }, () => ({ routineId: "bad" }))).toThrow();
    const before = registry.listRoutines().length;
    expect(() => registry.resolveRoutineRequest(resolution, () => { create(); throw new Error("rollback"); })).toThrow("rollback");
    expect(registry.listRoutines()).toHaveLength(before);
    expect(registry.getRoutineRequest(request.requestId)!.status).toBe("pending");
    let applied = 0;
    const apply = () => { applied++; return { routineId: create().routineId }; };
    const confirmed = registry.resolveRoutineRequest(resolution, apply);
    expect(confirmed.status).toBe("confirmed");
    expect(registry.resolveRoutineRequest({ ...resolution, now: now + 70_000 }, apply)).toEqual(confirmed);
    expect(applied).toBe(1);
    expect(registry.getRoutineRequest(request.requestId)!.result).toEqual(confirmed.result);
  });

  test("prompt reservation excludes competing workers and counts each attempt once", () => {
    const { registry, now, path } = fixture();
    const request = registry.createRoutineRequest(requestInput(now));
    const other = Registry.open(path); registries.push(other);
    expect(registry.claimRoutineRequestPrompt(request.requestId, now, 1_000)).toBe(1);
    expect(other.claimRoutineRequestPrompt(request.requestId, now, 1_000)).toBeNull();
    registry.recordRoutineRequestPrompt({ requestId: request.requestId, expectedAttempt: 1, now: now + 1, outcome: "retry", nextAt: now + 2_000 });
    expect(registry.getRoutineRequest(request.requestId)!.promptAttempts).toBe(1);
    expect(other.claimRoutineRequestPrompt(request.requestId, now + 2_000, 1_000)).toBe(2);
    other.recordRoutineRequestPrompt({ requestId: request.requestId, expectedAttempt: 2, now: now + 2_001, outcome: "sent" });
    expect(registry.getRoutineRequest(request.requestId)).toMatchObject({ promptAttempts: 2, promptedAt: now + 2_001 });
  });

  for (const outcome of ["retry", "failed", "sent"] as const) {
    test(`stale prompt ${outcome} cannot settle or shorten a newer worker's reservation`, () => {
      const { registry, now, path } = fixture();
      const other = Registry.open(path); registries.push(other);
      const request = registry.createRoutineRequest(requestInput(now));
      registry.claimRoutineRequestPrompt(request.requestId, now, 1_000);
      const attemptA = registry.getRoutineRequest(request.requestId)!.promptAttempts;
      other.claimRoutineRequestPrompt(request.requestId, now + 1_000, 1_000);
      const reservedB = other.getRoutineRequest(request.requestId)!;
      expect(reservedB.promptAttempts).toBe(attemptA + 1);

      registry.recordRoutineRequestPrompt({ requestId: request.requestId, expectedAttempt: attemptA, now: now + 1_001, outcome, nextAt: now + 1_001 });
      expect(other.getRoutineRequest(request.requestId)).toEqual(reservedB);
      expect(registry.claimRoutineRequestPrompt(request.requestId, now + 1_002, 1_000)).toBeNull();
      other.recordRoutineRequestPrompt({ requestId: request.requestId, expectedAttempt: reservedB.promptAttempts, now: now + 1_003, outcome: "sent" });
      expect(registry.getRoutineRequest(request.requestId)).toMatchObject({ promptAttempts: 2, promptedAt: now + 1_003 });
      expect(registry.listPendingRoutineRequests(now + 2_000)).toEqual([]);
    });
  }

  test("cancel and expiration never invoke apply", () => {
    const { registry, now } = fixture();
    const request = registry.createRoutineRequest(requestInput(now));
    const resolution = { requestId: request.requestId, installationId: "installation", senderId: "sender", now: now + 1 };
    const apply = () => { throw new Error("must not apply"); };
    expect(registry.resolveRoutineRequest({ ...resolution, decision: "cancel" }, apply).status).toBe("cancelled");
    const expired = registry.createRoutineRequest({ ...requestInput(now), commandId: "later" });
    expect(registry.resolveRoutineRequest({ ...resolution, requestId: expired.requestId, decision: "confirm", now: now + 60_000 }, apply).status).toBe("expired");
  });
});

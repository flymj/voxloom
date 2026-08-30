import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";

import type { DomainEventEnvelope } from "../src/events/domain-event.ts";

const opened: Database[] = [];

afterEach(() => {
  while (opened.length > 0) opened.pop()!.close();
});

async function loadEventModules() {
  const storePath = "../src/events/sqlite-event-store.ts";
  const runnerPath = "../src/events/projection-runner.ts";
  const [storeModule, runnerModule] = await Promise.all([
    import(storePath).catch(() => null),
    import(runnerPath).catch(() => null),
  ]);
  expect(storeModule).not.toBeNull();
  expect(runnerModule).not.toBeNull();
  if (storeModule === null || runnerModule === null) {
    throw new Error("event modules are unavailable");
  }
  return { ...storeModule, ...runnerModule };
}

function database(): Database {
  const value = new Database(":memory:", { strict: true });
  opened.push(value);
  return value;
}

function queuedCommand(payload: Record<string, unknown> = { taskId: "task-1" }) {
  return {
    commandId: "cmd-1",
    correlationId: "corr-1",
    appends: [{
      aggregateType: "coding_attempt" as const,
      aggregateId: "attempt-1",
      expectedSequence: 0,
      events: [{
        eventId: "event-1",
        eventType: "CodingAttemptQueued",
        eventSchemaVersion: 1,
        occurredAt: 100,
        actor: { kind: "agent" as const, id: "agent-1" },
        causationEventId: null,
        payload,
      }],
    }],
    result: { attemptId: "attempt-1" },
  };
}

describe("SQLite domain event store", () => {
  test("replays an identical command once and rejects an idempotency collision", async () => {
    const { SqliteDomainEventStore } = await loadEventModules();
    const events = new SqliteDomainEventStore(database(), {
      installationId: "installation-1",
      now: () => 110,
    });
    const command = queuedCommand();

    const first = events.appendCommand(command);
    const replay = events.appendCommand(command);

    expect(first.replayed).toBe(false);
    expect(replay).toEqual({ ...first, replayed: true });
    expect(events.readAggregate("coding_attempt", "attempt-1")).toEqual([
      expect.objectContaining({
        eventId: "event-1",
        globalPosition: 1,
        aggregateSequence: 1,
        commandId: "cmd-1",
        correlationId: "corr-1",
        installationId: "installation-1",
        payload: { taskId: "task-1" },
        recordedAt: 110,
      }),
    ]);
    expect(() => events.appendCommand(queuedCommand({ taskId: "task-2" })))
      .toThrow("domain command idempotency collision");
  });

  test("rejects a stale aggregate sequence without appending a partial command", async () => {
    const { SqliteDomainEventStore } = await loadEventModules();
    const events = new SqliteDomainEventStore(database(), {
      installationId: "installation-1",
      now: () => 110,
    });
    events.appendCommand(queuedCommand());

    expect(() => events.appendCommand({
      commandId: "cmd-2",
      correlationId: "corr-1",
      appends: [{
        aggregateType: "coding_attempt",
        aggregateId: "attempt-1",
        expectedSequence: 0,
        events: [{
          eventId: "event-2",
          eventType: "CodingAttemptRunning",
          eventSchemaVersion: 1,
          occurredAt: 120,
          actor: { kind: "scheduler", id: "worker-1" },
          causationEventId: "event-1",
          payload: { runId: "run-1" },
        }],
      }],
      result: { runId: "run-1" },
    })).toThrow("event stream concurrency conflict");
    expect(events.readAfter(0, 10)).toHaveLength(1);
  });

  test("resumes a deterministic projection from its durable checkpoint", async () => {
    const { ProjectionRunner, SqliteDomainEventStore } = await loadEventModules();
    const db = database();
    const events = new SqliteDomainEventStore(db, {
      installationId: "installation-1",
      now: () => 110,
    });
    events.appendCommand(queuedCommand());
    events.appendCommand({
      commandId: "cmd-2",
      correlationId: "corr-1",
      appends: [{
        aggregateType: "coding_attempt",
        aggregateId: "attempt-1",
        expectedSequence: 1,
        events: [{
          eventId: "event-2",
          eventType: "CodingAttemptRunning",
          eventSchemaVersion: 1,
          occurredAt: 120,
          actor: { kind: "scheduler", id: "worker-1" },
          causationEventId: "event-1",
          payload: { runId: "run-1" },
        }],
      }],
      result: { runId: "run-1" },
    });
    const projector = {
      name: "event-count",
      version: 1,
      reset(database: Database) {
        database.exec("DROP TABLE IF EXISTS event_count");
        database.exec("CREATE TABLE event_count(value INTEGER NOT NULL)");
        database.query("INSERT INTO event_count(value) VALUES(0)").run();
      },
      apply(database: Database) {
        database.query("UPDATE event_count SET value=value+1").run();
      },
      digest(database: Database) {
        const row = database.query("SELECT value FROM event_count").get() as {
          value: number;
        };
        return `count:${row.value}`;
      },
    };
    projector.reset(db);
    const runner = new ProjectionRunner(db, events);

    expect(runner.catchUp(projector, 1)).toEqual({ applied: 2, position: 2 });
    expect(runner.catchUp(projector, 1)).toEqual({ applied: 0, position: 2 });
    expect(events.loadCheckpoint("event-count")).toEqual({
      projectionName: "event-count",
      projectionVersion: 1,
      globalPosition: 2,
      stateDigest: "count:2",
      updatedAt: 110,
    });
  });

  test("advances a projection checkpoint atomically with an inline command projection", async () => {
    const { ProjectionRunner, SqliteDomainEventStore } = await loadEventModules();
    const db = database();
    const events = new SqliteDomainEventStore(db, {
      installationId: "installation-1",
      now: () => 110,
    });
    const projector = {
      name: "inline-event-count",
      version: 1,
      reset(database: Database) {
        database.exec("DROP TABLE IF EXISTS inline_event_count");
        database.exec("CREATE TABLE inline_event_count(value INTEGER NOT NULL)");
        database.query("INSERT INTO inline_event_count(value) VALUES(0)").run();
      },
      apply(database: Database) {
        database.query("UPDATE inline_event_count SET value=value+1").run();
      },
      digest(database: Database) {
        const row = database.query(
          "SELECT value FROM inline_event_count",
        ).get() as { value: number };
        return `count:${row.value}`;
      },
    };
    projector.reset(db);
    const runner = new ProjectionRunner(db, events);

    events.appendCommand(
      queuedCommand(),
      (appended: readonly DomainEventEnvelope[]) =>
        runner.applyInline(projector, appended),
    );

    expect(events.loadCheckpoint("inline-event-count")).toEqual({
      projectionName: "inline-event-count",
      projectionVersion: 1,
      globalPosition: 1,
      stateDigest: "count:1",
      updatedAt: 110,
    });
    expect(runner.catchUp(projector)).toEqual({ applied: 0, position: 1 });
    expect(db.query("SELECT value FROM inline_event_count").get()).toEqual({
      value: 1,
    });
  });
});

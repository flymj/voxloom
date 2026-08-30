import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  resolveWorkspacePaths,
  WorkspaceIdentityMismatchError,
  WorkspaceStore,
} from "../src/workspaces/workspace-store.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "voxloom-workspaces-"));
  roots.push(root);
  return root;
}

test("workspace paths accept only UUID identities and cannot escape the root", () => {
  const root = fixtureRoot();
  const workspacesDir = join(root, "workspaces");

  expect(() => resolveWorkspacePaths(workspacesDir, "../outside")).toThrow(
    "workspace id must be a UUID",
  );
  expect(existsSync(join(root, "outside"))).toBe(false);

  const workspaceId = crypto.randomUUID();
  expect(resolveWorkspacePaths(workspacesDir, workspaceId)).toEqual({
    root: join(workspacesDir, workspaceId),
    database: join(workspacesDir, workspaceId, "workspace.sqlite"),
    staticKnowledge: join(workspacesDir, workspaceId, "knowledge", "static"),
  });
});

test("two installations open physically separate owner-only workspace stores", () => {
  const root = fixtureRoot();
  const manager = new WorkspaceManager(join(root, "workspaces"));
  const first = {
    workspaceId: crypto.randomUUID(),
    installationId: crypto.randomUUID(),
  };
  const second = {
    workspaceId: crypto.randomUUID(),
    installationId: crypto.randomUUID(),
  };

  const firstStore = manager.open(first);
  const secondStore = manager.open(second);

  expect(firstStore.paths.root).not.toBe(secondStore.paths.root);
  expect(firstStore.paths.database).not.toBe(secondStore.paths.database);
  expect(firstStore.identity()).toEqual({ ...first, schemaVersion: 15 });
  expect(secondStore.identity()).toEqual({ ...second, schemaVersion: 15 });
  expect(firstStore.count("coding_task_message_effects")).toBe(0);
  expect(firstStore.count("coding_task_attempts")).toBe(0);
  expect(firstStore.count("coding_task_results")).toBe(0);
  expect(firstStore.count("domain_events")).toBe(0);
  expect(firstStore.count("domain_commands")).toBe(0);
  expect(firstStore.count("projection_checkpoints")).toBe(0);
  expect(statSync(firstStore.paths.root).mode & 0o777).toBe(0o700);
  expect(statSync(firstStore.paths.database).mode & 0o777).toBe(0o600);
  expect(statSync(secondStore.paths.root).mode & 0o777).toBe(0o700);
  expect(statSync(secondStore.paths.database).mode & 0o777).toBe(0o600);

  manager.close();
});

test("a workspace database refuses a different installation identity", () => {
  const root = fixtureRoot();
  const workspacesDir = join(root, "workspaces");
  const workspaceId = crypto.randomUUID();
  const originalInstallationId = crypto.randomUUID();
  WorkspaceStore.open({
    workspacesDir,
    workspaceId,
    installationId: originalInstallationId,
  }).close();

  expect(() =>
    WorkspaceStore.open({
      workspacesDir,
      workspaceId,
      installationId: crypto.randomUUID(),
    }),
  ).toThrow(WorkspaceIdentityMismatchError);

  const reopened = WorkspaceStore.open({
    workspacesDir,
    workspaceId,
    installationId: originalInstallationId,
  });
  expect(reopened.identity().installationId).toBe(originalInstallationId);
  reopened.close();
});

test("independent managers converge on one first-open metadata row", async () => {
  const root = fixtureRoot();
  const workspacesDir = join(root, "workspaces");
  const identity = {
    workspaceId: crypto.randomUUID(),
    installationId: crypto.randomUUID(),
  };
  const first = new WorkspaceManager(workspacesDir);
  const second = new WorkspaceManager(workspacesDir);

  const [a, b] = await Promise.all([
    Promise.resolve().then(() => first.open(identity)),
    Promise.resolve().then(() => second.open(identity)),
  ]);

  expect(a.identity()).toEqual(b.identity());
  expect(a.count("workspace_meta")).toBe(1);
  first.close();
  second.close();
});

test("workspace exposes an empty installation-owned domain event stream", () => {
  const root = fixtureRoot();
  const store = WorkspaceStore.open({
    workspacesDir: join(root, "workspaces"),
    workspaceId: crypto.randomUUID(),
    installationId: crypto.randomUUID(),
    now: () => 100,
  });

  expect(store.domainEvents().readAfter(0, 10)).toEqual([]);
  store.close();
});

test("upgrades a version 14 event store to accept the intake aggregate without rewriting history", () => {
  const root = fixtureRoot();
  const workspacesDir = join(root, "workspaces");
  const identity = {
    workspaceId: crypto.randomUUID(),
    installationId: crypto.randomUUID(),
  };
  const original = WorkspaceStore.open({
    workspacesDir,
    ...identity,
    now: () => 100,
  });
  const first = original.domainEvents().appendCommand({
    commandId: "coding-command",
    correlationId: "coding-correlation",
    appends: [{
      aggregateType: "coding_attempt",
      aggregateId: "attempt-1",
      expectedSequence: 0,
      events: [{
        eventId: "coding-event",
        eventType: "CodingAttemptQueued",
        eventSchemaVersion: 1,
        occurredAt: 90,
        actor: { kind: "agent", id: "agent-1" },
        causationEventId: null,
        payload: { attemptId: "attempt-1" },
      }],
    }],
    result: { attemptId: "attempt-1" },
  });
  const originalDigest = first.events[0]!.payloadDigest;
  const databasePath = original.paths.database;
  original.close();

  const legacy = new Database(databasePath, { strict: true });
  legacy.exec(`
    DROP INDEX idx_domain_events_command;
    DROP INDEX idx_domain_events_correlation;
    ALTER TABLE domain_events RENAME TO domain_events_current;
    CREATE TABLE domain_events(
      global_position INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      aggregate_type TEXT NOT NULL CHECK(aggregate_type IN (
        'coding_task','coding_attempt','coding_delivery','coding_feedback'
      )),
      aggregate_id TEXT NOT NULL,
      aggregate_sequence INTEGER NOT NULL CHECK(aggregate_sequence > 0),
      event_type TEXT NOT NULL,
      event_schema_version INTEGER NOT NULL CHECK(event_schema_version > 0),
      occurred_at INTEGER NOT NULL,
      recorded_at INTEGER NOT NULL,
      command_id TEXT NOT NULL,
      correlation_id TEXT NOT NULL,
      causation_event_id TEXT,
      installation_id TEXT NOT NULL,
      actor_json TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      payload_digest TEXT NOT NULL,
      UNIQUE(aggregate_type,aggregate_id,aggregate_sequence)
    );
    INSERT INTO domain_events SELECT * FROM domain_events_current;
    DROP TABLE domain_events_current;
    CREATE INDEX idx_domain_events_command
      ON domain_events(command_id,global_position);
    CREATE INDEX idx_domain_events_correlation
      ON domain_events(correlation_id,global_position);
    UPDATE workspace_meta SET schema_version=14;
  `);
  legacy.close();

  const reopened = WorkspaceStore.open({
    workspacesDir,
    ...identity,
    now: () => 110,
  });
  const appended = reopened.domainEvents().appendCommand({
    commandId: "intake-decision:inbox-1",
    correlationId: "inbox-1",
    appends: [{
      aggregateType: "intake",
      aggregateId: "intake:inbox-1",
      expectedSequence: 0,
      events: [{
        eventId: "intake-event",
        eventType: "IntakeDecisionRecorded",
        eventSchemaVersion: 1,
        occurredAt: 105,
        actor: { kind: "agent", id: "agent-1" },
        causationEventId: null,
        payload: { inboxId: "inbox-1" },
      }],
    }],
    result: { inboxId: "inbox-1" },
  });

  expect(reopened.identity().schemaVersion).toBe(15);
  expect(reopened.domainEvents().readAfter(0, 10).map((event) => ({
    eventId: event.eventId,
    position: event.globalPosition,
    digest: event.payloadDigest,
  }))).toEqual([
    { eventId: "coding-event", position: 1, digest: originalDigest },
    {
      eventId: "intake-event",
      position: 2,
      digest: appended.events[0]!.payloadDigest,
    },
  ]);
  reopened.close();

  const database = new Database(databasePath, { strict: true });
  expect(database.query("SELECT schema_version FROM workspace_meta").get())
    .toEqual({ schema_version: 15 });
  database.close();
});

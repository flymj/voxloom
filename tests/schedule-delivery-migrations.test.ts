import {offlineMigrateControlForTest} from './helpers/offline-control-migration.ts';
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore, SCHEMA_V24, SCHEMA_V25 } from "../src/accounts/personal-tools/control-store.ts";
import { PersonalScheduleStore, type ConversationDestination } from "../src/accounts/personal-tools/schedule-store.ts";
import { ChannelTaskLedger, CHANNEL_LEDGER_SCHEMA_VERSION, type SubmitIntakeInput } from "../src/accounts/personal-tools/channel-ledger.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const SCHEDULE = "22222222-2222-4222-8222-222222222222";
const NOW = Date.parse("2026-10-07T00:00:00Z");
const DAY = 86_400_000;
const roots: string[] = [];
const handles: Array<{ close(): void }> = [];

test("v25 migration preserves delivery and history without guessing an execution source from another Agent", () => {
  const path = root();
  mkdirSync(join(path, "control"), { mode: 0o700 });
  const file = join(path, "control", "personal-tools.sqlite"), old = raw(file);
  chmodSync(file, 0o600);
  old.exec(SCHEMA_V25);
  const schedules = new PersonalScheduleStore(old);
  const created = schedules.create({ userId: USER, ownerAccountId: USER, agentId: "original", message: "report",
    schedule: { kind: "interval", everySeconds: 900 }, destination: { kind: "task_page" }, createdFromRequestId: "missing-creator", now: NOW });
  old.query("UPDATE personal_schedules SET destination_json=? WHERE schedule_id=?").run(JSON.stringify({ ...destination, agentId: "other-agent" }), created.scheduleId);
  old.query("INSERT INTO personal_schedule_runs(schedule_id,scheduled_for,outcome,created_at,delivery_outcome) VALUES(?,?,'skipped',?,'delivered')").run(created.scheduleId, NOW, NOW);
  const before = old.query("SELECT * FROM personal_schedules").all(), runs = old.query("SELECT * FROM personal_schedule_runs").all();
  old.close();
  offlineMigrateControlForTest(path);
  const migrated = control(path), check = raw(file); handles.push(check);
  expect(check.query("SELECT * FROM personal_schedules").all()).toEqual(before.map(row => ({ ...row as object, execution_source_json: null })));
  expect(check.query("SELECT * FROM personal_schedule_runs").all()).toEqual(runs.map(row => ({ ...row as object, execution_source_json: null })));
  const plan = migrated.schedules().get(USER, created.scheduleId)!;
  expect(plan.executionSource).toBeNull();
  expect(migrated.schedules().creationRequest(plan)).toBeNull();
  expect(check.query("PRAGMA foreign_key_check").all()).toEqual([]);
});
afterEach(() => {
  for (const handle of handles.splice(0)) handle.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function root(): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "schedule-migrations-")));
  roots.push(path);
  return path;
}
function control(path: string): PersonalControlStore {
  const store = PersonalControlStore.open(path, { isUserEnabled: () => true });
  handles.push(store);
  return store;
}
function ledger(path: string): ChannelTaskLedger {
  const store = ChannelTaskLedger.open(path, { now: () => NOW });
  handles.push(store);
  return store;
}
function raw(path: string): Database {
  const db = new Database(path);
  handles.push(db);
  return db;
}
const destination: ConversationDestination = {
  kind: "conversation", provider: "dingtalk", hostAccountId: USER, installationId: "installation", connectionId: "connection",
  connectionScope: "dingtalk:app:corp", conversationId: "conversation", conversationKind: "direct",
  recipient: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff", displayName: "Owner" },
  agentId: "assistant", ownerAccountId: USER, consent: { at: NOW, requestId: "consent-request" },
};

describe("scheduled conversation delivery migrations", () => {
  test("genuine control v24 preserves task-page history and unrelated data, then persists conversation binding and delivery state", () => {
    const path = root();
    mkdirSync(join(path, "control"), { mode: 0o700 });
    const file = join(path, "control", "personal-tools.sqlite");
    const old = raw(file);
    chmodSync(file, 0o600);
    old.exec(SCHEMA_V24);
    expect(old.query("PRAGMA user_version").get()).toEqual({ user_version: 24 });
    expect(old.query<{ name: string }, []>("PRAGMA table_info(personal_schedule_runs)").all().map(row => row.name))
      .toEqual(["schedule_id", "scheduled_for", "outcome", "request_id", "reason", "created_at"]);
    old.query("INSERT INTO personal_accounts(user_id,provider,counter,revision,generation,state,identity_json,capabilities_json,checked_at) VALUES(?,?,3,4,3,'connected',?,?,?)")
      .run(USER, "fixture-provider", JSON.stringify({ subjectId: "external-account" }), JSON.stringify([{ id: "read", ready: true }]), NOW);
    const accountBefore = old.query("SELECT * FROM personal_accounts").all();
    const schedules = new PersonalScheduleStore(old);
    const created = schedules.create({ userId: USER, ownerAccountId: USER, agentId: "assistant", message: "daily status",
      schedule: { kind: "daily", time: "09:00", timezone: "Asia/Shanghai" }, destination: { kind: "task_page" }, createdFromRequestId: "old-request", now: NOW - DAY });
    const due = created.nextRunAt! + DAY;
    old.query("INSERT INTO personal_schedule_runs(schedule_id,scheduled_for,outcome,request_id,reason,created_at) VALUES(?,?,'created','old-occurrence',NULL,?)")
      .run(created.scheduleId, due - DAY, due - DAY + 10);
    old.query("INSERT INTO personal_schedule_runs(schedule_id,scheduled_for,outcome,request_id,reason,created_at) VALUES(?,?,'pending',NULL,NULL,?)")
      .run(created.scheduleId, due, due);
    old.query("UPDATE personal_schedules SET next_run_at=?,last_fired_at=? WHERE schedule_id=?").run(due + DAY, due, created.scheduleId);
    const scheduleBefore = schedules.get(USER, created.scheduleId);
    const runsBefore = old.query("SELECT * FROM personal_schedule_runs ORDER BY scheduled_for").all();
    old.close();

    offlineMigrateControlForTest(path);
    const migrated = control(path);
    const check = raw(file);
    expect(check.query("PRAGMA user_version").get()).toEqual({ user_version: 37 });
    expect(check.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(check.query("SELECT * FROM personal_accounts").all()).toEqual(accountBefore);
    expect(migrated.schedules().get(USER, created.scheduleId)).toEqual(scheduleBefore);
    expect(check.query("SELECT schedule_id,scheduled_for,outcome,request_id,reason,created_at,destination_json,delivery_outcome,send_key FROM personal_schedule_runs ORDER BY scheduled_for").all()).toEqual(
      runsBefore.map(row => ({ ...row as Record<string, unknown>, destination_json: null, delivery_outcome: "pending", send_key: null })),
    );
    expect(migrated.schedules().listPending(10)).toMatchObject([{ scheduleId: created.scheduleId, scheduledFor: due }]);
    expect(migrated.schedules().occurrence(created.scheduleId, due)).toMatchObject({ destination: { kind: "task_page" }, deliveryOutcome: "pending", sendKey: null });
    expect(migrated.schedules().listRuns(USER, created.scheduleId, 10)).toHaveLength(2);

    const bound = migrated.schedules().update(USER, created.scheduleId, created.revision, { destination }, due);
    const next = bound.nextRunAt!;
    expect(migrated.schedules().materializeDue(next)).toHaveLength(1);
    expect(migrated.schedules().resolveRun(created.scheduleId, next, "created", { requestId: "new-occurrence" }, next)).toBe(true);
    expect(migrated.schedules().beginSend(created.scheduleId, next, "send-attempt")).toBe(true);
    migrated.close();
    check.close();

    const reopened = control(path);
    expect(reopened.schedules().get(USER, created.scheduleId)?.destination).toEqual(destination);
    expect(reopened.schedules().occurrence(created.scheduleId, due)?.destination).toEqual({ kind: "task_page" });
    expect(reopened.schedules().occurrence(created.scheduleId, next)).toMatchObject({ destination, deliveryOutcome: "pending", sendKey: "send-attempt" });
    expect(reopened.schedules().recordDelivery(created.scheduleId, next, "delivered")).toBe(true);
    expect(reopened.schedules().recordDelivery(created.scheduleId, next, "fallback:send_rejected:retry")).toBe(false);
    reopened.close();
    expect(control(path).schedules().occurrence(created.scheduleId, next)).toMatchObject({ destination, deliveryOutcome: "delivered", sendKey: null });
  });

  test("genuine ledger v15 preserves intake, outbox, session and stream rows; scheduled intake remains idempotent after migration and reopen", () => {
    const path = root();
    const file = join(path, "control", "channel-tasks.sqlite");
    const before = ledger(path);
    const input: SubmitIntakeInput = {
      provider: "dingtalk", hostAccountId: USER, connectionId: "connection", installationId: "installation",
      conversationId: "conversation", conversationKind: "direct", messageId: "ordinary-message", sender: destination.recipient,
      agentOwnerId: USER, agentId: "assistant", agentRevision: 2, text: "ordinary input", correlationId: "original-correlation",
    };
    const { intakeId } = before.submitIntake(input);
    const { deliveryId } = before.enqueueDelivery({ intakeId, dedupeKey: "old-reply", kind: "result", audience: "initiator", text: "queued reply" });
    const session = before.openSession({ userId: USER, agentOwnerId: USER, agentId: "assistant", connectionScope: "dingtalk:app:corp", conversationId: "conversation" });
    const taintedSession = before.markSessionTainted(session.scopeKey, session.epoch);
    before.ensureStreamRecord({ streamId: "old-stream", intakeId, targetKind: "conversation", hostAccountId: USER,
      connectionId: "connection", conversationId: "conversation", conversationKind: "direct", mode: "streaming" });
    before.publishStreamVersion("old-stream", 1, "a".repeat(64));
    const oldIntake = before.getIntake(intakeId);
    const oldDelivery = before.getDelivery(deliveryId);
    const oldStream = before.streamRecord("old-stream");
    before.close();

    // Remove the actual v16 column: a version stamp alone would not exercise the migration.
    const old = raw(file);
    old.exec("ALTER TABLE intake DROP COLUMN schedule_origin_json; PRAGMA user_version=15;");
    expect(old.query<{ name: string }, []>("PRAGMA table_info(intake)").all().some(row => row.name === "schedule_origin_json")).toBe(false);
    const tables = ["intake", "outbox", "sessions", "stream_record"] as const;
    const snapshots = tables.map(table => old.query(`SELECT * FROM ${table}`).all());
    old.close();

    const migrated = ledger(path);
    const check = raw(file);
    expect(check.query("PRAGMA user_version").get()).toEqual({ user_version: CHANNEL_LEDGER_SCHEMA_VERSION });
    expect(check.query("PRAGMA foreign_key_check").all()).toEqual([]);
    for (const [index, table] of tables.entries()) {
      expect(check.query(`SELECT * FROM ${table}`).all()).toEqual(table === "intake"
        ? snapshots[index]!.map(row => ({ ...row as Record<string, unknown>, schedule_origin_json: null })) : snapshots[index]!);
    }
    expect(migrated.getIntake(intakeId)).toEqual(oldIntake);
    expect(migrated.getIntake(intakeId)?.scheduleOrigin).toBeUndefined();
    expect(migrated.getDelivery(deliveryId)).toEqual(oldDelivery);
    expect(migrated.getSession(session.scopeKey)).toEqual(taintedSession);
    expect(migrated.streamRecord("old-stream")).toEqual(oldStream);
    const scheduled: SubmitIntakeInput = { ...input, messageId: `schedule:${SCHEDULE}:${NOW}`, text: "scheduled input",
      scheduleOrigin: { scheduleId: SCHEDULE, scheduledFor: NOW, userId: USER } };
    const first = migrated.submitIntake(scheduled);
    expect(first.created).toBe(true);
    expect(migrated.submitIntake(scheduled)).toEqual({ intakeId: first.intakeId, created: false });
    migrated.close();
    check.close();

    const reopened = ledger(path);
    expect(reopened.submitIntake(input)).toEqual({ intakeId, created: false });
    expect(reopened.submitIntake(scheduled)).toEqual({ intakeId: first.intakeId, created: false });
    expect(reopened.findScheduleIntake(SCHEDULE, NOW)).toMatchObject({ intakeId: first.intakeId, scheduleOrigin: scheduled.scheduleOrigin });
    expect(reopened.getIntake(first.intakeId)?.scheduleOrigin).toEqual(scheduled.scheduleOrigin);
    expect(() => reopened.submitIntake({ ...scheduled, scheduleOrigin: { ...scheduled.scheduleOrigin!, scheduledFor: NOW + 1 } }))
      .toThrow("channel_ledger_conflict");
    expect(reopened.listIntake({ limit: 10 })).toHaveLength(2);
  });
});

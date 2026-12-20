import {offlineMigrateControlForTest,removeMultiTwinFixtureSchema} from './helpers/offline-control-migration.ts';
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { PersonalScheduleError, type PersonalScheduleStore } from "../src/accounts/personal-tools/schedule-store.ts";
import { mapScheduleError } from "../src/control/schedule-tools.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const NOW = Date.parse("2026-10-07T00:00:00Z");
const roots: string[] = [];
const stores: PersonalControlStore[] = [];
afterEach(() => { for (const s of stores.splice(0)) { try { s.close(); } catch { /* closed */ } } for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

function fixture() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "personal-schedule-store-")));
  roots.push(path);
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  stores.push(control);
  const store: PersonalScheduleStore = control.schedules();
  const base = (extra: Record<string, unknown> = {}) => ({
    userId: A, ownerAccountId: A, agentId: "agent-1", message: "check the build", schedule: { kind: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    destination: { kind: "task_page" as const }, createdFromRequestId: "req-1", now: NOW, ...extra,
  });
  return { control, store, path, base };
}
const code = (fn: () => unknown): string | null => { try { fn(); return null; } catch (error) { return error instanceof PersonalScheduleError ? error.code : "other"; } };

describe("schedule store", () => {
  test("create computes the next occurrence and the record round-trips for its user only", () => {
    const { store, base } = fixture();
    const created = store.create(base());
    expect(created).toMatchObject({ userId: A, agentId: "agent-1", enabled: true, revision: 1, lastFiredAt: null, destination: { kind: "task_page" } });
    expect(created.nextRunAt).toBe(Date.parse("2026-10-07T01:00:00Z"));
    expect(store.get(A, created.scheduleId)).toEqual(created);
    expect(store.get(B, created.scheduleId)).toBeNull();
    expect(store.list(B)).toEqual([]);
    expect(store.list(A).map(row => row.scheduleId)).toEqual([created.scheduleId]);
  });
  test("finished one-shots leave list() and the quota; unfired ones still count", () => {
    const { store, base } = fixture();
    const once = (i: number) => store.create(base({ schedule: { kind: "once", at: new Date(NOW + 1000 + i).toISOString(), timezone: "Asia/Shanghai" } }));
    const created = Array.from({ length: 20 }, (_, i) => once(i));
    expect(code(() => once(99))).toBe("schedule_limit");
    const due = store.materializeDue(NOW + 60_000);
    expect(due).toHaveLength(20);
    // pending runs keep them active
    expect(code(() => once(99))).toBe("schedule_limit");
    expect(store.list(A)).toHaveLength(20);
    for (const occ of due) {
      expect(store.resolveRun(occ.schedule.scheduleId, occ.scheduledFor, "created", { requestId: `r-${occ.scheduledFor}` }, NOW)).toBe(true);
      expect(store.recordDelivery(occ.schedule.scheduleId, occ.scheduledFor, "delivered")).toBe(true);
    }
    expect(store.list(A)).toEqual([]);
    expect(store.list(A, { includeFinished: true })).toHaveLength(20);
    expect(store.get(A, created[0]!.scheduleId)).not.toBeNull();
    expect(store.listRuns(A, created[0]!.scheduleId, 5)).toHaveLength(1);
    expect(code(() => once(99))).toBeNull();
    expect(store.list(A)).toHaveLength(1);
  });
  test("input limits: message length, interval floor, past once, 20 live schedules", () => {
    const { store, base } = fixture();
    expect(code(() => store.create(base({ message: "" })))).toBe("invalid_input");
    expect(code(() => store.create(base({ message: "x".repeat(8193) })))).toBe("invalid_input");
    expect(code(() => store.create(base({ schedule: { kind: "interval", everySeconds: 899 } })))).toBe("invalid_input");
    expect(code(() => store.create(base({ schedule: { kind: "interval", everySeconds: 900 } })))).toBeNull();
    expect(code(() => store.create(base({ schedule: { kind: "once", at: "2026-10-06T00:00:00Z" } })))).toBe("invalid_input");
    expect(code(() => store.create(base({ schedule: { kind: "bogus" } })))).toBe("invalid_input");
    for (let i = 0; i < 19; i += 1) store.create(base());
    expect(code(() => store.create(base()))).toBe("schedule_limit");
    expect(code(() => store.create(base({ userId: B, ownerAccountId: B })))).toBeNull();
  });
  test("the cap is 20 live schedules of the target agent; other agents and a full account do not block it", () => {
    const { store, base } = fixture();
    for (let i = 0; i < 20; i += 1) {
      const row = store.create(base({ agentId: "crowded" }));
      store.setEnabled(A, row.scheduleId, 1, false, NOW);
    }
    expect(code(() => store.create(base({ agentId: "crowded" })))).toBe("schedule_limit");
    expect(code(() => store.create(base({ ownerAccountId: B, agentId: "crowded" })))).toBeNull();
    for (let i = 0; i < 19; i += 1) store.create(base({ agentId: "open" }));
    expect(code(() => store.create(base({ agentId: "open" })))).toBeNull();
    expect(code(() => store.create(base({ agentId: "open" })))).toBe("schedule_limit");
    expect(store.list(A).filter(row => row.agentId === "open")).toHaveLength(20);
    expect(store.list(A)).toHaveLength(41);
    expect(mapScheduleError(new PersonalScheduleError("schedule_limit"))).toEqual({
      isError: true, payload: { code: "limit_exceeded", message: "This Agent already has 20 schedules." },
    });
  });
  test("update, pause, resume and delete are revision-CAS and per user", () => {
    const { store, base } = fixture();
    const s = store.create(base());
    expect(code(() => store.update(A, s.scheduleId, 9, { message: "x" }, NOW))).toBe("stale");
    const updated = store.update(A, s.scheduleId, 1, { message: "new text", schedule: { kind: "daily", time: "10:30", timezone: "Asia/Shanghai" } }, NOW);
    expect(updated).toMatchObject({ revision: 2, message: "new text", nextRunAt: Date.parse("2026-10-07T02:30:00Z") });
    expect(code(() => store.update(A, s.scheduleId, 1, { message: "x" }, NOW))).toBe("stale");
    const paused = store.setEnabled(A, s.scheduleId, 2, false, NOW);
    expect(paused).toMatchObject({ enabled: false, revision: 3, nextRunAt: null });
    expect(store.setEnabled(A, s.scheduleId, 3, true, NOW + 1000)).toMatchObject({ enabled: true, revision: 4, nextRunAt: Date.parse("2026-10-07T02:30:00Z") });
    expect(code(() => store.setEnabled(B, s.scheduleId, 4, false, NOW))).toBe("not_found");
    expect(code(() => store.remove(B, s.scheduleId, 4, NOW))).toBe("not_found");
    store.remove(A, s.scheduleId, 4, NOW);
    expect(store.get(A, s.scheduleId)).toBeNull();
    expect(code(() => store.update(A, s.scheduleId, 5, { message: "x" }, NOW))).toBe("not_found");
    expect(store.list(A)).toEqual([]);
  });
  test("materializeDue advances recurring schedules atomically and clears once", () => {
    const { store, base } = fixture();
    const daily = store.create(base());
    const once = store.create(base({ schedule: { kind: "once", at: "2026-10-07T03:00:00Z" } }));
    expect(store.materializeDue(NOW + 1000)).toEqual([]);
    const at = daily.nextRunAt!;
    const due = store.materializeDue(at + 500);
    expect(due.map(row => [row.schedule.scheduleId, row.scheduledFor, row.missed])).toEqual([[daily.scheduleId, at, 0]]);
    expect(store.get(A, daily.scheduleId)).toMatchObject({ nextRunAt: at + 86_400_000, lastFiredAt: at });
    expect(store.materializeDue(at + 600)).toEqual([]);
    const onceDue = store.materializeDue(Date.parse("2026-10-07T03:00:01Z"));
    expect(onceDue.map(row => row.schedule.scheduleId)).toEqual([once.scheduleId]);
    expect(store.get(A, once.scheduleId)).toMatchObject({ nextRunAt: null, lastFiredAt: Date.parse("2026-10-07T03:00:00Z") });
    expect(store.materializeDue(Date.parse("2026-10-09T00:00:00Z")).map(row => row.schedule.scheduleId)).toEqual([daily.scheduleId]);
  });
  test("a paused or deleted schedule never materializes", () => {
    const { store, base } = fixture();
    const a = store.create(base()), b = store.create(base());
    store.setEnabled(A, a.scheduleId, 1, false, NOW);
    store.remove(A, b.scheduleId, 1, NOW);
    expect(store.materializeDue(NOW + 10 * 86_400_000)).toEqual([]);
  });
  test("missed occurrences: the latest is made durable as pending, earlier ones are recorded as skipped missed_while_down in the same step", () => {
    const { store, base } = fixture();
    const s = store.create(base());
    const due = store.materializeDue(s.nextRunAt! + 3 * 86_400_000 + 5);
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({ scheduledFor: s.nextRunAt! + 3 * 86_400_000, missed: 3 });
    const runs = store.listRuns(A, s.scheduleId, 20);
    expect(runs.map(r => [r.scheduledFor, r.outcome, r.reason])).toEqual([
      [s.nextRunAt! + 3 * 86_400_000, "pending", null],
      ...[2, 1, 0].map(i => [s.nextRunAt! + i * 86_400_000, "skipped", "missed_while_down"]),
    ]);
  });
  test("materializeDue inserts the pending row in the same step that advances the schedule, and listPending returns it in order", () => {
    const { store, base } = fixture();
    const a = store.create(base()), b = store.create(base({ schedule: { kind: "daily", time: "10:00", timezone: "Asia/Shanghai" } }));
    store.materializeDue(b.nextRunAt! + 10);
    const pending = store.listPending(10);
    expect(pending.map(p => [p.scheduleId, p.scheduledFor])).toEqual([[a.scheduleId, a.nextRunAt!], [b.scheduleId, b.nextRunAt!]]);
    expect(pending.every(p => p.schedule !== null && p.schedule.nextRunAt !== null && p.schedule.nextRunAt > b.nextRunAt!)).toBe(true);
    expect(store.materializeDue(b.nextRunAt! + 20)).toEqual([]);
    expect(store.listPending(1)).toHaveLength(1);
  });
  test("resolveRun updates a pending row only: the first resolve wins, a second is a no-op", () => {
    const { store, base } = fixture();
    const s = store.create(base());
    store.materializeDue(s.nextRunAt! + 10);
    expect(store.resolveRun(s.scheduleId, s.nextRunAt!, "created", { requestId: "req-a" }, NOW)).toBe(true);
    expect(store.resolveRun(s.scheduleId, s.nextRunAt!, "skipped", { reason: "agent_unavailable" }, NOW)).toBe(false);
    expect(store.resolveRun(s.scheduleId, 1234, "created", { requestId: "x" }, NOW)).toBe(false);
    expect(store.listRuns(A, s.scheduleId, 20)).toEqual([{ scheduledFor: s.nextRunAt!, outcome: "created", reason: null, requestId: "req-a", createdAt: s.nextRunAt! + 10 }]);
    expect(store.listPending(10)).toEqual([]);
    expect(store.listRuns(A, s.scheduleId, 1)).toHaveLength(1);
    expect(store.listRuns(B, s.scheduleId, 20)).toEqual([]);
  });
  test("a pending row of a deleted schedule is listed with a null schedule so it can be resolved as changed", () => {
    const { store, base } = fixture();
    const s = store.create(base());
    store.materializeDue(s.nextRunAt! + 10);
    store.remove(A, s.scheduleId, 1, NOW);
    expect(store.listPending(10).map(p => [p.scheduleId, p.schedule])).toEqual([[s.scheduleId, null]]);
  });
  test("pauseUser pauses every live schedule of that user only", () => {
    const { store, base } = fixture();
    const a = store.create(base()), b = store.create(base({ userId: B, ownerAccountId: B }));
    expect(store.pauseUser(A, NOW)).toBe(1);
    expect(store.get(A, a.scheduleId)).toMatchObject({ enabled: false, nextRunAt: null, revision: 2 });
    expect(store.get(B, b.scheduleId)).toMatchObject({ enabled: true });
  });
  test("a v8 database migrates to v9 keeping its data, and the schedule tables exist", () => {
    const { control, path, base } = fixture();
    control.schedules().create(base());
    control.close();
    const raw = new Database(join(path, "control", "personal-tools.sqlite"));
    expect(raw.query("PRAGMA user_version").get()).toEqual({ user_version: 38 });
    removeMultiTwinFixtureSchema(raw);
    raw.exec("DROP TABLE personal_plugin_preparations; DROP TABLE personal_plugin_snapshots; DROP TRIGGER personal_capture_eligibility_immutable; ALTER TABLE personal_requests DROP COLUMN plugin_capture_eligible; DROP TRIGGER personal_consumer_claim_insert; DROP TRIGGER personal_consumer_claim_bind; DROP TRIGGER personal_consumer_intent_insert; DROP TRIGGER personal_consumer_intent_immutable; DROP INDEX personal_claim_consumer; DROP INDEX personal_intent_consumer; ALTER TABLE personal_provider_claims DROP COLUMN consumer_request_id; ALTER TABLE personal_provider_claims DROP COLUMN consumer_runtime_ticket; ALTER TABLE personal_process_intents DROP COLUMN consumer_request_id; DROP TABLE personal_plugin_claim_resources; DROP TABLE personal_plugin_binding_resources; DROP TABLE personal_plugin_commands; DROP TABLE personal_plugin_installations; DROP TABLE plugin_dependency_references; DROP TABLE plugin_dependency_selections; DROP TABLE plugin_dependency_bindings; DROP TABLE plugin_bootstrap; DROP TABLE plugin_lifecycle_history; DROP TABLE plugin_references; DROP TABLE plugin_active; DROP TABLE plugin_versions; DROP TABLE a2a_artifact_links; DROP TABLE a2a_inbound_tasks; DROP TABLE agent_artifact_grants; DROP TABLE agent_artifacts; DROP TABLE agent_waiters; DROP TABLE agent_messages; DROP TABLE agent_calls; DROP TABLE personal_schedule_runs; DROP TABLE personal_schedules; ALTER TABLE personal_requests DROP COLUMN team_context_json; DROP TABLE twin_resource_notices; DROP TABLE twin_drafts; DROP TABLE twin_owner_replies; DROP TABLE twin_result_facts; DROP TABLE twin_trigger_history; DROP TABLE twin_active_tasks; DROP TABLE twin_mcp_audit; DROP TABLE twin_triggers; DROP TABLE twin_context; DROP TABLE twin_events; DROP TABLE twin_candidates; DROP TABLE twin_groups; DROP TABLE IF EXISTS twin_self_catchup; DROP TABLE twin_configs; DROP TABLE personal_twin_stream_subscriptions; DROP TABLE personal_twin_stream_owners; DROP TABLE personal_twin_stream_fences; DROP INDEX personal_twin_stream_occupation; DROP TRIGGER personal_claim_kind_immutable; DROP INDEX personal_provider_occupation; ALTER TABLE personal_provider_claims DROP COLUMN stream_slot; ALTER TABLE personal_provider_claims DROP COLUMN claim_kind; CREATE UNIQUE INDEX personal_provider_occupation ON personal_provider_claims(user_id,provider) WHERE released_at IS NULL; PRAGMA user_version=8");
    raw.close();
    offlineMigrateControlForTest(path);
    const reopened = PersonalControlStore.open(path, { isUserEnabled: () => true });
    stores.push(reopened);
    expect(reopened.schedules().list(A)).toEqual([]);
    expect(code(() => reopened.schedules().create(base()))).toBeNull();
  });
});

test('conversation binding and consent survive reopening; delivery fallback is durable and first outcome wins', () => {
  const f = fixture();
  const destination = { kind: 'conversation', provider: 'dingtalk', installationId: 'installation', connectionId: 'connection', connectionScope: 'dingtalk:app:corp',
    conversationId: 'private-conversation-1234', conversationKind: 'direct', recipient: { clientId: 'app', corpId: 'corp', subjectKind: 'staff', subjectId: 'employee', displayName: 'Owner' },
    hostAccountId: A, agentId: 'agent-1', ownerAccountId: A, consent: { at: NOW, requestId: 'req-1' } } as const;
  const created = f.store.create(f.base({ destination }));
  f.store.materializeDue(created.nextRunAt!);
  f.store.resolveRun(created.scheduleId, created.nextRunAt!, 'created', { requestId: 'occurrence' }, NOW);
  f.store.recordDelivery(created.scheduleId, created.nextRunAt!, 'fallback:send_rejected:send_rejected');
  f.store.recordDelivery(created.scheduleId, created.nextRunAt!, 'delivered');
  f.control.close();
  const reopened = PersonalControlStore.open(f.path, { isUserEnabled: () => true }); stores.push(reopened);
  expect(reopened.schedules().get(A, created.scheduleId)?.destination).toEqual(destination);
  expect(reopened.schedules().listRuns(A, created.scheduleId, 1)[0]).toMatchObject({ deliveryOutcome: 'fallback:send_rejected:send_rejected', reason: 'send_rejected:send_rejected' });
});

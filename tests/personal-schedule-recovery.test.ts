import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { ChannelTaskLedger } from "../src/accounts/personal-tools/channel-ledger.ts";
import type { ChannelConnection, ConversationInstallation } from "../src/domain.ts";
import { recoverPersonalScheduleSources } from "../scripts/lib/personal-schedule-recovery.ts";

const USER = "11111111-1111-4111-8111-111111111111", NOW = Date.parse("2026-10-25T02:00:00Z");
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "schedule-recovery-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const control = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => control.close());
  const ledger = ChannelTaskLedger.open(root); cleanups.push(() => ledger.close());
  const db = new Database(join(root, "control", "personal-tools.sqlite")); cleanups.push(() => db.close());
  const connection = { connectionId: "bot", provider: "dingtalk", enabled: true, clientId: "app", robotCode: "robot" } as ChannelConnection;
  const installation = { installationId: "original-installation", provider: "dingtalk", connectionId: "bot", conversationId: "original-chat", agentId: "original-agent", enabled: true, state: "active" } as ConversationInstallation;
  const recipient = { clientId: "app", corpId: "corp", subjectKind: "staff" as const, subjectId: "staff", displayName: "Owner" };
  const make = (message: string) => {
    const source = { provider: "dingtalk" as const, connectionScope: "dingtalk:app:corp", conversationId: "original-chat", messageId: randomUUID() }, agent = { ownerAccountId: USER, agentId: "original-agent", revision: 1 };
    const creator = control.admitRequest(USER, { source, agent, input: "create report", policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }, idempotencyKey: randomUUID() }, NOW - 5000);
    const { intakeId } = ledger.submitIntake({ provider: "dingtalk", hostAccountId: USER, connectionId: "bot", installationId: "original-installation", conversationId: "original-chat", conversationKind: "direct",
      sender: recipient, messageId: source.messageId, agentOwnerId: USER, agentId: "original-agent", agentRevision: 1, text: "create report" });
    ledger.claimIntakeById("creator", intakeId); ledger.settleIntake("creator", intakeId, { outcome: "task", userId: USER, requestId: creator.requestId });
    const plan = control.schedules().create({ userId: USER, ownerAccountId: USER, agentId: "original-agent", message, schedule: { kind: "daily", time: "08:00", timezone: "Asia/Shanghai" },
      destination: { kind: "task_page" }, createdFromRequestId: creator.requestId, now: NOW - 5000 });
    db.query("UPDATE personal_schedules SET execution_source_json=NULL WHERE schedule_id=?").run(plan.scheduleId);
    return { userId: USER, scheduleId: plan.scheduleId, expectedRevision: 1, createdFromRequestId: creator.requestId, ownerAccountId: USER, agentId: "original-agent", conversationId: "original-chat" };
  };
  const plans = [make("report one"), make("report two")];
  const facts = { installation: () => installation, connection: () => connection, isUserEnabled: () => true, resolveSender: () => ({ userId: USER }) };
  return { db, ledger, plans, facts, snapshot: () => db.query("SELECT * FROM personal_schedules ORDER BY schedule_id").all() };
}

test("preview verifies original source without mutating plans or enqueuing executions", () => {
  const f = fixture(), before = f.snapshot();
  const result = recoverPersonalScheduleSources(f.db, f.ledger, f.facts, f.plans, { now: NOW });
  expect(result.mode).toBe("dry_run"); expect(result.plans).toHaveLength(2);
  expect(f.snapshot()).toEqual(before);
  expect(f.db.query("SELECT * FROM personal_schedule_runs").all()).toEqual([]);
});

test("recovery restores original private binding, retains timing/history and enqueues exactly one verification occurrence per plan", () => {
  const f = fixture(), before = f.snapshot() as Array<Record<string, unknown>>;
  const result = recoverPersonalScheduleSources(f.db, f.ledger, f.facts, f.plans, { now: NOW, apply: true, servicesStopped: true, enqueueAt: NOW });
  expect(result.mode).toBe("applied");
  for (const row of f.snapshot() as Array<Record<string, unknown>>) {
    const original = before.find(x => x.schedule_id === row.schedule_id)!;
    const restored: Record<string, unknown> = { ...row, execution_source_json: original.execution_source_json, destination_json: original.destination_json, revision: original.revision, updated_at: original.updated_at };
    expect(restored).toEqual(original);
    expect(JSON.parse(String(row.execution_source_json))).toMatchObject({ conversationId: "original-chat", agentId: "original-agent", conversationKind: "direct" });
    expect(JSON.parse(String(row.destination_json))).toMatchObject({ conversationId: "original-chat", deliveryTarget: "initiator", robotCode: "robot", recipient: { subjectId: "staff" } });
  }
  expect(f.db.query("SELECT count(*) AS n FROM personal_schedule_runs WHERE outcome='pending'").get()).toEqual({ n: 2 });
});

test.each(["revision", "provenance", "running", "not-stopped"] as const)("recovery refuses %s before changing either plan", mode => {
  const f = fixture(), plans = f.plans.map(x => ({ ...x }));
  if (mode === "revision") plans[1]!.expectedRevision += 1;
  if (mode === "provenance") plans[1]!.conversationId = "wrong-chat";
  if (mode === "running") f.db.query("INSERT INTO personal_schedule_runs(schedule_id,scheduled_for,outcome,created_at) VALUES(?,?,'pending',?)").run(plans[1]!.scheduleId, NOW - 1, NOW);
  const before = f.snapshot(), runs = f.db.query("SELECT * FROM personal_schedule_runs").all();
  expect(() => recoverPersonalScheduleSources(f.db, f.ledger, f.facts, plans, { now: NOW, apply: true, servicesStopped: mode !== "not-stopped", enqueueAt: NOW })).toThrow();
  expect(f.snapshot()).toEqual(before); expect(f.db.query("SELECT * FROM personal_schedule_runs").all()).toEqual(runs);
});

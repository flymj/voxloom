import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { ChannelTaskLedger } from "../src/accounts/personal-tools/channel-ledger.ts";
import { ScheduleConversationDelivery } from "../src/accounts/personal-tools/schedule-conversation.ts";
import type { ChannelConnection, ConversationInstallation } from "../src/domain.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const NOW = Date.parse("2026-10-25T00:00:00Z");
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "schedule-source-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  let control = PersonalControlStore.open(root, { isUserEnabled: () => true });
  cleanups.push(() => control.close());
  const binding = { kind: "conversation" as const, provider: "dingtalk" as const,
    hostAccountId: USER, installationId: "original-installation", connectionId: "bot",
    connectionScope: "dingtalk:app:corp", conversationId: "original-private-chat", conversationKind: "direct" as const,
    recipient: { clientId: "app", corpId: "corp", subjectKind: "staff" as const, subjectId: "staff", displayName: "Owner" },
    agentId: "original-agent", ownerAccountId: USER };
  const destination = { ...binding, consent: { at: NOW, requestId: "creator" } };
  const create = () => control.schedules().create({ userId: USER, ownerAccountId: USER, agentId: "original-agent",
    message: "daily report", schedule: { kind: "interval", everySeconds: 900 }, destination,
    executionSource: binding, createdFromRequestId: "creator", now: NOW });
  return { root, get control() { return control; }, get store() { return control.schedules(); }, binding, destination, create,
    reopen: () => { control.close(); control = PersonalControlStore.open(root, { isUserEnabled: () => true }); } };
}

test("editing delivery from another Agent preserves the confirmed execution conversation across restart", () => {
  const f = fixture(), original = f.create();
  const changed = f.store.update(USER, original.scheduleId, 1, { destination: { ...f.destination,
    installationId: "other-installation", conversationId: "other-group", conversationKind: "group", agentId: "other-agent" } }, NOW + 1);
  expect(changed.executionSource).toEqual(f.binding);
  expect(changed.destination).toMatchObject({ conversationId: "other-group", agentId: "other-agent" });
  f.reopen();
  expect(f.store.get(USER, original.scheduleId)?.executionSource).toEqual(f.binding);
});

function legacyFixture(options: { missingRequest?: boolean; mismatchedAgent?: boolean; contradictoryInstallation?: boolean } = {}) {
  const f = fixture(), ledger = ChannelTaskLedger.open(f.root); cleanups.push(() => ledger.close());
  const source = { provider: "dingtalk" as const, connectionScope: "dingtalk:app:corp", conversationId: "original-private-chat", messageId: randomUUID() };
  const agent = { ownerAccountId: USER, agentId: options.mismatchedAgent ? "another-agent" : "original-agent", revision: 1 };
  const creator = f.control.admitRequest(USER, { source, agent, input: "create my daily report", policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }, idempotencyKey: randomUUID() }, NOW,
    options.contradictoryInstallation ? { installation: { hostAccountId: USER, installationId: "contradictory" } } : undefined);
  const original = f.store.create({ userId: USER, ownerAccountId: USER, agentId: "original-agent", message: "report", schedule: { kind: "interval", everySeconds: 900 }, destination: f.destination,
    createdFromRequestId: options.missingRequest ? randomUUID() : creator.requestId, now: NOW });
  const { intakeId } = ledger.submitIntake({ provider: "dingtalk", hostAccountId: USER, installationId: "original-installation", connectionId: "bot", conversationId: "original-private-chat", conversationKind: "direct",
    messageId: source.messageId, sender: f.binding.recipient, agentOwnerId: USER, agentId: "original-agent", agentRevision: 1, text: "create report" });
  ledger.claimIntakeById("creator", intakeId); ledger.settleIntake("creator", intakeId, { outcome: "task", userId: USER, requestId: creator.requestId });
  f.store.update(USER, original.scheduleId, 1, { destination: { ...f.destination, installationId: "other-installation", conversationId: "other-group", conversationKind: "group", agentId: "other-agent" } }, NOW + 1);
  const db = new Database(join(f.root, "control", "personal-tools.sqlite"));
  db.query("UPDATE personal_schedules SET execution_source_json=NULL WHERE schedule_id=?").run(original.scheduleId); db.close();
  const installation = { installationId: "original-installation", provider: "dingtalk", connectionId: "bot", conversationId: "original-private-chat", agentId: "original-agent", enabled: true, state: "active" } as ConversationInstallation;
  const delivery = new ScheduleConversationDelivery({ ledger, store: f.store, installation: (_host, id) => id === "original-installation" ? installation : null,
    connection: () => ({ enabled: true, provider: "dingtalk", clientId: "app" } as ChannelConnection), resolveSender: () => ({ userId: USER }), isUserEnabled: () => true });
  return { ...f, get store() { return f.store; }, delivery, installation, schedule: f.store.get(USER, original.scheduleId)! };
}

test("legacy recovery follows the authenticated creating intake even when delivery was edited by another Agent", () => {
  const f = legacyFixture();
  expect(f.delivery.executionSource(f.schedule)).toEqual(f.binding);
  expect(f.store.get(USER, f.schedule.scheduleId)?.destination).toMatchObject({ agentId: "other-agent", conversationId: "other-group" });
  f.reopen();
  expect(f.store.get(USER, f.schedule.scheduleId)?.executionSource).toEqual(f.binding);
});

test.each(["missingRequest", "mismatchedAgent", "contradictoryInstallation"] as const)("legacy %s cannot fall back to the current delivery conversation", async option => {
  const f = legacyFixture({ [option]: true });
  expect(f.delivery.executionSource(f.schedule)).toBeNull();
  f.store.materializeDue(f.schedule.nextRunAt!);
  let admitted = false;
  expect(await f.delivery.admitOccurrence(USER, { scheduleId: f.schedule.scheduleId, scheduledFor: f.schedule.nextRunAt!, agent: { ownerAccountId: USER, agentId: "original-agent", revision: 1 }, input: "report" }, async () => { admitted = true; return randomUUID(); })).toBeNull();
  expect(admitted).toBe(false);
  expect(f.store.occurrence(f.schedule.scheduleId, f.schedule.nextRunAt!)?.deliveryOutcome).toBe("fallback:binding_invalid:execution_source_unavailable");
});

test("legacy recovery refuses an original conversation that has since been rebound", () => {
  const f = legacyFixture(); f.installation.agentId = "replacement";
  expect(f.delivery.executionSource(f.schedule)).toBeNull();
  expect(f.store.get(USER, f.schedule.scheduleId)?.executionSource).toBeNull();
});

test("queued occurrences retain execution source independently of subsequent delivery edits", () => {
  const f = fixture(), original = f.create();
  f.store.materializeDue(original.nextRunAt!);
  f.store.update(USER, original.scheduleId, 1, { destination: { kind: "task_page" } }, NOW + 1);
  f.reopen();
  expect(f.store.occurrence(original.scheduleId, original.nextRunAt!)?.executionSource).toEqual(f.binding);
  expect(f.store.occurrence(original.scheduleId, original.nextRunAt!)?.destination).toEqual(f.destination);
});

test("a captured execution source cannot name a different Agent or principal", () => {
  const f = fixture();
  for (const change of [{ agentId: "wrong-agent" }, { ownerAccountId: "other-principal" }]) {
    expect(() => f.store.create({ userId: USER, ownerAccountId: USER, agentId: "original-agent", message: "daily report",
      schedule: { kind: "interval", everySeconds: 900 }, destination: f.destination,
      executionSource: { ...f.binding, ...change }, createdFromRequestId: "creator", now: NOW })).toThrow("invalid_input");
  }
  expect(f.store.list(USER)).toEqual([]);
});

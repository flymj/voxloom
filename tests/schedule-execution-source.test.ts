import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";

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
  return { get store() { return control.schedules(); }, binding, destination, create,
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

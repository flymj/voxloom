import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { createSchedulesPort } from "../src/accounts/personal-tools/schedule-views.ts";
import { personalScheduleSchema, personalScheduleRunsSchema } from "../src/accounts/personal-tools/http-contract.ts";
import type { ConversationDestination } from "../src/accounts/personal-tools/schedule-store.ts";

const owner = "11111111-1111-4111-8111-111111111111", other = "22222222-2222-4222-8222-222222222222";
const now = Date.parse("2026-10-07T00:00:00Z");
const cleanups: (() => void)[] = [];
afterEach(() => { for (const close of cleanups.splice(0)) close(); });
function fixture() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "schedule-views-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  cleanups.push(() => { control.close(); rmSync(path, { recursive: true, force: true }); });
  const store = control.schedules();
  const destination: ConversationDestination = { kind: "conversation", provider: "dingtalk", conversationKind: "group", conversationId: "private-conversation-1234",
    installationId: "private-installation", connectionId: "private-connection", connectionScope: "private-scope", hostAccountId: "private-host",
    recipient: { clientId: "private-client", corpId: "private-corp", subjectKind: "staff", subjectId: "private-recipient", displayName: "private-name" },
    agentId: "assistant", ownerAccountId: owner, consent: { at: now, requestId: "private-consent-request" } };
  const schedule = store.create({ userId: owner, ownerAccountId: owner, agentId: "assistant", message: "check", schedule: { kind: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    destination, createdFromRequestId: "request", now });
  return { store, schedule, destination, port: createSchedulesPort(store, () => now) };
}
test("Console schedule projection redacts persisted bindings and includes consent and latest delivery", () => {
  const { store, schedule, port } = fixture();
  const projected = port.list(owner)[0]!;
  expect(projected.destination).toEqual({ kind: "conversation", provider: "dingtalk", conversationKind: "group", conversationId: "…1234", consentAt: now });
  expect(projected.lastDeliveryOutcome).toBe("pending");
  expect(personalScheduleSchema.safeParse(projected).success).toBe(true);
  expect(JSON.stringify(projected)).not.toContain("private-");
  store.materializeDue(schedule.nextRunAt!);
  expect(port.runs(owner, schedule.scheduleId, 5)[0]!.deliveryOutcome).toBe("pending");
  store.recordDelivery(schedule.scheduleId, schedule.nextRunAt!, "delivered");
  expect(port.list(owner)[0]!.lastDeliveryOutcome).toBe("delivered");
  const runs = port.runs(owner, schedule.scheduleId, 5);
  expect(runs[0]!.deliveryOutcome).toBe("delivered");
  expect(personalScheduleRunsSchema.safeParse({ runs }).success).toBe(true);
  store.materializeDue(schedule.nextRunAt! + 86_400_000);
  store.recordDelivery(schedule.scheduleId, schedule.nextRunAt! + 86_400_000, "fallback:private_result");
  expect(port.list(owner)[0]!.lastDeliveryOutcome).toBe("fallback:private_result");
  expect(port.list(other)).toEqual([]);
  expect(() => port.runs(other, schedule.scheduleId, 5)).toThrow("not_found");
});
test("Console schema rejects raw destination addressing fields", () => {
  const { port, destination } = fixture();
  const projected = port.list(owner)[0]!;
  expect(personalScheduleSchema.safeParse({ ...projected, destination }).success).toBe(false);
  expect(personalScheduleSchema.safeParse({ ...projected, destination: { ...projected.destination, recipient: destination.recipient } }).success).toBe(false);
});
test("Console resume and delete recheck group authority while pause remains available", () => {
  const { store, schedule } = fixture();
  const denied = new Error("not_shared_identity_owner"), calls: string[] = [];
  const port = createSchedulesPort(store, () => now, (record, userId) => { calls.push(userId + ":" + record.scheduleId); throw denied; });
  expect(port.act(owner, schedule.scheduleId, "pause", 1).enabled).toBe(false);
  expect(calls).toEqual([]);
  for (const action of ["resume", "delete"] as const) expect(() => port.act(owner, schedule.scheduleId, action, 2)).toThrow(denied);
  expect(calls).toHaveLength(2);
  expect(store.get(owner, schedule.scheduleId)).toMatchObject({ enabled: false, revision: 2 });
  expect(() => port.act(other, schedule.scheduleId, "delete", 2)).toThrow("not_found");
  expect(calls).toHaveLength(2);
});

test("Console prompt edits recheck group authorization before mutation and conceal foreign ids", () => {
  const { store, schedule } = fixture();
  const port = createSchedulesPort(store, () => now, () => { throw new Error("revoked_group_authority"); });
  expect(() => port.update(owner, schedule.scheduleId, { expectedRevision: 1, message: "changed" })).toThrow("revoked_group_authority");
  expect(() => port.update(other, schedule.scheduleId, { expectedRevision: 1, message: "changed" })).toThrow("not_found");
  expect(() => port.get(other, schedule.scheduleId)).toThrow("not_found");
  expect(store.get(owner, schedule.scheduleId)).toMatchObject({ revision: 1, message: "check" });
});

test("Console creates an authorized schedule once per command, preserves full prompt and validates time", () => {
  const {store} = fixture(); const authorized: string[] = [];
  const port = createSchedulesPort(store, () => now, undefined, (userId, agent) => { authorized.push(userId); if (agent.agentId !== "assistant") throw new Error("agent_denied"); });
  const input = {agent:{ownerAccountId:owner,agentId:"assistant",revision:1},message:"完整提示词\n"+"报告".repeat(200),schedule:{kind:"daily",time:"09:30",timezone:"Asia/Shanghai"} as const,idempotencyKey:"33333333-3333-4333-8333-333333333333"};
  const first=port.create!(owner,input), again=port.create!(owner,input);
  expect(first.scheduleId).toBe(again.scheduleId); expect(first.message).toBe(input.message); expect(first.destination).toEqual({kind:"task_page"}); expect(store.list(owner)).toHaveLength(2);
  expect(authorized).toEqual([owner,owner]);
  expect(()=>port.create!(owner,{...input,message:"changed"})).toThrow("invalid_input");
  expect(()=>port.create!(owner,{...input,idempotencyKey:"44444444-4444-4444-8444-444444444444",schedule:{kind:"once",at:"2020-01-01T15:00",timezone:"Asia/Shanghai"}})).toThrow("invalid_input");
  expect(()=>port.create!(owner,{...input,agent:{...input.agent,agentId:"denied"}})).toThrow("agent_denied");
  expect(()=>createSchedulesPort(store).create!(owner,input)).toThrow();
  store.remove(owner,first.scheduleId,first.revision,now);
  expect(()=>port.create!(owner,input)).toThrow("invalid_input");
  expect(store.list(owner)).toHaveLength(1);
});

// agent_self.schedule_*: gates, receipts and destination rules at the stub-link level.
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { runScheduleOperation } from "../src/accounts/personal-tools/self-schedule.ts";
import { selfRefusalMessage } from "../src/executor/self-capability.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import type { SelfExecutionPort } from "../src/accounts/personal-tools/self-protocol.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { Registry } from "../src/storage/registry.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* best effort */ } } });
const until = async (check: () => boolean | Promise<boolean>) => { for (let i = 0; i < 400; i += 1) { if (await check()) return; await Bun.sleep(10); } throw new Error("timeout"); };
const ctx = () => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 30_000 });
const daily = { kind: "daily", time: "09:00", timezone: "Asia/Shanghai" };

describe("runScheduleOperation gates", () => {
  const harness = () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "self-schedule-unit-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const control = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => control.close());
    const request = (provider: "web" | "dingtalk" | "routine" = "web") => ({
      source: { provider, connectionScope: "s", conversationId: "c", messageId: "m" }, agent: { ownerAccountId: B, agentId: "agent-1", revision: 4 },
    });
    const run = (op: Parameters<typeof runScheduleOperation>[0]["operation"], args: unknown, extra: { userId?: string; provider?: "web" | "dingtalk" | "routine" } = {}) =>
      runScheduleOperation({ store: control.schedules(), request: request(extra.provider), userId: extra.userId ?? A, requestId: "req-1", operation: op, args, now: Date.parse("2026-10-07T00:00:00Z") });
    return { run, store: () => control.schedules() };
  };
  test("every operation is refused for a routine-origin run, even with invalid args", async () => {
    const h = harness();
    for (const op of ["schedule_create", "schedule_list", "schedule_get", "schedule_update", "schedule_pause", "schedule_resume", "schedule_delete", "schedule_history"] as const) {
      await expect(h.run(op, {}, { provider: "routine" })).rejects.toMatchObject({ code: "self_scheduled_run" });
    }
  });
  test("create receipt, list, update, pause/resume, history and delete; the Agent is the task's own, shared or not", async () => {
    const h = harness();
    const created = await h.run("schedule_create", { message: "daily check", schedule: daily }) as Record<string, unknown>;
    expect(created).toMatchObject({ revision: 1, destination: { kind: "task_page" }, next_run_at: "2026-10-07T09:00:00+08:00" });
    expect(String(created.summary)).toContain("每天 09:00");
    const id = created.schedule_id as string;
    expect(await h.run("schedule_list", {})).toMatchObject({ schedules: [{ schedule_id: id, revision: 1, enabled: true, next_run_at: "2026-10-07T09:00:00+08:00" }] });
    expect(await h.run("schedule_update", { schedule_id: id, expected_revision: 1, patch: { message: "other" } })).toEqual({ schedule_id: id, revision: 2, enabled: true, next_run_at: "2026-10-07T09:00:00+08:00" });
    await expect(h.run("schedule_pause", { schedule_id: id, expected_revision: 1 })).rejects.toMatchObject({ code: "self_stale_revision" });
    expect(await h.run("schedule_pause", { schedule_id: id, expected_revision: 2 })).toEqual({ schedule_id: id, revision: 3, enabled: false, next_run_at: null });
    expect(await h.run("schedule_resume", { schedule_id: id, expected_revision: 3 })).toMatchObject({ revision: 4, enabled: true });
    expect(await h.run("schedule_history", { schedule_id: id })).toEqual({ schedule_id: id, runs: [] });
    expect(await h.run("schedule_delete", { schedule_id: id, expected_revision: 4 })).toMatchObject({ schedule_id: id, enabled: false, next_run_at: null });
    expect(await h.run("schedule_list", {})).toEqual({ schedules: [] });
  });
  test("schedule_get returns complete requirements without leaking another owner's plan", async () => {
    const h = harness();
    const message = "数".repeat(8_170) + "\n交付：固定四节，写入文档并回当前会话。";
    const created = await h.run("schedule_create", { message, schedule: daily }) as { schedule_id: string };
    const detail = await h.run("schedule_get", { schedule_id: created.schedule_id });
    expect(detail).toMatchObject({ schedule_id: created.schedule_id, message, timezone: "Asia/Shanghai", schedule: daily, enabled: true, revision: 1 });
    const { selfResultSchema } = await import("../src/accounts/personal-tools/self-protocol.ts");
    expect(selfResultSchema.safeParse(detail).success).toBe(true);
    await expect(h.run("schedule_get", { schedule_id: created.schedule_id }, { userId: B })).rejects.toMatchObject({ code: "self_schedule_not_found" });
    await expect(h.run("schedule_get", { schedule_id: created.schedule_id, userId: B })).rejects.toMatchObject({ code: "self_invalid_input" });
  });
  test("schedule_history reports a pending occurrence", async () => {
    const h = harness();
    const created = await h.run("schedule_create", { message: "m", schedule: daily }) as { schedule_id: string };
    const at = h.store().get(A, created.schedule_id)!.nextRunAt!;
    h.store().materializeDue(at + 10);
    expect(await h.run("schedule_history", { schedule_id: created.schedule_id })).toMatchObject({ runs: [{ outcome: "pending", reason: null, request_id: null }] });
  });
  test("a reminder with model-produced local ISO seconds returns a durable creation receipt", async () => {
    const h = harness();
    const created = await h.run("schedule_create", {
      message: "下午3点提醒", schedule: { kind: "once", at: "2026-10-20T15:00:00", timezone: "Asia/Shanghai" },
    }) as { schedule_id: string; next_run_at: string };
    expect(created.next_run_at).toBe("2026-10-20T15:00:00+08:00");
    expect(h.store().get(A, created.schedule_id)).toMatchObject({
      schedule: { kind: "once", at: "2026-10-20T07:00:00.000Z", timezone: "Asia/Shanghai" },
      nextRunAt: Date.parse("2026-10-20T07:00:00Z"),
    });
  });
  test("a foreign schedule id is self_unavailable for every operation and never reveals existence", async () => {
    const h = harness();
    const mine = await h.run("schedule_create", { message: "m", schedule: daily }) as { schedule_id: string };
    for (const [op, args] of [["schedule_update", { expected_revision: 1, patch: { message: "x" } }], ["schedule_pause", { expected_revision: 1 }], ["schedule_resume", { expected_revision: 1 }],
      ["schedule_delete", { expected_revision: 1 }], ["schedule_history", {}]] as const) {
      await expect(h.run(op, { schedule_id: mine.schedule_id, ...args }, { userId: B })).rejects.toMatchObject({ code: "self_schedule_not_found" });
      await expect(h.run(op, { schedule_id: randomUUID(), ...args }, { userId: B })).rejects.toMatchObject({ code: "self_schedule_not_found" });
    }
    expect(await h.run("schedule_list", {}, { userId: B })).toEqual({ schedules: [] });
  });
  test("destination rules: conversation without a recorded installation has a precise refusal; extra or identity keys are invalid", async () => {
    const h = harness();
    await expect(h.run("schedule_create", { message: "m", schedule: daily, destination: "conversation" }, { provider: "dingtalk" })).rejects.toMatchObject({ code: "self_destination_unsupported", details: { reason: "no_conversation_source", supported: ["task_page"] } });
    await expect(h.run("schedule_create", { message: "m", schedule: daily, destination: "task_page" }, { provider: "dingtalk" })).resolves.toMatchObject({ destination: { kind: "task_page" } });
    for (const bad of [{ message: "m", schedule: daily, agentId: "x" }, { message: "m", schedule: daily, destination: { kind: "conversation", conversationId: "c" } }, { message: "", schedule: daily },
      { message: "m", schedule: { kind: "interval", everySeconds: 60 } }, { message: "m", schedule: { kind: "once", at: "2020-01-01T00:00:00Z" } }]) {
      await expect(h.run("schedule_create", bad)).rejects.toMatchObject({ code: "self_invalid_input" });
    }
  });
  test("a legacy DingTalk source without an authenticated intake stays unresolved instead of acquiring personal authority", async () => {
    const h = harness();
    const created = await h.run("schedule_create", { message: "daily report", schedule: daily, destination: "task_page" }, { provider: "dingtalk" }) as { schedule_id: string };
    expect(h.store().get(A, created.schedule_id)?.executionSource).toBeNull();
  });
  test("run_in_background from a web source reports to the task page one second out as a once schedule", async () => {
    const h = harness();
    const now = Date.parse("2026-10-07T00:00:00Z");
    const result = await h.run("run_in_background", { mission: "build and report" }) as Record<string, any>;
    expect(result.report_to).toEqual({ kind: "task_page" });
    expect(Date.parse(result.starts_at)).toBe(now + 1000);
    expect(result.note).toContain("结束本轮");
    const stored = h.store().get(A, result.schedule_id)!;
    expect(stored.schedule).toMatchObject({ kind: "once" });
    expect(stored.message).toBe("build and report");
    expect(stored.nextRunAt).toBe(now + 1000);
  });
  test("run_in_background: routine refusal, explicit conversation without support, strict args, omitted report_to falls back", async () => {
    const h = harness();
    await expect(h.run("run_in_background", { mission: "m" }, { provider: "routine" })).rejects.toMatchObject({ code: "self_scheduled_run" });
    await expect(h.run("run_in_background", { mission: "m", report_to: "conversation" })).rejects.toMatchObject({ code: "self_destination_unsupported" });
    await expect(h.run("run_in_background", { mission: "m", report_to: "initiator" })).rejects.toMatchObject({ code: "self_destination_unsupported" });
    await expect(h.run("run_in_background", { mission: "" })).rejects.toMatchObject({ code: "self_invalid_input" });
    await expect(h.run("run_in_background", { mission: "m", extra: 1 })).rejects.toMatchObject({ code: "self_invalid_input" });
    expect(await h.run("run_in_background", { mission: "m" }, { provider: "dingtalk" })).toMatchObject({ report_to: { kind: "task_page" } });
    expect(await h.run("run_in_background", { mission: "m", report_to: "task_page" })).toMatchObject({ report_to: { kind: "task_page" } });
  });
  test("the 21st schedule is refused with self_schedule_limit", async () => {
    const h = harness();
    for (let i = 0; i < 20; i += 1) await h.run("schedule_create", { message: `m${i}`, schedule: daily });
    await expect(h.run("schedule_create", { message: "extra", schedule: daily })).rejects.toMatchObject({ code: "self_schedule_limit" });
    expect(selfRefusalMessage("self_schedule_limit")).toBe("这个 Agent 的定时任务数量已达上限（20 个），请先删除不用的。");
  });
  test("another agent's 20 schedules do not fill this agent's self_schedule_limit", async () => {
    const h = harness();
    const now = Date.parse("2026-10-07T00:00:00Z");
    for (let i = 0; i < 20; i += 1) {
      const row = h.store().create({ userId: A, ownerAccountId: B, agentId: "other-agent", message: `o${i}`, schedule: daily, destination: { kind: "task_page" }, createdFromRequestId: `other-${i}`, now });
      h.store().setEnabled(A, row.scheduleId, 1, false, now);
    }
    await expect(h.run("schedule_create", { message: "mine", schedule: daily })).resolves.toMatchObject({ revision: 1 });
  });
});

function stub() {
  const state = { self: null as SelfExecutionPort | null, await: Promise.withResolvers<{ status: string }>(),
    seed: null as { from: { contextKey: string }; to: { contextKey: string }; files: string[] } | null, seedCalls: 0 };
  const link: PersonalExecutorLink = {
    isLive: () => true,
    seedWorkspace: async (input) => { state.seed = input; state.seedCalls += 1; return { workspaceId: "workspace-v1-test", copied: [...input.files] }; },
    dispatchRun: async (a) => { state.self = a.self ?? null; return { runRef: "ref-1", runtimeRunId: "rt-1", taskId: "task-1" }; },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "task-1" }),
    runStatus: async () => ({ status: "completed" }), cancelRun: async () => {}, awaitRun: () => state.await.promise, releaseRun: () => {},
  };
  return { state, link };
}
function fixture(owner = A) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-self-schedule-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief." });
  const s = stub();
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, loadAgent: (_p, ref) => registry.getAgent(ref.agentId), executor: { link: () => s.link, boundaryVerified: () => true } },
  });
  cleanups.push(() => service.close());
  service.executorCallbacks();
  const start = async (provider: 'web' | 'dingtalk' = 'web') => {
    const input = { agent: { ownerAccountId: owner, agentId: agent.agentId, revision: agent.revision }, input: "Task", idempotencyKey: randomUUID() };
    const task = provider === 'web' ? await service.createTask(A, input) : await service.admitChannelTask(A, { ...input,
      source: { provider: 'dingtalk', connectionScope: 'dingtalk:app:corp', conversationId: 'conversation', messageId: randomUUID() }, policy: { revision: 1, catalogRevision: 1, actionIds: ['dws.doc.search'] } });
    const id = task.request.requestId;
    await until(() => s.state.self !== null);
    return { id, port: s.state.self! };
  };
  const notes = async (id: string) => (await service.trace(A, id, { after: 0, limit: 200 })).steps.filter(step => step.kind === "task.self_management");
  return { service, start, notes, agent, state: s.state };
}

test('robot tool uses the tracked caller and refuses web, cancelled, expired and forged invocations', async () => {
  const args = { user_id: '172049', text: '你好\n指南', idempotency_key: 'guide' };
  const seen: unknown[] = [];
  const receipt = { delivery_id: randomUUID(), user_id: '172049', sender: 'channel_robot' as const, status: 'queued' as const, error_code: null };
  const publisher = { publishState: () => null, publish: () => ({}), sendDingTalkMessage: (userId: string, requestId: string, payload: unknown) => { seen.push({ userId, requestId, payload }); return receipt; }, dingTalkMessageStatus: () => receipt };
  const f = fixture(); f.service.setChannelPublisher(publisher);
  const { id, port } = await f.start('dingtalk');
  expect(await port.invoke('send_dingtalk_message', args, ctx())).toEqual(receipt);
  expect(seen).toEqual([{ userId: A, requestId: id, payload: args }]);
  await expect(port.invoke('send_dingtalk_message', { ...args, userId: B }, ctx())).rejects.toMatchObject({ code: 'self_invalid_input' });
  const controller = new AbortController(); controller.abort();
  await expect(port.invoke('send_dingtalk_message', args, { signal: controller.signal, deadlineAt: null })).rejects.toMatchObject({ code: 'self_cancelled' });
  await expect(port.invoke('send_dingtalk_message', args, { ...ctx(), deadlineAt: 1 })).rejects.toMatchObject({ code: 'self_timed_out' });
  await f.service.cancelTask(A, id);
  await expect(port.invoke('send_dingtalk_message', args, ctx())).rejects.toMatchObject({ code: 'self_channel_unavailable' });
  const web = fixture(); web.service.setChannelPublisher(publisher); const started = await web.start();
  await expect(started.port.invoke('send_dingtalk_message', args, ctx())).rejects.toMatchObject({ code: 'self_channel_unavailable' });
  expect(seen).toHaveLength(1);
});

describe("schedule_* through the service port", () => {
  test("admitting the same occurrence twice returns the same task and creates one", async () => {
    const f = fixture();
    const input = { scheduleId: randomUUID(), scheduledFor: Date.parse("2026-10-08T01:00:00Z"), agent: { ownerAccountId: A, agentId: f.agent.agentId, revision: f.agent.revision }, input: "run the check" };
    const first = await f.service.admitScheduledTask(A, input);
    const second = await f.service.admitScheduledTask(A, input);
    expect(second.request.requestId).toBe(first.request.requestId);
    expect(first.request.source).toMatchObject({ provider: "routine", connectionScope: `routine:${input.scheduleId}` });
    expect((await f.service.tasks(A, 50)).filter((t: { request: { requestId: string } }) => t.request.requestId === first.request.requestId)).toHaveLength(1);
    const other = await f.service.admitScheduledTask(A, { ...input, scheduledFor: input.scheduledFor + 86_400_000 });
    expect(other.request.requestId).not.toBe(first.request.requestId);
  });
  test("create stores the task's own Agent, notes carry keys only, describe lists the ops", async () => {
    const f = fixture(B); // shared Agent: schedules are still allowed
    const { id, port } = await f.start();
    const created = await port.invoke("schedule_create" as never, { message: "very secret text", schedule: daily }, ctx()) as { schedule_id: string; next_run_at: string };
    expect(f.service.schedules().get(A, created.schedule_id)).toMatchObject({ ownerAccountId: B, agentId: f.agent.agentId, createdFromRequestId: id, message: "very secret text" });
    await port.invoke("schedule_pause" as never, { schedule_id: created.schedule_id, expected_revision: 1 }, ctx());
    const notes = await f.notes(id);
    expect(notes.map(n => n.detail)).toEqual([
      { operation: "schedule_create", outcome: "applied", schedule_id: created.schedule_id, next_run_at: created.next_run_at },
      { operation: "schedule_pause", outcome: "applied", schedule_id: created.schedule_id },
    ]);
    expect(JSON.stringify(notes)).not.toContain("very secret");
    const view = await port.invoke("describe", {}, ctx()) as { available_operations: string[] };
    expect(view.available_operations).toEqual(expect.arrayContaining(["schedule_create", "schedule_list", "schedule_history"]));
  });
  test("creating a schedule seeds its own workspace from the creating run", async () => {
    const f = fixture();
    const { port } = await f.start();
    await port.invoke("schedule_create" as never, { message: "m", schedule: daily }, ctx());
    expect(f.state.seedCalls).toBe(1);
    expect(f.state.seed?.files).toEqual(["sail_sync/SPEC.md", "SPEC.md"]);
    expect(f.state.seed?.from.contextKey).toMatch(/^[a-f0-9]{64}$/u);
    expect(f.state.seed?.to.contextKey).toMatch(/^[a-f0-9]{64}$/u);
    expect(f.state.seed?.to.contextKey).not.toBe(f.state.seed?.from.contextKey);
  });
  test("refusals are recorded for mutating operations", async () => {
    const f = fixture();
    const { id, port } = await f.start();
    await expect(port.invoke("schedule_create" as never, { message: "m", schedule: { kind: "daily", time: "99:00" } }, ctx())).rejects.toMatchObject({ code: "self_invalid_input" });
    await expect(port.invoke("schedule_pause" as never, { schedule_id: randomUUID(), expected_revision: 1 }, ctx())).rejects.toMatchObject({ code: "self_schedule_not_found" });
    expect((await f.notes(id)).map(n => n.detail)).toEqual([
      { operation: "schedule_create", outcome: "refused", code: "self_invalid_input" },
      { operation: "schedule_pause", outcome: "refused", code: "self_schedule_not_found" },
    ]);
  });
});

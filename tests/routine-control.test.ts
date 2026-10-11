import { afterEach, expect, test } from "bun:test";
import type { inProcess } from "@aerie/agent-core";
import { invokeHostCapability, prepareHostCapabilityBinding, registerHostCapabilityProviders } from "../node_modules/@aerie/agent-core/src/in-process/host-capabilities.ts";
import { ensureLocalAutomationResources } from "../src/automation/scheduler.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { robotTokenFingerprint } from "../src/notify/robot-store.ts";
import { RoutineService, type RoutineActor } from "../src/automation/routine-service.ts";
import { RoutineBroker, routineInstruction } from "../src/automation/routine-broker.ts";
import { handleRoutineCommand, routineConfirmationText } from "../src/automation/routine-commands.ts";
import { createRoutineProvider } from "../src/automation/routine-provider.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
const operator = { kind: "operator" } as const;
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "vox-routine-control-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const registry = Registry.open(resolvePaths(root).registryDb);
  cleanup.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "助手", modelId: "fixture:model" });
  registry.createConnection({ connectionId: "c", displayName: "Fixture", clientId: "fixture", robotCode: "fixture", secretRef: "fixture", secretGeneration: 1 });
  registry.discover({ provider: "dingtalk", connectionId: "c", conversationId: "group", conversationKind: "group", displayName: "研发群", seenAt: 1 });
  const installation = registry.bindGroup("c", "group", agent.agentId, null);
  registry.acceptEvent({ provider: "dingtalk", connectionId: "c", transportEventId: "human-event", conversationId: "group", conversationKind: "group", conversationTitle: "研发群", senderId: "alice", senderDisplayName: "Alice", mentioned: true, messageType: "text", text: "每天总结构建", occurredAt: 1, receivedAt: 1 });
  const actor: RoutineActor = { kind: "conversation", agentId: agent.agentId, installationId: installation.installationId, senderId: "alice", senderDisplayName: "Alice" };
  let now = Date.parse("2026-09-26T00:00:00Z");
  const service = new RoutineService({ registry, now: () => now, knownSecrets: () => ["fixture-secret"] });
  const broker = new RoutineBroker({ registry, now: () => now, knownSecrets: () => ["fixture-secret"] });
  registry.recordRoutineGrant({ clientRequestId: "voxloom:human", agentId: agent.agentId, agentRevision: agent.revision, installationId: installation.installationId, senderId: "alice", senderDisplayName: "Alice", requestText: "每天总结构建" });
  const context = (call_id = "create") => ({ subject_id: agent.agentId, run_id: "run", client_request_id: "voxloom:human", call_id });
  const input = { displayName: "构建日报", agentId: agent.agentId, message: "只读总结构建状态", schedule: { kind: "daily", time: "09:00" }, delivery: { kind: "conversation" as const, installationId: installation.installationId } };
  const command = (code: string, decision = "确认", senderId = "alice") => handleRoutineCommand({ registry, installationId: installation.installationId, senderId, text: `${decision}定时 ${code}`, now, inboxId: `${code}:${decision}`, knownSecrets: ["fixture-secret"] });
  const proposal = { displayName: input.displayName, message: input.message, schedule: input.schedule };
  return { root, registry, agent, installation, actor, service, broker, input, proposal, context, command, now: () => now, advance: (ms: number) => { now += ms; } };
}

test("service scopes conversation ownership while tenant operator sees all", () => {
  const f = fixture();
  const own = f.service.create(f.actor, f.input);
  const other = f.service.create({ ...f.actor, senderId: "bob" }, f.input);
  f.service.create(operator, f.input);
  expect(f.service.list(f.actor).map(r => r.routineId)).toEqual([own.routineId]);
  expect(f.service.list(operator)).toHaveLength(3);
  expect(() => f.service.get(f.actor, other.routineId)).toThrow();
  for (const action of [() => f.service.update(f.actor, other.routineId, other.revision, { message: "x" }), () => f.service.setEnabled(f.actor, other.routineId, false, other.revision), () => f.service.remove(f.actor, other.routineId, other.revision), () => f.service.runNow(f.actor, other.routineId, other.revision)]) expect(action).toThrow();
  const removed = f.service.remove(f.actor, own.routineId, own.revision);
  expect(removed.status).toBe("deleted");
  f.service.remove(operator, other.routineId, other.revision);
  expect(f.service.list(f.actor)).toEqual([removed]);
  expect(f.service.list(operator)).toHaveLength(3);
  expect(f.broker.invoke(f.context("list-deleted"), "list", {})).toMatchObject({ routines: [expect.objectContaining({ routineId: own.routineId, status: "deleted" })] });
  for (const action of [() => f.service.update(f.actor, own.routineId, removed.revision, { message: "x" }), () => f.service.setEnabled(f.actor, own.routineId, true, removed.revision), () => f.service.remove(f.actor, own.routineId, removed.revision), () => f.service.runNow(f.actor, own.routineId, removed.revision)]) expect(action).toThrow();
});

test("preview validates exact schedules and legacy views never acquire delivery", () => {
  const f = fixture();
  expect(f.service.preview({ kind: "once", at: "2026-09-27T09:00" })).toMatchObject({ schedule: { kind: "once", at: "2026-09-27T01:00:00.000Z", timezone: "Asia/Shanghai" }, nextRunAt: Date.parse("2026-09-27T01:00:00Z") });
  for (const schedule of [{ kind: "daily", time: "tomorrow" }, { kind: "once", at: "2020-01-01T00:00:00Z" }, { kind: "interval", everySeconds: 59 }, { kind: "weekly", time: "10:00", daysOfWeek: [] }, { kind: "daily", time: "09:00", timezone: "Mars" }]) expect(() => f.service.preview(schedule)).toThrow();
  const legacy = f.registry.createRoutine({ displayName: "legacy", agentId: f.agent.agentId, message: "read", everySeconds: 10, firstRunAt: f.now() + 10000, workspacePoolId: null });
  expect(f.service.get(operator, legacy.routineId)).toMatchObject({ schedule: { kind: "interval", everySeconds: 10 }, delivery: { kind: "none" } });
  expect(() => f.service.create(operator, { ...f.input, delivery: { kind: "none" } })).toThrow();
  expect(() => f.service.create(f.actor, { ...f.input, message: "x".repeat(4001) })).toThrow();
});

test("mutations require host confirmation and replay never creates twice", () => {
  const f = fixture();
  const result = f.broker.invoke(f.context(), "create", f.proposal);
  expect(result.status).toBe("needs_confirmation");
  expect(f.registry.listRoutines()).toEqual([]);
  const request = f.registry.getRoutineRequest(String(result.request_id))!;
  expect(request.confirmCode).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
  expect(JSON.stringify(result)).not.toContain(request.confirmCode);
  const preview = routineConfirmationText(f.registry, request, ["fixture-secret"]);
  for (const text of [f.input.message, "Asia/Shanghai", "09:00", "研发群", request.confirmCode]) expect(preview).toContain(text);
  expect(f.command(request.confirmCode, "确认", "bob")).toContain("没有找到");
  expect(f.command(request.confirmCode)).toContain("已确认");
  expect(f.command(request.confirmCode)).toContain("已确认");
  expect(f.registry.listRoutines()).toHaveLength(1);
  expect(f.registry.listRoutines()[0]!.owner).toMatchObject({ kind: "conversation", senderId: "alice" });
  expect(f.broker.invoke(f.context(), "create", f.proposal).request_id).toBe(result.request_id);
});

test("cancellation expiry and wrong installation never apply a proposal", () => {
  const f = fixture();
  for (const [call, action] of [["cancel", "取消"], ["expire", "确认"]]) {
    const result = f.broker.invoke(f.context(call), "create", f.proposal);
    const request = f.registry.getRoutineRequest(String(result.request_id))!;
    if (call === "expire") f.advance(30 * 60000);
    expect(f.command(request.confirmCode, action)).toContain(call === "cancel" ? "已取消" : "已过期");
    expect(f.command(request.confirmCode)).not.toContain("已确认");
  }
  expect(f.registry.listRoutines()).toEqual([]);
  expect(handleRoutineCommand({ registry: f.registry, installationId: "elsewhere", senderId: "alice", text: "确认定时 ABCDEFGH", now: f.now() })).toContain("没有找到");
  expect(handleRoutineCommand({ registry: f.registry, installationId: f.installation.installationId, senderId: "alice", text: "普通问题", now: f.now() })).toBeNull();
});

test("confirmation rechecks target binding and Agent ownership", () => {
  const f = fixture();
  const robot = f.registry.notifyRobots().createRobot({ displayName: "发布群", securityMode: "sign", secretRef: "fake", secretGeneration: 1, tokenFingerprint: robotTokenFingerprint("fake-token") });
  const binding = f.registry.notifyRobots().bind({ agentId: f.agent.agentId, robotId: robot.robotId });
  const result = f.broker.invoke(f.context(), "create", { ...f.proposal, delivery: { kind: "robot", robot: "发布群" } });
  const request = f.registry.getRoutineRequest(String(result.request_id))!;
  f.registry.notifyRobots().updateBinding(binding.bindingId, binding.revision, { enabled: false });
  expect(f.command(request.confirmCode)).not.toContain("已确认");
  expect(f.registry.listRoutines()).toEqual([]);
  expect(f.registry.getRoutineRequest(request.requestId)!.status).toBe("pending");
  const next = f.broker.invoke(f.context("rebound"), "create", f.proposal);
  const second = f.registry.getRoutineRequest(String(next.request_id))!;
  const otherAgent = f.registry.createAgent({ displayName: "Other", modelId: "fixture:model" });
  f.registry.bindGroup("c", "group", otherAgent.agentId, f.installation.revision);
  expect(f.command(second.confirmCode)).not.toContain("已确认");
  expect(f.registry.listRoutines()).toEqual([]);
});

test("every confirmed mutation rechecks its frozen target authorization", () => {
  const f = fixture();
  const robot = f.registry.notifyRobots().createRobot({ displayName: "Revocable", securityMode: "sign", secretRef: "fake", secretGeneration: 1, tokenFingerprint: robotTokenFingerprint("revocable") });
  const binding = f.registry.notifyRobots().bind({ agentId: f.agent.agentId, robotId: robot.robotId });
  const routine = f.service.create(f.actor, { ...f.input, delivery: { kind: "robot", robotId: robot.robotId } });
  const proposals = ["pause", "delete"].map(operation => {
    const result = f.broker.invoke(f.context(operation), operation, { routineId: routine.routineId, expectedRevision: routine.revision });
    return f.registry.getRoutineRequest(String(result.request_id))!;
  });
  f.registry.notifyRobots().updateBinding(binding.bindingId, binding.revision, { enabled: false });
  for (const pending of proposals) expect(f.command(pending.confirmCode)).not.toContain("已确认");
  expect(f.service.get(f.actor, routine.routineId).revision).toBe(routine.revision);
});

test("all changes freeze merged task and expected revision until confirmation", () => {
  const f = fixture();
  let routine = f.service.create(f.actor, f.input);
  const proposal = f.broker.invoke(f.context("update"), "update", { routineId: routine.routineId, expectedRevision: routine.revision, patch: { message: "新任务" } });
  const request = f.registry.getRoutineRequest(String(proposal.request_id))!;
  expect(routineConfirmationText(f.registry, request, [])).toContain("新任务");
  routine = f.service.update(operator, routine.routineId, routine.revision, { displayName: "changed" });
  expect(f.command(request.confirmCode)).not.toContain("已确认");
  expect(f.service.get(f.actor, routine.routineId).message).toBe(f.input.message);
  for (const operation of ["pause", "resume", "run_now", "delete"]) {
    const result = f.broker.invoke(f.context(operation), operation, { routineId: routine.routineId, expectedRevision: routine.revision });
    const pending = f.registry.getRoutineRequest(String(result.request_id))!;
    expect(result.status).toBe("needs_confirmation");
    expect(f.command(pending.confirmCode)).toContain("已确认");
    expect(f.command(pending.confirmCode)).toContain("已确认");
    routine = f.service.get(f.actor, routine.routineId);
  }
  expect(f.service.jobs(f.actor, routine.routineId)).toHaveLength(1);
  const job = f.service.jobs(f.actor, routine.routineId)[0]!;
  expect(f.service.job(f.actor, job.jobId).delivery?.status).not.toBe("delivered");
  expect(() => f.service.job({ ...f.actor, senderId: "bob" }, job.jobId)).toThrow();
});

test("schedule list supplies host clock and timezone for resolving relative dates", () => {
  const f = fixture();
  expect(f.broker.invoke(f.context("clock"), "list", {})).toMatchObject({ now: "2026-09-26T00:00:00.000Z", defaultTimezone: "Asia/Shanghai", routines: [] });
  f.advance(20 * 60_000);
  expect(f.broker.invoke(f.context("clock-again"), "list", {})).toMatchObject({ now: "2026-09-26T00:20:00.000Z", defaultTimezone: "Asia/Shanghai" });
  expect(() => f.broker.invoke(f.context("forged-clock"), "list", { now: "2030-01-01T00:00:00Z" })).toThrow();
  expect(routineInstruction).toContain("schedule.list 获取系统当前时间");
  expect(f.registry.listPendingRoutineRequests(f.now())).toEqual([]);
});

test("provider uses only independent persisted origin grant and never returns codes", async () => {
  const f = fixture();
  const provider = createRoutineProvider(f.broker);
  expect(provider.provider_id).toBe("voxloom.routines");
  expect(provider.namespace).toBe("schedule");
  const context = { ...f.context(), provider_id: provider.provider_id, subject_revision: f.agent.revision, session_id: "session", signal: new AbortController().signal, client_request_id: "transition:build", origin_client_request_id: "voxloom:human" };
  expect(await provider.invoke(context, "list", {})).toMatchObject({ routines: [] });
  const result = await provider.invoke(context, "create", { displayName: "once", message: "read", schedule: { kind: "once", at: "2026-09-27T09:00" } });
  const pending = f.registry.getRoutineRequest(String(result.request_id))!;
  expect(JSON.stringify(result)).not.toContain(pending.confirmCode);
  for (const altered of [{ origin_client_request_id: "missing" }, { subject_id: "imposter" }]) await expect(provider.invoke({ ...context, ...altered }, "list", {})).rejects.toThrow();
  expect(f.registry.notifyRobots().getGrant("voxloom:human")).toBeNull();
  expect(() => f.broker.invoke(f.context("forge"), "create", { ...f.input, owner: { kind: "operator" } })).toThrow();
});

function capabilityCaller(f: ReturnType<typeof fixture>, provider = createRoutineProvider(f.broker)) {
  const registry = registerHostCapabilityProviders([provider]);
  const binding = prepareHostCapabilityBinding(registry, { schema_version: "flyclaw.runtime.host-capability-binding.v1", subject_id: f.agent.agentId, subject_revision: f.agent.revision, grants: [{ provider_id: provider.provider_id, operations: Object.keys(provider.operations) }] })!;
  return (operation: string, args: Record<string, unknown>, signal = new AbortController().signal) => invokeHostCapability({ registry, binding, provider_id: provider.provider_id, operation, arguments: args, session_id: "cap-session", run_id: "cap-run", client_request_id: "voxloom:human", call_id: "cap-call", signal });
}

async function capabilityError(promise: Promise<unknown>): Promise<string> {
  try { await promise; return "no_error"; } catch (error) { return String((error as { code?: string }).code); }
}

test("Runtime preserves schedule-specific argument failures and cancellation", async () => {
  const f = fixture();
  const invoke = capabilityCaller(f);
  for (const args of [{ ...f.proposal, displayName: "   " }, { ...f.proposal, schedule: { ...f.input.schedule, timezone: "Mars/Invalid" } }]) {
    expect(await capabilityError(invoke("create", args))).toBe("schedule_invalid_arguments");
  }
  expect(await capabilityError(invoke("create", { ...f.proposal, schedule: { kind: "once", at: "not-a-date" } }))).toBe("schedule_request_failed");
  const aborted = new AbortController(); aborted.abort();
  expect(await capabilityError(invoke("list", {}, aborted.signal))).toBe("host_capability_cancelled");
  const cancelling = new AbortController();
  const provider = createRoutineProvider(f.broker);
  const betweenAdmissionAndProvider: inProcess.HostCapabilityProvider = { ...provider, invoke(context, operation, args) { cancelling.abort(); return provider.invoke(context, operation, args); } };
  expect(await capabilityError(capabilityCaller(f, betweenAdmissionAndProvider)("list", {}, cancelling.signal))).toBe("schedule_cancelled");
  expect(f.registry.listPendingRoutineRequests(f.now())).toEqual([]);
});

test("Runtime lists twenty long owned routines and targets through bounded complete pages", async () => {
  const f = fixture();
  const ownIds: string[] = [];
  for (let index = 0; index < 20; index++) {
    f.service.create({ ...f.actor, senderId: "bob" }, { ...f.input, message: "private-bob-" + "文".repeat(3980) });
    ownIds.push(f.service.create(f.actor, { ...f.input, displayName: `Report ${index}`, message: "文".repeat(4000) }).routineId);
  }
  for (let index = 0; index < 23; index++) {
    const robot = f.registry.notifyRobots().createRobot({ displayName: `Target ${index}`, securityMode: "sign", secretRef: `fake-${index}`, secretGeneration: 1, tokenFingerprint: robotTokenFingerprint(`fake-${index}`) });
    f.registry.notifyRobots().bind({ agentId: f.agent.agentId, robotId: robot.robotId });
  }
  const invoke = capabilityCaller(f);
  const seen: string[] = [];
  let offset = 0;
  do {
    const page = await invoke("list", offset === 0 ? {} : { offset });
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(65536);
    const routines = page.routines as Array<Record<string, unknown>>;
    expect(routines).toHaveLength(10);
    for (const routine of routines) {
      expect(routine).not.toHaveProperty("owner");
      expect(routine).not.toHaveProperty("message");
      expect(routine.messageOmitted).toBe(true);
      expect(ownIds).toContain(String(routine.routineId));
      seen.push(String(routine.routineId));
    }
    expect(JSON.stringify(page)).not.toContain("private-bob");
    offset = page.nextOffset === null ? -1 : Number(page.nextOffset);
  } while (offset >= 0);
  expect(new Set(seen).size).toBe(20);
  const first = await invoke("list", { limit: 20 });
  expect(first.routines).toHaveLength(20);
  expect(first.nextOffset).toBeNull();
  expect(first.targets).toHaveLength(20);
  expect(first.nextTargetOffset).toBe(20);
  const second = await invoke("list", { targetOffset: 20 });
  expect(second.targets).toHaveLength(4);
  expect(second.nextTargetOffset).toBeNull();
  expect(f.service.list(f.actor, { limit: 3, offset: 1, summary: true })).toHaveLength(3);
  expect(f.service.list(f.actor, { limit: 3, offset: 1, summary: true }).every(routine => routine.message === "")).toBe(true);
});

test("Runtime pages sanitized Unicode job results without splitting secrets or exposing huge metadata", async () => {
  const f = fixture();
  const resources = ensureLocalAutomationResources(f.registry, resolvePaths(f.root), f.now());
  const secret = "fixture-secret-cross-page-value";
  const service = new RoutineService({ registry: f.registry, now: f.now, knownSecrets: () => [secret] });
  const broker = new RoutineBroker({ registry: f.registry, now: f.now, knownSecrets: () => [secret] });
  const invoke = capabilityCaller(f, createRoutineProvider(broker));
  const routine = f.registry.createRoutine({ displayName: "Legacy long task", agentId: f.agent.agentId, message: "old-task-" + "文".repeat(60_000), everySeconds: 60, firstRunAt: f.now() + 60_000, workspacePoolId: resources.workspacePoolId, owner: { kind: "conversation", installationId: f.installation.installationId, senderId: "alice", senderDisplayName: "Alice" }, delivery: f.input.delivery }, f.now());
  const original = "文".repeat(3995) + secret + "\u{20000}界".repeat(6000);
  const completedIds: string[] = [];
  for (let index = 0; index < 27; index++) {
    const job = f.registry.enqueueRoutineNow(routine.routineId, f.now());
    const claimed = f.registry.claimAutomationJob("fixture-worker", resources.nodeId, f.now(), 30_000)!;
    expect(claimed.job.jobId).toBe(job.jobId);
    if (index === 26) f.registry.failAutomationJob(job.jobId, "fixture-worker", "错".repeat(295) + secret + "误".repeat(80_000), f.now() + 1);
    else f.registry.completeAutomationJob(job.jobId, "fixture-worker", original, f.now() + 1);
    completedIds.push(job.jobId);
    f.advance(1000);
  }
  expect(service.jobs(f.actor, routine.routineId)).toHaveLength(25);
  expect(service.jobs(f.actor, routine.routineId, { offset: 25, limit: 10 })).toHaveLength(2);
  const jobId = completedIds[0]!;
  const expected = service.job(f.actor, jobId).job.resultText;
  expect(expected).not.toContain(secret);
  let offset = 0;
  const pages: string[] = [];
  do {
    const page = await invoke("history", { routineId: routine.routineId, jobId, resultOffset: offset });
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(65536);
    const job = page.job as Record<string, unknown>;
    expect(job).not.toHaveProperty("message");
    expect(job.messageTruncated).toBe(true);
    expect(Array.from(String(job.messagePreview)).length).toBeLessThanOrEqual(200);
    expect(Array.from(String(job.resultText)).length).toBeLessThanOrEqual(4000);
    expect(String(job.resultText)).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(page.totalResultCharacters).toBe(Array.from(expected).length);
    expect(JSON.stringify(page)).not.toContain("fixture-secret");
    pages.push(String(job.resultText));
    offset = page.nextResultOffset === null ? -1 : Number(page.nextResultOffset);
  } while (offset >= 0);
  expect(pages.join("")).toBe(expected);
  const historyIds: string[] = [];
  for (let historyOffset = 0; historyOffset !== -1;) {
    const page = await invoke("history", { routineId: routine.routineId, offset: historyOffset });
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(65536);
    const jobs = page.jobs as Array<Record<string, unknown>>;
    expect(jobs.length).toBeLessThanOrEqual(10);
    for (const job of jobs) {
      expect(job).not.toHaveProperty("resultText");
      expect(Array.from(String(job.errorText)).length).toBeLessThanOrEqual(300);
      historyIds.push(String(job.jobId));
    }
    historyOffset = page.nextOffset === null ? -1 : Number(page.nextOffset);
  }
  expect(new Set(historyIds).size).toBe(27);
  const failedPage = await invoke("history", { routineId: routine.routineId, jobId: completedIds.at(-1)! });
  const failed = failedPage.job as Record<string, unknown>;
  expect(failed.errorTextTruncated).toBe(true);
  expect(Array.from(String(failed.errorText)).length).toBeLessThanOrEqual(300);
  expect(JSON.stringify(failedPage)).not.toContain("fixture-secret");
  const other = f.service.create({ ...f.actor, senderId: "bob" }, f.input);
  expect(await capabilityError(invoke("history", { routineId: other.routineId, offset: 10 }))).toBe("not_found");
  expect(await capabilityError(invoke("history", { routineId: other.routineId, jobId, resultOffset: 4000 }))).toBe("not_found");
});

test("run-now overlap checks use bounded status summaries rather than loading job results", () => {
  const f = fixture();
  const routine = f.service.create(f.actor, f.input);
  const queries: Array<Parameters<Registry["listAutomationJobs"]>[0]> = [];
  const query = f.registry.listAutomationJobs.bind(f.registry);
  f.registry.listAutomationJobs = input => { queries.push(input); return query(input); };
  const job = f.service.runNow(f.actor, routine.routineId, routine.revision);
  expect(job.status).toBe("queued");
  expect(queries.length).toBeGreaterThan(0);
  expect(queries.every(input => input?.summary === true && input.limit === 1 && (input.status === "queued" || input.status === "running"))).toBe(true);
  expect(() => f.service.runNow(f.actor, routine.routineId, routine.revision)).toThrow(/排队或运行/);
});

test("target lookup hides missing Agents and rejects installations without real inboxes", () => {
  const f = fixture();
  try { f.service.targets(operator, "00000000-0000-4000-8000-000000000001"); throw new Error("missing refusal"); }
  catch (error) { expect((error as { status?: number }).status).toBe(404); }
  f.registry.discover({ provider: "dingtalk", connectionId: "c", conversationId: "silent", conversationKind: "group", displayName: "Silent", seenAt: 1 });
  const silent = f.registry.bindGroup("c", "silent", f.agent.agentId, null);
  expect(f.service.targets(operator, f.agent.agentId).map(target => target.targetId)).not.toContain(`installation:${silent.installationId}`);
  expect(() => f.service.create(operator, { ...f.input, delivery: { kind: "conversation", installationId: silent.installationId } })).toThrow();
});

test("invalid schedule patches fail instead of silently retaining the old schedule", () => {
  const f = fixture();
  const routine = f.service.create(f.actor, f.input);
  expect(() => f.service.update(f.actor, routine.routineId, routine.revision, { schedule: null })).toThrow();
  expect(() => f.broker.invoke(f.context(), "update", { routineId: routine.routineId, expectedRevision: routine.revision, patch: { schedule: null } })).toThrow();
});

test("proposal size is checked before persistence so full sanitized task always fits", () => {
  const f = fixture();
  const broker = new RoutineBroker({ registry: f.registry, now: f.now, knownSecrets: () => ["密"] });
  expect(() => broker.invoke(f.context(), "create", { ...f.proposal, message: "密".repeat(4000) })).toThrow(/过长/);
  expect(f.registry.listPendingRoutineRequests(f.now())).toEqual([]);
});

test("changed schedule cannot silently move to another occurrence during confirmation", () => {
  const f = fixture();
  const routine = f.service.create(f.actor, f.input);
  const result = f.broker.invoke(f.context(), "update", { routineId: routine.routineId, expectedRevision: routine.revision, patch: { schedule: { kind: "daily", time: "08:01" } } });
  const request = f.registry.getRoutineRequest(String(result.request_id))!;
  f.advance(2 * 60_000);
  expect(f.command(request.confirmCode)).not.toContain("已确认");
  expect(f.service.get(f.actor, routine.routineId).revision).toBe(routine.revision);
});

test("existing past-start intervals and consumed once tasks remain manageable", () => {
  const f = fixture();
  let routine = f.service.create(f.actor, { ...f.input, schedule: { kind: "interval", everySeconds: 60 } });
  f.advance(120_000);
  for (const operation of ["pause", "resume", "update", "run_now", "delete"]) {
    const args = { routineId: routine.routineId, expectedRevision: routine.revision, ...(operation === "update" ? { patch: { message: "Read updated status" } } : {}) };
    const result = f.broker.invoke(f.context(operation), operation, args);
    const pending = f.registry.getRoutineRequest(String(result.request_id))!;
    expect(f.command(pending.confirmCode)).toContain("已确认");
    routine = f.service.get(f.actor, routine.routineId);
  }
  expect(f.broker.invoke(f.context("history"), "history", { routineId: routine.routineId })).toMatchObject({ jobs: [expect.objectContaining({ status: "cancelled" })] });
  const once = f.service.create(f.actor, { ...f.input, schedule: { kind: "once", at: new Date(f.now() + 60_000).toISOString() } });
  f.advance(60_000);
  f.registry.materializeDueRoutines(f.now());
  const consumed = f.service.get(f.actor, once.routineId);
  expect(consumed).toMatchObject({ status: "finished", enabled: true, nextRunAt: null });
  const result = f.broker.invoke(f.context("once-delete"), "delete", { routineId: once.routineId, expectedRevision: consumed.revision });
  expect(f.command(f.registry.getRoutineRequest(String(result.request_id))!.confirmCode)).toContain("已确认");
});

for (const schedule of [{ kind: "daily", time: "09:00" }, { kind: "weekly", time: "09:00", daysOfWeek: [6] }]) {
  test(`${schedule.kind} preview cannot roll to another occurrence when creating or changing a schedule`, () => {
    const f = fixture();
    const current = f.service.create(f.actor, { ...f.input, schedule: { kind: "daily", time: "10:00" } });
    f.advance(59 * 60_000);
    const preview = f.service.preview(schedule);
    f.advance(2 * 60_000);
    for (const apply of [
      () => f.service.create(f.actor, { ...f.input, schedule: preview.schedule }, preview.nextRunAt),
      () => f.service.update(f.actor, current.routineId, current.revision, { schedule: preview.schedule }, preview.nextRunAt),
      () => f.service.create(f.actor, { ...f.input, schedule: preview.schedule }, null),
    ]) {
      try { apply(); throw new Error("expected expired preview"); }
      catch (error) { expect((error as { code?: string }).code).toBe("preview_expired"); }
    }
    expect(f.registry.listRoutines()).toHaveLength(1);
    expect(f.service.get(f.actor, current.routineId).revision).toBe(current.revision);
    const refreshed = f.service.preview(schedule);
    expect(f.service.create(f.actor, { ...f.input, schedule: refreshed.schedule }, refreshed.nextRunAt).nextRunAt).toBe(refreshed.nextRunAt);
    expect(f.service.update(f.actor, current.routineId, current.revision, { schedule: refreshed.schedule }, refreshed.nextRunAt).nextRunAt).toBe(refreshed.nextRunAt);
  });
}

test("confirmation passes its exact frozen occurrence into create and changed-schedule update", () => {
  const f = fixture();
  const current = f.service.create(f.actor, { ...f.input, schedule: { kind: "daily", time: "10:00" } });
  const preview = f.service.preview(f.input.schedule);
  for (const operation of ["create", "update"] as const) {
    const pending = f.registry.createRoutineRequest({ commandId: `fenced:${operation}`, agentId: f.agent.agentId, installationId: f.installation.installationId, senderId: "alice", senderDisplayName: "Alice", operation,
      payload: { input: { ...f.input, schedule: preview.schedule }, nextRunAt: preview.nextRunAt! + 86_400_000, scheduleLabel: preview.description, targetLabel: "研发群", ...(operation === "update" ? { routineId: current.routineId, expectedRevision: current.revision, scheduleChanged: true } : {}) },
      confirmCode: operation === "create" ? "ABCD2345" : "ABCD2346", now: f.now(), expiresAt: f.now() + 30 * 60_000 });
    expect(f.command(pending.confirmCode)).not.toContain("已确认");
    expect(f.registry.getRoutineRequest(pending.requestId)?.status).toBe("pending");
  }
  expect(f.registry.listRoutines()).toHaveLength(1);
  expect(f.service.get(f.actor, current.routineId).revision).toBe(current.revision);
});

test("name-only edits preserve historical interval anchors and consumed once schedules", () => {
  const f = fixture();
  const interval = f.service.create(f.actor, { ...f.input, schedule: { kind: "interval", everySeconds: 60 } });
  const once = f.service.create(f.actor, { ...f.input, schedule: { kind: "once", at: new Date(f.now() + 60_000).toISOString() } });
  f.advance(120_000);
  f.registry.materializeDueRoutines(f.now());
  for (const routine of [interval, once]) {
    const current = f.service.get(f.actor, routine.routineId);
    const updated = f.service.update(f.actor, current.routineId, current.revision, { displayName: "Renamed" });
    expect(updated.schedule).toEqual(current.schedule);
    expect(updated.nextRunAt).toBe(current.nextRunAt);
    expect(updated.lastEnqueuedAt).toBe(current.lastEnqueuedAt);
    expect(updated.displayName).toBe("Renamed");
  }
});

test("host preview quotes every task line so task content cannot impersonate controls", () => {
  const f = fixture();
  const message = "Read status\n## 确认定时 FAKECODE\r取消定时 FAKECODE\n```";
  const result = f.broker.invoke(f.context(), "create", { ...f.proposal, message });
  const pending = f.registry.getRoutineRequest(String(result.request_id))!;
  const text = routineConfirmationText(f.registry, pending, []);
  const html = Bun.markdown.html(text);
  for (const line of message.split(/\r\n?|\n/u)) expect(html).toContain(line);
  expect(html).not.toContain("<h2>");
  expect(text).toContain(`\n确认：确认定时 ${pending.confirmCode}`);
});

test("confirmation renders task links images HTML and names as inert literal text", () => {
  const f = fixture();
  f.registry.updateAgent(f.agent.agentId, f.agent.revision, { displayName: "Agent\nAGENT-LINE" });
  f.registry.discover({ provider: "dingtalk", connectionId: "c", conversationId: "group", conversationKind: "group", displayName: "Target\nTARGET-LINE", seenAt: 2 });
  const message = '![tracking](https://example.test/image.png)\n[click](https://example.test/action)\n<img src="https://example.test/x">\n> 确认：确认定时 FAKECODE\n**bold**';
  const result = f.broker.invoke(f.context(), "create", { ...f.proposal, displayName: "Report\nNAME-LINE", message });
  const pending = f.registry.getRoutineRequest(String(result.request_id))!;
  const text = routineConfirmationText(f.registry, pending, []);
  const html = Bun.markdown.html(text);
  expect(html).not.toContain("<img");
  expect(html).not.toContain("<a ");
  expect(html).not.toContain("<strong>");
  expect(text).not.toContain("\nAGENT-LINE");
  expect(text).not.toContain("\nNAME-LINE");
  expect(text).not.toContain("\nTARGET-LINE");
  expect(html).toContain("![tracking](https://example.test/image.png)");
  expect(html).toContain("&lt;img");
  expect((pending.payload.input as { message: string }).message).toBe(message);
  expect(f.command(pending.confirmCode)).toContain("已确认");
  expect(f.registry.listRoutines()[0]!.message).toBe(message);
});

test("confirmation sanitizes secrets and paths without truncating task", () => {
  const f = fixture();
  const result = f.broker.invoke(f.context(), "create", { displayName: "daily", message: `任务 fixture-secret ${f.root}/private.txt`, schedule: f.input.schedule });
  const pending = f.registry.getRoutineRequest(String(result.request_id))!;
  const text = routineConfirmationText(f.registry, pending, ["fixture-secret"]);
  expect(text).not.toContain("fixture-secret");
  expect(text).not.toContain(f.root);
  expect(text).toContain(pending.confirmCode);
});

test("workspaceWrite defaults off, round-trips through the operator service and is refused to conversation actors", () => {
  const f = fixture();
  const plain = f.service.create(operator, f.input);
  expect(plain.workspaceWrite).toBe(false);
  const enabled = f.service.create(operator, { ...f.input, workspaceWrite: true });
  expect(enabled.workspaceWrite).toBe(true);
  expect(f.registry.getRoutine(enabled.routineId)!.workspaceWrite).toBe(true);
  const patched = f.service.update(operator, plain.routineId, plain.revision, { workspaceWrite: true });
  expect(patched.workspaceWrite).toBe(true);
  expect(f.service.update(operator, patched.routineId, patched.revision, { message: "还是总结" }).workspaceWrite).toBe(true);
  const off = f.service.update(operator, patched.routineId, patched.revision + 1, { workspaceWrite: false });
  expect(off.workspaceWrite).toBe(false);
  expect(f.registry.listRoutines({ summary: true }).every(item => typeof item.workspaceWrite === "boolean")).toBe(true);
  expect(() => f.service.create(f.actor, { ...f.input, workspaceWrite: true })).toThrow();
  const own = f.service.create(f.actor, f.input);
  expect(own.workspaceWrite).toBe(false);
  expect(() => f.service.update(f.actor, own.routineId, own.revision, { workspaceWrite: true })).toThrow();
  // The conversational schedule tool never carries the field.
  expect(() => f.broker.invoke(f.context("ww"), "create", { ...f.proposal, workspaceWrite: true } as never)).toThrow();
});

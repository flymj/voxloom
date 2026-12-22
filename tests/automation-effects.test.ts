import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { TelemetryDeliveryReader } from "../src/telemetry/delivery.ts";
import { TelemetryStore } from "../src/telemetry/store.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/storage/registry.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { AutomationScheduler, ensureLocalAutomationResources } from "../src/automation/scheduler.ts";
import { RoutineEffects } from "../src/automation/effects.ts";
import { AnnouncementScheduler } from "../src/announcements/scheduler.ts";
import type { GenericRunInput } from "../src/runtime/runtime-host.ts";
import { ChannelSendError } from "../src/channels/contracts.ts";
import { RoutineBroker } from "../src/automation/routine-broker.ts";
import { createRoutineProvider } from "../src/automation/routine-provider.ts";
import { handleRoutineCommand } from "../src/automation/routine-commands.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
function fixture(maxTaskRuntimeSeconds: number | null = null) {
  const root = mkdtempSync(join(tmpdir(), "vox-routine-effects-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  cleanups.push(() => workspaces.close());
  const resources = ensureLocalAutomationResources(registry, paths, 10_000);
  const agent = registry.createAgent({ displayName: "Report Agent", modelId: "fixture:model", knowloomKbs: ["fixture-kb"], limits: { maxTaskRuntimeSeconds } });
  registry.createConnection({ connectionId: "fixture", displayName: "Fixture", clientId: "fixture", robotCode: "fixture", secretRef: "fixture", secretGeneration: 1 });
  registry.discover({ provider: "dingtalk", connectionId: "fixture", conversationId: "source", conversationKind: "group", displayName: "Source group", seenAt: 1 });
  const installation = registry.bindGroup("fixture", "source", agent.agentId, null);
  registry.acceptEvent({ provider: "dingtalk", connectionId: "fixture", conversationId: "source", conversationKind: "group", conversationTitle: "Source group", transportEventId: "fixture-inbox", senderId: "creator", senderDisplayName: "Creator", mentioned: true, messageType: "text", text: "Create a daily report", occurredAt: 1, receivedAt: 1 });
  const create = () => registry.createRoutine({ displayName: "Daily report", agentId: agent.agentId, message: "Produce a report", everySeconds: 60, firstRunAt: 10_000, workspacePoolId: resources.workspacePoolId, owner: { kind: "conversation", installationId: installation.installationId, senderId: "creator", senderDisplayName: "Creator" }, delivery: { kind: "conversation", installationId: installation.installationId } });
  const finish = (routineId: string, body = "A complete report") => {
    const job = registry.enqueueRoutineNow(routineId, 10_000);
    const claimed = registry.claimAutomationJob("worker", resources.nodeId, 10_000, 30_000)!;
    expect(claimed.job.jobId).toBe(job.jobId);
    registry.completeAutomationJob(job.jobId, "worker", body, 11_000);
    return registry.getAutomationJob(job.jobId)!;
  };
  return { root, paths, registry, workspaces, resources, agent, installation, create, finish };
}

const noSend = { async send(): Promise<never> { throw new Error("No external message expected"); } };

test("routine execution metadata precedes completion and links only the actual later enqueue", async () => {
  const f = fixture(), routine = f.create(); let recordedBeforeComplete = false;
  const original = f.registry.completeAutomationJob.bind(f.registry);
  const spy = spyOn(f.registry, "completeAutomationJob").mockImplementation((...args) => {
    try { const db = new Database(join(f.root, "telemetry-delivery.sqlite"), { readonly: true }); recordedBeforeComplete = !!db.query("SELECT 1 FROM routine_executions WHERE job_id=?").get(args[0]); db.close(); } catch { /* RED: metadata not yet implemented */ }
    return original(...args);
  });
  cleanups.push(() => spy.mockRestore());
  const scheduler = new AutomationScheduler({ registry: f.registry, paths: f.paths, ...f.resources, workerId: "metadata-runner", leaseMs: 30000, now: () => 10000, runtimeIdentity: () => "runtime-identity",
    runtime: { async run(input) { return { correlationId: input.correlationId, runtimeSessionId: "s", runtimeRunId: "actual-public-run", status: "completed", resultText: "PRIVATE RESULT", errorText: "" }; } } });
  await scheduler.tick(10000); await scheduler.stop();
  expect(recordedBeforeComplete).toBe(true);
  const job = f.registry.listAutomationJobs({ routineId: routine.routineId })[0]!;
  const db = new Database(join(f.root, "telemetry-delivery.sqlite"), { readonly: true }); cleanups.push(() => db.close());
  expect(db.query("SELECT runtime_identity,public_run_id,job_attempt,agent_id,installation_id FROM routine_executions WHERE job_id=?").get(job.jobId)).toMatchObject({ runtime_identity: "runtime-identity", public_run_id: "actual-public-run", job_attempt: job.attemptCount, agent_id: f.agent.agentId, installation_id: f.installation.installationId });
  expect(db.query("SELECT COUNT(*) AS n FROM routine_deliveries").get()).toEqual({ n: 0 });
  mkdirSync(f.paths.runtimeDataDir); writeFileSync(join(f.paths.runtimeDataDir, "runtime-state.json"), JSON.stringify({ data_identity: "runtime-identity" }));
  const telemetry = new TelemetryStore(join(f.root, "telemetry.sqlite")); cleanups.push(() => telemetry.close());
  const execution = db.query("SELECT correlation_id FROM routine_executions WHERE job_id=?").get(job.jobId) as { correlation_id: string };
  const trace = telemetry.registerRun({ runtimeIdentity: "runtime-identity", publicRunId: "actual-public-run", correlationId: execution.correlation_id, source: "routine", startedAt: 10000, agentId: f.agent.agentId, installationId: f.installation.installationId });
  const reader = new TelemetryDeliveryReader(f.root);
  expect(reader.read(telemetry.run(trace)!, telemetry).records.map(r => r.kind)).toEqual(["source_execution"]);
  await new RoutineEffects({ registry: f.registry, channels: noSend, dataRoot: f.root }).tick(11000);
  const announcementId = f.registry.getAutomationJob(job.jobId)!.deliveryAnnouncementId;
  expect(announcementId).not.toBe("");
  expect(db.query("SELECT announcement_id FROM routine_deliveries WHERE job_id=? AND job_attempt=?").get(job.jobId, job.attemptCount)).toEqual({ announcement_id: announcementId });
  expect(f.registry.announcements().get(announcementId)?.status).toBe("queued");
  expect(reader.read(telemetry.run(trace)!, telemetry).records.map(r => r.kind)).toEqual(["source_execution", "announcement_enqueued", "draft_created", "confirmed", "target_projection"]);
  expect(reader.read(telemetry.run(trace)!, telemetry).records.some(r => r.state === "delivered")).toBe(false);
});

test("routine metadata observer failure cannot fail execution or cause enqueue retries", async () => {
  const f = fixture(), routine = f.create(), errors: string[] = [];
  const scheduler = new AutomationScheduler({ registry: f.registry, paths: f.paths, ...f.resources, workerId: "observer-failure", leaseMs: 30000, now: () => 10000,
    runtimeIdentity: () => { throw new Error("PRIVATE ERROR"); }, onTelemetryError: code => { errors.push(code); throw new Error("observer failure"); },
    runtime: { async run(input) { return { correlationId: input.correlationId, runtimeSessionId: "s", runtimeRunId: "r", status: "completed", resultText: "Done", errorText: "" }; } } });
  await scheduler.tick(10000); await scheduler.stop();
  expect(f.registry.listAutomationJobs({ routineId: routine.routineId })[0]!.status).toBe("completed");
  const effects = new RoutineEffects({ registry: f.registry, channels: noSend, dataRoot: join(f.root, "absent"), onTelemetryError: code => { errors.push(code); throw new Error("observer failure"); } });
  await effects.tick(11000); await effects.tick(12000);
  expect(f.registry.announcements().list()).toHaveLength(1);
  expect(errors).toEqual(["routine_delivery_metadata_failed", "routine_delivery_metadata_failed"]);
});

test("completed routine results enter the durable announcement queue exactly once across relay restarts", async () => {
  const f = fixture(); const routine = f.create(); const job = f.finish(routine.routineId);
  await new RoutineEffects({ registry: f.registry, channels: noSend }).tick(12_000);
  await new RoutineEffects({ registry: f.registry, channels: noSend }).tick(13_000);
  const announcements = f.registry.announcements().list();
  expect(announcements).toHaveLength(1);
  expect(announcements[0]).toMatchObject({ status: "queued", agentId: f.agent.agentId });
  expect(announcements[0]!.targets[0]).toMatchObject({ kind: "conversation", installationId: f.installation.installationId });
  expect(announcements[0]!.body).toBe("A complete report");
  expect(announcements[0]!.title).toContain("定时任务");
  expect(f.registry.getAutomationJob(job.jobId)!.deliveryAnnouncementId).toBe(announcements[0]!.announcementId);
});

test("full results are sent whole in bounded, redacted parts and stay in job history", async () => {
  const f = fixture(); const routine = f.create();
  const body = "fake-private-key-0123456789\n" + "结果".repeat(12_000);
  const job = f.finish(routine.routineId, body);
  await new RoutineEffects({ registry: f.registry, channels: noSend, knownSecrets: () => ["fake-private-key-0123456789"] }).tick(12_000);
  const messages = f.registry.announcements().list().sort((a, b) => a.announcementId.localeCompare(b.announcementId));
  expect(messages.length).toBeGreaterThan(1);
  for (const message of messages) {
    expect(message.body).not.toContain("fake-private-key-0123456789");
    expect(Buffer.byteLength(message.body)).toBeLessThan(15_000);
  }
  const received = messages.map((message) => message.body.replace(/^（\d+\/\d+）\s*/u, "").replace(/\s*（\d+\/\d+）$/u, "")).join("");
  expect(received.replaceAll("\n", "")).toBe("[REDACTED]" + "结果".repeat(12_000));
  expect(f.registry.getAutomationJob(job.jobId)!.resultText).toBe(body);
});

test("pausing a routine suppresses its completed result before it is queued", async () => {
  const f = fixture(); const routine = f.create(); const job = f.finish(routine.routineId);
  f.registry.setRoutineEnabled(routine.routineId, false, routine.revision);
  await new RoutineEffects({ registry: f.registry, channels: noSend }).tick(12_000);
  expect(f.registry.announcements().list()).toEqual([]);
  expect(f.registry.getAutomationJob(job.jobId)!.deliveryError).not.toBe("");
});

test("a paused standing grant is rechecked immediately before announcement delivery", async () => {
  const f = fixture(); const routine = f.create(); const job = f.finish(routine.routineId);
  const effects = new RoutineEffects({ registry: f.registry, channels: noSend });
  await effects.tick(12_000);
  f.registry.setRoutineEnabled(routine.routineId, false, routine.revision);
  let sent = 0;
  const scheduler = new AnnouncementScheduler({ registry: f.registry, workspaces: f.workspaces,
    channels: { async send() { sent++; return { providerMessageId: "mock", mode: "proactive" as const }; } },
    workerId: "sender", leaseMs: 30_000, maxAttempts: 5, scheduledTasks: effects,
  });
  await scheduler.tick(13_000);
  expect(sent).toBe(0);
  expect(f.registry.announcements().get(f.registry.getAutomationJob(job.jobId)!.deliveryAnnouncementId)!.status).toBe("failed");
});

test.each([null, 900])("scheduled execution preserves the Agent's task duration (%s) and knowledge without a host control grant", async maxTaskRuntimeSeconds => {
  const f = fixture(maxTaskRuntimeSeconds); const routine = f.create(); const inputs: GenericRunInput[] = [];
  const scheduler = new AutomationScheduler({ registry: f.registry, paths: f.paths, ...f.resources, workerId: "runner", leaseMs: 30_000, now: () => 10_000,
    runtime: { async run(input) { inputs.push(input); return { correlationId: input.correlationId, runtimeSessionId: "s", runtimeRunId: "r", status: "completed", resultText: "Done", errorText: "" }; } },
  });
  await scheduler.tick(10_000);
  expect(inputs).toHaveLength(1);
  expect(inputs[0]!.requestedCapabilities).toEqual(["read"]);
  expect(inputs[0]!.knowloomKbs).toEqual(["fixture-kb"]);
  expect(inputs[0]).toMatchObject({
    agentId: f.agent.agentId,
    telemetry: { source: "routine", installationId: f.installation.installationId },
  });
  expect(inputs[0]).not.toHaveProperty("telemetry.taskId");
  expect(inputs[0]).not.toHaveProperty("telemetry.attemptId");
  expect(inputs[0]!.hostGrant).toBeUndefined();
  expect(inputs[0]!.limits).toEqual(maxTaskRuntimeSeconds === null ? {} : { max_wall_seconds: maxTaskRuntimeSeconds });
  expect(f.registry.listAutomationJobs({ routineId: routine.routineId })[0]!.status).toBe("completed");
  await scheduler.stop();
});

test("operator routine attribution does not borrow its delivery installation", async () => {
  const f = fixture();
  const routine = f.registry.createRoutine({
    displayName: "Operator report", agentId: f.agent.agentId, message: "Produce a report",
    everySeconds: 60, firstRunAt: 10_000, workspacePoolId: f.resources.workspacePoolId,
    delivery: { kind: "conversation", installationId: f.installation.installationId },
  });
  const inputs: GenericRunInput[] = [];
  const scheduler = new AutomationScheduler({
    registry: f.registry, paths: f.paths, ...f.resources, workerId: "operator-runner",
    leaseMs: 30_000, now: () => 10_000,
    runtime: { async run(input) {
      inputs.push(input);
      return { correlationId: input.correlationId, runtimeSessionId: "s", runtimeRunId: "r",
        status: "completed", resultText: "Done", errorText: "" };
    } },
  });
  try {
    await scheduler.tick(10_000);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({ agentId: f.agent.agentId, telemetry: { source: "routine" } });
    expect(inputs[0]).not.toHaveProperty("telemetry.installationId");
    expect(inputs[0]).not.toHaveProperty("telemetry.taskId");
    expect(inputs[0]).not.toHaveProperty("telemetry.attemptId");
    expect(inputs[0]).not.toHaveProperty("hostGrant");
    expect(f.registry.listAutomationJobs({ routineId: routine.routineId })[0]!.status).toBe("completed");
  } finally {
    await scheduler.stop();
  }
});

test("confirmation prompts retry transient failures without creating a schedule or exposing the code to a model", async () => {
  const f = fixture();
  const request = f.registry.createRoutineRequest({ commandId: "fixture-proposal", agentId: f.agent.agentId, installationId: f.installation.installationId, senderId: "creator", senderDisplayName: "Creator", operation: "create", payload: { input: { displayName: "Daily report", agentId: f.agent.agentId, message: "Produce a report", schedule: { kind: "interval", everySeconds: 60, startAt: new Date(100_000).toISOString(), timezone: "Asia/Shanghai" }, delivery: { kind: "conversation", installationId: f.installation.installationId } }, nextRunAt: 100_000, scheduleLabel: "每分钟 · Asia/Shanghai", targetLabel: "Source group" }, confirmCode: "ABC234XY", now: 10_000, expiresAt: 100_000 });
  let calls = 0; const messages: string[] = [];
  const effects = new RoutineEffects({ registry: f.registry, channels: { async send(_target, message) { calls++; if (calls === 1) throw new ChannelSendError("transient", "offline"); messages.push(message.text); return { providerMessageId: "mock", mode: "proactive" }; } } });
  await effects.tick(11_000);
  expect(f.registry.getRoutineRequest(request.requestId)!.promptedAt).toBeNull();
  await effects.tick(12_000); expect(calls).toBe(1);
  await effects.tick(20_000); expect(calls).toBe(2);
  expect(messages[0]).toContain("ABC234XY");
  expect(messages[0]).toContain("确认定时");
  expect(f.registry.listRoutines()).toEqual([]);
  await effects.tick(30_000); expect(calls).toBe(2);
});

test("a conversation proposal becomes a one-shot read-only run and returns its result only after confirmation", async () => {
  const f = fixture(); let clock = 10_000;
  f.registry.recordRoutineGrant({ clientRequestId: "voxloom:scheduled-e2e", agentId: f.agent.agentId, agentRevision: f.agent.revision, installationId: f.installation.installationId, senderId: "creator", senderDisplayName: "Creator", requestText: "稍后分析并把结果发回这里", createdAt: clock });
  const provider = createRoutineProvider(new RoutineBroker({ registry: f.registry, now: () => clock }));
  const result = await provider.invoke({ provider_id: provider.provider_id, subject_id: f.agent.agentId, subject_revision: f.agent.revision, session_id: "source-session", run_id: "source-run", client_request_id: "voxloom:scheduled-e2e", origin_client_request_id: "voxloom:scheduled-e2e", call_id: "create-once", signal: new AbortController().signal }, "create", {
    displayName: "One-shot report", message: "Produce a read-only report", schedule: { kind: "once", at: new Date(20_000).toISOString() },
  });
  expect(result.status).toBe("needs_confirmation");
  expect(f.registry.listRoutines()).toEqual([]);
  const request = f.registry.getRoutineRequest(String(result.request_id))!;
  expect(JSON.stringify(result)).not.toContain(request.confirmCode);
  const sent: Array<{ conversationId: string; text: string }> = [];
  const channels = { async send(target: { conversationId: string }, message: { text: string }) { sent.push({ conversationId: target.conversationId, text: message.text }); return { providerMessageId: `mock-${sent.length}`, mode: "proactive" as const }; } };
  const effects = new RoutineEffects({ registry: f.registry, channels, now: () => clock });
  clock = 11_000; await effects.tick();
  expect(sent).toHaveLength(1);
  expect(sent[0]!.text).toContain(`确认定时 ${request.confirmCode}`);
  expect(f.registry.listRoutines()).toEqual([]);
  clock = 12_000;
  const command = { registry: f.registry, installationId: f.installation.installationId, senderId: "creator", text: `确认定时 ${request.confirmCode}`, now: clock };
  expect(handleRoutineCommand(command)).toContain("已确认");
  expect(handleRoutineCommand(command)).toContain("已确认");
  const routines = f.registry.listRoutines(); expect(routines).toHaveLength(1);
  const inputs: GenericRunInput[] = [];
  const worker = new AutomationScheduler({ registry: f.registry, paths: f.paths, nodeId: f.resources.nodeId, workerId: "scheduled-worker", leaseMs: 30_000, now: () => clock,
    runtime: { async run(input) { inputs.push(input); return { correlationId: input.correlationId, runtimeSessionId: "scheduled-session", runtimeRunId: "scheduled-run", status: "completed", resultText: "Fresh scheduled analysis", errorText: "" }; } },
  });
  clock = 20_000; await worker.tick();
  expect(inputs).toHaveLength(1);
  expect(inputs[0]).toMatchObject({ requestedCapabilities: ["read"], message: "Produce a read-only report", knowloomKbs: ["fixture-kb"] });
  expect(inputs[0]!.hostGrant).toBeUndefined();
  const sender = new AnnouncementScheduler({ registry: f.registry, workspaces: f.workspaces, channels, workerId: "scheduled-sender", leaseMs: 30_000, maxAttempts: 5, scheduledTasks: effects, clock: () => clock });
  clock = 21_000; await sender.tick();
  expect(sent).toHaveLength(2);
  expect(sent[1]).toMatchObject({ conversationId: "source" });
  expect(sent[1]!.text).toContain("Fresh scheduled analysis");
  expect(f.registry.announcements().list()[0]!.status).toBe("completed");
  clock = 90_000; await worker.tick(); await sender.tick();
  expect(inputs).toHaveLength(1); expect(sent).toHaveLength(2);
  await worker.stop(); await sender.stop();
});

test("removing a robot binding after a scheduled result queues prevents the external send", async () => {
  const f = fixture();
  const robot = f.registry.notifyRobots().createRobot({ displayName: "Report robot", aliases: [], securityMode: "sign", secretRef: "fake-robot-ref", secretGeneration: 1, tokenFingerprint: "fake-fingerprint" });
  const binding = f.registry.notifyRobots().bind({ agentId: f.agent.agentId, robotId: robot.robotId });
  const routine = f.create();
  f.registry.updateRoutine(routine.routineId, routine.revision, { delivery: { kind: "robot", robotId: robot.robotId } });
  const job = f.finish(routine.routineId);
  const effects = new RoutineEffects({ registry: f.registry, channels: noSend });
  await effects.tick(12_000);
  expect(f.registry.announcements().list()[0]!.targets[0]).toMatchObject({ kind: "robot", robotId: robot.robotId });
  f.registry.notifyRobots().unbind(binding.bindingId, binding.revision);
  let sent = 0;
  const sender = new AnnouncementScheduler({ registry: f.registry, workspaces: f.workspaces, channels: noSend, workerId: "sender", leaseMs: 30_000, maxAttempts: 5, scheduledTasks: effects,
    robots: { async deliver() { sent++; return { kind: "delivered" }; } },
  });
  await sender.tick(13_000);
  expect(sent).toBe(0);
  const delivered = f.registry.announcements().get(f.registry.getAutomationJob(job.jobId)!.deliveryAnnouncementId)!;
  expect(delivered.status).toBe("failed");
  await sender.stop();
});

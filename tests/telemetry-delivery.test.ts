import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, existsSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Registry } from "../src/storage/registry.ts";
import { TelemetryStore, type RunAttribution } from "../src/telemetry/store.ts";
import { TelemetryQuery } from "../src/telemetry/query.ts";
import { CompletionTelemetry } from "../src/telemetry/completion-collector.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { CodingTaskService } from "../src/coding/task-service.ts";
import { handleTelemetryRequest } from "../src/telemetry/http.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
async function module() {
  expect(await Bun.file(join(import.meta.dir, "../src/telemetry/delivery.ts")).exists()).toBe(true);
  return import("../src/telemetry/delivery.ts");
}
function fixture(provider: "dingtalk" | "chat" = "dingtalk") {
  const root = mkdtempSync(join(tmpdir(), "delivery-evidence-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const registry = Registry.open(join(root, "registry.sqlite")); cleanups.push(() => registry.close());
  const telemetry = new TelemetryStore(join(root, "telemetry.sqlite")); cleanups.push(() => telemetry.close());
  mkdirSync(join(root, "runtime"));
  // Metadata fixture only: no Runtime/model/service is started.
  const identity = crypto.randomUUID();
  writeFileSync(join(root, "runtime/runtime-state.json"), JSON.stringify({ data_identity: identity }));
  const agent = registry.createAgent({ displayName: "Test", modelId: "fixture:model" });
  registry.createConnection({ provider, connectionId: "c", displayName: "Test", clientId: "c", robotCode: "c", secretRef: "c", secretGeneration: 1 });
  registry.discover({ provider, connectionId: "c", conversationId: "room", conversationKind: "group", displayName: "Test", seenAt: 1 });
  const installation = registry.bindGroup("c", "room", agent.agentId, null);
  const { inboxId } = registry.acceptEvent({ provider, connectionId: "c", conversationId: "room", conversationKind: "group", conversationTitle: "Test", transportEventId: "msg", senderId: "sender", senderDisplayName: "Test", mentioned: true, messageType: "text", text: "PRIVATE CONTENT", occurredAt: 1, receivedAt: 1 });
  const register = (extra: Partial<RunAttribution> = {}) => telemetry.registerRun({ runtimeIdentity: identity, publicRunId: "public-run", source: "conversation", startedAt: 1, agentId: agent.agentId, installationId: installation.installationId, correlationId: inboxId, ...extra });
  const recordRun = (runtimeRunId = "public-run") => registry.recordRun({ inboxId, installationId: installation.installationId, runtimeSessionId: "s", runtimeRunId, status: "completed", resultText: "PRIVATE CONTENT", errorText: "PRIVATE ERROR" });
  const outbound = () => registry.enqueueOutbound({ inboxId, connectionId: "c", conversationId: "room", inboundTransportEventId: "msg", body: { format: "text", text: "PRIVATE CONTENT" }, availableAt: 1 });
  return { root, registry, telemetry, identity, agent, installation, inboxId, register, recordRun, outbound };
}

test("detail defaults unavailable and never interprets model completion as delivery", () => {
  const f = fixture(), trace = f.register();
  f.telemetry.ingestPage(trace, { events: [{ run_id: "raw", sequence: 1, contract_version: 2, type: "run.completed", occurred_at: 1, data: {} }], afterSequence: 0, nextSequence: 1, latestSequence: 1, status: "completed" });
  expect(new TelemetryQuery(f.telemetry).detail(trace)).toHaveProperty("delivery", { coverage: "unavailable", association: { conversation: "unavailable", coding: "unavailable", routine: "unavailable", announcement: "unavailable" }, evidence: [], records: [], truncated: false, notes: ["delivery_reader_unavailable"] });
});

test("Registry latest snapshots expose receipts, not bodies/errors or physical send counts; detail only", async () => {
  const { TelemetryDeliveryReader } = await module();
  const f = fixture(), trace = f.register(); f.recordRun(); const outbound = f.outbound();
  const first = f.registry.claimOutbound("worker", 2, 30)!; f.registry.retryOutbound(outbound.outboundId, { owner: "worker", attempt: first.attemptCount }, "PRIVATE ERROR", 3);
  const second = f.registry.claimOutbound("worker", 3, 30)!; f.registry.completeOutbound(outbound.outboundId, { owner: "worker", attempt: second.attemptCount }, "provider-123");
  f.registry.ensureMessageEffect(f.inboxId);
  const before = readFileSync(join(f.root, "registry.sqlite"));
  const plain = new TelemetryQuery(f.telemetry), query = new TelemetryQuery(f.telemetry, new TelemetryDeliveryReader(f.root));
  expect(query.overview({ from: 0, to: 100 })).toEqual(plain.overview({ from: 0, to: 100 }));
  const report = query.detail(trace).delivery;
  expect(report).toMatchObject({ coverage: "partial", association: { conversation: "run" }, truncated: false });
  expect(report.records.find(r => r.source === "outbound")).toMatchObject({ state: "completed", attemptCount: 2, receipt: "provider-123", receiptKind: "provider_id", evidence: "latest_snapshot" });
  expect(report.records.find(r => r.source === "message_effects")).toMatchObject({ state: "not_created", providerSequence: 0 });
  expect(JSON.stringify(report)).not.toMatch(/PRIVATE|body|last_error|physicalSendCount|deliveryLatency|\/tmp/);
  expect(readFileSync(join(f.root, "registry.sqlite"))).toEqual(before);
  const url = new URL(`https://test/api/admin/v1/telemetry/runs/${trace}`);
  expect(handleTelemetryRequest(new Request(url.toString()), url, f.root)?.body).toMatchObject({ data: { delivery: report } });
});

test("root/Runtime identity, unique pending correlation and source boundaries fail closed", async () => {
  const { TelemetryDeliveryReader } = await module();
  const a = fixture(), b = fixture(); const trace = a.register(); a.outbound();
  const reader = new TelemetryDeliveryReader(a.root);
  expect(reader.read(a.telemetry.run(trace)!, a.telemetry).association.conversation).toBe("host_correlation");
  expect(new TelemetryDeliveryReader(b.root).read(a.telemetry.run(trace)!, a.telemetry).records).toEqual([]);
  const foreign = a.register({ runtimeIdentity: b.identity });
  expect(reader.read(a.telemetry.run(foreign)!, a.telemetry).records).toEqual([]);
  a.register({ publicRunId: "another-run" });
  expect(reader.read(a.telemetry.run(trace)!, a.telemetry)).toMatchObject({ association: { conversation: "ambiguous" }, records: [] });
  const analysis = a.register({ publicRunId: "not-conversation", source: "analysis" });
  expect(reader.read(a.telemetry.run(analysis)!, a.telemetry).records).toEqual([]);
});

test("missing, corrupt, old and symlinked sources create nothing and return safe unknown", async () => {
  const { TelemetryDeliveryReader } = await module(); const f = fixture(), trace = f.register();
  const empty = join(f.root, "absent");
  expect(new TelemetryDeliveryReader(empty).read(f.telemetry.run(trace)!, f.telemetry).coverage).toBe("unavailable");
  expect(readdirSync(f.root)).not.toContain("absent");
  const target = join(f.root, "registry.sqlite"); f.registry.close();
  rmSync(target); writeFileSync(target, "PRIVATE invalid sqlite");
  expect(new TelemetryDeliveryReader(f.root).read(f.telemetry.run(trace)!, f.telemetry).records).toEqual([]);
  rmSync(target); const old = new Database(target); old.exec("CREATE TABLE old_schema(id TEXT)"); old.close();
  const before = readFileSync(target); new TelemetryDeliveryReader(f.root).read(f.telemetry.run(trace)!, f.telemetry);
  expect(readFileSync(target)).toEqual(before);
  rmSync(target); const other = fixture(); symlinkSync(join(other.root, "registry.sqlite"), target);
  expect(new TelemetryDeliveryReader(f.root).read(f.telemetry.run(trace)!, f.telemetry).records).toEqual([]);
});

test("chat completion UUID maps through actual invocation request and host correlation, never public-ID guessing", async () => {
  const { TelemetryDeliveryReader } = await module(); const f = fixture("chat");
  const invocation = crypto.randomUUID(), events: any[] = [];
  const collector = new CompletionTelemetry({ root: f.root, runtimeIdentity: f.identity, read: ({ afterCursor }) => ({ events: events.filter(e => e.cursor > afterCursor), nextCursor: events.at(-1)?.cursor ?? afterCursor, latestCursor: events.at(-1)?.cursor ?? 0, hasMore: false }) });
  cleanups.push(() => collector.close());
  const observation = collector.prepare({ source: "chat", startedAt: 1, agentId: f.agent.agentId, installationId: f.installation.installationId, correlationId: f.inboxId });
  events.push({ schema_version: "flyclaw.runtime.complete-prompt-observation.v1", invocation_id: invocation, observation_id: observation, request_id: "chat-run:host-key", model_id: "fixture:model", sequence: 1, cursor: 1, occurred_at: 1, type: "completed", data: {} });
  await collector.flush(); f.recordRun("chat-run:host-key"); const outbound = f.outbound(); f.registry.completeOutboundWithoutLease(outbound.outboundId, "worker-local-receipt");
  const run = f.telemetry.runs()[0]!, reader = new TelemetryDeliveryReader(f.root);
  expect(run.publicRunId).toBe(`complete-prompt:${invocation}`);
  expect(reader.read(run, f.telemetry)).toMatchObject({ association: { conversation: "completion_request" }, coverage: "partial", notes: expect.arrayContaining(["worker_dispatcher_projection_not_platform_publication"]) });
  expect(reader.read({ ...run, correlationId: "unrelated" }, f.telemetry).records).toEqual([]);
});

function announcement(f: ReturnType<typeof fixture>, announcementId: string, origin: "operator" | "agent_request" = "operator", raw = "raw-source", codingTaskId?: string) {
  return f.registry.announcements().createDraft({ commandId: `draft:${announcementId}`, announcementId, agentId: f.agent.agentId, agentRevision: f.agent.revision, agentDisplayName: "Test", prompt: "PRIVATE PROMPT", body: "PRIVATE BODY", now: 1, origin,
    ...(origin === "agent_request" ? { request: { installationId: f.installation.installationId, senderId: "sender", displayName: "Test", sourceKind: codingTaskId ? "coding_task" as const : "conversation" as const, sourceId: codingTaskId ?? f.inboxId, sourceRunId: raw, intentAnchor: "push_verb" as const } } : {}),
    targets: [{ kind: "robot", targetId: "target", robotId: "robot-id", bindingId: "binding-id", displayName: "Test" }] });
}
test("announcement durable retry/unknown history and latest robot target are partial facts", async () => {
  const { TelemetryDeliveryReader } = await module(); const f = fixture();
  const trace = f.register({ source: "analysis", correlationId: "actual-announcement", installationId: null });
  const store = f.registry.announcements(), draft = announcement(f, "actual-announcement");
  store.confirm({ commandId: "confirm", announcementId: draft.announcementId, expectedRevision: draft.revision, now: 2 });
  store.claimDelivery({ workerId: "worker", now: 3, leaseMs: 10 });
  store.settleDelivery({ announcementId: draft.announcementId, targetId: "target", workerId: "worker", outcome: "transient_failure", providerMessageId: "", error: "PRIVATE TRANSIENT", now: 4 });
  store.claimDelivery({ workerId: "worker", now: 10000, leaseMs: 10 });
  store.settleDelivery({ announcementId: draft.announcementId, targetId: "target", workerId: "worker", outcome: "permanent_failure", providerMessageId: "", error: "outcome_unknown: PRIVATE ERROR", now: 10001 });
  const reader = new TelemetryDeliveryReader(f.root), report = reader.read(f.telemetry.run(trace)!, f.telemetry);
  expect(report).toMatchObject({ coverage: "partial", association: { announcement: "announcement" } });
  expect(report.records.map(r => r.kind)).toContain("target_retry_scheduled");
  expect(report.records.find(r => r.kind === "target_dead_lettered")).toMatchObject({ errorCode: "outcome_unknown", state: "outcome_unknown" });
  expect(JSON.stringify(report)).not.toMatch(/PRIVATE|prompt|body|last_error/);
  expect(reader.read({ ...f.telemetry.run(trace)!, correlationId: "announcement-draft:actual-announcement" }, f.telemetry).records).toEqual([]);
});

test("agent-request source_run_id requires retained raw stream AND trusted origin, not public ID", async () => {
  const { TelemetryDeliveryReader } = await module(); const f = fixture(), trace = f.register();
  announcement(f, "request-announcement", "agent_request", "public-run");
  const reader = new TelemetryDeliveryReader(f.root), run = f.telemetry.run(trace)!;
  expect(reader.read(run, f.telemetry).records.filter(r => r.source === "announcement")).toEqual([]);
  f.telemetry.observe(trace, { run_id: "public-run", sequence: 1, type: "run.started", contract_version: 2, occurred_at: 1, data: {} });
  expect(reader.read(run, f.telemetry).records.some(r => r.kind === "draft_created")).toBe(true);
  expect(reader.read({ ...run, correlationId: "wrong-origin" }, f.telemetry).records.filter(r => r.source === "announcement")).toEqual([]);
});

function coding(f: ReturnType<typeof fixture>) {
  const workspaces = new WorkspaceManager(join(f.root, "workspaces")); cleanups.push(() => workspaces.close());
  const repository = f.registry.createCodingWorkspace({ displayName: "Code", rootPath: f.root });
  const installation = f.registry.bindGroup("c", "room", f.agent.agentId, f.installation.revision, {});
  const task = new CodingTaskService(f.registry, workspaces, { executorKind: "runtime", executorIdentity: f.identity }).admit({ installation, inbox: f.registry.getInbox(f.inboxId)!, agent: f.agent, codingWorkspace: repository, acknowledgement: "PRIVATE ACK", eventSourced: true, messageProtocolVersion: 2, requiresWrite: false, admittedAt: 100 });
  const workspace = workspaces.open(installation), logical = workspace.getLogicalCodingTask(task.taskId)!;
  const attempt = workspace.getCodingTaskAttempt(logical.latestAttemptId)!;
  return { workspace, task, attempt };
}
test("coding delivery associates TASK ATTEMPT with producer timestamps, request/start/fail/recovery/success history", async () => {
  const { TelemetryDeliveryReader } = await module(); const f = fixture(), c = coding(f);
  const trace = f.register({ source: "coding", taskId: c.task.taskId, attemptId: c.attempt.attemptId });
  const requested = c.workspace.domainEvents().readAfter(0, 200).find(e => e.eventType === "AcceptanceDeliveryRequested")!;
  const deliveryId = requested.aggregateId;
  const types = ["CodingDeliveryStarted", "CodingDeliveryFailed", "CodingDeliveryRecoveryRequested", "CodingDeliveryStarted", "CodingDeliverySucceeded"];
  const events = types.map((eventType, i) => ({ eventId: `event-${i}`, eventType, eventSchemaVersion: 1, occurredAt: 900 - i, actor: { kind: "scheduler" as const, id: "test" }, causationEventId: null,
    payload: { deliveryId, attemptId: c.attempt.attemptId, attemptNumber: i + 1, startedAt: 900 - i, failedAt: 900 - i, recoveredAt: 900 - i, deliveredAt: 900 - i, providerMessageId: "coding-provider", providerReceipt: "coding-receipt", classification: "transient", reasonCode: "channel_transient", retryAt: 1000, content: "PRIVATE CONTENT", presentation: { body: "PRIVATE BODY" } } }));
  c.workspace.domainEvents().appendCommand({ commandId: "delivery-history", correlationId: f.inboxId, appends: [{ aggregateType: "coding_delivery", aggregateId: deliveryId, expectedSequence: 1, events }], result: {} });
  const reader = new TelemetryDeliveryReader(f.root), report = reader.read(f.telemetry.run(trace)!, f.telemetry);
  expect(report).toMatchObject({ association: { coding: "task_attempt" }, coverage: "partial" });
  expect(report.records.map(r => r.kind)).toEqual(["AcceptanceDeliveryRequested", ...types]);
  expect(report.records.at(-1)).toMatchObject({ receipt: "coding-provider", timestampBasis: "producer_reported", occurredAt: 896 });
  expect(report.records.find(r => r.kind === "CodingDeliveryFailed")?.errorCode).toBe("channel_transient");
  expect(JSON.stringify(report)).not.toMatch(/PRIVATE|presentation|digest|latencyMs/);
  expect(reader.read({ ...f.telemetry.run(trace)!, taskId: "foreign-task" }, f.telemetry).records).toEqual([]);
  const db = new Database(c.workspace.paths.database); db.query("UPDATE workspace_meta SET installation_id=?").run(crypto.randomUUID()); db.close();
  expect(reader.read(f.telemetry.run(trace)!, f.telemetry).records).toEqual([]);
});

test("routine immutable links survive replay, conflict is ambiguous, legacy history never guesses IDs", async () => {
  const api = await module(), f = fixture();
  expect(typeof api.recordRoutineExecution).toBe("function");
  const trace = f.register({ source: "routine", correlationId: "job:allocation" }), run = f.telemetry.run(trace)!;
  const reader = new api.TelemetryDeliveryReader(f.root);
  announcement(f, "automation-result:job:1"); // Legacy name alone is not an immutable execution mapping.
  expect(reader.read(run, f.telemetry).coverage).toBe("unavailable");
  const execution = { jobId: "job", jobAttempt: 1, allocationId: "allocation", runtimeIdentity: f.identity, publicRunId: run.publicRunId, correlationId: run.correlationId!, agentId: f.agent.agentId, agentRevision: 1, installationId: f.installation.installationId, recordedAt: 10 };
  expect(api.recordRoutineExecution(f.root, execution)).toBe(true);
  expect(api.recordRoutineExecution(f.root, execution)).toBe(true);
  const draft = announcement(f, "real-announcement");
  f.registry.announcements().confirm({ commandId: "routine-confirm", announcementId: draft.announcementId, expectedRevision: draft.revision, now: 15 });
  expect(api.recordRoutineDelivery(f.root, { jobId: "job", jobAttempt: 1, announcementId: draft.announcementId, recordedAt: 20 })).toBe(true);
  expect(reader.read(run, f.telemetry)).toMatchObject({ association: { routine: "routine_execution" }, coverage: "partial" });
  expect(reader.read(run, f.telemetry).records.filter(r => r.kind === "source_execution")).toHaveLength(1);
  expect(reader.read(run, f.telemetry).records.some(r => r.kind === "draft_created")).toBe(true);
  expect(reader.read({ ...run, runtimeIdentity: "foreign" }, f.telemetry).records).toEqual([]);
  api.recordRoutineExecution(f.root, { ...execution, publicRunId: "conflicting-run" });
  expect(reader.read(run, f.telemetry).association).toEqual({ conversation: "unavailable", coding: "unavailable", routine: "ambiguous", announcement: "unavailable" });
  const errors: string[] = [];
  expect(api.recordRoutineExecution(join(f.root, "missing-root"), execution, code => { errors.push(code); throw new Error("PRIVATE ERROR"); })).toBe(false);
  expect(errors).toEqual(["routine_delivery_metadata_failed"]);
});

test("delivery history is capped at 200 separately from model-stage cursor; robot receipts are host generated", async () => {
  const { TelemetryDeliveryReader } = await module(); const f = fixture(), trace = f.register({ source: "analysis", correlationId: "many-events", installationId: null });
  const store = f.registry.announcements(), draft = announcement(f, "many-events");
  store.confirm({ commandId: "confirm-many", announcementId: draft.announcementId, expectedRevision: draft.revision, now: 2 });
  for (let i = 0; i < 105; i++) {
    store.claimDelivery({ workerId: "worker", now: 10 + i * 2_000_000, leaseMs: 10 });
    store.settleDelivery({ announcementId: draft.announcementId, targetId: "target", workerId: "worker", outcome: i === 104 ? "delivered" : "transient_failure", providerMessageId: "robot:robot-id:123", error: "PRIVATE ERROR", now: 11 + i * 2_000_000 });
  }
  const query = new TelemetryQuery(f.telemetry, new TelemetryDeliveryReader(f.root)), report = query.detail(trace).delivery;
  expect(report).toMatchObject({ coverage: "partial", truncated: true }); expect(report.records).toHaveLength(200);
  expect(report.records.find(r => r.kind === "target_projection")).toMatchObject({ state: "delivered", receipt: "robot:robot-id:123", receiptKind: "host_generated" });
  expect(query.detail(trace).nextCursor).toBeNull(); expect(query.detail(trace).physicalStreamCount).toBe(0);
  const second = announcement(f, "robot-delivered"), secondTrace = f.register({ source: "analysis", publicRunId: "second", correlationId: second.announcementId, installationId: null });
  store.confirm({ commandId: "second-confirm", announcementId: second.announcementId, expectedRevision: second.revision, now: 2 });
  store.claimDelivery({ workerId: "worker", now: 3, leaseMs: 10 });
  store.settleDelivery({ announcementId: second.announcementId, targetId: "target", workerId: "worker", outcome: "delivered", providerMessageId: "robot:robot-id:123", error: "", now: 4 });
  expect(query.detail(secondTrace).delivery.records.find(r => r.kind === "target_delivered")).toMatchObject({ receiptKind: "host_generated", receipt: "robot:robot-id:123" });
});

test("coding-task announcement producers use coding_task origin and retained raw links", async () => {
  const { TelemetryDeliveryReader } = await module(), f = fixture(), c = coding(f);
  const trace = f.register({ source: "coding", taskId: c.task.taskId, attemptId: c.attempt.attemptId });
  announcement(f, "coding-announcement", "agent_request", "raw-coding", c.task.taskId);
  f.telemetry.observe(trace, { run_id: "raw-coding", sequence: 1, type: "run.started", contract_version: 2, occurred_at: 1, data: {} });
  const report = new TelemetryDeliveryReader(f.root).read(f.telemetry.run(trace)!, f.telemetry);
  expect(report.records.some(r => r.announcementId === "coding-announcement")).toBe(true);
});

test("HTTP refuses symlinked telemetry files and sidecars instead of reading another account", async () => {
  const f = fixture(), other = fixture(), trace = other.register();
  const path = join(f.root, "telemetry.sqlite"), url = new URL(`https://test/api/admin/v1/telemetry/runs/${trace}`);
  f.telemetry.close(); rmSync(path); symlinkSync(join(other.root, "telemetry.sqlite"), path);
  const response = handleTelemetryRequest(new Request(url.toString()), url, f.root);
  expect(response?.status).toBe(503);
  expect(JSON.stringify(response)).not.toContain(other.root);
  const local = fixture(), localTrace = local.register(); local.telemetry.close();
  rmSync(join(local.root, "telemetry.sqlite-wal"), { force: true });
  symlinkSync(join(other.root, "telemetry.sqlite-wal"), join(local.root, "telemetry.sqlite-wal"));
  const localUrl = new URL(`https://test/api/admin/v1/telemetry/runs/${localTrace}`);
  expect(handleTelemetryRequest(new Request(localUrl.toString()), localUrl, local.root)?.status).toBe(503);
});

test("coding send mode is not a provider ID; malformed events cannot expose content", async () => {
  const { TelemetryDeliveryReader } = await module(), f = fixture(), c = coding(f);
  const trace = f.register({ source: "coding", taskId: c.task.taskId, attemptId: c.attempt.attemptId });
  const requested = c.workspace.domainEvents().readAfter(0, 200).find(e => e.eventType === "AcceptanceDeliveryRequested")!;
  c.workspace.domainEvents().appendCommand({ commandId: "missing-provider-id", correlationId: c.task.taskId,
    appends: [{ aggregateType: "coding_delivery", aggregateId: requested.aggregateId, expectedSequence: 1, events: [{ eventId: "no-provider-id", eventType: "CodingDeliverySucceeded", eventSchemaVersion: 1, occurredAt: 101, actor: { kind: "provider", id: "test" }, causationEventId: null,
      payload: { deliveryId: requested.aggregateId, providerMessageId: "", providerReceipt: "proactive", deliveredAt: 101 } }] }], result: {} });
  const reader = new TelemetryDeliveryReader(f.root);
  expect(reader.read(f.telemetry.run(trace)!, f.telemetry).records.at(-1)).toMatchObject({ kind: "CodingDeliverySucceeded", receipt: null, receiptKind: null });
});

test("closed durable sources remain readonly without sidecar creation or workspace migration", async () => {
  const { TelemetryDeliveryReader } = await module(), f = fixture(), c = coding(f);
  const trace = f.register({ source: "coding", taskId: c.task.taskId, attemptId: c.attempt.attemptId });
  c.workspace.close(); f.registry.close();
  const before = readdirSync(f.root).sort(), workspaceBefore = readdirSync(c.workspace.paths.root).sort();
  const report = new TelemetryDeliveryReader(f.root).read(f.telemetry.run(trace)!, f.telemetry);
  expect(report.coverage).toBe("partial");
  expect(readdirSync(f.root).sort()).toEqual(before);
  expect(readdirSync(c.workspace.paths.root).sort()).toEqual(workspaceBefore);
});

test("terminal requests use their attempt links, ignore malformed payloads, and reject foreign workspace IDs", async () => {
  const { TelemetryDeliveryReader } = await module(), f = fixture(), c = coding(f);
  const trace = f.register({ source: "coding", taskId: c.task.taskId, attemptId: c.attempt.attemptId });
  const requested = c.workspace.domainEvents().readAfter(0, 200).find(e => e.eventType === "AcceptanceDeliveryRequested")!;
  const payload = requested.payload as { delivery: Record<string, unknown> };
  const command = { commandId: "terminal-request", correlationId: c.task.taskId, appends: [{ aggregateType: "coding_delivery" as const, aggregateId: "terminal", expectedSequence: 0, events: [{ eventId: "terminal-event", eventType: "TerminalDeliveryRequested", eventSchemaVersion: 1, occurredAt: 120, actor: { kind: "scheduler" as const, id: "test" }, causationEventId: null,
    payload: { delivery: { ...payload.delivery, deliveryId: "terminal", attemptId: c.attempt.attemptId, stage: "terminal", terminalStatus: "completed" } } }] }], result: {} };
  c.workspace.domainEvents().appendCommand(command); c.workspace.domainEvents().appendCommand(command);
  const reader = new TelemetryDeliveryReader(f.root), run = f.telemetry.run(trace)!;
  expect(reader.read(run, f.telemetry).records.map(r => r.kind)).toEqual(["AcceptanceDeliveryRequested", "TerminalDeliveryRequested"]);
  const db = new Database(c.workspace.paths.database);
  db.query("UPDATE domain_events SET payload_json=? WHERE event_id='terminal-event'").run("{ PRIVATE MALFORMED");
  expect(reader.read(run, f.telemetry).records.map(r => r.kind)).toEqual(["AcceptanceDeliveryRequested"]);
  db.query("UPDATE workspace_meta SET workspace_id=?").run(crypto.randomUUID()); db.close();
  expect(reader.read(run, f.telemetry).records).toEqual([]);
});

/** The coding reader fetches LIMIT+1 but never sets `truncated` itself: only the
 * report-wide cap in read() can keep a 201-row attempt inside the DTO the console
 * client accepts (`array(deliveryRecord, 200)`). */
test("coding attempts beyond the report cap are truncated globally, never emitted as 201 records", async () => {
  const { TelemetryDeliveryReader } = await module(), f = fixture(), c = coding(f);
  const trace = f.register({ source: "coding", taskId: c.task.taskId, attemptId: c.attempt.attemptId });
  const requested = c.workspace.domainEvents().readAfter(0, 200).find(e => e.eventType === "AcceptanceDeliveryRequested")!;
  const started = Array.from({ length: 205 }, (_, i) => ({ eventId: `overflow-${i}`, eventType: "CodingDeliveryStarted", eventSchemaVersion: 1, occurredAt: 500 + i,
    actor: { kind: "scheduler" as const, id: "test" }, causationEventId: null,
    payload: { deliveryId: requested.aggregateId, attemptId: c.attempt.attemptId, attemptNumber: i + 1, startedAt: 500 + i } }));
  for (let offset = 0; offset < started.length; offset += 50) {
    c.workspace.domainEvents().appendCommand({ commandId: `overflow-${offset}`, correlationId: c.task.taskId,
      appends: [{ aggregateType: "coding_delivery", aggregateId: requested.aggregateId, expectedSequence: 1 + offset, events: started.slice(offset, offset + 50) }], result: {} });
  }
  const report = new TelemetryDeliveryReader(f.root).read(f.telemetry.run(trace)!, f.telemetry);
  expect(report.records).toHaveLength(200);
  expect(report.truncated).toBe(true);
  expect(report.coverage).toBe("partial");
  expect(report.records.every(r => r.source === "coding" && ["CodingDeliveryStarted", "AcceptanceDeliveryRequested"].includes(r.kind))).toBe(true);
});

/** `(run.source === "chat") !== (installation.provider === "chat")` is the only thing
 * separating a platform conversation from a worker-local chat projection. Without it a
 * conversation run bound to a chat installation publishes the worker's local receipt as a
 * provider ID and drops the not-platform-publication caveat. */
test("source and installation provider must agree; a chat installation never serves conversation runs", async () => {
  const { TelemetryDeliveryReader } = await module();
  const chat = fixture("chat"), trace = chat.register();
  chat.recordRun(); const outbound = chat.outbound(); chat.registry.completeOutboundWithoutLease(outbound.outboundId, "worker-local-receipt");
  const crossed = new TelemetryDeliveryReader(chat.root).read(chat.telemetry.run(trace)!, chat.telemetry);
  expect(crossed.records).toEqual([]);
  expect(crossed.coverage).toBe("unavailable");
  expect(crossed.association).toEqual({ conversation: "unavailable", coding: "unavailable", routine: "unavailable", announcement: "unavailable" });
  expect(JSON.stringify(crossed)).not.toContain("worker-local-receipt");
  // Positive control: the same provider does serve a chat-sourced run, and only that
  // path carries the worker-projection caveat.
  const worker = fixture("chat"), workerTrace = worker.register({ source: "chat" });
  worker.recordRun(); const workerOutbound = worker.outbound();
  worker.registry.completeOutboundWithoutLease(workerOutbound.outboundId, "worker-local-receipt");
  const chatReport = new TelemetryDeliveryReader(worker.root).read(worker.telemetry.run(workerTrace)!, worker.telemetry);
  expect(chatReport.association.conversation).toBe("run");
  expect(chatReport.records.find(r => r.source === "outbound")).toMatchObject({ receipt: "worker-local-receipt", receiptKind: "provider_id" });
  expect(chatReport.notes).toContain("worker_dispatcher_projection_not_platform_publication");
  // Mirror image: a chat-sourced run must not borrow a platform installation's receipts.
  const platform = fixture(), platformTrace = platform.register({ source: "chat" });
  platform.recordRun(); const platformOutbound = platform.outbound();
  platform.registry.completeOutboundWithoutLease(platformOutbound.outboundId, "provider-123");
  const reversed = new TelemetryDeliveryReader(platform.root).read(platform.telemetry.run(platformTrace)!, platform.telemetry);
  expect(reversed.records).toEqual([]);
  expect(JSON.stringify(reversed)).not.toContain("provider-123");
});

/** Host correlation is a live-registration fallback. A terminal run with no Registry
 * `runs` row must not be re-associated through the pending inbox row, or a finished run
 * would show an outbound snapshot that was never linked to it. */
test("host correlation is limited to pending/running runs; terminal runs without a receipt stay unavailable", async () => {
  const { TelemetryDeliveryReader } = await module();
  const f = fixture(), trace = f.register(), outbound = f.outbound();
  const reader = new TelemetryDeliveryReader(f.root);
  expect(reader.read(f.telemetry.run(trace)!, f.telemetry)).toMatchObject({ association: { conversation: "host_correlation" }, coverage: "partial" });
  f.telemetry.ingestPage(trace, { events: [{ run_id: "raw", sequence: 1, contract_version: 2, type: "run.completed", occurred_at: 1, data: {} }], afterSequence: 0, nextSequence: 1, latestSequence: 1, status: "completed" });
  const run = f.telemetry.run(trace)!;
  expect(run.status).toBe("completed");
  const report = reader.read(run, f.telemetry);
  expect(report.records).toEqual([]);
  expect(report.coverage).toBe("unavailable");
  expect(report.association).toEqual({ conversation: "unavailable", coding: "unavailable", routine: "unavailable", announcement: "unavailable" });
  expect(JSON.stringify(report)).not.toContain(outbound.outboundId);
});

/** resolvePaths only resolves, never realpath: an account root that is itself a symlink
 * (for example ~/.voxloom -> /data/voxloom) must not 503 the whole telemetry HTTP surface.
 * Resolving the root once must keep every per-segment containment and symlink refusal. */
test("a symlinked account root still serves telemetry; interior symlinks and directories stay refused", async () => {
  const { TelemetryDeliveryReader, recordRoutineExecution } = await module();
  const f = fixture(), other = fixture(), trace = f.register();
  f.recordRun(); const outbound = f.outbound(); f.registry.completeOutboundWithoutLease(outbound.outboundId, "provider-123");
  const link = join(dirname(f.root), `delivery-root-link-${crypto.randomUUID()}`);
  symlinkSync(f.root, link, "dir"); cleanups.push(() => rmSync(link, { force: true }));
  const url = new URL(`https://test/api/admin/v1/telemetry/runs/${trace}`);
  const response = handleTelemetryRequest(new Request(url.toString()), url, link);
  expect(response?.status).toBe(200);
  expect(response?.body).toMatchObject({ availability: "available" });
  expect(JSON.stringify(response)).not.toContain(other.root);
  const reader = new TelemetryDeliveryReader(link);
  expect(reader.read(f.telemetry.run(trace)!, f.telemetry).records.find(r => r.source === "outbound"))
    .toMatchObject({ receipt: "provider-123", receiptKind: "provider_id" });
  expect(recordRoutineExecution(link, { jobId: "job", jobAttempt: 1, allocationId: "allocation", runtimeIdentity: f.identity,
    publicRunId: "public-run", correlationId: f.inboxId, agentId: f.agent.agentId, agentRevision: 1, installationId: f.installation.installationId, recordedAt: 10 })).toBe(true);
  expect(readdirSync(f.root)).toContain("telemetry-delivery.sqlite");
  // A symlinked interior file is still refused through the resolved root.
  const foreign = join(f.root, "registry.sqlite"); f.registry.close(); rmSync(foreign);
  symlinkSync(join(other.root, "registry.sqlite"), foreign);
  expect(reader.read(f.telemetry.run(trace)!, f.telemetry).records).toEqual([]);
  // So is a symlinked interior directory, which is where the identity file lives.
  rmSync(foreign); rmSync(join(f.root, "runtime"), { recursive: true, force: true });
  symlinkSync(join(other.root, "runtime"), join(f.root, "runtime"), "dir");
  expect(reader.read(f.telemetry.run(trace)!, f.telemetry).coverage).toBe("unavailable");
});

function routineExecution(f: ReturnType<typeof fixture>, extra: Record<string, unknown> = {}) {
  return { jobId: "job", jobAttempt: 1, allocationId: "allocation", runtimeIdentity: f.identity, publicRunId: "public-run",
    correlationId: f.inboxId, agentId: f.agent.agentId, agentRevision: 1, installationId: f.installation.installationId, recordedAt: 10, ...extra };
}

/** A single cross-source scalar let an ambiguous conversation keep announcement records
 * under association="ambiguous", and let "run" imply retained evidence that was not there.
 * Association is reported per source so each linkage stands on its own records. */
test("association is per source: an ambiguous conversation cannot borrow announcement coverage", async () => {
  const { TelemetryDeliveryReader } = await module();
  const both = fixture(), bothTrace = both.register();
  both.recordRun(); both.outbound();
  announcement(both, "request-announcement", "agent_request", "public-run");
  both.telemetry.observe(bothTrace, { run_id: "public-run", sequence: 1, type: "run.started", contract_version: 2, occurred_at: 1, data: {} });
  expect(new TelemetryDeliveryReader(both.root).read(both.telemetry.run(bothTrace)!, both.telemetry).association)
    .toEqual({ conversation: "run", coding: "unavailable", routine: "unavailable", announcement: "announcement" });
  const ambiguous = fixture(), ambiguousTrace = ambiguous.register();
  ambiguous.recordRun(); const outbound = ambiguous.outbound(); ambiguous.registry.completeOutboundWithoutLease(outbound.outboundId, "provider-123");
  // A second Registry run row claiming the same runtime run makes the conversation link ambiguous.
  const { inboxId: secondInbox } = ambiguous.registry.acceptEvent({ provider: "dingtalk", connectionId: "c", conversationId: "room", conversationKind: "group", conversationTitle: "Test", transportEventId: "msg-2", senderId: "sender", senderDisplayName: "Test", mentioned: true, messageType: "text", text: "PRIVATE CONTENT", occurredAt: 1, receivedAt: 1 });
  ambiguous.registry.recordRun({ inboxId: secondInbox, installationId: ambiguous.installation.installationId, runtimeSessionId: "s", runtimeRunId: "public-run", status: "completed", resultText: "PRIVATE RESULT", errorText: "" });
  announcement(ambiguous, "request-announcement", "agent_request", "public-run");
  ambiguous.telemetry.observe(ambiguousTrace, { run_id: "public-run", sequence: 1, type: "run.started", contract_version: 2, occurred_at: 1, data: {} });
  const report = new TelemetryDeliveryReader(ambiguous.root).read(ambiguous.telemetry.run(ambiguousTrace)!, ambiguous.telemetry);
  expect(report.association).toEqual({ conversation: "ambiguous", coding: "unavailable", routine: "unavailable", announcement: "announcement" });
  expect(report.coverage).toBe("partial");
  expect(report.records.length).toBeGreaterThan(0);
  expect(report.records.every(record => record.source === "announcement")).toBe(true);
  expect(JSON.stringify(report)).not.toContain("provider-123");
  // A verified linkage without retained delivery evidence keeps its association and stays
  // unavailable in coverage: the association never claims records that are not there.
  const linked = fixture(), linkedTrace = linked.register();
  linked.recordRun();
  const empty = new TelemetryDeliveryReader(linked.root).read(linked.telemetry.run(linkedTrace)!, linked.telemetry);
  expect(empty.association).toEqual({ conversation: "run", coding: "unavailable", routine: "unavailable", announcement: "unavailable" });
  expect(empty.records).toEqual([]);
  expect(empty.coverage).toBe("unavailable");
});

/** The legacy importer writes `lastError`/`errorText` verbatim into reasonCode, so the DTO
 * projects a closed enum: a reason that is not a known producer code becomes one fixed safe
 * code, and free text never crosses the boundary. An absent reason stays absent. */
test("coding reason codes are a closed enum; legacy free text never reaches the DTO", async () => {
  const { TelemetryDeliveryReader } = await module(), f = fixture(), c = coding(f);
  const trace = f.register({ source: "coding", taskId: c.task.taskId, attemptId: c.attempt.attemptId });
  const requested = c.workspace.domainEvents().readAfter(0, 200).find(e => e.eventType === "AcceptanceDeliveryRequested")!;
  const reasons: Array<[string, unknown]> = [
    ["CodingDeliveryFailed", "channel_transient"],
    ["CodingDeliveryFailed", "sk-ant-api03-PRIVATETOKEN"],
    ["CodingDeliveryFailed", "PRIVATE ERROR: provider rejected the token for /Users/operator/.voxloom"],
    ["CodingDeliveryFailed", null],
    ["CodingDeliveryRecoveryRequested", "operator_retry"],
    ["CodingDeliveryRecoveryRequested", { detail: "PRIVATE JSON" }],
    ["CodingDeliverySucceeded", "PRIVATE IGNORED"],
  ];
  const events = reasons.map(([eventType, reasonCode], i) => ({ eventId: `reason-${i}`, eventType, eventSchemaVersion: 1, occurredAt: 900 + i,
    actor: { kind: "scheduler" as const, id: "test" }, causationEventId: null,
    payload: { deliveryId: requested.aggregateId, attemptId: c.attempt.attemptId, attemptNumber: i + 1, classification: "transient", providerMessageId: "", reasonCode } }));
  c.workspace.domainEvents().appendCommand({ commandId: "reason-codes", correlationId: c.task.taskId,
    appends: [{ aggregateType: "coding_delivery", aggregateId: requested.aggregateId, expectedSequence: 1, events }], result: {} });
  const report = new TelemetryDeliveryReader(f.root).read(f.telemetry.run(trace)!, f.telemetry);
  expect(report.records[0]!.kind).toBe("AcceptanceDeliveryRequested");
  expect(report.records.slice(1).map(r => [r.kind, r.errorCode])).toEqual([
    ["CodingDeliveryFailed", "channel_transient"], ["CodingDeliveryFailed", "reason_unavailable"],
    ["CodingDeliveryFailed", "reason_unavailable"], ["CodingDeliveryFailed", null],
    ["CodingDeliveryRecoveryRequested", "operator_retry"], ["CodingDeliveryRecoveryRequested", "reason_unavailable"],
    ["CodingDeliverySucceeded", null]]);
  expect(JSON.stringify(report)).not.toMatch(/PRIVATE|sk-ant|token|\/Users|detail/u);
});

/** A 100ms busy budget lost sidecar metadata to SQLITE_BUSY whenever another connection in
 * the account held the write lock; the loss was silent because the observer only reports a
 * fixed code. The write must wait out a short-lived lock instead. */
test("sidecar metadata waits out a briefly locked database instead of silently dropping the append", async () => {
  const api = await module(), f = fixture(), path = join(f.root, "telemetry-delivery.sqlite");
  expect(api.recordRoutineExecution(f.root, routineExecution(f))).toBe(true);
  const holder = Bun.spawn({ cmd: [process.execPath, "-e", `
    const { Database } = require("bun:sqlite");
    const db = new Database(process.env.SIDECAR_PATH, { create: true });
    db.exec("BEGIN EXCLUSIVE");
    setTimeout(() => { db.exec("ROLLBACK"); db.close(); }, Number(process.env.SIDECAR_HOLD_MS));
  `], env: { ...process.env, SIDECAR_PATH: path, SIDECAR_HOLD_MS: "800" }, stdout: "ignore", stderr: "ignore" });
  cleanups.push(() => holder.kill());
  const contended = () => {
    try { const db = new Database(path, { readonly: true }); db.exec("PRAGMA busy_timeout=1;"); db.query("SELECT COUNT(*) FROM routine_executions").get(); db.close(); return false; }
    catch { return true; }
  };
  for (let attempt = 0; attempt < 100 && !contended(); attempt++) await new Promise(resolve => setTimeout(resolve, 20));
  expect(contended()).toBe(true);
  const errors: string[] = [];
  expect(api.recordRoutineDelivery(f.root, { jobId: "job", jobAttempt: 1, announcementId: "contended-announcement", recordedAt: 20 }, code => { errors.push(code); })).toBe(true);
  expect(errors).toEqual([]);
  const db = new Database(path, { readonly: true });
  expect(db.query("SELECT announcement_id FROM routine_deliveries WHERE job_id='job'").get()).toEqual({ announcement_id: "contended-announcement" });
  db.close();
});

/** DDL is itself a write, and while a reader holds the database it fails non-retryably
 * (SQLITE_IOERR_LOCK) instead of honouring busy_timeout. Steady-state appends must not pay
 * for the schema again, but a schema that disappears must still be repaired in-call. */
test("steady-state sidecar appends skip per-call DDL, keep a bounded busy budget and self-heal a dropped schema", async () => {
  const api = await module(), f = fixture();
  expect(api.recordRoutineExecution(f.root, routineExecution(f))).toBe(true);
  const path = join(f.root, "telemetry-delivery.sqlite");
  const steady = spyOn(Database.prototype, "exec");
  expect(api.recordRoutineDelivery(f.root, { jobId: "job", jobAttempt: 1, announcementId: "announcement", recordedAt: 20 })).toBe(true);
  const steadySql = steady.mock.calls.map(call => String(call[0])); steady.mockRestore();
  expect(steadySql.some(statement => /CREATE (TABLE|INDEX)/iu.test(statement))).toBe(false);
  const budgets = steadySql.map(statement => /busy_timeout=(\d+)/u.exec(statement)?.[1]).filter(value => value !== undefined).map(Number);
  expect(budgets).toHaveLength(1);
  expect(budgets[0]!).toBeGreaterThanOrEqual(1_000);
  // A brand new sidecar still creates its schema exactly once.
  const fresh = fixture(), freshPath = join(fresh.root, "telemetry-delivery.sqlite");
  const created = spyOn(Database.prototype, "exec");
  expect(api.recordRoutineExecution(fresh.root, routineExecution(fresh))).toBe(true);
  expect(api.recordRoutineDelivery(fresh.root, { jobId: "job", jobAttempt: 1, announcementId: "announcement", recordedAt: 20 })).toBe(true);
  const createdSql = created.mock.calls.map(call => String(call[0])); created.mockRestore();
  expect(createdSql.filter(statement => statement.includes("CREATE TABLE IF NOT EXISTS routine_executions"))).toHaveLength(1);
  // Dropping the schema behind the cache must not turn into permanent metadata loss.
  const db = new Database(freshPath); db.exec("DROP TABLE routine_executions; DROP TABLE routine_deliveries;"); db.close();
  const errors: string[] = [];
  const onError = (code: "routine_delivery_metadata_failed") => { errors.push(code); };
  expect(api.recordRoutineExecution(fresh.root, routineExecution(fresh, { allocationId: "second" }), onError)).toBe(true);
  expect(api.recordRoutineDelivery(fresh.root, { jobId: "job", jobAttempt: 1, announcementId: "announcement", recordedAt: 20 }, onError)).toBe(true);
  expect(errors).toEqual([]);
  const check = new Database(freshPath, { readonly: true });
  expect(check.query("SELECT COUNT(*) AS n FROM routine_executions").get()).toEqual({ n: 1 });
  expect(check.query("SELECT COUNT(*) AS n FROM routine_deliveries").get()).toEqual({ n: 1 });
  check.close();
});

test("the routine metadata diagnostic sink emits only the fixed code, never a path or body", async () => {
  const api = await module(), f = fixture();
  const onError = api.routineMetadataDiagnostic(f.root);
  expect(typeof onError).toBe("function");
  onError("routine_delivery_metadata_failed");
  const log = readFileSync(join(f.root, "logs", "voxloom.log"), "utf8");
  expect(log).toContain("routine_delivery_metadata_failed");
  expect(log).not.toContain(f.root);
  expect(log).not.toMatch(/PRIVATE|Bearer|sqlite|installation/iu);
  // A failing sink cannot escape into the caller: metadata never affects sends or retries.
  const codes: string[] = [];
  expect(api.recordRoutineExecution(join(f.root, "missing-root"), routineExecution(f), code => { codes.push(code); })).toBe(false);
  expect(codes).toEqual(["routine_delivery_metadata_failed"]);
});

/** Without this wiring a sidecar failure is silent in every deployment: both routine
 * metadata producers take the observer callback, and serve must pass the fixed-code sink. */
test("serve wires the fixed-code routine telemetry diagnostic into both metadata producers", async () => {
  const source = await Bun.file(join(import.meta.dir, "../src/app.ts")).text();
  expect(source).toContain('import { routineMetadataDiagnostic } from "./telemetry/delivery.ts"');
  expect(source).toContain("routineMetadataDiagnostic(paths.root)");
  const scheduler = /new AutomationScheduler\(\{[\s\S]{0,700}?\}\);/u.exec(source)?.[0] ?? "";
  const effects = /new RoutineEffects\(\{[^\n]*?\}\)/u.exec(source)?.[0] ?? "";
  expect(scheduler).toContain("onTelemetryError");
  expect(effects).toContain("onTelemetryError");
});

/** The validated realpath must be what actually gets opened: a TOCTOU swap between
 * validation and open must not redirect the connection. Verified as a unit (the returned
 * target equals the resolved real path) plus refusal/positive behavior through symlinks. */
test("sidecar writes and HTTP reads open the validated resolved target, not the original path", async () => {
  const { safeTelemetryWriteTarget, assertSafeTelemetryDatabase, recordRoutineExecution } = await module();
  const f = fixture();
  const real = realpathSync(f.root);
  const link = join(dirname(f.root), `delivery-target-link-${crypto.randomUUID()}`);
  symlinkSync(f.root, link, "dir"); cleanups.push(() => rmSync(link, { force: true }));
  // Unit: both validators return the resolved real path, not the pre-validation path.
  expect(assertSafeTelemetryDatabase(link, join(link, "telemetry.sqlite"))).toBe(join(real, "telemetry.sqlite"));
  expect(safeTelemetryWriteTarget(link, join(link, "telemetry-delivery.sqlite"))).toBe(join(real, "telemetry-delivery.sqlite"));
  // Positive case through a symlinked root: creation lands at the resolved target.
  expect(recordRoutineExecution(link, routineExecution(f))).toBe(true);
  expect(existsSync(join(real, "telemetry-delivery.sqlite"))).toBe(true);
  // An interior segment symlinked BEFORE validation is still refused, read and write.
  mkdirSync(join(f.root, "real-sub"));
  symlinkSync(join(f.root, "real-sub"), join(f.root, "linked-sub"));
  expect(() => safeTelemetryWriteTarget(f.root, join(f.root, "linked-sub", "telemetry-delivery.sqlite"))).toThrow("unsafe_source");
  expect(() => assertSafeTelemetryDatabase(f.root, join(f.root, "linked-sub", "telemetry.sqlite"))).toThrow("unsafe_source");
  // A missing interior directory is refused instead of being created.
  expect(() => safeTelemetryWriteTarget(f.root, join(f.root, "absent-sub", "telemetry-delivery.sqlite"))).toThrow("unsafe_source");
  // Both open sites consume the validated target rather than the original path.
  const httpSource = await Bun.file(join(import.meta.dir, "../src/telemetry/http.ts")).text();
  expect(httpSource).toMatch(/const target = assertSafeTelemetryDatabase\(dataRoot, path\);\s*\n\s*store = new TelemetryStore\(target/u);
  const deliverySource = await Bun.file(join(import.meta.dir, "../src/telemetry/delivery.ts")).text();
  expect(deliverySource).toMatch(/const target = safeTelemetryWriteTarget\(root, path\);/u);
  expect(deliverySource).not.toMatch(/appendRoutine\(key, path,/u);
});

/** The routine sidecar grows one row per execution/delivery forever without a retention
 * gate; it must share the telemetry retention window and per-partition minimum, and the
 * hourly gate must make steady-state writes do no delete work. */
test("routine sidecar prunes expired metadata with the shared window and per-partition minimum", async () => {
  const api = await module(), f = fixture();
  expect(api.recordRoutineExecution(f.root, routineExecution(f))).toBe(true);
  const path = join(f.root, "telemetry-delivery.sqlite");
  const now = Date.now(), old = now - 40 * 86_400_000;
  const db = new Database(path);
  db.transaction(() => {
    for (let i = 0; i < 70; i++) {
      db.query("INSERT OR IGNORE INTO routine_executions VALUES(?,?,?,?,?,?,?,?,?,?)").run("old-job", 1, `alloc-${i}`, "runtime-old", `old-run-${i}`, "corr", "agent-x", 1, "", old + i);
      db.query("INSERT OR IGNORE INTO routine_deliveries VALUES(?,?,?,?)").run("old-job", 1, `announcement-${i}`, old + i);
    }
    db.query("UPDATE routine_retention SET last_checked_at=? WHERE name='window'").run(now - 2 * 3_600_000);
  }).immediate();
  db.close();
  expect(api.recordRoutineExecution(f.root, routineExecution(f, { allocationId: "after-prune" }))).toBe(true);
  const check = new Database(path, { readonly: true });
  // The newest 64 expired rows survive per partition; the six beyond the minimum are gone.
  expect(check.query("SELECT COUNT(*) AS n FROM routine_executions WHERE runtime_identity='runtime-old'").get()).toEqual({ n: 64 });
  expect(check.query("SELECT COUNT(*) AS n FROM routine_deliveries WHERE job_id='old-job'").get()).toEqual({ n: 64 });
  // The fixture's own 1970-timestamped executions survive via the same minimum.
  expect(check.query("SELECT COUNT(*) AS n FROM routine_executions WHERE job_id='job'").get()).toEqual({ n: 2 });
  const marker = check.query("SELECT pruned_before FROM routine_retention WHERE name='window'").get() as { pruned_before: number | null };
  expect(marker.pruned_before).not.toBeNull();
  expect(marker.pruned_before!).toBeGreaterThan(old);
  check.close();
  // Within the hour the gate holds: freshly seeded expired rows see no delete work.
  const second = new Database(path);
  for (let i = 0; i < 70; i++) second.query("INSERT OR IGNORE INTO routine_executions VALUES(?,?,?,?,?,?,?,?,?,?)").run("gated-job", 1, `alloc-${i}`, "runtime-gated", `gated-run-${i}`, "corr", "agent-x", 1, "", old + i);
  second.close();
  expect(api.recordRoutineDelivery(f.root, { jobId: "job", jobAttempt: 1, announcementId: "gated-window", recordedAt: now })).toBe(true);
  const verify = new Database(path, { readonly: true });
  expect(verify.query("SELECT COUNT(*) AS n FROM routine_executions WHERE runtime_identity='runtime-gated'").get()).toEqual({ n: 70 });
  verify.close();
});

test("a pruned sidecar range surfaces as an explicit note, never silent absence", async () => {
  const { TelemetryDeliveryReader, recordRoutineExecution } = await module(), f = fixture();
  const trace = f.register({ source: "routine", correlationId: "job:allocation" }), run = f.telemetry.run(trace)!;
  expect(recordRoutineExecution(f.root, routineExecution(f))).toBe(true);
  const db = new Database(join(f.root, "telemetry-delivery.sqlite"));
  db.query("UPDATE routine_retention SET pruned_before=? WHERE name='window'").run(2);
  db.close();
  const reason = `pruned_before_${new Date(2).toISOString()}`;
  expect(new TelemetryDeliveryReader(f.root).read(run, f.telemetry).notes).toContain(reason);
  // A run registered after the pruned range gets no spurious note.
  const later = f.register({ publicRunId: "later-run", source: "routine", correlationId: "job:allocation", startedAt: 10 });
  expect(new TelemetryDeliveryReader(f.root).read(f.telemetry.run(later)!, f.telemetry).notes).not.toContain(reason);
});






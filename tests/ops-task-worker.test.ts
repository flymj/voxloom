import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { inProcess } from "@aerie/agent-core";
import { resolvePaths } from "../src/config/paths.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { RunLogStore } from "../src/runtime/run-log-store.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { OpsAdmin } from "../src/ops/ops-admin.ts";
import { OpsRunLogCapture } from "../src/ops/run-log-capture.ts";
import { TargetAdmin } from "../src/ops/target-admin.ts";
import type { RemoteSshConnection } from "../src/ops/target-credentials.ts";
import { OpsExecutionAuthority } from "../src/ops/runtime-authority.ts";
import { OpsRuntimeServices, OpsRuntimeServicesError } from "../src/ops/runtime-services.ts";
import {
  OpsTaskWorker, type OpsRuntimeRpcResponse, type OpsTaskRuntimePort, type OpsTaskWorkerOptions,
} from "../src/ops/task-worker.ts";
import type { OpsTask } from "../src/ops/ops-task-schema.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

const OPERATOR = "console:owner";
const SECRET = "s3cr3t-credential-value";
const keys = generateKeyPairSync("ed25519");
const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
function sshString(value: string | Buffer): Buffer {
  const bytes = Buffer.from(value);
  const length = Buffer.alloc(4); length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}
const publicBytes = keys.publicKey.export({ type: "spki", format: "der" }).subarray(-32);
const hostBlob = Buffer.concat([sshString("ssh-ed25519"), sshString(publicBytes)]);
const knownHosts = `lab.example.test ssh-ed25519 ${hostBlob.toString("base64")}\n`;

interface RecordedCall {
  method: string;
  params: Record<string, unknown>;
  options: inProcess.InProcessDispatchOptions | undefined;
}
interface FakeOptions {
  session?: (params: Record<string, unknown>) => OpsRuntimeRpcResponse | Promise<OpsRuntimeRpcResponse>;
  submit?: (params: Record<string, unknown>, options: inProcess.InProcessDispatchOptions | undefined) => OpsRuntimeRpcResponse | Promise<OpsRuntimeRpcResponse>;
  events?: (params: Record<string, unknown>, index: number) => OpsRuntimeRpcResponse;
  cancel?: (params: Record<string, unknown>) => OpsRuntimeRpcResponse;
}
const ok = (result: Record<string, unknown>): OpsRuntimeRpcResponse => ({ status: 200, payload: { result } });
const refused = (status: number, code: string, message: string): OpsRuntimeRpcResponse =>
  ({ status, payload: { error: { code, message } } });

/** The single stubbed boundary: it records the exact method/params/options the
 * worker handed to Runtime. Registry, grants, targets, credentials and the run
 * log archive are all real. */
function fakeRuntime(options: FakeOptions = {}) {
  const calls: RecordedCall[] = [];
  const submissions: Array<{ runId: string; clientRequestId: string; binding: inProcess.RemoteExecutionBinding }> = [];
  const eventCalls = new Map<string, number>();
  let sessions = 0;
  let runs = 0;
  const port: OpsTaskRuntimePort = {
    async dispatch(method, params = {}, dispatchOptions) {
      calls.push({ method, params, options: dispatchOptions });
      if (method === "runtime.coding.create_unbound_session") {
        if (options.session) return await options.session(params);
        sessions += 1;
        return ok({ session: { session_id: `session-${sessions}` } });
      }
      if (method === "runtime.coding.submit_run") {
        if (options.submit) return await options.submit(params, dispatchOptions);
        runs += 1;
        const runId = `run-${runs}`;
        submissions.push({ runId, clientRequestId: String(params.client_request_id),
          binding: dispatchOptions!.remoteExecutionBinding! });
        return ok({ receipt: { run_id: runId }, run: { run_id: runId, session_id: String(params.session_id) } });
      }
      if (method === "runtime.coding.run_events") {
        const runId = String(params.run_id);
        const index = eventCalls.get(runId) ?? 0;
        eventCalls.set(runId, index + 1);
        return options.events ? options.events(params, index) : ok({ events: [], has_more: false, run_status: "running" });
      }
      if (method === "runtime.coding.cancel_run") return options.cancel ? options.cancel(params) : ok({});
      return ok({});
    },
  };
  return {
    port, calls, submissions,
    count: (method: string): number => calls.filter((call) => call.method === method).length,
    of: (method: string): RecordedCall[] => calls.filter((call) => call.method === method),
    bindingForRun: (runId: string): inProcess.RemoteExecutionBinding =>
      submissions.find((submission) => submission.runId === runId)!.binding,
  };
}
type Fake = ReturnType<typeof fakeRuntime>;

function fixture() {
  // The log archive walks every path component and refuses symlinks; on macOS
  // tmpdir itself is one, so resolve it exactly like the archive's own tests.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-ops-worker-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root, {});
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const credentials = CredentialStore.open(paths.credentialsFile);
  let time = 1_800_000_000_000;
  const now = (): number => time;
  const admin = new OpsAdmin({ registry, credentials, operatorId: OPERATOR, now });
  const targetAdmin = new TargetAdmin({ registry: registry.executionTargets(), credentials, paths });
  const agent = registry.createAgent({ displayName: "Ops", modelId: "fixture:model", capabilityPacks: ["assistant", "exec"] });
  const board = admin.boards.createBoard({ displayName: "Ops board" });
  const slot = admin.boards.bindAgent({ boardId: board.boardId, agentId: agent.agentId, expectedRevision: null });
  targetAdmin.create({ targetId: "host-a", displayName: "Lab host", transport: "ssh", host: "lab.example.test",
    user: "reader", defaultCwd: "/srv/app", enforcement: "supervised", pathScopes: ["/srv/app"], privateKey, knownHosts });
  registry.executionTargets().bind({ agentId: agent.agentId, targetId: "host-a" });

  const services = new OpsRuntimeServices({ knownSecrets: (): readonly string[] => [SECRET] });
  const logStore = new RunLogStore({ accountDataRoot: root, knownSecrets: [SECRET] });
  const logRefs = new Map<string, string>();

  const admit = (clientRequestId: string, patch: Record<string, unknown> = {}): OpsTask =>
    admin.admit({ boardId: board.boardId, agentId: agent.agentId, expectedBindingEpoch: slot.bindingEpoch,
      expectedAgentRevision: agent.revision, clientRequestId, prompt: "Inspect the service",
      targets: [{ targetId: "host-a", configVersion: 1 }], grant: { mode: "full_control" as const, durationMs: 600_000 },
      ...patch }).task;
  const task = (taskId: string): OpsTask => registry.opsTasks(now).get(taskId)!;
  const history = (taskId: string): string[] =>
    admin.detail({ boardId: board.boardId, taskId }).events.items.map((item) => item.kind);
  const authority = (): OpsExecutionAuthority => new OpsExecutionAuthority({ registry, operatorId: OPERATOR, now });
  const logRefFor = (runId: string): string => {
    let ref = logRefs.get(runId);
    if (ref === undefined) { ref = `remote-exec-log:${randomUUID()}`; logRefs.set(runId, ref); }
    return ref;
  };
  /** Drive the host log port exactly as Runtime's remote-exec backend does. */
  const driveRemoteCall = (runId: string, targetId: string, output: string[]): void => {
    const call = { run_id: runId, canonical_call_id: `call-${runId}`, attempt_id: `attempt-${runId}`, target_id: targetId };
    const writer = services.log.open(call, logRefFor(runId));
    writer.append({ ...call, sequence: 1, kind: "prepared" });
    writer.append({ ...call, sequence: 2, kind: "spawned" });
    let sequence = 3;
    for (const chunk of output) writer.append({ ...call, sequence: sequence++, kind: "stdout", bytes: new TextEncoder().encode(chunk) });
    writer.append({ ...call, sequence: sequence++, kind: "exit", exit_code: 0 });
    writer.append({ ...call, sequence: sequence++, kind: "terminal", outcome: "completed" });
  };
  const archiveText = (taskId: string, runId: string): string => {
    const scope = task(taskId).scope;
    return [...logStore.export({ provider: scope.provider, installationId: scope.installationId,
      bindingEpoch: scope.bindingEpoch, agentId: scope.agentId, taskId, runId }).events]
      .map((event) => event.content).join("");
  };
  const worker = (fake: Fake, overrides: Partial<OpsTaskWorkerOptions> = {}): OpsTaskWorker =>
    new OpsTaskWorker({ registry, credentials, paths, operatorId: OPERATOR, dispatch: fake.port, services, logStore, now,
      sleep: async () => {}, pollIntervalMs: 1, maxEventTurns: 12, submissionTimeoutMs: 500, ...overrides });
  const event = (sequence: number, type: string, data: Record<string, unknown> = {}, at = time): Record<string, unknown> =>
    ({ sequence, type, data, occurred_at: at / 1000, run_id: "run" });
  const page = (events: Record<string, unknown>[], runStatus = "running", hasMore = false): OpsRuntimeRpcResponse =>
    ok({ events, has_more: hasMore, run_status: runStatus });
  return { root, paths, registry, credentials, admin, agent, board, slot, services, logStore, logRefFor,
    driveRemoteCall, archiveText, admit, task, history, authority, worker, event, page, now };
}

async function until(predicate: () => boolean, label = "condition"): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => { setTimeout(resolve, 1); });
  }
}
const code = (error: unknown): string => (error as OpsRuntimeServicesError).message;

test("an accepted board task runs: queued -> running -> completed with a published result and a complete log", async () => {
  const f = fixture();
  const admitted = f.admit("request-happy");
  // The binding is minted from durable facts before any dispatch exists.
  const expectedBinding = f.authority().bindingForTask(admitted.taskId);
  const observed: { authority?: unknown; connection?: unknown } = {};
  const fake = fakeRuntime({
    events: (params, index) => {
      const runId = String(params.run_id);
      if (index === 0) {
        // While the run is live, Runtime's data plane calls back through the host
        // facade; both ports must route to THIS task's own readers.
        const binding = fake.bindingForRun(runId);
        const facts = f.services.resolveAuthority(binding, "host-a");
        observed.authority = facts === null ? null : JSON.parse(JSON.stringify(facts));
        observed.connection = f.services.resolveConnection(binding, "host-a");
        f.driveRemoteCall(runId, "host-a", ["service ", "healthy"]);
        return f.page([f.event(1, "run.started", {}, f.now())], "running", true);
      }
      return f.page([f.event(2, "run.completed", { final_answer: "The service is healthy" }, f.now() + 1_000)], "completed");
    },
  });
  const reports = await f.worker(fake).tick();

  expect(reports).toHaveLength(1);
  const report = reports[0]!;
  expect(report).toMatchObject({ taskId: admitted.taskId, outcome: "settled", taskStatus: "completed",
    runId: "run-1", sessionId: "session-1", reason: null, resumed: false });
  expect(report.submissionId).toMatch(/^ops-task:[0-9a-f-]{36}$/u);

  const finished = f.task(admitted.taskId);
  expect(finished).toMatchObject({ status: "completed", runId: "run-1", sessionId: "session-1",
    runtimeSource: "runtime", terminalOrigin: { kind: "runtime", source: "runtime" } });
  expect(finished.dispatch).toMatchObject({ state: "bound", submissionId: report.submissionId });
  expect(finished.result).toMatchObject({ summary: "The service is healthy", quality: "unverified", limitations: [] });
  expect(finished.logCapture).toEqual({ state: "complete",
    references: [{ scope: finished.scope, kind: "log", id: f.logRefFor("run-1") }] });
  expect(finished.terminalEvidence).toEqual(finished.logCapture.references);
  expect(finished.terminalAt).toBe(f.now() + 1_000);
  expect(f.archiveText(admitted.taskId, "run-1")).toContain("service healthy");
  expect(f.history(admitted.taskId)).toEqual(["admitted", "grant_attached", "dispatch_reserved", "run_attached",
    "running", "result", "terminal", "logs"]);

  // Integration proof: exact call order, the trusted per-call binding, and the
  // reserved submission ID reused as Runtime's idempotency key.
  expect(fake.calls.map((call) => call.method)).toEqual(["runtime.coding.create_unbound_session",
    "runtime.coding.submit_run", "runtime.coding.run_events", "runtime.coding.run_events"]);
  expect(fake.of("runtime.coding.create_unbound_session")[0]!.params).toMatchObject({
    contract_version: "flyclaw.coding.v3", default_model_id: "fixture:model", requested_capabilities: ["read", "write"] });
  const submit = fake.of("runtime.coding.submit_run")[0]!;
  expect(submit.options!.remoteExecutionBinding).toEqual(expectedBinding);
  expect(submit.params).toMatchObject({ session_id: "session-1", message: "Inspect the service",
    model_id: "fixture:model", client_request_id: report.submissionId, host_id: "voxloom",
    requested_mode: "build", access_mode: "controlled_write" });
  expect(submit.params).not.toHaveProperty("remoteExecutionBinding");
  expect(submit.params).not.toHaveProperty("remote_execution_binding");

  // The facade routed authority and credentials for the live task only.
  expect(observed.authority).toMatchObject({ task: { taskId: admitted.taskId, active: true },
    grant: { grantId: finished.grantId }, target: { targetId: "host-a", configVersion: 1 } });
  expect(JSON.stringify(observed.authority)).not.toContain(SECRET);
  const connection = observed.connection as Record<string, unknown>;
  expect(connection).toMatchObject({ targetId: "host-a", configVersion: 1, host: "lab.example.test", user: "reader",
    knownHostsVerified: true, hostKeyPolicy: "strict" });
  expect(String(connection.identityFile).startsWith(f.root)).toBe(true);
  // Neither the secret nor a private credential path becomes a task fact.
  expect(JSON.stringify(finished)).not.toContain(SECRET);
  expect(JSON.stringify(finished)).not.toContain(String(connection.identityFile));
  expect(f.services.activeTaskIds()).toEqual([]);
});

test("a queued task without a usable grant stays queued and never reaches Runtime", async () => {
  const f = fixture();
  const ungranted = f.admit("request-ungranted", { targets: [], grant: undefined });
  expect(ungranted).toMatchObject({ status: "queued", grantId: null, dispatch: null });
  const revoked = f.admit("request-revoked");
  const grant = f.admin.detail({ boardId: f.board.boardId, taskId: revoked.taskId }).grants[0]!;
  f.admin.revokeGrant({ boardId: f.board.boardId, taskId: revoked.taskId, expectedRevision: f.task(revoked.taskId).revision,
    grantId: grant.grantId, expectedGrantRevision: grant.revision, mode: "revoke_only" });

  const fake = fakeRuntime();
  const worker = f.worker(fake);
  // A revoked grant is still attached, so the task is discovered and refused; a
  // task with no grant at all is never a dispatch candidate.
  const reports = await worker.tick();
  expect(reports).toHaveLength(1);
  expect(reports[0]!).toMatchObject({ taskId: revoked.taskId, outcome: "skipped", reason: "grant_unavailable",
    taskStatus: "queued", submissionId: null, runId: null });
  expect(await worker.dispatchTask(ungranted.taskId)).toMatchObject({ taskId: ungranted.taskId, outcome: "skipped",
    reason: "grant_missing", taskStatus: "queued", submissionId: null, runId: null });
  expect(fake.calls).toEqual([]);
  for (const taskId of [ungranted.taskId, revoked.taskId]) {
    expect(f.task(taskId)).toMatchObject({ status: "queued", dispatch: null, runId: null, sessionId: null, terminalAt: null });
  }
  expect(f.services.activeTaskIds()).toEqual([]);
});

test("a definitive refusal after reservation fails the task with a fenced reservation and no run binding", async () => {
  const f = fixture();
  const admitted = f.admit("request-rejected");
  const fake = fakeRuntime({
    submit: () => refused(400, "remote_execution_unavailable", `Task remote execution is unavailable (${SECRET})`),
  });
  const report = await f.worker(fake).dispatchTask(admitted.taskId);
  const submissionId = report.submissionId!;

  expect(report).toMatchObject({ outcome: "rejected_before_acceptance", taskStatus: "failed", runId: null,
    // The session was really created before the refusal; no run was ever bound.
    sessionId: "session-1", reason: "runtime.coding.submit_run:remote_execution_unavailable" });
  const failed = f.task(admitted.taskId);
  expect(failed).toMatchObject({ status: "failed", runId: null, sessionId: null, runtimeSource: null,
    terminalAt: f.now() });
  expect(failed.dispatch).toMatchObject({ state: "closed", source: "runtime", submissionId });
  expect(failed.dispatch!.settlement).toMatchObject({ kind: "rejected_before_acceptance",
    sourceEventId: `ops-reject:${submissionId}`, fenceId: submissionId, eventAt: f.now(),
    error: { code: "remote_execution_unavailable" } });
  expect(failed.dispatch!.settlement!.references).toEqual([
    { scope: failed.scope, kind: "reference", id: `ops-submission:${submissionId}` }]);
  expect(failed.terminalOrigin).toEqual({ kind: "unaccepted_dispatch", source: "runtime",
    eventId: `ops-reject:${submissionId}`, submissionId, fenceId: submissionId });
  // The refusal message is redacted before it becomes a durable fact.
  expect(failed.error!.message).toContain("[REDACTED]");
  expect(failed.error!.message).not.toContain(SECRET);
  expect(f.history(admitted.taskId)).toEqual(["admitted", "grant_attached", "dispatch_reserved", "dispatch_unaccepted"]);
  expect(fake.count("runtime.coding.run_events")).toBe(0);
  expect(f.services.activeTaskIds()).toEqual([]);

  // One attempt per reservation: a later pass reports the terminal task and
  // never submits again.
  expect(await f.worker(fake).dispatchTask(admitted.taskId))
    .toMatchObject({ outcome: "skipped", reason: "terminal", taskStatus: "failed" });
  expect(fake.count("runtime.coding.submit_run")).toBe(1);
});

test("a submission timeout keeps the reservation, invents nothing and is never retried", async () => {
  const f = fixture();
  const admitted = f.admit("request-timeout");
  const fake = fakeRuntime({ submit: () => new Promise<OpsRuntimeRpcResponse>(() => {}) });
  const worker = f.worker(fake, { submissionTimeoutMs: 5 });
  const report = await worker.dispatchTask(admitted.taskId);

  expect(report).toMatchObject({ outcome: "reservation_kept", reason: "submission_timeout", taskStatus: "queued",
    runId: null, sessionId: "session-1" });
  const reserved = f.task(admitted.taskId);
  expect(reserved).toMatchObject({ status: "queued", runId: null, sessionId: null, runtimeSource: null,
    terminalAt: null, error: null });
  expect(reserved.dispatch).toMatchObject({ state: "reserved", submissionId: report.submissionId, settlement: null });
  expect(f.history(admitted.taskId)).toEqual(["admitted", "grant_attached", "dispatch_reserved"]);
  expect(f.services.activeTaskIds()).toEqual([]);

  // A timeout is not evidence, so nothing is settled; and the reservation is
  // single-use, so nothing is re-submitted either.
  expect(await worker.dispatchTask(admitted.taskId)).toMatchObject({ outcome: "reservation_kept",
    reason: "reserved_without_run", submissionId: report.submissionId, taskStatus: "queued" });
  expect(fake.count("runtime.coding.submit_run")).toBe(1);
  expect(fake.count("runtime.coding.create_unbound_session")).toBe(1);
  expect(f.task(admitted.taskId)).toMatchObject({ status: "queued", dispatch: { state: "reserved" } });
});

test("a reservation that never reached submit_run settles as a factual failure, not a zombie", async () => {
  const f = fixture();
  const admitted = f.admit("request-session-hang");
  const fake = fakeRuntime({ session: () => new Promise<OpsRuntimeRpcResponse>(() => {}) });
  const worker = f.worker(fake, { submissionTimeoutMs: 5 });
  const report = await worker.dispatchTask(admitted.taskId);

  // No run was ever offered to Runtime, so "failed" is a fact this host owns:
  // the reservation is single-use and can never dispatch again.
  expect(report).toMatchObject({ outcome: "never_offered", taskStatus: "failed", reason: "session_timeout" });
  const settled = f.task(admitted.taskId);
  expect(settled).toMatchObject({ status: "failed", runId: null, sessionId: null, terminalAt: f.now() });
  expect(settled.dispatch).toMatchObject({ state: "closed", settlement: { kind: "execution_never_offered" } });
  expect(settled.error!.code).toBe("session_timeout");
  expect(settled.terminalEvidence).toEqual([{ scope: settled.scope, kind: "reference",
    id: `ops-submission:${report.submissionId}` }]);
  expect(fake.count("runtime.coding.submit_run")).toBe(0);
  expect(f.history(admitted.taskId)).toEqual(["admitted", "grant_attached", "dispatch_reserved", "dispatch_unaccepted"]);

  // A terminal gives the operator a real exit instead of a permanent zombie.
  expect(f.admin.detail({ boardId: f.board.boardId, taskId: admitted.taskId }).actions)
    .toMatchObject({ cancel: false, retry: true });
  expect(await worker.dispatchTask(admitted.taskId))
    .toMatchObject({ outcome: "skipped", reason: "terminal", taskStatus: "failed" });
  expect(fake.count("runtime.coding.submit_run")).toBe(0);
});

test("a pre-dispatch binding failure settles as a factual failure instead of reserving forever", async () => {
  const f = fixture();
  const admitted = f.admit("request-binding-unavailable");
  // Disabling the agent removes the authority's ability to bind a task context,
  // which is the hardest case: no Runtime call is ever made, so no late
  // acceptance can ever bind a run and the reservation has no natural exit.
  f.registry.setAgentEnabled(f.agent.agentId, false, f.agent.revision);
  const fake = fakeRuntime();

  const report = await f.worker(fake).dispatchTask(admitted.taskId);
  expect(report).toMatchObject({ outcome: "never_offered", taskStatus: "failed", reason: "binding_unavailable" });
  const settled = f.task(admitted.taskId);
  expect(settled).toMatchObject({ status: "failed", runId: null, terminalAt: f.now() });
  expect(settled.dispatch).toMatchObject({ state: "closed", settlement: { kind: "execution_never_offered" } });
  expect(settled.error!.code).toBe("binding_unavailable");
  expect(fake.calls).toEqual([]);
  expect(f.history(admitted.taskId)).toEqual(["admitted", "grant_attached", "dispatch_reserved", "dispatch_unaccepted"]);
  // The operator gets a real exit instead of a permanent zombie.
  expect(f.admin.detail({ boardId: f.board.boardId, taskId: admitted.taskId }).actions)
    .toMatchObject({ cancel: false, retry: true });
  expect(await f.worker(fake).dispatchTask(admitted.taskId))
    .toMatchObject({ outcome: "skipped", reason: "terminal", taskStatus: "failed" });
});

test("an owner cancel of an unconfirmed submission records unknown_outcome and never re-submits", async () => {
  const f = fixture();
  const admitted = f.admit("request-cancel-unconfirmed");
  let release: ((response: OpsRuntimeRpcResponse) => void) | undefined;
  // A submission that stays in flight: it can still be accepted later, so an
  // owner cancel must not end the reservation while the grace window is open.
  const fake = fakeRuntime({ submit: () => new Promise<OpsRuntimeRpcResponse>((resolve) => { release = resolve; }) });
  const worker = f.worker(fake, { submissionTimeoutMs: 5 });
  expect(await worker.dispatchTask(admitted.taskId))
    .toMatchObject({ outcome: "reservation_kept", reason: "submission_timeout", taskStatus: "queued" });
  f.admin.cancel({ boardId: f.board.boardId, taskId: admitted.taskId, expectedRevision: f.task(admitted.taskId).revision });
  expect(await worker.dispatchTask(admitted.taskId))
    .toMatchObject({ outcome: "reservation_kept", reason: "reserved_without_run", taskStatus: "cancelling" });
  expect(f.task(admitted.taskId).status).toBe("cancelling");
  // Once the raw dispatch settles, no run can still be bound by it.
  release!(refused(500, "gone", "no longer accepted"));
  await new Promise((resolve) => { setTimeout(resolve, 0); });
  expect(await worker.dispatchTask(admitted.taskId))
    .toMatchObject({ outcome: "unconfirmed_execution", taskStatus: "unknown_outcome" });
  expect(f.task(admitted.taskId).status).toBe("unknown_outcome");
  expect(fake.count("runtime.coding.submit_run")).toBe(1);
});

test("past the grace window an owner cancel ends an unconfirmed submission as unknown_outcome", async () => {
  const f = fixture();
  const admitted = f.admit("request-cancel-unconfirmed-grace");
  const fake = fakeRuntime({ submit: () => new Promise<OpsRuntimeRpcResponse>(() => {}) });
  const worker = f.worker(fake, { submissionTimeoutMs: 5, unconfirmedSettleGraceMs: 0 });
  const first = await worker.dispatchTask(admitted.taskId);
  expect(first).toMatchObject({ outcome: "reservation_kept", reason: "submission_timeout", taskStatus: "queued" });

  // Without an owner decision a timeout is still not evidence: nothing settles.
  expect(await worker.dispatchTask(admitted.taskId))
    .toMatchObject({ outcome: "reservation_kept", reason: "reserved_without_run" });
  expect(f.task(admitted.taskId).status).toBe("queued");

  f.admin.cancel({ boardId: f.board.boardId, taskId: admitted.taskId, expectedRevision: f.task(admitted.taskId).revision });
  expect(f.task(admitted.taskId).status).toBe("cancelling");
  const report = await worker.dispatchTask(admitted.taskId);

  // The submission may have been accepted, so the only truthful terminal is
  // unknown_outcome: never "cancelled", which would deny a possible execution.
  expect(report).toMatchObject({ outcome: "unconfirmed_execution", taskStatus: "unknown_outcome" });
  const settled = f.task(admitted.taskId);
  expect(settled).toMatchObject({ status: "unknown_outcome", runId: null, terminalAt: f.now(), error: null });
  expect(settled.dispatch).toMatchObject({ state: "closed", settlement: { kind: "unconfirmed_execution" } });
  expect(settled.terminalEvidence).toEqual([{ scope: settled.scope, kind: "reference",
    id: `ops-submission:${report.submissionId}` }]);
  expect(settled.cancellationRequestedAt).not.toBeNull();
  expect(fake.count("runtime.coding.submit_run")).toBe(1);
  expect(await worker.dispatchTask(admitted.taskId))
    .toMatchObject({ outcome: "skipped", reason: "terminal", taskStatus: "unknown_outcome" });
  expect(fake.count("runtime.coding.submit_run")).toBe(1);
  expect(f.admin.detail({ boardId: f.board.boardId, taskId: admitted.taskId }).actions)
    .toMatchObject({ cancel: false, retry: true });
});

test("cancellation before dispatch is settled locally without a Runtime call", async () => {
  const f = fixture();
  const admitted = f.admit("request-cancel-queued");
  const cancelled = f.admin.cancel({ boardId: f.board.boardId, taskId: admitted.taskId, expectedRevision: admitted.revision });
  expect(cancelled).toMatchObject({ status: "cancelled", dispatch: null, runId: null,
    terminalOrigin: { kind: "never_dispatched" } });

  const fake = fakeRuntime();
  const worker = f.worker(fake);
  expect(await worker.dispatchTask(admitted.taskId))
    .toMatchObject({ outcome: "skipped", reason: "terminal", taskStatus: "cancelled" });
  expect(await worker.tick()).toEqual([]);
  expect(fake.calls).toEqual([]);
  expect(f.task(admitted.taskId)).toMatchObject({ status: "cancelled", dispatch: null, runId: null, result: null });
});

test("cancellation during a run stays cancelling until Runtime's authoritative terminal", async () => {
  const f = fixture();
  const admitted = f.admit("request-cancel-running");
  const statuses: string[] = [];
  const fake = fakeRuntime({
    events: (_params, index) => {
      if (index === 0) return f.page([f.event(1, "run.started", {}, f.now())], "running");
      if (index === 1) {
        statuses.push(f.task(admitted.taskId).status);
        f.admin.cancel({ boardId: f.board.boardId, taskId: admitted.taskId, expectedRevision: f.task(admitted.taskId).revision });
        statuses.push(f.task(admitted.taskId).status);
        return f.page([], "cancelling");
      }
      statuses.push(f.task(admitted.taskId).status);
      return f.page([f.event(2, "run.cancelled", {}, f.now() + 2_000)], "cancelled");
    },
  });
  const report = await f.worker(fake).dispatchTask(admitted.taskId);

  expect(statuses).toEqual(["running", "cancelling", "cancelling"]);
  expect(report).toMatchObject({ outcome: "settled", taskStatus: "cancelled", runId: "run-1" });
  const cancelled = f.task(admitted.taskId);
  expect(cancelled).toMatchObject({ status: "cancelled", terminalAt: f.now() + 2_000,
    terminalOrigin: { kind: "runtime", source: "runtime" }, error: null });
  expect(cancelled.cancellationRequestedAt).not.toBeNull();
  expect(cancelled.dispatch).toMatchObject({ state: "bound", closedAt: null, settlement: null });
  expect(cancelled.terminalEvidence).toEqual([{ scope: cancelled.scope, kind: "reference",
    id: `ops-submission:${report.submissionId}` }]);
  const cancels = fake.of("runtime.coding.cancel_run");
  expect(cancels).toHaveLength(1);
  expect(cancels[0]!.params).toEqual({ run_id: "run-1", _runtime_request_id: `ops-cancel:${report.submissionId}` });
  expect(f.services.activeTaskIds()).toEqual([]);
});

test("unknown_outcome stays unknown, terminal and non-retryable", async () => {
  const f = fixture();
  const admitted = f.admit("request-unknown");
  const fake = fakeRuntime({
    events: (_params, index) => index === 0
      ? f.page([f.event(1, "run.started", {}, f.now()),
        f.event(2, "run.suspended", { status: "reconciliation_required", outcome: "unknown_outcome" }, f.now() + 1_000)], "suspended")
      : f.page([], "suspended"),
  });
  const worker = f.worker(fake);
  const report = await worker.dispatchTask(admitted.taskId);

  expect(report).toMatchObject({ outcome: "settled", taskStatus: "unknown_outcome", runId: "run-1" });
  const unknown = f.task(admitted.taskId);
  expect(unknown).toMatchObject({ status: "unknown_outcome", result: null, terminalAt: f.now() + 1_000,
    terminalOrigin: { kind: "runtime", source: "runtime" }, error: { code: "runtime_unknown_outcome" } });
  expect(unknown.dispatch).toMatchObject({ state: "bound", settlement: null });
  expect(unknown.logCapture.state).toBe("partial");
  // Never retried, never relabelled: the same worker finds nothing to do.
  expect(await worker.tick()).toEqual([]);
  expect(fake.count("runtime.coding.submit_run")).toBe(1);
  expect(fake.count("runtime.coding.cancel_run")).toBe(0);
  expect(f.task(admitted.taskId).status).toBe("unknown_outcome");
});

test("two concurrent tasks keep separate log captures and never cross-route ports", async () => {
  const f = fixture();
  f.admit("request-concurrent-a");
  f.admit("request-concurrent-b");
  const crossChecks: Array<{ runId: string; check: string; value: unknown }> = [];
  const fake = fakeRuntime({
    events: (params, index) => {
      const runId = String(params.run_id);
      if (index !== 0) return f.page([f.event(2, "run.completed", { final_answer: `answer-${runId}` }, f.now() + 1_000)], "completed");
      f.driveRemoteCall(runId, "host-a", [`output-${runId}`]);
      const binding = fake.bindingForRun(runId);
      const record = (check: string, value: unknown): void => { crossChecks.push({ runId, check, value }); };
      record("own_authority", f.services.resolveAuthority(binding, "host-a") === null ? "null" : "facts");
      record("unknown_task_authority", f.services.resolveAuthority({ ...binding, task_id: "task-unknown" }, "host-a"));
      record("unknown_run_log", (() => {
        try { f.services.log.open({ run_id: "run-does-not-exist", canonical_call_id: "call-x", attempt_id: "attempt-x",
          target_id: "host-a" }, f.logRefFor("run-does-not-exist")); return "opened"; }
        catch (error) { return code(error); }
      })());
      record("unadmitted_target", (() => {
        try { f.services.resolveConnection(binding, "host-not-admitted"); return "resolved"; }
        catch (error) { return code(error); }
      })());
      return f.page([f.event(1, "run.started", {}, f.now())], "running", true);
    },
  });
  const reports = await f.worker(fake, { concurrency: 2 }).tick();

  expect(reports).toHaveLength(2);
  expect(reports.every((report) => report.outcome === "settled" && report.taskStatus === "completed")).toBe(true);
  expect(new Set(reports.map((report) => report.runId)).size).toBe(2);
  expect(new Set(reports.map((report) => report.submissionId)).size).toBe(2);
  expect(crossChecks).toHaveLength(8);
  for (const check of crossChecks) {
    if (check.check === "own_authority") expect(check.value).toBe("facts");
    if (check.check === "unknown_task_authority") expect(check.value).toBeNull();
    if (check.check === "unknown_run_log") expect(check.value).toBe("ops_runtime_services:run_context_unavailable");
    if (check.check === "unadmitted_target") expect(check.value).toBe("ops_runtime_services:target_not_admitted");
  }
  for (const report of reports) {
    const finished = f.task(report.taskId);
    const other = reports.find((item) => item.taskId !== report.taskId)!;
    expect(finished).toMatchObject({ status: "completed", runId: report.runId, sessionId: report.sessionId });
    expect(finished.result!.summary).toBe(`answer-${report.runId}`);
    expect(finished.logCapture).toEqual({ state: "complete",
      references: [{ scope: finished.scope, kind: "log", id: f.logRefFor(report.runId!) }] });
    const text = f.archiveText(report.taskId, report.runId!);
    expect(text).toContain(`output-${report.runId}`);
    expect(text).not.toContain(`output-${other.runId}`);
  }
  expect(f.services.activeTaskIds()).toEqual([]);
});

test("the facade routes every port by task identity and releases one task without touching another", () => {
  const f = fixture();
  const first = f.admit("request-facade-a");
  const second = f.admit("request-facade-b");
  const authorityA = f.authority();
  const authorityB = f.authority();
  const bindingA = authorityA.bindingForTask(first.taskId);
  const bindingB = authorityB.bindingForTask(second.taskId);
  const routed: string[] = [];
  const connection = (label: string) => (targetId: string, configVersion: number): RemoteSshConnection => {
    routed.push(`${label}:${targetId}:${configVersion}`);
    return { targetId, configVersion, host: "lab.example.test", user: "reader", port: 22,
      identityFile: join(f.root, `${label}-identity`), knownHostsFile: join(f.root, `${label}-known-hosts`),
      knownHostsVerified: true, hostKeyPolicy: "strict", defaultCwd: "/srv/app",
      limits: { timeoutMs: 1_000, maxOutputBytes: 1_024 } };
  };
  f.services.register({ taskId: first.taskId, authority: authorityA, resolveConnection: connection("a") });
  f.services.register({ taskId: second.taskId, authority: authorityB, resolveConnection: connection("b") });
  expect(() => f.services.register({ taskId: first.taskId, authority: authorityA, resolveConnection: connection("a2") }))
    .toThrow("ops_runtime_services:task_context_conflict");

  // Authority is routed by binding.task_id, so each task reads only its own facts.
  expect(f.services.resolveAuthority(bindingA, "host-a")).not.toBeNull();
  expect(f.services.resolveAuthority(bindingB, "host-a")).not.toBeNull();
  expect(f.services.resolveAuthority({ ...bindingA, task_id: second.taskId }, "host-a")).toBeNull();
  expect(f.services.resolveAuthority({ ...bindingA, task_id: "task-unknown" }, "host-a")).toBeNull();
  // Credentials are routed by binding.task_id and pinned to the admitted version.
  expect(f.services.resolveConnection(bindingA, "host-a")).toMatchObject({ targetId: "host-a", configVersion: 1 });
  expect(f.services.resolveConnection(bindingB, "host-a")).toMatchObject({ targetId: "host-a", configVersion: 1 });
  expect(routed).toEqual(["a:host-a:1", "b:host-a:1"]);
  expect(() => f.services.resolveConnection({ ...bindingA, task_id: "task-unknown" }, "host-a"))
    .toThrow("ops_runtime_services:task_context_unavailable");
  expect(() => f.services.resolveConnection(bindingA, "host-not-admitted"))
    .toThrow("ops_runtime_services:target_not_admitted");
  // A live task_id is not authority: a binding the task's own records do not
  // confirm gets no credential material, even though the context is registered.
  expect(() => f.services.resolveConnection({ ...bindingA, grant_revision: 99 }, "host-a"))
    .toThrow("ops_runtime_services:task_context_unavailable");
  expect(routed).toEqual(["a:host-a:1", "b:host-a:1"]);

  // The log port is routed by the RUN identity and only after the run is bound.
  const call = { run_id: "run-a", canonical_call_id: "call-a", attempt_id: "attempt-a", target_id: "host-a" };
  expect(() => f.services.log.open(call, f.logRefFor("run-a"))).toThrow("ops_runtime_services:run_context_unavailable");
  const captureA = new OpsRunLogCapture({ store: f.logStore, identity: { provider: "board",
    installationId: first.scope.installationId, bindingEpoch: first.scope.bindingEpoch, agentId: first.scope.agentId,
    taskId: first.taskId, runId: "run-a" }, targetIds: ["host-a"], now: f.now });
  f.services.attachRun(first.taskId, { runId: "run-a", capture: captureA });
  f.services.log.open(call, f.logRefFor("run-a"))
    .append({ ...call, sequence: 1, kind: "terminal", outcome: "completed" });
  expect(captureA.finish().status).toBe("complete");
  expect(captureA.references()).toEqual([f.logRefFor("run-a")]);
  expect(() => f.services.attachRun(first.taskId, { runId: "run-other", capture: captureA }))
    .toThrow("ops_runtime_services:run_binding_conflict");

  expect(f.services.unregister(first.taskId)).toBe(true);
  expect(f.services.unregister(first.taskId)).toBe(false);
  expect(f.services.resolveAuthority(bindingA, "host-a")).toBeNull();
  expect(() => f.services.resolveConnection(bindingA, "host-a")).toThrow("ops_runtime_services:task_context_unavailable");
  expect(() => f.services.log.open(call, f.logRefFor("run-a"))).toThrow("ops_runtime_services:run_context_unavailable");
  // The concurrently registered task is untouched by the other task's release.
  expect(f.services.activeTaskIds()).toEqual([second.taskId]);
  expect(f.services.resolveAuthority(bindingB, "host-a")).not.toBeNull();
  expect(f.services.resolveConnection(bindingB, "host-a")).toMatchObject({ targetId: "host-a" });

  // Redaction is global rather than task-scoped.
  const redacted = f.services.redact(`token ${SECRET} leaked`);
  expect(redacted).not.toContain(SECRET);
  expect(redacted).toContain("[REDACTED]");
});

test("disposing mid-flight keeps every durable fact and fabricates no terminal", async () => {
  const f = fixture();
  const admitted = f.admit("request-dispose");
  let release: (() => void) | null = null;
  const fake = fakeRuntime({
    events: (_params, index) => index === 0
      ? f.page([f.event(1, "run.started", {}, f.now())], "running")
      : f.page([], "running"),
  });
  const worker = f.worker(fake, { sleep: () => new Promise<void>((resolve) => { release = resolve; }) });
  const inFlight = worker.dispatchTask(admitted.taskId);
  await until(() => fake.count("runtime.coding.run_events") >= 1, "first run event poll");
  expect(worker.inFlightTaskIds()).toEqual([admitted.taskId]);
  // A concurrent caller is refused instead of opening a second attempt.
  expect(await worker.dispatchTask(admitted.taskId)).toMatchObject({ outcome: "skipped", reason: "already_in_flight" });
  expect(f.services.isRegistered(admitted.taskId)).toBe(true);

  const stopping = worker.stop();
  release!();
  const report = await inFlight;
  await stopping;

  expect(report).toMatchObject({ outcome: "incomplete", reason: "worker_stopped", taskStatus: "running",
    runId: "run-1", sessionId: "session-1" });
  const interrupted = f.task(admitted.taskId);
  expect(interrupted).toMatchObject({ status: "running", runId: "run-1", sessionId: "session-1", result: null,
    terminalAt: null, terminalOrigin: null, error: null });
  expect(interrupted.dispatch).toMatchObject({ state: "bound", submissionId: report.submissionId, settlement: null });
  // The unsealed capture is recorded as the partial fact it is.
  expect(interrupted.logCapture.state).toBe("partial");
  expect(f.services.activeTaskIds()).toEqual([]);
  expect(worker.stopped).toBe(true);
  expect(worker.inFlightTaskIds()).toEqual([]);
  expect(await worker.tick()).toEqual([]);
  expect(fake.count("runtime.coding.submit_run")).toBe(1);

  // The interrupted dispatch is recovered from durable state: the bound run is
  // resumed, never re-submitted, and the earlier partial capture fact survives.
  const resumed = f.worker(fakeRuntime({
    events: (_params, index) => index === 0
      ? f.page([f.event(1, "run.started", {}, f.now()),
        f.event(2, "run.completed", { final_answer: "done" }, f.now() + 1_000)], "completed")
      : f.page([], "completed"),
  }));
  const recovery = await resumed.dispatchTask(admitted.taskId);
  expect(recovery).toMatchObject({ outcome: "settled", taskStatus: "completed", resumed: true, runId: "run-1",
    sessionId: "session-1", submissionId: report.submissionId });
  expect(f.task(admitted.taskId)).toMatchObject({ status: "completed", result: { summary: "done" },
    logCapture: { state: "partial" } });
  expect(f.history(admitted.taskId).filter((kind) => kind === "run_attached")).toHaveLength(1);
  expect(f.history(admitted.taskId).filter((kind) => kind === "dispatch_reserved")).toHaveLength(1);
});

test("a completed run without a publishable result is reported, never faked", async () => {
  const f = fixture();
  const admitted = f.admit("request-no-result");
  const fake = fakeRuntime({
    events: (_params, index) => index === 0
      ? f.page([f.event(1, "run.started", {}, f.now()), f.event(2, "run.completed", { final_answer: "   " }, f.now() + 1_000)], "completed")
      : f.page([], "completed"),
  });
  const report = await f.worker(fake).dispatchTask(admitted.taskId);

  expect(report).toMatchObject({ outcome: "incomplete", reason: "result_missing", taskStatus: "running" });
  const stalled = f.task(admitted.taskId);
  expect(stalled).toMatchObject({ status: "running", result: null, terminalAt: null, terminalOrigin: null });
  expect(stalled.dispatch).toMatchObject({ state: "bound" });
  expect(stalled.runId).toBe("run-1");
  expect(f.history(admitted.taskId)).toEqual(["admitted", "grant_attached", "dispatch_reserved", "run_attached",
    "running", "logs"]);
});

test("RuntimeHost registers the facade as both Runtime remote-execution host options", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-ops-host-options-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root, {});
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const services = new OpsRuntimeServices();
  const host = await RuntimeHost.start({ paths, sessionStore: registry,
    remoteExecution: services, remoteExecutionBackend: services });
  expect(host.identity().dataIdentity).not.toBe("");
  await host.close();

  // Runtime validates both shapes eagerly at startup, so these fixed messages
  // can only appear if the options really reached startInProcessRuntime.
  const incomplete = { resolveConnection: (): never => { throw new Error("unused"); } } as unknown as inProcess.RemoteExecutionBackendServices;
  await expect(RuntimeHost.start({ paths, sessionStore: registry, remoteExecutionBackend: incomplete }))
    .rejects.toThrow("remoteExecutionBackend requires connection, log and redaction ports");
  await expect(RuntimeHost.start({ paths, sessionStore: registry,
    remoteExecution: {} as unknown as inProcess.RemoteExecutionHostServices }))
    .rejects.toThrow("remoteExecution.resolveAuthority is required");
});

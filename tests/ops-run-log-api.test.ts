import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { handleOpsAdminRequest, type OpsAdminApiResponse, type OpsAdminApiServices } from "../src/admin/ops-admin-api.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { OpsAdmin } from "../src/ops/ops-admin.ts";
import type { OpsTask } from "../src/ops/ops-task-schema.ts";
import { opsRunLogIdentity } from "../src/ops/run-log-api.ts";
import { OpsRunLogCapture } from "../src/ops/run-log-capture.ts";
import { TargetAdmin } from "../src/ops/target-admin.ts";
import { RunLogStore, type RunLogIdentity } from "../src/runtime/run-log-store.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";

const prefix = "/api/admin/v1/ops";
const flags = { schemaVersion: 1, executionAvailable: false, manualEffectApprovalAvailable: false };
const now = () => 1_800_000_000_000;
const utf8 = new TextEncoder();
const SECRET = "synthetic-secret-never-persisted";
const roots: string[] = [];
const hosts: Array<{ stop(): Promise<void> }> = [];
const registries: Array<{ close(): void }> = [];
let references = 0;
afterEach(() => {
  for (const host of hosts.splice(0)) void host.stop();
  for (const registry of registries.splice(0)) registry.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function tempRoot(marker: string): string {
  // The archive walks every path component and refuses symlinks; on macOS the
  // tmpdir itself is one, so resolve it exactly like the archive's own tests.
  const value = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), marker)));
  roots.push(value);
  return value;
}
function logRef(): string {
  return `remote-exec-log:${String(++references).padStart(8, "0")}-0000-4000-8000-000000000000`;
}
type Harness = Awaited<ReturnType<typeof harness>>;

/** Real account Registry + real temp-dir archive with real captured content.
 * Every read is asserted through the real ops HTTP handler, never the store alone. */
async function harness() {
  const dataRoot = tempRoot("voxloom-run-log-api-data-");
  const archiveRoot = tempRoot("voxloom-run-log-api-archive-");
  const paths = resolvePaths(dataRoot, {});
  const registry = Registry.open(paths.registryDb);
  registries.push(registry);
  const credentials = CredentialStore.open(paths.credentialsFile);
  const agent = registry.createAgent({ displayName: "Ops", modelId: "fixture:model", capabilityPacks: ["assistant", "exec"] });
  const store = new RunLogStore({ accountDataRoot: archiveRoot, knownSecrets: [SECRET] });
  const taskStore = registry.opsTasks(now);
  const targets = registry.executionTargets();
  const ops = new OpsAdmin({ registry, credentials, operatorId: "console-owner", now });
  function services(operatorId = "console-owner", runLogs: OpsAdminApiServices["runLogs"] = store): OpsAdminApiServices {
    return {
      ops: operatorId === "console-owner" ? ops : new OpsAdmin({ registry, credentials, operatorId, now }),
      targets: new TargetAdmin({ registry: targets, credentials, paths }), runLogs,
      assignments: {
        listBindings: filter => targets.listBindings(filter),
        bindingFor: (agentId, targetId, options) => targets.bindingFor(agentId, targetId, options),
        eligibilityForAgent: agentId => targets.eligibilityForAgent(agentId),
      },
    };
  }
  const owner = services();
  /** A host that has not mounted any archive reader for this account at all. */
  function withoutReader(operatorId = "console-owner"): OpsAdminApiServices {
    const { runLogs: _omitted, ...rest } = services(operatorId);
    return rest;
  }
  const board = ops.boards.createBoard({ displayName: "Operations" });
  const binding = ops.boards.bindAgent({ boardId: board.boardId, agentId: agent.agentId, expectedRevision: null });
  let sequence = 0;
  function admit(prompt = "Inspect the service"): OpsTask {
    return ops.admit({
      boardId: board.boardId, agentId: agent.agentId, expectedBindingEpoch: binding.bindingEpoch,
      expectedAgentRevision: agent.revision, clientRequestId: `request-${++sequence}`, prompt, targets: [],
    }).task;
  }
  /** The durable run binding is a Runtime-side fact; the read path never supplies it. */
  function attachRun(task: OpsTask, runId: string): OpsTask {
    const control = { taskId: task.taskId, scope: task.scope, expectedRevision: task.revision, source: "ops-host", submissionId: `submission-${runId}` };
    taskStore.reserveDispatch(control);
    return taskStore.attachRun({ ...control, expectedRevision: task.revision + 1, runId, sessionId: `session-${runId}` });
  }
  function captureFor(identity: RunLogIdentity): OpsRunLogCapture {
    return new OpsRunLogCapture({ store, identity, targetIds: ["host-a"], now });
  }
  async function call(path: string, method = "GET", create: () => OpsAdminApiServices = () => owner): Promise<OpsAdminApiResponse> {
    const url = new URL(prefix + path, "https://console.invalid");
    const handled = await handleOpsAdminRequest(new Request(url.toString(), { method }), url, create);
    expect(handled).not.toBeNull();
    return handled!;
  }
  const logPath = (task: OpsTask, suffix = "") => `/boards/${board.boardId}/tasks/${task.taskId}/log${suffix}`;
  return { dataRoot, archiveRoot, paths, registry, store, ops, agent, board, binding, services, withoutReader, admit, attachRun, captureFor, call, logPath, taskStore };
}

/** A real, sealed, gap-free archive written through the Runtime-side capture port. */
function completeRun(h: Harness, task: OpsTask, runId: string, lines: string[]): RunLogIdentity {
  const identity = opsRunLogIdentity(task)!;
  const capture = h.captureFor(identity);
  const call = { run_id: runId, canonical_call_id: "call-1", attempt_id: "attempt-1", target_id: "host-a" };
  const writer = capture.open(call, logRef());
  for (const [index, line] of lines.entries()) {
    writer.append({ ...call, sequence: index + 1, kind: "stdout", bytes: utf8.encode(line) });
  }
  writer.append({ ...call, sequence: lines.length + 1, kind: "stderr", bytes: utf8.encode("stderr-tail") });
  writer.append({ ...call, sequence: lines.length + 2, kind: "exit", exit_code: 0 });
  writer.append({ ...call, sequence: lines.length + 3, kind: "terminal", outcome: "completed" });
  expect(capture.finish().status).toBe("complete");
  return identity;
}
/** An unconfirmed drain: real retained bytes plus one explicit gap. */
function incompleteRun(h: Harness, task: OpsTask, runId: string, content: string): RunLogIdentity {
  const identity = opsRunLogIdentity(task)!;
  const capture = h.captureFor(identity);
  const call = { run_id: runId, canonical_call_id: "call-i", attempt_id: "attempt-i", target_id: "host-a" };
  capture.open(call, logRef()).append({ ...call, sequence: 1, kind: "stdout", bytes: utf8.encode(content) });
  expect(capture.finish().status).toBe("incomplete");
  return identity;
}
function archived(store: RunLogStore, identity: RunLogIdentity) {
  const events = [...store.export(identity).events];
  return { events, content: events.map(event => event.content).join(""), manifest: store.manifest(identity) };
}
/** No error body may carry a path, a run key, an identity hash, a digest, a
 * segment/manifest filename or a store error code. */
function expectClean(body: Record<string, unknown>, roots: string[]): void {
  const text = JSON.stringify(body);
  expect(text).not.toMatch(/[a-f0-9]{64}/u);
  expect(text).not.toMatch(/segment-|manifest\.json|run-logs|\.sqlite|RunLogCapture|CORRUPT|UNSAFE_STORAGE|IDENTITY_MISMATCH|NOT_OWNER|INVALID_CURSOR/u);
  expect(text).not.toContain(SECRET);
  for (const root of roots) expect(text).not.toContain(root);
}

test("pages the archive with an opaque cursor that round trips to the end", async () => {
  const h = await harness();
  const task = h.attachRun(h.admit(), "run-a");
  const identity = completeRun(h, task, "run-a", ["first-line", "second-line", "third-line"]);
  const stored = archived(h.store, identity);
  expect(stored.events.length).toBeGreaterThan(3); // capture-start + one fragment per event

  const first = await h.call(h.logPath(task) + "?limit=2");
  expect(first.status).toBe(200);
  const page = first.body as unknown as { status: string; events: Array<Record<string, unknown>>; manifest: Record<string, unknown>; nextCursor: string | null };
  expect(first.body).toMatchObject({ ...flags, status: "complete" });
  expect(typeof page.nextCursor).toBe("string");
  expect(page.events).toHaveLength(2);
  // Only the public projection: no sourceRef/callRef/eventRef/fingerprint/digest/runKey.
  for (const event of page.events) {
    expect(Object.keys(event).sort()).toEqual(["callId", "content", "index", "part", "source", "stream", "timestamp"]);
  }
  expect(page.events.map(event => event.content).join("")).toBe(stored.events.slice(0, 2).map(event => event.content).join(""));
  expect(page.manifest).toMatchObject({
    status: "complete", inputBytes: stored.manifest.inputBytes,
    retainedContentBytes: stored.manifest.retainedContentBytes, eventCount: stored.manifest.eventCount, gaps: [],
  });
  expect(Object.keys(page.manifest).sort()).toEqual(["eventCount", "gaps", "inputBytes", "retainedContentBytes", "sealedAt", "status"]);
  expect(typeof page.manifest.sealedAt).toBe("number");

  const seen: Array<Record<string, unknown>> = [...page.events];
  let cursor = page.nextCursor;
  let pages = 1;
  while (cursor !== null) {
    const next = await h.call(h.logPath(task) + `?cursor=${cursor}&limit=2`);
    expect(next.status).toBe(200);
    const body = next.body as unknown as { events: Array<Record<string, unknown>>; nextCursor: string | null };
    expect(body.events.length).toBeGreaterThan(0);
    seen.push(...body.events);
    cursor = body.nextCursor;
    pages++;
  }
  expect(pages).toBeGreaterThan(2);
  expect(seen).toHaveLength(stored.events.length);
  expect(seen.map(event => event.content).join("")).toBe(stored.content);
  expect(seen.map(event => event.index)).toEqual(stored.events.map(event => event.index));
  // Reading from the sealed end is an empty page, not an error and not a re-read.
  const end = await h.call(h.logPath(task) + `?limit=200`);
  expect((end.body as unknown as { nextCursor: string | null }).nextCursor).toBeNull();
});

test("reports recording, complete and incomplete truthfully with their gaps", async () => {
  const h = await harness();
  const recordingTask = h.attachRun(h.admit(), "run-recording");
  const recording = h.captureFor(opsRunLogIdentity(recordingTask)!);
  const call = { run_id: "run-recording", canonical_call_id: "call-r", attempt_id: "attempt-r", target_id: "host-a" };
  recording.open(call, logRef()).append({ ...call, sequence: 1, kind: "stdout", bytes: utf8.encode("partial output") });
  const recordingPage = await h.call(h.logPath(recordingTask));
  expect(recordingPage.status).toBe(200);
  expect(recordingPage.body).toMatchObject({ ...flags, status: "recording", manifest: { status: "recording", sealedAt: null, gaps: [] } });
  expect((recordingPage.body as unknown as { events: Array<{ content: string }> }).events.map(event => event.content).join("")).toContain("partial output");

  const completeTask = h.attachRun(h.admit(), "run-complete");
  completeRun(h, completeTask, "run-complete", ["done"]);
  const completePage = await h.call(h.logPath(completeTask));
  expect(completePage.status).toBe(200);
  expect(completePage.body).toMatchObject({ status: "complete", manifest: { status: "complete", gaps: [] } });
  expect((completePage.body as unknown as { manifest: { sealedAt: number } }).manifest.sealedAt).toBeNumber();

  const incompleteTask = h.attachRun(h.admit(), "run-incomplete");
  incompleteRun(h, incompleteTask, "run-incomplete", "known prefix");
  const incompletePage = await h.call(h.logPath(incompleteTask));
  expect(incompletePage.status).toBe(200);
  const body = incompletePage.body as unknown as { status: string; events: Array<{ content: string }>; manifest: { status: string; gaps: Array<Record<string, unknown>> } };
  expect(body.status).toBe("incomplete");
  expect(body.manifest.status).toBe("incomplete");
  expect(body.manifest.gaps).toHaveLength(1);
  expect(body.manifest.gaps[0]).toEqual({ reason: "explicit", afterSequence: expect.any(Number), bytes: 0, unknown: false });
  expect(Object.keys(body.manifest.gaps[0]!).sort()).toEqual(["afterSequence", "bytes", "reason", "unknown"]);
  // Incompleteness never hides the bytes that were durably retained.
  expect(body.events.map(event => event.content).join("")).toContain("known prefix");
  expectClean(incompletePage.body, [h.archiveRoot, h.dataRoot]);
});

test("a task without a durable run binding is explicitly not started, not an empty complete log", async () => {
  const h = await harness();
  const task = h.admit();
  expect(task.runId).toBeNull();
  const page = await h.call(h.logPath(task));
  expect(page.status).toBe(200);
  expect(page.body).toEqual({ ...flags, status: "not_started", manifest: null, events: [], nextCursor: null });
  const exported = await h.call(h.logPath(task, "/export"));
  expect(exported.status).toBe(404);
  expect(exported.body).toMatchObject({ code: "log_unavailable" });
  expectClean(exported.body, [h.archiveRoot, h.dataRoot]);
});

test("foreign boards, foreign tasks and other operators are not found without confirming existence", async () => {
  const h = await harness();
  const task = h.attachRun(h.admit(), "run-a");
  completeRun(h, task, "run-a", ["owned"]);
  for (const suffix of ["", "/export"]) {
    const denied = await h.call(h.logPath(task, suffix), "GET", () => h.services("other-owner"));
    expect(denied.status).toBe(404);
    expect(denied.body).toEqual({ ...flags, code: "not_found", message: "Item not found." });
    expect(JSON.stringify(denied.body)).not.toContain("owned");
    expectClean(denied.body, [h.archiveRoot, h.dataRoot]);
  }
  const foreignBoard = await h.call(`/boards/00000000-0000-4000-8000-000000000000/tasks/${task.taskId}/log`);
  expect(foreignBoard.status).toBe(404);
  expect(foreignBoard.body).toMatchObject({ code: "not_found" });
  const foreignTask = await h.call(`/boards/${task.scope.boardId}/tasks/11111111-1111-4111-8111-111111111111/log`);
  expect(foreignTask.status).toBe(404);
  expect(foreignTask.body).toMatchObject({ code: "not_found" });
  // A task that exists in another board of the same owner is still not found here.
  const otherBoard = h.ops.boards.createBoard({ displayName: "Second" });
  const crossed = await h.call(`/boards/${otherBoard.boardId}/tasks/${task.taskId}/log`);
  expect(crossed.status).toBe(404);
  expect(crossed.body).toMatchObject({ code: "not_found" });
  expectClean(crossed.body, [h.archiveRoot, h.dataRoot]);
});

test("forged identity, account hints and unknown parameters are rejected before any archive access", async () => {
  const h = await harness();
  const task = h.attachRun(h.admit(), "run-a");
  const identity = completeRun(h, task, "run-a", ["owned"]);
  const forged = [
    "?provider=synthetic", "?installationId=other", "?bindingEpoch=99", "?agentId=other", "?runId=other",
    "?attemptId=attempt-1", "?taskId=other", "?operatorId=other-owner", "?accountId=other", "?root=/private/secret",
    "?accountDataRoot=/private/secret", "?path=/private/secret", "?cursor=abc&cursor=def", "?limit=1&limit=2",
    "?limit=0", "?limit=201", "?limit=1e1", "?limit=", "?limit=-1", "?cursor=%2Fetc%2Fpasswd", "?cursor=!!!",
  ];
  for (const query of forged) {
    const response = await h.call(h.logPath(task) + query);
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: "invalid_request" });
    expectClean(response.body, [h.archiveRoot, h.dataRoot]);
    expect(JSON.stringify(response.body)).not.toContain("owned");
  }
  for (const query of ["?provider=synthetic", "?runId=other", "?operatorId=other-owner", "?limit=0"]) {
    const response = await h.call(h.logPath(task, "/export") + query);
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: "invalid_request" });
    expectClean(response.body, [h.archiveRoot, h.dataRoot]);
  }
  // A cursor minted for a DIFFERENT run cannot page this archive.
  const other = h.attachRun(h.admit(), "run-b");
  completeRun(h, other, "run-b", ["other-run"]);
  const otherCursor = h.store.read(opsRunLogIdentity(other)!, { limit: 1 }).nextCursor;
  expect(otherCursor).not.toBeNull();
  const crossed = await h.call(h.logPath(task) + `?cursor=${otherCursor}`);
  expect(crossed.status).toBe(400);
  expect(crossed.body).toMatchObject({ code: "invalid_cursor" });
  expect(JSON.stringify(crossed.body)).not.toContain("other-run");
  expectClean(crossed.body, [h.archiveRoot, h.dataRoot]);
  for (const cursor of [
    Buffer.from(JSON.stringify(["0".repeat(64), 0])).toString("base64url"),
    Buffer.from(JSON.stringify([h.store.manifest(identity).runKey, 99_999])).toString("base64url"),
    Buffer.from("not-json").toString("base64url"),
    Buffer.from(JSON.stringify({ runKey: "x" })).toString("base64url"),
  ]) {
    const response = await h.call(h.logPath(task) + `?cursor=${cursor}`);
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: "invalid_cursor" });
    expectClean(response.body, [h.archiveRoot, h.dataRoot]);
  }
  expect((await h.call(h.logPath(task), "POST")).status).toBe(405);
  expect((await h.call(h.logPath(task, "/export"), "POST")).status).toBe(405);
  expect((await h.call(h.logPath(task, "/download"))).status).toBe(404);
  expect((await h.call(h.logPath(task, "/download"))).body).toMatchObject({ code: "not_found" });
});

test("export returns exactly the verified archived bytes and fails closed on tampering", async () => {
  const h = await harness();
  const lines = ["alpha\n", "x".repeat(70_000) + "\n", "火箭🚀\n", "omega\n"];
  const task = h.attachRun(h.admit(), "run-a");
  const identity = completeRun(h, task, "run-a", lines);
  const stored = archived(h.store, identity);

  const response = await h.call(h.logPath(task, "/export"));
  expect(response.status).toBe(200);
  const download = response.body as unknown as { filename: string; contentType: string; content: string; bytes: number; status: string; eventCount: number; fragments: number };
  expect(download.filename).toBe(`ops-run-log-${task.taskId}.log`);
  expect(download.contentType).toBe("text/plain; charset=utf-8");
  expect(download.status).toBe("complete");
  expect(download.content).toBe(stored.content);
  expect(download.bytes).toBe(Buffer.byteLength(stored.content, "utf8"));
  expect(download.fragments).toBe(stored.events.length);
  expect(download.eventCount).toBe(stored.manifest.eventCount);
  for (const line of lines) expect(download.content).toContain(line.trimEnd());
  expect(download.content).toContain("Run log capture started");
  expect(download.content).toContain("stderr-tail");
  expect(download.content).not.toContain(SECRET);

  // A same-length tamper still breaks the segment digest: refuse, return no bytes.
  const segment = join(h.archiveRoot, "run-logs", h.store.manifest(identity).runKey, "segment-0000000000.json");
  const original = readFileSync(segment, "utf8");
  const mutated = original.replace("ops-host", "ops-HOST");
  expect(mutated).not.toBe(original);
  expect(mutated).toHaveLength(original.length);
  writeFileSync(segment, mutated);
  const tamperedExport = await h.call(h.logPath(task, "/export"));
  expect(tamperedExport.status).toBe(404);
  expect(tamperedExport.body).toEqual({ ...flags, code: "log_unavailable", message: "No readable run log is available for this task." });
  expect(JSON.stringify(tamperedExport.body)).not.toContain("ops-host");
  expect(JSON.stringify(tamperedExport.body)).not.toContain("alpha");
  expectClean(tamperedExport.body, [h.archiveRoot, h.dataRoot]);
  const tamperedPage = await h.call(h.logPath(task));
  expect(tamperedPage.status).toBe(404);
  expect(tamperedPage.body).toMatchObject({ code: "log_unavailable" });
  expectClean(tamperedPage.body, [h.archiveRoot, h.dataRoot]);
});

test("export refuses a recording or incomplete archive instead of shipping a partial transcript", async () => {
  const h = await harness();
  const recordingTask = h.attachRun(h.admit(), "run-recording");
  h.captureFor(opsRunLogIdentity(recordingTask)!).recordHostEvent({ source: "ops-host", eventId: "only", timestamp: now(), content: "still running" });
  const recording = await h.call(h.logPath(recordingTask, "/export"));
  expect(recording.status).toBe(409);
  expect(recording.body).toEqual({ ...flags, code: "log_incomplete", message: "This run log is not complete, so it cannot be exported as a complete file." });
  expect(JSON.stringify(recording.body)).not.toContain("still running");
  expectClean(recording.body, [h.archiveRoot, h.dataRoot]);

  const incompleteTask = h.attachRun(h.admit(), "run-incomplete");
  incompleteRun(h, incompleteTask, "run-incomplete", "retained prefix");
  const incomplete = await h.call(h.logPath(incompleteTask, "/export"));
  expect(incomplete.status).toBe(409);
  expect(incomplete.body).toMatchObject({ code: "log_incomplete" });
  expect(JSON.stringify(incomplete.body)).not.toContain("retained prefix");
  // The paged read still serves the retained bytes and shows the gap.
  const page = await h.call(h.logPath(incompleteTask));
  expect(page.status).toBe(200);
  const body = page.body as unknown as { status: string; events: Array<{ content: string }>; manifest: { gaps: unknown[] } };
  expect(body.status).toBe("incomplete");
  expect(body.manifest.gaps).toHaveLength(1);
  expect(body.events.map(event => event.content).join("")).toContain("retained prefix");
});

test("an account whose host mounted no archive reader fails closed with a static code", async () => {
  const h = await harness();
  const task = h.attachRun(h.admit(), "run-a");
  completeRun(h, task, "run-a", ["owned"]);
  for (const create of [() => h.withoutReader(), () => h.services("console-owner", null)]) {
    const page = await h.call(h.logPath(task), "GET", create);
    expect(page.status).toBe(404);
    expect(page.body).toMatchObject({ code: "log_unavailable" });
    expectClean(page.body, [h.archiveRoot, h.dataRoot]);
    const exported = await h.call(h.logPath(task, "/export"), "GET", create);
    expect(exported.status).toBe(404);
    expect(exported.body).toMatchObject({ code: "log_unavailable" });
    expect(JSON.stringify(exported.body)).not.toContain("owned");
  }
  // A task that never started is still reported as not started, reader or not.
  const queued = await h.call(h.logPath(h.admit()), "GET", () => h.withoutReader());
  expect(queued.status).toBe(200);
  expect(queued.body).toMatchObject({ status: "not_started" });
});

test("secrets captured into the archive never reach the read or export projection", async () => {
  const h = await harness();
  const task = h.attachRun(h.admit(), "run-a");
  const identity = completeRun(h, task, "run-a", [`token=${SECRET} printed`]);
  const page = await h.call(h.logPath(task));
  expect(JSON.stringify(page.body)).not.toContain(SECRET);
  const exported = await h.call(h.logPath(task, "/export"));
  const download = exported.body as unknown as { content: string };
  expect(download.content).not.toContain(SECRET);
  expect(download.content).toBe(archived(h.store, identity).content);
});

test("the log routes are mounted in the real console server behind the bearer and Origin gates", async () => {
  const dataRoot = tempRoot("voxloom-run-log-api-host-");
  const paths = resolvePaths(dataRoot, {});
  const registry = Registry.open(paths.registryDb);
  registries.push(registry);
  const agent = registry.createAgent({ displayName: "Ops", modelId: "fixture:model", capabilityPacks: ["assistant", "exec"] });
  const host = await startAdminConsole({
    paths, port: 0, accountWorker: true, token: "synthetic-console-token",
    runtimeConfig: async () => { throw new Error("Runtime must not be called"); },
  });
  hosts.push(host);
  async function call(path: string, method = "GET", body?: unknown, overrides: Record<string, string | null> = {}): Promise<Response> {
    const headers = new Headers({ origin: host.origin, "content-type": "application/json", authorization: `Bearer ${host.token}`, ...overrides });
    for (const [name, value] of Object.entries(overrides)) if (value === null) headers.delete(name);
    return fetch(host.origin + prefix + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  const { board } = await (await call("/boards", "POST", { displayName: "Operations" })).json() as { board: { boardId: string } };
  const base = `/boards/${board.boardId}`;
  const { binding } = await (await call(`${base}/agents/${agent.agentId}`, "POST", { expectedRevision: null })).json() as { binding: { bindingEpoch: number } };
  const { task } = await (await call(`${base}/tasks`, "POST", {
    agentId: agent.agentId, expectedBindingEpoch: binding.bindingEpoch, expectedAgentRevision: agent.revision,
    clientRequestId: "hosted-1", prompt: "Inspect", targets: [],
  })).json() as { task: OpsTask };
  expect(task.runId).toBeNull();
  const page = await call(`${base}/tasks/${task.taskId}/log`);
  expect(page.status).toBe(200);
  expect(page.headers.get("cache-control")).toBe("no-store");
  // The real console wires the execution worker, so it truthfully advertises
  // executionAvailable (unlike the direct handleOpsAdminRequest fixtures above).
  expect(await page.json()).toEqual({ ...flags, executionAvailable: true, status: "not_started", manifest: null, events: [], nextCursor: null });
  expect((await call(`${base}/tasks/${task.taskId}/log/export`)).status).toBe(404);
  expect((await call(`${base}/tasks/${task.taskId}/log?bogus=1`)).status).toBe(400);
  expect((await call(`${base}/tasks/${task.taskId}/log?limit=1&limit=2`)).status).toBe(400);
  expect((await call(`${base}/tasks/${task.taskId}/log`, "POST", {})).status).toBe(405);
  expect((await call(`${base}/tasks/${task.taskId}/log`, "GET", undefined, { authorization: null })).status).toBe(401);
  // Reads are safe methods; the Origin gate covers mutations on the same path.
  expect((await call(`${base}/tasks/${task.taskId}/log`, "POST", {}, { origin: "http://evil.invalid" })).status).toBe(403);
  expect((await call(`${base}/tasks/${task.taskId}/log`, "GET", undefined, { "x-voxloom-operator-id": "forged" })).status).toBe(400);
  const unavailable = await call(`/boards/00000000-0000-4000-8000-000000000000/tasks/${task.taskId}/log`);
  expect(unavailable.status).toBe(404);
  const unavailableBody = await unavailable.json() as Record<string, unknown>;
  expect(unavailableBody).toMatchObject({ code: "not_found" });
  expectClean(unavailableBody, [dataRoot, paths.root]);
});

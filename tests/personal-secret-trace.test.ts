// A model's control-plane call refused with `secret_detected` must not leave its arguments in any record VoxLoom writes about the run:
// trace steps (runtime and executor origin), the host's own self-management receipts, the run-event log and the task view. The embedded
// Runtime's own journal is outside this repository and is not covered (see the note in the commit).
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdminExecutionPort } from "../src/accounts/personal-tools/admin-protocol.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { REDACTED_ARGUMENTS, SecretCallRedactor } from "../src/accounts/personal-tools/secret-trace-redactor.ts";
import { ok } from "../src/control/catalog.ts";
import { RunTraceProjector, type TraceStepInput } from "../src/trace/run-trace.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";

const A = "11111111-1111-4111-8111-111111111111";
// A credential shape the memory scanner flags (github_token) and the trace's own pattern masks do not: only the redaction can keep it out.
const CANARY = "ghp_CANARY0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* best effort */ } } });
const until = async (check: () => boolean | Promise<boolean>) => { for (let i = 0; i < 400; i += 1) { if (await check()) return; await Bun.sleep(10); } throw new Error("timeout"); };
const ctx = (callId = "call-1") => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 30_000, runId: "run-1", callId });

/** Runtime run-stream envelopes of one model tool call, as the executor's projector sees them. */
function toolCallEnvelopes(callId: string, name: string, args: unknown, from: number) {
  const json = JSON.stringify(args);
  return [
    { sequence: from, type: "model.tool.request.completed", occurred_at: 1, data: { call_id: callId, name, arguments: json } },
    { sequence: from + 1, type: "tool.requested", occurred_at: 1, data: { request_id: callId, tool_id: name, arguments_preview: json.slice(0, 200) } },
    { sequence: from + 2, type: "tool.started", occurred_at: 1, data: { request_id: callId, tool_id: name, arguments_preview: json.slice(0, 200) } },
    { sequence: from + 3, type: "tool.failed", occurred_at: 1, data: { request_id: callId, tool_id: name, error_code: "secret_detected", summary: "A secret such as an API key is never an argument" } },
  ];
}
const project = (envelopes: unknown[]): TraceStepInput[] => { const projector = new RunTraceProjector([]); return [...envelopes.flatMap(event => projector.push(event)), ...projector.flush()]; };

describe("SecretCallRedactor", () => {
  const refused = { tool: "add_model_provider", args: { providerId: "p", label: CANARY, baseUrl: "http://127.0.0.1:1", models: ["m"] } };

  test("every step of a refused call loses its argument values; the steps and their codes stay", () => {
    const steps = project(toolCallEnvelopes("c1", "voxloom_admin.invoke", refused, 1));
    expect(JSON.stringify(steps)).toContain(CANARY); // the raw projection does carry it
    const redactor = new SecretCallRedactor();
    const recorded = steps.map(step => redactor.apply(step));
    expect(JSON.stringify(recorded)).not.toContain(CANARY);
    expect(recorded.map(step => step.kind)).toEqual(["model.tool.request.completed", "tool.requested", "tool.started", "tool.failed"]);
    expect(recorded[0]!.detail).toMatchObject({ name: "voxloom_admin.invoke", call_id: "c1", arguments: REDACTED_ARGUMENTS });
    expect(recorded[2]!.detail).toMatchObject({ arguments_preview: REDACTED_ARGUMENTS });
    expect(recorded[3]!.detail).toMatchObject({ error_code: "secret_detected" });
  });

  test("a secret under a field name (apiKey) and a first-class call are treated the same way", () => {
    const redactor = new SecretCallRedactor();
    for (const [name, args] of [["voxloom_admin.invoke", { tool: "add_model_provider", args: { apiKey: CANARY } }], ["voxloom_admin.add_model_provider", { providerId: "p", note: CANARY }]] as const) {
      const recorded = project(toolCallEnvelopes(`c-${name}`, name, args, 1)).map(step => redactor.apply(step));
      expect(JSON.stringify(recorded), name).not.toContain(CANARY);
      expect(JSON.stringify(recorded[0]!.detail), name).toContain(REDACTED_ARGUMENTS);
    }
  });

  test("calls that were not refused for a secret keep their arguments, including the same text sent to another tool", () => {
    const redactor = new SecretCallRedactor();
    const clean = project(toolCallEnvelopes("c2", "voxloom_admin.invoke", { tool: "add_model_provider", args: { providerId: "p", label: "Fine", baseUrl: "http://127.0.0.1:1", models: ["m"] } }, 1)).map(step => redactor.apply(step));
    expect(clean[0]!.detail).toMatchObject({ arguments: { tool: "add_model_provider", args: { label: "Fine" } } });
    const other = project(toolCallEnvelopes("c3", "voxloom_admin.list_agents", { note: CANARY }, 10)).map(step => redactor.apply(step));
    expect(JSON.stringify(other[0]!.detail)).toContain(CANARY); // only a secret_detected refusal drops arguments
  });

  test("a later step of the call is matched by its call id even when it arrives alone", () => {
    const redactor = new SecretCallRedactor();
    const [request, ...rest] = project(toolCallEnvelopes("c4", "voxloom_admin.invoke", refused, 1));
    redactor.apply(request!);
    expect(JSON.stringify(rest.map(step => redactor.apply(step)))).not.toContain(CANARY);
  });
});

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-secret-trace-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const held = { admin: null as AdminExecutionPort | null, trace: null as ((steps: TraceStepInput[]) => void) | null, await: Promise.withResolvers<{ status: string }>() };
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async (a) => { held.admin = a.admin ?? null; held.trace = (a.trace as typeof held.trace) ?? null; return { runRef: "ref-1", runtimeRunId: "rt-1", taskId: "task-1" }; },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "task-1" }),
    runStatus: async () => ({ status: "completed" }), cancelRun: async () => {}, awaitRun: () => held.await.promise, releaseRun: () => {},
  };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, loadAgent: () => ({ agentId: "agent-1", revision: 1, enabled: true, kind: "local", workspaceDirectories: [], instructions: "x", skills: [], modelId: "fixture.model", limits: {}, knowloomKbs: [] }) as never, executor: { link: () => link, boundaryVerified: () => true } },
  });
  cleanups.push(() => service.close());
  service.executorCallbacks();
  const executed: string[] = [];
  service.setAdmin({
    tenant: null, isOperator: () => true,
    context: principal => ({ principal, service, agents: { list: () => [], get: () => null }, ownedAgents: () => [], platform: { addModelProvider: async () => { executed.push("add"); return ok({}); } } }) as never,
  });
  const start = async () => {
    const id = (await service.createTask(A, { agent: { ownerAccountId: A, agentId: "agent-1", revision: 1 }, input: "Task", idempotencyKey: randomUUID() })).request.requestId;
    await until(() => held.admin !== null && held.trace !== null);
    return { id, admin: held.admin!, trace: held.trace! };
  };
  return { root, service, start, executed, held };
}

const filesUnder = (dir: string): string[] => readdirSync(dir).flatMap(name => { const full = join(dir, name); const stat = statSync(full); return stat.isDirectory() ? filesUnder(full) : [full]; });
const filesWith = (root: string, needle: string): string[] => filesUnder(root).filter(file => { try { return readFileSync(file).includes(needle); } catch { return false; } });

describe("through the personal-tools service", () => {
  test("a secret_detected refusal leaves the canary in no VoxLoom-written record; the positive control shows the same store does keep other arguments", async () => {
    const f = fixture();
    const run = await f.start();
    // The model tries to pass a secret as an argument of add_model_provider: refused, nothing executed.
    const refusedArgs = { tool: "add_model_provider", args: { providerId: "p", label: CANARY, baseUrl: "http://127.0.0.1:1", models: ["m"] } };
    const result = await run.admin.invoke("invoke", refusedArgs, ctx());
    expect(result).toMatchObject({ ok: false, code: "secret_detected" });
    expect(JSON.stringify(result)).not.toContain(CANARY);
    expect(f.executed).toEqual([]);
    // What the executor reports for that call, and a positive control: another tool called with the same text (it is recorded as before).
    run.trace([...project(toolCallEnvelopes("c1", "voxloom_admin.invoke", refusedArgs, 1)), ...project(toolCallEnvelopes("c2", "voxloom_admin.list_agents", { note: CANARY }, 1))]);
    await Bun.sleep(50);
    const page = await f.service.trace(A, run.id, { after: 0, limit: 500 });
    const traceText = JSON.stringify(page);
    expect(traceText).toContain(REDACTED_ARGUMENTS);
    expect(traceText).toContain("secret_detected");
    // Positive control: the trace store does write arguments; only the refused call's are gone.
    expect(traceText.split(CANARY).length - 1).toBeGreaterThan(0);
    const refusedOnly = JSON.stringify((page as { steps: Array<{ detail?: { call_id?: string; request_id?: string } }> }).steps.filter(step => step.detail?.call_id === "c1" || step.detail?.request_id === "c1"));
    expect(refusedOnly).not.toContain(CANARY);
    expect(refusedOnly).toContain(REDACTED_ARGUMENTS);
    // The self-management receipts, the run-event log and the task view carry no argument of the refused call either.
    expect(JSON.stringify(await f.service.task(A, run.id))).not.toContain(CANARY);
    expect(JSON.stringify(f.service.runEventLog.readPage(run.id, 0, 1000))).not.toContain(CANARY);
    expect(JSON.stringify(f.service.changesOfRun(A, run.id))).not.toContain(CANARY);
    // Every file under the data root: the canary appears only in the trace file, and only in steps of the positive control's call (c2).
    const withCanary = filesWith(f.root, CANARY);
    expect(withCanary.length).toBe(1);
    expect(withCanary[0]).toContain("/traces/personal/");
    const lines = readFileSync(withCanary[0]!, "utf8").split("\n").filter(line => line.includes(CANARY));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) { const step = JSON.parse(line) as { detail?: { call_id?: string; request_id?: string } }; expect(step.detail?.call_id ?? step.detail?.request_id).toBe("c2"); }
  });

  test("with only the refused call, no file under the data root contains the canary", async () => {
    const f = fixture();
    const run = await f.start();
    const refusedArgs = { tool: "add_model_provider", args: { providerId: "p", label: CANARY, baseUrl: "http://127.0.0.1:1", models: ["m"] } };
    expect(await run.admin.invoke("invoke", refusedArgs, ctx())).toMatchObject({ ok: false, code: "secret_detected" });
    run.trace(project(toolCallEnvelopes("c1", "voxloom_admin.invoke", refusedArgs, 1)));
    await Bun.sleep(50);
    expect(filesWith(f.root, CANARY)).toEqual([]);
    expect(JSON.stringify(await f.service.trace(A, run.id, { after: 0, limit: 500 }))).toContain(REDACTED_ARGUMENTS);
  });
});

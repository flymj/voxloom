import {installBuiltinFixture,removeBuiltinFixture} from './helpers/plugin-builtins.ts';
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
// V4: end-to-end qualification of personal task start, confirm and resume.
// Real in-process RuntimeHost + PersonalToolsService + real control store; only the model and the driver are fakes.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { llmGateway } from "@aerie/agent-core";
import type { PersonalExecutionPort } from "@aerie/agent-core/general-personal-tools";
import type { PersonalActionDriver } from "../src/accounts/personal-tools/action-driver.ts";
import { unavailablePersonalActionDriver } from "../src/accounts/personal-tools/action-driver.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { taskAttention, taskMatchesFilter, taskTitle, type PersonalTaskView } from "../src/accounts/personal-tools/http-contract.ts";
import type { PersonalProvider } from "../src/accounts/personal-tools/model.ts";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

const A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222";
const identity = { subjectId: "person", organizationId: "org", displayName: "Alice" };
const SEED = "SEED-CONTENT-7f3a";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type Step = { tool: "read_file" | "personal" | "ask" | "fail"; args: Record<string, unknown> };
const READ_FILE: Step = { tool: "read_file", args: { path: "seed.txt" } };
const SEARCH: Step = { tool: "personal", args: { actionId: "dws.doc.search", arguments: { query: "roadmap" } } };
const ASK: Step = { tool: "ask", args: { prompt: "Which project?" } };
const create = (marker: string): Step => ({ tool: "personal", args: { actionId: "dws.todo.self.create", arguments: { title: `Review ${marker}` } } });

const schemaName = (schema: unknown): string => { const s = schema as { function?: { name?: string }; name?: string }; return String(s.function?.name ?? s.name ?? ""); };
const toolCall = (name: string, args: Record<string, unknown>, id: string): llmGateway.ModelStreamEvent[] => {
  const json = JSON.stringify(args);
  return [
    { kind: "model.request.started", payload: { request_id: id } },
    { kind: "model.tool.request.started", payload: { index: 0, call_id: id, name } },
    { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: id, delta: json } },
    { kind: "model.tool.request.completed", payload: { index: 0, call_id: id, name, arguments: json } },
    { kind: "model.stop", payload: { reason: "tool_calls" } },
  ];
};
const answer: llmGateway.ModelStreamEvent[] = [
  { kind: "model.content.delta", payload: { delta: "Done." } }, { kind: "model.stop", payload: { reason: "stop" } },
];
const SHAPE = /admissionRef|proofDigest|credential|vox-inprocess|runtimeAssignment|executionRunId|runtimeRunId|"binding"|bearer|secret|password|access_?token/i;

async function fixture(options: { scripts: Record<string, Step[]>; finals?: Record<string, string>; connect?: Array<[PersonalProvider, string]>; driver?: "fake" | "default" }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-task-flow-")));
  cleanups.push(() => removeBuiltinFixture(root));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture:model", instructions: "Be brief." });
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  // Model: scripted per marker found in the conversation; one tool call per turn, step = tool results seen so far.
  const requests = new Map<string, llmGateway.ModelRequest[]>();
  const gateway: llmGateway.ModelGateway = {
    async *astream(request) {
      const delivery = checkedDeliveryAnswer(request.messages, request.tool_schemas);
      if (delivery !== null) {
        yield { kind: "model.content.delta", payload: { delta: delivery } };
        yield { kind: "model.stop", payload: { reason: "stop" } };
        return;
      }
      if (request.purpose === "completion_confirmation") {
        yield { kind: "model.content.delta", payload: { delta: '{"aligned":true,"gaps":[]}' } };
        yield { kind: "model.stop", payload: { reason: "stop" } };
        return;
      }
      const base = join(paths.resourceWorkspacesDir, "personal");
      try { for (const dir of readdirSync(base)) { mkdirSync(join(base, dir, "runtime-root"), { recursive: true }); writeFileSync(join(base, dir, "runtime-root", "seed.txt"), SEED); } } catch { /* none yet */ }
      const text = JSON.stringify(request.messages);
      const marker = Object.keys(options.scripts).find((m) => text.includes(m));
      const finalText = marker === undefined ? undefined : options.finals?.[marker];
      const last: llmGateway.ModelStreamEvent[] = finalText === undefined ? answer
        : [{ kind: "model.content.delta", payload: { delta: finalText } }, { kind: "model.stop", payload: { reason: "stop" } }];
      if (!marker) { yield* answer; return; }
      requests.set(marker, [...(requests.get(marker) ?? []), request]);
      const index = request.messages.filter((m) => m.role === "tool").length;
      const step = options.scripts[marker]![index];
      if (!step) { yield* last; return; }
      if (step.tool === "fail") throw new Error(String(step.args.message));
      const names = request.tool_schemas.map(schemaName);
      const name = step.tool === "personal" ? names.find((n) => n.startsWith("personal_tools_execute")) : step.tool === "ask" ? "ask_user_question" : "read_file";
      expect(name).toBeDefined();
      yield* toolCall(name!, step.args, `call-${marker}-${index}`);
    },
  };
  const driverCalls: Array<{ userId: string; action: unknown }> = [];
  const fake: PersonalActionDriver = {
    async *execute(input) { driverCalls.push({ userId: input.userId, action: input.action }); yield { kind: "completed", payload: { ok: true } }; },
  };
  let host: RuntimeHost | null = null;
  const runInputs: Array<{ requestedCapabilities: unknown; correlationId: string; sessionScopeId: string; message: string; limits: Parameters<RuntimeHost["run"]>[0]["limits"] }> = [];
  const runtimeObservations = { resolutions: 0, active: 0, statusWhileActive: 0 };
  const runResults: string[] = []; // runtimeRunId of every RuntimeHost.run
  const hookResults: Array<{ runId: string; result: { binding: { admissionRef: string }; deadlineAt: number | null } | null; at: number }> = [];
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search", "dws.todo.self.create"] }),
    execution: {
      paths,
      // Observation only: the input is forwarded untouched.
      inProcessForTests: { runtime: async () => { runtimeObservations.resolutions++; return ({
        run: async (...a: Parameters<RuntimeHost["run"]>) => {
          runInputs.push({ requestedCapabilities: a[0].requestedCapabilities, correlationId: a[0].correlationId, sessionScopeId: a[0].sessionScopeId, message: a[0].message, limits: a[0].limits });
          runtimeObservations.active++;
          try { const result = await host!.run(...a); runResults.push(result.runtimeRunId); return result; }
          finally { runtimeObservations.active--; }
        },
        runStatus: (id: string) => { if (runtimeObservations.active) runtimeObservations.statusWhileActive++; return host!.runStatus(id); },
        cancelCodingTask: (...a: Parameters<RuntimeHost["cancelCodingTask"]>) => host!.cancelCodingTask(...a),
      }) as never; } },
      ...(options.driver === "default" ? {} : { driver: fake }),
      loadAgent: (_paths, ref) => registry.getAgent(ref.agentId),
    },
  });
  cleanups.push(() => service.close());
  // Capture every ref/digest crossing the parent port so views and model results can be checked against them.
  const captured = new Set<string>();
  const scan = (value: unknown) => {
    const text = JSON.stringify(value ?? null) ?? "";
    for (const m of text.matchAll(/"(?:admissionRef|proofDigest)":"([^"]+)"/g)) captured.add(m[1]!);
  };
  const inner = service.hostOptions()!;
  const wrap = (name: "bindRun" | "authorize" | "execute") => (...args: unknown[]) => {
    scan(args);
    const out = (inner.personalExecution[name] as (...a: unknown[]) => unknown).apply(inner.personalExecution, args);
    if (out && typeof (out as Promise<unknown>).then === "function") return (out as Promise<unknown>).then((r) => { scan(r); return r; });
    return out;
  };
  const port = { bindRun: wrap("bindRun"), authorize: wrap("authorize"), execute: wrap("execute") } as unknown as PersonalExecutionPort;
  const hook: typeof inner.generalPersonalTools = async (run, signal) => {
    const r = await inner.generalPersonalTools(run, signal); scan(r);
    hookResults.push({ runId: run.runId, result: r as never, at: Date.now() }); return r;
  };
  host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway, personalExecution: port, generalPersonalTools: hook });
  cleanups.push(() => host!.close());
  const side = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => side.close());
  const connect = (provider: PersonalProvider, user = A) => {
    installBuiltinFixture(side,user,provider);    const claim = side.claimProvider(user, provider, "auth");
    const attempt = randomUUID(); const candidate = side.beginCandidate(claim, attempt);
    side.activateCandidate(claim, attempt, candidate.generation, identity,
      (provider === "a1" ? ["a1", "acode"] as const : ["dws"] as const).map((id) => ({ id, ready: true, reason: null })));
    side.releaseClaim(claim);
  };
  for (const [provider, user] of options.connect ?? [["dws", A]]) connect(provider, user);
  const input = (marker: string, user = A) => ({ agent: { ownerAccountId: user, agentId: agent.agentId, revision: agent.revision }, input: `Task ${marker}`, idempotencyKey: randomUUID() });
  const until = async (id: string, pick: (view: PersonalTaskView) => boolean, user = A): Promise<PersonalTaskView> => {
    for (let i = 0; i < 400; i += 1) { const view = await service.task(user, id); if (pick(view)) return view; await Bun.sleep(25); }
    throw new Error("timeout: " + (await service.task(user, id)).status);
  };
  const modelResults = (marker: string): string[] =>
    (requests.get(marker) ?? []).at(-1)?.messages.filter((m) => m.role === "tool").map((m) => String(m.content)) ?? [];
  /** No view, error or model-visible text may carry a ref, digest, binding or credential-like value. */
  const clean = (...values: unknown[]) => {
    const text = values.map((v) => typeof v === "string" ? v : JSON.stringify(v)).join("\n");
    expect(text).not.toMatch(SHAPE);
    for (const secret of captured) expect(text).not.toContain(secret);
  };
  return { runtimeObservations, service, root, side, requests, driverCalls, runInputs, runResults, hookResults, captured, connect, input, until, modelResults, clean };
}

const waitingApproval = (v: PersonalTaskView) => v.status === "waiting_for_approval" && v.approvals.length === 1;
const notWaiting = (v: PersonalTaskView) => v.status !== "waiting_for_approval" && v.status !== "waiting_for_account";

test("1 mixed work: ordinary read, personal read, ordinary read, completed with one run and one execute; posture is read-only", async () => {
  const f = await fixture({ scripts: { "MARK-1": [READ_FILE, SEARCH, READ_FILE] } });
  const created = await f.service.createTask(A, f.input("MARK-1"));
  const done = await f.until(created.request.requestId, (v) => v.status === "completed");
  expect(f.runInputs).toHaveLength(1);
  expect(f.runInputs[0]!.requestedCapabilities).toEqual(["read"]); // deliberate read-only posture of personal tasks
  expect(f.driverCalls).toHaveLength(1);
  expect(f.driverCalls[0]!.action).toMatchObject({ actionId: "dws.doc.search" });
  const results = f.modelResults("MARK-1");
  expect(results).toHaveLength(3);
  expect(results[0]).toContain(SEED); // ordinary read really read the seeded file
  expect(results[2]).toContain("file_unchanged"); // second ordinary read after the personal call still works
  expect(done.approvals).toEqual([]);
  f.clean(done, results);
}, 60_000);

test("2 write confirmation: waits, one approval, approve executes once and the result returns to the same call", async () => {
  const f = await fixture({ scripts: { "MARK-2": [create("MARK-2")] } });
  const created = await f.service.createTask(A, f.input("MARK-2"));
  const id = created.request.requestId;
  const waiting = await f.until(id, waitingApproval);
  expect(f.driverCalls).toHaveLength(0);
  expect((await f.service.task(A, id)).approvals).toHaveLength(1);
  const approval = waiting.approvals[0]!;
  await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve");
  const done = await f.until(id, (v) => v.status === "completed");
  expect(f.driverCalls).toHaveLength(1);
  expect(f.driverCalls[0]!.action).toMatchObject({ actionId: "dws.todo.self.create" });
  const requests = f.requests.get("MARK-2")!;
  expect(requests).toHaveLength(2); // the model saw the result on the next turn and then finished
  const tool = requests[1]!.messages.filter((m) => m.role === "tool");
  expect(tool).toHaveLength(1);
  expect(JSON.stringify(tool[0])).toContain("call-MARK-2-0"); // same tool call id
  expect(String(tool[0]!.content)).not.toContain('"status": "denied"');
  f.clean(waiting, done, f.modelResults("MARK-2"));
}, 60_000);

test("3 reject: tool denied, zero driver calls, run ends normally, model saw a denied result", async () => {
  const f = await fixture({ scripts: { "MARK-3": [create("MARK-3")] } });
  const created = await f.service.createTask(A, f.input("MARK-3"));
  const id = created.request.requestId;
  const waiting = await f.until(id, waitingApproval);
  const approval = waiting.approvals[0]!;
  await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "reject");
  const done = await f.until(id, (v) => v.status === "completed" || v.status === "failed");
  expect(done.status).toBe("completed");
  expect(f.driverCalls).toHaveLength(0);
  expect(f.modelResults("MARK-3").join("")).toContain('"status": "denied"');
  f.clean(waiting, done, f.modelResults("MARK-3"));
}, 60_000);

test("4 cancel while waiting: cancelled, zero driver calls, nothing left waiting", async () => {
  const f = await fixture({ scripts: { "MARK-4": [create("MARK-4")] } });
  const created = await f.service.createTask(A, f.input("MARK-4"));
  const id = created.request.requestId;
  await f.until(id, waitingApproval);
  await f.service.cancelTask(A, id);
  const done = await f.until(id, (v) => v.status === "cancelled");
  await Bun.sleep(150);
  const after = await f.service.task(A, id);
  expect(after.status).toBe("cancelled");
  expect(notWaiting(after)).toBe(true); // waiters.pending(requestId) feeds the status; it is not exposed on the service
  expect(f.driverCalls).toHaveLength(0);
  f.clean(done, after);
}, 60_000);

test("4b cancelling a task cancels the background watches it created and publishes the change", async () => {
  const f = await fixture({ scripts: { "MARK-4B": [create("MARK-4B")] } });
  const created = await f.service.createTask(A, f.input("MARK-4B"));
  const id = created.request.requestId;
  await f.until(id, waitingApproval);
  const events: Array<{ type: string; watchId?: string; status?: string }> = [];
  f.service.setWatchObserver((_userId, event) => events.push(event as never));
  const { record } = f.service.watches().create({
    userId: A, ownerAccountId: A, agentId: created.request.agent.agentId,
    title: "等待中的后台监控",
    probe: { kind: "agent_check", instruction: "check" },
    onWake: { message: "report", includePayload: false },
    destination: { kind: "task_page" },
    createdFromRequestId: id,
  });
  await f.service.cancelTask(A, id);
  await f.until(id, (v) => v.status === "cancelled");
  expect(f.service.watches().get(A, record.watchId)?.status).toBe("cancelled");
  expect(f.service.watches().get(A, record.watchId)?.nextCheckAt).toBeNull();
  expect(events.some((e) => e.type === "watch.changed" && e.watchId === record.watchId && e.status === "cancelled")).toBe(true);
  f.service.setWatchObserver(null);
}, 60_000);

test("5 absent account denies the captured run; activation permits a fresh admission", async () => {
  const f = await fixture({ scripts: { "MARK-5": [SEARCH] }, connect: [] });
  const created = await f.service.createTask(A, f.input("MARK-5"));
  const id = created.request.requestId;
  const waiting = await f.until(id, (v) => v.status === "completed");
  expect(JSON.stringify(await f.service.trace(A, id, { after: 0, limit: 500 }))).toContain("personal_authority_changed");
  expect(f.driverCalls).toHaveLength(0);
  f.connect("dws");
  const current = await f.service.task(A, id);
  await expect(f.service.resumeTask(A, id, current.request.revision)).rejects.toMatchObject({ code: "CONFLICT" });
  const fresh = await f.service.createTask(A, f.input("MARK-5"));
  const done = await f.until(fresh.request.requestId, (v) => v.status === "completed");
  expect(f.driverCalls).toHaveLength(1);
  f.clean(waiting, done, f.modelResults("MARK-5"));
}, 60_000);

test("6 conflicts: duplicate approve with a stale revision and approve after cancel never execute again", async () => {
  const f = await fixture({ scripts: { "MARK-6": [create("MARK-6")], "MARK-6B": [create("MARK-6B")] } });
  const created = await f.service.createTask(A, f.input("MARK-6"));
  const id = created.request.requestId;
  const waiting = await f.until(id, waitingApproval);
  const approval = waiting.approvals[0]!;
  await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve");
  await f.until(id, (v) => v.status === "completed");
  expect(f.driverCalls).toHaveLength(1);
  const errors: unknown[] = [];
  for (const revision of [approval.revision, approval.revision + 1]) {
    const error = await f.service.decideApproval(A, id, approval.approvalId, revision, "approve").catch((e) => e);
    expect(error).toMatchObject({ code: "CONFLICT" });
    errors.push(String((error as Error).message));
  }
  await Bun.sleep(100);
  expect(f.driverCalls).toHaveLength(1);
  // Approve after cancel.
  const second = await f.service.createTask(A, f.input("MARK-6B"));
  const id2 = second.request.requestId;
  const waiting2 = await f.until(id2, waitingApproval);
  const approval2 = waiting2.approvals[0]!;
  await f.service.cancelTask(A, id2);
  const refused = await f.service.decideApproval(A, id2, approval2.approvalId, approval2.revision, "approve").catch((e) => e);
  expect(refused).toBeInstanceOf(Error);
  errors.push(String((refused as Error).message));
  await f.until(id2, (v) => v.status === "cancelled");
  await Bun.sleep(150);
  expect(f.driverCalls).toHaveLength(1);
  f.clean(errors, await f.service.task(A, id), await f.service.task(A, id2));
}, 60_000);

test("7 two users, same Agent, concurrently: separate operations, approvals and results; no cross access or markers", async () => {
  const f = await fixture({
    scripts: { "MARK-UA": [create("MARK-UA")], "MARK-UB": [create("MARK-UB")] },
    connect: [["dws", A], ["dws", B]],
  });
  const [ta, tb] = await Promise.all([f.service.createTask(A, f.input("MARK-UA", A)), f.service.createTask(B, f.input("MARK-UB", B))]);
  const ida = ta.request.requestId, idb = tb.request.requestId;
  expect(ida).not.toBe(idb);
  const [wa, wb] = await Promise.all([f.until(ida, waitingApproval, A), f.until(idb, waitingApproval, B)]);
  expect(wa.approvals[0]!.approvalId).not.toBe(wb.approvals[0]!.approvalId);
  // B cannot read, approve, reject, resume or cancel A's task (and vice versa).
  await expect(f.service.task(B, ida)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(f.service.decideApproval(B, ida, wa.approvals[0]!.approvalId, wa.approvals[0]!.revision, "approve")).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(f.service.decideApproval(B, ida, wa.approvals[0]!.approvalId, wa.approvals[0]!.revision, "reject")).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(f.service.resumeTask(B, ida, wa.request.revision)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(f.service.cancelTask(B, ida)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(f.service.decideApproval(A, idb, wb.approvals[0]!.approvalId, wb.approvals[0]!.revision, "approve")).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(f.driverCalls).toHaveLength(0);
  expect((await f.service.task(A, ida)).status).toBe("waiting_for_approval");
  // A approves only their own; B's stays waiting.
  await f.service.decideApproval(A, ida, wa.approvals[0]!.approvalId, wa.approvals[0]!.revision, "approve");
  const da = await f.until(ida, (v) => v.status === "completed", A);
  await Bun.sleep(100);
  expect((await f.service.task(B, idb)).status).toBe("waiting_for_approval");
  expect(f.driverCalls).toHaveLength(1);
  expect(f.driverCalls[0]!.userId).toBe(A);
  await f.service.decideApproval(B, idb, wb.approvals[0]!.approvalId, wb.approvals[0]!.revision, "approve");
  const db = await f.until(idb, (v) => v.status === "completed", B);
  expect(f.driverCalls).toHaveLength(2);
  expect(f.driverCalls.map((c) => c.userId).sort()).toEqual([A, B].sort());
  expect(JSON.stringify(f.driverCalls.find((c) => c.userId === A))).not.toContain("MARK-UB");
  expect(JSON.stringify(f.driverCalls.find((c) => c.userId === B))).not.toContain("MARK-UA");
  expect(JSON.stringify([wa, da, f.modelResults("MARK-UA"), f.requests.get("MARK-UA")!.map((r) => r.messages)])).not.toContain("MARK-UB");
  expect(JSON.stringify([wb, db, f.modelResults("MARK-UB"), f.requests.get("MARK-UB")!.map((r) => r.messages)])).not.toContain("MARK-UA");
  f.clean(wa, wb, da, db, f.modelResults("MARK-UA"), f.modelResults("MARK-UB"));
}, 90_000);

test("8 production default driver: approved write fails provider-unavailable with safe text only", async () => {
  const f = await fixture({ scripts: { "MARK-8": [create("MARK-8")] }, driver: "default" });
  expect(typeof unavailablePersonalActionDriver.execute).toBe("function");
  const created = await f.service.createTask(A, f.input("MARK-8"));
  const id = created.request.requestId;
  const waiting = await f.until(id, waitingApproval);
  const approval = waiting.approvals[0]!;
  await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve");
  const done = await f.until(id, (v) => v.status === "completed" || v.status === "failed");
  expect(done.status).toBe("completed");
  const results = f.modelResults("MARK-8");
  expect(results).toHaveLength(1);
  expect(results[0]).toContain('"status": "failed"'); // Runtime redacts the code (personal_call_redacted); the default driver was the one that ran
  expect(f.driverCalls).toHaveLength(0);
  expect(results[0]).not.toContain('"status": "denied"');
  f.clean(waiting, done, results);
}, 60_000);

const waitingInput = (v: PersonalTaskView) => v.status === "waiting_for_input";
const slotCount = (root: string, id: string) => {
  const db = new Database(join(root, "control/personal-tools.sqlite"), { readonly: true });
  try { return (db.query("SELECT count(*) AS n FROM personal_runtime_slots WHERE request_id=?").get(id) as { n: number }).n; } finally { db.close(); }
};

test("9 waiting for input: the answer resumes the SAME run with the same binding, one execute, completes", async () => {
  const f = await fixture({ scripts: { "MARK-9": [ASK, SEARCH] } });
  const created = await f.service.createTask(A, f.input("MARK-9"));
  const id = created.request.requestId;
  const waiting = await f.until(id, waitingInput);
  expect(waiting.question).toContain("Which project?"); // the Runtime's own suspension text, only while parked
  for (const secret of f.captured) expect(waiting.question).not.toContain(secret);
  expect((await f.service.tasks(A, 10)).find((t) => t.request.requestId === id)!.question).toBe(waiting.question);
  expect(f.driverCalls).toHaveLength(0);
  expect(f.side.runtimeSlotPhase(A, id)).toBe("bound"); // alive: binding, slot and tracker stay
  await Bun.sleep(60);
  const replied = await f.service.replyTask(A, id, waiting.request.revision, "Project Orion");
  expect(replied.question).toBeNull(); // cleared on reply
  const done = await f.until(id, (v) => v.status === "completed");
  expect(done.question).toBeNull();
  expect(f.runResults).toHaveLength(2);
  expect(f.runResults[1]).toBe(f.runResults[0]!); // same Runtime run id: the reply resumed the parked run
  expect(f.runInputs[1]!.correlationId).toBe(`${f.runInputs[0]!.correlationId}:reply:1`);
  expect(f.runInputs[1]!.sessionScopeId).toBe(f.runInputs[0]!.sessionScopeId);
  expect(f.runInputs[1]!.message).toBe("Project Orion");
  expect(f.hookResults.length).toBeGreaterThanOrEqual(2); // hook is called again for the resumed execution
  const refs = new Set(f.hookResults.map((h) => h.result?.binding.admissionRef));
  expect(refs.size).toBe(1); // same binding served, never re-bound
  expect(new Set(f.hookResults.map((h) => h.runId))).toEqual(new Set([f.runResults[0]!]));
  expect(slotCount(f.root, id)).toBe(1);
  expect(f.driverCalls).toHaveLength(1);
  expect(f.driverCalls[0]!.action).toMatchObject({ actionId: "dws.doc.search" });
  expect(f.side.runtimeSlotPhase(A, id)).toBe("closed");
  f.clean(waiting, done, f.modelResults("MARK-9"));
}, 60_000);

test("9b an unlimited hook deadline stays unlimited after a reply", async () => {
  const f = await fixture({ scripts: { "MARK-9B": [ASK, SEARCH] } });
  const created = await f.service.createTask(A, f.input("MARK-9B"));
  const id = created.request.requestId;
  const waiting = await f.until(id, waitingInput);
  await Bun.sleep(300);
  const before = f.hookResults.length;
  await f.service.replyTask(A, id, waiting.request.revision, "Project Orion");
  await f.until(id, (v) => v.status === "completed");
  const first = f.hookResults[0]!.result!.deadlineAt, resumed = f.hookResults[before]!.result!.deadlineAt;
  expect(first).toBeNull();
  expect(resumed).toBeNull();
  expect(f.runInputs.every(input => input.limits?.max_wall_seconds === undefined)).toBe(true);
}, 60_000);

test("10 reply conflicts: not waiting, stale revision; another user sees NOT_FOUND", async () => {
  const f = await fixture({ scripts: { "MARK-10A": [create("MARK-10A")], "MARK-10B": [ASK] } });
  const running = await f.service.createTask(A, f.input("MARK-10A"));
  const approvalWait = await f.until(running.request.requestId, waitingApproval);
  await expect(f.service.replyTask(A, running.request.requestId, approvalWait.request.revision, "x")).rejects.toMatchObject({ code: "CONFLICT" });
  const created = await f.service.createTask(A, f.input("MARK-10B"));
  const id = created.request.requestId;
  const waiting = await f.until(id, waitingInput);
  await expect(f.service.replyTask(A, id, waiting.request.revision + 1, "x")).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(f.service.replyTask(B, id, waiting.request.revision, "x")).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect((await f.service.task(A, id)).status).toBe("waiting_for_input"); // refused replies change nothing
  expect(f.runResults).toHaveLength(1);
  await f.service.replyTask(A, id, waiting.request.revision, "Orion");
  await expect(f.service.replyTask(A, id, waiting.request.revision, "again")).rejects.toMatchObject({ code: "CONFLICT" }); // only one answer per wait
  await f.until(id, (v) => v.status === "completed");
  await expect(f.service.replyTask(A, id, waiting.request.revision, "late")).rejects.toMatchObject({ code: "CONFLICT" });
}, 60_000);

test("11 cancel while waiting for input: cancelled, binding ended, slot fenced, reply refused", async () => {
  const f = await fixture({ scripts: { "MARK-11": [ASK] } });
  const created = await f.service.createTask(A, f.input("MARK-11"));
  const id = created.request.requestId;
  const waiting = await f.until(id, waitingInput);
  await f.service.cancelTask(A, id);
  const after = await f.until(id, (v) => v.status === "cancelled");
  expect(after.approvals).toEqual([]);
  expect(after.question).toBeNull(); // cleared on finish
  await f.until(id, () => f.side.runtimeSlotPhase(A, id) === "closed");
  expect(f.side.runtimeSlotPhase(A, id)).toBe("closed");
  expect(f.runtimeObservations).toEqual({ resolutions: 1, active: 0, statusWhileActive: 0 });
  expect(f.side.snapshots().get(id)).toBeNull();
  await expect(f.service.replyTask(A, id, after.request.revision, "x")).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(f.service.replyTask(A, id, waiting.request.revision, "x")).rejects.toMatchObject({ code: "CONFLICT" });
  expect(f.runResults).toHaveLength(1);
  expect(f.driverCalls).toHaveLength(0);
}, 60_000);

test("12 a rejected approval stays visible as rejected", async () => {
  const f = await fixture({ scripts: { "MARK-12": [create("MARK-12")] } });
  const created = await f.service.createTask(A, f.input("MARK-12"));
  const id = created.request.requestId;
  const waiting = await f.until(id, waitingApproval);
  await f.service.decideApproval(A, id, waiting.approvals[0]!.approvalId, waiting.approvals[0]!.revision, "reject");
  const done = await f.until(id, (v) => v.status === "completed");
  expect(done.approvals.map((a) => a.state)).toEqual(["rejected"]);
}, 60_000);

test("13 result: a completed run exposes its sanitized final text; every other state has none", async () => {
  const dirty = "Final\u0007 answer " + "a".repeat(40) + " end\u0085";
  const f = await fixture({ scripts: { "MARK-13": [], "MARK-Q13": [ASK], "MARK-L13": [], "MARK-E13": [] },
    finals: { "MARK-13": dirty, "MARK-L13": "```text\n" + "lorem ipsum ".repeat(3000) + "\n```", "MARK-E13": "   \u0007  " } });
  const before = Date.now();
  const created = await f.service.createTask(A, f.input("MARK-13"));
  const done = await f.until(created.request.requestId, (v) => v.status === "completed");
  expect(done.result).not.toBeNull();
  expect(done.result!.text).toBe("Final answer " + "a".repeat(40) + " end");
  expect(done.result!.completedAt).toBeGreaterThanOrEqual(before);
  expect(done.result!.completedAt).toBeLessThanOrEqual(Date.now());
  expect(done.attention).toBeNull();
  expect(done.title).toBe("Task MARK-13");
  expect((await f.service.tasks(A, 10)).find((t) => t.request.requestId === done.request.requestId)!.result).toEqual(done.result);
  f.clean(done);
  // bounded
  const long = await f.service.createTask(A, f.input("MARK-L13"));
  const longDone = await f.until(long.request.requestId, (v) => v.status === "completed");
  expect(Array.from(longDone.result!.text).length).toBe(20_000);
  // a blank final text is no result
  const blank = await f.service.createTask(A, f.input("MARK-E13"));
  expect((await f.until(blank.request.requestId, (v) => v.status === "completed")).result).toBeNull();
  // parked and cancelled tasks carry no result
  const asked = await f.service.createTask(A, f.input("MARK-Q13"));
  const waiting = await f.until(asked.request.requestId, waitingInput);
  expect(waiting.result).toBeNull();
  await f.service.cancelTask(A, asked.request.requestId);
  const cancelled = await f.until(asked.request.requestId, (v) => v.status === "cancelled");
  expect(cancelled.result).toBeNull();
}, 60_000);

test("14 attention follows the status: reply, confirm, account, otherwise null", async () => {
  const f = await fixture({ scripts: { "MARK-A14": [ASK], "MARK-B14": [create("MARK-B14")], "MARK-C14": [SEARCH] }, connect: [] });
  const ask = await f.service.createTask(A, f.input("MARK-A14"));
  expect((await f.until(ask.request.requestId, waitingInput)).attention).toBe("reply");
  f.connect("dws");
  const approve = await f.service.createTask(A, f.input("MARK-B14"));
  expect((await f.until(approve.request.requestId, waitingApproval)).attention).toBe("confirm");
  await f.service.cancelTask(A, approve.request.requestId);
  expect((await f.until(approve.request.requestId, (v) => v.status === "cancelled")).attention).toBeNull();
  // An uncaptured account is denied in this run; no pending account action is offered.
  const other = await f.service.createTask(B, f.input("MARK-C14", B));
  expect((await f.until(other.request.requestId, (v) => v.status === "completed", B)).attention).toBeNull();
  expect(JSON.stringify(await f.service.trace(B, other.request.requestId, { after: 0, limit: 500 }))).toContain("personal_authority_changed");
  const statuses: PersonalTaskView["status"][] = ["waiting_for_account", "waiting_for_approval", "waiting_for_input", "queued", "running", "completed", "failed", "cancelled", "unknown", "unavailable"];
  expect(statuses.map(taskAttention)).toEqual(["account", "confirm", "reply", null, null, null, null, null, null, null]);
  expect(statuses.map((s) => (["attention", "running", "done"] as const).filter((x) => taskMatchesFilter(s, x)))).toEqual([
    ["attention"], ["attention"], ["attention"], ["running"], ["running"], ["done"], ["done"], ["done"], ["running"], ["done"]]);
  expect(statuses.every((s) => taskMatchesFilter(s, "all"))).toBe(true);
}, 60_000);

test("15 title is the first non-blank line, cleaned and bounded", () => {
  expect(taskTitle("Summarize the roadmap")).toBe("Summarize the roadmap");
  expect(taskTitle("\n  \n  First line  \nsecond line")).toBe("First line");
  expect(taskTitle("a\u0007b\tc   d")).toBe("ab c d");
  const long = taskTitle("x".repeat(500));
  expect(Array.from(long).length).toBe(80);
  expect(long.endsWith("…")).toBe(true);
  expect(taskTitle("\u0007\u0007\n \n")).toBe("任务");
});

test("16 filters and summary count only the caller's tasks", async () => {
  const f = await fixture({ scripts: { "MARK-A16": [ASK], "MARK-B16": [create("MARK-B16")], "MARK-C16": [], "MARK-D16": [], "MARK-X16": [] }, connect: [["dws", A], ["dws", B]] });
  const a = await f.service.createTask(A, f.input("MARK-A16"));
  const b = await f.service.createTask(A, f.input("MARK-B16"));
  const c = await f.service.createTask(A, f.input("MARK-C16"));
  const d = await f.service.createTask(A, f.input("MARK-D16"));
  const x = await f.service.createTask(B, f.input("MARK-X16", B));
  await f.until(a.request.requestId, waitingInput);
  await f.until(b.request.requestId, waitingApproval);
  await f.until(c.request.requestId, (v) => v.status === "completed");
  await f.until(d.request.requestId, (v) => v.status === "completed");
  await f.until(x.request.requestId, (v) => v.status === "completed", B);
  await f.service.cancelTask(A, d.request.requestId);
  await f.until(d.request.requestId, (v) => v.status === "completed" || v.status === "cancelled");
  const ids = async (filter?: "all" | "attention" | "running" | "done", limit = 20) =>
    (await f.service.tasks(A, limit, ...(filter === undefined ? [] : [filter]))).map((t) => t.request.requestId).sort();
  const sorted = (...tasks: Array<{ request: { requestId: string } }>) => tasks.map((t) => t.request.requestId).sort();
  expect(await ids()).toEqual(sorted(a, b, c, d));
  expect(await ids("all")).toEqual(sorted(a, b, c, d));
  expect(await ids("attention")).toEqual(sorted(a, b));
  expect(await ids("running")).toEqual([]);
  expect(await ids("done")).toEqual(sorted(c, d));
  expect(await ids("done", 1)).toHaveLength(1);
  expect(await f.service.taskSummary(A)).toEqual({ all: 4, attention: 2, running: 0, done: 2 });
  expect(await f.service.taskSummary(B)).toEqual({ all: 1, attention: 0, running: 0, done: 1 });
  expect(await f.service.taskSummary("33333333-3333-4333-8333-333333333333")).toEqual({ all: 0, attention: 0, running: 0, done: 0 });
}, 60_000);

// ---- step trace (src/trace): the debugging record of what a task did and why it stopped

const kinds = (steps: Array<{ kind: string }>) => steps.map((step) => step.kind);
/** `expected` appear in this order (other steps may sit between them). */
function inOrder(actual: string[], expected: string[]) {
  let at = -1;
  for (const kind of expected) { const next = actual.indexOf(kind, at + 1); expect(`${kind}@${next > at}`).toBe(`${kind}@true`); at = next; }
}
const traceOf = async (f: Awaited<ReturnType<typeof fixture>>, id: string, user = A) => (await f.service.trace(user, id, { after: 0, limit: 500 })).steps;

test("17 trace: a completed task records host, Runtime and operation steps in order, in an owner-only local file", async () => {
  const f = await fixture({ scripts: { "MARK-17": [READ_FILE, SEARCH] } });
  const created = await f.service.createTask(A, f.input("MARK-17"));
  const id = created.request.requestId;
  await f.until(id, (v) => v.status === "completed");
  const steps = await traceOf(f, id);
  inOrder(kinds(steps), ["task.admitted", "run.prepared", "run.bound", "run.started", "model.requested", "model.tool.request.completed", "tool.completed",
    "authorize.allow", "operation.started", "operation.completed", "run.completed", "run.settled", "task.finished"]);
  expect(steps.map((step) => step.seq)).toEqual(steps.map((_, index) => index + 1));
  expect(steps[0]).toMatchObject({ origin: "host", kind: "task.admitted", detail: { input: "Task MARK-17", mode: "in_process" } });
  expect(steps[1]).toMatchObject({ origin: "host", kind: "authority.resolved", detail: { principal: { kind: "account", account_id: A }, requester: { kind: "account", account_id: A } } });
  expect(steps.find((step) => step.kind === "authorize.allow")!.detail).toMatchObject({ action: "dws.doc.search", approval_class: expect.any(String) });
  const call = steps.find((step) => step.kind === "model.tool.request.completed")!;
  expect(call).toMatchObject({ origin: "runtime", detail: { name: "read_file", arguments: { path: "seed.txt" } } });
  expect(steps.find((step) => step.kind === "operation.completed")).toMatchObject({ origin: "host", level: "info", detail: { action: "dws.doc.search", outcome: "completed" } });
  expect(steps.at(-1)).toMatchObject({ kind: "task.finished", level: "info", title: "本轮运行已结束", detail: { final: "completed", reason: "completed" } });
  expect(steps.filter((step) => step.level === "error")).toEqual([]);
  // The same steps are a plain local file, readable without the service.
  const file = join(f.root, "traces", "personal", A, `${id}.jsonl`);
  const lines = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { seq: number; kind: string });
  expect(lines.map((line) => line.kind)).toEqual(kinds(steps));
  expect(statSync(file).mode & 0o777).toBe(0o600);
  // Paging, and nobody else's task.
  const page = await f.service.trace(A, id, { after: 2, limit: 3 });
  expect(page).toMatchObject({ taskId: id, nextAfter: 5, hasMore: true, total: steps.length });
  expect(page.steps.map((step) => step.seq)).toEqual([3, 4, 5]);
  await expect(f.service.trace(B, id, { after: 0, limit: 10 })).rejects.toMatchObject({ code: "NOT_FOUND" });
  // No admission ref or proof digest ever reaches the trace, and the data root is masked.
  const text = readFileSync(file, "utf8");
  for (const secret of f.captured) expect(text).not.toContain(secret);
  expect(text).not.toMatch(/admissionRef|proofDigest|vox-inprocess/);
  expect(text).not.toContain(f.root);
}, 60_000);

test("18 trace: a failing run keeps its reason: the Runtime's error, the masked message and the final reason code", async () => {
  const f = await fixture({ scripts: { "MARK-18": [READ_FILE, { tool: "fail", args: { message: "upstream 502 for Bearer abcdefgh12345678XYZ" } }] } });
  const created = await f.service.createTask(A, f.input("MARK-18"));
  const id = created.request.requestId;
  const view = await f.until(id, (v) => v.status === "failed");
  f.clean(view); // the view still says only `failed`
  const steps = await traceOf(f, id);
  inOrder(kinds(steps), ["task.admitted", "run.started", "model.error", "run.failed", "run.settled", "task.finished"]);
  const failed = steps.find((step) => step.kind === "run.failed")!;
  expect(failed).toMatchObject({ origin: "runtime", level: "error", title: "运行失败：provider_stream_failed" });
  expect(String(failed.detail!.message)).toContain("upstream 502");
  expect(JSON.stringify(steps)).not.toContain("abcdefgh12345678XYZ");
  expect(steps.at(-1)).toMatchObject({ kind: "task.finished", level: "error", title: "任务失败：provider_stream_failed", detail: { final: "failed", reason: "provider_stream_failed" } });
}, 60_000);

test("19 trace: a task that cannot start says why (Agent revision no longer runnable)", async () => {
  const f = await fixture({ scripts: {} });
  const input = f.input("MARK-19");
  const created = await f.service.createTask(A, { ...input, agent: { ...input.agent, revision: input.agent.revision + 7 } });
  expect(created.status).toBe("failed");
  const steps = await traceOf(f, created.request.requestId);
  expect(kinds(steps)).toEqual(["task.admitted", "authority.resolved", "run.prepare_failed", "task.finished"]);
  expect(steps[2]).toMatchObject({ level: "error", title: "无法准备运行：personal_agent_unavailable", detail: { code: "personal_agent_unavailable" } });
  expect(steps[3]).toMatchObject({ level: "error", detail: { final: "failed", reason: "personal_agent_unavailable" } });
});

test("20 trace: question, reply and cancel are recorded; a resumed run adds no duplicate Runtime steps", async () => {
  const f = await fixture({ scripts: { "MARK-20": [ASK, SEARCH], "MARK-21": [ASK] } });
  const created = await f.service.createTask(A, f.input("MARK-20"));
  const id = created.request.requestId;
  const waiting = await f.until(id, (v) => v.status === "waiting_for_input");
  inOrder(kinds(await traceOf(f, id)), ["run.suspended", "run.settled", "task.waiting_for_input"]);
  await f.service.replyTask(A, id, waiting.request.revision, "Project Apollo");
  await f.until(id, (v) => v.status === "completed");
  const steps = await traceOf(f, id);
  inOrder(kinds(steps), ["task.waiting_for_input", "task.reply", "operation.completed", "run.completed", "task.finished"]);
  expect(steps.find((step) => step.kind === "task.reply")).toMatchObject({ detail: { text: "Project Apollo" } });
  const sequences = steps.filter((step) => step.origin === "runtime" && step.runtimeSequence !== undefined).map((step) => `${step.kind}:${step.runtimeSequence}`);
  expect(new Set(sequences).size).toBe(sequences.length);
  expect(steps.filter((step) => step.kind === "run.suspended")).toHaveLength(1);

  const second = await f.service.createTask(A, f.input("MARK-21"));
  await f.until(second.request.requestId, (v) => v.status === "waiting_for_input");
  await f.service.cancelTask(A, second.request.requestId);
  await f.until(second.request.requestId, (v) => v.status === "cancelled");
  const cancelled = await traceOf(f, second.request.requestId);
  inOrder(kinds(cancelled), ["task.cancel_requested", "task.finished"]);
  expect(cancelled.at(-1)).toMatchObject({ level: "warn", detail: { final: "cancelled", reason: "owner_cancelled" } });
}, 60_000);

test("21 trace: a failed personal operation and the approval around it are recorded", async () => {
  const f = await fixture({ scripts: { "MARK-22": [create("MARK-22")] }, driver: "default" });
  const created = await f.service.createTask(A, f.input("MARK-22"));
  const id = created.request.requestId;
  const waiting = await f.until(id, waitingApproval);
  expect(kinds(await traceOf(f, id))).toContain("task.waiting_for_approval");
  const approval = waiting.approvals[0]!;
  await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve");
  await f.until(id, (v) => v.status === "completed" || v.status === "failed");
  const steps = await traceOf(f, id);
  inOrder(kinds(steps), ["task.waiting_for_approval", "approval.approved", "authorize.allow", "operation.started", "operation.failed", "task.finished"]);
  expect(steps.find((step) => step.kind === "operation.failed")).toMatchObject({ level: "error", detail: { action: "dws.todo.self.create", error_code: "dws_not_ready" } });
}, 60_000);


test("question card choices resume the same task once and old buttons cannot answer a later question", async () => {
  const choice = { tool: "ask" as const, args: { prompt: "确认创建？", choices: [{ label: "确认创建" }, { label: "取消" }] } };
  const f = await fixture({ scripts: { "CARD-CHOICES": [choice, choice] } });
  const created = await f.service.createTask(A, f.input("CARD-CHOICES"));
  const id = created.request.requestId;
  await f.until(id, waitingInput);
  const log = new RunEventLog(f.root);
  const interaction = () => {
    const question = log.readPage(id, 0, 1000).events.findLast(row => row.event.kind === "question")?.event;
    expect(question?.kind).toBe("question");
    if (question?.kind !== "question") throw Error("missing question");
    expect(question.interaction?.choices).toEqual(["确认创建", "取消"]);
    return question.interaction!;
  };
  const first = interaction();
  await expect(f.service.replyQuestionChoice(B, id, first.token, 0)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(f.service.replyQuestionChoice(A, id, randomUUID(), 0)).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(f.service.replyQuestionChoice(A, id, first.token, 2)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect((await f.service.task(A, id)).status).toBe("waiting_for_input");
  await f.service.replyQuestionChoice(A, id, first.token, 0);
  await expect(f.service.replyQuestionChoice(A, id, first.token, 0)).rejects.toMatchObject({ code: "CONFLICT" });
  await f.until(id, waitingInput);
  const second = interaction();
  expect(second.token).not.toBe(first.token);
  await expect(f.service.replyQuestionChoice(A, id, first.token, 0)).rejects.toMatchObject({ code: "CONFLICT" });
  expect((await f.service.task(A, id)).status).toBe("waiting_for_input");
  await f.service.replyQuestionChoice(A, id, second.token, 1);
  await f.until(id, view => view.status === "completed");
  expect(new Set(f.runResults).size).toBe(1);
  expect(f.runInputs.slice(1).map(input => input.message)).toEqual(["确认创建", "取消"]);
}, 60_000);

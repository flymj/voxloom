// V4: end-to-end qualification of personal task start, confirm and resume.
// Real in-process RuntimeHost + PersonalToolsService + real control store; only the model and the driver are fakes.
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { llmGateway } from "@aerie/agent-core";
import type { PersonalExecutionPort } from "@aerie/agent-core/general-personal-tools";
import type { PersonalActionDriver } from "../src/accounts/personal-tools/action-driver.ts";
import { unavailablePersonalActionDriver } from "../src/accounts/personal-tools/action-driver.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import type { PersonalTaskView } from "../src/accounts/personal-tools/http-contract.ts";
import type { PersonalProvider } from "../src/accounts/personal-tools/model.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

const A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222";
const identity = { subjectId: "person", organizationId: "org", displayName: "Alice" };
const SEED = "SEED-CONTENT-7f3a";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type Step = { tool: "read_file" | "personal"; args: Record<string, unknown> };
const READ_FILE: Step = { tool: "read_file", args: { path: "seed.txt" } };
const SEARCH: Step = { tool: "personal", args: { actionId: "dws.doc.search", arguments: { query: "roadmap" } } };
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

async function fixture(options: { scripts: Record<string, Step[]>; connect?: Array<[PersonalProvider, string]>; driver?: "fake" | "default" }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-task-flow-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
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
      const base = join(paths.resourceWorkspacesDir, "personal");
      try { for (const dir of readdirSync(base)) { mkdirSync(join(base, dir, "runtime-root"), { recursive: true }); writeFileSync(join(base, dir, "runtime-root", "seed.txt"), SEED); } } catch { /* none yet */ }
      const text = JSON.stringify(request.messages);
      const marker = Object.keys(options.scripts).find((m) => text.includes(m));
      if (!marker) { yield* answer; return; }
      requests.set(marker, [...(requests.get(marker) ?? []), request]);
      const index = request.messages.filter((m) => m.role === "tool").length;
      const step = options.scripts[marker]![index];
      if (!step) { yield* answer; return; }
      const names = request.tool_schemas.map(schemaName);
      const name = step.tool === "personal" ? names.find((n) => n.startsWith("personal_tools_execute")) : "read_file";
      expect(name).toBeDefined();
      yield* toolCall(name!, step.args, `call-${marker}-${index}`);
    },
  };
  const driverCalls: Array<{ userId: string; action: unknown }> = [];
  const fake: PersonalActionDriver = {
    async *execute(input) { driverCalls.push({ userId: input.userId, action: input.action }); yield { kind: "completed", payload: { ok: true } }; },
  };
  let host: RuntimeHost | null = null;
  const runInputs: Array<{ requestedCapabilities: unknown }> = [];
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search", "dws.todo.self.create"] }),
    execution: {
      paths,
      // Observation only: the input is forwarded untouched.
      runtime: async () => ({
        run: (...a: Parameters<RuntimeHost["run"]>) => { runInputs.push({ requestedCapabilities: a[0].requestedCapabilities }); return host!.run(...a); },
        runStatus: (id: string) => host!.runStatus(id),
        cancelCodingTask: (...a: Parameters<RuntimeHost["cancelCodingTask"]>) => host!.cancelCodingTask(...a),
      }) as never,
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
  const hook: typeof inner.generalPersonalTools = async (run, signal) => { const r = await inner.generalPersonalTools(run, signal); scan(r); return r; };
  host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway, personalExecution: port, generalPersonalTools: hook });
  cleanups.push(() => host!.close());
  const side = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => side.close());
  const connect = (provider: PersonalProvider, user = A) => {
    const claim = side.claimProvider(user, provider, "auth");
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
  return { service, requests, driverCalls, runInputs, captured, connect, input, until, modelResults, clean };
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

test("5 account not connected: waiting_for_account, then activate + resume proceeds to completed", async () => {
  const f = await fixture({ scripts: { "MARK-5": [SEARCH] }, connect: [] });
  const created = await f.service.createTask(A, f.input("MARK-5"));
  const id = created.request.requestId;
  const waiting = await f.until(id, (v) => v.status === "waiting_for_account");
  expect(f.driverCalls).toHaveLength(0);
  f.connect("dws");
  const current = await f.service.task(A, id);
  await f.service.resumeTask(A, id, current.request.revision);
  const done = await f.until(id, (v) => v.status === "completed");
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

import {installBuiltinFixture,removeBuiltinFixture} from './helpers/plugin-builtins.ts';
// V3: PersonalToolsService + real in-process RuntimeHost + scripted model gateway + fake driver.
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { llmGateway } from "@aerie/agent-core";
import type { GeneralPersonalToolsRunRef } from "@aerie/agent-core/general-personal-tools";
import type { PersonalActionDriver } from "../src/accounts/personal-tools/action-driver.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { PersonalHttp } from "../src/accounts/personal-tools/http.ts";
import type { PersonalTaskView } from "../src/accounts/personal-tools/http-contract.ts";
import type { PersonalProvider } from "../src/accounts/personal-tools/model.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

const A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222";
const identity = { subjectId: "person", organizationId: "org", displayName: "Alice" };
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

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
const schemaName = (schema: unknown): string => { const s = schema as { function?: { name?: string }; name?: string }; return String(s.function?.name ?? s.name ?? ""); };

async function fixture(options: { call?: { actionId: string; arguments: Record<string, unknown> } | null; connect?: PersonalProvider[]; noRuntimeCancel?: boolean; runtimeCancel?: () => Promise<void>; settlement?: { status: "partial" | "failed" | "cancelled"; reason: string; text: string; reasonField?: "code" } } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-service-runtime-")));
  cleanups.push(() => removeBuiltinFixture(root));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture:model", instructions: "Be brief." });
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const requests: llmGateway.ModelRequest[] = [];
  const call = options.call === undefined ? { actionId: "a1.workitem.get", arguments: { id: "WI-1" } } : options.call;
  const gateway: llmGateway.ModelGateway = {
    async *astream(request) {
      requests.push(request);
      const name = request.tool_schemas.map(schemaName).find((n) => n.startsWith("personal_tools_execute"));
      if (call && name && !request.messages.some((m) => m.role === "tool")) yield* toolCall(name, call, "call-1");
      else yield* answer;
    },
  };
  const driverCalls: unknown[] = [];
  const driver: PersonalActionDriver = {
    async *execute(input) { driverCalls.push(input.action); yield { kind: "completed", payload: { ok: true } }; },
  };
  let host: RuntimeHost | null = null;
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["a1.workitem.get", "dws.todo.self.create"] }),
    execution: { paths, inProcessForTests: { runtime: async () => options.settlement ? {
      run: async (input: { correlationId: string }, opts: { onEvent?: (event: Record<string, unknown>) => void }) => {
        const value = options.settlement!;
        opts.onEvent?.({ type: `run.${value.status}`, sequence: 1, occurred_at: Date.now() / 1000, data: { [value.reasonField ?? "reason"]: value.reason, final_answer: value.text } });
        return { correlationId: input.correlationId, runtimeSessionId: "settled-session", runtimeRunId: "settled-run", status: value.status === "cancelled" ? "failed" as const : value.status, resultText: value.text, errorText: "" };
      }, runStatus: async () => options.settlement!.status, cancelCodingTask: async () => {},
    } : options.noRuntimeCancel || options.runtimeCancel ? { run: (...a: Parameters<RuntimeHost["run"]>) => host!.run(...a), runStatus: (id: string) => host!.runStatus(id), cancelCodingTask: options.runtimeCancel ?? (async () => {}) } : host! }, driver, loadAgent: (_paths, ref) => registry.getAgent(ref.agentId) },
  });
  cleanups.push(() => service.close());
  const hostOptions = service.hostOptions()!;
  const hookCalls: Array<{ run: GeneralPersonalToolsRunRef; result: unknown }> = [];
  const hook: typeof hostOptions.generalPersonalTools = async (run, signal) => {
    const result = await hostOptions.generalPersonalTools(run, signal); hookCalls.push({ run, result }); return result;
  };
  host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway, personalExecution: hostOptions.personalExecution, generalPersonalTools: hook });
  cleanups.push(() => host!.close());
  // Test-only account activation through a second connection to the same private control database.
  const side = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => side.close());
  const connect = (provider: PersonalProvider, user = A) => {
    installBuiltinFixture(side,user,provider);    const claim = side.claimProvider(user, provider, "auth");
    const attempt = randomUUID(); const candidate = side.beginCandidate(claim, attempt);
    side.activateCandidate(claim, attempt, candidate.generation, identity,
      (provider === "a1" ? ["a1", "acode"] as const : ["dws"] as const).map((id) => ({ id, ready: true, reason: null })));
    side.releaseClaim(claim);
  };
  for (const provider of options.connect ?? ["a1", "dws"]) connect(provider);
  const input = (extra: object = {}) => ({ agent: { ownerAccountId: A, agentId: agent.agentId, revision: agent.revision }, input: "Look up WI-1", idempotencyKey: randomUUID(), ...extra });
  const until = async (id: string, pick: (view: PersonalTaskView) => boolean, user = A): Promise<PersonalTaskView> => {
    for (let i = 0; i < 400; i += 1) { const view = await service.task(user, id); if (pick(view)) return view; await Bun.sleep(25); }
    throw new Error("timeout: " + JSON.stringify((await service.task(user, id)).status));
  };
  return { root, paths, registry, agent, service, side, host: host!, hook, hookCalls, driver, requests, driverCalls, connect, input, until };
}

const WRITE = { actionId: "dws.todo.self.create", arguments: { title: "Review WI-1" } };
const toolResults = (f: { requests: llmGateway.ModelRequest[] }) =>
  f.requests.findLast(request => request.purpose !== "completion_confirmation" && request.messages.some(m => m.role === "tool"))!.messages.filter((m) => m.role === "tool").map((m) => String(m.content));

test("channel followups bind task owner and immutable source before same-run delivery", async () => {
  const f = await fixture({ call: null });
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const preparing = Promise.withResolvers<void>(), bindingReady = Promise.withResolvers<void>();
  const calls: unknown[] = [], routed: unknown[] = [], recovered: string[] = [];
  let observer: import("../src/runtime/runtime-host.ts").RuntimeRunOptions | undefined;
  const runtime = {
    run: async (input: {correlationId:string}, options?: import("../src/runtime/runtime-host.ts").RuntimeRunOptions) => {
      observer = options; preparing.resolve(); await bindingReady.promise;
      await options?.onStarted?.({runtimeSessionId:"s",runtimeRunId:"followup-owned-run"}); started.resolve(); await release.promise;
      return {correlationId:input.correlationId,runtimeSessionId:"s",runtimeRunId:"followup-owned-run",status:"completed" as const,resultText:"done",errorText:""};
    }, runStatus: async()=>"running", cancelCodingTask:async()=>{release.resolve();},
    steerRun: async (id:string, input:import("../src/runtime/conversation-followups.ts").ConversationFollowup) => {
      calls.push({id,input});
      await observer?.onFollowupRouted?.({followup_id:input.id,kind:"todo",todo_text:input.text});
      return {status:"accepted" as const,followupId:input.id};
    },
    classifyPausedFollowup: async (_id:string,input:import("../src/runtime/conversation-followups.ts").ConversationFollowup) => ({followup_id:input.id,kind:"todo" as const,todo_text:input.text}),
    recoverFollowup: async (_id:string,input:import("../src/runtime/conversation-followups.ts").ConversationFollowup) => {
      recovered.push(input.id); return {status:"accepted" as const,followupId:input.id,route:{followup_id:input.id,kind:"todo" as const,todo_text:input.text}};
    },
  };
  const service = new PersonalToolsService({platformRoot:f.root,isUserEnabled:()=>true,
    resolveAgent:()=>({revision:1,catalogRevision:1,actionIds:["a1.workitem.get"]}),
    execution:{paths:f.paths,inProcessForTests:{runtime:async()=>runtime},driver:f.driver,loadAgent:(_p,ref)=>f.registry.getAgent(ref.agentId)}});
  cleanups.push(()=>service.close());
  try {
    const task = await service.createTask(A,f.input()); const id = task.request.requestId;
    const source = {id:"source-1",text:" 另外处理 B\n"};
    await preparing.promise;
    expect(await service.steerChannelTask(A,id,source)).toEqual({status:"retry",followupId:source.id});
    expect(calls).toHaveLength(0);
    bindingReady.resolve(); await started.promise;
    await expect(service.steerChannelTask(B,id,source)).rejects.toBeDefined();
    expect(calls).toHaveLength(0);
    expect(await service.steerChannelTask(A,id,source,async route=>{routed.push(route);})).toEqual({status:"accepted",followupId:source.id});
    expect(calls).toEqual([{id:"followup-owned-run",input:source}]);
    expect(routed).toEqual([{followup_id:source.id,kind:"todo",todo_text:source.text}]);
    await expect(service.steerChannelTask(A,id,{...source,text:"changed"})).rejects.toMatchObject({code:"CONFLICT"});
    expect(calls).toHaveLength(1);
    expect(await service.classifyPausedChannelFollowup(A,id,{id:"source-2",text:"C"})).toMatchObject({status:"accepted",route:{kind:"todo",todo_text:"C"}});
    expect(calls).toHaveLength(1);
    release.resolve();
    for (let i=0;i<100 && !["completed","failed","cancelled"].includes((await service.task(A,id)).status);i++) await Bun.sleep(10);
    await service.cancelTask(A, id);
    // This stub never binds a durable Runtime assignment. Closure cannot falsely prove that its input was unconsumed.
    // Revocation must also retain a source that already reached Runtime.
    await expect(service.steerChannelTask(A,id,source,async route=>{routed.push(route);})).rejects.toThrow("followup_receipt_unknown");
    expect(recovered).toEqual([]);
    expect(calls).toHaveLength(1);
  } finally {bindingReady.resolve();release.resolve();}
},60_000);
const SECRET = /admissionRef|proofDigest|credential|vox-inprocess|runtimeAssignment|executionRunId|runtimeRunId/;

test("read action: one run, completes, driver once; replay of the same admission submits nothing", async () => {
  const f = await fixture();
  const body = f.input();
  const created = await f.service.createTask(A, body);
  expect(["running", "waiting_for_account", "waiting_for_approval"]).toContain(created.status);
  const done = await f.until(created.request.requestId, (v) => v.status === "completed");
  expect(f.driverCalls).toHaveLength(1);
  expect(f.requests.some((r) => r.tool_schemas.map(schemaName).some((n) => n.startsWith("personal_tools_execute")))).toBe(true);
  expect(done.approvals).toEqual([]);
  const modelCalls = f.requests.length;
  const replay = await f.service.createTask(A, body);
  expect(replay.request.requestId).toBe(created.request.requestId);
  await Bun.sleep(150);
  expect(f.requests.length).toBe(modelCalls);
  expect(f.driverCalls).toHaveLength(1);
  expect(JSON.stringify(done)).not.toMatch(SECRET);
}, 60_000);

test("the model request carries the Agent instructions and the host note but no ref or credential", async () => {
  const f = await fixture();
  const created = await f.service.createTask(A, f.input());
  await f.until(created.request.requestId, (v) => v.status === "completed");
  const text = JSON.stringify(f.requests.map((r) => r.messages));
  expect(text).toContain("Be brief.");
  expect(text).toContain("personal_tools");
  expect(text).not.toMatch(/admissionRef|proofDigest|vox-inprocess/);
}, 60_000);

test("write action waits for approval; approve runs the driver exactly once; stale and foreign decisions fail", async () => {
  const f = await fixture({ call: WRITE });
  const created = await f.service.createTask(A, f.input());
  const id = created.request.requestId;
  const waiting = await f.until(id, (v) => v.status === "waiting_for_approval" && v.approvals.length === 1);
  expect(f.driverCalls).toHaveLength(0);
  const approval = waiting.approvals[0]!;
  await expect(f.service.decideApproval(B, id, approval.approvalId, approval.revision, "approve")).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(f.service.decideApproval(A, id, approval.approvalId, approval.revision + 1, "approve")).rejects.toMatchObject({ code: "CONFLICT" });
  await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve");
  const done = await f.until(id, (v) => v.status === "completed");
  expect(f.driverCalls).toHaveLength(1);
  await expect(f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve")).rejects.toMatchObject({ code: "CONFLICT" });
  expect(f.driverCalls).toHaveLength(1);
  expect(JSON.stringify([waiting, done])).not.toMatch(SECRET);
  await expect(f.service.task(B, id)).rejects.toMatchObject({ code: "NOT_FOUND" });
}, 60_000);

test("reject denies the tool, the run still ends normally and the driver never runs", async () => {
  const f = await fixture({ call: WRITE });
  const created = await f.service.createTask(A, f.input());
  const id = created.request.requestId;
  const waiting = await f.until(id, (v) => v.status === "waiting_for_approval" && v.approvals.length === 1);
  const approval = waiting.approvals[0]!;
  await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "reject");
  await f.until(id, (v) => v.status === "completed" || v.status === "failed");
  expect(f.driverCalls).toHaveLength(0);
  expect(toolResults(f).join("")).toContain('"status": "denied"'); // Runtime redacts the code; the call is denied
  await expect(f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve")).rejects.toBeDefined();
}, 60_000);

test("cancel while waiting for approval ends the run as cancelled with zero driver calls", async () => {
  const f = await fixture({ call: WRITE });
  const created = await f.service.createTask(A, f.input());
  const id = created.request.requestId;
  await f.until(id, (v) => v.status === "waiting_for_approval");
  await expect(f.service.cancelTask(B, id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await f.service.cancelTask(A, id);
  const done = await f.until(id, (v) => v.status === "cancelled");
  expect(done.request.revokedAt).not.toBeNull();
  await f.service.cancelTask(A, id);
  expect(f.driverCalls).toHaveLength(0);
  await Bun.sleep(100);
  expect((await f.service.task(A, id)).status).toBe("cancelled");
}, 60_000);

test("an uncaptured account denies the original run; connecting requires a fresh admission", async () => {
  const f = await fixture({ connect: [] });
  const created = await f.service.createTask(A, f.input());
  const id = created.request.requestId;
  const waiting = await f.until(id, (v) => v.status === "completed");
  expect(f.driverCalls).toHaveLength(0);
  expect(JSON.stringify(await f.service.trace(A, id, { after: 0, limit: 500 }))).toContain("personal_authority_changed");
  await expect(f.service.resumeTask(A, id, waiting.request.revision)).rejects.toMatchObject({ code: "CONFLICT" }); // nothing to bind yet
  // R4 scene D: the denial names the provider the user has not connected; connecting it clears the need.
  expect(f.service.connectionNeeded(A, id)).toBe("a1");
  expect(f.service.connectionNeeded(B, id)).toBeNull();
  expect(f.service.accountConnected(A, "a1")).toBe(false);
  f.connect("a1");
  expect(f.service.connectionNeeded(A, id)).toBeNull();
  expect(f.service.accountConnected(A, "a1")).toBe(true);
  await expect(f.service.resumeTask(A, id, waiting.request.revision + 5)).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(f.service.resumeTask(B, id, waiting.request.revision)).rejects.toMatchObject({ code: "NOT_FOUND" });
  const current = await f.service.task(A, id);
  await expect(f.service.resumeTask(A, id, current.request.revision)).rejects.toMatchObject({ code: "CONFLICT" });
  const fresh = await f.service.createTask(A, f.input());
  await f.until(fresh.request.requestId, (v) => v.status === "completed");
  expect(f.driverCalls).toHaveLength(1);
}, 60_000);

test("an unavailable Agent revision fails the task safely without any run", async () => {
  const f = await fixture();
  const body = f.input({ agent: { ownerAccountId: A, agentId: f.agent.agentId, revision: f.agent.revision } });
  f.registry.updateAgent(f.agent.agentId, f.agent.revision, { displayName: "Renamed" });
  const created = await f.service.createTask(A, body);
  expect(created.status).toBe("failed");
  await Bun.sleep(100);
  expect(f.requests).toHaveLength(0);
}, 60_000);

test("ordinary RuntimeHost.run is unchanged: no personal tools, no hook effects", async () => {
  const f = await fixture();
  const result = await f.host.run({
    correlationId: "ordinary-1", sessionScopeId: "ordinary-1", workspaceId: "ordinary-1", instructionRevision: f.agent.revision,
    agentId: f.agent.agentId, requestedCapabilities: ["read"], instructions: ["Be brief."], modelId: "fixture:model", message: "hello",
  });
  expect(result.status).toBe("completed");
  expect(f.requests.some((r) => r.tool_schemas.map(schemaName).some((n) => n.startsWith("personal_tools")))).toBe(false);
  expect(f.driverCalls).toHaveLength(0);
}, 60_000);

test("HTTP routes drive approve, reject-after-decision conflict, resume and cancel with no secrets in bodies", async () => {
  const f = await fixture({ call: WRITE });
  const origin = "https://console.example";
  const http = new PersonalHttp({ origin, auth: { user: () => ({ userId: A }) }, service: f.service });
  const call = async (path: string, method = "GET", body?: unknown): Promise<Response> => (await http.handle(new Request(origin + "/api/auth/v1/" + path, {
    method, headers: { "content-type": "application/json", origin, "x-voxloom-account-id": A },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })))!;
  const created = await call("personal-tasks", "POST", f.input());
  expect(created.status).toBe(201);
  const task = await created.json() as PersonalTaskView;
  const id = task.request.requestId;
  const waiting = await f.until(id, (v) => v.status === "waiting_for_approval" && v.approvals.length === 1);
  const approval = waiting.approvals[0]!;
  const stale = await call(`personal-tasks/${id}/approvals/${approval.approvalId}`, "POST", { expectedRevision: approval.revision + 1, decision: "approve" });
  expect(stale.status).toBe(409);
  const ok = await call(`personal-tasks/${id}/approvals/${approval.approvalId}`, "POST", { expectedRevision: approval.revision, decision: "approve" });
  expect(ok.status).toBe(200);
  const text = await ok.text();
  expect(text).not.toMatch(SECRET);
  await f.until(id, (v) => v.status === "completed");
  expect(f.driverCalls).toHaveLength(1);
  const resume = await call(`personal-tasks/${id}/resume`, "POST", { expectedRevision: 1 });
  expect(resume.status).toBe(409);
  expect((await call(`personal-tasks/${id}/cancel`, "POST", {})).status).toBe(204);
  const detail = await (await call(`personal-tasks/${id}`)).text();
  expect(detail).not.toMatch(SECRET);
}, 60_000);

test("re-execution of the same run gets the same binding back; another run id throws; pruned runs are ordinary", async () => {
  const f = await fixture({ call: WRITE });
  const body = f.input();
  const created = await f.service.createTask(A, body);
  const id = created.request.requestId;
  await f.until(id, (v) => v.status === "waiting_for_approval");
  expect(f.hookCalls).toHaveLength(1);
  const { run, result } = f.hookCalls[0]!;
  expect(result).not.toBeNull();
  const again = await f.hook(run, new AbortController().signal) as { binding: unknown; inspection: unknown; policy: unknown };
  expect(again.binding).toBe((result as typeof again).binding); // no re-bind: the same binding, inspection and policy objects
  expect(again.inspection).toBe((result as typeof again).inspection);
  expect(again.policy).toBe((result as typeof again).policy);
  await expect(f.hook({ ...run, runId: "another-run" }, new AbortController().signal)).rejects.toThrow("personal_tools_unavailable");
  expect(await f.hook({ ...run, clientRequestId: "voxloom:unknown" }, new AbortController().signal)).toBeNull();
  const approval = (await f.service.task(A, id)).approvals[0]!;
  await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve");
  await f.until(id, (v) => v.status === "completed");
  // Pruned after the end: the status stays correct, a replay submits nothing and the run id is no longer served.
  const calls = f.requests.length;
  expect((await f.service.task(A, id)).status).toBe("completed");
  expect((await f.service.createTask(A, body)).status).toBe("completed");
  expect(await f.hook(run, new AbortController().signal)).toBeNull();
  await Bun.sleep(100);
  expect(f.requests.length).toBe(calls);
  expect(f.side.runtimeSlotPhase(A, id)).toBe("closed");
}, 60_000);

test("a run that ends while its approval is pending leaves nothing decidable and a closed slot", async () => {
  const f = await fixture({ call: WRITE });
  const created = await f.service.createTask(A, f.input());
  const id = created.request.requestId;
  const waiting = await f.until(id, (v) => v.status === "waiting_for_approval" && v.approvals.length === 1);
  const approval = waiting.approvals[0]!;
  await f.host.cancelCodingTask({ runtimeRunId: f.hookCalls[0]!.run.runId, operationId: "test-cancel" }); // Runtime ends the run; the owner did not cancel
  const ended = await f.until(id, (v) => ["cancelled", "failed"].includes(v.status));
  expect(ended.approvals).toEqual([]);
  await expect(f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve")).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(f.service.resumeTask(A, id, ended.request.revision)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(f.side.runtimeSlotPhase(A, id)).toBe("closed");
  expect(f.driverCalls).toHaveLength(0);
}, 60_000);

test("after a restart the interrupted task is terminal, its approval is gone and decide, resume and replay do nothing", async () => {
  const f = await fixture({ call: WRITE });
  const body = f.input();
  const created = await f.service.createTask(A, body);
  const id = created.request.requestId;
  const waiting = await f.until(id, (v) => v.status === "waiting_for_approval" && v.approvals.length === 1);
  const approval = waiting.approvals[0]!;
  const restarted = new PersonalToolsService({
    platformRoot: f.root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["a1.workitem.get", "dws.todo.self.create"] }),
    execution: { paths: f.paths, inProcessForTests: { runtime: async () => f.host }, driver: f.driver, loadAgent: (_p, ref) => f.registry.getAgent(ref.agentId) },
  });
  cleanups.push(() => restarted.close());
  const calls = f.requests.length;
  const view = await restarted.task(A, id);
  expect(view.status).toBe("failed");
  expect(view.approvals).toEqual([]);
  await expect(restarted.decideApproval(A, id, approval.approvalId, approval.revision, "approve")).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(restarted.resumeTask(A, id, view.request.revision)).rejects.toMatchObject({ code: "CONFLICT" });
  expect((await restarted.createTask(A, body)).status).toBe("failed"); // replay: same task, no new run
  expect((await restarted.tasks(A, 10)).map((t) => t.status)).toEqual(["failed"]);
  expect(["cleanup_pending", "closed"]).toContain(f.side.runtimeSlotPhase(A, id) as string);
  expect(f.driverCalls).toHaveLength(0);
  void calls;
}, 60_000);

test("cancel releases a held authorization even when the Runtime cancel does nothing", async () => {
  const f = await fixture({ call: WRITE, noRuntimeCancel: true });
  const created = await f.service.createTask(A, f.input());
  const id = created.request.requestId;
  await f.until(id, (v) => v.status === "waiting_for_approval");
  await f.service.cancelTask(A, id);
  // The hold is denied by the parent (rejectAll), so the model gets a denied tool result and the run ends.
  for (let i = 0; i < 80 && !f.requests.some((r) => r.messages.some((m) => m.role === "tool")); i += 1) await Bun.sleep(25);
  expect(f.requests.some((r) => r.messages.some((m) => m.role === "tool"))).toBe(true);
  expect(toolResults(f).join("")).toContain('"status": "denied"');
  expect(f.driverCalls).toHaveLength(0);
}, 60_000);

test("a hanging runtime cancel RPC cannot hold the cancellation response open", async () => {
  const cancelled = Promise.withResolvers<void>();
  const f = await fixture({ call: WRITE, runtimeCancel: () => cancelled.promise });
  const created = await f.service.createTask(A, f.input());
  const id = created.request.requestId;
  await f.until(id, (view) => view.status === "waiting_for_approval");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<string>(resolve => { timer = setTimeout(() => resolve("blocked"), 4500); });
    expect(await Promise.race([f.service.cancelTask(A, id).then(() => "returned"), deadline])).toBe("returned");
  } finally {
    clearTimeout(timer);
    cancelled.resolve();
  }
}, 15_000);

test("a Runtime wait the flow cannot answer ends the task as failed instead of leaving it parked", async () => {
  const f = await fixture({ call: null });
  const cancelled: string[] = [];
  const stub = { run: async (input: { correlationId: string }) => ({ correlationId: input.correlationId, runtimeSessionId: "s", runtimeRunId: "r-1", status: "partial" as const,
      waitingForInput: true as const, waitingStatus: "waiting_approval", resultText: "", errorText: "" }),
    runStatus: async () => "running", cancelCodingTask: async (c: { runtimeRunId: string }) => { cancelled.push(c.runtimeRunId); } };
  const service = new PersonalToolsService({
    platformRoot: f.root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["a1.workitem.get"] }),
    execution: { paths: f.paths, inProcessForTests: { runtime: async () => stub }, driver: f.driver, loadAgent: (_p, ref) => f.registry.getAgent(ref.agentId) },
  });
  cleanups.push(() => service.close());
  const created = await service.createTask(A, f.input());
  const id = created.request.requestId;
  for (let i = 0; i < 200 && (await service.task(A, id)).status !== "failed"; i += 1) await Bun.sleep(25);
  const view = await service.task(A, id);
  expect(view.status).toBe("failed");
  expect(cancelled).toEqual(["r-1"]);
  await expect(service.replyTask(A, id, view.request.revision, "x")).rejects.toMatchObject({ code: "CONFLICT" });
});

for (const reason of ["no_effective_progress", "run_work_budget_exhausted", "forced_final_synthesis_missing_evidence", "termination_goal_unconfirmed"]) {
  test(`guard partial keeps failed status and durable owner-only final body: ${reason}`, async () => {
    const f = await fixture({ call: null, settlement: { status: "partial", reason, text: "Verified evidence; requested change remains incomplete." } });
    const created = await f.service.createTask(A, f.input());
    const id = created.request.requestId;
    const done = await f.until(id, view => view.status === "failed");
    expect(done.result).toBeNull();
    expect(await f.service.channelTaskOutcome(A, id)).toMatchObject({ status: "failed", resultText: "Verified evidence; requested change remains incomplete." });
    expect(f.service.partialFinalBodyOf(A, id)?.text).toBe("Verified evidence; requested change remains incomplete.");
    expect(f.service.partialFinalBodyOf(B, id)).toBeNull();
    await expect(f.service.channelTaskOutcome(B, id)).rejects.toBeDefined();
    const terminal = f.service.runEventLog.terminal(id)?.event;
    expect(terminal).toMatchObject({ kind: "terminal", code: "failed", reasonCode: reason, resultOutputId: "result" });
    await f.service.close();
    const restarted = new PersonalToolsService({ platformRoot: f.root, isUserEnabled: () => true,
      resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: [] }),
      execution: { paths: f.paths, inProcessForTests: { runtime: async () => f.host }, driver: f.driver, loadAgent: (_p, ref) => f.registry.getAgent(ref.agentId) } });
    cleanups.push(() => restarted.close());
    expect(await restarted.channelTaskOutcome(A, id)).toMatchObject({ status: "failed", resultText: "Verified evidence; requested change remains incomplete." });
    expect(restarted.partialFinalBodyOf(A, id)?.text).toBe("Verified evidence; requested change remains incomplete.");
    expect((await restarted.task(A, id)).result).toBeNull();
  });
}
test("Runtime run.failed code survives in the durable channel outcome", async () => {
  const f = await fixture({ call: null, settlement: { status: "failed", reason: "model_refusal", reasonField: "code", text: "" } });
  const created = await f.service.createTask(A, f.input());
  const id = created.request.requestId;
  await f.until(id, view => view.status === "failed");
  expect(await f.service.channelTaskOutcome(A, id)).toMatchObject({ status: "failed", reason: "model_refusal", resultText: null });
});

for (const status of ["failed", "cancelled", "partial"] as const) {
  test(`unapproved ${status} final body is never published`, async () => {
    const f = await fixture({ call: null, settlement: { status, reason: status === "partial" ? "completion_gate_rejected" : "no_effective_progress", text: "UNAPPROVED BODY" } });
    const created = await f.service.createTask(A, f.input());
    const id = created.request.requestId;
    await f.until(id, view => view.status === "failed" || view.status === "cancelled");
    expect((await f.service.channelTaskOutcome(A, id)).resultText).toBeNull();
    expect(f.service.runEventLog.finalBody(id)).toBeNull();
  });
}

test("a model-side fatal keeps the answer already produced and states the model error", async () => {
  const f = await fixture({ call: null });
  const gate = Promise.withResolvers<void>();
  const runtime = {
    run: async (input: { correlationId: string }, options?: { onEvent?: (event: Record<string, unknown>) => void }) => {
      options?.onEvent?.({ type: "model.request.attempt.failed", sequence: 1, occurred_at: Date.now() / 1000, data: { status: 502, retry_decision: "no_retry" } });
      await gate.promise;
      return { correlationId: input.correlationId, runtimeSessionId: "s", runtimeRunId: "model-fatal-run", status: "failed" as const, resultText: "", errorText: "" };
    },
    runStatus: async () => "failed",
    cancelCodingTask: async () => {},
  };
  const service = new PersonalToolsService({ platformRoot: f.root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["a1.workitem.get"] }),
    execution: { paths: f.paths, inProcessForTests: { runtime: async () => runtime }, driver: f.driver, loadAgent: (_p, ref) => f.registry.getAgent(ref.agentId) } });
  cleanups.push(() => service.close());
  try {
    const created = await service.createTask(A, f.input());
    const id = created.request.requestId;
    // The model had already streamed this draft when the provider failed.
    service.runEventLog.appendBatch(id, A, false, [{ source: { taskId: id, runRound: 1, sourceSeq: 900 }, event: { kind: "body.delta", outputId: "answer", delta: "已完成的分析" } }]);
    gate.resolve();
    for (let i = 0; i < 400 && (await service.task(A, id)).status !== "failed"; i += 1) await Bun.sleep(25);
    expect((await service.task(A, id)).status).toBe("failed");
    const outcome = await service.channelTaskOutcome(A, id);
    expect(outcome).toMatchObject({ status: "failed", reason: "runtime_failed", resultText: "已完成的分析" });
    expect(outcome.modelFailureLine).toContain("502");
    expect(service.runEventLog.terminal(id)?.event).toMatchObject({ kind: "terminal", code: "failed", resultOutputId: "result" });
  } finally { gate.resolve(); }
}, 60_000);

test("immediate follow-up after a failed/partial turn receives prior failure context (reason, original ask, saved draft) and drops it after recovery", async () => {
  const f = await fixture({ call: null });
  const observedInstructions: string[][] = [];
  let turnNumber = 0;
  const runtime = {
    run: async (input: { correlationId: string; instructions: string[] }, options?: { onEvent?: (event: Record<string, unknown>) => void }) => {
      turnNumber += 1;
      observedInstructions.push([...input.instructions]);
      if (turnNumber === 1) {
        options?.onEvent?.({
          type: "run.partial",
          sequence: 1,
          occurred_at: Date.now() / 1000,
          data: { reason: "termination_goal_unconfirmed" },
        });
        return {
          correlationId: input.correlationId,
          runtimeSessionId: "s-conv",
          runtimeRunId: "run-turn-1",
          status: "partial" as const,
          resultText: "完整草稿已保存至工作区：`.voxloom/saved-outputs/partial-run-turn-1.md`（共 2375 字）。待核实：UnifiedKV baseline。",
          errorText: "",
        };
      }
      return {
        correlationId: input.correlationId,
        runtimeSessionId: "s-conv",
        runtimeRunId: `run-turn-${turnNumber}`,
        status: "completed" as const,
        resultText: "已基于草稿补完核实。",
        errorText: "",
      };
    },
    runStatus: async (id: string) => (id === "run-turn-1" ? "partial" : "completed"),
    cancelCodingTask: async () => {},
  };
  const service = new PersonalToolsService({
    platformRoot: f.root,
    isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["a1.workitem.get"] }),
    execution: {
      paths: f.paths,
      inProcessForTests: { runtime: async () => runtime },
      driver: f.driver,
      loadAgent: (_p, ref) => f.registry.getAgent(ref.agentId),
    },
  });
  cleanups.push(() => service.close());

  const conv = "conv-retry-context";
  const first = await service.createTask(A, { ...f.input(), idempotencyKey: "k-turn-1", input: "请复核论文里的 SandWeaver 和 OPD 算例" }, "mcp", { conversation: conv });
  for (let i = 0; i < 400 && (await service.task(A, first.request.requestId)).status !== "failed"; i += 1) await Bun.sleep(25);
  expect((await service.task(A, first.request.requestId)).status).toBe("failed");

  const second = await service.createTask(A, { ...f.input(), idempotencyKey: "k-turn-2", input: "为什么被终止了？请继续补完" }, "mcp", { conversation: conv });
  for (let i = 0; i < 400 && (await service.task(A, second.request.requestId)).status !== "completed"; i += 1) await Bun.sleep(25);
  expect((await service.task(A, second.request.requestId)).status).toBe("completed");

  const third = await service.createTask(A, { ...f.input(), idempotencyKey: "k-turn-3", input: "顺便总结一下" }, "mcp", { conversation: conv });
  for (let i = 0; i < 400 && (await service.task(A, third.request.requestId)).status !== "completed"; i += 1) await Bun.sleep(25);
  expect((await service.task(A, third.request.requestId)).status).toBe("completed");

  expect(observedInstructions).toHaveLength(3);
  // Turn 1 had no prior failed turn.
  expect(observedInstructions[0]!.join("\n")).not.toContain("PRIOR_FAILED_OR_INTERRUPTED_TURNS");
  // Turn 2 (immediate follow-up after failed turn) gets full prior failure context!
  const turn2Ctx = observedInstructions[1]!.join("\n");
  expect(turn2Ctx).toContain("PRIOR_FAILED_OR_INTERRUPTED_TURNS");
  expect(turn2Ctx).toContain("termination_goal_unconfirmed");
  expect(turn2Ctx).toContain("SandWeaver 和 OPD 算例");
  expect(turn2Ctx).toContain(".voxloom/saved-outputs/partial-run-turn-1.md");
  // Turn 3 (after Turn 2 completed) does not carry stale prior failure context.
  expect(observedInstructions[2]!.join("\n")).not.toContain("PRIOR_FAILED_OR_INTERRUPTED_TURNS");
}, 60_000);

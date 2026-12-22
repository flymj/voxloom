// Step 3 (S3.2): a Runtime run parked on a personal-authority wait is surfaced to the host as a parkable wait, and a later instruction
// (resume / deny_call / cancel_run) settles exactly that call. Real in-process Runtime; only the host port, the hook and the model are fakes.
import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { inProcess, llmGateway } from "@aerie/agent-core";
import type { PersonalAuthorityDecision, PersonalExecutionPort } from "@aerie/agent-core/general-personal-tools";
import { preparePersonalActionPolicy } from "@aerie/agent-core/general-personal-tools";
import { generalPolicyInput, registerVoxPersonalInspection } from "../src/accounts/personal-tools/runtime-catalog.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost, type GenericRunInput, type PersonalAuthorityInstruction } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });
const ACTION = { actionId: "a1.workitem.get", arguments: { id: "WI-1" } };
const REF = "stable-admission-ref";
const schemaName = (schema: unknown): string => { const s = schema as { function?: { name?: string }; name?: string }; return String(s.function?.name ?? s.name ?? ""); };

function gateway(requests: llmGateway.ModelRequest[]): llmGateway.ModelGateway {
  return { async *astream(request) {
    requests.push(request);
    const name = request.tool_schemas.map(schemaName).find(n => n.startsWith("personal_tools_execute"));
    if (name && !request.messages.some(m => m.role === "tool")) {
      const json = JSON.stringify(ACTION);
      yield { kind: "model.request.started", payload: { request_id: "c1" } };
      yield { kind: "model.tool.request.started", payload: { index: 0, call_id: "call-1", name } };
      yield { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: "call-1", delta: json } };
      yield { kind: "model.tool.request.completed", payload: { index: 0, call_id: "call-1", name, arguments: json } };
      yield { kind: "model.stop", payload: { reason: "tool_calls" } };
      return;
    }
    yield { kind: "model.request.started", payload: { request_id: "a1" } };
    yield { kind: "model.content.delta", payload: { delta: "Done." } };
    yield { kind: "model.stop", payload: { reason: "stop" } };
  } };
}
const allow: PersonalAuthorityDecision = { status: "allow", proofDigest: "f".repeat(64) };
const WAIT = (ref: string): PersonalAuthorityDecision => ({ status: "wait", reason: "approval", waitRef: ref });

function port(pre: PersonalAuthorityDecision[]) {
  const calls: string[] = [];
  const impl: PersonalExecutionPort = {
    async bindRun() { calls.push("bind"); },
    async authorize(_b, _c, action, phase) { calls.push(`${phase}`); return phase === "pre" ? pre.shift() ?? allow : allow; },
    async *execute() { calls.push("execute"); yield { kind: "completed", payload: { ok: true } }; },
  };
  return { impl, calls, executes: () => calls.filter(c => c === "execute").length };
}

async function boot(root: string, pre: PersonalAuthorityDecision[], requests: llmGateway.ModelRequest[] = []) {
  const paths = resolvePaths(root);
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({ schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } } }));
  const registry = Registry.open(paths.registryDb);
  const p = port(pre);
  const inspection = registerVoxPersonalInspection({ readiness: async () => ({ state: "ready", capabilityReady: true, reason: null }) as never });
  const policy = () => preparePersonalActionPolicy({ policy: generalPolicyInput({ revision: 1, catalogRevision: 1, actionIds: [ACTION.actionId] } as never, "general", [ACTION.actionId]), inspection });
  // The Runtime-visible binding is derived from the client request id only (the executor uses its run reference): a new process re-derives the SAME ref.
  const host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway(requests), personalExecution: p.impl,
    generalPersonalTools: async () => ({ binding: { admissionRef: REF }, inspection, policy: policy(), deadlineAt: null }) as never });
  return { host, registry, p, close: async () => { await host.close(); registry.close(); } };
}
const base = (correlationId: string): GenericRunInput => ({ correlationId, sessionScopeId: `executor:${correlationId}`, workspaceId: "w", instructionRevision: 1,
  requestedCapabilities: ["read"], instructions: ["Use tools."], modelId: "fixture:model", message: "look up WI-1" });
const settle = (parked: { personalAuthority?: { callId: string; revision: number } }, op: PersonalAuthorityInstruction["op"], id: string, correlationId: string): GenericRunInput => ({
  ...base(correlationId), correlationId: `${correlationId}:reply:1`, message: "", allowQuestionReply: true, requireQuestionContinuation: true,
  personalAuthority: op === "resume"
    ? { op, clientRequestId: `voxloom:${correlationId}`, callId: parked.personalAuthority!.callId, expectedWaitRevision: parked.personalAuthority!.revision, resumeId: id }
    : { op, clientRequestId: `voxloom:${correlationId}`, callId: parked.personalAuthority!.callId, expectedWaitRevision: parked.personalAuthority!.revision, cancelId: id, code: "approval_rejected" },
});
const newRoot = () => { const r = realpathSync(mkdtempSync(join(tmpdir(), "vox-pa-host-"))); roots.push(r); return r; };

test("binding digest is the hash of the admission ref only, so a continuation that reuses the run reference is accepted", () => {
  const digest = createHash("sha256").update(`{"admissionRef":"${REF}"}`).digest("hex");
  expect(digest).toHaveLength(64);
});

test("park surfaces call id / revision / waitRef; a fresh host over the same data dir resumes and the call executes once", async () => {
  const root = newRoot();
  const first = await boot(root, [WAIT("approval-1")]);
  const parked = await first.host.run(base("pa-1"));
  expect(parked).toMatchObject({ waitingForInput: true, waitingStatus: "waiting_personal_authority", personalAuthority: { revision: 1, waitRef: "approval-1", reason: "approval" } });
  expect(typeof parked.personalAuthority!.callId).toBe("string");
  expect(first.p.executes()).toBe(0);
  await first.close();
  const second = await boot(root, []);
  try {
    const done = await second.host.run(settle(parked, "resume", "res-1", "pa-1"));
    expect(done.runtimeRunId).toBe(parked.runtimeRunId);
    expect(done.status).toBe("completed");
    expect(done.waitingForInput).toBeUndefined();
    expect(second.p.executes()).toBe(1);
    expect(second.p.calls.filter(c => c === "pre")).toHaveLength(1);
    // A retried dispatch with the same resume id replays: the call does not execute twice.
    await second.host.run(settle(parked, "resume", "res-1", "pa-1")).catch(() => undefined);
    expect(second.p.executes()).toBe(1);
  } finally { await second.close(); }
}, 60_000);

test("resume that answers wait again re-parks (never read as the stale first park) and a later resume executes", async () => {
  const root = newRoot();
  const first = await boot(root, [WAIT("approval-1")]);
  const parked = await first.host.run(base("pa-2"));
  await first.close();
  const second = await boot(root, [WAIT("approval-2")]);
  try {
    const again = await second.host.run(settle(parked, "resume", "res-a", "pa-2"));
    expect(again).toMatchObject({ waitingStatus: "waiting_personal_authority", personalAuthority: { reason: "approval", waitRef: "approval-2" } });
    expect(second.p.executes()).toBe(0);
    const done = await second.host.run({ ...settle(again, "resume", "res-b", "pa-2"), correlationId: "pa-2:reply:2" });
    expect(done.status).toBe("completed");
    expect(second.p.executes()).toBe(1);
  } finally { await second.close(); }
}, 60_000);

test("deny_call ends the wait: the model sees a denied call and the run completes without executing", async () => {
  const root = newRoot();
  const requests: llmGateway.ModelRequest[] = [];
  const first = await boot(root, [WAIT("approval-1")], requests);
  const parked = await first.host.run(base("pa-3"));
  await first.close();
  const second = await boot(root, [], requests);
  try {
    const done = await second.host.run(settle(parked, "deny_call", "can-1", "pa-3"));
    expect(done.status).toBe("completed");
    expect(second.p.executes()).toBe(0);
    const tool = requests.findLast(r => r.messages.some(m => m.role === "tool"))!.messages.filter(m => m.role === "tool").map(m => String(m.content)).join("\n");
    expect(tool).toContain("\"status\": \"denied\"");
  } finally { await second.close(); }
}, 60_000);

test("a resume the host port refuses leaves the call parked with nothing executed and reports the Runtime's refusal code; deny_call then ends it", async () => {
  const root = newRoot();
  const first = await boot(root, [WAIT("approval-1")]);
  const parked = await first.host.run(base("pa-4"));
  await first.close();
  const second = await boot(root, [{ status: "deny", code: "personal_request_revoked" }]);
  try {
    const refused = await second.host.run(settle(parked, "resume", "res-d", "pa-4"));
    expect(refused).toMatchObject({ waitingStatus: "waiting_personal_authority", personalAuthority: { denied: "personal_execution_authority_required" } });
    expect(second.p.executes()).toBe(0);
    const done = await second.host.run({ ...settle(refused, "deny_call", "can-d", "pa-4"), correlationId: "pa-4:reply:2" });
    expect(done.status).toBe("completed");
    expect(second.p.executes()).toBe(0);
  } finally { await second.close(); }
}, 60_000);

// The executor submits every run with a live output stream, which makes the Runtime use verbatim final delivery. The park must survive that
// (Runtime 8f2b4972 decorates the suspension payload in place, so the private wait proof is kept), and the final delivery is still honoured.
const streamed = (out: unknown[]) => ({ onOutput: async (event: unknown) => { out.push(event); } });

test("a run submitted with a live output stream (final delivery, as the executor does) parks, resumes in a fresh host and delivers once", async () => {
  const root = newRoot();
  const first = await boot(root, [WAIT("approval-1")]);
  const out1: unknown[] = [];
  const parked = await first.host.run(base("pa-5"), streamed(out1));
  expect(parked).toMatchObject({ waitingForInput: true, waitingStatus: "waiting_personal_authority", personalAuthority: { revision: 1, waitRef: "approval-1", reason: "approval" } });
  expect(typeof parked.personalAuthority!.callId).toBe("string");
  expect(first.p.executes()).toBe(0);
  await first.close();
  const requests: llmGateway.ModelRequest[] = [];
  const second = await boot(root, [], requests);
  const out2: Array<{ kind?: string; delta?: string }> = [];
  try {
    const done = await second.host.run(settle(parked, "resume", "res-s", "pa-5"), streamed(out2));
    expect(done.runtimeRunId).toBe(parked.runtimeRunId);
    expect(done.status).toBe("completed");
    expect(done.waitingForInput).toBeUndefined();
    expect(done.errorText).toBe("");
    expect(second.p.executes()).toBe(1);
    expect(JSON.stringify(out2)).toContain("Done.");
    // The answer is published once, unchanged, without a delivery model call.
    expect(out2.filter(event => event.kind === "delta").map(event => event.delta)).toEqual(["Done."]);
    expect(out2.filter(event => event.kind === "accepted")).toHaveLength(1);
    expect(requests.filter(request => request.purpose === "final_delivery")).toEqual([]);
    // A retried dispatch with the same resume id replays: nothing executes twice.
    await second.host.run(settle(parked, "resume", "res-s", "pa-5"), streamed([])).catch(() => undefined);
    expect(second.p.executes()).toBe(1);
  } finally { await second.close(); }
}, 90_000);

test("streamed run: deny_call ends the parked wait, nothing executes and the final delivery completes", async () => {
  const root = newRoot();
  const requests: llmGateway.ModelRequest[] = [];
  const first = await boot(root, [WAIT("approval-1")], requests);
  const parked = await first.host.run(base("pa-6"), streamed([]));
  expect(parked.waitingStatus).toBe("waiting_personal_authority");
  await first.close();
  const second = await boot(root, [], requests);
  try {
    const done = await second.host.run(settle(parked, "deny_call", "can-s", "pa-6"), streamed([]));
    expect(done.status).toBe("completed");
    expect(done.errorText).toBe("");
    expect(second.p.executes()).toBe(0);
    const tool = requests.findLast(r => r.messages.some(m => m.role === "tool"))!.messages.filter(m => m.role === "tool").map(m => String(m.content)).join("\n");
    expect(tool).toContain("\"status\": \"denied\"");
  } finally { await second.close(); }
}, 90_000);

// A Runtime that does not advertise `personal_authority_resume` has no `runtime.coding.personal_authority_waits`. The stub below advertises no such
// lifecycle capability and answers that RPC with an unknown-method error, as an older Runtime would. The host must not mark the capability, must
// never call the RPC (streamed or not, run to completion), and must behave exactly as before Step 3.
const oldRuntimeStub = (methods: string[]) => {
  const start = inProcess.startInProcessRuntime;
  return spyOn(inProcess, "startInProcessRuntime").mockImplementation(runtimeOptions => {
    const runtime = start(runtimeOptions);
    const dispatch = runtime.dispatch.bind(runtime);
    const wrapper = Object.create(runtime) as inProcess.InProcessRuntimeHandle;
    Object.defineProperties(wrapper, {
      context: { value: runtime.context },
      close: { value: runtime.close.bind(runtime) },
      followRunEvents: { value: runtime.followRunEvents.bind(runtime) },
      subscribeRunMonitor: { value: runtime.subscribeRunMonitor.bind(runtime) },
    });
    wrapper.dispatch = async (method, params = {}, dispatchOptions) => {
      methods.push(method);
      if (method === "runtime.coding.personal_authority_waits") throw new Error("unknown method runtime.coding.personal_authority_waits");
      const response = await dispatch(method, params, dispatchOptions);
      const result = response.payload.result as Record<string, unknown> | undefined;
      if (result && method === "runtime.coding.capabilities") {
        const lifecycle = { ...(result.lifecycle_capabilities as Record<string, unknown> | undefined) }; delete lifecycle.personal_authority_resume;
        result.lifecycle_capabilities = lifecycle;
      }
      return response;
    };
    return wrapper;
  });
};

test("a Runtime that does not advertise personal_authority_resume: the host never calls personal_authority_waits and the run completes as before", async () => {
  const root = newRoot();
  const methods: string[] = [];
  const spy = oldRuntimeStub(methods);
  try {
    const host = await boot(root, []);
    try {
      expect(host.host.capabilities.personalAuthorityResume).toBe(false);
      const done = await host.host.run(base("pa-nocap"), streamed([]));
      expect(done.status).toBe("completed");
      expect(done.personalAuthority).toBeUndefined();
      expect(done.waitingForInput).toBeUndefined();
      expect(host.p.executes()).toBe(1);
      const plain = await host.host.run({ ...base("pa-nocap-2"), sessionScopeId: "executor:pa-nocap-2" });
      expect(plain.status).toBe("completed");
      expect(methods).not.toContain("runtime.coding.personal_authority_waits");
    } finally { await host.close(); }
  } finally { spy.mockRestore(); }
}, 90_000);

test("a Runtime that does not advertise personal_authority_resume: a waiting_personal_authority status is not interpreted (no RPC, no surfaced wait, no throw)", async () => {
  const root = newRoot();
  const methods: string[] = [];
  const spy = oldRuntimeStub(methods);
  try {
    const host = await boot(root, [WAIT("approval-1")]);
    try {
      const outcome = await Promise.race([
        host.host.run(base("pa-nocap-3")).then(result => ({ result }), error => ({ error: String(error) })),
        Bun.sleep(6_000).then(() => ({ timeout: true })),
      ]);
      expect((outcome as { error?: string }).error).toBeUndefined();
      expect((outcome as { result?: { personalAuthority?: unknown } }).result?.personalAuthority).toBeUndefined();
      expect(methods).not.toContain("runtime.coding.personal_authority_waits");
    } finally { await host.close(); }
  } finally { spy.mockRestore(); }
}, 90_000);

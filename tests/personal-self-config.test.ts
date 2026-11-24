// agent_self.update_config: ordered gates, forwarding to the owner's worker, receipts, and run continuity.
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { updateAgentConfig, type SelfUpdateAgent } from "../src/accounts/personal-tools/self-config.ts";
import { selfUpdateConfigArgsSchema, type SelfExecutionPort } from "../src/accounts/personal-tools/self-protocol.ts";
import { resolveDispatchModel } from "../src/accounts/personal-tools/agent-run.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { Registry } from "../src/storage/registry.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* best effort */ } } });
const until = async (check: () => boolean | Promise<boolean>) => { for (let i = 0; i < 400; i += 1) { if (await check()) return; await Bun.sleep(10); } throw new Error("timeout"); };
const ctx = () => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 30_000 });

describe("updateAgentConfig gates", () => {
  test("backup edits are valid configuration patches", () => {
    expect(selfUpdateConfigArgsSchema.safeParse({ expected_revision: 1, patch: { backupModelId: "backup" } }).success).toBe(true);
    expect(selfUpdateConfigArgsSchema.safeParse({ expected_revision: 1, patch: { backupModelId: null } }).success).toBe(true);
  });
  const request = (provider: "web" | "dingtalk" | "routine" = "web", owner = A) => ({
    source: { provider, connectionScope: "s", conversationId: "c", messageId: "m" }, agent: { ownerAccountId: owner, agentId: "agent-1", revision: 1 },
  });
  const args = { expected_revision: 1, patch: { displayName: "New" } };
  const harness = (updateAgent?: SelfUpdateAgent) => {
    const forwarded: unknown[] = [];
    const resolved: string[] = [];
    const deps = (req: ReturnType<typeof request>, a: unknown, bad = false) => ({
      request: req, userId: A, args: a,
      resolveModel: (_owner: string, model: string) => { resolved.push(model); if (bad) throw new Error("personal_model_unavailable"); },
      ...(updateAgent === undefined ? {} : { updateAgent: async (...p: Parameters<SelfUpdateAgent>) => { forwarded.push(p); return await updateAgent(...p); } }),
    });
    return { forwarded, resolved, deps };
  };

  test("a routine-origin run is refused first, even for the owner and with invalid args", async () => {
    const h = harness(async () => ({ status: 200, body: { revision: 2 } }));
    await expect(updateAgentConfig(h.deps(request("routine"), {}))).rejects.toMatchObject({ code: "self_scheduled_run" });
    expect(h.forwarded).toEqual([]);
  });
  test("a shared Agent is refused with self_not_owner before argument validation", async () => {
    const h = harness(async () => ({ status: 200, body: { revision: 2 } }));
    await expect(updateAgentConfig(h.deps(request("web", B), {}))).rejects.toMatchObject({ code: "self_not_owner" });
    expect(h.forwarded).toEqual([]);
  });
  test("forbidden and empty patches are self_invalid_input and never forwarded", async () => {
    const h = harness(async () => ({ status: 200, body: { revision: 2 } }));
    for (const patch of [{ pzoneAccess: "off" }, {}, { skills: [] }, { kind: "qca" }, { displayName: "x", extra: 1 }, {}]) {
      await expect(updateAgentConfig(h.deps(request(), { expected_revision: 1, patch }))).rejects.toMatchObject({ code: "self_invalid_input" });
    }
    for (const bad of [{ expected_revision: 0, patch: { displayName: "x" } }, { patch: { displayName: "x" } }, { expected_revision: 1, patch: { displayName: "x" }, agentId: "other" }, null]) {
      await expect(updateAgentConfig(h.deps(request(), bad))).rejects.toMatchObject({ code: "self_invalid_input" });
    }
    expect(h.forwarded).toEqual([]);
    expect(selfUpdateConfigArgsSchema.safeParse(args).success).toBe(true);
  });
  test("an effort the model does not offer (worker 400) is self_thinking_unsupported", async () => {
    const h = harness(async () => ({ status: 400, body: { code: "thinking_effort_unsupported", message: "Model m does not offer thinkingEffort max" } }));
    await expect(updateAgentConfig(h.deps(request(), { expected_revision: 1, patch: { thinkingEffort: "max" } }))).rejects.toMatchObject({ code: "self_thinking_unsupported" });
  });
  test("an unresolvable model is self_model_unavailable and never forwarded", async () => {
    const h = harness(async () => ({ status: 200, body: { revision: 2 } }));
    await expect(updateAgentConfig(h.deps(request(), { expected_revision: 1, patch: { modelId: "nope.model" } }, true))).rejects.toMatchObject({ code: "self_model_unavailable" });
    expect(h.resolved).toEqual(["nope.model"]);
    expect(h.forwarded).toEqual([]);
  });
  test("without the worker option the operation is self_unavailable", async () => {
    await expect(updateAgentConfig(harness().deps(request(), args))).rejects.toMatchObject({ code: "self_unavailable" });
  });
  test("worker responses map to stable codes; 200 returns the new revision and the changed keys", async () => {
    const outcome = async (status: number, body: unknown) => updateAgentConfig(harness(async () => ({ status, body })).deps(request(), { expected_revision: 1, patch: { displayName: "N", thinkingEffort: null } }));
    expect(await outcome(200, { revision: 2, displayName: "N" })).toEqual({ agent_revision: 2, effective: "future_run", changed: ["displayName", "thinkingEffort"] });
    await expect(outcome(409, { code: "revision_conflict" })).rejects.toMatchObject({ code: "self_stale_revision" });
    await expect(outcome(409, { code: "revision_conflict", currentRevision: 7 })).rejects.toMatchObject({ code: "self_stale_revision", details: { current_revision: 7 } });
    await expect(outcome(409, { code: "channel_bound" })).rejects.toMatchObject({ code: "self_failed" });
    await expect(outcome(404, {})).rejects.toMatchObject({ code: "self_unavailable" });
    await expect(outcome(500, {})).rejects.toMatchObject({ code: "self_failed" });
    await expect(outcome(200, { revision: "x" })).rejects.toMatchObject({ code: "self_failed" });
    await expect(updateAgentConfig(harness(async () => { throw new Error("boom /private"); }).deps(request(), args))).rejects.toMatchObject({ code: "self_failed" });
  });
});

function stub() {
  const state = {
    self: null as SelfExecutionPort | null, dispatches: 0, resumes: [] as Array<Record<string, unknown>>, dispatched: [] as Array<Record<string, unknown>>,
    await: Promise.withResolvers<{ status: string; waitingStatus?: string; resultText?: string }>(),
  };
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async (a) => { state.dispatches += 1; state.self = a.self ?? null; state.dispatched.push(a.input); return { runRef: "ref-1", runtimeRunId: "rt-1", taskId: "task-1" }; },
    resumeRun: async (_ref, input) => { state.resumes.push(input); return { runtimeRunId: "rt-1", taskId: "task-1" }; },
    runStatus: async () => ({ status: "completed" }), cancelRun: async () => {}, awaitRun: () => state.await.promise, releaseRun: () => {},
  };
  return { state, link };
}

function fixture(options: { updateAgent?: SelfUpdateAgent; owner?: string } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-self-config-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model", "other"], sharedModels: ["model", "other"] },
  ] });
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief." });
  const s = stub();
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    ...(options.updateAgent === undefined ? {} : { updateAgent: options.updateAgent }),
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, loadAgent: (_p, ref) => registry.getAgent(ref.agentId), executor: { link: () => s.link, boundaryVerified: () => true } },
  });
  cleanups.push(() => service.close());
  service.executorCallbacks();
  const input = () => ({ agent: { ownerAccountId: options.owner ?? A, agentId: agent.agentId, revision: agent.revision }, input: "Task", idempotencyKey: randomUUID() });
  const notes = async (requestId: string) => (await service.trace(A, requestId, { after: 0, limit: 200 })).steps.filter(step => step.kind === "task.self_management");
  const start = async () => {
    const id = (await service.createTask(A, input())).request.requestId;
    await until(() => s.state.self !== null);
    return { id, port: s.state.self! };
  };
  return { root, service, agent, s, start, notes };
}

describe("update_config through the service port", () => {
  test("owner success forwards the exact body to the owner's worker, returns the new revision and records a keys-only note", async () => {
    const calls: unknown[] = [];
    const f = fixture({ updateAgent: async (...p) => { calls.push(p); return { status: 200, body: { revision: 2 } }; } });
    const { id, port } = await f.start();
    const result = await port.invoke("update_config", { expected_revision: 1, patch: { displayName: "Renamed", modelId: "fixture.other", thinkingEffort: "high" } }, ctx());
    expect(result).toEqual({ agent_revision: 2, effective: "future_run", changed: ["displayName", "modelId", "thinkingEffort"] });
    expect(calls).toEqual([[A, f.agent.agentId, { expectedRevision: 1, patch: { displayName: "Renamed", modelId: "fixture.other", thinkingEffort: "high" }, acknowledged: [], actor: A, dryRun: false }]]);
    const notes = await f.notes(id);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.detail).toEqual({ operation: "update_config", outcome: "applied", agent_revision: 2, changed: ["displayName", "modelId", "thinkingEffort"] });
    expect(JSON.stringify(notes)).not.toContain("Renamed");
    expect(JSON.stringify(notes)).not.toContain(f.agent.agentId);
  });
  test("a shared Agent is refused with self_not_owner, nothing is forwarded, and the refusal is recorded", async () => {
    const calls: unknown[] = [];
    const f = fixture({ owner: B, updateAgent: async (...p) => { calls.push(p); return { status: 200, body: { revision: 2 } }; } });
    const { id, port } = await f.start();
    await expect(port.invoke("update_config", { expected_revision: 1, patch: { displayName: "x" } }, ctx())).rejects.toMatchObject({ code: "self_not_owner" });
    expect(calls).toEqual([]);
    expect((await f.notes(id)).map(n => n.detail)).toEqual([{ operation: "update_config", outcome: "refused", code: "self_not_owner" }]);
  });
  test("a stale revision (409) is self_stale_revision and is recorded", async () => {
    const f = fixture({ updateAgent: async () => ({ status: 409, body: { code: "revision_conflict", currentRevision: 5 } }) });
    const { id, port } = await f.start();
    await expect(port.invoke("update_config", { expected_revision: 1, patch: { displayName: "x" } }, ctx())).rejects.toMatchObject({ code: "self_stale_revision" });
    expect((await f.notes(id)).map(n => n.detail)).toEqual([{ operation: "update_config", outcome: "refused", code: "self_stale_revision" }]);
  });
  test("an unknown model is refused before any forward", async () => {
    const calls: unknown[] = [];
    const f = fixture({ updateAgent: async (...p) => { calls.push(p); return { status: 200, body: { revision: 2 } }; } });
    const { port } = await f.start();
    await expect(port.invoke("update_config", { expected_revision: 1, patch: { modelId: "nope.model" } }, ctx())).rejects.toMatchObject({ code: "self_model_unavailable" });
    expect(calls).toEqual([]);
  });
  test("without the updateAgent option the operation is self_unavailable and recorded", async () => {
    const f = fixture();
    const { id, port } = await f.start();
    await expect(port.invoke("update_config", { expected_revision: 1, patch: { displayName: "x" } }, ctx())).rejects.toMatchObject({ code: "self_unavailable" });
    expect((await f.notes(id)).map(n => n.detail)).toEqual([{ operation: "update_config", outcome: "refused", code: "self_unavailable" }]);
  });
  test("describe lists update_config for the owner and reports the latest revision after an update", async () => {
    const f = fixture({ updateAgent: async () => ({ status: 200, body: { revision: 2 } }) });
    const { port } = await f.start();
    const before = await port.invoke("describe", {}, ctx()) as { available_operations: string[]; agent: Record<string, unknown> };
    expect(before.available_operations).toContain("update_config");
    expect(before.agent.latest_revision).toBeUndefined();
    await port.invoke("update_config", { expected_revision: 1, patch: { displayName: "x" } }, ctx());
    const after = await port.invoke("describe", {}, ctx()) as { agent: Record<string, unknown> };
    expect(after.agent).toMatchObject({ revision: 1, latest_revision: 2 });
  });
  test("a stale refusal carries the current revision and the next describe reports it", async () => {
    const f = fixture({ updateAgent: async () => ({ status: 409, body: { code: "revision_conflict", currentRevision: 5 } }) });
    const { port } = await f.start();
    await expect(port.invoke("update_config", { expected_revision: 1, patch: { displayName: "x" } }, ctx())).rejects.toMatchObject({ code: "self_stale_revision" });
    const view = await port.invoke("describe", {}, ctx()) as { agent: Record<string, unknown> };
    expect(view.agent).toMatchObject({ revision: 1, latest_revision: 5 });
  });
  test("a reply after a successful update resumes the same executor run; the admitted revision and run input stay pinned", async () => {
    const f = fixture({ updateAgent: async () => ({ status: 200, body: { revision: 2 } }) });
    const { id, port } = await f.start();
    await port.invoke("update_config", { expected_revision: 1, patch: { displayName: "x" } }, ctx());
    f.s.state.await.resolve({ status: "running", waitingStatus: "waiting_user", resultText: "Which?" });
    await until(async () => (await f.service.task(A, id)).status === "waiting_for_input");
    const parked = await f.service.task(A, id);
    expect(parked.request.agent.revision).toBe(1);
    f.s.state.await = Promise.withResolvers();
    await f.service.replyTask(A, id, parked.request.revision, "the roadmap");
    await until(() => f.s.state.resumes.length === 1);
    expect(f.s.state.dispatches).toBe(1);
    expect(f.s.state.resumes[0]!.instructionRevision).toBe(f.s.state.dispatched[0]!.instructionRevision);
    expect(f.s.state.resumes[0]!.instructionRevision).toBe(1);
    expect((await f.service.task(A, id)).request.agent.revision).toBe(1);
    f.s.state.await.resolve({ status: "completed", resultText: "done" });
    await until(async () => (await f.service.task(A, id)).status === "completed");
  });
});

test("resolveDispatchModel is the single model resolution: shared catalog hit passes, unknown throws", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-self-model-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const paths = resolvePaths(root);
  expect(resolveDispatchModel(paths, A, "fixture.model")).toEqual({ modelId: "fixture.model", privateRoute: null });
  expect(() => resolveDispatchModel(paths, A, "nope.model")).toThrow("personal_model_unavailable");
});


test("owner messaging is discoverable in initial executor instructions independently of shared plugins", async () => {
  const { PersonalControlStore } = await import("../src/accounts/personal-tools/control-store.ts");
  const { installAccountTestPlugin } = await import("./helpers/plugin-account.ts");
  const f=fixture();
  const store=PersonalControlStore.open(f.root,{isUserEnabled:()=>true});
  try {
    installAccountTestPlugin(store,A,"dws");
    const claim=store.claimProvider(A,"dws","auth"), candidate=store.beginCandidate(claim,"owner-login");
    store.activateCandidate(claim,"owner-login",candidate.generation,{subjectId:"owner",organizationId:"org",displayName:"Owner"},[{id:"dws",ready:true,reason:null}]);store.releaseClaim(claim);
    const {port}=await f.start();
    const instructions=JSON.stringify(f.s.state.dispatched[0]?.instructions);
    expect(instructions).toContain("agent_self.send_owner_message");
    expect((await port.invoke("describe",{},ctx())).available_operations).toContain("send_owner_message");
  }finally{store.close();}
});

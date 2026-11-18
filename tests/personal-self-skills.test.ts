// host_skills.* on the personal path: ordered gates, forwarding to the owner's worker, receipts.
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { invokeAgentSkills, type InvokeAgentSkills } from "../src/accounts/personal-tools/self-skills.ts";
import type { SelfUpdateAgent } from "../src/accounts/personal-tools/self-config.ts";
import type { SkillsExecutionPort } from "../src/accounts/personal-tools/self-protocol.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { Registry } from "../src/storage/registry.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* best effort */ } } });
const until = async (check: () => boolean | Promise<boolean>) => { for (let i = 0; i < 400; i += 1) { if (await check()) return; await Bun.sleep(10); } throw new Error("timeout"); };
const ctx = (callId = "call-1") => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 30_000, runId: "run-1", callId });
const OPS = ["info", "list", "install", "enable"] as const;
const argsFor = { info: {}, list: {}, install: { source: "https://example.invalid/skills.git" }, enable: { names: ["x"], expected_revision: 1 } } as const;

describe("invokeAgentSkills gates", () => {
  const request = (provider: "web" | "dingtalk" | "routine" = "web", owner = A) => ({
    source: { provider, connectionScope: "s", conversationId: "c", messageId: "m" }, agent: { ownerAccountId: owner, agentId: "agent-1", revision: 4 },
  });
  const run = async (req: ReturnType<typeof request>, op: (typeof OPS)[number], forward?: InvokeAgentSkills, args: Record<string, unknown> = argsFor[op]) => {
    const forwarded: unknown[] = [];
    const result = invokeAgentSkills({
      request: req, userId: A, requestId: "11111111-1111-4111-8111-111111111111", pinnedRevision: 4, operation: op, args, runId: "run-1", callId: "call-1",
      ...(forward === undefined ? {} : { invokeAgentSkills: async (...p: Parameters<InvokeAgentSkills>) => { forwarded.push(p); return await forward(...p); } }),
    });
    return { result, forwarded };
  };
  test("routine first, then shared, for all four operations; nothing forwarded", async () => {
    for (const op of OPS) {
      const routine = await run(request("routine"), op, async () => ({ status: 200, body: {} }));
      await expect(routine.result).rejects.toMatchObject({ code: "self_scheduled_run" });
      const shared = await run(request("web", B), op, async () => ({ status: 200, body: {} }));
      await expect(shared.result).rejects.toMatchObject({ code: "self_not_owner" });
      expect(routine.forwarded.concat(shared.forwarded)).toEqual([]);
    }
  });
  test("owner forwards the exact body with identity from the tracked request", async () => {
    const out = await run(request(), "install", async () => ({ status: 200, body: { schema_version: "x", agent_revision: 5 } }));
    expect(await out.result).toEqual({ schema_version: "x", agent_revision: 5 });
    expect(out.forwarded).toEqual([[A, "agent-1", {
      context: { subject_revision: 4, session_id: "personal:11111111-1111-4111-8111-111111111111", run_id: "run-1", call_id: "call-1" },
      operation: "install", args: { source: "https://example.invalid/skills.git" },
    }]]);
  });
  test("info drops directory paths from the result", async () => {
    const out = await run(request(), "info", async () => ({ status: 200, body: { current_revision: 4, directories: { skills_dir: "/private/skills" } } }));
    expect(await out.result).toEqual({ current_revision: 4 });
  });
  test("worker responses map to stable codes; option absent is unavailable", async () => {
    const outcome = (status: number, body: unknown) => run(request(), "install", async () => ({ status, body })).then(r => r.result);
    await expect(outcome(409, { code: "revision_conflict" })).rejects.toMatchObject({ code: "self_stale_revision" });
    await expect(outcome(404, {})).rejects.toMatchObject({ code: "self_unavailable" });
    await expect(outcome(400, {})).rejects.toMatchObject({ code: "self_failed" });
    await expect(outcome(400, { code: "host_skills_failed" })).rejects.toMatchObject({ code: "self_failed" });
    // A refusal the model can act on keeps its reason (fixed codes only, never the cause text).
    for (const [worker, self] of [["invalid_request", "self_invalid_input"], ["skill_source_denied", "self_skill_source_denied"], ["skill_source_unreachable", "self_skill_source_unreachable"],
      ["skill_ref_not_found", "self_skill_ref_not_found"], ["skill_invalid", "self_skill_invalid"], ["skill_exists", "self_skill_exists"], ["skill_too_large", "self_skill_too_large"]] as const) {
      await expect(outcome(400, { code: worker, message: "x" })).rejects.toMatchObject({ code: self });
    }
    await expect(outcome(400, { code: "toString" })).rejects.toMatchObject({ code: "self_failed" });
    await expect(outcome(500, {})).rejects.toMatchObject({ code: "self_failed" });
    await expect(outcome(200, "text")).rejects.toMatchObject({ code: "self_failed" });
    await expect((await run(request(), "list")).result).rejects.toMatchObject({ code: "self_unavailable" });
  });
});

function stub() {
  const state = { skills: null as SkillsExecutionPort | null, await: Promise.withResolvers<{ status: string }>() };
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async (a) => { state.skills = a.skills ?? null; return { runRef: "ref-1", runtimeRunId: "rt-1", taskId: "task-1" }; },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "task-1" }),
    runStatus: async () => ({ status: "completed" }), cancelRun: async () => {}, awaitRun: () => state.await.promise, releaseRun: () => {},
  };
  return { state, link };
}
function fixture(options: { invokeAgentSkills?: InvokeAgentSkills; updateAgent?: SelfUpdateAgent; owner?: string } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-self-skills-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief." });
  const s = stub();
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    ...(options.invokeAgentSkills === undefined ? {} : { invokeAgentSkills: options.invokeAgentSkills }),
    ...(options.updateAgent === undefined ? {} : { updateAgent: options.updateAgent }),
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, loadAgent: (_p, ref) => registry.getAgent(ref.agentId), executor: { link: () => s.link, boundaryVerified: () => true } },
  });
  cleanups.push(() => service.close());
  service.executorCallbacks();
  const start = async () => {
    const id = (await service.createTask(A, { agent: { ownerAccountId: options.owner ?? A, agentId: agent.agentId, revision: agent.revision }, input: "Task", idempotencyKey: randomUUID() })).request.requestId;
    await until(() => s.state.skills !== null);
    return { id, port: s.state.skills!, agent };
  };
  const notes = async (id: string) => (await service.trace(A, id, { after: 0, limit: 200 })).steps.filter(step => step.kind === "task.self_management");
  return { service, start, notes };
}

describe("host_skills through the service port", () => {
  test("owner install and enable forward the tracked identity and leave keys-only notes; info and list leave none", async () => {
    const calls: unknown[] = [];
    const f = fixture({
      invokeAgentSkills: async (...p) => { calls.push(p); return { status: 200, body: p[2].operation === "list" ? { current_revision: 1, skills: [], latest_selected: [] } : { agent_revision: 2, current_revision: 2 } }; },
      updateAgent: async () => ({ status: 200, body: { revision: 2 } }),
    });
    const { id, port, agent } = await f.start();
    await port.invoke("info", {}, ctx("c0"));
    await port.invoke("list", {}, ctx("c1"));
    await port.invoke("install", { source: "https://example.invalid/private-skills.git" }, ctx("c2"));
    await port.invoke("enable", { names: [], expected_revision: 1 }, ctx("c3"));
    expect(calls[2]).toEqual([A, agent.agentId, { context: { subject_revision: agent.revision, session_id: `personal:${id}`, run_id: "run-1", call_id: "c2" }, operation: "install", args: { source: "https://example.invalid/private-skills.git" } }]);
    const notes = await f.notes(id);
    expect(notes.map(n => n.detail)).toEqual([
      { operation: "host_skills.install", outcome: "applied", agent_revision: 2 },
      { operation: "host_skills.enable", outcome: "applied", agent_revision: 2 },
    ]);
    expect(JSON.stringify(notes)).not.toContain("private-skills");
  });
  test("a shared Agent is refused for every operation, nothing forwarded; install/enable refusals are recorded", async () => {
    const calls: unknown[] = [];
    const f = fixture({ owner: B, invokeAgentSkills: async (...p) => { calls.push(p); return { status: 200, body: {} }; } });
    const { id, port } = await f.start();
    for (const op of OPS) await expect(port.invoke(op, { ...argsFor[op] }, ctx(`c-${op}`))).rejects.toMatchObject({ code: "self_not_owner" });
    expect(calls).toEqual([]);
    expect((await f.notes(id)).map(n => n.detail)).toEqual([
      { operation: "host_skills.install", outcome: "refused", code: "self_not_owner" },
      { operation: "host_skills.enable", outcome: "refused", code: "self_not_owner" },
    ]);
  });
  test("a stale enable is self_stale_revision and recorded", async () => {
    const f = fixture({ invokeAgentSkills: async () => ({ status: 409, body: { code: "revision_conflict" } }), updateAgent: async () => ({ status: 200, body: { revision: 2 } }) });
    const { id, port } = await f.start();
    await expect(port.invoke("enable", { names: [], expected_revision: 1 }, ctx())).rejects.toMatchObject({ code: "self_stale_revision" });
    expect((await f.notes(id)).map(n => n.detail)).toEqual([{ operation: "host_skills.enable", outcome: "refused", code: "self_stale_revision" }]);
  });
  test("without the option every operation is self_unavailable", async () => {
    const f = fixture();
    const { port } = await f.start();
    for (const op of OPS) await expect(port.invoke(op, { ...argsFor[op] }, ctx())).rejects.toMatchObject({ code: "self_unavailable" });
  });
});

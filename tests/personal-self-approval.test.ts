// Capability-widening self changes (agent_self.update_config, host_skills.install/enable) need the owner's approval.
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyAgentChange } from "../src/admin/agent-change.ts";
import { SELF_APPROVAL_TTL_MS, SelfApprovals, renderChangeItems } from "../src/accounts/personal-tools/self-approvals.ts";
import { updateAgentConfig, type SelfUpdateAgent } from "../src/accounts/personal-tools/self-config.ts";
import { selfOperationStatuses } from "../src/accounts/personal-tools/self-context.ts";
import { invokeAgentSkills, type InvokeAgentSkills } from "../src/accounts/personal-tools/self-skills.ts";
import type { SelfExecutionPort, SkillsExecutionPort } from "../src/accounts/personal-tools/self-protocol.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { personalTaskSchema } from "../src/accounts/personal-tools/http-contract.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { Registry } from "../src/storage/registry.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const DIGEST = "a".repeat(64);
const cleanups: Array<() => void> = [];
afterEach(() => { setSystemTime(); for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* best effort */ } } });
const until = async (check: () => boolean | Promise<boolean>) => { for (let i = 0; i < 400; i += 1) { if (await check()) return; await Bun.sleep(10); } throw new Error("timeout"); };
const ctx = (callId = "call-1") => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 30_000, runId: "run-1", callId });

/** The owner worker, reduced to what the parent depends on: revision CAS, classification, acknowledgement, audit. */
function fakeWorker(initial: Parameters<typeof classifyAgentChange>[0] & { revision: number }) {
  const state = { def: structuredClone(initial) as typeof initial, writes: [] as Array<{ patch: Record<string, unknown>; acknowledged: string[]; actor: string; revision: number }> };
  const updateAgent: SelfUpdateAgent = async (_owner, _id, body) => {
    if (body.expectedRevision !== state.def.revision) return { status: 409, body: { code: "revision_conflict", currentRevision: state.def.revision } };
    const next = { ...state.def, ...body.patch } as typeof state.def;
    const { items } = classifyAgentChange(state.def, next);
    if (items.some(item => item.tier === "confirm" && !body.acknowledged.includes(item.key))) return { status: 409, body: { code: "confirmation_required", items } };
    state.def = { ...next, revision: state.def.revision + 1 };
    state.writes.push({ patch: body.patch, acknowledged: body.acknowledged, actor: body.actor, revision: state.def.revision });
    return { status: 200, body: { revision: state.def.revision, items } };
  };
  return { state, updateAgent, bump: () => { state.def = { ...state.def, revision: state.def.revision + 1 }; } };
}

function stub() {
  const state = { self: null as SelfExecutionPort | null, skills: null as SkillsExecutionPort | null, await: Promise.withResolvers<{ status: string }>() };
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async (a) => { state.self = a.self ?? null; state.skills = a.skills ?? null; return { runRef: "ref-1", runtimeRunId: "rt-1", taskId: "task-1" }; },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "task-1" }),
    runStatus: async () => ({ status: "completed" }), cancelRun: async () => {}, awaitRun: () => state.await.promise, releaseRun: () => {},
  };
  return { state, link };
}

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-self-approval-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model", "other"], sharedModels: ["model", "other"] },
  ] });
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief.", thinkingEffort: "low" });
  const worker = fakeWorker(agent);
  const installed = [{ name: "calc", digest: DIGEST, description: "d", selection: { state: "unselected" } }];
  const skillCalls: Array<{ operation: string; args: unknown }> = [];
  const invokeSkills: InvokeAgentSkills = async (_o, _id, body) => {
    skillCalls.push({ operation: body.operation, args: body.args });
    if (body.operation === "list") return { status: 200, body: { current_revision: worker.state.def.revision, skills: installed, latest_selected: worker.state.def.skills } };
    if (body.operation === "install") return { status: 200, body: { installed: { name: "calc", digest: DIGEST, description: "d", selection: { state: "unselected" } }, provenance: { kind: "local", source: "x" }, enabled: false, current_revision: worker.state.def.revision, effective: "installed_unselected" } };
    return { status: 200, body: {} };
  };
  const s = stub();
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true, updateAgent: worker.updateAgent, invokeAgentSkills: invokeSkills,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, loadAgent: (_p, ref) => registry.getAgent(ref.agentId), executor: { link: () => s.link, boundaryVerified: () => true } },
  });
  cleanups.push(() => service.close());
  service.executorCallbacks();
  const start = async (owner = A) => {
    const id = (await service.createTask(A, { agent: { ownerAccountId: owner, agentId: agent.agentId, revision: agent.revision }, input: "Task", idempotencyKey: randomUUID() })).request.requestId;
    await until(() => s.state.self !== null && s.state.skills !== null);
    return { id, self: s.state.self!, skills: s.state.skills! };
  };
  const notes = async (id: string) => (await service.trace(A, id, { after: 0, limit: 200 })).steps.filter(step => step.kind.startsWith("task.self_"));
  return { service, worker, agent, start, notes, skillCalls };
}

describe("agent_self.update_config", () => {
  test("a direct-only change writes immediately and creates no approval", async () => {
    const f = fixture();
    const { id, self } = await f.start();
    const result = await self.invoke("update_config", { expected_revision: 1, patch: { displayName: "Renamed", instructions: "New", thinkingEffort: null } }, ctx());
    expect(result).toEqual({ agent_revision: 2, effective: "future_run", changed: ["displayName", "instructions", "thinkingEffort"] });
    expect(f.worker.state.writes).toHaveLength(1);
    expect((await f.service.task(A, id)).selfApprovals).toBeUndefined();
  });

  test.each([
    ["a model change", { modelId: "fixture.other" }, "modelId"],
    ["a thinking effort increase", { thinkingEffort: "high" }, "thinkingEffort"],
    ["a knowledge base addition", { knowloomKbs: ["kb-new"] }, "knowloomKbs"],
  ])("%s writes nothing, returns awaiting approval without any approval handle, and shows the host-rendered diff", async (_name, patch, field) => {
    const f = fixture();
    const { id, self } = await f.start();
    const result = await self.invoke("update_config", { expected_revision: 1, patch: { displayName: "Mixed", ...patch } }, ctx());
    expect(result).toMatchObject({ status: "awaiting_user_approval", effective: "after_user_approval", needs_approval: [field] });
    expect(f.worker.state.writes).toEqual([]);
    const task = await f.service.task(A, id);
    expect(task.status).toBe("waiting_for_approval");
    expect(task.attention).toBe("confirm");
    expect(task.selfApprovals).toHaveLength(1);
    const approval = task.selfApprovals![0]!;
    expect(approval).toMatchObject({ state: "pending", kind: "agent_config", agentRevision: 1, revision: 1 });
    expect(approval.items.find(item => item.field === field)).toMatchObject({ tier: "confirm" });
    expect(approval.items.find(item => item.field === "displayName")).toMatchObject({ tier: "direct", before: "Assistant", after: "Mixed" });
    expect(approval.expiresAt - approval.createdAt).toBe(SELF_APPROVAL_TTL_MS);
    expect(personalTaskSchema.safeParse(task).success).toBe(true);
    // The model sees no id or token anywhere in what it gets back or in the trace.
    expect(JSON.stringify(result)).not.toContain(approval.approvalId);
    expect(JSON.stringify(await f.notes(id)).includes("Mixed")).toBe(false);
  });

  test("approve by the owner writes the frozen patch with the frozen confirm keys, source self and the approver as actor", async () => {
    const f = fixture();
    const { id, self } = await f.start();
    await self.invoke("update_config", { expected_revision: 1, patch: { modelId: "fixture.other", thinkingEffort: "high", displayName: "N" } }, ctx());
    const approval = (await f.service.task(A, id)).selfApprovals![0]!;
    const after = await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve");
    expect(f.worker.state.writes).toEqual([{ patch: { modelId: "fixture.other", thinkingEffort: "high", displayName: "N" }, acknowledged: ["modelId", "thinkingEffort"], actor: A, revision: 2 }]);
    expect(after.selfApprovals![0]).toMatchObject({ state: "applied" });
    expect(after.status).not.toBe("waiting_for_approval");
    expect((await f.notes(id)).map(n => n.detail)).toContainEqual({ operation: "approval", outcome: "applied", agent_revision: 2 });
    // A decided approval cannot be decided again.
    await expect(f.service.decideApproval(A, id, approval.approvalId, approval.revision + 1, "approve")).rejects.toMatchObject({ code: "CONFLICT" });
    expect(f.worker.state.writes).toHaveLength(1);
  });

  test("reject writes nothing", async () => {
    const f = fixture();
    const { id, self } = await f.start();
    await self.invoke("update_config", { expected_revision: 1, patch: { modelId: "fixture.other" } }, ctx());
    const approval = (await f.service.task(A, id)).selfApprovals![0]!;
    const after = await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "reject");
    expect(after.selfApprovals![0]).toMatchObject({ state: "rejected" });
    expect(f.worker.state.writes).toEqual([]);
    await expect(f.service.decideApproval(A, id, approval.approvalId, approval.revision + 1, "approve")).rejects.toMatchObject({ code: "CONFLICT" });
    expect(f.worker.state.writes).toEqual([]);
  });

  test("an expired approval cannot be approved and nothing is written", async () => {
    const f = fixture();
    const { id, self } = await f.start();
    await self.invoke("update_config", { expected_revision: 1, patch: { modelId: "fixture.other" } }, ctx());
    const approval = (await f.service.task(A, id)).selfApprovals![0]!;
    setSystemTime(new Date(approval.expiresAt + 1));
    await expect(f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve")).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await f.service.task(A, id)).selfApprovals![0]).toMatchObject({ state: "expired" });
    expect(f.worker.state.writes).toEqual([]);
  });

  test("a stale approval revision is refused", async () => {
    const f = fixture();
    const { id, self } = await f.start();
    await self.invoke("update_config", { expected_revision: 1, patch: { modelId: "fixture.other" } }, ctx());
    const approval = (await f.service.task(A, id)).selfApprovals![0]!;
    await expect(f.service.decideApproval(A, id, approval.approvalId, approval.revision + 5, "approve")).rejects.toMatchObject({ code: "CONFLICT" });
    expect(f.worker.state.writes).toEqual([]);
  });

  test("the Agent changed meanwhile: approving fails closed with a stale outcome and writes nothing", async () => {
    const f = fixture();
    const { id, self } = await f.start();
    await self.invoke("update_config", { expected_revision: 1, patch: { modelId: "fixture.other" } }, ctx());
    f.worker.bump();
    const approval = (await f.service.task(A, id)).selfApprovals![0]!;
    const after = await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve");
    expect(after.selfApprovals![0]).toMatchObject({ state: "stale" });
    expect(after.selfApprovals![0]!.outcome).toContain("已被修改");
    expect(f.worker.state.writes).toEqual([]);
  });

  test("only the owner of the task can decide; another account sees nothing", async () => {
    const f = fixture();
    const { id, self } = await f.start();
    await self.invoke("update_config", { expected_revision: 1, patch: { modelId: "fixture.other" } }, ctx());
    const approval = (await f.service.task(A, id)).selfApprovals![0]!;
    await expect(f.service.decideApproval(B, id, approval.approvalId, approval.revision, "approve")).rejects.toBeDefined();
    expect(f.worker.state.writes).toEqual([]);
    expect(f.service.task(B, id)).rejects.toBeDefined();
  });

  test("the same pending change is not duplicated", async () => {
    const f = fixture();
    const { id, self } = await f.start();
    for (let i = 0; i < 3; i += 1) await self.invoke("update_config", { expected_revision: 1, patch: { modelId: "fixture.other" } }, ctx(`c${i}`));
    expect((await f.service.task(A, id)).selfApprovals).toHaveLength(1);
  });
});

describe("host_skills", () => {
  test("install without enable is staged only; install with enable and enable of a new skill need approval", async () => {
    const f = fixture();
    const { id, skills } = await f.start();
    await skills.invoke("install", { source: "/skills/calc" }, ctx("i0"));
    expect((await f.service.task(A, id)).selfApprovals).toBeUndefined();
    const installed = await skills.invoke("install", { source: "/skills/calc", enable: true }, ctx("i1"));
    expect(installed).toMatchObject({ status: "awaiting_user_approval", enabled: false, effective: "after_user_approval" });
    // The package is staged unselected: the worker was told enable=false.
    expect(f.skillCalls.find(call => call.operation === "install" && (call.args as { enable?: boolean }).enable === true)).toBeUndefined();
    const enabled = await skills.invoke("enable", { names: ["calc"], expected_revision: 1 }, ctx("e1"));
    expect(enabled).toMatchObject({ status: "awaiting_user_approval" });
    expect(f.worker.state.writes).toEqual([]);
    const pending = (await f.service.task(A, id)).selfApprovals!;
    expect(pending.length).toBeGreaterThanOrEqual(1);
    expect(pending[0]!).toMatchObject({ kind: "agent_skills", state: "pending" });
    expect(pending[0]!.items).toEqual([expect.objectContaining({ key: "skills+:calc", tier: "confirm", action: "add", after: `calc @ ${DIGEST.slice(0, 12)}` })]);
  });

  test("approving a skill selection writes {skills} with the frozen keys; removal stays direct", async () => {
    const f = fixture();
    const { id, skills } = await f.start();
    await skills.invoke("enable", { names: ["calc"], expected_revision: 1 }, ctx("e1"));
    const approval = (await f.service.task(A, id)).selfApprovals![0]!;
    await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve");
    expect(f.worker.state.writes).toEqual([{ patch: { skills: [{ name: "calc", digest: DIGEST }] }, acknowledged: ["skills+:calc"], actor: A, revision: 2 }]);
    const removal = await skills.invoke("enable", { names: [], expected_revision: 2 }, ctx("e2"));
    expect(removal).toMatchObject({ agent_revision: 3, selected: [], effective: "future_run" });
    expect(f.worker.state.writes).toHaveLength(2);
    expect((await f.service.task(A, id)).selfApprovals).toHaveLength(1);
  });

  test("enable at a stale expected revision is refused before anything is classified", async () => {
    const f = fixture();
    const { skills } = await f.start();
    await expect(skills.invoke("enable", { names: ["calc"], expected_revision: 9 }, ctx())).rejects.toMatchObject({ code: "self_stale_revision" });
    expect(f.worker.state.writes).toEqual([]);
  });
});

describe("run origin", () => {
  const request = (provider: "web" | "dingtalk" | "routine" | "agent" | "a2a") => ({
    source: { provider, connectionScope: "s", conversationId: "c", messageId: "m" }, agent: { ownerAccountId: A, agentId: "agent-1", revision: 1 },
  });
  test("an agent_call child or inbound A2A run is refused for config and for skill install/enable, nothing forwarded", async () => {
    for (const provider of ["agent", "a2a"] as const) {
      const forwarded: unknown[] = [];
      const updateAgent: SelfUpdateAgent = async (...p) => { forwarded.push(p); return { status: 200, body: { revision: 2 } }; };
      const invoke: InvokeAgentSkills = async (...p) => { forwarded.push(p); return { status: 200, body: {} }; };
      await expect(updateAgentConfig({ request: request(provider), userId: A, args: { expected_revision: 1, patch: { displayName: "x" } }, resolveModel: () => {}, updateAgent }))
        .rejects.toMatchObject({ code: "self_delegated_run" });
      for (const [operation, args] of [["install", { source: "s" }], ["enable", { names: [], expected_revision: 1 }]] as const) {
        await expect(invokeAgentSkills({ request: request(provider), userId: A, requestId: randomUUID(), pinnedRevision: 1, operation, args, runId: "r", callId: "c", invokeAgentSkills: invoke, updateAgent }))
          .rejects.toMatchObject({ code: "self_delegated_run" });
      }
      // Reading is still allowed.
      await expect(invokeAgentSkills({ request: request(provider), userId: A, requestId: randomUUID(), pinnedRevision: 1, operation: "list", args: {}, runId: "r", callId: "c", invokeAgentSkills: invoke })).resolves.toEqual({});
      expect(forwarded).toHaveLength(1);
    }
  });
  test("describe reports the writes as unavailable with the explicit code for agent and a2a runs", () => {
    for (const sourceProvider of ["agent", "a2a"] as const) {
      const rows = selfOperationStatuses({ owned: true, sourceProvider });
      for (const op of ["update_config", "host_skills.install", "host_skills.enable"]) expect(rows.find(row => row.op === op)).toEqual({ op, available: false, code: "self_delegated_run" });
      expect(rows.find(row => row.op === "host_skills.list")?.available).toBe(true);
    }
    expect(selfOperationStatuses({ owned: true, sourceProvider: "web" }).find(row => row.op === "update_config")?.available).toBe(true);
  });
});

describe("SelfApprovals", () => {
  const change = { kind: "agent_config" as const, expectedRevision: 3, patch: { modelId: "m2" }, items: [
    { key: "displayName", field: "displayName", tier: "direct" as const, before: "a", after: "b" },
    { key: "modelId", field: "modelId", tier: "confirm" as const, before: "m1", after: "m2" },
  ] };
  test("direct-only items never become an approval", () => {
    const store = new SelfApprovals();
    expect(() => store.create({ userId: A, requestId: "r", ownerAccountId: A, agentId: "g", change: { ...change, items: [change.items[0]!] } })).toThrow();
  });
  test("expiry is evaluated against the clock at read and at decision", () => {
    let now = 1_000;
    const store = new SelfApprovals(() => now);
    const view = store.create({ userId: A, requestId: "r", ownerAccountId: A, agentId: "g", change });
    expect(store.hasPending("r")).toBe(true);
    now += SELF_APPROVAL_TTL_MS;
    expect(() => store.decide(A, "r", view.approvalId, 1, "approve")).toThrow();
    expect(store.list(A, "r")[0]).toMatchObject({ state: "expired" });
    expect(store.hasPending("r")).toBe(false);
  });
  test("rendering is bounded and strips control characters", () => {
    const [item] = renderChangeItems([{ key: "instructions", field: "instructions", tier: "direct", before: "x\u0007y", after: "z".repeat(5_000) }]);
    expect(item!.before).toBe("x y");
    expect(Array.from(item!.after).length).toBeLessThanOrEqual(301);
  });
});

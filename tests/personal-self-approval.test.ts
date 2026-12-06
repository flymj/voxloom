// Capability-widening config changes (agent_self.update_config) need the owner's approval; host_skills.* is a host-verified
// write that applies at once.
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
import type { AdminExecutionPort } from "../src/accounts/personal-tools/admin-protocol.ts";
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
  const state = { self: null as SelfExecutionPort | null, skills: null as SkillsExecutionPort | null, admin: null as AdminExecutionPort | null, await: Promise.withResolvers<{ status: string }>() };
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async (a) => { state.self = a.self ?? null; state.skills = a.skills ?? null; state.admin = a.admin ?? null; return { runRef: "ref-1", runtimeRunId: "rt-1", taskId: "task-1" }; },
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
    if (body.operation === "install") {
      const enable = (body.args as { enable?: boolean }).enable === true;
      if (enable) worker.state.def = { ...worker.state.def, skills: [{ name: "calc", digest: DIGEST }], revision: worker.state.def.revision + 1 };
      return { status: 200, body: { installed: { name: "calc", digest: DIGEST, description: "d", selection: { state: enable ? "selected" : "unselected" } }, provenance: { kind: "local", source: "x" }, enabled: enable, current_revision: worker.state.def.revision, effective: enable ? "future_run" : "installed_unselected" } };
    }
    const parsed = body.args as { names?: string[]; expected_revision?: number };
    if (parsed.expected_revision !== worker.state.def.revision) return { status: 409, body: { code: "revision_conflict", currentRevision: worker.state.def.revision } };
    const skills = (parsed.names ?? []).map(name => ({ name, digest: DIGEST }));
    worker.state.def = { ...worker.state.def, skills, revision: worker.state.def.revision + 1 };
    return { status: 200, body: { agent_revision: worker.state.def.revision, selected: skills, effective: "future_run" } };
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
  return { service, worker, agent, start, notes, skillCalls, stubState: s.state };
}

describe("agent_self.update_config", () => {
  test("a direct-only change writes immediately and creates no approval", async () => {
    const f = fixture();
    const { id, self } = await f.start();
    const result = await self.invoke("update_config", { expected_revision: 1, patch: { displayName: "Renamed", thinkingEffort: null } }, ctx());
    expect(result).toEqual({ agent_revision: 2, effective: "future_run", changed: ["displayName", "thinkingEffort"] });
    expect(f.worker.state.writes).toHaveLength(1);
    expect((await f.service.task(A, id)).selfApprovals).toBeUndefined();
  });

  test.each([
    ["a model change", { modelId: "fixture.other" }, "modelId"],
    ["a thinking effort increase", { thinkingEffort: "high" }, "thinkingEffort"],
    ["a knowledge base addition", { knowloomKbs: ["kb-new"] }, "knowloomKbs"],
  ])("%s writes nothing while it waits, shows the host-rendered diff, and answers the proposing call with the decision and no approval handle", async (_name, patch, field) => {
    const f = fixture();
    const { id, self } = await f.start();
    const call = self.invoke("update_config", { expected_revision: 1, patch: { displayName: "Mixed", ...patch } }, ctx());
    // The Change exists and the call that proposed it waits: nothing is written until the owner decides.
    await until(() => f.service.changesOfRun(A, id).length === 1);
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
    // No value reaches the trace while it waits.
    expect(JSON.stringify(await f.notes(id)).includes("Mixed")).toBe(false);
    // The owner's decision resumes the very call that proposed it; what the model gets back names the fields, never an id or token.
    await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "reject");
    const result = await call;
    expect(result).toMatchObject({ status: "rejected", effective: "future_run", needs_approval: [field] });
    expect(JSON.stringify(result)).not.toContain(approval.approvalId);
    expect(f.worker.state.writes).toEqual([]);
  });

  test("approve by the owner writes the frozen patch with the frozen confirm keys, source self and the approver as actor", async () => {
    const f = fixture();
    const { id, self } = await f.start();
    const call = self.invoke("update_config", { expected_revision: 1, patch: { modelId: "fixture.other", thinkingEffort: "high", displayName: "N" } }, ctx());
    await until(() => f.service.changesOfRun(A, id).length === 1);
    expect(f.worker.state.writes).toEqual([]);
    const approval = (await f.service.task(A, id)).selfApprovals![0]!;
    const after = await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve");
    expect(await call).toMatchObject({ agent_revision: 2, effective: "future_run" });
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
    const call = self.invoke("update_config", { expected_revision: 1, patch: { modelId: "fixture.other" } }, ctx());
    await until(() => f.service.changesOfRun(A, id).length === 1);
    const approval = (await f.service.task(A, id)).selfApprovals![0]!;
    const after = await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "reject");
    expect(await call).toMatchObject({ status: "rejected", effective: "future_run", needs_approval: ["modelId"] });
    expect(after.selfApprovals![0]).toMatchObject({ state: "rejected" });
    expect(f.worker.state.writes).toEqual([]);
    await expect(f.service.decideApproval(A, id, approval.approvalId, approval.revision + 1, "approve")).rejects.toMatchObject({ code: "CONFLICT" });
    expect(f.worker.state.writes).toEqual([]);
  });

  test("an expired approval cannot be approved and nothing is written", async () => {
    const f = fixture();
    const { id, self } = await f.start();
    const call = self.invoke("update_config", { expected_revision: 1, patch: { modelId: "fixture.other" } }, ctx());
    await until(() => f.service.changesOfRun(A, id).length === 1);
    const approval = (await f.service.task(A, id)).selfApprovals![0]!;
    setSystemTime(new Date(approval.expiresAt + 1));
    await expect(f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve")).rejects.toMatchObject({ code: "CONFLICT" });
    // The proposing call is told the Change ended without a decision.
    expect(await call).toMatchObject({ status: "expired", effective: "future_run" });
    expect((await f.service.task(A, id)).selfApprovals![0]).toMatchObject({ state: "expired" });
    expect(f.worker.state.writes).toEqual([]);
  });

  test("a stale approval revision is refused", async () => {
    const f = fixture();
    const { id, self } = await f.start();
    const call = self.invoke("update_config", { expected_revision: 1, patch: { modelId: "fixture.other" } }, ctx());
    await until(() => f.service.changesOfRun(A, id).length === 1);
    const approval = (await f.service.task(A, id)).selfApprovals![0]!;
    await expect(f.service.decideApproval(A, id, approval.approvalId, approval.revision + 5, "approve")).rejects.toMatchObject({ code: "CONFLICT" });
    expect(f.worker.state.writes).toEqual([]);
    // The refused decision decided nothing: the Change still waits, and the owner's real decision settles the call that proposed it.
    await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "reject");
    expect(await call).toMatchObject({ status: "rejected" });
    expect(f.worker.state.writes).toEqual([]);
  });

  test("the Agent changed meanwhile: approving fails closed with a stale outcome and writes nothing", async () => {
    const f = fixture();
    const { id, self } = await f.start();
    const call = self.invoke("update_config", { expected_revision: 1, patch: { modelId: "fixture.other" } }, ctx());
    await until(() => f.service.changesOfRun(A, id).length === 1);
    f.worker.bump();
    const approval = (await f.service.task(A, id)).selfApprovals![0]!;
    const after = await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve");
    expect(await call).toMatchObject({ status: "stale", effective: "future_run" });
    expect(after.selfApprovals![0]).toMatchObject({ state: "stale" });
    expect(after.selfApprovals![0]!.outcome).toContain("已被修改");
    expect(f.worker.state.writes).toEqual([]);
  });

  test("only the owner of the task can decide; another account sees nothing", async () => {
    const f = fixture();
    const { id, self } = await f.start();
    const call = self.invoke("update_config", { expected_revision: 1, patch: { modelId: "fixture.other" } }, ctx());
    await until(() => f.service.changesOfRun(A, id).length === 1);
    const approval = (await f.service.task(A, id)).selfApprovals![0]!;
    await expect(f.service.decideApproval(B, id, approval.approvalId, approval.revision, "approve")).rejects.toBeDefined();
    expect(f.worker.state.writes).toEqual([]);
    expect(f.service.task(B, id)).rejects.toBeDefined();
    // The foreign refusal decided nothing: the owner's own decision still settles the call that proposed it.
    await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "reject");
    expect(await call).toMatchObject({ status: "rejected" });
    expect(f.worker.state.writes).toEqual([]);
  });

  test("the same pending change is not duplicated", async () => {
    const f = fixture();
    const { id, self } = await f.start();
    const args = { expected_revision: 1, patch: { modelId: "fixture.other" } };
    const calls = [self.invoke("update_config", args, ctx("c0"))];
    await until(() => f.service.changesOfRun(A, id).length === 1);
    calls.push(self.invoke("update_config", args, ctx("c1")), self.invoke("update_config", args, ctx("c2")));
    // Every call is parked on the one Change (each one notes its proposal before it holds).
    await until(async () => (await f.notes(id)).filter(step => step.kind === "task.self_approval").length === 3);
    expect((await f.service.task(A, id)).selfApprovals).toHaveLength(1);
    const approval = (await f.service.task(A, id)).selfApprovals![0]!;
    await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "reject");
    for (const call of calls) expect(await call).toMatchObject({ status: "rejected" });
    expect((await f.service.task(A, id)).selfApprovals).toHaveLength(1);
    expect(f.worker.state.writes).toEqual([]);
  });
});

describe("host_skills", () => {
  test("install with enable and a later enable apply at once and create no owner approval", async () => {
    const f = fixture();
    const { id, skills } = await f.start();
    const staged = await skills.invoke("install", { source: "/skills/calc" }, ctx("i0"));
    expect(staged).toMatchObject({ enabled: false, effective: "installed_unselected" });
    expect((await f.service.task(A, id)).selfApprovals).toBeUndefined();
    const installed = await skills.invoke("install", { source: "/skills/calc", enable: true }, ctx("i1"));
    expect(installed).toMatchObject({ enabled: true, effective: "future_run" });
    // The worker receives the request unchanged: it installs and selects in one verified call.
    expect(f.skillCalls.filter(call => call.operation === "install")).toEqual([
      { operation: "install", args: { source: "/skills/calc" } },
      { operation: "install", args: { source: "/skills/calc", enable: true } },
    ]);
    expect(f.worker.state.writes).toEqual([]);
    const enabled = await skills.invoke("enable", { names: ["calc"], expected_revision: 2 }, ctx("e1"));
    expect(enabled).toMatchObject({ effective: "future_run", selected: [{ name: "calc", digest: DIGEST }] });
    expect(f.worker.state.writes).toEqual([]);
    expect((await f.service.task(A, id)).selfApprovals).toBeUndefined();
    expect((await f.notes(id)).map(step => step.detail)).toEqual([
      { operation: "host_skills.install", outcome: "applied", agent_revision: 1 },
      { operation: "host_skills.install", outcome: "applied", agent_revision: 2 },
      { operation: "host_skills.enable", outcome: "applied", agent_revision: 3 },
    ]);
  });

  test("an install asked to enable that only staged the package is a failure, not a silent half-apply", async () => {
    await expect(invokeAgentSkills({
      request: { source: { provider: "web", connectionScope: "s", conversationId: "c", messageId: "m" }, agent: { ownerAccountId: A, agentId: "agent-1", revision: 1 } },
      userId: A, requestId: randomUUID(), pinnedRevision: 1, operation: "install", args: { source: "/skills/calc", enable: true }, runId: "r", callId: "c",
      invokeAgentSkills: async () => ({ status: 200, body: { enabled: false, effective: "installed_unselected" } }),
    })).rejects.toMatchObject({ code: "self_failed" });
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
        await expect(invokeAgentSkills({ request: request(provider), userId: A, requestId: randomUUID(), pinnedRevision: 1, operation, args, runId: "r", callId: "c", invokeAgentSkills: invoke }))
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

describe("SelfApprovals control_tool", () => {
  const control = { tool: "publish_agent", args: { ref: "u/a", audience: "public" }, summary: "将 Agent X 的发布范围从 granted 扩大到 public",
    items: [{ key: "audience", label: "受众", before: "granted", after: "public" }] };
  const change = { kind: "control_tool" as const, control, expectedRevision: 0, patch: {}, items: [] };
  test("creates without classifier items, renders control items, summarizes, and hands control to the apply step", () => {
    const store = new SelfApprovals();
    const view = store.create({ userId: A, requestId: "r", ownerAccountId: A, agentId: "g", change });
    expect(view).toMatchObject({ kind: "control_tool", state: "pending", items: [{ label: "受众", tier: "confirm", before: "granted", after: "public" }] });
    expect(store.firstPending(A, "r")).toMatchObject({ kind: "control_tool", summary: control.summary });
    const apply = store.decide(A, "r", view.approvalId, 1, "approve");
    expect(apply?.control).toEqual(control);
    store.finish(view.approvalId, "applied");
    expect(store.list(A, "r")[0]!.outcome).toContain("已执行");
  });
  test("a control change without a call, or a call on another kind, is refused", () => {
    const store = new SelfApprovals();
    expect(() => store.create({ userId: A, requestId: "r", ownerAccountId: A, agentId: "g", change: { kind: "control_tool", expectedRevision: 0, patch: {}, items: [] } })).toThrow();
    expect(() => store.create({ userId: A, requestId: "r", ownerAccountId: A, agentId: "g", change: { ...change, kind: "agent_config" } })).toThrow();
    expect(() => store.create({ userId: A, requestId: "r", ownerAccountId: A, agentId: "g", change: { ...change, control: { ...control, items: [] } } })).toThrow();
  });
  test("agent_config approvals carry no control", () => {
    const store = new SelfApprovals();
    const view = store.create({ userId: A, requestId: "r", ownerAccountId: A, agentId: "g", change: { kind: "agent_config", expectedRevision: 3, patch: { modelId: "m2" }, items: [{ key: "modelId", field: "modelId", tier: "confirm", before: "m1", after: "m2" }] } });
    expect(store.decide(A, "r", view.approvalId, 1, "approve")?.control).toBeUndefined();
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
  test("ownerOf names the account whose Agent the approval writes, for the decider's own task only", () => {
    const store = new SelfApprovals();
    // voxloom_admin: the chat principal A manages its own Agent while talking to B's shared Agent.
    const view = store.create({ userId: A, requestId: "r", ownerAccountId: A, agentId: "mine", change });
    expect(store.ownerOf(A, "r", view.approvalId)).toBe(A);
    expect(store.ownerOf(B, "r", view.approvalId)).toBeNull();
    expect(store.ownerOf(A, "other", view.approvalId)).toBeNull();
    expect(store.ownerOf(A, "r", "missing")).toBeNull();
    // agent_self on a shared Agent: the record carries the Agent's owner, so a non-owner decider is refused upstream.
    const shared = store.create({ userId: A, requestId: "r2", ownerAccountId: B, agentId: "theirs", change });
    expect(store.ownerOf(A, "r2", shared.approvalId)).toBe(B);
  });
  test("rendering is bounded and strips control characters", () => {
    const [item] = renderChangeItems([{ key: "instructions", field: "instructions", tier: "direct", before: "x\u0007y", after: "z".repeat(5_000) }]);
    expect(item!.before).toBe("x y");
    expect(Array.from(item!.after).length).toBeLessThanOrEqual(301);
  });
});

describe("control_tool approvals through the service", () => {
  const entry = { entryId: "e", ownerAccountId: A, agentId: "a1", audience: "public", enabled: true, revision: 1, anonymousExecution: false, capabilities: { plugins: [], mcp: [] }, knowledge: [], agentRevision: 3, fingerprint: "f" };
  function wire(f: ReturnType<typeof fixture>, publish: () => Promise<unknown>) {
    const seen: Array<{ confirmed: unknown }> = [];
    f.service.setAdmin({ tenant: null, context: principal => ({ principal, ownedAgents: () => [], service: { mcpEntry: () => null, publishMcpEntry: async () => { seen.push({ confirmed: true }); return await publish(); } } }) as never });
    return seen;
  }
  const publishArgs = { ref: A + "/a1", expectedRevision: 3, audience: "public" };

  test("a widening publish waits for the owner, then re-runs with ownerConfirmed and ends applied", async () => {
    const f = fixture();
    const published: unknown[] = [];
    wire(f, async () => { published.push(1); return entry; });
    const { id } = await f.start();
    const admin = f.stubState.admin;
    expect(admin).not.toBeNull();
    const call = admin!.invoke("publish_agent", publishArgs, ctx());
    await until(() => f.service.changesOfRun(A, id).length === 1);
    expect(published).toEqual([]);
    const approval = (await f.service.task(A, id)).selfApprovals![0]!;
    expect(approval).toMatchObject({ kind: "control_tool", state: "pending" });
    await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve");
    expect(await call).toMatchObject({ ok: true, payload: { status: "applied", effective: "future_run", needsApproval: ["受众"] } });
    expect(published).toEqual([1]);
    expect((await f.service.task(A, id)).selfApprovals![0]).toMatchObject({ state: "applied" });
  });

  test("a rejected control approval never runs the tool", async () => {
    const f = fixture();
    const published: unknown[] = [];
    wire(f, async () => { published.push(1); return entry; });
    const { id } = await f.start();
    const admin = f.stubState.admin;
    expect(admin).not.toBeNull();
    const call = admin!.invoke("publish_agent", publishArgs, ctx());
    await until(() => f.service.changesOfRun(A, id).length === 1);
    const approval = (await f.service.task(A, id)).selfApprovals![0]!;
    await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "reject");
    expect(await call).toMatchObject({ ok: true, payload: { status: "rejected", effective: "future_run" } });
    expect(published).toEqual([]);
    expect((await f.service.task(A, id)).selfApprovals![0]).toMatchObject({ state: "rejected" });
  });
  test("an operator's platform proposal becomes an approval and re-runs as the operator; a non-operator never reaches the tool", async () => {
    const f = fixture();
    const deleted: string[] = [];
    const platform = { accounts: { getGroup: (id: string) => ({ groupId: id, name: "研发", memberCount: 3 }), deleteGroup: (id: string) => { deleted.push(id); return true; } }, onGroupMembersChanged: () => {} };
    let operator = true;
    f.service.setAdmin({ tenant: null, isOperator: () => operator,
      context: principal => ({ principal, ownedAgents: () => [], service: {}, ...(principal.operator === true ? { platform } : {}) }) as never });
    const { id } = await f.start();
    const admin = f.stubState.admin;
    expect(admin).not.toBeNull();
    const call = admin!.invoke("delete_group", { groupId: "g1" }, ctx());
    await until(() => f.service.changesOfRun(A, id).length === 1);
    expect(deleted).toEqual([]);
    const approval = (await f.service.task(A, id)).selfApprovals![0]!;
    expect(approval).toMatchObject({ kind: "control_tool", state: "pending" });
    await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve");
    expect(await call).toMatchObject({ ok: true, payload: { status: "applied", effective: "future_run", needsApproval: ["账号组 研发"] } });
    expect(deleted).toEqual(["g1"]);
    expect((await f.service.task(A, id)).selfApprovals![0]).toMatchObject({ state: "applied" });
  });

  test("an approval of an operator proposal fails closed once the account is no longer an operator", async () => {
    const f = fixture();
    const deleted: string[] = [];
    const platform = { accounts: { getGroup: (id: string) => ({ groupId: id, name: "研发", memberCount: 3 }), deleteGroup: (id: string) => { deleted.push(id); return true; } }, onGroupMembersChanged: () => {} };
    let operator = true;
    f.service.setAdmin({ tenant: null, isOperator: () => operator,
      context: principal => ({ principal, ownedAgents: () => [], service: {}, ...(principal.operator === true ? { platform } : {}) }) as never });
    const { id } = await f.start();
    const call = f.stubState.admin!.invoke("delete_group", { groupId: "g1" }, ctx());
    await until(() => f.service.changesOfRun(A, id).length === 1);
    const approval = (await f.service.task(A, id)).selfApprovals![0]!;
    operator = false;
    await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve");
    expect(await call).toMatchObject({ ok: true, payload: { status: "failed", effective: "future_run" } });
    expect(deleted).toEqual([]);
    expect((await f.service.task(A, id)).selfApprovals![0]).toMatchObject({ state: "failed" });
  });
});

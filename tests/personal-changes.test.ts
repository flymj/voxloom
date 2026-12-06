// V2: Changes at the service level (both origins, undo, failure) and the owner-door decisions of host-only approvals.
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyAgentChange } from "../src/admin/agent-change.ts";
import { APP_CHANGE_REQUEST, CHANGE_RETENTION_MS, SELF_APPROVAL_TTL_MS, SelfApprovals, changeDigest } from "../src/accounts/personal-tools/self-approvals.ts";
import type { SelfRestoreAgent, SelfUpdateAgent } from "../src/accounts/personal-tools/self-config.ts";
import type { AdminExecutionPort } from "../src/accounts/personal-tools/admin-protocol.ts";
import type { SelfExecutionPort } from "../src/accounts/personal-tools/self-protocol.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { AgentApiHttp } from "../src/agents/api/http.ts";
import { executeControlTool } from "../src/control/execute.ts";
import { McpToolError } from "../src/control/catalog.ts";
import { decideTaskApproval } from "../src/control/task-ops.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { Registry } from "../src/storage/registry.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const cleanups: Array<() => void> = [];
afterEach(() => { setSystemTime(); for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* best effort */ } } });
const until = async (check: () => boolean | Promise<boolean>) => { for (let i = 0; i < 400; i += 1) { if (await check()) return; await Bun.sleep(10); } throw new Error("timeout"); };
const ctx = (callId = "call-1") => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 30_000, runId: "run-1", callId });

function fixture(options: { failWrites?: boolean; restore?: "ok" | "conflict" | "confirm" | "down" } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-changes-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model", "other"], sharedModels: ["model", "other"] },
  ] });
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief.", thinkingEffort: "low" });
  const state = { def: structuredClone(agent) as typeof agent, writes: 0, restores: [] as Array<{ revision: number; expectedRevision: number; acknowledged: string[] }> };
  const updateAgent: SelfUpdateAgent = async (_owner, _id, body) => {
    if (options.failWrites && body.acknowledged.length > 0) return { status: 500, body: { code: "internal_error" } };
    if (body.expectedRevision !== state.def.revision) return { status: 409, body: { code: "revision_conflict", currentRevision: state.def.revision } };
    const next = { ...state.def, ...body.patch } as typeof state.def;
    const { items } = classifyAgentChange(state.def, next);
    if (items.some(item => item.tier === "confirm" && !body.acknowledged.includes(item.key))) return { status: 409, body: { code: "confirmation_required", items } };
    state.def = { ...next, revision: state.def.revision + 1 };
    state.writes += 1;
    return { status: 200, body: { revision: state.def.revision, items } };
  };
  const restoreAgent: SelfRestoreAgent = async (_owner, _id, body) => {
    state.restores.push(body);
    if (options.restore === "down") throw new Error("down");
    if (options.restore === "confirm") return { status: 409, body: { code: "confirmation_required" } };
    if (options.restore === "conflict" || body.expectedRevision !== state.def.revision) return { status: 409, body: { code: "revision_conflict", currentRevision: state.def.revision } };
    state.def = { ...state.def, revision: state.def.revision + 1 };
    return { status: 200, body: { agent: { revision: state.def.revision }, items: [], skipped: [] } };
  };
  const held = { self: null as SelfExecutionPort | null, admin: null as AdminExecutionPort | null, await: Promise.withResolvers<{ status: string }>() };
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async (a) => { held.self = a.self ?? null; held.admin = a.admin ?? null; return { runRef: "ref-1", runtimeRunId: "rt-1", taskId: "task-1" }; },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "task-1" }),
    runStatus: async () => ({ status: "completed" }), cancelRun: async () => {}, awaitRun: () => held.await.promise, releaseRun: () => {},
  };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true, updateAgent, restoreAgent,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, loadAgent: (_p, ref) => registry.getAgent(ref.agentId), executor: { link: () => link, boundaryVerified: () => true } },
  });
  cleanups.push(() => service.close());
  service.executorCallbacks();
  // The live revision of the Agent, as the control context reads it.
  service.setAdmin({ tenant: null, context: principal => ({ principal, agents: { get: () => ({ revision: state.def.revision }) } }) as never });
  const start = async () => {
    const id = (await service.createTask(A, { agent: { ownerAccountId: A, agentId: agent.agentId, revision: agent.revision }, input: "Task", idempotencyKey: randomUUID() })).request.requestId;
    await until(() => held.self !== null);
    return { id, self: held.self! };
  };
  return { service, state, agent, start };
}
const widen = { expected_revision: 1, patch: { thinkingEffort: "high", displayName: "Renamed" } };

describe("model-origin Changes", () => {
  test("a pending run proposal is exposed as a Change: summary, frozen digest, no secrets, the model learns nothing", async () => {
    const f = fixture();
    const { id, self } = await f.start();
    const call = self.invoke("update_config", widen, ctx());
    // The proposing call waits: the Change is what the owner sees, and nothing is written until it is decided.
    await until(() => f.service.changesOfRun(A, id).length === 1);
    const [c] = f.service.changesOfRun(A, id);
    expect(c).toMatchObject({ origin: "model", runId: id, tool: "update_config", summary: "修改配置", tier: "confirm", state: "pending", fields: [], undoable: false, undoneAt: null });
    expect(c!.digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(c!.expiresAt - c!.createdAt).toBe(SELF_APPROVAL_TTL_MS);
    expect(c!.items.map(item => item.label)).toEqual(expect.arrayContaining(["思考强度", "显示名称"]));
    // The run view's selfApprovals entry is untouched (older clients) and carries no digest or summary.
    const view = (await f.service.task(A, id)).selfApprovals![0]!;
    expect(view.approvalId).toBe(c!.changeId);
    expect(Object.keys(view)).not.toContain("digest");
    expect(Object.keys(view)).not.toContain("summary");
    // Owner-private: another account does not see it.
    expect(f.service.change(B, c!.changeId)).toBeNull();
    expect(f.service.changes(B)).toEqual([]);
    expect(f.service.changes(A, { state: "pending" }).map(x => x.changeId)).toEqual([c!.changeId]);
    // The owner's refusal resumes the very call that proposed it; what the model gets back names no id and no digest.
    await f.service.decideChange(A, c!.changeId, "reject");
    const answer = await call;
    expect(answer).toMatchObject({ status: "rejected", effective: "future_run" });
    expect(JSON.stringify(answer)).not.toContain(c!.changeId);
    expect(JSON.stringify(answer)).not.toContain(c!.digest);
    expect(f.state.writes).toBe(0);
  });

  test("approve through decideChange applies the frozen patch, records the revisions and undo restores them", async () => {
    const f = fixture();
    const { id, self } = await f.start();
    const call = self.invoke("update_config", widen, ctx());
    await until(() => f.service.changesOfRun(A, id).length === 1);
    const [c] = f.service.changesOfRun(A, id);
    const done = await f.service.decideChange(A, c!.changeId, "approve");
    expect(await call).toMatchObject({ agent_revision: 2, effective: "future_run" });
    expect(done).toMatchObject({ state: "applied", undoable: true });
    expect(f.state.writes).toBe(1);
    const undone = await f.service.undoChange(A, c!.changeId);
    expect(undone.agentRevision).toBe(3);
    expect(undone.change).toMatchObject({ undoable: false });
    expect(f.state.restores).toEqual([{ revision: 1, expectedRevision: 2, acknowledged: [] }]);
    await expect(f.service.undoChange(A, c!.changeId)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(f.state.restores).toHaveLength(1);
  });

  test("undo is refused as stale (and stays refused) once the Agent moved; the restore is never attempted", async () => {
    const f = fixture();
    const { id, self } = await f.start();
    const call = self.invoke("update_config", widen, ctx());
    await until(() => f.service.changesOfRun(A, id).length === 1);
    const [c] = f.service.changesOfRun(A, id);
    await f.service.decideChange(A, c!.changeId, "approve");
    expect(await call).toMatchObject({ agent_revision: 2 });
    f.state.def = { ...f.state.def, revision: f.state.def.revision + 1 }; // the Console edited it meanwhile
    expect(f.service.change(A, c!.changeId)).toMatchObject({ undoable: false });
    await expect(f.service.undoChange(A, c!.changeId)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(f.state.restores).toEqual([]);
  });

  test("a restore that loses the race at the worker is stale for good; a down worker is unavailable and leaves undo possible", async () => {
    const raced = fixture({ restore: "conflict" });
    const run1 = await raced.start();
    const call1 = run1.self.invoke("update_config", widen, ctx());
    await until(() => raced.service.changesOfRun(A, run1.id).length === 1);
    const [c1] = raced.service.changesOfRun(A, run1.id);
    await raced.service.decideChange(A, c1!.changeId, "approve");
    expect(await call1).toMatchObject({ agent_revision: 2 });
    await expect(raced.service.undoChange(A, c1!.changeId)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(raced.service.change(A, c1!.changeId)).toMatchObject({ undoable: false });

    const down = fixture({ restore: "down" });
    const run2 = await down.start();
    const call2 = run2.self.invoke("update_config", widen, ctx());
    await until(() => down.service.changesOfRun(A, run2.id).length === 1);
    const [c2] = down.service.changesOfRun(A, run2.id);
    await down.service.decideChange(A, c2!.changeId, "approve");
    expect(await call2).toMatchObject({ agent_revision: 2 });
    await expect(down.service.undoChange(A, c2!.changeId)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(down.service.change(A, c2!.changeId)).toMatchObject({ undoable: true });

    const confirm = fixture({ restore: "confirm" });
    const run3 = await confirm.start();
    const call3 = run3.self.invoke("update_config", widen, ctx());
    await until(() => confirm.service.changesOfRun(A, run3.id).length === 1);
    const [c3] = confirm.service.changesOfRun(A, run3.id);
    await confirm.service.decideChange(A, c3!.changeId, "approve");
    expect(await call3).toMatchObject({ agent_revision: 2 });
    await expect(confirm.service.undoChange(A, c3!.changeId)).rejects.toBeInstanceOf(McpToolError);
  });

  test("reject, expiry, stale and failed leave nothing written and name their state; failed carries the tool's code", async () => {
    const f = fixture();
    const a = await f.start();
    const callA = a.self.invoke("update_config", widen, ctx());
    await until(() => f.service.changesOfRun(A, a.id).length === 1);
    const [rej] = f.service.changesOfRun(A, a.id);
    expect(await f.service.decideChange(A, rej!.changeId, "reject")).toMatchObject({ state: "rejected", undoable: false });
    expect(await callA).toMatchObject({ status: "rejected" });
    await expect(f.service.decideChange(A, rej!.changeId, "approve")).rejects.toMatchObject({ code: "CONFLICT" });
    expect(f.state.writes).toBe(0);

    const b = await f.start();
    const callB = b.self.invoke("update_config", { expected_revision: 1, patch: { thinkingEffort: "high" } }, ctx("call-2"));
    await until(() => f.service.changesOfRun(A, b.id).length === 1);
    const pending = f.service.changesOfRun(A, b.id).find(x => x.state === "pending")!;
    setSystemTime(new Date(pending.expiresAt + 1));
    await expect(f.service.decideChange(A, pending.changeId, "approve")).rejects.toMatchObject({ code: "CONFLICT" });
    expect(f.service.change(A, pending.changeId)).toMatchObject({ state: "expired" });
    // The proposing call is told the Change ended without a decision.
    expect(await callB).toMatchObject({ status: "expired" });
    setSystemTime();

    const broken = fixture({ failWrites: true });
    const c = await broken.start();
    const callC = c.self.invoke("update_config", widen, ctx());
    await until(() => broken.service.changesOfRun(A, c.id).length === 1);
    const [bad] = broken.service.changesOfRun(A, c.id);
    expect(await broken.service.decideChange(A, bad!.changeId, "approve")).toMatchObject({ state: "failed", undoable: false, failure: { code: "internal_error" } });
    expect(await callC).toMatchObject({ status: "failed", failure_code: "internal_error" });
  });
});

describe("app-origin records", () => {
  const control = { tool: "add_mcp_server", args: { serverId: "s" }, summary: "为 MCP 服务 s 开启写权限", items: [{ key: "readOnly", label: "写权限", before: "只读", after: "可写" }] };
  const frozen = { kind: "control_tool" as const, control, expectedRevision: 0, patch: {}, items: [] };

  test("retention: a pending record lives the park TTL, an ended one 24 hours from its end, and neither is shared across owners", () => {
    let now = 1_000_000;
    const store = new SelfApprovals(() => now);
    const pending = store.create({ userId: A, requestId: APP_CHANGE_REQUEST, ownerAccountId: A, agentId: "", origin: "app", tool: "add_mcp_server", change: frozen });
    expect(store.change(A, pending.approvalId)).toMatchObject({ origin: "app", state: "pending", tier: "confirm" });
    expect(store.change(A, pending.approvalId)!.runId).toBeUndefined();
    expect(store.change(B, pending.approvalId)).toBeNull();
    // Re-submitting the identical pending proposal returns the same record.
    expect(store.create({ userId: A, requestId: APP_CHANGE_REQUEST, ownerAccountId: A, agentId: "", origin: "app", tool: "add_mcp_server", change: frozen }).approvalId).toBe(pending.approvalId);
    now += SELF_APPROVAL_TTL_MS + 1;
    expect(store.change(A, pending.approvalId)).toMatchObject({ state: "expired" });
    const applied = store.recordApplied({ userId: A, kind: "control_tool", tool: "remove_mcp_server", summary: "执行 remove_mcp_server", ownerAccountId: A, agentId: "" });
    expect(applied).toMatchObject({ state: "applied", tier: "direct", undoable: false });
    expect(store.change(A, applied.changeId)).toMatchObject({ state: "applied" });
    now += CHANGE_RETENTION_MS;
    expect(store.change(A, applied.changeId)).toBeNull();
    expect(store.changes(A)).toEqual([]);
  });

  test("the digest is stable for the same frozen proposal and changes with anything shown or written", () => {
    const one = new SelfApprovals(), two = new SelfApprovals();
    const make = (store: SelfApprovals, args: Record<string, unknown> = control.args) => store.create({ userId: A, requestId: APP_CHANGE_REQUEST, ownerAccountId: A, agentId: "", origin: "app", tool: "add_mcp_server", change: { ...frozen, control: { ...control, args } } });
    const d1 = one.change(A, make(one).approvalId)!.digest;
    expect(two.change(A, make(two).approvalId)!.digest).toBe(d1);
    expect(one.change(A, make(one, { serverId: "other" }).approvalId)!.digest).not.toBe(d1);
    expect(changeDigest({ b: 1, a: 2 })).toBe(changeDigest({ a: 2, b: 1 }));
  });

  test("a per-owner cap drops the oldest ended record first and never a pending one of another owner", () => {
    const store = new SelfApprovals();
    const other = store.create({ userId: B, requestId: APP_CHANGE_REQUEST, ownerAccountId: B, agentId: "", origin: "app", tool: "add_mcp_server", change: frozen });
    const first = store.recordApplied({ userId: A, kind: "control_tool", tool: "t", summary: "s", ownerAccountId: A, agentId: "" });
    for (let i = 0; i < 100; i += 1) store.recordApplied({ userId: A, kind: "control_tool", tool: "t", summary: "s", ownerAccountId: A, agentId: "" });
    expect(store.change(A, first.changeId)).toBeNull();
    expect(store.changes(A)).toHaveLength(100);
    expect(store.change(B, other.approvalId)).toMatchObject({ state: "pending" });
  });
});

describe("owner-door decisions of host-only approvals", () => {
  const principal = (preset: "management" | "usage") => ({ userId: A, displayName: "a", preset });
  const http = (service: PersonalToolsService, preset: "management" | "usage") => new AgentApiHttp({
    authenticate: () => principal(preset), service, context: () => ({ service, agents: { list: () => [], get: () => null } }) as never,
  });
  const decideRoute = (api: AgentApiHttp, id: string, approvalId: string, revision: number) => api.handle(new Request(`http://x/api/agent/v1/runs/${id}/approvals/${approvalId}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedRevision: revision, decision: "approve" }),
  })) as Promise<Response>;

  test("a management key decides a self approval; a usage key is refused with confirmation_required and nothing is written", async () => {
    const f = fixture();
    const { id, self } = await f.start();
    const call = self.invoke("update_config", widen, ctx());
    await until(() => f.service.changesOfRun(A, id).length === 1);
    const approval = (await f.service.task(A, id)).selfApprovals![0]!;
    const refused = await decideRoute(http(f.service, "usage"), id, approval.approvalId, approval.revision);
    expect([refused.status, (await refused.json() as { code: string }).code]).toEqual([409, "confirmation_required"]);
    expect(f.state.writes).toBe(0);
    const ok = await decideRoute(http(f.service, "management"), id, approval.approvalId, approval.revision);
    expect(ok.status).toBe(200);
    const body = await ok.json() as { run: { selfApprovals: Array<{ state: string }>; changes: Array<{ state: string; origin: string; runId: string }> } };
    expect(body.run.selfApprovals[0]!.state).toBe("applied");
    expect(body.run.changes).toMatchObject([{ state: "applied", origin: "model", runId: id }]); // the run view reports its own Changes
    expect(f.state.writes).toBe(1);
    // The owner door's decision resumes the call that proposed the Change.
    expect(await call).toMatchObject({ agent_revision: 2, effective: "future_run" });
  });

  test("the owner door decides self and MCP approvals through their existing paths; remote MCP approve_task still refuses host-only approvals", async () => {
    const decided: unknown[] = [];
    const service = {
      task: async () => ({ approvals: [], selfApprovals: [{ approvalId: "self-1" }], mcpApprovals: [{ approvalId: "mcp-1" }] }),
      decideApproval: async (...args: unknown[]) => { decided.push(args); return { ok: true }; },
    } as unknown as PersonalToolsService;
    for (const approvalId of ["self-1", "mcp-1"]) {
      // Default (remote MCP approve_task, usage keys): refused.
      await expect(decideTaskApproval(service, A, "t", approvalId, 1, "approve")).rejects.toMatchObject({ code: "confirmation_required" });
      const viaTool = await executeControlTool("approve_task", { taskId: "t", approvalId, expectedRevision: 1, decision: "approve" }, { principal: { userId: A, displayName: "a", preset: "management" }, service, agents: { list: () => [], get: () => null } } as never);
      expect([viaTool.isError, (viaTool.payload as { code: string }).code]).toEqual([true, "confirmation_required"]);
      expect(decided).toEqual([]);
    }
    // Owner door with a management key: decided through the existing path.
    for (const approvalId of ["self-1", "mcp-1"]) await decideTaskApproval(service, A, "t", approvalId, 1, "approve", { ownerDoor: true });
    expect(decided).toEqual([[A, "t", "self-1", 1, "approve"], [A, "t", "mcp-1", 1, "approve"]]);
  });
});

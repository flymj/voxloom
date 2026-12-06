// Standing approvals wired into the control plane (design D5): a matching grant applies a low-risk change directly with the same
// frozen receipt and undo a manual approval produces, never a pending card; revocation is immediate; fields and authority-widening
// shapes always keep their card; the owner manages grants through the service accessors and they survive a restart.
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyAgentChange } from "../src/admin/agent-change.ts";
import type { SelfUpdateAgent } from "../src/accounts/personal-tools/self-config.ts";
import type { AdminExecutionPort } from "../src/accounts/personal-tools/admin-protocol.ts";
import type { SelfExecutionPort } from "../src/accounts/personal-tools/self-protocol.ts";
import { createGroupTurnPort } from "../src/groups/ports.ts";
import { PersonalToolsService, type PersonalExecutorLink, type PersonalToolsServiceOptions } from "../src/accounts/personal-tools/service.ts";
import { standingAutoAppliable } from "../src/accounts/personal-tools/standing-approvals.ts";
import { ok, toolError, type ControlPrincipal } from "../src/control/catalog.ts";
import { gateConfirmTier } from "../src/control/confirm-tier.ts";
import type { TenantToolClient } from "../src/control/tenant-client.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { Registry } from "../src/storage/registry.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const cleanups: Array<() => void> = [];
afterEach(() => { setSystemTime(); for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* best effort */ } } });
const until = async (check: () => boolean | Promise<boolean>) => { for (let i = 0; i < 400; i += 1) { if (await check()) return; await Bun.sleep(10); } throw new Error("timeout"); };
const ctx = (callId = "call-1") => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 30_000, runId: "run-1", callId });
const caller: ControlPrincipal = { userId: A, displayName: "a", preset: "management", channel: "app" };

/** True while `pending` has not settled: the call is parked, not merely slow. */
const stillParked = async (pending: Promise<unknown>): Promise<boolean> => {
  const marker = Symbol("parked");
  const raced = await Promise.race([pending.then(() => "settled" as const), Bun.sleep(50).then(() => marker)]);
  return raced === marker;
};

/** The owner worker: revision CAS, classification, acknowledgement. `beforeApply` runs just before an acknowledged write (to move the revision). */
function fakeWorker(initial: Parameters<typeof classifyAgentChange>[0] & { revision: number }, beforeApply?: () => void) {
  const state = { def: structuredClone(initial) as typeof initial, writes: [] as Array<{ patch: Record<string, unknown>; acknowledged: string[]; revision: number }> };
  const updateAgent: SelfUpdateAgent = async (_owner, _id, body) => {
    if (body.acknowledged.length > 0) beforeApply?.();
    if (body.expectedRevision !== state.def.revision) return { status: 409, body: { code: "revision_conflict", currentRevision: state.def.revision } };
    const next = { ...state.def, ...body.patch } as typeof state.def;
    const { items } = classifyAgentChange(state.def, next);
    if (body.dryRun) return { status: 200, body: { revision: state.def.revision, items, dryRun: true } };
    if (items.some(item => item.tier === "confirm" && !body.acknowledged.includes(item.key))) return { status: 409, body: { code: "confirmation_required", items } };
    state.def = { ...next, revision: state.def.revision + 1 };
    state.writes.push({ patch: body.patch, acknowledged: body.acknowledged, revision: state.def.revision });
    return { status: 200, body: { revision: state.def.revision, items } };
  };
  return { state, updateAgent, bump: () => { state.def = { ...state.def, revision: state.def.revision + 1 }; } };
}

function fixture(beforeApply?: () => void) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-standing-autoapply-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model", "other"], sharedModels: ["model", "other"] },
  ] });
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief.", thinkingEffort: "low" });
  const worker = fakeWorker(agent, beforeApply);
  // The tenant as /changes and the chat port see it: update_agent previews with dryRun and honours the host-only ownerConfirmed flag.
  const tenantLog: Array<{ name: string; confirmed: boolean }> = [];
  const tenant: TenantToolClient = {
    async invoke(principal, name, args) {
      tenantLog.push({ name, confirmed: principal.ownerConfirmed === true });
      if (name === "update_agent") {
        const patch: Record<string, unknown> = { ...(args.name === undefined ? {} : { displayName: args.name }), ...(args.model === undefined ? {} : { modelId: args.model }),
          ...(args.instructions === undefined ? {} : { instructions: args.instructions }), ...(args.thinkingEffort === undefined ? {} : { thinkingEffort: args.thinkingEffort }) };
        const next = { ...worker.state.def, ...patch } as typeof worker.state.def;
        const { items } = classifyAgentChange(worker.state.def, next);
        const acknowledged = principal.ownerConfirmed === true ? items.filter(item => item.tier === "confirm").map(item => item.key) : [];
        const response = await worker.updateAgent(A, agent.agentId, { expectedRevision: Number(args.expectedRevision), patch, acknowledged, actor: principal.userId, dryRun: args.dryRun === true });
        const body = response.body as Record<string, unknown>;
        if (response.status === 409) return toolError(body.code as string, "conflict", body.code === "confirmation_required" ? { items: body.items } : undefined);
        return ok({ ...body, name: worker.state.def.displayName });
      }
      if (name === "publish_agent") {
        return toolError("confirmation_required", "needs owner", { proposal: { tool: name, agentId: agent.agentId, args: { ...args }, summary: "扩大发布范围", items: [{ key: "audience", label: "受众", before: "granted", after: "public" }] } });
      }
      return toolError("unknown_tool", name);
    },
  };
  const held = { self: null as SelfExecutionPort | null, admin: null as AdminExecutionPort | null, await: Promise.withResolvers<{ status: string }>() };
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async (a) => { held.self = a.self ?? null; held.admin = a.admin ?? null; return { runRef: "ref-1", runtimeRunId: "rt-1", taskId: "task-1" }; },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "task-1" }),
    runStatus: async () => ({ status: "completed" }), cancelRun: async () => {}, awaitRun: () => held.await.promise, releaseRun: () => {},
  };
  const options: PersonalToolsServiceOptions = {
    platformRoot: root, isUserEnabled: () => true, updateAgent: worker.updateAgent,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, loadAgent: (_p: unknown, ref: { agentId: string }) => registry.getAgent(ref.agentId), executor: { link: () => link, boundaryVerified: () => true } },
  };
  const service = new PersonalToolsService(options);
  cleanups.push(() => service.close());
  service.executorCallbacks();
  service.setAdmin({
    tenant,
    context: principal => ({
      principal, service, agents: { list: () => [{ agentId: agent.agentId }], get: () => ({ revision: worker.state.def.revision, name: "Assistant" }) },
      ownedAgents: () => [{ ...worker.state.def, enabled: true }],
    }) as never,
  });
  const start = async () => {
    const id = (await service.createTask(A, { agent: { ownerAccountId: A, agentId: agent.agentId, revision: agent.revision }, input: "Task", idempotencyKey: randomUUID() })).request.requestId;
    await until(() => held.self !== null && held.admin !== null);
    return { id, self: held.self!, admin: held.admin! };
  };
  /** A turn the group chat granted: the same admission as `POST /runs` with the group marker (src/groups). It never holds the account-management port. */
  const startGroupTurn = async () => {
    const id = (await service.createTask(A, { agent: { ownerAccountId: A, agentId: agent.agentId, revision: agent.revision }, input: "Group turn", idempotencyKey: randomUUID() }, "mcp",
      { conversation: `group.${"G".repeat(26)}.abcdef01`, groupChat: { groupId: "G".repeat(26) } })).request.requestId;
    await until(() => held.self !== null);
    return { id, self: held.self!, admin: held.admin };
  };
  return { service, worker, agent, start, startGroupTurn, tenantLog, root, options };
}
const ref = (f: { agent: { agentId: string } }) => `${A}/${f.agent.agentId}`;
const scheduleArgs = (f: { agent: { agentId: string } }) => ({ ref: ref(f), message: "每日汇总", schedule: { kind: "daily", time: "09:00", timezone: "Asia/Shanghai" } });

describe("agent_self.update_config under a standing approval", () => {
  test("approve_always applies the card and grants the scope; the next same-kind change applies with a receipt and no card", async () => {
    const f = fixture();
    const { id, self } = await f.start();
    // No grant yet, so this one becomes a card: the call that proposed it parks until the owner answers.
    const call = self.invoke("update_config", { expected_revision: 1, patch: { modelId: "fixture.other" } }, ctx());
    await until(() => f.service.changesOfRun(A, id).length === 1);
    const approval = (await f.service.task(A, id)).selfApprovals![0]!;
    expect(approval).toMatchObject({ state: "pending", standingEligible: true });
    expect(await stillParked(call)).toBe(true);
    expect(f.worker.state.writes).toEqual([]);
    const after = await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve_always");
    expect(after.selfApprovals![0]).toMatchObject({ state: "applied" });
    expect(await call).toMatchObject({ agent_revision: 2, effective: "future_run", changed: ["modelId"] });
    expect(f.worker.state.writes).toHaveLength(1);
    const grants = f.service.standingApprovals(A);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ tool: "update_config", agentId: f.agent.agentId, ownerAccountId: A, revokedAt: null, sourceApprovalId: approval.approvalId });
    // The next model switch applies directly, without a decision and without parking: an applied receipt with the revision undo, and no pending card.
    const result = await self.invoke("update_config", { expected_revision: 2, patch: { modelId: "fixture.model" } }, ctx("c2"));
    expect(result).toEqual({ agent_revision: 3, effective: "future_run", changed: ["modelId"] });
    expect(f.worker.state.writes).toHaveLength(2);
    const task = await f.service.task(A, id);
    expect(task.status).not.toBe("waiting_for_approval");
    expect(task.selfApprovals!.every(item => item.state === "applied")).toBe(true);
    const receipts = f.service.changesOfRun(A, id);
    expect(receipts).toHaveLength(2);
    expect(receipts.every(change => change.state === "applied" && /^[0-9a-f]{64}$/.test(change.digest))).toBe(true);
    expect(receipts.some(change => change.undoable)).toBe(true);
    expect((await f.service.trace(A, id, { after: 0, limit: 200 })).steps.some(step => (step.detail as { standing?: boolean }).standing === true)).toBe(true);
  });

  test("a grant created in Settings applies the first change directly, with no card", async () => {
    const f = fixture();
    const { id, self } = await f.start();
    f.service.setStandingApproval(A, { agentId: f.agent.agentId, tool: "update_config" });
    const result = await self.invoke("update_config", { expected_revision: 1, patch: { modelId: "fixture.other" } }, ctx());
    expect(result).toEqual({ agent_revision: 2, effective: "future_run", changed: ["modelId"] });
    expect(f.worker.state.writes).toHaveLength(1);
    expect((await f.service.task(A, id)).selfApprovals!.every(item => item.state === "applied")).toBe(true);
    expect(f.service.changesOfRun(A, id)[0]).toMatchObject({ state: "applied", undoable: true });
  });

  test("revocation takes effect immediately: the next change parks again", async () => {
    const f = fixture();
    const { id, self } = await f.start();
    const grant = f.service.setStandingApproval(A, { agentId: f.agent.agentId, tool: "update_config" });
    await self.invoke("update_config", { expected_revision: 1, patch: { modelId: "fixture.other" } }, ctx());
    expect(f.service.revokeStandingApproval(A, grant.standingId)).toBe(true);
    const call = self.invoke("update_config", { expected_revision: 2, patch: { thinkingEffort: "high" } }, ctx("c2"));
    await until(() => f.service.changesOfRun(A, id).some(change => change.state === "pending"));
    expect(await stillParked(call)).toBe(true);
    expect(f.worker.state.writes).toHaveLength(1);
    expect((await f.service.task(A, id)).status).toBe("waiting_for_approval");
    // The owner's refusal ends the hold; the revoked grant wrote nothing on its own.
    const approval = (await f.service.task(A, id)).selfApprovals!.find(item => item.state === "pending")!;
    await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "reject");
    expect(await call).toMatchObject({ status: "rejected", effective: "future_run", needs_approval: ["thinkingEffort"] });
    expect(f.worker.state.writes).toHaveLength(1);
  });

  test("an instructions or knowledge-base change still parks under a standing grant (never widens authority)", async () => {
    const f = fixture();
    const { id, self } = await f.start();
    f.service.setStandingApproval(A, { agentId: f.agent.agentId, tool: "update_config" });
    const calls = ([[{ instructions: "New procedure." }, "instructions"], [{ knowloomKbs: ["kb-new"] }, "knowloomKbs"]] as const)
      .map(([patch, field]) => ({ field, call: self.invoke("update_config", { expected_revision: 1, patch }, ctx(`c-${field}`)) }));
    await until(() => f.service.changesOfRun(A, id).filter(change => change.state === "pending").length === 2);
    for (const entry of calls) expect(await stillParked(entry.call), entry.field).toBe(true);
    expect(f.worker.state.writes).toEqual([]);
    expect((await f.service.task(A, id)).selfApprovals!.every(item => item.state === "pending")).toBe(true);
    // Both holds end with the owner's refusal, and each call comes back with the field it was waiting on.
    for (;;) {
      const pending = (await f.service.task(A, id)).selfApprovals!.find(item => item.state === "pending");
      if (pending === undefined) break;
      await f.service.decideApproval(A, id, pending.approvalId, pending.revision, "reject");
    }
    const results = await Promise.all(calls.map(entry => entry.call));
    expect(results[0]).toMatchObject({ status: "rejected", effective: "future_run", needs_approval: ["instructions"] });
    expect(results[1]).toMatchObject({ status: "rejected", effective: "future_run", needs_approval: ["knowloomKbs"] });
    expect(f.worker.state.writes).toEqual([]);
  });

  test("a revision that moved before the auto-apply fails closed to a card and writes nothing", async () => {
    const f = fixture(() => f.worker.bump());
    const { id, self } = await f.start();
    f.service.setStandingApproval(A, { agentId: f.agent.agentId, tool: "update_config" });
    const call = self.invoke("update_config", { expected_revision: 1, patch: { modelId: "fixture.other" } }, ctx());
    await until(() => f.service.changesOfRun(A, id).some(change => change.state === "pending"));
    expect(await stillParked(call)).toBe(true);
    expect(f.worker.state.writes).toEqual([]);
    const states = (await f.service.task(A, id)).selfApprovals!.map(item => item.state);
    expect(states).toContain("stale");
    expect(states).toContain("pending");
    // The card is the owner's to answer; refusing it leaves the moved revision exactly as it was.
    const approval = (await f.service.task(A, id)).selfApprovals!.find(item => item.state === "pending")!;
    await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "reject");
    expect(await call).toMatchObject({ status: "rejected", effective: "future_run" });
    expect(f.worker.state.writes).toEqual([]);
  });
});

describe("a group chat turn never takes a standing approval", () => {
  // Design section 3: a standing approval does not apply to a group run unless its grant names the group; no such grant exists yet, and
  // other members' text steers a group turn, so an "always allow" given in a private thread must not be reachable from it.
  test("a matching grant is ignored: the model's config change parks a card, nothing is written, and the account-management port is withheld", async () => {
    const f = fixture();
    const { id, self, admin } = await f.startGroupTurn();
    expect(admin).toBeNull();
    f.service.setStandingApproval(A, { agentId: f.agent.agentId, tool: "update_config" });
    const call = self.invoke("update_config", { expected_revision: 1, patch: { modelId: "fixture.other" } }, ctx());
    await until(() => f.service.changesOfRun(A, id).length === 1);
    expect(await stillParked(call)).toBe(true);
    expect(f.worker.state.writes).toEqual([]);
    const task = await f.service.task(A, id);
    expect(task.status).toBe("waiting_for_approval");
    expect(task.selfApprovals![0]).toMatchObject({ state: "pending" });
    expect(f.service.changesOfRun(A, id).filter(change => change.state === "applied")).toEqual([]);
    // The card is the owner's own to answer, and their refusal still writes nothing.
    const approval = task.selfApprovals![0]!;
    await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "reject");
    expect(await call).toMatchObject({ status: "rejected", effective: "future_run", needs_approval: ["modelId"] });
    expect(f.worker.state.writes).toEqual([]);
  });

  test("a group turn held for an approval reads as waiting through the group port (the run is not cancelled), and the owner's decision through the run door releases it", async () => {
    const f = fixture();
    const { id, self } = await f.startGroupTurn();
    const port = createGroupTurnPort({ service: f.service, agents: { list: () => [], get: () => null } });
    expect(await port.poll(A, id, 0)).toMatchObject({ state: "running" });
    const call = self.invoke("update_config", { expected_revision: 1, patch: { modelId: "fixture.other" } }, ctx());
    await until(() => f.service.changesOfRun(A, id).length === 1);
    expect(await port.poll(A, id, 0)).toMatchObject({ state: "waiting", kind: "approval" });
    expect((await f.service.task(A, id)).status).toBe("waiting_for_approval"); // parked like any personal run
    const approval = (await f.service.task(A, id)).selfApprovals![0]!;
    await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve");
    expect(f.worker.state.writes).toHaveLength(1); // the owner's approval, not a standing grant, applied it
    expect(await call).toMatchObject({ agent_revision: 2, effective: "future_run", changed: ["modelId"] });
    await until(async () => (await port.poll(A, id, 0)).state === "running");
    expect(await port.poll(A, id, 0)).toMatchObject({ state: "running" });
  });

  test("the same grant still applies in the owner's own private run (the guard is the group marker, nothing else)", async () => {
    const f = fixture();
    const { self } = await f.start();
    f.service.setStandingApproval(A, { agentId: f.agent.agentId, tool: "update_config" });
    const result = await self.invoke("update_config", { expected_revision: 1, patch: { modelId: "fixture.other" } }, ctx());
    expect(result).toEqual({ agent_revision: 2, effective: "future_run", changed: ["modelId"] });
  });
});

describe("the app door (submitChange) under a standing approval", () => {
  test("update_agent: a grant applies a model switch with the revision undo; approve_always grants the scope; revoke parks again", async () => {
    const f = fixture();
    await f.start();
    // Without a grant the confirm-tier patch parks.
    const parked = await f.service.submitChange(caller, "update_agent", { ref: ref(f), expectedRevision: 1, model: "fixture.other" });
    expect(parked.kind).toBe("pending");
    if (parked.kind !== "pending") throw new Error("expected pending");
    expect(parked.change).toMatchObject({ tool: "update_agent", state: "pending", standingEligible: true });
    const decided = await f.service.decideChange(A, parked.change.changeId, "approve_always");
    expect(decided.state).toBe("applied");
    expect(f.service.standingApprovals(A)[0]).toMatchObject({ tool: "update_agent", agentId: f.agent.agentId });
    // The next switch applies directly with the same receipt and undo.
    const applied = await f.service.submitChange(caller, "update_agent", { ref: ref(f), expectedRevision: 2, model: "fixture.model" });
    expect(applied.kind).toBe("applied");
    if (applied.kind !== "applied") throw new Error("expected applied");
    expect(applied.change).toMatchObject({ state: "applied", undoable: true });
    expect(f.tenantLog.filter(entry => entry.name === "update_agent" && entry.confirmed)).toHaveLength(1);
    // Revocation parks the next one.
    f.service.revokeStandingApproval(A, f.service.standingApprovals(A)[0]!.standingId);
    const again = await f.service.submitChange(caller, "update_agent", { ref: ref(f), expectedRevision: 3, model: "fixture.other" });
    expect(again.kind).toBe("pending");
  });

  test("an ineligible tool refuses approve_always and keeps its one-off card", async () => {
    const f = fixture();
    await f.start();
    const parked = await f.service.submitChange(caller, "publish_agent", { ref: ref(f), expectedRevision: 1, audience: "public" });
    expect(parked.kind).toBe("pending");
    if (parked.kind !== "pending") throw new Error("expected pending");
    expect(parked.change.standingEligible).toBe(false);
    await expect(f.service.decideChange(A, parked.change.changeId, "approve_always")).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(f.service.standingApprovals(A)).toEqual([]);
    expect((await f.service.change(A, parked.change.changeId))!.state).toBe("pending");
  });

  test("create_schedule: a grant lets the gated call apply with a receipt; revoke parks again", async () => {
    const f = fixture();
    await f.start();
    const grant = f.service.setStandingApproval(A, { agentId: f.agent.agentId, tool: "create_schedule" });
    const applied = await f.service.submitChange(caller, "create_schedule", scheduleArgs(f));
    expect(applied.kind).toBe("applied");
    if (applied.kind !== "applied") throw new Error("expected applied");
    expect(applied.change).toMatchObject({ tool: "create_schedule", state: "applied" });
    expect(f.service.changes(A).some(change => change.tool === "create_schedule" && change.state === "applied")).toBe(true);
    f.service.revokeStandingApproval(A, grant.standingId);
    const parked = await f.service.submitChange(caller, "create_schedule", scheduleArgs(f));
    expect(parked.kind).toBe("pending");
  });
});

describe("the confirm tier consults standing, fail closed", () => {
  const grant = { standingId: randomUUID(), ownerAccountId: A, agentId: "a1", tool: "create_schedule", label: "创建定时任务", createdAt: 1, expiresAt: null, revokedAt: null, sourceApprovalId: null };
  const args = { ref: `${A}/a1`, message: "每日汇总", schedule: { kind: "daily", time: "09:00", timezone: "Asia/Shanghai" } };
  const context = (service: unknown) => ({ principal: { userId: A, displayName: "a", preset: "management", channel: "chat" },
    agents: { get: () => ({ name: "Assistant" }) }, service }) as never;
  test("a matching grant lets create_schedule through; no accessor, a throw, or no match keeps the card", () => {
    expect(gateConfirmTier("create_schedule", args, context({ standingMatch: () => grant }))).toBeNull();
    expect(gateConfirmTier("create_schedule", args, context({}))).toMatchObject({ isError: true, payload: { code: "confirmation_required" } });
    expect(gateConfirmTier("create_schedule", args, context({ standingMatch: () => { throw new Error("down"); } }))).toMatchObject({ isError: true, payload: { code: "confirmation_required" } });
    expect(gateConfirmTier("create_schedule", args, context({ standingMatch: () => null }))).toMatchObject({ isError: true, payload: { code: "confirmation_required" } });
  });
  test("an ineligible gated tool is held even when the accessor would match", () => {
    const service = { standingMatch: () => grant, mcpEntry: () => ({ audience: "granted", anonymousExecution: false, capabilities: { plugins: [], mcp: [] }, knowledge: [] }) };
    const held = gateConfirmTier("publish_agent", { ref: `${A}/a1`, audience: "public" }, context(service));
    expect(held).toMatchObject({ isError: true, payload: { code: "confirmation_required" } });
  });
});

describe("the shape guard", () => {
  const item = (field: string, tier: "direct" | "confirm") => ({ key: field, field, label: field, action: "set" as const, tier, before: "a", after: "b" });
  const config = (fields: string[]) => ({ kind: "agent_config" as const, expectedRevision: 1, patch: {}, items: fields.map(field => item(field, "confirm")) });
  test("eligible low-risk config applies; instructions, capability grants, fields and a missing Agent never do", () => {
    expect(standingAutoAppliable("update_agent", "a1", config(["modelId", "thinkingEffort"]))).toBe(true);
    expect(standingAutoAppliable("voxloom_admin.update_agent", "a1", config(["modelId"]))).toBe(true);
    expect(standingAutoAppliable("update_agent", "a1", config(["instructions"]))).toBe(false);
    expect(standingAutoAppliable("update_agent", "a1", config(["mcpServers"]))).toBe(false);
    expect(standingAutoAppliable("update_agent", "a1", config(["knowloomKbs"]))).toBe(false);
    expect(standingAutoAppliable("update_agent", "", config(["modelId"]))).toBe(false);
    expect(standingAutoAppliable("delete_agent", "a1", config(["modelId"]))).toBe(false);
    const control = { kind: "control_tool" as const, expectedRevision: 0, patch: {}, items: [],
      control: { tool: "create_schedule", args: {}, summary: "s", items: [{ key: "k", label: "l", before: "a", after: "b" }] } };
    expect(standingAutoAppliable("create_schedule", "a1", control)).toBe(true);
    expect(standingAutoAppliable("create_schedule", "a1", { ...control, control: { ...control.control, fields: [{ name: "token", label: "令牌", secret: true as const }] } })).toBe(false);
  });
});

describe("management round-trip and durability", () => {
  test("set, refresh TTL, list, setExpiry and revoke are owner-scoped; ineligible scopes are refused", () => {
    const f = fixture();
    setSystemTime(new Date(1_000_000));
    const grant = f.service.setStandingApproval(A, { agentId: f.agent.agentId, tool: "update_config", ttlMs: 60_000 });
    expect(grant).toMatchObject({ tool: "update_config", expiresAt: 1_060_000, revokedAt: null });
    // Refreshing the TTL keeps the same grant; null clears the expiry.
    const refreshed = f.service.setStandingApproval(A, { agentId: f.agent.agentId, tool: "update_config", ttlMs: 120_000 });
    expect(refreshed.standingId).toBe(grant.standingId);
    expect(refreshed.expiresAt).toBe(1_120_000);
    expect(f.service.setStandingApprovalExpiry(A, grant.standingId, null)).toBe(true);
    expect(f.service.standingApprovals(A)[0]!.expiresAt).toBeNull();
    // Another account cannot revoke or expire it.
    expect(f.service.revokeStandingApproval(B, grant.standingId)).toBe(false);
    expect(f.service.setStandingApprovalExpiry(B, grant.standingId, 5)).toBe(false);
    expect(f.service.standingApprovals(B)).toEqual([]);
    // Ineligible and empty scopes are refused.
    expect(() => f.service.setStandingApproval(A, { agentId: f.agent.agentId, tool: "delete_agent" })).toThrow();
    expect(() => f.service.setStandingApproval(A, { agentId: "", tool: "update_config" })).toThrow();
    // Revoke is immediate for matching; the list still shows it for Settings.
    expect(f.service.revokeStandingApproval(A, grant.standingId)).toBe(true);
    expect(f.service.standingMatch(A, A, f.agent.agentId, "update_config")).toBeNull();
    expect(f.service.standingApprovals(A)[0]).toMatchObject({ revokedAt: 1_000_000 });
    // A fresh grant for the same scope is a new row.
    expect(f.service.setStandingApproval(A, { agentId: f.agent.agentId, tool: "update_config" }).standingId).not.toBe(grant.standingId);
  });

  test("a grant survives a restart on the same control database", async () => {
    const f = fixture();
    const grant = f.service.setStandingApproval(A, { agentId: f.agent.agentId, tool: "update_agent" });
    f.service.close();
    const reopened = new PersonalToolsService(f.options);
    cleanups.push(() => reopened.close());
    expect(reopened.standingApprovals(A).map(view => view.standingId)).toEqual([grant.standingId]);
    expect(reopened.standingMatch(A, A, f.agent.agentId, "update_agent")).toMatchObject({ standingId: grant.standingId });
  });
});
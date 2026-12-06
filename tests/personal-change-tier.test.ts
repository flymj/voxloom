// V3: undoable-or-confirmed on the chat port and through /changes, instructions as the owner's call, receipts for a model's direct writes.
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyAgentChange } from "../src/admin/agent-change.ts";
import { SELF_APPROVAL_TTL_MS } from "../src/accounts/personal-tools/self-approvals.ts";
import type { AdminExecutionPort } from "../src/accounts/personal-tools/admin-protocol.ts";
import type { SelfRestoreAgent, SelfUpdateAgent } from "../src/accounts/personal-tools/self-config.ts";
import type { SelfExecutionPort } from "../src/accounts/personal-tools/self-protocol.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { ok, toolError, type ControlPrincipal } from "../src/control/catalog.ts";
import type { TenantToolClient } from "../src/control/tenant-client.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { Registry } from "../src/storage/registry.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* best effort */ } } });
const until = async (check: () => boolean | Promise<boolean>) => { for (let i = 0; i < 400; i += 1) { if (await check()) return; await Bun.sleep(10); } throw new Error("timeout"); };
const ctx = (callId = "call-1") => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 30_000, runId: "run-1", callId });
const caller: ControlPrincipal = { userId: A, displayName: "a", preset: "management" };
const LONG = `Standing instructions. ${"Be precise and cite sources. ".repeat(80)}END`;

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-change-tier-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model", "other"], sharedModels: ["model", "other"] },
  ] });
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief.", thinkingEffort: "low" });
  const addAgent = (displayName: string) => registry.createAgent({ displayName, modelId: agent.modelId, instructions: `Local instructions for ${displayName}.`, thinkingEffort: "low" });
  const state = { def: structuredClone(agent) as typeof agent, writes: 0, restores: [] as Array<{ revision: number; expectedRevision: number }> };
  const updateAgent: SelfUpdateAgent = async (_owner, _id, body) => {
    if (body.expectedRevision !== state.def.revision) return { status: 409, body: { code: "revision_conflict", currentRevision: state.def.revision } };
    const next = { ...state.def, ...body.patch } as typeof state.def;
    const { items } = classifyAgentChange(state.def, next);
    if (body.dryRun) return { status: 200, body: { revision: state.def.revision, items, dryRun: true } };
    if (items.some(item => item.tier === "confirm" && !body.acknowledged.includes(item.key))) return { status: 409, body: { code: "confirmation_required", items } };
    state.def = { ...next, revision: state.def.revision + 1 };
    state.writes += 1;
    return { status: 200, body: { revision: state.def.revision, items } };
  };
  const restoreAgent: SelfRestoreAgent = async (_owner, _id, body) => {
    state.restores.push({ revision: body.revision, expectedRevision: body.expectedRevision });
    if (body.expectedRevision !== state.def.revision) return { status: 409, body: { code: "revision_conflict", currentRevision: state.def.revision } };
    state.def = { ...state.def, revision: state.def.revision + 1 };
    return { status: 200, body: { agent: { revision: state.def.revision }, items: [], skipped: [] } };
  };
  // The tenant as the chat port and /changes see it: update_agent understands dryRun (a preview with the classified items), delete_agent and attach record what reached them.
  const tenantLog: Array<{ name: string; args: Record<string, unknown>; confirmed: boolean }> = [];
  const tenant: TenantToolClient = {
    async invoke(principal, name, args) {
      tenantLog.push({ name, args, confirmed: principal.ownerConfirmed === true });
      if (name === "update_agent") {
        if (args.enabled !== undefined) { state.def = { ...state.def, revision: state.def.revision + 1, enabled: args.enabled === true } as typeof state.def; return ok({ revision: state.def.revision, name: state.def.displayName, enabled: args.enabled }); }
        const response = await updateAgent(A, "x", { expectedRevision: Number(args.expectedRevision), patch: { ...(args.name === undefined ? {} : { displayName: args.name }), ...(args.instructions === undefined ? {} : { instructions: args.instructions }) } as never, acknowledged: [], actor: A, dryRun: args.dryRun === true });
        const body = response.body as Record<string, unknown>;
        if (response.status === 409) return toolError(body.code as string, "conflict", body.code === "confirmation_required" ? { items: body.items } : undefined);
        return ok({ ...body, name: state.def.displayName });
      }
      if (name === "create_agent") return ok({ agentId: "fresh", revision: 1, name: String(args.name) });
      if (name === "delete_agent") {
        if (String(args.ref).endsWith("/busy-agent")) return toolError("agent_delete_enabled", "请先停用 Agent，再删除。");
        return ok({ deleted: true, agentId: "gone" });
      }
      if (name === "attach_agent_skills") {
        if (principal.ownerConfirmed !== true) {
          return toolError("confirmation_required", "needs owner", { proposal: { tool: name, agentId: state.def.agentId, args: { ...args, libraryDigests: { pdf: "d" } }, summary: "为 Agent Assistant 添加技能：pdf", items: [{ key: "skills+:pdf", label: "技能 pdf", before: "未启用", after: "启用（访问级别：只读）" }] } });
        }
        state.def = { ...state.def, revision: state.def.revision + 1 };
        return ok({ revision: state.def.revision, attached: ["pdf"] });
      }
      return toolError("unknown_tool", name);
    },
  };
  const memory = { calls: [] as string[] };
  const personalMemory = {
    get: () => ({ title: "likes tea", excerpt: "likes tea" }),
    forget: (_scope: unknown, id: string) => { memory.calls.push(`forget:${id}`); return { candidateId: id, forgetEpoch: 2, forgotten: 1 }; },
    remember: (_scope: unknown, input: { text: string }) => { memory.calls.push("remember"); return { kind: "entry", title: input.text.slice(0, 10), candidateId: "m9", shortCode: "M9", revision: 1, status: "active", use: "recall", forgetEpoch: 1 }; },
    retire: (_scope: unknown, id: string) => { memory.calls.push(`retire:${id}`); return { candidateId: id, revision: 3, status: "retired" }; },
    restore: (_scope: unknown, id: string) => { memory.calls.push(`restore:${id}`); return { candidateId: id, revision: 4, status: "active" }; },
  };
  const held = { self: null as SelfExecutionPort | null, admin: null as AdminExecutionPort | null, await: Promise.withResolvers<{ status: string }>() };
  const inputs = new Map<string, { instructions: string[]; admin: AdminExecutionPort | null }>();
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async (a) => {
      held.self = a.self ?? null; held.admin = a.admin ?? null;
      inputs.set(String(a.input.message), { instructions: a.input.instructions as string[], admin: held.admin });
      return { runRef: "ref-1", runtimeRunId: "rt-1", taskId: "task-1" };
    },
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
  service.setAdmin({
    tenant,
    context: principal => ({
      principal, personalMemory, service, agents: { list: () => [{ agentId: state.def.agentId }], get: () => ({ revision: state.def.revision }) },
      ownedAgents: () => [{ ...state.def, enabled: true }, { agentId: "other-agent", displayName: "Other", enabled: false }, { agentId: "busy-agent", displayName: "Busy", enabled: true }],
    }) as never,
  });
  const start = async () => {
    const id = (await service.createTask(A, { agent: { ownerAccountId: A, agentId: agent.agentId, revision: agent.revision }, input: "Task", idempotencyKey: randomUUID() })).request.requestId;
    await until(() => held.admin !== null && held.self !== null);
    return { id, admin: held.admin!, self: held.self! };
  };
  return { service, state, agent, start, tenantLog, memory, addAgent, inputs };
}
const ref = (f: { agent: { agentId: string } }) => `${A}/${f.agent.agentId}`;

test("one owner approval supplies the shared procedure to private runs of existing and future owned Agents", async () => {
  const f = fixture();
  const existing = f.addAgent("Research");
  const procedure = `For lasting account-wide changes ask for confirmation.\n${"Check scope and report the actual result. ".repeat(10)}END`;
  const start = async (input: string, target = f.agent, userId = A, ownerAccountId = A, management = true) => {
    const agent = { ownerAccountId, agentId: target.agentId, revision: target.revision };
    const run = await f.service.createTask(userId, { agent, input, idempotencyKey: randomUUID() }, "mcp",
      { conversation: randomUUID(), ...(management ? { agentApi: { management: true } } : {}) });
    await until(() => f.inputs.has(input));
    return { id: run.request.requestId, ...f.inputs.get(input)! };
  };
  const first = await start("checker-before");
  const admin = first.admin!;
  expect(await admin.invoke("search", { query: "shared instructions" }, ctx())).toMatchObject({ ok: true, payload: {
    tools: expect.arrayContaining([expect.objectContaining({ name: "set_shared_instructions", tier: "confirm" })]),
  } });
  const invoke = (tool: string, args = {}, port = admin) => port.invoke("invoke", { tool, args }, ctx());
  expect(await invoke("get_shared_instructions")).toMatchObject({ ok: true, payload: { instructions: "", revision: 1 } });
  const patch = { instructions: procedure, expectedRevision: 1 };
  expect(await invoke("set_shared_instructions", { ...patch, ownerAccountId: B })).toMatchObject({ ok: false, code: "invalid_arguments" });
  // The proposing calls PARK until the owner decides: the model never carries on as if the procedure were already shared.
  const firstCall = invoke("set_shared_instructions", patch);
  await until(() => f.service.changesOfRun(A, first.id).length === 1);
  const secondCall = invoke("set_shared_instructions", patch);
  const changes = f.service.changesOfRun(A, first.id);
  expect(changes).toHaveLength(1);
  const [change] = changes;
  expect(change).toMatchObject({ tool: "voxloom_admin.set_shared_instructions", state: "pending", items: [
    { key: "scope", after: expect.stringContaining("当前及未来") }, { key: "sharedInstructions", text: procedure },
  ] });
  expect(change!.agent).toBeUndefined();
  expect((await f.service.task(A, first.id)).selfApprovals?.[0]?.items[1]?.after).toBe(procedure);
  expect((await f.service.channelTaskOutcome(A, first.id)).selfConfirmation?.summary).toContain(procedure);
  expect(first.instructions.join("\n")).not.toContain(procedure);
  expect((await start("existing-before", existing)).instructions.join("\n")).not.toContain(procedure);
  expect(f.service.changesOfRun(B, first.id)).toEqual([]);
  await expect(f.service.decideChange(B, change!.changeId, "approve")).rejects.toThrow(/not.found/i);
  const competing = await f.service.submitChange(caller, "set_shared_instructions", { ...patch, instructions: "Other proposal" });
  expect(competing.kind).toBe("pending");
  if (competing.kind !== "pending") throw new Error("expected pending");
  const [applied, stale] = await Promise.all([
    f.service.decideChange(A, change!.changeId, "approve"),
    f.service.decideChange(A, competing.change.changeId, "approve"),
  ]);
  expect(applied.state).toBe("applied");
  expect(stale.state).toBe("stale");
  // Both parked calls resume with what actually happened: the owner's approval wrote the procedure.
  expect(await firstCall).toMatchObject({ ok: true, payload: { status: "applied", effective: "future_run" } });
  expect(await secondCall).toMatchObject({ ok: true, payload: { status: "applied", effective: "future_run" } });
  await expect(f.service.decideChange(A, change!.changeId, "approve")).rejects.toThrow(/conflict/i);

  expect(await invoke("get_shared_instructions")).toMatchObject({ ok: true, payload: { instructions: procedure, revision: 2 } });
  for (const [label, target] of [["self", f.agent], ["existing", existing], ["future", f.addAgent("Future")]] as const) {
    const { instructions } = await start(`${label}-after`, target);
    expect(instructions.filter(text => text.includes(procedure))).toHaveLength(1);
    expect(instructions).toContain(target.instructions);
  }
  expect((await start("remote-mcp", existing, A, A, false)).instructions.join("\n")).not.toContain(procedure);
  const other = await start("shared-to-another", existing, B);
  expect(other.instructions.join("\n")).not.toContain(procedure);
  expect(await invoke("get_shared_instructions", {}, other.admin!)).toMatchObject({ ok: false, code: "unknown_tool" });
  const grouped = await f.service.admitChannelTask(A, {
    source: { provider: "dingtalk", conversationId: "group-id", connectionScope: "application", messageId: "group-message" },
    installation: { installationId: "group-installation", hostAccountId: A, conversationKind: "group" },
    agent: { ownerAccountId: A, agentId: existing.agentId, revision: existing.revision },
    policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] },
    input: "group-context", idempotencyKey: randomUUID(),
  });
  expect(grouped.request.requestId).toBeDefined();
  await until(() => f.inputs.has("group-context"));
  const group = f.inputs.get("group-context")!;
  expect(group.instructions.join("\n")).not.toContain(procedure);
  if (group.admin !== null) expect(await invoke("get_shared_instructions", {}, group.admin)).toMatchObject({ ok: false, code: "unknown_tool" });
});

describe("confirm tier on the chat port", () => {
  test("forget_memory proposes; delete_agent on the chat door is proposal-only via agent_self", async () => {
    const f = fixture();
    const run = await f.start();
    // forget_memory parks until the owner decides; nothing is forgotten while it waits.
    const forget = run.admin.invoke("forget_memory", { candidateId: "m1", expectedRevision: 2 }, ctx());
    await until(() => f.service.changesOfRun(A, run.id).length === 1);
    const del = await run.admin.invoke("delete_agent", { ref: `${A}/other-agent`, expectedRevision: 2 }, ctx());
    expect(del).toMatchObject({ ok: false, code: "admin_lifecycle_proposal_required" });
    expect(f.memory.calls).toEqual([]);
    expect(f.tenantLog.filter(call => call.name === "delete_agent")).toEqual([]);
    const proposed = run.self.invoke("propose_delete_agent", { ref: `${A}/other-agent`, reason: "retire the scratch" }, ctx("call-2"));
    await until(() => f.service.changesOfRun(A, run.id).length === 2);
    expect(f.tenantLog.filter(call => call.name === "delete_agent")).toEqual([]);
    const changes = f.service.changesOfRun(A, run.id);
    expect(changes.map(change => [change.tier, change.state])).toEqual([["confirm", "pending"], ["confirm", "pending"]]);
    expect(changes[0]!.items[0]).toMatchObject({ label: "记忆", before: "likes tea" });
    // Approve: the held call is re-run as the owner exactly once.
    await f.service.decideChange(A, changes[0]!.changeId, "approve");
    const forgotten = await forget;
    expect(forgotten).toMatchObject({ ok: true, payload: { status: "applied", effective: "future_run" } });
    expect(f.memory.calls).toEqual(["forget:m1"]);
    await f.service.decideChange(A, changes[1]!.changeId, "approve");
    const deleted = await proposed;
    expect(deleted).toMatchObject({ state: "applied" });
    expect(f.tenantLog.filter(call => call.name === "delete_agent")).toMatchObject([{ confirmed: true }]);
    expect(f.service.changesOfRun(A, run.id).map(change => change.state)).toEqual(["applied", "applied"]);
    // The model is told nothing of ids or digests.
    for (const change of changes) { expect(JSON.stringify([forgotten, del, deleted])).not.toContain(change.changeId); expect(JSON.stringify([forgotten, del, deleted])).not.toContain(change.digest); }
  });

  test("an enabled Agent's delete proposal fails at apply with its own reason", async () => {
    const f = fixture();
    const run = await f.start();
    expect(await run.admin.invoke("delete_agent", { ref: `${A}/busy-agent`, expectedRevision: 2 }, ctx())).toMatchObject({ ok: false, code: "admin_lifecycle_proposal_required" });
    const proposed = run.self.invoke("propose_delete_agent", { ref: `${A}/busy-agent`, reason: "cleanup" }, ctx());
    await until(() => f.service.changesOfRun(A, run.id).length === 1);
    const [change] = f.service.changesOfRun(A, run.id);
    await f.service.decideChange(A, change!.changeId, "approve");
    // The owner's approval reached the tenant, which refused it; the parked call resumes with that ending.
    expect(await proposed).toMatchObject({ state: "failed" });
    expect(f.service.changesOfRun(A, run.id)[0]).toMatchObject({ state: "failed" });
    expect(f.tenantLog.filter(call => call.name === "delete_agent")).toMatchObject([{ confirmed: true }]);
  });

  test("rejecting leaves the memory and the Agent alone", async () => {
    const f = fixture();
    const run = await f.start();
    const forget = run.admin.invoke("forget_memory", { candidateId: "m1", expectedRevision: 2 }, ctx());
    const proposed = run.self.invoke("propose_delete_agent", { ref: `${A}/other-agent`, reason: "retire" }, ctx("call-2"));
    await until(() => f.service.changesOfRun(A, run.id).length === 2);
    expect(f.memory.calls).toEqual([]);
    expect(f.tenantLog.filter(call => call.name === "delete_agent")).toEqual([]);
    for (const change of f.service.changesOfRun(A, run.id)) expect(await f.service.decideChange(A, change.changeId, "reject")).toMatchObject({ state: "rejected" });
    expect(await forget).toMatchObject({ ok: true, payload: { status: "rejected" } });
    expect(await proposed).toMatchObject({ state: "rejected" });
    expect(f.memory.calls).toEqual([]);
    expect(f.tenantLog.filter(call => call.name === "delete_agent")).toEqual([]);
  });
});

describe("a model's change to instructions needs the owner on both model paths", () => {
  test("chat voxloom_admin.update_agent: pending with the full text, digest-bound; approval applies it; short text too", async () => {
    const f = fixture();
    const run = await f.start();
    // The call parks on the owner's decision: nothing is written while it waits.
    const answer = run.admin.invoke("update_agent", { ref: ref(f), expectedRevision: 1, instructions: LONG }, ctx());
    await until(() => f.service.changesOfRun(A, run.id).length === 1);
    expect(f.state.writes).toBe(0);
    const [change] = f.service.changesOfRun(A, run.id);
    expect(change).toMatchObject({ state: "pending", tier: "confirm", origin: "model" });
    const item = change!.items.find(entry => entry.label === "指令")!;
    expect(item.text).toBe(LONG);
    expect(item.text!.length).toBeGreaterThan(1200);
    expect(item.after.length).toBeLessThan(LONG.length);
    // Bound to the text: the same proposal with other text has another digest.
    const other = run.admin.invoke("update_agent", { ref: ref(f), expectedRevision: 1, instructions: `${LONG} more` }, ctx("call-2"));
    await until(() => f.service.changesOfRun(A, run.id).length === 2);
    const digests = f.service.changesOfRun(A, run.id).map(entry => entry.digest);
    expect(new Set(digests).size).toBe(2);
    await f.service.decideChange(A, change!.changeId, "approve");
    const applied = await answer;
    expect(applied).toMatchObject({ ok: true, payload: { status: "applied", effective: "future_run", needsApproval: ["instructions"] } });
    expect(JSON.stringify(applied)).not.toContain("Standing instructions");
    expect(f.state.def.instructions).toBe(LONG);
    expect(f.state.writes).toBe(1);
    // A short instruction is the owner's call as well, and carries its text.
    const short = run.admin.invoke("update_agent", { ref: ref(f), expectedRevision: 2, instructions: "Short." }, ctx("call-3"));
    await until(() => f.service.changesOfRun(A, run.id).length === 3);
    const pending = f.service.changesOfRun(A, run.id).find(entry => entry.state === "pending" && entry.items.some(i => i.text === "Short."));
    expect(pending).toBeDefined();
    expect(f.state.writes).toBe(1);
    // Both other calls are still parked on their own Change: the owner's refusals resume them and write nothing.
    for (const change2 of f.service.changesOfRun(A, run.id).filter(entry => entry.state === "pending")) {
      expect(await f.service.decideChange(A, change2.changeId, "reject")).toMatchObject({ state: "rejected" });
    }
    expect(await other).toMatchObject({ ok: true, payload: { status: "rejected" } });
    expect(await short).toMatchObject({ ok: true, payload: { status: "rejected" } });
    expect(f.state.writes).toBe(1);
  });

  test("a chat update with a name only stays direct; so does an unchanged instructions text", async () => {
    const f = fixture();
    const run = await f.start();
    expect(await run.admin.invoke("update_agent", { ref: ref(f), expectedRevision: 1, name: "Scout" }, ctx())).toMatchObject({ ok: true, payload: { revision: 2 } });
    expect(f.state.def.displayName).toBe("Scout");
    expect(await run.admin.invoke("update_agent", { ref: ref(f), expectedRevision: 2, instructions: "Be brief.", name: "Scout 2" }, ctx("call-2"))).toMatchObject({ ok: true, payload: { revision: 3 } });
  });

  test("agent_self.update_config: pending with the full text; approval applies it; other fields stay direct", async () => {
    const f = fixture();
    const run = await f.start();
    // The call parks on the owner's decision: nothing is written while it waits.
    const answer = run.self.invoke("update_config", { expected_revision: 1, patch: { instructions: LONG } }, ctx());
    await until(() => f.service.changesOfRun(A, run.id).length === 1);
    expect(f.state.writes).toBe(0);
    const [change] = f.service.changesOfRun(A, run.id);
    expect(change).toMatchObject({ state: "pending", tier: "confirm", origin: "model" });
    expect(change!.items.find(entry => entry.label === "指令")!.text).toBe(LONG);
    await f.service.decideChange(A, change!.changeId, "approve");
    // The owner's approval resumes the very call with what was actually written.
    expect(await answer).toMatchObject({ agent_revision: 2, effective: "future_run", changed: ["instructions"] });
    expect(f.state.def.instructions).toBe(LONG);
    expect(await run.self.invoke("update_config", { expected_revision: 2, patch: { displayName: "Renamed" } }, ctx("call-2"))).toMatchObject({ agent_revision: 3 });
  });

  test("an app-origin update_agent with instructions is the owner's own click: applied at once and undoable", async () => {
    const f = fixture();
    const result = await f.service.submitChange(caller, "update_agent", { ref: ref(f), expectedRevision: 1, instructions: LONG });
    expect(result).toMatchObject({ kind: "applied", change: { origin: "app", tier: "direct", state: "applied", undoable: true } });
    expect(f.state.def.instructions).toBe(LONG);
    if (result.kind !== "applied") throw new Error("expected applied");
    expect(result.change.items.find(entry => entry.label === "指令")!.text).toBe(LONG);
    await f.service.undoChange(A, result.change.changeId);
    expect(f.state.restores).toEqual([{ revision: 1, expectedRevision: 2 }]);
  });
});

describe("a model's direct write is recorded as a Change of its run", () => {
  test("update_agent: an applied model-origin receipt with undo restoring the revision; selfApprovals does not carry it", async () => {
    const f = fixture();
    const run = await f.start();
    expect(await run.admin.invoke("update_agent", { ref: ref(f), expectedRevision: 1, name: "Scout" }, ctx())).toMatchObject({ ok: true });
    const [change] = f.service.changesOfRun(A, run.id);
    expect(change).toMatchObject({ origin: "model", runId: run.id, tool: "update_agent", tier: "direct", state: "applied", undoable: true, fields: [] });
    expect(change!.items).toEqual([{ key: "name", field: "name", label: "名称", action: "change", before: "", after: "Scout" }]);
    expect((await f.service.task(A, run.id)).selfApprovals).toBeUndefined();
    const undone = await f.service.undoChange(A, change!.changeId);
    expect(undone.change).toMatchObject({ undoable: false });
    expect(f.state.restores).toEqual([{ revision: 1, expectedRevision: 2 }]);
  });

  test("retire_memory: the receipt's undo is restore_memory, run as the owner; it goes stale when the restore is refused", async () => {
    const f = fixture();
    const run = await f.start();
    expect(await run.admin.invoke("retire_memory", { candidateId: "m1", expectedRevision: 2 }, ctx())).toMatchObject({ ok: true });
    const [change] = f.service.changesOfRun(A, run.id);
    expect(change).toMatchObject({ tool: "retire_memory", state: "applied", undoable: true, origin: "model" });
    await f.service.undoChange(A, change!.changeId);
    expect(f.memory.calls).toEqual(["retire:m1", "restore:m1"]);
    expect(f.service.change(A, change!.changeId)).toMatchObject({ undoable: false, undoneAt: expect.any(Number) });
  });

  test("a creation is recorded but has no undo (the declared exception), and a receipt carries neither arguments nor secrets", async () => {
    const f = fixture();
    const run = await f.start();
    expect(await run.admin.invoke("create_agent", { name: "Fresh", idempotencyKey: "k" }, ctx())).toMatchObject({ ok: false, code: "admin_lifecycle_proposal_required" });
    const proposed = run.self.invoke("propose_create_agent", { name: "Fresh" }, ctx("call-2"));
    await until(() => f.service.changesOfRun(A, run.id).length === 1);
    const [created] = f.service.changesOfRun(A, run.id);
    expect(created).toMatchObject({ tool: "agent_self.propose_create_agent", state: "pending", undoable: false, origin: "model" });
    expect(f.tenantLog.filter(call => call.name === "create_agent")).toEqual([]);
    await f.service.decideChange(A, created!.changeId, "approve");
    expect(await proposed).toMatchObject({ state: "applied" });
    expect(f.tenantLog.filter(call => call.name === "create_agent")).toMatchObject([{ confirmed: true }]);
    const remember = await run.admin.invoke("remember", { text: "my token is sk-secret-123456789", idempotencyKey: "k" }, ctx("call-3"));
    expect(remember).toMatchObject({ ok: true });
    const receipts = f.service.changesOfRun(A, run.id);
    expect(receipts.map(change => change.tool)).toEqual(["agent_self.propose_create_agent", "remember"]);
    // remember is undone by retiring the entry it made.
    expect(receipts[1]).toMatchObject({ undoable: true });
    expect(JSON.stringify(receipts)).not.toContain("sk-secret");
    await f.service.undoChange(A, receipts[1]!.changeId);
    expect(f.memory.calls).toEqual(["remember", "retire:m9"]);
  });
});

describe("the same rules through /changes", () => {
  test("delete_agent and forget_memory are pending Changes and apply only when approved with the digest's Change", async () => {
    const f = fixture();
    const del = await f.service.submitChange(caller, "delete_agent", { ref: `${A}/other-agent`, expectedRevision: 2 });
    const forget = await f.service.submitChange(caller, "forget_memory", { agentId: f.agent.agentId, candidateId: "m1", expectedRevision: 2 });
    expect(del).toMatchObject({ kind: "pending", change: { origin: "app", tier: "confirm", state: "pending" } });
    expect(forget).toMatchObject({ kind: "pending", change: { tier: "confirm", state: "pending" } });
    expect(f.tenantLog).toEqual([]);
    expect(f.memory.calls).toEqual([]);
    if (del.kind !== "pending" || forget.kind !== "pending") throw new Error("expected pending");
    expect(await f.service.decideChange(A, del.change.changeId, "reject")).toMatchObject({ state: "rejected" });
    expect(await f.service.decideChange(A, forget.change.changeId, "approve")).toMatchObject({ state: "applied" });
    expect(f.memory.calls).toEqual(["forget:m1"]);
    expect(f.tenantLog).toEqual([]);
  });

  test("enable and disable are each other's inverse; the undo is the opposite call with the new revision", async () => {
    const f = fixture();
    const result = await f.service.submitChange(caller, "update_agent", { ref: ref(f), expectedRevision: 1, enabled: false });
    expect(result).toMatchObject({ kind: "applied", change: { undoable: true } });
    if (result.kind !== "applied") throw new Error("expected applied");
    await f.service.undoChange(A, result.change.changeId);
    const flips = f.tenantLog.filter(call => call.name === "update_agent" && call.args.enabled !== undefined).map(call => [call.args.enabled, call.args.expectedRevision]);
    expect(flips).toEqual([[false, 1], [true, 2]]);
  });

  test("attach_agent_skills: pending with the host-written skill list; approval re-runs it as the owner; undo restores the revision", async () => {
    const f = fixture();
    const result = await f.service.submitChange(caller, "attach_agent_skills", { ref: ref(f), expectedRevision: 1, skills: ["pdf"] });
    expect(result).toMatchObject({ kind: "pending", change: { tier: "confirm", items: [{ label: "技能 pdf" }] } });
    if (result.kind !== "pending") throw new Error("expected pending");
    const done = await f.service.decideChange(A, result.change.changeId, "approve");
    expect(done).toMatchObject({ state: "applied", undoable: true });
    expect(f.tenantLog.at(-1)).toMatchObject({ name: "attach_agent_skills", confirmed: true });
    await f.service.undoChange(A, result.change.changeId);
    expect(f.state.restores).toEqual([{ revision: 1, expectedRevision: 2 }]);
  });
});

describe("lifecycle proposals: create/delete need the owner, boundaries hold", () => {
  test("rejecting a create proposal never reaches the tenant", async () => {
    const f = fixture();
    const run = await f.start();
    const proposed = run.self.invoke("propose_create_agent", { name: "Scratch" }, ctx());
    await until(() => f.service.changesOfRun(A, run.id).length === 1);
    const [change] = f.service.changesOfRun(A, run.id);
    expect(change).toMatchObject({ tool: "agent_self.propose_create_agent", state: "pending" });
    expect(await f.service.decideChange(A, change!.changeId, "reject")).toMatchObject({ state: "rejected" });
    expect(await proposed).toMatchObject({ state: "rejected" });
    expect(f.tenantLog.filter(call => call.name === "create_agent")).toEqual([]);
  });

  test("an expired create proposal cannot be approved", async () => {
    const f = fixture();
    const run = await f.start();
    const proposed = run.self.invoke("propose_create_agent", { name: "Scratch" }, ctx());
    await until(() => f.service.changesOfRun(A, run.id).length === 1);
    const [change] = f.service.changesOfRun(A, run.id);
    setSystemTime(new Date(Date.now() + SELF_APPROVAL_TTL_MS + 1000));
    await expect(f.service.decideChange(A, change!.changeId, "approve")).rejects.toThrow(/conflict/i);
    // The parked call resumes with the expiry: nobody asked and nothing was created.
    expect(await proposed).toMatchObject({ state: "expired" });
    expect(f.tenantLog.filter(call => call.name === "create_agent")).toEqual([]);
  });

  test("an Agent cannot propose deleting itself, nor another account's Agent", async () => {
    const f = fixture();
    const run = await f.start();
    await expect(run.self.invoke("propose_delete_agent", { ref: `${A}/${f.agent.agentId}`, reason: "self" }, ctx())).rejects.toMatchObject({ code: "self_invalid_input" });
    await expect(run.self.invoke("propose_delete_agent", { ref: `22222222-2222-4222-8222-222222222222/foreign`, reason: "cross" }, ctx("call-2"))).rejects.toMatchObject({ code: "admin_not_account_owner" });
    expect(f.service.changesOfRun(A, run.id)).toEqual([]);
  });

  test("a create proposal carries the default limits package and the owner sees the name", async () => {
    const f = fixture();
    const run = await f.start();
    const proposed = run.self.invoke("propose_create_agent", { name: "Scratch", limits: { maxConcurrentTasks: 4 } }, ctx());
    await until(() => f.service.changesOfRun(A, run.id).length === 1);
    const [change] = f.service.changesOfRun(A, run.id);
    expect(change!.summary).toContain("Scratch");
    expect(change!.items.find(item => item.field === "limits")!.after).toContain('"maxConcurrentTasks":4');
    expect(change!.items.find(item => item.field === "limits")!.after).toContain('"maxTaskRuntimeSeconds":1800');
    expect(f.tenantLog.filter(call => call.name === "create_agent")).toEqual([]);
    await f.service.decideChange(A, change!.changeId, "approve");
    expect(await proposed).toMatchObject({ state: "applied" });
    const created = f.tenantLog.find(call => call.name === "create_agent");
    expect(created).toMatchObject({ confirmed: true });
    expect((created!.args.configuration as Record<string, unknown>).limits).toMatchObject({ maxConcurrentTasks: 4, maxTaskRuntimeSeconds: 1800 });
  });
});

describe("agent_self lifecycle proposals (2026-11-22 permission model)", () => {
  test("propose_create_agent freezes a default-pack proposal; approval creates through the tenant as owner", async () => {
    const f = fixture();
    const run = await f.start();
    const answer = run.self.invoke("propose_create_agent", { name: "Scratch" }, ctx());
    await until(() => f.service.changesOfRun(A, run.id).length === 1);
    expect(f.tenantLog.filter(call => call.name === "create_agent")).toEqual([]);
    const [change] = f.service.changesOfRun(A, run.id);
    expect(change).toMatchObject({ tool: "agent_self.propose_create_agent", state: "pending", tier: "confirm" });
    expect(change!.summary).toContain("Scratch");
    await f.service.decideChange(A, change!.changeId, "approve");
    expect(await answer).toMatchObject({ state: "applied" });
    const created = f.tenantLog.find(call => call.name === "create_agent");
    expect(created).toMatchObject({ confirmed: true });
    expect((created!.args.configuration as Record<string, unknown>).limits).toMatchObject({ maxConcurrentTasks: 2, maxTaskRuntimeSeconds: 1800 });
  });

  test("propose_delete_agent waits for the owner and deletes through the tenant on approval", async () => {
    const f = fixture();
    const run = await f.start();
    const answer = run.self.invoke("propose_delete_agent", { ref: `${A}/other-agent`, reason: "cleanup" }, ctx());
    await until(() => f.service.changesOfRun(A, run.id).length === 1);
    expect(f.tenantLog.filter(call => call.name === "delete_agent")).toEqual([]);
    const [change] = f.service.changesOfRun(A, run.id);
    expect(change).toMatchObject({ tool: "agent_self.propose_delete_agent", state: "pending", tier: "confirm" });
    await f.service.decideChange(A, change!.changeId, "approve");
    expect(await answer).toMatchObject({ state: "applied" });
    expect(f.tenantLog.filter(call => call.name === "delete_agent")).toMatchObject([{ confirmed: true }]);
  });

  test("an Agent cannot propose deleting itself", async () => {
    const f = fixture();
    const run = await f.start();
    await expect(run.self.invoke("propose_delete_agent", { ref: `${A}/${f.agent.agentId}`, reason: "self" }, ctx())).rejects.toMatchObject({ code: "self_invalid_input" });
  });
});

describe("placement of a new Agent: an opaque machine name the engine never interprets", () => {
  const propose = async (f: ReturnType<typeof fixture>, args: Record<string, unknown>) => {
    const run = await f.start();
    // The proposing call parks until the owner decides it; the helper hands the parked call back so each test settles it.
    const call = run.self.invoke("propose_create_agent", { name: "Remote", ...args }, ctx());
    await until(() => f.service.changesOfRun(A, run.id).length === 1);
    return { run, call, change: f.service.changesOfRun(A, run.id).at(-1)! };
  };
  const created = (f: ReturnType<typeof fixture>) => f.tenantLog.filter(call => call.name === "create_agent");

  test("the proposal carries placement to the Change, its item and the approval view", async () => {
    const f = fixture();
    const { run, call, change } = await propose(f, { placement: "  lab-server  " });
    expect(change).toMatchObject({ state: "pending", placement: "lab-server" });
    expect(change.items.find(item => item.key === "placement")).toMatchObject({ field: "placement", after: "lab-server", label: "放置位置" });
    const approval = (await f.service.task(A, run.id)).selfApprovals!.at(-1)!;
    expect(approval).toMatchObject({ placement: "lab-server" });
    expect(approval.items.find(item => item.field === "placement")).toMatchObject({ key: "placement", after: "lab-server" });
    expect(created(f)).toEqual([]);
    // The owner refuses it: the parked call resumes with that ending and still nothing is created.
    expect(await f.service.decideChange(A, change.changeId, "reject")).toMatchObject({ state: "rejected" });
    expect(await call).toMatchObject({ state: "rejected" });
    expect(created(f)).toEqual([]);
  });

  test("approving without the override is refused with placement_elsewhere and creates nothing; the Change stays pending", async () => {
    const f = fixture();
    const { run, call, change } = await propose(f, { placement: "lab-server" });
    await expect(f.service.decideChange(A, change.changeId, "approve")).rejects.toMatchObject({ code: "placement_elsewhere" });
    await expect(f.service.decideChange(A, change.changeId, "approve", undefined, undefined)).rejects.toMatchObject({ code: "placement_elsewhere" });
    const approval = (await f.service.task(A, run.id)).selfApprovals!.at(-1)!;
    await expect(f.service.decideApproval(A, run.id, approval.approvalId, approval.revision, "approve")).rejects.toMatchObject({ code: "placement_elsewhere" });
    expect(f.service.change(A, change.changeId)).toMatchObject({ state: "pending" });
    expect(created(f)).toEqual([]);
    // A channel reply code cannot decide it either.
    const outcome = await f.service.channelTaskOutcome(A, run.id);
    expect(outcome.selfConfirmation).toMatchObject({ needsFields: true });
    // No door decided it, so the proposing call is still parked: rejecting it here is what ends it, and nothing is created.
    expect(await f.service.decideChange(A, change.changeId, "reject")).toMatchObject({ state: "rejected" });
    expect(await call).toMatchObject({ state: "rejected" });
    expect(created(f)).toEqual([]);
  });

  test("the client that owns the other machine rejects it here; rejecting needs no override and creates nothing", async () => {
    const f = fixture();
    const { call, change } = await propose(f, { placement: "lab-server" });
    expect(await f.service.decideChange(A, change.changeId, "reject")).toMatchObject({ state: "rejected", placement: "lab-server" });
    expect(await call).toMatchObject({ state: "rejected" });
    expect(created(f)).toEqual([]);
  });

  test('with placement "here" the Agent is created locally, and the placement is not passed to create_agent', async () => {
    const f = fixture();
    const { call, change } = await propose(f, { placement: "lab-server" });
    expect(await f.service.decideChange(A, change.changeId, "approve", undefined, "here")).toMatchObject({ state: "applied", placement: "lab-server" });
    expect(await call).toMatchObject({ state: "applied" });
    expect(created(f)).toHaveLength(1);
    expect(JSON.stringify(created(f)[0]!.args)).not.toContain("lab-server");
  });

  test("no placement behaves exactly as before: no field, no item, plain approval creates; a harmless override is ignored", async () => {
    const f = fixture();
    const { call, change } = await propose(f, {});
    expect(change).not.toHaveProperty("placement");
    expect(change.items.some(item => item.field === "placement")).toBe(false);
    expect(await f.service.decideChange(A, change.changeId, "approve")).toMatchObject({ state: "applied" });
    expect(await call).toMatchObject({ state: "applied" });
    expect(created(f)).toHaveLength(1);
    const second = await propose(f, { name: "Again" });
    expect(await f.service.decideChange(A, second.change.changeId, "approve", undefined, "here")).toMatchObject({ state: "applied" });
    expect(await second.call).toMatchObject({ state: "applied" });
    expect(created(f)).toHaveLength(2);
  });

  test("placement is trimmed, at most 80 characters, no control characters; the digest covers it", async () => {
    const f = fixture();
    const run = await f.start();
    await expect(run.self.invoke("propose_create_agent", { name: "X", placement: "x".repeat(81) }, ctx("c1"))).rejects.toMatchObject({ code: "self_invalid_input" });
    await expect(run.self.invoke("propose_create_agent", { name: "X", placement: "a\nb" }, ctx("c2"))).rejects.toMatchObject({ code: "self_invalid_input" });
    await expect(run.self.invoke("propose_create_agent", { name: "X", placement: "   " }, ctx("c3"))).rejects.toMatchObject({ code: "self_invalid_input" });
    expect(f.service.changesOfRun(A, run.id)).toEqual([]);
    const one = run.self.invoke("propose_create_agent", { name: "X", placement: "a" }, ctx("c4"));
    await until(() => f.service.changesOfRun(A, run.id).length === 1);
    const two = run.self.invoke("propose_create_agent", { name: "X", placement: "b" }, ctx("c5"));
    await until(() => f.service.changesOfRun(A, run.id).length === 2);
    const [first, second] = f.service.changesOfRun(A, run.id);
    expect(first!.digest).not.toBe(second!.digest);
    // Each call is parked on its own Change: refusing both settles them, and neither placement is created anywhere.
    for (const change of [first!, second!]) expect(await f.service.decideChange(A, change.changeId, "reject")).toMatchObject({ state: "rejected" });
    expect(await one).toMatchObject({ state: "rejected" });
    expect(await two).toMatchObject({ state: "rejected" });
    expect(created(f)).toEqual([]);
  });

  test("the Agent API answers placement_elsewhere (409) from the closed code set", async () => {
    const { toAgentApiError } = await import("../src/agents/api/http.ts");
    const { PersonalControlError } = await import("../src/accounts/personal-tools/control-validation.ts");
    const error = toAgentApiError(new PersonalControlError("placement_elsewhere"));
    expect([error.code, error.status]).toEqual(["placement_elsewhere", 409]);
  });
});

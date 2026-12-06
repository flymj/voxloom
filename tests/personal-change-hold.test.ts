// A model-origin Change parks the call that proposed it: the model cannot keep working on what it does not have yet, and the
// owner's decision (approve / reject / expiry) resumes that same call with the real outcome.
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
const cleanups: Array<() => void> = [];
afterEach(() => { setSystemTime(); for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* best effort */ } } });
const until = async (check: () => boolean | Promise<boolean>) => { for (let i = 0; i < 400; i += 1) { if (await check()) return; await Bun.sleep(10); } throw new Error("timeout"); };
const ctx = (callId = "call-1") => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 30_000, runId: "run-1", callId });
const caller: ControlPrincipal = { userId: A, displayName: "a", preset: "management" };

/** True while `pending` has not settled: the call is parked, not merely slow. */
const stillParked = async (pending: Promise<unknown>): Promise<boolean> => {
  const marker = Symbol("parked");
  const raced = await Promise.race([pending.then(() => "settled" as const), Bun.sleep(50).then(() => marker)]);
  return raced === marker;
};

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-change-hold-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model", "other"], sharedModels: ["model", "other"] },
  ] });
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief.", thinkingEffort: "low" });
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
  const tenant: TenantToolClient = {
    async invoke(principal, name, args) {
      if (name === "update_agent") {
        const response = await updateAgent(A, "x", { expectedRevision: Number(args.expectedRevision), patch: { ...(args.name === undefined ? {} : { displayName: args.name }), ...(args.instructions === undefined ? {} : { instructions: args.instructions }) } as never, acknowledged: [], actor: A, dryRun: args.dryRun === true });
        const body = response.body as Record<string, unknown>;
        if (response.status === 409) return toolError(body.code as string, "conflict", body.code === "confirmation_required" ? { items: body.items } : undefined);
        return ok({ ...body, name: state.def.displayName });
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
  const personalMemory = {
    get: () => ({ title: "likes tea", excerpt: "likes tea" }),
    forget: (_scope: unknown, id: string) => ({ candidateId: id, forgetEpoch: 2, forgotten: 1 }),
    remember: (_scope: unknown, input: { text: string }) => ({ kind: "entry", title: input.text.slice(0, 10), candidateId: "m9", shortCode: "M9", revision: 1, status: "active", use: "recall", forgetEpoch: 1 }),
    retire: (_scope: unknown, id: string) => ({ candidateId: id, revision: 3, status: "retired" }),
    restore: (_scope: unknown, id: string) => ({ candidateId: id, revision: 4, status: "active" }),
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
  service.setAdmin({
    tenant,
    context: principal => ({
      principal, personalMemory, service, agents: { list: () => [{ agentId: state.def.agentId }], get: () => ({ revision: state.def.revision }) },
      ownedAgents: () => [{ ...state.def, enabled: true }],
    }) as never,
  });
  const start = async () => {
    const id = (await service.createTask(A, { agent: { ownerAccountId: A, agentId: agent.agentId, revision: agent.revision }, input: "Task", idempotencyKey: randomUUID() })).request.requestId;
    await until(() => held.admin !== null && held.self !== null);
    return { id, admin: held.admin!, self: held.self! };
  };
  return { service, state, agent, start };
}
const ref = (f: { agent: { agentId: string } }) => `${A}/${f.agent.agentId}`;

describe("a model-origin Change parks the call that proposed it", () => {
  test("voxloom_admin: the call waits for the owner, and approving it resumes the same call with the applied outcome", async () => {
    const f = fixture();
    const run = await f.start();
    const call = run.admin.invoke("update_agent", { ref: ref(f), expectedRevision: 1, instructions: "Be precise and cite sources. ".repeat(20) }, ctx());
    // The Change exists and the run says it waits; the model's call is parked until the owner answers.
    await until(() => f.service.changesOfRun(A, run.id).length === 1);
    expect(await stillParked(call)).toBe(true);
    expect((await f.service.task(A, run.id)).status).toBe("waiting_for_approval");
    const change = f.service.changesOfRun(A, run.id)[0]!;
    expect(change.state).toBe("pending");
    expect(f.state.writes).toBe(0);

    await f.service.decideChange(A, change.changeId, "approve");
    expect(await call).toMatchObject({ ok: true, payload: { status: "applied" } });
    expect(f.state.writes).toBe(1);
    // Nothing is left waiting: the run goes on by itself.
    expect((await f.service.task(A, run.id)).status).not.toBe("waiting_for_approval");
  });

  test("voxloom_admin: rejecting resumes the call with the rejected outcome and writes nothing", async () => {
    const f = fixture();
    const run = await f.start();
    const call = run.admin.invoke("update_agent", { ref: ref(f), expectedRevision: 1, instructions: "Be precise and cite sources. ".repeat(20) }, ctx());
    await until(() => f.service.changesOfRun(A, run.id).length === 1);
    expect(await stillParked(call)).toBe(true);

    await f.service.decideChange(A, f.service.changesOfRun(A, run.id)[0]!.changeId, "reject");
    expect(await call).toMatchObject({ ok: true, payload: { status: "rejected" } });
    expect(f.state.writes).toBe(0);
  });

  test("voxloom_admin: a Change that expires resumes the call with the expired outcome", async () => {
    const f = fixture();
    const run = await f.start();
    const call = run.admin.invoke("update_agent", { ref: ref(f), expectedRevision: 1, instructions: "Be precise and cite sources. ".repeat(20) }, ctx());
    await until(() => f.service.changesOfRun(A, run.id).length === 1);
    const change = f.service.changesOfRun(A, run.id)[0]!;
    expect(change.expiresAt - change.createdAt).toBe(SELF_APPROVAL_TTL_MS);
    expect(await stillParked(call)).toBe(true);

    setSystemTime(new Date(change.expiresAt + 1));
    expect(await call).toMatchObject({ ok: true, payload: { status: "expired" } });
    expect(f.state.writes).toBe(0);
  });

  test("a Change that needs a typed value parks too, and the values arrive through the owner's decision", async () => {
    const f = fixture();
    const run = await f.start();
    const call = run.admin.invoke("invoke", { tool: "attach_agent_skills", args: { ref: ref(f), expectedRevision: 1, skills: ["pdf"] } }, ctx());
    await until(() => f.service.changesOfRun(A, run.id).length === 1);
    expect(await stillParked(call)).toBe(true);

    await f.service.decideChange(A, f.service.changesOfRun(A, run.id)[0]!.changeId, "approve");
    expect(await call).toMatchObject({ ok: true, payload: { status: "applied" } });
  });

  test("agent_self.update_config parks the same way", async () => {
    const f = fixture();
    const run = await f.start();
    const call = run.self.invoke("update_config", { expected_revision: 1, patch: { modelId: "fixture.other" } }, ctx());
    await until(() => f.service.changesOfRun(A, run.id).length === 1);
    expect(await stillParked(call)).toBe(true);

    await f.service.decideChange(A, f.service.changesOfRun(A, run.id)[0]!.changeId, "approve");
    expect(await call).toMatchObject({ agent_revision: 2, effective: "future_run", changed: ["modelId"] });
    expect(f.state.writes).toBe(1);
  });

  test("two calls proposing the same Change both wait for the one decision", async () => {
    const f = fixture();
    const run = await f.start();
    const args = { ref: ref(f), expectedRevision: 1, instructions: "Be precise and cite sources. ".repeat(20) };
    const first = run.admin.invoke("update_agent", args, ctx("call-1"));
    await until(() => f.service.changesOfRun(A, run.id).length === 1);
    const second = run.admin.invoke("update_agent", args, ctx("call-2"));
    expect(await stillParked(first)).toBe(true);
    expect(await stillParked(second)).toBe(true);

    await f.service.decideChange(A, f.service.changesOfRun(A, run.id)[0]!.changeId, "approve");
    expect(await first).toMatchObject({ ok: true, payload: { status: "applied" } });
    expect(await second).toMatchObject({ ok: true, payload: { status: "applied" } });
    expect(f.state.writes).toBe(1);
  });
});

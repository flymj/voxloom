// A run admitted while the shared local executor is reconnecting (model change under `voxloom up`) waits briefly instead of never starting.
// REAL: PersonalToolsService, Registry, trace store. FAKE: the executor link (isLive is scripted).
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecutorLinkError } from "../src/executor/link-server.ts";
import { LOCAL_EXECUTOR_WAIT_MS, PERSONAL_EXECUTOR_UNAVAILABLE, PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { Registry } from "../src/storage/registry.ts";

const A = "11111111-1111-4111-8111-111111111111";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* best effort */ } } });
const until = async (check: () => boolean | Promise<boolean>) => { for (let i = 0; i < 500; i += 1) { if (await check()) return; await Bun.sleep(10); } throw new Error("timeout"); };

function fixture(options: { mode?: "local" | "isolated"; waitMs?: number; liveAfterMs?: number | null; dedicated?: boolean; refuseDispatches?: number; startLive?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-executor-wait-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief." });
  const t0 = Date.now();
  const state = { live: options.startLive === true, refused: 0, dispatches: 0, polls: 0, binds: [] as Array<(ids: { runtimeRunId: string; executionRunId: string }) => Promise<string>>, never: Promise.withResolvers<{ status: string }>() };
  const link: PersonalExecutorLink = {
    isLive: () => { state.polls += 1; return state.live || (options.liveAfterMs != null && Date.now() - t0 >= options.liveAfterMs); },
    dispatchRun: async (args) => { if (state.refused < (options.refuseDispatches ?? 0)) { state.refused += 1; state.live = false; setTimeout(() => { state.live = true; }, 250); throw new ExecutorLinkError("executor_unavailable"); } state.dispatches += 1; state.binds.push(args.personal!.bind); return { runRef: `ref-${state.dispatches}`, runtimeRunId: "rt", taskId: "task" }; },
    resumeRun: async () => ({ runtimeRunId: "rt", taskId: "task" }),
    runStatus: async () => ({ status: "completed" }),
    cancelRun: async () => {},
    awaitRun: () => state.never.promise,
    releaseRun: () => {},
  };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    ...(options.waitMs === undefined ? {} : { executorWaitMs: options.waitMs }),
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: {
      paths, loadAgent: (_p, ref) => registry.getAgent(ref.agentId),
      executor: {
        mode: options.mode ?? "local", link: () => (options.dedicated ? null : link), boundaryVerified: () => true,
        ...(options.dedicated ? { dedicated: () => ({ link: () => link, boundaryVerified: () => true }) } : {}),
      },
    },
  });
  cleanups.push(() => service.close());
  service.executorCallbacks();
  const body = () => ({ agent: { ownerAccountId: A, agentId: agent.agentId, revision: agent.revision }, input: "Task", idempotencyKey: randomUUID() });
  const kinds = async (id: string) => (await service.trace(A, id, { after: 0, limit: 100 })).steps.map((s) => s.kind);
  return { service, state, body, kinds };
}

describe("a run admitted while the local executor is not connected", () => {
  test("starts once the executor connects, with a trace step before and after the wait", async () => {
    // The executor connects when the test says so, not after a wall-clock delay: a slow first admission must not find it already live.
    const f = fixture({ waitMs: 5_000 });
    const body = f.body();
    const created = await f.service.createTask(A, body);
    const id = created.request.requestId;
    expect(created.status).toBe("running");
    expect(f.state.dispatches).toBe(0);
    // A retried create during the wait is the same task and does not start a second wait.
    expect((await f.service.createTask(A, body)).request.requestId).toBe(id);
    await Bun.sleep(150);
    expect(f.state.dispatches).toBe(0);
    f.state.live = true;
    await until(() => f.state.dispatches === 1);
    const kinds = await f.kinds(id);
    expect(kinds.filter((k) => k === "task.waiting_for_executor")).toHaveLength(1);
    expect(kinds.filter((k) => k === "task.executor_connected")).toHaveLength(1);
    expect(kinds.indexOf("task.waiting_for_executor")).toBeLessThan(kinds.indexOf("task.executor_connected"));
    expect(kinds.indexOf("task.executor_connected")).toBeLessThan(kinds.indexOf("task.admitted"));
    expect(kinds).not.toContain("task.not_started");
    // Replay after the start returns the same, started task and dispatches nothing more.
    expect((await f.service.createTask(A, body)).request.requestId).toBe(id);
    await Bun.sleep(50);
    expect(f.state.dispatches).toBe(1);
    expect(["running", "waiting_for_input"]).toContain((await f.service.task(A, id)).status);
  });
  test("an executor that was live at once starts without a wait step", async () => {
    const f = fixture({ waitMs: 5_000 });
    f.state.live = true;
    const id = (await f.service.createTask(A, f.body())).request.requestId;
    await until(() => f.state.dispatches === 1);
    expect(await f.kinds(id)).not.toContain("task.waiting_for_executor");
  });
  test("never connecting: refused as before after the budget, same reason and status", async () => {
    const f = fixture({ waitMs: 300 });
    const created = await f.service.createTask(A, f.body());
    const id = created.request.requestId;
    await until(async () => (await f.kinds(id)).includes("task.not_started"));
    const steps = (await f.service.trace(A, id, { after: 0, limit: 100 })).steps;
    expect(steps.map((s) => s.kind)).toEqual(["task.waiting_for_executor", "task.not_started"]);
    expect(steps[1]).toMatchObject({ level: "error", detail: { reason: PERSONAL_EXECUTOR_UNAVAILABLE } });
    expect((await f.service.task(A, id)).status).toBe("unavailable");
    expect(f.state.dispatches).toBe(0);
  });
  test("cancelling during the wait ends it: the task is cancelled and nothing starts", async () => {
    const f = fixture({ waitMs: 5_000 });
    const id = (await f.service.createTask(A, f.body())).request.requestId;
    await f.service.cancelTask(A, id);
    f.state.live = true;
    await Bun.sleep(300);
    expect(f.state.dispatches).toBe(0);
    expect((await f.service.task(A, id)).status).toBe("cancelled");
    expect(await f.kinds(id)).not.toContain("task.executor_connected");
  });
  test("an isolated or dedicated executor is refused at once, exactly as before", async () => {
    for (const options of [{ mode: "isolated" as const }, { mode: "local" as const, dedicated: true }]) {
      const f = fixture({ ...options, waitMs: 5_000 });
      const created = await f.service.createTask(A, f.body());
      expect(created.status).toBe("unavailable");
      expect(await f.kinds(created.request.requestId)).toEqual(["task.not_started"]);
    }
  });
  test("the budget is a named constant and 0 turns the wait off", async () => {
    expect(LOCAL_EXECUTOR_WAIT_MS).toBe(20_000);
    const f = fixture({ waitMs: 0 });
    const created = await f.service.createTask(A, f.body());
    expect(created.status).toBe("unavailable");
    expect(await f.kinds(created.request.requestId)).toEqual(["task.not_started"]);
  });
  test("the session dropping between the gate and the dispatch is waited out once and dispatched again", async () => {
    const f = fixture({ startLive: true, refuseDispatches: 1, waitMs: 5_000 });
    const id = (await f.service.createTask(A, f.body())).request.requestId;
    await until(() => f.state.dispatches === 1);
    const kinds = await f.kinds(id);
    expect(kinds.filter((k) => k === "task.waiting_for_executor")).toHaveLength(1);
    expect(kinds.indexOf("task.executor_connected")).toBeGreaterThan(kinds.indexOf("task.waiting_for_executor"));
    expect(kinds).not.toContain("run.error");
  });
  test("a link that keeps refusing the dispatch fails the run as before after the budget", async () => {
    const f = fixture({ startLive: true, refuseDispatches: 1_000, waitMs: 400 });
    const id = (await f.service.createTask(A, f.body())).request.requestId;
    await until(async () => (await f.service.task(A, id)).status === "failed");
    expect(f.state.dispatches).toBe(0);
  });
});

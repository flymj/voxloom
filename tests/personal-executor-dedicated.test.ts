// M3: per-user dedicated executors. Selection is decided once per task; stub links record exactly what they receive.
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PERSONAL_BOUNDARY_UNVERIFIED, PERSONAL_DEDICATED_EXECUTOR_REQUIRED, PERSONAL_EXECUTOR_UNAVAILABLE, PersonalToolsService, type PersonalExecutorLink,
} from "../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { Registry } from "../src/storage/registry.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* best effort */ } } });
const until = async (check: () => boolean | Promise<boolean>) => { for (let i = 0; i < 400; i += 1) { if (await check()) return; await Bun.sleep(10); } throw new Error("timeout"); };

function stub(name: string) {
  const state = { live: true, boundary: true, dispatches: 0, resumes: 0, statuses: 0, cancelled: 0, released: [] as string[], awaited: [] as string[],
    binds: [] as Array<(ids: { runtimeRunId: string; executionRunId: string }) => Promise<string>>,
    await: Promise.withResolvers<{ status: string; waitingStatus?: string; resultText?: string }>() };
  const link: PersonalExecutorLink = {
    isLive: () => state.live,
    dispatchRun: async (args) => { state.dispatches += 1; state.binds.push(args.personal!.bind); return { runRef: `ref-${name}-${state.dispatches}`, runtimeRunId: `rt-${name}`, taskId: `task-${name}` }; },
    resumeRun: async () => { state.resumes += 1; return { runtimeRunId: `rt-${name}`, taskId: `task-${name}` }; },
    runStatus: async () => { state.statuses += 1; return { status: "completed" }; },
    cancelRun: async () => { state.cancelled += 1; },
    awaitRun: (runRef) => { state.awaited.push(runRef); return state.await.promise; },
    releaseRun: (runRef) => { state.released.push(runRef); },
  };
  return { state, link, verifier: () => state.boundary };
}

function fixture(options: { shared?: ReturnType<typeof stub>; dedicated?: Record<string, ReturnType<typeof stub>>; require?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-dedicated-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief." });
  const shared = options.shared ?? stub("shared");
  const dedicated = options.dedicated ?? {};
  let require = options.require === true;
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: {
      paths, loadAgent: (_p, ref) => registry.getAgent(ref.agentId),
      executor: {
        link: () => shared.link, boundaryVerified: shared.verifier,
        dedicated: (userId) => { const d = dedicated[userId]; return d === undefined ? null : { link: () => d.link, boundaryVerified: d.verifier }; },
        requireDedicated: () => require,
      },
    },
  });
  cleanups.push(() => service.close());
  service.executorCallbacks();
  const input = () => ({ agent: { ownerAccountId: A, agentId: agent.agentId, revision: agent.revision }, input: "Task", idempotencyKey: randomUUID() });
  const reasons = async (userId: string, requestId: string) => (await service.trace(userId, requestId, { after: 0, limit: 100 })).steps.map((s) => String(s.detail?.reason ?? ""));
  return { service, shared, dedicated, input, reasons, setRequire: (value: boolean) => { require = value; } };
}
const ids = (n: string) => ({ runtimeRunId: `rt-${n}`, executionRunId: `task-${n}` });

describe("dedicated executor selection", () => {
  test("a user with a dedicated link dispatches only there; resume, cancel, await and release follow it", async () => {
    const d = stub("a");
    const f = fixture({ dedicated: { [A]: d } });
    const id = (await f.service.createTask(A, f.input())).request.requestId;
    await until(() => d.state.binds.length === 1);
    await d.state.binds[0]!(ids("a"));
    d.state.await.resolve({ status: "running", waitingStatus: "waiting_user", resultText: "Which?" });
    await until(async () => (await f.service.task(A, id)).status === "waiting_for_input");
    const parked = await f.service.task(A, id);
    d.state.await = Promise.withResolvers();
    await f.service.replyTask(A, id, parked.request.revision, "the roadmap");
    await until(() => d.state.resumes === 1);
    await f.service.cancelTask(A, id);
    expect(d.state.cancelled).toBe(1);
    d.state.await.resolve({ status: "cancelled" });
    await until(() => d.state.released.length === 1);
    expect(d.state.awaited.every((ref) => ref.startsWith("ref-a-"))).toBe(true);
    expect(f.shared.state).toMatchObject({ dispatches: 0, resumes: 0, cancelled: 0, statuses: 0, awaited: [], released: [] });
  });
  test("a user without one uses the shared executor", async () => {
    const f = fixture({ dedicated: { [A]: stub("a") } });
    await f.service.createTask(B, f.input());
    await until(() => f.shared.state.dispatches === 1);
    expect(f.dedicated[A]!.state.dispatches).toBe(0);
    expect(await f.service.executorIsolation(B)).toEqual({ dedicated: false, live: true, boundaryVerified: true });
  });
  test("requireDedicated without a dedicated executor: unavailable, fixed reason in the trace, nothing dispatched", async () => {
    const f = fixture({ require: true });
    const view = await f.service.createTask(A, f.input());
    expect(view.status).toBe("unavailable");
    expect(await f.reasons(A, view.request.requestId)).toContain(PERSONAL_DEDICATED_EXECUTOR_REQUIRED);
    await Bun.sleep(50);
    expect(f.shared.state.dispatches).toBe(0);
    expect(await f.service.executorIsolation(A)).toEqual({ dedicated: false, live: false, boundaryVerified: false });
  });
  test("a dedicated executor that is not live or not verified gates the task and never falls back", async () => {
    const d = stub("a");
    const f = fixture({ dedicated: { [A]: d } });
    d.state.live = false;
    const down = await f.service.createTask(A, f.input());
    expect(down.status).toBe("unavailable");
    expect(await f.reasons(A, down.request.requestId)).toContain(PERSONAL_EXECUTOR_UNAVAILABLE);
    expect(await f.service.executorIsolation(A)).toEqual({ dedicated: true, live: false, boundaryVerified: true });
    d.state.live = true; d.state.boundary = false;
    const bad = await f.service.createTask(A, f.input());
    expect(bad.status).toBe("unavailable");
    expect(await f.reasons(A, bad.request.requestId)).toContain(PERSONAL_BOUNDARY_UNVERIFIED);
    expect(await f.service.executorIsolation(A)).toEqual({ dedicated: true, live: true, boundaryVerified: false });
    await Bun.sleep(50);
    expect(f.shared.state.dispatches).toBe(0);
    expect(d.state.dispatches).toBe(0);
  });
  test("two users with two dedicated links running concurrently never cross", async () => {
    const da = stub("a"), db = stub("b");
    const f = fixture({ dedicated: { [A]: da, [B]: db }, require: true });
    const ia = (await f.service.createTask(A, f.input())).request.requestId;
    const ib = (await f.service.createTask(B, f.input())).request.requestId;
    await until(() => da.state.binds.length === 1 && db.state.binds.length === 1);
    expect([da.state.dispatches, db.state.dispatches, f.shared.state.dispatches]).toEqual([1, 1, 0]);
    await da.state.binds[0]!(ids("a")); await db.state.binds[0]!(ids("b"));
    da.state.await.resolve({ status: "completed", resultText: "A done" });
    await until(async () => (await f.service.task(A, ia)).status === "completed");
    expect((await f.service.task(B, ib)).status).not.toBe("completed");
    db.state.await.resolve({ status: "completed", resultText: "B done" });
    await until(async () => (await f.service.task(B, ib)).status === "completed");
    expect(da.state.released).toHaveLength(1); expect(db.state.released).toHaveLength(1);
    expect(da.state.released[0]).toMatch(/^ref-a-/u); expect(db.state.released[0]).toMatch(/^ref-b-/u);
  });
  test("the executor is fixed at start: changing the selection mid-task does not move the task", async () => {
    const d = stub("a");
    const f = fixture({ dedicated: { [A]: d } });
    const id = (await f.service.createTask(A, f.input())).request.requestId;
    await until(() => d.state.binds.length === 1);
    delete f.dedicated[A]; // the pool no longer knows the user
    await d.state.binds[0]!(ids("a"));
    d.state.await.resolve({ status: "completed", resultText: "ok" });
    await until(async () => (await f.service.task(A, id)).status === "completed");
    expect(d.state.released).toHaveLength(1);
    expect(f.shared.state.released).toEqual([]);
  });
});

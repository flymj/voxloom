// The executor reads its models when it starts. `ExecutorModelSync` answers whether it has read the current ones, and the personal service
// holds a run at admission until it has (or refuses it, retryably, when work stops the replacement and the run needs a model the executor lacks).
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { ExecutorModelSync } from "../src/executor/model-sync.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
async function until(check: () => boolean | Promise<boolean>, what = "fixture did not settle"): Promise<void> {
  for (let i = 0; i < 600; i++) { if (await check()) return; await Bun.sleep(10); }
  throw new Error(what);
}

function sync(initial: { digest: string; ids: string[] } | null, state: { now: string | null; busy: boolean }) {
  const s = new ExecutorModelSync();
  const checks: number[] = [];
  let served = initial === null ? null : { digest: initial.digest, modelIds: new Set(initial.ids) };
  s.readServed(() => served);
  s.supervise({ digest: () => state.now, busy: () => state.busy, check: () => { checks.push(1); } });
  return { s, checks, serve: (digest: string, ids: string[]) => { served = { digest, modelIds: new Set(ids) }; } };
}

test("ExecutorModelSync: current when the served digest is the one on disk; an idle stale executor does not admit and is nudged; a busy one admits", () => {
  const state = { now: "d0" as string | null, busy: false };
  const f = sync({ digest: "d0", ids: ["a"] }, state);
  expect(f.s.current()).toBe(true);
  expect(f.s.admits()).toBe(true);
  expect(f.checks).toHaveLength(0);
  state.now = "d1"; // a model was added: the honest answer flips at once, without waiting for any tick
  expect(f.s.current()).toBe(false);
  expect(f.s.admits()).toBe(false);
  expect(f.checks).toHaveLength(1); // the admission asked for the replacement
  expect(f.s.serves("a")).toBe(true);
  expect(f.s.serves("b")).toBe(false);
  state.busy = true; // work holds the executor: the replacement cannot happen now, so new runs are not stalled behind it
  expect(f.s.admits()).toBe(true);
  state.busy = false; f.serve("d1", ["a", "b"]);
  expect(f.s.current()).toBe(true);
  expect(f.s.serves("b")).toBe(true);
});

test("ExecutorModelSync: nothing served yet is not current; an unreadable configuration or an unsupervised sync never gates", () => {
  const state = { now: "d0" as string | null, busy: false };
  const f = sync(null, state);
  expect(f.s.current()).toBe(false);
  expect(f.s.admits()).toBe(false);
  f.serve("d0", []); state.now = null;
  expect(f.s.current()).toBe(true);
  const bare = new ExecutorModelSync();
  expect([bare.current(), bare.admits(), bare.supervised]).toEqual([true, true, false]);
});

async function serviceFixture(models: ExecutorModelSync) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-modelsync-")));
  cleanup.push(() => removeBuiltinFixture(root));
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [{ providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:9", apiKey: "synthetic-only", apiFormat: "openai", models: ["model"], sharedModels: ["model"] }] });
  const dispatches: string[] = [];
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async (p) => { dispatches.push(String((p.input as { modelId?: unknown }).modelId)); throw Object.assign(new Error("executor_run_failed"), { code: "executor_run_failed" }); },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "tk-1" }),
    runStatus: async () => ({ status: "failed" }), cancelRun: async () => {}, awaitRun: async () => ({ status: "failed" }), releaseRun: () => {},
  };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true, executorWaitMs: 5_000,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }) as never,
    execution: {
      paths: resolvePaths(root, {}), executor: { mode: "local", link: () => link, boundaryVerified: () => true, models },
      loadAgent: () => ({ agentId: "agent-1", revision: 1, enabled: true, kind: "local", workspaceDirectories: [], instructions: "Be brief.", skills: [], modelId: "fixture.model", limits: {}, knowloomKbs: [] }) as never,
    },
  } as never);
  cleanup.push(() => service.close());
  const user = randomUUID();
  const create = async () => (await service.createTask(user, { agent: { ownerAccountId: user, agentId: "agent-1", revision: 1 }, input: "Synthetic task", idempotencyKey: randomUUID() })).request.requestId;
  return { service, user, create, dispatches };
}

test("a run admitted while the executor is stale and idle waits for the replacement, then is dispatched", async () => {
  const state = { now: "d1" as string | null, busy: false };
  const f = sync({ digest: "d0", ids: ["old"] }, state);
  const fx = await serviceFixture(f.s);
  const id = await fx.create();
  await Bun.sleep(500);
  expect(fx.dispatches).toEqual([]); // held: nothing reached the old executor
  expect(f.checks.length).toBeGreaterThan(0); // and its admission asked for the replacement
  f.serve("d1", ["old", "fixture.model"]); // the executor restarted and read the new configuration
  await until(() => fx.dispatches.length === 1);
  expect(fx.dispatches).toEqual(["fixture.model"]);
  void id;
}, 20_000);

test("work holds the executor and the model is not in its catalog: the run is refused as executor_model_pending, never sent", async () => {
  const state = { now: "d1" as string | null, busy: true };
  const f = sync({ digest: "d0", ids: ["old"] }, state);
  const fx = await serviceFixture(f.s);
  const id = await fx.create();
  await until(async () => (await fx.service.task(fx.user, id)).status === "failed");
  expect(fx.dispatches).toEqual([]);
  const steps = (await fx.service.trace(fx.user, id, { after: 0, limit: 100 })).steps.map(step => `${step.kind} ${JSON.stringify(step.detail ?? {})}`).join("\n");
  expect(steps).toContain("executor_model_pending");
  expect(steps).not.toContain("run.dispatch ");
});

test("work holds the executor and the model IS in its catalog: the run goes to the executor that is there", async () => {
  const state = { now: "d1" as string | null, busy: true };
  const f = sync({ digest: "d0", ids: ["fixture.model"] }, state);
  const fx = await serviceFixture(f.s);
  await fx.create();
  await until(() => fx.dispatches.length === 1);
  expect(fx.dispatches).toEqual(["fixture.model"]);
}, 20_000);

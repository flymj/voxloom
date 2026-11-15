// Adding a model provider replaces the supervised executor only when it is idle (no run held, no task parked on it). The decision is
// `createModelRefresh` (src/personal/up.ts); the "work" it reads here is composed exactly as the Console host composes it: the link's held
// runs plus the personal service's parked tasks, against the real service and a park-capable fake link.
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { createModelRefresh } from "../src/personal/up.ts";
import { executeAddModelProvider } from "../src/control/model-provider-tool.ts";
import type { ExecutorWork } from "../src/admin/console-server.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
async function until(check: () => boolean | Promise<boolean>, what = "fixture did not settle"): Promise<void> {
  for (let i = 0; i < 400; i++) { if (await check()) return; await Bun.sleep(5); }
  throw new Error(what);
}
type Done = { status: string; resultText: string; waitingStatus?: string };

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-refresh-")));
  cleanup.push(() => removeBuiltinFixture(root));
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [{ providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:9", apiKey: "synthetic-only", apiFormat: "openai", models: ["model"], sharedModels: ["model"] }] });
  const done = Array.from({ length: 3 }, () => Promise.withResolvers<Done>());
  const dispatches: Array<{ continuation: unknown }> = [];
  const held = new Set<string>(); // what the link's `runs` map would hold
  let awaiting = 0, projected = "completed";
  const link: PersonalExecutorLink = {
    isLive: () => true,
    parkSupport: () => true,
    releaseParkedRun: async (ref: string) => { held.delete(ref); },
    cancelParkedRun: async () => {},
    classifyParkedFollowup: async (_id: string, followup: { id: string }) => ({ status: "accepted" as const, followupId: followup.id, route: { followup_id: followup.id, kind: "steer" as const, steer_text: "x" } }),
    dispatchRun: async (p) => {
      dispatches.push({ continuation: p.continuation });
      await p.personal?.bind({ runtimeRunId: "rt-1", executionRunId: "tk-1" });
      const runRef = p.continuation?.runRef ?? `ref-${dispatches.length}`;
      held.add(runRef);
      return { runRef, runtimeRunId: "rt-1", taskId: "tk-1" };
    },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "tk-1" }),
    runStatus: async () => ({ status: projected }),
    cancelRun: async () => {},
    awaitRun: async () => { const result = await done[awaiting++]!.promise; projected = result.status; return result; },
    releaseRun: (ref: string) => { held.delete(ref); },
  };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }) as never,
    execution: {
      paths: resolvePaths(root, {}), executor: { link: () => link, boundaryVerified: () => true },
      loadAgent: () => ({ agentId: "agent-1", revision: 1, enabled: true, kind: "local", workspaceDirectories: [], instructions: "Be brief.", skills: [], modelId: "fixture.model", limits: {}, knowloomKbs: [] }) as never,
    },
  } as never);
  cleanup.push(() => service.close());
  const user = randomUUID();
  const created = await service.createTask(user, { agent: { ownerAccountId: user, agentId: "agent-1", revision: 1 }, input: "Synthetic task", idempotencyKey: randomUUID() });
  const id = created.request.requestId;
  await until(() => dispatches.length === 1);
  const work = (): ExecutorWork => { const parked = service.parkedTasksOnSharedExecutor(); return { liveRuns: held.size, parkedTasks: parked ?? 0, unknown: parked === null }; };
  const status = async () => (await service.task(user, id)).status;
  const park = async (round: number) => {
    done[round - 1]!.resolve({ status: "waiting", waitingStatus: "waiting_user", resultText: "Which project?" });
    await until(async () => (await status()) === "waiting_for_input");
  };
  return { service, user, id, done, dispatches, held, work, status, park };
}

function refresher(work: () => ExecutorWork) {
  let digest = "d0";
  const restarts: string[] = [];
  const refresh = createModelRefresh({ digest: () => digest, initial: "d0", work, restart: () => { restarts.push(digest); } });
  return { refresh, restarts, change: (next: string) => { digest = next; } };
}

test("a live run: no replacement until it ends, then exactly one", async () => {
  const f = await fixture();
  expect(f.work()).toMatchObject({ liveRuns: 1, parkedTasks: 0 });
  const r = refresher(f.work);
  r.change("d1");
  for (let i = 0; i < 5; i++) { r.refresh.tick(); await Bun.sleep(5); }
  expect(r.restarts).toEqual([]);
  expect(r.refresh.pending).toBe(true);
  f.done[0]!.resolve({ status: "completed", resultText: "FINAL" });
  await until(async () => (await f.status()) === "completed");
  await until(() => f.work().liveRuns === 0);
  r.refresh.tick(); r.refresh.tick();
  expect(r.restarts).toEqual(["d1"]);
  expect(r.refresh.pending).toBe(false);
});

test("a parked task: no replacement while parked, the task is still continuable after the provider was added, then replaced", async () => {
  const f = await fixture();
  await f.park(1);
  expect(f.work()).toMatchObject({ liveRuns: 0, parkedTasks: 1, unknown: false });
  const r = refresher(f.work);
  r.change("d1"); // the provider is added while the task waits for its answer
  for (let i = 0; i < 5; i++) { r.refresh.tick(); await Bun.sleep(5); }
  expect(r.restarts).toEqual([]);
  // The executor process it parked on is untouched, so a reply continues the same run (the continuation names the parked run reference).
  await f.service.replyChannelTask(f.user, f.id, "Project X");
  await until(() => f.dispatches.length === 2);
  expect(f.dispatches[1]!.continuation).toMatchObject({ runRef: "ref-1" });
  expect(f.work()).toMatchObject({ liveRuns: 1, parkedTasks: 0 });
  r.refresh.tick();
  expect(r.restarts).toEqual([]); // still running the continued round
  f.done[1]!.resolve({ status: "completed", resultText: "FINAL" });
  await until(async () => (await f.status()) === "completed");
  await until(() => f.work().liveRuns === 0 && f.work().parkedTasks === 0);
  r.refresh.tick();
  expect(r.restarts).toEqual(["d1"]);
});

test("idle: replaced on the first tick; an unchanged digest never replaces; an unreadable digest is ignored; unknown work counts as busy", () => {
  const idle = refresher(() => ({ liveRuns: 0, parkedTasks: 0, unknown: false }));
  idle.refresh.tick();
  expect(idle.restarts).toEqual([]);
  idle.change("d1"); idle.refresh.tick();
  expect(idle.restarts).toEqual(["d1"]);
  idle.refresh.tick();
  expect(idle.restarts).toEqual(["d1"]);

  let unreadable: string | null = "d0";
  const restarts: string[] = [];
  const unknown = createModelRefresh({ digest: () => unreadable, initial: "d0", work: () => ({ liveRuns: 0, parkedTasks: 0, unknown: true }), restart: () => { restarts.push("x"); } });
  unreadable = null; unknown.tick();
  expect(unknown.pending).toBe(false);
  unreadable = "d2"; unknown.tick(); unknown.tick();
  expect(restarts).toEqual([]);
  expect(unknown.pending).toBe(true);
});

test("a change that lands while busy is remembered across further changes and applied once", () => {
  let busy = true;
  const r = refresher(() => ({ liveRuns: busy ? 1 : 0, parkedTasks: 0, unknown: false }));
  r.change("d1"); r.refresh.tick();
  r.change("d2"); r.refresh.tick();
  expect(r.restarts).toEqual([]);
  busy = false; r.refresh.tick(); r.refresh.tick();
  expect(r.restarts).toEqual(["d2"]);
});

test("add_model_provider tells which of the three cases holds", async () => {
  const platform = (executorRefresh: "immediate" | "deferred" | "restart_required" | undefined, busy?: { liveRuns: number; parkedTasks: number }) => ({
    addModelProvider: async () => ({ ok: true as const, created: true, defaultModel: null, defaultModelSet: false, restartRequired: executorRefresh === "restart_required", ...(executorRefresh === undefined ? {} : { executorRefresh }), ...(busy === undefined ? {} : { executorBusy: busy }) }),
  }) as never;
  const args = { providerId: "p1", label: "P", baseUrl: "http://127.0.0.1:1", models: ["m"] };
  const run = async (p: unknown) => (await executeAddModelProvider(args, { apiKey: "k-1" }, p as never) as unknown as { payload: Record<string, unknown> }).payload;
  const now = await run(platform("immediate"));
  expect(now).toMatchObject({ executorRefresh: "immediate", restartRequired: false });
  expect(String(now.executorNote)).toContain("replaced within a few seconds");
  const later = await run(platform("deferred", { liveRuns: 1, parkedTasks: 2 }));
  expect(later).toMatchObject({ executorRefresh: "deferred", restartRequired: false, executorBusy: { liveRuns: 1, parkedTasks: 2 } });
  expect(String(later.executorNote)).toContain("1 running, 2 waiting on a question");
  expect(String(later.executorNote)).toContain("no work is ended");
  const manual = await run(platform("restart_required"));
  expect(manual).toMatchObject({ executorRefresh: "restart_required", restartRequired: true });
  expect(String(manual.executorNote)).toContain("operator must restart");
});

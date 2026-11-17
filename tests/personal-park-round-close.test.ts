// C1.2: a park closes the execution round; a reply starts a new one that continues the same Runtime run.
// Fake link with park support (release, continuation-aware dispatch that reuses the requested run reference, cancel by Runtime run id).
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { personalDispatchLink } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
async function until(check: () => boolean | Promise<boolean>, what = "fixture did not settle"): Promise<void> {
  for (let i = 0; i < 300; i++) { if (await check()) return; await Bun.sleep(5); }
  throw new Error(what);
}
type Done = { status: string; resultText: string; waitingStatus?: string };
type Dispatch = Parameters<PersonalExecutorLink["dispatchRun"]>[0];

async function fixture(options: { park?: boolean; rounds: number; knowledge?: boolean; production?: boolean }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-park-round-")));
  cleanup.push(() => removeBuiltinFixture(root));
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [{ providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:9", apiKey: "synthetic-only", apiFormat: "openai", models: ["model"], sharedModels: ["model"] }] });
  const done = Array.from({ length: options.rounds }, () => Promise.withResolvers<Done>());
  const calls = { dispatch: [] as Dispatch[], resume: 0, release: [] as string[], cancel: [] as string[], cancelParked: [] as string[], classified: [] as string[] };
  const state = { live: true, refuseContinuation: null as string | null, awaiting: 0 };
  const knowledge = { prepared: 0, closed: 0 };
  let events: NonNullable<Dispatch["events"]> | undefined;
  let projected = "completed";
  const link: PersonalExecutorLink = {
    isLive: () => state.live,
    ...(options.park === false ? {} : {
      parkSupport: () => true,
      releaseParkedRun: async (ref: string) => { calls.release.push(ref); },
      cancelParkedRun: async (runtimeRunId: string) => { calls.cancelParked.push(runtimeRunId); },
      classifyParkedFollowup: async (runtimeRunId: string, followup: { id: string }) => { calls.classified.push(runtimeRunId); return { status: "accepted" as const, followupId: followup.id, route: { followup_id: followup.id, kind: "steer" as const, steer_text: "x" } }; },
    }),
    dispatchRun: async (p) => {
      calls.dispatch.push(p); events = p.events;
      if (p.continuation !== undefined && state.refuseContinuation !== null) throw new Error(state.refuseContinuation);
      await p.personal?.bind({ runtimeRunId: "rt-1", executionRunId: "tk-1" });
      return { runRef: p.continuation?.runRef ?? `ref-${calls.dispatch.length}`, runtimeRunId: "rt-1", taskId: "tk-1" };
    },
    resumeRun: async () => { calls.resume++; return { runtimeRunId: "rt-1", taskId: "tk-1" }; },
    runStatus: async () => ({ status: projected }),
    cancelRun: async (ref) => { calls.cancel.push(ref); },
    awaitRun: async () => { const result = await done[state.awaiting++]!.promise; projected = result.status; return result; },
    releaseRun: () => {},
  };
  const serviceOptions = {
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }) as never,
    execution: {
      paths: resolvePaths(root, {}), executor: { link: () => options.production === true ? personalDispatchLink(link as never) : link, boundaryVerified: () => true },
      loadAgent: () => ({ agentId: "agent-1", revision: 1, enabled: true, kind: "local", workspaceDirectories: [], instructions: "Be brief.", skills: [], modelId: "fixture.model", limits: {}, knowloomKbs: options.knowledge ? ["kb-1"] : [] }) as never,
      ...(options.knowledge ? { knowledge: async () => { knowledge.prepared++; return { grant: { serverId: "kb-server", url: "http://127.0.0.1:9", token: "t", kbIds: ["kb-1"] }, close: async () => { knowledge.closed++; } }; } } : {}),
    },
  };
  const service = new PersonalToolsService(serviceOptions as never);
  cleanup.push(() => service.close());
  const user = randomUUID();
  const created = await service.createTask(user, { agent: { ownerAccountId: user, agentId: "agent-1", revision: 1 }, input: "Synthetic park task", idempotencyKey: randomUUID() });
  const id = created.request.requestId;
  await until(() => calls.dispatch.length === 1);
  const claims = () => {
    const db = new Database(join(root, "control/personal-tools.sqlite"), { readonly: true });
    try { return db.query("SELECT generation,phase FROM personal_runtime_claims WHERE request_id=? ORDER BY generation").all(id) as Array<{ generation: number; phase: string }>; }
    finally { db.close(); }
  };
  const status = async () => (await service.task(user, id)).status;
  const park = async (round: number, question = `Question ${round}?`) => {
    done[round - 1]!.resolve({ status: "waiting", waitingStatus: "waiting_user", resultText: question });
    await until(async () => (await status()) === "waiting_for_input");
  };
  return { root, service, serviceOptions, user, id, done, calls, state, knowledge, claims, status, park, send: (batch: Parameters<NonNullable<typeof events>>[0]) => events!(batch) };
}

test("a park closes the round: slot closed, task waiting with its question, one release and no cancel", async () => {
  const f = await fixture({ rounds: 1, knowledge: true });
  await until(() => f.claims().some(c => c.phase === "bound"));
  await f.park(1);
  const view = await f.service.task(f.user, f.id);
  expect(view.status).toBe("waiting_for_input");
  expect(view.question).toBe("Question 1?");
  expect(f.claims()).toEqual([{ generation: 1, phase: "closed" }]);
  expect(f.calls.release).toEqual(["ref-1"]);
  expect(f.calls.cancel).toEqual([]);
  expect(f.calls.cancelParked).toEqual([]);
  expect(f.calls.resume).toBe(0);
  // The knowledge scope survives the park: it is released when the task ends, not when the round does.
  expect(f.knowledge).toEqual({ prepared: 1, closed: 0 });
});

test("a reply opens generation 2 as a continuation of the same run, reusing the run reference; completion closes everything once", async () => {
  const f = await fixture({ rounds: 2, knowledge: true });
  await f.park(1);
  await f.service.replyChannelTask(f.user, f.id, "Answer 1");
  await until(() => f.calls.dispatch.length === 2);
  const [first, second] = f.calls.dispatch;
  const base = String((first!.input as { correlationId: string }).correlationId);
  expect(first!.continuation).toBeUndefined();
  expect(second!.continuation).toMatchObject({ baseCorrelationId: base, runRef: "ref-1" });
  expect((second!.input as { correlationId: string }).correlationId).toBe(`${base}:reply:1`);
  expect((second!.input as { message: string }).message).toBe("Answer 1");
  expect(f.calls.resume).toBe(0);
  // The continuation reuses the leases the park kept: no second knowledge preparation, and the grant is the same.
  expect(f.knowledge.prepared).toBe(1);
  expect(second!.knowledge).toEqual(first!.knowledge);
  await until(() => f.claims().length === 2 && f.claims()[1]!.phase === "bound");
  expect(f.claims()).toEqual([{ generation: 1, phase: "closed" }, { generation: 2, phase: "bound" }]);
  expect(await f.status()).toBe("running");
  f.done[1]!.resolve({ status: "completed", resultText: "FINAL" });
  await until(async () => (await f.status()) === "completed");
  await until(() => f.claims().every(c => c.phase === "closed"));
  expect(f.claims()).toEqual([{ generation: 1, phase: "closed" }, { generation: 2, phase: "closed" }]);
  expect(f.knowledge).toEqual({ prepared: 1, closed: 1 });
  expect(f.calls.release).toEqual(["ref-1"]);
  expect(f.calls.cancelParked).toEqual([]);
  expect((await f.service.task(f.user, f.id)).result?.text).toBe("FINAL");
});

test("two question rounds in a row: each park closes its slot, each reply continues the same run", async () => {
  const f = await fixture({ rounds: 3, knowledge: true });
  await f.park(1);
  await f.service.replyChannelTask(f.user, f.id, "Answer 1");
  await until(() => f.calls.dispatch.length === 2);
  await until(() => f.claims().length === 2 && f.claims()[1]!.phase === "bound");
  await f.park(2);
  await until(() => f.claims()[1]?.phase === "closed");
  expect(f.calls.release).toEqual(["ref-1", "ref-1"]);
  await f.service.replyChannelTask(f.user, f.id, "Answer 2");
  await until(() => f.calls.dispatch.length === 3);
  expect(f.calls.dispatch.slice(1).map(d => d.continuation?.runRef)).toEqual(["ref-1", "ref-1"]);
  expect((f.calls.dispatch[2]!.input as { correlationId: string }).correlationId).toEndWith(":reply:2");
  await until(() => f.claims().length === 3 && f.claims()[2]!.phase === "bound");
  expect(f.knowledge).toEqual({ prepared: 1, closed: 0 });
  f.done[2]!.resolve({ status: "completed", resultText: "FINAL" });
  await until(async () => (await f.status()) === "completed");
  await until(() => f.claims().every(c => c.phase === "closed"));
  expect(f.claims().map(c => c.generation)).toEqual([1, 2, 3]);
  expect(f.knowledge).toEqual({ prepared: 1, closed: 1 });
});

test("cancel while parked: the Runtime run is cancelled by its id, the task ends cancelled, no slot is left open, scopes close once", async () => {
  const f = await fixture({ rounds: 1, knowledge: true });
  await f.park(1);
  await f.service.cancelTask(f.user, f.id);
  expect(f.calls.cancelParked).toEqual(["rt-1"]);
  expect(f.calls.cancel).toEqual([]);
  await until(async () => (await f.status()) === "cancelled");
  expect(f.claims()).toEqual([{ generation: 1, phase: "closed" }]);
  expect(f.knowledge).toEqual({ prepared: 1, closed: 1 });
  expect(f.service.runEventLog.finalStatus(f.id)).toBe("cancelled");
});

test("cancel is not blocked by an executor that cannot confirm it: the task still ends", async () => {
  const f = await fixture({ rounds: 1 });
  await f.park(1);
  (f.serviceOptions.execution.executor.link() as PersonalExecutorLink & { cancelParkedRun: (id: string) => Promise<void> }).cancelParkedRun = async () => { throw new Error("executor_disconnected"); };
  await f.service.cancelTask(f.user, f.id);
  await until(async () => (await f.status()) === "cancelled");
  expect(f.claims()).toEqual([{ generation: 1, phase: "closed" }]);
});

test("link loss while parked does not end the task; a reply while the link is down is refused and keeps it parked; after reconnect it continues", async () => {
  const f = await fixture({ rounds: 2 });
  await f.park(1);
  f.state.live = false;
  // The link server reports every run it knew when the session dies; the closed round has none left to report.
  const callbacks = f.service.executorCallbacks();
  expect(callbacks).not.toBeNull();
  callbacks?.onRunDropped?.("ref-1");
  await Bun.sleep(20);
  expect(await f.status()).toBe("waiting_for_input");
  await expect(f.service.replyChannelTask(f.user, f.id, "too early")).rejects.toMatchObject({ code: "UNAVAILABLE" });
  expect(await f.status()).toBe("waiting_for_input");
  expect(f.claims()).toEqual([{ generation: 1, phase: "closed" }]);
  f.state.live = true;
  await f.service.replyChannelTask(f.user, f.id, "Answer");
  await until(() => f.calls.dispatch.length === 2);
  f.done[1]!.resolve({ status: "completed", resultText: "FINAL" });
  await until(async () => (await f.status()) === "completed");
});

test("a refused continuation ends the task failed with a stable reason, never a new run, and the parked run is cancelled by id", async () => {
  const f = await fixture({ rounds: 1 });
  await f.park(1);
  f.state.refuseContinuation = "executor_run_failed";
  const reply = await f.service.replyChannelTask(f.user, f.id, "Answer");
  expect(reply.status === "running" || reply.status === "failed").toBe(true);
  await until(() => f.service.runEventLog.terminal(f.id) !== null);
  expect(await f.status()).toBe("failed");
  expect(f.calls.dispatch).toHaveLength(2);
  expect(f.calls.dispatch[1]!.continuation).toBeDefined();
  expect(f.calls.cancelParked).toEqual(["rt-1"]);
  const terminal = f.service.runEventLog.readPage(f.id, 0, 100).events.map(e => e.event).at(-1);
  expect(terminal).toEqual({ kind: "terminal", code: "failed", reasonCode: "park_continuation_lost" });
});

test("an executor without park support keeps today's shape: one dispatch, slot stays bound while waiting, reply resumes", async () => {
  const f = await fixture({ park: false, rounds: 2 });
  await until(() => f.claims().some(c => c.phase === "bound"));
  await f.park(1);
  expect(f.claims()).toEqual([{ generation: 1, phase: "bound" }]);
  expect(f.calls.release).toEqual([]);
  await f.service.replyChannelTask(f.user, f.id, "Answer");
  await until(() => f.calls.resume === 1);
  expect(f.calls.dispatch).toHaveLength(1);
  f.done[1]!.resolve({ status: "completed", resultText: "FINAL" });
  await until(async () => (await f.status()) === "completed");
  expect(f.calls.dispatch).toHaveLength(1);
});

test("run events across a park: the continuation does not re-show earlier body text, and question, reply and final keep their order", async () => {
  const f = await fixture({ rounds: 2 });
  await f.send({ runRound: 1, batchSeq: 1, events: [{ kind: "body.delta", outputId: "o1", delta: "FIRST-TURN" }] });
  await f.park(1);
  await f.service.replyChannelTask(f.user, f.id, "Answer");
  await until(() => f.calls.dispatch.length === 2);
  // The Runtime replays the earlier turn on a continuation (same output id), then produces a new one.
  await f.send({ runRound: 2, batchSeq: 1, events: [{ kind: "body.delta", outputId: "o1", delta: "FIRST-TURN" }, { kind: "body.delta", outputId: "o2", delta: "SECOND-TURN" }] });
  f.done[1]!.resolve({ status: "completed", resultText: "FINAL" });
  await until(async () => (await f.status()) === "completed");
  const events = f.service.runEventLog.readPage(f.id, 0, 100).events.map(e => e.event);
  expect(events.filter(e => e.kind === "body.delta").map(e => e.delta)).toEqual(["FIRST-TURN", "SECOND-TURN"]);
  const order = events.map(e => e.kind).filter(kind => kind === "question" || kind === "terminal" || kind === "body.delta");
  expect(order).toEqual(["body.delta", "question", "body.delta", "terminal"]);
});

test("stopping the service leaves a parked, closed-round task non-final; a new process reports it as waiting (C1b)", async () => {
  const f = await fixture({ rounds: 1 });
  await f.park(1);
  await f.service.shutdown();
  expect(f.service.runEventLog.terminal(f.id)).toBeNull();
  expect(f.claims()).toEqual([{ generation: 1, phase: "closed" }]);
  f.service.close();
  const reopened = new PersonalToolsService(f.serviceOptions as never);
  cleanup.push(() => reopened.close());
  // C1b: the new process has no tracker, no final event and a closed slot, but the park record says the task waits for its owner.
  // Nothing was cancelled and nothing was finalized.
  const view = await reopened.task(f.user, f.id);
  expect(view.status).toBe("waiting_for_input");
  expect(view.question).toBe("Question 1?");
  expect(reopened.runEventLog.terminal(f.id)).toBeNull();
  expect(f.calls.cancel).toEqual([]);
  expect(f.calls.cancelParked).toEqual([]);
});

test("legacy contrast: a parked task whose record stays in the executor still fails with its link (today's behaviour)", async () => {
  const f = await fixture({ park: false, rounds: 1 });
  await f.park(1);
  f.service.executorCallbacks()!.onRunDropped!("ref-1");
  await until(() => f.service.runEventLog.terminal(f.id) !== null);
  expect(f.service.runEventLog.readPage(f.id, 0, 100).events.map(e => e.event).at(-1)).toEqual({ kind: "terminal", code: "failed", reasonCode: "executor_disconnected" });
});

test("a channel follow-up to a closed-round parked task is classified by Runtime run id; a steer is told to retry", async () => {
  const f = await fixture({ rounds: 1 });
  await f.park(1);
  const followup = { id: "fu-1", text: "also check X" };
  const receipt = await f.service.classifyPausedChannelFollowup(f.user, f.id, followup);
  expect(receipt).toMatchObject({ status: "accepted", followupId: "fu-1" });
  expect(f.calls.classified).toEqual(["rt-1"]);
  expect(await f.service.steerChannelTask(f.user, f.id, { id: "fu-2", text: "steer" })).toEqual({ status: "retry", followupId: "fu-2" });
});

test("an open process intent at park time keeps the legacy shape: no release, slot bound, the reply resumes through run.resume", async () => {
  const f = await fixture({ rounds: 2 });
  await until(() => f.claims().some(c => c.phase === "bound"));
  // A provider process of this request that has not closed (the store refuses to close a round while one is open).
  const db = new Database(join(f.root, "control/personal-tools.sqlite"));
  try {
    db.exec("PRAGMA foreign_keys=OFF");
    db.exec("DROP TRIGGER IF EXISTS personal_consumer_intent_insert");
    db.query("INSERT INTO personal_process_intents(nonce,ticket,request_id,operation_id,snapshot_json,phase,armed_at,consumer_request_id) VALUES(?,?,NULL,NULL,?,'armed',?,?)")
      .run(randomUUID(), randomUUID(), "{}", Date.now(), f.id);
  } finally { db.close(); }
  await f.park(1);
  expect(f.calls.release).toEqual([]);
  expect(f.claims()).toEqual([{ generation: 1, phase: "bound" }]);
  await f.service.replyChannelTask(f.user, f.id, "Answer");
  await until(() => f.calls.resume === 1);
  expect(f.calls.dispatch).toHaveLength(1);
  f.done[1]!.resolve({ status: "completed", resultText: "FINAL" });
  await until(async () => (await f.status()) === "completed");
});

// Production wiring: console-server's adapter must forward the optional park members, or parkMode is always "legacy".
test("through the console-server adapter a parked question closes the slot and writes a park record", async () => {
  const f = await fixture({ rounds: 1, production: true });
  await until(() => f.claims().some(c => c.phase === "bound"));
  await f.park(1);
  expect(f.claims()).toEqual([{ generation: 1, phase: "closed" }]);
  expect(f.calls.release).toEqual(["ref-1"]);
  const db = new Database(join(f.root, "control/personal-tools.sqlite"), { readonly: true });
  try { expect(db.query("SELECT request_id FROM personal_task_parks WHERE request_id=?").all(f.id)).toHaveLength(1); } finally { db.close(); }
});

test("personalDispatchLink exposes exactly the members the source link provides, for every PersonalExecutorLink key", async () => {
  const { PERSONAL_EXECUTOR_LINK_KEYS } = await import("../src/accounts/personal-tools/service.ts");
  const full = Object.fromEntries(PERSONAL_EXECUTOR_LINK_KEYS.map(k => [k, () => k]));
  const adapted = personalDispatchLink(full as never) as unknown as Record<string, unknown>;
  for (const key of PERSONAL_EXECUTOR_LINK_KEYS) expect(typeof adapted[key]).toBe("function");
  const { parkSupport: _a, releaseParkedRun: _b, ...partial } = full;
  const adaptedPartial = personalDispatchLink(partial as never) as unknown as Record<string, unknown>;
  expect(adaptedPartial.parkSupport).toBeUndefined();
  expect(adaptedPartial.releaseParkedRun).toBeUndefined();
  expect(typeof adaptedPartial.steerRun).toBe("function");
});

test("a link without park support traces one legacy-fallback note", async () => {
  const f = await fixture({ rounds: 1, park: false });
  await f.park(1);
  const trace = await f.service.trace(f.user, f.id, { after: 0, limit: 200 });
  const notes = JSON.stringify(trace).match(/park\.legacy_fallback/g) ?? [];
  expect(notes).toHaveLength(1);
});

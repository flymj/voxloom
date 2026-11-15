// C1b/C1d/C3: a parked task survives a Console restart (durable park record), a parked question expires, and a run that was
// executing at restart is settled as interrupted (uncertain), not as an ordinary failure. Same park-capable fake link as the C1.2 suite.
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { DETACHED_PATH_MARKER } from "../src/accounts/personal-tools/collaboration-store.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { PARK_TTL_MS, freezeContinuationInput, parkExpiry, thawContinuationInput } from "../src/accounts/personal-tools/park-store.ts";
import { failureText } from "../src/accounts/personal-tools/channel-messages.ts";

import { writeProvisionsRoot } from "../src/config/provisions.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
async function until(check: () => boolean | Promise<boolean>, what = "fixture did not settle"): Promise<void> {
  for (let i = 0; i < 300; i++) { if (await check()) return; await Bun.sleep(5); }
  throw new Error(what);
}
type Done = { status: string; resultText: string; waitingStatus?: string };
type Dispatch = Parameters<PersonalExecutorLink["dispatchRun"]>[0];

async function fixture(options: { park?: boolean; rounds: number; knowledge?: boolean; calls?: boolean }) {
  const flags = { enabled: true, agentEnabled: true };
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-park-round-")));
  cleanup.push(() => removeBuiltinFixture(root));
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [{ providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:9", apiKey: "synthetic-only", apiFormat: "openai", models: ["model"], sharedModels: ["model"] }] });
  const done = Array.from({ length: options.rounds }, () => Promise.withResolvers<Done>());
  const calls = { dispatch: [] as Dispatch[], resume: 0, release: [] as string[], cancel: [] as string[], cancelParked: [] as string[], classified: [] as string[] };
  const state = { live: true, refuseContinuation: null as string | null, awaiting: 0, cancelParkedError: null as string | null };
  const knowledge = { prepared: 0, closed: 0 };
  let sentEvents: NonNullable<Dispatch["events"]> | undefined;
  let projected = "completed";
  const link: PersonalExecutorLink = {
    isLive: () => state.live,
    ...(options.park === false ? {} : {
      parkSupport: () => true,
      releaseParkedRun: async (ref: string) => { calls.release.push(ref); },
      cancelParkedRun: async (runtimeRunId: string) => { calls.cancelParked.push(runtimeRunId); if (state.cancelParkedError !== null) throw new Error(state.cancelParkedError); },
      classifyParkedFollowup: async (runtimeRunId: string, followup: { id: string }) => { calls.classified.push(runtimeRunId); return { status: "accepted" as const, followupId: followup.id, route: { followup_id: followup.id, kind: "steer" as const, steer_text: "x" } }; },
    }),
    dispatchRun: async (p) => {
      calls.dispatch.push(p); sentEvents = p.events;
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
    platformRoot: root, isUserEnabled: () => flags.enabled,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }) as never,
    ...(options.calls ? { agentCalls: { callableAgents: () => [] } } : {}),
    execution: {
      paths: resolvePaths(root, {}), executor: { link: () => link, boundaryVerified: () => true },
      loadAgent: () => ({ agentId: "agent-1", revision: 1, enabled: flags.agentEnabled, kind: "local", workspaceDirectories: [], instructions: "Be brief.", skills: [], modelId: "fixture.model", limits: {}, knowloomKbs: options.knowledge ? ["kb-1"] : [] }) as never,
      ...(options.knowledge ? { knowledge: async () => { knowledge.prepared++; return { grant: { serverId: "kb-server", url: "http://127.0.0.1:9", token: "t", kbIds: ["kb-1"] }, close: async () => { knowledge.closed++; } }; } } : {}),
    },
  };
  let service = new PersonalToolsService(serviceOptions as never);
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
  const park = async (round: number, question = `Question ${round}?`, choices?: string[]) => {
    done[round - 1]!.resolve({ status: "waiting", waitingStatus: "waiting_user", resultText: question, ...(choices === undefined ? {} : { questionInteraction: { choices } }) } as Done);
    await until(async () => (await status()) === "waiting_for_input");
  };
  /** Stops the process the way a crash does (no graceful finish of tracked tasks) or the way a graceful stop does, then starts a new one on the same root. */
  const restart = async (graceful = true) => {
    if (graceful) await service.shutdown();
    service.close();
    service = new PersonalToolsService(serviceOptions as never);
    cleanup.push(() => service.close());
    return service;
  };
  const parkRows = () => {
    const db = new Database(join(root, "control/personal-tools.sqlite"), { readonly: true });
    try { return db.query("SELECT * FROM personal_task_parks WHERE request_id=?").all(id) as Array<Record<string, unknown>>; }
    finally { db.close(); }
  };
  const view = () => service.task(user, id);
  const events = () => service.runEventLog.readPage(id, 0, 1000).events.map(entry => entry.event);
  return { root, get service() { return service; }, restart, flags, serviceOptions, user, id, done, calls, state, knowledge, claims, status, park, parkRows, view, events, send: (batch: Parameters<NonNullable<typeof sentEvents>>[0]) => sentEvents!(batch) };
}

const tokenOf = (f: Awaited<ReturnType<typeof fixture>>): string => {
  const question = f.events().findLast(event => event.kind === "question");
  return (question as { interaction: { token: string } }).interaction.token;
};

// (a)
test("park -> record; restart -> the task is waiting with the same question and choices, slot closed, nothing sent to the link", async () => {
  const f = await fixture({ rounds: 2 });
  await f.park(1, "Which project?", ["Project X", "Project Y"]);
  const rows = f.parkRows();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ request_id: f.id, user_id: f.user, runtime_run_id: "rt-1", run_ref: "ref-1", slot_generation: 1, question: "Which project?", scope_held: 0, run_round: 1, replies: 0 });
  expect(JSON.parse(rows[0]!.choices_json as string)).toEqual(["Project X", "Project Y"]);
  expect(rows[0]!.token).toBe(tokenOf(f));
  expect(rows[0]!.expires_at as number - (rows[0]!.parked_at as number)).toBe(PARK_TTL_MS);
  const before = { dispatch: f.calls.dispatch.length, release: f.calls.release.length };
  await f.restart();
  const view = await f.view();
  expect(view.status).toBe("waiting_for_input");
  expect(view.question).toBe("Which project?");
  expect(view.outcomeKind).toBe("needs_decision");
  expect(f.claims()).toEqual([{ generation: 1, phase: "closed" }]);
  expect({ dispatch: f.calls.dispatch.length, release: f.calls.release.length }).toEqual(before);
  expect(f.calls.cancel).toEqual([]);
  expect(f.calls.cancelParked).toEqual([]);
  // The question the channel shows comes from the same status read.
  expect(await f.service.channelTaskOutcome(f.user, f.id)).toMatchObject({ status: "waiting_for_input", question: "Which project?" });
  expect(f.service.hasParkedTask(f.id)).toBe(true);
});

// (b)
test("restart -> reply: one continuation with the original run reference, base id and frozen input; generation 2; same run; next round; no duplicated output; done, record gone", async () => {
  const f = await fixture({ rounds: 2 });
  await f.send({ runRound: 1, batchSeq: 1, events: [{ kind: "body.delta", outputId: "o1", delta: "FIRST-TURN" }] });
  await f.park(1);
  const first = f.calls.dispatch[0]!;
  const base = String((first.input as { correlationId: string }).correlationId);
  await f.restart();
  await f.service.replyChannelTask(f.user, f.id, "Answer 1");
  await until(() => f.calls.dispatch.length === 2);
  const second = f.calls.dispatch[1]!;
  expect(second.continuation).toEqual({ baseCorrelationId: base, runRef: "ref-1", instructionRevision: 1 });
  const input = second.input as Record<string, unknown>;
  expect(input.correlationId).toBe(`${base}:reply:1`);
  expect(input.message).toBe("Answer 1");
  expect(input.allowQuestionReply).toBe(true);
  expect(input.instructionRevision).toBe(1);
  expect(input.sessionScopeId).toBe((first.input as Record<string, unknown>).sessionScopeId);
  expect(input.requestedCapabilities).toEqual((first.input as Record<string, unknown>).requestedCapabilities);
  // Frozen subset only: none of the first run's instruction text, no attachments, no knowledge.
  expect(JSON.stringify(input.instructions)).not.toContain("Be brief.");
  expect(input.attachments).toBeUndefined();
  expect(second.knowledge).toBeUndefined();
  expect(second.mcp).toBeUndefined();
  expect(second.session).toBeUndefined();
  expect(f.parkRows()).toHaveLength(0);
  await until(() => f.claims().length === 2 && f.claims()[1]!.phase === "bound");
  expect(f.claims()).toEqual([{ generation: 1, phase: "closed" }, { generation: 2, phase: "bound" }]);
  expect(await f.status()).toBe("running");
  // The Runtime replays the earlier turn on a continuation; the restored round counter and shown output ids keep it out of the log.
  await f.send({ runRound: 2, batchSeq: 1, events: [{ kind: "body.delta", outputId: "o1", delta: "FIRST-TURN" }, { kind: "body.delta", outputId: "o2", delta: "SECOND-TURN" }] });
  f.done[1]!.resolve({ status: "completed", resultText: "FINAL" });
  await until(async () => (await f.status()) === "completed");
  await until(() => f.claims().every(c => c.phase === "closed"));
  expect(f.events().filter(event => event.kind === "body.delta").map(event => (event as { delta: string }).delta)).toEqual(["FIRST-TURN", "SECOND-TURN"]);
  expect((await f.view()).result?.text).toBe("FINAL");
  expect(f.parkRows()).toHaveLength(0);
  expect(f.calls.release).toEqual(["ref-1"]);
  expect(f.calls.cancelParked).toEqual([]);
});

// (c)
test("restart -> a click with the recorded token works; a wrong token conflicts; a second reply conflicts", async () => {
  const f = await fixture({ rounds: 2 });
  await f.park(1, "Which project?", ["Project X", "Project Y"]);
  const token = tokenOf(f);
  await f.restart();
  await expect(f.service.replyQuestionChoice(f.user, f.id, randomUUID(), 0)).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(f.service.replyQuestionChoice(f.user, f.id, token, 5)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(f.calls.dispatch).toHaveLength(1);
  await f.service.replyQuestionChoice(f.user, f.id, token, 1);
  await until(() => f.calls.dispatch.length === 2);
  expect((f.calls.dispatch[1]!.input as { message: string }).message).toBe("Project Y");
  await expect(f.service.replyQuestionChoice(f.user, f.id, token, 1)).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(f.service.replyChannelTask(f.user, f.id, "again")).rejects.toMatchObject({ code: "CONFLICT" });
  expect(f.calls.dispatch).toHaveLength(2);
  f.done[1]!.resolve({ status: "completed", resultText: "FINAL" });
  await until(async () => (await f.status()) === "completed");
});

// (c2) a second restart between the park and the answer, and a park after the rehydrated round
test("a rehydrated task can park again and survive a second restart", async () => {
  const f = await fixture({ rounds: 3 });
  await f.park(1);
  await f.restart();
  await f.service.replyChannelTask(f.user, f.id, "Answer 1");
  await until(() => f.calls.dispatch.length === 2);
  await until(() => f.claims().length === 2 && f.claims()[1]!.phase === "bound");
  await f.park(2, "Second question?");
  await until(() => f.claims()[1]?.phase === "closed");
  expect(f.parkRows()).toHaveLength(1);
  expect(f.parkRows()[0]).toMatchObject({ question: "Second question?", replies: 1, run_round: 2, slot_generation: 2 });
  await f.restart();
  expect((await f.view()).question).toBe("Second question?");
  await f.service.replyChannelTask(f.user, f.id, "Answer 2");
  await until(() => f.calls.dispatch.length === 3);
  expect((f.calls.dispatch[2]!.input as { correlationId: string }).correlationId).toEndWith(":reply:2");
  expect(f.calls.dispatch[2]!.continuation).toMatchObject({ runRef: "ref-1" });
  f.done[2]!.resolve({ status: "completed", resultText: "FINAL" });
  await until(async () => (await f.status()) === "completed");
});

// (d)
test("restart -> cancel: the Runtime run is cancelled by its id, the task ends cancelled, the record is gone", async () => {
  const f = await fixture({ rounds: 1 });
  await f.park(1);
  await f.restart();
  await f.service.cancelTask(f.user, f.id);
  expect(f.calls.cancelParked).toEqual(["rt-1"]);
  expect(f.calls.cancel).toEqual([]);
  await until(async () => (await f.status()) === "cancelled");
  expect(f.parkRows()).toHaveLength(0);
  expect(f.service.runEventLog.finalStatus(f.id)).toBe("cancelled");
  expect(f.claims()).toEqual([{ generation: 1, phase: "closed" }]);
  expect(f.service.hasParkedTask(f.id)).toBe(false);
});

// (e)
test("a park that held a knowledge scope: the same-process reply works; after a restart the reply ends the task park_scope_lost and cancels by id", async () => {
  const same = await fixture({ rounds: 2, knowledge: true });
  await same.park(1);
  expect(same.parkRows()[0]).toMatchObject({ scope_held: 1 });
  await same.service.replyChannelTask(same.user, same.id, "Answer");
  await until(() => same.calls.dispatch.length === 2);
  expect(same.knowledge.prepared).toBe(1);
  same.done[1]!.resolve({ status: "completed", resultText: "FINAL" });
  await until(async () => (await same.status()) === "completed");

  const f = await fixture({ rounds: 2, knowledge: true });
  await f.park(1, "Which KB?", ["A"]);
  await f.restart();
  expect((await f.view()).status).toBe("waiting_for_input");
  const view = await f.service.replyChannelTask(f.user, f.id, "Answer");
  expect(view.status).toBe("failed");
  expect(f.calls.dispatch).toHaveLength(1);
  expect(f.calls.cancelParked).toEqual(["rt-1"]);
  const terminal = f.events().at(-1);
  expect(terminal).toEqual({ kind: "terminal", code: "failed", reasonCode: "park_scope_lost" });
  expect(f.parkRows()).toHaveLength(0);
  expect((await f.service.channelTaskOutcome(f.user, f.id)).reason).toBe("park_scope_lost");
  expect(f.claims()).toEqual([{ generation: 1, phase: "closed" }]);
  // A second reply finds nothing to answer.
  await expect(f.service.replyChannelTask(f.user, f.id, "again")).rejects.toMatchObject({ code: "CONFLICT" });
});

// (f)
test("expiry: the sweep ends the task question_expired, cancels by id, removes the record; it respects the expiry moment", async () => {
  const f = await fixture({ rounds: 1 });
  await f.park(1);
  const parkedAt = f.parkRows()[0]!.parked_at as number;
  expect(await f.service.sweepParks(parkedAt + PARK_TTL_MS - 1000)).toBe(0);
  expect((await f.view()).status).toBe("waiting_for_input");
  await f.restart();
  expect(await f.service.sweepParks(parkedAt + PARK_TTL_MS - 1000)).toBe(0);
  expect(await f.service.sweepParks(parkedAt + PARK_TTL_MS + 1000)).toBe(1);
  expect(f.calls.cancelParked).toEqual(["rt-1"]);
  expect(f.parkRows()).toHaveLength(0);
  const view = await f.view();
  expect(view.status).toBe("failed");
  expect(view.outcomeKind).toBe("failed");
  expect(f.events().at(-1)).toEqual({ kind: "terminal", code: "failed", reasonCode: "question_expired" });
  expect((await f.service.channelTaskOutcome(f.user, f.id)).reason).toBe("question_expired");
  expect(failureText("question_expired", "abcd1234")).toContain("72 小时内没有收到回复");
  // Idempotent: nothing left to sweep.
  expect(await f.service.sweepParks(parkedAt + PARK_TTL_MS + 5000)).toBe(0);
});

test("expiry in the same process, an executor that cannot confirm the cancel, and a chain deadline shorter than the default", async () => {
  const f = await fixture({ rounds: 1 });
  await f.park(1);
  f.state.cancelParkedError = "executor_run_unknown";
  // A chain cap (a child of an agent_call) shortens the wait: the record's expiry is moved the way parkExpiry computes it.
  const parkedAt = f.parkRows()[0]!.parked_at as number;
  expect(parkExpiry(parkedAt, parkedAt + 60_000)).toBe(parkedAt + 60_000);
  expect(parkExpiry(parkedAt, parkedAt + 10 * PARK_TTL_MS)).toBe(parkedAt + PARK_TTL_MS);
  expect(parkExpiry(parkedAt, null)).toBe(parkedAt + PARK_TTL_MS);
  const db = new Database(join(f.root, "control/personal-tools.sqlite"));
  try { db.query("UPDATE personal_task_parks SET expires_at=?,deadline_cap_at=? WHERE request_id=?").run(parkedAt + 60_000, parkedAt + 60_000, f.id); } finally { db.close(); }
  expect(await f.service.sweepParks(parkedAt + 30_000)).toBe(0);
  expect(await f.service.sweepParks(parkedAt + 61_000)).toBe(1);
  // The executor said run_unknown: the attempt is on the trace, the task still ends and the record goes.
  expect(f.calls.cancelParked).toEqual(["rt-1"]);
  expect(await f.status()).toBe("failed");
  expect(f.parkRows()).toHaveLength(0);
  const steps = (await f.service.trace(f.user, f.id, { after: 0, limit: 500 })).steps.map(step => step.kind);
  expect(steps).toContain("park.cancel_unconfirmed");
});

test("a reply that arrives after the wait is over ends the task as expired and is refused", async () => {
  const f = await fixture({ rounds: 1 });
  await f.park(1);
  await f.restart();
  const db = new Database(join(f.root, "control/personal-tools.sqlite"));
  try { db.query("UPDATE personal_task_parks SET expires_at=? WHERE request_id=?").run(Date.now() - 1, f.id); } finally { db.close(); }
  await expect(f.service.replyChannelTask(f.user, f.id, "too late")).rejects.toMatchObject({ code: "CONFLICT" });
  await until(() => f.service.runEventLog.terminal(f.id) !== null);
  expect(f.events().at(-1)).toEqual({ kind: "terminal", code: "failed", reasonCode: "question_expired" });
  expect(f.calls.dispatch).toHaveLength(1);
});

// (g)
test("revoked or disabled between park and reply: the reply is refused and nothing is dispatched", async () => {
  const f = await fixture({ rounds: 2 });
  await f.park(1);
  await f.restart();
  f.flags.enabled = false;
  await expect(f.service.replyChannelTask(f.user, f.id, "Answer")).rejects.toBeDefined();
  expect(f.calls.dispatch).toHaveLength(1);
  f.flags.enabled = true;
  f.flags.agentEnabled = false;
  await expect(f.service.replyChannelTask(f.user, f.id, "Answer")).rejects.toMatchObject({ code: "CONFLICT" });
  expect(f.calls.dispatch).toHaveLength(1);
  f.flags.agentEnabled = true;
  // The record is untouched by every refusal: the owner can still answer once the authority is back.
  expect(f.parkRows()).toHaveLength(1);
  await f.service.replyChannelTask(f.user, f.id, "Answer");
  await until(() => f.calls.dispatch.length === 2);
  f.done[1]!.resolve({ status: "completed", resultText: "FINAL" });
  await until(async () => (await f.status()) === "completed");
});

test("a revoked (cancelled) task cannot be answered after a restart", async () => {
  const f = await fixture({ rounds: 1 });
  await f.park(1);
  await f.restart();
  await f.service.cancelTask(f.user, f.id);
  await expect(f.service.replyChannelTask(f.user, f.id, "Answer")).rejects.toMatchObject({ code: "CONFLICT" });
  expect(f.calls.dispatch).toHaveLength(1);
});

// (h)
test("a keyless task: a restart of the Console only keeps the park answerable, on the same run reference and the same (keyless) session scope", async () => {
  const f = await fixture({ rounds: 2 });
  await f.park(1);
  expect(f.parkRows()[0]!.session_key).toBeNull();
  await f.restart();
  await f.service.replyChannelTask(f.user, f.id, "Answer");
  await until(() => f.calls.dispatch.length === 2);
  const second = f.calls.dispatch[1]!;
  expect(second.continuation?.runRef).toBe("ref-1");
  expect(second.session).toBeUndefined();
  expect((second.input as { sessionScopeId: string }).sessionScopeId).toBe((f.calls.dispatch[0]!.input as { sessionScopeId: string }).sessionScopeId);
  f.done[1]!.resolve({ status: "completed", resultText: "FINAL" });
  await until(async () => (await f.status()) === "completed");
});

// (reply while the link is not ready)
test("a reply that arrives before the executor link is connected is refused as UNAVAILABLE and keeps the park; it works once the link is up", async () => {
  const f = await fixture({ rounds: 2 });
  await f.park(1, "Which?", ["A"]);
  const token = tokenOf(f);
  await f.restart();
  f.state.live = false;
  await expect(f.service.replyQuestionChoice(f.user, f.id, token, 0)).rejects.toMatchObject({ code: "UNAVAILABLE" });
  expect(f.calls.dispatch).toHaveLength(1);
  expect(f.parkRows()).toHaveLength(1);
  expect((await f.view()).status).toBe("waiting_for_input");
  f.state.live = true;
  await f.service.replyQuestionChoice(f.user, f.id, token, 0);
  await until(() => f.calls.dispatch.length === 2);
  f.done[1]!.resolve({ status: "completed", resultText: "FINAL" });
  await until(async () => (await f.status()) === "completed");
});

// (i)
test("reconcileDetachedCalls after a restart leaves a durably parked child alone and still settles a lost one", async () => {
  const f = await fixture({ rounds: 1, calls: true });
  await f.park(1);
  const side = PersonalControlStore.open(f.root, { isUserEnabled: () => true });
  try {
    const make = (n: number, child: string) => {
      const { record } = side.collaboration().createCall({ userId: f.user, parentRequestId: `parent-${n}`, parentToolCallId: `tool-${n}`, callerOwnerAccountId: f.user, callerAgentId: "lead",
        target: { ownerAccountId: f.user, agentId: "agent-1" }, chainId: `chain-${n}`, depth: 1, path: [DETACHED_PATH_MARKER], deadlineAt: null, now: Date.now() });
      return side.collaboration().bindChild(record.callId, child, Date.now());
    };
    const parkedCall = make(1, f.id);
    const lostCall = make(2, randomUUID());
    await f.restart();
    f.service.reconcileDetachedCalls();
    expect(side.collaboration().get(f.user, parkedCall.callId)!.state).toBe("submitted");
    expect(["failed"]).toContain(side.collaboration().get(f.user, lostCall.callId)!.state);
    expect((await f.view()).status).toBe("waiting_for_input");
    expect(f.parkRows()).toHaveLength(1);
  } finally { side.close(); }
});

// (j) C3
test("C3: a task executing at restart is settled proactively as interrupted, once, uncertain; a parked task is untouched; the lazy path agrees", async () => {
  const running = await fixture({ rounds: 1 });
  await until(() => running.claims().some(c => c.phase === "bound"));
  const parked = await fixture({ rounds: 1 });
  await parked.park(1);
  // A crash, not a graceful stop: the running task is still "bound" in the control store.
  await running.restart(false);
  expect(running.service.runEventLog.terminal(running.id)).toBeNull();
  expect(running.service.settleInterruptedRuns()).toBe(1);
  const terminal = running.events().at(-1);
  expect(terminal).toEqual({ kind: "terminal", code: "failed", reasonCode: "interrupted_by_restart" });
  const view = await running.view();
  expect(view.status).toBe("failed");
  expect(view.outcomeKind).toBe("uncertain");
  const outcome = await running.service.channelTaskOutcome(running.user, running.id);
  expect(outcome).toMatchObject({ status: "failed", reason: "interrupted_by_restart", finishedFinal: "failed" });
  expect(failureText("interrupted_by_restart", "abcd1234")).toContain("部分步骤可能已经生效");
  expect(failureText("interrupted_by_restart", "abcd1234")).toContain("没有自动重做");
  // Fenced, never closed by the new owner; nothing is replayed.
  expect(running.claims()).toEqual([{ generation: 1, phase: "cleanup_pending" }]);
  expect(running.calls.dispatch).toHaveLength(1);
  // Idempotent: a second pass and a lazy read change nothing.
  const events = running.events().length;
  expect(running.service.settleInterruptedRuns()).toBe(0);
  await running.view();
  expect(running.events()).toHaveLength(events);
  // The parked task lives in the other fixture's root: a restart there settles nothing and keeps it waiting.
  await parked.restart();
  expect(parked.service.settleInterruptedRuns()).toBe(0);
  expect((await parked.view()).status).toBe("waiting_for_input");
  expect(parked.service.runEventLog.terminal(parked.id)).toBeNull();
});

test("C3: the pass skips a task that has a live park record even when its slot is open", async () => {
  const f = await fixture({ rounds: 1 });
  await until(() => f.claims().some(c => c.phase === "bound"));
  await f.park(1);
  // Reopen a slot under the record (as a legacy-shape park would have it): the record wins.
  const db = new Database(join(f.root, "control/personal-tools.sqlite"));
  try { db.exec("PRAGMA foreign_keys=OFF"); db.query("UPDATE personal_runtime_slots SET phase='bound' WHERE request_id=?").run(f.id); } finally { db.close(); }
  await f.restart(false);
  expect(f.service.settleInterruptedRuns()).toBe(0);
  expect((await f.view()).status).toBe("waiting_for_input");
});

// (k)
test("the control store gains the park table on a database created before it existed; the pinned schema version does not move", async () => {
  const f = await fixture({ rounds: 1 });
  await f.park(1);
  await f.service.shutdown();
  f.service.close();
  const db = new Database(join(f.root, "control/personal-tools.sqlite"));
  try {
    const version = () => (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    expect(version()).toBe(38);
    db.exec("DROP TABLE personal_task_parks");
    expect(db.query("SELECT name FROM sqlite_master WHERE name='personal_task_parks'").get()).toBeNull();
  } finally { db.close(); }
  const reopened = new PersonalToolsService(f.serviceOptions as never);
  cleanup.push(() => reopened.close());
  // A pre-existing database (no table, no record): reads work and report what the old code reported (nothing to wait for).
  expect((await reopened.task(f.user, f.id)).status).toBe("unknown");
  const check = new Database(join(f.root, "control/personal-tools.sqlite"), { readonly: true });
  try {
    expect(check.query("SELECT name FROM sqlite_master WHERE name='personal_task_parks'").get()).not.toBeNull();
    expect((check.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(38);
  } finally { check.close(); }
});

test("the frozen input holds a whitelist only: no instructions, attachments, knowledge, skills or private-model data", () => {
  const frozen = freezeContinuationInput({
    correlationId: "c", sessionScopeId: "s", workspaceId: "w", instructionRevision: 3, requestedCapabilities: ["read"], modelId: "m", agentId: "a",
    instructions: ["secret memory text"], message: "hello", knowloomKbs: ["kb"], mcpServers: ["srv"], skills: [{ name: "x", digest: "d" }],
    attachments: [{ mediaType: "image/png", dataBase64: "AAAA" }], files: [], hostGrant: { token: "t" }, externalKnowledge: { token: "k" },
  } as never);
  expect(Object.keys(frozen).sort()).toEqual(["agentId", "correlationId", "instructionRevision", "modelId", "requestedCapabilities", "sessionScopeId", "workspaceId"]);
  expect(JSON.stringify(frozen)).not.toContain("secret");
  expect(JSON.stringify(thawContinuationInput(frozen))).not.toContain("secret");
  expect(() => freezeContinuationInput({ ...frozen, instructions: [], message: "", modelId: "x".repeat(20_000) } as never)).toThrow("park_input_oversize");
});

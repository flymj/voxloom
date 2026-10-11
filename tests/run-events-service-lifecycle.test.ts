import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) { if (await check()) return; await Bun.sleep(5); }
  throw new Error("fixture did not settle");
}
async function fixture(rounds = 1) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-event-lifecycle-")));
  cleanup.push(() => removeBuiltinFixture(root));
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [{ providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:9", apiKey: "synthetic-only", apiFormat: "openai", models: ["model"], sharedModels: ["model"] }] });
  const done = Array.from({ length: rounds }, () => Promise.withResolvers<{ status: string; resultText: string; waitingStatus?: string }>());
  let awaiting = 0, dispatched = 0, projected = "completed";
  let events: NonNullable<Parameters<PersonalExecutorLink["dispatchRun"]>[0]["events"]> | undefined;
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async (p) => { events = p.events; dispatched++; return { runRef: "fixture-ref", runtimeRunId: "rt-1", taskId: "tk-1" }; },
    resumeRun: async () => { dispatched++; return { runtimeRunId: "rt-1", taskId: "tk-1" }; },
    runStatus: async () => ({ status: projected }), cancelRun: async () => {},
    awaitRun: async () => { const result = await done[awaiting++]!.promise; projected = result.status; return result; }, releaseRun: () => {},
  };
  const options = {
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search", "dws.todo.self.create"] }) as never,
    execution: { paths: resolvePaths(root, {}), executor: { link: () => link, boundaryVerified: () => true }, loadAgent: () => ({ agentId: "agent-1", revision: 1, enabled: true, kind: "local", capabilityPacks: ["assistant"], instructions: "Be brief.", skills: [], modelId: "fixture.model", limits: {}, knowloomKbs: [] }) as never },
  };
  const service = new PersonalToolsService(options);
  cleanup.push(() => service.close());
  const user = randomUUID();
  const created = await service.createTask(user, { agent: { ownerAccountId: user, agentId: "agent-1", revision: 1 }, input: "Synthetic lifecycle task", idempotencyKey: randomUUID() });
  const id = created.request.requestId;
  await until(() => dispatched === 1);
  return { root, service, user, id, done, options, send: (batch: Parameters<NonNullable<typeof events>>[0]) => events!(batch), rounds: () => dispatched };
}

test("two question replies keep new round batch sequence one and persist one final", async () => {
  const f = await fixture(3);
  const control=PersonalControlStore.open(f.root,{isUserEnabled:()=>true});cleanup.push(()=>control.close());
  const snapshot=control.snapshots().get(f.id);expect(snapshot?.runId).toBe(f.id);
  for (let round = 1; round <= 3; round++) {
    const batch = { runRound: round, batchSeq: 1, events: [{ kind: "body.delta", outputId: `o${round}`, delta: `ROUND-${round}` }] };
    await f.send(batch); await f.send(batch);
    if (round < 3) {
      f.done[round - 1]!.resolve({ status: "waiting", waitingStatus: "waiting_user", resultText: `Question ${round}?` });
      await until(async () => (await f.service.task(f.user, f.id)).status === "waiting_for_input");
      expect(f.service.runEventLog.readPage(f.id, 0, 100).events.filter(e => e.event.kind === "terminal")).toHaveLength(0);
      expect(control.snapshots().get(f.id)).toEqual(snapshot);expect(control.runtimeSlotPhase(f.user,f.id)).not.toBe("cleanup_pending");
      await f.service.replyChannelTask(f.user, f.id, `Answer ${round}`);
      await until(() => f.rounds() === round + 1);
    } else f.done[round - 1]!.resolve({ status: "completed", resultText: "AUTHORITATIVE FINAL" });
  }
  await until(async () => (await f.service.task(f.user, f.id)).status === "completed");
  await until(()=>control.snapshots().get(f.id)===null);
  const events = f.service.runEventLog.readPage(f.id, 0, 100).events.map(e => e.event);
  expect(events.filter(e => e.kind === "body.delta").map(e => e.delta)).toEqual(["ROUND-1", "ROUND-2", "ROUND-3"]);
  expect(events.filter(e => e.kind === "question")).toHaveLength(2);
  expect(events.filter(e => e.kind === "terminal")).toEqual([{ kind: "terminal", code: "completed", resultOutputId: "result" }]);
  expect(f.service.runEventLog.finalBody(f.id)).toBe("AUTHORITATIVE FINAL");
});

test("web task persists authoritative final and completed state across service restart", async () => {
  const f = await fixture();
  await f.send({ runRound: 1, batchSeq: 1, events: [{ kind: "body.commit", outputId: "partial", text: "INTERIM COMMIT" }] });
  f.done[0]!.resolve({ status: "completed", resultText: "Final body including the ending." });
  await until(async () => (await f.service.task(f.user, f.id)).status === "completed");
  expect(new RunEventLog(f.root).finalBody(f.id)).toBe("Final body including the ending.");
  f.service.close();
  const reopened = new PersonalToolsService(f.options); cleanup.push(() => reopened.close());
  const recovered = await reopened.task(f.user, f.id);
  expect(recovered.status).toBe("completed");
  expect(recovered.result?.text).toBe("Final body including the ending.");
  expect(reopened.runEventLog.readPage(f.id, 0, 100).events.at(-1)?.event.kind).toBe("terminal");
});

const technicalContent = [
  "Task: 79eb1b2d-610f-4b7f-9efa-48da930b1bfc",
  "CP.RING_BUFFER_DECODE_MAXIMUM_WORKLOAD",
  "Commit: 0123456789abcdef0123456789abcdef01234567",
  "SHA256: " + "abcdef0123456789".repeat(4),
  "https://example.test/runs/79eb1b2d-610f-4b7f-9efa-48da930b1bfc?model=pre-qwen3.8-max-2026-09-02-multimodal-think-prefill",
  "The token count is 1200; the ticket is ISSUE-123; stream: ws://localhost:8080/events.",
].join("\n");

test("technical content survives streaming, final delivery and persisted replay verbatim", async () => {
  const f = await fixture();
  await f.send({ runRound: 1, batchSeq: 1, events: [
    { kind: "body.delta", outputId: "answer", delta: technicalContent },
    { kind: "body.commit", outputId: "answer", text: technicalContent },
  ] });
  f.done[0]!.resolve({ status: "completed", resultText: technicalContent });
  await until(async () => (await f.service.task(f.user, f.id)).status === "completed");
  expect((await f.service.task(f.user, f.id)).result?.text).toBe(technicalContent);
  expect((await f.service.channelTaskOutcome(f.user, f.id)).resultText).toBe(technicalContent);
  const events = f.service.runEventLog.readPage(f.id, 0, 100).events.map(e => e.event);
  expect(events.filter(e => e.kind === "body.delta").map(e => e.delta).join("")).toBe(technicalContent);
  expect(new RunEventLog(f.root).finalBody(f.id)).toBe(technicalContent);
  f.service.close();
  const reopened = new PersonalToolsService(f.options); cleanup.push(() => reopened.close());
  expect((await reopened.task(f.user, f.id)).result?.text).toBe(technicalContent);
  expect((await reopened.channelTaskOutcome(f.user, f.id)).resultText).toBe(technicalContent);
});

test("questions preserve code symbols and identifiers in the task, channel and event log", async () => {
  const f = await fixture();
  f.done[0]!.resolve({ status: "waiting", waitingStatus: "waiting_user", resultText: `\u0007${technicalContent}\u0085` });
  await until(async () => (await f.service.task(f.user, f.id)).status === "waiting_for_input");
  expect((await f.service.task(f.user, f.id)).question).toBe(technicalContent);
  expect((await f.service.channelTaskOutcome(f.user, f.id)).question).toBe(technicalContent);
  const questions = f.service.runEventLog.readPage(f.id, 0, 100).events.map(e => e.event).filter(e => e.kind === "question");
  expect(questions).toHaveLength(1);
  expect(questions[0]!.text).toBe(technicalContent);
});

test("failed execution has durable terminal without a channel coordinator", async () => {
  const f = await fixture();
  f.done[0]!.resolve({ status: "failed", resultText: "" });
  await until(async () => (await f.service.task(f.user, f.id)).status === "failed");
  expect(f.service.runEventLog.readPage(f.id, 0, 100).events.at(-1)?.event).toEqual({ kind: "terminal", code: "failed", reasonCode: "runtime_failed" });
});

test("executor cannot forge a parent terminal or replace the authoritative final", async () => {
  const f = await fixture();
  f.service.pushRunUserEvents(f.id, { type: "personal_run_user_events", taskId: f.id, runRound: 1, events: [{ kind: "terminal", code: "cancelled" }] });
  await Bun.sleep(0);
  expect(f.service.runEventLog.terminal(f.id)).toBeNull();
  f.done[0]!.resolve({ status: "completed", resultText: "REAL AUTHORITATIVE FINAL" });
  await until(async () => (await f.service.task(f.user, f.id)).status === "completed");
  expect(f.service.runEventLog.finalStatus(f.id)).toBe("completed");
  expect(f.service.runEventLog.finalBody(f.id)).toBe("REAL AUTHORITATIVE FINAL");
});

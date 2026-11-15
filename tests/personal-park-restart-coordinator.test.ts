// C1b at the channel level: a DingTalk direct task parks on a question, the Console restarts (a new service and a new coordinator on the same
// ledger and control store), and the person's DM answer or card click continues the SAME Runtime run. Park-capable fake executor link, real ledger,
// real coordinator, real question-card consumer.
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";

import { ChannelTaskCoordinator, type ChannelTaskCoordinatorPorts } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID, type ChannelSender } from "../src/accounts/personal-tools/channel-ledger.ts";
import { QuestionCardActionQueue } from "../src/dispatch/question-card-actions.ts";
import { createQuestionCardActionConsumer } from "../src/accounts/personal-tools/question-card-consumer.ts";

const U1 = "11111111-1111-4111-8111-111111111111";
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
async function until(check: () => boolean | Promise<boolean>, what = "fixture did not settle", ms = 4000): Promise<void> {
  for (let i = 0; i < ms / 10; i++) { if (await check()) return; await Bun.sleep(10); }
  throw new Error(what);
}
type Done = { status: string; resultText: string; waitingStatus?: string; questionInteraction?: { choices: string[]; questionId: string } };
type Dispatch = Parameters<PersonalExecutorLink["dispatchRun"]>[0];

const AGENT = { agentId: "agent-1", revision: 1, enabled: true, kind: "local", displayName: "Assistant", workspaceDirectories: [], instructions: "Be brief.", skills: [], modelId: "fixture.model", limits: {}, knowloomKbs: [] };

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-park-coord-")));
  cleanup.push(() => removeBuiltinFixture(root));
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [{ providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:9", apiKey: "synthetic-only", apiFormat: "openai", models: ["model"], sharedModels: ["model"] }] });
  const done = [Promise.withResolvers<Done>(), Promise.withResolvers<Done>()];
  const calls = { dispatch: [] as Dispatch[], release: [] as string[], cancelParked: [] as string[] };
  const state = { live: true, awaiting: 0 };
  const link: PersonalExecutorLink = {
    isLive: () => state.live,
    parkSupport: () => true,
    releaseParkedRun: async (ref: string) => { calls.release.push(ref); },
    cancelParkedRun: async (id: string) => { calls.cancelParked.push(id); },
    dispatchRun: async (p) => {
      calls.dispatch.push(p);
      await p.personal?.bind({ runtimeRunId: "rt-1", executionRunId: "tk-1" });
      return { runRef: p.continuation?.runRef ?? `ref-${calls.dispatch.length}`, runtimeRunId: "rt-1", taskId: "tk-1" };
    },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "tk-1" }),
    runStatus: async () => ({ status: "completed" }),
    cancelRun: async () => {},
    awaitRun: async () => await done[state.awaiting++]!.promise,
    releaseRun: () => {},
  };
  const serviceOptions = {
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }) as never,
    execution: { paths: resolvePaths(root, {}), executor: { link: () => link, boundaryVerified: () => true }, loadAgent: () => AGENT as never },
  };
  let service = new PersonalToolsService(serviceOptions as never);
  cleanup.push(() => service.close());
  const ledger = ChannelTaskLedger.open(root); cleanup.push(() => ledger.close());
  const known = new Map<string, string>([[["app", "corpA", "staff", "id1"].join("|"), U1]]);
  const ports = (over: Partial<ChannelTaskCoordinatorPorts> = {}): ChannelTaskCoordinatorPorts => ({
    ledger, tasks: service, replyRetryDelayMs: 20,
    resolveSender: (s: ChannelSender) => { const u = known.get([s.clientId, s.corpId, s.subjectKind, s.subjectId].join("|")); return u === undefined ? null : { userId: u }; },
    admission: () => ({ allowed: true }), loadAgent: () => AGENT as never,
    policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    ...over,
  });
  let n = 0;
  const submit = (text: string) => ledger.submitIntake({
    provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", installationId: "inst", conversationId: "cid", conversationKind: "direct", messageId: `m-${++n}`,
    sender: { clientId: "app", corpId: "corpA", subjectKind: "staff", subjectId: "id1", displayName: "Ada" },
    agentOwnerId: U1, agentId: "agent-1", agentRevision: 1, ingressRobotCode: "robot", text,
  }).intakeId;
  const pump = async (coordinator: ChannelTaskCoordinator, check: () => boolean) => {
    for (let i = 0; i < 300; i += 1) { await coordinator.tick(); if (check()) return; await Bun.sleep(15); }
    throw new Error("timeout");
  };
  const restart = async () => {
    await service.shutdown(); service.close();
    service = new PersonalToolsService(serviceOptions as never);
    cleanup.push(() => service.close());
    return service;
  };
  return { root, get service() { return service; }, ledger, ports, submit, pump, restart, done, calls, state };
}
const fresh = (p: ChannelTaskCoordinatorPorts) => new ChannelTaskCoordinator({ ...p, owner: "t" });

test("restart while a DingTalk task waits for an answer: the DM answer continues the same Runtime run on the same private session", async () => {
  const f = await fixture();
  const first = f.submit("hello");
  const before = fresh(f.ports());
  await f.pump(before, () => f.calls.dispatch.length === 1);
  f.done[0]!.resolve({ status: "waiting", waitingStatus: "waiting_user", resultText: "Which project?" });
  await f.pump(before, () => f.ledger.listDeliveries({ intakeId: first }).some(d => d.dedupeKey === "question:1"));
  const taskId = f.ledger.getIntake(first)!.requestId!;
  const session = (f.calls.dispatch[0] as { session?: { key: string } }).session;
  expect(session?.key).toMatch(/^[0-9a-f]{64}$/);
  // The Console restarts: new service, new coordinator, same stores. The task is read as waiting from the durable record.
  const service = await f.restart();
  const after = fresh(f.ports({ tasks: service }));
  expect((await service.channelTaskOutcome(U1, taskId))).toMatchObject({ status: "waiting_for_input", question: "Which project?" });
  const answer = f.submit("Project X");
  await f.pump(after, () => f.ledger.getIntake(answer)?.state === "settled");
  expect(f.ledger.getIntake(answer)).toMatchObject({ state: "settled", outcome: "reply", userId: U1, requestId: taskId });
  expect(f.calls.dispatch).toHaveLength(2);
  const second = f.calls.dispatch[1]!;
  expect(second.continuation).toMatchObject({ runRef: "ref-1" });
  expect((second.input as { message: string }).message).toBe("Project X");
  // The durable private-session key of the first dispatch is the one the continuation uses.
  expect((second as { session?: { key: string } }).session).toEqual(session);
  f.done[1]!.resolve({ status: "completed", resultText: "FINAL-X" });
  await f.pump(after, () => f.ledger.listDeliveries({ intakeId: first }).some(d => d.kind === "result"));
  expect(f.calls.cancelParked).toEqual([]);
}, 60_000);

test("a DM answer that races the executor link coming back is retried and then delivered", async () => {
  const f = await fixture();
  const first = f.submit("hello");
  const before = fresh(f.ports());
  await f.pump(before, () => f.calls.dispatch.length === 1);
  f.done[0]!.resolve({ status: "waiting", waitingStatus: "waiting_user", resultText: "Which project?" });
  await f.pump(before, () => f.ledger.listDeliveries({ intakeId: first }).some(d => d.dedupeKey === "question:1"));
  const service = await f.restart();
  f.state.live = false;
  setTimeout(() => { f.state.live = true; }, 40);
  const after = fresh(f.ports({ tasks: service }));
  const answer = f.submit("Project X");
  await f.pump(after, () => f.ledger.getIntake(answer)?.state === "settled");
  expect(f.ledger.getIntake(answer)).toMatchObject({ outcome: "reply" });
  expect(f.calls.dispatch).toHaveLength(2);
  f.done[1]!.resolve({ status: "completed", resultText: "FINAL" });
}, 60_000);

test("a card click that arrives before the link is connected stays pending, is retried, and then continues the task", async () => {
  const f = await fixture();
  const first = f.submit("hello");
  const before = fresh(f.ports());
  await f.pump(before, () => f.calls.dispatch.length === 1);
  f.done[0]!.resolve({ status: "waiting", waitingStatus: "waiting_user", resultText: "Which project?", questionInteraction: { choices: ["Project X", "Project Y"], questionId: "q-1" } });
  await f.pump(before, () => f.ledger.listDeliveries({ intakeId: first }).some(d => d.dedupeKey === "question:1"));
  const taskId = f.ledger.getIntake(first)!.requestId!;
  const question = f.service.runEventLog.readPage(taskId, 0, 100).events.map(e => e.event).findLast(e => e.kind === "question") as { interaction: { token: string } };
  const token = question.interaction.token;
  const service = await f.restart();
  f.state.live = false;
  const queue = new QuestionCardActionQueue(f.root); cleanup.push(() => queue.close());
  const intake = { intakeId: "i", provider: "dingtalk", connectionId: "c", conversationId: "cv", installationId: "ins", agentId: "agent-1", sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff" }, ingressRobotCode: "bot", userId: U1, requestId: taskId } as never;
  const ledger = { streamRecord: () => ({ streamId: "i", intakeId: "i", connectionId: "c", conversationId: "cv", createState: "created" }), getIntake: () => intake } as never;
  const registry = { getConnection: () => ({ provider: "dingtalk", enabled: true, clientId: "app", robotCode: "bot" }), getInstallation: () => ({ enabled: true, state: "active", connectionId: "c", conversationId: "cv", agentId: "agent-1" }) } as never;
  queue.enqueue({ connectionId: "c", providerEventId: "evt", streamId: "i", actorId: "staff", receiver: { clientId: "app", robotCode: "bot" }, token, choiceIndex: 1, occurredAt: 1, userId: U1, requestId: taskId, intakeId: "i", answer: "Project Y" });
  const consumer = createQuestionCardActionConsumer({ queue, log: service.runEventLog, ledger, registry, isUserEnabled: () => true, resolveSender: () => ({ userId: U1 }),
    replyChoice: (userId, requestId, tok, index) => service.replyQuestionChoice(userId, requestId, tok, index) });
  cleanup.push(() => consumer.stop());
  // Link down: the click is not rejected for good, the task stays parked and no dispatch happens.
  await consumer.tick();
  expect(queue.listPending()).toHaveLength(1);
  expect(f.calls.dispatch).toHaveLength(1);
  expect((await service.channelTaskOutcome(U1, taskId)).status).toBe("waiting_for_input");
  await consumer.tick();
  expect(queue.listPending()).toHaveLength(1);
  // Link up: the next tick delivers it.
  f.state.live = true;
  await consumer.tick();
  expect(queue.listPending()).toHaveLength(0);
  await until(() => f.calls.dispatch.length === 2);
  expect((f.calls.dispatch[1]!.input as { message: string }).message).toBe("Project Y");
  expect(f.calls.dispatch[1]!.continuation).toMatchObject({ runRef: "ref-1" });
  f.done[1]!.resolve({ status: "completed", resultText: "FINAL" });
}, 60_000);

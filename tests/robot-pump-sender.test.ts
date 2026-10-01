import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/storage/registry.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { OpsAdmin } from "../src/ops/ops-admin.ts";
import { RobotAdmin } from "../src/notify/robot-admin.ts";
import { RobotSubscriptionSender, renderOutboxMessage } from "../src/ops/robot-sender.ts";
import { RobotSubscriptionPump } from "../src/ops/robot-pump.ts";
import { projectOutboxItems, type OutboxItem, type SendOutcome } from "../src/ops/robot-outbox.ts";
import type { RobotSubscription } from "../src/ops/robot-subscription.ts";
import type { DingTalkFetch } from "../src/channels/dingtalk/ipv4-transport.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "vox-robot-pump-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const registry = Registry.open(join(root, "registry.sqlite"));
  cleanups.push(() => registry.close());
  const credentials = CredentialStore.open(join(root, "credentials.json"));
  let time = 1_800_000_000_000;
  const now = () => time;
  const operatorId = "console-owner";
  const admin = new OpsAdmin({ registry, credentials, operatorId, now });
  const robots = new RobotAdmin(registry, credentials, now);
  const agent = registry.createAgent({ displayName: "Ops", modelId: "fixture:model", capabilityPacks: ["exec"] });
  const board = admin.boards.createBoard({ displayName: "Robot board" });
  const slot = admin.boards.bindAgent({ boardId: board.boardId, agentId: agent.agentId, expectedRevision: null });
  const robot = robots.add({ displayName: "Ops robot", securityMode: "keyword", accessToken: "synthetic-token-1", keyword: "ops" });
  const tasks = registry.opsTasks(now);
  const subscriptions = registry.robotSubscriptions();
  const outbox = registry.robotOutbox();
  const admit = (clientRequestId: string) => admin.admit({ boardId: board.boardId, agentId: agent.agentId,
    expectedBindingEpoch: slot.bindingEpoch, expectedAgentRevision: agent.revision, clientRequestId,
    prompt: "Inspect the service without assuming success", targets: [] }).task;
  return { root, registry, credentials, admin, robots, agent, board, slot, robot, tasks, subscriptions, outbox, admit, now, operatorId,
    setNow: (value: number) => { time = value; } };
}
const transportFor = (body: Record<string, unknown>): DingTalkFetch =>
  (async () => new Response(JSON.stringify(body), { status: 200 })) as DingTalkFetch;
const message = { title: "任务状态", body: "任务已进入执行。", state: "running", phaseText: "", targetNames: [], elapsedMs: 1000, resultSummary: null, limitations: [] };
const item = (overrides: Partial<OutboxItem> = {}): OutboxItem => ({ outboxId: "out-1", subscriptionId: "sub-1",
  sourceEventId: "e-1", taskId: "task-1", kind: "lifecycle", status: "pending", message, suppressedCount: 0,
  attemptCount: 0, cursor: 1, nextEligibleAt: 0, createdAt: 1, updatedAt: 1, sentAt: null, lastError: null, ...overrides });
const subscriptionFor = (f: ReturnType<typeof fixture>, robotId: string): RobotSubscription =>
  f.subscriptions.create({ boardId: f.board.boardId, installationId: f.slot.installationId, agentId: f.agent.agentId, robotId });

test("sender maps platform outcomes and never reports an unknown send as delivered", async () => {
  const f = fixture();
  const subscription = subscriptionFor(f, f.robot.robotId);
  const delivered = new RobotSubscriptionSender({ registry: f.registry, credentials: f.credentials, transport: transportFor({ errcode: 0 }), now: f.now });
  expect(await delivered.send(item(), subscription)).toEqual({ kind: "delivered" });

  const unknown = new RobotSubscriptionSender({ registry: f.registry, credentials: f.credentials, now: f.now,
    transport: (async () => { throw new Error("socket hang up after dispatch"); }) as DingTalkFetch });
  expect(await unknown.send(item(), subscription)).toEqual({ kind: "timeout" });

  const rejected = new RobotSubscriptionSender({ registry: f.registry, credentials: f.credentials, now: f.now,
    transport: transportFor({ errcode: 400101, errmsg: "invalid token" }) });
  expect(await rejected.send(item(), subscription)).toMatchObject({ kind: "failed" });
});

test("a security rejection suspends the robot instead of retrying the credential", async () => {
  const f = fixture();
  const subscription = subscriptionFor(f, f.robot.robotId);
  const sender = new RobotSubscriptionSender({ registry: f.registry, credentials: f.credentials, now: f.now,
    transport: transportFor({ errcode: 310000, errmsg: "sign not match" }) });
  expect(await sender.send(item(), subscription)).toMatchObject({ kind: "failed" });
  expect(f.registry.notifyRobots().getRobot(f.robot.robotId)!.health).toBe("suspended");
});

test("sender fails closed on a missing robot", async () => {
  const f = fixture();
  const sender = new RobotSubscriptionSender({ registry: f.registry, credentials: f.credentials, now: f.now });
  expect(await sender.send(item(), subscriptionFor(f, "missing-robot"))).toEqual({ kind: "failed", error: "robot_unavailable" });
});

test("pump projects durable task events once, delivers terminals and never re-broadcasts", async () => {
  const f = fixture();
  const task = f.admit("request-1");
  const sent: string[] = [];
  const sender = { send: async (pushed: OutboxItem): Promise<SendOutcome> => { sent.push(pushed.message.state); return { kind: "delivered" }; } };
  const pump = new RobotSubscriptionPump({ registry: f.registry, subscriptions: f.subscriptions, outbox: f.outbox,
    sender, tasks: f.tasks, operatorId: f.operatorId, now: f.now });
  const subscription = subscriptionFor(f, f.robot.robotId);

  expect(await pump.pumpSubscription(subscription)).toEqual({ projected: 0, delivered: 0 });
  expect(sent).toEqual([]);

  const scope = task.scope;
  const identity = { taskId: task.taskId, scope, source: "runtime", runId: "run-1", sessionId: "session-1" };
  const reserved = f.tasks.reserveDispatch({ taskId: task.taskId, scope, expectedRevision: task.revision, source: "runtime", submissionId: "sub-1" });
  f.tasks.attachRun({ ...identity, expectedRevision: reserved.revision, submissionId: "sub-1" });
  f.tasks.projectRuntimeEvent({ ...identity, kind: "running", eventId: "e-running", eventAt: f.now() });
  const first = await pump.pumpSubscription(subscription);
  expect(first.projected).toBeGreaterThanOrEqual(1);
  expect(sent).toContain("running");

  expect((await pump.pumpSubscription(subscription)).projected).toBe(0);

  f.tasks.projectRuntimeEvent({ ...identity, kind: "terminal", eventId: "e-terminal", eventAt: f.now(),
    status: "unknown_outcome", evidence: [{ scope, kind: "log", id: "log-1" }] });
  const terminal = await pump.pumpSubscription(subscription);
  expect(terminal.projected).toBeGreaterThanOrEqual(1);
  expect(sent.at(-1)).toBe("unknown_outcome");
  expect(sent.filter(state => state === "unknown_outcome")).toHaveLength(1);
});

test("rendered push text stays bounded and carries no credential material", () => {
  // The secret is genuinely present in the projected inputs, so this assertion
  // fails if projection ever stops redacting (a previous version asserted against
  // a token that was never in the fixture and therefore passed vacuously).
  const SECRET = "robot-webhook-secret-9f8e7d6c5b4a";
  const subscription: RobotSubscription = { subscriptionId: "sub-r", boardId: "b", installationId: "i", agentId: "a",
    taskScope: null, robotId: "r", enabled: true,
    eventFilter: { transitions: ["running", "completed"], includeProgress: true },
    rateCapPerMinute: 10, coalesceWindowMs: 0, revision: 1, createdAt: 1, updatedAt: 1 };
  const items = projectOutboxItems({ subscription, now: 10, existingSourceEventIds: new Set(), knownSecrets: [SECRET],
    events: [{ cursor: 1, source: "runtime", eventId: "e-1", kind: "progress", observedAt: 5, eventAt: 5, taskId: "t-1",
      data: { text: `sampling with ${SECRET} exposed` } }],
    taskFacts: { taskId: "t-1", status: "running", prompt: `inspect ${SECRET}`, createdAt: 1,
      explicitTargetIds: [], targetDisplayNames: {}, result: { summary: `done ${SECRET}`, limitations: [`limit ${SECRET}`] } } });
  expect(items).toHaveLength(1);
  const text = renderOutboxMessage(items[0]!.message);
  expect(text).not.toContain(SECRET);
  expect(text).toContain("[REDACTED]");
  const long = renderOutboxMessage({ ...items[0]!.message, body: "x".repeat(9000) });
  expect(long.length).toBeLessThanOrEqual(4200);
  expect(long).toContain("…[truncated]");
});

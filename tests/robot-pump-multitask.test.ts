import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/storage/registry.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { OpsAdmin } from "../src/ops/ops-admin.ts";
import { RobotAdmin } from "../src/notify/robot-admin.ts";
import { RobotSubscriptionPump } from "../src/ops/robot-pump.ts";
import type { OutboxItem, SendOutcome } from "../src/ops/robot-outbox.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "vox-robot-pump-multi-"));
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
  return { registry, credentials, admin, robots, agent, board, slot, robot, tasks, subscriptions, outbox, admit, now, operatorId };
}

/** Task event cursors are per-task counters. A subscription-wide high-water mark would
 * let one advanced task permanently silence every other task's earlier events, so the
 * pump must resume each task from its own cursor. */
test("a second task still publishes after the first task has advanced past its cursors", async () => {
  const f = fixture();
  const first = f.admit("request-first");
  const second = f.admit("request-second");
  const sent: Array<{ state: string; taskId: string }> = [];
  const sender = { send: async (pushed: OutboxItem): Promise<SendOutcome> => { sent.push({ state: pushed.message.state, taskId: pushed.taskId }); return { kind: "delivered" }; } };
  const pump = new RobotSubscriptionPump({ registry: f.registry, subscriptions: f.subscriptions, outbox: f.outbox,
    sender, tasks: f.tasks, operatorId: f.operatorId, now: f.now });
  const subscription = f.subscriptions.create({ boardId: f.board.boardId, installationId: f.slot.installationId,
    agentId: f.agent.agentId, robotId: f.robot.robotId });

  // Advance the first task well past the cursors the second task will ever reach.
  const scopeA = first.scope;
  const identityA = { taskId: first.taskId, scope: scopeA, source: "runtime", runId: "run-a", sessionId: "session-a" };
  const reservedA = f.tasks.reserveDispatch({ taskId: first.taskId, scope: scopeA, expectedRevision: first.revision, source: "runtime", submissionId: "submission-a" });
  f.tasks.attachRun({ ...identityA, expectedRevision: reservedA.revision, submissionId: "submission-a" });
  f.tasks.projectRuntimeEvent({ ...identityA, kind: "running", eventId: "a-running", eventAt: f.now() });
  f.tasks.projectRuntimeEvent({ ...identityA, kind: "progress", eventId: "a-progress", eventAt: f.now(), text: "sampling" });
  f.tasks.projectRuntimeEvent({ ...identityA, kind: "terminal", eventId: "a-terminal", eventAt: f.now(),
    status: "failed", evidence: [{ scope: scopeA, kind: "log", id: "log-a" }],
    error: { code: "remote_execution_exit_nonzero", message: "remote command exited nonzero" } });
  const firstPump = await pump.pumpSubscription(subscription);
  expect(firstPump.projected).toBeGreaterThanOrEqual(3);
  expect(sent.some(entry => entry.taskId === first.taskId)).toBe(true);

  // The second task is only now starting: its cursors are far below the first task's.
  const scopeB = second.scope;
  const identityB = { taskId: second.taskId, scope: scopeB, source: "runtime", runId: "run-b", sessionId: "session-b" };
  const reservedB = f.tasks.reserveDispatch({ taskId: second.taskId, scope: scopeB, expectedRevision: second.revision, source: "runtime", submissionId: "submission-b" });
  f.tasks.attachRun({ ...identityB, expectedRevision: reservedB.revision, submissionId: "submission-b" });
  f.tasks.projectRuntimeEvent({ ...identityB, kind: "running", eventId: "b-running", eventAt: f.now() });

  const secondPump = await pump.pumpSubscription(subscription);
  expect(secondPump.projected).toBeGreaterThanOrEqual(1);
  expect(sent.some(entry => entry.taskId === second.taskId && entry.state === "running")).toBe(true);

  // And the second task is not re-projected on the next tick.
  expect((await pump.pumpSubscription(subscription)).projected).toBe(0);
});

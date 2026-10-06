import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelTaskCoordinator, type ChannelStreamingPorts, type ChannelTaskCoordinatorPorts } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { parseTaskCardVerdict } from "../src/accounts/personal-tools/run-events/e0-verdict.ts";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";
import { chooseDeliveryMode } from "../src/accounts/personal-tools/run-events/mode.ts";
import { ParentEventSink } from "../src/accounts/personal-tools/run-events/parent-sink.ts";
const verdict = parseTaskCardVerdict({ verifiedAt: 1, connectionId: "c", templateId: "t", createIdempotent: true, resumeUpdateByStreamId: true, terminalRetryOk: true, isolatesStaleUpdates: true, maxUpdateChars: 3000, minUpdateIntervalMs: 1000, notes: "" });
test("all conditions required for streaming", () => {
  expect(chooseDeliveryMode({ verdict, connectionTemplateConfigured: true, producerSupported: true })).toBe("streaming");
  expect(chooseDeliveryMode({ verdict: null, connectionTemplateConfigured: true, producerSupported: true })).toBe("legacy");
  expect(chooseDeliveryMode({ verdict, connectionTemplateConfigured: false, producerSupported: true })).toBe("legacy");
  expect(chooseDeliveryMode({ verdict, connectionTemplateConfigured: true, producerSupported: false })).toBe("legacy");
});

const U1 = "11111111-1111-4111-8111-111111111111";
const TASK = "22222222-2222-4222-8222-222222222222";
const TERMINAL_STATUS = new Set(["completed", "failed", "cancelled", "unavailable", "unknown"]);

function fixture(world: { status: () => string; sinkAvailable: () => boolean; drained: () => boolean }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "run-events-mode-")));
  const ledger = ChannelTaskLedger.open(root);
  const log = new RunEventLog(root);
  const steps: { taskId: string; kind: string; detail: Record<string, unknown> }[] = [];
  const sinks = new Map<string, ParentEventSink>();
  const sinkFor = (taskId: string): ParentEventSink => {
    let sink = sinks.get(taskId);
    if (sink === undefined) {
      sink = new ParentEventSink({ log, taskId, userId: U1, isTerminal: () => TERMINAL_STATUS.has(world.status()) });
      sinks.set(taskId, sink);
    }
    return sink;
  };
  const tasks = {
    admitChannelTask: async () => ({ request: { requestId: TASK } }),
    channelTaskOutcome: async () => ({ status: world.status(), reason: null, question: "Which project?", resultText: "DONE", usedPersonalData: false }),
    recordChannelStep: (_userId: string, taskId: string, step: { kind: string; title: string; detail?: Record<string, unknown> }) => {
      steps.push({ taskId, kind: step.kind, detail: step.detail ?? {} });
    },
    replyChannelTask: async () => { throw new Error("unused"); },
    cancelTask: async () => { throw new Error("unused"); },
  } as unknown as ChannelTaskCoordinatorPorts["tasks"];
  const streaming: ChannelStreamingPorts = {
    modeInput: () => ({ verdict, connectionTemplateConfigured: true, producerSupported: true }),
    sink: ({ taskId }) => (world.sinkAvailable() ? sinkFor(taskId) : null),
    readPage: (taskId, after, limit) => log.readPage(taskId, after, limit),
    producerDrained: () => world.drained(),
  };
  const ports: ChannelTaskCoordinatorPorts = {
    ledger, tasks, streaming, owner: "t",
    resolveSender: () => ({ userId: U1 }),
    admission: () => ({ allowed: true }),
    loadAgent: () => ({ enabled: true, kind: "local", capabilityPacks: ["assistant"], revision: 1 }) as never,
    policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: [] }) as never,
  };
  const coordinator = new ChannelTaskCoordinator(ports);
  let n = 0;
  const submit = (text: string) => ledger.submitIntake({
    provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", installationId: "inst",
    conversationId: "cid", conversationKind: "direct", messageId: `m-${++n}`,
    sender: { clientId: "app", corpId: "corpA", subjectKind: "staff", subjectId: "id1", displayName: "Ada" },
    agentOwnerId: U1, agentId: "agent", agentRevision: 1, text,
  }).intakeId;
  const close = () => { ledger.close(); rmSync(root, { recursive: true, force: true }); };
  const queuedSteps = () => steps.filter((s) => s.kind === "channel.delivery_queued");
  return { ledger, log, coordinator, submit, sinkFor, queuedSteps, close };
}

test("coordinator: a missing sink leaves the mode undecided, no stream record and no legacy exit", async () => {
  let available = false;
  let status = "running";
  const f = fixture({ status: () => status, sinkAvailable: () => available, drained: () => true });
  const id = f.submit("hello");
  await f.coordinator.tick();
  expect(f.ledger.streamRecord(id)).toBeNull();
  expect(f.ledger.listDeliveries({ intakeId: id })).toHaveLength(0);
  status = "waiting_for_input";
  await f.coordinator.tick();
  expect(f.ledger.streamRecord(id)).toBeNull();
  expect(f.ledger.listDeliveries({ intakeId: id })).toHaveLength(0);
  available = true;
  await f.coordinator.tick();
  expect(f.ledger.streamRecord(id)).toMatchObject({ mode: "streaming", terminalVersion: null });
  expect(f.ledger.listDeliveries({ intakeId: id })).toHaveLength(0);
  const queued = f.queuedSteps();
  expect(queued).toHaveLength(1);
  expect(queued[0]!.detail).toMatchObject({ kind: "question", mode: "streaming", stream_version: 1, read_seq_from: 1, read_seq_to: 1 });
  expect(f.log.readPage(TASK, 0, 10).events.map((e) => e.event.kind)).toEqual(["question"]);
  f.close();
});

test("coordinator: terminal_before_drain keeps the watch and the terminal lands once on retry", async () => {
  let drained = false;
  const f = fixture({ status: () => "completed", sinkAvailable: () => true, drained: () => drained });
  const id = f.submit("hello");
  await f.coordinator.tick();
  expect(f.ledger.streamRecord(id)).toMatchObject({ mode: "streaming", terminalVersion: null });
  expect(f.log.readPage(TASK, 0, 10).events).toHaveLength(0);
  expect(f.queuedSteps()).toHaveLength(0);
  drained = true;
  await f.coordinator.tick();
  expect(f.ledger.streamRecord(id)).toMatchObject({ mode: "streaming", targetVersion: 1, terminalVersion: 1 });
  const events = f.log.readPage(TASK, 0, 10).events;
  expect(events.filter((e) => e.event.kind === "terminal")).toHaveLength(1);
  const terminal = events[events.length - 1]!;
  const again = await f.sinkFor(TASK).writeTerminal("completed", { producerDrained: true });
  expect(again.readSeq).toBe(terminal.readSeq);
  expect(f.log.readPage(TASK, 0, 10).events).toHaveLength(1);
  await f.coordinator.tick();
  expect(f.ledger.streamRecord(id)).toMatchObject({ targetVersion: 1, terminalVersion: 1 });
  expect(f.queuedSteps()).toHaveLength(1);
  f.close();
});

test("coordinator: published readSeq ranges cover the increments between publishes", async () => {
  let status = "waiting_for_input";
  const f = fixture({ status: () => status, sinkAvailable: () => true, drained: () => true });
  const id = f.submit("hello");
  await f.coordinator.tick();
  await f.sinkFor(TASK).accept({ source: [], events: [{ kind: "stage", code: "tool_batch" }] });
  status = "completed";
  await f.coordinator.tick();
  const queued = f.queuedSteps();
  expect(queued).toHaveLength(2);
  expect(queued[0]!.detail).toMatchObject({ kind: "question", read_seq_from: 1, read_seq_to: 1 });
  expect(queued[1]!.detail).toMatchObject({ kind: "terminal", read_seq_from: 2, read_seq_to: 3 });
  expect(f.log.readPage(TASK, 0, 10).events.map((e) => e.readSeq)).toEqual([1, 2, 3]);
  expect(f.ledger.streamRecord(id)).toMatchObject({ targetVersion: 2, terminalVersion: 2 });
  f.close();
});

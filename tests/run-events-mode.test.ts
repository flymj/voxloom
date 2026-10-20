import { StreamDeliveryPump } from "../src/dispatch/stream-pump.ts";
import { validateQuestionCardAction } from "../src/dispatch/question-card-actions.ts";
import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelTaskCoordinator, type ChannelStreamingPorts, type ChannelTaskCoordinatorPorts } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { parseTaskCardVerdict } from "../src/accounts/personal-tools/run-events/e0-verdict.ts";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";
import { chooseDeliveryMode } from "../src/accounts/personal-tools/run-events/mode.ts";
import type { UserRunEvent } from "../src/accounts/personal-tools/run-events/model.ts";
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

function fixture(world: { status: () => string; sinkAvailable: () => boolean; drained: () => boolean; probePending?: () => boolean; conversationKind?: "direct" | "group" }) {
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
    modeInput: () => {
      if (world.probePending?.()) throw new Error("run_event_support_pending");
      return { verdict, connectionTemplateConfigured: true, producerSupported: true };
    },
    sink: ({ taskId }) => (world.sinkAvailable() ? sinkFor(taskId) : null),
    readPage: (taskId, after, limit) => log.readPage(taskId, after, limit),
    producerDrained: () => world.drained(),
    terminal: taskId => log.terminal(taskId),
  };
  const ports: ChannelTaskCoordinatorPorts = {
    ledger, tasks, streaming, owner: "t",
    resolveSender: () => ({ userId: U1 }),
    admission: () => ({ allowed: true }),
    loadAgent: () => ({ enabled: true, kind: "local", workspaceDirectories: [], revision: 1 }) as never,
    policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: [] }) as never,
  };
  const coordinator = new ChannelTaskCoordinator(ports);
  let n = 0;
  const submit = (text: string) => ledger.submitIntake({
    provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", installationId: "inst",
    conversationId: "cid", conversationKind: world.conversationKind ?? "direct", ingressRobotCode: "bot", messageId: `m-${++n}`,
    sender: { clientId: "app", corpId: "corpA", subjectKind: "staff", subjectId: "id1", displayName: "Ada" },
    agentOwnerId: U1, agentId: "agent", agentRevision: 1, text,
  }).intakeId;
  const close = () => { ledger.close(); rmSync(root, { recursive: true, force: true }); };
  const queuedSteps = () => steps.filter((s) => s.kind === "channel.delivery_queued");
  const restart = () => { sinks.clear(); return new ChannelTaskCoordinator(ports); };
  return { ledger, log, coordinator, submit, sinkFor, queuedSteps, steps, restart, close };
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

test("coordinator keeps capability probe pending until confirmed without a legacy exit", async () => {
  let pending = true;
  const f = fixture({ status: () => "completed", sinkAvailable: () => true, drained: () => true, probePending: () => pending });
  try {
    const id = f.submit("Probe task"); await f.coordinator.tick();
    expect(f.ledger.streamRecord(id)).toBeNull();
    expect(f.ledger.listDeliveries({ intakeId: id })).toEqual([]);
    pending = false; await f.coordinator.tick();
    expect(f.ledger.streamRecord(id)).toMatchObject({ mode: "streaming", terminalVersion: 1 });
    expect(f.ledger.listDeliveries({ intakeId: id })).toEqual([]);
  } finally { f.close(); }
});

test("coordinator can deliver a persisted final beyond ten thousand progress events", async () => {
  const f = fixture({ status: () => "completed", sinkAvailable: () => true, drained: () => true });
  try {
    const id = f.submit("Long event history");
    f.log.appendBatch(TASK, U1, false, Array.from({ length: 10_010 }, (_, n) => ({ source: { taskId: TASK, runRound: 1, sourceSeq: n + 1 }, event: { kind: "body.delta" as const, outputId: "o", delta: "a" } })));
    await f.sinkFor(TASK).writeFinal("completed", { taskStatus: "completed", text: "PERSISTED FULL FINAL" });
    await f.coordinator.tick();
    expect(f.ledger.streamRecord(id)?.terminalVersion).toBe(1);
    expect(f.log.finalBody(TASK)).toBe("PERSISTED FULL FINAL");
    expect(f.log.readPage(TASK, 10_010, 5).events.filter(e => e.event.kind === "terminal")).toHaveLength(1);
  } finally { f.close(); }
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
  expect(events.map((e) => e.event.kind)).toEqual(["body.commit", "terminal"]);
  const terminal = events[events.length - 1]!;
  const again = await f.sinkFor(TASK).writeTerminal("completed", { producerDrained: true });
  expect(again.readSeq).toBe(terminal.readSeq);
  expect(f.log.readPage(TASK, 0, 10).events).toHaveLength(2);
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
  expect(queued[1]!.detail).toMatchObject({ kind: "terminal", read_seq_from: 2, read_seq_to: 4 });
  expect(f.log.readPage(TASK, 0, 10).events.map((e) => e.readSeq)).toEqual([1, 2, 3, 4]);
  expect(f.ledger.streamRecord(id)).toMatchObject({ targetVersion: 2, terminalVersion: 2 });
  f.close();
});

test("coordinator: undecided mode and a vanished sink trace channel.stream_mode_pending every tick", async () => {
  let available = false;
  let status = "running";
  const f = fixture({ status: () => status, sinkAvailable: () => available, drained: () => true });
  f.submit("hello");
  const pending = (reason: string) => f.steps.filter((s) => s.kind === "channel.stream_mode_pending" && s.detail.reason === reason);
  await f.coordinator.tick();
  expect(pending("mode_undecided")).toHaveLength(1);
  expect(pending("mode_undecided")[0]!.detail).toMatchObject({ reason: "mode_undecided", retries: 1 });
  await f.coordinator.tick();
  expect(pending("mode_undecided")).toHaveLength(2);
  expect(pending("mode_undecided")[1]!.detail).toMatchObject({ retries: 2 });
  available = true;
  status = "waiting_for_input";
  await f.coordinator.tick();
  expect(pending("mode_undecided")).toHaveLength(2);
  available = false;
  status = "completed";
  await f.coordinator.tick();
  expect(pending("stream_sink_missing")).toHaveLength(1);
  expect(pending("stream_sink_missing")[0]!.detail).toMatchObject({ reason: "stream_sink_missing", retries: 1 });
  await f.coordinator.tick();
  expect(pending("stream_sink_missing")).toHaveLength(2);
  expect(pending("stream_sink_missing")[1]!.detail).toMatchObject({ retries: 2 });
  f.close();
});

test("coordinator: after a restart the first published range resumes after the last covered readSeq", async () => {
  let status = "waiting_for_input";
  const f = fixture({ status: () => status, sinkAvailable: () => true, drained: () => true });
  const id = f.submit("hello");
  await f.coordinator.tick();
  await f.sinkFor(TASK).accept({ source: [], events: [{ kind: "stage", code: "tool_batch" }] });
  status = "completed";
  const restarted = f.restart();
  await restarted.tick();
  const queued = f.queuedSteps();
  expect(queued).toHaveLength(2);
  expect(queued[0]!.detail).toMatchObject({ kind: "question", read_seq_from: 1, read_seq_to: 1 });
  expect(queued[1]!.detail).toMatchObject({ kind: "terminal", read_seq_from: 2, read_seq_to: 4 });
  expect(f.log.readPage(TASK, 0, 10).events.map((e) => e.readSeq)).toEqual([1, 2, 3, 4]);
  expect(f.ledger.streamRecord(id)).toMatchObject({ targetVersion: 2, terminalVersion: 2 });
  f.close();
});

test("coordinator: a running task publishes when the log grows and the status does not", async () => {
  const f = fixture({ status: () => "running", sinkAvailable: () => true, drained: () => true });
  const id = f.submit("hello");
  await f.coordinator.tick();
  expect(f.ledger.streamRecord(id)?.targetVersion).toBe(1);
  await f.sinkFor(TASK).accept({ source: [{ taskId: TASK, runRound: 1, sourceSeq: 1 }], events: [{ kind: "stage", code: "tool_batch" }] });
  await f.coordinator.tick();
  expect(f.ledger.streamRecord(id)).toMatchObject({ mode: "streaming", targetVersion: 2, terminalVersion: null });
  expect(f.queuedSteps().at(-1)?.detail).toMatchObject({ kind: "body", mode: "streaming", stream_version: 2 });
  await f.coordinator.tick();
  expect(f.ledger.streamRecord(id)?.targetVersion).toBe(2);
  f.close();
});

test("sink: writeTerminal stays idempotent past one page of events, even concurrently", async () => {
  const f = fixture({ status: () => "completed", sinkAvailable: () => true, drained: () => true });
  const sink = f.sinkFor(TASK);
  const events = Array.from({ length: 600 }, (): UserRunEvent => ({ kind: "stage", code: "tool_batch" }));
  await sink.accept({ source: [], events });
  const [first, second] = await Promise.all([
    sink.writeTerminal("completed", { producerDrained: true }),
    sink.writeTerminal("completed", { producerDrained: true }),
  ]);
  expect(first.readSeq).toBe(601);
  expect(second.readSeq).toBe(601);
  const again = await sink.writeTerminal("completed", { producerDrained: true });
  expect(again.readSeq).toBe(601);
  expect(f.log.readPage(TASK, 0, 1000).events.filter((e) => e.event.kind === "terminal")).toHaveLength(1);
  f.close();
});


test.each(["direct", "group"] as const)("coordinator preserves current %s question buttons through pump and callback validation", async conversationKind => {
  let status = "running";
  const f = fixture({ status: () => status, sinkAvailable: () => true, drained: () => true, conversationKind });
  const id = f.submit("schedule reminder");
  let tick = () => {};
  let now = 0;
  const clock = Object.assign(() => now, { subscribe: (listener: () => void) => { tick = listener; return () => {}; } });
  const sent: Array<{questionInteraction?: {token: string; choices: readonly string[]}}> = [];
  const pump = new StreamDeliveryPump({ ledger: f.ledger, now: clock, throttleMs: 0,
    log: { readPage: (_id, after, limit) => f.log.readPage(TASK, after, limit), finalBody: () => null },
    visibility: () => ({ conversationKind, tainted: false, epoch: 1, approvalActive: true, recipientAddressable: true, publicGroupResult: true }),
    send: { capabilities: () => ({ isolatesStaleUpdates: true }) as never,
      startStream: async input => { sent.push(input); return { providerMessageId: "card", mode: "proactive" }; },
      updateStream: async input => { sent.push(input); return { providerMessageId: "card", mode: "proactive" }; },
      sendFinalized: async () => { throw new Error("unexpected fallback"); } },
  });
  try {
    await f.coordinator.tick();
    await f.sinkFor(TASK).writeParentEvent({ kind: "status", code: "running" }, { taskId: TASK, runRound: 1, sourceSeq: 1 });
    const interaction = { token: "b416466a-ae8a-4d80-baa1-262904702ceb", choices: ["确认创建", "取消"] };
    await f.sinkFor(TASK).writeParentEvent({ kind: "question", text: "Which project?", interaction }, { taskId: TASK, runRound: 0, sourceSeq: 0 });
    status = "waiting_for_input";
    await f.coordinator.tick();
    const questions = f.log.readPage(TASK, 0, 100).events.filter(entry => entry.event.kind === "question");
    expect(questions).toHaveLength(1);
    expect(questions[0]!.event).toMatchObject({ interaction });
    pump.start();
    for (let n = 0; n < 4; n++) { now += 1000; tick(); await Bun.sleep(0); }
    expect(sent.at(-1)?.questionInteraction).toEqual(interaction);
    const validated = validateQuestionCardAction({ ledger: f.ledger, log: f.log,
      registry: { getConnection: () => ({ provider: "dingtalk", enabled: true, clientId: "app", robotCode: "bot" }),
        getInstallation: () => ({ enabled: true, state: "active", connectionId: "conn", conversationId: "cid", agentId: "agent" }) } as never,
      event: { connectionId: "conn", providerEventId: "callback", streamId: id, actorId: "id1", token: interaction.token, choiceIndex: 0, occurredAt: 1, receiver: { clientId: "app", robotCode: "bot" } },
    });
    expect(validated?.answer).toBe("确认创建");
  } finally { pump.stop(); f.close(); }
});

test("coordinator does not reuse an old interaction for a later question with the same wording", async () => {
  let status = "running";
  const f = fixture({ status: () => status, sinkAvailable: () => true, drained: () => true, conversationKind: "group" });
  f.submit("schedule reminder");
  try {
    await f.coordinator.tick();
    const sink = f.sinkFor(TASK);
    await sink.writeParentEvent({ kind: "question", text: "Which project?", interaction: { token: "b416466a-ae8a-4d80-baa1-262904702ceb", choices: ["确认"] } }, { taskId: TASK, runRound: 1, sourceSeq: 1 });
    await sink.writeParentEvent({ kind: "status", code: "running" }, { taskId: TASK, runRound: 2, sourceSeq: 2 });
    status = "waiting_for_input";
    await f.coordinator.tick();
    const last = f.log.readPage(TASK, 0, 100).events.findLast(entry => entry.event.kind === "question");
    expect(last?.event).toEqual({ kind: "question", text: "Which project?" });
    expect(last?.source.runRound).toBe(2);
  } finally { f.close(); }
});

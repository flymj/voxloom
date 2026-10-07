import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelTaskCoordinator, type ChannelStreamingPorts, type ChannelTaskCoordinatorPorts } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";
import { ParentEventSink } from "../src/accounts/personal-tools/run-events/parent-sink.ts";
import { createChannelStreamingPorts } from "../src/admin/channel-streaming-ports.ts";
import { DINGTALK_BUILTIN_CODING_CARD_TEMPLATE_ID, type ChannelConnection } from "../src/domain.ts";

const U1 = "11111111-1111-4111-8111-111111111111";
const TERMINAL_STATUS = new Set(["completed", "failed", "cancelled", "unavailable", "unknown"]);
const POSITIVE_VERDICT = { verifiedAt: 1, connectionId: "conn", templateId: DINGTALK_BUILTIN_CODING_CARD_TEMPLATE_ID, createIdempotent: true, resumeUpdateByStreamId: true, terminalRetryOk: true, isolatesStaleUpdates: true, maxUpdateChars: 3000, minUpdateIntervalMs: 1000, notes: "" };
const DINGTALK = { provider: "dingtalk", streamingCardTemplateId: null, codingCardTemplateId: null } as unknown as ChannelConnection;

function fixture(world: { flag: () => boolean; verdictFile: boolean; evidence?: Partial<typeof POSITIVE_VERDICT>; connection: ChannelConnection | null; status: () => string }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "run-events-rollout-flag-")));
  const verdictPath = join(root, "verdict.json");
  if (world.verdictFile) writeFileSync(verdictPath, JSON.stringify({ ...POSITIVE_VERDICT, ...world.evidence }));
  const ledger = ChannelTaskLedger.open(root);
  const log = new RunEventLog(root);
  const sinks = new Map<string, ParentEventSink>();
  const counts = { flagReads: 0, modeInput: 0, sink: 0 };
  const taskIds: string[] = [];
  const base = createChannelStreamingPorts({
    service: {
      runEventLog: log,
      producesRunEvents: true,
      taskEventSink: (taskId) => {
        counts.sink += 1;
        let sink = sinks.get(taskId);
        if (sink === undefined) {
          sink = new ParentEventSink({ log, taskId, userId: U1, isTerminal: () => TERMINAL_STATUS.has(world.status()) });
          sinks.set(taskId, sink);
        }
        return sink;
      },
      taskProducerDrained: () => true,
    },
    getConnection: (connectionId) => (connectionId === "conn" ? world.connection : null),
    verdictPath,
  });
  const streaming: ChannelStreamingPorts = {
    ...base,
    modeInput: (ctx) => {
      counts.modeInput += 1;
      return base.modeInput(ctx);
    },
  };
  const tasks = {
    admitChannelTask: async () => {
      const requestId = `33333333-3333-4333-8333-${String(taskIds.length + 1).padStart(12, "0")}`;
      taskIds.push(requestId);
      return { request: { requestId } };
    },
    channelTaskOutcome: async () => ({ status: world.status(), reason: null, question: "Which project?", resultText: "DONE", usedPersonalData: false }),
    recordChannelStep: () => {},
    replyChannelTask: async () => { throw new Error("unused"); },
    cancelTask: async () => { throw new Error("unused"); },
  } as unknown as ChannelTaskCoordinatorPorts["tasks"];
  const ports: ChannelTaskCoordinatorPorts = {
    ledger,
    tasks,
    streaming,
    personalRunEventStreaming: () => {
      counts.flagReads += 1;
      return world.flag();
    },
    owner: "console",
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
  return { ledger, log, coordinator, submit, counts, taskIds, close };
}

test("production assembly with the flag on wires the streaming ports: the coordinator enters the mode decision and streams", async () => {
  const f = fixture({ flag: () => true, verdictFile: true, connection: DINGTALK, status: () => "waiting_for_input" });
  const id = f.submit("hello");
  await f.coordinator.tick();
  expect(f.counts.flagReads).toBeGreaterThanOrEqual(1);
  expect(f.counts.modeInput).toBeGreaterThanOrEqual(1);
  expect(f.counts.sink).toBeGreaterThanOrEqual(1);
  expect(f.ledger.streamRecord(id)).toMatchObject({ mode: "streaming", terminalVersion: null });
  expect(f.log.readPage(f.taskIds[0]!, 0, 10).events.map((e) => e.event.kind)).toEqual(["question"]);
  expect(f.ledger.listDeliveries({ intakeId: id })).toHaveLength(0);
  f.close();
});

test("production assembly with the flag off short-circuits #modeFor to legacy without touching the streaming ports", async () => {
  const f = fixture({ flag: () => false, verdictFile: true, connection: DINGTALK, status: () => "completed" });
  const id = f.submit("hello");
  await f.coordinator.tick();
  expect(f.counts.flagReads).toBeGreaterThanOrEqual(1);
  expect(f.counts.modeInput).toBe(0);
  expect(f.counts.sink).toBe(0);
  expect(f.ledger.streamRecord(id)).toBeNull();
  expect(f.log.readPage(f.taskIds[0]!, 0, 10).events).toHaveLength(0);
  const deliveries = f.ledger.listDeliveries({ intakeId: id });
  expect(deliveries.length).toBeGreaterThanOrEqual(1);
  expect(deliveries[0]!.kind).toBe("result");
  f.close();
});

test("flag on with the verdict file absent runs the mode decision and settles on legacy", async () => {
  const f = fixture({ flag: () => true, verdictFile: false, connection: DINGTALK, status: () => "completed" });
  const id = f.submit("hello");
  await f.coordinator.tick();
  expect(f.counts.modeInput).toBeGreaterThanOrEqual(1);
  expect(f.ledger.streamRecord(id)).toMatchObject({ mode: "legacy" });
  expect(f.log.readPage(f.taskIds[0]!, 0, 10).events).toHaveLength(0);
  expect(f.ledger.listDeliveries({ intakeId: id }).length).toBeGreaterThanOrEqual(1);
  f.close();
});

test.each([
  { evidence: { connectionId: "another-connection" }, connection: DINGTALK },
  { evidence: { templateId: "another-template" }, connection: DINGTALK },
  { evidence: {}, connection: { ...DINGTALK, provider: "chat" as const } },
])("flag on retains legacy final delivery without matching card evidence %j", async ({ evidence, connection }) => {
  const f = fixture({ flag: () => true, verdictFile: true, evidence, connection, status: () => "completed" });
  try {
    const id = f.submit("hello");
    await f.coordinator.tick();
    expect(f.ledger.streamRecord(id)).toMatchObject({ mode: "legacy" });
    expect(f.log.readPage(f.taskIds[0]!, 0, 10).events).toHaveLength(0);
    expect(f.ledger.listDeliveries({ intakeId: id }).some(delivery => delivery.kind === "result")).toBe(true);
  } finally { f.close(); }
});

test("the flag callback is read on every mode decision: only tasks admitted after a flip stream", async () => {
  let flag = false;
  const f = fixture({ flag: () => flag, verdictFile: true, connection: DINGTALK, status: () => "completed" });
  const before = f.submit("before flip");
  await f.coordinator.tick();
  expect(f.ledger.streamRecord(before)).toBeNull();
  expect(f.ledger.listDeliveries({ intakeId: before }).length).toBeGreaterThanOrEqual(1);
  flag = true;
  const after = f.submit("after flip");
  await f.coordinator.tick();
  expect(f.counts.flagReads).toBeGreaterThanOrEqual(2);
  expect(f.ledger.streamRecord(after)).toMatchObject({ mode: "streaming" });
  expect(f.ledger.listDeliveries({ intakeId: after })).toHaveLength(0);
  expect(f.log.readPage(f.taskIds[1]!, 0, 10).events.map((e) => e.event.kind)).toEqual(["body.commit", "terminal"]);
  f.close();
});

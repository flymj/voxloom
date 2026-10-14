import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelTaskCoordinator, type ChannelTaskCoordinatorPorts } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";
import { ParentEventSink } from "../src/accounts/personal-tools/run-events/parent-sink.ts";
import { StreamDeliveryPump, type StreamSendPort } from "../src/dispatch/stream-pump.ts";
import { DINGTALK_BUILTIN_CODING_CARD_TEMPLATE_ID } from "../src/domain.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const REQUEST = "33333333-3333-4333-8333-333333333333";
const cleanup: Array<() => void> = [];
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f(); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "channel-progress-"));
  const clock = { now: 1_000_000 };
  const ledger = ChannelTaskLedger.open(root, { now: () => clock.now });
  cleanup.push(() => { ledger.close(); rmSync(root, { recursive: true, force: true }); });
  const world = { status: "running", usedPersonalData: false };
  const log = new RunEventLog(root);
  const sink = new ParentEventSink({ log, taskId: REQUEST, userId: USER, isTerminal: () => world.status === "completed" });
  const listeners = new Set<() => void>();
  const now = Object.assign(() => clock.now, { subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; } });
  const calls: Array<{ op: string; id: string; content: string }> = [];
  const send: StreamSendPort = {
    capabilities: () => ({ reaction: false, streamingMessage: true, directSend: true, nativeReply: false,
      finalizedResultCard: true, feedbackActions: false, templateRevision: null, templateDigest: null, isolatesStaleUpdates: true }),
    startStream: async i => { calls.push({ op: "create", id: i.streamId, content: i.content }); },
    updateStream: async i => { calls.push({ op: i.final ? "final" : "update", id: i.streamId, content: i.content }); },
    sendFinalized: async () => { throw new Error("unexpected second card"); },
  };
  const ports: ChannelTaskCoordinatorPorts = {
    ledger, now: () => clock.now, owner: "progress-test",
    resolveCapabilitySource: () => ({ accountId: USER, pluginIds: ["a1"] }),
    resolveSender: () => ({ userId: USER }), admission: () => ({ allowed: true }),
    loadAgent: () => ({ enabled: true, kind: "local", capabilityPacks: ["assistant"], revision: 1 }) as never,
    policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: [] }),
    tasks: {
      admitChannelTask: async () => ({ request: { requestId: REQUEST } }),
      channelTaskOutcome: async () => ({ ...world, reason: null, question: "Which project?", resultText: "Complete answer" }),
      recordChannelStep: () => {}, replyChannelTask: async () => {}, cancelTask: async () => {},
    } as unknown as ChannelTaskCoordinatorPorts["tasks"],
    streaming: {
      modeInput: () => ({ verdict: { verifiedAt: 1, connectionId: "conn", templateId: DINGTALK_BUILTIN_CODING_CARD_TEMPLATE_ID,
        createIdempotent: true, resumeUpdateByStreamId: true, terminalRetryOk: true, isolatesStaleUpdates: true,
        maxUpdateChars: 3000, minUpdateIntervalMs: 1000, notes: "fixture" }, connectionTemplateConfigured: true, producerSupported: true }),
      sink: () => sink, producerDrained: () => true,
      readPage: (_id, after, limit) => log.readPage(REQUEST, after, limit),
    },
  };
  const intakeId = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID,
    connectionId: "conn", installationId: "inst", conversationId: "group", conversationKind: "group", messageId: "m1",
    sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff", displayName: "Member" },
    agentOwnerId: USER, agentId: "assistant", agentRevision: 1, text: "Investigate CI",
    capabilitySource: { accountId: USER, pluginIds: ["a1"], bindingEpoch: 1 } }).intakeId;
  const deliveries = () => ledger.listDeliveries({ intakeId });
  const pump = new StreamDeliveryPump({ ledger, log: { readPage: (_id, after, limit) => log.readPage(REQUEST, after, limit),
    finalBody: () => log.finalBody(REQUEST) }, send, now, visibility: () => ({ conversationKind: "group", tainted: world.usedPersonalData,
      epoch: 1, approvalActive: true, recipientAddressable: false, publicGroupResult: true }) });
  cleanup.push(() => pump.stop()); pump.start();
  const tickPump = async () => { for (const fn of listeners) fn(); await Bun.sleep(1); };
  return { clock, ledger, world, log, sink, calls, ports, intakeId, deliveries, tickPump, coordinator: new ChannelTaskCoordinator(ports) };
}

test("a shared group task updates and finalizes ONE card, with no separate acceptance or result", async () => {
  const f = fixture();
  await f.coordinator.tick(); await f.tickPump();
  expect(f.ledger.streamRecord(f.intakeId)?.mode).toBe("streaming");
  expect(f.calls.filter(c => c.op === "create")).toHaveLength(1);
  expect(f.calls[0]?.content).toContain("执行中");
  await f.sink.writeParentEvent({ kind: "stage", code: "tool_batch" }, { taskId: REQUEST, runRound: 1, sourceSeq: 1 });
  f.clock.now += 1000; await f.coordinator.tick(); await f.tickPump();
  expect(f.calls.at(-1)?.content).toContain("正在调用工具");
  const before = f.calls.length;
  f.clock.now += 30_000; await f.coordinator.tick(); await f.tickPump();
  expect(f.calls.length).toBeGreaterThan(before);
  f.world.status = "completed"; await f.coordinator.tick(); await f.tickPump();
  expect(f.calls.at(-1)).toMatchObject({ op: "final" });
  expect(f.calls.at(-1)?.content).toContain("Complete answer");
  expect(f.calls.filter(c => c.op === "create")).toHaveLength(1);
  expect(new Set(f.calls.map(c => c.id)).size).toBe(1);
  expect(f.deliveries()).toHaveLength(0);
});

test("group progress hides model prose, waiting replaces running, restart reuses the same card", async () => {
  const f = fixture();
  await f.coordinator.tick(); await f.tickPump();
  await f.sink.writeParentEvent({ kind: "body.commit", outputId: "private", text: "PRIVATE-MODEL-TEXT" }, { taskId: REQUEST, runRound: 1, sourceSeq: 1 });
  f.clock.now += 1000; await f.coordinator.tick(); await f.tickPump();
  expect(f.calls.at(-1)?.content).not.toContain("PRIVATE-MODEL-TEXT");
  f.world.status = "waiting_for_input";
  await f.coordinator.tick(); f.clock.now += 1000; await f.tickPump();
  expect(f.calls.at(-1)?.content).toContain("等你回复");
  const restarted = new ChannelTaskCoordinator(f.ports);
  await restarted.tick(); await f.tickPump();
  expect(f.calls.filter(c => c.op === "create")).toHaveLength(1);
  f.world.status = "completed"; f.world.usedPersonalData = true;
  await restarted.tick(); await f.tickPump();
  expect(f.calls.at(-1)?.op).toBe("final");
  expect(f.calls.at(-1)?.content).not.toContain("Complete answer");
  expect(f.deliveries()).toHaveLength(0);
});

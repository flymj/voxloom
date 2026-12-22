import { describe, expect, test } from "bun:test";
import { StreamDeliveryPump, PROGRESS_UNAVAILABLE_TEXT, buildCardPayload, type StreamTraceStep } from "../src/dispatch/stream-pump.ts";
import { fakeStreamLedger, fakeStreamPort } from "./helpers/stream-pump-fixture.ts";
import type { UserRunEvent } from "../src/accounts/personal-tools/run-events/model.ts";
import type { VisibilityFacts } from "../src/accounts/personal-tools/run-events/visibility.ts";

test.each([
  { epoch: 2 }, { approvalActive: false }, { recipientAddressable: false }, { tainted: false },
] satisfies Partial<VisibilityFacts>[])("retained direct drafts obey visibility changes %j", async change => {
  const led = fakeStreamLedger(); led.facts = { ...led.facts, tainted: true };
  const events: UserRunEvent[] = [
    { kind: "body.delta", outputId: "draft", delta: "RETAINED PRIVATE DRAFT" },
    { kind: "body.reset", outputId: "draft", reasonCode: "completion_rejected" },
  ];
  const log = { ...led.log, readPage: () => ({ expired: false, next: null, events: events.map((event, index) => ({ event, at: 0, readSeq: index + 1, source: { taskId: "t1", runRound: 1, sourceSeq: index + 1 } })) }) };
  const port = fakeStreamPort({ isolatesStaleUpdates: true });
  const pump = new StreamDeliveryPump({ ledger: led, log, send: port, visibility: () => led.facts, now: led.now });
  pump.start(); led.publish({ version: 1, body: "ignored" }); led.advance(1000);
  expect(port.calls.at(-1)?.content).toContain("RETAINED PRIVATE DRAFT");
  led.facts = { ...led.facts, ...change };
  events.push({ kind: "terminal", code: "failed" }); led.publishTerminal(2); led.advance(1000); await Promise.resolve();
  expect(port.calls.at(-1)?.content).not.toContain("RETAINED PRIVATE DRAFT");
  pump.stop();
});

test("creates within throttle then updates and finalises on one card", async () => {
  const led = fakeStreamLedger();
  const port = fakeStreamPort({ isolatesStaleUpdates: true });
  const update = port.updateStream.bind(port);
  port.updateStream = input => {
    expect(input.operationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    return update(input);
  };
  const pump = new StreamDeliveryPump({ ledger: led, log: led.log, send: port, visibility: () => led.facts, now: led.now, throttleMs: 1000 });
  pump.start();
  led.publish({ version: 1, body: "hi" });
  led.advance(2000);
  led.publish({ version: 2, body: "hi there" });
  led.advance(1000);
  led.publishTerminal(3);
  led.advance(1000);
  await Promise.resolve();
  expect(port.calls.map(c => c.op)).toEqual(["start", "update", "final"]);
  expect(port.streamIds()).toEqual(["s1"]);
  expect(led.record("s1").terminal).toBe(3);
  expect(led.record("s1").providerReceipt).toBe("msg-3");
  pump.stop();
});
test("stale-request isolation: non-isolating channel quarantines stream and falls back", async () => {
  const led = fakeStreamLedger();
  const port = fakeStreamPort({ isolatesStaleUpdates: false, timeoutOn: 2 });
  const pump = new StreamDeliveryPump({ ledger: led, log: led.log, send: port, visibility: () => led.facts, now: led.now, throttleMs: 1000, updateTimeoutMs: 500 });
  led.publish({ version: 1, body: "a" });
  pump.start();
  led.advance(500);
  led.publish({ version: 2, body: "b" });
  led.advance(5000);
  expect(port.calls.filter(c => c.op === "update")).toHaveLength(1);
  expect(port.finalizedCount).toBe(0);
  expect(led.record("s1").quarantined).toBe(true);
  expect(led.record("s1").degraded).toBe(true);
  pump.stop();
});
test("degraded flag shows fixed copy without body", async () => {
  const payload = buildCardPayload({ committed: [], candidate: "secret", degraded: true, stageText: "正在调用工具" });
  expect(payload).not.toContain("secret");
  expect(payload).toContain(PROGRESS_UNAVAILABLE_TEXT);
});
test("card snapshot preserves all log pages and terminal content uses finalBody", async () => {
  const led = fakeStreamLedger();
  const port = fakeStreamPort({ isolatesStaleUpdates: true });
  const pump = new StreamDeliveryPump({ ledger: led, log: led.log, send: port, visibility: () => led.facts, now: led.now, throttleMs: 1000 });
  pump.start();
  led.publish({ version: 1, body: "FIRST-PAGE-ONLY" });
  for (let version = 2; version <= 600; version += 1) led.publish({ version, body: "filler" });
  led.publish({ version: 601, body: "fresh-tail" });
  led.advance(1000);
  const start = port.calls[0];
  expect(start?.content).toContain("fresh-tail");
  expect(start?.content).toContain("FIRST-PAGE-ONLY");
  led.publish({ version: 602, body: "final-body" });
  led.publishTerminal(603);
  for (let round = 0; round < 602; round += 1) led.advance(1000);
  await Promise.resolve();
  const finalCall = port.calls.at(-1);
  expect(finalCall?.op).toBe("final");
  expect(finalCall?.content).toContain("final-body");
  expect(finalCall?.content).not.toContain("fresh-tail");
  expect(led.record("s1").terminal).toBe(603);
  pump.stop();
});
test("recheck failure stops body updates but terminal fixed copy still closes the card", async () => {
  const led = fakeStreamLedger();
  const port = fakeStreamPort({ isolatesStaleUpdates: true });
  const pump = new StreamDeliveryPump({ ledger: led, log: led.log, send: port, visibility: () => led.facts, now: led.now, throttleMs: 1000 });
  pump.start();
  led.publish({ version: 1, body: "hi" });
  led.advance(1000);
  led.facts = { ...led.facts, epoch: 2 };
  led.publish({ version: 2, body: "secret-body" });
  led.advance(2000);
  expect(port.calls.map(c => c.op)).toEqual(["start", "update"]);
  expect(port.calls.at(-1)?.content).not.toContain("secret-body");
  led.publishTerminal(3);
  led.advance(1000);
  await Promise.resolve();
  const finalCall = port.calls.at(-1);
  expect(finalCall?.op).toBe("final");
  expect(finalCall?.content).not.toContain("secret-body");
  expect(finalCall?.content).not.toContain("hi");
  expect(led.record("s1").terminal).toBe(3);
  pump.stop();
});
test("fallback failure records a trace step and marks the stream degraded", async () => {
  const led = fakeStreamLedger();
  const port = fakeStreamPort({ isolatesStaleUpdates: false, timeoutOn: 2, failFinalized: true });
  const steps: StreamTraceStep[] = [];
  const pump = new StreamDeliveryPump({
    ledger: led, log: led.log, send: port, visibility: () => led.facts, now: led.now, throttleMs: 1000, updateTimeoutMs: 500,
    trace: (step) => { steps.push(step); },
  });
  led.publish({ version: 1, body: "a" });
  pump.start();
  led.advance(500);
  led.publish({ version: 2, body: "b" });
  led.publishTerminal(3);
  led.advance(5000);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(steps.some(step => step.kind === "channel.stream_fallback_failed")).toBe(true);
  expect(led.record("s1").degraded).toBe(true);
  pump.stop();
});
test("tainted recheck blocks fallback body: finalized message carries fixed copy only", async () => {
  const led = fakeStreamLedger();
  const port = fakeStreamPort({ isolatesStaleUpdates: false, timeoutOn: 2 });
  const pump = new StreamDeliveryPump({ ledger: led, log: led.log, send: port, visibility: () => led.facts, now: led.now, throttleMs: 1000, updateTimeoutMs: 500 });
  led.publish({ version: 1, body: "public-intro" });
  pump.start();
  led.advance(500);
  led.publish({ version: 2, body: "secret-body" });
  led.facts = { ...led.facts, epoch: 2 };
  led.publishTerminal(3);
  led.advance(5000);
  await new Promise(resolve => setTimeout(resolve, 0));
  // The abandoned-card settle is also a "final" call; the fallback message itself has no streamId.
  const finalCall = port.calls.filter(c => c.op === "final" && c.streamId === undefined).at(-1);
  expect(finalCall?.op).toBe("final");
  expect(finalCall?.content).toContain(PROGRESS_UNAVAILABLE_TEXT);
  expect(finalCall?.content).not.toContain("secret-body");
  expect(led.record("s1").quarantined).toBe(true);
  pump.stop();
});
test("expired log renders fixed copy on non-terminal card", async () => {
  const led = fakeStreamLedger();
  const port = fakeStreamPort({ isolatesStaleUpdates: true });
  const pump = new StreamDeliveryPump({ ledger: led, log: led.log, send: port, visibility: () => led.facts, now: led.now, throttleMs: 1000 });
  led.publish({ version: 1, body: "secret-body" });
  led.expireLog();
  pump.start();
  led.advance(500);
  const start = port.calls[0];
  expect(start?.op).toBe("start");
  expect(start?.content).toContain(PROGRESS_UNAVAILABLE_TEXT);
  expect(start?.content).not.toContain("secret-body");
  pump.stop();
});
test("terminal delivery failure still sets the terminal barrier", async () => {
  const led = fakeStreamLedger();
  const port = fakeStreamPort({ isolatesStaleUpdates: true, failUpdateOn: 2 });
  const pump = new StreamDeliveryPump({ ledger: led, log: led.log, send: port, visibility: () => led.facts, now: led.now, throttleMs: 1000 });
  led.publish({ version: 1, body: "hi" });
  pump.start();
  led.advance(500);
  led.publishTerminal(2);
  led.advance(1000);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(port.finalizedCount).toBe(1);
  expect(led.record("s1").quarantined).toBe(true);
  expect(led.record("s1").terminal).toBe(2);
  pump.stop();
});
test("group finalized delivery mounts the topic thread resolved from the intake", async () => {
  const led = fakeStreamLedger();
  const read = led.streamRecord.bind(led);
  led.streamRecord = id => { const r = read(id); return r === null ? r : { ...r, conversationKind: "group", targetKind: "conversation" }; };
  led.facts.conversationKind = "group";
  const port = fakeStreamPort({ isolatesStaleUpdates: true, failUpdateOn: 2 });
  const mounts: (string | undefined)[] = [];
  const finalized = port.sendFinalized.bind(port);
  port.sendFinalized = input => { mounts.push(input.target.openRepliedMsgId); return finalized(input); };
  const pump = new StreamDeliveryPump({ ledger: led, log: led.log, send: port, visibility: () => led.facts, now: led.now, throttleMs: 1000, topicMountId: () => "topic-1" });
  led.publish({ version: 1, body: "hi" });
  pump.start();
  led.advance(500);
  led.publishTerminal(2);
  led.advance(1000);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(port.finalizedCount).toBe(1);
  expect(mounts[0]).toBe("topic-1");
  pump.stop();
});
test("group finalized delivery omits the topic mount when no resolver or id is present", async () => {
  const led = fakeStreamLedger();
  const read = led.streamRecord.bind(led);
  led.streamRecord = id => { const r = read(id); return r === null ? r : { ...r, conversationKind: "group", targetKind: "conversation" }; };
  led.facts.conversationKind = "group";
  const port = fakeStreamPort({ isolatesStaleUpdates: true, failUpdateOn: 2 });
  const mounts: (string | undefined)[] = [];
  const finalized = port.sendFinalized.bind(port);
  port.sendFinalized = input => { mounts.push(input.target.openRepliedMsgId); return finalized(input); };
  const pump = new StreamDeliveryPump({ ledger: led, log: led.log, send: port, visibility: () => led.facts, now: led.now, throttleMs: 1000, topicMountId: () => null });
  led.publish({ version: 1, body: "hi" });
  pump.start();
  led.advance(500);
  led.publishTerminal(2);
  led.advance(1000);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(port.finalizedCount).toBe(1);
  expect(mounts[0]).toBeUndefined();
  pump.stop();
});
test("direct finalized delivery never carries a topic mount even when the resolver returns one", async () => {
  const led = fakeStreamLedger();
  const port = fakeStreamPort({ isolatesStaleUpdates: true, failUpdateOn: 2 });
  const mounts: (string | undefined)[] = [];
  const finalized = port.sendFinalized.bind(port);
  port.sendFinalized = input => { mounts.push(input.target.openRepliedMsgId); return finalized(input); };
  const pump = new StreamDeliveryPump({ ledger: led, log: led.log, send: port, visibility: () => led.facts, now: led.now, throttleMs: 1000, topicMountId: () => "topic-1" });
  led.publish({ version: 1, body: "hi" });
  pump.start();
  led.advance(500);
  led.publishTerminal(2);
  led.advance(1000);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(port.finalizedCount).toBe(1);
  expect(mounts[0]).toBeUndefined();
  pump.stop();
});
test("non-isolating stale timeout on a terminal claim sets the terminal barrier after fallback", async () => {
  const led = fakeStreamLedger();
  const port = fakeStreamPort({ isolatesStaleUpdates: false, timeoutOn: 2 });
  const pump = new StreamDeliveryPump({ ledger: led, log: led.log, send: port, visibility: () => led.facts, now: led.now, throttleMs: 1000, updateTimeoutMs: 500 });
  led.publish({ version: 1, body: "public-body" });
  pump.start();
  led.advance(500);
  led.publishTerminal(2);
  led.advance(5000);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(port.finalizedCount).toBe(1);
  expect(led.record("s1").quarantined).toBe(true);
  expect(led.record("s1").terminal).toBe(2);
  pump.stop();
});
test("stale-timeout fallback survives a throwing visibility recheck and still sets the barrier", async () => {
  const led = fakeStreamLedger();
  const port = fakeStreamPort({ isolatesStaleUpdates: false, timeoutOn: 2 });
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown): void => { rejections.push(reason); };
  process.on("unhandledRejection", onRejection);
  const pump = new StreamDeliveryPump({
    ledger: led, log: led.log, send: port,
    visibility: () => {
      if (led.record("s1").quarantined) throw new Error("visibility wiring down");
      return led.facts;
    },
    now: led.now, throttleMs: 1000, updateTimeoutMs: 500,
  });
  led.publish({ version: 1, body: "public-body" });
  pump.start();
  led.advance(500);
  led.publishTerminal(2);
  led.advance(5000);
  await new Promise(resolve => setTimeout(resolve, 0));
  process.off("unhandledRejection", onRejection);
  const finalCall = port.calls.filter(c => c.op === "final" && c.streamId === undefined).at(-1);
  expect(finalCall?.op).toBe("final");
  expect(finalCall?.content).toContain(PROGRESS_UNAVAILABLE_TEXT);
  expect(finalCall?.content).not.toContain("public-body");
  expect(port.finalizedCount).toBe(1);
  expect(led.record("s1").terminal).toBe(2);
  expect(rejections).toEqual([]);
  pump.stop();
});
test("delivery-failure fallback survives a throwing visibility recheck and still sets the barrier", async () => {
  const led = fakeStreamLedger();
  const port = fakeStreamPort({ isolatesStaleUpdates: true, failUpdateOn: 2 });
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown): void => { rejections.push(reason); };
  process.on("unhandledRejection", onRejection);
  const pump = new StreamDeliveryPump({
    ledger: led, log: led.log, send: port,
    visibility: () => {
      if (led.record("s1").quarantined) throw new Error("visibility wiring down");
      return led.facts;
    },
    now: led.now, throttleMs: 1000,
  });
  led.publish({ version: 1, body: "public-body" });
  pump.start();
  led.advance(500);
  led.publishTerminal(2);
  led.advance(1000);
  await new Promise(resolve => setTimeout(resolve, 0));
  process.off("unhandledRejection", onRejection);
  const finalCall = port.calls.filter(c => c.op === "final" && c.streamId === undefined).at(-1);
  expect(finalCall?.op).toBe("final");
  expect(finalCall?.content).toContain(PROGRESS_UNAVAILABLE_TEXT);
  expect(finalCall?.content).not.toContain("public-body");
  expect(port.finalizedCount).toBe(1);
  expect(led.record("s1").terminal).toBe(2);
  expect(rejections).toEqual([]);
  pump.stop();
});

for (const tainted of [false, true]) {
  test(`group card hides interim prose and only publishes a safe terminal (tainted=${tainted})`, async () => {
    const led = fakeStreamLedger();
    led.facts = { ...led.facts, conversationKind: "group", tainted };
    const record = led.streamRecord.bind(led);
    led.streamRecord = id => { const r = record(id); return r && { ...r, conversationKind: "group" }; };
    const page = led.log.readPage.bind(led.log);
    led.log.readPage = (task, after, limit) => { const p = page(task, after, limit); return { ...p, events: p.events.map(e => e.event.kind === "terminal" ? { ...e, event: { ...e.event, resultOutputId: "o2" } } : e) }; };
    const port = fakeStreamPort({ isolatesStaleUpdates: true });
    const pump = new StreamDeliveryPump({ ledger: led, log: led.log, send: port, visibility: () => led.facts, now: led.now });
    pump.start();
    led.publish({ version: 1, body: "INTERIM MODEL SECRET" });
    led.advance(1000);
    expect(port.calls[0]?.content).not.toContain("INTERIM MODEL SECRET");
    led.publish({ version: 2, body: "AUTHORITATIVE FINAL" });
    led.publishTerminal(3);
    for (let i = 0; i < 4; i++) { led.advance(1000); await Promise.resolve(); }
    const final = port.calls.at(-1)!;
    expect(final.op).toBe("final");
    expect(final.content).not.toContain("查看完整执行过程");
    if (tainted) {
      expect(final.content).not.toContain("AUTHORITATIVE FINAL");
      expect(final.content).toContain("结果仅向发起人提供");
    } else expect(final.content).toContain("AUTHORITATIVE FINAL");
    pump.stop();
  });
}

test("a completed group card carries the question quote and @ chip from the intake sender, and no execution link", async () => {
  const led = fakeStreamLedger();
  led.facts = { ...led.facts, conversationKind: "group" };
  const record = led.streamRecord.bind(led);
  led.streamRecord = id => { const r = record(id); return r && { ...r, conversationKind: "group", targetKind: "conversation" }; };
  const page = led.log.readPage.bind(led.log);
  led.log.readPage = (task, after, limit) => { const p = page(task, after, limit); return { ...p, events: p.events.map(e => e.event.kind === "terminal" ? { ...e, event: { ...e.event, resultOutputId: "o2" } } : e) }; };
  // The intake body is cleared after claim; the sender identity is retained and the question lives in the inbox event.
  const ledger = { ...led, getIntake: () => ({ provider: "dingtalk", sender: { subjectId: "527926", displayName: "周楠树" } }), intakeBody: () => null };
  const port = fakeStreamPort({ isolatesStaleUpdates: true });
  const targets: { senderId?: string; senderDisplayName?: string }[] = [];
  const start = port.startStream.bind(port);
  port.startStream = input => { targets.push(input.target); return start(input); };
  const finalized = port.sendFinalized.bind(port);
  port.sendFinalized = input => { targets.push(input.target); return finalized(input); };
  const pump = new StreamDeliveryPump({ ledger, log: led.log, send: port, visibility: () => led.facts, now: led.now, inboxQuestion: () => "你有哪些知识库？", taskUrl: () => "http://console.example#tasks/t1" });
  pump.start();
  led.publish({ version: 1, body: "INTERIM" });
  led.advance(1000);
  led.publish({ version: 2, body: "AUTHORITATIVE FINAL" });
  led.publishTerminal(3);
  for (let i = 0; i < 4; i++) { led.advance(1000); await Promise.resolve(); }
  const final = port.calls.at(-1)!;
  expect(final.op).toBe("final");
  expect(final.content).toContain("> 周楠树: 你有哪些知识库？");
  expect(final.content).toContain('<a atId="527926">周楠树</a>');
  expect(final.content).toContain("AUTHORITATIVE FINAL");
  expect(final.content).not.toContain("查看完整执行过程");
  expect(targets.at(-1)?.senderId).toBe("527926");
  expect(targets.at(-1)?.senderDisplayName).toBe("周楠树");
  pump.stop();
});

test("group terminal card keeps the @ chip when the question text is unavailable", async () => {
  const led = fakeStreamLedger();
  led.facts = { ...led.facts, conversationKind: "group" };
  const record = led.streamRecord.bind(led);
  led.streamRecord = id => { const r = record(id); return r && { ...r, conversationKind: "group", targetKind: "conversation" }; };
  const page = led.log.readPage.bind(led.log);
  led.log.readPage = (task, after, limit) => { const p = page(task, after, limit); return { ...p, events: p.events.map(e => e.event.kind === "terminal" ? { ...e, event: { ...e.event, resultOutputId: "o2" } } : e) }; };
  const ledger = { ...led, getIntake: () => ({ provider: "dingtalk", sender: { subjectId: "527926", displayName: "周楠树" } }), intakeBody: () => null };
  const port = fakeStreamPort({ isolatesStaleUpdates: true });
  const pump = new StreamDeliveryPump({ ledger, log: led.log, send: port, visibility: () => led.facts, now: led.now });
  pump.start();
  led.publish({ version: 1, body: "INTERIM" });
  led.advance(1000);
  led.publish({ version: 2, body: "AUTHORITATIVE FINAL" });
  led.publishTerminal(3);
  for (let i = 0; i < 4; i++) { led.advance(1000); await Promise.resolve(); }
  const final = port.calls.at(-1)!;
  expect(final.content).not.toContain("> 周楠树:");
  expect(final.content).toContain('<a atId="527926">周楠树</a>');
  pump.stop();
});

test("direct card target keeps the retargeted recipient, not the intake sender", async () => {
  const led = fakeStreamLedger();
  const record = led.streamRecord.bind(led);
  led.streamRecord = id => { const r = record(id); return r && { ...r, conversationKind: "direct", targetKind: "direct", recipient: { subjectKind: "staff", subjectId: "other" } }; };
  const ledger = { ...led, getIntake: () => ({ provider: "dingtalk", sender: { subjectId: "527926", displayName: "周楠树" } }) };
  const port = fakeStreamPort({ isolatesStaleUpdates: true });
  const targets: { senderId?: string; senderDisplayName?: string }[] = [];
  const start = port.startStream.bind(port);
  port.startStream = input => { targets.push(input.target); return start(input); };
  const finalized = port.sendFinalized.bind(port);
  port.sendFinalized = input => { targets.push(input.target); return finalized(input); };
  const pump = new StreamDeliveryPump({ ledger, log: led.log, send: port, visibility: () => led.facts, now: led.now });
  pump.start();
  led.publish({ version: 1, body: "hi" });
  led.advance(1000);
  led.publishTerminal(2);
  for (let i = 0; i < 4; i++) { led.advance(1000); await Promise.resolve(); }
  expect(targets.at(-1)?.senderId).toBe("other");
  expect(targets.at(-1)?.senderDisplayName).toBeUndefined();
  pump.stop();
});

test("group terminal without an authoritative output never publishes earlier model text", async () => {
  const led = fakeStreamLedger();
  led.facts = { ...led.facts, conversationKind: "group" };
  const record = led.streamRecord.bind(led);
  led.streamRecord = id => { const r = record(id); return r && { ...r, conversationKind: "group" }; };
  const port = fakeStreamPort({ isolatesStaleUpdates: true });
  led.publish({ version: 1, body: "UNCOMMITTEDMODELSECRET" });
  led.publishTerminal(2);
  const pump = new StreamDeliveryPump({ ledger: led, log: led.log, send: port, visibility: () => led.facts, now: led.now });
  pump.start();
  for (let i = 0; i < 4; i++) { led.advance(1000); await Promise.resolve(); }
  expect(port.calls.at(-1)?.op).toBe("final");
  expect(port.calls.at(-1)?.content).not.toContain("UNCOMMITTEDMODELSECRET");
  pump.stop();
});

for (const tainted of [false, true]) {
  test(`non-isolating group fallback rechecks authoritative final privacy (tainted=${tainted})`, async () => {
    const led = fakeStreamLedger();
    led.facts = { ...led.facts, conversationKind: "group" };
    const record = led.streamRecord.bind(led);
    led.streamRecord = id => { const r = record(id); return r && { ...r, conversationKind: "group" }; };
    const page = led.log.readPage.bind(led.log);
    led.log.readPage = (task, after, limit) => { const p = page(task, after, limit); return { ...p, events: p.events.map(e => e.event.kind === "terminal" ? { ...e, event: { ...e.event, resultOutputId: "o2" } } : e) }; };
    const port = fakeStreamPort({ isolatesStaleUpdates: false, timeoutOn: 2 });
    const pump = new StreamDeliveryPump({ ledger: led, log: led.log, send: port, visibility: () => led.facts, now: led.now, updateTimeoutMs: 500 });
    led.publish({ version: 1, body: "HIDDENINTERIM" });
    pump.start();
    led.advance(500);
    led.publish({ version: 2, body: "PUBLICFINALBODY" });
    led.advance(5000);
    led.facts = { ...led.facts, tainted };
    led.publishTerminal(3);
    led.advance(5000);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(port.finalizedCount).toBe(1);
    const final = port.calls.filter(c => c.op === "final" && c.streamId === undefined).at(-1)!;
    expect(final.content).not.toContain("HIDDENINTERIM");
    expect(final.content).not.toContain("查看完整执行过程");
    if (tainted) expect(final.content).not.toContain("PUBLICFINALBODY");
    else expect(final.content).toContain("PUBLICFINALBODY");
    pump.stop();
  });
}

test("group terminal and fallback omit an earlier answered question", async () => {
  const led = fakeStreamLedger();
  led.facts = { ...led.facts, conversationKind: "group" };
  const record = led.streamRecord.bind(led);
  led.streamRecord = id => { const r = record(id); return r && { ...r, conversationKind: "group" }; };
  const page = led.log.readPage.bind(led.log);
  led.log.readPage = (task, after, limit) => { const p = page(task, after, limit); return { ...p, events: [
    { readSeq: 0, source: { taskId: task, runRound: 0, sourceSeq: 0 }, at: 0, event: { kind: "question" as const, text: "OLDANSWEREDQUESTION" } },
    ...p.events.map(e => e.event.kind === "terminal" ? { ...e, event: { ...e.event, resultOutputId: "o2" } } : e),
  ] }; };
  const port = fakeStreamPort({ isolatesStaleUpdates: false, timeoutOn: 2 });
  led.publish({ version: 1, body: "HIDDENINTERIM" });
  const pump = new StreamDeliveryPump({ ledger: led, log: led.log, send: port, visibility: () => led.facts, now: led.now, updateTimeoutMs: 500 });
  pump.start();
  led.advance(500);
  led.publish({ version: 2, body: "PUBLICFINALBODY" });
  led.publishTerminal(3);
  led.advance(5000);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(port.finalizedCount).toBe(1);
  const terminal = port.calls.filter(c => c.op === "final");
  expect(terminal.length).toBeGreaterThan(0);
  for (const c of terminal) expect(c.content).not.toContain("OLDANSWEREDQUESTION");
  pump.stop();
});

test("failed group card names the Console task and does not promise a nonexistent private result", async () => {
  const led=fakeStreamLedger();led.facts={...led.facts,conversationKind:"group",tainted:true};
  const record=led.streamRecord.bind(led);led.streamRecord=id=>{const r=record(id);return r&&{...r,conversationKind:"group"};};
  const page=led.log.readPage.bind(led.log);led.log.readPage=(id,after,limit)=>{const p=page(id,after,limit);return {...p,events:p.events.map(e=>e.event.kind==="terminal"?{...e,event:{kind:"terminal" as const,code:"failed" as const,reasonCode:"runtime_failed"}}:e)};};
  led.log.finalBody=()=>null;
  const port=fakeStreamPort({isolatesStaleUpdates:true});
  const pump=new StreamDeliveryPump({ledger:led,log:led.log,send:port,visibility:()=>led.facts,now:led.now,taskId:()=>"e5244c85-f6e1-4e5e-8b59-c37ba12e73e6"});
  led.publish({version:1,body:"interim"});led.publishTerminal(2);pump.start();
  for(let i=0;i<4;i++){led.advance(1000);await Promise.resolve();}
  expect(port.calls.at(-1)?.content).toContain("e5244c85");
  expect(port.calls.at(-1)?.content).not.toContain("结果仅向发起人提供");
  pump.stop();
});


test("a finalized question segment carries waiting presentation without a task terminal", async () => {
  const led = fakeStreamLedger();
  led.facts = { ...led.facts, conversationKind: "group" };
  const record = led.streamRecord.bind(led);
  led.streamRecord = id => { const value = record(id); return value && { ...value, conversationKind: "group" }; };
  const page = led.log.readPage.bind(led.log);
  led.log.readPage = (task, after, limit) => {
    const p = page(task, after, limit);
    return { ...p, events: p.events.map(e => e.event.kind === "terminal" ? { ...e, event: { kind: "question" as const, text: "确认创建？" } } : e) };
  };
  const port = fakeStreamPort({ isolatesStaleUpdates: true });
  const starts: unknown[] = [], updates: unknown[] = [];
  const start = port.startStream.bind(port), update = port.updateStream.bind(port);
  port.startStream = input => { starts.push(input); return start(input); };
  port.updateStream = input => { updates.push(input); return update(input); };
  led.publishTerminal(1);
  const pump = new StreamDeliveryPump({ ledger: led, log: led.log, send: port, visibility: () => led.facts, now: led.now });
  pump.start(); led.advance(1000);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(starts[0]).toMatchObject({ title: "等你回复", waitingForInput: true });
  expect(updates[0]).toMatchObject({ final: true, waitingForInput: true });
  expect(port.calls.at(-1)?.content).not.toContain("任务已结束");
  pump.stop();
});


test.each(['active', 'resumed', 'terminal', 'private-group'] as const)('question choice interaction is forwarded only for an authorized active question: %s', async state => {
  const led = fakeStreamLedger();
  const interaction = { token: '11111111-1111-4111-8111-111111111111', choices: ['确认创建', '暂不创建'] };
  const original = led.log.readPage.bind(led.log);
  if (state === 'private-group') {
    led.facts = { ...led.facts, conversationKind: 'group', tainted: true };
    const record = led.streamRecord.bind(led);
    led.streamRecord = id => { const r = record(id); return r && { ...r, conversationKind: 'group' }; };
  }
  led.log.readPage = (id, after, limit) => {
    const p = original(id, after, limit);
    return { ...p, events: p.events.flatMap(e => e.event.kind === 'terminal' ? [
      { ...e, event: { kind: 'question' as const, text: '确认创建？', interaction } },
      ...(state === 'resumed' ? [{ ...e, readSeq: e.readSeq + 1, event: { kind: 'status' as const, code: 'running' as const } }] : []),
      ...(state === 'terminal' ? [{ ...e, readSeq: e.readSeq + 1 }] : []),
    ] : [e]) };
  };
  const port = fakeStreamPort({ isolatesStaleUpdates: true }), forwarded: unknown[] = [];
  const start = port.startStream.bind(port), update = port.updateStream.bind(port);
  port.startStream = input => { forwarded.push(input); return start(input); };
  port.updateStream = input => { forwarded.push(input); return update(input); };
  led.publishTerminal(1);
  const pump = new StreamDeliveryPump({ ledger: led, log: led.log, send: port, visibility: () => led.facts, now: led.now });
  pump.start(); led.advance(1000); await new Promise(resolve => setTimeout(resolve, 0));
  expect(forwarded.length).toBeGreaterThan(0);
  for (const input of forwarded) {
    if (state === 'active') expect(input).toMatchObject({ waitingForInput: true, questionInteraction: interaction });
    else expect(input).not.toHaveProperty('questionInteraction');
  }
  pump.stop();
});

test("an oversized private answer is never replaced by a pointer, even on a channel that cannot continue it", async () => {
  const led = fakeStreamLedger(), port = fakeStreamPort({ isolatesStaleUpdates: true });
  const capabilities = port.capabilities.bind(port);
  port.capabilities = id => ({ ...capabilities(id), streamingMaxChars: 3000 });
  const full = '完整日报正文。'.repeat(600);
  led.publish({ version: 1, body: full }); led.publishTerminal(2);
  const pump = new StreamDeliveryPump({ ledger: led, log: led.log, send: port, visibility: () => led.facts, now: led.now,
    consoleUrl: 'https://console.example/', taskUrl: () => 'https://console.example/#tasks/t1' });
  pump.start(); led.advance(3000);
  for (let i=0;i<12;i++) await Promise.resolve();
  pump.stop();
  expect(port.calls.length).toBeGreaterThan(0);
  expect(port.calls.at(-1)?.content).toContain(full);
  for (const call of port.calls) expect(call.content).not.toContain('https://console.example/#tasks/t1');
  expect(led.log.finalBody('t1')).toBe(full);
  expect(led.record('s1').quarantined).toBe(false);
  expect(port.finalizedCount).toBe(0);
});

 test("a group answer never switches to an owner's private task page because of length", async () => {
  const led = fakeStreamLedger(), port = fakeStreamPort({ isolatesStaleUpdates: true });
  const read = led.streamRecord.bind(led);
  led.streamRecord = id => { const r=read(id); return r===null?r:{...r,conversationKind:"group",targetKind:"conversation"}; };
  led.facts.conversationKind="group"; led.facts.publicGroupResult=true;
  const page=led.log.readPage.bind(led.log);led.log.readPage=(id,after,limit)=>{const p=page(id,after,limit);return {...p,events:p.events.map(e=>e.event.kind==="terminal"?{...e,event:{...e.event,resultOutputId:"o1"}}:e)};};
  const capabilities=port.capabilities.bind(port);port.capabilities=id=>({...capabilities(id),streamingMaxChars:3000});
  const full="Group body stays in the approved audience. ".repeat(100);
  led.publish({version:1,body:full});led.publishTerminal(2);
  const pump=new StreamDeliveryPump({ledger:led,log:led.log,send:port,visibility:()=>led.facts,now:led.now,consoleUrl:"https://console.example/"});
  pump.start();led.advance(3000);for(let i=0;i<12;i++)await Promise.resolve();pump.stop();
  expect(port.calls.some(c=>c.content?.includes(full))).toBe(true);
  expect(port.calls.some(c=>c.content?.includes("内容超过卡片显示长度"))).toBe(false);
});

test('private send awaits the actual owner budget instead of a same-id root connection', async () => {
  const led=fakeStreamLedger(),port=fakeStreamPort({isolatesStaleUpdates:true});
  const capabilities=port.capabilities.bind(port);
  const send={...port,capabilities:(id:string)=>({...capabilities(id),streamingMaxChars:5000}),streamingMaxChars:async()=>3000};
  const full='owner report '.repeat(320);led.publish({version:1,body:full});led.publishTerminal(2);
  const tail: string[] = [];
  const settle = led.settleStreamSend.bind(led);
  const ledger = { ...led, claimStreamTailChunk: () => ({ status: 'done' as const }), settleStreamTailChunk: () => {}, abandonStreamTail: () => 0, streamTailState: () => null,
    settleStreamSend: (...args: Parameters<typeof settle>) => { tail.push(...(args[3].tail ?? [])); settle(...args); } };
  const pump=new StreamDeliveryPump({ledger,log:led.log,send:{ ...send, sendPlain: async () => {} },visibility:()=>led.facts,now:led.now,consoleUrl:'https://console.example/'});
  pump.start();led.advance(2000);for(let i=0;i<20;i++)await Promise.resolve();pump.stop();
  expect(port.calls.length).toBeGreaterThan(0);
  expect(port.calls.every(c=>(c.content?.length??0)<=3000)).toBe(true);
  expect(port.calls.some(c=>c.content?.includes('内容超过卡片显示长度'))).toBe(false);
  expect(tail.length).toBeGreaterThan(0);
  expect(led.log.finalBody('t1')).toBe(full);
});

test('schedule revocation while resolving a worker budget prevents every provider send', async () => {
  const led=fakeStreamLedger(),port=fakeStreamPort({isolatesStaleUpdates:true});
  const budget=Promise.withResolvers<number>();let live=true;
  led.publish({version:1,body:'private answer'});led.publishTerminal(2);
  const pump=new StreamDeliveryPump({ledger:led,log:led.log,send:{...port,streamingMaxChars:()=>budget.promise},visibility:()=>led.facts,now:led.now,
    scheduleFence:{matches:()=>true,allowed:()=>live,before:()=>live,silent:()=>false,sent:()=>{},failed:()=>{}}});
  pump.start();live=false;budget.resolve(3000);for(let i=0;i<20;i++)await Promise.resolve();pump.stop();
  expect(port.calls).toEqual([]);
});
test('a loop waiting between cycles keeps the card open and shows the next wake', async () => {
 const led=fakeStreamLedger(), port=fakeStreamPort({isolatesStaleUpdates:true});
 const ledger={...led,loopStreamState:()=>({loopId:'loop',status:'waiting',summary:'已检查',nextWakeAt:Date.UTC(2030,0,1)})};
 const pump=new StreamDeliveryPump({ledger,log:led.log,send:port,visibility:()=>led.facts,now:led.now,throttleMs:1000});
 pump.start();led.publish({version:1,body:'previous cycle'});led.advance(1000);
 expect(port.calls[0]?.content).toContain('等待下次检查');
 expect(port.calls[0]?.content).toContain('已检查');
 expect(port.calls[0]?.op).toBe('start');pump.stop();
});

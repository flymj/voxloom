import { describe, expect, test } from "bun:test";
import { StreamDeliveryPump, PROGRESS_UNAVAILABLE_TEXT, buildCardPayload, type StreamTraceStep } from "../src/dispatch/stream-pump.ts";
import { fakeStreamLedger, fakeStreamPort } from "./helpers/stream-pump-fixture.ts";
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
test("card snapshot is tail-anchored and terminal content uses finalBody", async () => {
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
  expect(start?.content).not.toContain("FIRST-PAGE-ONLY");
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
  const finalCall = port.calls.at(-1);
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
  const finalCall = port.calls.at(-1);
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
  const finalCall = port.calls.at(-1);
  expect(finalCall?.op).toBe("final");
  expect(finalCall?.content).toContain(PROGRESS_UNAVAILABLE_TEXT);
  expect(finalCall?.content).not.toContain("public-body");
  expect(port.finalizedCount).toBe(1);
  expect(led.record("s1").terminal).toBe(2);
  expect(rejections).toEqual([]);
  pump.stop();
});

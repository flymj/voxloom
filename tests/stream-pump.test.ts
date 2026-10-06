import { describe, expect, test } from "bun:test";
import { StreamDeliveryPump, PROGRESS_UNAVAILABLE_TEXT, buildCardPayload } from "../src/dispatch/stream-pump.ts";
import { fakeStreamLedger, fakeStreamPort } from "./helpers/stream-pump-fixture.ts";
test("creates within throttle then updates and finalises on one card", async () => {
  const led = fakeStreamLedger();
  const port = fakeStreamPort({ isolatesStaleUpdates: true });
  const pump = new StreamDeliveryPump({ ledger: led, log: led.log, send: port, visibility: () => led.facts, now: led.now, throttleMs: 1000 });
  pump.start();
  led.publish({ version: 1, body: "hi" });
  led.advance(2000);
  led.publish({ version: 2, body: "hi there" });
  led.advance(1000);
  led.publishTerminal(3);
  led.advance(1000);
  expect(port.calls.map(c => c.op)).toEqual(["start", "update", "final"]);
  expect(port.streamIds()).toEqual(["s1"]);
  pump.stop();
});
test("stale-request isolation: non-isolating channel quarantines stream and falls back", async () => {
  const led = fakeStreamLedger();
  const port = fakeStreamPort({ isolatesStaleUpdates: false, timeoutOn: 2 });
  const pump = new StreamDeliveryPump({ ledger: led, log: led.log, send: port, visibility: () => led.facts, now: led.now, throttleMs: 1000, updateTimeoutMs: 500 });
  led.publish({ version: 1, body: "a" }); led.publish({ version: 2, body: "b" }); led.publishTerminal(3);
  pump.start();
  led.advance(5000);
  expect(port.calls.filter(c => c.op === "update")).toHaveLength(1);
  expect(port.finalizedCount).toBe(1);
  expect(led.record("s1").quarantined).toBe(true);
  pump.stop();
});
test("degraded flag shows fixed copy without body", async () => {
  const payload = buildCardPayload({ committed: [], candidate: "secret", degraded: true, stageText: "正在调用工具" });
  expect(payload).not.toContain("secret");
  expect(payload).toContain(PROGRESS_UNAVAILABLE_TEXT);
});

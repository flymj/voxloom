// tests/run-events-log-store.test.ts
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunEventLog, RunEventLogWriteError } from "../src/accounts/personal-tools/run-events/log-store.ts";
import type { SourceIdentity, UserRunEvent } from "../src/accounts/personal-tools/run-events/model.ts";
import { ParentEventSink } from "../src/accounts/personal-tools/run-events/parent-sink.ts";
const src = (n: number): SourceIdentity => ({ taskId: "t1", runRound: 1, sourceSeq: n });
const running = (): UserRunEvent => ({ kind: "status", code: "running" });
const terminal = (): UserRunEvent => ({ kind: "terminal", code: "completed" });
test("terminal barrier rejects non-terminal batches once terminalAt is set", () => {
  const root = mkdtempSync(join(tmpdir(), "rev-barrier-"));
  try {
    const log = new RunEventLog(root);
    log.appendBatch("t1", "u1", false, [{ source: src(1), event: running() }]);
    log.appendBatch("t1", "u1", true, [{ source: src(2), event: terminal() }]);
    let caught: unknown = null;
    try {
      log.appendBatch("t1", "u1", false, [{ source: src(3), event: running() }]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RunEventLogWriteError);
    expect((caught as RunEventLogWriteError).code).toBe("post_terminal_append");
    expect(log.readPage("t1", 0, 10).events.map(e => e.readSeq)).toEqual([1, 2]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("terminal barrier rejects late batches flagged terminal but carrying no terminal event", () => {
  const root = mkdtempSync(join(tmpdir(), "rev-barrier-"));
  try {
    const log = new RunEventLog(root);
    log.appendBatch("t1", "u1", true, [{ source: src(1), event: terminal() }]);
    let caught: unknown = null;
    try {
      log.appendBatch("t1", "u1", true, [{ source: src(2), event: running() }]);
    } catch (error) {
      caught = error;
    }
    expect((caught as RunEventLogWriteError).code).toBe("post_terminal_append");
    expect(log.readPage("t1", 0, 10).events.map(e => e.event.kind)).toEqual(["terminal"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("terminal batch after terminal stays idempotent through the sink", async () => {
  const root = mkdtempSync(join(tmpdir(), "rev-barrier-"));
  try {
    const log = new RunEventLog(root);
    const sink = new ParentEventSink({ log, taskId: "t1", userId: "u1", isTerminal: () => false });
    await sink.accept({ source: [src(1)], events: [running()] });
    const first = await sink.writeTerminal("completed", { producerDrained: true });
    const again = await sink.writeTerminal("completed", { producerDrained: true });
    expect(again.readSeq).toBe(first.readSeq);
    expect(log.readPage("t1", 0, 10).events.filter(e => e.event.kind === "terminal")).toHaveLength(1);
    let caught: unknown = null;
    try {
      await sink.accept({ source: [src(2)], events: [running()] });
    } catch (error) {
      caught = error;
    }
    expect((caught as RunEventLogWriteError).code).toBe("post_terminal_append");
    expect(log.readPage("t1", 0, 10).events.map(e => e.readSeq)).toEqual([1, 2]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("barrier leaves pre-terminal appends untouched", () => {
  const root = mkdtempSync(join(tmpdir(), "rev-barrier-"));
  try {
    const log = new RunEventLog(root);
    log.appendBatch("t1", "u1", false, [{ source: src(1), event: running() }, { source: src(2), event: running() }]);
    log.appendBatch("t1", "u1", false, [{ source: src(3), event: running() }]);
    const written = log.appendBatch("t1", "u1", true, [{ source: src(4), event: terminal() }]);
    expect(written.map(e => e.readSeq)).toEqual([4]);
    expect(log.readPage("t1", 0, 10).events.map(e => e.readSeq)).toEqual([1, 2, 3, 4]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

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
test("prune keeps a retained task by age and by count, and prunes it once the hook releases it", () => {
  const root = mkdtempSync(join(tmpdir(), "rev-retain-"));
  try {
    const held = new Set<string>(["old", "c0"]);
    const log = new RunEventLog(root, { now: () => 1_000, retain: id => held.has(id) });
    const finish = (id: string) => log.appendBatch(id, "u1", true, [{ source: { taskId: id, runRound: 1, sourceSeq: 1 }, event: terminal() }]);
    finish("old");
    for (let i = 0; i < 502; i += 1) finish(`c${i}`);
    log.prune(2_000); // count rule only: 503 terminal tasks, 2 retained, so exactly one unretained task is dropped
    expect(log.terminal("old")).not.toBeNull();
    expect(log.terminal("c0")).not.toBeNull();
    expect(Array.from({ length: 502 }, (_, i) => log.terminal(`c${i}`)).filter(e => e !== null)).toHaveLength(501);
    const later = 1_000 + 31 * 86_400_000;
    log.prune(later);
    expect(log.terminal("old")).not.toBeNull(); // past the 30 day rule, but retained
    expect(log.terminal("c0")).not.toBeNull();
    expect(log.terminal("c7")).toBeNull();
    held.clear();
    log.prune(later);
    expect(log.terminal("old")).toBeNull();
    expect(log.terminal("c0")).toBeNull();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

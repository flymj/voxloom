import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunEventLog, RunEventLogWriteError } from "../src/accounts/personal-tools/run-events/log-store.ts";
import { ParentEventSink } from "../src/accounts/personal-tools/run-events/parent-sink.ts";
test("accept persists batch and terminal waits for drain", () => {
  const root = mkdtempSync(join(tmpdir(), "sink-"));
  try {
    const log = new RunEventLog(root);
    const sink = new ParentEventSink({ log, taskId: "t", userId: "u", isTerminal: () => false });
    return sink.accept({ source: [{ taskId: "t", runRound: 1, sourceSeq: 1 }], events: [{ kind: "stage", code: "tool_batch" }] })
      .then(() => sink.writeTerminal("completed", { producerDrained: false, resultOutputId: undefined }))
      .then(() => { throw new Error("should have refused"); })
      .catch((e) => {
        expect((e as Error).message).toBe("terminal_before_drain");
        return sink.writeTerminal("completed", { producerDrained: true });
      })
      .then(() => { expect(log.readPage("t", 0, 10).events.map(e => e.event.kind)).toEqual(["stage", "terminal"]); });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("log write failure surfaces as unacked error", () => {
  const sink = new ParentEventSink({ log: { appendBatch: () => { throw new RunEventLogWriteError("disk"); } } as never, taskId: "t", userId: "u", isTerminal: () => false });
  expect(sink.accept({ source: [{ taskId: "t", runRound: 1, sourceSeq: 1 }], events: [{ kind: "status", code: "running" }] })).rejects.toThrow(RunEventLogWriteError);
});

test("parent failure preserves the concrete bounded reason", async () => {
 const root = mkdtempSync(join(tmpdir(), "sink-reason-"));
 try {
  const log = new RunEventLog(root);
  const sink = new ParentEventSink({ log, taskId: "t", userId: "u", isTerminal: () => false });
  await sink.writeFinal("failed", { taskStatus: "failed", text: null, reasonCode: "personal_tools_unavailable" });
  expect(log.terminal("t")?.event).toMatchObject({ kind: "terminal", code: "failed", reasonCode: "personal_tools_unavailable" });
 } finally { rmSync(root, { recursive: true, force: true }); }
});

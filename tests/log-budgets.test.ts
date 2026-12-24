import { test, expect } from "bun:test";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, truncateSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendProcessLog, processLogFile, trimLaunchdLog } from "../src/observability/process-log.ts";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";
import { addLogSink, flushRepeatedErrors, log, setLogWriterForTest } from "../src/observability/logger.ts";
import { collectStorage, linuxJournal } from "../src/observability/storage.ts";

test("identical errors coalesce without merging different correlation IDs", () => {
  const lines: string[] = [];
  const restore = setLogWriterForTest(line => lines.push(line));
  try {
    for (const id of ["a", "a", "b", "a"]) log("error", "monitor", "failed", { correlation_id: id });
    expect(lines).toHaveLength(2);
    flushRepeatedErrors(Infinity);
    expect(JSON.parse(lines[2]!)).toMatchObject({ correlation_id: "a", repeated: 2 });
  } finally { restore(); }
});

test("journal reports visible usage and distinguishes errors from empty units", async () => {
  const result = await linuxJournal(async args => args.includes("--disk-usage") ? "Archived and active journals take up 1.2G in the file system."
    : args[0]?.includes("serve") ? "{}\n{}" : args[0]?.includes("console") ? "" : null);
  expect(result.usage).toBe("1.2G");
  expect(result.units.map(unit => unit.count)).toEqual([2, 0, null]);
});

test("storage snapshot returns counts without file paths or contents", async () => {
  const root = mkdtempSync(join(tmpdir(), "snapshot-"));
  try {
    appendProcessLog(root, "secret-text");
    const data = await collectStorage(root);
    expect(data.totals.logs).toBe(statSync(processLogFile(root)).size);
    expect(JSON.stringify(data)).not.toContain("secret-text");
    expect(JSON.stringify(data)).not.toContain(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("oversized structured logs use the same bounded JSON on stderr and in the mirror", () => {
  let stderr = "", mirrored = "";
  const restore = setLogWriterForTest(line => { stderr = line; });
  const remove = addLogSink(line => { mirrored = line; });
  try {
    log("error", "test", "large", { payload: "大".repeat(30000) });
    expect(stderr).toBe(mirrored);
    expect(JSON.parse(stderr).original_bytes).toBeGreaterThan(90000);
    expect(stderr.length).toBeLessThan(512);
  } finally { remove(); restore(); }
});

test("launchd only clears the matching capture and keeps the append descriptor usable", () => {
  const root = mkdtempSync(join(tmpdir(), "capture-"));
  const file = join(root, "out.log");
  const fd = openSync(file, "a");
  try {
    appendProcessLog(root, "大".repeat(30000));
    const mirror = processLogFile(root);
    expect(readFileSync(mirror, "utf8")).toContain("90000 bytes");
    truncateSync(mirror, 4 * 1024 ** 2 - 1);
    appendProcessLog(root, "next");
    expect(existsSync(mirror + ".1")).toBe(true);
    truncateSync(file, 16 * 1024 ** 2);
    trimLaunchdLog(fd, mirror);
    expect(statSync(file).size).toBe(16 * 1024 ** 2);
    trimLaunchdLog(fd, file);
    writeSync(fd, "ok");
    trimLaunchdLog(fd, file);
    expect(readFileSync(file, "utf8")).toBe("ok");
  } finally { closeSync(fd); rmSync(root, { recursive: true, force: true }); }
});

test("event budget spans users and excludes running and retained tasks", () => {
  const root = mkdtempSync(join(tmpdir(), "history-"));
  try {
    let now = 100;
    const log = new RunEventLog(root, { now: () => ++now, retain: id => id === "pin" });
    for (const taskId of ["pin", "run", "old", "new"]) {
      log.appendBatch(taskId, taskId === "new" ? "b" : "a", taskId !== "run", [{
        source: { taskId, runRound: 1, sourceSeq: 1 },
        event: taskId === "run" ? { kind: "status", code: "running" } : { kind: "terminal", code: "completed" },
      }]);
    }
    const size = (suffix: string) => statSync(join(root, "run-events/b/new." + suffix)).size;
    log.prune(now, size("jsonl") + size("meta.json"));
    expect(log.readPage("old", 0, 10).events).toHaveLength(0);
    for (const id of ["run", "pin", "new"]) expect(log.readPage(id, 0, 10).events).toHaveLength(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// tests/run-events-log.test.ts
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunEventLog, RUN_EVENT_MAX_TASKS_PER_USER, RUN_EVENT_RETENTION_DAYS } from "../src/accounts/personal-tools/run-events/log-store.ts";
import type { SourceIdentity, UserRunEvent } from "../src/accounts/personal-tools/run-events/model.ts";
const src = (n: number): SourceIdentity => ({ taskId: "t1", runRound: 1, sourceSeq: n });
const delta = (o: string, d: string): UserRunEvent => ({ kind: "body.delta", outputId: o, delta: d });
test("append assigns read seqs and readPage resumes after cursor", () => {
  const root = mkdtempSync(join(tmpdir(), "rev-"));
  try {
    const log = new RunEventLog(root);
    const written = log.appendBatch("t1", "u1", false, [{ source: src(1), event: { kind: "status", code: "running" } }, { source: src(2), event: delta("o", "ab") }]);
    expect(written.map(e => e.readSeq)).toEqual([1, 2]);
    const page = log.readPage("t1", 1, 10);
    expect(page.events.map(e => e.readSeq)).toEqual([2]);
    expect(page.next).toBeNull();
    expect(log.readPage("t1", 0, 10).events).toHaveLength(2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("final body comes from last commit and survives reopen", () => {
  const root = mkdtempSync(join(tmpdir(), "rev-"));
  try {
    const log = new RunEventLog(root);
    log.appendBatch("t1", "u1", false, [{ source: src(1), event: { kind: "body.commit", outputId: "o", text: "hello" } }]);
    log.markTerminal("t1");
    const again = new RunEventLog(root);
    expect(again.finalBody("t1")).toBe("hello");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("prune keeps unfinished tasks and enforces per-user cap and retention", () => {
  expect(RUN_EVENT_RETENTION_DAYS).toBe(30);
  expect(RUN_EVENT_MAX_TASKS_PER_USER).toBe(500);
  const root = mkdtempSync(join(tmpdir(), "rev-"));
  try {
    const now = 1_000_000;
    const log = new RunEventLog(root, { now: () => now });
    log.appendBatch("old", "u1", false, [{ source: { taskId: "old", runRound: 1, sourceSeq: 1 }, event: { kind: "status", code: "running" } }]);
    log.markTerminal("old");
    log.appendBatch("live", "u1", false, [{ source: { taskId: "live", runRound: 1, sourceSeq: 1 }, event: { kind: "status", code: "running" } }]);
    log.prune(now + (RUN_EVENT_RETENTION_DAYS + 1) * 86_400_000);
    expect(log.readPage("old", 0, 10).expired).toBe(true);
    expect(log.readPage("live", 0, 10).expired).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("read past pruned cursor reports expired not empty", () => {
  const root = mkdtempSync(join(tmpdir(), "rev-"));
  try {
    const log = new RunEventLog(root);
    expect(log.readPage("missing", 5, 10)).toEqual({ events: [], next: null, expired: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("settled progress cannot become a completed final answer without an accepted result",()=>{
 const root=mkdtempSync(join(tmpdir(),"rev-"));
 try {const log=new RunEventLog(root);log.appendBatch("t1","u1",true,[{source:src(1),event:{kind:"body.commit",purpose:"progress",outputId:"p",text:"还在检查"}},{source:src(2),event:{kind:"terminal",code:"completed"}}]);expect(log.finalBody("t1")).toBeNull();expect(log.readPage("t1",0,10).events).toHaveLength(2);}finally{rmSync(root,{recursive:true,force:true});}
});

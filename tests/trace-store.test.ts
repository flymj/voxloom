// Local trace files: one JSON Lines file per personal task.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { PersonalTraceStore, TRACE_STORE_LIMITS } from "../src/trace/trace-store.ts";
import { counterTotal, resetCountersForTest } from "../src/telemetry/process-counters.ts";
import { renderPersonalTrace, runPersonalTrace } from "../src/trace/trace-cli.ts";
import type { TraceStepInput } from "../src/trace/run-trace.ts";

const A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222";
const T1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", T2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const root = () => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "trace-store-"))); roots.push(dir); return dir; };
const step = (kind: string, extra: Partial<TraceStepInput> = {}): TraceStepInput => ({ at: 1_700_000_000_000, origin: "host", kind, level: "info", title: kind, ...extra });

describe("PersonalTraceStore", () => {
  test("one byte budget covers both trace layouts, oldest first", () => {
    const store = new PersonalTraceStore(root());
    store.append(A, T1, [step("old")]);
    const old = store.file(A, T1);
    utimesSync(old, new Date(), new Date(Date.now() - 60000));
    const owner = { ownerKind: "installation", ownerId: "group", fileId: "run" } as const;
    store.appendTo(owner, [step("recent")]);
    const recent = store.ownerFile(owner);
    expect(store.prune(Date.now(), statSync(recent).size)).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(recent)).toBe(true);
  });
  test("appends ordered JSON lines into an owner-only file and pages them back", () => {
    const dir = root(), store = new PersonalTraceStore(dir);
    expect(existsSync(join(dir, "traces"))).toBe(false); // nothing is created until a step is recorded
    store.append(A, T1, [step("task.admitted", { detail: { input: "hello" } }), step("run.dispatch")]);
    store.append(A, T1, [step("task.finished", { level: "error", title: "任务失败：runtime_failed" })]);
    const file = store.file(A, T1);
    expect(file).toBe(join(dir, "traces", "personal", A, `${T1}.jsonl`));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "traces", "personal", A)).mode & 0o777).toBe(0o700);
    const lines = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(lines.map(line => [line.seq, line.kind])).toEqual([[1, "task.admitted"], [2, "run.dispatch"], [3, "task.finished"]]);
    expect(lines[0].time).toBe("2023-11-14T22:13:20.000Z");
    const first = store.read(A, T1, { limit: 2 });
    expect(first).toMatchObject({ nextAfter: 2, hasMore: true, total: 3 });
    expect(first.steps[0]).toEqual({ seq: 1, at: 1_700_000_000_000, origin: "host", kind: "task.admitted", level: "info", title: "task.admitted", detail: { input: "hello" } });
    expect(store.read(A, T1, { after: 2 })).toMatchObject({ steps: [{ seq: 3, level: "error" }], nextAfter: 3, hasMore: false });
    expect(store.read(A, T2)).toEqual({ steps: [], nextAfter: 0, hasMore: false, total: 0 });
    expect(store.read(B, T1).steps).toEqual([]); // another user's directory
  });

  test("a new process continues the sequence; torn lines are skipped, never repaired", () => {
    const dir = root();
    new PersonalTraceStore(dir).append(A, T1, [step("task.admitted"), step("run.dispatch")]);
    const file = new PersonalTraceStore(dir).file(A, T1);
    appendFileSync(file, "{\"seq\":3,\"at\":");
    appendFileSync(file, "\n");
    const reopened = new PersonalTraceStore(dir);
    reopened.append(A, T1, [step("task.finished")]);
    expect(reopened.read(A, T1).steps.map(item => [item.seq, item.kind])).toEqual([[1, "task.admitted"], [2, "run.dispatch"], [3, "task.finished"]]);
  });

  test("serve delivery diagnostics and Console steps share one monotonic sequence across live stores", () => {
    const dir = root();
    const consoleStore = new PersonalTraceStore(dir);
    const serveStore = new PersonalTraceStore(dir, { readonly: true });
    consoleStore.append(A, T1, [step("run.dispatch")]);
    serveStore.append(A, T1, [step("channel.stream_send_failed", { detail: { error_code: "send_rejected" } })]);
    consoleStore.append(A, T1, [step("run.finished")]);
    serveStore.append(A, T1, [step("channel.stream_fallback_failed", { detail: { error_code: "dingtalk_oto_not_allowed" } })]);
    const reader = new PersonalTraceStore(dir, { readonly: true });
    expect(reader.read(A, T1).steps.map(item => [item.seq, item.kind])).toEqual([
      [1, "run.dispatch"], [2, "channel.stream_send_failed"], [3, "run.finished"], [4, "channel.stream_fallback_failed"],
    ]);
    expect(reader.read(A, T1, { after: 2 }).steps.map(item => item.kind)).toEqual(["run.finished", "channel.stream_fallback_failed"]);
  });

  test("concurrent serve and Console processes append every step with a unique sequence", async () => {
    const dir = root();
    const workers = ["channel.stream_send_failed", "run.progress"].map(kind => Bun.spawn([
      process.execPath, join(import.meta.dir, "helpers", "trace-writer-process.ts"), dir, A, T1, kind, "60",
    ], { stdin: "pipe", stdout: "pipe", stderr: "pipe" }));
    await Promise.all(workers.map(async worker => {
      const reader = worker.stdout.getReader();
      const ready = await reader.read();
      expect(new TextDecoder().decode(ready.value)).toBe("ready\n");
      reader.releaseLock();
    }));
    for (const worker of workers) { worker.stdin.write("start"); worker.stdin.end(); }
    const results = await Promise.all(workers.map(async worker => ({ exit: await worker.exited, stderr: await new Response(worker.stderr).text() })));
    expect(results).toEqual([{ exit: 0, stderr: "" }, { exit: 0, stderr: "" }]);
    const page = new PersonalTraceStore(dir, { readonly: true }).read(A, T1);
    expect(page.steps).toHaveLength(120);
    expect(page.steps.map(item => item.seq)).toEqual(Array.from({ length: 120 }, (_, index) => index + 1));
    expect(page.steps.filter(item => item.kind === "channel.stream_send_failed")).toHaveLength(60);
    expect(page.steps.filter(item => item.kind === "run.progress")).toHaveLength(60);
  });

  test("a trace stops growing at its cap with one final marker", () => {
    const store = new PersonalTraceStore(root(), { maxSteps: 5 });
    for (let index = 0; index < 20; index++) store.append(A, T1, [step("model.requested")]);
    const steps = store.read(A, T1).steps;
    expect(steps).toHaveLength(5);
    expect(steps.at(-1)).toMatchObject({ seq: 5, kind: "trace.truncated", level: "warn" });
  });

  test("masks apply on the way in; unusable steps and ids are ignored without throwing", () => {
    const dir = root(), store = new PersonalTraceStore(dir, { masks: [[dir, "$DATA_ROOT"]] });
    store.append(A, T1, [step("run.error", { title: `cannot open ${dir}/x`, detail: { message: `ENOENT ${dir}/control`, authorization: "Bearer abcdefgh12345678" } }), step("Bad Kind")]);
    store.append("../../etc", T1, [step("task.admitted")]);
    store.append(A, "not-a-uuid", [step("task.admitted")]);
    const text = readFileSync(store.file(A, T1), "utf8");
    expect(text).not.toContain(dir); expect(text).not.toContain("abcdefgh12345678"); expect(text).toContain("$DATA_ROOT/control");
    expect(store.read(A, T1).total).toBe(1);
    expect(() => store.file("../../etc", T1)).toThrow("trace_id_invalid");
    expect(store.list().map(item => item.taskId)).toEqual([T1]);
  });

  test("files past the retention window are removed when a store opens", () => {
    const dir = root(), store = new PersonalTraceStore(dir);
    store.append(A, T1, [step("task.admitted")]); store.append(A, T2, [step("task.admitted")]);
    const old = (Date.now() - TRACE_STORE_LIMITS.retentionMs - 60_000) / 1000;
    utimesSync(store.file(A, T1), old, old);
    const reopened = new PersonalTraceStore(dir);
    expect(reopened.list(A).map(item => item.taskId)).toEqual([T2]);
    // A read-only reader (the CLI) never prunes.
    utimesSync(store.file(A, T2), old, old);
    expect(new PersonalTraceStore(dir, { readonly: true }).list(A).map(item => item.taskId)).toEqual([T2]);
  });
});

describe("voxloom personal trace", () => {
  test("lists traces and prints one task's steps without creating anything", () => {
    const dir = root();
    expect(runPersonalTrace({ root: dir })).toEqual({ kind: "list", traces: [] });
    expect(existsSync(join(dir, "traces"))).toBe(false);
    const store = new PersonalTraceStore(dir);
    store.append(A, T1, [step("task.admitted", { detail: { input: "hello" } }), step("run.failed", { origin: "runtime", level: "error", title: "运行失败：provider_stream_failed", detail: { code: "provider_stream_failed" } })]);
    writeFileSync(join(dir, "traces", "personal", A, "notes.txt"), "ignored");
    const list = runPersonalTrace({ root: dir });
    expect(list.kind === "list" && list.traces.map(item => [item.userId, item.taskId])).toEqual([[A, T1]]);
    expect(renderPersonalTrace(list)).toContain(store.file(A, T1));
    const report = runPersonalTrace({ root: dir, taskId: T1 });
    expect(report).toMatchObject({ kind: "trace", taskId: T1, userId: A, total: 2, hasMore: false });
    const text = renderPersonalTrace(report);
    expect(text).toContain("共 2 步，时间为 UTC"); expect(text).toContain("✗ runtime  run.failed"); expect(text).toContain("{\"code\":\"provider_stream_failed\"}");
    const errors = runPersonalTrace({ root: dir, taskId: T1, errorsOnly: true });
    expect(errors.kind === "trace" && errors.steps.map(item => item.kind)).toEqual(["run.failed"]);
    expect(() => runPersonalTrace({ root: dir, taskId: T2 })).toThrow("no trace recorded for this task");
    expect(() => runPersonalTrace({ root: dir, taskId: T1, userId: B })).toThrow("no trace recorded for this task");
  });
});

describe("generalised owners, correlation id and append failures", () => {
  const INST = "inst-1", CORR = "corr_0123456789abcdef";
  const owner = { ownerKind: "installation" as const, ownerId: INST, fileId: CORR };

  test("an installation owner writes traces/installations/<id>/<correlation>.jsonl; the personal layout is untouched", () => {
    const dir = root(), store = new PersonalTraceStore(dir);
    store.appendTo(owner, [step("run.prepared"), step("run.dispatch")], { correlationId: CORR });
    store.append(A, T1, [step("task.admitted")]);
    const file = store.ownerFile(owner);
    expect(file).toBe(join(dir, "traces", "installations", INST, `${CORR}.jsonl`));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "traces", "installations", INST)).mode & 0o777).toBe(0o700);
    expect(store.readFrom(owner, { limit: 1 })).toMatchObject({ steps: [{ seq: 1, kind: "run.prepared" }], hasMore: true, total: 2 });
    expect(store.listOwners("installation", INST).map(item => [item.ownerId, item.fileId])).toEqual([[INST, CORR]]);
    expect(store.list().map(item => item.taskId)).toEqual([T1]); // the CLI/HTTP reader sees personal files only
    expect(store.file(A, T1)).toBe(join(dir, "traces", "personal", A, `${T1}.jsonl`));
    expect(() => store.ownerFile({ ownerKind: "installation", ownerId: "../x", fileId: CORR })).toThrow("trace_id_invalid");
    expect(() => store.ownerFile({ ownerKind: "user", ownerId: INST, fileId: CORR })).toThrow("trace_id_invalid");
  });

  test("every line carries correlation_id when given; readers never return it", () => {
    const dir = root(), store = new PersonalTraceStore(dir);
    store.append(A, T1, [step("task.admitted"), step("run.dispatch")], { correlationId: CORR });
    store.append(A, T1, [step("task.finished")]);
    const lines = readFileSync(store.file(A, T1), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(lines.map(line => line.correlation_id)).toEqual([CORR, CORR, undefined]);
    expect(store.read(A, T1).steps.map(item => item.seq)).toEqual([1, 2, 3]);
    expect(Object.keys(store.read(A, T1).steps[0]!)).not.toContain("correlation_id");
  });

  test("a failed append is counted, logged once a minute per file, and never thrown", () => {
    resetCountersForTest();
    const dir = root(), store = new PersonalTraceStore(dir);
    const written: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    (process.stderr as { write: unknown }).write = (chunk: unknown) => { written.push(String(chunk)); return true; };
    try {
      store.append("not-a-uuid", T1, [step("task.admitted")]);
      store.append("not-a-uuid", T1, [step("task.admitted")]);
      // A held write lock turns into lock_busy after the 250 ms wait.
      mkdirSync(join(dir, "traces", "personal"), { recursive: true });
      const holder = new Database(join(dir, "traces", "personal", ".append-lock.sqlite"), { create: true });
      holder.exec("BEGIN IMMEDIATE");
      try { store.append(A, T2, [step("task.admitted")]); } finally { holder.exec("ROLLBACK"); holder.close(); }
    } finally { (process.stderr as { write: unknown }).write = original; }
    expect(counterTotal("trace.append_failed")).toBe(3);
    const lines = written.filter(text => text.includes("trace.append_failed")).map(text => JSON.parse(text));
    expect(lines).toHaveLength(2); // the second invalid-id failure is rate limited
    expect(lines.map(line => line.reason)).toEqual(["id_invalid", "lock_busy"]);
    expect(lines[1]).toMatchObject({ kind: "trace.append_failed", owner: `user/${A}`, file: `user/${A}/${T2}` });
    expect(existsSync(store.file(A, T2))).toBe(false);
  });
});

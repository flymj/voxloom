import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunLogStore } from "../src/runtime/run-log-store.ts";
import { OpsRunLogCapture } from "../src/ops/run-log-capture.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(maxRunBytes = 8 * 1024 * 1024) {
  // The store walks every path component and refuses symlinks; on macOS the
  // tmpdir itself is one, so resolve it exactly like the archive's own tests.
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ops-log-capture-")); roots.push(root);
  const identity = { provider: "board", installationId: "install-a", bindingEpoch: 2, agentId: "agent-a", taskId: "task-a", runId: "run-a" };
  const store = new RunLogStore({ accountDataRoot: root, knownSecrets: ["test-secret-never-persist"], maxRunBytes });
  const capture = new OpsRunLogCapture({ store, identity, targetIds: ["host-a"], now: () => 1234 });
  const call = { run_id: "run-a", canonical_call_id: "call-a", attempt_id: "attempt-a", target_id: "host-a" };
  const text = () => [...store.export(identity).events].map(event => event.content).join("");
  return { root, identity, store, capture, call, text };
}
const logRef = "remote-exec-log:10000000-0000-4000-8000-000000000001";

test("captures untruncated stdout and stderr into an independently scoped protected archive", () => {
  const f = fixture();
  f.capture.recordHostEvent({ source: "runtime-journal", eventId: "prompt", timestamp: 1234, content: "Prompt: inspect service" });
  const writer = f.capture.open(f.call, logRef);
  writer.append({ ...f.call, sequence: 1, kind: "prepared" });
  writer.append({ ...f.call, sequence: 2, kind: "spawned" });
  const output = "FIRST:" + "x".repeat(90_000) + ":MIDDLE:" + "y".repeat(90_000) + ":LAST";
  writer.append({ ...f.call, sequence: 3, kind: "stdout", bytes: new TextEncoder().encode(output) });
  writer.append({ ...f.call, sequence: 4, kind: "stderr", bytes: new TextEncoder().encode("stderr-tail") });
  writer.append({ ...f.call, sequence: 5, kind: "exit", exit_code: 0 });
  writer.append({ ...f.call, sequence: 6, kind: "terminal", outcome: "completed" });
  expect(f.capture.finish().status).toBe("complete");
  expect(f.text()).toContain(output); expect(f.text()).toContain("stderr-tail");
  expect(f.capture.references()).toEqual([logRef]);
});

test("streaming UTF-8 decoding preserves split scalars separately for each call and stream", () => {
  const f = fixture(); const a = f.capture.open(f.call, logRef);
  const other = { ...f.call, canonical_call_id: "call-b", attempt_id: "attempt-b" };
  const b = f.capture.open(other, "remote-exec-log:20000000-0000-4000-8000-000000000002");
  const rocket = new TextEncoder().encode("火箭🚀");
  a.append({ ...f.call, sequence: 1, kind: "stdout", bytes: rocket.slice(0, 8) });
  b.append({ ...other, sequence: 1, kind: "stdout", bytes: new TextEncoder().encode("another-call") });
  a.append({ ...f.call, sequence: 2, kind: "stderr", bytes: new TextEncoder().encode("error") });
  a.append({ ...f.call, sequence: 3, kind: "stdout", bytes: rocket.slice(8) });
  a.append({ ...f.call, sequence: 4, kind: "terminal", outcome: "completed" });
  b.append({ ...other, sequence: 2, kind: "terminal", outcome: "completed" });
  f.capture.finish();
  const stdout = [...f.store.export(f.identity).events].filter(e => e.callId === "call-a" && e.stream === "stdout").map(e => e.content).join("");
  expect(stdout).toBe("火箭🚀");
});

test("split secrets never survive redaction in persisted observable output", () => {
  const f = fixture(); const writer = f.capture.open(f.call, logRef);
  writer.append({ ...f.call, sequence: 1, kind: "stdout", bytes: new TextEncoder().encode("test-secret-") });
  writer.append({ ...f.call, sequence: 2, kind: "stderr", bytes: new TextEncoder().encode("unrelated") });
  writer.append({ ...f.call, sequence: 3, kind: "stdout", bytes: new TextEncoder().encode("never-persist") });
  writer.append({ ...f.call, sequence: 4, kind: "terminal", outcome: "completed" });
  f.capture.finish(); expect(f.text()).not.toContain("test-secret-never-persist");
  expect(f.text()).not.toContain("test-secret-"); expect(f.text()).not.toContain("never-persist");
});

test("no terminal or lost transport keeps capture incomplete rather than inventing completeness", () => {
  const f = fixture(); const writer = f.capture.open(f.call, logRef);
  writer.append({ ...f.call, sequence: 1, kind: "stdout", bytes: new TextEncoder().encode("known prefix") });
  expect(f.capture.finish().status).toBe("incomplete");
  expect(f.text()).toContain("known prefix");
  expect(() => f.capture.open(f.call, logRef)).toThrow();
});

test("complete observable capture is independent of a witnessed nonzero execution exit", () => {
  const f = fixture(); const writer = f.capture.open(f.call, logRef);
  writer.append({ ...f.call, sequence: 1, kind: "exit", exit_code: 3 });
  writer.append({ ...f.call, sequence: 2, kind: "terminal", outcome: "failed", reason: "remote_execution_exit_nonzero" });
  expect(f.capture.finish().status).toBe("complete");
});

test("invalid or truncated UTF-8 is an explicit capture failure, never silent replacement", () => {
  for (const data of [new Uint8Array([255]), new Uint8Array([240, 159])]) {
    const f = fixture(); const writer = f.capture.open(f.call, logRef);
    expect(() => {
      writer.append({ ...f.call, sequence: 1, kind: "stdout", bytes: data });
      writer.append({ ...f.call, sequence: 2, kind: "terminal", outcome: "completed" });
    }).toThrow("ops_log_capture_failed");
    expect(f.store.manifest(f.identity).status).toBe("incomplete");
  }
});

test("run/call/attempt/target identity, sequencing and post-terminal writes fail closed", () => {
  const f = fixture();
  expect(() => f.capture.open({ ...f.call, run_id: "foreign" }, logRef)).toThrow();
  expect(() => f.capture.open({ ...f.call, target_id: "foreign" }, logRef)).toThrow();
  const writer = f.capture.open(f.call, logRef);
  expect(() => f.capture.open(f.call, logRef)).toThrow();
  expect(() => writer.append({ ...f.call, canonical_call_id: "foreign", sequence: 1, kind: "prepared" })).toThrow();
  expect(f.store.manifest(f.identity).status).toBe("incomplete");
});

test("a quota that cannot even hold the manifest refuses to start capture", () => {
  expect(() => fixture(256)).toThrow("RUN_LIMIT");
});

test("quota failure keeps earlier data and prevents all later calls from starting", () => {
  // Sized so the startup receipt and one small chunk fit, while the next chunk
  // exceeds the run budget: the archive must keep the earlier durable bytes.
  const f = fixture(32_000); const writer = f.capture.open(f.call, logRef);
  // The trailing text must not be an ambiguous secret prefix: the redactor holds
  // back an unresolved tail and an incomplete seal flushes it masked, which is the
  // intended conservative behavior rather than a capture defect.
  writer.append({ ...f.call, sequence: 1, kind: "stdout", bytes: new TextEncoder().encode("early-data") });
  expect(() => writer.append({ ...f.call, sequence: 2, kind: "stdout", bytes: new TextEncoder().encode("x".repeat(64_000)) })).toThrow("ops_log_capture_failed");
  expect(f.text()).toContain("early-data");
  expect(f.store.manifest(f.identity).status).toBe("incomplete");
  expect(() => f.capture.open({ ...f.call, canonical_call_id: "call-b" }, "remote-exec-log:20000000-0000-4000-8000-000000000002")).toThrow();
  expect(f.capture.finish().status).toBe("incomplete");
});

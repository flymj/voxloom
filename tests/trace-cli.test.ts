import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { renderCorrelationTrace, runPersonalTraceByCorrelation } from "../src/trace/trace-cli.ts";
import { PersonalTraceStore } from "../src/trace/trace-store.ts";
import { bumpCounter, resetCountersForTest } from "../src/telemetry/process-counters.ts";

const roots: string[] = [];
afterEach(() => { resetCountersForTest(); for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

function seed() {
  const root = mkdtempSync(join(tmpdir(), "trace-cli-")); roots.push(root);
  const user = randomUUID(), task = randomUUID();
  const ledger = ChannelTaskLedger.open(root);
  const { intakeId } = ledger.submitIntake({
    provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "c", installationId: "inst-7", conversationId: "cid", conversationKind: "group",
    messageId: "m-1", inboxId: "ib", correlationId: "corr-t", sender: { clientId: "a", corpId: "b", subjectKind: "staff", subjectId: "s", displayName: "A" },
    agentOwnerId: randomUUID(), agentId: "assistant", agentRevision: 1, text: "hi",
  });
  ledger.claimIntake("o", { limit: 5, staleAfterMs: 1000 });
  ledger.settleIntake("o", intakeId, { outcome: "task", userId: user, requestId: task });
  ledger.close();
  const traces = new PersonalTraceStore(root);
  traces.append(user, task, [{ at: 1, origin: "host", kind: "task.admitted", level: "info", title: "admitted" }], { correlationId: "corr-t" });
  traces.appendTo({ ownerKind: "installation", ownerId: "inst-7", fileId: "corr-t" }, [{ at: 2, origin: "host", kind: "channel.delivered", level: "info", title: "delivered", detail: { delivery_id: "d1" } }], { correlationId: "corr-t" });
  return { root, user, task };
}

test("--correlation finds the personal task trace and the installation file of one message", () => {
  const { root, user, task } = seed();
  const report = runPersonalTraceByCorrelation({ root, correlationId: "corr-t" });
  expect(report.files.map(f => [f.layout, f.ownerId, f.fileId])).toEqual([["personal", user, task], ["installation", "inst-7", "corr-t"]]);
  expect(report.files[1]!.steps[0]!.detail).toEqual({ delivery_id: "d1" });
  const text = renderCorrelationTrace(report);
  expect(text).toContain("task.admitted");
  expect(text).toContain("channel.delivered");
});

test("the trace.append_failed counter is shown, and an unknown correlation id finds nothing", () => {
  const { root } = seed();
  bumpCounter("trace.append_failed", { reason: "lock_busy" });
  bumpCounter("trace.append_failed", { reason: "enoent" });
  const report = runPersonalTraceByCorrelation({ root, correlationId: "nope" });
  expect(report.files).toEqual([]);
  expect(report.traceAppendFailed).toBe(2);
  expect(renderCorrelationTrace(report)).toContain("trace.append_failed（本进程计数）：2");
});

test("the CLI route accepts --correlation", async () => {
  const { root } = seed();
  const { runCli } = await import("../src/cli.ts");
  const result = await runCli(["--data-dir", root, "personal", "trace", "--correlation", "corr-t"]);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("channel.delivered");
});

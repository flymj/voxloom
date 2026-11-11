import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";
import { StreamDeliveryPump, type StreamDeliveryPumpPorts } from "../src/dispatch/stream-pump.ts";
import { dingtalkTaskCardAdapter } from "./helpers/dingtalk-task-card-fixture.ts";

const verdict = { verifiedAt: 1, connectionId: "c", templateId: "tpl", createIdempotent: true, resumeUpdateByStreamId: true, terminalRetryOk: true, isolatesStaleUpdates: false, maxUpdateChars: 32768, minUpdateIntervalMs: 1000, notes: "synthetic" };
const cleanFacts = () => ({ conversationKind: "group" as const, publicGroupResult: true, tainted: false, epoch: 1, approvalActive: true, recipientAddressable: false });

interface HarnessOptions {
  summarizeAnswer?: StreamDeliveryPumpPorts["summarizeAnswer"];
  /** undefined = default signed report link; null = no report port at all. */
  reportUrl?: StreamDeliveryPumpPorts["reportUrl"] | null;
  artifactLinks?: StreamDeliveryPumpPorts["artifactLinks"];
  rejectFinalUpdates?: boolean;
  visibility?: StreamDeliveryPumpPorts["visibility"];
}

function harness(options: HarnessOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), "vox-pump-summary-"));
  const ledger = ChannelTaskLedger.open(root), log = new RunEventLog(root);
  let time = 1000;
  const listeners = new Set<() => void>();
  const now = Object.assign(() => time, { subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; } });
  const { adapter, api } = dingtalkTaskCardAdapter({ now, beforeUpdate: () => { time += 1000; for (const listener of listeners) listener(); }, taskCardVerdict: verdict });
  if (options.rejectFinalUpdates) api.rejectFinalUpdates = true;
  const userId = crypto.randomUUID();
  const { intakeId } = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "c",
    installationId: "inst", conversationId: "group", conversationKind: "group", messageId: "question", sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff", displayName: "Test" },
    agentOwnerId: userId, agentId: "agent", agentRevision: 1, text: "Analyze" });
  ledger.ensureStreamRecord({ streamId: intakeId, intakeId, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID,
    connectionId: "c", conversationId: "group", conversationKind: "group", recipient: null, mode: "streaming" });
  const reportUrl = options.reportUrl === undefined ? (taskId: string) => `https://console.example.test/reports/${taskId}?key=signed` : options.reportUrl;
  const pump = new StreamDeliveryPump({
    ledger, log, now, consoleUrl: "https://console.example.test/",
    ...(reportUrl === null ? {} : { reportUrl }),
    ...(options.artifactLinks === undefined ? {} : { artifactLinks: options.artifactLinks }),
    ...(options.summarizeAnswer === undefined ? {} : { summarizeAnswer: options.summarizeAnswer }),
    send: {
      capabilities: id => ({ ...adapter.capabilities(id), isolatesStaleUpdates: false }),
      startStream: input => adapter.startStream(input), updateStream: input => adapter.updateStream(input), sendFinalized: input => adapter.sendFinalized(input),
      sendPlain: (_streamId, target, text) => adapter.sendPlain(target, { format: "markdown", text }),
    },
    visibility: options.visibility ?? (() => cleanFacts()),
  });
  async function tick() { time += 1000; for (const listener of listeners) listener(); await Bun.sleep(0); }
  async function fire(ms: number) { time += ms; for (const listener of listeners) listener(); await Bun.sleep(2); }
  function draft() {
    log.appendBatch(intakeId, userId, false, [{ source: { taskId: intakeId, runRound: 1, sourceSeq: 1 }, event: { kind: "body.commit", outputId: "draft", text: "Starting answer" } }]);
    ledger.publishStreamVersion(intakeId, 1, "draft");
  }
  function final(answer: string) {
    log.appendBatch(intakeId, userId, true, [
      { source: { taskId: intakeId, runRound: 1, sourceSeq: 2 }, event: { kind: "body.commit", outputId: "result", text: answer } },
      { source: { taskId: intakeId, runRound: 1, sourceSeq: 3 }, event: { kind: "terminal", code: "completed", resultOutputId: "result" } },
    ]);
    ledger.publishStreamVersion(intakeId, 2, "final"); ledger.markStreamTerminal(intakeId, 2);
  }
  async function cleanup() { pump.stop(); await adapter.disconnect("c"); ledger.close(); rmSync(root, { recursive: true, force: true }); }
  return { ledger, api, pump, intakeId, tick, fire, draft, final, cleanup };
}

test("a long terminal card shows the model digest and one report link with no continuation messages", async () => {
  let calls = 0;
  const h = harness({ summarizeAnswer: async () => { calls += 1; return "服务已恢复，根因是认证过期，重新授权即可。"; } });
  try {
    h.draft(); h.pump.start(); await h.tick();
    h.final("BEGIN\n" + "详细证据。\n".repeat(400) + "END");
    await h.tick(); await h.tick(); await Bun.sleep(20);
    expect(calls).toBe(1);
    expect(h.api.createdCards).toHaveLength(1);
    const card = String(h.api.terminalPatches.at(-1)?.content ?? "");
    expect(card).toContain("服务已恢复，根因是认证过期，重新授权即可。");
    expect(card).toContain("以上为重点结论");
    expect(card).toContain("打开完整报告");
    expect(card).toContain(`https://console.example.test/reports/${h.intakeId}?key=signed`);
    expect(card).not.toContain("END");
    expect(card.length).toBeLessThan(1600);
    expect(h.api.updates.at(-1)).toMatchObject({ full: true, final: true });
    expect(h.api.plainMessages).toHaveLength(0);
    expect(h.ledger.streamRecord(h.intakeId)).toMatchObject({ ackedVersion: 2, fallbackState: "none", degraded: false });
  } finally { await h.cleanup(); }
});

test("when the digest port returns null the card keeps the mechanical head and the report link", async () => {
  const h = harness({ summarizeAnswer: async () => null });
  try {
    h.draft(); h.pump.start(); await h.tick();
    h.final("HEADMARKER\n" + "文".repeat(2000) + "\nEND");
    await h.tick(); await h.tick(); await Bun.sleep(20);
    const card = String(h.api.terminalPatches.at(-1)?.content ?? "");
    expect(card).toContain("HEADMARKER");
    expect(card).toContain("以上为重点结论");
    expect(card).toContain(`https://console.example.test/reports/${h.intakeId}?key=signed`);
    expect(card).not.toContain("END");
    expect(h.api.plainMessages).toHaveLength(0);
  } finally { await h.cleanup(); }
});

test("a digest port failure degrades to the mechanical head without breaking the card", async () => {
  const h = harness({ summarizeAnswer: async () => { throw new Error("summary model offline"); } });
  try {
    h.draft(); h.pump.start(); await h.tick();
    h.final("HEADMARKER\n" + "文".repeat(2000) + "\nEND");
    await h.tick(); await h.tick(); await Bun.sleep(20);
    const card = String(h.api.terminalPatches.at(-1)?.content ?? "");
    expect(card).toContain("HEADMARKER");
    expect(card).toContain("以上为重点结论");
    expect(card).toContain(`https://console.example.test/reports/${h.intakeId}?key=signed`);
    expect(h.api.plainMessages).toHaveLength(0);
    expect(h.ledger.streamRecord(h.intakeId)).toMatchObject({ ackedVersion: 2, fallbackState: "none" });
  } finally { await h.cleanup(); }
});

test("an artifact report card uses the digest as its key answer", async () => {
  const h = harness({
    reportUrl: null,
    artifactLinks: () => [{ label: "打开产物 report.md", url: "https://console.example.test/artifacts/u/8373918d-5819-4739-9c62-edd661706701?key=signed", report: true }],
    summarizeAnswer: async () => "需要修复 A，证据已归档。",
  });
  try {
    h.draft(); h.pump.start(); await h.tick();
    h.final("结论：需要修复 A。\n\n" + "详细证据。".repeat(300) + "\nTAIL-MARKER");
    await h.tick(); await h.tick(); await Bun.sleep(20);
    const card = String(h.api.terminalPatches.at(-1)?.content ?? "");
    expect(card).toContain("需要修复 A，证据已归档。");
    expect(card).toContain("重点摘要，完整报告见下方产物");
    expect(card).toContain("https://console.example.test/artifacts/u/8373918d-5819-4739-9c62-edd661706701?key=signed");
    expect(card).not.toContain("TAIL-MARKER");
    expect(card.length).toBeLessThan(1400);
    expect(h.api.plainMessages).toHaveLength(0);
  } finally { await h.cleanup(); }
});

test("a rejected terminal card prepends the cached digest to the lossless fallback and calls the model once", async () => {
  let calls = 0;
  const h = harness({ rejectFinalUpdates: true, summarizeAnswer: async () => { calls += 1; return "重点：重新授权即可恢复。"; } });
  try {
    h.draft(); h.pump.start(); await h.tick();
    h.final("BEGIN\n" + "答".repeat(1200) + "END");
    for (let attempt = 0; attempt < 14; attempt += 1) await h.fire(31_000);
    await Bun.sleep(20);
    expect(calls).toBe(1);
    expect(h.api.createdCards).toHaveLength(1);
    const delivered = h.api.plainMessages.map(message => message.text).join("\n");
    expect(delivered).toContain("【要点】重点：重新授权即可恢复。");
    expect(delivered).toContain("打开完整报告");
    expect(delivered).toContain(`https://console.example.test/reports/${h.intakeId}?key=signed`);
    expect(delivered).toContain("BEGIN");
    expect(delivered).toContain("END");
    expect(delivered).toContain("（完整回答");
    expect(h.ledger.streamRecord(h.intakeId)).toMatchObject({ fallbackState: "sent" });
  } finally { await h.cleanup(); }
});

test("a digest that resolves after visibility is revoked never leaks the private answer", async () => {
  let facts = cleanFacts();
  const h = harness({
    visibility: () => facts,
    summarizeAnswer: async () => { facts = { ...facts, approvalActive: false }; return "私密摘要"; },
  });
  try {
    h.draft(); h.pump.start(); await h.tick();
    h.final("PRIVATE_ANSWER\n" + "Private account details\n".repeat(200));
    await h.tick(); await h.tick(); await Bun.sleep(20);
    expect(h.api.updates.some(update => update.content.includes("PRIVATE_ANSWER"))).toBe(false);
    expect(h.api.updates.some(update => update.content.includes("私密摘要"))).toBe(false);
    expect(h.api.updates.at(-1)?.content).toContain("控制台");
    expect(h.api.updates.at(-1)?.final).toBe(true);
    expect(h.api.plainMessages).toHaveLength(0);
    expect(h.ledger.publicReply(h.intakeId)).toBeNull();
  } finally { await h.cleanup(); }
});

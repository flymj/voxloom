import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";
import { StreamDeliveryPump } from "../src/dispatch/stream-pump.ts";
import { dingtalkTaskCardAdapter } from "./helpers/dingtalk-task-card-fixture.ts";

test.each([0, 2000])("a shared group answer exceeding 3000 characters finishes the same card with %d ms per request", async (requestMs) => {
  const root = mkdtempSync(join(tmpdir(), "vox-long-group-"));
  const ledger = ChannelTaskLedger.open(root), log = new RunEventLog(root);
  let time = 1000;
  const listeners = new Set<() => void>();
  const now = Object.assign(() => time, { subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; } });
  const { adapter, api } = dingtalkTaskCardAdapter({ now, beforeUpdate: () => { time += requestMs; for (const listener of listeners) listener(); }, taskCardVerdict: { verifiedAt: 1, connectionId: "c", templateId: "tpl",
    createIdempotent: true, resumeUpdateByStreamId: true, terminalRetryOk: true, isolatesStaleUpdates: false, maxUpdateChars: 3000, minUpdateIntervalMs: 1000, notes: "synthetic" } });
  const userId = crypto.randomUUID();
  const { intakeId } = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "c",
    installationId: "inst", conversationId: "group", conversationKind: "group", messageId: "question", sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff", displayName: "Test" },
    agentOwnerId: userId, agentId: "agent", agentRevision: 1, text: "Analyze the failed pipeline" });
  ledger.ensureStreamRecord({ streamId: intakeId, intakeId, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID,
    connectionId: "c", conversationId: "group", conversationKind: "group", recipient: null, mode: "streaming" });
  const pump = new StreamDeliveryPump({ ledger, log, now, consoleUrl: "https://console.example.test/", send: {
    capabilities: id => ({ ...adapter.capabilities(id), isolatesStaleUpdates: false }),
    startStream: input => adapter.startStream(input), updateStream: input => adapter.updateStream(input), sendFinalized: input => adapter.sendFinalized(input),
  }, visibility: () => ({ conversationKind: "group", publicGroupResult: true, tainted: false, epoch: 1, approvalActive: true, recipientAddressable: false }) });
  async function tick() { time += 1000; for (const listener of listeners) listener(); await Bun.sleep(0); }
  try {
    log.appendBatch(intakeId, userId, false, [{ source: { taskId: intakeId, runRound: 1, sourceSeq: 1 }, event: { kind: "body.commit", outputId: "draft", text: "Starting answer" } }]);
    ledger.publishStreamVersion(intakeId, 1, "draft");
    pump.start(); await tick();
    const answer = "BEGIN\n" + "完整的流水失败分析🙂\n".repeat(600) + "END";
    log.appendBatch(intakeId, userId, true, [
      { source: { taskId: intakeId, runRound: 1, sourceSeq: 2 }, event: { kind: "body.commit", outputId: "result", text: answer } },
      { source: { taskId: intakeId, runRound: 1, sourceSeq: 3 }, event: { kind: "terminal", code: "completed", resultOutputId: "result" } },
    ]);
    ledger.publishStreamVersion(intakeId, 2, "final"); ledger.markStreamTerminal(intakeId, 2);
    await tick(); await tick();
    expect(api.createdCards).toHaveLength(1);
    expect(api.createdCards[0]).toMatchObject({ streamId: intakeId, space: "dtv1.card//IM_GROUP.group" });
    expect(api.updates.every(update => update.streamId === intakeId && update.content.length <= 3000)).toBe(true);
    const rendered = api.updates.reduce((body, update) => update.full ? update.content : body + update.content, "Starting answer");
    expect(rendered).toContain(answer);
    expect(rendered).toContain("https://console.example.test/#tasks/");
    expect(api.updates.at(-1)?.final).toBe(true);
    expect(ledger.streamRecord(intakeId)).toMatchObject({ ackedVersion: 2, fallbackState: "none", degraded: false });
    expect(ledger.pendingStreamIds()).toEqual([]);
  } finally { pump.stop(); await adapter.disconnect("c"); ledger.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a group answer above the card body limit becomes a summary plus one Markdown file", async () => {
  const root = mkdtempSync(join(tmpdir(), "vox-long-group-file-"));
  const ledger = ChannelTaskLedger.open(root), log = new RunEventLog(root);
  let time = 1000;
  const listeners = new Set<() => void>();
  const now = Object.assign(() => time, { subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; } });
  const { adapter, api } = dingtalkTaskCardAdapter({ now, beforeUpdate: () => { time += 1000; for (const listener of listeners) listener(); }, taskCardVerdict: { verifiedAt: 1, connectionId: "c", templateId: "tpl",
    createIdempotent: true, resumeUpdateByStreamId: true, terminalRetryOk: true, isolatesStaleUpdates: false, maxUpdateChars: 32768, minUpdateIntervalMs: 1000, notes: "synthetic" } });
  const userId = crypto.randomUUID();
  const files: Array<{ streamId: string; filename: string; contentType: string; data: Uint8Array }> = [];
  const { intakeId } = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "c",
    installationId: "inst", conversationId: "group", conversationKind: "group", messageId: "question", sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff", displayName: "Test" },
    agentOwnerId: userId, agentId: "agent", agentRevision: 1, text: "Analyze the failed pipeline" });
  ledger.ensureStreamRecord({ streamId: intakeId, intakeId, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID,
    connectionId: "c", conversationId: "group", conversationKind: "group", recipient: null, mode: "streaming" });
  const pump = new StreamDeliveryPump({ ledger, log, now, consoleUrl: "https://console.example.test/", send: {
    capabilities: id => ({ ...adapter.capabilities(id), isolatesStaleUpdates: false }),
    startStream: input => adapter.startStream(input), updateStream: input => adapter.updateStream(input), sendFinalized: input => adapter.sendFinalized(input),
    sendFile: async (streamId, input) => { files.push({ streamId, filename: input.filename, contentType: input.contentType, data: input.data }); return { providerMessageId: "file", mode: "proactive" }; },
  }, visibility: () => ({ conversationKind: "group", publicGroupResult: true, tainted: false, epoch: 1, approvalActive: true, recipientAddressable: false }) });
  async function tick() { time += 1000; for (const listener of listeners) listener(); await Bun.sleep(0); }
  try {
    log.appendBatch(intakeId, userId, false, [{ source: { taskId: intakeId, runRound: 1, sourceSeq: 1 }, event: { kind: "body.commit", outputId: "draft", text: "Starting answer" } }]);
    ledger.publishStreamVersion(intakeId, 1, "draft");
    pump.start(); await tick();
    const answer = "BEGIN\n" + "文".repeat(16385 - "BEGIN\n".length - "END".length) + "END";
    expect(answer.length).toBe(16385);
    log.appendBatch(intakeId, userId, true, [
      { source: { taskId: intakeId, runRound: 1, sourceSeq: 2 }, event: { kind: "body.commit", outputId: "result", text: answer } },
      { source: { taskId: intakeId, runRound: 1, sourceSeq: 3 }, event: { kind: "terminal", code: "completed", resultOutputId: "result" } },
    ]);
    ledger.publishStreamVersion(intakeId, 2, "final"); ledger.markStreamTerminal(intakeId, 2);
    await tick(); await tick(); await Bun.sleep(10);
    expect(api.createdCards).toHaveLength(1);
    const rendered = api.updates.reduce((body, update) => update.full ? update.content : body + update.content, "");
    expect(rendered).toContain("BEGIN");
    expect(rendered).toContain("完整答案见 Markdown 附件");
    expect(rendered).not.toContain("END");
    expect(rendered.length).toBeLessThan(4000);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ streamId: intakeId, contentType: "text/markdown; charset=utf-8" });
    expect(files[0]!.filename.endsWith(".md")).toBe(true);
    expect(new TextDecoder().decode(files[0]!.data)).toBe(answer);
    expect(ledger.publicReply(intakeId)?.body).toContain("完整答案见 Markdown 附件");
    expect(ledger.streamRecord(intakeId)).toMatchObject({ ackedVersion: 2, fallbackState: "none", degraded: false });
  } finally { pump.stop(); await adapter.disconnect("c"); ledger.close(); rmSync(root, { recursive: true, force: true }); }
});

test.each([2169, 4096, 8192, 16384])("a %d-character group answer keeps its table and completes the same card", async length => {
  const root = mkdtempSync(join(tmpdir(), "vox-card-body-limit-"));
  const ledger = ChannelTaskLedger.open(root), log = new RunEventLog(root);
  let time = 1000;
  const listeners = new Set<() => void>();
  const now = Object.assign(() => time, { subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; } });
  const { adapter, api } = dingtalkTaskCardAdapter({ now, beforeUpdate: () => { time += 1000; for (const listener of listeners) listener(); }, taskCardVerdict: { verifiedAt: 1, connectionId: "c", templateId: "tpl",
    createIdempotent: true, resumeUpdateByStreamId: true, terminalRetryOk: true, isolatesStaleUpdates: false, maxUpdateChars: 32768, minUpdateIntervalMs: 1000, notes: "synthetic" } });
  const userId = crypto.randomUUID();
  const files: unknown[] = [];
  const { intakeId } = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "c",
    installationId: "inst", conversationId: "group", conversationKind: "group", messageId: "question", sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff", displayName: "Test" },
    agentOwnerId: userId, agentId: "agent", agentRevision: 1, text: "Analyze" });
  ledger.ensureStreamRecord({ streamId: intakeId, intakeId, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID,
    connectionId: "c", conversationId: "group", conversationKind: "group", recipient: null, mode: "streaming" });
  const pump = new StreamDeliveryPump({ ledger, log, now, consoleUrl: "https://console.example.test/", send: {
    capabilities: id => ({ ...adapter.capabilities(id), isolatesStaleUpdates: false }),
    startStream: input => adapter.startStream(input), updateStream: input => adapter.updateStream(input), sendFinalized: input => adapter.sendFinalized(input),
    sendFile: async (_streamId, input) => { files.push(input); return { providerMessageId: "file", mode: "proactive" }; },
  }, visibility: () => ({ conversationKind: "group", publicGroupResult: true, tainted: false, epoch: 1, approvalActive: true, recipientAddressable: false }) });
  async function tick() { time += 1000; for (const listener of listeners) listener(); await Bun.sleep(0); }
  try {
    log.appendBatch(intakeId, userId, false, [{ source: { taskId: intakeId, runRound: 1, sourceSeq: 1 }, event: { kind: "body.commit", outputId: "draft", text: "Starting answer" } }]);
    ledger.publishStreamVersion(intakeId, 1, "draft");
    pump.start(); await tick();
    const table = "## 证据\n\n| 命令 | 结果 |\n|---|---|\n| a1 ci run get | 认证失败 |\n| a1 repo list | 认证失败 |\n\n结论：需要重新授权。";
    const answer = table + "文".repeat(length - table.length);
    // Match the failing producer sequence: the model commits the body in one
    // delivery tick; the host's accepted result and terminal arrive later.
    log.appendBatch(intakeId, userId, false, [
      { source: { taskId: intakeId, runRound: 1, sourceSeq: 2 }, event: { kind: "body.commit", outputId: "model-turn-36", text: answer } },
    ]);
    ledger.publishStreamVersion(intakeId, 2, "body");
    await tick(); await tick();
    log.appendBatch(intakeId, userId, true, [
      { source: { taskId: intakeId, runRound: 0, sourceSeq: 0 }, event: { kind: "body.commit", outputId: "result", text: answer } },
      { source: { taskId: intakeId, runRound: 0, sourceSeq: 0 }, event: { kind: "terminal", code: "completed", resultOutputId: "result" } },
    ]);
    ledger.publishStreamVersion(intakeId, 3, "final"); ledger.markStreamTerminal(intakeId, 3);
    await tick(); await tick(); await Bun.sleep(10);
    expect(api.createdCards).toHaveLength(1);
    expect(api.updates.at(-1)?.content).toContain(answer);
    expect(api.updates.at(-1)).toMatchObject({ full: true, final: true });
    expect(api.terminalPatches.at(-1)?.content).toContain(answer);
    expect(api.terminalPatches.at(-1)?.content).toContain("[查看完整执行过程]");
    expect(files).toHaveLength(0);
    expect(ledger.streamRecord(intakeId)).toMatchObject({ ackedVersion: 3, terminalVersion: 3, degraded: false, fallbackState: "none" });
  } finally { pump.stop(); await adapter.disconnect("c"); ledger.close(); rmSync(root, { recursive: true, force: true }); }
});

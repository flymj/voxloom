import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";
import { cardSafeMarkdown, StreamDeliveryPump } from "../src/dispatch/stream-pump.ts";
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

test.each([false, true])("a group answer above 16K becomes a summary plus one Markdown file (sensitive suffix: %s)", async (sensitiveSuffix) => {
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
    const publicAnswer = "BEGIN\n" + "完整的流水失败分析🙂\n".repeat(3000) + "END";
    const answer = publicAnswer + (sensitiveSuffix ? "\nAuthorization: Bearer abcdefghijklmnop" : "");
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
    const attachment = new TextDecoder().decode(files[0]!.data);
    expect(attachment).toContain(publicAnswer);
    expect(attachment).not.toContain("abcdefghijklmnop");
    expect(ledger.publicReply(intakeId)?.body).toContain("完整答案见 Markdown 附件");
    expect(ledger.streamRecord(intakeId)).toMatchObject({ ackedVersion: 2, fallbackState: "none", degraded: false });
  } finally { pump.stop(); await adapter.disconnect("c"); ledger.close(); rmSync(root, { recursive: true, force: true }); }
});


test.each(["tainted", "approval-inactive", "epoch-changed", "revoked-during-summary", "visibility-failed-during-summary"] as const)("a restricted long group answer stays private when %s", async (restriction) => {
  const root = mkdtempSync(join(tmpdir(), "vox-private-long-group-"));
  const ledger = ChannelTaskLedger.open(root), log = new RunEventLog(root);
  let time = 1000;
  const listeners = new Set<() => void>();
  const now = Object.assign(() => time, { subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; } });
  let facts = { conversationKind: "group" as const, publicGroupResult: true, tainted: false, epoch: 1, approvalActive: true, recipientAddressable: false };
  let terminalPublished = false;
  let visibilityFailed = false;
  const { adapter, api } = dingtalkTaskCardAdapter({ now, beforeUpdate: () => {
    if (terminalPublished && restriction === "revoked-during-summary") facts = { ...facts, approvalActive: false };
    if (terminalPublished && restriction === "visibility-failed-during-summary") visibilityFailed = true;
  }, taskCardVerdict: { verifiedAt: 1, connectionId: "c", templateId: "tpl", createIdempotent: true, resumeUpdateByStreamId: true,
    terminalRetryOk: true, isolatesStaleUpdates: false, maxUpdateChars: 32768, minUpdateIntervalMs: 1000, notes: "synthetic" } });
  const userId = crypto.randomUUID();
  const files: Uint8Array[] = [];
  const { intakeId } = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "c",
    installationId: "inst", conversationId: "group", conversationKind: "group", messageId: "question", sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff", displayName: "Test" },
    agentOwnerId: userId, agentId: "agent", agentRevision: 1, text: "Analyze the failed pipeline" });
  ledger.ensureStreamRecord({ streamId: intakeId, intakeId, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID,
    connectionId: "c", conversationId: "group", conversationKind: "group", recipient: null, mode: "streaming" });
  const pump = new StreamDeliveryPump({ ledger, log, now, consoleUrl: "https://console.example.test/", send: {
    capabilities: id => ({ ...adapter.capabilities(id), isolatesStaleUpdates: false }),
    startStream: input => adapter.startStream(input), updateStream: input => adapter.updateStream(input), sendFinalized: input => adapter.sendFinalized(input),
    sendFile: async (_streamId, input) => { files.push(input.data); return { providerMessageId: "file", mode: "proactive" }; },
  }, visibility: () => { if (visibilityFailed) throw new Error("visibility unavailable"); return facts; } });
  async function tick() { time += 1000; for (const listener of listeners) listener(); await Bun.sleep(0); }
  try {
    log.appendBatch(intakeId, userId, false, [{ source: { taskId: intakeId, runRound: 1, sourceSeq: 1 }, event: { kind: "body.commit", outputId: "draft", text: "Starting answer" } }]);
    ledger.publishStreamVersion(intakeId, 1, "draft");
    pump.start(); await tick();
    if (restriction === "tainted") facts = { ...facts, tainted: true };
    if (restriction === "approval-inactive") facts = { ...facts, approvalActive: false };
    if (restriction === "epoch-changed") facts = { ...facts, epoch: 2 };
    const answer = "PRIVATE_ANSWER\n" + "Private account details\n".repeat(1000);
    log.appendBatch(intakeId, userId, true, [
      { source: { taskId: intakeId, runRound: 1, sourceSeq: 2 }, event: { kind: "body.commit", outputId: "result", text: answer } },
      { source: { taskId: intakeId, runRound: 1, sourceSeq: 3 }, event: { kind: "terminal", code: "completed", resultOutputId: "result" } },
    ]);
    ledger.publishStreamVersion(intakeId, 2, "final"); ledger.markStreamTerminal(intakeId, 2);
    terminalPublished = true;
    await tick(); await tick();
    if (restriction === "tainted" || restriction === "approval-inactive" || restriction === "epoch-changed") {
      expect(api.updates.some(update => update.content.includes("PRIVATE_ANSWER"))).toBe(false);
      expect(api.updates.at(-1)?.content).toContain("控制台");
      expect(ledger.publicReply(intakeId)).toBeNull();
    }
    expect(api.updates.at(-1)?.final).toBe(true);
    expect(files).toHaveLength(0);
  } finally { pump.stop(); await adapter.disconnect("c"); ledger.close(); rmSync(root, { recursive: true, force: true }); }
});

test("markdown table rows become readable card bullets", () => {
  const text = "## 证据\n\n| 命令 | 结果 |\n|---|---|\n| a1 ci run get | 认证失败 |\n| a1 repo list | 认证失败 |\n\n结论：需要重新授权。";
  expect(cardSafeMarkdown(text)).toBe("## 证据\n\n- 命令：a1 ci run get；结果：认证失败\n- 命令：a1 repo list；结果：认证失败\n\n结论：需要重新授权。");
  const fenced = "```\n| a | b |\n|---|---|\n| c | d |\n```";
  expect(cardSafeMarkdown(fenced)).toBe(fenced);
});

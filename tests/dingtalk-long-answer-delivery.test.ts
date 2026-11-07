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
    expect(rendered).toContain(cardSafeMarkdown(answer));
    expect(rendered).toContain("https://console.example.test/#tasks/");
    expect(api.updates.at(-1)?.final).toBe(true);
    expect(ledger.streamRecord(intakeId)).toMatchObject({ ackedVersion: 2, fallbackState: "none", degraded: false });
    expect(ledger.pendingStreamIds()).toEqual([]);
  } finally { pump.stop(); await adapter.disconnect("c"); ledger.close(); rmSync(root, { recursive: true, force: true }); }
});

test.each(["none", "suffix", "split-boundary"] as const)("a group answer above the card client limit keeps one card and sends a safe tail (credential: %s)", async (credential) => {
  const root = mkdtempSync(join(tmpdir(), "vox-long-group-file-"));
  const ledger = ChannelTaskLedger.open(root), log = new RunEventLog(root);
  let time = 1000;
  const listeners = new Set<() => void>();
  const now = Object.assign(() => time, { subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; } });
  const { adapter, api } = dingtalkTaskCardAdapter({ now, beforeUpdate: () => { time += 1000; for (const listener of listeners) listener(); }, taskCardVerdict: { verifiedAt: 1, connectionId: "c", templateId: "tpl",
    createIdempotent: true, resumeUpdateByStreamId: true, terminalRetryOk: true, isolatesStaleUpdates: false, maxUpdateChars: 32768, minUpdateIntervalMs: 1000, notes: "synthetic" } });
  const userId = crypto.randomUUID();
  const { intakeId } = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "c",
    installationId: "inst", conversationId: "group", conversationKind: "group", messageId: "question", sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff", displayName: "Test" },
    agentOwnerId: userId, agentId: "agent", agentRevision: 1, text: "Analyze the failed pipeline" });
  ledger.ensureStreamRecord({ streamId: intakeId, intakeId, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID,
    connectionId: "c", conversationId: "group", conversationKind: "group", recipient: null, mode: "streaming" });
  const pump = new StreamDeliveryPump({ ledger, log, now, consoleUrl: "https://console.example.test/", send: {
    capabilities: id => ({ ...adapter.capabilities(id), isolatesStaleUpdates: false }),
    startStream: input => adapter.startStream(input), updateStream: input => adapter.updateStream(input), sendFinalized: input => adapter.sendFinalized(input),
    sendPlain: (_streamId, target, text) => adapter.sendPlain(target, { format: "markdown", text }),
  }, visibility: () => ({ conversationKind: "group", publicGroupResult: true, tainted: false, epoch: 1, approvalActive: true, recipientAddressable: false }) });
  async function tick() { time += 1000; for (const listener of listeners) listener(); await Bun.sleep(0); }
  try {
    log.appendBatch(intakeId, userId, false, [{ source: { taskId: intakeId, runRound: 1, sourceSeq: 1 }, event: { kind: "body.commit", outputId: "draft", text: "Starting answer" } }]);
    ledger.publishStreamVersion(intakeId, 1, "draft");
    pump.start(); await tick();
    const publicAnswer = "BEGIN\n" + "文".repeat(16385 - "BEGIN\n".length - "END".length) + "END";
    const credentialLabel = " Authorization: Bearer ";
    const answer = credential === "split-boundary"
      ? "BEGIN\n" + "文".repeat(10000 - "BEGIN\n".length - credentialLabel.length) + credentialLabel + "abcdefghijklmnop\n" + " 文".repeat(4000) + "END"
      : publicAnswer + (credential === "suffix" ? "\nAuthorization: Bearer abcdefghijklmnop" : "");
    expect(publicAnswer.length).toBe(16385);
    log.appendBatch(intakeId, userId, true, [
      { source: { taskId: intakeId, runRound: 1, sourceSeq: 2 }, event: { kind: "body.commit", outputId: "result", text: answer } },
      { source: { taskId: intakeId, runRound: 1, sourceSeq: 3 }, event: { kind: "terminal", code: "completed", resultOutputId: "result" } },
    ]);
    ledger.publishStreamVersion(intakeId, 2, "final"); ledger.markStreamTerminal(intakeId, 2);
    await tick(); await tick(); await Bun.sleep(20);
    expect(api.createdCards).toHaveLength(1);
    const card = String(api.terminalPatches.at(-1)?.content ?? "");
    const tail = api.plainMessages.map(message => message.text).join("\n");
    expect(tail.includes("abcdefghijklmnop")).toBe(false);
    expect(card).toContain("BEGIN");
    if (credential !== "split-boundary") expect(card).toContain("后续内容见下方消息");
    expect(card).not.toContain("END");
    expect(card.length).toBeLessThan(11_000);
    expect(card).toContain("[查看完整执行过程]");
    expect(api.updates.at(-1)).toMatchObject({ full: true, final: true });
    expect(tail).toContain("（接上文");
    expect(tail).toContain("END");
    expect(api.plainMessages.every(message => message.msgKey === "sampleMarkdown")).toBe(true);
    expect(ledger.streamRecord(intakeId)).toMatchObject({ ackedVersion: 2, fallbackState: "none", degraded: false });
  } finally { pump.stop(); await adapter.disconnect("c"); ledger.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a long group answer keeps a key answer and one openable report link", async () => {
  const root = mkdtempSync(join(tmpdir(), "vox-long-group-report-"));
  const ledger = ChannelTaskLedger.open(root), log = new RunEventLog(root);
  let time = 1000;
  const listeners = new Set<() => void>();
  const now = Object.assign(() => time, { subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; } });
  const { adapter, api } = dingtalkTaskCardAdapter({ now, beforeUpdate: () => { time += 1000; for (const listener of listeners) listener(); }, taskCardVerdict: { verifiedAt: 1, connectionId: "c", templateId: "tpl",
    createIdempotent: true, resumeUpdateByStreamId: true, terminalRetryOk: true, isolatesStaleUpdates: false, maxUpdateChars: 32768, minUpdateIntervalMs: 1000, notes: "synthetic" } });
  const userId = crypto.randomUUID();
  const { intakeId } = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "c",
    installationId: "inst", conversationId: "group", conversationKind: "group", messageId: "question", sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff", displayName: "Test" },
    agentOwnerId: userId, agentId: "agent", agentRevision: 1, text: "Analyze" });
  ledger.ensureStreamRecord({ streamId: intakeId, intakeId, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID,
    connectionId: "c", conversationId: "group", conversationKind: "group", recipient: null, mode: "streaming" });
  const pump = new StreamDeliveryPump({ ledger, log, now, consoleUrl: "https://console.example.test/",
    reportUrl: taskId => `https://console.example.test/reports/${taskId}?key=signed`,
    send: {
      capabilities: id => ({ ...adapter.capabilities(id), isolatesStaleUpdates: false }),
      startStream: input => adapter.startStream(input), updateStream: input => adapter.updateStream(input), sendFinalized: input => adapter.sendFinalized(input),
      sendPlain: (_streamId, target, text) => adapter.sendPlain(target, { format: "markdown", text }),
    }, visibility: () => ({ conversationKind: "group", publicGroupResult: true, tainted: false, epoch: 1, approvalActive: true, recipientAddressable: false }) });
  async function tick() { time += 1000; for (const listener of listeners) listener(); await Bun.sleep(0); }
  try {
    log.appendBatch(intakeId, userId, false, [{ source: { taskId: intakeId, runRound: 1, sourceSeq: 1 }, event: { kind: "body.commit", outputId: "draft", text: "Starting answer" } }]);
    ledger.publishStreamVersion(intakeId, 1, "draft");
    pump.start(); await tick();
    const answer = "BEGIN\n" + "文".repeat(16385 - "BEGIN\n".length - "END".length) + "END";
    log.appendBatch(intakeId, userId, true, [
      { source: { taskId: intakeId, runRound: 1, sourceSeq: 2 }, event: { kind: "body.commit", outputId: "result", text: answer } },
      { source: { taskId: intakeId, runRound: 1, sourceSeq: 3 }, event: { kind: "terminal", code: "completed", resultOutputId: "result" } },
    ]);
    ledger.publishStreamVersion(intakeId, 2, "final"); ledger.markStreamTerminal(intakeId, 2);
    await tick(); await tick(); await Bun.sleep(20);
    expect(api.createdCards).toHaveLength(1);
    const card = String(api.terminalPatches.at(-1)?.content ?? "");
    expect(card).toContain("BEGIN");
    expect(card).toContain("打开完整报告");
    expect(card).toContain(`https://console.example.test/reports/${intakeId}?key=signed`);
    expect(card).toContain("以上为重点结论");
    expect(card).not.toContain("END");
    expect(card.length).toBeLessThan(1600);
    expect(api.updates.at(-1)).toMatchObject({ full: true, final: true });
    expect(api.plainMessages).toHaveLength(0);
    expect(ledger.streamRecord(intakeId)).toMatchObject({ ackedVersion: 2, fallbackState: "none", degraded: false });
  } finally { pump.stop(); await adapter.disconnect("c"); ledger.close(); rmSync(root, { recursive: true, force: true }); }
});

test.each([false, true])("an artifact answer keeps analysis and one openable report link (existing reference: %s)", async (existingReference) => {
  const root = mkdtempSync(join(tmpdir(), "vox-group-artifact-"));
  const ledger = ChannelTaskLedger.open(root), log = new RunEventLog(root);
  let time = 1000;
  const listeners = new Set<() => void>();
  const now = Object.assign(() => time, { subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; } });
  const { adapter, api } = dingtalkTaskCardAdapter({ now, beforeUpdate: () => { time += 1000; for (const listener of listeners) listener(); }, taskCardVerdict: { verifiedAt: 1, connectionId: "c", templateId: "tpl",
    createIdempotent: true, resumeUpdateByStreamId: true, terminalRetryOk: true, isolatesStaleUpdates: false, maxUpdateChars: 32768, minUpdateIntervalMs: 1000, notes: "synthetic" } });
  const userId = crypto.randomUUID();
  const { intakeId } = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "c",
    installationId: "inst", conversationId: "group", conversationKind: "group", messageId: "question", sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff", displayName: "Test" },
    agentOwnerId: userId, agentId: "agent", agentRevision: 1, text: "Analyze" });
  ledger.ensureStreamRecord({ streamId: intakeId, intakeId, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID,
    connectionId: "c", conversationId: "group", conversationKind: "group", recipient: null, mode: "streaming" });
  const pump = new StreamDeliveryPump({ ledger, log, now, consoleUrl: "https://console.example.test/",
    artifactLinks: () => [{ label: "打开产物 report_torch211_v4.md", url: "https://console.example.test/artifacts/u/8373918d-5819-4739-9c62-edd661706701?key=signed", report: !existingReference }],
    send: {
      capabilities: id => ({ ...adapter.capabilities(id), isolatesStaleUpdates: false }),
      startStream: input => adapter.startStream(input), updateStream: input => adapter.updateStream(input), sendFinalized: input => adapter.sendFinalized(input),
      sendPlain: (_streamId, target, text) => adapter.sendPlain(target, { format: "markdown", text }),
    }, visibility: () => ({ conversationKind: "group", publicGroupResult: true, tainted: false, epoch: 1, approvalActive: true, recipientAddressable: false }) });
  async function tick() { time += 1000; for (const listener of listeners) listener(); await Bun.sleep(0); }
  try {
    log.appendBatch(intakeId, userId, false, [{ source: { taskId: intakeId, runRound: 1, sourceSeq: 1 }, event: { kind: "body.commit", outputId: "draft", text: "Starting answer" } }]);
    ledger.publishStreamVersion(intakeId, 1, "draft");
    pump.start(); await tick();
    const reportSection = "## 产物报告\n\n[打开产物报告（8373918d）](artifact://8373918d-5819-4739-9c62-edd661706701)";
    const answer = existingReference
      ? "结论：需要修复 A。\n\n分析：保留完整证据与建议。\n\n相同事实。\n\n相同事实。\n\n" + reportSection
      : "结论：需要修复 A。\n\n" + "详细证据。".repeat(300) + "\nTAIL-MARKER\n\n完整报告已登记为产物（revision `8373918d-5819-4739-9c62-edd661706701`）。见产物 `report_torch211_v4.md`。";
    log.appendBatch(intakeId, userId, true, [
      { source: { taskId: intakeId, runRound: 1, sourceSeq: 2 }, event: { kind: "body.commit", outputId: "result", text: answer } },
      { source: { taskId: intakeId, runRound: 1, sourceSeq: 3 }, event: { kind: "terminal", code: "completed", resultOutputId: "result" } },
    ]);
    ledger.publishStreamVersion(intakeId, 2, "final"); ledger.markStreamTerminal(intakeId, 2);
    await tick(); await tick(); await Bun.sleep(20);
    expect(api.createdCards).toHaveLength(1);
    const card = String(api.terminalPatches.at(-1)?.content ?? "");
    expect(card).toContain("结论：需要修复 A。");
    if (existingReference) {
      expect(card.match(/https:\/\/console\.example\.test\/artifacts\//gu)).toHaveLength(1);
      expect(card.match(/## 产物报告/gu)).toHaveLength(1);
      expect(card).not.toContain("**产物报告：**");
      expect(card).not.toContain("artifact://");
      expect(card).toContain("分析：保留完整证据与建议。");
      expect(card.match(/相同事实。/gu)).toHaveLength(2);
    } else expect(card).toContain("重点摘要，完整报告见下方产物");
    expect(card).toContain("产物报告");
    if (!existingReference) expect(card).toContain("打开产物 report_torch211_v4.md");
    expect(card).toContain("https://console.example.test/artifacts/u/8373918d-5819-4739-9c62-edd661706701?key=signed");
    expect(card).not.toContain("TAIL-MARKER");
    expect(card.length).toBeLessThan(1400);
    expect(api.plainMessages).toHaveLength(0);
  } finally { pump.stop(); await adapter.disconnect("c"); ledger.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a rejected terminal card keeps one card and delivers the answer as plain messages", async () => {
  const root = mkdtempSync(join(tmpdir(), "vox-long-group-fallback-"));
  const ledger = ChannelTaskLedger.open(root), log = new RunEventLog(root);
  let time = 1000;
  const listeners = new Set<() => void>();
  const now = Object.assign(() => time, { subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; } });
  const { adapter, api } = dingtalkTaskCardAdapter({ now, beforeUpdate: () => { time += 1000; for (const listener of listeners) listener(); }, taskCardVerdict: { verifiedAt: 1, connectionId: "c", templateId: "tpl",
    createIdempotent: true, resumeUpdateByStreamId: true, terminalRetryOk: true, isolatesStaleUpdates: false, maxUpdateChars: 32768, minUpdateIntervalMs: 1000, notes: "synthetic" } });
  api.rejectFinalUpdates = true;
  const userId = crypto.randomUUID();
  const { intakeId } = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "c",
    installationId: "inst", conversationId: "group", conversationKind: "group", messageId: "question", sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff", displayName: "Test" },
    agentOwnerId: userId, agentId: "agent", agentRevision: 1, text: "Analyze" });
  ledger.ensureStreamRecord({ streamId: intakeId, intakeId, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID,
    connectionId: "c", conversationId: "group", conversationKind: "group", recipient: null, mode: "streaming" });
  const pump = new StreamDeliveryPump({ ledger, log, now, consoleUrl: "https://console.example.test/", send: {
    capabilities: id => ({ ...adapter.capabilities(id), isolatesStaleUpdates: false }),
    startStream: input => adapter.startStream(input), updateStream: input => adapter.updateStream(input), sendFinalized: input => adapter.sendFinalized(input),
    sendPlain: (_streamId, target, text) => adapter.sendPlain(target, { format: "markdown", text }),
  }, visibility: () => ({ conversationKind: "group", publicGroupResult: true, tainted: false, epoch: 1, approvalActive: true, recipientAddressable: false }) });
  async function tick() { time += 1000; for (const listener of listeners) listener(); await Bun.sleep(0); }
  try {
    log.appendBatch(intakeId, userId, false, [{ source: { taskId: intakeId, runRound: 1, sourceSeq: 1 }, event: { kind: "body.commit", outputId: "draft", text: "Starting answer" } }]);
    ledger.publishStreamVersion(intakeId, 1, "draft");
    pump.start(); await tick();
    const answer = "BEGIN\n" + "答".repeat(1200) + "END";
    log.appendBatch(intakeId, userId, true, [
      { source: { taskId: intakeId, runRound: 1, sourceSeq: 2 }, event: { kind: "body.commit", outputId: "result", text: answer } },
      { source: { taskId: intakeId, runRound: 1, sourceSeq: 3 }, event: { kind: "terminal", code: "completed", resultOutputId: "result" } },
    ]);
    ledger.publishStreamVersion(intakeId, 2, "final"); ledger.markStreamTerminal(intakeId, 2);
    for (let attempt = 0; attempt < 14; attempt += 1) {
      time += 31_000;
      for (const listener of listeners) listener();
      await Bun.sleep(2);
    }
    await Bun.sleep(20);
    expect(api.createdCards).toHaveLength(1);
    const delivered = api.plainMessages.map(message => message.text).join("\n");
    expect(delivered).toContain("BEGIN");
    expect(delivered).toContain("END");
    expect(delivered).toContain("（完整回答");
    expect(ledger.streamRecord(intakeId)).toMatchObject({ fallbackState: "sent" });
  } finally { pump.stop(); await adapter.disconnect("c"); ledger.close(); rmSync(root, { recursive: true, force: true }); }
});

test.each([2169, 4096, 8192])("a %d-character group answer keeps its table and completes the same card", async length => {
  const root = mkdtempSync(join(tmpdir(), "vox-card-body-limit-"));
  const ledger = ChannelTaskLedger.open(root), log = new RunEventLog(root);
  let time = 1000;
  const listeners = new Set<() => void>();
  const now = Object.assign(() => time, { subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; } });
  const { adapter, api } = dingtalkTaskCardAdapter({ now, beforeUpdate: () => { time += 1000; for (const listener of listeners) listener(); }, taskCardVerdict: { verifiedAt: 1, connectionId: "c", templateId: "tpl",
    createIdempotent: true, resumeUpdateByStreamId: true, terminalRetryOk: true, isolatesStaleUpdates: false, maxUpdateChars: 32768, minUpdateIntervalMs: 1000, notes: "synthetic" } });
  const userId = crypto.randomUUID();
  const { intakeId } = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "c",
    installationId: "inst", conversationId: "group", conversationKind: "group", messageId: "question", sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff", displayName: "Test" },
    agentOwnerId: userId, agentId: "agent", agentRevision: 1, text: "Analyze" });
  ledger.ensureStreamRecord({ streamId: intakeId, intakeId, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID,
    connectionId: "c", conversationId: "group", conversationKind: "group", recipient: null, mode: "streaming" });
  const pump = new StreamDeliveryPump({ ledger, log, now, consoleUrl: "https://console.example.test/", send: {
    capabilities: id => ({ ...adapter.capabilities(id), isolatesStaleUpdates: false }),
    startStream: input => adapter.startStream(input), updateStream: input => adapter.updateStream(input), sendFinalized: input => adapter.sendFinalized(input),
    sendPlain: (_streamId, target, text) => adapter.sendPlain(target, { format: "markdown", text }),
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
    expect(api.updates.at(-1)?.content).toContain(cardSafeMarkdown(answer));
    expect(api.updates.at(-1)).toMatchObject({ full: true, final: true });
    expect(api.terminalPatches.at(-1)?.content).toContain(cardSafeMarkdown(answer));
    expect(api.terminalPatches.at(-1)?.content).toContain("[查看完整执行过程]");
    expect(ledger.streamRecord(intakeId)).toMatchObject({ ackedVersion: 3, terminalVersion: 3, degraded: false, fallbackState: "none" });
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
  const { intakeId } = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "c",
    installationId: "inst", conversationId: "group", conversationKind: "group", messageId: "question", sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff", displayName: "Test" },
    agentOwnerId: userId, agentId: "agent", agentRevision: 1, text: "Analyze the failed pipeline" });
  ledger.ensureStreamRecord({ streamId: intakeId, intakeId, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID,
    connectionId: "c", conversationId: "group", conversationKind: "group", recipient: null, mode: "streaming" });
  const pump = new StreamDeliveryPump({ ledger, log, now, consoleUrl: "https://console.example.test/", send: {
    capabilities: id => ({ ...adapter.capabilities(id), isolatesStaleUpdates: false }),
    startStream: input => adapter.startStream(input), updateStream: input => adapter.updateStream(input), sendFinalized: input => adapter.sendFinalized(input),
    sendPlain: (_streamId, target, text) => adapter.sendPlain(target, { format: "markdown", text }),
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
    expect(api.plainMessages).toHaveLength(0);
  } finally { pump.stop(); await adapter.disconnect("c"); ledger.close(); rmSync(root, { recursive: true, force: true }); }
});


test("markdown table rows become readable card bullets", () => {
  const text = "## 证据\n\n| 命令 | 结果 |\n|---|---|\n| a1 ci run get | 认证失败 |\n| a1 repo list | 认证失败 |\n\n结论：需要重新授权。";
  expect(cardSafeMarkdown(text)).toBe("## 证据\n\n- 命令：a1 ci run get；结果：认证失败\n- 命令：a1 repo list；结果：认证失败\n\n结论：需要重新授权。");
  const fenced = "```\n| a | b |\n|---|---|\n| c | d |\n```";
  expect(cardSafeMarkdown(fenced)).toBe(fenced);
});

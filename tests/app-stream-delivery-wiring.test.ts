import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as app from "../src/app.ts";
import { writeSettings } from "../src/config/settings.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { publishConsoleOrigin, trustedConsoleOrigin } from "../src/admin/console-origin.ts";
import { reportSigningKey, verifyReportSignature } from "../src/admin/report-link.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";
import { PrivateTaskSendRejected } from "../src/dispatch/private-task-delivery.ts";
import { PersonalTraceStore } from "../src/trace/trace-store.ts";
import type { ChannelConnection } from "../src/domain.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const USER = "11111111-1111-4111-8111-111111111111";
const TASK = "22222222-2222-4222-8222-222222222222";
const verdict = { verifiedAt: 1, connectionId: "verified", templateId: "tpl", createIdempotent: true, resumeUpdateByStreamId: true, terminalRetryOk: true, isolatesStaleUpdates: true, maxUpdateChars: 3000, minUpdateIntervalMs: 1000, notes: "synthetic" };
const caps = { reaction: false, streamingMessage: true, directSend: true, nativeReply: false, finalizedResultCard: true, feedbackActions: false, templateRevision: "tpl", templateDigest: "digest" };

function root(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vox-app-stream-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("production async and sync capability ports bind isolation to the actual connection and template", async () => {
  const dir = root();
  const verdictPath = join(dir, "verdict.json");
  writeFileSync(verdictPath, JSON.stringify({...verdict,structuredProgress:true}));
  const connections = new Map([
    ["verified", { provider: "dingtalk", codingCardTemplateId: "tpl", streamingCardTemplateId: null } as ChannelConnection],
    ["other", { provider: "dingtalk", codingCardTemplateId: "tpl", streamingCardTemplateId: null } as ChannelConnection],
  ]);
  const port = await app.createAppStreamSendPort({
    verdictPath, getConnection: id => connections.get(id) ?? null,
    adapter: { capabilities: () => ({...caps,structuredProgress:true}), startStream: async () => {}, updateStream: async () => {}, sendFinalized: async () => ({ providerMessageId: "result", mode: "proactive" as const }), sendPlain: async () => ({ providerMessageId: "plain", mode: "proactive" as const }) },
  });
  await port.prefetch(["verified", "other"]);
  expect(port.capabilities("verified").isolatesStaleUpdates).toBe(true);
  expect(port.capabilities("verified").structuredProgress).toBe(true);
  expect(port.capabilities("verified").streamingMaxChars).toBe(3000);
  expect(port.capabilities("other").isolatesStaleUpdates).toBe(false);
  expect(port.capabilities("other").structuredProgress).not.toBe(true);
  expect(port.capabilities("other").streamingMaxChars).toBeUndefined();
  connections.get("verified")!.codingCardTemplateId = "replacement";
  expect(port.capabilities("verified").streamingMaxChars).toBeUndefined();
  expect(port.capabilities("verified").structuredProgress).not.toBe(true);
  expect(port.capabilities("verified").isolatesStaleUpdates).toBe(false);
  writeFileSync(verdictPath, JSON.stringify({ ...verdict, notes: "new evidence file" }));
  const later = new Date(Date.now() + 5000);
  utimesSync(verdictPath, later, later);
  expect(port.capabilities("verified").isolatesStaleUpdates).toBe(false);
  expect(port.capabilities("missing").isolatesStaleUpdates).toBe(false);
});

test("production pump persists failed card delivery on the owner's task trace with fixed diagnostics", async () => {
  const dir = root();
  const ledger = ChannelTaskLedger.open(dir);
  cleanups.push(() => ledger.close());
  const intakeId = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "verified", installationId: "inst", conversationId: "cv", conversationKind: "direct", messageId: "message", sender: { clientId: "synthetic-client", corpId: "synthetic-corp", subjectKind: "staff", subjectId: "staff", displayName: "Fixture" }, agentOwnerId: USER, agentId: "agent", agentRevision: 1, text: "test" }).intakeId;
  ledger.claimIntake("console", { limit: 1, staleAfterMs: 0 });
  ledger.settleIntake("console", intakeId, { outcome: "task", userId: USER, requestId: TASK });
  ledger.ensureStreamRecord({ streamId: "stream-1", intakeId, targetKind: "direct", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "verified", conversationId: "cv", conversationKind: "direct", recipient: { subjectKind: "staff", subjectId: "staff" }, mode: "streaming" });
  ledger.markStreamTerminal("stream-1", 1);
  const log = new RunEventLog(dir);
  log.appendBatch(TASK, USER, true, [
    { source: { taskId: TASK, runRound: 1, sourceSeq: 1 }, event: { kind: "body.commit", outputId: "o", text: "Durable task result" } },
    { source: { taskId: TASK, runRound: 1, sourceSeq: 2 }, event: { kind: "terminal", code: "completed" } },
  ]);
  const listeners = new Set<() => void>();
  const now = Object.assign(() => 1000, { subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; } });
  const reject = async () => { throw new PrivateTaskSendRejected("provider payload synthetic-secret https://private.example/token", "dingtalk_oto_not_allowed"); };
  const pump = app.createAppStreamDeliveryPump({
    dataRoot: dir, ledger, now,
    log: { readPage: (_id, after, limit) => log.readPage(TASK, after, limit), finalBody: () => log.finalBody(TASK) },
    send: { capabilities: () => ({ ...caps, isolatesStaleUpdates: false }), startStream: reject, updateStream: reject, sendFinalized: reject },
    visibility: () => ({ conversationKind: "direct", tainted: false, epoch: 1, approvalActive: true, recipientAddressable: true }),
  });
  cleanups.push(() => pump.stop());
  pump.start();
  for (const listener of listeners) listener();
  await Bun.sleep(10);
  const traces = new PersonalTraceStore(dir, { readonly: true });
  const page = traces.read(USER, TASK);
  expect(page.steps.some(step => step.kind === "channel.stream_fallback_failed")).toBe(true);
  expect(page.steps.find(step => step.kind === "channel.stream_fallback_failed")?.detail).toEqual({ stream_id: "stream-1", error_code: "dingtalk_oto_not_allowed" });
  expect(traces.read(USER, intakeId).steps).toHaveLength(0);
  expect(JSON.stringify(page)).not.toContain("synthetic-secret");
  expect(JSON.stringify(page)).not.toContain("private.example");
  expect(log.finalBody(TASK)).toBe("Durable task result");
});

test.each([undefined, "https://console.example/personal"])("production full group result links to the actual owner task route with console base %s", async (consoleUrl) => {
  const dir = root();
  const ledger = ChannelTaskLedger.open(dir);
  cleanups.push(() => ledger.close());
  const intakeId = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "verified", installationId: "inst", conversationId: "cv", conversationKind: "group", messageId: "long-result", sender: { clientId: "synthetic-client", corpId: "synthetic-corp", subjectKind: "staff", subjectId: "staff", displayName: "Fixture" }, agentOwnerId: USER, agentId: "agent", agentRevision: 1, text: "test" }).intakeId;
  expect(intakeId).not.toBe(TASK);
  ledger.claimIntake("console", { limit: 1, staleAfterMs: 0 });
  ledger.settleIntake("console", intakeId, { outcome: "task", userId: USER, requestId: TASK });
  ledger.ensureStreamRecord({ streamId: intakeId, intakeId, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "verified", conversationId: "cv", conversationKind: "group", recipient: { subjectKind: "staff", subjectId: "staff" }, mode: "streaming" });
  ledger.markStreamTerminal(intakeId, 1);
  const log = new RunEventLog(dir);
  log.appendBatch(TASK, USER, true, [
    { source: { taskId: TASK, runRound: 1, sourceSeq: 1 }, event: { kind: "body.commit", outputId: "long", text: "L".repeat(4000) + "RESULT-TAIL" } },
    { source: { taskId: TASK, runRound: 1, sourceSeq: 2 }, event: { kind: "terminal", code: "completed", resultOutputId: "long" } },
  ]);
  const listeners = new Set<() => void>();
  const now = Object.assign(() => 1000, { subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; } });
  const contents: string[] = [];
  const pump = app.createAppStreamDeliveryPump({
    dataRoot: dir, ledger, now, ...(consoleUrl === undefined ? {} : { consoleUrl }),
    log: { readPage: (_id, after, limit) => log.readPage(TASK, after, limit), finalBody: () => log.finalBody(TASK) },
    send: { capabilities: () => ({ ...caps, isolatesStaleUpdates: true }), startStream: async input => { contents.push(input.content); }, updateStream: async input => { contents.push(input.content); }, sendFinalized: async () => ({ providerMessageId: "unused", mode: "proactive" }) },
    visibility: () => ({ conversationKind: "group", publicGroupResult: true, tainted: false, epoch: 1, approvalActive: true, recipientAddressable: true }),
  });
  cleanups.push(() => pump.stop());
  pump.start();
  for (const listener of listeners) listener();
  await Bun.sleep(10);
  expect(contents.length).toBeGreaterThan(0);
  if (consoleUrl) expect(contents[0]).toContain(`${consoleUrl}#tasks/${TASK}`);
  else {
    expect(contents[0]).not.toContain("/#tasks/");
    expect(contents[0]).toContain("Console「我的任务」");
  }
  if (consoleUrl) {
    const card = contents[0] ?? "";
    const key = card.match(new RegExp(`${consoleUrl}/reports/${TASK}\\?key=([0-9a-f]{32})`))?.[1];
    if (key === undefined) throw new Error("missing signed report link");
    expect(verifyReportSignature(reportSigningKey(dir), TASK, key)).toBe(true);
    expect(card).toContain("全文 4011 字");
  } else expect(contents[0]).toContain("L".repeat(4000) + "RESULT-TAIL");
  expect(contents[0]).not.toContain(`#tasks/${intakeId}`);
});


test.each(["clean_shared", "private_shared", "missing_bound", "legacy"] as const)("production group card visibility uses the admitted session: %s", async (mode) => {
  const dir = root(), ledger = ChannelTaskLedger.open(dir);
  cleanups.push(() => ledger.close());
  const intakeId = ledger.submitIntake({ provider:"dingtalk", hostAccountId:PLATFORM_OWNER_ACCOUNT_ID, connectionId:"verified", installationId:"inst", conversationId:"group", conversationKind:"group", messageId:mode, sender:{clientId:"app",corpId:"corp",subjectKind:"staff",subjectId:"staff",displayName:"Fixture"}, agentOwnerId:USER,agentId:"agent",agentRevision:1,text:"shared task" }).intakeId;
  const intake = ledger.getIntake(intakeId)!;
  const scope = {userId:USER,agentOwnerId:USER,agentId:"agent",connectionScope:intake.connectionScope,conversationId:"group"};
  const old = ledger.openSession(scope);
  ledger.resetSession(old.scopeKey);
  ledger.markSessionTainted(old.scopeKey,2);
  const shared = ledger.openSession({...scope,connectionScope:scope.connectionScope+":group-shared-v1:"+"a".repeat(64)});
  if (mode === "private_shared") ledger.markSessionTainted(shared.scopeKey,shared.epoch);
  if (mode !== "legacy") ledger.noteIntakeScope(intakeId,mode === "missing_bound" ? "a".repeat(64) : shared.scopeKey);
  ledger.claimIntake("console",{limit:1,staleAfterMs:0});
  ledger.settleIntake("console",intakeId,{outcome:"task",userId:USER,requestId:TASK});
  ledger.ensureStreamRecord({streamId:"group-card",intakeId,targetKind:"conversation",hostAccountId:PLATFORM_OWNER_ACCOUNT_ID,connectionId:"verified",conversationId:"group",conversationKind:"group",recipient:{subjectKind:"staff",subjectId:"staff"},mode:"streaming"});
  const visibility = app.createAppStreamVisibility(ledger,()=>true,()=>false);
  expect(visibility("group-card")).toMatchObject(mode === "clean_shared" ? {tainted:false,epoch:1,approvalActive:true} : mode === "missing_bound" ? {tainted:true,approvalActive:false} : {tainted:true,approvalActive:true});
  expect(visibility("group-card").publicGroupResult === true).toBe(mode === "clean_shared" || mode === "private_shared");
  expect(ledger.getSession(old.scopeKey)?.taintedAt).not.toBeNull();
  const log = new RunEventLog(dir);
  log.appendBatch(TASK,USER,true,[{source:{taskId:TASK,runRound:1,sourceSeq:1},event:{kind:"body.commit",outputId:"final",text:"SHARED REVIEW RESULT"}},{source:{taskId:TASK,runRound:1,sourceSeq:2},event:{kind:"terminal",code:"completed",resultOutputId:"final"}}]);
  ledger.markStreamTerminal("group-card",1);
  const calls:string[]=[];
  const listeners = new Set<()=>void>();
  const now = Object.assign(()=>1000,{subscribe(listener:()=>void){listeners.add(listener);return()=>{listeners.delete(listener);};}});
  const pump=app.createAppStreamDeliveryPump({dataRoot:dir,ledger,now,visibility,log:{readPage:(_id,after,limit)=>log.readPage(TASK,after,limit),finalBody:()=>log.finalBody(TASK)},send:{capabilities:()=>({...caps,isolatesStaleUpdates:true}),startStream:async p=>{calls.push(p.content);return {providerMessageId:"card",mode:"proactive"};},updateStream:async p=>{calls.push(p.content);return {providerMessageId:"card",mode:"proactive"};},sendFinalized:async()=>({providerMessageId:"fallback",mode:"proactive"})}});
  cleanups.push(()=>pump.stop());pump.start();
  for(let i=0;i<4;i++){for(const listener of listeners)listener();await Bun.sleep(0);}
  expect(calls.some(c=>c.includes("SHARED REVIEW RESULT"))).toBe(mode === "clean_shared");
});

test('task-page origin accepts only a trusted http origin without credentials or a path', () => {
  expect(trustedConsoleOrigin('http://30.21.200.104:47821')).toBe('http://30.21.200.104:47821');
  expect(trustedConsoleOrigin('https://console.example/')).toBe('https://console.example');
  expect(trustedConsoleOrigin(undefined)).toBeUndefined();
  for (const value of ['https://user:password@console.example', 'https://console.example/leak', 'https://console.example/?token=secret', 'javascript:alert(1)'])
    expect(() => trustedConsoleOrigin(value)).toThrow('console_origin_invalid');
});

test("production pump discovers a console origin published after it already started", async () => {
  const dir = root();
  const ledger = ChannelTaskLedger.open(dir);
  cleanups.push(() => ledger.close());
  const intakeId = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "verified", installationId: "inst", conversationId: "cv", conversationKind: "group", messageId: "lazy-origin", sender: { clientId: "synthetic-client", corpId: "synthetic-corp", subjectKind: "staff", subjectId: "staff", displayName: "Fixture" }, agentOwnerId: USER, agentId: "agent", agentRevision: 1, text: "test" }).intakeId;
  ledger.claimIntake("console", { limit: 1, staleAfterMs: 0 });
  ledger.settleIntake("console", intakeId, { outcome: "task", userId: USER, requestId: TASK });
  ledger.ensureStreamRecord({ streamId: intakeId, intakeId, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "verified", conversationId: "cv", conversationKind: "group", recipient: { subjectKind: "staff", subjectId: "staff" }, mode: "streaming" });
  const log = new RunEventLog(dir);
  const listeners = new Set<() => void>();
  const now = Object.assign(() => 1000, { subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; } });
  const contents: string[] = [];
  const pump = app.createAppStreamDeliveryPump({
    dataRoot: dir, ledger, now,
    log: { readPage: (_id, after, limit) => log.readPage(TASK, after, limit), finalBody: () => log.finalBody(TASK) },
    send: { capabilities: () => ({ ...caps, isolatesStaleUpdates: true }), startStream: async input => { contents.push(input.content); }, updateStream: async input => { contents.push(input.content); }, sendFinalized: async () => ({ providerMessageId: "unused", mode: "proactive" }) },
    visibility: () => ({ conversationKind: "group", publicGroupResult: true, tainted: false, epoch: 1, approvalActive: true, recipientAddressable: true }),
  });
  cleanups.push(() => pump.stop());
  log.appendBatch(TASK, USER, false, [{ source: { taskId: TASK, runRound: 1, sourceSeq: 1 }, event: { kind: "body.commit", outputId: "draft", text: "Starting work" } }]);
  ledger.publishStreamVersion(intakeId, 1, "draft");
  pump.start();
  for (const listener of listeners) listener();
  await Bun.sleep(10);
  expect(contents.length).toBeGreaterThan(0);
  expect(contents.every(content => !content.includes("/reports/"))).toBe(true);
  publishConsoleOrigin(dir, "https://console.example", process.pid);
  log.appendBatch(TASK, USER, true, [
    { source: { taskId: TASK, runRound: 1, sourceSeq: 2 }, event: { kind: "body.commit", outputId: "long", text: "L".repeat(4000) + "RESULT-TAIL" } },
    { source: { taskId: TASK, runRound: 1, sourceSeq: 3 }, event: { kind: "terminal", code: "completed", resultOutputId: "long" } },
  ]);
  ledger.publishStreamVersion(intakeId, 2, "final");
  ledger.markStreamTerminal(intakeId, 2);
  for (const listener of listeners) listener();
  await Bun.sleep(10);
  const card = contents.at(-1) ?? "";
  const key = card.match(new RegExp(`https://console\\.example/reports/${TASK}\\?key=([0-9a-f]{32})`))?.[1];
  if (key === undefined) throw new Error("missing signed report link after lazy origin discovery");
  expect(verifyReportSignature(reportSigningKey(dir), TASK, key)).toBe(true);
  expect(card).toContain("全文 4011 字");
});

test("production pump reads PersonalTraceStore for live tool trace and honors settings.json longReply thresholds", async () => {
  const dir = root();
  writeSettings(resolvePaths(dir), { longReply: { groupChars: 1500, directChars: 3500 } });
  const ledger = ChannelTaskLedger.open(dir);
  cleanups.push(() => ledger.close());
  const intakeId = ledger.submitIntake({
    provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "verified", installationId: "inst",
    conversationId: "cv", conversationKind: "group", messageId: "trace-and-threshold",
    sender: { clientId: "synthetic-client", corpId: "synthetic-corp", subjectKind: "staff", subjectId: "staff", displayName: "Fixture" },
    agentOwnerId: USER, agentId: "agent", agentRevision: 1, text: "帮我查一下日志",
  }).intakeId;
  ledger.claimIntake("console", { limit: 1, staleAfterMs: 0 });
  ledger.settleIntake("console", intakeId, { outcome: "task", userId: USER, requestId: TASK });
  ledger.ensureStreamRecord({
    streamId: intakeId, intakeId, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID,
    connectionId: "verified", conversationId: "cv", conversationKind: "group",
    recipient: { subjectKind: "staff", subjectId: "staff" }, mode: "streaming",
  });
  const traceStore = new PersonalTraceStore(dir);
  traceStore.append(USER, TASK, [
    { at: 1000, origin: "runtime", kind: "task.admitted", level: "info", title: "task.admitted" },
    { at: 1001, origin: "runtime", kind: "run.started", level: "info", title: "run.started" },
    { at: 1002, origin: "runtime", kind: "model.requested", level: "info", title: "model.requested" },
    { at: 1003, origin: "runtime", kind: "model.text", level: "info", title: "model.text", detail: { text: "先排查下 Holmes 日志里的失败签名，确认是不是基线波动。" } },
    { at: 1004, origin: "runtime", kind: "model.tool.request.completed", level: "info", title: "tool", detail: { name: "skill.activate", arguments: { skill_id: "a1:usage" } } },
    { at: 1005, origin: "runtime", kind: "model.requested", level: "info", title: "model.requested" },
    { at: 1006, origin: "runtime", kind: "model.tool.request.completed", level: "info", title: "tool", detail: { name: "grep", arguments: { pattern: "HolmesError" } } },
  ]);
  const log = new RunEventLog(dir);
  const listeners = new Set<() => void>();
  let clock = 1000;
  const now = Object.assign(() => clock, { subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; } });
  const updates: Array<{ content: string; progress?: readonly string[] }> = [];
  const pump = app.createAppStreamDeliveryPump({
    dataRoot: dir, ledger, now, consoleUrl: "https://console.example/",
    log: { readPage: (_id, after, limit) => log.readPage(TASK, after, limit), finalBody: () => log.finalBody(TASK) },
    send: {
      capabilities: () => ({ ...caps, isolatesStaleUpdates: true, structuredProgress: true }),
      startStream: async input => { updates.push({ content: input.content, ...(input.progress === undefined ? {} : { progress: input.progress }) }); },
      updateStream: async input => { updates.push({ content: input.content, ...(input.progress === undefined ? {} : { progress: input.progress }) }); },
      sendFinalized: async () => ({ providerMessageId: "unused", mode: "proactive" }),
    },
    visibility: () => ({ conversationKind: "group", publicGroupResult: true, tainted: false, epoch: 1, approvalActive: true, recipientAddressable: true }),
  });
  cleanups.push(() => pump.stop());
  log.appendBatch(TASK, USER, false, [{ source: { taskId: TASK, runRound: 1, sourceSeq: 1 }, event: { kind: "status", code: "running" } }]);
  ledger.publishStreamVersion(intakeId, 1, "running");
  pump.start();
  clock += 1000; for (const listener of listeners) listener(); await Bun.sleep(10);
  expect(updates.at(-1)?.progress).toEqual([]);
  expect(updates.at(-1)?.content).toContain("> 先排查下 Holmes 日志里的失败签名，确认是不是基线波动。");
  expect(updates.at(-1)?.content).not.toContain("思考与排查中");
  expect(updates.at(-1)?.content).not.toMatch(/skill|grep|正在使用工具|正在搜索/);

  // 1800 chars > configured groupChars=1500 => folds to digest + signed report link (whereas default 2500 would inline).
  log.appendBatch(TASK, USER, true, [
    { source: { taskId: TASK, runRound: 1, sourceSeq: 2 }, event: { kind: "body.commit", outputId: "ans", text: "A".repeat(1800) + "TAIL" } },
    { source: { taskId: TASK, runRound: 1, sourceSeq: 3 }, event: { kind: "terminal", code: "completed", resultOutputId: "ans" } },
  ]);
  ledger.publishStreamVersion(intakeId, 2, "final");
  ledger.markStreamTerminal(intakeId, 2);
  clock += 2000; for (const listener of listeners) listener(); await Bun.sleep(15);
  const terminal = updates.at(-1)!;
  expect(terminal.progress).toEqual([]);
  expect(terminal.content).toContain("全文 1804 字");
  expect(terminal.content).toContain(`https://console.example/reports/${TASK}?key=`);
});

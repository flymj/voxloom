import { robotTokenFingerprint } from "../src/notify/robot-store.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdminService } from "../src/admin/admin-service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { ChannelTaskLedger, type SubmitIntakeInput } from "../src/accounts/personal-tools/channel-ledger.ts";
import {
  attachWorkerPrivateTask, createWorkerDeliveryHandler, createWorkerIntakePort, handlePrivateTaskIntake, PrivateTaskParentLink,
} from "../src/accounts/private-task-channel.ts";
import { ChannelSendError, type MessageTarget } from "../src/channels/contracts.ts";
import { PrivateTaskSendRejected } from "../src/dispatch/private-task-delivery.ts";
import { ChannelTaskCoordinator } from '../src/accounts/personal-tools/channel-coordinator.ts';

const cleanups: Array<() => void> = [];
afterEach(() => { for (const c of cleanups.splice(0).reverse()) { try { c(); } catch { /* closed */ } } });
const OTHER = "99999999-9999-4999-8999-999999999999";
const sender = { clientId: "app", corpId: "corp", subjectKind: "staff" as const, subjectId: "staff-1", displayName: "Ada" };

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-ptc-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root, {});
  const accountId = crypto.randomUUID();
  const layout = prepareAccountTenant(paths, accountId);
  const registry = Registry.open(layout.paths.registryDb);
  const workspaces = new WorkspaceManager(layout.paths.workspacesDir);
  const admin = new AdminService({ registry, workspaces, paths: layout.paths, credentials: CredentialStore.open(layout.paths.credentialsFile) });
  const agent = admin.createAgent({ displayName: "Worker", modelId: "fixture:model" });
  registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  registry.createConnection({ connectionId: "c2", displayName: "Other", clientId: "app2", robotCode: "robot2", secretRef: "unused", secretGeneration: 1 });
  for (const g of ["g1", "g2", "g3"]) registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: g, conversationKind: "group", displayName: g, seenAt: 1 });
  registry.discover({ provider: "dingtalk", connectionId: "c2", conversationId: "g1", conversationKind: "group", displayName: "g1", seenAt: 1 });
  const bind = (connection: string, group: string, mode: boolean) => {
    const inst = registry.bindGroup(connection, group, agent.agentId, null);
    if (mode) admin.setInstallationTaskMode(inst.installationId, "private_task", inst.revision);
    return inst.installationId;
  };
  registry.createConnection({ provider: "workbench", connectionId: "wb", displayName: "Workbench", clientId: "workbench-local", robotCode: "wb-robot", secretRef: "unused", secretGeneration: 1 });
  registry.discover({ provider: "workbench", connectionId: "wb", conversationId: "wbc", conversationKind: "direct", displayName: "wbc", seenAt: 1 });
  const wb = bind("wb", "wbc", true);
  const inst = bind("c1", "g1", true);
  const plain = bind("c1", "g2", false);
  const otherConn = bind("c2", "g1", true);
  workspaces.close(); registry.close();
  const sql = (q: string, ...args: string[]) => { const db = new Database(layout.paths.registryDb); db.query(q).run(...args); db.close(); };
  const ledger = ChannelTaskLedger.open(root); cleanups.push(() => ledger.close());
  const input = (over: Partial<SubmitIntakeInput> = {}): SubmitIntakeInput => ({
    provider: "dingtalk", hostAccountId: accountId, connectionId: "c1", installationId: inst, conversationId: "g1", ingressRobotCode: "robot",
    conversationKind: "group", messageId: `m-${Math.random()}`, sender, agentOwnerId: accountId, agentId: agent.agentId,
    agentRevision: 1, text: "hello", ...over,
  });
  const sent: unknown[] = [];
  const ctx = (allowed = true) => ({ accountId, layout, allowed: () => allowed, ledger: () => ledger, send: (m: unknown) => { sent.push(m); } });
  const ask = (i: unknown, allowed = true, id = "r1") => { sent.length = 0; handlePrivateTaskIntake({ type: "private_task_intake", requestId: id, input: i }, ctx(allowed)); return sent[0] as Record<string, unknown>; };
  const workbenchInput = (over: Partial<SubmitIntakeInput> = {}): SubmitIntakeInput => input({
    provider: "workbench", connectionId: "wb", installationId: wb, conversationId: "wbc", conversationKind: "direct",
    sender: { clientId: "wb", corpId: accountId, subjectKind: "account", subjectId: accountId, displayName: "Ada" }, ...over,
  });
  return { root, layout, accountId, ledger, agent, inst, wb, plain, otherConn, input, workbenchInput, ask, sql, sent, ctx };
}

describe("ingress stamp over the worker IPC", () => {
  test("the root stamps from its own flag and ignores the worker message", () => {
    for (const [root, claimed, expected] of [[false, true, false], [true, false, true], [undefined, true, false]] as const) {
      const f = fixture();
      const sent: unknown[] = [];
      const ctx = { ...f.ctx(), send: (m: unknown) => { sent.push(m); }, ...(root === undefined ? {} : { ingressIsolated: root }) };
      const input = f.input({ messageId: `m-${String(root)}`, ingressIsolated: claimed });
      handlePrivateTaskIntake({ type: "private_task_intake", requestId: "r1", input }, ctx);
      expect(sent[0]).toMatchObject({ result: "ok", created: true });
      expect(f.ledger.listIntake({ limit: 5 }).map((row) => row.ingressIsolated)).toEqual([expected]);
    }
  });
});

describe("result robot over the worker IPC", () => {
  function withRobot(f: ReturnType<typeof fixture>) {
    const registry = Registry.open(f.layout.paths.registryDb);
    const robot = registry.notifyRobots().createRobot({ displayName: "运维群", securityMode: "sign", secretRef: `notify-robot:${crypto.randomUUID()}`, secretGeneration: 1, tokenFingerprint: robotTokenFingerprint(crypto.randomUUID()), ratePerMinute: 15 });
    const binding = registry.notifyRobots().bind({ agentId: f.agent.agentId, robotId: robot.robotId });
    registry.close();
    return { robot, binding };
  }
  test("a verified binding survives the round trip and is stored", () => {
    const f = fixture();
    const { robot, binding } = withRobot(f);
    expect(f.ask(f.input({ resultRobot: { robotId: robot.robotId, bindingId: binding.bindingId } }))).toMatchObject({ result: "ok", created: true });
    expect(f.ledger.listIntake({ limit: 10 })[0]).toMatchObject({ resultRobot: { robotId: robot.robotId, bindingId: binding.bindingId }, resultRobotNote: null });
  });
  test("an unverifiable binding is dropped to robot_unknown", () => {
    const f = fixture();
    const { robot } = withRobot(f);
    expect(f.ask(f.input({ resultRobot: { robotId: robot.robotId, bindingId: "not-a-binding" } }))).toMatchObject({ result: "ok" });
    expect(f.ledger.listIntake({ limit: 10 })[0]).toMatchObject({ resultRobot: null, resultRobotNote: "robot_unknown" });
  });
  test("a disabled binding is dropped too", () => {
    const f = fixture();
    const { robot, binding } = withRobot(f);
    f.sql("UPDATE agent_robot_bindings SET enabled=0 WHERE binding_id=?", binding.bindingId);
    f.ask(f.input({ resultRobot: { robotId: robot.robotId, bindingId: binding.bindingId } }));
    expect(f.ledger.listIntake({ limit: 10 })[0]).toMatchObject({ resultRobot: null, resultRobotNote: "robot_unknown" });
  });
});

describe("parent intake handler", () => {
  test("happy path writes one ledger row for the worker's account", () => {
    const f = fixture();
    const msg = f.input();
    expect(f.ask(msg)).toEqual({ type: "private_task_intake_result", requestId: "r1", result: "ok", created: true });
    expect(f.ask(msg)).toMatchObject({ result: "ok", created: false });
    const rows = f.ledger.listIntake({ limit: 10 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ hostAccountId: f.accountId, agentOwnerId: f.accountId, installationId: f.inst });
  });

  test("a message claiming another account never writes a row", () => {
    const f = fixture();
    for (const over of [{ hostAccountId: OTHER }, { agentOwnerId: OTHER }, { hostAccountId: OTHER, agentOwnerId: OTHER }]) {
      expect(f.ask(f.input(over))).toMatchObject({ result: "refused", code: "intake_account_mismatch" });
    }
    expect(f.ledger.listIntake({ limit: 10 })).toHaveLength(0);
  });

  test("refusals use fixed codes and write nothing", () => {
    const f = fixture();
    const cases: Array<[string, SubmitIntakeInput | Record<string, unknown>, string]> = [
      ["unknown connection", f.input({ connectionId: "nope" }), "intake_connection_invalid"],
      ["client id mismatch", f.input({ sender: { ...sender, clientId: "evil" } }), "intake_connection_invalid"],
      ["unknown installation", f.input({ installationId: "nope" }), "intake_installation_invalid"],
      ["other connection's installation", f.input({ installationId: f.otherConn }), "intake_installation_invalid"],
      ["other conversation", f.input({ conversationId: "g3" }), "intake_installation_invalid"],
      ["wrong agent", f.input({ agentId: "someone-else" }), "intake_installation_invalid"],
      ["extra field", { ...f.input(), userId: "u" }, "intake_invalid"],
      ["bad provider", { ...f.input(), provider: "feishu" }, "intake_invalid"],
    ];
    for (const [name, input, code] of cases) expect([name, f.ask(input)]).toEqual([name, { type: "private_task_intake_result", requestId: "r1", result: "refused", code }]);
    expect(f.ledger.listIntake({ limit: 10 })).toHaveLength(0);
  });

  test("disabled connection or installation, non-DingTalk connection, and a stopped worker are refused", () => {
    const f = fixture();
    f.sql("UPDATE installations SET enabled=0 WHERE installation_id=?", f.inst);
    expect(f.ask(f.input())).toMatchObject({ code: "intake_installation_invalid" });
    f.sql("UPDATE installations SET enabled=1 WHERE installation_id=?", f.inst);
    expect(f.ask(f.input())).toMatchObject({ result: "ok" });
    f.sql("UPDATE connections SET enabled=0 WHERE connection_id='c1'");
    expect(f.ask(f.input({ messageId: "m2" }))).toMatchObject({ code: "intake_connection_invalid" });
    f.sql("UPDATE connections SET enabled=1, provider='feishu' WHERE connection_id='c1'");
    expect(f.ask(f.input({ messageId: "m3" }))).toMatchObject({ code: "intake_connection_invalid" });
    f.sql("UPDATE connections SET provider='dingtalk' WHERE connection_id='c1'");
    expect(f.ask(f.input({ messageId: "m4" }), false)).toMatchObject({ code: "intake_unavailable" });
    expect(f.ledger.listIntake({ limit: 10 })).toHaveLength(1);
  });

  test("malformed envelopes are ignored or answered with a fixed code, foreign types pass through", () => {
    const f = fixture();
    expect(handlePrivateTaskIntake({ type: "ready" }, f.ctx())).toBe(false);
    expect(handlePrivateTaskIntake({ type: "private_task_intake", requestId: "bad id!", input: f.input() }, f.ctx())).toBe(true);
    expect(f.sent).toHaveLength(0);
    expect(f.ask("junk")).toMatchObject({ code: "intake_invalid" });
  });
});

describe("workbench intake over the worker IPC", () => {
  test("a message for the worker's own account, connection and private_task installation is written", () => {
    const f = fixture();
    expect(f.ask(f.workbenchInput())).toMatchObject({ result: "ok", created: true });
    expect(f.ledger.listIntake({ limit: 5 })).toMatchObject([{
      provider: "workbench", connectionScope: `workbench:wb:${f.accountId}`, sender: { subjectKind: "account", subjectId: f.accountId, clientId: "wb" },
    }]);
  });
  test("another account in the sender, the wrong corp or a group conversation is refused and writes nothing", () => {
    const f = fixture();
    const other = { clientId: "wb", corpId: OTHER, subjectKind: "account" as const, subjectId: OTHER, displayName: "Eve" };
    for (const over of [
      { sender: other },
      { sender: { ...other, subjectId: f.accountId } },
      { sender: { ...other, corpId: f.accountId } },
      { sender: { ...f.workbenchInput().sender, clientId: "someone-else" } },
      { conversationKind: "group" as const },
    ]) expect(f.ask(f.workbenchInput(over))).toMatchObject({ result: "refused", code: "intake_connection_invalid" });
    expect(f.ledger.listIntake({ limit: 5 })).toEqual([]);
  });
  test("a host or Agent owner of another account is an account mismatch", () => {
    const f = fixture();
    expect(f.ask(f.workbenchInput({ hostAccountId: OTHER }))).toMatchObject({ result: "refused", code: "intake_account_mismatch" });
    expect(f.ask(f.workbenchInput({ agentOwnerId: OTHER }))).toMatchObject({ result: "refused", code: "intake_account_mismatch" });
    expect(f.ledger.listIntake({ limit: 5 })).toEqual([]);
  });
  test("the wrong installation (conversation mode, other connection, other conversation, DingTalk's) is refused", () => {
    const f = fixture();
    for (const installationId of [f.plain, f.otherConn, f.inst]) {
      expect(f.ask(f.workbenchInput({ installationId }))).toMatchObject({ result: "refused" });
    }
    expect(f.ask(f.workbenchInput({ conversationId: "elsewhere" }))).toMatchObject({ result: "refused", code: "intake_installation_invalid" });
    expect(f.ask(f.workbenchInput({ installationId: "no-such-installation" }))).toMatchObject({ result: "refused", code: "intake_installation_invalid" });
    expect(f.ledger.listIntake({ limit: 5 })).toEqual([]);
  });
  test("a workbench message cannot ride a DingTalk connection, nor a DingTalk message the workbench one", () => {
    const f = fixture();
    expect(f.ask(f.workbenchInput({ connectionId: "c1", installationId: f.inst, conversationId: "g1", sender: { ...f.workbenchInput().sender, clientId: "c1" } })))
      .toMatchObject({ result: "refused", code: "intake_connection_invalid" });
    expect(f.ask(f.input({ connectionId: "wb", installationId: f.wb, conversationId: "wbc", conversationKind: "direct" })))
      .toMatchObject({ result: "refused", code: "intake_connection_invalid" });
    expect(f.ask(f.input({ sender: { ...sender, subjectKind: "account" } }))).toMatchObject({ result: "refused", code: "intake_connection_invalid" });
    expect(f.ledger.listIntake({ limit: 5 })).toEqual([]);
  });
  test("a stopped worker is refused", () => {
    const f = fixture();
    expect(f.ask(f.workbenchInput(), false)).toMatchObject({ result: "refused", code: "intake_unavailable" });
  });
});

describe("worker intake port", () => {
  const ok = { created: true };
  test("resolves on ok, rejects on refusal, ignores malformed answers until timeout", async () => {
    const sentUp: Array<{ requestId: string }> = [];
    const w = createWorkerIntakePort(m => { sentUp.push(m as { requestId: string }); }, { timeoutMs: 40 });
    const f = fixture();
    const first = w.port.submit(f.input());
    w.receive({ type: "private_task_intake_result", requestId: sentUp[0]!.requestId, result: "ok", created: true, extra: 1 });
    w.receive({ type: "private_task_intake_result", requestId: sentUp[0]!.requestId, result: "ok" });
    w.receive({ type: "private_task_intake_result", requestId: "other", result: "ok", created: true });
    await expect(first).rejects.toThrow("intake_timeout");
    const second = w.port.submit(f.input());
    w.receive({ type: "private_task_intake_result", requestId: sentUp[1]!.requestId, result: "ok", created: true });
    expect(await second).toEqual(ok);
    const third = w.port.submit(f.input());
    w.receive({ type: "private_task_intake_result", requestId: sentUp[2]!.requestId, result: "refused", code: "intake_failed" });
    await expect(third).rejects.toThrow("intake_failed");
    w.close();
    await expect(w.port.submit(f.input())).rejects.toThrow();
  });

  test("a failing send rejects", async () => {
    const w = createWorkerIntakePort(() => { throw new Error("pipe closed"); });
    await expect(w.port.submit(fixture().input())).rejects.toThrow("intake_unavailable");
  });
});

describe("delivery", () => {
  test('a robot message crosses account-worker IPC with the trusted bot and new recipient intact', async () => {
    const f = fixture();
    const id = intake(f, { ingressRobotCode: 'robot' });
    const requestId = crypto.randomUUID();
    f.ledger.claimIntake('coordinator', { limit: 1, staleAfterMs: 60000 });
    f.ledger.settleIntake('coordinator', id, { outcome: 'task', userId: f.accountId, requestId });
    const coordinator = new ChannelTaskCoordinator({ ledger: f.ledger, tasks: {} as never, resolveSender: () => ({ userId: f.accountId }), admission: () => ({ allowed: true }), loadAgent: () => f.agent, policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: [] }) });
    const queued = coordinator.sendDingTalkMessage(f.accountId, requestId, { user_id: '172049', text: '你好\n指南', idempotency_key: 'guide' });
    const targets: MessageTarget[] = [];
    let link!: PrivateTaskParentLink;
    const handler = createWorkerDeliveryHandler({ send: async target => { targets.push(target); return { providerMessageId: 'receipt', mode: 'proactive' }; } }, message => link.handle(message), undefined, undefined,
      connectionId => { const registry = Registry.openReadOnly(f.layout.paths.registryDb); if (registry === null) return null; try { return registry.getConnection(connectionId); } finally { registry.close(); } });
    link = new PrivateTaskParentLink({ ...f.ctx(), send: message => { handler(message); }, pump: { pollMs: 60000 } });
    cleanups.push(() => link.stop()); link.startPump(); await link.tick();
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({ senderId: '172049', connectionId: 'c1', expectedDingTalkBot: { clientId: 'app', robotCode: 'robot' } });
    expect(coordinator.dingTalkMessageStatus(f.accountId, requestId, queued.delivery_id)).toMatchObject({ status: 'sent' });
  });
  function worker(f: ReturnType<typeof fixture>, behavior: (t: MessageTarget, text: string) => void | Promise<void>, answer = true) {
    const targets: Array<{ target: MessageTarget; text: string }> = [];
    let link!: PrivateTaskParentLink;
    const handler = createWorkerDeliveryHandler({
      send: async (target, message) => { targets.push({ target, text: message.format === "text" ? message.text : "" }); await behavior(target, targets.at(-1)!.text); return { messageId: "x" } as never; },
    }, m => { link.handle(m); });
    link = new PrivateTaskParentLink({ ...f.ctx(), ledger: () => f.ledger, deliveryTimeoutMs: 30, pump: { pollMs: 60_000 },
      send: m => { if (answer) handler(m); } });
    cleanups.push(() => link.stop());
    return { link, targets };
  }
  const intake = (f: ReturnType<typeof fixture>, over: Partial<SubmitIntakeInput> = {}) =>
    f.ledger.submitIntake(f.input(over)).intakeId;
  const enqueue = (f: ReturnType<typeof fixture>, intakeId: string, key = "k", text = "reply") =>
    f.ledger.enqueueDelivery({ intakeId, dedupeKey: key, kind: "result", audience: "initiator", text }).deliveryId;
  const state = (f: ReturnType<typeof fixture>, intakeId: string) => f.ledger.listDeliveries({ intakeId })[0]!;

  test("a row for account X goes only to X's worker; sent settles it; group maps to the conversation id", async () => {
    const x = fixture();
    const id = intake(x);
    enqueue(x, id, "k", "SECRET");
    // Y is another account's worker over the SAME ledger.
    const y = fixture();
    const wy = worker({ ...y, ledger: x.ledger } as never, () => {});
    const wx = worker(x, () => {});
    wy.link.startPump(); wx.link.startPump();
    await wy.link.tick();
    expect(wy.targets).toHaveLength(0);
    await wx.link.tick();
    expect(wx.targets).toHaveLength(1);
    expect(wx.targets[0]).toMatchObject({ text: "SECRET", target: { connectionId: "c1", conversationId: "g1", conversationKind: "group" } });
    expect(state(x, id)).toMatchObject({ state: "sent" });
  });

  test("direct conversation goes to the intake's sender; an open id is rejected", async () => {
    const f = fixture();
    const direct = intake(f, { conversationKind: "direct", conversationId: "d1" });
    enqueue(f, direct);
    const w = worker(f, () => {});
    w.link.startPump(); await w.link.tick();
    expect(w.targets[0]!.target).toMatchObject({ conversationKind: "direct", senderId: "staff-1" });
    const open = intake(f, { conversationKind: "direct", conversationId: "d2", sender: { ...sender, subjectKind: "open", subjectId: "open-1" } });
    enqueue(f, open);
    await w.link.tick();
    expect(state(f, open)).toMatchObject({ state: "failed", errorCode: "send_rejected" });
    expect(w.targets).toHaveLength(1);
  });

  test("retry reschedules, a permanent channel error is rejected", async () => {
    const f = fixture();
    const a = intake(f); enqueue(f, a);
    const w = worker(f, () => { throw new Error("secret transport failure"); });
    w.link.startPump(); await w.link.tick();
    expect(state(f, a)).toMatchObject({ state: expect.not.stringMatching(/^(sent|failed)$/), errorCode: "send_failed", attempts: 1 });
    const b = fixture();
    const c = intake(b); enqueue(b, c);
    const w2 = worker(b, () => { throw new ChannelSendError("permanent", "no"); });
    w2.link.startPump(); await w2.link.tick();
    expect(state(b, c)).toMatchObject({ state: "failed", errorCode: "send_rejected" });
  });

  test("a worker that never answers is a retry; with no worker the row stays queued", async () => {
    const f = fixture();
    const a = intake(f); enqueue(f, a);
    const w = worker(f, () => {}, false);
    w.link.startPump(); await w.link.tick();
    expect(state(f, a)).toMatchObject({ errorCode: "send_failed", attempts: 1 });
    const g = fixture();
    const b = intake(g); enqueue(g, b);
    expect(state(g, b)).toMatchObject({ state: "queued", attempts: 0 });
    const idle = new PrivateTaskParentLink({ ...g.ctx(), pump: { pollMs: 60_000 } });
    await idle.tick();
    expect(state(g, b)).toMatchObject({ state: "queued", attempts: 0 });
  });

  test("malformed delivery requests are rejected without text and foreign messages pass", async () => {
    const replies: unknown[] = [];
    const h = createWorkerDeliveryHandler({ send: async () => { throw new Error("must not send"); } }, m => replies.push(m));
    expect(h({ type: "ready" })).toBe(false);
    expect(h({ type: "private_task_delivery", requestId: "r", delivery: {}, intake: {} })).toBe(true);
    expect(replies).toEqual([{ type: "private_task_delivery_result", requestId: "r", result: "rejected" }]);
  });
});

test("delivery IPC retains an allowlisted provider failure code without leaking error text", async () => {
 const replies: any[] = [];
 const handler = createWorkerDeliveryHandler({send: async () => {throw new ChannelSendError("permanent", "DingTalk proactive direct send failed: chatbotId.notAllow.sendOTO: SECRET", "dingtalk_oto_not_allowed");}}, m=>replies.push(m));
 handler({type:"private_task_delivery",requestId:"diagnostic",delivery:{deliveryId:"d",targetKind:"direct",connectionId:"c",conversationId:"v",conversationKind:"direct",recipient:{subjectKind:"staff",subjectId:"u"},text:"reply"},intake:{subjectKind:"staff",subjectId:"u"}});
 await new Promise(resolve=>setTimeout(resolve,10));
 expect(replies).toEqual([{type:"private_task_delivery_result",requestId:"diagnostic",result:"rejected",code:"dingtalk_oto_not_allowed"}]);
 expect(JSON.stringify(replies)).not.toContain("SECRET");
});


test("worker IPC retains image bytes and rejects malformed image input", () => {
  const f = fixture();
  const image = { mime: "image/png", filename: "photo.png", dataBase64: "AQID" };
  expect(f.ask(f.input({ images: [image] }))).toMatchObject({ result: "ok" });
  expect(f.ledger.claimIntake("image-test", { limit: 1, staleAfterMs: 1000 })[0]?.images).toEqual([image]);
  expect(f.ask(f.input({ images: [{ ...image, dataBase64: "invalid" }] }))).toMatchObject({ result: "refused" });
});

describe("workbench delivery and decisions over the worker IPC", () => {
  const REQUEST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const taskIntake = (f: ReturnType<typeof fixture>, over: Partial<SubmitIntakeInput> = {}, requestId = REQUEST, userId = f.accountId) => {
    const { intakeId } = f.ledger.submitIntake(f.workbenchInput(over));
    f.ledger.claimIntake("t", { limit: 5, staleAfterMs: 1000 });
    f.ledger.settleIntake("t", intakeId, { outcome: "task", userId, requestId });
    return intakeId;
  };
  const link = (f: ReturnType<typeof fixture>, allowed = true) => {
    const replies: Array<Record<string, unknown>> = [];
    const parent = new PrivateTaskParentLink({ ...f.ctx(allowed), ledger: () => f.ledger, send: m => { replies.push(m as Record<string, unknown>); } });
    cleanups.push(() => parent.stop());
    const decide = (input: Record<string, unknown>, id = "d1") => { replies.length = 0; parent.handle({ type: "private_task_decision", requestId: id, input }); return replies[0]!; };
    return { parent, decide, replies };
  };
  const input = (f: ReturnType<typeof fixture>, over: Record<string, unknown> = {}) => ({ conversationId: "wbc", requestId: REQUEST, approvalId: "ap1", decision: "approve", expectedRevision: 2, ...over });

  test("the root records a decision for the worker's own workbench task and nothing else", () => {
    const f = fixture(); taskIntake(f);
    const { decide } = link(f);
    expect(decide(input(f))).toEqual({ type: "private_task_decision_result", requestId: "d1", result: "ok" });
    expect(f.ledger.listDecisions({ requestId: REQUEST })).toMatchObject([{ userId: f.accountId, conversationId: "wbc", approvalId: "ap1", decision: "approve", expectedRevision: 2, state: "queued" }]);
    // the same decision again is idempotent; a different one for the same approval is a conflict
    expect(decide(input(f))).toMatchObject({ result: "ok" });
    expect(decide(input(f, { decision: "reject" }))).toMatchObject({ result: "refused", code: "decision_conflict" });
    expect(f.ledger.listDecisions({ requestId: REQUEST })).toHaveLength(1);
  });

  test("another conversation, an unknown or foreign request, another account's task and a DingTalk task are refused with nothing recorded", () => {
    const f = fixture(); taskIntake(f);
    const { decide } = link(f);
    expect(decide(input(f, { conversationId: "elsewhere" }))).toMatchObject({ result: "refused", code: "decision_not_found" });
    expect(decide(input(f, { requestId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }))).toMatchObject({ result: "refused", code: "decision_not_found" });
    // a task of another account that happens to sit in this ledger (the ledger is shared by every worker)
    const g = fixture();
    const foreign = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    taskIntake(g, {}, foreign, OTHER);
    const viaG = link({ ...g, ledger: g.ledger } as never);
    expect(viaG.decide(input(g, { requestId: foreign }))).toMatchObject({ result: "refused", code: "decision_not_found" });
    // a DingTalk task of the same account
    const dingtalk = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const { intakeId } = f.ledger.submitIntake(f.input({ messageId: "dt-1" }));
    f.ledger.claimIntake("t", { limit: 5, staleAfterMs: 1000 });
    f.ledger.settleIntake("t", intakeId, { outcome: "task", userId: f.accountId, requestId: dingtalk });
    expect(decide(input(f, { requestId: dingtalk, conversationId: "g1" }))).toMatchObject({ result: "refused", code: "decision_not_found" });
    expect(f.ledger.listDecisions({ requestId: REQUEST })).toEqual([]);
    expect(g.ledger.listDecisions({ requestId: foreign })).toEqual([]);
  });

  test("malformed input, a stopped worker and a message naming extra fields are refused with fixed codes", () => {
    const f = fixture(); taskIntake(f);
    const { decide } = link(f);
    expect(decide(input(f, { decision: "maybe" }))).toMatchObject({ result: "refused", code: "decision_invalid" });
    expect(decide(input(f, { expectedRevision: 0 }))).toMatchObject({ result: "refused", code: "decision_invalid" });
    expect(decide(input(f, { requestId: "not-a-uuid" }))).toMatchObject({ result: "refused", code: "decision_invalid" });
    expect(decide({ ...input(f), userId: OTHER })).toMatchObject({ result: "refused", code: "decision_invalid" });
    expect(link(f, false).decide(input(f))).toMatchObject({ result: "refused", code: "decision_unavailable" });
    expect(f.ledger.listDecisions({ requestId: REQUEST })).toEqual([]);
  });

  test("the worker's port round-trips the root's answer, times out as unavailable and refuses after close", async () => {
    const f = fixture(); taskIntake(f);
    const listeners: Array<(m: unknown) => void> = [];
    // the root's replies go back down to the worker's listener
    const root = new PrivateTaskParentLink({ ...f.ctx(), ledger: () => f.ledger, send: m => { for (const l of listeners) l(m); } });
    cleanups.push(() => root.stop());
    const ipc = { connected: true, send: (m: unknown) => { root.handle(m); return true; }, on: (event: string, l: (m: unknown) => void) => { if (event === "message") listeners.push(l); }, removeListener: () => {} };
    const worker = attachWorkerPrivateTask({ send: async () => ({ providerMessageId: "x", mode: "proactive" }) } as never, ipc as never, { timeoutMs: 40 });
    expect(await worker.decide({ conversationId: "wbc", requestId: REQUEST, approvalId: "ap1", decision: "reject", expectedRevision: 3 })).toBe("ok");
    expect(await worker.decide({ conversationId: "elsewhere", requestId: REQUEST, approvalId: "ap1", decision: "reject", expectedRevision: 3 })).toBe("decision_not_found");
    const silent = attachWorkerPrivateTask({ send: async () => ({ providerMessageId: "x", mode: "proactive" }) } as never, { connected: true, send: () => true, on: () => {}, removeListener: () => {} } as never, { timeoutMs: 20 });
    expect(await silent.decide({ conversationId: "wbc", requestId: REQUEST, approvalId: "ap1", decision: "reject", expectedRevision: 3 })).toBe("decision_unavailable");
    silent.close();
    expect(await silent.decide({ conversationId: "wbc", requestId: REQUEST, approvalId: "ap1", decision: "reject", expectedRevision: 3 })).toBe("decision_unavailable");
    worker.close();
  });

  test("a workbench account delivery goes to the worker's workbench sink with its kind, key, task and card, never to the channel adapter", async () => {
    const f = fixture(); const intakeId = taskIntake(f);
    const card = JSON.stringify({ kind: "approval", approvalId: "ap1" });
    f.ledger.enqueueDelivery({ intakeId, requestId: REQUEST, dedupeKey: "approval:ap1", kind: "approval_needed", audience: "conversation", text: "fallback", cardJson: card });
    const sink: unknown[] = []; const channelSends: unknown[] = [];
    let parent!: PrivateTaskParentLink;
    const handler = createWorkerDeliveryHandler({ send: async (t) => { channelSends.push(t); return { providerMessageId: "x", mode: "proactive" } as never; } }, m => { parent.handle(m); }, undefined,
      { deliver: input => { sink.push(input); } });
    parent = new PrivateTaskParentLink({ ...f.ctx(), ledger: () => f.ledger, pump: { pollMs: 60_000 }, send: m => { handler(m); } });
    cleanups.push(() => parent.stop());
    parent.startPump(); await parent.tick();
    expect(channelSends).toEqual([]);
    expect(sink).toEqual([{ deliveryId: expect.any(String), connectionId: "wb", conversationId: "wbc", kind: "approval_needed", dedupeKey: "approval:ap1", requestId: REQUEST, text: "fallback", cardJson: card }]);
    expect(f.ledger.listDeliveries({ intakeId })[0]).toMatchObject({ state: "sent" });
  });

  test("a sink that fails is retried, and one that rejects fails the delivery with a fixed code", async () => {
    for (const [error, expected] of [[new Error("db locked"), { state: "queued", errorCode: "send_failed" }], [null, { state: "failed", errorCode: "send_rejected" }]] as const) {
      const f = fixture(); const intakeId = taskIntake(f);
      f.ledger.enqueueDelivery({ intakeId, requestId: REQUEST, dedupeKey: "result", kind: "result", audience: "initiator", text: "r" });
      let parent!: PrivateTaskParentLink;
      const handler = createWorkerDeliveryHandler({ send: async () => { throw new Error("must not send"); } }, m => { parent.handle(m); }, undefined,
        { deliver: () => { if (error !== null) throw error; throw new PrivateTaskSendRejected("conversation unavailable"); } });
      parent = new PrivateTaskParentLink({ ...f.ctx(), ledger: () => f.ledger, pump: { pollMs: 60_000 }, send: m => { handler(m); } });
      cleanups.push(() => parent.stop());
      parent.startPump(); await parent.tick();
      expect(f.ledger.listDeliveries({ intakeId })[0]).toMatchObject(expected);
    }
  });
});

describe("onboarding private delivery across the worker boundary", () => {
  const flushDelivery = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
  const wire = (change: Record<string, unknown> = {}) => ({ type: "private_task_delivery", requestId: "onboard-1", delivery: {
    deliveryId: "delivery-1", dedupeKey: "registration_help:private", kind: "account_needed", audience: "initiator", hostAccountId: OTHER,
    targetKind: "direct", connectionId: "c1", conversationId: "g1", conversationKind: "group", recipient: { subjectKind: "staff", subjectId: "staff-1" }, text: "PRIVATE", robotId: null,
  }, intake: { provider: "dingtalk", hostAccountId: OTHER, connectionId: "c1", conversationId: "g1", conversationKind: "group", clientId: "app", corpId: "corp", ingressRobotCode: "robot", subjectKind: "staff", subjectId: "staff-1" }, ...change });
  test("worker verifies original identity fields and current connection before transport", async () => {
    const sent: unknown[] = [], replies: unknown[] = [];
    let current = { connectionId: "c1", provider: "dingtalk" as const, enabled: true, clientId: "app", robotCode: "robot" };
    const handler = createWorkerDeliveryHandler({ send: async (target, message) => { sent.push({ target, message }); return { providerMessageId: "sent", mode: "proactive" }; } }, message => replies.push(message), undefined, undefined, () => current);
    handler(wire()); await flushDelivery();
    expect(replies).toEqual([expect.objectContaining({ result: "sent" })]); expect(sent).toEqual([expect.objectContaining({ target: expect.objectContaining({ senderId: "staff-1", connectionId: "c1", conversationKind: "direct" }) })]);
    current = { ...current, clientId: "new-bot" }; handler(wire({ requestId: "replay" })); await flushDelivery();
    expect(replies[1]).toMatchObject({ result: "rejected" }); expect(sent).toHaveLength(1);
    current = { ...current, clientId: "app", robotCode: "other-robot" }; handler(wire({ requestId: "robot-replay" })); await flushDelivery(); expect(replies[2]).toMatchObject({ result: "rejected" }); expect(sent).toHaveLength(1);
    const missing = wire(); delete (missing.intake as any).corpId; handler(missing); await flushDelivery(); expect(replies[3]).toMatchObject({ result: "rejected" }); expect(sent).toHaveLength(1);
  });
  test("parent rejects recipient/host overrides before forwarding and preserves original intake facts", async () => {
    const f = fixture(), forwarded: any[] = [], id = f.ledger.submitIntake(f.input()).intakeId;
    f.ledger.enqueueDelivery({ intakeId: id, dedupeKey: "registration_help:private", kind: "account_needed", audience: "initiator", targetKind: "direct", recipient: { subjectKind: "staff", subjectId: "staff-2" }, text: "PRIVATE" });
    const link = new PrivateTaskParentLink({ ...f.ctx(), send: message => { forwarded.push(message); }, deliveryTimeoutMs: 1, pump: { pollMs: 60_000 } }); cleanups.push(() => link.stop()); link.startPump(); await link.tick();
    expect(forwarded).toEqual([]); expect(f.ledger.listDeliveries({ intakeId: id })[0]).toMatchObject({ state: "failed", errorCode: "send_rejected" });
    const valid = f.ledger.submitIntake(f.input()).intakeId;
    f.ledger.enqueueDelivery({ intakeId: valid, dedupeKey: "registration_help:private", kind: "account_needed", audience: "initiator", targetKind: "direct", text: "PRIVATE" });
    link.stop();
    const channelSends: MessageTarget[] = [];
    const worker = createWorkerDeliveryHandler({ send: async target => { channelSends.push(target); return { providerMessageId: "sent", mode: "proactive" }; } }, reply => ready.handle(reply), undefined, undefined, () => ({ connectionId: "c1", provider: "dingtalk", enabled: true, clientId: "app", robotCode: "robot" }));
    const ready = new PrivateTaskParentLink({ ...f.ctx(), send: message => { forwarded.push(message); worker(message); }, pump: { pollMs: 60_000 } }); cleanups.push(() => ready.stop());
    ready.startPump(); await ready.tick(); expect(channelSends).toEqual([expect.objectContaining({ senderId: "staff-1", conversationKind: "direct", connectionId: "c1" })]);
    expect(forwarded).toEqual([expect.objectContaining({ delivery: expect.objectContaining({ hostAccountId: f.accountId, audience: "initiator" }), intake: expect.objectContaining({ provider: "dingtalk", hostAccountId: f.accountId, connectionId: "c1", conversationId: "g1", conversationKind: "group", clientId: "app", corpId: "corp", ingressRobotCode: "robot", subjectId: "staff-1" }) })]);
  });
  for (const sql of ["DELETE FROM connections WHERE connection_id='c1'", "UPDATE connections SET enabled=0 WHERE connection_id='c1'", "UPDATE connections SET client_id='new-bot' WHERE connection_id='c1'", "UPDATE connections SET robot_code='new-robot' WHERE connection_id='c1'"]) test("parent checks current tenant connection before forwarding: " + sql.split(" ")[0], async () => {
    const f = fixture(), forwarded: unknown[] = [], id = f.ledger.submitIntake(f.input()).intakeId;
    f.ledger.enqueueDelivery({ intakeId: id, dedupeKey: "registration_help:private", kind: "account_needed", audience: "initiator", targetKind: "direct", text: "PRIVATE" }); f.sql(sql);
    const link = new PrivateTaskParentLink({ ...f.ctx(), send: message => { forwarded.push(message); }, deliveryTimeoutMs: 1, pump: { pollMs: 60_000 } }); cleanups.push(() => link.stop()); link.startPump(); await link.tick();
    expect(forwarded).toEqual([]); expect(f.ledger.listDeliveries({ intakeId: id })[0]).toMatchObject({ state: "failed", errorCode: "send_rejected" });
  });
});


test("ordinary DingTalk installation hands off Q&A through the same admission boundary", () => {
  const f = fixture();
  expect(f.ask(f.input({ installationId: f.plain, conversationId: "g2" }))).toMatchObject({ result: "ok", created: true });
});

test("worker intake rejects mismatched frozen receiver bot before ledger writes", () => {
  const f = fixture();
  expect(f.ask(f.input({ ingressRobotCode: "other-robot" }))).toMatchObject({ result: "refused", code: "intake_connection_invalid" });
  expect(f.ledger.listIntake({ limit: 5 })).toEqual([]);
});

test("legacy Q&A intake without frozen bot is admitted but cannot deliver onboarding privately", async () => {
  const f = fixture(), input = f.input({ installationId: f.plain, conversationId: "g2" }); delete input.ingressRobotCode;
  expect(f.ask(input)).toMatchObject({ result: "ok", created: true });
  const intake = f.ledger.listIntake({ limit: 5 })[0]!; expect(intake.ingressRobotCode).toBeNull();
  f.ledger.enqueueDelivery({ intakeId: intake.intakeId, dedupeKey: "registration_help:private", kind: "account_needed", audience: "initiator", targetKind: "direct", text: "PRIVATE" });
  const forwarded: unknown[] = [];
  const link = new PrivateTaskParentLink({ ...f.ctx(), send: message => forwarded.push(message), pump: { pollMs: 60_000 } }); cleanups.push(() => link.stop());
  link.startPump(); await link.tick();
  expect(forwarded).toEqual([]); expect(f.ledger.listDeliveries({ intakeId: intake.intakeId })[0]).toMatchObject({ state: "failed", errorCode: "send_rejected" });
});

describe("sender inspection over the worker IPC", () => {
  test("host-validated inspection returns readiness without creating a task", async () => {
    const f = fixture(); let inspected = 0;
    let worker: ReturnType<typeof createWorkerIntakePort>;
    const parent = new PrivateTaskParentLink({ ...f.ctx(),
      inspectSender: () => { inspected++; return { bound: true, personalExecution: true }; },
      send: message => { worker.receive(message); },
    });
    worker = createWorkerIntakePort(message => { parent.handle(message); });
    cleanups.push(() => { worker.close(); parent.stop(); });
    expect(await worker.port.inspectSender!(f.input())).toEqual({ bound: true, personalExecution: true });
    expect(inspected).toBe(1);
    expect(f.ledger.listIntake({ limit: 10 })).toEqual([]);
  });
  test("a forged host or receiving client never obtains sender readiness", async () => {
    const f = fixture(); let inspected = 0;
    let worker: ReturnType<typeof createWorkerIntakePort>;
    const parent = new PrivateTaskParentLink({ ...f.ctx(),
      inspectSender: () => { inspected++; return { bound: true, personalExecution: true }; },
      send: message => { worker.receive(message); },
    });
    worker = createWorkerIntakePort(message => { parent.handle(message); });
    cleanups.push(() => { worker.close(); parent.stop(); });
    for (const input of [f.input({ hostAccountId: OTHER }), f.input({ sender: { ...sender, clientId: "another-app" } })]) {
      await expect(worker.port.inspectSender!(input)).rejects.toThrow("sender_context_unavailable");
    }
    expect(inspected).toBe(0);
    expect(f.ledger.listIntake({ limit: 10 })).toEqual([]);
  });
});


test("worker stream IPC preserves native question metadata and five progress rows", async () => {
 const {createWorkerStreamHandler}=await import("../src/accounts/private-task-channel.ts");const replies:unknown[]=[],starts:unknown[]=[],updates:unknown[]=[];
 const handler=createWorkerStreamHandler({capabilities:()=>({} as any),startStream:async input=>{starts.push(input);},updateStream:async input=>{updates.push(input);}},reply=>replies.push(reply));
 const metadata={progress:["一","二","三","四","五"],waitingForInput:true,questionInteraction:{token:"10000000-0000-4000-8000-000000000001",choices:["确认创建"]}};
 handler({type:"private_task_stream_start",requestId:"start-question",input:{target:{connectionId:"c",conversationId:"cv",inboundTransportEventId:"m",conversationKind:"group",senderId:"staff"},streamId:"s",templateId:"tpl",contentKey:"content",content:"确认？",title:"等你回复",feedbackEnabled:false,...metadata}});
 handler({type:"private_task_stream_update",requestId:"update-question",input:{connectionId:"c",streamId:"s",operationId:"o",contentKey:"content",content:"确认？",full:true,final:false,error:false,...metadata}});
 await Bun.sleep(0);expect(starts[0]).toMatchObject(metadata);expect(updates[0]).toMatchObject(metadata);expect(replies).toHaveLength(2);
});

test("worker question callbacks derive the host account and reject foreign hosts or bot identities",async()=>{
 const f=fixture();f.ask(f.input());const intake=f.ledger.listIntake({limit:1})[0]!;
 f.ledger.ensureStreamRecord({streamId:intake.intakeId,intakeId:intake.intakeId,targetKind:"conversation",hostAccountId:f.accountId,connectionId:"c1",conversationId:"g1",conversationKind:"group",mode:"streaming"});
 let invoked=0;const listeners:Array<(m:unknown)=>void>=[];
 const parent=new PrivateTaskParentLink({...f.ctx(),acceptQuestionAction:async(event,host)=>{invoked++;expect(host).toBe(f.accountId);expect(event.actorId).toBe("staff-1");return {accepted:true,duplicate:false};},send:message=>listeners.forEach(l=>l(message))});
 const ipc={connected:true,send:(m:unknown)=>parent.handle(m),on:(kind:string,l:(m:unknown)=>void)=>{if(kind==="message")listeners.push(l);},removeListener:()=>{}};
 const worker=attachWorkerPrivateTask({send:async()=>({providerMessageId:"x",mode:"proactive"})} as never,ipc as never,{timeoutMs:50});
 const event={connectionId:"c1",providerEventId:"e",streamId:intake.intakeId,actorId:"staff-1",receiver:{clientId:"app",robotCode:"robot"},token:"10000000-0000-4000-8000-000000000001",choiceIndex:0,occurredAt:1};
 try{expect(await worker.questionAction(event)).toEqual({accepted:true,duplicate:false});expect(await worker.questionAction({...event,receiver:{clientId:"app",robotCode:"wrong"}})).toEqual({accepted:false,duplicate:false});expect(invoked).toBe(1);
 const denied:unknown[]=[];const foreign=new PrivateTaskParentLink({...f.ctx(),accountId:OTHER,acceptQuestionAction:async()=>{throw Error("foreign worker must not reach handler");},send:m=>denied.push(m)});
 foreign.handle({type:"private_task_question_action",requestId:"foreign",event});await Bun.sleep(0);expect(denied[0]).toMatchObject({accepted:false});foreign.stop();
 }finally{worker.close();parent.stop();}
});

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { PersonalControlError } from "../src/accounts/personal-tools/control-validation.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import {
  PRIVATE_TASK_ACCOUNT_REQUIRED_TEXT,
  PRIVATE_TASK_ACK_TEXT,
  PRIVATE_TASK_IDENTITY_UNAVAILABLE_TEXT,
  PRIVATE_TASK_TEXT_ONLY_TEXT,
  PRIVATE_TASK_UNAVAILABLE_TEXT,
  createLedgerIntakePort,
  decidePrivateTaskIntake,
  type PrivateTaskIntakeContext,
  type PrivateTaskIntakePort,
} from "../src/dispatch/private-task-intake.ts";
import type { ChannelEvent } from "../src/domain.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const HOST = PLATFORM_OWNER_ACCOUNT_ID;

function eventOf(over: Partial<ChannelEvent> = {}): ChannelEvent {
  return {
    provider: "dingtalk", connectionId: "c1", transportEventId: "e1", conversationId: "conv", conversationKind: "direct",
    conversationTitle: "", senderId: "staff-1", senderDisplayName: "Ann", senderCorpId: "corp-1", senderSubjectKind: "staff",
    mentioned: false, messageType: "text", text: "做点事", occurredAt: 0, receivedAt: 0, ...over,
  } as ChannelEvent;
}
function ctx(over: Partial<ChannelEvent> = {}, extra: Partial<PrivateTaskIntakeContext> = {}): PrivateTaskIntakeContext {
  return { event: eventOf(over), hostAccountId: HOST, installationId: "inst", agentId: "agent", agentRevision: 3, clientId: "client-1", ...extra };
}

test("decision: direct message submits with the full identity", () => {
  expect(decidePrivateTaskIntake(ctx())).toEqual({
    action: "submit",
    input: {
      provider: "dingtalk", hostAccountId: HOST, connectionId: "c1", installationId: "inst", conversationId: "conv",
      conversationKind: "direct", messageId: "e1",
      sender: { clientId: "client-1", corpId: "corp-1", subjectKind: "staff", subjectId: "staff-1", displayName: "Ann" },
      agentOwnerId: HOST, agentId: "agent", agentRevision: 3, text: "做点事",
    },
  });
  expect(decidePrivateTaskIntake(ctx({ senderCorpId: "" }))).toMatchObject({ action: "submit" });
});

test("decision: text-only DingTalk rich text enters the same private task path", () => {
  expect(decidePrivateTaskIntake(ctx({ messageType: "rich_text", text: "Formatted request" }))).toMatchObject({
    action: "submit", input: { text: "Formatted request" },
  });
  for (const over of [
    { messageType: "rich_text" as const, text: "  " },
    { messageType: "rich_text" as const, attachments: [{ kind: "image" as const, downloadCode: "d", filename: "" }] },
  ]) expect(decidePrivateTaskIntake(ctx(over))).toMatchObject({ action: "refuse", code: "private_task_text_only" });
});

test("private task image ingress downloads and retains images without starting the conversation", async () => {
  const f = taskFixture();
  f.accept("image-input", { messageType: "image", text: "", attachments: [{ kind: "image", downloadCode: "image-code", filename: "photo.png" }] });
  const dependencies = f.dependencies();
  dependencies.channels.fetchInboundMedia = async () => ({ mime: "image/png", bytes: new Uint8Array([1, 2, 3]) });
  await new Dispatcher(dependencies).tick();
  const rows = f.claim();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ text: "[图片]", images: [{ mime: "image/png", filename: "photo.png", dataBase64: "AQID" }] });
  expect(f.fixture.runtime.calls).toHaveLength(0);
});

test("decision: group needs a mention, reply mode does not widen it", () => {
  expect(decidePrivateTaskIntake(ctx({ conversationKind: "group", mentioned: false }))).toEqual({ action: "ignore" });
  expect(decidePrivateTaskIntake(ctx({ conversationKind: "group", mentioned: true }))).toMatchObject({
    action: "submit", input: { conversationKind: "group" },
  });
});

test("decision: bot and unknown senders are ignored", () => {
  expect(decidePrivateTaskIntake(ctx({ senderKind: "bot" }))).toEqual({ action: "ignore" });
  expect(decidePrivateTaskIntake(ctx({ senderKind: "unknown" }))).toEqual({ action: "ignore" });
});

test("decision: refusals", () => {
  expect(decidePrivateTaskIntake(ctx({ provider: "feishu" }))).toMatchObject({ action: "refuse", code: "private_task_provider_unsupported" });
  for (const over of [
    { messageType: "image" as const }, { messageType: "unsupported" as const }, { text: "  " },
    { attachments: [{ kind: "image" as const, downloadCode: "d", filename: "" }] },
  ]) {
    expect(decidePrivateTaskIntake(ctx(over))).toEqual({ action: "refuse", code: "private_task_text_only", text: PRIVATE_TASK_TEXT_ONLY_TEXT });
  }
  for (const over of [{ senderCorpId: undefined }, { senderSubjectKind: undefined }]) {
    expect(decidePrivateTaskIntake(ctx(over))).toEqual({
      action: "refuse", code: "private_task_identity_unavailable", text: PRIVATE_TASK_IDENTITY_UNAVAILABLE_TEXT,
    });
  }
  for (const clientId of [null, "", "  "]) {
    expect(decidePrivateTaskIntake(ctx({}, { clientId }))).toMatchObject({ action: "refuse", code: "private_task_connection_unavailable" });
  }
  expect(decidePrivateTaskIntake(ctx({ conversationKind: "unknown" }))).toMatchObject({ action: "refuse", code: "private_task_conversation_unsupported" });
});

const dirs: string[] = [];
const ledgers: ChannelTaskLedger[] = [];
afterEach(() => {
  for (const l of ledgers.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function taskFixture(options: { provider?: "dingtalk" | "feishu" } = {}) {
  const fixture = makeDispatchFixture(options);
  const dir = mkdtempSync(join(tmpdir(), "voxloom-intake-"));
  dirs.push(dir);
  const ledger = ChannelTaskLedger.open(dir);
  ledgers.push(ledger);
  const bound = fixture.bind("conv", "Task Agent", "Instruction", { conversationKind: "direct" });
  const installation = fixture.registry.setInstallationTaskMode(bound.installationId, "private_task", bound.revision);
  const base = { ...fixture.dependencies };
  // R6-2: the sender must be vouched for by the host to run as themselves; these fixtures are about the intake plumbing, so the sender is registered.
  const registered = (): { bound: true; personalExecution: true; selfRoute: "sender_registered" } => ({ bound: true, personalExecution: true, selfRoute: "sender_registered" });
  const dependencies = (port: PrivateTaskIntakePort | null = createLedgerIntakePort(ledger), ingressIsolated?: boolean) => ({
    ...base, ...(port === null ? {} : { privateTaskIntake: { port: { inspectSender: registered, ...port }, hostAccountId: HOST, ...(ingressIsolated === undefined ? {} : { ingressIsolated }) } }),
  });
  const accept = (id: string, over: Record<string, unknown> = {}) => fixture.registry.acceptEvent({
    ...eventOf({ transportEventId: id, conversationId: "conv", conversationKind: "direct" }),
    provider: "dingtalk", recipientClientId: fixture.registry.getConnection("c1")!.clientId, recipientRobotCode: fixture.registry.getConnection("c1")!.robotCode, ...over,
  } as ChannelEvent).inboxId;
  const claim = () => ledger.claimIntake("test-consumer", { limit: 10, staleAfterMs: 60_000 });
  const retained = () => fixture.workspaceManager.open(installation).inboundMessageCount();
  const texts = () => fixture.channel.sent.map(s => s.message.text);
  return { fixture, ledger, installation, dependencies, accept, claim, retained, texts };
}

test("the dispatcher stamps ingressIsolated from its own flag (default false)", async () => {
  for (const [flag, expected] of [[undefined, false], [false, false], [true, true]] as const) {
    const f = taskFixture();
    f.accept("e1");
    await new Dispatcher(f.dependencies(undefined, flag)).tick();
    expect(f.ledger.listIntake({ limit: 5 }).map(row => row.ingressIsolated)).toEqual([expected]);
  }
});

test("task mode direct message creates one intake without a separate acknowledgement", async () => {
  const f = taskFixture();
  f.accept("e1");
  await new Dispatcher(f.dependencies()).tick();
  const rows = f.claim();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    hostAccountId: HOST, connectionId: "c1", installationId: f.installation.installationId, conversationId: "conv",
    conversationKind: "direct", messageId: "e1", agentOwnerId: HOST, agentId: f.installation.agentId,
    agentRevision: f.fixture.registry.resolveInstallationAgent(f.installation)!.revision, text: "做点事",
    sender: { corpId: "corp-1", subjectKind: "staff", subjectId: "staff-1", displayName: "Ann" },
  });
  expect(rows[0]!.sender.clientId).toBe(f.fixture.registry.getConnection("c1")!.clientId);
  expect(f.fixture.runtime.calls).toHaveLength(0);
  expect(f.fixture.runtime.intakeCalls).toHaveLength(0);
  expect(f.fixture.channel.starts).toHaveLength(0);
  expect(f.retained()).toBe(0);
  expect(f.texts()).toEqual([]);
});

test("redelivery keeps one intake and leaves acknowledgement to its single task card", async () => {
  const f = taskFixture();
  const inboxId = f.accept("e1");
  const dispatcher = new Dispatcher(f.dependencies());
  await dispatcher.tick();
  f.fixture.registry.requeueInboxWithoutLease(inboxId, "simulated lease expiry", 0);
  await dispatcher.tick();
  await dispatcher.tick();
  expect(f.claim()).toHaveLength(1);
  expect(f.texts()).toEqual([]);
  expect(f.fixture.runtime.calls).toHaveLength(0);
});

test("group: unmentioned is dropped silently, mentioned is taken", async () => {
  const f = taskFixture();
  const group = f.fixture.bind("grp", "Group Agent", "I", { conversationKind: "group" });
  const gi = f.fixture.registry.setInstallationTaskMode(group.installationId, "private_task", group.revision);
  const groupEvent = (id: string, mentioned: boolean) => f.fixture.registry.acceptEvent({
    ...eventOf({ transportEventId: id, conversationId: "grp", conversationKind: "group", mentioned }),
    recipientClientId: f.fixture.registry.getConnection("c1")!.clientId, recipientRobotCode: f.fixture.registry.getConnection("c1")!.robotCode,
  } as ChannelEvent);
  groupEvent("g1", false);
  await new Dispatcher(f.dependencies()).tick();
  expect(f.claim()).toHaveLength(0);
  expect(f.texts()).toEqual([]);
  expect(f.fixture.workspaceManager.open(gi).inboundMessageCount()).toBe(0);
  groupEvent("g2", true);
  await new Dispatcher(f.dependencies()).tick();
  const rows = f.claim();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ conversationKind: "group", messageId: "g2" });
  expect(f.fixture.runtime.calls).toHaveLength(0);
});

test("refusals reply, never take and never run", async () => {
  const f = taskFixture();
  f.accept("file", { messageType: "file", text: "", attachments: [{ kind: "file", downloadCode: "d", filename: "file.pdf" }] });
  f.accept("noid", { senderCorpId: undefined });
  f.accept("nokind", { senderSubjectKind: undefined });
  const dispatcher = new Dispatcher(f.dependencies());
  for (let i = 0; i < 4; i++) await dispatcher.tick();
  expect(f.claim()).toHaveLength(0);
  expect(f.fixture.runtime.calls).toHaveLength(0);
  expect(f.texts().sort()).toEqual([
    PRIVATE_TASK_IDENTITY_UNAVAILABLE_TEXT, PRIVATE_TASK_IDENTITY_UNAVAILABLE_TEXT,
    // A file now needs a host snapshot root; this deployment fixture has none, so it is answered as an unavailable file.
    "文件暂时无法读取：当前会话无法保存接收到的文件，请检查通道与编码工作区配置，或补充文字描述。",
  ].sort());
  expect(f.retained()).toBe(0);
});

test("a non-DingTalk task-mode installation is refused", async () => {
  const f = taskFixture({ provider: "feishu" });
  f.accept("e1", { provider: "feishu" });
  await new Dispatcher(f.dependencies()).tick();
  expect(f.claim()).toHaveLength(0);
  expect(f.texts()).toEqual([PRIVATE_TASK_UNAVAILABLE_TEXT]);
  expect(f.fixture.runtime.calls).toHaveLength(0);
});

test("no port, or a throwing port, answers unavailable and never runs the conversation", async () => {
  const none = taskFixture();
  none.accept("e1");
  await new Dispatcher(none.dependencies(null)).tick();
  expect(none.texts()).toEqual([PRIVATE_TASK_UNAVAILABLE_TEXT]);
  expect(none.fixture.runtime.calls).toHaveLength(0);
  expect(none.retained()).toBe(0);

  const broken = taskFixture();
  broken.accept("e1");
  await new Dispatcher(broken.dependencies({ async submit() { throw new PersonalControlError("INVALID_INPUT", "secret path /x"); } })).tick();
  expect(broken.texts()).toEqual([PRIVATE_TASK_UNAVAILABLE_TEXT]);
  expect(broken.fixture.runtime.calls).toHaveLength(0);
  expect(broken.claim()).toHaveLength(0);
});

test("ordinary DingTalk installation enters admission without starting a shared conversation", async () => {
  const f = taskFixture();
  const conv = f.fixture.bind("plain", "Plain", "Plain instructions", { conversationKind: "direct" });
  f.fixture.registry.acceptEvent({ ...eventOf({ transportEventId: "p1", conversationId: "plain", conversationKind: "direct" }), recipientClientId: f.fixture.registry.getConnection("c1")!.clientId, recipientRobotCode: f.fixture.registry.getConnection("c1")!.robotCode } as ChannelEvent);
  let submits = 0, submitted: Parameters<PrivateTaskIntakePort["submit"]>[0] | null = null;
  await new Dispatcher(f.dependencies({ async submit(input) { submits += 1; submitted = input; return { created: true }; } })).tick();
  expect(submits).toBe(1);
  expect(f.fixture.runtime.calls).toHaveLength(0);
  expect(submitted).toMatchObject({ agentId: conv.agentId });
  expect(f.fixture.workspaceManager.open(conv).inboundMessageCount()).toBe(0);
  expect(f.texts()).toEqual([]);
});

const ACCOUNT = "44444444-4444-4444-8444-444444444444";
function workbenchEvent(over: Partial<ChannelEvent> = {}): ChannelEvent {
  return {
    provider: "workbench", connectionId: "wb-1", transportEventId: "w1", conversationId: "wb-conv", conversationKind: "direct",
    conversationTitle: "", senderId: "local-operator", senderDisplayName: "Operator", mentioned: false, messageType: "text",
    text: "整理一下待办", occurredAt: 0, receivedAt: 0, ...over,
  } as ChannelEvent;
}
function workbenchCtx(over: Partial<ChannelEvent> = {}, extra: Partial<PrivateTaskIntakeContext> = {}): PrivateTaskIntakeContext {
  return { event: workbenchEvent(over), hostAccountId: ACCOUNT, installationId: "inst", agentId: "agent", agentRevision: 3, clientId: "ignored", workbenchAccountId: ACCOUNT, ...extra };
}

test("workbench decision: the worker's account becomes the sender, scoped to the connection", () => {
  expect(decidePrivateTaskIntake(workbenchCtx())).toEqual({
    action: "submit",
    input: {
      provider: "workbench", hostAccountId: ACCOUNT, connectionId: "wb-1", installationId: "inst", conversationId: "wb-conv",
      conversationKind: "direct", messageId: "w1",
      sender: { clientId: "wb-1", corpId: ACCOUNT, subjectKind: "account", subjectId: ACCOUNT, displayName: "Operator" },
      agentOwnerId: ACCOUNT, agentId: "agent", agentRevision: 3, text: "整理一下待办",
    },
  });
});

test("workbench decision: no account (root bearer, root process) is refused with the login text, whatever the event says", () => {
  for (const workbenchAccountId of [undefined, null, ""]) {
    expect(decidePrivateTaskIntake(workbenchCtx({}, { workbenchAccountId }))).toEqual({
      action: "refuse", code: "private_task_account_required", text: PRIVATE_TASK_ACCOUNT_REQUIRED_TEXT,
    });
  }
  expect(PRIVATE_TASK_ACCOUNT_REQUIRED_TEXT).toBe("请登录账号后使用私有任务");
  // An account named by the event is never believed.
  expect(decidePrivateTaskIntake(workbenchCtx({ senderId: ACCOUNT, senderCorpId: ACCOUNT, senderSubjectKind: "staff" }, { workbenchAccountId: null }))).toMatchObject({ action: "ignore" });
  expect(decidePrivateTaskIntake(workbenchCtx({ senderCorpId: "corp-x" }, { workbenchAccountId: null }))).toMatchObject({ code: "private_task_account_required" });
});

test("workbench decision: text only, human operator only", () => {
  for (const over of [
    { messageType: "image" as const }, { messageType: "file" as const }, { text: "  " },
    { attachments: [{ kind: "image" as const, downloadCode: "d", filename: "" }] },
  ]) expect(decidePrivateTaskIntake(workbenchCtx(over))).toEqual({ action: "refuse", code: "private_task_text_only", text: PRIVATE_TASK_TEXT_ONLY_TEXT });
  expect(decidePrivateTaskIntake(workbenchCtx({}, { images: [{ mime: "image/png", filename: "a.png", dataBase64: "AQID" }] }))).toMatchObject({ code: "private_task_text_only" });
  expect(decidePrivateTaskIntake(workbenchCtx({ senderId: "teammate-agent" }))).toEqual({ action: "ignore" });
  expect(decidePrivateTaskIntake(workbenchCtx({ senderKind: "bot" }))).toEqual({ action: "ignore" });
});

test("workbench dispatcher: a worker with an account takes the message; the root process refuses it with the login text", async () => {
  for (const account of [ACCOUNT, null] as const) {
    const fixture = makeDispatchFixture({ provider: "workbench" });
    const dir = mkdtempSync(join(tmpdir(), "voxloom-wb-intake-"));
    dirs.push(dir);
    const ledger = ChannelTaskLedger.open(dir);
    ledgers.push(ledger);
    const bound = fixture.bind("wb-conv", "Task Agent", "Instruction", { conversationKind: "direct" });
    fixture.registry.setInstallationTaskMode(bound.installationId, "private_task", bound.revision);
    fixture.registry.acceptEvent(workbenchEvent({ connectionId: "c1" }));
    await new Dispatcher({ ...fixture.dependencies, privateTaskIntake: { port: createLedgerIntakePort(ledger), hostAccountId: account ?? HOST, ...(account === null ? {} : { workbenchAccountId: account }) } }).tick();
    const rows = ledger.claimIntake("t", { limit: 5, staleAfterMs: 60_000 });
    const texts = fixture.channel.sent.map(s => s.message.text);
    expect(fixture.runtime.calls).toHaveLength(0);
    if (account === null) {
      expect(rows).toHaveLength(0);
      expect(texts).toEqual([PRIVATE_TASK_ACCOUNT_REQUIRED_TEXT]);
    } else {
      expect(rows).toMatchObject([{ provider: "workbench", text: "整理一下待办", sender: { subjectKind: "account", subjectId: ACCOUNT } }]);
      expect(texts).toEqual([]);
    }
  }
});

test("private intake freezes only the authenticated receiver robot code and never invents a missing code", () => {
  expect(decidePrivateTaskIntake(ctx({}, { receiverRobotCode: "original-bot" }))).toMatchObject({ action: "submit", input: { ingressRobotCode: "original-bot" } });
  const legacy = decidePrivateTaskIntake(ctx()); expect(legacy.action).toBe("submit");
  if (legacy.action === "submit") expect(legacy.input.ingressRobotCode).toBeUndefined();
});

test("a delivered private task question goes straight to the private task, without any identity probe", async () => {
  const f = taskFixture();
  let classified = 0;
  const dependencies = f.dependencies({ ...createLedgerIntakePort(f.ledger), hasPrivateQuestion: () => true });
  Object.assign(dependencies.runtime, { completePrompt: async () => { classified++; return '{"intent":"public_read"}'; } });
  f.accept("private-question-answer", { text: "Master" });
  await new Dispatcher(dependencies).tick();
  expect(classified).toBe(0);
  expect(f.claim()).toHaveLength(1);
  expect(f.fixture.runtime.calls).toHaveLength(0);
});

test("a bound sender's message becomes their own task: the host checks identity once, no intent step, no shared run", async () => {
  const f = taskFixture(); const calls: string[] = [];
  const context = { bound: true, personalExecution: true, selfRoute: "sender_registered" as const, services: [{ provider: "a1" as const, connection: "connected", capabilities: ["a1", "acode"] }] };
  const port = Object.assign(createLedgerIntakePort(f.ledger), { inspectSender: () => { calls.push("identity"); return context; } });
  const dependencies = f.dependencies(port);
  Object.assign(dependencies.runtime, { completePrompt: async () => { calls.push("model"); return "{}"; } });
  f.accept("bound-read", { text: "解释已绑定仓库代码" });
  await new Dispatcher(dependencies).tick();
  expect(calls).toEqual(["identity"]);
  expect(f.claim()).toHaveLength(1);
  expect(f.fixture.runtime.calls).toHaveLength(0);
});

test("an open sender in a group gets the read-only shared answer with the DM sentence and never a task", async () => {
  const f = taskFixture();
  f.fixture.bind("grp", "Group Agent", "I", { conversationKind: "group" });
  const port = Object.assign(createLedgerIntakePort(f.ledger), { inspectSender: () => ({ bound: false, personalExecution: false, selfRoute: "sender_open" as const }) });
  const connection = f.fixture.registry.getConnection("c1")!;
  f.fixture.registry.acceptEvent({ ...eventOf({ transportEventId: "g-open", conversationId: "grp", conversationKind: "group", mentioned: true, text: "请审查我的项目里这个修改" }),
    recipientClientId: connection.clientId, recipientRobotCode: connection.robotCode } as ChannelEvent);
  f.fixture.runtime.runResultText = "当前只读，无法读取这个 MR。";
  const dispatcher = new Dispatcher(f.dependencies(port));
  await dispatcher.tick();
  expect(f.claim()).toHaveLength(0);
  expect(f.fixture.channel.updates.at(-1)).toMatchObject({ content: `> Ann: 请审查我的项目里这个修改\n\n<a atId="staff-1">Ann</a> ${f.fixture.runtime.runResultText}`, final: true, error: false });
  expect(f.fixture.runtime.calls).toHaveLength(1);
  expect(f.fixture.runtime.calls[0]!.requestedCapabilities).toEqual(["read"]);
  expect(f.fixture.runtime.calls[0]!.instructions.join("\n")).toContain("请私聊我（点我的头像），我会在私聊里引导你注册并继续。");
  await dispatcher.tick();
  expect(f.claim()).toHaveLength(0);
});

test("in a direct chat a sender who cannot run as themselves gets the same read-only route, with the direct wording", async () => {
  const f = taskFixture();
  const plain = f.fixture.bind("plain-dm", "Plain", "Plain instructions", { conversationKind: "direct" });
  void plain;
  const port = Object.assign(createLedgerIntakePort(f.ledger), { inspectSender: () => ({ bound: false, personalExecution: false, selfRoute: "provision_disabled" as const }) });
  const connection = f.fixture.registry.getConnection("c1")!;
  f.fixture.registry.acceptEvent({ ...eventOf({ transportEventId: "dm-open", conversationId: "plain-dm", conversationKind: "direct", text: "你好" }),
    recipientClientId: connection.clientId, recipientRobotCode: connection.robotCode } as ChannelEvent);
  await new Dispatcher(f.dependencies(port)).tick();
  expect(f.claim()).toHaveLength(0);
  expect(f.fixture.runtime.calls).toHaveLength(1);
  const text = f.fixture.runtime.calls[0]!.instructions.join("\n");
  expect(text).toContain("本企业成员私聊机器人即可自动创建帐号");
  expect(text).not.toContain("请私聊我（点我的头像）");
});

const SOURCE_ACCOUNT = "11111111-1111-4111-8111-111111111111";

function shareFixture(share: { mode: "none" | "mcp" | "account"; pluginIds?: string[]; kind?: "group" | "direct" }) {
  const f = taskFixture();
  const kind = share.kind ?? "group";
  const bound = f.fixture.bind("grp", "Group Agent", "I", { conversationKind: kind });
  const tasked = f.fixture.registry.setInstallationTaskMode(bound.installationId, "private_task", bound.revision);
  const installation = share.mode === "none" ? tasked : f.fixture.registry.setInstallationGroupSharing(tasked.installationId,
    { mode: share.mode, sourceAccountId: share.mode === "account" ? SOURCE_ACCOUNT : null, pluginIds: share.mode === "account" ? share.pluginIds ?? ["a1"] : [] }, tasked.revision, "operator");
  const submitted: Array<Parameters<PrivateTaskIntakePort["submit"]>[0]> = [];
  const inspected: Array<Parameters<NonNullable<PrivateTaskIntakePort["inspectSender"]>>[0]> = [];
  const port: PrivateTaskIntakePort = {
    inspectSender: input => { inspected.push(input); return { bound: true, personalExecution: true, selfRoute: "sender_registered" }; },
    async submit(input) { submitted.push(input); return { created: true }; },
  };
  const connection = f.fixture.registry.getConnection("c1")!;
  const inboxId = f.fixture.registry.acceptEvent({
    ...eventOf({ transportEventId: "s1", conversationId: "grp", conversationKind: kind, mentioned: kind === "group" }),
    recipientClientId: connection.clientId, recipientRobotCode: connection.robotCode,
  } as ChannelEvent).inboxId;
  return { f, installation, port, submitted, inspected, inboxId, run: () => new Dispatcher(f.dependencies(port)).tick() };
}

test("account sharing (R6-3): a group that shares plugins routes by the sender like any other; no capability source is carried", async () => {
  const h = shareFixture({ mode: "account", pluginIds: ["a1", "dws"] });
  await h.run();
  expect(h.inspected).toHaveLength(1);
  expect(h.submitted).toHaveLength(1);
  expect("capabilitySource" in h.submitted[0]!).toBe(false);
  expect(h.f.fixture.runtime.calls).toHaveLength(0);
});

test.each([["none" as const], ["mcp" as const], ["account" as const]])("sharing mode %s: an unregistered sender gets the read-only shared route, never a task on the source", async (mode) => {
  const f = shareFixture({ mode, pluginIds: ["a1"] });
  const open = Object.assign(createLedgerIntakePort(f.f.ledger), { inspectSender: () => ({ bound: false, personalExecution: false, selfRoute: "sender_open" as const }) });
  await new Dispatcher(f.f.dependencies(open)).tick();
  expect(f.f.claim()).toHaveLength(0);
  expect(f.f.fixture.runtime.calls).toHaveLength(1);
});

test("a DingTalk private-task message with a file is stored under personal-inbound-files and the intake carries it", async () => {
  const f = taskFixture();
  f.accept("file-input", { text: "做成知识库", attachments: [{ kind: "file", downloadCode: "file-code", filename: "guide.md" }] });
  // The inbound store resolves its root, so compare against the resolved path
  // (on macOS tmpdir() sits under the /var -> /private/var symlink).
  const dataRoot = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-personal-files-")));
  dirs.push(dataRoot);
  const dependencies = f.dependencies();
  (dependencies as { privateTaskIntake: unknown }).privateTaskIntake = { ...dependencies.privateTaskIntake!, dataRoot };
  dependencies.channels.fetchInboundMedia = async () => ({ mime: "text/markdown", bytes: new TextEncoder().encode("# guide") });
  await new Dispatcher(dependencies).tick();
  const rows = f.claim();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ text: "做成知识库", files: [{ filename: "guide.md", mime: "text/markdown", sizeBytes: 7 }] });
  const stored = rows[0]!.files![0]!;
  expect(stored.path.startsWith(join(dataRoot, "personal-inbound-files"))).toBe(true);
  expect(readFileSync(stored.path, "utf8")).toBe("# guide");
  expect(statSync(join(dataRoot, "personal-inbound-files")).mode & 0o777).toBe(0o700);
  expect(f.fixture.runtime.calls).toHaveLength(0);
});

test("a private-task file message without a data root is answered with the media failure, not submitted", async () => {
  const f = taskFixture();
  f.accept("file-input2", { text: "x", attachments: [{ kind: "file", downloadCode: "file-code", filename: "guide.md" }] });
  const dependencies = f.dependencies();
  dependencies.channels.fetchInboundMedia = async () => ({ mime: "text/markdown", bytes: new Uint8Array([1]) });
  await new Dispatcher(dependencies).tick();
  expect(f.claim()).toHaveLength(0);
});

test("a retryable submit failure is retried with backoff: one intake, no unavailable reply, inbox completed", async () => {
  const f = taskFixture();
  const inboxId = f.accept("e1");
  let calls = 0;
  const port = createLedgerIntakePort(f.ledger);
  const flaky: PrivateTaskIntakePort = { ...port, async submit(input) { calls += 1; if (calls <= 2) throw new Error("intake_timeout"); return port.submit(input); } };
  const dispatcher = new Dispatcher(f.dependencies(flaky));
  const base = Date.now();
  await dispatcher.tick(base);
  expect(f.fixture.registry.getInbox(inboxId)).toMatchObject({ status: "retry", attemptCount: 1 });
  expect(f.texts()).toEqual([]);
  await dispatcher.tick(base + 10_000);
  expect(f.fixture.registry.getInbox(inboxId)).toMatchObject({ status: "retry", attemptCount: 2 });
  await dispatcher.tick(base + 20_000);
  expect(f.fixture.registry.getInbox(inboxId)).toMatchObject({ status: "completed", attemptCount: 3 });
  expect(calls).toBe(3);
  expect(f.claim()).toHaveLength(1);
  expect(f.texts()).toEqual([]);
  expect(f.fixture.runtime.calls).toHaveLength(0);
});

test("a permanently refused submit gets the unavailable reply at once", async () => {
  for (const error of [new PersonalControlError("CONFLICT"), new PersonalControlError("INVALID_INPUT"), new Error("intake_invalid")]) {
    const f = taskFixture();
    const inboxId = f.accept("e1");
    await new Dispatcher(f.dependencies({ async submit() { throw error; } })).tick();
    expect(f.fixture.registry.getInbox(inboxId)).toMatchObject({ status: "completed", attemptCount: 1 });
    expect(f.texts()).toEqual([PRIVATE_TASK_UNAVAILABLE_TEXT]);
  }
});

test("exhausted submit attempts send the unavailable reply once and complete", async () => {
  const f = taskFixture();
  const inboxId = f.accept("e1");
  let calls = 0;
  const dispatcher = new Dispatcher(f.dependencies({ async submit() { calls += 1; throw new Error("intake_unavailable"); } }));
  const base = Date.now();
  for (let i = 0; i < 5; i++) await dispatcher.tick(base + i * 10_000);
  expect(calls).toBe(3);
  expect(f.fixture.registry.getInbox(inboxId)).toMatchObject({ status: "completed", attemptCount: 3 });
  expect(f.texts()).toEqual([PRIVATE_TASK_UNAVAILABLE_TEXT]);
});

test("a pass whose lease was taken over cannot complete the inbox", async () => {
  const f = taskFixture();
  const inboxId = f.accept("e1");
  const registry = f.fixture.registry;
  const base = Date.now();
  const dispatcher = new Dispatcher(f.dependencies({
    async submit() {
      // Lease expires and another worker re-claims while this pass is in flight.
      expect(registry.claimInbox("other-worker", base + 1_000, 100)?.attemptCount).toBe(2);
      return { created: true };
    },
  }));
  await dispatcher.tick(base);
  expect(registry.getInbox(inboxId)).toMatchObject({ status: "processing", leaseOwner: "other-worker", attemptCount: 2 });
});

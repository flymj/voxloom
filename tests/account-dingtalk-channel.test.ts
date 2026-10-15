import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { EventEmitter } from "node:events";
import { linkSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOPIC_ROBOT } from "dingtalk-stream";
import { DingTalkAdapter, type DingTalkAdapterOptions, type DingTalkStreamClient, type DingTalkStreamFrame } from "../src/channels/dingtalk/adapter.ts";
import { DingTalkOpenApi } from "../src/channels/dingtalk/openapi.ts";
import type { ChannelConnection } from "../src/domain.ts";
import { Registry } from "../src/storage/registry.ts";
import { ACCOUNT_SCHEMA, AccountStore } from "../src/accounts/store.ts";
import { AccountWorkerManager, type AccountWorkerProcess, type AccountWorkerSpawnOptions } from "../src/accounts/worker-manager.ts";
import * as tenantLayout from "../src/accounts/tenant-layout.ts";
import * as proxyModule from "../src/admin/llm-proxy.ts";
import { resolvePaths } from "../src/config/paths.ts";
import type { DingTalkBindingObservation, ObserveDingTalkBinding } from "../src/accounts/dingtalk-binding-channel.ts";

const CODE = "vlb_abcdefghijklmnopqrstuv";
const SUCCESS = "已收到绑定信息，尚未完成认证。请回 VoxLoom 网页核对并确认。";
const BOUND = "绑定成功！钉钉身份认证已完成，无需回网页确认。现在可以直接给机器人发送任务。";
const REQUEST = "dingtalk_binding_observe";
const RESPONSE = "dingtalk_binding_observe_result";
const identity = { clientId: "configured-app", corpId: "corp", subjectKind: "staff" as const, subjectId: "staff-private", displayName: "Test sender" };
const observation: DingTalkBindingObservation = { connectionId: "connection-a", code: CODE, identity, eventId: "event-a" };
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

class FakeStreamClient implements DingTalkStreamClient {
  connected = false;
  reconnecting = false;
  callback!: (frame: DingTalkStreamFrame) => void | Promise<void>;
  acks: unknown[] = [];
  order: string[] = [];
  registerCallbackListener(topic: string, callback: (frame: DingTalkStreamFrame) => void | Promise<void>) {
    if (topic === TOPIC_ROBOT) this.callback = callback;
    return this;
  }
  registerAllEventListener() { return this; }
  async connect() { this.connected = true; }
  disconnect() { this.connected = false; }
  socketCallBackResponse(_id: string, body: unknown) { this.order.push("ack"); this.acks.push(body); }
  async getAccessToken() { throw new Error("No real access tokens in tests"); }
  async receive(patch: Record<string, unknown> = {}, frameId = "frame-a") {
    await this.callback({ headers: { messageId: frameId }, data: JSON.stringify({
      msgtype: "text", text: { content: `绑定 ${CODE}` }, msgId: "event-a", conversationType: "1",
      conversationId: "private-conversation", senderStaffId: "staff-private", senderId: "encrypted-private",
      senderNick: "Test sender", appId: "untrusted-app", corpId: "not-sender-corp", ...patch,
    }) });
  }
}

const connection: ChannelConnection = {
  connectionId: "connection-a", provider: "dingtalk", clientId: "configured-app", robotCode: "robot", displayName: "Test robot",
  secretRef: "synthetic", secretGeneration: 1, enabled: true, revision: 1, healthState: "stopped", healthDetail: "",
  healthCheckedAt: 0, defaultAgentId: null, streamingCardTemplateId: null, codingCardTemplateId: null,
  streamingCardContentKey: "content", reactionEmoji: null,
};

async function adapterFixture(observeBinding?: ObserveDingTalkBinding) {
  const client = new FakeStreamClient();
  const inbounds: unknown[] = [];
  const direct: unknown[] = [];
  const groups: unknown[] = [];
  // Every OpenAPI call is intercepted; unexpected calls fail locally.
  const api = new DingTalkOpenApi(async () => { throw new Error("Unexpected network request"); });
  // Binding hints are outbound replies. With a built-in card template they
  // must use the card API, not oToMessages/batchSend.
  api.sendFinalizedCard = async input => {
    client.order.push("reply");
    const text = input.presentation.kind === "text" ? input.presentation.text : input.presentation.body;
    const format = input.presentation.kind === "text" ? input.presentation.format : "markdown" as const;
    direct.push({ senderId: input.senderId, message: { format, text }, templateId: input.templateId });
    return input.responseId;
  };
  api.sendDirect = async () => { throw new Error("oToMessages/batchSend is not used when a card template applies"); };
  api.sendGroup = async input => { groups.push(input); return "receipt"; };
  const options: DingTalkAdapterOptions = {
    credentials: { getDingTalkSecret: () => ({ value: "synthetic-secret", generation: 1 }) },
    acceptInbound: async event => { inbounds.push(event); return { inboxId: "ordinary-inbox", duplicate: false }; },
    clientFactory: () => client, openApi: api, accessTokenFetcher: async () => "synthetic-token",
    ...(observeBinding === undefined ? {} : { observeBinding }),
  };
  const adapter = new DingTalkAdapter(options);
  await adapter.connect(connection);
  cleanups.push(() => adapter.disconnect(connection.connectionId));
  return { client, adapter, inbounds, direct, groups, api };
}

function expectSafeReplies(replies: unknown[]) {
  const output = JSON.stringify(replies.map(reply => (reply as { message: unknown }).message));
  for (const sensitive of [CODE, "staff-private", "encrypted-private", "private-conversation", "untrusted-app", "已绑定"]) {
    expect(output).not.toContain(sensitive);
  }
}

describe("DingTalk binding Stream intake", () => {
  test('completed authentication has an explicit success title and never requires a web confirmation', async () => {
    const f = await adapterFixture(async () => 'bound');
    const cards: unknown[] = [];
    const send = f.api.sendFinalizedCard.bind(f.api);
    f.api.sendFinalizedCard = async input => { cards.push(input.presentation); return send(input); };
    await f.client.receive();
    expect(cards).toMatchObject([{ title: '绑定成功', text: expect.stringContaining('绑定成功') }]);
    expect(JSON.stringify(cards)).not.toContain('核对并确认');
    expect(f.inbounds).toEqual([]);
  });
  test('invalid authentication has an explicit failure title and a way to retry', async () => {
    const f = await adapterFixture(async () => 'unavailable');
    const cards: unknown[] = [];
    const send = f.api.sendFinalizedCard.bind(f.api);
    f.api.sendFinalizedCard = async input => { cards.push(input.presentation); return send(input); };
    await f.client.receive();
    expect(cards).toMatchObject([{ title: '绑定未完成', text: expect.stringContaining('重新生成绑定命令') }]);
    expect(JSON.stringify(cards)).not.toContain('任务已受理');
  });
  test("private command uses only the dedicated hook, configured app and explicit sender corp before ACK", async () => {
    const observed: DingTalkBindingObservation[] = [];
    const f = await adapterFixture(async input => { f.client.order.push("persist"); observed.push(input); return "observed"; });
    await f.client.receive({ senderCorpId: "corp" });
    expect(observed).toEqual([observation]);
    expect(f.inbounds).toEqual([]);
    expect(f.client.order).toEqual(["persist", "ack", "reply"]);
    expect(f.direct).toMatchObject([{ senderId: "staff-private", message: { format: "text", text: SUCCESS } }]);
    expect(f.groups).toEqual([]);
    expectSafeReplies(f.direct);
  });

  test.each([
    { text: { content: "普通工作消息" }, senderNick: "dev_vlb_team" },
    { text: { content: "绑定 GitHub 仓库需要哪些步骤？" } },
    { text: { content: "请看这个文件" }, fileName: "vlb_utils.ts" },
    { text: { content: "请解释 vlb_utils.ts 这个文件" } },
  ])("ordinary messages with binding-related words or prefix-like metadata are not swallowed %#", async patch => {
    let observations = 0;
    const f = await adapterFixture(async () => { observations++; return "observed"; });
    await f.client.receive(patch);
    expect(f.inbounds).toHaveLength(1);
    expect(observations).toBe(0);
    expect(f.direct).toEqual([]);
    expect(f.client.acks).toEqual([{ accepted: true, duplicate: false }]);
  });

  test.each([
    { senderStaffId: "staff-private", senderId: "encrypted-private", subjectKind: "staff", subjectId: "staff-private" },
    { senderStaffId: " ", senderId: "encrypted-private", subjectKind: "open", subjectId: "encrypted-private" },
    { senderStaffId: null, senderId: "encrypted-private", subjectKind: "open", subjectId: "encrypted-private" },
    { senderStaffId: 123, senderId: "encrypted-private", subjectKind: "open", subjectId: "encrypted-private" },
  ])("keeps staff/open namespaces and missing corp separate: $subjectKind/$senderStaffId", async value => {
    const observed: DingTalkBindingObservation[] = [];
    const f = await adapterFixture(async input => { observed.push(input); return "observed"; });
    await f.client.receive({ senderStaffId: value.senderStaffId, senderId: value.senderId });
    expect(observed[0]?.identity).toEqual({ ...identity, corpId: "", subjectKind: value.subjectKind, subjectId: value.subjectId });
    expect(f.inbounds).toEqual([]);
    expect(f.direct).toHaveLength(value.subjectKind === "staff" ? 1 : 0);
  });

  test.each([
    { conversationType: "2" }, { text: { content: "绑定 vlb_bad" } }, { text: { content: CODE } },
    { text: { content: "绑定" } }, { text: { content: `explain ${CODE}` } },
    { text: { content: `绑定 ${CODE} extra` } },
    { msgtype: "richText", content: { richText: [{ text: `绑定 ${CODE}` }, { type: "picture", downloadCode: "synthetic" }] } },
    { text: { content: "normal text" }, extra: CODE },
    { senderStaffId: "", senderId: "" }, { senderCorpId: { invalid: true } },
  ])("safely consumes group, malformed or hidden binding messages %#", async patch => {
    let calls = 0;
    const f = await adapterFixture(async () => { calls++; return "observed"; });
    await f.client.receive(patch);
    expect(calls).toBe(0);
    expect(f.inbounds).toEqual([]);
    expect(f.client.acks).toEqual([{ accepted: true, duplicate: false }]);
    expect(f.groups).toEqual([]);
    expectSafeReplies(f.direct);
  });

  test("rich-text malformed commands are consumed before normalization", async () => {
    const f = await adapterFixture(async () => "observed");
    await f.client.receive({ msgtype: "richText", text: undefined, content: { richText: [{ text: "绑定" }] } });
    expect(f.inbounds).toEqual([]);
    expect(f.client.acks).toHaveLength(1);
  });

  test("a group command gets only a private safe hint for a supported staff recipient", async () => {
    const f = await adapterFixture(async () => "observed");
    await f.client.receive({ conversationType: "2" });
    expect(f.direct).toHaveLength(1);
    expect(f.groups).toEqual([]);
    expect(JSON.stringify(f.direct)).not.toContain(SUCCESS);
    expectSafeReplies(f.direct);
  });

  test("ACK transport errors are contained instead of reaching SDK logs", async () => {
    const f = await adapterFixture(async () => "observed");
    f.client.socketCallBackResponse = () => { throw new Error(`ack failure ${CODE}`); };
    await f.client.receive();
    expect(f.inbounds).toEqual([]);
  });

  test("unknown code is consumed without claiming success", async () => {
    const f = await adapterFixture(async () => "unavailable");
    await f.client.receive();
    expect(f.inbounds).toEqual([]);
    expect(f.client.acks).toHaveLength(1);
    expect(JSON.stringify(f.direct)).not.toContain(SUCCESS);
    expectSafeReplies(f.direct);
  });

  test.each([false, true])("unavailable or failed observer never ACKs success, logs or falls back: %s", async throws => {
    const logs: unknown[] = [];
    const spies = ["info", "warn", "error", "log", "debug"].map(method =>
      spyOn(console, method as "info").mockImplementation((...args) => { logs.push(args); }));
    try {
      const f = await adapterFixture(throws ? async () => { throw new Error(`private failure ${CODE}`); } : undefined);
      await f.client.receive();
      expect(f.inbounds).toEqual([]);
      expect(f.client.acks).toEqual([]);
      expect(logs).toEqual([]);
      expect(JSON.stringify(f.direct)).not.toContain(SUCCESS);
      expectSafeReplies(f.direct);
    } finally { spies.forEach(spy => spy.mockRestore()); }
  });

  test("awaits durable observation and preserves eventId across duplicate frame delivery", async () => {
    const gate = Promise.withResolvers<"observed">();
    const seen: DingTalkBindingObservation[] = [];
    const f = await adapterFixture(input => { seen.push(input); return seen.length === 1 ? gate.promise : Promise.resolve("already_observed"); });
    const pending = f.client.receive();
    await Promise.resolve();
    expect(f.client.acks).toEqual([]);
    expect(f.direct).toEqual([]);
    gate.resolve("observed"); await pending;
    await f.client.receive({}, "frame-retry");
    expect(seen.map(input => input.eventId)).toEqual(["event-a", "event-a"]);
    expect(f.client.acks).toEqual([{ accepted: true, duplicate: false }, { accepted: true, duplicate: true }]);
    expect(f.inbounds).toEqual([]);
  });

  test("reply failure stays silent after durable ACK; ordinary messages keep the original path", async () => {
    const f = await adapterFixture(async () => "observed");
    f.api.sendFinalizedCard = async () => { throw new Error(`provider failure ${CODE}`); };
    await f.client.receive();
    expect(f.client.acks).toHaveLength(1);
    await f.client.receive({ text: { content: "hello" } });
    expect(f.inbounds).toMatchObject([{ text: "hello", senderId: "staff-private" }]);
    expect(f.client.acks).toHaveLength(2);
  });

  test("deep callback extensions cannot hide an escaped binding marker", async () => {
    const f = await adapterFixture(async () => "observed");
    const data = JSON.stringify({ msgtype: "text", text: { content: `explain ${CODE}` }, msgId: "deep-event",
      conversationId: "private-conversation", conversationType: "1", senderStaffId: "staff-private" })
      .replace("vlb_", "\\u0076lb_").slice(0, -1) + `,"extension":${"[".repeat(100_000)}0${"]".repeat(100_000)}}`;
    await f.client.callback({ headers: { messageId: "deep-frame" }, data });
    expect(f.inbounds).toEqual([]);
    expect(f.client.acks).toHaveLength(1);
  });

  test("escaped JSON markers and malformed JSON never escape to ordinary intake", async () => {
    const f = await adapterFixture(async () => "observed");
    for (const data of ['{"text":"vlb_bad"', JSON.stringify({ text: { content: "vlb_bad" } }).replace("vlb_", "\\u0076lb_")]) {
      await f.client.callback({ headers: { messageId: "invalid" }, data });
    }
    expect(f.inbounds).toEqual([]);
    expect(f.client.acks).toHaveLength(2);
  });
});

class FakeIpc extends EventEmitter {
  connected = true;
  sent: Array<Record<string, unknown>> = [];
  send(message: unknown, callback?: (error: Error | null) => void) {
    this.sent.push(message as Record<string, unknown>); callback?.(null); return true;
  }
}

async function channelModule() {
  const module = await import("../src/accounts/dingtalk-binding-channel.ts").catch(() => null);
  expect(module?.DingTalkBindingIpcClient).toBeFunction();
  return module!;
}

describe("DingTalk binding observation IPC client", () => {
  test("real Bun IPC supports the default process port without environment secrets", async () => {
    const messages: Array<Record<string, unknown>> = [];
    const source = `
      import { DingTalkBindingIpcClient } from ${JSON.stringify(new URL("../src/accounts/dingtalk-binding-channel.ts", import.meta.url).href)};
      const client = new DingTalkBindingIpcClient();
      process.send({ type: "ready" });
      try {
        const result = await client.observe(${JSON.stringify(observation)});
        process.send({ type: "done", result, listeners: process.listenerCount("message") });
        client.close(); process.disconnect();
      } catch { process.exit(1); }
    `;
    const child = Bun.spawn({ cmd: [process.execPath, "-e", source], env: {}, stdin: "ignore", stdout: "ignore", stderr: "ignore",
      ipc(message, subprocess) {
        messages.push(message);
        if (message.type === REQUEST) subprocess.send({ type: RESPONSE, requestId: message.requestId, result: "observed" });
      },
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    try {
      expect(await child.exited).toBe(0);
      expect(messages.map(message => message.type)).toEqual(["ready", REQUEST, "done"]);
      expect(messages.at(-1)).toEqual({ type: "done", result: "observed", listeners: 0 });
    } finally { clearTimeout(timer); child.kill(); }
  });

  test("matches only bounded fixed-purpose responses and removes idle listeners", async () => {
    const { DingTalkBindingIpcClient } = await channelModule();
    const port = new FakeIpc(); const client = new DingTalkBindingIpcClient(port);
    cleanups.push(() => client.close());
    const pending = client.observe(observation);
    const request = port.sent[0]!;
    expect(request).toEqual({ type: REQUEST, requestId: expect.any(String), ...observation });
    port.emit("message", { type: RESPONSE, requestId: "wrong", result: "observed" });
    port.emit("message", { type: RESPONSE, requestId: request.requestId, result: "observed", ownerId: "fake" });
    expect(port.listenerCount("message")).toBe(1);
    port.emit("message", { type: RESPONSE, requestId: request.requestId, result: "already_observed" });
    expect(await pending).toBe("already_observed");
    expect(port.listenerCount("message")).toBe(0);
    expect(port.listenerCount("disconnect")).toBe(0);
    const again = client.observe(observation);
    port.emit("message", { type: RESPONSE, requestId: port.sent[1]!.requestId, result: "unavailable" });
    expect(await again).toBe("unavailable");
  });

  test("limits pending to 32 and timeout removes listeners and pending capacity", async () => {
    const { DingTalkBindingIpcClient } = await channelModule();
    const port = new FakeIpc(); const client = new DingTalkBindingIpcClient(port, { timeoutMs: 15 });
    cleanups.push(() => client.close());
    const pending = Array.from({ length: 32 }, () => client.observe(observation).catch((error: Error) => error.message));
    await expect(client.observe(observation)).rejects.toThrow("unavailable");
    expect(port.sent).toHaveLength(32);
    const errors = await Promise.all(pending);
    expect(errors.every(error => error === "DingTalk binding observation unavailable")).toBe(true);
    expect(port.listenerCount("message")).toBe(0);
    const next = client.observe(observation);
    port.emit("message", { type: RESPONSE, requestId: port.sent.at(-1)!.requestId, result: "observed" });
    expect(await next).toBe("observed");
  });

  test.each(["disconnect", "close", "send-throw", "send-callback", "parent-error"])("%s clears pending without leaking raw errors", async mode => {
    const { DingTalkBindingIpcClient } = await channelModule();
    const port = new FakeIpc(); const client = new DingTalkBindingIpcClient(port);
    cleanups.push(() => client.close());
    if (mode === "send-throw") port.send = () => { throw new Error(CODE); };
    if (mode === "send-callback") port.send = (_message, cb) => { cb?.(new Error(CODE)); return false; };
    const pending = client.observe(observation);
    if (mode === "disconnect") { port.connected = false; port.emit("disconnect"); }
    if (mode === "close") client.close();
    if (mode === "parent-error") port.emit("message", { type: RESPONSE, requestId: port.sent[0]!.requestId, result: "error" });
    await expect(pending).rejects.toThrow("DingTalk binding observation unavailable");
    expect(port.listenerCount("message")).toBe(0);
    expect(port.listenerCount("disconnect")).toBe(0);
    if (mode === "disconnect" || mode === "close") await expect(client.observe(observation)).rejects.toThrow("unavailable");
  });

  test("validates outbound fields and never falls back to platform accounts in a tenant", async () => {
    const { DingTalkBindingIpcClient, createDingTalkBindingChannel } = await channelModule();
    const port = new FakeIpc(); const client = new DingTalkBindingIpcClient(port);
    cleanups.push(() => client.close());
    for (const input of [{ ...observation, ownerId: "x" }, { ...observation, eventId: "x".repeat(513) }, { ...observation, identity: { ...identity, subjectId: "bad\nvalue" } }]) {
      await expect(client.observe(input)).rejects.toThrow("unavailable");
    }
    expect(port.sent).toHaveLength(0);
    port.connected = false;
    const channel = createDingTalkBindingChannel({ accountWorker: true, ipc: port, accounts: () => { throw new Error("Tenant opened platform DB"); } });
    cleanups.push(() => channel.close());
    await expect(channel.observe(observation)).rejects.toThrow("unavailable");
    const rootCalls: unknown[] = [];
    const root = createDingTalkBindingChannel({ accounts: () => ({ dingtalkBindings: () => ({ complete: (...args) => { rootCalls.push(args); return "bound"; } }) }) });
    expect(await root.observe(observation)).toBe("bound");
    expect(rootCalls).toEqual([[CODE, identity, "event-a"]]);
    root.close();
  });
});

class FakeChild implements AccountWorkerProcess {
  pid = 123456789;
  stderr = null;
  finished = Promise.withResolvers<number>();
  exited = this.finished.promise;
  sent: unknown[] = [];
  constructor(readonly options: AccountWorkerSpawnOptions) {}
  send(message: unknown) { this.sent.push(message); }
  disconnect() { this.options.onDisconnect(); this.finished.resolve(0); }
  kill() { this.finished.resolve(0); }
}

async function parentFixture(chatOnly = false) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-binding-channel-"));
  const db = new Database(":memory:"); db.exec(ACCOUNT_SCHEMA);
  const accounts = new AccountStore(db);
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  ids.forEach((id, i) => db.query("INSERT INTO app_users(user_id,username,display_name,password_hash,enabled,created_at) VALUES(?,?,?,?,1,0)").run(id, `binding${i}`, "Test", "unused"));
  cleanups.push(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const command = spyOn(tenantLayout, "accountWorkerCommand").mockImplementation(() => ["fake-worker"]);
  const proxy = spyOn(proxyModule, "ensureLlmProxy").mockReturnValue({
    url: "http://127.0.0.1:1", issueToken: () => "synthetic", revokeToken() {}, grantPrivateModel: () => "synthetic", revokePrivateModel() {}, async stop() {},
  });
  cleanups.push(() => command.mockRestore(), () => proxy.mockRestore());
  const children: FakeChild[] = [];
  const manager = new AccountWorkerManager({ paths: resolvePaths(root, {}), accounts, kind: "serve", chatOnly, provisions: false,
    spawn(options) { const child = new FakeChild(options); children.push(child); queueMicrotask(() => options.ipc({ type: "ready", origin: "http://127.0.0.1:12345", token: "a".repeat(32) })); return child; },
  });
  cleanups.push(() => manager.close());
  await Promise.all(ids.map(id => manager.ensure(id)));
  for (const [i, child] of children.entries()) {
    const registry = Registry.open(join(child.options.cwd, "registry.sqlite"));
    registry.createConnection({ connectionId: `connection-${i === 0 ? "a" : "b"}`, displayName: "Robot", clientId: i === 0 ? identity.clientId : "other-app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
    registry.close();
  }
  const observed: unknown[] = [];
  const bindingStore = accounts.dingtalkBindings();
  const observe = spyOn(bindingStore, "complete").mockImplementation((...args) => { observed.push(args); return "bound"; });
  const store = spyOn(accounts, "dingtalkBindings").mockReturnValue(bindingStore);
  cleanups.push(() => observe.mockRestore(), () => store.mockRestore());
  async function send(index: number, message: unknown) {
    children[index]!.options.ipc(message);
    await new Promise<void>(resolve => setImmediate(resolve));
    return children[index]!.sent.at(-1);
  }
  return { root, ids, children, accounts, manager, observed, send, bindingStore, observe };
}

function request(patch: Record<string, unknown> = {}) { return { type: REQUEST, requestId: "request-a", ...observation, ...patch }; }

describe("DingTalk binding worker-bound parent IPC", () => {
  test.each([false, true].flatMap(tenant => [256, 257, 512].map(eventLength => ({ tenant, eventLength }))))("adapter to real platform store: tenant=$tenant msgId=$eventLength", async ({ tenant, eventLength }) => {
    const module = await channelModule();
    const parent = await parentFixture();
    parent.observe.mockRestore();
    const challenge = parent.bindingStore.issue(parent.ids[1]!);
    const port = new FakeIpc();
    port.send = (message, callback) => { parent.children[0]!.options.ipc(message); callback?.(null); return true; };
    parent.children[0]!.send = message => { port.emit("message", message); };
    const channel = module.createDingTalkBindingChannel({ accountWorker: tenant, ipc: port,
      accounts: () => { if (tenant) throw new Error("Tenant accessed platform accounts"); return parent.accounts; },
    });
    cleanups.push(() => channel.close());
    const f = await adapterFixture(channel.observe);
    const msgId = "e".repeat(eventLength);
    await f.client.receive({ text: { content: `绑定 ${challenge.code}` }, msgId });
    await f.client.receive({ text: { content: `绑定 ${challenge.code}` }, msgId }, "frame-redelivery");
    expect(parent.bindingStore.status(parent.ids[1]!).challenge).toMatchObject({ status: "confirmed", identity: { ...identity, corpId: "" } });
    expect(parent.bindingStore.status(parent.ids[1]!).bindings).toHaveLength(1);
    expect(parent.bindingStore.status(parent.ids[0]!).challenge).toBeNull();
    expect(parent.bindingStore.resolve({ ...identity, corpId: "" })?.userId).toBe(parent.ids[1]!);
    expect(f.client.acks).toEqual([{ accepted: true, duplicate: false }, { accepted: true, duplicate: true }]);
    expect(f.inbounds).toEqual([]);
    expect(f.direct).toMatchObject([{ message: { text: BOUND } }, { message: { text: BOUND } }]);
  });

  test("ready does not discard observation IPC and the robot owner is not the binding user", async () => {
    const f = await parentFixture();
    f.observe.mockRestore();
    const challenge = f.bindingStore.issue(f.ids[1]!);
    const message = request({ code: challenge.code });
    expect(await f.send(0, message)).toEqual({ type: RESPONSE, requestId: "request-a", result: "bound" });
    expect(await f.send(0, message)).toEqual({ type: RESPONSE, requestId: "request-a", result: "already_bound" });
    expect(f.bindingStore.status(f.ids[0]!).challenge).toBeNull();
    expect(f.bindingStore.status(f.ids[1]!).challenge?.status).toBe("confirmed");
    expect(f.bindingStore.status(f.ids[1]!).bindings).toHaveLength(1);
  });

  test('an identity owned by another account is a definite failure without an ownership leak', async () => {
    const f = await parentFixture(); f.observe.mockRestore();
    const first = f.bindingStore.issue(f.ids[0]!);
    expect(f.bindingStore.complete(first.code, identity, 'first')).toBe('bound');
    const second = f.bindingStore.issue(f.ids[1]!);
    expect(await f.send(0, request({ code: second.code }))).toEqual({ type: RESPONSE, requestId: 'request-a', result: 'unavailable' });
    expect(f.bindingStore.status(f.ids[1]!).challenge?.status).toBe('waiting');
    expect(f.bindingStore.status(f.ids[1]!).bindings).toEqual([]);
  });

  test("rejects cross-worker connection and forged app even after readiness", async () => {
    const f = await parentFixture();
    expect(await f.send(1, request())).toMatchObject({ result: "error" });
    expect(await f.send(0, request({ identity: { ...identity, clientId: "other-app" } }))).toMatchObject({ result: "error" });
    expect(f.observed).toEqual([]);
    expect(await f.send(0, request())).toMatchObject({ result: "bound" });
    expect(f.observed).toEqual([[CODE, identity, "event-a"]]);
  });

  test.each([{ ownerId: "other-user" }, { path: "/not-allowed" }, { method: "confirm" }, { code: "vlb_bad" },
    { identity: { ...identity, subjectKind: "union" } }, { identity: { ...identity, clientId: "x".repeat(257) } },
    { eventId: "x".repeat(513) }, { arbitrary: "x".repeat(9000) }])("rejects extra authority and malformed fields %#", async patch => {
    const f = await parentFixture();
    expect(await f.send(0, request(patch))).toMatchObject({ result: "error" });
    expect(f.observed).toEqual([]);
    await f.send(0, { ...request(), type: "account_rpc", method: "confirm" });
    expect(f.observed).toEqual([]);
  });

  test.each(["disabled-connection", "wrong-provider", "disabled-owner", "chat-only", "symlink-db", "symlink-root"])("rejects %s using the fixed layout", async mode => {
    const f = await parentFixture(mode === "chat-only");
    const root = f.children[0]!.options.cwd;
    const path = join(root, "registry.sqlite");
    if (mode === "disabled-connection" || mode === "wrong-provider") {
      const db = new Database(path);
      db.exec(mode === "disabled-connection" ? "UPDATE connections SET enabled=0" : "UPDATE connections SET provider='feishu'"); db.close();
    }
    if (mode === "disabled-owner") f.accounts.setUserEnabled(f.ids[0]!, false);
    if (mode === "symlink-db") { renameSync(path, `${path}.moved`); symlinkSync(`${path}.moved`, path); }
    if (mode === "symlink-root") { renameSync(root, `${root}.moved`); symlinkSync(`${root}.moved`, root); }
    expect(await f.send(0, request())).toMatchObject({ result: "error" });
    expect(f.observed).toEqual([]);
  });

  test("a foreign registry hardlink cannot authorize another application's identity", async () => {
    const f = await parentFixture();
    f.observe.mockRestore();
    const challenge = f.bindingStore.issue(f.ids[0]!);
    const foreignIdentity = { ...identity, clientId: "other-app" };
    const message = request({ code: challenge.code, connectionId: "connection-b", identity: foreignIdentity });
    expect(await f.send(0, message)).toMatchObject({ result: "error" });
    const target = join(f.children[0]!.options.cwd, "registry.sqlite");
    // A materialized foreign connection table avoids unrelated WAL sidecars
    // masking the alias: the authorization query below must really see app B.
    const source = join(f.children[1]!.options.cwd, "foreign-registry.sqlite");
    const foreign = new Database(source);
    foreign.exec("CREATE TABLE connections(connection_id TEXT PRIMARY KEY, provider TEXT, enabled INTEGER, client_id TEXT); INSERT INTO connections VALUES('connection-b','dingtalk',1,'other-app')");
    foreign.close();
    renameSync(target, target + ".original");
    for (const suffix of ["-wal", "-shm", "-journal"]) rmSync(target + suffix, { force: true });
    linkSync(source, target);
    const aliased = new Database(target, { readonly: true });
    try { expect(aliased.query("SELECT client_id FROM connections WHERE connection_id='connection-b'").get()).toEqual({ client_id: "other-app" }); }
    finally { aliased.close(); }
    expect(await f.send(0, message)).toMatchObject({ result: "error" });
    expect(f.bindingStore.status(f.ids[0]!).challenge?.status).toBe("waiting");
    expect(f.bindingStore.resolve(foreignIdentity)).toBeNull();
  });

  test("parent errors are generic and stopped workers cannot observe", async () => {
    const f = await parentFixture();
    f.observe.mockImplementation(() => { throw new Error(`private ${CODE}`); });
    expect(await f.send(0, request())).toEqual({ type: RESPONSE, requestId: "request-a", result: "error" });
    await f.manager.close();
    const previous = f.children[0]!.sent.length;
    await f.send(0, request());
    expect(f.children[0]!.sent).toHaveLength(previous);
  });
});

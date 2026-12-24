import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DingTalkBotService, replyParts } from "../src/channels/dingtalk-bots/service.ts";
import { DingTalkBotStore } from "../src/channels/dingtalk-bots/store.ts";
import type { DingTalkStreamClient, DingTalkStreamFrame } from "../src/channels/dingtalk/adapter.ts";
import { chatRobotContext, executeAddDingTalkChatRobot, addDingTalkChatRobotProposal, listDingTalkChatRobots } from "../src/control/dingtalk-chat-robot-tool.ts";
import type { GroupTurnPort } from "../src/groups/service.ts";

const OWNER = "owner-1";
const until = async (check: () => boolean): Promise<void> => { for (let i = 0; i < 400 && !check(); i += 1) await Bun.sleep(5); expect(check()).toBe(true); };

function rig(options: { answer?: (input: string) => Awaited<ReturnType<GroupTurnPort["poll"]>>; token?: number; file?: string } = {}) {
  const file = options.file ?? join(mkdtempSync(join(tmpdir(), "bots-")), "bots.db");
  const store = DingTalkBotStore.open(file);
  const clients = new Map<string, { frame(data: unknown): void; acks: unknown[]; closed: boolean }>();
  const started: Parameters<GroupTurnPort["start"]>[0][] = [], cancelled: string[] = [], sent: Array<{ url: string; text: string }> = [], forgotten: string[] = [];
  const secrets = new Map<string, string>();
  const agents = new Map<string, { name: string; model?: string; localCli?: boolean }>([["agent-a", { name: "小助手", model: "模型甲" }], ["agent-b", { name: "分析师" }]]);
  let replyAnswer = { status: 200, body: '{"errcode":0}' };
  const service = new DingTalkBotService({
    store, pollMs: 2, connectWaitMs: 50,
    secrets: { get: (_a, id) => secrets.get(id) ?? null, put: (_a, id, value) => { secrets.set(id, value); }, delete: (_a, id) => { secrets.delete(id); } },
    agent: (account, id) => account === OWNER ? agents.get(id) ?? null : null,
    accountEnabled: () => true,
    notes: { list: (_a, _b, groupId) => forgotten.includes(groupId) ? [] : [{ text: `note of ${groupId}`, at: 1 }], forget: (_a, _b, groupId) => { forgotten.push(groupId); } },
    turns: {
      start: async input => { started.push(input); return { runId: `run-${started.length}` }; },
      poll: async (_account, runId, cursor) => cancelled.includes(runId) ? { state: "done", cursor, deltas: [], status: "cancelled", text: null, reason: "cancelled" }
        : options.answer?.(started[Number(runId.slice(4)) - 1]!.input) ?? { state: "done", cursor, deltas: [], status: "completed", text: `答：${started[Number(runId.slice(4)) - 1]!.input}` },
      cancel: async (_account, runId) => { cancelled.push(runId); },
    },
    clientFactory: clientId => {
      let listener: ((frame: DingTalkStreamFrame) => void | Promise<void>) | null = null;
      const state = { acks: [] as unknown[], closed: false, frame: (data: unknown) => { void listener?.({ headers: { messageId: "frame" }, data: JSON.stringify(data) }); } };
      clients.set(clientId, state);
      const client = {
        connected: false, reconnecting: false,
        registerCallbackListener(_topic: string, callback: typeof listener) { listener = callback; return client; },
        registerAllEventListener() { return client; },
        async connect() { client.connected = true; },
        disconnect() { client.connected = false; state.closed = true; },
        socketCallBackResponse(_id: string, value: unknown) { state.acks.push(value); },
      };
      return client as unknown as DingTalkStreamClient;
    },
    transport: async (url, init) => {
      if (url.includes("oauth2/accessToken")) { const status = options.token ?? 200; return { status, text: async () => status === 200 ? '{"accessToken":"t"}' : "{}" }; }
      sent.push({ url, text: (JSON.parse(String(init.body)) as { markdown: { text: string } }).markdown.text });
      return { status: replyAnswer.status, text: async () => replyAnswer.body };
    },
  });
  const say = (clientId: string, input: { group?: string; title?: string; id: string; who?: string; text?: string; type?: string; msgtype?: string; expires?: number }) => clients.get(clientId)!.frame({
    msgId: input.id, conversationId: input.group ?? "cidA", conversationType: input.type ?? "2", conversationTitle: input.title ?? "项目群", senderId: "$:enc", senderStaffId: "s1", senderNick: input.who ?? "小王",
    isInAtList: true, msgtype: input.msgtype ?? "text", text: { content: input.text ?? "你好" }, content: {}, createAt: Date.now(), robotCode: clientId,
    sessionWebhook: `https://oapi.dingtalk.com/robot/sendBySession?session=${input.group ?? "cidA"}`, sessionWebhookExpiredTime: input.expires ?? Date.now() + 3_600_000,
  });
  const add = (name = "值班", agentId = "agent-a", clientId = "dingclient1") => service.add(OWNER, { name, agentId, clientId, clientSecret: "secret-value-1" });
  return { service, store, clients, started, cancelled, sent, forgotten, secrets, agents, say, add, file, setReply: (value: typeof replyAnswer) => { replyAnswer = value; } };
}
const chats = (r: ReturnType<typeof rig>) => r.service.view(OWNER)[0]!.chats;

test("one robot answers several groups, each in a conversation and a chat-only group of its own", async () => {
  const r = rig();
  expect(await r.add()).toMatchObject({ replaced: false, connection: { state: "connected" } });
  r.say("dingclient1", { id: "m1", group: "cidA", title: "甲群", text: "进度？" });
  r.say("dingclient1", { id: "m2", group: "cidB", title: "乙群", who: "小李", text: "在吗" });
  await until(() => r.sent.length === 2);
  expect(r.started.map(item => item.input).sort()).toEqual(["小李：在吗", "小王：进度？"]);
  const [a, b] = r.started;
  expect(a!.groupId).not.toBe(b!.groupId);
  for (const item of r.started) {
    expect(item.conversation).toMatch(/^group\.[A-Za-z0-9_-]{26}\.[0-9a-f]{8}$/u);
    expect(item.conversation.startsWith(`group.${item.groupId}.`)).toBe(true);
    // Never the owner-only marker: people other than the owner write here, so the run may only talk.
    expect(item.ownerOnly).toBeUndefined();
    expect(item.agent).toEqual({ ownerAccountId: OWNER, agentId: "agent-a" });
  }
  expect(r.sent.find(item => item.url.includes("cidA"))!.text).toBe("> 小王：进度？\n\n答：小王：进度？");
  expect(r.sent.find(item => item.url.includes("cidB"))!.text).toContain("小李：在吗");
  await until(() => chats(r).every(chat => chat.problem === null && r.service.detail(OWNER, chat.conversation).messages[0]!.status === "answered"));
  expect(chats(r).map(chat => chat.title).sort()).toEqual(["乙群", "甲群"]);
  expect(r.service.title(OWNER, a!.conversation)).toBe("甲群");
  expect(r.service.title("someone-else", a!.conversation)).toBeNull();
  expect(() => r.service.detail("someone-else", a!.conversation)).toThrow();
  r.service.close();
});

test("a message delivered twice is answered once, and messages of one group are answered in order", async () => {
  const order: string[] = [];
  const r = rig({ answer: input => { order.push(input); return { state: "done", cursor: 0, deltas: [], status: "completed", text: "好" }; } });
  await r.add();
  for (const id of ["m1", "m1", "m2", "m3"]) r.say("dingclient1", { id, text: id });
  await until(() => r.sent.length === 3);
  await Bun.sleep(20);
  expect(order).toEqual(["小王：m1", "小王：m2", "小王：m3"]);
  expect(r.clients.get("dingclient1")!.acks).toEqual([false, true, false, false].map(duplicate => ({ accepted: true, duplicate })));
  r.service.close();
});

test("the reason for a missing answer is kept for the owner; the group reads only that it did not work", async () => {
  const failing = rig({ answer: () => ({ state: "done", cursor: 0, deltas: [], status: "failed", text: null, reason: "provider_secret_detail" }) });
  await failing.add();
  failing.say("dingclient1", { id: "m1" });
  await until(() => failing.sent.length === 1);
  expect(failing.sent[0]!.text).toContain("这次没能回答");
  expect(failing.sent[0]!.text).not.toContain("provider");
  const [chat] = chats(failing);
  expect(failing.service.detail(OWNER, chat!.conversation).messages[0]).toMatchObject({ sender: "小王", text: "你好", status: "failed", reason: "provider_secret_detail", run: "run-1", model: "模型甲" });
  expect(chat!.problem).not.toBeNull();
  failing.service.close();

  const waiting = rig({ answer: () => ({ state: "waiting", cursor: 0, deltas: [], kind: "approval" }) });
  await waiting.add();
  waiting.say("dingclient1", { id: "m1" });
  await until(() => waiting.sent.length === 1);
  expect(waiting.cancelled).toEqual(["run-1"]);
  expect(waiting.service.detail(OWNER, chats(waiting)[0]!.conversation).messages[0]!.reason).toBe("needs_owner");
  waiting.service.close();

  const gone = rig();
  await gone.add();
  gone.agents.delete("agent-a");
  gone.say("dingclient1", { id: "m1" });
  gone.say("dingclient1", { id: "m2", msgtype: "audio" });
  await until(() => gone.sent.length === 2);
  expect(gone.started).toHaveLength(0);
  expect(gone.service.detail(OWNER, chats(gone)[0]!.conversation).messages.map(item => item.reason).sort()).toEqual(["agent_unavailable", "not_text"]);
  gone.service.close();

  const cli = rig();
  await cli.add();
  cli.agents.set("agent-a", { name: "小助手", localCli: true });
  cli.say("dingclient1", { id: "m1" });
  await until(() => cli.sent.length === 1);
  expect(cli.started).toHaveLength(0);
  expect(cli.service.detail(OWNER, chats(cli)[0]!.conversation).messages[0]!.reason).toBe("agent_local_cli");
  cli.service.close();
});

test("an answer DingTalk did not take is not shown as answered", async () => {
  const r = rig();
  await r.add();
  r.setReply({ status: 200, body: '{"errcode":300001}' });
  r.say("dingclient1", { id: "m1" });
  await until(() => r.service.detail(OWNER, chats(r)[0]!.conversation).messages[0]?.status === "failed");
  expect(r.service.detail(OWNER, chats(r)[0]!.conversation).messages[0]!.reason).toBe("reply_refused");
  r.say("dingclient1", { id: "m2", expires: Date.now() - 1 });
  await until(() => r.service.detail(OWNER, chats(r)[0]!.conversation).messages[1]?.status === "failed");
  expect(r.service.detail(OWNER, chats(r)[0]!.conversation).messages[1]!.reason).toBe("reply_expired");
  expect(r.sent).toHaveLength(1);
  r.service.close();
});

test("clearing a chat gives it a new context and notebook, leaves other groups alone and keeps the record", async () => {
  let hold = false;
  const r = rig({ answer: () => hold ? { state: "running", cursor: 0, deltas: [] } : { state: "done", cursor: 0, deltas: [], status: "completed", text: "好" } });
  await r.add();
  r.say("dingclient1", { id: "m1", group: "cidA" });
  r.say("dingclient1", { id: "m2", group: "cidB" });
  await until(() => r.sent.length === 2);
  const first = r.started.find(item => item.idempotencyKey.endsWith(":1"))!;
  hold = true;
  r.say("dingclient1", { id: "m3", group: "cidA" });
  await until(() => r.started.length === 3);
  await r.service.clear(OWNER, first.conversation);
  await until(() => r.service.detail(OWNER, first.conversation).messages[1]!.reason === "chat_cleared");
  expect(r.sent).toHaveLength(2);
  expect(r.forgotten).toEqual([first.groupId]);
  const old = r.service.detail(OWNER, first.conversation);
  expect(old.chat.current).toBe(false);
  expect(old.messages).toHaveLength(2);
  hold = false;
  r.say("dingclient1", { id: "m4", group: "cidA" });
  r.say("dingclient1", { id: "m5", group: "cidB" });
  await until(() => r.sent.length === 4);
  expect(r.started.at(-2)!.groupId).not.toBe(first.groupId);
  expect(r.started.at(-1)!.groupId).toBe(r.started[1]!.groupId);
  r.service.close();
});

test("another Agent, a second connection of the same app, and removal", async () => {
  const r = rig();
  await r.add();
  r.say("dingclient1", { id: "m1" });
  await until(() => r.sent.length === 1);
  const bot = r.service.find(OWNER, "值班")!;
  r.service.setAgent(OWNER, bot.botId, "agent-b");
  r.say("dingclient1", { id: "m2" });
  await until(() => r.sent.length === 2);
  expect(r.started[1]!.agent.agentId).toBe("agent-b");
  expect(r.started[1]!.conversation).not.toBe(r.started[0]!.conversation);
  await expect(r.add("另一个")).rejects.toMatchObject({ code: "robot_in_use", message: "值班" });
  expect(() => r.service.setAgent("someone-else", bot.botId, "agent-a")).toThrow();
  await r.service.remove(OWNER, bot.botId);
  expect(r.clients.get("dingclient1")!.closed).toBe(true);
  expect(r.secrets.size).toBe(0);
  expect(r.service.view(OWNER)).toEqual([]);
  expect(r.service.detail(OWNER, r.started[0]!.conversation).robot.removed).toBe(true);
  r.service.close();
});

test("a restart reconnects the robots and says which message was lost", async () => {
  const first = rig({ answer: () => ({ state: "running", cursor: 0, deltas: [] }) });
  await first.add();
  first.say("dingclient1", { id: "m1" });
  await until(() => first.started.length === 1);
  first.service.close();
  const again = rig({ file: first.file });
  again.secrets.set(again.store.bots()[0]!.botId, "secret-value-1");
  again.service.start();
  expect(again.service.view(OWNER)[0]!.connection.state).toBe("connected");
  expect(again.service.detail(OWNER, chats(again)[0]!.conversation).messages[0]).toMatchObject({ status: "failed", reason: "engine_restarted" });
  again.service.close();
});

test("adding: the keys are checked first, never stored when refused, and appear nowhere but in the credential store", async () => {
  const context = (r: ReturnType<typeof rig>) => chatRobotContext({ dingtalkBots: r.service, principal: { userId: OWNER }, ownedAgents: () => [{ agentId: "agent-a", displayName: "小助手", kind: "local", enabled: true, modelId: "m" }, { agentId: "agent-cli", displayName: "命令行", kind: "local", enabled: true, modelId: "acp:codex" }] } as never)!;
  const fields = { clientId: "dingclient1", clientSecret: "secret-value-1" };
  const refused = rig({ token: 400 });
  expect(await executeAddDingTalkChatRobot({ name: "值班", agent: "小助手" }, fields, context(refused))).toMatchObject({ isError: true, payload: { code: "credentials_rejected" } });
  expect(refused.secrets.size).toBe(0);
  expect(refused.service.view(OWNER)).toEqual([]);
  refused.service.close();

  const r = rig();
  const proposal = addDingTalkChatRobotProposal({ name: "值班", agent: "小助手" }, context(r));
  expect(proposal).toMatchObject({ tool: "add_dingtalk_chat_robot", args: { name: "值班", agent: "agent-a" } });
  expect(addDingTalkChatRobotProposal({ name: "值班", agent: "别人的" }, context(r))).toMatchObject({ isError: true, payload: { code: "agent_not_found" } });
  expect(addDingTalkChatRobotProposal({ name: "值班", agent: "命令行" }, context(r))).toMatchObject({ isError: true, payload: { code: "agent_model_unsupported" } });
  const added = await executeAddDingTalkChatRobot({ name: "值班", agent: "agent-a" }, fields, context(r));
  expect(added).toMatchObject({ payload: { robot: "值班", agent: "小助手", connection: "connected" } });
  for (const shown of [added, proposal, listDingTalkChatRobots(context(r)), r.service.view(OWNER)]) expect(JSON.stringify(shown)).not.toMatch(/secret-value-1|dingclient1/u);
  r.service.close();
  expect(readFileSync(r.file).includes("secret-value-1")).toBe(false);
});

test("a long answer goes out in a few parts and says when it was cut", () => {
  expect(replyParts("")).toEqual([]);
  expect(replyParts("a".repeat(9_000))).toHaveLength(3);
  const parts = replyParts("行\n".repeat(20_000));
  expect(parts).toHaveLength(5);
  expect(parts.at(-1)).toContain("后面的部分没有发出来");
});

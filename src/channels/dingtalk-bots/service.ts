/**
 * DingTalk conversation robots: a robot of an internal DingTalk app that answers when somebody @-mentions it in a group (or writes to it
 * directly), with one of the owner's own Agents and that Agent's model. One robot serves any number of groups.
 *
 * Every chat is a group conversation of the task service (`source.groupChat`), which decides what this file must not get wrong: the run may
 * only talk (no tools, files, accounts, plugins or knowledge of the owner), reads none of the owner's personal memory, and has a session and
 * a notebook of its own per chat. Its record and trace are those of any other run, so the owner reads them where they read the rest.
 *
 * DingTalk is told at once that a message was taken; the messages of one chat are answered one at a time, in order. The reply goes to the
 * short-lived address DingTalk sends along with each message, which is kept in memory only.
 */
import { randomUUID } from "node:crypto";
import { TOPIC_ROBOT } from "dingtalk-stream";
import { TurnRefused, type GroupTurnPort } from "../../groups/service.ts";
import { sanitizeRobotMarkdown } from "../../notify/dingtalk-robot.ts";
import { defaultClientFactory, type DingTalkStreamClient } from "../dingtalk/adapter.ts";
import { createDingTalkFetch, fetchDingTalkAccessToken, type DingTalkFetch } from "../dingtalk/ipv4-transport.ts";
import { normalizeDingTalkCallback, type ReplyCapability } from "../dingtalk/payload.ts";
import type { BotRecord, ChatKind, ChatRecord, ContextRecord, DingTalkBotStore, MessageStatus } from "./store.ts";

export interface BotSecrets { get(accountId: string, botId: string): string | null; put(accountId: string, botId: string, clientSecret: string): void; delete(accountId: string, botId: string): void }
export interface BotNotes {
  list(accountId: string, agentId: string, groupId: string): Array<{ text: string; at: number }>;
  forget(accountId: string, agentId: string, groupId: string): void;
}
export interface DingTalkBotOptions {
  store: DingTalkBotStore;
  secrets: BotSecrets;
  turns: GroupTurnPort;
  /** The owner's own local Agent by this id, or null when it is gone. */
  agent(accountId: string, agentId: string): { name: string; /** By the name its owner sees. */ model?: string | null; /** Its model is a coding CLI of the machine, which brings tools of its own: such an Agent is never run for other people. */ localCli?: boolean } | null;
  accountEnabled(accountId: string): boolean;
  notes: BotNotes;
  clientFactory?: (clientId: string, clientSecret: string) => DingTalkStreamClient;
  transport?: DingTalkFetch;
  now?: () => number;
  /** Test seam: how long to wait between two looks at a run, and for a connection. */
  pollMs?: number;
  connectWaitMs?: number;
}

export type BotConnection = { state: "connected" | "connecting" | "failed"; detail: string | null; since: number };
export interface BotMessageView { id: string; at: number; sender: string; text: string; status: MessageStatus; reason: string | null; detail: string | null; run: string | null; model: string | null; endedAt: number | null }
export interface BotChatView {
  conversation: string; kind: ChatKind; title: string; agentId: string; messageCount: number; lastMessageAt: number | null;
  /** False for a conversation from before the chat was cleared, or with an Agent the robot no longer uses. */
  current: boolean;
  /** Why the newest message got no answer; null when it was answered or is still being answered. */
  problem: string | null;
}
export interface BotView { robotId: string; name: string; agent: { ownerAccountId: string; agentId: string; name: string | null }; connection: BotConnection; chats: BotChatView[] }
export interface BotChatDetail { robot: { robotId: string; name: string; removed: boolean }; chat: BotChatView; messages: BotMessageView[]; notes: Array<{ text: string; at: number }> }

export class DingTalkBotError extends Error { constructor(readonly code: "credentials_rejected" | "dingtalk_unreachable" | "robot_in_use" | "robot_not_found" | "chat_not_found", message: string) { super(message); this.name = "DingTalkBotError"; } }

const RUN_LIMIT_MS = 10 * 60_000;
const QUEUE_MAX = 20;
const REPLY_CHARS = 4_000;
const REPLY_PARTS = 5;
const TEXT_MAX = 8_000;
const HEALTH_MS = 60_000;
const BUSY_RETRIES = 5;

/** What the owner reads next to a message that got no answer. The people in the group only read that it did not work. */
const REASONS: Readonly<Record<string, string>> = {
  agent_unavailable: "这个机器人用的 Agent 已经不在了或被停用。换一个 Agent 就能恢复。",
  agent_local_cli: "这个 Agent 用的是引擎那台机器上的命令行模型（例如 Codex 或 Claude Code），它自带读写文件的能力，所以不能替群里的人运行。请换一个用普通模型的 Agent。",
  account_not_connected: "Agent 用的模型账号没有连接，或登录已经过期。",
  executor_unavailable: "引擎的执行器没有准备好，没能开始回答。",
  conversation_busy: "上一条消息还没有结束，没能开始回答。",
  run_timeout: "十分钟内没有得出回答，已经停止。",
  needs_owner: "这次回答需要你批准或补充信息。群里的消息不会等待批准，已经停止。",
  empty_answer: "Agent 运行结束了，但没有给出文字回答。",
  not_text: "这条消息里没有文字。机器人目前只能看文字。",
  queue_full: "这个群等待回答的消息太多，这条没有处理。",
  reply_expired: "回答写好了，但钉钉给的回复地址已经过期，没有发到群里。",
  reply_refused: "回答写好了，但钉钉没有收下，没有发到群里。",
  reply_unknown: "回答写好了，但钉钉没有返回明确结果，不确定有没有发到群里。",
  no_reply_address: "钉钉没有给出回复地址，没能回答。",
  engine_restarted: "回答过程中引擎重启了，这条消息没有回答。",
  chat_cleared: "你清除了这个群的上下文，正在进行的回答已经停止。",
  robot_removed: "机器人已经被移除，没有回答。",
  cancelled: "这次回答被取消了。",
};
export const botReasonText = (reason: string): string => REASONS[reason] ?? "Agent 运行出错了。打开这次运行的步骤可以看到错误。";
const ANSWER_FAILED = "这次没能回答，请稍后再试。";
const TEXT_ONLY = "我现在只能看文字消息，请把问题写成文字再 @ 我。";
const TOO_MANY = "消息太多了，我先把前面的回答完，请稍后再问。";

const oneLine = (value: string, max: number): string => Array.from(value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu, " ").trim()).slice(0, max).join("");
const sleep = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms); });

/** An answer as DingTalk messages: at line ends where possible, and never more than a few. */
export function replyParts(text: string): string[] {
  const parts: string[] = [];
  let rest = Array.from(text);
  while (rest.length > 0 && parts.length < REPLY_PARTS) {
    if (rest.length <= REPLY_CHARS) { parts.push(rest.join("")); rest = []; break; }
    const head = rest.slice(0, REPLY_CHARS);
    const cut = head.lastIndexOf("\n") > REPLY_CHARS / 2 ? head.lastIndexOf("\n") : REPLY_CHARS;
    parts.push(rest.slice(0, cut).join("").trimEnd());
    rest = rest.slice(cut);
  }
  if (rest.length > 0) parts[parts.length - 1] += "\n\n（回答太长，后面的部分没有发出来）";
  return parts;
}

interface Live { bot: BotRecord; client: DingTalkStreamClient; since: number; downSince: number | null; closed: boolean }
interface Job { n: number; bot: BotRecord; chat: ChatRecord; sender: string; text: string; reply: ReplyCapability | null; question: string }
interface Lane { jobs: Job[]; working: boolean; current: { accountId: string; runId: string } | null; /** Why the current run is being stopped, if it is. */ stop: string | null }

export class DingTalkBotService {
  readonly #o: DingTalkBotOptions;
  readonly #now: () => number;
  readonly #live = new Map<string, Live>();
  readonly #lanes = new Map<string, Lane>();
  #timer: ReturnType<typeof setInterval> | null = null;
  #closed = false;

  constructor(options: DingTalkBotOptions) { this.#o = options; this.#now = options.now ?? Date.now; }

  start(): void {
    this.#o.store.interrupt(this.#now());
    for (const bot of this.#o.store.bots()) this.#connect(bot);
    this.#timer = setInterval(() => this.#checkHealth(), HEALTH_MS);
    this.#timer.unref?.();
  }
  close(): void {
    this.#closed = true;
    if (this.#timer !== null) clearInterval(this.#timer);
    for (const botId of [...this.#live.keys()]) this.#disconnect(botId);
    this.#o.store.close();
  }

  // ── Setting up ────────────────────────────────────────────────────────────

  /** Checks the two keys with DingTalk, stores the robot and connects it. The same name replaces the robot of that name. */
  async add(accountId: string, input: { name: string; agentId: string; clientId: string; clientSecret: string }): Promise<{ replaced: boolean; connection: BotConnection }> {
    const { clientId, clientSecret } = input;
    try { await fetchDingTalkAccessToken({ clientId, clientSecret }, this.#o.transport ?? createDingTalkFetch()); }
    catch (error) {
      if (error instanceof Error && /access token request failed with status 4(?!29)\d\d$|with status 200$/u.test(error.message)) throw new DingTalkBotError("credentials_rejected", "DingTalk refused the two keys.");
      throw new DingTalkBotError("dingtalk_unreachable", "DingTalk could not be reached.");
    }
    const existing = this.find(accountId, input.name);
    const holder = this.#o.store.bots().find(bot => bot.clientId === clientId && bot.botId !== existing?.botId);
    if (holder !== undefined) throw new DingTalkBotError("robot_in_use", holder.accountId === accountId ? holder.name : "");
    const botId = existing?.botId ?? randomUUID();
    this.#disconnect(botId);
    this.#o.secrets.put(accountId, botId, clientSecret);
    this.#o.store.putBot({ botId, accountId, name: input.name, clientId, agentId: input.agentId, createdAt: existing?.createdAt ?? this.#now() });
    this.#connect(this.#o.store.bot(botId)!);
    const deadline = Date.now() + (this.#o.connectWaitMs ?? 8_000);
    while (this.connection(botId).state !== "connected" && Date.now() < deadline) await sleep(100);
    return { replaced: existing !== null, connection: this.connection(botId) };
  }

  find(accountId: string, name: string): BotRecord | null {
    const key = (value: string): string => value.normalize("NFKC").trim().toLowerCase();
    return this.#o.store.bots(accountId).find(bot => key(bot.name) === key(name)) ?? null;
  }
  bots(accountId: string): BotRecord[] { return this.#o.store.bots(accountId); }

  #owned(accountId: string, botId: string): BotRecord {
    const bot = this.#o.store.bot(botId);
    if (bot === null || bot.removed || bot.accountId !== accountId) throw new DingTalkBotError("robot_not_found", "There is no such robot.");
    return bot;
  }
  setAgent(accountId: string, botId: string, agentId: string): void { this.#owned(accountId, botId); this.#o.store.setAgent(botId, agentId); }

  /** Takes the robot offline and deletes its secret. What was said stays readable for the owner. */
  async remove(accountId: string, botId: string): Promise<void> {
    this.#owned(accountId, botId);
    this.#disconnect(botId);
    this.#o.store.removeBot(botId);
    this.#o.secrets.delete(accountId, botId);
    await Promise.all(this.#o.store.chats(botId).map(chat => this.#stopChat(chat.chatId, "robot_removed")));
  }

  // ── The connection ────────────────────────────────────────────────────────

  #connect(bot: BotRecord): void {
    if (this.#closed) return;
    const secret = this.#o.secrets.get(bot.accountId, bot.botId);
    if (secret === null) return;
    const client = this.#o.clientFactory?.(bot.clientId, secret) ?? defaultClientFactory({ clientId: bot.clientId }, secret);
    const live: Live = { bot, client, since: this.#now(), downSince: this.#now(), closed: false };
    this.#live.set(bot.botId, live);
    client.registerCallbackListener(TOPIC_ROBOT, frame => {
      if (live.closed) return;
      let duplicate = false;
      // An unreadable message is taken too: DingTalk would only send the same one again.
      try { duplicate = this.#receive(bot.botId, frame.data); } catch (error) { console.warn(JSON.stringify({ kind: "dingtalk_bot_message_unreadable", botId: bot.botId, error: error instanceof Error ? error.name : "unknown" })); }
      client.socketCallBackResponse(frame.headers.messageId, { accepted: true, duplicate });
    });
    client.registerAllEventListener(() => ({ status: "SUCCESS" }));
    void client.connect().catch(() => { /* connection() reports it; the client and #checkHealth retry */ });
  }
  #disconnect(botId: string): void {
    const live = this.#live.get(botId);
    if (live === undefined) return;
    live.closed = true;
    this.#live.delete(botId);
    try { live.client.disconnect(); } catch { /* already gone */ }
  }
  #up(live: Live): boolean {
    const liveness = live.client.liveness?.();
    return live.client.connected && (liveness === undefined || liveness.registered !== false);
  }
  /** The client reconnects by itself; one that is still down after two looks is replaced. */
  #checkHealth(): void {
    for (const live of [...this.#live.values()]) {
      if (this.#up(live)) { live.downSince = null; continue; }
      if (live.downSince === null) { live.downSince = this.#now(); continue; }
      if (this.#now() - live.downSince < 2 * HEALTH_MS) continue;
      this.#disconnect(live.bot.botId);
      const bot = this.#o.store.bot(live.bot.botId);
      if (bot !== null && !bot.removed) this.#connect(bot);
    }
  }
  connection(botId: string): BotConnection {
    const live = this.#live.get(botId);
    if (live === undefined) return { state: "failed", detail: "保存的 Client Secret 不见了，请重新接入这个机器人。", since: this.#now() };
    if (this.#up(live)) return { state: "connected", detail: null, since: live.client.liveness?.().connectedAt ?? live.since };
    const problem = live.client.lastConnectionDiagnostic;
    if (problem === undefined) return { state: "connecting", detail: null, since: live.downSince ?? live.since };
    const refused = problem.phase === "endpoint" && problem.httpStatus !== undefined && problem.httpStatus < 500;
    return { state: "failed", since: live.downSince ?? live.since, detail: refused ? "钉钉拒绝了连接。Client Secret 可能已经重置，或应用被停用，请重新接入。" : "连不上钉钉，正在自动重试。请检查运行 Flybots 引擎的那台机器能不能访问 api.dingtalk.com。" };
  }

  // ── Messages ──────────────────────────────────────────────────────────────

  /** Takes one message; true when it was delivered before. */
  #receive(botId: string, data: string): boolean {
    const bot = this.#o.store.bot(botId);
    if (bot === null || bot.removed) return false;
    const { event, replyCapability } = normalizeDingTalkCallback(botId, data, this.#now(), { robotCode: bot.clientId, clientId: bot.clientId });
    if (event.conversationKind !== "group" && event.conversationKind !== "direct") return false;
    const sender = oneLine(event.senderDisplayName, 40) || "群成员";
    const kind = event.conversationKind;
    const chat = this.#o.store.touchChat({ botId, dingtalkId: event.conversationId, kind, title: kind === "direct" ? sender : oneLine(event.conversationTitle, 80), at: this.#now() });
    const readable = event.messageType === "text" || event.messageType === "rich_text";
    const text = readable ? Array.from(event.text.trim()).slice(0, TEXT_MAX).join("") : "";
    const context = this.#o.store.contextOf(chat, bot.accountId, bot.agentId, this.#now());
    const stored = this.#o.store.addMessage({ botId, messageId: event.transportEventId, conversation: context.conversation, sender, text: text === "" ? "（没有文字的消息）" : text, receivedAt: this.#now() });
    if (stored === null) return true;
    const job: Job = { n: stored.n, bot, chat, sender, text, reply: replyCapability, question: oneLine(text, 40) };
    if (text === "") { void this.#refuse(job, "not_text", TEXT_ONLY); return false; }
    const lane = this.#lane(chat.chatId);
    if (lane.jobs.length >= QUEUE_MAX) { void this.#refuse(job, "queue_full", TOO_MANY); return false; }
    lane.jobs.push(job);
    void this.#work(chat.chatId, lane);
    return false;
  }

  #lane(chatId: string): Lane {
    const found = this.#lanes.get(chatId);
    if (found !== undefined) return found;
    const lane: Lane = { jobs: [], working: false, current: null, stop: null };
    this.#lanes.set(chatId, lane);
    return lane;
  }
  async #work(chatId: string, lane: Lane): Promise<void> {
    if (lane.working) return;
    lane.working = true;
    try {
      for (let job = lane.jobs.shift(); job !== undefined && !this.#closed; job = lane.jobs.shift()) {
        try { await this.#answer(lane, job); }
        catch (error) {
          if (this.#closed) return;
          console.warn(JSON.stringify({ kind: "dingtalk_bot_answer_failed", botId: job.bot.botId, error: error instanceof Error ? error.name : "unknown" }));
          this.#end(job.n, "failed", "run_failed");
        }
      }
    } finally {
      lane.working = false; lane.current = null; lane.stop = null;
      if (lane.jobs.length === 0) this.#lanes.delete(chatId);
    }
  }
  #end(n: number, status: "answered" | "failed", reason: string | null): void { this.#o.store.updateMessage(n, { status, reason, endedAt: this.#now() }); }
  async #refuse(job: Job, reason: string, say: string): Promise<void> {
    this.#end(job.n, "failed", reason);
    try { await this.#send(job, say); } catch { /* the reason is on record */ }
  }

  async #answer(lane: Lane, job: Job): Promise<void> {
    lane.stop = null;
    // Read again: the owner may have cleared the chat, or given the robot another Agent, while the message waited.
    const bot = this.#o.store.bot(job.bot.botId), chat = this.#o.store.chat(job.chat.chatId);
    if (bot === null || bot.removed || chat === null) { this.#end(job.n, "failed", "robot_removed"); return; }
    if (job.reply === null) { this.#end(job.n, "failed", "no_reply_address"); return; }
    const agent = this.#o.accountEnabled(bot.accountId) ? this.#o.agent(bot.accountId, bot.agentId) : null;
    if (agent === null || agent.localCli === true) { await this.#refuse(job, agent === null ? "agent_unavailable" : "agent_local_cli", ANSWER_FAILED); return; }
    const context = this.#o.store.contextOf(chat, bot.accountId, bot.agentId, this.#now());
    this.#o.store.updateMessage(job.n, { status: "running", conversation: context.conversation, model: agent.model ?? null });
    const outcome = await this.#run(lane, job, bot, context);
    if (this.#closed) return;
    if ("reason" in outcome) {
      // Nothing is said in a chat its owner just cleared, or after the robot was taken away.
      if (outcome.reason === "chat_cleared" || outcome.reason === "robot_removed") { this.#end(job.n, "failed", outcome.reason); return; }
      await this.#refuse(job, outcome.reason, ANSWER_FAILED);
      return;
    }
    const failed = await this.#send(job, outcome.text);
    this.#end(job.n, failed === null ? "answered" : "failed", failed);
  }

  async #run(lane: Lane, job: Job, bot: BotRecord, context: ContextRecord): Promise<{ text: string } | { reason: string }> {
    const { turns } = this.#o;
    const start = async (): Promise<string> => (await turns.start({
      accountId: bot.accountId, agent: { ownerAccountId: bot.accountId, agentId: bot.agentId }, input: `${job.sender}：${job.text}`,
      idempotencyKey: `dingtalk-bot:${bot.botId}:${job.n}`, conversation: context.conversation, groupId: context.groupId, grantSeq: job.n,
    })).runId;
    let runId: string | null = null;
    for (let attempt = 0; runId === null; attempt += 1) {
      try { runId = await start(); }
      catch (error) {
        const reason = error instanceof TurnRefused ? error.reason : "run_failed";
        if (reason !== "conversation_busy" || attempt >= BUSY_RETRIES || this.#closed) return { reason };
        await sleep((this.#o.pollMs ?? 500) * 4);
      }
      if (lane.stop !== null && runId === null) return { reason: lane.stop };
    }
    this.#o.store.updateMessage(job.n, { status: "running", runId });
    lane.current = { accountId: bot.accountId, runId };
    const cancel = async (): Promise<void> => { try { await turns.cancel(bot.accountId, runId); } catch { /* it ended meanwhile */ } };
    try {
      const deadline = Date.now() + RUN_LIMIT_MS;
      let cursor = 0, unread = 0;
      while (!this.#closed) {
        if (lane.stop !== null) { await cancel(); return { reason: lane.stop }; }
        if (Date.now() > deadline) { await cancel(); return { reason: "run_timeout" }; }
        let poll: Awaited<ReturnType<GroupTurnPort["poll"]>>;
        try { poll = await turns.poll(bot.accountId, runId, cursor); unread = 0; }
        catch { unread += 1; if (unread > 20) { await cancel(); return { reason: "run_failed" }; } await sleep(this.#o.pollMs ?? 500); continue; }
        cursor = poll.cursor;
        if (poll.state === "waiting") { await cancel(); return { reason: "needs_owner" }; }
        if (poll.state === "refused") { await cancel(); return { reason: poll.reason }; }
        if (poll.state === "done") {
          if (poll.status !== "completed") return { reason: lane.stop ?? poll.reason ?? "run_failed" };
          const text = (poll.text ?? "").trim();
          return text === "" || text === "NO_REPLY" ? { reason: "empty_answer" } : { text };
        }
        await sleep(this.#o.pollMs ?? 500);
      }
      return { reason: "engine_restarted" };
    } finally { lane.current = null; }
  }

  /** Sends an answer to the chat the message came from; the reason when it did not arrive. */
  async #send(job: Job, text: string): Promise<string | null> {
    if (job.reply === null) return "no_reply_address";
    const quote = job.chat.kind === "group" && job.question !== "" ? `> ${job.sender}：${job.question}${Array.from(job.text).length > 40 ? "…" : ""}\n\n` : "";
    const parts = replyParts(sanitizeRobotMarkdown(text));
    if (parts.length === 0) return "empty_answer";
    const transport = this.#o.transport ?? createDingTalkFetch();
    for (const [index, part] of parts.entries()) {
      if (job.reply.expiresAt <= this.#now()) return "reply_expired";
      const body = JSON.stringify({ msgtype: "markdown", markdown: { title: oneLine(part.replace(/[#>*`]/gu, ""), 30) || "回复", text: index === 0 ? `${sanitizeRobotMarkdown(quote)}${quote === "" ? "" : "\n\n"}${part}` : part } });
      let status: number, answer: string;
      try { const response = await transport(job.reply.url, { method: "POST", headers: { "content-type": "application/json" }, body }); status = response.status; answer = await response.text(); }
      // Not sent again: DingTalk may have taken it, and the same answer twice is worse than a note to the owner.
      catch { return "reply_unknown"; }
      let errcode: unknown;
      try { errcode = (JSON.parse(answer) as { errcode?: unknown }).errcode; } catch { return status === 200 ? "reply_unknown" : "reply_refused"; }
      if (status !== 200 || errcode !== 0) return "reply_refused";
    }
    return null;
  }

  // ── What the owner sees ───────────────────────────────────────────────────

  #chatView(bot: BotRecord, chat: ChatRecord, context: ContextRecord): BotChatView {
    const stats = this.#o.store.messageStats(context.conversation);
    return {
      conversation: context.conversation, kind: chat.kind, title: chat.title || (chat.kind === "group" ? "钉钉群" : "单聊"), agentId: context.agentId, messageCount: stats.count, lastMessageAt: stats.lastAt,
      current: !bot.removed && context.epoch === chat.epoch && context.agentId === bot.agentId,
      problem: stats.last?.status === "failed" ? botReasonText(stats.last.reason ?? "") : null,
    };
  }
  view(accountId: string): BotView[] {
    return this.#o.store.bots(accountId).map(bot => ({
      robotId: bot.botId, name: bot.name, agent: { ownerAccountId: accountId, agentId: bot.agentId, name: this.#o.agent(accountId, bot.agentId)?.name ?? null }, connection: this.connection(bot.botId),
      chats: this.#o.store.chats(bot.botId).flatMap(chat => this.#o.store.contexts(chat.chatId).map(context => this.#chatView(bot, chat, context))).sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0)),
    }));
  }
  #located(accountId: string, conversation: string): { bot: BotRecord; chat: ChatRecord; context: ContextRecord } | null {
    const context = this.#o.store.context(conversation);
    const chat = context === null ? null : this.#o.store.chat(context.chatId);
    const bot = chat === null ? null : this.#o.store.bot(chat.botId);
    return context === null || chat === null || bot === null || bot.accountId !== accountId ? null : { bot, chat, context };
  }
  /** The name of a robot's chat for the conversation list; null for any other conversation. */
  title(accountId: string, conversation: string): string | null {
    const found = this.#located(accountId, conversation);
    return found === null ? null : this.#chatView(found.bot, found.chat, found.context).title;
  }
  detail(accountId: string, conversation: string, limit = 100): BotChatDetail {
    const found = this.#located(accountId, conversation);
    if (found === null) throw new DingTalkBotError("chat_not_found", "There is no such DingTalk chat.");
    const { bot, chat, context } = found;
    return {
      robot: { robotId: bot.botId, name: bot.name, removed: bot.removed }, chat: this.#chatView(bot, chat, context),
      messages: this.#o.store.messages(conversation, limit).map(item => ({ id: String(item.n), at: item.receivedAt, sender: item.sender, text: item.text, status: item.status, reason: item.reason, detail: item.reason === null ? null : botReasonText(item.reason), run: item.runId, model: item.model, endedAt: item.endedAt })),
      notes: this.#o.notes.list(accountId, context.agentId, context.groupId),
    };
  }

  async #stopChat(chatId: string, reason: string): Promise<void> {
    const lane = this.#lanes.get(chatId);
    if (lane === undefined) return;
    if (reason === "robot_removed") for (const job of lane.jobs.splice(0)) this.#end(job.n, "failed", reason);
    lane.stop = reason;
    if (lane.current !== null) try { await this.#o.turns.cancel(lane.current.accountId, lane.current.runId); } catch { /* it ended meanwhile */ }
  }
  /** The chat starts over: a new context and an empty notebook. What was said before stays readable as an earlier conversation. */
  async clear(accountId: string, conversation: string): Promise<void> {
    const found = this.#located(accountId, conversation);
    if (found === null) throw new DingTalkBotError("chat_not_found", "There is no such DingTalk chat.");
    const { chat, context } = found;
    if (context.epoch === chat.epoch) {
      this.#o.store.bumpEpoch(chat.chatId);
      await this.#stopChat(chat.chatId, "chat_cleared");
    }
    for (const item of this.#o.store.contexts(chat.chatId)) if (item.epoch === context.epoch) this.#o.notes.forget(accountId, item.agentId, item.groupId);
  }
}

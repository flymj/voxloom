/**
 * DingTalk conversation robots of this engine (SQLite, `<data>/dingtalk-bots/bots.db`): which robot answers with which Agent, the DingTalk
 * chats it was addressed in, and what became of every message. The two keys of a robot are not here; they are in its account's credential
 * store. The run of an answered message keeps its own record; `messages` says what the runs cannot: who wrote, and why there was no answer.
 */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { configureSqliteJournalMode } from "../../storage/sqlite-mode.ts";

export interface BotRecord { botId: string; accountId: string; name: string; clientId: string; agentId: string; createdAt: number; removed: boolean }
export type ChatKind = "group" | "direct";
/** One DingTalk chat of one robot. `epoch` rises when its owner clears it: from then on the chat has a new context and a new notebook. */
export interface ChatRecord { chatId: string; botId: string; dingtalkId: string; kind: ChatKind; title: string; epoch: number; createdAt: number }
/** The Agent API conversation in which one Agent answers one chat, between two clearings. */
export interface ContextRecord { conversation: string; chatId: string; agentId: string; groupId: string; epoch: number; createdAt: number }
export type MessageStatus = "queued" | "running" | "answered" | "failed";
export interface MessageRecord { n: number; botId: string; messageId: string; conversation: string; sender: string; text: string; receivedAt: number; status: MessageStatus; reason: string | null; runId: string | null; /** The model the answering Agent had then, by the name its owner sees. */ model: string | null; endedAt: number | null }

/** The messages kept per chat context; the runs behind them are kept by the task store. */
const MESSAGES_KEPT = 500;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS bots(bot_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, name TEXT NOT NULL, client_id TEXT NOT NULL, agent_id TEXT NOT NULL, created_at INTEGER NOT NULL, removed INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS chats(chat_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, dingtalk_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, UNIQUE(bot_id, dingtalk_id));
CREATE TABLE IF NOT EXISTS contexts(conversation TEXT PRIMARY KEY, chat_id TEXT NOT NULL, agent_id TEXT NOT NULL, group_id TEXT NOT NULL, epoch INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS contexts_chat ON contexts(chat_id);
CREATE TABLE IF NOT EXISTS messages(n INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, message_id TEXT NOT NULL, conversation TEXT NOT NULL, sender TEXT NOT NULL, text TEXT NOT NULL, received_at INTEGER NOT NULL,
  status TEXT NOT NULL, reason TEXT, run_id TEXT, model TEXT, ended_at INTEGER, UNIQUE(bot_id, message_id));
CREATE INDEX IF NOT EXISTS messages_conversation ON messages(conversation, n);
`;

interface BotRow { bot_id: string; account_id: string; name: string; client_id: string; agent_id: string; created_at: number; removed: number }
interface ChatRow { chat_id: string; bot_id: string; dingtalk_id: string; kind: ChatKind; title: string; epoch: number; created_at: number }
interface ContextRow { conversation: string; chat_id: string; agent_id: string; group_id: string; epoch: number; created_at: number }
interface MessageRow { n: number; bot_id: string; message_id: string; conversation: string; sender: string; text: string; received_at: number; status: MessageStatus; reason: string | null; run_id: string | null; model: string | null; ended_at: number | null }

const toBot = (row: BotRow): BotRecord => ({ botId: row.bot_id, accountId: row.account_id, name: row.name, clientId: row.client_id, agentId: row.agent_id, createdAt: row.created_at, removed: row.removed === 1 });
const toChat = (row: ChatRow): ChatRecord => ({ chatId: row.chat_id, botId: row.bot_id, dingtalkId: row.dingtalk_id, kind: row.kind, title: row.title, epoch: row.epoch, createdAt: row.created_at });
const toContext = (row: ContextRow): ContextRecord => ({ conversation: row.conversation, chatId: row.chat_id, agentId: row.agent_id, groupId: row.group_id, epoch: row.epoch, createdAt: row.created_at });
const toMessage = (row: MessageRow): MessageRecord => ({ n: row.n, botId: row.bot_id, messageId: row.message_id, conversation: row.conversation, sender: row.sender, text: row.text, receivedAt: row.received_at, status: row.status, reason: row.reason, runId: row.run_id, model: row.model, endedAt: row.ended_at });

/** 26 URL-safe characters (156 bits): the shape a group id of this engine has, so the group conversation and notebook take it as it is. */
const digestId = (...parts: Array<string | number>): string => createHash("sha256").update(JSON.stringify(["dingtalk-bot", ...parts])).digest("base64url").slice(0, 26);

export class DingTalkBotStore {
  readonly #db: Database;
  private constructor(db: Database) { this.#db = db; db.exec("PRAGMA busy_timeout=5000"); configureSqliteJournalMode(db); db.exec(SCHEMA); }

  static open(file: string): DingTalkBotStore {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const db = new Database(file, { create: true });
    try { chmodSync(file, 0o600); } catch { /* best effort */ }
    return new DingTalkBotStore(db);
  }
  close(): void { this.#db.close(); }

  bots(accountId?: string): BotRecord[] {
    const rows = accountId === undefined ? this.#db.query("SELECT * FROM bots WHERE removed=0 ORDER BY name").all()
      : this.#db.query("SELECT * FROM bots WHERE removed=0 AND account_id=? ORDER BY name").all(accountId);
    return (rows as BotRow[]).map(toBot);
  }
  /** Also a removed robot: its chats stay readable. */
  bot(botId: string): BotRecord | null {
    const row = this.#db.query("SELECT * FROM bots WHERE bot_id=?").get(botId) as BotRow | null;
    return row === null ? null : toBot(row);
  }
  putBot(bot: Omit<BotRecord, "removed">): void {
    this.#db.query("INSERT INTO bots(bot_id, account_id, name, client_id, agent_id, created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(bot_id) DO UPDATE SET name=excluded.name, client_id=excluded.client_id, agent_id=excluded.agent_id, removed=0")
      .run(bot.botId, bot.accountId, bot.name, bot.clientId, bot.agentId, bot.createdAt);
  }
  setAgent(botId: string, agentId: string): void { this.#db.query("UPDATE bots SET agent_id=? WHERE bot_id=?").run(agentId, botId); }
  removeBot(botId: string): void { this.#db.query("UPDATE bots SET removed=1 WHERE bot_id=?").run(botId); }

  /** The chat a message came from, with its newest title. */
  touchChat(input: { botId: string; dingtalkId: string; kind: ChatKind; title: string; at: number }): ChatRecord {
    this.#db.query("INSERT INTO chats(chat_id, bot_id, dingtalk_id, kind, title, created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(bot_id, dingtalk_id) DO UPDATE SET title=excluded.title WHERE excluded.title<>''")
      .run(digestId(input.botId, input.dingtalkId), input.botId, input.dingtalkId, input.kind, input.title, input.at);
    return toChat(this.#db.query("SELECT * FROM chats WHERE bot_id=? AND dingtalk_id=?").get(input.botId, input.dingtalkId) as ChatRow);
  }
  chat(chatId: string): ChatRecord | null {
    const row = this.#db.query("SELECT * FROM chats WHERE chat_id=?").get(chatId) as ChatRow | null;
    return row === null ? null : toChat(row);
  }
  chats(botId: string): ChatRecord[] { return (this.#db.query("SELECT * FROM chats WHERE bot_id=? ORDER BY created_at").all(botId) as ChatRow[]).map(toChat); }
  bumpEpoch(chatId: string): void { this.#db.query("UPDATE chats SET epoch=epoch+1 WHERE chat_id=?").run(chatId); }

  /** The conversation this Agent answers the chat in now, created the first time. */
  contextOf(chat: ChatRecord, accountId: string, agentId: string, at: number): ContextRecord {
    const groupId = digestId(chat.chatId, chat.epoch);
    const conversation = `group.${groupId}.${createHash("sha256").update(`${accountId}/${agentId}`).digest("hex").slice(0, 8)}`;
    this.#db.query("INSERT OR IGNORE INTO contexts(conversation, chat_id, agent_id, group_id, epoch, created_at) VALUES(?,?,?,?,?,?)").run(conversation, chat.chatId, agentId, groupId, chat.epoch, at);
    return this.context(conversation)!;
  }
  context(conversation: string): ContextRecord | null {
    const row = this.#db.query("SELECT * FROM contexts WHERE conversation=?").get(conversation) as ContextRow | null;
    return row === null ? null : toContext(row);
  }
  contexts(chatId: string): ContextRecord[] { return (this.#db.query("SELECT * FROM contexts WHERE chat_id=? ORDER BY created_at DESC, epoch DESC").all(chatId) as ContextRow[]).map(toContext); }

  /** Null when DingTalk delivered the same message before. */
  addMessage(input: { botId: string; messageId: string; conversation: string; sender: string; text: string; receivedAt: number }): MessageRecord | null {
    const row = this.#db.query("INSERT INTO messages(bot_id, message_id, conversation, sender, text, received_at, status) VALUES(?,?,?,?,?,?,'queued') ON CONFLICT(bot_id, message_id) DO NOTHING RETURNING *")
      .get(input.botId, input.messageId, input.conversation, input.sender, input.text, input.receivedAt) as MessageRow | null;
    if (row === null) return null;
    this.#db.query("DELETE FROM messages WHERE conversation=? AND n<=(SELECT n FROM messages WHERE conversation=? ORDER BY n DESC LIMIT 1 OFFSET ?)").run(input.conversation, input.conversation, MESSAGES_KEPT);
    return toMessage(row);
  }
  updateMessage(n: number, patch: { status: MessageStatus; reason?: string | null; runId?: string; model?: string | null; conversation?: string; endedAt?: number }): void {
    this.#db.query("UPDATE messages SET status=?, reason=?, run_id=COALESCE(?,run_id), model=COALESCE(?,model), conversation=COALESCE(?,conversation), ended_at=? WHERE n=?")
      .run(patch.status, patch.reason ?? null, patch.runId ?? null, patch.model ?? null, patch.conversation ?? null, patch.endedAt ?? null, n);
  }
  messages(conversation: string, limit: number): MessageRecord[] {
    return (this.#db.query("SELECT * FROM messages WHERE conversation=? ORDER BY n DESC LIMIT ?").all(conversation, limit) as MessageRow[]).map(toMessage).reverse();
  }
  messageStats(conversation: string): { count: number; lastAt: number | null; last: MessageRecord | null } {
    const { count } = this.#db.query("SELECT COUNT(*) AS count FROM messages WHERE conversation=?").get(conversation) as { count: number };
    const last = this.messages(conversation, 1)[0] ?? null;
    return { count, lastAt: last?.receivedAt ?? null, last };
  }
  /** What the last process of the engine left unfinished; the reply address of those messages is gone with it. */
  interrupt(at: number): number {
    return this.#db.query("UPDATE messages SET status='failed', reason='engine_restarted', ended_at=? WHERE status IN ('queued','running')").run(at).changes;
  }
}

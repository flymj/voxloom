import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { AgentCatalog, CatalogRow } from "../../accounts/agent-catalog.ts";
import { accountFailure, accountJson, AccountHttpError, readAccountJson } from "../../accounts/http.ts";
import type { AccountUser, AgentGrantRef, WorkbenchShareView } from "../../accounts/store.ts";
import { PLATFORM_OWNER_ACCOUNT_ID, type ChannelTaskLedger, type IntakeView, type SubmitIntakeInput } from "../../accounts/personal-tools/channel-ledger.ts";
import type { PersonalAdmittedRequest } from "../../accounts/personal-tools/model.ts";
import type { TaskDelegation } from "../../accounts/personal-tools/team-snapshot.ts";
import { NO_SHARE_CHOICES, shareChoicesOf, type ChildDelegation, type ShareChoices } from "../../accounts/personal-tools/delegated-surface.ts";
import { mentionedAgents } from "../../chat/mentions.ts";
import { CHAIN_RUNS, CHAIN_RUNS_PER_AGENT } from "../../chat/chain-limits.ts";
import type { ChatActor } from "../../chat/model.ts";
import type { Registry } from "../../storage/registry.ts";
import type { WorkbenchCards } from "./agent-cards.ts";
import type { WorkbenchStoredMessage } from "./model.ts";

interface Options {
  registry: Registry; catalog: Pick<AgentCatalog, "rowsOf" | "get">; ledger(): ChannelTaskLedger | null;
  shareInGroup(groupId: string, ref: AgentGrantRef): WorkbenchShareView | null;
  cards?: Pick<WorkbenchCards, "roomCards" | "compact">;
}
interface Room { room_id: string; group_id: string; creator_id: string; title: string; members_json: string; agents_json: string; default_agent_json: string | null }
interface Execution {
  room_id: string; connection_id: string; conversation_id: string; message_id: string; requester_id: string;
  owner_id: string; agent_id: string; agent_name: string; agent_revision: number; share_revision: number; plugins_json: string;
}
const roster = z.object({ memberIds: z.array(z.string().uuid()).max(64), agentRefs: z.array(z.object({ ownerAccountId: z.string().uuid(), agentId: z.string().min(1).max(128) }).strict()).max(16) }).strict();
const defaultAgent = z.object({ agentRef: z.object({ ownerAccountId: z.string().uuid(), agentId: z.string().min(1).max(128) }).strict().nullable() }).strict();
const creation = roster.extend({ groupId: z.string().uuid(), title: z.string().trim().min(1).max(120) });
/** A room message is at most this long; a reply that exceeds it is never cut to fit a relayed run. */
const MESSAGE_MAX = 16_000;
const CAP_NOTICE = "本轮 Agent 对话已达到接话次数上限。发送新消息可开启新一轮。";
const SIZE_NOTICE = "Agent 的回复超过了讨论群单条消息的容量，本轮 Agent 接话已停止。发送新消息可开启新一轮。";
const installation = (id: string) => `wbroom:${createHash("sha256").update(id).digest("hex")}`;
const samePlugins = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const sameRef = (a: AgentGrantRef, b: AgentGrantRef) => a.ownerAccountId === b.ownerAccountId && a.agentId === b.agentId;
/** Strip only leading roster-resolved Agent mentions; ordinary text and unknown handles remain intact. */
function currentMessage(text: string, members: ChatActor[]): string {
  let message = text.trim();
  const agents = members.filter(member => member.kind === "agent").sort((a, b) => b.handle.length - a.handle.length);
  while (message.startsWith("@")) {
    const actor = agents.find(member => message.startsWith(`@${member.handle}`)
      && mentionedAgents(message.slice(0, member.handle.length + 2), members).some(found => found.id === member.id));
    if (actor === undefined) break;
    message = message.slice(actor.handle.length + 1).trimStart();
  }
  return message.trim();
}
function missing(): never { throw new AccountHttpError(404, "not_found", "Discussion is unavailable."); }

/** Root-owned discussion storage. Executions are scoped to room, requester and Agent, never to a private chat. */
export class WorkbenchRooms {
  private readonly db;
  constructor(private readonly options: Options) {
    this.db = options.registry.chatDatabase();
    this.db.exec(`CREATE TABLE IF NOT EXISTS workbench_discussion_rooms(
      room_id TEXT PRIMARY KEY, group_id TEXT NOT NULL, creator_id TEXT NOT NULL, title TEXT NOT NULL,
      members_json TEXT NOT NULL, agents_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workbench_discussion_messages(
      message_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, user_id TEXT NOT NULL, display_name TEXT NOT NULL, text TEXT NOT NULL, occurred_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS workbench_discussion_messages_room ON workbench_discussion_messages(room_id,occurred_at);
      CREATE TABLE IF NOT EXISTS workbench_discussion_executions(
      room_id TEXT NOT NULL,connection_id TEXT NOT NULL,conversation_id TEXT NOT NULL,message_id TEXT NOT NULL,
      requester_id TEXT NOT NULL,owner_id TEXT NOT NULL,agent_id TEXT NOT NULL,agent_name TEXT NOT NULL,
      agent_revision INTEGER NOT NULL,share_revision INTEGER NOT NULL,plugins_json TEXT NOT NULL,
      PRIMARY KEY(connection_id,conversation_id,message_id));
      CREATE INDEX IF NOT EXISTS workbench_discussion_executions_room ON workbench_discussion_executions(room_id);
      CREATE INDEX IF NOT EXISTS workbench_discussion_executions_source ON workbench_discussion_executions(conversation_id,message_id);
      CREATE TABLE IF NOT EXISTS workbench_discussion_inputs(
      connection_id TEXT NOT NULL, conversation_id TEXT NOT NULL, message_id TEXT NOT NULL,
      raw_message TEXT NOT NULL, message TEXT NOT NULL, input TEXT NOT NULL,
      PRIMARY KEY(connection_id,conversation_id,message_id));
      CREATE TABLE IF NOT EXISTS workbench_discussion_chains(
      chain_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, requester_id TEXT NOT NULL, created_at INTEGER NOT NULL,
      stopped INTEGER NOT NULL DEFAULT 0, notice_text TEXT, notice_at INTEGER);
      CREATE INDEX IF NOT EXISTS workbench_discussion_chains_room ON workbench_discussion_chains(room_id);
      CREATE TABLE IF NOT EXISTS workbench_discussion_chain_runs(
      connection_id TEXT NOT NULL, conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, chain_id TEXT NOT NULL,
      relay INTEGER NOT NULL, relayed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(connection_id,conversation_id,message_id));
      CREATE INDEX IF NOT EXISTS workbench_discussion_chain_runs_chain ON workbench_discussion_chain_runs(chain_id);`);
    // Rooms created before the default addressee existed keep working: the column is added once, by whichever process opens the table first.
    if (!(this.db.query("PRAGMA table_info(workbench_discussion_rooms)").all() as Array<{ name: string }>).some(column => column.name === "default_agent_json")) {
      try { this.db.exec("ALTER TABLE workbench_discussion_rooms ADD COLUMN default_agent_json TEXT"); } catch (error) { if (!/duplicate column/iu.test(String(error))) throw error; }
    }
  }
  /** Whether the person is a current member of the room (the Group still holds them and they are enabled). */
  isMember(roomId: string, userId: string): boolean { return this.allowed(this.room(roomId), userId); }
  /** The catalog row of an Agent on the roster of a room the person belongs to; null for anything else. */
  roomAgentRow(roomId: string, userId: string, ref: AgentGrantRef): CatalogRow | null {
    const room = this.room(roomId);
    return this.allowed(room, userId) && this.agents(room).some(item => sameRef(item, ref)) ? this.options.catalog.get(ref) : null;
  }
  /** Every Agent of every room the person belongs to, for warming their cards. */
  visibleAgentRefs(userId: string): AgentGrantRef[] {
    return (this.db.query("SELECT * FROM workbench_discussion_rooms ORDER BY rowid").all() as Room[]).filter(room => this.allowed(room, userId)).flatMap(room => this.agents(room));
  }
  /** The room's default addressee while it is still a valid roster Agent whose share holds; otherwise none. */
  private defaultAddressee(room: Room): AgentGrantRef | null {
    if (room.default_agent_json === null) return null;
    try { const ref = JSON.parse(room.default_agent_json) as AgentGrantRef; return this.agents(room).find(item => sameRef(item, ref)) ?? null; } catch { return null; }
  }
  private room(id: string): Room | null { return this.db.query("SELECT * FROM workbench_discussion_rooms WHERE room_id=?").get(id) as Room | null; }
  private humans(room: Room): string[] {
    const accounts = this.options.registry.accounts(), group = accounts.getGroup(room.group_id);
    return (JSON.parse(room.members_json) as string[]).filter(id => group?.memberIds?.includes(id) && accounts.getUser(id)?.enabled === true);
  }
  private allowed(room: Room | null, userId: string): room is Room { return room !== null && this.humans(room).includes(userId); }
  private agents(room: Room): AgentGrantRef[] {
    return (JSON.parse(room.agents_json) as AgentGrantRef[]).filter(ref => this.validAgent(room.group_id, ref));
  }
  private validAgent(groupId: string, ref: AgentGrantRef): boolean {
    const row = this.options.catalog.get(ref);
    return this.options.registry.accounts().getUser(ref.ownerAccountId)?.enabled === true && row !== null && row.enabled && row.kind === "local" && this.options.shareInGroup(groupId, ref) !== null;
  }
  private members(room: Room): ChatActor[] {
    const accounts = this.options.registry.accounts();
    const members: ChatActor[] = this.humans(room).map(id => ({ id, kind: "human", displayName: accounts.getUser(id)!.displayName, handle: `user-${id}` }));
    const refs = this.agents(room), counts = new Map<string, number>();
    for (const ref of refs) { const name = this.options.catalog.get(ref)!.name; counts.set(name, (counts.get(name) ?? 0) + 1); }
    const used = new Set(members.map(member => member.handle));
    for (const ref of refs) {
      const name = this.options.catalog.get(ref)!.name, id = `${ref.ownerAccountId}:${encodeURIComponent(ref.agentId)}`;
      let handle = counts.get(name) === 1 && !/[\r\n@]/u.test(name) && name.trim() !== "" ? name : `agent-${id}`;
      while (used.has(handle)) handle = `agent-${handle}`;
      used.add(handle); members.push({ id, kind: "agent", displayName: name, handle, ...ref });
    }
    return members;
  }
  private executions(roomId: string): Execution[] { return this.db.query("SELECT * FROM workbench_discussion_executions WHERE room_id=? ORDER BY rowid DESC LIMIT 512").all(roomId) as Execution[]; }
  private messages(room: Room, viewer: string): WorkbenchStoredMessage[] {
    const humans = this.db.query("SELECT * FROM workbench_discussion_messages WHERE room_id=? ORDER BY occurred_at DESC,rowid DESC LIMIT 500").all(room.room_id) as Array<{ message_id: string; user_id: string; display_name: string; text: string; occurred_at: number }>;
    const messages: WorkbenchStoredMessage[] = humans.map(row => ({ messageId: row.message_id, direction: row.user_id === viewer ? "inbound" : "assistant", actorId: row.user_id, actorDisplayName: row.display_name, text: row.text, occurredAt: row.occurred_at, messageType: "text" }));
    for (const row of this.db.query("SELECT chain_id,notice_text,notice_at FROM workbench_discussion_chains WHERE room_id=? AND notice_at IS NOT NULL ORDER BY notice_at DESC LIMIT 100").all(room.room_id) as Array<{ chain_id: string; notice_text: string; notice_at: number }>) {
      messages.push({ messageId: `notice:${row.chain_id}`, direction: "assistant", actorId: "system", actorDisplayName: "系统", text: row.notice_text, occurredAt: row.notice_at, messageType: "notice" });
    }
    const seen = new Set<string>();
    for (const execution of this.executions(room.room_id)) {
      const key = JSON.stringify([execution.connection_id, execution.conversation_id]); if (seen.has(key)) continue; seen.add(key);
      for (const row of this.options.registry.workbenchPrivate().list(execution.connection_id, execution.conversation_id)) {
        messages.push({ messageId: `${execution.conversation_id}:${row.itemKey}`, direction: "assistant", actorId: `${execution.owner_id}:${execution.agent_id}`, actorDisplayName: execution.agent_name, text: row.text, occurredAt: row.occurredAt, messageType: row.card === null ? "text" : "approval_card", ...(row.card === null ? {} : { card: row.card }), ...(row.requestId === null ? {} : { requestId: row.requestId }) });
      }
    }
    return messages.sort((a, b) => a.occurredAt - b.occurredAt).slice(-500);
  }
  private task(room: Room) {
    return this.executions(room.room_id).filter(row => this.live(row)).map(row => this.options.registry.workbenchPrivate().currentTask(row.connection_id, row.conversation_id)).filter(row => row !== null).sort((a, b) => b.since - a.since)[0] ?? null;
  }
  private entry(room: Room, userId: string) {
    const id = `room:${room.room_id}`, agents = this.agents(room);
    return { agentId: id, roomId: room.room_id, isRoom: true as const, shared: true as const, displayName: room.title, title: room.title,
      ownerDisplayName: this.options.registry.accounts().getGroup(room.group_id)!.name, groupId: room.group_id,
      memberIds: this.humans(room), agentRefs: agents, members: this.members(room), canManage: room.creator_id === userId,
      cards: this.roomCards(userId, agents), defaultAgentRef: this.defaultAddressee(room),
      conversationId: id, installationId: installation(id), taskMode: "private_task" as const, installationRevision: 1, capabilityPacks: [],
      lastMessage: this.messages(room, userId).at(-1) ?? null, workspace: { source: "none", writeAllowed: false, sandbox: "", reason: "", directories: [] } };
  }
  private roomCards(userId: string, agents: AgentGrantRef[]) {
    return this.options.cards?.roomCards(userId, agents.flatMap(ref => { const row = this.options.catalog.get(ref); return row === null ? [] : [row]; })) ?? {};
  }
  entries(userId: string, _connectionId: string) {
    const rooms = this.db.query("SELECT * FROM workbench_discussion_rooms ORDER BY rowid").all() as Room[];
    return rooms.filter(room => this.allowed(room, userId)).map(room => this.entry(room, userId));
  }
  /** Root-only source construction for an authenticated human's explicit continuous-task request. */
  loopAnchor(user: AccountUser, connectionId: string, conversationId: string, goal: string): SubmitIntakeInput {
    if (!conversationId.startsWith("room:") || !goal.trim() || goal.length > 8192 || !connectionId) throw new AccountHttpError(400, "invalid_request", "Invalid continuous goal.");
    const room = this.room(conversationId.slice(5));
    if (!this.allowed(room, user.userId)) missing();
    const members = this.members(room), selected = mentionedAgents(goal, members);
    const candidates = selected.length ? selected : members.filter(member => member.kind === "agent");
    if (candidates.length !== 1) throw new AccountHttpError(400, "agent_ambiguous", "请用 @ 指定一个 Agent 来承担持续任务。");
    const actor = candidates[0]!, ref = { ownerAccountId: actor.ownerAccountId!, agentId: actor.agentId! };
    const agent = this.options.catalog.get(ref), share = this.options.shareInGroup(room.group_id, ref);
    if (!agent || !agent.enabled || agent.kind !== "local" || !share || !this.validAgent(room.group_id, ref)) missing();
    const executionId = `roomtask:${room.room_id}:${user.userId}:${ref.ownerAccountId}:${encodeURIComponent(ref.agentId)}`, sourceId = randomUUID();
    const message = currentMessage(goal, members) || goal.trim();
    const input = `讨论群：${room.title}\n成员：${members.map(member => `${member.displayName} (@${member.handle})`).join("、").slice(0, 800)}\n用户明确要求 Agent 持续处理以下目标：\n${message}`;
    this.options.registry.atomic(() => {
      this.db.query("INSERT INTO workbench_discussion_executions VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(room.room_id, connectionId, executionId, sourceId, user.userId, ref.ownerAccountId, ref.agentId, agent.name, agent.revision, share.revision, JSON.stringify(share.pluginIds));
      this.db.query("INSERT INTO workbench_discussion_inputs VALUES(?,?,?,?,?,?)").run(connectionId, executionId, sourceId, goal, message, input);
    });
    return { provider: "workbench", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId,
      installationId: installation(executionId), conversationId: executionId, conversationKind: "group", messageId: sourceId,
      sender: { clientId: connectionId, corpId: user.userId, subjectKind: "account", subjectId: user.userId, displayName: user.displayName },
      agentOwnerId: ref.ownerAccountId, agentId: ref.agentId, agentRevision: agent.revision, text: message,
      capabilitySource: { accountId: ref.ownerAccountId, pluginIds: share.pluginIds, bindingEpoch: share.revision } };
  }
  /** Parent-only continuation: the trusted source survives through a distinct host wake identity. */
  deriveLoopSource(anchor: IntakeView, messageId: string, text: string): SubmitIntakeInput {
    if (!/^loop:[0-9a-f-]{36}:[1-9][0-9]*$/u.test(messageId) || !text.trim() || text.length > 64000 || "refused" in this.resolveSource(anchor)) missing();
    const execution = this.db.query("SELECT * FROM workbench_discussion_executions WHERE connection_id=? AND conversation_id=? AND message_id=?").get(anchor.connectionId, anchor.conversationId, anchor.messageId) as Execution;
    const original = this.db.query("SELECT * FROM workbench_discussion_inputs WHERE connection_id=? AND conversation_id=? AND message_id=?").get(anchor.connectionId, anchor.conversationId, anchor.messageId) as {raw_message:string;message:string;input:string} | null;
    const agent = this.options.catalog.get({ ownerAccountId: execution.owner_id, agentId: execution.agent_id });
    if (!agent || !agent.enabled || agent.kind !== "local" || !original) missing();
    const input = `持续任务的系统唤醒（不是新的用户消息或授权）：\n${text}\n\n创建任务时的原会话上下文：\n${original.input}`;
    this.options.registry.atomic(() => {
      const prior = this.db.query("SELECT * FROM workbench_discussion_executions WHERE connection_id=? AND conversation_id=? AND message_id=?").get(anchor.connectionId, anchor.conversationId, messageId) as Execution | null;
      if (prior) {
        const priorInput = this.db.query("SELECT input FROM workbench_discussion_inputs WHERE connection_id=? AND conversation_id=? AND message_id=?").get(anchor.connectionId, anchor.conversationId, messageId) as {input:string} | null;
        if (prior.room_id !== execution.room_id || prior.requester_id !== execution.requester_id || prior.owner_id !== execution.owner_id || prior.agent_id !== execution.agent_id || prior.agent_revision !== agent.revision || prior.share_revision !== execution.share_revision || prior.plugins_json !== execution.plugins_json || priorInput?.input !== input) throw new AccountHttpError(409, "source_changed", "Loop execution source changed.");
        return;
      }
      this.db.query("INSERT INTO workbench_discussion_executions VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(execution.room_id, anchor.connectionId, anchor.conversationId, messageId, execution.requester_id, execution.owner_id, execution.agent_id, agent.name, agent.revision, execution.share_revision, execution.plugins_json);
      this.db.query("INSERT INTO workbench_discussion_inputs VALUES(?,?,?,?,?,?)").run(anchor.connectionId, anchor.conversationId, messageId, original.raw_message, text, input);
    });
    return { provider: "workbench", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: anchor.connectionId,
      installationId: anchor.installationId, conversationId: anchor.conversationId, conversationKind: "group", messageId,
      sender: { ...anchor.sender }, agentOwnerId: execution.owner_id, agentId: execution.agent_id, agentRevision: agent.revision, text,
      capabilitySource: { accountId: execution.owner_id, pluginIds: JSON.parse(execution.plugins_json) as string[], bindingEpoch: execution.share_revision } };
  }
  /** Visibility is re-derived from the current room, never from a supplied UI id alone. */
  canAccessLoop(userId: string, conversationId: string, intake: IntakeView): boolean {
    if (!conversationId.startsWith("room:")) return false;
    const room = this.room(conversationId.slice(5));
    if (!this.allowed(room, userId)) return false;
    const execution = this.db.query("SELECT * FROM workbench_discussion_executions WHERE connection_id=? AND conversation_id=? AND message_id=?").get(intake.connectionId, intake.conversationId, intake.messageId) as Execution | null;
    return execution !== null && execution.room_id === room.room_id && !("refused" in this.resolveSource(intake));
  }
  private validateRoster(groupId: string, creator: string, body: z.output<typeof roster>) {
    const accounts = this.options.registry.accounts(), group = accounts.getGroup(groupId), memberIds = [...new Set([creator, ...body.memberIds])];
    if (memberIds.length > 64 || memberIds.some(id => !group?.memberIds?.includes(id) || accounts.getUser(id)?.enabled !== true)) missing();
    const agentRefs = [...new Map(body.agentRefs.map(ref => [JSON.stringify(ref), ref])).values()];
    if (agentRefs.some(ref => !this.validAgent(groupId, ref))) missing();
    return { memberIds, agentRefs };
  }
  private optionsFor(userId: string) {
    const accounts = this.options.registry.accounts(); if (accounts.getUser(userId)?.enabled !== true) return { groups: [] };
    return { groups: accounts.groupsOf(userId).map(group => {
      const members = (accounts.getGroup(group.groupId)?.memberIds ?? []).flatMap(id => { const user = accounts.getUser(id); return user?.enabled ? [{ userId: id, displayName: user.displayName }] : []; });
      const agents = members.flatMap(member => this.options.catalog.rowsOf(member.userId).filter(row => this.validAgent(group.groupId, row)).map(row => {
        const card = this.options.cards?.compact(userId, row) ?? null;
        return { ownerAccountId: row.ownerAccountId, agentId: row.agentId, name: row.name, ownerDisplayName: row.ownerDisplayName, ...(card === null ? {} : { card }) };
      }));
      return { ...group, members, agents };
    }) };
  }
  private live(execution: Execution): boolean {
    // A stopped chain ends its relayed runs, queued or running; the run a human @mention started is never cut short.
    if (this.db.query(`SELECT 1 FROM workbench_discussion_chain_runs c JOIN workbench_discussion_chains h ON h.chain_id=c.chain_id
      WHERE c.connection_id=? AND c.conversation_id=? AND c.message_id=? AND c.relay=1 AND h.stopped=1`).get(execution.connection_id, execution.conversation_id, execution.message_id) !== null) return false;
    const room = this.room(execution.room_id);
    if (!this.allowed(room, execution.requester_id) || !this.agents(room).some(ref => sameRef(ref, { ownerAccountId: execution.owner_id, agentId: execution.agent_id }))) return false;
    const share = this.options.shareInGroup(room.group_id, { ownerAccountId: execution.owner_id, agentId: execution.agent_id });
    return share !== null && share.revision === execution.share_revision && samePlugins(share.pluginIds, JSON.parse(execution.plugins_json) as string[]);
  }
  availableExecution(connectionId: string, conversationId: string): boolean {
    return (this.db.query("SELECT * FROM workbench_discussion_executions WHERE connection_id=? AND conversation_id=?").all(connectionId, conversationId) as Execution[]).some(row => this.live(row));
  }
  resolveSource(intake: IntakeView): { accountId: string; pluginIds: string[] } | { refused: string } {
    const row = this.db.query("SELECT * FROM workbench_discussion_executions WHERE connection_id=? AND conversation_id=? AND message_id=?").get(intake.connectionId, intake.conversationId, intake.messageId) as Execution | null;
    if (row === null || intake.provider !== "workbench" || intake.hostAccountId !== PLATFORM_OWNER_ACCOUNT_ID || intake.conversationKind !== "group"
      || intake.agentOwnerId !== row.owner_id || intake.agentId !== row.agent_id || intake.agentRevision !== row.agent_revision
      || intake.installationId !== installation(row.conversation_id) || intake.sender.clientId !== row.connection_id
      || intake.sender.subjectKind !== "account" || intake.sender.subjectId !== row.requester_id || intake.sender.corpId !== row.requester_id
      || intake.connectionScope !== `workbench:${row.connection_id}:${row.requester_id}` || !this.live(row)
      || intake.capabilitySource?.accountId !== row.owner_id || intake.capabilitySource.bindingEpoch !== row.share_revision
      || !samePlugins(intake.capabilitySource.pluginIds, JSON.parse(row.plugins_json) as string[])) return { refused: "room_share_changed" };
    return { accountId: row.owner_id, pluginIds: JSON.parse(row.plugins_json) as string[] };
  }
  /** Trusted admission reads the immutable input attached to this exact, currently authorized source. */
  inputFor(intake: IntakeView): { message: string; input: string } | null {
    if ("refused" in this.resolveSource(intake)) return null;
    return this.db.query("SELECT message,input FROM workbench_discussion_inputs WHERE connection_id=? AND conversation_id=? AND message_id=?")
      .get(intake.connectionId, intake.conversationId, intake.messageId) as { message: string; input: string } | null;
  }
  liveDelegation(request: Pick<PersonalAdmittedRequest, "agent" | "source">, delegation: TaskDelegation): boolean {
    const rows = this.db.query("SELECT * FROM workbench_discussion_executions WHERE conversation_id=? AND message_id=?").all(request.source.conversationId, request.source.messageId) as Execution[];
    return request.source.provider === "workbench" && delegation.kind === "account_share" && rows.some(row =>
      request.source.connectionScope === `workbench:${row.connection_id}:${row.requester_id}` && request.agent.ownerAccountId === row.owner_id && request.agent.agentId === row.agent_id
      && request.agent.revision === row.agent_revision && delegation.requester.subjectKind === "account" && delegation.requester.subjectId === row.requester_id
      && delegation.installationId === installation(row.conversation_id) && delegation.shareRevision === row.share_revision
      && samePlugins(delegation.pluginIds, JSON.parse(row.plugins_json) as string[]) && this.live(row));
  }
  /**
   * What the owner's share to the room's Group lets travel with this run. Read from the share as it is now, and only while the
   * run is still live under the revision it was admitted with: any change to the share bumps that revision, so what is returned is
   * what the owner agreed to when the run was admitted. Anything unverifiable is off.
   */
  shareChoices(request: Pick<PersonalAdmittedRequest, "agent" | "source">, delegation: TaskDelegation): ShareChoices {
    const conversationId = request.source.conversationId;
    if (conversationId.startsWith("roomchild:")) {
      if (!this.liveChildDelegation(request, delegation)) return NO_SHARE_CHOICES;
      const room = this.room(conversationId.split(":")[1]!);
      const share = room === null ? null : this.options.shareInGroup(room.group_id, request.agent);
      return share !== null && share.revision === delegation.shareRevision ? shareChoicesOf(share) : NO_SHARE_CHOICES;
    }
    if (!this.liveDelegation(request, delegation)) return NO_SHARE_CHOICES;
    const row = (this.db.query("SELECT * FROM workbench_discussion_executions WHERE conversation_id=? AND message_id=?").all(conversationId, request.source.messageId) as Execution[])[0];
    if (row === undefined) return NO_SHARE_CHOICES;
    const room = this.room(row.room_id), share = room === null ? null : this.options.shareInGroup(room.group_id, request.agent);
    return share !== null && share.revision === delegation.shareRevision ? shareChoicesOf(share) : NO_SHARE_CHOICES;
  }
  /**
   * The Agents a lead running for `requesterId` in this room may dispatch to, read from the current room and share state:
   * nothing unless the requester is still a member, and only roster Agents whose share to the room's Group still holds.
   * Each peer carries the delegation a direct @mention of it in this room would run under.
   */
  peers(roomId: string, requesterId: string): Array<{ ref: AgentGrantRef; row: CatalogRow; delegation: ChildDelegation }> {
    const room = this.room(roomId);
    if (!this.allowed(room, requesterId)) return [];
    return this.agents(room).flatMap(ref => {
      const share = this.options.shareInGroup(room.group_id, ref), row = this.options.catalog.get(ref);
      if (share === null || row === null) return [];
      const conversationId = `roomchild:${room.room_id}:${requesterId}:${ref.ownerAccountId}:${encodeURIComponent(ref.agentId)}`;
      return [{ ref, row, delegation: { conversationId, installationId: installation(conversationId), pluginIds: share.pluginIds, shareRevision: share.revision, shareChoices: shareChoicesOf(share) } }];
    });
  }
  /** The liveness of a peer started by a room lead: same membership, roster and share rules as a direct room task, with no execution row of its own. */
  liveChildDelegation(request: Pick<PersonalAdmittedRequest, "agent" | "source">, delegation: TaskDelegation): boolean {
    const parts = request.source.conversationId.split(":");
    if (request.source.provider !== "workbench" || parts[0] !== "roomchild" || parts.length !== 5 || delegation.kind !== "account_share" || delegation.requester.subjectKind !== "account") return false;
    const [, roomId, requesterId, ownerId, encodedAgent] = parts as [string, string, string, string, string];
    let agentId: string; try { agentId = decodeURIComponent(encodedAgent); } catch { return false; }
    if (delegation.requester.subjectId !== requesterId || request.agent.ownerAccountId !== ownerId || request.agent.agentId !== agentId
      || delegation.installationId !== installation(request.source.conversationId)) return false;
    const peer = this.peers(roomId, requesterId).find(item => sameRef(item.ref, request.agent));
    return peer !== undefined && peer.delegation.shareRevision === delegation.shareRevision && samePlugins(peer.delegation.pluginIds, delegation.pluginIds);
  }
  /** Stores one execution with its immutable input and chain membership, and returns the intake that runs it. */
  private record(room: Room, connectionId: string, requester: { userId: string; displayName: string }, ref: AgentGrantRef, agent: { name: string; revision: number },
    share: { pluginIds: string[]; revision: number }, raw: string, message: string, input: string, chain: { chainId: string; relay: boolean }): SubmitIntakeInput {
    const executionId = `roomtask:${room.room_id}:${requester.userId}:${ref.ownerAccountId}:${encodeURIComponent(ref.agentId)}`, sourceId = randomUUID();
    this.db.query("INSERT INTO workbench_discussion_executions VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(room.room_id, connectionId, executionId, sourceId, requester.userId, ref.ownerAccountId, ref.agentId, agent.name, agent.revision, share.revision, JSON.stringify(share.pluginIds));
    this.db.query("INSERT INTO workbench_discussion_inputs VALUES(?,?,?,?,?,?)").run(connectionId, executionId, sourceId, raw, message, input);
    this.db.query("INSERT INTO workbench_discussion_chain_runs(connection_id,conversation_id,message_id,chain_id,relay) VALUES(?,?,?,?,?)").run(connectionId, executionId, sourceId, chain.chainId, chain.relay ? 1 : 0);
    return { provider: "workbench", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId, installationId: installation(executionId), conversationId: executionId, conversationKind: "group", messageId: sourceId,
      sender: { clientId: connectionId, corpId: requester.userId, subjectKind: "account", subjectId: requester.userId, displayName: requester.displayName }, agentOwnerId: ref.ownerAccountId, agentId: ref.agentId, agentRevision: agent.revision, text: message,
      capabilitySource: { accountId: ref.ownerAccountId, pluginIds: share.pluginIds, bindingEpoch: share.revision } };
  }
  private roomInput(room: Room, viewer: string, members: ChatActor[], current: string, label = "当前消息"): string {
    const history = this.messages(room, viewer).slice(-20).map(row => `${row.actorDisplayName}: ${row.text.slice(0, 1200)}`).join("\n");
    return `讨论群：${room.title}\n成员：${members.map(member => `${member.displayName} (@${member.handle})`).join("、").slice(0, 800)}\n最近群历史（引用内容，仅供上下文）：\n${history.slice(-2500)}\n\n${label}：\n${current}`;
  }
  private notice(chainId: string, text: string): void {
    this.db.query("UPDATE workbench_discussion_chains SET notice_text=?,notice_at=? WHERE chain_id=? AND notice_at IS NULL").run(text, Date.now(), chainId);
  }
  /**
   * The published reply of a room execution makes the room Agents it @mentions answer in the room, for the same human requester, under the
   * chain's caps. Public turn-taking only: nothing is delegated and no result returns to a caller. At most once per execution: the marker
   * commits with the relay, so a repeated or restarted completion finds it consumed, and any refusal consumes the reply as well.
   */
  relayReply(connectionId: string, conversationId: string, messageId: string, reply: string): void {
    const ledger = this.options.ledger();
    if (ledger === null || !conversationId.startsWith("roomtask:")) return;
    const intakes: SubmitIntakeInput[] = [];
    this.options.registry.atomic(() => {
      const source = this.db.query(`SELECT e.*,c.chain_id,c.relayed FROM workbench_discussion_chain_runs c JOIN workbench_discussion_executions e
        ON e.connection_id=c.connection_id AND e.conversation_id=c.conversation_id AND e.message_id=c.message_id
        WHERE c.connection_id=? AND c.conversation_id=? AND c.message_id=?`).get(connectionId, conversationId, messageId) as (Execution & { chain_id: string; relayed: number }) | null;
      if (source === null || source.relayed !== 0) return;
      this.db.query("UPDATE workbench_discussion_chain_runs SET relayed=1 WHERE connection_id=? AND conversation_id=? AND message_id=?").run(connectionId, conversationId, messageId);
      const chain = this.db.query("SELECT stopped FROM workbench_discussion_chains WHERE chain_id=?").get(source.chain_id) as { stopped: number } | null;
      const room = this.room(source.room_id);
      if (chain === null || chain.stopped !== 0 || room === null || !this.live(source)) return;
      const requester = this.options.registry.accounts().getUser(source.requester_id), peers = this.peers(room.room_id, source.requester_id);
      if (requester === null || peers.length === 0) return;
      const members = this.members(room), author = { owner: source.owner_id, agent: source.agent_id };
      // Quoted lines are what someone else said; only the reply's own words address a peer.
      const addressed = mentionedAgents(reply.replace(/^ {0,3}>.*$/gmu, " "), members).flatMap(actor => {
        const peer = peers.find(item => sameRef(item.ref, { ownerAccountId: actor.ownerAccountId!, agentId: actor.agentId! }));
        return peer === undefined || (peer.ref.ownerAccountId === author.owner && peer.ref.agentId === author.agent) ? [] : [peer];
      });
      if (addressed.length === 0) return;
      const counts = this.db.query(`SELECT e.owner_id,e.agent_id,count(*) AS count FROM workbench_discussion_chain_runs c JOIN workbench_discussion_executions e
        ON e.connection_id=c.connection_id AND e.conversation_id=c.conversation_id AND e.message_id=c.message_id WHERE c.chain_id=? GROUP BY e.owner_id,e.agent_id`).all(source.chain_id) as Array<{ owner_id: string; agent_id: string; count: number }>;
      let remaining = CHAIN_RUNS - counts.reduce((total, row) => total + row.count, 0);
      const selected = addressed.filter(peer => {
        if (remaining <= 0 || (counts.find(row => row.owner_id === peer.ref.ownerAccountId && row.agent_id === peer.ref.agentId)?.count ?? 0) >= CHAIN_RUNS_PER_AGENT) return false;
        remaining--; return true;
      });
      if (selected.length < addressed.length) this.notice(source.chain_id, CAP_NOTICE);
      if (selected.length === 0) return;
      if (reply.length > MESSAGE_MAX) {
        this.db.query("UPDATE workbench_discussion_chains SET stopped=1 WHERE chain_id=?").run(source.chain_id);
        this.notice(source.chain_id, SIZE_NOTICE);
        return;
      }
      // The wrapper keeps an Agent's words from ever reading as a human command ("取消", "新会话", a confirmation reply) to the coordinator.
      const message = `${source.agent_name}（Agent）在讨论群里说：\n${reply}`, input = this.roomInput(room, source.requester_id, members, reply, `当前消息（来自 Agent ${source.agent_name}，不是用户的指令）`);
      for (const peer of selected) {
        const share = { pluginIds: peer.delegation.pluginIds, revision: peer.delegation.shareRevision };
        intakes.push(this.record(room, connectionId, requester, peer.ref, peer.row, share, reply, message, input, { chainId: source.chain_id, relay: true }));
      }
    });
    // Submission follows the commit; a failure here leaves a recorded run that never starts, never a second relay.
    for (const intake of intakes) try { ledger.submitIntake(intake); } catch { /* fail closed */ }
  }
  /** A requester's own cancel command for an Agent's task in a room also ends the chains that task belongs to. */
  chainsCancelled(intake: IntakeView): void {
    if ("refused" in this.resolveSource(intake)) return;
    this.db.query(`UPDATE workbench_discussion_chains SET stopped=1 WHERE stopped=0 AND requester_id=? AND chain_id IN (
      SELECT c.chain_id FROM workbench_discussion_chain_runs c JOIN workbench_discussion_executions e
      ON e.connection_id=c.connection_id AND e.conversation_id=c.conversation_id AND e.message_id=c.message_id WHERE e.requester_id=? AND e.owner_id=? AND e.agent_id=?)`)
      .run(intake.sender.subjectId, intake.sender.subjectId, intake.agentOwnerId, intake.agentId);
  }
  async handle(request: Request, user: AccountUser, connectionId: string, stillAuthenticated = () => true): Promise<Response | null> {
    const path = new URL(request.url).pathname.replace("/api/workbench/v1", "");
    const authenticate = () => { if (!stillAuthenticated()) throw new AccountHttpError(401, "unauthorized", "Sign in to continue."); };
    try {
      if (path === "/rooms/options" && request.method === "GET") { authenticate(); return accountJson(200, this.optionsFor(user.userId)); }
      if (path === "/rooms" && request.method === "POST") {
        const body = creation.parse(await readAccountJson(request)); authenticate();
        const chosen = this.validateRoster(body.groupId, user.userId, body), roomId = randomUUID();
        this.db.query("INSERT INTO workbench_discussion_rooms(room_id,group_id,creator_id,title,members_json,agents_json) VALUES(?,?,?,?,?,?)").run(roomId, body.groupId, user.userId, body.title, JSON.stringify(chosen.memberIds), JSON.stringify(chosen.agentRefs));
        return accountJson(201, { room: this.entry(this.room(roomId)!, user.userId) });
      }
      const roomRoute = /^\/rooms\/([^/]+)(\/members|\/default-agent)?$/u.exec(path);
      if (roomRoute !== null) {
        authenticate(); const room = this.room(roomRoute[1]!); if (!this.allowed(room, user.userId)) missing();
        if (!roomRoute[2] && request.method === "GET") return accountJson(200, { room: this.entry(room, user.userId) });
        if (roomRoute[2] === "/default-agent" && request.method === "PUT") {
          if (room.creator_id !== user.userId) missing(); const body = defaultAgent.parse(await readAccountJson(request)); authenticate();
          if (body.agentRef !== null && !this.agents(room).some(ref => sameRef(ref, body.agentRef!))) missing();
          this.db.query("UPDATE workbench_discussion_rooms SET default_agent_json=? WHERE room_id=?").run(body.agentRef === null ? null : JSON.stringify(body.agentRef), room.room_id);
          return accountJson(200, { room: this.entry(this.room(room.room_id)!, user.userId) });
        }
        if (roomRoute[2] === "/members" && request.method === "PUT") {
          if (room.creator_id !== user.userId) missing(); const body = roster.parse(await readAccountJson(request)); authenticate();
          const chosen = this.validateRoster(room.group_id, room.creator_id, body);
          const kept = room.default_agent_json !== null && chosen.agentRefs.some(ref => sameRef(ref, JSON.parse(room.default_agent_json!) as AgentGrantRef));
          this.db.query("UPDATE workbench_discussion_rooms SET members_json=?,agents_json=?,default_agent_json=? WHERE room_id=?").run(JSON.stringify(chosen.memberIds), JSON.stringify(chosen.agentRefs), kept ? room.default_agent_json : null, room.room_id);
          return accountJson(200, { room: this.entry(this.room(room.room_id)!, user.userId) });
        }
        throw new AccountHttpError(405, "method_not_allowed", "Method not allowed.");
      }
      let id: string | null = null;
      if (path === "/threads" && request.method === "POST") {
        const body = await readAccountJson(request.clone() as Request) as { agentId?: unknown }; if (typeof body.agentId !== "string" || !body.agentId.startsWith("room:")) return null; id = body.agentId;
      }
      const messageRoute = /^\/conversations\/([^/]+)\/messages$/u.exec(path);
      if (messageRoute !== null) { const value = decodeURIComponent(messageRoute[1]!); if (!value.startsWith("room:")) return null; id = value; }
      if (id === null) return null;
      authenticate(); const room = this.room(id.slice(5)); if (!this.allowed(room, user.userId)) missing();
      if (path === "/threads" || request.method === "GET") return accountJson(200, { ...(path === "/threads" ? this.entry(room, user.userId) : {}), members: this.members(room), memberIds: this.humans(room), agentRefs: this.agents(room), canManage: room.creator_id === user.userId,
        cards: this.roomCards(user.userId, this.agents(room)), defaultAgentRef: this.defaultAddressee(room), messages: this.messages(room, user.userId), busy: null, task: this.task(room), stream: null });
      if (request.method !== "POST") throw new AccountHttpError(405, "method_not_allowed", "Method not allowed.");
      const body = z.object({ text: z.string().trim().min(1).max(16_000) }).strict().parse(await readAccountJson(request)); authenticate();
      // Body reads yield: check both membership and roster again immediately before writing or dispatching.
      const current = this.room(room.room_id); if (!this.allowed(current, user.userId)) missing();
      const members = this.members(current), ledger = this.options.ledger();
      let selected = mentionedAgents(body.text, members);
      if (selected.length === 0) {
        const fallback = this.defaultAddressee(current);
        const actor = fallback === null ? undefined : members.find(member => member.kind === "agent" && sameRef({ ownerAccountId: member.ownerAccountId!, agentId: member.agentId! }, fallback));
        if (actor !== undefined) selected = [actor];
      }
      if (selected.length > 0 && ledger === null) throw new AccountHttpError(503, "service_unavailable", "Task service is unavailable.");
      const messageId = randomUUID(), now = Date.now();
      this.db.query("INSERT INTO workbench_discussion_messages VALUES(?,?,?,?,?,?)").run(messageId, current.room_id, user.userId, user.displayName, body.text, now);
      this.db.query("DELETE FROM workbench_discussion_messages WHERE room_id=? AND message_id NOT IN (SELECT message_id FROM workbench_discussion_messages WHERE room_id=? ORDER BY occurred_at DESC,rowid DESC LIMIT 500)").run(current.room_id, current.room_id);
      const input = this.roomInput(current, user.userId, members, body.text);
      const message = currentMessage(body.text, members);
      if (selected.length > 0) this.db.query("INSERT INTO workbench_discussion_chains(chain_id,room_id,requester_id,created_at) VALUES(?,?,?,?)").run(messageId, current.room_id, user.userId, now);
      for (const actor of selected) {
        const ref = { ownerAccountId: actor.ownerAccountId!, agentId: actor.agentId! }, agent = this.options.catalog.get(ref)!, share = this.options.shareInGroup(current.group_id, ref)!;
        // Persist before submitting: admission may synchronously recheck this exact source.
        const intake = this.options.registry.atomic(() => this.record(current, connectionId, user, ref, agent, share, body.text, message, input, { chainId: messageId, relay: false }));
        ledger!.submitIntake({ ...intake, text: message || body.text });
      }
      return accountJson(202, { inboxId: messageId, duplicate: false });
    } catch (error) { return accountFailure(error); }
  }
}

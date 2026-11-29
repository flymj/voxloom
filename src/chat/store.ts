import type { Database } from "bun:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AccountUser } from "../accounts/store.ts";
import {
  agentActorId,
  CHAT_RUN_ACTIVE_STATUSES,
  CHAT_RUN_CANCELLED_OR_FAILED_STATUSES,
  CHAT_RUN_TERMINAL_STATUSES,
  ChatError,
  humanActor,
  isGuestUserId,
  isChatRunActive,
  isChatRunCancelledOrFailed,
  type AgentRef,
  type ChatActor,
  type ChatEvent,
  type ChatHostNotice,
  type ChatMessage,
  type ChatRoom,
  type ChatRoomContext,
  type ChatRun,
  type PublishedAgent,
  type WorkerChatOutput,
} from "./model.ts";
import type { PushIntentEnvelope } from "./push-intent.ts";
import { CHAIN_RUNS, CHAIN_RUNS_PER_AGENT } from "./chain-limits.ts";

const ACTIVE_STATUS_PARAMS = CHAT_RUN_ACTIVE_STATUSES.map(() => "?").join(",");
const CANCELLED_OR_FAILED_STATUS_PARAMS = CHAT_RUN_CANCELLED_OR_FAILED_STATUSES.map(() => "?").join(",");
const TERMINAL_STATUS_PARAMS = CHAT_RUN_TERMINAL_STATUSES.map(() => "?").join(",");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chat_actors(id TEXT PRIMARY KEY, payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS chat_guest_sessions(token_digest TEXT PRIMARY KEY, guest_id TEXT NOT NULL UNIQUE,
 expires_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS chat_guest_sessions_expiry ON chat_guest_sessions(expires_at);
CREATE TABLE IF NOT EXISTS chat_rooms(id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('direct','group')),
 direct_key TEXT UNIQUE, title TEXT, created_at INTEGER NOT NULL, owner_actor_id TEXT, next_agent_alias INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS chat_members(room_id TEXT NOT NULL, actor_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
 PRIMARY KEY(room_id,actor_id));
CREATE TABLE IF NOT EXISTS chat_messages(sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
 room_id TEXT NOT NULL, actor_id TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL,
 stream_seq INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
 requester_id TEXT, client_key TEXT, run_id TEXT, relay_routed INTEGER NOT NULL DEFAULT 0, UNIQUE(room_id,requester_id,client_key));
CREATE INDEX IF NOT EXISTS chat_messages_room ON chat_messages(room_id,sequence);
CREATE TABLE IF NOT EXISTS chat_publications(sequence INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT UNIQUE NOT NULL);
CREATE TABLE IF NOT EXISTS chat_runs(id TEXT PRIMARY KEY, room_id TEXT NOT NULL, message_id TEXT NOT NULL,
 owner_id TEXT NOT NULL, agent_id TEXT NOT NULL, agent_revision INTEGER NOT NULL,
 author TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, status TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, cancel_delivered INTEGER NOT NULL DEFAULT 0,
 chain_id TEXT, initiator_user_id TEXT, room_kind TEXT, context_json TEXT,
 UNIQUE(message_id,owner_id,agent_id));
CREATE TABLE IF NOT EXISTS chat_chains(id TEXT PRIMARY KEY, room_id TEXT NOT NULL, initiator_user_id TEXT NOT NULL,
 stopped INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS chat_member_handles(room_id TEXT NOT NULL, actor_id TEXT NOT NULL, handle TEXT NOT NULL,
 name_version INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(room_id,actor_id), UNIQUE(room_id,handle));
CREATE TABLE IF NOT EXISTS chat_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL, payload TEXT NOT NULL, recipient_user_id TEXT);
CREATE TABLE IF NOT EXISTS chat_host_notices(id TEXT PRIMARY KEY, room_id TEXT NOT NULL, run_id TEXT NOT NULL,
 recipient_user_id TEXT NOT NULL, trigger_message_id TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS chat_host_notices_room ON chat_host_notices(room_id,recipient_user_id,created_at);
CREATE INDEX IF NOT EXISTS chat_events_room ON chat_events(room_id,sequence);
`;
interface MessageRow {
  sequence: number;
  id: string;
  room_id: string;
  actor_id: string;
  body: string;
  state: ChatMessage["state"];
  stream_seq: number;
  created_at: number;
  updated_at: number;
  trigger_message_id?: string | null;
}
interface RunRow {
  id: string;
  room_id: string;
  message_id: string;
  owner_id: string;
  agent_id: string;
  agent_revision: number;
  author: string;
  body: string;
  created_at: number;
  status: ChatRun["status"];
  cursor: number;
  chain_id: string | null;
  initiator_user_id: string | null;
  room_kind: ChatRoom["kind"] | null;
  context_json: string | null;
  push_intent_json?: string | null;
}
function message(row: MessageRow): ChatMessage {
  return {
    id: row.id,
    roomId: row.room_id,
    actorId: row.actor_id,
    ...(row.trigger_message_id == null ? {} : { triggerMessageId: row.trigger_message_id }),
    body: row.body,
    state: row.state,
    streamSeq: row.stream_seq,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
function run(row: RunRow): ChatRun {
  return {
    runId: row.id,
    roomId: row.room_id,
    messageId: row.message_id,
    ownerAccountId: row.owner_id,
    agentId: row.agent_id,
    agentRevision: row.agent_revision,
    author: JSON.parse(row.author) as ChatActor,
    body: row.body,
    createdAt: row.created_at,
    status: row.status,
    cursor: row.cursor,
    ...(row.chain_id == null ? {} : { chainId: row.chain_id }),
    ...(row.initiator_user_id == null ? {} : { initiatorUserId: row.initiator_user_id }),
    ...(row.room_kind == null ? {} : { roomKind: row.room_kind }),
    ...(row.context_json == null ? {} : { context: JSON.parse(row.context_json) as ChatRoomContext }),
    ...(row.push_intent_json == null ? {} : { pushIntent: JSON.parse(row.push_intent_json) as PushIntentEnvelope }),
  };
}

export class ChatStore {
  constructor(readonly db: Database, readonly pluginDocuments?: { capture(run: ChatRun): void }) {
    db.exec(SCHEMA);
    this.#migrate();
  }
  static #guestUser(guestId: string): AccountUser {
    return { userId: guestId, username: "guest", displayName: "Guest", enabled: true };
  }
  issueGuest(): { token: string; user: AccountUser; expiresAt: number } {
    const now = Date.now(), expiresAt = now + 60 * 60_000;
    const token = `vlg_${randomBytes(32).toString("base64url")}`;
    const guestId = `guest_${randomUUID()}`;
    this.db.transaction(() => {
      this.db.query("DELETE FROM chat_guest_sessions WHERE expires_at<=?").run(now);
      const count = this.db.query("SELECT COUNT(*) AS count FROM chat_guest_sessions").get() as { count: number };
      if (count.count >= 10_000) throw new ChatError(429, "guest_capacity_reached");
      this.db.query("INSERT INTO chat_guest_sessions(token_digest,guest_id,expires_at) VALUES(?,?,?)")
        .run(createHash("sha256").update(token).digest("hex"), guestId, expiresAt);
    }).immediate();
    return { token, user: ChatStore.#guestUser(guestId), expiresAt };
  }
  guestUser(token: string): AccountUser | null {
    if (!/^vlg_[A-Za-z0-9_-]{43}$/u.test(token)) return null;
    const row = this.db.query("SELECT guest_id FROM chat_guest_sessions WHERE token_digest=? AND expires_at>?")
      .get(createHash("sha256").update(token).digest("hex"), Date.now()) as { guest_id: string } | null;
    return row !== null && isGuestUserId(row.guest_id) ? ChatStore.#guestUser(row.guest_id) : null;
  }
  /** Expiry (ms epoch) of a live guest token, or null. */
  guestExpiry(token: string): number | null {
    if (!/^vlg_[A-Za-z0-9_-]{43}$/u.test(token)) return null;
    const row = this.db.query("SELECT expires_at FROM chat_guest_sessions WHERE token_digest=? AND expires_at>?")
      .get(createHash("sha256").update(token).digest("hex"), Date.now()) as { expires_at: number } | null;
    return row === null ? null : row.expires_at;
  }
  #migrate(): void {
    this.db.transaction(() => {
      const columns = (table: string) => (this.db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(row => row.name);
      const rooms = columns("chat_rooms");
      if (!columns("chat_member_handles").includes("name_version")) this.db.exec("ALTER TABLE chat_member_handles ADD COLUMN name_version INTEGER NOT NULL DEFAULT 0");
      if (!columns("chat_events").includes("recipient_user_id")) this.db.exec("ALTER TABLE chat_events ADD COLUMN recipient_user_id TEXT");
      if (!rooms.includes("owner_actor_id")) this.db.exec("ALTER TABLE chat_rooms ADD COLUMN owner_actor_id TEXT");
      if (!rooms.includes("next_agent_alias")) this.db.exec("ALTER TABLE chat_rooms ADD COLUMN next_agent_alias INTEGER NOT NULL DEFAULT 1");
      if (!columns("chat_messages").includes("relay_routed")) this.db.exec("ALTER TABLE chat_messages ADD COLUMN relay_routed INTEGER NOT NULL DEFAULT 0");
      if (!columns("chat_runs").includes("chain_id")) {
        this.db.exec(`ALTER TABLE chat_runs RENAME TO chat_runs_before_groups;
          CREATE TABLE chat_runs(id TEXT PRIMARY KEY, room_id TEXT NOT NULL, message_id TEXT NOT NULL,
            owner_id TEXT NOT NULL, agent_id TEXT NOT NULL, agent_revision INTEGER NOT NULL,
            author TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, status TEXT NOT NULL,
            cursor INTEGER NOT NULL DEFAULT 0, cancel_delivered INTEGER NOT NULL DEFAULT 0,
            chain_id TEXT, initiator_user_id TEXT, room_kind TEXT, context_json TEXT,
            UNIQUE(message_id,owner_id,agent_id));
          INSERT INTO chat_runs(id,room_id,message_id,owner_id,agent_id,agent_revision,author,body,created_at,status,cursor,cancel_delivered)
            SELECT id,room_id,message_id,owner_id,agent_id,agent_revision,author,body,created_at,status,cursor,cancel_delivered FROM chat_runs_before_groups;
          DROP TABLE chat_runs_before_groups;`);
      }
      if (!columns("chat_runs").includes("push_intent_json")) this.db.exec("ALTER TABLE chat_runs ADD COLUMN push_intent_json TEXT");
      this.db.exec(`UPDATE chat_rooms SET owner_actor_id=(SELECT actor_id FROM chat_members WHERE room_id=chat_rooms.id AND actor_id LIKE 'human:%' ORDER BY ordinal LIMIT 1)
        WHERE owner_actor_id IS NULL;
        CREATE INDEX IF NOT EXISTS chat_runs_chain ON chat_runs(chain_id);
        CREATE INDEX IF NOT EXISTS chat_runs_active_initiator ON chat_runs(status,initiator_user_id);
        CREATE INDEX IF NOT EXISTS chat_chains_room ON chat_chains(room_id);
        INSERT OR IGNORE INTO chat_publications(message_id)
          SELECT m.id FROM chat_messages m WHERE m.state='published'
            AND NOT EXISTS(SELECT 1 FROM chat_publications p WHERE p.message_id=m.id) ORDER BY m.sequence;`);
      // Existing direct worker requests remain byte-for-byte compatible on replay.
      // Their optional chain metadata is resolved by the coordinator's legacy path.
      this.#migrateHandles();
    }).immediate();
  }
  #ownerDisplayName(actor: ChatActor): string | undefined {
    if (actor.ownerAccountId === undefined) return undefined;
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_users'").get() !== null) {
      const account = this.db.query("SELECT display_name FROM app_users WHERE user_id=?").get(actor.ownerAccountId) as { display_name: string } | null;
      if (account?.display_name.trim()) return account.display_name;
    }
    const row = this.db.query("SELECT payload FROM chat_actors WHERE id=?").get(`human:${actor.ownerAccountId}`) as { payload: string } | null;
    return row === null ? undefined : (JSON.parse(row.payload) as ChatActor).displayName;
  }
  #reserveHandle(roomId: string, actor: ChatActor, ownerDisplayName?: string): string {
    const saved = this.db.query("SELECT handle FROM chat_member_handles WHERE room_id=? AND actor_id=?").get(roomId, actor.id) as { handle: string } | null;
    if (saved !== null) return saved.handle;
    const base = actor.kind === "agent" ? actor.displayName.trim() : actor.handle;
    if (!base || base.length > 264) throw new ChatError(400, "invalid_request");
    let handle = base, ordinal = 1;
    while (this.db.query("SELECT 1 FROM chat_member_handles WHERE room_id=? AND handle=?").get(roomId, handle) !== null) {
      if (actor.kind === "human") throw new ChatError(409, "mention_handle_conflict");
      const owner = ownerDisplayName?.trim();
      const suffix = ordinal === 1 ? "" : ` #${ordinal}`;
      const ownerBudget = 264 - base.length - 3 - suffix.length;
      handle = owner && ownerBudget > 0
        ? `${base} (${owner.slice(0, ownerBudget)})${suffix}`
        : `${base} #${ordinal + 1}`;
      if (handle.length > 264) throw new ChatError(409, "mention_handle_conflict");
      ordinal++;
    }
    this.db.query("INSERT INTO chat_member_handles(room_id,actor_id,handle,name_version) VALUES(?,?,?,1)").run(roomId, actor.id, handle);
    return handle;
  }
  #migrateHandles(): void {
    const legacy = (this.db.query(`SELECT h.room_id,h.actor_id,a.payload FROM chat_member_handles h
      JOIN chat_actors a ON a.id=h.actor_id WHERE h.name_version=0 ORDER BY h.room_id,h.rowid`).all() as { room_id: string; actor_id: string; payload: string }[])
      .map(row => ({ ...row, actor: JSON.parse(row.payload) as ChatActor }));
    const missing = (this.db.query(`SELECT m.room_id,m.actor_id,a.payload FROM chat_members m JOIN chat_actors a ON a.id=m.actor_id
      WHERE NOT EXISTS(SELECT 1 FROM chat_member_handles h WHERE h.room_id=m.room_id AND h.actor_id=m.actor_id)
      ORDER BY m.room_id,m.ordinal`).all() as { room_id: string; actor_id: string; payload: string }[])
      .map(row => ({ ...row, actor: JSON.parse(row.payload) as ChatActor }));
    // All old Agent aliases are released together: an obsolete @a2 must not
    // force a distinct Agent whose real name is "a2" to acquire a qualifier.
    for (const row of legacy.filter(row => row.actor.kind === "agent")) {
      this.db.query("DELETE FROM chat_member_handles WHERE room_id=? AND actor_id=?").run(row.room_id, row.actor_id);
    }
    this.db.exec("UPDATE chat_member_handles SET name_version=1 WHERE name_version=0");
    // Existing usernames reserve their names before missing direct-room Agents.
    for (const row of missing.filter(row => row.actor.kind === "human")) this.#reserveHandle(row.room_id, row.actor);
    for (const row of [...legacy, ...missing].filter(row => row.actor.kind === "agent")) {
      this.#reserveHandle(row.room_id, row.actor, this.#ownerDisplayName(row.actor));
    }
  }
  roomMembers(roomId: string): ChatActor[] {
    return (this.db.query("SELECT actor_id FROM chat_members WHERE room_id=? ORDER BY ordinal").all(roomId) as { actor_id: string }[])
      .map(row => this.#getActor(row.actor_id, roomId));
  }
  isActorMember(actorId: string, roomId: string): boolean {
    return this.db.query("SELECT 1 FROM chat_members WHERE room_id=? AND actor_id=?").get(roomId, actorId) !== null;
  }
  #groupOwner(userId: string, roomId: string): ChatRoom {
    const room = this.room(userId, roomId);
    if (room.kind !== "group") throw new ChatError(409, "group_room_required");
    if (room.ownerActorId !== `human:${userId}`) throw new ChatError(403, "room_owner_required");
    return room;
  }
  #title(title: string): string {
    const value = title.trim();
    if (!value || value.length > 120) throw new ChatError(400, "invalid_request");
    return value;
  }
  #agentActor(agent: PublishedAgent): ChatActor {
    if (agent.id !== agentActorId(agent) || !agent.online) throw new ChatError(403, "agent_unavailable");
    return { id: agent.id, kind: "agent", handle: agent.handle, displayName: agent.displayName,
      ownerAccountId: agent.ownerAccountId, agentId: agent.agentId };
  }
  #addMembers(roomId: string, input: { humans?: AccountUser[]; agents?: PublishedAgent[] }): void {
    const actors: ChatActor[] = [];
    for (const user of input.humans ?? []) {
      if (!user.enabled) throw new ChatError(403, "member_unavailable");
      actors.push(humanActor(user));
    }
    for (const agent of input.agents ?? []) {
      if (agent.pzoneAccess === "off") throw new ChatError(403, "published_agent_required");
      actors.push(this.#agentActor(agent));
    }
    const unique = [...new Map(actors.map(actor => [actor.id, actor])).values()];
    const current = this.roomMembers(roomId);
    if (new Set([...current, ...unique].map(actor => actor.id)).size > 100) throw new ChatError(400, "room_member_limit");
    let ordinal = (this.db.query("SELECT COALESCE(MAX(ordinal),-1)+1 AS ordinal FROM chat_members WHERE room_id=?").get(roomId) as { ordinal: number }).ordinal;
    const owners = new Map((input.agents ?? []).map(agent => [agent.id, agent.ownerDisplayName]));
    for (const actor of unique) {
      this.#actor(actor);
      if (this.isActorMember(actor.id, roomId)) continue;
      this.#reserveHandle(roomId, actor, owners.get(actor.id));
      this.db.query("INSERT INTO chat_members(room_id,actor_id,ordinal) VALUES(?,?,?)").run(roomId, actor.id, ordinal++);
    }
  }
  createGroup(user: AccountUser, input: { title: string; humans: AccountUser[]; agents: PublishedAgent[] }): ChatRoom {
    return this.db.transaction(() => {
      const id = crypto.randomUUID();
      this.db.query("INSERT INTO chat_rooms(id,kind,title,created_at,owner_actor_id) VALUES(?,'group',?,?,?)")
        .run(id, this.#title(input.title), Date.now(), humanActor(user).id);
      this.#addMembers(id, { humans: [user, ...input.humans], agents: input.agents });
      this.#event({ type: "room", roomId: id });
      return this.room(user.userId, id);
    }).immediate();
  }
  renameRoom(userId: string, roomId: string, title: string): ChatRoom {
    return this.db.transaction(() => {
      this.#groupOwner(userId, roomId);
      this.db.query("UPDATE chat_rooms SET title=? WHERE id=?").run(this.#title(title), roomId);
      this.#event({ type: "room", roomId });
      return this.room(userId, roomId);
    }).immediate();
  }
  addMembers(userId: string, roomId: string, input: { humans?: AccountUser[]; agents?: PublishedAgent[] }): ChatRoom {
    return this.db.transaction(() => {
      this.#groupOwner(userId, roomId);
      this.#addMembers(roomId, input);
      this.#event({ type: "room", roomId });
      return this.room(userId, roomId);
    }).immediate();
  }
  removeMember(userId: string, roomId: string, actorId: string): ChatRoom {
    return this.db.transaction(() => {
      const room = this.#groupOwner(userId, roomId);
      if (actorId === room.ownerActorId) throw new ChatError(409, "room_owner_required");
      if (!this.isActorMember(actorId, roomId)) throw new ChatError(404, "not_found");
      this.db.query("DELETE FROM chat_members WHERE room_id=? AND actor_id=?").run(roomId, actorId);
      if (actorId.startsWith("human:")) {
        this.db.query("UPDATE chat_chains SET stopped=1 WHERE room_id=? AND initiator_user_id=?").run(roomId, actorId.slice(6));
        this.#event({ type: "room_removed", roomId }, actorId.slice(6));
      }
      for (const run of this.activeRuns().filter(run => run.roomId === roomId)) {
        if (agentActorId(run) === actorId || run.author.id === actorId || !this.runAllowed(run)) this.cancel(run.runId);
      }
      // Relay permission is revoked permanently, including outputs completed just before removal.
      this.db.query(`UPDATE chat_messages SET relay_routed=1 WHERE room_id=? AND actor_id=?`).run(roomId, actorId);
      this.#event({ type: "room", roomId });
      return this.room(userId, roomId);
    }).immediate();
  }
  stop(userId: string, roomId: string): number {
    return this.db.transaction(() => {
      this.requireMember(userId, roomId);
      this.db.query("UPDATE chat_chains SET stopped=1 WHERE room_id=?").run(roomId);
      const active = this.activeRuns().filter(run => run.roomId === roomId);
      for (const run of active) this.cancel(run.runId);
      this.db.query("UPDATE chat_messages SET relay_routed=1 WHERE room_id=? AND run_id IS NOT NULL").run(roomId);
      this.#event({ type: "room", roomId });
      return active.length;
    }).immediate();
  }
  cancelMessageRuns(userId: string, roomId: string, messageId: string): number {
    return this.db.transaction(() => {
      this.requireMember(userId, roomId);
      const trigger = this.db.query(`SELECT 1 FROM chat_messages
        WHERE id=? AND room_id=? AND requester_id=? AND actor_id=?
          AND run_id IS NULL AND state='published'`).get(messageId, roomId, userId, `human:${userId}`);
      if (trigger === null) throw new ChatError(404, "not_found");
      const active = this.db.query(`SELECT id FROM chat_runs
        WHERE room_id=? AND message_id=? AND status IN (${ACTIVE_STATUS_PARAMS})`).all(roomId, messageId, ...CHAT_RUN_ACTIVE_STATUSES) as { id: string }[];
      for (const run of active) this.cancel(run.id);
      return active.length;
    }).immediate();
  }
  #validMessage(body: string, clientKey: string): void {
    if (!body.trim() || body.length > 64_000 || !clientKey || clientKey.length > 200) throw new ChatError(400, "invalid_request");
  }
  replayMessage(userId: string, roomId: string, body: string, clientKey: string, pushIntent?: PushIntentEnvelope): { message: ChatMessage; runs: ChatRun[]; replayed: true } | null {
    this.#validMessage(body, clientKey);
    this.requireMember(userId, roomId);
    const old = this.db.query("SELECT * FROM chat_messages WHERE room_id=? AND requester_id=? AND client_key=?").get(roomId, userId, clientKey) as MessageRow | null;
    if (old === null) return null;
    if (old.body !== body) throw new ChatError(409, "idempotency_conflict");
    const runs = (this.db.query("SELECT * FROM chat_runs WHERE message_id=? ORDER BY rowid").all(old.id) as RunRow[]).map(run);
    // A replay may neither add, drop nor change a push intent.
    const expected = pushIntent === undefined ? null : JSON.stringify(pushIntent);
    if (runs.some((item) => (item.pushIntent === undefined ? null : JSON.stringify(item.pushIntent)) !== expected) ||
      (runs.length === 0 && expected !== null)) throw new ChatError(409, "idempotency_conflict");
    return { message: message(old), runs, replayed: true };
  }
  #context(roomId: string, triggerId: string): ChatRoomContext {
    const room = this.db.query("SELECT kind,title FROM chat_rooms WHERE id=?").get(roomId) as { kind: ChatRoom["kind"]; title: string | null };
    // A streaming message occupies its transcript position before it becomes
    // context. Publication order includes messages sent while it was streaming
    // and still keeps the actual triggering message last in the snapshot.
    const rows = this.db.query(`SELECT m.* FROM chat_messages m JOIN chat_publications p ON p.message_id=m.id
      WHERE m.room_id=? AND m.state='published'
      AND p.sequence <= (SELECT sequence FROM chat_publications WHERE message_id=?) ORDER BY p.sequence`).all(roomId, triggerId) as MessageRow[];
    const context = { ...room, members: this.roomMembers(roomId), messages: rows.map(row => ({ ...message(row), author: this.#getActor(row.actor_id, roomId) })) };
    if (Buffer.byteLength(JSON.stringify(context)) > 256 * 1024) throw new ChatError(413, "room_context_too_large");
    return context;
  }
  #createRun(input: { roomId: string; trigger: ChatMessage; author: ChatActor; agent: PublishedAgent; chainId: string; initiatorUserId: string; kind: ChatRoom["kind"]; context?: ChatRoomContext; pushIntent?: PushIntentEnvelope }): ChatRun {
    const id = crypto.randomUUID(), now = Date.now();
    this.db.query(`INSERT INTO chat_runs(id,room_id,message_id,owner_id,agent_id,agent_revision,author,body,created_at,status,chain_id,initiator_user_id,room_kind,context_json,push_intent_json)
      VALUES(?,?,?,?,?,?,?,?,?,'queued',?,?,?,?,?)`).run(id, input.roomId, input.trigger.id, input.agent.ownerAccountId, input.agent.agentId,
      input.agent.revision, JSON.stringify(input.author), input.trigger.body, now, input.chainId, input.initiatorUserId, input.kind,
      input.context === undefined ? null : JSON.stringify(input.context), input.pushIntent === undefined ? null : JSON.stringify(input.pushIntent));
    const run = this.getRun(id)!;
    this.pluginDocuments?.capture(run);
    return run;
  }
  admitMessage(user: AccountUser, roomId: string, body: string, clientKey: string, targets: PublishedAgent[], pushIntent?: PushIntentEnvelope): { message: ChatMessage; runs: ChatRun[]; replayed: boolean } {
    return this.db.transaction(() => {
      const previous = this.replayMessage(user.userId, roomId, body, clientKey, pushIntent);
      if (previous !== null) return previous;
      if (!user.enabled) throw new ChatError(403, "member_unavailable");
      const room = this.room(user.userId, roomId);
      const agents = [...new Map(targets.map(agent => [agent.id, agent])).values()];
      if (room.kind === "direct" && (agents.length !== 1 || agents[0]!.id !== room.members.find(actor => actor.kind === "agent")?.id)) throw new ChatError(403, "agent_unavailable");
      if (agents.length > 12) throw new ChatError(400, "chain_run_limit");
      for (const agent of agents) {
        this.#agentActor(agent);
        if (!this.isActorMember(agent.id, roomId)) throw new ChatError(403, "agent_unavailable");
        if (room.kind === "group" && agent.pzoneAccess === "off") throw new ChatError(403, "published_agent_required");
        if (agent.pzoneAccess === "off" && agent.ownerAccountId !== user.userId) throw new ChatError(403, "agent_unavailable");
        if (agent.pzoneAccess === "registered" && isGuestUserId(user.userId)) throw new ChatError(403, "agent_unavailable");
      }
      if (isGuestUserId(user.userId) && agents.length > 0) {
        const active = this.db.query(`SELECT COUNT(*) AS total,
          COALESCE(SUM(CASE WHEN initiator_user_id=? THEN 1 ELSE 0 END),0) AS own
          FROM chat_runs WHERE status IN (${ACTIVE_STATUS_PARAMS}) AND initiator_user_id GLOB 'guest_*'`)
          .get(user.userId, ...CHAT_RUN_ACTIVE_STATUSES) as { total: number; own: number };
        if (active.own >= 2 || active.total >= 32) throw new ChatError(429, "guest_busy");
      }
      const author = humanActor(user), id = crypto.randomUUID(), now = Date.now();
      this.#actor(author);
      this.db.query(`INSERT INTO chat_messages(id,room_id,actor_id,body,state,created_at,updated_at,requester_id,client_key)
        VALUES(?,?,?,?,'published',?,?,?,?)`).run(id, roomId, author.id, body, now, now, user.userId, clientKey);
      this.db.query("INSERT INTO chat_publications(message_id) VALUES(?)").run(id);
      const created = this.getMessage(id)!;
      const context = agents.length > 0 ? this.#context(roomId, id) : undefined;
      const runs: ChatRun[] = [];
      if (agents.length > 0) {
        this.db.query("INSERT INTO chat_chains(id,room_id,initiator_user_id,created_at) VALUES(?,?,?,?)").run(id, roomId, user.userId, now);
        for (const agent of agents) runs.push(this.#createRun({ roomId, trigger: created, author, agent, chainId: id,
          initiatorUserId: user.userId, kind: room.kind, ...(context === undefined ? {} : { context }),
          ...(pushIntent === undefined ? {} : { pushIntent }) }));
      }
      this.#event({ type: "message", roomId, message: created, author });
      return { message: created, runs, replayed: false };
    }).immediate();
  }
  runAllowed(input: ChatRun): boolean {
    const current = this.getRun(input.runId);
    if (current === null || isChatRunCancelledOrFailed(current.status)) return false;
    const userId = current.initiatorUserId ?? (current.author.kind === "human" ? current.author.id.slice(6) : "");
    if (!userId || !this.isMember(userId, current.roomId) || !this.isActorMember(agentActorId(current), current.roomId) || !this.isActorMember(current.author.id, current.roomId)) return false;
    if (current.chainId !== undefined) {
      const chain = this.db.query("SELECT stopped FROM chat_chains WHERE id=?").get(current.chainId) as { stopped: number } | null;
      if (chain === null || chain.stopped !== 0) return false;
    }
    return true;
  }
  pendingRelays(): { message: ChatMessage; run: ChatRun }[] {
    const rows = this.db.query(`SELECT m.* FROM chat_messages m JOIN chat_rooms r ON r.id=m.room_id
      JOIN chat_runs run ON run.id=m.run_id JOIN chat_publications p ON p.message_id=m.id
      WHERE r.kind='group' AND run.status='completed' AND m.state='published' AND m.relay_routed=0 ORDER BY p.sequence LIMIT 200`).all() as (MessageRow & { run_id: string })[];
    return rows.map(row => ({ message: message(row), run: this.getRun(row.run_id)! }));
  }
  #chainNotice(source: ChatMessage, sourceRun: ChatRun, code: string, body: string): void {
    const id = createHash("sha256").update(JSON.stringify([sourceRun.chainId, code])).digest("hex");
    if (this.getMessage(id) !== null) return;
    const now = Date.now();
    this.db.query("INSERT INTO chat_messages(id,room_id,actor_id,body,state,created_at,updated_at,relay_routed) VALUES(?,?,?,?,'failed',?,?,1)")
      .run(id, source.roomId, source.actorId, body, now, now);
    this.#event({ type: "message", roomId: source.roomId, message: this.getMessage(id)!, author: this.#getActor(source.actorId, source.roomId) });
  }
  relay(messageId: string, targets: PublishedAgent[]): ChatRun[] {
    return this.db.transaction(() => {
      const row = this.db.query("SELECT * FROM chat_messages WHERE id=? AND state='published' AND relay_routed=0 AND run_id IS NOT NULL").get(messageId) as (MessageRow & { run_id: string }) | null;
      if (row === null) return [];
      const sourceRun = this.getRun(row.run_id), source = message(row);
      if (sourceRun !== null && isChatRunActive(sourceRun.status)) return [];
      this.db.query("UPDATE chat_messages SET relay_routed=1 WHERE id=?").run(messageId);
      if (sourceRun?.roomKind !== "group" || sourceRun.chainId === undefined || sourceRun.initiatorUserId === undefined || !this.runAllowed(sourceRun)) return [];
      const agents = [...new Map(targets.map(agent => [agent.id, agent])).values()].filter(agent =>
        agent.id !== row.actor_id && agent.id === agentActorId(agent) && agent.online && agent.pzoneAccess !== "off" && this.isActorMember(agent.id, row.room_id));
      const counts = this.db.query("SELECT owner_id,agent_id,count(*) AS count FROM chat_runs WHERE chain_id=? GROUP BY owner_id,agent_id").all(sourceRun.chainId) as { owner_id: string; agent_id: string; count: number }[];
      let remaining = CHAIN_RUNS - counts.reduce((total, count) => total + count.count, 0);
      const selected = agents.filter(agent => {
        if (remaining <= 0 || (counts.find(count => count.owner_id === agent.ownerAccountId && count.agent_id === agent.agentId)?.count ?? 0) >= CHAIN_RUNS_PER_AGENT) return false;
        remaining--; return true;
      });
      if (selected.length < agents.length) this.#chainNotice(source, sourceRun, "chain_run_limit", "本轮 Agent 对话已达到接话次数上限。发送新消息可开启新一轮。");
      if (selected.length === 0) return [];
      let context: ChatRoomContext;
      try { context = this.#context(row.room_id, row.id); }
      catch (error) {
        if (!(error instanceof ChatError) || error.code !== "room_context_too_large") throw error;
        this.db.query("UPDATE chat_chains SET stopped=1 WHERE id=?").run(sourceRun.chainId);
        for (const active of this.activeRuns().filter(active => active.chainId === sourceRun.chainId)) this.cancel(active.runId);
        this.#chainNotice(source, sourceRun, error.code, "Room 完整历史已超过上下文容量，本轮 Agent 接话已停止。请新建 Room 继续；历史没有被静默截断。");
        return [];
      }
      const author = this.#getActor(row.actor_id, row.room_id);
      return selected.map(agent => this.#createRun({ roomId: row.room_id, trigger: source, author, agent,
        chainId: sourceRun.chainId!, initiatorUserId: sourceRun.initiatorUserId!, kind: "group", context }));
    }).immediate();
  }
  #actor(actor: ChatActor): void {
    this.db
      .query(
        "INSERT INTO chat_actors(id,payload) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
      )
      .run(actor.id, JSON.stringify(actor));
  }
  #getActor(id: string, roomId?: string): ChatActor {
    const row = this.db
      .query("SELECT payload FROM chat_actors WHERE id=?")
      .get(id) as { payload: string } | null;
    if (row === null) throw new ChatError(404, "not_found");
    const actor = JSON.parse(row.payload) as ChatActor;
    if (roomId === undefined) return actor;
    const alias = this.db.query("SELECT handle FROM chat_member_handles WHERE room_id=? AND actor_id=?").get(roomId, id) as { handle: string } | null;
    return alias === null ? actor : { ...actor, handle: alias.handle };
  }
  #event(event: ChatEvent, recipientUserId?: string): void {
    this.db
      .query("INSERT INTO chat_events(room_id,payload,recipient_user_id) VALUES(?,?,?)")
      .run(event.roomId, JSON.stringify(event), recipientUserId ?? null);
  }
  isMember(userId: string, roomId: string): boolean {
    return (
      this.db
        .query("SELECT 1 FROM chat_members WHERE room_id=? AND actor_id=?")
        .get(roomId, `human:${userId}`) !== null
    );
  }
  requireMember(userId: string, roomId: string): void {
    if (!this.isMember(userId, roomId)) throw new ChatError(404, "not_found");
  }
  openDirect(user: AccountUser, agent: PublishedAgent): ChatRoom {
    return this.db
      .transaction(() => {
        const actor = humanActor(user);
        this.#actor(actor);
        this.#actor({
          id: agent.id,
          kind: "agent",
          handle: agent.handle,
          displayName: agent.displayName,
          ownerAccountId: agent.ownerAccountId,
          agentId: agent.agentId,
        });
        const key = JSON.stringify([
          user.userId,
          agent.ownerAccountId,
          agent.agentId,
        ]);
        const existing = this.db
          .query("SELECT id FROM chat_rooms WHERE direct_key=?")
          .get(key) as { id: string } | null;
        if (existing !== null) return this.room(user.userId, existing.id);
        const id = crypto.randomUUID();
        this.db
          .query(
            "INSERT INTO chat_rooms(id,kind,direct_key,created_at,owner_actor_id) VALUES(?,'direct',?,?,?)",
          )
          .run(id, key, Date.now(), actor.id);
        this.db
          .query(
            "INSERT INTO chat_members(room_id,actor_id,ordinal) VALUES(?,?,0),(?,?,1)",
          )
          .run(id, actor.id, id, agent.id);
        this.#reserveHandle(id, actor);
        this.#reserveHandle(id, agent, agent.ownerDisplayName);
        this.#event({ type: "room", roomId: id });
        return this.room(user.userId, id);
      })
      .immediate();
  }
  room(userId: string, id: string): ChatRoom {
    this.requireMember(userId, id);
    const row = this.db
      .query("SELECT * FROM chat_rooms WHERE id=?")
      .get(id) as {
      id: string;
      kind: ChatRoom["kind"];
      title: string | null;
      created_at: number;
      owner_actor_id: string | null;
    };
    const members = this.roomMembers(id);
    const last = this.db
      .query(
        `SELECT m.*,run.message_id AS trigger_message_id FROM chat_messages m
         LEFT JOIN chat_runs run ON run.id=m.run_id AND run.room_id=m.room_id
         WHERE m.room_id=? ORDER BY m.sequence DESC LIMIT 1`,
      )
      .get(id) as MessageRow | null;
    return {
      id,
      kind: row.kind,
      title: row.title,
      ownerActorId: row.owner_actor_id,
      members,
      lastMessage: last === null ? null : message(last),
      lastActivityAt: last?.updated_at ?? row.created_at,
    };
  }
  rooms(userId: string): ChatRoom[] {
    return (
      this.db
        .query("SELECT room_id FROM chat_members WHERE actor_id=?")
        .all(`human:${userId}`) as { room_id: string }[]
    )
      .map((r) => this.room(userId, r.room_id))
      .sort(
        (a, b) =>
          b.lastActivityAt - a.lastActivityAt || a.id.localeCompare(b.id),
      );
  }
  roomAgent(userId: string, id: string): AgentRef {
    const actor = this.room(userId, id).members.find((a) => a.kind === "agent");
    if (actor?.ownerAccountId === undefined || actor.agentId === undefined)
      throw new ChatError(409, "agent_unavailable");
    return { ownerAccountId: actor.ownerAccountId, agentId: actor.agentId };
  }
  admit(
    user: AccountUser, roomId: string, body: string, clientKey: string, agent: PublishedAgent,
  ): { message: ChatMessage; run: ChatRun; replayed: boolean } {
    const result = this.admitMessage(user, roomId, body, clientKey, [agent]);
    if (result.runs[0] === undefined) throw new ChatError(409, "agent_unavailable");
    return { message: result.message, run: result.runs[0], replayed: result.replayed };
  }
  getMessage(id: string): ChatMessage | null {
    const row = this.db
      .query(`SELECT m.*,run.message_id AS trigger_message_id FROM chat_messages m
        LEFT JOIN chat_runs run ON run.id=m.run_id AND run.room_id=m.room_id WHERE m.id=?`)
      .get(id) as MessageRow | null;
    return row === null ? null : message(row);
  }
  getRun(id: string): ChatRun | null {
    const row = this.db
      .query("SELECT * FROM chat_runs WHERE id=?")
      .get(id) as RunRow | null;
    return row === null ? null : run(row);
  }
  static isRunActive(db: Database, id: string): boolean {
    return db.query(`SELECT 1 FROM chat_runs WHERE id=? AND status IN (${ACTIVE_STATUS_PARAMS})`)
      .get(id, ...CHAT_RUN_ACTIVE_STATUSES) !== null;
  }
  /** Terminal state and a persisted closure acknowledgment are both required. */
  static isRunClosureAcknowledged(db: Database, id: string): boolean {
    return db.query(`SELECT 1 FROM chat_runs WHERE id=? AND status IN (${TERMINAL_STATUS_PARAMS}) AND cancel_delivered=1`)
      .get(id, ...CHAT_RUN_TERMINAL_STATUSES) !== null;
  }
  activeRuns(): ChatRun[] {
    return (
      this.db
        .query(
          `SELECT * FROM chat_runs WHERE status IN (${ACTIVE_STATUS_PARAMS}) ORDER BY created_at,id`,
        )
        .all(...CHAT_RUN_ACTIVE_STATUSES) as RunRow[]
    ).map(run);
  }
  pendingCancellations(): ChatRun[] {
    return (
      this.db
        .query(
          `SELECT * FROM chat_runs WHERE status IN (${CANCELLED_OR_FAILED_STATUS_PARAMS}) AND cancel_delivered=0 ORDER BY created_at`,
        )
        .all(...CHAT_RUN_CANCELLED_OR_FAILED_STATUSES) as RunRow[]
    ).map(run);
  }
  acknowledgeCancellation(id: string): void {
    this.db
      .query(
        `UPDATE chat_runs SET cancel_delivered=1 WHERE id=? AND status IN (${CANCELLED_OR_FAILED_STATUS_PARAMS})`,
      )
      .run(id, ...CHAT_RUN_CANCELLED_OR_FAILED_STATUSES);
  }
  markRunning(id: string): void {
    this.db
      .query(
        "UPDATE chat_runs SET status='running' WHERE id=? AND status='queued'",
      )
      .run(id);
  }
  finish(id: string): void {
    this.db
      .transaction(() => {
        const current = this.getRun(id);
        if (current === null || !isChatRunActive(current.status))
          return;
        const pending = this.db
          .query(
            "SELECT * FROM chat_messages WHERE run_id=? AND state='streaming'",
          )
          .all(id) as MessageRow[];
        for (const item of pending) {
          this.db
            .query(
              "UPDATE chat_messages SET state='failed',updated_at=? WHERE id=?",
            )
            .run(Date.now(), item.id);
          this.#event({
            type: "message",
            roomId: item.room_id,
            message: this.getMessage(item.id)!,
            author: this.#getActor(item.actor_id, item.room_id),
          });
        }
        this.db
          .query("UPDATE chat_runs SET status=?,cancel_delivered=1 WHERE id=?")
          .run(pending.length ? "failed" : "completed", id);
      })
      .immediate();
  }
  fail(id: string): void {
    this.db
      .transaction(() => {
        const current = this.getRun(id);
        if (current === null || !isChatRunActive(current.status))
          return;
        this.output(id, current.cursor + 1, {
          messageKey: "platform-failure",
          body: "Agent 暂时无法完成回复，请稍后重试。",
          state: "failed",
          streamId: "platform-failure",
          streamSeq: 1,
        });
        this.cancel(id);
        this.db
          .query("UPDATE chat_runs SET status='failed' WHERE id=?")
          .run(id);
      })
      .immediate();
  }
  cancel(id: string): void {
    this.db
      .transaction(() => {
        const current = this.getRun(id);
        if (current === null || !isChatRunActive(current.status))
          return;
        this.db
          .query("UPDATE chat_runs SET status='cancelled' WHERE id=?")
          .run(id);
        const pending = this.db
          .query(
            "SELECT * FROM chat_messages WHERE run_id=? AND state='streaming'",
          )
          .all(id) as MessageRow[];
        for (const item of pending) {
          this.db
            .query(
              "UPDATE chat_messages SET state='failed',updated_at=? WHERE id=?",
            )
            .run(Date.now(), item.id);
          this.#event({
            type: "message",
            roomId: item.room_id,
            message: this.getMessage(item.id)!,
            author: this.#getActor(item.actor_id, item.room_id),
          });
        }
      })
      .immediate();
  }
  output(runId: string, sequence: number, output: WorkerChatOutput): void {
    if (
      !Number.isSafeInteger(sequence) ||
      sequence < 1 ||
      output.body.length > 64_000
    )
      throw new ChatError(400, "invalid_output");
    this.db
      .transaction(() => {
        const current = this.getRun(runId);
        if (
          current === null ||
          !isChatRunActive(current.status) ||
          sequence <= current.cursor
        )
          return;
        if (output.kind === "host_notice") {
          this.#hostNotice(current, output);
          this.db.query("UPDATE chat_runs SET cursor=? WHERE id=?").run(sequence, runId);
          return;
        }
        const id = createHash("sha256")
          .update(JSON.stringify([runId, output.messageKey]))
          .digest("hex");
        const actorId = agentActorId(current),
          old = this.getMessage(id),
          now = Date.now();
        if (old === null) {
          this.db
            .query(
              "INSERT INTO chat_messages(id,room_id,actor_id,body,state,stream_seq,created_at,updated_at,run_id) VALUES(?,?,?,?,?,?,?,?,?)",
            )
            .run(
              id,
              current.roomId,
              actorId,
              output.body,
              output.state,
              output.streamSeq,
              now,
              now,
              runId,
            );
          this.#event({
            type: "message",
            roomId: current.roomId,
            message: this.getMessage(id)!,
            author: this.#getActor(actorId, current.roomId),
          });
        } else if (
          output.streamSeq > old.streamSeq &&
          old.state === "streaming"
        ) {
          this.db
            .query(
              "UPDATE chat_messages SET body=?,state=?,stream_seq=?,updated_at=? WHERE id=?",
            )
            .run(output.body, output.state, output.streamSeq, now, id);
        }
        if (
          old === null ||
          (old.state === "streaming" && output.streamSeq > old.streamSeq)
        ) {
          if (output.state === "published") {
            this.db.query("INSERT OR IGNORE INTO chat_publications(message_id) VALUES(?)").run(id);
          }
          this.#event({
            type: "stream",
            roomId: current.roomId,
            messageId: id,
            body: output.body,
            state: output.state,
            authorActorId: actorId,
            runId,
            triggerMessageId: current.messageId,
            streamId: output.streamId,
            streamSeq: output.streamSeq,
          });
        }
        this.db
          .query("UPDATE chat_runs SET cursor=? WHERE id=?")
          .run(sequence, runId);
      })
      .immediate();
  }
  /**
   * A worker host notice (a robot push confirmation prompt or the answer to a
   * confirmation command) for the run's initiator, in direct and group rooms
   * alike. It is not a room message: it never enters `messages`, room
   * snapshots or relays. Only push-intent runs may carry one.
   */
  #hostNotice(current: ChatRun, output: WorkerChatOutput): void {
    const recipient = current.initiatorUserId;
    if (current.pushIntent === undefined || recipient === undefined) return;
    const id = createHash("sha256").update(JSON.stringify([current.runId, output.messageKey])).digest("hex");
    if (this.db.query("SELECT 1 FROM chat_host_notices WHERE id=?").get(id) !== null) return;
    const now = Date.now();
    this.db.query(`INSERT INTO chat_host_notices(id,room_id,run_id,recipient_user_id,trigger_message_id,body,created_at)
      VALUES(?,?,?,?,?,?,?)`).run(id, current.roomId, current.runId, recipient, current.messageId, output.body, now);
    this.#event({ type: "host_notice", roomId: current.roomId, notice: {
      id, roomId: current.roomId, runId: current.runId, triggerMessageId: current.messageId, body: output.body, createdAt: now,
    } }, recipient);
  }
  /** The member's own host notices in a room, newest last (at most 50). */
  notices(userId: string, roomId: string): ChatHostNotice[] {
    this.requireMember(userId, roomId);
    return (this.db.query(`SELECT * FROM (SELECT id,room_id,run_id,trigger_message_id,body,created_at FROM chat_host_notices
      WHERE room_id=? AND recipient_user_id=? ORDER BY created_at DESC,id LIMIT 50) ORDER BY created_at,id`)
      .all(roomId, userId) as Array<{ id: string; room_id: string; run_id: string; trigger_message_id: string; body: string; created_at: number }>)
      .map((row) => ({ id: row.id, roomId: row.room_id, runId: row.run_id, triggerMessageId: row.trigger_message_id, body: row.body, createdAt: row.created_at }));
  }
  messages(
    userId: string,
    roomId: string,
    before?: string,
    limit = 50,
  ): {
    messages: (ChatMessage & { author: ChatActor })[];
    nextBefore: string | null;
  } {
    this.requireMember(userId, roomId);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new ChatError(400, "invalid_limit");
    let upper = Number.MAX_SAFE_INTEGER;
    if (before !== undefined) {
      const cursor = this.db
        .query("SELECT sequence FROM chat_messages WHERE room_id=? AND id=?")
        .get(roomId, before) as { sequence: number } | null;
      if (cursor === null) throw new ChatError(400, "invalid_cursor");
      upper = cursor.sequence;
    }
    const rows = this.db
      .query(
        `SELECT m.*,run.message_id AS trigger_message_id FROM chat_messages m
         LEFT JOIN chat_runs run ON run.id=m.run_id AND run.room_id=m.room_id
         WHERE m.room_id=? AND m.sequence<? ORDER BY m.sequence DESC LIMIT ?`,
      )
      .all(roomId, upper, limit + 1) as MessageRow[];
    const hasMore = rows.length > limit,
      selected = rows.slice(0, limit).reverse();
    return {
      messages: selected.map((r) => ({
        ...message(r),
        author: this.#getActor(r.actor_id, r.room_id),
      })),
      nextBefore: hasMore ? selected[0]!.id : null,
    };
  }
  eventCursor(): number {
    return (
      this.db
        .query("SELECT COALESCE(MAX(sequence),0) AS cursor FROM chat_events")
        .get() as { cursor: number }
    ).cursor;
  }
  events(
    userId: string,
    after: number,
    limit = 200,
  ): { sequence: number; event: ChatEvent }[] {
    return (
      this.db
        .query(
          `SELECT e.sequence,e.payload FROM chat_events e WHERE e.sequence>? AND
          (e.recipient_user_id=? OR (e.recipient_user_id IS NULL AND EXISTS(SELECT 1 FROM chat_members m WHERE m.room_id=e.room_id AND m.actor_id=?)))
          ORDER BY e.sequence LIMIT ?`,
        )
        .all(after, userId, `human:${userId}`, limit) as {
        sequence: number;
        payload: string;
      }[]
    ).map((r) => ({
      sequence: r.sequence,
      event: JSON.parse(r.payload) as ChatEvent,
    }));
  }
}

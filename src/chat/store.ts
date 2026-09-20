import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { AccountUser } from "../accounts/store.ts";
import {
  agentActorId,
  ChatError,
  humanActor,
  type AgentRef,
  type ChatActor,
  type ChatEvent,
  type ChatMessage,
  type ChatRoom,
  type ChatRun,
  type PublishedAgent,
  type WorkerChatOutput,
} from "./model.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chat_actors(id TEXT PRIMARY KEY, payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS chat_rooms(id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('direct','group')),
 direct_key TEXT UNIQUE, title TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS chat_members(room_id TEXT NOT NULL, actor_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
 PRIMARY KEY(room_id,actor_id));
CREATE TABLE IF NOT EXISTS chat_messages(sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
 room_id TEXT NOT NULL, actor_id TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL,
 stream_seq INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
 requester_id TEXT, client_key TEXT, run_id TEXT, UNIQUE(room_id,requester_id,client_key));
CREATE INDEX IF NOT EXISTS chat_messages_room ON chat_messages(room_id,sequence);
CREATE TABLE IF NOT EXISTS chat_runs(id TEXT PRIMARY KEY, room_id TEXT NOT NULL, message_id TEXT UNIQUE NOT NULL,
 owner_id TEXT NOT NULL, agent_id TEXT NOT NULL, agent_revision INTEGER NOT NULL,
 author TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, status TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, cancel_delivered INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS chat_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL, payload TEXT NOT NULL);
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
}
function message(row: MessageRow): ChatMessage {
  return {
    id: row.id,
    roomId: row.room_id,
    actorId: row.actor_id,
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
  };
}

export class ChatStore {
  constructor(readonly db: Database) {
    db.exec(SCHEMA);
  }
  #actor(actor: ChatActor): void {
    this.db
      .query(
        "INSERT INTO chat_actors(id,payload) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
      )
      .run(actor.id, JSON.stringify(actor));
  }
  #getActor(id: string): ChatActor {
    const row = this.db
      .query("SELECT payload FROM chat_actors WHERE id=?")
      .get(id) as { payload: string } | null;
    if (row === null) throw new ChatError(404, "not_found");
    return JSON.parse(row.payload) as ChatActor;
  }
  #event(event: ChatEvent): void {
    this.db
      .query("INSERT INTO chat_events(room_id,payload) VALUES(?,?)")
      .run(event.roomId, JSON.stringify(event));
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
            "INSERT INTO chat_rooms(id,kind,direct_key,created_at) VALUES(?,'direct',?,?)",
          )
          .run(id, key, Date.now());
        this.db
          .query(
            "INSERT INTO chat_members(room_id,actor_id,ordinal) VALUES(?,?,0),(?,?,1)",
          )
          .run(id, actor.id, id, agent.id);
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
    };
    const members = (
      this.db
        .query(
          "SELECT a.payload FROM chat_members m JOIN chat_actors a ON a.id=m.actor_id WHERE m.room_id=? ORDER BY m.ordinal",
        )
        .all(id) as { payload: string }[]
    ).map((a) => JSON.parse(a.payload) as ChatActor);
    const last = this.db
      .query(
        "SELECT * FROM chat_messages WHERE room_id=? ORDER BY sequence DESC LIMIT 1",
      )
      .get(id) as MessageRow | null;
    return {
      id,
      kind: row.kind,
      title: row.title,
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
    user: AccountUser,
    roomId: string,
    body: string,
    clientKey: string,
    agent: PublishedAgent,
  ): { message: ChatMessage; run: ChatRun; replayed: boolean } {
    if (
      !body.trim() ||
      body.length > 64_000 ||
      !clientKey ||
      clientKey.length > 200
    )
      throw new ChatError(400, "invalid_request");
    return this.db
      .transaction(() => {
        const ref = this.roomAgent(user.userId, roomId);
        if (
          ref.agentId !== agent.agentId ||
          ref.ownerAccountId !== agent.ownerAccountId
        )
          throw new ChatError(403, "agent_unavailable");
        const old = this.db
          .query(
            "SELECT * FROM chat_messages WHERE room_id=? AND requester_id=? AND client_key=?",
          )
          .get(roomId, user.userId, clientKey) as MessageRow | null;
        if (old !== null) {
          if (old.body !== body)
            throw new ChatError(409, "idempotency_conflict");
          return {
            message: message(old),
            run: run(
              this.db
                .query("SELECT * FROM chat_runs WHERE message_id=?")
                .get(old.id) as RunRow,
            ),
            replayed: true,
          };
        }
        const author = humanActor(user);
        this.#actor(author);
        const id = crypto.randomUUID(),
          runId = crypto.randomUUID(),
          now = Date.now();
        this.db
          .query(
            "INSERT INTO chat_messages(id,room_id,actor_id,body,state,created_at,updated_at,requester_id,client_key) VALUES(?,?,?,?,'published',?,?,?,?)",
          )
          .run(id, roomId, author.id, body, now, now, user.userId, clientKey);
        this.db
          .query(
            "INSERT INTO chat_runs(id,room_id,message_id,owner_id,agent_id,agent_revision,author,body,created_at,status) VALUES(?,?,?,?,?,?,?,?,?,'queued')",
          )
          .run(
            runId,
            roomId,
            id,
            agent.ownerAccountId,
            agent.agentId,
            agent.revision,
            JSON.stringify(author),
            body,
            now,
          );
        const created = this.getMessage(id)!;
        this.#event({ type: "message", roomId, message: created, author });
        return { message: created, run: this.getRun(runId)!, replayed: false };
      })
      .immediate();
  }
  getMessage(id: string): ChatMessage | null {
    const row = this.db
      .query("SELECT * FROM chat_messages WHERE id=?")
      .get(id) as MessageRow | null;
    return row === null ? null : message(row);
  }
  getRun(id: string): ChatRun | null {
    const row = this.db
      .query("SELECT * FROM chat_runs WHERE id=?")
      .get(id) as RunRow | null;
    return row === null ? null : run(row);
  }
  activeRuns(): ChatRun[] {
    return (
      this.db
        .query(
          "SELECT * FROM chat_runs WHERE status IN ('queued','running') ORDER BY created_at,id",
        )
        .all() as RunRow[]
    ).map(run);
  }
  pendingCancellations(): ChatRun[] {
    return (
      this.db
        .query(
          "SELECT * FROM chat_runs WHERE status IN ('cancelled','failed') AND cancel_delivered=0 ORDER BY created_at",
        )
        .all() as RunRow[]
    ).map(run);
  }
  acknowledgeCancellation(id: string): void {
    this.db
      .query(
        "UPDATE chat_runs SET cancel_delivered=1 WHERE id=? AND status IN ('cancelled','failed')",
      )
      .run(id);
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
        if (current === null || !["queued", "running"].includes(current.status))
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
            author: this.#getActor(item.actor_id),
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
        if (current === null || !["queued", "running"].includes(current.status))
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
        if (current === null || !["queued", "running"].includes(current.status))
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
            author: this.#getActor(item.actor_id),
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
          !["queued", "running"].includes(current.status) ||
          sequence <= current.cursor
        )
          return;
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
            author: this.#getActor(actorId),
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
          this.#event({
            type: "stream",
            roomId: current.roomId,
            messageId: id,
            body: output.body,
            state: output.state,
            authorActorId: actorId,
            runId,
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
        "SELECT * FROM chat_messages WHERE room_id=? AND sequence<? ORDER BY sequence DESC LIMIT ?",
      )
      .all(roomId, upper, limit + 1) as MessageRow[];
    const hasMore = rows.length > limit,
      selected = rows.slice(0, limit).reverse();
    return {
      messages: selected.map((r) => ({
        ...message(r),
        author: this.#getActor(r.actor_id),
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
          "SELECT e.sequence,e.payload FROM chat_events e JOIN chat_members m ON m.room_id=e.room_id WHERE m.actor_id=? AND e.sequence>? ORDER BY e.sequence LIMIT ?",
        )
        .all(`human:${userId}`, after, limit) as {
        sequence: number;
        payload: string;
      }[]
    ).map((r) => ({
      sequence: r.sequence,
      event: JSON.parse(r.payload) as ChatEvent,
    }));
  }
}

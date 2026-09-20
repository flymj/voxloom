import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ChatStore } from "../src/chat/store.ts";
import type { ChatRun, PublishedAgent } from "../src/chat/model.ts";

const dbs: Database[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });
const alice = { userId: "alice", username: "alice", displayName: "Alice", enabled: true };
const bob = { userId: "bob", username: "bob", displayName: "Bob", enabled: true };
const carol = { userId: "carol", username: "carol", displayName: "Carol", enabled: true };
const agent = (id = "helper", owner = "alice"): PublishedAgent => ({
  id: `agent:${owner}:${id}`, kind: "agent", handle: `agent:${owner}:${id}`, displayName: id,
  ownerAccountId: owner, agentId: id, ownerDisplayName: owner, pzoneAccess: "public", online: true, revision: 1,
});
function fixture() { const db = new Database(":memory:"); dbs.push(db); return new ChatStore(db); }
function answer(store: ChatStore, run: ChatRun, body: string) {
  store.output(run.runId, 1, { messageKey: "reply", body, state: "published", streamId: "reply", streamSeq: 1 });
  store.finish(run.runId);
  return store.messages(run.initiatorUserId!, run.roomId).messages.at(-1)!;
}

test("groups share authored history, assign stable mention handles and restrict management to their creator", () => {
  const store = fixture(), a = agent(), b = agent("second"), c = agent("third", "carol");
  const room = store.createGroup(bob, { title: "Design", humans: [carol], agents: [a, b] });
  expect(room.ownerActorId).toBe("human:bob");
  expect(room.members.map(m => m.handle)).toEqual(["bob", "carol", "helper", "second"]);
  expect(store.rooms("alice")).toEqual([]);
  store.admitMessage(carol, room.id, "Human conversation", "one", []);
  expect(store.messages("bob", room.id).messages[0]).toMatchObject({ actorId: "human:carol", body: "Human conversation" });
  expect(() => store.renameRoom("carol", room.id, "Stolen")).toThrow("room_owner_required");
  expect(() => store.addMembers("carol", room.id, { humans: [alice] })).toThrow("room_owner_required");
  expect(store.renameRoom("bob", room.id, "Renamed").title).toBe("Renamed");
  store.removeMember("bob", room.id, a.id);
  store.addMembers("bob", room.id, { agents: [c, a], humans: [alice] });
  expect(store.room("bob", room.id).members.filter(m => m.kind === "agent").map(m => m.handle)).toEqual(["second", "third", "helper"]);
  expect(store.messages("alice", room.id).messages[0]?.body).toBe("Human conversation");
  expect(() => store.addMembers("bob", room.id, { humans: [{ ...alice, userId: "conflict", username: "helper" }] })).toThrow("mention_handle_conflict");
  store.removeMember("bob", room.id, "human:carol");
  expect(() => store.messages("carol", room.id)).toThrow("not_found");
  expect(JSON.stringify(store.events("carol", 0))).not.toContain("Human conversation");
  expect(() => store.removeMember("bob", room.id, "human:bob")).toThrow("room_owner_required");
});

test("group publication rejects private agents without changing private direct rooms", () => {
  const store = fixture(), privateAgent = { ...agent(), pzoneAccess: "private" as const };
  expect(() => store.createGroup(alice, { title: "Private leak", humans: [bob], agents: [privateAgent] })).toThrow("public_agent_required");
  const room = store.createGroup(alice, { title: "Group", humans: [], agents: [] });
  expect(() => store.addMembers("alice", room.id, { agents: [privateAgent] })).toThrow("public_agent_required");
  const direct = store.openDirect(alice, privateAgent);
  store.admit(alice, direct.id, "private", "one", privateAgent);
  expect(() => store.addMembers("alice", direct.id, { humans: [bob] })).toThrow("group_room_required");
  expect(store.messages("alice", room.id).messages).toEqual([]);
});

test("one human message fans out across same-owner and foreign agents with immutable complete room context", () => {
  const store = fixture(), a = agent(), b = agent("second"), c = agent("third", "carol");
  const room = store.createGroup(bob, { title: "Discussion", humans: [carol], agents: [a, b, c] });
  store.admitMessage(carol, room.id, "Shared detail", "quiet", []);
  const sent = store.admitMessage(bob, room.id, "@helper @second @third compare", "one", [a, b, c]);
  expect(sent.runs).toHaveLength(3);
  expect(new Set(sent.runs.map(r => r.messageId)).size).toBe(1);
  expect(new Set(sent.runs.map(r => r.chainId)).size).toBe(1);
  expect(sent.runs[1]).toMatchObject({ initiatorUserId: "bob", author: { id: "human:bob" }, roomKind: "group" });
  expect(sent.runs[1]!.context!.messages.map(m => m.body)).toEqual(["Shared detail", "@helper @second @third compare"]);
  store.admitMessage(carol, room.id, "Future detail", "future", []);
  expect(store.getRun(sent.runs[1]!.runId)!.context!.messages.map(m => m.body)).toEqual(["Shared detail", "@helper @second @third compare"]);
  const replay = store.admitMessage(bob, room.id, "@helper @second @third compare", "one", []);
  expect(replay.replayed).toBe(true);
  expect(replay.runs.map(r => r.runId)).toEqual(sent.runs.map(r => r.runId));
  expect(() => store.admitMessage(bob, room.id, "changed", "one", [a])).toThrow("idempotency_conflict");
});

test("published agent mentions relay exactly once with real author and original human authority", () => {
  const store = fixture(), a = agent(), b = agent("second");
  const room = store.createGroup(bob, { title: "Discussion", humans: [], agents: [a, b] });
  const first = store.admitMessage(bob, room.id, "@helper discuss", "one", [a]).runs[0]!;
  store.output(first.runId, 1, { messageKey: "reply", body: "@second partial", state: "streaming", streamId: "reply", streamSeq: 1 });
  expect(store.pendingRelays()).toEqual([]);
  store.output(first.runId, 2, { messageKey: "reply", body: "@second final", state: "published", streamId: "reply", streamSeq: 2 });
  store.finish(first.runId);
  const pending = store.pendingRelays();
  expect(pending).toHaveLength(1);
  const runs = store.relay(pending[0]!.message.id, [a, b]);
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({ author: { id: a.id, kind: "agent", handle: "helper" }, initiatorUserId: "bob", chainId: first.chainId, agentId: b.agentId });
  expect(runs[0]!.context!.messages.map(m => m.body)).toEqual(["@helper discuss", "@second final"]);
  expect(store.relay(pending[0]!.message.id, [b])).toEqual([]);
  expect(new ChatStore(store.db).pendingRelays()).toEqual([]);
});

test("removing humans or agents cancels their admitted work before any late publication and survives rejoin", () => {
  const store = fixture(), a = agent(), b = agent("second");
  const room = store.createGroup(bob, { title: "Group", humans: [carol], agents: [a, b] });
  const sent = store.admitMessage(carol, room.id, "@helper @second go", "one", [a, b]);
  store.removeMember("bob", room.id, a.id);
  expect(store.getRun(sent.runs[0]!.runId)?.status).toBe("cancelled");
  expect(store.runAllowed(sent.runs[0]!)).toBe(false);
  expect(store.runAllowed(sent.runs[1]!)).toBe(true);
  store.addMembers("bob", room.id, { agents: [a] });
  expect(store.runAllowed(sent.runs[0]!)).toBe(false);
  store.removeMember("bob", room.id, "human:carol");
  expect(store.getRun(sent.runs[1]!.runId)?.status).toBe("cancelled");
  store.addMembers("bob", room.id, { humans: [carol] });
  store.output(sent.runs[1]!.runId, 1, { messageKey: "late", body: "Must not publish", state: "published", streamId: "late", streamSeq: 1 });
  expect(store.messages("bob", room.id).messages.map(m => m.body)).toEqual(["@helper @second go"]);
});

test("any human member can stop chains including completed runs awaiting relay; new human messages start fresh", () => {
  const store = fixture(), a = agent(), b = agent("second");
  const room = store.createGroup(bob, { title: "Group", humans: [carol], agents: [a, b] });
  const run = store.admitMessage(bob, room.id, "@helper start", "one", [a]).runs[0]!;
  const reply = answer(store, run, "@second continue");
  store.stop("carol", room.id);
  expect(new ChatStore(store.db).relay(reply.id, [b])).toEqual([]);
  const next = store.admitMessage(carol, room.id, "@helper new question", "two", [a]).runs[0]!;
  expect(next.chainId).not.toBe(run.chainId);
  expect(store.runAllowed(next)).toBe(true);
});

test("agent loops cannot exceed the durable per-agent or chain budgets", () => {
  const store = fixture(), agents = [agent("a"), agent("b"), agent("c"), agent("d"), agent("e")];
  const room = store.createGroup(bob, { title: "Group", humans: [], agents });
  let run = store.admitMessage(bob, room.id, "start", "one", [agents[0]!]).runs[0]!;
  const chain = run.chainId!;
  for (let index = 1; index < 12; index++) {
    const reply = answer(store, run, `next ${index}`);
    const next = store.relay(reply.id, [agents[index % 4]!]);
    expect(next).toHaveLength(1);
    run = next[0]!;
  }
  expect(store.relay(answer(store, run, "budget reached").id, [agents[4]!])).toEqual([]);
  expect((store.db.query("SELECT count(*) AS count FROM chat_runs WHERE chain_id=?").get(chain) as { count: number }).count).toBe(12);
  const second = store.admitMessage(bob, room.id, "new start", "two", [agents[0]!]).runs[0]!;
  run = second;
  for (let index = 1; index < 6; index++) run = store.relay(answer(store, run, "next").id, [agents[index % 2]!])[0]!;
  expect(store.relay(answer(store, run, "per agent reached").id, [agents[0]!])).toEqual([]);
});

test("complete history overflow refuses agent admission without silently dropping history", () => {
  const store = fixture(), a = agent();
  const room = store.createGroup(bob, { title: "Large", humans: [], agents: [a] });
  for (let i = 0; i < 5; i++) store.admitMessage(bob, room.id, "x".repeat(60_000), `quiet-${i}`, []);
  expect(() => store.admitMessage(bob, room.id, "@helper read everything", "trigger", [a])).toThrow("room_context_too_large");
  expect(store.activeRuns()).toEqual([]);
  expect(store.messages("bob", room.id).messages).toHaveLength(5);
});

test("removed humans receive a durable targeted removal event without old or new room messages", () => {
  const store = fixture(), a = agent();
  const room = store.createGroup(bob, { title: "Group", humans: [carol], agents: [a] });
  store.admitMessage(bob, room.id, "before removal", "before", []);
  const cursor = store.eventCursor();
  store.removeMember("bob", room.id, "human:carol");
  store.admitMessage(bob, room.id, "after removal", "after", []);
  expect(store.events("carol", cursor).map(item => item.event)).toEqual([{ type: "room_removed", roomId: room.id }]);
  expect(store.events("alice", cursor)).toEqual([]);
  expect(store.events("bob", cursor).some(item => item.event.type === "room_removed")).toBe(false);
});

test("only completed Agent runs can trigger relays and failed runs cannot trigger them", () => {
  const store = fixture(), a = agent(), b = agent("second");
  const room = store.createGroup(bob, { title: "Group", humans: [], agents: [a, b] });
  const run = store.admitMessage(bob, room.id, "@helper go", "one", [a]).runs[0]!;
  store.output(run.runId, 1, { messageKey: "intermediate", body: "@second continue", state: "published", streamId: "reply", streamSeq: 1 });
  expect(store.pendingRelays()).toEqual([]);
  const message = store.messages("bob", room.id).messages.at(-1)!;
  expect(store.relay(message.id, [b])).toEqual([]);
  store.finish(run.runId);
  expect(store.pendingRelays()).toHaveLength(1);
  expect(store.relay(message.id, [b])).toHaveLength(1);
});

test("stop reports cancelled active runs but does not count completed work", () => {
  const store = fixture(), a = agent(), b = agent("second");
  const room = store.createGroup(bob, { title: "Group", humans: [], agents: [a, b] });
  const sent = store.admitMessage(bob, room.id, "@helper @second go", "one", [a, b]);
  answer(store, sent.runs[0]!, "done");
  expect(store.stop("bob", room.id)).toBe(1);
  expect(store.stop("bob", room.id)).toBe(0);
});

test("direct invocations also carry canonical complete room context without copying another room", () => {
  const store = fixture(), a = agent();
  const direct = store.openDirect(bob, a), other = store.openDirect(carol, a);
  store.admit(carol, other.id, "Other private history", "other", a);
  const first = store.admit(bob, direct.id, "Remember detail", "one", a).run;
  answer(store, first, "I remember");
  const next = store.admit(bob, direct.id, "What was it?", "two", a).run;
  expect(next.context?.kind).toBe("direct");
  expect(next.context?.messages.map(message => message.body)).toEqual(["Remember detail", "I remember", "What was it?"]);
});

test("legacy direct databases migrate without losing cancellation state, history or worker replay identity", () => {
  const db = new Database(":memory:"); dbs.push(db);
  db.exec(`CREATE TABLE chat_rooms(id TEXT PRIMARY KEY, kind TEXT NOT NULL, direct_key TEXT UNIQUE, title TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE chat_runs(id TEXT PRIMARY KEY,room_id TEXT NOT NULL,message_id TEXT UNIQUE NOT NULL,
      owner_id TEXT NOT NULL,agent_id TEXT NOT NULL,agent_revision INTEGER NOT NULL,author TEXT NOT NULL,body TEXT NOT NULL,
      created_at INTEGER NOT NULL,status TEXT NOT NULL,cursor INTEGER NOT NULL DEFAULT 0,cancel_delivered INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE chat_messages(sequence INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,room_id TEXT NOT NULL,
      actor_id TEXT NOT NULL,body TEXT NOT NULL,state TEXT NOT NULL,stream_seq INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,requester_id TEXT,client_key TEXT,run_id TEXT,UNIQUE(room_id,requester_id,client_key));
    CREATE TABLE chat_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL, payload TEXT NOT NULL);`);
  const author = { id: "human:bob", kind: "human" as const, handle: "bob", displayName: "Bob" };
  db.query("INSERT INTO chat_rooms VALUES(?,'direct',?,NULL,?)").run("legacy-room", JSON.stringify(["bob", "alice", "helper"]), 1);
  db.query("INSERT INTO chat_runs VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run("legacy-run", "legacy-room", "legacy-message", "alice", "helper", 1, JSON.stringify(author), "Old message", 1, "cancelled", 12, 0);
  db.query("INSERT INTO chat_messages(id,room_id,actor_id,body,state,created_at,updated_at,requester_id,client_key) VALUES(?,?,?,?,'published',1,1,?,?)")
    .run("legacy-message", "legacy-room", author.id, "Old message", "bob", "old-key");
  const store = new ChatStore(db);
  db.query("INSERT INTO chat_actors VALUES(?,?),(?,?)").run(author.id, JSON.stringify(author), agent().id, JSON.stringify(agent()));
  db.query("INSERT INTO chat_members VALUES(?,?,0),(?,?,1)").run("legacy-room", author.id, "legacy-room", agent().id);
  // Reopen after all pre-existing rows are present, as on an actual persisted database.
  const reopened = new ChatStore(db);
  const legacy = reopened.getRun("legacy-run")!;
  expect(legacy).toEqual({ runId: "legacy-run", roomId: "legacy-room", messageId: "legacy-message", ownerAccountId: "alice", agentId: "helper",
    agentRevision: 1, author, body: "Old message", createdAt: 1, status: "cancelled", cursor: 12 });
  expect(reopened.pendingCancellations()).toEqual([legacy]);
  expect(reopened.replayMessage("bob", "legacy-room", "Old message", "old-key")?.runs).toEqual([legacy]);
  expect(reopened.openDirect(bob, agent()).id).toBe("legacy-room");
  const followup = reopened.admit(bob, "legacy-room", "After upgrade", "upgraded", agent()).run;
  expect(followup.context?.messages.map(item => item.body)).toEqual(["Old message", "After upgrade"]);
  const group = reopened.createGroup(bob, { title: "New room", humans: [], agents: [agent(), agent("second")] });
  expect(reopened.admitMessage(bob, group.id, "@helper @second go", "new-key", [agent(), agent("second")]).runs).toHaveLength(2);
  expect(reopened.messages("bob", "legacy-room").messages.map(item => item.body)).toEqual(["Old message", "After upgrade"]);
});

test("oversized relay history stops durably with a visible failure and never silently truncates", () => {
  const store = fixture(), a = agent(), b = agent("second");
  const room = store.createGroup(bob, { title: "Large", humans: [], agents: [a, b] });
  for (let i = 0; i < 4; i++) store.admitMessage(bob, room.id, "x".repeat(60_000), `quiet-${i}`, []);
  const run = store.admitMessage(bob, room.id, "@helper review", "trigger", [a]).runs[0]!;
  expect(run.context?.messages).toHaveLength(5);
  const response = answer(store, run, `@second ${"y".repeat(60_000)}`);
  expect(store.relay(response.id, [b])).toEqual([]);
  expect(store.activeRuns()).toEqual([]);
  expect(store.messages("bob", room.id).messages.at(-1)).toMatchObject({ state: "failed" });
  expect(store.messages("bob", room.id).messages.at(-1)?.body).toContain("完整历史");
  const reopened = new ChatStore(store.db);
  expect(reopened.pendingRelays()).toEqual([]);
  expect(reopened.relay(response.id, [b])).toEqual([]);
  expect(reopened.messages("bob", room.id).messages).toHaveLength(7);
});

test("canonical context includes earlier history and departed authors but excludes failed, streaming and other rooms", () => {
  const store = fixture(), a = agent(), b = agent("second");
  const room = store.createGroup(bob, { title: "Shared", humans: [carol], agents: [a, b] });
  store.admitMessage(carol, room.id, "Departed author detail", "quiet", []);
  const pending = store.admitMessage(bob, room.id, "@helper work", "one", [a]).runs[0]!;
  store.output(pending.runId, 1, { messageKey: "partial", body: "Unfinished secret", state: "streaming", streamId: "partial", streamSeq: 1 });
  store.removeMember("bob", room.id, "human:carol");
  const next = store.admitMessage(bob, room.id, "@second use full history", "two", [b]).runs[0]!;
  expect(next.context?.messages.map(item => item.body)).toEqual(["Departed author detail", "@helper work", "@second use full history"]);
  expect(next.context?.messages[0]?.author.id).toBe("human:carol");
  expect(next.context?.members.some(member => member.id === "human:carol")).toBe(false);
});

test("relay context includes human messages published during the triggering Agent stream", () => {
  const store = fixture(), a = agent(), b = agent("second");
  const room = store.createGroup(bob, { title: "Streaming discussion", humans: [carol], agents: [a, b] });
  const source = store.admitMessage(bob, room.id, "@helper review", "one", [a]).runs[0]!;
  store.output(source.runId, 1, { messageKey: "reply", body: "Working", state: "streaming", streamId: "reply", streamSeq: 1 });
  store.admitMessage(carol, room.id, "Important detail while A is typing", "during", []);
  store.output(source.runId, 2, { messageKey: "reply", body: "@second use the new detail", state: "published", streamId: "reply", streamSeq: 2 });
  store.finish(source.runId);
  const trigger = store.pendingRelays()[0]!.message;
  const next = store.relay(trigger.id, [b])[0]!;
  expect(next.context?.messages.map(message => message.body)).toEqual([
    "@helper review", "Important detail while A is typing", "@second use the new detail",
  ]);
  expect(next.context?.messages.at(-1)?.id).toBe(trigger.id);
  store.admitMessage(carol, room.id, "Published after the trigger", "later", []);
  expect(store.getRun(next.runId)?.context?.messages.map(message => message.body)).toEqual([
    "@helper review", "Important detail while A is typing", "@second use the new detail",
  ]);
});

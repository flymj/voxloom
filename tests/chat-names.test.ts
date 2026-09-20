import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ChatStore } from "../src/chat/store.ts";
import type { ChatActor, PublishedAgent } from "../src/chat/model.ts";

const dbs: Database[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });
const user = { userId: "user", username: "reader", displayName: "Reader", enabled: true };
function agent(agentId: string, displayName: string, ownerDisplayName = "作者甲", ownerAccountId = "owner"): PublishedAgent {
  return { id: `agent:${ownerAccountId}:${agentId}`, kind: "agent", handle: `agent:${ownerAccountId}:${agentId}`, displayName,
    ownerAccountId, agentId, ownerDisplayName, pzoneAccess: "public", online: true, revision: 1 };
}
function fixture() { const db = new Database(":memory:"); dbs.push(db); return new ChatStore(db); }
function agents(store: ChatStore, roomId: string): ChatActor[] { return store.room("user", roomId).members.filter(member => member.kind === "agent"); }

test("new group and direct handles preserve Agent names, Chinese, spaces and punctuation", () => {
  const store = fixture(), named = agent("architect", "  中文 架构师（审阅版）!  ");
  const group = store.createGroup(user, { title: "Names", humans: [], agents: [named] });
  const direct = store.openDirect(user, named);
  expect(agents(store, group.id)[0]?.handle).toBe("中文 架构师（审阅版）!");
  expect(agents(store, direct.id)[0]?.handle).toBe("中文 架构师（审阅版）!");
  const run = store.admitMessage(user, group.id, "Please review", "one", [named]).runs[0]!;
  expect(run.context?.members.find(member => member.kind === "agent")?.handle).toBe("中文 架构师（审阅版）!");
});

test("only later colliding Agents receive readable owner qualifiers and numeric disambiguation", () => {
  const store = fixture();
  const first = agent("first", "审阅者"), second = agent("second", "审阅者", "作者乙", "other");
  const third = agent("third", "审阅者", "作者乙", "other"), fourth = agent("fourth", "审阅者", "作者乙", "other");
  const room = store.createGroup(user, { title: "Names", humans: [], agents: [first, second, third] });
  expect(agents(store, room.id).map(member => member.handle)).toEqual(["审阅者", "审阅者 (作者乙)", "审阅者 (作者乙) #2"]);
  store.removeMember("user", room.id, first.id);
  store.addMembers("user", room.id, { agents: [fourth, first] });
  expect(agents(store, room.id).map(member => member.handle)).toEqual(["审阅者 (作者乙)", "审阅者 (作者乙) #2", "审阅者 (作者乙) #3", "审阅者"]);
  expect(agents(new ChatStore(store.db), room.id).map(member => member.handle)).toEqual(["审阅者 (作者乙)", "审阅者 (作者乙) #2", "审阅者 (作者乙) #3", "审阅者"]);
});

test("Agent names never displace human handles and readable disambiguation stays within 264 characters", () => {
  const store = fixture(), named = agent("collision", "reader");
  const group = store.createGroup(user, { title: "Names", humans: [], agents: [named] });
  const direct = store.openDirect(user, named);
  expect(agents(store, group.id)[0]?.handle).toBe("reader (作者甲)");
  expect(agents(store, direct.id)[0]?.handle).toBe("reader (作者甲)");
  const longName = "设".repeat(120), longOwner = "名".repeat(200);
  store.addMembers("user", group.id, { agents: [agent("long-first", longName), agent("long-second", longName, longOwner), agent("long-third", longName, longOwner)] });
  const handles = agents(store, group.id).slice(1).map(member => member.handle);
  expect(handles.every(handle => handle.startsWith(longName) && handle.length <= 264)).toBe(true);
  expect(new Set(handles).size).toBe(3);
  expect(() => store.addMembers("user", group.id, { humans: [{ ...user, userId: "late-human", username: longName }] })).toThrow("mention_handle_conflict");
});

function legacyHandles(store: ChatStore): void {
  // Recreate the exact pre-name-migration table, retaining retired reservations.
  store.db.exec(`ALTER TABLE chat_member_handles RENAME TO current_handles;
    CREATE TABLE chat_member_handles(room_id TEXT NOT NULL,actor_id TEXT NOT NULL,handle TEXT NOT NULL,
      PRIMARY KEY(room_id,actor_id),UNIQUE(room_id,handle));
    INSERT INTO chat_member_handles(room_id,actor_id,handle) SELECT room_id,actor_id,handle FROM current_handles;
    DROP TABLE current_handles;`);
}

test("one-time migration renames active and retired aliases without changing messages or persisted run snapshots", () => {
  const store = fixture(), first = agent("first", "原始名字"), retired = agent("retired", "原始名字", "已退作者", "retired-owner");
  const room = store.createGroup(user, { title: "Existing", humans: [], agents: [first, retired] });
  const run = store.admitMessage(user, room.id, "@a1 review", "old", [first]).runs[0]!;
  store.removeMember("user", room.id, retired.id);
  legacyHandles(store);
  store.db.query("UPDATE chat_member_handles SET handle=? WHERE room_id=? AND actor_id=?").run("a1", room.id, first.id);
  store.db.query("UPDATE chat_member_handles SET handle=? WHERE room_id=? AND actor_id=?").run("a2", room.id, retired.id);
  const oldContext = { ...run.context!, members: run.context!.members.map(member => member.kind === "agent" ? { ...member, handle: member.id === first.id ? "a1" : "a2" } : member) };
  store.db.query("UPDATE chat_runs SET context_json=? WHERE id=?").run(JSON.stringify(oldContext), run.runId);
  const immutableBefore = store.db.query("SELECT author,context_json,body FROM chat_runs WHERE id=?").get(run.runId);
  const messagesBefore = store.db.query("SELECT * FROM chat_messages ORDER BY sequence").all();
  const reopened = new ChatStore(store.db);
  expect(agents(reopened, room.id).map(member => member.handle)).toEqual(["原始名字"]);
  reopened.addMembers("user", room.id, { agents: [retired] });
  expect(agents(reopened, room.id).map(member => member.handle)).toEqual(["原始名字", "原始名字 #2"]);
  expect(store.db.query("SELECT author,context_json,body FROM chat_runs WHERE id=?").get(run.runId)).toEqual(immutableBefore);
  expect(store.db.query("SELECT * FROM chat_messages ORDER BY sequence").all()).toEqual(messagesBefore);
  const handles = agents(reopened, room.id).map(member => member.handle);
  expect(agents(new ChatStore(store.db), room.id).map(member => member.handle)).toEqual(handles);
});

test("legacy direct handles are populated from names and migration can use account owner display names", () => {
  const store = fixture(), first = agent("first", "同名"), second = agent("second", "同名", "乙", "other");
  const direct = store.openDirect(user, first), group = store.createGroup(user, { title: "Existing", humans: [], agents: [first, second] });
  legacyHandles(store);
  store.db.query("DELETE FROM chat_member_handles WHERE room_id=?").run(direct.id);
  store.db.query("UPDATE chat_member_handles SET handle='a1' WHERE room_id=? AND actor_id=?").run(group.id, first.id);
  store.db.query("UPDATE chat_member_handles SET handle='a2' WHERE room_id=? AND actor_id=?").run(group.id, second.id);
  store.db.exec("CREATE TABLE app_users(user_id TEXT PRIMARY KEY,display_name TEXT NOT NULL)");
  store.db.query("INSERT INTO app_users VALUES(?,?)").run("other", "账户乙");
  const reopened = new ChatStore(store.db);
  expect(agents(reopened, direct.id)[0]?.handle).toBe("同名");
  expect(agents(reopened, group.id).map(member => member.handle)).toEqual(["同名", "同名 (账户乙)"]);
});

test("migration releases obsolete aliases before reserving true names and never renames an upgraded reservation again", () => {
  const store = fixture(), first = agent("first", "a2"), second = agent("second", "真实名字");
  const room = store.createGroup(user, { title: "Alias collision", humans: [], agents: [first, second] });
  legacyHandles(store);
  // This is the pre-upgrade assignment; a2 still points to a different Agent.
  store.db.query("UPDATE chat_member_handles SET handle='a1' WHERE room_id=? AND actor_id=?").run(room.id, first.id);
  store.db.query("UPDATE chat_member_handles SET handle='a2' WHERE room_id=? AND actor_id=?").run(room.id, second.id);
  const migrated = new ChatStore(store.db);
  expect(agents(migrated, room.id).map(member => member.handle)).toEqual(["a2", "真实名字"]);
  store.db.query("UPDATE chat_actors SET payload=? WHERE id=?").run(JSON.stringify({ ...second, displayName: "Later profile change" }), second.id);
  expect(agents(new ChatStore(store.db), room.id).map(member => member.handle)).toEqual(["a2", "真实名字"]);
});

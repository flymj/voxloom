import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ChatStore } from "../src/chat/store.ts";
import type { PublishedAgent } from "../src/chat/model.ts";

const databases: Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});
const alice = {
  userId: "alice",
  username: "alice",
  displayName: "Alice",
  enabled: true,
};
const bob = {
  userId: "bob",
  username: "bob",
  displayName: "Bob",
  enabled: true,
};
const carol = {
  userId: "carol",
  username: "carol",
  displayName: "Carol",
  enabled: true,
};
const agent: PublishedAgent = {
  id: "agent:alice:helper",
  kind: "agent",
  handle: "agent:alice:helper",
  displayName: "Helper",
  ownerAccountId: "alice",
  agentId: "helper",
  ownerDisplayName: "Alice",
  pzoneAccess: "public",
  online: true,
  revision: 3,
};
function fixture() {
  const db = new Database(":memory:");
  databases.push(db);
  return new ChatStore(db);
}

test("direct rooms have stable independent identities and Agent ownership grants no room membership", () => {
  const store = fixture();
  const b = store.openDirect(bob, agent);
  const c = store.openDirect(carol, agent);
  expect(b.id).not.toBe(c.id);
  expect(store.openDirect(bob, agent).id).toBe(b.id);
  expect(b.members.map((a) => a.id)).toEqual([
    "human:bob",
    "agent:alice:helper",
  ]);
  expect(store.rooms(alice.userId)).toEqual([]);
  expect(() => store.room(alice.userId, b.id)).toThrow("not_found");
  expect(store.rooms(bob.userId).map((r) => r.id)).toEqual([b.id]);
});

test("send retry deduplicates durable run and message, rejects changed body and nonmember", () => {
  const store = fixture();
  const room = store.openDirect(bob, agent);
  const first = store.admit(bob, room.id, "Hello", "retry-1", agent);
  const retry = store.admit(bob, room.id, "Hello", "retry-1", agent);
  expect(retry.message.id).toBe(first.message.id);
  expect(retry.replayed).toBe(true);
  expect(store.activeRuns()).toHaveLength(1);
  expect(() =>
    store.admit(bob, room.id, "Different", "retry-1", agent),
  ).toThrow("idempotency_conflict");
  expect(() => store.admit(carol, room.id, "Hello", "retry-1", agent)).toThrow(
    "not_found",
  );
});

test("stream replay updates the same authored message and cannot resurrect a cancelled run", () => {
  const store = fixture();
  const room = store.openDirect(bob, agent);
  const { run } = store.admit(bob, room.id, "Hello", "retry-1", agent);
  const output = {
    messageKey: "stream-1",
    body: "First",
    state: "streaming" as const,
    streamId: "stream-1",
    streamSeq: 1,
  };
  store.output(run.runId, 1, output);
  store.output(run.runId, 1, output);
  expect(store.messages(bob.userId, room.id).messages).toHaveLength(2);
  expect(store.messages(bob.userId, room.id).messages[1]).toMatchObject({
    actorId: "agent:alice:helper",
    body: "First",
  });
  store.cancel(run.runId);
  store.output(run.runId, 2, {
    ...output,
    body: "Secret after revocation",
    state: "published",
    streamSeq: 2,
  });
  const history = store.messages(bob.userId, room.id).messages;
  expect(history[1]).toMatchObject({ body: "First", state: "failed" });
  expect(JSON.stringify(store.events(bob.userId, 0))).not.toContain(
    "Secret after revocation",
  );
  expect(store.activeRuns()).toHaveLength(0);
});

test("history pagination and live events never cross room membership", () => {
  const store = fixture();
  const b = store.openDirect(bob, agent);
  const c = store.openDirect(carol, agent);
  for (let i = 0; i < 3; i++) store.admit(bob, b.id, `B${i}`, `b${i}`, agent);
  store.admit(carol, c.id, "private C", "c", agent);
  const latest = store.messages(bob.userId, b.id, undefined, 2);
  expect(latest.messages.map((m) => m.body)).toEqual(["B1", "B2"]);
  expect(
    store
      .messages(bob.userId, b.id, latest.nextBefore!, 2)
      .messages.map((m) => m.body),
  ).toEqual(["B0"]);
  expect(JSON.stringify(store.events(bob.userId, 0))).not.toContain(
    "private C",
  );
  expect(() => store.messages(carol.userId, b.id)).toThrow("not_found");
});

test("a finalized message never publishes a late replacement through live events", () => {
  const store = fixture(),
    user = bob;
  const room = store.openDirect(user, agent),
    { run } = store.admit(user, room.id, "hello", "once", agent);
  store.output(run.runId, 1, {
    messageKey: "answer",
    body: "Final",
    state: "published",
    streamId: "stream",
    streamSeq: 1,
  });
  const before = store.events(user.userId, 0).length;
  store.output(run.runId, 2, {
    messageKey: "answer",
    body: "Late replacement",
    state: "published",
    streamId: "stream",
    streamSeq: 2,
  });
  expect(store.messages(user.userId, room.id).messages.at(-1)?.body).toBe(
    "Final",
  );
  expect(store.events(user.userId, 0)).toHaveLength(before);
  expect(store.getRun(run.runId)?.cursor).toBe(2);
});

test("a terminal worker with an unfinished stream stops the client spinner", () => {
  const store = fixture(),
    room = store.openDirect(bob, agent),
    { run } = store.admit(bob, room.id, "hello", "once", agent);
  store.output(run.runId, 1, {
    messageKey: "reply",
    body: "Partial",
    state: "streaming",
    streamId: "stream",
    streamSeq: 1,
  });
  store.finish(run.runId);
  expect(store.messages(bob.userId, room.id).messages.at(-1)).toMatchObject({
    body: "Partial",
    state: "failed",
  });
  expect(store.getRun(run.runId)?.status).toBe("failed");
});

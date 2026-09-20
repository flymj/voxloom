import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ACCOUNT_SCHEMA, AccountStore } from "../src/accounts/store.ts";
import { AccountHttp } from "../src/accounts/http.ts";
import { ChatStore } from "../src/chat/store.ts";
import { ChatHttp } from "../src/chat/http.ts";
import type { PublishedAgent } from "../src/chat/model.ts";

const dbs: Database[] = [];
const closes: (() => void)[] = [];
afterEach(() => {
  closes.splice(0).forEach((f) => f());
  dbs.splice(0).forEach((db) => db.close());
});
async function fixture() {
  const db = new Database(":memory:");
  dbs.push(db);
  db.exec(ACCOUNT_SCHEMA);
  const accounts = new AccountStore(db);
  const invite = accounts.createInvitation({
    maxUses: 3,
    expiresAt: Date.now() + 60_000,
  });
  const a = await accounts.register({
    username: "alice",
    password: "long-password-alice",
    invitationCode: invite.code,
  });
  const b = await accounts.register({
    username: "bob",
    password: "long-password-bob",
    invitationCode: invite.code,
  });
  const agent: PublishedAgent = {
    id: `agent:${a.user.userId}:helper`,
    kind: "agent",
    handle: "helper",
    displayName: "Helper",
    ownerAccountId: a.user.userId,
    agentId: "helper",
    ownerDisplayName: "Alice",
    pzoneAccess: "public",
    online: true,
    revision: 1,
  };
  let available = true;
  const directory = {
    list: () => (available ? [agent] : []),
    get: () => (available ? agent : null),
  };
  const auth = new AccountHttp(accounts, "http://chat.test");
  const store = new ChatStore(db);
  const server = new ChatHttp({
    auth,
    store,
    directory,
    origin: "http://chat.test",
  });
  closes.push(() => server.close());
  async function request(
    path: string,
    body?: unknown,
    session = b.sessionToken,
    extra: Record<string, string> = {},
  ) {
    return (await server.handle(
      new Request(`http://chat.test/api/chat/v1${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          cookie: `voxloom_session=${session}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...extra,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    ))!;
  }
  return {
    a,
    b,
    agent,
    accounts,
    store,
    server,
    request,
    withdraw: () => {
      available = false;
    },
  };
}
test("Chat HTTP requires human authentication and returns room-scoped Agent selection", async () => {
  const f = await fixture();
  expect((await f.request("/session", undefined, "")).status).toBe(401);
  const session = (await (await f.request("/session")).json()) as {
    actor: { id: string };
    capabilities: { groupRooms: boolean };
  };
  expect(session.actor.id).toBe(`human:${f.b.user.userId}`);
  expect(session.capabilities.groupRooms).toBe(false);
  const opened = await f.request("/rooms/direct", {
    agentRef: {
      ownerAccountId: f.agent.ownerAccountId,
      agentId: f.agent.agentId,
    },
  });
  expect(opened.status).toBe(200);
  const { room } = (await opened.json()) as { room: { id: string } };
  expect(
    (await f.request(`/rooms/${room.id}`, undefined, f.a.sessionToken)).status,
  ).toBe(404);
  expect(
    (
      await f.request(
        `/rooms/${room.id}/messages`,
        { body: "hello" },
        f.b.sessionToken,
        { "idempotency-key": "once" },
      )
    ).status,
  ).toBe(201);
  expect(
    (
      await f.request(
        `/rooms/${room.id}/messages`,
        { body: "hello" },
        f.b.sessionToken,
        { "idempotency-key": "once" },
      )
    ).status,
  ).toBe(200);
  f.withdraw();
  expect(
    (
      await f.request(
        `/rooms/${room.id}/messages`,
        { body: "again" },
        f.b.sessionToken,
        { "idempotency-key": "twice" },
      )
    ).status,
  ).toBe(403);
  expect((await f.request(`/rooms/${room.id}/messages`)).status).toBe(200);
});
test("Chat HTTP forbids author injection and group creation, and refuses other-origin cookie writes", async () => {
  const f = await fixture();
  expect(
    (
      await f.request("/rooms/direct", {
        agentRef: {
          ownerAccountId: f.agent.ownerAccountId,
          agentId: f.agent.agentId,
        },
        userId: f.a.user.userId,
      })
    ).status,
  ).toBe(400);
  expect((await f.request("/rooms", { title: "group" })).status).toBe(404);
  expect(
    (
      await f.request(
        "/rooms/direct",
        {
          agentRef: {
            ownerAccountId: f.agent.ownerAccountId,
            agentId: f.agent.agentId,
          },
        },
        f.b.sessionToken,
        { origin: "http://other.test" },
      )
    ).status,
  ).toBe(403);
});

test("revoking a chat token closes its live subscription and denies subsequent requests", async () => {
  const f = await fixture();
  const issued = f.accounts.issueAccessToken(
    f.b.user.userId,
    "http://chat.test",
  );
  const request = () =>
    new Request("http://chat.test/api/chat/v1/live", {
      headers: { authorization: `Bearer ${issued.token}` },
    });
  const response = (await f.server.handle(request()))!;
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  await reader.read();
  f.accounts.revokeAccessToken(f.b.user.userId, issued.tokenId);
  const done = await reader.read();
  expect(done.done).toBe(true);
  expect((await f.server.handle(request()))?.status).toBe(401);
});

test("session event cursor resumes only new events while history remains paginated", async () => {
  const f = await fixture();
  const room = f.store.openDirect(f.b.user, f.agent);
  f.store.admit(f.b.user, room.id, "old history", "old", f.agent);
  const session = (await (await f.request("/session")).json()) as {
    eventCursor: number;
  };
  expect(session.eventCursor).toBeGreaterThan(0);
  f.store.admit(f.b.user, room.id, "after cursor", "new", f.agent);
  const response = await f.request("/live", undefined, f.b.sessionToken, {
    "last-event-id": String(session.eventCursor),
  });
  const reader = response.body!.getReader();
  await reader.read(); // connection comment
  const frame = new TextDecoder().decode((await reader.read()).value);
  expect(frame).toContain('"body":"after cursor"');
  expect(frame).not.toContain("old history");
  await reader.cancel();
});

import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ACCOUNT_SCHEMA, AccountStore } from "../src/accounts/store.ts";
import { AccountHttp } from "../src/accounts/http.ts";
import { ChatStore } from "../src/chat/store.ts";
import { CHAT_AGENT_ROW_KEYS, CHAT_ERROR_CODES, CHAT_SESSION_CAPABILITY_KEYS, ChatHttp } from "../src/chat/http.ts";
import type { ChatRoom, PublishedAgent } from "../src/chat/model.ts";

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
  const a = await accounts.register({
    username: "alice",
    password: "long-password-alice",
  });
  const b = await accounts.register({
    username: "bob",
    password: "long-password-bob",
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
    accounts,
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
    capabilities: { groupRooms: boolean; replyCorrelation: boolean };
    credential: { kind: string; expiresAt: number | null };
  };
  expect(session.actor.id).toBe(`human:${f.b.user.userId}`);
  expect(session.capabilities.groupRooms).toBe(true);
  expect(session.capabilities.replyCorrelation).toBe(true);
  expect(session.capabilities).toMatchObject({ runTimeoutSeconds: 600, taskRef: true });
  expect(Object.keys(session.capabilities).sort()).toEqual([...CHAT_SESSION_CAPABILITY_KEYS].sort());
  expect(session.credential.kind).toBe("cookie");
  expect(session.credential.expiresAt).toBeGreaterThan(Date.now());
  const listing = (await (await f.request("/agents")).json()) as { agents: Record<string, unknown>[] };
  expect(listing.agents[0]).toMatchObject({ taskRef: `${f.agent.ownerAccountId}/${f.agent.agentId}`, execution: "instructions_only" });
  for (const key of Object.keys(listing.agents[0]!)) expect(CHAT_AGENT_ROW_KEYS as readonly string[]).toContain(key);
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

test("anonymous public chat issues isolated guest credentials and enforces room scope", async () => {
  const f = await fixture();
  const anonymous = (path: string, body?: unknown, token?: string, extra: Record<string, string> = {}) =>
    f.server.handle(new Request(`http://chat.test/api/chat/v1${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...extra,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })).then(response => response!);
  const firstSessionResponse = await anonymous("/session");
  expect(firstSessionResponse.status).toBe(200);
  const firstSession = await firstSessionResponse.json() as {
    guestToken: string;
    user: { userId: string };
    capabilities: { replyCorrelation: boolean; groupRooms: boolean };
    credential: { kind: string; expiresAt: number | null };
  };
  expect(firstSession.credential.kind).toBe("guest");
  expect(firstSession.credential.expiresAt).toBeGreaterThan(Date.now());
  expect(firstSession.guestToken).toMatch(/^vlg_[A-Za-z0-9_-]{43}$/u);
  expect(firstSession.user.userId).toStartWith("guest_");
  expect(firstSession.capabilities.replyCorrelation).toBe(true);
  expect(firstSession.capabilities.groupRooms).toBe(false);
  const resumedSession = await (await anonymous("/session", undefined, firstSession.guestToken)).json() as typeof firstSession;
  expect(resumedSession.user.userId).toBe(firstSession.user.userId);
  expect(resumedSession.guestToken).toBe(firstSession.guestToken);
  expect(resumedSession.credential).toEqual(firstSession.credential);
  expect((await anonymous("/session", undefined, "vlg_invalid")).status).toBe(401);
  expect((await anonymous("/session", undefined, undefined, { "sec-fetch-site": "cross-site" })).status).toBe(403);
  const secondSession = await (await anonymous("/session")).json() as typeof firstSession;
  expect(secondSession.guestToken).not.toBe(firstSession.guestToken);
  expect(secondSession.user.userId).not.toBe(firstSession.user.userId);
  const direct = { agentRef: { ownerAccountId: f.agent.ownerAccountId, agentId: f.agent.agentId } };
  const open = await anonymous("/rooms/direct", direct, firstSession.guestToken);
  expect(open.status).toBe(200);
  const { room } = await open.json() as { room: { id: string } };
  expect((await anonymous(`/rooms/${room.id}/messages`, undefined, secondSession.guestToken)).status).toBe(404);
  expect((await anonymous(`/rooms/${room.id}/messages`, undefined, "vlg_invalid")).status).toBe(401);
  const sent = await anonymous(`/rooms/${room.id}/messages`, { body: "Hello public" }, firstSession.guestToken, { "idempotency-key": "guest-one" });
  expect(sent.status).toBe(201);
  expect((await anonymous(`/rooms/${room.id}/messages`, { body: "Hello public" }, firstSession.guestToken, { "idempotency-key": "guest-one" })).status).toBe(200);
  expect((await anonymous(`/rooms/${room.id}/messages`, undefined, firstSession.guestToken)).status).toBe(200);
  const sentMessage = await sent.json() as { message: { id: string } };
  expect((await anonymous(`/rooms/${room.id}/messages`, { body: "Second public" }, firstSession.guestToken, { "idempotency-key": "guest-two" })).status).toBe(201);
  expect((await anonymous(`/rooms/${room.id}/messages`, { body: "Third public" }, firstSession.guestToken, { "idempotency-key": "guest-three" })).status).toBe(429);
  expect((await anonymous(`/rooms/${room.id}/messages/${sentMessage.message.id}/cancel`, {}, secondSession.guestToken)).status).toBe(404);
  expect((await anonymous(`/rooms/${room.id}/messages/${sentMessage.message.id}/cancel`, {}, firstSession.guestToken)).status).toBe(200);
  expect((await anonymous(`/rooms/${room.id}/messages`, { body: "Third public" }, firstSession.guestToken, { "idempotency-key": "guest-three" })).status).toBe(201);
  const abort = new AbortController();
  const live = await f.server.handle(new Request("http://chat.test/api/chat/v1/live", {
    headers: { authorization: `Bearer ${firstSession.guestToken}` }, signal: abort.signal,
  }));
  expect(live?.status).toBe(200);
  abort.abort();
  await live?.body?.cancel().catch(() => {});
  expect((await anonymous("/rooms/group", { title: "No", members: [] }, firstSession.guestToken)).status).toBe(403);
  f.agent.pzoneAccess = "registered";
  expect((await anonymous("/rooms/direct", direct, secondSession.guestToken)).status).toBe(403);
});
test("Chat HTTP forbids author injection, unknown creation routes and other-origin writes", async () => {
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

test("polled messages and live frames expose the sent message that triggered an Agent reply", async () => {
  const f = await fixture();
  const room = f.store.openDirect(f.b.user, f.agent);
  const sent = await f.request(`/rooms/${room.id}/messages`, { body: "Please answer" }, f.b.sessionToken, { "idempotency-key": "answer" });
  const { message: trigger } = await sent.json() as { message: { id: string } };
  const cursor = f.store.eventCursor();
  const run = f.store.activeRuns().find(item => item.messageId === trigger.id)!;
  f.store.output(run.runId, 1, { messageKey: "reply", body: "Here is the answer", state: "published", streamId: "reply", streamSeq: 1 });

  const history = await (await f.request(`/rooms/${room.id}/messages`)).json() as {
    messages: Array<{ body: string; triggerMessageId?: string }>;
  };
  expect(history.messages.map(item => [item.body, item.triggerMessageId])).toEqual([
    ["Please answer", undefined],
    ["Here is the answer", trigger.id],
  ]);

  const live = await f.request("/live", undefined, f.b.sessionToken, { "last-event-id": String(cursor) });
  const reader = live.body!.getReader();
  await reader.read(); // connection comment
  const frames = [];
  for (let i = 0; i < 2; i++) {
    const frame = new TextDecoder().decode((await reader.read()).value);
    frames.push(JSON.parse(frame.split("data: ")[1]!.split("\n")[0]!) as Record<string, unknown>);
  }
  expect(frames[0]).toMatchObject({ type: "message", message: { body: "Here is the answer", triggerMessageId: trigger.id } });
  expect(frames[1]).toMatchObject({ type: "stream", body: "Here is the answer", triggerMessageId: trigger.id });
  await reader.cancel();
});

test("cancelling one accepted direct message leaves another run in the same room active", async () => {
  const f = await fixture();
  const room = f.store.openDirect(f.b.user, f.agent);
  const send = async (body: string, key: string) => {
    const response = await f.request(`/rooms/${room.id}/messages`, { body }, f.b.sessionToken, { "idempotency-key": key });
    return (await response.json() as { message: { id: string } }).message;
  };
  const first = await send("First question", "first");
  const second = await send("Second question", "second");
  const firstRun = f.store.activeRuns().find(run => run.messageId === first.id)!;
  const secondRun = f.store.activeRuns().find(run => run.messageId === second.id)!;
  f.store.markRunning(firstRun.runId);
  f.store.output(firstRun.runId, 1, { messageKey: "reply", body: "Partial answer", state: "streaming", streamId: "reply", streamSeq: 1 });

  const cancel = () => f.request(`/rooms/${room.id}/messages/${first.id}/cancel`, {});
  const response = await cancel();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ cancelled: 1 });
  expect(f.store.getRun(firstRun.runId)?.status).toBe("cancelled");
  expect(f.store.getRun(secondRun.runId)?.status).toBe("queued");
  expect(f.store.pendingCancellations().map(run => run.runId)).toEqual([firstRun.runId]);
  expect(f.store.messages(f.b.user.userId, room.id).messages.find(message => message.body === "Partial answer")?.state).toBe("failed");

  f.store.output(firstRun.runId, 2, { messageKey: "reply", body: "Too late", state: "published", streamId: "reply", streamSeq: 2 });
  expect(f.store.messages(f.b.user.userId, room.id).messages.some(message => message.body === "Too late")).toBe(false);
  expect(await (await cancel()).json()).toEqual({ cancelled: 0 });
  expect(f.store.getRun(secondRun.runId)?.status).toBe("queued");
});

test("a room member cannot cancel another sender's accepted message", async () => {
  const f = await fixture();
  const room = f.store.createGroup(f.b.user, { title: "Shared", humans: [f.a.user], agents: [f.agent] });
  const handle = room.members.find(member => member.kind === "agent")!.handle;
  const sent = await f.request(`/rooms/${room.id}/messages`, { body: `@${handle} review` }, f.b.sessionToken, { "idempotency-key": "review" });
  const { message } = await sent.json() as { message: { id: string } };
  const run = f.store.activeRuns()[0]!;
  const path = `/rooms/${room.id}/messages/${message.id}/cancel`;

  expect((await f.request(path, {}, f.a.sessionToken)).status).toBe(404);
  expect(f.store.getRun(run.runId)?.status).toBe("queued");
  expect(await (await f.request(path, {}, f.b.sessionToken)).json()).toEqual({ cancelled: 1 });
});


test("group HTTP creates shared human rooms and wakes only mentioned Agents", async () => {
  const f = await fixture();
  const response = await f.request("/rooms/group", { title: "Design", members: ["alice", f.agent.id] });
  expect(response.status).toBe(201);
  const { room } = await response.json() as { room: ChatRoom };
  expect(room.ownerActorId).toBe(`human:${f.b.user.userId}`);
  expect(room.members).toHaveLength(3);
  const handle = room.members.find(m => m.kind === "agent")!.handle;
  expect((await f.request(`/rooms/${room.id}`, undefined, f.a.sessionToken)).status).toBe(200);
  const send = (body: string, key: string) => f.request(`/rooms/${room.id}/messages`, { body }, f.b.sessionToken, { "idempotency-key": key });
  expect((await send("Human discussion everyone must see", "plain")).status).toBe(201);
  expect(f.store.activeRuns()).toHaveLength(0);
  expect((await send(`@${handle} please review`, "mention")).status).toBe(201);
  expect(f.store.activeRuns()).toHaveLength(1);
  expect(f.store.activeRuns()[0]!.context!.messages.map(m => m.body)).toEqual(["Human discussion everyone must see", `@${handle} please review`]);
  expect((await f.request(`/rooms/${room.id}/rename`, { title: "Denied" }, f.a.sessionToken)).status).toBe(403);
  expect((await f.request(`/rooms/${room.id}/rename`, { title: "Updated" })).status).toBe(200);
  expect((await f.request(`/rooms/${room.id}/stop`, {}, f.a.sessionToken)).status).toBe(200);
  expect(f.store.activeRuns()).toHaveLength(0);
  expect((await f.request(`/rooms/${room.id}/members/remove`, { member: "alice" })).status).toBe(200);
  expect((await f.request(`/rooms/${room.id}/messages`, undefined, f.a.sessionToken)).status).toBe(404);
  expect((await f.request(`/rooms/${room.id}/members`, { member: "alice" })).status).toBe(200);
  const history = await (await f.request(`/rooms/${room.id}/messages`, undefined, f.a.sessionToken)).json() as { messages: unknown[] };
  expect(history.messages).toHaveLength(2);
});

test("groups reject unpublished or unknown Agents and missing humans without changing membership", async () => {
  const f = await fixture();
  f.agent.pzoneAccess = "off";
  expect((await f.request("/rooms/group", { title: "Unpublished", members: [f.agent.id] })).status).toBe(403);
  expect(f.store.rooms(f.b.user.userId)).toHaveLength(0);
  expect((await f.request("/rooms/group", { title: "Missing", members: ["nobody"] })).status).toBe(404);
  const response = await f.request("/rooms/group", { title: "Humans", members: [] });
  expect(response.status).toBe(201);
  const { room } = await response.json() as { room: ChatRoom };
  expect((await f.request(`/rooms/${room.id}/members`, { member: f.agent.id })).status).toBe(403);
  expect((await f.request(`/rooms/${room.id}/members`, { member: "agent:fake:missing" })).status).toBe(403);
  expect((await f.request(`/rooms/${room.id}/members`, { member: "alice", role: "owner" })).status).toBe(400);
  expect(f.store.room(f.b.user.userId, room.id).members).toHaveLength(1);
});

test("removed humans receive only a removal notice and lose history access immediately", async () => {
  const f = await fixture();
  const room = f.store.createGroup(f.b.user, { title: "Members", humans: [f.a.user], agents: [] });
  const cursor = f.store.eventCursor();
  const response = await f.request("/live", undefined, f.a.sessionToken, { "last-event-id": String(cursor) });
  const reader = response.body!.getReader();
  await reader.read();
  expect((await f.request(`/rooms/${room.id}/members/remove`, { member: "alice" })).status).toBe(200);
  f.store.admitMessage(f.b.user, room.id, "After removal secret", "secret", []);
  const frame = new TextDecoder().decode((await reader.read()).value);
  expect(frame).toContain('"type":"room_removed"');
  expect(frame).not.toContain("After removal secret");
  expect((await f.request(`/rooms/${room.id}/messages`, undefined, f.a.sessionToken)).status).toBe(404);
  await reader.cancel();
});

test("task board is empty until a host supplies cards", async () => {
  const f = await fixture();
  expect(await (await f.request("/tasks")).json()).toEqual({ tasks: [] });
});

test("admission retries keep their original target snapshot after publication is withdrawn", async () => {
  const f = await fixture();
  const room = f.store.createGroup(f.b.user, { title: "Retries", humans: [], agents: [f.agent] });
  const body = `@${room.members.find(m => m.kind === "agent")!.handle} begin`;
  const send = (text: string) => f.request(`/rooms/${room.id}/messages`, { body: text }, f.b.sessionToken, { "idempotency-key": "stable" });
  const first = await send(body);
  expect(first.status).toBe(201);
  const firstBody = await first.json();
  f.withdraw();
  const replay = await send(body);
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(firstBody);
  expect((await send(body + " different")).status).toBe(409);
  expect(f.store.activeRuns()).toHaveLength(1);
});

test("session reports a user token credential with its real expiry", async () => {
  const f = await fixture();
  const issued = f.accounts.issueAccessToken(f.b.user.userId, "http://chat.test", Date.now());
  const response = await f.server.handle(new Request("http://chat.test/api/chat/v1/session", { headers: { authorization: `Bearer ${issued.token}` } }));
  const body = await response!.json() as { credential: { kind: string; expiresAt: number | null } };
  expect(body.credential).toEqual({ kind: "user_token", expiresAt: issued.expiresAt });
});

test("CHAT_ERROR_CODES lists every ChatError code the chat modules throw", async () => {
  const found = new Set<string>();
  for (const file of ["http", "store", "directory"]) {
    const text = await Bun.file(`${import.meta.dir}/../src/chat/${file}.ts`).text();
    for (const match of text.matchAll(/new ChatError\(\d+,\s*"([a-z_]+)"/gu)) found.add(match[1]!);
  }
  expect(([...CHAT_ERROR_CODES] as string[]).sort()).toEqual([...found].sort());
});

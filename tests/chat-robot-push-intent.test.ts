import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { llmGateway } from "@aerie/agent-core";

import { AccountHttp } from "../src/accounts/http.ts";
import type { AccountWorkerPool } from "../src/accounts/worker-manager.ts";
import { ACCOUNT_SCHEMA, AccountStore } from "../src/accounts/store.ts";
import { AnnouncementScheduler } from "../src/announcements/scheduler.ts";
import { ChatAdapter, ensureChatConnection } from "../src/channels/chat/adapter.ts";
import { ChatHttp } from "../src/chat/http.ts";
import { agentActorId, runtimeConversationId, type ChatActor, type ChatRun, type PublishedAgent, type WorkerChatOutput } from "../src/chat/model.ts";
import { PUSH_INTENT_SCHEMA, type PushIntentEnvelope } from "../src/chat/push-intent.ts";
import { ChatStore } from "../src/chat/store.ts";
import { ChatWorkerClient } from "../src/chat/worker-client.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { RobotPushBroker } from "../src/notify/robot-push-broker.ts";
import { robotTokenFingerprint } from "../src/notify/robot-store.ts";
import { RuntimeHost, type GenericRunInput } from "../src/runtime/runtime-host.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { FakeRuntime } from "./helpers/dispatch-fixture.ts";

/**
 * Aerie → VoxLoom robot push via Chat (design
 * docs/superpowers/specs/2026-09-28-aerie-robot-push-via-chat-design.md,
 * relaxed 2026-09-29, hardened 2026-09-29): the envelope anchors the push to
 * the person's verbatim words and identity, but VoxLoom cannot prove a human
 * typed them, so every Chat push-intent send waits for the requester's code
 * through a host notice. No scope, owner or room-kind gate. Chat without a
 * verified envelope still grants nothing.
 */

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const envelope = (userId: string, overrides: Partial<PushIntentEnvelope> = {}): PushIntentEnvelope => ({
  schema: PUSH_INTENT_SCHEMA, requested_by: `human:${userId}`, source_text: "把周报推送到运维群", source_kind: "typed",
  client: { name: "aerie", version: "0.1.0", device_label: "desk" }, ...overrides,
});

// ---- platform: tokens and Chat ingest ----

async function platform() {
  const db = new Database(":memory:");
  cleanups.push(() => db.close());
  db.exec("PRAGMA foreign_keys=ON");
  db.exec(ACCOUNT_SCHEMA);
  const accounts = new AccountStore(db);
  const invite = accounts.createInvitation({ maxUses: 3, expiresAt: Date.now() + 60_000 });
  const alice = await accounts.register({ username: "alice", password: "long-password-alice", invitationCode: invite.code });
  const bob = await accounts.register({ username: "bob", password: "long-password-bob", invitationCode: invite.code });
  const agent: PublishedAgent = {
    id: `agent:${alice.user.userId}:helper`, kind: "agent", handle: "helper", displayName: "Helper",
    ownerAccountId: alice.user.userId, agentId: "helper", ownerDisplayName: "Alice", pzoneAccess: "public", online: true, revision: 1,
  };
  const directory = { list: () => [agent], get: () => agent };
  const origin = "http://chat.test";
  const auth = new AccountHttp(accounts, origin);
  const store = new ChatStore(db);
  const server = new ChatHttp({ auth, accounts, store, directory, origin });
  cleanups.push(() => server.close());
  const token = (userId: string) => accounts.issueAccessToken(userId, origin, Date.now()).token;
  const call = async (path: string, init: { body?: unknown; cookie?: string; bearer?: string; key?: string } = {}) => (await server.handle(
    new Request(`${origin}/api/chat/v1${path}`, {
      method: init.body === undefined ? "GET" : "POST",
      headers: {
        ...(init.cookie === undefined ? {} : { cookie: `voxloom_session=${init.cookie}` }),
        ...(init.bearer === undefined ? {} : { authorization: `Bearer ${init.bearer}` }),
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...(init.key === undefined ? {} : { "idempotency-key": init.key }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }),
  ))!;
  const direct = async (session: string) => {
    const opened = await call("/rooms/direct", { cookie: session, body: { agentRef: { ownerAccountId: agent.ownerAccountId, agentId: agent.agentId } } });
    expect(opened.status).toBe(200);
    return (await opened.json() as { room: { id: string } }).room.id;
  };
  return { db, accounts, alice, bob, agent, auth, store, server, token, call, direct, origin };
}

describe("vlu_ tokens carry no extra scopes", () => {
  test("issuance takes no scopes body; a password session only", async () => {
    const p = await platform();
    const issue = async (body: unknown, auth: { cookie?: string; bearer?: string }) => (await p.auth.handle(new Request(`${p.origin}/api/auth/v1/tokens`, {
      method: "POST", headers: {
        "content-type": "application/json",
        ...(auth.cookie === undefined ? {} : { cookie: `voxloom_session=${auth.cookie}` }),
        ...(auth.bearer === undefined ? {} : { authorization: `Bearer ${auth.bearer}` }),
      }, body: JSON.stringify(body),
    })))!;
    expect((await issue({ scopes: ["robot_push:initiate"] }, { cookie: p.alice.sessionToken })).status).toBe(400);
    const plain = await issue({}, { cookie: p.alice.sessionToken });
    expect(plain.status).toBe(201);
    const issued = await plain.json() as { token: string; scopes?: unknown };
    expect(Object.keys(issued).sort()).toEqual(["expiresAt", "token", "tokenId"]);
    // A token cannot mint a token (password session only).
    expect((await issue({}, { bearer: issued.token })).status).toBe(401);
    expect(p.accounts.listAccessTokens(p.alice.user.userId).map((row) => row.scope)).toEqual(["chat"]);
  });
});

describe("Chat ingest stores the envelope verbatim; only its shape is checked", () => {
  test("malformed envelopes are refused; any other envelope rides the message as given", async () => {
    const p = await platform();
    const room = await p.direct(p.alice.sessionToken);
    const bearer = p.token(p.alice.user.userId);
    const body = "请把周报推送到运维群，谢谢";
    const send = (push_intent: unknown, key: string, text = body) =>
      p.call(`/rooms/${room}/messages`, { bearer, key, body: { body: text, push_intent } });
    const refused = async (response: Response, status: number, code: string) => {
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ code });
    };
    // Envelope shape: unknown fields (the retired `confirm` included) are invalid.
    await refused(await send({ ...envelope(p.alice.user.userId), confirm: "always" }, "c3"), 400, "push_intent_invalid");
    await refused(await send({ ...envelope(p.alice.user.userId), extra: 1 }, "c4"), 400, "push_intent_invalid");
    expect(p.store.messages(p.alice.user.userId, room).messages).toEqual([]);
    // No requester or source-text re-check: the envelope rides verbatim.
    expect((await send(envelope(p.bob.user.userId), "c5")).status).toBe(201);
    expect((await send(envelope(p.alice.user.userId, { source_text: "推送到财务群" }), "c6")).status).toBe(201);
    // Order-independent: activeRuns() orders by created_at,id and a
    // same-millisecond tie is decided by the random run id.
    const requesters = p.store.activeRuns().map((run) => run.pushIntent?.requested_by);
    expect(requesters).toHaveLength(2);
    expect(requesters).toContain(`human:${p.bob.user.userId}`);
    expect(requesters).toContain(`human:${p.alice.user.userId}`);
  });

  test("any credential, any room kind and any member may ride a valid envelope", async () => {
    const p = await platform();
    const body = "请把周报推送到运维群，谢谢";
    const room = await p.direct(p.alice.sessionToken);
    // Web session and unscoped token.
    expect((await p.call(`/rooms/${room}/messages`, { cookie: p.alice.sessionToken, key: "a1",
      body: { body, push_intent: envelope(p.alice.user.userId) } })).status).toBe(201);
    expect((await p.call(`/rooms/${room}/messages`, { bearer: p.token(p.alice.user.userId), key: "a2",
      body: { body, push_intent: envelope(p.alice.user.userId) } })).status).toBe(201);
    // A member who does not own the Agent.
    const bobRoom = await p.direct(p.bob.sessionToken);
    expect((await p.call(`/rooms/${bobRoom}/messages`, { cookie: p.bob.sessionToken, key: "b1",
      body: { body, push_intent: envelope(p.bob.user.userId) } })).status).toBe(201);
    // A group room.
    const group = await p.call("/rooms/group", { cookie: p.alice.sessionToken, body: { title: "G", members: [p.agent.id] } });
    expect(group.status).toBe(201);
    const groupId = (await group.json() as { room: { id: string } }).room.id;
    expect((await p.call(`/rooms/${groupId}/messages`, { cookie: p.alice.sessionToken, key: "g1",
      body: { body: `@Helper ${body}`, push_intent: envelope(p.alice.user.userId) } })).status).toBe(201);
    // A guest.
    const session = await p.call("/session");
    const guest = await session.json() as { guestToken: string; user: { userId: string } };
    const guestRoom = await p.call("/rooms/direct", { bearer: guest.guestToken, body: { agentRef: { ownerAccountId: p.agent.ownerAccountId, agentId: p.agent.agentId } } });
    const guestRoomId = (await guestRoom.json() as { room: { id: string } }).room.id;
    expect((await p.call(`/rooms/${guestRoomId}/messages`, { bearer: guest.guestToken, key: "gu1",
      body: { body, push_intent: envelope(guest.user.userId) } })).status).toBe(201);
    // Every admitted message carries its envelope on the run.
    for (const run of p.store.activeRuns()) expect(run.pushIntent).toMatchObject({ requested_by: run.author.id, source_text: "把周报推送到运维群" });
  });

  test("an accepted envelope rides on the run; a replay cannot add, drop or change it", async () => {
    const p = await platform();
    const room = await p.direct(p.alice.sessionToken);
    const body = "请把周报推送到运维群";
    const intent = envelope(p.alice.user.userId, { destination: { robot_id: "robot-1" } });
    const sent = await p.call(`/rooms/${room}/messages`, { cookie: p.alice.sessionToken, key: "k1", body: { body, push_intent: intent } });
    expect(sent.status).toBe(201);
    const [run] = p.store.activeRuns();
    expect(run).toMatchObject({ roomKind: "direct", initiatorUserId: p.alice.user.userId, author: { id: `human:${p.alice.user.userId}` }, pushIntent: intent });
    expect((await p.call(`/rooms/${room}/messages`, { cookie: p.alice.sessionToken, key: "k1", body: { body, push_intent: intent } })).status).toBe(200);
    expect((await p.call(`/rooms/${room}/messages`, { cookie: p.alice.sessionToken, key: "k1", body: { body } })).status).toBe(409);
    expect((await p.call(`/rooms/${room}/messages`, { cookie: p.alice.sessionToken, key: "k1", body: { body, push_intent: { ...intent, source_kind: "ui_action" } } })).status).toBe(409);
    // A plain message still works for the same room and gets no envelope.
    expect((await p.call(`/rooms/${room}/messages`, { cookie: p.alice.sessionToken, key: "k2", body: { body: "普通问题" } })).status).toBe(201);
    expect(p.store.activeRuns().find((item) => item.body === "普通问题")?.pushIntent).toBeUndefined();
  });

  test("host notices never become room messages and reach the initiator", async () => {
    const p = await platform();
    const room = await p.direct(p.alice.sessionToken);
    await p.call(`/rooms/${room}/messages`, { cookie: p.alice.sessionToken, key: "n1", body: { body: "推送到运维群", push_intent: envelope(p.alice.user.userId, { source_text: "推送到运维群" }) } });
    await p.call(`/rooms/${room}/messages`, { cookie: p.alice.sessionToken, key: "n2", body: { body: "普通问题" } });
    const runs = p.store.activeRuns();
    // Identify by pushIntent, not by list position: activeRuns() orders by
    // created_at,id and a same-millisecond tie is decided by the random run id.
    const pushRun = runs.find((item) => item.pushIntent !== undefined)!;
    const plainRun = runs.find((item) => item.pushIntent === undefined)!;
    const notice: WorkerChatOutput = { messageKey: "notice:x", body: "系统：推送已排队发送", state: "published", streamId: "notice:x", streamSeq: 1, kind: "host_notice" };
    p.store.output(pushRun!.runId, 1, notice);
    p.store.output(pushRun!.runId, 1, notice); // replay is idempotent (cursor)
    // A plain run cannot carry a host notice.
    p.store.output(plainRun!.runId, 1, { ...notice, messageKey: "notice:y" });
    expect(JSON.stringify(p.store.messages(p.alice.user.userId, room))).not.toContain("排队发送");
    expect(p.store.notices(p.alice.user.userId, room)).toEqual([expect.objectContaining({ body: notice.body, runId: pushRun!.runId, triggerMessageId: pushRun!.messageId })]);
    const events = p.store.events(p.alice.user.userId, 0).filter((item) => item.event.type === "host_notice");
    expect(events).toHaveLength(1);
    expect(p.store.events(p.bob.user.userId, 0).some((item) => item.event.type === "host_notice")).toBe(false);
    // The notices endpoint is an ordinary room read now.
    const listed = await p.call(`/rooms/${room}/notices`, { cookie: p.alice.sessionToken });
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as { notices: unknown[] }).notices).toHaveLength(1);
  });

  test("group rooms store host notices for the initiator only", async () => {
    const p = await platform();
    const group = await p.call("/rooms/group", { cookie: p.alice.sessionToken,
      body: { title: "G", members: [p.agent.id, `human:${p.bob.user.userId}`] } });
    expect(group.status).toBe(201);
    const room = (await group.json() as { room: { id: string } }).room.id;
    const sent = await p.call(`/rooms/${room}/messages`, { cookie: p.alice.sessionToken, key: "g1",
      body: { body: "@Helper 推送到运维群", push_intent: envelope(p.alice.user.userId, { source_text: "推送到运维群" }) } });
    expect(sent.status).toBe(201);
    const [run] = p.store.activeRuns();
    const notice: WorkerChatOutput = { messageKey: "notice:g", body: "系统：推送已排队发送", state: "published", streamId: "notice:g", streamSeq: 1, kind: "host_notice" };
    p.store.output(run!.runId, 1, notice);
    expect(p.store.notices(p.alice.user.userId, room)).toEqual([expect.objectContaining({ body: notice.body, runId: run!.runId })]);
    expect(p.store.notices(p.bob.user.userId, room)).toEqual([]);
    expect(JSON.stringify(p.store.messages(p.bob.user.userId, room))).not.toContain("排队发送");
    expect(p.store.events(p.alice.user.userId, 0).some((item) => item.event.type === "host_notice")).toBe(true);
    expect(p.store.events(p.bob.user.userId, 0).some((item) => item.event.type === "host_notice")).toBe(false);
  });
});

describe("review nits N2–N4: guests, old confirm text, live notices, worker page mapping", () => {
  test("a guest is an ordinary participant: envelope, notices and the old confirm text all ride", async () => {
    const p = await platform();
    const session = await p.call("/session");
    expect(session.status).toBe(200);
    const guest = await session.json() as { guestToken: string; user: { userId: string } };
    expect(guest.guestToken).toMatch(/^vlg_/u);
    const opened = await p.call("/rooms/direct", { bearer: guest.guestToken, body: { agentRef: { ownerAccountId: p.agent.ownerAccountId, agentId: p.agent.agentId } } });
    expect(opened.status).toBe(200);
    const room = (await opened.json() as { room: { id: string } }).room.id;
    const sent = await p.call(`/rooms/${room}/messages`, { bearer: guest.guestToken, key: "gu1",
      body: { body: "把周报推送到运维群", push_intent: envelope(guest.user.userId) } });
    expect(sent.status).toBe(201);
    expect((await p.call(`/rooms/${room}/notices`, { bearer: guest.guestToken })).status).toBe(200);
    // The retired confirmation command is an ordinary message (a run, no gate).
    const answer = await p.call(`/rooms/${room}/messages`, { bearer: guest.guestToken, key: "gu2", body: { body: "确认推送 ABC234" } });
    expect(answer.status).toBe(201);
    expect(p.store.activeRuns().some((run) => run.body === "确认推送 ABC234")).toBe(true);
  });

  test("确认推送/取消推送 CODE in a direct room is an ordinary message for every credential", async () => {
    const p = await platform();
    const room = await p.direct(p.alice.sessionToken);
    const send = async (auth: { cookie?: string; bearer?: string }, text: string, key: string) =>
      await p.call(`/rooms/${room}/messages`, { ...auth, key, body: { body: text } });
    expect((await send({ cookie: p.alice.sessionToken }, "确认推送 ABC234", "w1")).status).toBe(201);
    expect((await send({ bearer: p.token(p.alice.user.userId) }, "取消推送：abc234。", "w2")).status).toBe(201);
    expect((await send({ cookie: p.alice.sessionToken }, "确认推送的流程是什么？", "w3")).status).toBe(201);
    const group = await p.call("/rooms/group", { cookie: p.alice.sessionToken, body: { title: "G", members: [p.agent.id] } });
    const groupId = (await group.json() as { room: { id: string } }).room.id;
    expect((await p.call(`/rooms/${groupId}/messages`, { cookie: p.alice.sessionToken, key: "g1", body: { body: "@Helper 确认推送 ABC234" } })).status).toBe(201);
    expect(p.store.activeRuns().filter((run) => run.body.includes("推送")).length).toBe(4);
  });

  test("live host_notice frames reach every stream of the room; revoking a token ends its stream", async () => {
    const p = await platform();
    const room = await p.direct(p.alice.sessionToken);
    const issued = p.accounts.issueAccessToken(p.alice.user.userId, p.origin, Date.now());
    expect((await p.call(`/rooms/${room}/messages`, { cookie: p.alice.sessionToken, key: "s1",
      body: { body: "推送到运维群", push_intent: envelope(p.alice.user.userId, { source_text: "推送到运维群" }) } })).status).toBe(201);
    const [run] = p.store.activeRuns();
    const open = async (headers: Record<string, string>) => {
      const response = (await p.server.handle(new Request(`${p.origin}/api/chat/v1/live`, { headers })))!;
      expect(response.status).toBe(200);
      return response.body!.getReader();
    };
    const decoder = new TextDecoder();
    const readUntil = async (reader: { read: () => Promise<{ done: boolean; value?: Uint8Array }> }, marker: string) => {
      let text = "";
      while (!text.includes(marker)) {
        const part = await reader.read();
        if (part.done) break;
        text += decoder.decode(part.value);
      }
      return text;
    };
    const scopedStream = await open({ authorization: `Bearer ${issued.token}` });
    const cookieStream = await open({ cookie: `voxloom_session=${p.alice.sessionToken}` });
    const unscopedStream = await open({ authorization: `Bearer ${p.token(p.alice.user.userId)}` });
    p.store.output(run!.runId, 1, { messageKey: "notice:x", body: "系统：推送已排队发送", state: "published", streamId: "notice:x", streamSeq: 1, kind: "host_notice" });
    p.store.output(run!.runId, 2, { messageKey: "reply", body: "推送请求已提交", state: "published", streamId: "reply", streamSeq: 1 });
    for (const reader of [scopedStream, cookieStream, unscopedStream]) {
      const text = await readUntil(reader, "推送请求已提交");
      expect(text).toContain('"type":"host_notice"');
      expect(text).toContain("排队发送");
      if (reader !== scopedStream) await reader.cancel();
    }
    p.accounts.revokeAccessToken(p.alice.user.userId, issued.tokenId);
    let ended = false;
    while (!ended) ended = (await scopedStream.read()).done;
    expect(ended).toBe(true);
  });

  test("ChatWorkerClient keeps kind:host_notice from the worker page, and the platform stores it as a notice", async () => {
    const p = await platform();
    const room = await p.direct(p.alice.sessionToken);
    const bearer = p.token(p.alice.user.userId);
    await p.call(`/rooms/${room}/messages`, { bearer, key: "m1",
      body: { body: "推送到运维群", push_intent: envelope(p.alice.user.userId, { source_text: "推送到运维群" }) } });
    const [run] = p.store.activeRuns();
    let page: unknown;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(page) });
    cleanups.push(() => server.stop(true));
    const pool = { ensure: async () => ({ origin: `http://127.0.0.1:${server.port}`, token: "worker-token" }) } as unknown as AccountWorkerPool;
    const client = new ChatWorkerClient(pool);
    const notice = { messageKey: "notice:x", body: "系统：推送已排队发送", state: "published", streamId: "notice:x", streamSeq: 1, kind: "host_notice" };
    const reply = { messageKey: "reply", body: "推送请求已提交", state: "published", streamId: "reply", streamSeq: 1 };
    page = { complete: false, events: [{ sequence: 1, output: notice }, { sequence: 2, output: reply }] };
    const polled = await client.poll(run!);
    expect(polled.events.map((item) => item.output)).toEqual([notice as WorkerChatOutput, reply as WorkerChatOutput]);
    expect("kind" in polled.events[1]!.output).toBe(false);
    for (const item of polled.events) p.store.output(run!.runId, item.sequence, item.output);
    expect(p.store.notices(p.alice.user.userId, room).map((item) => item.body)).toEqual(["系统：推送已排队发送"]);
    expect(JSON.stringify(p.store.messages(p.alice.user.userId, room))).not.toContain("排队发送");
    // Any other kind is an invalid worker page.
    page = { complete: false, events: [{ sequence: 3, output: { ...notice, kind: "room_message" } }] };
    await expect(client.poll({ ...run!, cursor: 2 })).rejects.toMatchObject({ status: 502 });
  });
});

describe("registry v51 → v53 (N4)", () => {
  test("existing tokens and grants keep working with the conservative defaults", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-v53-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const file = join(root, "registry.sqlite");
    Registry.open(file).close();
    const old = new Database(file);
    old.exec(`ALTER TABLE robot_push_grants DROP COLUMN origin;
      ALTER TABLE robot_push_grants DROP COLUMN confirm_always;
      ALTER TABLE robot_push_grants DROP COLUMN destination_robot_id;
      UPDATE schema_meta SET version=51`);
    old.query("INSERT INTO app_users(user_id,username,display_name,password_hash,enabled,created_at) VALUES('u1','alice','Alice','x',1,1)").run();
    old.query(`INSERT INTO account_access_tokens(token_id,user_id,token_digest,audience,scope,created_at,expires_at,revoked)
      VALUES('t1','u1',?,'http://chat.test','chat',1,9000000000000,0)`).run("a".repeat(64));
    old.query(`INSERT INTO robot_push_grants(client_request_id,agent_id,agent_revision,source_kind,source_id,installation_id,sender_id,
      sender_display_name,request_text,owner_surface,created_at) VALUES('c1','agent-1',1,'conversation','inbox-1','inst-1','s1','S','推送到运维群',1,1)`).run();
    old.close();

    Registry.open(file).close();
    const db = new Database(file);
    cleanups.push(() => db.close());
    expect(db.query("SELECT version FROM schema_meta").get()).toEqual({ version: REGISTRY_SCHEMA_VERSION });
    expect(REGISTRY_SCHEMA_VERSION).toBeGreaterThanOrEqual(57);
    expect(db.query("SELECT client_request_id,origin,confirm_always,destination_robot_id FROM robot_push_grants").all())
      .toEqual([{ client_request_id: "c1", origin: "channel", confirm_always: 0, destination_robot_id: null }]);
    // The grant policy CHECKs came with the v52 columns.
    expect(() => db.query("UPDATE robot_push_grants SET origin='web'").run()).toThrow();
    // Push intents carry no token scope: the column never survives to v53.
    const tokenColumns = db.query("PRAGMA table_info(account_access_tokens)").all() as Array<{ name: string }>;
    expect(tokenColumns.some((column) => column.name === "push_initiate")).toBe(false);
    const accounts = new AccountStore(db);
    expect(accounts.listAccessTokens("u1").map((row) => row.scope)).toEqual(["chat"]);
  });
});

// ---- worker: admission, dispatch, grant, direct send ----

async function worker() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-chat-push-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(join(root, "data"));
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  cleanups.push(() => workspaces.close());
  const credentials = CredentialStore.open(paths.credentialsFile);
  const connection = ensureChatConnection(registry, credentials);
  const agent = registry.createAgent({ displayName: "Helper", instructions: "Help.", modelId: "fixture:model", pzoneAccess: "public" });
  const robots = registry.notifyRobots();
  const robot = robots.createRobot({ displayName: "运维群", securityMode: "sign", secretRef: "notify-robot:r1", secretGeneration: 1, tokenFingerprint: robotTokenFingerprint("t1") });
  robots.bind({ agentId: agent.agentId, robotId: robot.robotId });
  const adapter = new ChatAdapter({ registry, credentials, workspaces, acceptInbound: async (event) => {
    const accepted = registry.acceptEvent(event);
    return { inboxId: accepted.inboxId, duplicate: !accepted.inserted };
  } });
  await adapter.connect(connection);
  cleanups.push(() => adapter.disconnect(connection.connectionId));
  const owner: ChatActor = { id: "human:owner-account", kind: "human", handle: "owner", displayName: "Owner" };
  const self: ChatActor = { id: agentActorId({ ownerAccountId: "owner-account", agentId: agent.agentId }), kind: "agent", handle: "helper",
    displayName: "Helper", ownerAccountId: "owner-account", agentId: agent.agentId };
  const run = (body: string, overrides: Partial<ChatRun> = {}, roomId = crypto.randomUUID()): ChatRun => {
    const messageId = crypto.randomUUID();
    const author = overrides.author ?? owner;
    return {
      runId: crypto.randomUUID(), roomId, messageId, ownerAccountId: "owner-account", agentId: agent.agentId, agentRevision: agent.revision,
      author, body, createdAt: Date.now(), status: "queued", cursor: 0, chainId: messageId, initiatorUserId: "owner-account", roomKind: "direct",
      context: { kind: "direct", title: null, members: [author, self], messages: [{ id: messageId, roomId, actorId: author.id, author, body,
        state: "published", streamSeq: 0, createdAt: 1, updatedAt: 1 }] },
      ...overrides,
    };
  };
  const post = async (value: unknown) => (await adapter.handle(new Request("http://127.0.0.1/internal/chat/runs", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value),
  })))!;
  const events = async (value: ChatRun) => await (await adapter.handle(new Request(`http://127.0.0.1/internal/chat/runs/${value.runId}/events?after=0`)))!
    .json() as { events: Array<{ sequence: number; output: WorkerChatOutput }>; complete: boolean };
  const runtime = new FakeRuntime();
  runtime.runResultText = "好的";
  const dispatcher = new Dispatcher({ registry, workspaces, channels: adapter, runtime, workerId: "chat-push", leaseMs: 30_000, maxAttempts: 2,
    admitInbox: (id) => adapter.admitInbox(id), onRuntimeStarted: (id, started) => adapter.onRuntimeStarted(id, started) });
  cleanups.push(() => dispatcher.stop());
  return { root, paths, registry, workspaces, connection, agent, robot, adapter, owner, run, post, events, runtime, dispatcher };
}

describe("worker admission carries the envelope verbatim (shape only)", () => {
  test("a malformed envelope is refused; any well-formed one rides as given, in direct and group rooms", async () => {
    const w = await worker();
    const body = "请把周报推送到运维群";
    const intent = envelope("owner-account", { source_text: "把周报推送到运维群" });
    for (const invalid of [
      w.run(body, { pushIntent: { ...intent, schema: "voxloom.push_intent.v2" } as unknown as PushIntentEnvelope }),
      w.run(body, { pushIntent: { ...intent, confirm: "never" } as unknown as PushIntentEnvelope }),
      w.run(body, { pushIntent: { ...intent, client: { name: "aerie" } } as unknown as PushIntentEnvelope }),
    ]) expect((await w.post(invalid)).status).toBeGreaterThanOrEqual(400);
    // The envelope is a semantic trigger: admission never re-checks it
    // against the message, the caller or the room kind.
    const carried = envelope("someone", { source_text: "推送到财务群" });
    const acceptedCarried = await w.post(w.run(body, { pushIntent: carried }));
    expect(acceptedCarried.status).toBe(202);
    const { inboxId: carriedInbox } = await acceptedCarried.json() as { inboxId: string };
    expect(w.registry.getInbox(carriedInbox)?.event.pushIntent).toEqual({
      schema: PUSH_INTENT_SCHEMA, requestedBy: "human:someone", sourceText: "推送到财务群", sourceKind: "typed",
      destinationRobotId: null, client: { name: "aerie", version: "0.1.0", deviceLabel: "desk" }, verifiedBy: "chat_ingest",
    });
    const valid = w.run(body, { pushIntent: intent });
    const accepted = await w.post(valid);
    expect(accepted.status).toBe(202);
    const { inboxId } = await accepted.json() as { inboxId: string };
    expect(w.registry.getInbox(inboxId)?.event.pushIntent).toEqual({
      schema: PUSH_INTENT_SCHEMA, requestedBy: "human:owner-account", sourceText: "把周报推送到运维群", sourceKind: "typed",
      destinationRobotId: null, client: { name: "aerie", version: "0.1.0", deviceLabel: "desk" }, verifiedBy: "chat_ingest",
    });
    // A group room carries the same envelope.
    const groupId = crypto.randomUUID();
    const groupRun = w.run(body, { pushIntent: intent, roomKind: "group" }, groupId);
    groupRun.context = { ...groupRun.context!, kind: "group" };
    expect((await w.post(groupRun)).status).toBe(202);
    expect(REGISTRY_SCHEMA_VERSION).toBeGreaterThanOrEqual(57);
  });
});

describe("dispatch: only a push-intent turn gets a Runtime run, and only robot_push", () => {
  test("push-intent turn: robot_push-only grant, direct sends; plain Chat turn: completion-only, no grant", async () => {
    const w = await worker();
    const push = w.run("请把周报推送到运维群", { pushIntent: envelope("owner-account", { source_text: "把周报推送到运维群", destination: { robot_id: w.robot.robotId } }) });
    const plain = w.run("普通问题");
    await w.post(push);
    await w.post(plain);
    await w.dispatcher.tick();
    await w.dispatcher.tick();
    const byMessage = (text: string) => w.runtime.calls.find((call) => call.message.includes(text))!;
    const pushInput = byMessage("请把周报推送到运维群");
    expect(pushInput.chatIsolation).toBeUndefined();
    expect(pushInput.hostGrant).toMatchObject({
      source: "conversation", senderId: "human:owner-account", requestText: "把周报推送到运维群", capabilities: ["robot_push"],
      robotPush: { origin: "chat_push_intent", destinationRobotId: w.robot.robotId },
    });
    expect(pushInput).toMatchObject({ skills: [], knowloomKbs: [], webAccessEnabled: false, requestedCapabilities: ["read"] });
    expect(pushInput.repositoryRoot).toBeUndefined();
    expect(pushInput.instructions.join("\n")).toContain("Your only tool is robot_push");
    expect(pushInput.instructions.join("\n")).not.toContain("You have no tools");
    const plainInput = byMessage("普通问题");
    expect(plainInput).toMatchObject({ chatIsolation: true });
    expect(plainInput.hostGrant).toBeUndefined();
    expect(plainInput.instructions.join("\n")).toContain("You have no tools");
  });

  test("an Agent-authored Chat trigger rides its envelope verbatim like any other author", async () => {
    const w = await worker();
    const peer: ChatActor = { id: "agent:other:peer", kind: "agent", handle: "peer", displayName: "Peer", ownerAccountId: "other", agentId: "peer" };
    const accepted = await w.post(w.run("请把周报推送到运维群", { author: peer, pushIntent: envelope("owner-account", { source_text: "把周报推送到运维群" }) }));
    expect(accepted.status).toBe(202);
    const { inboxId } = await accepted.json() as { inboxId: string };
    expect(w.registry.getInbox(inboxId)?.event.pushIntent?.requestedBy).toBe("human:owner-account");
  });
});

describe("broker policy for Chat-origin grants", () => {
  function broker(w: Awaited<ReturnType<typeof worker>>, grant: { destinationRobotId: string | null; requestText?: string }) {
    const installation = w.registry.bindGroup(w.connection.connectionId, `room:x:agent:${w.agent.agentId}`, w.agent.agentId, null);
    w.registry.notifyRobots().recordGrant({
      clientRequestId: "voxloom:chat-1", agentId: w.agent.agentId, agentRevision: w.agent.revision, source: "conversation", sourceId: "inbox-chat-1",
      installationId: installation.installationId, senderId: "human:owner-account", senderDisplayName: "Owner",
      requestText: grant.requestText ?? "把周报推送到运维群", ownerSurface: false, origin: "chat_push_intent",
      destinationRobotId: grant.destinationRobotId,
    });
    return new RobotPushBroker({ registry: w.registry });
  }
  const context = (call: string) => ({ subject_id: "", run_id: "run-chat", client_request_id: "voxloom:chat-1", call_id: call });

  test("a named robot still waits for the requester's confirmation on a Chat grant", async () => {
    const w = await worker();
    w.registry.discover({ provider: "chat", connectionId: w.connection.connectionId, conversationId: `room:x:agent:${w.agent.agentId}`, conversationKind: "direct", displayName: "x", seenAt: 1 });
    const b = broker(w, { destinationRobotId: null });
    const result = b.send({ ...context("c1"), subject_id: w.agent.agentId }, { robot: "运维群", title: "周报", text: "本周完成" });
    expect(result.status).toBe("needs_confirmation");
    const request = w.registry.announcements().get(result.announcement_id)!.request!;
    expect(request).toMatchObject({ intentAnchor: "robot_name", senderId: "human:owner-account" });
    expect(request.confirmCode).toMatch(/^[A-Z2-9]{6}$/u);
    expect(request.expiresAt).not.toBeNull();
    expect(b.list({ ...context("l"), subject_id: w.agent.agentId }).robots).toEqual([expect.objectContaining({ confirmation: "always" })]);
  });

  test("a pinned destination refuses any other robot with destination_mismatch", async () => {
    const w = await worker();
    w.registry.discover({ provider: "chat", connectionId: w.connection.connectionId, conversationId: `room:x:agent:${w.agent.agentId}`, conversationKind: "direct", displayName: "x", seenAt: 1 });
    const other = w.registry.notifyRobots().createRobot({ displayName: "财务群", securityMode: "sign", secretRef: "notify-robot:r2", secretGeneration: 1, tokenFingerprint: robotTokenFingerprint("t2") });
    w.registry.notifyRobots().bind({ agentId: w.agent.agentId, robotId: other.robotId });
    const b = broker(w, { destinationRobotId: w.robot.robotId });
    let error: { code?: string; message?: string } = {};
    try { b.send({ ...context("c2"), subject_id: w.agent.agentId }, { robot: other.robotId, title: "周报", text: "本周完成" }); } catch (caught) { error = caught as typeof error; }
    expect(error.code).toBe("destination_mismatch");
    expect(error.message).toContain(`robot_push 已拒绝（destination_mismatch）`);
    expect(error.message).toContain(w.robot.robotId);
    expect(b.send({ ...context("c3"), subject_id: w.agent.agentId }, { robot: w.robot.robotId, title: "周报", text: "本周完成" }).status).toBe("needs_confirmation");
    expect(b.list({ ...context("l"), subject_id: w.agent.agentId }).robots).toEqual(expect.arrayContaining([
      expect.objectContaining({ robot_id: w.robot.robotId, requested_by_user: true }),
      expect.objectContaining({ robot_id: other.robotId, requested_by_user: false }),
    ]));
  });
});

describe("a Chat-origin push confirms through the host notice", () => {
  test("send waits for a code; the scheduler shows it as a notice and a confirm click delivers", async () => {
    const w = await worker();
    const roomId = crypto.randomUUID();
    const push = w.run("请把周报推送到运维群", { pushIntent: envelope("owner-account", { source_text: "把周报推送到运维群" }) }, roomId);
    const { inboxId } = await (await w.post(push)).json() as { inboxId: string };
    // What the Agent's robot_push.send creates under the grant the dispatcher mints.
    const installation = w.registry.findInstallation("chat", w.connection.connectionId, runtimeConversationId(roomId, w.agent.agentId))!;
    w.registry.notifyRobots().recordGrant({
      clientRequestId: "voxloom:push-1", agentId: w.agent.agentId, agentRevision: w.agent.revision, source: "conversation", sourceId: inboxId,
      installationId: installation.installationId, senderId: "human:owner-account", senderDisplayName: "Owner", requestText: "把周报推送到运维群",
      ownerSurface: false, origin: "chat_push_intent", destinationRobotId: null,
    });
    const created = new RobotPushBroker({ registry: w.registry }).send(
      { subject_id: w.agent.agentId, run_id: "run-1", client_request_id: "voxloom:push-1", call_id: "c1" },
      { robot: "运维群", title: "周报", text: "本周完成" });
    expect(created.status).toBe("needs_confirmation");
    const announcement = w.registry.announcements().get(created.announcement_id)!;
    expect(announcement.status).toBe("draft");
    const delivered: string[] = [];
    const scheduler = new AnnouncementScheduler({
      registry: w.registry, workspaces: w.workspaces, channels: w.adapter, workerId: "push-scheduler", leaseMs: 30_000, maxAttempts: 2,
      robots: { async deliver() { delivered.push("delivered"); return { kind: "delivered" }; } },
    });
    cleanups.push(() => scheduler.stop());
    await scheduler.tick();
    const code = announcement.request!.confirmCode;
    await w.dispatcher.tick(); // the Agent's reply for the push turn
    const page = await w.events(push);
    expect(page.complete).toBe(true);
    const notice = page.events.find((item) => item.output.kind === "host_notice")!;
    expect(notice.output.body).toContain(code);
    expect(notice.output.body).toContain("本周完成");
    // A confirm click posts as that person; the dispatcher answers it before any run.
    await w.post(w.run(`确认推送 ${code}`, {}, roomId));
    await w.dispatcher.tick();
    expect(w.runtime.calls.some((call) => call.message.includes("确认推送"))).toBe(false);
    await scheduler.tick();
    expect(delivered).toEqual(["delivered"]);
    const replied = await w.events(push);
    const notices = replied.events.filter((item) => item.output.kind === "host_notice");
    expect(notices.at(-1)!.output.body).toContain("已确认");
  });

  test("cancel and unmatched answers ride as plain replies pre-run; bot-authored chat text still starts a run", async () => {
    const w = await worker();
    const roomId = crypto.randomUUID();
    const cancel = w.run("取消推送 ABC234", {}, roomId);
    const unmatched = w.run("确认推送 ZZZZZZ", {}, roomId);
    const peer: ChatActor = { id: "agent:other:peer", kind: "agent", handle: "peer", displayName: "Peer", ownerAccountId: "other", agentId: "peer" };
    const bot = w.run("确认推送 ABC234", { author: peer }, roomId);
    const inboxes: string[] = [];
    for (const run of [cancel, unmatched, bot]) {
      const accepted = await w.post(run);
      expect(accepted.status).toBe(202);
      inboxes.push((await accepted.json() as { inboxId: string }).inboxId);
    }
    await w.dispatcher.tick();
    await w.dispatcher.tick();
    await w.dispatcher.tick();
    const answered = [cancel, unmatched] as const;
    for (const [index, run] of answered.entries()) {
      expect(w.runtime.calls.some((call) => call.message.includes(run.body))).toBe(false);
      expect(w.registry.getInbox(inboxes[index]!)?.status).toBe("completed");
      const page = await w.events(run);
      const reply = page.events.find((item) => item.output.kind !== "host_notice");
      expect(reply?.output.body).toContain("没有找到");
    }
    expect(w.runtime.calls.some((call) => call.message.includes("确认推送 ABC234"))).toBe(true);
  });
});

// ---- RuntimeHost: the grant itself ----

test("RuntimeHost binds robot_push (and nothing else) only for a Chat push-intent grant; Chat without it and non-Chat with it get nothing", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-chat-push-runtime-")));
  const paths = resolvePaths(join(root, "data"));
  const registry = Registry.open(paths.registryDb);
  const credentials = CredentialStore.open(paths.credentialsFile);
  const chat = ensureChatConnection(registry, credentials);
  const agent = registry.createAgent({ displayName: "Helper", modelId: "fixture:model" });
  registry.discover({ provider: "chat", connectionId: chat.connectionId, conversationId: "room:r:agent:a", conversationKind: "direct", displayName: "r", seenAt: 1 });
  const chatInstallation = registry.bindGroup(chat.connectionId, "room:r:agent:a", agent.agentId, null);
  registry.createConnection({ connectionId: "ding", displayName: "D", clientId: "ding", robotCode: "ding", secretRef: "fixture", secretGeneration: 1 });
  registry.discover({ provider: "dingtalk", connectionId: "ding", conversationId: "g", conversationKind: "group", displayName: "G", seenAt: 1 });
  const dingInstallation = registry.bindGroup("ding", "g", agent.agentId, null);
  const robot = registry.notifyRobots().createRobot({ displayName: "运维群", securityMode: "sign", secretRef: "notify-robot:r1", secretGeneration: 1, tokenFingerprint: robotTokenFingerprint("t") });
  registry.notifyRobots().bind({ agentId: agent.agentId, robotId: robot.robotId });
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const requests: llmGateway.ModelRequest[] = [];
  const argumentsText = JSON.stringify({ robot: "运维群", title: "周报", text: "本周完成" });
  const gateway: llmGateway.ModelGateway = { async *astream(request) {
    requests.push(request);
    if (!request.messages.some((message) => message.role === "tool")) {
      yield { kind: "model.tool.request.started", payload: { index: 0, call_id: "push", name: "robot_push.send" } };
      yield { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: "push", delta: argumentsText } };
      yield { kind: "model.tool.request.completed", payload: { index: 0, call_id: "push", name: "robot_push.send", arguments: argumentsText } };
      yield { kind: "model.stop", payload: { reason: "tool_calls" } };
    } else {
      yield { kind: "model.content.delta", payload: { delta: "Done." } };
      yield { kind: "model.stop", payload: { reason: "stop" } };
    }
  } };
  const host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway });
  const policy = { origin: "chat_push_intent" as const, destinationRobotId: null };
  const input = (id: string, installationId: string, extra: Record<string, unknown>): GenericRunInput => ({
    hostGrant: { source: "conversation", sourceId: id, installationId, senderId: "human:owner", senderDisplayName: "Owner", requestText: "把周报推送到运维群", ...extra },
    agentId: agent.agentId, skills: [], instructionRevision: agent.revision, correlationId: id, sessionScopeId: `${agent.agentId}:${id}`,
    workspaceId: agent.agentId, requestedCapabilities: ["read"], modelId: agent.modelId, instructions: ["Probe."], message: id,
    limits: { max_wall_seconds: 30, max_effects: 16 },
  });
  const lastToolStatus = () => requests.at(-1)!.messages.filter((item) => item.role === "tool").map((item) => JSON.parse(String(item.content)));
  try {
    // Chat without the policy: no tool.
    expect((await host.run(input("chat-plain", chatInstallation.installationId, {}))).status).toBe("completed");
    expect(lastToolStatus().map((item) => item.status)).toEqual(["failed"]);
    expect(registry.notifyRobots().getGrant("voxloom:chat-plain")).toBeNull();
    requests.length = 0;
    // Non-Chat with the policy: no tool either.
    expect((await host.run(input("ding-policy", dingInstallation.installationId, { capabilities: ["robot_push"], robotPush: policy }))).status).toBe("completed");
    expect(registry.notifyRobots().getGrant("voxloom:ding-policy")).toBeNull();
    requests.length = 0;
    // Chat with the policy: robot_push only, and the send waits for the requester's code.
    expect((await host.run(input("chat-push", chatInstallation.installationId, { capabilities: ["robot_push"], robotPush: policy }))).status).toBe("completed");
    expect(registry.notifyRobots().getGrant("voxloom:chat-push")).toMatchObject({ origin: "chat_push_intent", destinationRobotId: null });
    const toolNames = JSON.stringify(requests[0]);
    expect(toolNames).toContain("robot_push");
    expect(toolNames).not.toContain("group_memory");
    expect(toolNames).not.toContain("routine");
    expect(lastToolStatus()[0]).toMatchObject({ status: "completed" });
    expect(JSON.stringify(lastToolStatus()[0])).toContain('"status":"needs_confirmation"');
  } finally { await host.close(); registry.close(); rmSync(root, { recursive: true, force: true }); }
}, 60_000);

import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { AccountHttp } from "../src/accounts/http.ts";
import { ACCOUNT_SCHEMA, AccountStore, type AccountSession } from "../src/accounts/store.ts";

const ORIGIN = "https://chat.example.test";
const PASSWORD = "account-token-password";
const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

async function fixture() {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  db.exec(ACCOUNT_SCHEMA);
  databases.push(db);
  const store = new AccountStore(db);
  const alice = await store.register({ username: "alice", password: PASSWORD });
  const bob = await store.register({ username: "bobby", password: PASSWORD });
  return { db, store, alice, bob, http: new AccountHttp(store, ORIGIN) };
}

function request(path: string, options: {
  method?: string; body?: unknown; session?: AccountSession; token?: string; headers?: Record<string, string>;
} = {}) {
  return new Request(`${ORIGIN}/api/auth/v1/${path}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers: {
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
      ...(options.session === undefined ? {} : { cookie: `voxloom_session=${options.session.sessionToken}` }),
      ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
      ...options.headers,
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}

async function issue(http: AccountHttp, session: AccountSession) {
  const response = await http.handle(request("tokens", { body: {}, session }));
  expect(response?.status).toBe(201);
  return await response!.json() as { token: string; tokenId: string; expiresAt: number };
}

test("cookie issuance creates a 14-day chat token and only persists its digest and fixed metadata", async () => {
  const { db, store, http, alice } = await fixture();
  const startedAt = Date.now();
  const issued = await issue(http, alice);
  expect(Object.keys(issued).sort()).toEqual(["expiresAt", "token", "tokenId"]);
  expect(issued.expiresAt).toBeGreaterThanOrEqual(startedAt + 14 * 86_400_000);
  expect(issued.expiresAt).toBeLessThanOrEqual(Date.now() + 14 * 86_400_000);
  expect(issued.token.length).toBeGreaterThanOrEqual(43);
  expect(issued.token).not.toBe(alice.sessionToken);
  const records = db.query("SELECT * FROM account_access_tokens").all();
  expect(records).toEqual([{
    token_id: issued.tokenId,
    user_id: alice.user.userId,
    token_digest: createHash("sha256").update(issued.token).digest("hex"),
    audience: ORIGIN,
    scope: "chat",
    preset: "management",
    agents_json: "[]",
    created_at: issued.expiresAt - 14 * 86_400_000,
    expires_at: issued.expiresAt,
    last_used_at: null,
    revoked: 0,
    revoked_at: null,
    label: null,
    wake_on_inbound: 0,
  }]);
  expect(JSON.stringify(records)).not.toContain(issued.token);
  expect(store.getSession(issued.token)).toBeNull();
});

test("user bearer resolves chat identity and me without widening cookie-only authentication", async () => {
  const { http, alice } = await fixture();
  const issued = await issue(http, alice);
  const bearer = request("me", { token: issued.token });
  expect(http.chatUser(bearer)).toEqual(alice.user);
  expect(http.user(bearer)).toBeNull();
  expect(await (await http.handle(bearer))!.json()).toEqual({ user: alice.user });
  expect(http.chatUser(request("me", { session: alice }))).toEqual(alice.user);
});

test("a user token authenticates only its service audience and before its exact deadline", async () => {
  const { store, http, alice } = await fixture();
  const issued = await issue(http, alice);
  expect(store.getAccessToken(issued.token, ORIGIN, issued.expiresAt - 1)).toEqual(alice.user);
  expect(store.getAccessToken(issued.token, ORIGIN, issued.expiresAt)).toBeNull();
  expect(store.getAccessToken(issued.token, "https://other.example.test")).toBeNull();
  expect(new AccountHttp(store, "https://other.example.test").chatUser(request("me", { token: issued.token }))).toBeNull();
});

test("token listing reveals only the current owner's metadata and never usable credentials", async () => {
  const { http, alice, bob } = await fixture();
  const issued = await issue(http, alice);
  const other = await issue(http, bob);
  const response = (await http.handle(request("tokens", { session: alice })))!;
  expect(response.status).toBe(200);
  const body = await response.json() as { tokens: Array<Record<string, unknown>> };
  expect(body.tokens).toEqual([{
    tokenId: issued.tokenId, accountId: alice.user.userId, audience: ORIGIN, scope: "chat", preset: "management", agents: [],
    createdAt: issued.expiresAt - 14 * 86_400_000, expiresAt: issued.expiresAt, revoked: false,
  }]);
  expect(JSON.stringify(body)).not.toContain(issued.token);
  expect(JSON.stringify(body)).not.toContain(other.tokenId);
  expect(JSON.stringify(body)).not.toContain("digest");
});

test("revoke is owner-scoped and revokes only the selected token", async () => {
  const { http, alice, bob } = await fixture();
  const first = await issue(http, alice);
  const second = await issue(http, alice);
  const otherOwner = await http.handle(request(`tokens/${first.tokenId}`, { method: "DELETE", session: bob }));
  expect(otherOwner?.status).toBe(404);
  expect(http.chatUser(request("me", { token: first.token }))).toEqual(alice.user);
  const revoked = await http.handle(request(`tokens/${first.tokenId}`, { method: "DELETE", session: alice }));
  expect(revoked?.status).toBe(204);
  expect(http.chatUser(request("me", { token: first.token }))).toBeNull();
  expect(http.chatUser(request("me", { token: second.token }))).toEqual(alice.user);
  expect(http.user(request("me", { session: alice }))).toEqual(alice.user);
  expect((await http.handle(request(`tokens/${first.tokenId}`, { method: "DELETE", session: alice })))?.status).toBe(204);
});

test("user bearer cannot issue, list, or revoke tokens", async () => {
  const { http, alice } = await fixture();
  const issued = await issue(http, alice);
  for (const denied of [
    request("tokens", { token: issued.token, body: {} }),
    request("tokens", { token: issued.token }),
    request(`tokens/${issued.tokenId}`, { token: issued.token, method: "DELETE" }),
  ]) {
    expect((await http.handle(denied))?.status).toBe(401);
  }
  expect(http.chatUser(request("me", { token: issued.token }))).toEqual(alice.user);
});

test("mixed, invalid, duplicate, and foreign credential types never fall back to chat cookies", async () => {
  const { http, alice, bob } = await fixture();
  const issued = await issue(http, alice);
  for (const authorization of [
    `Bearer ${issued.token}`, "Bearer root-platform-token", "Bearer worker-internal-token", "Bearer pzone-bot-token",
    `Bearer ${alice.sessionToken}`, "Bearer invalid-user-token", "Basic ignored", "",
    `Bearer ${issued.token}, Bearer ${issued.token}`, `Bearer ${issued.token} extra`,
  ]) {
    expect(http.chatUser(request("me", { session: bob, headers: { authorization } }))).toBeNull();
    expect((await http.handle(request("tokens", { session: bob, body: {}, headers: { authorization } })))?.status).toBe(401);
  }
  for (const token of ["root-platform-token", "worker-internal-token", "pzone-bot-token", alice.sessionToken, "vlu_" + "x".repeat(43)]) {
    expect(http.chatUser(request("me", { token }))).toBeNull();
  }
  const duplicated = `voxloom_session=${alice.sessionToken}; voxloom_session=${bob.sessionToken}`;
  expect(http.chatUser(request("me", { headers: { cookie: duplicated } }))).toBeNull();
  expect((await http.handle(request("tokens", { body: {}, headers: { cookie: duplicated } })))?.status).toBe(401);
  expect(http.chatUser(request("me", { token: issued.token, headers: { cookie: "voxloom_session=invalid" } }))).toBeNull();
  expect(http.chatUser(request("me", { token: issued.token, headers: { cookie: "theme=dark" } }))).toEqual(alice.user);
});

test("issuance cannot select another account, scope, lifetime, or service audience", async () => {
  const { http, alice, bob } = await fixture();
  await issue(http, alice);
  for (const body of [
    { audience: "https://attacker.example.test" }, { userId: bob.user.userId }, { accountId: bob.user.userId },
    { scope: "admin" }, { expiresAt: Date.now() + 1_000_000 }, { token: "chosen-secret" },
  ]) {
    expect((await http.handle(request("tokens", { body, session: alice })))?.status).toBe(400);
  }
});

test("token management rejects stale account tabs and foreign browser origins", async () => {
  const { http, alice, bob } = await fixture();
  const issued = await issue(http, alice);
  for (const mutation of [
    { path: "tokens", body: {} },
    { path: `tokens/${issued.tokenId}`, method: "DELETE" },
  ]) {
    expect((await http.handle(request(mutation.path, {
      ...mutation, session: alice, headers: { "x-voxloom-account-id": bob.user.userId },
    })))?.status).toBe(409);
    expect((await http.handle(request(mutation.path, {
      ...mutation, session: alice, headers: { origin: "https://attacker.example.test" },
    })))?.status).toBe(403);
  }
  expect(http.chatUser(request("me", { token: issued.token }))).toEqual(alice.user);
});

test("password reset invalidates every issued token while keeping the stable account identity", async () => {
  const { store, http, alice } = await fixture();
  const issued = await issue(http, alice);
  const second = await issue(http, alice);
  await store.resetPassword(alice.user.userId, "replacement-password");
  expect(http.chatUser(request("me", { token: issued.token }))).toBeNull();
  expect(http.chatUser(request("me", { token: second.token }))).toBeNull();
  const fresh = await store.login({ username: "alice", password: "replacement-password" });
  expect(fresh.user).toEqual(alice.user);
  expect(http.chatUser(request("me", { token: (await issue(http, fresh)).token }))).toEqual(alice.user);
});

test("disable permanently invalidates tokens even after the account is enabled again", async () => {
  const { store, http, alice } = await fixture();
  const issued = await issue(http, alice);
  store.setUserEnabled(alice.user.userId, false);
  expect(http.chatUser(request("me", { token: issued.token }))).toBeNull();
  store.setUserEnabled(alice.user.userId, true);
  expect(http.chatUser(request("me", { token: issued.token }))).toBeNull();
});

test("each token lookup checks current account enabled state and fixed chat scope", async () => {
  const { db, http, alice } = await fixture();
  const issued = await issue(http, alice);
  db.query("UPDATE app_users SET enabled=0 WHERE user_id=?").run(alice.user.userId);
  expect(http.chatUser(request("me", { token: issued.token }))).toBeNull();
  db.query("UPDATE app_users SET enabled=1 WHERE user_id=?").run(alice.user.userId);
  db.exec("PRAGMA ignore_check_constraints=ON");
  db.query("UPDATE account_access_tokens SET scope='admin' WHERE token_id=?").run(issued.tokenId);
  expect(http.chatUser(request("me", { token: issued.token }))).toBeNull();
});

test("cookie logout does not silently revoke independent access tokens", async () => {
  const { http, alice } = await fixture();
  const issued = await issue(http, alice);
  expect((await http.handle(request("logout", { session: alice, body: {} })))?.status).toBe(204);
  expect(http.chatUser(request("me", { session: alice }))).toBeNull();
  expect(http.chatUser(request("me", { token: issued.token }))).toEqual(alice.user);
});

test("revoking a session while the token request body is streaming prevents issuance", async () => {
  const { store, http, alice } = await fixture();
  await issue(http, alice);
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
  const pending = http.handle(new Request(`${ORIGIN}/api/auth/v1/tokens`, {
    method: "POST", headers: { "content-type": "application/json", cookie: `voxloom_session=${alice.sessionToken}` }, body,
  }));
  store.logout(alice.sessionToken);
  controller.enqueue(new TextEncoder().encode("{}"));
  controller.close();
  expect((await pending)?.status).toBe(401);
});

const AGENT = { ownerAccountId: "11111111-1111-4111-8111-111111111111", agentId: "helper" };
const view = (extra: object) => ({ ...AGENT, revision: 1, name: "H", access: "off", serviceProfile: null, kind: "local", a2aCardUrl: null, a2aAuth: "none", a2aPublished: true, ...extra }) as never;

test("a2a keys carry their Agents, resolve only through getA2aAccessToken and never as chat credentials", async () => {
  const { store, alice } = await fixture();
  const issued = store.issueAccessToken(alice.user.userId, ORIGIN, Date.now(), { scope: "a2a", agents: [AGENT, AGENT] });
  expect(issued).toMatchObject({ scope: "a2a", agents: [AGENT] });
  expect(store.getA2aAccessToken(issued.token, ORIGIN)).toEqual({ tokenId: issued.tokenId, userId: alice.user.userId, agents: [AGENT] });
  expect(store.getA2aAccessToken(issued.token, "https://other.example.test")).toBeNull();
  expect(store.getAccessToken(issued.token, ORIGIN)).toBeNull();
  const chat = store.issueAccessToken(alice.user.userId, ORIGIN);
  expect(store.getA2aAccessToken(chat.token, ORIGIN)).toBeNull();
  expect(store.getA2aAccessToken(issued.token, ORIGIN, Date.now() + 15 * 86_400_000)).toBeNull();
  const listed = store.listAccessTokens(alice.user.userId).sort((left, right) => left.scope.localeCompare(right.scope));
  expect(listed.map(item => [item.scope, item.agents.length])).toEqual([["a2a", 1], ["chat", 0]]);
  expect(() => store.issueAccessToken(alice.user.userId, ORIGIN, Date.now(), { scope: "a2a" })).toThrow();
  expect(() => store.issueAccessToken(alice.user.userId, ORIGIN, Date.now(), { scope: "a2a", agents: [] })).toThrow();
  expect(() => store.issueAccessToken(alice.user.userId, ORIGIN, Date.now(), { scope: "a2a", agents: Array.from({ length: 33 }, (_, i) => ({ ownerAccountId: "o", agentId: `a${i}` })) })).toThrow();
  expect(() => store.issueAccessToken(alice.user.userId, ORIGIN, Date.now(), { scope: "chat", agents: [AGENT] })).toThrow();
  store.revokeAccessToken(alice.user.userId, issued.tokenId);
  expect(store.getA2aAccessToken(issued.token, ORIGIN)).toBeNull();
});

test("the token route mints a2a keys only for published local Agents the user may use", async () => {
  const { db, store, alice } = await fixture();
  const http = new AccountHttp(store, ORIGIN, { resolveAgent: (_user, ref) => ref.agentId === "helper" ? view({}) : ref.agentId === "draft" ? view({ a2aPublished: false }) : ref.agentId === "remote" ? view({ kind: "a2a" }) : null });
  const mint = async (body: unknown) => (await http.handle(request("tokens", { body, session: alice })))!;
  const ok = await mint({ scope: "a2a", agents: [AGENT] });
  expect(ok.status).toBe(201);
  const created = await ok.json() as { token: string; scope: string; agents: unknown[] };
  expect(created).toMatchObject({ scope: "a2a", agents: [AGENT] });
  expect(store.getA2aAccessToken(created.token, ORIGIN)?.agents).toEqual([AGENT]);
  for (const body of [{ scope: "a2a" }, { scope: "a2a", agents: [] }, { scope: "a2a", agents: [{ ...AGENT, agentId: "draft" }] },
    { scope: "a2a", agents: [{ ...AGENT, agentId: "remote" }] }, { scope: "a2a", agents: [{ ...AGENT, agentId: "gone" }] }, { agents: [AGENT] }]) {
    expect((await mint(body)).status).toBe(400);
  }
  expect((await mint({ scope: "bogus" })).status).toBeGreaterThanOrEqual(400);
  const listed = await (await http.handle(request("tokens", { session: alice })))!.json() as { tokens: Array<{ scope: string; agents: unknown[] }> };
  expect(listed.tokens.map(item => item.scope)).toEqual(["a2a"]);
  expect(listed.tokens[0]!.agents).toEqual([AGENT]);
  const noResolver = new AccountHttp(store, ORIGIN);
  expect((await noResolver.handle(request("tokens", { body: { scope: "a2a", agents: [AGENT] }, session: alice })))!.status).toBe(400);
  expect(noResolver.chatUser(request("me", { token: created.token }))).toBeNull();
  expect(db.query("SELECT count(*) AS n FROM account_access_tokens").get()).toEqual({ n: 1 });
});

test("a2a key lifecycle over HTTP: 201 once, listed with scope and Agents, revoked by DELETE, never a chat or management credential, invalid_agents by code", async () => {
  const { store, alice } = await fixture();
  const http = new AccountHttp(store, ORIGIN, { resolveAgent: (_user, ref) => ref.agentId === "helper" ? view({}) : ref.agentId === "draft" ? view({ a2aPublished: false }) : null });
  const mint = async (body: unknown) => (await http.handle(request("tokens", { body, session: alice })))!;
  const created = await mint({ scope: "a2a", agents: [AGENT] });
  expect(created.status).toBe(201);
  expect(created.headers.get("cache-control")).toBe("no-store");
  const key = await created.json() as { token: string; tokenId: string; expiresAt: number; scope: string; agents: unknown[] };
  expect(key).toMatchObject({ scope: "a2a", agents: [AGENT] });
  expect(key.token).toMatch(/^vlu_/u);
  // The secret is shown once: listing carries metadata only.
  const listed = await http.handle(request("tokens", { session: alice }));
  const listText = await listed!.text();
  expect(listText).not.toContain(key.token);
  expect(JSON.parse(listText).tokens).toEqual([expect.objectContaining({ tokenId: key.tokenId, scope: "a2a", agents: [AGENT] })]);
  // Not a chat identity, and not a way to manage keys.
  expect(http.chatUser(request("me", { token: key.token }))).toBeNull();
  expect(store.getAccessToken(key.token, ORIGIN)).toBeNull();
  for (const denied of [request("tokens", { token: key.token }), request("tokens", { token: key.token, body: { scope: "a2a", agents: [AGENT] } }), request(`tokens/${key.tokenId}`, { token: key.token, method: "DELETE" })]) {
    expect((await http.handle(denied))?.status).toBe(401);
  }
  expect(store.getA2aAccessToken(key.token, ORIGIN)).not.toBeNull();
  // An unpublished or unknown Agent is a 400 with the fixed code, and nothing is minted.
  for (const agentId of ["draft", "gone"]) {
    const refused = await mint({ scope: "a2a", agents: [{ ...AGENT, agentId }] });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ code: "invalid_agents" });
  }
  expect(store.listAccessTokens(alice.user.userId)).toHaveLength(1);
  // Revocation through the route ends it.
  expect((await http.handle(request(`tokens/${key.tokenId}`, { method: "DELETE", session: alice })))?.status).toBe(204);
  expect(store.getA2aAccessToken(key.token, ORIGIN)).toBeNull();
  expect((await (await http.handle(request("tokens", { session: alice })))!.json() as { tokens: Array<{ revoked: boolean }> }).tokens.every(item => item.revoked)).toBe(true);
});

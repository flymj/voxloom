import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ACCOUNT_SCHEMA, AccountStore } from "../src/accounts/store.ts";
import { AccountHttp } from "../src/accounts/http.ts";

const databases: Database[] = [];
const origin = "http://127.0.0.1:48791";

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function fixture() {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  db.exec(ACCOUNT_SCHEMA);
  databases.push(db);
  const store = new AccountStore(db);
  return { db, store, http: new AccountHttp(store, origin) };
}

function request(path: string, body?: unknown, cookie?: string, requestOrigin = origin) {
  return new Request(`${origin}/api/auth/v1/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      origin: requestOrigin,
      "content-type": "application/json",
      ...(cookie === undefined ? {} : { cookie }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test("registration without an invitation establishes an HttpOnly session without returning a token", async () => {
  const { store, http } = fixture();
  const response = (await http.handle(request("register", {
    username: "alice",
    password: "Alice-password-123",
    displayName: "Alice",
  })))!;
  expect(response.status).toBe(201);
  const cookie = response.headers.get("set-cookie")!;
  expect(cookie).toContain("HttpOnly");
  expect(cookie).toContain("SameSite=Strict");
  expect(cookie).toContain("Path=/");
  const body = await response.json() as { user: { userId: string; username: string } };
  expect(Object.keys(body)).toEqual(["user"]);
  expect(body.user.username).toBe("alice");
  expect(JSON.stringify(body)).not.toContain("password");
  expect(JSON.stringify(body)).not.toContain("sessionToken");
  const me = (await http.handle(request("me", undefined, cookie.split(";")[0])))!;
  expect(me.status).toBe(200);
  expect((await me.json() as { user: { userId: string } }).user.userId).toBe(body.user.userId);
});

test("HTTP registration rejects the removed invitationCode field and identity or role injection", async () => {
  const { store, http } = fixture();
  for (const fields of [{ invitationCode: "legacy" }, { userId: "victim" }, { role: "admin" }]) {
    const response = await http.handle(request("register", { username: "alice", password: "Alice-password-123", ...fields }));
    expect(response?.status).toBe(400);
  }
  expect(store.listUsers()).toEqual([]);
});

test("registration failures remain rate limited without invitations", async () => {
  const { store, http } = fixture();
  const statuses: number[] = [];
  for (let index = 0; index < 12; index++) {
    statuses.push((await http.handle(request("register", { username: "alice", password: "short" })))!.status);
  }
  expect(statuses.slice(0, 10)).toEqual(Array(10).fill(400));
  expect(statuses.slice(10)).toEqual([429, 429]);
  expect(store.listUsers()).toEqual([]);
});

test("logout revokes the cookie and old session, and credentials support a fresh login", async () => {
  const { store, http } = fixture();
  const session = await store.register({
    username: "alice",
    password: "Alice-password-123",
  });
  const login = (await http.handle(request("login", { username: "alice", password: "Alice-password-123" })))!;
  expect(login.status).toBe(200);
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  expect(http.user(request("me", undefined, cookie))?.userId).toBe(session.user.userId);
  const logout = (await http.handle(request("logout", {}, cookie)))!;
  expect(logout.status).toBe(204);
  expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
  expect(http.user(request("me", undefined, cookie))).toBeNull();
  expect((await http.handle(request("me", undefined, cookie)))!.status).toBe(401);
});

test("switching accounts revokes only the previous browser session", async () => {
  const { store, http } = fixture();
  const alice = await store.register({ username: "alice", password: "Alice-password-123" });
  const bob = await store.register({ username: "bobby", password: "Bobby-password-123" });
  const switched = await http.handle(request("login", { username: "bobby", password: "Bobby-password-123" }, `voxloom_session=${alice.sessionToken}`));
  expect(switched!.status).toBe(200);
  expect(store.getSession(alice.sessionToken)).toBeNull();
  expect(store.getSession(bob.sessionToken)?.userId).toBe(bob.user.userId);
});

test("a stale-tab logout cannot revoke the new account cookie", async () => {
  const { store, http } = fixture();
  const bob = await store.register({ username: "bobby", password: "Bobby-password-123" });
  const stale = request("logout", {}, `voxloom_session=${bob.sessionToken}`);
  stale.headers.set("x-voxloom-account-id", "previous-alice-account");
  const response = await http.handle(stale);
  expect(response!.status).toBe(409);
  expect(response!.headers.get("set-cookie")).toBeNull();
  expect(store.getSession(bob.sessionToken)?.userId).toBe(bob.user.userId);
});

test("failed account switching leaves the current browser session valid", async () => {
  const { store, http } = fixture();
  const alice = await store.register({ username: "alice", password: "Alice-password-123" });
  const failed = await http.handle(request("login", { username: "bobby", password: "Invalid-password-123" }, `voxloom_session=${alice.sessionToken}`));
  expect(failed!.status).toBe(401);
  expect(store.getSession(alice.sessionToken)?.userId).toBe(alice.user.userId);
});

test("auth mutations require JSON content type regardless of origin", async () => {
  const { http } = fixture();
  const response = (await http.handle(request("login", { username: "alice", password: "secret-password" }, undefined, "https://attacker.invalid")))!;
  expect(response.status).toBe(401);
  const missingOrigin = await http.handle(new Request(`${origin}/api/auth/v1/login`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  }));
  expect(missingOrigin!.status).toBe(400);
  const notJson = await http.handle(new Request(`${origin}/api/auth/v1/login`, {
    method: "POST", headers: { origin, "content-type": "text/plain" }, body: "{}",
  }));
  expect(notJson!.status).toBe(415);
});

test("registration cannot choose its identity or role", async () => {
  const { store, http } = fixture();
  const response = (await http.handle(request("register", {
    username: "alice", password: "Alice-password-123", role: "admin", userId: "victim",
  })))!;
  expect(response.status).toBe(400);
  expect(store.listUsers()).toHaveLength(0);
});

test("authentication rejects malformed and oversized streamed bodies without echoing input", async () => {
  const { http } = fixture();
  const malformed = await http.handle(new Request(`${origin}/api/auth/v1/login`, {
    method: "POST", headers: { origin, "content-type": "application/json" }, body: "{secret-password",
  }));
  expect(malformed!.status).toBe(400);
  expect(await malformed!.text()).not.toContain("secret-password");
  const oversized = await http.handle(request("login", { username: "alice", password: "x".repeat(20_000) }));
  expect(oversized!.status).toBe(413);
});

test("login failures are bounded before repeated password verification", async () => {
  const { http } = fixture();
  const statuses: number[] = [];
  for (let index = 0; index < 12; index += 1) {
    statuses.push((await http.handle(request("login", { username: "missing-user", password: "wrong-password" })))!.status);
  }
  expect(statuses[0]).toBe(401);
  expect(statuses.at(-1)).toBe(429);
});

test("session cookie parsing ignores unrelated and rejects ambiguous cookies", () => {
  const { http } = fixture();
  expect(http.sessionToken(request("me", undefined, "other=hello"))).toBeNull();
  expect(http.sessionToken(request("me", undefined, "voxloom_session=a; voxloom_session=b"))).toBeNull();
  expect(http.sessionToken(request("me", undefined, "voxloom_session=%ZZ"))).toBeNull();
});

test("successful registration notifies afterRegister with the new user id", async () => {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  db.exec(ACCOUNT_SCHEMA);
  databases.push(db);
  const store = new AccountStore(db);
  const seen: string[] = [];
  const http = new AccountHttp(store, origin, {
    afterRegister: (userId) => { seen.push(userId); },
  });
  const response = await http.handle(request("register", {
    username: "alice", password: "Alice-password-123",
  }));
  expect(response!.status).toBe(201);
  expect(seen).toEqual([store.listUsers()[0]!.userId]);
});

test("registration returns its session while optional knowledge provisioning is unavailable", async () => {
  const { store } = fixture();
  const entered = Promise.withResolvers<void>();
  const unavailable = Promise.withResolvers<void>();
  const http = new AccountHttp(store, origin, {
    afterRegister: async () => { entered.resolve(); await unavailable.promise; },
  });
  const response = http.handle(request("register", {
    username: "alice", password: "Alice-password-123",
  }));
  await entered.promise;
  try {
    const result = await Promise.race([response, Bun.sleep(100).then(() => null)]);
    expect(result?.status).toBe(201);
    expect(result?.headers.get("set-cookie")).toContain("HttpOnly");
  } finally {
    unavailable.reject(new Error("supervisor unavailable"));
    await response;
  }
});

test("registration survives a synchronously failing knowledge hook", async () => {
  const { store } = fixture();
  const http = new AccountHttp(store, origin, { afterRegister: () => { throw new Error("supervisor unavailable"); } });
  const response = await http.handle(request("register", {
    username: "alice", password: "Alice-password-123",
  }));
  expect(response?.status).toBe(201);
  expect(await response!.text()).not.toContain("supervisor unavailable");
});

test("R2 password-less DingTalk account: the binding status reports origin, /password sets the first password once", async () => {
  const { db, store, http } = fixture();
  const created = store.registerFromDingTalk({ clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "s1", displayName: "小王" }, Date.now());
  if (created.outcome !== "created") throw new Error("unreachable");
  const raw = "A".repeat(43);
  const { createHash } = await import("node:crypto");
  db.query("INSERT INTO account_sessions(token_digest,user_id,expires_at) VALUES(?,?,?)").run(createHash("sha256").update(raw).digest("hex"), created.user.userId, Date.now() + 60_000);
  const cookie = `voxloom_session=${raw}`;
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => new Request(`${origin}/api/auth/v1/${path}`, {
    method: "POST", headers: { origin, "content-type": "application/json", cookie, "x-voxloom-account-id": created.user.userId, ...headers }, body: JSON.stringify(body),
  });
  const info = await http.handle(request("dingtalk", undefined, cookie));
  expect(await info!.json()).toMatchObject({ accountOrigin: "dingtalk", hasPassword: false, bindings: [{ identity: { subjectId: "s1" } }] });
  // the login refuses it until a password exists
  expect((await http.handle(request("login", { username: created.user.username, password: "Correct-horse-1234" })))!.status).toBe(401);
  expect((await http.handle(post("password", { password: "short" })))!.status).toBe(400);
  expect((await http.handle(post("password", { password: "Correct-horse-1234" }, { "x-voxloom-account-id": "someone-else" })))!.status).toBe(409);
  expect((await http.handle(post("password", { password: "Correct-horse-1234", extra: 1 })))!.status).toBe(400);
  const set = await http.handle(post("password", { password: "Correct-horse-1234" }));
  expect(set!.status).toBe(200);
  expect(JSON.stringify(await set!.json())).not.toContain("Correct");
  expect((await http.handle(post("password", { password: "Another-horse-1234" })))!.status).toBe(409);
  expect((await http.handle(request("login", { username: created.user.username, password: "Correct-horse-1234" })))!.status).toBe(200);
  expect(await (await http.handle(request("dingtalk", undefined, cookie)))!.json()).toMatchObject({ accountOrigin: "dingtalk", hasPassword: true });
  // without a session nothing is exposed
  expect((await http.handle(request("dingtalk")))!.status).toBe(401);
});

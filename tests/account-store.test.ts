import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";

import * as accounts from "../src/accounts/store.ts";

const NOW = 1_700_000_000_000;
const DAY = 86_400_000;
const PASSWORD = "correct horse battery staple";
const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function fixture() {
  const db = new Database(":memory:");
  databases.push(db);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(accounts.ACCOUNT_SCHEMA);
  return { db, store: new accounts.AccountStore(db) };
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function accountError(action: () => unknown, status: number, code?: string) {
  let caught: unknown;
  try {
    await action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(accounts.AccountError);
  const error = caught as accounts.AccountError;
  expect(error.status).toBe(status);
  expect(error.code).toBeString();
  if (code !== undefined) expect(error.code).toBe(code);
  expect(error.message.length).toBeGreaterThan(0);
  return { status: error.status, code: error.code, message: error.message };
}

async function registered(username = "alice") {
  const { db, store } = fixture();
  const session = await store.register({ username, password: PASSWORD }, NOW);
  return { db, store, session };
}

describe("bounded account storage", () => {
  test("registration creates an account and session without an invitation", async () => {
    const { db, store } = fixture();
    const session = await store.register({ username: "alice", password: PASSWORD }, NOW);
    expect(session.user).toMatchObject({ username: "alice", displayName: "alice", enabled: true });
    expect(store.getSession(session.sessionToken, NOW)).toEqual(session.user);
    expect(db.query("SELECT count(*) AS count FROM account_sessions").get()).toEqual({ count: 1 });
  });

  test("the schema drops a legacy account_invitations table", () => {
    const { db } = fixture();
    db.exec("CREATE TABLE account_invitations (invitation_id TEXT PRIMARY KEY)");
    db.exec(accounts.ACCOUNT_SCHEMA);
    expect(db.query("SELECT name FROM sqlite_master WHERE name='account_invitations'").get()).toBeNull();
  });

  test("session creation clears expired sessions while preserving active sessions", async () => {
    const { db, store, session } = await registered();
    await store.login({ username: "alice", password: PASSWORD }, NOW);
    const next = await store.login({ username: "alice", password: PASSWORD }, NOW + 15 * DAY);
    expect(db.query("SELECT count(*) AS count FROM account_sessions WHERE expires_at<=?").get(NOW + 15 * DAY)).toEqual({ count: 0 });
    expect(store.getSession(session.sessionToken, NOW + 15 * DAY)).toBeNull();
    expect(store.getSession(next.sessionToken, NOW + 15 * DAY)?.userId).toBe(session.user.userId);
  });

  test("expired-session cleanup is bounded and does not delete live sessions", async () => {
    const { db, store, session } = await registered();
    const insert = db.query("INSERT INTO account_sessions(token_digest,user_id,expires_at) VALUES(?,?,?)");
    db.transaction(() => {
      for (let index = 0; index < 1050; index += 1) insert.run(digest(`expired-${index}`), session.user.userId, NOW - 1);
    })();
    await store.login({ username: "alice", password: PASSWORD }, NOW);
    expect(db.query("SELECT count(*) AS count FROM account_sessions WHERE expires_at<=?").get(NOW)).toEqual({ count: 50 });
    expect(store.getSession(session.sessionToken, NOW)?.userId).toBe(session.user.userId);
    await store.login({ username: "alice", password: PASSWORD }, NOW);
    expect(db.query("SELECT count(*) AS count FROM account_sessions WHERE expires_at<=?").get(NOW)).toEqual({ count: 0 });
  });

  test("schema is repeatable and sessions enforce user foreign keys", () => {
    const { db } = fixture();
    db.exec(accounts.ACCOUNT_SCHEMA);
    expect(db.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    expect(() => db.query(
      "INSERT INTO account_sessions(token_digest,user_id,expires_at) VALUES(?,?,?)",
    ).run("a".repeat(64), "missing", NOW)).toThrow();
  });

  test("registration normalizes usernames and returns only public identity with a fresh session", async () => {
    const { db, store } = fixture();
    const session = await store.register({
      username: "Alice.Name-1", password: PASSWORD, displayName: " Alice ",
    }, NOW);
    expect(session.user).toEqual({
      userId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
      username: "alice.name-1", displayName: "Alice", enabled: true,
    });
    expect(session.expiresAt).toBe(NOW + 14 * DAY);
    expect(session.sessionToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(session.sessionToken, "base64url")).toHaveLength(32);
    expect(Object.keys(session).sort()).toEqual(["expiresAt", "sessionToken", "user"]);
    expect(store.getUser(session.user.userId)).toEqual(session.user);
    expect(store.getUser("missing")).toBeNull();
    expect(store.listUsers()).toEqual([session.user]);
    expect(new accounts.AccountStore(db).getSession(session.sessionToken, NOW)).toEqual(session.user);
    const row = db.query("SELECT * FROM app_users").get() as { password_hash: string; created_at: number };
    expect(row.created_at).toBe(NOW);
    expect(row.password_hash).toStartWith("$argon2id$");
    expect(await Bun.password.verify(PASSWORD, row.password_hash)).toBe(true);
    const storedSessions = db.query("SELECT * FROM account_sessions").all();
    expect(storedSessions).toEqual([{
      token_digest: digest(session.sessionToken), user_id: session.user.userId, expires_at: session.expiresAt,
    }]);
    const stored = JSON.stringify([row, storedSessions]);
    for (const raw of [PASSWORD, session.sessionToken]) expect(stored).not.toContain(raw);
    const publicData = JSON.stringify([session.user, store.listUsers()]);
    for (const secret of [PASSWORD, row.password_hash, session.sessionToken, digest(session.sessionToken)]) {
      expect(publicData).not.toContain(secret);
    }
  });

  test("concurrent registrations create independent identities and sessions without invitations", async () => {
    const { db, store } = fixture();
    const other = new accounts.AccountStore(db);
    const results = await Promise.allSettled([
      store.register({ username: "alice", password: PASSWORD }, NOW),
      other.register({ username: "bobby", password: PASSWORD }, NOW),
    ]);
    expect(results.every((result) => result.status === "fulfilled")).toBe(true);
    expect(store.listUsers()).toHaveLength(2);
    expect(db.query("SELECT * FROM account_sessions").all()).toHaveLength(2);
  });

  test("case-insensitive duplicate usernames leave existing identity and sessions unchanged", async () => {
    const { db, store, session } = await registered("Alice");
    const version = store.authorizationVersion();
    await accountError(() => store.register({ username: "ALICE", password: PASSWORD }, NOW), 409, "USERNAME_TAKEN");
    expect(store.listUsers()).toEqual([session.user]);
    expect(store.getSession(session.sessionToken, NOW)).toEqual(session.user);
    expect(db.query("SELECT * FROM account_sessions").all()).toHaveLength(1);
    expect(store.authorizationVersion()).toBe(version);
    const second = await store.register({ username: "bobby", password: PASSWORD }, NOW);
    expect(second.user.displayName).toBe("bobby");
    expect(store.listUsers()).toHaveLength(2);
  });

  test("concurrent duplicate usernames create only one identity and session", async () => {
    const { db, store } = fixture();
    const other = new accounts.AccountStore(db);
    const results = await Promise.allSettled([
      store.register({ username: "Alice", password: PASSWORD }, NOW),
      other.register({ username: "ALICE", password: PASSWORD }, NOW),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect((results.find((result) => result.status === "rejected") as PromiseRejectedResult).reason)
      .toMatchObject({ status: 409, code: "USERNAME_TAKEN" });
    expect(store.listUsers()).toHaveLength(1);
    expect(db.query("SELECT * FROM account_sessions").all()).toHaveLength(1);
    expect(store.authorizationVersion()).toBe(1);
  });

  test("registration timestamps identity and session at commit after password hashing", async () => {
    const { db, store } = fixture();
    let clock = NOW;
    const dateNow = spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const pending = store.register({ username: "alice", password: PASSWORD });
      clock = NOW + 100;
      const session = await pending;
      expect(db.query("SELECT created_at FROM app_users").get()).toEqual({ created_at: NOW + 100 });
      expect(session.expiresAt).toBe(NOW + 100 + 14 * DAY);
      expect(store.getSession(session.sessionToken, NOW + 100)).toEqual(session.user);
    } finally {
      dateNow.mockRestore();
    }
  });

  test("session insert failure rolls back user creation and authorization version with a safe error", async () => {
    const { db, store } = fixture();
    db.exec("CREATE TRIGGER reject_session BEFORE INSERT ON account_sessions BEGIN SELECT RAISE(ABORT, 'sensitive database details'); END");
    const error = await accountError(() => store.register({ username: "alice", password: PASSWORD }, NOW), 500);
    expect(JSON.stringify(error)).not.toContain("sensitive database details");
    expect(store.listUsers()).toEqual([]);
    expect(db.query("SELECT * FROM account_sessions").all()).toEqual([]);
    expect(store.authorizationVersion()).toBe(0);
  });

  test("malformed registration fields are bounded and never create identities or sessions", async () => {
    const { store } = fixture();
    const valid = { username: "alice", password: PASSWORD };
    const badFields: Record<string, unknown>[] = [
      ...["", "ab", "a".repeat(65), "_alice", " ali", "ali ", "ali ce", "álîce", "alice\n", 123, null].map((username) => ({ username })),
      ...["", "a".repeat(9), "a".repeat(257), 123, null].map((password) => ({ password })),
      ...["", "  ", "x".repeat(121), 123, null].map((displayName) => ({ displayName })),
    ];
    for (const fields of badFields) {
      const error = await accountError(() => store.register({ ...valid, ...fields }, NOW), 400);
      expect(JSON.stringify(error)).not.toContain(PASSWORD);
    }
    for (const input of [null, undefined, 12]) {
      await accountError(() => store.register(input as unknown as typeof valid, NOW), 400);
    }
    expect(store.listUsers()).toEqual([]);
  });

  test("boundary usernames, passwords and display names are accepted", async () => {
    const { store } = fixture();
    for (const [username, password] of [["A.1", "a".repeat(10)], ["a".repeat(64), "a".repeat(256)]]) {
      const session = await store.register({ username: username!, password: password!, displayName: "名".repeat(120) }, NOW);
      expect((await store.login({ username: username!, password: password! }, NOW)).user).toEqual(session.user);
    }
  });

  test("login creates independent sessions while logout revokes only its token", async () => {
    const { store, session } = await registered();
    const loggedIn = await store.login({ username: "ALICE", password: PASSWORD }, NOW + 1);
    expect(loggedIn.user).toEqual(session.user);
    expect(loggedIn.sessionToken).not.toBe(session.sessionToken);
    expect(loggedIn.expiresAt).toBe(NOW + 1 + 14 * DAY);
    store.logout(session.sessionToken);
    store.logout(session.sessionToken);
    expect(store.getSession(session.sessionToken, NOW)).toBeNull();
    expect(store.getSession(loggedIn.sessionToken, NOW)).toEqual(session.user);
  });

  test("sessions expire exactly at their deadline and malformed tokens never authenticate", async () => {
    const { store, session } = await registered();
    expect(store.getSession(session.sessionToken, session.expiresAt - 1)).toEqual(session.user);
    expect(store.getSession(session.sessionToken, session.expiresAt)).toBeNull();
    for (const token of ["", "x".repeat(43), "x".repeat(10_000), null, 12]) {
      expect(store.getSession(token as string, NOW)).toBeNull();
      expect(() => store.logout(token as string)).not.toThrow();
    }
  });

  test("unknown, wrong-password, malformed and disabled logins share a generic 401", async () => {
    const { store, session } = await registered();
    const expected = await accountError(() => store.login({ username: "missing", password: PASSWORD }, NOW), 401, "INVALID_CREDENTIALS");
    for (const input of [
      { username: "alice", password: "wrong password" },
      { username: "alice", password: "short" },
      { username: "alice", password: "a".repeat(257) },
      { username: "bad username", password: PASSWORD },
      { username: null, password: PASSWORD }, null,
    ]) {
      expect(await accountError(() => store.login(input as { username: string; password: string }, NOW), 401)).toEqual(expected);
    }
    store.setUserEnabled(session.user.userId, false);
    expect(await accountError(() => store.login({ username: "alice", password: PASSWORD }, NOW), 401)).toEqual(expected);
    expect(JSON.stringify(expected)).not.toContain(PASSWORD);
    expect(JSON.stringify(expected)).not.toContain("alice");
  });

  test("nonexistent-user logins verify one reusable valid dummy hash without hashing anew", async () => {
    const { store } = fixture();
    const verify = spyOn(Bun.password, "verify");
    const hash = spyOn(Bun.password, "hash");
    const hashSync = spyOn(Bun.password, "hashSync");
    try {
      await accountError(() => store.login({ username: "missing-one", password: PASSWORD }, NOW), 401);
      await accountError(() => store.login({ username: "missing-two", password: PASSWORD }, NOW), 401);
      expect(hash).not.toHaveBeenCalled();
      expect(hashSync).not.toHaveBeenCalled();
      expect(verify).toHaveBeenCalledTimes(2);
      const firstHash = verify.mock.calls[0]![1] as string;
      expect(firstHash).toStartWith("$argon2id$");
      expect(verify.mock.calls[1]![1]).toBe(firstHash);
      expect(await Bun.password.verify(PASSWORD, firstHash)).toBe(false);
    } finally {
      verify.mockRestore();
      hash.mockRestore();
      hashSync.mockRestore();
    }
  });

  test("every session lookup checks enabled state even without a revocation call", async () => {
    const { db, store, session } = await registered();
    db.query("UPDATE app_users SET enabled=0 WHERE user_id=?").run(session.user.userId);
    expect(store.getSession(session.sessionToken, NOW)).toBeNull();
  });

  test("disabling revokes all sessions permanently without changing stable ownership", async () => {
    const { db, store, session } = await registered();
    const second = await store.login({ username: "alice", password: PASSWORD }, NOW);
    store.setUserEnabled(session.user.userId, false);
    expect(store.getUser(session.user.userId)).toEqual({ ...session.user, enabled: false });
    expect(db.query("SELECT * FROM account_sessions").all()).toEqual([]);
    store.setUserEnabled(session.user.userId, true);
    expect(store.getSession(session.sessionToken, NOW)).toBeNull();
    expect(store.getSession(second.sessionToken, NOW)).toBeNull();
    expect((await store.login({ username: "alice", password: PASSWORD }, NOW)).user).toEqual(session.user);
  });

  test("resetting a password revokes all sessions and preserves stable user identity", async () => {
    const { db, store, session } = await registered();
    const second = await store.login({ username: "alice", password: PASSWORD }, NOW);
    const replacement = "replacement password";
    await store.resetPassword(session.user.userId, replacement);
    expect(db.query("SELECT * FROM account_sessions").all()).toEqual([]);
    expect(store.getSession(session.sessionToken, NOW)).toBeNull();
    expect(store.getSession(second.sessionToken, NOW)).toBeNull();
    await accountError(() => store.login({ username: "alice", password: PASSWORD }, NOW), 401);
    expect((await store.login({ username: "alice", password: replacement }, NOW)).user).toEqual(session.user);
    expect(JSON.stringify(db.query("SELECT * FROM app_users").all())).not.toContain(replacement);
  });

  test("login cannot resurrect sessions after an in-flight reset or disable", async () => {
    for (const change of ["reset", "disable"]) {
      const { db, store, session } = await registered();
      const pending = store.login({ username: "alice", password: PASSWORD }, NOW);
      // Mutate while the real asynchronous verification is in flight.
      if (change === "disable") store.setUserEnabled(session.user.userId, false);
      else {
        const replacement = Bun.password.hashSync("replacement password", { algorithm: "argon2id", memoryCost: 19456, timeCost: 2 });
        db.query("UPDATE app_users SET password_hash=? WHERE user_id=?").run(replacement, session.user.userId);
        store.logout(session.sessionToken);
      }
      await accountError(() => pending, 401);
      expect(db.query("SELECT * FROM account_sessions").all()).toEqual([]);
    }
  });

  test("invalid administrative mutations do not alter accounts or revoke sessions", async () => {
    const { store, session } = await registered();
    for (const password of ["a".repeat(9), "a".repeat(257), null]) {
      await accountError(() => store.resetPassword(session.user.userId, password as string), 400);
    }
    await accountError(() => store.resetPassword("missing", PASSWORD), 404, "USER_NOT_FOUND");
    await accountError(() => store.setUserEnabled("missing", false), 404, "USER_NOT_FOUND");
    await accountError(() => store.setUserEnabled(session.user.userId, "false" as unknown as boolean), 400);
    expect(store.getSession(session.sessionToken, NOW)).toEqual(session.user);
  });

  test("invalid operation timestamps are rejected before authentication or state changes", async () => {
    const { store, session } = await registered();
    for (const now of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1", null]) {
      await accountError(() => store.register({ username: "bobby", password: PASSWORD }, now as number), 400);
      await accountError(() => store.login({ username: "alice", password: PASSWORD }, now as number), 400);
      await accountError(() => store.getSession(session.sessionToken, now as number), 400);
    }
    await accountError(() => store.register({ username: "bobby", password: PASSWORD }, Number.MAX_SAFE_INTEGER), 400);
    await accountError(() => store.login({ username: "alice", password: PASSWORD }, Number.MAX_SAFE_INTEGER), 400);
    expect(store.listUsers()).toHaveLength(1);
  });
});

describe("R2 DingTalk identity as account", () => {
  const id = (over: Partial<{ clientId: string; corpId: string; subjectKind: "staff" | "open"; subjectId: string; displayName: string }> = {}) =>
    ({ clientId: "ding-a", corpId: "dingCORP1", subjectKind: "staff" as const, subjectId: "Staff_01", displayName: "小王", ...over });

  test("migrates a v69 app_users table in place: password users kept, children intact, origin console", async () => {
    const db = new Database(":memory:");
    databases.push(db);
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(`CREATE TABLE app_users (
      user_id TEXT PRIMARY KEY NOT NULL,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL);
      CREATE TRIGGER account_authorization_user_insert AFTER INSERT ON app_users BEGIN SELECT 1; END;
      INSERT INTO app_users VALUES('u1','alice','Alice','hash',1,5);`);
    // children referencing app_users must survive the rebuild
    db.exec(`CREATE TABLE account_sessions (token_digest TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
      INSERT INTO account_sessions VALUES('${"a".repeat(64)}','u1',99);`);
    expect(accounts.upgradeAppUsersTable(db)).toBe(true);
    expect(accounts.upgradeAppUsersTable(db)).toBe(false);
    expect(db.query("SELECT user_id,password_hash,origin FROM app_users").all()).toEqual([{ user_id: "u1", password_hash: "hash", origin: "console" }]);
    expect(db.query("SELECT count(*) AS n FROM account_sessions").get()).toEqual({ n: 1 });
    expect((db.query("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys).toBe(1);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    db.exec("INSERT INTO app_users(user_id,username,display_name,password_hash,created_at) VALUES('u2','bobby','Bob',NULL,6)");
  });

  test("registerFromDingTalk creates one password-less account with permission, binding and audit", () => {
    const { store, db } = fixture();
    const result = store.registerFromDingTalk(id(), NOW);
    expect(result.outcome).toBe("created");
    if (result.outcome !== "created") throw new Error("unreachable");
    const hash = createHash("sha256").update("dingCORP1").digest("hex").slice(0, 8);
    expect(result.user).toMatchObject({ username: `dt-${hash}-staff_01`, displayName: "小王", enabled: true });
    expect(store.origin(result.user.userId)).toBe("dingtalk");
    expect(store.hasPassword(result.user.userId)).toBe(false);
    expect(store.channelTaskPermission(result.user.userId)).toBe(true);
    expect(store.dingtalkBindings().resolve({ clientId: "ding-a", corpId: "dingCORP1", subjectKind: "staff", subjectId: "Staff_01" })?.userId).toBe(result.user.userId);
    expect(store.auditEvents({ userId: result.user.userId })).toMatchObject([{ event: "account.auto_provisioned", detail: { corp_id: "dingCORP1", subject_id: "Staff_01", client_id: "ding-a" } }]);
    expect(store.countDingTalkAccounts("dingCORP1")).toBe(1);
    expect(db.query("SELECT count(*) AS n FROM app_users").get()).toEqual({ n: 1 });
  });

  test("username derivation replaces unsafe characters, truncates to 64 and disambiguates collisions", () => {
    const { store } = fixture();
    expect(accounts.dingTalkUsername({ corpId: "c", subjectId: "A b/ü@X" })).toMatch(/^dt-[0-9a-f]{8}-a-b--x$|^dt-[0-9a-f]{8}-a-b---x$/u);
    expect(accounts.dingTalkUsername({ corpId: "c", subjectId: "x".repeat(200) })).toHaveLength(64);
    const names = ["a.b", "A.B", "a/b", "a-b", "a b"].map(subjectId => (store.registerFromDingTalk(id({ subjectId }), NOW) as { user: { username: string } }).user.username);
    expect(new Set(names).size).toBe(5);
    expect(names[0]).toEndWith("-a.b");
    expect(names[1]).toEndWith("-a.b-2");
    expect(names[2]).toEndWith("-a-b");
    expect(names[3]).toEndWith("-a-b-2");
    expect(names[4]).toEndWith("-a-b-3");
    const long = store.registerFromDingTalk(id({ subjectId: "x".repeat(200) }), NOW) as { user: { username: string } };
    const long2 = store.registerFromDingTalk(id({ subjectId: "x".repeat(199) + "X" }), NOW) as { user: { username: string } };
    expect(long.user.username).toHaveLength(64);
    expect(long2.user.username).toHaveLength(64);
    expect(long2.user.username).toEndWith("-2");
  });

  test("login refuses a password-less account like an unknown one; setPassword works once", async () => {
    const { store } = fixture();
    const created = store.registerFromDingTalk(id(), NOW);
    if (created.outcome !== "created") throw new Error("unreachable");
    await accountError(() => store.login({ username: created.user.username, password: PASSWORD }, NOW), 401, "INVALID_CREDENTIALS");
    await accountError(() => store.login({ username: "nobody-here", password: PASSWORD }, NOW), 401, "INVALID_CREDENTIALS");
    await store.setPassword(created.user.userId, PASSWORD);
    expect(store.hasPassword(created.user.userId)).toBe(true);
    expect((await store.login({ username: created.user.username, password: PASSWORD }, NOW)).user.userId).toBe(created.user.userId);
    await accountError(() => store.setPassword(created.user.userId, `${PASSWORD} second`), 400);
    await accountError(() => store.setPassword(created.user.userId, "short"), 400);
    expect(store.auditEvents({ userId: created.user.userId }).map(e => e.event)).toEqual(["account.password_set", "account.auto_provisioned"]);
  });

  test("the same corp and staff on another connection links to the existing account", () => {
    const { store } = fixture();
    const created = store.registerFromDingTalk(id(), NOW);
    if (created.outcome !== "created") throw new Error("unreachable");
    const linked = store.registerFromDingTalk(id({ clientId: "ding-b" }), NOW + 1);
    expect(linked).toMatchObject({ outcome: "linked", user: { userId: created.user.userId } });
    expect(store.dingtalkBindings().status(created.user.userId, NOW).bindings).toHaveLength(2);
    expect(store.listUsers()).toHaveLength(1);
    expect(store.auditEvents({ userId: created.user.userId }).map(e => e.event)).toEqual(["binding.linked_connection", "account.auto_provisioned"]);
    // a different corp is a different person
    expect(store.registerFromDingTalk(id({ corpId: "dingCORP2" }), NOW).outcome).toBe("created");
  });

  test("refuses open subjects and staff without corp; enforces the per-corp cap on creation only", () => {
    const { store } = fixture();
    expect(() => store.registerFromDingTalk(id({ subjectKind: "open" }), NOW)).toThrow();
    expect(() => store.registerFromDingTalk(id({ corpId: "" }), NOW)).toThrow();
    expect(store.registerFromDingTalk(id({ subjectId: "s1" }), NOW, { maxPerCorp: 1 }).outcome).toBe("created");
    expect(store.registerFromDingTalk(id({ subjectId: "s2" }), NOW, { maxPerCorp: 1 })).toEqual({ outcome: "refused", reason: "cap" });
    expect(store.registerFromDingTalk(id({ subjectId: "s1", clientId: "ding-b" }), NOW, { maxPerCorp: 1 }).outcome).toBe("linked");
    expect(store.registerFromDingTalk(id({ subjectId: "s2", corpId: "other" }), NOW, { maxPerCorp: 1 }).outcome).toBe("created");
  });

  test("a disabled owner is never shadowed by a second account", async () => {
    const { store } = fixture();
    const created = store.registerFromDingTalk(id(), NOW);
    if (created.outcome !== "created") throw new Error("unreachable");
    store.setUserEnabled(created.user.userId, false);
    expect(store.registerFromDingTalk(id({ clientId: "ding-b" }), NOW)).toEqual({ outcome: "refused", reason: "account_disabled" });
    expect(store.listUsers()).toHaveLength(1);
  });
});

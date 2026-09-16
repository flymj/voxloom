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
  const invitation = store.createInvitation({}, NOW);
  const session = await store.register({ invitationCode: invitation.code, username, password: PASSWORD }, NOW);
  return { db, store, invitation, session };
}

describe("bounded account storage", () => {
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

  test("invitations default to seven days and one use, storing only SHA256 digests", () => {
    const { db, store } = fixture();
    const first = store.createInvitation({}, NOW);
    const second = store.createInvitation({ maxUses: 2, expiresAt: NOW + DAY }, NOW);
    expect(first).toEqual({
      invitationId: expect.any(String), code: expect.any(String), maxUses: 1,
      uses: 0, expiresAt: NOW + 7 * DAY, revoked: false,
    });
    expect(first.code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(first.code, "base64url")).toHaveLength(32);
    expect(second.code).not.toBe(first.code);
    const rows = db.query("SELECT * FROM account_invitations").all();
    expect(JSON.stringify(rows)).not.toContain(first.code);
    expect(JSON.stringify(rows)).not.toContain(second.code);
    expect(rows).toContainEqual(expect.objectContaining({ code_digest: digest(first.code) }));
    const listed = store.listInvitations();
    expect(listed).toHaveLength(2);
    for (const invitation of listed) {
      expect(Object.keys(invitation).sort()).toEqual([
        "expiresAt", "invitationId", "maxUses", "revoked", "uses",
      ]);
    }
    store.revokeInvitation(first.invitationId);
    store.revokeInvitation(first.invitationId);
    expect(store.listInvitations().find((value) => value.invitationId === first.invitationId)?.revoked).toBe(true);
  });

  test("invitation numeric limits reject invalid, expired and overflowing values", async () => {
    const { store } = fixture();
    for (const maxUses of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1", null]) {
      await accountError(() => store.createInvitation({ maxUses: maxUses as number }, NOW), 400);
    }
    for (const expiresAt of [NOW, NOW - 1, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1", null]) {
      await accountError(() => store.createInvitation({ expiresAt: expiresAt as number }, NOW), 400);
    }
    for (const now of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER, "1", null]) {
      await accountError(() => store.createInvitation({}, now as number), 400);
    }
    expect(store.listInvitations()).toEqual([]);
  });

  test("registration normalizes usernames and returns only public identity with a fresh session", async () => {
    const { db, store } = fixture();
    const invitation = store.createInvitation({}, NOW);
    const session = await store.register({
      invitationCode: invitation.code, username: "Alice.Name-1", password: PASSWORD, displayName: " Alice ",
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
    expect(store.listInvitations()[0]?.uses).toBe(1);
    const row = db.query("SELECT * FROM app_users").get() as { password_hash: string; created_at: number };
    expect(row.created_at).toBe(NOW);
    expect(row.password_hash).toStartWith("$argon2id$");
    expect(await Bun.password.verify(PASSWORD, row.password_hash)).toBe(true);
    const storedSessions = db.query("SELECT * FROM account_sessions").all();
    expect(storedSessions).toEqual([{
      token_digest: digest(session.sessionToken), user_id: session.user.userId, expires_at: session.expiresAt,
    }]);
    const stored = JSON.stringify([row, storedSessions, db.query("SELECT * FROM account_invitations").all()]);
    for (const raw of [PASSWORD, session.sessionToken, invitation.code]) expect(stored).not.toContain(raw);
    const publicData = JSON.stringify([session.user, store.listUsers(), store.listInvitations()]);
    for (const secret of [PASSWORD, row.password_hash, session.sessionToken, invitation.code, digest(session.sessionToken)]) {
      expect(publicData).not.toContain(secret);
    }
  });

  test("expired, revoked, unknown and exhausted invitations do not create accounts", async () => {
    const { store } = fixture();
    const expired = store.createInvitation({ expiresAt: NOW + 100 }, NOW);
    const revoked = store.createInvitation({}, NOW);
    store.revokeInvitation(revoked.invitationId);
    for (const invitationCode of [expired.code, revoked.code, "a".repeat(43)]) {
      await accountError(() => store.register({ invitationCode, username: "alice", password: PASSWORD }, NOW + 100), 400, "INVALID_INVITATION");
    }
    expect(store.listUsers()).toEqual([]);
    expect(store.listInvitations().every((value) => value.uses === 0)).toBe(true);
    const invitation = store.createInvitation({ maxUses: 2 }, NOW);
    await store.register({ invitationCode: invitation.code, username: "alice", password: PASSWORD }, NOW);
    await store.register({ invitationCode: invitation.code, username: "bobby", password: PASSWORD }, NOW);
    await accountError(() => store.register({ invitationCode: invitation.code, username: "carol", password: PASSWORD }, NOW), 400, "INVALID_INVITATION");
    expect(store.listUsers()).toHaveLength(2);
    expect(store.listInvitations().find((value) => value.invitationId === invitation.invitationId)?.uses).toBe(2);
  });

  test("concurrent registration cannot overuse a single invitation", async () => {
    const { db, store } = fixture();
    const other = new accounts.AccountStore(db);
    const invitation = store.createInvitation({}, NOW);
    const results = await Promise.allSettled([
      store.register({ invitationCode: invitation.code, username: "alice", password: PASSWORD }, NOW),
      other.register({ invitationCode: invitation.code, username: "bobby", password: PASSWORD }, NOW),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const failed = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
    expect(failed.reason).toMatchObject({ status: 400, code: "INVALID_INVITATION" });
    expect(store.listInvitations()[0]?.uses).toBe(1);
    expect(store.listUsers()).toHaveLength(1);
    expect(db.query("SELECT * FROM account_sessions").all()).toHaveLength(1);
  });

  test("case-insensitive duplicate usernames roll back without consuming the invitation", async () => {
    const { store } = await registered("Alice");
    const invitation = store.createInvitation({}, NOW);
    await accountError(() => store.register({ invitationCode: invitation.code, username: "ALICE", password: PASSWORD }, NOW), 409, "USERNAME_TAKEN");
    expect(store.listInvitations().find((value) => value.invitationId === invitation.invitationId)?.uses).toBe(0);
    const second = await store.register({ invitationCode: invitation.code, username: "bobby", password: PASSWORD }, NOW);
    expect(second.user.displayName).toBe("bobby");
    expect(store.listUsers()).toHaveLength(2);
  });

  test("concurrent duplicate usernames create only one identity and consume only one invitation", async () => {
    const { db, store } = fixture();
    const first = store.createInvitation({}, NOW);
    const second = store.createInvitation({}, NOW);
    const results = await Promise.allSettled([
      store.register({ invitationCode: first.code, username: "Alice", password: PASSWORD }, NOW),
      store.register({ invitationCode: second.code, username: "ALICE", password: PASSWORD }, NOW),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect((results.find((result) => result.status === "rejected") as PromiseRejectedResult).reason)
      .toMatchObject({ status: 409, code: "USERNAME_TAKEN" });
    expect(store.listInvitations().reduce((sum, value) => sum + value.uses, 0)).toBe(1);
    expect(store.listUsers()).toHaveLength(1);
    expect(db.query("SELECT * FROM account_sessions").all()).toHaveLength(1);
  });

  test("registration rechecks revocation and expiry after asynchronous password hashing", async () => {
    for (const change of ["revoke", "expire"]) {
      const { db, store } = fixture();
      const invitation = store.createInvitation({}, NOW);
      const pending = store.register({ invitationCode: invitation.code, username: "alice", password: PASSWORD }, NOW);
      if (change === "revoke") store.revokeInvitation(invitation.invitationId);
      else db.query("UPDATE account_invitations SET expires_at=? WHERE invitation_id=?").run(NOW, invitation.invitationId);
      await accountError(() => pending, 400, "INVALID_INVITATION");
      expect(store.listUsers()).toEqual([]);
      expect(store.listInvitations()[0]?.uses).toBe(0);
    }
  });

  test("wall-clock expiry is rechecked when an invitation expires during password hashing", async () => {
    const { store } = fixture();
    let clock = NOW;
    const dateNow = spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const invitation = store.createInvitation({ expiresAt: NOW + 100 });
      const pending = store.register({ invitationCode: invitation.code, username: "alice", password: PASSWORD });
      clock = NOW + 100;
      await accountError(() => pending, 400, "INVALID_INVITATION");
      expect(store.listUsers()).toEqual([]);
      expect(store.listInvitations()[0]?.uses).toBe(0);
    } finally {
      dateNow.mockRestore();
    }
  });

  test("session insert failure rolls back user creation and invitation usage with a safe error", async () => {
    const { db, store } = fixture();
    const invitation = store.createInvitation({}, NOW);
    db.exec("CREATE TRIGGER reject_session BEFORE INSERT ON account_sessions BEGIN SELECT RAISE(ABORT, 'sensitive database details'); END");
    const error = await accountError(() => store.register({ invitationCode: invitation.code, username: "alice", password: PASSWORD }, NOW), 500);
    expect(JSON.stringify(error)).not.toContain("sensitive database details");
    expect(store.listUsers()).toEqual([]);
    expect(store.listInvitations()[0]?.uses).toBe(0);
  });

  test("malformed registration fields are bounded and never consume invitations", async () => {
    const { store } = fixture();
    const invitation = store.createInvitation({}, NOW);
    const valid = { invitationCode: invitation.code, username: "alice", password: PASSWORD };
    const badFields: Record<string, unknown>[] = [
      ...["", "ab", "a".repeat(65), "_alice", " ali", "ali ", "ali ce", "álîce", "alice\n", 123, null].map((username) => ({ username })),
      ...["", "a".repeat(9), "a".repeat(257), 123, null].map((password) => ({ password })),
      ...["", "  ", "x".repeat(121), 123, null].map((displayName) => ({ displayName })),
      ...["", "a".repeat(42), "a".repeat(44), "!".repeat(43), 123, null].map((invitationCode) => ({ invitationCode })),
    ];
    for (const fields of badFields) {
      const error = await accountError(() => store.register({ ...valid, ...fields }, NOW), 400);
      expect(JSON.stringify(error)).not.toContain(PASSWORD);
      expect(JSON.stringify(error)).not.toContain(invitation.code);
    }
    for (const input of [null, undefined, 12]) {
      await accountError(() => store.register(input as unknown as typeof valid, NOW), 400);
    }
    expect(store.listInvitations()[0]?.uses).toBe(0);
    expect(store.listUsers()).toEqual([]);
  });

  test("boundary usernames, passwords and display names are accepted", async () => {
    const { store } = fixture();
    const invitation = store.createInvitation({ maxUses: 2 }, NOW);
    for (const [username, password] of [["A.1", "a".repeat(10)], ["a".repeat(64), "a".repeat(256)]]) {
      const session = await store.register({ invitationCode: invitation.code, username: username!, password: password!, displayName: "名".repeat(120) }, NOW);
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
    const invitation = store.createInvitation({}, NOW);
    for (const now of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1", null]) {
      await accountError(() => store.register({ invitationCode: invitation.code, username: "bobby", password: PASSWORD }, now as number), 400);
      await accountError(() => store.login({ username: "alice", password: PASSWORD }, now as number), 400);
      await accountError(() => store.getSession(session.sessionToken, now as number), 400);
    }
    await accountError(() => store.register({ invitationCode: invitation.code, username: "bobby", password: PASSWORD }, Number.MAX_SAFE_INTEGER), 400);
    await accountError(() => store.login({ username: "alice", password: PASSWORD }, Number.MAX_SAFE_INTEGER), 400);
    expect(store.listInvitations().find((value) => value.invitationId === invitation.invitationId)?.uses).toBe(0);
    expect(store.listUsers()).toHaveLength(1);
  });
});

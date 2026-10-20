import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import * as accounts from "../src/accounts/store.ts";

const NOW = 1_700_000_000_000;
const MIN = 60_000;
const DAY = 86_400_000;
const IDENTITY = { clientId: "app-a", corpId: "corp-a", subjectId: "staff-a" };
const databases: Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function fixture() {
  const db = new Database(":memory:");
  databases.push(db);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(accounts.ACCOUNT_SCHEMA);
  const store = new accounts.AccountStore(db);
  const created = store.registerFromDingTalk({ ...IDENTITY, subjectKind: "staff", displayName: "Ada" }, NOW);
  if (created.outcome !== "created") throw new Error("fixture");
  return { db, store, user: created.user };
}
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
function thrown(action: () => unknown): unknown { try { action(); } catch (error) { return error; } throw new Error("expected a throw"); }

describe("one-time login links (R4)", () => {
  test("issue stores only the digest of a 32-byte token and audits purpose and user", () => {
    const { db, store, user } = fixture();
    const issued = store.issueLoginLink({ userId: user.userId, purpose: "login", identity: IDENTITY, now: NOW });
    expect(issued.token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(issued.expiresAt).toBe(NOW + 10 * MIN);
    const rows = db.query("SELECT * FROM account_login_links").all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ token_digest: digest(issued.token), user_id: user.userId, purpose: "login", client_id: "app-a", corp_id: "corp-a", subject_id: "staff-a", issued_at: NOW, expires_at: NOW + 10 * MIN, used_at: null });
    expect(JSON.stringify(db.query("SELECT * FROM account_login_links").all())).not.toContain(issued.token);
    expect(JSON.stringify(db.query("SELECT * FROM account_audit").all())).not.toContain(issued.token);
    expect(store.auditEvents({ userId: user.userId }).find(e => e.event === "login_link.issued")?.detail).toEqual({ purpose: "login", user_id: user.userId });
  });

  test("consume creates a normal 14-day session, marks the link used and audits it", () => {
    const { db, store, user } = fixture();
    const { token } = store.issueLoginLink({ userId: user.userId, purpose: "connect:a1", identity: IDENTITY, now: NOW });
    const used = store.consumeLoginLink(token, { now: NOW + MIN, agent: "Mozilla/5.0", ip: "203.0.113.9" });
    expect(used.user.userId).toBe(user.userId);
    expect(used.purpose).toBe("connect:a1");
    expect(used.identity).toEqual(IDENTITY);
    expect(used.session.expiresAt).toBe(NOW + MIN + 14 * DAY);
    expect(store.getSession(used.session.sessionToken, NOW + MIN + 1)?.userId).toBe(user.userId);
    expect(db.query("SELECT used_at,used_agent,used_ip FROM account_login_links").get()).toEqual({ used_at: NOW + MIN, used_agent: "Mozilla/5.0", used_ip: "203.0.113.9" });
    expect(store.auditEvents().some(e => e.event === "login_link.used" && e.detail.link_id === used.linkId)).toBe(true);
  });

  test("a second use is LINK_REPLAYED, audits agent and ip, and names the identity to warn", () => {
    const { store, user } = fixture();
    const { token } = store.issueLoginLink({ userId: user.userId, purpose: "login", identity: IDENTITY, now: NOW });
    const first = store.consumeLoginLink(token, { now: NOW + 1 });
    const error = thrown(() => store.consumeLoginLink(token, { now: NOW + 2, agent: "curl/8", ip: "198.51.100.7" }));
    expect(error).toBeInstanceOf(accounts.LoginLinkReplayedError);
    const replay = error as accounts.LoginLinkReplayedError;
    expect(replay).toMatchObject({ code: "LINK_REPLAYED", status: 401, linkId: first.linkId, userId: user.userId, identity: IDENTITY });
    const audit = store.auditEvents().find(e => e.event === "login_link.replayed")!;
    expect(audit.detail).toEqual({ link_id: first.linkId, agent: "curl/8", ip: "198.51.100.7" });
    // the replay creates no extra session
    expect(store.getSession(first.session.sessionToken, NOW + 3)).not.toBeNull();
  });

  test("expired, unknown and malformed tokens are the same LINK_INVALID", () => {
    const { store, user } = fixture();
    const { token } = store.issueLoginLink({ userId: user.userId, purpose: "login", identity: IDENTITY, now: NOW });
    const expired = thrown(() => store.consumeLoginLink(token, { now: NOW + 10 * MIN })) as accounts.AccountError;
    const unknown = thrown(() => store.consumeLoginLink("A".repeat(43), { now: NOW })) as accounts.AccountError;
    const malformed = thrown(() => store.consumeLoginLink("short", { now: NOW })) as accounts.AccountError;
    for (const error of [expired, unknown, malformed]) expect(error).toMatchObject({ code: "LINK_INVALID", status: 401 });
    expect(new Set([expired.message, unknown.message, malformed.message]).size).toBe(1);
  });

  test("a disabled account cannot redeem a link", () => {
    const { db, store, user } = fixture();
    const { token } = store.issueLoginLink({ userId: user.userId, purpose: "login", identity: IDENTITY, now: NOW });
    db.query("UPDATE app_users SET enabled=0 WHERE user_id=?").run(user.userId);
    expect((thrown(() => store.consumeLoginLink(token, { now: NOW + 1 })) as accounts.AccountError).code).toBe("LINK_INVALID");
  });

  test("30-second cooldown per identity, other identities unaffected", () => {
    const { store, user } = fixture();
    store.issueLoginLink({ userId: user.userId, purpose: "login", identity: IDENTITY, now: NOW });
    expect((thrown(() => store.issueLoginLink({ userId: user.userId, purpose: "login", identity: IDENTITY, now: NOW + 29_999 })) as accounts.AccountError)).toMatchObject({ code: "LINK_RATE_LIMITED", status: 429 });
    expect(() => store.issueLoginLink({ userId: user.userId, purpose: "login", identity: { ...IDENTITY, subjectId: "staff-b" }, now: NOW + 1 })).not.toThrow();
    expect(() => store.issueLoginLink({ userId: user.userId, purpose: "login", identity: IDENTITY, now: NOW + 30_000 })).not.toThrow();
  });

  test("a welcome binding link does not block the first task's provider connection, while each cooldown still applies", () => {
    const { store, user } = fixture();
    store.issueLoginLink({ userId: user.userId, purpose: "link_existing", identity: IDENTITY, now: NOW });
    expect(() => store.issueLoginLink({ userId: user.userId, purpose: "connect:a1", identity: IDENTITY, now: NOW + 1 })).not.toThrow();
    expect(() => store.issueLoginLink({ userId: user.userId, purpose: "link_existing", identity: IDENTITY, now: NOW + 2 })).toThrow();
    expect(() => store.issueLoginLink({ userId: user.userId, purpose: "connect:dws", identity: IDENTITY, now: NOW + 2 })).toThrow();
  });

  test("purposes are validated", () => {
    const { store, user } = fixture();
    for (const purpose of ["admin", "connect:", "connect:A1", "connect:a1/../x"]) {
      expect((thrown(() => store.issueLoginLink({ userId: user.userId, purpose: purpose as never, identity: IDENTITY, now: NOW })) as accounts.AccountError).code).toBe("INVALID_INPUT");
    }
    for (const purpose of ["login", "link_existing", "connect:github", "connect:dws"] as const) {
      expect(() => store.issueLoginLink({ userId: user.userId, purpose, identity: { ...IDENTITY, subjectId: purpose }, now: NOW })).not.toThrow();
    }
  });

  test("issuing prunes used and expired rows older than seven days", () => {
    const { db, store, user } = fixture();
    const old = store.issueLoginLink({ userId: user.userId, purpose: "login", identity: IDENTITY, now: NOW });
    store.consumeLoginLink(old.token, { now: NOW + 1 });
    store.issueLoginLink({ userId: user.userId, purpose: "login", identity: { ...IDENTITY, subjectId: "staff-x" }, now: NOW + 100 }); // expires NOW+10min, never used
    store.issueLoginLink({ userId: user.userId, purpose: "login", identity: IDENTITY, now: NOW + 6 * DAY });
    expect((db.query("SELECT count(*) AS n FROM account_login_links").get() as { n: number }).n).toBe(3); // not yet 7 days past
    store.issueLoginLink({ userId: user.userId, purpose: "login", identity: IDENTITY, now: NOW + 8 * DAY });
    const left = db.query("SELECT issued_at FROM account_login_links ORDER BY issued_at").all() as Array<{ issued_at: number }>;
    expect(left.map(r => r.issued_at)).toEqual([NOW + 6 * DAY, NOW + 8 * DAY]);
  });

  test("a pruned token is simply invalid", () => {
    const { store, user } = fixture();
    const old = store.issueLoginLink({ userId: user.userId, purpose: "login", identity: IDENTITY, now: NOW });
    store.consumeLoginLink(old.token, { now: NOW + 1 });
    store.issueLoginLink({ userId: user.userId, purpose: "login", identity: IDENTITY, now: NOW + 8 * DAY });
    expect((thrown(() => store.consumeLoginLink(old.token, { now: NOW + 8 * DAY + 1 })) as accounts.AccountError).code).toBe("LINK_INVALID");
  });

  test("the account register/login paths are unaffected and a password-less account still cannot password-login", async () => {
    const { store, user } = fixture();
    const { token } = store.issueLoginLink({ userId: user.userId, purpose: "login", identity: IDENTITY, now: NOW });
    expect(store.consumeLoginLink(token, { now: NOW + 1 }).user.username).toBe(user.username);
    let code = "";
    try { await store.login({ username: user.username, password: "anything long enough" }, NOW + 2); } catch (error) { code = (error as accounts.AccountError).code; }
    expect(code).toBe("INVALID_CREDENTIALS");
  });
});

describe("link_existing merge (spec 5.6)", () => {
  async function withPasswordAccount() {
    const f = fixture();
    const existing = await f.store.register({ username: "alice", password: "correct horse battery staple" }, NOW);
    const { token } = f.store.issueLoginLink({ userId: f.user.userId, purpose: "link_existing", identity: IDENTITY, now: NOW });
    const used = f.store.consumeLoginLink(token, { now: NOW + 1 });
    return { ...f, existing: existing.user, linkId: used.linkId };
  }

  test("moves the binding to the password account, deletes the empty auto account and audits", async () => {
    const f = await withPasswordAccount();
    const moved = f.store.linkExistingAccount({ linkId: f.linkId, targetUserId: f.existing.userId, hasData: false, now: NOW + 2 });
    expect(moved).toMatchObject({ fromUserId: f.user.userId, toUserId: f.existing.userId, username: f.existing.username });
    expect(f.store.dingtalkBindings().status(f.existing.userId).bindings.map(b => b.kind)).toEqual(["linked"]);
    expect(f.store.getUser(f.user.userId)).toBeNull();
    expect(f.store.dingtalkBindings().resolve({ ...IDENTITY, subjectKind: "staff" })?.userId).toBe(f.existing.userId);
    expect(f.store.auditEvents().find(e => e.event === "binding.linked_existing")?.detail).toEqual({ from_user_id: f.user.userId, to_user_id: f.existing.userId });
    // the link row went with the auto account: a replay of the call is invalid
    expect((thrown(() => f.store.linkExistingAccount({ linkId: f.linkId, targetUserId: f.existing.userId, hasData: false, now: NOW + 3 })) as accounts.AccountError).code).toBe("LINK_INVALID");
  });

  test("linking a nonempty account preserves its history owner and revokes old login credentials", async () => {
    const f = await withPasswordAccount();
    const old = f.store.issueLoginLink({ userId: f.user.userId, purpose: "login", identity: { ...IDENTITY, subjectId: "other" }, now: NOW });
    const session = f.store.consumeLoginLink(old.token, { now: NOW + 1 }).session;
    const token = f.store.issueAccessToken(f.user.userId, "http://localhost", NOW);
    const moved = f.store.linkExistingAccount({ linkId: f.linkId, targetUserId: f.existing.userId, hasData: true, now: NOW + 2 });
    expect(moved.toUserId).toBe(f.existing.userId);
    expect(f.store.getUser(f.user.userId)).not.toBeNull();
    expect(f.store.linkedHistoryOwners(f.existing.userId)).toEqual([f.user.userId]);
    expect(f.store.linkedHistoryOwners(f.user.userId)).toEqual([]);
    expect(f.store.dingtalkBindings().resolve({ ...IDENTITY, subjectKind: "staff" })?.userId).toBe(f.existing.userId);
    expect(f.store.getSession(session.sessionToken, NOW + 3)).toBeNull();
    expect(() => f.store.issueAccessToken(f.user.userId, "http://localhost", NOW + 3)).toThrow();
    expect(() => f.store.issueLoginLink({ userId: f.user.userId, purpose: "login", identity: IDENTITY, now: NOW + MIN })).toThrow();
    expect((f.db.query("SELECT revoked FROM account_access_tokens WHERE token_id=?").get(token.tokenId) as { revoked: number }).revoked).toBe(1);
    // Retrying a committed merge is safe even after the original link expired.
    expect(f.store.linkExistingAccount({ linkId: f.linkId, targetUserId: f.existing.userId, hasData: true, now: NOW + DAY })).toEqual(moved);
    expect(f.store.auditEvents().filter(e => e.event === "binding.linked_existing")).toHaveLength(1);
    const other = await f.store.register({ username: "other", password: "another correct password" }, NOW);
    expect(() => f.store.linkExistingAccount({ linkId: f.linkId, targetUserId: other.user.userId, hasData: true, now: NOW + 3 })).toThrow();
    expect(f.store.linkedHistoryOwners(other.user.userId)).toEqual([]);
  });

  test("a failed merge rolls the binding and history relation back together", async () => {
    const f = await withPasswordAccount();
    f.db.exec("CREATE TRIGGER reject_merge BEFORE INSERT ON account_linked_history BEGIN SELECT RAISE(ABORT, 'disk error'); END");
    expect(() => f.store.linkExistingAccount({ linkId: f.linkId, targetUserId: f.existing.userId, hasData: true, now: NOW + 2 })).toThrow();
    expect(f.store.dingtalkBindings().resolve({ ...IDENTITY, subjectKind: "staff" })?.userId).toBe(f.user.userId);
    expect(f.store.linkedHistoryOwners(f.existing.userId)).toEqual([]);
  });

  test("refuses an unused link, a wrong purpose, an expired link, the same account and a console-origin 'auto' account", async () => {
    const f = await withPasswordAccount();
    const loginLink = f.store.issueLoginLink({ userId: f.user.userId, purpose: "login", identity: { ...IDENTITY, subjectId: "s2" }, now: NOW });
    const loginUsed = f.store.consumeLoginLink(loginLink.token, { now: NOW + 1 });
    const unused = f.store.issueLoginLink({ userId: f.user.userId, purpose: "link_existing", identity: { ...IDENTITY, subjectId: "s3" }, now: NOW });
    const unusedId = (f.db.query("SELECT link_id FROM account_login_links WHERE token_digest=?").get(digest(unused.token)) as { link_id: string }).link_id;
    const code = (input: { linkId: string; target: string; now?: number }) => (thrown(() => f.store.linkExistingAccount({ linkId: input.linkId, targetUserId: input.target, hasData: false, now: input.now ?? NOW + 2 })) as accounts.AccountError).code;
    expect(code({ linkId: loginUsed.linkId, target: f.existing.userId })).toBe("LINK_INVALID");
    expect(code({ linkId: unusedId, target: f.existing.userId })).toBe("LINK_INVALID");
    expect(code({ linkId: f.linkId, target: f.existing.userId, now: NOW + 11 * MIN })).toBe("LINK_INVALID");
    expect(code({ linkId: f.linkId, target: f.user.userId })).toBe("INVALID_INPUT");
    // a password-less target cannot receive the identity either
    const another = f.store.registerFromDingTalk({ clientId: "app-a", corpId: "corp-a", subjectKind: "staff", subjectId: "staff-z", displayName: "Z" }, NOW);
    expect(another.outcome).toBe("created");
    expect(code({ linkId: f.linkId, target: (another as { user: { userId: string } }).user.userId })).toBe("LINK_INVALID");
  });
});

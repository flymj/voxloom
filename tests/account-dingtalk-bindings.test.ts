import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { ACCOUNT_SCHEMA, AccountStore } from "../src/accounts/store.ts";
import type {
  DingTalkBindingError, DingTalkBindingStore, DingTalkIdentity,
} from "../src/accounts/dingtalk-bindings.ts";

const NOW = 1_700_000_000_000;
const TTL = 600_000;
const COOLDOWN = 30_000;
const ALICE = "account-alice";
const BOB = "account-bobby";
const IDENTITY: DingTalkIdentity = {
  clientId: "app-one", corpId: "corp-one", subjectKind: "staff", subjectId: "staff-one", displayName: "张三",
};
const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function fixture() {
  const db = new Database(":memory:");
  databases.push(db);
  db.exec("PRAGMA foreign_keys=ON");
  db.exec(ACCOUNT_SCHEMA);
  for (const [id, name] of [[ALICE, "alice"], [BOB, "bobby"]] as const) {
    db.query("INSERT INTO app_users(user_id,username,display_name,password_hash,created_at) VALUES(?,?,?,?,?)")
      .run(id, name, name, "unused-test-password-hash", NOW);
  }
  const accounts = new AccountStore(db);
  // Assert the missing integration instead of failing at module import during the first RED run.
  expect(accounts.dingtalkBindings).toBeFunction();
  return { db, accounts, store: accounts.dingtalkBindings() };
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function key(identity: DingTalkIdentity): Omit<DingTalkIdentity, "displayName"> {
  const { displayName: _, ...result } = identity;
  return result;
}

function bindingError(action: () => unknown, status: number): DingTalkBindingError {
  let caught: unknown;
  try { action(); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(Error);
  const error = caught as DingTalkBindingError;
  expect(error.name).toBe("DingTalkBindingError");
  expect(error.status).toBe(status);
  expect(error.code).toMatch(/^[A-Z_]+$/);
  expect(error.message.length).toBeGreaterThan(0);
  expect(error.cause).toBeUndefined();
  return error;
}

function bind(store: DingTalkBindingStore, userId = ALICE, identity = IDENTITY, now = NOW) {
  const issued = store.issue(userId, now);
  expect(store.observe(issued.code, identity, "event-one", now + 1)).toBe("observed");
  const binding = store.confirm(userId, issued.challenge.challengeId, now + 2);
  return { ...issued, binding };
}

describe("account DingTalk bindings", () => {
  test("a valid private command completes binding atomically and same identity can retry", () => {
    const { store, accounts } = fixture();
    const { code } = store.issue(ALICE, NOW);
    expect(store.complete(code, IDENTITY, 'private-event', NOW + 1)).toBe('bound');
    expect(store.resolve(key(IDENTITY))).toEqual(accounts.getUser(ALICE));
    expect(store.status(ALICE, NOW + 1).challenge?.status).toBe('confirmed');
    expect(store.complete(code, IDENTITY, 'retry-event', NOW + 2)).toBe('already_bound');
    expect(store.complete(code, { ...IDENTITY, subjectId: 'other' }, 'other-event', NOW + 2)).toBe('unavailable');
    store.unbind(ALICE, store.status(ALICE, NOW + 2).bindings[0]!.bindingId, NOW + 3);
    expect(store.complete(code, IDENTITY, 'late-event', NOW + 4)).toBe('unavailable');
  });

  test("automatic binding rejects expired codes and rolls back identity conflicts and failed commits", () => {
    const { store, db } = fixture();
    const a = store.issue(ALICE, NOW);
    expect(store.complete(a.code, IDENTITY, 'late', NOW + TTL)).toBe('unavailable');
    const b = store.issue(BOB, NOW);
    expect(store.complete(b.code, IDENTITY, 'bob', NOW + 1)).toBe('bound');
    bindingError(() => store.complete(a.code, IDENTITY, 'alice', NOW + 2), 409);
    expect(store.status(ALICE, NOW + 2).challenge?.status).toBe('waiting');
    expect(store.status(ALICE, NOW + 2).bindings).toEqual([]);
    db.exec("CREATE TRIGGER reject_auto BEFORE UPDATE OF status ON account_dingtalk_binding_challenges WHEN NEW.status='confirmed' BEGIN SELECT RAISE(ABORT,'synthetic failure'); END");
    bindingError(() => store.complete(a.code, { ...IDENTITY, subjectId: 'fresh' }, 'fresh', NOW + 3), 500);
    expect(store.status(ALICE, NOW + 3).challenge?.status).toBe('waiting');
    expect(store.status(ALICE, NOW + 3).bindings).toEqual([]);
  });

  test("exports the shared store and repeatable schema through AccountStore", async () => {
    const { db, accounts, store } = fixture();
    const module = await import("../src/accounts/dingtalk-bindings.ts");
    expect(module.DINGTALK_BINDING_SCHEMA).toBeString();
    db.exec(module.DINGTALK_BINDING_SCHEMA);
    db.exec(ACCOUNT_SCHEMA);
    expect(store).toBeInstanceOf(module.DingTalkBindingStore);
    expect(accounts.dingtalkBindings()).not.toBe(store);
    expect(store.status(ALICE, NOW)).toEqual({ challenge: null, bindings: [] });
    expect(bindingError(() => store.confirm(ALICE, "missing", NOW), 404))
      .toBeInstanceOf(module.DingTalkBindingError);
  });

  test("issues a 128-bit ten-minute code, storing only its SHA256 digest", () => {
    const { db, store } = fixture();
    const issued = store.issue(ALICE, NOW);
    expect(Object.keys(issued).sort()).toEqual(["challenge", "code"]);
    expect(issued.code).toMatch(/^vlb_[A-Za-z0-9_-]{22}$/);
    expect(Buffer.from(issued.code.slice(4), "base64url")).toHaveLength(16);
    expect(issued.challenge).toEqual({
      challengeId: expect.any(String), createdAt: NOW, expiresAt: NOW + TTL,
      status: "waiting", identity: null, bindingId: null,
    });
    const other = store.issue(BOB, NOW);
    expect(other.code).not.toBe(issued.code);
    const rows = db.query("SELECT * FROM account_dingtalk_binding_challenges").all();
    expect(rows).toContainEqual(expect.objectContaining({ code_digest: digest(issued.code) }));
    expect(db.serialize().includes(Buffer.from(issued.code))).toBe(false);
    expect(db.serialize().includes(Buffer.from(other.code))).toBe(false);
    expect(store.status(ALICE, NOW)).toEqual({ challenge: issued.challenge, bindings: [] });
    const status = JSON.stringify(store.status(ALICE, NOW));
    for (const secret of [issued.code, digest(issued.code), other.challenge.challengeId, "code", "digest", "event"]) {
      expect(status).not.toContain(secret);
    }
  });

  test("requires observation then owner confirmation before resolving a binding", () => {
    const { db, store, accounts } = fixture();
    const { code, challenge } = store.issue(ALICE, NOW);
    expect(store.resolve(key(IDENTITY))).toBeNull();
    bindingError(() => store.confirm(ALICE, challenge.challengeId, NOW + 1), 409);
    expect(store.observe(code, IDENTITY, "private-event", NOW + 2)).toBe("observed");
    expect(store.status(ALICE, NOW + 2)).toEqual({
      challenge: { ...challenge, status: "observed", identity: IDENTITY }, bindings: [],
    });
    expect(store.resolve(key(IDENTITY))).toBeNull();
    const binding = store.confirm(ALICE, challenge.challengeId, NOW + 3);
    expect(binding).toEqual({ bindingId: expect.any(String), identity: IDENTITY, createdAt: NOW + 3 });
    expect(store.confirm(ALICE, challenge.challengeId, NOW + 4)).toEqual(binding);
    expect(store.status(ALICE, NOW + 4)).toEqual({
      challenge: { ...challenge, status: "confirmed", identity: IDENTITY, bindingId: binding.bindingId }, bindings: [binding],
    });
    expect(accounts.dingtalkBindings().resolve(key(IDENTITY))).toEqual(accounts.getUser(ALICE));
    expect(store.resolve(IDENTITY)).toEqual(accounts.getUser(ALICE));
    expect(store.observe(code, IDENTITY, "private-event", NOW + 4)).toBe("unavailable");
    const status = JSON.stringify(store.status(ALICE, NOW + 4));
    for (const secret of [code, digest(code), "private-event", "code_digest", "user_id"]) expect(status).not.toContain(secret);
    expect(db.serialize().includes(Buffer.from(code))).toBe(false);
    expect(db.query("SELECT * FROM account_dingtalk_bindings").all()).toHaveLength(1);
  });

  test("locks the first observed identity and event without replacing display metadata", () => {
    const { store } = fixture();
    const { code } = store.issue(ALICE, NOW);
    expect(store.observe(code, IDENTITY, "first-event", NOW + 1)).toBe("observed");
    expect(store.observe(code, IDENTITY, "first-event", NOW + 2)).toBe("already_observed");
    expect(store.observe(code, { ...IDENTITY, displayName: "Changed label" }, "first-event", NOW + 3)).toBe("already_observed");
    expect(store.observe(code, IDENTITY, "different-event", NOW + 4)).toBe("unavailable");
    for (const identity of [
      { ...IDENTITY, subjectId: "staff-two" }, { ...IDENTITY, corpId: "corp-two" },
      { ...IDENTITY, clientId: "app-two" }, { ...IDENTITY, subjectKind: "open" as const },
    ]) {
      expect(store.observe(code, identity, "first-event", NOW + 5)).toBe("unavailable");
    }
    expect(store.status(ALICE, NOW + 6).challenge?.identity).toEqual(IDENTITY);
  });

  test("confirmation, cancellation and unbinding check owner without exposing their owner", () => {
    const { store } = fixture();
    const issued = store.issue(ALICE, NOW);
    expect(store.observe(issued.code, IDENTITY, "event", NOW)).toBe("observed");
    const foreign = bindingError(() => store.confirm(BOB, issued.challenge.challengeId, NOW), 404);
    const missing = bindingError(() => store.confirm(BOB, "missing-id", NOW), 404);
    expect({ status: foreign.status, code: foreign.code, message: foreign.message })
      .toEqual({ status: missing.status, code: missing.code, message: missing.message });
    bindingError(() => store.cancel(BOB, issued.challenge.challengeId, NOW), 404);
    expect(store.status(BOB, NOW)).toEqual({ challenge: null, bindings: [] });
    const binding = store.confirm(ALICE, issued.challenge.challengeId, NOW);
    bindingError(() => store.unbind(BOB, binding.bindingId, NOW), 404);
    expect(store.status(ALICE, NOW).bindings).toEqual([binding]);
  });

  test("reissue has an exact 30-second cooldown and atomically invalidates the old code and id", () => {
    const { db, store } = fixture();
    const first = store.issue(ALICE, NOW);
    store.observe(first.code, IDENTITY, "old-event", NOW + 1);
    for (const at of [NOW, NOW + COOLDOWN - 1]) bindingError(() => store.issue(ALICE, at), 429);
    expect(store.status(ALICE, NOW + 2).challenge?.challengeId).toBe(first.challenge.challengeId);
    const second = store.issue(ALICE, NOW + COOLDOWN);
    expect(second.code).not.toBe(first.code);
    expect(second.challenge.challengeId).not.toBe(first.challenge.challengeId);
    expect(second.challenge.status).toBe("waiting");
    expect(store.observe(first.code, IDENTITY, "old-event", NOW + COOLDOWN)).toBe("unavailable");
    bindingError(() => store.confirm(ALICE, first.challenge.challengeId, NOW + COOLDOWN), 404);
    bindingError(() => store.cancel(ALICE, first.challenge.challengeId, NOW + COOLDOWN), 404);
    expect(db.query("SELECT * FROM account_dingtalk_binding_challenges WHERE user_id=?").all(ALICE)).toHaveLength(1);
    expect(store.observe(second.code, IDENTITY, "new-event", NOW + COOLDOWN)).toBe("observed");
  });

  for (const action of ["observe", "confirm"] as const) test(`${action} rechecks wall-clock expiry after acquiring the transaction`, () => {
    const { db, store } = fixture();
    const issued = store.issue(ALICE, NOW);
    if (action === "confirm") store.observe(issued.code, IDENTITY, "event", NOW + 1);
    let clock = NOW + 2;
    const date = spyOn(Date, "now").mockImplementation(() => clock);
    const original = db.transaction.bind(db);
    const delayed = spyOn(db, "transaction").mockImplementation(((operation: (...args: any[]) => unknown) => original((...args: any[]) => {
      clock = NOW + TTL;
      return operation(...args);
    })) as typeof db.transaction);
    try {
      if (action === "observe") expect(store.observe(issued.code, IDENTITY, "event")).toBe("unavailable");
      else bindingError(() => store.confirm(ALICE, issued.challenge.challengeId), 409);
    } finally { delayed.mockRestore(); date.mockRestore(); }
    expect(store.resolve(key(IDENTITY))).toBeNull();
  });

  test("waiting and observed challenges expire at the exact ten-minute boundary", () => {
    for (const observed of [false, true]) {
      const { store } = fixture();
      const { code, challenge } = store.issue(ALICE, NOW);
      if (observed) store.observe(code, IDENTITY, "event", NOW + 1);
      expect(store.status(ALICE, NOW + TTL - 1).challenge?.status).toBe(observed ? "observed" : "waiting");
      expect(store.status(ALICE, NOW + TTL).challenge?.status).toBe("expired");
      expect(store.observe(code, IDENTITY, "event", NOW + TTL)).toBe("unavailable");
      bindingError(() => store.confirm(ALICE, challenge.challengeId, NOW + TTL), 409);
      expect(store.resolve(key(IDENTITY))).toBeNull();
    }
    const { store } = fixture();
    const issued = store.issue(ALICE, NOW);
    expect(store.observe(issued.code, IDENTITY, "event", NOW + TTL - 1)).toBe("observed");
    expect(store.confirm(ALICE, issued.challenge.challengeId, NOW + TTL - 1).identity).toEqual(IDENTITY);
    bindingError(() => store.confirm(ALICE, issued.challenge.challengeId, NOW + TTL), 409);
  });

  test("cancelled challenges cannot observe or confirm and cannot bypass the cooldown", () => {
    for (const observed of [false, true]) {
      const { store } = fixture();
      const { code, challenge } = store.issue(ALICE, NOW);
      if (observed) store.observe(code, IDENTITY, "event", NOW + 1);
      store.cancel(ALICE, challenge.challengeId, NOW + 2);
      store.cancel(ALICE, challenge.challengeId, NOW + 3);
      expect(store.status(ALICE, NOW + 3).challenge?.status).toBe("cancelled");
      expect(store.observe(code, IDENTITY, "event", NOW + 3)).toBe("unavailable");
      bindingError(() => store.confirm(ALICE, challenge.challengeId, NOW + 3), 409);
      bindingError(() => store.issue(ALICE, NOW + 3), 429);
      expect(store.status(ALICE, NOW + TTL).challenge?.status).toBe("cancelled");
    }
  });

  test("unbinding cancels the confirmed challenge and prevents confirmation replay", () => {
    const { store } = fixture();
    const { code, challenge, binding } = bind(store);
    store.unbind(ALICE, binding.bindingId, NOW + 3);
    expect(store.resolve(key(IDENTITY))).toBeNull();
    expect(store.status(ALICE, NOW + 4)).toEqual({
      challenge: { ...challenge, identity: IDENTITY, status: "cancelled", bindingId: null }, bindings: [],
    });
    bindingError(() => store.confirm(ALICE, challenge.challengeId, NOW + 4), 409);
    expect(store.observe(code, IDENTITY, "event-one", NOW + 4)).toBe("unavailable");
    const fresh = bind(store, ALICE, IDENTITY, NOW + COOLDOWN);
    expect(fresh.binding.bindingId).not.toBe(binding.bindingId);
    bindingError(() => store.confirm(ALICE, challenge.challengeId, NOW + COOLDOWN + 4), 404);
  });

  test("unbinding also cancels a newer observed challenge for the same credential", () => {
    const { store } = fixture();
    const first = bind(store);
    const next = store.issue(ALICE, NOW + COOLDOWN);
    store.observe(next.code, IDENTITY, "second-event", NOW + COOLDOWN);
    store.unbind(ALICE, first.binding.bindingId, NOW + COOLDOWN + 1);
    bindingError(() => store.confirm(ALICE, next.challenge.challengeId, NOW + COOLDOWN + 2), 409);
    expect(store.status(ALICE, NOW + COOLDOWN + 2).challenge?.status).toBe("cancelled");
    expect(store.resolve(key(IDENTITY))).toBeNull();
  });

  test("app, corp, subject kind and subject id are exact independent identity dimensions", () => {
    const { store, accounts } = fixture();
    const identities: DingTalkIdentity[] = [
      IDENTITY, { ...IDENTITY, clientId: "app-two" }, { ...IDENTITY, corpId: "corp-two" },
      { ...IDENTITY, subjectKind: "open" }, { ...IDENTITY, subjectId: "staff-two" },
      { ...IDENTITY, subjectId: "STAFF-one" },
    ];
    for (const [index, identity] of identities.entries()) {
      const owner = index === 0 ? ALICE : BOB;
      bind(store, owner, identity, NOW + index * COOLDOWN);
      expect(store.resolve(key(identity))).toEqual(accounts.getUser(owner));
    }
    expect(store.status(ALICE, NOW + 6 * COOLDOWN).bindings).toHaveLength(1);
    expect(store.status(BOB, NOW + 6 * COOLDOWN).bindings).toHaveLength(5);
    for (const identity of [
      { ...IDENTITY, clientId: "APP-one" }, { ...IDENTITY, corpId: "unknown" },
      { ...IDENTITY, subjectId: "张三" }, { ...IDENTITY, clientId: "unknown", subjectKind: "open" as const },
    ]) expect(store.resolve(key(identity))).toBeNull();
  });

  test("missing organization remains strictly application-scoped and never aliases an organization", () => {
    const { store, accounts } = fixture();
    const scoped = { ...IDENTITY, corpId: "" };
    bind(store, ALICE, scoped);
    expect(store.resolve(key(scoped))).toEqual(accounts.getUser(ALICE));
    expect(store.resolve(key({ ...scoped, clientId: "other-app" }))).toBeNull();
    expect(store.resolve(key(IDENTITY))).toBeNull();
    bind(store, BOB, { ...scoped, clientId: "other-app" }, NOW + COOLDOWN);
    expect(store.resolve(key({ ...scoped, clientId: "other-app" }))).toEqual(accounts.getUser(BOB));
    expect(store.resolve(key(scoped))).toEqual(accounts.getUser(ALICE));
  });

  test("unbinding one scope preserves unrelated bindings and a different observed challenge", () => {
    const { store } = fixture();
    const first = bind(store);
    const secondIdentity = { ...IDENTITY, corpId: "corp-two" };
    const second = bind(store, ALICE, secondIdentity, NOW + COOLDOWN);
    const next = store.issue(ALICE, NOW + 2 * COOLDOWN);
    store.observe(next.code, secondIdentity, "new-event", NOW + 2 * COOLDOWN);
    store.unbind(ALICE, first.binding.bindingId, NOW + 2 * COOLDOWN + 1);
    expect(store.status(ALICE, NOW + 2 * COOLDOWN + 2).bindings).toEqual([second.binding]);
    expect(store.confirm(ALICE, next.challenge.challengeId, NOW + 2 * COOLDOWN + 2)).toEqual(second.binding);
  });

  test("a unique credential cannot be claimed by a second owner, even when the first is disabled", () => {
    const { db, store, accounts } = fixture();
    const first = bind(store);
    accounts.setUserEnabled(ALICE, false);
    const second = store.issue(BOB, NOW + 3);
    expect(store.observe(second.code, IDENTITY, "bobby-event", NOW + 4)).toBe("observed");
    const error = bindingError(() => store.confirm(BOB, second.challenge.challengeId, NOW + 5), 409);
    const publicError = JSON.stringify({ status: error.status, code: error.code, message: error.message });
    for (const secret of [ALICE, "alice", first.code, first.binding.bindingId, IDENTITY.subjectId, "SQL", "UNIQUE"]) {
      expect(publicError).not.toContain(secret);
    }
    expect(db.query("SELECT * FROM account_dingtalk_bindings").all()).toHaveLength(1);
    expect(store.status(BOB, NOW + 5).challenge?.status).toBe("observed");
    expect(store.status(BOB, NOW + 5).bindings).toEqual([]);
    accounts.setUserEnabled(ALICE, true);
    expect(store.resolve(key(IDENTITY))).toEqual(accounts.getUser(ALICE));
    store.unbind(ALICE, first.binding.bindingId, NOW + 6);
    expect(store.confirm(BOB, second.challenge.challengeId, NOW + 7).identity).toEqual(IDENTITY);
    expect(store.resolve(key(IDENTITY))).toEqual(accounts.getUser(BOB));
  });

  test("the database independently enforces credential uniqueness and owner foreign keys", () => {
    const { db, store } = fixture();
    bind(store);
    const insertCopy = db.query(`INSERT INTO account_dingtalk_bindings
      (binding_id,user_id,client_id,corp_id,subject_kind,subject_id,display_name,created_at)
      SELECT ?,?,client_id,corp_id,subject_kind,?,display_name,created_at FROM account_dingtalk_bindings LIMIT 1`);
    expect(() => insertCopy.run("duplicate", BOB, IDENTITY.subjectId)).toThrow();
    expect(() => insertCopy.run("orphan", "missing", "new-subject")).toThrow();
    expect(db.query("SELECT * FROM account_dingtalk_bindings").all()).toHaveLength(1);
  });

  test("disabled or deleted users cannot observe, confirm, issue or resolve", () => {
    const { db, store, accounts } = fixture();
    const first = bind(store);
    accounts.setUserEnabled(ALICE, false);
    expect(store.resolve(key(IDENTITY))).toBeNull();
    expect(store.observe(first.code, IDENTITY, "event-one", NOW + 3)).toBe("unavailable");
    bindingError(() => store.confirm(ALICE, first.challenge.challengeId, NOW + 3), 401);
    bindingError(() => store.issue(ALICE, NOW + COOLDOWN), 401);
    const waiting = store.issue(BOB, NOW);
    accounts.setUserEnabled(BOB, false);
    expect(store.observe(waiting.code, { ...IDENTITY, subjectId: "bobby" }, "event", NOW + 1)).toBe("unavailable");
    accounts.setUserEnabled(BOB, true);
    expect(store.observe(waiting.code, { ...IDENTITY, subjectId: "bobby" }, "event", NOW + 2)).toBe("observed");
    accounts.setUserEnabled(BOB, false);
    bindingError(() => store.confirm(BOB, waiting.challenge.challengeId, NOW + 3), 401);
    expect(store.observe(waiting.code, { ...IDENTITY, subjectId: "bobby" }, "event", NOW + 3)).toBe("unavailable");
    bindingError(() => store.issue("missing", NOW), 401);
    db.query("DELETE FROM app_users WHERE user_id=?").run(ALICE);
    expect(store.resolve(key(IDENTITY))).toBeNull();
    expect(db.query("SELECT * FROM account_dingtalk_bindings WHERE user_id=?").all(ALICE)).toEqual([]);
  });

  test("unknown or malformed codes never observe a challenge", () => {
    const { store } = fixture();
    store.issue(ALICE, NOW);
    for (const code of [null, undefined, {}, 42, "", "vlb_" + "x".repeat(22), "vlb_" + "x".repeat(23), "x".repeat(22), "vlb_\n" + "x".repeat(21)]) {
      expect(store.observe(code as string, IDENTITY, "event", NOW)).toBe("unavailable");
    }
    expect(store.status(ALICE, NOW).challenge?.status).toBe("waiting");
  });

  test("identity fields reject nonobjects, unknown fields and unknown subject kinds", () => {
    const { store } = fixture();
    const { code } = store.issue(ALICE, NOW);
    const invalid: unknown[] = [null, undefined, [], "nickname", 1, true, {},
      { displayName: "张三" }, { ...IDENTITY, subjectKind: "union" }, { ...IDENTITY, subjectKind: "STAFF" },
      { ...IDENTITY, extra: "ignored-must-not-work" }, Object.create(IDENTITY),
    ];
    for (const identity of invalid) {
      bindingError(() => store.observe(code, identity as DingTalkIdentity, "event", NOW), 400);
      bindingError(() => store.resolve(identity as DingTalkIdentity), 400);
    }
    for (const field of Object.keys(IDENTITY)) {
      const identity = { ...IDENTITY } as Record<string, unknown>;
      delete identity[field];
      bindingError(() => store.observe(code, identity as unknown as DingTalkIdentity, "event", NOW), 400);
    }
    expect(store.status(ALICE, NOW).challenge?.status).toBe("waiting");
  });

  test("identity strings enforce type, bounded lengths and no control characters", () => {
    const { store } = fixture();
    const { code } = store.issue(ALICE, NOW);
    for (const field of ["clientId", "corpId", "subjectId", "displayName"] as const) {
      for (const value of [null, undefined, 42, false, {}, [], "", "   ", "x".repeat(257), "a\u0000b", "a\nb", "a\tb", "a\u007fb", "a\u0085b", "a\u202eb"]) {
        if (field === "corpId" && value === "") continue;
        const identity = { ...IDENTITY, [field]: value } as DingTalkIdentity;
        bindingError(() => store.observe(code, identity, "event", NOW), 400);
        bindingError(() => store.resolve(identity), 400);
      }
    }
    bindingError(() => store.observe(code, { ...IDENTITY, displayName: "x".repeat(121) }, "event", NOW), 400);
    const bounded: DingTalkIdentity = {
      clientId: "a".repeat(256), corpId: "b".repeat(256), subjectKind: "open",
      subjectId: "c".repeat(256), displayName: "名".repeat(120),
    };
    expect(store.observe(code, bounded, "event", NOW)).toBe("observed");
    expect(store.resolve(key(bounded))).toBeNull();
  });

  test("event ids, owner ids and timestamps reject invalid input without mutations", () => {
    const { store } = fixture();
    const { code, challenge } = store.issue(ALICE, NOW);
    for (const eventId of [null, {}, 1, "", " ", "x".repeat(513), "bad\nevent"]) {
      bindingError(() => store.observe(code, IDENTITY, eventId as string, NOW), 400);
    }
    for (const id of [null, {}, 1, "", "x".repeat(129), "bad\nid"]) {
      bindingError(() => store.issue(id as string, NOW), 400);
      bindingError(() => store.status(id as string, NOW), 400);
      bindingError(() => store.confirm(ALICE, id as string, NOW), 400);
      bindingError(() => store.cancel(ALICE, id as string, NOW), 400);
      bindingError(() => store.unbind(ALICE, id as string, NOW), 400);
    }
    for (const now of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1", null]) {
      for (const action of [
        () => store.issue(BOB, now as number), () => store.status(ALICE, now as number),
        () => store.observe(code, IDENTITY, "event", now as number),
        () => store.confirm(ALICE, challenge.challengeId, now as number),
        () => store.cancel(ALICE, challenge.challengeId, now as number),
        () => store.unbind(ALICE, "missing", now as number),
      ]) bindingError(action, 400);
    }
    bindingError(() => store.issue(BOB, Number.MAX_SAFE_INTEGER), 400);
    expect(store.status(ALICE, NOW).challenge?.status).toBe("waiting");
    expect(store.status(BOB, NOW)).toEqual({ challenge: null, bindings: [] });
  });

  test("failed replacement rolls back the deletion of the current challenge", () => {
    const { db, store } = fixture();
    const first = store.issue(ALICE, NOW);
    db.exec(`CREATE TRIGGER reject_challenge BEFORE INSERT ON account_dingtalk_binding_challenges
      BEGIN SELECT RAISE(ABORT, 'private SQL detail'); END`);
    const error = bindingError(() => store.issue(ALICE, NOW + COOLDOWN), 500);
    expect(error.message).not.toContain("private SQL detail");
    expect(store.status(ALICE, NOW + COOLDOWN).challenge).toEqual(first.challenge);
    expect(store.observe(first.code, IDENTITY, "event", NOW + COOLDOWN)).toBe("observed");
  });

  test("failed confirmation rolls back its binding insert and retains the observed challenge", () => {
    const { db, store } = fixture();
    const { code, challenge } = store.issue(ALICE, NOW);
    store.observe(code, IDENTITY, "event", NOW);
    db.exec(`CREATE TRIGGER reject_confirmation BEFORE UPDATE ON account_dingtalk_binding_challenges
      WHEN NEW.status='confirmed' BEGIN SELECT RAISE(ABORT, 'private SQL detail'); END`);
    bindingError(() => store.confirm(ALICE, challenge.challengeId, NOW + 1), 500);
    expect(store.status(ALICE, NOW + 1).challenge?.status).toBe("observed");
    expect(store.status(ALICE, NOW + 1).bindings).toEqual([]);
    expect(store.resolve(key(IDENTITY))).toBeNull();
    db.exec("DROP TRIGGER reject_confirmation");
    expect(store.confirm(ALICE, challenge.challengeId, NOW + 2).identity).toEqual(IDENTITY);
  });

  test("failed unbinding rolls back both challenge invalidation and binding removal", () => {
    const { db, store } = fixture();
    const { challenge, binding } = bind(store);
    db.exec(`CREATE TRIGGER reject_unbind BEFORE DELETE ON account_dingtalk_bindings
      BEGIN SELECT RAISE(ABORT, 'private SQL detail'); END`);
    bindingError(() => store.unbind(ALICE, binding.bindingId, NOW + 3), 500);
    expect(store.status(ALICE, NOW + 4).challenge?.status).toBe("confirmed");
    expect(store.confirm(ALICE, challenge.challengeId, NOW + 4)).toEqual(binding);
    expect(store.resolve(key(IDENTITY))?.userId).toBe(ALICE);
  });

  test("every database entry point masks driver errors without SQL or identifiers", () => {
    const db = new Database(":memory:");
    databases.push(db);
    const accounts = new AccountStore(db);
    expect(accounts.dingtalkBindings).toBeFunction();
    const store = accounts.dingtalkBindings();
    for (const action of [
      () => store.issue(ALICE, NOW), () => store.status(ALICE, NOW),
      () => store.observe("vlb_" + "a".repeat(22), IDENTITY, "private-event", NOW),
      () => store.confirm(ALICE, "private-challenge", NOW),
      () => store.cancel(ALICE, "private-challenge", NOW),
      () => store.unbind(ALICE, "private-binding", NOW), () => store.resolve(key(IDENTITY)),
    ]) {
      const error = bindingError(action, 500);
      for (const text of [error.message, error.stack ?? "", JSON.stringify(error)]) {
        for (const secret of [ALICE, "private-event", "private-challenge", "private-binding", "no such table", "SELECT", "INSERT", "vlb_"]) {
          expect(text).not.toContain(secret);
        }
      }
    }
  });
});

describe("R2 bindAutoProvisioned / ownerOfStaff", () => {
  test("writes a confirmed binding for a staff identity, resolvable and unique", () => {
    const { store } = fixture();
    const binding = store.bindAutoProvisioned(ALICE, IDENTITY, NOW);
    expect(binding).toMatchObject({ identity: IDENTITY, createdAt: NOW });
    expect(store.resolve(IDENTITY)?.userId).toBe(ALICE);
    expect(store.status(ALICE, NOW).bindings).toHaveLength(1);
    // the identity key stays unique: a second account cannot take it
    expect(() => store.bindAutoProvisioned(BOB, IDENTITY, NOW)).toThrow();
    expect(store.resolve(IDENTITY)?.userId).toBe(ALICE);
  });

  test("refuses open subjects, staff without corp and disabled accounts", () => {
    const { store, accounts } = fixture();
    expect(() => store.bindAutoProvisioned(ALICE, { ...IDENTITY, subjectKind: "open" }, NOW)).toThrow();
    expect(() => store.bindAutoProvisioned(ALICE, { ...IDENTITY, corpId: "" }, NOW)).toThrow();
    accounts.setUserEnabled(BOB, false);
    expect(() => store.bindAutoProvisioned(BOB, IDENTITY, NOW)).toThrow();
  });

  test("ownerOfStaff matches corp + staff across connections and reports whether the exact connection is bound", () => {
    const { store } = fixture();
    expect(store.ownerOfStaff(IDENTITY)).toBeNull();
    store.bindAutoProvisioned(ALICE, IDENTITY, NOW);
    expect(store.ownerOfStaff(IDENTITY)).toMatchObject({ sameClient: true, user: { userId: ALICE } });
    expect(store.ownerOfStaff({ ...IDENTITY, clientId: "app-two" })).toMatchObject({ sameClient: false, user: { userId: ALICE } });
    expect(store.ownerOfStaff({ ...IDENTITY, corpId: "corp-two" })).toBeNull();
    expect(store.ownerOfStaff({ ...IDENTITY, subjectKind: "open" })).toBeNull();
  });
});

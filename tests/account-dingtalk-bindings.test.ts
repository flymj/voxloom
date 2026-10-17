import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ACCOUNT_SCHEMA, AccountStore } from "../src/accounts/store.ts";
import type { DingTalkBindingError, DingTalkBindingKind, DingTalkBindingStore, DingTalkIdentity } from "../src/accounts/dingtalk-bindings.ts";
import { DINGTALK_BINDING_SCHEMA } from "../src/accounts/dingtalk-bindings.ts";

const NOW = 1_700_000_000_000;
const ALICE = "account-alice";
const BOB = "account-bobby";
const DT = "account-dt-auto";
const IDENTITY: DingTalkIdentity = {
  clientId: "app-one", corpId: "corp-one", subjectKind: "staff", subjectId: "staff-one", displayName: "张三",
};
const databases: Database[] = [];

afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function fixture() {
  const db = new Database(":memory:");
  databases.push(db);
  db.exec("PRAGMA foreign_keys=ON");
  db.exec(ACCOUNT_SCHEMA);
  for (const [id, name, origin] of [[ALICE, "alice", "console"], [BOB, "bobby", "console"], [DT, "dt-auto", "dingtalk"]] as const) {
    db.query("INSERT INTO app_users(user_id,username,display_name,password_hash,created_at,origin) VALUES(?,?,?,?,?,?)")
      .run(id, name, name, origin === "dingtalk" ? null : "unused-test-password-hash", NOW, origin);
  }
  const accounts = new AccountStore(db);
  return { db, accounts, store: accounts.dingtalkBindings() };
}

function key(identity: DingTalkIdentity): Omit<DingTalkIdentity, "displayName"> {
  const { displayName: _, ...result } = identity;
  return result;
}

/** Any identity shape, any kind: the bindings a console account carries from before R5 or after a link. */
function insert(db: Database, userId: string, identity: DingTalkIdentity, kind: DingTalkBindingKind = "legacy", at = NOW) {
  const bindingId = crypto.randomUUID();
  db.query(`INSERT INTO account_dingtalk_bindings(binding_id,user_id,client_id,corp_id,subject_kind,subject_id,display_name,created_at,kind)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(bindingId, userId, identity.clientId, identity.corpId, identity.subjectKind, identity.subjectId, identity.displayName, at, kind);
  return bindingId;
}

function bindingError(action: () => unknown, status: number, code?: string): DingTalkBindingError {
  let caught: unknown;
  try { action(); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(Error);
  const error = caught as DingTalkBindingError;
  expect(error.name).toBe("DingTalkBindingError");
  expect(error.status).toBe(status);
  if (code !== undefined) expect(error.code).toBe(code);
  expect(error.cause).toBeUndefined();
  return error;
}

describe("account DingTalk bindings", () => {
  test("the store has no challenge flow and the schema drops the old challenge table", () => {
    const { db, store } = fixture();
    for (const method of ["issue", "observe", "confirm", "cancel", "complete"]) expect((store as any)[method]).toBeUndefined();
    db.exec("CREATE TABLE account_dingtalk_binding_challenges(x)");
    db.exec(DINGTALK_BINDING_SCHEMA);
    expect(db.query("SELECT name FROM sqlite_master WHERE name='account_dingtalk_binding_challenges'").all()).toEqual([]);
    expect(store.status(ALICE)).toEqual({ bindings: [] });
  });

  test("status lists an account's bindings with their kind, oldest first", () => {
    const { db, store } = fixture();
    insert(db, ALICE, IDENTITY, "legacy", NOW + 1);
    insert(db, ALICE, { ...IDENTITY, clientId: "app-two" }, "linked", NOW);
    expect(store.status(ALICE).bindings.map(b => [b.identity.clientId, b.kind])).toEqual([["app-two", "linked"], ["app-one", "legacy"]]);
    expect(store.status(BOB).bindings).toEqual([]);
    bindingError(() => store.status("missing"), 401, "ACCOUNT_UNAVAILABLE");
  });

  test("the kind column rejects unknown values and defaults to legacy", () => {
    const { db } = fixture();
    expect(() => insert(db, ALICE, IDENTITY, "bogus" as DingTalkBindingKind)).toThrow();
    db.query(`INSERT INTO account_dingtalk_bindings(binding_id,user_id,client_id,corp_id,subject_kind,subject_id,display_name,created_at)
      VALUES('b1',?,'a','c','staff','s','n',?)`).run(ALICE, NOW);
    expect((db.query("SELECT kind FROM account_dingtalk_bindings WHERE binding_id='b1'").get() as { kind: string }).kind).toBe("legacy");
  });

  test("app, corp, subject kind and subject id are exact independent identity dimensions", () => {
    const { db, store, accounts } = fixture();
    const identities: DingTalkIdentity[] = [
      IDENTITY, { ...IDENTITY, clientId: "app-two" }, { ...IDENTITY, corpId: "corp-two" },
      { ...IDENTITY, subjectKind: "open" }, { ...IDENTITY, subjectId: "staff-two" }, { ...IDENTITY, subjectId: "STAFF-one" },
    ];
    for (const [index, identity] of identities.entries()) {
      const owner = index === 0 ? ALICE : BOB;
      insert(db, owner, identity);
      expect(store.resolve(key(identity))).toEqual(accounts.getUser(owner));
    }
    expect(store.status(ALICE).bindings).toHaveLength(1);
    expect(store.status(BOB).bindings).toHaveLength(5);
    for (const identity of [
      { ...IDENTITY, clientId: "APP-one" }, { ...IDENTITY, corpId: "unknown" },
      { ...IDENTITY, subjectId: "张三" }, { ...IDENTITY, clientId: "unknown", subjectKind: "open" as const },
    ]) expect(store.resolve(key(identity))).toBeNull();
  });

  test("missing organization remains strictly application-scoped and never aliases an organization", () => {
    const { db, store, accounts } = fixture();
    const scoped = { ...IDENTITY, corpId: "" };
    insert(db, ALICE, scoped);
    expect(store.resolve(key(scoped))).toEqual(accounts.getUser(ALICE));
    expect(store.resolve(key({ ...scoped, clientId: "other-app" }))).toBeNull();
    expect(store.resolve(key(IDENTITY))).toBeNull();
  });

  test("a unique identity cannot be claimed by a second owner, even when the first is disabled", () => {
    const { db, store, accounts } = fixture();
    insert(db, ALICE, IDENTITY);
    accounts.setUserEnabled(ALICE, false);
    expect(() => insert(db, BOB, IDENTITY)).toThrow();
    expect(store.resolve(key(IDENTITY))).toBeNull();
    accounts.setUserEnabled(ALICE, true);
    expect(store.resolve(key(IDENTITY))).toEqual(accounts.getUser(ALICE));
    expect(db.query("SELECT * FROM account_dingtalk_bindings").all()).toHaveLength(1);
  });

  test("disabled or deleted users cannot list, unbind or resolve", () => {
    const { db, store, accounts } = fixture();
    const id = insert(db, ALICE, IDENTITY);
    accounts.setUserEnabled(ALICE, false);
    expect(store.resolve(key(IDENTITY))).toBeNull();
    bindingError(() => store.status(ALICE), 401);
    bindingError(() => store.unbind(ALICE, id), 401);
    db.query("DELETE FROM app_users WHERE user_id=?").run(ALICE);
    expect(store.resolve(key(IDENTITY))).toBeNull();
    expect(db.query("SELECT * FROM account_dingtalk_bindings WHERE user_id=?").all(ALICE)).toEqual([]);
  });

  test("identity fields reject nonobjects, unknown fields and unknown subject kinds", () => {
    const { store } = fixture();
    const invalid: unknown[] = [null, undefined, [], "nickname", 1, true, {},
      { displayName: "张三" }, { ...IDENTITY, subjectKind: "union" }, { ...IDENTITY, subjectKind: "STAFF" },
      { ...IDENTITY, extra: "ignored-must-not-work" }, Object.create(IDENTITY),
    ];
    for (const identity of invalid) bindingError(() => store.resolve(identity as DingTalkIdentity), 400);
    for (const field of ["clientId", "corpId", "subjectKind", "subjectId"]) {
      const identity = { ...IDENTITY } as Record<string, unknown>;
      delete identity[field];
      bindingError(() => store.resolve(identity as unknown as DingTalkIdentity), 400);
    }
  });

  test("identity strings enforce type, bounded lengths and no control characters", () => {
    const { store } = fixture();
    for (const field of ["clientId", "corpId", "subjectId", "displayName"] as const) {
      for (const value of [null, undefined, 42, false, {}, [], "", "   ", "x".repeat(257), "a\u0000b", "a\nb", "a\tb", "a\u007fb", "a\u0085b", "a‮b"]) {
        if (field === "corpId" && value === "") continue;
        bindingError(() => store.resolve({ ...IDENTITY, [field]: value } as DingTalkIdentity), 400);
      }
    }
    expect(store.resolve(key({ clientId: "a".repeat(256), corpId: "b".repeat(256), subjectKind: "open", subjectId: "c".repeat(256), displayName: "x" }))).toBeNull();
  });
});

describe("unbinding", () => {
  test("a console account may release any of its bindings; others' bindings are untouched", () => {
    const { db, store } = fixture();
    const first = insert(db, ALICE, IDENTITY, "legacy");
    const second = insert(db, ALICE, { ...IDENTITY, corpId: "corp-two" }, "linked");
    insert(db, BOB, { ...IDENTITY, subjectId: "bob" });
    bindingError(() => store.unbind(BOB, first), 404, "BINDING_NOT_FOUND");
    store.unbind(ALICE, first);
    store.unbind(ALICE, second);
    expect(store.status(ALICE).bindings).toEqual([]);
    expect(store.status(BOB).bindings).toHaveLength(1);
    expect(store.resolve(key(IDENTITY))).toBeNull();
    bindingError(() => store.unbind(ALICE, first), 404, "BINDING_NOT_FOUND");
  });

  test("the last identity of a dingtalk-origin account cannot be removed (409 last_identity); an extra one can", () => {
    const { db, store } = fixture();
    const only = store.bindAutoProvisioned(DT, IDENTITY, NOW);
    const error = bindingError(() => store.unbind(DT, only.bindingId), 409, "last_identity");
    expect(error.message).toBe("钉钉自动创建的帐号不能解除最后一个钉钉身份；如需停用请联系管理员。");
    expect(store.resolve(key(IDENTITY))?.userId).toBe(DT);
    const second = insert(db, DT, { ...IDENTITY, clientId: "app-two" }, "auto");
    store.unbind(DT, second);
    expect(store.status(DT).bindings.map(b => b.bindingId)).toEqual([only.bindingId]);
    bindingError(() => store.unbind(DT, only.bindingId), 409, "last_identity");
  });

  test("a failed delete rolls back", () => {
    const { db, store } = fixture();
    const id = insert(db, ALICE, IDENTITY);
    db.exec("CREATE TRIGGER no_delete BEFORE DELETE ON account_dingtalk_bindings BEGIN SELECT RAISE(ABORT,'synthetic failure'); END");
    const error = bindingError(() => store.unbind(ALICE, id), 500, "BINDING_OPERATION_FAILED");
    expect(JSON.stringify([error.message, error.code])).not.toMatch(/synthetic|SELECT|alice/);
    expect(store.status(ALICE).bindings).toHaveLength(1);
  });
});

describe("R2 bindAutoProvisioned / ownerOfStaff", () => {
  test("writes an auto binding for a staff identity, resolvable and unique", () => {
    const { store } = fixture();
    const binding = store.bindAutoProvisioned(ALICE, IDENTITY, NOW);
    expect(binding).toMatchObject({ identity: IDENTITY, createdAt: NOW, kind: "auto" });
    expect(store.resolve(IDENTITY)?.userId).toBe(ALICE);
    expect(store.status(ALICE).bindings).toMatchObject([{ kind: "auto" }]);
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

describe("registry migration 72 -> 73", () => {
  test("adds kind: dingtalk-origin rows become auto, every older row stays legacy; the challenge table is dropped", async () => {
    const { Registry } = await import("../src/storage/registry.ts");
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "voxloom-r5-"));
    try {
      const path = join(dir, "registry.sqlite");
      Registry.open(path).close();
      const db = new Database(path);
      db.exec("PRAGMA foreign_keys=ON");
      db.exec("ALTER TABLE account_dingtalk_bindings RENAME TO bindings_new");
      db.exec(`CREATE TABLE account_dingtalk_bindings (
        binding_id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
        client_id TEXT NOT NULL, corp_id TEXT NOT NULL, subject_kind TEXT NOT NULL, subject_id TEXT NOT NULL,
        display_name TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE (client_id,corp_id,subject_kind,subject_id))`);
      db.exec("DROP TABLE bindings_new");
      db.exec("CREATE TABLE account_dingtalk_binding_challenges(x)");
      for (const [id, name, origin] of [[ALICE, "alice", "console"], [DT, "dt-auto", "dingtalk"]] as const) {
        db.query("INSERT INTO app_users(user_id,username,display_name,password_hash,created_at,origin) VALUES(?,?,?,?,?,?)")
          .run(id, name, name, origin === "dingtalk" ? null : "h", NOW, origin);
      }
      db.query("INSERT INTO account_dingtalk_bindings VALUES('b1',?,'a','c','staff','s1','n',?)").run(ALICE, NOW);
      db.query("INSERT INTO account_dingtalk_bindings VALUES('b2',?,'a','c','staff','s2','n',?)").run(DT, NOW);
      db.exec("UPDATE schema_meta SET version=72");
      db.close();
      const reopened = Registry.open(path);
      const check = new Database(path, { readonly: true });
      expect(check.query("SELECT binding_id,kind FROM account_dingtalk_bindings ORDER BY binding_id").all()).toEqual([
        { binding_id: "b1", kind: "legacy" }, { binding_id: "b2", kind: "auto" },
      ]);
      expect(check.query("SELECT name FROM sqlite_master WHERE name='account_dingtalk_binding_challenges'").all()).toEqual([]);
      check.close(); reopened.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

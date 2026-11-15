import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACCOUNT_SCHEMA, AccountStore } from "../src/accounts/store.ts";
import { REGISTRY_SCHEMA_VERSION, Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close(); });

function fixture() {
  const db = new Database(":memory:");
  cleanups.push(() => db.close());
  db.exec("PRAGMA foreign_keys=ON");
  db.exec(ACCOUNT_SCHEMA);
  return { db, accounts: new AccountStore(db) };
}

function insertUser(db: Database, id = "owner") {
  db.query("INSERT INTO app_users(user_id,username,display_name,password_hash,enabled,created_at) VALUES(?,?,?,?,1,0)")
    .run(id, id, id, "fixture-password-hash");
}

test("account authorization version tracks user creation, deletion and enabled transitions", () => {
  const { db, accounts } = fixture();
  expect(accounts.authorizationVersion()).toBe(0);
  insertUser(db);
  expect(accounts.authorizationVersion()).toBe(1);
  accounts.setUserEnabled("owner", true);
  db.query("UPDATE app_users SET display_name='New name' WHERE user_id='owner'").run();
  expect(accounts.authorizationVersion()).toBe(1);
  accounts.setUserEnabled("owner", false);
  expect(accounts.authorizationVersion()).toBe(2);
  accounts.setUserEnabled("owner", true);
  expect(accounts.authorizationVersion()).toBe(3);
  db.query("DELETE FROM app_users WHERE user_id='owner'").run();
  expect(accounts.authorizationVersion()).toBe(4);
});

test("membership removal and restoration advance authorization even when final grants match", () => {
  const { db, accounts } = fixture();
  insertUser(db);
  const group = accounts.createGroup({ name: "Readers" });
  const initial = accounts.authorizationVersion();
  accounts.setGroupMembers(group.groupId, ["owner"]);
  expect(accounts.authorizationVersion()).toBe(initial + 1);
  accounts.setGroupMembers(group.groupId, []);
  accounts.setGroupMembers(group.groupId, ["owner"]);
  expect(accounts.authorizationVersion()).toBe(initial + 3);
  db.query("UPDATE account_group_members SET added_at=added_at+1 WHERE group_id=?").run(group.groupId);
  expect(accounts.authorizationVersion()).toBe(initial + 4);
});

test("Agent-use grant removal and restoration advance authorization", () => {
  const { accounts } = fixture();
  const group = accounts.createGroup({ name: "Readers" });
  const grant = { ownerAccountId: "owner", agentId: "research" };
  accounts.setGroupAgents(group.groupId, [grant]);
  expect(accounts.authorizationVersion()).toBe(1);
  accounts.setGroupAgents(group.groupId, []);
  accounts.setGroupAgents(group.groupId, [grant]);
  expect(accounts.authorizationVersion()).toBe(3);
});

test("SQL grant updates and cascade deletions also advance authorization", () => {
  const { db, accounts } = fixture();
  insertUser(db);
  const group = accounts.createGroup({ name: "Readers" });
  accounts.setGroupMembers(group.groupId, ["owner"]);
  accounts.setGroupAgents(group.groupId, [{ ownerAccountId: "owner", agentId: "research" }]);
  const initial = accounts.authorizationVersion();
  db.query("UPDATE account_group_agents SET agent_id='other' WHERE group_id=?").run(group.groupId);
  expect(accounts.authorizationVersion()).toBe(initial + 1);
  accounts.deleteGroup(group.groupId);
  expect(accounts.authorizationVersion()).toBe(initial + 3);
});

test("rolled-back authorization writes leave the persisted version unchanged", () => {
  const { db, accounts } = fixture();
  insertUser(db);
  const initial = accounts.authorizationVersion();
  expect(() => db.transaction(() => {
    accounts.setUserEnabled("owner", false);
    expect(accounts.authorizationVersion()).toBe(initial + 1);
    throw new Error("rollback fixture");
  })()).toThrow("rollback fixture");
  expect(accounts.authorizationVersion()).toBe(initial);
  expect(accounts.getUser("owner")?.enabled).toBe(true);
  db.exec(ACCOUNT_SCHEMA);
  expect(accounts.authorizationVersion()).toBe(initial);
});

test("unrelated Agent, session and token writes do not advance authorization", async () => {
  const root = mkdtempSync(join(tmpdir(), "account-authorization-version-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const registry = Registry.open(join(root, "registry.sqlite"));
  cleanups.push(() => registry.close());
  const accounts = registry.accounts();
  const session = await accounts.register({ username: "owner", password: "a-secure-password" });
  const initial = accounts.authorizationVersion();
  registry.createAgent({ displayName: "Unrelated", modelId: "local:model" });
  const login = await accounts.login({ username: "owner", password: "a-secure-password" });
  accounts.logout(login.sessionToken);
  const accessToken = accounts.issueAccessToken(session.user.userId, "http://localhost:3000");
  accounts.revokeAccessToken(session.user.userId, accessToken.tokenId);
  expect(accounts.authorizationVersion()).toBe(initial);
});

test("Registry schema 61 upgrades account authority without changing existing users", () => {
  const root = mkdtempSync(join(tmpdir(), "account-authorization-upgrade-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "registry.sqlite");
  const original = Registry.open(path);
  original.close();
  const previous = new Database(path);
  try {
    const triggers = previous.query("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name IN ('app_users','account_group_members','account_group_agents')").all() as { name: string }[];
    for (const trigger of triggers) previous.exec(`DROP TRIGGER "${trigger.name.replaceAll('"', '""')}"`);
    previous.exec("DROP TABLE IF EXISTS account_authorization_version");
    previous.exec("UPDATE schema_meta SET version=61 WHERE singleton=1");
    insertUser(previous);
  } finally { previous.close(); }
  const upgraded = Registry.open(path);
  cleanups.push(() => upgraded.close());
  expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
  // The chain ends at v88: v75 run_policy; v76 text_guards; v77 run_context_manifests; v78 pending_question_bindings; v79 max_parallel_runs; v80 web_access inherit→off repair; v81 account link history; v82 read-only Agents → installation task_mode answer_only; v83 agents.read_only cleared (deprecated); v84 continuous task capability defaults off; v85 knowledge_shares; v86 agent_exports; v87 Agent backup models; v88 outbound resent_after_unknown.
  expect(REGISTRY_SCHEMA_VERSION).toBe(88);
  expect(upgraded.listPluginAudit({})).toEqual([]);
  const accounts = upgraded.accounts();
  expect(accounts.getUser("owner")?.enabled).toBe(true);
  expect(accounts.authorizationVersion()).toBe(0);
  accounts.setUserEnabled("owner", false);
  expect(accounts.authorizationVersion()).toBe(1);
  const readonly = Registry.openReadOnly(path);
  expect(readonly).not.toBeNull();
  try { expect(readonly!.accounts().authorizationVersion()).toBe(1); }
  finally { readonly?.close(); }
});

test.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "invalid"])("invalid persisted account authorization version %s fails closed", revision => {
  const { db, accounts } = fixture();
  db.exec("PRAGMA ignore_check_constraints=ON");
  db.query("UPDATE account_authorization_version SET revision=? WHERE singleton=1").run(revision);
  expect(() => accounts.authorizationVersion()).toThrow();
});

test("a missing account authorization version fails closed", () => {
  const { db, accounts } = fixture();
  db.query("DELETE FROM account_authorization_version").run();
  expect(() => accounts.authorizationVersion()).toThrow();
});

test("exhausted account authorization versions reject mutations instead of wrapping", () => {
  const { db, accounts } = fixture();
  insertUser(db);
  db.query("UPDATE account_authorization_version SET revision=? WHERE singleton=1").run(Number.MAX_SAFE_INTEGER);
  expect(() => accounts.setUserEnabled("owner", false)).toThrow();
  expect(accounts.getUser("owner")?.enabled).toBe(true);
  expect(accounts.authorizationVersion()).toBe(Number.MAX_SAFE_INTEGER);
});

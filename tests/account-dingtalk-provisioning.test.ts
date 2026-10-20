import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { writeSettings } from "../src/config/settings.ts";
import { provisionDingTalkAccount } from "../src/accounts/dingtalk-provisioning.ts";
import { Registry, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const c of cleanups.splice(0).reverse()) c(); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "dt-provision-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const identity = (subjectId: string, over: object = {}) => ({ clientId: "app", corpId: "corpA", subjectKind: "staff" as const, subjectId, displayName: "Ada", ...over });
  return { paths, registry, accounts: registry.accounts(), identity };
}

test("the settings decide: default creates, the hook runs once, disabled refuses without touching the store", () => {
  const f = fixture(); const prepared: string[] = [];
  const first = provisionDingTalkAccount({ paths: f.paths, accounts: f.accounts, identity: f.identity("s1"), afterCreate: id => prepared.push(id) });
  expect(first).toMatchObject({ outcome: "created" });
  expect(prepared).toEqual([(first as { userId: string }).userId]);
  expect(provisionDingTalkAccount({ paths: f.paths, accounts: f.accounts, identity: f.identity("s1"), afterCreate: id => prepared.push(id) })).toMatchObject({ outcome: "existing" });
  expect(prepared).toHaveLength(1);
  writeSettings(f.paths, { dingtalkAutoProvision: { enabled: false } });
  expect(provisionDingTalkAccount({ paths: f.paths, accounts: f.accounts, identity: f.identity("s2") })).toEqual({ refused: "disabled" });
  expect(f.accounts.listUsers()).toHaveLength(1);
});

test("the per-corp cap counts auto-created accounts of that corp only; a failing hook keeps the account", () => {
  const f = fixture();
  writeSettings(f.paths, { dingtalkAutoProvision: { maxAccountsPerCorp: 2 } });
  const run = (id: string, over: object = {}) => provisionDingTalkAccount({ paths: f.paths, accounts: f.accounts, identity: f.identity(id, over), afterCreate: () => { throw new Error("tenant dir"); } });
  expect(run("a")).toMatchObject({ outcome: "created" });
  expect(run("b")).toMatchObject({ outcome: "created" });
  expect(run("c")).toEqual({ refused: "cap" });
  expect(run("c", { corpId: "corpB" })).toMatchObject({ outcome: "created" });
  expect(run("a", { clientId: "app2" })).toMatchObject({ outcome: "linked" });
  expect(f.accounts.listUsers()).toHaveLength(3);
});

test("a v69 registry opens at v70: app_users keeps its password users, sessions and permissions; password-less accounts then work", async () => {
  const { Database } = await import("bun:sqlite");
  const f = fixture();
  const session = await f.accounts.register({ username: "alice", password: "correct horse battery" }, 1_700_000_000_000);
  const file = f.paths.registryDb;
  f.registry.close();
  const raw = new Database(file);
  raw.exec("PRAGMA foreign_keys=OFF"); raw.exec("PRAGMA legacy_alter_table=ON");
  raw.exec(`DROP TRIGGER IF EXISTS account_authorization_user_insert; DROP TRIGGER IF EXISTS account_authorization_user_delete; DROP TRIGGER IF EXISTS account_authorization_user_enabled;
    ALTER TABLE app_users RENAME TO app_users_new;
    CREATE TABLE app_users (user_id TEXT PRIMARY KEY NOT NULL, username TEXT NOT NULL UNIQUE COLLATE NOCASE, display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
    INSERT INTO app_users SELECT user_id,username,display_name,password_hash,enabled,created_at FROM app_users_new;
    DROP TABLE app_users_new; UPDATE schema_meta SET version=69;`);
  raw.close();
  const reopened = Registry.open(file); cleanups.push(() => reopened.close());
  expect(reopened.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION); // v69 -> latest
  const accounts = reopened.accounts();
  expect(accounts.getSession(session.sessionToken, 1_700_000_000_001)?.username).toBe("alice");
  expect(accounts.origin(session.user.userId)).toBe("console");
  expect(accounts.hasPassword(session.user.userId)).toBe(true);
  expect(accounts.channelTaskPermission(session.user.userId)).toBe(true);
  expect((await accounts.login({ username: "alice", password: "correct horse battery" }, 1_700_000_000_002)).user.userId).toBe(session.user.userId);
  expect(accounts.registerFromDingTalk({ clientId: "app", corpId: "c", subjectKind: "staff", subjectId: "s", displayName: "x" }, 1).outcome).toBe("created");
  // the authorization fence still moves for user inserts (triggers were recreated)
  const before = accounts.authorizationVersion();
  accounts.registerFromDingTalk({ clientId: "app", corpId: "c", subjectKind: "staff", subjectId: "t", displayName: "y" }, 2);
  expect(accounts.authorizationVersion()).toBeGreaterThan(before);
});

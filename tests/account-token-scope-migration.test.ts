// The inbound MCP work widens account_access_tokens.scope. SQLite cannot edit a CHECK in place, so the
// migration rebuilds the table. This covers the upgrade path that an existing deployment will actually run.
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { upgradeAccountAccessTokensTable } from "../src/accounts/store.ts";

const DIGEST = "a".repeat(64);

function oldDatabase(): Database {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE app_users(user_id TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE account_access_tokens (
      token_id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL REFERENCES app_users(user_id) ON DELETE CASCADE,
      token_digest TEXT NOT NULL UNIQUE,
      audience TEXT NOT NULL,
      scope TEXT NOT NULL CHECK (scope IN ('chat','a2a')),
      agents_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(agents_json)),
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0,1))
    );
    CREATE INDEX account_access_tokens_user ON account_access_tokens(user_id);
    INSERT INTO app_users(user_id) VALUES('user-1');
    INSERT INTO account_access_tokens(token_id,user_id,token_digest,audience,scope,agents_json,created_at,expires_at,revoked)
      VALUES('token-old','user-1','${DIGEST}','https://vox.example.com','chat','[]',1,2,0);`);
  return db;
}

test("the scope migration keeps existing tokens, admits mcp and is idempotent", () => {
  const db = oldDatabase();
  try {
    expect(upgradeAccountAccessTokensTable(db)).toBe(true);
    expect(db.query("SELECT token_id,scope,audience FROM account_access_tokens").all())
      .toEqual([{ token_id: "token-old", scope: "chat", audience: "https://vox.example.com" }]);
    expect(() => db.query(`INSERT INTO account_access_tokens(token_id,user_id,token_digest,audience,scope,agents_json,created_at,expires_at,revoked)
      VALUES('token-mcp','user-1','${"b".repeat(64)}','https://vox.example.com','mcp','[]',1,2,0)`).run()).not.toThrow();
    expect(upgradeAccountAccessTokensTable(db)).toBe(false);
    expect((db.query("SELECT COUNT(*) AS count FROM account_access_tokens").get() as { count: number }).count).toBe(2);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally { db.close(); }
});

test("a database without the legacy table is left alone", () => {
  const db = new Database(":memory:");
  try {
    expect(upgradeAccountAccessTokensTable(db)).toBe(false);
  } finally { db.close(); }
});

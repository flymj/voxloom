import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectChannelSender } from "../src/accounts/channel-sender-context.ts";
import type { AccountStore } from "../src/accounts/store.ts";
import type { SubmitIntakeInput } from "../src/accounts/personal-tools/channel-ledger.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const sender = { clientId: "app", corpId: "corp", subjectKind: "staff" as const, subjectId: "person", displayName: "Person" };
const input: SubmitIntakeInput = { provider: "dingtalk", hostAccountId: "host", connectionId: "conn", installationId: "installation", conversationId: "conversation", conversationKind: "direct", messageId: "message", sender, agentOwnerId: "host", agentId: "agent", agentRevision: 1, text: "review" };
const settings = { channelTaskAccess: "allowlist" as const, channelTaskUsers: [USER] };
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function accounts(bound = true) {
  const seen: unknown[] = [];
  const store = { getUser: () => ({ userId: USER, enabled: bound }), dingtalkBindings: () => ({ resolve: (identity: unknown) => { seen.push(identity); return bound ? { userId: USER, enabled: true } : null; } }) } as unknown as Pick<AccountStore, "getUser" | "dingtalkBindings">;
  return { store, seen };
}
test("identity lookup uses the complete receiving application and sender scope", () => {
  const f = accounts();
  expect(inspectChannelSender(input, f.store, settings)).toEqual({ bound: true, personalExecution: true });
  expect(f.seen).toEqual([{ clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "person" }]);
});
test("unbound and bound-without-task-permission remain distinct", () => {
  expect(inspectChannelSender(input, accounts(false).store, settings)).toEqual({ bound: false, personalExecution: false });
  expect(inspectChannelSender(input, accounts().store, { ...settings, channelTaskUsers: [] })).toEqual({ bound: true, personalExecution: false });
});
test("only the initiator's installed provider readiness is discovered, never credentials or another account", () => {
  const root = mkdtempSync(join(tmpdir(), "vox-sender-context-")); roots.push(root); mkdirSync(join(root, "control"));
  const db = new Database(join(root, "control", "personal-tools.sqlite"));
  db.exec("CREATE TABLE personal_accounts (user_id TEXT,provider TEXT,state TEXT,capabilities_json TEXT,identity_json TEXT); CREATE TABLE personal_plugin_installations (user_id TEXT,plugin_id TEXT,installed INTEGER)");
  const add = (user: string, provider: string, installed: number) => {
    db.query("INSERT INTO personal_accounts VALUES(?,?,?, ?,?)").run(user, provider, "connected", '[{"id":"acode","ready":true},{"id":"a1","ready":false}]', '{"secret":"NEVER_DISCLOSE"}');
    db.query("INSERT INTO personal_plugin_installations VALUES(?,?,?)").run(user, provider, installed);
  };
  add(USER, "a1", 1); add(USER, "github", 0); add("another-user", "dws", 1); db.close();
  const result = inspectChannelSender(input, accounts().store, settings, root);
  expect(result.services).toEqual([{ provider: "a1", connection: "connected", capabilities: ["acode"] }]);
  expect(JSON.stringify(result)).not.toContain(USER);
  expect(JSON.stringify(result)).not.toContain("NEVER_DISCLOSE");
});

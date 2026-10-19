import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectChannelSender, senderCanRunAsSelf } from "../src/accounts/channel-sender-context.ts";
import type { AccountStore } from "../src/accounts/store.ts";
import type { SubmitIntakeInput } from "../src/accounts/personal-tools/channel-ledger.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const sender = { clientId: "app", corpId: "corp", subjectKind: "staff" as const, subjectId: "person", displayName: "Person" };
const input: SubmitIntakeInput = { provider: "dingtalk", hostAccountId: "host", connectionId: "conn", installationId: "installation", conversationId: "conversation", conversationKind: "direct", messageId: "message", sender, agentOwnerId: "host", agentId: "agent", agentRevision: 1, text: "review" };
const settings = {};
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function accounts(bound = true, permission: boolean | null = null) {
  const seen: unknown[] = [];
  const store = { channelTaskPermission: () => permission, getUser: () => ({ userId: USER, enabled: bound }), dingtalkBindings: () => ({ resolve: (identity: unknown) => { seen.push(identity); return bound ? { userId: USER, enabled: true } : null; } }) } as unknown as Pick<AccountStore, "getUser" | "dingtalkBindings" | "channelTaskPermission">;
  return { store, seen };
}
test("identity lookup uses the complete receiving application and sender scope", () => {
  const f = accounts();
  expect(inspectChannelSender(input, f.store, settings)).toEqual({ bound: true, accountId: USER, personalExecution: true, selfRoute: "sender_registered" });
  expect(f.seen).toEqual([{ clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "person" }]);
});
test("unbound and bound-without-task-permission remain distinct; no row means enabled, a disabled row means no personal execution", () => {
  expect(inspectChannelSender(input, accounts(false).store, settings)).toEqual({ bound: false, personalExecution: false, selfRoute: "provision_disabled" });
  expect(inspectChannelSender(input, accounts(true, null).store, settings)).toEqual({ bound: true, accountId: USER, personalExecution: true, selfRoute: "sender_registered" });
  expect(inspectChannelSender(input, accounts(true, true).store, settings)).toEqual({ bound: true, accountId: USER, personalExecution: true, selfRoute: "sender_registered" });
  expect(inspectChannelSender(input, accounts(true, false).store, settings)).toEqual({ bound: true, accountId: USER, personalExecution: false, selfRoute: "sender_registered" });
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
  expect(JSON.stringify(result.services)).not.toContain(USER);
  expect(Object.entries(result).filter(([key, value]) => key !== "accountId" && JSON.stringify(value).includes(USER))).toEqual([]);
  expect(JSON.stringify(result)).not.toContain("NEVER_DISCLOSE");
});

// R6-2: the one rule behind "this message runs as the sender".
const unbound = (provisioning: { enabled: boolean; maxAccountsPerCorp: number | null }, extra: { count?: number; owner?: { enabled: boolean } | null } = {}) => ({
  getUser: () => null,
  dingtalkBindings: () => ({ resolve: () => null, ownerOfStaff: () => extra.owner === undefined || extra.owner === null ? null : { user: { userId: USER, enabled: extra.owner.enabled }, sameClient: false } }),
  countDingTalkAccounts: () => extra.count ?? 0,
} as unknown as Pick<AccountStore, "getUser" | "dingtalkBindings" | "countDingTalkAccounts">);
test("senderCanRunAsSelf: bound, provisionable staff, and everyone else", () => {
  const on = { enabled: true, maxAccountsPerCorp: null as number | null };
  expect(senderCanRunAsSelf({ provider: "dingtalk", sender }, { bound: true })).toEqual({ canRunAsSelf: true, reason: "sender_registered" });
  expect(senderCanRunAsSelf({ provider: "dingtalk", sender }, { bound: false, provisioning: { enabled: true, capReached: false } })).toEqual({ canRunAsSelf: true, reason: "sender_provisionable" });
  expect(senderCanRunAsSelf({ provider: "dingtalk", sender }, { bound: false, provisioning: { enabled: false, capReached: false } })).toEqual({ canRunAsSelf: false, reason: "provision_disabled" });
  expect(senderCanRunAsSelf({ provider: "dingtalk", sender }, { bound: false, provisioning: { enabled: true, capReached: true } })).toEqual({ canRunAsSelf: false, reason: "provision_capped" });
  expect(senderCanRunAsSelf({ provider: "dingtalk", sender: { ...sender, subjectKind: "open" as never } }, { bound: false, provisioning: { enabled: true, capReached: false } })).toEqual({ canRunAsSelf: false, reason: "sender_open" });
  expect(senderCanRunAsSelf({ provider: "dingtalk", sender: { ...sender, corpId: "" } }, { bound: false, provisioning: { enabled: true, capReached: false } })).toEqual({ canRunAsSelf: false, reason: "sender_open" });
  // The host-side inspection applies live settings and the per-corp count.
  expect(inspectChannelSender(input, unbound(on), { ...settings, dingtalkAutoProvision: on }).selfRoute).toBe("sender_provisionable");
  expect(inspectChannelSender(input, unbound(on), { ...settings, dingtalkAutoProvision: { enabled: false, maxAccountsPerCorp: null } }).selfRoute).toBe("provision_disabled");
  expect(inspectChannelSender(input, unbound(on, { count: 3 }), { ...settings, dingtalkAutoProvision: { enabled: true, maxAccountsPerCorp: 3 } }).selfRoute).toBe("provision_capped");
  // An account that already owns this staff identity on another connection is linked, not created: the cap does not apply.
  expect(inspectChannelSender(input, unbound(on, { count: 3, owner: { enabled: true } }), { ...settings, dingtalkAutoProvision: { enabled: true, maxAccountsPerCorp: 3 } }).selfRoute).toBe("sender_provisionable");
  expect(inspectChannelSender(input, unbound(on, { owner: { enabled: false } }), { ...settings, dingtalkAutoProvision: on }).selfRoute).toBe("provision_disabled");
});

test("R6-3: a group installation that shares an account's plugins does not change who a sender is; the sender is always probed as themselves", () => {
  const group = { ...input, conversationKind: "group" as const };
  const f = accounts();
  // The retired capability-source field is not read any more: a stray one cannot turn the probe into the sharer's identity.
  const stray = { ...group, capabilitySource: { accountId: "99999999-9999-4999-8999-999999999999", pluginIds: ["a1"], bindingEpoch: 1 } } as unknown as SubmitIntakeInput;
  expect(inspectChannelSender(stray, f.store, settings)).toEqual(inspectChannelSender(group, accounts().store, settings));
  expect(f.seen).toEqual([{ clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "person" }]);
  expect(inspectChannelSender(stray, accounts(false).store, settings)).toEqual({ bound: false, personalExecution: false, selfRoute: "provision_disabled" });
});

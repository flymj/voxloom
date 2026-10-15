import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runCli } from "../src/cli.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const stop of cleanups.splice(0).reverse()) await stop(); });

async function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-grant-cli-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const accounts = registry.accounts();
  const session = await accounts.register({ invitationCode: accounts.createInvitation({ maxUses: 1 }).code, username: "xiaowang", password: "Account-password-123" });
  const agent = registry.createAgent({ displayName: "Helper", instructions: "x", modelId: "fixture:model", capabilityPacks: ["assistant"] });
  registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  const install = (conversationId: string, kind: "group" | "direct") => {
    registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId, conversationKind: kind, displayName: conversationId, seenAt: 1 });
    return registry.bindGroup("c1", conversationId, agent.agentId, null);
  };
  const group = install("g1", "group");
  const direct = install("d1", "direct");
  const cli = (...args: string[]) => runCli(["--data-dir", paths.root, ...args]);
  return { cli, group, direct, account: session.user.userId };
}

const ITEMS = JSON.stringify([{ kind: "skill", name: "weekly-report" }]);

test("create without --ack prints the preview to stderr and exits 2; with --ack it writes", async () => {
  const f = await setup();
  const args = ["grant", "create", "--family", "skill", "--principal", `account:${f.account}`, "--audience", `installation:${f.group.installationId}`, "--items", ITEMS];
  const refused = await f.cli(...args);
  expect(refused.code).toBe(2);
  expect(refused.stdout).toBe("");
  expect(refused.stderr).toContain("--ack");
  expect(refused.stderr).toContain("Skill");
  const refusedJson = await f.cli(...args, "--json");
  expect(refusedJson.code).toBe(2);
  expect(JSON.parse(refusedJson.stdout)).toMatchObject({ code: "confirmation_required", details: { changes: expect.any(Array) } });
  expect(JSON.parse((await f.cli("grant", "list", "--json")).stdout).grants).toEqual([]);

  const created = await f.cli(...args, "--ack", "--json");
  expect(created.code).toBe(0);
  const grant = JSON.parse(created.stdout).grant;
  expect(grant).toMatchObject({ family: "skill", status: "active", revision: 1, principal: { kind: "account", accountId: f.account },
    audience: { kind: "installation_members", ref: f.group.installationId, bindingEpoch: f.group.bindingEpoch } });
});

test("list, show, update, suspend, resume and revoke with --json and exit codes", async () => {
  const f = await setup();
  const created = await f.cli("grant", "create", "--family", "skill", "--principal", "platform", "--audience", `installation:${f.group.installationId}`, "--items", ITEMS, "--ack", "--json");
  const id = JSON.parse(created.stdout).grant.grantId as string;

  const text = await f.cli("grant", "list");
  expect(text.code).toBe(0);
  expect(text.stdout).toContain(id);
  expect(text.stdout).toContain("weekly-report");
  const filtered = JSON.parse((await f.cli("grant", "list", "--family", "skill", "--principal", "platform", "--audience", `installation:${f.group.installationId}`, "--json")).stdout);
  expect(filtered.grants.map((g: any) => g.grantId)).toEqual([id]);
  expect(JSON.parse((await f.cli("grant", "list", "--principal", `account:${f.account}`, "--json")).stdout).grants).toEqual([]);
  const shown = JSON.parse((await f.cli("grant", "show", "--id", id, "--json")).stdout);
  expect(shown.grant.grantId).toBe(id);
  expect(shown.audit.map((a: any) => a.action)).toEqual(["created"]);

  const wider = JSON.stringify([{ kind: "skill", name: "weekly-report" }, { kind: "skill", name: "standup" }]);
  const needsAck = await f.cli("grant", "update", "--id", id, "--items", wider, "--expected-revision", "1");
  expect(needsAck.code).toBe(2);
  expect(needsAck.stderr).toContain("--ack");
  const updated = await f.cli("grant", "update", "--id", id, "--items", wider, "--expected-revision", "1", "--ack", "--json");
  expect(JSON.parse(updated.stdout).grant).toMatchObject({ revision: 2 });
  const noChange = await f.cli("grant", "update", "--id", id, "--expected-revision", "2");
  expect(noChange.code).toBe(2);

  const stale = await f.cli("grant", "suspend", "--id", id, "--expected-revision", "1");
  expect(stale.code).toBe(2);
  expect(stale.stderr).toContain("grant_revision_conflict");
  expect(stale.stderr).toContain("current revision 2");
  expect(JSON.parse((await f.cli("grant", "suspend", "--id", id, "--expected-revision", "2", "--json")).stdout).grant.status).toBe("suspended");
  expect(JSON.parse((await f.cli("grant", "resume", "--id", id, "--expected-revision", "3", "--json")).stdout).grant.status).toBe("active");
  expect(JSON.parse((await f.cli("grant", "revoke", "--id", id, "--expected-revision", "4", "--json")).stdout).grant.status).toBe("revoked");
  expect((await f.cli("grant", "show", "--id", "nope")).code).toBe(2);
  expect((await f.cli("grant", "bogus")).code).toBe(2);
});

test("mcp and plugin families, direct conversations and unknown principals are refused", async () => {
  const f = await setup();
  const base = ["grant", "create", "--principal", `account:${f.account}`, "--ack"];
  const mcp = await f.cli(...base, "--family", "mcp", "--audience", `installation:${f.group.installationId}`, "--items", JSON.stringify([{ kind: "mcp_tool", serverId: "crm", tool: "lookup", access: "read" }]));
  expect(mcp.code).toBe(2);
  expect(mcp.stderr).toContain("grant_family_not_enforced");
  const plugin = await f.cli(...base, "--family", "plugin", "--audience", `installation:${f.group.installationId}`, "--items", JSON.stringify([{ kind: "plugin", pluginId: "dws" }]));
  expect(plugin.stderr).toContain("grant_family_not_enforced");
  const direct = await f.cli(...base, "--family", "skill", "--audience", `installation:${f.direct.installationId}`, "--items", ITEMS);
  expect(direct.code).toBe(2);
  expect(direct.stderr).toContain("grant_audience_invalid");
  const ghost = await f.cli("grant", "create", "--family", "skill", "--principal", "account:nobody", "--audience", `installation:${f.group.installationId}`, "--items", ITEMS, "--ack");
  expect(ghost.stderr).toContain("grant_principal_invalid");
  const badJson = await f.cli("grant", "create", "--family", "skill", "--principal", "platform", "--audience", `installation:${f.group.installationId}`, "--items", "{", "--ack");
  expect(badJson.stderr).toContain("--items must be valid JSON");
  expect(JSON.parse((await f.cli("grant", "list", "--json")).stdout).grants).toEqual([]);
});

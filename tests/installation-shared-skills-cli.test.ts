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
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-shared-skills-cli-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const accounts = registry.accounts();
  const session = await accounts.register({ invitationCode: accounts.createInvitation({ maxUses: 1 }).code, username: "xiaowang", password: "Account-password-123" });
  const agent = registry.createAgent({ displayName: "Helper", instructions: "x", modelId: "fixture:model", capabilityPacks: ["assistant"] });
  registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g1", conversationKind: "group", displayName: "g1", seenAt: 1 });
  const group = registry.bindGroup("c1", "g1", agent.agentId, null);
  const cli = (...args: string[]) => runCli(["--data-dir", paths.root, ...args]);
  const shared = (...args: string[]) => cli("installation", "shared-skills", "--installation", group.installationId, "--source", session.user.userId, ...args);
  const grants = async () => JSON.parse((await cli("grant", "list", "--family", "skill", "--json")).stdout).grants as any[];
  return { shared, grants, cli, group, account: session.user.userId };
}

test("shared-skills needs --ack for a new grant, then creates it; --all and --skills replace the items on the same grant", async () => {
  const f = await setup();
  const refused = await f.shared("--skills", "alpha,beta");
  expect(refused.code).toBe(2);
  expect(refused.stderr).toContain("--ack");
  expect(await f.grants()).toEqual([]);

  const created = await f.shared("--skills", "alpha, beta,alpha", "--ack", "--json");
  expect(created.code).toBe(0);
  const first = JSON.parse(created.stdout).grant;
  expect(first).toMatchObject({ family: "skill", status: "active", principal: { kind: "account", accountId: f.account },
    audience: { kind: "installation_members", ref: f.group.installationId } });
  expect(first.items).toEqual([{ kind: "skill", name: "alpha" }, { kind: "skill", name: "beta" }]);

  const narrowed = JSON.parse((await f.shared("--skills", "alpha", "--json")).stdout).grant;
  expect(narrowed.grantId).toBe(first.grantId);
  expect(narrowed.items).toEqual([{ kind: "skill", name: "alpha" }]);

  const widened = await f.shared("--all");
  expect(widened.code).toBe(2);
  const all = JSON.parse((await f.shared("--all", "--ack", "--json")).stdout).grant;
  expect(all.grantId).toBe(first.grantId);
  expect(all.items).toEqual([{ kind: "skill_library", all: true }]);
  expect(await f.grants()).toHaveLength(1);
});

test("--clear revokes the grant and is a no-op when there is none; option errors", async () => {
  const f = await setup();
  expect(JSON.parse((await f.shared("--clear", "--json")).stdout)).toEqual({ cleared: false });
  await f.shared("--all", "--ack");
  const cleared = JSON.parse((await f.shared("--clear", "--json")).stdout);
  expect(cleared).toMatchObject({ cleared: true, grant: { status: "revoked" } });
  // A new grant can be made after a revoke.
  expect((await f.shared("--skills", "alpha", "--ack")).code).toBe(0);

  for (const bad of [[], ["--all", "--clear"], ["--skills", "a", "--all"]]) {
    const result = await f.shared(...bad);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("exactly one");
  }
  const unknown = await f.cli("installation", "shared-skills", "--installation", "missing", "--source", f.account, "--all", "--ack");
  expect(unknown.code).toBe(2);
});

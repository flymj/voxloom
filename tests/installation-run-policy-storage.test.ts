import { mkdirSync, writeFileSync } from "node:fs";
import { SkillLibrary } from "../src/skills/skill-library.ts";
import { GrantStore } from "../src/grants/store.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AdminService, type GroupSharingPort } from "../src/admin/admin-service.ts";
import { runCli } from "../src/cli.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function setup(groupSharing?: GroupSharingPort) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-web-access-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  cleanups.push(() => { workspaces.close(); registry.close(); });
  const admin = new AdminService({ registry, workspaces, paths, credentials: CredentialStore.open(paths.credentialsFile), ...(groupSharing === undefined ? {} : { groupSharing }) });
  const agent = admin.createAgent({ displayName: "Worker", modelId: "fixture:model" });
  registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  for (const id of ["g1", "g2"]) registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: id, conversationKind: "group", displayName: id, seenAt: 1 });
  return { root, paths, registry, admin, agent, g1: registry.bindGroup("c1", "g1", agent.agentId, null), g2: registry.bindGroup("c1", "g2", agent.agentId, null) };
}


test("two groups sharing one Agent persist independent prompts and skill selections", () => {
  const f = setup();
  expect(f.g1.runPolicy).toEqual({ extraPrompt: "", skillMode: "inherit", skills: [] });
  const wanted = { extraPrompt: "仅核对 CI，不做额外调研", skillMode: "selected" as const, skills: ["ci-check"] };
  const saved = f.admin.setInstallationRunPolicy(f.g1.installationId, wanted, f.g1.revision);
  expect(saved.runPolicy).toEqual(wanted);
  expect(f.registry.getInstallation(f.g2.installationId)?.runPolicy).toEqual(f.g2.runPolicy);
  expect(f.admin.agent(f.agent.agentId)).toEqual(f.agent);
  expect(() => f.admin.setInstallationRunPolicy(f.g1.installationId, { ...wanted, extraPrompt: "stale" }, f.g1.revision)).toThrow();
  const reopened = Registry.open(f.paths.registryDb);
  try { expect(reopened.getInstallation(saved.installationId)?.runPolicy).toEqual(wanted); }
  finally { reopened.close(); }
});

test("schema 74 upgrades existing bindings to inherited policy without changing web access", () => {
  const f = setup(); f.registry.close();
  const db = new Database(f.paths.registryDb);
  db.exec("ALTER TABLE installations DROP COLUMN run_policy_json");
  db.exec("UPDATE schema_meta SET version=74"); db.close();
  const migrated = Registry.open(f.paths.registryDb);
  try {
    expect(migrated.getInstallation(f.g1.installationId)?.runPolicy).toEqual({ extraPrompt: "", skillMode: "inherit", skills: [] });
    expect(migrated.getInstallation(f.g1.installationId)?.webAccess).toBe("inherit");
  } finally { migrated.close(); }
});


test("skill choices expose only this installation's granted subset, plus its own library", () => {
  const source = "11111111-1111-4111-8111-111111111111"; let active = true;
  const f = setup({ accountEnabled: id => active && id === source, displayName: () => "Source", installedPlugins: async () => [], listCandidates: () => [], mcpServers: () => [] });
  const sources = realpathSync(mkdtempSync(join(tmpdir(), "vox-ingress-sources-"))); cleanups.push(() => removeAccountTestRoot(sources));
  for (const [name, root] of [["own", f.root], ["shared-yes", join(f.root, "users", source)], ["shared-no", join(f.root, "users", source)]]) {
    const dir = join(sources, "src-" + name); mkdirSync(dir!, { recursive: true });
    writeFileSync(join(dir!, "SKILL.md"), `---\nname: ${name}\ndescription: fixture\n---\nbody\n`);
    SkillLibrary.open(root!).install({ kind: "path", path: dir! }, { actor: "t" });
  }
  const grants = GrantStore.open(f.root); cleanups.push(() => grants.close());
  grants.create({ kind: "operator" }, { family: "skill", principal: { kind: "account", accountId: source }, audience: { kind: "installation_members", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, ref: f.g1.installationId, bindingEpoch: f.g1.bindingEpoch }, items: [{ kind: "skill", name: "shared-yes" }] }, { acknowledged: ["grant:skill"] });
  expect(f.admin.installationSkillChoices(f.g1.installationId).skills.map(s => s.name)).toEqual(["own", "shared-yes"]);
  expect(f.admin.installationSkillChoices(f.g2.installationId).skills.map(s => s.name)).toEqual(["own"]);
  active = false;
  expect(f.admin.installationSkillChoices(f.g1.installationId).skills.map(s => s.name)).toEqual(["own"]);
});

test("run-policy HTTP validates body and authentication, and uses installation revision CAS", async () => {
  const f = setup();
  const host = await startAdminConsole({ paths: f.paths, hostname: "127.0.0.1", port: 0, token: "ingress-policy-token-0123456789" }); cleanups.push(() => host.stop());
  const policy = { extraPrompt: "仅本群生效", skillMode: "none", skills: [] };
  const post = (authorized: boolean, body: unknown) => fetch(`${host.origin}/api/admin/v1/installations/${f.g1.installationId}/run-policy`, { method: "POST", headers: { origin: host.origin, "content-type": "application/json", ...(authorized ? { authorization: "Bearer ingress-policy-token-0123456789" } : {}) }, body: JSON.stringify(body) });
  expect((await post(false, { expectedRevision: f.g1.revision, runPolicy: policy })).status).toBe(401);
  expect((await post(true, { expectedRevision: f.g1.revision, runPolicy: { ...policy, skillMode: "all" } })).status).toBe(400);
  const ok = await post(true, { expectedRevision: f.g1.revision, runPolicy: policy }); expect(ok.status).toBe(200);
  expect((await ok.json() as any).runPolicy).toEqual(policy);
  expect((await post(true, { expectedRevision: f.g1.revision, runPolicy: policy })).status).toBe(409);
  expect(f.registry.getInstallation(f.g2.installationId)?.runPolicy?.skillMode).toBe("inherit");
});

import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AdminService } from "../src/admin/admin-service.ts";
import { runCli } from "../src/cli.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-web-access-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  cleanups.push(() => { workspaces.close(); registry.close(); });
  const admin = new AdminService({ registry, workspaces, paths, credentials: CredentialStore.open(paths.credentialsFile) });
  const agent = admin.createAgent({ displayName: "Worker", modelId: "fixture:model" });
  registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  for (const id of ["g1", "g2"]) registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: id, conversationKind: "group", displayName: id, seenAt: 1 });
  return { root, paths, registry, admin, agent, g1: registry.bindGroup("c1", "g1", agent.agentId, null), g2: registry.bindGroup("c1", "g2", agent.agentId, null) };
}

test("a new installation inherits, and the setter stores and audits all three states", () => {
  const f = setup();
  expect(f.g1.webAccess).toBe("inherit");
  const on = f.admin.setInstallationWebAccess(f.g1.installationId, "on", f.g1.revision);
  expect(on.webAccess).toBe("on");
  const off = f.admin.setInstallationWebAccess(f.g1.installationId, "off", on.revision);
  expect(off.webAccess).toBe("off");
  const back = f.admin.setInstallationWebAccess(f.g1.installationId, "inherit", off.revision);
  expect(back.webAccess).toBe("inherit");
  const rows = new Database(f.paths.registryDb, { readonly: true }).query("SELECT detail_json FROM audit WHERE action='installation.web_access' ORDER BY rowid").all() as Array<{ detail_json: string }>;
  expect(rows.map(row => JSON.parse(row.detail_json))).toMatchObject([
    { webAccess: "on", previous: "inherit" }, { webAccess: "off", previous: "on" }, { webAccess: "inherit", previous: "off" },
  ]);
});

test("schema 68 keeps an explicit off: web_access_enabled 1 maps to inherit, 0 to off", () => {
  expect(REGISTRY_SCHEMA_VERSION).toBeGreaterThanOrEqual(68);
  const f = setup();
  const file = f.paths.registryDb;
  f.registry.close();
  const db = new Database(file);
  db.exec("UPDATE installations SET web_access_enabled=1 WHERE conversation_id='g1'");
  db.exec("UPDATE installations SET web_access_enabled=0 WHERE conversation_id='g2'");
  db.exec("ALTER TABLE installations DROP COLUMN web_access");
  db.exec("UPDATE schema_meta SET version=67");
  db.close();
  const upgraded = Registry.open(file);
  try {
    expect(upgraded.getInstallation(f.g1.installationId)!.webAccess).toBe("inherit");
    expect(upgraded.getInstallation(f.g2.installationId)!.webAccess).toBe("off");
    const raw = new Database(file, { readonly: true });
    expect(raw.query("SELECT COUNT(*) AS n FROM pragma_table_info('installations') WHERE name IN ('web_access','web_access_enabled')").get()).toEqual({ n: 2 });
    raw.close();
  } finally { upgraded.close(); }
});

test("schema 79 repairs only provable pre-68 offs that the first 68 step turned into inherit", () => {
  const f = setup();
  f.registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g3", conversationKind: "group", displayName: "g3", seenAt: 1 });
  const g3 = f.registry.bindGroup("c1", "g3", f.agent.agentId, null);
  const file = f.paths.registryDb;
  f.registry.close();
  const db = new Database(file);
  // g1: existed before the 68 code, old flag off, never set since -> repaired. g2: same but explicitly set to inherit later (audit) -> kept.
  // g3: created after the 68 code with the default -> indistinguishable from an old off, kept.
  db.exec("UPDATE installations SET web_access='inherit', web_access_enabled=0, created_at=1 WHERE conversation_id IN ('g1','g2')");
  db.exec("UPDATE installations SET web_access='inherit', web_access_enabled=0 WHERE conversation_id='g3'");
  db.query("INSERT INTO audit(audit_id,action,entity_type,entity_id,detail_json,created_at) VALUES('a1','installation.web_access','installation',?,?,2)")
    .run(f.g2.installationId, JSON.stringify({ webAccess: "inherit", previous: "off", revision: 2 }));
  db.exec("UPDATE schema_meta SET version=78");
  db.close();
  const upgraded = Registry.open(file);
  try {
    expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect(upgraded.getInstallation(f.g1.installationId)!.webAccess).toBe("off");
    expect(upgraded.getInstallation(f.g2.installationId)!.webAccess).toBe("inherit");
    expect(upgraded.getInstallation(g3.installationId)!.webAccess).toBe("inherit");
  } finally { upgraded.close(); }
});

test("the CLI accepts inherit|on|off and keeps --enabled as on|off", async () => {
  const f = setup();
  f.registry.close();
  const base = ["--data-dir", f.root];
  let revision = f.g1.revision;
  for (const [flag, value, expected] of [["--mode", "on", "on"], ["--mode", "inherit", "inherit"], ["--enabled", "false", "off"]] as const) {
    const result = await runCli([...base, "installation", "web-access", "--installation", f.g1.installationId, flag, value, "--expected-revision", String(revision), "--json"]);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.webAccess).toBe(expected);
    revision = parsed.revision;
  }
  const bad = await runCli([...base, "installation", "web-access", "--installation", f.g1.installationId, "--mode", "maybe", "--expected-revision", String(revision)]);
  expect(bad.code).toBe(2);
});

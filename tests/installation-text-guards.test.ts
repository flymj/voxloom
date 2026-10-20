import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdminService } from "../src/admin/admin-service.ts";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { registryContinuitySnapshot } from "../src/deploy/registry-continuity.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { DEFAULT_TEXT_GUARDS } from "../src/domain.ts";
import { Registry, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "vox-text-guards-"));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  cleanups.push(() => { workspaces.close(); registry.close(); });
  const admin = new AdminService({ registry, workspaces, paths, credentials: CredentialStore.open(paths.credentialsFile) });
  const agent = admin.createAgent({ displayName: "Worker", modelId: "fixture:model" });
  registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  const channel = admin.setChannelDefaultAgent({ connectionId: "c1", expectedRevision: registry.getConnection("c1")!.revision, defaultAgentId: agent.agentId });
  admin.setChannelEnabled("c1", true, channel.revision);
  registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g1", conversationKind: "group", displayName: "g1", seenAt: 1 });
  return { root, paths, registry, admin, agent };
}
function bound() {
  const f = fixture();
  return { ...f, installation: f.registry.bindGroup("c1", "g1", f.agent.agentId, null) };
}


test("text guards default to all off, round-trip with audit, and migrate an old registry", () => {
  const f = bound(); const id = f.installation.installationId; const file = f.paths.registryDb;
  expect(f.installation.textGuards).toEqual(DEFAULT_TEXT_GUARDS);
  const guards = { incompleteTurn: true, language: false, fragmentary: true, emptyDeliveryWording: false, conversationCollapse: false };
  const changed = f.registry.setInstallationTextGuards(id, guards, f.installation.revision);
  expect(changed.textGuards).toEqual(guards);
  expect(changed.revision).toBe(f.installation.revision + 1);
  expect(() => f.registry.setInstallationTextGuards(id, guards, f.installation.revision)).toThrow("revision conflict");
  const raw = new Database(file, { readonly: true });
  const audit = raw.query("SELECT detail_json FROM audit WHERE action='installation.text_guards' AND entity_id=?").all(id) as Array<{ detail_json: string }>;
  expect(audit).toHaveLength(1);
  expect(JSON.parse(audit[0]!.detail_json)).toMatchObject({ textGuards: guards });
  raw.close();
  f.registry.close();
  const db = new Database(file);
  db.exec("ALTER TABLE installations DROP COLUMN text_guards; UPDATE schema_meta SET version=74");
  db.close();
  const upgraded = Registry.open(file);
  try {
    expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect(upgraded.getInstallation(id)?.textGuards).toEqual(DEFAULT_TEXT_GUARDS);
  } finally { upgraded.close(); }
  const bad = new Database(file);
  bad.exec("UPDATE installations SET text_guards='not json'");
  bad.close();
  const again = Registry.open(file);
  try { expect(again.getInstallation(id)?.textGuards).toEqual(DEFAULT_TEXT_GUARDS); } finally { again.close(); }
});

test("text guards are writable through the administrator console route with strict input", async () => {
  const f = bound(); const id = f.installation.installationId;
  const host = await startAdminConsole({ paths: f.paths, hostname: "127.0.0.1", port: 0, token: "text-guards-token-0123456789" });
  cleanups.push(() => host.stop());
  const post = (headers: Record<string, string>, body: unknown) => fetch(`${host.origin}/api/admin/v1/installations/${id}/text-guards`, {
    method: "POST", headers: { origin: host.origin, "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  const auth = { authorization: "Bearer text-guards-token-0123456789" };
  expect((await post({}, { textGuards: { language: true }, expectedRevision: f.installation.revision })).status).toBe(401);
  expect((await post(auth, { textGuards: { bogus: true }, expectedRevision: f.installation.revision })).status).toBeGreaterThanOrEqual(400);
  expect(f.registry.getInstallation(id)?.textGuards).toEqual(DEFAULT_TEXT_GUARDS);
  const ok = await post(auth, { textGuards: { language: true }, expectedRevision: f.installation.revision });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({ installationId: id, textGuards: { ...DEFAULT_TEXT_GUARDS, language: true } });
  expect((await post(auth, { textGuards: {}, expectedRevision: f.installation.revision })).status).toBe(409);
});

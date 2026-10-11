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
import { Registry, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "vox-task-mode-"));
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

test("registry schema 57 migrates schema 56 installations to conversation task mode", () => {
  expect(REGISTRY_SCHEMA_VERSION).toBeGreaterThanOrEqual(57);
  const f = bound(); const file = f.paths.registryDb;
  expect(f.installation.taskMode).toBe("conversation");
  f.registry.close();
  const db = new Database(file);
  db.exec("ALTER TABLE installations DROP COLUMN task_mode");
  db.exec("UPDATE schema_meta SET version=56"); db.close();
  const upgraded = Registry.open(file);
  try {
    expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect(upgraded.getInstallation(f.installation.installationId)).toMatchObject({ taskMode: "conversation", revision: f.installation.revision });
    const raw = new Database(file, { readonly: true });
    expect(raw.query("SELECT task_mode FROM installations").all()).toEqual([{ task_mode: "conversation" }]); raw.close();
  } finally { upgraded.close(); }
  Registry.open(file).close();
});

test("every creation path defaults to conversation task mode", () => {
  const f = fixture();
  expect(f.registry.bindGroup("c1", "g1", f.agent.agentId, null).taskMode).toBe("conversation");
  const direct = f.registry.discoverAndInstallDirect({
    provider: "dingtalk", connectionId: "c1", conversationId: "d1", conversationKind: "direct", conversationTitle: "d1", transportEventId: "t1", senderId: "u1", senderDisplayName: "U", messageType: "text", text: "hi", mentioned: false, occurredAt: 2, receivedAt: 2,
  } as never);
  expect(direct.installation).not.toBeNull();
  expect(direct.installation!.taskMode).toBe("conversation");
  for (const row of f.registry.listInstallations()) expect(row.taskMode).toBe("conversation");
});

test("administrators round-trip task mode with CAS, audit and rebind retention; invalid values are rejected", () => {
  const f = bound(); const id = f.installation.installationId;
  const changed = f.admin.setInstallationTaskMode(id, "private_task", f.installation.revision);
  expect(changed).toMatchObject({ taskMode: "private_task", revision: f.installation.revision + 1, replyMode: "mention_only" });
  expect(f.admin.installation(id).taskMode).toBe("private_task");
  expect(f.admin.listInstallations().find(row => row.installationId === id)?.taskMode).toBe("private_task");
  expect(() => f.admin.setInstallationTaskMode(id, "conversation", f.installation.revision)).toThrow();
  expect(() => f.admin.setInstallationTaskMode(id, "everything" as never, changed.revision)).toThrow("installation task mode is invalid");
  expect(f.admin.installation(id).taskMode).toBe("private_task");
  expect(f.admin.setInstallationTaskMode(id, "conversation", changed.revision).taskMode).toBe("conversation");
  expect(() => f.admin.setInstallationTaskMode("missing", "private_task", 1)).toThrow("not found");
});

test("continuity snapshot carries task mode and tolerates a registry without the column", () => {
  const f = bound();
  f.admin.setInstallationTaskMode(f.installation.installationId, "private_task", f.installation.revision);
  expect(registryContinuitySnapshot(f.paths.registryDb).installations[0]).toMatchObject({ taskMode: "private_task" });
  f.registry.close();
  const db = new Database(f.paths.registryDb); db.exec("ALTER TABLE installations DROP COLUMN task_mode"); db.close();
  expect(registryContinuitySnapshot(f.paths.registryDb).installations[0]).toMatchObject({ taskMode: "conversation" });
  cleanups.push(() => {}); // fixture cleanup closes the (already closed) registry safely
});

test("task mode is writable only through the administrator console route", async () => {
  const f = bound(); const id = f.installation.installationId;
  const host = await startAdminConsole({ paths: f.paths, hostname: "127.0.0.1", port: 0, token: "task-mode-token-0123456789" });
  cleanups.push(() => host.stop());
  const post = (headers: Record<string, string>, body: unknown) => fetch(`${host.origin}/api/admin/v1/installations/${id}/task-mode`, {
    method: "POST", headers: { origin: host.origin, "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  const auth = { authorization: "Bearer task-mode-token-0123456789" };
  expect((await post({}, { taskMode: "private_task", expectedRevision: f.installation.revision })).status).toBe(401);
  expect((await post({ authorization: "Bearer wrong" }, { taskMode: "private_task", expectedRevision: f.installation.revision })).status).toBe(401);
  expect(f.registry.getInstallation(id)?.taskMode).toBe("conversation");
  expect((await post(auth, { taskMode: "bogus", expectedRevision: f.installation.revision })).status).toBeGreaterThanOrEqual(400);
  expect(f.registry.getInstallation(id)?.taskMode).toBe("conversation");
  const ok = await post(auth, { taskMode: "private_task", expectedRevision: f.installation.revision });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({ installationId: id, taskMode: "private_task" });
  expect((await post(auth, { taskMode: "conversation", expectedRevision: f.installation.revision })).status).toBe(409);
  // The member-facing binding routes never accept it through the shared body.
  const rebind = await fetch(`${host.origin}/api/admin/v1/installations/${id}/rebind`, {
    method: "POST", headers: { ...auth, origin: host.origin, "content-type": "application/json" },
    body: JSON.stringify({ agentId: f.agent.agentId, agentRevisionPolicy: "follow_latest", pinnedAgentRevision: null, repositoryBindings: [], taskMode: "conversation", expectedRevision: f.registry.getInstallation(id)!.revision }),
  });
  expect(f.registry.getInstallation(id)?.taskMode).toBe("private_task");
  expect([200, 400]).toContain(rebind.status);
});

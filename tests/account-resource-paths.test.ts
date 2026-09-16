import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdminService } from "../src/admin/admin-service.ts";
import { ensureWorkbenchConnection } from "../src/channels/workbench/ensure.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { KnowledgeImportService } from "../src/knowledge/import-service.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const cleanups: Array<() => void> = [];
const previousWorker = process.env.VOXLOOM_ACCOUNT_WORKER;
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
  if (previousWorker === undefined) delete process.env.VOXLOOM_ACCOUNT_WORKER;
  else process.env.VOXLOOM_ACCOUNT_WORKER = previousWorker;
});

function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-account-paths-")));
  const paths = resolvePaths(join(base, "account"), {});
  const foreign = join(base, "other-account");
  const own = join(paths.root, "projects");
  mkdirSync(foreign, { recursive: true });
  mkdirSync(own, { recursive: true });
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  cleanups.push(() => workspaces.close());
  const credentials = CredentialStore.open(paths.credentialsFile);
  const connection = ensureWorkbenchConnection(registry, credentials);
  const agent = registry.createAgent({ displayName: "Own assistant", modelId: "fixture:model" });
  registry.discover({ provider: "workbench", connectionId: connection.connectionId, conversationId: "thread", conversationKind: "direct", displayName: "Thread", seenAt: 1 });
  const installation = registry.bindGroup(connection.connectionId, "thread", agent.agentId, null);
  const admin = new AdminService({ registry, workspaces, credentials, paths });
  return { paths, foreign, own, admin, installation };
}

test("account workspace registration authorizes the directory before storing it", () => {
  const f = fixture();
  process.env.VOXLOOM_ACCOUNT_WORKER = "1";
  expect(() => f.admin.createCodingWorkspace({ displayName: "Foreign", rootPath: f.foreign })).toThrow();
  expect(f.admin.listCodingWorkspaces()).toEqual([]);
  expect(f.admin.createCodingWorkspace({ displayName: "Own", rootPath: f.own }).rootPath).toBe(f.own);
});

test("account release listing cannot inspect a foreign server directory", () => {
  const f = fixture();
  process.env.VOXLOOM_ACCOUNT_WORKER = "1";
  expect(() => f.admin.knowloomKbReleases(f.foreign)).toThrow();
  expect(f.admin.knowloomKbReleases(f.own)).toEqual([]);
});

test("account knowledge import rejects foreign roots before reading a release", () => {
  const f = fixture();
  process.env.VOXLOOM_ACCOUNT_WORKER = "1";
  const imported = spyOn(KnowledgeImportService.prototype, "import").mockImplementation(() => { throw new Error("release importer reached"); });
  try {
    expect(() => f.admin.importStaticKnowledge({ installationId: f.installation.installationId, releaseDir: f.foreign, label: "Foreign" })).toThrow();
    expect(imported).not.toHaveBeenCalled();
    expect(() => f.admin.importStaticKnowledge({ installationId: f.installation.installationId, releaseDir: f.own, label: "Own" })).toThrow("release importer reached");
    expect(imported).toHaveBeenCalledTimes(1);
  } finally { imported.mockRestore(); }
});

test("explicit platform operator keeps existing external-directory administration", () => {
  const f = fixture();
  delete process.env.VOXLOOM_ACCOUNT_WORKER;
  expect(f.admin.createCodingWorkspace({ displayName: "Existing repo", rootPath: f.foreign }).rootPath).toBe(f.foreign);
});

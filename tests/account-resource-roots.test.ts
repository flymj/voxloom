import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertAccountResourcePath, prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { AdminService } from "../src/admin/admin-service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-resource-roots-")));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const layout = prepareAccountTenant(resolvePaths(base), "11111111-1111-4111-8111-111111111111");
  const paths = layout.paths;
  const projects = join(layout.root, "projects");
  const repo = join(projects, "repo");
  const internal = [paths.workspacesDir, paths.runtimeDataDir, paths.runtimePackDir, paths.receiptsDir, paths.resourceWorkspacesDir, paths.aerieDataDir, join(layout.root, "knowloom"), layout.home, layout.temporary];
  for (const path of [repo, ...internal]) mkdirSync(path, { recursive: true });
  symlinkSync(paths.workspacesDir, join(projects, "private-link"));
  symlinkSync(repo, join(layout.home, "repo-link"));
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  const admin = new AdminService({ paths, registry, workspaces, credentials: CredentialStore.open(paths.credentialsFile) });
  cleanup.push(() => { workspaces.close(); registry.close(); });
  writeFileSync(paths.credentialsFile, "{}");
  const previous = process.env.VOXLOOM_ACCOUNT_WORKER;
  process.env.VOXLOOM_ACCOUNT_WORKER = "1";
  cleanup.push(() => { if (previous === undefined) delete process.env.VOXLOOM_ACCOUNT_WORKER; else process.env.VOXLOOM_ACCOUNT_WORKER = previous; });
  return { base, layout, paths, projects, repo, internal, registry, admin };
}

test("account resource roots contain only project data, never service internals or their ancestors", () => {
  const f = fixture();
  expect(assertAccountResourcePath(f.paths, f.repo)).toBe(f.repo);
  expect(assertAccountResourcePath(f.paths, f.projects)).toBe(f.projects);
  expect(assertAccountResourcePath(f.paths, join(f.layout.home, "repo-link"))).toBe(f.repo);
  for (const path of [f.base, f.layout.root, ...f.internal, f.paths.registryDb, f.paths.credentialsFile, join(f.projects, "private-link")]) {
    expect(() => assertAccountResourcePath(f.paths, path)).toThrow("project");
  }
});

test("admin cannot turn private state into coding, automation or imported knowledge roots", () => {
  const f = fixture();
  const node = f.registry.ensureLocalExecutionNode();
  expect(f.admin.createCodingWorkspace({ displayName: "Project", rootPath: f.repo }).rootPath).toBe(f.repo);
  expect(f.admin.createWorkspacePool({ nodeId: node.nodeId, displayName: "Project pool", rootPath: f.projects, labels: [], maxConcurrentLeases: 1 }).rootPath).toBe(f.projects);
  for (const rootPath of [f.layout.root, ...f.internal, join(f.projects, "private-link")]) {
    expect(() => f.admin.createCodingWorkspace({ displayName: "Private", rootPath })).toThrow("project");
    expect(() => f.admin.createWorkspacePool({ nodeId: node.nodeId, displayName: "Private", rootPath, labels: [], maxConcurrentLeases: 1 })).toThrow("project");
    expect(() => f.admin.knowloomKbReleases(rootPath)).toThrow("project");
  }
});

test("legacy internal coding roots cannot be rebound, resumed or re-enabled from admin", () => {
  const f = fixture();
  const unsafe = f.registry.createCodingWorkspace({ displayName: "Old root", rootPath: f.layout.root });
  const agent = f.registry.createAgent({ displayName: "Own coding", modelId: "m", capabilityPacks: ["coding"] });
  const channel = f.registry.createConnection({ provider: "workbench", displayName: "Own", clientId: "own", robotCode: "own", secretRef: "own", secretGeneration: 1 });
  f.registry.discover({ provider: "workbench", connectionId: channel.connectionId, conversationId: "own", conversationKind: "direct", displayName: "Own", seenAt: 1 });
  const installation = f.registry.bindGroup(channel.connectionId, "own", agent.agentId, null, { codingWorkspaceId: unsafe.codingWorkspaceId });
  const paused = f.registry.pauseInstallation(installation.installationId, installation.revision);
  expect(() => f.admin.setInstallationState(paused.installationId, "resume", paused.revision)).toThrow("project");
  expect(() => f.admin.rebindInstallation({ installationId: paused.installationId, agentId: agent.agentId, expectedRevision: paused.revision })).toThrow("project");
  expect(() => f.admin.bindInstallation({ connectionId: channel.connectionId, conversationId: "own", agentId: agent.agentId, agentRevisionPolicy: "follow_latest", pinnedAgentRevision: null, codingWorkspaceId: unsafe.codingWorkspaceId, expectedRevision: paused.revision })).toThrow("project");
  const disabled = f.registry.setCodingWorkspaceEnabled(unsafe.codingWorkspaceId, false, unsafe.revision);
  expect(() => f.admin.setCodingWorkspaceEnabled(unsafe.codingWorkspaceId, true, disabled.revision)).toThrow("project");
  // Removing authority remains possible.
  expect(f.admin.rebindInstallation({ installationId: paused.installationId, agentId: agent.agentId, expectedRevision: paused.revision, codingWorkspaceId: null }).codingWorkspaceId).toBeNull();
});

test("runtime rejects legacy account repository roots before registering a session", async () => {
  const f = fixture();
  const host = await RuntimeHost.start({ paths: f.paths, sessionStore: f.registry });
  try {
    await expect(host.run({ correlationId: "unsafe", sessionScopeId: "unsafe", workspaceId: "workspace",
      instructionRevision: 1, requestedCapabilities: ["read", "write"], repositoryRoot: f.layout.root,
      instructions: [], modelId: "missing", message: "Read private state" })).rejects.toThrow("project");
    expect(f.registry.count("runtime_sessions")).toBe(0);
  } finally { await host.close(); }
});

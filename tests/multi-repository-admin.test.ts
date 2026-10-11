import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdminService } from "../src/admin/admin-service.ts";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { runCli } from "../src/cli.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "vox-multi-admin-"));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  cleanups.push(() => { workspaces.close(); registry.close(); });
  const admin = new AdminService({ registry, workspaces, paths, credentials: CredentialStore.open(paths.credentialsFile) });
  const agent = admin.createAgent({ displayName: "Builder", modelId: "fixture:model", capabilityPacks: ["coding"] });
  registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  for (const conversationId of ["g1", "g2"]) registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId, conversationKind: "group", displayName: conversationId, seenAt: 1 });
  const repos = ["alpha", "bravo"].map(displayName => {
    const rootPath = join(root, "projects", displayName); mkdirSync(rootPath, { recursive: true });
    return registry.createCodingWorkspace({ displayName, rootPath });
  });
  const bindings = repos.map((repo, index) => ({ codingWorkspaceId: repo.codingWorkspaceId,
    accessMode: index === 0 ? "read_only" as const : "controlled_write" as const, isDefault: index === 1 }));
  return { root, paths, registry, admin, agent, repos, bindings };
}

test("CLI binds a repository set and legacy edits preserve all members", async () => {
  const f = fixture();
  const invoke = (args: string[]) => runCli(["--data-dir", f.root, ...args, "--json"]);
  const bound = await invoke(["conversation", "bind", "--connection", "c1", "--conversation", "g1", "--agent", f.agent.agentId, "--repositories", JSON.stringify(f.bindings)]);
  expect(bound.code).toBe(0);
  const installation = JSON.parse(bound.stdout);
  expect(installation.repositoryBindings).toHaveLength(2);
  expect(installation.codingWorkspaceId).toBe(f.repos[1]!.codingWorkspaceId);
  const edited = await invoke(["installation", "rebind", "--installation", installation.installationId, "--agent", f.agent.agentId,
    "--expected-revision", String(installation.revision), "--coding-workspace", installation.codingWorkspaceId]);
  expect(edited.code).toBe(0);
  expect(JSON.parse(edited.stdout).repositoryBindings).toEqual(installation.repositoryBindings);
  const boundAgain = await invoke(["conversation", "bind", "--connection", "c1", "--conversation", "g1", "--agent", f.agent.agentId,
    "--expected-revision", String(JSON.parse(edited.stdout).revision)]);
  expect(boundAgain.code).toBe(0);
  expect(JSON.parse(boundAgain.stdout).repositoryBindings).toEqual(installation.repositoryBindings);
  const invalid = await invoke(["conversation", "bind", "--connection", "c1", "--conversation", "g2", "--agent", f.agent.agentId,
    "--repositories", JSON.stringify(f.bindings), "--coding-workspace", installation.codingWorkspaceId]);
  expect(invalid.code).toBe(2);
  expect(f.registry.findInstallation("dingtalk", "c1", "g2")).toBeNull();
});

test("console binding API authenticates, preserves CAS and rejects conflicting forms", async () => {
  const f = fixture();
  const host = await startAdminConsole({ paths: f.paths, hostname: "127.0.0.1", port: 0, token: "multi-test-token" });
  const request = (route: string, body: unknown) => fetch(host.origin + "/api/admin/v1" + route, {
    method: "POST", headers: { authorization: "Bearer multi-test-token", origin: host.origin, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const body = { connectionId: "c1", conversationId: "g1", agentId: f.agent.agentId, agentRevisionPolicy: "follow_latest", pinnedAgentRevision: null,
    repositoryBindings: f.bindings, expectedRevision: null };
  try {
    expect((await fetch(host.origin + "/api/admin/v1/installations/bind", { method: "POST", body: JSON.stringify(body) })).status).toBe(401);
    const response = await request("/installations/bind", body);
    expect(response.status).toBe(201);
    const installation = await response.json() as { installationId: string; revision: number; repositoryBindings: unknown[] };
    expect(installation.repositoryBindings).toHaveLength(2);
    const rebind = { agentId: f.agent.agentId, agentRevisionPolicy: "follow_latest", pinnedAgentRevision: null, repositoryBindings: f.bindings,
      expectedRevision: installation.revision };
    expect((await request(`/installations/${installation.installationId}/rebind`, rebind)).status).toBe(200);
    expect((await request(`/installations/${installation.installationId}/rebind`, rebind)).status).toBe(409);
    expect((await request("/installations/bind", { ...body, conversationId: "g2", codingWorkspaceId: f.repos[0]!.codingWorkspaceId })).status).toBe(400);
  } finally { await host.stop(); }
});

test("account administration validates secondary repository paths", () => {
  const f = fixture();
  const outside = join(f.root, "private-state"); mkdirSync(outside);
  const foreign = f.registry.createCodingWorkspace({ displayName: "Private", rootPath: outside });
  const existing = f.registry.bindGroup("c1", "g2", f.agent.agentId, null, {
    repositoryBindings: [f.bindings[1]!, { codingWorkspaceId: foreign.codingWorkspaceId, accessMode: "read_only" }],
  });
  const previous = process.env.VOXLOOM_ACCOUNT_WORKER;
  process.env.VOXLOOM_ACCOUNT_WORKER = "1";
  try {
    expect(() => f.admin.bindInstallation({ connectionId: "c1", conversationId: "g1", agentId: f.agent.agentId,
      agentRevisionPolicy: "follow_latest", pinnedAgentRevision: null, expectedRevision: null,
      repositoryBindings: [f.bindings[1]!, { codingWorkspaceId: foreign.codingWorkspaceId, accessMode: "read_only" }],
    })).toThrow("account projects");
    expect(f.registry.findInstallation("dingtalk", "c1", "g1")).toBeNull();
    expect(() => f.admin.bindInstallation({ connectionId: "c1", conversationId: "g2", agentId: f.agent.agentId,
      agentRevisionPolicy: "follow_latest", pinnedAgentRevision: null, expectedRevision: existing.revision,
    })).toThrow("account projects");
    expect(f.registry.getInstallation(existing.installationId)?.revision).toBe(existing.revision);
  } finally {
    if (previous === undefined) delete process.env.VOXLOOM_ACCOUNT_WORKER;
    else process.env.VOXLOOM_ACCOUNT_WORKER = previous;
  }
});

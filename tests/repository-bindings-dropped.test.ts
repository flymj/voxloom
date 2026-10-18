import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { collectPlatformHealth } from "../src/admin/platform-health.ts";
import { logDroppedRepositoryBindings, repositoryBindingsNoticeText, repositoryBindingsNotices } from "../src/admin/repository-bindings-notice.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";

const scratch: string[] = [];
const closers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const path of scratch.splice(0)) removeAccountTestRoot(path);
});

function checkout(root: string, name: string, remote: string | null): string {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  const env = { PATH: process.env.PATH ?? "", GIT_CONFIG_GLOBAL: "/dev/null" };
  expect(spawnSync("git", ["init", "-q", "-b", "main", path], { env }).status).toBe(0);
  if (remote !== null) expect(spawnSync("git", ["remote", "add", "origin", remote], { cwd: path, env }).status).toBe(0);
  return path;
}

/** A registry as an older build left it: an installation with stored repository bindings that nothing reads any more. */
function legacyRegistry() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-bindings-dropped-")));
  scratch.push(root);
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const agent = registry.createAgent({ displayName: "Builder", instructions: "Build things.", modelId: "fixture:model" });
  registry.createConnection({ connectionId: "c1", displayName: "DingTalk", clientId: "app", robotCode: "robot", secretRef: "s", secretGeneration: 1 });
  for (const conversationId of ["g1", "g2", "g3"]) registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId, conversationKind: "group", displayName: conversationId, seenAt: 1 });
  const first = registry.bindGroup("c1", "g1", agent.agentId, null);
  const second = registry.bindGroup("c1", "g2", agent.agentId, null);
  const clean = registry.bindGroup("c1", "g3", agent.agentId, null);
  const app = registry.createCodingWorkspace({ displayName: "app", rootPath: checkout(root, "app", "https://tok:pw@github.com/acme/app.git") });
  const lib = registry.createCodingWorkspace({ displayName: "lib", rootPath: checkout(root, "lib", null) });
  const raw = new Database(paths.registryDb);
  raw.query("INSERT INTO installation_repository_bindings(binding_id,installation_id,coding_workspace_id,ordinal,revision,access_mode,is_default) VALUES('b1',?,?,0,1,'controlled_write',1)").run(first.installationId, app.codingWorkspaceId);
  raw.query("INSERT INTO installation_repository_bindings(binding_id,installation_id,coding_workspace_id,ordinal,revision,access_mode,is_default) VALUES('b2',?,?,1,1,'read_only',0)").run(first.installationId, lib.codingWorkspaceId);
  // The pre-multi-binding scalar column alone also counts.
  raw.query("UPDATE installations SET coding_workspace_id=? WHERE installation_id=?").run(lib.codingWorkspaceId, second.installationId);
  raw.close();
  return { root, paths, registry, agent, first, second, clean, app, lib };
}

test("stored bindings are listed read-only, per installation, and are not part of the installation any more", () => {
  const f = legacyRegistry();
  try {
    const dropped = f.registry.droppedRepositoryBindings();
    expect(dropped.map((item) => item.installationId).sort()).toEqual([f.first.installationId, f.second.installationId].sort());
    expect(dropped.find((item) => item.installationId === f.first.installationId)!.repos.map((repo) => repo.displayName)).toEqual(["app", "lib"]);
    expect(dropped.some((item) => item.installationId === f.clean.installationId)).toBe(false);
    const installation = f.registry.getInstallation(f.first.installationId)!;
    expect(installation).not.toHaveProperty("repositoryBindings");
    expect(installation).not.toHaveProperty("codingWorkspaceId");
    // A rebind neither reads nor rewrites the stored rows.
    f.registry.rebindInstallation(f.first.installationId, f.agent.agentId, installation.revision, {});
    expect(f.registry.droppedRepositoryBindings()).toHaveLength(2);
  } finally { f.registry.close(); }
});

test("the operator line names the former repositories (remote URL when the checkout has one, credentials stripped) and the sentence to paste", () => {
  const f = legacyRegistry();
  try {
    const notices = repositoryBindingsNotices(f.registry);
    const mine = notices.find((item) => item.installationId === f.first.installationId)!;
    expect(mine.urls).toEqual(["https://github.com/acme/app.git", f.lib.rootPath]);
    expect(mine.text).toBe(`群「${f.first.installationId}」原先绑定的仓库：https://github.com/acme/app.git、${f.lib.rootPath}。如需让 Agent 默认使用它们，把这句话写进 Agent 指令：『本群常用仓库：https://github.com/acme/app.git、${f.lib.rootPath}』。`);
    expect(mine.text).toBe(repositoryBindingsNoticeText(f.first.installationId, mine.urls));
    expect(mine.text).not.toContain("pw");
    // The notice resolves itself once the Agent's instructions name the repositories.
    f.registry.updateAgent(f.agent.agentId, f.registry.getAgent(f.agent.agentId)!.revision, { instructions: `Build things.\n本群常用仓库：${mine.urls.join("、")}` });
    expect(repositoryBindingsNotices(f.registry).some((item) => item.installationId === f.first.installationId)).toBe(false);
    expect(repositoryBindingsNotices(f.registry).some((item) => item.installationId === f.second.installationId)).toBe(false);
  } finally { f.registry.close(); }
});

test("repository_bindings_dropped is logged once per installation, idempotent through an audit marker row", () => {
  const f = legacyRegistry();
  try {
    const lines: string[] = [];
    expect(logDroppedRepositoryBindings(f.registry, (line) => lines.push(line))).toBe(2);
    expect(logDroppedRepositoryBindings(f.registry, (line) => lines.push(line))).toBe(0);
    expect(lines).toHaveLength(2);
    const events = lines.map((line) => JSON.parse(line));
    expect(events.every((event) => event.kind === "repository_bindings_dropped")).toBe(true);
    const first = events.find((event) => event.installationId === f.first.installationId);
    expect(first.repos).toEqual(["https://github.com/acme/app.git", f.lib.rootPath]);
    expect(f.registry.hasRepositoryBindingsDroppedMarker(f.first.installationId)).toBe(true);
    expect(f.registry.hasRepositoryBindingsDroppedMarker(f.clean.installationId)).toBe(false);
    // The marker lives in the audit table and survives a reopen.
    f.registry.close();
    const again = Registry.open(f.paths.registryDb);
    try {
      expect(logDroppedRepositoryBindings(again, (line) => lines.push(line))).toBe(0);
      // Stored rows are untouched (no destructive migration), so the read-only notice still lists them.
      expect(again.droppedRepositoryBindings()).toHaveLength(2);
    } finally { again.close(); }
  } finally { try { f.registry.close(); } catch { /* already closed */ } }
});

test("the operator 需要处理 health lists one line per conversation, platform scope included", () => {
  const f = legacyRegistry();
  try {
    const health = collectPlatformHealth({ accounts: { listUsers: () => [] }, paths: f.paths, host: f.registry, now: Date.now() });
    const items = health.exceptions.filter((item) => item.kind === "repository_bindings_dropped");
    expect(items.map((item) => item.objectId).sort()).toEqual([f.first.installationId, f.second.installationId].sort());
    const text = items.find((item) => item.objectId === f.first.installationId)!.label;
    expect(text).toContain(`群「${f.first.installationId}」原先绑定的仓库：`);
    expect(text).toContain("本群常用仓库：https://github.com/acme/app.git");
    expect(items[0]).toMatchObject({ accountId: "platform", link: "#agents" });
    expect(collectPlatformHealth({ accounts: { listUsers: () => [] }, paths: f.paths, now: Date.now() }).exceptions).toEqual([]);
  } finally { f.registry.close(); }
});

test("starting the Console logs the drop once and keeps serving; the second start is silent", async () => {
  const f = legacyRegistry();
  f.registry.close();
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  try {
    for (const expected of [2, 0]) {
      warnings.length = 0;
      const host = await startAdminConsole({ paths: f.paths, hostname: "127.0.0.1", port: 0, token: "cfg-token-0123456789", runtimeConfig: async () => ({}) });
      try {
        const events = warnings.filter((line) => line.includes("repository_bindings_dropped"));
        expect(events).toHaveLength(expected);
        const response = await fetch(host.origin + "/api/admin/v1/settings", { headers: { authorization: "Bearer cfg-token-0123456789", origin: host.origin } });
        expect(response.status).toBe(200);
      } finally { await host.stop(); }
    }
  } finally { console.warn = original; }
});

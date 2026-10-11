import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { agentCreateSchema, DEFAULT_AGENT_WORKSPACE_DIRECTORIES, type AgentWorkspaceDirectory } from "../src/domain.ts";
import {
  AgentWorkspaceError, agentHomePath, agentWorkspaceInstruction, agentWorkspaceRunScope, agentWorkspaceStatus,
  assertAgentWorkspacePathAllowed, ensureAgentWorkspaces, normalizeAgentWorkspaceDirectories, resolveAgentWorkspaces,
} from "../src/workspaces/agent-workspaces.ts";
import type { WorkspaceWriteDecision } from "../src/workspaces/write-isolation.ts";

const roots: string[] = [];
const saved = process.env.VOXLOOM_ACCOUNT_WORKER;
afterEach(() => {
  if (saved === undefined) delete process.env.VOXLOOM_ACCOUNT_WORKER; else process.env.VOXLOOM_ACCOUNT_WORKER = saved;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function setup() {
  const base = mkdtempSync(join(tmpdir(), "vox-agent-ws-"));
  roots.push(base);
  const data = join(base, "data");
  mkdirSync(data);
  return { base, data, paths: resolvePaths(data, {}) };
}
const entry = (path: string, access: "read_write" | "read_only" = "read_write", isDefault = false): AgentWorkspaceDirectory =>
  ({ kind: "path", path, access, isDefault });
const home = (access: "read_write" | "read_only" = "read_write", isDefault = true): AgentWorkspaceDirectory =>
  ({ kind: "home", path: "", access, isDefault });
const allow: WorkspaceWriteDecision = { allowed: true, sandbox: "active", override: false, shellSecretsSealed: true, reason: "沙箱已启用：工作目录可写" };
const deny: WorkspaceWriteDecision = { allowed: false, sandbox: "off", override: false, shellSecretsSealed: true, reason: "未启用沙箱" };
const code = (fn: () => unknown) => { try { fn(); } catch (error) { return (error as AgentWorkspaceError).code; } return null; };

test("normalization inserts the home, picks a default, strips trailing slashes", () => {
  expect(normalizeAgentWorkspaceDirectories([])).toEqual(DEFAULT_AGENT_WORKSPACE_DIRECTORIES);
  expect(normalizeAgentWorkspaceDirectories([entry("/srv/a/"), entry("/srv/b", "read_only")])).toEqual([
    home(), entry("/srv/a"), entry("/srv/b", "read_only"),
  ]);
  expect(normalizeAgentWorkspaceDirectories([entry("/srv/a"), entry("/srv/b", "read_write", true), home("read_only", false)])).toEqual([
    home("read_only", false), entry("/srv/a"), entry("/srv/b", "read_write", true),
  ]);
  expect(agentCreateSchema.parse({ displayName: "x", modelId: "m:1" }).workspaceDirectories).toEqual(DEFAULT_AGENT_WORKSPACE_DIRECTORIES);
});

test("normalization rejects invalid sets", () => {
  expect(code(() => normalizeAgentWorkspaceDirectories([home(), home()]))).toBe("home_duplicate");
  expect(code(() => normalizeAgentWorkspaceDirectories([entry("relative")]))).toBe("path_invalid");
  expect(code(() => normalizeAgentWorkspaceDirectories([entry("/a/../b")]))).toBe("path_invalid");
  expect(code(() => normalizeAgentWorkspaceDirectories([entry("/a\\b")]))).toBe("path_invalid");
  expect(code(() => normalizeAgentWorkspaceDirectories([entry("/a\u0001b")]))).toBe("path_invalid");
  expect(code(() => normalizeAgentWorkspaceDirectories([entry("")]))).toBe("path_invalid");
  expect(code(() => normalizeAgentWorkspaceDirectories([entry("/")]))).toBe("path_invalid");
  expect(code(() => normalizeAgentWorkspaceDirectories([entry("/a"), entry("/a/")]))).toBe("path_duplicate");
  expect(code(() => normalizeAgentWorkspaceDirectories([entry("/a", "read_write", true), entry("/b", "read_write", true)]))).toBe("default_ambiguous");
  const many = Array.from({ length: 16 }, (_, index) => entry(`/d/${index}`));
  expect(code(() => normalizeAgentWorkspaceDirectories(many))).toBe("too_many");
  expect(() => agentCreateSchema.parse({ displayName: "x", modelId: "m:1", workspaceDirectories: [{ kind: "path", path: "nope" }] })).toThrow();
});

test("resolve and ensure create the home and nested directories", () => {
  const { base, paths } = setup();
  const agent = { agentId: "00000000-0000-4000-8000-000000000001", workspaceDirectories: normalizeAgentWorkspaceDirectories([entry(join(base, "ext/deep/dir"), "read_only")]) };
  const resolved = resolveAgentWorkspaces(paths, agent);
  expect(resolved.map(item => [item.id === "agent-home" ? "home" : "path", item.label])).toEqual([["home", "默认工作目录"], ["path", "dir"]]);
  expect(resolved[1]!.id).toMatch(/^dir-[0-9a-f]{12}$/);
  expect(existsSync(agentHomePath(paths, agent.agentId))).toBe(false);
  const ensured = ensureAgentWorkspaces(paths, agent);
  expect(statSync(ensured[0]!.path).mode & 0o777).toBe(0o700);
  expect(existsSync(join(base, "ext/deep/dir"))).toBe(true);
  expect(ensured[1]!.access).toBe("read_only");
  expect(agentHomePath(paths, agent.agentId).endsWith(`agent-homes/${agent.agentId}`)).toBe(true);
});

test("ensure refuses forbidden and uncreatable paths", () => {
  const { base, data, paths } = setup();
  const agentId = "00000000-0000-4000-8000-000000000002";
  expect(code(() => ensureAgentWorkspaces(paths, { agentId, workspaceDirectories: normalizeAgentWorkspaceDirectories([entry(join(data, "credentials.json"))]) }))).toBe("path_forbidden");
  const file = join(base, "file");
  Bun.write(file, "x");
  expect(code(() => ensureAgentWorkspaces(paths, { agentId, workspaceDirectories: normalizeAgentWorkspaceDirectories([entry(join(file, "sub"))]) }))).toBe("create_failed");
});

test("run scope grants write only when allowed and honours the default member", () => {
  const { base, paths } = setup();
  const agent = { agentId: "00000000-0000-4000-8000-000000000003", workspaceDirectories: normalizeAgentWorkspaceDirectories([entry(join(base, "w"), "read_write", true), entry(join(base, "r"), "read_only")]) };
  ensureAgentWorkspaces(paths, agent);
  const allowed = agentWorkspaceRunScope(paths, agent, allow);
  expect(allowed.requestedCapabilities).toEqual(["read", "write"]);
  expect(allowed.repositories.map(item => item.accessMode)).toEqual(["controlled_write", "controlled_write", "read_only"]);
  expect(allowed.defaultRepositoryId).toBe(allowed.directories[1]!.id);
  expect(allowed.repositoryRoot).toBe(allowed.directories[1]!.path);
  const denied = agentWorkspaceRunScope(paths, agent, deny);
  expect(denied.requestedCapabilities).toEqual(["read"]);
  expect(denied.repositories.every(item => item.accessMode === "read_only")).toBe(true);
  expect(denied.writeAllowed).toBe(false);
  const readOnly = { agentId: agent.agentId, workspaceDirectories: normalizeAgentWorkspaceDirectories([home("read_only")]) };
  expect(agentWorkspaceRunScope(paths, readOnly, allow).requestedCapabilities).toEqual(["read"]);
});

test("instruction names directories by label and explains downgrades", () => {
  const { base, paths } = setup();
  const agent = { agentId: "00000000-0000-4000-8000-000000000004", workspaceDirectories: normalizeAgentWorkspaceDirectories([entry(join(base, "repo-a"), "read_only")]) };
  ensureAgentWorkspaces(paths, agent);
  const text = agentWorkspaceInstruction(agentWorkspaceRunScope(paths, agent, allow));
  expect(text).toContain("默认工作目录（读写，默认）");
  expect(text).toContain("repo-a（只读）");
  expect(text).not.toContain(base);
  expect(text).not.toContain("按只读生效");
  const downgraded = agentWorkspaceInstruction(agentWorkspaceRunScope(paths, agent, deny));
  expect(downgraded).toContain("默认工作目录（只读，默认）");
  expect(downgraded).toContain("未启用沙箱");
});

test("status reports configured and effective access", () => {
  const { base, paths } = setup();
  const agent = { agentId: "00000000-0000-4000-8000-000000000005", workspaceDirectories: normalizeAgentWorkspaceDirectories([entry(join(base, "x"))]) };
  ensureAgentWorkspaces(paths, { agentId: agent.agentId, workspaceDirectories: [home(), entry(join(base, "x"), "read_write")] });
  const status = agentWorkspaceStatus(paths, agent, deny);
  expect(status).toMatchObject({ sandbox: "off", writeAllowed: false, override: false, shellSecretsSealed: true, reason: "未启用沙箱" });
  expect(status.directories[0]).toEqual({
    id: "agent-home", kind: "home", label: "默认工作目录", path: agentHomePath(paths, agent.agentId),
    configuredAccess: "read_write", effectiveAccess: "read_only", isDefault: true, exists: true,
  });
  expect(agentWorkspaceStatus(paths, agent, allow).directories.map(item => item.effectiveAccess)).toEqual(["read_write", "read_write"]);
});

test("path policy outside worker mode protects private data root entries", () => {
  const { base, data, paths } = setup();
  expect(code(() => assertAgentWorkspacePathAllowed(paths, data))).toBe("path_forbidden");
  for (const child of ["registry.sqlite", "control/x", "runtime", "host-skills/a", "agents/z", "settings.json"]) {
    expect(code(() => assertAgentWorkspacePathAllowed(paths, join(data, child)))).toBe("path_forbidden");
  }
  for (const child of ["projects/p", "agent-homes/a", "workspaces/w", "resource-workspaces/r"]) {
    expect(code(() => assertAgentWorkspacePathAllowed(paths, join(data, child)))).toBeNull();
  }
  expect(code(() => assertAgentWorkspacePathAllowed(paths, join(base, "elsewhere")))).toBeNull();
  mkdirSync(join(data, "control"));
  symlinkSync(join(data, "control"), join(base, "link"));
  expect(code(() => assertAgentWorkspacePathAllowed(paths, join(base, "link/new")))).toBe("path_forbidden");
  expect(code(() => assertAgentWorkspacePathAllowed(paths, agentHomePath(paths, "abc"), "abc"))).toBe("path_forbidden");
});

test("path policy in worker mode accepts only projects and agent-homes", () => {
  const { base, data, paths } = setup();
  process.env.VOXLOOM_ACCOUNT_WORKER = "1";
  expect(code(() => assertAgentWorkspacePathAllowed(paths, join(data, "projects/app")))).toBeNull();
  expect(code(() => assertAgentWorkspacePathAllowed(paths, join(data, "agent-homes/x/y")))).toBeNull();
  expect(code(() => assertAgentWorkspacePathAllowed(paths, join(data, "workspaces/w")))).toBe("path_forbidden");
  expect(code(() => assertAgentWorkspacePathAllowed(paths, join(data, "projects-evil")))).toBe("path_forbidden");
  expect(code(() => assertAgentWorkspacePathAllowed(paths, join(base, "outside")))).toBe("path_forbidden");
  mkdirSync(join(data, "projects"));
  symlinkSync(base, join(data, "projects/escape"));
  expect(code(() => assertAgentWorkspacePathAllowed(paths, join(data, "projects/escape/new")))).toBe("path_forbidden");
});

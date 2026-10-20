import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import type { AgentDefinition, AgentWorkspaceAccess, AgentWorkspaceDirectory } from "../domain.ts";
import { AgentWorkspaceError, normalizeAgentWorkspaceDirectories, normalizeConfiguredPath } from "./agent-workspace-directories.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import type { WorkspaceWriteDecision } from "./write-isolation.ts";
import { repositoryRulesInstruction, type RepoRulesOptions } from "./git-policy.ts";

export type { AgentWorkspaceAccess, AgentWorkspaceDirectory } from "../domain.ts";

/** Declared locally: importing runtime-host.ts from here would create a cycle. */
type RuntimeCapability = "read" | "write";

const HOME_ID = "agent-home";
const HOME_LABEL = "默认工作目录";

export { AgentWorkspaceError, normalizeAgentWorkspaceDirectories, type AgentWorkspaceErrorCode } from "./agent-workspace-directories.ts";

export function agentHomePath(paths: VoxLoomPaths, agentId: string): string {
  return join(paths.agentHomesDir, agentId);
}

const ALLOWED_ROOT_CHILDREN = ["projects", "agent-homes", "workspaces", "resource-workspaces"];

/** Real location of a possibly missing path: realpath of the deepest existing ancestor plus the remainder. */
function realLocation(path: string): string {
  const rest: string[] = [];
  let current = path;
  for (;;) {
    try {
      return join(realpathSync(current), ...rest.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
      const parent = dirname(current);
      if (parent === current) return path;
      rest.push(basename(current));
      current = parent;
    }
  }
}

const within = (root: string, path: string) => path === root || path.startsWith(`${root}/`);

/** Config-time check for `path` entries; throws AgentWorkspaceError("path_forbidden"). */
export function assertAgentWorkspacePathAllowed(paths: VoxLoomPaths, path: string, agentId?: string): void {
  const normalized = normalizeConfiguredPath(path);
  const forbidden = (message: string) => new AgentWorkspaceError("path_forbidden", message);
  if (agentId !== undefined && normalized === agentHomePath(paths, agentId)) {
    throw forbidden("该路径是 Agent 默认工作目录，无需单独添加");
  }
  const root = paths.root;
  const realRoot = realLocation(root);
  const real = realLocation(normalized);
  if (process.env.VOXLOOM_ACCOUNT_WORKER === "1") {
    const subtrees = [join(root, "projects"), join(root, "agent-homes")];
    const realSubtrees = [join(realRoot, "projects"), join(realRoot, "agent-homes")];
    const ok = subtrees.some((subtree) => within(subtree, normalized)) && realSubtrees.some((subtree) => within(subtree, real));
    if (!ok) throw forbidden("账号内的工作目录必须位于账号 projects 或 agent-homes 目录内");
    return;
  }
  for (const [rootCandidate, candidate] of [[root, normalized], [realRoot, real]] as const) {
    if (candidate === rootCandidate) throw forbidden("工作目录不能是 VoxLoom 数据目录本身");
    if (!within(rootCandidate, candidate)) continue;
    const child = candidate.slice(rootCandidate.length + 1).split("/")[0]!;
    if (!ALLOWED_ROOT_CHILDREN.includes(child)) throw forbidden("工作目录不能位于 VoxLoom 数据目录的内部状态中");
  }
}

export interface ResolvedAgentWorkspace {
  id: string;
  kind: "home" | "path";
  label: string;
  path: string;
  access: AgentWorkspaceAccess;
  isDefault: boolean;
}

type WorkspaceAgent = Pick<AgentDefinition, "agentId" | "workspaceDirectories">;

export function resolveAgentWorkspaces(paths: VoxLoomPaths, agent: WorkspaceAgent): ResolvedAgentWorkspace[] {
  const home = agentHomePath(paths, agent.agentId);
  const out: ResolvedAgentWorkspace[] = [];
  const seen = new Set<string>();
  // Legacy rows stored "[]"; the schema normalizes them, but resolve tolerates raw input too.
  for (const entry of normalizeAgentWorkspaceDirectories(agent.workspaceDirectories)) {
    const path = entry.kind === "home" ? home : entry.path;
    if (seen.has(path)) continue;
    seen.add(path);
    out.push(entry.kind === "home"
      ? { id: HOME_ID, kind: "home", label: HOME_LABEL, path, access: entry.access, isDefault: entry.isDefault }
      : {
        id: `dir-${createHash("sha256").update(path).digest("hex").slice(0, 12)}`,
        kind: "path", label: basename(path) || path, path, access: entry.access, isDefault: entry.isDefault,
      });
  }
  return out;
}

/** Creates the configured `path` entries only (config-time check plus mkdir); the home needs an agent id. */
export function ensureAgentWorkspacePathEntries(paths: VoxLoomPaths, directories: readonly AgentWorkspaceDirectory[], agentId?: string): void {
  for (const entry of directories) {
    if (entry.kind !== "path") continue;
    assertAgentWorkspacePathAllowed(paths, entry.path, agentId);
    try {
      mkdirSync(entry.path, { recursive: true });
    } catch (error) {
      throw new AgentWorkspaceError("create_failed",
        `无法创建工作目录「${basename(entry.path) || entry.path}」：${(error as NodeJS.ErrnoException).code ?? "unknown"}`);
    }
  }
}

/** Creates every directory (home with mode 0o700) and returns them with real paths. */
export function ensureAgentWorkspaces(paths: VoxLoomPaths, agent: WorkspaceAgent): ResolvedAgentWorkspace[] {
  const resolved = resolveAgentWorkspaces(paths, agent);
  return resolved.map((directory) => {
    if (directory.kind === "path") assertAgentWorkspacePathAllowed(paths, directory.path, agent.agentId);
    try {
      mkdirSync(directory.path, { recursive: true, ...(directory.kind === "home" ? { mode: 0o700 } : {}) });
      return { ...directory, path: realpathSync(directory.path) };
    } catch (error) {
      throw new AgentWorkspaceError("create_failed",
        `无法创建工作目录「${directory.label}」：${(error as NodeJS.ErrnoException).code ?? "unknown"}`);
    }
  });
}

export interface AgentWorkspaceRunScope {
  requestedCapabilities: readonly RuntimeCapability[];
  repositoryRoot: string;
  defaultRepositoryId: string;
  repositories: Array<{ repositoryId: string; rootPath: string; accessMode: "read_only" | "controlled_write" }>;
  directories: ResolvedAgentWorkspace[];
  writeAllowed: boolean;
  /** The decision's reason, kept for the instruction text. */
  reason: string;
}

function existingRealPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function agentWorkspaceRunScope(paths: VoxLoomPaths, agent: WorkspaceAgent & { readOnly?: boolean | undefined }, decision: WorkspaceWriteDecision): AgentWorkspaceRunScope {
  const directories = resolveAgentWorkspaces(paths, agent).map((directory) => ({ ...directory, path: existingRealPath(directory.path) }));
  const repositories = directories.map((directory) => ({
    repositoryId: directory.id,
    rootPath: directory.path,
    accessMode: directory.access === "read_write" && decision.allowed && agent.readOnly !== true ? "controlled_write" as const : "read_only" as const,
  }));
  const fallback = directories[0]!;
  const primary = directories.find((directory) => directory.isDefault) ?? fallback;
  return {
    requestedCapabilities: repositories.some((repository) => repository.accessMode === "controlled_write") ? ["read", "write"] : ["read"],
    repositoryRoot: primary.path,
    defaultRepositoryId: primary.id,
    repositories,
    directories,
    writeAllowed: decision.allowed,
    reason: decision.reason,
  };
}

/** `options` feeds the repository rules, which are only added when a directory is writable in this run. */
export function agentWorkspaceInstruction(scope: AgentWorkspaceRunScope, options: RepoRulesOptions = {}): string {
  const effective = (directory: ResolvedAgentWorkspace) =>
    scope.repositories.find((repository) => repository.repositoryId === directory.id)?.accessMode === "controlled_write" ? "读写" : "只读";
  const lines = scope.directories.map((directory) =>
    `- ${directory.label}（${effective(directory)}${directory.isDefault ? "，默认" : ""}）`);
  const downgraded = scope.directories.some((directory) => directory.access === "read_write" && effective(directory) === "只读");
  return [
    "你拥有以下 Agent 工作目录（命令默认在默认目录中运行，可在其中读写文件、运行命令、git clone）：",
    ...lines,
    "回复用户时用目录名称指代这些目录，不要重复机器上的绝对路径。",
    ...(downgraded ? [`部分目录配置为读写，但本次按只读生效：${scope.reason}。不要尝试修改它们，如需写入请告知用户原因。`] : []),
    ...(scope.repositories.some((repository) => repository.accessMode === "controlled_write") ? [repositoryRulesInstruction(options)] : []),
  ].join("\n");
}

export interface AgentWorkspaceStatus {
  sandbox: WorkspaceWriteDecision["sandbox"];
  writeAllowed: boolean;
  override: boolean;
  shellSecretsSealed: boolean;
  reason: string;
  directories: Array<{
    id: string; kind: "home" | "path"; label: string; path: string;
    configuredAccess: AgentWorkspaceAccess; effectiveAccess: AgentWorkspaceAccess;
    isDefault: boolean; exists: boolean;
  }>;
}

export function agentWorkspaceStatus(paths: VoxLoomPaths, agent: WorkspaceAgent, decision: WorkspaceWriteDecision): AgentWorkspaceStatus {
  return {
    sandbox: decision.sandbox,
    writeAllowed: decision.allowed,
    override: decision.override,
    shellSecretsSealed: decision.shellSecretsSealed,
    reason: decision.reason,
    directories: resolveAgentWorkspaces(paths, agent).map((directory) => ({
      id: directory.id,
      kind: directory.kind,
      label: directory.label,
      path: directory.path,
      configuredAccess: directory.access,
      effectiveAccess: directory.access === "read_write" && decision.allowed ? "read_write" : "read_only",
      isDefault: directory.isDefault,
      exists: existsSync(directory.path),
    })),
  };
}

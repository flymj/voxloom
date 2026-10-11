// Pure (no node imports): domain.ts depends on this and is type-checked by the browser Console build.
import type { AgentWorkspaceDirectory } from "../domain.ts";

const MAX_DIRECTORIES = 16;

export type AgentWorkspaceErrorCode =
  | "path_invalid"
  | "path_duplicate"
  | "default_ambiguous"
  | "too_many"
  | "home_duplicate"
  | "path_forbidden"
  | "create_failed";

export class AgentWorkspaceError extends Error {
  readonly code: AgentWorkspaceErrorCode;
  constructor(code: AgentWorkspaceErrorCode, message: string) {
    super(message);
    this.name = "AgentWorkspaceError";
    this.code = code;
  }
}

export function normalizeConfiguredPath(raw: string): string {
  if (raw === "") throw new AgentWorkspaceError("path_invalid", "工作目录路径不能为空");
  if (/[\u0000-\u001f\u007f\\]/u.test(raw)) {
    throw new AgentWorkspaceError("path_invalid", "工作目录路径不能包含控制字符或反斜杠");
  }
  if (!raw.startsWith("/")) throw new AgentWorkspaceError("path_invalid", "工作目录路径必须是绝对路径");
  if (raw.split("/").includes("..")) throw new AgentWorkspaceError("path_invalid", "工作目录路径不能包含 .. 段");
  const normalized = raw.split("/").filter((segment) => segment !== "" && segment !== ".").map((segment) => `/${segment}`).join("");
  if (normalized === "") throw new AgentWorkspaceError("path_invalid", "工作目录不能是文件系统根目录");
  return normalized;
}

/** Canonical list: home first (inserted when missing), path entries in order, exactly one default. */
export function normalizeAgentWorkspaceDirectories(list: readonly AgentWorkspaceDirectory[]): AgentWorkspaceDirectory[] {
  const homes = list.filter((entry) => entry.kind === "home");
  if (homes.length > 1) throw new AgentWorkspaceError("home_duplicate", "只能有一个默认工作目录（home）");
  const paths: AgentWorkspaceDirectory[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    if (entry.kind === "home") continue;
    const path = normalizeConfiguredPath(entry.path);
    if (seen.has(path)) throw new AgentWorkspaceError("path_duplicate", `工作目录重复：${path}`);
    seen.add(path);
    paths.push({ kind: "path", path, access: entry.access, isDefault: entry.isDefault });
  }
  const home: AgentWorkspaceDirectory = homes[0] === undefined
    ? { kind: "home", path: "", access: "read_write", isDefault: false }
    : { kind: "home", path: "", access: homes[0].access, isDefault: homes[0].isDefault };
  const all = [home, ...paths];
  if (all.length > MAX_DIRECTORIES) throw new AgentWorkspaceError("too_many", `工作目录最多 ${MAX_DIRECTORIES} 个`);
  const defaults = all.filter((entry) => entry.isDefault).length;
  if (defaults > 1) throw new AgentWorkspaceError("default_ambiguous", "只能有一个默认工作目录");
  if (defaults === 0) home.isDefault = true;
  return all;
}


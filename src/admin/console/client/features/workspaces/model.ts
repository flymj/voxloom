export interface Workspace { codingWorkspaceId: string; displayName: string; rootPath: string; enabled: boolean; revision: number }
export function parseWorkspace(value: unknown): Workspace {
  const row = value as Workspace | null;
  if (!row || typeof row.codingWorkspaceId !== "string" || !row.codingWorkspaceId || typeof row.displayName !== "string" || typeof row.rootPath !== "string" || typeof row.enabled !== "boolean" || !Number.isInteger(row.revision) || row.revision < 1) throw new Error("Invalid workspace response");
  return { codingWorkspaceId: row.codingWorkspaceId, displayName: row.displayName, rootPath: row.rootPath, enabled: row.enabled, revision: row.revision };
}
export function parseWorkspaces(value: unknown): Workspace[] {
  if (!Array.isArray(value)) throw new Error("Invalid workspace list");
  return value.map(parseWorkspace);
}
export function validPath(value: string, root?: string): boolean {
  if (!value.startsWith("/") || value.length > 4096 || /[\u0000-\u001f\u007f\\]/u.test(value) || value.split("/").includes("..")) return false;
  const path = value.replace(/\/+$/u, ""), base = root?.replace(/\/+$/u, "");
  return base === undefined || path === base || path.startsWith(base + "/");
}
export function isConflict(error: unknown): boolean { return !!error && typeof error === "object" && "status" in error && error.status === 409; }
/** Logical, data-root-free location (spec 6.10): `projects/<relative>`; null when the path is outside the account's projects directory. */
export function logicalPath(rootPath: string, root: string | undefined, operator: boolean): string | null {
  const path = rootPath.replace(/\/+$/u, ""), base = root?.replace(/\/+$/u, "");
  if (base && path.startsWith(base + "/")) return "projects/" + path.slice(base.length + 1);
  if (base && path === base) return "projects";
  return operator ? "projects/" + (path.split("/").filter(Boolean).at(-1) ?? "") : null;
}
/** A projects-relative path as typed by the account; returns a Chinese error or null. */
export function relativeError(value: string): string | null {
  const text = value.trim();
  if (!text) return "请填写项目目录，例如 my-repo。";
  if (text.startsWith("/") || /^[A-Za-z]:/u.test(text) || text.startsWith("~")) return "请填写相对于 projects 目录的路径，不要填写绝对路径。";
  if (text.length > 1000 || /[\u0000-\u001f\u007f\\]/u.test(text)) return "项目目录含有不支持的字符。";
  if (text.split("/").some(part => part === ".." || part === ".")) return "项目目录不能包含 . 或 ..。";
  return null;
}
export const joinRoot = (root: string, relative: string): string => root.replace(/\/+$/u, "") + "/" + relative.trim().replace(/^\/+|\/+$/gu, "").replace(/\/{2,}/gu, "/");

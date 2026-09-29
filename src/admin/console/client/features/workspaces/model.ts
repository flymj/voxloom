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

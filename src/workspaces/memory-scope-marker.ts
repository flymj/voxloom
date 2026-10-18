import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Scope marker of a personal memory store (design 15.2). A workspace without
 * the sidecar is a group/DM installation store ("group" governance); with it,
 * the store belongs to exactly one (account, agent) and is "personal".
 * Kept as a JSON sidecar next to workspace.sqlite so the schema is unchanged.
 */
export type MemoryScopeKind = "group" | "personal";

export interface PersonalMemoryMarker {
  accountId: string;
  agentId: string;
  createdAt: number;
  migratedFrom?: string[];
}

export const PERSONAL_MARKER_FILE = "personal-memory-scope.json";

export function personalMarkerPath(workspaceRoot: string): string {
  return join(workspaceRoot, PERSONAL_MARKER_FILE);
}

export function readPersonalMarker(workspaceRoot: string): PersonalMemoryMarker | null {
  const path = personalMarkerPath(workspaceRoot);
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<PersonalMemoryMarker>;
  if (typeof parsed.accountId !== "string" || typeof parsed.agentId !== "string" || typeof parsed.createdAt !== "number") {
    throw new Error("personal memory scope marker is malformed");
  }
  return {
    accountId: parsed.accountId,
    agentId: parsed.agentId,
    createdAt: parsed.createdAt,
    ...(Array.isArray(parsed.migratedFrom) ? { migratedFrom: parsed.migratedFrom.filter((v): v is string => typeof v === "string") } : {}),
  };
}

export function writePersonalMarker(workspaceRoot: string, marker: PersonalMemoryMarker): void {
  const path = personalMarkerPath(workspaceRoot);
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(marker), { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

export function memoryScopeKindOf(workspaceRoot: string): MemoryScopeKind {
  return existsSync(personalMarkerPath(workspaceRoot)) ? "personal" : "group";
}

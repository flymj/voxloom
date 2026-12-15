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
  /** P2-3: `person` marks the one cross-Agent store of an account (`agentId` is then the fixed `_person`); `group` is a group L1 notebook; `a2a` is an imported/inbound A2A caller's continuous L1 store; absent = person x agent. */
  scope?: "person" | "group" | "a2a";
  /** Group chat G3: with `scope: "group"` the store is the L1 notebook of (`agentId`, this group). */
  groupId?: string;
  /** A2A layered memory: with `scope: "a2a"` the store is the continuous L1 memory of (`agentId`, this authenticated caller). */
  callerScope?: string;
  migratedFrom?: string[];
  /** M4: state of each seal-first migration: `sealed` once the source rows are sealed, `imported` once the person's store has them. */
  migrations?: PersonalMigrationState[];
}

export interface PersonalMigrationState {
  id: string;
  installationId: string;
  state: "sealed" | "imported";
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
    ...(parsed.scope === "person" ? { scope: "person" as const } : {}),
    ...(parsed.scope === "group" && typeof parsed.groupId === "string" ? { scope: "group" as const, groupId: parsed.groupId } : {}),
    ...(parsed.scope === "a2a" && typeof parsed.callerScope === "string" ? { scope: "a2a" as const, callerScope: parsed.callerScope } : {}),
    ...(Array.isArray(parsed.migratedFrom) ? { migratedFrom: parsed.migratedFrom.filter((v): v is string => typeof v === "string") } : {}),
    ...(Array.isArray(parsed.migrations)
      ? { migrations: parsed.migrations.filter((m): m is PersonalMigrationState => m !== null && typeof m === "object" && typeof m.id === "string"
        && typeof m.installationId === "string" && (m.state === "sealed" || m.state === "imported")) }
      : {}),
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

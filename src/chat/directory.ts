import { agentServiceProfileSchema, DEFAULT_AGENT_SERVICE_PROFILE, type AgentServiceProfile } from "../domain.ts";
import { Database } from "bun:sqlite";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { AccountStore } from "../accounts/store.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import {
  CHAT_ACCESS_SCHEMA_VERSION,
  PLATFORM_CHAT_OWNER_ID,
  agentActorId,
  isGuestUserId,
  type AgentRef,
  type ChatDirectory,
  type PublishedAgent,
} from "./model.ts";

interface AgentRow {
  agent_id: string;
  display_name: string;
  service_profile_json?: string;
  pzone_access: "off" | "registered" | "public";
  revision: number;
  enabled: number;
  kind: string;
}
function publicProfile(json: string | undefined): AgentServiceProfile {
  try {
    const parsed = agentServiceProfileSchema.safeParse(json === undefined ? DEFAULT_AGENT_SERVICE_PROFILE : JSON.parse(json));
    if (parsed.success) return parsed.data;
  } catch { /* Corrupt public copy never leaks through the projection. */ }
  return { ...DEFAULT_AGENT_SERVICE_PROFILE };
}
/** Canonical, symlink-free registry file of an owner (platform or tenant), or null when absent/unsafe. */
export function tenantRegistryFile(paths: VoxLoomPaths, ownerId: string): string | null {
  if (!/^[a-f0-9-]{36}$/u.test(ownerId)) return null;
  const root = realpathSync(paths.root);
  const users = join(root, "users");
  const tenant = join(users, ownerId),
    platform = ownerId === PLATFORM_CHAT_OWNER_ID,
    file = platform ? join(root, "registry.sqlite") : join(tenant, "registry.sqlite");
  if (!existsSync(file)) return null;
  for (const path of [root, ...(platform ? [] : [users, tenant]), file, `${file}-wal`, `${file}-shm`]) {
    try {
      if (lstatSync(path).isSymbolicLink() || realpathSync(path) !== path) return null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return file;
}
// This is a projection, never an Agent-definition export. Each query reads current committed
// publication metadata so a revocation cannot linger in a cached directory entry.
export class TenantAgentDirectory implements ChatDirectory {
  constructor(
    readonly paths: VoxLoomPaths,
    readonly accounts: AccountStore,
  ) {}
  #read(ownerId: string): AgentRow[] {
    let db: Database | undefined;
    try {
      const file = tenantRegistryFile(this.paths, ownerId);
      if (file === null) return [];
      db = new Database(file, { readonly: true, create: false });
      const version = db.query("SELECT version FROM schema_meta WHERE singleton=1").get() as { version: number } | null;
      if (version === null) return [];
      // Older registries remain readable without opening a writable migration.
      const hasProfile = (db.query("PRAGMA table_info(agents)").all() as Array<{ name: string }>).some(column => column.name === "service_profile_json");
      return (db
        .query(
          `SELECT agent_id,display_name,pzone_access,revision,enabled,kind${hasProfile ? ",service_profile_json" : ""} FROM agents WHERE enabled=1 AND kind='local'`,
        )
        .all() as AgentRow[]).flatMap(row => {
          const access = version.version < CHAT_ACCESS_SCHEMA_VERSION
            ? row.pzone_access === "public" ? "registered" : "off"
            : row.pzone_access;
          return ["off", "registered", "public"].includes(access) ? [{ ...row, pzone_access: access as AgentRow["pzone_access"] }] : [];
        });
    } catch {
      return [];
    } finally {
      db?.close();
    }
  }
  list(userId: string | null): PublishedAgent[] {
    const guest = userId === null || isGuestUserId(userId);
    if (!guest && this.accounts.getUser(userId)?.enabled !== true) return [];
    const result: PublishedAgent[] = [];
    for (const owner of [
      { userId: PLATFORM_CHAT_OWNER_ID, displayName: "VoxLoom", username: undefined, enabled: true },
      ...this.accounts.listUsers(),
    ]) {
      if (!owner.enabled) continue;
      for (const row of this.#read(owner.userId)) {
        if (
          (row.pzone_access === "off" && (owner.userId === PLATFORM_CHAT_OWNER_ID || owner.userId !== userId)) ||
          (row.pzone_access === "registered" && guest)
        )
          continue;
        const ref = { ownerAccountId: owner.userId, agentId: row.agent_id },
          id = agentActorId(ref);
        result.push({
          id,
          kind: "agent",
          handle: id,
          displayName: row.display_name,
          serviceProfile: publicProfile(row.service_profile_json),
          ...ref,
          ownerDisplayName: owner.displayName,
          ...(owner.username === undefined ? {} : { ownerUsername: owner.username }),
          pzoneAccess: row.pzone_access,
          online: true,
          revision: row.revision,
        });
      }
    }
    return result;
  }
  get(userId: string, ref: AgentRef): PublishedAgent | null {
    const guest = isGuestUserId(userId);
    if (!guest && this.accounts.getUser(userId)?.enabled !== true) return null;
    const platform = ref.ownerAccountId === PLATFORM_CHAT_OWNER_ID;
    const owner = platform
      ? { userId: PLATFORM_CHAT_OWNER_ID, displayName: "VoxLoom", username: undefined, enabled: true }
      : this.accounts.getUser(ref.ownerAccountId);
    if (owner?.enabled !== true) return null;
    const row = this.#read(ref.ownerAccountId).find(
      (a) => a.agent_id === ref.agentId,
    );
    if (
      row === undefined ||
      (row.pzone_access === "off" && (platform || ref.ownerAccountId !== userId)) ||
      (row.pzone_access === "registered" && guest)
    )
      return null;
    const id = agentActorId(ref);
    return {
      id,
      kind: "agent",
      handle: id,
      displayName: row.display_name,
      serviceProfile: publicProfile(row.service_profile_json),
      ...ref,
      ownerDisplayName: owner.displayName,
      ...(owner.username === undefined ? {} : { ownerUsername: owner.username }),
      pzoneAccess: row.pzone_access,
      online: true,
      revision: row.revision,
    };
  }
}

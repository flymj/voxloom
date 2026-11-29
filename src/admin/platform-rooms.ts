/**
 * 群接入 (operator spec §4.3), read-only over today's tenant-copied platform channels. One definition of a pending room, shared
 * by the page and by the health badge so they cannot disagree: a discovered conversation on a provisioned, non-retired connection
 * with no active or paused installation. Registries are opened read-only; an unreadable tenant is unknown, never zero.
 */
import { join } from "node:path";
import type { AccountStore } from "../accounts/store.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { readProvisionsStateRoot } from "../config/provisions.ts";
import { openTenantRegistry } from "./tenant-registry.ts";
import type { Registry } from "../storage/registry.ts";

export const ROOMS_CAP = 500;
export interface PendingRoom {
  accountId: string; accountDisplayName: string; channelKey: string; connectionId: string; conversationId: string; displayName: string;
  conversationKind: string; firstSeenAt: number; lastSeenAt: number;
}
export interface ActiveRoom {
  accountId: string; accountDisplayName: string; channelKey: string; installationId: string; conversationId: string; displayName: string;
  agent: { agentId: string; name: string; enabled: boolean }; state: string; replyMode: string; taskMode: string; revisionPolicy: string; revision: number;
}
export interface PlatformRooms { generatedAt: number; pending: PendingRoom[]; active: ActiveRoom[]; unknown: Array<{ accountId: string; reason: string }>; truncated: boolean }

/** The rooms of one tenant on its provisioned connections. The only place the pending rule is written. */
export function roomsOfTenant(input: { registry: Registry; tenantRoot: string; accountId: string; accountDisplayName: string }): { pending: PendingRoom[]; active: ActiveRoom[] } {
  const { registry, accountId, accountDisplayName } = input;
  const state = readProvisionsStateRoot(input.tenantRoot);
  const keyOf = new Map<string, string>();
  for (const [key, channel] of Object.entries(state?.channels ?? {})) if (!channel.retired) keyOf.set(channel.connectionId, key);
  if (keyOf.size === 0) return { pending: [], active: [] };
  const installations = registry.listInstallations().filter(item => item.provider !== "chat" && keyOf.has(item.connectionId));
  const discovered = registry.listDiscovered().filter(item => item.provider !== "chat" && keyOf.has(item.connectionId));
  const seen = new Map(discovered.map(item => [item.connectionId + "\0" + item.conversationId, item]));
  const taken = new Set(installations.filter(item => item.state === "active" || item.state === "paused").map(item => item.connectionId + "\0" + item.conversationId));
  const pending = discovered.filter(item => !taken.has(item.connectionId + "\0" + item.conversationId)).map((item): PendingRoom => ({
    accountId, accountDisplayName, channelKey: keyOf.get(item.connectionId)!, connectionId: item.connectionId, conversationId: item.conversationId,
    displayName: item.displayName || item.conversationId, conversationKind: item.conversationKind, firstSeenAt: item.firstSeenAt, lastSeenAt: item.lastSeenAt,
  }));
  const active = installations.filter(item => item.state === "active" || item.state === "paused").map((item): ActiveRoom => {
    const agent = registry.getAgent(item.agentId);
    return {
      accountId, accountDisplayName, channelKey: keyOf.get(item.connectionId)!, installationId: item.installationId, conversationId: item.conversationId,
      displayName: seen.get(item.connectionId + "\0" + item.conversationId)?.displayName || item.conversationId,
      agent: { agentId: item.agentId, name: agent?.displayName ?? item.agentId, enabled: agent?.enabled === true },
      state: item.state, replyMode: item.replyMode, taskMode: item.taskMode, revisionPolicy: item.agentRevisionPolicy, revision: item.revision,
    };
  });
  return { pending, active };
}

export function collectPlatformRooms(input: { accounts: Pick<AccountStore, "listUsers">; paths: VoxLoomPaths; now?: number }): PlatformRooms {
  const users = input.accounts.listUsers().filter(user => user.enabled)
    .sort((a, b) => (a.displayName || a.username).localeCompare(b.displayName || b.username) || a.userId.localeCompare(b.userId));
  const pending: PendingRoom[] = [], active: ActiveRoom[] = [], unknown: PlatformRooms["unknown"] = [];
  for (const user of users) {
    const { registry, reason } = openTenantRegistry(input.paths, user.userId);
    if (reason !== null) unknown.push({ accountId: user.userId, reason });
    if (registry === null) continue;
    try {
      const rooms = roomsOfTenant({ registry, tenantRoot: join(input.paths.root, "users", user.userId), accountId: user.userId, accountDisplayName: user.displayName || user.username });
      pending.push(...rooms.pending); active.push(...rooms.active);
    } catch { unknown.push({ accountId: user.userId, reason: "registry_read_failed" }); }
    finally { registry.close(); }
  }
  pending.sort((a, b) => b.lastSeenAt - a.lastSeenAt || a.accountDisplayName.localeCompare(b.accountDisplayName) || a.conversationId.localeCompare(b.conversationId));
  active.sort((a, b) => a.accountDisplayName.localeCompare(b.accountDisplayName) || a.displayName.localeCompare(b.displayName) || a.installationId.localeCompare(b.installationId));
  return { generatedAt: input.now ?? Date.now(), pending: pending.slice(0, ROOMS_CAP), active: active.slice(0, ROOMS_CAP), unknown, truncated: pending.length > ROOMS_CAP || active.length > ROOMS_CAP };
}

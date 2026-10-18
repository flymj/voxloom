/**
 * Operator health across accounts (operator spec §4.4). Every tenant registry is opened read-only; a tenant that cannot be
 * read is listed under `unknown`, never counted as healthy. Nothing here writes, and nothing here is derived from request input.
 */
import { featureEnabled, providerEnabled } from "../config/features.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tenantRegistryFile } from "../chat/directory.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import type { AccountStore } from "../accounts/store.ts";
import { Registry } from "../storage/registry.ts";
import { roomsOfTenant } from "./platform-rooms.ts";
import { repositoryBindingsNotices } from "./repository-bindings-notice.ts";

export const HEALTH_STALE_AFTER_MS = 15_000;
export const HEALTH_EXCEPTION_CAP = 200;
export const EXCEPTION_KINDS = ["connection_attention", "delivery_failed", "routine_stopped", "task_waiting_expired", "repository_bindings_dropped"] as const;
export type ExceptionKind = (typeof EXCEPTION_KINDS)[number];
export interface HealthException { kind: ExceptionKind; accountId: string; accountDisplayName: string; objectId: string; label: string; since?: number; link: string }
export interface HealthUnknown { accountId: string; reason: string }
export interface PlatformHealth {
  generatedAt: number; accounts: number; disabledFeatureData: DisabledFeatureData; exceptions: HealthException[]; truncated: boolean; unknown: HealthUnknown[]; rooms: { pending: number };
}
/** Personal tasks waiting for a work account, and which providers a user currently has an active sign-in session for. */
/** Stored rows that belong to features this build does not include (tolerated, never served). */
export interface DisabledFeatureData { connections: number; installations: number; agents: number }
export interface PersonalHealthPort {
  waitingForAccount(): Array<{ userId: string; requestId: string; providers: readonly string[]; since?: number }>;
  activeAuthProviders(userId: string, now: number): ReadonlySet<string>;
}
const LINKS: Record<ExceptionKind, string> = {
  connection_attention: "#health/diagnostics", delivery_failed: "#health/runs", routine_stopped: "#health/schedules", task_waiting_expired: "#health/runs", repository_bindings_dropped: "#agents",
};

export function openTenantRegistry(paths: VoxLoomPaths, accountId: string): { registry: Registry | null; reason: string | null } {
  let file: string | null;
  try { file = tenantRegistryFile(paths, accountId); } catch { return { registry: null, reason: "registry_unsafe" }; }
  if (file === null) {
    // No registry yet means nothing to report; a file that exists but cannot be used is unknown.
    try { return existsSync(join(paths.root, "users", accountId, "registry.sqlite")) ? { registry: null, reason: "registry_unsafe" } : { registry: null, reason: null }; }
    catch { return { registry: null, reason: "registry_unsafe" }; }
  }
  const registry = Registry.openReadOnly(file);
  return registry === null ? { registry: null, reason: "registry_unreadable" } : { registry, reason: null };
}

export function collectPlatformHealth(input: { accounts: Pick<AccountStore, "listUsers">; paths: VoxLoomPaths; personal?: PersonalHealthPort; now?: number; host?: Registry }): PlatformHealth {
  const now = input.now ?? Date.now();
  const users = input.accounts.listUsers().filter(user => user.enabled)
    .sort((a, b) => (a.displayName || a.username).localeCompare(b.displayName || b.username) || a.userId.localeCompare(b.userId));
  const unknown: HealthUnknown[] = [];
  const all: HealthException[] = [];
  let pending = 0;
  const disabledData: DisabledFeatureData = { connections: 0, installations: 0, agents: 0 };
  let waiting: ReturnType<PersonalHealthPort["waitingForAccount"]> | null = null;
  if (input.personal !== undefined) {
    try { waiting = input.personal.waitingForAccount(); } catch { unknown.push({ accountId: "*", reason: "personal_tasks_unreadable" }); }
  }
  // R12: the platform's own registry is not a tenant; its former repository bindings are listed under the platform itself.
  if (input.host !== undefined) {
    try {
      for (const notice of repositoryBindingsNotices(input.host)) {
        all.push({ kind: "repository_bindings_dropped", accountId: "platform", accountDisplayName: "平台", objectId: notice.installationId, label: notice.text, link: LINKS.repository_bindings_dropped });
      }
    } catch { unknown.push({ accountId: "platform", reason: "registry_read_failed" }); }
  }
  for (const user of users) {
    const name = user.displayName || user.username;
    const found: HealthException[] = [];
    const add = (kind: ExceptionKind, objectId: string, label: string, since?: number) =>
      found.push({ kind, accountId: user.userId, accountDisplayName: name, objectId, label, ...(since === undefined ? {} : { since }), link: LINKS[kind] });
    const { registry, reason } = openTenantRegistry(input.paths, user.userId);
    if (reason !== null) unknown.push({ accountId: user.userId, reason });
    if (registry !== null) {
      try {
        const connections = registry.listConnections().filter(item => item.provider !== "chat");
        const providerById = new Map(connections.map(item => [item.connectionId, item.provider]));
        for (const channel of connections) {
          if (!providerEnabled(channel.provider)) { disabledData.connections++; continue; }
          if (!channel.enabled) continue;
          if (channel.healthState !== "ready") add("connection_attention", channel.connectionId, `${channel.displayName}：${channel.healthState}`, channel.healthCheckedAt);
          else if (now - channel.healthCheckedAt > HEALTH_STALE_AFTER_MS) add("connection_attention", channel.connectionId, `${channel.displayName}：状态已过期`, channel.healthCheckedAt);
        }
        for (const item of registry.listInstallations()) if (item.provider !== "chat" && !providerEnabled(providerById.get(item.connectionId) ?? item.provider)) disabledData.installations++;
        for (const agent of registry.listAgents()) {
          if ((agent.kind === "qca" && !featureEnabled("qca")) || (agent.kind === "a2a" && !featureEnabled("a2a"))
            || (agent.a2aPublished && !featureEnabled("a2a")) || (agent.pzoneAccess !== "off" && !featureEnabled("channel:pzone"))) disabledData.agents++;
        }
        const visible = new Set(registry.listInstallations().filter(item => item.provider !== "chat").map(item => item.installationId));
        for (const schedule of registry.listCodingTaskSchedules()) {
          if (!visible.has(schedule.installationId)) continue;
          if (registry.getCodingNotificationSchedule(schedule.taskId)?.status === "failed") add("delivery_failed", schedule.taskId, `任务 ${schedule.taskId.slice(0, 8)} 的通知投递失败`);
        }
        for (const routine of registry.listRoutines({ summary: true })) {
          if (!routine.enabled) continue;
          const last = registry.listAutomationJobs({ routineId: routine.routineId, limit: 1, summary: true })[0];
          if (last?.status === "failed") add("routine_stopped", routine.routineId, `${routine.displayName}：最近一次运行失败`, last.completedAt ?? last.updatedAt);
        }
        // R12: one line per conversation whose former repository bindings are no longer read.
        for (const notice of repositoryBindingsNotices(registry)) add("repository_bindings_dropped", notice.installationId, notice.text);
        // The same definition the 群接入 page uses, so the badge and the page cannot disagree.
        pending += roomsOfTenant({ registry, tenantRoot: join(input.paths.root, "users", user.userId), accountId: user.userId, accountDisplayName: name }).pending.length;
      } catch {
        unknown.push({ accountId: user.userId, reason: "registry_read_failed" });
      } finally { registry.close(); }
    }
    if (waiting !== null && input.personal !== undefined) {
      const mine = waiting.filter(item => item.userId === user.userId);
      if (mine.length > 0) {
        try {
          const active = input.personal.activeAuthProviders(user.userId, now);
          for (const item of mine) if (!item.providers.some(provider => active.has(provider)) || item.providers.length === 0) add("task_waiting_expired", item.requestId, `任务 ${item.requestId.slice(0, 8)} 在等待工作帐号，登录会话已过期或不存在`, item.since);
        } catch { unknown.push({ accountId: user.userId, reason: "personal_tasks_unreadable" }); }
      }
    }
    found.sort((a, b) => EXCEPTION_KINDS.indexOf(a.kind) - EXCEPTION_KINDS.indexOf(b.kind) || a.objectId.localeCompare(b.objectId));
    all.push(...found);
  }
  return { generatedAt: now, accounts: users.length, disabledFeatureData: disabledData, exceptions: all.slice(0, HEALTH_EXCEPTION_CAP), truncated: all.length > HEALTH_EXCEPTION_CAP, unknown, rooms: { pending } };
}

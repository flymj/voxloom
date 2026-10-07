/**
 * Operator health across accounts (operator spec §4.4). Every tenant registry is opened read-only; a tenant that cannot be
 * read is listed under `unknown`, never counted as healthy. Nothing here writes, and nothing here is derived from request input.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tenantRegistryFile } from "../chat/directory.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { readProvisionsStateRoot } from "../config/provisions.ts";
import type { AccountStore } from "../accounts/store.ts";
import { Registry } from "../storage/registry.ts";

export const HEALTH_STALE_AFTER_MS = 15_000;
export const HEALTH_EXCEPTION_CAP = 200;
export const EXCEPTION_KINDS = ["connection_attention", "delivery_failed", "routine_stopped", "task_waiting_expired"] as const;
export type ExceptionKind = (typeof EXCEPTION_KINDS)[number];
export interface HealthException { kind: ExceptionKind; accountId: string; accountDisplayName: string; objectId: string; label: string; since?: number; link: string }
export interface HealthUnknown { accountId: string; reason: string }
export interface PlatformHealth {
  generatedAt: number; accounts: number; exceptions: HealthException[]; truncated: boolean; unknown: HealthUnknown[]; rooms: { pending: number };
}
/** Personal tasks waiting for a work account, and which providers a user currently has an active sign-in session for. */
export interface PersonalHealthPort {
  waitingForAccount(): Array<{ userId: string; requestId: string; providers: readonly string[]; since?: number }>;
  activeAuthProviders(userId: string, now: number): ReadonlySet<string>;
}
const LINKS: Record<ExceptionKind, string> = {
  connection_attention: "#health/diagnostics", delivery_failed: "#health/runs", routine_stopped: "#health/schedules", task_waiting_expired: "#health/runs",
};

function tenantRegistry(paths: VoxLoomPaths, accountId: string): { registry: Registry | null; reason: string | null } {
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

export function collectPlatformHealth(input: { accounts: Pick<AccountStore, "listUsers">; paths: VoxLoomPaths; personal?: PersonalHealthPort; now?: number }): PlatformHealth {
  const now = input.now ?? Date.now();
  const users = input.accounts.listUsers().filter(user => user.enabled)
    .sort((a, b) => (a.displayName || a.username).localeCompare(b.displayName || b.username) || a.userId.localeCompare(b.userId));
  const unknown: HealthUnknown[] = [];
  const all: HealthException[] = [];
  let pending = 0;
  let waiting: ReturnType<PersonalHealthPort["waitingForAccount"]> | null = null;
  if (input.personal !== undefined) {
    try { waiting = input.personal.waitingForAccount(); } catch { unknown.push({ accountId: "*", reason: "personal_tasks_unreadable" }); }
  }
  for (const user of users) {
    const name = user.displayName || user.username;
    const found: HealthException[] = [];
    const add = (kind: ExceptionKind, objectId: string, label: string, since?: number) =>
      found.push({ kind, accountId: user.userId, accountDisplayName: name, objectId, label, ...(since === undefined ? {} : { since }), link: LINKS[kind] });
    const { registry, reason } = tenantRegistry(input.paths, user.userId);
    if (reason !== null) unknown.push({ accountId: user.userId, reason });
    if (registry !== null) {
      try {
        const connections = registry.listConnections().filter(item => item.provider !== "chat");
        for (const channel of connections) {
          if (!channel.enabled) continue;
          if (channel.healthState !== "ready") add("connection_attention", channel.connectionId, `${channel.displayName}：${channel.healthState}`, channel.healthCheckedAt);
          else if (now - channel.healthCheckedAt > HEALTH_STALE_AFTER_MS) add("connection_attention", channel.connectionId, `${channel.displayName}：状态已过期`, channel.healthCheckedAt);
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
        // A provisioned connection is one the platform applier created in this tenant; conversations on it without an active installation await assignment.
        const state = readProvisionsStateRoot(join(input.paths.root, "users", user.userId));
        const provisioned = new Set(Object.values(state?.channels ?? {}).filter(item => !item.retired).map(item => item.connectionId));
        if (provisioned.size > 0) {
          const active = new Set(registry.listInstallations().filter(item => item.state === "active" && item.enabled).map(item => item.connectionId + "\0" + item.conversationId));
          pending += registry.listDiscovered().filter(item => provisioned.has(item.connectionId) && !active.has(item.connectionId + "\0" + item.conversationId)).length;
        }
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
  return { generatedAt: now, accounts: users.length, exceptions: all.slice(0, HEALTH_EXCEPTION_CAP), truncated: all.length > HEALTH_EXCEPTION_CAP, unknown, rooms: { pending } };
}

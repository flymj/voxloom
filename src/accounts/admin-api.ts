import type { VoxLoomPaths } from "../config/paths.ts";
import { readSettings } from "../config/settings.ts";
import { runChannelUsers } from "./personal-tools/channel-cli.ts";
import { z } from "zod";
import type { Registry } from "../storage/registry.ts";
import { accountFailure, accountJson, readAccountJson } from "./http.ts";
import type { AgentCatalog, CatalogRow } from "./agent-catalog.ts";
import type { AccountWorkerPool } from "./worker-manager.ts";
import { readThroughWorker, platformReadTarget } from "./platform-reads.ts";
import { GROUP_AGENT_LIMIT, type AccountGroup, type AgentGrantRef } from "./store.ts";

const invitationSchema = z.object({
  maxUses: z.number().int().min(1).max(1000).optional(),
  expiresAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
}).strict();
const groupCreateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().max(200).optional(),
}).strict();
const groupPatchSchema = groupCreateSchema.partial().strict();
const groupMembersSchema = z.object({
  userIds: z.array(z.string().min(1).max(128)).max(1000)
    .refine((ids) => new Set(ids).size === ids.length, "userIds must be unique"),
}).strict();
const groupAgentsSchema = z.object({
  agents: z.array(z.object({ ownerAccountId: z.string().min(1).max(128), agentId: z.string().min(1).max(128) }).strict()).max(GROUP_AGENT_LIMIT),
}).strict();
const emptySchema = z.object({}).strict();

export async function handleAccountAdminRequest(
  request: Request,
  registry: Registry,
  options: { paths?: VoxLoomPaths; onAccountDisabled?: (userId: string) => void; onGroupMembersChanged?: (groupId: string) => void; catalog?: AgentCatalog; health?: () => unknown; rooms?: () => unknown; workers?: AccountWorkerPool } = {},
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (!/^\/api\/admin\/v1\/(users|invitations|groups|agent-catalog|platform)(?:\/|$)/u.test(path)) return null;
  try {
    const accounts = registry.accounts();
    const catalog = options.catalog;
    /** Grants resolved through the catalog; an Agent that no longer exists stays visible as `missing` so the operator can drop it. */
    const grantRows = (refs: AgentGrantRef[]): Array<CatalogRow | (AgentGrantRef & { missing: true })> =>
      refs.map((ref) => catalog?.get(ref) ?? { ...ref, missing: true as const });
    const withAgents = (group: AccountGroup) => ({ ...group, agents: grantRows(accounts.listGroupAgents(group.groupId)) });
    if (path === "/api/admin/v1/platform/health") {
      if (request.method !== "GET") return accountJson(405, { code: "method_not_allowed", message: "Method not allowed." });
      return options.health === undefined ? accountJson(503, { code: "unavailable", message: "Platform health is unavailable." }) : accountJson(200, options.health());
    }
    if (path === "/api/admin/v1/platform/rooms") {
      if (request.method !== "GET") return accountJson(405, { code: "method_not_allowed", message: "Method not allowed." });
      return options.rooms === undefined ? accountJson(503, { code: "unavailable", message: "Platform rooms are unavailable." }) : accountJson(200, options.rooms());
    }
    if (path === "/api/admin/v1/platform/accounts") {
      if (request.method !== "GET") return accountJson(405, { code: "method_not_allowed", message: "Method not allowed." });
      return accountJson(200, { accounts: accounts.listUsers().map(user => ({ userId: user.userId, displayName: user.displayName || user.username, enabled: user.enabled })) });
    }
    const platformRead = path.match(/^\/api\/admin\/v1\/platform\/accounts\/([^/]+)\/(.+)$/u);
    if (platformRead !== null) {
      // Read-only window onto one account: the tenant comes from the path alone and must be an existing, enabled account.
      if (request.method !== "GET") return accountJson(405, { code: "method_not_allowed", message: "Platform views are read-only." });
      const accountId = decodeURIComponent(platformRead[1]!);
      const user = accounts.getUser(accountId);
      if (user === null) return accountJson(404, { code: "not_found", message: "Account not found." });
      const target = platformReadTarget(platformRead[2]!, new URL(request.url).search);
      if (target === null) return accountJson(404, { code: "not_found", message: "Not found." });
      if (options.workers === undefined || !user.enabled) return accountJson(503, { code: "unavailable", message: "Account view is unavailable." });
      return await readThroughWorker(options.workers, accountId, target, request.signal);
    }
    if (request.method === "GET" && path === "/api/admin/v1/agent-catalog") return accountJson(200, { agents: catalog?.rows() ?? [] });
    const userRead = path.match(/^\/api\/admin\/v1\/users\/([^/]+)$/u);
    if (userRead !== null && request.method === "GET") {
      const user = accounts.getUser(decodeURIComponent(userRead[1]!));
      if (user === null) return accountJson(404, { code: "not_found", message: "Account not found." });
      // Derived from memberships only: which granted Agents this account can use and through which groups.
      const via = new Map<string, { ref: AgentGrantRef; groups: Array<{ groupId: string; name: string }> }>();
      for (const group of accounts.groupsOf(user.userId)) {
        for (const ref of accounts.listGroupAgents(group.groupId)) {
          const key = JSON.stringify([ref.ownerAccountId, ref.agentId]);
          (via.get(key) ?? via.set(key, { ref, groups: [] }).get(key)!).groups.push(group);
        }
      }
      const effectiveAgents = [...via.values()].flatMap(({ ref, groups }) => { const row = catalog?.get(ref); return row === undefined || row === null ? [] : [{ ...row, groups }]; });
      return accountJson(200, { ...user, effectiveAgents });
    }
    if (request.method === "GET" && path === "/api/admin/v1/users") {
      const settings = options.paths === undefined ? null : readSettings(options.paths);
      return accountJson(200, accounts.listUsers().map(user => ({ ...user,
        ...(settings === null ? {} : { channelTaskPermission: { mode: settings.channelTaskAccess, enabled: settings.channelTaskUsers.includes(user.userId) } }),
      })));
    }
    if (path === "/api/admin/v1/invitations") {
      if (request.method === "GET") return accountJson(200, accounts.listInvitations());
      if (request.method === "POST") {
        const body = invitationSchema.parse(await readAccountJson(request, 8 * 1024));
        return accountJson(201, accounts.createInvitation({
          ...(body.maxUses === undefined ? {} : { maxUses: body.maxUses }),
          ...(body.expiresAt === undefined ? {} : { expiresAt: body.expiresAt }),
        }));
      }
    }
    if (path === "/api/admin/v1/groups") {
      if (request.method === "GET") return accountJson(200, accounts.listGroups());
      if (request.method === "POST") {
        const body = groupCreateSchema.parse(await readAccountJson(request, 8 * 1024));
        return accountJson(201, accounts.createGroup({
          name: body.name,
          ...(body.description === undefined ? {} : { description: body.description }),
        }));
      }
    }
    const groupMembers = path.match(/^\/api\/admin\/v1\/groups\/([^/]+)\/members$/u);
    if (groupMembers !== null && request.method === "PUT") {
      const groupId = decodeURIComponent(groupMembers[1]!);
      const body = groupMembersSchema.parse(await readAccountJson(request, 128 * 1024));
      const group = accounts.setGroupMembers(groupId, body.userIds);
      options.onGroupMembersChanged?.(groupId);
      return accountJson(200, group);
    }
    const groupAgents = path.match(/^\/api\/admin\/v1\/groups\/([^/]+)\/agents$/u);
    if (groupAgents !== null && request.method === "PUT") {
      const groupId = decodeURIComponent(groupAgents[1]!);
      const body = groupAgentsSchema.parse(await readAccountJson(request, 32 * 1024));
      if (accounts.getGroup(groupId) === null) return accountJson(404, { code: "not_found", message: "Group not found." });
      // Every ref must be an existing local Agent of an enabled account: the operator picks from the catalog, never by guess.
      if (body.agents.some((ref) => catalog?.get(ref) == null)) return accountJson(400, { code: "invalid_agent", message: "One or more Agents do not exist or belong to a disabled account." });
      accounts.setGroupAgents(groupId, body.agents);
      return accountJson(200, withAgents(accounts.getGroup(groupId)!));
    }
    const groupMatch = path.match(/^\/api\/admin\/v1\/groups\/([^/]+)$/u);
    if (groupMatch !== null) {
      const groupId = decodeURIComponent(groupMatch[1]!);
      const missing = () => accountJson(404, { code: "not_found", message: "Group not found." });
      if (request.method === "GET") {
        const group = accounts.getGroup(groupId);
        return group === null ? missing() : accountJson(200, withAgents(group));
      }
      if (request.method === "PATCH") {
        const body = groupPatchSchema.parse(await readAccountJson(request, 8 * 1024));
        return accountJson(200, accounts.updateGroup(groupId, {
          ...(body.name === undefined ? {} : { name: body.name }),
          ...(body.description === undefined ? {} : { description: body.description }),
        }));
      }
      if (request.method === "DELETE") {
        if (!accounts.deleteGroup(groupId)) return missing();
        options.onGroupMembersChanged?.(groupId);
        return accountJson(200, { deleted: true });
      }
    }
    const invitation = path.match(/^\/api\/admin\/v1\/invitations\/([^/]+)\/revoke$/u);
    if (invitation !== null && request.method === "POST") {
      emptySchema.parse(await readAccountJson(request, 8 * 1024));
      accounts.revokeInvitation(decodeURIComponent(invitation[1]!));
      return accountJson(200, { revoked: true });
    }
    const permission = path.match(/^\/api\/admin\/v1\/users\/([^/]+)\/channel-task-permission$/u);
    if (permission !== null) {
      if (request.method !== "POST") return accountJson(405, { code: "method_not_allowed", message: "Method not allowed." });
      const userId = decodeURIComponent(permission[1]!);
      if (accounts.getUser(userId) === null) return accountJson(404, { code: "not_found", message: "Account not found." });
      const body = z.object({ enabled: z.boolean() }).strict().parse(await readAccountJson(request, 8 * 1024));
      if (options.paths === undefined) return accountJson(503, { code: "unavailable", message: "Channel task settings unavailable." });
      if (readSettings(options.paths).channelTaskAccess !== "allowlist") return accountJson(409, { code: "channel_access_managed", message: "Task admission is managed by bound-user rules, not an allowlist." });
      runChannelUsers({ paths: options.paths, action: body.enabled ? "add" : "remove", user: userId });
      return accountJson(200, { userId, enabled: body.enabled });
    }
    const userMatch = path.match(/^\/api\/admin\/v1\/users\/([^/]+)\/(reset-password|enable|disable)$/u);
    if (userMatch !== null && request.method === "POST") {
      const userId = decodeURIComponent(userMatch[1]!);
      if (accounts.getUser(userId) === null) return accountJson(404, { code: "not_found", message: "Account not found." });
      const action = userMatch[2];
      const body = await readAccountJson(request, 8 * 1024);
      if (action === "reset-password") {
        const { password } = z.object({ password: z.string().min(10).max(256) }).strict().parse(body);
        await accounts.resetPassword(userId, password);
        return accountJson(200, { reset: true });
      }
      emptySchema.parse(body);
      if (action === "disable") options.onAccountDisabled?.(userId);
      accounts.setUserEnabled(userId, action === "enable");
      return accountJson(200, accounts.getUser(userId));
    }
    return accountJson(404, { code: "not_found", message: "Not found." });
  } catch (error) {
    return accountFailure(error);
  }
}

import { z } from "zod";
import type { Registry } from "../storage/registry.ts";
import { accountFailure, accountJson, readAccountJson } from "./http.ts";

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
const emptySchema = z.object({}).strict();

export async function handleAccountAdminRequest(
  request: Request,
  registry: Registry,
  options: { onAccountDisabled?: (userId: string) => void; onGroupMembersChanged?: (groupId: string) => void } = {},
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (!/^\/api\/admin\/v1\/(users|invitations|groups)(?:\/|$)/u.test(path)) return null;
  try {
    const accounts = registry.accounts();
    if (request.method === "GET" && path === "/api/admin/v1/users") {
      return accountJson(200, accounts.listUsers());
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
    const groupMatch = path.match(/^\/api\/admin\/v1\/groups\/([^/]+)$/u);
    if (groupMatch !== null) {
      const groupId = decodeURIComponent(groupMatch[1]!);
      const missing = () => accountJson(404, { code: "not_found", message: "Group not found." });
      if (request.method === "GET") {
        const group = accounts.getGroup(groupId);
        return group === null ? missing() : accountJson(200, group);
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

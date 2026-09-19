import { z } from "zod";
import type { Registry } from "../storage/registry.ts";
import { accountFailure, accountJson, readAccountJson } from "./http.ts";

const invitationSchema = z.object({
  maxUses: z.number().int().min(1).max(1000).optional(),
  expiresAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
}).strict();
const emptySchema = z.object({}).strict();

export async function handleAccountAdminRequest(
  request: Request,
  registry: Registry,
  options: { onAccountDisabled?: (userId: string) => void } = {},
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (!/^\/api\/admin\/v1\/(users|invitations)(?:\/|$)/u.test(path)) return null;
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

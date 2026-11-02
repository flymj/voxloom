// Issue first, safely publish the new profile, then retire only this account's previous token.
import type { VoxLoomPaths } from "../../config/paths.ts";
import { CredentialStore } from "../../secrets/credential-store.ts";
import type { MyClient } from "../my/client.ts";
import { encodeMcpSession, parseMcpSession, validatePersonalProfile, type McpSession } from "./session.ts";
import { canonicalBridgeServer } from "./stdio.ts";

interface Issued { token?: unknown; tokenId?: unknown; accountId?: unknown; expiresAt?: unknown; scope?: unknown }

export async function establishMcpSession(
  client: MyClient, paths: VoxLoomPaths, server: string,
  persist?: (session: McpSession) => void,
): Promise<McpSession & { warning?: string }> {
  const origin = canonicalBridgeServer(server);
  if (client.origin !== origin) throw new Error("MCP origin does not match verified login");
  const before = CredentialStore.readPersonalProfile(paths.credentialsFile, origin);
  const previous = parseMcpSession(before.mcp, origin);
  let issued: Issued;
  try {
    issued = await client.request<Issued>("POST", "/api/auth/v1/tokens", { body: { scope: "mcp" } });
  } catch {
    throw new Error("未能取得 MCP 管理凭据，请确认服务已启用入站 MCP 后重新登录。");
  }
  if (issued === null || typeof issued !== "object" || typeof issued.token !== "string"
    || (issued.accountId !== undefined && issued.accountId !== client.accountId)
    || (issued.scope !== undefined && issued.scope !== "mcp")) {
    throw new Error("服务返回的 MCP 身份不符或凭据无效，请重新登录。");
  }
  const session: McpSession = {
    token: issued.token, accountId: client.accountId,
    ...(issued.tokenId === undefined ? {} : { tokenId: issued.tokenId as string }),
    ...(issued.expiresAt === undefined ? {} : { expiresAt: issued.expiresAt as number }),
  };
  const raw = encodeMcpSession(origin, session);
  if (session.expiresAt !== undefined && session.expiresAt <= Date.now()) throw new Error("服务返回的 MCP 凭据已过期，请重新登录。");
  if (persist !== undefined) persist(session);
  else {
    const next = { cookie: before.cookie, mcp: raw };
    validatePersonalProfile(origin, next);
    if (!CredentialStore.open(paths.credentialsFile).replacePersonalProfile(origin, before, next)) throw new Error("MCP profile 已更换，请重新登录。");
  }
  if (previous?.accountId === client.accountId && previous.tokenId !== undefined
    && previous.token !== session.token && previous.tokenId !== session.tokenId) {
    try { await client.request("DELETE", `/api/auth/v1/tokens/${encodeURIComponent(previous.tokenId)}`); }
    catch { return { ...session, warning: "新登录已保存，但旧 MCP 凭据的远端吊销未确认。" }; }
  }
  return session;
}

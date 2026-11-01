// Completes a successful `voxloom login` with the personal MCP credential. The browser-style session
// keeps working for existing commands; the MCP credential is what the stdio bridge and remote hosts use.
import type { VoxLoomPaths } from "../../config/paths.ts";
import type { MyClient } from "../my/client.ts";
import { writeMcpSession, type McpSession } from "./session.ts";

const TOKEN = /^vlu_[A-Za-z0-9_-]{43}$/u;

interface Issued {
  token?: unknown;
  tokenId?: unknown;
  accountId?: unknown;
  expiresAt?: unknown;
}

/**
 * Issues and stores the `mcp`-scoped credential for the signed-in account. A failure is reported with a
 * stable, actionable message (never the credential or a response body) and leaves no partial profile.
 */
export async function establishMcpSession(client: MyClient, paths: VoxLoomPaths, origin: string): Promise<McpSession> {
  // Re-login rotates the credential: retire the previous one while the session is still valid.
  try {
    const { readMcpSession } = await import("./session.ts");
    const previous = readMcpSession(paths, origin);
    if (previous?.tokenId !== undefined) {
      await client.request("DELETE", `/api/auth/v1/tokens/${encodeURIComponent(previous.tokenId)}`).catch(() => undefined);
    }
  } catch { /* a missing or unreadable profile is replaced below */ }
  let issued: Issued;
  try {
    issued = await client.request<Issued>("POST", "/api/auth/v1/tokens", { body: { scope: "mcp" } });
  } catch (error) {
    const code = typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code : "unavailable";
    throw new Error(`登录成功，但未能取得 MCP 管理凭据（${code}）。请确认服务已启用入站 MCP 后重新登录。`);
  }
  if (typeof issued.token !== "string" || !TOKEN.test(issued.token)) {
    throw new Error("登录成功，但服务返回的 MCP 凭据无效；未保存任何 MCP 配置。");
  }
  const expiresAt = typeof issued.expiresAt === "number" && Number.isFinite(issued.expiresAt) && issued.expiresAt > 0
    ? issued.expiresAt : undefined;
  const accountId = typeof issued.accountId === "string" && issued.accountId !== "" && issued.accountId.length <= 128
    ? issued.accountId : undefined;
  const tokenId = typeof issued.tokenId === "string" && issued.tokenId !== "" && issued.tokenId.length <= 128
    ? issued.tokenId : undefined;
  const session: McpSession = {
    token: issued.token,
    ...(tokenId === undefined ? {} : { tokenId }),
    ...(accountId === undefined ? {} : { accountId }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
  writeMcpSession(paths, origin, session);
  return session;
}

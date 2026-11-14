// The saved personal login of one origin, read with the MCP bridge's own validation (validatePersonalProfile).
import { existsSync } from "node:fs";
import type { VoxLoomPaths } from "../config/paths.ts";
import { CredentialStore } from "../secrets/credential-store.ts";
import { validatePersonalProfile } from "./mcp-bridge/session.ts";

export interface SavedLogin { token: string; accountId: string; username: string | null; expiresAt: number | null }

/** Null when nothing is stored or the key expired; throws the bridge's relogin message for an inconsistent profile. */
export function savedLogin(paths: VoxLoomPaths, origin: string): SavedLogin | null {
  if (!existsSync(paths.credentialsFile)) return null;
  const { cookie, mcp } = validatePersonalProfile(origin, CredentialStore.readPersonalProfile(paths.credentialsFile, origin));
  if (mcp === null || (mcp.expiresAt !== undefined && mcp.expiresAt <= Date.now())) return null;
  return { token: mcp.token, accountId: mcp.accountId ?? cookie?.accountId ?? "", username: cookie?.username ?? null, expiresAt: mcp.expiresAt ?? null };
}

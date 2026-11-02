// One active personal identity per canonical origin. Legacy unbound MCP tokens require re-login.
import type { VoxLoomPaths } from "../../config/paths.ts";
import { CredentialStore, type PersonalProfile } from "../../secrets/credential-store.ts";
import type { CliSession } from "../my/session.ts";
import { canonicalBridgeServer } from "./stdio.ts";

export interface McpSession {
  /** Personal access token with the `mcp` scope. Never printed. */
  token: string;
  tokenId?: string;
  accountId?: string;
  expiresAt?: number;
}

const TOKEN = /^vlu_[A-Za-z0-9_-]{43}$/u;
const identity = (value: unknown): value is string => typeof value === "string" && value.trim() !== "" && value.length <= 128;
export const PROFILE_RELOGIN = "本地登录身份不一致或凭据无效，请重新 voxloom login (relogin_required)";

export function parseProfileCookie(raw: string | null, origin: string): CliSession | null {
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw);
    if (value.schemaVersion !== 1 || value.origin !== origin || !identity(value.accountId)
      || (value.role !== undefined && value.role !== "personal") || typeof value.username !== "string"
      || typeof value.secret !== "string" || value.secret === "" || /[\r\n\0]/u.test(value.secret)
      || typeof value.expiresAt !== "number" || !Number.isFinite(value.expiresAt)) return null;
    return value as CliSession;
  } catch { return null; }
}

/** Validates persisted origin, identity and role, including expired entries needed for logout. */
export function parseMcpSession(raw: string | null, origin: string): McpSession | null {
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw);
    if (value.origin !== origin || value.role !== "mcp" || !identity(value.accountId) || !TOKEN.test(value.token)
      || typeof value.token !== "string" || (value.tokenId !== undefined && !identity(value.tokenId))
      || (value.expiresAt !== undefined && (typeof value.expiresAt !== "number" || !Number.isFinite(value.expiresAt) || value.expiresAt <= 0))) return null;
    return { token: value.token, accountId: value.accountId,
      ...(value.tokenId === undefined ? {} : { tokenId: value.tokenId }),
      ...(value.expiresAt === undefined ? {} : { expiresAt: value.expiresAt }) };
  } catch { return null; }
}

export function encodeMcpSession(server: string, session: McpSession): string {
  const origin = canonicalBridgeServer(server);
  const raw = JSON.stringify({ ...session, origin, role: "mcp" });
  if (parseMcpSession(raw, origin) === null) throw new Error("the MCP credential identity is invalid");
  return raw;
}

export function validatePersonalProfile(origin: string, profile: PersonalProfile): { cookie: CliSession | null; mcp: McpSession | null } {
  if (canonicalBridgeServer(origin) !== origin) throw new Error(PROFILE_RELOGIN);
  const cookie = parseProfileCookie(profile.cookie, origin), mcp = parseMcpSession(profile.mcp, origin);
  if ((profile.cookie !== null && cookie === null) || (profile.mcp !== null && mcp === null)
    || (cookie !== null && mcp !== null && cookie.accountId !== mcp.accountId)) throw new Error(PROFILE_RELOGIN);
  return { cookie, mcp };
}

export function writeMcpSession(paths: VoxLoomPaths, server: string, session: McpSession): void {
  const origin = canonicalBridgeServer(server);
  CredentialStore.open(paths.credentialsFile).putMcpSession(origin, encodeMcpSession(origin, session));
}

export function readMcpSession(paths: VoxLoomPaths, server: string): McpSession | null {
  const origin = canonicalBridgeServer(server);
  const { mcp } = validatePersonalProfile(origin, CredentialStore.readPersonalProfile(paths.credentialsFile, origin));
  return mcp?.expiresAt !== undefined && mcp.expiresAt <= Date.now() ? null : mcp;
}

export function deleteMcpSession(paths: VoxLoomPaths, server: string): void {
  CredentialStore.open(paths.credentialsFile).deleteMcpSession(canonicalBridgeServer(server));
}

/** Explicit tokens must be bound to this origin; account selection always means a local profile. */
export function resolveMcpSession(paths: VoxLoomPaths, server: string, environment: Readonly<Record<string, string | undefined>> = process.env, accountId?: string): McpSession | null {
  const origin = canonicalBridgeServer(server);
  const explicit = environment.VOXLOOM_MCP_TOKEN?.trim();
  if (explicit) {
    if (accountId !== undefined) throw new Error("--account cannot be combined with VOXLOOM_MCP_TOKEN");
    if (!TOKEN.test(explicit)) throw new Error("VOXLOOM_MCP_TOKEN is not a valid MCP credential");
    if (!environment.VOXLOOM_MCP_ORIGIN || canonicalBridgeServer(environment.VOXLOOM_MCP_ORIGIN) !== origin) {
      throw new Error("VOXLOOM_MCP_ORIGIN must match --server before using VOXLOOM_MCP_TOKEN");
    }
    return { token: explicit };
  }
  const session = readMcpSession(paths, origin);
  if (session !== null && accountId !== undefined && session.accountId !== accountId) throw new Error(PROFILE_RELOGIN);
  return session;
}

/** Read-only discovery for hosts: metadata only, never environment tokens or unbound legacy entries. */
export function listMcpProfiles(paths: VoxLoomPaths): Array<{ origin: string; accountId: string; username?: string }> {
  return CredentialStore.listPersonalProfiles(paths.credentialsFile).flatMap(profile => {
    try {
      const { cookie, mcp } = validatePersonalProfile(profile.origin, profile);
      if (mcp === null || mcp.accountId === undefined || (mcp.expiresAt !== undefined && mcp.expiresAt <= Date.now())) return [];
      return [{ origin: profile.origin, accountId: mcp.accountId, ...(cookie === null ? {} : { username: cookie.username }) }];
    } catch { return []; }
  }).sort((a, b) => a.origin < b.origin ? -1 : a.origin > b.origin ? 1 : 0);
}

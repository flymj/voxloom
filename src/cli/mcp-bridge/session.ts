// The personal MCP credential shared by `voxloom login`, the CLI command domains, and the stdio bridge.
// It lives in the same protected credential store as other CLI sessions, under its own key family so
// a chat/operator session is never mistaken for an MCP credential.
import type { VoxLoomPaths } from "../../config/paths.ts";
import { CredentialStore } from "../../secrets/credential-store.ts";
import { canonicalBridgeServer } from "./stdio.ts";

export interface McpSession {
  /** Personal access token with the `mcp` scope. Never printed. */
  token: string;
  /** Server-side token id, so logout can revoke it instead of waiting for expiry. */
  tokenId?: string;
  accountId?: string;
  expiresAt?: number;
}

const TOKEN = /^vlu_[A-Za-z0-9_-]{43}$/u;

function parse(value: string | null): McpSession | null {
  if (value === null) return null;
  try {
    const parsed = JSON.parse(value) as { token?: unknown; tokenId?: unknown; accountId?: unknown; expiresAt?: unknown };
    if (typeof parsed.token !== "string" || !TOKEN.test(parsed.token)) return null;
    if (parsed.tokenId !== undefined && (typeof parsed.tokenId !== "string" || parsed.tokenId === "" || parsed.tokenId.length > 128)) return null;
    if (parsed.accountId !== undefined && (typeof parsed.accountId !== "string" || parsed.accountId === "" || parsed.accountId.length > 128)) return null;
    if (parsed.expiresAt !== undefined && (typeof parsed.expiresAt !== "number" || !Number.isFinite(parsed.expiresAt) || parsed.expiresAt <= 0)) return null;
    return {
      token: parsed.token,
      ...(parsed.tokenId === undefined ? {} : { tokenId: parsed.tokenId }),
      ...(parsed.accountId === undefined ? {} : { accountId: parsed.accountId }),
      ...(parsed.expiresAt === undefined ? {} : { expiresAt: parsed.expiresAt }),
    };
  } catch { return null; }
}

function store(paths: VoxLoomPaths): CredentialStore {
  return CredentialStore.open(paths.credentialsFile);
}

/** One MCP credential per canonical service; replacing an entry is the login/rotation path. */
export function writeMcpSession(paths: VoxLoomPaths, server: string, session: McpSession): void {
  const origin = canonicalBridgeServer(server);
  if (!TOKEN.test(session.token)) throw new Error("the MCP credential is invalid");
  if (session.accountId !== undefined && (session.accountId === "" || session.accountId.length > 128)) throw new Error("the MCP account is invalid");
  if (session.expiresAt !== undefined && (!Number.isFinite(session.expiresAt) || session.expiresAt <= 0)) throw new Error("the MCP expiry is invalid");
  store(paths).putMcpSession(origin, JSON.stringify({
    token: session.token,
    ...(session.tokenId === undefined ? {} : { tokenId: session.tokenId }),
    ...(session.accountId === undefined ? {} : { accountId: session.accountId }),
    ...(session.expiresAt === undefined ? {} : { expiresAt: session.expiresAt }),
  }));
}

export function readMcpSession(paths: VoxLoomPaths, server: string): McpSession | null {
  const origin = canonicalBridgeServer(server);
  const session = parse(store(paths).getMcpSession(origin));
  if (session === null) return null;
  // An expired entry is not usable; re-login replaces it. Do not delete here: a read may be racing a rotation.
  return session.expiresAt !== undefined && session.expiresAt <= Date.now() ? null : session;
}

export function deleteMcpSession(paths: VoxLoomPaths, server: string): void {
  store(paths).deleteMcpSession(canonicalBridgeServer(server));
}

/** The MCP credential for a bridge invocation: an explicit token wins, then the saved login profile. */
export function resolveMcpSession(paths: VoxLoomPaths, server: string, environment: Readonly<Record<string, string | undefined>> = process.env): McpSession | null {
  const explicit = environment.VOXLOOM_MCP_TOKEN?.trim();
  if (explicit !== undefined && explicit !== "") {
    if (!TOKEN.test(explicit)) throw new Error("VOXLOOM_MCP_TOKEN is not a valid MCP credential");
    return { token: explicit };
  }
  return readMcpSession(paths, server);
}

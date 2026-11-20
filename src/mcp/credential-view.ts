import type { McpServerConfig } from "../config/settings.ts";
import type { McpCredential } from "../secrets/credential-store.ts";

export type McpCredentialState = "not_needed" | "configured" | "missing" | "partial";

/** What the API shows of a server's credential. Never carries a value. */
export interface McpCredentialView {
  state: McpCredentialState;
  bearer: { configured: boolean; last4: string | null; updatedAt: number | null } | null;
  headers: Array<{ name: string; configured: boolean; last4: string | null; updatedAt: number | null }>;
  oauth: { configured: boolean; updatedAt: number | null } | null;
  env?: Array<{ name: string; configured: boolean; last4: string | null; updatedAt: number | null }>;
}

type ConfigLike = {
  transport?: "streamable-http" | "stdio" | undefined;
  auth: McpServerConfig["auth"];
  secretHeaderNames?: readonly string[] | undefined;
  secretEnvNames?: readonly string[] | undefined;
};

/** Secret-free description of how complete the stored credential is for `config`. */
export function mcpCredentialView(config: ConfigLike, credential: McpCredential | null): McpCredentialView {
  if (config.transport === "stdio") {
    const expectedEnv = config.secretEnvNames ?? [];
    if (expectedEnv.length === 0) {
      return { state: "not_needed", bearer: null, headers: [], oauth: null };
    }
    const envStored = credential?.kind === "env" ? credential : null;
    const env = expectedEnv.map((name) => {
      const stored = envStored?.env[name];
      return {
        name,
        configured: stored !== undefined,
        last4: stored === undefined ? null : envStored?.envMeta?.[name]?.last4 ?? null,
        updatedAt: stored === undefined ? null : envStored?.envMeta?.[name]?.updatedAt ?? envStored?.updatedAt ?? null,
      };
    });
    const parts = env.map((item) => item.configured);
    const state: McpCredentialState = parts.every(Boolean) ? "configured" : parts.some(Boolean) ? "partial" : "missing";
    return { state, bearer: null, headers: [], oauth: null, env };
  }
  const bearerStored = credential?.kind === "bearer" ? credential : null;
  const oauthStored = credential?.kind === "oauth" ? credential : null;
  const bearer = config.auth.kind === "bearer"
    ? { configured: bearerStored !== null, last4: bearerStored?.last4 ?? null, updatedAt: bearerStored?.updatedAt ?? null }
    : null;
  const oauth = config.auth.kind === "oauth" ? { configured: oauthStored !== null, updatedAt: oauthStored?.updatedAt ?? null } : null;
  const headers = (config.secretHeaderNames ?? []).map((name) => {
    const stored = credential?.headers?.[name];
    return {
      name,
      configured: stored !== undefined,
      last4: stored === undefined ? null : credential?.headerMeta?.[name]?.last4 ?? null,
      updatedAt: stored === undefined ? null : credential?.headerMeta?.[name]?.updatedAt ?? credential?.updatedAt ?? null,
    };
  });
  const parts = [...(bearer === null ? [] : [bearer.configured]), ...(oauth === null ? [] : [oauth.configured]), ...headers.map((header) => header.configured)];
  const state: McpCredentialState = parts.length === 0 ? "not_needed"
    : parts.every(Boolean) ? "configured"
    : parts.some(Boolean) ? "partial" : "missing";
  return { state, bearer, headers, oauth };
}

/** Whether a call can be authenticated: nothing needed, or every required part is stored. */
export function mcpCredentialComplete(config: ConfigLike, credential: McpCredential | null): boolean {
  const state = mcpCredentialView(config, credential).state;
  return state === "not_needed" || state === "configured";
}

/** Secret request headers to send with every call (empty when none). Read from the store at call time. */
export function mcpSecretHeadersOf(config: ConfigLike, credential: McpCredential | null): Record<string, string> {
  if (config.transport === "stdio") return {};
  const result: Record<string, string> = {};
  for (const name of config.secretHeaderNames ?? []) {
    const value = credential?.headers?.[name];
    if (value !== undefined) result[name] = value;
  }
  return result;
}

/** Secret env variables for a stdio MCP server (empty when none). Read from the store at call time. */
export function mcpSecretEnvOf(config: ConfigLike, credential: McpCredential | null): Record<string, string> {
  if (config.transport !== "stdio" || credential?.kind !== "env") return {};
  const result: Record<string, string> = {};
  for (const name of config.secretEnvNames ?? []) {
    const value = credential.env[name];
    if (value !== undefined) result[name] = value;
  }
  return result;
}

import { fetchDirectLoopback } from "@aerie/agent-core";
import { z } from "zod";
import { isLoopbackMcpUrl, normalizeKnowLoomMcpUrl } from "./endpoint.ts";
import {
  knowledgeProvisionSourceSchema,
  sameKnowledgeProvisionSource,
  type KnowledgeProvisionSource,
} from "./knowledge-provision-source.ts";
import { sealedSecret } from "../config/shell-secrets.ts";

const SUPERVISE_TOKEN_HEADER = "X-KnowLoom-Supervise-Token";
const TIMEOUT_MS = 5_000;
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const pendingRequests = new Map<string, { signal: AbortSignal | undefined; promise: Promise<void> }>();

const authorityIdSchema = z.string().min(1).max(512);
const principalSchema = z.string().regex(/^[A-Za-z0-9:_.-]{1,200}$/u)
  .refine(value => value !== "." && value !== "..", "principal must not be a dot segment");
const kbIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/u);
const kbIdsSchema = z.array(kbIdSchema).max(64)
  .refine((values) => new Set(values).size === values.length, "kb_ids must be unique");
const authorityResponseSchema = z.object({
  schema: z.literal("knowloom.token-authority.v1"),
  source: knowledgeProvisionSourceSchema,
  issuer: z.string().min(1).max(2_000),
  mcp_url: z.string().min(1).max(2_000),
  authority_id: authorityIdSchema,
  restricted_tokens: z.literal(true),
}).strict();
const metadataResponseSchema = z.object({
  authority_id: authorityIdSchema,
  principal: principalSchema,
  kb_ids: kbIdsSchema,
  token_sha256: z.string().regex(/^[0-9a-f]{64}$/u),
}).strict();
const platformIssueResponseSchema = z.object({
  token: z.string().min(1).max(4_096),
  principal: principalSchema,
  authority_id: authorityIdSchema,
  kb_ids: kbIdsSchema,
}).strict();
const tenantIssueResponseSchema = z.object({
  token: z.string().min(1).max(4_096),
  principal: principalSchema,
  kb_ids: kbIdsSchema,
}).strict();
const platformRevokeResponseSchema = z.object({
  revoked: z.literal(true),
  authority_id: authorityIdSchema,
}).strict();
const tenantRevokeResponseSchema = z.object({
  revoked: z.literal(true),
}).strict();

export interface KnowledgeTokenAuthority {
  source: KnowledgeProvisionSource;
  authorityId: string;
  issuerOrigin: string;
  mcpUrl: string;
}

export type KnowledgeTokenInspection =
  | { status: "found"; tokenDigest: string; kbIds: string[] }
  | { status: "absent" }
  | { status: "unavailable" };

export type KnowledgeTokenRevocation = "revoked" | "absent" | "drift" | "unavailable";

export interface KnowledgeProvisionIssuer {
  describe(source: KnowledgeProvisionSource, signal?: AbortSignal): Promise<KnowledgeTokenAuthority | null>;
  inspect(authority: KnowledgeTokenAuthority, principal: string, signal?: AbortSignal): Promise<KnowledgeTokenInspection>;
  issue(
    authority: KnowledgeTokenAuthority,
    principal: string,
    kbIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<string | null>;
  revoke(
    authority: KnowledgeTokenAuthority,
    principal: string,
    signal?: AbortSignal,
  ): Promise<KnowledgeTokenRevocation>;
}

function warn(message: string): void {
  process.stderr.write(`[voxloom] knowloom supervise: ${message}\n`);
}

function superviseConfig(): { origin: string; token: string } | null {
  const raw = (process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL ?? "").trim();
  const token = (sealedSecret("VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN") ?? "").trim();
  if (raw === "" || token === "") return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    warn("supervise URL is invalid");
    return null;
  }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") {
    warn("supervise URL must be http://127.0.0.1");
    return null;
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    warn("supervise URL must not carry credentials or query");
    return null;
  }
  return { origin: url.origin, token };
}

function supervise(accountId: string, action: "ensure" | "stop", signal?: AbortSignal): Promise<void> {
  if (!ACCOUNT_ID.test(accountId) || signal?.aborted) return Promise.resolve();
  const config = superviseConfig();
  if (config === null) return Promise.resolve();
  const path = `/v1/tenants/${accountId}/${action}`;
  const key = `${config.origin}\n${config.token}\n${path}`;
  const current = pendingRequests.get(key);
  if (current !== undefined && current.signal === signal) return current.promise;
  const promise = request(config, path, signal).finally(() => {
    if (pendingRequests.get(key)?.promise === promise) pendingRequests.delete(key);
  });
  pendingRequests.set(key, { signal, promise });
  return promise;
}

async function request(config: { origin: string; token: string }, path: string, signal?: AbortSignal): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetchDirectLoopback(`${config.origin}${path}`, {
      method: "POST",
      headers: { [SUPERVISE_TOKEN_HEADER]: config.token },
      signal: signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]),
      redirect: "error",
    });
    void response.body?.cancel().catch(() => {});
    if (!response.ok && response.status !== 404) {
      warn(`request failed with status ${response.status}`);
    }
  } catch {
    // Transport errors may include request URLs, headers, or a redirect target.
    if (!signal?.aborted) warn(controller.signal.aborted ? "request timed out" : "request unavailable");
  } finally {
    clearTimeout(timer);
  }
}

export interface SuperviseJsonResponse {
  status: number;
  body: unknown;
}

/**
 * JSON request to the tenant supervisor. Returns null when the supervisor is
 * not configured or unreachable (logged with a bounded message); never logs
 * request or response bodies because they may carry tokens.
 */
async function requestJson(
  method: "POST" | "GET" | "DELETE",
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  expectedOrigin?: string,
): Promise<SuperviseJsonResponse | null> {
  const config = superviseConfig();
  if (config === null || signal?.aborted || (expectedOrigin !== undefined && config.origin !== expectedOrigin)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const headers: Record<string, string> = { [SUPERVISE_TOKEN_HEADER]: config.token };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetchDirectLoopback(`${config.origin}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]),
      redirect: "error",
    });
    let parsed: unknown = null;
    try { parsed = await response.json(); } catch { /* empty or non-JSON body */ }
    if (!response.ok && response.status !== 404) warn(`request failed with status ${response.status}`);
    return { status: response.status, body: parsed };
  } catch {
    if (!signal?.aborted) warn(controller.signal.aborted ? "request timed out" : "request unavailable");
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function authorityPaths(source: KnowledgeProvisionSource): { authority: string; tokens: string } {
  if (source.kind === "platform") return { authority: "/v1/platform/authority", tokens: "/v1/platform/tokens" };
  const tenant = `/v1/tenants/${encodeURIComponent(source.accountId)}`;
  return { authority: `${tenant}/authority`, tokens: `${tenant}/tokens` };
}

function validAuthority(authority: KnowledgeTokenAuthority, principal?: string): boolean {
  return knowledgeProvisionSourceSchema.safeParse(authority.source).success
    && authorityIdSchema.safeParse(authority.authorityId).success
    && (principal === undefined || principalSchema.safeParse(principal).success);
}

/** Create an issuer bound to the sanitized supervisor selected by each call's environment. */
export function createKnowledgeProvisionIssuer(): KnowledgeProvisionIssuer {
  return {
    async describe(source, signal) {
      const requested = knowledgeProvisionSourceSchema.safeParse(source);
      const config = superviseConfig();
      if (!requested.success || config === null || signal?.aborted) return null;
      const result = await requestJson("GET", authorityPaths(requested.data).authority, undefined, signal);
      if (result === null || result.status !== 200) return null;
      const parsed = authorityResponseSchema.safeParse(result.body);
      if (!parsed.success || !sameKnowledgeProvisionSource(parsed.data.source, requested.data)) return null;
      const mcpUrl = normalizeKnowLoomMcpUrl(parsed.data.mcp_url);
      if (mcpUrl === null) return null;
      return {
        source: requested.data,
        authorityId: parsed.data.authority_id,
        issuerOrigin: config.origin,
        mcpUrl,
      };
    },

    async inspect(authority, principal, signal) {
      if (!validAuthority(authority, principal) || signal?.aborted) return { status: "unavailable" };
      const query = new URLSearchParams({ authority_id: authority.authorityId });
      const path = `${authorityPaths(authority.source).tokens}/${encodeURIComponent(principal)}/metadata?${query}`;
      const result = await requestJson("GET", path, undefined, signal, authority.issuerOrigin);
      if (result === null) return { status: "unavailable" };
      if (result.status === 404) return { status: "absent" };
      if (result.status !== 200) return { status: "unavailable" };
      const parsed = metadataResponseSchema.safeParse(result.body);
      if (!parsed.success || parsed.data.authority_id !== authority.authorityId || parsed.data.principal !== principal) {
        return { status: "unavailable" };
      }
      return {
        status: "found",
        tokenDigest: parsed.data.token_sha256,
        kbIds: [...parsed.data.kb_ids],
      };
    },

    async issue(authority, principal, kbIds, signal) {
      const allowed = kbIdsSchema.safeParse([...kbIds]);
      if (!validAuthority(authority, principal) || !allowed.success || signal?.aborted) return null;
      const result = await requestJson("POST", authorityPaths(authority.source).tokens, {
        principal,
        kb_ids: allowed.data,
        expected_authority_id: authority.authorityId,
      }, signal, authority.issuerOrigin);
      if (result === null || (result.status !== 200 && result.status !== 201)) return null;
      if (authority.source.kind === "platform") {
        const parsed = platformIssueResponseSchema.safeParse(result.body);
        if (!parsed.success || parsed.data.authority_id !== authority.authorityId || parsed.data.principal !== principal
          || parsed.data.kb_ids.length !== allowed.data.length
          || parsed.data.kb_ids.some((kbId, index) => kbId !== allowed.data[index])) {
          return null;
        }
        return parsed.data.token;
      }
      const parsed = tenantIssueResponseSchema.safeParse(result.body);
      if (!parsed.success || parsed.data.principal !== principal
        || parsed.data.kb_ids.length !== allowed.data.length
        || parsed.data.kb_ids.some((kbId, index) => kbId !== allowed.data[index])) {
        return null;
      }
      return parsed.data.token;
    },

    async revoke(authority, principal, signal) {
      if (!validAuthority(authority, principal) || signal?.aborted) return "unavailable";
      const query = new URLSearchParams({ authority_id: authority.authorityId });
      const path = `${authorityPaths(authority.source).tokens}/${encodeURIComponent(principal)}?${query}`;
      const result = await requestJson("DELETE", path, undefined, signal, authority.issuerOrigin);
      if (result === null) return "unavailable";
      if (result.status === 404) return "absent";
      if (result.status === 409) return "drift";
      if (result.status !== 200) return "unavailable";
      if (authority.source.kind === "account") {
        return tenantRevokeResponseSchema.safeParse(result.body).success ? "revoked" : "unavailable";
      }
      const parsed = platformRevokeResponseSchema.safeParse(result.body);
      return parsed.success && parsed.data.authority_id === authority.authorityId ? "revoked" : "unavailable";
    },
  };
}

/** Issues (or replaces) a KB-allowlisted token for `principal`; null when unavailable or refused. */
export async function issueKnowLoomTenantToken(
  accountId: string,
  principal: string,
  kbIds: readonly string[] | "*",
  signal?: AbortSignal,
): Promise<string | null> {
  if (!ACCOUNT_ID.test(accountId)) return null;
  const result = await requestJson(
    "POST", `/v1/tenants/${accountId}/tokens`, { principal, kb_ids: kbIds === "*" ? "*" : [...kbIds] }, signal,
  );
  if (result === null || result.status !== 201) return null;
  const token = typeof result.body === "object" && result.body !== null
    ? (result.body as { token?: unknown }).token : undefined;
  return typeof token === "string" && token !== "" ? token : null;
}

/** True when the principal's token is gone at the source (revoked now or already absent). */
export async function revokeKnowLoomTenantToken(
  accountId: string,
  principal: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!ACCOUNT_ID.test(accountId)) return false;
  const result = await requestJson(
    "DELETE", `/v1/tenants/${accountId}/tokens/${encodeURIComponent(principal)}`, undefined, signal,
  );
  return result !== null && (result.status === 200 || result.status === 404);
}

export function ensureKnowLoomTenant(accountId: string, signal?: AbortSignal): Promise<void> {
  return supervise(accountId, "ensure", signal);
}

export function stopKnowLoomTenant(accountId: string, signal?: AbortSignal): Promise<void> {
  return supervise(accountId, "stop", signal);
}

export { isLoopbackMcpUrl };

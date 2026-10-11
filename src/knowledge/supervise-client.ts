import { fetchDirectLoopback } from "@aerie/agent-core";
import { isLoopbackMcpUrl } from "./endpoint.ts";
import { sealedSecret } from "../config/shell-secrets.ts";

const SUPERVISE_TOKEN_HEADER = "X-KnowLoom-Supervise-Token";
const TIMEOUT_MS = 5_000;
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const pendingRequests = new Map<string, { signal: AbortSignal | undefined; promise: Promise<void> }>();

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
): Promise<SuperviseJsonResponse | null> {
  const config = superviseConfig();
  if (config === null || signal?.aborted) return null;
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

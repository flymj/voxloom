import { fetchDirectLoopback } from "@aerie/agent-core";
import { isLoopbackMcpUrl } from "./endpoint.ts";

const SUPERVISE_TOKEN_HEADER = "X-KnowLoom-Supervise-Token";
const TIMEOUT_MS = 5_000;
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const pendingRequests = new Map<string, { signal: AbortSignal | undefined; promise: Promise<void> }>();

function warn(message: string): void {
  process.stderr.write(`[voxloom] knowloom supervise: ${message}\n`);
}

function superviseConfig(): { origin: string; token: string } | null {
  const raw = (process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL ?? "").trim();
  const token = (process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN ?? "").trim();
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

export function ensureKnowLoomTenant(accountId: string, signal?: AbortSignal): Promise<void> {
  return supervise(accountId, "ensure", signal);
}

export function stopKnowLoomTenant(accountId: string, signal?: AbortSignal): Promise<void> {
  return supervise(accountId, "stop", signal);
}

export { isLoopbackMcpUrl };

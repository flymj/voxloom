/**
 * Model access for the agent-executor without any provider key on its disk.
 *
 * The Runtime resolves provider connections synchronously and captures them once, so a token that rotates over
 * the link cannot be handed to it directly. Instead the executor runs a loopback relay: the Runtime talks to the
 * relay with a per-process random secret (memory only), and the relay forwards `/p/<provider>/...` to the console
 * LLM proxy with the CURRENT proxy token, fetched lazily over the link (`model.token`) and refreshed once when
 * the proxy answers 401. Neither the proxy token nor the relay secret is ever written to disk.
 *
 * The existing `provisionModelProviderConnection` mechanism (RuntimeHost) is reused unchanged: it reads
 * VOXLOOM_LLM_PROXY_URL / VOXLOOM_LLM_PROXY_TOKEN once at start, so {@link bindRuntimeProxyEnvironment} points
 * those at the relay for the duration of `RuntimeHost.start`.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { forwardModelResponseBody, hostOnly, logUpstreamFetchFailure } from "../runtime/model-response-body.ts";

export interface ModelRelay {
  /** Loopback origin the Runtime should treat as the LLM proxy. */
  readonly url: string;
  /** Per-process secret the Runtime presents to the relay (memory only). */
  readonly secret: string;
  stop(): void;
}

export interface ModelRelayOptions {
  /**
   * Fetches the console LLM proxy's CURRENT origin and a fresh token from the parent (`model.token`). Called lazily,
   * and again after an upstream 401 or connection failure, so a proxy that moved is followed. The origin must be
   * loopback http; anything else is refused here too.
   */
  fetchToken: () => Promise<{ token: string; url: string }>;
  fetchImpl?: typeof fetch;
}

/** Same rule the parent applies before sending: http, loopback host, explicit port, no path. */
export const LOOPBACK_ORIGIN = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):[1-9][0-9]{0,4}$/u;
const ROUTE = /^\/(?:p|u)\/[A-Za-z0-9._-]{1,128}\/[A-Za-z0-9._\-/]*$/u;
const FORWARDED_REQUEST_HEADERS = ["content-type", "accept", "anthropic-version", "anthropic-beta", "user-agent", "x-opencode-session"];
const FORWARDED_RESPONSE_HEADERS = ["content-type", "retry-after", "x-request-id", "request-id"];

const fail = (status: number, code: string): Response => Response.json({ error: { message: code, type: "relay_error" } }, { status });

function sameSecret(supplied: string | null, expected: string): boolean {
  if (supplied === null) return false;
  const a = Buffer.from(supplied), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function startModelRelay(options: ModelRelayOptions): ModelRelay {
  const doFetch = options.fetchImpl ?? fetch;
  const secret = randomBytes(32).toString("hex");
  let current: { token: string; url: string } | null = null;
  let inflight: Promise<{ token: string; url: string }> | null = null;

  const currentTarget = (): Promise<{ token: string; url: string }> => {
    if (current !== null) return Promise.resolve(current);
    inflight ??= options.fetchToken().then((value) => {
      if (!LOOPBACK_ORIGIN.test(value.url) || value.token === "") throw new Error("model_token_unavailable");
      current = { token: value.token, url: value.url }; return current;
    }).finally(() => { inflight = null; });
    return inflight;
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // Model streams can stay silent longer than the provider's ~30 s ping interval (adaptive thinking sends no deltas).
    // Bun's default 10 s idle timeout would reset them; stream liveness is owned by agent-core's per-read
    // `readWithIdleTimeout` (request.timeout), so this hop never times out on idleness.
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/iu, "") ?? request.headers.get("x-api-key");
      if (!sameSecret(supplied, secret)) return fail(401, "relay_unauthorized");
      if (request.method !== "POST" || !ROUTE.test(url.pathname) || url.pathname.includes("..")) return fail(404, "relay_route_unknown");
      const body = await request.arrayBuffer();
      const headers = new Headers();
      for (const name of FORWARDED_REQUEST_HEADERS) { const value = request.headers.get(name); if (value !== null) headers.set(name, value); }
      const send = async (target: { token: string; url: string }): Promise<Response> => {
        headers.set("authorization", `Bearer ${target.token}`);
        return await doFetch(`${target.url}${url.pathname}${url.search}`, { method: "POST", headers, body, redirect: "manual", signal: request.signal });
      };
      let used: { token: string; url: string };
      try { used = await currentTarget(); } catch { return fail(503, "model_token_unavailable"); }
      let response: Response | null = null;
      try { response = await send(used); } catch { /* proxy may have moved: refresh below */ }
      if (response === null || response.status === 401) {
        // Stale token or moved proxy. Only the first caller to see it drops the target; later callers reuse the replacement.
        if (current === used) current = null;
        try { used = await currentTarget(); } catch { return fail(503, "model_token_unavailable"); }
        void response?.body?.cancel();
        try { response = await send(used); } catch (error) { logUpstreamFetchFailure({ hop: "executor-relay", baseUrlHost: hostOnly(used.url) }, error); return fail(502, "model_proxy_unreachable"); }
      }
      if (response.status >= 300 && response.status < 400) return fail(502, "model_proxy_redirected");
      const out = new Headers();
      for (const name of FORWARDED_RESPONSE_HEADERS) { const value = response.headers.get(name); if (value !== null) out.set(name, value); }
      return new Response(forwardModelResponseBody(response, { hop: "executor-relay", baseUrlHost: hostOnly(used.url) }), { status: response.status, statusText: response.statusText, headers: out });
    },
  });
  server.unref();
  return { url: `http://127.0.0.1:${server.port}`, secret, stop: () => { void server.stop(true); } };
}

/**
 * Runs `start` (RuntimeHost.start) with the Runtime's proxy environment pointing at the relay, then restores it,
 * so neither value is inherited by commands the Runtime later spawns.
 */
export async function bindRuntimeProxyEnvironment<T>(relay: ModelRelay, start: () => Promise<T>): Promise<T> {
  const previous = { url: process.env.VOXLOOM_LLM_PROXY_URL, token: process.env.VOXLOOM_LLM_PROXY_TOKEN };
  process.env.VOXLOOM_LLM_PROXY_URL = relay.url;
  process.env.VOXLOOM_LLM_PROXY_TOKEN = relay.secret;
  try { return await start(); }
  finally {
    if (previous.url === undefined) delete process.env.VOXLOOM_LLM_PROXY_URL; else process.env.VOXLOOM_LLM_PROXY_URL = previous.url;
    if (previous.token === undefined) delete process.env.VOXLOOM_LLM_PROXY_TOKEN; else process.env.VOXLOOM_LLM_PROXY_TOKEN = previous.token;
  }
}

import { promises as dns } from "node:dns";

// Bun's network stack prefers IPv6 whenever a host publishes AAAA records and
// honors neither node:dns setDefaultResultOrder nor the net.connect lookup
// hook (verified empirically on this platform). DingTalk's OpenAPI security
// whitelist sees that IPv6 egress, so on dual-stack machines every outbound
// card/message call fails 403 while the inbound Stream WebSocket keeps
// working. This transport pins outbound DingTalk traffic to the IPv4 record:
// Bun fetch rewrites the connect address while keeping the Host header and
// TLS SNI on the original hostname.
export interface DingTalkFetch {
  (url: string, init: {
    method: string;
    headers: Record<string, string>;
    body: string | Uint8Array;
    /** Aborting it cancels the call; before dispatch it guarantees nothing is sent. */
    signal?: AbortSignal;
  }): Promise<{ status: number; text(): Promise<string> }>;
}

/**
 * Thrown when a call is aborted before the request was handed to fetch (for
 * example while DNS is still resolving): nothing reached DingTalk.
 */
export class DingTalkNotSentError extends Error {
  readonly code = "ENOTSENT";
  constructor(message: string) {
    super(message);
    this.name = "DingTalkNotSentError";
  }
}

let resolvedIpv4: string | null | undefined;

export type Ipv4Resolver = (hostname: string) => Promise<string | null>;

async function ipv4Address(
  hostname: string,
  resolver: Ipv4Resolver,
): Promise<string | null> {
  if (resolver === defaultIpv4Resolver && resolvedIpv4 !== undefined) {
    return resolvedIpv4;
  }
  const address = await resolver(hostname);
  // Only a real answer is cached: one failed lookup must not pin every later
  // call of this process to the unpinned (possibly IPv6) route.
  if (resolver === defaultIpv4Resolver && address !== null) resolvedIpv4 = address;
  return address;
}

const defaultIpv4Resolver: Ipv4Resolver = async (hostname) => {
  try {
    const addresses = await dns.lookup(hostname, { family: 4, all: true });
    return addresses[0]?.address ?? null;
  } catch {
    return null;
  }
};

/** Test hook: invalidate the cached DNS answer. */
export function resetDingTalkIpv4Cache(): void {
  resolvedIpv4 = undefined;
}

/** Exposed for tests: the exact URL a request would hit. */
export async function ipv4RewrittenUrl(url: string): Promise<string> {
  const host = new URL(url).hostname;
  const address = await ipv4Address(host, defaultIpv4Resolver);
  return address === null ? url : url.replace(host, address);
}

export function createDingTalkFetch(
  base: typeof fetch = fetch,
  resolver: Ipv4Resolver = defaultIpv4Resolver,
  timeoutMs = 30_000,
): DingTalkFetch {
  return async (url, init) => {
    const hostname = new URL(url).hostname;
    // Every DingTalk call is awaited inside a conversation lane; an
    // unbounded network stall would wedge the whole lane, so the transport
    // always carries a deadline. It starts before DNS: a stalled lookup is
    // part of the call, and an abort during it means nothing is ever sent.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    // The caller's signal keeps working after headers arrive (body reads).
    const signal = init.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, init.signal]);
    try {
      const address = await new Promise<string | null>((resolve, reject) => {
        const notSent = () => reject(new DingTalkNotSentError("DingTalk request was not sent: aborted while resolving its address"));
        if (signal.aborted) return notSent();
        signal.addEventListener("abort", notSent, { once: true });
        ipv4Address(hostname, resolver).then(resolve, () => resolve(null))
          .finally(() => signal.removeEventListener("abort", notSent));
      });
      if (signal.aborted) throw new DingTalkNotSentError("DingTalk request was not sent: aborted before dispatch");
      if (address === null) {
        const response = await base(url, {
          method: init.method,
          headers: init.headers,
          body: init.body,
          signal,
        });
        return { status: response.status, text: () => response.text() };
      }
      const response = await base(url.replace(hostname, address), {
        method: init.method,
        headers: { ...init.headers, host: hostname },
        body: init.body,
        signal,
        // Bun >= 1.4.1 stopped using a custom Host header as the TLS server
        // name (security hardening), which breaks certificate verification
        // for this IP-literal URL (ERR_TLS_CERT_ALTNAME_INVALID). Pin the
        // verification name back to the hostname; Bun <= 1.3 ignores the
        // option and keeps verifying via the Host header, so both work.
        tls: { servername: hostname },
      } as Parameters<typeof fetch>[1]);
      return { status: response.status, text: () => response.text() };
    } finally {
      clearTimeout(timer);
    }
  };
}

export const DINGTALK_TOKEN_URL =
  "https://api.dingtalk.com/v1.0/oauth2/accessToken";

export const DINGTALK_OAPI_BASE = "https://oapi.dingtalk.com";

export interface DingTalkAccessTokenInput {
  clientId: string;
  clientSecret: string;
}

// The stream SDK's own gettoken endpoint is a legacy GET; voxloom uses the
// OpenAPI token endpoint so every outbound call shares the IPv4 transport.
export async function fetchDingTalkAccessToken(
  input: DingTalkAccessTokenInput,
  transport: DingTalkFetch = createDingTalkFetch(),
): Promise<string> {
  const response = await transport(DINGTALK_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      appKey: input.clientId,
      appSecret: input.clientSecret,
    }),
  });
  const text = await response.text();
  let payload: { accessToken?: unknown };
  try {
    payload = JSON.parse(text) as { accessToken?: unknown };
  } catch {
    payload = {};
  }
  const token = String(payload.accessToken ?? "").trim();
  if (response.status !== 200 || token === "") {
    throw new Error(
      `DingTalk access token request failed with status ${response.status}`,
    );
  }
  return token;
}

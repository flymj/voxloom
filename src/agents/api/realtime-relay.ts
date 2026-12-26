/**
 * `GET /providers/:providerId/realtime`: a realtime (voice) session with a configured model provider. The engine opens the provider's
 * WebSocket with the key it already keeps and passes text frames both ways, so an app can hold a call without ever being given the key.
 */
import type { ServerWebSocket } from "bun";

export const REALTIME_PROTOCOLS = ["openai", "qwen"] as const;
export type RealtimeProtocol = (typeof REALTIME_PROTOCOLS)[number];

/** Where a provider's realtime endpoint is: always on the origin its key was given for. */
export function realtimeUrl(baseUrl: string, protocol: RealtimeProtocol, model: string): string {
  const url = new URL(baseUrl);
  const path = url.pathname.replace(/\/+$/u, "");
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  url.pathname = protocol === "qwen" ? "/api-ws/v1/realtime" : `${path}${/\/v\d+$/u.test(path) ? "" : "/v1"}/realtime`;
  url.search = `?model=${encodeURIComponent(model)}`;
  return url.href;
}

/** Bun's WebSocket, unlike its `fetch`, does not read the proxy variables. */
export function realtimeProxy(target: string, env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  const { protocol, hostname } = new URL(target);
  const host = hostname.replace(/^\[|\]$/gu, "");
  if (host === "localhost" || host === "::1" || /^127\./u.test(host)) return undefined;
  const direct = (env.NO_PROXY ?? env.no_proxy ?? "").split(",").map((item) => item.trim().toLowerCase().replace(/^\*?\./u, "").replace(/:\d+$/u, "")).filter(Boolean);
  if (direct.some((item) => item === "*" || host === item || host.endsWith(`.${item}`))) return undefined;
  const value = protocol === "wss:" ? env.HTTPS_PROXY ?? env.https_proxy ?? env.ALL_PROXY ?? env.all_proxy : env.HTTP_PROXY ?? env.http_proxy ?? env.ALL_PROXY ?? env.all_proxy;
  return value !== undefined && /^https?:\/\//iu.test(value) ? value : undefined;
}

export interface RealtimeTarget {
  url: string;
  apiKey: string;
  /** Whether the caller may still use the provider; asked again while the session is open. */
  allowed(): boolean;
}
export interface RealtimeSocketData { kind: "realtime"; target: RealtimeTarget; upstream?: WebSocket; early: string[]; checkedAt: number; ended: boolean }
type Client = ServerWebSocket<RealtimeSocketData>;

export const REALTIME_MESSAGE_MAX_BYTES = 1024 * 1024;
/** The session ended because the provider did not open it: this plus the HTTP status it answered with, or this alone when it could not be reached. */
export const REALTIME_REFUSED = 4_000;
const REALTIME_REVOKED = 4_900;
const EARLY_MAX = 64;
const BACKLOG_MAX_BYTES = 8 * 1024 * 1024;
const RECHECK_MS = 5_000;

const targets = new WeakMap<Request, RealtimeTarget>();
/** Set by the route once the caller is allowed; the listener that owns the connection takes it and upgrades. */
export const offerRealtime = (request: Request, target: RealtimeTarget): void => { targets.set(request, target); };
export function takeRealtime(request: Request): RealtimeSocketData | null {
  const target = targets.get(request);
  if (target === undefined) return null;
  targets.delete(request);
  return { kind: "realtime", target, early: [], checkedAt: Date.now(), ended: false };
}

const headersOf = (target: RealtimeTarget): Record<string, string> => (target.apiKey === "" ? {} : { authorization: `Bearer ${target.apiKey}` });

/** The status behind a refused handshake, which a WebSocket does not tell. */
async function refusal(target: RealtimeTarget): Promise<number> {
  try {
    const response = await fetch(target.url.replace(/^ws/u, "http"), { headers: headersOf(target), redirect: "manual", signal: AbortSignal.timeout(5_000) });
    void response.body?.cancel();
    return response.status >= 400 && response.status < 600 ? response.status : 0;
  } catch { return 0; }
}

function end(client: Client, code: number, reason = ""): void {
  if (client.data.ended) return;
  client.data.ended = true;
  try { client.data.upstream?.close(); } catch { /* already closed */ }
  client.close(code, reason);
}

export const realtimeSocket = {
  open(client: Client): void {
    const { target } = client.data;
    const proxy = realtimeProxy(target.url);
    let upstream: WebSocket;
    // Bun's WebSocket takes headers and a proxy; the DOM type does not know them.
    try { upstream = new WebSocket(target.url, { headers: headersOf(target), ...(proxy === undefined ? {} : { proxy }) } as unknown as string[]); }
    catch { end(client, REALTIME_REFUSED); return; }
    client.data.upstream = upstream;
    let opened = false;
    upstream.onopen = () => {
      opened = true;
      if (client.data.ended) { upstream.close(); return; }
      for (const text of client.data.early.splice(0)) upstream.send(text);
    };
    upstream.onmessage = ({ data }) => {
      if (client.data.ended) return;
      client.send(typeof data === "string" ? data : Buffer.from(data as ArrayBuffer).toString("utf8"));
      if (client.getBufferedAmount() > BACKLOG_MAX_BYTES) end(client, 1013);
    };
    upstream.onerror = () => { /* close follows */ };
    upstream.onclose = ({ code, reason }) => {
      if (client.data.ended) return;
      if (!opened) { void refusal(target).then((status) => end(client, REALTIME_REFUSED + status)); return; }
      const said = target.apiKey === "" ? reason : reason.split(target.apiKey).join("[redacted]");
      end(client, code === 1000 || (code >= 3_000 && code < 4_000) ? code : 1011, Buffer.from(said, "utf8").subarray(0, 120).toString("utf8").replace(/\uFFFD$/u, ""));
    };
  },
  message(client: Client, message: string | Buffer): void {
    const { data } = client;
    if (data.ended) return;
    if (typeof message !== "string") { end(client, 1003); return; }
    if (Date.now() - data.checkedAt >= RECHECK_MS) {
      data.checkedAt = Date.now();
      if (!data.target.allowed()) { end(client, REALTIME_REVOKED, "The sign-in is not valid any more."); return; }
    }
    const { upstream } = data;
    if (upstream?.readyState === WebSocket.OPEN) {
      if (upstream.bufferedAmount > BACKLOG_MAX_BYTES) { end(client, 1013); return; }
      upstream.send(message);
    } else if (data.early.length < EARLY_MAX) data.early.push(message);
    else end(client, 1013);
  },
  close(client: Client): void {
    client.data.ended = true;
    try { client.data.upstream?.close(); } catch { /* already closed */ }
  },
};

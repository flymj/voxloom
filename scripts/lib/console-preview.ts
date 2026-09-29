import type { ConsoleBundle } from "./console-bundle.ts";

// Mirrors the production console (src/admin/console-server.ts SECURITY_HEADERS)
// so the preview is a faithful header rehearsal; only the CSP stays stricter
// here (default-src 'none' versus the production default-src 'self').
const security = {
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "cache-control": "no-store",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
};
function json(status: number, code: string, message: string) {
  return new Response(JSON.stringify({ code, message }), { status, headers: { ...security, "content-type": "application/json; charset=utf-8" } });
}
async function boundedBody(response: Response): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const part = await reader.read(); if (part.done) break;
      size += part.value.byteLength;
      if (size > 16 * 1024 * 1024) { await reader.cancel(); throw new Error("Preview response too large"); }
      chunks.push(part.value);
    }
  } finally { reader.releaseLock(); }
  const result = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}

export async function startConsolePreview(options: { upstream: string; assets: ConsoleBundle; port?: number }) {
  const upstream = new URL(options.upstream);
  if ((options.upstream !== upstream.origin && options.upstream !== upstream.origin + "/") || upstream.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(upstream.hostname) || !upstream.port || upstream.username || upstream.password || upstream.pathname !== "/" || upstream.search || upstream.hash) {
    throw new Error("Preview upstream must be a literal loopback HTTP origin with an explicit port and no credentials or path.");
  }
  if (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535)) throw new Error("Invalid preview port.");
  let origin = "";
  const server = Bun.serve({ hostname: "127.0.0.1", port: options.port ?? 0, maxRequestBodySize: 1024 * 1024, async fetch(request) {
    const url = new URL(request.url);
    if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(request.method)) return json(405, "method_not_allowed", "Method not allowed.");
    if ((request.method === "GET" || request.method === "HEAD") && ["/", "/assets/console.css", "/assets/console.js"].includes(url.pathname)) {
      const css = url.pathname.endsWith(".css"), js = url.pathname.endsWith(".js");
      const body = css ? options.assets.css : js ? options.assets.js : options.assets.html;
      return new Response(request.method === "HEAD" ? null : body, { headers: { ...security, "content-type": css ? "text/css; charset=utf-8" : js ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8" } });
    }
    if (!url.pathname.startsWith("/api/admin/v1/") && !url.pathname.startsWith("/api/auth/v1/")) return json(404, "not_found", "Not found.");
    const mutation = request.method !== "GET" && request.method !== "HEAD";
    if (mutation && request.headers.get("origin") !== origin) return json(403, "origin_rejected", "Request origin was rejected.");
    if (mutation && request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return json(415, "json_required", "JSON content type is required.");
    const abort = new AbortController();
    const cancel = () => abort.abort(); request.signal.addEventListener("abort", cancel, { once: true });
    if (request.signal.aborted) abort.abort();
    const deadline = setTimeout(cancel, 60_000); deadline.unref?.();
    try {
      const headers = new Headers({ origin: upstream.origin });
      for (const name of ["authorization", "cookie", "content-type", "accept", "x-voxloom-account-id"]) {
        const value = request.headers.get(name); if (value !== null) headers.set(name, value);
      }
      const body = mutation ? await request.arrayBuffer() : undefined;
      if (body && body.byteLength > 1024 * 1024) return json(413, "request_too_large", "Request is too large.");
      const target = new URL(upstream.origin); target.pathname = url.pathname; target.search = url.search;
      const response = await fetch(target, { method: request.method, headers, ...(body === undefined ? {} : { body }), redirect: "manual", signal: abort.signal });
      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => {});
        return json(502, "upstream_redirect_rejected", "The local Console returned an unexpected redirect.");
      }
      const bytes = await boundedBody(response);
      const resultHeaders = new Headers({ ...security, "content-type": response.headers.get("content-type") ?? "application/json" });
      for (const cookie of response.headers.getSetCookie()) resultHeaders.append("set-cookie", cookie);
      return new Response(request.method === "HEAD" || response.status === 204 || response.status === 304 ? null : bytes, { status: response.status, headers: resultHeaders });
    } catch {
      return json(502, "local_console_unavailable", "本机 Console 暂不可用，请确认原控制台已启动后重试。");
    } finally {
      clearTimeout(deadline); request.signal.removeEventListener("abort", cancel); abort.abort();
    }
  } });
  origin = server.url.origin;
  return { origin, stop: async () => { await server.stop(true); } };
}

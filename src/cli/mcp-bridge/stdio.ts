// Newline-delimited JSON-RPC over stdio, forwarded to a remote VoxLoom inbound MCP endpoint.
// This is a transport adapter only: the remote service still authorizes every operation, and the
// personal credential never appears in output, errors, or arguments.

const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const SAFE_CODE = /^[A-Za-z0-9_.:-]{1,120}$/u;

export interface StdioBridgeOptions {
  server: string;
  token: string;
  input: AsyncIterable<Uint8Array>;
  output: (line: string) => void;
  fetchImpl?: typeof fetch;
}

/** Canonical origin of a remote VoxLoom service; a path is rejected rather than silently dropped. */
export function canonicalBridgeServer(raw: string): string {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new Error("--server is not a valid address"); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("--server must be http or https");
  if (url.protocol === "http:" && !LOOPBACK.has(url.hostname.toLowerCase())) throw new Error("non-loopback addresses require https");
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || url.pathname !== "/") {
    throw new Error("--server must be a canonical origin without a path, credentials, query, or fragment");
  }
  return url.origin;
}

const errorLine = (id: unknown, code: number, message: string): string =>
  JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

export async function runStdioBridge(options: StdioBridgeOptions): Promise<void> {
  const server = canonicalBridgeServer(options.server);
  const endpoint = `${server}/api/mcp/v1`;
  const token = options.token.trim();
  if (token === "") throw new Error("an MCP credential is required");
  if (/[\r\n\0]/u.test(token)) throw new Error("the MCP credential is invalid");
  const fetcher = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const emit = (line: string) => options.output(`${line}\n`);
  const decoder = new TextDecoder();
  let buffer = "";

  const send = async (raw: string): Promise<void> => {
    let message: unknown;
    try { message = JSON.parse(raw); } catch { emit(errorLine(null, -32700, "parse_error")); return; }
    if (typeof message !== "object" || message === null || Array.isArray(message)
      || (message as { jsonrpc?: unknown }).jsonrpc !== "2.0"
      || typeof (message as { method?: unknown }).method !== "string") {
      const id = typeof message === "object" && message !== null && !Array.isArray(message)
        ? (message as { id?: unknown }).id : null;
      emit(errorLine(id, -32600, "invalid_request"));
      return;
    }
    const id = (message as { id?: unknown }).id;
    const notification = id === undefined;
    let response: Response;
    try {
      response = await fetcher(endpoint, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${token}` },
        body: raw,
      });
    } catch {
      // Transport detail may contain the endpoint or a credential-bearing URL; never pass it through.
      if (!notification) emit(errorLine(id, -32000, "bridge_transport_error"));
      return;
    }
    let text = "";
    try { text = await response.text(); } catch { text = ""; }
    if (notification) return;
    if (!response.ok) {
      let code = "bridge_upstream_error";
      try {
        const body = JSON.parse(text) as { code?: unknown; error?: { code?: unknown } };
        const candidate = typeof body.code === "string" ? body.code : typeof body.error?.code === "string" ? body.error.code : null;
        if (candidate !== null && SAFE_CODE.test(candidate)) code = candidate;
      } catch { /* non-JSON upstream error */ }
      emit(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: code, data: { http_status: response.status } } }));
      return;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { emit(errorLine(id, -32001, "invalid_upstream_response")); return; }
    // Pass through only well-formed JSON-RPC responses; the upstream id must match this request.
    const record = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    if (record === null || record.jsonrpc !== "2.0" || record.id !== id || (!("result" in record) && !("error" in record))) {
      emit(errorLine(id, -32001, "invalid_upstream_response"));
      return;
    }
    emit(JSON.stringify(record));
  };

  for await (const chunk of options.input) {
    buffer += decoder.decode(chunk, { stream: true });
    if (buffer.length > MAX_FRAME_BYTES) {
      emit(errorLine(null, -32002, "frame_too_large"));
      buffer = "";
      continue;
    }
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline === -1) break;
      const line = buffer.slice(0, newline).replace(/\r$/u, "");
      buffer = buffer.slice(newline + 1);
      if (line.trim() !== "") await send(line);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim() !== "") await send(buffer.replace(/\r$/u, ""));
}

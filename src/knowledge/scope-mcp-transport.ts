import { MCP_RESPONSE_TOO_LARGE, McpClient, McpError, type McpFetch } from "../mcp/client.ts";

// Bounded, request-fenced HTTP/SSE transport. No discovery, redirects or fallback transports.
const MAX_UPSTREAM_BYTES = 4 * 1024 * 1024;
export type ScopeFetch = (url: string, init: RequestInit) => Promise<Response>;
export type JsonObject = Record<string, unknown>;
export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export class BodyLimitError extends Error {}

export interface RequestFence {
  check(): void;
  wait<T>(operation: () => Promise<T>): Promise<T>;
}

export function requestFence(checkAuthority: () => void, signal: AbortSignal): RequestFence {
  let invalid = false;
  const check = () => {
    if (invalid) throw new Error("request fence invalidated");
    try {
      signal.throwIfAborted();
      checkAuthority();
    } catch (error) {
      // A request that has observed lost authority can never be revived by ABA.
      invalid = true;
      throw error;
    }
  };
  return {
    check,
    async wait<T>(operation: () => Promise<T>): Promise<T> {
      check();
      let abort!: () => void;
      const cancelled = new Promise<never>((_, reject) => {
        abort = () => reject(new Error("request cancelled"));
        signal.addEventListener("abort", abort, { once: true });
      });
      try {
        const value = await Promise.race([operation(), cancelled]);
        check();
        return value;
      } finally {
        signal.removeEventListener("abort", abort);
      }
    },
  };
}

function checkLength(headers: Headers, maximum: number): void {
  const length = headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximum)) {
    throw new BodyLimitError("body limit exceeded");
  }
}

/** Buffer only bounded bytes; never trust content-length and never emit upstream chunks. */
export async function readBoundedText(
  message: Request | Response, maximum: number, fence: RequestFence,
): Promise<string> {
  fence.check();
  checkLength(message.headers, maximum);
  if (!message.body) throw new Error("missing body");
  const reader = message.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let bytes = 0;
  try {
    while (true) {
      const chunk = await fence.wait(() => reader.read());
      fence.check();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maximum) throw new BodyLimitError("body limit exceeded");
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    fence.check();
    return text;
  } finally {
    // Cancellation is deliberately not awaited: a hostile stream can stall cancel().
    void reader.cancel().catch(() => {});
  }
}

/**
 * One stateless `tools/call` through the generic MCP client: no `initialize`, the response must carry exactly
 * `options.id`, notifications are skipped and anything else on the wire is rejected. The request fence guards the
 * fetch and every body chunk, and a redirected response is refused.
 */
export async function postScopeRpc(options: {
  url: string;
  token: string | null;
  id: string;
  name: string;
  args: JsonObject;
  fetchImpl: ScopeFetch;
  fence: RequestFence;
  signal: AbortSignal;
}): Promise<JsonObject> {
  const { fence } = options;
  const expectedUrl = new URL(options.url).href;
  const fencedFetch: McpFetch = async (url, init) => {
    const response = await fence.wait(() => options.fetchImpl(url, init));
    fence.check();
    if (response.redirected || (response.url && response.url !== expectedUrl)) {
      void response.body?.cancel().catch(() => {});
      throw new Error("upstream transport failed");
    }
    if (response.body === null) return response;
    const reader = response.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          fence.check();
          const chunk = await fence.wait(() => reader.read());
          fence.check();
          if (chunk.done) controller.close();
          else controller.enqueue(chunk.value);
        } catch (error) {
          void reader.cancel().catch(() => {});
          controller.error(error);
        }
      },
      cancel() {
        void reader.cancel().catch(() => {});
      },
    });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
  const token = options.token;
  const client = new McpClient({
    url: options.url,
    tokenProvider: token === null ? undefined : { header: async () => `Bearer ${token}` },
    handshake: "none",
    strictResponses: true,
    fetchImpl: fencedFetch,
    // The request deadline belongs to the caller's signal.
    timeoutMs: 300_000,
    maxResponseBytes: MAX_UPSTREAM_BYTES,
  });
  fence.check();
  let result: unknown;
  try {
    result = await client.request(
      "tools/call",
      { name: options.name, arguments: options.args },
      { id: options.id, signal: options.signal },
    );
  } catch (error) {
    if (error instanceof McpError && error.message === MCP_RESPONSE_TOO_LARGE) throw new BodyLimitError("body limit exceeded");
    throw error;
  }
  fence.check();
  if (!isObject(result)) throw new Error("invalid upstream RPC response");
  return result;
}

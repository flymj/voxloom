// Bounded, request-fenced HTTP/SSE transport. No discovery, redirects or fallback transports.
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

function rpcResult(value: unknown, id: string): JsonObject {
  if (!isObject(value) || value.jsonrpc !== "2.0" || value.id !== id
    || "error" in value || !isObject(value.result)) throw new Error("invalid upstream RPC response");
  return value.result;
}

async function readSse(response: Response, id: string, maximum: number, fence: RequestFence): Promise<JsonObject> {
  fence.check();
  checkLength(response.headers, maximum);
  if (!response.body) throw new Error("missing SSE body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  let data: string[] = [];
  let skipLf = false;
  let bytes = 0;
  try {
    while (true) {
      const chunk = await fence.wait(() => reader.read());
      fence.check();
      if (chunk.done) throw new Error("missing SSE response");
      bytes += chunk.value.byteLength;
      if (bytes > maximum) throw new BodyLimitError("body limit exceeded");
      let decoded = decoder.decode(chunk.value, { stream: true });
      if (skipLf && decoded.startsWith("\n")) decoded = decoded.slice(1);
      skipLf = false;
      if (decoded.length === 0) continue;
      skipLf = decoded.endsWith("\r");
      pending += decoded;
      let match: RegExpExecArray | null;
      while ((match = /\r\n|[\r\n]/.exec(pending)) !== null) {
        const line = pending.slice(0, match.index);
        pending = pending.slice(match.index + match[0].length);
        if (line !== "") {
          if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
          continue;
        }
        const payload = data.join("\n");
        data = [];
        if (!payload) continue; // heartbeat/comment
        const value: unknown = JSON.parse(payload);
        if (isObject(value) && value.jsonrpc === "2.0" && !("id" in value)
          && typeof value.method === "string" && !("result" in value) && !("error" in value)) continue;
        const result = rpcResult(value, id);
        fence.check();
        return result;
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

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
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18",
  };
  if (options.token !== null) headers.authorization = `Bearer ${options.token}`;
  const response = await fence.wait(() => options.fetchImpl(options.url, {
    method: "POST", headers, redirect: "error", signal: options.signal,
    body: JSON.stringify({ jsonrpc: "2.0", id: options.id, method: "tools/call", params: { name: options.name, arguments: options.args } }),
  }));
  fence.check();
  try {
    if (!response.ok || response.redirected || (response.url && response.url !== new URL(options.url).href)) {
      throw new Error("upstream transport failed");
    }
    const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    let result: JsonObject;
    if (type === "application/json") {
      const text = await readBoundedText(response, 4 * 1024 * 1024, fence);
      fence.check();
      result = rpcResult(JSON.parse(text), options.id);
    } else if (type === "text/event-stream") {
      result = await readSse(response, options.id, 4 * 1024 * 1024, fence);
      fence.check();
    } else {
      throw new Error("unsupported upstream response");
    }
    fence.check();
    return result;
  } finally {
    if (response.body && !response.body.locked) void response.body.cancel().catch(() => {});
  }
}

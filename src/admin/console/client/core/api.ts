import { ApiError, responseError, staleScope } from "./errors.ts";
import type { ScopeSnapshot } from "./scope.ts";

export type ConsolePrincipal =
  | { kind: "anonymous" }
  | { kind: "account"; readonly userId: string }
  | { kind: "operator"; readonly token: string };

export interface ApiContext extends ScopeSnapshot {
  readonly principal: ConsolePrincipal;
}

export interface ApiOptions {
  readonly method?: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly responseType?: "json" | "bytes";
  readonly body?: unknown;
  /** Multipart body (skill library upload); the browser sets the boundary content type. Exclusive with `body`. */
  readonly form?: FormData;
  /** Raw chunk upload (knowledge create wizard): sent as application/octet-stream with the chunk's hex sha256 in
   * x-content-sha256. PUT only, exclusive with `body` and `form`. */
  readonly octet?: { readonly bytes: Uint8Array; readonly sha256: string };
  readonly accountId?: string;
  readonly preserveSession?: boolean;
  readonly signal?: AbortSignal;
}

export interface ConsoleBinaryResponse {
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

export interface ApiDependencies {
  readonly fetch: (path: string, init: RequestInit) => Promise<Response>;
  readonly capture: () => ApiContext;
  readonly onRejected: (context: ApiContext, error: ApiError) => void;
}

function invalidRequest(): ApiError {
  return new ApiError(0, "invalid_request", "请求参数无效，请检查后重试。");
}

function requestTarget(path: string): { path: string; admin: boolean } {
  if (!path.startsWith("/") || path.startsWith("//") || /[\\\u0000-\u0020\u007f-\u009f#]/.test(path)) {
    throw invalidRequest();
  }
  const authPrefix = "/api/auth/v1/";
  const adminPrefix = "/api/admin/v1/";
  const auth = path.startsWith(authPrefix);
  if (!auth && path.startsWith("/api/")) throw invalidRequest();
  const target = new URL(auth ? path : "/api/admin/v1" + path, "https://console.invalid");
  if (!target.pathname.startsWith(auth ? authPrefix : adminPrefix)) throw invalidRequest();
  return { path: target.pathname + target.search, admin: !auth };
}

function snapshotContext({ assertCurrent, principal }: ApiContext): ApiContext {
  return Object.freeze({ assertCurrent, principal: Object.freeze({ ...principal }) });
}

function cancelBody(body: { cancel(): Promise<unknown> } | null | undefined): void {
  // Cleanup must not delay rejection or reflect a transport's cancellation error.
  try { void body?.cancel().catch(() => {}); } catch { /* Best effort. */ }
}

/** Bounded JSON read for our own auth endpoints' small error bodies. A body
 * over the limit cancels the stream and yields null instead of hanging the
 * rejection or buffering an unbounded payload. */
async function boundedJson(response: Response, limit: number, signal?: AbortSignal): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const decode = new TextDecoder();
  let text = "", bytes = 0;
  try {
    for (;;) {
      if (signal?.aborted) { await reader.cancel().catch(() => {}); return null; }
      const chunk = await reader.read();
      if (chunk.done) break;
      if (chunk.value) {
        // Count encoded bytes: a multi-byte body would otherwise pass several
        // times the budget before a character count tripped the cap.
        bytes += chunk.value.byteLength;
        if (bytes > limit) { await reader.cancel().catch(() => {}); return null; }
        text += decode.decode(chunk.value, { stream: true });
      }
    }
    text += decode.decode();
    return JSON.parse(text) as unknown;
  } catch {
    try { await reader.cancel().catch(() => {}); } catch { /* Best effort. */ }
    return null;
  }
}

function binaryContentType(value: string | null): string {
  // Return only a bounded MIME essence, never header parameters or a filename.
  const fallback = "application/octet-stream";
  if (!value || value.length > 255) return fallback;
  const match = /^([a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126})(?:;[ \t]*[a-z0-9!#$%&'*+.^_`|~-]+=(?:[a-z0-9!#$%&'*+.^_`|~-]+|"(?:[\x20-\x21\x23-\x5b\x5d-\x7e]|\\[\x20-\x7e])*"))*$/i.exec(value);
  return match ? match[1]!.toLowerCase() : fallback;
}

async function readBinaryResponse(response: Response, guard: () => void, signal?: AbortSignal): Promise<ConsoleBinaryResponse> {
  const limit = 16 * 1024 * 1024;
  const oversized = new ApiError(502, "response_too_large", "文件超过 16 MiB，无法下载。");
  let reader: Pick<ReadableStreamDefaultReader<Uint8Array>, "read" | "cancel" | "releaseLock"> | undefined;
  const cancelRead = () => cancelBody(reader);
  try {
    guard();
    const declared = response.headers.get("content-length");
    if (declared !== null) {
      if (!/^\d+$/.test(declared)) throw new Error();
      if (Number(declared) > limit) throw oversized;
    }
    const contentType = binaryContentType(response.headers.get("content-type"));
    const chunks: Uint8Array[] = [];
    let size = 0;
    guard();
    reader = response.body?.getReader();
    if (reader) {
      // Unblock a stalled read even when the injected transport ignores abort.
      signal?.addEventListener("abort", cancelRead, { once: true });
      while (true) {
        guard();
        const { done, value } = await reader.read();
        guard();
        if (done) break;
        if (!(value instanceof Uint8Array)) throw new Error();
        size += value.byteLength;
        if (size > limit) throw oversized;
        // Own only the bounded bytes, not a possibly larger backing buffer.
        if (value.byteLength) chunks.push(value.slice());
      }
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    guard();
    return { bytes, contentType };
  } catch (error) {
    cancelBody(reader ?? response.body);
    guard();
    if (error === oversized) throw oversized;
    if (error instanceof Error && error.name === "AbortError") throw staleScope();
    throw new ApiError(502, "invalid_response", "控制台响应格式异常，请重试。");
  } finally {
    signal?.removeEventListener("abort", cancelRead);
    try { reader?.releaseLock(); } catch { /* Best effort. */ }
  }
}

export function createConsoleApi(deps: ApiDependencies) {
  return {
    async request(path: string, options: ApiOptions = {}): Promise<unknown> {
      const context = snapshotContext(deps.capture());
      const { signal, preserveSession } = options;
      const guard = () => {
        context.assertCurrent();
        if (signal?.aborted) throw staleScope();
      };
      guard();

      const target = requestTarget(path);
      const method = options.method === undefined ? "GET" : options.method;
      const responseType = options.responseType === undefined ? "json" : options.responseType;
      if ((responseType !== "json" && responseType !== "bytes")
        || !["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(method)
        || (responseType === "bytes" && method !== "GET")) throw invalidRequest();
      const headers = new Headers();
      let body: string | FormData | Uint8Array | undefined;
      try {
        const accountId = options.accountId ?? (context.principal.kind === "account" ? context.principal.userId : undefined);
        if (accountId !== undefined) headers.set("x-voxloom-account-id", accountId);
        if (target.admin && context.principal.kind === "operator") {
          headers.set("Authorization", "Bearer " + context.principal.token);
        }
        if (options.octet !== undefined) {
          if (options.body !== undefined || options.form !== undefined || method !== "PUT" || !/^[0-9a-f]{64}$/.test(options.octet.sha256)
            || !(options.octet.bytes instanceof Uint8Array)) throw invalidRequest();
          body = options.octet.bytes;
          headers.set("Content-Type", "application/octet-stream");
          headers.set("x-content-sha256", options.octet.sha256);
        } else if (options.form !== undefined) {
          if (options.body !== undefined || method !== "POST") throw invalidRequest();
          body = options.form;
        } else if (options.body !== undefined) {
          body = JSON.stringify(options.body);
          if (body === undefined) throw invalidRequest();
          headers.set("Content-Type", "application/json");
        }
      } catch {
        guard();
        throw invalidRequest();
      }
      // The server's native RequestInit omits the browser cache option.
      const init: RequestInit & { cache: "no-store" } = {
        method, headers, credentials: "same-origin", cache: "no-store", redirect: "error",
        ...(body === undefined ? {} : { body }),
        ...(signal === undefined ? {} : { signal }),
      };

      let response: Response;
      try {
        guard();
        response = await deps.fetch(target.path, init);
      } catch (error) {
        guard();
        if (error instanceof Error && error.name === "AbortError") throw staleScope();
        throw new ApiError(0, "network_error", "无法连接控制台，请检查网络后重试。");
      }
      try { guard(); } catch (error) {
        if (responseType === "bytes") cancelBody(response.body);
        throw error;
      }

      if (response.status === 401) {
        // Admin 401s never await an untrusted body before rejecting an expired
        // session. Auth endpoints are our own server and carry the allowlisted
        // reason (wrong password) in a tiny JSON body, so those
        // are parsed within a hard size bound; anything else is cancelled.
        let payload: unknown = null;
        const type = response.headers.get("content-type") ?? "";
        if (!target.admin && type.includes("application/json")) payload = await boundedJson(response, 4096, signal);
        else cancelBody(response.body);
        const error = responseError(401, payload);
        guard();
        if (!preserveSession) deps.onRejected(context, error);
        throw error;
      }
      if (response.ok && responseType === "bytes") {
        try {
          guard();
          const binary = await readBinaryResponse(response, guard, signal);
          // The helper's resolution is another async boundary, including empty bodies.
          guard();
          return binary;
        } catch (error) {
          cancelBody(response.body);
          guard();
          throw error;
        }
      }
      if (response.ok && (response.status === 204 || method === "HEAD")) return {};

      let payload: unknown;
      try {
        guard();
        payload = await response.json();
      } catch {
        guard();
        if (response.ok) throw new ApiError(502, "invalid_response", "控制台响应格式异常，请重试。");
        payload = null;
      }
      guard();
      if (!response.ok) {
        const error = responseError(response.status, payload);
        if (response.status === 409 && error.code === "account_changed") {
          guard();
          if (!preserveSession) deps.onRejected(context, error);
        }
        throw error;
      }
      return payload;
    },
  };
}

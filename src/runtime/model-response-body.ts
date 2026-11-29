import { log } from "../observability/logger.ts";

export interface ModelStreamFailureCause {
  hop: "llm-proxy" | "executor-relay";
  name: string;
  code: string;
  local_idle_timeout: boolean;
  elapsed_ms: number;
  since_last_chunk_ms: number;
  bytes: number;
  chunks: number;
}

export interface ModelStreamContext {
  hop: "llm-proxy" | "executor-relay";
  providerId?: string;
  model?: string;
  /** Host only (no scheme, path or query). */
  baseUrlHost?: string;
  onFailure?: (cause: ModelStreamFailureCause) => void;
}

const SAFE_LABEL = /^[A-Za-z0-9_.:-]{1,64}$/u;
const label = (value: unknown): string => typeof value === "string" || typeof value === "number" ? (SAFE_LABEL.test(String(value)) ? String(value) : "unknown") : "unknown";

/** Name, code and idle-timeout flag of a read failure; never the message, which can carry URLs. */
export function describeTransportError(error: unknown): { name: string; code: string; local_idle_timeout: boolean } {
  const e = (error !== null && typeof error === "object" ? error : {}) as { name?: unknown; code?: unknown; errno?: unknown; cause?: { code?: unknown } };
  const name = label(e.name);
  const code = label(e.code ?? e.cause?.code ?? e.errno);
  return { name, code, local_idle_timeout: name === "TimeoutError" || code === "ERR_SOCKET_TIMEOUT" || code === "ETIMEDOUT_IDLE" };
}

/** Host of a URL without credentials, path or query; "unknown" when it does not parse. */
export function hostOnly(url: string | URL): string {
  try { return new URL(url).host.slice(0, 128) || "unknown"; } catch { return "unknown"; }
}

/** One structured warn line when the proxy's own upstream fetch throws (the 502 paths). */
export function logUpstreamFetchFailure(context: { hop: "llm-proxy" | "executor-relay"; providerId?: string; model?: string; baseUrlHost?: string }, error: unknown): void {
  const { name, code, local_idle_timeout } = describeTransportError(error);
  log("warn", "model-stream", "model_upstream_fetch_failed", {
    hop: context.hop, provider_id: context.providerId, model: context.model, base_url_host: context.baseUrlHost, name, code, local_idle_timeout,
  });
}

const FORWARDED_RESPONSE_HEADERS = ["content-type", "retry-after", "x-request-id", "request-id"];

/** Project only the response metadata and body consumed by the Runtime. */
export function forwardModelResponse(response: Response, context?: ModelStreamContext): Response {
  const headers = new Headers();
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = response.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return new Response(forwardModelResponseBody(response, context), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// A generic reader bridge keeps Bun's request lifecycle correct on downstream
// cancellation and preserves upstream SSE failures instead of a successful EOF.
function forwardModelResponseBody(response: Response, context?: ModelStreamContext): ReadableStream<Uint8Array> | null {
  if (response.body === null) return null;
  const reader = response.body.getReader();
  const eventStream = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() === "text/event-stream";
  const startedAt = Date.now();
  let lastChunkAt = startedAt;
  let bytes = 0;
  let chunks = 0;
  let maxGapMs = 0;
  let cancelled = false;
  let released = false;
  const release = () => {
    if (released) return;
    try { reader.releaseLock(); released = true; } catch { /* A pending read releases after cancellation settles. */ }
  };
  const failure = (error: unknown): ModelStreamFailureCause => {
    const now = Date.now();
    const cause: ModelStreamFailureCause = {
      hop: context?.hop ?? "llm-proxy", ...describeTransportError(error),
      elapsed_ms: now - startedAt, since_last_chunk_ms: now - lastChunkAt, bytes, chunks,
    };
    {
      log("warn", "model-stream", "model_stream_failed", {
        hop: cause.hop, provider_id: context?.providerId, model: context?.model, base_url_host: context?.baseUrlHost,
        name: cause.name, code: cause.code, local_idle_timeout: cause.local_idle_timeout,
        elapsed_ms: cause.elapsed_ms, since_last_chunk_ms: cause.since_last_chunk_ms, max_gap_ms: maxGapMs, bytes, chunks, status: response.status,
      });
      try { context?.onFailure?.(cause); } catch { /* observers never break the stream */ }
    }
    return cause;
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let terminal = false;
      try {
        const part = await reader.read();
        if (cancelled) return;
        if (part.done) { terminal = true; controller.close(); }
        else {
          const now = Date.now();
          maxGapMs = Math.max(maxGapMs, now - lastChunkAt);
          lastChunkAt = now; chunks += 1; bytes += part.value.byteLength;
          controller.enqueue(part.value);
        }
      } catch (error) {
        if (cancelled) return;
        terminal = true;
        const cause = failure(error);
        if (eventStream) {
          // Start a fresh event even when the last upstream line was incomplete.
          const payload = { type: "error", error: { type: "upstream_error", message: "Upstream model stream failed", voxloom_cause: cause } };
          controller.enqueue(new TextEncoder().encode(`\n\ndata: ${JSON.stringify(payload)}\n\n`));
          controller.close();
        } else controller.error(new Error("Upstream model response failed"));
      } finally {
        if (terminal) release();
      }
    },
    async cancel(reason) {
      cancelled = true;
      try { await reader.cancel(reason); }
      finally { release(); }
    },
  });
}

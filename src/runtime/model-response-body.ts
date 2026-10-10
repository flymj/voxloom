// A generic reader bridge keeps Bun's request lifecycle correct on downstream
// cancellation and preserves upstream SSE failures instead of a successful EOF.
export function forwardModelResponseBody(response: Response): ReadableStream<Uint8Array> | null {
  if (response.body === null) return null;
  const reader = response.body.getReader();
  const eventStream = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() === "text/event-stream";
  let cancelled = false;
  let released = false;
  const release = () => {
    if (released) return;
    try { reader.releaseLock(); released = true; } catch { /* A pending read releases after cancellation settles. */ }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let terminal = false;
      try {
        const part = await reader.read();
        if (cancelled) return;
        if (part.done) { terminal = true; controller.close(); }
        else controller.enqueue(part.value);
      } catch {
        if (cancelled) return;
        terminal = true;
        if (eventStream) {
          // Start a fresh event even when the last upstream line was incomplete.
          controller.enqueue(new TextEncoder().encode('\n\ndata: {"type":"error","error":{"type":"upstream_error","message":"Upstream model stream failed"}}\n\n'));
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

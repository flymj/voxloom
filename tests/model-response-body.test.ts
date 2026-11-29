import { expect, test } from "bun:test";
import { forwardModelResponse } from "../src/runtime/model-response-body.ts";
import { startModelRelay } from "../src/executor/model-connection.ts";

for (const route of ["/p/fixture/chat/completions", "/u/grant/chat/completions"]) {
  test(`executor relay preserves a socket failure after streaming begins on ${route}`, async () => {
    const disconnect = Promise.withResolvers<void>();
    const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
      return new Response(new ReadableStream<Uint8Array>({ async start(controller) {
        controller.enqueue(new TextEncoder().encode("data: partial\n\n"));
        await disconnect.promise;
        void proxy.stop(true);
      } }), { headers: { "content-type": "text/event-stream" } });
    } });
    const relay = startModelRelay({ fetchToken: async () => ({ token: "proxy-only-secret", url: proxy.url.origin }) });
    const abort = new AbortController(), timer = setTimeout(() => abort.abort(), 2_000);
    try {
      const response = await fetch(`${relay.url}${route}`, {
        method: "POST", signal: abort.signal,
        headers: { authorization: `Bearer ${relay.secret}` }, body: "{}",
      });
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: partial\n\n");
      disconnect.resolve();
      let tail = "";
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        tail += new TextDecoder().decode(part.value);
      }
      expect(tail.startsWith('\n\ndata: {"type":"error","error":{"type":"upstream_error","message":"Upstream model stream failed","voxloom_cause":{')).toBe(true);
      expect(tail.endsWith("}}}\n\n")).toBe(true);
      expect(tail).not.toContain("proxy-only-secret");
      expect(tail).not.toContain(proxy.url.origin);
    } finally {
      clearTimeout(timer); abort.abort(); disconnect.resolve(); relay.stop(); await proxy.stop(true);
    }
  });
}


test("model hops forward response status and only the allowed upstream headers", async () => {
  const response = forwardModelResponse(new Response('{"error":"busy"}', {
    status: 429,
    statusText: "Slow Down",
    headers: {
      "content-type": "application/json",
      "retry-after": "9",
      "x-request-id": "edge-request",
      "request-id": "provider-request",
      "set-cookie": "provider-cookie=private",
      "x-upstream-secret": "private",
    },
  }));
  expect(response.status).toBe(429);
  expect(response.statusText).toBe("Slow Down");
  expect(Object.fromEntries(response.headers)).toEqual({
    "content-type": "application/json",
    "retry-after": "9",
    "x-request-id": "edge-request",
    "request-id": "provider-request",
  });
  expect(await response.json()).toEqual({ error: "busy" });
});

test("cancelling a pending model response read cancels its source and releases its lock without an error frame", async () => {
  const reasons: unknown[] = [];
  const source = new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode("first")); },
    cancel(reason) { reasons.push(reason); },
  }), { headers: { "content-type": "text/event-stream" } });
  const reader = forwardModelResponse(source).body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("first");
  const pending = reader.read();
  await reader.cancel("task cancelled");
  const result = await pending;
  expect(result.done).toBe(true);
  expect(result.value).toBeUndefined();
  expect(reasons).toEqual(["task cancelled"]);
  expect(source.body!.locked).toBe(false);
});

test("non-SSE model response failures stay errors with a fixed message and release their lock", async () => {
  const source = new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.error(new Error("private upstream URL and key")); },
  }), { headers: { "content-type": "application/json" } });
  const reader = forwardModelResponse(source).body!.getReader();
  await expect(reader.read()).rejects.toThrow("Upstream model response failed");
  expect(source.body!.locked).toBe(false);
});

test("the model response bridge applies backpressure before its consumer reads", async () => {
  let reads = 0;
  const source = new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      reads += 1;
      if (reads <= 4) controller.enqueue(new Uint8Array([reads]));
    },
  }, { highWaterMark: 0 }));
  const body = forwardModelResponse(source).body!;
  await Bun.sleep(0);
  expect(reads).toBe(1);
  const reader = body.getReader();
  expect((await reader.read()).value).toEqual(new Uint8Array([1]));
  await Bun.sleep(0);
  expect(reads).toBe(2);
  await reader.cancel();
  expect(source.body!.locked).toBe(false);
});

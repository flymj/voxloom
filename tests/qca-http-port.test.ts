import { describe, expect, test } from "bun:test";

import {
  FetchQcaHttpPort,
  type QcaFetchLike,
  type QcaFetchResponse,
  type QcaHttpPort,
} from "../src/qca/http-port.ts";

const ENDPOINT = "https://api.qoder.com/api/v1/cloud";
const TOKEN = "pat_live_9tokenvalue0987654321zz";

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
  signal: AbortSignal;
}

function recorder(
  respond: (call: RecordedCall) => QcaFetchResponse | Promise<QcaFetchResponse>,
): { calls: RecordedCall[]; fetchFn: QcaFetchLike } {
  const calls: RecordedCall[] = [];
  const fetchFn: QcaFetchLike = (url, init) => {
    const call: RecordedCall = {
      url,
      method: init.method,
      headers: init.headers,
      body: init.body,
      signal: init.signal,
    };
    calls.push(call);
    return Promise.resolve(respond(call));
  };
  return { calls, fetchFn };
}

function textResponse(status: number, body: string): QcaFetchResponse {
  return { status, text: () => Promise.resolve(body), body: null };
}

function streamResponse(
  status: number,
  body: ReadableStream<Uint8Array>,
  text = "",
): QcaFetchResponse {
  return { status, text: () => Promise.resolve(text), body };
}

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

function streamOf(...frames: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(frame);
      controller.close();
    },
  });
}

async function collect(chunks: AsyncIterable<string>): Promise<string[]> {
  const received: string[] = [];
  for await (const chunk of chunks) received.push(chunk);
  return received;
}

function port(fetchFn: QcaFetchLike): FetchQcaHttpPort {
  return new FetchQcaHttpPort({ endpoint: ENDPOINT, token: TOKEN, fetchFn });
}

describe("FetchQcaHttpPort requests", () => {
  test("composes the url from endpoint and path and skips null and undefined query values", async () => {
    const { calls, fetchFn } = recorder(() => textResponse(200, "{}"));
    await port(fetchFn).send({
      method: "GET",
      path: "/sessions/sess_00oavddqqlxq8xzqrxqx/events",
      query: { limit: 50, after: null, order: undefined, filter: "a b", live: true },
      timeoutMs: 1_000,
    });
    expect(calls.map((call) => call.url)).toEqual([
      `${ENDPOINT}/sessions/sess_00oavddqqlxq8xzqrxqx/events?limit=50&filter=a+b&live=true`,
    ]);
  });

  test("omits the query string entirely when every value is absent", async () => {
    const { calls, fetchFn } = recorder(() => textResponse(200, "{}"));
    await port(fetchFn).send({
      method: "GET",
      path: "/environments",
      query: { cursor: null, limit: undefined },
      timeoutMs: 1_000,
    });
    expect(calls[0]?.url).toBe(`${ENDPOINT}/environments`);
  });

  test("carries the bearer token and adds content-type only when there is a body", async () => {
    const { calls, fetchFn } = recorder(() => textResponse(200, "{}"));
    const subject: QcaHttpPort = port(fetchFn);
    await subject.send({ method: "GET", path: "/agents", timeoutMs: 1_000 });
    await subject.send({
      method: "POST",
      path: "/sessions",
      body: { agent_id: "agent_00o8tennlspa8gg24bn9" },
      timeoutMs: 1_000,
    });
    expect(calls[0]?.headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
    expect(calls[0]?.body).toBeUndefined();
    expect(calls[1]?.headers).toEqual({
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
    });
    expect(calls[1]?.body).toBe(JSON.stringify({ agent_id: "agent_00o8tennlspa8gg24bn9" }));
    expect(calls.map((call) => call.method)).toEqual(["GET", "POST"]);
  });

  test("returns status and body as-is for success, client and server failures", async () => {
    const bodies: Record<number, string> = {
      200: '{"data":[]}',
      404: '{"error":{"type":"not_found","message":"missing"}}',
      500: "upstream exploded",
    };
    const results: Array<{ status: number; body: string }> = [];
    for (const status of [200, 404, 500]) {
      const { fetchFn } = recorder(() => textResponse(status, bodies[status] ?? ""));
      results.push(await port(fetchFn).send({ method: "GET", path: "/agents", timeoutMs: 1_000 }));
    }
    expect(results).toEqual([
      { status: 200, body: '{"data":[]}' },
      { status: 404, body: '{"error":{"type":"not_found","message":"missing"}}' },
      { status: 500, body: "upstream exploded" },
    ]);
  });

  test("rejects a non-https endpoint and an empty token at construction", () => {
    const { fetchFn } = recorder(() => textResponse(200, "{}"));
    for (const endpoint of ["http://api.qoder.com/api/v1/cloud", "api.qoder.com", ""]) {
      expect(() => new FetchQcaHttpPort({ endpoint, token: TOKEN, fetchFn }))
        .toThrow("qca endpoint must be an https url");
    }
    for (const token of ["", "   "]) {
      expect(() => new FetchQcaHttpPort({ endpoint: ENDPOINT, token, fetchFn }))
        .toThrow("qca personal access token must not be empty");
    }
  });

  test("keeps the token out of every url and out of every thrown error", async () => {
    const seen: string[] = [];
    const collectError = (run: () => unknown): void => {
      try {
        run();
      } catch (error) {
        const failure = error as Error;
        seen.push(failure.message, String(failure), String(failure.stack ?? ""));
      }
    };
    collectError(() => new FetchQcaHttpPort({ endpoint: "http://x.example", token: TOKEN }));
    collectError(() => new FetchQcaHttpPort({ endpoint: ENDPOINT, token: "" }));

    const { calls, fetchFn } = recorder(
      (call) =>
        new Promise<QcaFetchResponse>((_resolve, reject) => {
          call.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    );
    const subject = port(fetchFn);
    await subject
      .send({ method: "POST", path: "/sessions", body: { token: "unused" }, timeoutMs: 15 })
      .catch((error: Error) => {
        seen.push(error.message, String(error), String(error.stack ?? ""));
      });
    await subject.stream({ path: "/sessions/sess_x/events/stream", idleTimeoutMs: 15 })
      .catch((error: Error) => {
        seen.push(error.message, String(error), String(error.stack ?? ""));
      });

    expect(calls.length).toBe(2);
    for (const call of calls) expect(call.url).not.toContain(TOKEN);
    expect(seen.length).toBeGreaterThan(0);
    for (const text of seen) expect(text).not.toContain(TOKEN);
  });

  test("aborts and reports a request that outlives its timeout", async () => {
    const { calls, fetchFn } = recorder(
      (call) =>
        new Promise<QcaFetchResponse>((_resolve, reject) => {
          call.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    );
    await expect(port(fetchFn).send({ method: "GET", path: "/agents", timeoutMs: 20 }))
      .rejects.toThrow("qca request timed out after 20ms");
    expect(calls[0]?.signal.aborted).toBe(true);
  });
});

describe("FetchQcaHttpPort streaming", () => {
  test("asks for server sent events with the bearer token and no content-type", async () => {
    const { calls, fetchFn } = recorder(() => streamResponse(200, streamOf(encode("data: {}\n\n"))));
    const opened = await port(fetchFn).stream({
      path: "/sessions/sess_00oavddqqlxq8xzqrxqx/events/stream",
      idleTimeoutMs: 1_000,
    });
    if (!opened.ok) throw new Error("expected the stream to open");
    await collect(opened.chunks);
    expect(calls[0]?.url).toBe(`${ENDPOINT}/sessions/sess_00oavddqqlxq8xzqrxqx/events/stream`);
    expect(calls[0]?.method).toBe("GET");
    expect(calls[0]?.headers).toEqual({
      Authorization: `Bearer ${TOKEN}`,
      Accept: "text/event-stream",
    });
  });

  test("yields the supplied chunks in order and releases the reader", async () => {
    const body = streamOf(encode(": heartbeat\n\n"), encode("event: heartbeat\n"), encode("data: {}\n\n"));
    const { fetchFn } = recorder(() => streamResponse(200, body));
    const opened = await port(fetchFn).stream({ path: "/x/events/stream", idleTimeoutMs: 1_000 });
    if (!opened.ok) throw new Error("expected the stream to open");
    expect(await collect(opened.chunks)).toEqual([
      ": heartbeat\n\n",
      "event: heartbeat\n",
      "data: {}\n\n",
    ]);
    expect(body.locked).toBe(false);
  });

  test("reassembles a multi byte character split across a chunk boundary", async () => {
    const text = 'data: {"text":"分析完成"}\n\n';
    const bytes = encode(text);
    const split = text.indexOf("分") + 1 + 1;
    const body = streamOf(bytes.slice(0, split), bytes.slice(split));
    const { fetchFn } = recorder(() => streamResponse(200, body));
    const opened = await port(fetchFn).stream({ path: "/x/events/stream", idleTimeoutMs: 1_000 });
    if (!opened.ok) throw new Error("expected the stream to open");
    const received = await collect(opened.chunks);
    expect(received.join("")).toBe(text);
    expect(received.some((chunk) => chunk.includes("\uFFFD"))).toBe(false);
  });

  test("surfaces a failure status and body without reading the stream", async () => {
    let readerTaken = false;
    const body = streamOf(encode("data: {}\n\n"));
    const getReader = body.getReader.bind(body);
    Object.defineProperty(body, "getReader", {
      value: () => {
        readerTaken = true;
        return getReader();
      },
    });
    const { fetchFn } = recorder(() => streamResponse(502, body, "gateway is unwell"));
    const opened = await port(fetchFn).stream({ path: "/x/events/stream", idleTimeoutMs: 1_000 });
    expect(opened).toEqual({ ok: false, status: 502, body: "gateway is unwell" });
    expect("chunks" in opened).toBe(false);
    expect(readerTaken).toBe(false);
  });

  test("bounds the error body read so a stalled text() cannot hang the open", async () => {
    const { calls, fetchFn } = recorder(() => ({
      status: 502,
      text: () => new Promise<string>(() => {}),
      body: null,
    }));
    await expect(port(fetchFn).stream({ path: "/x/events/stream", idleTimeoutMs: 30 }))
      .rejects.toThrow("qca stream was idle for 30ms");
    expect(calls[0]?.signal.aborted).toBe(true);
  });

  test("fails once chunks stop arriving for the idle interval", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encode("data: {}\n\n"));
      },
      pull() {
        return new Promise<void>(() => {});
      },
    });
    const { calls, fetchFn } = recorder(() => streamResponse(200, body));
    const opened = await port(fetchFn).stream({ path: "/x/events/stream", idleTimeoutMs: 40 });
    if (!opened.ok) throw new Error("expected the stream to open");
    const received: string[] = [];
    await expect((async () => {
      for await (const chunk of opened.chunks) received.push(chunk);
    })()).rejects.toThrow("qca stream was idle for 40ms");
    expect(received).toEqual(["data: {}\n\n"]);
    expect(calls[0]?.signal.aborted).toBe(true);
  });

  test("stays alive while chunks keep arriving well past the idle interval", async () => {
    const total = 6;
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (sent === total) {
          controller.close();
          return;
        }
        await Bun.sleep(15);
        controller.enqueue(encode(`data: {"n":${sent++}}\n\n`));
      },
    });
    const { fetchFn } = recorder(() => streamResponse(200, body));
    const started = Date.now();
    const opened = await port(fetchFn).stream({ path: "/x/events/stream", idleTimeoutMs: 40 });
    if (!opened.ok) throw new Error("expected the stream to open");
    const received = await collect(opened.chunks);
    const elapsed = Date.now() - started;
    expect(received).toEqual(
      Array.from({ length: total }, (_unused, index) => `data: {"n":${index}}\n\n`),
    );
    expect(elapsed).toBeGreaterThan(40);
  });

  test("releases the reader and aborts the request when the consumer stops early", async () => {
    const body = streamOf(encode("first\n\n"), encode("second\n\n"));
    const { calls, fetchFn } = recorder(() => streamResponse(200, body));
    const opened = await port(fetchFn).stream({ path: "/x/events/stream", idleTimeoutMs: 1_000 });
    if (!opened.ok) throw new Error("expected the stream to open");
    for await (const chunk of opened.chunks) {
      expect(chunk).toBe("first\n\n");
      break;
    }
    expect(body.locked).toBe(false);
    expect(calls[0]?.signal.aborted).toBe(true);
  });
});

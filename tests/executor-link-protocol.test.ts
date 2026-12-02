import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  FrameDecoder,
  LinkError,
  LINK_PROTOCOL_VERSION,
  MAX_FRAME_BYTES,
  STREAM_WINDOW,
  computeNonceProof,
  encodeMessage,
  type LinkMessage,
} from "../src/executor/link-protocol.ts";
import {
  BunSocketTransport,
  LinkChannel,
  bunLinkSocketHandlers,
  type LinkChannelOptions,
  type LinkTransport,
} from "../src/executor/link-channel.ts";

const SECRET = "test-secret-do-not-leak-0123456789";
const tick = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function frameOf(body: Uint8Array | string): Uint8Array {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length, false);
  out.set(bytes, 4);
  return out;
}

function decodeError(chunks: Uint8Array[]): unknown {
  const decoder = new FrameDecoder();
  try {
    for (const chunk of chunks) decoder.push(chunk);
    for (let i = 0; i < 10; i += 1) if (!decoder.next()) return null;
    return null;
  } catch (error) {
    return error;
  }
}

// ---------------------------------------------------------------- framing

test("framing: round trip, split byte by byte, and merged frames", () => {
  const messages: LinkMessage[] = [
    { type: "ping", n: 1 },
    { type: "pong", n: 2 },
    { type: "call", id: 3, method: "a.b", params: { x: "héllo 世界" }, deadlineAt: null },
  ];
  const wire = Buffer.concat(messages.map(encodeMessage));

  const merged = new FrameDecoder();
  merged.push(wire);
  const got: unknown[] = [];
  for (let m = merged.next(); m; m = merged.next()) got.push(m);
  expect(got).toEqual(messages);

  const bytewise = new FrameDecoder();
  const got2: unknown[] = [];
  for (const byte of wire) {
    bytewise.push(Uint8Array.of(byte));
    for (let m = bytewise.next(); m; m = bytewise.next()) got2.push(m);
  }
  expect(got2).toEqual(messages);
});

test("framing: a frame at the configured cap passes and a larger one cannot be encoded", () => {
  const filler = (size: number) => "x".repeat(size);
  const overhead = encodeMessage({ type: "result", id: 1, value: "" }).length - 4;
  const exact = encodeMessage({ type: "result", id: 1, value: filler(MAX_FRAME_BYTES - overhead) });
  expect(exact.length).toBe(4 + MAX_FRAME_BYTES);
  const decoder = new FrameDecoder();
  decoder.push(exact);
  expect(decoder.next()?.type).toBe("result");
  expect(() => encodeMessage({ type: "result", id: 1, value: filler(MAX_FRAME_BYTES - overhead + 1) })).toThrow(
    "link_protocol_error",
  );
});

test("framing: protocol violations are fatal fixed-code errors that never echo the payload", () => {
  const secretish = "PAYLOAD-MARKER-9f3a";
  const header = (n: number) => {
    const h = new Uint8Array(4);
    new DataView(h.buffer).setUint32(0, n, false);
    return h;
  };
  const cases: Record<string, Uint8Array[]> = {
    oversize: [header(MAX_FRAME_BYTES + 1)],
    zero: [header(0)],
    badUtf8: [frameOf(Uint8Array.of(0x7b, 0xff, 0xfe, 0x7d))],
    notJson: [frameOf(`nope ${secretish}`)],
    array: [frameOf(`["${secretish}"]`)],
    nullBody: [frameOf("null")],
    scalar: [frameOf("5")],
    unknownType: [frameOf(`{"type":"${secretish}"}`)],
    missingType: [frameOf(`{"id":1}`)],
    extraKeys: [frameOf(`{"type":"ping","n":1,"${secretish}":true}`)],
    badSchema: [frameOf(`{"type":"call","id":-1,"method":"m","params":1,"deadlineAt":null}`)],
    longMethod: [frameOf(JSON.stringify({ type: "call", id: 1, method: "m".repeat(500), params: 1, deadlineAt: null }))],
    badCode: [frameOf(JSON.stringify({ type: "error", id: 1, code: `Not Snake ${secretish}` }))],
  };
  for (const [name, chunks] of Object.entries(cases)) {
    const error = decodeError(chunks);
    expect(error, name).toBeInstanceOf(LinkError);
    expect((error as LinkError).code, name).toBe("link_protocol_error");
    expect((error as LinkError).message, name).toBe("link_protocol_error");
    expect(String((error as LinkError).stack), name).not.toContain(secretish);
  }
});

test("framing: oversize is detected from the header alone", () => {
  const decoder = new FrameDecoder();
  const h = new Uint8Array(4);
  new DataView(h.buffer).setUint32(0, MAX_FRAME_BYTES + 1, false);
  decoder.push(h);
  expect(() => decoder.next()).toThrow("link_protocol_error");
});

// ---------------------------------------------------------------- harness

interface Pair {
  server: LinkChannel;
  client: LinkChannel;
  wire: Uint8Array[];
  mute(): void;
  serverClosed: string[];
  clientClosed: string[];
}

function makePair(
  options: {
    chunk?: number;
    pongDelayMs?: number;
    dropFirstPong?: boolean;
    clientSecret?: string;
    server?: Partial<LinkChannelOptions>;
    client?: Partial<LinkChannelOptions>;
  } = {},
): Pair {
  const wire: Uint8Array[] = [];
  let muted = false;
  let dropFirstPong = options.dropFirstPong;
  const serverClosed: string[] = [];
  const clientClosed: string[] = [];
  const holder: { server?: LinkChannel; client?: LinkChannel } = {};
  const deliver = (target: "server" | "client", bytes: Uint8Array) => {
    wire.push(bytes.slice());
    if (muted) return;
    let isPong = false;
    if (target === "server" && (dropFirstPong || options.pongDelayMs !== undefined)) {
      const decoder = new FrameDecoder();
      decoder.push(bytes);
      isPong = decoder.next()?.type === "pong";
    }
    if (isPong && dropFirstPong) {
      dropFirstPong = false;
      return;
    }
    const step = options.chunk ?? bytes.length;
    for (let i = 0; i < bytes.length; i += step) {
      const piece = bytes.slice(i, i + step);
      if (isPong && options.pongDelayMs !== undefined) {
        setTimeout(() => holder[target]?.receive(piece), options.pongDelayMs);
      } else {
        queueMicrotask(() => holder[target]?.receive(piece));
      }
    }
  };
  const transport = (target: "server" | "client"): LinkTransport => ({
    write: (bytes) => deliver(target, bytes),
    close: () => queueMicrotask(() => holder[target]?.closed()),
  });
  holder.server = new LinkChannel({
    side: "server",
    secret: SECRET,
    transport: transport("client"),
    onClose: (code) => serverClosed.push(code),
    ...options.server,
  });
  holder.client = new LinkChannel({
    side: "client",
    secret: options.clientSecret ?? SECRET,
    transport: transport("server"),
    onClose: (code) => clientClosed.push(code),
    ...options.client,
  });
  return {
    server: holder.server,
    client: holder.client,
    wire,
    mute: () => {
      muted = true;
    },
    serverClosed,
    clientClosed,
  };
}

async function readyPair(options: Parameters<typeof makePair>[0] = {}): Promise<Pair> {
  const pair = makePair(options);
  await Promise.all([pair.server.ready, pair.client.ready]);
  return pair;
}

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});
async function pairOf(options: Parameters<typeof makePair>[0] = {}): Promise<Pair> {
  const pair = await readyPair(options);
  cleanup.push(() => {
    pair.server.close();
    pair.client.close();
  });
  return pair;
}

function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(new Error("aborted"));
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
}

const anyParams = z.unknown();

async function rejection(promise: Promise<unknown>): Promise<LinkError> {
  try {
    await promise;
  } catch (error) {
    return error as LinkError;
  }
  throw new Error("expected rejection");
}

// -------------------------------------------------------------- handshake

test("handshake: success with split chunks; sessionId matches; secret never on the wire", async () => {
  const pair = await pairOf({ chunk: 1 });
  const [a, b] = await Promise.all([pair.server.ready, pair.client.ready]);
  expect(a.sessionId).toBe(b.sessionId);
  expect(a.sessionId.length).toBeGreaterThan(8);

  const all = Buffer.concat(pair.wire);
  expect(all.includes(Buffer.from(SECRET))).toBe(false);
  expect(all.includes(Buffer.from(SECRET).toString("base64"))).toBe(false);
  expect(all.includes(Buffer.from(SECRET).toString("base64url"))).toBe(false);
  expect(all.includes(Buffer.from(SECRET).toString("hex"))).toBe(false);
  const decoder = new FrameDecoder();
  decoder.push(all);
  const messages: LinkMessage[] = [];
  for (let m = decoder.next(); m; m = decoder.next()) messages.push(m);
  const challenge = messages.find((m) => m.type === "challenge");
  const hello = messages.find((m) => m.type === "hello");
  expect(challenge?.type === "challenge" && hello?.type === "hello").toBe(true);
  if (challenge?.type === "challenge" && hello?.type === "hello") {
    expect(hello.nonceProof).toBe(computeNonceProof(SECRET, challenge.nonce));
    expect(hello.role).toBe("executor");
    expect(hello.protocolVersion).toBe(2);
  }
});

test("handshake: nonce differs per connection", async () => {
  const first = makePair();
  const second = makePair();
  await Promise.all([first.client.ready, second.client.ready]);
  const nonceOf = (pair: Pair) => {
    const d = new FrameDecoder();
    d.push(pair.wire[0]!);
    const m = d.next();
    return m?.type === "challenge" ? m.nonce : "";
  };
  expect(nonceOf(first)).not.toBe("");
  expect(nonceOf(first)).not.toBe(nonceOf(second));
  first.server.close();
  first.client.close();
  second.server.close();
  second.client.close();
});

test("handshake: wrong secret is refused with link_auth_failed on both sides and leaks nothing", async () => {
  const pair = makePair({ clientSecret: "another-secret-value-987654321" });
  const sErr = await rejection(pair.server.ready);
  const cErr = await rejection(pair.client.ready);
  expect(sErr.code).toBe("link_auth_failed");
  expect(cErr.code).toBe("link_auth_failed");
  await tick(5);
  expect(pair.serverClosed).toEqual(["link_auth_failed"]);
  expect(pair.clientClosed).toEqual(["link_auth_failed"]);
  const all = Buffer.concat(pair.wire);
  expect(all.includes(Buffer.from(SECRET))).toBe(false);
  expect(all.includes(Buffer.from("another-secret-value-987654321"))).toBe(false);
  expect((await rejection(pair.client.call("x", {}))).code).toBe("link_closed");
});

test("handshake: admit hook can refuse a second session with link_busy", async () => {
  const pair = makePair({ server: { admit: () => "link_busy" } });
  expect((await rejection(pair.client.ready)).code).toBe("link_busy");
  expect((await rejection(pair.server.ready)).code).toBe("link_busy");
});

test("handshake: calls before ready are rejected; a call frame before hello is a violation", async () => {
  const pair = makePair();
  expect((await rejection(pair.client.call("x", {}))).code).toBe("link_not_ready");
  await Promise.all([pair.server.ready, pair.client.ready]);
  pair.server.close();
  pair.client.close();

  const server = new LinkChannel({ side: "server", secret: SECRET, transport: { write() {}, close() {} } });
  server.receive(encodeMessage({ type: "call", id: 1, method: "m", params: 1, deadlineAt: null }));
  expect((await rejection(server.ready)).code).toBe("link_protocol_error");
  expect(server.closeCode).toBe("link_protocol_error");
});

test("handshake: wrong protocol version and missing proof are refused", async () => {
  const frames: Uint8Array[] = [];
  const server = new LinkChannel({ side: "server", secret: SECRET, transport: { write: (b) => void frames.push(b), close() {} } });
  server.receive(frameOf(JSON.stringify({ type: "hello", role: "executor", protocolVersion: 1, nonceProof: "x" })));
  expect((await rejection(server.ready)).code).toBe("link_protocol_error");

  const frames2: Uint8Array[] = [];
  const server2 = new LinkChannel({ side: "server", secret: SECRET, transport: { write: (b) => void frames2.push(b), close() {} } });
  server2.receive(encodeMessage({ type: "hello", role: "executor", protocolVersion: LINK_PROTOCOL_VERSION }));
  expect((await rejection(server2.ready)).code).toBe("link_auth_failed");
});

// ------------------------------------------------------------------ calls

test("calls: concurrent calls complete independently and out of order, in both directions", async () => {
  const pair = await pairOf();
  const params = z.object({ n: z.number(), delay: z.number() }).strict();
  const def = {
    params,
    result: z.number(),
    codes: [] as const,
    handler: async (p: { n: number; delay: number }) => {
      await tick(p.delay);
      return p.n * 10;
    },
  };
  pair.server.register("math.times10", def);
  pair.client.register("math.times10", def);
  const results: number[] = [];
  const calls = [
    pair.client.call("math.times10", { n: 1, delay: 30 }).then((v) => (results.push(v as number), v)),
    pair.client.call("math.times10", { n: 2, delay: 5 }).then((v) => (results.push(v as number), v)),
    pair.client.call("math.times10", { n: 3, delay: 15 }).then((v) => (results.push(v as number), v)),
    pair.server.call("math.times10", { n: 4, delay: 1 }),
  ];
  expect(await Promise.all(calls)).toEqual([10, 20, 30, 40]);
  expect(results).toEqual([20, 30, 10]);
});

test("calls: unknown method gives link_method_unknown", async () => {
  const pair = await pairOf();
  expect((await rejection(pair.client.call("nope.nothing", {}))).code).toBe("link_method_unknown");
});

test("calls: invalid params give link_params_invalid and the handler is not run", async () => {
  const pair = await pairOf();
  let ran = false;
  pair.server.register("m", {
    params: z.object({ a: z.string() }).strict(),
    codes: [],
    handler: () => {
      ran = true;
      return 1;
    },
  });
  expect((await rejection(pair.client.call("m", { a: 1 }))).code).toBe("link_params_invalid");
  expect(ran).toBe(false);
});

test("calls: handler errors are mapped to allowed codes; arbitrary text never crosses the link", async () => {
  const pair = await pairOf();
  pair.server.register("m", {
    params: anyParams,
    codes: ["personal_denied", "personal_stale"],
    handler: (p) => {
      const kind = (p as { kind: string }).kind;
      if (kind === "allowed") throw new Error("personal_denied");
      if (kind === "other") throw new Error("/home/admin/.secret/path token=abc123");
      if (kind === "notallowed") throw new Error("link_closed");
      if (kind === "weird") throw "string thrown";
      if (kind === "linkerr") throw new LinkError("personal_stale");
      return "ok";
    },
  });
  expect((await rejection(pair.client.call("m", { kind: "allowed" }))).code).toBe("personal_denied");
  expect((await rejection(pair.client.call("m", { kind: "linkerr" }))).code).toBe("personal_stale");
  for (const kind of ["other", "notallowed", "weird"]) {
    const err = await rejection(pair.client.call("m", { kind }));
    expect(err.code).toBe("link_handler_failed");
    expect(err.message).toBe("link_handler_failed");
  }
  const all = Buffer.concat(pair.wire).toString("utf8");
  expect(all).not.toContain("/home/admin");
  expect(all).not.toContain("abc123");
  expect(await pair.client.call("m", { kind: "fine" })).toBe("ok");
});

test("calls: registering reserved link_ codes or bad names is refused", async () => {
  const pair = await pairOf();
  expect(() => pair.server.register("m", { params: anyParams, codes: ["link_closed"], handler: () => 1 })).toThrow();
  expect(() => pair.server.register("bad name", { params: anyParams, codes: [], handler: () => 1 })).toThrow();
  pair.server.register("ok", { params: anyParams, codes: [], handler: () => 1 });
  expect(() => pair.server.register("ok", { params: anyParams, codes: [], handler: () => 1 })).toThrow();
});

test("calls: result that fails its schema becomes link_handler_failed", async () => {
  const pair = await pairOf();
  pair.server.register("m", { params: anyParams, result: z.number(), codes: [], handler: () => "not a number" as unknown as number });
  expect((await rejection(pair.client.call("m", {}))).code).toBe("link_handler_failed");
});

test("calls: caller side result schema failure rejects only that call", async () => {
  const pair = await pairOf();
  pair.server.register("m", { params: anyParams, codes: [], handler: () => "text" });
  expect((await rejection(pair.client.call("m", {}, { result: z.number() }))).code).toBe("link_protocol_error");
  expect(pair.client.isClosed).toBe(false);
  expect(await pair.client.call("m", {}, { result: z.string() })).toBe("text");
});

test("calls: too many concurrent incoming calls are refused with link_busy", async () => {
  const pair = await pairOf({ server: { maxConcurrentIncoming: 2 } });
  const gate = Promise.withResolvers<void>();
  pair.server.register("slow", { params: anyParams, codes: [], handler: async () => (await gate.promise, 1) });
  const a = pair.client.call("slow", {});
  const b = pair.client.call("slow", {});
  const c = pair.client.call("slow", {});
  expect((await rejection(c)).code).toBe("link_busy");
  gate.resolve();
  expect(await Promise.all([a, b])).toEqual([1, 1]);
});

test("calls: an oversize params or result fails the call, not the link", async () => {
  const pair = await pairOf();
  pair.server.register("big", { params: anyParams, codes: [], handler: () => "y".repeat(MAX_FRAME_BYTES) });
  pair.server.register("echo", { params: anyParams, codes: [], handler: (p) => p });
  expect((await rejection(pair.client.call("big", {}))).code).toBe("link_handler_failed");
  expect((await rejection(pair.client.call("echo", "z".repeat(MAX_FRAME_BYTES)))).code).toBe("link_protocol_error");
  expect(await pair.client.call("echo", "small")).toBe("small");
});

// ---------------------------------------------------------------- streams

test("streams: ordered events then end; handler failure is surfaced after the delivered events", async () => {
  const pair = await pairOf();
  pair.server.register("count", {
    params: z.object({ to: z.number(), failAt: z.number().optional() }),
    stream: z.object({ i: z.number() }),
    codes: ["count_failed"],
    handler: async function* (p) {
      for (let i = 1; i <= p.to; i += 1) {
        if (p.failAt === i) throw new Error("count_failed");
        yield { i };
      }
    },
  });
  const seen: number[] = [];
  for await (const event of pair.client.stream("count", { to: 200 })) seen.push((event as { i: number }).i);
  expect(seen).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));

  const partial: number[] = [];
  let failure: LinkError | undefined;
  try {
    for await (const event of pair.client.stream("count", { to: 10, failAt: 4 })) partial.push((event as { i: number }).i);
  } catch (error) {
    failure = error as LinkError;
  }
  expect(partial).toEqual([1, 2, 3]);
  expect(failure?.code).toBe("count_failed");
});

test("streams: a slow consumer bounds the producer and the receive queue", async () => {
  const pair = await pairOf();
  let pulled = 0;
  pair.server.register("firehose", {
    params: anyParams,
    stream: z.number(),
    codes: [],
    handler: async function* () {
      for (let i = 0; i < 1000; i += 1) {
        pulled += 1;
        yield i;
      }
    },
  });
  let consumed = 0;
  let maxAhead = 0;
  for await (const _ of pair.client.stream("firehose", {})) {
    consumed += 1;
    if (consumed % 50 === 1) await tick(5);
    maxAhead = Math.max(maxAhead, pulled - consumed);
  }
  expect(consumed).toBe(1000);
  expect(maxAhead).toBeLessThanOrEqual(STREAM_WINDOW);
  expect(STREAM_WINDOW).toBe(64);
  expect(pair.client.stats.maxStreamQueue).toBeLessThanOrEqual(STREAM_WINDOW);
});

test("streams: a producer that is paused stays paused until the consumer reads", async () => {
  const pair = await pairOf();
  let pulled = 0;
  pair.server.register("endless", {
    params: anyParams,
    stream: z.number(),
    codes: [],
    handler: async function* (_p, { signal }) {
      try {
        while (!signal.aborted) {
          pulled += 1;
          yield pulled;
        }
      } finally {
        pulled = -1000;
      }
    },
  });
  const iterator = pair.client.stream("endless", {})[Symbol.asyncIterator]();
  await iterator.next();
  await tick(60);
  expect(pulled).toBeGreaterThan(0);
  expect(pulled).toBeLessThanOrEqual(1 + STREAM_WINDOW);
  const before = pulled;
  await tick(30);
  expect(pulled).toBe(before);
  await iterator.return?.();
  await tick(20);
  expect(pulled).toBe(-1000);
});

test("streams: a peer that exceeds its credit window is a fatal protocol violation", async () => {
  const written: Uint8Array[] = [];
  const closed: string[] = [];
  const client = new LinkChannel({
    side: "client",
    secret: SECRET,
    transport: { write: (b) => void written.push(b), close() {} },
    onClose: (c) => closed.push(c),
  });
  const nonce = "n".repeat(32);
  client.receive(encodeMessage({ type: "challenge", nonce }));
  client.receive(encodeMessage({ type: "welcome", sessionId: "s-1234567890" }));
  await client.ready;
  const it = client.stream("m", {})[Symbol.asyncIterator]();
  const pending = it.next();
  const pendingResult = rejection(pending);
  const d = new FrameDecoder();
  for (const w of written) d.push(w);
  let id = -1;
  for (let m = d.next(); m; m = d.next()) if (m.type === "call") id = m.id;
  expect(id).toBeGreaterThan(0);
  for (let i = 0; i <= STREAM_WINDOW + 1; i += 1) client.receive(encodeMessage({ type: "stream", id, event: i }));
  expect(closed).toEqual(["link_protocol_error"]);
  expect((await pendingResult).code).toBe("link_closed");
});

test("streams: calling a stream method with call() fails that call, and vice versa", async () => {
  const pair = await pairOf();
  pair.server.register("s", { params: anyParams, stream: z.number(), codes: [], handler: async function* () { yield 1; } });
  pair.server.register("u", { params: anyParams, codes: [], handler: () => 1 });
  expect((await rejection(pair.client.call("s", {}))).code).toBe("link_protocol_error");
  const it = pair.client.stream("u", {})[Symbol.asyncIterator]();
  expect((await rejection(it.next())).code).toBe("link_protocol_error");
  expect(pair.client.isClosed).toBe(false);
});

// ------------------------------------------------------------------ abort

test("abort: local AbortSignal rejects the caller and aborts the remote handler signal", async () => {
  const pair = await pairOf();
  const seen = Promise.withResolvers<AbortSignal>();
  const aborted = Promise.withResolvers<void>();
  pair.server.register("hang", {
    params: anyParams,
    codes: [],
    handler: (_p, { signal }) => {
      seen.resolve(signal);
      signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      return untilAborted(signal);
    },
  });
  const controller = new AbortController();
  const call = rejection(pair.client.call("hang", {}, { signal: controller.signal }));
  const signal = await seen.promise;
  expect(signal.aborted).toBe(false);
  controller.abort();
  expect((await call).code).toBe("link_aborted");
  await aborted.promise;
  expect(signal.aborted).toBe(true);
});

test("abort: a pre-aborted signal never sends the call", async () => {
  const pair = await pairOf();
  let ran = false;
  pair.server.register("m", { params: anyParams, codes: [], handler: () => ((ran = true), 1) });
  const controller = new AbortController();
  controller.abort();
  expect((await rejection(pair.client.call("m", {}, { signal: controller.signal }))).code).toBe("link_aborted");
  await tick(10);
  expect(ran).toBe(false);
});

test("abort: consumer abort and early break stop the remote stream; the remote generator is finalized", async () => {
  const pair = await pairOf();
  const finalized: string[] = [];
  const signals: AbortSignal[] = [];
  pair.server.register("forever", {
    params: anyParams,
    stream: z.number(),
    codes: [],
    handler: async function* (_p, { signal }) {
      signals.push(signal);
      try {
        for (let i = 0; ; i += 1) {
          await tick(1);
          yield i;
        }
      } finally {
        finalized.push("done");
      }
    },
  });
  for await (const _ of pair.client.stream("forever", {})) break;
  await tick(30);
  expect(finalized).toEqual(["done"]);
  expect(signals[0]?.aborted).toBe(true);

  const controller = new AbortController();
  const it = pair.client.stream("forever", {}, { signal: controller.signal })[Symbol.asyncIterator]();
  await it.next();
  controller.abort();
  expect((await rejection(it.next())).code).toBe("link_aborted");
  await tick(30);
  expect(finalized).toEqual(["done", "done"]);
});

test("abort: the server side can abort a call it made to the client the same way", async () => {
  const pair = await pairOf();
  const aborted = Promise.withResolvers<void>();
  pair.client.register("hang", {
    params: anyParams,
    codes: [],
    handler: (_p, { signal }) => {
      signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      return untilAborted(signal);
    },
  });
  const controller = new AbortController();
  const call = rejection(pair.server.call("hang", {}, { signal: controller.signal }));
  await tick(10);
  controller.abort();
  expect((await call).code).toBe("link_aborted");
  await aborted.promise;
});

// -------------------------------------------------------------- deadlines

test("deadline: caller rejects link_deadline_exceeded and the handler signal aborts", async () => {
  const pair = await pairOf();
  const handlerAborted = Promise.withResolvers<void>();
  let ctxDeadline: number | null | undefined;
  pair.server.register("hang", {
    params: anyParams,
    codes: [],
    handler: (_p, ctx) => {
      ctxDeadline = ctx.deadlineAt;
      ctx.signal.addEventListener("abort", () => handlerAborted.resolve(), { once: true });
      return untilAborted(ctx.signal);
    },
  });
  const deadlineAt = Date.now() + 40;
  const started = Date.now();
  expect((await rejection(pair.client.call("hang", {}, { deadlineAt }))).code).toBe("link_deadline_exceeded");
  expect(Date.now() - started).toBeGreaterThanOrEqual(30);
  await handlerAborted.promise;
  expect(ctxDeadline).toBe(deadlineAt);
});

test("deadline: enforced on the callee even when the caller never gives up first", async () => {
  const written: Uint8Array[] = [];
  const server = new LinkChannel({ side: "server", secret: SECRET, transport: { write: (b) => void written.push(b), close() {} } });
  const decode = () => {
    const d = new FrameDecoder();
    for (const w of written) d.push(w);
    const out: LinkMessage[] = [];
    for (let m = d.next(); m; m = d.next()) out.push(m);
    return out;
  };
  const challenge = decode()[0];
  if (challenge?.type !== "challenge") throw new Error("no challenge");
  server.receive(
    encodeMessage({ type: "hello", role: "executor", protocolVersion: LINK_PROTOCOL_VERSION, nonceProof: computeNonceProof(SECRET, challenge.nonce) }),
  );
  await server.ready;
  const aborted = Promise.withResolvers<void>();
  server.register("hang", {
    params: anyParams,
    codes: [],
    handler: (_p, ctx) => {
      ctx.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      return untilAborted(ctx.signal);
    },
  });
  server.receive(encodeMessage({ type: "call", id: 1, method: "hang", params: {}, deadlineAt: Date.now() + 30 }));
  await aborted.promise;
  const reply = decode().find((m) => m.type === "error");
  expect(reply).toEqual({ type: "error", id: 1, code: "link_deadline_exceeded" });
  server.close();
});

test("deadline: an already-expired deadline neither sends nor runs the handler", async () => {
  const pair = await pairOf();
  let ran = false;
  pair.server.register("m", { params: anyParams, codes: [], handler: () => ((ran = true), 1) });
  expect((await rejection(pair.client.call("m", {}, { deadlineAt: Date.now() - 1 }))).code).toBe("link_deadline_exceeded");
  await tick(10);
  expect(ran).toBe(false);
});

test("deadline: applies to streams", async () => {
  const pair = await pairOf();
  pair.server.register("slowstream", {
    params: anyParams,
    stream: z.number(),
    codes: [],
    handler: async function* (_p, { signal }) {
      yield 1;
      await untilAborted(signal);
    },
  });
  const seen: number[] = [];
  let failure: LinkError | undefined;
  try {
    for await (const e of pair.client.stream("slowstream", {}, { deadlineAt: Date.now() + 40 })) seen.push(e as number);
  } catch (error) {
    failure = error as LinkError;
  }
  expect(seen).toEqual([1]);
  expect(failure?.code).toBe("link_deadline_exceeded");
});

// ------------------------------------------------------------------ close

test("close: rejects pending calls, aborts handlers, errors streams, fires onClose once, then rejects immediately", async () => {
  const pair = await pairOf();
  const handlerAborted = Promise.withResolvers<void>();
  pair.server.register("hang", {
    params: anyParams,
    codes: [],
    handler: (_p, { signal }) => {
      signal.addEventListener("abort", () => handlerAborted.resolve(), { once: true });
      return untilAborted(signal);
    },
  });
  pair.server.register("endless", {
    params: anyParams,
    stream: z.number(),
    codes: [],
    handler: async function* (_p, { signal }) {
      yield 1;
      await untilAborted(signal);
    },
  });
  pair.client.register("hang", {
    params: anyParams,
    codes: [],
    handler: (_p, { signal }) => untilAborted(signal),
  });
  const pending = rejection(pair.client.call("hang", {}));
  const it = pair.client.stream("endless", {})[Symbol.asyncIterator]();
  expect((await it.next()).value).toBe(1);
  const nextPending = rejection(it.next());
  await tick(10);

  pair.client.close();
  pair.client.close();
  expect((await pending).code).toBe("link_closed");
  expect((await nextPending).code).toBe("link_closed");
  expect(pair.client.closeCode).toBe("link_closed");
  expect((await rejection(pair.client.call("hang", {}))).code).toBe("link_closed");
  expect((await rejection(pair.client.stream("endless", {})[Symbol.asyncIterator]().next())).code).toBe("link_closed");
  await tick(10);
  expect(pair.clientClosed).toEqual(["link_closed"]);
  await handlerAborted.promise;
  expect(pair.serverClosed).toEqual(["link_closed"]);
  expect(pair.server.isClosed).toBe(true);
});

test("close: transport loss aborts running handlers and rejects pending calls", async () => {
  const pair = await pairOf();
  const signalSeen = Promise.withResolvers<AbortSignal>();
  pair.server.register("hang", {
    params: anyParams,
    codes: [],
    handler: (_p, { signal }) => {
      signalSeen.resolve(signal);
      return untilAborted(signal);
    },
  });
  const call = rejection(pair.client.call("hang", {}));
  const signal = await signalSeen.promise;
  pair.server.closed();
  expect(signal.aborted).toBe(true);
  expect(pair.serverClosed).toEqual(["link_closed"]);
  pair.client.closed();
  expect((await call).code).toBe("link_closed");
});

test("close: a protocol violation closes the channel with the fixed code and writes nothing back", async () => {
  const pair = await pairOf();
  const before = pair.wire.length;
  pair.server.receive(frameOf('{"type":"mystery-PAYLOAD"}'));
  expect(pair.server.closeCode).toBe("link_protocol_error");
  await tick(5);
  const after = Buffer.concat(pair.wire.slice(before)).toString("utf8");
  expect(after).not.toContain("mystery");
  expect(pair.serverClosed).toEqual(["link_protocol_error"]);
});

// -------------------------------------------------------------- heartbeat

test("heartbeat: a responsive peer keeps the link open", async () => {
  const pair = await pairOf();
  const stop = pair.server.startHeartbeat(10, 2);
  await tick(120);
  expect(pair.server.isClosed).toBe(false);
  stop();
});

test('heartbeat accepts a valid pong delayed beyond one interval',async()=>{
 const pair=await pairOf({pongDelayMs:15});pair.server.startHeartbeat(10,3);await tick(120);expect(pair.server.isClosed).toBe(false);
});
test("heartbeat retries a dropped pong without closing the link", async () => {
  const pair = await pairOf({ dropFirstPong: true });
  pair.server.startHeartbeat(10, 5);
  await tick(120);
  expect(pair.server.isClosed).toBe(false);
});

test('heartbeat ignores unrelated pong nonces',async()=>{
 const pair=await pairOf();pair.mute();pair.server.startHeartbeat(10,3);const timer=setInterval(()=>pair.server.receive(encodeMessage({type:'pong',n:999})),5);try{await tick(70);expect(pair.server.closeCode).toBe('link_heartbeat_lost');}finally{clearInterval(timer);}
});

test("heartbeat: missing pongs close the channel with link_heartbeat_lost", async () => {
  const pair = await pairOf();
  pair.server.register("hang", { params: anyParams, codes: [], handler: (_p, { signal }) => untilAborted(signal) });
  const pending = rejection(pair.client.call("hang", {}));
  await tick(5);
  pair.server.startHeartbeat(10, 2);
  pair.mute();
  await tick(80);
  expect(pair.server.closeCode).toBe("link_heartbeat_lost");
  expect(pair.serverClosed).toEqual(["link_heartbeat_lost"]);
  pair.client.closed();
  expect((await pending).code).toBe("link_closed");
});

test("heartbeat: an infinite missLimit never closes a muted peer, keeps pinging, and a later pong still settles", async () => {
  const pair = await pairOf();
  const pings = () => pair.wire.map((b) => Buffer.from(b).toString("utf8")).join("").split('"type":"ping"').length - 1;
  const stop = pair.server.startHeartbeat(10, Number.POSITIVE_INFINITY);
  pair.mute();
  await tick(150);
  expect(pair.server.isClosed).toBe(false);
  expect(pair.server.closeCode).toBeNull();
  const before = pings();
  await tick(60);
  expect(pings()).toBeGreaterThan(before);
  // The peer wakes up: its pong for the pending probe is accepted and the link is still usable.
  const lastSeen = pair.server.lastReceivedAt;
  pair.server.receive(encodeMessage({ type: "pong", n: 1 }));
  expect(pair.server.lastReceivedAt).toBeGreaterThanOrEqual(lastSeen);
  expect(pair.server.isClosed).toBe(false);
  stop();
});

// -------------------------------------------------- bun socket transport

test("BunSocketTransport: partial writes are continued on drain, in order", async () => {
  const sunk: number[] = [];
  let capacity = 3;
  const socket = {
    write(data: Uint8Array): number {
      const n = Math.min(capacity, data.length);
      for (let i = 0; i < n; i += 1) sunk.push(data[i]!);
      capacity -= n;
      return n;
    },
    end() {
      sunk.push(-1);
    },
  };
  const transport = new BunSocketTransport(socket);
  const first = transport.write(Uint8Array.of(1, 2, 3, 4, 5));
  const second = transport.write(Uint8Array.of(6, 7));
  expect(first).toBeInstanceOf(Promise);
  expect(sunk).toEqual([1, 2, 3]);
  transport.close();
  capacity = 2;
  transport.drain();
  expect(sunk).toEqual([1, 2, 3, 4, 5]);
  capacity = 100;
  transport.drain();
  await Promise.all([first, second]);
  expect(sunk).toEqual([1, 2, 3, 4, 5, 6, 7, -1]);
  expect(transport.drainWaits).toBeGreaterThanOrEqual(1);
});

test("BunSocketTransport: a zero or negative return is treated as no progress", () => {
  const calls: number[] = [];
  const socket = {
    write(data: Uint8Array): number {
      calls.push(data.length);
      return -1;
    },
    end() {},
  };
  const transport = new BunSocketTransport(socket);
  void transport.write(Uint8Array.of(1, 2));
  expect(calls).toEqual([2]);
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("real Unix socket: handshake, a ~900 KiB frame each way, streams and concurrent calls", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-link-"));
  dirs.push(dir);
  const path = join(dir, "executor.sock");
  const serverReady = Promise.withResolvers<LinkChannel>();
  const serverTransports: BunSocketTransport[] = [];
  const closes: string[] = [];

  const echo = {
    params: z.object({ blob: z.string() }).strict(),
    result: z.object({ blob: z.string() }).strict(),
    codes: [] as const,
    handler: (p: { blob: string }) => ({ blob: p.blob }),
  };
  const listener = Bun.listen({
    unix: path,
    socket: bunLinkSocketHandlers((transport) => {
      serverTransports.push(transport);
      const channel = new LinkChannel({ side: "server", secret: SECRET, transport, onClose: (c) => closes.push(c) });
      channel.register("echo", echo);
      channel.register("count", {
        params: z.object({ n: z.number() }),
        stream: z.number(),
        codes: [],
        handler: async function* (p) {
          for (let i = 0; i < p.n; i += 1) yield i;
        },
      });
      serverReady.resolve(channel);
      return channel;
    }),
  });
  cleanup.push(() => listener.stop(true));

  const clientTransports: BunSocketTransport[] = [];
  const clientChannel = Promise.withResolvers<LinkChannel>();
  const socket = await Bun.connect({
    unix: path,
    socket: bunLinkSocketHandlers((transport) => {
      clientTransports.push(transport);
      const channel = new LinkChannel({ side: "client", secret: SECRET, transport });
      channel.register("echo", echo);
      clientChannel.resolve(channel);
      return channel;
    }),
  });
  cleanup.push(() => socket.end());
  const client = await clientChannel.promise;
  const server = await serverReady.promise;
  await Promise.all([client.ready, server.ready]);

  const blob = "A".repeat(900 * 1024);
  const [up, down, small, small2] = await Promise.all([
    client.call("echo", { blob }),
    server.call("echo", { blob }),
    client.call("echo", { blob: "tiny" }),
    client.call("echo", { blob: "tiny2" }),
  ]);
  expect((up as { blob: string }).blob.length).toBe(blob.length);
  expect((down as { blob: string }).blob.length).toBe(blob.length);
  expect((small as { blob: string }).blob).toBe("tiny");
  expect((small2 as { blob: string }).blob).toBe("tiny2");
  expect(clientTransports[0]!.drainWaits + serverTransports[0]!.drainWaits).toBeGreaterThan(0);

  const seen: number[] = [];
  for await (const e of client.stream("count", { n: 300 })) seen.push(e as number);
  expect(seen.length).toBe(300);

  client.close();
  await tick(50);
  expect(server.isClosed).toBe(true);
  expect(closes).toEqual(["link_closed"]);
});

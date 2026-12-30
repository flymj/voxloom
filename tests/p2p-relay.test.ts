import { afterEach, expect, test } from "bun:test";
import { createEngineIdentity } from "../src/groups/identity.ts";
import { A2aTlsError } from "../src/accounts/personal-tools/a2a-tls.ts";
import {
  decryptTunnelFrame, deriveTunnelKeys, encryptTunnelFrame, generateEphemeralX25519, isP2pOrigin,
  normalizeRelayUrl, p2pOriginOf, parseP2pOrigin, TUNNEL_FRAME,
} from "../src/p2p/crypto.ts";
import { startP2pRelay, type P2pRelayServer } from "../src/p2p/relay-server.ts";
import { P2pTransport, advertiseDirectOrigin } from "../src/p2p/transport.ts";

test("mDNS origins stay local when a relay can carry contact and group invitations", () => {
  const origin = `https://fb-${"a".repeat(24)}.local:47822`;
  expect(advertiseDirectOrigin(origin, true)).toBe(false);
  expect(advertiseDirectOrigin(origin, false)).toBe(true);
  expect(advertiseDirectOrigin("https://192.168.1.5:47822", true)).toBe(true);
  expect(advertiseDirectOrigin("https://example.org:47822", true)).toBe(true);
});

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

test("p2p crypto helpers normalize relay URLs, key-dialed origins, and reject tampered or reordered frames", () => {
  const eng = createEngineIdentity();
  const origin = p2pOriginOf(eng.id);
  expect(isP2pOrigin(origin)).toBe(true);
  expect(parseP2pOrigin(origin)).toBe(eng.id);
  expect(parseP2pOrigin("https://example.com")).toBeNull();

  expect(normalizeRelayUrl("wss://relay.example.com:8443/")).toBe("https://relay.example.com:8443");
  expect(normalizeRelayUrl("https://relay.example.com")).toBe("https://relay.example.com");
  expect(normalizeRelayUrl("http://127.0.0.1:47830")).toBe("http://127.0.0.1:47830");
  expect(normalizeRelayUrl("ws://127.0.0.1:47830")).toBe("http://127.0.0.1:47830");
  expect(normalizeRelayUrl("http://relay.example.com")).toBe("http://relay.example.com"); // plaintext HTTP allowed; payload is E2E encrypted
  expect(normalizeRelayUrl("ws://relay.example.com:8080")).toBe("http://relay.example.com:8080");
  expect(normalizeRelayUrl("http://192.168.1.20:47825")).toBe("http://192.168.1.20:47825");
  expect(normalizeRelayUrl("http://169.254.169.254")).toBeNull(); // metadata/link-local still blocked
  expect(normalizeRelayUrl("http://0.0.0.0:47830")).toBeNull(); // unspecified still blocked
  expect(normalizeRelayUrl("https://user:pass@relay.example.com")).toBeNull();
  expect(normalizeRelayUrl("https://relay.example.com/extra")).toBeNull();

  const a = generateEphemeralX25519();
  const b = generateEphemeralX25519();
  const kA = deriveTunnelKeys(a.privateKey, b.publicKey, { streamId: "st_1234567890abcdef", initiatorEngineId: eng.id, responderEngineId: eng.id });
  const kB = deriveTunnelKeys(b.privateKey, a.publicKey, { streamId: "st_1234567890abcdef", initiatorEngineId: eng.id, responderEngineId: eng.id });
  expect(kA.i2r.equals(kB.i2r)).toBe(true);
  expect(kA.r2i.equals(kB.r2i)).toBe(true);

  const secret = Buffer.from("top-secret-payload", "utf8");
  const box = encryptTunnelFrame(kA.i2r, 0, 0, "st_1234567890abcdef", TUNNEL_FRAME.reqBody, secret);
  expect(decryptTunnelFrame(kB.i2r, 0, 0, "st_1234567890abcdef", TUNNEL_FRAME.reqBody, box).toString("utf8")).toBe("top-secret-payload");
  // Wrong sequence, wrong direction, or wrong frame kind must fail authentication.
  expect(() => decryptTunnelFrame(kB.i2r, 0, 1, "st_1234567890abcdef", TUNNEL_FRAME.reqBody, box)).toThrow();
  expect(() => decryptTunnelFrame(kB.i2r, 1, 0, "st_1234567890abcdef", TUNNEL_FRAME.reqBody, box)).toThrow();
  expect(() => decryptTunnelFrame(kB.i2r, 0, 0, "st_1234567890abcdef", TUNNEL_FRAME.resBody, box)).toThrow();
});

test("self-hostable relay carries E2E-encrypted JSON, SSE streams, and large multi-chunk bodies while staying blind to plaintext", async () => {
  const forwarded: string[] = [];
  const relay: P2pRelayServer = startP2pRelay({
    host: "127.0.0.1",
    port: 0,
    onForward: env => { forwarded.push(JSON.stringify(env)); },
  });
  cleanups.push(() => relay.close());

  const health = await fetch(`${relay.origin}/relay/v1/health`).then(r => r.json()) as { ok: boolean; version: number; engines: number };
  expect(health).toEqual({ ok: true, version: 1, engines: 0 });

  const idA = createEngineIdentity();
  const idB = createEngineIdentity();
  const tA = new P2pTransport({ identity: idA, relay: { url: relay.origin } });
  const tB = new P2pTransport({
    identity: idB,
    relay: { url: relay.origin },
    handler: async request => {
      const url = new URL(request.url);
      if (url.pathname === "/api/test/echo") {
        const bytes = Buffer.from(await request.arrayBuffer());
        return Response.json({
          method: request.method,
          len: bytes.byteLength,
          head: bytes.subarray(0, 16).toString("utf8"),
          hdr: request.headers.get("x-secret-hdr"),
        });
      }
      if (url.pathname === "/api/test/sse") {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(encoder.encode("id: 1\ndata: {\"msg\":\"alpha-secret\"}\n\n"));
            await new Promise(r => setTimeout(r, 20));
            controller.enqueue(encoder.encode("id: 2\ndata: {\"msg\":\"beta-secret\"}\n\n"));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return null;
    },
  });
  cleanups.push(() => tA.close());
  cleanups.push(() => tB.close());
  tA.start();
  tB.start();
  await Promise.all([tA.waitConnected(), tB.waitConnected()]);
  expect(relay.connectedEngines().sort()).toEqual([idA.id, idB.id].sort());
  expect(tA.status()).toEqual({ configured: true, connected: true, url: relay.origin, mode: "external" });

  // 1. Multi-chunk binary/text POST (> 128 KiB chunk size) over key-dialed vxp2p:// origin.
  const bigBody = "SECRET_MARKER_01" + "x".repeat(300_000);
  const fetcher = tA.fetchFor({ engineId: idB.id, publicKey: idB.publicKey, origin: p2pOriginOf(idB.id) });
  const res = await fetcher(`${p2pOriginOf(idB.id)}/api/test/echo`, {
    method: "POST",
    headers: { "content-type": "text/plain", "x-secret-hdr": "TOP_SECRET_HEADER_VALUE" },
    body: bigBody,
  });
  expect(res.status).toBe(200);
  const json = await res.json() as { method: string; len: number; head: string; hdr: string };
  expect(json).toEqual({ method: "POST", len: bigBody.length, head: "SECRET_MARKER_01", hdr: "TOP_SECRET_HEADER_VALUE" });

  // 2. Real-time SSE stream over key-dialed relay.
  const sseRes = await fetcher(`${p2pOriginOf(idB.id)}/api/test/sse`);
  expect(sseRes.status).toBe(200);
  expect(sseRes.headers.get("content-type")).toBe("text/event-stream");
  const sseText = await sseRes.text();
  expect(sseText).toContain("alpha-secret");
  expect(sseText).toContain("beta-secret");

  // 3. Zero-knowledge check: relay NEVER observed plaintext paths, headers, or payload strings!
  const wireDump = forwarded.join("\n");
  expect(wireDump).not.toContain("/api/test/echo");
  expect(wireDump).not.toContain("/api/test/sse");
  expect(wireDump).not.toContain("SECRET_MARKER_01");
  expect(wireDump).not.toContain("TOP_SECRET_HEADER_VALUE");
  expect(wireDump).not.toContain("alpha-secret");
  expect(wireDump).not.toContain("beta-secret");
});

test("relay dial refuses wrong peer publicKey (MITM protection), reports offline peers, and direct-to-relay fallback respects A2aTlsError", async () => {
  const relay = startP2pRelay({ host: "127.0.0.1", port: 0 });
  cleanups.push(() => relay.close());

  const idA = createEngineIdentity();
  const idB = createEngineIdentity();
  const wrongKey = createEngineIdentity().publicKey;
  const offlineId = createEngineIdentity();

  const tA = new P2pTransport({
    identity: idA,
    relay: { url: relay.origin },
    directFetch: ({ origin }) => Object.assign(async () => {
      if (origin === "https://pin-mismatch.test" || origin === "https://192.168.1.2:47822") throw new A2aTlsError("pin_mismatch", "Certificate pin mismatch");
      throw new Error("ECONNREFUSED");
    }, { preconnect: () => {} }) as typeof fetch,
  });
  const tB = new P2pTransport({
    identity: idB,
    relay: { url: relay.origin },
    handler: async () => Response.json({ ok: true, via: "relay" }),
  });
  cleanups.push(() => tA.close());
  cleanups.push(() => tB.close());
  tA.start();
  tB.start();
  await Promise.all([tA.waitConnected(), tB.waitConnected()]);

  // Wrong pinned public key -> handshake rejected BEFORE any request plaintext is sent.
  const wrongFetcher = tA.fetchFor({ engineId: idB.id, publicKey: wrongKey, origin: p2pOriginOf(idB.id) });
  await expect(wrongFetcher(`${p2pOriginOf(idB.id)}/api/test`)).rejects.toThrow("p2p_peer_key_mismatch");

  // Offline peer -> clean error.
  const offlineFetcher = tA.fetchFor({ engineId: offlineId.id, publicKey: offlineId.publicKey, origin: p2pOriginOf(offlineId.id) });
  await expect(offlineFetcher(`${p2pOriginOf(offlineId.id)}/api/test`)).rejects.toThrow("peer_offline");

  // Direct network failure falls back to E2E relay cleanly.
  const fallbackFetcher = tA.fetchFor({
    engineId: idB.id, publicKey: idB.publicKey, origin: "https://unreachable.test", certPin: "a".repeat(64),
  });
  const fallbackRes = await fallbackFetcher("https://unreachable.test/api/test");
  expect(await fallbackRes.json()).toEqual({ ok: true, via: "relay" });

  // The peer's account server got another address since the card was made: both are on the relay at the new one.
  const movedFetcher = tA.fetchFor({ engineId: idB.id, publicKey: idB.publicKey, origin: p2pOriginOf(idB.id), relayUrl: "http://127.0.0.1:1" });
  expect(await (await movedFetcher(`${p2pOriginOf(idB.id)}/api/test`)).json()).toEqual({ ok: true, via: "relay" });

  // Direct TLS pin mismatch (A2aTlsError) NEVER falls back to relay!
  const pinMismatchFetcher = tA.fetchFor({
    engineId: idB.id, publicKey: idB.publicKey, origin: "https://pin-mismatch.test", certPin: "a".repeat(64),
  });
  await expect(pinMismatchFetcher("https://pin-mismatch.test/api/test")).rejects.toThrow(A2aTlsError);

  // A private address may be another machine on this network: the relay is used, and still only reaches the peer's key.
  const elsewhere = { engineId: idB.id, origin: "https://192.168.1.2:47822", certPin: "a".repeat(64) };
  expect(await (await tA.fetchFor({ ...elsewhere, publicKey: idB.publicKey })("https://192.168.1.2:47822/api/test")).json()).toEqual({ ok: true, via: "relay" });
  await expect(tA.fetchFor({ ...elsewhere, publicKey: wrongKey })("https://192.168.1.2:47822/api/test")).rejects.toThrow("p2p_peer_key_mismatch");
});

import { afterEach, expect, test } from "bun:test";
import { createEngineIdentity, type EngineIdentity } from "../src/groups/identity.ts";
import { cloudRelayOptions, startCloudRelay } from "../src/p2p/cloud-run.ts";
import { p2pOriginOf, relayWsUrl, signRelayRegister } from "../src/p2p/crypto.ts";
import { P2pRelayClient } from "../src/p2p/relay-client.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

const member = (id: EngineIdentity) => ({ engineId: id.id, publicKey: id.publicKey });
function start(ids: EngineIdentity[], maxEngines = 16) {
  const server = startCloudRelay({ host: "127.0.0.1", port: 0, members: ids.map(member), maxEngines });
  cleanup.push(server.close);
  return server;
}

test("Cloud relay validates the entire membership and port before listening", () => {
  const a = member(createEngineIdentity());
  const b = member(createEngineIdentity());
  for (const rows of [null, {}, [], [a, a], [a, { ...b, engineId: a.engineId }], [a, { ...b, publicKey: a.publicKey }],
    [{ ...a, publicKey: "invalid" }], [{ ...a, privateKey: "do-not-log" }], [{ ...a, engineId: "" }]]) {
    expect(() => cloudRelayOptions({ VOXLOOM_RELAY_MEMBERS: JSON.stringify(rows) })).toThrow("Invalid VOXLOOM_RELAY_MEMBERS");
  }
  expect(() => cloudRelayOptions({})).toThrow("Invalid VOXLOOM_RELAY_MEMBERS");
  expect(() => cloudRelayOptions({ VOXLOOM_RELAY_MEMBERS: "{" })).toThrow("Invalid VOXLOOM_RELAY_MEMBERS");
  const env = { VOXLOOM_RELAY_MEMBERS: JSON.stringify([a, b]) };
  for (const PORT of ["", "0", "65536", "80foo", "-1"]) expect(() => cloudRelayOptions({ ...env, PORT })).toThrow("Invalid PORT");
  expect(cloudRelayOptions({ ...env, PORT: "8123" })).toEqual({ port: 8123, host: "0.0.0.0", members: [a, b] });
  expect(cloudRelayOptions({ ...env, VOXLOOM_PM_PUBLIC_READY: "1" }).publicReady).toBe(true);
  expect(() => cloudRelayOptions({ ...env, VOXLOOM_PM_PUBLIC_READY: "true" })).toThrow("Invalid VOXLOOM_PM_PUBLIC_READY");
  expect(() => startCloudRelay({ members: [a], maxEngines: 17 })).toThrow("Invalid relay capacity");
});

test("Cloud relay exposes only fixed probes, a WS upgrade and no friend directory", async () => {
  const who = createEngineIdentity();
  const server = start([who]);
  const client = new P2pRelayClient({ identity: who, relayUrl: server.origin });
  cleanup.push(() => client.close());
  await client.waitConnected(1500);
  for (const path of ["/startupz", "/healthz", "/relay/v1/health"]) {
    const res = await fetch(server.origin + path);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ ok: true });
  }
  for (const path of ["/", "/friends", "/metrics", "/relay/v1/connect?debug=1", "/.well-known/agent-card.json"]) {
    expect((await fetch(server.origin + path)).status).toBe(404);
  }
  expect((await fetch(server.origin + "/relay/v1/readiness")).status).toBe(404);
  expect((await fetch(server.origin + "/relay/v1/connect")).status).toBe(400);
  for (const action of ["get", "rotate", "lookup", "host"] as const) {
    await expect(client.friend(action, "ABCDEFGH")).rejects.toThrow("directory_unavailable");
  }
});

test("readiness is explicitly opted in and does not disclose the membership", async () => {
  const who = createEngineIdentity();
  const server = startCloudRelay({ host:"127.0.0.1", port:0, members:[member(who)], publicReady:true });
  cleanup.push(server.close);
  const response = await fetch(server.origin + "/relay/v1/readiness");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ready:true,protocol:"voxloom.pm-relay.v1",admission:"signed-members.v1"});
  expect((await fetch(server.origin + "/relay/v1/readiness?extra=1")).status).toBe(404);
});

/** Sign the relay's actual challenge with a disposable identity and capture its registration response. */
function register(origin: string, id: EngineIdentity, secret = id) {
  const socket = new WebSocket(relayWsUrl(origin));
  cleanup.push(() => socket.close());
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error("missing registration result")), 1500);
    socket.onmessage = event => {
      const msg = JSON.parse(String(event.data));
      if (msg.type === "hello") {
        const at = Date.now();
        socket.send(JSON.stringify({ type: "register", ...member(id), at, signature: signRelayRegister(secret, msg.challenge, at) }));
      } else {
        clearTimeout(deadline);
        resolve(msg);
      }
    };
  });
}

test("Cloud relay refuses guests, mismatched keys and invalid proof even when capacity is available", async () => {
  const a = createEngineIdentity(), b = createEngineIdentity();
  const server = start([a, b], 1);
  expect((await register(server.origin, createEngineIdentity())).code).toBe("not_granted");
  const otherKey = createEngineIdentity(a.id);
  expect((await register(server.origin, otherKey)).code).toBe("not_granted");
  expect((await register(server.origin, a, otherKey)).code).toBe("signature_refused");
  expect(await register(server.origin, a)).toEqual({ type: "registered", engineId: a.id });
  expect((await register(server.origin, b)).code).toBe("relay_full");
  expect((await register(server.origin, a)).type).toBe("registered");
  await server.close();
  await server.close();
});

test("Two members can dial by engine key over the existing encrypted tunnel", async () => {
  const a = createEngineIdentity(), b = createEngineIdentity();
  const server = start([a, b]);
  const sender = new P2pRelayClient({ identity: a, relayUrl: server.origin });
  const owner = new P2pRelayClient({ identity: b, relayUrl: server.origin, handler: async request => new Response(await request.text()) });
  cleanup.push(() => sender.close(), () => owner.close());
  sender.start();
  owner.start();
  await Promise.all([sender.waitConnected(), owner.waitConnected()]);
  const origin = p2pOriginOf(b.id);
  const dial = sender.dialFetch(b.id, b.publicKey);
  const result = await dial(origin + "/test-only", { method: "POST", body: "synthetic-roundtrip" });
  expect(await result.text()).toBe("synthetic-roundtrip");
});

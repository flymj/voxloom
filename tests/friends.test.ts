import { afterEach, expect, test } from "bun:test";
import { encodeContactCode, newContactSecret, newInviteId } from "../src/contacts/card.ts";
import { FriendDirectory } from "../src/friends/directory.ts";
import { FRIEND_LIMITS, friendEngineStatement } from "../src/friends/model.ts";
import { createEngineIdentity, type EngineIdentity } from "../src/groups/identity.ts";
import { p2pOriginOf } from "../src/p2p/crypto.ts";
import { startP2pRelay } from "../src/p2p/relay-server.ts";
import { P2pTransport } from "../src/p2p/transport.ts";
import { AGENT_API_FRIENDS } from "../src/agents/api/contract.ts";
import { FRIEND_REASONS } from "../sdk/agent-client/src/index.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length > 0) await cleanups.pop()!(); });

const relayUrl = "https://bots.example.com";
const cardOf = (engine: EngineIdentity, accountId: string) => encodeContactCode({ origin: p2pOriginOf(engine.id), relayUrl, engineId: engine.id, publicKey: engine.publicKey, accountId, displayName: accountId, inviteId: newInviteId(), secret: newContactSecret() });
const proofOf = (engine: EngineIdentity, name: string, url = relayUrl) => ({ engineId: engine.id, publicKey: engine.publicKey, proof: engine.sign(friendEngineStatement(url, name)) });

function setup() {
  const home = createEngineIdentity(), enabled = new Set(["ann", "bo", "cy", "dee"]), told: string[] = [];
  const clock = { now: 1_000_000 };
  const directory = new FriendDirectory({
    file: ":memory:", relayUrl, engine: home, now: () => clock.now, publish: id => told.push(id),
    accounts: { find: name => ["ann", "bo", "cy", "dee"].includes(name.toLowerCase()) ? name.toLowerCase() : null, username: id => id, enabled: id => enabled.has(id), visitor: id => id !== "ann" && id !== "dee" },
  });
  cleanups.push(() => directory.close());
  return { home, directory, enabled, told, clock };
}

test("a request hands the asker's card to the person who accepts, and a refusal or a block is not told", () => {
  const { home, directory, told, clock } = setup(), bo = createEngineIdentity(), cy = createEngineIdentity();
  expect(() => directory.request("bo", { username: "ann", card: cardOf(bo, "b") })).toThrow("Register the engine");
  expect(() => directory.register("bo", proofOf(bo, "ann"))).toThrow("did not sign");
  expect(() => directory.register("bo", proofOf(bo, "bo", "https://other.example.com"))).toThrow("did not sign");
  directory.register("bo", proofOf(bo, "bo"));
  directory.register("cy", proofOf(cy, "cy"));
  // Somebody else's engine cannot be claimed with another key.
  expect(() => directory.register("cy", proofOf(createEngineIdentity(bo.id), "cy"))).toThrow("another key");

  const card = cardOf(bo, "b");
  expect(() => directory.request("bo", { username: "nobody", card })).toThrow("Nobody here");
  expect(() => directory.request("bo", { username: "bo", card })).toThrow("your own");
  expect(directory.request("bo", { username: "Ann", card, note: "Hi" }).requests).toMatchObject([{ direction: "out", name: "ann", state: "pending", note: "Hi" }]);
  expect(told).toEqual(["bo", "ann"]);
  const [waiting] = directory.view("ann").requests;
  expect(waiting).toMatchObject({ direction: "in", name: "bo", state: "pending" });
  expect(waiting).not.toHaveProperty("inviteId");
  // Ann asks Bo meanwhile: his request is the answer.
  expect(directory.request("ann", { username: "bo", card: cardOf(home, "a") }).crossed).toBe(waiting!.requestId);
  expect(() => directory.accept("cy", waiting!.requestId)).toThrow("not there");
  // Bo's computer may be off: the card stays until the two are connected.
  expect(directory.accept("ann", waiting!.requestId)).toEqual({ card, name: "bo" });
  expect(directory.accept("ann", waiting!.requestId).card).toBe(card);
  expect(directory.view("bo").requests[0]!.state).toBe("accepted");
  expect(directory.finish("ann", waiting!.requestId).requests).toEqual([]);
  expect(directory.view("bo").requests).toEqual([]);

  directory.request("cy", { username: "ann", card: cardOf(cy, "c") });
  directory.remove("ann", directory.view("ann").requests[0]!.requestId);
  expect([directory.view("ann").requests.length, directory.view("cy").requests[0]!.state]).toEqual([0, "pending"]);
  directory.request("cy", { username: "ann", card: cardOf(cy, "c") });
  expect(directory.view("ann").requests).toHaveLength(1);
  expect(directory.block("ann", "cy")).toMatchObject({ requests: [], blocked: ["cy"] });
  expect(directory.request("cy", { username: "ann", card: cardOf(cy, "c") }).requests).toMatchObject([{ state: "pending" }]);
  expect([directory.view("ann").requests, directory.unblock("ann", "cy").blocked]).toEqual([[], []]);

  // Two accounts whose Agents are on the server itself share one engine.
  expect(directory.request("ann", { username: "dee", card: cardOf(home, "a") }).requests).toMatchObject([{ direction: "out", name: "dee", state: "pending" }]);
  expect(directory.accept("dee", directory.view("dee").requests[0]!.requestId).name).toBe("ann");
  clock.now += FRIEND_LIMITS.requestMs + 1;
  expect(directory.view("cy").requests).toEqual([]);
  for (let i = 0; i < FRIEND_LIMITS.triesMax; i += 1) expect(() => directory.request("cy", { username: "nobody", card: cardOf(cy, "c") })).toThrow("Nobody here");
  expect(() => directory.request("cy", { username: "ann", card: cardOf(cy, "c") })).toThrow("Too many");
  expect([...FRIEND_REASONS]).toEqual([...AGENT_API_FRIENDS.reasons]);
});

test("the server's relay connects its members with each other and anybody else only with the server's engine", async () => {
  const { home, directory, enabled } = setup(), bo = createEngineIdentity(), cy = createEngineIdentity(), stranger = createEngineIdentity();
  directory.register("bo", proofOf(bo, "bo"));
  directory.register("cy", proofOf(cy, "cy"));
  const relay = startP2pRelay({ access: { keyOf: id => directory.keyOf(id), hostEngineId: home.id } });
  cleanups.push(() => relay.close());
  const connect = async (identity: EngineIdentity) => {
    const transport = new P2pTransport({ identity, handler: async () => Response.json({ by: identity.id }), connectTimeoutMs: 1_500, handshakeTimeoutMs: 1_500 });
    cleanups.push(() => transport.close());
    transport.start();
    // Set while running, as at a sign-in.
    transport.setRelay({ url: relay.origin });
    await transport.waitConnected();
    return { ask: async (peer: EngineIdentity) => (await (await transport.fetchFor({ engineId: peer.id, publicKey: peer.publicKey })(`${p2pOriginOf(peer.id)}/x`)).json() as { by: string }).by };
  };
  const [h, b, c, s] = [await connect(home), await connect(bo), await connect(cy), await connect(stranger)];
  expect([await b.ask(cy), await b.ask(home), await h.ask(bo), await s.ask(home)]).toEqual([cy.id, home.id, bo.id, home.id]);
  await expect(s.ask(bo)).rejects.toThrow();
  await expect(b.ask(stranger)).rejects.toThrow();
  // Somebody else's key cannot take a member's place.
  await expect(connect(createEngineIdentity(cy.id))).rejects.toThrow("timeout");
  // An account that was removed is out at once.
  enabled.delete("cy");
  await expect(b.ask(cy)).rejects.toThrow();
}, 20_000);

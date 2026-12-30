import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContactLinkHandler } from "../src/contacts/link-server.ts";
import { ContactService } from "../src/contacts/service.ts";
import { ContactStore } from "../src/contacts/store.ts";
import { createEngineIdentity } from "../src/groups/identity.ts";
import { createGroupLinkHandler } from "../src/groups/link-server.ts";
import { eventSignerOf, GroupService } from "../src/groups/service.ts";
import { GroupStore } from "../src/groups/store.ts";
import { decodeA2aCard, encodeA2aCard, p2pA2aCardUrl, parseP2pA2aUrl } from "../src/p2p/a2a-card.ts";
import { p2pOriginOf } from "../src/p2p/crypto.ts";
import { startLocalHttpRelay, startP2pRelay } from "../src/p2p/relay-server.ts";
import { P2pTransport } from "../src/p2p/transport.ts";
import { PmEngine } from "../sdk/pm-link/engine.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "vl-simple-p2p-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("built-in local HTTP relay binds locally and tracks advertised LAN URL", async () => {
  const handle = startLocalHttpRelay({ preferredPort: 0, advertisedHost: "192.168.1.42" });
  cleanups.push(() => handle.close());
  expect(handle.dialUrl).toBe(`http://127.0.0.1:${handle.port}`);
  expect(handle.advertiseUrl()).toBe(`http://192.168.1.42:${handle.port}`);

  const idA = createEngineIdentity();
  const idB = createEngineIdentity();
  const tA = new P2pTransport({
    identity: idA,
    relay: { url: handle.advertiseUrl(), dialUrl: handle.dialUrl, mode: "local", advertiseUrl: () => handle.advertiseUrl() },
  });
  const tB = new P2pTransport({
    identity: idB,
    relay: { url: handle.dialUrl },
    handler: async req => Response.json({ ok: true, path: new URL(req.url).pathname }),
  });
  cleanups.push(() => { tA.close(); tB.close(); });
  tA.start();
  tB.start();
  await Promise.all([tA.waitConnected(), tB.waitConnected()]);
  expect(tA.status()).toMatchObject({ configured: true, connected: true, mode: "local", url: `http://192.168.1.42:${handle.port}` });
  const res = await tA.fetchFor({ engineId: idB.id, publicKey: idB.publicKey, origin: p2pOriginOf(idB.id), relayUrl: handle.dialUrl })(
    `${p2pOriginOf(idB.id)}/ping`,
  );
  expect(await res.json()).toEqual({ ok: true, path: "/ping" });
});

test("vxa1_ A2A card codec round-trips and rejects tampered cards", () => {
  const eng = createEngineIdentity();
  const key = `vlu_${"a".repeat(43)}`;
  const card = encodeA2aCard({
    name: "Helper Bot",
    agentId: "helper-1",
    engineId: eng.id,
    publicKey: eng.publicKey,
    relayUrl: "http://192.168.1.10:47830/",
    key,
  });
  expect(card.startsWith("vxa1_")).toBe(true);
  const decoded = decodeA2aCard(card);
  expect(decoded).toEqual({
    name: "Helper Bot",
    agentId: "helper-1",
    engineId: eng.id,
    publicKey: eng.publicKey,
    relayUrl: "http://192.168.1.10:47830",
    key,
  });
  const url = p2pA2aCardUrl(eng.id, "helper-1");
  expect(parseP2pA2aUrl(url)).toMatchObject({ engineId: eng.id, agentId: "helper-1", authority: p2pOriginOf(eng.id) });
  expect(() => decodeA2aCard(`${card.slice(0, -1)}f`)).toThrow();
});

test("reusable auto-accept contact card makes multiple peers instant mutual friends with group auto-join, and rotate revokes old secret", async () => {
  const relay = startP2pRelay({ host: "127.0.0.1", port: 0 });
  cleanups.push(() => relay.close());
  const dir = tempDir();
  const creds = CredentialStore.open(join(dir, "creds.json"));

  const mk = (name: string) => {
    const id = createEngineIdentity();
    const store = ContactStore.open(":memory:");
    const t = new P2pTransport({ identity: id, relay: { url: relay.origin } });
    const svc = new ContactService({
      store,
      engine: { identity: id, relayLink: { url: relay.origin, mode: "external" } },
      directory: { accountLabel: () => name, accountEnabled: () => true },
      cardSecrets: { get: a => creds.getContactCardSecret(a), put: (a, s) => creds.putContactCardSecret(a, s), delete: a => creds.deleteContactCardSecret(a) },
      transport: peer => t.fetchFor({ engineId: peer.engineId, publicKey: peer.publicKey, origin: peer.origin, relayUrl: peer.relayUrl ?? relay.origin }),
      resolveAddress: async () => ({ decision: "ok", addresses: ["127.0.0.1"] }),
    });
    cleanups.push(() => { t.close(); store.close(); });
    return { id, store, t, svc };
  };

  const alice = mk("Alice"), bob = mk("Bob"), carol = mk("Carol");
  for (const p of [alice, bob, carol]) {
    const handler = createContactLinkHandler(p.svc);
    p.t.setHandler(async req => await handler(req));
    p.t.start();
  }
  await Promise.all([alice.t.waitConnected(), bob.t.waitConnected(), carol.t.waitConnected()]);

  const card1 = alice.svc.createInvite("acct-a", { reusable: true });
  const card1Again = alice.svc.createInvite("acct-a", { reusable: true });
  expect(card1Again.code).toBe(card1.code);

  const bobView = await bob.svc.connect("acct-b", card1.code, true);
  const carolView = await carol.svc.connect("acct-c", card1.code, true);
  expect(bobView.state).toBe("active");
  expect(carolView.state).toBe("active");
  expect(alice.svc.list("acct-a").filter(c => c.state === "active").length).toBe(2);
  expect(alice.store.grants(alice.svc.list("acct-a")[0]!.contactId).joinGroups).toBe(true);
  expect(bob.store.grants(bobView.contactId).joinGroups).toBe(true);

  const card2 = alice.svc.createInvite("acct-a", { reusable: true, rotate: true });
  expect(card2.code).not.toBe(card1.code);
  const dave = mk("Dave");
  dave.t.start();
  await dave.t.waitConnected();
  await expect(dave.svc.connect("acct-d", card1.code, true)).rejects.toThrow();
  expect((await dave.svc.connect("acct-d", card2.code, true)).state).toBe("active");
});

test("reusable Team Card lets multiple engines join the same group and rotate invalidates old card", async () => {
  const relay = startP2pRelay({ host: "127.0.0.1", port: 0 });
  cleanups.push(() => relay.close());
  const dir = tempDir();
  const creds = CredentialStore.open(join(dir, "team-creds.json"));

  const mk = (name: string) => {
    const id = createEngineIdentity();
    const store = GroupStore.open(":memory:", { signer: eventSignerOf(id) });
    const t = new P2pTransport({ identity: id, relay: { url: relay.origin } });
    const tokens = new Map<string, string>();
    const svc = new GroupService({
      store,
      engine: { identity: id, get relayLink() { return t.relayLink(); } },
      secrets: { get: g => tokens.get(g) ?? null, put: (g, tok) => { tokens.set(g, tok); }, delete: g => { tokens.delete(g); } },
      cardSecrets: { get: g => creds.getGroupCardSecret(g), put: (g, s) => creds.putGroupCardSecret(g, s), delete: g => creds.deleteGroupCardSecret(g) },
      transport: link => t.fetchFor({ engineId: link.homeEngineId, publicKey: link.homePublicKey, origin: link.homeOrigin, relayUrl: link.homeRelayUrl ?? relay.origin }),
      directory: { agent: () => null, accountLabel: () => name, accountEnabled: () => true },
      turns: {
        async start() { return { runId: "noop" }; },
        async poll(_a, _r, cursor) { return { state: "done" as const, cursor: cursor + 1, deltas: [], status: "completed" as const, text: null }; },
        async cancel() { /* noop */ },
      },
    });
    cleanups.push(() => { svc.close(); t.close(); store.close(); });
    return { id, t, svc };
  };

  const alice = mk("Alice"), bob = mk("Bob"), carol = mk("Carol");
  for (const p of [alice, bob, carol]) {
    const handler = createGroupLinkHandler(p.svc);
    p.t.setHandler(async req => await handler(req));
    p.t.start();
  }
  await Promise.all([alice.t.waitConnected(), bob.t.waitConnected(), carol.t.waitConnected()]);

  const group = alice.svc.create("acct-a", { name: "Shared Team", agents: [] });
  const invite1 = alice.svc.createInvitation("acct-a", group.groupId, { reusable: true });
  const invite1Again = alice.svc.createInvitation("acct-a", group.groupId, { reusable: true });
  expect(invite1Again.code).toBe(invite1.code);

  const bobJoined = await bob.svc.acceptInvitation("acct-b", { code: invite1.code, agents: [], asHumanOnly: true });
  const carolJoined = await carol.svc.acceptInvitation("acct-c", { code: invite1.code, agents: [], asHumanOnly: true });
  expect(bobJoined.groupId).toBe(group.groupId);
  expect(carolJoined.groupId).toBe(group.groupId);

  const view = alice.svc.get("acct-a", group.groupId);
  const invView = view.invitations.find(i => i.invitationId === invite1.invitationId);
  expect(invView?.reusable).toBe(true);
  expect(invView?.useCount).toBe(2);
  expect(invView?.state).toBe("open");

  const invite2 = alice.svc.createInvitation("acct-a", group.groupId, { reusable: true, rotate: true });
  expect(invite2.code).not.toBe(invite1.code);
  const dave = mk("Dave");
  dave.t.start();
  await dave.t.waitConnected();
  await expect(dave.svc.acceptInvitation("acct-d", { code: invite1.code, agents: [], asHumanOnly: true })).rejects.toThrow();
  expect((await dave.svc.acceptInvitation("acct-d", { code: invite2.code, agents: [], asHumanOnly: true })).groupId).toBe(group.groupId);
});

test("pm-link op: remove deletes an outbound link and its local tasks", async () => {
  const relay = startP2pRelay({ host: "127.0.0.1", port: 0 });
  cleanups.push(() => relay.close());
  const dirA = tempDir(), dirB = tempDir();
  const owner = new PmEngine({ home: dirA, role: "aerie", workProbe: async () => false, readinessFetch: async () => new Response(null, { status: 403 }) });
  const peer = new PmEngine({ home: dirB, role: "flybots", workProbe: async () => false, readinessFetch: async () => new Response(null, { status: 403 }) });
  cleanups.push(() => { owner.close(); peer.close(); });
  await owner.call({ op: "configure", network: { mode: "custom", url: relay.origin } });
  await peer.call({ op: "configure", network: { mode: "custom", url: relay.origin } });
  const route = JSON.stringify({ namespace: "test", workspace: "/synthetic/project", session: "pm" });
  const exported = await owner.call({ op: "export", route, name: "Owner Agent" });
  expect(exported.invite).toBeTruthy();
  const imported = await peer.call({ op: "import", invite: exported.invite! });
  expect(imported.contacts.length).toBe(1);
  const contactId = imported.contacts[0]!.id;
  const afterRemove = await peer.call({ op: "remove", contactId });
  expect(afterRemove.contacts).toEqual([]);
});

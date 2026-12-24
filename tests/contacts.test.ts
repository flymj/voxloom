import { describe, expect, test } from "bun:test";
import { createEngineIdentity, fingerprintOf } from "../src/groups/identity.ts";
import { decodeContactCode, encodeContactCode, parseContactAuth, signContactAuth } from "../src/contacts/card.ts";
import { createContactLinkHandler } from "../src/contacts/link-server.ts";
import { CONTACT_LIMITS, ContactError } from "../src/contacts/model.ts";
import { ContactService, type ContactPeerAddress } from "../src/contacts/service.ts";
import { ContactStore } from "../src/contacts/store.ts";
import { p2pOriginOf } from "../src/p2p/crypto.ts";

const PIN_A = "a".repeat(64);
const PIN_B = "b".repeat(64);

interface Engine { service: ContactService; store: ContactStore; origin: string; pin: string; id: string; publicKey: string; sign: (payload: string) => string; events: Array<[string, string]> }

/** Two (or more) engines in one process: each origin is served by that engine's contact link handler, behind a check of the pin. */
type Resolve = (url: URL, options: { allowPrivate?: boolean }) => Promise<{ decision: string; addresses: string[] }>;
function network(opts: { now?: () => number; resolveAddress?: Resolve } = {}) {
  const handlers = new Map<string, { pin: string; handle: (request: Request) => Promise<Response | null> }>();
  const down = new Set<string>();
  const calls: string[] = [];
  const dialed: Array<string | undefined> = [];
  const transport = (peer: ContactPeerAddress): typeof fetch => (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(String(input));
    const target = handlers.get(url.origin);
    if (target === undefined || down.has(url.origin) || target.pin !== peer.certPin) throw new Error("unreachable");
    calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
    dialed.push(peer.resolvedAddress);
    return (await target.handle(new Request(url.toString(), init as RequestInit))) ?? new Response(null, { status: 404 });
  }) as typeof fetch;
  const make = (name: string, pin: string | null, accounts: Record<string, string>, originOverride?: string): Engine => {
    const identity = createEngineIdentity();
    const store = ContactStore.open(":memory:");
    const origin = originOverride ?? `https://${name}.example:47822`;
    const events: Array<[string, string]> = [];
    const service = new ContactService({
      store,
      engine: { identity, ...(pin === null ? {} : { publicLink: { origin, certPin: pin } }) },
      directory: { accountLabel: id => accounts[id] ?? null, accountEnabled: id => id in accounts },
      transport,
      publish: (accountId, contactId) => events.push([accountId, contactId]),
      resolveAddress: opts.resolveAddress ?? (async () => ({ decision: "ok", addresses: [] })),
      ...(opts.now === undefined ? {} : { now: opts.now }),
    });
    if (pin !== null) handlers.set(origin, { pin, handle: createContactLinkHandler(service) });
    return { service, store, origin, pin: pin ?? "", id: identity.id, publicKey: identity.publicKey, sign: payload => identity.sign(payload), events };
  };
  return { make, down, calls, dialed, handlers };
}

describe("contact card", () => {
  test("round-trips, and refuses a cut, a changed or a foreign string", () => {
    const identity = createEngineIdentity();
    const body = { origin: "https://ada.example:47822", certPin: PIN_A, engineId: identity.id, publicKey: identity.publicKey, accountId: "ada", displayName: "Ada Lovelace", inviteId: "ci_0123456789abcdef", secret: "s".repeat(43), note: "From the IPD sync" };
    const code = encodeContactCode(body);
    expect(code.startsWith("vxc1_")).toBe(true);
    expect(decodeContactCode(`  ${code.slice(0, 40)}\n${code.slice(40)}  `)).toEqual(body);
    expect(() => decodeContactCode(code.slice(0, -3))).toThrow(ContactError);
    const tampered = code.replace(/_([0-9a-f]{8})$/u, (_, sum: string) => `_${sum === "00000000" ? "11111111" : "00000000"}`);
    expect(() => decodeContactCode(tampered)).toThrow(/damaged/u);
    expect(() => decodeContactCode("vxgi1_abc_12345678")).toThrow(/not a contact card/u);
    expect(() => decodeContactCode(42)).toThrow(ContactError);
  });

  test("an http address or a missing pin is not a card", () => {
    const identity = createEngineIdentity();
    const base = { certPin: PIN_A, engineId: identity.id, publicKey: identity.publicKey, accountId: "ada", displayName: "Ada", inviteId: "ci_0123456789abcdef", secret: "s".repeat(43) };
    expect(() => decodeContactCode(encodeContactCode({ ...base, origin: "http://ada.example" }))).toThrow(/address/u);
    expect(() => decodeContactCode(encodeContactCode({ ...base, origin: "https://ada.example", certPin: "nope" }))).toThrow(/pin/u);
    expect(() => decodeContactCode(encodeContactCode({ ...base, origin: "https://ada.example", displayName: "a\u0007b" }))).toThrow(/person/u);
  });

  test("a contact-link signature is its own scheme", () => {
    const identity = createEngineIdentity();
    const header = signContactAuth(identity, { audience: "eng_" + "x".repeat(22), subject: "ci_0123456789abcdef", method: "post", path: "/api/contact-link/v1/requests", at: 1_700_000_000_000 });
    expect(header.startsWith("VoxContact v1.")).toBe(true);
    expect(parseContactAuth(header)?.engineId).toBe(identity.id);
    expect(parseContactAuth(header.replace("VoxContact", "VoxEngine"))).toBeNull();
  });
});

describe("contacts between two engines", () => {
  test("a card used once becomes a request; accepting makes both sides active", async () => {
    const net = network();
    const ada = net.make("ada", PIN_A, { ada: "Ada" });
    const bo = net.make("bo", PIN_B, { bo: "Bo" });
    const card = ada.service.createInvite("ada", { note: "Let's connect our agents" });
    expect(ada.service.invites("ada")).toEqual([expect.objectContaining({ inviteId: card.inviteId, state: "open", expired: false, note: "Let's connect our agents" })]);

    const preview = bo.service.preview("bo", card.code);
    expect(preview.peer).toEqual({ displayName: "Ada", engineFingerprint: fingerprintOf(ada.publicKey) });
    expect(preview.existing).toBeNull();

    const sent = await bo.service.connect("bo", card.code);
    expect(sent).toMatchObject({ state: "pending_out", direction: "out", peer: { displayName: "Ada" }, note: "Let's connect our agents" });
    const [request] = ada.service.list("ada");
    expect(request).toMatchObject({ state: "pending_in", direction: "in", peer: { displayName: "Bo", engineFingerprint: fingerprintOf(bo.publicKey) } });
    expect(ada.service.invites("ada")[0]!.state).toBe("used");
    expect(ada.events).toEqual([["ada", request!.contactId]]);

    const accepted = await ada.service.accept("ada", request!.contactId);
    expect(accepted.state).toBe("active");
    // Bo's engine was told at once (it gave its address in the request).
    expect(bo.service.get("bo", sent.contactId).state).toBe("active");
    expect(accepted.noticePending).toBeUndefined();
  });

  test("an invitee without a public address learns the answer by asking", async () => {
    const net = network();
    const ada = net.make("ada", PIN_A, { ada: "Ada" });
    const bo = net.make("bo", null, { bo: "Bo" });
    const sent = await bo.service.connect("bo", ada.service.createInvite("ada", {}).code);
    const [request] = ada.service.list("ada");
    const accepted = await ada.service.accept("ada", request!.contactId);
    expect(accepted).toMatchObject({ state: "active" });
    expect(bo.service.get("bo", sent.contactId).state).toBe("pending_out");
    await bo.service.sync();
    expect(bo.service.get("bo", sent.contactId).state).toBe("active");
    // Ada cannot reach Bo, so a removal by Ada reaches Bo with the next background pass.
    await ada.service.remove("ada", request!.contactId);
    expect(bo.service.get("bo", sent.contactId).state).toBe("active");
    await bo.service.sync();
    expect(bo.service.get("bo", sent.contactId)).toMatchObject({ state: "removed", endedBy: "them" });
  });

  test("a decline is seen by the invitee; the card cannot be used twice", async () => {
    const net = network();
    const ada = net.make("ada", PIN_A, { ada: "Ada" });
    const bo = net.make("bo", PIN_B, { bo: "Bo" });
    const cy = net.make("cy", PIN_B.replace(/b/gu, "c"), { cy: "Cy" });
    const card = ada.service.createInvite("ada", {});
    const sent = await bo.service.connect("bo", card.code);
    await ada.service.decline("ada", ada.service.list("ada")[0]!.contactId);
    expect(bo.service.get("bo", sent.contactId)).toMatchObject({ state: "declined", endedBy: "them" });
    await expect(cy.service.connect("cy", card.code)).rejects.toMatchObject({ reason: "invite_used" });
    expect(cy.service.list("cy")).toEqual([]);
  });

  test("using a card again is the same request, and a contact can be removed from either side", async () => {
    const net = network();
    const ada = net.make("ada", PIN_A, { ada: "Ada" });
    const bo = net.make("bo", PIN_B, { bo: "Bo" });
    const code = ada.service.createInvite("ada", {}).code;
    const first = await bo.service.connect("bo", code);
    const again = await bo.service.connect("bo", code);
    expect(again.contactId).toBe(first.contactId);
    expect(ada.service.list("ada")).toHaveLength(1);
    await ada.service.accept("ada", ada.service.list("ada")[0]!.contactId);
    const removed = await bo.service.remove("bo", first.contactId);
    expect(removed).toMatchObject({ state: "removed", endedBy: "you" });
    expect(ada.service.list("ada")[0]).toMatchObject({ state: "removed", endedBy: "them" });
  });

  test("a revoked or expired card is refused, and a wrong secret locks the card", async () => {
    let now = 1_800_000_000_000;
    const net = network({ now: () => now });
    const ada = net.make("ada", PIN_A, { ada: "Ada" });
    const bo = net.make("bo", PIN_B, { bo: "Bo" });
    const revoked = ada.service.createInvite("ada", {});
    ada.service.revokeInvite("ada", revoked.inviteId);
    await expect(bo.service.connect("bo", revoked.code)).rejects.toMatchObject({ reason: "invite_revoked" });

    const short = ada.service.createInvite("ada", { expiresInDays: 1 });
    now += 2 * 86_400_000;
    await expect(bo.service.connect("bo", short.code)).rejects.toMatchObject({ reason: "invite_expired" });

    const target = ada.service.createInvite("ada", {});
    const decoded = decodeContactCode(target.code);
    const forged = encodeContactCode({ ...decoded, secret: "x".repeat(43) });
    for (let i = 0; i < CONTACT_LIMITS.failuresMax; i++) await expect(bo.service.connect("bo", forged)).rejects.toMatchObject({ reason: "invite_invalid" });
    await expect(bo.service.connect("bo", target.code)).rejects.toMatchObject({ reason: "invite_locked" });
    expect(bo.service.list("bo")).toEqual([]);
  });

  test("an engine that changes its key is refused, and your own card is refused", async () => {
    const net = network();
    const ada = net.make("ada", PIN_A, { ada: "Ada", ann: "Ann" });
    const bo = net.make("bo", PIN_B, { bo: "Bo" });
    await bo.service.connect("bo", ada.service.createInvite("ada", {}).code);
    const second = decodeContactCode(ada.service.createInvite("ann", {}).code);
    const impostor = createEngineIdentity();
    await expect(bo.service.connect("bo", encodeContactCode({ ...second, publicKey: impostor.publicKey }))).rejects.toMatchObject({ reason: "engine_key_mismatch" });
    await expect(ada.service.connect("ada", ada.service.createInvite("ada", {}).code)).rejects.toMatchObject({ reason: "own_code" });
    // Another account of the same engine may use it.
    const own = await ada.service.connect("ann", ada.service.createInvite("ada", {}).code);
    expect(own.state).toBe("pending_out");
  });

  test("an unreachable inviter leaves nothing behind; a pending removal notice is retried", async () => {
    const net = network();
    const ada = net.make("ada", PIN_A, { ada: "Ada" });
    const bo = net.make("bo", PIN_B, { bo: "Bo" });
    const code = ada.service.createInvite("ada", {}).code;
    net.down.add(ada.origin);
    await expect(bo.service.connect("bo", code)).rejects.toMatchObject({ code: "unavailable", reason: "peer_unreachable" });
    expect(bo.service.list("bo")).toEqual([]);
    net.down.delete(ada.origin);
    const sent = await bo.service.connect("bo", code);
    await ada.service.accept("ada", ada.service.list("ada")[0]!.contactId);
    net.down.add(ada.origin);
    expect(await bo.service.remove("bo", sent.contactId)).toMatchObject({ state: "removed", noticePending: true });
    expect(ada.service.list("ada")[0]!.state).toBe("active");
    net.down.delete(ada.origin);
    await bo.service.sync();
    expect(bo.service.get("bo", sent.contactId).noticePending).toBeUndefined();
    expect(ada.service.list("ada")[0]).toMatchObject({ state: "removed", endedBy: "them" });
  });

  test("a notice waits while the other engine is connected but does not listen to contacts, and an old entry does not stop a new request", async () => {
    const net = network();
    const ada = net.make("ada", PIN_A, { ada: "Ada" });
    const bo = net.make("bo", PIN_B, { bo: "Bo" });
    const befriend = async () => { const sent = await bo.service.connect("bo", ada.service.createInvite("ada", {}).code); await ada.service.accept("ada", ada.service.list("ada").find(row => row.state === "pending_in")!.contactId); return sent.contactId; };
    const first = await befriend(), listening = net.handlers.get(bo.origin)!;
    net.handlers.set(bo.origin, { ...listening, handle: async () => Response.json({ code: "not_found", message: "Not found." }, { status: 404 }) });
    expect(await ada.service.remove("ada", ada.service.list("ada")[0]!.contactId)).toMatchObject({ state: "removed", noticePending: true });
    await ada.service.sync();
    expect(bo.service.get("bo", first).state).toBe("active");
    net.handlers.set(bo.origin, listening);
    await ada.service.sync();
    expect(bo.service.get("bo", first)).toMatchObject({ state: "removed", endedBy: "them" });

    const second = await befriend();
    const row = ada.store.live("ada", bo.id, "bo")!;
    ada.store.update(row.contactId, row.revision, { state: "removed", endedBy: "you" }, Date.now()); // the news is lost
    expect((await bo.service.connect("bo", ada.service.createInvite("ada", {}).code)).state).toBe("pending_out");
    expect(bo.service.get("bo", second).state).toBe("removed");
  });

  test("both people asking: using the card of someone whose request waits accepts it", async () => {
    const net = network();
    const ada = net.make("ada", PIN_A, { ada: "Ada" });
    const bo = net.make("bo", PIN_B, { bo: "Bo" });
    const sent = await bo.service.connect("bo", ada.service.createInvite("ada", {}).code);
    const [request] = ada.service.list("ada");
    const mutual = await ada.service.connect("ada", bo.service.createInvite("bo", {}).code);
    expect(mutual).toMatchObject({ contactId: request!.contactId, state: "active" });
    expect(bo.service.get("bo", sent.contactId).state).toBe("active");
    expect(bo.service.invites("bo")[0]!.state).toBe("open");
  });

  test("no public address: no card; no engine: unavailable", () => {
    const net = network();
    const bo = net.make("bo", null, { bo: "Bo" });
    expect(() => bo.service.createInvite("bo", {})).toThrow(expect.objectContaining({ reason: "no_public_origin" }));
    const bare = new ContactService({ store: ContactStore.open(":memory:"), directory: { accountLabel: () => null, accountEnabled: () => true } });
    expect(bare.available()).toBe(false);
    expect(() => bare.createInvite("x", {})).toThrow(expect.objectContaining({ reason: "no_engine" }));
  });
});

describe("addresses a peer offers", () => {
  test("loopback and metadata addresses offered by an invitee are never dialed: it follows by asking", async () => {
    for (const offered of ["https://127.0.0.1:47822", "https://169.254.169.254", "https://localhost:9"]) {
      const net = network();
      const ada = net.make("ada", PIN_A, { ada: "Ada" });
      const bo = net.make("bo", PIN_B, { bo: "Bo" }, offered);
      const sent = await bo.service.connect("bo", ada.service.createInvite("ada", {}).code);
      const [request] = ada.service.list("ada");
      expect(ada.store.contact(request!.contactId)!.peerOrigin).toBeNull();
      net.calls.length = 0;
      expect(await ada.service.accept("ada", request!.contactId)).toMatchObject({ state: "active" });
      expect(net.calls).toEqual([]);
      await bo.service.sync();
      expect(bo.service.get("bo", sent.contactId).state).toBe("active");
    }
  });

  test("a private address offered by an invitee is dialed only when this engine is on a private network too", async () => {
    const lan: Resolve = (url, options) => Promise.resolve({ decision: url.hostname.startsWith("10.") ? (options.allowPrivate === true ? "ok" : "private") : "ok", addresses: [url.hostname] });
    const net = network({ resolveAddress: lan });
    const ada = net.make("ada", PIN_A, { ada: "Ada" });
    const bo = net.make("bo", PIN_B, { bo: "Bo" }, "https://10.0.0.7:47822");
    await bo.service.connect("bo", ada.service.createInvite("ada", {}).code);
    expect(ada.store.contact(ada.service.list("ada")[0]!.contactId)!.peerOrigin).toBeNull();

    const office = network({ resolveAddress: lan });
    const cy = office.make("cy", PIN_A, { cy: "Cy" }, "https://10.0.0.5:47822");
    const di = office.make("di", PIN_B, { di: "Di" }, "https://10.0.0.6:47822");
    const sent = await di.service.connect("di", cy.service.createInvite("cy", {}).code);
    const [request] = cy.service.list("cy");
    expect(cy.store.contact(request!.contactId)!.peerOrigin).toBe("https://10.0.0.6:47822");
    await cy.service.accept("cy", request!.contactId);
    expect(di.service.get("di", sent.contactId).state).toBe("active");
    // The notice went to the IP the policy approved, not to a second lookup of the name.
    expect(office.dialed.at(-1)).toBe("10.0.0.6");
  });

  test("a name that resolves to loopback or metadata is never dialed, even though the general policy lets loopback names through", async () => {
    // As net-policy answers for a name: loopback addresses count as "ok" there (ordinary peers), metadata as "private".
    const dns: Record<string, string[]> = { "localtest.example": ["127.0.0.1"], "rebind.example": ["93.184.216.34", "::1"], "meta.example": ["169.254.169.254"] };
    const resolve: Resolve = async url => {
      const addresses = dns[url.hostname] ?? ["93.184.216.34"];
      return { decision: addresses.includes("169.254.169.254") ? "private" : "ok", addresses };
    };
    for (const host of Object.keys(dns)) {
      const net = network({ resolveAddress: resolve });
      const ada = net.make("ada", PIN_A, { ada: "Ada" });
      const bo = net.make("bo", PIN_B, { bo: "Bo" }, `https://${host}:47822`);
      await bo.service.connect("bo", ada.service.createInvite("ada", {}).code);
      const [request] = ada.service.list("ada");
      expect(ada.store.contact(request!.contactId)!.peerOrigin).toBeNull();
      net.calls.length = 0;
      await ada.service.accept("ada", request!.contactId);
      expect(net.calls).toEqual([]);
    }
  });

  test("a taken-back or expired card changes nothing on an existing relation", async () => {
    let now = 1_800_000_000_000;
    const net = network({ now: () => now });
    const ada = net.make("ada", PIN_A, { ada: "Ada" });
    const bo = net.make("bo", PIN_B, { bo: "Bo" });
    await bo.service.connect("bo", ada.service.createInvite("ada", {}).code);
    const [row] = ada.service.list("ada");
    await ada.service.accept("ada", row!.contactId);
    const before = ada.store.contact(row!.contactId)!;
    const spare = ada.service.createInvite("ada", {});
    ada.service.revokeInvite("ada", spare.inviteId);
    // Bo's engine forgot its row and uses a taken-back card: refused, and Ada's row is untouched.
    bo.store.deleteContact(bo.service.list("bo")[0]!.contactId);
    await expect(bo.service.connect("bo", spare.code)).rejects.toMatchObject({ reason: "invite_revoked" });
    const late = ada.service.createInvite("ada", { expiresInDays: 1 });
    now += 2 * 86_400_000;
    await expect(bo.service.connect("bo", late.code)).rejects.toMatchObject({ reason: "invite_expired" });
    expect(ada.store.contact(row!.contactId)).toEqual(before);
  });
});

describe("contact link", () => {
  test("unsigned, foreign, replayed and stale calls are refused", async () => {
    const net = network();
    const ada = net.make("ada", PIN_A, { ada: "Ada" });
    const bo = net.make("bo", PIN_B, { bo: "Bo" });
    const sent = await bo.service.connect("bo", ada.service.createInvite("ada", {}).code);
    const [request] = ada.service.list("ada");
    const handler = createContactLinkHandler(ada.service);
    const path = `/api/contact-link/v1/contacts/${request!.contactId}`;
    const ask = (authorization?: string) => handler(new Request(`${ada.origin}${path}`, authorization === undefined ? {} : { headers: { authorization } }));

    expect((await ask())?.status).toBe(401);
    const stranger = createEngineIdentity();
    expect((await ask(signContactAuth(stranger, { audience: ada.id, subject: request!.contactId, method: "GET", path, at: Date.now() })))?.status).toBe(401);

    // Bo's engine, signing for real: the first call answers, the same header again is a replay.
    const signer = { id: bo.id, publicKey: bo.publicKey, fingerprint: fingerprintOf(bo.publicKey), sign: bo.sign };
    const header = signContactAuth(signer, { audience: ada.id, subject: request!.contactId, method: "GET", path, at: Date.now() });
    expect((await ask(header))?.status).toBe(200);
    expect((await ask(header))?.status).toBe(401);
    const stale = signContactAuth(signer, { audience: ada.id, subject: request!.contactId, method: "GET", path, at: Date.now() - 10 * 60_000 });
    expect((await ask(stale))?.status).toBe(401);
    const other = signContactAuth(signer, { audience: ada.id, subject: request!.contactId, method: "GET", path: `${path}/notice`, at: Date.now() });
    expect((await ask(other))?.status).toBe(401);

    expect(await handler(new Request(`${ada.origin}/api/contact-link/v1/nope`))).toMatchObject({ status: 404 });
    expect(await handler(new Request(`${ada.origin}/api/group-link/v1/groups/x/join`))).toBeNull();
    expect(sent.state).toBe("pending_out");
  });

  test("a body over the limit is refused", async () => {
    const net = network();
    const ada = net.make("ada", PIN_A, { ada: "Ada" });
    const handler = createContactLinkHandler(ada.service);
    const response = await handler(new Request(`${ada.origin}/api/contact-link/v1/requests`, { method: "POST", body: "x".repeat(CONTACT_LIMITS.bodyMaxBytes + 1) }));
    expect(response?.status).toBe(413);
  });
});

describe("friends", () => {
  test("go by the relay alone, also when a card or an engine still names a direct address", async () => {
    const relayUrl = "https://bots.example.com", dialed: string[] = [];
    const handlers = new Map<string, (request: Request) => Promise<Response | null>>();
    const make = (name: string) => {
      const identity = createEngineIdentity(), store = ContactStore.open(":memory:");
      const service = new ContactService({
        store, engine: { identity, publicLink: { origin: `https://${name}.example:47822`, certPin: PIN_A }, relayLink: { url: relayUrl } },
        directory: { accountLabel: id => id, accountEnabled: () => true }, resolveAddress: async () => ({ decision: "ok", addresses: [] }),
        transport: peer => (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          const url = new URL(String(input));
          dialed.push(peer.origin);
          return await handlers.get(peer.origin)!(new Request(`https://relay.invalid${url.pathname}`, init)) ?? new Response(null, { status: 404 });
        }) as typeof fetch,
      });
      handlers.set(p2pOriginOf(identity.id), createContactLinkHandler(service));
      return { service, store, identity };
    };
    const ada = make("ada"), bob = make("bob");
    const { code } = ada.service.createInvite("ada", { friend: true });
    expect(decodeContactCode(code)).toMatchObject({ origin: p2pOriginOf(ada.identity.id), relayUrl });
    expect(decodeContactCode(code).certPin).toBeUndefined();
    // A card of a version that put the direct address on it.
    const older = encodeContactCode({ ...decodeContactCode(code), origin: "https://192.0.2.2:47822", certPin: PIN_A });
    expect(bob.service.preview("bob", older, true).address).toMatchObject({ origin: p2pOriginOf(ada.identity.id), relayUrl });
    expect(bob.service.preview("bob", older).address).toMatchObject({ origin: "https://192.0.2.2:47822" });
    const contact = await bob.service.connect("bob", older, true);
    expect(contact.state).toBe("active");
    expect(dialed).toEqual([p2pOriginOf(ada.identity.id)]);
    for (const [store, who, other] of [[bob.store, "bob", ada], [ada.store, "ada", bob]] as const) {
      expect(store.live(who, other.identity.id, who === "bob" ? "ada" : "bob")).toMatchObject({ peerOrigin: p2pOriginOf(other.identity.id), peerCertPin: null, peerRelayUrl: relayUrl });
    }
    // An ordinary card keeps both ways.
    expect(decodeContactCode(ada.service.createInvite("ada", {}).code)).toMatchObject({ origin: "https://ada.example:47822", certPin: PIN_A, relayUrl });
  });
});

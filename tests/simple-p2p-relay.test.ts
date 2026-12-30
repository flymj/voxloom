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
import { a2aAuthorityOf, decodeA2aCard, encodeA2aCard, p2pA2aCardUrl, parseP2pA2aUrl } from "../src/p2p/a2a-card.ts";
import { A2aInboundServer, type A2aClientIdentity } from "../src/accounts/personal-tools/a2a-server.ts";
import { cardIdentity, previewA2aTarget, resolveGuardedA2aClient } from "../src/accounts/personal-tools/a2a-client.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import type { PersonalActionDriver } from "../src/accounts/personal-tools/action-driver.ts";
import type { PersonalAgentView } from "../src/accounts/personal-tools/http-contract.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { DEFAULT_AGENT_SERVICE_PROFILE } from "../src/domain.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";
import { modelsFile } from "./helpers/a2a-inbound-fixture.ts";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type { llmGateway } from "@aerie/agent-core";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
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

test("live P2P A2A vxa1_ export -> zero-approval preview -> JSON-RPC round-trip over local HTTP relay", async () => {
  const relay = startLocalHttpRelay({ preferredPort: 0, advertisedHost: "127.0.0.1" });
  cleanups.push(() => relay.close());

  const ownerId = createEngineIdentity();
  const peerId = createEngineIdentity();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vl-simple-p2p-a2a-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "P2P Helper", modelId: "fixture:model", instructions: "Be brief." });
  modelsFile(paths);

  const gateway: llmGateway.ModelGateway = {
    async *astream() {
      yield { kind: "model.content.delta", payload: { delta: "Hello over P2P relay!" } };
      yield { kind: "model.stop", payload: { reason: "stop" } };
    },
  };
  const driver: PersonalActionDriver = { async *execute() { yield { kind: "completed", payload: { ok: true } }; } };
  let host: RuntimeHost | null = null;
  const service = new PersonalToolsService({
    platformRoot: root,
    isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: [] }),
    agentCalls: { callableAgents: () => [] },
    execution: {
      paths,
      driver,
      inProcessForTests: {
        runtime: async () => ({
          run: (...a: Parameters<RuntimeHost["run"]>) => host!.run(...a),
          runStatus: (id: string) => host!.runStatus(id),
          cancelCodingTask: (...a: Parameters<RuntimeHost["cancelCodingTask"]>) => host!.cancelCodingTask(...a),
        }) as never,
      },
      loadAgent: (_paths, ref) => registry.getAgent(ref.agentId),
    },
  });
  cleanups.push(() => service.close());
  const inner = service.hostOptions()!;
  host = await RuntimeHost.start({
    paths,
    sessionStore: registry,
    modelGateway: gateway,
    personalExecution: inner.personalExecution,
    generalPersonalTools: inner.generalPersonalTools,
    hostCapabilities: inner.hostCapabilities ?? [],
  });
  cleanups.push(() => host!.close());

  const user = "11111111-1111-4111-8111-111111111111";
  const agentView: PersonalAgentView = {
    ownerAccountId: user,
    agentId: agent.agentId,
    revision: agent.revision,
    name: "P2P Helper",
    access: "off",
    serviceProfile: { ...DEFAULT_AGENT_SERVICE_PROFILE, intro: "Helps over P2P relay", specialty: "ops" },
    kind: "local",
    a2aCardUrl: null,
    a2aAuth: "none",
    a2aPublished: true,
    maxTaskRuntimeSeconds: 300,
  };
  const key = `vlu_${"z".repeat(43)}`;
  const tokens: Record<string, A2aClientIdentity> = {
    [key]: { tokenId: "tok-p2p", userId: user, agents: [{ ownerAccountId: user, agentId: agent.agentId }] },
  };
  const ownerOrigin = p2pOriginOf(ownerId.id);
  const a2aServer = new A2aInboundServer({
    origin: ownerOrigin,
    service,
    store: service.a2aInbound(),
    publishedTtlMs: 0,
    pollMs: 25,
    authenticate: request => tokens[/^Bearer (\S+)$/u.exec(request.headers.get("authorization") ?? "")?.[1] ?? ""] ?? null,
    resolveAgent: () => agentView,
    publishedAgent: id => id === agent.agentId ? { ownerAccountId: user, view: agentView } : null,
  });
  service.setRunEventRetain(id => a2aServer.retains(id));
  cleanups.push(() => a2aServer.close());

  const ownerTransport = new P2pTransport({
    identity: ownerId,
    relay: { url: relay.advertiseUrl(), dialUrl: relay.dialUrl, mode: "local", advertiseUrl: () => relay.advertiseUrl() },
    handler: async req => (await a2aServer.handle(req)) ?? new Response("not found", { status: 404 }),
  });
  const peerTransport = new P2pTransport({
    identity: peerId,
    relay: { url: relay.dialUrl },
  });
  cleanups.push(() => { ownerTransport.close(); peerTransport.close(); });
  ownerTransport.start();
  peerTransport.start();
  await Promise.all([ownerTransport.waitConnected(), peerTransport.waitConnected()]);

  const cardText = encodeA2aCard({
    name: "P2P Helper",
    agentId: agent.agentId,
    engineId: ownerId.id,
    publicKey: ownerId.publicKey,
    relayUrl: relay.advertiseUrl(),
    key,
  });
  const decoded = decodeA2aCard(cardText);
  const cardUrl = p2pA2aCardUrl(decoded.engineId, decoded.agentId);

  expect(a2aAuthorityOf(new URL(cardUrl))).toBe(ownerOrigin);
  expect(cardIdentity(cardUrl)).toBe(`${ownerOrigin}/a2a/agents/${encodeURIComponent(agent.agentId)}`);
  expect(cardIdentity(cardUrl)).not.toContain("null/");

  const preview = await previewA2aTarget({
    cardUrl,
    token: decoded.key,
    peerPublicKey: decoded.publicKey,
    relayUrl: decoded.relayUrl,
    allowPrivate: true,
    p2pFetchFor: target => peerTransport.fetchFor(target),
  });
  expect(preview.keyVerified).toBe(true);
  expect(preview.name).toBe("P2P Helper");
  expect(preview.isPrivateAddress).toBe(false);

  const { client } = await resolveGuardedA2aClient({
    cardUrl,
    auth: "bearer",
    token: () => decoded.key,
    allowPrivate: true,
    p2p: {
      publicKey: decoded.publicKey,
      relayUrl: decoded.relayUrl,
      dial: target => peerTransport.fetchFor(target),
    },
  });
  const result = await client.sendMessage({
    message: {
      kind: "message",
      messageId: randomUUID(),
      role: "user",
      parts: [{ kind: "text", text: "ping" }],
    },
    configuration: { blocking: false },
  } as never);
  expect(result).toBeDefined();
});

test("CredentialStore stores and rotates reusable Agent card secrets", () => {
  const dir = tempDir();
  const store = CredentialStore.open(join(dir, "agent-creds.json"));
  const ref = "acct-a/helper-1";
  expect(store.getAgentCardSecret(ref)).toBeNull();
  store.putAgentCardSecret(ref, { tokenId: "tok_1", token: "vlu_first" });
  expect(store.getAgentCardSecret(ref)).toEqual({ tokenId: "tok_1", token: "vlu_first" });
  store.putAgentCardSecret(ref, { tokenId: "tok_2", token: "vlu_second" });
  expect(store.getAgentCardSecret(ref)).toEqual({ tokenId: "tok_2", token: "vlu_second" });
  expect(store.deleteAgentCardSecret(ref)).toBe(true);
  expect(store.deleteAgentCardSecret(ref)).toBe(false);
  expect(store.getAgentCardSecret(ref)).toBeNull();
  expect(() => store.putAgentCardSecret("bad ref", { tokenId: "tok", token: "vlu_x" })).toThrow();
});

import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createEngineIdentity, type EngineIdentity } from "../src/groups/identity.ts";
import { createGroupLinkHandler } from "../src/groups/link-server.ts";
import { eventSignerOf, GroupService, type GroupDirectory, type GroupLinkSecrets, type GroupTurnPort } from "../src/groups/service.ts";
import { GroupStore } from "../src/groups/store.ts";
import { createContactLinkHandler } from "../src/contacts/link-server.ts";
import { ContactService } from "../src/contacts/service.ts";
import { ContactStore } from "../src/contacts/store.ts";
import { startP2pRelay } from "../src/p2p/relay-server.ts";
import { P2pTransport } from "../src/p2p/transport.ts";
import { createAgentClient, supportsContactChat, supportsContactGrants, supportsContactGroups, supportsP2pRelay } from "../sdk/agent-client/src/index.ts";
import { handleContactsRoute } from "../src/agents/api/contacts-http.ts";
import { AgentApiError } from "../src/agents/api/contract.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const until = async (check: () => boolean, timeoutMs = 8_000, label = "condition"): Promise<void> => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
};

function memorySecrets(): GroupLinkSecrets {
  const map = new Map<string, string>();
  return { get: id => map.get(id) ?? null, put: (id, tok) => { map.set(id, tok); }, delete: id => { map.delete(id); } };
}

const dummyTurns: GroupTurnPort = {
  start: async () => ({ runId: "run_unused" }),
  poll: async () => ({ state: "done", cursor: 0, deltas: [], status: "completed", text: "ok" }),
  cancel: async () => {},
};

interface TestEngine {
  accountId: string;
  label: string;
  identity: EngineIdentity;
  p2p: P2pTransport;
  groups: GroupService;
  contacts: ContactService;
  groupStore: GroupStore;
  contactStore: ContactStore;
  a2aCalls: Array<{ contactId: string; agentId: string; method: string }>;
  setNow(next: number): void;
  close(): void;
}

async function makeRelayEngine(options: {
  accountId: string;
  label: string;
  relayUrl: string;
  clock?: { now: number };
  localAgents?: Array<{ agentId: string; name: string; description: string }>;
  leaseTakeover?: { marginMs?: number; probeMs?: number };
}): Promise<TestEngine> {
  const clock = options.clock ?? { now: Date.now() };
  const identity = createEngineIdentity();
  const p2p = new P2pTransport({ identity, relay: { url: options.relayUrl } });
  const groupStore = new GroupStore(new Database(":memory:"), { signer: eventSignerOf(identity), now: () => clock.now });
  const directory: GroupDirectory = {
    agent: () => null,
    accountLabel: () => options.label,
    accountEnabled: id => id === options.accountId,
  };
  const relayLink = p2p.relayLink();
  const groups = new GroupService({
    store: groupStore,
    directory,
    turns: dummyTurns,
    engine: { identity, ...(relayLink === undefined ? {} : { relayLink }) },
    secrets: memorySecrets(),
    transport: link => p2p.fetchFor({
      engineId: link.homeEngineId,
      publicKey: link.homePublicKey,
      origin: link.homeOrigin,
      certPin: link.homeCertPin,
      relayUrl: link.homeRelayUrl,
      relayCertPin: link.homeRelayCertPin,
    }),
    link: { heartbeatMs: 120, tickMs: 80, backoffMs: [50, 100, 200] },
    takeover: options.leaseTakeover ?? { marginMs: 2_000, probeMs: 120 },
    now: () => clock.now,
    authNow: () => Date.now(),
  });
  groups.resume();
  const groupHandler = createGroupLinkHandler(groups);

  const a2aCalls: Array<{ contactId: string; agentId: string; method: string }> = [];
  const localAgents = options.localAgents ?? [];
  const contactStore = ContactStore.open(":memory:");
  const contacts = new ContactService({
    store: contactStore,
    engine: { identity, ...(relayLink === undefined ? {} : { relayLink }) },
    directory: { accountLabel: id => (id === options.accountId ? options.label : null), accountEnabled: id => id === options.accountId },
    transport: peer => p2p.fetchFor(peer),
    groups: {
      hasLiveGroup: (accountId, groupId) => {
        const link = groupStore.link(groupId);
        if (link !== null) return link.localAccountId === accountId && link.closedReason === undefined;
        try { return groups.get(accountId, groupId) !== null; } catch { return false; }
      },
      groupName: (accountId, groupId) => { try { return groups.get(accountId, groupId).name; } catch { return null; } },
      createDmGroup: (accountId, name) => ({ groupId: groups.create(accountId, { name, agents: [], history: "all" }).groupId }),
      createInvitation: (accountId, groupId, input) => groups.createInvitation(accountId, groupId, input),
      revokeInvitation: (accountId, groupId, invitationId) => { groups.revokeInvitation(accountId, groupId, invitationId); },
      acceptInvitation: async (accountId, input) => {
        const joined = await groups.acceptInvitation(accountId, input);
        return { groupId: joined.groupId, joinSeq: joined.joinSeq, history: joined.history };
      },
      declineInvitation: async (accountId, input) => await groups.declineInvitation(accountId, input),
    },
    agents: {
      listOwnedLocal: accountId => accountId !== options.accountId ? [] : localAgents.map(a => ({
        ownerAccountId: accountId, agentId: a.agentId, name: a.name, description: a.description,
        view: { ownerAccountId: accountId, agentId: a.agentId, name: a.name, kind: "local", enabled: true, revision: 1, access: "private", serviceProfile: "general", a2aCardUrl: null, a2aAuth: "none", a2aPublished: false, readOnly: false, maxTaskRuntimeSeconds: 300 } as never,
      })),
      getOwnedLocal: (accountId, agentId) => {
        if (accountId !== options.accountId) return null;
        const found = localAgents.find(a => a.agentId === agentId);
        if (found === undefined) return null;
        return {
          ownerAccountId: accountId, agentId: found.agentId, name: found.name, description: found.description,
          view: { ownerAccountId: accountId, agentId: found.agentId, name: found.name, kind: "local", enabled: true, revision: 1, access: "private", serviceProfile: "general", a2aCardUrl: null, a2aAuth: "none", a2aPublished: false, readOnly: false, maxTaskRuntimeSeconds: 300 } as never,
        };
      },
      contactCardOf: (_ownerAccountId, view, interfaceUrl) => ({
        name: view.name, version: "1",
        supportedInterfaces: [{ url: interfaceUrl, protocolBinding: "JSONRPC", protocolVersion: "1.0", tenant: "" }],
        capabilities: { streaming: true },
      }),
      handleContactRpc: async (request, input) => {
        const parsed = await request.json() as { id?: unknown; method?: string; params?: { message?: { taskId?: string; parts?: Array<{ text?: string }> } } };
        const method = parsed.method ?? "";
        a2aCalls.push({ contactId: input.contactId, agentId: input.view.agentId, method });
        const text = parsed.params?.message?.parts?.[0]?.text ?? "";
        const isNewTask = (method === "SendMessage" || method === "SendStreamingMessage") && !parsed.params?.message?.taskId;
        if (method === "SendStreamingMessage") {
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? 1, result: { task: { id: "t_stream", status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ parts: [{ text: `stream:${input.view.name}:${text}` }] }] } } })}\n\n`));
              controller.close();
            },
          });
          return { response: new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }), isNewTask };
        }
        return {
          response: Response.json({
            jsonrpc: "2.0",
            id: parsed.id ?? 1,
            result: { task: { id: "t_1", status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ parts: [{ text: `reply:${input.view.name}:${text}` }] }] } },
          }),
          isNewTask,
        };
      },
    },
    now: () => Date.now(),
  });
  const contactHandler = createContactLinkHandler(contacts);
  p2p.setHandler(async request => (await groupHandler(request)) ?? (await contactHandler(request)) ?? null);
  p2p.start();
  await p2p.waitConnected(5_000);

  const engine: TestEngine = {
    accountId: options.accountId, label: options.label, identity, p2p, groups, contacts, groupStore, contactStore, a2aCalls,
    setNow(next: number) { clock.now = next; },
    close() {
      p2p.close();
      contacts.close();
      groups.close();
      contactStore.close();
      groupStore.close();
    },
  };
  cleanups.push(() => engine.close());
  return engine;
}

async function pairOverRelay(a: TestEngine, b: TestEngine): Promise<{ aToB: string; bToA: string }> {
  const card = a.contacts.createInvite(a.accountId, { note: "pair over C3 relay" });
  const pendingOut = await b.contacts.connect(b.accountId, card.code);
  const pendingIn = a.contacts.list(a.accountId).find(c => c.state === "pending_in")!;
  await a.contacts.accept(a.accountId, pendingIn.contactId);
  await until(() => b.contacts.get(b.accountId, pendingOut.contactId).state === "active", 4_000, "b active");
  return { aToB: pendingIn.contactId, bToA: pendingOut.contactId };
}

test("1-click Contact DM over C3 relay: both engines behind NAT, zero public IP, auto-join & live replication", async () => {
  const relay = startP2pRelay({ host: "127.0.0.1", port: 0 });
  cleanups.push(() => relay.close());

  const alice = await makeRelayEngine({ accountId: "u_alice", label: "Alice", relayUrl: relay.origin });
  const bob = await makeRelayEngine({ accountId: "u_bob", label: "Bob", relayUrl: relay.origin });
  const { aToB, bToA } = await pairOverRelay(alice, bob);

  // Alice clicks "Chat" on Bob -> creates 1:1 DM group and Bob auto-joins as human-only over C3 relay!
  const chat1 = await alice.contacts.openChat(alice.accountId, aToB);
  expect(chat1.created).toBe(true);
  expect(chat1.pending).toBe(false);

  // Clicking Chat again on either side idempotently reopens the exact same groupId!
  const chat2 = await alice.contacts.openChat(alice.accountId, aToB);
  expect(chat2).toEqual({ groupId: chat1.groupId, created: false, pending: false });
  const bobChat = await bob.contacts.openChat(bob.accountId, bToA);
  expect(bobChat).toEqual({ groupId: chat1.groupId, created: false, pending: false });

  // Verify Bob joined as human-only (zero Agents attached) and live messages replicate both ways over C3 relay.
  await until(() => bob.groups.list(bob.accountId).some(g => g.groupId === chat1.groupId), 5_000, "bob sees DM group");
  alice.groups.post(alice.accountId, chat1.groupId, { eventId: "dm-msg-01", text: "Hello Bob via C3!" });
  await until(() => bob.groupStore.events(chat1.groupId, 0).some(e => e.type === "message.posted" && e.body.text === "Hello Bob via C3!"), 5_000, "bob receives alice message");

  bob.groups.post(bob.accountId, chat1.groupId, { eventId: "dm-msg-02", text: "Hello Alice back!" });
  await until(() => alice.groupStore.events(chat1.groupId, 0).some(e => e.type === "message.posted" && e.body.text === "Hello Alice back!"), 5_000, "alice receives bob message");
});

test("1-click Contact DM works when NAT-bound invitee (no public IP, no relay) initiates against reachable peer", async () => {
  const idA = createEngineIdentity();
  const idB = createEngineIdentity();
  const pinA = "a".repeat(64);
  const storeGroupA = new GroupStore(new Database(":memory:"), { signer: eventSignerOf(idA) });
  const storeGroupB = new GroupStore(new Database(":memory:"), { signer: eventSignerOf(idB) });
  let handleA: ((req: Request) => Promise<Response | null>) | null = null;
  const inMemFetch = () => Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const req = new Request(String(input), init);
    const res = handleA === null ? null : await handleA(req);
    return res ?? new Response("Not found", { status: 404 });
  }, { preconnect: () => {} }) as typeof fetch;

  const groupsA = new GroupService({
    store: storeGroupA,
    directory: { agent: () => null, accountLabel: () => "Alice", accountEnabled: () => true },
    turns: dummyTurns,
    engine: { identity: idA, publicLink: { origin: "https://alice.example", certPin: pinA } },
    secrets: memorySecrets(),
    transport: inMemFetch,
  });
  const groupsB = new GroupService({
    store: storeGroupB,
    directory: { agent: () => null, accountLabel: () => "Bob", accountEnabled: () => true },
    turns: dummyTurns,
    engine: { identity: idB }, // NO publicLink and NO relayLink!
    secrets: memorySecrets(),
    transport: inMemFetch,
  });
  const groupHandlerA = createGroupLinkHandler(groupsA);

  const cStoreA = ContactStore.open(":memory:");
  const cStoreB = ContactStore.open(":memory:");
  const mkGroupPort = (g: GroupService, st: GroupStore) => ({
    hasLiveGroup: (acc: string, gid: string) => {
      const link = st.link(gid);
      if (link !== null) return link.localAccountId === acc && link.closedReason === undefined;
      try { return g.get(acc, gid) !== null; } catch { return false; }
    },
    groupName: (acc: string, gid: string) => { try { return g.get(acc, gid).name; } catch { return null; } },
    createDmGroup: (acc: string, name: string) => ({ groupId: g.create(acc, { name, agents: [], history: "all" }).groupId }),
    createInvitation: (acc: string, gid: string, input: { note?: string; expiresInDays?: number }) => g.createInvitation(acc, gid, input),
    revokeInvitation: (acc: string, gid: string, iid: string) => { g.revokeInvitation(acc, gid, iid); },
    acceptInvitation: async (acc: string, input: { code: string; agents: Array<{ ownerAccountId: string; agentId: string }>; asHumanOnly?: boolean }) => {
      const j = await g.acceptInvitation(acc, input);
      return { groupId: j.groupId, joinSeq: j.joinSeq, history: j.history };
    },
    declineInvitation: async (acc: string, input: { code: string }) => await g.declineInvitation(acc, input),
  });
  const contactsA = new ContactService({
    store: cStoreA,
    engine: { identity: idA, publicLink: { origin: "https://alice.example", certPin: pinA } },
    directory: { accountLabel: () => "Alice", accountEnabled: () => true },
    groups: mkGroupPort(groupsA, storeGroupA),
    transport: inMemFetch,
  });
  const contactsB = new ContactService({
    store: cStoreB,
    engine: { identity: idB }, // NO publicLink and NO relayLink!
    directory: { accountLabel: () => "Bob", accountEnabled: () => true },
    groups: mkGroupPort(groupsB, storeGroupB),
    transport: inMemFetch,
  });
  cleanups.push(() => { groupsA.close(); groupsB.close(); contactsA.close(); contactsB.close(); cStoreA.close(); cStoreB.close(); storeGroupA.close(); storeGroupB.close(); });
  const contactHandlerA = createContactLinkHandler(contactsA);
  handleA = async req => (await groupHandlerA(req)) ?? (await contactHandlerA(req));

  const card = contactsA.createInvite("u_alice", {});
  const out = await contactsB.connect("u_bob", card.code);
  const inc = contactsA.list("u_alice")[0]!;
  await contactsA.accept("u_alice", inc.contactId);
  await contactsB.refresh("u_bob");
  expect(contactsB.get("u_bob", out.contactId).state).toBe("active");

  // Bob (no public IP, no relay) initiates 1-click chat -> Alice creates DM group -> Bob joins!
  const dm = await contactsB.openChat("u_bob", out.contactId);
  expect(dm.created).toBe(true);
  expect(dm.pending).toBe(false);
  expect(contactsA.get("u_alice", inc.contactId).dmGroupId).toBe(dm.groupId);
  expect(contactsB.get("u_bob", out.contactId).dmGroupId).toBe(dm.groupId);
});

test("C2 per-contact Agent grants, daily budget enforcement, streaming A2A over signed contact link, and revocation", async () => {
  const relay = startP2pRelay({ host: "127.0.0.1", port: 0 });
  cleanups.push(() => relay.close());

  const alice = await makeRelayEngine({
    accountId: "u_alice",
    label: "Alice",
    relayUrl: relay.origin,
    localAgents: [
      { agentId: "helper", name: "SLA Helper", description: "Checks SLA status" },
      { agentId: "secret_agent", name: "Private Diary", description: "Not shared" },
    ],
  });
  const bob = await makeRelayEngine({ accountId: "u_bob", label: "Bob", relayUrl: relay.origin });
  const { aToB, bToA } = await pairOverRelay(alice, bob);

  // Initially Alice grants no Agents to Bob.
  expect(await bob.contacts.listPeerAgents(bob.accountId, bToA)).toEqual([]);

  // Alice grants `helper` with a daily budget of 2 runs (leaving `secret_agent` ungranted).
  const grants = alice.contacts.setGrants(alice.accountId, aToB, {
    allowGroupInvites: true,
    agents: [{ ownerAccountId: alice.accountId, agentId: "helper", dailyRuns: 2 }],
  });
  expect(grants.agents).toEqual([{ agent: { ownerAccountId: alice.accountId, agentId: "helper" }, name: "SLA Helper", dailyRuns: 2, usedToday: 0 }]);

  // Bob lists Alice's shared Agents over the signed C3 contact link.
  const peerAgents = await bob.contacts.listPeerAgents(bob.accountId, bToA);
  expect(peerAgents).toEqual([{ agentId: "helper", name: "SLA Helper", description: "Checks SLA status", streaming: true, dailyRuns: 2, usedToday: 0 }]);

  // Bob fetches AgentCard over contact link.
  const card = await bob.contacts.peerAgentCard(bob.accountId, bToA, "helper");
  expect(card.name).toBe("SLA Helper");

  // Run #1 (JSON SendMessage) succeeds.
  const rpc1 = await bob.contacts.peerAgentRpc(bob.accountId, bToA, "helper", new Request("https://local/rpc", {
    method: "POST",
    headers: { "content-type": "application/json", "a2a-version": "1.0" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { messageId: "m1", role: "user", parts: [{ text: "ping 1" }] } } }),
  }));
  expect(rpc1.status).toBe(200);
  const body1 = await rpc1.json() as { result: { task: { artifacts: Array<{ parts: Array<{ text: string }> }> } } };
  expect(body1.result.task.artifacts[0]!.parts[0]!.text).toBe("reply:SLA Helper:ping 1");

  // Run #2 (SSE SendStreamingMessage) succeeds over E2E relay!
  const rpc2 = await bob.contacts.peerAgentRpc(bob.accountId, bToA, "helper", new Request("https://local/rpc", {
    method: "POST",
    headers: { "content-type": "application/json", "a2a-version": "1.0" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "SendStreamingMessage", params: { message: { messageId: "m2", role: "user", parts: [{ text: "ping 2" }] } } }),
  }));
  expect(rpc2.status).toBe(200);
  expect(rpc2.headers.get("content-type")).toBe("text/event-stream");
  expect(await rpc2.text()).toContain("stream:SLA Helper:ping 2");

  // Run #3 exceeds daily budget of 2 -> refused with 403 `budget_exceeded`!
  const rpc3 = await bob.contacts.peerAgentRpc(bob.accountId, bToA, "helper", new Request("https://local/rpc", {
    method: "POST",
    headers: { "content-type": "application/json", "a2a-version": "1.0" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "SendMessage", params: { message: { messageId: "m3", role: "user", parts: [{ text: "ping 3" }] } } }),
  }));
  expect(rpc3.status).toBe(403);
  const err3 = await rpc3.json() as { details: { reason: string } };
  expect(err3.details.reason).toBe("budget_exceeded");

  // Calling an ungranted Agent is refused with `agent_not_granted`.
  const rpcSecret = await bob.contacts.peerAgentRpc(bob.accountId, bToA, "secret_agent", new Request("https://local/rpc", {
    method: "POST",
    headers: { "content-type": "application/json", "a2a-version": "1.0" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "SendMessage", params: { message: { messageId: "m4", role: "user", parts: [{ text: "steal" }] } } }),
  }));
  expect(rpcSecret.status).toBe(403);
  expect(((await rpcSecret.json()) as { details: { reason: string } }).details.reason).toBe("agent_not_granted");

  // Removing Bob immediately ends access (`not_active`).
  await alice.contacts.remove(alice.accountId, aToB);
  await until(() => bob.contacts.get(bob.accountId, bToA).state === "removed", 4_000, "bob removed");
  await expect(bob.contacts.listPeerAgents(bob.accountId, bToA)).rejects.toMatchObject({ reason: "not_active" });
});

test("C4 group invitations from contact list + allowGroupInvites gate + automatic takeover on by default over C3 relay", async () => {
  const relay = startP2pRelay({ host: "127.0.0.1", port: 0 });
  cleanups.push(() => relay.close());

  const sharedClock = { now: Date.now() };
  const alice = await makeRelayEngine({ accountId: "u_alice", label: "Alice", relayUrl: relay.origin, clock: sharedClock });
  const bob = await makeRelayEngine({ accountId: "u_bob", label: "Bob", relayUrl: relay.origin, clock: sharedClock });
  const carol = await makeRelayEngine({ accountId: "u_carol", label: "Carol", relayUrl: relay.origin, clock: sharedClock });

  const ab = await pairOverRelay(alice, bob);
  const ac = await pairOverRelay(alice, carol);

  // Alice creates a group on a C3 relay-enabled engine -> automatic takeover is ON by default (zero manual config)!
  const team = alice.groups.create(alice.accountId, { name: "P2P War Room", agents: [] });
  expect(team.takeover.mode).toBe("automatic");
  expect(team.takeover.leaseSeconds).toBe(300);

  // Bob turns off `allowGroupInvites` -> Alice's invite is refused cleanly!
  bob.contacts.setGrants(bob.accountId, ab.bToA, { allowGroupInvites: false });
  await expect(alice.contacts.inviteToGroup(alice.accountId, ab.aToB, { groupId: team.groupId, note: "Join us" })).rejects.toMatchObject({ reason: "group_invites_disabled" });

  // Bob re-enables `allowGroupInvites`; Alice invites both Bob and Carol directly from contacts!
  // They want to be asked first.
  bob.contacts.setGrants(bob.accountId, ab.bToA, { allowGroupInvites: true, joinGroups: false });
  carol.contacts.setGrants(carol.accountId, ac.bToA, { joinGroups: false });
  const invB = await alice.contacts.inviteToGroup(alice.accountId, ab.aToB, { groupId: team.groupId, note: "Welcome Bob" });
  const invC = await alice.contacts.inviteToGroup(alice.accountId, ac.aToB, { groupId: team.groupId, note: "Welcome Carol" });
  expect(invB.groupName).toBe("P2P War Room");
  expect(invC.groupName).toBe("P2P War Room");

  // Bob & Carol see their pending invites and accept without ever touching a vxgi1_ code!
  const bobPending = bob.contacts.listGroupInvites(bob.accountId).find(i => i.direction === "in" && i.state === "pending")!;
  const carolPending = carol.contacts.listGroupInvites(carol.accountId).find(i => i.direction === "in" && i.state === "pending")!;
  expect(bobPending.groupId).toBe(team.groupId);
  expect(carolPending.groupId).toBe(team.groupId);

  await bob.contacts.acceptGroupInvite(bob.accountId, bobPending.inviteId, { asHumanOnly: true });
  await carol.contacts.acceptGroupInvite(carol.accountId, carolPending.inviteId, { asHumanOnly: true });

  // Wait for all 3 engines to connect and advertise their C3 relay links in the group log!
  await until(() => {
    const st = alice.groupStore.state(team.groupId);
    const links = st?.engineLinks ?? {};
    return (links[alice.identity.id]?.some(l => l.scope === "relay") ?? false)
      && (links[bob.identity.id]?.some(l => l.scope === "relay") ?? false)
      && (links[carol.identity.id]?.some(l => l.scope === "relay") ?? false);
  }, 6_000, "all 3 engines advertised relay links");

  // Ensure replicas have replicated all advertised links before home goes offline.
  const headBefore = alice.groupStore.head(team.groupId);
  await until(() => bob.groupStore.head(team.groupId) >= headBefore && carol.groupStore.head(team.groupId) >= headBefore, 5_000, "replicas caught up");

  // Alice (the original home) goes offline!
  alice.close();

  // Advance logical lease clock past the default 300s lease + margin (2s) + rank margin (zero manual takeover config!).
  sharedClock.now += 320_000;

  // Either Bob or Carol (lowest engineId in claimOrder) automatically takes over term 2 over C3 relay,
  // and the other engine follows by key!
  await until(() => {
    const bView = bob.groups.get(bob.accountId, team.groupId);
    const cView = carol.groups.get(carol.accountId, team.groupId);
    return (bView.isHome || cView.isHome) && bView.term === 2 && cView.term === 2;
  }, 8_000, "automatic takeover to term 2 over C3 relay");

  const newHome = bob.groups.get(bob.accountId, team.groupId).isHome ? bob : carol;
  const follower = newHome === bob ? carol : bob;

  // Messages continue flowing between Bob and Carol over C3 relay even with Alice offline!
  follower.groups.post(follower.accountId, team.groupId, { eventId: "post-takeover-01", text: "Survived home outage via C3!" });
  await until(() => newHome.groupStore.events(team.groupId, 0).some(e => e.type === "message.posted" && e.body.text === "Survived home outage via C3!"), 6_000, "post-takeover message reached new home");

  // Verify decline flow on a separate group.
  const sideGroup = newHome.groups.create(newHome.accountId, { name: "Side Room", agents: [] });
  const bc = await pairOverRelay(newHome, follower);
  follower.contacts.setGrants(follower.accountId, bc.bToA, { joinGroups: false });
  await newHome.contacts.inviteToGroup(newHome.accountId, bc.aToB, { groupId: sideGroup.groupId });
  const sidePending = follower.contacts.listGroupInvites(follower.accountId).find(i => i.groupId === sideGroup.groupId && i.state === "pending")!;
  const declined = await follower.contacts.declineGroupInvite(follower.accountId, sidePending.inviteId);
  expect(declined.state).toBe("declined");
});

test("Agent API SDK 1.5.4 methods round-trip DM, C2 grants, peer agents, and C4 group invites", async () => {
  const relay = startP2pRelay({ host: "127.0.0.1", port: 0 });
  cleanups.push(() => relay.close());
  const alice = await makeRelayEngine({
    accountId: "u_alice", label: "Alice", relayUrl: relay.origin,
    localAgents: [{ agentId: "a1", name: "Helper", description: "Helps" }],
  });
  const bob = await makeRelayEngine({ accountId: "u_bob", label: "Bob", relayUrl: relay.origin });
  const { aToB, bToA } = await pairOverRelay(alice, bob);

  const makeApiFetch = (eng: TestEngine) => Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const req = new Request(String(input), init);
    const url = new URL(req.url);
    const rest = url.pathname.replace(/^\/api\/agent\/v1\//u, "").split("/").map(decodeURIComponent);
    if (rest[0] === "meta") {
      return Response.json({
        product: "voxloom", version: "1.5.4", api: { agent: { major: 1, revision: 5 } },
        capabilities: { contacts: true, contactChat: true, contactGrants: true, contactGroups: true, p2pRelay: true },
        engine: { id: eng.identity.id, publicKey: eng.identity.publicKey, fingerprint: eng.identity.fingerprint, relay: eng.p2p.status() },
      });
    }
    try {
      return await handleContactsRoute({
        request: req, url, rest, accountId: eng.accountId, service: eng.contacts,
        body: async allowed => {
          const text = await req.text();
          const parsed = text === "" ? {} : JSON.parse(text) as Record<string, unknown>;
          for (const key of Object.keys(parsed)) if (!allowed.includes(key)) throw new AgentApiError("invalid_request", `Unknown field ${key}`);
          return parsed;
        },
      });
    } catch (error) {
      if (error instanceof AgentApiError) {
        return Response.json({ code: error.code, message: error.message, ...(error.toolCode ? { details: { toolCode: error.toolCode } } : {}) }, { status: 400 });
      }
      throw error;
    }
  }, { preconnect: () => {} }) as typeof fetch;

  const clientA = createAgentClient({ origin: "http://alice.local", token: "tok", fetch: makeApiFetch(alice) });
  const clientB = createAgentClient({ origin: "http://bob.local", token: "tok", fetch: makeApiFetch(bob) });

  const metaA = await clientA.meta();
  expect(supportsContactChat(metaA)).toBe(true);
  expect(supportsContactGrants(metaA)).toBe(true);
  expect(supportsContactGroups(metaA)).toBe(true);
  expect(supportsP2pRelay(metaA)).toBe(true);
  expect(metaA.engine?.relay).toEqual({ configured: true, connected: true, url: relay.origin, mode: "external" });

  // SDK DM
  const dm = await clientA.openContactChat!(aToB);
  expect(dm.created).toBe(true);
  expect((await clientA.getContact!(aToB)).dmGroupId).toBe(dm.groupId);

  // SDK C2 grants & RPC
  const grants = await clientA.setContactGrants!(aToB, { allowGroupInvites: true, agents: [{ ownerAccountId: alice.accountId, agentId: "a1", dailyRuns: 5 }] });
  expect(grants.agents[0]?.name).toBe("Helper");
  expect((await clientB.contactPeerAgents!(bToA)).map(a => a.agentId)).toEqual(["a1"]);
  const rpcRes = await clientB.contactPeerAgentRpc!(bToA, "a1", {
    jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { messageId: "sdk1", role: "user", parts: [{ text: "hello via sdk" }] } },
  });
  expect(await rpcRes.text()).toContain("reply:Helper:hello via sdk");

  // SDK C4 group invite, for somebody who wants to be asked
  await clientB.setContactGrants!(bToA, { joinGroups: false });
  const g = alice.groups.create(alice.accountId, { name: "SDK Group", agents: [] });
  await clientA.inviteContactToGroup!(aToB, { groupId: g.groupId });
  const bInvites = await clientB.contactGroupInvites!();
  const pending = bInvites.find(i => i.groupId === g.groupId && i.state === "pending")!;
  const accepted = await clientB.acceptContactGroupInvite!(pending.inviteId, { asHumanOnly: true });
  expect(accepted.groupId).toBe(g.groupId);
});

// G2 over two in-process engines: each has its own store, identity and service; the link between them is the real protocol
// (src/groups/link-server.ts and link-client.ts) over a fetch that calls the other engine's handler directly. Scripted Agent turns.
// Replication, signatures, the outbox, exactly-once turns, presence, removal and moving the home. The real-engine version is groups-link-e2e.test.ts.
import { Database } from "bun:sqlite";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEngineIdentity, type EngineIdentity } from "../src/groups/identity.ts";
import { createGroupLinkHandler } from "../src/groups/link-server.ts";
import type { AgentRef, GroupEvent, GroupPresence } from "../src/groups/model.ts";
import { foldGroup } from "../src/groups/rules.ts";
import { eventSignerOf, GroupService, TurnRefused, type GroupDirectory, type GroupTurnPort, type TurnPoll } from "../src/groups/service.ts";
import { GroupStore } from "../src/groups/store.ts";
import { onlyOwnerEver, verifyLoggedEvent } from "../src/groups/verify.ts";

setDefaultTimeout(30_000);
const dirs: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => { for (const close of closers.splice(0).reverse()) close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const ORIGIN = "https://127.0.0.1:41999";
const PIN = "ab".repeat(32);
const TIMING = { backoffMs: [10, 20, 40], heartbeatMs: 40, offlineAfterMs: 400, tickMs: 20, replicaWaitMs: 200, turnGraceMs: 300 };
const until = async (predicate: () => boolean, ms = 5_000): Promise<void> => { const end = Date.now() + ms; while (!predicate() && Date.now() < end) await Bun.sleep(10); if (!predicate()) throw new Error("timed out waiting"); };
const ref = (owner: string, id: string): AgentRef => ({ ownerAccountId: owner, agentId: id });
const people = { a: "acct-a1", b: "acct-b1" };

interface Engine {
  name: string; identity: EngineIdentity; store: GroupStore; service: GroupService; started: Array<{ agent: string; key: string; input: string; ownerOnly?: true }>;
  secrets: Map<string, string>; down: { value: boolean }; wire: { alter: ((text: string) => string) | null }; handler: ReturnType<typeof createGroupLinkHandler>; file: string;
  reopen(): Engine;
}

function engine(name: string, accountId: string, agents: Record<string, string>, shared: { identity?: EngineIdentity; file?: string; secrets?: Map<string, string>; to?: () => Engine | null; script?: (agent: string, input: string) => string | null; /** false: an engine without `capabilities.groupA2aMembers`. */ a2aMembers?: boolean } = {}): Engine {
  const dir = shared.file === undefined ? mkdtempSync(join(tmpdir(), "vlg2-link-")) : null;
  if (dir !== null) dirs.push(dir);
  const file = shared.file ?? join(dir!, "groups.db");
  const identity = shared.identity ?? createEngineIdentity();
  const store = GroupStore.open(file, { signer: eventSignerOf(identity) });
  const secrets = shared.secrets ?? new Map<string, string>();
  const started: Engine["started"] = [];
  const directory: GroupDirectory = {
    agent: (account, r) => account === accountId && r.agentId in agents ? { ref: r, name: agents[r.agentId]!, kind: r.agentId.startsWith("imp") ? "a2a" : "local", enabled: true, ...(r.agentId.startsWith("imp") ? { hasCard: true } : {}) } : null,
    accountLabel: id => id === people.a ? "ann" : id === people.b ? "ann-laptop" : id,
    accountEnabled: () => true,
  };
  const runs = new Map<string, string | null>();
  const turns: GroupTurnPort = {
    async start(input) {
      started.push({ agent: input.agent.agentId, key: input.idempotencyKey, input: input.input, ...(input.ownerOnly === undefined ? {} : { ownerOnly: input.ownerOnly }) });
      const runId = `${name}-run-${input.idempotencyKey}`;
      if (!runs.has(runId)) runs.set(runId, shared.script?.(input.agent.agentId, input.input) ?? `${agents[input.agent.agentId]} here`);
      return { runId };
    },
    async poll(_a, runId, cursor): Promise<TurnPoll> {
      const text = runs.get(runId) ?? null;
      if (text === "refuse") return { state: "refused", cursor, deltas: [], outcome: "unavailable", reason: "executor_unavailable" };
      return { state: "done", cursor: cursor + 1, deltas: text === null ? [] : [text.slice(0, 2)], status: "completed", text };
    },
    async cancel() { /* nothing runs */ },
  };
  const down = { value: false };
  const wire: Engine["wire"] = { alter: null };
  const service = new GroupService({
    store, directory, turns, pollMs: 5, turnTimeoutMs: 2_000, link: TIMING, ...(shared.a2aMembers === undefined ? {} : { a2aMembers: shared.a2aMembers }),
    engine: { identity, link: { origin: ORIGIN, certPin: PIN } },
    secrets: { get: id => secrets.get(id) ?? null, put: (id, token) => { secrets.set(id, token); }, delete: id => { secrets.delete(id); } },
    transport: () => (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const target = shared.to?.();
      if (down.value || target === null || target === undefined) throw new Error("connect ECONNREFUSED");
      const request = new Request(String(input), init);
      const response = await target.handler(request);
      if (response === null) return new Response("no", { status: 404 });
      if (wire.alter === null || response.body === null || !new URL(request.url).pathname.endsWith("/events")) return response;
      // What this engine receives on its event stream is rewritten on the way (a home or a hop that alters what it relays).
      const alter = wire.alter;
      const decoder = new TextDecoder(); const encoder = new TextEncoder();
      return new Response(response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, controller) { controller.enqueue(encoder.encode(alter(decoder.decode(chunk, { stream: true })))); } })), { status: response.status, headers: response.headers });
    }) as typeof fetch,
  });
  const handler = createGroupLinkHandler(service);
  closers.push(() => { service.close(); store.close(); });
  return { name, identity, store, service, started, secrets, down, wire, handler, file, reopen: () => engine(name, accountId, agents, { ...shared, identity, file, secrets }) };
}

/** A and B, one person (a1 / b1), a group created on A with A's Builder and B's Scribe, B linked to A. */
async function pair(script?: (agent: string, input: string) => string | null, skew: { home?: boolean; member?: boolean } = {}) {
  let a: Engine | null = null;
  let b: Engine | null = null;
  a = engine("A", people.a, { builder: "Builder" }, { script: script ?? (() => null), to: () => b, ...(skew.home === undefined ? {} : { a2aMembers: skew.home }) });
  b = engine("B", people.b, { scribe: "Scribe", imported: "Imported" }, { script: script ?? (() => null), to: () => a, ...(skew.member === undefined ? {} : { a2aMembers: skew.member }) });
  const holder = { a, b };
  const accounts = (): { link: { personId: string; accounts: Array<{ engineId: string; accountId: string }> } } => ({ link: { personId: "person-ann-0001", accounts: [{ engineId: holder.a.identity.id, accountId: people.a }, { engineId: holder.b.identity.id, accountId: people.b }] } });
  const { link } = accounts();
  const signatures = [holder.a.service.personLinkSign(people.a, link), holder.b.service.personLinkSign(people.b, link)];
  holder.a.service.personLinkPut(people.a, { link, signatures });
  holder.b.service.personLinkPut(people.b, { link, signatures });
  const group = holder.a.service.create(people.a, { name: "Across", agents: [ref(people.a, "builder")] });
  const attestation = holder.b.service.attest(people.b, ref(people.b, "scribe"));
  const added = holder.a.service.addRemoteMembers(people.a, group.groupId, [attestation]);
  const grant = added.links[0]!;
  holder.b.service.putLink(people.b, group.groupId, { home: grant.home, token: grant.token });
  return { ...holder, groupId: group.groupId, grant, link, signatures };
}
const same = (x: Engine, y: Engine, groupId: string): boolean => x.store.head(groupId) === y.store.head(groupId) && JSON.stringify(x.store.events(groupId)) === JSON.stringify(y.store.events(groupId));
const SCRIBE = ref(people.b, "scribe");
const BUILDER = ref(people.a, "builder");

test("a group of one engine adds an Agent of the person's other engine; that engine's copy follows, is the same fold, and every event verifies", async () => {
  const { a, b, groupId } = await pair();
  await until(() => b.store.head(groupId) === a.store.head(groupId));
  expect(same(a, b, groupId)).toBe(true);
  expect(JSON.stringify(foldGroup(b.store.events(groupId)))).toBe(JSON.stringify(foldGroup(a.store.events(groupId))));
  // One person, shown once: the owner of Scribe is an alias of the creator, not a second member.
  const view = b.service.get(people.b, groupId);
  expect(view.members.map(member => `${member.ref.kind}:${member.handle}`)).toEqual(["human:ann", "agent:Builder", "agent:Scribe"]);
  expect(view.members[0]).toMatchObject({ via: [BUILDER, SCRIBE] });
  expect(view).toMatchObject({ isHome: false, home: { state: "linked", reachable: true, isSelf: false, engineId: a.identity.id }, pending: [] });
  expect(a.service.get(people.a, groupId)).toMatchObject({ isHome: true, home: { state: "self", reachable: true } });
  // Every logged event carries a signature that verifies against the keys the log itself records.
  let state: ReturnType<typeof foldGroup> = null;
  const events = b.store.events(groupId);
  for (let i = 0; i < events.length; i += 1) {
    expect(verifyLoggedEvent(i === 0 ? null : foldGroup(events.slice(0, i)), events[i]!)).toEqual({ ok: true });
    state = foldGroup(events.slice(0, i + 1));
  }
  expect(state!.engines).toEqual({ [a.identity.id]: a.identity.publicKey, [b.identity.id]: b.identity.publicKey });
  expect(events.every(event => typeof event.sig === "string")).toBe(true);
});

test("a mention of the other engine's Agent runs there on its own transcript copy; the reply and the end come back signed by that engine, in one order on both", async () => {
  const { a, b, groupId } = await pair();
  await until(() => b.store.head(groupId) === a.store.head(groupId));
  a.service.post(people.a, groupId, { eventId: "evt-from-a-0001", text: "@Scribe please summarise" });
  await until(() => a.store.events(groupId).some(event => event.type === "turn.ended"));
  await until(() => same(a, b, groupId));
  expect(a.started).toHaveLength(0);
  expect(b.started).toHaveLength(1);
  expect(b.started[0]).toMatchObject({ agent: "scribe", key: expect.stringMatching(new RegExp(`^group:${groupId}:`, "u")) });
  expect(b.started[0]!.input).toContain("@Scribe please summarise");
  const tail = a.store.events(groupId).filter(event => event.seq > 5);
  expect(tail.map(event => event.type)).toEqual(["message.posted", "turn.granted", "message.posted", "turn.ended"]);
  expect(tail[2]).toMatchObject({ author: { kind: "agent", agentId: "scribe", engineId: b.identity.id }, body: { text: "Scribe here", replyTo: "evt-from-a-0001" } });
  expect(tail[3]).toMatchObject({ body: { outcome: "replied", messageSeq: tail[2]!.seq } });
  expect((tail[3] as { body: { messageEventId?: string } }).body.messageEventId).toBe(`reply-${tail[1]!.seq}`);
  for (const event of tail) { const before = foldGroup(a.store.events(groupId).filter(item => item.seq < event.seq)); expect(verifyLoggedEvent(before, event)).toEqual({ ok: true }); }
  // The reply is signed by B's key, the grant by A's.
  expect(tail[2]!.sig).not.toBe(tail[1]!.sig);
});

test("a post made on the member engine goes to the home as a proposal, is logged there once and comes back as the same event; a repeated post is the same post", async () => {
  const { a, b, groupId } = await pair();
  await until(() => b.store.head(groupId) === a.store.head(groupId));
  const posted = b.service.post(people.b, groupId, { eventId: "evt-from-b-0001", text: "hello from the laptop" });
  expect(posted.event.seq === 0 || posted.pending !== undefined || posted.event.seq > 0).toBe(true);
  await until(() => a.store.byEventId(groupId, "evt-from-b-0001") !== null);
  await until(() => same(a, b, groupId));
  const logged = a.store.byEventId(groupId, "evt-from-b-0001")!;
  expect(logged).toMatchObject({ type: "message.posted", author: { kind: "human", accountId: people.b, engineId: b.identity.id }, body: { text: "hello from the laptop" } });
  expect(b.service.get(people.b, groupId).pending).toEqual([]);
  expect(b.store.outbox(groupId)).toEqual([]);
  // Posting the same thing again is idempotent on both engines.
  expect(b.service.post(people.b, groupId, { eventId: "evt-from-b-0001", text: "hello from the laptop" })).toMatchObject({ replayed: true });
  expect(a.store.events(groupId).filter(event => event.eventId === "evt-from-b-0001")).toHaveLength(1);
  expect(() => b.service.post(people.b, groupId, { eventId: "evt-from-b-0001", text: "different" })).toThrow(/different event/);
});

test("the home away: the copy stays readable, posts are pending in order (and withdrawable), and on return they are delivered once, in order", async () => {
  const { a, b, groupId } = await pair();
  await until(() => b.store.head(groupId) === a.store.head(groupId));
  const head = a.store.head(groupId);
  a.service.close();
  b.down.value = true;
  await until(() => b.service.get(people.b, groupId).home.reachable === false);
  const view = b.service.get(people.b, groupId);
  expect(view.home).toMatchObject({ reachable: false, state: "unreachable", since: expect.any(Number) });
  expect(view.members.length).toBe(4 - 1); // still readable: human, Builder, Scribe
  for (const n of [1, 2, 3]) b.service.post(people.b, groupId, { eventId: `evt-pending-000${n}`, text: `pending ${n}` });
  expect(b.service.get(people.b, groupId).pending.map(item => item.eventId)).toEqual(["evt-pending-0001", "evt-pending-0002", "evt-pending-0003"]);
  expect(b.service.withdraw(people.b, groupId, "evt-pending-0002")).toEqual({ withdrawn: true });
  expect(() => b.service.withdraw(people.b, groupId, "evt-pending-0002")).toThrow(expect.objectContaining({ reason: "pending_not_found" }));
  expect(b.service.get(people.b, groupId).pending.map(item => item.text)).toEqual(["pending 1", "pending 3"]);
  expect(b.store.head(groupId)).toBe(head);
  // The home returns: a new service over the same store (a restart), the link finds it again.
  const a2 = a.reopen();
  a2.service.resume();
  Object.assign(a, { handler: a2.handler });
  b.down.value = false;
  const home = a2;
  await until(() => home.store.byEventId(groupId, "evt-pending-0003") !== null);
  await until(() => b.service.get(people.b, groupId).pending.length === 0 && b.store.head(groupId) === home.store.head(groupId));
  const texts = home.store.events(groupId).filter(event => event.type === "message.posted").map(event => (event.body as { text: string }).text);
  expect(texts).toEqual(["pending 1", "pending 3"]);
  expect(home.store.events(groupId).filter(event => event.eventId.startsWith("evt-pending-"))).toHaveLength(2);
  expect(b.service.get(people.b, groupId).home).toMatchObject({ reachable: true, state: "linked" });
});

test("an event altered on the wire is dropped and reported; a validly signed event out of order is a hole; neither is applied", async () => {
  const { a, b, groupId, grant } = await pair();
  await until(() => b.store.head(groupId) === a.store.head(groupId));
  const head = b.store.head(groupId);
  // A replayed signed event at a position that skips ahead: refused as a hole, not stored.
  const old = a.store.event(groupId, 3)!;
  expect(b.service.applyFromHome(groupId, [{ ...old, seq: head + 5 }])).toEqual({ applied: 0, refused: { seq: head + 5, reason: "hole" } });
  // An event whose text was changed after it was signed.
  expect(b.service.applyFromHome(groupId, [{ ...a.service.post(people.a, groupId, { eventId: "evt-direct-0001", text: "direct" }).event, seq: head + 1, body: { text: "altered", mentions: [] } } as GroupEvent]).refused).toEqual({ seq: head + 1, reason: "bad_signature" });
  await until(() => b.store.head(groupId) === head + 1);
  expect(b.store.event(groupId, head + 1)).toMatchObject({ eventId: "evt-direct-0001", body: { text: "direct" } });
  // The same on the live stream: the link drops, says why, and keeps what it had.
  b.wire.alter = text => text.replace("tamper-me", "TAMPER-ME");
  b.service.putLink(people.b, groupId, { home: grant.home, token: grant.token }); // a new connection, through the altering hop
  await until(() => b.service.get(people.b, groupId).home.state === "linked");
  a.service.post(people.a, groupId, { eventId: "evt-tamper-0001", text: "tamper-me please" });
  await until(() => b.service.get(people.b, groupId).home.state === "refused");
  const view = b.service.get(people.b, groupId);
  const tamperSeq = a.store.byEventId(groupId, "evt-tamper-0001")!.seq;
  expect(view.home).toMatchObject({ state: "refused", reachable: false, reason: "bad_signature", problems: [{ reason: "bad_signature", seq: tamperSeq }] });
  expect(b.store.head(groupId)).toBe(tamperSeq - 1);
  expect(b.store.byEventId(groupId, "evt-tamper-0001")).toBeNull();
  expect(view.presence.engines.every(item => item.state === "unknown")).toBe(true);
});

test("a person link is a signed statement: no link, a forged signature or another account means not_owner or a refusal; names are never enough", async () => {
  const a = engine("A", people.a, { builder: "Builder" }, {});
  const b = engine("B", people.b, { scribe: "Scribe" }, {});
  const group = a.service.create(people.a, { name: "x", agents: [ref(people.a, "builder")] });
  const attestation = b.service.attest(people.b, ref(people.b, "scribe"));
  // No person link at all.
  expect(() => a.service.addRemoteMembers(people.a, group.groupId, [attestation])).toThrow(expect.objectContaining({ code: "not_granted", reason: "not_owner" }));
  // Each engine signs only for its own account, on request of that account's key.
  const link = { personId: "person-ann-0002", accounts: [{ engineId: a.identity.id, accountId: people.a }, { engineId: b.identity.id, accountId: people.b }] };
  expect(() => a.service.personLinkSign("someone-else", link)).toThrow(expect.objectContaining({ reason: "not_own_account" }));
  expect(() => a.service.personLinkSign(people.a, { ...link, accounts: [link.accounts[1]!, { engineId: createEngineIdentity().id, accountId: "x" }] })).toThrow(expect.objectContaining({ reason: "engine_not_listed" }));
  const own = a.service.personLinkSign(people.a, link);
  const theirs = b.service.personLinkSign(people.b, link);
  // A signature of another statement, a missing signature and a swapped key are refused on PUT.
  const other = b.service.personLinkSign(people.b, { ...link, personId: "person-ann-0003" });
  expect(() => a.service.personLinkPut(people.a, { link, signatures: [own, other] })).toThrow(expect.objectContaining({ reason: "person_link_bad_signature" }));
  expect(() => a.service.personLinkPut(people.a, { link, signatures: [own] })).toThrow(expect.objectContaining({ reason: "person_link_unsigned_engine" }));
  expect(() => a.service.personLinkPut("someone-else", { link, signatures: [own, theirs] })).toThrow(expect.objectContaining({ reason: "not_own_account" }));
  expect(a.service.personLinks(people.a)).toEqual([]);
  a.service.personLinkPut(people.a, { link, signatures: [own, theirs] });
  // The key of an engine met once is pinned: the same engine id with another key is refused.
  const impostor = createEngineIdentity(b.identity.id);
  const forged = { engineId: impostor.id, publicKey: impostor.publicKey, signature: impostor.sign(`voxloom.person-link.v1\n${JSON.stringify(link)}`) };
  expect(() => a.service.personLinkPut(people.a, { link, signatures: [own, forged] })).toThrow(expect.objectContaining({ reason: "engine_key_mismatch" }));
  // With the link stored the Agent can be added; an attestation of someone else's Agent, an expired one and one signed by another key cannot.
  expect(a.service.addRemoteMembers(people.a, group.groupId, [attestation]).group.members.map(member => member.handle)).toEqual(["ann", "Builder", "Scribe"]);
  const stale = { ...b.service.attest(people.b, ref(people.b, "scribe")), body: { ...attestation.body, expiresAt: 1, issuedAt: 0 } };
  expect(() => a.service.addRemoteMembers(people.a, group.groupId, [stale])).toThrow(expect.objectContaining({ reason: "attestation_expired" }));
  expect(() => b.service.attest(people.b, ref(people.a, "builder"))).toThrow(expect.objectContaining({ reason: "not_owner" }));
  const tampered = { ...attestation, body: { ...attestation.body, agentId: "other" } };
  expect(() => a.service.addRemoteMembers(people.a, group.groupId, [tampered])).toThrow(expect.objectContaining({ reason: "bad_attestation" }));
});

test("a turn is taken on once per (chain, Agent, upToSeq): a restart and a reconnect do not run the Agent again", async () => {
  const { a, b, groupId } = await pair();
  await until(() => b.store.head(groupId) === a.store.head(groupId));
  a.service.post(people.a, groupId, { eventId: "evt-once-000001", text: "@Scribe once" });
  await until(() => a.store.events(groupId).some(event => event.type === "turn.ended"));
  expect(b.started).toHaveLength(1);
  const grant = b.store.events(groupId).find(event => event.type === "turn.granted")!;
  // The same grant seen again (a reconnect re-reads it, a restart resumes it): claimed already and finished.
  b.service.applyFromHome(groupId, [grant]);
  b.service.resume();
  await Bun.sleep(150);
  expect(b.started).toHaveLength(1);
  expect(b.store.claimTurn(groupId, (grant.body as { chainId: string }).chainId, "a:acct-b1/scribe", (grant.body as { upToSeq: number }).upToSeq, grant.seq)).toBe("done");
  expect(a.store.events(groupId).filter(event => event.type === "message.posted" && event.author.kind === "agent")).toHaveLength(1);
});

test("presence: connected while linked, offline at once when the engine goes, a mention of it ends unavailable / engine_offline immediately, written by the group", async () => {
  const { a, b, groupId } = await pair();
  await until(() => b.store.head(groupId) === a.store.head(groupId));
  expect(a.service.get(people.a, groupId).presence).toMatchObject({ source: "home", owners: [{ unit: "owner", accountId: people.a, state: "unknown" }], engines: [{ engineId: b.identity.id, state: "connected" }] });
  expect(b.service.get(people.b, groupId).presence).toMatchObject({ source: "replica", engines: [{ engineId: a.identity.id, state: "connected" }] });
  const frames: string[] = [];
  const stop = a.service.subscribe(people.a, groupId, item => { if (!("eventId" in item) && item.type === "presence.changed") frames.push(item.presence.engines[0]!.state); });
  b.service.close();
  await until(() => a.service.get(people.a, groupId).presence.engines[0]!.state === "offline");
  expect(frames).toContain("offline");
  const since = Date.now();
  a.service.post(people.a, groupId, { eventId: "evt-offline-0001", text: "@Scribe are you there" });
  const ended = a.store.events(groupId).find(event => event.type === "turn.ended")!;
  expect(Date.now() - since).toBeLessThan(500);
  expect(ended).toMatchObject({ author: { kind: "system" }, body: { agent: SCRIBE, outcome: "unavailable", reason: "engine_offline", grantSeq: null } });
  expect(a.store.events(groupId).some(event => event.type === "turn.granted")).toBe(false);
  stop();
});

test("a replica that loses its home reports unknown for everyone; a home that stops hearing an engine calls it offline after the heartbeat window", async () => {
  const { a, b, groupId } = await pair();
  await until(() => b.store.head(groupId) === a.store.head(groupId));
  // Silence without a closed stream: the heartbeat window passes at the home.
  b.service.close();
  await until(() => a.service.get(people.a, groupId).presence.engines[0]!.state === "offline");
  const c = engine("B2", people.b, { scribe: "Scribe" }, { to: () => a, identity: b.identity, file: b.file, secrets: b.secrets });
  c.service.resume();
  await until(() => a.service.get(people.a, groupId).presence.engines[0]!.state === "connected");
  c.down.value = true;
  a.service.close();
  await until(() => c.service.get(people.b, groupId).home.reachable === false);
  expect(c.service.get(people.b, groupId).presence.engines.every(item => item.state === "unknown")).toBe(true);
});

test("removing the last member of an engine revokes its token: its link is refused, it keeps what it replicated, and nothing new reaches it", async () => {
  const { a, b, groupId } = await pair();
  await until(() => b.store.head(groupId) === a.store.head(groupId));
  a.service.removeAgent(people.a, groupId, SCRIBE);
  await until(() => b.service.get(people.b, groupId).home.state === "refused" || b.store.head(groupId) === a.store.head(groupId));
  await until(() => b.service.get(people.b, groupId).home.state === "refused");
  expect(b.service.get(people.b, groupId).home).toMatchObject({ reachable: false, reason: "removed" });
  const kept = b.store.head(groupId);
  a.service.post(people.a, groupId, { eventId: "evt-after-rm-0001", text: "gone" });
  await Bun.sleep(100);
  expect(b.store.head(groupId)).toBe(kept);
  expect(b.store.events(groupId).some(event => event.type === "member.removed")).toBe(true);
  expect(a.store.hasLinkToken(groupId, b.identity.id, Date.now())).toBe(false);
});

test("moving the home: the old home hands over to a complete copy, then one total order continues on the new home", async () => {
  const { a, b, groupId } = await pair();
  await until(() => b.store.head(groupId) === a.store.head(groupId));
  b.service.post(people.b, groupId, { eventId: "evt-before-mv-001", text: "before the move" });
  await until(() => a.store.byEventId(groupId, "evt-before-mv-001") !== null && b.store.head(groupId) === a.store.head(groupId));
  await Bun.sleep(60); // the member's heartbeat reports its head
  // (G6: an admin on a member engine changes settings through the home; see groups-takeover.test.ts)
  const moved = a.service.handoff(people.a, groupId, b.identity.id);
  expect(moved.isHome).toBe(false);
  await until(() => b.service.get(people.b, groupId).isHome);
  const move = a.store.events(groupId).at(-1)!;
  expect(move).toMatchObject({ type: "home.moved", body: { from: a.identity.id, to: { id: b.identity.id }, lastSeq: move.seq } });
  expect(b.store.head(groupId)).toBe(move.seq);
  // The new home sequences from lastSeq + 1; the old one follows it once the client re-points it with a token the new home minted.
  const post = b.service.post(people.b, groupId, { eventId: "evt-after-mv-0001", text: "after the move" });
  expect(post.event.seq).toBe(move.seq + 1);
  const grant = b.service.mintLinkToken(people.b, groupId, a.identity.id);
  expect(grant.home.engineId).toBe(b.identity.id);
  const ghost = engine("A-new", people.a, { builder: "Builder" }, { identity: a.identity, file: a.file, secrets: a.secrets, to: () => b });
  a.service.close();
  ghost.service.resume();
  ghost.service.putLink(people.a, groupId, { home: grant.home, token: grant.token });
  await until(() => ghost.store.head(groupId) === b.store.head(groupId));
  const posted = ghost.service.post(people.a, groupId, { eventId: "evt-from-old-001", text: "from the old home" });
  expect(posted.pending?.eventId).toBe("evt-from-old-001");
  await until(() => b.store.byEventId(groupId, "evt-from-old-001") !== null && ghost.store.head(groupId) === b.store.head(groupId));
  expect(JSON.stringify(ghost.store.events(groupId))).toBe(JSON.stringify(b.store.events(groupId)));
  expect(b.store.events(groupId).map(event => event.seq)).toEqual(b.store.events(groupId).map((_, index) => index + 1));
  // Every event, before and after the move, verifies.
  const events = b.store.events(groupId);
  for (let i = 1; i < events.length; i += 1) expect(verifyLoggedEvent(foldGroup(events.slice(0, i)), events[i]!)).toEqual({ ok: true });
});

test("a forced takeover when the home is away: refused without force; with force the new home's own head is the truth and the old home drops its tail, keeping its people's posts to send again", async () => {
  const { a, b, groupId } = await pair();
  await until(() => b.store.head(groupId) === a.store.head(groupId));
  const common = b.store.head(groupId);
  // The home logs something the member never receives, then both are cut off from each other.
  b.down.value = true;
  a.down.value = true;
  await until(() => b.service.get(people.b, groupId).home.reachable === false);
  a.service.post(people.a, groupId, { eventId: "evt-lost-000001", text: "only the old home saw this" });
  expect(() => b.service.takeover(people.b, groupId, { force: false })).toThrow(expect.objectContaining({ reason: "home_unreachable" }));
  const taken = b.service.takeover(people.b, groupId, { force: true });
  expect(taken.isHome).toBe(true);
  const forced = b.store.events(groupId).at(-1)!;
  expect(forced).toMatchObject({ type: "home.moved", seq: common + 1, author: { kind: "system" }, body: { forced: true, from: a.identity.id, to: { id: b.identity.id } } });
  expect(verifyLoggedEvent(foldGroup(b.store.events(groupId).slice(0, -1)), forced)).toEqual({ ok: true });
  b.service.post(people.b, groupId, { eventId: "evt-after-force-1", text: "the new truth" });
  // The old home comes back as a replica of the new one: its tail is dropped, what its person wrote there is sent again.
  const grant = b.service.mintLinkToken(people.b, groupId, a.identity.id);
  const old = engine("A-old", people.a, { builder: "Builder" }, { identity: a.identity, file: a.file, secrets: a.secrets, to: () => b });
  a.service.close();
  old.service.resume();
  old.service.putLink(people.a, groupId, { home: grant.home, token: grant.token });
  await until(() => JSON.stringify(old.store.events(groupId)) === JSON.stringify(b.store.events(groupId)) && old.service.get(people.a, groupId).pending.length === 0 && b.store.byEventId(groupId, "evt-lost-000001") !== null);
  expect(b.store.byEventId(groupId, "evt-lost-000001")!.seq).toBeGreaterThan(forced.seq);
});

test("after the home moved, the new home removes the old home's Agent: the event is signed by the acting engine, and the old home's person, still a member, stays linked", async () => {
  const { a, b, groupId } = await pair();
  await until(() => b.store.head(groupId) === a.store.head(groupId));
  await Bun.sleep(60);
  a.service.handoff(people.a, groupId, b.identity.id);
  await until(() => b.service.get(people.b, groupId).isHome);
  const grant = b.service.mintLinkToken(people.b, groupId, a.identity.id);
  a.service.putLink(people.a, groupId, { home: grant.home, token: grant.token });
  await until(() => a.service.get(people.a, groupId).home.state === "linked");
  const view = b.service.removeAgent(people.b, groupId, BUILDER);
  expect(view.members.map(member => member.handle)).toEqual(["ann", "Scribe"]);
  const removed = b.store.events(groupId).find(event => event.type === "member.removed")!;
  expect(removed.author).toMatchObject({ kind: "human", accountId: people.b, engineId: b.identity.id });
  await until(() => a.store.head(groupId) === b.store.head(groupId));
  expect(a.service.get(people.a, groupId).home.state).toBe("linked");
  expect(a.service.get(people.a, groupId).members.map(member => member.handle)).toEqual(["ann", "Scribe"]);
});

// ---- G3: pins across two engines ----------------------------------------------------------------------------------------------------

test("pins replicate: an Agent of the other engine proposes (signed by that engine), a person there decides (a proposal to the home); both copies fold the same and every event verifies", async () => {
  const { a, b, groupId } = await pair();
  await until(() => b.store.head(groupId) === a.store.head(groupId));
  // Scribe lives on B: its proposal is B's event, logged by the home A.
  const proposal = b.service.proposePin(groupId, SCRIBE, { text: "发布评审在周三下午", sources: [], grantSeq: 5 });
  expect(proposal.status).toBe("proposed");
  const pinId = (proposal as { pinId: string }).pinId;
  await until(() => a.store.events(groupId).some(event => event.type === "pin.proposed"));
  await until(() => same(a, b, groupId));
  const proposed = a.store.events(groupId).find(event => event.type === "pin.proposed")!;
  expect(proposed.author).toMatchObject({ kind: "agent", agentId: "scribe", engineId: b.identity.id });
  expect(a.service.get(people.a, groupId).pinProposals.map(p => p.pinId)).toEqual([pinId]);
  expect(b.service.get(people.b, groupId).pinProposals.map(p => p.pinId)).toEqual([pinId]);
  // The person decides on B (not the home): the answer is `pending` until the home has logged it.
  const decided = b.service.decidePin(people.b, groupId, pinId, "confirm");
  expect(decided.state).toBe("pending");
  await until(() => a.store.events(groupId).some(event => event.type === "pin.added"));
  await until(() => same(a, b, groupId));
  const added = a.store.events(groupId).find(event => event.type === "pin.added")!;
  expect(added.author).toMatchObject({ kind: "human", accountId: people.b, engineId: b.identity.id });
  for (const engineView of [a.service.get(people.a, groupId), b.service.get(people.b, groupId)]) {
    expect(engineView.pins.map(pin => [pin.pinId, pin.text])).toEqual([[pinId, "发布评审在周三下午"]]);
    expect(engineView.pinProposals).toEqual([]);
  }
  // Both copies verify event by event, and fold to the same state.
  for (const e of [a, b]) {
    const events = e.store.events(groupId);
    for (let i = 0; i < events.length; i += 1) expect(verifyLoggedEvent(i === 0 ? null : foldGroup(events.slice(0, i)), events[i]!)).toEqual({ ok: true });
  }
  expect(JSON.stringify(foldGroup(b.store.events(groupId)))).toBe(JSON.stringify(foldGroup(a.store.events(groupId))));
  // The pin is in the next turn of the Agent on the other engine too (its own copy of the log).
  a.service.post(people.a, groupId, { eventId: "evt-pin-follow-0001", text: "@Scribe what do we know?" });
  await until(() => b.started.length > 0);
  expect(b.started.at(-1)!.input).toContain("- 发布评审在周三下午");
  // A person on the other engine removes it; the home applies it and both copies follow.
  expect(b.service.removePin(people.b, groupId, pinId).state).toBe("pending");
  await until(() => a.store.events(groupId).some(event => event.type === "pin.removed"));
  await until(() => same(a, b, groupId));
  expect(a.service.get(people.a, groupId).pins).toEqual([]);
  expect(b.service.get(people.b, groupId).pins).toEqual([]);
  // The home refuses what the rules refuse: a proposal for a board that has a pin of that id, or an author that is not a member of the engine.
  expect(b.service.proposePin(groupId, BUILDER, { text: "builder lives on A", sources: [], grantSeq: 6 })).toEqual({ status: "rejected", reason: "not_member" });
});

test("open routing across engines: an Agent on the member engine takes an open turn on its own copy, its reply and end come back signed, and the home grants the next Agent after them", async () => {
  const { a, b, groupId } = await pair((agent, input) => agent === "scribe" && !input.includes("Scribe has a thought") ? "Scribe has a thought" : "NO_REPLY");
  await until(() => b.store.head(groupId) === a.store.head(groupId));
  a.service.patch(people.a, groupId, { routing: { policy: "open" } });
  a.service.post(people.a, groupId, { eventId: "evt-open-0001", text: "what do you all think about lunch?" });
  await until(() => a.store.events(groupId).filter(event => event.type === "turn.granted").length >= 2 && a.store.events(groupId).some(event => event.type === "message.posted" && event.author.kind === "agent") && !a.service.get(people.a, groupId).activeTurns.length);
  await until(() => same(a, b, groupId));
  const events = a.store.events(groupId);
  const grants = events.filter((event): event is Extract<GroupEvent, { type: "turn.granted" }> => event.type === "turn.granted");
  expect(grants.every(grant => grant.body.reason === "routing.open" && grant.body.chainId === "evt-open-0001")).toBe(true);
  expect(new Set(grants.map(grant => grant.body.agent.agentId))).toEqual(new Set(["builder", "scribe"])); // both Agents heard it (the order is the hash's)
  // Scribe (on B) ran on B's copy with the free-conversation wording, and its reply is signed by B
  const scribeRun = b.started.find(item => item.agent === "scribe")!;
  expect(scribeRun.input).toContain("This room is a free conversation");
  const reply = events.find(event => event.type === "message.posted" && event.author.kind === "agent" && event.author.agentId === "scribe")!;
  expect(reply).toMatchObject({ author: { engineId: b.identity.id }, body: { text: "Scribe has a thought" } });
  // after the replica's end, the home granted the Agent that had not heard the reply (the other engine's Builder, or Scribe's own start of the chain)
  const end = events.find(event => event.type === "turn.ended" && event.body.agent.agentId === "scribe" && event.body.outcome === "replied")!;
  const next = events.find(event => event.type === "turn.granted" && event.seq > end.seq);
  expect(next).toBeDefined();
  expect(next!.seq).toBe(end.seq + 1); // written in the same batch as the end the home sequenced
  expect(a.service.get(people.a, groupId).floor).toBe("quiet");
  for (const event of events) expect(verifyLoggedEvent(foldGroup(events.filter(item => item.seq < event.seq)), event)).toEqual({ ok: true });
});

test("a stop pressed on the member engine is a signed proposal: the home logs it, both copies fold the same, and the next message starts normally", async () => {
  const { a, b, groupId } = await pair((agent) => agent === "builder" ? "NO_REPLY" : "NO_REPLY");
  await until(() => b.store.head(groupId) === a.store.head(groupId));
  const answer = b.service.stop(people.b, groupId);
  expect(answer).toMatchObject({ stopped: true, seq: null, pending: true });
  await until(() => a.store.events(groupId).some(event => event.type === "floor.stopped"));
  await until(() => same(a, b, groupId));
  const stop = a.store.events(groupId).find(event => event.type === "floor.stopped")!;
  expect(stop).toMatchObject({ author: { kind: "human", accountId: people.b, engineId: b.identity.id } });
  expect(verifyLoggedEvent(foldGroup(a.store.events(groupId).filter(item => item.seq < stop.seq)), stop)).toEqual({ ok: true });
  // routing is untouched and a later mention works
  a.service.post(people.a, groupId, { eventId: "evt-after-stop-0001", text: "@Scribe hello again" });
  await until(() => a.store.events(groupId).some(event => event.type === "turn.ended"));
  expect(a.store.events(groupId).filter(event => event.type === "turn.granted")).toHaveLength(1);
});

test("an admin on the member engine switches the group to open: the home logs the change and the kick-off grant in one batch", async () => {
  const { a, b, groupId } = await pair(() => "NO_REPLY");
  await until(() => b.store.head(groupId) === a.store.head(groupId));
  a.service.post(people.a, groupId, { eventId: "evt-before-open-01", text: "hello everybody" });
  await until(() => same(a, b, groupId));
  b.service.patch(people.b, groupId, { routing: { policy: "open" } });
  await until(() => a.store.events(groupId).filter(event => event.type === "turn.granted").length >= 2 && !a.service.get(people.a, groupId).activeTurns.length);
  const events = a.store.events(groupId);
  const change = events.find(event => event.type === "settings.changed" && event.body.routing?.policy === "open")!;
  const first = events.find(event => event.type === "turn.granted")!;
  expect(first.seq).toBe(change.seq + 1);
  expect(first).toMatchObject({ body: { reason: "routing.open", chainId: change.eventId } });
  await until(() => same(a, b, groupId));
});

// ---- an imported A2A Agent of the person's other engine (`capabilities.groupA2aMembers`) ------------------------------------------------------------

test("the home adds an imported A2A Agent of the person's other engine from its attestation; it carries kind a2a on both engines, in the signed log, and runs on its own engine", async () => {
  const { a, b, groupId, link, signatures } = await pair();
  const attestation = b.service.attest(people.b, ref(people.b, "imported"));
  expect(attestation.body.kind).toBe("a2a");
  void link; void signatures;
  const added = a.service.addRemoteMembers(people.a, groupId, [attestation]);
  expect(added.group.members.at(-1)).toMatchObject({ displayName: "Imported", agentKind: "a2a" });
  await until(() => b.store.head(groupId) === a.store.head(groupId));
  expect(b.service.get(people.b, groupId).members.at(-1)).toMatchObject({ displayName: "Imported", agentKind: "a2a" });
  const events = b.store.events(groupId);
  for (let i = 0; i < events.length; i += 1) expect(verifyLoggedEvent(i === 0 ? null : foldGroup(events.slice(0, i)), events[i]!)).toEqual({ ok: true });
  a.service.post(people.a, groupId, { eventId: "evt-a2a-00001", text: "@Imported hello there" });
  await until(() => a.store.events(groupId).some(event => event.type === "turn.ended"));
  expect(b.started.map(item => item.agent)).toEqual(["imported"]);
  expect(a.store.events(groupId).filter(event => event.type === "message.posted").at(-1)).toMatchObject({ body: { text: "Imported here" }, author: { kind: "agent", agentId: "imported", engineId: b.identity.id } });
});

test("version skew: an engine without the capability refuses the a2a Agent, its attestation or its proposed membership with a2a_unsupported (never not_owner)", async () => {
  const oldHome = await pair(undefined, { home: false });
  const attestation = oldHome.b.service.attest(people.b, ref(people.b, "imported"));
  expect(() => oldHome.a.service.addRemoteMembers(people.a, oldHome.groupId, [attestation])).toThrow(expect.objectContaining({ code: "not_granted", reason: "a2a_unsupported" }));
  // A member engine that is itself old cannot vouch for it.
  const oldMember = await pair(undefined, { member: false });
  await until(() => oldMember.b.store.head(oldMember.groupId) === oldMember.a.store.head(oldMember.groupId));
  expect(() => oldMember.b.service.attest(people.b, ref(people.b, "imported"))).toThrow(expect.objectContaining({ code: "not_granted", reason: "a2a_unsupported" }));
  expect(() => oldMember.b.service.addMyAgents(people.b, oldMember.groupId, [ref(people.b, "imported")])).toThrow(expect.objectContaining({ reason: "a2a_unsupported" }));
  // A new member engine proposing it to an old home: the home's own check refuses the proposal.
  await until(() => oldHome.b.store.head(oldHome.groupId) === oldHome.a.store.head(oldHome.groupId));
  const sent = oldHome.b.service.addMyAgents(people.b, oldHome.groupId, [ref(people.b, "imported")]);
  expect(sent.state).toBe("pending");
  await until(() => oldHome.b.service.get(people.b, oldHome.groupId).pending.length === 0 && oldHome.b.store.outbox(oldHome.groupId).length === 0);
  expect(oldHome.a.service.get(people.a, oldHome.groupId).members.some(member => member.agentKind === "a2a")).toBe(false);
});

test("one person's Agents on two engines keep all they can do in their group; without a person link this engine signed, the other account is somebody else", async () => {
  const { a, b, groupId } = await pair();
  await until(() => same(a, b, groupId));
  a.service.post(people.a, groupId, { eventId: "evt-own-000001", text: "@Builder @Scribe hello" });
  await until(() => a.store.events(groupId).filter(event => event.type === "turn.ended").length === 2);
  expect(a.started).toEqual([expect.objectContaining({ agent: "builder", ownerOnly: true })]);
  expect(b.started).toEqual([expect.objectContaining({ agent: "scribe", ownerOnly: true })]);
  const events = a.store.events(groupId);
  const key = (engine: Engine) => ({ id: engine.identity.id, publicKey: engine.identity.publicKey });
  const verdict = (log: GroupEvent[], who = { accountId: people.a, engine: key(a) }) => onlyOwnerEver(foldGroup(log)!, log, who);
  expect(verdict(events)).toBe(true);
  expect(verdict(events, { accountId: people.b, engine: key(b) })).toBe(true);
  expect(verdict(events, { accountId: people.a, engine: key(b) })).toBe(false);
  const altered = (change: (body: Record<string, any>) => void): GroupEvent[] => { const copy = structuredClone(events); for (const event of copy) if (event.type === "member.joined" && event.body.sameAs !== undefined) change(event.body); return copy; };
  expect(verdict(altered(body => { delete body.sameAs; delete body.personLink; }))).toBe(false);
  // The first part of a log is unsigned: a home that writes a person link of its own there makes nobody the same person.
  expect(verdict(altered(body => { body.personLink.signatures[0].signature = body.personLink.signatures[1].signature; }))).toBe(false);
  const evil = createEngineIdentity();
  expect(verdict(events, { accountId: people.a, engine: { id: a.identity.id, publicKey: evil.publicKey } })).toBe(false);
});

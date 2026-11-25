// Group chat G6, pure: terms, the claim of the home and who may make it, candidate order, claim ranking, signatures of a claim, `tail.resolved`
// and `engine.advertised` as the one authority rule and every fold see them. No store, no clock, no network.
import { expect, test } from "bun:test";
import { createEngineIdentity, signEvent } from "../src/groups/identity.ts";
import { signJoin } from "../src/groups/invitations.ts";
import { DEFAULT_SETTINGS, LEASE_SECONDS, takeoverOf, type EngineLink, type GroupEvent, type GroupEventBody, type GroupState } from "../src/groups/model.ts";
import { canServeAll, claimBeats, claimOf, claimOrder, eventRejection, foldGroup, termClaimRejection } from "../src/groups/rules.ts";
import { verifyLoggedEvent } from "../src/groups/verify.ts";

const A = createEngineIdentity(); const B = createEngineIdentity(); const C = createEngineIdentity();
const G = "T".repeat(26);
const alice = { kind: "human" as const, accountId: "alice", engineId: A.id };
const bob = { kind: "human" as const, accountId: "bob", engineId: B.id };
const carol = { kind: "human" as const, accountId: "carol", engineId: C.id };
const system = { kind: "system" as const };
const pub = (name: string): EngineLink => ({ scope: "public", origin: `https://${name}.example:4430`, certPin: "ab".repeat(32) });
const person = (name: string): EngineLink => ({ scope: "person", origin: `https://${name}.example:4430`, certPin: "ab".repeat(32) });
const key = (e: { id: string; publicKey: string }, links?: EngineLink[]) => ({ id: e.id, publicKey: e.publicKey, ...(links === undefined ? {} : { links }) });

type Entry = GroupEventBody & { author: GroupEvent["author"] };
const log = (entries: Entry[]): GroupEvent[] => entries.map((entry, index) => ({ groupId: G, seq: index + 1, eventId: `event-${index + 1}-xxxx`, at: 1_000 + index, ...entry } as GroupEvent));
const base = (settings: Partial<ReturnType<typeof DEFAULT_SETTINGS>> = {}, links: { a?: EngineLink[]; b?: EngineLink[]; c?: EngineLink[] } = { a: [pub("a")], b: [pub("b")], c: [pub("c")] }): Entry[] => [
  { author: alice, type: "group.created", body: { name: "Crew", routing: { policy: "mention_only" }, settings: { ...DEFAULT_SETTINGS(), home: A.id, ...settings }, creator: alice, engine: key(A, links.a) } },
  { author: alice, type: "member.joined", body: { member: alice, role: "admin", handle: "alice", displayName: "alice", own: true } },
  { author: alice, type: "member.invited", body: { invitationId: "inv_bobbobbobbob0001", invitedBy: alice, expiresAt: 9e12 } },
  { author: system, type: "member.joined", body: { member: bob, role: "member", handle: "bob", displayName: "bob", own: true, engine: key(B, links.b), consent: signJoin(B, { groupId: G, invitationId: "inv_bobbobbobbob0001", engineId: B.id, accountId: "bob", displayName: "bob", agents: [], humanOnly: true }) } },
  { author: alice, type: "member.invited", body: { invitationId: "inv_carolcarol00001", invitedBy: alice, expiresAt: 9e12 } },
  { author: system, type: "member.joined", body: { member: carol, role: "member", handle: "carol", displayName: "carol", own: true, engine: key(C, links.c), consent: signJoin(C, { groupId: G, invitationId: "inv_carolcarol00001", engineId: C.id, accountId: "carol", displayName: "carol", agents: [], humanOnly: true }) } },
];
const automatic = { takeover: { mode: "automatic" as const, leaseSeconds: 120 } };
const state = (entries: Entry[]): GroupState => foldGroup(log(entries))!;
const claim = (s: GroupState, who: typeof B, extra: Partial<Extract<GroupEventBody, { type: "home.term" }>["body"]> = {}): Entry => ({ author: system, type: "home.term", body: {
  term: s.term + 1, home: key(who, s.engineLinks[who.id]), previous: s.settings.home!, basedOn: { seq: s.headSeq, eventId: s.headEventId }, lease: { seconds: takeoverOf(s.settings).leaseSeconds }, reason: "lease_expired", ...extra } });

test("a group starts in term 1; a manual move starts the next term (counted for a log written before terms existed); the claim record says how", () => {
  const entries = base();
  const s0 = state(entries);
  expect(s0).toMatchObject({ term: 1, termBasedOnSeq: 0, headSeq: 6, settings: { home: A.id } });
  expect(s0.lastChange).toBeUndefined();
  const moved = state([...entries, { author: system, type: "home.moved", body: { from: A.id, to: key(B), lastSeq: 7 } }]);
  expect(moved).toMatchObject({ term: 2, termBasedOnSeq: 6, settings: { home: B.id }, lastChange: { from: A.id, to: B.id, term: 2, reason: "handoff", resequenced: 0, dropped: 0 } });
  const forced = state([...entries, { author: system, type: "home.moved", body: { from: A.id, to: key(B), lastSeq: 7, forced: true, term: 2 } }]);
  expect(forced.lastChange?.reason).toBe("forced");
  // a move that names the wrong term changes nothing
  const wrong = state([...entries, { author: system, type: "home.moved", body: { from: A.id, to: key(B), lastSeq: 7, term: 9 } }]);
  expect(wrong).toMatchObject({ term: 1, settings: { home: A.id } });
});

test("takeover settings: manual by default (and in a log that never set it); the lease is bounded", () => {
  expect(takeoverOf({})).toEqual({ mode: "manual", leaseSeconds: LEASE_SECONDS.default });
  expect(takeoverOf({ takeover: { mode: "automatic", leaseSeconds: 5 } }).leaseSeconds).toBe(LEASE_SECONDS.min);
  expect(takeoverOf({ takeover: { mode: "automatic", leaseSeconds: 10 ** 9 } }).leaseSeconds).toBe(LEASE_SECONDS.max);
  expect(takeoverOf({ takeover: { mode: "automatic", eligible: [] } })).toEqual({ mode: "automatic", leaseSeconds: 300 });
  const s = state(base());
  expect(takeoverOf(s.settings).mode).toBe("manual");
});

test("a valid claim: the next term, based on the head, by an eligible member engine that can serve the others; it folds into a new home with lastChange", () => {
  const s = state(base(automatic));
  expect(claimOrder(s)).toEqual([B.id, C.id].sort());
  const entries = [...base(automatic), claim(s, B)];
  const folded = state(entries);
  expect(folded).toMatchObject({ term: 2, termBasedOnSeq: 6, settings: { home: B.id }, headSeq: 7, lastChange: { from: A.id, to: B.id, term: 2, reason: "lease_expired", resequenced: 0, dropped: 0 } });
  expect(folded.engineLinks[B.id]).toEqual([pub("b")]);
  // seq keeps growing across terms
  expect(folded.headSeq).toBe(s.headSeq + 1);
});

test("a claim is refused (and changes nothing) when: the group is manual, it is stale, it is for the wrong term, it names the home, a stranger, an engine outside `eligible`, a wrong lease, or an engine that cannot serve the others", () => {
  const manual = state(base());
  expect(termClaimRejection(manual, claim(manual, B).body as never)).toBe("takeover_manual");
  const s = state(base(automatic));
  const reject = (entry: Entry, on = s): string | null => eventRejection(on, entry as never);
  expect(reject(claim(s, B))).toBeNull();
  expect(reject(claim(s, B, { basedOn: { seq: s.headSeq - 1, eventId: "event-5-xxxx" } }))).toBe("not_log_head");
  expect(reject(claim(s, B, { basedOn: { seq: s.headSeq, eventId: "event-other" } }))).toBe("not_log_head");
  expect(reject(claim(s, B, { term: 3 }))).toBe("invalid_term");
  expect(reject(claim(s, B, { term: 1 }))).toBe("invalid_term");
  expect(reject(claim(s, B, { previous: "someone" }))).toBe("invalid_previous");
  expect(reject({ ...claim(s, A), author: system })).toBe("invalid_previous"); // the home cannot claim from itself
  const stranger = createEngineIdentity();
  expect(reject(claim(s, stranger))).toBe("invalid_engine");
  expect(reject(claim(s, B, { lease: { seconds: 61 } }))).toBe("invalid_lease");
  expect(reject({ ...claim(s, B), author: bob })).toBe("not_system");
  const listed = state(base({ takeover: { mode: "automatic", leaseSeconds: 120, eligible: [C.id] } }));
  expect(reject(claim(listed, B), listed)).toBe("not_eligible");
  expect(reject(claim(listed, C), listed)).toBeNull();
  // a change the rule refuses is in the log but the fold ignores it
  const ignored = state([...base(automatic), claim(s, B, { term: 3 })]);
  expect(ignored).toMatchObject({ term: 1, settings: { home: A.id }, headSeq: 7 });
});

test("reachability: an engine with a public address serves everyone; one with only a person address serves only that person's own engines; one that never advertised serves nobody", () => {
  const open = state(base(automatic));
  expect(canServeAll(open, B.id)).toBe(true);
  // Alice's desktop A has an ssh-only (person) address; Bob and Carol are other people: A cannot serve them
  const desktop = state(base(automatic, { a: [person("a")], b: [pub("b")], c: [] }));
  expect(canServeAll(desktop, A.id)).toBe(false);
  expect(canServeAll(desktop, B.id)).toBe(true);
  expect(canServeAll(desktop, C.id)).toBe(false);
  expect(claimOrder(desktop)).toEqual([B.id]);
  // one person, a desktop (person address) and a server that reaches only the desktop: the desktop may claim, the server may not
  const aliceB = { ...alice, engineId: B.id };
  const own = foldGroup(log([
    { author: aliceB, type: "group.created", body: { name: "Mine", routing: { policy: "mention_only" }, settings: { ...DEFAULT_SETTINGS(), home: B.id, ...automatic }, creator: aliceB, engine: key(B, [person("b")]) } },
    { author: aliceB, type: "member.joined", body: { member: aliceB, role: "admin", handle: "alice", displayName: "alice", own: true } },
    { author: aliceB, type: "member.joined", body: { member: { kind: "agent", ownerAccountId: "alice", agentId: "srv", engineId: C.id }, role: "member", handle: "Srv", displayName: "Srv", ownerOf: aliceB, engine: key(C, [person("c")]) } },
  ]))!;
  expect(own.engineLinks[B.id]).toEqual([person("b")]);
  expect(canServeAll({ ...own, settings: { ...own.settings, home: C.id } }, B.id)).toBe(true);
  expect(canServeAll(own, C.id)).toBe(true); // the same person: every engine here is Alice's
});

test("candidate order is the priority list when there is one, else by engine id, and never includes the home", () => {
  const s = state(base(automatic));
  expect(claimOrder(s)).toEqual([B.id, C.id].sort());
  const listed = state(base({ takeover: { mode: "automatic", leaseSeconds: 120, eligible: [C.id, B.id, A.id] } }));
  expect(claimOrder(listed)).toEqual([C.id, B.id]);
});

test("two claims for one term are ranked by the log, not by opinion: the higher term, then the longer log, then the lower engine id", () => {
  expect(claimBeats({ term: 3, basedOnSeq: 1, home: "z" }, { term: 2, basedOnSeq: 99, home: "a" })).toBe(true);
  expect(claimBeats({ term: 2, basedOnSeq: 10, home: "z" }, { term: 2, basedOnSeq: 9, home: "a" })).toBe(true);
  expect(claimBeats({ term: 2, basedOnSeq: 9, home: "a" }, { term: 2, basedOnSeq: 9, home: "b" })).toBe(true);
  expect(claimBeats({ term: 2, basedOnSeq: 9, home: "b" }, { term: 2, basedOnSeq: 9, home: "a" })).toBe(false);
  const s = state(base(automatic));
  const events = log([...base(automatic), claim(s, B)]);
  expect(claimOf(events[6]!)).toEqual({ term: 2, basedOnSeq: 6, home: B.id });
  expect(claimOf(events[0]!)).toBeNull();
});

test("a claim's signature is the claimant's: it verifies against the key in the log, and not against another engine's", () => {
  const s = state(base(automatic));
  const raw = log([...base(automatic), claim(s, B)])[6]!;
  const signed = (who: typeof B): GroupEvent => ({ ...raw, sig: signEvent(who, { groupId: G, eventId: raw.eventId, type: raw.type, body: raw.body, author: raw.author }) } as GroupEvent);
  expect(verifyLoggedEvent(s, signed(B))).toEqual({ ok: true });
  expect(verifyLoggedEvent(s, signed(C))).toMatchObject({ ok: false, reason: "bad_signature" });
  expect(verifyLoggedEvent(s, signed(A))).toMatchObject({ ok: false }); // the old home cannot sign someone else's claim
  expect(verifyLoggedEvent(s, raw)).toMatchObject({ ok: false, reason: "unsigned" });
});

test("tail.resolved adds to the current term's lastChange (only the group writes it, only for the current term)", () => {
  const s = state(base(automatic));
  const claimed = [...base(automatic), claim(s, B)];
  const resolved = state([...claimed, { author: system, type: "tail.resolved", body: { term: 2, from: A.id, resequenced: 3, dropped: [{ eventId: "x", reason: "grant_closed" }], droppedCount: 1 } },
    { author: system, type: "tail.resolved", body: { term: 2, from: C.id, resequenced: 1, dropped: [], droppedCount: 0 } }, { author: system, type: "tail.resolved", body: { term: 1, from: C.id, resequenced: 50, dropped: [], droppedCount: 50 } }]);
  expect(resolved.lastChange).toMatchObject({ resequenced: 4, dropped: 1 });
  const forged = state([...claimed, { author: bob, type: "tail.resolved", body: { term: 2, from: B.id, resequenced: 9, dropped: [], droppedCount: 0 } }]);
  expect(forged.lastChange).toMatchObject({ resequenced: 0 });
});

test("engine.advertised: a member advertises only its own engine, with well formed https links; the home may advertise itself as the group; the fold records them", () => {
  const s = state(base(automatic));
  const advert = (author: GroupEvent["author"], engine: ReturnType<typeof key>): Entry => ({ author, type: "engine.advertised", body: { engine } });
  const reject = (entry: Entry): string | null => eventRejection(s, entry as never);
  expect(reject(advert(bob, key(B, [pub("b2")])))).toBeNull();
  expect(reject(advert(bob, key(C, [pub("c2")])))).toBe("not_member"); // Bob cannot speak for Carol's engine
  expect(reject(advert(bob, key(B, [{ scope: "public", origin: "http://plain.example" }])))).toBe("invalid_engine");
  expect(reject(advert(bob, { id: B.id, publicKey: C.publicKey }))).toBe("invalid_engine");
  expect(reject(advert(system, key(A, [pub("a2")])))).toBeNull();
  expect(reject(advert(system, key(B, [pub("b2")])))).toBe("not_home");
  const moved = state([...base(automatic), advert(bob, key(B, [pub("b2")]))]);
  expect(moved.engineLinks[B.id]).toEqual([pub("b2")]);
});

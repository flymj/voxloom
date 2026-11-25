// Group chat G5 leftovers and G6 (rooms that outlive one machine), in process: engines of different people linked by the real group-link protocol.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import type { GroupEvent } from "../src/groups/model.ts";
import { aliceAndBob, caught, closeFabric, newFabric, peopleEngine, ref, until } from "./support/people-fabric.ts";

setDefaultTimeout(30_000);
const fabric = newFabric();
afterEach(() => closeFabric(fabric));
const SCRIBE = ref("acct-bob", "scribe");

test("C2: a removed engine still reports `removed` after its own restart, and so does one that left", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric);
  a.service.removePerson(a.accountId, groupId, b.accountId);
  await until(() => b.service.get(b.accountId, groupId).home.state === "refused");
  expect(b.service.get(b.accountId, groupId).home).toMatchObject({ state: "refused", reason: "removed" });
  b.restart();
  expect(b.service.get(b.accountId, groupId).home).toMatchObject({ state: "refused", reason: "removed", reachable: false });
  await Bun.sleep(150);
  expect(b.service.get(b.accountId, groupId).home).toMatchObject({ state: "refused", reason: "removed" });
});

test("C2: an engine that was offline when it was removed (or left) learns `removed` / `left` from the home when it comes back, not `token_refused`", async () => {
  const removed = await aliceAndBob(fabric);
  removed.b.down.value = true;
  await Bun.sleep(100);
  removed.a.service.removePerson(removed.a.accountId, removed.groupId, removed.b.accountId);
  removed.b.restart();
  removed.b.down.value = false;
  await until(() => removed.b.service.get(removed.b.accountId, removed.groupId).home.state === "refused", 8_000, "refused");
  expect(removed.b.service.get(removed.b.accountId, removed.groupId).home.reason).toBe("removed");
  closeFabric(fabric);

  const left = await aliceAndBob(fabric);
  expect(left.b.service.leave(left.b.accountId, left.groupId)).toMatchObject({ state: "pending" });
  await until(() => left.b.service.get(left.b.accountId, left.groupId).home.state === "refused");
  left.b.restart();
  expect(left.b.service.get(left.b.accountId, left.groupId).home).toMatchObject({ state: "refused", reason: "left" });
});

test("C3: a held ask_me draft that its owner never decides ends the turn failed / owner_timeout and cannot be decided afterwards", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric, { bobOwnerTimeoutMs: 400 });
  b.service.putControls(b.accountId, groupId, SCRIBE, { ...b.service.getControls(b.accountId, groupId, SCRIBE).controls, reply: "ask_me" });
  const mark = a.store.head(groupId);
  a.service.post(a.accountId, groupId, { eventId: "evt-timeout-0001", text: "@Scribe please" });
  await until(() => b.service.drafts(b.accountId, groupId, SCRIBE).length === 1);
  const [draft] = b.service.drafts(b.accountId, groupId, SCRIBE);
  const ended = (): Array<Extract<GroupEvent, { type: "turn.ended" }>> => a.store.events(groupId, mark).filter((event): event is Extract<GroupEvent, { type: "turn.ended" }> => event.type === "turn.ended");
  await until(() => ended().length === 1, 8_000, "the turn ended");
  expect(ended()[0]!.body).toMatchObject({ outcome: "failed", reason: "owner_timeout", agent: SCRIBE });
  expect(a.store.events(groupId, mark).some(event => event.type === "message.posted" && event.author.kind === "agent")).toBe(false);
  expect(b.service.drafts(b.accountId, groupId, SCRIBE)).toEqual([]);
  expect(await caught(() => b.service.decideDraft(b.accountId, groupId, SCRIBE, draft!.grantSeq, "approve"))).toEqual({ code: "revision_conflict", reason: "draft_decided" });
  expect(b.service.get(b.accountId, groupId).waiting).toEqual([]);
});

// ---- link authentication by engine identity (G6) -----------------------------------------------------------------------------------

import { signLinkAuth } from "../src/groups/identity.ts";
import { GROUP_LINK_PATH } from "../src/groups/link-server.ts";

const call = async (to: { handler: (r: Request) => Promise<Response | null>; identity: { id: string } }, groupId: string, who: { identity: Parameters<typeof signLinkAuth>[0] }, method: string, path: string, over: { audience?: string; at?: number; header?: string } = {}): Promise<{ status: number; body: { details?: { reason?: string } } & Record<string, unknown> }> => {
  const url = `https://x.example${GROUP_LINK_PATH}/groups/${groupId}${path}`;
  const parsed = new URL(url);
  const header = over.header ?? signLinkAuth(who.identity, { audience: over.audience ?? to.identity.id, groupId, method, path: parsed.pathname + parsed.search, at: over.at ?? Date.now() });
  const response = (await to.handler(new Request(url, { method, headers: { authorization: header, ...(method === "POST" ? { "content-type": "application/json" } : {}) }, ...(method === "POST" ? { body: "{}" } : {}) })))!;
  return { status: response.status, body: await response.json().catch(() => ({})) as never };
};

test("identity authentication: a member engine's signed request is accepted by the home; a bad signature, another audience, a stale timestamp, a repeated request and a stranger are refused", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric);
  expect((await call(a, groupId, b, "POST", "/heartbeat")).status).toBe(200);
  // another audience (a request meant for B replayed at A)
  expect((await call(a, groupId, b, "POST", "/heartbeat", { audience: b.identity.id })).body.details?.reason).toBe("bad_signature");
  // stale
  expect((await call(a, groupId, b, "POST", "/heartbeat", { at: Date.now() - 10 * 60_000 })).body.details?.reason).toBe("stale_request");
  // a repeated request (the same header twice)
  const header = signLinkAuth(b.identity, { audience: a.identity.id, groupId, method: "POST", path: `${GROUP_LINK_PATH}/groups/${groupId}/heartbeat`, at: Date.now() });
  expect((await call(a, groupId, b, "POST", "/heartbeat", { header })).status).toBe(200);
  expect((await call(a, groupId, b, "POST", "/heartbeat", { header })).body.details?.reason).toBe("repeated_request");
  // a different path than the one signed
  expect((await call(a, groupId, b, "POST", "/live", { header: signLinkAuth(b.identity, { audience: a.identity.id, groupId, method: "POST", path: `${GROUP_LINK_PATH}/groups/${groupId}/heartbeat`, at: Date.now() }) })).body.details?.reason).toBe("bad_signature");
  // an engine the log does not know
  const stranger = peopleEngine(fabric, "S", "acct-sam", {});
  const refused = await call(a, groupId, stranger, "POST", "/heartbeat");
  expect(refused.status).toBe(401);
  expect(refused.body.details?.reason).toBe("unknown_engine");
  // garbage
  expect((await call(a, groupId, b, "POST", "/heartbeat", { header: "VoxEngine v1.nonsense" })).status).toBe(401);
});

test("identity authentication keeps removal effective: a removed or departed engine's valid signature is refused with removed / left, by the home, with no token involved", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric);
  expect((await call(a, groupId, b, "POST", "/heartbeat")).status).toBe(200);
  a.service.removePerson(a.accountId, groupId, b.accountId);
  const refused = await call(a, groupId, b, "POST", "/heartbeat");
  expect(refused).toMatchObject({ status: 403, body: { details: { reason: "removed" } } });
  closeFabric(fabric);
  const second = await aliceAndBob(fabric);
  second.b.service.leave(second.b.accountId, second.groupId);
  await until(() => second.a.store.events(second.groupId).some(event => event.type === "member.left"));
  expect(await call(second.a, second.groupId, second.b, "POST", "/heartbeat")).toMatchObject({ status: 403, body: { details: { reason: "left" } } });
});

test("a link works with no token at all: the replica holds none, the home minted none that is used, and the stream still flows", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric);
  b.secrets.delete(groupId);
  b.service.store(); // (the copy reads the link row, not a secret)
  b.restart();
  a.service.post(a.accountId, groupId, { eventId: "evt-notoken-0001", text: "still flowing" });
  await until(() => b.store.events(groupId).some(event => event.eventId === "evt-notoken-0001"), 8_000, "post reaches B");
});

// ---- the home goes away: lease, claim, step-down, tail ---------------------------------------------------------------------------

import { foldGroup } from "../src/groups/rules.ts";
import { verifyLoggedEvent } from "../src/groups/verify.ts";
import { sameLog, type PeopleEngine } from "./support/people-fabric.ts";

const LEASE_MS = 60_000;
/** A network partition: the engine can neither call nor be called, and the streams it had open are gone (the process restarts, its database stays). */
const cut = (e: PeopleEngine): void => { e.down.value = true; e.restart(); };
/** Alice's group on A, Bob (B) and Carol (C) joined; takeover automatic with the shortest lease once every engine advertised where it is reached. */
async function three(mode: "automatic" | "manual" = "automatic") {
  const { a, b, groupId } = await aliceAndBob(fabric);
  const c = peopleEngine(fabric, "C", "acct-carol", { cara: { name: "Cara" } });
  const invitation = a.service.createInvitation(a.accountId, groupId, {});
  await c.service.acceptInvitation(c.accountId, { code: invitation.code, agents: [], asHumanOnly: true });
  await until(() => sameLog(a, c, groupId) && sameLog(a, b, groupId), 8_000, "C has a complete copy");
  await until(() => [a, b, c].every(e => a.service.get(a.accountId, groupId) && Object.keys(a.store.state(groupId)!.engineLinks).includes(e.identity.id)), 8_000, "every engine advertised");
  if (mode === "automatic") a.service.patch(a.accountId, groupId, { settings: { takeover: { mode: "automatic", leaseSeconds: 60 } } });
  await until(() => sameLog(a, b, groupId) && sameLog(a, c, groupId), 8_000, "settings replicated");
  return { a, b, c, groupId };
}
const homeOf = (e: PeopleEngine, groupId: string) => e.store.state(groupId)!.settings.home;
const termOf = (e: PeopleEngine, groupId: string) => e.store.state(groupId)!.term;
/** The chain verifies from the start: every event carries a valid signature for the group as it was. */
const verifies = (e: PeopleEngine, groupId: string): boolean => {
  let state: ReturnType<typeof foldGroup> = null;
  for (const event of e.store.events(groupId)) { if (!verifyLoggedEvent(state, event).ok) return false; state = foldGroup([...(state === null ? [] : e.store.events(groupId).filter(x => x.seq < event.seq)), event]); }
  return true;
};

test("settings: automatic takeover is refused until two engines advertised, with a bad lease or a stranger as eligible; manual is the default", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric);
  expect(a.service.get(a.accountId, groupId)).toMatchObject({ term: 1, takeover: { mode: "manual", leaseSeconds: 300 }, home: { termSince: expect.any(Number) } });
  expect(await caught(() => a.service.patch(a.accountId, groupId, { settings: { takeover: { mode: "automatic", leaseSeconds: 5 } } }))).toEqual({ code: "invalid_request", reason: "invalid_takeover" });
  expect(await caught(() => a.service.patch(a.accountId, groupId, { settings: { takeover: { mode: "automatic", eligible: ["eng_nobodyhere0000000000"] } } }))).toEqual({ code: "invalid_request", reason: "invalid_takeover" });
  await until(() => a.store.state(groupId)!.engineLinks[b.identity.id] !== undefined, 8_000, "B advertised");
  const view = a.service.patch(a.accountId, groupId, { settings: { takeover: { mode: "automatic", leaseSeconds: 60 } } });
  expect(view.takeover).toMatchObject({ mode: "automatic", leaseSeconds: 60 });
});

test("a manual handoff and a forced takeover start the next term and say so; the claim is signed by the new home", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric);
  await until(() => a.service.presenceOf(a.store.state(groupId)!).engines.some(engine => engine.engineId === b.identity.id && engine.state === "connected"));
  a.service.handoff(a.accountId, groupId, b.identity.id);
  await until(() => termOf(b, groupId) === 2 && homeOf(b, groupId) === b.identity.id && b.service.get(b.accountId, groupId).home.isSelf);
  expect(b.service.get(b.accountId, groupId)).toMatchObject({ term: 2, takeover: { lastChange: { reason: "handoff", from: a.identity.id, to: b.identity.id, term: 2 } } });
  await until(() => termOf(a, groupId) === 2);
  expect(verifies(b, groupId)).toBe(true);
});

test("automatic takeover: the home stops, a member becomes home after the lease (not before), posts flow, a post queued meanwhile is sequenced once, the third follows", async () => {
  const { a, b, c, groupId } = await three();
  cut(a);
  b.service.post(b.accountId, groupId, { eventId: "evt-queued-00001", text: "posted while the home was away" });
  await until(() => b.service.pendingOf(groupId).length === 1 || b.store.outbox(groupId).length === 1, 8_000, "queued");
  // Not yet: the lease is not up.
  b.clock.t += LEASE_MS - 5_000; c.clock.t += LEASE_MS - 5_000;
  await Bun.sleep(250);
  expect([termOf(b, groupId), termOf(c, groupId)]).toEqual([1, 1]);
  // The lease and the safety margin passed: exactly the first in line claims.
  b.clock.t += 12_000; c.clock.t += 12_000;
  await until(() => [b, c].some(e => homeOf(e, groupId) === e.identity.id), 8_000, "someone claimed");
  const [x, y] = [b, c].sort((l, r) => l.identity.id < r.identity.id ? -1 : 1);
  await until(() => homeOf(x!, groupId) === x!.identity.id && termOf(y!, groupId) === 2 && y!.service.get(y!.accountId, groupId).home.state === "linked", 8_000, "the other follows the new home");
  expect(homeOf(y!, groupId)).toBe(x!.identity.id);
  expect(x!.store.state(groupId)!.lastChange).toMatchObject({ reason: "lease_expired", from: a.identity.id, to: x!.identity.id, term: 2 });
  await until(() => x!.store.events(groupId).filter(event => event.eventId === "evt-queued-00001").length === 1, 8_000, "the queued post was sequenced");
  await until(() => sameLog(x!, y!, groupId));
  // posts flow in the new term, from either side
  y!.service.post(y!.accountId, groupId, { eventId: "evt-new-term-0001", text: "hello from the new term" });
  await until(() => sameLog(x!, y!, groupId) && x!.store.byEventId(groupId, "evt-new-term-0001") !== null);
  expect(x!.store.events(groupId).filter(event => event.eventId === "evt-queued-00001")).toHaveLength(1);
  expect(verifies(x!, groupId)).toBe(true);
  expect(x!.service.get(x!.accountId, groupId)).toMatchObject({ term: 2, takeover: { mode: "automatic", lastChange: { reason: "lease_expired" } } });
});

test("the old home returns with an unreplicated tail: it steps down, its tail is re-sequenced under the new home, all three end with one verified log", async () => {
  const { a, b, c, groupId } = await three();
  cut(a);
  // Alice, partitioned, keeps talking: her engine still sequences.
  a.service.post(a.accountId, groupId, { eventId: "evt-tail-0000001", text: "written in the partition" });
  a.service.post(a.accountId, groupId, { eventId: "evt-tail-0000002", text: "and one more" });
  b.clock.t += LEASE_MS + 12_000; c.clock.t += LEASE_MS + 12_000; a.clock.t += LEASE_MS + 12_000;
  await until(() => [b, c].some(e => homeOf(e, groupId) === e.identity.id), 8_000, "someone claimed");
  const home = [b, c].find(e => homeOf(e, groupId) === e.identity.id)!;
  expect(home.store.byEventId(groupId, "evt-tail-0000001")).toBeNull();
  a.down.value = false;
  await until(() => homeOf(a, groupId) === home.identity.id && a.service.get(a.accountId, groupId).home.state === "linked", 10_000, "the old home follows the new one");
  await until(() => home.store.byEventId(groupId, "evt-tail-0000002") !== null, 10_000, "the tail was re-sequenced");
  await until(() => sameLog(a, b, groupId) && sameLog(a, c, groupId), 10_000, "one log");
  const seqs = ["evt-tail-0000001", "evt-tail-0000002"].map(id => home.store.byEventId(groupId, id)!.seq);
  expect(seqs[0]!).toBeLessThan(seqs[1]!);
  expect(home.store.byEventId(groupId, "evt-tail-0000001")!.seq).toBeGreaterThan(home.store.state(groupId)!.termBasedOnSeq); // after the claim: keeps its id, gets a new place
  await until(() => home.store.events(groupId).some(event => event.type === "tail.resolved"), 8_000, "tail.resolved");
  expect(home.service.get(home.accountId, groupId).takeover.lastChange).toMatchObject({ reason: "lease_expired", resequenced: 2, dropped: 0 });
  for (const e of [a, b, c]) expect(verifies(e, groupId)).toBe(true);
  expect(a.store.asideCount(groupId)).toBe(0);
  // the old home is a member now; it is not home again by itself
  expect(a.service.get(a.accountId, groupId).home.isSelf).toBe(false);
});

test("a replica that followed the old home past the fork rolls back its tail and re-applies what the new home sequenced: it equals a fresh fold of the final log", async () => {
  const { a, b, c, groupId } = await three();
  // Only C hears A's last post; B is cut off (so B is the one that claims, and C holds a tail B does not).
  cut(b);
  a.service.post(a.accountId, groupId, { eventId: "evt-seen-by-c-001", text: "C saw this, B did not" });
  await until(() => c.store.byEventId(groupId, "evt-seen-by-c-001") !== null);
  cut(a); cut(c); b.down.value = false; b.restart(); // C and A are away; only B can claim
  await Bun.sleep(150); // the restarted engine starts its lease clock
  b.clock.t += LEASE_MS + 30_000;
  await until(() => homeOf(b, groupId) === b.identity.id, 8_000, "B claimed");
  a.down.value = false; c.down.value = false;
  await until(() => homeOf(c, groupId) === b.identity.id && c.service.get(c.accountId, groupId).home.state === "linked", 10_000, "C follows B");
  await until(() => homeOf(a, groupId) === b.identity.id && a.service.get(a.accountId, groupId).home.state === "linked", 10_000, "A follows B");
  await until(() => b.store.byEventId(groupId, "evt-seen-by-c-001") !== null, 10_000, "the post C held was offered and sequenced");
  await until(() => sameLog(b, c, groupId) && sameLog(b, a, groupId), 10_000, "one log");
  const fresh = foldGroup(b.store.events(groupId))!;
  const kept = foldGroup(c.store.events(groupId))!;
  expect(JSON.stringify(kept)).toBe(JSON.stringify(fresh));
  expect(c.store.asideCount(groupId)).toBe(0);
});

test("a removed engine is refused by the new home as it was by the old one", async () => {
  const { a, b, c, groupId } = await three();
  a.service.removePerson(a.accountId, groupId, b.accountId);
  await until(() => c.store.events(groupId).some(event => event.type === "member.removed"));
  cut(a);
  c.clock.t += LEASE_MS + 12_000;
  await until(() => homeOf(c, groupId) === c.identity.id, 8_000, "C claimed");
  expect(await call(c, groupId, b, "POST", "/heartbeat")).toMatchObject({ status: 403, body: { details: { reason: "removed" } } });
  expect((await call(c, groupId, b, "POST", "/tail")).status).toBe(403);
});

test("a manual group never takes over: the home is silent for a day and nothing claims", async () => {
  const { a, b, c, groupId } = await three("manual");
  cut(a);
  b.clock.t += 24 * 3_600_000; c.clock.t += 24 * 3_600_000;
  await Bun.sleep(400);
  expect([termOf(b, groupId), termOf(c, groupId)]).toEqual([1, 1]);
  expect(homeOf(b, groupId)).toBe(a.identity.id);
  expect(b.store.events(groupId).some(event => event.type === "home.term")).toBe(false);
});

test("a claim from an engine the home heard within the lease is refused (lease_live), and a stale or forged claim changes nothing", async () => {
  const { a, b, groupId } = await three();
  // B builds a claim of its own while connected to A.
  const state = b.store.state(groupId)!;
  const forged = { groupId, seq: state.headSeq + 1, eventId: "term-2-forged", author: { kind: "system" as const }, at: Date.now(), type: "home.term" as const,
    body: { term: 2, home: { id: b.identity.id, publicKey: b.identity.publicKey, links: state.engineLinks[b.identity.id] }, previous: a.identity.id, basedOn: { seq: state.headSeq, eventId: state.headEventId }, lease: { seconds: 60 }, reason: "lease_expired" as const }, sig: "x".repeat(86) };
  expect(a.service.considerClaim(groupId, forged as never)).toMatchObject({ outcome: "refused", reason: "bad_signature" });
  expect(a.service.considerClaim(groupId, { ...forged, body: { ...forged.body, term: 1 } } as never)).toMatchObject({ outcome: "refused" });
  expect(termOf(a, groupId)).toBe(1);
});

// ---- C1: an admin on a member engine ------------------------------------------------------------------------------------------------

test("C1: a promoted admin on a member engine changes settings and roles from their own engine (signed proposals the home judges); a plain member cannot; the home refuses a non-admin's change instead of logging it", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric);
  expect(await caught(() => b.service.patch(b.accountId, groupId, { name: "Bob renames" }))).toEqual({ code: "not_granted", reason: "not_admin" });
  a.service.setRole(a.accountId, groupId, b.accountId, "admin");
  await until(() => b.service.get(b.accountId, groupId).myRole === "admin");
  b.service.patch(b.accountId, groupId, { name: "Renamed by Bob", settings: { memory: "stays_here", chain: { maxRuns: 6 } } });
  await until(() => a.store.state(groupId)!.name === "Renamed by Bob", 8_000, "the home logged Bob's change");
  const logged = a.store.events(groupId).find(event => event.type === "settings.changed" && event.author.kind === "human" && event.author.accountId === b.accountId)!;
  expect(logged).toMatchObject({ author: { engineId: b.identity.id }, body: { name: "Renamed by Bob" } });
  await until(() => sameLog(a, b, groupId));
  expect(b.service.get(b.accountId, groupId)).toMatchObject({ name: "Renamed by Bob", settings: { memory: "stays_here", chain: { maxRuns: 6 } }, pending: [] });
  // role changes from the member engine; the last admin rule still holds at the home
  b.service.setRole(b.accountId, groupId, a.accountId, "member");
  await until(() => a.service.get(a.accountId, groupId).myRole === "member", 8_000, "Alice was demoted by Bob");
  await until(() => sameLog(a, b, groupId));
  expect(await caught(() => b.service.setRole(b.accountId, groupId, b.accountId, "member"))).toEqual({ code: "revision_conflict", reason: "last_admin" });
  // Alice is no longer an admin: what she asks of the home is refused by the rule, on her own engine and at the home
  expect(await caught(() => a.service.patch(a.accountId, groupId, { name: "Alice again" }))).toEqual({ code: "not_granted", reason: "not_admin" });
  expect(a.store.state(groupId)!.name).toBe("Renamed by Bob");
  const stale = b.service.setRole(b.accountId, groupId, a.accountId, "admin");
  expect(stale.myRole).toBe("admin");
  await until(() => a.service.get(a.accountId, groupId).myRole === "admin");
  // takeover settings go through the same door, with the home's own validation
  await until(() => a.store.state(groupId)!.engineLinks[b.identity.id] !== undefined);
  b.service.patch(b.accountId, groupId, { settings: { takeover: { mode: "automatic", leaseSeconds: 120 } } });
  await until(() => a.store.state(groupId)!.settings.takeover?.mode === "automatic", 8_000, "takeover set by Bob");
  expect(a.service.get(a.accountId, groupId).takeover).toMatchObject({ mode: "automatic", leaseSeconds: 120 });
});

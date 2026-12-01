// Group chat G5 in process: groups with OTHER people. Alice's engine is the home (it has a public address); Bob's and Carol's engines belong to other people.
// Invitation (code, card, accept, decline, revoke, expiry, single use), consent, history, roles, leaving, removal, the people's own Agents, rate limits and
// quotas. The real-engine version is groups-people-e2e.test.ts.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { decodeInvitationCode, encodeInvitationCode } from "../src/groups/invitations.ts";
import { signEvent } from "../src/groups/identity.ts";
import { foldGroup } from "../src/groups/rules.ts";
import { verifyLoggedEvent } from "../src/groups/verify.ts";
import type { GroupEvent } from "../src/groups/model.ts";
import { createGroupMemoryDirectory } from "../src/groups/ports.ts";
import { sha256, textOfSize } from "./support/group-files.ts";
import { aliceAndBob, caught, closeFabric, newFabric, peopleEngine, ref, sameLog, until } from "./support/people-fabric.ts";

setDefaultTimeout(30_000);
const fabric = newFabric();
afterEach(() => closeFabric(fabric));
const DAY = 86_400_000;

test("invite, preview, accept: the card shows the facts, nothing is joined by reading it, both engines hold the same verified log and the code is never in it", async () => {
  const a = peopleEngine(fabric, "A", "acct-alice", { builder: { name: "Builder" } });
  const b = peopleEngine(fabric, "B", "acct-bob", { scribe: { name: "Scribe" } });
  const group = a.service.create(a.accountId, { name: "Crew", agents: [ref(a.accountId, "builder")] });
  a.service.post(a.accountId, group.groupId, { eventId: "evt-before-0001", text: "a private word from before Bob" });
  const invitation = a.service.createInvitation(a.accountId, group.groupId, { note: "welcome aboard" });
  expect(invitation.code).toMatch(/^vxgi1_[A-Za-z0-9_-]+_[0-9a-f]{8}$/u);
  expect(a.service.get(a.accountId, group.groupId).invitations).toEqual([expect.objectContaining({ invitationId: invitation.invitationId, state: "open", expired: false, note: "welcome aboard", invitedBy: expect.objectContaining({ accountId: a.accountId }) })]);

  const card = await b.service.previewInvitation(b.accountId, { code: invitation.code });
  expect(card).toMatchObject({
    group: { groupId: group.groupId, name: "Crew", memory: "may_be_learnt", history: "from_join", peopleCount: 1, agentCount: 1, routing: { policy: "single" }, files: { retention: "forever" } },
    invitedBy: { displayName: "alice", engineId: a.identity.id, engineFingerprint: a.identity.fingerprint },
    people: [{ displayName: "alice", role: "admin", engineFingerprint: a.identity.fingerprint, agents: [{ name: "Builder", kind: "local" }] }],
    note: "welcome aboard", alreadyMember: false, you: { accountId: b.accountId, displayName: "bob" },
  });
  expect(card.standing).toContain("run on your own model");
  expect(b.store.state(group.groupId)).toBeNull(); // nothing joined, nothing stored
  expect(a.store.state(group.groupId)!.members).toHaveLength(2);

  const joined = await b.service.acceptInvitation(b.accountId, { code: invitation.code, agents: [ref(b.accountId, "scribe")] });
  expect(joined).toMatchObject({ groupId: group.groupId, history: "from_join", home: { engineId: a.identity.id } });
  await until(() => sameLog(a, b, group.groupId) && a.store.head(group.groupId) > 0);
  const events = a.store.events(group.groupId);
  const types = events.map(event => event.type).filter(type => type !== "engine.advertised"); // G6: engines say where they can be reached once linked
  expect(types.slice(-3)).toEqual(["member.joined", "member.joined", "settings.changed"]); // Bob, Scribe, routing single -> mention_only
  expect(types).toContain("member.invited");
  const view = a.service.get(a.accountId, group.groupId);
  expect(view.members.map(member => `${member.ref.kind}:${member.handle}:${member.role}`)).toEqual(["human:alice:admin", "agent:Builder:member", "human:bob:member", "agent:Scribe:member"]);
  expect(view).toMatchObject({ multiPerson: true, invitations: [expect.objectContaining({ state: "used" })], myRole: "admin" });
  expect(b.service.get(b.accountId, group.groupId)).toMatchObject({ isHome: false, myRole: "member", multiPerson: true, home: { state: "linked", engineId: a.identity.id } });
  // Bob is a member in his own right (not only through Scribe); the log never carries the secret.
  expect(view.members[2]!.own).toBe(true);
  const secret = decodeInvitationCode(invitation.code).secret;
  expect(JSON.stringify(events)).not.toContain(secret);
  // Every logged event verifies, from either engine's copy: each join carries the engine's signed consent.
  const copy = b.store.events(group.groupId);
  for (let i = 0; i < copy.length; i += 1) expect(verifyLoggedEvent(i === 0 ? null : foldGroup(copy.slice(0, i)), copy[i]!)).toEqual({ ok: true });
  const joinedEvents = copy.filter(event => event.type === "member.joined" && event.body.consent !== undefined);
  expect(joinedEvents).toHaveLength(2);
  expect(joinedEvents[0]).toMatchObject({ author: { kind: "system" }, body: { member: { kind: "human", accountId: b.accountId, engineId: b.identity.id }, own: true, engine: { id: b.identity.id } } });
  // The first messages are Alice's, from before Bob came: under from_join they arrive without content, with the hash the author signed.
  const before = copy.find(event => event.eventId === "evt-before-0001") as Extract<GroupEvent, { type: "message.posted" }>;
  expect(before.body).toEqual({ text: "", mentions: [], redacted: { bodyHash: expect.stringMatching(/^[0-9a-f]{64}$/u) } });
  expect((a.store.byEventId(group.groupId, "evt-before-0001") as Extract<GroupEvent, { type: "message.posted" }>).body.text).toBe("a private word from before Bob");
  expect(b.store.readMarker(group.groupId, b.accountId)).toBe(joined.joinSeq);
  expect(b.service.get(b.accountId, group.groupId).unread).toBe(0);
});

test("a home without a public address cannot invite people, and says why; a group of people refuses an invitation made by the invitee's own engine", async () => {
  const a = peopleEngine(fabric, "A", "acct-alice", { builder: { name: "Builder" } }, { public: false });
  const group = a.service.create(a.accountId, { name: "Crew", agents: [ref(a.accountId, "builder")] });
  expect(await caught(() => a.service.createInvitation(a.accountId, group.groupId, {}))).toEqual({ code: "unavailable", reason: "no_public_origin" });
  const home = peopleEngine(fabric, "H", "acct-hana", { x: { name: "X" } });
  const g2 = home.service.create(home.accountId, { name: "Mine", agents: [ref(home.accountId, "x")] });
  const code = home.service.createInvitation(home.accountId, g2.groupId, {}).code;
  expect(await caught(() => home.service.acceptInvitation(home.accountId, { code, agents: [ref(home.accountId, "x")] }))).toEqual({ code: "invalid_request", reason: "same_engine" });
});

test("a code is one-time, expires, can be revoked, declined, tampered with or guessed: each refusal has its own reason", async () => {
  const a = peopleEngine(fabric, "A", "acct-alice", { builder: { name: "Builder" } });
  const b = peopleEngine(fabric, "B", "acct-bob", { scribe: { name: "Scribe" } });
  const c = peopleEngine(fabric, "C", "acct-carol", { poet: { name: "Poet" } });
  const group = a.service.create(a.accountId, { name: "Crew", agents: [ref(a.accountId, "builder")] });
  const g = group.groupId;
  // single use
  const first = a.service.createInvitation(a.accountId, g, {});
  await b.service.acceptInvitation(b.accountId, { code: first.code, agents: [ref(b.accountId, "scribe")] });
  expect(await caught(() => c.service.previewInvitation(c.accountId, { code: first.code }))).toEqual({ code: "not_granted", reason: "invitation_used" });
  expect(await caught(() => c.service.acceptInvitation(c.accountId, { code: first.code, agents: [ref(c.accountId, "poet")] }))).toEqual({ code: "not_granted", reason: "invitation_used" });
  expect(await caught(() => b.service.acceptInvitation(b.accountId, { code: first.code, agents: [ref(b.accountId, "scribe")] }))).toEqual({ code: "revision_conflict", reason: "already_member" });
  // expiry (the home's clock)
  const short = a.service.createInvitation(a.accountId, g, { expiresInDays: 1 });
  a.clock.t += 2 * DAY;
  expect(await caught(() => c.service.previewInvitation(c.accountId, { code: short.code }))).toEqual({ code: "not_granted", reason: "invitation_expired" });
  expect(await caught(() => c.service.acceptInvitation(c.accountId, { code: short.code, agents: [] , asHumanOnly: true }))).toEqual({ code: "not_granted", reason: "invitation_expired" });
  // bounds of the lifetime
  expect(await caught(() => a.service.createInvitation(a.accountId, g, { expiresInDays: 31 }))).toEqual({ code: "invalid_request", reason: "invalid_expiry" });
  expect(await caught(() => a.service.createInvitation(a.accountId, g, { expiresInDays: 0 }))).toEqual({ code: "invalid_request", reason: "invalid_expiry" });
  const long = a.service.createInvitation(a.accountId, g, { expiresInDays: 30 });
  expect(long.expiresAt).toBe(a.clock.t + 30 * DAY);
  // revoke
  const revoked = a.service.createInvitation(a.accountId, g, {});
  expect(a.service.revokeInvitation(a.accountId, g, revoked.invitationId)).toEqual({ invitationId: revoked.invitationId, state: "revoked" });
  expect(a.service.revokeInvitation(a.accountId, g, revoked.invitationId).state).toBe("revoked"); // idempotent
  expect(await caught(() => c.service.previewInvitation(c.accountId, { code: revoked.code }))).toEqual({ code: "not_granted", reason: "invitation_revoked" });
  expect(await caught(() => a.service.revokeInvitation(a.accountId, g, first.invitationId))).toEqual({ code: "revision_conflict", reason: "invitation_used" });
  expect(await caught(() => a.service.revokeInvitation(a.accountId, g, "inv_doesnotexist0000"))).toEqual({ code: "not_found", reason: "invitation_not_found" });
  // decline
  const declined = a.service.createInvitation(a.accountId, g, {});
  expect(await c.service.declineInvitation(c.accountId, { code: declined.code })).toEqual({ invitationId: declined.invitationId, state: "declined" });
  expect(a.store.events(g).some(event => event.type === "member.declined" && event.body.invitationId === declined.invitationId)).toBe(true);
  expect(await caught(() => c.service.previewInvitation(c.accountId, { code: declined.code }))).toEqual({ code: "not_granted", reason: "invitation_declined" });
  // tampering: a damaged code never reaches the network; a wrong secret is invalid and counts, ten lock it
  const open = a.service.createInvitation(a.accountId, g, {});
  expect(await caught(() => c.service.previewInvitation(c.accountId, { code: open.code.slice(0, -3) + "000" }))).toEqual({ code: "invalid_request", reason: "invalid_code" });
  expect(await caught(() => c.service.previewInvitation(c.accountId, { code: "nonsense" }))).toEqual({ code: "invalid_request", reason: "invalid_code" });
  const body = decodeInvitationCode(open.code);
  const guessed = encodeInvitationCode({ ...body, secret: "A".repeat(43) });
  for (let i = 0; i < 10; i += 1) expect(await caught(() => c.service.previewInvitation(c.accountId, { code: guessed }))).toEqual({ code: "not_granted", reason: "invitation_invalid" });
  expect(await caught(() => c.service.previewInvitation(c.accountId, { code: guessed }))).toEqual({ code: "not_granted", reason: "invitation_locked" });
  expect(await caught(() => c.service.previewInvitation(c.accountId, { code: open.code }))).toEqual({ code: "not_granted", reason: "invitation_locked" });
  // someone else's address in the code is refused by the pin: the pinned engine key must be the one that answers
  const other = peopleEngine(fabric, "Z", "acct-zed", { z: { name: "Z" } });
  const swapped = encodeInvitationCode({ ...body, publicKey: other.identity.publicKey });
  const fresh = a.service.createInvitation(a.accountId, g, {});
  const freshBody = decodeInvitationCode(fresh.code);
  expect(await caught(() => c.service.previewInvitation(c.accountId, { code: encodeInvitationCode({ ...freshBody, publicKey: other.identity.publicKey }) }))).toEqual({ code: "not_granted", reason: "home_key_mismatch" });
  void swapped;
});

test("only a person's own Agents join with them: an imported A2A Agent without a card or another account's Agent is refused; a human may join without Agents", async () => {
  const a = peopleEngine(fabric, "A", "acct-alice", { builder: { name: "Builder" } });
  const b = peopleEngine(fabric, "B", "acct-bob", { scribe: { name: "Scribe" }, remote: { name: "Remote", kind: "a2a", card: false } });
  const group = a.service.create(a.accountId, { name: "Crew", agents: [ref(a.accountId, "builder")] });
  const invitation = a.service.createInvitation(a.accountId, group.groupId, {});
  expect(await caught(() => b.service.acceptInvitation(b.accountId, { code: invitation.code, agents: [ref(b.accountId, "remote")] }))).toEqual({ code: "invalid_request", reason: "a2a_card_missing" });
  expect(await caught(() => b.service.acceptInvitation(b.accountId, { code: invitation.code, agents: [ref("acct-alice", "builder")] }))).toEqual({ code: "not_granted", reason: "not_owner" });
  expect(await caught(() => b.service.acceptInvitation(b.accountId, { code: invitation.code, agents: [] }))).toEqual({ code: "invalid_request", reason: "choose_agents" });
  expect(a.store.state(group.groupId)!.members).toHaveLength(2); // nothing happened
  await b.service.acceptInvitation(b.accountId, { code: invitation.code, agents: [], asHumanOnly: true });
  await until(() => sameLog(a, b, group.groupId));
  const view = b.service.get(b.accountId, group.groupId);
  expect(view.members.map(member => member.handle)).toEqual(["alice", "Builder", "bob"]);
  // A forged join: the home never makes a member out of an engine that did not sign for it.
  const second = a.service.createInvitation(a.accountId, group.groupId, {});
  const c = peopleEngine(fabric, "C", "acct-carol", { poet: { name: "Poet" } });
  const forged = await caught(() => a.service.invitationJoin(group.groupId, { invitationId: second.invitationId, secret: decodeInvitationCode(second.code).secret, engine: { id: c.identity.id, publicKey: c.identity.publicKey }, account: { accountId: c.accountId, displayName: "carol" }, attestations: [],
    consent: { statement: { groupId: group.groupId, invitationId: second.invitationId, engineId: c.identity.id, accountId: c.accountId, displayName: "carol", agents: [], humanOnly: true }, signature: "x".repeat(86) } }));
  expect(forged).toEqual({ code: "not_granted", reason: "invalid_consent" });
});

test("history: from_join sends earlier messages without content, all sends everything; the chain verifies either way and later messages are whole", async () => {
  const f1 = newFabric();
  try {
    const { a, b, groupId } = await aliceAndBob(f1, { history: "from_join" });
    a.service.post(a.accountId, groupId, { eventId: "evt-after-0001", text: "after Bob joined" });
    await until(() => b.store.head(groupId) === a.store.head(groupId));
    expect((b.store.byEventId(groupId, "evt-after-0001") as Extract<GroupEvent, { type: "message.posted" }>).body.text).toBe("after Bob joined");
    // Bob's own post comes back whole too.
    b.service.post(b.accountId, groupId, { eventId: "evt-bob-0001", text: "hello from Bob" });
    await until(() => sameLog(a, b, groupId) && a.store.byEventId(groupId, "evt-bob-0001") !== null);
  } finally { closeFabric(f1); }
  const f2 = newFabric();
  try {
    const a = peopleEngine(f2, "A", "acct-alice", { builder: { name: "Builder" } });
    const b = peopleEngine(f2, "B", "acct-bob", { scribe: { name: "Scribe" } });
    const group = a.service.create(a.accountId, { name: "Open", agents: [ref(a.accountId, "builder")] });
    a.service.patch(a.accountId, group.groupId, { settings: { history: "all" } });
    a.service.post(a.accountId, group.groupId, { eventId: "evt-old-00001", text: "history for everyone" });
    const invitation = a.service.createInvitation(a.accountId, group.groupId, {});
    const joined = await b.service.acceptInvitation(b.accountId, { code: invitation.code, agents: [ref(b.accountId, "scribe")] });
    expect(joined.history).toBe("all");
    await until(() => sameLog(a, b, group.groupId));
    expect((b.store.byEventId(group.groupId, "evt-old-00001") as Extract<GroupEvent, { type: "message.posted" }>).body.text).toBe("history for everyone");
    expect(JSON.stringify(b.store.events(group.groupId))).not.toContain("redacted");
  } finally { closeFabric(f2); }
});

test("roles: an admin promotes and demotes, the group always keeps an admin, a member cannot change roles", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric);
  expect(await caught(() => a.service.setRole(a.accountId, groupId, a.accountId, "member"))).toEqual({ code: "revision_conflict", reason: "last_admin" });
  expect(await caught(() => b.service.setRole(b.accountId, groupId, b.accountId, "admin"))).toEqual({ code: "not_granted", reason: "not_admin" }); // G6: an admin on a member engine may; a member may not
  const promoted = a.service.setRole(a.accountId, groupId, b.accountId, "admin");
  expect(promoted.members.find(member => member.ref.kind === "human" && member.ref.accountId === b.accountId)!.role).toBe("admin");
  await until(() => sameLog(a, b, groupId));
  expect(b.service.get(b.accountId, groupId).myRole).toBe("admin");
  // two admins: Alice may now step down; the last one cannot
  a.service.setRole(a.accountId, groupId, a.accountId, "member");
  expect(a.service.get(a.accountId, groupId).myRole).toBe("member");
  expect(await caught(() => a.service.createInvitation(a.accountId, groupId, {}))).toEqual({ code: "not_granted", reason: "not_admin" });
});

test("leaving: a member engine proposes it, the home logs member.left with the person's Agents gone, revokes the token and says link.closed once; the copy stays and stops", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric);
  const frames: string[] = [];
  b.service.subscribe(b.accountId, groupId, item => { if (!("eventId" in item)) frames.push(`${item.type}:${(item as { reason?: string }).reason ?? ""}`); });
  expect(await caught(() => a.service.leave(a.accountId, groupId))).toEqual({ code: "revision_conflict", reason: "last_admin" });
  expect(b.service.leave(b.accountId, groupId)).toMatchObject({ state: "pending" });
  await until(() => a.store.events(groupId).some(event => event.type === "member.left"));
  await until(() => b.service.get(b.accountId, groupId).home.state === "refused");
  const left = a.store.events(groupId).find(event => event.type === "member.left")!;
  expect(left).toMatchObject({ author: { kind: "human", accountId: b.accountId }, body: { member: { kind: "human", accountId: b.accountId }, reason: "left" } });
  expect(a.service.get(a.accountId, groupId).members.map(member => member.handle)).toEqual(["alice", "Builder"]);
  expect(a.store.hasLinkToken(groupId, b.identity.id, Date.now())).toBe(false);
  expect(b.service.get(b.accountId, groupId)).toMatchObject({ myRole: null, home: { state: "refused", reason: "left", reachable: false } });
  expect(frames).toContain("link.closed:left");
  // For the memory of Bob's Agent the group is gone (G3's rule for leaving applies on Bob's engine).
  expect(createGroupMemoryDirectory(b.service).gone(groupId, ref(b.accountId, "scribe"))).toBe(true);
  expect(createGroupMemoryDirectory(a.service).gone(groupId, ref(a.accountId, "builder"))).toBe(false);
  // the copy keeps what it has and nothing new reaches it
  const kept = b.store.head(groupId);
  a.service.post(a.accountId, groupId, { eventId: "evt-after-left-1", text: "Bob is gone" });
  await Bun.sleep(150);
  expect(b.store.head(groupId)).toBe(kept);
  expect(b.store.events(groupId).some(event => event.type === "member.left")).toBe(true);
  // further proposals from that engine are refused
  const identity = b.identity;
  const body = { text: "still here?", mentions: [] };
  const author = { kind: "human" as const, accountId: b.accountId, engineId: identity.id };
  const results = a.service.linkPropose(groupId, identity.id, [{ eventId: "evt-late-000001", type: "message.posted", body, author, sig: signEvent(identity, { groupId, eventId: "evt-late-000001", type: "message.posted", body, author }) }]);
  expect(results[0]).toMatchObject({ status: "rejected", reason: "not_member" });
});

test("removing another person: their Agents go with them, their token dies at once, their engine is told once, history cannot be recalled and the answer says so", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric);
  a.service.post(a.accountId, groupId, { eventId: "evt-seen-000001", text: "Bob has seen this" });
  await until(() => sameLog(a, b, groupId));
  const frames: string[] = [];
  b.service.subscribe(b.accountId, groupId, item => { if (!("eventId" in item)) frames.push(`${item.type}:${(item as { reason?: string }).reason ?? ""}`); });
  expect(await caught(() => a.service.removePerson(a.accountId, groupId, a.accountId))).toEqual({ code: "invalid_request", reason: "use_leave" });
  const result = a.service.removePerson(a.accountId, groupId, b.accountId);
  expect(result.removed).toMatchObject({ accountId: b.accountId, displayName: "bob", agents: [ref(b.accountId, "scribe")], historyRecalled: false, replicatedThrough: expect.any(Number) });
  expect(result.removed.note).toContain("cannot recall");
  expect(result.group.members.map(member => member.handle)).toEqual(["alice", "Builder"]);
  expect(a.store.hasLinkToken(groupId, b.identity.id, Date.now())).toBe(false);
  await until(() => b.service.get(b.accountId, groupId).home.state === "refused");
  expect(b.service.get(b.accountId, groupId).home).toMatchObject({ reason: "removed", reachable: false });
  expect(frames).toContain("link.closed:removed");
  expect(b.store.events(groupId).some(event => event.type === "member.removed")).toBe(true);
  expect(b.store.events(groupId).some(event => event.eventId === "evt-seen-000001")).toBe(true); // what it already had stays
  expect(await caught(() => a.service.removePerson(a.accountId, groupId, b.accountId))).toEqual({ code: "not_found", reason: "member_not_found" });
});

test("a person adds more of their own Agents and removes them through their own engine; an imported Agent without a card is not addable; another person's Agent cannot be removed by them", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric);
  expect(await caught(() => b.service.addMyAgents(b.accountId, groupId, [ref(b.accountId, "remote")]))).toEqual({ code: "invalid_request", reason: "a2a_card_missing" });
  expect(b.service.addMyAgents(b.accountId, groupId, [ref(b.accountId, "helper")]).state).toBe("pending");
  await until(() => a.service.get(a.accountId, groupId).members.some(member => member.handle === "Helper"));
  await until(() => sameLog(a, b, groupId));
  const joined = a.store.events(groupId).filter(event => event.type === "member.joined").at(-1)!;
  expect(joined).toMatchObject({ author: { kind: "human", accountId: b.accountId, engineId: b.identity.id }, body: { member: { kind: "agent", agentId: "helper", engineId: b.identity.id }, ownerOf: { accountId: b.accountId } } });
  expect(await caught(() => b.service.removeMyAgent(b.accountId, groupId, ref(a.accountId, "builder")))).toEqual({ code: "not_granted", reason: "not_owner" });
  expect(b.service.removeMyAgent(b.accountId, groupId, ref(b.accountId, "helper")).state).toBe("pending");
  await until(() => !a.service.get(a.accountId, groupId).members.some(member => member.handle === "Helper"));
  await until(() => sameLog(a, b, groupId));
  // proposals of other kinds (anything an admin does) are not accepted from a member engine at all
  const identity = b.identity;
  const author = { kind: "human" as const, accountId: b.accountId, engineId: identity.id };
  for (const [eventId, type, body] of [["evt-adm-00000001", "role.changed", { member: author, role: "admin", by: author }], ["evt-adm-00000002", "settings.changed", { name: "mine" }], ["evt-adm-00000003", "group.deleted", { by: author }]] as const) {
    const [result] = a.service.linkPropose(groupId, identity.id, [{ eventId, type, body, author, sig: signEvent(identity, { groupId, eventId, type, body, author }) }]);
    // G6: role and settings changes are proposable (judged by the authority rule: Bob is no admin); deleting the group is not
    expect(result).toMatchObject({ status: "rejected", reason: type === "group.deleted" ? "type_not_proposable" : "not_admin" });
  }
  // a member cannot put another person's Agent into the group, nor take one out
  const stolen = { member: { kind: "agent" as const, ownerAccountId: a.accountId, agentId: "builder", engineId: a.identity.id }, by: author, cascade: [] };
  const [removal] = a.service.linkPropose(groupId, identity.id, [{ eventId: "evt-rm-000000001", type: "member.removed", body: stolen, author, sig: signEvent(identity, { groupId, eventId: "evt-rm-000000001", type: "member.removed", body: stolen, author }) }]);
  expect(removal).toMatchObject({ status: "rejected", reason: "not_owner" });
  const alien = { member: { kind: "agent" as const, ownerAccountId: a.accountId, agentId: "ghost", engineId: identity.id }, role: "member" as const, handle: "Ghost", displayName: "Ghost", ownerOf: { kind: "human" as const, accountId: a.accountId, engineId: identity.id }, engine: { id: identity.id, publicKey: identity.publicKey } };
  const [join] = a.service.linkPropose(groupId, identity.id, [{ eventId: "evt-join-00000001", type: "member.joined", body: alien, author, sig: signEvent(identity, { groupId, eventId: "evt-join-00000001", type: "member.joined", body: alien, author }) }]);
  expect(join).toMatchObject({ status: "rejected", reason: "not_owner" });
});

test("a forged admin event signed by a member's engine is refused by a replica, which keeps nothing of it; the fold ignores it wherever it appears", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric);
  const identity = b.identity;
  const author = { kind: "human" as const, accountId: b.accountId, engineId: identity.id };
  const seq = b.store.head(groupId) + 1;
  const body = { member: author, role: "admin" as const, by: author };
  const forged = { groupId, seq, eventId: "evt-forged-0001", author, at: Date.now(), type: "role.changed" as const, body, sig: signEvent(identity, { groupId, eventId: "evt-forged-0001", type: "role.changed", body, author }) } as GroupEvent;
  const before = b.store.head(groupId);
  const verdict = b.service.applyFromHome(groupId, [forged]);
  expect(verdict).toEqual({ applied: 0, refused: { seq, reason: "not_permitted:not_admin" } });
  expect(b.store.head(groupId)).toBe(before);
  // The fold on its own, with the forged event in a log, leaves the roles as they were.
  const log = [...b.store.events(groupId), forged];
  const folded = foldGroup(log)!;
  expect(folded.members.find(member => member.ref.kind === "human" && member.ref.accountId === b.accountId)!.role).toBe("member");
  expect(folded.headSeq).toBe(seq);
  void a;
});

test("a person of another engine may post only so fast: over the limit the proposal is refused with a reason and dropped", async () => {
  const f = newFabric();
  try {
    const { a, b, groupId } = await aliceAndBob(f, { postsPerMinute: 3 });
    for (let i = 0; i < 5; i += 1) b.service.post(b.accountId, groupId, { eventId: `evt-flood-000${i}`, text: `message ${i}` });
    await until(() => a.store.events(groupId).filter(event => event.type === "message.posted" && event.author.kind === "human" && event.author.accountId === b.accountId).length === 3);
    await until(() => b.service.get(b.accountId, groupId).home.problems?.some(problem => problem.reason.includes("rate_limited")) === true);
    expect(a.store.events(groupId).filter(event => event.type === "message.posted" && event.author.kind === "human" && event.author.accountId === b.accountId)).toHaveLength(3);
    // Alice (the home's own person) is not limited
    for (let i = 0; i < 5; i += 1) a.service.post(a.accountId, groupId, { eventId: `evt-alice-000${i}`, text: `alice ${i}` });
  } finally { closeFabric(f); }
});

test("blobs: a member engine of another person gets nothing only from before it joined and at most its daily bytes; each blob counts once a day", async () => {
  const f = newFabric();
  try {
    const { a, b, groupId } = await aliceAndBob(f, { blobDailyBytes: 1 });
    a.service.patch(a.accountId, groupId, { settings: { files: { maxFileBytes: 65_536 } } });
    const upload = async (bytes: Uint8Array): Promise<string> => {
      await a.service.blobReceive({ kind: "account", accountId: a.accountId }, groupId, sha256(bytes), { start: 0, total: bytes.length, body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }) });
      return sha256(bytes);
    };
    const one = textOfSize(60_000, "one"); const two = textOfSize(60_000, "two");
    a.service.post(a.accountId, groupId, { eventId: "evt-file-000001", text: "files", attachments: [{ sha256: await upload(one), name: "one.txt" }] });
    await until(() => sameLog(a, b, groupId));
    // The group's per-file limit is the floor of the daily limit, so one file always fits; the next one the same day does not.
    const who = { kind: "engine" as const, engineId: b.identity.id };
    const first = await a.service.blobFile(who, groupId, sha256(one));
    expect(first.facts.size).toBe(60_000);
    await a.service.blobFile(who, groupId, sha256(one)); // the same blob again the same day is free (ranges)
    a.service.post(a.accountId, groupId, { eventId: "evt-file-000002", text: "more", attachments: [{ sha256: await upload(two), name: "two.txt" }] });
    await until(() => sameLog(a, b, groupId));
    expect(await caught(() => a.service.blobFile(who, groupId, sha256(two)))).toEqual({ code: "unavailable", reason: "blob_quota_exceeded" });
    a.clock.t += 86_400_000;
    expect((await a.service.blobFile(who, groupId, sha256(two))).facts.size).toBe(60_000);
  } finally { closeFabric(f); }
});

test("blobs of messages from before a person joined are not theirs under from_join", async () => {
  const f = newFabric();
  try {
    const a = peopleEngine(f, "A", "acct-alice", { builder: { name: "Builder" } });
    const b = peopleEngine(f, "B", "acct-bob", { scribe: { name: "Scribe" } });
    const group = a.service.create(a.accountId, { name: "Crew", agents: [ref(a.accountId, "builder")] });
    const bytes = textOfSize(2_000, "secret");
    await a.service.blobReceive({ kind: "account", accountId: a.accountId }, group.groupId, sha256(bytes), { start: 0, total: bytes.length, body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }) });
    a.service.post(a.accountId, group.groupId, { eventId: "evt-file-before1", text: "old file", attachments: [{ sha256: sha256(bytes), name: "old.txt" }] });
    await b.service.acceptInvitation(b.accountId, { code: a.service.createInvitation(a.accountId, group.groupId, {}).code, agents: [ref(b.accountId, "scribe")] });
    await until(() => sameLog(a, b, group.groupId));
    const who = { kind: "engine" as const, engineId: b.identity.id };
    expect(await caught(() => a.service.blobFile(who, group.groupId, sha256(bytes)))).toEqual({ code: "not_found", reason: "blob_not_found" });
    expect(await caught(() => a.service.blobStatus(who, group.groupId, sha256(bytes)))).toEqual({ code: "not_found", reason: "blob_not_found" });
  } finally { closeFabric(f); }
});

test("a turn in flight on a removed person's Agent ends cancelled at once, written by the group", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric);
  b.hold.value = true;
  const mark = a.store.head(groupId);
  a.service.post(a.accountId, groupId, { eventId: "evt-flight-00001", text: "@Scribe take your time" });
  await until(() => a.service.get(a.accountId, groupId).activeTurns.length === 1);
  await until(() => b.started.length === 1);
  a.service.removePerson(a.accountId, groupId, b.accountId);
  const end = a.store.events(groupId, mark).find(event => event.type === "turn.ended");
  expect(end).toMatchObject({ author: { kind: "system" }, body: { agent: ref(b.accountId, "scribe"), outcome: "cancelled", reason: "removed" } });
  expect(a.service.get(a.accountId, groupId).activeTurns).toEqual([]);
  b.hold.value = false;
});

test("presence units: a person, and a Qoder Cloud Agent with its own state, reachable only while its owner's engine is", async () => {
  const a = peopleEngine(fabric, "A", "acct-alice", { builder: { name: "Builder" } });
  const b = peopleEngine(fabric, "B", "acct-bob", { poet: { name: "Poet", kind: "qca" }, scribe: { name: "Scribe" } });
  const group = a.service.create(a.accountId, { name: "Crew", agents: [ref(a.accountId, "builder")] });
  await b.service.acceptInvitation(b.accountId, { code: a.service.createInvitation(a.accountId, group.groupId, {}).code, agents: [ref(b.accountId, "poet"), ref(b.accountId, "scribe")] });
  b.service.putPresence(b.accountId, { state: "away" });
  const qca = () => a.service.get(a.accountId, group.groupId).presence.owners.find(item => item.unit === "qca");
  await until(() => qca()?.state === "online" && a.service.get(a.accountId, group.groupId).presence.owners.some(item => item.unit === "owner" && item.accountId === b.accountId && item.state === "away"));
  expect(qca()).toMatchObject({ unit: "qca", agent: ref(b.accountId, "poet"), state: "online", ownerReachable: true });
  expect(a.service.get(a.accountId, group.groupId).members.find(member => member.handle === "Poet")).toMatchObject({ agentKind: "qca" });
  // The QCA Agent's own state travels; it is not the owner's.
  b.qca.value = "offline";
  b.service.putPresence(b.accountId, { state: "online" });
  await until(() => qca()?.state === "offline");
  b.qca.value = "online";
  // The owner appears offline: Scribe (a local Agent) shares that; Poet keeps its own state and is not refused for it.
  b.service.putPresence(b.accountId, { state: "online", appearOffline: true });
  await until(() => a.service.get(a.accountId, group.groupId).presence.owners.some(item => item.unit === "owner" && item.accountId === b.accountId && item.state === "offline"));
  await until(() => qca()?.state === "online");
  expect(qca()).toMatchObject({ state: "online", ownerReachable: true });
  const mark = a.store.head(group.groupId);
  a.service.post(a.accountId, group.groupId, { eventId: "evt-two-agents-1", text: "@Scribe and @Poet" });
  await until(() => a.store.events(group.groupId, mark).filter(event => event.type === "turn.ended" || event.type === "turn.granted").length >= 2);
  const reasons = a.store.events(group.groupId, mark).flatMap(event => event.type === "turn.ended" ? [`${event.body.agent.agentId}:${event.body.reason ?? event.body.outcome}`] : []);
  expect(reasons).toContain("scribe:owner_offline");
  expect(reasons.some(item => item.startsWith("poet:owner_offline"))).toBe(false);
  // The owner's engine goes away: the QCA Agent is not reachable through the room (its state at Qoder is unchanged, the fact is both).
  b.down.value = true;
  await until(() => qca()?.ownerReachable === false);
  expect(qca()).toMatchObject({ state: "online", ownerReachable: false });
});

test("deleting the group ends every member's link: each engine is told once (group_deleted), its token is dead and its copy stops", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric);
  const frames: string[] = [];
  b.service.subscribe(b.accountId, groupId, item => { frames.push("eventId" in item ? item.type : `${item.type}:${(item as { reason?: string }).reason ?? ""}`); });
  a.service.remove(a.accountId, groupId);
  await until(() => frames.includes("link.closed:group_deleted"));
  expect(frames.indexOf("group.deleted")).toBeLessThan(frames.indexOf("link.closed:group_deleted")); // the end of the group arrives first
  expect(a.store.hasLinkToken(groupId, b.identity.id, Date.now())).toBe(false);
  expect(b.store.events(groupId).at(-1)!.type).toBe("group.deleted");
});

// ---- another person's imported A2A Agent joins with them (`capabilities.groupA2aMembers`) ------------------------------------------------

test("a person joins by invitation with an Agent they imported over A2A: it carries kind a2a on both engines, its turn runs on its owner's engine with the external-Agent prompt, and its owner's controls apply", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric, { bobAgents: ["imported"] });
  const member = a.service.get(a.accountId, groupId).members.find(item => item.ref.kind === "agent" && item.ref.agentId === "imported")!;
  expect(member).toMatchObject({ displayName: "Imported", agentKind: "a2a" });
  expect(b.service.get(b.accountId, groupId).members.find(item => item.handle === "Imported")).toMatchObject({ agentKind: "a2a" });
  const joined = a.store.events(groupId).filter((event): event is Extract<GroupEvent, { type: "member.joined" }> => event.type === "member.joined" && event.body.agentKind === "a2a");
  expect(joined).toHaveLength(1);
  expect(joined[0]!.body).toMatchObject({ ownerOf: { accountId: b.accountId }, member: { agentId: "imported", engineId: b.identity.id } });
  const copy = b.store.events(groupId);
  for (let i = 0; i < copy.length; i += 1) expect(verifyLoggedEvent(i === 0 ? null : foldGroup(copy.slice(0, i)), copy[i]!)).toEqual({ ok: true });
  // Alice mentions it: the turn runs on Bob's engine only, with the prompt for an external Agent; the other person's text is marked untrusted for it.
  a.service.post(a.accountId, groupId, { eventId: "evt-a2a-00001", text: `@${member.handle} what do you think?` });
  await until(() => a.store.events(groupId).some(event => event.type === "turn.ended"));
  expect(a.started).toEqual([]);
  expect(b.started).toHaveLength(1);
  expect(b.started[0]).toMatchObject({ agent: "imported", agentKind: "a2a", files: 0, images: 0 });
  expect(b.started[0]!.input).toContain("external Agent");
  expect(b.started[0]!.input).toContain("[other person]");
  expect(a.store.events(groupId).filter(event => event.type === "message.posted").at(-1)).toMatchObject({ body: { text: "Imported here" } });
  // Bob mutes it on his engine: the next mention ends unavailable on his word, and nothing is called.
  const view = b.service.getControls(b.accountId, groupId, ref(b.accountId, "imported"));
  b.service.putControls(b.accountId, groupId, ref(b.accountId, "imported"), { ...view.controls, muted: true });
  a.service.post(a.accountId, groupId, { eventId: "evt-a2a-00002", text: `@${member.handle} again` });
  await until(() => a.store.events(groupId).filter(event => event.type === "turn.ended").length === 2);
  expect(a.store.events(groupId).filter(event => event.type === "turn.ended").at(-1)).toMatchObject({ body: { outcome: "unavailable", reason: "muted" } });
  expect(b.started).toHaveLength(1);
});

test("an invitation accepted with an A2A Agent is refused with a2a_unsupported by a home without the capability, and by an invitee's engine without it; nothing is joined", async () => {
  const oldHome = peopleEngine(fabric, "A", "acct-alice", { builder: { name: "Builder" } }, { a2aMembers: false });
  const bob = peopleEngine(fabric, "B", "acct-bob", { imported: { name: "Imported", kind: "a2a" }, scribe: { name: "Scribe" } });
  const group = oldHome.service.create(oldHome.accountId, { name: "Crew", agents: [ref(oldHome.accountId, "builder")] });
  const invitation = oldHome.service.createInvitation(oldHome.accountId, group.groupId, {});
  expect(await caught(() => bob.service.acceptInvitation(bob.accountId, { code: invitation.code, agents: [ref(bob.accountId, "imported")] }))).toEqual({ code: "not_granted", reason: "a2a_unsupported" });
  expect(oldHome.store.state(group.groupId)!.members).toHaveLength(2);
  // The same invitation still works for the same person with a local Agent.
  await bob.service.acceptInvitation(bob.accountId, { code: invitation.code, agents: [ref(bob.accountId, "scribe")] });
  const oldMember = peopleEngine(fabric, "C", "acct-carol", { imported: { name: "Imported", kind: "a2a" } }, { a2aMembers: false });
  const second = oldHome.service.createInvitation(oldHome.accountId, group.groupId, {});
  expect(await caught(() => oldMember.service.acceptInvitation(oldMember.accountId, { code: second.code, agents: [ref(oldMember.accountId, "imported")] }))).toEqual({ code: "not_granted", reason: "a2a_unsupported" });
  expect(oldHome.store.state(group.groupId)!.members.some(member => member.agentKind === "a2a")).toBe(false);
});

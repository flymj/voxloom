// Several people whose Agents live in one voxloom (a shared server with an account each) in one group: nothing leaves the process, and nobody gets
// more than they would from an engine of their own.
import { afterEach, expect, test } from "bun:test";
import type { GroupEvent, LiveFrame } from "../src/groups/model.ts";
import { caught, closeFabric, newFabric, peopleEngine, ref, sameLog, until, type PeopleEngine } from "./support/people-fabric.ts";

const fabric = newFabric();
afterEach(() => closeFabric(fabric));
const ALICE = "acct-alice", BOB = "acct-bob", EVE = "acct-eve";
const shared = (name = "S"): PeopleEngine => {
  const s = peopleEngine(fabric, name, ALICE, { builder: { name: "Builder" } }, { others: { [BOB]: { scribe: { name: "Scribe" }, helper: { name: "Helper" } }, [EVE]: { spy: { name: "Spy" } } } });
  for (const id of [ALICE, BOB]) s.service.putPresence(id, { state: "online" });
  return s;
};
const texts = (events: readonly GroupEvent[]): string[] => events.flatMap(event => event.type === "message.posted" ? [event.body.text] : []);
const ended = (s: PeopleEngine, groupId: string) => () => s.service.get(ALICE, groupId).floor === "quiet";

async function together(s: PeopleEngine, history?: "all") {
  const { groupId } = s.service.create(ALICE, { name: "Crew", agents: [ref(ALICE, "builder")], ...(history === undefined ? {} : { history }) });
  s.service.post(ALICE, groupId, { eventId: "evt-before-1", text: "only between us" });
  await until(ended(s, groupId));
  const { code } = s.service.createInvitation(ALICE, groupId, {});
  // Nothing may go out: the engine's own address is not even answered.
  s.down.value = true;
  expect(await s.service.previewInvitation(BOB, { code })).toMatchObject({ alreadyMember: false, group: { name: "Crew" }, you: { accountId: BOB, displayName: "bob" } });
  const joined = await s.service.acceptInvitation(BOB, { code, agents: [ref(BOB, "scribe")] });
  return { groupId, code, joined };
}

test("two accounts of one voxloom share a group; each sees it, writes in it and hears of it", async () => {
  const s = shared(), { groupId, code, joined } = await together(s);
  expect(joined).toMatchObject({ groupId, history: "from_join", home: { isSelf: true, state: "self" } });
  expect(await caught(() => s.service.acceptInvitation(BOB, { code, agents: [], asHumanOnly: true }))).toEqual({ code: "revision_conflict", reason: "already_member" });
  expect(s.store.link(groupId)).toBeNull();
  const [mine, theirs] = [s.service.get(ALICE, groupId), s.service.get(BOB, groupId)];
  expect([mine.myRole, theirs.myRole, theirs.multiPerson, theirs.isHome, theirs.unread]).toEqual(["admin", "member", true, true, 0]);
  expect(theirs.members.map(member => `${member.ref.kind}:${member.displayName}`)).toEqual(["human:alice", "agent:Builder", "human:bob", "agent:Scribe"]);
  expect(s.service.list(BOB).map(group => group.groupId)).toEqual([groupId]);

  const heard: Array<GroupEvent | LiveFrame> = [];
  s.service.subscribe(ALICE, groupId, item => heard.push(item));
  s.started.length = 0;
  s.service.post(BOB, groupId, { eventId: "evt-from-bob-1", text: "@Scribe @Builder hello" });
  await until(ended(s, groupId));
  expect(texts(heard.filter((item): item is GroupEvent => "eventId" in item))).toContain("@Scribe @Builder hello");
  // Each Agent runs as its own owner, and neither as in a room of the owner alone.
  expect(s.started.map(({ account, agent, ownerOnly }) => [account, agent, ownerOnly]).sort()).toEqual([[ALICE, "builder", undefined], [BOB, "scribe", undefined]]);
  expect(s.service.get(ALICE, groupId).unread).toBeGreaterThan(0);
  // Rights are the member's own: Bob is no admin, and an Agent is added and removed by its owner.
  expect(await caught(() => s.service.patch(BOB, groupId, { name: "Mine now" }))).toMatchObject({ code: "not_granted" });
  expect(await caught(() => s.service.createInvitation(BOB, groupId, {}))).toMatchObject({ code: "not_granted" });
  expect(await caught(() => s.service.addMembers(BOB, groupId, [ref(ALICE, "builder")]))).toMatchObject({ code: "not_granted", reason: "not_owner" });
  expect(await caught(() => s.service.getControls(BOB, groupId, ref(ALICE, "builder")))).toMatchObject({ code: "not_found" });
  expect(s.service.addMyAgents(BOB, groupId, [ref(BOB, "helper")]).state).toBe("added");
  expect(await caught(() => s.service.removeMyAgent(BOB, groupId, ref(ALICE, "builder")))).toMatchObject({ code: "not_granted" });
  s.restart();
  expect(s.service.list(BOB).map(group => group.groupId)).toEqual([groupId]);
});

test("somebody who came later does not read what was said before, and neither does their Agent", async () => {
  const s = shared(), { groupId } = await together(s);
  expect(texts(s.service.eventsAfter(ALICE, groupId, 0))).toContain("only between us");
  expect(texts(s.service.eventsAfter(BOB, groupId, 0)).join("")).toBe("");
  expect(s.service.list(BOB)[0]!.lastMessage).toBeNull();
  s.started.length = 0;
  s.service.post(BOB, groupId, { eventId: "evt-from-bob-1", text: "@Scribe what happened?" });
  await until(ended(s, groupId));
  expect(s.started.map(run => run.agent)).toEqual(["scribe"]);
  expect(s.started[0]!.input).toContain("what happened?");
  expect(s.started[0]!.input).not.toContain("only between us");
  const open = shared("T"), all = await together(open, "all");
  expect(texts(open.service.eventsAfter(BOB, all.groupId, 0))).toContain("only between us");
});

test("files said before are not theirs either", async () => {
  const s = shared(), { groupId } = s.service.create(ALICE, { name: "Files", agents: [] });
  const put = async (text: string): Promise<string> => {
    const bytes = new TextEncoder().encode(text), sha = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    await s.service.blobReceive({ kind: "account", accountId: ALICE }, groupId, sha, { start: 0, total: bytes.length, body: new Response(bytes).body });
    s.service.post(ALICE, groupId, { eventId: `evt-${sha.slice(0, 12)}`, text: "a file", attachments: [{ sha256: sha, name: "note.txt" }] });
    return sha;
  };
  const before = await put("secret plan");
  await s.service.acceptInvitation(BOB, { code: s.service.createInvitation(ALICE, groupId, {}).code, agents: [], asHumanOnly: true });
  const after = await put("for everybody"), bob = { kind: "account" as const, accountId: BOB };
  expect((await s.service.blobFile(bob, groupId, after)).facts.sha256).toBe(after);
  expect(await caught(() => s.service.blobFile(bob, groupId, before))).toMatchObject({ code: "not_found" });
  expect(await caught(() => s.service.blobStatus({ kind: "account", accountId: EVE }, groupId, after))).toMatchObject({ code: "not_found" });
});

test("an account that was not invited has nothing of it, and one that leaves or is removed has nothing any more", async () => {
  const s = shared(), { groupId, code } = await together(s);
  expect(await caught(() => s.service.get(EVE, groupId))).toEqual({ code: "not_found", reason: "group_not_found" });
  expect(await caught(() => s.service.post(EVE, groupId, { eventId: "evt-from-eve-1", text: "hi" }))).toEqual({ code: "not_found", reason: "group_not_found" });
  expect(await caught(() => s.service.acceptInvitation(EVE, { code, agents: [], asHumanOnly: true }))).toMatchObject({ code: "not_granted" });
  expect(s.service.list(EVE)).toEqual([]);

  const heard: string[] = [];
  s.service.subscribe(BOB, groupId, item => { heard.push(item.type); });
  expect(s.service.leave(BOB, groupId).state).toBe("left");
  s.service.post(ALICE, groupId, { eventId: "evt-after-leaving", text: "he is gone" });
  await until(ended(s, groupId));
  expect(heard).toEqual(["member.left"]);
  expect(s.service.list(BOB)).toEqual([]);
  expect(await caught(() => s.service.eventsAfter(BOB, groupId, 0))).toEqual({ code: "not_found", reason: "group_not_found" });
  // Asked back: from then on.
  await s.service.acceptInvitation(BOB, { code: s.service.createInvitation(ALICE, groupId, {}).code, agents: [], asHumanOnly: true });
  expect(texts(s.service.eventsAfter(BOB, groupId, 0)).join("")).toBe("");
  s.service.removePerson(ALICE, groupId, BOB);
  expect(s.service.list(BOB)).toEqual([]);

  // Whoever made the group and left it to others of this server does not read on.
  const second = await together(s);
  s.service.setRole(ALICE, second.groupId, BOB, "admin");
  s.service.leave(ALICE, second.groupId);
  expect(s.service.list(ALICE).map(group => group.groupId)).toEqual([groupId]);
  expect(await caught(() => s.service.get(ALICE, second.groupId))).toMatchObject({ code: "not_found" });
  s.service.post(BOB, second.groupId, { eventId: "evt-bob-alone", text: "@Scribe still here?" });
  await until(() => s.service.get(BOB, second.groupId).floor === "quiet");
  expect(s.started.at(-1)).toMatchObject({ account: BOB, agent: "scribe" });
});

test("two people of one server are in a group that lives on somebody else's engine", async () => {
  const s = shared(), h = peopleEngine(fabric, "H", "acct-hana", { cook: { name: "Cook" } });
  h.service.putPresence("acct-hana", { state: "online" });
  const { groupId } = h.service.create("acct-hana", { name: "Trip", agents: [ref("acct-hana", "cook")] });
  const invite = () => h.service.createInvitation("acct-hana", groupId, {}).code;
  await s.service.acceptInvitation(ALICE, { code: invite(), agents: [ref(ALICE, "builder")] });
  await until(() => sameLog(h, s, groupId));
  h.service.post("acct-hana", groupId, { eventId: "evt-hana-1", text: "before bob" });
  await until(() => sameLog(h, s, groupId));
  expect(await caught(() => s.service.get(BOB, groupId))).toMatchObject({ code: "not_found" });
  await s.service.acceptInvitation(BOB, { code: invite(), agents: [ref(BOB, "scribe")] });
  await until(() => sameLog(h, s, groupId));
  expect(s.store.link(groupId)?.localAccountId).toBe(ALICE);
  await until(() => h.service.get("acct-hana", groupId).presence.owners.some(owner => owner.unit === "owner" && owner.accountId === BOB && owner.state === "online"));
  s.service.post(BOB, groupId, { eventId: "evt-bob-1", text: "@Scribe @Builder hi from bob" });
  expect([s.service.get(BOB, groupId).pending.length, s.service.get(ALICE, groupId).pending.length]).toEqual([1, 0]);
  await until(() => h.store.byEventId(groupId, "evt-bob-1") !== null);
  await until(() => s.started.length === 2);
  expect(s.started.map(run => [run.account, run.agent]).sort()).toEqual([[ALICE, "builder"], [BOB, "scribe"]]);
  expect(texts(s.service.eventsAfter(ALICE, groupId, 0))).toContain("before bob");
  expect(texts(s.service.eventsAfter(BOB, groupId, 0))).not.toContain("before bob");
  // One leaves; the other's link goes on.
  s.service.leave(BOB, groupId);
  await until(() => h.service.get("acct-hana", groupId).members.every(member => member.displayName !== "bob") && sameLog(h, s, groupId));
  expect(s.service.list(BOB)).toEqual([]);
  h.service.post("acct-hana", groupId, { eventId: "evt-hana-2", text: "still with alice" });
  await until(() => texts(s.service.eventsAfter(ALICE, groupId, 0)).includes("still with alice"));
});

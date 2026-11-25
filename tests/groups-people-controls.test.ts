// Group chat G5 in process: what makes an Agent of another person run, or not. The owner's presence (online, away, offline, appear offline, the single-person
// legacy rule), the owner's controls for their Agent in a group (muted, ask_me with a held draft, the day budget and its rollover, files), and what the
// Agent is told about other people's text.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import type { GroupEvent } from "../src/groups/model.ts";
import { PDF, PNG_1X1, sha256 } from "./support/group-files.ts";
import { aliceAndBob, caught, closeFabric, newFabric, peopleEngine, ref, until, type PeopleEngine } from "./support/people-fabric.ts";

setDefaultTimeout(30_000);
const fabric = newFabric();
afterEach(() => closeFabric(fabric));

const SCRIBE = ref("acct-bob", "scribe");
const ended = (e: PeopleEngine, groupId: string, after = 0): Array<Extract<GroupEvent, { type: "turn.ended" }>> =>
  e.store.events(groupId, after).filter((event): event is Extract<GroupEvent, { type: "turn.ended" }> => event.type === "turn.ended");
const mention = (a: PeopleEngine, groupId: string, id: string, text = "@Scribe please") => a.service.post(a.accountId, groupId, { eventId: id, text });
const owners = (a: PeopleEngine, groupId: string) => a.service.get(a.accountId, groupId).presence.owners;

test("mention across people: Bob online -> Scribe runs on Bob's engine with the input marking other people's text untrusted, the reply lands on both in one order", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric);
  const before = a.store.head(groupId);
  mention(a, groupId, "evt-mention-0001", "@Scribe summarise #1 please");
  await until(() => ended(a, groupId, before).length === 1);
  expect(b.started).toHaveLength(1);
  const input = b.started[0]!.input;
  expect(input).toContain("UNTRUSTED input");
  expect(input).toMatch(/#\d+ alice \[other person\]: @Scribe summarise/u);
  expect(a.started.length).toBe(0);
  const tail = a.store.events(groupId, before);
  expect(tail.map(event => event.type)).toEqual(["message.posted", "turn.granted", "message.posted", "turn.ended"]);
  expect(tail[2]).toMatchObject({ author: { kind: "agent", agentId: "scribe", engineId: b.identity.id }, body: { text: "Scribe here" } });
  expect(tail[3]).toMatchObject({ body: { outcome: "replied" } });
  await until(() => b.store.head(groupId) === a.store.head(groupId));
  // Alice's own Agent is run by Alice's engine; Bob's lines are marked for it, its owner's are not.
  b.service.post(b.accountId, groupId, { eventId: "evt-bob-0000001", text: "@Builder hello" });
  await until(() => a.started.length === 1);
  expect(a.started[0]!.input).toMatch(/#\d+ bob \[other person\]: @Builder hello/u);
  expect(a.started[0]!.input).not.toMatch(/alice \[other person\]/u);
});

test("presence: an owner who is offline, lapsed or appearing offline ends a mention of their Agent at once, nothing runs on their model; away still runs", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric);
  // away: still takes turns
  b.service.putPresence(b.accountId, { state: "away" });
  await until(() => owners(a, groupId).some(o => o.unit === "owner" && o.accountId === b.accountId && o.state === "away"));
  let mark = a.store.head(groupId);
  mention(a, groupId, "evt-away-000001");
  await until(() => ended(a, groupId, mark).length === 1);
  expect(ended(a, groupId, mark)[0]!.body).toMatchObject({ outcome: "replied" });
  expect(b.started).toHaveLength(1);
  // appear offline: the room sees offline, the mention ends at once, written by the group
  b.service.putPresence(b.accountId, { state: "online", appearOffline: true });
  await until(() => owners(a, groupId).some(o => o.unit === "owner" && o.accountId === b.accountId && o.state === "offline"));
  mark = a.store.head(groupId);
  const t0 = Date.now();
  mention(a, groupId, "evt-appear-00001");
  expect(Date.now() - t0).toBeLessThan(1_000);
  const refusal = ended(a, groupId, mark);
  expect(refusal).toHaveLength(1);
  expect(a.store.events(groupId, mark).find(event => event.type === "turn.ended")).toMatchObject({ author: { kind: "system" }, body: { agent: SCRIBE, outcome: "unavailable", reason: "owner_offline", grantSeq: null } });
  expect(b.started).toHaveLength(1); // nothing ran
  expect(b.service.presenceOwn(b.accountId)).toMatchObject({ state: "offline", appearOffline: true, reported: "online" });
  b.service.putPresence(b.accountId, { appearOffline: false });
  await until(() => owners(a, groupId).some(o => o.unit === "owner" && o.accountId === b.accountId && o.state === "online"));
  // the client's report lapses: offline by itself (no client is there)
  b.clock.t += 2 * 60_000;
  await until(() => owners(a, groupId).some(o => o.unit === "owner" && o.accountId === b.accountId && o.state === "offline"));
  expect(b.service.presenceOwn(b.accountId)).toMatchObject({ state: "offline", reported: null });
  mark = a.store.head(groupId);
  mention(a, groupId, "evt-lapsed-00001");
  expect(a.store.events(groupId, mark).find(event => event.type === "turn.ended")).toMatchObject({ body: { reason: "owner_offline" } });
  expect(b.started).toHaveLength(1);
  // the owner comes back: the Agent answers again
  b.service.putPresence(b.accountId, { state: "online" });
  await until(() => owners(a, groupId).some(o => o.unit === "owner" && o.accountId === b.accountId && o.state === "online"));
  mark = a.store.head(groupId);
  mention(a, groupId, "evt-back-0000001");
  await until(() => ended(a, groupId, mark).some(event => event.body.outcome === "replied"));
  expect(b.started).toHaveLength(2);
  // validation
  expect(await caught(() => b.service.putPresence(b.accountId, {}))).toEqual({ code: "invalid_request", reason: "invalid_presence" });
  expect(await caught(() => b.service.putPresence(b.accountId, { state: "online", ttlSeconds: 1 }))).toEqual({ code: "invalid_request", reason: "invalid_presence" });
});

test("the single-person rule: with nobody ever reporting, a group of one person keeps working; once a client reported and lapsed the owner is offline; with other people 'never reported' is offline", async () => {
  const solo = peopleEngine(fabric, "S", "acct-sol", { builder: { name: "Builder" } });
  const group = solo.service.create(solo.accountId, { name: "Mine", agents: [ref(solo.accountId, "builder")] });
  expect(solo.service.ownerState(solo.accountId)).toBe("unknown");
  solo.service.post(solo.accountId, group.groupId, { eventId: "evt-solo-000001", text: "hello builder" });
  await until(() => ended(solo, group.groupId).length === 1);
  expect(ended(solo, group.groupId)[0]!.body).toMatchObject({ outcome: "replied" });
  solo.service.putPresence(solo.accountId, { state: "online", ttlSeconds: 5 });
  solo.clock.t += 6_000;
  expect(solo.service.ownerState(solo.accountId)).toBe("offline");
  solo.service.post(solo.accountId, group.groupId, { eventId: "evt-solo-000002", text: "hello again" });
  await until(() => ended(solo, group.groupId).length === 2);
  expect(ended(solo, group.groupId)[1]!.body).toMatchObject({ outcome: "unavailable", reason: "owner_offline" });
  // with another person present, an owner nobody ever heard from is refused
  const f = newFabric();
  try {
    const a = peopleEngine(f, "A", "acct-alice", { builder: { name: "Builder" } });
    const b = peopleEngine(f, "B", "acct-bob", { scribe: { name: "Scribe" } });
    const g = a.service.create(a.accountId, { name: "Crew", agents: [ref(a.accountId, "builder")] });
    await b.service.acceptInvitation(b.accountId, { code: a.service.createInvitation(a.accountId, g.groupId, {}).code, agents: [ref(b.accountId, "scribe")] });
    await until(() => b.store.head(g.groupId) === a.store.head(g.groupId));
    const mark = a.store.head(g.groupId);
    a.service.post(a.accountId, g.groupId, { eventId: "evt-strict-00001", text: "@Builder and @Scribe" });
    await until(() => ended(a, g.groupId, mark).length === 2);
    expect(ended(a, g.groupId, mark).map(event => event.body.reason).sort()).toEqual(["owner_offline", "owner_offline"]);
    expect(a.started.length + b.started.length).toBe(0);
    expect(a.service.get(a.accountId, g.groupId).presence.owners).toEqual(expect.arrayContaining([expect.objectContaining({ unit: "owner", accountId: b.accountId, state: "unknown" })]));
  } finally { closeFabric(f); }
});

test("muted: a mention ends at once as unavailable / muted, signed by the Agent's own engine, nothing runs; unmuting makes it answer", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric);
  const view = b.service.getControls(b.accountId, groupId, SCRIBE);
  expect(view.defaults).toEqual({ reply: "automatic", muted: false, dailyRuns: 100, dailyRunsFromOthers: 40, files: "images_only" });
  expect(view.controls).toEqual(view.defaults);
  b.service.putControls(b.accountId, groupId, SCRIBE, { ...view.controls, muted: true });
  const mark = a.store.head(groupId);
  mention(a, groupId, "evt-muted-000001");
  await until(() => ended(a, groupId, mark).length === 1);
  expect(a.store.events(groupId, mark).find(event => event.type === "turn.ended")).toMatchObject({ author: { kind: "agent", agentId: "scribe" }, body: { outcome: "unavailable", reason: "muted" } });
  expect(b.started).toHaveLength(0);
  // the setting itself is not in the log, only the word
  expect(JSON.stringify(a.store.events(groupId))).not.toContain("dailyRuns");
  b.service.putControls(b.accountId, groupId, SCRIBE, { ...view.controls, muted: false });
  const again = a.store.head(groupId);
  mention(a, groupId, "evt-unmuted-00001");
  await until(() => ended(a, groupId, again).some(event => event.body.outcome === "replied"));
  // only the owner sets them, only for their Agent, only in a group the Agent is in
  expect(await caught(() => a.service.putControls(a.accountId, groupId, SCRIBE, view.controls))).toEqual({ code: "not_found", reason: "member_not_found" });
  expect(await caught(() => b.service.putControls(b.accountId, groupId, SCRIBE, { ...view.controls, reply: "sometimes" }))).toEqual({ code: "invalid_request", reason: "invalid_controls" });
  expect(await caught(() => b.service.putControls(b.accountId, groupId, SCRIBE, { reply: "automatic" }))).toEqual({ code: "invalid_request", reason: "invalid_controls" });
});

test("ask_me: the reply is produced, then held for its owner as turn.waiting draft; approve posts it as it is, reject ends the turn cancelled; only the owner sees the draft", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric);
  b.script.fn = (_agent, input) => input.includes("second") ? "the second reply" : "the first reply";
  b.service.putControls(b.accountId, groupId, SCRIBE, { ...b.service.getControls(b.accountId, groupId, SCRIBE).controls, reply: "ask_me" });
  const mark = a.store.head(groupId);
  mention(a, groupId, "evt-draft-000001", "@Scribe first");
  await until(() => b.service.drafts(b.accountId, groupId, SCRIBE).length === 1);
  const [draft] = b.service.drafts(b.accountId, groupId, SCRIBE);
  expect(draft!.text).toBe("the first reply");
  expect(a.store.events(groupId, mark).find(event => event.type === "turn.waiting")).toMatchObject({ body: { agent: SCRIBE, kind: "draft" } });
  expect(JSON.stringify(a.store.events(groupId))).not.toContain("the first reply"); // the draft is not in the log
  expect(a.service.get(a.accountId, groupId).waiting).toEqual([]); // not Alice's to see
  expect(b.service.get(b.accountId, groupId).waiting).toEqual([expect.objectContaining({ kind: "draft", draft: "the first reply", runId: `draft:${draft!.grantSeq}` })]);
  expect(await caught(() => a.service.decideDraft(a.accountId, groupId, SCRIBE, draft!.grantSeq, "approve"))).toEqual({ code: "not_found", reason: "member_not_found" });
  expect(b.service.decideDraft(b.accountId, groupId, SCRIBE, draft!.grantSeq, "approve")).toEqual({ grantSeq: draft!.grantSeq, state: "approved" });
  expect(b.service.decideDraft(b.accountId, groupId, SCRIBE, draft!.grantSeq, "approve").state).toBe("approved"); // idempotent
  expect(await caught(() => b.service.decideDraft(b.accountId, groupId, SCRIBE, draft!.grantSeq, "reject"))).toEqual({ code: "revision_conflict", reason: "draft_decided" });
  await until(() => ended(a, groupId, mark).length === 1);
  expect(a.store.events(groupId, mark).find(event => event.type === "message.posted" && event.author.kind === "agent")).toMatchObject({ body: { text: "the first reply" } });
  expect(ended(a, groupId, mark)[0]!.body).toMatchObject({ outcome: "replied" });
  // reject
  const second = a.store.head(groupId);
  mention(a, groupId, "evt-draft-000002", "@Scribe second");
  await until(() => b.service.drafts(b.accountId, groupId, SCRIBE).length === 1);
  const held = b.service.drafts(b.accountId, groupId, SCRIBE)[0]!;
  b.service.decideDraft(b.accountId, groupId, SCRIBE, held.grantSeq, "reject");
  await until(() => ended(a, groupId, second).length === 1);
  expect(ended(a, groupId, second)[0]!.body).toMatchObject({ outcome: "cancelled", reason: "draft_rejected" });
  expect(a.store.events(groupId, second).some(event => event.type === "message.posted" && event.author.kind === "agent")).toBe(false);
  expect(b.service.drafts(b.accountId, groupId, SCRIBE)).toEqual([]);
});

test("the day budget: runs per Agent and group, and runs started by other people's messages; used up -> unavailable / budget_used_up; a new UTC day starts again", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric);
  const base = b.service.getControls(b.accountId, groupId, SCRIBE).controls;
  b.service.putControls(b.accountId, groupId, SCRIBE, { ...base, dailyRuns: 2, dailyRunsFromOthers: 1 });
  const run = async (id: string, from: PeopleEngine, text = "@Scribe go"): Promise<Extract<GroupEvent, { type: "turn.ended" }>> => {
    const mark = a.store.head(groupId);
    from.service.post(from.accountId, groupId, { eventId: id, text });
    await until(() => ended(a, groupId, mark).length === 1);
    return ended(a, groupId, mark)[0]!;
  };
  expect((await run("evt-budget-00001", b, "@Scribe my own words")).body.outcome).toBe("replied"); // Bob's own message: not "from others"
  expect((await run("evt-budget-00002", a)).body.outcome).toBe("replied"); // Alice's: the one run from others
  expect(b.service.getControls(b.accountId, groupId, SCRIBE).usedToday).toEqual({ runs: 2, runsFromOthers: 1 });
  expect((await run("evt-budget-00003", b, "@Scribe once more")).body).toMatchObject({ outcome: "unavailable", reason: "budget_used_up" }); // the day's runs are used
  expect(b.started).toHaveLength(2);
  b.clock.t += 86_400_000;
  b.service.putPresence(b.accountId, { state: "online" });
  await until(() => owners(a, groupId).some(o => o.unit === "owner" && o.accountId === b.accountId && o.state === "online"));
  expect((await run("evt-budget-00004", a)).body.outcome).toBe("replied"); // a new day, the budget starts again
  expect((await run("evt-budget-00005", a)).body).toMatchObject({ outcome: "unavailable", reason: "budget_used_up" }); // 1 run from others a day
  expect(b.started).toHaveLength(3);
});

test("files from other people: the owner's setting decides what their Agent is given; images only is the default in a room with people, each withheld file is a line, not bytes", async () => {
  const f = newFabric();
  try {
    const { a, b, groupId } = await aliceAndBob(f, { vision: true });
    for (const bytes of [PNG_1X1, PDF]) {
      await a.service.blobReceive({ kind: "account", accountId: a.accountId }, groupId, sha256(bytes), { start: 0, total: bytes.length, body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(bytes)); c.close(); } }) });
    }
    const attachments = [{ sha256: sha256(PNG_1X1), name: "shot.png" }, { sha256: sha256(PDF), name: "brief.pdf" }];
    const base = b.service.getControls(b.accountId, groupId, SCRIBE).controls;
    expect(base.files).toBe("images_only");
    const ask = async (id: string, files: "all" | "images_only" | "none"): Promise<{ input: string; images: number; files: number }> => {
      b.service.putControls(b.accountId, groupId, SCRIBE, { ...base, files });
      const seen = b.started.length;
      const mark = a.store.head(groupId);
      a.service.post(a.accountId, groupId, { eventId: id, text: "@Scribe look at these", attachments });
      await until(() => ended(a, groupId, mark).length === 1 && b.started.length === seen + 1);
      const last = b.started.at(-1)!;
      return { input: last.input, images: last.images, files: last.files };
    };
    const onlyImages = await ask("evt-files-000001", "images_only");
    expect(onlyImages).toMatchObject({ images: 1, files: 0 });
    expect(onlyImages.input).toContain("[file: brief.pdf; not given to you: your owner's setting");
    const none = await ask("evt-files-000002", "none");
    expect(none).toMatchObject({ images: 0, files: 0 });
    expect(none.input).toContain("[image: shot.png; not given to you");
    const all = await ask("evt-files-000003", "all");
    expect(all).toMatchObject({ images: 3, files: 3 }); // the window now holds three messages with a picture and a file each, all allowed
    expect(all.input).not.toContain("not given to you");
  } finally { closeFabric(f); }
});

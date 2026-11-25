// Group chat G6: message retention. The home checkpoints it with one signed `message.expired { upToSeq }`; every replica tombstones the bodies (hashes kept, so the
// chain still verifies), a later joiner never receives expired content, the Agent's window never includes it, and a file lives no longer than the stricter retention.
import { Database } from "bun:sqlite";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { foldGroup } from "../src/groups/rules.ts";
import { verifyLoggedEvent } from "../src/groups/verify.ts";
import { GroupService, type GroupDirectory, type GroupTurnPort } from "../src/groups/service.ts";
import { GroupStore } from "../src/groups/store.ts";
import type { GroupEvent } from "../src/groups/model.ts";
import { PNG_1X1, sha256 } from "./support/group-files.ts";
import { makeTempDir } from "./support/temp.ts";
import { aliceAndBob, caught, closeFabric, newFabric, peopleEngine, ref, sameLog, until, type PeopleEngine } from "./support/people-fabric.ts";

setDefaultTimeout(30_000);
const fabric = newFabric();
afterEach(() => closeFabric(fabric));
const DAY = 86_400_000;
const verifies = (e: PeopleEngine, groupId: string): boolean => {
  const events = e.store.events(groupId);
  return events.every((event, index) => verifyLoggedEvent(index === 0 ? null : foldGroup(events.slice(0, index)), event).ok);
};
const textOf = (e: PeopleEngine, groupId: string, eventId: string): string | undefined => (e.store.byEventId(groupId, eventId) as Extract<GroupEvent, { type: "message.posted" }> | null)?.body.text;

test("retention 30d: the home checkpoints; a replica tombstones the bodies and still verifies the chain; a later joiner gets no expired content; the Agent's window excludes it", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric);
  expect(await caught(() => b.service.patch(b.accountId, groupId, { settings: { retention: "30d" } }))).toEqual({ code: "not_granted", reason: "not_admin" });
  expect(await caught(() => a.service.patch(a.accountId, groupId, { settings: { retention: "7d" } }))).toEqual({ code: "invalid_request", reason: "invalid_retention" });
  a.service.patch(a.accountId, groupId, { settings: { retention: "30d" } });
  a.service.post(a.accountId, groupId, { eventId: "evt-old-0000001", text: "the old secret words" });
  a.service.post(a.accountId, groupId, { eventId: "evt-old-0000002", text: "and a second old line" });
  await until(() => sameLog(a, b, groupId));
  // nothing is due yet
  expect(a.service.sweepMessages()).toEqual({ checkpoints: 0 });
  a.clock.t += 31 * DAY;
  a.service.post(a.accountId, groupId, { eventId: "evt-new-0000001", text: "a fresh line" });
  expect(a.service.sweepMessages()).toEqual({ checkpoints: 1 });
  const checkpoint = a.store.events(groupId).find(event => event.type === "message.expired")!;
  expect(checkpoint).toMatchObject({ author: { kind: "system" }, body: { upToSeq: a.store.byEventId(groupId, "evt-old-0000002")!.seq, retention: "30d" } });
  expect(a.service.sweepMessages()).toEqual({ checkpoints: 0 }); // nothing newly due: idempotent
  await until(() => sameLog(a, b, groupId));
  for (const e of [a, b]) {
    expect(textOf(e, groupId, "evt-old-0000001")).toBe("");
    expect(e.store.byEventId(groupId, "evt-old-0000001")!.body).toMatchObject({ redacted: { bodyHash: expect.stringMatching(/^[0-9a-f]{64}$/u) } });
    expect(textOf(e, groupId, "evt-new-0000001")).toBe("a fresh line");
    expect(e.store.state(groupId)!.expiredUpTo).toBe(checkpoint.type === "message.expired" ? checkpoint.body.upToSeq : 0);
    expect(verifies(e, groupId)).toBe(true); // signatures of the tombstoned events still hold
  }
  expect(JSON.stringify(b.store.events(groupId))).not.toContain("old secret words");
  // a later joiner never receives expired content, and the log it gets verifies
  const c = peopleEngine(fabric, "C", "acct-carol", {});
  const invitation = a.service.createInvitation(a.accountId, groupId, {});
  await c.service.acceptInvitation(c.accountId, { code: invitation.code, agents: [], asHumanOnly: true });
  await until(() => c.store.head(groupId) === a.store.head(groupId), 8_000, "C caught up");
  expect(JSON.stringify(c.store.events(groupId))).not.toContain("old secret words");
  expect(verifies(c, groupId)).toBe(true);
  // the Agent's turn window never includes an expired message
  a.service.post(a.accountId, groupId, { eventId: "evt-ask-00000001", text: "@Scribe what is new?" });
  await until(() => b.started.length === 1);
  expect(b.started[0]!.input).not.toContain("old secret words");
  expect(b.started[0]!.input).toContain("a fresh line");
});

test("a pin keeps its own text when the message it came from expires; the group's own events stay", async () => {
  const { a, groupId } = await aliceAndBob(fabric);
  a.service.patch(a.accountId, groupId, { settings: { retention: "30d" } });
  a.service.post(a.accountId, groupId, { eventId: "evt-pin-source-01", text: "we ship on Friday" });
  const proposed = a.service.proposePin(groupId, ref(a.accountId, "builder"), { text: "Ship on Friday", sources: [a.store.byEventId(groupId, "evt-pin-source-01")!.seq], grantSeq: null });
  expect(proposed.status).toBe("proposed");
  a.service.decidePin(a.accountId, groupId, (proposed as { pinId: string }).pinId, "confirm");
  a.clock.t += 40 * DAY;
  a.service.post(a.accountId, groupId, { eventId: "evt-later-0000001", text: "later" });
  a.service.sweepMessages();
  expect(textOf(a, groupId, "evt-pin-source-01")).toBe("");
  expect(a.service.get(a.accountId, groupId).pins.map(pin => pin.text)).toEqual(["Ship on Friday"]);
  expect(a.store.events(groupId).some(event => event.type === "group.created")).toBe(true);
});

// ---- a file lives no longer than the stricter of file and message retention -------------------------------------------------------------

function single(now: { t: number }) {
  const store = new GroupStore(new Database(":memory:"), { blobRoot: makeTempDir("vox-retention-"), now: () => now.t });
  const directory: GroupDirectory = { agent: (_a, r) => ({ ref: r, name: "Builder", kind: "local", enabled: true }), accountLabel: id => id, accountEnabled: () => true };
  const turns: GroupTurnPort = { supportsImages: () => false, async start() { return { runId: "r" }; }, async poll(_a, _r, cursor) { return { state: "done", cursor, deltas: [], status: "completed", text: "x" }; }, async cancel() {} };
  const service = new GroupService({ store, directory, turns, pollMs: 5, now: () => now.t });
  const group = service.create("alice", { name: "Files", agents: [{ ownerAccountId: "alice", agentId: "builder" }], routing: { policy: "mention_only" } });
  const upload = (bytes: Uint8Array) => service.blobReceive({ kind: "account", accountId: "alice" }, group.groupId, sha256(bytes), { start: 0, total: bytes.length, body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }) });
  return { store, service, groupId: group.groupId, upload, close: () => { service.close(); store.close(); } };
}

test("file vs message retention: forever + 30d expires the file with its message; 30d + forever expires the file alone; the message is untouched in that case", async () => {
  const now = { t: Date.now() };
  const h = single(now);
  try {
    h.service.patch("alice", h.groupId, { settings: { retention: "30d", files: { retention: "forever" } } });
    await h.upload(PNG_1X1);
    h.service.post("alice", h.groupId, { eventId: "evt-file-0000001", text: "a picture", attachments: [{ sha256: sha256(PNG_1X1), name: "a.png" }] });
    expect(h.store.blobs()!.facts(h.groupId, sha256(PNG_1X1))).not.toBeNull();
    now.t += 31 * DAY;
    h.service.post("alice", h.groupId, { eventId: "evt-file-0000002", text: "later" });
    h.service.sweepMessages();
    expect(h.store.byEventId(h.groupId, "evt-file-0000001")!.body).toMatchObject({ text: "", redacted: expect.anything() });
    expect((h.store.byEventId(h.groupId, "evt-file-0000001")!.body as { attachments?: unknown }).attachments).toBeUndefined();
    expect(h.store.blobs()!.facts(h.groupId, sha256(PNG_1X1))).toBeNull(); // removed with its message
  } finally { h.close(); }
  const now2 = { t: Date.now() };
  const g = single(now2);
  try {
    g.service.patch("alice", g.groupId, { settings: { files: { retention: "30d" } } }); // messages stay forever
    await g.upload(PNG_1X1);
    g.service.post("alice", g.groupId, { eventId: "evt-file-0000003", text: "keep me", attachments: [{ sha256: sha256(PNG_1X1), name: "a.png" }] });
    now2.t += 31 * DAY;
    expect(g.service.sweepFiles(now2.t).expired).toBe(1);
    expect(g.service.sweepMessages()).toEqual({ checkpoints: 0 });
    expect((g.store.byEventId(g.groupId, "evt-file-0000003")!.body as { text: string }).text).toBe("keep me");
  } finally { g.close(); }
});

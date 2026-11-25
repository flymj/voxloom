// Group chat G4 in the service (one engine, scripted Agent turns): uploads, posting with attachments, what the event records, membership, the group's
// limits, removal and its fold, retention, and what an Agent's turn is given. The real-server version is agent-api-groups-files.test.ts.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { GroupError, type AgentRef, type GroupEvent } from "../src/groups/model.ts";
import { GroupService, type GroupDirectory, type GroupTurnPort } from "../src/groups/service.ts";
import { GroupStore } from "../src/groups/store.ts";
import { makeTempDir } from "./support/temp.ts";
import { jpeg, PDF, PNG_1X1, sha256, text, textOfSize, WEBP_1X1 } from "./support/group-files.ts";

const ALICE = "alice-account"; const BOB = "bob-account";
const BUILDER: AgentRef = { ownerAccountId: ALICE, agentId: "builder" };

function harness(options: { vision?: boolean; now?: () => number } = {}) {
  const root = makeTempDir("vox-files-svc-");
  const store = new GroupStore(new Database(":memory:"), { blobRoot: root, ...(options.now === undefined ? {} : { now: options.now }) });
  const directory: GroupDirectory = { agent: (_a, ref) => ref.agentId === "builder" ? { ref, name: "Builder", kind: "local", enabled: true } : null, accountLabel: id => id === ALICE ? "alice" : id, accountEnabled: () => true };
  const started: Array<Parameters<GroupTurnPort["start"]>[0]> = [];
  const turns: GroupTurnPort = {
    supportsImages: () => options.vision === true,
    async start(input) { started.push(input); return { runId: `run-${started.length}` }; },
    async poll(_a, _r, cursor) { return { state: "done", cursor, deltas: [], status: "completed", text: "seen" }; },
    async cancel() {},
  };
  const service = new GroupService({ store, directory, turns, pollMs: 5, turnTimeoutMs: 2_000, ...(options.now === undefined ? {} : { now: options.now }) });
  const group = service.create(ALICE, { name: "Files", agents: [BUILDER], routing: { policy: "mention_only" } });
  /** Uploads in ranges of at most 4 MiB, as a client does. */
  const upload = async (bytes: Uint8Array, over: { who?: string; groupId?: string } = {}) => {
    let result: Awaited<ReturnType<typeof service.blobReceive>> | undefined;
    for (let start = 0; start < bytes.length; start += 4 * 1024 * 1024) {
      const part = bytes.subarray(start, Math.min(bytes.length, start + 4 * 1024 * 1024));
      result = await service.blobReceive({ kind: "account", accountId: over.who ?? ALICE }, over.groupId ?? group.groupId, sha256(bytes), { start, total: bytes.length, body: new ReadableStream({ start(c) { c.enqueue(part); c.close(); } }) });
    }
    return result!;
  };
  let n = 0;
  const post = (attachments: Array<{ sha256: string; name: string; thumb?: string; private?: boolean }>, body = "look") => service.post(ALICE, group.groupId, { eventId: `event-${String(++n).padStart(4, "0")}-aaaa`, text: body, attachments });
  const events = (): GroupEvent[] => store.events(group.groupId);
  return { root, store, service, group, groupId: group.groupId, started, upload, post, events };
}
const refusal = async (task: Promise<unknown> | (() => unknown)): Promise<GroupError> => { try { await (typeof task === "function" ? task() : task); } catch (error) { if (error instanceof GroupError) return error; throw error; } throw new Error("expected a refusal"); };

test("a posted attachment is the engine's reading of the bytes: a text file called photo.png is text, a name is sanitised, the event carries it signed into the body", async () => {
  const h = harness();
  const fake = text("not a picture at all, only text\n");
  await h.upload(PNG_1X1); await h.upload(fake); await h.upload(PDF);
  const { event } = h.post([
    { sha256: sha256(PNG_1X1), name: "shot.png", thumb: WEBP_1X1.toString("base64") },
    { sha256: sha256(fake), name: "../../photo.png" },
    { sha256: sha256(PDF), name: "doc.pdf", private: true },
  ]);
  expect(event.body.attachments).toEqual([
    { sha256: sha256(PNG_1X1), name: "shot.png", mediaType: "image/png", size: PNG_1X1.length, kind: "image", width: 1, height: 1, thumb: WEBP_1X1.toString("base64") },
    { sha256: sha256(fake), name: "_.._photo.png", mediaType: "text/plain", size: fake.length, kind: "file" },
    { sha256: sha256(PDF), name: "doc.pdf", mediaType: "application/pdf", size: PDF.length, kind: "file", private: true },
  ]);
  expect(h.service.get(ALICE, h.groupId).fileUsage).toEqual({ usedBytes: PNG_1X1.length + fake.length + PDF.length, blobs: 3 });
});

test("a post names uploaded blobs only; a client cannot say what a file is; an attachment alone is a message, nothing at all is not", async () => {
  const h = harness();
  await h.upload(PNG_1X1);
  expect((await refusal(() => h.post([{ sha256: sha256(text("never uploaded")), name: "x" }]))).reason).toBe("blob_missing");
  expect(() => GroupService.parseAttachments([{ sha256: sha256(PNG_1X1), name: "x", mediaType: "application/pdf" }])).toThrow(/engine reads the type/);
  const only = h.post([{ sha256: sha256(PNG_1X1), name: "a.png" }], "");
  expect(only.event.body.text).toBe("");
  expect((await refusal(() => h.service.post(ALICE, h.groupId, { eventId: "event-empty-0001", text: "  ", attachments: [] }))).reason).toBe("invalid_text");
  // The same eventId with the same files is the same post; with other files it is a conflict.
  const first = h.service.post(ALICE, h.groupId, { eventId: "event-same-0001", text: "again", attachments: [{ sha256: sha256(PNG_1X1), name: "a.png" }] });
  expect(h.service.post(ALICE, h.groupId, { eventId: "event-same-0001", text: "again", attachments: [{ sha256: sha256(PNG_1X1), name: "a.png" }] })).toMatchObject({ replayed: true, event: { seq: first.event.seq } });
  expect((await refusal(() => h.service.post(ALICE, h.groupId, { eventId: "event-same-0001", text: "again", attachments: [] }))).code).toBe("idempotency_conflict");
});

test("a blob is never served or accepted for a group the caller is not a member of", async () => {
  const h = harness();
  await h.upload(PNG_1X1);
  const hash = sha256(PNG_1X1);
  const bob = { kind: "account" as const, accountId: BOB };
  expect((await refusal(() => h.service.blobStatus(bob, h.groupId, hash))).reason).toBe("group_not_found");
  expect((await refusal(h.service.blobFile(bob, h.groupId, hash))).reason).toBe("group_not_found");
  expect((await refusal(h.service.blobReceive(bob, h.groupId, hash, { start: 0, total: 3, body: null }))).reason).toBe("group_not_found");
  expect((await refusal(h.upload(text("x"), { who: BOB }))).reason).toBe("group_not_found");
  expect((await refusal(() => h.service.removeFile(BOB, h.groupId, 5, hash))).reason).toBe("group_not_found");
  expect((await refusal(() => h.service.blobStatus({ kind: "engine", engineId: "e" }, "01HZZZZZZZZZZZZZZZZZZZZZZZ", hash))).reason).toBe("group_not_found");
  // The caller's own group works, and a blob uploaded to one group is not there in another.
  const second = h.service.create(ALICE, { name: "Second", agents: [] });
  expect(h.service.blobStatus({ kind: "account", accountId: ALICE }, second.groupId, hash).state).toBe("absent");
  expect(h.service.blobStatus({ kind: "account", accountId: ALICE }, h.groupId, hash).state).toBe("held");
});

test("the group's limits are settings with bounds; size and quota refusals are distinct and say the numbers", async () => {
  const h = harness();
  expect(h.group.files).toEqual({ maxFileBytes: 25 * 1024 * 1024, quotaBytes: 1024 * 1024 * 1024, retention: "forever" });
  expect((await refusal(() => h.service.patch(ALICE, h.groupId, { settings: { files: { maxFileBytes: 200 * 1024 * 1024 } } }))).reason).toBe("invalid_files");
  expect((await refusal(() => h.service.patch(ALICE, h.groupId, { settings: { files: { quotaBytes: 500_000 } } }))).reason).toBe("invalid_files");
  const patched = h.service.patch(ALICE, h.groupId, { settings: { files: { maxFileBytes: 200_000, quotaBytes: 1_048_576 } } });
  expect(patched.files).toEqual({ maxFileBytes: 200_000, quotaBytes: 1_048_576, retention: "forever" });
  const tooBig = textOfSize(200_001, "B");
  const sizeRefusal = await refusal(h.upload(tooBig));
  expect(sizeRefusal).toMatchObject({ code: "payload_too_large", reason: "file_too_large" });
  expect(sizeRefusal.message).toBe("This file is 195.3 KiB (200001 bytes); the limit for one file in this group is 195.3 KiB (200000 bytes).");
  for (const seed of ["a", "b", "c", "d", "e"]) await h.upload(textOfSize(190_000, seed));
  const quota = await refusal(h.upload(textOfSize(190_000, "z")));
  expect(quota.reason).toBe("group_quota_exceeded");
  expect(quota.message).toContain("of its 1 MiB (1048576 bytes) quota");
  expect(quota.reason).not.toBe(sizeRefusal.reason);
});

test("removal: the poster or an admin removes a file, the blob is deleted when the event is folded, the message stays; a copy used by another message stays until its last use is removed", async () => {
  const h = harness();
  await h.upload(PNG_1X1); await h.upload(PDF);
  const one = h.post([{ sha256: sha256(PNG_1X1), name: "a.png" }, { sha256: sha256(PDF), name: "a.pdf" }]);
  const two = h.post([{ sha256: sha256(PNG_1X1), name: "again.png" }]);
  const removed = h.service.removeFile(ALICE, h.groupId, one.event.seq, sha256(PDF));
  expect(removed).toEqual({ eventId: expect.stringMatching(/^rmfile-/u), state: "removed", replayed: false });
  expect(h.events().at(-1)).toMatchObject({ type: "file.removed", body: { sha256: sha256(PDF), messageSeq: one.event.seq }, author: { kind: "human", accountId: ALICE } });
  expect(existsSync(join(h.root, h.groupId, "blobs", sha256(PDF)))).toBe(false);
  expect(h.service.blobStatus({ kind: "account", accountId: ALICE }, h.groupId, sha256(PDF)).state).toBe("removed");
  expect((await refusal(h.service.blobFile({ kind: "account", accountId: ALICE }, h.groupId, sha256(PDF)))).reason).toBe("blob_removed");
  expect(h.store.event(h.groupId, one.event.seq)!.type).toBe("message.posted"); // the message keeps its place and its other file
  expect(h.service.removeFile(ALICE, h.groupId, one.event.seq, sha256(PDF))).toMatchObject({ replayed: true });
  // The PNG is also on message two: removing it from message one keeps the bytes.
  h.service.removeFile(ALICE, h.groupId, one.event.seq, sha256(PNG_1X1));
  expect(h.service.blobStatus({ kind: "account", accountId: ALICE }, h.groupId, sha256(PNG_1X1)).state).toBe("held");
  h.service.removeFile(ALICE, h.groupId, two.event.seq, sha256(PNG_1X1));
  expect(existsSync(join(h.root, h.groupId, "blobs", sha256(PNG_1X1)))).toBe(false);
  expect((await refusal(() => h.service.removeFile(ALICE, h.groupId, one.event.seq, sha256(text("not here"))))).reason).toBe("attachment_not_found");
  expect((await refusal(() => h.service.removeFile(ALICE, h.groupId, 999, sha256(PDF)))).reason).toBe("attachment_not_found");
});

test("deleting the group removes its blob directory", async () => {
  const h = harness();
  await h.upload(PNG_1X1); h.post([{ sha256: sha256(PNG_1X1), name: "a.png" }]);
  expect(existsSync(join(h.root, h.groupId, "blobs", sha256(PNG_1X1)))).toBe(true);
  h.service.remove(ALICE, h.groupId);
  expect(existsSync(join(h.root, h.groupId, "blobs"))).toBe(false);
});

test("the sweeper expires blobs past the group's retention, deletes uploads nobody referenced, and keeps everything under `forever`", async () => {
  let now = 1_000_000_000_000;
  const h = harness({ now: () => now });
  const kept = textOfSize(500, "kept "); const old = textOfSize(500, "old "); const orphan = textOfSize(500, "orphan ");
  for (const bytes of [kept, old, orphan]) await h.upload(bytes);
  h.post([{ sha256: sha256(old), name: "old.txt" }]);
  now += 40 * 86_400_000;
  h.post([{ sha256: sha256(kept), name: "kept.txt" }]);
  expect(h.service.sweepFiles(now)).toEqual({ expired: 0, orphans: 1, partials: 0 }); // forever: only the orphan (older than a day) goes
  expect(h.store.blobs()!.facts(h.groupId, sha256(orphan))).toBeNull();
  expect(h.store.blobs()!.row(h.groupId, sha256(orphan))).toBeNull();
  h.service.patch(ALICE, h.groupId, { settings: { files: { retention: "30d" } } });
  expect(h.service.sweepFiles(now)).toMatchObject({ expired: 1 });
  expect(h.store.blobs()!.row(h.groupId, sha256(old))).toMatchObject({ state: "expired" });
  expect(h.store.blobs()!.facts(h.groupId, sha256(kept))).not.toBeNull();
  expect((await refusal(h.service.blobFile({ kind: "account", accountId: ALICE }, h.groupId, sha256(old)))).reason).toBe("blob_expired");
  now += 100 * 86_400_000;
  expect(h.service.sweepFiles(now)).toMatchObject({ expired: 1 });
  expect(existsSync(join(h.root, h.groupId, "blobs", sha256(kept)))).toBe(false);
  h.service.patch(ALICE, h.groupId, { settings: { files: { retention: "forever" } } });
  expect(h.service.sweepFiles(now + 1e12)).toEqual({ expired: 0, orphans: 0, partials: 0 });
});

test("an Agent's turn is given the images of its window as vision input when its model can see, the other files as run files, and lines that say what each is", async () => {
  const h = harness({ vision: true });
  const readme = text("# notes\nremember the milk\n");
  await h.upload(PNG_1X1); await h.upload(readme); await h.upload(PDF);
  h.post([{ sha256: sha256(PNG_1X1), name: "shot.png" }, { sha256: sha256(readme), name: "notes.md" }, { sha256: sha256(PDF), name: "paper.pdf" }], "@Builder have a look");
  await h.service.idle();
  expect(h.started).toHaveLength(1);
  const turn = h.started[0]!;
  expect(turn.images).toEqual([{ mime: "image/png", filename: "shot.png", dataBase64: PNG_1X1.toString("base64") }]);
  expect(turn.files!.map(file => [file.filename, file.mime, Buffer.from(file.bytes).toString("utf8").length])).toEqual([["notes.md", "text/plain", readme.length], ["paper.pdf", "application/pdf", PDF.length]]);
  expect(turn.input).toContain(`have a look\n    [image: shot.png, 1x1, image/png, ${PNG_1X1.length} bytes; attached to this run as an image you can see]`);
  expect(turn.input).toContain("[file: notes.md, text/plain, 26 bytes; placed in this run's inbound files]");
  expect(turn.input).toContain("[file: paper.pdf, application/pdf");
});

test("a model that cannot see gets a line, not the image; an image over the run's limit is 'too large to view'; nothing else changes", async () => {
  const blind = harness({ vision: false });
  await blind.upload(PNG_1X1);
  blind.post([{ sha256: sha256(PNG_1X1), name: "shot.png" }], "@Builder what is this");
  await blind.service.idle();
  expect(blind.started[0]!.images).toBeUndefined();
  expect(blind.started[0]!.input).toContain("[image: shot.png, 1x1]");
  expect(blind.started[0]!.input).not.toContain("attached to this run");
  // A 9 MiB "image" (a PNG header declaring 640 x 480, padded) is over the 8 MiB limit.
  const sees = harness({ vision: true });
  const big = new Uint8Array(9 * 1024 * 1024); big.set(PNG_1X1.subarray(0, 33)); new DataView(big.buffer).setUint32(16, 640); new DataView(big.buffer).setUint32(20, 480);
  await sees.service.patch(ALICE, sees.groupId, { settings: { files: { maxFileBytes: 20 * 1024 * 1024 } } });
  await sees.upload(big);
  sees.post([{ sha256: sha256(big), name: "huge.png" }], "@Builder and this");
  await sees.service.idle();
  expect(sees.started[0]!.images).toBeUndefined();
  expect(sees.started[0]!.input).toContain("[image: huge.png, 640x480, too large to view]");
});

test("under the run's limits the newest attachments are given and the older ones are listed as left out; a removed file is a line, not bytes", async () => {
  const h = harness({ vision: false });
  const files = Array.from({ length: 10 }, (_, index) => textOfSize(300, `file-${index} `));
  for (const bytes of files) await h.upload(bytes);
  files.forEach((bytes, index) => h.post([{ sha256: sha256(bytes), name: `f${index}.txt` }], `m${index}`));
  const seqOfFirst = h.events().find(event => event.type === "message.posted")!.seq;
  h.service.removeFile(ALICE, h.groupId, seqOfFirst + 9, sha256(files[9]!));
  h.post([], "@Builder summarise them");
  await h.service.idle();
  const turn = h.started[0]!;
  expect(turn.files!.map(file => file.filename)).toEqual(["f1.txt", "f2.txt", "f3.txt", "f4.txt", "f5.txt", "f6.txt", "f7.txt", "f8.txt"]);
  expect(turn.input).toContain("[file: f0.txt, text/plain, 300 bytes; not given to this run, it takes at most 8 files");
  expect(turn.input).toContain("[attachment removed: f9.txt]");
});

test("an image the engine cannot read from its store is said to be not available and the turn goes on", async () => {
  const h = harness({ vision: true });
  await h.upload(PNG_1X1);
  h.post([{ sha256: sha256(PNG_1X1), name: "gone.png" }], "first");
  // The bytes vanish (disk trouble) while the log still names them.
  h.store.blobs()!.forget(h.groupId, sha256(PNG_1X1));
  h.post([], "@Builder what about it");
  await h.service.idle();
  expect(h.started[0]!.images).toBeUndefined();
  expect(h.started[0]!.input).toContain(`[image: gone.png, 1x1, image/png, ${PNG_1X1.length} bytes; the file is not available to you right now]`);
  expect(jpeg(2, 2).length).toBeGreaterThan(0);
});

test("an Agent's shared file: staged aside, nothing in the room until approved, then attached to its reply of that turn; declined or too late it leaves nothing", async () => {
  const h = harness();
  const report = text("Release report\nAll green.\n");
  const limits = h.service.shareLimits(h.groupId, BUILDER)!;
  expect(limits).toEqual({ maxFileBytes: 25 * 1024 * 1024, groupName: "Files" });
  expect(h.service.shareLimits(h.groupId, { ownerAccountId: ALICE, agentId: "stranger" })).toBeNull();
  const staged = await h.service.stageShare(h.groupId, BUILDER, { name: "../report.txt", bytes: report });
  expect(staged).toEqual({ sha256: sha256(report), name: "_report.txt", mediaType: "text/plain", size: report.length, kind: "file" });
  expect(h.events().some(event => event.type === "message.posted" && (event.body.attachments?.length ?? 0) > 0)).toBe(false);
  // The turn the owner approved it for: only an open grant takes it.
  expect(h.service.attachShare(h.groupId, 999, BUILDER, staged)).toBe(false);
  h.post([], "@Builder share it");
  await h.service.idle();
  const ended = h.events().find(event => event.type === "turn.ended")!;
  expect(ended).toMatchObject({ body: { outcome: "replied" } });
  expect(h.service.attachShare(h.groupId, 6, BUILDER, staged)).toBe(false); // that grant is closed now
  // Declined, or approved too late: the staged bytes go (no message carries them).
  h.service.discardShare(h.groupId, staged.sha256);
  expect(h.store.blobs()!.facts(h.groupId, staged.sha256)).toBeNull();
});

test("the reply of a turn carries the files its Agent was approved to share, even when it said nothing else; the files then leave the waiting list", async () => {
  const root = makeTempDir("vox-share-reply-");
  const store = new GroupStore(new Database(":memory:"), { blobRoot: root });
  const directory: GroupDirectory = { agent: (_a, ref) => ref.agentId === "builder" ? { ref, name: "Builder", kind: "local", enabled: true } : null, accountLabel: () => "alice", accountEnabled: () => true };
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  let answer = "Here it is.";
  const turns: GroupTurnPort = {
    async start() { return { runId: "run-1" }; },
    async poll(_a, _r, cursor) { await gate; return { state: "done", cursor, deltas: [], status: "completed", text: answer }; },
    async cancel() {},
  };
  const service = new GroupService({ store, directory, turns, pollMs: 5, turnTimeoutMs: 5_000 });
  const group = service.create(ALICE, { name: "Files", agents: [BUILDER], routing: { policy: "mention_only" } });
  const doc = text("shared by the Agent\n");
  const staged = await service.stageShare(group.groupId, BUILDER, { name: "doc.txt", bytes: doc });
  service.post(ALICE, group.groupId, { eventId: "event-share-0001", text: "@Builder share the doc" });
  const grant = store.events(group.groupId).find(event => event.type === "turn.granted")!;
  expect(service.attachShare(group.groupId, grant.seq, BUILDER, staged)).toBe(true);
  expect(store.shares(group.groupId, grant.seq)).toEqual([staged]);
  answer = "NO_REPLY"; // it has nothing to say; the file still goes out
  release(); await service.idle();
  const reply = store.events(group.groupId).filter(event => event.type === "message.posted").at(-1) as Extract<GroupEvent, { type: "message.posted" }>;
  expect(reply.author).toMatchObject({ kind: "agent", agentId: "builder" });
  expect(reply.body.text).toBe("");
  expect(reply.body.attachments).toEqual([staged]);
  expect(store.events(group.groupId).at(-1)).toMatchObject({ type: "turn.ended", body: { outcome: "replied", messageSeq: reply.seq } });
  expect(store.shares(group.groupId, grant.seq)).toEqual([]);
  expect(service.blobStatus({ kind: "account", accountId: ALICE }, group.groupId, staged.sha256).state).toBe("held");
});

test("sharing is bounded by the group's limits like any upload", async () => {
  const h = harness();
  h.service.patch(ALICE, h.groupId, { settings: { files: { maxFileBytes: 65_536, quotaBytes: 1_048_576 } } });
  expect((await refusal(h.service.stageShare(h.groupId, BUILDER, { name: "big.txt", bytes: textOfSize(70_000, "b") }))).reason).toBe("file_too_large");
  expect(h.service.shareLimits(h.groupId, BUILDER)!.maxFileBytes).toBe(65_536);
});

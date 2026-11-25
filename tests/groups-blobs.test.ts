// Group chat G4, the engine's blob store: content-addressed files at <root>/<group>/blobs/<sha256> (0600), atomic and verified, resumable by range,
// bounded by the group's limits (size and quota are different refusals with the numbers in the message), removed or expired to a tombstone.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GroupBlobs } from "../src/groups/blobs.ts";
import { GroupError } from "../src/groups/model.ts";
import { makeTempDir } from "./support/temp.ts";
import { jpeg, PNG_1X1, sha256, text, textOfSize } from "./support/group-files.ts";

const GROUP = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const OTHER = "01HYYYYYYYYYYYYYYYYYYYYYYY";
const limits = { maxFileBytes: 1_000_000, quotaBytes: 3_000_000 };
let root: string; let db: Database; let clock = 1_000_000; let blobs: GroupBlobs;
beforeEach(() => { root = makeTempDir("vox-blobs-"); db = new Database(":memory:"); blobs = new GroupBlobs({ root, db, now: () => clock }); });
afterEach(() => { db.close(); });

const refusal = async (task: Promise<unknown>): Promise<GroupError> => { try { await task; } catch (error) { if (error instanceof GroupError) return error; throw error; } throw new Error("expected a refusal"); };
const whole = (bytes: Uint8Array, over: Partial<Parameters<GroupBlobs["receive"]>[2]> = {}) => ({ start: 0, total: bytes.length, body: bytes, limits, ...over });

test("a whole upload is stored at its hash with mode 0600 and sniffed; the same upload again is a replay", async () => {
  const done = await blobs.receive(GROUP, sha256(PNG_1X1), whole(PNG_1X1));
  expect(done).toMatchObject({ state: "complete", replayed: false, blob: { size: PNG_1X1.length, mediaType: "image/png", kind: "image", width: 1, height: 1, state: "held" } });
  const path = blobs.path(GROUP, sha256(PNG_1X1));
  expect(path).toBe(join(root, GROUP, "blobs", sha256(PNG_1X1)));
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(join(root, GROUP, "blobs")).mode & 0o777).toBe(0o700);
  expect(new Uint8Array(await Bun.file(path).arrayBuffer())).toEqual(new Uint8Array(PNG_1X1));
  expect(blobs.facts(GROUP, sha256(PNG_1X1))).toEqual({ sha256: sha256(PNG_1X1), size: PNG_1X1.length, mediaType: "image/png", kind: "image", width: 1, height: 1 });
  expect(await blobs.receive(GROUP, sha256(PNG_1X1), whole(PNG_1X1))).toMatchObject({ state: "complete", replayed: true });
  expect(readdirSync(join(root, GROUP, "blobs"))).toEqual([sha256(PNG_1X1)]); // no partial left behind
  expect(blobs.usedBytes(GROUP)).toBe(PNG_1X1.length);
  expect(blobs.usedBytes(OTHER)).toBe(0);
});

test("a blob that does not hash to its name is refused and nothing is kept", async () => {
  const bytes = text("the real bytes");
  const error = await refusal(blobs.receive(GROUP, sha256(text("other bytes")), whole(bytes)));
  expect(error.reason).toBe("hash_mismatch");
  expect(blobs.facts(GROUP, sha256(text("other bytes")))).toBeNull();
  expect(blobs.partial(GROUP, sha256(text("other bytes")))).toBe(0);
  expect(readdirSync(join(root, GROUP, "blobs"))).toEqual([]);
});

test("names are validated: a path never comes from a caller", async () => {
  await expect(blobs.receive(GROUP, "../../etc/passwd", whole(text("x")))).rejects.toThrow();
  await expect(blobs.receive("../evil", sha256(text("x")), whole(text("x")))).rejects.toThrow();
  expect(() => blobs.path(GROUP, "A".repeat(64))).toThrow();
});

test("an upload in ranges can stop and continue: the partial is kept, a wrong offset says where to go on, zero starts over", async () => {
  const bytes = jpeg(40, 30, 60_000);
  const hash = sha256(bytes);
  const third = Math.ceil(bytes.length / 3);
  expect(await blobs.receive(GROUP, hash, { start: 0, total: bytes.length, body: bytes.subarray(0, third), limits })).toEqual({ state: "partial", received: third });
  expect(blobs.partial(GROUP, hash)).toBe(third);
  expect(blobs.facts(GROUP, hash)).toBeNull();
  // A new store instance (a restart) still sees the partial.
  const again = new GroupBlobs({ root, db, now: () => clock });
  expect(again.partial(GROUP, hash)).toBe(third);
  const wrong = await refusal(blobs.receive(GROUP, hash, { start: third + 5, total: bytes.length, body: bytes.subarray(third + 5), limits }));
  expect(wrong).toMatchObject({ reason: "offset_mismatch", code: "revision_conflict", extra: { received: third } });
  expect(await again.receive(GROUP, hash, { start: third, total: bytes.length, body: bytes.subarray(third, 2 * third), limits })).toEqual({ state: "partial", received: 2 * third });
  // Starting over at 0 discards the partial.
  expect(await blobs.receive(GROUP, hash, { start: 0, total: bytes.length, body: bytes.subarray(0, 10), limits })).toEqual({ state: "partial", received: 10 });
  expect(await blobs.receive(GROUP, hash, { start: 10, total: bytes.length, body: bytes.subarray(10), limits })).toMatchObject({ state: "complete", blob: { mediaType: "image/jpeg", width: 40, height: 30 } });
  expect(new Uint8Array(await blobs.readAll(GROUP, hash))).toEqual(new Uint8Array(bytes));
  expect(new Uint8Array(await blobs.readRange(GROUP, hash, 2, 9))).toEqual(new Uint8Array(bytes.subarray(2, 10)));
});

test("a range streamed from a request body is written as it arrives; a range longer than the blob is refused and cut back", async () => {
  const bytes = textOfSize(300_000, "stream ");
  const body = new ReadableStream<Uint8Array>({ start(controller) { for (let at = 0; at < bytes.length; at += 70_000) controller.enqueue(bytes.subarray(at, at + 70_000)); controller.close(); } });
  expect(await blobs.receive(GROUP, sha256(bytes), { start: 0, total: bytes.length, body, limits })).toMatchObject({ state: "complete", blob: { mediaType: "text/plain" } });
  const other = textOfSize(1000, "other ");
  const over = await refusal(blobs.receive(GROUP, sha256(other), { start: 0, total: 500, body: new ReadableStream({ start(c) { c.enqueue(other); c.close(); } }), limits }));
  expect(over.reason).toBe("range_overruns_total");
  expect(blobs.partial(GROUP, sha256(other))).toBe(0);
  expect((await refusal(blobs.receive(GROUP, sha256(other), { start: 500, total: 500, body: other, limits }))).reason).toBe("invalid_range");
  expect((await refusal(blobs.receive(GROUP, sha256(other), { start: 0, total: 0, body: other, limits }))).reason).toBe("invalid_range");
});

test("one request carries at most 8 MiB", async () => {
  const big = new Uint8Array(8 * 1024 * 1024 + 1);
  const error = await refusal(blobs.receive(GROUP, sha256(big), { start: 0, total: 20 * 1024 * 1024, body: big, limits: { maxFileBytes: 100 * 1024 * 1024, quotaBytes: 1 << 30 } }));
  expect(error.reason).toBe("chunk_too_large");
});

test("the size limit and the group quota are different refusals with the numbers in the message", async () => {
  const large = textOfSize(1_000_001, "L");
  const tooLarge = await refusal(blobs.receive(GROUP, sha256(large), whole(large)));
  expect(tooLarge).toMatchObject({ code: "payload_too_large", reason: "file_too_large", extra: { size: 1_000_001, maxFileBytes: 1_000_000 } });
  expect(tooLarge.message).toBe("This file is 976.6 KiB (1000001 bytes); the limit for one file in this group is 976.6 KiB (1000000 bytes).");
  for (let n = 0; n < 3; n += 1) { const file = textOfSize(900_000, `f${n}`); await blobs.receive(GROUP, sha256(file), whole(file)); }
  expect(blobs.usedBytes(GROUP)).toBe(2_700_000);
  const next = textOfSize(400_000, "next");
  const full = await refusal(blobs.receive(GROUP, sha256(next), whole(next)));
  expect(full).toMatchObject({ code: "payload_too_large", reason: "group_quota_exceeded", extra: { size: 400_000, usedBytes: 2_700_000, quotaBytes: 3_000_000 } });
  expect(full.message).toBe("This group holds 2.6 MiB (2700000 bytes) of its 2.9 MiB (3000000 bytes) quota; 390.6 KiB (400000 bytes) more does not fit.");
  expect(full.reason).not.toBe(tooLarge.reason);
  // Another group has its own quota.
  expect((await blobs.receive(OTHER, sha256(next), whole(next))).state).toBe("complete");
  // A refused upload leaves nothing, a smaller one still fits.
  expect(blobs.partial(GROUP, sha256(next))).toBe(0);
  const small = textOfSize(250_000, "small");
  expect((await blobs.receive(GROUP, sha256(small), whole(small))).state).toBe("complete");
});

test("two uploads of one blob at once do not interleave", async () => {
  const bytes = textOfSize(200_000, "race ");
  const results = await Promise.all([blobs.receive(GROUP, sha256(bytes), whole(bytes)), blobs.receive(GROUP, sha256(bytes), whole(bytes)), blobs.receive(GROUP, sha256(bytes), whole(bytes))]);
  expect(results.filter(result => result.state === "complete" && !result.replayed)).toHaveLength(1);
  expect(results.every(result => result.state === "complete")).toBe(true);
  expect(blobs.usedBytes(GROUP)).toBe(200_000);
});

test("removed and expired blobs leave a tombstone and no bytes; a tombstone is no quota; the blob can be uploaded again", async () => {
  const a = text("remove me"); const b = text("expire me");
  await blobs.receive(GROUP, sha256(a), whole(a)); await blobs.receive(GROUP, sha256(b), whole(b));
  expect(blobs.remove(GROUP, sha256(a), "removed")).toBe(true);
  expect(blobs.remove(GROUP, sha256(b), "expired")).toBe(true);
  expect(existsSync(blobs.path(GROUP, sha256(a)))).toBe(false);
  expect(blobs.facts(GROUP, sha256(a))).toBeNull();
  expect(blobs.row(GROUP, sha256(a))).toMatchObject({ state: "removed" });
  expect(blobs.row(GROUP, sha256(b))).toMatchObject({ state: "expired" });
  expect(blobs.usedBytes(GROUP)).toBe(0);
  expect(blobs.remove(GROUP, sha256(a), "removed")).toBe(false);
  expect(blobs.remove(GROUP, sha256(text("never held")), "removed")).toBe(false);
  expect((await blobs.receive(GROUP, sha256(a), whole(a))).state).toBe("complete");
  expect(blobs.row(GROUP, sha256(a))).toMatchObject({ state: "held" });
  blobs.forget(GROUP, sha256(a));
  expect(blobs.row(GROUP, sha256(a))).toBeNull();
});

test("a deleted group takes its whole blob directory; stale partial uploads are swept", async () => {
  const a = text("kept a while"); await blobs.receive(GROUP, sha256(a), whole(a));
  const partialBytes = textOfSize(5000, "p"); await blobs.receive(GROUP, sha256(partialBytes), { start: 0, total: 5000, body: partialBytes.subarray(0, 100), limits });
  const part = join(root, GROUP, "blobs", `.part-${sha256(partialBytes)}`);
  expect(existsSync(part)).toBe(true);
  expect(blobs.sweepPartials(GROUP, 3_600_000)).toBe(0);
  const old = new Date(Date.now() - 2 * 24 * 3_600_000);
  utimesSync(part, old, old);
  writeFileSync(join(root, GROUP, "blobs", "unrelated"), "x");
  expect(blobs.sweepPartials(GROUP, 24 * 3_600_000)).toBe(1);
  expect(existsSync(part)).toBe(false);
  expect(existsSync(blobs.path(GROUP, sha256(a)))).toBe(true);
  blobs.removeGroup(GROUP);
  expect(existsSync(join(root, GROUP, "blobs"))).toBe(false);
  expect(blobs.row(GROUP, sha256(a))).toBeNull();
});

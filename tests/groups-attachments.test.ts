// Group chat G4, the pure rules of attachments: sniffing from bytes (never from names), name sanitising, thumbnail validation, the shape of a post's
// attachments and of an event's, who may remove a file, and what a run is given of a window's attachments under its limits.
import { expect, test } from "bun:test";
import {
  attachmentOf, attachmentRejection, checkFileSettings, checkThumb, describeAttachment, fileRemovalRejection, parsePostedAttachments, planTurnAttachments, sanitizeName, sniffMedia, windowAttachments, privateAttachmentSeqs,
  RUN_ATTACHMENT_LIMITS, type WindowAttachment,
} from "../src/groups/attachments.ts";
import { GroupError, type Attachment, type GroupEvent, type GroupState } from "../src/groups/model.ts";
import { GIF_1X1, jpeg, PDF, PNG_1X1, pngOfSize, text, WEBP_1X1, ZIP, sha256 } from "./support/group-files.ts";

const refusal = (fn: () => unknown): string => { try { fn(); } catch (error) { if (error instanceof GroupError) return error.reason; throw error; } return "none"; };

test("sniffing reads the bytes: the five types, dimensions from the header, text and unknown", () => {
  expect(sniffMedia(PNG_1X1)).toEqual({ mediaType: "image/png", kind: "image", width: 1, height: 1 });
  expect(sniffMedia(pngOfSize(640, 480))).toMatchObject({ mediaType: "image/png", width: 640, height: 480 });
  expect(sniffMedia(GIF_1X1)).toMatchObject({ mediaType: "image/gif", width: 1, height: 1 });
  expect(sniffMedia(WEBP_1X1)).toMatchObject({ mediaType: "image/webp", width: 1, height: 1 });
  // The JPEG's start-of-frame comes after a 64 KiB block: the markers are walked, not searched.
  expect(sniffMedia(jpeg(321, 123))).toEqual({ mediaType: "image/jpeg", kind: "image", width: 321, height: 123 });
  expect(sniffMedia(PDF)).toEqual({ mediaType: "application/pdf", kind: "file" });
  expect(sniffMedia(ZIP)).toEqual({ mediaType: "application/zip", kind: "file" });
  expect(sniffMedia(text("hello, 世界\nline two\n"))).toEqual({ mediaType: "text/plain", kind: "file" });
  expect(sniffMedia(new Uint8Array([0, 1, 2, 3, 250, 251, 252]))).toEqual({ mediaType: "application/octet-stream", kind: "file" });
  expect(sniffMedia(new Uint8Array())).toEqual({ mediaType: "application/octet-stream", kind: "file" });
});

test("sniffing is not fooled: SVG and HTML are text, a bad header is no image, the beginning decides a polyglot", () => {
  // The engine never calls anything SVG or HTML: both are plain text, and the page never renders them as images.
  expect(sniffMedia(text('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'))).toMatchObject({ mediaType: "text/plain", kind: "file" });
  expect(sniffMedia(text("<!doctype html><script>alert(1)</script>"))).toMatchObject({ mediaType: "text/plain", kind: "file" });
  // A PNG signature with no well-formed IHDR is not an image.
  expect(sniffMedia(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]))).toMatchObject({ mediaType: "application/octet-stream", kind: "file" });
  // Dimensions of zero or absurd size are not an image either.
  expect(sniffMedia(pngOfSize(0, 5)).kind).toBe("file");
  expect(sniffMedia(pngOfSize(70_000, 5)).kind).toBe("file");
  // A GIF header with a script behind it is a GIF (the beginning decides, the tail is not read as another type)...
  expect(sniffMedia(Buffer.concat([GIF_1X1, text("<script>alert(1)</script>")]))).toMatchObject({ mediaType: "image/gif", kind: "image" });
  // ...a PDF that carries a ZIP after it is a PDF, a ZIP that carries a PDF name inside is a ZIP.
  expect(sniffMedia(Buffer.concat([PDF, ZIP])).mediaType).toBe("application/pdf");
  expect(sniffMedia(Buffer.concat([ZIP, text("%PDF-1.4")])).mediaType).toBe("application/zip");
  // A text file that merely starts with the characters of a magic number is text; NUL bytes make it binary.
  expect(sniffMedia(text("%PDX not a pdf")).mediaType).toBe("text/plain");
  expect(sniffMedia(Buffer.concat([text("looks like text"), Buffer.from([0]), text("but is not")])).mediaType).toBe("application/octet-stream");
  // A JPEG with no frame header (cut off) is not an image.
  expect(sniffMedia(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0, 0])).kind).toBe("file");
  // The reader takes bytes only: a name cannot enter it. (Spoofed `.png` names are shown by the service tests, where a name travels with the upload.)
  expect(sniffMedia.length).toBe(1);
});

test("names are sanitised: no separators, control or bidi-override characters, no leading dots, at most 255 characters", () => {
  expect(sanitizeName("../../etc/passwd")).toBe("_.._etc_passwd");
  expect(sanitizeName("C:\\Users\\me\\report.pdf")).toBe("C:_Users_me_report.pdf");
  expect(sanitizeName("a\u0000b\u001fc\u007fd\u0085e.txt")).toBe("abcde.txt");
  expect(sanitizeName("evil\u202etxt.exe")).toBe("eviltxt.exe");
  expect(sanitizeName("  .hidden  ")).toBe("hidden");
  expect(sanitizeName("")).toBe("file");
  expect(sanitizeName("..")).toBe("file");
  expect(sanitizeName("///")).toBe("_");
  expect(Array.from(sanitizeName("n".repeat(400))).length).toBe(255);
  expect(sanitizeName("lone\ud800surrogate.txt")).toBe("lone\ufffdsurrogate.txt");
  expect(sanitizeName("日本語のレポート.pdf")).toBe("日本語のレポート.pdf");
  for (const name of ["a/b", "a\\b", "x\u0000y", "\u202e"]) expect(sanitizeName(name)).not.toMatch(/[\\/\u0000-\u001f\u202e]/u);
});

test("a thumbnail is a base64 WebP of at most 48 KiB and 1024 pixels a side", () => {
  const webp = WEBP_1X1.toString("base64");
  expect(checkThumb(webp)).toBe("ok");
  expect(checkThumb(PNG_1X1.toString("base64"))).toBe("thumb_invalid");
  expect(checkThumb("not base64!!")).toBe("thumb_invalid");
  expect(checkThumb("")).toBe("thumb_invalid");
  expect(checkThumb(42)).toBe("thumb_invalid");
  // A WebP larger than the cap.
  expect(checkThumb(Buffer.concat([WEBP_1X1, Buffer.alloc(49 * 1024)]).toString("base64"))).toBe("thumb_too_large");
  // A well-formed lossless WebP header declaring 2000 x 10 is refused by size, one declaring 1024 x 1024 is fine.
  const lossless = (w: number, h: number): Buffer => { const out = Buffer.from(WEBP_1X1); const bits = ((w - 1) | ((h - 1) << 14)) >>> 0; out.writeUInt32LE(bits, 21); return out; };
  expect(checkThumb(lossless(2000, 10).toString("base64"))).toBe("thumb_invalid");
  expect(checkThumb(lossless(1024, 1024).toString("base64"))).toBe("ok");
});

test("a post's attachments: strict keys, sanitised names, preview checked, no client-supplied type", () => {
  const sha = sha256(PNG_1X1);
  expect(parsePostedAttachments(undefined)).toEqual([]);
  expect(parsePostedAttachments([{ sha256: sha, name: "../a.png", private: true, thumb: WEBP_1X1.toString("base64") }])).toEqual([{ sha256: sha, name: "_a.png", thumb: WEBP_1X1.toString("base64"), private: true }]);
  expect(refusal(() => parsePostedAttachments([{ sha256: sha, name: "a.png", mediaType: "image/png" }]))).toBe("invalid_attachments");
  expect(refusal(() => parsePostedAttachments([{ sha256: sha, name: "a.png", size: 5 }]))).toBe("invalid_attachments");
  expect(refusal(() => parsePostedAttachments([{ sha256: "ABC", name: "a" }]))).toBe("invalid_attachments");
  expect(refusal(() => parsePostedAttachments([{ sha256: sha, name: "" }]))).toBe("invalid_attachments");
  expect(refusal(() => parsePostedAttachments([{ sha256: sha, name: "a", private: "yes" }]))).toBe("invalid_attachments");
  expect(refusal(() => parsePostedAttachments([{ sha256: sha, name: "a", thumb: "AAAA" }]))).toBe("thumb_invalid");
  expect(refusal(() => parsePostedAttachments([{ sha256: sha, name: "a" }, { sha256: sha, name: "b" }]))).toBe("duplicate_attachment");
  expect(refusal(() => parsePostedAttachments("x"))).toBe("invalid_attachments");
  const eleven = Array.from({ length: 11 }, (_, index) => ({ sha256: sha256(text(String(index))), name: `f${index}` }));
  expect(refusal(() => parsePostedAttachments(eleven))).toBe("too_many_attachments");
  expect(parsePostedAttachments(eleven.slice(0, 10))).toHaveLength(10);
});

test("an event's attachments must match what the home itself holds and read", () => {
  const png = { sha256: sha256(PNG_1X1), size: PNG_1X1.length, mediaType: "image/png", kind: "image" as const, width: 1, height: 1 };
  const facts = (sha: string) => sha === png.sha256 ? png : null;
  const att = attachmentOf({ sha256: png.sha256, name: "a.png", thumb: WEBP_1X1.toString("base64"), private: true }, png);
  expect(att).toEqual({ ...png, name: "a.png", thumb: WEBP_1X1.toString("base64"), private: true });
  expect(attachmentRejection([att], facts)).toBeNull();
  expect(attachmentRejection(undefined, facts)).toBeNull();
  expect(attachmentRejection([{ ...att, size: 1 }], facts)).toBe("attachment_mismatch");
  expect(attachmentRejection([{ ...att, mediaType: "image/jpeg" }], facts)).toBe("attachment_mismatch");
  expect(attachmentRejection([{ ...att, kind: "file" }], facts)).toBe("invalid_thumb");
  expect(attachmentRejection([{ ...att, width: 9 }], facts)).toBe("attachment_mismatch");
  expect(attachmentRejection([{ ...att, sha256: sha256(text("other")) }], facts)).toBe("blob_missing");
  expect(attachmentRejection([{ ...att, name: "../x" }], facts)).toBe("invalid_attachment_name");
  expect(attachmentRejection([{ ...att, extra: 1 }], facts)).toBe("invalid_attachments");
  expect(attachmentRejection([att, att], facts)).toBe("invalid_attachments");
  expect(attachmentRejection("nope", facts)).toBe("invalid_attachments");
  // A thumb on a file (not an image) is refused.
  const doc = { sha256: sha256(PDF), size: PDF.length, mediaType: "application/pdf", kind: "file" as const };
  expect(attachmentRejection([{ ...doc, name: "d.pdf", thumb: WEBP_1X1.toString("base64") }], s => s === doc.sha256 ? doc : null)).toBe("invalid_thumb");
  expect(attachmentOf({ sha256: doc.sha256, name: "d.pdf", thumb: WEBP_1X1.toString("base64") }, doc)).not.toHaveProperty("thumb");
});

test("file settings are bounded", () => {
  expect(checkFileSettings({ maxFileBytes: 1_000_000, quotaBytes: 5_000_000, retention: "30d" })).toEqual({ maxFileBytes: 1_000_000, quotaBytes: 5_000_000, retention: "30d" });
  expect(refusal(() => checkFileSettings({ maxFileBytes: 101 * 1024 * 1024 }))).toBe("invalid_files");
  expect(refusal(() => checkFileSettings({ maxFileBytes: 10 }))).toBe("invalid_files");
  expect(refusal(() => checkFileSettings({ quotaBytes: 20 * 1024 * 1024 * 1024 }))).toBe("invalid_files");
  expect(refusal(() => checkFileSettings({ retention: "1y" }))).toBe("invalid_files");
  expect(refusal(() => checkFileSettings({ other: 1 }))).toBe("invalid_files");
  expect(refusal(() => checkFileSettings(5))).toBe("invalid_files");
  expect(refusal(() => checkFileSettings({ maxFileBytes: 1.5 }))).toBe("invalid_files");
});

// ---- removal ------------------------------------------------------------------------------------------------------------------

const human = (accountId: string, role: "admin" | "member" = "member") => ({ ref: { kind: "human" as const, accountId }, handle: accountId, displayName: accountId, role, via: [], aliases: [], own: true, joinedSeq: 2 });
const state = { members: [human("alice", "admin"), human("bob"), human("carol")] } as unknown as GroupState;
const sha = sha256(PNG_1X1);
const posted = (author: GroupEvent["author"]): GroupEvent => ({ groupId: "g", seq: 5, eventId: "m", author, at: 1, type: "message.posted", body: { text: "", mentions: [], attachments: [{ sha256: sha, name: "a", mediaType: "image/png", size: 1, kind: "image" }] } } as GroupEvent);

test("who may remove a file: its poster (or the owner of the Agent that posted it) and admins", () => {
  const byBob = posted({ kind: "human", accountId: "bob" });
  const remove = (accountId: string, message: GroupEvent | null, extra: { sha256?: unknown; messageSeq?: unknown } = {}, already = false) =>
    fileRemovalRejection(state, message, already, { author: { kind: "human", accountId }, body: { sha256: sha, messageSeq: 5, ...extra } });
  expect(remove("bob", byBob)).toBeNull();
  expect(remove("alice", byBob)).toBeNull();
  expect(remove("carol", byBob)).toBe("not_poster");
  expect(remove("mallory", byBob)).toBe("not_member");
  expect(remove("bob", null)).toBe("attachment_not_found");
  expect(remove("bob", byBob, { sha256: sha256(text("other")) })).toBe("attachment_not_found");
  expect(remove("bob", byBob, { sha256: "zz" })).toBe("invalid_body");
  expect(remove("bob", byBob, {}, true)).toBe("already_removed");
  expect(remove("bob", { ...byBob, type: "message.deleted", body: { target: "m" } } as unknown as GroupEvent)).toBe("attachment_not_found");
  const byAgent = posted({ kind: "agent", ownerAccountId: "carol", agentId: "a1" });
  expect(remove("carol", byAgent)).toBeNull();
  expect(remove("bob", byAgent)).toBe("not_poster");
  expect(fileRemovalRejection(state, byBob, false, { author: { kind: "agent", ownerAccountId: "bob", agentId: "a" }, body: { sha256: sha, messageSeq: 5 } })).toBe("not_member");
  expect(fileRemovalRejection(state, byBob, false, { author: { kind: "system" }, body: { sha256: sha, messageSeq: 5 } })).toBe("not_member");
});

// ---- a run's attachments ------------------------------------------------------------------------------------------------------

const att = (n: number, over: Partial<Attachment> = {}): Attachment => ({ sha256: sha256(text(`f${n}`)), name: `file-${n}`, mediaType: "text/plain", size: 100, kind: "file", ...over });
const img = (n: number, over: Partial<Attachment> = {}): Attachment => att(n, { name: `pic-${n}.png`, mediaType: "image/png", kind: "image", width: 10, height: 20, ...over });
const win = (items: Array<[number, Attachment, boolean?]>): WindowAttachment[] => items.map(([seq, attachment, removed]) => ({ seq, attachment, removed: removed === true }));

test("a run is given images only when the model sees; otherwise each image is a line with its name and size", () => {
  const w = win([[3, img(1)], [4, img(2, { size: 9 * 1024 * 1024 })]]);
  const blind = planTurnAttachments(w, { vision: false });
  expect(blind.images).toEqual([]);
  expect(describeAttachment(w[0]!, blind.fates.get(`3:${w[0]!.attachment.sha256}`), false)).toBe("[image: pic-1.png, 10x20]");
  const sees = planTurnAttachments(w, { vision: true });
  expect(sees.images.map(item => item.seq)).toEqual([3]);
  expect(describeAttachment(w[1]!, sees.fates.get(`4:${w[1]!.attachment.sha256}`), false)).toBe("[image: pic-2.png, 10x20, too large to view]");
  expect(describeAttachment(w[0]!, sees.fates.get(`3:${w[0]!.attachment.sha256}`), false)).toContain("attached to this run as an image you can see");
  expect(describeAttachment(w[0]!, sees.fates.get(`3:${w[0]!.attachment.sha256}`), true)).toContain("not available");
});

test("under the run's limits the most recent attachments are kept and the older ones are named as left out", () => {
  const images = win(Array.from({ length: 10 }, (_, index) => [index + 1, img(index)] as [number, Attachment]));
  const plan = planTurnAttachments(images, { vision: true });
  expect(plan.images.map(item => item.seq)).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
  expect(plan.fates.get(`1:${images[0]!.attachment.sha256}`)).toEqual({ how: "text", reason: "image_limit" });
  expect(describeAttachment(images[0]!, plan.fates.get(`1:${images[0]!.attachment.sha256}`), false)).toContain("newer ones were kept");
  // Files: at most 8, 512 KiB each, 2 MiB in all.
  const files = win(Array.from({ length: 10 }, (_, index) => [index + 1, att(index)] as [number, Attachment]));
  expect(planTurnAttachments(files, { vision: false }).files.map(item => item.seq)).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
  const big = win([[1, att(1, { size: 26 * 1024 * 1024 })], [2, att(2, { size: 12 * 1024 * 1024 })], [3, att(3, { size: 12 * 1024 * 1024 })], [4, att(4, { size: 12 * 1024 * 1024 })], [5, att(5, { size: 12 * 1024 * 1024 })], [6, att(6, { size: 12 * 1024 * 1024 })], [7, att(7, { size: 12 * 1024 * 1024 })]]);
  const fit = planTurnAttachments(big, { vision: false });
  expect(fit.fates.get(`1:${big[0]!.attachment.sha256}`)).toEqual({ how: "text", reason: "file_too_large" });
  expect(fit.files.map(item => item.seq)).toEqual([3, 4, 5, 6, 7]);
  expect(fit.fates.get(`2:${big[1]!.attachment.sha256}`)).toEqual({ how: "text", reason: "file_limit" });
  expect(RUN_ATTACHMENT_LIMITS.filesTotalBytes).toBe(64 * 1024 * 1024);
  // The images together may be 20 MiB.
  const heavy = win([[1, img(1, { size: 8 * 1024 * 1024 })], [2, img(2, { size: 8 * 1024 * 1024 })], [3, img(3, { size: 8 * 1024 * 1024 })]]);
  expect(planTurnAttachments(heavy, { vision: true }).images.map(item => item.seq)).toEqual([2, 3]);
});

test("a removed attachment is never given and is shown as removed", () => {
  const w = win([[1, att(1), true], [2, img(2), true]]);
  const plan = planTurnAttachments(w, { vision: true });
  expect(plan.files).toEqual([]); expect(plan.images).toEqual([]);
  expect(describeAttachment(w[0]!, plan.fates.get(`1:${w[0]!.attachment.sha256}`), false)).toBe("[attachment removed: file-1]");
});

test("the window's attachments come from the messages the transcript shows, minus those removed before the grant; private ones are found by seq", () => {
  const a = att(1); const b = img(2, { private: true });
  const events = [
    { seq: 2, type: "message.posted", body: { text: "", mentions: [], attachments: [a] } },
    { seq: 3, type: "message.posted", body: { text: "x", mentions: [], attachments: [b] } },
    { seq: 4, type: "file.removed", body: { sha256: a.sha256, messageSeq: 2 } },
    { seq: 9, type: "message.posted", body: { text: "later", mentions: [], attachments: [att(9)] } },
  ] as unknown as GroupEvent[];
  expect(windowAttachments(events, 5, new Set([2, 3])).map(item => [item.seq, item.removed])).toEqual([[2, true], [3, false]]);
  expect(windowAttachments(events, 5, new Set([3])).map(item => item.seq)).toEqual([3]);
  expect(windowAttachments(events, 3, new Set([2, 3])).map(item => [item.seq, item.removed])).toEqual([[2, false], [3, false]]);
  expect([...privateAttachmentSeqs(events)]).toEqual([3]);
});

test("an external A2A Agent is given words only: images stay the text line of a model without vision, files are listed by name and are never handed over", () => {
  const w = win([[3, img(1)], [4, att(2)], [5, img(3), true]]);
  const plan = planTurnAttachments(w, { vision: false, external: true });
  expect(plan.images).toEqual([]);
  expect(plan.files).toEqual([]);
  expect(describeAttachment(w[0]!, plan.fates.get(`3:${w[0]!.attachment.sha256}`), false)).toBe("[image: pic-1.png, 10x20]");
  expect(describeAttachment(w[1]!, plan.fates.get(`4:${w[1]!.attachment.sha256}`), false)).toBe("[file: file-2, text/plain, 100 bytes; not sent to you: files of this room are not passed to an external Agent]");
  expect(describeAttachment(w[2]!, plan.fates.get(`5:${w[2]!.attachment.sha256}`), false)).toBe("[attachment removed: pic-3.png]");
  // Not external: the same file is handed over as before.
  expect(planTurnAttachments(w, { vision: false }).files.map(item => item.seq)).toEqual([4]);
});

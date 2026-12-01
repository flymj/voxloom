/**
 * Group chat G4: the pure rules of attachments. No I/O, no clock.
 *
 *  - {@link sniffMedia}: what bytes are, read from the bytes (magic numbers; text detection), never from a name or a client's claim.
 *  - {@link sanitizeName}: a file name safe to show, store and hand to a run.
 *  - {@link checkThumb}: the client-made WebP preview a message may carry.
 *  - {@link parsePostedAttachments}: the shape a client may send with a post.
 *  - {@link attachmentRejection}: the rules a home applies to the attachment list of an event it is asked to log.
 *  - {@link fileRemovalRejection}: who may remove an attachment.
 *  - {@link planTurnAttachments}: which attachments of the transcript window a run is given, under the run's limits.
 */
import { ATTACHMENT_LIMITS, FILE_RETENTIONS, FILE_SETTING_BOUNDS, GroupError, type Attachment, type FileRetention, type GroupEvent, type GroupFileSettings, type GroupState, type MemberRef } from "./model.ts";
import { humanHolder } from "./rules.ts";

// ---- sniffing ---------------------------------------------------------------------------------------------------------------

export interface Sniffed { mediaType: string; kind: "image" | "file"; width?: number; height?: number }
/** The most bytes of a blob the sniffer reads (a JPEG's size marker can follow a large EXIF block). */
export const SNIFF_HEAD_BYTES = 1024 * 1024;
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
const SIDE_MAX = 65_535;
const WEBP_SIDE_MAX = 16_383;

const startsWith = (bytes: Uint8Array, magic: readonly number[], at = 0): boolean => bytes.length >= at + magic.length && magic.every((value, index) => bytes[at + index] === value);
const ascii = (bytes: Uint8Array, at: number, text: string): boolean => bytes.length >= at + text.length && [...text].every((char, index) => bytes[at + index] === char.charCodeAt(0));
const u32be = (bytes: Uint8Array, at: number): number => ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0;
const u16be = (bytes: Uint8Array, at: number): number => (bytes[at]! << 8) | bytes[at + 1]!;
const u16le = (bytes: Uint8Array, at: number): number => bytes[at]! | (bytes[at + 1]! << 8);
const u24le = (bytes: Uint8Array, at: number): number => bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16);
const sane = (width: number, height: number, max: number): boolean => Number.isSafeInteger(width) && Number.isSafeInteger(height) && width >= 1 && height >= 1 && width <= max && height <= max;

/** The size a PNG's IHDR states (the signature, then a 13-byte IHDR chunk must follow at offset 8), or null. */
function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (!startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) || bytes.length < 24 || u32be(bytes, 8) !== 13 || !ascii(bytes, 12, "IHDR")) return null;
  const width = u32be(bytes, 16); const height = u32be(bytes, 20);
  return sane(width, height, SIDE_MAX) ? { width, height } : null;
}
function gifSize(bytes: Uint8Array): { width: number; height: number } | null {
  if ((!ascii(bytes, 0, "GIF87a") && !ascii(bytes, 0, "GIF89a")) || bytes.length < 10) return null;
  const width = u16le(bytes, 6); const height = u16le(bytes, 8);
  return sane(width, height, SIDE_MAX) ? { width, height } : null;
}
/** Walks the JPEG's markers to the first start-of-frame. Null when the stream is not a well-formed beginning of a JPEG. */
function jpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (!startsWith(bytes, [0xff, 0xd8, 0xff])) return null;
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    let marker = bytes[at + 1]!;
    while (marker === 0xff && at + 2 < bytes.length) { at += 1; marker = bytes[at + 1]!; }
    at += 2;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // standalone markers
    if (marker === 0xd9 || marker === 0xda) return null; // end of image / scan before any frame header
    if (at + 2 > bytes.length) return null;
    const length = u16be(bytes, at);
    if (length < 2) return null;
    const sof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (sof) {
      if (length < 8 || at + 7 > bytes.length) return null;
      const height = u16be(bytes, at + 3); const width = u16be(bytes, at + 5);
      return sane(width, height, SIDE_MAX) ? { width, height } : null;
    }
    at += length;
  }
  return null;
}
/** The size of a WebP (lossy `VP8 `, lossless `VP8L` or extended `VP8X`), or null. */
export function webpSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (!ascii(bytes, 0, "RIFF") || !ascii(bytes, 8, "WEBP") || bytes.length < 30) return null;
  const riff = bytes[4]! | (bytes[5]! << 8) | (bytes[6]! << 16) | (bytes[7]! * 2 ** 24);
  if (riff < 20) return null;
  let width: number; let height: number;
  if (ascii(bytes, 12, "VP8 ")) {
    if (!startsWith(bytes, [0x9d, 0x01, 0x2a], 23)) return null;
    width = u16le(bytes, 26) & 0x3fff; height = u16le(bytes, 28) & 0x3fff;
  } else if (ascii(bytes, 12, "VP8L")) {
    if (bytes[20] !== 0x2f) return null;
    const bits = (bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! * 2 ** 24)) >>> 0;
    width = (bits & 0x3fff) + 1; height = ((bits >>> 14) & 0x3fff) + 1;
  } else if (ascii(bytes, 12, "VP8X")) {
    width = u24le(bytes, 24) + 1; height = u24le(bytes, 27) + 1;
  } else return null;
  return sane(width, height, WEBP_SIDE_MAX) ? { width, height } : null;
}

/** Plain text: no NUL, well-formed UTF-8 (a cut multi-byte tail is allowed), and almost no control characters. */
function looksLikeText(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  const head = bytes.subarray(0, Math.min(bytes.length, 64 * 1024));
  let controls = 0;
  for (const byte of head) {
    if (byte === 0) return false;
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x0c) controls += 1;
  }
  if (controls > head.length / 100) return false;
  // Drop up to 3 bytes of a multi-byte sequence the head cut in half before decoding strictly.
  let end = head.length;
  for (let back = 1; back <= Math.min(3, end); back += 1) {
    const byte = head[end - back]!;
    if ((byte & 0xc0) === 0x80) continue;
    if (byte >= 0xc0) { const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2; if (back < need) end -= back; }
    break;
  }
  try { new TextDecoder("utf-8", { fatal: true }).decode(head.subarray(0, end)); return true; } catch { return false; }
}

/**
 * What `bytes` (the start of a blob, at most {@link SNIFF_HEAD_BYTES}) are. Magic numbers decide, in a fixed order, so a file that begins like one
 * type and carries another after it is the type of its beginning (a PNG header with a script behind it is a PNG; a PNG signature that is not a
 * well-formed PNG header is not an image at all). An image type needs a readable header with sane dimensions. SVG and HTML are text, never images.
 * Anything unknown is `application/octet-stream`. The name a client gave plays no part.
 */
export function sniffMedia(bytes: Uint8Array): Sniffed {
  const png = pngSize(bytes);
  if (png !== null) return { mediaType: "image/png", kind: "image", ...png };
  const jpeg = jpegSize(bytes);
  if (jpeg !== null) return { mediaType: "image/jpeg", kind: "image", ...jpeg };
  const gif = gifSize(bytes);
  if (gif !== null) return { mediaType: "image/gif", kind: "image", ...gif };
  const webp = webpSize(bytes);
  if (webp !== null) return { mediaType: "image/webp", kind: "image", ...webp };
  if (ascii(bytes, 0, "%PDF-")) return { mediaType: "application/pdf", kind: "file" };
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04]) || startsWith(bytes, [0x50, 0x4b, 0x05, 0x06])) return { mediaType: "application/zip", kind: "file" };
  if (looksLikeText(bytes)) return { mediaType: "text/plain", kind: "file" };
  return { mediaType: "application/octet-stream", kind: "file" };
}

// ---- names ------------------------------------------------------------------------------------------------------------------

/**
 * A file name safe to display, to store and to give to a run: no path separators, no control or bidirectional-override characters, no
 * leading dots or spaces, at most 255 characters. An empty result is `file`.
 */
export function sanitizeName(raw: string): string {
  const clean = raw.toWellFormed().normalize("NFC")
    .replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩﻿]/gu, "")
    .replace(/[\\/]+/gu, "_")
    .replace(/^[\s.]+/u, "").replace(/\s+$/u, "");
  const clipped = Array.from(clean).slice(0, ATTACHMENT_LIMITS.nameMaxChars).join("").replace(/\s+$/u, "");
  return clipped === "" || clipped === "." || clipped === ".." ? "file" : clipped;
}

// ---- thumbnails -------------------------------------------------------------------------------------------------------------

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
/** Whether `thumb` (base64) is a WebP of at most 48 KiB with sane dimensions (at most 1,024 on a side). The engine does not make thumbnails; it only refuses what is not one. */
export function checkThumb(thumb: unknown): "ok" | "thumb_invalid" | "thumb_too_large" {
  if (typeof thumb !== "string" || thumb === "" || !BASE64.test(thumb)) return "thumb_invalid";
  if (Math.floor(thumb.length / 4) * 3 > ATTACHMENT_LIMITS.thumbMaxBytes + 3) return "thumb_too_large";
  const bytes = Buffer.from(thumb, "base64");
  if (bytes.length > ATTACHMENT_LIMITS.thumbMaxBytes) return "thumb_too_large";
  const size = webpSize(bytes);
  return size === null || size.width > ATTACHMENT_LIMITS.thumbMaxSide || size.height > ATTACHMENT_LIMITS.thumbMaxSide ? "thumb_invalid" : "ok";
}

// ---- what a client sends ----------------------------------------------------------------------------------------------------

/** The attachment a client names in a post: the blob it uploaded, a name, an optional preview and the private mark. Everything else is the engine's reading of the blob. */
export interface AttachmentInput { sha256: string; name: string; thumb?: string; private?: boolean }
const SHA256 = new RegExp(ATTACHMENT_LIMITS.sha256Pattern, "u");
export const isSha256 = (value: unknown): value is string => typeof value === "string" && SHA256.test(value);

/** Parses the `attachments` of a post request (a list of {@link AttachmentInput}); refuses unknown keys, so a client cannot say what a blob is. */
export function parsePostedAttachments(value: unknown): AttachmentInput[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new GroupError("invalid_request", "invalid_attachments", "attachments must be a list.");
  if (value.length > ATTACHMENT_LIMITS.perMessageMax) throw new GroupError("invalid_request", "too_many_attachments", `A message has at most ${ATTACHMENT_LIMITS.perMessageMax} attachments.`);
  const seen = new Set<string>();
  return value.map((item, index): AttachmentInput => {
    const entry = item as Record<string, unknown> | null;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry) || Object.keys(entry).some(key => !["sha256", "name", "thumb", "private"].includes(key))) {
      throw new GroupError("invalid_request", "invalid_attachments", `attachments[${index}] must be {sha256, name, thumb?, private?}; the engine reads the type and size from the uploaded bytes.`);
    }
    if (!isSha256(entry.sha256)) throw new GroupError("invalid_request", "invalid_attachments", `attachments[${index}].sha256 must be 64 lowercase hex characters.`);
    if (seen.has(entry.sha256)) throw new GroupError("invalid_request", "duplicate_attachment", "The same file is attached twice to one message.");
    seen.add(entry.sha256);
    if (typeof entry.name !== "string" || entry.name.trim() === "") throw new GroupError("invalid_request", "invalid_attachments", `attachments[${index}].name must be a non-empty string.`);
    if (entry.private !== undefined && typeof entry.private !== "boolean") throw new GroupError("invalid_request", "invalid_attachments", `attachments[${index}].private must be a boolean.`);
    if (entry.thumb !== undefined) {
      const verdict = checkThumb(entry.thumb);
      if (verdict !== "ok") throw new GroupError("invalid_request", verdict, verdict === "thumb_too_large" ? `attachments[${index}].thumb is larger than ${ATTACHMENT_LIMITS.thumbMaxBytes} bytes.` : `attachments[${index}].thumb must be a base64 WebP of at most ${ATTACHMENT_LIMITS.thumbMaxSide} pixels a side.`);
    }
    return { sha256: entry.sha256, name: sanitizeName(entry.name), ...(entry.thumb === undefined ? {} : { thumb: entry.thumb as string }), ...(entry.private === true ? { private: true } : {}) };
  });
}

/** What the blob store knows of a held blob (the sniffed truth). */
export interface BlobFacts { sha256: string; size: number; mediaType: string; kind: "image" | "file"; width?: number; height?: number }

/** The full attachment of a post: the client's name, preview and mark, with the engine's reading of the blob. */
export function attachmentOf(input: AttachmentInput, facts: BlobFacts): Attachment {
  return {
    sha256: input.sha256, name: input.name, mediaType: facts.mediaType, size: facts.size, kind: facts.kind,
    ...(facts.width === undefined ? {} : { width: facts.width }), ...(facts.height === undefined ? {} : { height: facts.height }),
    ...(input.thumb === undefined || facts.kind !== "image" ? {} : { thumb: input.thumb }), ...(input.private === true ? { private: true } : {}),
  };
}

/**
 * Why a home refuses the attachment list of an event it is asked to log (a machine reason), or null: the shape, the sanitised name, the preview, and
 * that each blob is one the home holds with exactly the type, size and dimensions the event claims. `facts` answers for the home's own blob store.
 */
export function attachmentRejection(list: unknown, facts: (sha256: string) => BlobFacts | null): string | null {
  if (list === undefined) return null;
  if (!Array.isArray(list) || list.length > ATTACHMENT_LIMITS.perMessageMax) return "invalid_attachments";
  const seen = new Set<string>();
  for (const raw of list) {
    const item = raw as Partial<Attachment> | null;
    if (typeof item !== "object" || item === null || Array.isArray(item)) return "invalid_attachments";
    if (Object.keys(item).some(key => !["sha256", "name", "mediaType", "size", "kind", "width", "height", "thumb", "private"].includes(key))) return "invalid_attachments";
    if (!isSha256(item.sha256) || seen.has(item.sha256)) return "invalid_attachments";
    seen.add(item.sha256);
    if (typeof item.name !== "string" || item.name === "" || sanitizeName(item.name) !== item.name) return "invalid_attachment_name";
    if (item.private !== undefined && typeof item.private !== "boolean") return "invalid_attachments";
    if (item.thumb !== undefined && (item.kind !== "image" || checkThumb(item.thumb) !== "ok")) return "invalid_thumb";
    const known = facts(item.sha256);
    if (known === null) return "blob_missing";
    if (item.size !== known.size || item.mediaType !== known.mediaType || item.kind !== known.kind || item.width !== known.width || item.height !== known.height) return "attachment_mismatch";
  }
  return null;
}

// ---- limits -----------------------------------------------------------------------------------------------------------------

/** Validates a `settings.files` patch and returns it as the full change (or throws the reason). */
export function checkFileSettings(input: unknown): Partial<GroupFileSettings> {
  if (typeof input !== "object" || input === null || Array.isArray(input) || Object.keys(input).some(key => !["maxFileBytes", "quotaBytes", "retention"].includes(key))) {
    throw new GroupError("invalid_request", "invalid_files", "settings.files must be {maxFileBytes?, quotaBytes?, retention?}.");
  }
  const body = input as Record<string, unknown>;
  const out: Partial<GroupFileSettings> = {};
  for (const key of ["maxFileBytes", "quotaBytes"] as const) {
    const given = body[key];
    if (given === undefined) continue;
    const bounds = FILE_SETTING_BOUNDS[key];
    if (typeof given !== "number" || !Number.isSafeInteger(given) || given < bounds.min || given > bounds.max) throw new GroupError("invalid_request", "invalid_files", `settings.files.${key} must be an integer from ${bounds.min} to ${bounds.max} bytes.`);
    out[key] = given;
  }
  if (body.retention !== undefined) {
    if (!(FILE_RETENTIONS as readonly unknown[]).includes(body.retention)) throw new GroupError("invalid_request", "invalid_files", `settings.files.retention must be ${FILE_RETENTIONS.join(", ")}.`);
    out.retention = body.retention as FileRetention;
  }
  return out;
}

/** Both ways: `293.0 KiB (300001 bytes)`, so two numbers that round alike still differ in a message. */
export const exactBytes = (n: number): string => n >= 1024 ? `${fmtBytes(n)} (${n} bytes)` : fmtBytes(n);
export const fmtBytes = (n: number): string => n >= 1024 * 1024 ? `${(n / 1048576).toFixed(n % 1048576 === 0 ? 0 : 1)} MiB` : n >= 1024 ? `${(n / 1024).toFixed(n % 1024 === 0 ? 0 : 1)} KiB` : `${n} bytes`;

// ---- removal ----------------------------------------------------------------------------------------------------------------

/**
 * Why `file.removed` is refused now, or null: the message at `messageSeq` must be a `message.posted` of this group that carries `sha256`, not yet
 * removed, and the author must be the message's poster (for an Agent's message: a human of the Agent's owner) or an admin.
 */
export function fileRemovalRejection(state: GroupState, message: GroupEvent | null, alreadyRemoved: boolean, event: { author: MemberRef | { kind: "system" }; body: { sha256?: unknown; messageSeq?: unknown } }): string | null {
  const { author, body } = event;
  if (author.kind !== "human" || humanHolder(state.members, author.accountId) === undefined) return "not_member";
  if (!isSha256(body.sha256) || !Number.isSafeInteger(body.messageSeq)) return "invalid_body";
  if (message === null || message.type !== "message.posted" || !(message.body.attachments ?? []).some(item => item.sha256 === body.sha256)) return "attachment_not_found";
  if (alreadyRemoved) return "already_removed";
  const holder = humanHolder(state.members, author.accountId)!;
  if (holder.role === "admin") return null;
  const poster = message.author;
  if (poster.kind === "human") return humanHolder(state.members, poster.accountId) === holder ? null : "not_poster";
  if (poster.kind === "agent") return [holder.ref, ...holder.aliases].some(ref => ref.kind === "human" && ref.accountId === poster.ownerAccountId) ? null : "not_poster";
  return "not_poster";
}

// ---- what a run is given ----------------------------------------------------------------------------------------------------

/** The limits of one run's inbound files and images (disk snapshots up to 25 MiB each, 64 MiB total; vision images up to 8 MiB each, 20 MiB total). */
export interface RunAttachmentLimits { files: number; fileBytes: number; filesTotalBytes: number; images: number; imageBytes: number; imagesTotalBytes: number }
export const RUN_ATTACHMENT_LIMITS: RunAttachmentLimits = { files: 8, fileBytes: 25 * 1024 * 1024, filesTotalBytes: 64 * 1024 * 1024, images: 8, imageBytes: 8 * 1024 * 1024, imagesTotalBytes: 20 * 1024 * 1024 };

export interface WindowAttachment { seq: number; attachment: Attachment; removed: boolean; /** G5: the Agent owner's `files` control keeps this attachment of another person from the run. */ withheld?: boolean }
export type AttachmentFate =
  | { how: "image"; reason?: undefined }
  | { how: "file"; reason?: undefined }
  | { how: "text"; reason: "removed" | "withheld" | "no_vision" | "image_too_large" | "image_limit" | "file_too_large" | "file_limit" | "not_text_readable" | "not_sent" };
export interface TurnAttachmentPlan {
  /** Attachments to hand to the run, oldest first within their group. */
  images: WindowAttachment[];
  files: WindowAttachment[];
  /** Every attachment of the window with what happens to it (key `<seq>:<sha256>`). */
  fates: Map<string, AttachmentFate>;
}

/**
 * Chooses what a turn is given from the attachments of the messages in its window (oldest first in `window`). Images go as vision input only when
 * the Agent's model can see; otherwise, or when one is over the run's size or count limit, it stays a text line ("image: name, WxH"). Files go to the
 * run's inbound directory under the file count, size and total limits. When the limits bind, the most recent attachments are kept and the
 * older ones are left out, each stated by its fate. Removed attachments are never given.
 */
export function planTurnAttachments(window: readonly WindowAttachment[], options: { vision: boolean; limits?: RunAttachmentLimits; /** An external A2A Agent: it is given words only; files stay in the room and are listed by name. */ external?: boolean }): TurnAttachmentPlan {
  const limits = options.limits ?? RUN_ATTACHMENT_LIMITS;
  const fates = new Map<string, AttachmentFate>();
  const key = (item: WindowAttachment): string => `${item.seq}:${item.attachment.sha256}`;
  const images: WindowAttachment[] = []; const files: WindowAttachment[] = [];
  let imageCount = 0; let imageTotal = 0; let fileCount = 0; let fileTotal = 0;
  for (let index = window.length - 1; index >= 0; index -= 1) {
    const item = window[index]!;
    const { attachment } = item;
    if (item.removed) { fates.set(key(item), { how: "text", reason: "removed" }); continue; }
    if (item.withheld === true) { fates.set(key(item), { how: "text", reason: "withheld" }); continue; }
    if (attachment.kind === "image") {
      if (!options.vision) { fates.set(key(item), { how: "text", reason: "no_vision" }); continue; }
      if (attachment.size > limits.imageBytes || !(IMAGE_TYPES as readonly string[]).includes(attachment.mediaType)) { fates.set(key(item), { how: "text", reason: "image_too_large" }); continue; }
      if (imageCount >= limits.images || imageTotal + attachment.size > limits.imagesTotalBytes) { fates.set(key(item), { how: "text", reason: "image_limit" }); continue; }
      imageCount += 1; imageTotal += attachment.size; images.unshift(item); fates.set(key(item), { how: "image" });
      continue;
    }
    if (options.external === true) { fates.set(key(item), { how: "text", reason: "not_sent" }); continue; }
    if (attachment.size > limits.fileBytes) { fates.set(key(item), { how: "text", reason: "file_too_large" }); continue; }
    if (fileCount >= limits.files || fileTotal + attachment.size > limits.filesTotalBytes) { fates.set(key(item), { how: "text", reason: "file_limit" }); continue; }
    fileCount += 1; fileTotal += attachment.size; files.unshift(item); fates.set(key(item), { how: "file" });
  }
  return { images, files, fates };
}

/** The line a transcript shows for one attachment, by what the run is given. */
export function describeAttachment(item: WindowAttachment, fate: AttachmentFate | undefined, unavailable: boolean): string {
  const { attachment: a } = item;
  const size = fmtBytes(a.size);
  const dims = a.width !== undefined && a.height !== undefined ? `${a.width}x${a.height}` : null;
  if (fate?.how === "text" && fate.reason === "removed") return `[attachment removed: ${a.name}]`;
  if (fate?.how === "text" && fate.reason === "withheld") return `[${a.kind === "image" ? "image" : "file"}: ${a.name}; not given to you: your owner's setting for this group does not pass other people's ${a.kind === "image" ? "images" : "files"} to you]`;
  if (unavailable) return `[${a.kind === "image" ? "image" : "file"}: ${a.name}${dims === null ? "" : `, ${dims}`}, ${a.mediaType}, ${size}; the file is not available to you right now]`;
  if (a.kind === "image") {
    if (fate?.how === "image") return `[image: ${a.name}, ${dims ?? "?"}, ${a.mediaType}, ${size}; attached to this run as an image you can see]`;
    if (fate?.reason === "image_too_large") return `[image: ${a.name}, ${dims ?? "?"}, too large to view]`;
    if (fate?.reason === "image_limit") return `[image: ${a.name}, ${dims ?? "?"}; not shown, this run takes at most ${RUN_ATTACHMENT_LIMITS.images} images and newer ones were kept]`;
    return `[image: ${a.name}, ${dims ?? "?"}]`;
  }
  if (fate?.reason === "not_sent") return `[file: ${a.name}, ${a.mediaType}, ${size}; not sent to you: files of this room are not passed to an external Agent]`;
  if (fate?.how === "file") return `[file: ${a.name}, ${a.mediaType}, ${size}; placed in this run's inbound files]`;
  if (fate?.reason === "file_too_large") return `[file: ${a.name}, ${a.mediaType}, ${size}; not given to this run, files over ${fmtBytes(RUN_ATTACHMENT_LIMITS.fileBytes)} cannot be]`;
  return `[file: ${a.name}, ${a.mediaType}, ${size}; not given to this run, it takes at most ${RUN_ATTACHMENT_LIMITS.files} files (${fmtBytes(RUN_ATTACHMENT_LIMITS.filesTotalBytes)} in all) and newer ones were kept]`;
}

/** The attachments of the messages up to `upToSeq` the transcript shows, with whether a later `file.removed` took each away. */
export function windowAttachments(events: readonly GroupEvent[], upToSeq: number, shownSeqs: ReadonlySet<number>): WindowAttachment[] {
  const removed = new Set<string>();
  for (const event of events) if (event.type === "file.removed" && event.seq <= upToSeq) removed.add(`${event.body.messageSeq}:${event.body.sha256}`);
  const out: WindowAttachment[] = [];
  for (const event of events) {
    if (event.type !== "message.posted" || event.seq > upToSeq || !shownSeqs.has(event.seq)) continue;
    for (const attachment of event.body.attachments ?? []) out.push({ seq: event.seq, attachment, removed: removed.has(`${event.seq}:${attachment.sha256}`) });
  }
  return out;
}

/** The message seqs whose attachments are marked private (the G3 confidentiality gate's question). */
export const privateAttachmentSeqs = (events: readonly GroupEvent[]): Set<number> => new Set(events.flatMap(event => event.type === "message.posted" && (event.body.attachments ?? []).some(item => item.private === true) ? [event.seq] : []));

import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { join, resolve } from "node:path";

import type { RuntimeImageAttachment } from "../intake/intake-model.ts";
import { bestEffortFsync, publishFileExclusive } from "../storage/sqlite-mode.ts";

const MAX_IMAGES = 8;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_BASE64_LENGTH = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;
// Includes base64 expansion, JSON escaping, filenames, and the bounded inbox ID.
const MAX_SNAPSHOT_BYTES = 28 * 1024 * 1024;
const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === code;
}

/** Validate untrusted downloaded/stored images without placing their bytes in errors. */
export function validateInboundImages(
  images: readonly RuntimeImageAttachment[],
): readonly RuntimeImageAttachment[] {
  if (!Array.isArray(images) || images.length > MAX_IMAGES) {
    throw new Error("Inbound images exceed the attachment count limit");
  }
  let totalBytes = 0;
  return Object.freeze(Array.from(images, (image: unknown) => {
    if (typeof image !== "object" || image === null) throw new Error("Invalid inbound image");
    const { mime, filename, dataBase64 } = image as RuntimeImageAttachment;
    if (!IMAGE_MIMES.has(mime)) throw new Error("Unsupported inbound image type");
    if (typeof filename !== "string" || filename.length === 0 ||
        Buffer.byteLength(filename, "utf8") > 255 || /[\\/\u0000-\u001f\u007f]/u.test(filename)) {
      throw new Error("Invalid inbound image filename");
    }
    if (typeof dataBase64 !== "string" || dataBase64.length === 0 ||
        dataBase64.length > MAX_BASE64_LENGTH || dataBase64.length % 4 !== 0 ||
        /[^A-Za-z0-9+/=]/u.test(dataBase64)) {
      throw new Error("Invalid inbound image base64 or image size");
    }
    const bytes = Buffer.from(dataBase64, "base64");
    if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES || bytes.toString("base64") !== dataBase64) {
      throw new Error("Invalid inbound image base64 or image size");
    }
    totalBytes += bytes.length;
    if (totalBytes > MAX_TOTAL_BYTES) throw new Error("Inbound images exceed the total byte limit");
    return Object.freeze({ mime, filename, dataBase64 });
  }));
}

function snapshotName(inboxId: string): string {
  if (typeof inboxId !== "string" || inboxId.length === 0 || Buffer.byteLength(inboxId, "utf8") > 4096) {
    throw new Error("Invalid inbound image inbox ID");
  }
  return `${createHash("sha256").update(inboxId).digest("hex")}.json`;
}

function assertPrivate(info: Stats, directory: boolean): void {
  if ((directory ? !info.isDirectory() : !info.isFile()) ||
      (info.mode & 0o777) !== (directory ? 0o700 : 0o600) ||
      (typeof process.getuid === "function" && info.uid !== process.getuid())) {
    throw new Error("Unsafe inbound image snapshot permissions or file type");
  }
}

function snapshotDirectory(workspaceRoot: string, create: boolean): string | null {
  const root = resolve(workspaceRoot);
  let rootInfo: Stats;
  try {
    rootInfo = lstatSync(root);
  } catch (error) {
    if (!create && hasCode(error, "ENOENT")) return null;
    throw error;
  }
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    throw new Error("Unsafe inbound image workspace root");
  }
  const directory = join(realpathSync(root), ".inbound-images");
  if (create) {
    try {
      mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
    }
  }
  let info: Stats;
  try {
    info = lstatSync(directory);
  } catch (error) {
    if (!create && hasCode(error, "ENOENT")) return null;
    throw error;
  }
  assertPrivate(info, true);
  return directory;
}

function readSnapshot(directory: string, name: string, inboxId: string): readonly RuntimeImageAttachment[] | null {
  const path = join(directory, name);
  // Reject symlinks and special files. A crash after publication may leave a valid temporary hardlink.
  try {
    assertPrivate(lstatSync(path), false);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let text: string;
  try {
    const info = fstatSync(fd);
    assertPrivate(info, false);
    if (info.size > MAX_SNAPSHOT_BYTES) throw new Error("Inbound image snapshot exceeds the byte limit");
    // Bound allocation and reads even if another process changes the file after fstat.
    const buffer = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length !== info.size || fstatSync(fd).size !== info.size) {
      throw new Error("Inbound image snapshot changed while reading");
    }
    text = buffer.subarray(0, length).toString("utf8");
  } finally {
    closeSync(fd);
  }
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(text);
  } catch {
    // JSON.parse may include nearby base64 in its error message.
    throw new Error("Corrupt inbound image snapshot");
  }
  if (typeof snapshot !== "object" || snapshot === null) throw new Error("Invalid inbound image snapshot");
  const record = snapshot as { version?: unknown; inboxId?: unknown; images?: unknown };
  if (record.version !== 1 || record.inboxId !== inboxId) throw new Error("Invalid inbound image snapshot identity");
  return validateInboundImages(record.images as readonly RuntimeImageAttachment[]);
}

/** Null means no snapshot exists; corruption and unsafe paths must fail closed. */
export function readInboundImages(
  workspaceRoot: string,
  inboxId: string,
): readonly RuntimeImageAttachment[] | null {
  const name = snapshotName(inboxId);
  const directory = snapshotDirectory(workspaceRoot, false);
  return directory === null ? null : readSnapshot(directory, name, inboxId);
}

/** First snapshot wins. Identical retries are idempotent; changed content is a conflict. */
export function storeInboundImages(
  workspaceRoot: string,
  inboxId: string,
  images: readonly RuntimeImageAttachment[],
): readonly RuntimeImageAttachment[] {
  const name = snapshotName(inboxId);
  const validated = validateInboundImages(images);
  const directory = snapshotDirectory(workspaceRoot, true)!;
  const sameSnapshot = (existing: readonly RuntimeImageAttachment[]) => {
    if (JSON.stringify(existing) !== JSON.stringify(validated)) {
      throw new Error("Inbound image snapshot conflict");
    }
    return existing;
  };
  const existing = readSnapshot(directory, name, inboxId);
  if (existing !== null) return sameSnapshot(existing);

  const directoryFd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const temporary = join(directory, `.${name}.${randomUUID()}.tmp`);
  let created = false;
  let published = false;
  try {
    assertPrivate(fstatSync(directoryFd), true);
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    created = true;
    const payload = JSON.stringify({ version: 1, inboxId, images: validated });
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, payload, "utf8");
      bestEffortFsync(fd);
    } finally {
      closeSync(fd);
    }
    // Publish the complete file without replacing an existing snapshot (hard link, with O_CREAT|O_EXCL fallback).
    published = publishFileExclusive(temporary, join(directory, name), payload, 0o600);
  } finally {
    try {
      if (created) unlinkSync(temporary);
      bestEffortFsync(directoryFd);
    } finally {
      closeSync(directoryFd);
    }
  }
  if (published) return validated;
  const winner = readSnapshot(directory, name, inboxId);
  if (winner === null) throw new Error("Inbound image snapshot disappeared during publication");
  return sameSnapshot(winner);
}

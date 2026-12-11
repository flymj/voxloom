import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "node:fs";
import { join, resolve } from "node:path";

import type { RuntimeFileAttachment } from "../intake/intake-model.ts";
import { bestEffortFsync } from "../storage/sqlite-mode.ts";

const MAX_FILES = 8;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024;

export interface InboundFileBytes {
  filename: string;
  mime: string;
  bytes: Uint8Array;
}

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === code;
}

function safeFilename(filename: string, ordinal: number): string {
  const cleaned = filename.trim()
    .replace(/[\/\\\u0000-\u001f\u007f]/g, "_")
    .replace(/^\.+$/u, "_")
    .slice(0, 180);
  return cleaned === "" ? `file-${ordinal}.bin` : `${ordinal}-${cleaned}`;
}

export function validateInboundFiles(
  files: readonly InboundFileBytes[],
): readonly InboundFileBytes[] {
  if (!Array.isArray(files) || files.length === 0 || files.length > MAX_FILES) {
    throw new Error("Inbound files exceed the attachment count limit");
  }
  let totalBytes = 0;
  return Object.freeze(Array.from(files, (file: unknown) => {
    if (typeof file !== "object" || file === null) throw new Error("Invalid inbound file");
    const { filename, mime, bytes } = file as InboundFileBytes;
    if (typeof filename !== "string" || filename.length === 0 ||
        Buffer.byteLength(filename, "utf8") > 255 || /[\/\\\u0000-\u001f\u007f]/u.test(filename)) {
      throw new Error("Invalid inbound file filename");
    }
    if (typeof mime !== "string" || mime.length === 0 || mime.length > 100) {
      throw new Error("Invalid inbound file mime");
    }
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_FILE_BYTES) {
      throw new Error("Invalid inbound file size");
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_TOTAL_BYTES) throw new Error("Inbound files exceed the total byte limit");
    return Object.freeze({ filename, mime, bytes });
  }));
}

function manifestName(inboxId: string): string {
  if (typeof inboxId !== "string" || inboxId.length === 0 || Buffer.byteLength(inboxId, "utf8") > 4096) {
    throw new Error("Invalid inbound file inbox ID");
  }
  return createHash("sha256").update(inboxId).digest("hex");
}

function assertPrivate(info: Stats, directory: boolean): void {
  if ((directory ? !info.isDirectory() : !info.isFile()) ||
      (info.mode & 0o777) !== (directory ? 0o700 : 0o600) ||
      (typeof process.getuid === "function" && info.uid !== process.getuid())) {
    throw new Error("Unsafe inbound file store permissions or file type");
  }
}

function storeDirectory(workspaceRoot: string, create: boolean): string | null {
  const root = resolve(workspaceRoot);
  let rootInfo: Stats;
  try {
    rootInfo = lstatSync(root);
  } catch (error) {
    if (!create && hasCode(error, "ENOENT")) return null;
    throw error;
  }
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    throw new Error("Unsafe inbound file workspace root");
  }
  const directory = join(realpathSync(root), ".inbound-files");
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

function readManifest(directory: string, inboxId: string): RuntimeFileAttachment[] | null {
  const name = manifestName(inboxId);
  const manifestPath = join(directory, `${name}.json`);
  try {
    assertPrivate(lstatSync(manifestPath), false);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
  const fd = openSync(manifestPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let text: string;
  try {
    const info = fstatSync(fd);
    assertPrivate(info, false);
    if (info.size > MAX_MANIFEST_BYTES) throw new Error("Inbound file manifest exceeds the byte limit");
    const buffer = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length !== info.size || fstatSync(fd).size !== info.size) {
      throw new Error("Inbound file manifest changed while reading");
    }
    text = buffer.subarray(0, length).toString("utf8");
  } finally {
    closeSync(fd);
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch {
    throw new Error("Corrupt inbound file manifest");
  }
  if (typeof manifest !== "object" || manifest === null) throw new Error("Invalid inbound file manifest");
  const record = manifest as { version?: unknown; inboxId?: unknown; files?: unknown };
  if (record.version !== 1 || record.inboxId !== inboxId || !Array.isArray(record.files)) {
    throw new Error("Invalid inbound file manifest identity");
  }
  const blobDirectory = join(directory, name);
  assertPrivate(lstatSync(blobDirectory), true);
  return record.files.map((entry: unknown): RuntimeFileAttachment => {
    if (typeof entry !== "object" || entry === null) throw new Error("Invalid inbound file manifest entry");
    const item = entry as {
      filename?: unknown; mime?: unknown; sizeBytes?: unknown; sha256?: unknown; file?: unknown;
    };
    if (typeof item.filename !== "string" || typeof item.mime !== "string" ||
        typeof item.sizeBytes !== "number" || typeof item.sha256 !== "string" ||
        typeof item.file !== "string" || /[\/\\]/u.test(item.file)) {
      throw new Error("Invalid inbound file manifest entry");
    }
    const path = join(blobDirectory, item.file);
    const info = lstatSync(path);
    assertPrivate(info, false);
    if (info.size !== item.sizeBytes) throw new Error("Inbound file size differs from manifest");
    return Object.freeze({
      filename: item.filename,
      mime: item.mime,
      sizeBytes: item.sizeBytes,
      sha256: item.sha256,
      path,
    });
  });
}

/** Null means no snapshot exists; corruption and unsafe paths must fail closed. */
export function readInboundFiles(
  workspaceRoot: string,
  inboxId: string,
): readonly RuntimeFileAttachment[] | null {
  const directory = storeDirectory(workspaceRoot, false);
  return directory === null ? null : readManifest(directory, inboxId);
}

function writePrivate(path: string, data: Uint8Array): void {
  const temporary = `${path}.tmp-${process.pid}`;
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    writeSync(fd, data);
    bestEffortFsync(fd);
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
}

/** First snapshot wins. Identical retries are idempotent; changed content is a conflict. */
export function storeInboundFiles(
  workspaceRoot: string,
  inboxId: string,
  files: readonly InboundFileBytes[],
): readonly RuntimeFileAttachment[] {
  const validated = validateInboundFiles(files);
  const name = manifestName(inboxId);
  const directory = storeDirectory(workspaceRoot, true);
  if (directory === null) throw new Error("Inbound file workspace root is unavailable");
  const manifestPath = join(directory, `${name}.json`);
  try {
    assertPrivate(lstatSync(manifestPath), false);
    return readManifest(directory, inboxId) ?? [];
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
  const blobDirectory = join(directory, name);
  try {
    mkdirSync(blobDirectory, { mode: 0o700 });
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
  }
  assertPrivate(lstatSync(blobDirectory), true);
  const entries: Record<string, unknown>[] = [];
  const attachments: RuntimeFileAttachment[] = [];
  validated.forEach((file, index) => {
    const stored = safeFilename(file.filename, index + 1);
    const blobPath = join(blobDirectory, stored);
    const sha256 = createHash("sha256").update(Buffer.from(file.bytes)).digest("hex");
    writePrivate(blobPath, file.bytes);
    entries.push({
      filename: file.filename,
      mime: file.mime,
      sizeBytes: file.bytes.byteLength,
      sha256,
      file: stored,
    });
    attachments.push(Object.freeze({
      filename: file.filename,
      mime: file.mime,
      sizeBytes: file.bytes.byteLength,
      sha256,
      path: blobPath,
    }));
  });
  const manifest = JSON.stringify({ version: 1, inboxId, files: entries });
  try {
    writePrivate(manifestPath, Buffer.from(manifest, "utf8"));
  } catch (error) {
    for (const entry of entries) {
      try {
        unlinkSync(join(blobDirectory, String(entry.file)));
      } catch {
        // Best-effort cleanup; the manifest publication is the atomic step.
      }
    }
    throw error;
  }
  return Object.freeze(attachments);
}
const PERSONAL_INBOUND_DIR = "personal-inbound-files";
const SAFE_SEGMENT = /[^A-Za-z0-9_-]/gu;

/**
 * Host-owned snapshot root of one private-task inbox: `<dataRoot>/personal-inbound-files/<account>/<inbox>`, mode 0700 at
 * every level. Pass it as the `workspaceRoot` of the store functions above.
 */
export function personalInboundFilesDirectory(dataRoot: string, accountId: string, inboxId: string): string {
  let directory = resolve(dataRoot);
  for (const segment of [PERSONAL_INBOUND_DIR, accountId.replace(SAFE_SEGMENT, "_") || "_", inboxId.replace(SAFE_SEGMENT, "_") || "_"]) {
    directory = join(directory, segment);
    try {
      mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
    }
  }
  return directory;
}

/** Removes inbox snapshot directories not touched for `maxAgeMs`; empty account directories go with them. Returns the count removed. */
export function prunePersonalInboundFiles(dataRoot: string, now: number, maxAgeMs = 7 * 24 * 60 * 60 * 1000): number {
  const root = join(resolve(dataRoot), PERSONAL_INBOUND_DIR);
  let removed = 0;
  let accounts: string[];
  try { accounts = readdirSync(root); } catch { return 0; }
  for (const account of accounts) {
    const accountDir = join(root, account);
    try {
      const info = lstatSync(accountDir);
      if (!info.isDirectory() || info.isSymbolicLink()) continue;
      for (const inbox of readdirSync(accountDir)) {
        const inboxDir = join(accountDir, inbox);
        const inboxInfo = lstatSync(inboxDir);
        if (!inboxInfo.isDirectory() || inboxInfo.isSymbolicLink() || inboxInfo.mtimeMs > now - maxAgeMs) continue;
        rmSync(inboxDir, { recursive: true, force: true });
        removed += 1;
      }
      if (readdirSync(accountDir).length === 0) rmdirSync(accountDir);
    } catch {
      // One damaged entry never blocks the others; the next hourly pass retries.
    }
  }
  return removed;
}

/** Read-only counterpart of {@link personalInboundFilesDirectory}: never creates directories; null when no snapshot exists. */
export function readPersonalInboundFiles(dataRoot: string, accountId: string, inboxId: string): readonly RuntimeFileAttachment[] | null {
  const directory = join(resolve(dataRoot), PERSONAL_INBOUND_DIR, accountId.replace(SAFE_SEGMENT, "_") || "_", inboxId.replace(SAFE_SEGMENT, "_") || "_");
  try { return readInboundFiles(directory, inboxId); } catch { return null; }
}

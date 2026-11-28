/**
 * Account-scoped binary upload staging store for `POST /uploads` (Agent API v1).
 *
 * Files are streamed/written atomically with mode 0600 into `<root>/uploads/<userKey>/<uploadId>` plus a small JSON
 * sidecar. Uploads stay available for idempotent `POST /runs` retries until their TTL expires, and are read/verified
 * by sha256 when bound into a run's read-only inbound snapshot directory (`inbound-file-store.ts`).
 */
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

export const RUN_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;
export const RUN_UPLOADS_MAX_PER_RUN = 8;
export const RUN_UPLOADS_MAX_TOTAL = 64 * 1024 * 1024;
const DEFAULT_TTL_MS = 60 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MEDIA_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/iu;

export interface StagedUploadMeta {
  uploadId: string;
  name: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
  createdAt: number;
}

export class RunUploadError extends Error {
  constructor(
    readonly code: "invalid_request" | "payload_too_large" | "not_found" | "unavailable",
    message: string,
  ) {
    super(message);
    this.name = "RunUploadError";
  }
}

function userKey(userId: string): string {
  return /^[A-Za-z0-9_-]{1,100}$/.test(userId)
    ? userId
    : createHash("sha256").update(userId).digest("hex");
}

function writeAtomic(path: string, bytes: Uint8Array): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    let offset = 0;
    while (offset < bytes.byteLength) offset += writeSync(fd, bytes, offset, bytes.byteLength - offset);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
  chmodSync(path, 0o600);
}

export function sanitizeUploadFilename(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "." || trimmed === ".." || Buffer.byteLength(trimmed, "utf8") > 255) {
    throw new RunUploadError("invalid_request", "X-Filename must be 1-255 UTF-8 bytes.");
  }
  if (/[\/\\\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw new RunUploadError("invalid_request", "X-Filename must not contain path separators or control characters.");
  }
  return trimmed;
}

export function normalizeUploadMediaType(raw: string | null | undefined): string {
  const base = (raw ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (base === "") return "application/octet-stream";
  if (base.length > 128 || !MEDIA_TYPE_RE.test(base)) {
    throw new RunUploadError("invalid_request", "Content-Type must be a valid MIME type.");
  }
  return base;
}

export class RunUploadStore {
  readonly #root: string;
  readonly #ttlMs: number;
  readonly #now: () => number;

  constructor(root: string, options: { ttlMs?: number; now?: () => number } = {}) {
    this.#root = root;
    this.#ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.#now = options.now ?? (() => Date.now());
  }

  #userDir(userId: string, create: boolean): string {
    const dir = join(this.#root, userKey(userId));
    if (!create) return dir;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const target of [this.#root, dir]) {
      const info = lstatSync(target);
      if (info.isSymbolicLink() || !info.isDirectory()) throw new RunUploadError("unavailable", "Upload storage directory is unsafe.");
      chmodSync(target, 0o700);
    }
    return dir;
  }

  stage(userId: string, input: { name: string; mediaType?: string | null; bytes: Uint8Array }): StagedUploadMeta {
    if (userId === "") throw new RunUploadError("invalid_request", "Account is required.");
    const name = sanitizeUploadFilename(input.name);
    const mediaType = normalizeUploadMediaType(input.mediaType);
    if (!(input.bytes instanceof Uint8Array) || input.bytes.byteLength === 0) {
      throw new RunUploadError("invalid_request", "Uploaded file must not be empty.");
    }
    if (input.bytes.byteLength > RUN_UPLOAD_MAX_BYTES) {
      throw new RunUploadError("payload_too_large", `Uploaded file exceeds the ${Math.round(RUN_UPLOAD_MAX_BYTES / (1024 * 1024))} MiB limit.`);
    }
    this.sweep(userId);
    const dir = this.#userDir(userId, true);
    const uploadId = randomUUID();
    const sha256 = createHash("sha256").update(input.bytes).digest("hex");
    const createdAt = this.#now();
    const meta: StagedUploadMeta = {
      uploadId,
      name,
      mediaType,
      sizeBytes: input.bytes.byteLength,
      sha256,
      createdAt,
    };
    writeAtomic(join(dir, uploadId), input.bytes);
    writeAtomic(join(dir, `${uploadId}.meta.json`), Buffer.from(JSON.stringify(meta), "utf8"));
    return meta;
  }

  read(userId: string, uploadId: string): { meta: StagedUploadMeta; bytes: Uint8Array } {
    if (!UUID_RE.test(uploadId)) throw new RunUploadError("not_found", "Uploaded file not found or expired.");
    const dir = this.#userDir(userId, false);
    const metaPath = join(dir, `${uploadId}.meta.json`);
    const dataPath = join(dir, uploadId);
    let meta: StagedUploadMeta;
    try {
      const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<StagedUploadMeta>;
      if (
        parsed.uploadId !== uploadId
        || typeof parsed.name !== "string"
        || typeof parsed.mediaType !== "string"
        || typeof parsed.sizeBytes !== "number"
        || typeof parsed.sha256 !== "string"
        || typeof parsed.createdAt !== "number"
      ) {
        throw new Error("corrupt");
      }
      meta = parsed as StagedUploadMeta;
    } catch {
      throw new RunUploadError("not_found", "Uploaded file not found or expired.");
    }
    if (this.#now() - meta.createdAt > this.#ttlMs) {
      this.#unlink(metaPath);
      this.#unlink(dataPath);
      throw new RunUploadError("not_found", "Uploaded file expired; attach it again.");
    }
    let fd: number;
    try {
      fd = openSync(dataPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      throw new RunUploadError("not_found", "Uploaded file not found or expired.");
    }
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size !== meta.sizeBytes || info.size > RUN_UPLOAD_MAX_BYTES) {
        throw new RunUploadError("unavailable", "Uploaded file is corrupt.");
      }
      const buffer = Buffer.alloc(meta.sizeBytes);
      let length = 0;
      while (length < buffer.length) {
        const read = readSync(fd, buffer, length, buffer.length - length, null);
        if (read === 0) break;
        length += read;
      }
      if (length !== meta.sizeBytes || createHash("sha256").update(buffer).digest("hex") !== meta.sha256) {
        throw new RunUploadError("unavailable", "Uploaded file integrity check failed.");
      }
      return { meta, bytes: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength) };
    } finally {
      closeSync(fd);
    }
  }

  sweep(userId: string): void {
    const dir = this.#userDir(userId, false);
    let entries: string[];
    try { entries = readdirSync(dir); } catch { return; }
    const cutoff = this.#now() - this.#ttlMs;
    for (const entry of entries) {
      if (!entry.endsWith(".meta.json")) continue;
      const metaPath = join(dir, entry);
      try {
        const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as { uploadId?: string; createdAt?: number };
        if (typeof parsed.createdAt !== "number" || parsed.createdAt < cutoff) {
          this.#unlink(metaPath);
          if (typeof parsed.uploadId === "string" && UUID_RE.test(parsed.uploadId)) {
            this.#unlink(join(dir, parsed.uploadId));
          }
        }
      } catch {
        this.#unlink(metaPath);
      }
    }
  }

  #unlink(path: string): void {
    try { unlinkSync(path); } catch { /* best effort */ }
  }
}

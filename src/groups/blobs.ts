/**
 * Group chat G4: the blob store of one engine. A blob is a file named by its SHA-256, kept at `<root>/<groupId>/blobs/<sha256>` (mode 0600, directory
 * 0700), written atomically (a partial upload lives in `.part-<sha256>` and is renamed only after its hash matched) and described by one row of the
 * engine's group database (`group_blobs`: what the bytes were sniffed to be, when stored, whether held, removed or expired).
 *
 * Authority is not decided here: the service checks that the caller is a member of the group before it asks the store anything, and the store
 * never takes a path from a caller (group id and hash are validated and the path is built from them).
 *
 * Upload is resumable: a request carries a byte range of the blob (`start`, `total`); `start` must equal what the store already received (`0` starts
 * over). The last range completes the blob: the hash must match the name, the bytes are sniffed ({@link sniffMedia}) and only then does the blob exist.
 */
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync, truncateSync, unlinkSync, readdirSync } from "node:fs";
import { open as openFile } from "node:fs/promises";
import { join } from "node:path";
import { exactBytes, fmtBytes, isSha256, SNIFF_HEAD_BYTES, sniffMedia, type BlobFacts } from "./attachments.ts";
import { GroupError } from "./model.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS group_blobs(
  group_id TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL, media_type TEXT NOT NULL, kind TEXT NOT NULL, width INTEGER, height INTEGER,
  stored_at INTEGER NOT NULL, state TEXT NOT NULL, state_at INTEGER NOT NULL, PRIMARY KEY(group_id, sha256));
`;

/** The most bytes one upload request may carry (a larger file is sent in ranges). */
export const BLOB_CHUNK_MAX_BYTES = 8 * 1024 * 1024;
/** A partial upload nobody continued for this long is deleted. */
export const PARTIAL_MAX_AGE_MS = 24 * 3_600_000;
/** An uploaded blob no message references is deleted after this long. */
export const ORPHAN_GRACE_MS = 24 * 3_600_000;

export type BlobState = "held" | "removed" | "expired";
export interface BlobRow extends BlobFacts { storedAt: number; state: BlobState; stateAt: number }
export interface ReceiveInput {
  /** Offset of this range in the blob. */
  start: number;
  /** The blob's whole size. */
  total: number;
  /** The range's bytes. */
  body: ReadableStream<Uint8Array> | Uint8Array | null;
  limits: { maxFileBytes: number; quotaBytes: number };
}
export type ReceiveResult = { state: "complete"; blob: BlobRow; replayed: boolean } | { state: "partial"; received: number };

interface Row { group_id: string; sha256: string; size: number; media_type: string; kind: string; width: number | null; height: number | null; stored_at: number; state: string; state_at: number }
const rowOf = (row: Row): BlobRow => ({ sha256: row.sha256, size: row.size, mediaType: row.media_type, kind: row.kind as "image" | "file", ...(row.width === null ? {} : { width: row.width }), ...(row.height === null ? {} : { height: row.height }), storedAt: row.stored_at, state: row.state as BlobState, stateAt: row.state_at });
const GROUP_ID = /^[A-Za-z0-9_-]{26}$/u;

export class GroupBlobs {
  readonly #root: string;
  readonly #db: Database;
  readonly #now: () => number;
  readonly #locks = new Map<string, Promise<unknown>>();

  constructor(options: { root: string; db: Database; now?: () => number }) {
    this.#root = options.root;
    this.#db = options.db;
    this.#now = options.now ?? Date.now;
    this.#db.exec(SCHEMA);
  }

  #dir(groupId: string): string {
    if (!GROUP_ID.test(groupId)) throw new GroupError("not_found", "group_not_found", "Group not found.");
    return join(this.#root, groupId, "blobs");
  }
  #ensureDir(groupId: string): string {
    const dir = this.#dir(groupId);
    mkdirSync(join(this.#root, groupId), { recursive: true, mode: 0o700 });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }
  #check(groupId: string, sha256: string): void {
    this.#dir(groupId);
    if (!isSha256(sha256)) throw new GroupError("invalid_request", "invalid_sha256", "The blob name must be the 64 lowercase hex characters of its SHA-256.");
  }
  /** Runs `task` after every earlier task of the same blob (uploads of one hash never interleave). */
  async #serial<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.#locks.set(key, next);
    try { return await next; } finally { if (this.#locks.get(key) === next) this.#locks.delete(key); }
  }

  path(groupId: string, sha256: string): string { this.#check(groupId, sha256); return join(this.#dir(groupId), sha256); }
  #partPath(groupId: string, sha256: string): string { return join(this.#dir(groupId), `.part-${sha256}`); }

  /** The row of a blob in any state, or null. */
  row(groupId: string, sha256: string): BlobRow | null {
    this.#check(groupId, sha256);
    const row = this.#db.query("SELECT * FROM group_blobs WHERE group_id=? AND sha256=?").get(groupId, sha256) as Row | null;
    return row === null ? null : rowOf(row);
  }
  /** What a held blob is (null when it is not held here, or its file is gone). */
  facts(groupId: string, sha256: string): BlobFacts | null {
    const row = this.row(groupId, sha256);
    if (row === null || row.state !== "held" || !existsSync(this.path(groupId, sha256))) return null;
    return { sha256: row.sha256, size: row.size, mediaType: row.mediaType, kind: row.kind, ...(row.width === undefined ? {} : { width: row.width }), ...(row.height === undefined ? {} : { height: row.height }) };
  }
  /** Bytes of the partial upload of `sha256` (0 when there is none). */
  partial(groupId: string, sha256: string): number {
    this.#check(groupId, sha256);
    try { return statSync(this.#partPath(groupId, sha256)).size; } catch { return 0; }
  }
  /** Bytes the group's held blobs take here. */
  usedBytes(groupId: string): number {
    this.#dir(groupId);
    return (this.#db.query("SELECT COALESCE(SUM(size),0) AS n FROM group_blobs WHERE group_id=? AND state='held'").get(groupId) as { n: number }).n;
  }
  held(groupId: string): BlobRow[] {
    this.#dir(groupId);
    return (this.#db.query("SELECT * FROM group_blobs WHERE group_id=? AND state='held' ORDER BY stored_at, sha256").all(groupId) as Row[]).map(rowOf);
  }

  /** Receives one range of a blob. Throws {@link GroupError}: `file_too_large`, `group_quota_exceeded`, `offset_mismatch`, `chunk_too_large`, `hash_mismatch`. */
  async receive(groupId: string, sha256: string, input: ReceiveInput): Promise<ReceiveResult> {
    this.#check(groupId, sha256);
    return await this.#serial(`${groupId}/${sha256}`, () => this.#receive(groupId, sha256, input));
  }

  async #receive(groupId: string, sha256: string, input: ReceiveInput): Promise<ReceiveResult> {
    const { start, total, limits } = input;
    if (!Number.isSafeInteger(total) || total < 1) throw new GroupError("invalid_request", "invalid_range", "The blob's total size must be a positive integer.");
    if (!Number.isSafeInteger(start) || start < 0 || start >= total) throw new GroupError("invalid_request", "invalid_range", "The range starts outside the blob.");
    const existing = this.row(groupId, sha256);
    if (existing !== null && existing.state === "held" && existsSync(this.path(groupId, sha256))) {
      await drain(input.body);
      return { state: "complete", blob: existing, replayed: true };
    }
    if (total > limits.maxFileBytes) throw new GroupError("payload_too_large", "file_too_large", `This file is ${exactBytes(total)}; the limit for one file in this group is ${exactBytes(limits.maxFileBytes)}.`, { size: total, maxFileBytes: limits.maxFileBytes });
    const used = this.usedBytes(groupId);
    if (used + total > limits.quotaBytes) throw new GroupError("payload_too_large", "group_quota_exceeded", `This group holds ${exactBytes(used)} of its ${exactBytes(limits.quotaBytes)} quota; ${exactBytes(total)} more does not fit.`, { size: total, usedBytes: used, quotaBytes: limits.quotaBytes });
    const dir = this.#ensureDir(groupId);
    void dir;
    const part = this.#partPath(groupId, sha256);
    const have = this.partial(groupId, sha256);
    if (start !== 0 && start !== have) throw new GroupError("revision_conflict", "offset_mismatch", `The upload has ${have} bytes; continue at that offset (or start again at 0).`, { received: have });
    const handle = await openFile(part, start === 0 ? "w" : "a", 0o600);
    let received = start;
    try {
      const chunk = input.body;
      if (chunk instanceof Uint8Array) {
        if (chunk.byteLength > BLOB_CHUNK_MAX_BYTES) throw new GroupError("payload_too_large", "chunk_too_large", `One request carries at most ${fmtBytes(BLOB_CHUNK_MAX_BYTES)}; send the blob in ranges.`, { chunkMaxBytes: BLOB_CHUNK_MAX_BYTES });
        await handle.write(chunk); received += chunk.byteLength;
      } else if (chunk !== null) {
        const reader = chunk.getReader();
        let sent = 0;
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          sent += next.value.byteLength;
          if (sent > BLOB_CHUNK_MAX_BYTES) { await reader.cancel().catch(() => undefined); throw new GroupError("payload_too_large", "chunk_too_large", `One request carries at most ${fmtBytes(BLOB_CHUNK_MAX_BYTES)}; send the blob in ranges.`, { chunkMaxBytes: BLOB_CHUNK_MAX_BYTES }); }
          if (received + next.value.byteLength > total) { await reader.cancel().catch(() => undefined); throw new GroupError("invalid_request", "range_overruns_total", "The range is longer than the blob's declared size.", { received: start }); }
          await handle.write(next.value); received += next.value.byteLength;
        }
      }
    } catch (error) {
      await handle.close().catch(() => undefined);
      // What a failed request wrote is cut back to the last agreed offset, so the client's next attempt at `start` still lines up.
      try { if (start === 0 || have === 0) unlinkQuiet(part); else truncateSync(part, have); } catch { /* the part may not exist */ }
      throw error;
    }
    await handle.close();
    if (received > total) { unlinkQuiet(part); throw new GroupError("invalid_request", "range_overruns_total", "The range is longer than the blob's declared size.", { received: 0 }); }
    if (received < total) return { state: "partial", received };
    const digest = await hashFile(part);
    if (digest !== sha256) { unlinkQuiet(part); throw new GroupError("invalid_request", "hash_mismatch", "The bytes received do not match the SHA-256 in the blob's name; nothing was stored. Upload again.", { received: 0 }); }
    const sniffed = sniffMedia(readHead(part));
    const final = this.path(groupId, sha256);
    try { chmodSync(part, 0o600); } catch { /* best effort */ }
    renameSync(part, final);
    const now = this.#now();
    this.#db.query(`INSERT INTO group_blobs(group_id,sha256,size,media_type,kind,width,height,stored_at,state,state_at) VALUES(?,?,?,?,?,?,?,?, 'held', ?)
      ON CONFLICT(group_id,sha256) DO UPDATE SET size=excluded.size, media_type=excluded.media_type, kind=excluded.kind, width=excluded.width, height=excluded.height, stored_at=excluded.stored_at, state='held', state_at=excluded.state_at`)
      .run(groupId, sha256, total, sniffed.mediaType, sniffed.kind, sniffed.width ?? null, sniffed.height ?? null, now, now);
    return { state: "complete", blob: this.row(groupId, sha256)!, replayed: false };
  }

  /** Reads a range of a held blob: `[start, end]` inclusive. */
  async readRange(groupId: string, sha256: string, start: number, end: number): Promise<Uint8Array> {
    const handle = await openFile(this.path(groupId, sha256), "r");
    try {
      const buffer = new Uint8Array(end - start + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      return buffer.subarray(0, bytesRead);
    } finally { await handle.close(); }
  }
  /** The whole blob (callers bound the size first: a run's files and images are small). */
  async readAll(groupId: string, sha256: string): Promise<Uint8Array> {
    const facts = this.facts(groupId, sha256);
    if (facts === null) throw new GroupError("not_found", "blob_not_found", "The blob is not held here.");
    return facts.size === 0 ? new Uint8Array() : await this.readRange(groupId, sha256, 0, facts.size - 1);
  }

  /** Deletes the bytes and keeps a tombstone (`removed`: a person took it away, `expired`: retention). A tombstone is no quota. */
  remove(groupId: string, sha256: string, state: "removed" | "expired"): boolean {
    this.#check(groupId, sha256);
    unlinkQuiet(this.path(groupId, sha256));
    unlinkQuiet(this.#partPath(groupId, sha256));
    const row = this.row(groupId, sha256);
    if (row === null) return false;
    this.#db.query("UPDATE group_blobs SET state=?, state_at=? WHERE group_id=? AND sha256=?").run(state, this.#now(), groupId, sha256);
    return row.state === "held";
  }
  /** Deletes a blob with no tombstone (an upload nothing referenced). */
  forget(groupId: string, sha256: string): void {
    this.#check(groupId, sha256);
    unlinkQuiet(this.path(groupId, sha256));
    unlinkQuiet(this.#partPath(groupId, sha256));
    this.#db.query("DELETE FROM group_blobs WHERE group_id=? AND sha256=?").run(groupId, sha256);
  }
  /** The group is gone: the whole blob directory and every row. */
  removeGroup(groupId: string): void {
    this.#dir(groupId);
    rmSync(join(this.#root, groupId, "blobs"), { recursive: true, force: true });
    this.#db.query("DELETE FROM group_blobs WHERE group_id=?").run(groupId);
  }
  /** Deletes partial uploads nobody continued. */
  sweepPartials(groupId: string, olderThanMs = PARTIAL_MAX_AGE_MS): number {
    const dir = this.#dir(groupId);
    let removed = 0;
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { return 0; }
    for (const name of names) {
      if (!name.startsWith(".part-")) continue;
      try { if (Date.now() - statSync(join(dir, name)).mtimeMs > olderThanMs) { unlinkSync(join(dir, name)); removed += 1; } } catch { /* raced */ }
    }
    return removed;
  }
}

const unlinkQuiet = (path: string): void => { try { unlinkSync(path); } catch { /* absent */ } };

async function drain(body: ReceiveInput["body"]): Promise<void> {
  if (body === null || body instanceof Uint8Array) return;
  await body.cancel().catch(() => undefined);
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  const handle = await openFile(path, "r");
  try {
    const buffer = new Uint8Array(1024 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally { await handle.close(); }
  return hash.digest("hex");
}

function readHead(path: string): Uint8Array {
  const fd = openSync(path, "r");
  try {
    const buffer = new Uint8Array(SNIFF_HEAD_BYTES);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead);
  } finally { closeSync(fd); }
}

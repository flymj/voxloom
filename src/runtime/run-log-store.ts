import { createHash, randomUUID } from "node:crypto";
import {
  accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync,
  openSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { z } from "zod";
import { redactRunLogText, RunLogRedactor, type RedactorEvent } from "./run-log-redactor.ts";
import { bestEffortFsync } from "../storage/sqlite-mode.ts";

export interface RunLogIdentity {
  provider: string; installationId: string; bindingEpoch: number;
  agentId: string; taskId: string; runId: string; attemptId?: string;
}
export interface CaptureEvent {
  source: string; eventId: string; callId?: string;
  stream: "stdout" | "stderr" | "event";
  /** Unix milliseconds, supplied by the trusted adapter. */
  timestamp: number;
  content: string;
}
export interface RunLogRecoveryRequest { identity: RunLogIdentity; ownerId: string }
export interface RunLogStoreOptions {
  accountDataRoot: string;
  /** Secret literals that must never survive into retained bytes. Either a fixed
   * list or a live reader: the archive outlives the process that wrote it, so a
   * credential created or rotated after construction must still be masked. */
  knownSecrets: readonly string[] | (() => readonly string[]);
  maxRunBytes?: number;
  maxAccountBytes?: number;
  /**
   * ownerId is the ACTUAL account-lock owner when a lock exists, otherwise the
   * run's historical owner. Synchronously fence ALL its account capture before
   * returning true, and serialize authorized recovery attempts for the account.
   * False/throwing refuses recovery; no PID/time-based liveness guesses are made.
   * Omit this dependency in ordinary inspectors.
   */
  authorizeRecovery?: (request: RunLogRecoveryRequest) => boolean;
}
export type RunLogErrorCode =
  | "INVALID_ARGUMENT" | "INVALID_CURSOR" | "UNSAFE_STORAGE" | "NOT_FOUND"
  | "IDENTITY_MISMATCH" | "CORRUPT" | "SEALED" | "NOT_OWNER" | "RECOVERY_DENIED"
  | "EVENT_CONFLICT" | "RUN_LIMIT" | "ACCOUNT_LIMIT" | "WRITE_FAILED";
export class RunLogCaptureError extends Error {
  constructor(public readonly code: RunLogErrorCode) {
    super(`Run log capture: ${code}`); // Never include raw inputs or native path-bearing errors.
    this.name = "RunLogCaptureError";
  }
}
export const RUN_LOG_DEFAULT_LIMITS = Object.freeze({ maxRunBytes: 256 * 1024 * 1024, maxAccountBytes: 10 * 1024 * 1024 * 1024 });
export const RUN_LOG_FRAGMENT_BYTES = 64 * 1024;
const MAX_PAGE_BYTES = 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const encode = (value: unknown) => JSON.stringify(value, (_key, entry: unknown) =>
  entry !== null && typeof entry === "object" && !Array.isArray(entry)
    ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : entry);
const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const filename = (index: number) => `segment-${String(index).padStart(10, "0")}.json`;
function fail(code: RunLogErrorCode): never { throw new RunLogCaptureError(code); }
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const count = z.number().int().nonnegative().safe();
const identitySchema = z.object({
  provider: digestSchema, installationId: digestSchema, bindingEpoch: digestSchema,
  agentId: digestSchema, taskId: digestSchema, runId: digestSchema, attemptId: digestSchema,
}).strict();
const chunkSchema = z.object({
  sequence: count, sourceRef: digestSchema, callRef: digestSchema, eventRef: digestSchema, fingerprint: digestSchema,
  source: z.string(), eventId: z.string(), callId: z.string().optional(),
  stream: z.enum(["stdout", "stderr", "event"]), timestamp: count,
  sourceOffset: count, streamOffset: count, inputBytes: count, parts: count.positive(), firstIndex: count,
}).strict();
const segmentBodySchema = z.object({
  version: z.literal(2), runKey: digestSchema, index: count, previousDigest: digestSchema.nullable(),
  chunk: chunkSchema, part: count, contentOffset: count, content: z.string(),
}).strict();
const segmentSchema = z.object({ body: segmentBodySchema, digest: digestSchema }).strict();
const referenceSchema = z.object({
  file: z.string().regex(/^segment-[0-9]{10}\.json$/), bytes: count, digest: digestSchema,
  sourceRefs: z.array(digestSchema), sequence: count, part: count, contentOffset: count, contentBytes: count,
}).strict();
const gapSchema = z.object({
  reason: z.enum(["explicit", "interrupted", "run_limit", "account_limit", "write_failed"]),
  afterSequence: count, bytes: count, unknown: z.boolean(), detail: z.string(),
}).strict();
const manifestSchema = z.object({
  version: z.literal(2), runKey: digestSchema, identity: identitySchema, ownerId: digestSchema,
  status: z.enum(["recording", "complete", "incomplete"]), revision: count,
  createdAt: count, updatedAt: count, sealedAt: count.nullable(), maxRunBytes: count.positive(),
  inputBytes: count, retainedContentBytes: count, pendingBytes: z.literal(0),
  eventCount: count, retainedEventCount: count, storageBytes: count,
  chunks: z.array(chunkSchema), segments: z.array(referenceSchema), gaps: z.array(gapSchema),
  uncommittedSegments: count, digest: digestSchema,
}).strict();
export type RunLogManifest = z.infer<typeof manifestSchema>;
type Chunk = z.infer<typeof chunkSchema>;
type SegmentBody = z.infer<typeof segmentBodySchema>;
type Reference = z.infer<typeof referenceSchema>;
type Gap = z.infer<typeof gapSchema>;
export type StoredRunLogEvent = Omit<Chunk, "fingerprint" | "firstIndex"> & {
  /** Stable fragment cursor position; sequence/sourceOffset identify the producer chunk. */
  index: number; part: number; contentOffset: number; content: string;
};
export interface RunLogReadOptions { cursor?: string; limit?: number }
export interface RunLogPage { events: StoredRunLogEvent[]; cursor: string; nextCursor: string | null }
export interface RunLogExport {
  manifest: RunLogManifest;
  /** Lazy verified snapshot. Full verification requires consuming to iterator completion. */
  events: IterableIterator<StoredRunLogEvent>;
}
type Loaded = { directory: string; manifest: RunLogManifest; unpublished: boolean };
type Initialization = { directoryStamp: string; files: Map<string, string> };
type Owner = { revision: number; charge: number; redactor: RunLogRedactor<RedactorEvent>; secrets: readonly string[] };
function text(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value.length || value.length > 1024 || /[\u0000-\u001f]/.test(value)) fail("INVALID_ARGUMENT");
}
function positive(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) fail("INVALID_ARGUMENT");
  return value;
}
function identityOf(identity: RunLogIdentity) {
  if (!identity || !Number.isSafeInteger(identity.bindingEpoch) || identity.bindingEpoch < 0) fail("INVALID_ARGUMENT");
  for (const key of ["provider", "installationId", "agentId", "taskId", "runId", "attemptId"] as const) {
    if (key === "attemptId" && identity[key] === undefined) continue;
    text(identity[key]);
    if (/[\\/]/.test(identity[key]!) || identity[key] === "." || identity[key] === "..") fail("INVALID_ARGUMENT");
  }
  const committed = {
    provider: hash(encode(identity.provider)), installationId: hash(encode(identity.installationId)),
    bindingEpoch: hash(encode(identity.bindingEpoch)), agentId: hash(encode(identity.agentId)),
    taskId: hash(encode(identity.taskId)), runId: hash(encode(identity.runId)), attemptId: hash(encode(identity.attemptId ?? null)),
  };
  return { committed, key: hash(encode(committed)) };
}
function exists(path: string): boolean {
  try { lstatSync(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    return fail("UNSAFE_STORAGE");
  }
}
function stamp(path: string): string { const stat = lstatSync(path); return `${stat.dev}:${stat.ino}`; }
function* fragments(content: string): Generator<string> {
  let start = 0, offset = 0, size = 0;
  for (const character of content) {
    const length = bytes(character);
    if (size + length > RUN_LOG_FRAGMENT_BYTES) { yield content.slice(start, offset); start = offset; size = 0; }
    offset += character.length;
    size += length;
  }
  yield content.slice(start); // Empty producer events still have a durable receipt.
}

/**
 * Storage only. Normal begin never recovers or steals an existing recording.
 * New runs hold a private, exclusive account writer file; writes recheck it.
 * Explicit recover requires the trusted fencing dependency above. Inspectors
 * never acquire ownership. There is no task-state writer or retention deletion.
 * Failed initialization rolls back only its own unpublished directory/files.
 * If cleanup is refused, recover can publish a verified initial temporary
 * manifest as incomplete without deleting the retained/unknown files.
 *
 * Redaction eagerly masks ambiguous suffixes; pendingBytes is always zero. Large
 * producer chunks are fragmented, not rejected. Quotas charge max(input bytes,
 * physical archive bytes), with small failure/control and atomic-copy overhead.
 * Append reads metadata only; read opens requested fragments only; export is lazy.
 * Manifest metadata/indexes are in memory (not archive contents), capped at 64MiB.
 */
export class RunLogStore {
  private readonly root: string;
  private readonly archive: string;
  private readonly rootStamp: string;
  private readonly readSecrets: () => readonly string[];
  private readonly maxRunBytes: number;
  private readonly maxAccountBytes: number;
  private readonly authorizeRecovery: RunLogStoreOptions["authorizeRecovery"];
  private ownerId = hash(randomUUID());
  private readonly owners = new Map<string, Owner>();
  private readonly failures = new Map<string, RunLogManifest>();
  private readonly directories = new Map<string, string>();
  private accountUsage = 0;
  private usageDirty = false;
  private writerHeld = false;
  private writerStamp: string | null = null;

  constructor(options: RunLogStoreOptions) {
    const root = options.accountDataRoot;
    if (typeof root !== "string" || !isAbsolute(root) || root.includes("\0") || root.includes("\\") || root.split(sep).some((part) => part === "." || part === "..")) fail("UNSAFE_STORAGE");
    this.root = resolve(root);
    this.archive = join(this.root, "run-logs");
    // Caps are generous enough for PEM private keys and a full robot+target set:
    // refusing a long secret would leave it unredacted in retained logs. The set
    // is read live, so it is validated on every read, not only at construction.
    const configured = options.knownSecrets;
    this.readSecrets = typeof configured === "function" ? configured : (): readonly string[] => configured;
    this.currentSecrets();
    this.maxRunBytes = positive(options.maxRunBytes ?? RUN_LOG_DEFAULT_LIMITS.maxRunBytes);
    this.maxAccountBytes = positive(options.maxAccountBytes ?? RUN_LOG_DEFAULT_LIMITS.maxAccountBytes);
    this.authorizeRecovery = options.authorizeRecovery;
    this.checkComponents(this.root);
    this.rootStamp = stamp(this.root);
  }

  begin(identity: RunLogIdentity): RunLogManifest {
    const { key, committed } = identityOf(identity);
    this.checkRoot();
    this.writable(this.root, "UNSAFE_STORAGE");
    this.makeDirectory(this.archive);
    const directory = join(this.archive, key);
    if (exists(directory)) return this.load(identity).manifest;
    this.acquireWriter();
    const now = Date.now();
    const manifest: RunLogManifest = {
      version: 2, runKey: key, identity: committed, ownerId: this.ownerId, status: "recording", revision: 0,
      createdAt: now, updatedAt: now, sealedAt: null, maxRunBytes: this.maxRunBytes,
      inputBytes: 0, retainedContentBytes: 0, pendingBytes: 0, eventCount: 0, retainedEventCount: 0,
      storageBytes: 0, chunks: [], segments: [], gaps: [], uncommittedSegments: 0, digest: "0".repeat(64),
    };
    let initialization: Initialization | undefined;
    try {
      const charge = this.checkQuota(manifest, 0);
      this.checkDirectory(this.archive);
      this.writable(this.archive, "UNSAFE_STORAGE");
      // Unlike the shared archive directory, a new run must be created exclusively.
      try { mkdirSync(directory, { mode: 0o700 }); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") fail("NOT_OWNER");
        throw error;
      }
      initialization = { directoryStamp: stamp(directory), files: new Map() };
      this.checkDirectory(directory);
      this.syncDirectory(this.archive);
      this.writeManifest(directory, manifest, initialization.files);
      this.accountUsage += charge;
      const secrets = this.currentSecrets();
      this.owners.set(key, { revision: 0, charge, redactor: new RunLogRedactor(secrets), secrets });
    } catch (error) {
      // Even with another active run holding the account lock, no surviving
      // initialization bytes may be omitted from the next quota calculation.
      this.usageDirty = true;
      if (initialization) this.rollbackInitialization(directory, manifest, initialization);
      try { this.releaseIfIdle(); } catch { /* Preserve the original capture error. */ }
      this.rethrowWrite(error);
    }
    return structuredClone(manifest);
  }

  append(identity: RunLogIdentity, event: CaptureEvent): { duplicate: boolean; sequence: number; manifest: RunLogManifest } {
    const loaded = this.load(identity);
    const owner = this.recording(loaded.manifest);
    this.validateEvent(event);
    const sourceRef = hash(encode(event.source));
    const callRef = hash(encode(event.callId ?? null));
    const eventRef = hash(encode([event.source, event.eventId]));
    const fingerprint = hash(encode([event.source, event.eventId, event.callId ?? null, event.stream, event.timestamp, event.content]));
    const replay = loaded.manifest.chunks.find((chunk) => chunk.eventRef === eventRef);
    if (replay) {
      if (replay.fingerprint !== fingerprint) fail("EVENT_CONFLICT");
      return { duplicate: true, sequence: replay.sequence, manifest: loaded.manifest };
    }
    const inputBytes = bytes(event.content);
    if (loaded.manifest.inputBytes + inputBytes > Math.min(this.maxRunBytes, loaded.manifest.maxRunBytes)) this.captureFailure(loaded, "RUN_LIMIT", "run_limit", inputBytes);
    owner.redactor.push({ sourceRef, callRef, stream: event.stream, content: event.content });
    // The streaming lane covers exactly the set this run was opened with, and it
    // cannot be extended without losing its partial-prefix state. Credentials
    // added while the run is recording are therefore masked by a stateless pass
    // over the drained chunk. Residual, documented: a NEW secret split across
    // this exact boundary can leak its earlier bytes, which were already written
    // before that credential existed in this process.
    const added = this.currentSecrets().filter((secret) => !owner.secrets.includes(secret));
    const drained = owner.redactor.drain()[0]!.content;
    const content = added.length > 0 ? redactRunLogText(drained, added) : drained;
    const parts = Array.from(fragments(content));
    const chunk: Chunk = {
      sequence: loaded.manifest.chunks.length, sourceRef, callRef, eventRef, fingerprint,
      source: this.redact(event.source), eventId: this.redact(event.eventId),
      ...(event.callId === undefined ? {} : { callId: this.redact(event.callId) }),
      stream: event.stream, timestamp: event.timestamp,
      sourceOffset: loaded.manifest.chunks.filter((row) => row.sourceRef === sourceRef).length,
      streamOffset: loaded.manifest.chunks.filter((row) => row.sourceRef === sourceRef && row.callRef === callRef && row.stream === event.stream).reduce((sum, row) => sum + row.inputBytes, 0),
      inputBytes, parts: parts.length, firstIndex: loaded.manifest.segments.length,
    };
    const manifest = structuredClone(loaded.manifest);
    const pending: { file: string; data: string }[] = [];
    let contentOffset = 0;
    for (const [part, content] of parts.entries()) {
      const body: SegmentBody = { version: 2, runKey: manifest.runKey, index: manifest.segments.length, previousDigest: manifest.segments.at(-1)?.digest ?? null, chunk, part, contentOffset, content };
      const data = encode({ body, digest: hash(encode(body)) });
      this.include(manifest, body, data);
      pending.push({ file: filename(body.index), data });
      contentOffset += bytes(content);
    }
    manifest.revision++;
    manifest.updatedAt = Date.now();
    try {
      const charge = this.checkQuota(manifest, owner.charge);
      for (const segment of pending) this.writeNew(join(loaded.directory, segment.file), segment.data);
      this.writeManifest(loaded.directory, manifest);
      this.accountUsage += charge - owner.charge;
      owner.charge = charge;
      owner.revision = manifest.revision;
    } catch (error) { this.handleCaptureError(loaded, error, inputBytes); }
    return { duplicate: false, sequence: chunk.sequence, manifest };
  }

  finish(identity: RunLogIdentity): RunLogManifest {
    const loaded = this.load(identity);
    if (loaded.manifest.status === "complete") return loaded.manifest;
    this.recording(loaded.manifest);
    return this.seal(loaded, "complete");
  }
  markIncomplete(identity: RunLogIdentity, reason: string): RunLogManifest {
    const loaded = this.load(identity);
    text(reason);
    if (loaded.manifest.status === "incomplete") return loaded.manifest;
    this.recording(loaded.manifest);
    return this.seal(loaded, "incomplete", this.redact(reason));
  }
  manifest(identity: RunLogIdentity): RunLogManifest { return this.load(identity).manifest; }

  read(identity: RunLogIdentity, options: RunLogReadOptions = {}): RunLogPage {
    const loaded = this.load(identity);
    const limit = options.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) fail("INVALID_ARGUMENT");
    const start = this.cursorIndex(options.cursor, loaded.manifest);
    const events: StoredRunLogEvent[] = [];
    let size = 0;
    for (let index = start; index < Math.min(start + limit, loaded.manifest.segments.length); index++) {
      // The immutable file size is a conservative bound on the projected record.
      const reference = loaded.manifest.segments[index]!;
      if (size + reference.bytes > MAX_PAGE_BYTES) break;
      events.push(this.readEvent(loaded, index));
      size += reference.bytes;
    }
    const cursor = Buffer.from(encode([loaded.manifest.runKey, start + events.length])).toString("base64url");
    return { events, cursor, nextCursor: start + events.length < loaded.manifest.segments.length ? cursor : null };
  }

  export(identity: RunLogIdentity): RunLogExport {
    const loaded = this.load(identity);
    const store = this;
    function* events(): IterableIterator<StoredRunLogEvent> {
      for (let index = 0; index < loaded.manifest.segments.length; index++) yield store.readEvent(loaded, index);
    }
    return { manifest: structuredClone(loaded.manifest), events: events() };
  }

  /** Explicit recovery only; the dependency must fence the current account writer. */
  recover(identity: RunLogIdentity): RunLogManifest {
    const loaded = this.load(identity, true, true);
    const original = loaded.manifest;
    const lock = this.writerSnapshot();
    let authorized = false;
    try { authorized = this.authorizeRecovery?.({ identity: structuredClone(identity), ownerId: lock?.ownerId ?? original.ownerId }) === true; } catch { /* Fail closed. */ }
    if (!authorized) fail("RECOVERY_DENIED");
    // The callback is a trust boundary: recheck full identity, manifest revision,
    // and both the lock token and inode. Never unlink a replacement lock.
    const current = this.load(identity, true, true);
    if (current.manifest.digest !== original.digest || current.unpublished !== loaded.unpublished) fail("NOT_OWNER");
    if (encode(this.writerSnapshot()) !== encode(lock)) fail("NOT_OWNER");
    if (lock !== null) { unlinkSync(this.writerPath()); this.syncDirectory(this.archive); }
    this.writerHeld = false;
    this.writerStamp = null;
    this.failures.delete(original.runKey);
    // Fencing is account-wide, including when the recovering instance was the
    // previous writer. Never let its other handles keep the old ownership epoch.
    this.owners.clear();
    this.ownerId = hash(randomUUID());
    this.acquireWriter(true);
    try {
      const manifest = this.reconcile(loaded);
      this.releaseWriter();
      return manifest;
    } catch (error) {
      // A live failure overlay must not strand the recovery owner's account lock.
      try { this.releaseWriter(); } catch { /* Keep the original stable error. */ }
      return this.rethrowWrite(error);
    }
  }

  private reconcile(loaded: Loaded): RunLogManifest {
    const manifest = structuredClone(loaded.manifest);
    let recovered = 0;
    // Existing committed references must verify before any recovery manifest replaces them.
    for (let index = 0; index < manifest.segments.length; index++) this.readEvent(loaded, index);
    while (exists(join(loaded.directory, filename(manifest.segments.length)))) {
      try {
        const data = this.readPrivate(join(loaded.directory, filename(manifest.segments.length)), MAX_PAGE_BYTES);
        const body = this.parseSegment(data);
        if (body.runKey !== manifest.runKey || body.index !== manifest.segments.length || body.previousDigest !== (manifest.segments.at(-1)?.digest ?? null)) fail("CORRUPT");
        const candidate = structuredClone(manifest);
        this.include(candidate, body, data);
        Object.assign(manifest, candidate);
        recovered++;
      } catch (error) {
        if (error instanceof RunLogCaptureError && error.code === "UNSAFE_STORAGE") throw error;
        break; // Preserve the valid prefix and explicitly report remaining uncommitted data.
      }
    }
    manifest.uncommittedSegments = readdirSync(loaded.directory).filter((name) => /^segment-[0-9]{10}\.json$/.test(name)).length - manifest.segments.length;
    if (manifest.status === "recording" || recovered || manifest.uncommittedSegments) {
      manifest.status = "incomplete";
      manifest.sealedAt = manifest.updatedAt = Date.now();
      manifest.revision++;
      manifest.gaps.push({
        reason: loaded.unpublished ? "write_failed" : "interrupted",
        detail: loaded.unpublished
          ? "initialization did not publish its manifest; retained unpublished files require review"
          : "explicitly fenced recovery; valid contiguous orphan fragments retained; subsequent capture is unknown",
        bytes: 0, unknown: true, afterSequence: manifest.eventCount,
      });
      try { this.writeManifest(loaded.directory, manifest, loaded.unpublished ? new Map() : undefined); } catch (error) {
        this.failures.set(manifest.runKey, manifest);
        this.rethrowWrite(error);
      }
    }
    return manifest;
  }

  /** The live secret set, validated on every read: an unreadable or oversized
   * credential fails the capture loudly instead of being silently unmasked. */
  private currentSecrets(): readonly string[] {
    const secrets = this.readSecrets();
    if (!Array.isArray(secrets) || secrets.length > 256) fail("INVALID_ARGUMENT");
    for (const secret of secrets) if (typeof secret !== "string" || !secret.length || secret.length > 65_536) fail("INVALID_ARGUMENT");
    return [...new Set(secrets)];
  }

  private redact(text: string): string { return redactRunLogText(text, this.currentSecrets()); }
  private validateEvent(event: CaptureEvent): void {
    if (!event) fail("INVALID_ARGUMENT");
    text(event.source); text(event.eventId);
    if (event.callId !== undefined) text(event.callId);
    if (!["stdout", "stderr", "event"].includes(event.stream) || !Number.isSafeInteger(event.timestamp) || event.timestamp < 0 || typeof event.content !== "string") fail("INVALID_ARGUMENT");
  }
  private recording(manifest: RunLogManifest): Owner {
    if (manifest.status !== "recording") fail("SEALED");
    const owner = this.owners.get(manifest.runKey);
    if (!owner || owner.revision !== manifest.revision || manifest.ownerId !== this.ownerId || this.writerOwner() !== this.ownerId) fail("NOT_OWNER");
    return owner;
  }
  private seal(loaded: Loaded, status: "complete" | "incomplete", detail = ""): RunLogManifest {
    const manifest = structuredClone(loaded.manifest);
    const owner = this.owners.get(manifest.runKey)!;
    manifest.status = status;
    manifest.sealedAt = manifest.updatedAt = Date.now();
    manifest.revision++;
    if (status === "incomplete") manifest.gaps.push({ reason: "explicit", detail, bytes: 0, unknown: false, afterSequence: manifest.eventCount });
    try {
      const charge = this.checkQuota(manifest, owner.charge);
      this.writeManifest(loaded.directory, manifest);
      this.accountUsage += charge - owner.charge;
    } catch (error) { this.handleCaptureError(loaded, error, 0); }
    this.owners.delete(manifest.runKey);
    this.releaseIfIdle();
    return manifest;
  }
  private handleCaptureError(loaded: Loaded, error: unknown, rejectedBytes: number): never {
    if (error instanceof RunLogCaptureError && error.code === "UNSAFE_STORAGE") throw error;
    const code = error instanceof RunLogCaptureError && (error.code === "RUN_LIMIT" || error.code === "ACCOUNT_LIMIT") ? error.code : "WRITE_FAILED";
    return this.captureFailure(loaded, code, code === "RUN_LIMIT" ? "run_limit" : code === "ACCOUNT_LIMIT" ? "account_limit" : "write_failed", rejectedBytes);
  }
  private captureFailure(loaded: Loaded, code: RunLogErrorCode, reason: Gap["reason"], rejectedBytes: number): never {
    const manifest = structuredClone(loaded.manifest);
    manifest.status = "incomplete";
    manifest.sealedAt = manifest.updatedAt = Date.now();
    manifest.revision++;
    manifest.gaps.push({ reason, detail: reason, bytes: rejectedBytes, unknown: reason === "write_failed", afterSequence: manifest.eventCount });
    // A failed commit may have created durable segments and temporary manifests.
    // Recount once before another run spends the account budget, not on normal append.
    this.usageDirty = true;
    // Preserve live truth even if a read-only/full disk cannot persist its own error.
    this.failures.set(manifest.runKey, manifest);
    try {
      this.writeManifest(loaded.directory, manifest);
      this.failures.delete(manifest.runKey);
      this.owners.delete(manifest.runKey);
      this.releaseIfIdle();
    } catch { /* Existing durable recording remains unsealed; explicit recovery is required. */ }
    return fail(code);
  }

  private load(identity: RunLogIdentity, diskOnly = false, allowInitialization = false): Loaded {
    const { key, committed } = identityOf(identity);
    this.checkRoot();
    if (!exists(this.archive)) fail("NOT_FOUND");
    this.checkDirectory(this.archive);
    const directory = join(this.archive, key);
    if (!exists(directory)) fail("NOT_FOUND");
    this.checkDirectory(directory);
    const path = join(directory, "manifest.json");
    const unpublished = allowInitialization && !exists(path);
    const manifest = unpublished
      ? this.readInitialization(directory, key, committed)
      : this.parseManifest(this.readPrivate(path, MAX_MANIFEST_BYTES + 8192));
    if (manifest.runKey !== key || encode(manifest.identity) !== encode(committed)) fail("IDENTITY_MISMATCH");
    this.verifyManifest(manifest);
    const failure = this.failures.get(key);
    if (failure && manifest.status !== "recording" && manifest.revision >= failure.revision) this.failures.delete(key);
    return { directory, unpublished, manifest: !diskOnly && this.failures.has(key) ? structuredClone(this.failures.get(key)!) : manifest };
  }
  private readInitialization(directory: string, key: string, identity: RunLogManifest["identity"]): RunLogManifest {
    let initial: RunLogManifest | undefined;
    for (const file of readdirSync(directory)) {
      if (!/^\.manifest-[a-f0-9-]{36}\.tmp$/.test(file)) continue;
      let candidate: RunLogManifest;
      try { candidate = this.parseManifest(this.readPrivate(join(directory, file), MAX_MANIFEST_BYTES + 8192)); } catch (error) {
        if (error instanceof RunLogCaptureError && error.code === "CORRUPT") continue;
        throw error;
      }
      if (candidate.runKey !== key || encode(candidate.identity) !== encode(identity)) fail("IDENTITY_MISMATCH");
      try { this.verifyManifest(candidate); } catch { continue; }
      // Only a verified, empty, initial recording can stand in for a missing
      // manifest. Preserve all temporary/unknown files; never guess from a path.
      if (candidate.status !== "recording" || candidate.revision !== 0 || candidate.eventCount !== 0 || candidate.uncommittedSegments !== 0) continue;
      if (initial && initial.digest !== candidate.digest) fail("CORRUPT");
      initial = candidate;
    }
    if (!initial) return fail("CORRUPT");
    return initial;
  }
  private parseManifest(data: string): RunLogManifest {
    try { return manifestSchema.parse(JSON.parse(data)); } catch { return fail("CORRUPT"); }
  }
  private verifyManifest(manifest: RunLogManifest): void {
    const { digest, ...body } = manifest;
    if (digest !== hash(encode(body))) fail("CORRUPT");
    let input = 0, retained = 0, storage = 0, complete = 0, index = 0;
    const ids = new Set<string>(), sources = new Map<string, number>(), streams = new Map<string, number>();
    for (const [sequence, chunk] of manifest.chunks.entries()) {
      const stream = encode([chunk.sourceRef, chunk.callRef, chunk.stream]);
      if (chunk.sequence !== sequence || chunk.firstIndex !== index || ids.has(chunk.eventRef) || chunk.sourceOffset !== (sources.get(chunk.sourceRef) ?? 0) || chunk.streamOffset !== (streams.get(stream) ?? 0)) fail("CORRUPT");
      ids.add(chunk.eventRef); sources.set(chunk.sourceRef, chunk.sourceOffset + 1); streams.set(stream, chunk.streamOffset + chunk.inputBytes);
      input += chunk.inputBytes;
      let contentOffset = 0, part = 0;
      for (; part < chunk.parts && index < manifest.segments.length; part++, index++) {
        const segment = manifest.segments[index]!;
        if (segment.file !== filename(index) || segment.sequence !== sequence || segment.part !== part || segment.contentOffset !== contentOffset || encode(segment.sourceRefs) !== encode([chunk.sourceRef]) || segment.contentBytes > RUN_LOG_FRAGMENT_BYTES || segment.bytes > MAX_PAGE_BYTES) fail("CORRUPT");
        contentOffset += segment.contentBytes; storage += segment.bytes; retained += segment.contentBytes;
      }
      if (part === chunk.parts) complete++;
      else if (manifest.status !== "incomplete" || sequence !== manifest.chunks.length - 1) fail("CORRUPT");
    }
    if (index !== manifest.segments.length || input !== manifest.inputBytes || retained !== manifest.retainedContentBytes || storage !== manifest.storageBytes || complete !== manifest.retainedEventCount || manifest.chunks.length !== manifest.eventCount) fail("CORRUPT");
    if (manifest.status === "recording" ? manifest.sealedAt !== null || manifest.gaps.length > 0 : manifest.sealedAt === null) fail("CORRUPT");
    if (manifest.status === "complete" && (complete !== manifest.eventCount || manifest.gaps.length || manifest.uncommittedSegments)) fail("CORRUPT");
    if (manifest.status === "incomplete" && !manifest.gaps.length) fail("CORRUPT");
  }
  private include(manifest: RunLogManifest, body: SegmentBody, data: string): void {
    const chunk = body.chunk;
    if (body.index !== manifest.segments.length || body.part >= chunk.parts || body.part !== body.index - chunk.firstIndex || bytes(body.content) > RUN_LOG_FRAGMENT_BYTES || bytes(data) > MAX_PAGE_BYTES) fail("CORRUPT");
    if (chunk.sequence === manifest.chunks.length && body.part === 0) {
      if (chunk.firstIndex !== body.index || manifest.chunks.some((row) => row.eventRef === chunk.eventRef)) fail("CORRUPT");
      const previous = manifest.chunks.at(-1);
      if (previous && previous.firstIndex + previous.parts !== body.index) fail("CORRUPT");
      const expectedSource = manifest.chunks.filter((row) => row.sourceRef === chunk.sourceRef).length;
      const expectedStream = manifest.chunks.filter((row) => row.sourceRef === chunk.sourceRef && row.callRef === chunk.callRef && row.stream === chunk.stream).reduce((sum, row) => sum + row.inputBytes, 0);
      if (chunk.sourceOffset !== expectedSource || chunk.streamOffset !== expectedStream) fail("CORRUPT");
      manifest.chunks.push(chunk); manifest.eventCount++; manifest.inputBytes += chunk.inputBytes;
    }
    if (chunk.sequence !== manifest.chunks.length - 1 || encode(manifest.chunks[chunk.sequence]) !== encode(chunk)) fail("CORRUPT");
    const prior = body.part === 0 ? undefined : manifest.segments.at(-1);
    if (body.contentOffset !== (prior ? prior.contentOffset + prior.contentBytes : 0)) fail("CORRUPT");
    const reference: Reference = { file: filename(body.index), bytes: bytes(data), digest: hash(data), sourceRefs: [chunk.sourceRef], sequence: chunk.sequence, part: body.part, contentOffset: body.contentOffset, contentBytes: bytes(body.content) };
    manifest.segments.push(reference); manifest.storageBytes += reference.bytes; manifest.retainedContentBytes += reference.contentBytes;
    if (body.part + 1 === chunk.parts) manifest.retainedEventCount++;
  }
  private parseSegment(data: string): SegmentBody {
    let segment;
    try { segment = segmentSchema.parse(JSON.parse(data)); } catch { return fail("CORRUPT"); }
    if (segment.digest !== hash(encode(segment.body))) fail("CORRUPT");
    return segment.body;
  }
  private readEvent(loaded: Loaded, index: number): StoredRunLogEvent {
    const reference = loaded.manifest.segments[index]!;
    const data = this.readPrivate(join(loaded.directory, reference.file), MAX_PAGE_BYTES);
    if (bytes(data) !== reference.bytes || hash(data) !== reference.digest) fail("CORRUPT");
    const body = this.parseSegment(data);
    if (body.runKey !== loaded.manifest.runKey || body.index !== index || body.previousDigest !== (loaded.manifest.segments[index - 1]?.digest ?? null) || encode(body.chunk) !== encode(loaded.manifest.chunks[reference.sequence]) || body.part !== reference.part || body.contentOffset !== reference.contentOffset || bytes(body.content) !== reference.contentBytes) fail("CORRUPT");
    const { fingerprint: _fingerprint, firstIndex: _firstIndex, ...chunk } = body.chunk;
    return { ...chunk, index, part: body.part, contentOffset: body.contentOffset, content: body.content };
  }
  private cursorIndex(cursor: string | undefined, manifest: RunLogManifest): number {
    if (cursor === undefined) return 0;
    if (typeof cursor !== "string" || cursor.length > 256 || !/^[A-Za-z0-9_-]+$/.test(cursor)) fail("INVALID_CURSOR");
    try {
      const decoded: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
      if (!Array.isArray(decoded) || decoded.length !== 2 || decoded[0] !== manifest.runKey || !Number.isSafeInteger(decoded[1]) || decoded[1] < 0 || decoded[1] > manifest.segments.length) fail("INVALID_CURSOR");
      return decoded[1] as number;
    } catch { return fail("INVALID_CURSOR"); }
  }

  private checkQuota(next: RunLogManifest, previousCharge: number): number {
    if (this.usageDirty) {
      this.refreshUsage();
      previousCharge = this.owners.get(next.runKey)?.charge ?? previousCharge;
    }
    const manifestBytes = bytes(encode(next));
    const charge = Math.max(next.inputBytes, next.storageBytes + manifestBytes);
    if (manifestBytes > MAX_MANIFEST_BYTES || charge > Math.min(this.maxRunBytes, next.maxRunBytes)) fail("RUN_LIMIT");
    if (this.accountUsage - previousCharge + charge > this.maxAccountBytes) fail("ACCOUNT_LIMIT");
    return charge;
  }
  private writerPath(): string { return join(this.archive, ".writer.json"); }
  private writerOwner(): string | null { return this.writerSnapshot()?.ownerId ?? null; }
  private writerSnapshot(): { ownerId: string; stamp: string } | null {
    const path = this.writerPath();
    if (!exists(path)) return null;
    try {
      const before = stamp(path);
      const { ownerId } = z.object({ ownerId: digestSchema }).strict().parse(JSON.parse(this.readPrivate(path, 1024)));
      if (stamp(path) !== before) fail("NOT_OWNER");
      return { ownerId, stamp: before };
    } catch (error) {
      if (error instanceof RunLogCaptureError) throw error;
      return fail("UNSAFE_STORAGE");
    }
  }
  private acquireWriter(recovery = false): void {
    if (!recovery && this.failures.size) fail("NOT_OWNER");
    if (this.writerHeld) { if (this.writerOwner() !== this.ownerId) fail("NOT_OWNER"); return; }
    if (this.writerOwner() !== null) fail("NOT_OWNER");
    try { this.writeNew(this.writerPath(), encode({ ownerId: this.ownerId })); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") fail("NOT_OWNER");
      this.rethrowWrite(error);
    }
    this.writerHeld = true;
    this.writerStamp = stamp(this.writerPath());
    try { this.refreshUsage(); } catch (error) {
      // This acquisition has no new recording yet. Do not leave its lock behind
      // when validation of an unrelated archive aborts the initial quota scan.
      try { this.releaseWriter(); } catch { /* Explicit recovery can fence a lock whose cleanup is refused. */ }
      this.rethrowWrite(error);
    }
  }
  private refreshUsage(): void {
    // On exclusive writer acquisition or after a failed commit, never normal append.
    // Keep the cache invalid if validation aborts this scan partway through.
    this.usageDirty = true;
    this.accountUsage = 0;
    for (const name of readdirSync(this.archive)) {
      if (name === ".writer.json") continue;
      const directory = join(this.archive, name);
      this.checkDirectory(directory);
      let physical = 0;
      for (const file of readdirSync(directory)) physical += this.checkFile(join(directory, file)).size;
      const path = join(directory, "manifest.json");
      let input = 0;
      if (exists(path)) {
        const manifest = this.parseManifest(this.readPrivate(path, MAX_MANIFEST_BYTES + 8192));
        this.verifyManifest(manifest);
        input = manifest.inputBytes;
      }
      const charge = Math.max(physical, input);
      this.accountUsage += charge;
      const owner = this.owners.get(name);
      if (owner) owner.charge = charge;
    }
    this.usageDirty = false;
  }
  private releaseIfIdle(): void {
    if (this.owners.size || this.failures.size) return;
    this.releaseWriter();
  }
  private releaseWriter(): void {
    if (!this.writerHeld) return;
    try {
      const lock = this.writerSnapshot();
      if (lock?.ownerId === this.ownerId && lock.stamp === this.writerStamp) {
        unlinkSync(this.writerPath());
        this.syncDirectory(this.archive);
      }
    } finally {
      this.writerHeld = false;
      this.writerStamp = null;
    }
  }

  private checkComponents(path: string): void {
    try {
      let current: string = sep;
      for (const part of path.split(sep).filter(Boolean)) {
        current = join(current, part);
        const stat = lstatSync(current);
        if (stat.isSymbolicLink() || !stat.isDirectory()) fail("UNSAFE_STORAGE");
      }
    } catch { fail("UNSAFE_STORAGE"); }
  }
  private checkRoot(): void {
    this.checkComponents(this.root);
    if (stamp(this.root) !== this.rootStamp) fail("UNSAFE_STORAGE");
  }
  private checkDirectory(path: string): void {
    this.checkRoot(); this.checkComponents(path);
    const stat = lstatSync(path);
    if ((stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) fail("UNSAFE_STORAGE");
    const prior = this.directories.get(path), current = stamp(path);
    if (prior !== undefined && prior !== current) fail("UNSAFE_STORAGE");
    this.directories.set(path, current);
  }
  private makeDirectory(path: string): void {
    this.checkRoot();
    if (path !== this.archive) this.checkDirectory(dirname(path));
    if (!exists(path)) {
      try { mkdirSync(path, { mode: 0o700 }); this.syncDirectory(dirname(path)); } catch { fail("UNSAFE_STORAGE"); }
    }
    this.checkDirectory(path); this.writable(path, "UNSAFE_STORAGE");
  }
  private writable(path: string, code: RunLogErrorCode = "WRITE_FAILED"): void {
    try { if (!(lstatSync(path).mode & 0o200)) fail(code); accessSync(path, constants.W_OK); } catch { fail(code); }
  }
  private checkFile(path: string) {
    this.checkDirectory(dirname(path));
    let stat;
    try { stat = lstatSync(path); } catch { return fail("CORRUPT"); }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) fail("UNSAFE_STORAGE");
    return stat;
  }
  private readPrivate(path: string, limit: number): string {
    const stat = this.checkFile(path);
    if (stat.size > limit) fail("CORRUPT");
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const opened = fstatSync(fd);
      if (opened.ino !== stat.ino || opened.dev !== stat.dev || opened.nlink !== 1) fail("UNSAFE_STORAGE");
      this.checkDirectory(dirname(path));
      return readFileSync(fd, "utf8");
    } catch (error) { if (error instanceof RunLogCaptureError) throw error; return fail("CORRUPT"); }
    finally { if (fd !== undefined) closeSync(fd); }
  }
  private rollbackInitialization(directory: string, manifest: RunLogManifest, initialization: Initialization): void {
    const stillOurs = () => {
      const lock = this.writerSnapshot();
      return manifest.ownerId === this.ownerId && directory === join(this.archive, manifest.runKey)
        && lock?.ownerId === this.ownerId && lock.stamp === this.writerStamp
        && stamp(directory) === initialization.directoryStamp && !exists(join(directory, "manifest.json"));
    };
    try {
      if (!stillOurs()) return;
      this.checkDirectory(directory);
      this.writable(directory);
      this.writable(this.archive);
      const paths = readdirSync(directory).map((name) => join(directory, name));
      // No recursive removal: every entry must be a file created by this attempt,
      // identified by the inode captured from its O_EXCL-created descriptor.
      for (const path of paths) {
        const stat = this.checkFile(path);
        if (initialization.files.get(path) !== `${stat.dev}:${stat.ino}`) return;
      }
      for (const path of paths) {
        if (!stillOurs() || stamp(path) !== initialization.files.get(path)) return;
        unlinkSync(path);
      }
      if (!stillOurs()) return;
      rmdirSync(directory); // Refuses a new/unowned entry rather than removing it.
      this.directories.delete(directory);
      this.syncDirectory(this.archive);
    } catch {
      // If unlink succeeded but removing the directory failed, restore a verified
      // initial record, not an unrecoverable empty directory. Never do this after
      // publication, inode replacement, or an account ownership change.
      try {
        if (!stillOurs()) return;
        const { digest: _digest, ...body } = manifest;
        const data = encode({ ...body, digest: hash(encode(body)) });
        for (const [path, fileStamp] of initialization.files) {
          if (!exists(path) || stamp(path) !== fileStamp) continue;
          try { if (this.readPrivate(path, MAX_MANIFEST_BYTES + 8192) === data) return; } catch { /* Keep unreadable/partial files. */ }
        }
        this.writeNew(join(directory, `.manifest-${randomUUID()}.tmp`), data);
      } catch {
        // Fully unwritable or ambiguous storage cannot persist its own recovery
        // metadata. Preserve it and fail closed; quota remains invalidated.
      }
    }
  }

  private writeNew(path: string, data: string, createdFiles?: Map<string, string>): void {
    this.checkDirectory(dirname(path)); this.writable(dirname(path));
    const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try {
      if (createdFiles) {
        const stat = fstatSync(fd);
        createdFiles.set(path, `${stat.dev}:${stat.ino}`);
      }
      this.checkDirectory(dirname(path)); writeFileSync(fd, data, "utf8"); bestEffortFsync(fd);
    } finally { closeSync(fd); }
    this.syncDirectory(dirname(path));
  }
  private writeManifest(directory: string, manifest: RunLogManifest, initialFiles?: Map<string, string>): void {
    const { digest: _digest, ...body } = manifest;
    manifest.digest = hash(encode(body));
    this.checkDirectory(directory);
    const target = join(directory, "manifest.json");
    if (exists(target)) {
      if (initialFiles) fail("NOT_OWNER");
      this.checkFile(target);
    }
    const temporary = join(directory, `.manifest-${randomUUID()}.tmp`);
    this.writeNew(temporary, encode(manifest), initialFiles);
    this.checkDirectory(directory);
    if (exists(target)) {
      if (initialFiles) fail("NOT_OWNER");
      this.checkFile(target);
    }
    renameSync(temporary, target);
    this.syncDirectory(directory);
  }
  private syncDirectory(path: string): void {
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { bestEffortFsync(fd); } finally { closeSync(fd); }
  }
  private rethrowWrite(error: unknown): never {
    if (error instanceof RunLogCaptureError) throw error;
    return fail("WRITE_FAILED");
  }
}

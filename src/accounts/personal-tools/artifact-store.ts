/**
 * Durable collaboration artifacts (design §6): immutable revisions whose bytes live in a managed directory and whose
 * metadata and read grants live in the control database. A revision is staged (temp file + fsync), verified (size and
 * sha256) and renamed into place before it becomes `available`; readers are identified by task request id and may read
 * only what they produced or were granted. Errors are AgentArtifactError with fixed codes: no paths, user ids or causes.
 */
import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { bestEffortFsync } from "../../storage/sqlite-mode.ts";
import {
  AGENT_ARTIFACT_LIMITS, AgentArtifactError, type AgentArtifactErrorCode, type AgentArtifactKind, type AgentArtifactView,
} from "./agent-artifact-protocol.ts";
import type { PersonalCollaborationStore } from "./collaboration-store.ts";

export type ArtifactGrantSource = "producer" | "call_input" | "call_result" | "manual" | "handoff";
export type ArtifactState = "pending" | "available" | "expired" | "revoked";
export interface ArtifactStoreOptions {
  /** Directory holding `<user>/<revision>` files; created private on first use. */
  root: string;
  /** True while the request's task (or any call in its chain) is still running; keeps revisions past retention. */
  isRequestLive?: (requestId: string) => boolean;
  retentionDays?: number;
  /** Test seam: the chain byte budget (default AGENT_ARTIFACT_LIMITS.chainMaxBytes). */
  chainMaxBytes?: number;
}
export interface ArtifactRecord {
  artifactId: string; revisionId: string; userId: string; producerRequestId: string; callId: string | null; kind: AgentArtifactKind;
  name: string; description: string; mediaType: string; sizeBytes: number; sha256: string; source: Record<string, unknown> | null;
  supersedesRevisionId: string | null; derivedFromRevisionId: string | null; state: ArtifactState; retentionUntil: number | null; createdAt: number;
}
export type ArtifactContent = { text: string } | { data: Record<string, unknown> } | { bytes: Uint8Array; sha256: string };
/** Provenance of a revision imported from a remote A2A peer; recorded in source_json.remote and marks the revision external. */
export interface ArtifactExternalOrigin { remoteTaskId: string; remoteArtifactId: string; remoteContextId: string; url?: string; cardUrl: string }
export interface ArtifactPublishInput {
  userId: string; producerRequestId: string; callId?: string | null; kind: AgentArtifactKind; name: string; description?: string; mediaType: string;
  content: ArtifactContent; source?: Record<string, unknown>; supersedesRevisionId?: string; derivedFromRevisionId?: string; now: number;
  /** When it was first made, for a revision that arrives from another installation; retention still counts from `now`. */
  createdAt?: number;
  /** Set only by the A2A client for content a remote peer returned; it can never be supplied by a model. */
  external?: ArtifactExternalOrigin;
}

interface Row {
  artifact_id: string; revision_id: string; user_id: string; producer_request_id: string; call_id: string | null; kind: AgentArtifactKind;
  name: string; description: string; media_type: string; size_bytes: number; sha256: string; storage_ref: string; source_json: string | null;
  supersedes_revision_id: string | null; derived_from_revision_id: string | null; state: ArtifactState; retention_until: number | null; created_at: number;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX64 = /^[0-9a-f]{64}$/;
const DAY_MS = 86_400_000;
/** A pending row older than this never completed (crash between stage and rename): it is dropped by expire(). */
const PENDING_STALE_MS = 3_600_000;
const TERMINAL_SQL = "'completed','failed','cancelled'";

const fail = (code: AgentArtifactErrorCode): never => { throw new AgentArtifactError(code); };
const hasCode = (error: unknown, code: string): boolean => (error as NodeJS.ErrnoException | null)?.code === code;
const record = (r: Row): ArtifactRecord => ({
  artifactId: r.artifact_id, revisionId: r.revision_id, userId: r.user_id, producerRequestId: r.producer_request_id, callId: r.call_id, kind: r.kind,
  name: r.name, description: r.description, mediaType: r.media_type, sizeBytes: r.size_bytes, sha256: r.sha256,
  source: r.source_json === null ? null : JSON.parse(r.source_json) as Record<string, unknown>,
  supersedesRevisionId: r.supersedes_revision_id, derivedFromRevisionId: r.derived_from_revision_id, state: r.state,
  retentionUntil: r.retention_until, createdAt: r.created_at,
});
const sha256Of = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

export class ArtifactStore {
  readonly #db: Database;
  readonly #collab: PersonalCollaborationStore;
  readonly #root: string;
  readonly #isLive: (requestId: string) => boolean;
  readonly #retentionMs: number;
  readonly #chainMax: number;

  constructor(db: Database, collaboration: PersonalCollaborationStore, options: ArtifactStoreOptions) {
    this.#db = db; this.#collab = collaboration; this.#root = options.root;
    this.#isLive = options.isRequestLive ?? (() => false);
    this.#chainMax = options.chainMaxBytes ?? AGENT_ARTIFACT_LIMITS.chainMaxBytes;
    this.#retentionMs = (options.retentionDays ?? AGENT_ARTIFACT_LIMITS.retentionDays) * DAY_MS;
  }

  // ------------------------------------------------------------------ chain

  /** The root task of the chain a request belongs to (the request itself when it was never called). */
  chainRootOf(requestId: string): string {
    // chain_id is the root request id of every call in the chain; walking parents agrees with it and survives a pruned middle.
    let current = requestId;
    for (let hops = 0; hops < 32; hops += 1) {
      const call = this.#collab.findByChild(current);
      if (call === null) return current;
      current = call.parentRequestId;
    }
    return fail("agent_artifact_failed");
  }

  // ------------------------------------------------------------------ publish

  publish(input: ArtifactPublishInput): ArtifactRecord {
    const { userId, producerRequestId } = input;
    if (typeof userId !== "string" || userId === "" || typeof producerRequestId !== "string" || producerRequestId === "") return fail("agent_artifact_invalid_input");
    const bytes = this.#contentBytes(input);
    const declared = "bytes" in input.content ? input.content.sha256 : null;
    const sha256 = sha256Of(bytes);
    if (declared !== null && (!HEX64.test(declared) || declared !== sha256)) return fail("agent_artifact_invalid_input");

    const supersedes = input.supersedesRevisionId === undefined ? null : this.#reference(producerRequestId, userId, input.supersedesRevisionId);
    // Only a task's own revision can be superseded; someone else's evidence is cited with derived_from instead.
    if (supersedes !== null && supersedes.producerRequestId !== producerRequestId) return fail("agent_artifact_not_permitted");
    const derived = input.derivedFromRevisionId === undefined ? null : this.#reference(producerRequestId, userId, input.derivedFromRevisionId);

    const own = this.#db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM agent_artifacts WHERE producer_request_id=? AND state IN ('pending','available')").get(producerRequestId)!.n;
    if (own >= AGENT_ARTIFACT_LIMITS.perTaskMaxRevisions) return fail("agent_artifact_quota_exceeded");
    const root = this.chainRootOf(producerRequestId);
    if (this.#chainBytes(root) + bytes.byteLength > this.#chainMax) return fail("agent_artifact_quota_exceeded");

    const callId = input.callId !== undefined ? input.callId : this.#collab.findByChild(producerRequestId)?.callId ?? null;
    const revisionId = randomUUID();
    const artifactId = supersedes?.artifactId ?? randomUUID();
    const now = input.now;
    const userDir = this.#userDir(userId, true);
    const staging = join(userDir, ".staging", randomUUID());
    const finalPath = join(userDir, revisionId);
    let inserted = false;
    try {
      this.#writeStaged(staging, bytes);
      this.#db.transaction(() => {
        this.#db.query(`INSERT INTO agent_artifacts(artifact_id,revision_id,user_id,producer_request_id,call_id,kind,name,description,media_type,size_bytes,sha256,
          storage_ref,source_json,supersedes_revision_id,derived_from_revision_id,state,retention_until,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?)`)
          .run(artifactId, revisionId, userId, producerRequestId, callId, input.kind, input.name, input.description ?? "", input.mediaType, bytes.byteLength, sha256,
            revisionId, this.#sourceJson(input), supersedes?.revisionId ?? null, derived?.revisionId ?? null, now + this.#retentionMs, input.createdAt ?? now);
        this.#grantRow(revisionId, producerRequestId, "producer", null, now);
      }).immediate();
      inserted = true;
      renameSync(staging, finalPath);
      this.#db.query("UPDATE agent_artifacts SET state='available' WHERE revision_id=? AND state='pending'").run(revisionId);
    } catch (error) {
      this.#unlink(staging); this.#unlink(finalPath);
      if (inserted) this.#drop(revisionId);
      if (error instanceof AgentArtifactError) throw error;
      return fail("agent_artifact_failed");
    }
    return this.#row(revisionId) ?? fail("agent_artifact_failed");
  }

  #sourceJson(input: ArtifactPublishInput): string | null {
    const { external } = input;
    if (external === undefined) return input.source === undefined ? null : JSON.stringify(input.source);
    const remote = { task_id: external.remoteTaskId, artifact_id: external.remoteArtifactId, context_id: external.remoteContextId, card_url: external.cardUrl,
      ...(external.url === undefined ? {} : { url: external.url }) };
    // The reserved key wins over anything else in source: provenance of imported content is not forgeable.
    return JSON.stringify({ ...(input.source ?? {}), remote });
  }

  #contentBytes(input: ArtifactPublishInput): Uint8Array {
    const { content, kind } = input;
    let bytes: Uint8Array;
    if (kind === "text" && "text" in content && typeof content.text === "string" && content.text.isWellFormed()) {
      bytes = Buffer.from(content.text, "utf8");
    } else if (kind === "json" && "data" in content && typeof content.data === "object" && content.data !== null && !Array.isArray(content.data)) {
      let json: string | undefined;
      try { json = JSON.stringify(content.data); } catch { json = undefined; }
      if (json === undefined) return fail("agent_artifact_invalid_input");
      bytes = Buffer.from(json, "utf8");
    } else if (kind === "file" && "bytes" in content && content.bytes instanceof Uint8Array) {
      if (content.bytes.byteLength > AGENT_ARTIFACT_LIMITS.fileMaxBytes) return fail("agent_artifact_too_large");
      return content.bytes;
    } else return fail("agent_artifact_invalid_input");
    if (bytes.byteLength > AGENT_ARTIFACT_LIMITS.inlineMaxBytes) return fail("agent_artifact_too_large");
    return bytes;
  }

  #chainBytes(rootRequestId: string): number {
    return this.#db.query<{ n: number }, [string, string]>(`SELECT COALESCE(SUM(size_bytes),0) AS n FROM agent_artifacts WHERE state IN ('pending','available')
      AND (producer_request_id=?1 OR producer_request_id IN (SELECT child_request_id FROM agent_calls WHERE chain_id=?2 AND child_request_id IS NOT NULL))`).get(rootRequestId, rootRequestId)!.n;
  }

  /** A revision the producer names must exist, belong to the same user and be readable by it; otherwise it is simply "not found". */
  #reference(requestId: string, userId: string, revisionId: string): ArtifactRecord {
    if (!UUID.test(revisionId)) return fail("agent_artifact_invalid_input");
    const found = this.describe(requestId, revisionId);
    if (found === null || found.userId !== userId) return fail("agent_artifact_not_found");
    return found;
  }

  // ------------------------------------------------------------------ grants

  grant(revisionId: string, granteeRequestId: string, source: ArtifactGrantSource, callId: string | null, now: number): void {
    if (!UUID.test(revisionId) || granteeRequestId === "") return fail("agent_artifact_invalid_input");
    if (this.#row(revisionId) === null) return fail("agent_artifact_not_found");
    this.#grantRow(revisionId, granteeRequestId, source, callId, now);
  }
  #grantRow(revisionId: string, grantee: string, source: ArtifactGrantSource, callId: string | null, now: number): void {
    // Re-granting after a revoke reopens the grant; an existing live grant keeps its original source.
    this.#db.query(`INSERT INTO agent_artifact_grants(revision_id,grantee_request_id,permission,source,call_id,granted_at,revoked_at) VALUES(?,?,'read',?,?,?,NULL)
      ON CONFLICT(revision_id,grantee_request_id) DO UPDATE SET revoked_at=NULL,source=excluded.source,call_id=excluded.call_id,granted_at=excluded.granted_at WHERE revoked_at IS NOT NULL`)
      .run(revisionId, grantee, source, callId, now);
  }
  revokeGrants(revisionId: string, now: number): number {
    return this.#db.query("UPDATE agent_artifact_grants SET revoked_at=? WHERE revision_id=? AND revoked_at IS NULL").run(now, revisionId).changes;
  }

  /** Withdraws one grantee's read; used to roll back input grants of a child that never started. */
  revokeGrant(revisionId: string, granteeRequestId: string, now: number): number {
    return this.#db.query("UPDATE agent_artifact_grants SET revoked_at=? WHERE revision_id=? AND grantee_request_id=? AND revoked_at IS NULL").run(now, revisionId, granteeRequestId).changes;
  }
  /**
   * Hands revisions `requestId` can read to the task that called it. All-or-nothing: one unreadable revision refuses the whole
   * batch (as "not found", like any unreadable id). A root task has no caller. Re-handing is a no-op, and a parent that already
   * reads the revision keeps its original grant. Returns the parent id and the records, for the views the parent will see.
   */
  handoff(requestId: string, revisionIds: readonly string[], now: number): { parentRequestId: string; records: ArtifactRecord[] } {
    const call = this.#collab.findByChild(requestId);
    if (call === null || call.childKind !== "personal") return fail("agent_artifact_not_permitted");
    const ids = [...new Set(revisionIds)];
    if (ids.length === 0 || ids.length > 32) return fail("agent_artifact_invalid_input");
    return this.#db.transaction(() => {
      const records = ids.map(id => this.describe(requestId, id) ?? fail("agent_artifact_not_found"));
      for (const found of records) {
        if (found.userId !== call.userId) return fail("agent_artifact_not_found");
        if (!this.canRead(call.parentRequestId, found.revisionId)) this.#grantRow(found.revisionId, call.parentRequestId, "handoff", call.callId, now);
      }
      return { parentRequestId: call.parentRequestId, records };
    }).immediate();
  }
  /** Revisions a callee passed up to `granteeRequestId` through one call (source 'handoff'), still available. */
  listHandedTo(granteeRequestId: string, callId: string): ArtifactRecord[] {
    return this.#db.query<Row, [string, string]>(`SELECT a.* FROM agent_artifacts a JOIN agent_artifact_grants g ON g.revision_id=a.revision_id
      WHERE g.grantee_request_id=? AND g.call_id=? AND g.source='handoff' AND g.revoked_at IS NULL AND a.state='available' ORDER BY a.created_at, a.revision_id`).all(granteeRequestId, callId).map(record);
  }

  canRead(requestId: string, revisionId: string): boolean {
    if (!UUID.test(revisionId)) return false;
    return this.#db.query(`SELECT 1 FROM agent_artifacts a JOIN agent_artifact_grants g ON g.revision_id=a.revision_id
      WHERE a.revision_id=? AND a.state='available' AND g.grantee_request_id=? AND g.revoked_at IS NULL`).get(revisionId, requestId) !== null;
  }
  hasGrant(requestId: string, revisionId: string): boolean {
    return this.#db.query("SELECT 1 FROM agent_artifact_grants WHERE revision_id=? AND grantee_request_id=? AND revoked_at IS NULL").get(revisionId, requestId) !== null;
  }

  // ------------------------------------------------------------------ queries

  #row(revisionId: string): ArtifactRecord | null {
    const row = this.#db.query<Row, [string]>("SELECT * FROM agent_artifacts WHERE revision_id=?").get(revisionId);
    return row === null ? null : record(row);
  }
  describe(requestId: string, revisionId: string): ArtifactRecord | null {
    return this.canRead(requestId, revisionId) ? this.#row(revisionId) : null;
  }
  list(requestId: string, filter: { callId?: string; artifactId?: string; limit: number }): ArtifactRecord[] {
    const limit = Math.min(Math.max(Math.trunc(filter.limit), 1), 200);
    return this.#db.query<Row, [string, string | null, string | null, number]>(`SELECT a.* FROM agent_artifacts a JOIN agent_artifact_grants g ON g.revision_id=a.revision_id
      WHERE g.grantee_request_id=?1 AND g.revoked_at IS NULL AND a.state='available' AND (?2 IS NULL OR a.call_id=?2) AND (?3 IS NULL OR a.artifact_id=?3)
      ORDER BY a.created_at DESC, a.revision_id LIMIT ?4`).all(requestId, filter.callId ?? null, filter.artifactId ?? null, limit).map(record);
  }
  /** Everything a producer published and still holds (any state but dropped); used for grants on completion. */
  listByProducer(producerRequestId: string): ArtifactRecord[] {
    return this.#db.query<Row, [string]>("SELECT * FROM agent_artifacts WHERE producer_request_id=? AND state='available' ORDER BY created_at, revision_id").all(producerRequestId).map(record);
  }

  // ------------------------------------------------------------------ reads

  /** Bytes of an available revision for a capability link; authorization was decided by the link, not by a reader. */
  readForLink(revisionId: string): { record: ArtifactRecord; bytes: Uint8Array } {
    const found = UUID.test(revisionId) ? this.#row(revisionId) : null;
    if (found === null || found.state !== "available") return fail("agent_artifact_not_found");
    return { record: found, bytes: this.#readFile(found) };
  }

  readBytes(requestId: string, revisionId: string): { record: ArtifactRecord; bytes: Uint8Array } {
    const found = this.describe(requestId, revisionId) ?? fail("agent_artifact_not_found");
    return { record: found, bytes: this.#readFile(found) };
  }
  readText(requestId: string, revisionId: string): { record: ArtifactRecord; text: string } {
    const { record: found, bytes } = this.readBytes(requestId, revisionId);
    if (found.kind !== "text") return fail("agent_artifact_invalid_input");
    try { return { record: found, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) }; } catch { return fail("agent_artifact_failed"); }
  }
  readJson(requestId: string, revisionId: string): { record: ArtifactRecord; data: Record<string, unknown> } {
    const { record: found, bytes } = this.readBytes(requestId, revisionId);
    if (found.kind !== "json") return fail("agent_artifact_invalid_input");
    try {
      const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      if (typeof data !== "object" || data === null || Array.isArray(data)) return fail("agent_artifact_failed");
      return { record: found, data: data as Record<string, unknown> };
    } catch (error) { if (error instanceof AgentArtifactError) throw error; return fail("agent_artifact_failed"); }
  }

  #readFile(found: ArtifactRecord): Uint8Array {
    const path = join(this.#userDir(found.userId, false), found.revisionId);
    let fd: number;
    try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch { return fail("agent_artifact_not_found"); }
    try {
      const info = fstatSync(fd);
      // The record's size bounds the read: a file that grew or shrank is corrupt, not trusted.
      if (!info.isFile() || info.size !== found.sizeBytes) return fail("agent_artifact_failed");
      const buffer = Buffer.alloc(found.sizeBytes);
      let length = 0;
      while (length < buffer.length) {
        const count = readSync(fd, buffer, length, buffer.length - length, null);
        if (count === 0) break;
        length += count;
      }
      if (length !== found.sizeBytes || sha256Of(buffer) !== found.sha256) return fail("agent_artifact_failed");
      return buffer;
    } catch (error) {
      if (error instanceof AgentArtifactError) throw error;
      return fail("agent_artifact_failed");
    } finally { closeSync(fd); }
  }

  // ------------------------------------------------------------------ view

  /** Model-visible projection: provenance relative to the viewer, never a storage reference or user id. */
  toView(found: ArtifactRecord, viewerRequestId: string): AgentArtifactView {
    let origin: AgentArtifactView["origin"];
    const grant = this.#db.query<{ source: ArtifactGrantSource; call_id: string | null }, [string, string]>(
      "SELECT source, call_id FROM agent_artifact_grants WHERE revision_id=? AND grantee_request_id=? AND revoked_at IS NULL").get(found.revisionId, viewerRequestId);
    // Imported content is "external" even for the task that received it (that task is only its recipient).
    if (found.source !== null && Object.hasOwn(found.source, "remote")) origin = "external";
    else if (found.producerRequestId === viewerRequestId) origin = "self";
    // A handoff names the call it travelled through; it counts as "child" only when the viewer is that call's caller.
    else if (grant?.source === "call_result" || (grant?.source === "handoff" && grant.call_id !== null && this.#callerOf(found.userId, grant.call_id) === viewerRequestId) || (found.callId !== null && this.#callerOf(found.userId, found.callId) === viewerRequestId)) origin = "child";
    else origin = "parent";
    return {
      artifact_id: found.artifactId, revision_id: found.revisionId, kind: found.kind, name: found.name,
      ...(found.description === "" ? {} : { description: found.description }), media_type: found.mediaType, size_bytes: found.sizeBytes, sha256: found.sha256, origin,
      ...(found.callId === null ? {} : { call_id: found.callId }), ...(found.source === null ? {} : { source: found.source }),
      ...(found.supersedesRevisionId === null ? {} : { supersedes_revision_id: found.supersedesRevisionId }),
      ...(found.derivedFromRevisionId === null ? {} : { derived_from_revision_id: found.derivedFromRevisionId }),
      state: found.state === "available" || found.state === "revoked" ? found.state : "expired", created_at: found.createdAt,
    };
  }
  #callerOf(userId: string, callId: string): string | null { return this.#collab.get(userId, callId)?.parentRequestId ?? null; }

  // ------------------------------------------------------------------ retention

  /** Expires revisions past retention unless their producer or any grantee is still live; also drops stale pending rows. */
  expire(now: number): number {
    let count = 0;
    const due = this.#db.query<Row, [number]>("SELECT * FROM agent_artifacts WHERE state='available' AND retention_until IS NOT NULL AND retention_until<=?").all(now);
    for (const row of due) {
      if (this.#chainLive(row.producer_request_id)) continue;
      const grantees = this.#db.query<{ grantee_request_id: string }, [string]>(
        "SELECT grantee_request_id FROM agent_artifact_grants WHERE revision_id=? AND revoked_at IS NULL").all(row.revision_id);
      if (grantees.some(grant => this.#chainLive(grant.grantee_request_id))) continue;
      this.#db.query("UPDATE agent_artifacts SET state='expired' WHERE revision_id=? AND state='available'").run(row.revision_id);
      this.#unlink(join(this.#userDir(row.user_id, false), row.revision_id));
      count += 1;
    }
    for (const stale of this.#db.query<Row, [number]>("SELECT * FROM agent_artifacts WHERE state='pending' AND created_at<?").all(now - PENDING_STALE_MS)) {
      this.#unlink(join(this.#userDir(stale.user_id, false), stale.revision_id));
      this.#drop(stale.revision_id);
    }
    return count;
  }
  #chainLive(requestId: string): boolean {
    if (this.#isLive(requestId)) return true;
    const root = this.chainRootOf(requestId);
    return this.#db.query(`SELECT 1 FROM agent_calls WHERE chain_id=? AND state NOT IN (${TERMINAL_SQL})`).get(root) !== null;
  }
  #drop(revisionId: string): void {
    try {
      this.#db.transaction(() => {
        this.#db.query("DELETE FROM agent_artifact_grants WHERE revision_id=?").run(revisionId);
        this.#db.query("DELETE FROM agent_artifacts WHERE revision_id=? AND state='pending'").run(revisionId);
      }).immediate();
    } catch { /* a leftover pending row is dropped by the next expire() */ }
  }

  // ------------------------------------------------------------------ files

  /** `<root>/<user>`: the user id is used verbatim only when it is a plain token, otherwise its hash, so no id can escape the root. */
  #userDir(userId: string, create: boolean): string {
    const name = /^[A-Za-z0-9_-]{1,100}$/.test(userId) ? userId : createHash("sha256").update(userId).digest("hex");
    const dir = join(this.#root, name);
    if (!create) return dir;
    try {
      mkdirSync(join(dir, ".staging"), { recursive: true, mode: 0o700 });
      for (const path of [this.#root, dir, join(dir, ".staging")]) {
        if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isDirectory()) return fail("agent_artifact_failed");
        chmodSync(path, 0o700);
      }
    } catch (error) { if (error instanceof AgentArtifactError) throw error; return fail("agent_artifact_failed"); }
    return dir;
  }
  #writeStaged(path: string, bytes: Uint8Array): void {
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      let offset = 0;
      while (offset < bytes.byteLength) offset += writeSync(fd, bytes, offset, bytes.byteLength - offset);
      bestEffortFsync(fd);
    } finally { closeSync(fd); }
  }
  #unlink(path: string): void {
    try { unlinkSync(path); } catch (error) { if (!hasCode(error, "ENOENT")) { /* best effort: the file is unreachable without a row */ } }
  }
}

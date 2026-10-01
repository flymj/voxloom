import { z } from "zod";
import {
  RunLogCaptureError,
  type RunLogExport, type RunLogIdentity, type RunLogManifest,
  type RunLogStore, type StoredRunLogEvent,
} from "../runtime/run-log-store.ts";
import type { OpsTask } from "./ops-task-schema.ts";

/** Static, non-descriptive codes only. A run-log failure never carries a
 * filesystem path, a run key, an identity hash, a digest or store internals. */
export type RunLogApiErrorCode =
  | "not_found" | "forbidden" | "invalid_cursor" | "log_unavailable" | "log_incomplete";
export class RunLogApiError extends Error {
  constructor(readonly code: RunLogApiErrorCode) {
    super(code); // The code is public vocabulary; nothing else about the archive is.
    this.name = "RunLogApiError";
  }
}

/** Read-only archive port. Deliberately excludes begin/append/finish/markIncomplete/
 * recover: this HTTP read path can never create, mutate, seal or steal an account's
 * private archive, and it never learns the account root it is pointed at. */
export type RunLogReadPort = Pick<RunLogStore, "manifest" | "read" | "export">;

export const RUN_LOG_PAGE = Object.freeze({ defaultLimit: 20, maxLimit: 200 });
export const RUN_LOG_EXPORT_CONTENT_TYPE = "text/plain; charset=utf-8";
const cursorText = z.string().max(256).regex(/^[A-Za-z0-9_-]+$/u);
const limitText = z.string().regex(/^(?:0|[1-9][0-9]*)$/u).transform(Number)
  .refine((value) => Number.isSafeInteger(value) && value >= 1 && value <= RUN_LOG_PAGE.maxLimit);
/** Strict query contracts. Unknown, repeated or oversized parameters are rejected
 * before any archive access; a cursor is opaque and re-validated by the store. */
export const runLogPageQuery = z.object({ cursor: cursorText.optional(), limit: limitText.optional() }).strict();
export const runLogExportQuery = z.object({}).strict();

export type RunLogStatus = "not_started" | "recording" | "complete" | "incomplete";
export type RunLogGapView = { reason: string; afterSequence: number; bytes: number; unknown: boolean };
export type RunLogManifestView = {
  status: Exclude<RunLogStatus, "not_started">;
  sealedAt: number | null; inputBytes: number; retainedContentBytes: number;
  eventCount: number; gaps: RunLogGapView[];
};
export type RunLogEventView = {
  index: number; part: number; stream: "stdout" | "stderr" | "event";
  timestamp: number; source: string; callId: string | null; content: string;
};
export type RunLogPageView = {
  status: RunLogStatus; manifest: RunLogManifestView | null;
  events: RunLogEventView[]; nextCursor: string | null;
};
export type RunLogDownloadView = {
  filename: string; contentType: string; content: string; bytes: number;
  status: "complete"; eventCount: number; fragments: number;
};
export type RunLogReply<T> = { status: number; body: T };
export type RunLogRequestContext = {
  /** The durable task row already resolved inside the authenticated owner's scope. */
  task: OpsTask;
  reader: RunLogReadPort | null | undefined;
};

/** The ONLY identity derivation for the read path: the durable task row. No field
 * comes from a URL segment, query parameter, header or body. The row carries no
 * attempt identity, so none is invented — a guessed attemptId would address a
 * different archive than the writer sealed. */
export function opsRunLogIdentity(task: OpsTask): RunLogIdentity | null {
  if (task.runId === null) return null;
  return {
    provider: task.scope.provider, installationId: task.scope.installationId,
    bindingEpoch: task.scope.bindingEpoch, agentId: task.scope.agentId,
    taskId: task.taskId, runId: task.runId,
  };
}

/** Bounded, cursor-paged read. Log completeness is reported from the archive's own
 * manifest and is independent of task state, notification state or capture state. */
export function readRunLogPage(
  context: RunLogRequestContext, input: { cursor?: string | undefined; limit?: number | undefined } = {},
): RunLogReply<RunLogPageView> {
  const identity = opsRunLogIdentity(context.task);
  // A task with no durable run binding has no archive at all. That is an explicit
  // "not started" fact, never an empty log that could be read as complete.
  if (identity === null) {
    return { status: 200, body: { status: "not_started", manifest: null, events: [], nextCursor: null } };
  }
  const reader = requireReader(context);
  const limit = z.number().int().min(1).max(RUN_LOG_PAGE.maxLimit).parse(input.limit ?? RUN_LOG_PAGE.defaultLimit);
  const page = attempt(() => reader.read(identity, { limit, ...(input.cursor === undefined ? {} : { cursor: input.cursor }) }));
  const manifest = attempt(() => reader.manifest(identity));
  return {
    status: 200,
    body: { status: manifest.status, manifest: manifestView(manifest),
      events: page.events.map(eventView), nextCursor: page.nextCursor },
  };
}

/** Whole-archive download built from the store's lazy verified export. Consuming the
 * iterator to completion IS the verification, so a tampered or truncated archive
 * fails closed with a static code and no bytes; a partial file is never presented
 * as complete, and a recording/incomplete archive is refused rather than shipped. */
export function readRunLogExport(context: RunLogRequestContext): RunLogReply<RunLogDownloadView> {
  const identity = opsRunLogIdentity(context.task);
  if (identity === null) throw new RunLogApiError("log_unavailable");
  const reader = requireReader(context);
  const snapshot: RunLogExport = attempt(() => reader.export(identity));
  if (snapshot.manifest.status !== "complete") throw new RunLogApiError("log_incomplete");
  let content = "", fragments = 0;
  attempt(() => { for (const event of snapshot.events) { content += event.content; fragments++; } });
  const bytes = Buffer.byteLength(content, "utf8");
  // Every fragment is digest-verified on read; a byte total that disagrees with the
  // sealed manifest means the archive is not what it claims to be.
  if (bytes !== snapshot.manifest.retainedContentBytes) throw new RunLogApiError("log_unavailable");
  return {
    status: 200,
    body: { filename: logFilename(context.task.taskId), contentType: RUN_LOG_EXPORT_CONTENT_TYPE,
      content, bytes, status: "complete", eventCount: snapshot.manifest.eventCount, fragments },
  };
}

function requireReader(context: RunLogRequestContext): RunLogReadPort {
  // An account whose host has not mounted an archive reader has no readable log.
  if (context.reader === undefined || context.reader === null) throw new RunLogApiError("log_unavailable");
  return context.reader;
}
function attempt<T>(operation: () => T): T {
  try { return operation(); } catch (error) { throw translate(error); }
}
function translate(error: unknown): RunLogApiError {
  if (error instanceof RunLogApiError) return error;
  if (error instanceof RunLogCaptureError) {
    switch (error.code) {
      case "INVALID_CURSOR": return new RunLogApiError("invalid_cursor");
      // A derived identity that does not own the archive it addressed is an
      // authority failure, not a missing item.
      case "IDENTITY_MISMATCH": case "NOT_OWNER": case "RECOVERY_DENIED": return new RunLogApiError("forbidden");
      // NOT_FOUND, CORRUPT, UNSAFE_STORAGE, SEALED, EVENT_CONFLICT, RUN_LIMIT,
      // ACCOUNT_LIMIT, WRITE_FAILED and INVALID_ARGUMENT: unreadable archive.
      default: return new RunLogApiError("log_unavailable");
    }
  }
  // Native fs/sql errors can embed absolute paths; they never leave as text.
  return new RunLogApiError("log_unavailable");
}
function manifestView(manifest: RunLogManifest): RunLogManifestView {
  return {
    status: manifest.status, sealedAt: manifest.sealedAt, inputBytes: manifest.inputBytes,
    retainedContentBytes: manifest.retainedContentBytes, eventCount: manifest.eventCount,
    // Reason, position, size and uncertainty only. The stored detail text, every
    // digest, the run key and all identity hashes stay inside the archive.
    gaps: manifest.gaps.map((gap) => ({ reason: gap.reason, afterSequence: gap.afterSequence, bytes: gap.bytes, unknown: gap.unknown })),
  };
}
function eventView(event: StoredRunLogEvent): RunLogEventView {
  return {
    index: event.index, part: event.part, stream: event.stream, timestamp: event.timestamp,
    source: event.source, callId: event.callId ?? null, content: event.content,
  };
}
function logFilename(taskId: string): string {
  // Opaque host ID, already constrained by opsTaskIdSchema; re-sanitized so no
  // separator can survive into a Content-Disposition filename.
  const safe = taskId.replace(/[^A-Za-z0-9._-]/gu, "-").slice(0, 64);
  return `ops-run-log-${safe === "" ? "task" : safe}.log`;
}

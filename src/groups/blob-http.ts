/**
 * Group chat G4: the HTTP shape of blobs, one implementation for both doors (the Agent API's owner door and the group link between engines).
 *
 *   HEAD /groups/:id/blobs/:sha256         200 held (Content-Length), 202 partial upload (`X-Blob-Received`), 404 absent, 410 removed or expired
 *   GET  /groups/:id/blobs/:sha256         200, or 206 for `Range: bytes=a-b | a- | -n` (one range); 416 when unsatisfiable
 *   GET  /groups/:id/blobs/:sha256/meta    {sha256, state, size, mediaType, kind, width?, height?, received?}
 *   PUT  /groups/:id/blobs/:sha256         the whole blob, or one range with `Content-Range: bytes <start>-<end>/<total>`; 200 complete, 202 partial
 *
 * An upload is resumable: HEAD says how many bytes the engine has, the next PUT continues there; a wrong start is 409 `offset_mismatch` with
 * `details.received`. The last range completes the blob only when its SHA-256 equals the name (else 400 `hash_mismatch`, nothing kept).
 * A request carries at most 8 MiB; larger files go in ranges. The type a blob is served as is the engine's sniffed one, never from a name.
 */
import { GroupError } from "./model.ts";
import type { BlobFacts } from "./attachments.ts";
import type { ReceiveResult } from "./blobs.ts";

export type BlobWho = { kind: "account"; accountId: string } | { kind: "engine"; engineId: string };
export type BlobStateName = "held" | "partial" | "remote" | "removed" | "expired" | "absent";
export interface BlobStatus { sha256: string; state: BlobStateName; facts?: BlobFacts; received?: number }
export interface BlobService {
  blobStatus(who: BlobWho, groupId: string, sha256: string): BlobStatus;
  blobReceive(who: BlobWho, groupId: string, sha256: string, input: { start: number; total: number; body: ReadableStream<Uint8Array> | null }): Promise<ReceiveResult>;
  blobFile(who: BlobWho, groupId: string, sha256: string): Promise<{ facts: BlobFacts; path: string }>;
}

const STATUS: Record<GroupError["code"], number> = { invalid_request: 400, not_found: 404, not_granted: 403, idempotency_conflict: 409, revision_conflict: 409, unavailable: 503, payload_too_large: 413, placement_elsewhere: 409 };
const BASE_HEADERS = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" } as const;

export function blobFailure(error: GroupError): Response {
  return Response.json({ code: error.code, message: error.message, details: { toolCode: error.reason, ...(error.extra ?? {}) } }, { status: error.reason === "blob_removed" || error.reason === "blob_expired" ? 410 : STATUS[error.code], headers: BASE_HEADERS });
}

/** `Range: bytes=a-b`, `a-` or `-n` against a blob of `size` bytes: the inclusive byte positions, "none" for no (or an ignorable) header, "unsatisfiable". */
export function parseRange(header: string | null, size: number): { start: number; end: number } | "none" | "unsatisfiable" {
  if (header === null) return "none";
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header.trim());
  if (match === null) return "none"; // multiple ranges and other units are ignored: the whole blob is served
  const [, first, last] = match as unknown as [string, string, string];
  if (first === "" && last === "") return "none";
  if (first === "") {
    const count = Number(last);
    if (!Number.isSafeInteger(count) || count < 1) return "unsatisfiable";
    return { start: Math.max(0, size - count), end: size - 1 };
  }
  const start = Number(first);
  const end = last === "" ? size - 1 : Math.min(Number(last), size - 1);
  if (!Number.isSafeInteger(start) || start >= size || end < start) return "unsatisfiable";
  return { start, end };
}

/** Serves one blob request. `who` is already authenticated by the door; the service decides membership. */
export async function handleBlobRequest(request: Request, service: BlobService, who: BlobWho, groupId: string, sha256: string, meta: boolean): Promise<Response> {
  try {
    if (meta) {
      if (request.method !== "GET") throw new GroupError("invalid_request", "method_not_allowed", "GET is required.");
      const status = service.blobStatus(who, groupId, sha256);
      if (status.state === "absent") throw new GroupError("not_found", "blob_not_found", "No such blob in this group.");
      return Response.json({ sha256, state: status.state, ...(status.facts === undefined ? {} : { size: status.facts.size, mediaType: status.facts.mediaType, kind: status.facts.kind, ...(status.facts.width === undefined ? {} : { width: status.facts.width, height: status.facts.height }) }), ...(status.received === undefined ? {} : { received: status.received }) }, { headers: BASE_HEADERS });
    }
    if (request.method === "HEAD") {
      const status = service.blobStatus(who, groupId, sha256);
      const headers: Record<string, string> = { ...BASE_HEADERS, "x-blob-state": status.state, "accept-ranges": "bytes" };
      if (status.state === "held" && status.facts !== undefined) return new Response(null, { status: 200, headers: { ...headers, "content-length": String(status.facts.size), "content-type": status.facts.mediaType, etag: `"${sha256}"` } });
      if (status.state === "partial") return new Response(null, { status: 202, headers: { ...headers, "x-blob-received": String(status.received ?? 0) } });
      if (status.state === "remote" && status.facts !== undefined) return new Response(null, { status: 200, headers: { ...headers, "content-length": String(status.facts.size), "content-type": status.facts.mediaType, etag: `"${sha256}"` } });
      return new Response(null, { status: status.state === "removed" || status.state === "expired" ? 410 : 404, headers });
    }
    if (request.method === "GET") {
      const { facts, path } = await service.blobFile(who, groupId, sha256);
      const headers: Record<string, string> = { ...BASE_HEADERS, "cache-control": "private, max-age=3600, immutable", "accept-ranges": "bytes", etag: `"${sha256}"`, "content-type": facts.mediaType, "content-disposition": "attachment" };
      const range = parseRange(request.headers.get("range"), facts.size);
      if (range === "unsatisfiable") return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${facts.size}` } });
      if (range === "none") return new Response(Bun.file(path), { status: 200, headers: { ...headers, "content-length": String(facts.size) } });
      return new Response(Bun.file(path).slice(range.start, range.end + 1), { status: 206, headers: { ...headers, "content-range": `bytes ${range.start}-${range.end}/${facts.size}`, "content-length": String(range.end - range.start + 1) } });
    }
    if (request.method === "PUT") {
      const declared = request.headers.get("content-length");
      const length = declared === null ? null : Number(declared);
      if (length !== null && (!Number.isSafeInteger(length) || length < 0)) throw new GroupError("invalid_request", "invalid_range", "Content-Length is not valid.");
      const contentRange = request.headers.get("content-range");
      let start = 0; let total: number;
      if (contentRange === null) {
        if (length === null || length < 1) throw new GroupError("invalid_request", "length_required", "Send the blob with a Content-Length, or as ranges with Content-Range: bytes <start>-<end>/<total>.");
        total = length;
      } else {
        const match = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(contentRange.trim());
        if (match === null) throw new GroupError("invalid_request", "invalid_range", "Content-Range must be bytes <start>-<end>/<total>.");
        start = Number(match[1]); const end = Number(match[2]); total = Number(match[3]);
        if (![start, end, total].every(Number.isSafeInteger) || end < start || end >= total) throw new GroupError("invalid_request", "invalid_range", "Content-Range is not a valid range of the blob.");
        if (length !== null && length !== end - start + 1) throw new GroupError("invalid_request", "invalid_range", "Content-Length does not match Content-Range.");
      }
      const result = await service.blobReceive(who, groupId, sha256, { start, total, body: request.body });
      if (result.state === "partial") return Response.json({ sha256, state: "partial", received: result.received, size: total }, { status: 202, headers: BASE_HEADERS });
      const { blob } = result;
      return Response.json({ sha256, state: "complete", size: blob.size, mediaType: blob.mediaType, kind: blob.kind, ...(blob.width === undefined ? {} : { width: blob.width, height: blob.height }), replayed: result.replayed }, { status: 200, headers: BASE_HEADERS });
    }
    throw new GroupError("invalid_request", "method_not_allowed", "GET, HEAD or PUT is required.");
  } catch (error) {
    if (error instanceof GroupError) return blobFailure(error);
    throw error;
  }
}

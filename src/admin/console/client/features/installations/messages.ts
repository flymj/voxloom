import { describeError } from "../../ui/index.ts";

const CJK = /[㐀-鿿]/u;
/** Chinese text for any failure. A plain Error whose own message is already Chinese (receipt checks in model.ts) is kept;
 * every other failure goes through describeError, so no English text or request_failed reaches the page. */
export function explain(error: unknown): string {
  const row = (error !== null && typeof error === "object" ? error : {}) as { code?: unknown; message?: unknown };
  if (typeof row.code !== "string" && typeof row.message === "string" && CJK.test(row.message)) return row.message;
  return describeError(error).message;
}
/** A stale-revision rejection: HTTP 409 carrying no other specific code. */
export function isRevisionConflict(error: unknown): boolean {
  const row = (error !== null && typeof error === "object" ? error : {}) as { status?: unknown; code?: unknown };
  return row.status === 409 && (row.code === undefined || row.code === "revision_conflict" || row.code === "conflict" || row.code === "request_failed");
}
/** The page was left or the session changed while a request was in flight: nothing to report. */
export function isStale(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

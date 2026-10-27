import { ApiError } from "../../core/errors.ts";
import type { ApiOptions } from "../../core/api.ts";
import { sha256Bytes } from "../../core/sha256.ts";
import { LIMITS, errorCodeOf, errorExtraOf, parseJob, type JobView } from "./create-model.ts";

export const JOBS = "/knowledge/create-jobs";
/** A file the user picked; kept in memory only (never persisted). `slice` is the browser Blob API. */
export interface PickedFile { relPath: string; size: number; file: { slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> } } }

export async function digestHex(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    try { return Array.from(new Uint8Array(await subtle.digest("SHA-256", bytes as BufferSource)), b => b.toString(16).padStart(2, "0")).join(""); } catch { /* HTTP origin: fall through */ }
  }
  return sha256Bytes(bytes);
}

export interface UploadOptions {
  request: (path: string, options?: ApiOptions) => Promise<unknown>;
  /** Throws when the page or account scope is gone. */
  check: () => void;
  job: JobView;
  picked: ReadonlyMap<string, PickedFile>;
  onProgress: (done: number, total: number) => void;
}
export const pickedKey = (relPath: string, size: number) => relPath + "\u0000" + size;
/** Which of the job's files have no matching pick (relPath + size). */
export function missingFiles(job: JobView, picked: ReadonlyMap<string, PickedFile>): string[] {
  return (job.files ?? []).filter(f => !picked.has(pickedKey(f.relPath, f.size))).map(f => f.relPath);
}

/** Sequential 1 MiB chunks; resumes from the server's `received` (job.files) and re-syncs on offset_mismatch. */
export async function uploadJobFiles(o: UploadOptions): Promise<void> {
  const files = o.job.files ?? [];
  const total = files.reduce((sum, f) => sum + f.size, 0);
  const have = new Map(files.map(f => [f.fileId, Math.min(f.received, f.size)]));
  const report = () => { let done = 0; for (const v of have.values()) done += v; o.onProgress(done, total); };
  report();
  for (const f of files) {
    const pick = o.picked.get(pickedKey(f.relPath, f.size));
    if (!pick) throw new ApiError(0, "file_missing", "缺少文件：" + f.relPath);
    let offset = Math.min(f.received, f.size), resyncs = 0;
    while (offset < f.size) {
      o.check();
      const bytes = new Uint8Array(await pick.file.slice(offset, Math.min(offset + LIMITS.chunkBytes, f.size)).arrayBuffer());
      const sha256 = await digestHex(bytes);
      o.check();
      try {
        const raw = await o.request(JOBS + "/" + encodeURIComponent(o.job.jobId) + "/files/" + encodeURIComponent(f.fileId) + "?offset=" + offset, { method: "PUT", octet: { bytes, sha256 } });
        o.check();
        const received = (raw as { received?: unknown } | null)?.received;
        offset = typeof received === "number" && received > offset && received <= f.size ? received : offset + bytes.length;
      } catch (error) {
        o.check();
        if (errorCodeOf(error) !== "offset_mismatch" || ++resyncs > 3) throw error;
        let received = errorExtraOf(error)["received"];
        if (typeof received !== "number") {
          const fresh = parseJob(await o.request(JOBS + "/" + encodeURIComponent(o.job.jobId)));
          received = fresh?.files?.find(x => x.fileId === f.fileId)?.received;
        }
        if (typeof received !== "number" || received > f.size) throw error;
        offset = received;
      }
      have.set(f.fileId, offset); report();
    }
  }
}

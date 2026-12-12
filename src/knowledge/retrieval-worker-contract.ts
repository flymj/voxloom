// Imported by main before the isolated early role: keep this contract dependency-free.

/** Reserved process role flag for off-main-thread read-only personal memory retrieval. */
export const MEMORY_RETRIEVAL_WORKER_FLAG = "--memory-retrieval-worker-v1";

export const DEFAULT_MEMORY_RETRIEVAL_TIMEOUT_MS = 2_500;

export interface MemoryRetrievalWorkerRequest {
  id: number;
  dbPath: string;
  query: string;
  mode: "small" | "large";
  now: number;
  expired?: "exclude" | "include";
  unconfirmed?: "exclude" | "include";
  maxResults?: number;
  maxPerDocument?: number;
  evidenceCharacters?: number;
  personal?: boolean;
}

export interface MemoryRetrievalWorkerResponse {
  id: number;
  ok: boolean;
  segmentIds?: string[];
  error?: string;
}

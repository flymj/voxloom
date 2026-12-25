import { Database } from "bun:sqlite";

import {
  countActiveStaticDocuments,
  queryDynamicCandidatesFromDatabase,
} from "./dynamic-retrieval-query.ts";
import {
  queryPhrasings,
  scoreAndSelectCandidateHits,
  SMALL_RETRIEVAL_CHAR_BUDGET,
  SMALL_RETRIEVAL_MAX_ENTRIES,
} from "./retriever.ts";
import type {
  MemoryRetrievalWorkerRequest,
  MemoryRetrievalWorkerResponse,
} from "./retrieval-worker-contract.ts";

function executeQuery(request: MemoryRetrievalWorkerRequest): string[] {
  const normalized = request.query.normalize("NFKC").trim();
  if (normalized === "" || normalized.length > 64_000) return [];
  if (!Number.isSafeInteger(request.now) || request.now < 0) {
    throw new Error("knowledge clock is invalid");
  }
  const phrasings = queryPhrasings(normalized);
  const terms = [...new Set(phrasings.flat())];
  if (terms.length === 0) return [];
  const small = request.mode === "small";
  const maxResultsBase = request.maxResults ?? 6;
  const maxPerDocument = request.maxPerDocument ?? 2;
  const evidenceBase = request.evidenceCharacters ?? 6_000;
  const maxResults = small ? Math.min(maxResultsBase, SMALL_RETRIEVAL_MAX_ENTRIES) : maxResultsBase;
  const evidenceCharacters = small ? Math.min(evidenceBase, SMALL_RETRIEVAL_CHAR_BUDGET) : evidenceBase;
  const personal = request.personal ?? true;
  const includeUnconfirmed = (request.unconfirmed ?? (personal ? "include" : "exclude")) === "include";

  const db = new Database(request.dbPath, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 1000; PRAGMA query_only = ON;");
    const documentCount = Math.max(1, countActiveStaticDocuments(db, request.now));
    const rows = queryDynamicCandidatesFromDatabase(db, terms, request.now, {
      includeExpired: request.expired === "include",
    });
    const hits = scoreAndSelectCandidateHits(rows, terms, {
      documentCount,
      personal,
      sources: "dynamic",
      includeUnconfirmed,
      small,
      maxResults,
      maxPerDocument,
      evidenceCharacters,
      now: request.now,
      phrasings,
    });
    return hits.map((hit) => hit.segmentId);
  } finally {
    db.close();
  }
}

export async function runMemoryRetrievalWorker(): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  const write = (response: MemoryRetrievalWorkerResponse): void => {
    process.stdout.write(`${JSON.stringify(response)}\n`);
  };

  const reader = Bun.stdin.stream().getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line !== "") {
          let id = 0;
          try {
            const parsed = JSON.parse(line) as MemoryRetrievalWorkerRequest;
            id = typeof parsed.id === "number" ? parsed.id : 0;
            const segmentIds = executeQuery(parsed);
            write({ id, ok: true, segmentIds });
          } catch (error) {
            write({
              id,
              ok: false,
              error: error instanceof Error ? error.message.slice(0, 200) : "retrieval_worker_failed",
            });
          }
        }
        newline = buffer.indexOf("\n");
      }
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}

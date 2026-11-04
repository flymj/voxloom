import type { Database } from "bun:sqlite";

import { maskSecrets } from "../trace/run-trace.ts";
import type { MemoryEntry } from "./memory-lifecycle.ts";
import { HOST_OUTCOME_ACTOR, HOST_OUTCOME_ORIGIN, MemoryLifecycleError } from "./memory-lifecycle.ts";
import {
  OUTCOME_INDEX_MAX_TARGETS, OUTCOME_MAX_AGE_MS, OUTCOME_MAX_ENTRIES, outcomeTargetKey,
  type OutcomeCode, type OutcomeObservation,
} from "./outcome-observer.ts";
import type { WorkspaceStore } from "../workspaces/workspace-store.ts";

/**
 * Outcome memory storage (design 2026-11-04 section 2). One memory_outcome_index
 * row per target counts failures; at most one live `host_outcome` entry per
 * target carries the text. Every entry write goes through MemoryLifecycleService
 * (learning gate, dedupe, tombstones, audit) as the host actor.
 */

export interface OutcomeIndexRow {
  targetKey: string;
  targetKind: string;
  targetLabel: string;
  candidateId: string | null;
  failures: number;
  firstFailedAt: number | null;
  lastFailedAt: number | null;
  lastSucceededAt: number | null;
  lastCode: OutcomeCode | null;
  updatedAt: number;
}

interface IndexRecord {
  target_key: string; target_kind: string; target_label: string; candidate_id: string | null; failures: number;
  first_failed_at: number | null; last_failed_at: number | null; last_succeeded_at: number | null; last_code: string | null; updated_at: number;
}

function fromRecord(row: IndexRecord): OutcomeIndexRow {
  return {
    targetKey: row.target_key, targetKind: row.target_kind, targetLabel: row.target_label, candidateId: row.candidate_id,
    failures: row.failures, firstFailedAt: row.first_failed_at, lastFailedAt: row.last_failed_at,
    lastSucceededAt: row.last_succeeded_at, lastCode: row.last_code as OutcomeCode | null, updatedAt: row.updated_at,
  };
}

/** Thin accessor over memory_outcome_index; WorkspaceStore hands it out so callers never see the raw database. */
export class OutcomeIndex {
  constructor(private readonly db: Database) {}

  get(targetKey: string): OutcomeIndexRow | null {
    const row = this.db.query("SELECT * FROM memory_outcome_index WHERE target_key=?").get(targetKey) as IndexRecord | null;
    return row === null ? null : fromRecord(row);
  }

  byCandidate(candidateId: string): OutcomeIndexRow | null {
    const row = this.db.query("SELECT * FROM memory_outcome_index WHERE candidate_id=?").get(candidateId) as IndexRecord | null;
    return row === null ? null : fromRecord(row);
  }

  count(): number {
    return Number((this.db.query("SELECT COUNT(*) AS n FROM memory_outcome_index").get() as { n: number }).n);
  }

  list(): OutcomeIndexRow[] {
    return (this.db.query("SELECT * FROM memory_outcome_index ORDER BY COALESCE(last_failed_at,0) DESC,target_key").all() as IndexRecord[]).map(fromRecord);
  }

  upsert(row: OutcomeIndexRow): void {
    this.db.query(`INSERT INTO memory_outcome_index(target_key,target_kind,target_label,candidate_id,failures,first_failed_at,last_failed_at,
        last_succeeded_at,last_code,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(target_key) DO UPDATE SET target_kind=excluded.target_kind,target_label=excluded.target_label,candidate_id=excluded.candidate_id,
        failures=excluded.failures,first_failed_at=excluded.first_failed_at,last_failed_at=excluded.last_failed_at,
        last_succeeded_at=excluded.last_succeeded_at,last_code=excluded.last_code,updated_at=excluded.updated_at`)
      .run(row.targetKey, row.targetKind, row.targetLabel, row.candidateId, row.failures, row.firstFailedAt, row.lastFailedAt,
        row.lastSucceededAt, row.lastCode, row.updatedAt);
  }

  delete(targetKey: string): void {
    this.db.query("DELETE FROM memory_outcome_index WHERE target_key=?").run(targetKey);
  }
}

export interface OutcomeRecordContext {
  sourceRuntimeRunId: string;
  sourceForgetEpoch: number;
  createdByAgentId: string | null;
  now: number;
}

function live(entry: MemoryEntry | null, now: number): entry is MemoryEntry {
  return entry !== null && entry.status === "active" && entry.origin === HOST_OUTCOME_ORIGIN && (entry.expiresAt === null || entry.expiresAt > now);
}

export class OutcomeMemory {
  readonly #store: WorkspaceStore;

  constructor(store: WorkspaceStore) {
    this.#store = store;
  }

  record(observations: readonly OutcomeObservation[], ctx: OutcomeRecordContext): { recorded: number; retired: number; suppressed: number } {
    const memory = this.#store.memory();
    const index = this.#store.outcomeIndex();
    const result = { recorded: 0, retired: 0, suppressed: 0 };
    for (const observation of observations) {
      const key = outcomeTargetKey(observation.target);
      const previous = index.get(key);
      const current = previous?.candidateId == null ? null : memory.get(previous.candidateId);
      if (observation.outcome === "succeeded") {
        // Nothing to recover from: a success never creates an index row.
        if (previous === null) continue;
        if (live(current, ctx.now)) {
          try {
            memory.retire(current.candidateId, HOST_OUTCOME_ACTOR, ctx.now);
            result.retired += 1;
          } catch (error) {
            if (!(error instanceof MemoryLifecycleError)) throw error;
          }
        }
        index.upsert({ ...previous, candidateId: null, failures: 0, lastSucceededAt: ctx.now, updatedAt: ctx.now });
        continue;
      }
      const code = observation.code ?? "other_failure";
      const failures = (previous?.failures ?? 0) + 1;
      const title = `${observation.target.label} 失败`.slice(0, 120);
      const stamp = new Date(ctx.now).toISOString().slice(0, 19);
      const content = maskSecrets(`${observation.target.label}｜${code}｜累计失败 ${failures} 次｜${stamp}${observation.excerpt === "" ? "" : `｜${observation.excerpt}`}`);
      let candidateId: string | null = null;
      if (live(current, ctx.now)) {
        try {
          candidateId = memory.supersede(current.candidateId, { title, content }, HOST_OUTCOME_ACTOR, ctx.now).entry.candidateId;
          result.recorded += 1;
        } catch (error) {
          if (!(error instanceof MemoryLifecycleError)) throw error;
          result.suppressed += 1;
        }
      } else {
        const created = memory.create({
          origin: HOST_OUTCOME_ORIGIN, kind: "outcome", title, content,
          learning: { sourceForgetEpoch: ctx.sourceForgetEpoch },
          activate: { tier: "observation" }, contentForm: "summary",
          sourceRuntimeRunId: `${ctx.sourceRuntimeRunId}:outcome:${key}`,
          createdByAgentId: ctx.createdByAgentId, createdAt: ctx.now,
        });
        if (created.outcome === "created") {
          candidateId = created.entry.candidateId;
          result.recorded += 1;
        } else {
          result.suppressed += 1;
          const reason = created.outcome === "suppressed" ? created.reason : created.outcome;
          memory.recordAudit("outcome.suppressed", { target_key: key, reason });
        }
      }
      index.upsert({
        targetKey: key, targetKind: observation.target.kind, targetLabel: observation.target.label.slice(0, 200), candidateId, failures,
        firstFailedAt: previous === null || previous.failures === 0 ? ctx.now : previous.firstFailedAt ?? ctx.now,
        lastFailedAt: ctx.now, lastSucceededAt: previous?.lastSucceededAt ?? null, lastCode: code, updatedAt: ctx.now,
      });
    }
    return result;
  }

  /** Live, unrecovered failures within the age window, newest failure first, at most OUTCOME_MAX_ENTRIES. */
  activeFailures(now: number): MemoryEntry[] {
    const memory = this.#store.memory();
    const out: MemoryEntry[] = [];
    for (const row of this.#store.outcomeIndex().list()) {
      if (row.candidateId === null || row.lastFailedAt === null || now - row.lastFailedAt > OUTCOME_MAX_AGE_MS) continue;
      const entry = memory.get(row.candidateId);
      if (!live(entry, now)) continue;
      out.push(entry);
      if (out.length >= OUTCOME_MAX_ENTRIES) break;
    }
    return out;
  }

  /** Keeps the index bounded (oldest failures leave first) and retires failure rows older than the age window. */
  sweep(now: number): { evicted: number } {
    const memory = this.#store.memory();
    const index = this.#store.outcomeIndex();
    const retireLive = (row: OutcomeIndexRow): void => {
      if (row.candidateId === null) return;
      const entry = memory.get(row.candidateId);
      if (!live(entry, now)) return;
      try { memory.retire(entry.candidateId, HOST_OUTCOME_ACTOR, now); } catch (error) { if (!(error instanceof MemoryLifecycleError)) throw error; }
    };
    let evicted = 0;
    const rows = index.list();
    for (const row of rows) {
      if (row.candidateId !== null && row.lastFailedAt !== null && now - row.lastFailedAt > OUTCOME_MAX_AGE_MS) {
        retireLive(row);
        index.upsert({ ...row, candidateId: null, updatedAt: now });
      }
    }
    // list() is newest failure first, so the tail is what goes.
    for (const row of rows.slice(OUTCOME_INDEX_MAX_TARGETS)) {
      retireLive(row);
      index.delete(row.targetKey);
      evicted += 1;
    }
    return { evicted };
  }
}

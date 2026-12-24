import type { Database } from "bun:sqlite";
import type { SQL } from "bun";
import { parseCheckpointState } from "./checkpoint-state.ts";
import { PgLoopStore } from "./store.pg.ts";
import type { LoopRecord } from "./store.ts";

// SQLite → PostgreSQL loop migration (design §6.5(1)). Copies the whole state
// machine — loops, cycle history and every revision/generation/checkpoint
// field — into the PG adapter's schema without touching transition semantics.
// Idempotent per (loop_id, generation, revision): an identical target row is
// skipped, a diverged one raises loop_conflict instead of being overwritten.
// Scheduler leases and steering messages are runtime-local and stay behind.

type SqliteLoopRow = {
  loop_id: string; conversation_key: string; agent_id: string; goal: string; resources: string; source: string; session_key: string;
  status: LoopRecord["status"]; revision: number; generation: number; request_id: string | null; next_wake_at: number | null;
  summary: string; checkpoint: string | null; last_error: string | null; updated_at: number; intent: string | null; wake_requested: number;
  resumed_block_reason: string | null; checkpoint_state: string | null; block_notified_revision: number | null;
};
type SqliteCycleRow = { loop_id: string; generation: number; request_id: string; started_at: number; ended_at: number | null };
type CycleHistory = { generation: number; started_at: number; ended_at: number | null };

function sqliteRecord(r: SqliteLoopRow): LoopRecord {
  return {
    loopId: r.loop_id, conversationKey: r.conversation_key, agentId: r.agent_id, goal: r.goal,
    resources: JSON.parse(r.resources), source: JSON.parse(r.source), sessionKey: r.session_key,
    status: r.status, revision: r.revision, generation: r.generation, requestId: r.request_id,
    nextWakeAt: r.next_wake_at, summary: r.summary, checkpoint: r.checkpoint, lastError: r.last_error,
    updatedAt: r.updated_at, resumedBlockReason: r.resumed_block_reason ?? null,
    checkpointState: parseCheckpointState(r.checkpoint_state ?? null), blockNotifiedRevision: r.block_notified_revision ?? null,
  };
}

export type LoopMigrationReport = {
  dryRun: boolean;
  loops: { migrated: number; skipped: number };
  cycles: { migrated: number; skipped: number };
};

const DRY_RUN_ROLLBACK = "loop_migration_dry_run";

/** Copy every loop and cycle into the PG schema. `dryRun` executes the same
 * statements inside a transaction that is rolled back, so the counts and
 * conflict checks are exact while the target keeps its prior content. */
export async function migrateLoopStore(source: Database, target: SQL, options: { dryRun?: boolean } = {}): Promise<LoopMigrationReport> {
  const dryRun = options.dryRun ?? false;
  const loops = source.query("SELECT * FROM agent_loops ORDER BY loop_id").all() as SqliteLoopRow[];
  const cycles = source.query("SELECT * FROM agent_loop_cycles ORDER BY loop_id,generation").all() as SqliteCycleRow[];
  const report: LoopMigrationReport = { dryRun, loops: { migrated: 0, skipped: 0 }, cycles: { migrated: 0, skipped: 0 } };
  await new PgLoopStore(target).init();
  try {
    await target.begin(async tx => {
      for (const row of loops) {
        const [existing] = await tx`SELECT generation,revision FROM agent_loops WHERE loop_id=${row.loop_id}`;
        if (existing) {
          if (Number(existing.generation) === row.generation && Number(existing.revision) === row.revision) { report.loops.skipped++; continue; }
          throw new Error(`loop_conflict:${row.loop_id}`);
        }
        await tx`INSERT INTO agent_loops(loop_id,conversation_key,agent_id,goal,resources,source,session_key,status,revision,generation,
            request_id,next_wake_at,summary,checkpoint,last_error,updated_at,intent,wake_requested,resumed_block_reason,checkpoint_state,block_notified_revision)
          VALUES(${row.loop_id},${row.conversation_key},${row.agent_id},${row.goal},${row.resources}::jsonb,${row.source}::jsonb,${row.session_key},
            ${row.status},${row.revision},${row.generation},${row.request_id},${row.next_wake_at},${row.summary},${row.checkpoint},${row.last_error},
            ${row.updated_at},${row.intent}::jsonb,${row.wake_requested},${row.resumed_block_reason},${row.checkpoint_state}::jsonb,${row.block_notified_revision})`;
        report.loops.migrated++;
      }
      for (const cycle of cycles) {
        const inserted = await tx`INSERT INTO agent_loop_cycles(loop_id,generation,request_id,started_at,ended_at)
          VALUES(${cycle.loop_id},${cycle.generation},${cycle.request_id},${cycle.started_at},${cycle.ended_at})
          ON CONFLICT(loop_id,generation) DO NOTHING RETURNING generation`;
        if (inserted.length) report.cycles.migrated++; else report.cycles.skipped++;
      }
      if (dryRun) throw new Error(DRY_RUN_ROLLBACK);
    });
  } catch (error) {
    if (!(error instanceof Error && error.message === DRY_RUN_ROLLBACK)) throw error;
  }
  return report;
}

export type LoopStoreDiff = { conversationKey: string; loopId: string | null; differences: string[] };
export type LoopCompareReport = { conversations: number; loops: number; diffs: LoopStoreDiff[] };

// JSONB reorders object keys, so equality is compared on a key-sorted form.
const stable = (value: unknown): string => JSON.stringify(value, (_key, v) =>
  v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v as Record<string, unknown>).sort().map(k => [k, (v as Record<string, unknown>)[k]]))
    : v);

function snapshot(loop: LoopRecord): Record<string, unknown> {
  return {
    loopId: loop.loopId, conversationKey: loop.conversationKey, agentId: loop.agentId, goal: loop.goal,
    resources: loop.resources, source: loop.source, sessionKey: loop.sessionKey, status: loop.status,
    revision: loop.revision, generation: loop.generation, requestId: loop.requestId, nextWakeAt: loop.nextWakeAt,
    summary: loop.summary, checkpoint: loop.checkpoint, lastError: loop.lastError, updatedAt: loop.updatedAt,
    resumedBlockReason: loop.resumedBlockReason, checkpointState: loop.checkpointState, blockNotifiedRevision: loop.blockNotifiedRevision,
  };
}

function sqliteHistory(source: Database, loopId: string): CycleHistory[] {
  return (source.query("SELECT generation,started_at,ended_at FROM agent_loop_cycles WHERE loop_id=? ORDER BY generation").all(loopId) as CycleHistory[])
    .map(r => ({ generation: Number(r.generation), started_at: Number(r.started_at), ended_at: r.ended_at === null ? null : Number(r.ended_at) }));
}

/** Double-run comparison: every conversation's loops (full record, a superset
 * of the runtime's publicState) and complete cycle history must match. */
export async function compareLoopStores(source: Database, target: SQL): Promise<LoopCompareReport> {
  const pg = new PgLoopStore(target);
  const sourceKeys = (source.query("SELECT DISTINCT conversation_key FROM agent_loops ORDER BY conversation_key").all() as { conversation_key: string }[]).map(r => r.conversation_key);
  const targetKeys = (await target`SELECT DISTINCT conversation_key FROM agent_loops ORDER BY conversation_key`).map((r: { conversation_key: string }) => r.conversation_key);
  const keys = [...new Set([...sourceKeys, ...targetKeys])].sort();
  const report: LoopCompareReport = { conversations: keys.length, loops: 0, diffs: [] };
  for (const key of keys) {
    const sourceLoops = (source.query("SELECT * FROM agent_loops WHERE conversation_key=? ORDER BY loop_id").all(key) as SqliteLoopRow[]).map(sqliteRecord);
    const targetLoops = (await pg.list(key)).sort((a, b) => (a.loopId < b.loopId ? -1 : 1));
    report.loops += sourceLoops.length;
    const remaining = new Map(targetLoops.map(loop => [loop.loopId, loop]));
    for (const loop of sourceLoops) {
      const other = remaining.get(loop.loopId);
      if (!other) { report.diffs.push({ conversationKey: key, loopId: loop.loopId, differences: ["missing_in_target"] }); continue; }
      remaining.delete(loop.loopId);
      const a = snapshot(loop), b = snapshot(other);
      const differences = Object.keys(a).filter(field => stable(a[field]) !== stable(b[field]));
      const sourceCycles = sqliteHistory(source, loop.loopId);
      const targetCycles = (await target`SELECT generation,started_at,ended_at FROM agent_loop_cycles WHERE loop_id=${loop.loopId} ORDER BY generation`)
        .map((r: CycleHistory) => ({ generation: Number(r.generation), started_at: Number(r.started_at), ended_at: r.ended_at === null ? null : Number(r.ended_at) }));
      if (stable(sourceCycles) !== stable(targetCycles)) differences.push("history");
      if (differences.length) report.diffs.push({ conversationKey: key, loopId: loop.loopId, differences });
    }
    for (const extra of remaining.values()) report.diffs.push({ conversationKey: key, loopId: extra.loopId, differences: ["extra_in_target"] });
  }
  return report;
}
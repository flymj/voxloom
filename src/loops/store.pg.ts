import { randomUUID } from "node:crypto";
import type { SQL } from "bun";
import { checkpointStateOf, parseCheckpointState } from "./checkpoint-state.ts";
import type { CheckpointState } from "./protocol.ts";
import type { LoopRecord, LoopStatus } from "./store.ts";
import type { LoopStoreSurface } from "./surface.ts";

/** PostgreSQL adapter for the group-loop store (design §6.5). Same method face
 * and transition semantics as the SQLite LoopStore, with lease-driven claiming
 * (`FOR UPDATE SKIP LOCKED`) so several runtime replicas share one authority.
 * Tables live in VoxLoom's own database, never mixed into governance tables. */
type Row = {
  loop_id: string; conversation_key: string; agent_id: string; goal: string; resources: string[]; source: unknown; session_key: string;
  status: LoopStatus; revision: number; generation: number; request_id: string | null; next_wake_at: number | null;
  summary: string; checkpoint: string | null; last_error: string | null; updated_at: number;
  intent: { kind: string; wakeAt?: number; checkpoint?: string; summary?: string; state?: CheckpointState | null } | null;
  wake_requested: number; resumed_block_reason: string | null; checkpoint_state: CheckpointState | null; block_notified_revision: number | null;
};
function record(r: Row): LoopRecord {
  return {
    loopId: r.loop_id, conversationKey: r.conversation_key, agentId: r.agent_id, goal: r.goal,
    resources: r.resources, source: r.source, sessionKey: r.session_key, status: r.status,
    revision: Number(r.revision), generation: Number(r.generation), requestId: r.request_id,
    nextWakeAt: r.next_wake_at === null ? null : Number(r.next_wake_at),
    summary: r.summary, checkpoint: r.checkpoint, lastError: r.last_error, updatedAt: Number(r.updated_at),
    resumedBlockReason: r.resumed_block_reason ?? null,
    checkpointState: parseCheckpointState(r.checkpoint_state === null ? null : JSON.stringify(r.checkpoint_state)),
    blockNotifiedRevision: r.block_notified_revision === null ? null : Number(r.block_notified_revision),
  };
}
const terminal = ["completed", "stopped"];
const json = (value: unknown) => JSON.stringify(value ?? null);
// Bun's SQL driver returns JSONB columns as raw strings; normalize them into
// the objects the transition logic expects (mirrors the SQLite TEXT parsing).
function parseRow(r: Record<string, unknown>): Row {
  const parse = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);
  return { ...(r as Row), resources: parse(r.resources) as string[], source: parse(r.source),
    intent: parse(r.intent) as Row["intent"], checkpoint_state: parse(r.checkpoint_state) as CheckpointState | null };
}
function uniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: string }).code === "23505";
}
export class PgLoopStore implements LoopStoreSurface {
  constructor(private readonly db: SQL) {}
  async init(): Promise<void> {
    await this.db`CREATE TABLE IF NOT EXISTS agent_loops (
      loop_id TEXT PRIMARY KEY, conversation_key TEXT NOT NULL, agent_id TEXT NOT NULL, goal TEXT NOT NULL,
      resources JSONB NOT NULL, source JSONB NOT NULL, session_key TEXT NOT NULL, status TEXT NOT NULL,
      revision INTEGER NOT NULL, generation INTEGER NOT NULL, request_id TEXT, next_wake_at BIGINT,
      summary TEXT NOT NULL, checkpoint TEXT, last_error TEXT, updated_at BIGINT NOT NULL, intent JSONB,
      wake_requested INTEGER NOT NULL DEFAULT 0, resumed_block_reason TEXT, checkpoint_state JSONB, block_notified_revision INTEGER)`;
    await this.db`CREATE UNIQUE INDEX IF NOT EXISTS agent_loops_live_conversation ON agent_loops(conversation_key) WHERE status NOT IN ('completed','stopped')`;
    await this.db`CREATE TABLE IF NOT EXISTS agent_loop_scheduler_lease (singleton INTEGER PRIMARY KEY CHECK(singleton=1), owner TEXT NOT NULL, expires_at BIGINT NOT NULL, generation INTEGER NOT NULL)`;
    await this.db`CREATE TABLE IF NOT EXISTS agent_loop_cycles (loop_id TEXT NOT NULL, generation INTEGER NOT NULL, request_id TEXT NOT NULL, started_at BIGINT NOT NULL, ended_at BIGINT, PRIMARY KEY(loop_id,generation), UNIQUE(request_id))`;
  }
  private async row(tx: SQL, id: string, lock = false): Promise<Row | null> {
    const rows = lock
      ? await tx`SELECT * FROM agent_loops WHERE loop_id=${id} FOR UPDATE`
      : await tx`SELECT * FROM agent_loops WHERE loop_id=${id}`;
    return rows[0] ? parseRow(rows[0] as Record<string, unknown>) : null;
  }
  private async getWith(tx: SQL, id: string): Promise<LoopRecord | null> {
    const row = await this.row(tx, id); return row ? record(row) : null;
  }
  async get(id: string): Promise<LoopRecord | null> { return this.getWith(this.db, id); }
  async list(conversationKey: string): Promise<LoopRecord[]> {
    const rows = await this.db`SELECT * FROM agent_loops WHERE conversation_key=${conversationKey} ORDER BY updated_at DESC`;
    return (rows as Record<string, unknown>[]).map(r => record(parseRow(r)));
  }
  async live(): Promise<LoopRecord[]> {
    const rows = await this.db`SELECT * FROM agent_loops WHERE status IN ('waiting','running')`;
    return (rows as Record<string, unknown>[]).map(r => record(parseRow(r)));
  }
  async unfinished(): Promise<LoopRecord[]> {
    const rows = await this.db`SELECT * FROM agent_loops WHERE status IN ('running','pausing','stopping')`;
    return (rows as Record<string, unknown>[]).map(r => record(parseRow(r)));
  }
  /** Cycle history, newest first; mirrors the SQLite runtime's history query. */
  async history(id: string, before: number): Promise<{ generation: number; started_at: number; ended_at: number | null }[]> {
    const rows = await this.db`SELECT generation,started_at,ended_at FROM agent_loop_cycles WHERE loop_id=${id} AND generation<${before} ORDER BY generation DESC LIMIT 50`;
    return (rows as { generation: number; started_at: number; ended_at: number | null }[]).map(r => ({
      generation: Number(r.generation), started_at: Number(r.started_at), ended_at: r.ended_at === null ? null : Number(r.ended_at),
    }));
  }
  async createQueued(input: { conversationKey: string; agentId: string; goal: string; resources?: string[]; source: unknown; sessionKey: string; now: number }): Promise<LoopRecord> {
    if (!input.conversationKey || !input.agentId || !input.goal.trim() || !input.sessionKey || !Number.isFinite(input.now)) throw new Error("invalid_input");
    try {
      return await this.db.begin(async tx => {
        await tx`SET LOCAL lock_timeout='2s'`; await tx`SET LOCAL statement_timeout='7s'`;
        const existing = await tx`SELECT loop_id FROM agent_loops WHERE conversation_key=${input.conversationKey} AND status NOT IN ('completed','stopped') LIMIT 1`;
        if (existing.length) throw new Error("loop_exists");
        const id = randomUUID();
        await tx`INSERT INTO agent_loops(loop_id,conversation_key,agent_id,goal,resources,source,session_key,status,revision,generation,request_id,next_wake_at,summary,checkpoint,last_error,updated_at,intent)
          VALUES(${id},${input.conversationKey},${input.agentId},${input.goal},${json(input.resources ?? [])}::jsonb,${json(input.source)}::jsonb,${input.sessionKey},'waiting',1,0,NULL,${input.now},'',NULL,NULL,${input.now},NULL)`;
        return (await this.getWith(tx, id))!;
      });
    } catch (error) {
      // A concurrent replica registered the same conversation first.
      if (uniqueViolation(error)) throw new Error("loop_exists");
      throw error;
    }
  }
  async wait(id: string, generation: number, intent: { wakeAt: number; checkpoint: string; summary: string; state?: CheckpointState | null }, now: number): Promise<number> {
    if (!Number.isFinite(intent.wakeAt) || intent.wakeAt <= now || !Number.isFinite(now)) throw new Error("invalid_wake");
    const wakeAt = Math.max(intent.wakeAt, now + 15000);
    const changed = await this.db`UPDATE agent_loops SET intent=${json({ kind: "wait", wakeAt, checkpoint: intent.checkpoint, summary: intent.summary, state: checkpointStateOf(intent.state ?? {}) })}::jsonb,updated_at=${now}
      WHERE loop_id=${id} AND generation=${generation} AND status='running' AND intent IS NULL RETURNING loop_id`;
    if (!changed.length) throw new Error("cycle_not_active");
    return wakeAt;
  }
  async settle(id: string, generation: number, requestId: string, now: number): Promise<LoopRecord> {
    return await this.db.begin(async tx => {
      await tx`SET LOCAL lock_timeout='2s'`; await tx`SET LOCAL statement_timeout='7s'`;
      const row = await this.row(tx, id, true);
      if (!row || row.generation !== generation || row.request_id !== requestId || !["running", "pausing", "stopping"].includes(row.status)) throw new Error("stale_cycle");
      const intent = row.intent;
      const status: LoopStatus = row.status === "pausing" ? "paused" : row.status === "stopping" ? "stopped" : intent?.kind === "wait" ? "waiting" : intent?.kind === "complete" ? "completed" : "blocked";
      const wake = status === "waiting" ? (row.wake_requested ? now : intent!.wakeAt!) : null;
      const state = intent?.kind === "wait" ? (intent.state ? json(intent.state) : null) : row.checkpoint_state === null ? null : json(row.checkpoint_state);
      await tx`UPDATE agent_loops SET status=${status},revision=revision+1,request_id=NULL,next_wake_at=${wake},
        summary=${intent?.summary ?? row.summary},checkpoint=${intent?.checkpoint ?? row.checkpoint},checkpoint_state=${state}::jsonb,
        last_error=${status === "blocked" ? "Run ended without a wait or completion intent" : status === "paused" ? row.last_error : null},
        intent=NULL,wake_requested=0,resumed_block_reason=NULL,updated_at=${now} WHERE loop_id=${id}`;
      await tx`UPDATE agent_loop_cycles SET ended_at=${now} WHERE loop_id=${id} AND generation=${generation} AND request_id=${requestId} AND ended_at IS NULL`;
      return (await this.getWith(tx, id))!;
    });
  }
  async claimDue(now: number, schedulerOwner?: string, candidate?: { loopId: string; revision: number }): Promise<LoopRecord | null> {
    return await this.db.begin(async tx => {
      await tx`SET LOCAL lock_timeout='2s'`; await tx`SET LOCAL statement_timeout='7s'`;
      if (schedulerOwner !== undefined && !await this.ownsWith(tx, schedulerOwner, now)) return null;
      const rows = candidate
        ? await tx`SELECT * FROM agent_loops WHERE status='waiting' AND next_wake_at<=${now} AND loop_id=${candidate.loopId} AND revision=${candidate.revision} FOR UPDATE SKIP LOCKED`
        : await tx`SELECT * FROM agent_loops WHERE status='waiting' AND next_wake_at<=${now} ORDER BY next_wake_at LIMIT 1 FOR UPDATE SKIP LOCKED`;
      const row = (rows[0] as Row) ?? null;
      if (!row) return null;
      const requestId = randomUUID(), generation = row.generation + 1;
      await tx`UPDATE agent_loops SET status='running',generation=${generation},request_id=${requestId},next_wake_at=NULL,revision=revision+1,updated_at=${now} WHERE loop_id=${row.loop_id}`;
      await tx`INSERT INTO agent_loop_cycles VALUES(${row.loop_id},${generation},${requestId},${now},NULL)`;
      return (await this.getWith(tx, row.loop_id))!;
    });
  }
  /** Called only after run status cannot be reconciled; never retries an uncertain write. */
  async recoverUncertain(id: string, generation: number, requestId: string, now: number): Promise<void> {
    await this.block(id, generation, requestId, "Run outcome requires reconciliation", now);
  }
  async block(id: string, generation: number, requestId: string, reason: string, now: number): Promise<void> {
    await this.db.begin(async tx => {
      await tx`SET LOCAL lock_timeout='2s'`; await tx`SET LOCAL statement_timeout='7s'`;
      const changed = await tx`UPDATE agent_loops SET status='blocked',last_error=${reason},resumed_block_reason=NULL,request_id=NULL,next_wake_at=NULL,intent=NULL,revision=revision+1,updated_at=${now}
        WHERE loop_id=${id} AND generation=${generation} AND request_id=${requestId} AND status IN ('running','pausing','stopping') RETURNING loop_id`;
      if (!changed.length) throw new Error("stale_cycle");
      await tx`UPDATE agent_loop_cycles SET ended_at=${now} WHERE loop_id=${id} AND generation=${generation} AND request_id=${requestId} AND ended_at IS NULL`;
    });
  }
  async pauseRevoked(id: string, expectedRevision: number, now: number, schedulerOwner?: string): Promise<LoopRecord> {
    return await this.db.begin(async tx => {
      await tx`SET LOCAL lock_timeout='2s'`; await tx`SET LOCAL statement_timeout='7s'`;
      if (schedulerOwner !== undefined && !await this.ownsWith(tx, schedulerOwner, now)) throw new Error("scheduler_fenced");
      await this.controlWith(tx, id, expectedRevision, "pause", now);
      await tx`UPDATE agent_loops SET last_error='Execution authority revoked' WHERE loop_id=${id}`;
      return (await this.getWith(tx, id))!;
    });
  }
  async control(id: string, expectedRevision: number, action: "pause" | "resume" | "stop" | "wake", now: number): Promise<LoopRecord> {
    return await this.db.begin(async tx => {
      await tx`SET LOCAL lock_timeout='2s'`; await tx`SET LOCAL statement_timeout='7s'`;
      return await this.controlWith(tx, id, expectedRevision, action, now);
    });
  }
  private async controlWith(tx: SQL, id: string, expectedRevision: number, action: "pause" | "resume" | "stop" | "wake", now: number): Promise<LoopRecord> {
    const row = await this.row(tx, id, true);
    if (!row) throw new Error("not_found");
    if (row.revision !== expectedRevision) throw new Error("stale_revision");
    if (terminal.includes(row.status)) throw new Error("terminal_loop");
    let status: LoopStatus; let wake: number | null = null;
    if (action === "pause" && (row.status === "running" || row.status === "waiting")) status = row.status === "running" ? "pausing" : "paused";
    else if (action === "stop" && ["running", "pausing", "waiting", "paused", "blocked"].includes(row.status)) status = ["running", "pausing"].includes(row.status) ? "stopping" : "stopped";
    else if (action === "resume" && (row.status === "paused" || row.status === "blocked")) { status = "waiting"; wake = now; }
    else if (action === "wake" && row.status === "waiting") { status = "waiting"; wake = now; }
    else if (action === "wake" && row.status === "running") {
      await tx`UPDATE agent_loops SET wake_requested=1,revision=revision+1,updated_at=${now} WHERE loop_id=${id}`;
      return (await this.getWith(tx, id))!;
    }
    else throw new Error("invalid_transition");
    // Resuming a blocked loop keeps its reason for the next cycle's notice;
    // resuming a paused loop clears the error; stopping drops any reason.
    const fromBlocked = action === "resume" && row.status === "blocked" ? 1 : 0;
    await tx`UPDATE agent_loops SET status=${status},next_wake_at=${wake},
      last_error=CASE WHEN ${action}='resume' AND ${fromBlocked}=0 THEN NULL ELSE last_error END,
      resumed_block_reason=CASE WHEN ${fromBlocked}=1 THEN last_error WHEN ${action}='stop' THEN NULL ELSE resumed_block_reason END,
      revision=revision+1,updated_at=${now} WHERE loop_id=${id}`;
    return (await this.getWith(tx, id))!;
  }
  private async leaseWith(tx: SQL, lock = false): Promise<{ owner: string; expires_at: number } | null> {
    const rows = lock
      ? await tx`SELECT owner,expires_at FROM agent_loop_scheduler_lease WHERE singleton=1 FOR UPDATE`
      : await tx`SELECT owner,expires_at FROM agent_loop_scheduler_lease WHERE singleton=1`;
    const row = rows[0] as { owner: string; expires_at: number } | undefined;
    return row ? { owner: row.owner, expires_at: Number(row.expires_at) } : null;
  }
  private async ownsWith(tx: SQL, owner: string, now: number): Promise<boolean> {
    const lease = await this.leaseWith(tx, true);
    return !!lease && lease.owner === owner && lease.expires_at > now;
  }
  async acquireScheduler(owner: string, now: number, ttl: number): Promise<{ acquired: boolean; takeover: boolean }> {
    const current = await this.leaseWith(this.db);
    if (current && current.expires_at > now) {
      if (current.owner !== owner) return { acquired: false, takeover: false };
      if (current.expires_at - now > ttl * 2 / 3) return { acquired: true, takeover: false };
    }
    return await this.db.begin(async tx => {
      await tx`SET LOCAL lock_timeout='2s'`; await tx`SET LOCAL statement_timeout='7s'`;
      const old = await this.leaseWith(tx, true);
      if (old && old.owner !== owner && old.expires_at > now) return { acquired: false, takeover: false };
      const takeover = old === null || old.owner !== owner || old.expires_at <= now;
      await tx`INSERT INTO agent_loop_scheduler_lease(singleton,owner,expires_at,generation) VALUES(1,${owner},${now + ttl},1)
        ON CONFLICT(singleton) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at,
        generation=agent_loop_scheduler_lease.generation + CASE WHEN agent_loop_scheduler_lease.owner=excluded.owner AND agent_loop_scheduler_lease.expires_at>${now} THEN 0 ELSE 1 END`;
      return { acquired: true, takeover };
    });
  }
  async renewScheduler(owner: string, now: number, ttl: number): Promise<boolean> {
    const current = await this.leaseWith(this.db);
    if (!current || current.owner !== owner || current.expires_at <= now) return false;
    if (current.expires_at - now > ttl * 2 / 3) return true;
    const changed = await this.db`UPDATE agent_loop_scheduler_lease SET expires_at=${now + ttl} WHERE singleton=1 AND owner=${owner} AND expires_at=${current.expires_at} AND expires_at>${now} RETURNING singleton`;
    return changed.length === 1;
  }
  async ownsScheduler(owner: string, now: number): Promise<boolean> {
    const lease = await this.leaseWith(this.db);
    return !!lease && lease.owner === owner && lease.expires_at > now;
  }
}
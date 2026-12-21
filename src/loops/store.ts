import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { checkpointStateOf, parseCheckpointState } from "./checkpoint-state.ts";
import type { CheckpointState } from "./protocol.ts";
import type { LoopStoreSurface } from "./surface.ts";

export type LoopStatus = "running" | "waiting" | "pausing" | "paused" | "stopping" | "stopped" | "completed" | "blocked";
export interface LoopRecord {
  loopId: string; conversationKey: string; agentId: string; goal: string; resources: string[]; source: unknown; sessionKey: string;
  status: LoopStatus; revision: number; generation: number; requestId: string | null; nextWakeAt: number | null;
  summary: string; checkpoint: string | null; lastError: string | null; updatedAt: number;
  /** Host-written reason this loop was blocked, retained from an owner resume until the next cycle settles, blocks or stops. */
  resumedBlockReason: string | null;
  /** Structured part of the last `wait` checkpoint (replaced on each wait, retained like the checkpoint). */
  checkpointState: CheckpointState | null;
  /** Revision at which the owner was last told this loop is blocked; null before the first notice. */
  blockNotifiedRevision: number | null;
}
type Row = { loop_id: string; conversation_key: string; agent_id: string; goal: string; resources: string; source: string; session_key: string; status: LoopStatus; revision: number; generation: number; request_id: string | null; next_wake_at: number | null; summary: string; checkpoint: string | null; last_error: string | null; updated_at: number; intent: string | null; wake_requested: number; resumed_block_reason: string | null; checkpoint_state: string | null; block_notified_revision: number | null };
function record(r: Row): LoopRecord { return { loopId: r.loop_id, conversationKey: r.conversation_key, agentId: r.agent_id, goal: r.goal, resources: JSON.parse(r.resources), source: JSON.parse(r.source), sessionKey: r.session_key, status: r.status, revision: r.revision, generation: r.generation, requestId: r.request_id, nextWakeAt: r.next_wake_at, summary: r.summary, checkpoint: r.checkpoint, lastError: r.last_error, updatedAt: r.updated_at, resumedBlockReason: r.resumed_block_reason ?? null, checkpointState: parseCheckpointState(r.checkpoint_state ?? null), blockNotifiedRevision: r.block_notified_revision ?? null }; }
const terminal = ["completed", "stopped"];
export class LoopStore implements LoopStoreSurface {
  constructor(private readonly db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS agent_loops (loop_id TEXT PRIMARY KEY, conversation_key TEXT NOT NULL, agent_id TEXT NOT NULL, goal TEXT NOT NULL, resources TEXT NOT NULL, source TEXT NOT NULL, session_key TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL, generation INTEGER NOT NULL, request_id TEXT, next_wake_at INTEGER, summary TEXT NOT NULL, checkpoint TEXT, last_error TEXT, updated_at INTEGER NOT NULL, intent TEXT, wake_requested INTEGER NOT NULL DEFAULT 0);
      CREATE UNIQUE INDEX IF NOT EXISTS agent_loops_live_conversation ON agent_loops(conversation_key) WHERE status NOT IN ('completed','stopped');
      CREATE TABLE IF NOT EXISTS agent_loop_scheduler_lease (singleton INTEGER PRIMARY KEY CHECK(singleton=1), owner TEXT NOT NULL, expires_at INTEGER NOT NULL, generation INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_loop_cycles (loop_id TEXT NOT NULL, generation INTEGER NOT NULL, request_id TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, PRIMARY KEY(loop_id,generation), UNIQUE(request_id));
      CREATE TABLE IF NOT EXISTS agent_loop_steering (loop_id TEXT NOT NULL, message_id TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL, consumed_generation INTEGER, PRIMARY KEY(loop_id,message_id));`);
    const columns = db.query<{name:string},[]>("PRAGMA table_info(agent_loops)").all();
    if (!columns.some(c => c.name === "wake_requested")) db.exec("ALTER TABLE agent_loops ADD COLUMN wake_requested INTEGER NOT NULL DEFAULT 0");
    if (!columns.some(c => c.name === "resumed_block_reason")) db.exec("ALTER TABLE agent_loops ADD COLUMN resumed_block_reason TEXT");
    if (!columns.some(c => c.name === "checkpoint_state")) db.exec("ALTER TABLE agent_loops ADD COLUMN checkpoint_state TEXT");
    if (!columns.some(c => c.name === "block_notified_revision")) {
      db.exec("ALTER TABLE agent_loops ADD COLUMN block_notified_revision INTEGER");
      // Loops blocked before this column existed are not new events; only later blocks are announced.
      db.exec("UPDATE agent_loops SET block_notified_revision=revision WHERE status='blocked'");
    }
  }
  private row(id: string): Row | null { return this.db.query<Row, [string]>("SELECT * FROM agent_loops WHERE loop_id=?").get(id); }
  get(id: string): LoopRecord | null { const row = this.row(id); return row ? record(row) : null; }
  /** Trusted host context for classifying messages between completed cycles. */
  lastCycleRequestId(id: string): string | null {
    return this.db.query<{request_id:string},[string]>("SELECT request_id FROM agent_loop_cycles WHERE loop_id=? AND ended_at IS NOT NULL ORDER BY generation DESC LIMIT 1").get(id)?.request_id ?? null;
  }
  private schedulerLease(): {owner:string;expires_at:number} | null {
    return this.db.query<{owner:string;expires_at:number},[]>("SELECT owner,expires_at FROM agent_loop_scheduler_lease WHERE singleton=1").get();
  }
  acquireScheduler(owner:string,now:number,ttl:number): {acquired:boolean; takeover:boolean} {
    const current = this.schedulerLease();
    if (current && current.expires_at > now) {
      if (current.owner !== owner) return {acquired:false,takeover:false};
      if (current.expires_at - now > ttl * 2 / 3) return {acquired:true,takeover:false};
    }
    return this.db.transaction(() => {
      const old=this.schedulerLease();
      if (old && old.owner !== owner && old.expires_at > now) return {acquired:false,takeover:false};
      const takeover=old === null || old.owner !== owner || old.expires_at <= now;
      this.db.query("INSERT INTO agent_loop_scheduler_lease(singleton,owner,expires_at,generation) VALUES(1,?,?,1) ON CONFLICT(singleton) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at,generation=agent_loop_scheduler_lease.generation + CASE WHEN agent_loop_scheduler_lease.owner=excluded.owner AND agent_loop_scheduler_lease.expires_at>? THEN 0 ELSE 1 END").run(owner,now+ttl,now);
      return {acquired:true,takeover};
    }).immediate();
  }
  renewScheduler(owner:string,now:number,ttl:number):boolean {
    const current = this.schedulerLease();
    if (!current || current.owner !== owner || current.expires_at <= now) return false;
    if (current.expires_at - now > ttl * 2 / 3) return true;
    return this.db.query("UPDATE agent_loop_scheduler_lease SET expires_at=? WHERE singleton=1 AND owner=? AND expires_at=? AND expires_at>?")
      .run(now+ttl,owner,current.expires_at,now).changes === 1;
  }
  ownsScheduler(owner:string,now:number):boolean {
    const lease=this.schedulerLease();
    return !!lease && lease.owner===owner && lease.expires_at>now;
  }
  /** Blocked loops whose current block (revision) the owner has not been told about. A resumed-then-blocked-again loop has a new revision. */
  unnotifiedBlocked(limit = 50): LoopRecord[] {
    return this.db.query<Row,[number]>("SELECT * FROM agent_loops WHERE status='blocked' AND (block_notified_revision IS NULL OR block_notified_revision<revision) ORDER BY updated_at LIMIT ?").all(limit).map(record);
  }
  /** True for exactly one caller per block event, so a second reconciler observes false. Only a still-blocked revision can be marked. */
  markBlockNotified(id: string, revision: number): boolean {
    return this.db.query("UPDATE agent_loops SET block_notified_revision=? WHERE loop_id=? AND status='blocked' AND revision=? AND (block_notified_revision IS NULL OR block_notified_revision<?)").run(revision,id,revision,revision).changes === 1;
  }
  /** Parent-only enumeration; callers must authorize each source before exposing it. */
  all(): LoopRecord[] { return this.db.query<Row,[]>("SELECT * FROM agent_loops ORDER BY updated_at DESC").all().map(record); }
  unfinished(): LoopRecord[] { return this.db.query<Row,[]>("SELECT * FROM agent_loops WHERE status IN ('running','pausing','stopping')").all().map(record); }
  live(): LoopRecord[] { return this.db.query<Row,[]>("SELECT * FROM agent_loops WHERE status IN ('waiting','running')").all().map(record); }
  byCycleRequest(requestId: string): LoopRecord | null {
    const row=this.db.query<Row,[string]>("SELECT l.* FROM agent_loops l JOIN agent_loop_cycles c ON c.loop_id=l.loop_id WHERE c.request_id=?").get(requestId);
    return row ? record(row) : null;
  }
  byRequest(requestId: string): LoopRecord | null {
    const row = this.db.query<Row,[string]>("SELECT l.* FROM agent_loops l JOIN agent_loop_cycles c ON c.loop_id=l.loop_id WHERE c.request_id=? AND c.generation=l.generation").get(requestId);
    return row ? record(row) : null;
  }
  list(conversationKey: string): LoopRecord[] { return this.db.query<Row, [string]>("SELECT * FROM agent_loops WHERE conversation_key=? ORDER BY updated_at DESC").all(conversationKey).map(record); }
  start(input: { conversationKey: string; agentId: string; goal: string; resources?: string[]; source: unknown; sessionKey: string; requestId: string; now: number }): LoopRecord {
    if (!input.conversationKey || !input.agentId || !input.goal.trim() || !input.sessionKey || !input.requestId || !Number.isFinite(input.now)) throw new Error("invalid_input");
    return this.db.transaction(() => {
      const existing = this.db.query<Row, [string]>("SELECT * FROM agent_loops WHERE conversation_key=? AND status NOT IN ('completed','stopped')").get(input.conversationKey);
      if (existing) { if (existing.request_id === input.requestId && existing.agent_id === input.agentId) return record(existing); throw new Error("loop_exists"); }
      const id = randomUUID();
      this.db.query("INSERT INTO agent_loops(loop_id,conversation_key,agent_id,goal,resources,source,session_key,status,revision,generation,request_id,next_wake_at,summary,checkpoint,last_error,updated_at,intent) VALUES(?,?,?,?,?,?,?,?,1,1,?,NULL,'',NULL,NULL,?,NULL)").run(id,input.conversationKey,input.agentId,input.goal,JSON.stringify(input.resources ?? []),JSON.stringify(input.source),input.sessionKey,"running",input.requestId,input.now);
      this.db.query("INSERT INTO agent_loop_cycles VALUES(?,?,?,?,NULL)").run(id,1,input.requestId,input.now);
      return this.get(id)!;
    }).immediate();
  }
  createQueued(input: {conversationKey:string;agentId:string;goal:string;resources?:string[];source:unknown;sessionKey:string;now:number}): LoopRecord {
    if (!input.conversationKey || !input.agentId || !input.goal.trim() || !input.sessionKey || !Number.isFinite(input.now)) throw new Error("invalid_input");
    return this.db.transaction(() => {
      if (this.list(input.conversationKey).some(row => !terminal.includes(row.status))) throw new Error("loop_exists");
      const id=randomUUID();
      this.db.query("INSERT INTO agent_loops(loop_id,conversation_key,agent_id,goal,resources,source,session_key,status,revision,generation,request_id,next_wake_at,summary,checkpoint,last_error,updated_at,intent) VALUES(?,?,?,?,?,?,?,'waiting',1,0,NULL,?,'',NULL,NULL,?,NULL)").run(id,input.conversationKey,input.agentId,input.goal,JSON.stringify(input.resources ?? []),JSON.stringify(input.source),input.sessionKey,input.now,input.now);
      return this.get(id)!;
    }).immediate();
  }
  wait(id: string, generation: number, intent: { wakeAt: number; checkpoint: string; summary: string; state?: CheckpointState | null }, now: number): number {
    if (!Number.isFinite(intent.wakeAt) || intent.wakeAt <= now || !Number.isFinite(now)) throw new Error("invalid_wake");
    const wakeAt = Math.max(intent.wakeAt, now + 15000);
    const changed = this.db.query("UPDATE agent_loops SET intent=?,updated_at=? WHERE loop_id=? AND generation=? AND status='running' AND intent IS NULL").run(JSON.stringify({ kind: "wait", wakeAt, checkpoint: intent.checkpoint, summary: intent.summary, state: checkpointStateOf(intent.state ?? {}) }), now,id,generation).changes;
    if (!changed) throw new Error("cycle_not_active"); return wakeAt;
  }
  complete(id: string, generation: number, summary: string, now: number): void {
    if (!this.db.query("UPDATE agent_loops SET intent=?,updated_at=? WHERE loop_id=? AND generation=? AND status='running' AND intent IS NULL").run(JSON.stringify({kind:"complete",summary}),now,id,generation).changes) throw new Error("cycle_not_active");
  }
  settle(id: string, generation: number, requestId: string, now: number): LoopRecord {
    return this.db.transaction(() => {
      const row = this.row(id); if (!row || row.generation !== generation || row.request_id !== requestId || !["running","pausing","stopping"].includes(row.status)) throw new Error("stale_cycle");
      const intent = row.intent ? JSON.parse(row.intent) as {kind:string; wakeAt?:number; checkpoint?:string; summary?:string; state?:CheckpointState|null} : null;
      let status: LoopStatus = row.status === "pausing" ? "paused" : row.status === "stopping" ? "stopped" : intent?.kind === "wait" ? "waiting" : intent?.kind === "complete" ? "completed" : "blocked";
      this.db.query("UPDATE agent_loops SET status=?,revision=revision+1,request_id=NULL,next_wake_at=?,summary=?,checkpoint=?,checkpoint_state=?,last_error=?,intent=NULL,wake_requested=0,resumed_block_reason=NULL,updated_at=? WHERE loop_id=?").run(status,status === "waiting" ? (row.wake_requested ? now : intent!.wakeAt!) : null,intent?.summary ?? row.summary,intent?.checkpoint ?? row.checkpoint,intent?.kind === "wait" ? (intent.state ? JSON.stringify(intent.state) : null) : row.checkpoint_state,status === "blocked" ? "Run ended without a wait or completion intent" : status === "paused" ? row.last_error : null,now,id);
      this.db.query("UPDATE agent_loop_cycles SET ended_at=? WHERE loop_id=? AND generation=? AND request_id=? AND ended_at IS NULL").run(now,id,generation,requestId);
      return this.get(id)!;
    }).immediate();
  }
  claimDue(now: number, schedulerOwner?: string, candidate?: {loopId:string;revision:number}): LoopRecord | null {
    return this.db.transaction(() => {
      if (schedulerOwner !== undefined && !this.ownsScheduler(schedulerOwner,now)) return null;
      const row = candidate
        ? this.db.query<Row, [number,string,number]>("SELECT * FROM agent_loops WHERE status='waiting' AND next_wake_at<=? AND loop_id=? AND revision=?").get(now,candidate.loopId,candidate.revision)
        : this.db.query<Row, [number]>("SELECT * FROM agent_loops WHERE status='waiting' AND next_wake_at<=? ORDER BY next_wake_at LIMIT 1").get(now);
      if (!row) return null;
      const requestId = randomUUID(), generation = row.generation + 1;
      this.db.query("UPDATE agent_loops SET status='running',generation=?,request_id=?,next_wake_at=NULL,revision=revision+1,updated_at=? WHERE loop_id=?").run(generation,requestId,now,row.loop_id);
      this.db.query("INSERT INTO agent_loop_cycles VALUES(?,?,?,?,NULL)").run(row.loop_id,generation,requestId,now);
      return this.get(row.loop_id)!;
    }).immediate();
  }
  /** Only the host's explicit pre-admission yield may return a reserved cycle to waiting. */
  deferAdmission(id:string,generation:number,requestId:string,now:number):void {
    this.db.transaction(() => {
      const row = this.row(id);
      if (!row || row.status !== "running" || row.generation !== generation || row.request_id !== requestId || row.intent !== null) throw new Error("stale_cycle");
      this.db.query("UPDATE agent_loops SET status='waiting',request_id=NULL,next_wake_at=?,revision=revision+1,updated_at=? WHERE loop_id=?").run(now,now,id);
      // No task was submitted: this reservation cannot become retained Agent context.
      this.db.query("DELETE FROM agent_loop_cycles WHERE loop_id=? AND generation=? AND request_id=? AND ended_at IS NULL").run(id,generation,requestId);
    }).immediate();
  }
  /** Called only after run status cannot be reconciled; never retries an uncertain write. */
  recoverUncertain(id: string, generation: number, requestId: string, now: number): void {
    this.block(id, generation, requestId, "Run outcome requires reconciliation", now);
  }
  block(id: string, generation: number, requestId: string, reason: string, now: number): void {
    this.db.transaction(() => {
      const changed = this.db.query("UPDATE agent_loops SET status='blocked',last_error=?,resumed_block_reason=NULL,request_id=NULL,next_wake_at=NULL,intent=NULL,revision=revision+1,updated_at=? WHERE loop_id=? AND generation=? AND request_id=? AND status IN ('running','pausing','stopping')").run(reason,now,id,generation,requestId).changes;
      if (!changed) throw new Error("stale_cycle");
      this.db.query("UPDATE agent_loop_cycles SET ended_at=? WHERE loop_id=? AND generation=? AND request_id=? AND ended_at IS NULL").run(now,id,generation,requestId);
    }).immediate();
  }
  pauseRevoked(id:string,expectedRevision:number,now:number,schedulerOwner?:string):LoopRecord {
    return this.db.transaction(() => {
      if (schedulerOwner !== undefined && !this.ownsScheduler(schedulerOwner,now)) throw new Error("scheduler_fenced");
      this.control(id,expectedRevision,"pause",now);
      this.db.query("UPDATE agent_loops SET last_error=? WHERE loop_id=?").run("Execution authority revoked",id);
      return this.get(id)!;
    }).immediate();
  }
  control(id: string, expectedRevision: number, action: "pause" | "resume" | "stop" | "wake", now: number): LoopRecord {
    return this.db.transaction(() => {
      const row = this.row(id); if (!row) throw new Error("not_found"); if (row.revision !== expectedRevision) throw new Error("stale_revision");
      if (terminal.includes(row.status)) throw new Error("terminal_loop");
      let status: LoopStatus; let wake: number | null = null;
      if (action === "pause" && (row.status === "running" || row.status === "waiting")) status = row.status === "running" ? "pausing" : "paused";
      else if (action === "stop" && ["running","pausing","waiting","paused","blocked"].includes(row.status)) status = ["running","pausing"].includes(row.status) ? "stopping" : "stopped";
      else if (action === "resume" && (row.status === "paused" || row.status === "blocked")) { status = "waiting"; wake = now; }
      else if (action === "wake" && row.status === "waiting") { status = "waiting"; wake = now; }
      else if (action === "wake" && row.status === "running") {
        this.db.query("UPDATE agent_loops SET wake_requested=1,revision=revision+1,updated_at=? WHERE loop_id=?").run(now,id);
        return this.get(id)!;
      }
      else throw new Error("invalid_transition");
      // Resuming a blocked loop keeps its reason (last_error, and the one-cycle notice signal) so the next cycle can reconcile;
      // resuming a paused loop clears the error as before. Stopping drops any retained reason.
      const fromBlocked = action === "resume" && row.status === "blocked";
      this.db.query("UPDATE agent_loops SET status=?,next_wake_at=?,last_error=CASE WHEN ?='resume' AND ?=0 THEN NULL ELSE last_error END,resumed_block_reason=CASE WHEN ?=1 THEN last_error WHEN ?='stop' THEN NULL ELSE resumed_block_reason END,revision=revision+1,updated_at=? WHERE loop_id=?").run(status,wake,action,fromBlocked?1:0,fromBlocked?1:0,action,now,id);
      return this.get(id)!;
    }).immediate();
  }
  steerAndWake(conversationKey:string,messageId:string,text:string,now:number):LoopRecord|null {
    return this.db.transaction(() => {
      const loop=this.list(conversationKey).find(row=>row.status === "running" || row.status === "waiting");
      if (!loop) return null;
      if (!this.steer(loop.loopId,messageId,text,now)) return this.get(loop.loopId);
      return this.control(loop.loopId,loop.revision,"wake",now);
    }).immediate();
  }
  /** Classifier snapshots bind an exact sleeping Loop; a replacement or control change must not consume its source. */
  steerAndWakeExact(id:string,revision:number,messageId:string,text:string,now:number):LoopRecord|null {
    return this.db.transaction(() => {
      const loop = this.get(id);
      if (!loop) return null;
      const prior = this.db.query<{text:string},[string,string]>("SELECT text FROM agent_loop_steering WHERE loop_id=? AND message_id=?").get(id,messageId);
      if (prior) { if (prior.text !== text) throw new Error("steering_conflict"); return loop; }
      if (loop.revision !== revision || loop.status !== "waiting") return null;
      this.steer(id,messageId,text,now);
      return this.control(id,revision,"wake",now);
    }).immediate();
  }
  steer(id: string, messageId: string, text: string, now: number): boolean {
    if (!this.row(id) || !messageId || !text.trim()) throw new Error("invalid_input");
    return this.db.query("INSERT OR IGNORE INTO agent_loop_steering VALUES(?,?,?,?,NULL)").run(id,messageId,text,now).changes === 1;
  }
  takeSteering(id: string, generation: number): {messageId:string; text:string}[] {
    return this.db.transaction(() => {
      const row=this.row(id); if (!row || row.generation !== generation || row.status !== "running") throw new Error("stale_cycle");
      this.db.query("UPDATE agent_loop_steering SET consumed_generation=? WHERE loop_id=? AND consumed_generation IS NULL").run(generation,id);
      return this.db.query<{message_id:string;text:string},[string,number]>("SELECT message_id,text FROM agent_loop_steering WHERE loop_id=? AND consumed_generation=? ORDER BY created_at,rowid").all(id,generation).map(r=>({messageId:r.message_id,text:r.text}));
    }).immediate();
  }
  /** Admission may await a worker; acknowledge only its captured messages, including a fast cycle that already settled. */
  acknowledgeSteering(id: string, generation: number, messageIds: readonly string[]): void {
    this.db.transaction(() => {
      if (!this.db.query("SELECT 1 FROM agent_loop_cycles WHERE loop_id=? AND generation=?").get(id, generation)) throw new Error("stale_cycle");
      for (const messageId of messageIds) this.db.query("UPDATE agent_loop_steering SET consumed_generation=? WHERE loop_id=? AND message_id=? AND consumed_generation IS NULL")
        .run(generation, id, messageId);
    }).immediate();
  }
  pendingSteering(id: string): {messageId:string; text:string}[] { return this.db.query<{message_id:string; text:string},[string]>("SELECT message_id,text FROM agent_loop_steering WHERE loop_id=? AND consumed_generation IS NULL ORDER BY created_at,rowid").all(id).map(r=>({messageId:r.message_id,text:r.text})); }
}

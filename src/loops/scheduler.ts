import { randomUUID } from "node:crypto";
import { LoopStore, type LoopRecord } from "./store.ts";
/** The port admits an ordinary channel task; terminal settlement belongs to the run owner. */
export interface LoopAdmissionPort {
  authorize(loop:LoopRecord):Promise<boolean>;
  /** Temporary lane occupancy is scheduling, never authority revocation. */
  ready?(loop:LoopRecord):Promise<boolean>;
  canClaimNow?(loop:LoopRecord):boolean;
  admit(loop:LoopRecord):Promise<void>;
  /** The cycle's task is durably parked on a question (C1b): it waits for its owner and is not recovered as uncertain. */
  parked?(loop:LoopRecord):boolean;
}
export class LoopScheduler {
  readonly #owner=randomUUID();
  #timer: ReturnType<typeof setInterval> | null = null;
  #busy = false;
  #held = false;
  #inflight: Promise<void> | null = null;
  constructor(private readonly store:LoopStore,private readonly port:LoopAdmissionPort,private readonly intervalMs=1000) {}
  recover(now=Date.now()):void {
    const lease=this.store.acquireScheduler(this.#owner,now,30000);
    if (!lease.acquired) return;
    this.#held=true;
    if (!lease.takeover) return;
    this.#recoverUnfinished(now);
  }
  ownsLease(now=Date.now()):boolean { return this.store.ownsScheduler(this.#owner,now); }
  /** True only once this scheduler held the lease and then lost it. Before its first acquisition (a previous process's lease still live) it has claimed nothing and fenced nothing. */
  lostLease(now=Date.now()):boolean { return this.#held && !this.store.ownsScheduler(this.#owner,now); }
  #recoverUnfinished(now:number):void {
    for (const loop of this.store.unfinished()) if (loop.requestId) {
      try { if (this.port.parked?.(loop) === true) continue; } catch { /* an unreadable record is treated as not parked */ }
      try { this.store.recoverUncertain(loop.loopId,loop.generation,loop.requestId,now); } catch { /* another owner has changed the generation */ }
    }
  }
  async tick(now=Date.now()):Promise<boolean> {
    if (this.#busy) return false;
    this.#busy=true;
    const done=Promise.withResolvers<void>();
    this.#inflight=done.promise;
    try {
      const lease=this.store.acquireScheduler(this.#owner,now,30000);
      if (!lease.acquired) return false;
      this.#held=true;
      if (lease.takeover) this.#recoverUnfinished(now);
      for (const candidate of this.store.live().filter(loop => loop.status === "waiting")) {
        let allowed=false;
        try { allowed=await this.port.authorize(candidate); } catch { /* fail closed */ }
        if (!allowed) {
          try { this.store.pauseRevoked(candidate.loopId,candidate.revision,now,this.#owner); } catch { /* a concurrent change owns the revision */ }
        }
      }
      if (!this.store.ownsScheduler(this.#owner,now)) return false;
      let loop: LoopRecord | null = null;
      const due = this.store.live().filter(row => row.status === "waiting" && row.nextWakeAt !== null && row.nextWakeAt <= now).sort((a,b) => a.nextWakeAt! - b.nextWakeAt! || a.loopId.localeCompare(b.loopId));
      for (const candidate of due) {
        try { if (this.port.ready && !await this.port.ready(candidate)) continue; } catch { continue; }
        if (this.port.canClaimNow && !this.port.canClaimNow(candidate)) continue;
        loop = this.store.claimDue(now,this.#owner,{loopId:candidate.loopId,revision:candidate.revision});
        if (loop) break;
      }
      if (!loop) return false;
      try {
        if (!await this.port.authorize(loop)) { this.store.block(loop.loopId,loop.generation,loop.requestId!,"Execution authority revoked",now); return true; }
        if (!this.store.ownsScheduler(this.#owner,now)) return false;
        await this.port.admit(loop);
      } catch (error) {
        if (error instanceof Error && error.message === "loop_yield_user_work") {
          this.store.deferAdmission(loop.loopId,loop.generation,loop.requestId!,now);
          return false;
        }
        // Admission may have reached an executor; an unknown outcome must never be replayed automatically.
        try { this.store.block(loop.loopId,loop.generation,loop.requestId!,"Run admission requires reconciliation",now); } catch { /* control transition owns it */ }
      }
      return true;
    } finally { this.#busy=false; this.#inflight=null; done.resolve(); }
  }
  start():void { if (this.#timer) return; this.#timer=setInterval(()=>{if (this.#busy) { try { this.store.renewScheduler(this.#owner,Date.now(),30000); } catch { /* a failed heartbeat expires and fences this owner */ } } else void this.tick().catch(() => undefined);},this.intervalMs);this.#timer.unref?.(); }
  async stop():Promise<void> { if (this.#timer) clearInterval(this.#timer);this.#timer=null; await this.#inflight; }
}

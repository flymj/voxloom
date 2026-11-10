import { randomUUID } from "node:crypto";
import type { TwinGroupKnowledgeGrant, TwinShareSelection } from "./model.ts";

export type ShareLevel = "read" | "write" | "high";
export interface ShareRequest { skills: string[]; plugins: Array<{ id: string; level: ShareLevel }>; mcp: Array<{ serverId: string; tools: Array<{ name: string; level: ShareLevel }> }>; knowledge?: TwinGroupKnowledgeGrant }
type Snapshot = { configRevision: number; groupRevision: number; identity: string; agentRevision: number; knowledgeFingerprint: string };
type Plan = { owner: string; group: string; selection: ShareRequest; snapshot: Snapshot; scope: TwinShareSelection; proof: string; expiresAt: number };

/** Single-use server-issued confirmation; all resource facts are recomputed before CAS. */
export class TwinSharePlanner<T> {
  private readonly plans = new Map<string, Plan>();
  constructor(private readonly ports: {
    snapshot(owner: string, group: string): Snapshot;
    prepare(owner: string, group: string, selection: ShareRequest): Promise<{ scope: TwinShareSelection; proof: string; preview: string[] }>;
    current(owner: string, group: string, proof: string, scope: TwinShareSelection): boolean;
    commit(owner: string, group: string, revision: number, scope: TwinShareSelection): T;
    now(): number;
  }) {}
  async plan(owner: string, group: string, selection: ShareRequest) {
    const snapshot = this.ports.snapshot(owner, group), prepared = await this.ports.prepare(owner, group, selection);
    if (JSON.stringify(snapshot) !== JSON.stringify(this.ports.snapshot(owner, group)) || !this.ports.current(owner, group, prepared.proof, prepared.scope)) throw Error("twin_share_changed");
    for (const [id, plan] of this.plans) if (plan.expiresAt <= this.ports.now()) this.plans.delete(id);
    if (this.plans.size >= 256) throw Error("twin_share_plan_limit");
    const token = randomUUID();
    this.plans.set(token, { owner, group, selection: structuredClone(selection), snapshot, scope: structuredClone(prepared.scope), proof: prepared.proof, expiresAt: this.ports.now() + 120_000 });
    return { token, preview: prepared.preview, expiresAt: this.ports.now() + 120_000 };
  }
  async confirm(owner: string, group: string, token: string): Promise<T> {
    const plan = this.plans.get(token);
    if (!plan || plan.owner !== owner || plan.group !== group || plan.expiresAt <= this.ports.now()) throw Error("twin_share_plan_invalid");
    this.plans.delete(token);
    const fresh = await this.ports.prepare(owner, group, plan.selection);
    if (JSON.stringify(plan.snapshot) !== JSON.stringify(this.ports.snapshot(owner, group)) || fresh.proof !== plan.proof || !this.ports.current(owner, group, fresh.proof, fresh.scope)) throw Error("twin_share_changed");
    return this.ports.commit(owner, group, plan.snapshot.groupRevision, plan.scope);
  }
}

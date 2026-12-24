import type { LoopRecord } from "./store.ts";
import type { CheckpointState } from "./protocol.ts";

// The storage contract shared by the SQLite (single-machine/development) and
// PostgreSQL (production multi-replica) loop adapters. Methods return either a
// value or a promise of it so the synchronous SQLite store and the async PG
// store satisfy one surface; callers await uniformly. Backend-specific helpers
// (steering, history, block notices) stay outside this contract.

type Maybe<T> = T | Promise<T>;

export interface LoopCreateInput {
  conversationKey: string; agentId: string; goal: string; resources?: string[];
  source: unknown; sessionKey: string; now: number;
}

export interface LoopWaitIntent {
  wakeAt: number; checkpoint: string; summary: string; state?: CheckpointState | null;
}

export type LoopControlAction = "pause" | "resume" | "stop" | "wake";

export interface LoopStoreSurface {
  get(id: string): Maybe<LoopRecord | null>;
  list(conversationKey: string): Maybe<LoopRecord[]>;
  live(): Maybe<LoopRecord[]>;
  unfinished(): Maybe<LoopRecord[]>;
  createQueued(input: LoopCreateInput): Maybe<LoopRecord>;
  wait(id: string, generation: number, intent: LoopWaitIntent, now: number): Maybe<number>;
  settle(id: string, generation: number, requestId: string, now: number): Maybe<LoopRecord>;
  claimDue(now: number, schedulerOwner?: string, candidate?: { loopId: string; revision: number }): Maybe<LoopRecord | null>;
  recoverUncertain(id: string, generation: number, requestId: string, now: number): Maybe<void>;
  block(id: string, generation: number, requestId: string, reason: string, now: number): Maybe<void>;
  pauseRevoked(id: string, expectedRevision: number, now: number, schedulerOwner?: string): Maybe<LoopRecord>;
  control(id: string, expectedRevision: number, action: LoopControlAction, now: number): Maybe<LoopRecord>;
  acquireScheduler(owner: string, now: number, ttl: number): Maybe<{ acquired: boolean; takeover: boolean }>;
  renewScheduler(owner: string, now: number, ttl: number): Maybe<boolean>;
  ownsScheduler(owner: string, now: number): Maybe<boolean>;
}

/** Method names every conforming adapter must expose; used by contract tests. */
export const LOOP_STORE_SURFACE_METHODS = [
  "get", "list", "live", "unfinished", "createQueued", "wait", "settle", "claimDue",
  "recoverUncertain", "block", "pauseRevoked", "control",
  "acquireScheduler", "renewScheduler", "ownsScheduler",
] as const satisfies readonly (keyof LoopStoreSurface)[];
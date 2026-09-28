import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";

import { MemoryLifecycleError, type MemoryActor, type MemoryLifecycleService } from "./memory-lifecycle.ts";

/**
 * Group memory M5 operation proposals (plan 2.10.2 M5 "操作提议").
 *
 * A proposal names an action (retire, supersede, restore) and its targets
 * with the revision each had when it was proposed. Anyone may propose;
 * proposing grants nothing. Confirming a proposal *is* executing it: the
 * executor must satisfy authorizeLifecycle for every target (never
 * authorizeConfirm), a target whose revision moved makes the proposal
 * stale, and one refused target leaves the whole proposal pending for an
 * authorized person. This table is not a memory entry and corrections are
 * not an entry kind. C8: it stores candidate IDs, revisions and outcome
 * codes, never entry text.
 */

export type MemoryActionKind = "retire" | "supersede" | "restore";
export type MemoryActionSource = "feedback" | "agent_tool" | "member";
export type MemoryActionStatus = "pending" | "applied" | "rejected" | "stale";

export interface MemoryActionTarget {
  candidate_id: string;
  revision: number;
}

export interface MemoryAction {
  actionId: string;
  shortCode: string;
  action: MemoryActionKind;
  targets: MemoryActionTarget[];
  proposerActorId: string | null;
  source: MemoryActionSource;
  status: MemoryActionStatus;
  result: Record<string, unknown>;
  createdAt: number;
  decidedAt: number | null;
  decidedByActorId: string | null;
  sourceEventId: string | null;
}

export type ConfirmActionOutcome =
  | { outcome: "applied"; action: MemoryAction }
  | { outcome: "stale"; action: MemoryAction; candidateId: string }
  | { outcome: "forbidden"; action: MemoryAction; candidateId: string; reason: string }
  | { outcome: "invalid_state"; action: MemoryAction; reason: string };

interface ActionRow {
  action_id: string;
  short_code: string;
  action: MemoryActionKind;
  targets_json: string;
  proposer_actor_id: string | null;
  source: MemoryActionSource;
  status: MemoryActionStatus;
  result_json: string;
  created_at: number;
  decided_at: number | null;
  decided_by_actor_id: string | null;
  source_event_id: string | null;
}

const CODE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function fromRow(row: ActionRow): MemoryAction {
  return {
    actionId: row.action_id,
    shortCode: row.short_code,
    action: row.action,
    targets: JSON.parse(row.targets_json) as MemoryActionTarget[],
    proposerActorId: row.proposer_actor_id,
    source: row.source,
    status: row.status,
    result: JSON.parse(row.result_json) as Record<string, unknown>,
    createdAt: Number(row.created_at),
    decidedAt: row.decided_at === null ? null : Number(row.decided_at),
    decidedByActorId: row.decided_by_actor_id,
    sourceEventId: row.source_event_id,
  };
}

export class MemoryActionService {
  constructor(
    private readonly db: Database,
    private readonly memory: MemoryLifecycleService,
    private readonly now: () => number,
  ) {}

  get(actionId: string): MemoryAction | null {
    const row = this.db.query("SELECT * FROM memory_actions WHERE action_id=?").get(actionId) as ActionRow | null;
    return row === null ? null : fromRow(row);
  }

  getByShortCode(shortCode: string): MemoryAction | null {
    const row = this.db.query("SELECT * FROM memory_actions WHERE short_code=?").get(shortCode.trim().toUpperCase()) as ActionRow | null;
    return row === null ? null : fromRow(row);
  }

  bySourceEvent(sourceEventId: string): MemoryAction | null {
    const row = this.db.query("SELECT * FROM memory_actions WHERE source_event_id=?").get(sourceEventId) as ActionRow | null;
    return row === null ? null : fromRow(row);
  }

  list(status?: MemoryActionStatus): MemoryAction[] {
    return (this.db.query("SELECT * FROM memory_actions WHERE (?1 IS NULL OR status=?1) ORDER BY created_at,action_id")
      .all(status ?? null) as ActionRow[]).map(fromRow);
  }

  #shortCode(): string {
    for (let attempt = 0; attempt < 16; attempt++) {
      const code = Array.from(randomBytes(6), byte => CODE_ALPHABET[byte & 31]).join("");
      if (this.db.query("SELECT 1 FROM memory_actions WHERE short_code=?").get(code) === null) return code;
    }
    throw new Error("memory action short code allocation failed after 16 attempts");
  }

  /** Shape rules per action; the executor's authority is checked only on confirmation. */
  #validateTargets(action: MemoryActionKind, candidateIds: readonly string[]): MemoryActionTarget[] {
    const unique = [...new Set(candidateIds)];
    if (unique.length === 0 || unique.length > 50 || unique.length !== candidateIds.length) {
      throw new MemoryLifecycleError("invalid_input", "a proposal needs distinct targets");
    }
    if (action === "supersede" && unique.length !== 2) {
      throw new MemoryLifecycleError("invalid_input", "supersede names the active entry and its pending replacement");
    }
    const entries = unique.map(id => {
      const entry = this.memory.get(id);
      if (entry === null) throw new MemoryLifecycleError("not_found", "memory entry not found");
      if (entry.scope !== "group") throw new MemoryLifecycleError("forbidden", "member rows cannot be proposed on");
      return entry;
    });
    const expected: Record<MemoryActionKind, (status: string, index: number) => boolean> = {
      retire: status => status === "active",
      restore: status => status === "retired" || status === "superseded" || status === "rejected",
      supersede: (status, index) => index === 0 ? status === "active" : status === "pending",
    };
    entries.forEach((entry, index) => {
      if (!expected[action](entry.status, index)) {
        throw new MemoryLifecycleError("invalid_state", `entry ${entry.shortCode} cannot be the target of ${action}`);
      }
    });
    return entries.map(entry => ({ candidate_id: entry.candidateId, revision: entry.revision }));
  }

  /**
   * Records a proposal with the targets' current revisions. With a source
   * event ID (a feedback callback) a replay returns the first proposal.
   */
  propose(input: {
    action: MemoryActionKind;
    candidateIds: readonly string[];
    proposerActorId: string | null;
    source: MemoryActionSource;
    sourceEventId?: string;
    now?: number;
  }): { action: MemoryAction; created: boolean } {
    const now = input.now ?? this.now();
    return this.db.transaction(() => {
      if (input.sourceEventId !== undefined) {
        const existing = this.bySourceEvent(input.sourceEventId);
        if (existing !== null) return { action: existing, created: false };
      }
      const targets = this.#validateTargets(input.action, input.candidateIds);
      const actionId = crypto.randomUUID();
      this.db.query(`INSERT INTO memory_actions(action_id,short_code,action,targets_json,proposer_actor_id,source,status,
          result_json,created_at,decided_at,decided_by_actor_id,source_event_id) VALUES(?,?,?,?,?,?,'pending','{}',?,NULL,NULL,?)`)
        .run(actionId, this.#shortCode(), input.action, JSON.stringify(targets), input.proposerActorId, input.source, now,
          input.sourceEventId ?? null);
      return { action: this.get(actionId)!, created: true };
    }).immediate();
  }

  /** Every target the executor may act on (used to execute a feedback proposal directly). */
  authorizedForAll(action: MemoryAction, executor: MemoryActor): boolean {
    return action.targets.every(target => this.memory.authorizationFor(action.action, target.candidate_id, executor).allowed);
  }

  #decide(actionId: string, status: MemoryActionStatus, executor: MemoryActor, result: Record<string, unknown>, now: number): MemoryAction {
    this.db.query(`UPDATE memory_actions SET status=?,result_json=?,decided_at=?,decided_by_actor_id=? WHERE action_id=? AND status='pending'`)
      .run(status, JSON.stringify(result), now, executor.actorId ?? "operator", actionId);
    return this.get(actionId)!;
  }

  /** Confirmation executes the action; all targets or none. */
  confirm(actionId: string, executor: MemoryActor, now = this.now()): ConfirmActionOutcome {
    const current = this.get(actionId);
    if (current === null) throw new MemoryLifecycleError("not_found", "memory action not found");
    if (current.status !== "pending") return { outcome: "invalid_state", action: current, reason: `already_${current.status}` };
    for (const target of current.targets) {
      const entry = this.memory.get(target.candidate_id);
      if (entry === null || entry.revision !== target.revision) {
        const action = this.db.transaction(() =>
          this.#decide(actionId, "stale", executor, { reason: "revision_changed", candidate_id: target.candidate_id }, now)).immediate();
        return { outcome: "stale", action, candidateId: target.candidate_id };
      }
    }
    for (const target of current.targets) {
      const decision = this.memory.authorizationFor(current.action, target.candidate_id, executor);
      if (!decision.allowed) return { outcome: "forbidden", action: current, candidateId: target.candidate_id, reason: decision.reason };
    }
    try {
      const action = this.db.transaction(() => {
        // Revisions are re-read inside the transaction: a concurrent change
        // between the check above and here aborts the whole execution.
        for (const target of current.targets) {
          if (this.memory.get(target.candidate_id)?.revision !== target.revision) {
            throw new MemoryLifecycleError("revision_conflict", "target revision changed");
          }
        }
        const applied: string[] = [];
        if (current.action === "supersede") {
          const [old, replacement] = current.targets;
          this.memory.supersedeWith(old!.candidate_id, replacement!.candidate_id, executor, now);
          applied.push(old!.candidate_id, replacement!.candidate_id);
        } else {
          for (const target of current.targets) {
            if (current.action === "retire") this.memory.retire(target.candidate_id, executor, now);
            else this.memory.restore(target.candidate_id, executor, now);
            applied.push(target.candidate_id);
          }
        }
        return this.#decide(actionId, "applied", executor, { applied }, now);
      }).immediate();
      return { outcome: "applied", action };
    } catch (error) {
      if (!(error instanceof MemoryLifecycleError)) throw error;
      if (error.code === "revision_conflict") {
        const action = this.db.transaction(() => this.#decide(actionId, "stale", executor, { reason: "revision_changed" }, now)).immediate();
        return { outcome: "stale", action, candidateId: current.targets[0]!.candidate_id };
      }
      if (error.code === "forbidden") {
        return { outcome: "forbidden", action: this.get(actionId)!, candidateId: error.audit?.candidateId ?? current.targets[0]!.candidate_id, reason: error.message };
      }
      return { outcome: "invalid_state", action: this.get(actionId)!, reason: error.code };
    }
  }

  /**
   * The proposer may withdraw; anyone who could execute it may reject it.
   * A rejection changes no memory entry.
   */
  reject(actionId: string, actor: MemoryActor, now = this.now()): { outcome: "rejected" | "forbidden" | "invalid_state"; action: MemoryAction } {
    const current = this.get(actionId);
    if (current === null) throw new MemoryLifecycleError("not_found", "memory action not found");
    if (current.status !== "pending") return { outcome: "invalid_state", action: current };
    const own = actor.actorId !== null && actor.actorId === current.proposerActorId;
    if (!own && actor.role !== "operator" && !this.authorizedForAll(current, actor)) return { outcome: "forbidden", action: current };
    const action = this.db.transaction(() => this.#decide(actionId, "rejected", actor, { by: own ? "proposer" : actor.role }, now)).immediate();
    return { outcome: "rejected", action };
  }
}

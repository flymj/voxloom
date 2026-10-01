import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";

/** Additive, idempotent DDL. The registry owns schema_meta and installation. */
export const ROBOT_SUBSCRIPTION_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS robot_subscriptions (
  subscription_id TEXT PRIMARY KEY,
  board_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  task_scope TEXT NOT NULL DEFAULT '',
  robot_id TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  event_filter_json TEXT NOT NULL CHECK(json_valid(event_filter_json)),
  rate_cap_per_minute INTEGER NOT NULL CHECK(rate_cap_per_minute BETWEEN 1 AND 60),
  coalesce_window_ms INTEGER NOT NULL CHECK(coalesce_window_ms BETWEEN 0 AND 300000),
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(board_id, installation_id, agent_id, task_scope, robot_id)
);
CREATE INDEX IF NOT EXISTS idx_robot_subscriptions_board
  ON robot_subscriptions(board_id, installation_id, enabled);
CREATE INDEX IF NOT EXISTS idx_robot_subscriptions_robot
  ON robot_subscriptions(robot_id, enabled);
`;

export interface RobotSubscriptionEventFilter {
  /** Lifecycle transitions to include. */
  transitions: Array<"running" | "waiting" | "cancelling" | "completed" | "failed" | "cancelled" | "unknown_outcome">;
  /** Whether to push progress text events. */
  includeProgress: boolean;
}

export interface RobotSubscription {
  subscriptionId: string;
  boardId: string;
  installationId: string;
  agentId: string;
  /** When non-null, scoped to a single task; null means all tasks for the agent. */
  taskScope: string | null;
  robotId: string;
  enabled: boolean;
  eventFilter: RobotSubscriptionEventFilter;
  rateCapPerMinute: number;
  coalesceWindowMs: number;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface CreateSubscriptionInput {
  boardId: string;
  installationId: string;
  agentId: string;
  taskScope?: string | null | undefined;
  robotId: string;
  enabled?: boolean | undefined;
  eventFilter?: Partial<RobotSubscriptionEventFilter> | undefined;
  rateCapPerMinute?: number | undefined;
  coalesceWindowMs?: number | undefined;
  now?: number | undefined;
}

export interface UpdateSubscriptionInput {
  subscriptionId: string;
  expectedRevision: number;
  enabled?: boolean | undefined;
  eventFilter?: Partial<RobotSubscriptionEventFilter> | undefined;
  rateCapPerMinute?: number | undefined;
  coalesceWindowMs?: number | undefined;
  now?: number | undefined;
}

export class RobotSubscriptionRevisionError extends Error {
  override name = "RobotSubscriptionRevisionError";
}

const DEFAULT_FILTER: RobotSubscriptionEventFilter = {
  transitions: ["running", "waiting", "cancelling", "completed", "failed", "cancelled", "unknown_outcome"],
  includeProgress: true,
};

interface SubscriptionRow {
  subscription_id: string; board_id: string; installation_id: string; agent_id: string;
  task_scope: string; robot_id: string; enabled: number; event_filter_json: string;
  rate_cap_per_minute: number; coalesce_window_ms: number; revision: number;
  created_at: number; updated_at: number;
}

function fromRow(row: SubscriptionRow): RobotSubscription {
  return {
    subscriptionId: row.subscription_id,
    boardId: row.board_id,
    installationId: row.installation_id,
    agentId: row.agent_id,
    taskScope: row.task_scope === "" ? null : row.task_scope,
    robotId: row.robot_id,
    enabled: row.enabled === 1,
    eventFilter: JSON.parse(row.event_filter_json) as RobotSubscriptionEventFilter,
    rateCapPerMinute: row.rate_cap_per_minute,
    coalesceWindowMs: row.coalesce_window_ms,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class RobotSubscriptionStore {
  constructor(private readonly db: Database) {}

  create(input: CreateSubscriptionInput): RobotSubscription {
    const now = input.now ?? Date.now();
    const subscriptionId = randomUUID();
    const filter: RobotSubscriptionEventFilter = {
      transitions: input.eventFilter?.transitions ?? DEFAULT_FILTER.transitions,
      includeProgress: input.eventFilter?.includeProgress ?? DEFAULT_FILTER.includeProgress,
    };
    this.db.query(
      `INSERT INTO robot_subscriptions(subscription_id,board_id,installation_id,agent_id,task_scope,robot_id,
        enabled,event_filter_json,rate_cap_per_minute,coalesce_window_ms,revision,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,1,?,?)`,
    ).run(
      subscriptionId, input.boardId, input.installationId, input.agentId,
      input.taskScope ?? "", input.robotId,
      (input.enabled ?? true) ? 1 : 0,
      JSON.stringify(filter),
      input.rateCapPerMinute ?? 10,
      input.coalesceWindowMs ?? 5_000,
      now, now,
    );
    return this.get(subscriptionId)!;
  }

  get(subscriptionId: string): RobotSubscription | null {
    const row = this.db.query("SELECT * FROM robot_subscriptions WHERE subscription_id=?")
      .get(subscriptionId) as SubscriptionRow | null;
    return row ? fromRow(row) : null;
  }

  /** List subscriptions for a specific board installation scope. */
  listForScope(boardId: string, installationId: string, filter?: { agentId?: string; enabled?: boolean }): RobotSubscription[] {
    let sql = "SELECT * FROM robot_subscriptions WHERE board_id=? AND installation_id=?";
    const params: Array<string | number> = [boardId, installationId];
    if (filter?.agentId !== undefined) {
      sql += " AND agent_id=?";
      params.push(filter.agentId);
    }
    if (filter?.enabled !== undefined) {
      sql += " AND enabled=?";
      params.push(filter.enabled ? 1 : 0);
    }
    sql += " ORDER BY created_at, subscription_id";
    const rows = this.db.query(sql).all(...params) as SubscriptionRow[];
    return rows.map(fromRow);
  }

  /** List all enabled subscriptions matching a robot. Used by the outbox projector. */
  listForRobot(robotId: string): RobotSubscription[] {
    const rows = this.db.query(
      "SELECT * FROM robot_subscriptions WHERE robot_id=? AND enabled=1 ORDER BY created_at",
    ).all(robotId) as SubscriptionRow[];
    return rows.map(fromRow);
  }

  /** List all enabled subscriptions for a (board, installation, agent). */
  listActive(boardId: string, installationId: string, agentId: string): RobotSubscription[] {
    const rows = this.db.query(
      `SELECT * FROM robot_subscriptions
       WHERE board_id=? AND installation_id=? AND agent_id=? AND enabled=1
       ORDER BY created_at`,
    ).all(boardId, installationId, agentId) as SubscriptionRow[];
    return rows.map(fromRow);
  }

  /** Host-side pump enumeration: every enabled subscription, owner-scoped reads
   * still apply per task when events are projected. */
  listEnabled(): RobotSubscription[] {
    const rows = this.db.query(
      "SELECT * FROM robot_subscriptions WHERE enabled=1 ORDER BY created_at",
    ).all() as SubscriptionRow[];
    return rows.map(fromRow);
  }

  update(input: UpdateSubscriptionInput): RobotSubscription {
    const now = input.now ?? Date.now();
    return this.db.transaction(() => {
      const current = this.get(input.subscriptionId);
      if (!current) throw new Error("subscription not found");
      if (current.revision !== input.expectedRevision) {
        throw new RobotSubscriptionRevisionError("subscription revision conflict");
      }
      const filter: RobotSubscriptionEventFilter = {
        transitions: input.eventFilter?.transitions ?? current.eventFilter.transitions,
        includeProgress: input.eventFilter?.includeProgress ?? current.eventFilter.includeProgress,
      };
      this.db.query(
        `UPDATE robot_subscriptions SET enabled=?,event_filter_json=?,rate_cap_per_minute=?,
          coalesce_window_ms=?,revision=revision+1,updated_at=?
         WHERE subscription_id=? AND revision=?`,
      ).run(
        (input.enabled ?? current.enabled) ? 1 : 0,
        JSON.stringify(filter),
        input.rateCapPerMinute ?? current.rateCapPerMinute,
        input.coalesceWindowMs ?? current.coalesceWindowMs,
        now,
        input.subscriptionId, input.expectedRevision,
      );
      return this.get(input.subscriptionId)!;
    }).immediate();
  }

  /** Soft-delete: disables the subscription but retains history. */
  disable(subscriptionId: string, expectedRevision: number, now?: number): RobotSubscription {
    return this.update({ subscriptionId, expectedRevision, enabled: false, now });
  }

  /** Hard-delete: removes the subscription row. Outbox items are retained. */
  delete(subscriptionId: string, expectedRevision: number): void {
    // The read-check-delete must be one immediate transaction: outside one, a
    // concurrent update can bump the revision between the check and the delete,
    // turning the delete into a silent no-op the caller reads as success.
    this.db.transaction(() => {
      const current = this.get(subscriptionId);
      if (!current) throw new Error("subscription not found");
      if (current.revision !== expectedRevision) throw new RobotSubscriptionRevisionError("subscription revision conflict");
      const result = this.db.query("DELETE FROM robot_subscriptions WHERE subscription_id=? AND revision=?")
        .run(subscriptionId, expectedRevision);
      if (result.changes === 0) throw new RobotSubscriptionRevisionError("subscription revision conflict");
    }).immediate();
  }
}

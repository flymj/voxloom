import { Database } from "bun:sqlite";
import crypto from "node:crypto";

import {
  ROBOT_DEFAULT_RATE_PER_MINUTE,
  ROBOT_MAX_RATE_PER_MINUTE,
  type RobotSecurityMode,
} from "./dingtalk-robot.ts";
import type { HostRunGrant } from "../runtime/coding-task-runtime.ts";

export class RobotRevisionConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RobotRevisionConflictError";
  }
}

export interface NotifyRobot {
  robotId: string;
  displayName: string;
  aliases: string[];
  provider: "dingtalk_robot";
  securityMode: RobotSecurityMode;
  secretRef: string;
  secretGeneration: number;
  tokenFingerprint: string;
  ratePerMinute: number;
  blockedUntil: number;
  health: "unknown" | "ready" | "suspended";
  lastError: string;
  enabled: boolean;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface AgentRobotBinding {
  bindingId: string;
  agentId: string;
  robotId: string;
  enabled: boolean;
  confirmMode: "intent" | "always";
  requesterHourlyQuota: number;
  dailyCap: number;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface RobotPushGrant extends Omit<HostRunGrant, "capabilities" | "robotPush"> {
  clientRequestId: string;
  agentId: string;
  agentRevision: number;
  ownerSurface: boolean;
  createdAt: number;
  /** `chat_push_intent`: minted from a verified Chat push-intent envelope. */
  origin: "channel" | "chat_push_intent";
  /** Every push from this grant needs confirmation, whatever the anchor. */
  confirmAlways: boolean;
  /** When set, a send to any other robot is refused (destination_mismatch). */
  destinationRobotId: string | null;
}

interface RobotRow {
  robot_id: string; display_name: string; aliases_json: string; provider: "dingtalk_robot";
  security_mode: RobotSecurityMode; secret_ref: string; secret_generation: number; token_fingerprint: string;
  rate_per_minute: number; blocked_until: number; health: NotifyRobot["health"]; last_error: string;
  enabled: number; revision: number; created_at: number; updated_at: number;
}
interface BindingRow {
  binding_id: string; agent_id: string; robot_id: string; enabled: number; confirm_mode: "intent" | "always";
  requester_hourly_quota: number; daily_cap: number; revision: number; created_at: number; updated_at: number;
}
interface GrantRow {
  client_request_id: string; agent_id: string; agent_revision: number; source_kind: HostRunGrant["source"];
  source_id: string; installation_id: string; sender_id: string; sender_display_name: string;
  request_text: string; owner_surface: number; created_at: number;
  origin: RobotPushGrant["origin"]; confirm_always: number; destination_robot_id: string | null;
}

function robotFromRow(row: RobotRow): NotifyRobot {
  return {
    robotId: row.robot_id,
    displayName: row.display_name,
    aliases: JSON.parse(row.aliases_json) as string[],
    provider: row.provider,
    securityMode: row.security_mode,
    secretRef: row.secret_ref,
    secretGeneration: Number(row.secret_generation),
    tokenFingerprint: row.token_fingerprint,
    ratePerMinute: Number(row.rate_per_minute),
    blockedUntil: Number(row.blocked_until),
    health: row.health,
    lastError: row.last_error,
    enabled: row.enabled === 1,
    revision: Number(row.revision),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function bindingFromRow(row: BindingRow): AgentRobotBinding {
  return {
    bindingId: row.binding_id,
    agentId: row.agent_id,
    robotId: row.robot_id,
    enabled: row.enabled === 1,
    confirmMode: row.confirm_mode,
    requesterHourlyQuota: Number(row.requester_hourly_quota),
    dailyCap: Number(row.daily_cap),
    revision: Number(row.revision),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function robotTokenFingerprint(accessToken: string): string {
  return crypto.createHash("sha256").update(`voxloom.notify-robot.v1\0${accessToken}`).digest("hex");
}

export function normalizeRobotName(value: string, label = "robot name"): string {
  const name = value.trim().replace(/\s+/gu, " ");
  if (name === "" || name.length > 60) throw new Error(`${label} must be 1-60 characters`);
  return name;
}

export function normalizeAliases(values: readonly string[]): string[] {
  const aliases = [...new Set(values.map((value) => normalizeRobotName(value, "robot alias")))];
  if (aliases.length > 8) throw new Error("a robot has at most 8 aliases");
  return aliases;
}

/** Case- and whitespace-insensitive key under which names, aliases and ids are compared. */
export function robotNameKey(value: string): string {
  return value.trim().replace(/\s+/gu, " ").toLowerCase();
}

const UUID_SHAPED = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * Names and aliases select a delivery target, so each must identify exactly
 * one robot: it may not repeat another robot's name or alias, and it may not
 * look like (or equal) a robot id, which always resolves first.
 */
export function assertRobotNamesAvailable(
  robotId: string,
  names: readonly string[],
  others: ReadonlyArray<Pick<NotifyRobot, "robotId" | "displayName" | "aliases">>,
): void {
  const keys = new Set(names.map(robotNameKey));
  for (const key of keys) {
    if (UUID_SHAPED.test(key)) throw new Error(`robot name or alias "${key}" looks like a robot id`);
  }
  for (const other of others) {
    if (other.robotId === robotId) continue;
    if (keys.has(robotNameKey(other.robotId))) throw new Error("a robot name or alias may not equal another robot's id");
    const clash = [other.displayName, ...other.aliases].find((name) => keys.has(robotNameKey(name)));
    if (clash !== undefined) {
      throw new Error(`robot name or alias "${clash}" is already used by robot "${other.displayName}"`);
    }
  }
}

/**
 * Registry persistence for robot delivery targets. Robots and Agent bindings
 * are deliberately NOT part of Agent definitions or revisions; nothing here is
 * copied into agent_revisions.
 */
export class NotifyRobotStore {
  constructor(private readonly db: Database) {}

  // ── robots ──────────────────────────────────────────────────────────────
  createRobot(input: {
    robotId?: string;
    displayName: string;
    aliases?: readonly string[];
    securityMode: RobotSecurityMode;
    secretRef: string;
    secretGeneration: number;
    tokenFingerprint: string;
    ratePerMinute?: number;
    now?: number;
  }): NotifyRobot {
    const robotId = input.robotId ?? crypto.randomUUID();
    const now = input.now ?? Date.now();
    const rate = input.ratePerMinute ?? ROBOT_DEFAULT_RATE_PER_MINUTE;
    if (!Number.isInteger(rate) || rate < 1 || rate > ROBOT_MAX_RATE_PER_MINUTE) {
      throw new Error(`rate per minute must be 1-${ROBOT_MAX_RATE_PER_MINUTE}`);
    }
    if (this.#robotByFingerprint(input.tokenFingerprint) !== null) {
      throw new Error("this webhook is already registered as another robot");
    }
    const displayName = normalizeRobotName(input.displayName);
    const aliases = normalizeAliases(input.aliases ?? []);
    return this.db.transaction(() => {
      assertRobotNamesAvailable(robotId, [displayName, ...aliases], this.listRobots());
      this.db.query(
        `INSERT INTO notify_robots(robot_id,display_name,aliases_json,provider,security_mode,secret_ref,
           secret_generation,token_fingerprint,rate_per_minute,blocked_until,health,last_error,enabled,revision,
           created_at,updated_at)
         VALUES(?,?,?,'dingtalk_robot',?,?,?,?,?,0,'unknown','',1,1,?,?)`,
      ).run(
        robotId, displayName, JSON.stringify(aliases),
        input.securityMode, input.secretRef, input.secretGeneration, input.tokenFingerprint, rate, now, now,
      );
      this.#audit("notify_robot.created", "notify_robot", robotId, { displayName: input.displayName, securityMode: input.securityMode });
      return this.getRobot(robotId)!;
    }).immediate();
  }

  getRobot(robotId: string): NotifyRobot | null {
    const row = this.db.query("SELECT * FROM notify_robots WHERE robot_id=?").get(robotId) as RobotRow | null;
    return row === null ? null : robotFromRow(row);
  }

  listRobots(): NotifyRobot[] {
    return (this.db.query("SELECT * FROM notify_robots ORDER BY display_name,robot_id").all() as RobotRow[]).map(robotFromRow);
  }

  #robotByFingerprint(fingerprint: string): NotifyRobot | null {
    const row = this.db.query("SELECT * FROM notify_robots WHERE token_fingerprint=?").get(fingerprint) as RobotRow | null;
    return row === null ? null : robotFromRow(row);
  }

  updateRobot(robotId: string, expectedRevision: number, patch: {
    displayName?: string;
    aliases?: readonly string[];
    enabled?: boolean;
    ratePerMinute?: number;
    securityMode?: RobotSecurityMode;
    secretGeneration?: number;
    tokenFingerprint?: string;
  }, now = Date.now()): NotifyRobot {
    return this.db.transaction(() => {
      const current = this.getRobot(robotId);
      if (current === null) throw new Error("robot not found");
      if (current.revision !== expectedRevision) throw new RobotRevisionConflictError("robot revision conflict");
      if (patch.tokenFingerprint !== undefined && patch.tokenFingerprint !== current.tokenFingerprint) {
        const other = this.#robotByFingerprint(patch.tokenFingerprint);
        if (other !== null && other.robotId !== robotId) throw new Error("this webhook is already registered as another robot");
      }
      const rate = patch.ratePerMinute ?? current.ratePerMinute;
      if (!Number.isInteger(rate) || rate < 1 || rate > ROBOT_MAX_RATE_PER_MINUTE) {
        throw new Error(`rate per minute must be 1-${ROBOT_MAX_RATE_PER_MINUTE}`);
      }
      const rotated = patch.secretGeneration !== undefined && patch.secretGeneration !== current.secretGeneration;
      const displayName = patch.displayName === undefined ? current.displayName : normalizeRobotName(patch.displayName);
      const aliases = patch.aliases === undefined ? current.aliases : normalizeAliases(patch.aliases);
      // Only a rename is checked, so an operator can still disable or rotate a
      // robot whose legacy names clash; the broker refuses ambiguous names.
      if (patch.displayName !== undefined || patch.aliases !== undefined) {
        assertRobotNamesAvailable(robotId, [displayName, ...aliases], this.listRobots());
      }
      this.db.query(
        `UPDATE notify_robots SET display_name=?,aliases_json=?,enabled=?,rate_per_minute=?,security_mode=?,
           secret_generation=?,token_fingerprint=?,health=?,last_error=?,revision=revision+1,updated_at=?
         WHERE robot_id=? AND revision=?`,
      ).run(
        displayName,
        JSON.stringify(aliases),
        (patch.enabled ?? current.enabled) ? 1 : 0,
        rate,
        patch.securityMode ?? current.securityMode,
        patch.secretGeneration ?? current.secretGeneration,
        patch.tokenFingerprint ?? current.tokenFingerprint,
        // A rotated credential clears suspension so waiting rows resume.
        rotated ? "unknown" : current.health,
        rotated ? "" : current.lastError,
        now,
        robotId,
        expectedRevision,
      );
      this.#audit(rotated ? "notify_robot.rotated" : "notify_robot.updated", "notify_robot", robotId, {
        revision: expectedRevision + 1,
        fields: Object.keys(patch).filter((key) => key !== "tokenFingerprint"),
      });
      return this.getRobot(robotId)!;
    }).immediate();
  }

  deleteRobot(robotId: string, expectedRevision: number): NotifyRobot {
    return this.db.transaction(() => {
      const current = this.getRobot(robotId);
      if (current === null) throw new Error("robot not found");
      if (current.revision !== expectedRevision) throw new RobotRevisionConflictError("robot revision conflict");
      this.db.query("DELETE FROM agent_robot_bindings WHERE robot_id=?").run(robotId);
      this.db.query("DELETE FROM notify_robots WHERE robot_id=?").run(robotId);
      this.#audit("notify_robot.deleted", "notify_robot", robotId, {});
      return current;
    }).immediate();
  }

  /** Delivery-side health transitions; never bump the operator revision. */
  markRobotDelivered(robotId: string, now = Date.now(), generation?: number): void {
    this.db.query(
      `UPDATE notify_robots SET health='ready',last_error='',updated_at=MAX(updated_at,?)
       WHERE robot_id=? AND health<>'suspended' AND (? IS NULL OR secret_generation=?)`,
    ).run(now, robotId, generation ?? null, generation ?? null);
  }

  /**
   * Suspends a robot after DingTalk rejected its credential. With a generation,
   * a stale rejection from a send that used an already-rotated credential is
   * ignored.
   */
  suspendRobot(robotId: string, error: string, now = Date.now(), generation?: number): void {
    const changed = this.db.query(
      `UPDATE notify_robots SET health='suspended',last_error=?,updated_at=MAX(updated_at,?)
       WHERE robot_id=? AND (? IS NULL OR secret_generation=?)`,
    ).run(error.slice(0, 2_000), now, robotId, generation ?? null, generation ?? null).changes;
    if (changed === 0) return;
    this.#audit("notify_robot.suspended", "notify_robot", robotId, { error: error.slice(0, 500) });
  }

  blockRobot(robotId: string, until: number, now = Date.now(), generation?: number): void {
    this.db.query(
      `UPDATE notify_robots SET blocked_until=MAX(blocked_until,?),updated_at=MAX(updated_at,?)
       WHERE robot_id=? AND (? IS NULL OR secret_generation=?)`,
    ).run(until, now, robotId, generation ?? null, generation ?? null);
  }

  /**
   * Reserves one slot in the shared per-robot sliding window for an operator
   * connectivity test, so tests and announcements never exceed the limit together.
   */
  reserveTestSend(robotId: string, now: number): { reserved: true } | { reserved: false; reason: "blocked" | "rate_limited"; retryAt: number } {
    return this.db.transaction(() => {
      const robot = this.getRobot(robotId);
      if (robot === null) throw new Error("robot not found");
      if (robot.blockedUntil > now) return { reserved: false as const, reason: "blocked" as const, retryAt: robot.blockedUntil };
      const row = this.db.query("SELECT COUNT(*) AS used, MIN(sent_at) AS oldest FROM notify_robot_sends WHERE robot_id=? AND sent_at>?")
        .get(robotId, now - 60_000) as { used: number; oldest: number | null };
      if (Number(row.used) >= robot.ratePerMinute) {
        return { reserved: false as const, reason: "rate_limited" as const, retryAt: Number(row.oldest ?? now) + 60_000 };
      }
      this.db.query("INSERT INTO notify_robot_sends(robot_id,sent_at,announcement_id,target_id,attempt) VALUES(?,?,?,?,0)")
        .run(robotId, now, `test:${crypto.randomUUID()}`, robotId);
      return { reserved: true as const };
    }).immediate();
  }

  sendsInWindow(robotId: string, now: number, windowMs = 60_000): number {
    const row = this.db.query("SELECT COUNT(*) AS count FROM notify_robot_sends WHERE robot_id=? AND sent_at>?")
      .get(robotId, now - windowMs) as { count: number };
    return Number(row.count);
  }

  // ── bindings ────────────────────────────────────────────────────────────
  bind(input: {
    agentId: string;
    robotId: string;
    confirmMode?: "intent" | "always";
    requesterHourlyQuota?: number;
    dailyCap?: number;
    now?: number;
  }): AgentRobotBinding {
    const now = input.now ?? Date.now();
    return this.db.transaction(() => {
      if (this.getRobot(input.robotId) === null) throw new Error("robot not found");
      const existing = this.bindingFor(input.agentId, input.robotId);
      if (existing !== null) throw new Error("this Agent is already bound to the robot");
      const bindingId = crypto.randomUUID();
      this.db.query(
        `INSERT INTO agent_robot_bindings(binding_id,agent_id,robot_id,enabled,confirm_mode,
           requester_hourly_quota,daily_cap,revision,created_at,updated_at)
         VALUES(?,?,?,1,?,?,?,1,?,?)`,
      ).run(bindingId, input.agentId, input.robotId, input.confirmMode ?? "intent",
        input.requesterHourlyQuota ?? 10, input.dailyCap ?? 100, now, now);
      this.#audit("agent_robot_binding.created", "agent_robot_binding", bindingId, {
        agentId: input.agentId, robotId: input.robotId, confirmMode: input.confirmMode ?? "intent",
      });
      return this.getBinding(bindingId)!;
    }).immediate();
  }

  getBinding(bindingId: string): AgentRobotBinding | null {
    const row = this.db.query("SELECT * FROM agent_robot_bindings WHERE binding_id=?").get(bindingId) as BindingRow | null;
    return row === null ? null : bindingFromRow(row);
  }

  bindingFor(agentId: string, robotId: string): AgentRobotBinding | null {
    const row = this.db.query("SELECT * FROM agent_robot_bindings WHERE agent_id=? AND robot_id=?")
      .get(agentId, robotId) as BindingRow | null;
    return row === null ? null : bindingFromRow(row);
  }

  listBindings(filter: { agentId?: string; robotId?: string } = {}): AgentRobotBinding[] {
    const rows = this.db.query(
      `SELECT * FROM agent_robot_bindings
       WHERE (?1 IS NULL OR agent_id=?1) AND (?2 IS NULL OR robot_id=?2)
       ORDER BY created_at,binding_id`,
    ).all(filter.agentId ?? null, filter.robotId ?? null) as BindingRow[];
    return rows.map(bindingFromRow);
  }

  updateBinding(bindingId: string, expectedRevision: number, patch: {
    enabled?: boolean;
    confirmMode?: "intent" | "always";
    requesterHourlyQuota?: number;
    dailyCap?: number;
  }, now = Date.now()): AgentRobotBinding {
    return this.db.transaction(() => {
      const current = this.getBinding(bindingId);
      if (current === null) throw new Error("robot binding not found");
      if (current.revision !== expectedRevision) throw new RobotRevisionConflictError("robot binding revision conflict");
      this.db.query(
        `UPDATE agent_robot_bindings SET enabled=?,confirm_mode=?,requester_hourly_quota=?,daily_cap=?,
           revision=revision+1,updated_at=? WHERE binding_id=? AND revision=?`,
      ).run(
        (patch.enabled ?? current.enabled) ? 1 : 0,
        patch.confirmMode ?? current.confirmMode,
        patch.requesterHourlyQuota ?? current.requesterHourlyQuota,
        patch.dailyCap ?? current.dailyCap,
        now, bindingId, expectedRevision,
      );
      this.#audit("agent_robot_binding.updated", "agent_robot_binding", bindingId, { revision: expectedRevision + 1, ...patch });
      return this.getBinding(bindingId)!;
    }).immediate();
  }

  unbind(bindingId: string, expectedRevision: number): AgentRobotBinding {
    return this.db.transaction(() => {
      const current = this.getBinding(bindingId);
      if (current === null) throw new Error("robot binding not found");
      if (current.revision !== expectedRevision) throw new RobotRevisionConflictError("robot binding revision conflict");
      this.db.query("DELETE FROM agent_robot_bindings WHERE binding_id=?").run(bindingId);
      this.#audit("agent_robot_binding.deleted", "agent_robot_binding", bindingId, { agentId: current.agentId, robotId: current.robotId });
      return current;
    }).immediate();
  }

  /** Enabled bindings whose robot is enabled — what an Agent may push to. */
  activeRobotsForAgent(agentId: string): Array<{ binding: AgentRobotBinding; robot: NotifyRobot }> {
    return this.listBindings({ agentId })
      .filter((binding) => binding.enabled)
      .flatMap((binding) => {
        const robot = this.getRobot(binding.robotId);
        return robot === null || !robot.enabled ? [] : [{ binding, robot }];
      });
  }

  // ── run grants ──────────────────────────────────────────────────────────
  /** Persisted before submit; the broker resolves tool calls by client_request_id. */
  recordGrant(grant: Omit<RobotPushGrant, "createdAt" | "origin" | "confirmAlways" | "destinationRobotId"> & {
    createdAt?: number;
    origin?: RobotPushGrant["origin"];
    confirmAlways?: boolean;
    destinationRobotId?: string | null;
  }): RobotPushGrant {
    const createdAt = grant.createdAt ?? Date.now();
    const requestText = grant.requestText.slice(0, 8_000);
    this.db.query(
      `INSERT INTO robot_push_grants(client_request_id,agent_id,agent_revision,source_kind,source_id,
         installation_id,sender_id,sender_display_name,request_text,owner_surface,created_at,
         origin,confirm_always,destination_robot_id)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(client_request_id) DO NOTHING`,
    ).run(grant.clientRequestId, grant.agentId, grant.agentRevision, grant.source, grant.sourceId,
      grant.installationId, grant.senderId, grant.senderDisplayName.slice(0, 500), requestText,
      grant.ownerSurface ? 1 : 0, createdAt, grant.origin ?? "channel", grant.confirmAlways === true ? 1 : 0,
      grant.destinationRobotId ?? null);
    const stored = this.getGrant(grant.clientRequestId)!;
    // A replayed submission may never loosen the recorded policy.
    if (stored.agentId !== grant.agentId || stored.installationId !== grant.installationId || stored.senderId !== grant.senderId ||
      stored.origin !== (grant.origin ?? "channel") || stored.confirmAlways !== (grant.confirmAlways === true) ||
      stored.destinationRobotId !== (grant.destinationRobotId ?? null)) {
      throw new Error("robot push grant conflicts with an existing run identity");
    }
    return stored;
  }

  /**
   * Grants hold the requester's raw message; keep them only while a run could
   * still call robot_push. A pruned grant fails closed (run_not_eligible).
   */
  pruneGrants(before: number): number {
    return this.db.query("DELETE FROM robot_push_grants WHERE created_at<?").run(before).changes;
  }

  getGrant(clientRequestId: string): RobotPushGrant | null {
    const row = this.db.query("SELECT * FROM robot_push_grants WHERE client_request_id=?").get(clientRequestId) as GrantRow | null;
    if (row === null) return null;
    return {
      clientRequestId: row.client_request_id,
      agentId: row.agent_id,
      agentRevision: Number(row.agent_revision),
      source: row.source_kind,
      sourceId: row.source_id,
      installationId: row.installation_id,
      senderId: row.sender_id,
      senderDisplayName: row.sender_display_name,
      requestText: row.request_text,
      ownerSurface: row.owner_surface === 1,
      createdAt: Number(row.created_at),
      origin: row.origin ?? "channel",
      confirmAlways: row.confirm_always === 1,
      destinationRobotId: row.destination_robot_id ?? null,
    };
  }

  #audit(action: string, entityType: string, entityId: string, detail: Record<string, unknown>): void {
    this.db.query(
      "INSERT INTO audit(audit_id,action,entity_type,entity_id,detail_json,created_at) VALUES(?,?,?,?,?,?)",
    ).run(crypto.randomUUID(), action, entityType, entityId, JSON.stringify(detail), Date.now());
  }
}

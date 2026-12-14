/**
 * Durable delivery through the authenticated desktop connection. The desktop owns the Qoder credential, while
 * VoxLoom owns call authority and state. All writes share the collaboration store's SQLite transaction.
 */
import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import type { RemoteAgentCalls, RemoteAttachment } from "./agent-calls.ts";
import { AGENT_CALL_LIMITS, AgentCallError, isTerminalCallState } from "./agent-call-protocol.ts";
import { AGENT_QUESTION_MAX, type AgentCallRecord, type PersonalCollaborationStore } from "./collaboration-store.ts";

export interface QcaBridgePrincipal { accountId: string; keyId: string }
export interface QcaBridgeTarget {
  ownerAccountId: string; agentId: string; region: "global" | "cn"; templateId: string; identityId: string; cardUrl: string;
  name?: string; description?: string;
}
export interface QcaOutboundOptions {
  /** Must be the same database handle used by store. */
  db: Database;
  store: PersonalCollaborationStore;
  /** Trusted host authorization for the exact source, target and message. A pending input is visible only to the host. */
  authorize(input: { call: AgentCallRecord; target: QcaBridgeTarget; operation: "start" | "reply"; message: string }): "allow" | "pending" | "deny";
  onChange?: (callId: string) => void;
  now?: () => number;
}
type DeliveryOperation = "start" | "reply" | "cancel";
type AvailableTarget = QcaBridgeTarget & { name: string; description: string; online: boolean };
export interface QcaPendingReview {
  callerAgentId: string;
  deliveryId: string; callId: string; target: QcaBridgeTarget; operation: "start" | "reply"; message: string; digest: string;
}
export interface QcaDelivery {
  callerAgentId?: string;
  deliveryId: string; leaseId: string; leaseExpiresAt: number; callId: string; target: QcaBridgeTarget; operation: DeliveryOperation;
  message: string | null; sessionId: string | null; lastEventId: string | null; questionEventId: string | null;
}
export interface QcaDeliveryReport {
  uploadId?: string;
  deliveryId: string; leaseId: string; eventId: string; sessionId?: string;
  state: "session_opened" | "running" | "input_required" | "completed" | "failed" | "cancelled" | "unknown";
  text?: string;
}
export class QcaOutboundError extends Error {
  constructor(readonly code: "invalid_input" | "not_found" | "conflict") { super(code); this.name = "QcaOutboundError"; }
}

const LEASE_MS = 45_000;
const ONLINE_MS = 60_000;
const CANCEL_MS = 120_000;
const MESSAGE_MAX_BYTES = 80 * 1024;
const TOKEN = /^[\w-]{1,200}$/u;
const TEMPLATE = /^tmpl_[\w-]{1,128}$/u;
const IDENTITY = /^idn_[\w-]{1,128}$/u;
const SESSION = /^sess_[\w-]{1,128}$/u;
const FORWARD_EVENT = /^evt_[\w-]{1,128}$/u;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS qca_outbound_targets (
  owner_account_id TEXT NOT NULL, agent_id TEXT NOT NULL, key_id TEXT NOT NULL,
  region TEXT NOT NULL, template_id TEXT NOT NULL, identity_id TEXT NOT NULL, card_url TEXT NOT NULL,
  name TEXT NOT NULL, description TEXT NOT NULL, last_seen_at INTEGER NOT NULL, revoked_at INTEGER,
  PRIMARY KEY (owner_account_id, agent_id), UNIQUE(owner_account_id, region, template_id, identity_id)
);
CREATE TABLE IF NOT EXISTS qca_outbound_calls (
  call_id TEXT PRIMARY KEY NOT NULL REFERENCES agent_calls(call_id) ON DELETE CASCADE,
  owner_account_id TEXT NOT NULL, agent_id TEXT NOT NULL, key_id TEXT NOT NULL,
  session_id TEXT, last_event_id TEXT, question_event_id TEXT,
  UNIQUE (owner_account_id, session_id)
);
CREATE TABLE IF NOT EXISTS qca_outbound_deliveries (
  delivery_id TEXT PRIMARY KEY NOT NULL, call_id TEXT NOT NULL REFERENCES qca_outbound_calls(call_id) ON DELETE CASCADE,
  operation TEXT NOT NULL, message TEXT, expires_at INTEGER NOT NULL,
  lease_id TEXT, lease_expires_at INTEGER, acknowledged INTEGER NOT NULL DEFAULT 0, approval_digest TEXT, finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS qca_outbound_unfinished ON qca_outbound_deliveries (call_id) WHERE finished_at IS NULL;
CREATE TABLE IF NOT EXISTS qca_outbound_receipts (
  call_id TEXT NOT NULL REFERENCES qca_outbound_calls(call_id) ON DELETE CASCADE, event_id TEXT NOT NULL,
  delivery_id TEXT NOT NULL REFERENCES qca_outbound_deliveries(delivery_id) ON DELETE CASCADE, digest TEXT NOT NULL,
  PRIMARY KEY (call_id, event_id)
);
`;
interface TargetRow {
  owner_account_id: string; agent_id: string; key_id: string; region: "global" | "cn"; template_id: string; identity_id: string;
  card_url: string; name: string; description: string; last_seen_at: number; revoked_at: number | null;
}
interface BridgeCall {
  call_id: string; owner_account_id: string; agent_id: string; key_id: string; session_id: string | null; last_event_id: string | null; question_event_id: string | null;
}
interface DeliveryRow {
  delivery_id: string; call_id: string; operation: DeliveryOperation; message: string | null; expires_at: number;
  lease_id: string | null; lease_expires_at: number | null; acknowledged: number; approval_digest: string | null; finished_at: number | null;
}
const publicTarget = (row: TargetRow): QcaBridgeTarget => ({ ownerAccountId: row.owner_account_id, agentId: row.agent_id, region: row.region,
  templateId: row.template_id, identityId: row.identity_id, cardUrl: row.card_url, name: row.name, description: row.description });
const token = (value: unknown): value is string => typeof value === "string" && TOKEN.test(value);
const validPrincipal = (principal: QcaBridgePrincipal): boolean => token(principal.accountId) && token(principal.keyId);
const publicText = (value: string | undefined, max: number): string =>
  typeof value === "string" ? Array.from(value.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().toWellFormed()).slice(0, max).join("") : "";
const sha256 = (fields: unknown[]): string => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
const boundedMessage = (message: string): boolean => typeof message === "string" && message.trim() !== "" && message.isWellFormed()
  && Buffer.byteLength(message, "utf8") <= MESSAGE_MAX_BYTES;

export class QcaOutboundAdapter implements RemoteAgentCalls {
  readonly #db: Database;
  readonly #store: PersonalCollaborationStore;
  readonly #authorize: QcaOutboundOptions["authorize"];
  readonly #onChange: QcaOutboundOptions["onChange"];
  readonly #now: () => number;

  constructor(options: QcaOutboundOptions) {
    this.#db = options.db;
    this.#store = options.store;
    this.#authorize = options.authorize;
    this.#onChange = options.onChange;
    this.#now = options.now ?? Date.now;
    this.#db.exec(SCHEMA);
  }

  /** The API must verify ownership of the target registration and the bridge credential before calling this. */
  register(principal: QcaBridgePrincipal, target: QcaBridgeTarget): void {
    const hostname = target.region === "cn" ? "api.qoder.com.cn" : "api.qoder.com";
    const expected = `https://${hostname}/api/v1/forward/templates/${target.templateId}/a2a/agent-card.json?identity_id=${target.identityId}`;
    if (!validPrincipal(principal) || principal.accountId !== target.ownerAccountId || !token(target.agentId)
      || (target.region !== "global" && target.region !== "cn") || !TEMPLATE.test(target.templateId)
      || !IDENTITY.test(target.identityId) || expected !== target.cardUrl) throw new QcaOutboundError("invalid_input");
    const name = publicText(target.name, 200) || target.agentId;
    const description = publicText(target.description, 1000);
    this.#db.transaction(() => {
      const found = this.#target(target.ownerAccountId, target.agentId);
      if (found !== null) {
        if (found.revoked_at !== null || found.card_url !== expected) throw new QcaOutboundError("conflict");
        // The desktop login rotates (token expiry, a startup refresh). The API authenticated this owner's current
        // credential, so the heartbeat re-keys the bridge; pinning the first hash stranded the target offline.
        this.#db.query("UPDATE qca_outbound_targets SET name=?,description=?,last_seen_at=?,key_id=? WHERE owner_account_id=? AND agent_id=?")
          .run(name, description, this.#now(), principal.keyId, target.ownerAccountId, target.agentId);
        return;
      }
      const duplicate = this.#db.query("SELECT 1 FROM qca_outbound_targets WHERE owner_account_id=? AND region=? AND template_id=? AND identity_id=?")
        .get(target.ownerAccountId, target.region, target.templateId, target.identityId);
      if (duplicate) throw new QcaOutboundError("conflict");
      this.#db.query(`INSERT INTO qca_outbound_targets (owner_account_id,agent_id,key_id,region,template_id,identity_id,card_url,name,description,last_seen_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(target.ownerAccountId, target.agentId, principal.keyId, target.region, target.templateId, target.identityId,
        expected, name, description, this.#now());
    }).immediate();
  }

  revoke(principal: QcaBridgePrincipal, ownerAccountId: string, agentId: string): void {
    const changed = this.#db.transaction(() => {
      const target = this.#target(ownerAccountId, agentId);
      if (target === null || target.owner_account_id !== principal.accountId || target.key_id !== principal.keyId) throw new QcaOutboundError("not_found");
      const now = this.#now();
      this.#db.query("UPDATE qca_outbound_targets SET revoked_at=COALESCE(revoked_at,?) WHERE owner_account_id=? AND agent_id=?")
        .run(now, ownerAccountId, agentId);
      const calls = this.#db.query<BridgeCall, [string, string]>("SELECT * FROM qca_outbound_calls WHERE owner_account_id=? AND agent_id=?")
        .all(ownerAccountId, agentId);
      for (const call of calls) this.#settle(call.call_id, now, "remote_bridge_revoked");
      return calls.map(call => call.call_id);
    }).immediate();
    this.#notify(changed);
  }

  matches(ownerAccountId: string, agentId: string): boolean { return this.#target(ownerAccountId, agentId) !== null; }

  online(ownerAccountId: string, agentId: string): boolean {
    const target = this.#target(ownerAccountId, agentId);
    return target !== null && target.revoked_at === null && target.last_seen_at + ONLINE_MS > this.#now();
  }

  availableTargets(accountId: string): AvailableTarget[] {
    if (!token(accountId)) return [];
    const now = this.#now();
    return this.#db.query<TargetRow, [string]>(`SELECT * FROM qca_outbound_targets WHERE owner_account_id=? AND revoked_at IS NULL
      ORDER BY last_seen_at DESC,agent_id LIMIT 100`).all(accountId).map(row => ({ ...publicTarget(row), name: row.name, description: row.description,
      online: row.last_seen_at + ONLINE_MS > now }));
  }

  /** This view is for the source account's interactive confirmation, never the bridge or model. */
  pendingReview(accountId: string): QcaPendingReview[] {
    if (!token(accountId)) return [];
    const rows = this.#db.query<DeliveryRow, [string, string]>(`SELECT d.* FROM qca_outbound_deliveries d
      JOIN qca_outbound_calls b USING(call_id) JOIN agent_calls a USING(call_id)
      WHERE b.owner_account_id=? AND a.user_id=? AND d.finished_at IS NULL AND d.lease_id IS NULL
        AND d.approval_digest IS NULL AND d.operation IN ('start','reply') ORDER BY d.rowid LIMIT 100`).all(accountId, accountId);
    return rows.flatMap(row => {
      const review = this.#review(accountId, row);
      return review ? [review] : [];
    });
  }

  approve(accountId: string, deliveryId: string, digest: string): void {
    this.#decide(accountId, deliveryId, digest, true);
  }

  deny(accountId: string, deliveryId: string, digest: string): void {
    this.#decide(accountId, deliveryId, digest, false);
  }

  owns(callId: string): boolean { return this.#bridgeCall(callId) !== null; }

  async start(input: Parameters<RemoteAgentCalls["start"]>[0]): Promise<void> {
    const changed = this.#db.transaction(() => {
      const { callId, target, message } = input;
      const call = this.#store.get(input.userId, callId);
      const binding = this.#target(target.ownerAccountId, target.agentId);
      const now = this.#now();
      if (call === null || call.childKind !== "a2a" || call.targetOwnerAccountId !== target.ownerAccountId ||
        call.targetAgentId !== target.agentId || call.remoteCardUrl !== target.cardUrl || call.state !== "submitted" || this.owns(callId)) return false;
      if (binding === null || binding.revoked_at !== null || binding.card_url !== target.cardUrl) {
        this.#store.transition(callId, "failed", { now, reason: "remote_bridge_unavailable" });
        return true;
      }
      const approval = this.#check(call, binding, "start", message, input.attachments);
      if (approval === "deny") {
        this.#store.transition(callId, "failed", { now, reason: "remote_egress_denied" });
        return true;
      }
      if (call.deadlineAt !== null && call.deadlineAt <= now) {
        this.#store.transition(callId, "failed", { now, reason: "remote_timeout" });
        return true;
      }
      this.#db.query("INSERT INTO qca_outbound_calls (call_id,owner_account_id,agent_id,key_id) VALUES (?,?,?,?)")
        .run(callId, target.ownerAccountId, target.agentId, binding.key_id);
      // The coordinator can cancel as soon as a durable delivery exists. These are local handles, not an A2A task/context.
      this.#store.bindRemote(callId, { taskId: callId, contextId: "qca-desktop" }, now);
      this.#queue(call, "start", message, now);
      return true;
    }).immediate();
    if (changed) this.#notify([input.callId]);
  }

  async sendInput(callId: string, message: string, attachments?: RemoteAttachment[]): Promise<void> {
    const settled = this.#db.transaction(() => {
      const call = this.#store.getById(callId);
      const delivery = this.#bridgeCall(callId);
      if (call === null || call.state !== "running" || delivery === null || delivery.session_id === null) throw new AgentCallError("agent_call_not_waiting");
      if (this.#db.query("SELECT 1 FROM qca_outbound_deliveries WHERE call_id=? AND finished_at IS NULL").get(callId)) {
        throw new AgentCallError("agent_call_not_waiting");
      }
      const now = this.#now();
      const target = this.#target(delivery.owner_account_id, delivery.agent_id);
      if (!this.#active(delivery, target) || this.#check(call, target, "reply", message, attachments) === "deny") {
        this.#settle(callId, now, "remote_egress_denied");
        return true;
      }
      if (call.deadlineAt !== null && call.deadlineAt <= now) {
        this.#settle(callId, now, "remote_timeout");
        return true;
      }
      this.#queue(call, "reply", message, now);
      return false;
    }).immediate();
    if (settled) this.#notify([callId]);
  }

  async cancel(callId: string): Promise<void> {
    const changed = this.#db.transaction(() => {
      const call = this.#store.getById(callId);
      const delivery = this.#bridgeCall(callId);
      if (call === null || delivery === null || isTerminalCallState(call.state)) return false;
      const now = this.#now();
      this.#finishCommands(callId, now);
      if (delivery.session_id !== null && this.#active(delivery, this.#target(delivery.owner_account_id, delivery.agent_id))) this.#queue(call, "cancel", null, now);
      this.#store.transition(callId, "cancelled", { now, reason: "caller_cancelled" });
      return true;
    }).immediate();
    if (changed) this.#notify([callId]);
  }

  /** Drop elapsed commands and fail calls at their original deadline. The host also calls this during startup reconciliation. */
  reconcile(): void {
    const changed = this.#db.transaction(() => {
      const now = this.#now();
      this.#db.query(`UPDATE qca_outbound_deliveries SET finished_at=?,message=NULL WHERE operation='cancel' AND expires_at<=? AND finished_at IS NULL`).run(now, now);
      const expired = this.#db.query<{ call_id: string }, [number]>(`SELECT a.call_id FROM agent_calls a JOIN qca_outbound_calls b USING(call_id)
        WHERE a.deadline_at>0 AND a.deadline_at<=? AND a.state NOT IN ('completed','failed','cancelled')`).all(now);
      for (const row of expired) this.#settle(row.call_id, now, "remote_timeout");
      return expired.map(row => row.call_id);
    }).immediate();
    this.#notify(changed);
  }

  /** An authenticated pull renews desktop presence and leases at most one command to that exact key. */
  claim(principal: QcaBridgePrincipal): QcaDelivery | null {
    if (!validPrincipal(principal)) return null;
    this.reconcile();
    const changed: string[] = [];
    const result = this.#db.transaction(() => {
      const now = this.#now();
      this.#db.query("UPDATE qca_outbound_targets SET last_seen_at=? WHERE owner_account_id=? AND key_id=? AND revoked_at IS NULL")
        .run(now, principal.accountId, principal.keyId);
      const rows = this.#db.query<DeliveryRow, [string, string, number]>(`SELECT d.* FROM qca_outbound_deliveries d
        JOIN qca_outbound_calls b USING(call_id) WHERE b.owner_account_id=? AND b.key_id=?
          AND d.finished_at IS NULL AND COALESCE(d.lease_expires_at,0)<=?
        ORDER BY d.operation='cancel' DESC, d.rowid`).all(principal.accountId, principal.keyId, now);
      for (const row of rows) {
        const call = this.#store.getById(row.call_id);
        const binding = this.#bridgeCall(row.call_id)!;
        const target = this.#target(binding.owner_account_id, binding.agent_id);
        if (call === null || !this.#active(binding, target)) continue;
        if (row.operation !== "cancel") {
          if (isTerminalCallState(call.state)) { this.#finishCommands(call.callId, now); continue; }
          const approval = this.#deliveryApproval(call, target, row);
          if (approval === "pending") continue;
          if (approval === "deny") { this.#settle(call.callId, now, "remote_egress_denied"); changed.push(call.callId); continue; }
        }
        const leaseId = randomUUID();
        const leaseExpiresAt = Math.min(row.expires_at || Infinity, now + LEASE_MS);
        this.#db.query("UPDATE qca_outbound_deliveries SET lease_id=?,lease_expires_at=? WHERE delivery_id=?")
          .run(leaseId, leaseExpiresAt, row.delivery_id);
        return { deliveryId: row.delivery_id, leaseId, leaseExpiresAt, callId: call.callId, callerAgentId: call.callerAgentId, target: publicTarget(target), operation: row.operation,
          message: row.acknowledged === 1 ? null : row.message, sessionId: binding.session_id, lastEventId: binding.last_event_id, questionEventId: binding.question_event_id };
      }
      return null;
    }).immediate();
    this.#notify(changed);
    return result;
  }

  /** Confirms a command still has authority immediately before a send and while waiting on Qoder. */
  renew(principal: QcaBridgePrincipal, deliveryId: string, leaseId: string): number {
    return this.#db.transaction(() => {
      const now = this.#now();
      const row = this.#delivery(deliveryId);
      if (row === null || row.lease_id !== leaseId || row.finished_at !== null || (row.lease_expires_at ?? 0) <= now) {
        throw new QcaOutboundError("not_found");
      }
      const binding = this.#bridgeCall(row.call_id)!;
      const target = this.#target(binding.owner_account_id, binding.agent_id);
      const call = this.#store.getById(row.call_id);
      if (!this.#active(binding, target) || binding.owner_account_id !== principal.accountId || binding.key_id !== principal.keyId
        || call === null || (row.operation !== "cancel" && (isTerminalCallState(call.state) || this.#deliveryApproval(call, target, row) !== "allow"))) {
        throw new QcaOutboundError("not_found");
      }
      const expiresAt = Math.min(row.expires_at || Infinity, now + LEASE_MS);
      this.#db.query("UPDATE qca_outbound_deliveries SET lease_expires_at=? WHERE delivery_id=?").run(expiresAt, deliveryId);
      this.#db.query("UPDATE qca_outbound_targets SET last_seen_at=? WHERE owner_account_id=? AND agent_id=?")
        .run(now, target.owner_account_id, target.agent_id);
      return expiresAt;
    }).immediate();
  }

  /** Commit the receipt and collaboration projection atomically. Exact duplicate events are successful replays. */
  report(principal: QcaBridgePrincipal, input: QcaDeliveryReport, publish?: (call: AgentCallRecord, uploadId: string) => string): void {
    this.#validateReport(input);
    const changed = this.#db.transaction(() => {
      const now = this.#now();
      const row = this.#delivery(input.deliveryId);
      if (row === null || row.lease_id !== input.leaseId) throw new QcaOutboundError("not_found");
      const binding = this.#bridgeCall(row.call_id)!;
      const target = this.#target(binding.owner_account_id, binding.agent_id);
      if (!this.#active(binding, target) || binding.owner_account_id !== principal.accountId || binding.key_id !== principal.keyId) {
        throw new QcaOutboundError("not_found");
      }
      const digest = sha256([input.sessionId ?? null, input.state, input.text ?? null, ...(input.uploadId ? [input.uploadId] : [])]);
      const existing = this.#db.query<{ delivery_id: string; digest: string }, [string, string]>(
        "SELECT delivery_id,digest FROM qca_outbound_receipts WHERE call_id=? AND event_id=?").get(row.call_id, input.eventId);
      if (existing !== null) {
        if (existing.delivery_id !== input.deliveryId || existing.digest !== digest) throw new QcaOutboundError("conflict");
        return null;
      }
      if (row.finished_at !== null || (row.lease_expires_at ?? 0) <= now) throw new QcaOutboundError("not_found");
      const call = this.#store.getById(row.call_id)!;
      if (row.operation === "cancel") {
        if (input.state !== "cancelled" || binding.session_id !== input.sessionId) throw new QcaOutboundError("conflict");
      } else {
        if (input.state === "session_opened" && (row.operation !== "start" || row.acknowledged === 1)) throw new QcaOutboundError("conflict");
        if (isTerminalCallState(call.state) || (call.deadlineAt !== null && call.deadlineAt <= now)
          || this.#deliveryApproval(call, target, row) !== "allow") throw new QcaOutboundError("not_found");
        const management = target.agent_id === `qca_workspace_${target.region}`;
        if (!management && input.state === "completed" && !input.sessionId) throw new QcaOutboundError("invalid_input");
        if (input.uploadId !== undefined) {
          if (!management || !publish || input.state !== "completed") throw new QcaOutboundError("invalid_input");
          const revisionId = publish(call, input.uploadId);
          this.#applyReport(call, binding, { ...input, text: JSON.stringify({ revision_id: revisionId, read: "agent_artifacts.read" }) }, now);
        } else this.#applyReport(call, binding, input, now);
      }
      if (input.state === "running" || input.state === "session_opened") {
        this.#db.query("UPDATE qca_outbound_deliveries SET acknowledged=?,lease_expires_at=? WHERE delivery_id=?")
          .run(input.state === "running" ? 1 : row.acknowledged, Math.min(row.expires_at || Infinity, now + LEASE_MS), row.delivery_id);
      } else {
        this.#db.query("UPDATE qca_outbound_deliveries SET finished_at=?,message=NULL WHERE delivery_id=?").run(now, row.delivery_id);
      }
      this.#db.query("INSERT INTO qca_outbound_receipts (call_id,event_id,delivery_id,digest) VALUES (?,?,?,?)")
        .run(row.call_id, input.eventId, input.deliveryId, digest);
      return row.call_id;
    }).immediate();
    if (changed !== null) this.#notify([changed]);
  }

  #delivery(deliveryId: string): DeliveryRow | null {
    return this.#db.query<DeliveryRow, [string]>("SELECT * FROM qca_outbound_deliveries WHERE delivery_id=?").get(deliveryId);
  }

  #decide(accountId: string, deliveryId: string, digest: string, approve: boolean): void {
    if (!token(accountId) || !token(deliveryId) || typeof digest !== "string" || !/^[0-9a-f]{64}$/u.test(digest)) {
      throw new QcaOutboundError("invalid_input");
    }
    const callId = this.#db.transaction(() => {
      const row = this.#delivery(deliveryId);
      const review = row === null ? null : this.#review(accountId, row);
      if (review === null) throw new QcaOutboundError("not_found");
      if (review.digest !== digest) throw new QcaOutboundError("conflict");
      if (approve) this.#db.query("UPDATE qca_outbound_deliveries SET approval_digest=? WHERE delivery_id=?").run(digest, deliveryId);
      else this.#settle(review.callId, this.#now(), "remote_egress_denied");
      return review.callId;
    }).immediate();
    if (!approve) this.#notify([callId]);
  }

  #review(accountId: string, row: DeliveryRow): QcaPendingReview | null {
    const { operation, message } = row;
    if (operation === "cancel" || message === null || row.finished_at !== null || row.lease_id !== null) return null;
    const binding = this.#bridgeCall(row.call_id)!;
    const call = this.#store.getById(row.call_id);
    if (call === null || accountId !== call.userId || accountId !== binding.owner_account_id || isTerminalCallState(call.state)
      || (call.deadlineAt !== null && call.deadlineAt <= this.#now())) return null;
    const target = this.#target(binding.owner_account_id, binding.agent_id);
    if (!this.#active(binding, target) || this.#check(call, target, operation, message) !== "pending") return null;
    return { deliveryId: row.delivery_id, callId: row.call_id, callerAgentId: call.callerAgentId, target: publicTarget(target), operation, message, digest: this.#digest(row, target) };
  }

  #digest(row: DeliveryRow, target: TargetRow): string {
    return sha256([row.delivery_id, row.call_id, target.owner_account_id, target.agent_id, target.key_id, target.card_url, row.operation, row.message]);
  }

  #deliveryApproval(call: AgentCallRecord, target: TargetRow, row: DeliveryRow): "allow" | "pending" | "deny" {
    if (row.operation === "cancel") return "deny";
    const decision = this.#check(call, target, row.operation, row.message ?? "");
    if (decision === "pending" && row.approval_digest === this.#digest(row, target)) return "allow";
    return decision;
  }

  #target(ownerAccountId: string, agentId: string): TargetRow | null {
    return this.#db.query<TargetRow, [string, string]>("SELECT * FROM qca_outbound_targets WHERE owner_account_id=? AND agent_id=?").get(ownerAccountId, agentId);
  }

  #bridgeCall(callId: string): BridgeCall | null {
    return this.#db.query<BridgeCall, [string]>("SELECT * FROM qca_outbound_calls WHERE call_id=?").get(callId);
  }

  #active(binding: BridgeCall, target: TargetRow | null): target is TargetRow {
    return target !== null && target.revoked_at === null && target.key_id === binding.key_id;
  }

  #check(call: AgentCallRecord, target: TargetRow, operation: "start" | "reply", message: string, attachments?: RemoteAttachment[]): "allow" | "pending" | "deny" {
    if (!boundedMessage(message) || (attachments?.length ?? 0) > 0 || call.remoteCardUrl !== target.card_url) return "deny";
    try {
      const decision = this.#authorize({ call, target: publicTarget(target), operation, message });
      return decision === "allow" || decision === "pending" ? decision : "deny";
    } catch { return "deny"; }
  }

  #queue(call: AgentCallRecord, operation: DeliveryOperation, message: string | null, now: number): void {
    this.#db.query(`INSERT INTO qca_outbound_deliveries (delivery_id,call_id,operation,message,expires_at) VALUES (?,?,?,?,?)`)
      .run(randomUUID(), call.callId, operation, message, operation === "cancel" ? now + CANCEL_MS : call.deadlineAt ?? 0);
  }

  #finishCommands(callId: string, now: number): void {
    this.#db.query("UPDATE qca_outbound_deliveries SET finished_at=?,message=NULL WHERE call_id=? AND finished_at IS NULL").run(now, callId);
  }

  #settle(callId: string, now: number, reason: string): void {
    this.#finishCommands(callId, now);
    const call = this.#store.getById(callId);
    if (call === null || isTerminalCallState(call.state)) return;
    const binding = this.#bridgeCall(callId);
    if (binding !== null && binding.session_id !== null && this.#active(binding, this.#target(binding.owner_account_id, binding.agent_id))) {
      this.#queue(call, "cancel", null, now);
    }
    this.#store.transition(callId, "failed", { now, reason });
  }

  #validateReport(input: QcaDeliveryReport): void {
    const { state, text, sessionId } = input;
    const needsSession = state === "session_opened" || state === "running" || state === "input_required";
    if (!token(input.deliveryId) || !token(input.leaseId) || !token(input.eventId)
      || !["session_opened", "running", "input_required", "completed", "failed", "cancelled", "unknown"].includes(state)
      || (sessionId !== undefined && (typeof sessionId !== "string" || !SESSION.test(sessionId))) || (needsSession && sessionId === undefined)
      || (state === "input_required" && (typeof text !== "string" || !text.trim()))
      || (text !== undefined && ((state !== "input_required" && state !== "completed") || typeof text !== "string" || !text.isWellFormed()
        || text.length > (state === "input_required" ? AGENT_QUESTION_MAX : AGENT_CALL_LIMITS.resultMaxChars)))) throw new QcaOutboundError("invalid_input");
  }

  #applyReport(call: AgentCallRecord, binding: BridgeCall, input: QcaDeliveryReport, now: number): void {
    if (binding.session_id !== null && input.sessionId !== binding.session_id) throw new QcaOutboundError("conflict");
    if (binding.session_id === null && input.sessionId !== undefined) {
      const duplicate = this.#db.query("SELECT 1 FROM qca_outbound_calls WHERE owner_account_id=? AND session_id=?")
        .get(binding.owner_account_id, input.sessionId);
      if (duplicate) throw new QcaOutboundError("conflict");
      this.#db.query("UPDATE qca_outbound_calls SET session_id=? WHERE call_id=?").run(input.sessionId, call.callId);
    }
    const { state, text } = input;
    if (state === "session_opened") return;
    if (FORWARD_EVENT.test(input.eventId)) {
      if (input.sessionId === undefined) throw new QcaOutboundError("invalid_input");
      this.#db.query("UPDATE qca_outbound_calls SET last_event_id=? WHERE call_id=?").run(input.eventId, call.callId);
    }
    if (state === "input_required") {
      this.#db.query("UPDATE qca_outbound_calls SET question_event_id=? WHERE call_id=?")
        .run(FORWARD_EVENT.test(input.eventId) ? input.eventId : null, call.callId);
    }
    this.#store.transition(call.callId, state, { now,
      ...(state === "input_required" && text !== undefined ? { question: text } : {}),
      ...(state === "completed" && text !== undefined ? { resultText: text } : {}),
      ...(state === "failed" ? { reason: "remote_failed" } : {}),
      ...(state === "unknown" ? { reason: "submission_unknown" } : {}),
    });
    if ((state === "input_required" || state === "completed") && text) {
      this.#store.appendMessage({ userId: call.userId, callId: call.callId, direction: "from_child",
        purpose: state === "input_required" ? "question" : "result", text, now, protocolMessageId: input.eventId });
    }
  }

  #notify(callIds: string[]): void {
    for (const callId of callIds) {
      try { this.#onChange?.(callId); } catch { /* Notification failure does not change the committed delivery. */ }
    }
  }
}

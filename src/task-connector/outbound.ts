import { operationMarker, type ConnectorOperationKind, type ConnectorWriteResult, type ExternalTaskSnapshot, type TaskConnector } from "../plugins/task-connector-contract.ts";
import type { TaskConnectorInstanceConfig } from "./config.ts";
import type { FeedbackPort } from "./ports.ts";
import type { OutboundKind, OutboundRecord, TaskConnectorStore } from "./store.ts";

/**
 * Sends outbound operations and reconciles the ones whose outcome is unknown.
 *
 * Rules (they differ from every existing outbox in this codebase on purpose):
 * - The intent (`sending`) is durable before the write.
 * - A write that definitely did not happen is retried with backoff.
 * - A write that may have happened is never resent blindly: the external
 *   system is read first. Present → done. Absent → resend. Cannot tell →
 *   the operation stays `unknown` and a person is told.
 * - Operations of one task go out in order; an unsettled one holds the rest.
 */

const RETRY_BASE_MS = 30_000;
const RETRY_CAP_MS = 60 * 60_000;

function maxAttempts(operation: Pick<OutboundRecord, "kind" | "target">): number {
  if (operation.kind === "progress") return 2;
  if (operation.target === "feedback") return 5;
  return 30;
}

function connectorKind(kind: OutboundKind): ConnectorOperationKind {
  return kind === "claim" ? "claim" : kind === "status" ? "status" : kind === "create" ? "create" : "comment";
}

export interface OutboundHooks {
  /** Throws when this process no longer holds the router lease. Called before every external call. */
  guard(): void;
  /** A claim whose outcome was unknown has been resolved by reading the external system. */
  onClaimResolved(instance: TaskConnectorInstanceConfig, connector: TaskConnector, operation: OutboundRecord, applied: boolean): Promise<void>;
  /** A create was applied (directly or found by reconciliation). */
  onCreateApplied(instance: TaskConnectorInstanceConfig, connector: TaskConnector, operation: OutboundRecord, externalId: string, snapshot: ExternalTaskSnapshot | null): Promise<void>;
  /** Reconciliation could not tell whether the write happened. */
  onInconclusive(instance: TaskConnectorInstanceConfig, operation: OutboundRecord): void;
  /** An operation was given up. */
  onAbandoned(instance: TaskConnectorInstanceConfig, operation: OutboundRecord): void;
}

export class OutboundDispatcher {
  constructor(
    private readonly store: TaskConnectorStore,
    private readonly feedback: FeedbackPort,
    private readonly now: () => number,
    private readonly hooks: OutboundHooks,
  ) {}

  /** Send everything that is due for one instance, in per-task order. */
  async dispatch(instance: TaskConnectorInstanceConfig, connector: TaskConnector | null): Promise<void> {
    const open = this.store.outboundByStatus(["pending", "sending", "unknown"], instance.id);
    const held = new Set<string>();
    for (const candidate of open) {
      const lane = `${candidate.taskId}\u0000${candidate.target}`;
      if (held.has(lane)) continue;
      // Re-read: an earlier send in this pass may have changed it.
      const operation = this.store.getOutbound(candidate.operationId);
      if (!operation || !["pending", "sending", "unknown"].includes(operation.status)) continue;
      // An internal notice whose delivery is uncertain is dropped rather than repeated.
      if (operation.status === "unknown" && operation.target === "feedback") { this.#abandon(instance, operation, "feedback_outcome_unknown"); continue; }
      if (operation.status !== "pending" || operation.nextAttemptAt > this.now() || (operation.target === "external" && connector === null)) {
        held.add(lane);
        continue;
      }
      const after = await this.send(instance, connector, operation);
      if (after === null || ["pending", "sending", "unknown"].includes(after.status)) held.add(lane);
    }
  }

  /** One send attempt. Returns the operation as it stands afterwards. */
  async send(instance: TaskConnectorInstanceConfig, connector: TaskConnector | null, operation: OutboundRecord): Promise<OutboundRecord | null> {
    this.hooks.guard();
    if (!this.store.beginSend(operation.operationId, this.now())) return this.store.getOutbound(operation.operationId);
    const attempts = operation.attempts + 1;
    if (operation.target === "feedback") {
      let outcome: "delivered" | "failed" | "unknown";
      try { outcome = await this.feedback.deliver({ instance, dedupeKey: operation.operationId, text: String(operation.payload.text ?? "") }); }
      catch { outcome = "unknown"; }
      if (outcome === "delivered") this.store.settleOutbound(operation.operationId, "confirmed", this.now());
      // An internal notice is not worth a duplicate: an uncertain delivery is dropped, with a record.
      else if (outcome === "unknown") this.#abandon(instance, operation, "feedback_outcome_unknown");
      else this.#retryOrAbandon(instance, operation, attempts, "feedback_failed");
      return this.store.getOutbound(operation.operationId);
    }
    if (connector === null) {
      // Nothing was written: the intent is withdrawn, not uncertain.
      this.store.settleOutbound(operation.operationId, "pending", this.now(), { lastError: "connector_unavailable", nextAttemptAt: this.now() + RETRY_BASE_MS });
      return this.store.getOutbound(operation.operationId);
    }
    let result: ConnectorWriteResult;
    try { result = await this.#write(connector, operation); }
    // Adapters must not throw for writes. If one does, the write may have happened.
    catch (error) { result = { outcome: "unknown", externalRef: null, detail: error instanceof Error ? error.message : "write_threw" }; }
    if (result.outcome === "applied") {
      this.store.settleOutbound(operation.operationId, "sent", this.now(), { externalRef: result.externalRef });
      if (operation.kind === "create" && result.externalRef !== null) await this.hooks.onCreateApplied(instance, connector, this.store.getOutbound(operation.operationId)!, result.externalRef, result.snapshot ?? null);
    } else if (result.outcome === "unknown") {
      this.store.settleOutbound(operation.operationId, "unknown", this.now(), { lastError: result.detail ?? "outcome_unknown" });
    } else {
      this.#retryOrAbandon(instance, operation, attempts, result.detail ?? result.outcome);
    }
    return this.store.getOutbound(operation.operationId);
  }

  async #write(connector: TaskConnector, operation: OutboundRecord): Promise<ConnectorWriteResult> {
    const payload = operation.payload;
    const marker = operationMarker(operation.operationId);
    const externalId = typeof payload.externalId === "string" ? payload.externalId : "";
    if (operation.kind === "status") return connector.setStatus({ externalId, targetRawStatus: String(payload.targetRawStatus), operationId: operation.operationId });
    if (operation.kind === "create") {
      return connector.createTask({ title: String(payload.title), body: String(payload.body), initialRawStatus: typeof payload.initialRawStatus === "string" ? payload.initialRawStatus : null, operationId: operation.operationId, marker });
    }
    if (operation.kind === "claim") throw new Error("claims are written by the router, not the dispatcher");
    let updateRef: string | null = null;
    if (operation.kind === "progress" && connector.capabilities().commentEdit.support === "supported") {
      // Keep one progress comment per task up to date instead of appending.
      updateRef = this.store.outboundOf(operation.taskId).filter(item => item.kind === "progress" && item.externalRef !== null && ["sent", "confirmed"].includes(item.status)).at(-1)?.externalRef ?? null;
    }
    return connector.comment({ externalId, body: String(payload.body), operationId: operation.operationId, marker, updateRef });
  }

  #retryOrAbandon(instance: TaskConnectorInstanceConfig, operation: OutboundRecord, attempts: number, error: string): void {
    if (attempts >= maxAttempts(operation)) { this.#abandon(instance, operation, error); return; }
    const delay = Math.min(RETRY_BASE_MS * 2 ** (attempts - 1), RETRY_CAP_MS);
    this.store.settleOutbound(operation.operationId, "pending", this.now(), { lastError: error, nextAttemptAt: this.now() + delay });
  }

  #abandon(instance: TaskConnectorInstanceConfig, operation: OutboundRecord, error: string): void {
    this.store.settleOutbound(operation.operationId, "abandoned", this.now(), { lastError: error });
    this.hooks.onAbandoned(instance, this.store.getOutbound(operation.operationId)!);
  }

  /** Read the external system to settle every operation whose outcome is unknown. */
  async reconcile(instance: TaskConnectorInstanceConfig, connector: TaskConnector): Promise<void> {
    for (const operation of this.store.outboundByStatus(["unknown"], instance.id)) {
      if (operation.target !== "external") { this.#abandon(instance, operation, "feedback_outcome_unknown"); continue; }
      this.hooks.guard();
      const payload = operation.payload;
      let found: { state: "present" | "absent" | "unknown"; externalRef: string | null };
      try {
        found = await connector.findOperation({
          kind: connectorKind(operation.kind),
          externalId: typeof payload.externalId === "string" ? payload.externalId : null,
          operationId: operation.operationId,
          marker: operationMarker(operation.operationId),
          targetRawStatus: typeof payload.targetRawStatus === "string" ? payload.targetRawStatus : null,
        });
      } catch { found = { state: "unknown", externalRef: null }; }
      if (found.state === "present") {
        this.store.settleOutbound(operation.operationId, "confirmed", this.now(), { externalRef: found.externalRef });
        const settled = this.store.getOutbound(operation.operationId)!;
        if (operation.kind === "claim") await this.hooks.onClaimResolved(instance, connector, settled, true);
        if (operation.kind === "create" && found.externalRef !== null) await this.hooks.onCreateApplied(instance, connector, settled, found.externalRef, null);
      } else if (found.state === "absent") {
        if (operation.kind === "claim") {
          // The task may have moved on meanwhile; a fresh decision is made on the next sweep.
          this.store.settleOutbound(operation.operationId, "abandoned", this.now(), { lastError: "claim_not_found_after_unknown_outcome" });
          await this.hooks.onClaimResolved(instance, connector, this.store.getOutbound(operation.operationId)!, false);
        } else {
          // Proven not written: safe to send again.
          this.store.settleOutbound(operation.operationId, "pending", this.now(), { lastError: "not_found_after_unknown_outcome", nextAttemptAt: this.now() });
        }
      } else if (operation.kind === "progress") {
        this.#abandon(instance, operation, "progress_outcome_unverifiable");
      } else {
        this.hooks.onInconclusive(instance, operation);
      }
    }
  }
}

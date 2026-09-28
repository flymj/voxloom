import type { Database } from "bun:sqlite";

import { canonicalDigest } from "../coding/canonical-digest.ts";
import type { DomainEventEnvelope, EventProjector } from "../events/domain-event.ts";
import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import {
  parseUnifiedIntakeDecision,
  type EffectiveIntakeHandling,
  type IntakeFailureClass,
  type UnifiedIntakeDecision,
} from "./intake-model.ts";

export const INTAKE_EVENT_TYPES = new Set([
  "IntakeDecisionRecorded",
  "IntakeDecisionDeferred",
  "IntakeDecisionFailed",
  "IntakeDecisionReplayed",
] as const);

export interface IntakeDecisionRecordedV1 {
  inboxId: string;
  decision: UnifiedIntakeDecision;
  decisionDigest: string;
  effectiveHandling: EffectiveIntakeHandling;
  modelId: string;
  latencyMs: number;
  recordedAt: number;
  /**
   * L8: forget epoch of the intake input, frozen at assembly (never re-read
   * at recording time). Absent in pre-M2 events, which predate any forget.
   */
  sourceForgetEpoch?: number | null;
}

export interface IntakeDecisionFailedV1 {
  inboxId: string;
  failureClass: IntakeFailureClass;
  modelId: string;
  latencyMs: number;
  recordedAt: number;
}

export interface IntakeDecisionDeferredV1 {
  inboxId: string;
  failureClass: "timeout" | "runtime_failed";
  inboxAttemptNumber: number;
  modelId: string;
  latencyMs: number;
  recordedAt: number;
}

export interface IntakeDecisionReplayedV1 {
  inboxId: string;
  decisionDigest: string;
  inboxAttemptNumber: number;
  recordedAt: number;
}

export type IntakeDecisionRecord =
  | {
      state: "recorded";
      inboxId: string;
      decision: UnifiedIntakeDecision;
      decisionDigest: string;
      effectiveHandling: EffectiveIntakeHandling;
      modelId: string;
      latencyMs: number;
      replayCount: number;
      recordedAt: number;
      sourceForgetEpoch: number | null;
    }
  | {
      state: "failed";
      inboxId: string;
      failureClass: IntakeFailureClass;
      modelId: string;
      latencyMs: number;
      replayCount: number;
      recordedAt: number;
    };

const HANDLINGS = new Set<EffectiveIntakeHandling>([
  "sync_answer",
  "async_coding",
  "foreground_coding",
  "clarification",
]);
const FAILURE_CLASSES = new Set<IntakeFailureClass>([
  "timeout",
  "runtime_failed",
  "invalid_contract",
  "low_confidence",
]);

function requiredText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} is required`);
  }
  return value.trim();
}

function nonnegativeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a nonnegative integer`);
  }
  return value;
}

function positiveInteger(value: unknown, label: string): number {
  const parsed = nonnegativeInteger(value, label);
  if (parsed === 0) throw new Error(`${label} must be a positive integer`);
  return parsed;
}

function objectPayload(event: DomainEventEnvelope): Record<string, unknown> {
  if (typeof event.payload !== "object" || event.payload === null) {
    throw new Error(`intake event ${event.eventType} payload is invalid`);
  }
  return event.payload as Record<string, unknown>;
}

function recordedPayload(event: DomainEventEnvelope): IntakeDecisionRecordedV1 {
  const payload = objectPayload(event);
  const decision = parseUnifiedIntakeDecision(payload["decision"]);
  const decisionDigest = requiredText(payload["decisionDigest"], "intake decision digest");
  if (canonicalDigest(decision) !== decisionDigest) {
    throw new Error("intake decision digest is invalid");
  }
  const effectiveHandling = requiredText(
    payload["effectiveHandling"],
    "effective intake handling",
  ) as EffectiveIntakeHandling;
  if (!HANDLINGS.has(effectiveHandling)) {
    throw new Error("effective intake handling is invalid");
  }
  return {
    inboxId: requiredText(payload["inboxId"], "intake inbox id"),
    decision,
    decisionDigest,
    effectiveHandling,
    modelId: requiredText(payload["modelId"], "intake model id"),
    latencyMs: nonnegativeInteger(payload["latencyMs"], "intake latency"),
    recordedAt: nonnegativeInteger(payload["recordedAt"], "intake recorded time"),
    sourceForgetEpoch: !("sourceForgetEpoch" in payload)
      ? 0
      : payload["sourceForgetEpoch"] === null
      ? null
      : nonnegativeInteger(payload["sourceForgetEpoch"], "intake source forget epoch"),
  };
}

function failedPayload(event: DomainEventEnvelope): IntakeDecisionFailedV1 {
  const payload = objectPayload(event);
  const failureClass = requiredText(
    payload["failureClass"],
    "intake failure class",
  ) as IntakeFailureClass;
  if (!FAILURE_CLASSES.has(failureClass)) {
    throw new Error("intake failure class is invalid");
  }
  return {
    inboxId: requiredText(payload["inboxId"], "intake inbox id"),
    failureClass,
    modelId: requiredText(payload["modelId"], "intake model id"),
    latencyMs: nonnegativeInteger(payload["latencyMs"], "intake latency"),
    recordedAt: nonnegativeInteger(payload["recordedAt"], "intake recorded time"),
  };
}

function deferredPayload(event: DomainEventEnvelope): IntakeDecisionDeferredV1 {
  const payload = objectPayload(event);
  const failureClass = requiredText(
    payload["failureClass"],
    "intake deferred failure class",
  );
  if (failureClass !== "timeout" && failureClass !== "runtime_failed") {
    throw new Error("intake deferred failure class is invalid");
  }
  return {
    inboxId: requiredText(payload["inboxId"], "intake inbox id"),
    failureClass,
    inboxAttemptNumber: positiveInteger(
      payload["inboxAttemptNumber"],
      "inbox attempt number",
    ),
    modelId: requiredText(payload["modelId"], "intake model id"),
    latencyMs: nonnegativeInteger(payload["latencyMs"], "intake latency"),
    recordedAt: nonnegativeInteger(payload["recordedAt"], "intake recorded time"),
  };
}

function replayedPayload(event: DomainEventEnvelope): IntakeDecisionReplayedV1 {
  const payload = objectPayload(event);
  return {
    inboxId: requiredText(payload["inboxId"], "intake inbox id"),
    decisionDigest: requiredText(payload["decisionDigest"], "intake decision digest"),
    inboxAttemptNumber: positiveInteger(
      payload["inboxAttemptNumber"],
      "inbox attempt number",
    ),
    recordedAt: nonnegativeInteger(payload["recordedAt"], "intake recorded time"),
  };
}

export function ensureIntakeProjectionSchema(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS intake_decisions(
      inbox_id TEXT PRIMARY KEY,
      state TEXT NOT NULL CHECK(state IN ('recorded','failed')),
      decision_json TEXT,
      decision_digest TEXT NOT NULL,
      effective_handling TEXT,
      failure_class TEXT,
      model_id TEXT NOT NULL,
      latency_ms INTEGER NOT NULL CHECK(latency_ms >= 0),
      replay_count INTEGER NOT NULL DEFAULT 0 CHECK(replay_count >= 0),
      recorded_at INTEGER NOT NULL,
      last_replayed_at INTEGER,
      source_forget_epoch INTEGER DEFAULT 0
    );
  `);
  const columns = database.query("PRAGMA table_info(intake_decisions)").all() as { name: string }[];
  if (!columns.some((column) => column.name === "source_forget_epoch")) {
    // Decisions recorded before M2 predate any forget: their input epoch is 0.
    database.exec("ALTER TABLE intake_decisions ADD COLUMN source_forget_epoch INTEGER DEFAULT 0");
  }
}

function resetIntakeProjection(database: Database): void {
  ensureIntakeProjectionSchema(database);
  database.query("DELETE FROM intake_decisions").run();
}

function projectionRows(database: Database): unknown[] {
  ensureIntakeProjectionSchema(database);
  return database.query("SELECT * FROM intake_decisions ORDER BY inbox_id").all();
}

export const intakeEventProjector: EventProjector = {
  name: "intake-live-v1",
  version: 1,
  reset: resetIntakeProjection,
  apply(database, event) {
    if (event.aggregateType !== "intake") return;
    if (event.eventSchemaVersion !== 1) {
      throw new Error("unsupported intake event schema version");
    }
    if (!INTAKE_EVENT_TYPES.has(event.eventType as never)) {
      throw new Error(`unsupported intake event type ${event.eventType}`);
    }
    ensureIntakeProjectionSchema(database);
    if (event.eventType === "IntakeDecisionRecorded") {
      const payload = recordedPayload(event);
      database.query(
        `INSERT INTO intake_decisions(
           inbox_id,state,decision_json,decision_digest,effective_handling,
           failure_class,model_id,latency_ms,replay_count,recorded_at,last_replayed_at,source_forget_epoch
         ) VALUES(?,'recorded',?,?,?,?,?,?,0,?,NULL,?)`,
      ).run(
        payload.inboxId,
        JSON.stringify(payload.decision),
        payload.decisionDigest,
        payload.effectiveHandling,
        null,
        payload.modelId,
        payload.latencyMs,
        payload.recordedAt,
        payload.sourceForgetEpoch ?? null,
      );
      return;
    }
    if (event.eventType === "IntakeDecisionFailed") {
      const payload = failedPayload(event);
      database.query(
        `INSERT INTO intake_decisions(
           inbox_id,state,decision_json,decision_digest,effective_handling,
           failure_class,model_id,latency_ms,replay_count,recorded_at,last_replayed_at
         ) VALUES(?,'failed',NULL,?,NULL,?,?,?,0,?,NULL)`,
      ).run(
        payload.inboxId,
        canonicalDigest({ failureClass: payload.failureClass }),
        payload.failureClass,
        payload.modelId,
        payload.latencyMs,
        payload.recordedAt,
      );
      return;
    }
    if (event.eventType === "IntakeDecisionDeferred") {
      deferredPayload(event);
      return;
    }
    const payload = replayedPayload(event);
    const updated = database.query(
      `UPDATE intake_decisions SET replay_count=replay_count+1,last_replayed_at=?
       WHERE inbox_id=? AND decision_digest=?`,
    ).run(payload.recordedAt, payload.inboxId, payload.decisionDigest);
    if (Number(updated.changes) !== 1) {
      throw new Error("intake replay does not match a terminal decision");
    }
  },
  digest(database) {
    return canonicalDigest(projectionRows(database));
  },
};

function foldRecord(events: readonly DomainEventEnvelope[]): IntakeDecisionRecord | null {
  const terminal = events.find((event) =>
    event.eventType === "IntakeDecisionRecorded" ||
    event.eventType === "IntakeDecisionFailed"
  );
  if (terminal === undefined) return null;
  const replayCount = events.filter((event) =>
    event.eventType === "IntakeDecisionReplayed"
  ).length;
  if (terminal.eventType === "IntakeDecisionRecorded") {
    const payload = recordedPayload(terminal);
    return { state: "recorded", ...payload, sourceForgetEpoch: payload.sourceForgetEpoch ?? null, replayCount };
  }
  return { state: "failed", ...failedPayload(terminal), replayCount };
}

export interface RecordIntakeSuccessInput {
  inboxId: string;
  correlationId: string;
  agentId: string;
  decision: UnifiedIntakeDecision;
  effectiveHandling: EffectiveIntakeHandling;
  modelId: string;
  latencyMs: number;
  /** L8: required; the frozen input epoch (null only when undeterminable). */
  sourceForgetEpoch: number | null;
}

export interface RecordIntakeFailureInput {
  inboxId: string;
  correlationId: string;
  agentId: string;
  failureClass: IntakeFailureClass;
  modelId: string;
  latencyMs: number;
}

export interface RecordIntakeDeferredInput {
  inboxId: string;
  correlationId: string;
  agentId: string;
  failureClass: "timeout" | "runtime_failed";
  inboxAttemptNumber: number;
  modelId: string;
  latencyMs: number;
}

export interface RecordIntakeReplayInput {
  inboxId: string;
  correlationId: string;
  agentId: string;
  inboxAttemptNumber: number;
}

export class IntakeDecisionCommandService {
  readonly #now: () => number;

  constructor(
    private readonly workspace: WorkspaceStore,
    options: { now?: () => number } = {},
  ) {
    this.#now = options.now ?? Date.now;
  }

  resolveRecorded(inboxId: string): IntakeDecisionRecord | null {
    const normalizedInboxId = requiredText(inboxId, "intake inbox id");
    this.workspace.projectionRunner().catchUp(intakeEventProjector);
    return foldRecord(this.workspace.domainEvents().readAggregate(
      "intake",
      `intake:${normalizedInboxId}`,
    ));
  }

  recordSuccess(input: RecordIntakeSuccessInput): {
    replayed: boolean;
    record: IntakeDecisionRecord;
  } {
    const existing = this.resolveRecorded(input.inboxId);
    const decision = parseUnifiedIntakeDecision(input.decision);
    const decisionDigest = canonicalDigest(decision);
    if (existing !== null) {
      if (
        existing.state !== "recorded" ||
        existing.decisionDigest !== decisionDigest ||
        existing.effectiveHandling !== input.effectiveHandling
      ) throw new Error("domain command idempotency collision");
      return { replayed: true, record: existing };
    }
    const recordedAt = nonnegativeInteger(this.#now(), "intake recorded time");
    const payload: IntakeDecisionRecordedV1 = {
      inboxId: requiredText(input.inboxId, "intake inbox id"),
      decision,
      decisionDigest,
      effectiveHandling: input.effectiveHandling,
      modelId: requiredText(input.modelId, "intake model id"),
      latencyMs: nonnegativeInteger(input.latencyMs, "intake latency"),
      recordedAt,
      sourceForgetEpoch: input.sourceForgetEpoch,
    };
    if (!HANDLINGS.has(payload.effectiveHandling)) {
      throw new Error("effective intake handling is invalid");
    }
    return this.#appendTerminal(input, "IntakeDecisionRecorded", payload);
  }

  recordFailure(input: RecordIntakeFailureInput): {
    replayed: boolean;
    record: IntakeDecisionRecord;
  } {
    const existing = this.resolveRecorded(input.inboxId);
    if (existing !== null) {
      if (existing.state !== "failed" || existing.failureClass !== input.failureClass) {
        throw new Error("domain command idempotency collision");
      }
      return { replayed: true, record: existing };
    }
    if (!FAILURE_CLASSES.has(input.failureClass)) {
      throw new Error("intake failure class is invalid");
    }
    const payload: IntakeDecisionFailedV1 = {
      inboxId: requiredText(input.inboxId, "intake inbox id"),
      failureClass: input.failureClass,
      modelId: requiredText(input.modelId, "intake model id"),
      latencyMs: nonnegativeInteger(input.latencyMs, "intake latency"),
      recordedAt: nonnegativeInteger(this.#now(), "intake recorded time"),
    };
    return this.#appendTerminal(input, "IntakeDecisionFailed", payload);
  }

  recordDeferred(input: RecordIntakeDeferredInput): { replayed: boolean } {
    const attempt = positiveInteger(input.inboxAttemptNumber, "inbox attempt number");
    const commandId = `intake-deferred:${input.inboxId}:${attempt}`;
    const existingCommand = this.workspace.domainEvents().readCommand(commandId);
    if (existingCommand.length > 0) {
      const existing = existingCommand.find((event) =>
        event.eventType === "IntakeDecisionDeferred"
      );
      if (existing === undefined) throw new Error("domain command idempotency collision");
      const payload = deferredPayload(existing);
      if (
        payload.inboxId !== requiredText(input.inboxId, "intake inbox id") ||
        payload.failureClass !== input.failureClass ||
        payload.inboxAttemptNumber !== attempt ||
        payload.modelId !== requiredText(input.modelId, "intake model id") ||
        payload.latencyMs !== nonnegativeInteger(input.latencyMs, "intake latency")
      ) throw new Error("domain command idempotency collision");
      return { replayed: true };
    }
    if (this.resolveRecorded(input.inboxId) !== null) {
      throw new Error("intake deferral cannot follow a terminal decision");
    }
    const aggregateId = `intake:${requiredText(input.inboxId, "intake inbox id")}`;
    const aggregate = this.workspace.domainEvents().readAggregate("intake", aggregateId);
    const payload: IntakeDecisionDeferredV1 = {
      inboxId: input.inboxId,
      failureClass: input.failureClass,
      inboxAttemptNumber: attempt,
      modelId: requiredText(input.modelId, "intake model id"),
      latencyMs: nonnegativeInteger(input.latencyMs, "intake latency"),
      recordedAt: nonnegativeInteger(this.#now(), "intake recorded time"),
    };
    const result = this.workspace.domainEvents().appendCommand({
      commandId,
      correlationId: requiredText(input.correlationId, "intake correlation id"),
      appends: [{
        aggregateType: "intake",
        aggregateId,
        expectedSequence: aggregate.length,
        events: [{
          eventId: `${aggregateId}:deferred:${attempt}`,
          eventType: "IntakeDecisionDeferred",
          eventSchemaVersion: 1,
          occurredAt: payload.recordedAt,
          actor: { kind: "agent", id: requiredText(input.agentId, "intake agent id") },
          causationEventId: aggregate.at(-1)?.eventId ?? null,
          payload,
        }],
      }],
      result: { inboxId: payload.inboxId, inboxAttemptNumber: attempt },
    }, (events) => this.workspace.projectionRunner().applyInline(
      intakeEventProjector,
      events,
    ));
    return { replayed: result.replayed };
  }

  recordReplay(input: RecordIntakeReplayInput): {
    replayed: boolean;
    record: IntakeDecisionRecord;
  } {
    const attempt = positiveInteger(input.inboxAttemptNumber, "inbox attempt number");
    const commandId = `intake-replay:${input.inboxId}:${attempt}`;
    if (this.workspace.domainEvents().readCommand(commandId).length > 0) {
      const record = this.resolveRecorded(input.inboxId);
      if (record === null) throw new Error("intake replay lost its terminal decision");
      return { replayed: true, record };
    }
    const current = this.resolveRecorded(input.inboxId);
    if (current === null) throw new Error("intake replay requires a terminal decision");
    const aggregateId = `intake:${input.inboxId}`;
    const aggregate = this.workspace.domainEvents().readAggregate("intake", aggregateId);
    const decisionDigest = current.state === "recorded"
      ? current.decisionDigest
      : canonicalDigest({ failureClass: current.failureClass });
    const payload: IntakeDecisionReplayedV1 = {
      inboxId: requiredText(input.inboxId, "intake inbox id"),
      decisionDigest,
      inboxAttemptNumber: attempt,
      recordedAt: nonnegativeInteger(this.#now(), "intake recorded time"),
    };
    const result = this.workspace.domainEvents().appendCommand({
      commandId,
      correlationId: requiredText(input.correlationId, "intake correlation id"),
      appends: [{
        aggregateType: "intake",
        aggregateId,
        expectedSequence: aggregate.length,
        events: [{
          eventId: `${aggregateId}:replay:${attempt}`,
          eventType: "IntakeDecisionReplayed",
          eventSchemaVersion: 1,
          occurredAt: payload.recordedAt,
          actor: { kind: "agent", id: requiredText(input.agentId, "intake agent id") },
          causationEventId: aggregate.at(-1)?.eventId ?? null,
          payload,
        }],
      }],
      result: { inboxId: payload.inboxId, inboxAttemptNumber: attempt },
    }, (events) => this.workspace.projectionRunner().applyInline(
      intakeEventProjector,
      events,
    ));
    const record = this.resolveRecorded(input.inboxId);
    if (record === null) throw new Error("intake replay lost its terminal decision");
    return { replayed: result.replayed, record };
  }

  #appendTerminal(
    input: { inboxId: string; correlationId: string; agentId: string },
    eventType: "IntakeDecisionRecorded" | "IntakeDecisionFailed",
    payload: IntakeDecisionRecordedV1 | IntakeDecisionFailedV1,
  ): { replayed: boolean; record: IntakeDecisionRecord } {
    const aggregateId = `intake:${payload.inboxId}`;
    const aggregate = this.workspace.domainEvents().readAggregate("intake", aggregateId);
    const result = this.workspace.domainEvents().appendCommand({
      commandId: `intake-decision:${payload.inboxId}`,
      correlationId: requiredText(input.correlationId, "intake correlation id"),
      appends: [{
        aggregateType: "intake",
        aggregateId,
        expectedSequence: aggregate.length,
        events: [{
          eventId: `${aggregateId}:terminal`,
          eventType,
          eventSchemaVersion: 1,
          occurredAt: payload.recordedAt,
          actor: { kind: "agent", id: requiredText(input.agentId, "intake agent id") },
          causationEventId: aggregate.at(-1)?.eventId ?? null,
          payload,
        }],
      }],
      result: { inboxId: payload.inboxId, eventType },
    }, (events) => this.workspace.projectionRunner().applyInline(
      intakeEventProjector,
      events,
    ));
    const record = this.resolveRecorded(payload.inboxId);
    if (record === null) throw new Error("intake terminal event was not recorded");
    return { replayed: result.replayed, record };
  }
}

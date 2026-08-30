import type { DomainEventEnvelope } from "../events/domain-event.ts";
import type {
  IntakeDecisionDeferredV1,
  IntakeDecisionFailedV1,
  IntakeDecisionRecordedV1,
} from "./intake-events.ts";

export interface IntakeRoutingTelemetry {
  schemaVersion: "voxloom.intake-routing-telemetry.v1";
  recordedCount: number;
  syncAnswerCount: number;
  asyncCodingCount: number;
  foregroundCodingCount: number;
  clarificationCount: number;
  deferredCount: number;
  failedCount: number;
  replayCount: number;
  latencyMs: { count: number; maximum: number };
}

export function rebuildIntakeTelemetry(
  events: readonly DomainEventEnvelope[],
): IntakeRoutingTelemetry {
  const result: IntakeRoutingTelemetry = {
    schemaVersion: "voxloom.intake-routing-telemetry.v1",
    recordedCount: 0,
    syncAnswerCount: 0,
    asyncCodingCount: 0,
    foregroundCodingCount: 0,
    clarificationCount: 0,
    deferredCount: 0,
    failedCount: 0,
    replayCount: 0,
    latencyMs: { count: 0, maximum: 0 },
  };
  for (const event of events) {
    if (event.aggregateType !== "intake" || event.eventSchemaVersion !== 1) continue;
    if (event.eventType === "IntakeDecisionReplayed") {
      result.replayCount += 1;
      continue;
    }
    if (event.eventType === "IntakeDecisionRecorded") {
      const payload = event.payload as IntakeDecisionRecordedV1;
      result.recordedCount += 1;
      result.latencyMs.count += 1;
      result.latencyMs.maximum = Math.max(result.latencyMs.maximum, payload.latencyMs);
      if (payload.effectiveHandling === "sync_answer") result.syncAnswerCount += 1;
      else if (payload.effectiveHandling === "async_coding") result.asyncCodingCount += 1;
      else if (payload.effectiveHandling === "foreground_coding") {
        result.foregroundCodingCount += 1;
      } else if (payload.effectiveHandling === "clarification") {
        result.clarificationCount += 1;
      }
      continue;
    }
    if (event.eventType === "IntakeDecisionDeferred") {
      const payload = event.payload as IntakeDecisionDeferredV1;
      result.deferredCount += 1;
      result.latencyMs.count += 1;
      result.latencyMs.maximum = Math.max(result.latencyMs.maximum, payload.latencyMs);
      continue;
    }
    if (event.eventType === "IntakeDecisionFailed") {
      const payload = event.payload as IntakeDecisionFailedV1;
      result.recordedCount += 1;
      result.failedCount += 1;
      result.latencyMs.count += 1;
      result.latencyMs.maximum = Math.max(result.latencyMs.maximum, payload.latencyMs);
    }
  }
  return result;
}

import { expect, test } from "bun:test";

import type { DomainEventEnvelope } from "../src/events/domain-event.ts";
import { CodingTelemetryProjection } from "../src/coding/coding-telemetry.ts";

function event(
  globalPosition: number,
  eventType: string,
  payload: Record<string, unknown>,
  occurredAt: number,
): DomainEventEnvelope {
  return {
    eventId: `event-${globalPosition}`,
    globalPosition,
    aggregateType: eventType.includes("Delivery") ? "coding_delivery" : "coding_attempt",
    aggregateId: `aggregate-${globalPosition}`,
    aggregateSequence: 1,
    eventType,
    eventSchemaVersion: 1,
    occurredAt,
    recordedAt: occurredAt + 2,
    commandId: `command-${globalPosition}`,
    correlationId: "task-sensitive-prompt",
    causationEventId: globalPosition === 1 ? null : `event-${globalPosition - 1}`,
    installationId: "installation-1",
    actor: { kind: "agent", id: "actor-1" },
    payload,
    payloadDigest: `sha256:${globalPosition}`,
  };
}

test("rebuilds coding telemetry from events without raw prompt or path labels", () => {
  const telemetry = new CodingTelemetryProjection();
  const events = [
    event(1, "CodingAttemptQueued", { attemptId: "attempt-1", availableAt: 100 }, 100),
    event(2, "CodingRunStarted", {
      run: { attemptId: "attempt-1", generation: 1, createdAt: 120 },
    }, 120),
    event(3, "CodingRunTerminalObserved", {
      attemptId: "attempt-1",
      observedAt: 160,
      terminalContentId: "/private/repository/result",
    }, 160),
    event(4, "CodingResultPublished", {
      result: {
        attemptId: "attempt-1",
        quality: "with_gaps",
        summary: "raw user prompt must not become a label",
        gaps: ["missing source"],
        artifacts: [{ kind: "comment", reference: "/private/repository/comment" }],
      },
    }, 165),
    event(5, "CodingAttemptCompleted", { attemptId: "attempt-1", endedAt: 165 }, 165),
    event(6, "CodingDeliveryStarted", {
      deliveryId: "delivery-1",
      attemptNumber: 1,
      startedAt: 170,
      capabilitySnapshot: {
        nativeReply: true,
        finalizedResultCard: true,
        feedbackActions: true,
        templateRevision: "v1",
        templateDigest: "sha256:abcdef0123456789",
      },
    }, 170),
    event(7, "CodingDeliverySucceeded", {
      deliveryId: "delivery-1",
      providerReceipt: "native_reply",
      deliveredAt: 190,
    }, 190),
    event(8, "CodingFeedbackRecorded", {
      feedback: {
        reaction: "positive",
        comment: null,
      },
    }, 200),
  ];
  telemetry.rebuild(events);

  const snapshot = telemetry.snapshot({ projectionPosition: 7 });
  expect(snapshot).toMatchObject({
    latestGlobalPosition: 8,
    projectionPosition: 7,
    projectionLag: 1,
    lifecycle: { completed: 1 },
    quality: { with_gaps: 1 },
    feedback: { positive: 1, negative: 0, withComment: 0 },
    latencyMs: { queue: [20], execution: [40], reduction: [5], delivery: [20] },
  });
  expect(snapshot.artifacts).toEqual({ comment: 1 });
  const labels = JSON.stringify(snapshot.samples.map((sample) => sample.labels));
  expect(labels).not.toContain("raw user prompt");
  expect(labels).not.toContain("/private/repository");
  expect(labels).not.toContain("resultText");
});


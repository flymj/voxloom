import type { DomainEventEnvelope } from "../events/domain-event.ts";

export interface CodingMetricSample {
  name: string;
  value: number;
  labels: Record<string, string | number | boolean>;
  trace: {
    eventId: string;
    correlationId: string;
    causationEventId: string | null;
  };
}

export interface CodingTelemetrySnapshot {
  latestGlobalPosition: number;
  projectionPosition: number;
  projectionLag: number;
  lifecycle: Record<string, number>;
  quality: Record<string, number>;
  retries: Record<string, number>;
  artifacts: Record<string, number>;
  feedback: { positive: number; negative: number; withComment: number };
  latencyMs: {
    queue: number[];
    execution: number[];
    reduction: number[];
    delivery: number[];
  };
  samples: CodingMetricSample[];
}

const LIFECYCLE_EVENT = new Map<string, string>([
  ["CodingAttemptCompleted", "completed"],
  ["CodingAttemptFailed", "failed"],
  ["CodingAttemptWaitingForUser", "waiting_user"],
  ["CodingAttemptCancelled", "cancelled"],
]);
const ARTIFACT_KINDS = new Set([
  "comment",
  "patch",
  "commit",
  "pull_request",
  "report",
  "other",
]);

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function integer(value: unknown, fallback: number): number {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : fallback;
}

function increment(target: Record<string, number>, key: string): void {
  target[key] = (target[key] ?? 0) + 1;
}

function latency(output: number[], startedAt: number | undefined, endedAt: number): void {
  if (startedAt !== undefined && endedAt >= startedAt) output.push(endedAt - startedAt);
}

export class CodingTelemetryProjection {
  #latestGlobalPosition = 0;
  #lifecycle: Record<string, number> = {};
  #quality: Record<string, number> = {};
  #retries: Record<string, number> = {};
  #artifacts: Record<string, number> = {};
  #feedback = { positive: 0, negative: 0, withComment: 0 };
  #latencyMs = { queue: [] as number[], execution: [] as number[], reduction: [] as number[], delivery: [] as number[] };
  #samples: CodingMetricSample[] = [];
  readonly #attemptQueuedAt = new Map<string, number>();
  readonly #attemptRunAt = new Map<string, number>();
  readonly #attemptTerminalAt = new Map<string, number>();
  readonly #deliveryStartedAt = new Map<string, number>();
  readonly #deliveryProvider = new Map<string, string>();

  rebuild(events: readonly DomainEventEnvelope[]): void {
    this.#latestGlobalPosition = 0;
    this.#lifecycle = {};
    this.#quality = {};
    this.#retries = {};
    this.#artifacts = {};
    this.#feedback = { positive: 0, negative: 0, withComment: 0 };
    this.#latencyMs = { queue: [], execution: [], reduction: [], delivery: [] };
    this.#samples = [];
    this.#attemptQueuedAt.clear();
    this.#attemptRunAt.clear();
    this.#attemptTerminalAt.clear();
    this.#deliveryStartedAt.clear();
    this.#deliveryProvider.clear();
    for (const event of [...events].sort((a, b) => a.globalPosition - b.globalPosition)) {
      this.consume(event);
    }
  }

  consume(event: DomainEventEnvelope): void {
    this.#latestGlobalPosition = Math.max(this.#latestGlobalPosition, event.globalPosition);
    const payload = record(event.payload);
    const trace = {
      eventId: event.eventId,
      correlationId: event.correlationId,
      causationEventId: event.causationEventId,
    };
    const sample = (
      name: string,
      labels: Record<string, string | number | boolean>,
      value = 1,
    ) => this.#samples.push({ name, value, labels, trace });

    if (event.eventType === "CodingAttemptQueued") {
      const attemptId = text(payload.attemptId);
      if (attemptId !== "") this.#attemptQueuedAt.set(attemptId, integer(payload.availableAt, event.occurredAt));
      return;
    }
    if (event.eventType === "CodingRunStarted") {
      const run = record(payload.run);
      const attemptId = text(run.attemptId);
      const createdAt = integer(run.createdAt, event.occurredAt);
      if (attemptId !== "") {
        latency(this.#latencyMs.queue, this.#attemptQueuedAt.get(attemptId), createdAt);
        this.#attemptRunAt.set(attemptId, createdAt);
      }
      sample("coding_run_started_total", { generation: integer(run.generation, 1) });
      return;
    }
    if (event.eventType === "CodingRunTerminalObserved") {
      const attemptId = text(payload.attemptId);
      const observedAt = integer(payload.observedAt, event.occurredAt);
      if (attemptId !== "") {
        latency(this.#latencyMs.execution, this.#attemptRunAt.get(attemptId), observedAt);
        this.#attemptTerminalAt.set(attemptId, observedAt);
      }
      return;
    }
    if (event.eventType === "CodingResultPublished") {
      const result = record(payload.result);
      const attemptId = text(result.attemptId);
      const quality = text(result.quality);
      if (quality === "complete" || quality === "with_gaps") {
        increment(this.#quality, quality);
        sample("coding_result_total", { quality });
      }
      latency(
        this.#latencyMs.reduction,
        this.#attemptTerminalAt.get(attemptId),
        integer(result.createdAt, event.occurredAt),
      );
      const artifacts = Array.isArray(result.artifacts) ? result.artifacts : [];
      for (const artifactValue of artifacts) {
        const kind = text(record(artifactValue).kind);
        const safeKind = ARTIFACT_KINDS.has(kind) ? kind : "other";
        increment(this.#artifacts, safeKind);
        sample("coding_artifact_total", { kind: safeKind });
      }
      const gaps = Array.isArray(result.gaps) ? result.gaps.length : 0;
      if (gaps > 0) sample("coding_gap_total", { category: "unspecified" }, gaps);
      return;
    }
    const lifecycle = LIFECYCLE_EVENT.get(event.eventType);
    if (lifecycle !== undefined) {
      increment(this.#lifecycle, lifecycle);
      sample("coding_attempt_terminal_total", { lifecycle });
      return;
    }
    if (event.eventType === "AcceptanceDeliveryRequested" || event.eventType === "TerminalDeliveryRequested") {
      const delivery = record(payload.delivery);
      const deliveryId = text(delivery.deliveryId);
      const provider = text(delivery.channel);
      if (
        deliveryId !== "" &&
        (provider === "dingtalk" || provider === "feishu" ||
          provider === "workbench" || provider === "pzone")
      ) {
        this.#deliveryProvider.set(deliveryId, provider);
      }
      return;
    }
    if (event.eventType === "CodingDeliveryStarted") {
      const deliveryId = text(payload.deliveryId);
      this.#deliveryStartedAt.set(deliveryId, integer(payload.startedAt, event.occurredAt));
      const capabilities = record(payload.capabilitySnapshot);
      const digest = text(capabilities.templateDigest);
      sample("coding_delivery_started_total", {
        provider: this.#deliveryProvider.get(deliveryId) ?? "unknown",
        nativeReply: capabilities.nativeReply === true,
        resultCard: capabilities.finalizedResultCard === true,
        feedbackActions: capabilities.feedbackActions === true,
        templateDigestPrefix: digest === "" ? "none" : digest.slice(0, 15),
      });
      return;
    }
    if (event.eventType === "CodingDeliverySucceeded") {
      const deliveryId = text(payload.deliveryId);
      const deliveredAt = integer(payload.deliveredAt, event.occurredAt);
      latency(this.#latencyMs.delivery, this.#deliveryStartedAt.get(deliveryId), deliveredAt);
      sample("coding_delivery_terminal_total", {
        outcome: "delivered",
        provider: this.#deliveryProvider.get(deliveryId) ?? "unknown",
        presentationMode: text(payload.providerReceipt) || "unknown",
      });
      return;
    }
    if (event.eventType === "CodingDeliveryFailed") {
      const classification = text(payload.classification) === "permanent" ? "permanent" : "transient";
      increment(this.#retries, classification);
      const deliveryId = text(payload.deliveryId);
      latency(
        this.#latencyMs.delivery,
        this.#deliveryStartedAt.get(deliveryId),
        integer(payload.failedAt, event.occurredAt),
      );
      sample("coding_delivery_terminal_total", {
        outcome: payload.retryAt === null ? "dead_letter" : "retry",
        classification,
        provider: this.#deliveryProvider.get(deliveryId) ?? "unknown",
      });
      return;
    }
    if (event.eventType === "CodingFeedbackRecorded") {
      const feedback = record(payload.feedback);
      const reaction = text(feedback.reaction) === "negative" ? "negative" : "positive";
      this.#feedback[reaction] += 1;
      const hasComment = feedback.comment !== null && feedback.comment !== undefined;
      if (hasComment) this.#feedback.withComment += 1;
      sample("coding_feedback_total", { reaction, hasComment });
    }
  }

  snapshot(options: { projectionPosition?: number } = {}): CodingTelemetrySnapshot {
    const projectionPosition = Math.max(0, Math.min(
      options.projectionPosition ?? this.#latestGlobalPosition,
      this.#latestGlobalPosition,
    ));
    return {
      latestGlobalPosition: this.#latestGlobalPosition,
      projectionPosition,
      projectionLag: this.#latestGlobalPosition - projectionPosition,
      lifecycle: { ...this.#lifecycle },
      quality: { ...this.#quality },
      retries: { ...this.#retries },
      artifacts: { ...this.#artifacts },
      feedback: { ...this.#feedback },
      latencyMs: {
        queue: [...this.#latencyMs.queue],
        execution: [...this.#latencyMs.execution],
        reduction: [...this.#latencyMs.reduction],
        delivery: [...this.#latencyMs.delivery],
      },
      samples: this.#samples.map((sample) => ({
        ...sample,
        labels: { ...sample.labels },
        trace: { ...sample.trace },
      })),
    };
  }
}

import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import type { CodingChannel, CodingFeedbackRecordedV1 } from "./coding-events.ts";
import { sha256Text } from "./canonical-digest.ts";
import { codingEventProjector } from "./coding-projection.ts";

export interface RecordCodingFeedbackCommand {
  providerEventId: string;
  responseId: string;
  sourceInboxId: string;
  provider: CodingChannel;
  actorId: string;
  reaction: "positive" | "negative";
  comment?: string | null;
  attemptId: string;
  resultId: string | null;
  deliveryId: string;
  occurredAt: number;
}

export class CodingFeedbackCommandService {
  constructor(private readonly store: WorkspaceStore) {}

  record(input: RecordCodingFeedbackCommand): {
    replayed: boolean;
    feedback: CodingFeedbackRecordedV1["feedback"];
  } {
    for (const [label, value] of [
      ["provider event id", input.providerEventId],
      ["response id", input.responseId],
      ["source inbox id", input.sourceInboxId],
      ["actor id", input.actorId],
      ["attempt id", input.attemptId],
      ["delivery id", input.deliveryId],
    ] as const) {
      if (value.trim() === "") throw new Error(`coding feedback ${label} is required`);
    }
    if (!Number.isSafeInteger(input.occurredAt) || input.occurredAt < 0) {
      throw new Error("coding feedback time is invalid");
    }
    const delivery = this.store.getCodingTaskDelivery(input.deliveryId);
    if (
      delivery === null ||
      delivery.attemptId !== input.attemptId ||
      delivery.resultId !== input.resultId ||
      delivery.state !== "delivered"
    ) {
      throw new Error("coding feedback delivery is unavailable");
    }
    const normalizedComment = input.comment?.trim().slice(0, 2_000) || null;
    const feedback: CodingFeedbackRecordedV1["feedback"] = {
      feedbackId: `coding-feedback:${input.providerEventId}`,
      responseId: input.responseId,
      sourceInboxId: input.sourceInboxId,
      provider: input.provider,
      attemptId: input.attemptId,
      resultId: input.resultId,
      deliveryId: input.deliveryId,
      actorId: input.actorId,
      reaction: input.reaction,
      comment: normalizedComment === null
        ? null
        : {
            contentId: `feedback-comment:${sha256Text(normalizedComment)}`,
            content: normalizedComment,
            contentDigest: sha256Text(normalizedComment),
          },
      providerEventId: input.providerEventId,
      createdAt: input.occurredAt,
    };
    const events = this.store.domainEvents();
    const runner = this.store.projectionRunner();
    runner.catchUp(codingEventProjector);
    const appended = events.appendCommand({
      commandId: input.providerEventId,
      correlationId: this.store.getCodingTaskAttempt(input.attemptId)?.taskId ?? input.attemptId,
      appends: [{
        aggregateType: "coding_feedback",
        aggregateId: input.providerEventId,
        expectedSequence: 0,
        events: [{
          eventId: `${input.providerEventId}:feedback-recorded`,
          eventType: "CodingFeedbackRecorded",
          eventSchemaVersion: 1,
          occurredAt: input.occurredAt,
          actor: { kind: "user", id: input.actorId },
          causationEventId: events.readAggregate("coding_delivery", input.deliveryId).at(-1)?.eventId ?? null,
          payload: { feedback },
        }],
      }],
      result: { feedback },
    }, (newEvents) => runner.applyInline(codingEventProjector, newEvents));
    return { replayed: appended.replayed, feedback: appended.result.feedback };
  }
}

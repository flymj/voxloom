import type { ChannelTaskLedger, ClaimedDelivery, IntakeView, StreamRecordView } from "../accounts/personal-tools/channel-ledger.ts";
import type { Registry } from "../storage/registry.ts";
import { removeProcessingReaction, type ProcessingReactionChannelPort } from "./processing-reaction.ts";

export interface ReplyWindow { questionReadSeq: number }

/** The task keeps its original identity; the reaction belongs to the particular human message being answered. */
export function createPersonalReplyReactionHandler(options: {
  registry: Registry;
  ledger: ChannelTaskLedger;
  channels: ProcessingReactionChannelPort;
}) {
  async function clear(intake: IntakeView): Promise<void> {
    if (intake.provider !== "dingtalk") return;
    const inbox = options.registry.getInboxByTransportEvent(intake.provider, intake.connectionId, intake.messageId);
    if (inbox === null || inbox.event.conversationId !== intake.conversationId || inbox.event.senderId !== intake.sender.subjectId) return;
    const event = inbox.event;
    if (event.conversationKind === "unknown") return;
    await removeProcessingReaction({ registry: options.registry, channels: options.channels, inboxId: inbox.inboxId,
      target: { connectionId: event.connectionId, conversationId: event.conversationId, conversationKind: event.conversationKind,
        senderId: event.senderId, inboundTransportEventId: event.transportEventId } });
  }
  return {
    async stream(record: StreamRecordView, window: ReplyWindow): Promise<void> {
      const intake = options.ledger.getIntake(record.intakeId);
      if (intake === null) return;
      if (window.questionReadSeq === 0) return clear(intake);
      if (intake.requestId === null) return;
      // A delayed old-card update must not consume a newer answer's reaction. A Console answer has no channel reaction.
      const reply = options.ledger.listTaskReplies(intake.requestId).find(r => r.reason === `reply_to_question_${window.questionReadSeq}`);
      if (reply !== undefined) await clear(reply);
    },
    async delivery(delivery: ClaimedDelivery, intake: IntakeView): Promise<void> {
      if (delivery.kind === "status" || delivery.targetKind === "robot") return;
      if (intake.outcome !== "task") return clear(intake);
      const requestId = delivery.requestId ?? intake.requestId;
      const replies = requestId === null ? [] : options.ledger.listTaskReplies(requestId);
      if (/^question:1(?::private)?$/u.test(delivery.dedupeKey) || replies.length === 0) return clear(intake);
      // Receipt can precede acceptance. Exclude the same millisecond conservatively rather than clear a later message.
      const reply = replies.findLast(r => r.updatedAt < delivery.createdAt);
      if (reply !== undefined) await clear(reply);
    },
  };
}

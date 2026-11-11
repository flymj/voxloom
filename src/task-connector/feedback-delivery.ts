import { createHash } from "node:crypto";
import type { FeedbackOutcome, FeedbackPort } from "./ports.ts";

export interface FeedbackStaffIdentity { clientId: string; corpId: string; subjectId: string }

export interface FeedbackDeliveryDeps {
  /** DingTalk staff identities of a VoxLoom account (its bindings). */
  identities(userId: string): readonly FeedbackStaffIdentity[];
  /**
   * Queues a direct message on the person's newest DingTalk intake (the coordinator's `notifyIdentity`). True means queued in the
   * delivery ledger, which sends it through the connection that received that intake; false means there is nobody to anchor it to.
   * Queuing the same key on the same anchor again is a no-op.
   */
  notify(identity: FeedbackStaffIdentity, dedupeKey: string, text: string): boolean;
  log?(line: string): void;
}

/**
 * Posts connector feedback into the configured conversation.
 *
 * - `none`: delivered without sending.
 * - `dingtalk`: a direct message to the configured account's DingTalk identity. It needs the person to have messaged the bot
 *   at least once (a message to answer anchors the delivery); otherwise it fails and the router retries or alerts.
 * - `workbench`: not supported. A Workbench conversation only receives host text as a delivery of an admitted task or a loop
 *   anchor in that conversation; posting a free-standing message would need a new transport, so it fails with a log line.
 */
export function createFeedbackPort(deps: FeedbackDeliveryDeps): FeedbackPort {
  const log = deps.log ?? ((line: string) => console.warn(line));
  return {
    async deliver({ instance, dedupeKey, text }): Promise<FeedbackOutcome> {
      const feedback = instance.feedback;
      if (feedback.channel === "none") return "delivered";
      if (feedback.channel === "workbench") {
        log(`[task-connector] instance ${instance.id}: feedback channel "workbench" is not supported; use "dingtalk" or "none"`);
        return "failed";
      }
      if (feedback.userId === undefined) {
        log(`[task-connector] instance ${instance.id}: feedback.userId is required for the dingtalk channel`);
        return "failed";
      }
      try {
        const key = `task-connector:${createHash("sha256").update(`${instance.id}\n${dedupeKey}`).digest("hex").slice(0, 40)}`;
        let delivered = false;
        for (const identity of deps.identities(feedback.userId)) if (deps.notify(identity, key, text)) delivered = true;
        if (!delivered) log(`[task-connector] instance ${instance.id}: no DingTalk conversation to anchor feedback for the configured account (it must message the bot once)`);
        return delivered ? "delivered" : ("failed");
      } catch (error) {
        log(`[task-connector] instance ${instance.id}: feedback delivery failed: ${error instanceof Error ? error.message : "unknown"}`);
        return "failed";
      }
    },
  };
}

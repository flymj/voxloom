import type { ChannelSender } from "./channel-ledger.ts";
import { PersonalControlError } from "./control-validation.ts";
import { validateQuestionCardAction, type QuestionCardActionQueue, type QuestionCardActionValidationPorts } from "../../dispatch/question-card-actions.ts";

export interface QuestionCardActionConsumerOptions extends QuestionCardActionValidationPorts {
  queue: QuestionCardActionQueue;
  replyChoice(userId: string, requestId: string, token: string, choiceIndex: number): Promise<unknown>;
  isUserEnabled(userId: string): boolean;
  resolveSender(sender: ChannelSender): { userId: string } | null;
  intervalMs?: number;
}

/** Console-side durable handoff. The service owns the final token CAS and resumes the original Run. */
export function createQuestionCardActionConsumer(options: QuestionCardActionConsumerOptions): {
  tick(): Promise<void>;
  start(): void;
  stop(): Promise<void>;
} {
  let active: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;

  async function consume(): Promise<void> {
    for (const row of options.queue.listPending()) {
      if (stopped) return;
      try {
        const current = validateQuestionCardAction({ ...options, event: row });
        const intake = options.ledger.getIntake(row.intakeId);
        if (!current || !intake || current.userId !== row.userId || current.requestId !== row.requestId || current.intakeId !== row.intakeId || current.answer !== row.answer || !options.isUserEnabled(row.userId) || options.resolveSender(intake.sender)?.userId !== row.userId) {
          options.queue.settle(row.actionId, "rejected");
          continue;
        }
        await options.replyChoice(row.userId, row.requestId, row.token, row.choiceIndex);
        options.queue.settle(row.actionId, "consumed");
      } catch (error) {
        if (error instanceof PersonalControlError && ["CONFLICT", "NOT_FOUND", "INVALID_INPUT"].includes(error.code)) {
          options.queue.settle(row.actionId, "rejected");
        }
        // Service unavailability and ambiguous failures stay pending. A subsequent tick rechecks identity and token.
      }
    }
  }
  function tick(): Promise<void> {
    if (active) return active;
    if (stopped) return Promise.resolve();
    active = Promise.resolve().then(consume).finally(() => { active = null; });
    return active;
  }
  return {
    tick,
    start() {
      if (timer !== null) return;
      stopped = false;
      timer = setInterval(() => { void tick().catch(() => { /* retry storage availability on the next tick */ }); }, Math.max(250, Math.min(1000, options.intervalMs ?? 1000)));
      timer.unref?.();
      void tick().catch(() => { /* retry storage availability on the next tick */ });
    },
    async stop() {
      stopped = true;
      if (timer !== null) clearInterval(timer);
      timer = null;
      await active;
    },
  };
}

import type { ChannelSender } from "./channel-ledger.ts";
import { PersonalControlError } from "./control-validation.ts";
import { createAnswerCollector } from "./delivery-port.ts";
import { validateQuestionCardAction, type QuestionCardActionQueue, type QuestionCardActionValidationPorts } from "../../dispatch/question-card-actions.ts";

export interface QuestionCardActionConsumerOptions extends QuestionCardActionValidationPorts {
  queue: QuestionCardActionQueue;
  replyChoice(userId: string, requestId: string, token: string, choiceIndex: number): Promise<unknown>;
  isUserEnabled(userId: string): boolean;
  resolveSender(sender: ChannelSender): { userId: string } | null;
  intervalMs?: number;
  /**
   * How long a click may stay pending while the service cannot take it yet (the executor link is not connected right after a restart, the
   * task is not rehydrated yet). Past it the click is rejected: the card's question is stale by then. Default 30 minutes.
   */
  retryWindowMs?: number;
  now?: () => number;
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
  const retryWindowMs = options.retryWindowMs ?? 30 * 60_000;
  const now = options.now ?? Date.now;
  /** First time each pending click met a transient failure; kept in memory (a restart grants a fresh window, never a longer one than a restart took). */
  const firstTransient = new Map<string, number>();
  /** The click is routed through the delivery port's answer funnel; the service still owns the token compare-and-swap. */
  const answers = createAnswerCollector({ choice: (userId, requestId, token, choiceIndex) => options.replyChoice(userId, requestId, token, choiceIndex) });

  /** Pending or rejected after a failed attempt, for a bounded window (a subsequent tick rechecks identity and token). */
  function transient(row: { actionId: string }): void {
    const first = firstTransient.get(row.actionId) ?? now();
    firstTransient.set(row.actionId, first);
    if (now() - first > retryWindowMs) { options.queue.settle(row.actionId, "rejected"); firstTransient.delete(row.actionId); }
  }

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
        const result = await answers.collect({ kind: "choice", userId: row.userId, taskId: row.requestId, token: row.token, choiceIndex: row.choiceIndex, source: "card_click" });
        if (result.outcome === "accepted") {
          options.queue.settle(row.actionId, "consumed");
          firstTransient.delete(row.actionId);
        } else if (result.outcome === "conflict") {
          options.queue.settle(row.actionId, "rejected");
          firstTransient.delete(row.actionId);
        } else transient(row);
      } catch (error) {
        if (error instanceof PersonalControlError && ["CONFLICT", "NOT_FOUND", "INVALID_INPUT"].includes(error.code)) {
          options.queue.settle(row.actionId, "rejected");
          firstTransient.delete(row.actionId);
          continue;
        }
        // Service unavailability (the link is not connected yet, the task is not rehydrated yet) and ambiguous failures stay pending
        // and are retried, for a bounded window (`retry_later` of the answer funnel takes the same branch).
        transient(row);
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

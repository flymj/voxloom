import type { ReadPage } from "./log-store.ts";

/** Durable, host-authored card boundary within one task's event log. */
export function cardStartSeq(intakeId: string, streamId: string): number {
  const prefix = `${intakeId}:after-question:`;
  if (!streamId.startsWith(prefix)) return 0;
  const suffix = streamId.slice(prefix.length);
  const value = Number(suffix);
  return /^[1-9]\d*$/u.test(suffix) && Number.isSafeInteger(value) ? value : 0;
}

export function cardAfterQuestion(intakeId: string, readSeq: number): string {
  return `${intakeId}:after-question:${readSeq}`;
}

/** A question ends this card, even if its final send happens after the task has resumed. */
export function cardPage(page: ReadPage, intakeId: string, streamId: string): ReadPage {
  const start = cardStartSeq(intakeId, streamId);
  const events = page.events.filter(e => e.readSeq > start);
  const question = events.findIndex(e => e.event.kind === "question");
  return { ...page, events: question < 0 ? events : events.slice(0, question + 1) };
}

/**
 * How a finished or stopped task reads in a conversation, whatever kind of run it was: the Agent's own answer, and
 * host words only for what the Agent cannot state itself (stopped, failed, waiting for the person).
 */
export type TaskOutcome = "completed" | "failed" | "cancelled" | "waiting" | "conflict";

const LEADS: Record<Exclude<TaskOutcome, "completed">, string> = {
  failed: "这个任务没有完成。",
  cancelled: "这个任务已取消。",
  waiting: "这个任务暂停了，需要你看一下，之后可恢复继续。",
  conflict: "集成时发生冲突，需要处理。",
};

/** Gaps the host recorded beside the answer: said once, plainly, without a report heading. */
export function gapsNote(gaps: readonly string[] | null): string {
  if (gaps === null) return "";
  return gaps.length === 0 ? "还有部分内容没有完成。" : `还没完成的部分：\n${gaps.map(gap => `- ${gap}`).join("\n")}`;
}

export function taskOutcomeText(input: { outcome: TaskOutcome; answer: string; gaps?: readonly string[] | null }): string {
  const answer = input.answer.trim();
  const lead = input.outcome === "completed" ? (answer === "" ? "任务已完成。" : "") : LEADS[input.outcome];
  return [lead, input.outcome === "cancelled" ? "" : answer, gapsNote(input.gaps ?? null)].filter(part => part !== "").join("\n\n");
}

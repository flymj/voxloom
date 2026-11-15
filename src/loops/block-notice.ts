import { blockReasonPhrase } from "./resume-notice.ts";

/** One key per block event: the loop id plus the revision the block produced. A resumed-then-blocked loop has a new revision. */
export function loopBlockDedupeKey(loopId: string, revision: number): string { return `loop_blocked:${loopId}:${revision}`; }

/**
 * Host-written notice that a continuous task stopped on its own. The reason is mapped through `blockReasonPhrase`; raw
 * `last_error` text (which may carry untrusted detail) never reaches the conversation.
 */
export function blockedLoopNotice(provider: string, lastError: string | null): string {
  const reason = blockReasonPhrase(lastError ?? "");
  const head = `持续任务已停下（${reason}）。没有任何操作被自动重复。`;
  return provider === "workbench"
    ? `${head}请在持续任务面板点击“核对后继续”，让 Agent 先核对再继续；或点击“停止”结束它。`
    : `${head}回复“继续持续任务”，Agent 会先核对再继续；回复“停止持续任务”则结束它。`;
}

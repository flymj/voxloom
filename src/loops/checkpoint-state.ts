import { CHECKPOINT_LIST_KEYS, type CheckpointState } from "./protocol.ts";
import { loopResumeNotice } from "./resume-notice.ts";
import type { LoopRecord } from "./store.ts";

/** The structured fields a `wait` carried, or null when it carried none (an old-shape wait replaces any earlier state). */
export function checkpointStateOf(args: Partial<Record<typeof CHECKPOINT_LIST_KEYS[number], string[] | undefined>>): CheckpointState | null {
  const state: CheckpointState = { done: args.done ?? [], remaining: args.remaining ?? [], artifacts: args.artifacts ?? [], unconfirmed: args.unconfirmed ?? [] };
  return CHECKPOINT_LIST_KEYS.some(key => state[key].length > 0) ? state : null;
}

/** Tolerant read of a stored value: anything malformed is no state, never an exception on the scheduling path. */
export function parseCheckpointState(raw: string | null): CheckpointState | null {
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    const list = (key: string): string[] => Array.isArray(value[key]) ? (value[key] as unknown[]).filter((x): x is string => typeof x === "string") : [];
    return checkpointStateOf({ done: list("done"), remaining: list("remaining"), artifacts: list("artifacts"), unconfirmed: list("unconfirmed") });
  } catch { return null; }
}

const SECTIONS: ReadonlyArray<readonly [typeof CHECKPOINT_LIST_KEYS[number], string]> = [
  ["done", "已确认完成："], ["remaining", "接下来："], ["artifacts", "已产出："], ["unconfirmed", "未确认的操作（继续前先核对）："],
];
const item = (text: string): string => `- ${text.replace(/\s*\n\s*/gu, " ").trim()}`;

/** The checkpoint line of the next cycle's input, followed by one labelled section per non-empty list. */
export function loopCheckpointBlock(checkpoint: string | null, state: CheckpointState | null, label = "检查点："): string {
  const lines = [`${label}${checkpoint ?? ""}`];
  if (state !== null) for (const [key, label] of SECTIONS) if (state[key].length > 0) lines.push(label, ...state[key].map(item));
  return lines.join("\n");
}

/** The whole input of a continuous-task cycle. The unconfirmed section always precedes the resume notice's instruction. */
export function loopCycleInput(loop: Pick<LoopRecord, "goal" | "resources" | "checkpoint" | "checkpointState" | "summary" | "resumedBlockReason">, steering: readonly string[]): string {
  return `持续任务目标：${loop.goal}\n资源：${JSON.stringify(loop.resources)}\n${loopCheckpointBlock(loop.checkpoint, loop.checkpointState)}\n上轮摘要：${loop.summary}\n用户补充：${JSON.stringify(steering)}${loopResumeNotice(loop.resumedBlockReason)}`;
}

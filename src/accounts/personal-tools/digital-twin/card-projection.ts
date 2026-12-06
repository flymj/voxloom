import type { LoggedEvent } from "../run-events/model.ts";
import type { TraceStep } from "../../../trace/run-trace.ts";
import { narrationFromRunEvents, narrationFromTrace, type NarrationInput } from "../../../presentation/run-narration.ts";

export interface TwinCardProjectionInput {
  events: readonly LoggedEvent[];
  lastSeq: number;
  finalText: string | null;
  failed: boolean;
  awaitingApproval?: boolean;
}

export interface TwinCardSnapshot {
  title: string;
  content: string;
  flowStatus: 1 | 2 | 3 | 4 | 5;
  lastSeq: number;
}

const MAX_BYTES = 6 * 1024;
/** DWS rejects card content above this many characters. */
const MAX_FINAL_CHARS = 32_768;

const LINE_RECEIVED = "已收到，正在处理…";
const LINE_RESEARCHING = "正在查阅相关消息与资料…";
const LINE_WRAPPING = "正在整理回复…";
const LINE_AWAITING_APPROVAL = "回复草稿已生成，等待主人确认后发送。";

/**
 * Coarse, strictly bounded (<= 3 lines), append-only progress projection for DingTalk digital twin cards.
 *
 * Digital twin cards are visible in external group chats and rendered by DingTalk's streaming typewriter client:
 * mutating earlier lines or streaming granular tool chatter causes garbled repeated prefixes and leaks internal
 * execution details. Keep progress to at most 3 clean high-level milestone lines.
 */
function renderCompactRunning(inputs: readonly NarrationInput[], awaitingApproval = false): { title: string; content: string; flowStatus: 1 | 2 } {
  let hasWork = false;
  let hasWrapping = false;
  for (const input of inputs) {
    if (input.kind === "tool") {
      hasWork = true;
    } else if (input.kind === "note") {
      if (input.text.trim() !== "") hasWork = true;
    } else if (input.kind === "lifecycle" && (input.code === "replying" || input.code === "wrapping_up")) {
      hasWrapping = true;
    }
  }

  const lines: string[] = [LINE_RECEIVED];
  if (hasWork) lines.push(LINE_RESEARCHING);
  if (awaitingApproval) lines.push(LINE_AWAITING_APPROVAL);
  else if (hasWrapping) lines.push(LINE_WRAPPING);

  let content = lines.slice(0, 3).join("\n");
  while (Buffer.byteLength(content, "utf8") > MAX_BYTES) content = content.slice(0, -1);
  return {
    title: awaitingApproval ? "待确认发送" : "思考中",
    content,
    flowStatus: lines.length > 1 ? 2 : 1,
  };
}

/** Pure projection from public run events to one DWS streaming-card value. */
export function projectTwinCard(input: TwinCardProjectionInput): TwinCardSnapshot {
  const fresh = input.events.filter(event => event.readSeq > input.lastSeq);
  const lastSeq = fresh.reduce((max, event) => Math.max(max, event.readSeq), input.lastSeq);
  if (input.failed) {
    return { title: "任务未完成", content: "本次任务未完成，详情可在 Console 查看。", flowStatus: 5, lastSeq };
  }
  if (input.finalText !== null) {
    return { title: "任务已完成", content: input.finalText, flowStatus: 3, lastSeq };
  }
  return { ...renderCompactRunning(narrationFromRunEvents(input.events), input.awaitingApproval === true), lastSeq };
}

/** Project the host task trace into the coarse 3-line progress card. */
export function projectTwinTrace(input: { steps: readonly TraceStep[]; lastSeq: number; awaitingApproval?: boolean }): TwinCardSnapshot {
  const lastSeq = input.steps.reduce((max, step) => Math.max(max, step.seq), input.lastSeq);
  return { ...renderCompactRunning(narrationFromTrace(input.steps), input.awaitingApproval === true), lastSeq };
}

/** The answer, then the one-line recap in full-width parentheses; the recap yields to the answer's size, never the reverse. */
export function twinCardFinalContent(finalText: string, recap: string): string {
  if (recap === "") return finalText;
  const room = MAX_FINAL_CHARS - finalText.length - "\n\n（）".length;
  if (room <= 0) return finalText;
  const chars = Array.from(recap);
  let kept = chars.join("");
  while (kept.length > room && chars.length > 0) { chars.pop(); kept = chars.join(""); }
  return kept === "" ? finalText : `${finalText}\n\n（${kept}）`;
}

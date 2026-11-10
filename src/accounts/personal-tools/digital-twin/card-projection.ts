import type { LoggedEvent } from "../run-events/model.ts";
import type { TraceStep } from "../../../trace/run-trace.ts";
import { narrate, narrationFromRunEvents, narrationFromTrace, type NarrationView } from "../../../presentation/run-narration.ts";

export interface TwinCardProjectionInput {
  events: readonly LoggedEvent[];
  lastSeq: number;
  finalText: string | null;
  failed: boolean;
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
const RECEIVED_HEADLINE = narrate([]).headline;

/** Headline first; earlier beats as a markdown list (a single newline would be a soft wrap in the card). */
function renderRunning(view: NarrationView): { title: string; content: string; flowStatus: 1 | 2 } {
  const body = view.recent.map(line => `- ${line}`).join("\n");
  let content = body === "" ? view.headline : `${view.headline}\n\n${body}`;
  while (Buffer.byteLength(content, "utf8") > MAX_BYTES) content = content.slice(0, -1);
  const progressed = view.headline !== RECEIVED_HEADLINE || view.recent.length > 0 || view.toolSteps > 0;
  return { title: "思考中", content, flowStatus: progressed ? 2 : 1 };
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
  return { ...renderRunning(narrate(narrationFromRunEvents(input.events))), lastSeq };
}

/** Project the host task trace into the shared narration: one headline plus the last few beats. */
export function projectTwinTrace(input: { steps: readonly TraceStep[]; lastSeq: number }): TwinCardSnapshot {
  const lastSeq = input.steps.reduce((max, step) => Math.max(max, step.seq), input.lastSeq);
  return { ...renderRunning(narrate(narrationFromTrace(input.steps))), lastSeq };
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

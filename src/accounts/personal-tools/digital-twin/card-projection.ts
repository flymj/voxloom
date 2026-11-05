import type { LoggedEvent } from "../run-events/model.ts";
import { redactSensitiveText } from "../../../secrets/credential-store.ts";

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

const MAX_TRACE_LINES = 8;
const MAX_BYTES = 6 * 1024;
const MAX_LINE_CHARS = 240;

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
  const trace: string[] = ["已收到，正在处理…"];
  let flowStatus: 1 | 2 | 4 = 1;
  for (const logged of fresh) {
    const event = logged.event;
    if (event.kind === "stage") {
      if (event.code === "tool_batch") {
        trace.push("正在执行下一步…");
        flowStatus = 4;
      } else if (event.code === "reply_started") {
        trace.push("正在生成回复…");
        flowStatus = 2;
      }
    } else if (event.kind === "body.commit" && event.purpose === "progress") {
      const line = redactSensitiveText(event.text, [])
        .replace(/\s+/gu, " ")
        .trim()
        .slice(0, MAX_LINE_CHARS);
      if (line !== "") {
        trace.push(line);
        flowStatus = 4;
      }
    }
  }
  const [head, ...tail] = trace;
  let content = [head, ...tail.slice(-(MAX_TRACE_LINES - 1))].join("\n");
  while (Buffer.byteLength(content, "utf8") > MAX_BYTES) content = content.slice(0, -1);
  return { title: "思考中", content, flowStatus, lastSeq };
}

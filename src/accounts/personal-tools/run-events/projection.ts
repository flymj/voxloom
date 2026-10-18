import type { RuntimeOutputEvent } from "../../../domain.ts";
import type { UserRunEvent } from "./model.ts";
export const RESET_REASON_CODES = [
  "tool_turn", "tool_protocol", "cancelled", "provider_error", "incomplete_turn", "wrong_language", "empty_delivery", "incomplete_output", "empty_output",
  "missing_capability", "repeated_output", "completion_rejected", "attestation_rejected", "stop_hook_continued", "missing_evidence", "tool_budget",
  "model_budget_exhausted", "completion_verification_rejected",
] as const;
export type ResetReasonCode = typeof RESET_REASON_CODES[number] | "unknown";
export function mapResetReason(raw: string): ResetReasonCode {
  return (RESET_REASON_CODES as readonly string[]).includes(raw) ? (raw as ResetReasonCode) : "unknown";
}
export function projectOutputEvent(event: RuntimeOutputEvent): UserRunEvent[] {
  switch (event.kind) {
    case "started": return [{ kind: "body.start", outputId: event.outputId }];
    case "delta": return [{ kind: "body.delta", outputId: event.outputId, delta: event.delta }];
    // A tool turn settled its prose without claiming the final answer. The
    // raw run.output.progress envelope already reaches projectRunEnvelope
    // through onEvent, which commits the streamed deltas as settled text;
    // mapping the projected event again here would duplicate that settle and
    // turn intermediate progress into a final body.commit, so the projected
    // progress contributes no additional user events.
    case "progress": return [];
    case "discarded": return [{ kind: "body.reset", outputId: event.outputId, reasonCode: mapResetReason(event.reasonCode) }];
    case "accepted": return [{ kind: "body.commit", outputId: event.outputId, text: "" }];
  }
}
const ENVELOPE_STAGES: ReadonlyArray<[string, UserRunEvent]> = [
  ["tool.requested", { kind: "stage", code: "tool_batch" }],
  ["tool.completed", { kind: "stage", code: "tool_batch_done" }],
  ["tool.failed", { kind: "stage", code: "tool_batch_done" }],
  ["model.requested", { kind: "stage", code: "reply_started" }],
  ["run.started", { kind: "stage", code: "run_started" }],
  ["tool_call_started", { kind: "stage", code: "tool_batch" }],
  ["tool_call_finished", { kind: "stage", code: "tool_batch_done" }],
  ["assistant_reply_started", { kind: "stage", code: "reply_started" }],
];
/** Fixed public statements derived from tool lifecycle facts, never provider prose or reasoning. */
function hostProgress(type: string, raw: unknown): UserRunEvent[] {
  if (type !== "tool.completed" && type !== "tool.failed") return [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const data = raw as Record<string, unknown>, tool = data.tool_id;
  if (typeof tool !== "string") return [];
  const output = data.output && typeof data.output === "object" && !Array.isArray(data.output) ? data.output as Record<string, unknown> : {};
  let topic = "", text = "";
  if (tool === "run_command") {
    const command = Array.isArray(output.argv) ? output.argv.filter(x=>typeof x === "string").join(" ") : "";
    if (/\bgh\b/.test(command) && /auth\s+status/.test(command)) { topic="access";text="已进行账号入口检查，正在核对可用的查询方式。"; }
    else if (/\bgh\b/.test(command) && /(?:is:pr|pr\s+(?:list|view)|pulls)/.test(command)) { topic="changes";text="改动检索已返回，正在核对近期 PR 与处理状态。"; }
    else if (/\bgh\b/.test(command) && /(?:issues|issue\s+(?:list|view))/.test(command)) { topic="issues";text="问题检索已返回，正在核对活跃问题与待处理事项。"; }
    else if (/\bgh\b/.test(command) && /(?:repos|repo\s+list)/.test(command)) { topic="repositories";text="仓库清单查询已返回，正在核对项目范围与活跃度。"; }
    else { topic="processing";text="当前处理步骤已返回，正在核对结果与剩余事项。"; }
  } else if (/web_fetch|web_search/.test(tool)) { topic="sources";text="已收到一轮资料检索结果，正在核对来源与相关内容。"; }
  else if (tool === "read_file" || tool === "grep" || tool === "glob") {topic="files";text="已完成一轮文件检查，正在核对与任务相关的内容。";}
  else if (tool === "agent_task.spawn" || tool === "agent_task.wait") {topic="reviews";text="正在组织和收集分工检查结果，随后汇总交叉结论。";}
  if (!topic) return [];
  if (type === "tool.failed" || output.ok === false || output.timed_out === true || (typeof output.exit_code === "number" && output.exit_code !== 0)) text="当前资料获取或处理尚未成功，正在核对可用入口与后续步骤。";
  return [{kind:"body.commit",purpose:"progress",outputId:`host-progress:${topic}`,text}];
}

export function projectRunEnvelope(envelope: Record<string, unknown>): UserRunEvent[] {
  const type = envelope.type;
  if (typeof type !== "string") return [];
  if (type === "run.output.progress") {
    const data = envelope.data;
    if (data === null || typeof data !== "object" || Array.isArray(data)) return [];
    const outputId = (data as Record<string, unknown>).output_id;
    // The producer settles the already-streamed public deltas. No raw model/analysis text is exposed.
    return typeof outputId === "string" && outputId.trim() !== "" ? [{ kind: "body.commit", outputId, text: "", purpose: "progress" }] : [];
  }
  const hit = ENVELOPE_STAGES.find(([k]) => k === type);
  return hit === undefined ? [] : [{ ...hit[1] }, ...hostProgress(type, envelope.data)];
}

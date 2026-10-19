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
const SAFE_REQUEST_ID = /^[A-Za-z0-9_.:-]{1,80}$/u;

/** Count of returned records. Only the number is kept; stdout text never enters the trace. */
function resultCount(stdout: unknown): number | null {
  if (typeof stdout !== "string") return null;
  const trimmed = stdout.trim();
  if (trimmed === "") return 0;
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.length;
    } catch { /* not a JSON array; count lines instead */ }
  }
  return trimmed.split(/\n/u).filter(line => line.trim() !== "").length;
}

function exitCode(output: Record<string, unknown>): number | null {
  const code = output.exit_code;
  return typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= 255 ? code : null;
}

interface Activity { topic: string; label: string; includeCount: boolean }

/** Classify a finished step from the tool id and command shape. The command text itself is not copied. */
function activityFor(tool: string, command: string): Activity {
  if (tool === "run_command") {
    if (/\bgh\b/.test(command) && /auth\s+status/.test(command)) return { topic: "access", label: "账号入口检查", includeCount: false };
    if (/\bgh\b/.test(command) && /(?:is:pr|pr\s+(?:list|view)|pulls)/.test(command)) return { topic: "changes", label: "PR 检索", includeCount: true };
    if (/\bgh\b/.test(command) && /(?:issues|issue\s+(?:list|view))/.test(command)) return { topic: "issues", label: "活跃问题检索", includeCount: true };
    if (/\bgh\b/.test(command) && /(?:repos|repo\s+list)/.test(command)) return { topic: "repositories", label: "仓库清单查询", includeCount: true };
    return { topic: "processing", label: "命令执行", includeCount: true };
  }
  if (/web_fetch|web_search/.test(tool)) return { topic: "sources", label: "资料检索", includeCount: true };
  if (tool === "read_file" || tool === "grep" || tool === "glob") return { topic: "files", label: "文件检查", includeCount: false };
  if (tool === "agent_task.spawn" || tool === "agent_task.wait") return { topic: "reviews", label: "分工检查", includeCount: false };
  return { topic: "step", label: "当前步骤", includeCount: false };
}

function successText(activity: Activity, output: Record<string, unknown>): string {
  if (!activity.includeCount) return `${activity.label}已完成。`;
  const count = resultCount(output.stdout);
  if (count === null) return `${activity.label}已完成。`;
  if (count === 0) return `${activity.label}已完成，没有返回结果。`;
  return `${activity.label}已完成，返回 ${count} 条结果。`;
}

function failureText(activity: Activity, output: Record<string, unknown>): string {
  if (output.timed_out === true) return `${activity.label}超时，尚未成功。`;
  const code = exitCode(output);
  if (code !== null && code !== 0) return `${activity.label}尚未成功（退出码 ${code}）。`;
  return `${activity.label}尚未成功。`;
}

/**
 * One public progress line from a confirmed host fact: which step finished, and whether it
 * returned a result count or failed. Never provider prose, reasoning, tool arguments, or output text.
 */
function hostProgress(type: string, raw: unknown): UserRunEvent[] {
  if (type === "run.started") {
    return [{ kind: "body.commit", purpose: "progress", outputId: "host-progress:started", text: "已开始处理本次请求。" }];
  }
  if (type !== "tool.completed" && type !== "tool.failed") return [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const data = raw as Record<string, unknown>, tool = data.tool_id;
  if (typeof tool !== "string") return [];
  const output = data.output && typeof data.output === "object" && !Array.isArray(data.output) ? data.output as Record<string, unknown> : {};
  const command = Array.isArray(output.argv) ? output.argv.filter(item => typeof item === "string").join(" ") : "";
  const activity = activityFor(tool, command);
  const failed = type === "tool.failed" || output.ok === false || output.timed_out === true || (typeof output.exit_code === "number" && output.exit_code !== 0);
  const requestId = typeof data.request_id === "string" && SAFE_REQUEST_ID.test(data.request_id) ? data.request_id : activity.topic;
  return [{ kind: "body.commit", purpose: "progress", outputId: `host-progress:${requestId}`, text: failed ? failureText(activity, output) : successText(activity, output) }];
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

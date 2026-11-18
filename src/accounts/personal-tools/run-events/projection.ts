import type { RuntimeOutputEvent } from "../../../domain.ts";
import type { UserRunEvent } from "./model.ts";
export const RESET_REASON_CODES = [
  "tool_turn", "tool_protocol", "cancelled", "provider_error", "incomplete_turn", "wrong_language", "empty_delivery", "incomplete_output", "empty_output",
  "missing_capability", "repeated_output", "completion_rejected", "attestation_rejected", "stop_hook_continued", "missing_evidence", "tool_budget",
  "model_budget_exhausted", "completion_verification_rejected", "model_failover",
] as const;
export type ResetReasonCode = typeof RESET_REASON_CODES[number] | "unknown";
export function mapResetReason(raw: string): ResetReasonCode {
  // The runtime's goal-alignment retry is a completion correction, not a
  // permission/safety rejection. Keep unknown termination reasons fail-closed.
  if (raw === "termination_goal_misaligned" || raw === "termination_gate") return "completion_rejected";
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
export function projectRunEnvelope(envelope: Record<string, unknown>): UserRunEvent[] {
  const type = envelope.type;
  if (typeof type !== "string") return [];
  if (type === "model.failover") return [{ kind: "body.commit", outputId: "model-failover", text: "主模型暂时无法继续，已切换备用模型接力。", purpose: "progress" }];
  if (type === "run.output.progress") {
    const data = envelope.data;
    if (data === null || typeof data !== "object" || Array.isArray(data)) return [];
    const { output_id: outputId, text } = data as Record<string, unknown>;
    // Irrevocable delivery publishes settled commentary in one event. Older
    // runtimes stream its deltas first and ask the producer to settle them.
    return typeof outputId === "string" && outputId.trim() !== ""
      ? [{ kind: "body.commit", outputId, text: typeof text === "string" ? text : "", purpose: "progress" }]
      : [];
  }
  const hit = ENVELOPE_STAGES.find(([k]) => k === type);
  // Lifecycle and tool receipts remain protocol/Console stages. Only the
  // executor's public commentary carries user-facing progress, never a
  // fabricated task description derived from a tool name or result count.
  return hit === undefined ? [] : [{ ...hit[1] }];
}

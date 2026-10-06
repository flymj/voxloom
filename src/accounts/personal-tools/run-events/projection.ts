import type { RuntimeOutputEvent } from "../../../domain.ts";
import type { UserRunEvent } from "./model.ts";
export const RESET_REASON_CODES = ["tool_turn", "cancelled", "provider_error"] as const;
export type ResetReasonCode = typeof RESET_REASON_CODES[number];
export function mapResetReason(raw: string): ResetReasonCode {
  return (RESET_REASON_CODES as readonly string[]).includes(raw) ? (raw as ResetReasonCode) : "provider_error";
}
export function projectOutputEvent(event: RuntimeOutputEvent): UserRunEvent[] {
  switch (event.kind) {
    case "started": return [{ kind: "body.start", outputId: event.outputId }];
    case "delta": return [{ kind: "body.delta", outputId: event.outputId, delta: event.delta }];
    case "discarded": return [{ kind: "body.reset", outputId: event.outputId, reasonCode: mapResetReason(event.reasonCode) }];
    case "accepted": return [{ kind: "body.commit", outputId: event.outputId, text: "" }];
  }
}
const ENVELOPE_STAGES: ReadonlyArray<[string, UserRunEvent]> = [
  ["tool_call_started", { kind: "stage", code: "tool_batch" }],
  ["tool_call_finished", { kind: "stage", code: "tool_batch_done" }],
  ["assistant_reply_started", { kind: "stage", code: "reply_started" }],
];
export function projectRunEnvelope(envelope: Record<string, unknown>): UserRunEvent[] {
  const type = envelope.type;
  if (typeof type !== "string") return [];
  const hit = ENVELOPE_STAGES.find(([k]) => k === type);
  return hit === undefined ? [] : [hit[1]];
}

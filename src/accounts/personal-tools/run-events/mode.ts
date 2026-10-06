import { taskCardPolicy, type TaskCardVerdict } from "./e0-verdict.ts";

export type DeliveryMode = "legacy" | "streaming";
export interface DeliveryModeInput { verdict: TaskCardVerdict | null; connectionTemplateConfigured: boolean; producerSupported: boolean }

export function chooseDeliveryMode(input: DeliveryModeInput): DeliveryMode {
  if (input.verdict === null || !input.connectionTemplateConfigured || !input.producerSupported) return "legacy";
  return taskCardPolicy(input.verdict).streamingEnabled ? "streaming" : "legacy";
}

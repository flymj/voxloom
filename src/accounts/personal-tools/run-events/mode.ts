import { taskCardPolicy, type TaskCardVerdict } from "./e0-verdict.ts";

export type DeliveryMode = "legacy" | "streaming";
export interface DeliveryModeInput {
  verdict: TaskCardVerdict | null; connectionTemplateConfigured: boolean; producerSupported: boolean;
  /**
   * A workbench conversation. The browser page streams without a DingTalk card template, so neither the E0 verdict nor a template
   * applies: the only condition is that the installation produces run events at all.
   */
  workbench?: boolean;
}

export function chooseDeliveryMode(input: DeliveryModeInput): DeliveryMode {
  if (input.workbench === true) return input.producerSupported ? "streaming" : "legacy";
  if (input.verdict === null || !input.connectionTemplateConfigured || !input.producerSupported) return "legacy";
  return taskCardPolicy(input.verdict).streamingEnabled ? "streaming" : "legacy";
}

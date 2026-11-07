import { createHash } from "node:crypto";

export type TwinMonitorAction = "owner" | "group" | "prompt";

export function monitorEvaluationId(twinId: string, identityJson: string, conversationId: string, messageId: string): string {
  return createHash("sha256").update(JSON.stringify([twinId, identityJson, conversationId, messageId])).digest("hex").slice(0, 32);
}

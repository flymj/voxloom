import { z } from "zod";

const bindingText = z.string().min(1).max(512);
export const scheduleChannelBindingShape = {
  provider: z.literal("dingtalk"), installationId: bindingText, connectionId: bindingText,
  connectionScope: bindingText, hostAccountId: bindingText, conversationId: bindingText,
  conversationKind: z.enum(["direct", "group"]),
  executionBinding: z.object({ epoch: z.number().int().nonnegative(), mode: z.enum(["none", "mcp", "mcp_shared_only", "account"]), shareSourceAccountId: bindingText.nullable() }).strict().optional(),
  recipient: z.object({ clientId: bindingText, corpId: bindingText, subjectKind: z.enum(["staff", "open"]), subjectId: bindingText, displayName: z.string().max(256) }).strict(),
  agentId: bindingText, ownerAccountId: bindingText,
} as const;

/** Execution authority captured at creation, never derived from a later delivery edit. */
export const scheduleExecutionSourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("personal") }).strict(),
  z.object({ kind: z.literal("conversation"), ...scheduleChannelBindingShape, bindingEpoch: z.number().int().nonnegative().optional() }).strict(),
]);
export type ScheduleExecutionSource = z.infer<typeof scheduleExecutionSourceSchema>;
export type ScheduleConversationSource = Extract<ScheduleExecutionSource, { kind: "conversation" }>;

/** Drop all delivery-only fields when capturing the initial authenticated binding. */
export function executionSourceFromBinding(binding: ScheduleConversationSource): ScheduleConversationSource {
  return scheduleExecutionSourceSchema.options[1].strip().parse(binding);
}

export const SCHEDULE_EXECUTION_SOURCE_SCHEMA = `
ALTER TABLE personal_schedules ADD COLUMN execution_source_json TEXT;
ALTER TABLE personal_schedule_runs ADD COLUMN execution_source_json TEXT;
`;

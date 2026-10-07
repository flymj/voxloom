import { z } from "zod";

export type SelfOperation = "describe";
export interface SelfExecutionPort {
  invoke(operation: SelfOperation, args: Record<string, unknown>, context: {
    signal: AbortSignal; deadlineAt: number | null;
  }): Promise<Record<string, unknown>>;
}

export const SELF_ERROR_CODES = [
  "self_invalid_input", "self_not_owner", "self_scheduled_run", "self_stale_revision", "self_model_unavailable",
  "self_unavailable", "self_cancelled", "self_timed_out", "self_failed",
] as const;
export type SelfErrorCode = (typeof SELF_ERROR_CODES)[number];

/** Fixed codes only: never attach causes, paths or identifiers. */
export class SelfExecutionError extends Error {
  constructor(readonly code: SelfErrorCode) { super(code); this.name = "SelfExecutionError"; }
}

export const selfDescribeArgsSchema = z.object({}).strict();
export const selfInvocationSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("describe"), args: selfDescribeArgsSchema }).strict(),
]);

export const SELF_RESULT_MAX_BYTES = 16_384;
const short = z.string().max(400);
export const selfDescribeResultSchema = z.object({
  agent: z.object({
    display_name: short, agent_id: short, revision: z.number().int().min(1),
    ownership: z.enum(["owner", "shared"]), owner_display_name: short.nullable(),
  }).strict(),
  model: z.object({ model_id: short, thinking_effort: short.nullable() }).strict(),
  skills: z.object({ enabled: z.array(short).max(256), default_provider: z.boolean() }).strict(),
  resources: z.object({ knowledge_bases: z.number().int().min(0), knowledge_attached: z.boolean(), machines_available: z.boolean() }).strict(),
  source: z.object({ provider: z.enum(["web", "dingtalk", "routine"]) }).strict(),
  available_operations: z.array(short).max(64),
  unavailable: z.array(z.object({ op: short, code: z.enum(SELF_ERROR_CODES) }).strict()).max(64),
}).strict().refine(value => Buffer.byteLength(JSON.stringify(value), "utf8") <= SELF_RESULT_MAX_BYTES, "self_result_too_large");
export const selfResultSchema = selfDescribeResultSchema;
export type SelfDescribeResult = z.output<typeof selfDescribeResultSchema>;

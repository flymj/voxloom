import { z } from "zod";
import { agentCreateObjectSchema } from "../../domain.ts";

export type SelfOperation = "describe" | "update_config";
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
  constructor(readonly code: SelfErrorCode, readonly details?: { current_revision?: number }) { super(code); this.name = "SelfExecutionError"; }
}

export const selfDescribeArgsSchema = z.object({}).strict();
/** Only these Agent fields may be changed by the Agent itself; every other key is rejected. */
export const SELF_CONFIG_KEYS = ["displayName", "serviceProfile", "instructions", "modelId", "thinkingEffort", "knowloomKbs"] as const;
export const selfConfigPatchSchema = agentCreateObjectSchema
  .pick({ displayName: true, serviceProfile: true, instructions: true, modelId: true, thinkingEffort: true, knowloomKbs: true })
  .partial().strict()
  .refine(value => Object.values(value).some(entry => entry !== undefined), "empty_patch");
export const selfUpdateConfigArgsSchema = z.object({
  expected_revision: z.number().int().positive(),
  patch: selfConfigPatchSchema,
}).strict();
export type SelfConfigPatch = z.output<typeof selfConfigPatchSchema>;
export const selfInvocationSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("describe"), args: selfDescribeArgsSchema }).strict(),
  z.object({ operation: z.literal("update_config"), args: selfUpdateConfigArgsSchema }).strict(),
]);

export const SELF_RESULT_MAX_BYTES = 16_384;
const short = z.string().max(400);
export const selfDescribeResultSchema = z.object({
  agent: z.object({
    display_name: short, agent_id: short, revision: z.number().int().min(1),
    ownership: z.enum(["owner", "shared"]), owner_display_name: short.nullable(),
    /** Present only after this run applied an update_config; the run itself stays on `revision`. */
    latest_revision: z.number().int().min(1).optional(),
  }).strict(),
  model: z.object({ model_id: short, thinking_effort: short.nullable() }).strict(),
  skills: z.object({ enabled: z.array(short).max(256), default_provider: z.boolean() }).strict(),
  resources: z.object({ knowledge_bases: z.number().int().min(0), knowledge_attached: z.boolean(), machines_available: z.boolean() }).strict(),
  source: z.object({ provider: z.enum(["web", "dingtalk", "routine"]) }).strict(),
  available_operations: z.array(short).max(64),
  unavailable: z.array(z.object({ op: short, code: z.enum(SELF_ERROR_CODES) }).strict()).max(64),
}).strict().refine(value => Buffer.byteLength(JSON.stringify(value), "utf8") <= SELF_RESULT_MAX_BYTES, "self_result_too_large");
export const selfUpdateConfigResultSchema = z.object({
  agent_revision: z.number().int().min(1),
  effective: z.literal("future_run"),
  changed: z.array(z.enum(SELF_CONFIG_KEYS)).min(1).max(SELF_CONFIG_KEYS.length),
}).strict();
export const selfResultSchema = z.union([selfDescribeResultSchema, selfUpdateConfigResultSchema]);
export type SelfUpdateConfigResult = z.output<typeof selfUpdateConfigResultSchema>;
export type SelfDescribeResult = z.output<typeof selfDescribeResultSchema>;

export type SkillsOperation = "info" | "list" | "install" | "enable";
export const SKILLS_OPERATIONS = ["info", "list", "install", "enable"] as const;
/** The Runtime's own host_skills.* tools, forwarded by the parent to the owner's worker. */
export interface SkillsExecutionPort {
  invoke(operation: SkillsOperation, args: Record<string, unknown>, context: {
    signal: AbortSignal; deadlineAt: number | null; runId: string; callId: string;
  }): Promise<Record<string, unknown>>;
}
export const SKILLS_RESULT_MAX_BYTES = 65_536;
export const skillsResultSchema = z.record(z.string(), z.unknown())
  .refine(value => Buffer.byteLength(JSON.stringify(value), "utf8") <= SKILLS_RESULT_MAX_BYTES, "skills_result_too_large");

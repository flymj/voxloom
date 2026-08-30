import { z } from "zod";

import type { CodingExecutionMode } from "../domain.ts";

export const INTAKE_CONFIDENCE_THRESHOLD = 0.8;

const boundedText = (maximum: number) =>
  z
    .string()
    .trim()
    .min(1)
    .refine((value) => Array.from(value).length <= maximum)
    .refine((value) => !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(value));

const codingTaskBriefV1Schema = z
  .object({
    schemaVersion: z.literal("voxloom.coding-task-brief.v1"),
    intention: boundedText(500),
    steps: z.array(boundedText(240)).min(2).max(5),
    deliverables: z.array(boundedText(200)).max(5),
    source: z.literal("model"),
  })
  .strict();

const codingTaskBriefV2Schema = z
  .object({
    schemaVersion: z.literal("voxloom.coding-task-brief.v2"),
    intention: boundedText(500),
    steps: z.array(boundedText(240)).min(2).max(5),
    deliverables: z.array(boundedText(200)).max(5),
    assumptions: z.array(boundedText(240)).max(5),
    userVisibleScope: boundedText(500),
    source: z.literal("model"),
  })
  .strict();

export const codingTaskBriefSchema = z.union([
  codingTaskBriefV1Schema,
  codingTaskBriefV2Schema,
]);

const syncAnswerDecisionV1Schema = z
  .object({
    schemaVersion: z.literal("voxloom.intake-decision.v1"),
    status: z.literal("ready"),
    route: z.literal("sync_answer"),
    confidence: z.number().min(0).max(1),
    source: z.literal("model"),
  })
  .strict();

const syncAnswerDecisionV2Schema = syncAnswerDecisionV1Schema.extend({
  schemaVersion: z.literal("voxloom.intake-decision.v2"),
}).strict();

const codingTaskDecisionV1Schema = z
  .object({
    schemaVersion: z.literal("voxloom.intake-decision.v1"),
    status: z.literal("ready"),
    route: z.literal("coding_task"),
    confidence: z.number().min(0).max(1),
    requiresWrite: z.boolean(),
    brief: codingTaskBriefV1Schema,
    source: z.literal("model"),
  })
  .strict();

const codingTaskDecisionV2Schema = z
  .object({
    schemaVersion: z.literal("voxloom.intake-decision.v2"),
    status: z.literal("ready"),
    route: z.literal("coding_task"),
    confidence: z.number().min(0).max(1),
    requiresWrite: z.boolean(),
    brief: codingTaskBriefV2Schema,
    source: z.literal("model"),
  })
  .strict();

const clarificationDecisionV1Schema = z
  .object({
    schemaVersion: z.literal("voxloom.intake-decision.v1"),
    status: z.literal("clarification_required"),
    question: boundedText(500),
    source: z.literal("model"),
  })
  .strict();

const clarificationDecisionV2Schema = clarificationDecisionV1Schema.extend({
  schemaVersion: z.literal("voxloom.intake-decision.v2"),
}).strict();

const unifiedIntakeDecisionSchema = z.union([
  syncAnswerDecisionV1Schema,
  codingTaskDecisionV1Schema,
  clarificationDecisionV1Schema,
  syncAnswerDecisionV2Schema,
  codingTaskDecisionV2Schema,
  clarificationDecisionV2Schema,
]);

export type UnifiedIntakeDecision = z.infer<typeof unifiedIntakeDecisionSchema>;

export type EffectiveIntakeHandling =
  | "sync_answer"
  | "async_coding"
  | "foreground_coding"
  | "clarification";

export type IntakeFailureClass =
  | "timeout"
  | "runtime_failed"
  | "invalid_contract"
  | "low_confidence";

export interface UnifiedIntakeInput {
  correlationId: string;
  sessionScopeId: string;
  workspaceId: string;
  instructionRevision: number;
  modelId: string;
  message: string;
  currentTime?: number;
  capabilityPacks: readonly ("assistant" | "coding")[];
  codingWorkspace: { available: boolean; displayName: string };
  conversationContext?: ReadonlyArray<{
    direction: "inbound" | "assistant";
    actorDisplayName: string;
    text: string;
  }>;
}

export interface UnifiedIntakePort {
  resolveIntake(input: UnifiedIntakeInput): Promise<UnifiedIntakeDecision>;
}

export class IntakeContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IntakeContractError";
  }
}

export function parseUnifiedIntakeDecision(input: unknown): UnifiedIntakeDecision {
  return unifiedIntakeDecisionSchema.parse(input) as UnifiedIntakeDecision;
}

export function effectiveIntakeHandling(
  decision: UnifiedIntakeDecision,
  codingExecutionMode: CodingExecutionMode,
): EffectiveIntakeHandling {
  if (decision.status === "clarification_required") return "clarification";
  if (decision.route === "sync_answer") return "sync_answer";
  return codingExecutionMode === "background"
    ? "async_coding"
    : "foreground_coding";
}

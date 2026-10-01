import { z } from "zod";

import type { AgentDefinition, CodingExecutionMode } from "../domain.ts";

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
    spoken: boundedText(240).optional(),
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
    // True when answering needs the bound repository (read/grep/lsp). False
    // selects the tool-less unattended_read_only tier. Omitted is treated as
    // true so an old prompt never silently loses repository access.
    needsRepository: z.boolean().optional(),
    brief: codingTaskBriefV2Schema,
    source: z.literal("model"),
  })
  .strict();

const codingTaskDecisionV3Schema = codingTaskDecisionV2Schema.extend({
  schemaVersion: z.literal("voxloom.intake-decision.v3"),
  defaultRepositoryId: z.string().uuid(),
  repositories: z.array(z.object({
    codingWorkspaceId: z.string().uuid(),
    accessMode: z.enum(["read_only", "controlled_write"]),
  }).strict()).min(1).max(16),
}).strict().superRefine((value, context) => {
  const ids = value.repositories.map(item => item.codingWorkspaceId);
  if (new Set(ids).size !== ids.length || !ids.includes(value.defaultRepositoryId)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "repository selection must be unique and contain its default" });
  }
  if (value.needsRepository === false || value.requiresWrite !== value.repositories.some(item => item.accessMode === "controlled_write")) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "repository access must agree with the task authority" });
  }
});

const remoteDelegateDecisionV2Schema = z
  .object({
    schemaVersion: z.literal("voxloom.intake-decision.v2"),
    status: z.literal("ready"),
    route: z.literal("remote_delegate"),
    confidence: z.number().min(0).max(1),
    // Carried so a model that copies the coding_task shape still parses. The
    // router ignores the value: admitDelegated records requiresWrite false
    // because a remote delegate has no repository to write to.
    requiresWrite: z.boolean(),
    delegateAgentId: boundedText(200),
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
  codingTaskDecisionV3Schema,
  remoteDelegateDecisionV2Schema,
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

export interface RemoteDelegateRosterEntry {
  agentId: string;
  displayName: string;
  summary: string;
}

export interface RuntimeImageAttachment {
  mime: string;
  filename: string;
  dataBase64: string;
}

export interface RuntimeFileAttachment {
  filename: string;
  mime: string;
  sizeBytes: number;
  sha256: string;
  path: string;
}

export interface UnifiedIntakeInput {
  agentId?: string;
  inboxId?: string;
  installationId?: string;
  correlationId: string;
  sessionScopeId: string;
  workspaceId: string;
  instructionRevision: number;
  modelId: string;
  message: string;
  currentTime?: number;
  capabilityPacks: Readonly<AgentDefinition["capabilityPacks"]>;
  codingWorkspace: { available: boolean; displayName: string };
  repositories?: readonly {
    codingWorkspaceId: string;
    displayName: string;
    accessMode: "read_only" | "controlled_write";
    isDefault: boolean;
  }[];
  attachments?: ReadonlyArray<RuntimeImageAttachment>;
  conversationContext?: ReadonlyArray<{
    direction: "inbound" | "assistant";
    actorDisplayName: string;
    text: string;
  }>;
  remoteDelegates?: readonly RemoteDelegateRosterEntry[];
}

export interface UnifiedIntakePort {
  resolveIntake(input: UnifiedIntakeInput): Promise<UnifiedIntakeDecision>;
}

const INTAKE_DISCARDABLE_KEYS = new Set([
  "reasoning",
  "rationale",
  "thinking",
  "thought",
  "explanation",
  "commentary",
  "notes",
  "note",
  "comment",
  "analysis",
]);

function unwrapMarkdownFence(text: string): string {
  const fenced = /```[a-zA-Z]*[ \t]*\r?\n?([\s\S]*?)```/u.exec(text);
  return fenced?.[1] ?? text;
}

function firstBalancedJsonObject(text: string): string | null {
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === undefined) continue;
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === "\"") inString = false;
      continue;
    }
    if (character === "\"") inString = true;
    else if (character === "{") {
      if (depth === 0) start = index;
      depth += 1;
    } else if (character === "}") {
      depth -= 1;
      if (depth === 0 && start >= 0) return text.slice(start, index + 1);
      if (depth < 0) depth = 0;
    }
  }
  return null;
}

function normalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => normalizeJsonValue(entry));
  if (value === null || typeof value !== "object") return value;
  const normalized: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (INTAKE_DISCARDABLE_KEYS.has(key.trim().toLowerCase())) continue;
    normalized[key] = normalizeJsonValue(entry);
  }
  const confidence = normalized["confidence"];
  if (typeof confidence === "string" && confidence.trim() !== "") {
    const numeric = Number(confidence.trim());
    if (Number.isFinite(numeric)) normalized["confidence"] = numeric;
  }
  return normalized;
}

export class IntakeContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IntakeContractError";
  }
}

export function coerceUnifiedIntakePayload(input: unknown): unknown {
  if (typeof input !== "string") return input;
  const objectText = firstBalancedJsonObject(unwrapMarkdownFence(input))
    ?? firstBalancedJsonObject(input);
  if (objectText === null) {
    throw new IntakeContractError(
      "Runtime returned no JSON object in the unified intake decision",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(objectText);
  } catch (error) {
    throw new IntakeContractError(
      error instanceof Error
        ? `Runtime returned unparsable unified intake JSON: ${error.message}`
        : "Runtime returned unparsable unified intake JSON",
    );
  }
  return normalizeJsonValue(parsed);
}

export function parseUnifiedIntakeDecision(input: unknown): UnifiedIntakeDecision {
  return unifiedIntakeDecisionSchema.parse(
    coerceUnifiedIntakePayload(input),
  ) as UnifiedIntakeDecision;
}

export function effectiveIntakeHandling(
  decision: UnifiedIntakeDecision,
  codingExecutionMode: CodingExecutionMode,
): EffectiveIntakeHandling {
  if (decision.status === "clarification_required") return "clarification";
  if (decision.route === "sync_answer") return "sync_answer";
  // A delegation always runs in the background on the platform. Reading the
  // facade's own codingExecutionMode here would report foreground_coding for a
  // route that has no foreground path.
  if (decision.route === "remote_delegate") return "async_coding";
  return codingExecutionMode === "background"
    ? "async_coding"
    : "foreground_coding";
}

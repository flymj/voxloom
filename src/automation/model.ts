import { z } from "zod";
import { routineScheduleInputSchema, type RoutineSchedule } from "./schedule.ts";

export type RoutineOwner =
  | { kind: "operator" }
  | { kind: "conversation"; installationId: string; senderId: string; senderDisplayName: string };
export type RoutineDelivery =
  | { kind: "none" }
  | { kind: "conversation"; installationId: string }
  | { kind: "robot"; robotId: string };

export const routineOwnerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("operator") }).strict(),
  z.object({ kind: z.literal("conversation"), installationId: z.string().min(1), senderId: z.string().min(1), senderDisplayName: z.string() }).strict(),
]);
export const routineDeliverySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  z.object({ kind: z.literal("conversation"), installationId: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("robot"), robotId: z.string().min(1) }).strict(),
]);

export interface RoutineRunGrant {
  clientRequestId: string;
  agentId: string;
  agentRevision: number;
  installationId: string;
  senderId: string;
  senderDisplayName: string;
  requestText: string;
  createdAt: number;
}

export interface RoutineRequest {
  requestId: string;
  commandId: string;
  agentId: string;
  installationId: string;
  senderId: string;
  senderDisplayName: string;
  operation: "create" | "update" | "pause" | "resume" | "delete" | "run_now";
  payload: Record<string, unknown>;
  confirmCode: string;
  status: "pending" | "confirmed" | "cancelled" | "expired";
  createdAt: number;
  expiresAt: number;
  promptedAt: number | null;
  promptAttempts: number;
  nextPromptAt: number;
  result: { routineId: string; jobId?: string } | null;
}
export type RoutineRequestCreate = Pick<RoutineRequest, "commandId" | "agentId" | "installationId" | "senderId" | "senderDisplayName" | "operation" | "payload" | "confirmCode" | "expiresAt"> & { now: number; requestId?: string };

const labelSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*$/);

export const labelsSchema = z
  .array(labelSchema)
  .max(64)
  .transform((items) => [...new Set(items)].sort());

export const executionNodeCreateSchema = z
  .object({
    displayName: z.string().trim().min(1).max(120),
    labels: labelsSchema.default([]),
    maxConcurrentRuns: z.number().int().positive().max(1_000).default(1),
  })
  .strict();

export const workspacePoolCreateSchema = z
  .object({
    nodeId: z.string().trim().min(1).max(200),
    displayName: z.string().trim().min(1).max(120),
    rootPath: z.string().trim().min(1).max(4_096),
    labels: labelsSchema.default([]),
    maxConcurrentLeases: z.number().int().positive().max(1_000).default(1),
  })
  .strict();

export const routineCreateSchema = z
  .object({
    displayName: z.string().trim().min(1).max(120),
    agentId: z.string().uuid(),
    message: z.string().trim().min(1).max(64_000),
    everySeconds: z.number().int().positive().max(365 * 24 * 60 * 60),
    workspacePoolId: z.string().uuid().nullable().default(null),
    firstRunAt: z.number().int().nonnegative(),
    schedule: routineScheduleInputSchema.optional(),
    owner: routineOwnerSchema.optional(),
    delivery: routineDeliverySchema.optional(),
    // Allow the run to write the Agent's working directories (default off).
    workspaceWrite: z.boolean().default(false),
  })
  .strict();

export type ExecutionNodeCreate = z.output<typeof executionNodeCreateSchema>;
export type WorkspacePoolCreate = z.output<typeof workspacePoolCreateSchema>;
export type RoutineCreate = z.output<typeof routineCreateSchema>;
export type RoutineCreateInput = z.input<typeof routineCreateSchema>;

export interface ExecutionNode extends ExecutionNodeCreate {
  nodeId: string;
  local: boolean;
  enabled: boolean;
  revision: number;
  lastHeartbeatAt: number;
}

export interface WorkspacePool extends WorkspacePoolCreate {
  workspacePoolId: string;
  enabled: boolean;
  revision: number;
}

export interface Routine {
  routineId: string;
  displayName: string;
  agentId: string;
  message: string;
  messageTruncated?: boolean;
  everySeconds: number;
  workspacePoolId: string | null;
  enabled: boolean;
  revision: number;
  nextRunAt: number;
  lastEnqueuedAt: number | null;
  schedule: RoutineSchedule | null;
  owner: RoutineOwner;
  delivery: RoutineDelivery;
  workspaceWrite: boolean;
  deletedAt: number | null;
}

export type AutomationJobStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export interface AutomationJob {
  jobId: string;
  routineId: string;
  routineRevision: number;
  agentId: string;
  agentRevision: number;
  message: string;
  messageTruncated?: boolean;
  errorTextTruncated?: boolean;
  requestedWorkspacePoolId: string | null;
  delivery: RoutineDelivery;
  deliveryAnnouncementId: string;
  deliveryError: string;
  status: AutomationJobStatus;
  revision: number;
  attemptCount: number;
  leaseOwner: string | null;
  leaseUntil: number | null;
  scheduledFor: number;
  availableAt: number;
  resultText: string;
  errorText: string;
  createdAt: number;
  startedAt: number | null;
  completedAt: number | null;
  updatedAt: number;
}

export interface ResourceLease {
  leaseId: string;
  jobId: string;
  nodeId: string;
  workspacePoolId: string;
  allocationId: string;
  allocationPath: string;
  leaseOwner: string;
  leaseUntil: number;
  state: "active" | "released" | "expired";
  createdAt: number;
  updatedAt: number;
}

export interface ClaimedAutomationJob {
  job: AutomationJob;
  lease: ResourceLease;
}

export interface ResourcePlan {
  jobId: string;
  runnable: boolean;
  reason: string;
  nodeId: string | null;
  workspacePoolId: string | null;
}

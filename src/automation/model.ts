import { z } from "zod";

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
  })
  .strict();

export type ExecutionNodeCreate = z.output<typeof executionNodeCreateSchema>;
export type WorkspacePoolCreate = z.output<typeof workspacePoolCreateSchema>;
export type RoutineCreate = z.output<typeof routineCreateSchema>;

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
  everySeconds: number;
  workspacePoolId: string | null;
  enabled: boolean;
  revision: number;
  nextRunAt: number;
  lastEnqueuedAt: number | null;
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
  requestedWorkspacePoolId: string | null;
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

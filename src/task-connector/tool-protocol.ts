import { z } from "zod";

/**
 * Host tool `task_connector.*`: an ordinary Agent run asks the host to create a task in an external task system.
 * The tool never calls the external system; it calls a host port which records the create as an outbound operation.
 */
export const TASK_CONNECTOR_PROVIDER_ID = "voxloom.task-connector";
export const TASK_CONNECTOR_NAMESPACE = "task_connector";
export const TASK_CONNECTOR_OPERATIONS = ["create_task", "list_targets"] as const;
export type TaskConnectorOperation = typeof TASK_CONNECTOR_OPERATIONS[number];

export const TASK_CONNECTOR_ERROR_CODES = [
  "task_connector_invalid_input", "task_connector_unavailable", "task_connector_cancelled",
  "task_connector_timed_out", "task_connector_failed",
] as const;
export type TaskConnectorErrorCode = typeof TASK_CONNECTOR_ERROR_CODES[number];
export class TaskConnectorToolError extends Error { constructor(readonly code: TaskConnectorErrorCode) { super(code); } }

const nonBlank = (max: number) => z.string().min(1).max(max).refine(s => s.trim().length > 0);

export const taskConnectorArgsSchemas = {
  create_task: z.object({ title: nonBlank(200), body: nonBlank(8000), target: z.string().min(1).max(128).optional() }).strict(),
  list_targets: z.object({}).strict(),
} as const;

export const taskConnectorResultSchema = z.record(z.string(), z.unknown()).refine(x => {
  try { return Buffer.byteLength(JSON.stringify(x)) <= 65536; } catch { return false; }
});

export interface TaskConnectorToolPort {
  invoke(operation: string, args: Record<string, unknown>, context: { toolCallId: string; signal: AbortSignal; deadlineAt: number | null }): Promise<Record<string, unknown>>;
}

/** What the service needs from the task-connector runtime (implemented by the lead in src/task-connector/runtime.ts). */
export interface TaskConnectorCreatePort {
  /** Instance ids this account's Agent runs may create tasks through (empty → the tool is not offered). */
  targets(userId: string): { id: string; connector: string }[];
  create(input: { target: string | null; title: string; body: string; requester: { userId: string; agentId: string; requestId: string; toolCallId: string } }): Promise<
    | { status: "created"; taskId: string; externalId: string; url: string | null }
    | { status: "pending" | "unknown"; taskId: string; message: string }
    | { status: "refused"; code: string; message: string }>;
}

export const taskConnectorDescriptions: Record<TaskConnectorOperation, string> = {
  create_task: "在外部任务系统创建一条任务。创建由宿主记录并执行；返回 created 表示已创建，pending/unknown 表示宿主仍在核对结果，此时不要为同一件事再次调用本工具（同一次调用的重试是幂等的，新的调用可能造成重复），只需把状态如实告诉用户。refused 表示被拒绝，如实转述原因。",
  list_targets: "列出可创建任务的外部任务系统实例；只有一个可用实例时 create_task 可省略 target。",
};

export const taskConnectorParameters: Record<TaskConnectorOperation, Record<string, unknown>> = {
  create_task: { type: "object", properties: { title: { type: "string", minLength: 1, maxLength: 200 }, body: { type: "string", minLength: 1, maxLength: 8000 }, target: { type: "string", minLength: 1, maxLength: 128 } }, required: ["title", "body"], additionalProperties: false },
  list_targets: { type: "object", properties: {}, additionalProperties: false },
};

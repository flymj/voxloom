import { inProcess } from "@aerie/agent-core";
import {
  TASK_CONNECTOR_ERROR_CODES, TASK_CONNECTOR_NAMESPACE, TASK_CONNECTOR_OPERATIONS, TASK_CONNECTOR_PROVIDER_ID,
  taskConnectorArgsSchemas, taskConnectorDescriptions, taskConnectorParameters, taskConnectorResultSchema,
  type TaskConnectorErrorCode, type TaskConnectorOperation,
} from "../task-connector/tool-protocol.ts";

export interface TaskConnectorCapabilityRun { runRef: string; personal: unknown | null; taskConnectorEnabled: boolean; taskConnectorBinding: inProcess.HostCapabilityBinding | null; final: boolean; cancelled: boolean; deadlineAt: number | null }

export function taskConnectorBindingForDispatch(input: { enabled: boolean; personal: unknown | null; clientRequestId: string; instructionRevision: number }): inProcess.HostCapabilityBinding | null {
  if (!input.enabled || input.personal === null || !Number.isSafeInteger(input.instructionRevision) || input.instructionRevision < 1) return null;
  return { schema_version: "flyclaw.runtime.host-capability-binding.v1", subject_id: `voxloom.personal:${input.clientRequestId}`, subject_revision: input.instructionRevision, grants: [{ provider_id: TASK_CONNECTOR_PROVIDER_ID, operations: [...TASK_CONNECTOR_OPERATIONS] }] };
}

function refusal(code: TaskConnectorErrorCode) { return new inProcess.HostCapabilityError(code, code); }

export function createTaskConnectorCapabilityProvider(options: {
  runForClientRequestId(id: string): TaskConnectorCapabilityRun | undefined;
  invoke(runRef: string, operation: TaskConnectorOperation, args: Record<string, unknown>, context: { toolCallId: string; signal: AbortSignal; deadlineAt: number | null }): Promise<Record<string, unknown>>;
}): inProcess.HostCapabilityProvider {
  return {
    provider_id: TASK_CONNECTOR_PROVIDER_ID, revision: "1", namespace: TASK_CONNECTOR_NAMESPACE,
    operations: Object.fromEntries(TASK_CONNECTOR_OPERATIONS.map(op => [op, { description: taskConnectorDescriptions[op], parameters: taskConnectorParameters[op] }])),
    async invoke(context, operation, args) {
      if (context.signal.aborted) throw refusal("task_connector_cancelled");
      const current = options.runForClientRequestId(context.client_request_id);
      const origin = options.runForClientRequestId(context.origin_client_request_id || context.client_request_id);
      const record = origin ?? current;
      if (!record || !origin || (current !== undefined && current !== origin) || context.provider_id !== TASK_CONNECTOR_PROVIDER_ID || record.personal === null || !record.taskConnectorEnabled || record.final || !record.taskConnectorBinding
        || record.taskConnectorBinding.subject_id !== context.subject_id || record.taskConnectorBinding.subject_revision !== context.subject_revision
        || !record.taskConnectorBinding.grants.some(g => g.provider_id === TASK_CONNECTOR_PROVIDER_ID && g.operations.includes(operation))) throw refusal("task_connector_unavailable");
      if (record.cancelled) throw refusal("task_connector_cancelled");
      if (record.deadlineAt !== null && record.deadlineAt <= Date.now()) throw refusal("task_connector_timed_out");
      if (!(TASK_CONNECTOR_OPERATIONS as readonly string[]).includes(operation)) throw refusal("task_connector_invalid_input");
      const op = operation as TaskConnectorOperation;
      const parsed = taskConnectorArgsSchemas[op].safeParse(args);
      if (!parsed.success) throw refusal("task_connector_invalid_input");
      try {
        const result = await options.invoke(record.runRef, op, parsed.data, { toolCallId: context.call_id, signal: context.signal, deadlineAt: record.deadlineAt });
        if (context.signal.aborted || record.cancelled) throw refusal("task_connector_cancelled");
        const safe = taskConnectorResultSchema.safeParse(result);
        if (!safe.success) throw refusal("task_connector_failed");
        return safe.data;
      } catch (error) {
        if (error instanceof inProcess.HostCapabilityError) throw error;
        const code = typeof error === "object" && error !== null && "code" in error ? (error as { code: unknown }).code : undefined;
        if (typeof code === "string" && (TASK_CONNECTOR_ERROR_CODES as readonly string[]).includes(code)) throw refusal(code as TaskConnectorErrorCode);
        throw refusal("task_connector_failed");
      }
    },
  };
}

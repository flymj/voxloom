import { inProcess } from "@aerie/agent-core";
import {
  A2A_INBOX_ERROR_CODES, A2A_INBOX_NAMESPACE, A2A_INBOX_OPERATIONS, A2A_INBOX_PROVIDER_ID,
  a2aInboxArgsSchemas, a2aInboxDescriptions, a2aInboxParameters, a2aInboxResultSchema,
  type A2aInboxErrorCode, type A2aInboxOperation,
} from "../accounts/personal-tools/a2a-inbox.ts";

export interface A2aInboxCapabilityRun {
  runRef: string;
  personal: unknown | null;
  a2aInboxEnabled: boolean;
  a2aInboxBinding: inProcess.HostCapabilityBinding | null;
  final: boolean;
  cancelled: boolean;
  deadlineAt: number | null;
}

export function a2aInboxBindingForDispatch(input: {
  enabled: boolean;
  personal: unknown | null;
  clientRequestId: string;
  instructionRevision: number;
}): inProcess.HostCapabilityBinding | null {
  if (!input.enabled || input.personal === null || !Number.isSafeInteger(input.instructionRevision) || input.instructionRevision < 1) return null;
  return {
    schema_version: "flyclaw.runtime.host-capability-binding.v1",
    subject_id: `voxloom.personal:${input.clientRequestId}`,
    subject_revision: input.instructionRevision,
    grants: [{ provider_id: A2A_INBOX_PROVIDER_ID, operations: [...A2A_INBOX_OPERATIONS] }],
  };
}

function refusal(code: A2aInboxErrorCode) {
  return new inProcess.HostCapabilityError(code, code);
}

export function createA2aInboxCapabilityProvider(options: {
  runForClientRequestId(id: string): A2aInboxCapabilityRun | undefined;
  invoke(
    runRef: string,
    operation: A2aInboxOperation,
    args: Record<string, unknown>,
    context: { toolCallId: string; signal: AbortSignal; deadlineAt: number | null },
  ): Promise<Record<string, unknown>>;
}): inProcess.HostCapabilityProvider {
  return {
    provider_id: A2A_INBOX_PROVIDER_ID,
    revision: "1",
    namespace: A2A_INBOX_NAMESPACE,
    operations: Object.fromEntries(
      A2A_INBOX_OPERATIONS.map((op) => [op, { description: a2aInboxDescriptions[op], parameters: a2aInboxParameters[op] }]),
    ),
    async invoke(context, operation, args) {
      if (context.signal.aborted) throw refusal("a2a_inbox_cancelled");
      const current = options.runForClientRequestId(context.client_request_id);
      const origin = options.runForClientRequestId(context.origin_client_request_id || context.client_request_id);
      const record = origin ?? current;
      if (
        !record || !origin || (current !== undefined && current !== origin)
        || context.provider_id !== A2A_INBOX_PROVIDER_ID || record.personal === null
        || !record.a2aInboxEnabled || record.final || !record.a2aInboxBinding
        || record.a2aInboxBinding.subject_id !== context.subject_id
        || record.a2aInboxBinding.subject_revision !== context.subject_revision
        || !record.a2aInboxBinding.grants.some((g) => g.provider_id === A2A_INBOX_PROVIDER_ID && g.operations.includes(operation))
      ) throw refusal("a2a_inbox_unavailable");
      if (record.cancelled) throw refusal("a2a_inbox_cancelled");
      if (record.deadlineAt !== null && record.deadlineAt <= Date.now()) throw refusal("a2a_inbox_timed_out");
      if (!(A2A_INBOX_OPERATIONS as readonly string[]).includes(operation)) throw refusal("a2a_inbox_invalid_input");
      const op = operation as A2aInboxOperation;
      const parsed = a2aInboxArgsSchemas[op].safeParse(args);
      if (!parsed.success) throw refusal("a2a_inbox_invalid_input");
      try {
        const result = await options.invoke(record.runRef, op, parsed.data, { toolCallId: context.call_id, signal: context.signal, deadlineAt: record.deadlineAt });
        if (context.signal.aborted || record.cancelled) throw refusal("a2a_inbox_cancelled");
        const safe = a2aInboxResultSchema.safeParse(result);
        if (!safe.success) throw refusal("a2a_inbox_failed");
        return safe.data;
      } catch (error) {
        if (error instanceof inProcess.HostCapabilityError) throw error;
        const code = typeof error === "object" && error !== null && "code" in error ? (error as { code: unknown }).code : undefined;
        if (typeof code === "string" && (A2A_INBOX_ERROR_CODES as readonly string[]).includes(code)) throw refusal(code as A2aInboxErrorCode);
        throw refusal("a2a_inbox_failed");
      }
    },
  };
}

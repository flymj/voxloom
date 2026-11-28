import { inProcess } from "@aerie/agent-core";
import {
  IMAGEGEN_ERROR_CODES,
  IMAGEGEN_NAMESPACE,
  IMAGEGEN_OPERATIONS,
  IMAGEGEN_PROVIDER_ID,
  imagegenArgsSchemas,
  imagegenDescriptions,
  imagegenParameters,
  imagegenResultSchema,
  type ImagegenErrorCode,
  type ImagegenOperation,
} from "../accounts/personal-tools/imagegen-protocol.ts";

export interface ImagegenCapabilityRun {
  runRef: string;
  personal: unknown | null;
  imagegenEnabled: boolean;
  imagegenBinding: inProcess.HostCapabilityBinding | null;
  final: boolean;
  cancelled: boolean;
  deadlineAt: number | null;
}

export function imagegenBindingForDispatch(input: {
  enabled: boolean;
  personal: unknown | null;
  clientRequestId: string;
  instructionRevision: number;
}): inProcess.HostCapabilityBinding | null {
  if (!input.enabled || input.personal === null || !Number.isSafeInteger(input.instructionRevision) || input.instructionRevision < 1) {
    return null;
  }
  return {
    schema_version: "flyclaw.runtime.host-capability-binding.v1",
    subject_id: `voxloom.personal:${input.clientRequestId}`,
    subject_revision: input.instructionRevision,
    grants: [{ provider_id: IMAGEGEN_PROVIDER_ID, operations: [...IMAGEGEN_OPERATIONS] }],
  };
}

const MESSAGES: Record<ImagegenErrorCode, string> = {
  imagegen_invalid_input: "生图参数无效。",
  imagegen_unavailable: "本次运行不能使用生图功能。",
  imagegen_unconfigured: "尚未配置生图模型。请在「模型 → 图像生成」中配置 OpenAI、百炼或 Gemini 生图提供方。",
  imagegen_failed: "生图操作失败。",
  imagegen_cancelled: "生图操作已取消。",
  imagegen_timed_out: "生图操作超时。",
};

function refusal(code: ImagegenErrorCode): inProcess.HostCapabilityError {
  return new inProcess.HostCapabilityError(code, MESSAGES[code]);
}

export function createImagegenCapabilityProvider(options: {
  runForClientRequestId(id: string): ImagegenCapabilityRun | undefined;
  invoke(
    runRef: string,
    operation: ImagegenOperation,
    args: Record<string, unknown>,
    context: { toolCallId: string; signal: AbortSignal; deadlineAt: number | null },
  ): Promise<Record<string, unknown>>;
}): inProcess.HostCapabilityProvider {
  return {
    provider_id: IMAGEGEN_PROVIDER_ID,
    revision: "1",
    namespace: IMAGEGEN_NAMESPACE,
    operations: Object.fromEntries(
      IMAGEGEN_OPERATIONS.map((op) => [
        op,
        { description: imagegenDescriptions[op], parameters: imagegenParameters[op] },
      ]),
    ),
    async invoke(context, operation, args) {
      if (context.signal.aborted) throw refusal("imagegen_cancelled");
      const current = options.runForClientRequestId(context.client_request_id);
      const origin = options.runForClientRequestId(context.origin_client_request_id || context.client_request_id);
      const record = origin ?? current;
      if (
        !record ||
        !origin ||
        (current !== undefined && current !== origin) ||
        context.provider_id !== IMAGEGEN_PROVIDER_ID ||
        record.personal === null ||
        !record.imagegenEnabled ||
        record.final ||
        !record.imagegenBinding ||
        record.imagegenBinding.subject_id !== context.subject_id ||
        record.imagegenBinding.subject_revision !== context.subject_revision ||
        !record.imagegenBinding.grants.some(
          (g) => g.provider_id === IMAGEGEN_PROVIDER_ID && g.operations.includes(operation),
        )
      ) {
        throw refusal("imagegen_unavailable");
      }
      if (record.cancelled) throw refusal("imagegen_cancelled");
      if (record.deadlineAt !== null && record.deadlineAt <= Date.now()) throw refusal("imagegen_timed_out");
      if (!(IMAGEGEN_OPERATIONS as readonly string[]).includes(operation)) throw refusal("imagegen_invalid_input");
      const op = operation as ImagegenOperation;
      const parsed = imagegenArgsSchemas[op].safeParse(args);
      if (!parsed.success) throw refusal("imagegen_invalid_input");
      try {
        const result = await options.invoke(record.runRef, op, parsed.data, {
          toolCallId: context.call_id,
          signal: context.signal,
          deadlineAt: record.deadlineAt,
        });
        if (context.signal.aborted || record.cancelled) throw refusal("imagegen_cancelled");
        const safe = imagegenResultSchema.safeParse(result);
        if (!safe.success) throw refusal("imagegen_failed");
        return safe.data as Record<string, unknown>;
      } catch (error) {
        if (error instanceof inProcess.HostCapabilityError) throw error;
        const code = typeof error === "object" && error !== null && "code" in error ? (error as { code: unknown }).code : undefined;
        if (typeof code === "string" && (IMAGEGEN_ERROR_CODES as readonly string[]).includes(code)) {
          throw refusal(code as ImagegenErrorCode);
        }
        if (code === "link_aborted") throw refusal("imagegen_cancelled");
        if (code === "link_deadline_exceeded") throw refusal("imagegen_timed_out");
        if (code === "link_closed" || code === "link_method_unknown" || code === "link_not_ready" || code === "link_heartbeat_lost") {
          throw refusal("imagegen_unavailable");
        }
        throw refusal("imagegen_failed");
      }
    },
  };
}

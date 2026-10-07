import { inProcess } from "@aerie/agent-core";
import {
  SELF_ERROR_CODES, selfInvocationSchema, selfResultSchema,
  type SelfErrorCode, type SelfOperation,
} from "../accounts/personal-tools/self-protocol.ts";

export const SELF_PROVIDER_ID = "voxloom.agent-self";
export const SELF_INSTRUCTION = "你可以调用 agent_self.describe 查看自己当前的配置、模型、技能、所有权以及可用的自我管理操作；先读「关于你自己」，不确定时再调用。";

const messages: Record<SelfErrorCode, string> = {
  self_invalid_input: "自我管理操作的参数无效。",
  self_not_owner: "这是共享 Agent，只有它的所有者才能修改它的配置。",
  self_scheduled_run: "定时触发的运行不能修改自己。",
  self_stale_revision: "Agent 配置已被更新，请重新调用 agent_self.describe 后再试。",
  self_model_unavailable: "所选模型当前不可用。",
  self_unavailable: "自我管理在本次运行中不可用。",
  self_cancelled: "自我管理操作已取消。",
  self_timed_out: "自我管理操作超时。",
  self_failed: "自我管理操作失败。",
};
function refusal(code: SelfErrorCode): inProcess.HostCapabilityError {
  return new inProcess.HostCapabilityError(code, messages[code]);
}

export interface SelfCapabilityRun {
  runRef: string;
  personal: unknown | null;
  selfEnabled: boolean;
  deadlineAt: number;
  final: boolean;
  cancelled: boolean;
  selfBinding: inProcess.HostCapabilityBinding | null;
}
export interface SelfCapabilityOptions {
  runForClientRequestId(id: string): SelfCapabilityRun | undefined;
  invoke(runRef: string, operation: SelfOperation, args: Record<string, unknown>, context: {
    signal: AbortSignal; deadlineAt: number | null;
  }): Promise<Record<string, unknown>>;
}
export function selfBindingForDispatch(input: {
  enabled: boolean; personal: unknown | null; clientRequestId: string; instructionRevision: number;
}): inProcess.HostCapabilityBinding | null {
  if (!input.enabled || input.personal === null || !Number.isSafeInteger(input.instructionRevision) || input.instructionRevision < 1) return null;
  return {
    schema_version: "flyclaw.runtime.host-capability-binding.v1",
    subject_id: `voxloom.personal:${input.clientRequestId}`, subject_revision: input.instructionRevision,
    grants: [{ provider_id: SELF_PROVIDER_ID, operations: ["describe"] }],
  };
}

export function createSelfCapabilityProvider(options: SelfCapabilityOptions): inProcess.HostCapabilityProvider {
  return {
    provider_id: SELF_PROVIDER_ID, revision: "1", namespace: "agent_self",
    operations: {
      describe: {
        description: "返回你自己当前的配置：名称、版本、所有权、模型、技能、资源、任务来源，以及可用与不可用的自我管理操作。不接受任何参数；身份由系统确定。",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
    },
    async invoke(context, operation, args) {
      if (context.signal.aborted) throw refusal("self_cancelled");
      const current = options.runForClientRequestId(context.client_request_id);
      const originId = context.origin_client_request_id || context.client_request_id;
      const origin = options.runForClientRequestId(originId);
      const record = origin ?? current;
      if (!record || !origin || (current !== undefined && current !== origin) || context.provider_id !== SELF_PROVIDER_ID ||
        record.personal === null || !record.selfEnabled || record.final || record.selfBinding === null ||
        record.selfBinding.subject_id !== context.subject_id || record.selfBinding.subject_revision !== context.subject_revision) {
        throw refusal("self_unavailable");
      }
      if (record.cancelled) throw refusal("self_cancelled");
      if (record.deadlineAt <= Date.now()) throw refusal("self_timed_out");
      const invocation = selfInvocationSchema.safeParse({ operation, args });
      if (!invocation.success) throw refusal("self_invalid_input");
      if (!record.selfBinding.grants.some(grant => grant.provider_id === SELF_PROVIDER_ID && grant.operations.includes(operation))) throw refusal("self_unavailable");
      try {
        const result = await options.invoke(record.runRef, invocation.data.operation, invocation.data.args, { signal: context.signal, deadlineAt: record.deadlineAt });
        if (context.signal.aborted || record.cancelled) throw refusal("self_cancelled");
        const safe = selfResultSchema.safeParse(result);
        if (!safe.success) throw refusal("self_failed");
        return safe.data;
      } catch (error) {
        if (context.signal.aborted || record.cancelled) throw refusal("self_cancelled");
        if (error instanceof inProcess.HostCapabilityError) throw error;
        const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
        if (typeof code === "string" && (SELF_ERROR_CODES as readonly string[]).includes(code)) throw refusal(code as SelfErrorCode);
        if (code === "link_aborted") throw refusal("self_cancelled");
        if (code === "link_deadline_exceeded") throw refusal("self_timed_out");
        if (code === "link_closed" || code === "link_method_unknown" || code === "link_not_ready" || code === "link_heartbeat_lost") throw refusal("self_unavailable");
        throw refusal("self_failed");
      }
    },
  };
}

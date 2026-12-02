import { inProcess } from "@aerie/agent-core";
import {
  AGENT_CALL_ERROR_CODES, AGENT_CALL_LIMITS, AGENT_CALL_NAMESPACE, AGENT_CALL_OPERATIONS, AGENT_CALL_PROVIDER_ID,
  agentCallInvocationSchema, agentCallResultSchemaFor, type AgentCallErrorCode, type AgentCallOperation,
} from "../accounts/personal-tools/agent-call-protocol.ts";

const messages: Record<AgentCallErrorCode, string> = {
  agent_call_invalid_input: "调用其他 Agent 的参数无效。",
  agent_call_unavailable: "本次运行不能调用其他 Agent。",
  agent_call_target_unavailable: "目标 Agent 不存在或当前不可调用。",
  agent_call_not_permitted: "你没有权限调用该 Agent。",
  agent_call_depth_exceeded: "调用层级已达上限，不能再向下调用其他 Agent。",
  agent_call_budget_exceeded: "调用次数或总预算已用完，不能再调用其他 Agent。",
  agent_call_cycle: "该 Agent 已在本次调用链中，不能循环调用。",
  agent_call_unknown_call: "找不到这次调用，请检查 call_id。",
  agent_call_not_waiting: "这次调用当前没有在等待你的回答。",
  agent_call_cancelled: "对其他 Agent 的调用已取消。",
  agent_call_timed_out: "对其他 Agent 的调用超时。",
  agent_call_failed: "对其他 Agent 的调用失败。",
  agent_call_artifact_too_large: "文件太大，无法发送给外部 Agent（未配置公网地址时最大 8 MiB）。",
  agent_call_target_changed: "成员配置已更新，目标不可用，请发起新任务。",
  agent_call_detached_unavailable: "这次对话不支持后台派发，请去掉 detached 改用普通调用。",
  agent_call_detached_limit: "后台派发数量已达上限，请等待已有的后台任务结束或先取消一个。",
  feature_disabled: "该功能未在本构建中启用（VOXLOOM_FEATURES）。",
};
export function agentCallRefusalMessage(code: AgentCallErrorCode): string { return messages[code]; }
function refusal(code: AgentCallErrorCode): inProcess.HostCapabilityError {
  return new inProcess.HostCapabilityError(code, messages[code]);
}

export interface AgentCallCapabilityRun {
  runRef: string;
  personal: unknown | null;
  agentsEnabled: boolean;
  deadlineAt: number | null;
  final: boolean;
  cancelled: boolean;
  agentsBinding: inProcess.HostCapabilityBinding | null;
}
export interface AgentCallCapabilityOptions {
  runForClientRequestId(id: string): AgentCallCapabilityRun | undefined;
  invoke(runRef: string, operation: AgentCallOperation, args: Record<string, unknown>, context: {
    toolCallId: string; signal: AbortSignal; deadlineAt: number | null;
  }): Promise<Record<string, unknown>>;
}
export function agentCallBindingForDispatch(input: {
  enabled: boolean; personal: unknown | null; clientRequestId: string; instructionRevision: number;
}): inProcess.HostCapabilityBinding | null {
  if (!input.enabled || input.personal === null || !Number.isSafeInteger(input.instructionRevision) || input.instructionRevision < 1) return null;
  return {
    schema_version: "flyclaw.runtime.host-capability-binding.v1",
    // Same subject as the self and machine bindings so their grants merge into the one binding the Runtime accepts.
    subject_id: `voxloom.personal:${input.clientRequestId}`, subject_revision: input.instructionRevision,
    grants: [{ provider_id: AGENT_CALL_PROVIDER_ID, operations: [...AGENT_CALL_OPERATIONS] }],
  };
}

// The Runtime's schema validator has no "uuid" format; an explicit pattern is equivalent for these ids.
const UUID_PATTERN = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";
const target = {
  type: "object", additionalProperties: false, required: ["agent_id"],
  properties: { agent_id: { type: "string", minLength: 1, maxLength: 200 }, owner_account_id: { type: "string", pattern: UUID_PATTERN } },
} as const;
const message = { type: "string", minLength: 1, maxLength: AGENT_CALL_LIMITS.messageMaxChars } as const;
const waitSeconds = { type: "integer", minimum: 0, maximum: AGENT_CALL_LIMITS.maxWaitSeconds } as const;
const callId = { type: "string", pattern: UUID_PATTERN } as const;
const reply = { type: "string", enum: ["direct", "private"], description: "谁来回答用户。direct：对方的完整回答会作为它自己的消息直接展示给用户，你不要复述（用户要你转告、问一下、让某个 Agent 回答或聊天时用，应用内对话里是默认值）；private：对方的回答只交给你，由你向用户作答（用户明确要你自己的答案——总结、对比、合并、翻译、评判——或对方的输出只是你的中间输入时用）。" } as const;
// Structured hand-off and artifact revisions (from agent_artifacts) the callee may read; the parent enforces bounds and access.
const data = { type: "object" } as const;
const artifacts = { type: "array", maxItems: 32, items: { type: "string", pattern: UUID_PATTERN } } as const;

export function createAgentCallCapabilityProvider(options: AgentCallCapabilityOptions): inProcess.HostCapabilityProvider {
  return {
    provider_id: AGENT_CALL_PROVIDER_ID, revision: "1", namespace: AGENT_CALL_NAMESPACE,
    operations: {
      list: {
        description: "列出你当前可以调用的 Agent：agent_id、owner_account_id、名称、简介，以及填写过的擅长（strengths）、何时调用（when_to_call）和不适合的任务（not_for），有近期委派记录时还有一行 record。不接受任何参数；可调用范围由系统按你的身份和权限决定。结果带 omitted 时表示还有未列出的 Agent，用 find 查找。",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
      find: {
        description: "按任务描述在你可调用的 Agent 中找最合适的几位。query 写要完成的任务（1–500 字符，中英文均可）；limit 为返回数量（默认 5，最大 8）。每项带 score 和 matched（命中了名片的哪些字段，如 strengths、skills），按匹配度从高到低；没有匹配时返回空列表。范围与 list 相同，只是排序筛选，不调用模型。",
        parameters: { type: "object", additionalProperties: false, required: ["query"], properties: { query: { type: "string", minLength: 1, maxLength: 500 }, limit: { type: "integer", minimum: 1, maximum: 8 } } },
      },
      describe: {
        description: "查看一位你可调用的 Agent 的完整名片：专长、一句话介绍、简介、擅长、何时调用、不适合的任务、示例任务，以及它的技能、知识库、工具、单次运行时长上限和近 30 天的委派记录 record（没有则省略）。target 来自 list 或 find；不可调用的 Agent 与 call 一样被拒绝。",
        parameters: { type: "object", additionalProperties: false, required: ["target"], properties: { target } },
      },
      call: {
        description: "把一项明确的子任务交给另一个 Agent 并等待结果。target 来自 list；message 要写清范围和完成标准；wait_seconds 为最长等待秒数（默认 120，最大 600）；dry_run 为 true 时仅允许只读试运行并拦截记录写操作到 blocked_writes；reply 决定谁来回答用户（见参数说明）。返回 call_id 与 state：completed 时 result_text 是对方的答复，reply 为 direct 时它已作为对方自己的消息展示给用户（见 reply_note，不要复述）；still_waiting 为 true 表示尚未完成，请用 wait 继续等；input_required 时 question 是对方的问题，用 send_input 回答。",
        parameters: { type: "object", additionalProperties: false, required: ["target", "message"], properties: { target, message, data, artifacts, wait_seconds: waitSeconds, reply, dry_run: { type: "boolean" } } },
      },
      submit: {
        description: "把子任务交给另一个 Agent 但不等待，立即返回 call_id；之后用 get 或 wait 取结果。适合并行委派多个互不依赖的子任务。reply 决定谁来回答用户（见参数说明），direct 的回答在你用 get / wait 读到它完成时展示给用户（后台派发 detached 不能用 direct）。dry_run 为 true 时仅允许只读试运行并拦截写操作；detached 为 true 时是后台派发：本轮结束后子任务继续运行，完成或需要你回答时系统会以「系统通知」开启新的一轮告诉你；只用于用户不必等的长任务（先告知用户已转入后台再结束本轮），当前回答要用的结果不要后台派发；仅部分会话支持，同一会话最多 4 个，后台任务不能再后台派发。",
        parameters: { type: "object", additionalProperties: false, required: ["target", "message"], properties: { target, message, data, artifacts, detached: { type: "boolean" }, reply, dry_run: { type: "boolean" } } },
      },
      wait: {
        description: "继续等待一次之前的调用，最多 wait_seconds 秒（默认 120，最大 600）。返回当前 state；仍未完成时 still_waiting 为 true。",
        parameters: { type: "object", additionalProperties: false, required: ["call_id"], properties: { call_id: callId, wait_seconds: waitSeconds } },
      },
      get: {
        description: "不等待，立即查看一次之前调用的当前状态与已有结果。",
        parameters: { type: "object", additionalProperties: false, required: ["call_id"], properties: { call_id: callId } },
      },
      send_input: {
        description: "当某次调用处于 input_required 时，回答对方的问题并继续该调用；message 是你的回答，wait_seconds 为最长等待秒数。",
        parameters: { type: "object", additionalProperties: false, required: ["call_id", "message"], properties: { call_id: callId, message, data, artifacts, wait_seconds: waitSeconds } },
      },
      cancel: {
        description: "取消一次尚未结束的调用。已结束的调用不受影响，返回其最终状态。",
        parameters: { type: "object", additionalProperties: false, required: ["call_id"], properties: { call_id: callId } },
      },
    },
    async invoke(context, operation, args) {
      if (context.signal.aborted) throw refusal("agent_call_cancelled");
      const current = options.runForClientRequestId(context.client_request_id);
      const originId = context.origin_client_request_id || context.client_request_id;
      const origin = options.runForClientRequestId(originId);
      const record = origin ?? current;
      if (!record || !origin || (current !== undefined && current !== origin) || context.provider_id !== AGENT_CALL_PROVIDER_ID ||
        record.personal === null || !record.agentsEnabled || record.final || record.agentsBinding === null ||
        record.agentsBinding.subject_id !== context.subject_id || record.agentsBinding.subject_revision !== context.subject_revision) {
        throw refusal("agent_call_unavailable");
      }
      if (record.cancelled) throw refusal("agent_call_cancelled");
      if (record.deadlineAt !== null && record.deadlineAt <= Date.now()) throw refusal("agent_call_timed_out");
      const invocation = agentCallInvocationSchema.safeParse({ operation, args });
      if (!invocation.success) throw refusal("agent_call_invalid_input");
      if (!record.agentsBinding.grants.some(grant => grant.provider_id === AGENT_CALL_PROVIDER_ID && grant.operations.includes(operation))) throw refusal("agent_call_unavailable");
      try {
        const result = await options.invoke(record.runRef, invocation.data.operation, invocation.data.args, {
          toolCallId: context.call_id, signal: context.signal, deadlineAt: record.deadlineAt,
        });
        if (context.signal.aborted || record.cancelled) throw refusal("agent_call_cancelled");
        const safe = agentCallResultSchemaFor(invocation.data.operation).safeParse(result);
        if (!safe.success) throw refusal("agent_call_failed");
        return safe.data as Record<string, unknown>;
      } catch (error) {
        if (context.signal.aborted || record.cancelled) throw refusal("agent_call_cancelled");
        if (error instanceof inProcess.HostCapabilityError) throw error;
        const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
        if (typeof code === "string" && (AGENT_CALL_ERROR_CODES as readonly string[]).includes(code)) throw refusal(code as AgentCallErrorCode);
        if (code === "link_aborted") throw refusal("agent_call_cancelled");
        if (code === "link_deadline_exceeded") throw refusal("agent_call_timed_out");
        if (code === "link_closed" || code === "link_method_unknown" || code === "link_not_ready" || code === "link_heartbeat_lost") throw refusal("agent_call_unavailable");
        throw refusal("agent_call_failed");
      }
    },
  };
}

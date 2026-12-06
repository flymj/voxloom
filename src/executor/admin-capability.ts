import { inProcess } from "@aerie/agent-core";
import { chatControlNamespaces } from "../control/catalog.ts";
import { ADMIN_LINK_CODES, adminOutcomeSchema, CHAT_UPDATE_AGENT_KEYS, type AdminOutcome } from "../accounts/personal-tools/admin-protocol.ts";

/**
 * Runtime-reserved error codes (mirrors flyclaw-runtime host-capabilities.ts RUNTIME_ERROR_CODES).
 * Throwing a HostCapabilityError with one of these codes (or a `host_*` prefix) causes the Runtime
 * to replace both code and message with a generic `host_capability_failed`. Prefixing them with
 * `admin_` preserves the exact actionable error reason for the model without weakening the Runtime check.
 */
const RUNTIME_RESERVED_ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_arguments", "workspace_binding_required", "control_request_invalid", "host_control_replay_conflict",
  "host_capability_binding_invalid", "approval_required", "permission_denied", "denied", "cancelled",
  "tool_not_found", "unknown_tool", "internal_error",
]);
const VALID_CAPABILITY_ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/u;

export function safeAdminCapabilityErrorCode(code: string): string {
  const normalized = code.trim();
  if (RUNTIME_RESERVED_ERROR_CODES.has(normalized) || normalized.startsWith("host_")) {
    const prefixed = `admin_${normalized}`;
    return VALID_CAPABILITY_ERROR_CODE.test(prefixed) ? prefixed : "admin_error";
  }
  return VALID_CAPABILITY_ERROR_CODE.test(normalized) ? normalized : "admin_error";
}

function chatToolParameters(spec: ReturnType<typeof chatControlNamespaces>[number]["tools"][number]): Record<string, unknown> {
  if (spec.name !== "update_agent") return spec.inputSchema;
  const properties = Object.fromEntries(
    Object.entries(spec.inputSchema.properties).filter(([key]) => CHAT_UPDATE_AGENT_KEYS.has(key)),
  );
  const required = spec.inputSchema.required?.filter(key => CHAT_UPDATE_AGENT_KEYS.has(key));
  return {
    ...spec.inputSchema,
    properties,
    ...(required === undefined ? {} : { required }),
  };
}

export const ADMIN_PROVIDER_ID: string = chatControlNamespaces()[0]!.providerId;
export const ADMIN_INSTRUCTION = "voxloom_admin.*（Agent、模型、MCP 服务、持续任务）与 voxloom_knowledge.*（知识库与建库任务）以你的使用者本人账号执行，工具名与参数同 VoxLoom MCP；先读「关于你自己」里的账号管理一行确认可用范围。voxloom_operator.*（平台账号、账号组、渠道、平台会话与默认模型）只有平台 operator 账号的运行才有，同样先读「关于你自己」里的平台管理一行。不在列表里的管理工具（例如添加模型提供方）先用 voxloom_admin.search 查找，再用 voxloom_admin.invoke 调用。密钥（API key 等）永远不是参数，也不要让用户在对话里发送，由用户在应用或 Console 的确认表单里填写。写操作前先向用户确认意图。需要本人确认的变更：先在回复里说明为什么需要它、它会改什么，再调用工具；这次调用会一直等到本人确认（或确认超时）才返回，返回的 status（applied / rejected / expired / stale / failed / cancelled）才是真实结果，在此之前不要继续做依赖它的后续步骤，也不要重复提交。";

export interface AdminCapabilityRun {
  runRef: string;
  personal: unknown | null;
  adminEnabled: boolean;
  /** The run's account is a platform operator (decided by the parent at dispatch); grants voxloom_operator too. */
  adminOperatorEnabled: boolean;
  deadlineAt: number | null;
  final: boolean;
  cancelled: boolean;
  adminBinding: inProcess.HostCapabilityBinding | null;
}
export interface AdminCapabilityOptions {
  runForClientRequestId(id: string): AdminCapabilityRun | undefined;
  invoke(runRef: string, name: string, args: Record<string, unknown>, context: { signal: AbortSignal; deadlineAt: number | null }): Promise<AdminOutcome>;
}

const messages: Record<(typeof ADMIN_LINK_CODES)[number], string> = {
  admin_unavailable: "账号管理在本次运行中不可用。",
  admin_cancelled: "账号管理操作已取消。",
  admin_timed_out: "账号管理操作超时。",
};
const refusal = (code: keyof typeof messages) => new inProcess.HostCapabilityError(code, messages[code]);

export function adminBindingForDispatch(input: {
  enabled: boolean; operator: boolean; personal: unknown | null; clientRequestId: string; instructionRevision: number;
}): inProcess.HostCapabilityBinding | null {
  if (!input.enabled || input.personal === null || !Number.isSafeInteger(input.instructionRevision) || input.instructionRevision < 1) return null;
  return {
    schema_version: "flyclaw.runtime.host-capability-binding.v1",
    subject_id: `voxloom.personal:${input.clientRequestId}`, subject_revision: input.instructionRevision,
    grants: chatControlNamespaces()
      .map(group => ({ provider_id: group.providerId, operations: group.tools.filter(tool => tool.scope === "account" || input.operator).map(tool => tool.name) }))
      .filter(grant => grant.operations.length > 0),
  };
}

/** One provider per chat namespace: the Runtime caps a provider at 32 operations (CHAT_NAMESPACE_MAX_OPERATIONS); search and invoke are two of voxloom_admin's. */
export function createAdminCapabilityProviders(options: AdminCapabilityOptions): inProcess.HostCapabilityProvider[] {
  return chatControlNamespaces().map(group => createNamespaceProvider(options, group));
}

function createNamespaceProvider(options: AdminCapabilityOptions, group: ReturnType<typeof chatControlNamespaces>[number]): inProcess.HostCapabilityProvider {
  const providerId = group.providerId;
  return {
    provider_id: providerId, revision: "1", namespace: group.namespace,
    operations: Object.fromEntries(group.tools.map(spec => [spec.name, { description: spec.description, parameters: chatToolParameters(spec) }])),
    async invoke(context, operation, args) {
      if (context.signal.aborted) throw refusal("admin_cancelled");
      const current = options.runForClientRequestId(context.client_request_id);
      const originId = context.origin_client_request_id || context.client_request_id;
      const origin = options.runForClientRequestId(originId);
      const record = origin ?? current;
      if (!record || !origin || (current !== undefined && current !== origin) || context.provider_id !== providerId ||
        record.personal === null || !record.adminEnabled || record.final || record.adminBinding === null ||
        record.adminBinding.subject_id !== context.subject_id || record.adminBinding.subject_revision !== context.subject_revision) {
        throw refusal("admin_unavailable");
      }
      if (record.cancelled) throw refusal("admin_cancelled");
      if (record.deadlineAt !== null && record.deadlineAt <= Date.now()) throw refusal("admin_timed_out");
      if (!record.adminBinding.grants.some(grant => grant.provider_id === providerId && grant.operations.includes(operation))) throw refusal("admin_unavailable");
      if (typeof args !== "object" || args === null || Array.isArray(args)) throw new inProcess.HostCapabilityError("admin_invalid_arguments", "参数必须是对象。");
      try {
        const result = await options.invoke(record.runRef, operation, args as Record<string, unknown>, { signal: context.signal, deadlineAt: record.deadlineAt });
        if (context.signal.aborted || record.cancelled) throw refusal("admin_cancelled");
        const safe = adminOutcomeSchema.safeParse(result);
        if (!safe.success) throw refusal("admin_unavailable");
        if (safe.data.ok) return safe.data.payload;
        const details = safe.data.details === undefined ? "" : ` ${JSON.stringify(safe.data.details).slice(0, 400)}`;
        throw new inProcess.HostCapabilityError(safeAdminCapabilityErrorCode(safe.data.code), `${safe.data.message}${details}`);
      } catch (error) {
        if (error instanceof inProcess.HostCapabilityError) throw error;
        if (context.signal.aborted || record.cancelled) throw refusal("admin_cancelled");
        const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
        if (typeof code === "string" && (ADMIN_LINK_CODES as readonly string[]).includes(code)) throw refusal(code as keyof typeof messages);
        if (code === "link_aborted") throw refusal("admin_cancelled");
        if (code === "link_deadline_exceeded") throw refusal("admin_timed_out");
        throw refusal("admin_unavailable");
      }
    },
  };
}

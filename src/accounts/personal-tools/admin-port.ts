/**
 * Parent-side `voxloom_admin` executor: the control-plane tools of S1/S2 run as the run's own account, inside a chat.
 * Eligibility is checked by the caller (`adminRefusal`); this port re-checks that the run is still usable, validates the
 * chat surface, routes Agent-definition tools to the tenant and the rest to the control executor, and turns a
 * capability-widening update into an owner approval. It never throws.
 */
import { chatControlTools, parseAgentRef, TENANT_AGENT_TOOLS, type ControlPrincipal, type ToolOutcome } from "../../control/catalog.ts";
import { executeControlTool, type ControlContext } from "../../control/execute.ts";
import { MEMORY_TOOLS } from "../../control/memory-tools.ts";
import type { TenantToolClient } from "../../control/tenant-client.ts";
import {
  ADMIN_RESULT_MAX_BYTES, CHAT_UPDATE_AGENT_KEYS, CHAT_UPDATE_AGENT_REFUSAL, CHAT_UPDATE_TO_AGENT_FIELD, type AdminExecutionPort, type AdminOutcome,
} from "./admin-protocol.ts";
import { classifiedItems } from "./self-config.ts";
import type { FrozenSelfChange } from "./self-approvals.ts";
import { AWAITING_APPROVAL_MESSAGE } from "./self-protocol.ts";

export interface AdminReceiptFacts { tool: string; outcome: "applied" | "refused" | "awaiting_approval"; code?: string; agentId?: string; jobId?: string }
export interface AdminPortDeps {
  principal: ControlPrincipal;
  context: () => ControlContext | null;
  tenant: TenantToolClient | null;
  currentAgent: { ownerAccountId: string; agentId: string };
  usable: () => Promise<boolean>;
  /** Records an owner approval for `agentId` and returns the fixed host text the model may see. */
  confirm: (agentId: string, change: FrozenSelfChange) => Record<string, unknown>;
  receipt: (facts: AdminReceiptFacts) => void;
}

const fail = (code: string, message: string, details?: Record<string, unknown>): AdminOutcome => ({ ok: false, code, message, ...(details === undefined ? {} : { details }) });
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function createAdminPort(deps: AdminPortDeps): AdminExecutionPort {
  const specs = new Map(chatControlTools().map(spec => [spec.name, spec] as const));

  const run = async (name: string, rawArgs: Record<string, unknown>, signal: AbortSignal): Promise<AdminOutcome> => {
    const spec = specs.get(name);
    if (spec === undefined) return fail("unknown_tool", "未知的账号管理工具。");
    // Personal memory addresses the Agent that is answering unless the model names another one of the account's Agents.
    const args = MEMORY_TOOLS.has(name) && rawArgs.agentId === undefined ? { ...rawArgs, agentId: deps.currentAgent.agentId } : rawArgs;
    if (name === "update_agent") {
      if (Object.keys(args).some(key => !CHAT_UPDATE_AGENT_KEYS.has(key))) return fail("invalid_arguments", CHAT_UPDATE_AGENT_REFUSAL);
    }
    if (name === "delete_agent") {
      const ref = parseAgentRef(args.ref);
      if (ref !== null && ref.ownerAccountId === deps.currentAgent.ownerAccountId && ref.agentId === deps.currentAgent.agentId) {
        return fail("agent_in_use", "不能删除正在回答的这个 Agent；先停用它，换一个 Agent 再删除。");
      }
    }
    let outcome: ToolOutcome;
    if (TENANT_AGENT_TOOLS.has(name)) {
      if (deps.tenant === null) return fail("admin_unavailable", "账号管理在本次运行中不可用。");
      outcome = await deps.tenant.invoke(deps.principal, name, args);
    } else {
      const base = deps.context();
      if (base === null) return fail("admin_unavailable", "账号管理在本次运行中不可用。");
      const context: ControlContext = base.knowledgeJobs === undefined ? base : { ...base, knowledgeJobs: { ...base.knowledgeJobs, signal } };
      outcome = await executeControlTool(name, args, context);
    }
    const payload = outcome.payload;
    const code = outcome.isError && isRecord(payload) && typeof payload.code === "string" ? payload.code : undefined;
    const write = spec.effect !== "read";
    const idFacts = (): Pick<AdminReceiptFacts, "agentId" | "jobId"> => {
      const ref = parseAgentRef(args.ref);
      const agentId = ref?.agentId ?? (MEMORY_TOOLS.has(name) && typeof args.agentId === "string" ? args.agentId : undefined) ?? (!outcome.isError && isRecord(payload) && typeof payload.agentId === "string" ? payload.agentId
        : !outcome.isError && isRecord(payload) && isRecord(payload.agent) && typeof payload.agent.agentId === "string" ? payload.agent.agentId : undefined);
      const jobId = typeof args.jobId === "string" ? args.jobId : !outcome.isError && isRecord(payload) && typeof payload.jobId === "string" ? payload.jobId : undefined;
      return { ...(agentId === undefined ? {} : { agentId }), ...(jobId === undefined ? {} : { jobId }) };
    };
    // A widening update becomes an owner approval; the model gets fixed host text, never an approval id.
    if (code === "confirmation_required" && name === "update_agent" && isRecord(payload)) {
      const details = isRecord(payload.details) ? payload.details : {};
      const items = classifiedItems(details.items);
      const ref = parseAgentRef(args.ref);
      if (items !== null && items.some(item => item.tier === "confirm") && ref !== null && Number.isSafeInteger(args.expectedRevision)) {
        const patch: Record<string, unknown> = {};
        for (const [key, field] of Object.entries(CHAT_UPDATE_TO_AGENT_FIELD)) if (Object.hasOwn(args, key)) patch[field] = args[key];
        const needsApproval = [...new Set(items.filter(item => item.tier === "confirm").map(item => item.field))].slice(0, 16);
        deps.confirm(ref.agentId, { kind: "agent_config", expectedRevision: args.expectedRevision as number, patch, items });
        deps.receipt({ tool: name, outcome: "awaiting_approval", agentId: ref.agentId });
        return { ok: true, payload: { status: "awaiting_user_approval", effective: "after_user_approval", message: AWAITING_APPROVAL_MESSAGE, needsApproval } };
      }
    }
    if (outcome.isError) {
      const known = isRecord(payload) && code !== undefined;
      let message = known && typeof payload.message === "string" ? payload.message : "操作未能完成。";
      if (code === "confirmation_required" && name === "publish_agent") message = "扩大发布范围或开启匿名执行需要你本人在控制台或 CLI 确认。";
      const details = known && isRecord(payload.details) ? payload.details : undefined;
      if (write) deps.receipt({ tool: name, outcome: "refused", code: code ?? "internal_error", ...idFacts() });
      return fail(code ?? "internal_error", message, details);
    }
    const result: Record<string, unknown> = isRecord(payload) ? payload : { result: payload };
    if (write) deps.receipt({ tool: name, outcome: "applied", ...idFacts() });
    return { ok: true, payload: result };
  };

  return {
    async invoke(name, args, context) {
      try {
        if (!(await deps.usable())) return fail("admin_unavailable", "账号管理在本次运行中不可用。");
        if (context.signal.aborted) return fail("admin_cancelled", "账号管理操作已取消。");
        const result = await run(name, args, context.signal);
        // Oversize results are refused here so the link never carries them.
        if (result.ok && Buffer.byteLength(JSON.stringify(result.payload), "utf8") > ADMIN_RESULT_MAX_BYTES) {
          return fail("result_too_large", "结果过大，请缩小范围（例如按 ref 或 jobId 查询单项）后重试。");
        }
        return result;
      } catch {
        return fail("internal_error", "操作未能完成。");
      }
    },
  };
}

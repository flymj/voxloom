/**
 * Parent-side `voxloom_admin` executor: the control-plane tools of S1/S2 run as the run's own account, inside a chat.
 * Eligibility is checked by the caller (`adminRefusal`); this port re-checks that the run is still usable, validates the
 * chat surface, routes Agent-definition tools to the tenant and the rest to the control executor, and turns a
 * capability-widening update into an owner approval. It never throws.
 */
import { chatControlTools, chatOperatorTools, parseAgentRef, TENANT_AGENT_TOOLS, type ControlPrincipal, type ToolOutcome } from "../../control/catalog.ts";
import { executeControlTool, type ControlContext, type ControlProposal } from "../../control/execute.ts";
import { MEMORY_TOOLS } from "../../control/memory-tools.ts";
import type { TenantToolClient } from "../../control/tenant-client.ts";
import {
  ADMIN_RESULT_MAX_BYTES, CHAT_UPDATE_AGENT_KEYS, CHAT_UPDATE_AGENT_REFUSAL, CHAT_UPDATE_TO_AGENT_FIELD, type AdminExecutionPort, type AdminOutcome,
} from "./admin-protocol.ts";
import type { RuntimeFileAttachment } from "../../intake/intake-model.ts";
import { classifiedItems } from "./self-config.ts";
import type { FrozenSelfChange } from "./self-approvals.ts";
import { AWAITING_APPROVAL_MESSAGE } from "./self-protocol.ts";

export interface AdminReceiptFacts { tool: string; outcome: "applied" | "refused" | "awaiting_approval"; code?: string; agentId?: string; jobId?: string }
export interface AdminPortDeps {
  principal: ControlPrincipal;
  context: () => ControlContext | null;
  tenant: TenantToolClient | null;
  currentAgent: { ownerAccountId: string; agentId: string };
  /** Exact host-authorized current Agent in a private run; omitted for group/public contexts. Never grants access to the publisher's memory. */
  currentMemoryAgent?: ControlContext["currentMemoryAgent"];
  /** The run's own installation when it belongs to the principal's account; null otherwise (Workbench threads are not addressed this way). */
  currentInstallation?: { installationId: string } | null;
  /** The files the person attached to the message that started this run (host snapshots); empty when none. */
  currentFiles?: () => readonly RuntimeFileAttachment[];
  usable: () => Promise<boolean>;
  /** Records an owner approval for `agentId` and returns the fixed host text the model may see. */
  confirm: (agentId: string, change: FrozenSelfChange) => Record<string, unknown>;
  /** Records an owner approval for a refused control-plane call; same host-text result as {@link confirm}. */
  proposeControl?: (proposal: ControlProposal, expectedRevision: number) => Record<string, unknown>;
  receipt: (facts: AdminReceiptFacts) => void;
}

const fail = (code: string, message: string, details?: Record<string, unknown>): AdminOutcome => ({ ok: false, code, message, ...(details === undefined ? {} : { details }) });
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Re-validates a proposal the executor returned (it is host-built, but the port is the boundary the approval trusts). */
export function proposalOf(value: unknown, tool: string): ControlProposal | null {
  if (!isRecord(value) || value.tool !== tool || !isRecord(value.args) || typeof value.summary !== "string" || !Array.isArray(value.items) || value.items.length === 0) return null;
  const items: ControlProposal["items"] = [];
  for (const item of value.items) {
    if (!isRecord(item) || typeof item.key !== "string" || typeof item.label !== "string" || typeof item.before !== "string" || typeof item.after !== "string") return null;
    items.push({ key: item.key, label: item.label, before: item.before, after: item.after });
  }
  return { tool, args: value.args, summary: value.summary, items, ...(typeof value.agentId === "string" ? { agentId: value.agentId } : {}) };
}

export function createAdminPort(deps: AdminPortDeps): AdminExecutionPort {
  const specs = new Map([...chatControlTools(), ...chatOperatorTools()].map(spec => [spec.name, spec] as const));

  const run = async (name: string, rawArgs: Record<string, unknown>, signal: AbortSignal): Promise<AdminOutcome> => {
    const spec = specs.get(name);
    if (spec === undefined) return fail("unknown_tool", "未知的账号管理工具。");
    // Platform tools exist only for an operator account's run; the executor repeats the check against a fresh read of the setting.
    if (spec.scope === "operator" && deps.principal.operator !== true) return fail("operator_required", "本账号不是平台 operator，不能使用平台管理。");
    // Personal memory addresses the Agent that is answering unless the model names another one of the account's Agents.
    let args = MEMORY_TOOLS.has(name) && rawArgs.agentId === undefined ? { ...rawArgs, agentId: deps.currentAgent.agentId } : rawArgs;
    if ((name === "set_conversation_state" || name === "set_conversation_mode") && rawArgs.installationId === undefined && deps.currentInstallation != null) {
      args = { ...rawArgs, installationId: deps.currentInstallation.installationId };
    }
    if (name === "create_knowledge_base" && isRecord(args.source)) {
      // `upload_from_host` is host-only: the model can never name a path. Only `attachments` is rewritten, from the run's own files.
      if (args.source.kind === "upload_from_host") return fail("invalid_arguments", "source.kind 必须是 dingtalk 或 attachments。");
      if (args.source.kind === "attachments") {
        const files = deps.currentFiles?.() ?? [];
        if (files.length === 0) return fail("invalid_arguments", "no attachments in this message：这条钉钉消息没有附带文件。请让用户把文件和需求放在同一条钉钉消息里发送（工作台暂不支持上传文件）。");
        const taken = new Set<string>();
        const unique = (filename: string): string => {
          const dot = filename.lastIndexOf(".");
          const [stem, ext] = dot > 0 ? [filename.slice(0, dot), filename.slice(dot)] : [filename, ""];
          let candidate = filename;
          for (let n = 2; taken.has(candidate.toLowerCase()); n += 1) candidate = `${stem} (${n})${ext}`;
          taken.add(candidate.toLowerCase());
          return candidate;
        };
        args = { ...args, source: { kind: "upload_from_host", files: files.map(file => ({ relPath: unique(file.filename), size: file.sizeBytes, sha256: file.sha256, path: file.path })) } };
      }
    }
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
      const binding = deps.currentMemoryAgent;
      const currentMemoryAgent = MEMORY_TOOLS.has(name) && binding !== undefined
        && binding.accountId === deps.principal.userId && binding.accountId === base.principal.userId
        && binding.ownerAccountId === deps.currentAgent.ownerAccountId && binding.agentId === deps.currentAgent.agentId ? binding : undefined;
      // Replace any ambient binding: this call-local authority comes only from this run's host wiring.
      const { currentMemoryAgent: _ambientMemoryAgent, ...baseContext } = base;
      const context: ControlContext = {
        ...baseContext,
        ...(currentMemoryAgent === undefined ? {} : { currentMemoryAgent }),
        ...(base.knowledgeJobs === undefined ? {} : { knowledgeJobs: { ...base.knowledgeJobs, signal, hostFiles: true } }),
      };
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
    // Any tool may answer with a structured proposal; the host turns it into an approval that re-runs the call once the owner agrees.
    if (code === "confirmation_required" && isRecord(payload) && deps.proposeControl !== undefined) {
      const proposal = proposalOf(isRecord(payload.details) ? payload.details.proposal : undefined, name);
      if (proposal !== null) {
        deps.proposeControl(proposal, Number.isSafeInteger(args.expectedRevision) ? args.expectedRevision as number : 0);
        deps.receipt({ tool: name, outcome: "awaiting_approval", ...(proposal.agentId === undefined ? {} : { agentId: proposal.agentId }) });
        return { ok: true, payload: { status: "awaiting_user_approval", effective: "after_user_approval", message: AWAITING_APPROVAL_MESSAGE, needsApproval: proposal.items.map(item => item.label).slice(0, 16) } };
      }
    }
    if (outcome.isError) {
      const known = isRecord(payload) && code !== undefined;
      const message = known && typeof payload.message === "string" ? payload.message : "操作未能完成。";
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

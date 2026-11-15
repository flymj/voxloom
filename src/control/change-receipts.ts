/**
 * What the host writes down about a direct (unconfirmed) catalog write so it can be shown as a receipt and, where the catalog declares
 * an inverse, undone. Everything here is host text built from the call's arguments and its result: no secret, URL or path.
 * An inverse is an existing catalog tool called with arguments taken from the receipt; there is no other state.
 */
import { inverseOf } from "./catalog.ts";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const int = (value: unknown): number | null => Number.isSafeInteger(value) && (value as number) >= 1 ? value as number : null;
const str = (value: unknown): string | null => typeof value === "string" && value !== "" ? value : null;
const pick = (from: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(keys.filter(key => from[key] !== undefined).map(key => [key, from[key]]));

export interface AppliedReceipt {
  summary: string;
  /** Rendered rows; `before` is empty where the call does not report one. */
  display: Array<{ key?: string; label: string; before: string; after: string }>;
}

const SUMMARY: Record<string, string> = {
  create_agent: "创建 Agent", update_agent: "修改 Agent 配置", publish_agent: "发布 Agent", export_agent_to_operator: "把 Agent 导出给 operator",
  add_mcp_server: "添加 MCP 服务", connect_account: "处理账号连接", control_loop: "控制持续任务", open_conversation: "打开会话",
  set_conversation_state: "修改会话状态", create_knowledge_base: "创建知识库", cancel_knowledge_job: "取消知识库任务", retry_knowledge_job: "重试知识库任务",
  remember: "记住一条记忆", retire_memory: "停用一条记忆", restore_memory: "恢复一条记忆", promote_skill_candidate: "采纳一份技能候选",
  propose_skill_revision: "提出一份技能修订", set_user_enabled: "修改账号启用状态", create_group: "创建账号组", set_channel_enabled: "修改渠道启用状态",
  set_installation_state: "修改会话状态",
};
const FIELD_LABEL: Record<string, string> = {
  name: "名称", model: "模型", instructions: "指令", thinkingEffort: "思考强度", serviceProfile: "服务简介", knowloomKbs: "知识库", mcpServers: "MCP 服务", enabled: "启用",
};

/** Host summary and rows for one applied write. */
export function describeApplied(tool: string, args: Record<string, unknown>, result: Record<string, unknown>): AppliedReceipt {
  const summary = SUMMARY[tool] ?? `执行 ${tool}`;
  const display: AppliedReceipt["display"] = [];
  if (tool === "update_agent") {
    for (const key of Object.keys(FIELD_LABEL)) {
      const value = args[key];
      if (value === undefined || key === "ref" || key === "expectedRevision") continue;
      const after = typeof value === "string" ? value : typeof value === "boolean" ? (value ? "是" : "否") : Array.isArray(value) ? `${value.length} 项` : "已更新";
      display.push({ key, label: FIELD_LABEL[key]!, before: "", after });
    }
    const agentName = str(result.name);
    return { summary: agentName === null ? summary : `${summary}：${agentName}`, display };
  }
  return { summary, display };
}

/** The tool call that puts one applied write back, or null when the call has none (a creation, or a result that does not name what it needs). */
export function inverseCall(tool: string, args: Record<string, unknown>, result: Record<string, unknown>): { tool: string; args: Record<string, unknown> } | null {
  const via = inverseOf(tool);
  if (via === null) return null;
  const flip = <T extends string>(value: unknown, a: T, b: T): T | null => value === a ? b : value === b ? a : null;
  switch (tool) {
    case "update_agent": {
      // A definition edit is undone by restoring the revision (the receipt's own undo); enabling and disabling flip back.
      const revision = int(result.revision), ref = str(args.ref);
      return typeof args.enabled === "boolean" && revision !== null && ref !== null ? { tool, args: { ref, expectedRevision: revision, enabled: !args.enabled } } : null;
    }
    case "control_loop": {
      const action = flip(args.action, "pause", "resume"), revision = int(result.revision), loopId = str(args.loopId);
      return action === null || revision === null || loopId === null ? null : { tool, args: { loopId, expectedRevision: revision, action } };
    }
    case "set_conversation_state": {
      const action = flip(args.action, "pause", "resume"), revision = int(result.revision), installationId = str(args.installationId);
      return action === null || revision === null || installationId === null ? null : { tool, args: { installationId, expectedRevision: revision, action } };
    }
    case "set_installation_state": {
      const installation = isRecord(result.installation) ? result.installation : {};
      const action = flip(args.action, "pause", "resume"), revision = int(installation.revision), installationId = str(args.installationId);
      return action === null || revision === null || installationId === null ? null : { tool, args: { installationId, expectedRevision: revision, action } };
    }
    case "set_channel_enabled": {
      const revision = int(result.revision), connectionId = str(args.connectionId);
      return typeof args.enabled !== "boolean" || revision === null || connectionId === null ? null : { tool, args: { connectionId, expectedRevision: revision, enabled: !args.enabled } };
    }
    case "set_user_enabled": {
      const userId = str(args.userId);
      return args.enabled === true && userId !== null ? { tool, args: { userId, enabled: false } } : null;
    }
    case "cancel_knowledge_job": case "retry_knowledge_job": {
      const jobId = str(args.jobId);
      return jobId === null ? null : { tool: via, args: { jobId } };
    }
    case "remember": {
      if (result.kind !== "entry") return null; // a setting change is not a memory entry
      const candidateId = str(result.candidateId), revision = int(result.revision);
      return candidateId === null || revision === null ? null : { tool: via, args: { ...pick(args, ["agentId", "scope"]), candidateId, expectedRevision: revision } };
    }
    case "retire_memory": {
      const candidateId = str(args.candidateId);
      return candidateId === null ? null : { tool: via, args: { ...pick(args, ["agentId", "scope"]), candidateId } };
    }
    case "restore_memory": {
      const candidateId = str(args.candidateId), revision = int(result.revision);
      return candidateId === null || revision === null ? null : { tool: via, args: { ...pick(args, ["agentId", "scope"]), candidateId, expectedRevision: revision } };
    }
    case "promote_skill_candidate": {
      // Only an adopted revision has a way back; a new skill is a creation.
      const candidateId = str(args.candidateId);
      return result.kind !== "revision" || candidateId === null ? null : { tool: via, args: { ...pick(args, ["agentId"]), candidateId } };
    }
    default: return null;
  }
}

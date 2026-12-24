/**
 * What the host writes down about a direct (unconfirmed) catalog write so it can be shown as a receipt and, where the catalog declares
 * an inverse, undone. Everything here is host text built from the call's arguments and its result: no secret, URL or path.
 * An inverse is an existing catalog tool called with arguments taken from the receipt; there is no other state.
 */
import { inverseOf } from "./catalog.ts";
import { attentionInverse } from "./attention-tools.ts";
import type { PriorState, UndoGuard } from "./prior-state.ts";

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
  add_mcp_server: "添加 MCP 服务", add_mcp_server_with_headers: "添加含密钥请求头 MCP 服务", add_stdio_mcp_server: "添加本地 stdio MCP 服务", rotate_mcp_server_credentials: "更换 MCP 服务凭据", add_oauth_mcp_server: "添加 OAuth MCP 服务", start_mcp_oauth: "发起 MCP OAuth 登录", update_mcp_server: "修改 MCP 服务配置", connect_account: "处理账号连接", control_loop: "控制持续任务", open_conversation: "打开会话",
  import_a2a_agent: "导入外部 A2A Agent", import_a2a_agent_with_key: "导入外部 A2A Agent（带密钥）",
  refresh_a2a_agent: "刷新外部 A2A Agent 信息", revoke_a2a_invite: "吊销 A2A 邀请",
  attach_agent_skills: "为 Agent 启用技能", detach_agent_skills: "从 Agent 卸载技能", install_library_skill: "将技能安装到技能库", update_library_skill: "更新技能库技能", remove_library_skill: "从技能库删除技能", install_agent_skill: "为指定 Agent 安装技能", remove_agent_skill: "删除 Agent 私有技能",
  set_conversation_state: "修改会话状态", create_knowledge_base: "创建知识库", cancel_knowledge_job: "取消知识库任务", retry_knowledge_job: "重试知识库任务",
  remember: "记住一条记忆", retire_memory: "停用一条记忆", restore_memory: "恢复一条记忆", promote_skill_candidate: "采纳一份技能候选",
  propose_skill_revision: "提出一份技能修订", set_user_enabled: "修改账号启用状态", create_group: "创建账号组", set_channel_enabled: "修改渠道启用状态",
  set_installation_state: "修改会话状态", set_conversation_mode: "修改会话模式", set_installation_mode: "修改会话模式",
  set_channel_default_agent: "修改渠道的默认 Agent", set_channel_task_permission: "修改渠道任务权限", set_attention_policy: "修改通知节奏",
  create_schedule: "创建定时任务", update_schedule: "修改定时任务", pause_schedule: "暂停定时任务", resume_schedule: "恢复定时任务",
  delete_schedule: "删除定时任务", run_schedule_now: "立即运行定时任务",
  create_team: "创建 Agent 团队", update_team: "修改 Agent 团队", delete_team: "删除 Agent 团队",
  restore_agent_revision: "恢复 Agent 历史版本",
  set_integration_key: "保存集成 API 密钥", set_web_access: "设置基础联网权限", set_git_hosts: "设置允许的 Git 仓库主机", set_skill_source_hosts: "设置允许的技能来源主机",
  set_workspace_write_without_sandbox: "设置无沙箱工作目录写入权限",
  add_dingtalk_webhook_robot: "接入钉钉推送机器人", send_dingtalk_webhook_message: "用钉钉推送机器人发消息", remove_dingtalk_webhook_robot: "移除钉钉推送机器人",
  add_friend: "发送好友申请", answer_friend_request: "处理好友申请",
  add_dingtalk_chat_robot: "接入钉钉对话机器人", set_dingtalk_chat_robot_agent: "更换钉钉对话机器人的 Agent", remove_dingtalk_chat_robot: "移除钉钉对话机器人",
};
const FIELD_LABEL: Record<string, string> = {
  name: "名称", model: "模型", instructions: "指令", thinkingEffort: "思考强度", serviceProfile: "服务简介", knowloomKbs: "知识库", mcpServers: "MCP 服务",
  workspaceDirectories: "工作目录", limits: "运行额度", continuousTask: "持续任务", a2aPublished: "A2A 发布", enabled: "启用",
};

/** Host summary and rows for one applied write. */
export function describeApplied(tool: string, args: Record<string, unknown>, result: Record<string, unknown>, prior?: PriorState | null): AppliedReceipt {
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
  if (tool === "set_attention_policy") {
    // The tool reports the before/after it read around its own write (host text built from fixed labels and validated values).
    const rows = Array.isArray(result.changes) ? result.changes : [];
    for (const row of rows) if (isRecord(row) && str(row.key) !== null && str(row.label) !== null && typeof row.before === "string" && typeof row.after === "string") display.push({ key: row.key as string, label: row.label as string, before: row.before, after: row.after });
    return { summary: typeof args.scheduleId === "string" ? "修改日程的通知节奏" : summary, display };
  }
  // The simple setters show what the host read just before the write, next to what it wrote.
  if (prior?.kind === "mode") {
    if (typeof args.taskMode === "string") display.push({ key: "taskMode", label: "任务模式", before: prior.taskMode, after: args.taskMode });
    if (typeof args.replyMode === "string") display.push({ key: "replyMode", label: "回复模式", before: prior.replyMode, after: args.replyMode });
  } else if (prior?.kind === "default_agent") {
    display.push({ key: "defaultAgent", label: "默认 Agent", before: prior.defaultAgentId ?? "无", after: typeof args.defaultAgentId === "string" ? args.defaultAgentId : "无" });
  } else if (prior?.kind === "task_permission") {
    display.push({ key: "channelTaskPermission", label: "渠道任务", before: prior.allowed ? "允许" : "禁止", after: args.allowed === true ? "允许" : "禁止" });
  } else if (prior?.kind === "web_access") {
    display.push({ key: "webAccessEnabled", label: "基础联网权限", before: prior.enabled ? "允许" : "关闭", after: args.enabled === true ? "允许" : "关闭" });
  } else if (prior?.kind === "schedule") {
    if (prior.message !== undefined && typeof args.message === "string") {
      display.push({ key: "message", label: "任务指令", before: prior.message.slice(0, 60), after: args.message.slice(0, 60) });
    }
    if (prior.schedule !== undefined) {
      display.push({ key: "schedule", label: "执行计划", before: "原计划", after: "新计划" });
    }
  }
  return { summary, display };
}

/** The tool call that puts one applied write back, or null when the call has none (a creation, or a result that does not name what it needs). */
export function inverseCall(tool: string, args: Record<string, unknown>, result: Record<string, unknown>, prior?: PriorState | null): { tool: string; args: Record<string, unknown>; guard?: UndoGuard } | null {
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
    // Simple setters: the previous value the host read just before the write is written back. A setting with a revision is put back
    // expecting the revision this write produced, so a setting that changed again is refused by the tool (stale).
    case "set_conversation_mode": case "set_installation_mode": {
      const installation = tool === "set_installation_mode" ? (isRecord(result.installation) ? result.installation : {}) : result;
      const revision = int(installation.revision), installationId = str(args.installationId);
      if (prior?.kind !== "mode" || revision === null || installationId === null || prior.installationId !== installationId) return null;
      const taskMode = args.taskMode !== undefined ? { taskMode: prior.taskMode } : {}, replyMode = args.replyMode !== undefined ? { replyMode: prior.replyMode } : {};
      return { tool, args: { installationId, expectedRevision: revision, ...taskMode, ...replyMode } };
    }
    case "set_channel_default_agent": {
      const revision = int(result.revision), connectionId = str(args.connectionId);
      if (prior?.kind !== "default_agent" || revision === null || connectionId === null || prior.connectionId !== connectionId) return null;
      return { tool, args: { connectionId, expectedRevision: revision, defaultAgentId: prior.defaultAgentId } };
    }
    case "set_channel_task_permission": {
      // No revision exists: the host compares the current value with the one this Change wrote before it puts the old one back.
      const userId = str(args.userId);
      if (prior?.kind !== "task_permission" || userId === null || prior.userId !== userId || typeof args.allowed !== "boolean") return null;
      return { tool, args: { userId, allowed: prior.allowed }, guard: { kind: "task_permission", userId, allowed: args.allowed } };
    }
    case "set_attention_policy": return attentionInverse(args, result);
    case "update_mcp_server":
      return prior?.kind === "mcp_server" ? { tool: "update_mcp_server", args: prior.undoArgs } : null;
    case "update_schedule": {
      const revision = int(result.revision), scheduleId = str(args.scheduleId);
      if (prior?.kind !== "schedule" || revision === null || scheduleId === null || prior.scheduleId !== scheduleId) return null;
      return {
        tool: "update_schedule",
        args: {
          scheduleId,
          expectedRevision: revision,
          ...(prior.message === undefined ? {} : { message: prior.message }),
          ...(prior.schedule === undefined ? {} : { schedule: prior.schedule }),
        },
      };
    }
    case "pause_schedule": case "resume_schedule": {
      const revision = int(result.revision), scheduleId = str(args.scheduleId);
      return revision === null || scheduleId === null ? null : { tool: via, args: { scheduleId, expectedRevision: revision } };
    }
    case "set_web_access": {
      if (prior?.kind !== "web_access" || typeof args.enabled !== "boolean") return null;
      return { tool: "set_web_access", args: { enabled: prior.enabled }, guard: { kind: "web_access", enabled: args.enabled } };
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

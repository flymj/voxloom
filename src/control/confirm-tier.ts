/**
 * The confirm tier of the in-conversation control plane (design D3). A model in a chat, or an app through a Change, may not apply a
 * write that cannot be undone: the call answers `confirmation_required` with a host-written proposal (the same `ControlProposal` the
 * platform tools use) and is applied only after the owner approves, when the host re-runs it with `ownerConfirmed`.
 *
 * The gate is by door: only `channel: "chat"` and `channel: "app"` principals meet it, so the remote MCP and CLI doors keep the
 * behaviour they have. Every label is read from host state or fixed text; the arguments only select which object is meant.
 */
import { readSettings } from "../config/settings.ts";
import { checkImportA2aArgs, importA2aProposal } from "./a2a-tools.ts";
import {
  checkAddOAuthMcpArgs,
  checkAddStdioMcpArgs,
  checkUpdateMcpArgs,
  mcpOAuthProposal,
  mcpStdioProposal,
  mcpUpdateWideningReasons,
} from "./mcp-chat-tools.ts";
import { CHAT_ROBOTS_UNAVAILABLE, chatRobotContext, removeDingTalkChatRobotProposal, setDingTalkChatRobotAgentProposal } from "./dingtalk-chat-robot-tool.ts";
import { addFriendProposal, answerFriendRequestProposal, friendContext, FRIENDS_UNAVAILABLE } from "./friend-tools.ts";
import { removeDingTalkWebhookProposal, sendDingTalkWebhookProposal } from "./dingtalk-webhook-tool.ts";
import { fingerprintOwnedAgent } from "./agent-definition.ts";
import { checkCreateScheduleArgs, createScheduleProposal } from "./schedule-tools.ts";
import { describeSchedule } from "../accounts/personal-tools/schedule-store.ts";
import { StandingApprovals } from "../accounts/personal-tools/standing-approvals.ts";
import { parseAgentRef, toolError, type ControlPrincipal, type ToolOutcome } from "./catalog.ts";
import type { ControlContext, ControlProposal } from "./execute.ts";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => typeof value === "string" && value !== "" ? value : null;
const clip = (value: string, max = 80): string => { const chars = Array.from(value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").trim()); return chars.length > max ? `${chars.slice(0, max).join("")}…` : chars.join(""); };

/** Tools this gate decides for. Others are confirm tier inside their own executor (`ownerConfirmed`) or in the tenant (`attach_agent_skills`). */
export const GATED_TOOLS: ReadonlySet<string> = new Set([
  "delete_agent", "unpublish_agent", "publish_agent", "withdraw_agent_export", "withdraw_knowledge_share",
  "add_stdio_mcp_server", "add_oauth_mcp_server", "update_mcp_server", "remove_mcp_server",
  "create_schedule", "delete_schedule", "run_schedule_now",
  "import_a2a_agent", "revoke_a2a_invite",
  "set_conversation_state", "control_loop", "connect_account",
  "propose_channel_bind", "send_dingtalk_webhook_message", "remove_dingtalk_webhook_robot", "set_dingtalk_chat_robot_agent", "remove_dingtalk_chat_robot",
  "add_friend", "answer_friend_request",
  "forget_memory", "dismiss_skill_candidate", "revert_skill_revision", "dream_now", "set_memory_shareable", "set_group_memory", "forget_group",
  "update_group", "reject_agent_export",
]);
/** Confirm-tier tools whose proposal is built by their own executor, whatever the door (the platform tools and `attach_agent_skills`). */
export const EXECUTOR_CONFIRMED_TOOLS: ReadonlySet<string> = new Set([
  "set_shared_instructions",
  "delete_group", "bind_installation", "set_default_model", "set_operator_accounts", "import_agent_export", "attach_agent_skills",
  "install_library_skill", "update_library_skill", "remove_library_skill", "install_agent_skill", "remove_agent_skill", "update_model_provider", "remove_model_provider",
  "update_imagegen_provider", "remove_imagegen_provider", "set_default_imagegen",
  "restore_agent_revision", "delete_team", "set_integration_key", "set_git_hosts", "set_skill_source_hosts", "set_workspace_write_without_sandbox",
  "add_mcp_server_with_headers", "rotate_mcp_server_credentials",
]);

/** Whether this door is one the confirm tier applies to. */
export const meetsConfirmTier = (principal: ControlPrincipal): boolean => principal.channel === "chat" || principal.channel === "app";

function ownedAgentName(context: ControlContext, ref: unknown): { agentId: string; name: string; enabled: boolean | null } | null {
  const parsed = parseAgentRef(ref);
  if (parsed === null || parsed.ownerAccountId !== context.principal.userId) return null;
  try {
    const owned = context.ownedAgents?.();
    // An Agent the account does not have is for the tenant to report (not_found); nothing is proposed for it.
    if (owned !== undefined && !owned.some(agent => agent.agentId === parsed.agentId)) return null;
    const found = owned?.find(agent => agent.agentId === parsed.agentId);
    return found === undefined ? { agentId: parsed.agentId, name: parsed.agentId, enabled: null } : { agentId: found.agentId, name: found.displayName, enabled: found.enabled };
  } catch { return { agentId: parsed.agentId, name: parsed.agentId, enabled: null }; }
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const byKey = <T>(items: readonly T[], key: (item: T) => string): T[] => [...items].sort((a, b) => key(a).localeCompare(key(b)));

function memoryLabel(context: ControlContext, args: Record<string, unknown>): string {
  const id = text(args.candidateId) ?? "";
  try {
    const service = context.personalMemory;
    if (service === undefined) return id;
    const person = args.scope === "person";
    const detail = service.get({ accountId: context.principal.userId, agentId: person ? "-" : (text(args.agentId) ?? "-"), ...(person ? { layer: "person" as const } : {}) }, id);
    return clip(detail.title !== "" ? detail.title : detail.excerpt, 120) || id;
  } catch { return id; }
}

function candidateLabel(context: ControlContext, args: Record<string, unknown>): string {
  const id = text(args.candidateId) ?? "";
  try {
    const found = context.personalMemory?.skillCandidates({ accountId: context.principal.userId, agentId: text(args.agentId) ?? "-" }).candidates.find(item => item.candidateId === id);
    return found === undefined ? id : clip(found.name, 120);
  } catch { return id; }
}

/** The proposal for one gated call, or null when this call is not one the gate holds (a pause, a read-only publish, ...). */
function proposalFor(name: string, args: Record<string, unknown>, context: ControlContext): ControlProposal | ToolOutcome | null {
  const make = (summary: string, items: ControlProposal["items"], agentId?: string): ControlProposal =>
    ({ tool: name, args: { ...args }, summary, items, ...(agentId === undefined ? {} : { agentId }) });
  switch (name) {
    case "delete_agent": {
      const agent = ownedAgentName(context, args.ref);
      if (agent === null) return null; // not found / not owned: the tenant says so
      if (agent.enabled === true) return toolError("agent_enabled", "Disable the Agent (update_agent with enabled=false) before deleting it.");
      return make(`删除 Agent ${clip(agent.name)}`, [{ key: "agent", label: `Agent ${clip(agent.name)}`, before: "存在", after: "删除（无法恢复）" }], agent.agentId);
    }
    case "unpublish_agent": {
      const agent = ownedAgentName(context, args.ref);
      if (agent === null) return null;
      return make(`撤回 Agent ${clip(agent.name)} 的发布`, [{ key: "entry", label: `Agent ${clip(agent.name)} 的发布`, before: "已发布", after: "撤回" }], agent.agentId);
    }
    case "publish_agent": {
      // Widening is the executor's own proposal; here, replacing the configuration of an entry that already exists.
      const ref = parseAgentRef(args.ref);
      if (ref === null || ref.ownerAccountId !== context.principal.userId) return null;
      const existing = context.service.mcpEntry(ref.ownerAccountId, ref.agentId);
      if (existing === null) return null;
      const audience = text(args.audience) ?? existing.audience;
      const anonymous = args.anonymousExecution === true;
      const plugins = byKey(Array.isArray(args.plugins) ? args.plugins : [], item => String((item as { pluginId?: unknown })?.pluginId));
      const mcp = byKey(Array.isArray(args.mcp) ? args.mcp : [], item => String((item as { serverId?: unknown })?.serverId));
      const knowledge = [...(Array.isArray(args.knowledge) ? args.knowledge : [])].map(String).sort();
      const items: ControlProposal["items"] = [];
      if (audience !== existing.audience) items.push({ key: "audience", label: "受众", before: existing.audience, after: audience });
      if (anonymous !== existing.anonymousExecution) items.push({ key: "anonymousExecution", label: "匿名执行", before: existing.anonymousExecution ? "开启" : "关闭", after: anonymous ? "开启" : "关闭" });
      if (!same(plugins, byKey(existing.capabilities?.plugins ?? [], item => item.pluginId))) items.push({ key: "plugins", label: "共享的插件", before: `${existing.capabilities?.plugins?.length ?? 0} 项`, after: `${plugins.length} 项` });
      if (!same(mcp, byKey(existing.capabilities?.mcp ?? [], item => item.serverId))) items.push({ key: "mcp", label: "共享的 MCP 服务", before: `${existing.capabilities?.mcp?.length ?? 0} 项`, after: `${mcp.length} 项` });
      if (!same(knowledge, [...(existing.knowledge ?? [])].sort())) items.push({ key: "knowledge", label: "共享的知识库", before: `${existing.knowledge?.length ?? 0} 个`, after: `${knowledge.length} 个` });
      if (items.length === 0) return null; // the same entry again: nothing is replaced
      const agent = ownedAgentName(context, args.ref);
      return make(`更新 Agent ${clip(agent?.name ?? ref.agentId)} 已有的发布配置`, items, ref.agentId);
    }
    case "withdraw_agent_export": {
      const id = text(args.exportId) ?? "";
      let label = id;
      try { const found = context.agentExports?.list(context.principal.userId).find(item => item.exportId === id); if (found !== undefined) label = found.displayName; } catch { /* the id is shown */ }
      return make(`撤回对 operator 的 Agent 导出 ${clip(label)}`, [{ key: "export", label: `导出 ${clip(label)}`, before: "已提交", after: "撤回" }]);
    }
    case "import_a2a_agent": {
      const checked = checkImportA2aArgs(args);
      if (!checked.ok) return checked.error;
      return importA2aProposal(checked.value, false);
    }
    case "revoke_a2a_invite": {
      const tokenId = text(args.tokenId);
      if (tokenId === null) return null;
      const found = context.a2aAdmin?.listInvites(context.principal.userId).find(item => item.tokenId === tokenId);
      if (context.a2aAdmin !== undefined && found === undefined) return null;
      const label = found?.agentName ?? found?.agentRef ?? tokenId;
      return make(`吊销 A2A 邀请 ${clip(label)}`, [{ key: "invite", label: `A2A 邀请 ${clip(label)}`, before: "有效", after: "吊销（立即失效，无法恢复）" }]);
    }
    case "withdraw_knowledge_share": {
      const id = text(args.shareId) ?? "";
      return make("撤回一项知识库分享", [{ key: "share", label: `知识库分享 ${clip(id, 40)}`, before: "已分享", after: "撤回" }]);
    }
    case "add_stdio_mcp_server": {
      if (context.allowStdioMcp !== true) {
        return toolError("unavailable", "Local stdio MCP servers are only available in personal host-env mode.");
      }
      const checked = checkAddStdioMcpArgs(args);
      if (!checked.ok) return checked.error;
      return mcpStdioProposal(checked.value);
    }
    case "add_oauth_mcp_server": {
      const checked = checkAddOAuthMcpArgs(args);
      if (!checked.ok) return checked.error;
      return mcpOAuthProposal(checked.value);
    }
    case "update_mcp_server": {
      const checked = checkUpdateMcpArgs(args);
      if (!checked.ok) return checked.error;
      const existing = context.service.getMcpServer?.(context.principal.userId, checked.value.serverId) ?? null;
      if (existing === null) return null;
      const reasons = mcpUpdateWideningReasons(existing, checked.value);
      if (reasons.length === 0) return null;
      return make(
        `放宽 MCP 服务 ${clip(existing.label)}（${existing.serverId}）的权限`,
        reasons.map((reason, index) => ({ key: `mcp_widen_${index}`, label: "权限调整", before: "受限", after: reason })),
      );
    }
    case "remove_mcp_server": {
      const id = text(args.serverId) ?? "";
      let label = id;
      try { if (context.settingsPaths !== undefined) label = readSettings(context.settingsPaths).mcpServers.find(server => server.serverId === id)?.label ?? id; } catch { /* the id is shown */ }
      return make(`移除 MCP 服务 ${clip(label)}`, [{ key: "mcpServer", label: `MCP 服务 ${clip(label)}`, before: "已配置", after: "移除（地址和凭据不会保留）" }]);
    }
    case "send_dingtalk_webhook_message": return sendDingTalkWebhookProposal(args, context.settingsPaths);
    case "remove_dingtalk_webhook_robot": return removeDingTalkWebhookProposal(args, context.settingsPaths);
    case "set_dingtalk_chat_robot_agent":
    case "remove_dingtalk_chat_robot": {
      const robots = chatRobotContext(context);
      if (robots === null) return CHAT_ROBOTS_UNAVAILABLE;
      return name === "set_dingtalk_chat_robot_agent" ? setDingTalkChatRobotAgentProposal(args, robots) : removeDingTalkChatRobotProposal(args, robots);
    }
    case "add_friend":
    case "answer_friend_request": {
      const friends = friendContext(context);
      if (friends === null) return FRIENDS_UNAVAILABLE;
      return name === "add_friend" ? addFriendProposal(args) : answerFriendRequestProposal(args, friends);
    }
    case "set_conversation_state": {
      if (args.action !== "unbind") return null;
      return make("解除一个会话与 Agent 的绑定", [{ key: "conversation", label: `会话 ${clip(text(args.installationId) ?? "", 40)}`, before: "已绑定", after: "解除绑定" }]);
    }
    case "propose_channel_bind": {
      const connectionId = text(args.connectionId);
      const conversationId = text(args.conversationId);
      const ref = parseAgentRef(args.agentRef);
      // Malformed identifiers are for the executor to report; nothing is proposed or bound for them.
      if (connectionId === null || conversationId === null || ref === null) return null;
      // Only the owner's own Agent may be bound; a foreign ref is refused, never proposed.
      if (ref.ownerAccountId !== context.principal.userId) return toolError("forbidden", "Only the owner's own Agent can be bound to a conversation.");
      let host: { conversationLabel: string; robotLabel: string; agentName: string };
      try {
        host = context.service.channelBindProposal(context.principal.userId, { connectionId, conversationId, agentId: ref.agentId });
      } catch {
        // Fail closed: an unknown conversation / connection / Agent (or an unreadable tenant) is a refusal, never a silent bind.
        return toolError("not_found", "The conversation, robot connection or Agent was not found for this account; nothing was bound.");
      }
      return make(`把会话 ${clip(host.conversationLabel)} 绑定到 Agent ${clip(host.agentName)}`, [
        { key: "conversation", label: `会话 ${clip(host.conversationLabel)}`, before: "未绑定", after: `Agent ${clip(host.agentName)}` },
        { key: "robot", label: "机器人", before: clip(host.robotLabel), after: clip(host.robotLabel) },
        { key: "agent", label: "目标 Agent", before: "—", after: clip(host.agentName) },
      ], ref.agentId);
    }
    case "control_loop": {
      if (args.action !== "stop") return null;
      const id = text(args.loopId) ?? "";
      let label = id;
      try { const found = context.service.listLoops(context.principal.userId).find(item => item.loopId === id); if (found !== undefined && typeof found.goal === "string") label = found.goal; } catch { /* the id is shown */ }
      return make(`停止持续任务 ${clip(label)}`, [{ key: "loop", label: `持续任务 ${clip(label)}`, before: "进行中", after: "停止（无法恢复）" }]);
    }
    case "connect_account": {
      if (args.action !== "revoke") return null;
      const provider = clip(text(args.provider) ?? "", 16);
      return make(`断开已连接的 ${provider} 账号`, [{ key: "account", label: `${provider} 账号连接`, before: "已连接", after: "断开（需要重新授权）" }]);
    }
    case "forget_memory": {
      const label = memoryLabel(context, args);
      return make("永久删除一条记忆", [{ key: "memory", label: "记忆", before: label, after: "永久删除（无法恢复）" }]);
    }
    case "dismiss_skill_candidate": {
      const label = candidateLabel(context, args);
      return make("放弃一份技能候选", [{ key: "skillCandidate", label: "技能候选", before: label, after: "放弃（无法恢复）" }]);
    }
    case "revert_skill_revision": {
      const label = candidateLabel(context, args);
      return make("回退一次已采纳的技能修订", [{ key: "skillRevision", label: "技能修订", before: label, after: "回退到修订前的版本" }]);
    }
    case "forget_group": {
      const groupId = clip(text(args.groupId) ?? "", 40);
      return make("忘记在一个群里学到的内容", [{ key: "group", label: `群 ${groupId} 的笔记本`, before: "保存在这个 Agent 的群笔记本里", after: args.alsoPromoted === true ? "删除，并删除已进入长期记忆的、来自这个群的条目（无法恢复）" : "删除（无法恢复）；已进入长期记忆的条目保留" }]);
    }
    case "set_memory_shareable": {
      const shared = args.shareable === null ? "不共享给任何群" : args.shareable === "groups" ? "共享给这个 Agent 所在的所有群" : `共享给群 ${clip(String(args.shareable).replace(/^group:/u, ""), 40)}`;
      return make("修改一条记忆可被群聊读取的范围", [{ key: "shareable", label: `记忆 ${clip(memoryLabel(context, args))}`, before: "当前范围", after: shared }]);
    }
    case "set_group_memory": {
      if (args.promote === undefined && args.onLeave === undefined) return null;
      const items: ControlProposal["items"] = [];
      if (typeof args.promote === "string") items.push({ key: "promote", label: "群聊记忆升级", before: "当前设置", after: args.promote === "auto" ? "低风险条目自动进入观察期" : args.promote === "never" ? "不从这个群升级任何内容" : "每天早上请你确认" });
      if (typeof args.onLeave === "string") items.push({ key: "onLeave", label: "离开群后的笔记本", before: "当前设置", after: args.onLeave === "purge" ? "立即删除" : "保留 30 天后删除" });
      return make(`修改群 ${clip(text(args.groupId) ?? "", 40)} 的记忆设置`, items);
    }
    case "dream_now": {
      return make("立即整理这个 Agent 的记忆", [{ key: "dream", label: "记忆整理", before: "按计划在夜间进行", after: "现在运行（会合并或取代重复的记忆，无法撤销）" }]);
    }
    case "update_group": {
      const items: ControlProposal["items"] = [];
      if (text(args.name) !== null) items.push({ key: "name", label: "名称", before: "当前名称", after: clip(String(args.name)) });
      if (args.description !== undefined) items.push({ key: "description", label: "说明", before: "当前说明", after: clip(String(args.description)) });
      if (Array.isArray(args.memberIds)) items.push({ key: "memberIds", label: "成员", before: "当前成员", after: `${args.memberIds.length} 名成员` });
      if (Array.isArray(args.agentRefs)) items.push({ key: "agentRefs", label: "授权的 Agent", before: "当前授权", after: `${args.agentRefs.length} 个 Agent` });
      return items.length === 0 ? null : make(`修改账号组 ${clip(text(args.groupId) ?? "", 40)}`, items);
    }
    case "reject_agent_export": {
      const id = text(args.exportId) ?? "";
      return make("拒绝一份提交给 operator 的 Agent 导出", [{ key: "export", label: `导出 ${clip(id, 40)}`, before: "待处理", after: "拒绝（无法恢复）" }]);
    }
    case "create_schedule": {
      const checked = checkCreateScheduleArgs(args, context);
      if (!checked.ok) return checked.error;
      const proposal = createScheduleProposal(checked.value, checked.agentName, args);
      // Pin 指令 and 人设 as they are now. A later numeric revision, timestamp, or shared-instruction write is not this pin.
      let definitionFingerprint: string | undefined;
      try { definitionFingerprint = fingerprintOwnedAgent(context.ownedAgents?.(), checked.value.ref.agentId); } catch { definitionFingerprint = undefined; }
      return definitionFingerprint === undefined ? proposal : { ...proposal, definitionFingerprint };
    }
    case "delete_schedule": {
      const id = text(args.scheduleId) ?? "";
      let summary = id;
      let msg = "定时任务";
      try {
        const found = context.service.schedules().get(context.principal.userId, id);
        if (found !== null) { summary = describeSchedule(found); msg = clip(found.message, 60); }
      } catch { /* fall back to scheduleId */ }
      return make(`删除定时任务：${msg}`, [{ key: "schedule", label: `定时任务 ${clip(summary, 40)}`, before: "已配置", after: "删除（无法恢复）" }]);
    }
    case "run_schedule_now": {
      const id = text(args.scheduleId) ?? "";
      let summary = id;
      let target = "";
      let msg = "定时任务";
      try {
        const found = context.service.schedules().get(context.principal.userId, id);
        if (found !== null) {
          summary = describeSchedule(found);
          target = `${found.ownerAccountId}/${found.agentId}`;
          msg = clip(found.message, 60);
        }
      } catch { /* fall back to scheduleId */ }
      return make(`立即触发一次定时任务：${msg}`, [
        { key: "schedule", label: "执行计划", before: "按计划触发", after: `立即执行一次（${clip(summary, 40)}）` },
        ...(target === "" ? [] : [{ key: "agent", label: "执行 Agent", before: "—", after: target }]),
      ]);
    }
    default: return null;
  }
}

/**
 * Whether the owner's standing approval (design D5) lets this gated call apply without a fresh card. Fail closed: only an eligible
 * tool with a concrete Agent and no owner-supplied fields, matched by the host service for the principal's own account. A context
 * without the accessor (or one that throws) keeps today's behaviour — the card.
 */
function standingAllows(name: string, proposal: ControlProposal, context: ControlContext): boolean {
  try {
    if (!StandingApprovals.eligible(name)) return false;
    if (typeof proposal.agentId !== "string" || proposal.agentId === "") return false;
    if ((proposal.fields ?? []).length > 0) return false;
    const match = context.service.standingMatch;
    if (typeof match !== "function") return false;
    return match.call(context.service, context.principal.userId, context.principal.userId, proposal.agentId, name) !== null;
  } catch { return false; }
}

/**
 * `confirmation_required` with a host-written proposal for a gated call from a chat or app door that the owner has not approved, an
 * error outcome when the call cannot apply anyway, or null when the call may go on. Never throws.
 */
export function gateConfirmTier(name: string, args: Record<string, unknown>, context: ControlContext): ToolOutcome | null {
  if (!GATED_TOOLS.has(name) || context.ownerConfirmed === true || !meetsConfirmTier(context.principal)) return null;
  try {
    const found = proposalFor(name, args, context);
    if (found === null) return null;
    if (!("tool" in found)) return found;
    if (found.items.length === 0 || !isRecord(found.args)) return null;
    if (standingAllows(name, found, context)) return null;
    return toolError("confirmation_required", "This change cannot be undone, so it needs the owner's approval. It is applied after they approve; do not repeat the call.", { proposal: found });
  } catch {
    // Fail closed: a proposal that cannot be built is still a proposal, never a silent apply.
    const proposal: ControlProposal = { tool: name, args: { ...args }, summary: `执行 ${name}`, items: [{ key: "call", label: name, before: "未执行", after: "执行（无法撤销）" }] };
    return toolError("confirmation_required", "This change cannot be undone, so it needs the owner's approval. It is applied after they approve; do not repeat the call.", { proposal });
  }
}

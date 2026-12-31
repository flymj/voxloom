/**
 * Fixed, host-authored Chinese texts a channel sends back. Pure, no I/O. No model text passes through this module except
 * the explicit `result` / `question` bodies the caller hands in; reason codes are fixed identifiers, shown in parentheses.
 */
import { PARK_TTL_HOURS } from "./park-store.ts";
export type ChannelRejectionCode =
  | "sender_not_allowed" | "agent_unavailable" | "agent_changed" | "input_invalid" | "rehearsal_mode" | "service_unavailable"
  | "local_execution_enabled" | "console_not_isolated" | "ingress_not_isolated" | "dedicated_executor_required"
  | "dedicated_executor_unavailable" | "dedicated_executor_unverified"
  | "task_in_progress" | "task_in_progress_approval" | "task_in_progress_account" | "nothing_to_cancel" | "detached_cancelled" | "session_reset" | "reply_refused" | "question_images_unsupported"
  | "team_selection_required" | "team_unavailable" | "workbench_identity_unavailable" | "workbench_agent_not_own" | "workbench_user_disabled" | "answer_only";

/** A sender whose Agent coordinates several teams must pick one; only Console and the CLI can. */
export const TEAM_SELECTION_REQUIRED_TEXT = "该 Agent 协调多个团队，请先在 Console 或 CLI 选择团队";

/** An answer-only conversation (`taskMode: answer_only`) never runs a task. */
export const ANSWER_ONLY_TEXT = "本会话为仅问答模式，不执行任务。";

const REJECTIONS: Record<ChannelRejectionCode, string> = {
  team_selection_required: TEAM_SELECTION_REQUIRED_TEXT,
  team_unavailable: "该 Agent 的团队当前不可用，请先在 Console 检查团队后再试。",
  workbench_identity_unavailable: "无法确认你的账号，这条私有任务没有执行。请重新登录后再试。",
  workbench_agent_not_own: "私有任务只能使用你自己的 Agent，这条消息没有执行。",
  answer_only: ANSWER_ONLY_TEXT,
  workbench_user_disabled: "你的账号当前已停用，这条私有任务没有执行。",
  question_images_unsupported: "当前任务正在等待文字回答，这次图片没有送入模型。请先回答问题，任务结束后再发图片。",
  sender_not_allowed: "管理员已关闭你的钉钉任务权限，请联系管理员；知识库问答可以继续。",
  local_execution_enabled: "多人使用所需的隔离条件尚未满足：管理员账号下仍允许本机执行（local_execution_enabled）。请联系管理员。",
  console_not_isolated: "多人使用所需的隔离条件尚未满足：Console 启动时没有处于隔离状态（console_not_isolated）。请联系管理员。",
  ingress_not_isolated: "多人使用所需的隔离条件尚未满足：这条消息的接收进程没有处于隔离状态（ingress_not_isolated）。请联系管理员。",
  dedicated_executor_required: "你还没有专属的执行服务，暂时无法发起任务（dedicated_executor_required）。请联系管理员。",
  dedicated_executor_unavailable: "你的专属执行服务当前不在线，暂时无法发起任务（dedicated_executor_unavailable）。请联系管理员。",
  dedicated_executor_unverified: "你的专属执行服务的隔离边界尚未通过验证，暂时无法发起任务（dedicated_executor_unverified）。请联系管理员。",
  agent_unavailable: "这个 Agent 当前不可用，请稍后再试或联系管理员。",
  agent_changed: "Agent 配置刚更新，请重发。",
  input_invalid: "这条消息无法作为任务提交（内容为空或过长）。",
  rehearsal_mode: "当前处于演练模式，钉钉暂不能发起任务。",
  service_unavailable: "任务服务暂时不可用，请稍后重发。",
  task_in_progress: "上一个任务还在进行。发送“取消”可以终止它。",
  task_in_progress_approval: "上一个任务正在等你在 Console 确认一项操作。发送“取消”可以终止它。",
  task_in_progress_account: "上一个任务正在等你在 Console 连接工作账号。发送“取消”可以终止它。",
  nothing_to_cancel: "当前没有进行中的任务。",
  detached_cancelled: "已取消后台任务。",
  session_reset: "已开始新会话，之前的上下文不再使用。",
  reply_refused: "这条回复没能送达：任务的状态刚刚变了。请稍后再发。",
};

export const BINDING_EXPIRED_TEXT = "这条请求已作废：30 分钟内没有完成所需的步骤。完成后请重新 @ 我。";

export function rejectionText(code: string): string {
  if (code === "private_reply_ambiguous") return "你有多个群任务正在私聊等待回复，请回到对应群里 @机器人回复，避免接错任务。";
  if (code === "private_reply_inactive") return "之前的群任务当前已不在等待回复，请回到原群查看任务状态；这条消息没有创建新任务。";
  return Object.hasOwn(REJECTIONS, code) ? REJECTIONS[code as ChannelRejectionCode] : `无法处理这条消息（${code}）。`;
}

const WHERE = (shortId: string): string => `任务 ${shortId}，可在 Console「我的任务」查看执行轨迹。`;
const RESUME = "回“继续”可接着做。";

interface Reason { sentence: string; resumable: boolean }
const REASONS: Record<string, Reason> = {
  personal_tools_unavailable: { sentence: "个人工具在运行中不可用，任务已中断；已执行的操作请先核对。", resumable: true },
  repeated_tool_observation_after_feedback: { sentence: "工具重复返回相同结果，重试仍无进展，任务只完成了一部分。", resumable: true },
  no_effective_progress: { sentence: "连续排查没有获得新的有效证据，已结束本轮。", resumable: false },
  run_work_budget_exhausted: { sentence: "已达到本轮排查预算，任务尚未完成。", resumable: false },
  forced_final_synthesis_missing_evidence: { sentence: "本轮已收尾，仍缺少完成任务所需的验证证据。", resumable: false },
  termination_goal_unconfirmed: { sentence: "本轮已生成草稿并保存，但仍有部分结论未完成核实，已提前收尾。", resumable: true },
  completion_repair_budget_exhausted: { sentence: "本轮已达到收尾修复上限，已保留当前草稿。", resumable: true },
  repeated_completion_rejection: { sentence: "本轮多次未通过完成度校验，已提前结束并保留当前草稿。", resumable: true },
  machine_target_unknown: { sentence: "机器 ID 不存在，需要重新读取可用机器列表。", resumable: true },
  machine_timed_out: { sentence: "远端机器操作超时，执行结果尚未确认。", resumable: true },
  personal_deadline_exceeded: { sentence: "任务执行超时；请先查看执行轨迹，再缩小范围或分步重试。", resumable: true },
  self_timed_out: { sentence: "任务执行超时；请先查看执行轨迹，再缩小范围或分步重试。", resumable: true },
  timeout: { sentence: "任务执行超时；请先查看执行轨迹，再决定是否重试。", resumable: true },
  cancel_stop_unconfirmed: { sentence: "已请求取消，执行端尚未确认停止。请在 Console 查看执行轨迹，确认后再重试。", resumable: false },
  runtime_failed: { sentence: "任务执行失败。", resumable: true },
  model_refusal: { sentence: "模型拒绝回答，未生成有效答案。请检查备用模型配置后重试。", resumable: true },
  provider_timeout: { sentence: "等待模型响应超时，已保留当前进度。", resumable: true },
  provider_transport_error: { sentence: "模型网络连接中断，已保留当前进度。", resumable: true },
  provider_stream_failed: { sentence: "模型连接中断，任务未完成。", resumable: true },
  runtime_partial: { sentence: "任务只完成了一部分就结束了。", resumable: true },
  runtime_cancelled: { sentence: "任务被中止了。", resumable: true },
  executor_disconnected: { sentence: "执行服务中途断开，任务被中断。", resumable: true },
  executor_unavailable: { sentence: "执行服务当前不在线，任务没有开始。", resumable: true },
  executor_model_pending: { sentence: "执行服务还没有读取新的模型配置：它会在运行中的任务结束后重启并启用新模型，任务没有开始。请稍后重试。", resumable: true },
  executor_run_failed: { sentence: "执行服务运行失败。", resumable: true },
  executor_run_unknown: { sentence: "执行服务找不到这次运行，任务被中断。", resumable: true },
  executor_call_failed: { sentence: "与执行服务通信失败，任务被中断。", resumable: true },
  executor_knowledge_unsupported: { sentence: "执行服务不支持本次知识库接入，请更新执行服务后重试。", resumable: false },
  executor_mcp_unsupported: { sentence: "执行服务不支持本次 MCP 服务挂载，请更新执行服务后重试。", resumable: false },
  personal_mcp_unavailable: { sentence: "本次任务的 MCP 服务挂载不可用，请检查 MCP 服务配置后重试。", resumable: false },
  personal_mcp_visibility_unavailable: { sentence: "无法记录本次任务读取了私有 MCP 数据，为避免结果被公开，任务没有开始。请稍后重试。", resumable: true },
  personal_mcp_mount_failed: { sentence: "MCP 服务挂载失败，任务没有开始；失败详情见 Console「我的任务」的执行轨迹。", resumable: false },
  personal_knowledge_unavailable: { sentence: "本次任务的知识库接入不可用，请检查知识库配置后重试。", resumable: false },
  personal_knowledge_agent_unavailable: { sentence: "这个 Agent 或你对它的访问权限已不可用，知识库接入被拒绝。", resumable: false },
  personal_knowledge_not_entitled: { sentence: "你的帐号未获准访问 Agent 绑定的知识库，请检查知识库共享范围。", resumable: false },
  personal_knowledge_binding_changed: { sentence: "Agent 的知识库绑定已变化，请按最新配置重新发起任务。", resumable: false },
  personal_knowledge_source_unavailable: { sentence: "知识库来源未配置好或当前不可用，请检查本人知识库连接。", resumable: false },
  personal_knowledge_source_changed: { sentence: "知识库连接或帐号凭据已变化，请重新发起任务。", resumable: false },
  personal_knowledge_task_inactive: { sentence: "本次任务已结束或执行服务已断开，临时知识库接入已失效。", resumable: true },
  personal_agent_unavailable: { sentence: "这个 Agent 当前不可运行，任务没有开始。", resumable: true },
  acp_model_not_configured: { sentence: "本机编程 CLI 没有可用的模型，请先在运行它的电脑上配置模型。", resumable: false },
  acp_login_required: { sentence: "本机编程 CLI 没有登录，请先在运行它的电脑上登录。", resumable: false },
  acp_agent_busy: { sentence: "本机编程 CLI 正在启动或收尾，任务没有开始。", resumable: true },
  acp_spawn_failed: { sentence: "本机编程 CLI 无法启动，请检查它在运行它的电脑上是否安装完好。", resumable: false },
  acp_process_exited: { sentence: "本机编程 CLI 意外退出；部分步骤可能已经生效，请先核对结果。", resumable: true },
  acp_stdin_error: { sentence: "本机编程 CLI 意外退出；部分步骤可能已经生效，请先核对结果。", resumable: true },
  acp_rpc_timeout: { sentence: "本机编程 CLI 没有在时限内响应，任务没有开始。", resumable: true },
  acp_session_missing_id: { sentence: "本机编程 CLI 没有返回会话，请更新它后重试。", resumable: false },
  acp_waiting_for_person: { sentence: "本机编程 CLI 停在了一个这里无法处理的确认上，请到该 CLI 里处理。", resumable: false },
  acp_run_incomplete: { sentence: "本机编程 CLI 只完成了部分工作就停止了。", resumable: true },
  acp_model_auth: { sentence: "本机编程 CLI 使用的模型服务拒绝了认证，请在该 CLI 里检查 API Key 或登录状态。", resumable: false },
  acp_model_rate_limited: { sentence: "本机编程 CLI 使用的模型服务触发了限流。", resumable: true },
  acp_model_unreachable: { sentence: "本机编程 CLI 使用的模型服务暂时不可用。", resumable: true },
  acp_model_rejected: { sentence: "本机编程 CLI 使用的模型服务拒绝了请求，请在该 CLI 里检查所选模型。", resumable: false },
  acp_failed: { sentence: "本机编程 CLI 报告了错误。", resumable: true },
  personal_model_unavailable: { sentence: "模型当前不可用，任务没有开始。", resumable: true },
  console_restarted: { sentence: "Console 重启时任务仍在进行，已被中断。", resumable: true },
  interrupted_by_restart: { sentence: "Console 重启时任务仍在进行，已被中断；部分步骤可能已经生效，系统没有自动重做任何步骤，请先核对结果。", resumable: true },
  question_expired: { sentence: `这个问题在 ${PARK_TTL_HOURS} 小时内没有收到回复，任务已结束。`, resumable: false },
  approval_expired: { sentence: `审批在 ${PARK_TTL_HOURS} 小时内没有处理，已取消这一步，任务已结束。`, resumable: false },
  account_wait_expired: { sentence: `等待连接工作账号超过 ${PARK_TTL_HOURS} 小时，已取消这一步，任务已结束。`, resumable: false },
  authority_changed: { sentence: "等待确认的操作已失效（工作账号已断开或重新验证），已取消这一步，任务已结束。", resumable: false },
  park_scope_lost: { sentence: "等待你回复期间 Console 重启了，任务用到的知识库或工具连接已失效，无法接着做，任务已结束。请重新发起。", resumable: false },
  park_scope_revoked: { sentence: "等待你回复期间，任务用到的知识库或工具访问已被撤回（取消共享、移除或权限变化），无法接着做，任务已结束。请确认权限后重新发起。", resumable: false },
  park_scope_pinned_before_upgrade: { sentence: "这个任务是在系统升级前开始等待你回复的，升级后它用到的知识库或工具接入无法恢复，没法接着做，任务已结束。请重新发起。", resumable: false },
  park_continuation_lost: { sentence: "等待回复的运行已无法继续（执行服务已丢失它），任务已结束。", resumable: false },
  park_record_failed: { sentence: "无法保存任务的等待状态，任务已结束。", resumable: true },
  owner_cancelled: { sentence: "任务已取消。", resumable: false },
  execution_not_configured: { sentence: "此实例没有配置任务执行功能。", resumable: false },
  personal_executor_unavailable: { sentence: "执行服务未连接，任务没有开始。", resumable: true },
  personal_boundary_unverified: { sentence: "隔离边界尚未通过验证，任务没有开始。", resumable: true },
  personal_request_unknown: { sentence: "任务记录异常，无法继续。", resumable: false },
  unexpected_error: { sentence: "任务遇到未预期的错误。", resumable: true },
  verbatim_delivery_pending: { sentence: "任务已完成并通过检查，但答复暂时无法保存，尚未送达。", resumable: false },
  verbatim_delivery_failed: { sentence: "任务已完成并通过检查，但答复无法送达，且不会再重试。", resumable: false },
};

export function failureText(reason: string, taskShortId: string): string {
  let entry = Object.hasOwn(REASONS, reason) ? REASONS[reason] : undefined;
  if (entry === undefined && reason.startsWith("unanswerable_wait_")) entry = { sentence: "任务停在了一个无法回答的等待上，已结束。", resumable: true };
  else if (entry === undefined && reason.startsWith("bind_failed_")) entry = { sentence: "任务运行绑定失败，已结束。", resumable: true };
  else if (entry === undefined && reason.startsWith("runtime_")) entry = { sentence: "任务运行没有正常结束。", resumable: true };
  entry ??= { sentence: "任务没有完成。", resumable: true };
  return `${entry.sentence}（${reason}）${WHERE(taskShortId)}${entry.resumable ? RESUME : ""}`;
}

/** Content-free public task receipts: never accept model text or tool details. */
export function groupAcceptedText(taskShortId: string): string {
  return `任务 ${taskShortId} 已接收，正在安排执行。`;
}
export function groupProgressText(taskShortId: string, status: "queued" | "running", stage?: string): string {
  const stages: Record<string, string> = {
    run_started: "已开始执行", tool_batch: "正在调用工具", tool_batch_done: "工具调用完成", reply_started: "正在处理下一步",
  };
  const label = status === "queued" ? "仍在排队" : stage !== undefined && Object.hasOwn(stages, stage) ? stages[stage] : "仍在执行";
  return `任务 ${taskShortId} ${label}，完成后会回复。`;
}

export function questionText(question: string): string { return `任务需要你回复：\n${question}`; }
export function approvalNeededText(taskShortId: string): string { return `任务需要你确认一项操作，请在 Console「我的任务」处理。${WHERE(taskShortId)}`; }
/**
 * A write-tier MCP tool call waiting for the requester: the exact reply forms are fixed, the code ties the reply to this call.
 * `argsSummary` is already bounded and secret-scrubbed by the host; `minutes` is the real confirmation window.
 */
export function mcpConfirmationText(input: { agentName: string; serverId: string; tool: string; argsSummary: string; code: string; minutes: number; level?: "write" | "high" | undefined; reason?: "destructive" | "external_send" | undefined }): string {
  if (input.level === "high") {
    const why = input.reason === "external_send" ? "对外发送" : input.reason === "destructive" ? "破坏性" : "不可逆或影响较大";
    return `【高风险】${input.agentName} 请求执行 ${input.serverId} 的 ${input.tool}（高风险：${why}，执行后可能无法撤回）：${input.argsSummary}。每次都需要你单独确认：回复「确认 ${input.code}」执行，回复「取消 ${input.code}」拒绝，${input.minutes} 分钟内有效。`;
  }
  return `${input.agentName} 请求执行 ${input.serverId} 的 ${input.tool}（写操作）：${input.argsSummary}。回复「确认 ${input.code}」执行，回复「取消 ${input.code}」拒绝，${input.minutes} 分钟内有效。`;
}
/** The content-free variant a group sees in place of {@link mcpConfirmationText}. */
export function mcpConfirmationGroupSafeText(taskShortId: string, level?: "write" | "high"): string {
  return `任务 ${taskShortId} 在等发起人确认一项${level === "high" ? "高风险操作" : "写操作"}，详情已私信发给发起人。`;
}
/** A self-change approval (install/enable skill, change config) waiting for the Agent owner in the conversation. */
export function selfConfirmationText(input: { summary: string; code: string; minutes: number }): string {
  const base = `Agent 请求：${input.summary}，回复「确认 ${input.code}」同意，「取消 ${input.code}」拒绝，`;
  // A long window outlives the conversation: say where the change can still be decided once the task has ended or the Console restarted.
  return input.minutes >= 120 ? `${base}${Math.ceil(input.minutes / 60)} 小时内有效；任务结束或 Console 重启后请到应用或 Console 的变更确认里处理。` : `${base}${input.minutes} 分钟内有效。`;
}
/** A reply code whose task is no longer live (it finished, or the Console restarted): the change still waits, but not in this conversation. */
export const SELF_CODE_ENDED_TEXT = "这项变更仍在等你确认，但对应的任务已结束或 Console 已重启，不能再用对话里的确认码处理；请在应用或 Console 的变更确认里完成。";
/** A change that needs a value only the owner can supply (an API key): no reply code, and never type the value into the conversation. */
export function selfFieldsText(input: { summary: string }): string {
  return `Agent 请求：${input.summary}。这项变更需要你亲自填写密钥等信息，请在应用或 Console 的变更确认里完成，不要在对话里发送密钥。`;
}
export const SELF_NEEDS_APP_TEXT = "这项变更需要你亲自填写密钥等信息，不能在对话里确认；请在应用或 Console 的变更确认里完成，不要在对话里发送密钥。";
export function selfConfirmationGroupSafeText(taskShortId: string): string {
  return `任务 ${taskShortId} 的 Agent 请求修改自身配置或技能，等待发起人确认，详情已私信发给发起人。`;
}
/** Group variant when the initiator cannot be messaged privately: content-free, addressed to them, confirm in Console. */
export function selfConfirmationConsoleText(taskShortId: string): string {
  return `任务 ${taskShortId} 的 Agent 请求修改自身配置或技能，请发起人在 Console「我的任务」确认。`;
}
export const SELF_CONFIRMED_TEXT = "已确认，操作已执行。配置变更会对之后的运行生效。";
export const SELF_CANCELLED_TEXT = "已取消，未做任何修改。";
export const SELF_CONFIRM_FAILED_TEXT = "确认没有生效（Agent 已被修改或写入失败），请让 Agent 重新提出。";
export const MCP_CONFIRMED_TEXT = "已确认，正在执行";
export const MCP_CANCELLED_TEXT = "已取消";
export const MCP_CONFIRMATION_UNKNOWN_TEXT = "没有找到对应的待确认操作，可能已过期或已处理。";
export function accountNeededText(taskShortId: string): string { return `任务需要先连接工作账号，请在 Console 完成连接后继续。${WHERE(taskShortId)}`; }
/** Hints for a member sub-task (agent_call child) of a running task that needs the owner; `childTaskId` is the child's own id, where the action is taken. */
export function childQuestionText(agentName: string, childTaskId: string, question: string): string {
  return `成员子任务「${agentName}」需要你回复（子任务 ${childTaskId}）：\n${question}\n请在 Console「我的任务」打开该子任务回复。`;
}
export function childApprovalNeededText(agentName: string, childTaskId: string): string {
  return `成员子任务「${agentName}」需要你确认一项操作（子任务 ${childTaskId}），请在 Console「我的任务」打开该子任务处理。`;
}
export function childAccountNeededText(agentName: string, childTaskId: string): string {
  return `成员子任务「${agentName}」需要先连接工作账号（子任务 ${childTaskId}），请在 Console 完成连接后继续。`;
}
/** The content-free variant a group sees. */
export function childGroupSafeText(agentName: string, childTaskId: string): string {
  return `成员子任务「${agentName}」在等发起人处理（子任务 ${childTaskId}），请在 Console「我的任务」查看。`;
}
export function resultText(text: string): string { return text; }

export const ROBOT_SKIPPED_TAINTED_LINE = "此会话用过个人数据，结果没有推送到机器人。";
export const ROBOT_AMBIGUOUS_LINE = "你的消息可能指向多个机器人，系统没有推送；请写明机器人的名称。";
export const ROBOT_UNKNOWN_LINE = "没有找到你说的机器人（或绑定已停用），结果没有推送。";
export function robotNoteLine(note: "robot_ambiguous" | "robot_unknown"): string {
  return note === "robot_ambiguous" ? ROBOT_AMBIGUOUS_LINE : ROBOT_UNKNOWN_LINE;
}

export type GroupSafeKind = "question" | "result";
/**
 * The content-free status a group sees in place of model text. `private` says the full text went to the sender's own chat;
 * without it (the sender cannot be messaged directly) the text points to the Console instead.
 */
export function groupSafeStatus(kind: GroupSafeKind, taskShortId: string, delivery: "console" | "private" = "console"): string {
  if (delivery === "private") {
    return kind === "result"
      ? `任务 ${taskShortId} 已完成，完整结果已私信发给发起人。`
      : `任务 ${taskShortId} 在等发起人的回复，详情已私信发给发起人。`;
  }
  return kind === "result"
    ? `任务 ${taskShortId} 已完成，结果请在 Console「我的任务」查看。`
    : `任务 ${taskShortId} 在等你的回复，请在 Console「我的任务」查看并回复。`;
}

/** Workbench only: the text fallback beside an approval card. DingTalk keeps `approvalNeededText` (it points to the Console). */
export const WORKBENCH_APPROVAL_TEXT = "任务需要你确认一项操作，请在下方卡片中处理";
/** Workbench only: what the card shows once the decision has been settled; fixed host text. */
export const WORKBENCH_DECISION_TEXT = {
  approved: "已批准",
  rejected: "已拒绝",
  expired: "已过期或已变化",
} as const;

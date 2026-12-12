import { loopView } from "../../loops/execution-port.ts";
import { loopCheckpointBlock } from "../../loops/checkpoint-state.ts";
import { blockedLoopNotice, loopBlockDedupeKey } from "../../loops/block-notice.ts";
import { loopResumeNotice } from "../../loops/resume-notice.ts";
import type { LoopRecord } from "../../loops/store.ts";
import { loopConversationKey, queueChannelSteering } from "../../loops/channel-steering.ts";
import { planResult } from "./delivery-port.ts";
import { ConversationFollowupStore, conversationLaneKey, type ConversationFollowupRow, type RetainedFollowupIntent } from "./conversation-followups.ts";
import type { ConversationFollowup, FollowupReceipt, FollowupRoute } from "../../runtime/conversation-followups.ts";
import { collectPublicConversation } from "./channel-public-context.ts";
import type { ScheduleConversationDelivery } from "./schedule-conversation.ts";
import type { ChannelGuestAnswer } from "./channel-guest.ts";
import type { RuntimeImageAttachment } from "../../intake/intake-model.ts";
/**
 * Console-process side of the channel ledger: turns queued intake (what a DingTalk sender asked an installed Agent) into
 * personal tasks owned by the bound user, then watches those tasks and queues the host-authored messages to send back.
 * Everything it needs from the outside is an injected port, so nothing here assumes one user or one account: the
 * single-user restriction of the first release lives only in the `admission` port.
 */
import { createHash, randomUUID } from "node:crypto";
import { DINGTALK_MESSAGE_PREFIX, dingTalkMessageArgsSchema, type DingTalkMessageArgs, type DingTalkMessageResult } from './dingtalk-message-protocol.ts';
import { SelfExecutionError } from './self-protocol.ts';
import type { AgentDefinition } from "../../domain.ts";
import type { EnqueueDeliveryInput, SubmitIntakeInput } from "./channel-ledger.ts";
import { ChannelLedgerError, type DecisionView, type ChannelSender, type ChannelTaskLedger, type ConversationKind, type DeliveryAudience, type DeliveryKind, type DeliveryTargetKind, type DeliveryView, type IntakeView, type ResultRobotNote, type SessionScope, type SessionView } from "./channel-ledger.ts";
import { MCP_CANCELLED_TEXT, MCP_CONFIRMATION_UNKNOWN_TEXT, SELF_CANCELLED_TEXT, SELF_CODE_ENDED_TEXT, SELF_CONFIRMED_TEXT, SELF_CONFIRM_FAILED_TEXT, SELF_NEEDS_APP_TEXT, selfConfirmationConsoleText, selfFieldsText, selfConfirmationGroupSafeText, selfConfirmationText, MCP_CONFIRMED_TEXT, mcpConfirmationGroupSafeText, mcpConfirmationText, accountNeededText, childAccountNeededText, childApprovalNeededText, childGroupSafeText, childQuestionText, approvalNeededText, BINDING_EXPIRED_TEXT, WORKBENCH_APPROVAL_TEXT, WORKBENCH_DECISION_TEXT, failureText, groupAcceptedText, groupProgressText, groupSafeStatus, questionText, rejectionText, resultText, robotNoteLine, ROBOT_SKIPPED_TAINTED_LINE } from "./channel-messages.ts";
import { buildRegistrationGuide, buildRegistrationGroupReply, isOnboardingPrivateKey, isOnboardingReceiptKey, ONBOARDING_PRIVATE_KEY, ONBOARDING_RECEIPT_KEY } from "./registration-help.ts";
import { PersonalControlError } from "./control-store.ts";
import { parseMcpConfirmationReply } from "./mcp-approvals.ts";
import { acceptedOrThrow, createAnswerCollector, type AnswerCollector } from "./delivery-port.ts";
import type { TaskDelegation } from "./team-snapshot.ts";
import type { PersonalTaskPolicy } from "./model.ts";
import type { PersonalToolsService } from "./service.ts";
import type { PersonalTaskView } from "./http-contract.ts";
import { followupMessageId, followupOfMessageId } from "./agent-calls.ts";
import { AGENT_CALL_LIMITS } from "./agent-call-limits.ts";
import { PersonalTraceStore } from "../../trace/trace-store.ts";
import type { TraceJson, TraceStep, TraceStepInput } from "../../trace/run-trace.ts";
import { MONOLOGUE_FALLBACK_ZH, MONOLOGUE_WINDOW_LINES, monologueFromTrace } from "../../presentation/run-narration.ts";
import { log, rateLimited } from "../../observability/logger.ts";
import { principalAccountId, type RunAuthority } from "../run-authority.ts";
import type { ReadPage } from "./run-events/log-store.ts";
import type { LoggedEvent } from "./run-events/model.ts";
import { chooseDeliveryMode, type DeliveryMode, type DeliveryModeInput } from "./run-events/mode.ts";
import { cardAfterQuestion, cardStartSeq } from "./run-events/card-segment.ts";
import type { ParentEventSink } from "./run-events/parent-sink.ts";
import { provisionableStaff } from "../channel-sender-context.ts";

export type DeliveryContentKind = "question" | "approval_needed" | "account_needed" | "result" | "failure";
export interface DeliveryPlan { targetKind: DeliveryTargetKind; audience: DeliveryAudience; text: string; dedupeSuffix: "" | ":private" | ":robot"; robotId?: string }
export type PublishTarget = "conversation" | "robot";
export interface PublishState { conversationKind: ConversationKind; tainted: boolean; targets: Array<{ target: PublishTarget; state: "available" | "queued" | "sent" | "failed" }> }
export type RobotDecision = "queued" | "skipped_tainted" | "none";
/** At most this many Workbench shared tasks of one installation run at the same time. */
export const SHARED_TASKS_PER_INSTALLATION = 2;
/** Detached-call follow-ups waiting for their conversation to be free: at most this many calls, each for at most an hour, a few per tick. */
const FOLLOWUP_PENDING_MAX = 256;
const FOLLOWUP_PENDING_TTL_MS = 3_600_000;
const FOLLOWUP_PER_TICK = 8;
const FOLLOWUP_BUSY = "agent_call_busy";
/** The identity of a direct conversation as a lead sees it: what a later turn of the same Agent for the same requester must match. */
const conversationKeyOf = (intake: IntakeView): string => JSON.stringify([intake.provider, intake.connectionScope, intake.conversationId, intake.agentOwnerId, intake.agentId, intake.sender.subjectKind, intake.sender.subjectId]);

/**
 * Who sees what, decided by the host alone. A direct chat gets the full text. In a group, host-authored texts go to the
 * conversation as they are; model text goes there in full only while the private session has never touched personal data.
 * Once it has, the conversation gets the safe status and the full text goes only to the initiator's own chat (when they can be
 * messaged directly). Model text must never sit in a `conversation` delivery of a tainted session.
 */
export function deliveryPlan(input: { conversationKind: ConversationKind; kind: DeliveryContentKind; tainted: boolean; recipientAddressable: boolean; content: { text: string; safeText: string }; robot?: { robotId: string | null; note: ResultRobotNote | null } }): DeliveryPlan[] {
  return deliveryPlanWithRobot(input).plans;
}

/**
 * The same plan plus the robot decision. A bound robot may receive a result only when the session never touched personal data;
 * the robot copy carries the plain result text and goes last in the array (the caller enqueues in reverse, so it is queued before
 * the `result` delivery). Explanation lines (tainted / unclear robot) go only into texts the initiator alone sees; in an untainted
 * group the conversation text is the initiator's text, so only the robot-note lines (never the taint line) are added there.
 */
export function deliveryPlanWithRobot(input: { conversationKind: ConversationKind; kind: DeliveryContentKind; tainted: boolean; recipientAddressable: boolean; content: { text: string; safeText: string }; robot?: { robotId: string | null; note: ResultRobotNote | null } }): { plans: DeliveryPlan[]; robot: RobotDecision } {
  const { conversationKind, kind, tainted, recipientAddressable, content } = input;
  const base = basePlan({ conversationKind, kind, tainted, recipientAddressable, content });
  const wantsRobot = kind === "result" && input.robot !== undefined && input.robot.robotId !== null;
  const lines: string[] = [];
  if (kind === "result" && input.robot !== undefined) {
    if (wantsRobot && tainted) lines.push(ROBOT_SKIPPED_TAINTED_LINE);
    if (input.robot.note !== null) lines.push(robotNoteLine(input.robot.note));
  }
  const noteOnly = lines.filter((l) => l !== ROBOT_SKIPPED_TAINTED_LINE);
  const plans = base.map((p) => {
    const extra = p.audience === "initiator" ? lines : p.audience === "conversation" && !tainted && modelTextKind(kind) ? noteOnly : [];
    return extra.length === 0 ? p : { ...p, text: `${p.text}\n\n${extra.join("\n")}` };
  });
  if (wantsRobot && !tainted) {
    plans.push({ targetKind: "robot", audience: "public", text: content.text, dedupeSuffix: ":robot", robotId: input.robot!.robotId! });
    return { plans, robot: "queued" };
  }
  return { plans, robot: wantsRobot ? "skipped_tainted" : "none" };
}

const modelTextKind = (kind: DeliveryContentKind): boolean => kind === "question" || kind === "result";

function basePlan(input: { conversationKind: ConversationKind; kind: DeliveryContentKind; tainted: boolean; recipientAddressable: boolean; content: { text: string; safeText: string } }): DeliveryPlan[] {
  const { conversationKind, kind, tainted, recipientAddressable, content } = input;
  if (conversationKind === "direct") return [{ targetKind: "direct", audience: "initiator", text: content.text, dedupeSuffix: "" }];
  const modelText = kind === "question" || kind === "result";
  if (!modelText || !tainted) return [{ targetKind: "conversation", audience: "conversation", text: content.text, dedupeSuffix: "" }];
  const plans: DeliveryPlan[] = [{ targetKind: "conversation", audience: "conversation", text: content.safeText, dedupeSuffix: "" }];
  if (recipientAddressable) plans.push({ targetKind: "direct", audience: "initiator", text: content.text, dedupeSuffix: ":private" });
  return plans;
}

/** Wiring for the per-task streaming exit: mode inputs, the parent-process event sink, log reads and producer drain state. */
export interface ChannelStreamingPorts {
  modeInput(ctx: { userId: string; intake: IntakeView }): DeliveryModeInput;
  sink(ctx: { userId: string; taskId: string }): ParentEventSink | null;
  readPage(taskId: string, after: number, limit: number): ReadPage;
  producerDrained(taskId: string): boolean;
  terminal?(taskId: string): LoggedEvent | null;
}
export interface ChannelTaskCoordinatorPorts {
  schedules?: ScheduleConversationDelivery;
  ledger: ChannelTaskLedger;
  followups?: ConversationFollowupStore;
  /** `intake` is the row being resolved; a workbench sender is an account that must equal the row's host account and Agent owner. */
  resolveSender(sender: ChannelSender, intake: IntakeView): { userId: string } | null;
  /**
   * R3: whether a parked intake may resume now. Absent: it resumes when `resolveSender` finds the sender (today's behaviour). R4 plugs
   * "the work account is connected" in here. The row still needs a resolvable sender to run; a `false` (or a throw) keeps it parked.
   */
  parkedIntakeReady?(intake: IntakeView): boolean;
  /**
   * R2: a DingTalk staff identity on a trusted connection IS an account. Called only when `resolveSender` found nobody, the sender is
   * `staff` with a corp id, on DingTalk. The host reads the auto-provision settings (enabled, per-corp cap) and the store creates (or
   * links, across connections) the account. `refused` is a stable reason; null/throw leaves today's guest/park path untouched.
   */
  provisionDingTalkAccount?(identity: { clientId: string; corpId: string; subjectKind: "staff"; subjectId: string; displayName: string }, intake: IntakeView):
    { userId: string; outcome: "created" | "linked" | "existing" } | { refused: "disabled" | "cap" | "account_disabled" } | null;
  /** Workbench-only: verify the owner-selected share against the current host record. */
  resolveCapabilitySource?(intake: IntakeView): { accountId: string; pluginIds: string[] } | { refused: string };
  deriveWorkbenchLoopIntake?(anchor:IntakeView, messageId:string, text:string):SubmitIntakeInput;
  workbenchRoomInput?(intake: IntakeView): { message: string; input: string } | null;
  /** A requester cancelled their Agent task in a room: the chains it belongs to stop relaying. */
  workbenchRoomCancelled?(intake: IntakeView): void;
  admission(ctx: { userId: string; intake: IntakeView }): { allowed: true } | { allowed: false; reason: string } | Promise<{ allowed: true } | { allowed: false; reason: string }>;
  loadAgent(ref: { ownerAccountId: string; agentId: string }): AgentDefinition | null;
  /** QA-lane S2: whether the intake's conversation is 「仅问答」 (`taskMode: answer_only`). Absent: only the deprecated Agent flag is consulted. */
  answerOnlyInstallation?(installationId: string): boolean;
  policyFor(ctx: { userId: string; intake: IntakeView }): PersonalTaskPolicy;
  tasks: Pick<PersonalToolsService, "admitChannelTask" | "channelTaskOutcome" | "recordChannelStep" | "replyChannelTask" | "cancelTask">
    /** Workbench only: pending approvals (task), the owner's decision (decideApproval) and the latest host step (trace). Without them a workbench task shows no card or step. */
    & {
      steerChannelTask?(userId: string, requestId: string, followup: ConversationFollowup, onRouted?: (route: FollowupRoute) => Promise<void>): Promise<FollowupReceipt>;
      recoverChannelFollowup?(userId: string, requestId: string, followup: ConversationFollowup, onRouted?: (route: FollowupRoute) => Promise<void>): Promise<FollowupReceipt>;
      classifyPausedChannelFollowup?(userId: string, requestId: string, followup: ConversationFollowup): Promise<FollowupReceipt>;
      classifyRetainedChannelFollowup?(userId: string, requestId: string, followup: ConversationFollowup): Promise<FollowupReceipt>;
    }
    & Partial<Pick<PersonalToolsService, "task" | "decideApproval" | "trace" | "decideMcpConfirmation" | "decideSelfConfirmation" | "hasPendingSelfCode" | "channelSessionPartition" | "loops" | "verifyLoopCycle"
      | "detachedFollowup" | "detachedCallInfo" | "detachedChain" | "unsettledDetachedCalls" | "cancelDetachedCalls">>;
  streaming?: ChannelStreamingPorts;
  /** Where deliveries without a task are traced (installation layout). Defaults to a trace store under the ledger's data root. */
  installationTrace?: Pick<PersonalTraceStore, "appendTo">;
  /** Completion-only Q&A with host-scoped conversation knowledge. It MUST expose no execution tools. */
  guestAnswer?: (input: { intake: IntakeView; agent: AgentDefinition; text: string; images?: readonly RuntimeImageAttachment[]; senderContext?: { bound: true; taskDenialReason: string } }) => Promise<ChannelGuestAnswer>;
  /** Operator-configured reachable Console origin, never a value from the incoming message. */
  consoleOrigin?: string;
  /**
   * R4: issues a one-time Console login link (spec 5.5) for the account behind a bound DingTalk staff sender and returns the full
   * URL. Throws a LINK_RATE_LIMITED error inside the 30-second cooldown. The coordinator only calls it for `staff` senders.
   */
  issueLoginLink?(userId: string, purpose: "login" | "link_existing" | `connect:${string}`, identity: { clientId: string; corpId: string; subjectId: string }): { url: string };
  /**
   * R4 scene D: the work-account provider a task that is `waiting_for_account` still lacks (null: none / unknown). This hooks the
   * hold the personal runtime puts on a tool call whose pinned account is not connected (`parent-port.ts` `accountReady`), not a deny code.
   */
  needsConnection?(ctx: { userId: string; requestId: string }): string | null;
  /** R4: whether the user's account for `provider` is connected right now (what the Console shows as 已连接). */
  providerConnected?(userId: string, provider: string): boolean;
  /** R4: re-checks a waiting task against the now-connected accounts and wakes it (the Console's 继续). True when it resumed. */
  resumeConnected?(ctx: { userId: string; requestId: string }): Promise<boolean>;
  owner?: string;
  now?: () => number;
  /** Pause between attempts to hand an answer to a parked task whose service is not ready yet (executor link reconnecting after a restart). Default 1000 ms. */
  replyRetryDelayMs?: number;
  /** How long an intake of a not-yet-bound sender waits for the binding (default 30 minutes). */
  bindingTtlMs?: number;
  pollMs?: number;
  staleAfterMs?: number;
}

type WorkbenchAuthority = RunAuthority & { delegation?: TaskDelegation };
interface Watch { intake: IntakeView; userId: string; requestId: string; scopeKey: string; epoch: number; taintNoted: boolean; last: string | null; counts: Record<"question" | "approval" | "account", number>; seeded: boolean; live: WorkbenchLive; mode: DeliveryMode | null; streamId: string; lastReadSeq: number; modePending: number; modePendingReason: string | null; childHinted: Set<string>; authority: WorkbenchAuthority; delegated: boolean; connectProvider: string | null; reparked: boolean; request: { text: string; images?: readonly RuntimeImageAttachment[] } | null }
/** What the coordinator remembers to keep a workbench conversation's running state and approval cards current. */
interface WorkbenchLive { statusKey: string | null; step: string; recent: string[]; stepAt: number; traceAfter: number; offered: Set<string>; steps: TraceStep[] }
/** A task the bound account runs itself. Workbench uses the same shape: the sender is the account, so requester.accountId equals the principal. */
const ownAuthority = (sender: ChannelSender, userId: string): RunAuthority =>
  ({ principal: { kind: "account", accountId: userId }, requester: { kind: "channel_member", sender, accountId: userId } });
const sharedAuthority = (sender: ChannelSender, accountId: string, delegation: TaskDelegation): WorkbenchAuthority =>
  ({ principal: { kind: "account", accountId }, requester: { kind: "channel_member", sender, accountId: null }, delegation });
/** Restart reconstructs only addressing; persisted task admission owns the selected capabilities. */
const authorityOfIntake = (intake: IntakeView, userId: string): WorkbenchAuthority =>
  intake.provider === "workbench" && intake.capabilitySource !== null
    ? sharedAuthority(intake.sender, userId, { kind: "account_share", installationId: intake.installationId, pluginIds: [...intake.capabilitySource.pluginIds], shareRevision: intake.capabilitySource.bindingEpoch, requester: { subjectKind: intake.sender.subjectKind, subjectId: intake.sender.subjectId, displayName: intake.sender.displayName } })
    : ownAuthority(intake.sender, userId);
const freshLive = (): WorkbenchLive => ({ statusKey: null, step: "", recent: [], stepAt: 0, traceAfter: 0, offered: new Set(), steps: [] });
/** The task states a workbench conversation shows; the rest (terminal) clear the running state through the result delivery. */
export const WORKBENCH_TASK_STATES = { queued: "queued", running: "running", waiting_for_input: "waiting_for_input", waiting_for_approval: "waiting_for_approval", waiting_for_account: "account_needed" } as const;
export type WorkbenchTaskState = typeof WORKBENCH_TASK_STATES[keyof typeof WORKBENCH_TASK_STATES];
const STATE_TEXT: Record<WorkbenchTaskState, string> = {
  queued: "排队中", running: "任务执行中", waiting_for_input: "等待你回答", waiting_for_approval: "等待你批准", account_needed: "需要连接账号",
};
/** Trace kinds the run narration reads (all origins); every other step is ignored. */
const NARRATION_KINDS = new Set(["task.admitted", "run.prepared", "run.started", "run.completed", "run.failed", "model.requested", "model.text", "model.tool.request.completed"]);
const NARRATION_LIFECYCLE = new Set(["task.admitted", "run.prepared", "run.started", "run.completed", "run.failed"]);
/** Non-lifecycle steps kept in memory per watched task; older ones fall out (the headline only needs the newest). */
const NARRATION_KEEP = 400;
const NARRATION_TEXT_CHARS = 300;
const STEP_POLL_MS = 2_000;
/** A trace step reduced to what the presenter reads; long strings are capped so a tracked task holds little memory. */
/** Keeps every lifecycle step and the newest {@link NARRATION_KEEP} others, in order; trims only once the list has grown past twice that. */
export function trimNarrationSteps(steps: TraceStep[], keep = NARRATION_KEEP): TraceStep[] {
  if (steps.length <= keep * 2) return steps;
  const others = steps.filter(s => !NARRATION_LIFECYCLE.has(s.kind));
  const dropped = new Set(others.slice(0, Math.max(0, others.length - keep)));
  return steps.filter(s => !dropped.has(s));
}
function compactNarrationStep(item: TraceStep): TraceStep {
  const obj = (v: unknown): Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
  const pick = (from: Record<string, unknown>, keys: readonly string[]): Record<string, TraceJson> => {
    const out: Record<string, TraceJson> = {};
    for (const key of keys) { const v = from[key]; if (typeof v === "string") out[key] = v.slice(0, NARRATION_TEXT_CHARS); }
    return out;
  };
  const d = obj(item.detail);
  let detail: Record<string, TraceJson> | undefined;
  if (item.kind === "model.text") detail = pick(d, ["text"]);
  else if (item.kind === "model.tool.request.completed") {
    const rawArgs = obj(d.arguments);
    const args: Record<string, TraceJson> = pick(rawArgs, ["query", "question", "purpose", "note", "status", "title", "url", "path", "file_path"]);
    if (Array.isArray(rawArgs.items)) {
      const items = rawArgs.items.slice(0, 6).flatMap((entry) => {
        const title = obj(entry).title;
        return typeof title === "string" && title.trim() !== "" ? [{ title: title.slice(0, 120) }] : [];
      });
      if (items.length > 0) args.items = items;
    }
    detail = { ...pick(d, ["projected_tool_name", "name"]), arguments: args };
  }
  return { seq: item.seq, at: item.at, origin: item.origin, kind: item.kind, level: item.level, title: "", ...(detail === undefined ? {} : { detail }) };
}
const DECISION_STALE_MS = 60_000;
const APPROVAL_ITEMS_MAX = 30;
// eslint-disable-next-line no-control-regex
const STEP_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu;
/** Where the person reads the reply; only used in task trace titles. */
const channelLabel = (provider: IntakeView["provider"]): string => provider === "workbench" ? "工作台" : "钉钉";
const TERMINAL = new Set(["completed", "failed", "cancelled", "unavailable", "unknown"]);
const CLAIM_LIMIT = 20;
/** A parked intake (sender not registered / work account not connected yet) waits this long for the missing step (6A.4; 15 -> 30 minutes in R3). */
export const BINDING_TTL_MS = 30 * 60_000;
const PARKED_LIMIT = 50;
/** A request parked for a work account is re-parked at most this many times (a connected account that is still refused is not the missing step). */
const PARK_CONNECT_ROUNDS = 3;
/** Scene C (spec 5.4): the first private message to an account that was just created from the sender's DingTalk identity. */
export const onboardingWelcomeText = (agentName: string, bindingUrl?: string): string => bindingUrl === undefined ?
  `你好，我是 ${agentName.trim() === "" ? "VoxLoom" : agentName.trim()}。我已经认出你的钉钉企业身份并为你创建了 VoxLoom 帐号，现在可以直接给我派任务。需要我用你的工作帐号（a1 / GitHub / DWS）做事时，我会在这里发连接链接；你也可以随时说「连接 a1」。说「打开管理台」可以进 Console。` :
  `你好，我是 ${agentName.trim() === "" ? "VoxLoom" : agentName.trim()}。现在可以直接给我派任务。\n这是你的帐号绑定入口（10 分钟内有效，只能使用一次，请勿转发）：${bindingUrl}\n已有 VoxLoom 帐号：打开链接，用原帐号密码登录即可关联，已有任务会保留。没有已有帐号：在页面选择「没有已有帐号，直接使用」。`;
const WATCH_LIMIT = 200;
const REBUILD_SCAN = 500;
const RECEIPT_LIMIT = 500;
const STREAM_SEED_PAGES = 20;

const streamPayloadDigest = (kind: string, readSeqFrom: number, readSeqTo: number): string =>
  createHash("sha256").update(JSON.stringify({ kind, readSeqFrom, readSeqTo }), "utf8").digest("hex");

/** R4 scene D/E command texts (spec 5.4). The URL is the only variable part and appears nowhere but the card. */
export const LOGIN_LINK_GROUP_TEXT = "请私聊我（点我的头像）发送这条指令。";
export const CONSOLE_ORIGIN_MISSING_TEXT = "管理员尚未配置管理台地址。";
export const LOGIN_LINK_RATE_LIMITED_TEXT = "刚刚已经发过链接了，请 30 秒后再试。";
export const LOGIN_LINK_FAILED_TEXT = "暂时无法生成链接，请稍后再试。";
const PROVIDER_LABELS: Readonly<Record<string, string>> = { a1: "a1", github: "GitHub", dws: "DWS" };
export const providerLabel = (provider: string): string => PROVIDER_LABELS[provider] ?? provider;
export const loginLinkCardText = (url: string): string => `这是你的管理台登录链接（10 分钟内有效，只能用一次，请勿转发）：${url}\n如需长期用密码登录，可在管理台「我的账号」里设置密码。`;
export const connectCommandCardText = (provider: string, url: string): string => `点下面的链接，在浏览器里登录一次即可连接你的 ${providerLabel(provider)} 帐号（10 分钟内有效）：${url}`;
export const linkExistingCardText = (url: string): string => `如果你已有用密码注册的 VoxLoom 帐号，点此链接（10 分钟内有效）用密码登录一次，就会把当前钉钉身份关联到那个帐号：${url}`;
export const connectPromptText = (provider: string, url: string): string => `这一步需要用你的 ${providerLabel(provider)} 帐号。点链接在浏览器里登录一次即可连接（10 分钟内有效）：${url}\n连接后我会接着做。`;
export const connectGroupReceiptText = (senderName: string, provider: string): string => {
  // eslint-disable-next-line no-control-regex
  const name = senderName.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 40).trim();
  return `${name === "" ? "" : `@${name} `}这件事需要用你自己的 ${providerLabel(provider)} 帐号。我已经私聊你了，请在私聊里连接后我会接着做。`;
};
interface LoginCommand { purpose: "login" | "link_existing" | `connect:${string}`; card(url: string): string }
/** Exact-match commands only, after trimming and dropping width variants and punctuation, so 「登录。」 and 「连接 GitHub！」 match but 「帮我登录」 does not. */
export function parseLoginCommand(text: string): LoginCommand | null {
  const t = text.normalize("NFKC").replace(/[\s。.!！?？,，;；:：、~～…]+/gu, "").toLowerCase();
  if (t === "登录" || t === "打开管理台") return { purpose: "login", card: loginLinkCardText };
  if (t === "关联已有帐号" || t === "关联已有账号") return { purpose: "link_existing", card: linkExistingCardText };
  const connect = /^连接(a1|github|dws)$/u.exec(t);
  if (connect !== null) { const provider = connect[1]!; return { purpose: `connect:${provider}`, card: url => connectCommandCardText(provider, url) }; }
  return null;
}

export class ChannelTaskCoordinator {
  readonly #p: ChannelTaskCoordinatorPorts;
  readonly #owner: string;
  readonly #watch = new Map<string, Watch>();
  #rebuilt = false;
  /** A task could not be watched because the list was full; the ledger still has it, so it is picked up by a later rebuild. */
  #overflow = false;
  #timer: ReturnType<typeof setInterval> | null = null;
  #running = false;
  #installationTrace: Pick<PersonalTraceStore, "appendTo"> | null = null;
  /** Settled detached calls whose follow-up is not yet delivered (call id -> first noted at); rebuilt from the collaboration store after a restart. */
  readonly #followupPending = new Map<string, number>();
  /** Per-followup dispatch backoff keyed by followup id; resets immediately whenever the target task changes state. */
  readonly #followupBackoff = new Map<string, { stateKey: string; attempts: number; nextAt: number }>();

  /** Channel answers and the owner's Workbench decisions go through the delivery port's answer funnel; the service keeps every check. */
  readonly #answers: AnswerCollector<PersonalTaskView>;

  constructor(ports: ChannelTaskCoordinatorPorts) {
    this.#p = ports;
    this.#owner = ports.owner ?? `console:${randomUUID()}`;
    this.#answers = createAnswerCollector<PersonalTaskView>({
      reply: (userId, taskId, _revision, text) => this.#p.tasks.replyChannelTask(userId, taskId, text),
      decide: input => this.#p.tasks.decideApproval!(input.userId, input.taskId, input.approvalId, input.expectedRevision, input.decision),
    });
  }

  start(): void {
    if (this.#timer !== null) return;
    const timer = setInterval(() => { void this.tick(); }, this.#p.pollMs ?? 1_000);
    (timer as { unref?: () => void }).unref?.();
    this.#timer = timer;
  }
  stop(): void {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** One bounded pass. Never throws and never overlaps itself. */
  async tick(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      if (!this.#rebuilt || (this.#overflow && this.#watch.size < WATCH_LIMIT)) { this.#overflow = false; this.#rebuild(); this.#rebuilt = true; }
      await this.#followupDeliveryPass();
      await this.#claimPass();
      await this.#parkedPass();
      await this.#watchPass();
      await this.#followupPass();
      this.#syncLoopStreams();
      this.#loopBlockPass();
      await this.#decisionPass();
      this.#registrationReceiptPass();
      this.#receiptPass();
    } catch (error) {
      // Repeated failures stay visible: at most one line a minute, not one for the process lifetime.
      if (rateLimited("channel_coordinator_tick_failed", 60_000)) log("warn", "channel-coordinator", "channel_coordinator_tick_failed", { error: error instanceof Error ? error.name : "unknown" });
    } finally { this.#running = false; }
  }

  /**
   * The conversation a later turn of the lead can be started in, as an identity string; null for a request without one (a shared or room
   * conversation, a group, a loop cycle, a schedule, a task that did not come in through a channel). Never throws.
   */
  agentCallConversation(requestId: string): string | null {
    try {
      const intake = this.#p.ledger.findIntakeByRequest(requestId);
      if (intake === null || intake.conversationKind !== "direct" || intake.capabilitySource !== null || intake.loopOrigin || intake.scheduleOrigin
        || /^(room|roomtask|shared):/u.test(intake.conversationId) || this.#answerOnly(intake)) return null;
      return conversationKeyOf(intake);
    } catch { return null; }
  }

  /** A detached call settled or needs its lead: its follow-up is delivered by a later tick once the conversation can take it. */
  notifyAgentCallSettled(callId: string): void {
    if (this.#followupPending.has(callId)) return;
    if (this.#followupPending.size >= FOLLOWUP_PENDING_MAX) this.#followupPending.delete(this.#followupPending.keys().next().value!);
    this.#followupPending.set(callId, (this.#p.now ?? Date.now)());
  }

  async #followupDeliveryPass(): Promise<void> {
    if (this.#followupPending.size === 0 || this.#p.tasks.detachedFollowup === undefined) return;
    const now = (this.#p.now ?? Date.now)();
    let tried = 0;
    for (const [callId, since] of [...this.#followupPending]) {
      if (now - since > FOLLOWUP_PENDING_TTL_MS) { this.#followupPending.delete(callId); continue; }
      if (tried >= FOLLOWUP_PER_TICK) break;
      tried += 1;
      let finished = false;
      try { finished = await this.#deliverFollowup(callId); } catch { finished = false; }
      if (finished) this.#followupPending.delete(callId);
    }
  }

  /**
   * Starts the lead's follow-up turn for one settled detached call: a system-authored intake in the lead's own conversation (same sender,
   * same Agent, same session), so the turn has the earlier context and its answer goes to the conversation like any task's. True when
   * nothing more is owed for the call now; false to try again on a later tick (the lead or the conversation is still busy).
   */
  async #deliverFollowup(callId: string): Promise<boolean> {
    const tasks = this.#p.tasks;
    const owed = tasks.detachedFollowup!(callId);
    if (owed === "skip") return true;
    if (owed === "wait") return false;
    const anchor = this.#p.ledger.findIntakeByRequest(owed.parentRequestId);
    if (anchor === null || this.agentCallConversation(owed.parentRequestId) === null || anchor.agentOwnerId !== owed.caller.ownerAccountId || anchor.agentId !== owed.caller.agentId) return true;
    let sender: { userId: string } | null = null;
    try { sender = this.#p.resolveSender(anchor.sender, anchor); } catch { /* the conversation is no longer valid for this requester */ }
    const agent = this.#p.loadAgent({ ownerAccountId: anchor.agentOwnerId, agentId: anchor.agentId });
    if (sender === null || sender.userId !== owed.userId || agent === null || !agent.enabled || agent.kind !== "local") return true;
    const delivered = (id: string) => {
      let count = 0, last: IntakeView | null = null;
      for (let n = 1; n <= AGENT_CALL_LIMITS.maxFollowupTurnsPerChain; n += 1) {
        const row = this.#p.ledger.findIntakeByMessage({ provider: anchor.provider, sender: anchor.sender, conversationId: anchor.conversationId,
          messageId: followupMessageId(id, n), agentOwnerId: anchor.agentOwnerId, agentId: anchor.agentId });
        if (row === null) break;
        count = n; last = row;
      }
      return { count, last };
    };
    const own = delivered(callId);
    // This settle was already delivered (a refused-as-busy delivery does not count: it is tried again with the next index).
    if (own.last !== null && own.last.receivedAt >= owed.updatedAt && own.last.reason !== FOLLOWUP_BUSY) return true;
    // No ping-pong: a call delivers at most three follow-ups (the last is kept for its end) and one original request at most eight turns in all
    // (six before its end states), whoever settles the children its follow-up turns dispatch.
    if (own.count + 1 > (owed.terminal ? 3 : 2)) return true;
    const turns = tasks.detachedChain!(owed.chainId).reduce((total, id) => total + delivered(id).count, 0);
    if (turns >= (owed.terminal ? AGENT_CALL_LIMITS.maxFollowupTurnsPerChain : AGENT_CALL_LIMITS.maxFollowupTurnsPerChain - 2)) return true;
    if (!this.#laneFree(anchor, sender.userId)) return false;
    this.#p.ledger.submitIntake({ provider: anchor.provider, hostAccountId: anchor.hostAccountId, connectionId: anchor.connectionId, installationId: anchor.installationId,
      conversationId: anchor.conversationId, conversationKind: "direct", messageId: followupMessageId(callId, own.count + 1), sender: anchor.sender,
      agentOwnerId: anchor.agentOwnerId, agentId: anchor.agentId, agentRevision: agent.revision, text: owed.text, ingressIsolated: anchor.ingressIsolated,
      ...(anchor.ingressRobotCode ? { ingressRobotCode: anchor.ingressRobotCode } : {}) });
    return true;
  }

  /** Whether the conversation's lane has nothing queued, claimed or running (a turn started now cannot run beside another one). `except` is an intake that is itself the candidate. */
  #laneFree(intake: IntakeView, userId: string, except?: string): boolean {
    const lane = conversationLaneKey(intake, authorityOfIntake(intake, userId));
    if (this.#p.followups?.lanes().includes(lane)) return false;
    const candidates = [...this.#p.ledger.listIntake({ limit: REBUILD_SCAN, state: "queued" }), ...this.#p.ledger.listIntake({ limit: REBUILD_SCAN, state: "claimed" })];
    if (candidates.some(candidate => !candidate.loopOrigin && candidate.intakeId !== intake.intakeId && candidate.intakeId !== except
      && conversationLaneKey(candidate, authorityOfIntake(candidate, userId)) === lane)) return false;
    return ![...this.#watch.values()].some(w => !TERMINAL.has(w.last ?? "") && w.intake.intakeId !== except && conversationLaneKey(w.intake, w.authority) === lane);
  }

  /** The system follow-up intake of a detached call is valid only for the conversation, Agent and requester that dispatched it. */
  #validFollowup(intake: IntakeView, callId: string, userId: string): boolean {
    const info = this.#p.tasks.detachedCallInfo?.(userId, callId);
    if (!info || info.callerOwnerAccountId !== intake.agentOwnerId || info.callerAgentId !== intake.agentId) return false;
    const key = this.agentCallConversation(info.parentRequestId);
    return key !== null && key === conversationKeyOf(intake) && intake.conversationKind === "direct" && intake.capabilitySource === null;
  }

  /** A scheduled prompt is a fresh task, never parsed as a chat command or a reply to another task. */
  async admitScheduleIntake(intakeId: string): Promise<string | null> {
    const row = this.#p.ledger.claimIntakeById(this.#owner, intakeId);
    if (row) await this.#scheduled(row, row.text);
    return this.#p.ledger.getIntake(intakeId)?.requestId ?? null;
  }
  async #scheduled(intake: IntakeView, text: string): Promise<void> {
    const origin = intake.scheduleOrigin!;
    if (!this.#p.schedules?.check(intake)) {
      this.#p.ledger.settleIntake(this.#owner, intake.intakeId, { outcome: "rejected", reason: "schedule_changed" });
      return;
    }
    if (this.#conversationHasUserWork(intake, origin.userId)) {
      this.#p.ledger.requeueIntake(this.#owner, intake.intakeId);
      return;
    }
    await this.#proceed(intake, { principal: { kind: "account", accountId: origin.userId }, requester: { kind: "schedule", scheduleId: origin.scheduleId } }, text, false);
  }

  #conversationHasUserWork(intake: IntakeView, userId: string): boolean {
    const ordinary = (candidate: IntakeView): boolean => !candidate.scheduleOrigin && !candidate.loopOrigin && candidate.intakeId !== intake.intakeId;
    const key = conversationKeyOf(intake);
    const delivered = (candidate: IntakeView): boolean => {
      const keys = this.#p.ledger.listDeliveries({ intakeId: candidate.intakeId }).map(d => d.dedupeKey);
      if (keys.includes("result") || keys.includes("failure")) return true;
      const stream = this.#p.ledger.streamRecord(this.#latestStreamId(candidate.intakeId));
      return candidate.provider !== "workbench" && stream !== null && stream.terminalVersion !== null;
    };
    if ([...this.#watch.values()].some(w => ordinary(w.intake) && conversationKeyOf(w.intake) === key && !TERMINAL.has(w.last ?? "") && !delivered(w.intake))) return true;
    if (this.#p.ledger.listIntake({ limit: REBUILD_SCAN, state: "queued" }).some(c => ordinary(c) && conversationKeyOf(c) === key)) return true;
    if (this.#p.ledger.listIntake({ limit: REBUILD_SCAN, state: "claimed" }).some(c => ordinary(c) && conversationKeyOf(c) === key)) return true;
    if (this.#p.ledger.listIntake({ limit: REBUILD_SCAN, state: "settled" }).some(c => ordinary(c) && c.outcome === "task" && c.userId === userId && conversationKeyOf(c) === key && !delivered(c))) return true;
    const lane = conversationLaneKey(intake, { principal: { kind: "account", accountId: userId }, requester: { kind: "channel_member", sender: intake.sender, accountId: userId } });
    return this.#p.followups?.lanes().includes(lane) === true;
  }

  /** Reserve a loop for an explicit authenticated Workbench request after normal admission checks. */
  async reserveWorkbenchLoop(intake: IntakeView, requesterAccountId:string, goal:string, resources:string[] = [], isCurrent:()=>boolean = () => true): Promise<ReturnType<typeof loopView>> {
    if (intake.provider !== "workbench" || intake.sender.subjectKind !== "account" || intake.sender.subjectId !== requesterAccountId || this.#answerOnly(intake)
      || !goal.trim() || goal.length > 8192 || resources.length > 32 || resources.some(x=>typeof x !== "string" || !x || x.length > 2048)) throw new Error("loop_invalid_input");
    const agent=this.#p.loadAgent({ownerAccountId:intake.agentOwnerId,agentId:intake.agentId});
    if (!agent || !agent.enabled || agent.kind !== "local" || !agent.continuousTask.enabled) throw new Error("loop_unavailable");
    let authority:WorkbenchAuthority;
    let delegation:TaskDelegation | null=null;
    if (intake.capabilitySource !== null) {
      const source=this.#p.resolveCapabilitySource?.(intake);
      if (!source || "refused" in source) throw new Error("loop_unavailable");
      delegation={kind:"account_share",installationId:intake.installationId,pluginIds:source.pluginIds,shareRevision:intake.capabilitySource.bindingEpoch,
        requester:{subjectKind:intake.sender.subjectKind,subjectId:intake.sender.subjectId,displayName:intake.sender.displayName}};
      authority=sharedAuthority(intake.sender,source.accountId,delegation);
    } else {
      const sender=this.#p.resolveSender(intake.sender,intake);
      if (!sender || sender.userId !== requesterAccountId) throw new Error("loop_unavailable");
      authority=ownAuthority(intake.sender,sender.userId);
    }
    const principal=principalAccountId(authority);
    if (!(await this.#p.admission({userId:principal,intake})).allowed) throw new Error("loop_unavailable");
    const session=this.#sessionFor(authority,intake);
    const key=loopConversationKey({principal,provider:intake.provider,connectionScope:intake.connectionScope,conversationId:intake.conversationId,ownerAccountId:intake.agentOwnerId,agentId:intake.agentId});
    const source={intake,request:{userId:principal,agent:{ownerAccountId:intake.agentOwnerId,agentId:intake.agentId},source:{provider:intake.provider,connectionScope:intake.connectionScope,conversationId:intake.conversationId}},delegation};
    if (!this.#p.tasks.loops) throw new Error("loop_unavailable");
    const currentAgent=this.#p.loadAgent({ownerAccountId:intake.agentOwnerId,agentId:intake.agentId});
    if (!isCurrent() || !currentAgent || !currentAgent.enabled || currentAgent.kind !== "local" || !currentAgent.continuousTask.enabled) throw new Error("loop_unavailable");
    const loop=this.#p.tasks.loops().createQueued({conversationKey:key,agentId:intake.agentId,goal,resources,source,sessionKey:session.sessionKey,now:(this.#p.now ?? Date.now)()});
    return loopView(loop);
  }

  /** Re-derive the original human/channel authority before every scheduled cycle. */
  async validateLoopSource(loop: LoopRecord): Promise<boolean> {
    const frozen = loop.source as {request?: {requestId?:string; userId?:string; agent?:{ownerAccountId:string;agentId:string};source?:{provider:string;connectionScope:string;conversationId:string}}; delegation?: TaskDelegation | null; intake?:IntakeView};
    const request = frozen?.request;
    if (!request?.userId || !request.agent || !request.source) return false;
    const intake = request.requestId ? this.#p.ledger.findIntakeByRequest(request.requestId) : frozen.intake ?? null;
    if (!intake || (intake.userId !== null && intake.userId !== request.userId) || intake.agentOwnerId !== request.agent.ownerAccountId || intake.agentId !== request.agent.agentId
      || intake.provider !== request.source.provider || intake.connectionScope !== request.source.connectionScope || intake.conversationId !== request.source.conversationId || this.#answerOnly(intake)) return false;
    const agent = this.#p.loadAgent(request.agent);
    if (!agent || !agent.enabled || agent.kind !== "local" || !agent.continuousTask.enabled) return false;
    let authority: WorkbenchAuthority;
    if (intake.capabilitySource !== null) {
      const resolved = this.#p.resolveCapabilitySource?.(intake);
      if (!resolved || "refused" in resolved || resolved.accountId !== request.userId || !frozen.delegation || frozen.delegation.shareRevision !== intake.capabilitySource.bindingEpoch
        || JSON.stringify([...resolved.pluginIds].sort()) !== JSON.stringify([...frozen.delegation.pluginIds].sort())) return false;
      authority=sharedAuthority(intake.sender,resolved.accountId,frozen.delegation);
    } else {
      const sender=this.#p.resolveSender(intake.sender,intake);
      if (!sender || sender.userId !== request.userId || frozen.delegation) return false;
      authority=ownAuthority(intake.sender,sender.userId);
    }
    const allowed=await this.#p.admission({userId:request.userId,intake});
    if (!allowed.allowed) return false;
    try { return this.#sessionFor(authority,intake).sessionKey === loop.sessionKey; } catch { return false; }
  }

  /** Submit a durable host-origin intake: it is revalidated again when claimed. */
  async admitLoopCycle(loop: LoopRecord): Promise<void> {
    if (!await this.validateLoopSource(loop) || !loop.requestId || !this.#p.tasks.loops) throw new Error("loop_source_changed");
    if (!this.canClaimLoopCycleNow(loop)) throw new Error("loop_yield_user_work");
    const frozen=loop.source as {intake?:IntakeView;request:{requestId?:string;agent:{ownerAccountId:string;agentId:string}}};
    const anchor=frozen.request.requestId ? this.#p.ledger.findIntakeByRequest(frozen.request.requestId) : frozen.intake ?? null;
    const agent=this.#p.loadAgent(frozen.request.agent);
    if (!anchor || !agent || !this.#p.tasks.verifyLoopCycle?.({loopId:loop.loopId,generation:loop.generation,requestId:loop.requestId})) throw new Error("loop_source_changed");
    const steering=this.#p.tasks.loops().takeSteering(loop.loopId,loop.generation);
    const text = `继续执行持续任务。目标：${loop.goal}\n资源：${JSON.stringify(loop.resources)}\n${loopCheckpointBlock(loop.checkpoint,loop.checkpointState,"上次检查点：")}\n上次摘要：${loop.summary}\n人的补充说明：${JSON.stringify(steering.map(item=>item.text))}\n请自主检查并使用 agent_loop.wait 或 agent_loop.complete 结束本轮。${loopResumeNotice(loop.resumedBlockReason)}`;
    const messageId=`loop:${loop.loopId}:${loop.generation}`;
    const origin={loopId:loop.loopId,generation:loop.generation,requestId:loop.requestId};
    if (anchor.provider === "workbench" && anchor.conversationId.startsWith("roomtask:")) {
      if (!this.#p.deriveWorkbenchLoopIntake) throw new Error("loop_source_changed");
      this.#p.ledger.submitIntake({...this.#p.deriveWorkbenchLoopIntake(anchor,messageId,text),loopOrigin:origin});
    } else this.#p.ledger.submitIntake({provider:anchor.provider,hostAccountId:anchor.hostAccountId,connectionId:anchor.connectionId,installationId:anchor.installationId,
      conversationId:anchor.conversationId,conversationKind:anchor.conversationKind,messageId,sender:anchor.sender,
      agentOwnerId:anchor.agentOwnerId,agentId:anchor.agentId,agentRevision:agent.revision,text,loopOrigin:origin,
      ...(anchor.capabilitySource === null ? {} : {capabilitySource:anchor.capabilitySource}),
      ...(anchor.ingressRobotCode === null ? {} : {ingressRobotCode:anchor.ingressRobotCode})});
  }

  /** Loop cycles yield while this authenticated source lane has ordinary queued or unresolved work. */
  async canAdmitLoopCycle(loop: LoopRecord): Promise<boolean> {
    if (!this.#p.followups) return true;
    const source = loop.source as { intake?: IntakeView; request?: { requestId?: string; userId?: string } };
    const intake = source.request?.requestId ? this.#p.ledger.findIntakeByRequest(source.request.requestId) : source.intake ?? null;
    if (!intake || !source.request?.userId) return false;
    const authority = await this.#followupAuthority(intake);
    if (!authority || principalAccountId(authority) !== source.request.userId) return false;
    if (this.#p.followups.lanes().includes(conversationLaneKey(intake, authority))) return false;
    if (await this.#liveTask(intake, authority) !== null) return false;
    return this.canClaimLoopCycleNow(loop);
  }

  /** Synchronous lane fence, called by the scheduler immediately before reserving a cycle. */
  canClaimLoopCycleNow(loop: LoopRecord): boolean {
    const source = loop.source as { intake?: IntakeView; request?: { requestId?: string; userId?: string } };
    const intake = source.request?.requestId ? this.#p.ledger.findIntakeByRequest(source.request.requestId) : source.intake ?? null;
    const userId = source.request?.userId;
    if (!intake || !userId) return false;
    const lane = conversationLaneKey(intake, authorityOfIntake(intake, userId));
    if (this.#p.followups?.lanes().includes(lane)) return false;
    const candidates = [...this.#p.ledger.listIntake({ limit: REBUILD_SCAN, state: "queued" }), ...this.#p.ledger.listIntake({ limit: REBUILD_SCAN, state: "claimed" })];
    if (candidates.some(candidate => !candidate.loopOrigin && candidate.intakeId !== intake.intakeId
      && conversationLaneKey(candidate, authorityOfIntake(candidate, userId)) === lane)) return false;
    return ![...this.#watch.values()].some(w => !TERMINAL.has(w.last ?? "") && this.#loopFor(w.intake, w.requestId)?.loopId !== loop.loopId
      && conversationLaneKey(w.intake, w.authority) === lane);
  }

  async #sleepingLoop(intake: IntakeView, authority: WorkbenchAuthority): Promise<{ loop: LoopRecord; requestId: string } | null> {
    const loops = this.#p.tasks.loops?.();
    if (!loops) return null;
    const key = loopConversationKey({ principal: principalAccountId(authority), provider: intake.provider, connectionScope: intake.connectionScope,
      conversationId: intake.conversationId, ownerAccountId: intake.agentOwnerId, agentId: intake.agentId });
    const loop = loops.list(key).find(candidate => candidate.status === "waiting");
    if (!loop) return null;
    const requestId = loops.lastCycleRequestId(loop.loopId);
    const anchor = requestId ? this.#p.ledger.findIntakeByRequest(requestId) : null;
    if (!requestId || !anchor) return null;
    const originalAuthority = await this.#followupAuthority(anchor);
    return originalAuthority && conversationLaneKey(anchor, originalAuthority) === conversationLaneKey(intake, authority) ? { loop, requestId } : null;
  }

  async #followupAuthority(intake: IntakeView): Promise<WorkbenchAuthority | null> {
    if (this.#answerOnly(intake)) return null;
    const agent = this.#p.loadAgent({ ownerAccountId: intake.agentOwnerId, agentId: intake.agentId });
    if (!agent || !agent.enabled || agent.kind !== "local" || agent.revision !== intake.agentRevision) return null;
    let authority: WorkbenchAuthority;
    if (intake.capabilitySource !== null) {
      const source = this.#p.resolveCapabilitySource?.(intake);
      if (!source || "refused" in source || source.accountId !== intake.capabilitySource.accountId
        || JSON.stringify([...source.pluginIds].sort()) !== JSON.stringify([...intake.capabilitySource.pluginIds].sort())) return null;
      authority = sharedAuthority(intake.sender, source.accountId, { kind: "account_share", installationId: intake.installationId,
        pluginIds: source.pluginIds, shareRevision: intake.capabilitySource.bindingEpoch,
        requester: { subjectKind: intake.sender.subjectKind, subjectId: intake.sender.subjectId, displayName: intake.sender.displayName } });
    } else {
      const sender = this.#p.resolveSender(intake.sender, intake);
      if (!sender) return null;
      authority = ownAuthority(intake.sender, sender.userId);
    }
    return (await this.#p.admission({ userId: principalAccountId(authority), intake })).allowed ? authority : null;
  }

  #rejectFollowup(row: ConversationFollowupRow, intake: IntakeView): void {
    const store = this.#p.followups!;
    try { store.rejectTodo(row.id, "source_changed"); }
    catch { return; } // A sent/claimed input may already have executed; only its original receipt can reconcile it.
    if (intake.state !== "claimed" || intake.claimOwner !== this.#owner) return;
    this.#p.ledger.enqueueDelivery({ intakeId: intake.intakeId, dedupeKey: "followup:source_changed", kind: "notice", audience: "conversation", targetKind: "conversation",
      text: "这条排队消息的原身份或授权已失效，未开始执行。请在原会话恢复授权后重新发送。" });
    this.#p.ledger.settleIntake(this.#owner, intake.intakeId, { outcome: "rejected", reason: "followup_source_changed" });
  }

  #rejectUnsubmittedFollowup(row: ConversationFollowupRow, intake: IntakeView): void {
    if (!row.admittedRequestId) return;
    try { this.#p.followups!.releaseUnsubmittedClaim(row.id, row.admittedRequestId); }
    catch { return; } // A submitted admission can already exist; its owned result must be reconciled instead.
    this.#rejectFollowup(row, intake);
  }

  #settleRetainedFollowup(row: ConversationFollowupRow, intake: IntakeView, authority: WorkbenchAuthority, target: string, intent: RetainedFollowupIntent): void {
    if (intent.route.kind === "steer" || intent.route.kind === "mixed") {
      const appended = this.#p.tasks.loops!().steerAndWakeExact(intent.loopId, intent.revision, row.id, intent.route.steerText, (this.#p.now ?? Date.now)());
      if (!appended) {
        // Exact refusal proves no append occurred. A competing wake may advance only the same waiting generation.
        const loop = this.#p.tasks.loops!().get(intent.loopId);
        if (loop?.status === "waiting" && loop.generation === intent.generation && loop.revision > intent.revision) {
          this.#p.followups!.rebaseRetainedRoute(row.id, intent.loopId, intent.generation, intent.revision, loop.revision);
        }
        return;
      }
    }
    const routed = this.#p.followups!.routeRetained(row.id, target, intent.route);
    if (routed.disposition === "steer") this.#settleFollowupReply(routed, intake, authority);
  }

  #settleFollowupReply(row: ConversationFollowupRow, intake: IntakeView, authority: WorkbenchAuthority): void {
    const target = row.targetRequestId ?? row.originalTargetRequestId;
    if (intake.state !== "claimed" || intake.claimOwner !== this.#owner || !target) return;
    this.#p.ledger.settleIntake(this.#owner, intake.intakeId, { outcome: "reply", reason: "followup_steer", userId: principalAccountId(authority), requestId: target });
  }

  async #applyFollowupRoute(row: ConversationFollowupRow, intake: IntakeView, authority: WorkbenchAuthority, route: FollowupRoute, status: string, paused: boolean): Promise<void> {
    const store = this.#p.followups!;
    const current = store.get(row.id, row.laneKey);
    if (!current || route.followup_id !== row.id || current.targetRequestId !== row.targetRequestId || !row.targetRequestId
      || conversationLaneKey(intake, authority) !== row.laneKey) throw new Error("followup_route_scope_conflict");
    const userId = principalAccountId(authority);
    if (paused && ["steer", "mixed", "clarify"].includes(route.kind)) {
      // Tool-free classification is not consumption. Approval/account waits remain intact; dispatch related text after resume.
      if (status !== "waiting_for_input" || route.kind === "clarify" || row.payload.images?.length || row.payload.files?.length) {
        this.#step(userId, row.targetRequestId, "channel.followup_pending", "新消息已保留，等待当前任务继续处理", { followup_id: row.id });
        if (status === "waiting_for_input" && (row.payload.images?.length || row.payload.files?.length)) this.#p.ledger.enqueueDelivery({
          intakeId: intake.intakeId, dedupeKey: "followup:question_media_pending", kind: "notice", audience: "conversation", targetKind: "conversation",
          text: "带附件的新消息已保留。当前原生问题仅支持文字回复，尚未把这条消息作为答案，也未丢弃附件。" });
        return;
      }
      // Queue the same durable source before native resume. A crash after resume is reconciled by Runtime's source receipt,
      // rather than replaying the answer as an independent task or treating readonly classification as consumption.
      if (!this.#p.tasks.steerChannelTask) return;
      store.markSent(row.id, row.targetRequestId);
      const followup: ConversationFollowup = { id: row.id, text: row.payload.text };
      const consumed = async (actual: FollowupRoute) => await this.#applyFollowupRoute(row, intake, authority, actual, "running", false);
      const send = current.deliveryState === "sent" ? this.#p.tasks.recoverChannelFollowup : this.#p.tasks.steerChannelTask;
      if (!send) return;
      const receipt = await send.call(this.#p.tasks, userId, row.targetRequestId, followup, consumed);
      if (receipt.followupId !== row.id) throw new Error("followup_receipt_scope_conflict");
      if (receipt.status !== "accepted") {
        if (receipt.status === "unconsumed") store.requeueUnconsumed(row.id, row.targetRequestId);
        else if (receipt.status === "retry" && current.deliveryState !== "sent") store.retryUnconsumed(row.id, row.targetRequestId);
        return;
      }
      if (receipt.route) await consumed(receipt.route);
      const latest = await this.#p.tasks.channelTaskOutcome(userId, row.targetRequestId);
      if (latest.status === "waiting_for_input") acceptedOrThrow(await this.#answers.collect({ kind: "reply", userId, taskId: row.targetRequestId, text: route.steer_text ?? row.payload.text, source: "channel_message" }));
      return;
    }
    if (paused && current.deliveryState !== "sent") store.markSent(row.id, row.targetRequestId);
    const decision = route.kind === "clarify" ? { kind: "clarify" as const }
      : route.kind === "steer" ? { kind: "steer" as const, steerText: route.steer_text ?? row.payload.text }
      : route.kind === "todo" ? { kind: "todo" as const, todoText: route.todo_text ?? row.payload.text }
      : { kind: "mixed" as const, steerText: route.steer_text ?? row.payload.text, todoText: route.todo_text ?? row.payload.text };
    const routed = store.route(row.id, row.targetRequestId, decision);
    this.#step(userId, row.targetRequestId, "channel.followup_routed", route.kind === "todo" || route.kind === "mixed" ? "独立事项已加入顺序队列" : "新消息已由 Agent 读取", { followup_id: row.id, disposition: route.kind });
    if (routed.disposition === "steer") this.#settleFollowupReply(routed, this.#p.ledger.getIntake(intake.intakeId) ?? intake, authority);
  }

  #noteFollowupBackoff(followupId: string, stateKey: string, now: number, kind: "error" | "hold" | "retry", error?: unknown): void {
    const prev = this.#followupBackoff.get(followupId);
    const attempts = (prev?.stateKey === stateKey ? prev.attempts : 0) + 1;
    const delayMs = kind === "retry"
      ? (attempts <= 2 ? 0 : Math.min(30_000, 1_000 * 2 ** Math.min(attempts - 3, 5)))
      : kind === "error"
        ? Math.min(60_000, 1_000 * 2 ** Math.min(attempts - 1, 6))
        : Math.min(60_000, 5_000 * 2 ** Math.min(attempts - 1, 4));
    this.#followupBackoff.set(followupId, { stateKey, attempts, nextAt: now + delayMs });
    if (this.#followupBackoff.size > 512) this.#followupBackoff.delete(this.#followupBackoff.keys().next().value!);
    if (kind === "error" && rateLimited(`followup-dispatch-failed:${followupId}`, 60_000)) {
      log("warn", "channel-coordinator", "followup_dispatch_failed", {
        followup_id: followupId, attempts, backoff_ms: delayMs,
        error: error instanceof Error ? error.message.slice(0, 120) : "error",
      });
    }
  }

  async #dispatchFollowup(row: ConversationFollowupRow, intake: IntakeView, authority: WorkbenchAuthority): Promise<void> {
    const target = row.targetRequestId ?? row.originalTargetRequestId;
    if (!target) return;
    const store = this.#p.followups!;
    const userId = principalAccountId(authority);
    const outcome = await this.#p.tasks.channelTaskOutcome(userId, target);
    const terminal = TERMINAL.has(outcome.status);
    const retained = store.retainedRoute(row.id);
    if (retained) { this.#followupBackoff.delete(row.id); this.#settleRetainedFollowup(row, intake, authority, target, retained); return; }
    const sleeping = terminal && row.deliveryState !== "sent" ? await this.#sleepingLoop(intake, authority) : null;
    const now = (this.#p.now ?? Date.now)();
    const stateKey = `${outcome.status}:${row.deliveryState}:${sleeping?.loop.revision ?? ""}`;
    const backoff = this.#followupBackoff.get(row.id);
    if (backoff !== undefined) {
      if (backoff.stateKey !== stateKey) this.#followupBackoff.delete(row.id);
      else if (now < backoff.nextAt) return;
    }
    try {
      if (sleeping?.requestId === target && this.#p.tasks.classifyRetainedChannelFollowup && !row.payload.files?.length) {
        const followup: ConversationFollowup = { id: row.id, text: row.payload.text, ...(row.payload.images?.length ? { images: [...row.payload.images] } : {}) };
        const receipt = await this.#p.tasks.classifyRetainedChannelFollowup(userId, target, followup);
        if (receipt.followupId !== row.id) throw new Error("followup_receipt_scope_conflict");
        if (receipt.status !== "accepted" || !receipt.route || receipt.route.kind === "clarify") {
          this.#noteFollowupBackoff(row.id, stateKey, now, "hold");
          return;
        }
        const route = receipt.route;
        if (route.followup_id !== row.id) throw new Error("followup_route_scope_conflict");
        if (row.payload.images?.length && (route.kind === "steer" || route.kind === "mixed")) {
          this.#step(userId, target, "channel.followup_images_pending", "持续任务的图片补充尚待支持，原消息和图片已完整保留", { followup_id: row.id });
          this.#p.ledger.enqueueDelivery({ intakeId: intake.intakeId, dedupeKey: "followup:images_pending", kind: "notice", audience: "conversation", targetKind: "conversation",
            text: "持续任务暂不支持接收这条图片补充。原消息和图片已完整保留，尚未执行，也未将它替换成纯文字。" });
          this.#noteFollowupBackoff(row.id, stateKey, now, "hold");
          return;
        }
        const currentLoop = this.#p.tasks.loops!().get(sleeping.loop.loopId);
        if (!currentLoop || currentLoop.generation !== sleeping.loop.generation || currentLoop.revision !== sleeping.loop.revision || currentLoop.status !== "waiting") return;
        const decision = route.kind === "steer" ? { kind: "steer" as const, steerText: route.steer_text ?? row.payload.text }
          : route.kind === "todo" ? { kind: "todo" as const, todoText: route.todo_text ?? row.payload.text }
          : { kind: "mixed" as const, steerText: route.steer_text ?? row.payload.text, todoText: route.todo_text ?? row.payload.text };
        // Pin the first classification BEFORE the independent Loop write. Recovery never reruns the model and loses a mixed todo.
        const intent = store.prepareRetainedRoute(row.id, target, { loopId: sleeping.loop.loopId, generation: sleeping.loop.generation,
          revision: sleeping.loop.revision, route: decision });
        this.#followupBackoff.delete(row.id);
        this.#settleRetainedFollowup(row, intake, authority, target, intent);
        return;
      }
      if (!row.targetRequestId) return;
      if (terminal) store.releaseTarget(row.targetRequestId);
      if (terminal && row.deliveryState !== "sent") { this.#followupBackoff.delete(row.id); return; }
      if (row.payload.files?.length) {
        // Runtime's current follow-up contract carries images, not file access. Preserve files for ordinary authorized admission.
        this.#step(userId, row.targetRequestId, "channel.followup_files_pending", "附件已保留，等待当前任务结束后按原权限处理", { followup_id: row.id });
        this.#noteFollowupBackoff(row.id, stateKey, now, "hold");
        return;
      }
      const paused = ["waiting_for_input", "waiting_for_approval", "waiting_for_account"].includes(outcome.status);
      const recovering = row.deliveryState === "sent";
      const method = recovering ? this.#p.tasks.recoverChannelFollowup : paused ? this.#p.tasks.classifyPausedChannelFollowup : this.#p.tasks.steerChannelTask;
      if (!method) {
        this.#step(userId, row.targetRequestId, "channel.followup_pending", "新消息已保留，等待执行器支持或读取回执", { followup_id: row.id });
        this.#noteFollowupBackoff(row.id, stateKey, now, "hold");
        return;
      }
      const followup: ConversationFollowup = { id: row.id, text: row.payload.text, ...(row.payload.images?.length ? { images: [...row.payload.images] } : {}) };
      const onRouted = async (route: FollowupRoute) => await this.#applyFollowupRoute(row, intake, authority, route, outcome.status, paused && !recovering);
      if (!paused && !recovering) store.markSent(row.id, row.targetRequestId);
      const receipt = await method.call(this.#p.tasks, userId, row.targetRequestId, followup, onRouted);
      if (receipt.followupId !== row.id) throw new Error("followup_receipt_scope_conflict");
      if (receipt.status !== "accepted") {
        // This explicit same-source Runtime receipt proves no consumption, including after cancellation/recovery.
        if (receipt.status === "unconsumed" && (!paused || recovering)) { store.requeueUnconsumed(row.id, row.targetRequestId); this.#followupBackoff.delete(row.id); }
        // Unsupported/deferred recovery is not evidence about the original dispatch. Keep those sources bound.
        else if (!paused && !recovering) {
          if (receipt.status === "retry") { store.retryUnconsumed(row.id, row.targetRequestId); this.#noteFollowupBackoff(row.id, stateKey, now, "retry"); }
          else { store.requeueUnconsumed(row.id, row.targetRequestId); this.#followupBackoff.delete(row.id); }
        } else {
          this.#step(userId, row.targetRequestId, "channel.followup_pending", "新消息已保留，读取回执尚待确认", { followup_id: row.id });
          this.#noteFollowupBackoff(row.id, stateKey, now, "hold");
        }
        return;
      }
      if (receipt.route) {
        await onRouted(receipt.route);
        if (paused && !recovering && (outcome.status !== "waiting_for_input" || receipt.route.kind === "clarify")) {
          this.#noteFollowupBackoff(row.id, stateKey, now, "hold");
        } else {
          this.#followupBackoff.delete(row.id);
        }
      } else if (recovering && outcome.status === "waiting_for_input" && this.#p.tasks.classifyPausedChannelFollowup) {
        // A crash may occur after source acceptance but before native resume. Reconcile the source first, then answer once.
        const classified = await this.#p.tasks.classifyPausedChannelFollowup(userId, row.targetRequestId, followup);
        if (classified.followupId !== row.id) throw new Error("followup_receipt_scope_conflict");
        if (classified.status === "accepted" && classified.route) {
          await this.#applyFollowupRoute(row, intake, authority, classified.route, outcome.status, true);
          this.#followupBackoff.delete(row.id);
        } else {
          this.#noteFollowupBackoff(row.id, stateKey, now, "hold");
        }
      } else {
        this.#followupBackoff.delete(row.id);
      }
    } catch (error) {
      this.#noteFollowupBackoff(row.id, stateKey, now, "error", error);
      throw error;
    }
  }

  async #followupPass(): Promise<void> {
    const store = this.#p.followups;
    if (!store) return;
    for (const lane of store.lanes()) {
      try {
        for (const row of store.pending(lane)) {
          const intake = this.#p.ledger.getIntake(row.intakeId);
          if (!intake || intake.state !== "claimed" || intake.claimOwner !== this.#owner) continue;
          const authority = await this.#followupAuthority(intake);
          if (!authority || conversationLaneKey(intake, authority) !== lane) { this.#rejectFollowup(row, intake); continue; }
          try { await this.#dispatchFollowup(row, intake, authority); } catch { /* uncertain dispatch stays bound, retry the immutable ID */ }
        }
        for (const row of store.claimedTodos(lane)) {
          const intake = this.#p.ledger.getIntake(row.intakeId);
          if (!intake) continue;
          // Terminal observation reconciles an already-owned task; current authorization governs only new execution.
          if (intake.outcome === "task" && intake.requestId === row.admittedRequestId && intake.userId
            && conversationLaneKey(intake, authorityOfIntake(intake, intake.userId)) === lane) {
            const outcome = await this.#p.tasks.channelTaskOutcome(intake.userId, row.admittedRequestId!);
            if (TERMINAL.has(outcome.status)) store.completeTodo(row.id, row.admittedRequestId!);
            continue;
          }
          const authority = await this.#followupAuthority(intake);
          if (!authority || conversationLaneKey(intake, authority) !== lane) { this.#rejectUnsubmittedFollowup(row, intake); continue; }
          if (intake.state === "claimed" && intake.claimOwner === this.#owner) {
            await this.#proceed({ ...intake, ...(row.payload.files?.length ? { files: row.payload.files } : {}) }, authority, row.todoText ?? row.payload.text, false, row.payload.images, undefined, row);
          }
        }
        const next = store.nextTodo(lane);
        if (!next) continue;
        const intake = this.#p.ledger.getIntake(next.intakeId);
        if (!intake || intake.state !== "claimed" || intake.claimOwner !== this.#owner) continue;
        const authority = await this.#followupAuthority(intake);
        if (!authority || conversationLaneKey(intake, authority) !== lane) { this.#rejectFollowup(next, intake); continue; }
        if (await this.#liveTask(intake, authority)) continue;
        const sleeping = await this.#sleepingLoop(intake, authority);
        if (sleeping?.requestId === next.originalTargetRequestId && (next.disposition === null || next.disposition === "clarify")) continue;
        const claimed = store.claimTodo(next.id, randomUUID());
        await this.#proceed({ ...intake, ...(next.payload.files?.length ? { files: next.payload.files } : {}) }, authority, next.todoText ?? next.payload.text, false, next.payload.images, undefined, claimed);
      } catch { /* retain durable receipts; one lane cannot block other senders */ }
    }
  }

  // ---- A. intake ----
  async #claimPass(): Promise<void> {
    const rows = this.#p.ledger.claimIntake(this.#owner, { limit: CLAIM_LIMIT, staleAfterMs: this.#p.staleAfterMs ?? 60_000 });
    for (const row of rows) {
      try {
        const receipts = this.#p.followups?.forIntake(row.intakeId) ?? [];
        if (receipts.length) {
          for (const receipt of receipts) if (this.#p.followups!.rejection(receipt.id)) this.#rejectFollowup(receipt, row);
          else if (receipt.disposition === "steer") {
            const authority = await this.#followupAuthority(row);
            if (authority && conversationLaneKey(row, authority) === receipt.laneKey) this.#settleFollowupReply(receipt, row, authority);
          }
          continue;
        }
        if (row.scheduleOrigin) {
          await this.#scheduled(row, row.text);
          if (this.#p.ledger.getIntake(row.intakeId)?.outcome !== null) continue;
          this.#p.ledger.requeueIntake(this.#owner, row.intakeId);
          continue;
        }
        await this.#handle(row, row.text, row.images);
      } catch { /* one bad row never blocks the others; it is re-claimed once stale */ }
    }
  }

  /**
   * Parked intakes (6A.4): expire the old ones, then re-resolve the EXACT stored identity of the rest. Only a successful resolve
   * claims a row back; it then takes the normal path from the admission check on. Nothing else can move a row to a user.
   */
  async #parkedPass(): Promise<void> {
    const now = (this.#p.now ?? Date.now)();
    for (const gone of this.#p.ledger.expireParkedIntake({ now, limit: PARKED_LIMIT })) {
      this.#onboardingStep(gone.installationId, gone.connectionId, gone.correlationId, "onboarding.expired", "等待中的请求已过期", { intake_id: gone.intakeId, waited_ms: Math.max(0, now - (gone.parkedAt ?? gone.receivedAt)) }, "warn");
      try { this.#p.ledger.enqueueDelivery({ intakeId: gone.intakeId, dedupeKey: "binding_expired", kind: "notice", audience: "conversation", targetKind: "conversation", text: BINDING_EXPIRED_TEXT }); } catch { /* the row is already final */ }
    }
    for (const row of this.#p.ledger.claimParkedIntake(this.#owner, { limit: PARKED_LIMIT, now })) {
      let who: { userId: string } | null = null;
      try { who = this.#p.resolveSender(row.sender, row); } catch { /* treated as still unbound */ }
      let ready = who !== null;
      if (who !== null && this.#p.parkedIntakeReady !== undefined) { try { ready = this.#p.parkedIntakeReady(row) === true; } catch { ready = false; } }
      // R4: an `unconnected:<provider>` row waits for that work account (the Console's 已连接) on top of any custom readiness.
      if (who !== null && ready && row.parkReason?.startsWith("unconnected:") === true) {
        try { ready = this.#p.providerConnected?.(who.userId, row.parkReason.slice("unconnected:".length)) === true; } catch { ready = false; }
      }
      try {
        if (who === null || !ready) this.#p.ledger.releaseParkedIntake(this.#owner, row.intakeId);
        else {
          this.#onboardingStep(row.installationId, row.connectionId, row.correlationId, "onboarding.resumed", "等待中的请求已继续",
            { intake_id: row.intakeId, waited_ms: Math.max(0, now - (row.parkedAt ?? row.receivedAt)), resume_count: row.resumeCount });
          await this.#proceed(row, ownAuthority(row.sender, who.userId), row.text, true, row.images);
        }
      } catch { /* a row left claimed is re-claimed once stale and goes through the normal path */ }
    }
  }

  #park(intake: IntakeView, answer = ""): void {
    const now = (this.#p.now ?? Date.now)();
    const origin = this.#p.consoleOrigin === undefined ? {} : { consoleOrigin: this.#p.consoleOrigin };
    const addressable = intake.provider === "dingtalk" && intake.sender.subjectKind === "staff" && intake.sender.subjectId.trim() !== ""
      && intake.sender.clientId.trim() !== "" && intake.sender.corpId.trim() !== "" && typeof intake.ingressRobotCode === "string" && intake.ingressRobotCode.trim() !== "";
    const deliveries: Array<Omit<EnqueueDeliveryInput, "intakeId">> = [];
    if (answer.trim() !== "") deliveries.push({ dedupeKey: "guest_answer", kind: "result", audience: "conversation", targetKind: "conversation", text: answer });
    if (addressable) deliveries.push({ dedupeKey: ONBOARDING_PRIVATE_KEY, kind: "notice", audience: "initiator", targetKind: "direct", text: buildRegistrationGuide(origin) });
    else deliveries.push({ dedupeKey: ONBOARDING_RECEIPT_KEY, kind: "notice", audience: "conversation", targetKind: "conversation", text: buildRegistrationGroupReply({ status: "no_address", senderName: intake.sender.displayName }) });
    // A row that was already parked keeps its original deadline (and its first parked_at).
    const reason = "unregistered";
    const expiresAt = intake.expiresAt ?? now + (this.#p.bindingTtlMs ?? BINDING_TTL_MS);
    this.#p.ledger.settleIntakeWithDeliveries(this.#owner, intake.intakeId, { outcome: "pending_binding", expiresAt, parkReason: reason }, deliveries);
    if (intake.parkedAt === null) {
      this.#onboardingStep(intake.installationId, intake.connectionId, intake.correlationId, "onboarding.parked", "请求已暂存，等待发起人完成所需步骤",
        { intake_id: intake.intakeId, correlation_id: intake.correlationId, reason, expires_at: expiresAt });
    }
  }

  #notice(intake: IntakeView, textCode: string): void {
    this.#p.ledger.enqueueDelivery({ intakeId: intake.intakeId, dedupeKey: "rejected", kind: "notice", audience: "conversation", targetKind: "conversation", text: rejectionText(textCode) });
  }

  #reject(intake: IntakeView, reason: string, textCode: string = reason): void {
    if (intake.loopOrigin) {
      try { this.#p.tasks.loops?.().block(intake.loopOrigin.loopId,intake.loopOrigin.generation,intake.loopOrigin.requestId,`Channel admission failed: ${reason}`,(this.#p.now ?? Date.now)()); } catch { /* a newer generation owns the loop */ }
    }
    if (!intake.scheduleOrigin) this.#notice(intake, textCode);
    else this.#p.schedules?.record(intake, "fallback:binding_invalid:admission_failed");
    this.#p.ledger.settleIntake(this.#owner, intake.intakeId, { outcome: "rejected", reason });
  }

  /**
   * The sender's live task here: the newest `task` intake of this exact sender, conversation and Agent whose task belongs to the
   * freshly resolved user and has not ended. Identity is never loosened: another member, kind or corp never matches.
   */
  async #liveTask(intake: IntakeView, authority: RunAuthority): Promise<{ requestId: string; status: string } | null> {
    const userId = principalAccountId(authority);
    const s = intake.sender;
    const rows = this.#p.ledger.findOpenIntakeBySender({ clientId: s.clientId, corpId: s.corpId, subjectKind: s.subjectKind, subjectId: s.subjectId,
      conversationId: intake.conversationId, agentOwnerId: intake.agentOwnerId, agentId: intake.agentId });
    const lane = conversationLaneKey(intake, authority);
    const last = rows.find(r => r.intakeId !== intake.intakeId && r.outcome === "task" && r.userId === userId
      && conversationLaneKey(r, authorityOfIntake(r, userId)) === lane);
    if (last === undefined || last.userId !== userId || last.requestId === null) return null;
    const { status } = await this.#p.tasks.channelTaskOutcome(userId, last.requestId);
    return TERMINAL.has(status) ? null : { requestId: last.requestId, status };
  }

  /** Commands and follow-ups of a conversation with a live task. True when the message was dealt with. */
  async #followUp(intake: IntakeView, authority: RunAuthority, text: string, images?: readonly RuntimeImageAttachment[]): Promise<boolean> {
    const userId = principalAccountId(authority);
    const t = text.trim();
    const cancel = !images?.length && /^(?:取消|停止)(?:任务|下载)?$/u.test(t);
    const fresh = !images?.length && (t === "新会话" || t === "新对话");
    let live: { requestId: string; status: string } | null;
    try { live = await this.#liveTask(intake, authority); } catch { this.#reject(intake, "service_unavailable"); return true; }
    const settle = (outcome: "command" | "reply", reason?: string, requestId?: string): void => {
      this.#p.ledger.settleIntake(this.#owner, intake.intakeId, { outcome, ...(reason === undefined ? {} : { reason }), userId, ...(requestId === undefined ? {} : { requestId }) });
    };
    // 「确认 CODE」/「取消 CODE」 from the requester answers a held write-tier MCP call of their live task.
    const mcpReply = images?.length ? null : parseMcpConfirmationReply(t);
    if (mcpReply !== null && live !== null && live.status === "waiting_for_approval" && (this.#p.tasks.decideMcpConfirmation !== undefined || this.#p.tasks.decideSelfConfirmation !== undefined)) {
      let decided = false;
      try { decided = this.#p.tasks.decideMcpConfirmation !== undefined && await this.#p.tasks.decideMcpConfirmation(userId, live.requestId, mcpReply.code, mcpReply.decision); } catch { decided = false; }
      // Not an MCP code: try the task's self-change approvals (same sender and owner are already enforced by the live-task match and the decision path).
      let selfResult: "applied" | "rejected" | "stale" | "failed" | "needs_app" | "unknown" = "unknown";
      if (!decided && this.#p.tasks.decideSelfConfirmation !== undefined) {
        try { selfResult = await this.#p.tasks.decideSelfConfirmation(userId, live.requestId, mcpReply.code, mcpReply.decision); } catch { selfResult = "unknown"; }
      }
      const selfDecided = selfResult !== "unknown";
      this.#p.ledger.enqueueDelivery({ intakeId: intake.intakeId, requestId: live.requestId, dedupeKey: "mcp_reply", kind: "notice", audience: "conversation", targetKind: "conversation",
        text: selfDecided ? (selfResult === "applied" ? SELF_CONFIRMED_TEXT : selfResult === "rejected" ? SELF_CANCELLED_TEXT : selfResult === "needs_app" ? SELF_NEEDS_APP_TEXT : SELF_CONFIRM_FAILED_TEXT)
          : !decided ? MCP_CONFIRMATION_UNKNOWN_TEXT : mcpReply.decision === "approve" ? MCP_CONFIRMED_TEXT : MCP_CANCELLED_TEXT });
      if (decided) this.#step(userId, live.requestId, "channel.mcp_confirmation", mcpReply.decision === "approve" ? "你在对话中确认了一项写操作" : "你在对话中取消了一项写操作", { decision: mcpReply.decision });
      if (selfDecided && selfResult !== "needs_app") this.#step(userId, live.requestId, "channel.self_confirmation", mcpReply.decision === "approve" ? "你在对话中确认了 Agent 提议的变更" : "你在对话中取消了 Agent 提议的变更", { decision: mcpReply.decision, outcome: selfResult });
      settle("command", selfResult === "needs_app" ? "self_needs_app" : selfDecided ? (mcpReply.decision === "approve" ? "self_confirmed" : "self_cancelled") : decided ? (mcpReply.decision === "approve" ? "mcp_confirmed" : "mcp_cancelled") : "mcp_code_unknown", live.requestId);
      return true;
    }
    // 「确认 CODE」/「取消 CODE」 with no live task: when the code belongs to a Change that still waits for this sender's most recent task here (it
    // finished, or the Console restarted), say so and point to the app. Anything else is an ordinary message, as before.
    if (mcpReply !== null && live === null && this.#p.tasks.hasPendingSelfCode !== undefined) {
      const s = intake.sender;
      const last = this.#p.ledger.findOpenIntakeBySender({ clientId: s.clientId, corpId: s.corpId, subjectKind: s.subjectKind, subjectId: s.subjectId,
        conversationId: intake.conversationId, agentOwnerId: intake.agentOwnerId, agentId: intake.agentId })
        .find(r => r.intakeId !== intake.intakeId && r.outcome === "task" && r.userId === userId && r.requestId !== null
          && conversationLaneKey(r, authorityOfIntake(r, userId)) === conversationLaneKey(intake, authority));
      let pending = false;
      if (last?.requestId != null) { try { pending = this.#p.tasks.hasPendingSelfCode(userId, last.requestId, mcpReply.code); } catch { pending = false; } }
      if (pending) {
        this.#p.ledger.enqueueDelivery({ intakeId: intake.intakeId, requestId: last!.requestId!, dedupeKey: "mcp_reply", kind: "notice", audience: "conversation", targetKind: "conversation", text: SELF_CODE_ENDED_TEXT });
        settle("command", "self_code_ended", last!.requestId!);
        return true;
      }
    }
    if (cancel) {
      if (intake.provider === "workbench" && intake.conversationId.startsWith("roomtask:")) { try { this.#p.workbenchRoomCancelled?.(intake); } catch { /* The task cancel below still runs. */ } }
      const store=this.#p.tasks.loops?.();
      const key=loopConversationKey({principal:userId,provider:intake.provider,connectionScope:intake.connectionScope,conversationId:intake.conversationId,ownerAccountId:intake.agentOwnerId,agentId:intake.agentId});
      const loop=live ? store?.byRequest(live.requestId) : store?.list(key).find(row=>!["completed","stopped"].includes(row.status));
      // Background children of this conversation go with it: the command cancels them, and their leads are not told.
      const here = conversationKeyOf(intake);
      const detached = (this.#p.tasks.unsettledDetachedCalls?.(userId) ?? []).filter(call => this.agentCallConversation(call.parentRequestId) === here);
      if (live === null && !loop && detached.length === 0) { this.#notice(intake, "nothing_to_cancel"); settle("command", "nothing_to_cancel"); return true; }
      if (detached.length > 0) {
        try { await this.#p.tasks.cancelDetachedCalls?.(userId, detached.map(call => call.callId)); } catch { this.#reject(intake, "service_unavailable"); return true; }
        if (live === null && !loop) { this.#notice(intake, "detached_cancelled"); settle("command", "detached_cancelled"); return true; }
      }
      try {
        if (loop && loop.status !== "stopping") store!.control(loop.loopId,loop.revision,"stop",(this.#p.now ?? Date.now)());
        const requestId=loop?.requestId ?? live?.requestId;
        if (requestId) await this.#p.tasks.cancelTask(userId,requestId);
      } catch { this.#reject(intake, "service_unavailable"); return true; }
      settle("command", "cancelled", live?.requestId ?? loop?.requestId ?? undefined);
      return true;
    }
    if (this.#p.followups && !fresh) {
      const laneKey = conversationLaneKey(intake, authority);
      const prior = this.#p.followups.findBySource(laneKey, intake.sourceKey);
      const sleeping = live ? null : await this.#sleepingLoop(intake, authority);
      if (live || prior || sleeping || this.#p.followups.lanes().includes(laneKey)) {
        const row = prior ?? this.#p.followups.receive({ laneKey, sourceId: intake.sourceKey, intakeId: intake.intakeId,
          targetRequestId: live?.requestId ?? sleeping?.requestId ?? null, payload: { text, ...(images?.length ? { images } : {}), ...(intake.files?.length ? { files: intake.files } : {}) } });
        // Receipt is committed before progress/acknowledgement, and the original intake stays claimed until its disposition.
        if (live) this.#step(userId, live.requestId, "channel.followup_received", "已收到新消息，等待 Agent 处理", { followup_id: row.id });
        if (row.disposition === "steer") this.#settleFollowupReply(row, intake, authority);
        return true;
      }
    }
    if (live !== null && !fresh && live.status === "waiting_for_input") {
      // Native question answers currently accept text only; never discard a new image silently.
      if (images?.length) { this.#reject(intake, "reply_refused", "question_images_unsupported"); return true; }
      const replyReason = this.#questionReplyReason(live.requestId);
      try { await this.#replyWhenReady(userId, live.requestId, text); } catch (error) {
        const code = error instanceof PersonalControlError ? error.code : null;
        if (code === "INVALID_INPUT") this.#reject(intake, "input_invalid");
        else this.#reject(intake, "reply_refused");
        return true;
      }
      settle("reply", replyReason, live.requestId);
      this.#step(userId, live.requestId, "channel.reply", `${channelLabel(intake.provider)}消息作为回复送达任务`, { chars: Array.from(t).length });
      return true;
    }
    // Only authenticated channel intake reaches this branch; issue text never becomes a human follow-up.
    if (!this.#p.followups && !fresh && !images?.length && this.#p.tasks.loops !== undefined) {
      const key = loopConversationKey({principal:userId,provider:intake.provider,connectionScope:intake.connectionScope,conversationId:intake.conversationId,ownerAccountId:intake.agentOwnerId,agentId:intake.agentId});
      const loop = queueChannelSteering(this.#p.tasks.loops(),key,intake.intakeId,text,(this.#p.now ?? Date.now)());
      if (loop !== null) {
        settle("reply", "loop_steering_queued", live?.requestId);
        if (live) this.#step(userId,live.requestId,"channel.loop_steering","补充说明已加入持续任务",{});
        return true;
      }
    }
    if (live !== null) {
      const code = live.status === "waiting_for_approval" ? "task_in_progress_approval" : live.status === "waiting_for_account" ? "task_in_progress_account" : "task_in_progress";
      this.#reject(intake, "task_in_progress", code);
      return true;
    }
    if (fresh) {
      try { this.#p.ledger.resetSession(this.#sessionFor(authority, intake).scopeKey); } catch { this.#reject(intake, "service_unavailable"); return true; }
      this.#notice(intake, "session_reset");
      settle("command", "session_reset");
      return true;
    }
    return false;
  }

  async #handle(intake: IntakeView, text: string, images?: readonly RuntimeImageAttachment[]): Promise<void> {
    if (intake.loopOrigin && this.#p.tasks.verifyLoopCycle?.(intake.loopOrigin) !== true) return this.#reject(intake,"loop_changed");
    // An answer-only conversation is answered by the dispatcher's shared read route; reaching a task here (workbench, replay) is refused before any identity work.
    if (this.#answerOnly(intake)) return this.#reject(intake, "answer_only");
    if (intake.provider === "workbench" && intake.capabilitySource !== null) return this.#handleShared(intake, text, images);
    let who = this.#p.resolveSender(intake.sender, intake);
    let provisioned: "created" | "linked" | "existing" | null = null;
    if (who === null) {
      const result = this.#provision(intake);
      if (result !== null) { who = { userId: result.userId }; provisioned = result.outcome; }
    }
    // A workbench sender is never "not bound yet": the account is the identity, so a mismatch is a refusal, not a parked wait.
    if (who === null) {
      if (intake.provider === "workbench") return this.#reject(intake, "workbench_identity_unavailable");
      // A stale reclaimed auth request must never repeat the guest answer. Its original deadline and identity survive.
      if (intake.expiresAt !== null || this.#p.guestAnswer === undefined) return this.#park(intake);
      const agent = this.#p.loadAgent({ ownerAccountId: intake.agentOwnerId, agentId: intake.agentId });
      if (agent === null || !agent.enabled || agent.kind !== "local") return this.#reject(intake, "agent_unavailable");
      if (agent.revision !== intake.agentRevision) return this.#reject(intake, "agent_changed");
      const answer = await this.#p.guestAnswer({ intake, agent, text, ...(images?.length ? { images } : {}) });
      if (answer.authenticationRequired) return this.#park(intake, answer.answer);
      return this.#guestReply(intake, answer);
    }
    if (provisioned === "created") this.#welcome(intake, who.userId, parseLoginCommand(text) !== null);
    if (images?.length ? false : this.#loginCommand(intake, who.userId, text)) return;
    return this.#proceed(intake, ownAuthority(intake.sender, who.userId), text, intake.expiresAt !== null, images);
  }

  /**
   * R2 auto-provisioning (spec D1). Only a trusted DingTalk `staff` identity with a corp id qualifies; `open` subjects and staff
   * without a corp keep today's guest/park behaviour. Any refusal or failure returns null, so the old path runs unchanged.
   */
  #provision(intake: IntakeView): { userId: string; outcome: "created" | "linked" | "existing" } | null {
    const s = intake.sender;
    // The shape half of `senderCanRunAsSelf` (the dispatcher routes by the same rule); the port owns the live settings and the cap.
    if (this.#p.provisionDingTalkAccount === undefined || !provisionableStaff(intake)) return null;
    const detail = { corp_id: s.corpId, subject_id: s.subjectId, connection_id: intake.connectionId };
    let result: ReturnType<NonNullable<ChannelTaskCoordinatorPorts["provisionDingTalkAccount"]>>;
    try {
      result = this.#p.provisionDingTalkAccount({ clientId: s.clientId, corpId: s.corpId, subjectKind: "staff", subjectId: s.subjectId, displayName: s.displayName }, intake);
    } catch (error) {
      const code = error instanceof Error ? error.name : "unknown";
      this.#onboardingEvent(intake, "onboarding.provision_failed", "自动建号失败，按未注册处理", { ...detail, error: code }, "warn");
      log("warn", "channel-coordinator", "onboarding.provision_failed", { correlation_id: intake.correlationId, ...detail, error: code });
      return null;
    }
    if (result === null) return null;
    if ("refused" in result) {
      const reason = result.refused === "account_disabled" ? "disabled" : result.refused;
      this.#onboardingEvent(intake, "onboarding.provision_refused", "未自动建号", { reason, ...detail });
      log("info", "channel-coordinator", "onboarding.provision_refused", { correlation_id: intake.correlationId, reason, ...detail });
      return null;
    }
    const event = { user_id: result.userId, ...detail };
    if (result.outcome === "created") {
      this.#onboardingEvent(intake, "onboarding.auto_provisioned", "已根据钉钉企业身份自动创建帐号", event);
      log("info", "channel-coordinator", "onboarding.auto_provisioned", { correlation_id: intake.correlationId, ...event });
    } else if (result.outcome === "linked") {
      this.#onboardingEvent(intake, "onboarding.connection_linked", "已把此连接关联到同一企业身份的已有帐号", event);
      log("info", "channel-coordinator", "onboarding.connection_linked", { correlation_id: intake.correlationId, ...event });
    }
    return result;
  }

  /** First contact proactively supplies a private binding link via DM without posting a group notice; group tasks keep their original result audience. */
  #welcome(intake: IntakeView, userId: string, explicitLoginCommand: boolean): void {
    // Shared group tasks need only the host's sender record, not personal onboarding.
    // Use the same authoritative share lookup that partitions their task sessions.
    if (!explicitLoginCommand && intake.provider === "dingtalk" && intake.conversationKind === "group") {
      try {
        if (this.#p.tasks.channelSessionPartition?.(userId, { installationId: intake.installationId, hostAccountId: intake.hostAccountId }) != null) return;
      } catch { return; } // An unavailable share lookup must not cause an unsolicited binding DM.
    }
    // Explicit commands already return their requested link; issuing another would consume the same identity's cooldown.
    let bindingUrl: string | undefined;
    if (!explicitLoginCommand && this.#p.issueLoginLink !== undefined && this.#p.consoleOrigin !== undefined) {
      try {
        bindingUrl = this.#p.issueLoginLink(userId, "link_existing", {
          clientId: intake.sender.clientId, corpId: intake.sender.corpId, subjectId: intake.sender.subjectId,
        }).url;
      } catch { /* welcome and the original task still proceed when the link service is unavailable */ }
    }
    if (intake.conversationKind !== "direct" && bindingUrl === undefined) return;
    let name = "";
    try { name = this.#p.loadAgent({ ownerAccountId: intake.agentOwnerId, agentId: intake.agentId })?.displayName ?? ""; } catch { /* the default name below */ }
    try {
      this.#p.ledger.enqueueDelivery({ intakeId: intake.intakeId, dedupeKey: "onboarding:welcome", kind: "notice", audience: "initiator", targetKind: "direct", text: onboardingWelcomeText(name, bindingUrl) });
      if (bindingUrl !== undefined) {
        this.#onboardingEvent(intake, "onboarding.link_issued", "已在首次欢迎中提供帐号绑定入口", { purpose: "link_existing" });
      }
    } catch { /* the welcome is best effort; the task itself must still run */ }
  }


  // ---- R4: one-time login links and connecting a work account inside the private chat ----

  /**
   * 「登录」/「打开管理台」/「连接 a1|GitHub|DWS」/「关联已有帐号」 from a bound staff sender (exact messages, punctuation tolerant). A direct
   * chat gets the link as a finalized card to the sender; a group gets one line pointing at the private chat and no link.
   */
  #loginCommand(intake: IntakeView, userId: string, text: string): boolean {
    const command = parseLoginCommand(text);
    if (command === null || intake.provider !== "dingtalk" || intake.sender.subjectKind !== "staff" || intake.sender.corpId.trim() === "") return false;
    const settle = (reason: string, textBody: string, direct: boolean): boolean => {
      const delivery: Omit<EnqueueDeliveryInput, "intakeId"> = { dedupeKey: "login_link", kind: "notice", audience: direct ? "initiator" : "conversation", targetKind: direct ? "direct" : "conversation", text: textBody };
      this.#p.ledger.settleIntakeWithDeliveries(this.#owner, intake.intakeId, { outcome: "command", reason, userId }, [delivery]);
      return true;
    };
    try {
      if (intake.conversationKind !== "direct") return settle("login_link_group", LOGIN_LINK_GROUP_TEXT, false);
      if (this.#p.consoleOrigin === undefined || this.#p.issueLoginLink === undefined) return settle("login_link_no_origin", CONSOLE_ORIGIN_MISSING_TEXT, true);
      let url: string;
      try { url = this.#p.issueLoginLink(userId, command.purpose, { clientId: intake.sender.clientId, corpId: intake.sender.corpId, subjectId: intake.sender.subjectId }).url; }
      catch (error) {
        const code = error instanceof Error && "code" in error ? String((error as { code: unknown }).code) : "unknown";
        return settle(`login_link_${code === "LINK_RATE_LIMITED" ? "rate_limited" : "failed"}`, code === "LINK_RATE_LIMITED" ? LOGIN_LINK_RATE_LIMITED_TEXT : LOGIN_LINK_FAILED_TEXT, true);
      }
      settle("login_link", command.card(url), true);
      const delivery = this.#p.ledger.listDeliveries({ intakeId: intake.intakeId }).find(d => d.dedupeKey === "login_link");
      this.#onboardingEvent(intake, "onboarding.link_issued", "已在私聊发送一次性登录链接", { purpose: command.purpose, delivery_id: delivery?.deliveryId ?? null });
      return true;
    } catch (error) {
      // The ledger refused (row already final, restart in between): the normal path must not run a task from a command message.
      if (error instanceof ChannelLedgerError) return true;
      throw error;
    }
  }

  /**
   * A DM to a staff identity that has no message of its own to answer (e.g. a login link used twice). It rides on that person's
   * newest intake, so it leaves through the same connection. Returns false when there is nobody to anchor it to; never throws.
   */
  notifyIdentity(identity: { clientId: string; corpId: string; subjectId: string }, dedupeKey: string, text: string): boolean {
    try {
      const anchor = this.#p.ledger.latestIntakeOfStaff(identity);
      if (anchor === null) return false;
      this.#p.ledger.enqueueDelivery({ intakeId: anchor.intakeId, dedupeKey, kind: "notice", audience: "initiator", targetKind: "direct", text });
      return true;
    } catch { return false; }
  }

  /**
   * Scene D: the initiator's task lacks a work account (`ports.needsConnection`). Two cases, both with the connect card in the
   * private chat (purpose `connect:<provider>`, once per task):
   *  - the task is held in `waiting_for_account` (an account it was pinned to went stale): it stays alive and
   *    `#resumeWhenConnected` wakes it once the account is connected ("prompted");
   *  - the run was denied an action of a provider that was never connected at admission (a fresh admission is the only way to use
   *    it later): the task is cancelled, the ORIGINAL request is parked again as `unconnected:<provider>` with its text, and
   *    `#parkedPass` re-submits it as a new task when `ports.providerConnected` turns true ("reparked").
   * "none": nothing was done and the generic behaviour applies.
   */
  async #connectHint(w: Watch, status: string): Promise<"none" | "prompted" | "reparked"> {
    if (w.connectProvider !== null) return "prompted";
    const intake = w.intake;
    if (w.reparked || intake.provider !== "dingtalk" || intake.sender.subjectKind !== "staff" || intake.sender.corpId.trim() === ""
      || this.#p.needsConnection === undefined || this.#p.issueLoginLink === undefined || this.#p.consoleOrigin === undefined) return "none";
    if (status === "cancelled" || status === "unavailable" || status === "unknown") return "none";
    let provider: string | null;
    try { provider = this.#p.needsConnection({ userId: w.userId, requestId: w.requestId }); } catch { provider = null; }
    if (provider === null || !/^[a-z0-9][a-z0-9_-]{0,31}$/u.test(provider)) return "none";
    const waiting = status === "waiting_for_account";
    // A denied run can only be redone from the retained text; after a restart (or too many rounds) the generic text stays.
    if (!waiting && (w.request === null || intake.resumeCount >= PARK_CONNECT_ROUNDS)) return "none";
    const key = `connect:${w.requestId}:${provider}`;
    if (w.childHinted.has(key)) return "none"; // already tried and failed for this task
    w.childHinted.add(key);
    let url: string;
    try { url = this.#p.issueLoginLink(w.userId, `connect:${provider}`, { clientId: intake.sender.clientId, corpId: intake.sender.corpId, subjectId: intake.sender.subjectId }).url; }
    catch { return "none"; }
    const card = connectPromptText(provider, url);
    if (waiting) {
      try {
        this.#p.ledger.enqueueDelivery({ intakeId: intake.intakeId, requestId: w.requestId, dedupeKey: `connect:${provider}`, kind: "account_needed", audience: "initiator", targetKind: "direct", text: card });
      } catch (error) {
        if (!(error instanceof ChannelLedgerError && error.code === "CONFLICT")) return "none";
      }
      w.connectProvider = provider;
      this.#onboardingEvent(intake, "onboarding.connect_prompted", "已私聊发送连接工作帐号的链接", { provider, intake_id: intake.intakeId });
      return "prompted";
    }
    const now = (this.#p.now ?? Date.now)();
    const expiresAt = now + (this.#p.bindingTtlMs ?? BINDING_TTL_MS);
    // The denied run would only tell the person it could not do the job: stop it before it answers.
    try { await this.#p.tasks.cancelTask(w.userId, w.requestId); } catch { /* it may already be over */ }
    try {
      // The private card keeps the onboarding key, so the group (if any) gets the same one-line receipt as every other parked request.
      this.#p.ledger.reparkTaskIntake(intake.intakeId, { text: w.request!.text, ...(w.request!.images === undefined ? {} : { images: w.request!.images }), ...(intake.files?.length ? { files: intake.files } : {}), expiresAt, parkReason: `unconnected:${provider}` },
        [{ dedupeKey: ONBOARDING_PRIVATE_KEY, kind: "account_needed", audience: "initiator", targetKind: "direct", text: card }]);
    } catch { return "none"; }
    w.reparked = true;
    this.#step(w.userId, w.requestId, "channel.connect_prompted", "任务需要尚未连接的工作帐号，已私聊发送连接链接，请求暂存等待", { provider });
    this.#onboardingEvent(intake, "onboarding.connect_prompted", "已私聊发送连接工作帐号的链接", { provider, intake_id: intake.intakeId });
    this.#onboardingEvent(intake, "onboarding.parked", "请求已暂存，等待发起人完成所需步骤",
      { intake_id: intake.intakeId, correlation_id: intake.correlationId, reason: `unconnected:${provider}`, expires_at: expiresAt });
    return "reparked";
  }

  /** The prompted account is connected: wake the waiting task (what the Console's 继续 does). A task that is not resumable yet simply waits for the next pass. */
  async #resumeWhenConnected(w: Watch): Promise<void> {
    if (w.connectProvider === null || this.#p.providerConnected === undefined || this.#p.resumeConnected === undefined) return;
    try {
      if (!this.#p.providerConnected(w.userId, w.connectProvider)) return;
      if (await this.#p.resumeConnected({ userId: w.userId, requestId: w.requestId })) {
        this.#step(w.userId, w.requestId, "channel.connect_resumed", "工作帐号已连接，任务继续", { provider: w.connectProvider });
        w.connectProvider = null;
      }
    } catch { /* retried next pass */ }
  }

  /** A task-less onboarding event (O6): the installation trace of the correlation id plus one log line. */
  #onboardingStep(installationId: string, connectionId: string, correlationId: string, kind: string, title: string, detail: Record<string, unknown>, level: "info" | "warn" | "error" = "info"): void {
    this.#installationStep(installationId, connectionId, correlationId, { at: (this.#p.now ?? Date.now)(), origin: "host", kind, level, title, detail: detail as TraceJson } as TraceStepInput);
    try { log(level, "channel-coordinator", kind, { correlation_id: correlationId, ...detail }); } catch { /* logging never blocks the pass */ }
  }

  /** Task-less onboarding event: the installation trace of the message's correlation id (what `channel inspect` reads). */
  #onboardingEvent(intake: IntakeView, kind: string, title: string, detail: Record<string, unknown>, level: "info" | "warn" | "error" = "info"): void {
    this.#installationStep(intake.installationId, intake.connectionId, intake.correlationId,
      { at: (this.#p.now ?? Date.now)(), origin: "host", kind, level, title, detail: detail as TraceJson } as TraceStepInput);
  }

  async #handleShared(intake: IntakeView, text: string, images?: readonly RuntimeImageAttachment[]): Promise<void> {
    if (!(intake.provider === "workbench" && (intake.conversationKind === "direct" || intake.conversationKind === "group" && intake.conversationId.startsWith("roomtask:")) && intake.sender.subjectKind === "account")) return this.#reject(intake, "share_unavailable");
    let resolved: ReturnType<NonNullable<ChannelTaskCoordinatorPorts["resolveCapabilitySource"]>>;
    try { resolved = this.#p.resolveCapabilitySource?.(intake) ?? { refused: "share_unavailable" }; } catch { resolved = { refused: "share_unavailable" }; }
    if ("refused" in resolved) return this.#reject(intake, "share_unavailable");
    const delegation: TaskDelegation = {
      kind: "account_share", installationId: intake.installationId, pluginIds: resolved.pluginIds,
      shareRevision: intake.capabilitySource!.bindingEpoch,
      requester: { subjectKind: intake.sender.subjectKind, subjectId: intake.sender.subjectId, displayName: intake.sender.displayName },
    };
    if (intake.conversationKind === "group") {
      const room = this.#p.workbenchRoomInput?.(intake);
      if (!room) return this.#reject(intake, "share_unavailable");
      return this.#proceed(intake, sharedAuthority(intake.sender, resolved.accountId, delegation), room.message, false, images, room.input);
    }
    return this.#proceed(intake, sharedAuthority(intake.sender, resolved.accountId, delegation), text, false, images);
  }

  #guestReply(intake: IntakeView, answer: ChannelGuestAnswer): void {
    const failed = answer.failureReason !== undefined;
    this.#p.ledger.settleIntakeWithDeliveries(this.#owner, intake.intakeId,
      { outcome: failed ? "rejected" : "reply", reason: answer.failureReason ?? "guest_answer" }, answer.answer.trim() === "" ? [] : [
        { dedupeKey: "guest_answer", kind: failed ? "failure" : "result", audience: "conversation", targetKind: "conversation", text: answer.answer },
      ]);
  }

  /** A matching question belongs to the current wait only until execution resumes. */
  #currentQuestion(events: readonly LoggedEvent[], text: string): LoggedEvent | undefined {
    const index = events.findLastIndex(entry => entry.event.kind === "question");
    const latest = events[index];
    if (latest?.event.kind !== "question" || latest.event.text !== text) return undefined;
    const round = events.slice(0, index + 1).reduce((max, entry) => Math.max(max, entry.source.runRound), 0);
    const resumed = events.slice(index + 1).some(entry => entry.source.runRound > round || entry.event.kind === "terminal"
      || entry.event.kind === "status" && entry.event.code !== "waiting_input");
    return resumed ? undefined : latest;
  }

  #questionReplyReason(requestId: string): string | undefined {
    try {
      const page = this.#p.streaming?.readPage(requestId, 0, Number.MAX_SAFE_INTEGER);
      const question = page?.events.findLast(e => e.event.kind === "question");
      return question === undefined ? undefined : `reply_to_question_${question.readSeq}`;
    } catch { return undefined; }
  }

  /**
   * An answer to a parked question. A service that is not ready yet (UNAVAILABLE: the executor link is still reconnecting after a restart)
   * is retried a few times before the answer is refused, so an answer that races the restart is not lost to a transient gap.
   */
  async #replyWhenReady(userId: string, requestId: string, text: string): Promise<unknown> {
    for (let attempt = 0; ; attempt += 1) {
      const result = await this.#answers.collect({ kind: "reply", userId, taskId: requestId, text, source: "channel_message" });
      if (result.outcome === "accepted") return result.view;
      // Only "the service cannot take it yet" is waited out; every other refusal is final, exactly as before.
      if (!(result.outcome === "retry_later" && result.reason === "UNAVAILABLE") || attempt >= 5) throw result.error;
      await new Promise<void>(resolve => setTimeout(resolve, this.#p.replyRetryDelayMs ?? 1000));
    }
  }

  /** The private chat's default Agent is not the owner of a group task's clarification. */
  async #privateQuestionReply(intake: IntakeView, authority: RunAuthority, text: string, images?: readonly RuntimeImageAttachment[]): Promise<boolean> {
    const userId = principalAccountId(authority);
    if (intake.provider !== "dingtalk" || intake.conversationKind !== "direct" || ["新会话", "新对话"].includes(text.trim())) return false;
    const candidates = this.#p.ledger.findPrivateQuestionIntakes(intake);
    if (!candidates.length) return false;
    const live: IntakeView[] = [];
    for (const source of candidates) {
      if (source.userId !== userId || source.requestId === null) continue;
      if ((await this.#p.tasks.channelTaskOutcome(userId, source.requestId)).status === "waiting_for_input") live.push(source);
    }
    const direct = await this.#liveTask(intake, authority);
    if (live.length !== 1 || direct !== null) {
      this.#reject(intake, live.length > 1 || direct !== null ? "private_reply_ambiguous" : "private_reply_inactive");
      return true;
    }
    const source = live[0]!;
    // Recheck current grants against the original Agent and conversation, never the direct chat's default Agent.
    const gate = await this.#p.admission({ userId, intake: source });
    if (!gate.allowed) { this.#reject(intake, gate.reason); return true; }
    const agent = this.#p.loadAgent({ ownerAccountId: source.agentOwnerId, agentId: source.agentId });
    if (agent === null || !agent.enabled) { this.#reject(intake, "agent_unavailable"); return true; }
    if (images?.length) { this.#reject(intake, "reply_refused", "question_images_unsupported"); return true; }
    const replyReason = this.#questionReplyReason(source.requestId!);
    try { await this.#replyWhenReady(userId, source.requestId!, text); }
    catch { this.#reject(intake, "reply_refused"); return true; }
    this.#p.ledger.settleIntake(this.#owner, intake.intakeId, { outcome: "reply", userId, requestId: source.requestId!, ...(replyReason === undefined ? {} : { reason: replyReason }) });
    this.#step(userId, source.requestId!, "channel.reply", "私聊回复已送回群中原任务", { chars: Array.from(text).length });
    return true;
  }

  /** From the admission check on: the normal path, also for an intake that was parked and has just been claimed back. */
  /** Whether the intake's conversation only answers (installation `taskMode: answer_only`); an unreadable record is left to the existing checks. */
  #answerOnly(intake: IntakeView): boolean {
    try { return this.#p.answerOnlyInstallation?.(intake.installationId) === true; } catch { return false; }
  }

  async #proceed(intake: IntakeView, authority: WorkbenchAuthority, text: string, claimedBack: boolean, images?: readonly RuntimeImageAttachment[], runInput?: string, queued?: ConversationFollowupRow): Promise<void> {
    if (this.#answerOnly(intake)) return this.#reject(intake, "answer_only");
    const delegation = authority.delegation;
    const userId = principalAccountId(authority);
    // A system follow-up of a detached call is never a chat command or a reply to a waiting task, and runs only when it is its conversation's only turn.
    const followup = followupOfMessageId(intake.messageId);
    if (followup !== null) {
      if (delegation !== undefined || !this.#validFollowup(intake, followup.callId, userId)) {
        this.#p.ledger.settleIntake(this.#owner, intake.intakeId, { outcome: "rejected", reason: "agent_call_followup_invalid" }); return;
      }
      if (!this.#laneFree(intake, userId, intake.intakeId)) {
        this.#p.ledger.settleIntake(this.#owner, intake.intakeId, { outcome: "rejected", reason: FOLLOWUP_BUSY });
        this.notifyAgentCallSettled(followup.callId); return;
      }
    }
    if (!queued && followup === null && delegation === undefined && !intake.scheduleOrigin && !intake.loopOrigin && await this.#privateQuestionReply(intake, authority, text, images)) return;
    if (intake.loopOrigin) {
      const loop=this.#p.tasks.loops?.().get(intake.loopOrigin.loopId);
      if (!loop || !this.#p.tasks.verifyLoopCycle?.(intake.loopOrigin) || !await this.validateLoopSource(loop)) return this.#reject(intake,"loop_changed");
    }
    const gate = await this.#p.admission({ userId, intake });
    if (queued && !gate.allowed) { this.#rejectUnsubmittedFollowup(queued, intake); return; }
    if (!gate.allowed && delegation !== undefined) return this.#reject(intake, gate.reason, "share_account_unavailable");
    if (!gate.allowed) {
      // Task permission does not govern tool-free conversation Q&A. A bound sender never needs registration help.
      if (!intake.scheduleOrigin && intake.provider === "dingtalk" && this.#p.guestAnswer !== undefined) {
        const agent = this.#p.loadAgent({ ownerAccountId: intake.agentOwnerId, agentId: intake.agentId });
        if (agent === null || !agent.enabled || agent.kind !== "local") return this.#reject(intake, "agent_unavailable");
        if (agent.revision !== intake.agentRevision) return this.#reject(intake, "agent_changed");
        const answer = await this.#p.guestAnswer({ intake, agent, text, senderContext: { bound: true, taskDenialReason: gate.reason }, ...(images?.length ? { images } : {}) });
        if (!answer.authenticationRequired) return this.#guestReply(intake, answer);
      }
      return this.#reject(intake, gate.reason);
    }
    const agent = this.#p.loadAgent({ ownerAccountId: intake.agentOwnerId, agentId: intake.agentId });
    if (queued && (agent === null || !agent.enabled || agent.kind !== "local" || agent.revision !== intake.agentRevision)) {
      this.#rejectUnsubmittedFollowup(queued, intake); return;
    }
    if (agent === null || !agent.enabled || agent.kind !== "local") return this.#reject(intake, "agent_unavailable");
    if (agent.revision !== intake.agentRevision) return this.#reject(intake, "agent_changed");
    if (!queued && followup === null && !intake.scheduleOrigin && !intake.loopOrigin && await this.#followUp(intake, authority, text, images)) return;
    if (intake.scheduleOrigin && !this.#p.schedules?.check(intake)) {
      this.#p.ledger.settleIntake(this.#owner, intake.intakeId, { outcome: "rejected", reason: "schedule_changed" }); return;
    }
    if (delegation !== undefined && this.#p.ledger.countOpenDelegated(intake.installationId, intake.intakeId) >= SHARED_TASKS_PER_INSTALLATION) {
      if (!queued) this.#reject(intake, "share_busy");
      return;
    }
    let requestId: string;
    let session: SessionView;
    // The run begins inside the admission, before the intake below can name its task: a run that needs the intake waits on this.
    const plannedId = queued?.admittedRequestId ?? intake.loopOrigin?.requestId ?? randomUUID();
    const linked = Promise.withResolvers<void>();
    this.#linking.set(plannedId, linked.promise);
    const released = () => { this.#linking.delete(plannedId); linked.resolve(); };
    try {
      session = this.#sessionFor(authority, intake);
      this.#p.ledger.noteIntakeScope(intake.intakeId, session.scopeKey);
      const publicConversation = await collectPublicConversation({ ledger: this.#p.ledger, intake, scopeKey: session.scopeKey, tasks: this.#p.tasks });
      const admissionInput: Parameters<PersonalToolsService["admitChannelTask"]>[1] & { requestId?: string } = {
        requestId: plannedId,
        source: { provider: intake.scheduleOrigin ? "routine" : intake.provider, connectionScope: intake.connectionScope, conversationId: intake.conversationId, messageId: intake.messageId },
        agent: { ownerAccountId: intake.agentOwnerId, agentId: intake.agentId, revision: intake.agentRevision },
        resultDelivery: intake.resultRobot !== null ? "selected" : intake.resultRobotNote === "robot_ambiguous" ? "ambiguous" : intake.resultRobotNote === "robot_unknown" ? "unknown" : "none",
        input: runInput ?? text, ...(images?.length ? { images } : {}), ...(intake.files?.length ? { files: intake.files } : {}), policy: this.#p.policyFor({ userId, intake }),
        // A request parked for a work account runs again as a NEW task: the original admission is not replayed.
        idempotencyKey: intake.parkReason?.startsWith("unconnected:") === true ? `${intake.intakeId}:r${intake.resumeCount}` : intake.intakeId, session: { key: session.sessionKey },
        correlationId: intake.correlationId,
        ...(intake.loopOrigin === undefined ? {} : { loopRequestId: intake.loopOrigin.requestId }),
        ...(publicConversation === undefined ? {} : { publicConversation }),
        ...(intake.scheduleOrigin ? { scheduleOrigin: intake.scheduleOrigin } : {}),
        ...(delegation === undefined ? { requester: authority.requester } : { delegation }),
        // Carry the authenticated binding for web access in both direct and group conversations.
        ...(intake.provider === "dingtalk" ? { installation: { installationId: intake.installationId, hostAccountId: intake.hostAccountId, conversationKind: intake.conversationKind } } : {}),
      };
      if (queued?.admittedRequestId) this.#p.followups!.markTodoAdmissionSent(queued.id, queued.admittedRequestId);
      const view = await this.#p.tasks.admitChannelTask(userId, admissionInput);
      requestId = view.request.requestId;
      if (queued && requestId !== queued.admittedRequestId) throw new Error("followup_admission_identity_changed");
    } catch (error) {
      released();
      if (queued) return; // Admission may have committed: recover the same persisted request ID, never a fresh task.
      const code = error instanceof PersonalControlError ? error.code : null;
      // An Agent that coordinates several teams cannot be started without a choice, and chat has no way to make it.
      return this.#reject(intake, code === "INVALID_INPUT" ? "input_invalid" : code === "team_selection_required" ? "team_selection_required"
        : code === "team_unavailable" ? "team_unavailable" : "service_unavailable");
    }
    try { this.#p.ledger.settleIntake(this.#owner, intake.intakeId, { outcome: "task", userId, requestId }); } finally { released(); }
    this.#step(userId, requestId, "channel.ingress", `${channelLabel(intake.provider)}消息已转为任务`,
      { provider: intake.provider, conversation_kind: intake.conversationKind, subject_kind: intake.sender.subjectKind });
    if (claimedBack) this.#step(userId, requestId, "channel.binding_claimed", intake.parkReason?.startsWith("unconnected:") === true ? "工作帐号已连接，等待中的请求已继续" : "钉钉身份完成绑定，等待中的请求已继续", { subject_kind: intake.sender.subjectKind });
    this.#addWatch(intake, authority, requestId, session, { text, ...(images?.length ? { images } : {}) });
  }

  #sessionFor(authority: RunAuthority, intake: IntakeView): SessionView {
    const admitted = intake.outcome === "task" && intake.scopeKey !== null ? this.#p.ledger.getSession(intake.scopeKey) : null;
    return admitted ?? this.#p.ledger.openSession(this.#sessionScope(authority, intake));
  }

  #sessionScope(authority: RunAuthority, intake: IntakeView): SessionScope {
    const partition = intake.provider === "dingtalk" && intake.conversationKind === "group"
      ? this.#p.tasks.channelSessionPartition?.(principalAccountId(authority), { installationId: intake.installationId, hostAccountId: intake.hostAccountId }) ?? null : null;
    return { userId: principalAccountId(authority), agentOwnerId: intake.agentOwnerId, agentId: intake.agentId,
      connectionScope: partition === null ? intake.connectionScope : `${intake.connectionScope}:group-shared-v1:${partition}`, conversationId: intake.scheduleOrigin ? `${intake.conversationId}:schedule:${intake.messageId}` : intake.provider === "workbench" && intake.capabilitySource !== null ? `${intake.conversationId}#member:${intake.sender.subjectId}` : intake.conversationId };
  }

  #loopFor(intake: IntakeView, requestId: string): LoopRecord | null {
    const store = this.#p.tasks.loops?.();
    return intake.loopOrigin ? store?.get(intake.loopOrigin.loopId) ?? null : store?.byCycleRequest?.(requestId) ?? null;
  }

  #addWatch(intake: IntakeView, authority: WorkbenchAuthority, requestId: string, session: SessionView, request: { text: string; images?: readonly RuntimeImageAttachment[] } | null = null): void {
    const userId = principalAccountId(authority);
    const mode = this.#modeFor(intake, userId, requestId);
    if (!intake.scheduleOrigin && !intake.loopOrigin && mode.mode === "legacy" && intake.provider === "dingtalk" && intake.conversationKind === "group") {
      this.#p.ledger.enqueueDelivery({ intakeId: intake.intakeId, requestId, dedupeKey: `group:accepted:${requestId}`, kind: "notice",
        audience: "conversation", targetKind: "conversation", text: groupAcceptedText(requestId.slice(0, 8)) });
    }
    // The task can reuse private session context without making another KB call.
    // Preserve that provenance on the task before a later session reset clears it.
    if (session.taintedAt !== null && authority.delegation === undefined) this.#p.ledger.markRequestPrivateContext(userId, requestId);
    if (this.#watch.has(intake.intakeId)) return;
    if (this.#watch.size >= WATCH_LIMIT) { this.#overflow = true; return; }
    this.#watch.set(intake.intakeId, { intake, userId, requestId, scopeKey: session.scopeKey, epoch: session.epoch, taintNoted: false, last: null, counts: { question: 0, approval: 0, account: 0 }, seeded: false, live: freshLive(), lastReadSeq: 0, modePending: 0, modePendingReason: null, childHinted: new Set(), authority, delegated: authority.delegation !== undefined, connectProvider: null, reparked: false, request, ...mode });
  }

  /**
   * The task's durable delivery mode: chosen once when the task first enters watch and persisted on its stream record.
   * Sink availability is part of the choice BEFORE anything is persisted, so the persisted mode and the live exit never
   * disagree: with the sink missing a `streaming` choice stays undecided (null), no stream record is written and the
   * selection is retried on a later tick instead of silently falling back to the legacy exit.
   */
  #modeFor(intake: IntakeView, userId: string, requestId: string): { mode: DeliveryMode | null; streamId: string } {
    let streamId = this.#latestStreamId(intake.intakeId);
    try {
      const loop = this.#loopFor(intake, requestId);
      const existing = loop && intake.provider === "dingtalk" ? this.#p.ledger.findLoopStream(loop.loopId) : null;
      if (existing && existing.intakeId !== intake.intakeId) {
        try { this.#p.ledger.retargetStream(existing.streamId, existing.intakeId, intake.intakeId); }
        catch { return {mode:null, streamId:existing.streamId}; }
        streamId=existing.streamId;
      }
      // An explicitly requested robot copy retains the established delivery plan.
      if (intake.resultRobot !== null) return { mode: "legacy", streamId };
      const persisted = this.#p.ledger.streamRecord(streamId);
      if (persisted !== null) return { mode: persisted.mode, streamId };
      const s = this.#p.streaming;
      if (s === undefined) return { mode: "legacy", streamId };
      const presentation = intake.scheduleOrigin ? this.#p.schedules?.deliveryIntake(intake) ?? null : intake;
      if (presentation === null) return { mode: "legacy", streamId };
      const chosen = chooseDeliveryMode(s.modeInput({ userId, intake: presentation }));
      // A workbench conversation never waits on the stream: its messages are delivered either way, so a missing sink only means no live preview.
      if (chosen === "streaming" && s.sink({ userId, taskId: requestId }) === null) return { mode: intake.provider === "workbench" ? "legacy" : null, streamId };
      this.#p.ledger.ensureStreamRecord({ streamId, intakeId: intake.intakeId, targetKind: presentation.conversationKind === "direct" ? "direct" : "conversation",
        hostAccountId: presentation.hostAccountId, connectionId: presentation.connectionId, conversationId: presentation.conversationId, conversationKind: presentation.conversationKind,
        ...(presentation.conversationKind === "direct" ? { recipient: { subjectKind: presentation.sender.subjectKind, subjectId: presentation.sender.subjectId } } : {}), mode: chosen });
      const stored = this.#p.ledger.streamRecord(streamId);
      return { mode: stored !== null ? stored.mode : chosen, streamId };
    } catch (error) {
      return { mode: error instanceof Error && error.message === "run_event_support_pending" && intake.provider !== "workbench" ? null : "legacy", streamId };
    }
  }

  #latestStreamId(intakeId: string): string {
    const records = this.#p.ledger.listStreamRecords(intakeId)
      .sort((a, b) => cardStartSeq(intakeId, a.streamId) - cardStartSeq(intakeId, b.streamId));
    // Complete an interrupted rotation: creating the successor proves its predecessor has ended at that question.
    for (let i = 0; i < records.length - 1; i += 1) {
      const prior = records[i]!;
      const end = cardStartSeq(intakeId, records[i + 1]!.streamId);
      if (prior.terminalVersion !== null || end <= cardStartSeq(intakeId, prior.streamId)) continue;
      const version = prior.targetVersion + 1;
      this.#p.ledger.publishStreamVersion(prior.streamId, version, streamPayloadDigest("question", cardStartSeq(intakeId, prior.streamId) + 1, end));
      this.#p.ledger.markStreamTerminal(prior.streamId, version);
    }
    return records.at(-1)?.streamId ?? intakeId;
  }

  /** Resume the same task with a new delivery identity after each answered question. */
  #resumeCard(w: Watch, status: string): void {
    const events = this.#loggedEvents(w);
    for (;;) {
      const start = cardStartSeq(w.intake.intakeId, w.streamId);
      const question = events.find(e => e.readSeq > start && e.event.kind === "question");
      if (question === undefined) return;
      const round = Math.max(0, ...events.filter(e => e.readSeq <= question.readSeq).map(e => e.source.runRound));
      const resumed = events.some(e => e.readSeq > question.readSeq && e.source.runRound > round);
      if (!resumed && (status === "waiting_for_input" || w.last !== "waiting_for_input")) return;
      const prior = this.#p.ledger.streamRecord(w.streamId);
      if (prior === null) return;
      const streamId = cardAfterQuestion(w.intake.intakeId, question.readSeq);
      // Persist the successor before closing the old card, so a restart can always find the active segment.
      this.#p.ledger.ensureStreamRecord({ streamId, intakeId: prior.intakeId, targetKind: prior.targetKind,
        hostAccountId: prior.hostAccountId, connectionId: prior.connectionId, conversationId: prior.conversationId,
        conversationKind: prior.conversationKind, ...(prior.recipient === null ? {} : { recipient: prior.recipient }), mode: prior.mode });
      if (prior.terminalVersion === null) {
        const version = prior.targetVersion + 1;
        this.#p.ledger.publishStreamVersion(prior.streamId, version, streamPayloadDigest("question", start + 1, question.readSeq));
        this.#p.ledger.markStreamTerminal(prior.streamId, version);
      }
      w.streamId = streamId;
      w.lastReadSeq = question.readSeq;
      w.last = null;
    }
  }

  /** One trace step per still-pending tick, so a silently retrying watch stays observable; the count restarts per reason. */
  #noteModePending(w: Watch, reason: string, title: string): void {
    if (w.modePendingReason !== reason) { w.modePendingReason = reason; w.modePending = 0; }
    w.modePending += 1;
    this.#step(w.userId, w.requestId, "channel.stream_mode_pending", title, { reason, retries: w.modePending }, "warn");
  }

  /** Settled `task` intakes with no terminal delivery yet. */
  #rebuild(): void {
    for (const intake of this.#p.ledger.listIntake({ limit: REBUILD_SCAN, state: "settled" })) {
      if (intake.outcome !== "task" || intake.userId === null || intake.requestId === null) continue;
      const loop = this.#loopFor(intake, intake.requestId);
      if (loop && loop.requestId !== intake.requestId && !["completed", "stopped"].includes(loop.status)) {
        const bound = intake.provider === "dingtalk" ? this.#p.ledger.findLoopStream(loop.loopId) : null;
        const preview = intake.provider === "workbench" ? this.#p.ledger.streamRecord(this.#latestStreamId(intake.intakeId)) : null;
        // Do not lose an initial wait if the parent stopped before binding/publishing its card.
        if (bound !== null || preview?.terminalVersion != null) continue;
      }
      const keys = this.#p.ledger.listDeliveries({ intakeId: intake.intakeId }).map((d) => d.dedupeKey);
      if (keys.includes("result") || keys.includes("failure")) {
        // A workbench preview whose task ended just before a restart: its live answer must not outlive the task.
        if (intake.provider === "workbench") this.#closePreview(intake.intakeId);
        continue;
      }
      // A streaming task never queues terminal deliveries; its stream record's terminal version is the finished mark. A workbench
      // preview is not that: its terminal deliveries are queued as for any other task, so only the delivery keys above decide.
      const stream = this.#p.ledger.streamRecord(this.#latestStreamId(intake.intakeId));
      if (stream !== null && stream.terminalVersion !== null && intake.provider !== "workbench") continue;
      // After a restart the session may already be in a later epoch; the task is then simply watched under that one.
      try { const authority = authorityOfIntake(intake, intake.userId);
        this.#addWatch(intake, authority, intake.requestId, this.#sessionFor(authority, intake)); } catch { this.#overflow = true; }
    }
  }

  /** Keep sleeping or user-controlled loops visible even when there is no active cycle watch. */
  #syncLoopStreams(): void {
    const store=this.#p.tasks.loops?.(); if (!store) return;
    for (const {stream,state} of this.#p.ledger.listLoopStreams()) {
      if (stream.terminalVersion !== null || [...this.#watch.values()].some(w => w.streamId === stream.streamId)) continue;
      const loop=store.get(state.loopId); if (!loop) continue;
      if (state.status === loop.status && state.summary === loop.summary && state.nextWakeAt === loop.nextWakeAt) continue;
      try {
        this.#p.ledger.publishLoopStreamState(stream.streamId,{loopId:loop.loopId,status:loop.status,summary:loop.summary,nextWakeAt:loop.nextWakeAt},loop.status === "stopped");
      } catch { /* A concurrent publish or terminal is retried on the next pass. */ }
    }
  }

  /**
   * The conversation a blocked loop must be reported to: the intake that admitted (or anchored) it, accepted only when it is
   * attributed to the same principal, Agent and conversation the loop was frozen with. Static attribution only: a block is often
   * caused by revoked authority, and the owner is still told where they were already talking.
   */
  #loopNoticeAnchor(loop: LoopRecord): IntakeView | null {
    const frozen = loop.source as { request?: { requestId?: string; userId?: string; agent?: { ownerAccountId: string; agentId: string }; source?: { provider: string; connectionScope: string; conversationId: string } }; intake?: IntakeView } | null;
    const request = frozen?.request;
    if (!request?.userId || !request.agent || !request.source) return null;
    const intake = request.requestId ? this.#p.ledger.findIntakeByRequest(request.requestId) : frozen?.intake ? this.#p.ledger.getIntake(frozen.intake.intakeId) : null;
    if (!intake || (intake.userId !== null && intake.userId !== request.userId) || intake.agentOwnerId !== request.agent.ownerAccountId || intake.agentId !== request.agent.agentId
      || intake.provider !== request.source.provider || intake.connectionScope !== request.source.connectionScope || intake.conversationId !== request.source.conversationId || intake.scheduleOrigin) return null;
    return intake;
  }

  /**
   * Tells the owner once per block event that a continuous task stopped. State-based on purpose: every block site (scheduler,
   * store, settlement, admission) only flips the row, and this pass finds "blocked and not yet told". The delivery is idempotent
   * on (loop, revision), so two processes may both reach it and only one notice exists; the marker is written after the enqueue.
   */
  #loopBlockPass(): void {
    const store = this.#p.tasks.loops?.();
    if (!store || typeof store.unnotifiedBlocked !== "function") return;
    try {
      for (const loop of store.unnotifiedBlocked()) {
        let anchor: IntakeView | null = null;
        try { anchor = this.#loopNoticeAnchor(loop); } catch { continue; /* ledger unreadable: retried next pass */ }
        if (anchor === null) {
          // Direct (web/mcp/agent) loops have no conversation, and an unattributable or pruned anchor must not be guessed at.
          store.markBlockNotified(loop.loopId, loop.revision);
          const request = (loop.source as { request?: { requestId?: string; userId?: string } } | null)?.request;
          if (request?.userId && request.requestId) this.#step(request.userId, request.requestId, "channel.loop_block_notice_skipped", "持续任务已停下，但没有可通知的会话", { loop_id: loop.loopId, revision: loop.revision });
          log("info", "channel-coordinator", "loop_block_notice_skipped", { loopId: loop.loopId, revision: loop.revision });
          continue;
        }
        try {
          this.#p.ledger.enqueueDelivery({ intakeId: anchor.intakeId, dedupeKey: loopBlockDedupeKey(loop.loopId, loop.revision), kind: "notice", audience: "conversation", targetKind: "conversation",
            text: blockedLoopNotice(anchor.provider, loop.lastError) });
        } catch (error) {
          if (!(error instanceof ChannelLedgerError && error.code === "CONFLICT")) continue; // retried next pass
        }
        store.markBlockNotified(loop.loopId, loop.revision);
      }
    } catch { /* retried on the next pass */ }
  }

  // ---- B. watch ----
  async #watchPass(): Promise<void> {
    for (const [id, w] of [...this.#watch]) {
      try { if (await this.#observe(w)) this.#watch.delete(id); }
      catch (error) {
        if (error instanceof Error && error.message === "stream_sink_missing") this.#noteModePending(w, "stream_sink_missing", "流式 sink 缺失，下一 tick 重试投递模式");
        /* retried next tick */
      }
    }
  }

  /** True when the task is terminal and its message is queued. */
  async #observe(w: Watch): Promise<boolean> {
    if (w.intake.scheduleOrigin && this.#p.schedules?.deliveryIntake(w.intake) === null) {
      if (!this.#p.schedules.check(w.intake)) return true;
      const outcome = await this.#p.tasks.channelTaskOutcome(w.userId, w.requestId);
      if (["completed", "failed", "cancelled", "unavailable", "unknown"].includes(outcome.status)) {
        this.#p.schedules.record(w.intake, "delivered"); return true;
      }
      return false;
    }
    if (w.delegated && w.intake.provider === "workbench") {
      let allowed = false;
      try { allowed = !Object.hasOwn(this.#p.resolveCapabilitySource?.(w.intake) ?? { refused: "share_unavailable" }, "refused"); } catch { /* Fail closed. */ }
      if (!allowed) await this.#p.tasks.cancelTask(w.userId, w.requestId);
    }
    if (w.mode === null) {
      const settled = this.#modeFor(w.intake, w.userId, w.requestId);
      w.mode = settled.mode;
      w.streamId = settled.streamId;
      if (!w.intake.scheduleOrigin && !w.intake.loopOrigin && w.mode === "legacy" && w.intake.provider === "dingtalk" && w.intake.conversationKind === "group") {
        this.#p.ledger.enqueueDelivery({ intakeId: w.intake.intakeId, requestId: w.requestId, dedupeKey: `group:accepted:${w.requestId}`, kind: "notice", audience: "conversation", targetKind: "conversation", text: groupAcceptedText(w.requestId.slice(0, 8)) });
      }
      if (w.mode === null) {
        this.#noteModePending(w, "mode_undecided", "投递模式未定，下一 tick 重试");
        return false;
      }
    }
    if (!w.seeded) {
      if (w.mode === "streaming" && !this.#preview(w) && !this.#groupCard(w)) {
        // After a restart, states already written to the event log must not be published again.
        const record = this.#p.ledger.streamRecord(w.streamId);
        const publishedTos: number[] = [];
        for (const e of this.#loggedEvents(w)) {
          if (e.event.kind === "question") w.counts.question += 1;
          else if (e.event.kind === "status" && e.event.code === "waiting_approval") w.counts.approval += 1;
          else if (e.event.kind === "status" && e.event.code === "waiting_account") w.counts.account += 1;
          if (e.readSeq > cardStartSeq(w.intake.intakeId, w.streamId) && (e.event.kind === "question" || e.event.kind === "status" || e.event.kind === "terminal")) publishedTos.push(e.readSeq);
        }
        w.lastReadSeq = Math.max(w.lastReadSeq, cardStartSeq(w.intake.intakeId, w.streamId), record === null ? 0 : publishedTos[Math.min(record.targetVersion, publishedTos.length) - 1] ?? 0);
      } else {
        // After a restart, deliveries already queued for earlier states must not be queued again.
        for (const d of this.#p.ledger.listDeliveries({ intakeId: w.intake.intakeId })) {
          const [prefix] = d.dedupeKey.split(":");
          if (d.dedupeKey.endsWith(":private")) continue; // the copy of a numbered delivery, not another one
          // Only the numbered text deliveries count; a workbench approval card is keyed by its approval id.
          if (/^(question|approval|account):\d+$/u.test(d.dedupeKey) && (prefix === "question" || prefix === "approval" || prefix === "account")) w.counts[prefix] += 1;
        }
      }
      w.seeded = true;
    }
    const outcome = await this.#p.tasks.channelTaskOutcome(w.userId, w.requestId);
    if (TERMINAL.has(outcome.status)) this.#p.followups?.releaseTarget(w.requestId);
    if (w.intake.scheduleOrigin) {
      const tainted = outcome.usedPersonalData || this.#p.ledger.requestUsedKnowledge(w.userId, w.requestId) || this.#p.ledger.getSession(w.scopeKey)?.taintedAt != null;
      if (!this.#p.schedules?.check({ ...w.intake, requestId: w.requestId }, tainted)) return true;
      if (w.mode === "legacy") { this.#p.schedules.record({ ...w.intake, requestId: w.requestId }, "fallback:binding_invalid:card_unavailable"); return true; }
    }
    if (w.mode === "streaming" && !this.#preview(w) && !this.#groupCard(w) && !this.#loopFor(w.intake, w.requestId)) this.#resumeCard(w, outcome.status);
    // Taint goes from unset to set within an epoch and is checked on every observation, not only when the status changes.
    if (outcome.usedPersonalData && !w.delegated) {
      const current = this.#p.ledger.getSession(w.scopeKey);
      if (current !== null && current.epoch === w.epoch && current.taintedAt === null) this.#p.ledger.markSessionTainted(w.scopeKey, w.epoch);
      if (!w.taintNoted) {
        w.taintNoted = true;
        this.#step(w.userId, w.requestId, "channel.session_tainted", "任务触及个人数据，此会话的回复不再对群公开", { epoch: w.epoch }, "warn");
      }
    }
    // A workbench conversation shows the running state and the approval cards; checked on every pass, not only on a change.
    if (w.intake.provider === "workbench") await this.#workbenchLive(w, outcome.status);
    if (!w.intake.scheduleOrigin && !w.delegated && outcome.child != null && (outcome.status === "running" || outcome.status === "queued")) this.#childHint(w, outcome.child, outcome.usedPersonalData);
    if (!w.intake.scheduleOrigin && !w.delegated && outcome.mcpConfirmation != null && outcome.status === "waiting_for_approval") this.#mcpHint(w, outcome.mcpConfirmation, outcome.usedPersonalData);
    if (!w.intake.scheduleOrigin && w.intake.provider !== "workbench" && outcome.selfConfirmation != null && outcome.status === "waiting_for_approval") this.#selfHint(w, outcome.selfConfirmation);
    if (outcome.status !== "waiting_for_account" && w.connectProvider !== null) w.connectProvider = null;
    if (!w.intake.scheduleOrigin && !w.reparked && w.intake.provider === "dingtalk") {
      const hint = await this.#connectHint(w, outcome.status);
      if (hint === "prompted") await this.#resumeWhenConnected(w);
      // Parked again: a legacy exit queues nothing more for this task. A streaming card still gets its terminal state from the cancel.
      else if (hint === "reparked" && w.mode !== "streaming") return true;
    }
    const loop = this.#loopFor(w.intake, w.requestId);
    if (loop && w.mode === "streaming" && w.intake.provider === "dingtalk") {
      const record = this.#p.ledger.streamRecord(w.streamId);
      if (record && record.terminalVersion === null) this.#p.ledger.setLoopStreamState(w.streamId, {loopId:loop.loopId,status:loop.status,summary:loop.summary,nextWakeAt:loop.nextWakeAt});
    }
    // The task may report terminal just before the parent commits the cycle intent.
    if (loop && TERMINAL.has(outcome.status) && loop.requestId === w.requestId && ["running", "pausing", "stopping"].includes(loop.status)) return false;
    // A clean cycle that entered durable waiting is not a completed conversation task.
    if (loop && TERMINAL.has(outcome.status) && !["completed", "stopped"].includes(loop.status)) {
      // A cycle that found nothing to report ends silently: nothing is posted. The loop's one in-place card is still brought to the loop's
      // current waiting state, because a DingTalk card update (PUT /v1.0/card/streaming on the existing outTrackId) carries no recipient or
      // alert and is how every progress chunk and waiting cycle already reaches the card; otherwise it would keep the in-progress rendering.
      // A stream that has produced no card content yet (target version 0) gets none from a silent cycle, since that would post a message.
      const quiet = loop.status === "waiting" && outcome.status === "completed" && planResult({ status: "completed", text: outcome.resultText, silenceAllowed: true, proactive: true })?.action === "suppress";
      if (w.mode === "streaming" && w.intake.provider === "dingtalk") {
        const record = this.#p.ledger.streamRecord(w.streamId);
        const refresh = !quiet || (record !== null && record.targetVersion > 0);
        if (record && record.terminalVersion === null && refresh) this.#p.ledger.publishLoopStreamState(w.streamId,{loopId:loop.loopId,status:loop.status,summary:loop.summary,nextWakeAt:loop.nextWakeAt});
      }
      if (quiet) this.#step(w.userId, w.requestId, "channel.loop_cycle_silent", "本轮检查无需通知，未发送消息；卡片已更新为等待状态", { loop_id: loop.loopId });
      if (this.#preview(w)) this.#closePreview(w.streamId);
      return true;
    }
    this.#groupProgress(w, outcome.status);
    if (outcome.status === w.last) {
      if (w.mode === "streaming") await this.#publishLogGrowth(w);
      return false;
    }
    const shortId = w.requestId.slice(0, 8);
    const kind = w.intake.conversationKind;
    const status = outcome.status;
    // Read after the marking above, so the result of the task that first touched personal data is already private.
    const tainted = !w.delegated && (outcome.usedPersonalData || this.#p.ledger.requestUsedKnowledge(w.userId, w.requestId)
      || this.#p.ledger.getSession(w.scopeKey)?.taintedAt != null);
    const addressable = w.intake.sender.subjectKind === "staff";
    const safeStatus = (what: "question" | "result"): string => loop && kind === "group" ? `此持续任务的${what === "question" ? "问题" : "结果"}需要授权，请在 Console 查看。` : groupSafeStatus(what, shortId, addressable ? "private" : "console");
    let queued: { key: string; kind: DeliveryContentKind; plans: DeliveryPlan[] } | null = null;
    let terminal = false;
    const restart = w.last === null;
    const next = (counter: "question" | "approval" | "account"): { n: number; fresh: boolean } => {
      // First sight of a waiting state after a restart with an earlier delivery of this kind: that one is the current state's.
      if (restart && w.counts[counter] > 0) return { n: w.counts[counter], fresh: false };
      return { n: w.counts[counter] + 1, fresh: true };
    };
    let robotDecision: RobotDecision = "none";
    const plan = (what: DeliveryContentKind, text: string, safeText: string): DeliveryPlan[] => {
      if (loop && kind === "group" && tainted) return [{targetKind:"conversation",audience:"conversation",text:safeText,dedupeSuffix:""}];
      if (w.delegated) return [{ targetKind: "conversation", audience: w.intake.conversationKind === "group" ? "conversation" : "initiator", text, dedupeSuffix: "" }];
      const robot = what === "result" ? { robotId: w.intake.resultRobot?.robotId ?? null, note: w.intake.resultRobotNote } : undefined;
      const decided = deliveryPlanWithRobot({ conversationKind: kind, kind: what, tainted, recipientAddressable: addressable, content: { text, safeText }, ...(robot === undefined ? {} : { robot }) });
      robotDecision = decided.robot;
      return decided.plans;
    };
    if (w.mode === "streaming" && !this.#preview(w) && !this.#groupCard(w)) {
      // Questions and terminal states leave only through the stream record: the parent sink writes the event log first and
      // the published payload is a digest of the snapshot reference (kind plus the log readSeq range it covers).
      const sink = this.#p.streaming?.sink({ userId: w.userId, taskId: w.requestId }) ?? null;
      if (sink === null) throw new Error("stream_sink_missing");
      const drained = this.#p.streaming?.producerDrained(w.requestId) ?? false;
      let logged: LoggedEvent | null = null;
      let published: "question" | "status" | "terminal" | null = null;
      if (status === "running" || status === "queued") {
        logged = await sink.writeParentEvent({ kind: "status", code: status === "running" ? "running" : "received" }, { taskId: w.requestId, runRound: 0, sourceSeq: 0 });
        published = "status";
      } else if (status === "waiting_for_input") {
        const { n, fresh } = next("question");
        if (fresh || this.#p.ledger.streamRecord(w.streamId)?.targetVersion === 0) {
          const existing = this.#currentQuestion(this.#loggedEvents(w), outcome.question ?? "");
          logged = existing ?? await sink.writeParentEvent({ kind: "question", text: outcome.question ?? "" }, { taskId: w.requestId, runRound: 0, sourceSeq: 0 });
          published = "question";
        }
        w.counts.question = n;
      } else if (status === "waiting_for_approval") {
        const { n, fresh } = next("approval");
        if (fresh) { logged = await sink.writeParentEvent({ kind: "status", code: "waiting_approval" }, { taskId: w.requestId, runRound: 0, sourceSeq: 0 }); published = "status"; }
        w.counts.approval = n;
      } else if (status === "waiting_for_account") {
        const { n, fresh } = next("account");
        if (fresh) { logged = await sink.writeParentEvent({ kind: "status", code: "waiting_account" }, { taskId: w.requestId, runRound: 0, sourceSeq: 0 }); published = "status"; }
        w.counts.account = n;
      } else if (status === "completed") {
        terminal = true;
        const resultOutputId = drained ? await this.#commitResult(w, sink, outcome.resultText) : undefined;
        logged = await sink.writeTerminal("completed", { producerDrained: drained, ...(resultOutputId === undefined ? {} : { resultOutputId }) });
        published = "terminal";
      } else if (status === "failed" || status === "cancelled" || status === "unavailable" || status === "unknown") {
        terminal = true;
        const finished = outcome.finishedFinal;
        const code = status === "failed" ? "failed" : status === "cancelled" ? "cancelled"
          : finished === "completed" || finished === "failed" || finished === "cancelled" ? finished
          : "stream_lost";
        logged = await sink.writeTerminal(code, { producerDrained: drained || code === "stream_lost" });
        published = "terminal";
      }
      if (logged !== null && published !== null) {
        const readSeqTo = logged.readSeq;
        const readSeqFrom = Math.min(w.lastReadSeq + 1, readSeqTo);
        const version = (this.#p.ledger.streamRecord(w.streamId)?.targetVersion ?? 0) + 1;
        this.#p.ledger.publishStreamVersion(w.streamId, version, streamPayloadDigest(published, readSeqFrom, readSeqTo));
        if (terminal) this.#p.ledger.markStreamTerminal(w.streamId, version);
        this.#step(w.userId, w.requestId, "channel.delivery_queued", `已排队回复${channelLabel(w.intake.provider)}`,
          { kind: published, mode: "streaming", stream_version: version, read_seq_from: readSeqFrom, read_seq_to: readSeqTo });
        w.lastReadSeq = readSeqTo;
      }
      w.last = status;
      return terminal;
    }
    if (this.#preview(w) || this.#groupCard(w)) await this.#previewStatusChange(w, status, outcome.question ?? "", restart);
    if (status === "waiting_for_input") {
      if (this.#groupCard(w)) {
        const question = this.#p.streaming?.readPage(w.requestId, 0, Number.MAX_SAFE_INTEGER).events.findLast(e => e.event.kind === "question");
        if (question === undefined) throw new Error("stream_question_missing");
        // A durable event identifies this clarification round even if its wording repeats after a reply and restart.
        queued = { key: `question:stream:${question.readSeq}`, kind: "question", plans: plan("question", questionText(outcome.question ?? ""), safeStatus("question")) };
      } else {
        const { n, fresh } = next("question");
        if (fresh) queued = { key: `question:${n}`, kind: "question", plans: plan("question", questionText(outcome.question ?? ""), safeStatus("question")) };
        w.counts.question = n;
      }
    } else if (status === "waiting_for_approval") {
      const { n, fresh } = next("approval");
      // A workbench conversation gets one card per approval from `#workbenchLive` instead of one numbered text.
      if (fresh && w.intake.provider !== "workbench" && outcome.mcpConfirmation == null && outcome.selfConfirmation == null) queued = { key: `approval:${n}`, kind: "approval_needed", plans: plan("approval_needed", approvalNeededText(shortId), approvalNeededText(shortId)) };
      w.counts.approval = n;
    } else if (status === "waiting_for_account") {
      const { n, fresh } = next("account");
      if (fresh && w.connectProvider !== null) {
        // The private connect card already went out: a direct chat needs nothing more, a group gets one line pointing at it.
        if (kind !== "direct") { const t = connectGroupReceiptText(w.intake.sender.displayName, w.connectProvider); queued = { key: `account:${n}`, kind: "account_needed", plans: plan("account_needed", t, t) }; }
      } else if (fresh) queued = { key: `account:${n}`, kind: "account_needed", plans: plan("account_needed", accountNeededText(shortId), accountNeededText(shortId)) };
      w.counts.account = n;
    } else if (status === "completed") {
      terminal = true;
      // A result without text has nothing to push, so it never goes to a robot.
      const text = outcome.resultText === null ? safeStatus("result") : resultText(outcome.resultText);
      queued = { key: "result", kind: "result", plans: plan("result", text, safeStatus("result")) };
      if (outcome.resultText === null) { queued.plans = queued.plans.filter((p) => p.targetKind !== "robot"); robotDecision = "none"; }
    } else if (status === "failed" || status === "cancelled" || status === "unavailable" || status === "unknown") {
      terminal = true;
      // A cancelled task's trace reason can land after its status flips; only the owner can cancel, so that is the reason.
      const reasonCode = outcome.reason ?? (status === "cancelled" ? "owner_cancelled" : status);
      // A model-connection failure says why in one extra content-free line; every other failure keeps its template unchanged.
      const text = failureText(reasonCode, shortId) + (status === "failed" && outcome.modelFailureLine != null ? `\n${outcome.modelFailureLine}` : "");
      // A guard's authoritative partial final is model text: apply the same
      // public/private policy as an answer, while retaining a failed delivery.
      const partialBody = status === "failed" ? outcome.resultText : null;
      queued = { key: "failure", kind: "failure", plans: partialBody === null ? plan("failure", text, text)
        : deliveryPlan({ conversationKind: kind, kind: "result", tainted, recipientAddressable: addressable,
          content: { text: `${text}\n\n${partialBody}`, safeText: `${text}\n${safeStatus("result")}` } }) };
    }
    if (queued !== null && this.#groupCard(w)) {
      // The single live card carries questions and public state/result; private copies keep their durable outbox path.
      queued.plans = queued.plans.filter(p => p.targetKind !== "conversation");
    }
    if (w.intake.scheduleOrigin && queued !== null) queued.plans = [];
    if (queued !== null) {
      // The conversation-facing delivery (no suffix) goes in LAST: a restart treats `result` / `failure` as "finished", so the
      // private copy must already exist by then. Delivery order to the people is therefore: private copy, then the group status.
      for (const p of [...queued.plans].reverse()) {
        const { deliveryId } = this.#p.ledger.enqueueDelivery({ intakeId: w.intake.intakeId, requestId: w.requestId, dedupeKey: `${queued.key}${p.dedupeSuffix}`, kind: queued.kind as DeliveryKind,
          audience: p.audience, targetKind: p.targetKind, text: p.text, ...(p.robotId === undefined ? {} : { robotId: p.robotId }) });
        this.#step(w.userId, w.requestId, "channel.delivery_queued", `已排队回复${channelLabel(w.intake.provider)}`,
          { kind: queued.kind, target_kind: p.targetKind, audience: p.audience, chars: p.text.length, tainted, ...(queued.kind === "result" ? { robot: robotDecision } : {}) });
      }
    }
    // The task is over: its live answer ends here, after the terminal message is queued (a restart in between still finds the delivery key).
    if (terminal && this.#groupCard(w)) {
      const sink = this.#p.streaming?.sink({ userId: w.userId, taskId: w.requestId }) ?? null;
      if (sink === null) throw new Error("stream_sink_missing");
      const timedOut = outcome.reason === "personal_deadline_exceeded" || outcome.reason === "self_timed_out" || outcome.reason === "timeout";
      if (!this.#p.streaming?.producerDrained(w.requestId) && status !== "cancelled" && !timedOut) return false;
      await sink.writeFinal(status === "completed" ? "completed" : status === "cancelled" ? "cancelled" : "failed", {
        taskStatus: status === "completed" ? "completed" : status === "cancelled" ? "cancelled" : "failed",
        text: status === "completed" || status === "failed" ? outcome.resultText : null,
        ...(outcome.reason == null ? {} : { reasonCode: outcome.reason }),
        ...(status === "failed" && outcome.modelFailureLine != null ? { modelFailureLine: outcome.modelFailureLine } : {}),
      });
      await this.#publishLogGrowth(w);
      this.#closePreview(w.streamId);
      if (this.#p.ledger.streamRecord(w.streamId)?.terminalVersion == null) return false;
    }
    if (terminal && this.#preview(w)) this.#closePreview(w.streamId);
    w.last = status;
    return terminal;
  }

  /**
   * A held write-tier MCP call needs the requester: one delivery per confirmation, whatever the delivery mode. The full text
   * (server, tool, arguments, reply code) goes to the requester; a group only sees that a confirmation is pending.
   */
  #mcpHint(w: Watch, mcp: NonNullable<Awaited<ReturnType<ChannelTaskCoordinatorPorts["tasks"]["channelTaskOutcome"]>>["mcpConfirmation"]>, usedPersonalData: boolean): void {
    const dedupeKey = `mcp:${mcp.approvalId}`;
    if (w.childHinted.has(dedupeKey)) return;
    const shortId = w.requestId.slice(0, 8);
    // The confirmation quotes tool arguments and carries the reply code, so a group only ever sees the content-free line and
    // the full text goes to the requester directly (the generic plan would publish an approval text to the group as-is).
    void usedPersonalData;
    const full = mcpConfirmationText(mcp);
    const addressable = w.intake.sender.subjectKind === "staff";
    const plans: DeliveryPlan[] = w.intake.conversationKind === "direct"
      ? [{ targetKind: "direct", audience: "initiator", text: full, dedupeSuffix: "" }]
      : [{ targetKind: "conversation", audience: "conversation", text: mcpConfirmationGroupSafeText(shortId, mcp.level), dedupeSuffix: "" },
        ...(addressable ? [{ targetKind: "direct" as const, audience: "initiator" as const, text: full, dedupeSuffix: ":private" as const }] : [])];
    const decided = { plans };
    try {
      for (const p of [...decided.plans].reverse()) {
        if (this.#groupCard(w) && addressable && p.targetKind === "conversation") continue;
        const { deliveryId } = this.#p.ledger.enqueueDelivery({ intakeId: w.intake.intakeId, requestId: w.requestId, dedupeKey: `${dedupeKey}${p.dedupeSuffix}`, kind: "approval_needed",
          audience: p.audience, targetKind: p.targetKind, text: p.text, ...(p.robotId === undefined ? {} : { robotId: p.robotId }) });
      }
      w.childHinted.add(dedupeKey);
      this.#step(w.userId, w.requestId, "channel.delivery_queued", `已排队回复${channelLabel(w.intake.provider)}`, { kind: "approval_needed", approval_kind: "mcp_tool", target_kind: "mcp_confirmation" });
    } catch (error) {
      // Queued before a restart: the stored delivery stands; anything else is retried on the next pass.
      if (error instanceof ChannelLedgerError && error.code === "CONFLICT") w.childHinted.add(dedupeKey);
    }
  }

  /**
   * The Agent proposed a change to itself (install/enable a skill, config) and the owner can confirm in the conversation. Direct
   * chat: the full text with the reply code. Group: a content-free line, the code privately to the initiator when addressable,
   * otherwise only a Console pointer addressed to them in the group (the code never reaches the group).
   */
  #selfHint(w: Watch, self: NonNullable<Awaited<ReturnType<ChannelTaskCoordinatorPorts["tasks"]["channelTaskOutcome"]>>["selfConfirmation"]>): void {
    const dedupeKey = `self:${self.approvalId}`;
    if (w.childHinted.has(dedupeKey)) return;
    const shortId = w.requestId.slice(0, 8);
    const full = self.needsFields === true ? selfFieldsText(self) : selfConfirmationText(self);
    const addressable = w.intake.sender.subjectKind === "staff";
    const name = w.intake.sender.displayName.trim();
    const plans: DeliveryPlan[] = w.intake.conversationKind === "direct"
      ? [{ targetKind: "direct", audience: "initiator", text: full, dedupeSuffix: "" }]
      : addressable
        ? [{ targetKind: "conversation", audience: "conversation", text: selfConfirmationGroupSafeText(shortId), dedupeSuffix: "" },
          { targetKind: "direct", audience: "initiator", text: full, dedupeSuffix: ":private" }]
        : [{ targetKind: "conversation", audience: "conversation", text: `${name === "" ? "" : `@${name} `}${selfConfirmationConsoleText(shortId)}`, dedupeSuffix: "" }];
    try {
      for (const p of [...plans].reverse()) {
        if (this.#groupCard(w) && addressable && p.targetKind === "conversation") continue;
        const { deliveryId } = this.#p.ledger.enqueueDelivery({ intakeId: w.intake.intakeId, requestId: w.requestId, dedupeKey: `${dedupeKey}${p.dedupeSuffix}`, kind: "approval_needed",
          audience: p.audience, targetKind: p.targetKind, text: p.text });
      }
      w.childHinted.add(dedupeKey);
      this.#step(w.userId, w.requestId, "channel.delivery_queued", `已排队回复${channelLabel(w.intake.provider)}`, { kind: "approval_needed", approval_kind: self.kind, target_kind: "self_confirmation" });
    } catch (error) {
      if (error instanceof ChannelLedgerError && error.code === "CONFLICT") w.childHinted.add(dedupeKey);
    }
  }

  /**
   * A member sub-task (agent_call child) of a running task needs the owner: tell the sender once per (child task, kind). The text
   * names the sub-task and carries its id, because the owner acts on the child itself (reply, approve or reject there). Always a
   * text delivery, in every mode and also for Workbench: its interactive approval cards are keyed to the root task's intake and
   * decision path, so a child approval is announced as a notice and decided in the Console.
   */
  #childHint(w: Watch, child: NonNullable<Awaited<ReturnType<ChannelTaskCoordinatorPorts["tasks"]["channelTaskOutcome"]>>["child"]>, usedPersonalData: boolean): void {
    const what: DeliveryContentKind = child.attention === "reply" ? "question" : child.attention === "confirm" ? "approval_needed" : "account_needed";
    const dedupeKey = `child:${child.taskId}:${what}`;
    if (w.childHinted.has(dedupeKey)) return;
    const text = child.attention === "reply" ? childQuestionText(child.agentName, child.taskId, child.question ?? "（对方没有给出问题内容）")
      : child.attention === "confirm" ? childApprovalNeededText(child.agentName, child.taskId) : childAccountNeededText(child.agentName, child.taskId);
    const tainted = usedPersonalData || this.#p.ledger.requestUsedKnowledge(w.userId, w.requestId) || this.#p.ledger.getSession(w.scopeKey)?.taintedAt != null;
    const decided = deliveryPlanWithRobot({ conversationKind: w.intake.conversationKind, kind: what, tainted, recipientAddressable: w.intake.sender.subjectKind === "staff",
      content: { text, safeText: childGroupSafeText(child.agentName, child.taskId) } });
    try {
      for (const p of [...decided.plans].reverse()) {
        const { deliveryId } = this.#p.ledger.enqueueDelivery({ intakeId: w.intake.intakeId, requestId: w.requestId, dedupeKey: `${dedupeKey}${p.dedupeSuffix}`, kind: what as DeliveryKind,
          audience: p.audience, targetKind: p.targetKind, text: p.text, ...(p.robotId === undefined ? {} : { robotId: p.robotId }) });
      }
      w.childHinted.add(dedupeKey);
      this.#step(w.userId, w.requestId, "channel.delivery_queued", `已排队回复${channelLabel(w.intake.provider)}`, { kind: what, child_task_id: child.taskId, target_kind: "child_hint" });
    } catch (error) {
      // Queued before a restart: the stored delivery stands; anything else is retried on the next pass.
      if (error instanceof ChannelLedgerError && error.code === "CONFLICT") w.childHinted.add(dedupeKey);
    }
  }

  // ---- B1. workbench: the live answer preview ----
  /**
   * A workbench task in `streaming` mode keeps every durable message (question, card, result, failure, cancel) on the delivery path,
   * so the stored conversation is the same with or without a stream. The stream record only carries the answer text as it grows:
   * the serve root's pump turns its versions into a transient preview in the open conversation.
   */
  #groupCard(w: Watch): boolean { return w.mode === "streaming" && w.intake.provider === "dingtalk" && this.#p.ledger.streamRecord(w.streamId)?.conversationKind === "group"; }

  #preview(w: Watch): boolean { return w.mode === "streaming" && w.intake.provider === "workbench"; }

  /** The log grew, or a question was asked: let the pump see it. The question also goes into the log, which ends the preview text. */
  async #previewStatusChange(w: Watch, status: string, question: string, restart: boolean): Promise<void> {
    try {
      if (this.#groupCard(w) && status !== "waiting_for_input") {
        const code = status === "running" ? "running" : status === "queued" ? "received" : status === "waiting_for_approval" ? "waiting_approval" : status === "waiting_for_account" ? "waiting_account" : null;
        if (code !== null) await this.#p.streaming?.sink({ userId: w.userId, taskId: w.requestId })?.writeParentEvent({ kind: "status", code }, { taskId: w.requestId, runRound: 0, sourceSeq: 0 });
      }
      if (status === "waiting_for_input") {
        const sink = this.#p.streaming?.sink({ userId: w.userId, taskId: w.requestId }) ?? null;
        const groupCard = this.#groupCard(w);
        // Question identity must include the current round even after the bounded progress scan has reached its cap.
        const events = groupCard ? this.#p.streaming!.readPage(w.requestId, 0, Number.MAX_SAFE_INTEGER).events : this.#loggedEvents(w);
        const runRound = groupCard ? events.reduce((max, e) => Math.max(max, e.source.runRound), 0) : 0;
        const existing = this.#currentQuestion(events, question);
        if (groupCard && sink === null) throw new Error("stream_sink_missing");
        if (sink !== null && existing === undefined) {
          await sink.writeParentEvent({ kind: "question", text: question }, { taskId: w.requestId, runRound, sourceSeq: 0 });
        }
      }
      await this.#publishLogGrowth(w);
    } catch (error) { if (this.#groupCard(w)) throw error; /* A workbench preview is best effort. */ }
  }

  /** Ends the preview: the terminal version is the pump's last send for this stream. Idempotent. */
  #closePreview(streamId: string): void {
    try {
      const record = this.#p.ledger.streamRecord(streamId);
      if (record === null || record.mode !== "streaming" || record.terminalVersion !== null) return;
      const version = record.targetVersion + 1;
      this.#p.ledger.publishStreamVersion(streamId, version, streamPayloadDigest("terminal", 0, version));
      this.#p.ledger.markStreamTerminal(streamId, version);
    } catch { /* a stream that cannot be closed here stays a stale preview at worst; the worker drops it when the terminal message lands */ }
  }

  /** Durable, content-free group updates. The outbox is the clock and dedupe source across restarts. */
  #groupProgress(w: Watch, status: string): void {
    if (w.intake.scheduleOrigin) return;
    if (this.#groupCard(w) || w.intake.provider !== "dingtalk" || w.intake.conversationKind !== "group" || (status !== "queued" && status !== "running")) return;
    const notices = this.#p.ledger.listDeliveries({ intakeId: w.intake.intakeId })
      .filter(d => d.requestId === w.requestId && (d.dedupeKey === `group:accepted:${w.requestId}` || d.dedupeKey.startsWith(`group:progress:${w.requestId}:`)));
    const latest = notices.at(-1);
    if (latest === undefined || (this.#p.now ?? Date.now)() - latest.createdAt < 60_000) return;
    // Do not build a backlog when delivery is slow or retrying.
    if (notices.some(d => d.state !== "sent" && d.state !== "failed")) return;
    const stage = this.#loggedEvents(w).findLast(e => e.event.kind === "stage")?.event;
    this.#p.ledger.enqueueDelivery({ intakeId: w.intake.intakeId, requestId: w.requestId,
      dedupeKey: `group:progress:${w.requestId}:${notices.length}`, kind: "notice", audience: "conversation", targetKind: "conversation",
      text: groupProgressText(w.requestId.slice(0, 8), status, stage?.kind === "stage" ? stage.code : undefined) });
  }

  // ---- B2. workbench: running state and approval cards ----
  async #workbenchLive(w: Watch, status: string): Promise<void> {
    if (!Object.hasOwn(WORKBENCH_TASK_STATES, status)) return;
    const state = WORKBENCH_TASK_STATES[status as keyof typeof WORKBENCH_TASK_STATES];
    const { step, recent } = await this.#latestStep(w, state);
    const key = `${state}|${step}|${recent.join("\u0001")}`;
    if (key !== w.live.statusKey) {
      // `since` is when the request reached the host, so the elapsed time the person sees covers the whole task.
      const card = { kind: "status", requestId: w.requestId, state, since: w.intake.receivedAt, step, ...(recent.length > 0 ? { recent } : {}) };
      try {
        const queued = this.#p.ledger.replaceStatusDelivery({ intakeId: w.intake.intakeId, requestId: w.requestId, text: STATE_TEXT[state], cardJson: JSON.stringify(card) });
        if (queued.applied) w.live.statusKey = key;
      } catch { /* offered again on the next pass */ }
    }
    if (status === "waiting_for_approval") await this.#offerApprovals(w);
  }

  /**
   * The run narration for the status line: the presenter's headline over the task's trace, plus up to two earlier beats.
   * Only a compact copy of the narration-relevant steps is kept (strings capped), so memory stays bounded; the presenter
   * itself decides what may surface (an accepted one-sentence note, or a tool category with a redacted subject).
   * A delegated viewer gets tool steps without names or arguments: file names and queries come from the owner's account.
   */
  async #latestStep(w: Watch, state: WorkbenchTaskState): Promise<{ step: string; recent: string[] }> {
    const now = (this.#p.now ?? Date.now)();
    const read = this.#p.tasks.trace;
    if (read !== undefined && now - w.live.stepAt >= STEP_POLL_MS) {
      w.live.stepAt = now;
      try {
        let changed = false;
        for (let guard = 0; guard < 10; guard += 1) {
          const page = await read.call(this.#p.tasks, w.userId, w.requestId, { after: w.live.traceAfter, limit: 200 });
          for (const item of page.steps) {
            if (!NARRATION_KINDS.has(item.kind)) continue;
            // A delegated viewer sees that a step happened, never which tool, file or query it was.
            const compact = compactNarrationStep(item);
            w.live.steps.push(w.delegated && item.kind === "model.tool.request.completed" ? { ...compact, detail: {} } : compact);
            changed = true;
          }
          w.live.traceAfter = page.nextAfter;
          if (!page.hasMore) break;
        }
        if (changed) {
          w.live.steps = trimNarrationSteps(w.live.steps);
          const view = monologueFromTrace(w.live.steps, { limit: MONOLOGUE_WINDOW_LINES });
          const raw = view.lines.length > 0 ? view.lines : (w.live.steps.length > 0 ? [MONOLOGUE_FALLBACK_ZH] : []);
          const cleaned = raw
            .map(r => Array.from(r.replace(STEP_CONTROL, " ").trim()).slice(0, 140).join(""))
            .filter(r => r !== "");
          w.live.step = cleaned.at(-1) ?? "";
          w.live.recent = cleaned.slice(0, -1).slice(-3);
        }
      } catch { /* the step line is best effort */ }
    }
    // The narration describes work in progress; while the task waits on the person it would only mislead (the page shows no step then).
    if (state !== "running" && state !== "queued") return { step: "", recent: [] };
    return { step: w.live.step, recent: w.live.recent };
  }

  /** One `approval_needed` card per pending approval of the task, DWS and self-configuration alike; a later one never changes the status. */
  async #offerApprovals(w: Watch): Promise<void> {
    const read = this.#p.tasks.task;
    if (read === undefined) return;
    let view: Awaited<ReturnType<NonNullable<ChannelTaskCoordinatorPorts["tasks"]["task"]>>>;
    try { view = await read.call(this.#p.tasks, w.userId, w.requestId); } catch { return; }
    const cards: Array<{ approvalId: string; card: Record<string, unknown> }> = [];
    for (const a of view.approvals) {
      if (a.state !== "pending") continue;
      cards.push({ approvalId: a.approvalId, card: { kind: "approval", requestId: w.requestId, approvalId: a.approvalId, approvalKind: "dws", revision: a.revision,
        summary: { target: a.targetSummary, effect: a.effectSummary }, expiresAt: a.expiresAt } });
    }
    for (const a of view.selfApprovals ?? []) {
      if (a.state !== "pending") continue;
      cards.push({ approvalId: a.approvalId, card: { kind: "approval", requestId: w.requestId, approvalId: a.approvalId, approvalKind: a.kind, revision: a.revision,
        items: a.items.slice(0, APPROVAL_ITEMS_MAX).map((i) => ({ label: i.label, action: i.action, tier: i.tier, before: i.before, after: i.after })), expiresAt: a.expiresAt } });
    }
    for (const { approvalId, card } of cards) {
      if (w.live.offered.has(approvalId)) continue;
      try {
        const { deliveryId } = this.#p.ledger.enqueueDelivery({ intakeId: w.intake.intakeId, requestId: w.requestId, dedupeKey: `approval:${approvalId}`, kind: "approval_needed",
          audience: "conversation", targetKind: "conversation", text: WORKBENCH_APPROVAL_TEXT, cardJson: JSON.stringify(card) });
        w.live.offered.add(approvalId);
        this.#step(w.userId, w.requestId, "channel.delivery_queued", `已排队回复${channelLabel(w.intake.provider)}`, { kind: "approval_needed", approval_kind: card.approvalKind, target_kind: "conversation" });
      } catch (error) {
        // The same approval queued before a restart, with a card that has since changed: the stored one stands.
        if (error instanceof ChannelLedgerError && error.code === "CONFLICT") w.live.offered.add(approvalId);
      }
    }
  }

  // ---- B3. workbench: the owner's decisions ----
  /** Decisions the serve root recorded after its own identity check; each is checked again here before anything is decided. */
  async #decisionPass(): Promise<void> {
    if (this.#p.tasks.decideApproval === undefined) return;
    for (const row of this.#p.ledger.claimDecisions(this.#owner, { limit: 20, staleAfterMs: DECISION_STALE_MS })) {
      try { await this.#decide(row); } catch { /* re-claimed once stale */ }
    }
  }

  async #decide(row: DecisionView): Promise<void> {
    const intake = this.#p.ledger.findIntakeByRequest(row.requestId);
    if (intake === null || intake.provider !== "workbench" || intake.userId !== row.userId || intake.hostAccountId !== row.userId
      || intake.conversationId !== row.conversationId) {
      this.#p.ledger.settleDecision(this.#owner, row.decisionId, "refused");
      return;
    }
    let outcome: "approved" | "rejected" | "expired";
    try {
      const view = acceptedOrThrow(await this.#answers.collect({ kind: "decision", userId: row.userId, taskId: row.requestId, approvalId: row.approvalId, expectedRevision: row.expectedRevision, decision: row.decision, source: "workbench" }));
      // An approved self change that could not be written (the Agent moved on, or the write failed) is not an approval the person gave effect to.
      const own = view.selfApprovals?.find((a) => a.approvalId === row.approvalId);
      outcome = row.decision === "reject" ? "rejected" : own !== undefined && own.state !== "applied" ? "expired" : "approved";
    } catch { outcome = "expired"; }
    this.#p.ledger.settleDecision(this.#owner, row.decisionId, outcome);
    try {
      const card = { kind: "approval_outcome", requestId: row.requestId, approvalId: row.approvalId, outcome };
      this.#p.ledger.enqueueDelivery({ intakeId: intake.intakeId, requestId: row.requestId, dedupeKey: `decision:${row.approvalId}`, kind: "notice",
        audience: "conversation", targetKind: "conversation", text: WORKBENCH_DECISION_TEXT[outcome], cardJson: JSON.stringify(card) });
    } catch { /* the card then keeps showing its buttons until the task ends; the decision itself is settled */ }
    this.#step(row.userId, row.requestId, "channel.approval_decision", "你在工作台处理了一项确认", { outcome });
  }

  // ---- D. explicit publication (the initiator's own Console decision) ----
  #linking = new Map<string, Promise<void>>();
  /** Settles once the intake of a task being admitted has been settled with that task's id; bounded, so a run never waits on a stuck admission. */
  whenLinked(requestId: string): Promise<void> {
    const pending = this.#linking.get(requestId);
    if (pending === undefined) return Promise.resolve();
    return new Promise<void>(resolve => { const timer = setTimeout(resolve, 5_000); void pending.then(() => { clearTimeout(timer); resolve(); }); });
  }

  /** Persist the visibility fence before a protected MCP result can reach the model. */
  protectKnowledge(userId: string, requestId: string, scope?: { groupAuthorized: true }): void {
    const intake = this.#ownIntake(userId, requestId);
    if (intake === null) throw new Error("personal_knowledge_visibility_unavailable");
    const watch = this.#watch.get(intake.intakeId);
    const session = this.#sessionFor(authorityOfIntake(intake, userId), intake);
    if (watch && watch.epoch !== session.epoch) throw new Error("personal_knowledge_visibility_unavailable");
    // The group's own authorized knowledge bases are what that group may see: reading them does not make the answer private.
    // Anything else (a direct chat, a Workbench task, an access not attributed to those bases) is marked below.
    if (scope?.groupAuthorized === true && intake.conversationKind === "group") return;
    this.#p.ledger.markRequestKnowledgeAccess(userId, requestId, session.scopeKey, session.epoch);
  }

  /** What the initiator may still publish for this request. Null when it is not a channel task of this user. */
  publishState(userId: string, requestId: string): PublishState | null {
    const intake = this.#ownIntake(userId, requestId);
    if (intake === null) return null;
    const deliveries = this.#p.ledger.listDeliveries({ intakeId: intake.intakeId });
    const tainted = this.#taintedResult(intake, deliveries);
    const targets: PublishState["targets"] = [];
    const add = (target: PublishTarget): void => {
      const published = deliveries.find((d) => d.dedupeKey === `publish:${target}`);
      if (published !== undefined) targets.push({ target, state: published.state === "sent" ? "sent" : published.state === "failed" ? "failed" : "queued" });
      else if (tainted) targets.push({ target, state: "available" });
    };
    if (intake.conversationKind === "group") {
      add("conversation");
      if (intake.resultRobot !== null) add("robot");
    }
    return { conversationKind: intake.conversationKind, tainted, targets };
  }

  /** Queues the exact text for the group or the robot. Idempotent per target; a different text for the same target is a conflict. */
  publish(userId: string, requestId: string, input: { target: PublishTarget; text: string }): { deliveryId: string; created: boolean } {
    const intake = this.#ownIntake(userId, requestId);
    if (intake === null) throw new PersonalControlError("NOT_FOUND");
    const state = this.publishState(userId, requestId)!;
    const offered = state.targets.find((t) => t.target === input.target);
    if (offered === undefined) throw new PersonalControlError("CONFLICT");
    let queued: { deliveryId: string; created: boolean };
    try {
      queued = this.#p.ledger.enqueueDelivery({ intakeId: intake.intakeId, requestId, dedupeKey: `publish:${input.target}`, kind: "result", audience: "public",
        targetKind: input.target, text: input.text, ...(input.target === "robot" ? { robotId: intake.resultRobot!.robotId } : {}) });
    } catch (error) {
      if (error instanceof ChannelLedgerError && (error.code === "CONFLICT" || error.code === "NOT_FOUND" || error.code === "INVALID_INPUT")) throw new PersonalControlError(error.code);
      throw error;
    }
    if (queued.created) {
      this.#step(userId, requestId, "channel.published", "你已决定把完整结果发布出去",
        { target: input.target, chars: Array.from(input.text).length, digest: createHash("sha256").update(input.text, "utf8").digest("hex") }, "warn");
    }
    return queued;
  }

  #ownIntake(userId: string, requestId: string): IntakeView | null {
    const intake = this.#p.ledger.findIntakeByRequest(requestId);
    return intake !== null && intake.userId === userId ? intake : null;
  }

  /** The trusted intake fixes the bot and organization. Model arguments can only select a staff recipient and body. */
  sendDingTalkMessage(userId: string, requestId: string, input: DingTalkMessageArgs): DingTalkMessageResult {
    const parsed = dingTalkMessageArgsSchema.safeParse(input);
    if (!parsed.success) throw new SelfExecutionError('self_invalid_input');
    const args = parsed.data;
    const intake = this.#messageIntake(userId, requestId);
    const deliveries = this.#p.ledger.listDeliveries({ intakeId: intake.intakeId });
    const key = `${DINGTALK_MESSAGE_PREFIX}${args.idempotency_key}`;
    const existing = deliveries.find(row => row.dedupeKey === key);
    if (existing) {
      if (existing.recipient?.subjectId !== args.user_id || existing.bodyDigest !== createHash('sha256').update(args.text, 'utf8').digest('hex')) throw new SelfExecutionError('self_channel_conflict');
      return this.#messageReceipt(existing);
    }
    if (this.#taintedResult(intake, deliveries)) throw new SelfExecutionError('self_channel_private_result');
    if (deliveries.filter(row => row.dedupeKey.startsWith(DINGTALK_MESSAGE_PREFIX)).length >= 20) throw new SelfExecutionError('self_channel_limit');
    const queued = this.#p.ledger.enqueueDelivery({ intakeId: intake.intakeId, requestId, dedupeKey: key, kind: 'notice', audience: 'public',
      targetKind: 'direct', recipient: { subjectKind: 'staff', subjectId: args.user_id }, text: args.text });
    this.#step(userId, requestId, 'channel.robot_message_queued', '已将机器人单聊消息加入通道投递队列', { delivery_id: queued.deliveryId });
    return this.dingTalkMessageStatus(userId, requestId, queued.deliveryId);
  }

  dingTalkMessageStatus(userId: string, requestId: string, deliveryId: string): DingTalkMessageResult {
    const intake = this.#messageIntake(userId, requestId);
    const row = this.#p.ledger.listDeliveries({ intakeId: intake.intakeId }).find(item => item.deliveryId === deliveryId && item.dedupeKey.startsWith(DINGTALK_MESSAGE_PREFIX));
    if (!row) throw new SelfExecutionError('self_channel_unavailable');
    return this.#messageReceipt(row);
  }

  #messageIntake(userId: string, requestId: string): IntakeView {
    const intake = this.#ownIntake(userId, requestId);
    if (!intake || intake.provider !== 'dingtalk' || intake.outcome !== 'task' || !intake.ingressRobotCode || intake.sender.subjectKind !== 'staff') throw new SelfExecutionError('self_channel_unavailable');
    return intake;
  }

  #messageReceipt(row: DeliveryView): DingTalkMessageResult {
    return { delivery_id: row.deliveryId, user_id: row.recipient!.subjectId, sender: 'channel_robot', status: row.state, error_code: row.errorCode };
  }

  /** True when the result was kept private: the group's own `result` delivery is only the safe status, or (before it exists) the session is tainted. */
  #taintedResult(intake: IntakeView, deliveries: DeliveryView[]): boolean {
    if (intake.userId !== null && intake.requestId !== null && this.#p.ledger.requestUsedKnowledge(intake.userId, intake.requestId)) return true;
    const result = deliveries.find((d) => d.dedupeKey === "result" && d.targetKind === "conversation");
    if (result !== undefined && intake.requestId !== null) {
      const short = intake.requestId.slice(0, 8);
      const safe = (["private", "console"] as const).map((m) => createHash("sha256").update(groupSafeStatus("result", short, m), "utf8").digest("hex"));
      return safe.includes(result.bodyDigest);
    }
    try {
      return this.#sessionFor(authorityOfIntake(intake, intake.userId!), intake).taintedAt !== null;
    } catch { return false; }
  }

  /** Publish one stream version when the log grew while the task status stayed the same. */
  async #publishLogGrowth(w: Watch): Promise<void> {
    const record = this.#p.ledger.streamRecord(w.streamId);
    if (record === null || record.mode !== "streaming" || record.terminalVersion !== null) return;
    const fresh = this.#loggedEvents(w, w.lastReadSeq);
    const last = fresh[fresh.length - 1];
    if (last === undefined) return;
    const readSeqTo = last.readSeq;
    const readSeqFrom = Math.min(w.lastReadSeq + 1, readSeqTo);
    const version = record.targetVersion + 1;
    this.#p.ledger.publishStreamVersion(w.streamId, version, streamPayloadDigest("body", readSeqFrom, readSeqTo));
    this.#step(w.userId, w.requestId, "channel.delivery_queued", `已排队回复${channelLabel(w.intake.provider)}`,
      { kind: "body", mode: "streaming", stream_version: version, read_seq_from: readSeqFrom, read_seq_to: readSeqTo });
    w.lastReadSeq = readSeqTo;
  }

  /** Persist the in-memory result when the log has no committed body yet. Returns the output id to cite on the terminal event. */
  async #commitResult(w: Watch, sink: ParentEventSink, resultText: string | null): Promise<string | undefined> {
    const terminal = this.#p.streaming?.terminal?.(w.requestId) ?? this.#loggedEvents(w).findLast(e => e.event.kind === "terminal");
    if (terminal?.event.kind === "terminal") return terminal.event.resultOutputId;
    let outputId: string | undefined;
    for (const event of this.#loggedEvents(w)) {
      if (event.event.kind === "body.commit" && event.event.purpose !== "progress" && event.event.text.trim() !== "") outputId = event.event.outputId;
    }
    if (outputId !== undefined || resultText === null || resultText.trim() === "") return outputId;
    const logged = await sink.writeParentEvent({ kind: "body.commit", outputId: "result", text: resultText }, { taskId: w.requestId, runRound: 0, sourceSeq: 0 });
    void logged;
    return "result";
  }

  /** Everything the event log already holds for this task, oldest first; bounded so one bad task cannot stall a pass. */
  #loggedEvents(w: Watch, cursor = 0): LoggedEvent[] {
    const s = this.#p.streaming;
    if (s === undefined) return [];
    const out: LoggedEvent[] = [];
    let after = cursor;
    for (let page = 0; page < STREAM_SEED_PAGES; page += 1) {
      const read = s.readPage(w.requestId, after, 500);
      out.push(...read.events);
      if (read.next === null) break;
      after = read.next;
    }
    return out;
  }

  // ---- C. delivery receipts ----
  /**
   * The serve process settles deliveries; the trace learns about it here. The outbox is the source of truth: every terminal
   * delivery not yet written to a trace is projected (`traced_at` marks the ones that were), so receipts survive a restart and
   * also cover deliveries that belong to no task (registration help, receipts, notices). A delivery with a task goes to the
   * task's trace; every other one to the installation layout, filed under its correlation id.
   */
  #receiptPass(): void {
    for (const item of this.#p.ledger.pendingDeliveryTraces(RECEIPT_LIMIT)) {
      try {
        const d = item.delivery;
        const correlationId = d.correlationId ?? d.intakeId;
        const label = channelLabel(item.provider);
        const delivered = d.state === "sent";
        const detail: Record<string, TraceJson> = { delivery_id: d.deliveryId, correlation_id: correlationId, kind: d.kind, target_kind: d.targetKind, attempts: d.attempts, ...(delivered ? {} : { error_code: d.errorCode }) };
        const kind = delivered ? "channel.delivered" : "channel.delivery_failed";
        const title = delivered ? `已回复${label}` : `回复${label}失败`;
        const level = delivered ? "info" : "error";
        const wrote = item.userId !== null && item.taskId !== null && this.#stepTry(item.userId, item.taskId, kind, title, detail, level);
        if (!wrote) this.#installationStep(item.installationId, d.connectionId, correlationId, { at: d.sentAt ?? (this.#p.now ?? Date.now)(), origin: "host", kind, level, title, detail });
        if (isOnboardingPrivateKey(d.dedupeKey) || isOnboardingReceiptKey(d.dedupeKey)) this.#helpSent(item.installationId, d, correlationId, delivered);
        this.#p.ledger.markDeliveryTraced(d.deliveryId);
      } catch { /* retried next tick */ }
    }
  }

  /**
   * O6 `onboarding.help_sent`. `private` is the guide DM. `receipt` is the group reply; its outcome is `no_address` when it
   * went out without any private attempt (the sender could not be addressed), else `delivered` / `failed` for the receipt itself.
   */
  #helpSent(installationId: string, d: DeliveryView, correlationId: string, delivered: boolean): void {
    const kind = isOnboardingPrivateKey(d.dedupeKey) ? "private" : "receipt";
    let outcome: "delivered" | "failed" | "no_address" = delivered ? "delivered" : "failed";
    if (kind === "receipt" && delivered) {
      try { if (!this.#p.ledger.listDeliveries({ intakeId: d.intakeId }).some(x => isOnboardingPrivateKey(x.dedupeKey))) outcome = "no_address"; } catch { /* keep delivered */ }
    }
    this.#onboardingStep(installationId, d.connectionId, correlationId, "onboarding.help_sent", kind === "private" ? "已私聊发送引导" : "已在群里回复私聊提示",
      { kind, delivery_id: d.deliveryId, outcome }, outcome === "failed" ? "warn" : "info");
  }

  /** The trace of a delivery with no task: the installation layout, one file per correlation id (`dm-<connection>` when the installation id cannot be a path segment). */
  #installationStep(installationId: string, connectionId: string, correlationId: string, step: TraceStepInput): void {
    const safe = (value: string): string => value.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 120);
    const valid = (value: string): boolean => /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(value);
    const ownerId = valid(installationId) ? installationId : `dm-${safe(connectionId)}`;
    const fileId = valid(correlationId) ? correlationId : safe(correlationId);
    try {
      this.#installationTrace ??= this.#p.installationTrace ?? new PersonalTraceStore(this.#p.ledger.root, { readonly: true });
      this.#installationTrace.appendTo({ ownerKind: "installation", ownerId: valid(ownerId) ? ownerId : "dm-unknown", fileId: valid(fileId) ? fileId : "unknown" }, [step], { correlationId });
    } catch { /* the trace is best effort */ }
  }

  /** Durable receipts survive restarts. A queued/retrying private message is never called delivered in the group. */
  #registrationReceiptPass(): void {
    for (const receipt of this.#p.ledger.pendingRegistrationReceipts(RECEIPT_LIMIT)) {
      try {
        this.#p.ledger.enqueueDelivery({ intakeId: receipt.intakeId, dedupeKey: ONBOARDING_RECEIPT_KEY, kind: "notice", audience: "conversation", targetKind: "conversation",
          text: buildRegistrationGroupReply({ status: receipt.sent ? "delivered" : "failed", senderName: receipt.senderName }) });
      } catch { /* retry without inventing a successful receipt */ }
    }
  }

  #step(userId: string, taskId: string, kind: string, title: string, detail: Record<string, unknown>, level?: "info" | "warn" | "error"): void {
    this.#stepTry(userId, taskId, kind, title, detail, level);
  }
  /** Like {@link #step}, and says whether the task trace took the step. */
  #stepTry(userId: string, taskId: string, kind: string, title: string, detail: Record<string, unknown>, level?: "info" | "warn" | "error"): boolean {
    try { this.#p.tasks.recordChannelStep(userId, taskId, { kind, title, detail, ...(level === undefined ? {} : { level }) }); return true; } catch { return false; /* the trace is best effort */ }
  }
}

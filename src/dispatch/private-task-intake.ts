import type { RuntimeFileAttachment, RuntimeImageAttachment } from "../intake/intake-model.ts";
/**
 * Hand-off of a human message addressed to a `private_task` installation's Agent to the platform channel ledger.
 * The decision is a pure function of the event; the dispatcher owns every side effect (reply, completion). A message
 * taken here never starts the in-process conversation run and is never written into the shared workspace transcript.
 */
import {
  type ChannelTaskLedger,
  type ResultRobotNote,
  type SubmitIntakeInput,
} from "../accounts/personal-tools/channel-ledger.ts";
import type { ChannelEvent } from "../domain.ts";
import { ROBOT_PUSH_DESTINATIONS, ROBOT_PUSH_VERBS, robotPushIntentAnchor } from "../notify/robot-push-broker.ts";
import type { AgentRobotBinding, NotifyRobot } from "../notify/robot-store.ts";
import { humanTriggeredEvent } from "../runtime/host-grant.ts";

export const PRIVATE_TASK_TEXT_ONLY_TEXT = "私有任务支持文字和图片，暂不支持其他附件。";
export const PRIVATE_TASK_IDENTITY_UNAVAILABLE_TEXT = "无法确认你的钉钉身份，暂时不能创建私有任务。";
export const PRIVATE_TASK_ACCOUNT_REQUIRED_TEXT = "请登录账号后使用私有任务";
export const PRIVATE_TASK_ACK_TEXT = "已接收，正在为你处理。";
export const PRIVATE_TASK_UNAVAILABLE_TEXT = "此会话的私有任务暂不可用。";

export type PrivateTaskRefusalCode =
  | "private_task_provider_unsupported"
  | "private_task_text_only"
  | "private_task_identity_unavailable"
  | "private_task_account_required"
  | "private_task_connection_unavailable"
  | "private_task_conversation_unsupported";

export type PrivateTaskIntakeDecision =
  | { action: "ignore" }
  | { action: "refuse"; code: PrivateTaskRefusalCode; text: string }
  | { action: "submit"; input: SubmitIntakeInput };

export interface ChannelSenderContext {
  bound: boolean;
  /** The bound VoxLoom account of the sender (host-resolved, never from message text); present only when `bound`. Feeds the personal memory scope. */
  accountId?: string | undefined;
  /** Routing readiness only; execution still rechecks all current grants. */
  personalExecution: boolean;
  services?: Array<{ provider: "a1" | "dws" | "github"; connection: string; capabilities: string[] }> | undefined;
  /** R6-2: `senderCanRunAsSelf` answer, host-computed; absent in older stubs (then `bound` decides). */
  selfRoute?: "sender_registered" | "sender_provisionable" | "sender_open" | "provision_disabled" | "provision_capped" | undefined;
}

export interface PrivateTaskIntakePort {
  inspectSender?(input: SubmitIntakeInput): ChannelSenderContext | Promise<ChannelSenderContext>;
  /** Throws on failure. `created: false` means the same message was already taken. */
  submit(input: SubmitIntakeInput): Promise<{ created: boolean; intakeId?: string | undefined }>;
  /** A host-recorded private question takes precedence over fresh intent classification. */
  hasPrivateQuestion?(event: ChannelEvent, hostAccountId: string): boolean;
}

export function createLedgerIntakePort(ledger: ChannelTaskLedger, inspectSender?: PrivateTaskIntakePort["inspectSender"]): PrivateTaskIntakePort {
  return {
    ...(inspectSender === undefined ? {} : { inspectSender }),
    submit: async input => { const taken = ledger.submitIntake(input); return { created: taken.created, intakeId: taken.intakeId }; },
    hasPrivateQuestion: (event, hostAccountId) => event.provider === "dingtalk" && event.conversationKind === "direct"
      && event.recipientClientId !== undefined && event.senderCorpId !== undefined && event.senderSubjectKind === "staff"
      && ledger.findPrivateQuestionIntakes({ hostAccountId, connectionId: event.connectionId, sender: {
        clientId: event.recipientClientId, corpId: event.senderCorpId, subjectKind: "staff", subjectId: event.senderId, displayName: event.senderDisplayName,
      } }).length > 0,
  };
}

export interface PrivateTaskIntakeContext {
  event: ChannelEvent;
  images?: readonly RuntimeImageAttachment[];
  /** DingTalk files already stored by the host (Workbench stays text-only). */
  files?: readonly RuntimeFileAttachment[];
  hostAccountId: string;
  installationId: string;
  agentId: string;
  agentRevision: number;
  /** Authenticated receiving DingTalk client id; null when ingress identity cannot be verified. */
  clientId: string | null;
  /** Authenticated receiving robot frozen by ingress; absent metadata stays absent. */
  receiverRobotCode?: string | null | undefined;
  /**
   * The account of the worker that took the message (workbench only). Set by the account worker's own configuration, never
   * from the event; null/undefined (the root process, a root-bearer session) means no signed-in account.
   */
  workbenchAccountId?: string | null | undefined;
  /** The Agent's ACTIVE robot bindings (enabled binding and enabled robot); empty when it has none. */
  robots?: ReadonlyArray<{ binding: Pick<AgentRobotBinding, "bindingId">; robot: Pick<NotifyRobot, "robotId" | "displayName" | "aliases"> }>;
}

export interface ResultRobotDecision { resultRobot: { robotId: string; bindingId: string } | null; resultRobotNote: ResultRobotNote | null }

/**
 * Whether the person's own words ask for the result to go to a bound robot, by the same intent-anchor rules as `robot_push`:
 * a robot named (or aliased) in the text, or a push verb with a group destination word when the Agent has exactly one active
 * binding. Several candidates is `robot_ambiguous` and no active robot at all is `robot_unknown`; the system never guesses.
 * No push words and no robot name: nothing, and no note.
 */
export function decideResultRobot(text: string, robots: NonNullable<PrivateTaskIntakeContext["robots"]>): ResultRobotDecision {
  const none: ResultRobotDecision = { resultRobot: null, resultRobotNote: null };
  const names = robots.map(item => item.robot);
  const anchors = robots.map(item => robotPushIntentAnchor(text, item.robot, names));
  const pick = (index: number): ResultRobotDecision =>
    ({ resultRobot: { robotId: robots[index]!.robot.robotId, bindingId: robots[index]!.binding.bindingId }, resultRobotNote: null });
  const named = anchors.flatMap((anchor, index) => anchor === "robot_name" ? [index] : []);
  if (named.length === 1) return pick(named[0]!);
  if (named.length > 1) return { resultRobot: null, resultRobotNote: "robot_ambiguous" };
  if (robots.length === 0) {
    // Without any active robot the anchor cannot name one; the push words alone still mean the person expects a push.
    const lower = text.toLowerCase();
    const wantsPush = ROBOT_PUSH_VERBS.some(verb => lower.includes(verb)) && ROBOT_PUSH_DESTINATIONS.some(word => lower.includes(word));
    return wantsPush ? { resultRobot: null, resultRobotNote: "robot_unknown" } : none;
  }
  if (!anchors.includes("push_verb")) return none;
  return robots.length === 1 ? pick(0) : { resultRobot: null, resultRobotNote: "robot_ambiguous" };
}

const refuse = (code: PrivateTaskRefusalCode, text: string): PrivateTaskIntakeDecision => ({ action: "refuse", code, text });

function decideWorkbenchIntake(context: PrivateTaskIntakeContext): PrivateTaskIntakeDecision {
  const { event } = context;
  if (!humanTriggeredEvent(event)) return { action: "ignore" };
  const accountId = context.workbenchAccountId;
  if (accountId === undefined || accountId === null || accountId === "") {
    return refuse("private_task_account_required", PRIVATE_TASK_ACCOUNT_REQUIRED_TEXT);
  }
  if (event.messageType !== "text" || (event.attachments ?? []).length > 0 || (context.images?.length ?? 0) > 0 || event.text.trim() === "") {
    return refuse("private_task_text_only", PRIVATE_TASK_TEXT_ONLY_TEXT);
  }
  return {
    action: "submit",
    input: {
      provider: "workbench",
      hostAccountId: context.hostAccountId,
      connectionId: event.connectionId,
      installationId: context.installationId,
      conversationId: event.conversationId,
      conversationKind: "direct",
      messageId: event.transportEventId,
      sender: {
        clientId: event.connectionId,
        corpId: accountId,
        subjectKind: "account",
        subjectId: accountId,
        displayName: event.senderDisplayName,
      },
      agentOwnerId: context.hostAccountId,
      agentId: context.agentId,
      agentRevision: context.agentRevision,
      text: event.text,
    },
  };
}

export function decidePrivateTaskIntake(context: PrivateTaskIntakeContext): PrivateTaskIntakeDecision {
  const { event } = context;
  if (event.provider === "workbench") return decideWorkbenchIntake(context);
  if (event.provider !== "dingtalk") {
    return refuse("private_task_provider_unsupported", PRIVATE_TASK_UNAVAILABLE_TEXT);
  }
  if (!humanTriggeredEvent(event)) return { action: "ignore" };
  if (event.conversationKind === "unknown") {
    return refuse("private_task_conversation_unsupported", PRIVATE_TASK_UNAVAILABLE_TEXT);
  }
  if (event.conversationKind === "group" && !event.mentioned) return { action: "ignore" };
  const imageCount = context.images?.length ?? 0;
  const fileCount = context.files?.length ?? 0;
  const attachments = event.attachments ?? [];
  if ((event.messageType === "image" && imageCount === 0)
    || !["text", "rich_text", "image", "file"].includes(event.messageType)
    || (event.messageType === "file" && fileCount === 0)
    || attachments.some(item => item.kind !== "image" && item.kind !== "file")
    || attachments.filter(item => item.kind === "image").length !== imageCount
    || attachments.filter(item => item.kind === "file").length !== fileCount
    || (event.text.trim() === "" && imageCount === 0 && fileCount === 0)
    || attachments.length !== imageCount + fileCount) {
    return refuse("private_task_text_only", PRIVATE_TASK_TEXT_ONLY_TEXT);
  }
  if (event.senderCorpId === undefined || event.senderSubjectKind === undefined) {
    return refuse("private_task_identity_unavailable", PRIVATE_TASK_IDENTITY_UNAVAILABLE_TEXT);
  }
  if (context.clientId === null || context.clientId.trim() === "") {
    return refuse("private_task_connection_unavailable", PRIVATE_TASK_UNAVAILABLE_TEXT);
  }
  const robot = decideResultRobot(event.text, context.robots ?? []);
  return {
    action: "submit",
    input: {
      provider: "dingtalk",
      ...(typeof context.receiverRobotCode === "string" && context.receiverRobotCode.trim() !== "" ? { ingressRobotCode: context.receiverRobotCode } : {}),
      hostAccountId: context.hostAccountId,
      connectionId: event.connectionId,
      installationId: context.installationId,
      conversationId: event.conversationId,
      conversationKind: event.conversationKind,
      messageId: event.transportEventId,
      sender: {
        clientId: context.clientId,
        corpId: event.senderCorpId,
        subjectKind: event.senderSubjectKind,
        subjectId: event.senderId,
        displayName: event.senderDisplayName,
      },
      agentOwnerId: context.hostAccountId,
      agentId: context.agentId,
      agentRevision: context.agentRevision,
      text: event.text.trim() === "" ? (imageCount === 0 ? "[文件]" : "[图片]") : event.text,
      ...((context.images?.length ?? 0) > 0 ? { images: context.images } : {}),
      ...(fileCount > 0 ? { files: context.files } : {}),
      ...(robot.resultRobot === null ? {} : { resultRobot: robot.resultRobot }),
      ...(robot.resultRobotNote === null ? {} : { resultRobotNote: robot.resultRobotNote }),
    },
  };
}

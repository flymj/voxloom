/**
 * Serve-process side of the channel ledger outbox: sends what the Console-side producer queued, to the target the
 * producer chose, and records only fixed codes in the ledger. The pump never interprets or rewrites the text and
 * never decides who sees it.
 */
import { announcementParts } from "../channels/delivery-limits.ts";
import { createHash, randomUUID } from "node:crypto";
import type { ChannelTaskLedger, ClaimedDelivery, DeliveryKind, IntakeView } from "../accounts/personal-tools/channel-ledger.ts";
import { ChannelSendError, type MessageTarget, type SendReceipt, type FinalizedSend } from "../channels/contracts.ts";
import type { ChannelConnection, OutboundMessage } from "../domain.ts";
import { robotPublicContent, robotPublicPolicy, type RobotPublicPolicy } from "../notify/robot-presentation.ts";
import type { Registry } from "../storage/registry.ts";
import { log, rateLimited } from "../observability/logger.ts";
import { isOnboardingPrivateKey } from "../accounts/personal-tools/registration-help.ts";

export const CONSOLE_UNREACHABLE_TEXT = "执行功能暂时没有响应，你的请求已排队；恢复后会继续处理。";
const BACKOFF_MS = [2_000, 10_000, 30_000, 120_000] as const;
const CLAIM_LIMIT = 10;
const UNREACHABLE_SCAN = 200;

export interface PrivateTaskDeliveryPumpPorts {
  ledger: ChannelTaskLedger;
  hostAccountId: string;
  /** Throws on failure; an error may carry `retryable: boolean` (false fails the delivery at once). */
  send(delivery: ClaimedDelivery, intake: IntakeView): Promise<void>;
  owner?: string;
  now?: () => number;
  pollMs?: number;
  maxAttempts?: number;
  staleAfterMs?: number;
  unreachableAfterMs?: number;
}

/** Fixed, non-retryable robot outcomes; the only error codes a send may put into the ledger besides `send_rejected`. */
export const ROBOT_DELIVERY_CODES = ["robot_binding_inactive", "robot_content_rejected", "robot_session_tainted", "robot_session_unknown"] as const;
export type RobotDeliveryCode = typeof ROBOT_DELIVERY_CODES[number];

export const CHANNEL_DELIVERY_CODES = [...ROBOT_DELIVERY_CODES, "dingtalk_oto_not_allowed"] as const;
export type ChannelDeliveryCode = typeof CHANNEL_DELIVERY_CODES[number];
/** Preserve known diagnostics, never arbitrary provider text or credentials. */
export function channelDeliveryCode(error: unknown): ChannelDeliveryCode | undefined {
  if (error instanceof PrivateTaskSendRejected || error instanceof PrivateTaskSendRetry) return error.code;
  if (error instanceof ChannelSendError && error.diagnosticCode !== undefined &&
    (CHANNEL_DELIVERY_CODES as readonly string[]).includes(error.diagnosticCode)) return error.diagnosticCode as ChannelDeliveryCode;
  return undefined;
}
export class PrivateTaskSendRejected extends Error {
  readonly retryable = false;
  constructor(message: string, readonly code?: ChannelDeliveryCode) { super(message); this.name = "PrivateTaskSendRejected"; }
}

export class PrivateTaskSendRetry extends Error {
  constructor(readonly code?: ChannelDeliveryCode) { super("worker_retry"); this.name = "PrivateTaskSendRetry"; }
}
function rejectionCode(error: unknown): string {
  const code = channelDeliveryCode(error);
  return code !== undefined && (CHANNEL_DELIVERY_CODES as readonly string[]).includes(code) ? code : "send_rejected";
}

export function isRetryableSendError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && (error as { retryable?: unknown }).retryable === false) return false;
  return !(error instanceof ChannelSendError && error.classification === "permanent");
}

/**
 * A failed send that may nevertheless have reached the channel: the request left the process and no definite answer came back
 * (the channel layer sets `outcomeUnknown` on a `ChannelSendError`: a transport error or timeout after dispatch, an unreadable
 * 200, a 5xx). A permanent rejection or a call that provably sent nothing is never unknown.
 */
export function isUnknownOutcomeSendError(error: unknown): boolean {
  return isRetryableSendError(error) && typeof error === "object" && error !== null && (error as { outcomeUnknown?: unknown }).outcomeUnknown === true;
}

/** Appends the unknown-outcome marker to an attempt detail token, keeping the whole within the 120 character token bound. */
function withResendMark(detail: string, resent: number): string {
  if (resent <= 0) return detail;
  const mark = `:resent_after_unknown_${resent}`;
  return detail.slice(0, 120 - mark.length) + mark;
}

export class PrivateTaskDeliveryPump {
  readonly #p: PrivateTaskDeliveryPumpPorts;
  readonly #owner: string;
  readonly #noticed = new Set<string>();
  #timer: ReturnType<typeof setInterval> | null = null;
  #running = false;

  constructor(ports: PrivateTaskDeliveryPumpPorts) {
    this.#p = ports;
    this.#owner = ports.owner ?? `serve:${randomUUID()}`;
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
      const now = (this.#p.now ?? Date.now)();
      this.#noticePass(now);
      // Any owner: a serve process that crashed mid-send had a different random owner, and its rows must not stay
      // stuck. The threshold is far longer than a send, so a row that is still being sent is not released.
      this.#p.ledger.releaseStale(undefined, { staleAfterMs: this.#p.staleAfterMs ?? 120_000 });
      const claimed = this.#p.ledger.claimDeliveries(this.#owner, { hostAccountId: this.#p.hostAccountId, limit: CLAIM_LIMIT, now });
      for (const delivery of claimed) {
        try { await this.#deliver(delivery); } catch { /* settle failed; the stale release re-queues it */ }
      }
    } catch (error) {
      // Repeated failures stay visible: at most one line a minute, not one for the process lifetime.
      if (rateLimited("private_task_delivery_tick_failed", 60_000)) log("warn", "private-task-delivery", "private_task_delivery_tick_failed", { error: error instanceof Error ? error.name : "unknown" });
    } finally { this.#running = false; }
  }

  async #deliver(delivery: ClaimedDelivery): Promise<void> {
    const ledger = this.#p.ledger;
    const intake = ledger.getIntake(delivery.intakeId);
    if (intake === null) return ledger.settleDelivery(this.#owner, delivery.deliveryId, { status: "failed", errorCode: "send_rejected" }, delivery.attempts);
    if (intake.scheduleOrigin) return ledger.settleDelivery(this.#owner, delivery.deliveryId, { status: "failed", errorCode: "schedule_card_only" }, delivery.attempts);
    // A stale release re-queued this row after a send whose outcome is unknown; it is sent again (a lost message is worse
    // than a duplicate) and the attempt record says so. Providers dedupe only sends that carry an idempotency key.
    if (delivery.resentAfterUnknown > 0 && rateLimited("private_task_delivery_resent_after_unknown", 60_000)) {
      log("warn", "private-task-delivery", "private_task_delivery_resent_after_unknown", { deliveryId: delivery.deliveryId, kind: delivery.kind, attempt: delivery.attempts, count: delivery.resentAfterUnknown });
    }
    try {
      assertRegistrationHelpDelivery(delivery, intake);
      // Taint wins: re-read at send time, because the session may have touched personal data after the delivery was queued.
      if ((delivery.targetKind === "robot" && !delivery.dedupeKey.startsWith("publish:")) || delivery.dedupeKey.startsWith('dingtalk-send:')) this.#assertSessionPublic(intake);
      await this.#p.send(delivery, intake);
    } catch (error) {
      const max = this.#p.maxAttempts ?? 5;
      this.#recordAttempt(delivery, error);
      if (!isRetryableSendError(error)) return ledger.settleDelivery(this.#owner, delivery.deliveryId, { status: "failed", errorCode: rejectionCode(error) }, delivery.attempts);
      // No definite answer: the message may be at the channel already. It is still sent again (a lost answer is worse than a
      // duplicate), but the row counts it like a crash-lost send, so the attempt record and the delivery port say so.
      const unknown = isUnknownOutcomeSendError(error) ? { outcomeUnknown: true } : {};
      if (delivery.attempts >= max) return ledger.settleDelivery(this.#owner, delivery.deliveryId, { status: "failed", errorCode: channelDeliveryCode(error) ?? "send_failed", ...unknown }, delivery.attempts);
      const delay = BACKOFF_MS[Math.min(delivery.attempts, BACKOFF_MS.length) - 1]!;
      return ledger.settleDelivery(this.#owner, delivery.deliveryId, { status: "retry", errorCode: channelDeliveryCode(error) ?? "send_failed", nextAttemptAt: (this.#p.now ?? Date.now)() + delay, ...unknown }, delivery.attempts);
    }
    this.#recordAttempt(delivery, null);
    ledger.settleDelivery(this.#owner, delivery.deliveryId, { status: "sent" }, delivery.attempts);
  }

  /** One row per send attempt: the HTTP status and DingTalk's own error code when the adapter reported them. Never throws. */
  #recordAttempt(delivery: ClaimedDelivery, error: unknown): void {
    try {
      const send = error instanceof ChannelSendError ? error : null;
      this.#p.ledger.recordDeliveryAttempt(delivery.deliveryId, {
        attempt: delivery.attempts,
        httpStatus: send?.httpStatus ?? null,
        dingtalkCode: send?.providerCode ?? null,
        errorCode: error === null ? null : channelDeliveryCode(error) ?? (isRetryableSendError(error) ? "send_failed" : "send_rejected"),
        detail: withResendMark(error === null ? "sent" : `${send?.classification ?? (isRetryableSendError(error) ? "retry" : "rejected")}:${error instanceof Error ? error.name : "unknown"}${isUnknownOutcomeSendError(error) ? ":outcome_unknown" : ""}`, delivery.resentAfterUnknown),
      });
    } catch { /* attempt records are diagnostics; they never change the delivery outcome */ }
  }

  #assertSessionPublic(intake: IntakeView): void {
    if (intake.userId === null) throw new PrivateTaskSendRejected("session unknown", "robot_session_unknown");
    let tainted: boolean;
    try {
      const session = this.#p.ledger.openSession({ userId: intake.userId, agentOwnerId: intake.agentOwnerId, agentId: intake.agentId, connectionScope: intake.connectionScope, conversationId: intake.conversationId });
      tainted = session.taintedAt !== null || (intake.requestId !== null && this.#p.ledger.requestUsedKnowledge(intake.userId, intake.requestId));
    } catch { throw new PrivateTaskSendRejected("session unreadable", "robot_session_unknown"); }
    if (tainted) throw new PrivateTaskSendRejected("session tainted", "robot_session_tainted");
  }

  /** Intake nobody has claimed for a while: tell the conversation once that the request is queued. */
  #noticePass(now: number): void {
    const after = this.#p.unreachableAfterMs ?? 30_000;
    for (const intake of this.#p.ledger.listIntake({ limit: UNREACHABLE_SCAN, state: "queued" })) {
      if (intake.scheduleOrigin) continue;
      if (intake.hostAccountId !== this.#p.hostAccountId || intake.receivedAt > now - after || this.#noticed.has(intake.intakeId)) continue;
      try {
        // The dedupe key makes this idempotent across restarts; the set only avoids re-asking every tick.
        this.#p.ledger.enqueueDelivery({ intakeId: intake.intakeId, dedupeKey: "console_unreachable", kind: "notice", audience: "conversation", targetKind: "conversation", text: CONSOLE_UNREACHABLE_TEXT });
        this.#noticed.add(intake.intakeId);
      } catch { /* retried next tick */ }
    }
    if (this.#noticed.size > 1_000) this.#noticed.clear();
  }
}

/**
 * Maps a stored delivery to the channel send target. `conversation` goes to the conversation the intake came from
 * (a direct conversation is the 1:1 chat with the intake's sender); `direct` goes 1:1 to the recipient. An open id
 * cannot be addressed by a proactive 1:1 send, so that is a non-retryable rejection.
 */
export function privateTaskSendTarget(delivery: ClaimedDelivery, intake: IntakeView): MessageTarget {
  assertRegistrationHelpDelivery(delivery, intake);
  assertDingTalkMessageDelivery(delivery, intake);
  const base = { connectionId: delivery.connectionId, conversationId: delivery.conversationId, inboundTransportEventId: `private-task:${delivery.deliveryId}`, replyToMessageId: null, addressing: "conversation" as const,
    ...(isOnboardingPrivateKey(delivery.dedupeKey) || delivery.dedupeKey?.startsWith('dingtalk-send:') ? { expectedDingTalkBot: { clientId: intake.sender.clientId, robotCode: intake.ingressRobotCode! } } : {}),
  };
  // Workbench: the signed-in account's own conversation. The account is the identity; there is no employee to verify.
  if (intake.sender.subjectKind === "account") {
    if (delivery.targetKind === "robot") throw new PrivateTaskSendRejected("no direct recipient");
    return { ...base, conversationKind: "direct", senderId: intake.sender.subjectId };
  }
  if (delivery.targetKind === "conversation" && delivery.conversationKind === "group") return { ...base, conversationKind: "group", senderId: intake.sender.subjectId, senderDisplayName: intake.sender.displayName };
  const to = delivery.targetKind === "direct" ? delivery.recipient : { subjectKind: intake.sender.subjectKind, subjectId: intake.sender.subjectId };
  if (to === null || delivery.targetKind === "robot") throw new PrivateTaskSendRejected("no direct recipient");
  if (to.subjectKind !== "staff") throw new PrivateTaskSendRejected("recipient cannot be addressed");
  return { ...base, conversationKind: "direct", senderId: to.subjectId };
}

export interface RobotAnnouncementInput {
  deliveryId: string; robotId: string; bindingId: string; agentId: string; agentRevision: number; text: string;
}
export type RobotAnnouncementSend = (input: RobotAnnouncementInput) => Promise<void>;

/**
 * Host-code push of a private-task result to a bound group robot, through the announcements path exactly like a routine
 * result (`automation/effects.ts`): a draft targeted at the robot binding, content cleaned with the robot public policy,
 * then confirm. The model never reaches this: the robot and binding were fixed at intake from the person's words.
 *
 * Idempotency: the announcement id and both command ids derive from the delivery id. `createDraft` returns the existing
 * announcement for a repeated command id and `confirm` is only issued while it is still a draft, so a retry after a crash
 * (before or after the confirm) never creates a second announcement and therefore never a second robot message.
 */
export function createRobotAnnouncementSend(ports: { registry: Registry; knownSecrets?: () => readonly string[]; now?: () => number; /** Test seam; defaults to the robot public policy of the Agent revision. */ policyFor?: (subject: { agentId: string; agentRevision: number }) => RobotPublicPolicy }): RobotAnnouncementSend {
  return async (input) => {
    const { registry } = ports;
    const found = registry.notifyRobots().activeRobotsForAgent(input.agentId)
      .find(item => item.robot.robotId === input.robotId && item.binding.bindingId === input.bindingId);
    if (found === undefined) throw new PrivateTaskSendRejected("robot binding inactive", "robot_binding_inactive");
    const agent = registry.getAgentRevision(input.agentId, input.agentRevision);
    if (agent === null) throw new PrivateTaskSendRejected("agent revision unavailable", "robot_binding_inactive");
    const subject = { agentId: input.agentId, agentRevision: input.agentRevision };
    const policy = ports.policyFor?.(subject) ?? robotPublicPolicy(registry, subject, ports.knownSecrets?.() ?? []);
    let title: string; let body: string;
    const baseId = `private-task-${createHash("sha256").update(input.deliveryId).digest("hex").slice(0, 32)}`;
    let parts: { id: string; body: string }[];
    try {
      title = policy.sanitize(`${agent.displayName} · 任务结果`).slice(0, 120).replace(/[\uD800-\uDBFF]$/u, "");
      body = policy.sanitize(input.text);
      if (body.trim() === "") throw new Error("empty");
      parts = announcementParts(baseId, body);
      for (const part of parts) robotPublicContent({ title, body: part.body, links: [], origin: "operator", request: null, agentDisplayName: agent.displayName }, policy);
    } catch { throw new PrivateTaskSendRejected("robot content rejected", "robot_content_rejected"); }
    const store = registry.announcements();
    const now = (ports.now ?? Date.now)();
    const target = { kind: "robot" as const, targetId: `private-task-target:${baseId}`, bindingId: found.binding.bindingId, robotId: input.robotId, displayName: found.robot.displayName };
    for (const part of parts) {
      const created = store.createDraft({
        commandId: `${part.id}:draft`, announcementId: part.id, agentId: input.agentId, agentRevision: input.agentRevision,
        agentDisplayName: agent.displayName, prompt: "私有任务结果", title, body: part.body, targets: [target], now,
      });
      if (created.status === "draft") store.confirm({ commandId: `${part.id}:confirm`, announcementId: part.id, expectedRevision: created.revision, now });
    }
  };
}

/** The `send` port over a channel adapter: plain text exactly as stored. `robot` handles `robot` deliveries. */
export interface PrivateTaskChannelDeliveryPort {
  send(target: MessageTarget, message: OutboundMessage): Promise<SendReceipt>;
  sendFinalized?(input: FinalizedSend): Promise<SendReceipt>;
}
export type PrivateTaskConnectionResolver = (connectionId: string) => Pick<ChannelConnection, "connectionId" | "provider" | "enabled" | "clientId" | "robotCode"> | null;

/** Only the parent-created outbox address may use the captured source bot to send to another employee. */
export function assertDingTalkMessageDelivery(delivery: ClaimedDelivery, intake: IntakeView): void {
  if (!delivery.dedupeKey?.startsWith('dingtalk-send:')) return;
  if (intake.provider !== 'dingtalk' || intake.outcome !== 'task' || !intake.userId || !intake.requestId || !intake.ingressRobotCode
    || intake.sender.subjectKind !== 'staff' || delivery.requestId !== intake.requestId
    || delivery.targetKind !== 'direct' || delivery.audience !== 'public' || delivery.kind !== 'notice' || delivery.robotId !== null
    || delivery.recipient?.subjectKind !== 'staff' || !delivery.recipient.subjectId
    || delivery.hostAccountId !== intake.hostAccountId || delivery.connectionId !== intake.connectionId
    || delivery.conversationId !== intake.conversationId || delivery.conversationKind !== intake.conversationKind) {
    throw new PrivateTaskSendRejected('robot message identity rejected');
  }
}

/** Onboarding is private to the original employee and cannot inherit publishing overrides. */
export function assertRegistrationHelpDelivery(delivery: ClaimedDelivery, intake: IntakeView): void {
  if (!isOnboardingPrivateKey(delivery.dedupeKey)) return;
  const nonempty = (value: unknown) => typeof value === "string" && value.trim().length > 0;
  if (intake.provider !== "dingtalk" || intake.sender?.subjectKind !== "staff"
    || !nonempty(intake.sender.subjectId) || !nonempty(intake.sender.clientId) || !nonempty(intake.sender.corpId) || !nonempty(intake.ingressRobotCode)
    || delivery.targetKind !== "direct" || delivery.audience !== "initiator" || delivery.robotId !== null
    || delivery.recipient?.subjectKind !== "staff" || delivery.recipient.subjectId !== intake.sender.subjectId
    || !nonempty(intake.hostAccountId) || delivery.hostAccountId !== intake.hostAccountId
    || !nonempty(intake.connectionId) || delivery.connectionId !== intake.connectionId
    || !nonempty(intake.conversationId) || delivery.conversationId !== intake.conversationId
    || !["direct", "group"].includes(intake.conversationKind) || delivery.conversationKind !== intake.conversationKind) {
    throw new PrivateTaskSendRejected("onboarding identity rejected");
  }
}

/** Resolve at the last host boundary; absent, unreadable or rotated connections fail closed. */
export function assertRegistrationHelpConnection(delivery: ClaimedDelivery, intake: IntakeView, getConnection?: PrivateTaskConnectionResolver): void {
  assertRegistrationHelpDelivery(delivery, intake);
  assertDingTalkMessageDelivery(delivery, intake);
  if (!isOnboardingPrivateKey(delivery.dedupeKey) && !delivery.dedupeKey?.startsWith('dingtalk-send:')) return;
  try {
    const connection = getConnection?.(intake.connectionId);
    if (connection?.connectionId === intake.connectionId && connection.provider === "dingtalk"
      && connection.enabled === true && connection.clientId === intake.sender.clientId && connection.robotCode === intake.ingressRobotCode) return;
  } catch { /* Never expose registry/provider details. */ }
  throw new PrivateTaskSendRejected("onboarding connection rejected");
}
/**
 * The account worker's own persistence and push for a signed-in user's workbench conversation. A delivery to a workbench account
 * conversation goes here and nowhere else: not the workspace transcript, not memory, not a peer announcement, not a shared room.
 */
export interface WorkbenchPrivateTaskSink {
  deliver(input: {
    deliveryId: string; connectionId: string; conversationId: string; kind: DeliveryKind | null; dedupeKey: string | null;
    requestId: string | null; text: string; cardJson: string | null;
    /** The intake the delivery belongs to, so a sink can tell which execution of a conversation produced it. */
    messageId?: string;
  }): void | Promise<void>;
  /**
   * The live answer preview of a running private task (see `WorkbenchPrivateTasks`). Transient by design: nothing a preview shows
   * is stored, and the stored message that follows always replaces it. A sink without these does not take part in streams.
   */
  handlesConnection?(connectionId: string): boolean;
  startPreview?(input: { streamId: string; connectionId: string; conversationId: string; title: string; content: string }): void;
  updatePreview?(input: { streamId: string; connectionId: string; content: string; final: boolean }): void;
}

export function createChannelDeliverySend(
  channels: PrivateTaskChannelDeliveryPort,
  robot?: RobotAnnouncementSend,
  workbench?: WorkbenchPrivateTaskSink,
  getConnection?: PrivateTaskConnectionResolver,
): PrivateTaskDeliveryPumpPorts["send"] {
  return async (delivery, intake) => {
    assertRegistrationHelpConnection(delivery, intake, getConnection);
    if (intake.sender.subjectKind === "account" && workbench !== undefined) {
      if (delivery.targetKind === "robot") throw new PrivateTaskSendRejected("no direct recipient");
      try {
        await workbench.deliver({ deliveryId: delivery.deliveryId, connectionId: delivery.connectionId, conversationId: delivery.conversationId,
          kind: delivery.kind ?? null, dedupeKey: delivery.dedupeKey ?? null, requestId: delivery.requestId ?? null, text: delivery.text, cardJson: delivery.cardJson ?? null, messageId: intake.messageId });
      } catch (error) {
        if (error instanceof PrivateTaskSendRejected || error instanceof PrivateTaskSendRetry) throw error;
        throw new PrivateTaskSendRetry();
      }
      return;
    }
    if (delivery.targetKind === "robot") {
      const chosen = intake.resultRobot;
      if (robot === undefined || delivery.robotId === null || chosen === null || chosen === undefined || chosen.robotId !== delivery.robotId) {
        throw new PrivateTaskSendRejected("robot binding inactive", "robot_binding_inactive");
      }
      return robot({ deliveryId: delivery.deliveryId, robotId: delivery.robotId, bindingId: chosen.bindingId, agentId: intake.agentId, agentRevision: intake.agentRevision, text: delivery.text });
    }
    const target = privateTaskSendTarget(delivery, intake);
    if (channels.sendFinalized !== undefined) {
      await channels.sendFinalized({ target, idempotencyKey: `private-task:${delivery.deliveryId}`,
        replyToMessageId: target.inboundTransportEventId,
        presentation: { kind: "text", format: "text", text: delivery.text, title: delivery.kind === "result" ? ""
          : delivery.kind === "failure" ? (delivery.text.startsWith("任务已取消。") ? "任务已取消" : "任务未完成")
          : delivery.kind === "question" ? "等待回复"
          : delivery.kind === "approval_needed" ? "等待确认"
          : delivery.kind === "account_needed" ? "等待连接账号"
          : delivery.kind === "status" ? "任务进度" : "任务通知" } });
    } else await channels.send(target, { format: "text", text: delivery.text });
  };
}

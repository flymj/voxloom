import type { ChannelAdapter } from "../channels/contracts.ts";
import { resolveSourceEpoch, sourceEpochSources } from "../knowledge/source-epoch.ts";
import { ChannelSendError } from "../channels/contracts.ts";
import { redactSensitiveText } from "../secrets/credential-store.ts";
import type { Registry } from "../storage/registry.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import type { AgentAnnouncement, AnnouncementTarget, ClaimedAnnouncementDelivery } from "./model.ts";
import { ROBOT_BAN_MS, RobotContentError, sanitizeRobotInline } from "../notify/dingtalk-robot.ts";
import {
  robotPreviewMarkdown,
  robotPublicContent,
  robotPublicPolicy,
  type RobotPublicContent,
  type RobotPublicPolicy,
} from "../notify/robot-presentation.ts";
import type { RobotDeliveryOutcome, RobotDeliverySink } from "../notify/robot-sink.ts";
import { MemoryDigestService } from "../knowledge/memory-digest.ts";

const DEFAULT_POLL_MS = 500;
const GRANT_PRUNE_INTERVAL_MS = 60 * 60_000;
/** Longer than any foreground or coding run; shorter than message retention. */
export const ROBOT_PUSH_GRANT_RETENTION_MS = 14 * 24 * 60 * 60_000;
/** Backoff between attempts to show a requester the confirmation prompt. */
export const CONFIRMATION_PROMPT_RETRY_MS: readonly number[] = Object.freeze([5_000, 15_000, 45_000, 120_000, 300_000]);
/** Lease losses older than this are not announced (for example after an upgrade). */
const LEASE_LOST_NOTICE_WINDOW_MS = 24 * 60 * 60_000;

/** A host message into the requesting conversation, and whether retrying can help. */
type OriginSend =
  | { status: "sent" }
  | { status: "failed"; permanent: boolean; detail: string };

class PermanentOriginError extends Error {}

export class AnnouncementScheduler {
  readonly #registry: Registry;
  readonly #workspaces: Pick<WorkspaceManager, "open">;
  readonly #channels: Pick<ChannelAdapter, "send">;
  readonly #workerId: string;
  readonly #leaseMs: number;
  readonly #maxAttempts: number;
  readonly #pollMs: number;
  readonly #knownSecrets: () => readonly string[];
  readonly #robots: Pick<RobotDeliverySink, "deliver"> | null;
  readonly #random: () => number;
  readonly #clock: () => number;
  readonly #scheduledTasks: {
    tick(now?: number): Promise<void>;
    validateDelivery(announcement: AgentAnnouncement): string | null;
  } | undefined;
  /** M5: pre-delivery checks and delivery bookkeeping for `memory_digest` announcements. */
  readonly #memoryDigests: MemoryDigestService;
  /** In-memory backoff for confirmation prompts that could not be shown yet. */
  readonly #promptRetries = new Map<string, { failures: number; nextAt: number }>();
  #timer: ReturnType<typeof setInterval> | null = null;
  #queue: Promise<boolean> = Promise.resolve(false);
  #pending = 0;
  #lastGrantPrune = 0;

  constructor(options: {
    registry: Registry;
    workspaces: Pick<WorkspaceManager, "open">;
    channels: Pick<ChannelAdapter, "send">;
    workerId: string;
    leaseMs: number;
    maxAttempts: number;
    pollMs?: number;
    knownSecrets?: () => readonly string[];
    /** Robot delivery sink; without it robot targets dead-letter as unavailable. */
    robots?: Pick<RobotDeliverySink, "deliver">;
    random?: () => number;
    /** Wall clock for ticks started without an explicit time. */
    clock?: () => number;
    /** Standing schedules use the same outbox, without granting tools to timer Runs. */
    scheduledTasks?: {
      tick(now?: number): Promise<void>;
      validateDelivery(announcement: AgentAnnouncement): string | null;
    };
  }) {
    if (options.workerId.trim() === "") throw new Error("announcement worker is required");
    if (!Number.isSafeInteger(options.leaseMs) || options.leaseMs < 1) {
      throw new Error("announcement lease must be a positive integer");
    }
    if (!Number.isSafeInteger(options.maxAttempts) || options.maxAttempts < 1) {
      throw new Error("announcement max attempts must be a positive integer");
    }
    const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    if (!Number.isSafeInteger(pollMs) || pollMs < 1) {
      throw new Error("announcement poll interval must be a positive integer");
    }
    this.#registry = options.registry;
    this.#workspaces = options.workspaces;
    this.#channels = options.channels;
    this.#workerId = options.workerId;
    this.#leaseMs = options.leaseMs;
    this.#maxAttempts = options.maxAttempts;
    this.#pollMs = pollMs;
    this.#knownSecrets = options.knownSecrets ?? (() => []);
    this.#robots = options.robots ?? null;
    this.#random = options.random ?? Math.random;
    this.#clock = options.clock ?? Date.now;
    this.#scheduledTasks = options.scheduledTasks;
    this.#memoryDigests = new MemoryDigestService(options.registry, options.workspaces);
  }

  start(): void {
    if (this.#timer !== null) return;
    this.#timer = setInterval(() => {
      // Never pile ticks up behind a slow send: each queued tick would claim
      // with a stale clock and under-count the robot rate window.
      if (this.#pending > 0) return;
      void this.tick().catch(() => false);
    }, this.#pollMs);
    this.#timer.unref?.();
  }

  /**
   * Runs one scheduling step. Without an explicit time the clock is read when
   * the step actually starts, not when it was queued.
   */
  tick(now?: number): Promise<boolean> {
    if (now !== undefined && (!Number.isSafeInteger(now) || now < 0)) {
      throw new Error("announcement scheduler time is invalid");
    }
    this.#pending += 1;
    const work = this.#queue.then(async () => await this.#tickOnce(now ?? this.#clock(), now === undefined))
      .finally(() => { this.#pending -= 1; });
    this.#queue = work.catch(() => false);
    return work;
  }

  async stop(): Promise<void> {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    await this.#queue;
  }

  /**
   * `live` ticks read the clock again after every step that awaits the
   * network, so a slow prompt or notice never makes the claim (its lease and
   * its slot in the robot rate window) start in the past.
   */
  async #tickOnce(startedAt: number, live: boolean): Promise<boolean> {
    const at = (floor: number) => live ? Math.max(floor, this.#clock()) : floor;
    const store = this.#registry.announcements();
    try {
      await this.#scheduledTasks?.tick(live ? undefined : startedAt);
    } catch {
      // Retry schedule bookkeeping on the next tick; it must not starve
      // ordinary conversation and robot announcements.
    }
    const expired = store.expireRequests(at(startedAt));
    const prompted = await this.#promptConfirmations(at(startedAt));
    const noticed = await this.#noticeLostLeases(at(startedAt));
    const now = at(startedAt);
    if (now - this.#lastGrantPrune >= GRANT_PRUNE_INTERVAL_MS) {
      this.#lastGrantPrune = now;
      this.#registry.notifyRobots().pruneGrants(now - ROBOT_PUSH_GRANT_RETENTION_MS);
    }
    const claimed = store.claimDelivery({
      workerId: this.#workerId,
      leaseMs: this.#leaseMs,
      now,
    });
    if (claimed === null) {
      const pendingMemory = store.nextUnretainedDelivery();
      if (pendingMemory === null) return expired > 0 || prompted > 0 || noticed > 0;
      this.#retainMemory(pendingMemory, now);
      return true;
    }
    if (claimed.announcement.origin === "memory_digest") {
      // M5 "投递前校验": mode, binding epoch, installation state, and every
      // listed entry. A refused digest is cancelled, never sent.
      let decision: ReturnType<MemoryDigestService["validateDelivery"]>;
      try {
        decision = this.#memoryDigests.validateDelivery(claimed.announcement, now);
      } catch (error) {
        store.settleDelivery({
          announcementId: claimed.announcement.announcementId, targetId: claimed.target.targetId,
          workerId: this.#workerId, outcome: "transient_failure", providerMessageId: "",
          error: this.#detail(`memory digest validation failed: ${error instanceof Error ? error.message : String(error)}`), now: at(now),
        });
        return true;
      }
      if (!decision.deliver && decision.retry === true) {
        // Not settled in the workspace yet: try again later, never cancel.
        store.settleDelivery({
          announcementId: claimed.announcement.announcementId, targetId: claimed.target.targetId,
          workerId: this.#workerId, outcome: "transient_failure", providerMessageId: "",
          error: "memory digest awaiting workspace settle", now: at(now),
        });
        return true;
      }
      if (!decision.deliver) {
        store.cancelDigest({ commandId: `digest-cancel:${claimed.announcement.announcementId}`,
          announcementId: claimed.announcement.announcementId, reason: decision.reason, now: at(now) });
        this.#memoryDigests.afterCancel(claimed.announcement, at(now));
        return true;
      }
    }
    let scheduleRefusal: string | null = null;
    try { scheduleRefusal = this.#scheduledTasks?.validateDelivery(claimed.announcement) ?? null; }
    catch { scheduleRefusal = "Unable to validate the standing schedule delivery authority."; }
    if (scheduleRefusal !== null) {
      store.settleDelivery({
        announcementId: claimed.announcement.announcementId, targetId: claimed.target.targetId,
        workerId: this.#workerId, outcome: "permanent_failure", providerMessageId: "",
        error: this.#detail(scheduleRefusal), now: at(now),
      });
      return true;
    }
    if (claimed.target.kind === "robot") {
      await this.#deliverRobot(claimed.announcement, claimed.target, now, at);
      return true;
    }
    const { announcement, target } = claimed;
    try {
      const installation = this.#registry.getInstallation(target.installationId);
      if (
        installation === null || !installation.enabled ||
        installation.agentId !== announcement.agentId ||
        installation.connectionId !== target.connectionId ||
        installation.conversationId !== target.conversationId
      ) {
        throw new ChannelSendError(
          "permanent",
          "announcement target is no longer active",
        );
      }
      const receipt = await this.#channels.send({
        connectionId: target.connectionId,
        conversationId: target.conversationId,
        conversationKind: target.conversationKind,
        senderId: target.senderId,
        inboundTransportEventId:
          `announcement:${announcement.announcementId}:${target.targetId}`,
        replyToMessageId: null,
      }, {
        format: "markdown",
        text: this.#publicBody(announcement),
      });
      store.settleDelivery({
        announcementId: announcement.announcementId,
        targetId: target.targetId,
        workerId: this.#workerId,
        outcome: "delivered",
        providerMessageId: receipt.providerMessageId,
        error: "",
        now,
      });
      this.#retainMemory({ announcement, target }, now);
    } catch (error) {
      const detail = this.#detail(error instanceof Error ? error.message : "announcement delivery failed");
      const permanent =
        (error instanceof ChannelSendError && error.classification === "permanent") ||
        target.attemptCount >= this.#maxAttempts;
      store.settleDelivery({
        announcementId: announcement.announcementId,
        targetId: target.targetId,
        workerId: this.#workerId,
        outcome: permanent ? "permanent_failure" : "transient_failure",
        providerMessageId: "",
        error: detail,
        now,
      });
    }
    return true;
  }

  #detail(message: string): string {
    return redactSensitiveText(message, this.#knownSecrets()).slice(0, 4_000) || "announcement delivery failed";
  }

  async #deliverRobot(
    announcement: AgentAnnouncement,
    target: Extract<AnnouncementTarget, { kind: "robot" }>,
    claimedAt: number,
    at: (floor: number) => number,
  ): Promise<void> {
    const store = this.#registry.announcements();
    const robots = this.#registry.notifyRobots();
    let outcome: RobotDeliveryOutcome;
    let content: RobotPublicContent | null = null;
    try {
      content = robotPublicContent(announcement, this.#policy(announcement));
    } catch (error) {
      // Nothing was sent: content that can never be public fails the
      // message; any other preparation error is safe to retry.
      outcome = error instanceof RobotContentError
        ? { kind: "message_rejected", errcode: 0, message: error.message }
        : { kind: "transient", errcode: -1, message: error instanceof Error ? error.message : "robot content preparation failed" };
    }
    if (content !== null) {
      try {
        outcome = this.#robots === null
          ? { kind: "unavailable", message: "robot delivery is not available in this process" }
          : await this.#robots.deliver({
            announcement,
            bindingId: target.bindingId,
            robotId: target.robotId,
            content,
            now: claimedAt,
          });
      } catch (error) {
        // The sink reports every pre-send failure itself; anything thrown out
        // of it may have happened after the request left, so it is never
        // retried automatically.
        outcome = { kind: "outcome_unknown", message: error instanceof Error ? error.message : "robot delivery failed" };
      }
    }
    const now = at(claimedAt);
    const settle = (
      kind: "delivered" | "transient_failure" | "permanent_failure" | "throttled",
      error: string,
      availableAt?: number,
    ) => store.settleDelivery({
      announcementId: announcement.announcementId,
      targetId: target.targetId,
      workerId: this.#workerId,
      outcome: kind,
      providerMessageId: kind === "delivered" ? `robot:${target.robotId}:${claimedAt}` : "",
      error: kind === "delivered" ? "" : this.#detail(error),
      ...(availableAt === undefined ? {} : { availableAt }),
      now,
    });
    const result = outcome!;
    if (result.kind === "delivered") {
      settle("delivered", "");
      robots.markRobotDelivered(target.robotId, now);
      this.#retainMemory({ announcement, target: { ...target, status: "delivered" } }, now);
      return;
    }
    if (result.kind === "throttled") {
      // DingTalk's ten-minute ban: pause every row for this robot, refund the attempt.
      const until = now + ROBOT_BAN_MS + Math.floor(this.#random() * 60_000);
      robots.blockRobot(target.robotId, until, now);
      settle("throttled", result.message, until);
      return;
    }
    if (result.kind === "transient") {
      const permanent = target.attemptCount >= this.#maxAttempts;
      settle(permanent ? "permanent_failure" : "transient_failure", result.message);
      if (permanent) await this.#noticeOrigin(announcement, target, result.message, now);
      return;
    }
    if (result.kind === "robot_rejected") robots.suspendRobot(target.robotId, this.#detail(result.message), now, result.generation);
    const reason = result.kind === "outcome_unknown"
      ? `outcome_unknown: ${result.message}（可能已送达，未自动重发；如确认未收到可手动重试）`
      : result.message;
    settle("permanent_failure", reason);
    await this.#noticeOrigin(announcement, target, reason, now);
  }

  /** Sends a host-authored message into the requesting conversation. */
  async #sendToOrigin(announcement: AgentAnnouncement, transportId: string, text: string): Promise<OriginSend> {
    const request = announcement.request;
    if (request === null) return { status: "failed", permanent: true, detail: "no requester" };
    try {
      const installation = this.#registry.getInstallation(request.installationId);
      if (installation === null || !installation.enabled) throw new PermanentOriginError("origin conversation is unavailable");
      const inbox = this.#registry.latestConversationInbox(installation.connectionId, installation.conversationId);
      if (inbox === null) throw new PermanentOriginError("origin conversation has no inbound context");
      const kind = inbox.event.conversationKind;
      if (kind !== "group" && kind !== "direct") throw new PermanentOriginError("origin conversation kind is unknown");
      // Chat (Aerie push intent): the text goes to the requester alone as a
      // host notice on the originating run, never into the room transcript.
      const chat = installation.provider === "chat";
      await this.#channels.send({
        connectionId: installation.connectionId,
        conversationId: installation.conversationId,
        conversationKind: kind,
        senderId: chat ? request.senderId : inbox.event.senderId,
        inboundTransportEventId: chat ? request.sourceId : transportId,
        replyToMessageId: null,
      }, { format: "markdown", text, ...(chat ? { audience: "requester_notice" as const } : {}) });
      return { status: "sent" };
    } catch (error) {
      const permanent = error instanceof PermanentOriginError ||
        (error instanceof ChannelSendError && error.classification === "permanent");
      return { status: "failed", permanent, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * The host, not the model, shows the requester the exact queued content and
   * the confirmation code, so a manipulated Agent cannot get a different
   * message confirmed than the one that will be sent. A prompt counts as
   * shown only once it was sent: a transient failure is retried with backoff
   * (the draft stays confirmable meanwhile); a permanent one, or running out
   * of retries, is recorded so the draft simply expires.
   */
  async #promptConfirmations(now: number): Promise<number> {
    const store = this.#registry.announcements();
    const waiting = store.pendingConfirmationPrompts(now, 50);
    const waitingIds = new Set(waiting.map((announcement) => announcement.announcementId));
    for (const id of this.#promptRetries.keys()) if (!waitingIds.has(id)) this.#promptRetries.delete(id);
    const pending = waiting
      .filter((announcement) => (this.#promptRetries.get(announcement.announcementId)?.nextAt ?? 0) <= now)
      .slice(0, 5);
    for (const announcement of pending) {
      const request = announcement.request!;
      const target = announcement.targets[0];
      const robot = target?.displayName ?? "群机器人";
      const minutes = request.expiresAt === null ? 30 : Math.max(1, Math.round((request.expiresAt - now) / 60_000));
      const policy = this.#policy(announcement);
      const plain = (value: string) => sanitizeRobotInline(policy.sanitize(value));
      let preview: string;
      try {
        preview = robotPreviewMarkdown(robotPublicContent(announcement, policy));
      } catch (error) {
        if (!(error instanceof RobotContentError)) throw error;
        // Content that can never be sent is not offered for confirmation.
        const outcome = await this.#sendToOrigin(
          announcement,
          `announcement-confirm:${announcement.announcementId}`,
          `「${plain(announcement.agentDisplayName)}」请求推送到群机器人「${plain(robot)}」的内容不符合外发规则：${this.#detail(error.message)}。本次不会发送，请调整内容后重新请求。`,
        );
        this.#recordPrompt(announcement.announcementId, `rejected: ${error.message}; notice ${outcome.status}`, now);
        continue;
      }
      const requester = plain(request.displayName) || plain(request.senderId) || "会话成员";
      const text = [
        `「${plain(announcement.agentDisplayName)}」请求推送到群机器人「${plain(robot)}」（由 ${requester} 发起），群里将收到以下内容：`,
        "",
        preview,
        "",
        `发起人确认发送请回复：确认推送 ${request.confirmCode}`,
        `取消请回复：取消推送 ${request.confirmCode}（${minutes} 分钟内有效）`,
      ].join("\n");
      const outcome = await this.#sendToOrigin(announcement, `announcement-confirm:${announcement.announcementId}`, text);
      if (outcome.status === "sent") {
        this.#promptRetries.delete(announcement.announcementId);
        this.#recordPrompt(announcement.announcementId, "sent", now);
        continue;
      }
      const failures = (this.#promptRetries.get(announcement.announcementId)?.failures ?? 0) + 1;
      if (outcome.permanent || failures > CONFIRMATION_PROMPT_RETRY_MS.length) {
        this.#promptRetries.delete(announcement.announcementId);
        this.#recordPrompt(announcement.announcementId, `failed: ${outcome.detail}`, now);
        continue;
      }
      this.#promptRetries.set(announcement.announcementId, {
        failures,
        nextAt: now + CONFIRMATION_PROMPT_RETRY_MS[failures - 1]!,
      });
    }
    return pending.length;
  }

  #recordPrompt(announcementId: string, outcome: string, now: number): void {
    try {
      this.#registry.announcements().recordConfirmationPrompt({ announcementId, outcome: this.#detail(outcome), now });
    } catch {
      // Recorded on the next tick at the latest; the send itself is idempotent per transport id.
    }
  }

  /** Tells requesters about pushes crash recovery could not settle (lease lost mid-send). */
  async #noticeLostLeases(now: number): Promise<number> {
    const lost = this.#registry.announcements().pendingLeaseLostNotices(Math.max(0, now - LEASE_LOST_NOTICE_WINDOW_MS));
    for (const item of lost) {
      await this.#noticeOrigin(item.announcement, { ...item.target, attemptCount: item.attempt }, item.reason, now);
    }
    return lost.length;
  }

  /** Best-effort failure notice in the requester's conversation (Agent requests only). */
  async #noticeOrigin(
    announcement: AgentAnnouncement,
    target: Extract<AnnouncementTarget, { kind: "robot" }>,
    reason: string,
    now: number,
  ): Promise<void> {
    if (announcement.origin !== "agent_request" || announcement.request === null) return;
    const outcome = await this.#sendToOrigin(
      announcement,
      `announcement-notice:${announcement.announcementId}:${target.targetId}:${target.attemptCount}`,
      `推送到群机器人「${target.displayName}」失败：${this.#detail(reason).slice(0, 300)}`,
    );
    try {
      this.#registry.announcements().recordOriginNotice({
        announcementId: announcement.announcementId,
        targetId: target.targetId,
        attempt: target.attemptCount,
        outcome: this.#detail(outcome.status === "sent" ? "sent" : `failed: ${outcome.detail}`),
        now,
      });
    } catch {
      // The notice is advisory; the delivery outcome is already durable.
    }
  }

  #policy(announcement: AgentAnnouncement): RobotPublicPolicy {
    return robotPublicPolicy(this.#registry, announcement, this.#knownSecrets());
  }

  #publicBody(announcement: AgentAnnouncement): string {
    return this.#publicText(announcement, announcement.body);
  }

  #publicText(announcement: AgentAnnouncement, value: string): string {
    return this.#policy(announcement).sanitize(value);
  }

  #retainMemory(
    delivery: ClaimedAnnouncementDelivery,
    now: number,
  ): void {
    try {
      const { announcement, target } = delivery;
      if (target.kind === "robot") {
        // A robot has no workspace. Agent-requested pushes are remembered in
        // the requesting conversation so the Agent knows what it pushed.
        const request = announcement.request;
        const installation = announcement.origin === "agent_request" && request !== null
          ? this.#registry.getInstallation(request.installationId)
          : null;
        if (installation !== null && request !== null) {
          const store = this.#workspaces.open(installation);
          this.#workspaces.open(installation).retainAnnouncementMessage({
            announcementId: announcement.announcementId,
            targetId: target.targetId,
            agentId: announcement.agentId,
            agentDisplayName: announcement.agentDisplayName,
            text: `[已推送到群机器人「${target.displayName}」] ${this.#publicText(announcement, announcement.title)}\n\n${this.#publicBody(announcement)}`,
            recordedAt: now,
            // L6: the text came from the requesting Run; use its frozen epoch.
            sourceForgetEpoch: resolveSourceEpoch(sourceEpochSources(this.#registry, store), installation.installationId, request.sourceRunId),
          });
        }
      } else {
        const installation = this.#registry.getInstallation(target.installationId);
        if (installation === null) return;
        const store = this.#workspaces.open(installation);
        if (announcement.origin === "memory_digest") {
          // M5 (Codex B1): the copy carries the listed IDs (C5) and is kept
          // only if no listed entry was forgotten meanwhile, checked in the
          // same workspace transaction that writes it; never an epoch label.
          const digestRefs = this.#memoryDigests.delivered(announcement, now);
          if (digestRefs !== null) store.retainDigestAnnouncementMessage({
            announcementId: announcement.announcementId,
            targetId: target.targetId,
            agentId: announcement.agentId,
            agentDisplayName: announcement.agentDisplayName,
            text: this.#publicBody(announcement),
            recordedAt: now,
            candidateIds: digestRefs,
          });
        } else {
          store.retainAnnouncementMessage({
            announcementId: announcement.announcementId,
            targetId: target.targetId,
            agentId: announcement.agentId,
            agentDisplayName: announcement.agentDisplayName,
            text: this.#publicBody(announcement),
            recordedAt: now,
            // Operator broadcasts are operator-approved text, not a Run output.
            sourceForgetEpoch: announcement.origin === "operator" ? store.memory().forgetEpoch() : null,
          });
        }
      }
      this.#registry.announcements().markMemoryRetained({
        announcementId: announcement.announcementId,
        targetId: target.targetId,
        now,
      });
    } catch {
      // Delivery is already durable. A later scheduler tick retries only the
      // idempotent memory projection and never sends the provider message again.
    }
  }
}

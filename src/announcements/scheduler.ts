import type { ChannelAdapter } from "../channels/contracts.ts";
import { ChannelSendError } from "../channels/contracts.ts";
import { machinePathRoots } from "../config/paths.ts";
import { PublicPathPolicy } from "../presentation/public-path-policy.ts";
import { redactSensitiveText } from "../secrets/credential-store.ts";
import type { Registry } from "../storage/registry.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import type { AgentAnnouncement, AnnouncementTarget, ClaimedAnnouncementDelivery } from "./model.ts";
import { ROBOT_BAN_MS } from "../notify/dingtalk-robot.ts";
import type { RobotDeliveryOutcome, RobotDeliverySink } from "../notify/robot-sink.ts";

const DEFAULT_POLL_MS = 500;
const GRANT_PRUNE_INTERVAL_MS = 60 * 60_000;
/** Longer than any foreground or coding run; shorter than message retention. */
export const ROBOT_PUSH_GRANT_RETENTION_MS = 14 * 24 * 60 * 60_000;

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
    const work = this.#queue.then(async () => await this.#tickOnce(now ?? Date.now()))
      .finally(() => { this.#pending -= 1; });
    this.#queue = work.catch(() => false);
    return work;
  }

  async stop(): Promise<void> {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    await this.#queue;
  }

  async #tickOnce(now: number): Promise<boolean> {
    const store = this.#registry.announcements();
    const expired = store.expireRequests(now);
    const prompted = await this.#promptConfirmations(now);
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
      if (pendingMemory === null) return expired > 0 || prompted > 0;
      this.#retainMemory(pendingMemory, now);
      return true;
    }
    if (claimed.target.kind === "robot") {
      await this.#deliverRobot(claimed.announcement, claimed.target, now);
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
    now: number,
  ): Promise<void> {
    const store = this.#registry.announcements();
    const robots = this.#registry.notifyRobots();
    let outcome: RobotDeliveryOutcome;
    try {
      outcome = this.#robots === null
        ? { kind: "unavailable", message: "robot delivery is not available in this process" }
        : await this.#robots.deliver({
          announcement,
          bindingId: target.bindingId,
          robotId: target.robotId,
          publicBody: this.#publicBody(announcement),
          publicTitle: this.#publicText(announcement, announcement.title),
          now,
        });
    } catch (error) {
      outcome = { kind: "transient", errcode: -1, message: error instanceof Error ? error.message : "robot delivery failed" };
    }
    const settle = (
      kind: "delivered" | "transient_failure" | "permanent_failure" | "throttled",
      error: string,
      availableAt?: number,
    ) => store.settleDelivery({
      announcementId: announcement.announcementId,
      targetId: target.targetId,
      workerId: this.#workerId,
      outcome: kind,
      providerMessageId: kind === "delivered" ? `robot:${target.robotId}:${now}` : "",
      error: kind === "delivered" ? "" : this.#detail(error),
      ...(availableAt === undefined ? {} : { availableAt }),
      now,
    });
    if (outcome.kind === "delivered") {
      settle("delivered", "");
      robots.markRobotDelivered(target.robotId, now);
      this.#retainMemory({ announcement, target: { ...target, status: "delivered" } }, now);
      return;
    }
    if (outcome.kind === "throttled") {
      // DingTalk's ten-minute ban: pause every row for this robot, refund the attempt.
      const until = now + ROBOT_BAN_MS + Math.floor(this.#random() * 60_000);
      robots.blockRobot(target.robotId, until, now);
      settle("throttled", outcome.message, until);
      return;
    }
    if (outcome.kind === "transient") {
      const permanent = target.attemptCount >= this.#maxAttempts;
      settle(permanent ? "permanent_failure" : "transient_failure", outcome.message);
      if (permanent) await this.#noticeOrigin(announcement, target, outcome.message, now);
      return;
    }
    if (outcome.kind === "robot_rejected") robots.suspendRobot(target.robotId, this.#detail(outcome.message), now, outcome.generation);
    const reason = outcome.kind === "outcome_unknown"
      ? `outcome_unknown: ${outcome.message}（可能已送达，未自动重发；如确认未收到可手动重试）`
      : outcome.message;
    settle("permanent_failure", reason);
    await this.#noticeOrigin(announcement, target, reason, now);
  }

  /** Sends a host-authored message into the requesting conversation. */
  async #sendToOrigin(announcement: AgentAnnouncement, transportId: string, text: string): Promise<string> {
    const request = announcement.request;
    if (request === null) return "failed: no requester";
    try {
      const installation = this.#registry.getInstallation(request.installationId);
      if (installation === null || !installation.enabled) throw new Error("origin conversation is unavailable");
      const inbox = this.#registry.latestConversationInbox(installation.connectionId, installation.conversationId);
      if (inbox === null) throw new Error("origin conversation has no inbound context");
      const kind = inbox.event.conversationKind;
      if (kind !== "group" && kind !== "direct") throw new Error("origin conversation kind is unknown");
      await this.#channels.send({
        connectionId: installation.connectionId,
        conversationId: installation.conversationId,
        conversationKind: kind,
        senderId: inbox.event.senderId,
        inboundTransportEventId: transportId,
        replyToMessageId: null,
      }, { format: "markdown", text });
      return "sent";
    } catch (error) {
      return `failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  /**
   * The host, not the model, shows the requester the exact queued content and
   * the confirmation code, so a manipulated Agent cannot get a different
   * message confirmed than the one that will be sent.
   */
  async #promptConfirmations(now: number): Promise<number> {
    const store = this.#registry.announcements();
    const pending = store.pendingConfirmationPrompts(now);
    for (const announcement of pending) {
      const request = announcement.request!;
      const target = announcement.targets[0];
      const robot = target?.displayName ?? "群机器人";
      const links = announcement.links.map((link) => `- [${link.title}](${link.url})`).join("\n");
      const minutes = request.expiresAt === null ? 30 : Math.max(1, Math.round((request.expiresAt - now) / 60_000));
      const text = [
        `「${announcement.agentDisplayName}」请求推送到群机器人「${robot}」（由 ${request.displayName || request.senderId} 发起），将发送以下内容：`,
        "",
        `**${this.#publicText(announcement, announcement.title)}**`,
        "",
        this.#publicBody(announcement),
        ...(links === "" ? [] : ["", links]),
        "",
        `发起人确认发送请回复：确认推送 ${request.confirmCode}`,
        `取消请回复：取消推送 ${request.confirmCode}（${minutes} 分钟内有效）`,
      ].join("\n");
      const outcome = await this.#sendToOrigin(announcement, `announcement-confirm:${announcement.announcementId}`, text);
      try {
        store.recordConfirmationPrompt({ announcementId: announcement.announcementId, outcome: this.#detail(outcome), now });
      } catch {
        // Recorded on the next tick at the latest; the send itself is idempotent per transport id.
      }
    }
    return pending.length;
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
        outcome: this.#detail(outcome),
        now,
      });
    } catch {
      // The notice is advisory; the delivery outcome is already durable.
    }
  }

  #publicBody(announcement: AgentAnnouncement): string {
    return this.#publicText(announcement, announcement.body);
  }

  #publicText(announcement: AgentAnnouncement, value: string): string {
    const agent = this.#registry.getAgentRevision(
      announcement.agentId,
      announcement.agentRevision,
    );
    return new PublicPathPolicy({
      systemRoots: machinePathRoots(this.#registry),
      knownSecrets: this.#knownSecrets(),
      discloseCodePaths: agent?.discloseCodePaths ?? false,
      allowedPathLiterals: [],
    }).sanitize(value);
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
        if (installation !== null) {
          this.#workspaces.open(installation).retainAnnouncementMessage({
            announcementId: announcement.announcementId,
            targetId: target.targetId,
            agentId: announcement.agentId,
            agentDisplayName: announcement.agentDisplayName,
            text: `[已推送到群机器人「${target.displayName}」] ${announcement.title}\n\n${this.#publicBody(announcement)}`,
            recordedAt: now,
          });
        }
      } else {
        const installation = this.#registry.getInstallation(target.installationId);
        if (installation === null) return;
        this.#workspaces.open(installation).retainAnnouncementMessage({
          announcementId: announcement.announcementId,
          targetId: target.targetId,
          agentId: announcement.agentId,
          agentDisplayName: announcement.agentDisplayName,
          text: this.#publicBody(announcement),
          recordedAt: now,
        });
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

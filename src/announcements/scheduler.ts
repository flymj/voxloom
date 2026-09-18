import type { ChannelAdapter } from "../channels/contracts.ts";
import { ChannelSendError } from "../channels/contracts.ts";
import { machinePathRoots } from "../config/paths.ts";
import { PublicPathPolicy } from "../presentation/public-path-policy.ts";
import { redactSensitiveText } from "../secrets/credential-store.ts";
import type { Registry } from "../storage/registry.ts";
import type { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import type { AgentAnnouncement, ClaimedAnnouncementDelivery } from "./model.ts";

const DEFAULT_POLL_MS = 500;

export class AnnouncementScheduler {
  readonly #registry: Registry;
  readonly #workspaces: Pick<WorkspaceManager, "open">;
  readonly #channels: Pick<ChannelAdapter, "send">;
  readonly #workerId: string;
  readonly #leaseMs: number;
  readonly #maxAttempts: number;
  readonly #pollMs: number;
  readonly #knownSecrets: () => readonly string[];
  #timer: ReturnType<typeof setInterval> | null = null;
  #queue: Promise<boolean> = Promise.resolve(false);

  constructor(options: {
    registry: Registry;
    workspaces: Pick<WorkspaceManager, "open">;
    channels: Pick<ChannelAdapter, "send">;
    workerId: string;
    leaseMs: number;
    maxAttempts: number;
    pollMs?: number;
    knownSecrets?: () => readonly string[];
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
  }

  start(): void {
    if (this.#timer !== null) return;
    this.#timer = setInterval(() => {
      void this.tick().catch(() => false);
    }, this.#pollMs);
    this.#timer.unref?.();
  }

  tick(now = Date.now()): Promise<boolean> {
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new Error("announcement scheduler time is invalid");
    }
    const work = this.#queue.then(async () => await this.#tickOnce(now));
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
    const claimed = store.claimDelivery({
      workerId: this.#workerId,
      leaseMs: this.#leaseMs,
      now,
    });
    if (claimed === null) {
      const pendingMemory = store.nextUnretainedDelivery();
      if (pendingMemory === null) return false;
      this.#retainMemory(pendingMemory, now);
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
      const detail = redactSensitiveText(
        error instanceof Error ? error.message : "announcement delivery failed",
        this.#knownSecrets(),
      ).slice(0, 4_000) || "announcement delivery failed";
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

  #publicBody(announcement: AgentAnnouncement): string {
    const agent = this.#registry.getAgentRevision(
      announcement.agentId,
      announcement.agentRevision,
    );
    return new PublicPathPolicy({
      systemRoots: machinePathRoots(this.#registry),
      knownSecrets: this.#knownSecrets(),
      discloseCodePaths: agent?.discloseCodePaths ?? false,
      allowedPathLiterals: [],
    }).sanitize(announcement.body);
  }

  #retainMemory(
    delivery: ClaimedAnnouncementDelivery,
    now: number,
  ): void {
    try {
      const installation = this.#registry.getInstallation(
        delivery.target.installationId,
      );
      if (installation === null) return;
      this.#workspaces.open(installation).retainAnnouncementMessage({
        announcementId: delivery.announcement.announcementId,
        targetId: delivery.target.targetId,
        agentId: delivery.announcement.agentId,
        agentDisplayName: delivery.announcement.agentDisplayName,
        text: this.#publicBody(delivery.announcement),
        recordedAt: now,
      });
      this.#registry.announcements().markMemoryRetained({
        announcementId: delivery.announcement.announcementId,
        targetId: delivery.target.targetId,
        now,
      });
    } catch {
      // Delivery is already durable. A later scheduler tick retries only the
      // idempotent memory projection and never sends the provider message again.
    }
  }
}

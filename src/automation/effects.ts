import type { ChannelAdapter } from "../channels/contracts.ts";
import { ChannelSendError } from "../channels/contracts.ts";
import type { AgentAnnouncement, AnnouncementTargetSnapshot } from "../announcements/model.ts";
import type { Registry } from "../storage/registry.ts";
import { robotPublicPolicy } from "../notify/robot-presentation.ts";
import { redactSensitiveText } from "../secrets/credential-store.ts";
import type { AutomationJob, RoutineRequest } from "./model.ts";
import { routineConfirmationText } from "./routine-commands.ts";
import { recordRoutineDelivery, type DeliveryDiagnostic } from "../telemetry/delivery.ts";

const RESULT_PREFIX = "automation-result:";
const SUMMARY_BYTES = 12_000;
const PROMPT_RETRY_MS = [5_000, 15_000, 45_000, 120_000, 300_000] as const;
const PROMPT_LEASE_MS = 60_000;
const GRANT_RETENTION_MS = 14 * 24 * 60 * 60_000;

function clipped(value: string, limit: number): string {
  if (Buffer.byteLength(value, "utf8") <= limit) return value;
  let result = "", bytes = 0;
  for (const character of value) {
    const size = Buffer.byteLength(character, "utf8");
    if (bytes + size > limit) break;
    result += character;
    bytes += size;
  }
  return result;
}

/** Host-owned confirmation and result outbox work, never a grant to a timer Run. */
export class RoutineEffects {
  readonly #registry: Registry;
  readonly #channels: Pick<ChannelAdapter, "send">;
  readonly #knownSecrets: () => readonly string[];
  readonly #now: () => number;
  readonly #dataRoot: string | undefined;
  readonly #onTelemetryError: DeliveryDiagnostic | undefined;
  #active: Promise<void> | null = null;
  #lastPrunedAt = 0;

  constructor(options: {
    registry: Registry;
    channels: Pick<ChannelAdapter, "send">;
    knownSecrets?: () => readonly string[];
    now?: () => number;
    dataRoot?: string;
    onTelemetryError?: DeliveryDiagnostic;
  }) {
    this.#registry = options.registry;
    this.#channels = options.channels;
    this.#knownSecrets = options.knownSecrets ?? (() => []);
    this.#now = options.now ?? Date.now;
    this.#dataRoot = options.dataRoot;
    this.#onTelemetryError = options.onTelemetryError;
  }

  tick(now?: number): Promise<void> {
    if (this.#active !== null) return this.#active;
    const clock = () => now ?? this.#now();
    const work = Promise.resolve().then(async () => {
      const at = clock();
      this.#registry.expireRoutineRequests(at);
      if (at - this.#lastPrunedAt >= 60 * 60_000) {
        this.#registry.pruneRoutineGrants(at - GRANT_RETENTION_MS);
        this.#lastPrunedAt = at;
      }
      await this.#promptRequests(clock);
      for (const job of this.#registry.listUnpublishedAutomationJobs(10)) this.#enqueueResult(job, clock());
    });
    this.#active = work;
    return work.finally(() => { if (this.#active === work) this.#active = null; });
  }

  #error(value: unknown): string {
    return redactSensitiveText(value instanceof Error ? value.message : String(value), this.#knownSecrets()).slice(0, 1000);
  }

  async #promptRequests(clock: () => number): Promise<void> {
    const registry = this.#registry;
    for (const candidate of registry.listPendingRoutineRequests(clock(), 5)) {
      const now = clock();
      const reservedAttempt = registry.claimRoutineRequestPrompt(candidate.requestId, now, PROMPT_LEASE_MS);
      if (reservedAttempt === null) continue;
      const request = registry.getRoutineRequest(candidate.requestId);
      if (request === null || request.status !== "pending" || request.promptAttempts !== reservedAttempt) continue;
      try {
        const target = this.#conversationTarget(request.installationId, request.agentId, `routine-confirm:${request.requestId}`);
        const text = routineConfirmationText(registry, request, this.#knownSecrets());
        if (Buffer.byteLength(text, "utf8") > 18_000) throw new ChannelSendError("permanent", "Confirmation is too long; create this routine in the console instead.");
        await this.#channels.send({
          ...target,
          senderId: request.senderId,
          senderDisplayName: request.senderDisplayName,
          inboundTransportEventId: `routine-confirm:${request.requestId}`,
          replyToMessageId: null,
        }, { format: "markdown", text });
        registry.recordRoutineRequestPrompt({ requestId: request.requestId, expectedAttempt: reservedAttempt, now: clock(), outcome: "sent" });
      } catch (error) {
        const retry = !(error instanceof ChannelSendError && error.classification === "permanent") && reservedAttempt <= PROMPT_RETRY_MS.length;
        registry.recordRoutineRequestPrompt({
          requestId: request.requestId,
          expectedAttempt: reservedAttempt,
          now: clock(),
          outcome: retry ? "retry" : "failed",
          ...(retry ? { nextAt: clock() + PROMPT_RETRY_MS[Math.max(0, reservedAttempt - 1)]! } : {}),
        });
      }
    }
  }

  #conversationTarget(installationId: string, agentId: string, targetId: string): Extract<AnnouncementTargetSnapshot, { installationId: string }> {
    const installation = this.#registry.getInstallation(installationId);
    if (installation === null || !installation.enabled || installation.agentId !== agentId || installation.provider === "chat") {
      throw new ChannelSendError("permanent", "The scheduled conversation is no longer available for this Agent.");
    }
    const inbox = this.#registry.latestConversationInbox(installation.connectionId, installation.conversationId);
    const discovered = this.#registry.getDiscovered(installation.connectionId, installation.conversationId);
    const conversationKind = discovered?.conversationKind ?? inbox?.event.conversationKind;
    if (inbox === null || (conversationKind !== "group" && conversationKind !== "direct")) {
      throw new ChannelSendError("permanent", "The scheduled conversation has no usable delivery context.");
    }
    return {
      kind: "conversation", targetId, installationId, provider: installation.provider,
      connectionId: installation.connectionId, conversationId: installation.conversationId,
      conversationKind, senderId: inbox.event.senderId,
      displayName: discovered?.displayName || "创建任务的会话",
    };
  }

  #target(job: AutomationJob, targetId: string): AnnouncementTargetSnapshot {
    if (job.delivery.kind === "conversation") return this.#conversationTarget(job.delivery.installationId, job.agentId, targetId);
    if (job.delivery.kind === "robot") {
      const robotId = job.delivery.robotId;
      const found = this.#registry.notifyRobots().activeRobotsForAgent(job.agentId).find(item => item.robot.robotId === robotId);
      if (found === undefined) throw new ChannelSendError("permanent", "The scheduled robot is no longer bound to this Agent.");
      return { kind: "robot", targetId, bindingId: found.binding.bindingId, robotId, displayName: found.robot.displayName };
    }
    throw new ChannelSendError("permanent", "This routine has no delivery target.");
  }

  #jobRefusal(job: AutomationJob): string | null {
    const routine = this.#registry.getRoutine(job.routineId);
    if (routine === null || routine.deletedAt !== null || !routine.enabled) return "定时任务已暂停或删除，未外发结果。";
    if (routine.agentId !== job.agentId || JSON.stringify(routine.delivery) !== JSON.stringify(job.delivery)) return "定时任务的 Agent 或投递目标已更改，旧结果未外发。";
    const agent = this.#registry.getAgent(job.agentId);
    if (agent === null || !agent.enabled || agent.kind !== "local") return "Agent 已不可用，未外发结果。";
    if (routine.owner.kind === "conversation") {
      const origin = this.#registry.getInstallation(routine.owner.installationId);
      if (origin === null || !origin.enabled || origin.agentId !== job.agentId) return "创建任务的会话授权已失效，未外发结果。";
    }
    return null;
  }

  #enqueueResult(job: AutomationJob, now: number): void {
    const registry = this.#registry;
    const refusal = this.#jobRefusal(job);
    if (refusal !== null) { registry.recordAutomationDelivery(job.jobId, job.attemptCount, "", refusal); return; }
    let target: AnnouncementTargetSnapshot;
    try { target = this.#target(job, `routine-target:${job.jobId}:${job.attemptCount}`); }
    catch (error) { registry.recordAutomationDelivery(job.jobId, job.attemptCount, "", this.#error(error)); return; }
    const routine = registry.getRoutine(job.routineId)!;
    const agent = registry.getAgentRevision(job.agentId, job.agentRevision);
    if (agent === null) { registry.recordAutomationDelivery(job.jobId, job.attemptCount, "", "计划使用的 Agent 修订已不可用。"); return; }
    const policy = robotPublicPolicy(registry, { agentId: job.agentId, agentRevision: job.agentRevision }, this.#knownSecrets());
    const output = policy.sanitize(job.status === "completed" ? job.resultText : `本次执行失败：${job.errorText || "未返回结果"}`);
    const summary = clipped(output, SUMMARY_BYTES);
    const title = policy.sanitize(`定时任务 · ${routine.displayName}`).slice(0, 120).replace(/[\uD800-\uDBFF]$/u, "");
    const body = `### ${title}\n\n${summary || "本次执行未返回正文。"}\n\n${summary !== output ? "（以上为摘要；完整结果保存在控制台的运行记录中。）\n\n" : ""}计划时间：${new Date(job.scheduledFor).toISOString()}\n运行记录：${job.jobId}`;
    const announcementId = `${RESULT_PREFIX}${job.jobId}:${job.attemptCount}`;
    const store = registry.announcements();
    // System-owned operator outbox work is authorized by the saved routine,
    // not by a manufactured human inbox or a robot_push intent anchor.
    const created = store.createDraft({
      commandId: `${announcementId}:draft`, announcementId,
      agentId: job.agentId, agentRevision: job.agentRevision, agentDisplayName: agent.displayName,
      prompt: `定时任务结果：${routine.displayName}`,
      title, body, targets: [target], now,
    });
    if (created.status === "draft") store.confirm({ commandId: `${announcementId}:confirm`, announcementId, expectedRevision: created.revision, now });
    if (this.#dataRoot) recordRoutineDelivery(this.#dataRoot, {
      jobId: job.jobId, jobAttempt: job.attemptCount, announcementId: created.announcementId, recordedAt: now,
    }, this.#onTelemetryError);
    registry.recordAutomationDelivery(job.jobId, job.attemptCount, announcementId);
  }

  /** Rechecked by the delivery scheduler, including explicit dead-letter retries. */
  validateDelivery(announcement: AgentAnnouncement): string | null {
    if (!announcement.announcementId.startsWith(RESULT_PREFIX)) return null;
    const suffix = announcement.announcementId.slice(RESULT_PREFIX.length);
    const separator = suffix.lastIndexOf(":");
    const job = this.#registry.getAutomationJob(suffix.slice(0, separator));
    const attempt = Number(suffix.slice(separator + 1));
    if (job === null || job.attemptCount !== attempt || (job.status !== "completed" && job.status !== "failed")) return "对应的定时运行已失效，未外发旧结果。";
    const refusal = this.#jobRefusal(job);
    if (refusal !== null) return refusal;
    try { this.#target(job, announcement.targets[0]?.targetId || "routine-target"); }
    catch (error) { return this.#error(error); }
    return null;
  }
}

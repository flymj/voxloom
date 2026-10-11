import { z } from "zod";
import type { Registry } from "../storage/registry.ts";
import { robotPublicPolicy } from "../notify/robot-presentation.ts";
import { routineDeliverySchema, type AutomationJob, type Routine, type RoutineDelivery, type RoutineOwner } from "./model.ts";
import { nextRoutineOccurrence, normalizeRoutineSchedule, summarizeRoutineSchedule, type RoutineSchedule } from "./schedule.ts";

export type RoutineActor = { kind: "operator" } | {
  kind: "conversation"; agentId: string; installationId: string; senderId: string; senderDisplayName: string;
};
export interface ScheduledRoutineInput {
  displayName: string; agentId: string; message: string; schedule: unknown; delivery: RoutineDelivery;
  /** Operator-only: lets scheduled runs write the Agent's working directories. */
  workspaceWrite?: boolean | undefined;
}
export type ScheduledRoutinePatch = Partial<ScheduledRoutineInput>;
export type RoutineView = Omit<Routine, "schedule" | "nextRunAt"> & {
  schedule: RoutineSchedule; nextRunAt: number | null; scheduleLabel: string;
  status: "active" | "paused" | "finished" | "deleted";
};
export interface RoutineTarget {
  targetId: `installation:${string}` | `robot:${string}`; kind: "conversation" | "robot";
  displayName: string; installationId?: string; robotId?: string;
}
export class RoutineServiceError extends Error {
  constructor(readonly code: string, message: string, readonly status: number = 400) { super(message); this.name = "RoutineServiceError"; }
}
const inputSchema = z.object({
  displayName: z.string().trim().min(1).max(120), agentId: z.string().uuid(),
  message: z.string().trim().min(1).max(4000), schedule: z.unknown(), delivery: routineDeliverySchema,
  workspaceWrite: z.boolean().optional(),
}).strict();
const patchSchema = inputSchema.partial().strict();
export interface RoutineProposal extends Omit<ScheduledRoutineInput, "schedule"> {
  schedule: RoutineSchedule; nextRunAt: number | null; scheduleLabel: string; targetLabel: string;
}

/** Tenant-local control boundary shared by HTTP and the conversational broker. */
export class RoutineService {
  readonly #registry: Registry;
  readonly #now: () => number;
  readonly #knownSecrets: () => readonly string[];
  constructor(options: { registry: Registry; now?: () => number; knownSecrets?: () => readonly string[] }) {
    this.#registry = options.registry; this.#now = options.now ?? Date.now; this.#knownSecrets = options.knownSecrets ?? (() => []);
  }

  assertActor(actor: RoutineActor, agentId?: string): void {
    if (actor.kind === "operator") return;
    const installation = this.#registry.getInstallation(actor.installationId);
    if (!actor.senderId || installation === null || !installation.enabled || installation.state !== "active" || installation.provider === "chat" || installation.agentId !== actor.agentId || (agentId !== undefined && actor.agentId !== agentId)) {
      throw new RoutineServiceError("actor_unavailable", "当前会话已无法管理这个 Agent 的定时任务。", 403);
    }
  }

  #agent(agentId: string) {
    const agent = this.#registry.getAgent(agentId);
    if (agent === null) throw new RoutineServiceError("not_found", "Agent 不存在。", 404);
    if (!agent.enabled || agent.kind !== "local" || !agent.capabilityPacks.includes("assistant")) {
      throw new RoutineServiceError("agent_unavailable", "定时任务需要已启用的本地 assistant Agent。");
    }
    return agent;
  }

  #owns(actor: RoutineActor, routine: Routine): boolean {
    return actor.kind === "operator" || (routine.agentId === actor.agentId && routine.owner.kind === "conversation" && routine.owner.installationId === actor.installationId && routine.owner.senderId === actor.senderId);
  }
  #routine(actor: RoutineActor, routineId: string, expectedRevision?: number, writable = false): Routine {
    this.assertActor(actor);
    const routine = this.#registry.getRoutine(routineId);
    if (routine === null || !this.#owns(actor, routine) || (writable && routine.deletedAt !== null)) throw new RoutineServiceError("not_found", "定时任务不存在或无权访问。", 404);
    if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || routine.revision !== expectedRevision)) throw new RoutineServiceError("revision_conflict", "定时任务已变更，请刷新后重新确认。", 409);
    return routine;
  }
  #view(routine: Routine): RoutineView {
    const schedule: RoutineSchedule = routine.schedule ?? { kind: "interval", everySeconds: routine.everySeconds, startAt: new Date(routine.nextRunAt).toISOString(), timezone: "Asia/Shanghai" };
    const finished = schedule.kind === "once" && routine.lastEnqueuedAt !== null;
    return { ...routine, schedule, nextRunAt: finished || routine.deletedAt !== null || !routine.enabled ? null : routine.nextRunAt,
      scheduleLabel: summarizeRoutineSchedule(schedule), status: routine.deletedAt !== null ? "deleted" : finished ? "finished" : routine.enabled ? "active" : "paused" };
  }
  list(actor: RoutineActor, options: { limit?: number; offset?: number; summary?: boolean } = {}): RoutineView[] {
    this.assertActor(actor);
    return this.#registry.listRoutines({ includeDeleted: true,
      ...(options.limit === undefined ? {} : { limit: options.limit }), ...(options.offset === undefined ? {} : { offset: options.offset }),
      ...(options.summary === undefined ? {} : { summary: options.summary }),
      ...(actor.kind === "operator" ? {} : { owner: { agentId: actor.agentId, installationId: actor.installationId, senderId: actor.senderId } }),
    }).filter(routine => this.#owns(actor, routine)).map(routine => this.#view(routine));
  }
  get(actor: RoutineActor, routineId: string): RoutineView { return this.#view(this.#routine(actor, routineId)); }
  preview(schedule: unknown): { schedule: RoutineSchedule; description: string; nextRunAt: number | null } {
    const normalized = normalizeRoutineSchedule(schedule, this.#now());
    return { schedule: normalized, description: summarizeRoutineSchedule(normalized), nextRunAt: nextRoutineOccurrence(normalized, this.#now()) };
  }
  targets(actor: RoutineActor, agentId: string): RoutineTarget[] {
    this.assertActor(actor, agentId); this.#agent(agentId);
    const conversations: RoutineTarget[] = this.#registry.listInstallations()
      .filter(installation => installation.enabled && installation.state === "active" && installation.provider !== "chat" && installation.agentId === agentId && (actor.kind === "operator" || installation.installationId === actor.installationId))
      .flatMap(installation => {
        const inbox = this.#registry.latestConversationInbox(installation.connectionId, installation.conversationId);
        const discovered = this.#registry.getDiscovered(installation.connectionId, installation.conversationId);
        const kind = discovered?.conversationKind ?? inbox?.event.conversationKind;
        if (inbox === null || (kind !== "group" && kind !== "direct")) return [];
        return [{ targetId: `installation:${installation.installationId}` as const, kind: "conversation" as const, installationId: installation.installationId, displayName: discovered?.displayName.trim() || (kind === "group" ? "群聊" : "单聊") }];
      });
    return conversations.concat(this.#registry.notifyRobots().activeRobotsForAgent(agentId)
      .filter(({ robot }) => robot.health !== "suspended" && robot.blockedUntil <= this.#now())
      .map(({ robot }) => ({ targetId: `robot:${robot.robotId}` as const, kind: "robot" as const, robotId: robot.robotId, displayName: robot.displayName })));
  }

  /** Freeze the full task, normalized time and concrete target before asking a person. */
  prepare(actor: RoutineActor, input: ScheduledRoutineInput, existing?: RoutineView, now = this.#now()): RoutineProposal {
    const parsed = inputSchema.parse(input);
    this.assertActor(actor, parsed.agentId); this.#agent(parsed.agentId);
    if (actor.kind !== "operator" && parsed.workspaceWrite !== undefined) {
      throw new RoutineServiceError("forbidden", "只有管理员可以设置定时任务的工作目录写权限。", 403);
    }
    const unchangedSchedule = existing !== undefined && JSON.stringify(parsed.schedule) === JSON.stringify(existing.schedule);
    const schedule = unchangedSchedule ? existing.schedule : normalizeRoutineSchedule(parsed.schedule, now);
    let targetLabel = "不投递（旧任务）";
    if (parsed.delivery.kind === "none") {
      if (existing?.delivery.kind !== "none") throw new RoutineServiceError("delivery_required", "请选择原会话或已绑定机器人作为投递目标。");
    } else {
      const targetId = parsed.delivery.kind === "conversation" ? `installation:${parsed.delivery.installationId}` : `robot:${parsed.delivery.robotId}`;
      const target = this.targets(actor, parsed.agentId).find(target => target.targetId === targetId);
      if (target === undefined) throw new RoutineServiceError("target_unavailable", "投递目标已停用、解绑或不属于当前 Agent。");
      targetLabel = `${target.kind === "robot" ? "群机器人" : "会话"}「${target.displayName}」`;
    }
    return { ...parsed, schedule, nextRunAt: existing?.status === "finished" && unchangedSchedule ? null : nextRoutineOccurrence(schedule, now), scheduleLabel: summarizeRoutineSchedule(schedule), targetLabel };
  }

  #assertPreview(nextRunAt: number | null, expectedNextRunAt: number | null | undefined): void {
    if (expectedNextRunAt !== undefined && nextRunAt !== expectedNextRunAt) throw new RoutineServiceError("preview_expired", "预览的执行时间已变化，请重新预览并确认。", 409);
  }

  create(actor: RoutineActor, input: ScheduledRoutineInput, expectedNextRunAt?: number | null): RoutineView {
    const now = this.#now();
    const proposal = this.prepare(actor, input, undefined, now);
    this.#assertPreview(proposal.nextRunAt, expectedNextRunAt);
    const owner: RoutineOwner = actor.kind === "operator" ? { kind: "operator" } : { kind: "conversation", installationId: actor.installationId, senderId: actor.senderId, senderDisplayName: actor.senderDisplayName };
    if (proposal.nextRunAt === null) throw new RoutineServiceError("schedule_finished", "任务没有未来执行时间。");
    return this.#view(this.#registry.createRoutine({ displayName: proposal.displayName, agentId: proposal.agentId, message: proposal.message, schedule: proposal.schedule, delivery: proposal.delivery, owner,
      workspaceWrite: proposal.workspaceWrite === true,
      everySeconds: proposal.schedule.kind === "interval" ? proposal.schedule.everySeconds : 60, firstRunAt: proposal.nextRunAt, workspacePoolId: null }, now));
  }
  update(actor: RoutineActor, routineId: string, expectedRevision: number, patch: ScheduledRoutinePatch, expectedNextRunAt?: number | null): RoutineView {
    const now = this.#now();
    const parsed = patchSchema.parse(patch);
    const current = this.#routine(actor, routineId, expectedRevision, true);
    const view = this.#view(current);
    const proposal = this.prepare(actor, { displayName: parsed.displayName ?? current.displayName, agentId: parsed.agentId ?? current.agentId, message: parsed.message ?? current.message, schedule: Object.hasOwn(parsed, "schedule") ? parsed.schedule : view.schedule, delivery: parsed.delivery ?? current.delivery, ...(parsed.workspaceWrite === undefined ? {} : { workspaceWrite: parsed.workspaceWrite }) }, view, now);
    this.#assertPreview(proposal.nextRunAt, expectedNextRunAt);
    const scheduleChanged = JSON.stringify(proposal.schedule) !== JSON.stringify(view.schedule);
    return this.#view(this.#registry.updateRoutine(routineId, expectedRevision, {
      displayName: proposal.displayName, agentId: proposal.agentId, message: proposal.message, delivery: proposal.delivery,
      ...(parsed.workspaceWrite === undefined ? {} : { workspaceWrite: parsed.workspaceWrite }),
      ...(scheduleChanged ? { schedule: proposal.schedule, everySeconds: proposal.schedule.kind === "interval" ? proposal.schedule.everySeconds : 60, nextRunAt: proposal.nextRunAt ?? current.nextRunAt } : {}),
    }, now));
  }
  setEnabled(actor: RoutineActor, routineId: string, enabled: boolean, expectedRevision: number): RoutineView {
    const current = this.#routine(actor, routineId, expectedRevision, true);
    if (enabled) this.prepare(actor, { displayName: current.displayName, agentId: current.agentId, message: current.message, schedule: this.#view(current).schedule, delivery: current.delivery }, this.#view(current));
    return this.#view(this.#registry.setRoutineEnabled(routineId, enabled, expectedRevision));
  }
  remove(actor: RoutineActor, routineId: string, expectedRevision: number): RoutineView {
    this.#routine(actor, routineId, expectedRevision, true);
    return this.#view(this.#registry.deleteRoutine(routineId, expectedRevision));
  }
  runNow(actor: RoutineActor, routineId: string, expectedRevision: number): AutomationJob {
    const current = this.#routine(actor, routineId, expectedRevision, true);
    this.prepare(actor, { displayName: current.displayName, agentId: current.agentId, message: current.message, schedule: this.#view(current).schedule, delivery: current.delivery }, this.#view(current));
    if (!current.enabled) throw new RoutineServiceError("routine_paused", "请先恢复定时任务。", 409);
    if ((["queued", "running"] as const).some(status => this.#registry.listAutomationJobs({ routineId, status, limit: 1, summary: true }).length > 0)) throw new RoutineServiceError("routine_busy", "任务正在排队或运行，不会重叠执行。", 409);
    return this.#registry.enqueueRoutineNow(routineId, this.#now(), expectedRevision);
  }
  #delivery(job: AutomationJob) {
    if (job.delivery.kind === "none") return null;
    const announcement = job.deliveryAnnouncementId ? this.#registry.announcements().get(job.deliveryAnnouncementId) : null;
    return { status: job.deliveryError ? "failed" : announcement?.status ?? "unknown", announcementId: job.deliveryAnnouncementId, error: job.deliveryError };
  }
  #safeJob(job: AutomationJob): AutomationJob {
    const policy = robotPublicPolicy(this.#registry, { agentId: job.agentId, agentRevision: job.agentRevision }, this.#knownSecrets());
    return { ...job, resultText: policy.sanitize(job.resultText), errorText: policy.sanitize(job.errorText), deliveryError: policy.sanitize(job.deliveryError) };
  }
  jobs(actor: RoutineActor, routineId: string, options: { limit?: number; offset?: number } = {}) {
    this.#routine(actor, routineId);
    return this.#registry.listAutomationJobs({ routineId, limit: options.limit ?? 25, offset: options.offset ?? 0, summary: true }).map(raw => {
      const job = this.#safeJob(raw); const delivery = this.#delivery(job);
      const errorCharacters = Array.from(job.errorText);
      return { jobId: job.jobId, routineId: job.routineId, status: job.status, scheduledFor: job.scheduledFor, startedAt: job.startedAt, completedAt: job.completedAt,
        errorText: errorCharacters.slice(0, 300).join(""), errorTextTruncated: errorCharacters.length > 300,
        deliveryStatus: delivery?.status ?? "none", deliveryAnnouncementId: delivery?.announcementId ?? "" };
    });
  }
  job(actor: RoutineActor, jobId: string) {
    const raw = this.#registry.getAutomationJob(jobId);
    if (raw === null) throw new RoutineServiceError("not_found", "执行记录不存在。", 404);
    this.#routine(actor, raw.routineId);
    const job = this.#safeJob(raw);
    return { job, delivery: this.#delivery(job) };
  }
}

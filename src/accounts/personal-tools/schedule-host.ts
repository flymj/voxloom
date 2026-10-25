import { ScheduleAdmissionPending } from "./schedule-conversation.ts";
/**
 * Fires due personal schedules as ordinary personal tasks. A 1 s poll with one tick in flight; the store advances each
 * schedule when it materializes the occurrence, and PRIMARY KEY(schedule_id, scheduled_for) keeps re-firing idempotent.
 * Every occurrence is revalidated against the initiator's current standing; a failed check is a recorded skip, not a task.
 */
import type { AgentDefinition } from "../../domain.ts";
import type { PersonalScheduleStore, PendingRun } from "./schedule-store.ts";

export type ScheduleSkipReason = "user_disabled" | "agent_unavailable" | "model_unavailable" | "admission_failed" | "schedule_changed" | "execution_source_unavailable";
export interface ScheduleHostOptions {
  store: PersonalScheduleStore;
  /** Admits one occurrence as a personal task (PersonalToolsService.admitScheduledTask). */
  admit(userId: string, input: { scheduleId: string; scheduledFor: number; agent: { ownerAccountId: string; agentId: string; revision: number }; input: string }): Promise<{ requestId: string }>;
  isUserEnabled(userId: string): boolean;
  /** Personal task-page Agents. Conversation occurrences use their bound channel admission instead. */
  agents(userId: string): ReadonlyArray<{ ownerAccountId: string; agentId: string; revision: number }>;
  loadAgent(ref: { ownerAccountId: string; agentId: string }): AgentDefinition | null;
  /** Throws when the model no longer resolves exactly as a dispatch would resolve it. */
  resolveModel(ownerAccountId: string, modelId: string): void;
  pollMs?: number;
  now?: () => number;
  batch?: number;
}

export class PersonalScheduleHost {
  readonly #o: ScheduleHostOptions;
  #timer: ReturnType<typeof setInterval> | null = null;
  #active: Promise<{ fired: number; skipped: number }> | null = null;
  #stopping = false;

  constructor(options: ScheduleHostOptions) { this.#o = options; }

  start(): void {
    if (this.#timer !== null || this.#stopping) return;
    this.#timer = setInterval(() => { void this.tick().catch(() => {}); }, this.#o.pollMs ?? 1_000);
    this.#timer.unref?.();
  }
  async stop(): Promise<void> {
    this.#stopping = true;
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    await this.#active?.catch(() => {});
  }

  async tick(now = (this.#o.now ?? Date.now)()): Promise<{ fired: number; skipped: number }> {
    if (this.#stopping || this.#active !== null) return { fired: 0, skipped: 0 };
    const running = this.#run(now);
    this.#active = running;
    try { return await running; } finally { this.#active = null; }
  }

  /** Makes due occurrences durable, then acts on every pending one (including those left by a crashed process). */
  async #run(now: number): Promise<{ fired: number; skipped: number }> {
    const result = { fired: 0, skipped: 0 };
    const batch = this.#o.batch ?? 50;
    this.#o.store.materializeDue(now, batch);
    for (const pending of this.#o.store.listPending(batch)) {
      const outcome = await this.#occurrence(pending, now);
      if (outcome === "created") result.fired += 1; else if (outcome === "skipped") result.skipped += 1;
    }
    return result;
  }

  async #occurrence({ scheduleId, scheduledFor, schedule }: PendingRun, now: number): Promise<"created" | "skipped" | "recorded"> {
    const { store } = this.#o;
    const skip = (reason: ScheduleSkipReason): "skipped" | "recorded" => (store.resolveRun(scheduleId, scheduledFor, "skipped", { reason }, now) ? "skipped" : "recorded");
    if (schedule === null) return skip("schedule_changed");
    if (!this.#o.isUserEnabled(schedule.userId)) { store.pauseUser(schedule.userId, now); return skip("user_disabled"); }
    if (!schedule.enabled) return skip("schedule_changed");
    const ref = { ownerAccountId: schedule.ownerAccountId, agentId: schedule.agentId };
    // An unresolved legacy source is checked against original provenance at admission, never against delivery.
    const conversation = schedule.executionSource === null || schedule.executionSource.kind === "conversation";
    const listed = conversation ? undefined : this.#o.agents(schedule.userId).find(agent => agent.ownerAccountId === ref.ownerAccountId && agent.agentId === ref.agentId);
    // A bound chat may authorize a platform Agent absent from the personal directory. Loading it here is
    // only a liveness/model preflight: admitScheduledTask still validates the binding and channel permission.
    const definition = listed === undefined && !conversation ? null : this.#o.loadAgent(ref);
    if (definition === null || !definition.enabled || definition.kind !== "local") return skip("agent_unavailable");
    const revision = conversation ? definition.revision : listed!.revision;
    try { this.#o.resolveModel(ref.ownerAccountId, definition.modelId); } catch { return skip("model_unavailable"); }
    try {
      // Idempotent on (scheduleId, scheduledFor): a replay after a crash between admission and resolve returns the same task.
      const { requestId } = await this.#o.admit(schedule.userId, { scheduleId, scheduledFor, agent: { ...ref, revision }, input: schedule.message });
      return store.resolveRun(scheduleId, scheduledFor, "created", { requestId }, now) ? "created" : "recorded";
    } catch (error) { return error instanceof ScheduleAdmissionPending ? "recorded" : skip(error instanceof Error && error.message === "schedule_execution_source_unavailable" ? "execution_source_unavailable" : "admission_failed"); }
  }
}

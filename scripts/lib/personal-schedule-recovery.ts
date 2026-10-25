/** Offline operator repair. The caller backs up the stores and stops their writers before applying. */
import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { ChannelTaskLedger } from "../../src/accounts/personal-tools/channel-ledger.ts";
import { PersonalScheduleStore, type ConversationDestination } from "../../src/accounts/personal-tools/schedule-store.ts";
import { ScheduleConversationDelivery, type ScheduleConversationPorts } from "../../src/accounts/personal-tools/schedule-conversation.ts";
import { scheduleExecutionSourceSchema } from "../../src/accounts/personal-tools/schedule-source.ts";

const plansSchema = z.array(z.object({
  userId: z.string().uuid(), scheduleId: z.string().uuid(), expectedRevision: z.number().int().positive(),
  createdFromRequestId: z.string().uuid(), ownerAccountId: z.string().uuid(), agentId: z.string().min(1), conversationId: z.string().min(1),
}).strict()).min(1).max(20);
export type ScheduleRecoveryPlan = z.infer<typeof plansSchema>[number];
type Facts = Pick<ScheduleConversationPorts, "installation" | "connection" | "resolveSender" | "isUserEnabled">;

export function recoverPersonalScheduleSources(db: Database, ledger: ChannelTaskLedger, facts: Facts, input: unknown,
  options: { now: number; apply?: boolean; servicesStopped?: boolean; enqueueAt?: number }): {
    mode: "dry_run" | "applied"; plans: Array<{ scheduleId: string; previousRevision: number; nextRevision: number; scheduledFor: number | null }>;
  } {
  const fail = (reason: string): never => { throw new Error(`schedule_recovery_${reason}`); };
  const parsed = plansSchema.safeParse(input);
  if (!parsed.success || !Number.isSafeInteger(options.now) || options.now < 0
    || (options.enqueueAt !== undefined && (!Number.isSafeInteger(options.enqueueAt) || options.enqueueAt < 0))) return fail("invalid_manifest");
  const plans = parsed.data;
  if (new Set(plans.map(plan => plan.scheduleId)).size !== plans.length) return fail("duplicate_plan");
  if (options.apply && !options.servicesStopped) return fail("services_must_be_stopped");
  const store = new PersonalScheduleStore(db), conversations = new ScheduleConversationDelivery({ ledger, store, ...facts });
  const prepare = () => plans.map(expected => {
    const plan = store.get(expected.userId, expected.scheduleId);
    if (!plan || !plan.enabled || plan.revision !== expected.expectedRevision || plan.ownerAccountId !== expected.ownerAccountId
      || plan.agentId !== expected.agentId || plan.createdFromRequestId !== expected.createdFromRequestId) return fail("plan_changed");
    const creator = store.creationRequest(plan);
    if (!creator || creator.source.provider !== "dingtalk" || creator.source.conversationId !== expected.conversationId) return fail("provenance_mismatch");
    const captured = conversations.capture(creator, expected.userId);
    if (!captured || captured.conversationKind !== "direct" || captured.recipient.subjectKind !== "staff") return fail("source_unavailable");
    const source = scheduleExecutionSourceSchema.parse(captured);
    if (source.kind !== "conversation") return fail("source_unavailable");
    if (plan.executionSource !== null && JSON.stringify(plan.executionSource) !== JSON.stringify(source)) return fail("source_conflict");
    const connection = facts.connection(source.hostAccountId, source.connectionId);
    if (!connection?.robotCode) return fail("source_unavailable");
    const { bindingEpoch: _epoch, executionBinding: _share, ...address } = source;
    const destination: ConversationDestination = { ...address, deliveryTarget: "initiator", robotCode: connection.robotCode,
      consent: { at: options.now, requestId: `operator-source-recovery:${plan.scheduleId}:${options.now}` } };
    if (conversations.validate(destination) !== null) return fail("destination_unavailable");
    if (options.enqueueAt !== undefined && db.query("SELECT 1 FROM personal_schedule_runs r LEFT JOIN personal_runtime_slots s ON s.request_id=r.request_id WHERE r.schedule_id=? AND (r.outcome='pending' OR s.phase IN ('reserved','starting','bound','cleanup_pending')) LIMIT 1").get(plan.scheduleId)) return fail("occurrence_busy");
    return { plan, source, destination };
  });
  let prepared = prepare();
  if (options.apply) {
    db.transaction(() => {
      prepared = prepare(); // CAS and live provenance again under the same write lock as the repair.
      for (const { plan, source, destination } of prepared) {
        if (plan.executionSource === null && !store.captureExecutionSource(plan, source)) return fail("plan_changed");
        store.update(plan.userId, plan.scheduleId, plan.revision, { destination }, options.now);
        if (options.enqueueAt !== undefined) db.query(`INSERT INTO personal_schedule_runs
          (schedule_id,scheduled_for,outcome,created_at,destination_json,execution_source_json,delivery_outcome)
          VALUES(?,?,'pending',?,?,?,'pending')`).run(plan.scheduleId, options.enqueueAt, options.now, JSON.stringify(destination), JSON.stringify(source));
      }
    }).immediate();
  }
  return { mode: options.apply ? "applied" : "dry_run", plans: prepared.map(({ plan }) => ({ scheduleId: plan.scheduleId,
    previousRevision: plan.revision, nextRevision: plan.revision + 1, scheduledFor: options.enqueueAt ?? null })) };
}

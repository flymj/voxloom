/** Trusted conversation binding and the shared admission/send fence. No transport calls live here. */
import type { ConversationInstallation, ChannelConnection } from '../../domain.ts';
import type { PersonalRequestSource } from './model.ts';
import type { ChannelSender, ChannelTaskLedger, IntakeView } from './channel-ledger.ts';
import { SelfExecutionError } from './self-protocol.ts';
import type { ConversationDestination, PersonalScheduleStore, ScheduleDeliveryOutcome } from './schedule-store.ts';

export class ScheduleAdmissionPending extends Error {}

export interface ScheduleOrigin { scheduleId: string; scheduledFor: number; userId: string }
export interface ScheduleConversationPorts {
  ledger: ChannelTaskLedger;
  store: PersonalScheduleStore;
  installation(hostAccountId: string, installationId: string): ConversationInstallation | null;
  connection(hostAccountId: string, connectionId: string): ChannelConnection | null;
  isUserEnabled?(userId: string): boolean;
  resolveSender(sender: ChannelSender): { userId: string } | null;
  trace?(userId: string, requestId: string, outcome: ScheduleDeliveryOutcome): void;
}
export class ScheduleConversationDelivery {
  constructor(readonly ports: ScheduleConversationPorts) {}
  assertGroupOwner(destination: ConversationDestination, userId: string): void {
    if (destination.conversationKind !== 'group' || destination.deliveryTarget === 'initiator') return;
    const installation = this.ports.installation(destination.hostAccountId, destination.installationId);
    if (!installation || installation.groupShareMode === 'none' || installation.shareSourceAccountId !== userId) {
      throw new SelfExecutionError('self_schedule_forbidden', { reason: 'not_shared_identity_owner' });
    }
  }
  bind(request: { source: PersonalRequestSource; agent: { agentId: string; ownerAccountId: string; revision: number } }, userId: string, requestId: string, now: number, target: "conversation" | "initiator" = "conversation"): ConversationDestination {
    const source = request.source;
    const unsupported = (reason: 'no_conversation_source' | 'scheduled_run' | 'legacy_source'): never => {
      throw new SelfExecutionError('self_destination_unsupported', { reason, supported: ['task_page'] });
    };
    if (source.schedule) return unsupported('scheduled_run');
    if (source.provider !== 'dingtalk' || !source.installation) return unsupported('no_conversation_source');
    if (!source.installation.conversationKind) return unsupported('legacy_source');
    const intake = this.ports.ledger.findKnowledgeIntake(source, request.agent);
    if (!intake || (target === "initiator" && (intake.sender.subjectKind !== "staff" || !intake.ingressRobotCode)) || intake.sender.subjectKind === 'account' || (intake.userId !== null && intake.userId !== userId) || this.ports.resolveSender(intake.sender)?.userId !== userId || intake.hostAccountId !== source.installation.hostAccountId || intake.installationId !== source.installation.installationId
      || intake.conversationKind !== source.installation.conversationKind) return unsupported('no_conversation_source');
    const installation = this.ports.installation(intake.hostAccountId, intake.installationId);
    if (!installation) return unsupported('no_conversation_source');
    const destination: ConversationDestination = { kind: 'conversation', provider: 'dingtalk', installationId: intake.installationId,
      hostAccountId: intake.hostAccountId, connectionId: intake.connectionId, connectionScope: intake.connectionScope, conversationId: intake.conversationId,
      conversationKind: intake.conversationKind, ...(target === 'initiator' ? { deliveryTarget: 'initiator' as const, robotCode: intake.ingressRobotCode!, ...(intake.conversationKind === 'group' ? { executionBinding: { epoch: installation.bindingEpoch, mode: installation.groupShareMode, shareSourceAccountId: installation.shareSourceAccountId } } : {}) } : {}), recipient: { ...intake.sender, subjectKind: intake.sender.subjectKind }, agentId: request.agent.agentId,
      ownerAccountId: userId, consent: { at: now, requestId } };
    this.assertGroupOwner(destination, userId);
    const invalid = this.validate(destination);
    if (invalid !== null) return unsupported('no_conversation_source');
    return destination;
  }
  availability(request: Parameters<ScheduleConversationDelivery["bind"]>[0], userId: string): { scheduleConversationKind: "direct" | "group" | null; scheduleConversationReason?: string; scheduleInitiatorAvailable: boolean } {
    let scheduleInitiatorAvailable = false;
    try { this.bind(request, userId, "awareness", 0, "initiator"); scheduleInitiatorAvailable = true; } catch { /* unaddressable or unauthorized source */ }
    try { return { scheduleConversationKind: this.bind(request, userId, "awareness", 0).conversationKind, scheduleInitiatorAvailable }; }
    catch (error) { return { scheduleConversationKind: null, scheduleInitiatorAvailable, scheduleConversationReason: error instanceof SelfExecutionError ? error.details?.reason ?? "no_conversation_source" : "no_conversation_source" }; }
  }
  validate(d: ConversationDestination): string | null {
    const i = this.ports.installation(d.hostAccountId, d.installationId);
    if (!i || !i.enabled || i.state !== 'active') return 'installation_inactive';
    if (i.connectionId !== d.connectionId || i.conversationId !== d.conversationId || i.agentId !== d.agentId || i.provider !== 'dingtalk') return 'installation_changed';
    if (d.deliveryTarget === 'initiator' && d.conversationKind === 'group' && (!d.executionBinding || i.bindingEpoch !== d.executionBinding.epoch || i.groupShareMode !== d.executionBinding.mode || i.shareSourceAccountId !== d.executionBinding.shareSourceAccountId)) return 'execution_binding_changed';
    const c = this.ports.connection(d.hostAccountId, d.connectionId);
    if (!c || !c.enabled || c.provider !== 'dingtalk' || c.clientId !== d.recipient.clientId) return 'connection_disabled';
    if (d.deliveryTarget === 'initiator' && (!d.robotCode || c.robotCode !== d.robotCode)) return 'robot_changed';
    if (this.ports.isUserEnabled?.(d.ownerAccountId) === false) return 'user_disabled';
    if ((d.conversationKind === 'direct' || d.deliveryTarget === 'initiator') && d.recipient.subjectKind !== 'staff') return 'recipient_unaddressable';
    if (d.conversationKind === 'group' && d.deliveryTarget !== 'initiator') {
      if (i.groupShareMode === 'none' || i.shareSourceAccountId !== d.ownerAccountId) return 'not_shared_identity_owner';
    }
    if (d.connectionScope !== `dingtalk:${d.recipient.clientId}:${d.recipient.corpId}`) return 'connection_changed';
    if (this.ports.resolveSender(d.recipient)?.userId !== d.ownerAccountId) return 'recipient_unbound';
    return null;
  }
  async admitOccurrence(userId: string, input: { scheduleId: string; scheduledFor: number; agent: { ownerAccountId: string; agentId: string; revision: number }; input: string }, admitIntake: (intakeId: string) => Promise<string | null>): Promise<string | null> {
    const existing = this.ports.ledger.findScheduleIntake(input.scheduleId, input.scheduledFor);
    if (existing?.requestId) return existing.requestId;
    const occurrence = this.ports.store.occurrence(input.scheduleId, input.scheduledFor);
    if (!occurrence || occurrence.destination.kind !== "conversation" || occurrence.deliveryOutcome !== "pending") return null;
    const d = occurrence.destination;
    const invalid = !occurrence.schedule?.enabled || occurrence.schedule.userId !== userId ? "schedule_changed" : this.validate(d);
    if (invalid) { this.ports.store.recordDelivery(input.scheduleId, input.scheduledFor, `fallback:binding_invalid:${invalid}`); return null; }
    const intakeId = existing?.intakeId ?? this.ports.ledger.submitIntake({ provider: "dingtalk", hostAccountId: d.hostAccountId, connectionId: d.connectionId,
      installationId: d.installationId, conversationId: d.conversationId, conversationKind: d.deliveryTarget === "initiator" ? "direct" : d.conversationKind, sender: d.recipient,
      messageId: `schedule:${input.scheduleId}:${input.scheduledFor}`, agentOwnerId: input.agent.ownerAccountId, agentId: input.agent.agentId, agentRevision: input.agent.revision,
      text: input.input, ...(d.deliveryTarget === "initiator" ? { ingressRobotCode: d.robotCode! } : {}), scheduleOrigin: { scheduleId: input.scheduleId, scheduledFor: input.scheduledFor, userId } }).intakeId;
    const requestId = await admitIntake(intakeId);
    if (requestId === null && this.ports.ledger.getIntake(intakeId)?.state !== "settled") throw new ScheduleAdmissionPending("schedule_intake_pending");
    return requestId;
  }

  /** Every send re-reads schedule state and identity, even when its stream/outbox was queued before a pause. */
  check(intake: IntakeView, tainted = false): boolean {
    const origin = intake.scheduleOrigin;
    if (!origin) return true;
    const occurrence = this.ports.store.occurrence(origin.scheduleId, origin.scheduledFor);
    if (!occurrence) return false;
    if (occurrence.deliveryOutcome !== 'pending') { this.traceOutcome(intake, occurrence.deliveryOutcome); return false; }
    const { schedule, destination } = occurrence;
    let reason: string | null = null;
    if (!schedule?.enabled || schedule.userId !== origin.userId || destination.kind !== 'conversation'
      || JSON.stringify(schedule.destination) !== JSON.stringify(destination)) reason = 'binding_invalid:schedule_changed';
    else if (destination.conversationKind === 'group' && destination.deliveryTarget !== 'initiator' && tainted) reason = 'private_result';
    else { const code = this.validate(destination); if (code !== null) reason = `binding_invalid:${code}`; }
    if (reason !== null) { this.record(intake, `fallback:${reason}`); return false; }
    return true;
  }
  record(intake: IntakeView, outcome: Exclude<ScheduleDeliveryOutcome, 'pending'>): void {
    const origin = intake.scheduleOrigin;
    if (!origin) return;
    this.ports.store.recordDelivery(origin.scheduleId, origin.scheduledFor, outcome);
    const actual = this.ports.store.occurrence(origin.scheduleId, origin.scheduledFor)?.deliveryOutcome;
    if (actual && actual !== "pending") this.traceOutcome(intake, actual);
  }
  traceOutcome(intake: IntakeView, outcome: ScheduleDeliveryOutcome): void {
    const origin = intake.scheduleOrigin;
    if (!origin || !intake.requestId || !this.ports.trace || !this.ports.store.deliveryNeedsTrace(origin.scheduleId, origin.scheduledFor)) return;
    this.ports.trace(origin.userId, intake.requestId, outcome);
    this.ports.store.markDeliveryTraced(origin.scheduleId, origin.scheduledFor);
  }
}

/** Adapter for both parent and serve processes. The durable send key fences uncertain sends after a crash. */
export function scheduleStreamFence(delivery: ScheduleConversationDelivery) {
  const intakeFor = (record: { intakeId: string }) => delivery.ports.ledger.getIntake(record.intakeId);
  const tainted = (intake: IntakeView): boolean => (intake.scopeKey !== null && delivery.ports.ledger.getSession(intake.scopeKey)?.taintedAt != null)
    || (intake.userId !== null && intake.requestId !== null && delivery.ports.ledger.requestUsedKnowledge(intake.userId, intake.requestId));
  return {
    matches: (record: { intakeId: string }) => intakeFor(record)?.scheduleOrigin !== undefined,
    allowed: (record: { intakeId: string }) => {
      const intake = intakeFor(record);
      return intake !== null && delivery.check(intake, tainted(intake));
    },
    before: (record: { intakeId: string }, key: string) => {
      const intake = intakeFor(record);
      if (!intake?.scheduleOrigin || !delivery.check(intake, tainted(intake))) return false;
      const { scheduleId, scheduledFor } = intake.scheduleOrigin;
      if (!delivery.ports.store.beginSend(scheduleId, scheduledFor, key)) {
        delivery.record(intake, 'fallback:send_rejected:send_uncertain'); return false;
      }
      return true;
    },
    sent: (record: { intakeId: string }, key: string, terminal: boolean) => {
      const intake = intakeFor(record);
      if (!intake?.scheduleOrigin) return;
      const { scheduleId, scheduledFor } = intake.scheduleOrigin;
      delivery.ports.store.finishSend(scheduleId, scheduledFor, key);
      if (terminal) delivery.record(intake, 'delivered');
    },
    failed: (record: { intakeId: string }, code: string) => {
      const intake = intakeFor(record);
      if (intake) delivery.record(intake, `fallback:send_rejected:${code}`);
    },
  };
}

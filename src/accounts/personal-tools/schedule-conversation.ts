/** Trusted conversation binding and the shared admission/send fence. No transport calls live here. */
import type { ConversationInstallation, ChannelConnection } from '../../domain.ts';
import type { PersonalRequestSource } from './model.ts';
import type { ChannelSender, ChannelTaskLedger, IntakeView } from './channel-ledger.ts';
import { SelfExecutionError } from './self-protocol.ts';
import type { ConversationDestination, PersonalScheduleStore, ScheduleDeliveryOutcome, ScheduleRecord } from './schedule-store.ts';
import { type ScheduleExecutionSource, type ScheduleConversationSource } from './schedule-source.ts';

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
  /** Capture only an authenticated execution scene, independently of where a result will be sent. */
  capture(request: Parameters<ScheduleConversationDelivery['bind']>[0], userId: string): ScheduleConversationSource | null {
    if (request.source.provider !== 'dingtalk' || request.source.schedule) return null;
    const intake = this.ports.ledger.findKnowledgeIntake(request.source, request.agent);
    if (!intake || intake.sender.subjectKind === 'account' || (intake.userId !== null && intake.userId !== userId)
      || this.ports.resolveSender(intake.sender)?.userId !== userId) return null;
    const recorded = request.source.installation;
    if (recorded && (recorded.installationId !== intake.installationId || recorded.hostAccountId !== intake.hostAccountId
      || (recorded.conversationKind !== undefined && recorded.conversationKind !== intake.conversationKind))) return null;
    const installation = this.ports.installation(intake.hostAccountId, intake.installationId);
    if (!installation || installation.agentId !== request.agent.agentId) return null;
    const epoch = request.source.ingressContext?.bindingEpoch;
    if (epoch !== undefined && epoch !== installation.bindingEpoch) return null;
    const source: ScheduleConversationSource = { kind: 'conversation', provider: 'dingtalk', hostAccountId: intake.hostAccountId,
      installationId: intake.installationId, connectionId: intake.connectionId, connectionScope: intake.connectionScope,
      conversationId: intake.conversationId, conversationKind: intake.conversationKind,
      recipient: { ...intake.sender, subjectKind: intake.sender.subjectKind }, agentId: request.agent.agentId, ownerAccountId: userId,
      ...(Number.isSafeInteger(installation.bindingEpoch) ? { bindingEpoch: installation.bindingEpoch } : {}),
      ...(intake.conversationKind === 'group' ? { executionBinding: { epoch: installation.bindingEpoch, mode: installation.groupShareMode, shareSourceAccountId: installation.shareSourceAccountId } } : {}) };
    return this.validateSource(source) === null ? source : null;
  }
  /** Legacy recovery uses the creating request and its exact intake; delivery consent is not provenance. */
  executionSource(schedule: ScheduleRecord): ScheduleExecutionSource | null {
    if (schedule.executionSource !== null) return schedule.executionSource;
    const creator = this.ports.store.creationRequest(schedule);
    let source: ScheduleExecutionSource | null = null;
    if (creator) {
      if (creator.source.provider === 'dingtalk') source = this.capture(creator, schedule.userId);
      else if (creator.source.provider !== 'routine' && !creator.source.schedule) source = { kind: 'personal' };
    } else if (schedule.createdFromRequestId.startsWith('console:')) source = { kind: 'personal' };
    // A historical group must prove its original shared identity, not acquire the group's current one on upgrade.
    if (source?.kind === 'conversation' && source.conversationKind === 'group') {
      const d = schedule.destination;
      if (d.kind !== 'conversation' || d.consent.requestId !== schedule.createdFromRequestId || !d.executionBinding
        || d.installationId !== source.installationId || d.hostAccountId !== source.hostAccountId || d.agentId !== source.agentId
        || d.connectionId !== source.connectionId || d.conversationId !== source.conversationId) return null;
      source = { ...source, executionBinding: d.executionBinding };
      if (this.validateSource(source) !== null) return null;
    }
    if (!source) return null;
    if (source.kind === 'conversation' && source.conversationKind === 'direct' && creator?.source.ingressContext?.bindingEpoch === undefined
      && source.bindingEpoch !== undefined && source.bindingEpoch > 1) return null;
    if (!this.ports.store.captureExecutionSource(schedule, source)) return this.ports.store.get(schedule.userId, schedule.scheduleId)?.executionSource ?? null;
    return source;
  }
  validateSource(source: ScheduleConversationSource): string | null {
    const i = this.ports.installation(source.hostAccountId, source.installationId);
    if (!i || !i.enabled || i.state !== 'active') return 'installation_inactive';
    if (i.provider !== 'dingtalk' || i.connectionId !== source.connectionId || i.conversationId !== source.conversationId || i.agentId !== source.agentId) return 'installation_changed';
    if (source.bindingEpoch !== undefined && i.bindingEpoch !== source.bindingEpoch) return 'execution_binding_changed';
    if (source.executionBinding && (i.bindingEpoch !== source.executionBinding.epoch || i.groupShareMode !== source.executionBinding.mode || i.shareSourceAccountId !== source.executionBinding.shareSourceAccountId)) return 'execution_binding_changed';
    const c = this.ports.connection(source.hostAccountId, source.connectionId);
    if (!c?.enabled || c.provider !== 'dingtalk' || c.clientId !== source.recipient.clientId) return 'connection_disabled';
    if (source.connectionScope !== `dingtalk:${source.recipient.clientId}:${source.recipient.corpId}`) return 'connection_changed';
    if (this.ports.isUserEnabled?.(source.ownerAccountId) === false) return 'user_disabled';
    if (this.ports.resolveSender(source.recipient)?.userId !== source.ownerAccountId) return 'recipient_unbound';
    return null;
  }
  /** Source-only fence, safe to call before/after awaits and from scoped tool liveness callbacks. */
  executionAllowed(userId: string, request: { source: PersonalRequestSource; agent: { ownerAccountId: string; agentId: string } }): boolean {
    const origin = request.source.schedule;
    if (!origin || origin.userId !== userId) return false;
    const occurrence = this.ports.store.occurrence(origin.scheduleId, origin.scheduledFor);
    const schedule = occurrence?.schedule, source = occurrence?.executionSource;
    if (!schedule?.enabled || schedule.userId !== userId || schedule.ownerAccountId !== request.agent.ownerAccountId
      || schedule.agentId !== request.agent.agentId || source?.kind !== 'conversation'
      || JSON.stringify(schedule.executionSource) !== JSON.stringify(source)) return false;
    return source.ownerAccountId === userId && source.agentId === request.agent.agentId
      && request.source.connectionScope === source.connectionScope && request.source.conversationId === source.conversationId
      && request.source.installation?.hostAccountId === source.hostAccountId && request.source.installation?.installationId === source.installationId
      && request.source.installation?.conversationKind === source.conversationKind && this.validateSource(source) === null;
  }
  audienceAllowed(source: ScheduleExecutionSource, destination: import('./schedule-store.ts').ScheduleDestination): boolean {
    return source.kind !== 'conversation' || source.conversationKind !== 'group' || destination.kind !== 'conversation'
      || destination.deliveryTarget === 'initiator' || destination.conversationKind === 'direct'
      || (source.hostAccountId === destination.hostAccountId && source.installationId === destination.installationId
        && source.connectionId === destination.connectionId && source.conversationId === destination.conversationId);
  }
  /** Presentation-only view. It must never be used for task admission or knowledge authority. */
  deliveryIntake(intake: IntakeView): IntakeView | null {
    if (!intake.scheduleOrigin) return intake;
    const occurrence = this.ports.store.occurrence(intake.scheduleOrigin.scheduleId, intake.scheduleOrigin.scheduledFor);
    if (!occurrence || occurrence.destination.kind !== 'conversation') return null;
    const d = occurrence.destination;
    return { ...intake, hostAccountId: d.hostAccountId, installationId: d.installationId, connectionId: d.connectionId,
      connectionScope: d.connectionScope, conversationId: d.conversationId,
      conversationKind: d.deliveryTarget === 'initiator' ? 'direct' : d.conversationKind, sender: d.recipient,
      ingressRobotCode: d.robotCode ?? null };
  }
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
      conversationKind: intake.conversationKind, ...(target === 'initiator' ? { deliveryTarget: 'initiator' as const, robotCode: intake.ingressRobotCode! } : {}), recipient: { ...intake.sender, subjectKind: intake.sender.subjectKind }, agentId: request.agent.agentId,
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
    // A private recipient is authorized by the bot and sender binding, not the editing chat's Agent/share identity.
    if (d.conversationKind === 'group' && d.deliveryTarget !== 'initiator') {
      const i = this.ports.installation(d.hostAccountId, d.installationId);
      if (!i || !i.enabled || i.state !== 'active') return 'installation_inactive';
      if (i.connectionId !== d.connectionId || i.conversationId !== d.conversationId || i.agentId !== d.agentId || i.provider !== 'dingtalk') return 'installation_changed';
      if (i.groupShareMode === 'none' || i.shareSourceAccountId !== d.ownerAccountId) return 'not_shared_identity_owner';
    }
    const c = this.ports.connection(d.hostAccountId, d.connectionId);
    if (!c || !c.enabled || c.provider !== 'dingtalk' || c.clientId !== d.recipient.clientId) return 'connection_disabled';
    if (d.deliveryTarget === 'initiator' && (!d.robotCode || c.robotCode !== d.robotCode)) return 'robot_changed';
    if (this.ports.isUserEnabled?.(d.ownerAccountId) === false) return 'user_disabled';
    if ((d.conversationKind === 'direct' || d.deliveryTarget === 'initiator') && d.recipient.subjectKind !== 'staff') return 'recipient_unaddressable';
    if (d.connectionScope !== `dingtalk:${d.recipient.clientId}:${d.recipient.corpId}`) return 'connection_changed';
    if (this.ports.resolveSender(d.recipient)?.userId !== d.ownerAccountId) return 'recipient_unbound';
    return null;
  }
  async admitOccurrence(userId: string, input: { scheduleId: string; scheduledFor: number; agent: { ownerAccountId: string; agentId: string; revision: number }; input: string }, admitIntake: (intakeId: string) => Promise<string | null>): Promise<string | null> {
    const existing = this.ports.ledger.findScheduleIntake(input.scheduleId, input.scheduledFor);
    if (existing?.requestId) return existing.requestId;
    const occurrence = this.ports.store.occurrence(input.scheduleId, input.scheduledFor);
    if (!occurrence || occurrence.deliveryOutcome !== "pending") return null;
    const schedule = occurrence.schedule;
    const source = occurrence.executionSource ?? (schedule ? this.executionSource(schedule) : null);
    const d = occurrence.destination;
    const sourceError = source?.kind === 'conversation' ? this.validateSource(source) : null;
    const invalid = !schedule?.enabled || schedule.userId !== userId ? "schedule_changed"
      : source === null ? 'execution_source_unavailable'
      : source.kind !== 'conversation' || source.agentId !== input.agent.agentId || schedule.ownerAccountId !== input.agent.ownerAccountId ? 'execution_agent_changed'
      : !this.audienceAllowed(source, d) ? 'source_audience_changed'
      : (d.kind === 'conversation' ? this.validate(d) : null) ?? (sourceError === null ? null : `execution_source:${sourceError}`);
    if (invalid) { this.ports.store.recordDelivery(input.scheduleId, input.scheduledFor, `fallback:binding_invalid:${invalid}`); return null; }
    if (source?.kind !== 'conversation') return null;
    this.ports.store.captureOccurrenceSource(input.scheduleId, input.scheduledFor, source);
    const intakeId = existing?.intakeId ?? this.ports.ledger.submitIntake({ provider: "dingtalk", hostAccountId: source.hostAccountId, connectionId: source.connectionId,
      installationId: source.installationId, conversationId: source.conversationId, conversationKind: source.conversationKind, sender: source.recipient,
      messageId: `schedule:${input.scheduleId}:${input.scheduledFor}`, agentOwnerId: input.agent.ownerAccountId, agentId: input.agent.agentId, agentRevision: input.agent.revision,
      text: input.input, scheduleOrigin: { scheduleId: input.scheduleId, scheduledFor: input.scheduledFor, userId } }).intakeId;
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
    const { schedule, destination, executionSource } = occurrence;
    let reason: string | null = null;
    if (!schedule?.enabled || schedule.userId !== origin.userId
      || JSON.stringify(schedule.destination) !== JSON.stringify(destination)) reason = 'binding_invalid:schedule_changed';
    else if (!executionSource || executionSource.kind !== 'conversation' || executionSource.agentId !== intake.agentId
      || schedule.ownerAccountId !== intake.agentOwnerId || executionSource.installationId !== intake.installationId
      || executionSource.hostAccountId !== intake.hostAccountId || executionSource.connectionId !== intake.connectionId
      || executionSource.conversationId !== intake.conversationId || executionSource.conversationKind !== intake.conversationKind
      || JSON.stringify(schedule.executionSource) !== JSON.stringify(executionSource)) reason = 'binding_invalid:execution_source_changed';
    else if (!this.audienceAllowed(executionSource, destination)) reason = 'binding_invalid:source_audience_changed';
    else if (destination.kind === 'conversation' && destination.conversationKind === 'group' && destination.deliveryTarget !== 'initiator' && tainted) reason = 'private_result';
    else {
      const code = destination.kind === 'conversation' ? this.validate(destination) : null;
      const executionCode = this.validateSource(executionSource);
      if (code !== null) reason = `binding_invalid:${code}`;
      else if (executionCode !== null) reason = `binding_invalid:execution_source:${executionCode}`;
    }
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
    /** The run ended with nothing to say: record `silent` (once, only while nothing was sent) and let the pump skip the send. */
    silent: (record: { intakeId: string }): boolean => {
      const intake = intakeFor(record);
      const origin = intake?.scheduleOrigin;
      if (!intake || !origin) return false;
      const current = delivery.ports.store.occurrence(origin.scheduleId, origin.scheduledFor)?.deliveryOutcome;
      if (current === 'silent') return true;
      // Nothing is sent, so the private-result rule has nothing to guard; binding changes still decide through check().
      if (current !== 'pending' || !delivery.check(intake, false)) return false;
      delivery.record(intake, 'silent');
      return delivery.ports.store.occurrence(origin.scheduleId, origin.scheduledFor)?.deliveryOutcome === 'silent';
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

import { DingTalkAdapter } from "../src/channels/dingtalk/adapter.ts";
import type { DingTalkOpenApiPort } from "../src/channels/dingtalk/openapi.ts";
import type { StreamSendPort } from "../src/dispatch/stream-pump.ts";
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PersonalControlStore } from '../src/accounts/personal-tools/control-store.ts';
import { ChannelTaskLedger, type IntakeView } from '../src/accounts/personal-tools/channel-ledger.ts';
import { ScheduleAdmissionPending, ScheduleConversationDelivery, scheduleStreamFence } from '../src/accounts/personal-tools/schedule-conversation.ts';
import { ChannelTaskCoordinator } from '../src/accounts/personal-tools/channel-coordinator.ts';
import { ConversationFollowupStore } from '../src/accounts/personal-tools/conversation-followups.ts';
import { scheduleDestinationSchema } from '../src/accounts/personal-tools/schedule-store.ts';
import { runScheduleOperation } from '../src/accounts/personal-tools/self-schedule.ts';
import { RunEventLog } from '../src/accounts/personal-tools/run-events/log-store.ts';
import { ParentEventSink } from '../src/accounts/personal-tools/run-events/parent-sink.ts';
import { StreamDeliveryPump } from '../src/dispatch/stream-pump.ts';
import { createAppStreamVisibility } from '../src/app.ts';
import type { ChannelConnection, ConversationInstallation, AgentDefinition } from '../src/domain.ts';
import type { StreamStart, StreamUpdate } from '../src/channels/contracts.ts';
import type { PersonalRequestSource } from '../src/accounts/personal-tools/model.ts';

const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const NOW = Date.parse('2026-10-19T00:00:00Z');
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

function fixture(kind: 'direct' | 'group' = 'direct', pacing = false) {
  const clock = { at: NOW };
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'schedule-conversation-'))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  let control = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => control.close());
  let ledger = ChannelTaskLedger.open(root); cleanups.push(() => ledger.close());
  let store = control.schedules();
  const followups = ConversationFollowupStore.open(join(root, 'control', 'conversation-followups.sqlite')); cleanups.push(() => followups.close());
  const agent = { agentId: 'agent', revision: 1, enabled: true, kind: 'local' } as AgentDefinition;
  const installation = { installationId: 'installation', provider: 'dingtalk', connectionId: 'connection', conversationId: 'conversation-1234', agentId: 'agent', enabled: true, state: 'active', bindingEpoch: 1, groupShareMode: 'account', shareSourceAccountId: A } as ConversationInstallation;
  const connection = { connectionId: 'connection', provider: 'dingtalk', clientId: 'app', robotCode: 'fake-robot', enabled: true } as ChannelConnection;
  const installations = new Map([[installation.installationId, installation]]);
  const state = { userEnabled: true, bound: true, tainted: false, status: 'completed', resultText: 'digest result', question: null as string | null, reject: false, gate: null as Promise<void> | null };
  const traces: unknown[] = [], attentionTraces: { userId?: string; requestId?: string; kind: string; detail: unknown }[] = [], admissions: { source: PersonalRequestSource; installation?: unknown; scheduleOrigin?: unknown }[] = [];
  const facts = { isUserEnabled: () => state.userEnabled, installation: (_host: string, id: string) => installations.get(id) ?? null, connection: () => connection, resolveSender: (sender: { subjectId: string }) => state.bound ? { userId: sender.subjectId === 'staff-a' ? A : B } : null,
    trace: (userId: string, requestId: string, outcome: unknown) => { traces.push({ userId, requestId, outcome }); },
    ...(pacing ? { attention: true, now: () => clock.at, attentionTrace: (userId: string, requestId: string, kind: string, detail: unknown) => { attentionTraces.push({ userId, requestId, kind, detail }); } } : {}) };
  let conversations = new ScheduleConversationDelivery({ ledger, store, ...facts });
  const submitOrigin = (userId = A, subjectKind: "staff" | "open" = "staff") => {
    const { intakeId } = ledger.submitIntake({ provider: 'dingtalk', hostAccountId: A, connectionId: 'connection', installationId: 'installation', conversationId: installation.conversationId, conversationKind: kind,
      messageId: randomUUID(), ingressRobotCode: 'fake-robot', sender: { clientId: 'app', corpId: 'corp', subjectKind, subjectId: userId === A ? 'staff-a' : 'staff-b', displayName: 'Owner' }, agentOwnerId: A, agentId: 'agent', agentRevision: 1, text: 'schedule here' });
    ledger.claimIntakeById('origin', intakeId); const originRequestId = randomUUID(); ledger.settleIntake('origin', intakeId, { outcome: 'task', userId, requestId: originRequestId });
    ledger.enqueueDelivery({ intakeId, requestId: originRequestId, dedupeKey: 'result', kind: 'result', audience: 'initiator', targetKind: 'direct', text: 'origin answer' });
    const intake = ledger.getIntake(intakeId)!;
    return { source: { provider: 'dingtalk' as const, connectionScope: intake.connectionScope, conversationId: intake.conversationId, messageId: intake.messageId,
      installation: { installationId: intake.installationId, hostAccountId: A, conversationKind: kind } }, agent: { ownerAccountId: A, agentId: 'agent', revision: 1 } };
  };
  const request = submitOrigin();
  const otherConversation = () => {
    const other = { ...installation, installationId: 'other-installation', conversationId: 'other-group', agentId: 'other-agent' };
    installations.set(other.installationId, other);
    const { intakeId } = ledger.submitIntake({ provider: 'dingtalk', hostAccountId: A, connectionId: 'connection', installationId: other.installationId,
      conversationId: other.conversationId, conversationKind: 'group', messageId: randomUUID(), ingressRobotCode: 'fake-robot',
      sender: { clientId: 'app', corpId: 'corp', subjectKind: 'staff', subjectId: 'staff-a', displayName: 'Owner' },
      agentOwnerId: A, agentId: 'other-agent', agentRevision: 1, text: 'change delivery only' });
    ledger.claimIntakeById('other-origin', intakeId); ledger.settleIntake('other-origin', intakeId, { outcome: 'task', userId: A, requestId: randomUUID() });
    const intake = ledger.getIntake(intakeId)!;
    return { source: { provider: 'dingtalk' as const, connectionScope: intake.connectionScope, conversationId: intake.conversationId, messageId: intake.messageId,
      installation: { installationId: other.installationId, hostAccountId: A, conversationKind: 'group' as const } }, agent: { ownerAccountId: A, agentId: 'other-agent', revision: 1 }, binding: other };
  };
  const run = (operation: Parameters<typeof runScheduleOperation>[0]['operation'], args: unknown, userId = A, req: { source: PersonalRequestSource; agent: typeof request.agent } = request) => runScheduleOperation({ store, conversations, request: req, userId, requestId: 'creating-request', operation, args, now: NOW });
  const create = async () => {
    const receipt = await run('schedule_create', { message: 'digest', schedule: { kind: 'interval', everySeconds: 900 }, destination: 'conversation' });
    return store.get(A, receipt.schedule_id as string)!;
  };
  const log = new RunEventLog(root);
  const sinks = new Map<string, ParentEventSink>();
  const tasks = {
    admitChannelTask: async (_userId: string, input: { source: PersonalRequestSource; installation?: unknown; scheduleOrigin?: unknown }) => {
      admissions.push(input); const requestId = (input as { requestId?: string }).requestId ?? randomUUID();
      sinks.set(requestId, new ParentEventSink({ log, taskId: requestId, userId: A, isTerminal: () => false }));
      return { request: { requestId } };
    },
    channelTaskOutcome: async () => ({ status: state.status, resultText: state.status === 'completed' ? state.resultText : null, question: state.question, usedPersonalData: state.tainted }),
    recordChannelStep: () => {}, replyChannelTask: async () => { throw new Error('unexpected reply'); }, cancelTask: async () => {},
    channelSessionPartition: () => kind === 'group' ? 'a'.repeat(64) : null,
  };
  const coordinator = () => new ChannelTaskCoordinator({ ledger, followups, schedules: conversations, tasks: tasks as never, resolveSender: facts.resolveSender,
    admission: () => ({ allowed: true }), loadAgent: () => agent, policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: [] }),
    streaming: { modeInput: () => ({ producerSupported: true, connectionTemplateConfigured: true, verdict: { verifiedAt: 1, connectionId: 'connection', templateId: 'template', createIdempotent: true, resumeUpdateByStreamId: true, terminalRetryOk: true, isolatesStaleUpdates: true, maxUpdateChars: 3000, minUpdateIntervalMs: 1, notes: '' } }),
      sink: ({ taskId }) => sinks.get(taskId) ?? null, producerDrained: () => true, readPage: (taskId, after, limit) => log.readPage(taskId, after, limit), terminal: taskId => log.terminal(taskId) } });
  let c = coordinator();
  const occur = async (schedule: Awaited<ReturnType<typeof create>>, queued = false) => {
    store.materializeDue(schedule.nextRunAt!);
    const admission = conversations.admitOccurrence(schedule.userId, { scheduleId: schedule.scheduleId, scheduledFor: schedule.nextRunAt!, agent: request.agent, input: schedule.message }, async intakeId => queued ? null : c.admitScheduleIntake(intakeId));
    // A queued intake intentionally leaves the occurrence pending; it must not create a second task-page admission.
    if (queued) await expect(admission).rejects.toBeInstanceOf(ScheduleAdmissionPending);
    const id = queued ? null : await admission;
    if (id) store.resolveRun(schedule.scheduleId, schedule.nextRunAt!, 'created', { requestId: id }, NOW);
    if (!queued) await c.tick();
    return ledger.findScheduleIntake(schedule.scheduleId, schedule.nextRunAt!);
  };
  const starts: StreamStart[] = [], updates: StreamUpdate[] = [], plain: unknown[] = [];
  let tick = () => {};
  const now = Object.assign(() => clock.at, { subscribe: (listener: () => void) => { tick = listener; return () => { tick = () => {}; }; } });
  const activePumps: StreamDeliveryPump[] = [];
  const pump = (sendOverride?: StreamSendPort) => {
    const p = new StreamDeliveryPump({ ledger, scheduleFence: scheduleStreamFence(conversations), now,
      log: { readPage: (intakeId, after, limit) => log.readPage(ledger.getIntake(intakeId)?.requestId ?? intakeId, after, limit), finalBody: intakeId => log.finalBody(ledger.getIntake(intakeId)?.requestId ?? intakeId) },
      visibility: createAppStreamVisibility(ledger, () => true, () => false),
      send: sendOverride ?? { capabilities: () => ({ supportsStreaming: true, supportsFinalized: true, isolatesStaleUpdates: true }) as never,
        startStream: async input => { starts.push(input); if (state.gate) await state.gate; if (state.reject) throw new Error('fake DingTalk rejection'); return { providerMessageId: 'card', mode: 'proactive' }; },
        updateStream: async input => { updates.push(input); if (state.reject) throw new Error('fake DingTalk rejection'); return { providerMessageId: 'card', mode: 'proactive' }; },
        sendFinalized: async input => { plain.push(input); throw new Error('scheduled results must never use plain sends'); } } });
    activePumps.push(p); p.start(); cleanups.push(() => p.stop()); return p;
  };
  const restart = () => { for (const pump of activePumps.splice(0)) pump.stop(); control.close(); ledger.close(); control = PersonalControlStore.open(root, { isUserEnabled: () => true }); ledger = ChannelTaskLedger.open(root); store = control.schedules(); conversations = new ScheduleConversationDelivery({ ledger, store, ...facts }); c = coordinator(); };
  return { clock, attentionTraces, get store() { return store; }, get ledger() { return ledger; }, followups, get conversations() { return conversations; }, get c() { return c; }, run, create, occur, pump, starts, updates, plain, state, installation, connection, traces, admissions, request, submitOrigin, otherConversation, restart,
    send: async () => { tick(); await flush(); await Bun.sleep(0); }, outcome: (schedule: Awaited<ReturnType<typeof create>>) => store.listRuns(A, schedule.scheduleId, 1)[0] };
}

test.each(['direct', 'group'] as const)('%s binds consent and delivers the normal AI card to the exact conversation, once', async kind => {
  const f = fixture(kind), s = await f.create();
  expect(s.destination).toMatchObject({ kind: 'conversation', conversationKind: kind, consent: { at: NOW, requestId: 'creating-request' } });
  const intake = await f.occur(s); expect(intake?.scheduleOrigin).toMatchObject({ scheduleId: s.scheduleId, scheduledFor: s.nextRunAt });
  expect(f.admissions[0]).toMatchObject({ source: { provider: 'routine' }, installation: { conversationKind: kind }, scheduleOrigin: { scheduleId: s.scheduleId } });
  f.pump(); await f.send(); await f.send();
  expect(f.starts).toHaveLength(1); expect(f.starts[0]?.target).toMatchObject({ conversationId: 'conversation-1234', conversationKind: kind });
  if (kind === 'direct') expect(f.starts[0]?.target.senderId).toBe('staff-a');
  expect(f.starts[0]?.content).toContain('digest result');
  expect(f.updates).toHaveLength(1); expect(f.updates[0]?.final).toBe(true);
  expect(f.plain).toEqual([]); expect(f.ledger.listDeliveries({ intakeId: intake!.intakeId })).toEqual([]);
  expect(f.outcome(s)?.deliveryOutcome).toBe('delivered');
});

test('changing delivery in another Agent conversation keeps original task admission and sends only privately', async () => {
  const f = fixture(), original = await f.create(), request = f.otherConversation();
  await f.run('schedule_update', { schedule_id: original.scheduleId, expected_revision: 1, patch: { destination: 'initiator' } }, A, request);
  const schedule = f.store.get(A, original.scheduleId)!;
  expect(schedule.executionSource).toMatchObject({ conversationId: 'conversation-1234', agentId: 'agent' });
  f.restart();
  const intake = await f.occur(schedule);
  expect(intake).toMatchObject({ installationId: 'installation', conversationId: 'conversation-1234', conversationKind: 'direct', agentId: 'agent' });
  expect(f.admissions[0]).toMatchObject({ source: { conversationId: 'conversation-1234' }, installation: { installationId: 'installation' } });
  const fake = await fakeDingTalk(f); await f.send(); await f.send();
  expect(fake.deliveries).toHaveLength(1);
  expect(fake.deliveries[0]).toMatchObject({ userId: 'staff-a' });
  expect(fake.deliveries[0]).not.toHaveProperty('groupConversationId');
  expect(f.outcome(schedule)?.deliveryOutcome).toBe('delivered');
});

test('revoking original execution binding blocks a task even while its independent delivery binding is valid', async () => {
  const f = fixture(), original = await f.create(), request = f.otherConversation();
  await f.run('schedule_update', { schedule_id: original.scheduleId, expected_revision: 1, patch: { destination: 'initiator' } }, A, request);
  f.installation.enabled = false;
  const schedule = f.store.get(A, original.scheduleId)!;
  expect(await f.occur(schedule)).toBeNull();
  expect(f.admissions).toEqual([]);
  expect(f.outcome(schedule)?.reason).toBe('binding_invalid:execution_source:installation_inactive');
});

test('private delivery does not acquire execution dependencies on the conversation used to edit the recipient', async () => {
  const f = fixture(), original = await f.create(), request = f.otherConversation();
  await f.run('schedule_update', { schedule_id: original.scheduleId, expected_revision: 1, patch: { destination: 'initiator' } }, A, request);
  request.binding.groupShareMode = 'none'; request.binding.shareSourceAccountId = null; request.binding.agentId = 'replacement';
  const schedule = f.store.get(A, original.scheduleId)!;
  const intake = await f.occur(schedule);
  expect(intake).toMatchObject({ agentId: 'agent', conversationId: 'conversation-1234' });
  const fake = await fakeDingTalk(f); await f.send();
  expect(fake.deliveries).toHaveLength(1);
  expect(fake.deliveries[0]).toMatchObject({ userId: 'staff-a' });
  expect(fake.deliveries[0]).not.toHaveProperty('groupConversationId');
});

test('source-group authority cannot be republished into a different public group by changing delivery', async () => {
  const f = fixture('group');
  const created = await f.run('schedule_create', { message: 'read group knowledge', schedule: { kind: 'interval', everySeconds: 900 }, destination: 'initiator' });
  const original = f.store.get(A, created.schedule_id as string)!, request = f.otherConversation();
  await expect(f.run('schedule_update', { schedule_id: original.scheduleId, expected_revision: 1, patch: { destination: 'conversation' } }, A, request))
    .rejects.toMatchObject({ code: 'self_schedule_forbidden', details: { reason: 'source_audience_changed' } });
  // The send/admission fence also protects records written before this update check existed.
  f.store.update(A, original.scheduleId, 1, { destination: f.conversations.bind(request, A, 'changing-delivery', NOW) }, NOW);
  const schedule = f.store.get(A, original.scheduleId)!;
  expect(await f.occur(schedule)).toBeNull();
  expect(f.admissions).toEqual([]);
  expect(f.outcome(schedule)?.reason).toBe('binding_invalid:source_audience_changed');
});

test('a direct source rebound from A to B and back to A does not revive the old schedule', async () => {
  const f = fixture(), schedule = await f.create();
  f.installation.agentId = 'replacement'; f.installation.bindingEpoch += 1;
  f.installation.agentId = 'agent'; f.installation.bindingEpoch += 1;
  expect(await f.occur(schedule)).toBeNull();
  expect(f.admissions).toEqual([]);
  expect(f.outcome(schedule)?.reason).toBe('binding_invalid:execution_source:execution_binding_changed');
});

test('a conversation-created task still executes in its source when delivery is changed to task page', async () => {
  const f = fixture('group'), original = await f.create();
  await f.run('schedule_update', { schedule_id: original.scheduleId, expected_revision: 1, patch: { destination: 'task_page' } });
  const schedule = f.store.get(A, original.scheduleId)!;
  const intake = await f.occur(schedule);
  expect(intake).toMatchObject({ installationId: 'installation', conversationKind: 'group' });
  expect(f.admissions).toHaveLength(1);
  f.pump(); await f.send();
  expect(f.starts).toEqual([]); expect(f.plain).toEqual([]);
  expect(f.outcome(schedule)?.deliveryOutcome).toBe('delivered');
});

test.each(['direct', 'group'] as const)('%s scheduled knowledge access uses the admitted isolated session and keeps the visibility fence', async kind => {
  const f = fixture(kind), s = await f.create();
  const intake = (await f.occur(s))!;
  expect(intake.scopeKey).toBeTruthy();
  expect(f.ledger.requestUsedKnowledge(A, intake.requestId!)).toBe(false);
  expect(() => f.c.protectKnowledge(B, intake.requestId!)).toThrow();
  if (kind === 'group') {
    f.c.protectKnowledge(A, intake.requestId!, { groupAuthorized: true });
    expect(f.ledger.requestUsedKnowledge(A, intake.requestId!)).toBe(false);
  }
  f.c.protectKnowledge(A, intake.requestId!);
  expect(f.ledger.requestUsedKnowledge(A, intake.requestId!)).toBe(true);
  expect(f.ledger.getSession(intake.scopeKey!)?.taintedAt).not.toBeNull();
  f.restart();
  expect(f.ledger.requestUsedKnowledge(A, intake.requestId!)).toBe(true);
});

test('group member cannot bind, and shared owner withdrawal causes task-page fallback', async () => {
  const f = fixture('group');
  await expect(f.run('schedule_create', { message: 'm', schedule: { kind: 'interval', everySeconds: 900 }, destination: 'conversation' }, B, f.submitOrigin(B))).rejects.toMatchObject({ code: 'self_schedule_forbidden', details: { reason: 'not_shared_identity_owner' } });
  const s = await f.create(); f.installation.shareSourceAccountId = B;
  expect(await f.occur(s)).toBeNull(); expect(f.outcome(s)?.reason).toBe('binding_invalid:not_shared_identity_owner');
});

test('tainted group result stays in task page with private_result and no private or group message', async () => {
  const f = fixture('group'), s = await f.create(); f.state.tainted = true;
  const intake = await f.occur(s); f.pump(); await f.send();
  expect(f.outcome(s)?.reason).toBe('private_result'); expect(f.starts).toEqual([]); expect(f.plain).toEqual([]);
  expect(f.ledger.listDeliveries({ intakeId: intake!.intakeId })).toEqual([]);
  expect(f.traces).toContainEqual(expect.objectContaining({ outcome: 'fallback:private_result' }));
});

test.each(['installation', 'recipient', 'connection'] as const)('%s invalid at send time falls back without a send or retry', async invalid => {
  const f = fixture(), s = await f.create(); await f.occur(s);
  if (invalid === 'installation') f.installation.enabled = false;
  if (invalid === 'recipient') f.state.bound = false;
  if (invalid === 'connection') f.connection.enabled = false;
  f.pump(); await f.send(); await f.send();
  expect(f.starts).toEqual([]); expect(f.outcome(s)?.reason).toBe(`binding_invalid:${invalid === 'installation' ? 'execution_source:installation_inactive' : invalid === 'recipient' ? 'recipient_unbound' : 'connection_disabled'}`);
});

test('fake DingTalk rejection is terminal across pump restart; no retry, OTO or batch send', async () => {
  const f = fixture(), s = await f.create(); await f.occur(s); f.state.reject = true;
  const p = f.pump(); await f.send(); await f.send(); p.stop(); f.pump(); await f.send();
  expect(f.starts).toHaveLength(1); expect(f.updates).toEqual([]); expect(f.plain).toEqual([]);
  expect(f.outcome(s)?.reason).toBe('send_rejected:send_rejected');
});

test.each(['pause', 'delete'] as const)('%s blocks an already queued occurrence at admission and an admitted one at send', async action => {
  for (const queued of [false, true]) {
    const f = fixture(), s = await f.create(); await f.occur(s, queued);
    await f.run(`schedule_${action}`, { schedule_id: s.scheduleId, expected_revision: 1 });
    await f.c.tick(); f.pump(); await f.send();
    expect(f.starts).toEqual([]); if (queued) expect(f.admissions).toEqual([]);
  }
});

test('pause during card creation fences the awaited final update', async () => {
  const f = fixture(), s = await f.create(); await f.occur(s); const gate = Promise.withResolvers<void>(); f.state.gate = gate.promise;
  f.pump(); await f.send(); expect(f.starts).toHaveLength(1);
  await f.run('schedule_pause', { schedule_id: s.scheduleId, expected_revision: 1 }); gate.resolve(); await flush();
  expect(f.updates).toEqual([]); expect(f.outcome(s)?.reason).toBe('binding_invalid:schedule_changed');
});

test('destination can change conversation → task page → conversation; stores reopen with binding intact', async () => {
  const f = fixture(), s = await f.create();
  await f.run('schedule_update', { schedule_id: s.scheduleId, expected_revision: 1, patch: { destination: 'task_page' } });
  expect(f.store.get(A, s.scheduleId)?.destination).toEqual({ kind: 'task_page' });
  await f.run('schedule_update', { schedule_id: s.scheduleId, expected_revision: 2, patch: { destination: 'conversation' } });
  f.restart(); const restored = f.store.get(A, s.scheduleId)!;
  await f.occur(restored); f.pump(); await f.send();
  expect(f.starts).toHaveLength(1); expect(f.outcome(restored)?.deliveryOutcome).toBe('delivered');
});

test.each(['web', 'workbench', 'routine'] as const)('%s cannot choose conversation and receives supported destinations', async provider => {
  const f = fixture();
  const req = { ...f.request, source: { provider, connectionScope: provider, conversationId: A, messageId: 'message' } };
  await expect(f.run('schedule_create', { message: 'm', schedule: { kind: 'interval', everySeconds: 900 }, destination: 'conversation' }, A, req)).rejects.toMatchObject({
    code: 'self_destination_unsupported', details: { reason: 'no_conversation_source', supported: ['task_page'] },
  });
});

test('legacy conversation and scheduled conversation have separate unsupported reasons', async () => {
  const f = fixture();
  const legacy = { ...f.request, source: { ...f.request.source, installation: { installationId: 'installation', hostAccountId: A } } };
  await expect(runScheduleOperation({ store: f.store, conversations: f.conversations, request: legacy, userId: A, requestId: 'legacy', operation: 'schedule_create', args: { message: 'm', schedule: { kind: 'interval', everySeconds: 900 }, destination: 'conversation' }, now: NOW })).rejects.toMatchObject({
    code: 'self_destination_unsupported', details: { reason: 'legacy_source', supported: ['task_page'] },
  });
  const scheduled = { ...f.request, source: { ...f.request.source, schedule: { scheduleId: randomUUID(), scheduledFor: NOW, userId: A } } };
  await expect(runScheduleOperation({ store: f.store, conversations: f.conversations, request: scheduled, userId: A, requestId: 'scheduled', operation: 'schedule_create', args: { message: 'm', schedule: {}, destination: 'conversation' }, now: NOW })).rejects.toMatchObject({
    code: 'self_destination_unsupported', details: { reason: 'scheduled_run', supported: ['task_page'] },
  });
});

test('group ownership is rechecked for changes that keep posting; the owner can always pause, delete or move to the task page', async () => {
  const f = fixture('group'), s = await f.create();
  expect(f.conversations.availability(f.request, A).scheduleConversationKind).toBe('group');
  expect(f.conversations.availability(f.submitOrigin(B), B)).toMatchObject({ scheduleConversationKind: null, scheduleConversationReason: 'not_shared_identity_owner' });
  f.installation.shareSourceAccountId = B;
  for (const [operation, args] of [['schedule_update', { patch: { message: 'changed' } }], ['schedule_resume', {}]] as const) {
    await expect(f.run(operation, { schedule_id: s.scheduleId, expected_revision: 1, ...args })).rejects.toMatchObject({ code: 'self_schedule_forbidden', details: { reason: 'not_shared_identity_owner' } });
  }
  expect(f.store.get(A, s.scheduleId)?.revision).toBe(1);
  await f.run('schedule_pause', { schedule_id: s.scheduleId, expected_revision: 1 });
  await f.run('schedule_update', { schedule_id: s.scheduleId, expected_revision: 2, patch: { destination: 'task_page' } });
  expect(f.store.get(A, s.scheduleId)?.destination).toEqual({ kind: 'task_page' });
  await f.run('schedule_delete', { schedule_id: s.scheduleId, expected_revision: 3 });
  expect(f.store.get(A, s.scheduleId)).toBeNull();
});

test.each(['installation', 'recipient', 'connection'] as const)('%s invalid before occurrence creates no conversation intake and records fallback once', async invalid => {
  const f = fixture(), s = await f.create();
  if (invalid === 'installation') f.installation.enabled = false;
  if (invalid === 'recipient') f.state.bound = false;
  if (invalid === 'connection') f.connection.enabled = false;
  expect(await f.occur(s)).toBeNull();
  expect(await f.occur(s)).toBeNull();
  expect(f.admissions).toEqual([]);
  expect(f.outcome(s)?.deliveryOutcome).toMatch(/^fallback:binding_invalid:/);
});

test('uncertain card send after store restart never retries the occurrence', async () => {
  const f = fixture(), s = await f.create(); const intake = await f.occur(s);
  expect(f.store.beginSend(s.scheduleId, s.nextRunAt!, 'uncertain-before-crash')).toBe(true);
  f.restart(); f.pump(); await f.send(); await f.send();
  expect(f.starts).toEqual([]); expect(f.updates).toEqual([]); expect(f.plain).toEqual([]);
  expect(f.outcome(s)?.reason).toBe('send_rejected:send_uncertain');
  expect(f.ledger.getIntake(intake!.intakeId)?.requestId).toBe(intake!.requestId);
});

test('pause and resume cannot revive an already cancelled occurrence or duplicate its fallback trace', async () => {
  const f = fixture(), s = await f.create(); await f.occur(s);
  await f.run('schedule_pause', { schedule_id: s.scheduleId, expected_revision: 1 });
  await f.run('schedule_resume', { schedule_id: s.scheduleId, expected_revision: 2 });
  f.pump(); await f.send(); await f.send();
  expect(f.starts).toEqual([]); expect(f.outcome(s)?.reason).toBe('binding_invalid:schedule_changed');
  expect(f.traces.filter((trace: any) => trace.outcome === 'fallback:binding_invalid:schedule_changed')).toHaveLength(1);
});

async function fakeDingTalk(f: ReturnType<typeof fixture>, gate?: Promise<void>) {
  const cards: unknown[] = [], deliveries: unknown[] = [], updates: unknown[] = [], forbidden: string[] = [];
  const never = async (path: string): Promise<never> => { forbidden.push(path); throw new Error(`Forbidden fake send: ${path}`); };
  const api: DingTalkOpenApiPort = {
    sendDirect: () => never('OTO/batchSend'), sendGroup: () => never('group plain text'), sendFileMessage: () => never('file'),
    sendFinalizedCard: () => never('finalized fallback'), uploadMedia: () => never('upload'),
    replyEmotion: () => never('reaction'), recallEmotion: () => never('reaction'), updateCardParams: () => never('params'),
    createStream: () => never('legacy stream'),
    createTaskCard: async input => { cards.push(input); if (gate) await gate; return { outTrackId: input.streamId, created: true }; },
    deliverTaskCard: async input => { deliveries.push(input); return input.streamId; },
    updateStream: async input => { updates.push(input); },
  };
  const client = { connected: true, reconnecting: false, registerCallbackListener() { return this; }, registerAllEventListener() { return this; },
    connect: async () => {}, disconnect: () => {}, socketCallBackResponse: () => {}, getAccessToken: async () => 'fake-token' };
  const adapter = new DingTalkAdapter({ credentials: { getDingTalkSecret: () => ({ value: 'fake-secret', generation: 1 }) },
    acceptInbound: async () => { throw new Error('No live ingress'); }, clientFactory: () => client, accessTokenFetcher: async () => 'fake-token', openApi: api,
    streamDeliveryAllowed: id => { const record = f.ledger.streamRecord(id); return record !== null && scheduleStreamFence(f.conversations).allowed(record); },
  });
  await adapter.connect({ ...f.connection, robotCode: 'fake-robot', secretRef: 'fake-secret', secretGeneration: 1, revision: 1,
    streamingCardTemplateId: 'template', codingCardTemplateId: 'template', streamingCardContentKey: 'content', reactionEmoji: null } as ChannelConnection);
  cleanups.push(() => { void adapter.disconnect('connection'); });
  f.pump({ capabilities: () => ({ ...adapter.capabilities('connection'), isolatesStaleUpdates: true }),
    startStream: input => adapter.startStream(input), updateStream: input => adapter.updateStream(input), sendFinalized: input => adapter.sendFinalized(input) });
  return { cards, deliveries, updates, forbidden };
}

test.each(['direct', 'group'] as const)('%s scheduled delivery uses the real adapter AI-card API and never OTO/batchSend', async kind => {
  const f = fixture(kind), s = await f.create(); await f.occur(s);
  const fake = await fakeDingTalk(f); await f.send(); await f.send();
  expect(fake.cards).toHaveLength(1); expect(fake.deliveries).toHaveLength(1); expect(fake.updates).toHaveLength(1);
  expect(fake.deliveries[0]).toMatchObject({ streamId: f.ledger.findScheduleIntake(s.scheduleId, s.nextRunAt!)!.intakeId,
    robotCode: 'fake-robot', ...(kind === 'direct' ? { userId: 'staff-a' } : { groupConversationId: 'conversation-1234' }) });
  expect(fake.forbidden).toEqual([]); expect(f.outcome(s)?.deliveryOutcome).toBe('delivered');
});

test.each(['pause', 'delete'] as const)('%s while DingTalk creates the card prevents its subsequent delivery', async action => {
  const f = fixture(), s = await f.create(); await f.occur(s); const gate = Promise.withResolvers<void>();
  const fake = await fakeDingTalk(f, gate.promise); await f.send(); expect(fake.cards).toHaveLength(1);
  await f.run(`schedule_${action}`, { schedule_id: s.scheduleId, expected_revision: 1 }); gate.resolve(); await f.send();
  expect(fake.deliveries).toEqual([]); expect(fake.updates).toEqual([]); expect(fake.forbidden).toEqual([]);
  // Deleted schedules are hidden from the public history API; the durable occurrence still carries its cancellation.
  expect(f.store.occurrence(s.scheduleId, s.nextRunAt!)?.deliveryOutcome).toBe('fallback:binding_invalid:schedule_changed');
});

// Regression: a private request from a group must bind the authenticated sender,
// retain the source installation, and never create a group delivery.
test.each([A, B])('group initiator %s receives a private scheduled AI card after restart', async userId => {
  const f = fixture('group'), req = userId === A ? f.request : f.submitOrigin(userId);
  expect(f.conversations.availability(req, userId)).toMatchObject({ scheduleInitiatorAvailable: true });
  const receipt = await f.run('schedule_create', { message: 'private reminder', schedule: { kind: 'interval', everySeconds: 900 }, destination: 'initiator' }, userId, req);
  expect(receipt.destination).toMatchObject({ kind: 'conversation', conversationKind: 'direct', deliveryTarget: 'initiator' });
  const s = f.store.get(userId, receipt.schedule_id as string)!;
  expect(s.destination).toMatchObject({ conversationKind: 'group', conversationId: 'conversation-1234', deliveryTarget: 'initiator', recipient: { subjectId: userId === A ? 'staff-a' : 'staff-b' } });
  f.restart();
  const intake = await f.occur(s);
  expect(intake?.conversationKind).toBe('group');
  expect(f.admissions[0]).toMatchObject({ installation: { installationId: 'installation', conversationKind: 'group' } });
  expect(intake?.sender.subjectId).toBe(userId === A ? 'staff-a' : 'staff-b');
  const fake = await fakeDingTalk(f); await f.send(); await f.send();
  expect(fake.deliveries).toHaveLength(1);
  expect(fake.deliveries[0]).toMatchObject({ userId: userId === A ? 'staff-a' : 'staff-b' });
  expect(fake.deliveries[0]).not.toHaveProperty('groupConversationId');
  expect(fake.forbidden).toEqual([]);
  expect(f.store.listRuns(userId, s.scheduleId, 1)[0]?.deliveryOutcome).toBe('delivered');
});

test.each(['binding', 'connection', 'user'] as const)('private schedule rejects revoked %s before sending', async revoked => {
  const f = fixture('group');
  const receipt = await f.run('schedule_create', { message: 'private', schedule: { kind: 'interval', everySeconds: 900 }, destination: 'initiator' });
  const s = f.store.get(A, receipt.schedule_id as string)!;
  await f.occur(s);
  if (revoked === 'binding') f.state.bound = false;
  if (revoked === 'connection') f.connection.enabled = false;
  if (revoked === 'user') f.state.userEnabled = false;
  f.pump(); await f.send();
  expect(f.starts).toEqual([]); expect(f.plain).toEqual([]);
  expect(f.outcome(s)?.deliveryOutcome).toStartWith('fallback:binding_invalid:');
});

test('private schedule cannot forge a recipient or use an untrusted source', async () => {
  const f = fixture('group');
  await expect(f.run('schedule_create', { message: 'private', schedule: { kind: 'interval', everySeconds: 900 }, destination: 'initiator', user_id: B })).rejects.toMatchObject({ code: 'self_invalid_input' });
  await expect(f.run('schedule_create', { message: 'private', schedule: { kind: 'interval', everySeconds: 900 }, destination: 'initiator' }, B, f.request)).rejects.toMatchObject({ code: 'self_destination_unsupported' });
});


test('initiator private delivery rejects open identities and robot replacement', async () => {
  const f = fixture('group'), openRequest = f.submitOrigin(A, 'open');
  expect(f.conversations.availability(openRequest, A).scheduleInitiatorAvailable).toBe(false);
  await expect(f.run('schedule_create', { message: 'private', schedule: { kind: 'interval', everySeconds: 900 }, destination: 'initiator' }, A, openRequest)).rejects.toMatchObject({ code: 'self_destination_unsupported' });
  const receipt = await f.run('schedule_create', { message: 'private', schedule: { kind: 'interval', everySeconds: 900 }, destination: 'initiator' });
  const s = f.store.get(A, receipt.schedule_id as string)!;
  await f.occur(s); f.connection.robotCode = 'different-robot';
  f.pump(); await f.send();
  expect(f.starts).toEqual([]);
  expect(f.outcome(s)?.deliveryOutcome).toBe('fallback:binding_invalid:robot_changed');
});

test('explicit private schedule keeps private results out of the group and cannot resend after restart', async () => {
  const f = fixture('group');
  const receipt = await f.run('schedule_create', { message: 'private', schedule: { kind: 'interval', everySeconds: 900 }, destination: 'initiator' });
  const s = f.store.get(A, receipt.schedule_id as string)!;
  f.state.tainted = true;
  await f.occur(s); const fake = await fakeDingTalk(f); await f.send();
  expect(fake.deliveries).toHaveLength(1);
  expect(fake.deliveries[0]).toMatchObject({ userId: 'staff-a' });
  expect(f.outcome(s)?.deliveryOutcome).toBe('delivered');
  f.restart(); await f.occur(s); const restarted = await fakeDingTalk(f); await f.send();
  expect(fake.deliveries).toHaveLength(1); expect(restarted.deliveries).toEqual([]);
});


test('stored private destination requires a frozen robot while old conversation bindings stay readable', async () => {
  const f = fixture('group'), ordinary = await f.create();
  expect(scheduleDestinationSchema.safeParse(ordinary.destination).success).toBe(true);
  expect(scheduleDestinationSchema.safeParse({ ...ordinary.destination, deliveryTarget: 'initiator' }).success).toBe(false);
});

test.each(["withdraw", "replace", "epoch"] as const)("private scheduled delivery never changes execution identity after share %s", async change => {
  const f = fixture("group");
  const receipt = await f.run("schedule_create", { message: "private", schedule: { kind: "interval", everySeconds: 900 }, destination: "initiator" });
  const schedule = f.store.get(A, receipt.schedule_id as string)!;
  if (change === "withdraw") { f.installation.groupShareMode = "none"; f.installation.shareSourceAccountId = null; }
  if (change === "replace") f.installation.shareSourceAccountId = B;
  if (change === "epoch") f.installation.bindingEpoch += 1;
  expect(await f.occur(schedule)).toBeNull();
  expect(f.admissions).toEqual([]);
  expect(f.outcome(schedule)?.reason).toBe("binding_invalid:execution_source:execution_binding_changed");
});

describe('typed outcomes: a scheduled run that has nothing to report ends silent', () => {
  test('NO_REPLY sends no card, no message, records silent once and traces it; a restart sends nothing either', async () => {
    const f = fixture(), s = await f.create(); f.state.resultText = 'NO_REPLY'; await f.occur(s);
    const p = f.pump(); await f.send(); await f.send();
    expect(f.starts).toEqual([]); expect(f.updates).toEqual([]); expect(f.plain).toEqual([]);
    expect(f.outcome(s)?.deliveryOutcome).toBe('silent');
    expect(f.traces.filter(t => (t as { outcome: unknown }).outcome === 'silent')).toHaveLength(1);
    p.stop(); f.pump(); await f.send();
    expect(f.starts).toEqual([]); expect(f.outcome(s)?.deliveryOutcome).toBe('silent');
  });
  test('the sentinel inside a longer answer is an ordinary answer', async () => {
    const f = fixture(), s = await f.create(); f.state.resultText = 'NO_REPLY 以外还有变化'; await f.occur(s);
    f.pump(); await f.send(); await f.send();
    expect(f.starts).toHaveLength(1); expect(f.outcome(s)?.deliveryOutcome).toBe('delivered');
  });
  test('a normal answer creates no card while the run works, then exactly one final card', async () => {
    const f = fixture(), s = await f.create(); f.state.status = 'running'; await f.occur(s);
    f.pump(); await f.send(); await f.send();
    expect(f.starts).toEqual([]); expect(f.updates).toEqual([]); expect(f.outcome(s)?.deliveryOutcome).toBeUndefined();
    f.state.status = 'completed'; await f.c.tick(); await f.send(); await f.send();
    expect(f.starts).toHaveLength(1); expect(f.starts[0]?.content ?? '').not.toContain('NO_REPLY');
    expect(f.updates).toHaveLength(1); expect(f.updates[0]?.final).toBe(true); expect(f.updates[0]?.content).toContain('digest result');
    expect(f.outcome(s)?.deliveryOutcome).toBe('delivered');
  });
  test.each(['failed', 'cancelled'] as const)('a %s occurrence is delivered as before, even when its text is the sentinel', async status => {
    const f = fixture(), s = await f.create(); f.state.resultText = 'NO_REPLY'; f.state.status = status; await f.occur(s);
    f.pump(); await f.send(); await f.send();
    expect(f.starts).toHaveLength(1); expect(f.updates.at(-1)?.final).toBe(true);
    expect(f.outcome(s)?.deliveryOutcome).toBe('delivered');
  });
  test('a question from a scheduled run is shown on a card created at that moment', async () => {
    const f = fixture(), s = await f.create(); f.state.status = 'waiting_for_input'; f.state.question = '要继续吗？'; await f.occur(s);
    f.pump(); await f.send(); await f.send();
    expect(f.starts).toHaveLength(1);
    expect([...f.starts, ...f.updates].map(item => item.content ?? '').join('\n')).toContain('要继续吗？');
    expect(f.outcome(s)?.deliveryOutcome).toBeUndefined();
  });
  test('a crash after the send began keeps the uncertain semantics, silent never overrides a started send', async () => {
    const f = fixture(), s = await f.create(); await f.occur(s);
    expect(f.store.beginSend(s.scheduleId, s.nextRunAt!, 'k1')).toBe(true);
    f.state.resultText = 'NO_REPLY';
    expect(f.store.recordSilent(s.scheduleId, s.nextRunAt!)).toBe(false);
    f.pump(); await f.send(); await f.send();
    expect(f.starts).toEqual([]); expect(f.outcome(s)?.deliveryOutcome).toBe('fallback:send_rejected:send_uncertain');
  });
});

describe('pacing policy: proactive results earn attention', () => {
  const next = (f: ReturnType<typeof fixture>, id: string) => f.store.get(A, id)!;
  const kinds = (f: ReturnType<typeof fixture>) => f.attentionTraces.map(t => t.kind);

  test('a recurring notify that repeats what was already told is suppressed, recorded and traced; changed content is delivered', async () => {
    const f = fixture('direct', true), s = await f.create(); await f.occur(s);
    f.pump(); await f.send(); await f.send();
    expect(f.starts).toHaveLength(1); expect(f.outcome(s)?.deliveryOutcome).toBe('delivered');
    const second = next(f, s.scheduleId); expect(second.nextRunAt).not.toBe(s.nextRunAt);
    f.clock.at += 900_000; await f.occur(second); await f.send(); await f.send(); await f.send();
    expect(f.starts).toHaveLength(1);
    expect(f.store.listRuns(A, s.scheduleId, 1)[0]?.deliveryOutcome).toBe('suppressed');
    expect(kinds(f)).toEqual(['attention.suppressed']);
    expect(f.attentionTraces[0]?.detail).toMatchObject({ reason: 'repeat' });
    // The next one says something new: it goes out.
    const third = next(f, s.scheduleId); f.state.resultText = '有了新的变化'; f.clock.at += 900_000; await f.occur(third); await f.send(); await f.send(); await f.send();
    expect(f.starts).toHaveLength(2); expect(f.store.listRuns(A, s.scheduleId, 1)[0]?.deliveryOutcome).toBe('delivered');
  });

  test('repeat suppression expires with its window', async () => {
    const f = fixture('direct', true), s = await f.create(); await f.occur(s);
    f.pump(); await f.send(); await f.send();
    f.store.attention().setPolicy('schedule', s.scheduleId, A, { repeatSuppression: { enabled: true, windowHours: 1 } }, NOW);
    f.clock.at += 2 * 3_600_000; await f.occur(next(f, s.scheduleId)); await f.send(); await f.send(); await f.send();
    expect(f.starts).toHaveLength(2);
  });

  test('two results for the same destination inside the merge window become one combined message', async () => {
    const f = fixture('direct', true), one = await f.create(), two = await f.create();
    await f.occur(one); f.state.status = 'running'; await f.occur(two);
    f.pump(); await f.send(); await f.send();
    expect(f.starts).toEqual([]);                       // the first waits for the other, which is still running
    expect(f.store.listRuns(A, one.scheduleId, 1)[0]?.deliveryOutcome).toBe('deferred');
    f.state.status = 'completed'; await f.c.tick(); f.clock.at += 5_000; await f.send(); await f.send(); await f.send(); f.clock.at += 5_000; await f.send(); await f.send(); await f.send();
    expect(f.starts).toHaveLength(1);
    const text = [f.starts[0]?.content ?? '', ...f.updates.map(u => u.content ?? '')].join('\n');
    expect(text).toContain('合并 2 条检查结果'); expect(text.match(/digest result/g)?.length).toBeGreaterThanOrEqual(2);
    const outcomes = [one, two].map(s => f.store.listRuns(A, s.scheduleId, 1)[0]!.deliveryOutcome);
    expect(outcomes.filter(o => o === 'delivered')).toHaveLength(1);
    expect(outcomes.filter(o => typeof o === 'string' && o.startsWith('merged:'))).toHaveLength(1);
    expect(kinds(f)).toContain('attention.merged');
  });

  test('results that are both ready are combined at once, one message, the other occurrence recorded as merged', async () => {
    const f = fixture('direct', true), one = await f.create(), two = await f.create();
    await f.occur(one); await f.occur(two);
    f.pump();
    for (let i = 0; i < 4; i++) { f.clock.at += 5_000; await f.send(); await f.send(); await f.send(); }   // ids are random: whichever leads, a few rechecks suffice
    expect(f.starts).toHaveLength(1); expect(f.starts[0]?.content).toContain('合并 2 条检查结果');
    expect([one, two].map(s => f.store.listRuns(A, s.scheduleId, 1)[0]!.deliveryOutcome).sort()[0]).toBe('delivered');
    f.restart(); f.pump(); await f.send(); await f.send();
    expect(f.starts).toHaveLength(1);
  });

  test('a merge never outlives its window: a sibling that never finishes does not hold the result forever', async () => {
    const f = fixture('direct', true), one = await f.create(), two = await f.create();
    await f.occur(one); f.state.status = 'running'; await f.occur(two);
    f.pump(); await f.send(); await f.send();
    expect(f.starts).toEqual([]);
    f.clock.at += 11 * 60_000; await f.send(); await f.send(); await f.send();
    expect(f.starts).toHaveLength(1); expect(f.store.listRuns(A, one.scheduleId, 1)[0]?.deliveryOutcome).toBe('delivered');
  });

  test('a notify during quiet hours is deferred to the window end, survives a restart, and is then delivered', async () => {
    const f = fixture('direct', true), s = await f.create();
    // 08:00 in Asia/Shanghai is NOW; the window ends at 09:00 local.
    f.store.attention().setPolicy('schedule', s.scheduleId, A, { quietHours: { start: '07:00', end: '09:00' } }, NOW);
    await f.occur(s); f.pump(); await f.send(); await f.send();
    expect(f.starts).toEqual([]); expect(f.store.listRuns(A, s.scheduleId, 1)[0]?.deliveryOutcome).toBe('deferred');
    const item = f.store.attention().get(s.scheduleId, s.nextRunAt!)!; expect(item.state).toBe('deferred'); expect(item.until).toBe(NOW + 3_600_000);
    expect(f.attentionTraces).toMatchObject([{ kind: 'attention.deferred', detail: { reason: 'quiet_hours', until: NOW + 3_600_000 } }]);
    f.restart(); f.pump(); f.clock.at += 30 * 60_000; await f.send(); await f.send();
    expect(f.starts).toEqual([]); expect(f.attentionTraces).toHaveLength(1);
    f.clock.at = NOW + 3_600_000 + 1_000; await f.send(); await f.send(); await f.send();
    expect(f.starts).toHaveLength(1); expect(f.store.listRuns(A, s.scheduleId, 1)[0]?.deliveryOutcome).toBe('delivered');
  });

  test('failed, uncertain and needs_decision outcomes go out at once, inside quiet hours and ahead of a told digest', async () => {
    for (const status of ['failed', 'unknown', 'waiting_for_input'] as const) {
      const f = fixture('direct', true), s = await f.create();
      f.store.attention().setPolicy('schedule', s.scheduleId, A, { quietHours: { start: '07:00', end: '09:00' } }, NOW);
      f.state.status = status; f.state.question = status === 'waiting_for_input' ? '要继续吗？' : null; await f.occur(s);
      f.pump(); await f.send(); await f.send();
      expect(f.starts.length).toBeGreaterThanOrEqual(1);
      expect(f.store.attention().get(s.scheduleId, s.nextRunAt!)).toBeNull();
      expect(f.attentionTraces).toEqual([]);
    }
  });

  test('a one-shot the person asked for is not paced', async () => {
    const f = fixture('direct', true);
    const receipt = await f.run('schedule_create', { message: 'remind me', schedule: { kind: 'once', at: new Date(NOW + 900_000).toISOString() }, destination: 'conversation' });
    const s = f.store.get(A, receipt.schedule_id as string)!;
    f.store.attention().setPolicy('agent', `${A}:agent`, A, { quietHours: { start: '07:00', end: '09:00' } }, NOW);
    await f.occur(s); f.pump(); await f.send(); await f.send();
    expect(f.starts).toHaveLength(1); expect(f.attentionTraces).toEqual([]);
  });

  test('the Agent setting applies to its schedules and a schedule override wins over it', async () => {
    const f = fixture('direct', true), s = await f.create(), attention = f.store.attention();
    attention.setPolicy('agent', `${A}:agent`, A, { quietHours: { start: '07:00', end: '09:00' } }, NOW);
    expect(attention.policyFor(A, 'agent', s.scheduleId).quietHours).toEqual({ start: '07:00', end: '09:00' });
    attention.setPolicy('schedule', s.scheduleId, A, { quietHours: null }, NOW);
    expect(attention.policyFor(A, 'agent', s.scheduleId).quietHours).toBeNull();
    await f.occur(s); f.pump(); await f.send(); await f.send();
    expect(f.starts).toHaveLength(1);
  });

  test('with pacing off (no attention port) every result goes out as before', async () => {
    const f = fixture('direct', false), s = await f.create(); await f.occur(s);
    f.store.attention().setPolicy('schedule', s.scheduleId, A, { quietHours: { start: '07:00', end: '09:00' } }, NOW);
    f.pump(); await f.send(); await f.send();
    expect(f.starts).toHaveLength(1);
  });

  test('disallowed terminal scheduled streams settle and leave pendingStreamIds even with pacing enabled', async () => {
    const f = fixture('direct', true), s = await f.create();
    const intake = (await f.occur(s))!;
    // Simulate a closed occurrence whose delivery already fell back (e.g. after a send_timeout) while stream_record still has unacked target_version.
    expect(f.store.beginSend(s.scheduleId, s.nextRunAt!, 'timed-out-send')).toBe(true);
    f.store.recordDelivery(s.scheduleId, s.nextRunAt!, 'fallback:send_rejected:send_timeout');
    expect(f.ledger.pendingStreamIds()).toContain(intake.intakeId);

    const p = f.pump();
    await f.send();
    expect(f.starts).toEqual([]);
    expect(f.plain).toEqual([]);
    expect(f.ledger.pendingStreamIds()).toEqual([]);

    // Stays out of pendingStreamIds after restart.
    p.stop();
    f.restart();
    expect(f.ledger.pendingStreamIds()).toEqual([]);
  });
});

test('a routine yields while the conversation has live user work, then runs once the user task ends', async () => {
  const f = fixture('direct'), s = await f.create();
  const { intakeId: userIntakeId } = f.ledger.submitIntake({ provider: 'dingtalk', hostAccountId: A, connectionId: 'connection', installationId: 'installation',
    conversationId: f.installation.conversationId, conversationKind: 'direct', messageId: randomUUID(), ingressRobotCode: 'fake-robot',
    sender: { clientId: 'app', corpId: 'corp', subjectKind: 'staff', subjectId: 'staff-a', displayName: 'Owner' },
    agentOwnerId: A, agentId: 'agent', agentRevision: 1, text: 'user is working' });
  f.ledger.claimIntakeById('user-origin', userIntakeId);
  const userRequestId = randomUUID();
  f.ledger.settleIntake('user-origin', userIntakeId, { outcome: 'task', userId: A, requestId: userRequestId });
  f.state.status = 'running';
  const before = f.admissions.length;
  f.store.materializeDue(s.nextRunAt!);
  const admit = () => f.conversations.admitOccurrence(s.userId, { scheduleId: s.scheduleId, scheduledFor: s.nextRunAt!, agent: f.request.agent, input: s.message }, intakeId => f.c.admitScheduleIntake(intakeId));
  await expect(admit()).rejects.toBeInstanceOf(ScheduleAdmissionPending);
  const routineIntake = f.ledger.findScheduleIntake(s.scheduleId, s.nextRunAt!)!;
  expect(routineIntake.requestId).toBeNull();
  expect(f.ledger.getIntake(routineIntake.intakeId)?.state).toBe('queued');
  expect(f.admissions.length).toBe(before);
  expect(f.outcome(s)?.deliveryOutcome ?? 'pending').toBe('pending');
  await f.c.tick();
  expect(f.ledger.getIntake(routineIntake.intakeId)?.outcome ?? null).toBeNull();
  expect(f.ledger.getIntake(routineIntake.intakeId)?.state).toBe('queued');
  await expect(admit()).rejects.toBeInstanceOf(ScheduleAdmissionPending);
  expect(f.admissions.length).toBe(before);
  f.ledger.enqueueDelivery({ intakeId: userIntakeId, requestId: userRequestId, dedupeKey: 'result', kind: 'result', audience: 'conversation', targetKind: 'conversation', text: 'user answer' });
  const requestId = await admit();
  expect(typeof requestId).toBe('string');
  expect(f.admissions.length).toBe(before + 1);
});

test('a routine yields to queued user messages of the same conversation but not to another conversation', async () => {
  const f = fixture('direct'), s = await f.create();
  const submitUser = (conversationId: string, installationId = 'installation') => f.ledger.submitIntake({ provider: 'dingtalk', hostAccountId: A, connectionId: 'connection', installationId,
    conversationId, conversationKind: 'direct', messageId: randomUUID(), ingressRobotCode: 'fake-robot',
    sender: { clientId: 'app', corpId: 'corp', subjectKind: 'staff', subjectId: 'staff-a', displayName: 'Owner' },
    agentOwnerId: A, agentId: 'agent', agentRevision: 1, text: 'pending user message' }).intakeId;
  const elsewhere = submitUser('other-conversation', 'other-installation');
  f.store.materializeDue(s.nextRunAt!);
  const admit = () => f.conversations.admitOccurrence(s.userId, { scheduleId: s.scheduleId, scheduledFor: s.nextRunAt!, agent: f.request.agent, input: s.message }, intakeId => f.c.admitScheduleIntake(intakeId));
  expect(typeof await admit()).toBe('string');
  expect(f.ledger.getIntake(elsewhere)?.state).toBe('queued');
  const second = await f.create();
  const here = submitUser(f.installation.conversationId);
  f.store.materializeDue(second.nextRunAt!);
  const admitSecond = () => f.conversations.admitOccurrence(second.userId, { scheduleId: second.scheduleId, scheduledFor: second.nextRunAt!, agent: f.request.agent, input: second.message }, intakeId => f.c.admitScheduleIntake(intakeId));
  await expect(admitSecond()).rejects.toBeInstanceOf(ScheduleAdmissionPending);
  expect(f.ledger.findScheduleIntake(second.scheduleId, second.nextRunAt!)?.requestId ?? null).toBeNull();
  expect(f.ledger.getIntake(here)?.state).toBe('queued');
});

test('requeueIntake returns only the owner\u2019s claimed row to queued and refuses anything else', () => {
  const f = fixture('direct');
  const { intakeId } = f.ledger.submitIntake({ provider: 'dingtalk', hostAccountId: A, connectionId: 'connection', installationId: 'installation',
    conversationId: f.installation.conversationId, conversationKind: 'direct', messageId: randomUUID(), ingressRobotCode: 'fake-robot',
    sender: { clientId: 'app', corpId: 'corp', subjectKind: 'staff', subjectId: 'staff-a', displayName: 'Owner' },
    agentOwnerId: A, agentId: 'agent', agentRevision: 1, text: 'routine body' });
  expect(() => f.ledger.requeueIntake('someone', intakeId)).toThrow();
  f.ledger.claimIntakeById('owner', intakeId);
  expect(() => f.ledger.requeueIntake('someone', intakeId)).toThrow();
  f.ledger.requeueIntake('owner', intakeId);
  const row = f.ledger.getIntake(intakeId)!;
  expect(row.state).toBe('queued');
  expect(f.ledger.claimIntakeById('owner', intakeId)?.text).toBe('routine body');
  f.ledger.settleIntake('owner', intakeId, { outcome: 'rejected', reason: 'schedule_changed' });
  expect(() => f.ledger.requeueIntake('owner', intakeId)).toThrow();
});

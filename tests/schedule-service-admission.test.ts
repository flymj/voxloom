import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PersonalToolsService } from '../src/accounts/personal-tools/service.ts';
import { ChannelTaskLedger } from '../src/accounts/personal-tools/channel-ledger.ts';
import { ChannelTaskCoordinator } from '../src/accounts/personal-tools/channel-coordinator.ts';
import { PersonalScheduleHost } from '../src/accounts/personal-tools/schedule-host.ts';
import { ScheduleConversationDelivery } from '../src/accounts/personal-tools/schedule-conversation.ts';
import type { ConversationDestination } from '../src/accounts/personal-tools/schedule-store.ts';
import type { AgentDefinition, ChannelConnection, ConversationInstallation } from '../src/domain.ts';

const USER = '11111111-1111-4111-8111-111111111111', NOW = Date.parse('2026-10-19T00:00:00Z');
const cleanups: (() => void)[] = [];
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close(); });
const PLATFORM = '00000000-0000-4000-8000-000000000000';
function fixture(kind: 'group' | 'direct' = 'direct', ownerAccountId = USER) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'schedule-service-admission-'))); cleanups.push(() => removeBuiltinFixture(root));
  const service = new PersonalToolsService({ platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ownerAccountId === USER ? ({ revision: 1, catalogRevision: 1, actionIds: ['dws.doc.search'] }) : null }); cleanups.push(() => service.close());
  const access = { channelAllowed: true, recipientUserId: USER };
  const ledger = ChannelTaskLedger.open(root); cleanups.push(() => ledger.close());
  const installation = { installationId: 'installation', connectionId: 'connection', provider: 'dingtalk', enabled: true, state: 'active', agentId: 'agent', conversationId: 'conversation', groupShareMode: 'account', shareSourceAccountId: USER } as ConversationInstallation;
  const delivery = new ScheduleConversationDelivery({ ledger, store: service.schedules(), installation: () => installation,
    connection: () => ({ clientId: 'app', enabled: true, provider: 'dingtalk' }) as ChannelConnection, resolveSender: () => ({ userId: access.recipientUserId }),
    trace: (userId, requestId, outcome) => service.recordChannelStep(userId, requestId, { kind: 'channel.schedule_delivery', title: '定时任务投递结果', detail: { outcome } }) });
  const agent = { ownerAccountId, agentId: 'agent', revision: 1 };
  const definition = { ...agent, kind: 'local', enabled: true, modelId: 'fixture.model' } as unknown as AgentDefinition;
  const coordinator = new ChannelTaskCoordinator({ ledger, schedules: delivery, tasks: service, resolveSender: () => ({ userId: USER }), admission: () => access.channelAllowed ? ({ allowed: true }) : ({ allowed: false, reason: 'permission_disabled' }),
    loadAgent: () => definition, policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: ['dws.doc.search'] }) });
  service.setScheduleConversations(delivery, (user, input) => delivery.admitOccurrence(user, input, id => coordinator.admitScheduleIntake(id)));
  const destination: ConversationDestination = { kind: 'conversation', provider: 'dingtalk', hostAccountId: USER, installationId: 'installation', connectionId: 'connection',
    connectionScope: 'dingtalk:app:corp', conversationId: 'conversation', conversationKind: kind,
    recipient: { clientId: 'app', corpId: 'corp', subjectKind: 'staff', subjectId: 'staff', displayName: 'Owner' }, agentId: 'agent', ownerAccountId: USER, consent: { at: NOW, requestId: 'creating-request' } };
  const schedule = service.schedules().create({ userId: USER, ownerAccountId, agentId: 'agent', message: 'digest', schedule: { kind: 'interval', everySeconds: 900 }, destination, createdFromRequestId: 'creating-request', now: NOW });
  service.schedules().materializeDue(schedule.nextRunAt!);
  const input = { scheduleId: schedule.scheduleId, scheduledFor: schedule.nextRunAt!, agent, input: schedule.message };
  return { service, ledger, delivery, coordinator, installation, schedule, input, definition, access };
}

test.each(['direct', 'group'] as const)('%s scheduled channel admission is one routine task with recorded conversation kind', async kind => {
  const f = fixture(kind);
  const first = await f.service.admitScheduledTask(USER, f.input), second = await f.service.admitScheduledTask(USER, f.input);
  expect(first.request.requestId).toBe(second.request.requestId);
  const intake = f.ledger.findScheduleIntake(f.schedule.scheduleId, f.schedule.nextRunAt!)!;
  expect(intake.requestId).toBe(first.request.requestId);
  expect(intake.conversationKind).toBe(kind);
  expect(first.request.source.provider).toBe('routine');
  expect(await f.service.tasks(USER, 20)).toHaveLength(1);
});

test('invalid group owner creates exactly one task-page result and a persistent fallback trace', async () => {
  const f = fixture('group'); f.installation.shareSourceAccountId = null;
  const first = await f.service.admitScheduledTask(USER, f.input), second = await f.service.admitScheduledTask(USER, f.input);
  expect(second.request.requestId).toBe(first.request.requestId);
  expect(f.ledger.findScheduleIntake(f.schedule.scheduleId, f.schedule.nextRunAt!)).toBeNull();
  expect(f.service.schedules().occurrence(f.schedule.scheduleId, f.schedule.nextRunAt!)?.deliveryOutcome).toBe('fallback:binding_invalid:not_shared_identity_owner');
  const trace = await f.service.trace(USER, first.request.requestId, { after: 0, limit: 200 });
  expect(trace.steps.filter(step => step.kind === 'channel.schedule_delivery').map(step => step.detail)).toEqual([{ outcome: 'fallback:binding_invalid:not_shared_identity_owner' }]);
  expect(await f.service.tasks(USER, 20)).toHaveLength(1);
});

test('a pending ledger admission stays pending in the scheduler, then resumes as one task', async () => {
  const f = fixture();
  f.service.setScheduleConversations(f.delivery, (user, input) => f.delivery.admitOccurrence(user, input, async () => null));
  const host = new PersonalScheduleHost({ store: f.service.schedules(), admit: async (user, input) => ({ requestId: (await f.service.admitScheduledTask(user, input)).request.requestId }),
    isUserEnabled: () => true, agents: () => [f.input.agent], loadAgent: () => f.definition, resolveModel: () => {} });
  expect(await host.tick(f.schedule.nextRunAt!)).toEqual({ fired: 0, skipped: 0 });
  expect(f.service.schedules().listPending(20)).toHaveLength(1); expect(await f.service.tasks(USER, 20)).toHaveLength(0);
  f.service.setScheduleConversations(f.delivery, (user, input) => f.delivery.admitOccurrence(user, input, id => f.coordinator.admitScheduleIntake(id)));
  expect(await host.tick(f.schedule.nextRunAt!)).toEqual({ fired: 1, skipped: 0 });
  expect(await f.service.tasks(USER, 20)).toHaveLength(1); expect(f.service.schedules().listPending(20)).toHaveLength(0);
});

// Platform Agents are available through their bound chat, but absent from the personal Agent directory.
function platformHost(f: ReturnType<typeof fixture>, options: { userEnabled?: boolean; modelAvailable?: boolean; changeRevision?: boolean } = {}) {
  return new PersonalScheduleHost({ store: f.service.schedules(),
    admit: async (user, input) => ({ requestId: (await f.service.admitScheduledTask(user, input)).request.requestId }),
    isUserEnabled: () => options.userEnabled !== false, agents: () => [], loadAgent: () => f.definition,
    resolveModel: () => { if (options.modelAvailable === false) throw new Error('model_unavailable'); if (options.changeRevision) f.definition.revision += 1; } });
}

test.each(['direct', 'group'] as const)('%s platform Agent schedule uses bound channel authorization and fires only once', async kind => {
  const f = fixture(kind, PLATFORM), host = platformHost(f);
  expect(await host.tick(f.input.scheduledFor)).toEqual({ fired: 1, skipped: 0 });
  const tasks = await f.service.tasks(USER, 20);
  expect(tasks).toHaveLength(1);
  expect(tasks[0]!.request.agent.ownerAccountId).toBe(PLATFORM);
  expect(f.ledger.findScheduleIntake(f.input.scheduleId, f.input.scheduledFor)?.requestId).toBe(tasks[0]!.request.requestId);
  expect(await host.tick(f.input.scheduledFor)).toEqual({ fired: 0, skipped: 0 });
  expect(await f.service.tasks(USER, 20)).toHaveLength(1);
});

test.each([
  ['user disabled', 'user_disabled', (f: ReturnType<typeof fixture>) => {}, { userEnabled: false }],
  ['Agent disabled', 'agent_unavailable', (f: ReturnType<typeof fixture>) => { f.definition.enabled = false; }, {}],
  ['model unavailable', 'model_unavailable', (f: ReturnType<typeof fixture>) => {}, { modelAvailable: false }],
  ['installation unbound', 'admission_failed', (f: ReturnType<typeof fixture>) => { f.installation.enabled = false; }, {}],
  ['recipient rebound', 'admission_failed', (f: ReturnType<typeof fixture>) => { f.access.recipientUserId = 'other'; }, {}],
  ['channel permission revoked', 'admission_failed', (f: ReturnType<typeof fixture>) => { f.access.channelAllowed = false; }, {}],
  ['Agent replaced', 'admission_failed', (f: ReturnType<typeof fixture>) => { f.installation.agentId = 'replacement'; }, {}],
  ['shared identity changed', 'admission_failed', (f: ReturnType<typeof fixture>) => { f.installation.shareSourceAccountId = 'other'; }, {}],
  ['Agent revision changes during admission', 'admission_failed', (f: ReturnType<typeof fixture>) => {}, { changeRevision: true }],
] as const)('platform schedule rejects %s without creating a task', async (_name, reason, mutate, options) => {
  const f = fixture('group', PLATFORM); mutate(f);
  expect(await platformHost(f, options).tick(f.input.scheduledFor)).toEqual({ fired: 0, skipped: 1 });
  expect(await f.service.tasks(USER, 20)).toHaveLength(0);
  expect(f.service.schedules().listRuns(USER, f.schedule.scheduleId, 20)[0]).toMatchObject({ outcome: 'skipped', reason, requestId: null });
});

test('a platform Agent does not become available to task-page schedules', async () => {
  const f = fixture('direct', PLATFORM);
  const schedule = f.service.schedules().create({ userId: USER, ownerAccountId: PLATFORM, agentId: 'agent', message: 'digest',
    schedule: { kind: 'interval', everySeconds: 900 }, destination: { kind: 'task_page' }, createdFromRequestId: 'creating-request', now: NOW });
  f.service.schedules().setEnabled(USER, f.schedule.scheduleId, f.schedule.revision, false, NOW);
  expect(await platformHost(f).tick(schedule.nextRunAt!)).toEqual({ fired: 0, skipped: 2 });
  expect(f.service.schedules().listRuns(USER, schedule.scheduleId, 20)[0]).toMatchObject({ outcome: 'skipped', reason: 'agent_unavailable', requestId: null });
  expect(await f.service.tasks(USER, 20)).toHaveLength(0);
});

test('a platform schedule pending admission resumes after restart as one channel task', async () => {
  const f = fixture('direct', PLATFORM);
  f.service.setScheduleConversations(f.delivery, (user, input) => f.delivery.admitOccurrence(user, input, async () => null));
  expect(await platformHost(f).tick(f.input.scheduledFor)).toEqual({ fired: 0, skipped: 0 });
  expect(f.service.schedules().listPending(20)).toHaveLength(1);
  expect(await f.service.tasks(USER, 20)).toHaveLength(0);
  f.service.setScheduleConversations(f.delivery, (user, input) => f.delivery.admitOccurrence(user, input, id => f.coordinator.admitScheduleIntake(id)));
  expect(await platformHost(f).tick(f.input.scheduledFor)).toEqual({ fired: 1, skipped: 0 });
  expect(await platformHost(f).tick(f.input.scheduledFor)).toEqual({ fired: 0, skipped: 0 });
  expect(f.service.schedules().listPending(20)).toHaveLength(0);
  expect(await f.service.tasks(USER, 20)).toHaveLength(1);
});

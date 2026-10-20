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
function fixture(kind: 'group' | 'direct' = 'direct') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'schedule-service-admission-'))); cleanups.push(() => removeBuiltinFixture(root));
  const service = new PersonalToolsService({ platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ['dws.doc.search'] }) }); cleanups.push(() => service.close());
  const ledger = ChannelTaskLedger.open(root); cleanups.push(() => ledger.close());
  const installation = { installationId: 'installation', connectionId: 'connection', provider: 'dingtalk', enabled: true, state: 'active', agentId: 'agent', conversationId: 'conversation', groupShareMode: 'account', shareSourceAccountId: USER } as ConversationInstallation;
  const delivery = new ScheduleConversationDelivery({ ledger, store: service.schedules(), installation: () => installation,
    connection: () => ({ clientId: 'app', enabled: true, provider: 'dingtalk' }) as ChannelConnection, resolveSender: () => ({ userId: USER }),
    trace: (userId, requestId, outcome) => service.recordChannelStep(userId, requestId, { kind: 'channel.schedule_delivery', title: '定时任务投递结果', detail: { outcome } }) });
  const agent = { ownerAccountId: USER, agentId: 'agent', revision: 1 };
  const coordinator = new ChannelTaskCoordinator({ ledger, schedules: delivery, tasks: service, resolveSender: () => ({ userId: USER }), admission: () => ({ allowed: true }),
    loadAgent: () => ({ ...agent, kind: 'local', enabled: true }) as unknown as AgentDefinition, policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: ['dws.doc.search'] }) });
  service.setScheduleConversations(delivery, (user, input) => delivery.admitOccurrence(user, input, id => coordinator.admitScheduleIntake(id)));
  const destination: ConversationDestination = { kind: 'conversation', provider: 'dingtalk', hostAccountId: USER, installationId: 'installation', connectionId: 'connection',
    connectionScope: 'dingtalk:app:corp', conversationId: 'conversation', conversationKind: kind,
    recipient: { clientId: 'app', corpId: 'corp', subjectKind: 'staff', subjectId: 'staff', displayName: 'Owner' }, agentId: 'agent', ownerAccountId: USER, consent: { at: NOW, requestId: 'creating-request' } };
  const schedule = service.schedules().create({ userId: USER, ownerAccountId: USER, agentId: 'agent', message: 'digest', schedule: { kind: 'interval', everySeconds: 900 }, destination, createdFromRequestId: 'creating-request', now: NOW });
  service.schedules().materializeDue(schedule.nextRunAt!);
  const input = { scheduleId: schedule.scheduleId, scheduledFor: schedule.nextRunAt!, agent, input: schedule.message };
  return { service, ledger, delivery, coordinator, installation, schedule, input };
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
    isUserEnabled: () => true, agents: () => [f.input.agent], loadAgent: () => ({ kind: 'local', enabled: true, modelId: 'fake' }) as AgentDefinition, resolveModel: () => {} });
  expect(await host.tick(f.schedule.nextRunAt!)).toEqual({ fired: 0, skipped: 0 });
  expect(f.service.schedules().listPending(20)).toHaveLength(1); expect(await f.service.tasks(USER, 20)).toHaveLength(0);
  f.service.setScheduleConversations(f.delivery, (user, input) => f.delivery.admitOccurrence(user, input, id => f.coordinator.admitScheduleIntake(id)));
  expect(await host.tick(f.schedule.nextRunAt!)).toEqual({ fired: 1, skipped: 0 });
  expect(await f.service.tasks(USER, 20)).toHaveLength(1); expect(f.service.schedules().listPending(20)).toHaveLength(0);
});

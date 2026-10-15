import { afterEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID, type SubmitIntakeInput } from '../src/accounts/personal-tools/channel-ledger.ts';
import { ChannelTaskCoordinator } from '../src/accounts/personal-tools/channel-coordinator.ts';
import { privateTaskSendTarget, createChannelDeliverySend, PrivateTaskDeliveryPump } from '../src/dispatch/private-task-delivery.ts';

const roots: string[] = [];
const ledgers: ChannelTaskLedger[] = [];
afterEach(() => { for (const ledger of ledgers.splice(0)) ledger.close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const user = '11111111-1111-4111-8111-111111111111';
function fixture(overrides: Partial<SubmitIntakeInput> = {}, withBot = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dingtalk-channel-message-'))); roots.push(root);
  const ledger = ChannelTaskLedger.open(root); ledgers.push(ledger);
  const requestId = randomUUID();
  const { intakeId } = ledger.submitIntake({ provider: 'dingtalk', hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: 'channel-1', installationId: 'installation-1',
    conversationId: 'source-conversation', conversationKind: 'direct', messageId: randomUUID(), sender: { clientId: 'app', corpId: 'corp', subjectKind: 'staff', subjectId: 'requester', displayName: 'Owner' },
    agentOwnerId: user, agentId: 'agent-1', agentRevision: 1, text: '用机器人给 172049 发指南', ...(withBot ? { ingressRobotCode: 'robot-1' } : {}), ...overrides });
  ledger.claimIntake('fixture', { limit: 1, staleAfterMs: 60000 }); ledger.settleIntake('fixture', intakeId, { outcome: 'task', userId: user, requestId });
  const coordinator = new ChannelTaskCoordinator({ ledger, tasks: {} as never, resolveSender: () => ({ userId: user }), admission: () => ({ allowed: true }), loadAgent: () => null, policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: [] }) });
  return { ledger, coordinator, requestId, intakeId };
}

test('robot message queues literal multiline text for the target user, never the requester', () => {
  const f = fixture(); const text = '雪君你好\n1. 注册\n2. 绑定';
  const result = f.coordinator.sendDingTalkMessage(user, f.requestId, { user_id: '172049', text, idempotency_key: 'guide' });
  expect(result).toMatchObject({ status: 'queued', user_id: '172049', sender: 'channel_robot' });
  const [delivery] = f.ledger.claimDeliveries('sender', { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 10 });
  expect(delivery).toMatchObject({ text, targetKind: 'direct', connectionId: 'channel-1', recipient: { subjectKind: 'staff', subjectId: '172049' } });
  expect(privateTaskSendTarget(delivery!, f.ledger.getIntake(f.intakeId)!)).toMatchObject({ senderId: '172049', expectedDingTalkBot: { clientId: 'app', robotCode: 'robot-1' } });
  f.ledger.settleDelivery('sender', delivery!.deliveryId, { status: 'sent' });
  expect(f.coordinator.dingTalkMessageStatus(user, f.requestId, result.delivery_id)).toMatchObject({ status: 'sent', user_id: '172049' });
});

test('repeated keys deduplicate and cannot change recipient or content', () => {
  const f = fixture(); const args = { user_id: '172049', text: '指南', idempotency_key: 'guide' };
  const first = f.coordinator.sendDingTalkMessage(user, f.requestId, args);
  expect(f.coordinator.sendDingTalkMessage(user, f.requestId, args).delivery_id).toBe(first.delivery_id);
  expect(() => f.coordinator.sendDingTalkMessage(user, f.requestId, { ...args, user_id: 'other' })).toThrow();
  expect(() => f.coordinator.sendDingTalkMessage(user, f.requestId, { ...args, text: 'changed' })).toThrow();
  expect(f.ledger.listDeliveries({ intakeId: f.intakeId })).toHaveLength(1);
  expect(() => f.coordinator.dingTalkMessageStatus(randomUUID(), f.requestId, first.delivery_id)).toThrow();
});

test('disabled or rotated channel fails before the adapter can send', async () => {
  const f = fixture(); f.coordinator.sendDingTalkMessage(user, f.requestId, { user_id: '172049', text: '指南', idempotency_key: 'guide' });
  const [delivery] = f.ledger.claimDeliveries('sender', { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 10 });
  let sends = 0;
  for (const connection of [
    { connectionId: 'channel-1', provider: 'dingtalk' as const, enabled: true, clientId: 'app', robotCode: 'different-robot' },
    { connectionId: 'channel-1', provider: 'dingtalk' as const, enabled: false, clientId: 'app', robotCode: 'robot-1' },
    { connectionId: 'channel-1', provider: 'dingtalk' as const, enabled: true, clientId: 'different-app', robotCode: 'robot-1' },
    null,
  ]) {
    const send = createChannelDeliverySend({ send: async () => { sends++; return { providerMessageId: 'receipt', mode: 'proactive' }; } }, undefined, undefined, () => connection);
    await expect(send(delivery!, f.ledger.getIntake(f.intakeId)!)).rejects.toThrow();
  }
  for (const forged of [{ connectionId: 'other' }, { hostAccountId: randomUUID() }, { requestId: randomUUID() }, { targetKind: 'conversation' as const }, { audience: 'initiator' as const }])
    expect(() => privateTaskSendTarget({ ...delivery!, ...forged }, f.ledger.getIntake(f.intakeId)!)).toThrow();
  expect(sends).toBe(0);
});

test('wrong source, missing bot, foreign task and forged sender inputs cannot enqueue', () => {
  for (const f of [fixture({}, false), fixture({ provider: 'workbench' })]) {
    expect(() => f.coordinator.sendDingTalkMessage(user, f.requestId, { user_id: '172049', text: 'hi', idempotency_key: 'guide' })).toThrow();
    expect(f.ledger.listDeliveries({ intakeId: f.intakeId })).toHaveLength(0);
  }
  const f = fixture();
  for (const args of [ { user_id: '172049', text: 'hi', idempotency_key: 'guide', connection_id: 'other' }, { user_id: '172049', text: '\x00', idempotency_key: 'guide' } ])
    expect(() => f.coordinator.sendDingTalkMessage(user, f.requestId, args)).toThrow();
  expect(() => f.coordinator.sendDingTalkMessage(randomUUID(), f.requestId, { user_id: '172049', text: 'hi', idempotency_key: 'guide' })).toThrow();
  expect(f.ledger.listDeliveries({ intakeId: f.intakeId })).toHaveLength(0);
});

test('protected knowledge cannot be published through the new tool', () => {
  const f = fixture(); const intake = f.ledger.getIntake(f.intakeId)!;
  const session = f.ledger.openSession({ userId: user, agentOwnerId: user, agentId: intake.agentId, connectionScope: intake.connectionScope, conversationId: intake.conversationId });
  f.ledger.markRequestKnowledgeAccess(user, f.requestId, session.scopeKey, session.epoch);
  expect(() => f.coordinator.sendDingTalkMessage(user, f.requestId, { user_id: '172049', text: 'private', idempotency_key: 'guide' })).toThrow('self_channel_private_result');
  expect(f.ledger.listDeliveries({ intakeId: f.intakeId })).toHaveLength(0);
});

test.each([false, true])('knowledge protection applied after queueing still blocks delivery after session reset=%s', async reset => {
  const f = fixture();
  const receipt = f.coordinator.sendDingTalkMessage(user, f.requestId, { user_id: '172049', text: 'private', idempotency_key: 'guide' });
  f.coordinator.protectKnowledge(user, f.requestId);
  if (reset) {
    const intake = f.ledger.getIntake(f.intakeId)!;
    const session = f.ledger.openSession({ userId: user, agentOwnerId: user, agentId: intake.agentId, connectionScope: intake.connectionScope, conversationId: intake.conversationId });
    f.ledger.resetSession(session.scopeKey);
  }
  let sends = 0;
  const pump = new PrivateTaskDeliveryPump({ ledger: f.ledger, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, send: async () => { sends++; } });
  await pump.tick();
  expect(sends).toBe(0);
  expect(f.coordinator.dingTalkMessageStatus(user, f.requestId, receipt.delivery_id)).toMatchObject({ status: 'failed', error_code: 'robot_session_tainted' });
});

test('distinct sends are bounded per request and failed delivery stays failed on replay', () => {
  const f = fixture();
  for (let i = 0; i < 20; i++) f.coordinator.sendDingTalkMessage(user, f.requestId, { user_id: '172049', text: 'hi', idempotency_key: `guide-${i}` });
  expect(() => f.coordinator.sendDingTalkMessage(user, f.requestId, { user_id: '172049', text: 'hi', idempotency_key: 'guide-20' })).toThrow('self_channel_limit');
  const [delivery] = f.ledger.claimDeliveries('sender', { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 10 });
  f.ledger.settleDelivery('sender', delivery!.deliveryId, { status: 'failed', errorCode: 'send_rejected' });
  expect(f.coordinator.sendDingTalkMessage(user, f.requestId, { user_id: '172049', text: 'hi', idempotency_key: 'guide-0' })).toMatchObject({ status: 'failed', error_code: 'send_rejected' });
  expect(f.ledger.listDeliveries({ intakeId: f.intakeId })).toHaveLength(20);
});

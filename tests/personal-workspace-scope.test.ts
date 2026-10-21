import { expect, test } from 'bun:test';
import { personalWorkspaceScope } from '../src/accounts/personal-tools/workspace-scope.ts';

const agent = { ownerAccountId: 'owner', agentId: 'agent', revision: 1 };
const source = { provider: 'dingtalk' as const, connectionScope: 'dingtalk:app:corp', conversationId: 'chat', messageId: 'm1' };
const installation = { hostAccountId: 'host', installationId: 'install', conversationKind: 'group' as const };
const scope = (extra: Partial<Parameters<typeof personalWorkspaceScope>[0]> = {}) => personalWorkspaceScope({ accountId: 'account', agent, source, installation, ...extra });

test('workspace identity partitions accounts, Agent instances and group bindings', () => {
  const original = scope();
  expect(scope({ source: { ...source, messageId: 'm2' } })).toEqual(original);
  for (const changed of [scope({accountId:'other'}),scope({agent:{...agent,agentId:'other'}}),scope({agent:{...agent,ownerAccountId:'other'}}),scope({source:{...source,conversationId:'other'}}),scope({partition:'new'})]) expect(changed).not.toEqual(original);
  expect(scope({agent:{...agent,revision:2}})).toEqual(original);
  expect(scope({bindingEpoch:2})).toEqual(original); // policy revisions alone must not orphan a baseline
});

test('scheduled occurrences retain the original scene independently of occurrence and runtime session', () => {
  const scheduled = { ...source, provider: 'routine' as const, messageId:'occurrence-1' };
  expect(scope({source:scheduled,contextSource:source})).toEqual(scope());
  expect(scope({source:{...scheduled,messageId:'occurrence-2'},contextSource:source})).toEqual(scope());
});

test('personal default is persistent but never overlaps a group or unknown channel', () => {
  const web = { provider:'web' as const,connectionScope:'web:account',conversationId:'account',messageId:'1' };
  const personal = scope({source:web,installation:null});
  expect(scope({source:{...web,messageId:'2'},installation:null})).toEqual(personal);
  expect(scope({installation:{...installation,conversationKind:'direct'}})).not.toEqual(scope());
  expect(scope({installation:null})).not.toEqual(personal);
});

test('an unresolved routine uses its stable schedule source, not the global personal root', () => {
  const routine = {provider:'routine' as const,connectionScope:'routine:schedule',conversationId:'account',messageId:'first'};
  expect(scope({source:routine,installation:null})).toEqual(scope({source:{...routine,messageId:'second'},installation:null}));
  expect(scope({source:routine,installation:null})).not.toEqual(scope({source:{...routine,connectionScope:'routine:other'},installation:null}));
});

 test('each schedule keeps a stable baseline namespace within its original scene', () => {
   const first=scope({scheduleId:'plan-one',contextSource:source});
   expect(scope({scheduleId:'plan-one',source:{...source,provider:'routine',messageId:'later'},contextSource:source})).toEqual(first);
   expect(scope({scheduleId:'plan-two',contextSource:source})).not.toEqual(first);
   expect(first).not.toEqual(scope());
 });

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

test('A2A workspaces persist per connection and conversation, separate from the owner', () => {
  const shared = { provider: 'a2a' as const, connectionScope: 'a2a:one', conversationId: 'ctx', messageId: 'm1' };
  const original = scope({ source: shared, installation: null });
  expect(scope({ source: { ...shared, messageId: 'm2' }, installation: null })).toEqual(original);
  for (const other of [{ ...shared, connectionScope: 'a2a:two' }, { ...shared, conversationId: 'other' },
    { ...shared, provider: 'web' as const, connectionScope: 'web:account' }]) {
    expect(scope({ source: other, installation: null })).not.toEqual(original);
  }
});

test('Agent peer runs keep their own writable workspace apart from the foreground conversation', () => {
  const foreground = { provider: 'mcp' as const, connectionScope: 'mcp:desktop', conversationId: 'api:agent', messageId: 'person' };
  const peer = { provider: 'agent' as const, connectionScope: 'agent:lead', conversationId: 'lead', messageId: 'call-1' };
  const peerScope = scope({ source: peer, installation: null });
  expect(peerScope).not.toEqual(scope({ source: foreground, installation: null }));
  expect(peerScope).toEqual(scope({ source: { ...peer, messageId: 'call-2' }, installation: null }));
  expect(peerScope).not.toEqual(scope({ source: { ...peer, connectionScope: 'agent:other', conversationId: 'other' }, installation: null }));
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

test('digital twin snapshots partition workspaces without changing legacy identity', () => {
  const digitalTwin = {
    version: 2 as const, twinId: 'twin-a', identity: { ownerAccountId: 'owner', organizationId: 'org', subjectId: 'subject', generation: 1 },
    configRevision: 1, groupId: 'group', groupRevision: 1, replyMode: 'approval' as const, agentId: 'agent', scopeFingerprint: 'group-scope',
  };
  const twinSource = { provider: 'digital_twin' as const, connectionScope: 'twin', conversationId: 'room', messageId: 'm1', digitalTwin };
  const legacy = scope({ source: twinSource, installation: null });
  expect(scope({ source: { ...twinSource, messageId: 'm2' }, installation: null })).toEqual(legacy);
  const snapshot = (fingerprint: string) => ({
    version: 1 as const, selectionMode: 'inherit' as const, selectedRefs: ['kb_a'], effectiveRefs: ['kb_a'],
    sourceVersions: { self: 'a'.repeat(64) }, fingerprint,
  });
  const first = scope({ source: { ...twinSource, digitalTwin: { ...digitalTwin, knowledge: snapshot('b'.repeat(64)) } }, installation: null });
  expect(first).not.toEqual(legacy);
  expect(scope({ source: { ...twinSource, digitalTwin: { ...digitalTwin, twinId: 'twin-b', knowledge: snapshot('b'.repeat(64)) } }, installation: null })).not.toEqual(first);
  expect(scope({ source: { ...twinSource, digitalTwin: { ...digitalTwin, knowledge: snapshot('c'.repeat(64)) } }, installation: null })).not.toEqual(first);
  expect(scope({ source: { ...twinSource, messageId: 'm2', digitalTwin: { ...digitalTwin, knowledge: snapshot('b'.repeat(64)) } }, installation: null })).toEqual(first);
});

test('Flybots group chats and separate Agent API conversations get isolated persistent workspaces while preserving the default personal thread', () => {
  const web = { provider: 'web' as const, connectionScope: 'web:account', conversationId: 'account', messageId: '1' };
  const mainThread = { provider: 'mcp' as const, connectionScope: 'mcp:account', conversationId: 'api:agent.agent', messageId: 'm1' };
  const otherThread = { provider: 'mcp' as const, connectionScope: 'mcp:account', conversationId: 'api:thread-2', messageId: 'm1' };
  const groupA1 = { provider: 'mcp' as const, connectionScope: 'mcp:account', conversationId: 'api:group.GROUP_A.11111111', messageId: 'm1', groupChat: { groupId: 'GROUP_A', grantSeq: 1 } };
  const groupA2 = { provider: 'mcp' as const, connectionScope: 'mcp:account', conversationId: 'api:group.GROUP_A.11111111', messageId: 'm2', groupChat: { groupId: 'GROUP_A', grantSeq: 2 } };
  const groupB = { provider: 'mcp' as const, connectionScope: 'mcp:account', conversationId: 'api:group.GROUP_B.11111111', messageId: 'm1', groupChat: { groupId: 'GROUP_B', grantSeq: 1 } };

  const personal = scope({ source: web, installation: null });
  const mainScope = scope({ source: mainThread, installation: null });
  const otherScope = scope({ source: otherThread, installation: null });
  const groupAScope = scope({ source: groupA1, installation: null });
  const groupBScope = scope({ source: groupB, installation: null });

  // Main long-term direct thread preserves the legacy personal root.
  expect(mainScope).toEqual(personal);
  // Same group persists across turns/grants, independent of messageId/grantSeq.
  expect(scope({ source: groupA2, installation: null })).toEqual(groupAScope);
  // Direct chat, Group A, Group B, and another direct thread never collide with one another.
  const keys = new Set([mainScope.contextKey, otherScope.contextKey, groupAScope.contextKey, groupBScope.contextKey]);
  expect(keys.size).toBe(4);
});

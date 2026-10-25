import { expect, test } from 'bun:test';
import { createAccountStreamSendPort } from '../src/dispatch/account-stream-routing.ts';

test('personal stream sends use the account recorded in the ledger, including finalized fallback', async () => {
  const calls: string[] = [];
  const root = { capabilities: () => ({ isolatesStaleUpdates: false }), startStream: async () => { calls.push('root'); }, updateStream: async () => { calls.push('root'); }, sendFinalized: async () => { calls.push('root'); return {providerMessageId:'root', mode:'proactive'}; } } as any;
  const worker = { ...root, startStream: async () => { calls.push('start'); }, updateStream: async () => { calls.push('update'); }, sendFinalized: async () => { calls.push('final'); return { providerMessageId:'worker', mode:'proactive' }; } } as any;
  const port = createAccountStreamSendPort({ root, platformOwnerId: 'platform', ledger: {streamRecord: (id: string) => id === 's1' ? {hostAccountId:'owner-1',connectionId:'conn'} : null} as any,
    forAccount: async owner => { expect(owner).toBe('owner-1'); return worker; } });
  await port.startStream({streamId:'s1', target:{connectionId:'conn'}} as any);
  await port.updateStream({streamId:'s1',connectionId:'conn'} as any);
  expect(await port.sendFinalized({idempotencyKey:'s1:finalized',target:{connectionId:'conn'}} as any)).toMatchObject({providerMessageId:'worker'});
  await expect(port.updateStream({streamId:'s1',connectionId:'foreign'} as any)).rejects.toThrow();
  expect(calls).toEqual(['start','update','final']);
});

test('card budgets resolve through the recorded owner even when connection ids collide', async () => {
  const root = { capabilities: () => ({ streamingMaxChars: 5000 }) } as any;
  const records: Record<string, any> = { a: { hostAccountId: 'alice', connectionId: 'same' }, b: { hostAccountId: 'bob', connectionId: 'same' }, p: { hostAccountId: 'platform', connectionId: 'same' } };
  const port = createAccountStreamSendPort({ root, platformOwnerId: 'platform', ledger: { streamRecord: (id: string) => records[id] ?? null } as any,
    forAccount: async owner => ({ capabilities: async () => ({ streamingMaxChars: owner === 'alice' ? 3000 : 4000 }) }) as any });
  expect(await port.streamingMaxChars!('a', 'same')).toBe(3000);
  expect(await port.streamingMaxChars!('b', 'same')).toBe(4000);
  expect(await port.streamingMaxChars!('p', 'same')).toBe(5000);
  await expect(port.streamingMaxChars!('a', 'foreign')).rejects.toThrow();
});

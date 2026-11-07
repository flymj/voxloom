import type { ChannelTaskLedger } from '../accounts/personal-tools/channel-ledger.ts';
import type { PrivateTaskStreamSendPort } from '../accounts/private-task-channel.ts';
import type { StreamSendPort } from './stream-pump.ts';

/** Stream ownership comes from admitted ledger rows, never from a provider/model argument. */
export function createAccountStreamSendPort(options: {
  root: StreamSendPort;
  ledger: Pick<ChannelTaskLedger, 'streamRecord'>;
  platformOwnerId: string;
  forAccount(userId: string): Promise<PrivateTaskStreamSendPort>;
}): StreamSendPort {
  async function route(streamId: string, connectionId: string) {
    const record = options.ledger.streamRecord(streamId);
    if (!record || record.connectionId !== connectionId) throw new Error('stream_owner_unavailable');
    return record.hostAccountId === options.platformOwnerId ? options.root : await options.forAccount(record.hostAccountId);
  }
  return {
    // Unknown personal channels conservatively advertise no stale-write isolation.
    capabilities: id => options.root.capabilities(id),
    streamingMaxChars: async (streamId, connectionId) => (await (await route(streamId, connectionId)).capabilities(connectionId)).streamingMaxChars,
    startStream: async input => (await route(input.streamId, input.target.connectionId)).startStream(input),
    updateStream: async input => (await route(input.streamId, input.connectionId)).updateStream(input),
    sendFinalized: async input => {
      if (!input.idempotencyKey.endsWith(':finalized')) throw new Error('stream_owner_unavailable');
      const streamId = input.idempotencyKey.slice(0, -':finalized'.length);
      return (await route(streamId, input.target.connectionId)).sendFinalized(input);
    },
    sendPlain: async (streamId, target, text) => {
      const port = await route(streamId, target.connectionId);
      if (port.sendPlain === undefined) throw new Error('plain_message_unavailable');
      return port.sendPlain(streamId, target, text);
    },
  };
}

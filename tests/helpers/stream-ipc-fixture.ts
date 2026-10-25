import {
  createRootStreamPort, createWorkerStreamHandler, type PrivateTaskStreamAdapter, type PrivateTaskStreamSendPort,
} from "../../src/accounts/private-task-channel.ts";
import type { ChannelCapabilities, MessageTarget, StreamStart, StreamUpdate } from "../../src/channels/contracts.ts";

export interface StreamIpcWorkerView {
  target: MessageTarget;
  adapter: { ops: string[] };
  lastResponse: unknown;
}

/** In-memory stand-in for the serve root ↔ account worker IPC: the root side speaks the real client semantics. */
export function createStreamIpcPair(options: { isolatesStaleUpdates?: boolean; streamingMaxChars?: number; failWith?: Error } = {}): {
  root: PrivateTaskStreamSendPort;
  worker: StreamIpcWorkerView;
} {
  const ops: string[] = [];
  const target: MessageTarget = {
    connectionId: "c", conversationId: "conversation-1", inboundTransportEventId: "inbound-1",
    conversationKind: "direct", senderId: "staff-1",
  };
  const worker: StreamIpcWorkerView = { target, adapter: { ops }, lastResponse: null };
  const adapter: PrivateTaskStreamAdapter = {
    capabilities: (): ChannelCapabilities => ({
      reaction: false, streamingMessage: true, directSend: true, nativeReply: true,
      ...(options.streamingMaxChars === undefined ? {} : { streamingMaxChars: options.streamingMaxChars }),
      finalizedResultCard: false, feedbackActions: false, templateRevision: null, templateDigest: null,
    }),
    startStream: async (_input: StreamStart): Promise<void> => {
      if (options.failWith !== undefined) throw options.failWith;
      ops.push("start");
    },
    sendFinalized: async () => { if (options.failWith) throw options.failWith; ops.push("finalized"); return { providerMessageId: "final-1", mode: "proactive" }; },
    updateStream: async (_input: StreamUpdate): Promise<void> => {
      if (options.failWith !== undefined) throw options.failWith;
      ops.push("update");
    },
  };
  let toWorker: (message: unknown) => boolean = () => false;
  const rootPort = createRootStreamPort(message => { toWorker(message); });
  const handler = createWorkerStreamHandler(adapter, message => {
    worker.lastResponse = message;
    rootPort.receive(message);
  }, { isolatesStaleUpdates: options.isolatesStaleUpdates ?? false });
  toWorker = handler;
  return { root: rootPort.port, worker };
}

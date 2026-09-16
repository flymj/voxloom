import type { Provider } from "../domain.ts";
import type { ChannelConnection, OutboundMessage } from "../domain.ts";
import type {
  ChannelAdapter,
  ChannelCapabilities,
  ChannelHealth,
  FinalizedSend,
  InboundMedia,
  MessageTarget,
  SendReceipt,
  StreamStart,
  StreamUpdate,
} from "./contracts.ts";

// Fans a multi-provider fleet out to per-provider adapters. connect() learns
// each connection's provider; every later call routes by connectionId, so
// the dispatcher and schedulers keep talking to one ChannelAdapter surface.
export class ChannelRouter implements ChannelAdapter {
  readonly #adapters: Record<Provider, ChannelAdapter>;
  readonly #providers = new Map<string, Provider>();

  constructor(adapters: Record<Provider, ChannelAdapter>) {
    this.#adapters = adapters;
  }

  async connect(connection: ChannelConnection): Promise<void> {
    this.#providers.set(connection.connectionId, connection.provider);
    await this.#adapters[connection.provider].connect(connection);
  }

  async disconnect(connectionId: string): Promise<void> {
    const provider = this.#providers.get(connectionId);
    if (provider === undefined) return;
    await this.#adapters[provider].disconnect(connectionId);
  }

  health(connectionId: string): ChannelHealth {
    const provider = this.#providers.get(connectionId);
    if (provider === undefined) {
      return { state: "stopped", detail: "", updatedAt: Date.now() };
    }
    return this.#adapters[provider].health(connectionId);
  }

  capabilities(connectionId: string): ChannelCapabilities {
    const provider = this.#providers.get(connectionId);
    if (provider === undefined) {
      // Unknown connections advertise nothing; the dispatcher answers with
      // its setup hint instead of attempting deliveries that must fail.
      return {
        reaction: false,
        streamingMessage: false,
        directSend: false,
        nativeReply: false,
        finalizedResultCard: false,
        feedbackActions: false,
        templateRevision: null,
        templateDigest: null,
      };
    }
    return this.#adapters[provider].capabilities(connectionId);
  }

  async fetchInboundMedia(input: {
    connectionId: string;
    downloadCode: string;
  }): Promise<InboundMedia> {
    const adapter = this.#adapter(input.connectionId);
    if (adapter.fetchInboundMedia === undefined) {
      throw new Error(`channel connection ${input.connectionId} does not support inbound media`);
    }
    return await adapter.fetchInboundMedia(input);
  }

  async react(target: MessageTarget): Promise<string | void> {
    return await this.#adapter(target.connectionId).react(target);
  }

  async removeReaction(
    target: MessageTarget,
    reactionReceipt?: string,
  ): Promise<void> {
    await this.#adapter(target.connectionId).removeReaction(
      target,
      reactionReceipt,
    );
  }

  async startStream(input: StreamStart): Promise<void> {
    await this.#adapter(input.target.connectionId).startStream(input);
  }

  async updateStream(input: StreamUpdate): Promise<void> {
    await this.#adapter(input.connectionId).updateStream(input);
  }

  async send(
    target: MessageTarget,
    message: OutboundMessage,
  ): Promise<SendReceipt> {
    return await this.#adapter(target.connectionId).send(target, message);
  }

  async sendFinalized(input: FinalizedSend): Promise<SendReceipt> {
    return await this.#adapter(input.target.connectionId).sendFinalized(input);
  }

  #adapter(connectionId: string): ChannelAdapter {
    const provider = this.#providers.get(connectionId);
    if (provider === undefined) {
      throw new Error(`channel connection ${connectionId} is not active`);
    }
    return this.#adapters[provider];
  }
}

import type { Provider } from "../domain.ts";
import type { ChannelConnection, OutboundMessage } from "../domain.ts";
import { ChannelSendError } from "./contracts.ts";
import { InboundMediaError } from "../media/inbound-media-error.ts";
import type {
  ChannelAdapter,
  ChannelCapabilities,
  ChannelHealth,
  FinalizedSend,
  InboundMedia,
  InboundMediaRequest,
  MessageTarget,
  OutboundFileSend,
  SendReceipt,
  StreamStart,
  StreamUpdate,
} from "./contracts.ts";

// DingTalk and Workbench are always present; the other providers are registered only when their feature is on.
export type RouterAdapters = Record<"dingtalk" | "workbench", ChannelAdapter> &
  Partial<Record<"feishu" | "pzone" | "chat" | "board", ChannelAdapter>>;

// Fans a multi-provider fleet out to per-provider adapters. connect() learns
// each connection's provider; every later call routes by connectionId, so
// the dispatcher and schedulers keep talking to one ChannelAdapter surface.
export class ChannelRouter implements ChannelAdapter {
  // Board delivery is installed by the task host, never borrowed from a chat
  // adapter. Existing transport fleets remain valid until that host is wired.
  readonly #adapters: RouterAdapters;
  readonly #providers = new Map<string, Provider>();

  constructor(adapters: RouterAdapters) {
    this.#adapters = { ...adapters };
  }

  async connect(connection: ChannelConnection): Promise<void> {
    const adapter = this.#forProvider(connection.provider);
    await adapter.connect(connection);
    this.#providers.set(connection.connectionId, connection.provider);
  }

  async disconnect(connectionId: string): Promise<void> {
    const provider = this.#providers.get(connectionId);
    if (provider === undefined) return;
    await this.#forProvider(provider).disconnect(connectionId);
  }

  health(connectionId: string): ChannelHealth {
    const provider = this.#providers.get(connectionId);
    if (provider === undefined) {
      return { state: "stopped", detail: "", updatedAt: Date.now() };
    }
    return this.#forProvider(provider).health(connectionId);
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
    return this.#forProvider(provider).capabilities(connectionId);
  }

  async fetchInboundMedia(input: InboundMediaRequest): Promise<InboundMedia> {
    const adapter = this.#adapter(input.connectionId);
    if (adapter.fetchInboundMedia === undefined) {
      throw new InboundMediaError({ stage: "adapter", reason: "unavailable" });
    }
    return await adapter.fetchInboundMedia(input);
  }

  async sendFile(input: OutboundFileSend): Promise<SendReceipt> {
    const adapter = this.#adapter(input.target.connectionId);
    if (adapter.sendFile === undefined) {
      throw new ChannelSendError(
        "permanent",
        `channel connection ${input.target.connectionId} does not support file sends`,
      );
    }
    return await adapter.sendFile(input);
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

  async sendPlain(
    target: MessageTarget,
    message: OutboundMessage,
  ): Promise<SendReceipt> {
    const adapter = this.#adapter(target.connectionId);
    return await (adapter.sendPlain ?? adapter.send).call(adapter, target, message);
  }

  async sendFinalized(input: FinalizedSend): Promise<SendReceipt> {
    return await this.#adapter(input.target.connectionId).sendFinalized(input);
  }

  #adapter(connectionId: string): ChannelAdapter {
    const provider = this.#providers.get(connectionId);
    if (provider === undefined) {
      throw new Error(`channel connection ${connectionId} is not active`);
    }
    return this.#forProvider(provider);
  }

  #forProvider(provider: Provider): ChannelAdapter {
    const adapter = this.#adapters[provider];
    if (adapter === undefined) throw new Error(`provider_disabled: channel provider ${provider} is not registered in this build`);
    return adapter;
  }
}

import type {
  ChannelConnection,
  ChannelEvent,
  OutboundMessage,
} from "../domain.ts";

export interface InboundAcceptance {
  inboxId: string;
  duplicate: boolean;
}

export interface SendTarget {
  connectionId: string;
  conversationId: string;
  inboundTransportEventId: string;
}

export interface SendReceipt {
  providerMessageId: string;
  mode: "reply_capability" | "proactive";
}

export interface ChannelHealth {
  state: "stopped" | "connecting" | "ready" | "degraded";
  detail: string;
  updatedAt: number;
}

export interface ChannelAdapter {
  connect(connection: ChannelConnection): Promise<void>;
  disconnect(connectionId: string): Promise<void>;
  send(target: SendTarget, message: OutboundMessage): Promise<SendReceipt>;
  health(connectionId: string): ChannelHealth;
}

export type AcceptInbound = (event: ChannelEvent) => Promise<InboundAcceptance>;

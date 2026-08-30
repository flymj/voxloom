import * as Lark from "@larksuiteoapi/node-sdk";

import type { ChannelConnection } from "../../domain.ts";
import { installRedactingConsole } from "../../secrets/credential-store.ts";

// Narrow view over the SDK's WebSocket long-connection client so its types
// never escape into application code (same isolation the DingTalk provider
// keeps around dingtalk-stream).
export type FeishuConnectionState =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "failed";

export interface FeishuWsClient {
  start(): Promise<void>;
  close(): void;
  state(): FeishuConnectionState;
}

export type FeishuMessageHandler = (data: unknown) => Promise<void>;
export type FeishuFeedbackHandler = (data: unknown) => Promise<void>;

export type FeishuClientFactory = (
  connection: ChannelConnection,
  appSecret: string,
  onMessage: FeishuMessageHandler,
  onFeedback: FeishuFeedbackHandler,
) => FeishuWsClient;

export const defaultFeishuClientFactory: FeishuClientFactory = (
  connection,
  appSecret,
  onMessage,
  onFeedback,
) => {
  installRedactingConsole([appSecret]);
  const client = new Lark.WSClient({
    appId: connection.clientId,
    appSecret,
    autoReconnect: true,
    loggerLevel: Lark.LoggerLevel.error,
  });
  const eventDispatcher = new Lark.EventDispatcher({}).register({
    "im.message.receive_v1": async (data) => {
      await onMessage(data);
    },
    "card.action.trigger": async (data: unknown) => {
      await onFeedback(data);
      return {};
    },
  });
  return {
    start: () => client.start({ eventDispatcher }),
    close: () => client.close(),
    state: () => client.getConnectionStatus().state,
  };
};

import type { ChannelConnection, OutboundMessage } from "../../domain.ts";
import { effectiveStreamingCardTemplateId } from "../../domain.ts";
import { DingTalkOpenApi, type DingTalkOpenApiPort } from "./openapi.ts";
import {
  fetchDingTalkAccessToken,
  type DingTalkAccessTokenInput,
} from "./ipv4-transport.ts";
import { redactSensitiveText } from "../../secrets/credential-store.ts";

// The smoke reply is deliberately fixed: one emoji-only message proves the
// credential, robot code, and conversation reachability without exposing any
// model or knowledge behavior.
export const SMOKE_MESSAGE: OutboundMessage = {
  text: "🤖👌✨",
  format: "text",
};

export type AccessTokenFetch = (
  input: DingTalkAccessTokenInput,
) => Promise<string>;

// Token acquisition shares the adapter's IPv4-pinned OpenAPI transport.
const defaultAccessTokenFetch: AccessTokenFetch = (input) =>
  fetchDingTalkAccessToken(input);

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface DingTalkSmokeInput {
  connection: Pick<
    ChannelConnection,
    "clientId" | "robotCode" | "streamingCardTemplateId" | "streamingCardContentKey"
  >;
  clientSecret: string;
  target:
    | { kind: "group"; conversationId: string }
    | { kind: "direct"; userId: string };
  openApi?: DingTalkOpenApiPort;
  accessTokenFetch?: AccessTokenFetch;
}

export interface DingTalkSmokeResult {
  ok: true;
  via: "card";
  providerMessageId: string;
  target: DingTalkSmokeInput["target"];
  message: OutboundMessage;
}

// One-shot connectivity check used by the console: fetch a fresh access
// token with the stored credential, then proactively deliver the fixed emoji
// to the chosen conversation or user through the streaming-card path real
// replies take. DingTalk ships a built-in template, so the card path always
// applies; a template rejection surfaces here instead of hiding behind the
// robot batch text endpoints and their separate permission.
export async function runDingTalkSmoke(
  input: DingTalkSmokeInput,
): Promise<DingTalkSmokeResult> {
  const clientSecret = input.clientSecret.trim();
  if (clientSecret === "") throw new Error("DingTalk ClientSecret is unavailable");
  const openApi = input.openApi ?? new DingTalkOpenApi();
  const fetchToken = input.accessTokenFetch ?? defaultAccessTokenFetch;
  const redactedFailure = (error: unknown, secrets: readonly string[]): Error =>
    new Error(redactSensitiveText(errorText(error), secrets));
  let accessToken: string;
  try {
    accessToken = await fetchToken({
      clientId: input.connection.clientId,
      clientSecret,
    });
  } catch (error) {
    throw redactedFailure(error, [clientSecret]);
  }
  const templateId = effectiveStreamingCardTemplateId({
    provider: "dingtalk",
    streamingCardTemplateId: input.connection.streamingCardTemplateId,
  });
  if (templateId === null) {
    throw new Error("DingTalk smoke has no streaming card template to use");
  }
  const streamId = `smoke-${crypto.randomUUID()}`;
  try {
    await openApi.createStream({
      accessToken,
      robotCode: input.connection.robotCode,
      conversationId:
        input.target.kind === "group" ? input.target.conversationId : "",
      conversationKind: input.target.kind,
      senderId: input.target.kind === "direct" ? input.target.userId : "",
      streamId,
      templateId,
      contentKey: input.connection.streamingCardContentKey || "content",
      content: SMOKE_MESSAGE.text,
      title: "VoxLoom 渠道测试",
      feedbackEnabled: false,
      generationMeta: "",
    });
    await openApi.updateStream({
      accessToken,
      streamId,
      operationId: `${streamId}-final`,
      contentKey: input.connection.streamingCardContentKey || "content",
      content: SMOKE_MESSAGE.text,
      full: true,
      final: true,
      error: false,
      generationMeta: "",
    });
  } catch (error) {
    throw redactedFailure(error, [clientSecret, accessToken]);
  }
  return {
    ok: true,
    via: "card",
    providerMessageId: streamId,
    target: input.target,
    message: SMOKE_MESSAGE,
  };
}

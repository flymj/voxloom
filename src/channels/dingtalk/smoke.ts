import type { ChannelConnection, OutboundMessage } from "../../domain.ts";
import { DingTalkOpenApi, type DingTalkOpenApiPort } from "./openapi.ts";
import {
  fetchDingTalkAccessToken,
  type DingTalkAccessTokenInput,
} from "./ipv4-transport.ts";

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
  via: "card" | "text";
  providerMessageId: string;
  target: DingTalkSmokeInput["target"];
  message: OutboundMessage;
}

// One-shot connectivity check used by the console: fetch a fresh access
// token with the stored credential, then proactively deliver the fixed emoji
// to the chosen conversation or user. Card delivery is preferred because it
// exercises the same streaming-card path real replies take; plain text via
// the robot batch endpoints needs a separate DingTalk permission and is the
// fallback for channels without a configured card template.
export async function runDingTalkSmoke(
  input: DingTalkSmokeInput,
): Promise<DingTalkSmokeResult> {
  const clientSecret = input.clientSecret.trim();
  if (clientSecret === "") throw new Error("DingTalk ClientSecret is unavailable");
  const openApi = input.openApi ?? new DingTalkOpenApi();
  const fetchToken = input.accessTokenFetch ?? defaultAccessTokenFetch;
  const accessToken = await fetchToken({
    clientId: input.connection.clientId,
    clientSecret,
  });
  const templateId = input.connection.streamingCardTemplateId;
  if (templateId !== null && templateId !== undefined && templateId.trim() !== "") {
    const streamId = `smoke-${crypto.randomUUID()}`;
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
    return {
      ok: true,
      via: "card",
      providerMessageId: streamId,
      target: input.target,
      message: SMOKE_MESSAGE,
    };
  }
  const providerMessageId =
    input.target.kind === "group"
      ? await openApi.sendGroup({
          accessToken,
          robotCode: input.connection.robotCode,
          conversationId: input.target.conversationId,
          message: SMOKE_MESSAGE,
        })
      : await openApi.sendDirect({
          accessToken,
          robotCode: input.connection.robotCode,
          senderId: input.target.userId,
          message: SMOKE_MESSAGE,
        });
  return {
    ok: true,
    via: "text",
    providerMessageId,
    target: input.target,
    message: SMOKE_MESSAGE,
  };
}

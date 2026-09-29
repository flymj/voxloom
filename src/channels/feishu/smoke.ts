import type { ChannelConnection, OutboundMessage } from "../../domain.ts";
import { redactSensitiveText } from "../../secrets/credential-store.ts";
import {
  FeishuOpenApi,
  fetchFeishuTenantToken,
  type FeishuOpenApiPort,
  type FeishuReceiveIdType,
  type FeishuTenantToken,
  type FeishuTenantTokenInput,
} from "./openapi.ts";

// The smoke reply is deliberately fixed: one emoji-only message proves the
// credential and conversation reachability without exposing any model or
// knowledge behavior (same contract as the DingTalk smoke).
export const FEISHU_SMOKE_MESSAGE: OutboundMessage = {
  text: "🤖👌✨",
  format: "text",
};

export type FeishuTokenFetch = (
  input: FeishuTenantTokenInput,
) => Promise<FeishuTenantToken>;

const defaultTokenFetch: FeishuTokenFetch = (input) =>
  fetchFeishuTenantToken(input);

export interface FeishuSmokeInput {
  connection: Pick<
    ChannelConnection,
    "clientId" | "streamingCardTemplateId" | "streamingCardContentKey"
  >;
  clientSecret: string;
  target:
    | { kind: "group"; conversationId: string }
    | { kind: "direct"; userId: string };
  openApi?: FeishuOpenApiPort;
  tokenFetch?: FeishuTokenFetch;
}

export interface FeishuSmokeResult {
  ok: true;
  via: "card" | "text";
  providerMessageId: string;
  target: FeishuSmokeInput["target"];
  message: OutboundMessage;
}

// One-shot connectivity check used by the console: fetch a fresh tenant
// token with the stored credential, then proactively deliver the fixed emoji
// to the chosen chat or user. CardKit delivery is preferred because it
// exercises the same streaming path real replies take; plain text is the
// fallback for channels whose streaming template was cleared.
export async function runFeishuSmoke(
  input: FeishuSmokeInput,
): Promise<FeishuSmokeResult> {
  const clientSecret = input.clientSecret.trim();
  if (clientSecret === "") throw new Error("Feishu App Secret is unavailable");
  const openApi = input.openApi ?? new FeishuOpenApi();
  const fetchToken = input.tokenFetch ?? defaultTokenFetch;
  let accessToken = "";
  try {
    accessToken = (
      await fetchToken({
        appId: input.connection.clientId,
        appSecret: clientSecret,
      })
    ).value;
    const receiveId =
      input.target.kind === "group"
        ? input.target.conversationId
        : input.target.userId;
    const receiveIdType: FeishuReceiveIdType =
      input.target.kind === "group" ? "chat_id" : "open_id";
    const templateId = input.connection.streamingCardTemplateId;
    if (templateId !== null && templateId !== undefined && templateId.trim() !== "") {
      const contentKey = input.connection.streamingCardContentKey || "content";
      const cardId = await openApi.createCard({
        accessToken,
        contentKey,
        content: FEISHU_SMOKE_MESSAGE.text,
        title: "VoxLoom 渠道测试",
        responseId: `smoke-${crypto.randomUUID()}`,
        feedbackEnabled: false,
      });
      const providerMessageId = await openApi.deliverCard({
        accessToken,
        receiveId,
        receiveIdType,
        cardId,
      });
      await openApi.finishCard({
        accessToken,
        cardId,
        content: FEISHU_SMOKE_MESSAGE.text,
        sequence: 1,
        operationId: `smoke-${cardId}-final`,
      });
      return {
        ok: true,
        via: "card",
        providerMessageId,
        target: input.target,
        message: FEISHU_SMOKE_MESSAGE,
      };
    }
    const providerMessageId = await openApi.sendMessage({
      accessToken,
      receiveId,
      receiveIdType,
      message: FEISHU_SMOKE_MESSAGE,
    });
    return {
      ok: true,
      via: "text",
      providerMessageId,
      target: input.target,
      message: FEISHU_SMOKE_MESSAGE,
    };
  } catch (error) {
    // Only this layer knows the transient tenant credential. Keep useful
    // provider diagnostics, but never attach the original error or its cause.
    throw new Error(redactSensitiveText(
      error instanceof Error ? error.message : String(error),
      [clientSecret, accessToken],
    ));
  }
}

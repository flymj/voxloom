import type { ChannelConnection, OutboundMessage } from "../../domain.ts";
import { DingTalkOpenApi, type DingTalkOpenApiPort } from "./openapi.ts";

// The smoke reply is deliberately fixed: one emoji-only message proves the
// credential, robot code, and conversation reachability without exposing any
// model or knowledge behavior.
export const SMOKE_MESSAGE: OutboundMessage = {
  text: "🤖👌✨",
  format: "text",
};

const TOKEN_ENDPOINT = "https://api.dingtalk.com/v1.0/oauth2/accessToken";

export type AccessTokenFetch = (input: {
  clientId: string;
  clientSecret: string;
}) => Promise<string>;

async function defaultAccessTokenFetch(input: {
  clientId: string;
  clientSecret: string;
}): Promise<string> {
  const response = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      appKey: input.clientId,
      appSecret: input.clientSecret,
    }),
  });
  const payload = (await response.json().catch(() => ({}))) as {
    accessToken?: unknown;
  };
  const token = String(payload.accessToken ?? "").trim();
  if (!response.ok || token === "") {
    throw new Error(
      `DingTalk access token request failed with status ${response.status}`,
    );
  }
  return token;
}

export interface DingTalkSmokeInput {
  connection: Pick<ChannelConnection, "clientId" | "robotCode">;
  clientSecret: string;
  target:
    | { kind: "group"; conversationId: string }
    | { kind: "direct"; userId: string };
  openApi?: DingTalkOpenApiPort;
  accessTokenFetch?: AccessTokenFetch;
}

export interface DingTalkSmokeResult {
  ok: true;
  providerMessageId: string;
  target: DingTalkSmokeInput["target"];
  message: OutboundMessage;
}

// One-shot connectivity check used by the console: fetch a fresh access
// token with the stored credential, then proactively deliver the fixed emoji
// message to the chosen conversation or user.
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
    providerMessageId,
    target: input.target,
    message: SMOKE_MESSAGE,
  };
}

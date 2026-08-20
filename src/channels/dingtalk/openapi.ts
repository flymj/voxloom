import DingTalk from "@alicloud/dingtalk";
import { Config } from "@alicloud/openapi-client";
import { RuntimeOptions } from "@alicloud/tea-util";

import type { OutboundMessage } from "../../domain.ts";

const robot = DingTalk.robot_1_0;
const card = DingTalk.card_1_0;

interface AccessTokenHeaders {
  xAcsDingtalkAccessToken?: string;
}

interface SdkRuntimeOptions {
  autoretry?: boolean;
}

export interface ProactiveGroupSend {
  accessToken: string;
  robotCode: string;
  conversationId: string;
  message: OutboundMessage;
}

export interface ProactiveDirectSend {
  accessToken: string;
  robotCode: string;
  senderId: string;
  message: OutboundMessage;
}

export interface DingTalkReaction {
  accessToken: string;
  robotCode: string;
  conversationId: string;
  messageId: string;
  reaction: "👀";
  emotionId: string;
  backgroundId: string;
}

export interface DingTalkStreamCreate {
  accessToken: string;
  robotCode: string;
  conversationId: string;
  conversationKind: "group" | "direct";
  senderId: string;
  streamId: string;
  templateId: string;
  contentKey: string;
  content: string;
}

export interface DingTalkStreamUpdate {
  accessToken: string;
  streamId: string;
  operationId: string;
  contentKey: string;
  content: string;
  full: boolean;
  final: boolean;
  error: boolean;
}

export interface RobotClient {
  orgGroupSendWithOptions(
    request: {
      msgKey?: string;
      msgParam?: string;
      openConversationId?: string;
      robotCode?: string;
    },
    headers: AccessTokenHeaders,
    runtime: SdkRuntimeOptions,
  ): Promise<{
    statusCode?: number;
    body?: { processQueryKey?: string };
  }>;
  batchSendOTOWithOptions(
    request: {
      msgKey?: string;
      msgParam?: string;
      robotCode?: string;
      userIds?: string[];
    },
    headers: AccessTokenHeaders,
    runtime: SdkRuntimeOptions,
  ): Promise<{
    statusCode?: number;
    body?: {
      processQueryKey?: string;
      filteredStaffIdList?: string[];
      flowControlledStaffIdList?: string[];
      invalidStaffIdList?: string[];
    };
  }>;
  robotReplyEmotionWithOptions(
    request: {
      emotionName?: string;
      emotionType?: number;
      openConversationId?: string;
      openMsgId?: string;
      robotCode?: string;
      textEmotion?: {
        backgroundId?: string;
        emotionId?: string;
        emotionName?: string;
        text?: string;
      };
    },
    headers: AccessTokenHeaders,
    runtime: SdkRuntimeOptions,
  ): Promise<{ statusCode?: number; body?: { success?: boolean } }>;
  robotRecallEmotionWithOptions(
    request: {
      emotionName?: string;
      emotionType?: number;
      openConversationId?: string;
      openMsgId?: string;
      robotCode?: string;
      textEmotion?: {
        backgroundId?: string;
        emotionId?: string;
        emotionName?: string;
        text?: string;
      };
    },
    headers: AccessTokenHeaders,
    runtime: SdkRuntimeOptions,
  ): Promise<{ statusCode?: number; body?: { success?: boolean } }>;
}

export interface CardClient {
  createAndDeliverWithOptions(
    request: {
      callbackType?: string;
      cardData?: { cardParamMap?: Record<string, string> };
      cardTemplateId?: string;
      imGroupOpenDeliverModel?: { robotCode?: string };
      imRobotOpenDeliverModel?: { spaceType?: string };
      openSpaceId?: string;
      outTrackId?: string;
    },
    headers: AccessTokenHeaders,
    runtime: SdkRuntimeOptions,
  ): Promise<{
    statusCode?: number;
    body?: {
      success?: boolean;
      result?: {
        outTrackId?: string;
        deliverResults?: Array<{ success?: boolean }>;
      };
    };
  }>;
  streamingUpdateWithOptions(
    request: {
      content?: string;
      guid?: string;
      isError?: boolean;
      isFinalize?: boolean;
      isFull?: boolean;
      key?: string;
      outTrackId?: string;
    },
    headers: AccessTokenHeaders,
    runtime: SdkRuntimeOptions,
  ): Promise<{
    statusCode?: number;
    body?: { success?: boolean; result?: boolean };
  }>;
}

export interface DingTalkOpenApiPort {
  sendGroup(input: ProactiveGroupSend): Promise<string>;
  sendDirect(input: ProactiveDirectSend): Promise<string>;
  replyEmotion(input: DingTalkReaction): Promise<void>;
  recallEmotion(input: DingTalkReaction): Promise<void>;
  createStream(input: DingTalkStreamCreate): Promise<void>;
  updateStream(input: DingTalkStreamUpdate): Promise<void>;
}

export class DingTalkDeliveryError extends Error {
  constructor(
    readonly classification: "transient" | "permanent",
    message: string,
  ) {
    super(message);
    this.name = "DingTalkDeliveryError";
  }
}

function defaultRobotClient(): RobotClient {
  return new robot.default(
    new Config({ protocol: "https", regionId: "central" }),
  ) as unknown as RobotClient;
}

function defaultCardClient(): CardClient {
  return new card.default(
    new Config({ protocol: "https", regionId: "central" }),
  ) as unknown as CardClient;
}

function messageRequest(message: OutboundMessage): {
  msgKey: string;
  msgParam: string;
} {
  return {
    msgKey: message.format === "markdown" ? "sampleMarkdown" : "sampleText",
    msgParam: JSON.stringify(
      message.format === "markdown"
        ? { title: "VoxLoom", text: message.text }
        : { content: message.text },
    ),
  };
}

function tokenHeaders(accessToken: string): AccessTokenHeaders {
  return { xAcsDingtalkAccessToken: accessToken };
}

function runtimeOptions(): RuntimeOptions {
  return new RuntimeOptions({ autoretry: false });
}

function reactionRequest(input: DingTalkReaction): {
  emotionName: string;
  emotionType: number;
  openConversationId: string;
  openMsgId: string;
  robotCode: string;
  textEmotion: {
    backgroundId: string;
    emotionId: string;
    emotionName: string;
    text: string;
  };
} {
  return {
    emotionName: input.reaction,
    emotionType: 2,
    openConversationId: input.conversationId,
    openMsgId: input.messageId,
    robotCode: input.robotCode,
    textEmotion: {
      backgroundId: input.backgroundId,
      emotionId: input.emotionId,
      emotionName: input.reaction,
      text: input.reaction,
    },
  };
}

export class DingTalkOpenApi implements DingTalkOpenApiPort {
  constructor(
    private readonly robotClient: RobotClient = defaultRobotClient(),
    private readonly cardClient: CardClient = defaultCardClient(),
  ) {}

  async sendGroup(input: ProactiveGroupSend): Promise<string> {
    const request = new robot.OrgGroupSendRequest({
      ...messageRequest(input.message),
      openConversationId: input.conversationId,
      robotCode: input.robotCode,
    });
    const response = await this.robotClient.orgGroupSendWithOptions(
      request,
      new robot.OrgGroupSendHeaders(tokenHeaders(input.accessToken)),
      runtimeOptions(),
    );
    const receipt = response.body?.processQueryKey?.trim() ?? "";
    if (response.statusCode !== 200 || receipt === "") {
      throw new Error(
        `DingTalk proactive group send failed with status ${response.statusCode ?? 0}`,
      );
    }
    return receipt;
  }

  async sendDirect(input: ProactiveDirectSend): Promise<string> {
    const request = new robot.BatchSendOTORequest({
      ...messageRequest(input.message),
      robotCode: input.robotCode,
      userIds: [input.senderId],
    });
    const response = await this.robotClient.batchSendOTOWithOptions(
      request,
      new robot.BatchSendOTOHeaders(tokenHeaders(input.accessToken)),
      runtimeOptions(),
    );
    const receipt = response.body?.processQueryKey?.trim() ?? "";
    const permanentlyRejected = [
      ...(response.body?.filteredStaffIdList ?? []),
      ...(response.body?.invalidStaffIdList ?? []),
    ];
    if (permanentlyRejected.length > 0) {
      throw new DingTalkDeliveryError(
        "permanent",
        "DingTalk proactive direct recipient is unavailable",
      );
    }
    if (
      response.statusCode !== 200 ||
      receipt === "" ||
      (response.body?.flowControlledStaffIdList ?? []).length > 0
    ) {
      throw new DingTalkDeliveryError(
        "transient",
        `DingTalk proactive direct send failed with status ${response.statusCode ?? 0}`,
      );
    }
    return receipt;
  }

  async replyEmotion(input: DingTalkReaction): Promise<void> {
    const response = await this.robotClient.robotReplyEmotionWithOptions(
      new robot.RobotReplyEmotionRequest(reactionRequest(input)),
      new robot.RobotReplyEmotionHeaders(tokenHeaders(input.accessToken)),
      runtimeOptions(),
    );
    if (response.statusCode !== 200 || response.body?.success !== true) {
      throw new Error(
        `DingTalk reaction failed with status ${response.statusCode ?? 0}`,
      );
    }
  }

  async recallEmotion(input: DingTalkReaction): Promise<void> {
    const response = await this.robotClient.robotRecallEmotionWithOptions(
      new robot.RobotRecallEmotionRequest(reactionRequest(input)),
      new robot.RobotRecallEmotionHeaders(tokenHeaders(input.accessToken)),
      runtimeOptions(),
    );
    if (response.statusCode !== 200 || response.body?.success !== true) {
      throw new Error(
        `DingTalk reaction removal failed with status ${response.statusCode ?? 0}`,
      );
    }
  }

  async createStream(input: DingTalkStreamCreate): Promise<void> {
    const group = input.conversationKind === "group";
    const request = new card.CreateAndDeliverRequest({
      callbackType: "STREAM",
      cardData: new card.CreateAndDeliverRequestCardData({
        cardParamMap: { [input.contentKey]: input.content },
      }),
      cardTemplateId: input.templateId,
      ...(group
        ? {
            imGroupOpenDeliverModel:
              new card.CreateAndDeliverRequestImGroupOpenDeliverModel({
                robotCode: input.robotCode,
              }),
          }
        : {
            imRobotOpenDeliverModel:
              new card.CreateAndDeliverRequestImRobotOpenDeliverModel({
                spaceType: "IM_ROBOT",
              }),
          }),
      openSpaceId: group
        ? `dtv1.card//IM_GROUP.${input.conversationId}`
        : `dtv1.card//IM_ROBOT.${input.senderId}`,
      outTrackId: input.streamId,
    });
    const response = await this.cardClient.createAndDeliverWithOptions(
      request,
      new card.CreateAndDeliverHeaders(tokenHeaders(input.accessToken)),
      runtimeOptions(),
    );
    const delivered = response.body?.result?.deliverResults ?? [];
    if (
      response.statusCode !== 200 ||
      response.body?.success !== true ||
      response.body.result?.outTrackId !== input.streamId ||
      delivered.length === 0 ||
      delivered.some((item) => item.success !== true)
    ) {
      throw new Error(
        `DingTalk streaming card creation failed with status ${response.statusCode ?? 0}`,
      );
    }
  }

  async updateStream(input: DingTalkStreamUpdate): Promise<void> {
    const request = new card.StreamingUpdateRequest({
      content: input.content,
      guid: input.operationId,
      isError: input.error,
      isFinalize: input.final,
      isFull: input.full,
      key: input.contentKey,
      outTrackId: input.streamId,
    });
    const response = await this.cardClient.streamingUpdateWithOptions(
      request,
      new card.StreamingUpdateHeaders(tokenHeaders(input.accessToken)),
      runtimeOptions(),
    );
    if (
      response.statusCode !== 200 ||
      response.body?.success !== true ||
      response.body.result !== true
    ) {
      throw new Error(
        `DingTalk streaming card update failed with status ${response.statusCode ?? 0}`,
      );
    }
  }
}

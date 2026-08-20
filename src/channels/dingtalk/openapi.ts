import DingTalk from "@alicloud/dingtalk";
import { Config } from "@alicloud/openapi-client";
import { RuntimeOptions } from "@alicloud/tea-util";

import type { OutboundMessage } from "../../domain.ts";

const robot = DingTalk.robot_1_0;

export interface ProactiveGroupSend {
  accessToken: string;
  robotCode: string;
  conversationId: string;
  message: OutboundMessage;
}

export interface RobotGroupClient {
  orgGroupSendWithOptions(
    request: {
      msgKey?: string;
      msgParam?: string;
      openConversationId?: string;
      robotCode?: string;
    },
    headers: { xAcsDingtalkAccessToken?: string },
    runtime: { autoretry?: boolean },
  ): Promise<{
    statusCode?: number;
    body?: { processQueryKey?: string };
  }>;
}

export interface DingTalkOpenApiPort {
  sendGroup(input: ProactiveGroupSend): Promise<string>;
}

function defaultRobotClient(): RobotGroupClient {
  return new robot.default(
    new Config({ protocol: "https", regionId: "central" }),
  ) as unknown as RobotGroupClient;
}

export class DingTalkOpenApi implements DingTalkOpenApiPort {
  constructor(private readonly client: RobotGroupClient = defaultRobotClient()) {}

  async sendGroup(input: ProactiveGroupSend): Promise<string> {
    const headers = new robot.OrgGroupSendHeaders({
      xAcsDingtalkAccessToken: input.accessToken,
    });
    const request = new robot.OrgGroupSendRequest({
      msgKey: input.message.format === "markdown" ? "sampleMarkdown" : "sampleText",
      msgParam: JSON.stringify(
        input.message.format === "markdown"
          ? { title: "VoxLoom", text: input.message.text }
          : { content: input.message.text },
      ),
      openConversationId: input.conversationId,
      robotCode: input.robotCode,
    });
    const response = await this.client.orgGroupSendWithOptions(
      request,
      headers,
      new RuntimeOptions({ autoretry: false }),
    );
    const receipt = response.body?.processQueryKey?.trim() ?? "";
    if (response.statusCode !== 200 || receipt === "") {
      throw new Error(
        `DingTalk proactive send failed with status ${response.statusCode ?? 0}`,
      );
    }
    return receipt;
  }
}

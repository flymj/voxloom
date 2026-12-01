import { DingTalkAdapter } from "../../src/channels/dingtalk/adapter.ts";
import { DingTalkOpenApi } from "../../src/channels/dingtalk/openapi.ts";
import type { DingTalkFetch } from "../../src/channels/dingtalk/ipv4-transport.ts";
import type { ChannelConnection } from "../../src/domain.ts";
import type { TaskCardVerdict } from "../../src/accounts/personal-tools/run-events/e0-verdict.ts";

export interface CreatedTaskCard {
  streamId: string;
  userId: string;
  templateId: string;
  space: string;
  openRepliedMsgId?: string;
}

export interface TaskCardUpdate {
  streamId: string;
  operationId: string;
  content: string;
  full: boolean;
  final: boolean;
}

export interface TaskCardApi {
  readonly createdCards: CreatedTaskCard[];
  readonly terminalPatches: Record<string, unknown>[];
  readonly plainMessages: Array<{ msgKey: string; text: string }>;
  failNextUpdate: boolean;
  failNextFinalizePatch: boolean;
  rejectFinalUpdates: boolean;
  readonly updates: TaskCardUpdate[];
  otoRequests: number;
  otoRejected: boolean;
}

interface FakeStreamClient {
  connected: boolean;
  reconnecting: boolean;
  registerCallbackListener(topic: string, callback: (frame: unknown) => unknown): this;
  registerAllEventListener(callback: () => { status: "SUCCESS" }): this;
  connect(): Promise<void>;
  disconnect(): void;
  socketCallBackResponse(messageId: string, body: unknown): void;
  getAccessToken(): Promise<string>;
}

function fakeClient(): FakeStreamClient {
  return {
    connected: true,
    reconnecting: false,
    registerCallbackListener() { return this; },
    registerAllEventListener() { return this; },
    async connect() { this.connected = true; },
    disconnect() { this.connected = false; },
    socketCallBackResponse() {},
    async getAccessToken() { return "access-token"; },
  };
}

function json(status: number, payload: Record<string, unknown>): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createTransport(api: TaskCardApi, cards: Map<string, string>, delivered: Set<string>, beforeUpdate?: () => void): DingTalkFetch {
  return async (url, init) => {
    const path = String(url).replace(/^https:\/\/[^/]+/u, "");
    const method = init?.method ?? "GET";
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    if (path === "/v1.0/robot/oToMessages/batchSend") {
      api.otoRequests += 1;
      if (api.otoRejected) {
        return json(400, { code: "chatbotId.notAllow.sendOTO", message: "oto not allowed" });
      }
      const param = JSON.parse(String(body.msgParam ?? "{}")) as { text?: string; content?: string };
      api.plainMessages.push({ msgKey: String(body.msgKey ?? ""), text: String(param.text ?? param.content ?? "") });
      return json(200, { processQueryKey: "oto-1" });
    }
    if (path === "/v1.0/robot/groupMessages/send") {
      const param = JSON.parse(String(body.msgParam ?? "{}")) as { text?: string; content?: string };
      api.plainMessages.push({ msgKey: String(body.msgKey ?? ""), text: String(param.text ?? param.content ?? "") });
      return json(200, { processQueryKey: "plain-1" });
    }
    if (path === "/v1.0/card/instances" && method === "POST" && body.cardTemplateId !== undefined) {
      const outTrackId = String(body.outTrackId ?? "");
      api.createdCards.push({
        streamId: outTrackId,
        userId: "",
        templateId: String(body.cardTemplateId ?? ""),
        space: "",
      });
      cards.set(outTrackId, String(body.cardTemplateId ?? ""));
      return json(200, { success: true });
    }
    if (path === "/v1.0/card/instances/deliver") {
      const outTrackId = String(body.outTrackId ?? "");
      const space = String(body.openSpaceId ?? "");
      const userId = space.split(".").pop() ?? "";
      const created = api.createdCards.find(card => card.streamId === outTrackId && card.userId === "");
      if (created !== undefined && !delivered.has(outTrackId)) {
        created.userId = userId;
        created.space = space;
        const group = body.imGroupOpenDeliverModel as { openRepliedMsgId?: string } | undefined;
        if (group?.openRepliedMsgId !== undefined) created.openRepliedMsgId = group.openRepliedMsgId;
        delivered.add(outTrackId);
      }
      return json(200, { success: true, result: [{ success: true }] });
    }
    if (path === "/v1.0/card/streaming" && method === "PUT") {
      beforeUpdate?.();
      api.updates.push({
        streamId: String(body.outTrackId ?? ""),
        operationId: String(body.guid ?? ""),
        content: String(body.content ?? ""),
        full: body.isFull === true,
        final: body.isFinalize === true,
      });
      if (api.failNextUpdate) {
        api.failNextUpdate = false;
        return json(500, { message: "ambiguous provider update failure" });
      }
      if (api.rejectFinalUpdates && body.isFinalize === true) {
        return json(500, { code: "system.busy", message: "system.busy" });
      }
      return json(200, { success: true, result: true });
    }
    if (path === "/v1.0/card/instances" && method === "PUT") {
      api.terminalPatches.push((body.cardData as { cardParamMap: Record<string, unknown> }).cardParamMap);
      if (api.failNextFinalizePatch) {
        api.failNextFinalizePatch = false;
        return json(500, { message: "terminal metadata failed" });
      }
    }
    return json(200, {});
  };
}

export function dingtalkTaskCardAdapter(options: { otoRejected?: boolean; streamDeliveryAllowed?: (id: string) => boolean; taskCardVerdict?: TaskCardVerdict | null; now?: () => number; beforeUpdate?: () => void } = {}): {
  adapter: DingTalkAdapter;
  api: TaskCardApi;
} {
  const api: TaskCardApi = {
    createdCards: [],
    terminalPatches: [],
    plainMessages: [],
    failNextUpdate: false,
    failNextFinalizePatch: false,
    rejectFinalUpdates: false,
    updates: [],
    otoRequests: 0,
    otoRejected: options.otoRejected ?? false,
  };
  const cards = new Map<string, string>();
  const delivered = new Set<string>();
  const connection: ChannelConnection = {
    connectionId: "c",
    provider: "dingtalk",
    displayName: "DingTalk Task",
    clientId: "client-id",
    robotCode: "robot-1",
    secretRef: "dingtalk/c",
    secretGeneration: 1,
    enabled: true,
    revision: 1,
    healthState: "stopped",
    healthDetail: "",
    healthCheckedAt: 0,
    defaultAgentId: null,
    streamingCardTemplateId: null,
    codingCardTemplateId: "tpl",
    streamingCardContentKey: "content",
    reactionEmoji: "👀",
  };
  const adapter = new DingTalkAdapter({
    credentials: { getDingTalkSecret: () => ({ value: "secret", generation: 1 }) },
    acceptInbound: async () => ({ inboxId: "inbox-1", duplicate: false }),
    openApi: new DingTalkOpenApi(createTransport(api, cards, delivered, options.beforeUpdate)),
    clientFactory: () => fakeClient() as never,
    accessTokenFetcher: async () => "access-token",
    now: options.now ?? (() => 1_000),
    ...(options.taskCardVerdict === undefined ? {} : { taskCardVerdict: options.taskCardVerdict }),
    ...(options.streamDeliveryAllowed === undefined ? {} : {streamDeliveryAllowed: options.streamDeliveryAllowed}),
    localMediaRoots: [],
  });
  void adapter.connect(connection).catch(() => {});
  return { adapter, api };
}

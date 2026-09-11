import { timingSafeEqual } from "node:crypto";
import { createHash } from "node:crypto";

import type {
  AcceptFeedback,
  AcceptInbound,
  ChannelAdapter,
  ChannelCapabilities,
  ChannelHealth,
  FinalizedSend,
  MessageTarget,
  SendReceipt,
  StreamStart,
  StreamUpdate,
} from "../contracts.ts";
import { ChannelSendError } from "../contracts.ts";
import type { ChannelConnection, OutboundMessage } from "../../domain.ts";
import type { CredentialStore } from "../../secrets/credential-store.ts";
import type { Registry } from "../../storage/registry.ts";
import type { WorkspaceManager } from "../../workspaces/workspace-manager.ts";
import { canFrontConversation } from "../../qca/remote-agent.ts";
import {
  WORKBENCH_CSS,
  WORKBENCH_HTML,
  WORKBENCH_ICON_SVG,
  WORKBENCH_JS,
  WORKBENCH_MANIFEST,
} from "./assets.ts";
import {
  parseWorkbenchAgentId,
  WORKBENCH_CONTENT_KEY,
  WORKBENCH_SENDER_ID,
  WORKBENCH_SENDER_NAME,
  WORKBENCH_TEMPLATE_ID,
  WorkbenchHub,
  workbenchConversationId,
  type WorkbenchPushEvent,
  type WorkbenchStoredMessage,
} from "./model.ts";
import type {
  WorkbenchCollaboration,
  WorkbenchIngestInput,
  WorkbenchPeerAnnouncement,
} from "./team.ts";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
} as const;

export interface WorkbenchListenOptions {
  hostname?: string;
  port?: number;
  enabled?: boolean;
}

export interface WorkbenchAdapterOptions {
  credentials: Pick<CredentialStore, "getDingTalkSecret">;
  acceptInbound: AcceptInbound;
  acceptFeedback?: AcceptFeedback;
  onHealth?: (connectionId: string, health: ChannelHealth) => void;
  now?: () => number;
  listen?: WorkbenchListenOptions;
  registry?: Registry;
  workspaces?: WorkspaceManager;
}

interface ConnectionState {
  connection: ChannelConnection;
  token: string;
}

interface StreamState {
  conversationId: string;
}

function templateDigest(templateId: string, contentKey: string): string {
  return createHash("sha256")
    .update(templateId, "utf8")
    .update("\0", "utf8")
    .update(contentKey, "utf8")
    .digest("hex");
}

function authorized(request: Request, token: string): boolean {
  const provided = request.headers.get("authorization") ?? "";
  const expected = `Bearer ${token}`;
  const left = new TextEncoder().encode(provided);
  const right = new TextEncoder().encode(expected);
  return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}

function originAllowed(request: Request, origin: string, loopback: boolean): boolean {
  const requestOrigin = request.headers.get("origin");
  if (requestOrigin === null) return false;
  if (requestOrigin === origin) return true;
  if (loopback) return false;
  const host = request.headers.get("host");
  if (host === null || host === "") return false;
  try {
    return new URL(requestOrigin).host === host;
  } catch {
    return false;
  }
}

function textResponse(body: string, contentType: string): Response {
  return new Response(body, {
    status: 200,
    headers: { ...SECURITY_HEADERS, "content-type": contentType },
  });
}

function jsonResponse(status: number, body: unknown): Response {
  return Response.json(body, {
    status,
    headers: {
      ...SECURITY_HEADERS,
      "content-type": "application/json; charset=utf-8",
    },
  });
}

function publicError(error: unknown): string {
  if (!(error instanceof Error)) return "The request could not be completed.";
  const message = error.message.replace(/\s+/gu, " ").trim();
  if (message === "" || message.length > 400) {
    return "The request could not be completed.";
  }
  return message;
}

export class WorkbenchAdapter implements ChannelAdapter, WorkbenchCollaboration {
  readonly #credentials: Pick<CredentialStore, "getDingTalkSecret">;
  readonly #acceptInbound: AcceptInbound;
  readonly #now: () => number;
  readonly #onHealth: ((connectionId: string, health: ChannelHealth) => void) | undefined;
  readonly #listen: WorkbenchListenOptions;
  readonly #registry: Registry | undefined;
  readonly #workspaces: WorkspaceManager | undefined;
  readonly hub = new WorkbenchHub();
  readonly #connections = new Map<string, ConnectionState>();
  readonly #health = new Map<string, ChannelHealth>();
  readonly #streams = new Map<string, StreamState>();
  #server: ReturnType<typeof Bun.serve> | null = null;
  #origin = "";
  #openUrl: string | null = null;

  constructor(options: WorkbenchAdapterOptions) {
    this.#credentials = options.credentials;
    this.#acceptInbound = options.acceptInbound;
    this.#now = options.now ?? Date.now;
    this.#onHealth = options.onHealth;
    this.#listen = options.listen ?? { enabled: false };
    this.#registry = options.registry;
    this.#workspaces = options.workspaces;
  }

  openUrl(): string | null {
    return this.#openUrl;
  }

  async connect(connection: ChannelConnection): Promise<void> {
    if (connection.provider !== "workbench") {
      throw new Error(`unsupported channel provider ${connection.provider}`);
    }
    if (this.#connections.size > 0) {
      throw new Error("a local workbench Channel is already connected");
    }
    const credential = this.#credentials.getDingTalkSecret(connection.secretRef);
    if (credential.generation !== connection.secretGeneration) {
      throw new Error(
        `Workbench credential generation mismatch for ${connection.connectionId}`,
      );
    }
    this.#setHealth(connection.connectionId, "connecting", "");
    this.#connections.set(connection.connectionId, {
      connection,
      token: credential.value,
    });
    try {
      if (this.#listen.enabled !== false) {
        await this.#listenHttp(connection.connectionId, credential.value);
      }
      this.#setHealth(connection.connectionId, "ready", "");
    } catch (error) {
      this.#connections.delete(connection.connectionId);
      const detail = error instanceof Error ? error.message : String(error);
      this.#setHealth(connection.connectionId, "degraded", detail);
      throw new Error(detail);
    }
  }

  async disconnect(connectionId: string): Promise<void> {
    this.#connections.delete(connectionId);
    if (this.#connections.size === 0) {
      this.#openUrl = null;
      this.#origin = "";
      if (this.#server !== null) {
        this.#server.stop(true);
        this.#server = null;
      }
    }
    this.#setHealth(connectionId, "stopped", "");
  }

  stopListening(): void {
    this.#connections.clear();
    this.#openUrl = null;
    this.#origin = "";
    if (this.#server !== null) {
      this.#server.stop(true);
      this.#server = null;
    }
  }

  health(connectionId: string): ChannelHealth {
    return this.#health.get(connectionId) ?? {
      state: "stopped",
      detail: "",
      updatedAt: this.#now(),
    };
  }

  capabilities(connectionId: string): ChannelCapabilities {
    const connected = this.#connections.has(connectionId);
    return {
      reaction: false,
      streamingMessage: connected,
      directSend: connected,
      nativeReply: connected,
      finalizedResultCard: connected,
      feedbackActions: false,
      templateRevision: connected ? WORKBENCH_TEMPLATE_ID : null,
      templateDigest: connected
        ? templateDigest(WORKBENCH_TEMPLATE_ID, WORKBENCH_CONTENT_KEY)
        : null,
    };
  }

  async react(_target: MessageTarget): Promise<void> {}

  async removeReaction(
    _target: MessageTarget,
    _reactionReceipt?: string,
  ): Promise<void> {}

  async startStream(input: StreamStart): Promise<void> {
    this.#active(input.target.connectionId);
    this.#streams.set(input.streamId, {
      conversationId: input.target.conversationId,
    });
    this.hub.publish({
      type: "start",
      conversationId: input.target.conversationId,
      streamId: input.streamId,
      content: input.content,
      title: input.title,
      ...(input.generationMeta === undefined
        ? {}
        : { generationMeta: input.generationMeta }),
    });
  }

  async updateStream(input: StreamUpdate): Promise<void> {
    this.#active(input.connectionId);
    const stream = this.#streams.get(input.streamId);
    if (stream === undefined) {
      throw new Error(`workbench stream ${input.streamId} is not active`);
    }
    this.hub.publish({
      type: "delta",
      conversationId: stream.conversationId,
      streamId: input.streamId,
      content: input.content,
      final: input.final,
      error: input.error,
      ...(input.generationMeta === undefined
        ? {}
        : { generationMeta: input.generationMeta }),
    });
    if (input.final) this.#streams.delete(input.streamId);
  }

  async send(
    target: MessageTarget,
    message: OutboundMessage,
  ): Promise<SendReceipt> {
    this.#active(target.connectionId);
    const providerMessageId = crypto.randomUUID();
    this.hub.publish({
      type: "message",
      conversationId: target.conversationId,
      providerMessageId,
      content: message.text,
      format: message.format,
    });
    return { providerMessageId, mode: "proactive" };
  }

  async sendFinalized(input: FinalizedSend): Promise<SendReceipt> {
    this.#active(input.target.connectionId);
    const providerMessageId = crypto.randomUUID();
    this.hub.publish({
      type: "finalized",
      conversationId: input.target.conversationId,
      providerMessageId,
      presentation: input.presentation,
    });
    return { providerMessageId, mode: "native_reply" };
  }

  openAgentThread(
    connectionId: string,
    agentId: string,
  ): { conversationId: string; installationId: string } {
    this.#active(connectionId);
    const opened = this.#openThread(connectionId, agentId);
    return {
      conversationId: opened.conversationId,
      installationId: opened.installationId,
    };
  }

  announcePeer(conversationId: string, input: WorkbenchPeerAnnouncement): void {
    this.hub.publish({
      type: "peer",
      conversationId,
      agentId: input.agentId,
      displayName: input.displayName,
      text: input.text,
    });
  }

  async ingest(input: WorkbenchIngestInput): Promise<{
    inboxId: string;
    duplicate: boolean;
    transportEventId: string;
  }> {
    this.#active(input.connectionId);
    const text = input.text.trim();
    if (text === "") throw new ChannelSendError("permanent", "message text is required");
    const now = this.#now();
    const transportEventId = crypto.randomUUID();
    const senderId = input.senderId?.trim() || WORKBENCH_SENDER_ID;
    const senderDisplayName = input.senderDisplayName?.trim() || WORKBENCH_SENDER_NAME;
    const replyToConversationId = input.replyToConversationId?.trim() ?? "";
    const accepted = await this.#acceptInbound({
      provider: "workbench",
      connectionId: input.connectionId,
      transportEventId,
      conversationId: input.conversationId,
      conversationKind: "direct",
      conversationTitle: input.conversationTitle ?? "",
      senderId,
      senderDisplayName,
      mentioned: true,
      messageType: "text",
      text,
      occurredAt: now,
      receivedAt: now,
      ...(replyToConversationId === "" ? {} : { replyToConversationId }),
    });
    this.hub.publish({
      type: "inbound",
      conversationId: input.conversationId,
      text,
      senderId,
      senderDisplayName,
    });
    this.hub.publish({
      type: "status",
      conversationId: input.conversationId,
      phase: "thinking",
      label: "正在思考",
    });
    return {
      inboxId: accepted.inboxId,
      duplicate: accepted.duplicate,
      transportEventId,
    };
  }

  #active(connectionId: string): ConnectionState {
    const state = this.#connections.get(connectionId);
    if (state === undefined) {
      throw new Error(`workbench connection ${connectionId} is not active`);
    }
    return state;
  }

  #setHealth(
    connectionId: string,
    state: ChannelHealth["state"],
    detail: string,
  ): void {
    const health = { state, detail, updatedAt: this.#now() };
    this.#health.set(connectionId, health);
    this.#onHealth?.(connectionId, health);
  }

  async #listenHttp(connectionId: string, token: string): Promise<void> {
    const hostname = this.#listen.hostname ?? "127.0.0.1";
    const port = this.#listen.port ?? 0;
    const loopback = LOOPBACK_HOSTS.has(hostname);
    const server = Bun.serve({
      hostname,
      port,
      idleTimeout: 0,
      fetch: async (request) =>
        await this.#handleRequest(request, connectionId, token, loopback),
    });
    this.#server = server;
    this.#origin =
      `http://${hostname.includes(":") ? `[${hostname}]` : hostname}:${server.port}`;
    this.#openUrl = `${this.#origin}/#token=${encodeURIComponent(token)}`;
  }

  async #handleRequest(
    request: Request,
    connectionId: string,
    token: string,
    loopback: boolean,
  ): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/") {
      return textResponse(WORKBENCH_HTML, "text/html; charset=utf-8");
    }
    if (request.method === "GET" && url.pathname === "/manifest.webmanifest") {
      return textResponse(WORKBENCH_MANIFEST, "application/manifest+json; charset=utf-8");
    }
    if (request.method === "GET" && url.pathname === "/assets/app.svg") {
      return textResponse(WORKBENCH_ICON_SVG, "image/svg+xml; charset=utf-8");
    }
    if (request.method === "GET" && url.pathname === "/assets/workbench.css") {
      return textResponse(WORKBENCH_CSS, "text/css; charset=utf-8");
    }
    if (request.method === "GET" && url.pathname === "/assets/workbench.js") {
      return textResponse(WORKBENCH_JS, "text/javascript; charset=utf-8");
    }
    if (!url.pathname.startsWith("/api/workbench/v1")) {
      return jsonResponse(404, { code: "not_found", message: "Not found." });
    }
    if (!authorized(request, token)) {
      return jsonResponse(401, {
        code: "unauthorized",
        message: "Workbench authorization is required.",
      });
    }
    const mutation = request.method !== "GET" && request.method !== "HEAD";
    if (mutation && !originAllowed(request, this.#origin, loopback)) {
      return jsonResponse(403, {
        code: "origin_rejected",
        message: "Request origin was rejected.",
      });
    }
    if (
      mutation &&
      !/^application\/json(?:;|$)/iu.test(request.headers.get("content-type") ?? "")
    ) {
      return jsonResponse(415, {
        code: "json_required",
        message: "JSON content type is required.",
      });
    }
    try {
      return await this.#route(request, url, connectionId);
    } catch (error) {
      return jsonResponse(400, {
        code: "invalid_request",
        message: publicError(error),
      });
    }
  }

  async #route(
    request: Request,
    url: URL,
    connectionId: string,
  ): Promise<Response> {
    const path = url.pathname;
    if (request.method === "GET" && path === "/api/workbench/v1/session") {
      return jsonResponse(200, this.#session(connectionId));
    }
    if (request.method === "POST" && path === "/api/workbench/v1/threads") {
      const body = await request.json() as { agentId?: unknown };
      const agentId = typeof body.agentId === "string" ? body.agentId.trim() : "";
      if (agentId === "") throw new Error("agentId is required");
      return jsonResponse(200, this.#openThread(connectionId, agentId));
    }
    const messages = path.match(
      /^\/api\/workbench\/v1\/conversations\/([^/]+)\/messages$/u,
    );
    if (messages !== null && request.method === "GET") {
      return jsonResponse(200, {
        messages: this.#messages(connectionId, decodeURIComponent(messages[1]!)),
      });
    }
    if (messages !== null && request.method === "POST") {
      const body = await request.json() as { text?: unknown };
      const text = typeof body.text === "string" ? body.text : "";
      const conversationId = decodeURIComponent(messages[1]!);
      const result = await this.ingest({
        connectionId,
        conversationId,
        text,
        conversationTitle: this.#conversationTitle(conversationId),
      });
      return jsonResponse(202, result);
    }
    const events = path.match(
      /^\/api\/workbench\/v1\/conversations\/([^/]+)\/events$/u,
    );
    if (events !== null && request.method === "GET") {
      return this.#sse(connectionId, decodeURIComponent(events[1]!));
    }
    return jsonResponse(404, { code: "not_found", message: "Not found." });
  }

  #session(connectionId: string): {
    connectionId: string;
    agents: Array<{
      agentId: string;
      displayName: string;
      capabilityPacks: readonly string[];
      conversationId: string;
      installationId: string | null;
      lastMessage: { text: string; direction: string; occurredAt: number } | null;
    }>;
  } {
    const registry = this.#registry;
    if (registry === undefined) {
      return { connectionId, agents: [] };
    }
    // Every Agent listed here is rendered as a thread the operator can open, and
    // opening one binds it as a facade — see canFrontConversation.
    const agents = registry.listAgents().filter(
      (agent) => agent.enabled && canFrontConversation(agent),
    );
    return {
      connectionId,
      agents: agents.map((agent) => {
        const conversationId = workbenchConversationId(agent.agentId);
        const installation = registry.findInstallation(
          "workbench",
          connectionId,
          conversationId,
        );
        const lastMessage = installation === null
          ? null
          : this.#messages(connectionId, conversationId).at(-1) ?? null;
        return {
          agentId: agent.agentId,
          displayName: agent.displayName,
          capabilityPacks: agent.capabilityPacks,
          conversationId,
          installationId: installation?.installationId ?? null,
          lastMessage: lastMessage === null
            ? null
            : {
              text: lastMessage.text,
              direction: lastMessage.direction,
              occurredAt: lastMessage.occurredAt,
            },
        };
      }),
    };
  }

  #openThread(connectionId: string, agentId: string): {
    conversationId: string;
    installationId: string;
    messages: WorkbenchStoredMessage[];
  } {
    const registry = this.#registry;
    if (registry === undefined) throw new Error("workbench registry is unavailable");
    const agent = registry.getAgent(agentId);
    if (agent === null || !agent.enabled) throw new Error("active Agent not found");
    const conversationId = workbenchConversationId(agentId);
    registry.discover({
      provider: "workbench",
      connectionId,
      conversationId,
      conversationKind: "direct",
      displayName: agent.displayName,
      seenAt: this.#now(),
    });
    const existing = registry.findInstallation(
      "workbench",
      connectionId,
      conversationId,
    );
    const installation = existing === null
      ? registry.bindGroup(connectionId, conversationId, agentId, null)
      : existing.state !== "active" ||
          existing.agentId !== agentId ||
          !existing.enabled
      ? registry.bindGroup(
        connectionId,
        conversationId,
        agentId,
        existing.revision,
      )
      : existing;
    return {
      conversationId,
      installationId: installation.installationId,
      messages: this.#messages(connectionId, conversationId),
    };
  }

  #messages(connectionId: string, conversationId: string): WorkbenchStoredMessage[] {
    const registry = this.#registry;
    const workspaces = this.#workspaces;
    if (registry === undefined || workspaces === undefined) return [];
    const installation = registry.findInstallation(
      "workbench",
      connectionId,
      conversationId,
    );
    if (installation === null) return [];
    try {
      return workspaces.open(installation).listConversationMessages()
        .filter((message) =>
          message.messageType === "text" ||
          message.messageType === "rich_text" ||
          message.direction === "assistant"
        )
        .map((message) => ({
          messageId: message.messageId,
          direction: message.direction,
          actorId: message.actorId,
          actorDisplayName: message.actorDisplayName,
          text: message.text,
          messageType: message.messageType,
          occurredAt: message.occurredAt,
        }));
    } catch {
      return [];
    }
  }

  #conversationTitle(conversationId: string): string {
    const agentId = parseWorkbenchAgentId(conversationId);
    if (agentId === null || this.#registry === undefined) return "";
    return this.#registry.getAgent(agentId)?.displayName ?? "";
  }

  #sse(connectionId: string, conversationId: string): Response {
    const encoder = new TextEncoder();
    let unsubscribe: (() => void) | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const send = (event: WorkbenchPushEvent) => {
          controller.enqueue(
            encoder.encode(`event: workbench\ndata: ${JSON.stringify(event)}\n\n`),
          );
        };
        unsubscribe = this.hub.subscribe(conversationId, send);
        send({
          type: "snapshot",
          conversationId,
          messages: this.#messages(connectionId, conversationId),
        });
        heartbeat = setInterval(() => {
          controller.enqueue(encoder.encode(`: ping\n\n`));
        }, 5_000);
        heartbeat.unref?.();
        controller.enqueue(encoder.encode(`: connected\n\n`));
      },
      cancel: () => {
        unsubscribe?.();
        if (heartbeat !== null) clearInterval(heartbeat);
      },
    });
    return new Response(stream, {
      headers: {
        ...SECURITY_HEADERS,
        "content-type": "text/event-stream; charset=utf-8",
        "connection": "keep-alive",
      },
    });
  }
}

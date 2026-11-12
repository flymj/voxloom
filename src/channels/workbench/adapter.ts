import type { PrivateTaskQuestionActionHandler } from "../../accounts/private-task-channel.ts";
import { ChatPluginDocuments } from "../../chat/plugin-documents.ts";
import { CHAT_PLUGIN_ENVELOPE_BYTES } from "../chat/run-context.ts";
import type { ChatAdapter } from "../chat/adapter.ts";
import { ChatHttp } from "../../chat/http.ts";
import { ChatStore } from "../../chat/store.ts";
import { TenantAgentDirectory } from "../../chat/directory.ts";
import { ChatCoordinator } from "../../chat/coordinator.ts";
import { ChatWorkerClient } from "../../chat/worker-client.ts";
import { ChatWorkerPool } from "../../chat/worker-pool.ts";
import { timingSafeEqual } from "node:crypto";
import { createHash } from "node:crypto";

import { AccountHttp, AccountHttpError, readAccountJson } from "../../accounts/http.ts";
import { AccountError } from "../../accounts/store.ts";
import { AgentCatalog } from "../../accounts/agent-catalog.ts";
import { PersonalControlStore } from "../../accounts/personal-tools/control-store.ts";
import { WorkbenchGroupSharing } from "./group-sharing.ts";
import { WorkbenchShareConsents } from "./share-consents.ts";
import { WorkbenchCards, type CardRow } from "./agent-cards.ts";
import type { WorkbenchCardCompact } from "./collaboration-wire.ts";
import { PLATFORM_CHAT_OWNER_ID } from "../../chat/model.ts";
import { boundSessionCards, decorateSession, resolveCardRow, warmSessionCards, type CardRouteDeps } from "./agent-card-routes.ts";
import { loadTenantAgentDefinition } from "../../accounts/personal-tools/agent-run.ts";
import type { AgentRecord } from "../../accounts/personal-tools/agent-record.ts";
import type { AgentGrantRef } from "../../accounts/store.ts";
import { openWorkbenchAgentInstallation } from "./open-thread.ts";
import { WorkbenchRooms } from "./rooms.ts";
import { proxyAccountRequest } from "../../accounts/gateway.ts";
import { AccountWorkerManager, type AccountWorkerPool } from "../../accounts/worker-manager.ts";
import type { ChannelTaskLedger } from "../../accounts/personal-tools/channel-ledger.ts";
import { prepareAccountTenant } from "../../accounts/tenant-layout.ts";
import { KnowLoomTenantReconciler } from "../../knowledge/tenant-reconciler.ts";
import type { VoxLoomPaths } from "../../config/paths.ts";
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
import { CredentialStore } from "../../secrets/credential-store.ts";
import { createMcpMountHost, type McpMountHost } from "../../mcp/mount-host.ts";
import { credentialFreeServers, shareCapabilitiesOf } from "./share-capabilities.ts";
import { RevisionConflictError, type Registry } from "../../storage/registry.ts";
import type { WorkspaceManager } from "../../workspaces/workspace-manager.ts";
import { canFrontConversation } from "../../qca/remote-agent.ts";
import { renderWorkbenchHtml } from "./app-html.ts";
import { WORKBENCH_APP_CSS, WORKBENCH_APP_JS } from "./client/generated.ts";
import { isWorkbenchFontName, loadWorkbenchFontInfo, WORKBENCH_FONT_FILES, workbenchFontFaceCss, workbenchFontVersions } from "./fonts.ts";
import { WORKBENCH_ICON_SVG, WORKBENCH_MANIFEST } from "./assets.ts";
import { WORKBENCH_IME_JS } from "./ime/generated.ts";
import {
  isWorkbenchImeScheme,
  isWorkbenchPinyinDictionary,
  loadWorkbenchImeIndex,
  loadWorkbenchPinyinBigramInfo,
  loadWorkbenchPinyinDictionaryInfo,
  parseWorkbenchBuiltinIme,
  parseWorkbenchPinyinDictionary,
  parseWorkbenchPinyinFuzzy,
  workbenchImeConfig,
  type WorkbenchImeMode,
  type WorkbenchPinyinDictionaryId,
} from "./ime/builtin-ime.ts";
import { WORKBENCH_PINYIN_BIGRAM_PATH, WORKBENCH_PINYIN_DICTIONARY_PATHS } from "./ime/indexes.ts";
import type { PrivateTaskDecisionInput, PrivateTaskDecisionRefusal } from "../../accounts/private-task-channel.ts";
import { WorkbenchPrivateTasks } from "./private-task.ts";
import { workbenchWorkspaceView, type WorkbenchWorkspaceView } from "./workspace-view.ts";
import {
  parseWorkbenchAgentId,
  WORKBENCH_CONTENT_KEY,
  WORKBENCH_SENDER_ID,
  WORKBENCH_SENDER_NAME,
  WORKBENCH_TEMPLATE_ID,
  WorkbenchHub,
  workbenchConversationId,
  type WorkbenchIngestInput,
  type WorkbenchLiveState,
  type WorkbenchPushEvent,
  type WorkbenchStoredMessage,
} from "./model.ts";

const IME_ROUTE_PREFIX = "/api/workbench/v1/ime/";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https: http:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
} as const;

export interface WorkbenchListenOptions {
  hostname?: string;
  port?: number;
  publicOrigin?: string;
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
  paths?: VoxLoomPaths;
  accountWorker?: boolean;
  accountWorkers?: AccountWorkerPool;
  chatWorkers?: AccountWorkerPool;
  chat?: Pick<ChatAdapter, "handle">;
  /** The serve root's channel ledger, lent to the serve-kind account workers' private-task IPC. */
  privateTaskLedger?: () => ChannelTaskLedger | null;
  privateTaskQuestionAction?: PrivateTaskQuestionActionHandler;
  /** Built-in pinyin/wubi86 IME for the page; default from VOXLOOM_WORKBENCH_BUILTIN_IME, else "on". */
  builtinIme?: WorkbenchImeMode;
  /** Default smart-pinyin dictionary; from VOXLOOM_WORKBENCH_PINYIN_DICTIONARY, else "rime-ice". */
  pinyinDictionary?: WorkbenchPinyinDictionaryId;
  /** Default fuzzy-syllable rules; from VOXLOOM_WORKBENCH_PINYIN_FUZZY (preset or list), else none. */
  pinyinFuzzy?: readonly string[];
}

interface ConnectionState {
  connection: ChannelConnection;
  token: string;
}

interface StreamState {
  conversationId: string;
}

/** An ordinary conversation counts as "still waiting for its reply" for at most this long after the message was accepted. */
const BUSY_MAX_MS = 6 * 60 * 60_000;
/** The operator is the owner of the platform registry's Agents, so their cards are the owner's view. */
const OPERATOR_OWNER_ID = PLATFORM_CHAT_OWNER_ID;
function operatorCardRow(agent: { agentId: string; displayName: string; serviceProfile: CardRow["serviceProfile"]; kind: string; limits: { maxTaskRuntimeSeconds: number | null } }): CardRow {
  return { ownerAccountId: OPERATOR_OWNER_ID, ownerDisplayName: "", agentId: agent.agentId, name: agent.displayName, serviceProfile: agent.serviceProfile,
    kind: agent.kind === "a2a" ? "a2a" : "local", maxTaskRuntimeSeconds: agent.limits.maxTaskRuntimeSeconds };
}
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
/** The worker's way to hand an owner decision to the serve root (set once the private-task IPC is attached). */
export type WorkbenchLoopGatewayInput = {
  accountId: string; sessionDigest: string; connectionId: string; conversationId: string; isCurrent: () => boolean;
} & ({action: "list"} | {action: "create"; goal: string; resources?: string[]} | {action: "pause" | "resume" | "stop" | "wake"; loopId: string; expectedRevision: number}
  | {action: "activity"} | {action: "activity_cancel"; callId: string} | {action: "records"; refs: AgentGrantRef[]}
  | {action: "consult_revoked"; leadOwnerId: string; leadAgentId: string; allowed: string[]});
/** The root gateway must independently revalidate current source, membership, and loop ownership. */
export type WorkbenchLoopGateway = (input: WorkbenchLoopGatewayInput) => Promise<Record<string, unknown>>;

export type WorkbenchPrivateTaskDecider = (input: PrivateTaskDecisionInput) => Promise<"ok" | PrivateTaskDecisionRefusal>;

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

function validatePublicOrigin(value: string): string {
  const invalid = () => new Error(
    "Workbench public origin (--public-origin) must be a canonical absolute http/https origin without credentials, path, query, fragment, or wildcard/unspecified host.",
  );
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid();
  }
  // Comparing the serialized origin also rejects URL-parser repairs such as
  // whitespace, empty userinfo, dot paths, and empty query/fragment markers.
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    (value !== url.origin && value !== `${url.origin}/`) ||
    url.hostname.includes("*") ||
    url.hostname === "0.0.0.0" || url.hostname === "[::]"
  ) {
    throw invalid();
  }
  return url.origin;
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

function imeMethodNotAllowed(): Response {
  return new Response("method not allowed", { status: 405, headers: { ...SECURITY_HEADERS, allow: "GET, HEAD" } });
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

function requestError(error: unknown): Response {
  if (error instanceof AccountError || error instanceof AccountHttpError) {
    return jsonResponse(error.status, { code: error.code, message: error.message });
  }
  return jsonResponse(400, {
    code: "invalid_request",
    message: "The request could not be completed.",
  });
}

export interface WorkbenchSessionTeamMember {
  agentId: string;
  ownerAccountId: string;
  role: string;
  displayName: string;
  openable: boolean;
  isCoordinator: boolean;
}

export interface WorkbenchSessionTeam {
  teamId: string;
  name: string;
  enabled: boolean;
  revision: number;
  coordinatorAgentId: string;
  /** The coordinator's own 1:1 conversation; null when it cannot be opened. */
  conversationId: string | null;
  lastMessage: { text: string; direction: string; occurredAt: number } | null;
  members: WorkbenchSessionTeamMember[];
}

export class WorkbenchAdapter implements ChannelAdapter {
  #pageCss: Promise<string> | undefined;
  #pageHtml: Promise<string> | undefined;
  #groupSharing: WorkbenchGroupSharing | null = null;
  #rooms: WorkbenchRooms | null = null;
  readonly #credentials: Pick<CredentialStore, "getDingTalkSecret">;
  readonly #acceptInbound: AcceptInbound;
  readonly #now: () => number;
  readonly #onHealth: ((connectionId: string, health: ChannelHealth) => void) | undefined;
  readonly #listen: WorkbenchListenOptions;
  readonly #registry: Registry | undefined;
  readonly #workspaces: WorkspaceManager | undefined;
  readonly #paths: VoxLoomPaths | undefined;
  readonly #accountWorker: boolean;
  readonly #chat: Pick<ChatAdapter, "handle"> | undefined;
  #chatHttp: ChatHttp | null = null;
  #chatCoordinator: ChatCoordinator | null = null;
  #chatPluginDocuments: ChatPluginDocuments | null = null;
  readonly #providedChatWorkers: AccountWorkerPool | undefined;
  #chatWorkers: AccountWorkerPool | null = null;
  readonly #workerApiToken = crypto.randomUUID().replaceAll("-", "");
  #workerPort: number | null = null;
  readonly #providedAccountWorkers: AccountWorkerPool | undefined;
  readonly #privateTaskQuestionAction: PrivateTaskQuestionActionHandler | undefined;
  readonly #privateTaskLedger: (() => ChannelTaskLedger | null) | undefined;
  readonly #builtinIme: WorkbenchImeMode;
  readonly #pinyinDictionary: WorkbenchPinyinDictionaryId;
  readonly #pinyinFuzzy: readonly string[];
  #accountWorkers: AccountWorkerPool | null = null;
  #accountReconcile: Promise<void> | null = null;
  #knowledgeReconciler: KnowLoomTenantReconciler | null = null;
  #accountTimer: ReturnType<typeof setInterval> | null = null;
  #closingWorkers: Promise<void> | null = null;
  readonly hub = new WorkbenchHub();
  readonly #connections = new Map<string, ConnectionState>();
  readonly #health = new Map<string, ChannelHealth>();
  readonly #streams = new Map<string, StreamState>();
  /** Conversations whose last accepted message has not produced output yet; in memory, restored into every snapshot. */
  readonly #busy = new Map<string, { label: string; since: number }>();
  #privateTasks: WorkbenchPrivateTasks | null = null;
  #decider: WorkbenchPrivateTaskDecider | null = null;
  #loopGateway: WorkbenchLoopGateway | null = null;
  #cardDeps: CardRouteDeps | null = null;
  #server: ReturnType<typeof Bun.serve> | null = null;
  #accountHttp: AccountHttp | null = null;
  #origin = "";
  #openUrl: string | null = null;

  constructor(options: WorkbenchAdapterOptions) {
    this.#chat = options.chat;
    this.#providedChatWorkers = options.chatWorkers;
    this.#credentials = options.credentials;
    this.#acceptInbound = options.acceptInbound;
    this.#now = options.now ?? Date.now;
    this.#onHealth = options.onHealth;
    this.#listen = options.listen ?? { enabled: false };
    this.#registry = options.registry;
    this.#workspaces = options.workspaces;
    this.#paths = options.paths;
    this.#accountWorker = options.accountWorker === true;
    this.#providedAccountWorkers = options.accountWorkers;
    this.#privateTaskLedger = options.privateTaskLedger;
    this.#privateTaskQuestionAction = options.privateTaskQuestionAction;
    this.#builtinIme = options.builtinIme ?? parseWorkbenchBuiltinIme();
    this.#pinyinDictionary = options.pinyinDictionary ?? parseWorkbenchPinyinDictionary();
    this.#pinyinFuzzy = options.pinyinFuzzy ?? parseWorkbenchPinyinFuzzy();
  }

  openUrl(): string | null {
    return this.#openUrl;
  }

  /**
   * The account worker's private-task delivery handler: persists into this tenant's registry and pushes to the open
   * conversation. Null when the adapter has no registry (nothing to persist into).
   */
  privateTaskSink(): WorkbenchPrivateTasks | null {
    const registry = this.#registry;
    if (registry === undefined) return null;
    this.#privateTasks ??= new WorkbenchPrivateTasks({
      store: registry.workbenchPrivate(), hub: this.hub, now: this.#now,
      conversationAvailable: (connectionId, conversationId) => {
        if (conversationId.startsWith("roomtask:")) return this.#connections.has(connectionId) && this.#rooms?.availableExecution(connectionId, conversationId) === true;
        if (conversationId.startsWith("shared:")) return this.#connections.has(connectionId) && this.#groupSharing?.available(connectionId, conversationId) === true;
        try { this.#requireConversation(connectionId, conversationId); return this.#connections.has(connectionId); } catch { return false; }
      },
      onOutput: (conversationId) => { this.#busy.delete(conversationId); },
      onRoomReply: (reply) => this.#rooms?.relayReply(reply.connectionId, reply.conversationId, reply.messageId, reply.text),
      hasConnection: (connectionId) => this.#connections.has(connectionId),
    });
    return this.#privateTasks;
  }

  setLoopGateway(gateway: WorkbenchLoopGateway | null): void {
    this.#loopGateway = gateway;
  }

  setPrivateTaskDecider(decider: WorkbenchPrivateTaskDecider | null): void {
    this.#decider = decider;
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
      await this.stopListening();
      const detail = error instanceof Error ? error.message : String(error);
      this.#setHealth(connection.connectionId, "degraded", detail);
      throw new Error(detail);
    }
  }

  async disconnect(connectionId: string): Promise<void> {
    this.#connections.delete(connectionId);
    if (this.#connections.size === 0) await this.stopListening();
    this.#setHealth(connectionId, "stopped", "");
  }

  stopListening(): Promise<void> {
    this.#connections.clear();
    this.#openUrl = null;
    this.#origin = "";
    this.#chatHttp?.close();
    this.#chatHttp = null;
    this.#chatCoordinator?.close();
    this.#chatCoordinator = null;
    const documents = this.#chatPluginDocuments; this.#chatPluginDocuments = null;
    const closingChat = Promise.resolve(this.#chatWorkers?.close()).finally(() => documents?.close());
    this.#chatWorkers = null;
    this.#accountHttp = null;
    if (this.#server !== null) {
      this.#server.stop(true);
      this.#server = null;
    }
    if (this.#accountTimer !== null) clearInterval(this.#accountTimer);
    this.#accountTimer = null;
    const closingKnowledge = this.#knowledgeReconciler?.close();
    this.#knowledgeReconciler = null;
    const workers = this.#accountWorkers;
    this.#accountWorkers = null;
    if (workers === null) return Promise.all([this.#closingWorkers, closingKnowledge, closingChat]).then(() => {});
    // Close immediately, even if reconcile is still awaiting worker readiness.
    // The manager cancels its own children; a broken pool cannot block shutdown.
    const reconciling = this.#accountReconcile;
    this.#accountReconcile = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pending = Promise.all([
      reconciling,
      closingKnowledge,
      closingChat,
      Promise.resolve().then(() => workers.close()),
    ]).then(() => {}, () => {});
    const closing = Promise.race([
      pending,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 8_000);
        timer.unref?.();
      }),
    ]).finally(() => {
      clearTimeout(timer);
      if (this.#closingWorkers === closing) this.#closingWorkers = null;
    });
    this.#closingWorkers = closing;
    return closing;
  }

  #reconcileAccounts(workers: AccountWorkerPool): Promise<void> {
    if (this.#accountWorkers !== workers) return Promise.resolve();
    void this.#knowledgeReconciler?.reconcile();
    void this.#chatWorkers?.reconcile().catch(() => {});
    if (this.#accountReconcile !== null) return this.#accountReconcile;
    const pending = Promise.resolve().then(async () => {
      if (this.#accountWorkers === workers) await workers.reconcile();
    }).catch(() => {
      // A failed account resumes on the next cadence; no private diagnostics
      // or credentials belong in the root workbench health response.
    }).finally(() => {
      if (this.#accountReconcile === pending) this.#accountReconcile = null;
    });
    this.#accountReconcile = pending;
    return pending;
  }

  health(connectionId: string): ChannelHealth {
    return this.#health.get(connectionId) ?? {
      state: "stopped",
      detail: "",
      updatedAt: this.#now(),
    };
  }

  async privateTaskStreams(userId: string) {
    const workers = this.#accountWorkers;
    if (!workers?.streams) throw new Error("private_task_unavailable");
    return workers.streams(userId);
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
    if (input.final) {
      this.#streams.delete(input.streamId);
      this.#busy.delete(stream.conversationId);
    }
  }

  async send(
    target: MessageTarget,
    message: OutboundMessage,
  ): Promise<SendReceipt> {
    this.#active(target.connectionId);
    const providerMessageId = crypto.randomUUID();
    this.#busy.delete(target.conversationId);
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
    this.#busy.delete(input.target.conversationId);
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
    });
    this.hub.publish({
      type: "inbound",
      conversationId: input.conversationId,
      inboxId: accepted.inboxId,
      text,
      senderId,
      senderDisplayName,
    });
    this.#busy.set(input.conversationId, { label: "正在思考", since: now });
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
    const publicOrigin = this.#listen.publicOrigin === undefined
      ? undefined
      : validatePublicOrigin(this.#listen.publicOrigin);
    const hostname = this.#listen.hostname ?? "127.0.0.1";
    const port = (this.#accountWorker ? this.#workerPort : null) ?? this.#listen.port ?? 0;
    const apiToken = this.#accountWorker ? this.#workerApiToken : token;
    const loopback = LOOPBACK_HOSTS.has(hostname);
    const server = Bun.serve({
      hostname,
      port,
      idleTimeout: 0,
      // Chat snapshots include the complete room plus the trigger. Other routes
      // retain their own 128 KiB readAccountJson limit, including on this leaf.
      maxRequestBodySize: this.#accountWorker && this.#chat !== undefined ? CHAT_PLUGIN_ENVELOPE_BYTES : 128 * 1024,
      fetch: async (request) => {
        try {
          return await this.#handleRequest(request, connectionId, apiToken, loopback);
        } catch (error) {
          return requestError(error);
        }
      },
    });
    this.#server = server;
    if (this.#accountWorker) this.#workerPort = server.port!;
    this.#origin = publicOrigin ??
      `http://${hostname.includes(":") ? `[${hostname}]` : hostname}:${server.port}`;
    const knowledge = this.#accountWorker || this.#paths === undefined || this.#registry === undefined
      ? null : new KnowLoomTenantReconciler(this.#paths, this.#registry.accounts());
    this.#knowledgeReconciler = knowledge;
    this.#accountHttp = this.#accountWorker || this.#registry === undefined
      ? null
      : new AccountHttp(this.#registry.accounts(), this.#origin, {
        afterRegister: (userId) => {
          if (this.#paths === undefined || this.#knowledgeReconciler !== knowledge) return;
          prepareAccountTenant(this.#paths, userId);
          return knowledge?.reconcile();
        },
      });
    this.#openUrl = `${this.#origin}/#token=${encodeURIComponent(apiToken)}`;
    if (!this.#accountWorker) {
      if (this.#paths !== undefined && this.#registry !== undefined) {
        const paths = this.#paths, registry = this.#registry;
        const catalog = new AgentCatalog(paths, registry.accounts());
        const cards = new WorkbenchCards({ definition: ref => loadTenantAgentDefinition(paths, { ...ref, revision: 0 }),
          shareChoices: (viewerId, ref) => registry.accounts().workbenchShareFor(viewerId, ref) });
        this.#rooms = new WorkbenchRooms({ registry, catalog, cards, ledger: () => this.#privateTaskLedger?.() ?? null,
          shareInGroup: (groupId, ref) => registry.accounts().workbenchShareInGroup(groupId, ref) });
        this.#cardDeps = { cards, catalog, accounts: registry.accounts(), rooms: this.#rooms };
        let listing: McpMountHost | null = null;
        const mcp = (): McpMountHost => listing ??= createMcpMountHost({ paths, credentials: CredentialStore.open(paths.credentialsFile) });
        const consents = new WorkbenchShareConsents({ registry, accounts: registry.accounts(), catalog });
        this.#groupSharing = new WorkbenchGroupSharing({ registry, catalog, cards, consents,
          onConsentWritten: async ({ request, user, connectionId, shared, allowed }) => {
            const auth = this.#accountHttp, gateway = this.#loopGateway, token = auth?.sessionToken(request) ?? null;
            if (auth === null || gateway === null || token === null) return;
            await gateway({ accountId: user.userId, sessionDigest: createHash("sha256").update(token).digest("hex"), connectionId, conversationId: `shared:${user.userId}:${shared.ownerAccountId}:${encodeURIComponent(shared.agentId)}`,
              isCurrent: () => auth.user(request)?.userId === user.userId, action: "consult_revoked", leadOwnerId: shared.ownerAccountId, leadAgentId: shared.agentId, allowed: [...allowed] });
          },
          capabilities: (ownerId, agentId) => shareCapabilitiesOf({ definition: ref => loadTenantAgentDefinition(paths, { ...ref, revision: 0 }),
            servers: id => mcp().list(id), tools: (id, serverId, signal) => mcp().tools(id, serverId, signal),
            openServers: id => credentialFreeServers(paths, id) }, ownerId, agentId),
          ledger: () => this.#privateTaskLedger?.() ?? null,
          accountChoices: userId => {
            let store: PersonalControlStore | null = null;
            try {
              store = PersonalControlStore.openReadOnly(paths.root);
              return store.accounts(userId).filter(account => account.state === "connected").map(account => ({ provider: account.provider,
                label: `${account.provider} · ${account.identity?.displayName ?? "已连接"}` }));
            } catch { throw new AccountHttpError(503, "accounts_unavailable", "账号服务暂时不可用，请稍后重试。"); }
            finally { store?.close(); }
          } });
      }
      const workers = this.#providedAccountWorkers ??
        (this.#paths === undefined || this.#registry === undefined ? null : new AccountWorkerManager({
          paths: this.#paths, accounts: this.#registry.accounts(), kind: "serve",
          ...(this.#privateTaskLedger === undefined ? {} : { privateTaskLedger: this.#privateTaskLedger }),
          ...(this.#privateTaskQuestionAction === undefined ? {} : { privateTaskQuestionAction: this.#privateTaskQuestionAction }),
        }));
      this.#accountWorkers = workers;
      if (workers !== null && this.#paths !== undefined && this.#registry !== undefined && this.#accountHttp !== null) {
        const documents = new ChatPluginDocuments(this.#paths.root, this.#registry.chatDatabase(), id => this.#registry?.accounts().getUser(id)?.enabled === true);
        this.#chatPluginDocuments = documents;
        const store = new ChatStore(this.#registry.chatDatabase(), documents);
        documents.recover();
        const directory = new TenantAgentDirectory(this.#paths, this.#registry.accounts());
        const chatWorkers = this.#providedChatWorkers ?? new ChatWorkerPool({ paths: this.#paths, accounts: this.#registry.accounts() });
        this.#chatWorkers = chatWorkers;
        const coordinator = new ChatCoordinator(store, directory, new ChatWorkerClient(chatWorkers, documents));
        this.#chatCoordinator = coordinator;
        this.#chatHttp = new ChatHttp({ auth: this.#accountHttp, accounts: this.#registry.accounts(), store, directory, origin: this.#origin,
          wake: () => coordinator.wake() });
        coordinator.start();
      }
      if (workers !== null) {
        this.#accountTimer = setInterval(() => { void this.#reconcileAccounts(workers); }, 5_000);
        this.#accountTimer.unref?.();
        await this.#reconcileAccounts(workers);
      }
    }
  }

  async #handleRequest(
    request: Request,
    connectionId: string,
    token: string,
    loopback: boolean,
  ): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/") {
      this.#pageHtml ??= workbenchFontVersions().then(renderWorkbenchHtml);
      return textResponse(await this.#pageHtml, "text/html; charset=utf-8");
    }
    if (request.method === "GET" && url.pathname === "/manifest.webmanifest") {
      return textResponse(WORKBENCH_MANIFEST, "application/manifest+json; charset=utf-8");
    }
    if (request.method === "GET" && url.pathname === "/assets/app.svg") {
      return textResponse(WORKBENCH_ICON_SVG, "image/svg+xml; charset=utf-8");
    }
    if (request.method === "GET" && url.pathname === "/assets/workbench.css") {
      this.#pageCss ??= workbenchFontFaceCss().then((faces) => faces + WORKBENCH_APP_CSS);
      return textResponse(await this.#pageCss, "text/css; charset=utf-8");
    }
    if (url.pathname.startsWith("/assets/fonts/")) {
      if (request.method !== "GET" && request.method !== "HEAD") return imeMethodNotAllowed();
      const name = url.pathname.slice("/assets/fonts/".length);
      // Exact whitelist on the raw (undecoded) name: no separators, dots-only segments or escapes can match.
      if (!isWorkbenchFontName(name)) return new Response("not found", { status: 404, headers: { ...SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8" } });
      return await this.#staticBinary(request, await loadWorkbenchFontInfo(name), WORKBENCH_FONT_FILES[name], "font/woff2");
    }
    if (request.method === "GET" && url.pathname === "/assets/workbench.js") {
      return textResponse(WORKBENCH_APP_JS, "text/javascript; charset=utf-8");
    }
    if (request.method === "GET" && url.pathname === "/assets/workbench-ime.js") {
      return textResponse(WORKBENCH_IME_JS, "text/javascript; charset=utf-8");
    }
    if (url.pathname.startsWith("/internal/chat/")) {
      if (!this.#accountWorker || this.#chat === undefined) return jsonResponse(404, { code: "not_found" });
      if (!authorized(request, token)) return jsonResponse(401, { code: "unauthorized" });
      return await this.#chat.handle(request) ?? jsonResponse(404, { code: "not_found" });
    }
    const chatResponse = await this.#chatHttp?.handle(request);
    if (chatResponse != null) return chatResponse;
    const authResponse = await this.#accountHttp?.handle(request);
    if (authResponse != null) return authResponse;
    if (url.pathname.startsWith(IME_ROUTE_PREFIX)
      && (request.method === "GET"
        || url.pathname.startsWith(`${IME_ROUTE_PREFIX}dictionary/`)
        || url.pathname === `${IME_ROUTE_PREFIX}bigram`)) {
      // Static dictionaries: the root bearer or any signed-in account may read
      // them directly, with no per-account worker involved.
      if (!authorized(request, token) && this.#accountHttp?.user(request) == null) {
        return jsonResponse(401, { code: "unauthorized", message: "Workbench authorization is required." });
      }
      return await this.#imeRoute(request, url);
    }
    if (!/^\/api\/workbench\/v1(?:\/|$)/u.test(url.pathname)) {
      return jsonResponse(404, { code: "not_found", message: "Not found." });
    }
    // Only the explicit root bearer selects the root Registry. A cookie,
    // including one belonging to an administrator, always selects a leaf.
    if (!authorized(request, token)) {
      const auth = this.#accountHttp;
      if (auth === null || auth.user(request) === null) {
        return jsonResponse(401, {
          code: "unauthorized",
          message: "Workbench authorization is required.",
        });
      }
      if (this.#accountWorkers === null) {
        return jsonResponse(503, { code: "worker_unavailable", message: "Account worker is unavailable." });
      }
      const user = auth.user(request)!;
      const loopPath = url.pathname.match(/^\/api\/workbench\/v1\/conversations\/([^/]+)\/loops(?:\/([^/]+)\/(pause|resume|stop|wake))?$/u);
      if (loopPath !== null) {
        if (request.headers.get("x-voxloom-account-id") !== user.userId) return jsonResponse(409, {code: "account_changed"});
        if (request.method !== "GET" && !originAllowed(request, this.#origin, loopback)) return jsonResponse(403, {code: "origin_rejected"});
        if (request.method !== "GET" && !/^application\/json(?:;|$)/iu.test(request.headers.get("content-type") ?? "")) return jsonResponse(415, {code: "json_required"});
        const gateway = this.#loopGateway;
        if (gateway === null) throw new AccountHttpError(503, "loop_unavailable", "Continuous tasks are unavailable.");
        let conversationId: string, loopId: string | undefined;
        try { conversationId = decodeURIComponent(loopPath[1]!); loopId = loopPath[2] === undefined ? undefined : decodeURIComponent(loopPath[2]); }
        catch { throw new AccountHttpError(400, "invalid_request", "Invalid identifier."); }
        if (!conversationId || conversationId.length > 512 || (loopId !== undefined && (!loopId || loopId.length > 512))) throw new AccountHttpError(400, "invalid_request", "Invalid identifier.");
        const session = auth.sessionToken(request);
        if (session === null) throw new AccountHttpError(401, "unauthorized", "Workbench authorization is required.");
        const common = { accountId: user.userId, sessionDigest: createHash("sha256").update(session).digest("hex"), connectionId, conversationId, isCurrent: () => auth.user(request)?.userId === user.userId };
        if (request.method === "GET" && loopId === undefined) return jsonResponse(200, await gateway({...common, action: "list"}));
        if (request.method !== "POST") return jsonResponse(404, {code: "not_found"});
        const body = await readAccountJson(request) as Record<string, unknown>;
        if (!common.isCurrent()) throw new AccountHttpError(401, "unauthorized", "Workbench authorization is required.");
        if (loopId === undefined) {
          if (!body || typeof body.goal !== "string" || !body.goal.trim() || body.goal.length > 8192 || (body.resources !== undefined && (!Array.isArray(body.resources) || body.resources.length > 32 || body.resources.some(v => typeof v !== "string" || !v || v.length > 2048))) || Object.keys(body).some(k => k !== "goal" && k !== "resources")) throw new AccountHttpError(400, "invalid_request", "Invalid goal or resources.");
          return jsonResponse(200, await gateway({...common, action: "create", goal: body.goal.trim(), ...(body.resources === undefined ? {} : {resources: body.resources as string[]})}));
        }
        if (!body || !Number.isSafeInteger(body.expectedRevision) || (body.expectedRevision as number) < 1 || Object.keys(body).some(k => k !== "expectedRevision")) throw new AccountHttpError(400, "invalid_request", "Invalid revision.");
        return jsonResponse(200, await gateway({...common, action: loopPath[3] as "pause" | "resume" | "stop" | "wake", loopId, expectedRevision: body.expectedRevision as number}));
      }
      const activityPath = url.pathname.match(/^\/api\/workbench\/v1\/conversations\/([^/]+)\/activity(?:\/([^/]+)\/cancel)?$/u);
      if (activityPath !== null) return await this.#activityRoute(request, auth, user, connectionId, loopback, activityPath);
      if (this.#groupSharing !== null) {
        const mutation = request.method !== "GET" && request.method !== "HEAD";
        if (mutation && !originAllowed(request, this.#origin, loopback)) return jsonResponse(403, { code: "origin_rejected" });
        const bootstrap = request.method === "GET" && url.pathname === "/api/workbench/v1/session";
        if ((!bootstrap || request.headers.has("x-voxloom-account-id")) && request.headers.get("x-voxloom-account-id") !== user.userId) return jsonResponse(409, { code: "account_changed" });
        const cardPath = url.pathname.match(/^\/api\/workbench\/v1\/agents\/([^/]+)\/card$/u);
        if (cardPath !== null) return await this.#cardRoute(request, auth, user.userId, connectionId, cardPath[1]!);
        const room = await this.#rooms?.handle(request, user, connectionId, () => auth.user(request)?.userId === user.userId);
        if (room != null) return room;
        const shared = await this.#groupSharing.handle(request, user, connectionId, () => auth.user(request)?.userId === user.userId);
        if (shared !== null) return shared;
      }
      const response = await proxyAccountRequest(request, {
        auth, workers: this.#accountWorkers, kind: "serve",
      });
      if (response.ok && request.method === "GET" && url.pathname === "/api/workbench/v1/session" && this.#groupSharing !== null) {
        const session = await response.json() as { agents?: Array<{ agentId: string }> };
        const own = session.agents ?? [], deps = this.#cardDeps;
        if (deps !== null) await warmSessionCards(deps, user.userId, own.map(agent => agent.agentId), refs => this.#recordsOf(request, auth, user.userId, connectionId, refs));
        const agents = [...(deps === null ? own : decorateSession(deps, user.userId, own)), ...(this.#rooms?.entries(user.userId, connectionId) ?? []), ...this.#groupSharing.entries(user.userId, connectionId)];
        boundSessionCards(agents as Parameters<typeof boundSessionCards>[0]);
        return jsonResponse(200, { ...session, sharingAvailable: true, agents });
      }
      return response;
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
    return await this.#route(request, url, connectionId);
  }

  async #cardRoute(request: Request, auth: AccountHttp, userId: string, connectionId: string, encodedRef: string): Promise<Response> {
    let row = null;
    try { row = this.#cardDeps === null || request.method !== "GET" ? null : resolveCardRow(this.#cardDeps, userId, decodeURIComponent(encodedRef)); } catch { row = null; }
    if (row === null || this.#cardDeps === null) return jsonResponse(404, { code: "not_found", message: "Not found." });
    // The record is read when it is not cached yet, so a card read before any session read still carries it.
    await this.#cardDeps.cards.warm([{ ownerAccountId: row.ownerAccountId, agentId: row.agentId }], refs => this.#recordsOf(request, auth, userId, connectionId, refs));
    return jsonResponse(200, { card: this.#cardDeps.cards.full(userId, row) });
  }

  /** An operator session has no account: it reads cards of the platform registry's own Agents, with no observed record. */
  #operatorCard(encodedRef: string): Response {
    let id = "";
    try { id = decodeURIComponent(encodedRef); } catch { /* an undecodable id is unknown */ }
    const agent = this.#registry?.getAgent(id) ?? null;
    if (agent === null || !agent.enabled || !canFrontConversation(agent)) return jsonResponse(404, { code: "not_found", message: "Not found." });
    return jsonResponse(200, { card: this.#operatorCards().full(OPERATOR_OWNER_ID, operatorCardRow(agent)) });
  }
  #operatorCardsHost: WorkbenchCards | null = null;
  #operatorCards(): WorkbenchCards { return this.#operatorCardsHost ??= new WorkbenchCards({ definition: () => null }); }

  /** Observed records live in the process that owns the collaboration store; a slow or absent one simply yields none. */
  async #recordsOf(request: Request, auth: AccountHttp, userId: string, connectionId: string, refs: AgentGrantRef[]): Promise<Array<AgentRecord | null>> {
    const gateway = this.#loopGateway, token = auth.sessionToken(request);
    if (gateway === null || token === null) return refs.map(() => null);
    const deadline = Date.now() + 1500;
    const result = await gateway({ accountId: userId, sessionDigest: createHash("sha256").update(token).digest("hex"), connectionId, conversationId: "session",
      isCurrent: () => Date.now() < deadline && auth.user(request)?.userId === userId, action: "records", refs });
    return result.records as Array<AgentRecord | null>;
  }

  /** The helper-call activity of a conversation, answered by the process that owns the collaboration store. */
  async #activityRoute(request: Request, auth: AccountHttp, user: { userId: string }, connectionId: string, loopback: boolean, match: RegExpMatchArray): Promise<Response> {
    if (request.headers.get("x-voxloom-account-id") !== user.userId) return jsonResponse(409, { code: "account_changed" });
    const cancel = match[2] !== undefined;
    if (request.method !== (cancel ? "POST" : "GET")) return jsonResponse(404, { code: "not_found" });
    if (cancel && !originAllowed(request, this.#origin, loopback)) return jsonResponse(403, { code: "origin_rejected" });
    if (cancel && !/^application\/json(?:;|$)/iu.test(request.headers.get("content-type") ?? "")) return jsonResponse(415, { code: "json_required" });
    const gateway = this.#loopGateway, token = auth.sessionToken(request);
    if (gateway === null) throw new AccountHttpError(503, "activity_unavailable", "Collaboration activity is unavailable.");
    if (token === null) throw new AccountHttpError(401, "unauthorized", "Workbench authorization is required.");
    let conversationId: string, callId: string | undefined;
    try { conversationId = decodeURIComponent(match[1]!); callId = match[2] === undefined ? undefined : decodeURIComponent(match[2]); }
    catch { throw new AccountHttpError(400, "invalid_request", "Invalid identifier."); }
    if (!conversationId || conversationId.length > 512 || (callId !== undefined && !UUID_PATTERN.test(callId))) throw new AccountHttpError(400, "invalid_request", "Invalid identifier.");
    if (cancel) await readAccountJson(request);
    const common = { accountId: user.userId, sessionDigest: createHash("sha256").update(token).digest("hex"), connectionId, conversationId, isCurrent: () => auth.user(request)?.userId === user.userId };
    return jsonResponse(200, await gateway(callId === undefined ? { ...common, action: "activity" } : { ...common, action: "activity_cancel", callId }));
  }

  async #imeRoute(request: Request, url: URL): Promise<Response> {
    const path = url.pathname.slice(IME_ROUTE_PREFIX.length);
    if (path === "config") {
      return jsonResponse(200, await workbenchImeConfig(this.#builtinIme, "/api/workbench/v1", this.#pinyinDictionary, this.#pinyinFuzzy));
    }
    if (path.startsWith("dictionary/")) return await this.#imeDictionary(request, path.slice("dictionary/".length));
    if (path === "bigram") return await this.#imeBigram(request);
    const match = path.match(/^index\/([a-z0-9]+)$/u);
    if (match === null || !isWorkbenchImeScheme(match[1]!) || !this.#imeEnabled(match[1])) {
      return jsonResponse(404, { code: "not_found", message: "Not found." });
    }
    const { text, sha256 } = await loadWorkbenchImeIndex(match[1]);
    return new Response(text, {
      status: 200,
      headers: {
        ...SECURITY_HEADERS,
        "content-type": "text/plain; charset=utf-8",
        // The URL carries the digest (?sha256=...), so a cached copy is exact.
        "cache-control": "private, max-age=31536000, immutable",
        etag: `"${sha256}"`,
        "x-voxloom-ime-sha256": sha256,
      },
    });
  }

  async #imeDictionary(request: Request, id: string): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") return imeMethodNotAllowed();
    if (!isWorkbenchPinyinDictionary(id) || !this.#imeEnabled("pinyin")) {
      return jsonResponse(404, { code: "not_found", message: "Not found." });
    }
    return await this.#imeBinary(request, await loadWorkbenchPinyinDictionaryInfo(id), WORKBENCH_PINYIN_DICTIONARY_PATHS[id]);
  }

  async #imeBigram(request: Request): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") return imeMethodNotAllowed();
    if (!this.#imeEnabled("pinyin")) return jsonResponse(404, { code: "not_found", message: "Not found." });
    return await this.#imeBinary(request, await loadWorkbenchPinyinBigramInfo(), WORKBENCH_PINYIN_BIGRAM_PATH);
  }

  async #imeBinary(request: Request, info: { sha256: string; bytes: number }, path: string): Promise<Response> {
    return await this.#staticBinary(request, info, path, "application/octet-stream", { "x-voxloom-ime-sha256": info.sha256 });
  }

  /** Immutable, digest-addressed binary body with etag/304 handling (IME data and fonts). */
  async #staticBinary(
    request: Request,
    info: { sha256: string; bytes: number },
    path: string,
    contentType: string,
    extra: Record<string, string> = {},
  ): Promise<Response> {
    const { sha256, bytes } = info;
    const headers = {
      ...SECURITY_HEADERS,
      // The URL carries the digest (?sha256=... / ?v=...), so a cached copy is exact.
      "cache-control": "private, max-age=31536000, immutable",
      etag: `"${sha256}"`,
      ...extra,
    };
    const supplied = request.headers.get("if-none-match");
    if (supplied !== null && supplied.split(",").some((tag) => tag.trim().replace(/^W\//u, "") === `"${sha256}"`)) {
      return new Response(null, { status: 304, headers });
    }
    const full = { ...headers, "content-type": contentType, "content-length": String(bytes) };
    return new Response(request.method === "HEAD" ? null : Bun.file(path), { status: 200, headers: full });
  }

  #imeEnabled(scheme: "pinyin" | "wubi86"): boolean {
    return this.#builtinIme === "on" || this.#builtinIme === scheme;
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
    const operatorCard = path.match(/^\/api\/workbench\/v1\/agents\/([^/]+)\/card$/u);
    if (operatorCard !== null && request.method === "GET") return this.#operatorCard(operatorCard[1]!);
    if (request.method === "POST" && path === "/api/workbench/v1/threads") {
      const body = await readAccountJson(request) as { agentId?: unknown };
      const agentId = typeof body.agentId === "string" ? body.agentId.trim() : "";
      if (agentId === "") throw new Error("agentId is required");
      return jsonResponse(200, this.#openThread(connectionId, agentId));
    }
    const messages = path.match(
      /^\/api\/workbench\/v1\/conversations\/([^/]+)\/messages$/u,
    );
    if (messages !== null && request.method === "GET") {
      const conversationId = decodeURIComponent(messages[1]!);
      this.#requireConversation(connectionId, conversationId);
      return jsonResponse(200, {
        messages: this.#messages(connectionId, conversationId),
        ...this.#live(connectionId, conversationId),
      });
    }
    if (messages !== null && request.method === "POST") {
      const conversationId = decodeURIComponent(messages[1]!);
      this.#requireConversation(connectionId, conversationId);
      const body = await readAccountJson(request) as { text?: unknown };
      const text = typeof body.text === "string" ? body.text : "";
      // Body delivery may await while an Agent or installation is disabled.
      this.#requireConversation(connectionId, conversationId);
      const result = await this.ingest({
        connectionId,
        conversationId,
        text,
        conversationTitle: this.#conversationTitle(conversationId),
      });
      return jsonResponse(202, result);
    }
    const decision = path.match(
      /^\/api\/workbench\/v1\/conversations\/([^/]+)\/private-tasks\/([^/]+)\/approvals\/([^/]+)$/u,
    );
    if (decision !== null && request.method === "POST") {
      return await this.#decideApproval(request, connectionId, decodeURIComponent(decision[1]!), decodeURIComponent(decision[2]!), decodeURIComponent(decision[3]!));
    }
    const taskMode = path.match(
      /^\/api\/workbench\/v1\/conversations\/([^/]+)\/task-mode$/u,
    );
    if (taskMode !== null && request.method === "POST") {
      return await this.#setTaskMode(request, connectionId, decodeURIComponent(taskMode[1]!));
    }
    const events = path.match(
      /^\/api\/workbench\/v1\/conversations\/([^/]+)\/events$/u,
    );
    if (events !== null && request.method === "GET") {
      const conversationId = decodeURIComponent(events[1]!);
      this.#requireConversation(connectionId, conversationId);
      return this.#sse(connectionId, conversationId, request.signal);
    }
    return jsonResponse(404, { code: "not_found", message: "Not found." });
  }

  /**
   * The signed-in owner's decision on an approval card of a private task. Only an account worker (reached through the cookie
   * proxy) serves it; the root bearer never does. The conversation must be this account's own enabled private-task
   * conversation and the card must be one this worker delivered and that is still waiting. The decision then goes to the
   * serve root, which checks the task's intake again before anything is recorded.
   */
  async #decideApproval(request: Request, connectionId: string, conversationId: string, requestId: string, approvalId: string): Promise<Response> {
    if (!this.#accountWorker || this.#registry === undefined) throw new AccountHttpError(404, "not_found", "Not found.");
    this.#requireConversation(connectionId, conversationId);
    const installation = this.#registry.findInstallation("workbench", connectionId, conversationId);
    if (installation === null || installation.taskMode !== "private_task") throw new AccountHttpError(404, "not_found", "Not found.");
    if (!UUID_PATTERN.test(requestId) || approvalId === "" || approvalId.length > 128) throw new AccountHttpError(404, "not_found", "Not found.");
    const body = await readAccountJson(request) as { decision?: unknown; expectedRevision?: unknown };
    const decision = body.decision === "approve" || body.decision === "reject" ? body.decision : null;
    const revision = typeof body.expectedRevision === "number" && Number.isSafeInteger(body.expectedRevision) && body.expectedRevision >= 1 ? body.expectedRevision : null;
    if (decision === null || revision === null) throw new AccountHttpError(400, "invalid_request", "decision and expectedRevision are required.");
    const card = this.#registry.workbenchPrivate().approval(connectionId, conversationId, approvalId);
    if (card === null || card.requestId !== requestId) throw new AccountHttpError(404, "not_found", "Not found.");
    if (card.state !== "pending") throw new AccountHttpError(409, "approval_decided", "This confirmation has already been handled.");
    const decider = this.#decider;
    if (decider === null) throw new AccountHttpError(503, "decision_unavailable", "Decisions are unavailable right now.");
    const answer = await decider({ conversationId, requestId, approvalId, decision, expectedRevision: revision });
    if (answer === "ok") return jsonResponse(202, { accepted: true });
    if (answer === "decision_not_found") throw new AccountHttpError(404, "not_found", "Not found.");
    if (answer === "decision_conflict") throw new AccountHttpError(409, "approval_decided", "This confirmation has already been handled.");
    if (answer === "decision_invalid") throw new AccountHttpError(400, "invalid_request", "The decision could not be accepted.");
    throw new AccountHttpError(503, "decision_unavailable", "Decisions are unavailable right now.");
  }

  /** The owner's 私有任务 switch for one conversation: the installation task-mode write the Console route performs, in this tenant's registry. */
  async #setTaskMode(request: Request, connectionId: string, conversationId: string): Promise<Response> {
    if (!this.#accountWorker || this.#registry === undefined) throw new AccountHttpError(404, "not_found", "Not found.");
    this.#requireConversation(connectionId, conversationId);
    const installation = this.#registry.findInstallation("workbench", connectionId, conversationId);
    if (installation === null) throw new AccountHttpError(404, "not_found", "Not found.");
    const body = await readAccountJson(request) as { taskMode?: unknown; expectedRevision?: unknown };
    const mode = body.taskMode === "conversation" || body.taskMode === "private_task" || body.taskMode === "answer_only" ? body.taskMode : null;
    if (mode === null || typeof body.expectedRevision !== "number" || !Number.isSafeInteger(body.expectedRevision)) {
      throw new AccountHttpError(400, "invalid_request", "taskMode and expectedRevision are required.");
    }
    try {
      const updated = this.#registry.setInstallationTaskMode(installation.installationId, mode, body.expectedRevision);
      return jsonResponse(200, { taskMode: updated.taskMode, installationRevision: updated.revision });
    } catch (error) {
      if (error instanceof RevisionConflictError) {
        throw new AccountHttpError(409, "revision_conflict", "The conversation changed; reload and try again.");
      }
      throw error;
    }
  }

  #requireConversation(connectionId: string, conversationId: string): void {
    const registry = this.#registry;
    const installation = registry?.findInstallation("workbench", connectionId, conversationId);
    if (installation == null || !installation.enabled || installation.state !== "active") {
      throw new AccountHttpError(404, "not_found", "Not found.");
    }
    const agent = registry!.resolveInstallationAgent(installation);
    if (agent === null || !agent.enabled || !canFrontConversation(agent)) {
      throw new AccountHttpError(404, "not_found", "Not found.");
    }
  }

  #threadSummary(connectionId: string, agentId: string): {
    conversationId: string;
    installationId: string | null;
    taskMode: "conversation" | "private_task" | "answer_only";
    installationRevision: number | null;
    lastMessage: { text: string; direction: string; occurredAt: number } | null;
  } {
    const registry = this.#registry!;
    const conversationId = workbenchConversationId(agentId);
    let installation = registry.findInstallation("workbench", connectionId, conversationId);
    // Disabled or detached installations must not expose stale previews.
    if (installation !== null) {
      try {
        this.#requireConversation(connectionId, conversationId);
      } catch {
        installation = null;
      }
    }
    const lastMessage = installation === null
      ? null
      : this.#messages(connectionId, conversationId).at(-1) ?? null;
    return {
      conversationId,
      installationId: installation?.installationId ?? null,
      taskMode: installation?.taskMode ?? (this.#accountWorker ? "private_task" : "conversation"),
      installationRevision: installation?.revision ?? null,
      lastMessage: lastMessage === null
        ? null
        : { text: lastMessage.text, direction: lastMessage.direction, occurredAt: lastMessage.occurredAt },
    };
  }

  /**
   * Teams as the sidebar tree. A team conversation is the coordinator's own
   * 1:1 conversation, so no installation exists per team. Only teams whose
   * coordinator is a local Agent of this registry are listed; members that
   * cannot front a conversation here (remote, granted from another account,
   * disabled) are listed with `openable: false`.
   */
  #sessionTeams(connectionId: string): WorkbenchSessionTeam[] {
    const registry = this.#registry!;
    const teams: WorkbenchSessionTeam[] = [];
    for (const team of registry.listTeams()) {
      const ownerAccountId = team.coordinator.ownerAccountId;
      const localAgent = (ref: { ownerAccountId: string; agentId: string }) => {
        if (ref.ownerAccountId !== ownerAccountId) return null;
        const agent = registry.getAgent(ref.agentId);
        return agent !== null && agent.enabled && canFrontConversation(agent) ? agent : null;
      };
      const coordinator = registry.getAgent(team.coordinator.agentId);
      if (coordinator === null) continue;
      const front = localAgent(team.coordinator);
      const summary = front === null ? null : this.#threadSummary(connectionId, front.agentId);
      const members: WorkbenchSessionTeamMember[] = [{
        agentId: coordinator.agentId,
        ownerAccountId,
        role: "",
        displayName: coordinator.displayName,
        openable: front !== null,
        isCoordinator: true,
      }];
      for (const member of team.members) {
        const agent = registry.getAgent(member.ref.agentId);
        const known = member.ref.ownerAccountId === ownerAccountId && agent !== null;
        members.push({
          agentId: member.ref.agentId,
          ownerAccountId: member.ref.ownerAccountId,
          role: member.role,
          displayName: known ? agent.displayName : member.ref.agentId,
          openable: localAgent(member.ref) !== null,
          isCoordinator: false,
        });
      }
      teams.push({
        teamId: team.teamId,
        name: team.name,
        enabled: team.enabled,
        revision: team.revision,
        coordinatorAgentId: coordinator.agentId,
        conversationId: summary?.conversationId ?? null,
        lastMessage: summary?.lastMessage ?? null,
        members,
      });
    }
    return teams;
  }

  #session(connectionId: string): {
    connectionId: string;
    user: null;
    operator: true;
    agents: Array<{
      agentId: string;
      displayName: string;
      conversationId: string;
      installationId: string | null;
      taskMode: "conversation" | "private_task" | "answer_only";
      installationRevision: number | null;
      lastMessage: { text: string; direction: string; occurredAt: number } | null;
      workspace: WorkbenchWorkspaceView;
      card?: WorkbenchCardCompact;
    }>;
    teams: WorkbenchSessionTeam[];
  } {
    const registry = this.#registry;
    if (registry === undefined) {
      return { connectionId, user: null, operator: true, agents: [], teams: [] };
    }
    const agents = registry.listAgents().filter(
      (agent) => agent.enabled && canFrontConversation(agent),
    );
    return {
      connectionId,
      user: null,
      operator: true,
      agents: agents.map((agent) => {
        const summary = this.#threadSummary(connectionId, agent.agentId);
        const card = this.#operatorCards().compact(OPERATOR_OWNER_ID, operatorCardRow(agent));
        return {
          agentId: agent.agentId,
          displayName: agent.displayName,
          conversationId: summary.conversationId,
          installationId: summary.installationId,
          taskMode: summary.taskMode,
          installationRevision: summary.installationRevision,
          lastMessage: summary.lastMessage,
          workspace: workbenchWorkspaceView(this.#paths, agent),
          ...(card === null ? {} : { card }),
        };
      }),
      teams: this.#sessionTeams(connectionId),
    };
  }

  #openThread(connectionId: string, agentId: string): {
    conversationId: string;
    installationId: string;
    messages: WorkbenchStoredMessage[];
    taskMode: "conversation" | "private_task" | "answer_only";
    installationRevision: number;
    busy: WorkbenchLiveState["busy"];
    task: WorkbenchLiveState["task"];
    stream: WorkbenchLiveState["stream"];
    workspace: WorkbenchWorkspaceView;
  } {
    const registry = this.#registry;
    if (registry === undefined) throw new Error("workbench registry is unavailable");
    const agent = registry.getAgent(agentId);
    if (agent === null || !agent.enabled || !canFrontConversation(agent)) {
      throw new AccountHttpError(404, "not_found", "Not found.");
    }
    const { conversationId, installation } = openWorkbenchAgentInstallation(registry, {
      connectionId, agentId, accountWorker: this.#accountWorker, now: this.#now(),
    });
    return {
      conversationId,
      installationId: installation.installationId,
      messages: this.#messages(connectionId, conversationId),
      taskMode: installation.taskMode,
      installationRevision: installation.revision,
      workspace: workbenchWorkspaceView(this.#paths, agent),
      ...this.#live(connectionId, conversationId),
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
    let transcript: WorkbenchStoredMessage[] = [];
    try {
      transcript = workspaces.open(installation).listConversationMessages()
        .filter((message) =>
          message.messageType === "text" ||
          message.messageType === "rich_text" ||
          message.direction === "assistant"
        )
        .map((message) => ({
          messageId: message.inboxId ?? message.messageId,
          direction: message.direction,
          actorId: message.actorId,
          actorDisplayName: message.actorDisplayName,
          text: message.text,
          messageType: message.messageType,
          occurredAt: message.occurredAt,
        }));
    } catch {
      transcript = [];
    }
    return this.#withPrivate(connectionId, conversationId, installation.agentId, transcript);
  }

  /**
   * A private-task conversation also shows what the task delivered (results, questions, failures, approval cards). Those live
   * in the tenant-local store, never in the workspace transcript, so they are merged here and only here.
   */
  #withPrivate(
    connectionId: string,
    conversationId: string,
    agentId: string,
    transcript: WorkbenchStoredMessage[],
  ): WorkbenchStoredMessage[] {
    const registry = this.#registry;
    if (registry === undefined) return transcript;
    let rows: ReturnType<ReturnType<Registry["workbenchPrivate"]>["list"]>;
    try { rows = registry.workbenchPrivate().list(connectionId, conversationId); } catch { return transcript; }
    if (rows.length === 0) return transcript;
    const actorDisplayName = registry.getAgent(agentId)?.displayName ?? "";
    const privateMessages = rows.map((row): WorkbenchStoredMessage => ({
      messageId: `private:${row.itemKey}`,
      direction: "assistant",
      actorId: agentId,
      actorDisplayName,
      text: row.text,
      messageType: row.kind === "approval" ? "approval_card" : "text",
      occurredAt: row.occurredAt,
      ...(row.card === null ? {} : { card: row.card }),
      ...(row.requestId === null ? {} : { requestId: row.requestId }),
    }));
    // Stable merge: the transcript keeps its order, private rows slot in by time.
    return [...transcript, ...privateMessages]
      .map((message, index) => ({ message, index }))
      .sort((a, b) => a.message.occurredAt - b.message.occurredAt || a.index - b.index)
      .map((item) => item.message);
  }

  /** What the conversation is doing now, for a snapshot: a waiting ordinary reply and/or a running private task. */
  #live(connectionId: string, conversationId: string): WorkbenchLiveState {
    let busy = this.#busy.get(conversationId) ?? null;
    if (busy !== null && this.#now() - busy.since > BUSY_MAX_MS) {
      this.#busy.delete(conversationId);
      busy = null;
    }
    let task: WorkbenchLiveState["task"] = null;
    try { task = this.#registry?.workbenchPrivate().currentTask(connectionId, conversationId) ?? null; } catch { task = null; }
    // The answer a private task has streamed so far (transient, held by the account worker); a reload shows it and the stream goes on.
    const stream = this.#privateTasks?.previewOf(conversationId) ?? null;
    return { busy, task, stream };
  }

  #conversationTitle(conversationId: string): string {
    const agentId = parseWorkbenchAgentId(conversationId);
    if (agentId === null || this.#registry === undefined) return "";
    return this.#registry.getAgent(agentId)?.displayName ?? "";
  }

  #sse(
    connectionId: string,
    conversationId: string,
    signal: AbortSignal,
  ): Response {
    const encoder = new TextEncoder();
    const encodeEvent = (event: WorkbenchPushEvent) =>
      encoder.encode(`event: workbench\ndata: ${JSON.stringify(event)}\n\n`);
    const snapshot = encodeEvent({
      type: "snapshot",
      conversationId,
      messages: this.#messages(connectionId, conversationId),
      ...this.#live(connectionId, conversationId),
    });
    const connected = encoder.encode(": connected\n\n");
    // Preserve complete startup history, but match the gateway's 16 MiB cap.
    const startupBytes = snapshot.byteLength + connected.byteLength;
    const maxQueueBytes = 16 * 1024 * 1024;
    if (startupBytes > maxQueueBytes) {
      return jsonResponse(413, {
        code: "snapshot_too_large",
        message: "Workbench history exceeds the 16 MiB stream limit.",
      });
    }
    const queueBudget = Math.max(256 * 1024, startupBytes);
    let unsubscribe: (() => void) | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let closed = false;
    let close = () => {};
    const abort = () => close();
    const cleanup = () => {
      closed = true;
      unsubscribe?.();
      unsubscribe = null;
      if (heartbeat !== null) clearInterval(heartbeat);
      heartbeat = null;
      signal.removeEventListener("abort", abort);
    };
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        close = () => {
          if (closed) return;
          cleanup();
          try { controller.close(); } catch { /* Already cancelled by the client. */ }
        };
        const allowed = () => {
          if (closed) return false;
          try {
            this.#active(connectionId);
            this.#requireConversation(connectionId, conversationId);
            return true;
          } catch {
            close();
            return false;
          }
        };
        const enqueue = (frame: Uint8Array) => {
          if (!allowed()) return;
          // A stalled leaf must stop retaining cumulative updates. Drain the
          // admitted frames, then let the client's history/reconnect path recover.
          if (frame.byteLength > (controller.desiredSize ?? 0)) {
            close();
            return;
          }
          try { controller.enqueue(frame); } catch { close(); }
        };
        const send = (event: WorkbenchPushEvent) => {
          enqueue(encodeEvent(event));
        };
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) close();
        if (!allowed()) return;
        unsubscribe = this.hub.subscribe(conversationId, send);
        enqueue(snapshot);
        if (closed) return;
        heartbeat = setInterval(() => enqueue(encoder.encode(": ping\n\n")), 5_000);
        heartbeat.unref?.();
        enqueue(connected);
      },
      cancel: cleanup,
    }, {
      highWaterMark: queueBudget,
      size: (chunk) => chunk!.byteLength,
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

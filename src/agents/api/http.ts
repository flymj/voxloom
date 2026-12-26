import { offerRealtime, REALTIME_PROTOCOLS, realtimeUrl } from "./realtime-relay.ts";
import { dutyAction, type AgentDuties } from "../../accounts/personal-tools/digital-twin/agent-duties.ts";
import { twinDecisionInput } from "../../accounts/personal-tools/digital-twin/http.ts";
import type { TwinDraftStatus } from "../../accounts/personal-tools/digital-twin/model.ts";
import type { ComputerHub } from "../../personal/computers/hub.ts";
import type { VivariumMarketplace } from "../../skills/vivarium-marketplace.ts";
import { createHash } from "node:crypto";
import { normalizeRoutineSchedule, routineScheduleDefinitionSchema } from "../../automation/schedule.ts";
import { personalScheduleMessageSchema } from "../../accounts/personal-tools/http-contract.ts";
import { fallbackAgentThreadId } from "../../accounts/personal-tools/api-conversation.ts";
import { PersonalScheduleError, SCHEDULE_LIMIT, SCHEDULE_MIN_INTERVAL_SECONDS } from "../../accounts/personal-tools/schedule-store.ts";
import { PersonalWatchError, toWatchView, type WatchRecord, type WatchStatus } from "../../accounts/personal-tools/watch-store.ts";
import { schedulePayload, scheduleTitle } from "../../control/schedule-tools.ts";
import { QcaOutboundError } from "../../accounts/personal-tools/qca-outbound.ts";
import { agentCallInvocationSchema, AgentCallError } from "../../accounts/personal-tools/agent-call-protocol.ts";
import type { PersonalToolsService } from "../../accounts/personal-tools/service.ts";
import { PersonalControlError } from "../../accounts/personal-tools/control-validation.ts";
import { acceptedOrThrow, createAnswerCollector, deliveryStatus, type DeliveryAdapter } from "../../accounts/personal-tools/delivery-port.ts";
import { createAgentApiDeliveryAdapter } from "./delivery-adapter.ts";
import type { LoggedEvent } from "../../accounts/personal-tools/run-events/model.ts";
import { BUILD_INFO } from "../../build-info.ts";
import { changeToolViews } from "../../control/discovery.ts";
import { ownerFieldsProblem } from "../../control/owner-fields.ts";
import { McpToolError, MCP_MAX_REQUEST_BYTES, optionalInteger, parseAgentRef, requireRevision, requireString, taskPayload, type McpPrincipal } from "../../control/catalog.ts";
import { cancelTaskView, decideTaskApproval, isTerminalTask, listAgentPayloads, parseRunImages, parseSubmitFiles, submitTask, type AgentListContext } from "../../control/task-ops.ts";
import { readBoundedBody } from "../../mcp/inbound/http.ts";
import type { ModelCapabilitiesView, ModelContextWindowSource, ModelReasoningInfo } from "../../mcp/inbound/models.ts";
import { RUN_TRANSFER_LIMITS, transferRunIdsSchema, transferRunSchema } from "../../accounts/personal-tools/run-transfer.ts";
import { apiThreadOf, API_CONVERSATION_ID } from "../../accounts/personal-tools/api-conversation.ts";
import { createScheduleDeliveryAdapter } from "../../accounts/personal-tools/schedule-delivery-adapter.ts";
import { describeSchedule, isoWithZone, scheduleDestinationView, type ScheduleDestinationView } from "../../accounts/personal-tools/schedule-store.ts";
import type { SelfApprovalState } from "../../accounts/personal-tools/self-approvals.ts";
import { canonicalStandingView, parseStandingSetArgs } from "../../accounts/personal-tools/standing-approvals.ts";
import type { PersonalTaskView } from "../../accounts/personal-tools/http-contract.ts";
import type { PersonalRequestSource } from "../../accounts/personal-tools/model.ts";
import { BUNDLE_MEDIA_TYPE, BundleError, KNOWLEDGE_MODES, MEMORY_MODES, type KnowledgeMode, type MemoryMode } from "../bundle/format.ts";
import { BundleServiceError, type AgentBundleService } from "../bundle/service.ts";
import { activityAgentCalls, activityItems, type ActivityAgentCall } from "./activity.ts";
import { handleGroupsRoute } from "./groups-http.ts";
import { handleContactsRoute } from "./contacts-http.ts";
import type { ContactService } from "../../contacts/service.ts";
import { handleFriendsRoute } from "./friends-http.ts";
import type { FriendDirectory } from "../../friends/directory.ts";
import type { FriendDesk } from "../../friends/desk.ts";
import type { FriendLink } from "../../friends/link.ts";
import { handleTeamsRoute } from "./teams-http.ts";
import { VISITOR_REFUSAL, VISITOR_ROUTES } from "../../account-server/visitors.ts";
import type { AwayTeams } from "../../teams/away.ts";
import type { TeamRelay } from "../../teams/relay.ts";
import type { TeamService } from "../../teams/service.ts";
import { DingTalkBotError, type DingTalkBotService } from "../../channels/dingtalk-bots/service.ts";
import { handleMemoryRoute, isMemoryRoute } from "./memory-http.ts";
import type { GroupService } from "../../groups/service.ts";
import { ACCOUNT_EVENTS, AccountEventWatcher, isManagementOnly, openAccountEventStream, parseEventCursor, type AccountEventHub } from "./account-events.ts";
import { parseContext, renderRunInput, stripRenderedContext } from "./context.ts";
import {
  AGENT_API_ACTIVITY, AGENT_API_BUNDLE, AGENT_API_CAPABILITIES, AGENT_API_CHANGES, AGENT_API_COMPUTERS, AGENT_API_DINGTALK_ROBOTS, AGENT_API_ERRORS, AGENT_API_LIMITS, AGENT_API_MARKETPLACE, AGENT_API_MODELS, AGENT_API_PATH, AGENT_API_SSE, AGENT_API_VERSION, AgentApiError, type AgentApiErrorCode,
} from "./contract.ts";
import type { HostEnvironmentInfo } from "../../personal/host-tools-probe.ts";
import { McpServerError } from "../../mcp/servers.ts";
import type { A2aInviteMetadata } from "../../accounts/store.ts";
import { A2aPreviewError, type A2aPreviewResult } from "../../accounts/personal-tools/a2a-client.ts";
import { isA2aInboundMode, type A2aInboundMode } from "../../accounts/personal-tools/a2a-inbound-store.ts";

import type { DeclaredModelCapabilities } from "../../config/capability-declaration.ts";
import {
  RUN_UPLOAD_MAX_BYTES,
  RUN_UPLOADS_MAX_PER_RUN,
  RUN_UPLOADS_MAX_TOTAL,
  RunUploadError,
  type RunUploadStore,
} from "../../accounts/personal-tools/upload-store.ts";

export interface AgentApiProviderSummary {
  providerId: string;
  label: string;
  baseUrl: string;
  apiFormat: "openai" | "openai-responses" | "anthropic";
  apiKeyConfigured: boolean;
  models: string[];
  sharedModels: string[];
  modelCapabilities?: DeclaredModelCapabilities;
}

export type AgentApiProviderDiscoverResult =
  | { status: "listed"; models: string[]; contextWindows?: Record<string, number> }
  | { status: "auth_required"; message: string }
  | { status: "unreachable"; message: string };

export interface AgentApiScheduleRow {
  scheduleId: string;
  ownerAccountId: string;
  agentId: string;
  title?: string;
  summary: string;
  enabled: boolean;
  revision: number;
  nextRunAt: string | null;
  destination: ScheduleDestinationView;
  lastDeliveryOutcome: string;
}

export interface AgentApiMcpServerSummary {
  serverId: string;
  label: string;
  transport: "streamable-http" | "stdio";
  authKind: "none" | "bearer" | "headers" | "oauth";
  readOnly: boolean;
  trusted: boolean;
  timeoutMs: number;
  credentialConfigured: boolean;
  hasCredentials: boolean;
  mountedAgents: string[];
  createdAt: string;
  allowPrivate?: boolean;
  host?: string;
  path?: string;
  headerNames?: string[];
  secretHeaderNames?: string[];
  command?: string;
  args?: string[];
  envNames?: string[];
  secretEnvNames?: string[];
  secretFiles?: Array<{ name: string; env: string; configured: boolean }>;
  tools?: {
    allow?: string[] | undefined;
    deny?: string[] | undefined;
    confirm?: string[] | undefined;
    levels?: Record<string, "read" | "write" | "high"> | undefined;
  } | undefined;
  oauth?: { status: string; configured: boolean; expiresAt?: number | undefined; error?: string | undefined } | undefined;
}

export interface AgentApiTwinDraftSummary {
  id: string;
  kind: "task" | "resource_notice";
  taskId: string | null;
  twinId: string | null;
  twinName: string;
  agentId: string;
  groupId: string;
  groupName: string;
  text: string;
  digest: string;
  revision: number;
  status: TwinDraftStatus;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

export interface AgentApiTwinActiveRunSummary {
  taskId: string;
  twinId: string;
  twinName: string;
  agentId: string;
  groupId: string;
  groupName: string;
  replyMode: "approval" | "automatic";
  stage: string;
  startedAt: number | null;
}

export interface AgentApiOptions {
  publicDraft?(ownerAccountId: string, agentId: string, message: string, signal: AbortSignal): Promise<{ text: string }>;
  /** Bearer only: a cookie, even a valid session, is never an Agent API credential. Null means unauthenticated. */
  authenticate(request: Request): McpPrincipal | null;
  /** Visitors of somebody's own voxloom: they reach {@link VISITOR_ROUTES} only. */
  visitor?(userId: string): boolean;
  service: PersonalToolsService;
  /** Agent catalog and publication context for a principal (the same one `list_agents` / `submit_task` use). */
  context(principal: McpPrincipal): AgentListContext;
  dingTalkDuties?: AgentDuties;
  /** Owner-scoped Digital Twin reply drafts (`GET /twin-drafts`, `POST /twin-drafts/:id/decide`). */
  twinDrafts?: {
    list(owner: string): Promise<AgentApiTwinDraftSummary[]>;
    listActive?(owner: string): Promise<AgentApiTwinActiveRunSummary[]>;
    decide(owner: string, id: string, input: { revision: number; digest: string; decision: "approve" | "reject"; text?: string | undefined }): Promise<AgentApiTwinDraftSummary>;
  };
  marketplace?: {
    service: VivariumMarketplace;
    withTarget: (principal: McpPrincipal, agentId: string, authorized: () => boolean) => Parameters<VivariumMarketplace["search"]>[2];
    withLibrary?: (principal: McpPrincipal, authorized: () => boolean) => Parameters<VivariumMarketplace["searchLibrary"]>[2];
  };
  /** Account-level MCP server catalog (`GET /mcp-servers`), never returning raw origins or credentials. */
  mcpServers?: {
    list(principal: McpPrincipal): { allowStdio: boolean; servers: AgentApiMcpServerSummary[] };
  };
  /** The caller's other computers (`capabilities.computers`), and how the sign-ins of a removed one end. Absent: not advertised, and the routes answer `unavailable`. */
  computers?: { of(userId: string): Pick<ComputerHub, "view" | "selection" | "select" | "forget"> | null; revoke(userId: string, tokens: readonly string[]): void };
  /** Platform allowed skill source hosts (`GET /skill-source-hosts`). */
  skillSourceHosts?: {
    list(): string[];
  };
  /** Portable Agent bundles (export, preview, import). Absent: those routes answer `unavailable`. */
  bundles?: AgentBundleService;
  /**
   * The channel-side delivery adapters (outbox, task card, schedule) that can tell whether a run's result reached its channel. When
   * given, a final or waiting run view carries the optional `delivery: { state, resentAfterUnknown }` (revision 4, additive); when
   * absent the field is never present. The Agent API's own view is always one of the adapters asked.
   */
  deliveryAdapters?: () => readonly DeliveryAdapter[];
  /** The caller's model catalog with the default marked (`GET /models`), optionally each model's reasoning profile. Absent: that route answers `unavailable`. */
  models?(principal: McpPrincipal): Array<{ modelId: string; label: string; default: boolean; reasoning?: ModelReasoningInfo; capabilities?: ModelCapabilitiesView; contextWindow?: number; contextWindowSource?: ModelContextWindowSource }> | Promise<Array<{ modelId: string; label: string; default: boolean; reasoning?: ModelReasoningInfo; capabilities?: ModelCapabilitiesView; contextWindow?: number; contextWindowSource?: ModelContextWindowSource }>>;
  /**
   * Whether the executor that runs Agents has read the model configuration that is current now (`GET /models` `executorCurrent`): a model
   * that was just added is listed at once but a run can use it only once this is true. null: the host does not supervise the executor
   * (an external or isolated one), so the field is left out.
   */
  executorCurrent?(): boolean | null;
  /** Operator-only model provider list (`GET /providers`) and server-side discovery (`POST /providers/:providerId/discover`). Never exposes API keys. */
  providers?: {
    list(): { revision: number; defaultModel: { providerId: string; model: string } | null; providers: AgentApiProviderSummary[] };
    discover(providerId: string): Promise<AgentApiProviderDiscoverResult | null>;
    /** Address and key of a provider for a realtime session the engine itself opens; null: no such provider. */
    connection?(providerId: string): { baseUrl: string; apiKey: string } | null;
  };
  /** Configured image generation providers (`GET /imagegen/providers`). Never exposes API keys. */
  imagegenProviders?: {
    list(options: { includeBaseUrl: boolean }): {
      revision: number;
      defaultImagegen: { providerId: string; model: string } | null;
      providers: Array<{
        providerId: string;
        label: string;
        adapter: "openai" | "bailian" | "gemini" | "qwen-image-chat";
        baseUrl?: string;
        apiKeyConfigured: boolean;
        keyProviderId?: string;
        models: string[];
        defaultModel: string;
        defaults: { size: string; quality: "auto" | "fast" | "standard" | "high"; watermark?: boolean };
      }>;
    };
  };
  a2aInvite?(principal: McpPrincipal, agentId: string, revision: number, authorized: () => boolean, ssh?: boolean, options?: { label?: string | null; wakeOnInbound?: boolean; reusable?: boolean; rotate?: boolean }): Promise<{ address: string; key: string; expiresAt: number; tokenId?: string; certPin?: string; label?: string | null; wakeOnInbound?: boolean; engineId?: string; publicKey?: string; relayUrl?: string; relayCertPin?: string; card?: string }>;
  /** Preview an external A2A Agent Card URL and optionally verify an access key without creating any remote task. */
  a2aPreview?(input: { cardUrl: string; token?: string; certPin?: string; allowPrivate?: boolean; peerPublicKey?: string; relayUrl?: string; relayCertPin?: string }): Promise<A2aPreviewResult>;
  /** List, update and revoke A2A sharing invites owned by the caller. */
  a2aInvites?: {
    list(principal: McpPrincipal): A2aInviteMetadata[];
    update?(principal: McpPrincipal, tokenId: string, patch: { label?: string | null; wakeOnInbound?: boolean }): A2aInviteMetadata | null;
    revoke(principal: McpPrincipal, tokenId: string): boolean;
  };
  /** Reported on unauthenticated `GET /meta` in personal `voxloom up` mode (`host` vs `isolated` + detected host CLIs). */
  hostEnvironment?: HostEnvironmentInfo | (() => HostEnvironmentInfo);
  /** This engine's identity and, when it has one, the address of its group-link listener (capability `groupLinks`) and C3 P2P relay. */
  engine?: {
    info: { id: string; publicKey: string; fingerprint: string };
    link?: { origin: string; certPin?: string };
    /** G5: the PUBLIC A2A listener, where engines of other people reach the group link. */
    publicLink?: { origin: string; certPin?: string };
    /** C3: end-to-end encrypted P2P relay address and live connection status. */
    relayLink?: { url: string; certPin?: string } | undefined;
    relayStatus?: () => { configured: boolean; connected: boolean; url?: string };
  };
  /**
   * The account event stream (`GET /events`, `capabilities.accountEvents`). Absent: the route answers
   * `unavailable`. The host calls `hub.nudge()` after any write the Agent list or model list may show; Change events are published to the hub directly.
   */
  events?: AccountEventHub;
  /** Contacts with people on other engines (`capabilities.contacts`, C1). Absent, or without an engine identity: the `/contacts` routes answer `unavailable`. */
  contacts?: ContactService;
  /** Friends by username among the accounts of this server (`capabilities.friends`), and this engine's own way to a server (`friendLink`). */
  friends?: FriendDirectory;
  friendLink?: FriendLink;
  /** Hands what an Agent asks of its owner's friends to the owner's app (`friendAsks`). */
  friendDesk?: FriendDesk;
  /** Teams of accounts on this server (`capabilities.teams`). Absent: the `/teams` routes answer `unavailable`. */
  teams?: TeamService;
  /** Agents of members' own computers (`capabilities.teamRemoteBots`): the way to them, and this server's own ones in teams elsewhere. */
  teamRemote?: { relay: TeamRelay; away: AwayTeams };
  /** The group chat (`capabilities.groups`). Absent: the `/groups` routes answer `unavailable`. */
  groups?: GroupService;
  /** The engine's DingTalk conversation robots (`capabilities.dingTalkRobots`). */
  dingtalkBots?: DingTalkBotService;
  /** Loopback PKCE OAuth manager for personal MCP servers. */
  mcpOAuth?: {
    start(principal: McpPrincipal, serverId: string): Promise<{ serverId: string; authorizationUrl: string; state: string; expiresAt: number }>;
    status(principal: McpPrincipal, serverId: string): { serverId: string; status: string; configured: boolean; expiresAt?: number; error?: string };
  };
  /** Binary upload staging store for `POST /uploads` (`capabilities.runUploads`, up to 25 MiB per file). */
  uploads?: RunUploadStore;
  /** Generic async watch ticker & push wake host (`capabilities.watches`). */
  watches?: {
    checkNow(userId: string, watchId: string): Promise<WatchRecord>;
    wakeByToken(token: string, payload: unknown): Promise<{ ok: true; watchId: string; status: WatchStatus; alreadySettled?: true } | { ok: false; reason: "not_found" }>;
  };
}

/** Requests of the bundle upload routes carry up to 72 MiB; the console's small body cap must not apply to them. */
export const isAgentBundleUpload = (request: Request, pathname: string): boolean =>
  request.method === "POST" && (pathname === `${AGENT_API_PATH}/bundles/preview` || pathname === `${AGENT_API_PATH}/bundles/import` || pathname === `${AGENT_API_PATH}/transfer/agents`);

/** A transferred run carries its whole text; its files are uploaded beforehand (`POST /uploads`). Read up to {@link RUN_REQUEST_MAX_BYTES}. */
export const isRunTransfer = (request: Request, pathname: string): boolean =>
  request.method === "POST" && pathname === `${AGENT_API_PATH}/transfer/runs` && /^Bearer\s+\S/iu.test(request.headers.get("authorization") ?? "");

/**
 * `POST /runs` may carry images (`runImages`): 8 of 8 MiB, 20 MiB in all, as base64 in JSON. That larger cap is for a
 * request that actually carries `images`; every other `POST /runs` body keeps the cap it always had
 * (`MCP_MAX_REQUEST_BYTES`, 4 MiB), and so does every other route.
 */
export const RUN_REQUEST_MAX_BYTES = 32 * 1024 * 1024;
/** Whether a request may be read up to {@link RUN_REQUEST_MAX_BYTES}: `POST /runs`, from a caller that sent credentials (the bytes are buffered before the route authenticates). */
export const isRunImagesCandidate = (request: Request, pathname: string): boolean =>
  request.method === "POST" && pathname === `${AGENT_API_PATH}/runs` && /^Bearer\s+\S/iu.test(request.headers.get("authorization") ?? "");

/** G4: a range of a group blob is up to 8 MiB of raw bytes; it streams to the blob store and must not pass the console's small JSON cap. */
export const isGroupBlobUpload = (request: Request, pathname: string): boolean =>
  request.method === "PUT" && new RegExp(`^${AGENT_API_PATH}/groups/[A-Za-z0-9_-]{1,64}/blobs/[0-9a-f]{64}$`, "u").test(pathname);

/** Binary upload for 1v1 run attachments (`POST /uploads`, up to 25 MiB raw bytes). */
export const isRunFileUpload = (request: Request, pathname: string): boolean =>
  request.method === "POST" && pathname === `${AGENT_API_PATH}/uploads` && /^Bearer\s+\S/iu.test(request.headers.get("authorization") ?? "");

const SECURITY_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;
const json = (body: unknown, status = 200): Response => Response.json(body, { status, headers: SECURITY_HEADERS });
const failure = (error: AgentApiError): Response => json({ code: error.code, message: error.message, ...(error.toolCode === undefined ? {} : { details: { toolCode: error.toolCode } }) }, error.status);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

async function readBoundedBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  if (request.body === null) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new AgentApiError("payload_too_large", `Uploaded file exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`);
      }
      chunks.push(next.value);
    }
    return new Uint8Array(Buffer.concat(chunks, total));
  } finally {
    reader.releaseLock();
  }
}

/** Maps core and MCP-tool failures onto the closed code set; internal messages never reach the wire. */
export function toAgentApiError(error: unknown): AgentApiError {
  if (error instanceof AgentApiError) return error;
  if (error instanceof McpServerError) {
    if (error.code === "not_found") return new AgentApiError("not_found", error.message);
    if (error.code === "invalid_request" || error.code === "unsupported") return new AgentApiError("invalid_request", error.message, error.code);
    if (error.code === "already_exists" || error.code === "limit_reached") return new AgentApiError("revision_conflict", error.message, error.code);
  }
  if (error instanceof BundleError) {
    return new AgentApiError(error.code === "bundle_too_large" ? "payload_too_large" : "invalid_request", `${error.code}: ${error.message}`);
  }
  if (error instanceof RunUploadError) {
    return new AgentApiError(error.code, error.message);
  }
  if (error instanceof BundleServiceError) return new AgentApiError(error.code, error.message, error.toolCode);
  if (error instanceof McpToolError) {
    const codes = new Set<string>(AGENT_API_ERRORS.map(item => item.code));
    if (error.code === "invalid_arguments") return new AgentApiError("invalid_request", error.message);
    if (error.code === "anonymous_execution_required") return new AgentApiError("not_granted", "This Agent is not open to your account.");
    if (error.code === "team_unavailable" || error.code === "team_selection_required") return new AgentApiError("unavailable", "The Agent cannot run this request now.");
    if (error.code === "auth_required") return new AgentApiError("unauthorized", "A personal mcp-scoped access token is required.");
    if (codes.has(error.code)) return new AgentApiError(error.code as AgentApiErrorCode, error.message);
    return new AgentApiError("internal_error", "The operation could not be completed.");
  }
  if (error instanceof PersonalControlError) {
    switch (error.code) {
      case "twin_native_owner_notify_unavailable": return new AgentApiError("invalid_request", error.message, error.code);
      case "twin_native_dws_profiles_unavailable": return new AgentApiError("unavailable", "Could not verify the local DWS organization list. Check dws profile list on this machine, then refresh.", error.code);
      case "twin_dws_not_connected": return new AgentApiError("unavailable", "Connect your managed DingTalk (DWS) account in VoxLoom Console, then retry.", error.code);
      case "twin_configuration_committed_unrefreshed": return new AgentApiError("unavailable", "The configuration was saved. Refresh duties and check the digital twin runtime in Console.", error.code);
      case "twin_group_limit": return new AgentApiError("invalid_request", "The active DWS identity has reached its group limit. Review existing digital twin bindings in Console.", error.code);
      case "twin_dws_search_auth_rejected": case "twin_dws_search_network_unavailable":
        return new AgentApiError("unavailable", new PersonalControlError(error.code).message, error.code);
      case "twin_contract_unavailable": case "twin_dws_not_ready": case "twin_dws_busy": case "twin_dws_authority_invalid": case "twin_dws_command_failed":
        return new AgentApiError("unavailable", `${new PersonalControlError(error.code).message} Check the managed DWS connection in VoxLoom Console and retry.`, error.code);
      case "NOT_FOUND": return new AgentApiError("not_found", "The requested object does not exist for this account.");
      case "conversation_busy": return new AgentApiError("conversation_busy", "A run of this conversation is still in progress; wait for it to finish or cancel it.");
      case "conversation_agent_mismatch": return new AgentApiError("invalid_request", "This conversation belongs to a different Agent; use a new conversation id for another Agent.");
      case "CONFLICT": return new AgentApiError("revision_conflict", "The object changed since the expected revision.");
      case "placement_elsewhere": return new AgentApiError("placement_elsewhere", "This Agent was proposed for another machine; it was not created on this engine. Create it there, or decide again with placement \"here\".");
      case "fields_required": return new AgentApiError("confirmation_required", "This change needs values only you can supply (an API key); finish it in the app's change dialog, not here.");
      case "INVALID_INPUT": return new AgentApiError("invalid_request", "The request was refused as invalid.");
      case "UNAVAILABLE": return new AgentApiError("unavailable", "The service is unavailable right now.");
      default: return new AgentApiError("unavailable", "The Agent cannot run this request now.");
    }
  }
  if (error instanceof Error) {
    if (error.message === "twin_decision_conflict") return new AgentApiError("revision_conflict", "The draft has already changed or expired.", "twin_decision_conflict");
    if (error.message === "twin_draft_text_invalid") return new AgentApiError("invalid_request", "Draft text must be non-empty.", "twin_draft_text_invalid");
  }
  return new AgentApiError("internal_error", "The operation could not be completed.");
}

/** A tool's own refusal on a Change, mapped onto the closed code set; a code outside it says so in the message. */
function changeRefusal(code: string, message: string): AgentApiError {
  const closed = new Set<string>(AGENT_API_ERRORS.map(item => item.code));
  // The tool's own code rides along as `details.toolCode`, so a client matches a field, not a message prefix.
  const toolCode = /^[a-z0-9_]{1,64}$/u.test(code) ? code : "internal_error";
  if (code === "invalid_arguments") return new AgentApiError("invalid_request", message, toolCode);
  if (code === "operator_required") return new AgentApiError("scope_required", message, toolCode);
  if (code === "account_service_unavailable") return new AgentApiError("unavailable", message, toolCode);
  if (closed.has(code)) return new AgentApiError(code as AgentApiErrorCode, message, toolCode);
  return new AgentApiError("invalid_request", `${code.slice(0, 64)}: ${message}`.slice(0, 400), toolCode);
}

/** The shared task payload plus the Agent API's own `conversation` (id or null); `taskPayload` itself is the MCP shape and stays as it is. */
const runView = (view: PersonalTaskView, userId: string): Record<string, unknown> => ({ ...taskPayload(view), conversation: view.request.source === undefined ? null : apiThreadOf(view.request.source, userId) });

function pageLimit(url: URL): number {
  const raw = url.searchParams.get("limit");
  const { default: fallback, max } = AGENT_API_LIMITS.conversationPage;
  if (raw === null) return fallback;
  if (!/^\d{1,6}$/u.test(raw) || Number(raw) < 1 || Number(raw) > max) throw new AgentApiError("invalid_request", `limit must be an integer between 1 and ${max}.`);
  return Number(raw);
}

/** Single-valued query parameters of a route; `kb.<index>` pairs are collected when `withKb`. Anything else, or a repeat, is refused. */
function queryOf(url: URL, allowed: readonly string[], withKb = false): { values: Map<string, string>; kb: Array<[number, string]> } {
  const out = { values: new Map<string, string>(), kb: [] as Array<[number, string]> };
  for (const [key, value] of url.searchParams) {
    if (out.values.has(key) || out.kb.some(([index]) => `kb.${index}` === key)) throw new AgentApiError("invalid_request", `${key.slice(0, 40)} may be given once.`);
    const kb = withKb ? /^kb\.(\d{1,3})$/u.exec(key) : null;
    if (kb !== null) { if (value === "" || value.length > 300) throw new AgentApiError("invalid_request", `${key} must be a knowledge reference.`); out.kb.push([Number(kb[1]), value]); continue; }
    if (!allowed.includes(key)) throw new AgentApiError("invalid_request", `Unknown query parameter ${key.slice(0, 40)}.`);
    out.values.set(key, value);
  }
  return out;
}

function rejectUnknown(body: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(body).some(key => !allowed.includes(key))) throw new AgentApiError("invalid_request", "The request has unknown fields.");
}

const EXCHANGE_TEXT = { calls: 20, request: 1_000, result: 2_000 } as const;

/**
 * Owner-door Agent API (`/api/agent/v1`): a projection of the personal-task core for the account's own apps. Parent
 * process only. Runs are admitted exactly like MCP `submit_task` for an authenticated principal.
 */
export class AgentApiHttp {
  readonly #watcher: AccountEventWatcher | null;
  constructor(private readonly options: AgentApiOptions) {
    this.#watcher = options.events === undefined ? null : new AccountEventWatcher(options.events);
  }

  /** The run view, plus the Changes the run's model proposed and published file artifacts when there are any (additive; `selfApprovals` is unchanged). */
  private run(view: PersonalTaskView, userId: string): Record<string, unknown> {
    // Optional calls: services stubbed without Changes or Artifacts (older embedders, tests) simply report none.
    const changes = this.options.service.changesOfRun?.(userId, view.request.requestId) ?? [];
    const artifacts = (this.options.service.artifactsFor?.(view.request.requestId) ?? [])
      .filter((record) => record.userId === userId && record.state === "available" && record.kind === "file")
      .slice(0, 64)
      .map((record) => ({
        artifactId: record.artifactId,
        revisionId: record.revisionId,
        name: record.name,
        ...(record.description === "" ? {} : { description: record.description }),
        mediaType: record.mediaType,
        sizeBytes: record.sizeBytes,
        sha256: record.sha256,
        kind: record.kind,
        createdAt: record.createdAt,
        ...(record.source === null ? {} : { source: record.source }),
      }));
    const wake = this.wakeOf(view.request.source, userId);
    const peerReplies = this.options.service.peerRepliesOf?.(userId, view.request.requestId) ?? [];
    const partial = view.status === "failed" && view.result === null
      ? this.options.service.partialFinalBodyOf?.(userId, view.request.requestId) ?? null
      : null;
    const failure = view.status === "failed"
      ? this.options.service.failureDetailOf?.(userId, view.request.requestId) ?? null
      : null;
    return {
      ...runView(view, userId),
      ...(partial === null ? {} : { result: { text: partial.text, completedAt: partial.at } }),
      ...(failure === null ? {} : { failure }),
      ...(peerReplies.length === 0 ? {} : { peerReplies: peerReplies.map(reply => ({ callId: reply.callId, agent: { ownerAccountId: reply.targetOwnerAccountId, agentId: reply.targetAgentId, name: reply.name }, remote: reply.remote, text: reply.text, at: reply.at })) }),
      ...(changes.length === 0 ? {} : { changes }),
      ...(artifacts.length === 0 ? {} : { artifacts }),
      ...(wake === null ? {} : { origin: "wake" as const, wake }),
      ...this.delivery(view),
    };
  }

  /** `{kind, title}` when the run is the turn the host started to wake the Agent with finished background work (`capabilities.conversationWake`); null for every other run. */
  private wakeOf(source: PersonalRequestSource, userId: string): { kind: "background" | "watch" | "a2a"; title: string } | null {
    try { return this.options.service.wakeOfRequest?.(userId, source) ?? null; } catch { return null; }
  }

  /** `delivery` of a run that is final or waiting: what the channel can prove (queued, accepted, uncertain, failed, suppressed). */
  private delivery(view: PersonalTaskView): { delivery?: { state: string; resentAfterUnknown: boolean } } {
    if (this.options.deliveryAdapters === undefined || view.outcomeKind === undefined) return {};
    try {
      const scheduleOrigin = view.request.source?.schedule;
      const scheduleAdapter = scheduleOrigin === undefined ? [] : [createScheduleDeliveryAdapter({
        store: this.options.service.schedules(),
        scheduleOriginOf: taskId => taskId === view.request.requestId ? scheduleOrigin : undefined,
      })];
      const found = deliveryStatus(view.request.requestId, [createAgentApiDeliveryAdapter({ view: () => view }), ...scheduleAdapter, ...this.options.deliveryAdapters()]);
      return found === null ? {} : { delivery: found };
    } catch { return {}; }
  }

  /** Replies and approvals reach the core through the delivery port's answer funnel; errors are rethrown unchanged for the usual mapping. */
  private answers(userId: string) {
    const service = this.options.service;
    return createAnswerCollector<PersonalTaskView>({
      reply: (_user, taskId, expectedRevision, text) => service.replyTask(userId, taskId, expectedRevision!, text),
      decide: input => decideTaskApproval(service, userId, input.taskId, input.approvalId, input.expectedRevision, input.decision, { ownerDoor: input.ownerDoor === true }),
    });
  }

  /** Stops the account event watcher's timers (host shutdown). Open streams end with their connections. */
  close(): void { this.#watcher?.stop(); }

  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (url.pathname !== AGENT_API_PATH && !url.pathname.startsWith(`${AGENT_API_PATH}/`)) return null;
    try {
      const rest = url.pathname.slice(AGENT_API_PATH.length).split("/").slice(1).map(part => { try { return decodeURIComponent(part); } catch { return "\u0000"; } });
      if (rest.length === 1 && rest[0] === "meta") {
        if (request.method !== "GET") throw new AgentApiError("method_not_allowed", "GET is required.");
        const caller = this.options.visitor === undefined ? null : this.options.authenticate(request);
        if (caller !== null && this.options.visitor?.(caller.userId) === true) {
          // What is installed on somebody else's computer is not a visitor's business, and neither are the features they cannot use.
          return json({ product: "voxloom", version: BUILD_INFO.version, api: { agent: AGENT_API_VERSION }, capabilities: { accountEvents: AGENT_API_CAPABILITIES.accountEvents, teams: this.options.teams !== undefined, ...(this.options.teamRemote === undefined ? {} : { teamRemoteBots: true }), ...(this.options.friends === undefined ? {} : { friends: true }), visitor: true } });
        }
        const hostEnvironment = typeof this.options.hostEnvironment === "function"
          ? this.options.hostEnvironment()
          : this.options.hostEnvironment;
        return json({ product: "voxloom", version: BUILD_INFO.version, api: { agent: AGENT_API_VERSION },
          capabilities: { ...AGENT_API_CAPABILITIES, ...(this.options.dingtalkBots === undefined ? {} : { [AGENT_API_DINGTALK_ROBOTS.capability]: true }), ...(this.options.dingTalkDuties === undefined ? {} : { dingTalkDuties: true, dingTalkDutyProfiles: true, dingTalkDutyOrganizations: true, dingTalkDutyRecovery: true }), ...(this.options.twinDrafts === undefined ? {} : { twinDrafts: true }), ...(this.options.marketplace === undefined ? {} : { [AGENT_API_MARKETPLACE.capability]: true }), ...(this.options.computers === undefined ? {} : { [AGENT_API_COMPUTERS.capability]: true }), ...(this.options.a2aInvite === undefined ? {} : { a2aSharing: true }), ...(this.options.engine === undefined ? {} : { groupLinks: true, groupInvitations: true, groupTakeover: true, p2pRelay: true }), ...(this.options.contacts?.available() === true ? { contacts: true, contactChat: true, contactGrants: true, contactGroups: true, contactRequests: true } : {}), ...(this.options.teams === undefined ? {} : { teams: true }), ...(this.options.teamRemote === undefined ? {} : { teamRemoteBots: true }), ...(this.options.friends === undefined ? {} : { friends: true }), ...(this.options.friendLink === undefined ? {} : { friendLink: true }), ...(this.options.friendDesk === undefined ? {} : { friendAsks: true }) },
          ...(this.options.engine === undefined ? {} : { engine: { ...this.options.engine.info, ...(this.options.engine.link === undefined ? {} : { link: this.options.engine.link }),
            ...(this.options.engine.link === undefined && this.options.engine.publicLink === undefined && this.options.engine.relayLink === undefined ? {} : { links: [
              ...(this.options.engine.link === undefined ? [] : [{ kind: "ssh", ...this.options.engine.link }]),
              ...(this.options.engine.publicLink === undefined ? [] : [{ kind: "public", ...this.options.engine.publicLink }]),
              ...(this.options.engine.relayLink === undefined ? [] : [{ kind: "relay", origin: this.options.engine.relayLink.url, ...(this.options.engine.relayLink.certPin === undefined ? {} : { certPin: this.options.engine.relayLink.certPin }) }]),
            ] }),
            ...(this.options.engine.relayStatus === undefined ? {} : { relay: this.options.engine.relayStatus() }),
          } }),
          ...(hostEnvironment === undefined ? {} : { hostEnvironment }) });
      }
      // Token-scoped push wake endpoint (`POST /watches/wake/:token`): authenticated by the 256-bit random token in the path.
      if (rest.length === 3 && rest[0] === "watches" && rest[1] === "wake") {
        if (request.method !== "POST") throw new AgentApiError("method_not_allowed", "POST is required.");
        queryOf(url, []);
        const token = rest[2] ?? "";
        if (token.length < 16 || token.length > 256 || !/^[A-Za-z0-9_-]+$/u.test(token)) {
          throw new AgentApiError("not_found", "Watch not found.");
        }
        if (this.options.watches === undefined) throw new AgentApiError("unavailable", "Watch wake is unavailable.");
        let payload: unknown = {};
        const declared = Number(request.headers.get("content-length") ?? "0");
        if (Number.isFinite(declared) && declared > 32 * 1024) {
          throw new AgentApiError("payload_too_large", "Wake payload exceeds 32 KiB.");
        }
        const rawBytes = await readBoundedBytes(request, 32 * 1024);
        if (rawBytes.byteLength > 0) {
          const text = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes).trim();
          if (text !== "") {
            try { payload = JSON.parse(text); } catch { payload = { text }; }
          }
        }
        const woken = await this.options.watches.wakeByToken(token, payload);
        if (!woken.ok) throw new AgentApiError("not_found", "Watch not found.");
        return json(woken);
      }
      const principal = this.options.authenticate(request);
      if (principal === null) throw new AgentApiError("unauthorized", "A personal mcp-scoped access token is required.");
      const [head, id, action, approvalId] = rest;
      if (this.options.visitor?.(principal.userId) === true) {
        // The app asks for the Agents first; a visitor has none.
        if (rest.length === 1 && head === "agents" && request.method === "GET") return json({ agents: [] });
        if (!VISITOR_ROUTES.has(head ?? "")) throw new AgentApiError("scope_required", VISITOR_REFUSAL, "visitor");
      }
      const allow = (method: string): void => { if (request.method !== method) throw new AgentApiError("method_not_allowed", `${method} is required.`); };
      if (rest.length === 2 && head === "qca-outbound") {
        allow("POST");
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "Qoder delivery requires a management-preset credential.");
        return await this.qcaOutbound(request, principal, id);
      }
      if (rest.length === 2 && head === "managed-cloud") {
        allow("POST");
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "Managed cloud turns require a management-preset credential.");
        return await this.managedCloud(request, principal, id);
      }
      if (rest.length === 1 && head === "events") {
        allow("GET");
        return await this.accountEvents(request, principal, url);
      }
      if (rest.length === 1 && head === "agents") {
        allow("GET");
        return json({ agents: listAgentPayloads(this.options.context(principal), principal) });
      }
      if (head === "twin-drafts" && rest.length === 1) {
        allow("GET");
        queryOf(url, ["status"]);
        if (principal.preset !== "management" || principal.anonymous || principal.guest) throw new AgentApiError("scope_required", "Digital twin drafts require the owner's management credential.");
        if (!this.options.twinDrafts) throw new AgentApiError("unavailable", "Digital twin drafts are not enabled on this VoxLoom engine.");
        const statusFilter = url.searchParams.get("status");
        const owned = this.options.context(principal).ownedAgents?.() ?? [];
        const nameByAgent = new Map(owned.map(a => [a.agentId, a.displayName]));
        const raw = await this.options.twinDrafts.list(principal.userId);
        const rawActive = this.options.twinDrafts.listActive ? await this.options.twinDrafts.listActive(principal.userId) : [];
        const filtered = statusFilter ? raw.filter(d => d.status === statusFilter) : raw;
        return json({
          drafts: filtered.map(d => ({ ...d, agentName: nameByAgent.get(d.agentId) ?? d.twinName })),
          active: rawActive.map(a => ({ ...a, agentName: nameByAgent.get(a.agentId) ?? a.twinName })),
        });
      }
      if (head === "twin-drafts" && rest.length === 3 && action === "decide") {
        allow("POST");
        queryOf(url, []);
        if (principal.preset !== "management" || principal.anonymous || principal.guest) throw new AgentApiError("scope_required", "Deciding digital twin drafts requires the owner's management credential.");
        if (!this.options.twinDrafts) throw new AgentApiError("unavailable", "Digital twin drafts are not enabled on this VoxLoom engine.");
        if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(id)) throw new AgentApiError("not_found", "Draft not found.");
        const parsed = twinDecisionInput.safeParse(await this.body(request, ["revision", "digest", "decision", "text"]));
        if (!parsed.success) throw new AgentApiError("invalid_request", "Invalid twin draft decision.");
        const decided = await this.options.twinDrafts.decide(principal.userId, id, parsed.data);
        const owned = this.options.context(principal).ownedAgents?.() ?? [];
        const agentName = owned.find(a => a.agentId === decided.agentId)?.displayName ?? decided.twinName;
        return json({ draft: { ...decided, agentName } });
      }
      if (isMemoryRoute(rest)) {
        const ctx = this.options.context(principal);
        return await handleMemoryRoute({
          request, rest, accountId: principal.userId, management: principal.preset === "management",
          owns: agentId => ctx.ownedAgents?.().some(agent => agent.agentId === agentId) === true,
          memory: this.options.service.personalMemoryService(), body: allowed => this.body(request, allowed),
        });
      }
      if (head === "agents" && rest.length === 4 && approvalId === "public-draft") {
        allow("POST");
        queryOf(url, []);
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "Public drafts require a management credential.");
        if (id !== principal.userId || !action || action.length > 128 || action.includes("\u0000")) throw new AgentApiError("not_found", "Agent not found.", "public_draft_agent_missing");
        if (!this.options.publicDraft) throw new AgentApiError("not_found", "Public drafting is not supported.");
        const body = await this.body(request, ["message"], 160 * 1024);
        const message = requireString(body.message, "message", 1, 32_768);
        const authorize = () => {
          const current = this.options.authenticate(request);
          if (current?.userId !== id || current.preset !== "management") throw new AgentApiError("unauthorized", "Sign in again to draft.");
        };
        authorize();
        const draft = await this.options.publicDraft(id, action, message, request.signal);
        authorize();
        return json(draft);
      }
      if (head === "dingtalk-robots" && (rest.length === 1 || (id === "chats" && action !== undefined && (rest.length === 3 || (rest.length === 4 && approvalId === "clear"))))) {
        queryOf(url, []);
        if (principal.preset !== "management" || principal.anonymous || principal.guest) throw new AgentApiError("scope_required", "DingTalk robots require the owner's management credential.");
        const bots = this.options.dingtalkBots;
        if (bots === undefined) throw new AgentApiError("unavailable", "This VoxLoom does not run DingTalk robots.");
        allow(rest.length === 4 ? "POST" : "GET");
        try {
          if (rest.length === 1) return json({ robots: bots.view(principal.userId) });
          if (rest.length === 4) await bots.clear(principal.userId, action!);
          return json(bots.detail(principal.userId, action!));
        } catch (error) {
          if (error instanceof DingTalkBotError) throw new AgentApiError("not_found", "This DingTalk chat was not found.");
          throw error;
        }
      }
      if (head === "agents" && rest.length === 4 && approvalId === "dingtalk-duties") {
        allow("POST");
        queryOf(url, []);
        if (principal.preset !== "management" || principal.anonymous || principal.guest) throw new AgentApiError("scope_required", "DingTalk group duties require the owner's management credential.");
        if (id !== principal.userId || !action) throw new AgentApiError("not_found", "Agent not found.");
        if (!this.options.dingTalkDuties) throw new AgentApiError("unavailable", "Enable personal DWS digital twins on this VoxLoom engine.");
        const ownedAgentName = () => {
          const current = this.options.authenticate(request);
          if (current?.userId !== id || current.preset !== "management" || current.anonymous || current.guest) throw new AgentApiError("unauthorized", "Sign in again to manage DingTalk group duties.");
          const agent = this.options.context(current).ownedAgents?.().find(row => row.agentId === action && row.kind === "local");
          if (!agent) throw new AgentApiError("not_found", "This account does not own that local Agent.");
          return agent.displayName;
        };
        const input = dutyAction.safeParse(await this.body(request, ["kind", "profileId", "twinId", "groupId", "query", "candidateId", "expectedRevision", "enabled", "patch", "refresh", "targetId", "sessionId"]));
        if (!input.success) throw new AgentApiError("invalid_request", "Check the selected group, settings and revision.");
        ownedAgentName();
        const result = await this.options.dingTalkDuties(id, action, input.data, ownedAgentName);
        ownedAgentName();
        return Response.json(result, {headers:{"cache-control":"no-store"}});
      }
      if (head === "agents" && rest.length === 4 && approvalId === "a2a-invite") {
        allow("POST");
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
        if (id !== principal.userId || action === undefined || action.length > 128 || action === "" || action.includes("\u0000")) {
          throw new AgentApiError("not_found", "Agent not found.");
        }
        if (this.options.a2aInvite === undefined) throw new AgentApiError("unavailable", "This VoxLoom does not have a personal A2A listener.");
        const body = await this.body(request, ["expectedRevision", "ssh", "label", "wakeOnInbound", "reusable", "rotate"]);
        if (body.ssh !== undefined && typeof body.ssh !== "boolean") throw new AgentApiError("invalid_request", "ssh must be a boolean.");
        if (body.label !== undefined && body.label !== null && (typeof body.label !== "string" || body.label.trim().length > 64 || /[\u0000-\u001f\u007f-\u009f]/u.test(body.label))) {
          throw new AgentApiError("invalid_request", "label must be a single line of at most 64 characters.");
        }
        if (body.wakeOnInbound !== undefined && typeof body.wakeOnInbound !== "boolean") {
          throw new AgentApiError("invalid_request", "wakeOnInbound must be a boolean.");
        }
        if (body.reusable !== undefined && typeof body.reusable !== "boolean") {
          throw new AgentApiError("invalid_request", "reusable must be a boolean.");
        }
        if (body.rotate !== undefined && typeof body.rotate !== "boolean") {
          throw new AgentApiError("invalid_request", "rotate must be a boolean.");
        }
        const authorized = () => {
          const current = this.options.authenticate(request);
          return current?.userId === principal.userId && current.preset === "management";
        };
        if (!authorized()) throw new AgentApiError("unauthorized", "Sign in again before publishing an Agent.");
        const inviteOptions = {
          ...(body.label !== undefined ? { label: body.label as string | null } : {}),
          ...(body.wakeOnInbound !== undefined ? { wakeOnInbound: body.wakeOnInbound as boolean } : {}),
          ...(body.reusable !== undefined ? { reusable: body.reusable as boolean } : {}),
          ...(body.rotate !== undefined ? { rotate: body.rotate as boolean } : {}),
        };
        return json(await this.options.a2aInvite(principal, action, requireRevision(body.expectedRevision, "expectedRevision"), authorized, body.ssh === true, Object.keys(inviteOptions).length > 0 ? inviteOptions : undefined), 201);
      }
      if (head === "agents" && (rest.length === 4 || rest.length === 5) && approvalId === "a2a-inbox") {
        allow("GET");
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
        if (id !== principal.userId || action === undefined || action === "" || action.length > 128 || action.includes("\u0000")) {
          throw new AgentApiError("not_found", "Agent not found.");
        }
        const agent = this.options.context(principal).agents.get(principal.userId, { ownerAccountId: id, agentId: action });
        if (agent === null) throw new AgentApiError("not_found", "Agent not found.");
        if (rest.length === 4) {
          queryOf(url, ["limit", "after", "caller"]);
          const rawLimit = url.searchParams.get("limit");
          let limit: number | undefined;
          if (rawLimit !== null && rawLimit !== "") {
            const parsed = Number(rawLimit);
            if (!Number.isInteger(parsed) || parsed < 1 || parsed > 50) throw new AgentApiError("invalid_request", "limit must be an integer between 1 and 50.");
            limit = parsed;
          }
          const after = url.searchParams.get("after") ?? undefined;
          const caller = url.searchParams.get("caller") ?? undefined;
          if (caller !== undefined && caller.length > 64) throw new AgentApiError("invalid_request", "caller must be at most 64 characters.");
          return json(this.options.service.a2aInboxList(principal.userId, { ownerAccountId: id, agentId: action }, {
            ...(limit === undefined ? {} : { limit }),
            ...(after === undefined || after === "" ? {} : { after }),
            ...(caller === undefined || caller === "" ? {} : { caller }),
          }));
        }
        queryOf(url, []);
        const taskId = rest[4] ?? "";
        if (taskId === "" || taskId.length > 128 || !/^[A-Za-z0-9._:-]+$/u.test(taskId)) {
          throw new AgentApiError("not_found", "Inbound A2A exchange not found.");
        }
        const exchange = this.options.service.a2aInboxGet(principal.userId, { ownerAccountId: id, agentId: action }, taskId);
        if (exchange === null) throw new AgentApiError("not_found", "Inbound A2A exchange not found.");
        return json({ exchange });
      }
      if (head === "agents" && (rest.length === 4 || rest.length === 5) && approvalId === "a2a-grants") {
        allow(rest.length === 4 ? "GET" : "PUT");
        queryOf(url, []);
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
        if (id !== principal.userId || action === undefined || action === "" || action.length > 128 || action.includes("\u0000")) {
          throw new AgentApiError("not_found", "Agent not found.");
        }
        if (rest.length === 4) return json({ grants: this.options.service.a2aToolGrants(principal.userId, action) });
        const body = await this.body(request, ["full", "servers"]);
        try { return json({ grants: await this.options.service.setA2aToolGrant(principal.userId, action, rest[4] ?? "", body) }); }
        catch (error) {
          // The owner is choosing tools: which server or tool was refused is theirs to read.
          if (error instanceof PersonalControlError && error.code === "INVALID_INPUT") throw new AgentApiError("invalid_request", error.message);
          if (error instanceof PersonalControlError && error.code === "UNAVAILABLE") throw new AgentApiError("unavailable", error.message);
          throw error;
        }
      }
      if (head === "agents" && rest.length === 4 && approvalId === "skills") {
        allow("GET");
        queryOf(url, []);
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
        if (id !== principal.userId || action === undefined || action === "" || action.length > 128 || action.includes("\u0000")) {
          throw new AgentApiError("not_found", "Agent not found.");
        }
        const listed = await this.options.service.agentSkills(principal, action);
        if (listed.kind === "refused") throw changeRefusal(listed.code, listed.message);
        return json(listed.detail);
      }
      if (head === "agents" && rest.length === 4 && approvalId === "exchanges") {
        allow("GET");
        queryOf(url, []);
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
        const ctx = this.options.context(principal);
        if (id !== principal.userId || action === undefined || !ctx.ownedAgents?.().some(agent => agent.agentId === action)) {
          throw new AgentApiError("not_found", "Agent not found.");
        }
        const calls = this.options.service.chatAgentExchanges(principal.userId, action);
        const names = new Map<string, string>(ctx.agents.list(principal.userId).map(agent => [`${agent.ownerAccountId}/${agent.agentId}`, agent.name]));
        // The page reads this list every few seconds: only the newest incoming calls carry text, and only its beginning.
        let texts = EXCHANGE_TEXT.calls;
        const cut = (text: string | null, max: number) => text === null || text === "" ? null : Array.from(text).length <= max ? text : `${Array.from(text).slice(0, max).join("")}…`;
        return json({ exchanges: calls.map(({ peerOwner, peerId, request, result, question, childRunId, ...call }) => {
          const peerRef = `${peerOwner}/${peerId}`;
          const view = { ...call, peerRef, peerName: names.get(peerRef)?.slice(0, 128) ?? null };
          if (call.direction === "outgoing" || texts-- <= 0) return view;
          return { ...view, request: cut(request, EXCHANGE_TEXT.request), result: cut(result, EXCHANGE_TEXT.result), question: cut(question, EXCHANGE_TEXT.request), childRunId };
        }) });
      }
      if (head === "uploads" && rest.length === 1) {
        allow("POST");
        queryOf(url, []);
        return await this.uploadFile(request, principal);
      }
      if (head === "runs") {
        if (rest.length === 1) { allow("POST"); return await this.create(request, principal); }
        if (id === undefined || id === "" || id.length > 128 || id.includes("\u0000")) throw new AgentApiError("not_found", "Run not found.");
        if (rest.length === 2) { allow("GET"); return json({ run: this.run(await this.options.service.task(principal.userId, id), principal.userId) }); }
        if (rest.length === 3 && action === "events") { allow("GET"); return await this.events(request, principal, id, url); }
        if (rest.length === 3 && action === "activity") { allow("GET"); return await this.activity(principal, id, url); }
        if (rest.length === 5 && action === "artifacts" && rest[4] === "content" && approvalId !== undefined && approvalId !== "" && approvalId.length <= 128) {
          allow("GET");
          queryOf(url, []);
          await this.options.service.task(principal.userId, id);
          const store = this.options.service.artifactStore?.() ?? null;
          if (store === null) throw new AgentApiError("not_found", "Artifact not found.");
          let loaded: { record: { userId: string; mediaType: string; state: string }; bytes: Uint8Array };
          try {
            loaded = store.readBytes(id, approvalId);
          } catch {
            throw new AgentApiError("not_found", "Artifact not found.");
          }
          if (loaded.record.userId !== principal.userId || loaded.record.state !== "available") {
            throw new AgentApiError("not_found", "Artifact not found.");
          }
          return new Response(loaded.bytes as unknown as ArrayBuffer, {
            status: 200,
            headers: {
              ...SECURITY_HEADERS,
              "content-type": loaded.record.mediaType,
              "content-length": String(loaded.bytes.byteLength),
            },
          });
        }
        if (rest.length === 3 && action === "steer") {
          allow("POST");
          const body = await this.body(request, ["inputId", "message", "continueDelivery"]);
          const inputId = requireString(body.inputId, "inputId", 1, 128);
          const message = requireString(body.message, "message", 1, AGENT_API_LIMITS.input.maxChars);
          if (body.continueDelivery !== undefined && typeof body.continueDelivery !== "boolean") throw new AgentApiError("invalid_request", "continueDelivery must be a boolean.");
          const receipt = await this.options.service.steerApiTask(principal.userId, id, inputId, message, {
            continueDelivery: body.continueDelivery === true, management: principal.preset === "management",
          });
          return typeof receipt === "string" ? json({ status: receipt })
            : json({ status: "continued", previous: this.run(receipt.previous, principal.userId), run: this.run(receipt.run, principal.userId) });
        }
        if (rest.length === 3 && action === "reply") {
          allow("POST");
          const body = await this.body(request, ["expectedRevision", "message"]);
          const expectedRevision = requireRevision(body.expectedRevision, "expectedRevision");
          const message = requireString(body.message, "message", 1, AGENT_API_LIMITS.reply.maxChars);
          const view = acceptedOrThrow(await this.answers(principal.userId).collect({ kind: "reply", userId: principal.userId, taskId: id, expectedRevision, text: message, source: "agent_api" }));
          return json({ run: this.run(view, principal.userId) });
        }
        if (rest.length === 3 && action === "cancel") {
          allow("POST");
          return json({ run: this.run(await cancelTaskView(this.options.service, principal.userId, id), principal.userId) });
        }
        if (rest.length === 4 && action === "approvals" && approvalId !== undefined && approvalId !== "" && approvalId.length <= 200) {
          allow("POST");
          const body = await this.body(request, ["expectedRevision", "decision"]);
          // Never default an approval: an omitted decision is not consent.
          if (body.decision !== "approve" && body.decision !== "reject") throw new AgentApiError("invalid_request", "decision must be approve or reject.");
          // A management-preset key is the person's own app: it may decide the Agent's own configuration proposals and held MCP calls.
          // A usage key still gets confirmation_required for those, and remote MCP `approve_task` never reaches this call.
          const view = acceptedOrThrow(await this.answers(principal.userId).collect({ kind: "decision", userId: principal.userId, taskId: id, approvalId,
            expectedRevision: requireRevision(body.expectedRevision, "expectedRevision"), decision: body.decision, ownerDoor: principal.preset === "management", source: "agent_api" }));
          return json({ run: this.run(view, principal.userId) });
        }
      }
      if (head === "groups" || head === "person-links" || head === "group-links" || head === "presence" || head === "group-invitations" || (head === "agents" && rest.length >= 6 && rest[3] === "groups")) {
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "Group chat requires a management-preset credential.");
        if (this.options.groups === undefined) throw new AgentApiError("unavailable", "This VoxLoom does not offer group chat.");
        return await handleGroupsRoute({ request, url, rest, accountId: principal.userId, service: this.options.groups, body: allowed => this.body(request, allowed) });
      }
      if (head === "contacts") {
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "Contacts require a management-preset credential.");
        if (this.options.contacts === undefined) throw new AgentApiError("unavailable", "This VoxLoom does not offer contacts.");
        return await handleContactsRoute({ request, url, rest, accountId: principal.userId, service: this.options.contacts, body: allowed => this.body(request, allowed) });
      }
      if (head === "friends") {
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "Friends require a management-preset credential.");
        return await handleFriendsRoute({ request, url, rest, accountId: principal.userId, directory: this.options.friends, link: this.options.friendLink, desk: this.options.friendDesk, body: allowed => this.body(request, allowed) });
      }
      if (head === "teams") {
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "Teams require a management-preset credential.");
        if (this.options.teams === undefined) throw new AgentApiError("unavailable", "This VoxLoom does not offer teams.");
        return await handleTeamsRoute({ request, url, rest, accountId: principal.userId, service: this.options.teams, ...this.options.teamRemote, body: (allowed, maxBytes) => this.body(request, allowed, maxBytes) });
      }
      if (head === "changes") return await this.changes(request, principal, url, rest);
      if (head === "standing-approvals") return await this.standingApprovals(request, principal, url, rest);
      if (head === "marketplace" && id === "skills" && rest.length === 2) {
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
        const marketplace = this.options.marketplace;
        if (marketplace === undefined) throw new AgentApiError("unavailable", "This VoxLoom has no configured skill marketplace.");
        const isAuthorized = () => {
          const current = this.options.authenticate(request);
          return current?.userId === principal.userId && current.preset === "management";
        };
        const target = (value: unknown) => {
          const ref = parseAgentRef(value);
          if (ref?.ownerAccountId !== principal.userId) throw new AgentApiError("not_found", "Agent not found.");
          return marketplace.withTarget(principal, ref.agentId, isAuthorized);
        };
        if (request.method === "GET") {
          const { values } = queryOf(url, AGENT_API_MARKETPLACE.query);
          const query = values.get("query") ?? "";
          const refresh = values.get("refresh");
          if (query.length > AGENT_API_MARKETPLACE.maxQueryChars || (refresh !== undefined && refresh !== "true")) throw new AgentApiError("invalid_request", "Invalid marketplace query or refresh selector.");
          const refParam = values.get("ref");
          if (refParam === "library") {
            if (marketplace.withLibrary === undefined) throw new AgentApiError("unavailable", "Marketplace library installation is unavailable.");
            return json(await marketplace.service.searchLibrary(query, refresh === "true", marketplace.withLibrary(principal, isAuthorized)));
          }
          return json(await marketplace.service.search(query, refresh === "true", target(refParam)));
        }
        allow("POST");
        queryOf(url, []);
        const body = await this.body(request, AGENT_API_MARKETPLACE.installBodyKeys);
        const packageId = requireString(body.packageId, "packageId", 1, 128);
        const revision = requireString(body.revision, "revision", 40, 64);
        if (!/^[a-z0-9][a-z0-9-]*$/u.test(packageId) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(revision) ||
            (body.enable !== undefined && typeof body.enable !== "boolean")) throw new AgentApiError("invalid_request", "Invalid marketplace package, revision, or enable flag.");
        const ref = requireString(body.ref, "ref", 3, 257);
        if (ref === "library") {
          if (marketplace.withLibrary === undefined) throw new AgentApiError("unavailable", "Marketplace library installation is unavailable.");
          return json(await marketplace.service.installLibrary({ packageId, revision }, marketplace.withLibrary(principal, isAuthorized)));
        }
        return json(await marketplace.service.install({ ref, packageId, revision, enable: body.enable === true }, target(ref)));
      }
      if (head === "skills" && rest.length === 1) {
        allow("GET");
        // The owner's skill library, for attaching skills to an Agent through a Change: management preset only; never a path.
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
        const listed = await this.options.service.librarySkills(principal);
        if (listed.kind === "refused") throw changeRefusal(listed.code, listed.message);
        return json({ skills: listed.skills });
      }
      if (head === "skills" && rest.length === 2) {
        allow("GET");
        queryOf(url, []);
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
        if (id === undefined || id === "" || id.length > 128 || id.includes("\u0000")) throw new AgentApiError("not_found", "Skill not found.");
        const inspected = await this.options.service.inspectLibrarySkill(principal, id);
        if (inspected.kind === "refused") throw changeRefusal(inspected.code, inspected.message);
        return json({ skill: inspected.skill });
      }
      if (head === "skill-source-hosts" && rest.length === 1) {
        allow("GET");
        queryOf(url, []);
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
        if (this.options.skillSourceHosts === undefined) throw new AgentApiError("unavailable", "Skill source host settings are unavailable.");
        return json({ hosts: this.options.skillSourceHosts.list(), canManage: principal.operator === true });
      }
      if (head === "mcp-servers") {
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
        if (rest.length === 1) {
          allow("GET");
          queryOf(url, []);
          if (this.options.mcpServers === undefined) throw new AgentApiError("unavailable", "MCP server management is unavailable.");
          return json(this.options.mcpServers.list(principal));
        }
        if (rest.length === 3 && action === "test") {
          allow("POST");
          queryOf(url, []);
          if (id === undefined || id === "" || id.length > 128 || id.includes("\u0000")) throw new AgentApiError("not_found", "MCP server not found.");
          return json(await this.options.service.testMcpServer(principal.userId, id));
        }
      }
      if (head === "models" && rest.length === 1) {
        allow("GET");
        // What an Agent can be given as `model`: ids, labels and the default only. Management preset, like the other owner-door reads.
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
        if (this.options.models === undefined) throw new AgentApiError("unavailable", "The model catalog is unavailable.");
        const executorCurrent = this.options.executorCurrent?.() ?? null;
        return json({ models: (await this.options.models(principal)).slice(0, AGENT_API_MODELS.max), ...(executorCurrent === null ? {} : { executorCurrent }) });
      }
      if (head === "providers") {
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
        if (principal.operator !== true) throw new AgentApiError("not_granted", "Only an operator account may manage model providers.");
        if (this.options.providers === undefined) throw new AgentApiError("unavailable", "Provider management is unavailable.");
        if (rest.length === 1) {
          allow("GET");
          queryOf(url, []);
          return json(this.options.providers.list());
        }
        if (rest.length === 3 && action === "discover") {
          allow("POST");
          queryOf(url, []);
          if (id === undefined || id === "" || id.length > 128 || id.includes("\u0000")) {
            throw new AgentApiError("not_found", "Provider not found.");
          }
          if (request.body !== null) {
            const contentLength = request.headers.get("content-length");
            const hasContentType = request.headers.get("content-type") !== null;
            if (hasContentType || (contentLength !== null && contentLength !== "0")) {
              await this.body(request, []);
            }
          }
          const result = await this.options.providers.discover(id);
          if (result === null) throw new AgentApiError("not_found", "Provider not found.");
          return json(result);
        }
        if (rest.length === 3 && action === "realtime") {
          allow("GET");
          const query = queryOf(url, ["model", "protocol"]).values;
          const model = query.get("model"), protocol = REALTIME_PROTOCOLS.find((name) => name === query.get("protocol"));
          if (model === undefined || model.trim() === "" || model.length > 200) throw new AgentApiError("invalid_request", "model must be 1-200 characters.");
          if (protocol === undefined) throw new AgentApiError("invalid_request", `protocol must be one of ${REALTIME_PROTOCOLS.join(", ")}.`);
          if (this.options.providers.connection === undefined) throw new AgentApiError("unavailable", "Realtime sessions are unavailable.");
          const provider = this.options.providers.connection(id ?? "");
          if (provider === null) throw new AgentApiError("not_found", "Provider not found.");
          if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") throw new AgentApiError("invalid_request", "This address is for a WebSocket connection.");
          offerRealtime(request, {
            url: realtimeUrl(provider.baseUrl, protocol, model.trim()), apiKey: provider.apiKey,
            allowed: () => { const current = this.options.authenticate(request); return current?.userId === principal.userId && current.preset === "management" && current.operator === true; },
          });
          // Only seen when the listener that received the request cannot upgrade it.
          return new Response(null, { status: 426, headers: { upgrade: "websocket" } });
        }
      }
      if (head === "imagegen" && rest.length === 2 && rest[1] === "providers") {
        allow("GET");
        queryOf(url, []);
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
        if (this.options.imagegenProviders === undefined) throw new AgentApiError("unavailable", "Image generation management is unavailable.");
        const canManage = principal.operator === true;
        const listed = this.options.imagegenProviders.list({ includeBaseUrl: canManage });
        return json({ ...listed, canManage });
      }
      if (head === "watches") {
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
        const store = this.options.service.watches();
        try {
          if (rest.length === 1) {
            allow("GET");
            const params = queryOf(url, ["agentId", "status"]).values;
            const statusParam = params.get("status");
            if (statusParam !== undefined && statusParam !== "active" && statusParam !== "all") {
              throw new AgentApiError("invalid_request", "status must be active or all.");
            }
            const agentId = params.get("agentId");
            const rows = store.list(principal.userId, {
              status: statusParam === "all" ? "all" : "active",
              ...(agentId === undefined || agentId === "" ? {} : { agentId }),
            });
            return json({ watches: rows.map(toWatchView) });
          }
          if (rest.length === 2 && id !== undefined && id !== "" && id.length <= 128 && !id.includes("\u0000")) {
            allow("DELETE");
            queryOf(url, []);
            const cancelled = store.cancel(principal.userId, id);
            this.options.events?.publish(principal.userId, { type: "watch.changed", watchId: cancelled.watchId, status: cancelled.status });
            return json({ watch: toWatchView(cancelled) });
          }
          if (rest.length === 3 && action === "check" && id !== undefined && id !== "" && id.length <= 128 && !id.includes("\u0000")) {
            allow("POST");
            queryOf(url, []);
            const checked = this.options.watches !== undefined
              ? await this.options.watches.checkNow(principal.userId, id)
              : store.requestImmediateCheck(principal.userId, id);
            return json({ watch: toWatchView(checked) });
          }
          throw new AgentApiError("not_found", "Watch route not found.");
        } catch (error) {
          if (error instanceof PersonalWatchError) {
            if (error.code === "not_found") throw new AgentApiError("not_found", "Watch not found.");
            if (error.code === "not_active") throw new AgentApiError("revision_conflict", "Watch is no longer active.");
            throw new AgentApiError("invalid_request", error.message);
          }
          throw error;
        }
      }
      if (head === "schedules" && rest.length <= 2) {
        const method = request.method;
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
        const store = this.options.service.schedules();
        if (method !== "GET" || id !== undefined) {
          try {
            const now = Date.now();
            const timing = (raw: unknown) => {
              const parsed = routineScheduleDefinitionSchema.safeParse(raw);
              if (!parsed.success) throw new AgentApiError("invalid_request", `Invalid schedule.${parsed.error.issues[0]?.path.join(".") || "kind"}.`);
              if (parsed.data.kind === "interval" && parsed.data.everySeconds < SCHEDULE_MIN_INTERVAL_SECONDS) {
                throw new AgentApiError("invalid_request", `schedule.everySeconds must be at least ${SCHEDULE_MIN_INTERVAL_SECONDS}.`);
              }
              try { return normalizeRoutineSchedule(parsed.data, now); }
              catch { throw new AgentApiError("invalid_request", "Check the scheduled time and timezone."); }
            };
            const message = (raw: unknown) => {
              const parsed = personalScheduleMessageSchema.safeParse(raw);
              if (!parsed.success) throw new AgentApiError("invalid_request", "message must be non-empty text within the schedule limit.");
              return parsed.data;
            };
            if (id === undefined) {
              allow("POST");
              queryOf(url, []);
              const body = await this.body(request, ["agent", "message", "schedule", "idempotencyKey"]);
              const ref = body.agent as { ownerAccountId?: unknown; agentId?: unknown } | undefined;
              if (ref?.ownerAccountId !== principal.userId) throw new AgentApiError("not_found", "Agent not found.");
              const agentId = requireString(ref.agentId, "agent.agentId", 1, 128);
              const key = requireString(body.idempotencyKey, "idempotencyKey", 36, 36);
              if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(key)) throw new AgentApiError("invalid_request", "idempotencyKey must be a UUID.");
              const prompt = message(body.message);
              const prefix = `desktop:${key}:`;
              const command = prefix + createHash("sha256").update(JSON.stringify([agentId, prompt, body.schedule])).digest("hex");
              const existing = store.findCreation(principal.userId, prefix);
              if (existing !== null) {
                if (existing.deleted || existing.schedule.createdFromRequestId !== command) throw new AgentApiError("idempotency_conflict", "This creation key has already been used.");
                return json(schedulePayload(existing.schedule, store), 201);
              }
              const schedule = timing(body.schedule);
              const agent = this.options.context(principal).agents.get(principal.userId, { ownerAccountId: principal.userId, agentId });
              if (agent === null) throw new AgentApiError("not_found", "Agent not found.");
              this.options.service.assertScheduleCreate(principal.userId, { ownerAccountId: principal.userId, agentId, revision: agent.revision });
              const created = store.create({ userId: principal.userId, ownerAccountId: principal.userId, agentId, message: prompt, schedule,
                destination: { kind: "agent_thread", conversationId: fallbackAgentThreadId(agentId) }, executionSource: { kind: "personal" }, createdFromRequestId: command, now });
              return json(schedulePayload(created, store), 201);
            }
            if (method !== "GET" && method !== "PATCH" && method !== "DELETE") throw new AgentApiError("method_not_allowed", "GET, PATCH or DELETE is required.");
            const existing = store.get(principal.userId, id);
            if (existing === null) throw new AgentApiError("not_found", "Schedule not found.");
            const params = queryOf(url, method === "DELETE" ? ["agentId", "expectedRevision"] : ["agentId"]).values;
            if (params.has("agentId") && params.get("agentId") !== existing.agentId) throw new AgentApiError("not_found", "Schedule not found.");
            if (method === "GET") return json(schedulePayload(existing, store));
            if (method === "DELETE") {
              this.options.service.assertScheduleGroupOwner(existing, principal.userId);
              const revision = params.get("expectedRevision") ?? "";
              store.remove(principal.userId, id, requireRevision(/^\d+$/u.test(revision) ? Number(revision) : null, "expectedRevision"), now);
              return json(null);
            }
            const body = await this.body(request, ["expectedRevision", "message", "schedule", "enabled"]);
            const current = store.get(principal.userId, id);
            if (current === null) throw new AgentApiError("not_found", "Schedule not found.");
            const rev = requireRevision(body.expectedRevision, "expectedRevision");
            if (body.enabled !== undefined) {
              if (typeof body.enabled !== "boolean" || body.message !== undefined || body.schedule !== undefined) throw new AgentApiError("invalid_request", "enabled must be a standalone boolean change.");
              if (body.enabled) this.options.service.assertScheduleGroupOwner(current, principal.userId);
              return json(schedulePayload(store.setEnabled(principal.userId, id, rev, body.enabled, now), store));
            }
            if (body.message === undefined && body.schedule === undefined) throw new AgentApiError("invalid_request", "message or schedule is required.");
            this.options.service.assertScheduleGroupOwner(current, principal.userId);
            const schedule = body.schedule === undefined ? undefined : timing(body.schedule);
            return json(schedulePayload(store.update(principal.userId, id, rev, { ...(body.message === undefined ? {} : { message: message(body.message) }),
              ...(schedule === undefined ? {} : { schedule }) }, now), store));
          } catch (error) {
            if (error instanceof PersonalScheduleError) {
              if (error.code === "not_found") throw new AgentApiError("not_found", "Schedule not found.");
              if (error.code === "stale") throw new AgentApiError("revision_conflict", "Schedule changed. Reload before editing.");
              if (error.code === "schedule_limit") throw new AgentApiError("invalid_request", `This Agent already has ${SCHEDULE_LIMIT} schedules.`);
              throw new AgentApiError("invalid_request", "The schedule or requested change is invalid.");
            }
            throw error;
          }
        }
        const query = queryOf(url, ["agentId"]).values;
        const agentId = query.get("agentId");
        if (agentId !== undefined && (agentId === "" || agentId.length > 128 || agentId.includes("\u0000"))) {
          throw new AgentApiError("invalid_request", "agentId must be a non-empty identifier.");
        }
        const rows = store.list(principal.userId).filter(row => agentId === undefined || row.agentId === agentId);
        const schedules: AgentApiScheduleRow[] = rows.map(row => ({
          scheduleId: row.scheduleId,
          ownerAccountId: row.ownerAccountId,
          agentId: row.agentId,
          title: scheduleTitle(row.message),
          summary: describeSchedule(row),
          enabled: row.enabled,
          revision: row.revision,
          nextRunAt: row.nextRunAt === null ? null : isoWithZone(row.nextRunAt, row.timezone),
          destination: scheduleDestinationView(row.destination),
          lastDeliveryOutcome: store.listRuns(row.userId, row.scheduleId, 1)[0]?.deliveryOutcome ?? "pending",
        }));
        return json({ schedules });
      }
      if (head === "agents" && rest.length === 4 && approvalId === "bundle") { allow("GET"); return await this.exportBundle(principal, id, action, url); }
      if (head === "a2a" && rest.length === 2 && id === "preview") {
        allow("POST");
        queryOf(url, []);
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
        if (this.options.a2aPreview === undefined) throw new AgentApiError("unavailable", "A2A preview is unavailable.");
        const body = await this.body(request, ["cardUrl", "token", "certPin", "allowPrivate", "peerPublicKey", "relayUrl", "relayCertPin"]);
        const cardUrl = requireString(body.cardUrl, "cardUrl", 1, 2048);
        if (body.token !== undefined && (typeof body.token !== "string" || body.token === "" || body.token.length > 512)) {
          throw new AgentApiError("invalid_request", "token must be a non-empty string.");
        }
        if (body.certPin !== undefined && typeof body.certPin !== "string") {
          throw new AgentApiError("invalid_request", "certPin must be a 64-character SHA-256 hex string.");
        }
        if (body.peerPublicKey !== undefined && typeof body.peerPublicKey !== "string") {
          throw new AgentApiError("invalid_request", "peerPublicKey must be a string.");
        }
        if (body.relayUrl !== undefined && typeof body.relayUrl !== "string") {
          throw new AgentApiError("invalid_request", "relayUrl must be a string.");
        }
        if (body.relayCertPin !== undefined && typeof body.relayCertPin !== "string") {
          throw new AgentApiError("invalid_request", "relayCertPin must be a 64-character SHA-256 hex string.");
        }
        if (body.allowPrivate !== undefined && typeof body.allowPrivate !== "boolean") {
          throw new AgentApiError("invalid_request", "allowPrivate must be a boolean.");
        }
        try {
          return json(await this.options.a2aPreview({
            cardUrl,
            ...(typeof body.token === "string" ? { token: body.token } : {}),
            ...(typeof body.certPin === "string" && body.certPin !== "" ? { certPin: body.certPin } : {}),
            ...(typeof body.peerPublicKey === "string" && body.peerPublicKey !== "" ? { peerPublicKey: body.peerPublicKey } : {}),
            ...(typeof body.relayUrl === "string" && body.relayUrl !== "" ? { relayUrl: body.relayUrl } : {}),
            ...(typeof body.relayCertPin === "string" && body.relayCertPin !== "" ? { relayCertPin: body.relayCertPin } : {}),
            allowPrivate: body.allowPrivate === true,
          }));
        } catch (error) {
          if (error instanceof A2aPreviewError) {
            if (error.code === "unreachable" || error.code === "card_invalid") {
              throw new AgentApiError("unavailable", error.message, error.code);
            }
            throw new AgentApiError("invalid_request", error.message, error.code);
          }
          throw error;
        }
      }
      if (head === "a2a-invites") {
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
        if (this.options.a2aInvites === undefined) throw new AgentApiError("unavailable", "A2A invites are unavailable.");
        if (rest.length === 1) {
          allow("GET");
          queryOf(url, []);
          return json({ invites: this.options.a2aInvites.list(principal) });
        }
        if (rest.length === 2) {
          queryOf(url, []);
          if (id === undefined || id === "" || id.length > 128 || id.includes("\u0000")) {
            throw new AgentApiError("not_found", "A2A invite not found.");
          }
          if (request.method === "PATCH") {
            if (this.options.a2aInvites.update === undefined) throw new AgentApiError("unavailable", "Updating A2A invites is unavailable.");
            const body = await this.body(request, ["label", "wakeOnInbound"]);
            if (body.label === undefined && body.wakeOnInbound === undefined) {
              throw new AgentApiError("invalid_request", "Provide label or wakeOnInbound.");
            }
            if (body.label !== undefined && body.label !== null && (typeof body.label !== "string" || body.label.trim().length > 64 || /[\u0000-\u001f\u007f-\u009f]/u.test(body.label))) {
              throw new AgentApiError("invalid_request", "label must be a single line of at most 64 characters.");
            }
            if (body.wakeOnInbound !== undefined && typeof body.wakeOnInbound !== "boolean") {
              throw new AgentApiError("invalid_request", "wakeOnInbound must be a boolean.");
            }
            const updated = this.options.a2aInvites.update(principal, id, {
              ...(body.label !== undefined ? { label: body.label as string | null } : {}),
              ...(body.wakeOnInbound !== undefined ? { wakeOnInbound: body.wakeOnInbound as boolean } : {}),
            });
            if (updated === null) throw new AgentApiError("not_found", "A2A invite not found.");
            return json({ invite: updated });
          }
          allow("DELETE");
          if (!this.options.a2aInvites.revoke(principal, id)) {
            throw new AgentApiError("not_found", "A2A invite not found.");
          }
          return json({ tokenId: id, revoked: true });
        }
      }
      if (head === "a2a-inbound-policy" && rest.length === 1) {
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
        queryOf(url, []);
        if (request.method === "GET") {
          return json(this.options.service.a2aInboundPolicyGet(principal.userId));
        }
        allow("PATCH");
        const body = await this.body(request, ["defaultMode", "agentId", "mode"]);
        const hasDefault = body.defaultMode !== undefined;
        const hasAgent = body.agentId !== undefined || body.mode !== undefined;
        if (!hasDefault && !hasAgent) {
          throw new AgentApiError("invalid_request", "Provide defaultMode or agentId + mode.");
        }
        let defaultMode: A2aInboundMode | undefined;
        if (hasDefault) {
          if (!isA2aInboundMode(body.defaultMode)) {
            throw new AgentApiError("invalid_request", "defaultMode must be inbox_only, context, or thread.");
          }
          defaultMode = body.defaultMode;
        }
        let agentId: string | undefined;
        let mode: A2aInboundMode | null | undefined;
        if (hasAgent) {
          if (typeof body.agentId !== "string" || body.agentId === "" || body.agentId === "*" || body.agentId.length > 128 || !/^[A-Za-z0-9._:@-]+$/u.test(body.agentId)) {
            throw new AgentApiError("invalid_request", "agentId must be a valid agent identifier.");
          }
          if (body.mode !== null && !isA2aInboundMode(body.mode)) {
            throw new AgentApiError("invalid_request", "mode must be inbox_only, context, thread, or null.");
          }
          agentId = body.agentId;
          mode = body.mode;
        }
        return json(this.options.service.a2aInboundPolicySet(principal.userId, {
          ...(defaultMode === undefined ? {} : { defaultMode }),
          ...(agentId === undefined ? {} : { agentId, mode: mode ?? null }),
        }));
      }
      if (head === "mcp" && rest.length === 4 && action === "oauth") {
        if (principal.preset !== "management") throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
        if (this.options.mcpOAuth === undefined) throw new AgentApiError("unavailable", "MCP OAuth is unavailable.");
        const serverId = id;
        if (serverId === undefined || serverId === "" || serverId.length > 128 || serverId.includes("\u0000")) {
          throw new AgentApiError("not_found", "MCP server not found.");
        }
        if (approvalId === "start") {
          allow("POST");
          queryOf(url, []);
          return json(await this.options.mcpOAuth.start(principal, serverId));
        }
        if (approvalId === "status") {
          allow("GET");
          queryOf(url, []);
          return json(this.options.mcpOAuth.status(principal, serverId));
        }
      }
      if (head === "bundles" && rest.length === 2 && (id === "preview" || id === "import")) { allow("POST"); return await this.uploadBundle(request, principal, id, url); }
      if (head === "transfer") return await this.transfer(request, principal, rest.slice(1), url);
      if (head === "conversations" && rest.length === 1) { allow("GET"); return await this.conversations(principal, url); }
      if (head === "computers" && rest.length === 2) { allow("DELETE"); return this.forgetComputer(principal, id ?? "", url); }
      if ((head === "computers" && rest.length === 1) || (head === "conversations" && rest.length === 3 && action === "computer")) {
        return await this.computers(request, principal, url, head === "computers" ? null : id ?? "");
      }
      if (head === "conversations" && rest.length === 3 && action === "runs") {
        allow("GET");
        if (id === undefined || !API_CONVERSATION_ID.test(id)) throw new AgentApiError("not_found", "Conversation not found.");
        return await this.conversationRuns(principal, id, url);
      }
      throw new AgentApiError("not_found", "Unknown Agent API route.");
    } catch (error) {
      return failure(toAgentApiError(error));
    }
  }

  /**
   * The owner's computers (`capabilities.computers`) and which one a conversation is on. The choice may be made before the conversation's
   * first run, and applies from its next one. Null is the main computer; `chosen: false` means the conversation never named one.
   */
  private async computers(request: Request, principal: McpPrincipal, url: URL, conversation: string | null): Promise<Response> {
    queryOf(url, []);
    const hub = this.ownComputers(principal);
    if (conversation === null) {
      if (request.method !== "GET") throw new AgentApiError("method_not_allowed", "GET is required.");
      return json(hub.view());
    }
    if (!API_CONVERSATION_ID.test(conversation)) throw new AgentApiError("not_found", "Conversation not found.");
    if (request.method === "PUT") {
      const body = await this.body(request, ["computer"]);
      if (body.computer !== null && typeof body.computer !== "string") throw new AgentApiError("invalid_request", "computer must be a computer id or null.");
      if (!hub.select(conversation, body.computer)) throw new AgentApiError("not_found", "Computer not found.");
    } else if (request.method !== "GET") throw new AgentApiError("method_not_allowed", "GET or PUT is required.");
    const selected = hub.selection(conversation);
    return json({ computer: selected ?? null, chosen: selected !== undefined });
  }

  private ownComputers(principal: McpPrincipal): Pick<ComputerHub, "view" | "selection" | "select" | "forget"> {
    if (principal.preset !== "management") throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
    const hub = this.options.computers?.of(principal.userId) ?? null;
    if (hub === null) throw new AgentApiError("unavailable", "Computers are unavailable on this server.");
    return hub;
  }

  /** Takes a computer off the list and ends its sign-in. One without a sign-in of its own would only come back while it is connected, so that is refused. */
  private forgetComputer(principal: McpPrincipal, id: string, url: URL): Response {
    queryOf(url, []);
    const hub = this.ownComputers(principal);
    const { outcome, tokens } = hub.forget(id);
    this.options.computers!.revoke(principal.userId, tokens);
    if (outcome === "unknown") throw new AgentApiError("not_found", "Computer not found.");
    if (outcome === "connected") throw new AgentApiError("invalid_request", "This computer is connected. Stop its agent first.");
    return json(hub.view());
  }

  /**
   * What a run did (`capabilities.activity`): thinking, tool calls and calls to other Agents, from the owner's step trace and collaboration
   * record. The person's own app only (management preset), and only a run of the caller's (anything else is `not_found`).
   */
  private async activity(principal: McpPrincipal, id: string, url: URL): Promise<Response> {
    if (principal.preset !== "management") throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
    const { values } = queryOf(url, AGENT_API_ACTIVITY.query);
    const number = (key: "after" | "limit", fallback: number, min: number, max: number): number => {
      const raw = values.get(key);
      if (raw === undefined) return fallback;
      if (!/^\d{1,15}$/u.test(raw) || Number(raw) < min || Number(raw) > max) throw new AgentApiError("invalid_request", `${key} must be an integer between ${min} and ${max}.`);
      return Number(raw);
    };
    const after = number("after", 0, 0, Number.MAX_SAFE_INTEGER), limit = number("limit", AGENT_API_ACTIVITY.page.default, 1, AGENT_API_ACTIVITY.page.max);
    const { service } = this.options;
    // Ownership first: a run that is not the caller's is not found, whatever its trace holds.
    await service.task(principal.userId, id);
    const page = await service.trace(principal.userId, id, { after, limit });
    let agentCalls: ActivityAgentCall[] = [];
    try {
      const detail = await service.collaboration(principal.userId, id);
      if (detail.calls.length > 0) {
        const names = new Map<string, string>();
        for (const row of listAgentPayloads(this.options.context(principal), principal)) {
          if (typeof row.ownerAccountId === "string" && typeof row.agentId === "string" && typeof row.name === "string") names.set(`${row.ownerAccountId}\u0000${row.agentId}`, row.name);
        }
        agentCalls = activityAgentCalls(detail, ref => names.get(`${ref.ownerAccountId}\u0000${ref.agentId}`) ?? null);
      }
    } catch { /* a server without Agent calls has none to show; the steps still answer */ }
    return json({ items: activityItems(page.steps), nextAfter: page.nextAfter, hasMore: page.hasMore, agentCalls });
  }

  /** `bulk`: a larger cap that holds only when the parsed body has a non-empty array under `bulk.key`; otherwise `maxBytes` applies. */
  private async body(request: Request, allowed: readonly string[], maxBytes: number = MCP_MAX_REQUEST_BYTES, bulk?: { key: string; maxBytes: number }): Promise<Record<string, unknown>> {
    if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
      throw new AgentApiError("unsupported_media_type", "application/json is required.");
    }
    const hardMax = bulk === undefined ? maxBytes : Math.max(maxBytes, bulk.maxBytes);
    const tooLarge = () => new AgentApiError("payload_too_large", "Request body is too large.");
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > hardMax) throw tooLarge();
    let parsed: unknown;
    let size = 0;
    try {
      const bytes = await readBoundedBody(request, hardMax);
      if (bytes === null) throw tooLarge();
      size = bytes.byteLength;
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch (error) {
      if (error instanceof AgentApiError) throw error;
      throw new AgentApiError("invalid_request", "The request body must be valid JSON.");
    }
    if (!isRecord(parsed)) throw new AgentApiError("invalid_request", "The request body must be a JSON object.");
    // Over the ordinary cap is allowed only for a request that really carries the bulk field.
    if (size > maxBytes && !(bulk !== undefined && Array.isArray(parsed[bulk.key]) && (parsed[bulk.key] as unknown[]).length > 0)) throw tooLarge();
    rejectUnknown(parsed, allowed);
    return parsed;
  }

  private async qcaOutbound(request: Request, principal: McpPrincipal, action: string | undefined): Promise<Response> {
    const allowed = action === "register" ? ["agentId", "region", "templateId", "identityId", "cardUrl", "name", "description"]
      : action === "claim" || action === "review" ? []
      : action === "approve" || action === "deny" ? ["deliveryId", "digest"]
      : action === "renew" ? ["deliveryId", "leaseId"]
      : action === "report" ? ["deliveryId", "leaseId", "eventId", "sessionId", "state", "text", "uploadId"]
      : null;
    if (allowed === null) throw new AgentApiError("not_found", "Unknown Qoder delivery operation.");
    const body = await this.body(request, allowed);
    const current = this.options.authenticate(request);
    if (current?.userId !== principal.userId || current.preset !== "management") throw new AgentApiError("unauthorized", "The desktop credential is no longer active.");
    const adapter = this.options.service.managedCloudOutbound();
    if (!adapter) throw new AgentApiError("unavailable", "This VoxLoom does not have a Qoder delivery adapter.");
    const accountId = principal.userId;
    const keyId = createHash("sha256").update(request.headers.get("authorization") ?? "").digest("hex");
    const bridge = { accountId, keyId };
    const field = (key: string, max = 200) => requireString(body[key], key, 1, max);
    try {
      switch (action) {
        case "register": {
          const region = body.region;
          if (region !== "global" && region !== "cn") throw new AgentApiError("invalid_request", "Choose a Qoder region.");
          adapter.register(bridge, {
            ownerAccountId: accountId, region, agentId: field("agentId"), templateId: field("templateId"),
            identityId: field("identityId"), cardUrl: field("cardUrl", 700), name: field("name", 80),
            ...(body.description === undefined ? {} : { description: field("description", 2048) }),
          });
          return json({});
        }
        case "review": return json({ reviews: adapter.pendingReview(accountId) });
        case "approve": adapter.approve(accountId, field("deliveryId"), field("digest", 64)); return json({});
        case "deny": adapter.deny(accountId, field("deliveryId"), field("digest", 64)); return json({});
        case "claim": return json({ delivery: adapter.claim(bridge) });
        case "renew": return json({ expiresAt: adapter.renew(bridge, field("deliveryId"), field("leaseId")) });
        case "report": {
          const state = body.state;
          if (state !== "session_opened" && state !== "running" && state !== "input_required" && state !== "completed" &&
              state !== "failed" && state !== "cancelled" && state !== "unknown") throw new AgentApiError("invalid_request", "Invalid cloud result state.");
          adapter.report(bridge, {
            state, deliveryId: field("deliveryId"), leaseId: field("leaseId"), eventId: field("eventId"),
            ...(body.sessionId === undefined ? {} : { sessionId: field("sessionId") }),
            ...(body.text === undefined ? {} : { text: field("text", 80_000) }),
            ...(body.uploadId === undefined ? {} : { uploadId: field("uploadId", 128) }),
          }, (call, uploadId) => {
            const artifacts = this.options.service.artifactStore();
            const file = this.options.uploads?.read(accountId, uploadId);
            if (!artifacts || !file || call.userId !== accountId) throw new QcaOutboundError("not_found");
            return artifacts.publish({ userId: accountId, producerRequestId: call.parentRequestId, callId: call.callId,
              kind: "file", name: file.meta.name, mediaType: file.meta.mediaType,
              content: { bytes: file.bytes, sha256: createHash("sha256").update(file.bytes).digest("hex") }, now: Date.now() }).revisionId;
          });
          return json({});
        }
      }
      throw new AgentApiError("not_found", "Unknown Qoder delivery operation.");
    } catch (error) {
      if (error instanceof QcaOutboundError) {
        throw new AgentApiError(error.code === "not_found" ? "not_found" : "invalid_request", "The Qoder delivery is no longer eligible or the request is invalid.");
      }
      throw error;
    }
  }

  private async managedCloud(request: Request, principal: McpPrincipal, action: string | undefined): Promise<Response> {
    const common = ["workspaceId", "connectionId", "sessionId"];
    const fields = action === "admit" ? ["conversationId", "idempotencyKey", "allowedAgentRefs"]
      : action === "invoke" ? ["taskId", "toolUseId", "operation", "args"]
      : action === "review" || action === "accept" ? ["taskId", "toolUseId"]
      : action === "finish" ? ["taskId", "state"] : null;
    if (fields === null) throw new AgentApiError("not_found", "Unknown managed cloud operation.");
    const body = await this.body(request, [...common, ...fields]);
    const authenticated = this.options.authenticate(request);
    if (authenticated?.userId !== principal.userId || authenticated.preset !== "management") {
      throw new AgentApiError("unauthorized", "The desktop credential is no longer active.");
    }
    const field = (name: string) => requireString(body[name], name, 1, 128);
    const account = principal.userId;
    const service = this.options.service;
    const connection = { workspaceId: field("workspaceId"), connectionId: field("connectionId"), sessionId: field("sessionId") };
    if (action === "admit") {
      if (!Array.isArray(body.allowedAgentRefs) || body.allowedAgentRefs.length > 32) {
        throw new AgentApiError("invalid_request", "Select up to 32 eligible assistants.");
      }
      const allowedAgentRefs = body.allowedAgentRefs.map(ref => {
        if (!isRecord(ref)) throw new AgentApiError("invalid_request", "An assistant reference must be an object.");
        rejectUnknown(ref, ["ownerAccountId", "agentId"]);
        return { ownerAccountId: requireString(ref.ownerAccountId, "ownerAccountId", 1, 128), agentId: requireString(ref.agentId, "agentId", 1, 128) };
      });
      return json(await service.admitManagedCloudParent(account, {
        ...connection, allowedAgentRefs, conversationId: field("conversationId"), idempotencyKey: field("idempotencyKey"),
      }), 201);
    }
    const binding = { ...connection, taskId: field("taskId") };
    if (action === "finish") {
      const state = body.state;
      if (state !== "completed" && state !== "cancelled" && state !== "failed") throw new AgentApiError("invalid_request", "Invalid managed cloud turn status.");
      await service.finishManagedCloudParent(account, binding, state);
      return json({});
    }
    const tool = { ...binding, toolUseId: field("toolUseId") };
    if (action === "review") return json(await service.reviewManagedCloudResult(account, tool));
    if (action === "accept") return json(await service.acceptManagedCloudResult(account, tool));
    const invocation = agentCallInvocationSchema.safeParse({ operation: body.operation, args: body.args });
    if (!invocation.success) throw new AgentApiError("invalid_request", "Invalid assistant call.");
    try {
      return json(await service.invokeManagedCloudParent(account, { ...tool, ...invocation.data }));
    } catch (error) {
      if (error instanceof AgentCallError) return json({ error: error.code });
      throw error;
    }
  }

  private async uploadFile(request: Request, principal: McpPrincipal): Promise<Response> {
    if (this.options.uploads === undefined) throw new AgentApiError("unavailable", "File uploads are unavailable on this VoxLoom.");
    const rawName = request.headers.get("x-filename");
    if (rawName === null || rawName.trim() === "") throw new AgentApiError("invalid_request", "X-Filename header is required.");
    let name: string;
    try { name = decodeURIComponent(rawName); } catch { throw new AgentApiError("invalid_request", "X-Filename must be valid percent-encoded UTF-8."); }
    const declared = request.headers.get("content-length");
    if (declared !== null) {
      const len = Number(declared);
      if (!Number.isSafeInteger(len) || len < 0 || len > RUN_UPLOAD_MAX_BYTES) {
        throw new AgentApiError("payload_too_large", `Uploaded file exceeds the ${Math.round(RUN_UPLOAD_MAX_BYTES / (1024 * 1024))} MiB limit.`);
      }
    }
    const bytes = await readBoundedBytes(request, RUN_UPLOAD_MAX_BYTES);
    const upload = this.options.uploads.stage(principal.userId, { name, mediaType: request.headers.get("content-type"), bytes });
    return json({ upload }, 201);
  }

  private async create(request: Request, principal: McpPrincipal): Promise<Response> {
    const body = await this.body(request, ["agent", "input", "idempotencyKey", "context", "files", "fileRefs", "images", "conversation"], MCP_MAX_REQUEST_BYTES, { key: "images", maxBytes: RUN_REQUEST_MAX_BYTES });
    if (!isRecord(body.agent)) throw new AgentApiError("invalid_request", "agent must be {ownerAccountId, agentId}.");
    rejectUnknown(body.agent, ["ownerAccountId", "agentId"]);
    const ref = parseAgentRef(body.agent);
    if (ref === null) throw new AgentApiError("invalid_request", "agent must be a stable Agent reference.");
    const input = requireString(body.input, "input", 1, AGENT_API_LIMITS.input.maxChars);
    const idempotencyKey = requireString(body.idempotencyKey, "idempotencyKey", 1, AGENT_API_LIMITS.idempotencyKey.maxChars);
    const conversation = body.conversation;
    if (conversation !== undefined && (typeof conversation !== "string" || !API_CONVERSATION_ID.test(conversation))) {
      throw new AgentApiError("invalid_request", "conversation must be 1-64 characters from A-Z a-z 0-9 . _ -.");
    }
    const rendered = renderRunInput(input, parseContext(body.context));
    // The Runtime refuses larger task input; say so as a size error rather than a generic invalid request.
    if (Buffer.byteLength(rendered, "utf8") > AGENT_API_LIMITS.renderedInputMaxBytes) throw new AgentApiError("payload_too_large", "Input and context exceed the task input limit.");
    const uploads = parseSubmitFiles(body.files);
    if (body.fileRefs !== undefined) {
      if (this.options.uploads === undefined) throw new AgentApiError("unavailable", "File uploads are unavailable on this VoxLoom.");
      if (!Array.isArray(body.fileRefs) || body.fileRefs.length + uploads.length > RUN_UPLOADS_MAX_PER_RUN) {
        throw new AgentApiError("invalid_request", `At most ${RUN_UPLOADS_MAX_PER_RUN} files can be attached to one run.`);
      }
      let totalBytes = uploads.reduce((sum, item) => sum + item.bytes.byteLength, 0);
      const seenIds = new Set<string>();
      for (const [index, entry] of body.fileRefs.entries()) {
        if (!isRecord(entry) || Object.keys(entry).some((key) => key !== "uploadId")) {
          throw new AgentApiError("invalid_request", `fileRefs[${index}] must be {uploadId}.`);
        }
        const uploadId = requireString(entry.uploadId, `fileRefs[${index}].uploadId`, 1, 128);
        if (seenIds.has(uploadId)) continue;
        seenIds.add(uploadId);
        const staged = this.options.uploads.read(principal.userId, uploadId);
        totalBytes += staged.bytes.byteLength;
        if (totalBytes > RUN_UPLOADS_MAX_TOTAL) {
          throw new AgentApiError("payload_too_large", `Attached files exceed the ${Math.round(RUN_UPLOADS_MAX_TOTAL / (1024 * 1024))} MiB total limit.`);
        }
        uploads.push({ filename: staged.meta.name, mime: staged.meta.mediaType, bytes: staged.bytes });
      }
    }
    const images = parseRunImages(body.images);
    // An image reaches the model only if the model takes images; saying so now is better than a run that fails (or silently drops the picture).
    if (images.length > 0 && !this.options.service.agentTakesImages(principal.userId, ref)) {
      throw new AgentApiError("invalid_request", "This Agent's model does not take images. Choose a model that supports image input for the Agent, or describe the picture in text.", "model_no_vision");
    }
    const context = this.options.context(principal);
    const view = await submitTask(this.options.service, context.agents, principal, { ref, input: rendered, idempotencyKey, uploads, ...(images.length === 0 ? {} : { images }), ...(conversation === undefined ? {} : { conversation }), ...(principal.preset === "management" ? { management: true as const } : {}) });
    return json({ run: this.run(view, principal.userId) }, 201);
  }

  /** Changes: host-held frozen configuration writes. Management preset and the owner's own account only. */
  private async changes(request: Request, principal: McpPrincipal, url: URL, rest: string[]): Promise<Response> {
    if (principal.preset !== "management") throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
    const { service } = this.options;
    const [, id, action] = rest;
    const only = (...methods: string[]): void => { if (!methods.includes(request.method)) throw new AgentApiError("method_not_allowed", `${methods.join(" or ")} is required.`); };
    if (rest.length === 1) {
      only("GET", "POST");
      if (request.method === "GET") {
        const query = queryOf(url, ["state", "limit"]).values;
        const state = query.get("state");
        if (state !== undefined && !(AGENT_API_CHANGES.states as readonly string[]).includes(state)) throw new AgentApiError("invalid_request", `state must be ${AGENT_API_CHANGES.states.join(", ")}.`);
        const rawLimit = query.get("limit");
        const { default: fallback, max } = AGENT_API_CHANGES.page;
        if (rawLimit !== undefined && (!/^\d{1,6}$/u.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > max)) throw new AgentApiError("invalid_request", `limit must be an integer between 1 and ${max}.`);
        return json({ changes: service.changes(principal.userId, { ...(state === undefined ? {} : { state: state as SelfApprovalState }), limit: rawLimit === undefined ? fallback : Number(rawLimit) }) });
      }
      const body = await this.body(request, ["tool", "args"]);
      const tool = requireString(body.tool, "tool", 1, 64);
      if (body.args !== undefined && !isRecord(body.args)) throw new AgentApiError("invalid_request", "args must be an object.");
      const result = await service.submitChange(principal, tool, (body.args as Record<string, unknown> | undefined) ?? {});
      if (result.kind === "refused") throw changeRefusal(result.code, result.message);
      return json(result.kind === "applied" ? { result: result.result, change: result.change } : { change: result.change }, 201);
    }
    if (rest.length === 2 && id === "tools") {
      // The writes this account may call as Changes, with their arguments and the fields the owner fills in: an app needs no hard-coded dialog.
      only("GET");
      queryOf(url, []);
      return json({ tools: changeToolViews(principal.operator === true) });
    }
    if (id === undefined || id === "" || id.length > 128 || id.includes("\u0000")) throw new AgentApiError("not_found", "Change not found.");
    if (rest.length === 2) {
      only("GET", "POST");
      const current = service.change(principal.userId, id);
      if (current === null) throw new AgentApiError("not_found", "Change not found.");
      if (request.method === "GET") return json({ change: current });
      const body = await this.body(request, [...AGENT_API_CHANGES.decideFields]);
      // Never default a decision: an omitted one is not consent. "approve_always" additionally grants a standing approval for the scope (D5).
      if (body.decision !== "approve" && body.decision !== "reject" && body.decision !== "approve_always") throw new AgentApiError("invalid_request", "decision must be approve, reject or approve_always.");
      const digest = requireString(body.digest, "digest", 1, 128);
      if (digest !== current.digest) throw new AgentApiError("confirmation_mismatch", "digest does not match the change as it was frozen; read it again.");
      if (current.state !== "pending") throw new AgentApiError("revision_conflict", `This change is ${current.state}; it can no longer be decided.`);
      // The owner's values for the fields the change declared: all of them on approve, none on reject. They go to the executor once and are
      // never put in a view, a log or an error; a refusal here names the field, never what was typed.
      let fields: Record<string, string> | undefined;
      if (body.fields !== undefined) {
        if (body.decision === "reject") throw new AgentApiError("invalid_request", "A rejection must not carry fields.");
        if (!isRecord(body.fields)) throw new AgentApiError("invalid_request", "fields must be an object of name to value.");
        const problem = ownerFieldsProblem(current.fields, body.fields);
        if (problem !== null) throw new AgentApiError("invalid_request", problem);
        fields = body.fields as Record<string, string>;
      } else if (body.decision !== "reject" && current.fields.length > 0) {
        throw new AgentApiError("invalid_request", `Approving this change needs fields: ${current.fields.map(field => field.name).join(", ")}.`);
      }
      if (body.placement !== undefined && body.placement !== "here") throw new AgentApiError("invalid_request", 'placement must be "here" when present.');
      if (body.placement !== undefined && body.decision === "reject") throw new AgentApiError("invalid_request", "A rejection must not carry placement.");
      return json({ change: await service.decideChange(principal.userId, id, body.decision, fields, body.placement === "here" ? "here" : undefined) });
    }
    if (rest.length === 3 && action === "undo") {
      only("POST");
      const undone = await service.undoChange(principal.userId, id);
      return json({ change: undone.change, agentRevision: undone.agentRevision });
    }
    throw new AgentApiError("not_found", "Unknown Agent API route.");
  }

  /**
   * Standing approvals (design D5): the owner's "always allow this kind" grants, managed in the app's Settings. Management preset and
   * owner-scoped only; a grant carries no tool arguments and no secret, and revocation takes effect immediately. Both owner doors
   * (this route and the catalog-invoke tools) emit the same canonical view: {approvals: [...]} / {approval: ...} with approvalId/toolClass.
   */
  private async standingApprovals(request: Request, principal: McpPrincipal, url: URL, rest: string[]): Promise<Response> {
    if (principal.preset !== "management") throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
    const { service } = this.options;
    const [, id, action] = rest;
    const only = (...methods: string[]): void => { if (!methods.includes(request.method)) throw new AgentApiError("method_not_allowed", `${methods.join(" or ")} is required.`); };
    const agentName = (agentId: string): string | null => {
      try { return this.options.context(principal).agents.get(principal.userId, { ownerAccountId: principal.userId, agentId })?.name ?? null; } catch { return null; }
    };
    if (rest.length === 1) {
      only("GET", "POST");
      if (request.method === "GET") {
        queryOf(url, []);
        return json({ approvals: service.standingApprovals(principal.userId).map(view => canonicalStandingView(view, agentName(view.agentId))) });
      }
      const body = await this.body(request, ["ownerAccountId", "agentId", "toolClass", "ttlSeconds"]);
      const parsed = parseStandingSetArgs(body, principal.userId);
      if (!parsed.ok) throw new AgentApiError(parsed.code === "forbidden" ? "not_granted" : "invalid_request", parsed.message);
      const view = service.setStandingApproval(principal.userId, { agentId: parsed.agentId, tool: parsed.tool, ...(parsed.ttlMs === undefined ? {} : { ttlMs: parsed.ttlMs }) });
      return json({ approval: canonicalStandingView(view, agentName(view.agentId)) }, 201);
    }
    if (rest.length === 3 && (action === "revoke" || action === "expiry")) {
      only("POST");
      if (id === undefined || id === "" || id.length > 128 || id.includes("\u0000")) throw new AgentApiError("not_found", "Standing approval not found.");
      if (action === "revoke") {
        if (!service.revokeStandingApproval(principal.userId, id)) throw new AgentApiError("not_found", "Standing approval not found.");
        return json({ revoked: true });
      }
      const body = await this.body(request, ["expiresAt"]);
      if (!("expiresAt" in body) || (body.expiresAt !== null && !Number.isSafeInteger(body.expiresAt))) throw new AgentApiError("invalid_request", "expiresAt must be an epoch-ms integer or null.");
      if (!service.setStandingApprovalExpiry(principal.userId, id, body.expiresAt as number | null)) throw new AgentApiError("not_found", "Standing approval not found.");
      return json({ expiresAt: body.expiresAt });
    }
    throw new AgentApiError("not_found", "Unknown Agent API route.");
  }

  /** Bundles can carry skills and MCP servers: a usage-preset key never touches them. */
  private bundleService(principal: McpPrincipal): AgentBundleService {
    if (principal.preset !== "management") throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
    if (this.options.bundles === undefined) throw new AgentApiError("unavailable", "Agent bundles are unavailable in this deployment.");
    return this.options.bundles;
  }

  private async exportBundle(principal: McpPrincipal, ownerAccountId: string | undefined, agentId: string | undefined, url: URL): Promise<Response> {
    const service = this.bundleService(principal);
    // Owner only: another account's Agent (or none) is not found, whatever the credential.
    if (ownerAccountId === undefined || agentId === undefined || ownerAccountId !== principal.userId || agentId === "" || agentId.length > 128 || agentId.includes("\u0000")) throw new AgentApiError("not_found", "Agent not found.");
    const query = queryOf(url, ["memory", "knowledge"]).values;
    const memory = query.get("memory") ?? "none", knowledge = query.get("knowledge") ?? "none";
    if (!(MEMORY_MODES as readonly string[]).includes(memory)) throw new AgentApiError("invalid_request", `memory must be ${MEMORY_MODES.join(", ")}.`);
    if (!(KNOWLEDGE_MODES as readonly string[]).includes(knowledge)) throw new AgentApiError("invalid_request", `knowledge must be ${KNOWLEDGE_MODES.join(", ")}.`);
    const built = await service.export(principal.userId, agentId, { memory: memory as MemoryMode, knowledge: knowledge as KnowledgeMode });
    return new Response(built.bytes as Uint8Array<ArrayBuffer>, {
      headers: {
        ...SECURITY_HEADERS, "content-type": BUNDLE_MEDIA_TYPE, "content-length": String(built.bytes.length),
        "content-disposition": `attachment; filename="${built.filename}"`, "x-voxloom-bundle-id": built.bundleId, "x-voxloom-bundle-sha256": built.sha256,
      },
    });
  }

  private async uploadBundle(request: Request, principal: McpPrincipal, action: "preview" | "import", url: URL): Promise<Response> {
    const service = this.bundleService(principal);
    const type = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    if (!(AGENT_API_BUNDLE.requestMediaTypes as readonly string[]).includes(type)) throw new AgentApiError("unsupported_media_type", `${BUNDLE_MEDIA_TYPE} or application/octet-stream is required.`);
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > AGENT_API_BUNDLE.maxBytes) throw new AgentApiError("payload_too_large", "The bundle is too large.");
    const parsed = queryOf(url, action === "import" ? ["confirm", "model"] : ["model"], true);
    const knowledge: Record<number, string> = {};
    for (const [key, value] of parsed.kb) knowledge[key] = value;
    const model = parsed.values.get("model"), confirm = parsed.values.get("confirm");
    if (model !== undefined && (model === "" || model.length > 200)) throw new AgentApiError("invalid_request", "model must be 1-200 characters.");
    const bytes = await readBoundedBody(request, AGENT_API_BUNDLE.maxBytes);
    if (bytes === null) throw new AgentApiError("payload_too_large", "The bundle is too large.");
    if (bytes.length === 0) throw new AgentApiError("invalid_request", "The request body must be a bundle file.");
    const options = { ...(model === undefined ? {} : { model }), knowledge };
    if (action === "preview") return json({ plan: await service.preview(principal.userId, bytes, options) });
    if (confirm !== undefined && !/^[0-9a-f]{64}$/u.test(confirm)) throw new AgentApiError("confirmation_mismatch", "confirm does not match the previewed plan.");
    return json({ imported: await service.import(principal, bytes, { ...options, confirm }) }, 201);
  }

  /**
   * `/transfer…`: the same person's other VoxLoom hands over its Agents and their conversations. The client reads there and writes here
   * with two credentials of its own; the engines never talk to each other. Management preset only, own Agents only.
   */
  private async transfer(request: Request, principal: McpPrincipal, rest: string[], url: URL): Promise<Response> {
    const bundles = this.bundleService(principal);
    const { service } = this.options;
    const [kind, id, action, index] = rest;
    const need = (method: string): void => { if (request.method !== method) throw new AgentApiError("method_not_allowed", `${method} is required.`); };
    const label = (value: unknown, name: string, max = 200): string => {
      if (typeof value !== "string" || value.trim() === "" || value.length > max || /[\u0000-\u001f\u007f]/u.test(value) || !value.isWellFormed()) throw new AgentApiError("invalid_request", `${name} must be a single line of 1-${max} characters.`);
      return value;
    };
    if (kind === "agents" && rest.length === 1) {
      need("POST");
      const query = queryOf(url, ["account", "agent", "computer", "model", "update"]).values;
      const from = { accountId: label(query.get("account"), "account"), agentId: label(query.get("agent"), "agent"), label: label(query.get("computer"), "computer", 100) };
      const model = query.get("model");
      if (model !== undefined) label(model, "model");
      const update = query.get("update");
      if (update !== undefined && update !== "1") throw new AgentApiError("invalid_request", "update must be 1.");
      const bytes = await readBoundedBody(request, AGENT_API_BUNDLE.maxBytes);
      if (bytes === null) throw new AgentApiError("payload_too_large", "The bundle is too large.");
      if (bytes.length === 0) throw new AgentApiError("invalid_request", "The request body must be a bundle file.");
      return json({ transferred: await bundles.transfer(principal, bytes, from, { model, update: update === "1" }) });
    }
    if (kind === "links" && rest.length === 1) {
      queryOf(url, []);
      if (request.method === "GET") return json({ links: bundles.transferLinks(principal.userId) });
      need("POST");
      const body = await this.body(request, ["account", "agent", "to"], MCP_MAX_REQUEST_BYTES);
      return json({ link: bundles.linkTransfer(principal.userId, { accountId: label(body.account, "account"), agentId: label(body.agent, "agent") }, label(body.to, "to")) });
    }
    if (kind === "agents" && rest.length === 3 && action === "runs") {
      need("GET");
      const query = queryOf(url, ["after"]).values;
      // Another account's Agent is not found, like everywhere; an Agent that was deleted keeps its conversations readable.
      return json(service.transferRunsPage(principal.userId, label(id, "agent"), query.get("after") ?? null, RUN_TRANSFER_LIMITS.page));
    }
    if (kind === "runs" && rest.length === 4 && action === "files") {
      need("GET");
      queryOf(url, []);
      if (id === undefined || !/^\d{1,2}$/u.test(index ?? "")) throw new AgentApiError("not_found", "File not found.");
      const file = service.transferFile(principal.userId, id, Number(index));
      if (file === null) throw new AgentApiError("not_found", "File not found.");
      return new Response(file.bytes as Uint8Array<ArrayBuffer>, { headers: { ...SECURITY_HEADERS, "content-type": "application/octet-stream", "content-length": String(file.bytes.byteLength) } });
    }
    if (kind === "runs" && (rest.length === 1 || (rest.length === 2 && id === "missing"))) {
      need("POST");
      queryOf(url, []);
      const missing = rest.length === 2;
      const body = await this.body(request, missing ? ["account", "agent", "runs"] : ["account", "agent", "run", "files", "artifacts"], missing ? MCP_MAX_REQUEST_BYTES : RUN_REQUEST_MAX_BYTES);
      const from = { accountId: label(body.account, "account"), agentId: label(body.agent, "agent") };
      if (from.accountId === principal.userId) throw new AgentApiError("invalid_request", "These conversations already belong to this account.");
      const known = service.transfers().agent(principal.userId, from);
      const target = known?.state !== "ready" ? undefined : listAgentPayloads(this.options.context(principal), principal).find(row => row.ownerAccountId === principal.userId && row.agentId === known.agentId);
      if (known === null || target === undefined) throw new AgentApiError("not_found", "Bring the Agent over first.");
      if (missing) {
        const runs = transferRunIdsSchema.safeParse(body.runs);
        if (!runs.success) throw new AgentApiError("invalid_request", "runs is invalid.");
        return json({ missing: runs.data.filter(run => !service.hasTransferredRun(principal.userId, known.agentId, run.first ?? { accountId: from.accountId, runId: run.runId })).map(run => run.runId) });
      }
      const run = transferRunSchema.safeParse(body.run);
      if (!run.success) throw new AgentApiError("invalid_request", `run is invalid: ${run.error.issues[0]?.path.join(".") ?? ""} ${run.error.issues[0]?.message ?? ""}`.slice(0, 300));
      const bytes = {
        files: this.transferUploads(principal.userId, body.files, run.data.files, "files"),
        artifacts: this.transferUploads(principal.userId, body.artifacts, run.data.artifacts, "artifacts"),
      };
      return json({ run: service.importTransferRun(principal.userId, { ownerAccountId: principal.userId, agentId: known.agentId, revision: typeof target.revision === "number" ? target.revision : 1 }, from, run.data, bytes) });
    }
    throw new AgentApiError("not_found", "Unknown route.");
  }

  /** The uploaded bytes behind the files a transferred run lists, in its order; an upload that is not the listed file is refused. */
  private transferUploads(userId: string, value: unknown, listed: ReadonlyArray<{ sha256: string; sizeBytes: number }>, name: string): Uint8Array[] {
    if (!Array.isArray(value) || value.length !== listed.length) throw new AgentApiError("invalid_request", `${name} must name one upload for each file of the run.`);
    return listed.map((item, index) => {
      if (item.sizeBytes === 0) return new Uint8Array(0); // an empty file cannot be uploaded, and needs not be
      if (this.options.uploads === undefined) throw new AgentApiError("unavailable", "File uploads are unavailable on this VoxLoom.");
      const uploaded = this.options.uploads.read(userId, String(value[index]));
      if (uploaded.meta.sha256 !== item.sha256) throw new AgentApiError("invalid_request", `${name}[${index}] is not the file the run lists.`);
      return uploaded.bytes;
    });
  }

  /** The caller's conversations, most recently active first, derived from the task records (no table of its own). */
  private async conversations(principal: McpPrincipal, url: URL): Promise<Response> {
    const { service } = this.options;
    const limit = pageLimit(url);
    const groups = new Map<string, ReturnType<PersonalToolsService["apiConversationRequests"]>>();
    for (const request of service.apiConversationRequests(principal.userId, AGENT_API_LIMITS.conversationScanRuns, undefined, { includeRoutine: true })) {
      const id = apiThreadOf(request.source, principal.userId);
      if (id !== null) { const runs = groups.get(id); if (runs === undefined) groups.set(id, [request]); else runs.push(request); }
    }
    const views = new Map<string, Awaited<ReturnType<PersonalToolsService["task"]>>>();
    const viewOf = async (requestId: string) => {
      const cached = views.get(requestId);
      if (cached !== undefined) return cached;
      const loaded = await service.task(principal.userId, requestId);
      views.set(requestId, loaded);
      return loaded;
    };
    // Silent proactive runs (NO_REPLY / suppressed / deferred / merged) and still-running background routines that
    // have not asked for approval/input are hidden in clients' conversation views; counting them in runCount /
    // lastActivityAt would light up phantom unread dots whenever a scheduled patrol runs with nothing to report.
    const isHiddenProactive = async (request: ReturnType<PersonalToolsService["apiConversationRequests"]>[number]): Promise<boolean> => {
      const proactive = request.source.provider === "routine" || request.source.schedule !== undefined || request.source.watch !== undefined;
      if (!proactive) return false;
      const view = await viewOf(request.requestId);
      if (request.source.provider === "routine" && (view.status === "queued" || view.status === "running")) return true;
      if (view.outcomeKind === "silent" && isTerminalTask(view.status)) {
        const peerShown = (service.peerRepliesOf?.(principal.userId, request.requestId).length ?? 0) > 0;
        const steers = service.chatSteers(principal.userId, request.requestId);
        if (!peerShown && steers.length === 0) return true;
      }
      return false;
    };
    const conversations: Array<{ id: string; agent: { ownerAccountId: string; agentId: string }; title: string; runCount: number; createdAt: number; lastActivityAt: number; busy: boolean }> = [];
    for (const [id, runs] of groups) {
      const visible: typeof runs = [];
      for (const run of runs) {
        if (!(await isHiddenProactive(run))) visible.push(run);
      }
      if (visible.length === 0) continue;
      const newest = visible[0]!, oldest = visible[visible.length - 1]!;
      const latestInteractive = visible.find(run => run.source.provider !== "routine");
      const firstInteractive = visible.findLast(run => run.source.provider !== "routine");
      const first = firstInteractive === undefined ? null : await viewOf(firstInteractive.requestId);
      const busyView = latestInteractive === undefined ? null : await viewOf(latestInteractive.requestId);
      conversations.push({
        id, agent: { ownerAccountId: oldest.agent.ownerAccountId, agentId: oldest.agent.agentId },
        title: this.options.dingtalkBots?.title(principal.userId, id) ?? (first === null ? "" : [...stripRenderedContext(first.input)].slice(0, AGENT_API_LIMITS.conversationTitleMaxChars).join("")),
        runCount: visible.length, createdAt: oldest.createdAt, lastActivityAt: newest.createdAt,
        busy: busyView !== null && !isTerminalTask(busyView.status),
      });
    }
    conversations.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    return json({ conversations: conversations.slice(0, limit) });
  }

  /** The newest `limit` runs of one conversation, oldest first. */
  private async conversationRuns(principal: McpPrincipal, id: string, url: URL): Promise<Response> {
    const { service } = this.options;
    const limit = pageLimit(url);
    const requests = service.apiConversationRequests(principal.userId, AGENT_API_LIMITS.conversationScanRuns, id, { includeRoutine: true });
    if (requests.length === 0) throw new AgentApiError("not_found", "Conversation not found.");
    const runs: Array<{ input: string; run: Record<string, unknown>; origin?: "routine" | "wake"; wake?: { kind: "background" | "watch" | "a2a"; title: string }; progress?: ReturnType<PersonalToolsService["chatProgress"]>; steers?: ReturnType<PersonalToolsService["chatSteers"]> }> = [];
    for (const request of requests.slice(0, limit).reverse()) {
      const view = await service.task(principal.userId, request.requestId);
      const progress = service.chatProgress(principal.userId, request.requestId);
      const steers = service.chatSteers(principal.userId, request.requestId);
      const routine = request.source.provider === "routine";
      const wake = routine ? null : this.wakeOf(request.source, principal.userId);
      runs.push({
        input: routine || wake !== null ? "" : stripRenderedContext(view.input),
        run: this.run(view, principal.userId),
        ...(routine ? { origin: "routine" as const } : {}),
        ...(wake === null ? {} : { origin: "wake" as const, wake }),
        ...(progress.length === 0 ? {} : { progress }),
        ...(steers.length === 0 ? {} : { steers }),
      });
    }
    const agent = requests[requests.length - 1]!.agent;
    return json({ conversation: { id, agent: { ownerAccountId: agent.ownerAccountId, agentId: agent.agentId } }, runs });
  }

  /**
   * `GET /events`: this account's change hints as SSE. Any credential may open it; what it receives follows the endpoint each event mirrors
   * (`agent.changed` ~ `GET /agents`, any key; `models.changed` ~ `/models` and `change.*` ~ `/changes`, management preset only).
   */
  private async accountEvents(request: Request, principal: McpPrincipal, url: URL): Promise<Response> {
    const hub = this.options.events;
    if (hub === undefined || this.#watcher === null) throw new AgentApiError("unavailable", "This VoxLoom does not offer an account event stream.");
    queryOf(url, ["after"]);
    let after: number | null;
    try { after = parseEventCursor(request.headers.get("last-event-id"), url.searchParams.get("after")); }
    catch (error) { throw new AgentApiError("invalid_request", error instanceof Error ? error.message : "The resume position is invalid."); }
    if (hub.subscribers(principal.userId) >= ACCOUNT_EVENTS.subscribersMax) throw new AgentApiError("unavailable", "Too many event streams are open for this account; close one and retry.");
    // The baseline of what the lists show is read before the first frame, so a change after `ready` is always an event.
    const { options } = this;
    const modelPrincipal: McpPrincipal = { ...principal, preset: "management" };
    await this.#watcher.watch(principal.userId, {
      agents: () => new Map(listAgentPayloads(options.context(principal), principal).flatMap(row =>
        typeof row.ownerAccountId === "string" && typeof row.agentId === "string" && typeof row.revision === "number" ? [[`${row.ownerAccountId}/${row.agentId}`, row.revision] as const] : [])),
      // What `GET /models` answers, `executorCurrent` included: `models.changed` also tells that the executor has just picked up the models.
      models: async () => options.models === undefined || options.visitor?.(principal.userId) === true ? null : JSON.stringify([await options.models(modelPrincipal), options.executorCurrent?.() ?? null]),
    });
    const management = principal.preset === "management";
    const body = openAccountEventStream({ hub, accountId: principal.userId, after, accept: type => management || !isManagementOnly(type), signal: request.signal });
    return new Response(body, { headers: { ...SECURITY_HEADERS, "content-type": "text/event-stream; charset=utf-8", "x-accel-buffering": "no" } });
  }

  private async events(request: Request, principal: McpPrincipal, taskId: string, url: URL): Promise<Response> {
    const { service } = this.options;
    await service.task(principal.userId, taskId); // ownership, mapped to not_found
    const resume = request.headers.get("last-event-id") ?? url.searchParams.get("after");
    let after = 0;
    if (resume !== null) {
      if (!/^\d{1,15}$/u.test(resume)) throw new AgentApiError("invalid_request", "The resume position must be a non-negative integer.");
      after = optionalInteger(Number(resume), "after", 0, Number.MAX_SAFE_INTEGER) ?? 0;
    }
    const encoder = new TextEncoder();
    let closed = false;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const send = (text: string): void => { if (!closed) controller.enqueue(encoder.encode(text)); };
        const stop = (): void => { closed = true; };
        request.signal.addEventListener("abort", stop, { once: true });
        void (async () => {
          let cursor = after;
          let lastWrite = Date.now();
          let statusAt = 0;
          try {
            while (!closed) {
              let page = service.taskEventsPage(principal.userId, taskId, cursor, 500);
              if (page.expired) {
                // A stream opened before the run wrote its first event finds no log yet. With nothing delivered and the run live
                // that is "not written yet", not "expired": wait for the first event instead of ending the stream. A run that
                // never started ("unavailable": admitted while no executor was connected) or whose state is "unknown" will never
                // write one, so it is still reported at once.
                const status = cursor === 0 ? (await service.task(principal.userId, taskId)).status : null;
                if (status !== null && !isTerminalTask(status) && status !== "unavailable" && status !== "unknown") {
                  if (Date.now() - lastWrite >= AGENT_API_SSE.keepaliveMs) { send(": keepalive\n\n"); lastWrite = Date.now(); }
                  await Bun.sleep(AGENT_API_SSE.pollMs);
                  continue;
                }
                send(`event: ${AGENT_API_SSE.errorEvent}\ndata: ${JSON.stringify({ code: "events_expired" })}\n\n`); break;
              }
              // The task view is a heavier read than a log page: while idle, look for a terminal status once a second.
              if (page.events.length === 0 && Date.now() - statusAt >= AGENT_API_SSE.statusMs && (statusAt = Date.now()) > 0
                && isTerminalTask((await service.task(principal.userId, taskId)).status)) {
                // The status is read before the log: events written before it turned terminal are visible now.
                page = service.taskEventsPage(principal.userId, taskId, cursor, 500);
                if (page.events.length === 0) break;
              }
              let terminal = false;
              for (const logged of page.events) {
                const { readSeq, at, event } = logged as LoggedEvent;
                send(`id: ${readSeq}\nevent: ${AGENT_API_SSE.runEvent}\ndata: ${JSON.stringify({ readSeq, at, event })}\n\n`);
                cursor = readSeq;
                if (event.kind === "terminal") terminal = true;
              }
              if (page.events.length > 0) lastWrite = Date.now();
              if (terminal) break;
              if (page.next !== null) continue;
              if (Date.now() - lastWrite >= AGENT_API_SSE.keepaliveMs) { send(": keepalive\n\n"); lastWrite = Date.now(); }
              await Bun.sleep(AGENT_API_SSE.pollMs);
            }
          } catch {
            send(`event: ${AGENT_API_SSE.errorEvent}\ndata: ${JSON.stringify({ code: "internal_error" })}\n\n`);
          } finally {
            request.signal.removeEventListener("abort", stop);
            if (!closed) { closed = true; try { controller.close(); } catch { /* already cancelled */ } }
          }
        })();
      },
      cancel: () => { closed = true; },
    });
    return new Response(stream, {
      headers: { ...SECURITY_HEADERS, "content-type": "text/event-stream; charset=utf-8", "x-accel-buffering": "no" },
    });
  }
}

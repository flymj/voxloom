import type { PersonalToolsService } from "../accounts/personal-tools/service.ts";
import { executeAddMcpServerWithToken } from "./mcp-token-tool.ts";
import type { PersonalAgentView, PersonalAuthSessionView, PersonalTaskFilter } from "../accounts/personal-tools/http-contract.ts";
import { PersonalControlError } from "../accounts/personal-tools/control-validation.ts";
import { GET_SHARED_INSTRUCTIONS, SET_SHARED_INSTRUCTIONS, SHARED_INSTRUCTIONS_FIELD, SHARED_INSTRUCTIONS_MAX, SHARED_INSTRUCTIONS_SCOPE } from "../accounts/personal-tools/shared-instructions.ts";
import { readSettings } from "../config/settings.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import type { AgentDefinition } from "../domain.ts";
import {
  agentPayload, entryPayload, MANAGEMENT_MCP_TOOLS, OPERATOR_TOOLS, ownedAgentPayload, publishedAgentPayload, McpToolError, ok, optionalBoolean, optionalInteger, optionalString, parseAgentRef, requireRevision, requireString,
  taskPayload, teamPayload, toolError, type McpPrincipal, type ToolOutcome,
} from "./catalog.ts";
import type { McpEntryInput } from "../accounts/personal-tools/mcp-entry-store.ts";
import type { AgentTeam } from "../domain.ts";
import { featureEnabled } from "../config/features.ts";
import { executeMemoryTool, MEMORY_TOOLS } from "./memory-tools.ts";
import { gateConfirmTier } from "./confirm-tier.ts";
import { ATTENTION_TOOLS, executeAttentionTool } from "./attention-tools.ts";
import { A2A_CONTROL_TOOLS, executeA2aControlTool, type A2aAdminPort } from "./a2a-tools.ts";
import {
  executeCreateScheduleTool, executeDeleteScheduleTool, executeRunScheduleNowTool,
  executeSetScheduleEnabledTool, executeUpdateScheduleTool, listSchedulesTool,
} from "./schedule-tools.ts";
import type { FriendDesk } from "../friends/desk.ts";
import { executeAddFriend, executeAnswerFriendRequest, friendContext, FRIENDS_UNAVAILABLE, listFriends } from "./friend-tools.ts";
import type { DingTalkBotService } from "../channels/dingtalk-bots/service.ts";
import {
  CHAT_ROBOTS_UNAVAILABLE, chatRobotContext, executeAddDingTalkChatRobot, executeRemoveDingTalkChatRobot, executeSetDingTalkChatRobotAgent, listDingTalkChatRobots,
} from "./dingtalk-chat-robot-tool.ts";
import {
  executeAddDingTalkWebhookRobot, executeRemoveDingTalkWebhookRobot, executeSendDingTalkWebhookMessage, listDingTalkWebhookRobots,
} from "./dingtalk-webhook-tool.ts";
import { gateOwnerFields } from "./owner-fields.ts";
import type { PersonalMemoryService } from "../knowledge/personal-memory-service.ts";
import { executeOperatorTool, type PlatformPort } from "./operator-tools.ts";
import { AGENT_EXPORT_TOOLS, executeAgentExportTool, type AgentExportOwnerPort } from "./agent-export-tools.ts";
import { cancelTaskView, decideTaskApproval, listAgentPayloads, isTerminalTask, parseSubmitFiles, submitTask } from "./task-ops.ts";
import { executeKnowledgeJobTool, KNOWLEDGE_JOB_TOOLS, type KnowledgeJobDeps } from "./knowledge-jobs.ts";
import { canonicalStandingView, parseStandingSetArgs } from "../accounts/personal-tools/standing-approvals.ts";

/** A structured request for the owner's confirmation, rendered by the host (never model text). */
export interface ControlProposal {
  tool: string;
  args: Record<string, unknown>;
  agentId?: string;
  summary: string;
  items: Array<{ key: string; label: string; before: string; after: string }>;
  /** The owner-supplied inputs the approval must collect (host-written from the catalog's declaration; never values). */
  fields?: Array<{ name: string; label: string; secret: true; kind?: "file" }>;
  /**
   * Host-only sha256 of the target Agent's instructions and service profile at proposal time.
   * Absent when the call does not pin a definition. Never a model argument.
   */
  definitionFingerprint?: string;
}

export interface ControlContext {
  principal: McpPrincipal;
  /** Host-only: the owner approved exactly this call in the channel. Never derived from tool arguments. */
  ownerConfirmed?: true;
  /**
   * Host-only: the values the owner typed for the fields a tool declares (design D4), present only on the re-run of an approved
   * Change. Used once by the executor; never derived from tool arguments, never stored, logged or echoed.
   */
  ownerFields?: Readonly<Record<string, string>>;
  /**
   * Host-only: the definition fingerprint frozen on the proposal, present only when an approved re-run must
   * reject a real change to instructions or service profile. Never derived from tool arguments.
   */
  confirmedDefinitionFingerprint?: string;
  /** Platform port (accounts, groups, channels, settings). Wired by the root process for operator principals only. */
  platform?: PlatformPort;
  agents: {
    list(userId: string): PersonalAgentView[];
    get(userId: string, ref: { ownerAccountId: string; agentId: string }): PersonalAgentView | null;
    publicList?(userId: string): PersonalAgentView[];
    getPublic?(ref: { ownerAccountId: string; agentId: string }): PersonalAgentView | null;
    discoverPublic?(): PersonalAgentView[];
  };
  service: PersonalToolsService;
  /** The principal's own settings (tenant scope), used for read-only knowledge/MCP listings. Absent for anonymous discovery. */
  settingsPaths?: VoxLoomPaths;
  /** The engine's DingTalk conversation robots; every call names the principal's own account. Absent where the engine runs none. */
  dingtalkBots?: DingTalkBotService;
  /** Hands what an Agent asks of the owner's friends to the owner's app. Absent where the engine has no contacts. */
  friends?: FriendDesk;
  /** Sanitized model catalog of the principal's tenant. */
  models?: () => Array<Record<string, unknown>>;
  /** Trusted, owner-bound read port. Never wired for anonymous principals. */
  ownedAgents?: () => AgentDefinition[];
  /** The principal's coordinated teams, fresh, for explicit team selection. Absent means the deployment has no team port. */
  teams?: (userId: string) => AgentTeam[];
  /** Human label of a publisher account, for display-name resolution; never authority. */
  ownerLabel?: (ownerAccountId: string) => string | null;
  /** Knowledge-creation jobs (root-level store). Absent for anonymous principals. */
  knowledgeJobs?: Pick<KnowledgeJobDeps, "port" | "accounts" | "signal" | "hostFiles">;
  /** The account's personal memory (one service instance per host). Absent means the deployment has no personal memory. */
  personalMemory?: PersonalMemoryService;
  /** Host-only private-run binding: visibility for this account's memory of its currently answering Agent only. Never tool arguments or an Agent catalog grant. */
  currentMemoryAgent?: { accountId: string; ownerAccountId: string; agentId: string };
  /** The principal's own external-account connections (DWS / A1 / GitHub). Absent for anonymous principals. */
  accounts?: {
    authorize(userId: string, provider: string): Promise<PersonalAuthSessionView>;
    check(userId: string, provider: string): Promise<unknown>;
    revoke(userId: string, provider: string): Promise<unknown>;
  };
  /** The principal's own KnowledgeShares (root only). Absent where the deployment has no share service. */
  knowledgeShares?: {
    list(userId: string): unknown[];
    withdraw(userId: string, shareId: string): Promise<unknown | null>;
  };
  /** The principal's own Agent exports to the operator (root only). Absent where the deployment has no export service. */
  agentExports?: AgentExportOwnerPort;
  /** Authorized existing-KB catalog and query for the signed-in principal. */
  knowledge?: {
    list(userId: string): Promise<{ sources: unknown[]; kbs: unknown[] }>;
    query(userId: string, ref: string, question: string): Promise<{ ref: string; kbId: string; text: string }>;
  };
  /** External A2A agent import/refresh/preview and invite list/revocation port. */
  a2aAdmin?: A2aAdminPort;
  /** True only in personal host-env mode; refuses stdio MCP & localPath skill installs otherwise. */
  allowStdioMcp?: boolean;
  allowLocalSkillPath?: boolean;
  /** Loopback OAuth flow starter for personal MCP servers. */
  mcpOAuth?: {
    start: (principal: McpPrincipal, serverId: string) => Promise<{ serverId: string; authorizationUrl: string; state: string; expiresAt: number }>;
  };
}

/** Maps service control errors to the stable codes the MCP contract promises. */
export function mapControlError(error: unknown): ToolOutcome {
  if (error instanceof McpToolError) return toolError(error.code, error.message);
  if (error instanceof PersonalControlError) {
    switch (error.code) {
      case "NOT_FOUND": return toolError("not_found", "The requested object does not exist for this principal.");
      case "CONFLICT": return toolError("revision_conflict", "The object changed since the expected revision.");
      case "INVALID_INPUT": return toolError("invalid_arguments", error.message);
      case "UNAVAILABLE": return toolError("unavailable", "The service is unavailable right now.");
      case "team_unavailable": return toolError("team_unavailable", `The requested team cannot run this task: ${error.message}.`);
      case "team_selection_required": return toolError("team_selection_required", "This Agent coordinates several teams; pass teamId and teamRevision from list_teams.");
      default: return toolError("internal_error", "The operation could not be completed.");
    }
  }
  return toolError("internal_error", "The operation could not be completed.");
}

/**
 * The connect handshake is a conversation with an exclusive per-user+provider claim in the account host:
 * a begin racing another begin/check conflicts with itself. Calls are serialized per account port + user +
 * provider, and the pending step a begin returned is remembered so a check during the handshake reports
 * that step instead of a misleading revision_conflict. This weakens no authority: every call still goes
 * through the host's authorize/check/revoke; only the door's own self-races are removed.
 */
interface ConnectFlight { tail: Promise<void>; session: PersonalAuthSessionView | null }
const connectFlights = new WeakMap<object, Map<string, ConnectFlight>>();
async function serializedConnect<T>(port: object, key: string, run: (flight: ConnectFlight) => Promise<T>): Promise<T> {
  let flights = connectFlights.get(port);
  if (flights === undefined) { flights = new Map(); connectFlights.set(port, flights); }
  const map = flights;
  const flight = map.get(key) ?? { tail: Promise.resolve(), session: null };
  map.set(key, flight);
  const result = flight.tail.then(() => run(flight));
  const settled = result.then(() => undefined, () => undefined);
  flight.tail = settled;
  void settled.then(() => {
    if (map.get(key) === flight && flight.tail === settled && (flight.session === null || flight.session.expiresAt <= Date.now())) map.delete(key);
  });
  return result;
}

function serverInfo(context: ControlContext): unknown {
  return {
    server: { name: "voxloom-inbound-mcp", version: "1.0.0" },
    protocolVersion: "2024-11-05",
    principal: { userId: context.principal.userId, displayName: context.principal.displayName, preset: context.principal.preset ?? "management" },
    capabilities: context.principal.anonymous === true
      ? {
        agents: { list: true, get: true, create: false, update: false, delete: false, publish: false },
        tasks: { submit: false, get: false, list: false, events: false, reply: false, cancel: false, approve: false },
        knowledgeBases: { list: false, query: false }, mcpServers: { list: false }, entries: { list: true },
      }
      : {
        agents: context.principal.preset === "usage"
          ? { list: true, get: true, create: false, update: false, delete: false, publish: false }
          : { list: true, get: true, create: true, update: true, delete: true, publish: true },
        tasks: { submit: true, get: true, list: true, events: true, reply: true, cancel: true, approve: true },
        knowledgeBases: { list: true, query: true }, mcpServers: { list: true }, entries: { list: true },
      },
    credential: {
      kind: context.principal.anonymous === true ? "anonymous" : context.principal.guest === true ? "guest" : context.principal.worker === true ? "worker" : "mcp_token",
      expiresAt: context.principal.credentialExpiresAt ?? null,
    },
    instructions: "VoxLoom manages reusable Agents and their isolated task runs. Tool failures carry a stable `code`; revisions must be read before reply/update/approve and are never retried for you.",
  };
}

/** Best-effort display name of a standing grant's Agent for the canonical view; never authority, null when unreadable. */
function standingAgentName(context: ControlContext, userId: string, agentId: string): string | null {
  try { return context.agents.get(userId, { ownerAccountId: userId, agentId })?.name ?? null; } catch { return null; }
}

/** Executes the tools that this process owns directly (Agents listing and all task operations). */
/** A task-scoped receipt is a bearer for exactly one guest task and nothing else. */
function guestTaskActor(principal: McpPrincipal, args: Record<string, unknown>, taskId: string, service: PersonalToolsService): string {
  const receipt = optionalString(args.receipt, "receipt", 1, 128);
  if (receipt !== undefined) {
    const resolved = service.resolveGuestReceipt(receipt);
    if (resolved === null || resolved.taskId !== taskId) throw new McpToolError("not_found", "Task not found.");
    return resolved.guestId;
  }
  if (principal.anonymous === true) throw new McpToolError("auth_required", "This task needs its receipt or a personal mcp-scoped token.");
  return principal.userId;
}

export async function executeControlTool(name: string, args: Record<string, unknown>, context: ControlContext): Promise<ToolOutcome> {
  const { principal, service } = context;
  try {
    // An unauthenticated caller may discover published Agents; every other operation needs a personal token.
    if (principal.preset === "usage" && MANAGEMENT_MCP_TOOLS.has(name)) {
      return toolError("scope_required", "This operation requires a management-preset credential.");
    }
    const receiptCall = typeof args.receipt === "string"
      && ["get_task", "task_events", "list_task_artifacts", "get_task_artifact", "reply_task", "cancel_task", "revoke_task_receipt"].includes(name);
    if (principal.anonymous === true && !receiptCall && !["server_info", "list_agents", "get_agent", "list_agent_entries"].includes(name)) {
      return toolError("auth_required", "This operation needs a personal mcp-scoped token. Run `voxloom login` and connect with that profile.");
    }
    // A tool that needs a value only the owner can supply is held as a Change first so dynamic/static secret fields are always requested.
    const fieldsHeld = gateOwnerFields(name, args, context);
    if (fieldsHeld !== null) return fieldsHeld;
    // Undoable or confirmed (D3): an irreversible call from a chat or app door waits for the owner.
    const held = gateConfirmTier(name, args, context);
    if (held !== null) return held;
    switch (name) {
      case GET_SHARED_INSTRUCTIONS:
      case SET_SHARED_INSTRUCTIONS: {
        if (principal.guest === true || principal.preset !== "management" || (principal.channel !== "chat" && principal.channel !== "app")) {
          return toolError("scope_required", "Shared instructions require the owner's private management session.");
        }
        if (name === GET_SHARED_INSTRUCTIONS) {
          if (Object.keys(args).length > 0) return toolError("invalid_arguments", "get_shared_instructions takes no arguments.");
          return ok(service.sharedInstructions(principal.userId));
        }
        if (Object.keys(args).some(key => key !== "instructions" && key !== "expectedRevision")) {
          return toolError("invalid_arguments", "Pass only instructions and expectedRevision.");
        }
        const expectedRevision = requireRevision(args.expectedRevision, "expectedRevision");
        const instructions = requireString(args.instructions, "instructions", 0, SHARED_INSTRUCTIONS_MAX).replace(/\r\n?/gu, "\n").trim();
        if (!instructions.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(instructions)) {
          return toolError("invalid_arguments", "instructions must contain valid text without control characters.");
        }
        const current = service.sharedInstructions(principal.userId);
        if (current.revision !== expectedRevision) return toolError("revision_conflict", "Shared instructions changed. Read the current text and revision before proposing a new change.");
        if (context.ownerConfirmed === true) return ok(service.setSharedInstructions(principal.userId, expectedRevision, instructions));
        const proposal: ControlProposal = {
          tool: name, args: { instructions, expectedRevision }, summary: `更新账户共享指令（${SHARED_INSTRUCTIONS_SCOPE}）`,
          items: [
            { key: "scope", label: "生效范围", before: "", after: SHARED_INSTRUCTIONS_SCOPE },
            { key: SHARED_INSTRUCTIONS_FIELD, label: "账户共享指令", before: current.instructions, after: instructions || "（清空共享指令）" },
          ],
        };
        return toolError("confirmation_required", "The account owner must approve this update to shared instructions.", { proposal });
      }
      case "server_info": return ok(serverInfo(context));
      case "list_agents": return ok({ agents: listAgentPayloads(context, principal) });
      case "list_agent_entries": {
        return ok({ entries: context.service.mcpEntriesVisibleTo(principal.userId, principal.anonymous === true)
          .map(entry => entryPayload(entry, context.ownerLabel?.(entry.ownerAccountId))) });
      }
      case "publish_agent": {
        const ref = parseAgentRef(args.ref);
        if (ref === null) throw new McpToolError("invalid_arguments", "ref must be `<ownerAccountId>/<agentId>`.");
        if (ref.ownerAccountId !== principal.userId) throw new McpToolError("forbidden", "Only the Agent owner may publish it.");
        const expectedRevision = requireRevision(args.expectedRevision, "expectedRevision");
        const audience = requireString(args.audience, "audience", 1, 16);
        if (!["granted", "registered", "public"].includes(audience)) throw new McpToolError("invalid_arguments", "audience must be granted, registered or public.");
        const anonymousExecution = optionalBoolean(args.anonymousExecution, "anonymousExecution") ?? false;
        // A model-mediated call may create a `granted` entry, narrow it, or keep the owner's exposure. Widening
        // beyond that (registered/public or anonymous execution) is an owner decision made in the CLI/Console.
        const existing = context.service.mcpEntry(ref.ownerAccountId, ref.agentId);
        const audienceRank = { granted: 0, registered: 1, public: 2 } as const;
        // A first entry may be `granted`; without an entry, a wider audience is still undefined exposure.
        const previousRank = existing === null ? audienceRank.granted : audienceRank[existing.audience];
        const widensAudience = audienceRank[audience as keyof typeof audienceRank] > previousRank;
        const widensToAnonymous = anonymousExecution && !(existing?.audience === "public" && existing.anonymousExecution);
        if ((widensAudience || widensToAnonymous) && context.ownerConfirmed !== true) {
          const before = existing === null ? "granted" : existing.audience;
          const anonBefore = existing?.audience === "public" && existing.anonymousExecution;
          const name = context.ownedAgents?.().find(agent => agent.agentId === ref.agentId)?.displayName ?? ref.agentId;
          const items: ControlProposal["items"] = [];
          if (widensAudience) items.push({ key: "audience", label: "受众", before, after: audience });
          if (widensToAnonymous) items.push({ key: "anonymousExecution", label: "匿名执行", before: anonBefore ? "开启" : "关闭", after: "开启" });
          const summary = `将 Agent ${name} 的发布范围从 ${before} 扩大到 ${audience}${widensToAnonymous ? "，并开启匿名执行" : ""}`;
          const proposal: ControlProposal = { tool: "publish_agent", args: { ...args }, agentId: ref.agentId, summary, items };
          return toolError("confirmation_required",
            "Widening an entry beyond granted or enabling anonymous execution needs the owner's confirmation. Ask the owner to approve it in the app or run `voxloom my publish ...` in an interactive terminal.", { proposal });
        }
        const plugins = args.plugins === undefined ? [] : args.plugins;
        const mcp = args.mcp === undefined ? [] : args.mcp;
        if (!Array.isArray(plugins) || plugins.length > 64 || !Array.isArray(mcp) || mcp.length > 32) throw new McpToolError("invalid_arguments", "plugins or mcp exceed their bounds.");
        const knowledge = args.knowledge === undefined ? [] : args.knowledge;
        if (!Array.isArray(knowledge) || knowledge.length > 64
          || knowledge.some(item => typeof item !== "string" || item.trim() === "" || item.length > 512)) {
          throw new McpToolError("invalid_arguments", "knowledge must be an array of KB refs.");
        }
        const input = { agentId: ref.agentId, agentRevision: expectedRevision, audience, anonymousExecution,
          capabilities: { plugins, mcp }, knowledge } as McpEntryInput;
        return ok(entryPayload(await context.service.publishMcpEntry(principal.userId, input)));
      }
      case "unpublish_agent": {
        const ref = parseAgentRef(args.ref);
        if (ref === null) throw new McpToolError("invalid_arguments", "ref must be `<ownerAccountId>/<agentId>`.");
        if (ref.ownerAccountId !== principal.userId) throw new McpToolError("forbidden", "Only the Agent owner may withdraw it.");
        return ok(entryPayload(context.service.unpublishMcpEntry(principal.userId, ref.agentId, requireRevision(args.expectedRevision, "expectedRevision"))));
      }
      case "get_agent": {
        const ref = parseAgentRef(args.ref);
        if (ref === null) throw new McpToolError("invalid_arguments", "ref must be `<ownerAccountId>/<agentId>`.");
        const entry = context.service.mcpEntry(ref.ownerAccountId, ref.agentId);
        if (entry !== null && entry.enabled && context.service.mcpEntryUsable(entry, principal.userId, principal.anonymous === true).ok) {
          const agent = context.service.mcpEntryAgent(entry);
          if (agent !== null) {
            if (principal.userId === entry.ownerAccountId) return ok({ ...ownedAgentPayload(principal.userId, agent), entry: entryPayload(entry) });
            return ok(publishedAgentPayload(entry, agent, principal.userId, context.ownerLabel?.(entry.ownerAccountId), principal.guest === true));
          }
        }
        if (principal.anonymous === true) {
          const published = context.agents.getPublic?.(ref) ?? null;
          if (published !== null) return ok(agentPayload(published, "", { submitTask: false, reason: "anonymous_execution_required" }));
          return toolError("not_found", "Agent not found or not published.");
        }
        if (ref.ownerAccountId === principal.userId && context.ownedAgents !== undefined) {
          const owned = context.ownedAgents().find(agent => agent.agentId === ref.agentId);
          return owned === undefined ? toolError("not_found", "Agent not found.") : ok(ownedAgentPayload(principal.userId, owned));
        }
        const view = context.agents.get(principal.userId, ref);
        if (view !== null) return ok(agentPayload(view, principal.userId));
        const published = context.agents.getPublic?.(ref) ?? null;
        if (published !== null) return ok(agentPayload(published, principal.userId, { submitTask: false, reason: "not_granted" }));
        return toolError("not_found", "Agent not found or not available to this principal.");
      }
      case "submit_task": {
        const ref = parseAgentRef(args.agent);
        if (ref === null) throw new McpToolError("invalid_arguments", "agent must be a stable Agent reference.");
        const input = requireString(args.input, "input", 1, 64_000);
        const idempotencyKey = requireString(args.idempotencyKey, "idempotencyKey", 1, 200);
        const teamId = optionalString(args.teamId, "teamId", 1, 128);
        const teamRevision = args.teamRevision === undefined ? undefined : requireRevision(args.teamRevision, "teamRevision");
        if ((teamId === undefined) !== (teamRevision === undefined)) {
          throw new McpToolError("invalid_arguments", "teamId and teamRevision must be given together.");
        }
        const team = teamId === undefined ? undefined : { teamId, revision: teamRevision! };
        const uploads = parseSubmitFiles(args.files);
        if (uploads.length > 0 && (principal.anonymous === true || principal.guest === true)) {
          return toolError("auth_required", "Attachments require a personal mcp-scoped token.");
        }
        if (team !== undefined && !featureEnabled("teams")) return toolError("team_unavailable", "Teams are not enabled in this build.");
        return ok(taskPayload(await submitTask(service, context.agents, principal, { ref, input, idempotencyKey, ...(team === undefined ? {} : { team }), uploads })));
      }
      case "get_task": {
        const taskId = requireString(args.taskId, "taskId", 1, 128);
        const waitSeconds = optionalInteger(args.waitSeconds, "waitSeconds", 0, 60);
        const afterRevision = optionalInteger(args.afterRevision, "afterRevision", 1, Number.MAX_SAFE_INTEGER);
        const actor = guestTaskActor(principal, args, taskId, service);
        const started = Date.now();
        let task = await service.task(actor, taskId);
        if (waitSeconds === undefined) return ok(taskPayload(task));
        while (waitSeconds > 0 && !isTerminalTask(task.status) && !(afterRevision !== undefined && task.request.revision !== afterRevision)
          && Date.now() - started < waitSeconds * 1000) {
          await Bun.sleep(500);
          task = await service.task(actor, taskId);
        }
        const done = isTerminalTask(task.status) || (afterRevision !== undefined && task.request.revision !== afterRevision);
        return ok({ ...taskPayload(task), waited: Date.now() - started, timedOut: waitSeconds > 0 && !done });
      }
      case "list_tasks": {
        const limit = optionalInteger(args.limit, "limit", 1, 100) ?? 20;
        const filter = args.filter === undefined ? "all" : requireString(args.filter, "filter", 1, 16);
        if (!["all", "attention", "running", "done"].includes(filter)) throw new McpToolError("invalid_arguments", "filter must be all, attention, running or done.");
        const teamId = optionalString(args.teamId, "teamId", 1, 128);
        const tasks = await service.tasks(principal.userId, limit, filter as PersonalTaskFilter, teamId);
        return ok({ tasks: tasks.map(taskPayload) });
      }
      case "task_events": {
        const taskId = requireString(args.taskId, "taskId", 1, 128);
        const after = optionalInteger(args.after, "after", 0, Number.MAX_SAFE_INTEGER) ?? 0;
        const limit = optionalInteger(args.limit, "limit", 1, 500) ?? 100;
        const actor = guestTaskActor(principal, args, taskId, service);
        await service.task(actor, taskId); // ownership, mapped to not_found
        const waitSeconds = optionalInteger(args.waitSeconds, "waitSeconds", 0, 60);
        const started = Date.now();
        let page = service.taskEventsPage(actor, taskId, after, limit);
        if (waitSeconds === undefined) return ok({ events: page.events, next: page.next, expired: page.expired });
        let terminal = false;
        while (waitSeconds > 0 && page.events.length === 0 && !(terminal = isTerminalTask((await service.task(actor, taskId)).status))
          && Date.now() - started < waitSeconds * 1000) {
          await Bun.sleep(500);
          page = service.taskEventsPage(actor, taskId, after, limit);
        }
        if (page.events.length === 0 && waitSeconds > 0) page = service.taskEventsPage(actor, taskId, after, limit);
        return ok({ events: page.events, next: page.next, expired: page.expired, waited: Date.now() - started, timedOut: waitSeconds > 0 && page.events.length === 0 && !terminal });
      }
      case "list_task_artifacts": {
        const taskId = requireString(args.taskId, "taskId", 1, 128);
        const detail = await service.collaboration(guestTaskActor(principal, args, taskId, service), taskId);
        return ok({ taskId, artifacts: detail.artifacts.map(artifact => ({
          artifactId: artifact.artifactId, revisionId: artifact.revisionId, kind: artifact.kind, name: artifact.name,
          description: artifact.description, mediaType: artifact.mediaType, sizeBytes: artifact.sizeBytes, state: artifact.state,
          origin: artifact.origin, createdAt: artifact.createdAt,
        })) });
      }
      case "get_task_artifact": {
        const taskId = requireString(args.taskId, "taskId", 1, 128);
        const revisionId = requireString(args.revisionId, "revisionId", 1, 128);
        const file = await service.artifactDownload(guestTaskActor(principal, args, taskId, service), taskId, revisionId);
        if (file.bytes.byteLength > 1_048_576) return toolError("payload_too_large", "The artifact is larger than the 1 MiB MCP transfer limit.");
        const mediaType = file.mediaType.toLowerCase();
        const textLike = mediaType.startsWith("text/") || mediaType.includes("+json") || mediaType.includes("+xml")
          || /^application\/(?:json|xml)(?:[;]|$)/u.test(mediaType);
        let encoding: "utf8" | "base64" = "base64";
        let content: string;
        try {
          content = textLike ? new TextDecoder("utf-8", { fatal: true }).decode(file.bytes) : Buffer.from(file.bytes).toString("base64");
          if (textLike) encoding = "utf8";
        } catch {
          content = Buffer.from(file.bytes).toString("base64");
          encoding = "base64";
        }
        return ok({ taskId, revisionId, name: file.name, mediaType: file.mediaType, sizeBytes: file.bytes.byteLength, encoding, content });
      }
      case "reply_task": {
        const taskId = requireString(args.taskId, "taskId", 1, 128);
        const expectedRevision = requireRevision(args.expectedRevision, "expectedRevision");
        const message = requireString(args.message, "message", 1, 4_000);
        return ok(taskPayload(await service.replyTask(guestTaskActor(principal, args, taskId, service), taskId, expectedRevision, message)));
      }
      case "revoke_task_receipt": {
        const receipt = requireString(args.receipt, "receipt", 1, 128);
        const revoked = service.revokeGuestReceipt(receipt);
        if (revoked === null) return toolError("not_found", "Receipt not found or already revoked.");
        return ok({ revoked: true, taskId: revoked.taskId, alreadyRevoked: revoked.alreadyRevoked });
      }
      case "cancel_task": {
        const taskId = requireString(args.taskId, "taskId", 1, 128);
        const actor = guestTaskActor(principal, args, taskId, service);
        return ok(taskPayload(await cancelTaskView(service, actor, taskId)));
      }
      case "approve_task": {
        const taskId = requireString(args.taskId, "taskId", 1, 128);
        const expectedRevision = requireRevision(args.expectedRevision, "expectedRevision");
        const approvalId = requireString(args.approvalId, "approvalId", 1, 200);
        // Never default an approval: an omitted decision is not consent.
        const decision = requireString(args.decision, "decision", 1, 16);
        if (decision !== "approve" && decision !== "reject") throw new McpToolError("invalid_arguments", "decision must be approve or reject.");
        return ok(taskPayload(await decideTaskApproval(service, principal.userId, taskId, approvalId, expectedRevision, decision)));
      }
      case "control_loop": {
        if (principal.anonymous === true || principal.guest === true) return toolError("auth_required", "Continuous tasks require a personal mcp-scoped token.");
        const loopId = requireString(args.loopId, "loopId", 1, 128);
        const expectedRevision = requireRevision(args.expectedRevision, "expectedRevision");
        const action = requireString(args.action, "action", 1, 16);
        if (!["pause", "resume", "stop"].includes(action)) throw new McpToolError("invalid_arguments", "action must be pause, resume or stop.");
        return ok(await service.controlLoop(principal.userId, loopId, expectedRevision, action as "pause" | "resume" | "stop"));
      }
      case "list_loops": {
        if (principal.anonymous === true || principal.guest === true) return toolError("auth_required", "Continuous tasks require a personal mcp-scoped token.");
        return ok({ loops: service.listLoops(principal.userId) });
      }
      case "list_teams": {
        if (principal.anonymous === true || principal.guest === true) return toolError("auth_required", "Teams require a personal mcp-scoped token.");
        if (!featureEnabled("teams")) return toolError("unavailable", "Teams are not enabled in this build.");
        if (context.teams === undefined) return toolError("unavailable", "Team listing is unavailable in this deployment.");
        return ok({ teams: context.teams(principal.userId).map(teamPayload) });
      }
      case "check_team": {
        if (principal.anonymous === true || principal.guest === true) return toolError("auth_required", "Teams require a personal mcp-scoped token.");
        if (!featureEnabled("teams")) return toolError("unavailable", "Teams are not enabled in this build.");
        const teamId = requireString(args.teamId, "teamId", 1, 128);
        return ok(await service.checkTeam(principal.userId, teamId));
      }
      case "list_schedules": {
        if (principal.anonymous === true || principal.guest === true) return toolError("auth_required", "Schedules require a personal mcp-scoped token.");
        return listSchedulesTool(args, principal, service);
      }
      case "create_schedule": {
        if (principal.anonymous === true || principal.guest === true) return toolError("auth_required", "Schedules require a personal mcp-scoped token.");
        return executeCreateScheduleTool(args, context);
      }
      case "update_schedule": {
        if (principal.anonymous === true || principal.guest === true) return toolError("auth_required", "Schedules require a personal mcp-scoped token.");
        return executeUpdateScheduleTool(args, principal, service);
      }
      case "pause_schedule": {
        if (principal.anonymous === true || principal.guest === true) return toolError("auth_required", "Schedules require a personal mcp-scoped token.");
        return executeSetScheduleEnabledTool(args, false, principal, service);
      }
      case "resume_schedule": {
        if (principal.anonymous === true || principal.guest === true) return toolError("auth_required", "Schedules require a personal mcp-scoped token.");
        return executeSetScheduleEnabledTool(args, true, principal, service);
      }
      case "delete_schedule": {
        if (principal.anonymous === true || principal.guest === true) return toolError("auth_required", "Schedules require a personal mcp-scoped token.");
        return executeDeleteScheduleTool(args, principal, service);
      }
      case "run_schedule_now": {
        if (principal.anonymous === true || principal.guest === true) return toolError("auth_required", "Schedules require a personal mcp-scoped token.");
        return await executeRunScheduleNowTool(args, principal, service);
      }
      case "list_agent_runs": {
        if (principal.anonymous === true || principal.guest === true) return toolError("auth_required", "Agent runs require a personal mcp-scoped token.");
        const agentId = optionalString(args.agentId, "agentId", 1, 200);
        const limit = optionalInteger(args.limit, "limit", 1, 50) ?? 20;
        const status = args.status === undefined ? "all" : requireString(args.status, "status", 1, 16);
        if (!["all", "attention", "running", "done"].includes(status)) {
          throw new McpToolError("invalid_arguments", "status must be all, attention, running, or done.");
        }
        return ok({ runs: await service.listAgentRuns(principal.userId, { ...(agentId === undefined ? {} : { agentId }), limit, filter: status as PersonalTaskFilter }) });
      }
      case "get_run_summary": {
        if (principal.anonymous === true || principal.guest === true) return toolError("auth_required", "Run summaries require a personal mcp-scoped token.");
        const taskId = requireString(args.taskId, "taskId", 1, 128);
        return ok(await service.getRunSummary(principal.userId, taskId));
      }
      case "test_agent": {
        if (principal.anonymous === true || principal.guest === true) return toolError("auth_required", "Testing an Agent requires a personal mcp-scoped token.");
        const ref = parseAgentRef(args.ref);
        if (ref === null) throw new McpToolError("invalid_arguments", "ref must be `<ownerAccountId>/<agentId>`.");
        if (ref.ownerAccountId !== principal.userId) return toolError("not_found", "Agent not found or not owned by this principal.");
        const input = requireString(args.input, "input", 1, 16_000);
        const waitSeconds = optionalInteger(args.waitSeconds, "waitSeconds", 1, 60) ?? 20;
        const result = await service.runAgentDryRunTest(principal.userId, ref, input, waitSeconds);
        return ok({
          status: result.status,
          taskId: result.taskId,
          agentRef: result.agentRef,
          summary: result.summary,
          ...(result.question === null ? {} : { question: result.question }),
          blockedWrites: result.blockedWrites,
          blocked_writes: result.blockedWrites,
          timedOut: result.timedOut,
        });
      }
      case "list_models": {
        if (context.models === undefined) return toolError("unavailable", "The model catalog is unavailable.");
        return ok({ models: context.models() });
      }
      case "list_knowledge_bases": {
        if (context.settingsPaths === undefined) return toolError("auth_required", "Knowledge bases require a personal mcp-scoped token.");
        if (context.knowledge !== undefined) return ok(await context.knowledge.list(principal.userId));
        const sources = readSettings(context.settingsPaths).mcpServers
          .filter(server => server.transport === "streamable-http" && server.profile === "knowloom")
          .map(server => ({ sourceId: server.serverId, label: server.label, available: true }));
        return ok({ sources, kbs: [] });
      }
      case "query_knowledge": {
        if (context.knowledge === undefined) return toolError("unavailable", "Authorized knowledge query is unavailable in this deployment.");
        const ref = requireString(args.ref, "ref", 1, 512);
        const question = requireString(args.question, "question", 1, 8_000);
        try { return ok(await context.knowledge.query(principal.userId, ref, question)); }
        catch { return toolError("not_found", "Knowledge base not found, not visible, or unavailable."); }
      }
      case "list_knowledge_shares": {
        if (principal.guest === true || principal.userId === "") return toolError("auth_required", "Knowledge shares require a personal mcp-scoped token.");
        if (context.knowledgeShares === undefined) return toolError("unavailable", "Knowledge sharing is unavailable in this deployment.");
        return ok({ shares: context.knowledgeShares.list(principal.userId) });
      }
      case "withdraw_knowledge_share": {
        if (principal.guest === true || principal.userId === "") return toolError("auth_required", "Knowledge shares require a personal mcp-scoped token.");
        if (context.knowledgeShares === undefined) return toolError("unavailable", "Knowledge sharing is unavailable in this deployment.");
        const shareId = requireString(args.shareId, "shareId", 1, 64);
        const share = await context.knowledgeShares.withdraw(principal.userId, shareId);
        if (share === null) return toolError("not_found", "Knowledge share not found.");
        return ok({ share });
      }
      case "test_mcp_server": {
        if (context.settingsPaths === undefined) return toolError("auth_required", "MCP servers require a personal mcp-scoped token.");
        const serverId = requireString(args.serverId, "serverId", 1, 128);
        return ok(await service.testMcpServer(principal.userId, serverId));
      }
      case "add_mcp_server_with_headers": {
        if (principal.guest === true) return toolError("scope_required", "Adding an MCP server requires a management-preset credential.");
        if (context.ownerConfirmed !== true || context.ownerFields === undefined) return toolError("fields_required", "This operation needs a value only the owner can supply; finish it in the app.");
        const { executeAddMcpServerWithHeaders } = await import("./mcp-chat-tools.ts");
        return executeAddMcpServerWithHeaders(args, context.ownerFields, input => service.addMcpServer(principal.userId, input));
      }
      case "add_stdio_mcp_server": {
        if (principal.guest === true) return toolError("scope_required", "Adding an MCP server requires a management-preset credential.");
        if (context.allowStdioMcp !== true) return toolError("unavailable", "Local stdio MCP servers are only available in personal host-env mode.");
        const { executeAddStdioMcpServer } = await import("./mcp-chat-tools.ts");
        return executeAddStdioMcpServer(args, context.ownerFields, input => service.addStdioMcpServer(principal.userId, input));
      }
      case "rotate_mcp_server_credentials": {
        if (principal.guest === true) return toolError("scope_required", "Rotating MCP credentials requires a management-preset credential.");
        if (context.ownerConfirmed !== true || context.ownerFields === undefined) return toolError("fields_required", "This operation needs a value only the owner can supply; finish it in the app.");
        const { executeRotateMcpServerCredentials } = await import("./mcp-rotate-tool.ts");
        return executeRotateMcpServerCredentials(args, context.ownerFields, context);
      }
      case "add_oauth_mcp_server": {
        if (principal.guest === true) return toolError("scope_required", "Adding an MCP server requires a management-preset credential.");
        const { checkAddOAuthMcpArgs } = await import("./mcp-chat-tools.ts");
        const checked = checkAddOAuthMcpArgs(args);
        if (!checked.ok) return checked.error;
        const v = checked.value;
        service.addMcpServer(principal.userId, {
          serverId: v.serverId,
          label: v.label,
          url: v.url,
          auth: {
            kind: "oauth",
            ...(v.clientId === undefined ? {} : { clientId: v.clientId }),
            ...(v.scopes === undefined ? {} : { scopes: v.scopes }),
            ...(v.resource === undefined ? {} : { resource: v.resource }),
            ...(v.authorizationServer === undefined ? {} : { authorizationServer: v.authorizationServer }),
          },
          readOnly: v.readOnly,
          allowPrivate: v.allowPrivate,
          ...(v.timeoutMs === undefined ? {} : { timeoutMs: v.timeoutMs }),
          ack: [...(!v.readOnly ? ["write"] : []), ...(v.allowPrivate ? ["private"] : [])],
        });
        return ok({
          serverId: v.serverId, label: v.label, readOnly: v.readOnly, auth: "oauth",
          next: "Call start_mcp_oauth for browser OAuth login, then mount it on an Agent with update_agent mcpServers.",
        });
      }
      case "start_mcp_oauth": {
        if (principal.guest === true || principal.userId === "") return toolError("scope_required", "Starting MCP OAuth requires a management-preset credential.");
        const serverId = requireString(args.serverId, "serverId", 1, 128);
        if (context.mcpOAuth === undefined) return toolError("unavailable", "MCP OAuth is unavailable on this surface.");
        const started = await context.mcpOAuth.start(principal, serverId);
        return ok({
          ...started,
          instructions: "Open authorizationUrl in a browser to complete OAuth sign-in; completion is detected automatically via localhost callback.",
        });
      }
      case "update_mcp_server": {
        if (principal.guest === true) return toolError("scope_required", "Updating an MCP server requires a management-preset credential.");
        const { checkUpdateMcpArgs } = await import("./mcp-chat-tools.ts");
        const checked = checkUpdateMcpArgs(args);
        if (!checked.ok) return checked.error;
        const updated = service.updateMcpServerSettings(principal.userId, checked.value);
        return ok({
          serverId: updated.serverId, label: updated.label, transport: updated.transport,
          readOnly: updated.readOnly, trusted: updated.trusted, timeoutMs: updated.timeoutMs, tools: updated.tools ?? null,
        });
      }
      case "add_mcp_server": {
        if (principal.guest === true) return toolError("scope_required", "Adding an MCP server requires a management-preset credential.");
        const serverId = requireString(args.serverId, "serverId", 1, 128);
        const label = requireString(args.label, "label", 1, 200);
        const url = requireString(args.url, "url", 1, 2048);
        const readOnly = optionalBoolean(args.readOnly, "readOnly") ?? true;
        const allowPrivate = optionalBoolean(args.allowPrivate, "allowPrivate") ?? false;
        if ((!readOnly || allowPrivate) && context.ownerConfirmed !== true) {
          const items: ControlProposal["items"] = [];
          if (!readOnly) items.push({ key: "readOnly", label: "写权限", before: "只读", after: "可写" });
          if (allowPrivate) items.push({ key: "allowPrivate", label: "内网地址", before: "不允许", after: "允许" });
          const what = [...(!readOnly ? ["开启写权限"] : []), ...(allowPrivate ? ["允许内网地址"] : [])].join(" / ");
          const proposal: ControlProposal = { tool: "add_mcp_server", args: { ...args }, summary: `为 MCP 服务 ${label} ${what}`, items };
          return toolError("confirmation_required",
            "Write access or a private address for an MCP server needs the owner's confirmation. Ask the owner to approve it in chat, or use the CLI with --ack.", { proposal });
        }
        service.addMcpServer(principal.userId, { serverId, label, url, readOnly, allowPrivate,
          ack: [...(!readOnly ? ["write"] : []), ...(allowPrivate ? ["private"] : [])] });
        return ok({ serverId, label, readOnly });
      }
      case "add_mcp_server_with_token": {
        if (principal.guest === true) return toolError("scope_required", "Adding an MCP server requires a management-preset credential.");
        // The door rule (gateOwnerFields) has already held a call without the owner's approval and token as a Change.
        if (context.ownerConfirmed !== true || context.ownerFields === undefined) return toolError("fields_required", "This operation needs a value only the owner can supply; finish it in the app.");
        return executeAddMcpServerWithToken(args, context.ownerFields, input => service.addMcpServer(principal.userId, input));
      }
      case "add_dingtalk_webhook_robot":
      case "list_dingtalk_webhook_robots":
      case "send_dingtalk_webhook_message":
      case "remove_dingtalk_webhook_robot": {
        if (principal.guest === true || principal.anonymous === true) return toolError("scope_required", "DingTalk push robots require a management-preset credential.");
        if (context.settingsPaths === undefined) return toolError("auth_required", "DingTalk push robots need a personal account.");
        if (name === "list_dingtalk_webhook_robots") return listDingTalkWebhookRobots(context.settingsPaths);
        if (context.ownerConfirmed !== true) return toolError("confirmation_required", "This needs the owner's approval; finish it in the app.");
        if (name === "send_dingtalk_webhook_message") return await executeSendDingTalkWebhookMessage(args, context.settingsPaths);
        if (name === "remove_dingtalk_webhook_robot") return executeRemoveDingTalkWebhookRobot(args, context.settingsPaths);
        if (context.ownerFields === undefined) return toolError("fields_required", "This operation needs values only the owner can supply; finish it in the app.");
        return await executeAddDingTalkWebhookRobot(args, context.ownerFields, context.settingsPaths);
      }
      case "add_dingtalk_chat_robot":
      case "list_dingtalk_chat_robots":
      case "set_dingtalk_chat_robot_agent":
      case "remove_dingtalk_chat_robot": {
        if (principal.guest === true || principal.anonymous === true) return toolError("scope_required", "DingTalk conversation robots require a management-preset credential.");
        const robots = chatRobotContext(context);
        if (robots === null) return CHAT_ROBOTS_UNAVAILABLE;
        if (name === "list_dingtalk_chat_robots") return listDingTalkChatRobots(robots);
        if (context.ownerConfirmed !== true) return toolError("confirmation_required", "This needs the owner's approval; finish it in the app.");
        if (name === "set_dingtalk_chat_robot_agent") return executeSetDingTalkChatRobotAgent(args, robots);
        if (name === "remove_dingtalk_chat_robot") return await executeRemoveDingTalkChatRobot(args, robots);
        if (context.ownerFields === undefined) return toolError("fields_required", "This operation needs values only the owner can supply; finish it in the app.");
        return await executeAddDingTalkChatRobot(args, context.ownerFields, robots);
      }
      case "add_friend":
      case "list_friends":
      case "answer_friend_request": {
        if (principal.guest === true || principal.anonymous === true) return toolError("scope_required", "Friends require a management-preset credential.");
        const friends = friendContext(context);
        if (friends === null) return FRIENDS_UNAVAILABLE;
        if (name === "list_friends") return await listFriends(friends);
        if (context.ownerConfirmed !== true) return toolError("confirmation_required", "This needs the owner's approval; finish it in the app.");
        return name === "add_friend" ? await executeAddFriend(args, friends) : await executeAnswerFriendRequest(args, friends);
      }
      case "remove_mcp_server": {
        if (principal.guest === true) return toolError("scope_required", "Removing an MCP server requires a management-preset credential.");
        const serverId = requireString(args.serverId, "serverId", 1, 128);
        service.removeMcpServer(principal.userId, serverId);
        return ok({ serverId, removed: true });
      }
      case "list_mcp_servers": {
        if (context.settingsPaths === undefined) return toolError("auth_required", "MCP servers require a personal mcp-scoped token.");
        const servers = readSettings(context.settingsPaths).mcpServers
          .filter(server => server.transport !== "streamable-http" || server.profile !== "knowloom")
          .map(server => ({ serverId: server.serverId, label: server.label, transport: server.transport, readOnly: server.readOnly }));
        return ok({ servers });
      }
      case "connect_account": {
        if (principal.guest === true || principal.userId === "") return toolError("auth_required", "Connecting an account requires a personal mcp-scoped token.");
        if (context.accounts === undefined) return toolError("unavailable", "Account connections are unavailable in this deployment.");
        const accounts = context.accounts;
        const provider = requireString(args.provider, "provider", 1, 16);
        if (provider !== "dws" && provider !== "a1" && provider !== "github") throw new McpToolError("invalid_arguments", "provider must be dws, a1 or github.");
        const action = requireString(args.action, "action", 1, 16);
        if (action !== "begin" && action !== "check" && action !== "revoke") throw new McpToolError("invalid_arguments", "action must be begin, check or revoke.");
        return await serializedConnect(accounts, `${principal.userId}\u0000${provider}`, async flight => {
          if (action === "begin") {
            // The host's authorize is idempotent: it returns the existing active session (the same pending step).
            const view = await accounts.authorize(principal.userId, provider);
            flight.session = view.status === "starting" || view.status === "awaiting_user" || view.status === "verifying" ? view : null;
            return ok({ provider, action, sessionId: view.sessionId, status: view.status, expiresAt: view.expiresAt, step: view.step, errorCode: view.errorCode,
              instruction: "Relay the step's URL and code to the user verbatim, ask them to finish it, then call connect_account check." });
          }
          if (action === "revoke") {
            const view = await accounts.revoke(principal.userId, provider) as { state?: unknown; checkedAt?: unknown; identity?: { displayName?: unknown } | null };
            flight.session = null;
            return ok({ provider, action, state: view.state ?? null, checkedAt: view.checkedAt ?? null,
              ...(view.identity != null && typeof view.identity.displayName === "string" ? { identity: view.identity.displayName } : {}) });
          }
          try {
            const view = await accounts.check(principal.userId, provider) as { state?: unknown; checkedAt?: unknown; identity?: { displayName?: unknown } | null };
            flight.session = null;
            return ok({ provider, action, state: view.state ?? null, checkedAt: view.checkedAt ?? null,
              ...(view.identity != null && typeof view.identity.displayName === "string" ? { identity: view.identity.displayName } : {}) });
          } catch (error) {
            if (error instanceof PersonalControlError && error.code === "CONFLICT") {
              const pending = flight.session;
              if (pending !== null && pending.expiresAt > Date.now()) {
                // The handshake this door started is still waiting for the user; that is not a revision conflict.
                return ok({ provider, action, state: "pending", sessionId: pending.sessionId, expiresAt: pending.expiresAt, step: pending.step,
                  instruction: "The user has not finished the connection step yet. Relay the step's URL and code again if needed, then call connect_account check once they finish." });
              }
              throw new McpToolError("revision_conflict", "The account connection changed during the handshake. Refresh it: call connect_account with action begin (idempotent, returns the current pending step), then action check.");
            }
            throw error;
          }
        });
      }
      // Standing approvals (design D5): the owner's Settings door, in the canonical Flybots shapes. Management preset only
      // (the usage preset was refused above); a grant is scoped to the principal's own account and carries no arguments or secrets.
      case "list_standing_approvals": {
        if (principal.guest === true) return toolError("scope_required", "Standing approvals require a management-preset credential.");
        if (Object.keys(args).length > 0) return toolError("invalid_arguments", "list_standing_approvals takes no arguments.");
        return ok({ approvals: service.standingApprovals(principal.userId).map(view => canonicalStandingView(view, standingAgentName(context, principal.userId, view.agentId))) });
      }
      case "set_standing_approval": {
        if (principal.guest === true) return toolError("scope_required", "Standing approvals require a management-preset credential.");
        const parsed = parseStandingSetArgs(args, principal.userId);
        if (!parsed.ok) return toolError(parsed.code, parsed.message);
        const view = service.setStandingApproval(principal.userId, { agentId: parsed.agentId, tool: parsed.tool, ...(parsed.ttlMs === undefined ? {} : { ttlMs: parsed.ttlMs }) });
        return ok({ approval: canonicalStandingView(view, standingAgentName(context, principal.userId, view.agentId)) });
      }
      case "revoke_standing_approval": {
        if (principal.guest === true) return toolError("scope_required", "Standing approvals require a management-preset credential.");
        const approvalId = requireString(args.approvalId, "approvalId", 1, 128);
        if (!service.revokeStandingApproval(principal.userId, approvalId)) return toolError("not_found", "Standing approval not found.");
        return ok({ revoked: true, approvalId });
      }
      case "propose_channel_bind": {
        if (principal.anonymous === true || principal.guest === true) return toolError("auth_required", "Channel binding requires a personal mcp-scoped token.");
        const connectionId = requireString(args.connectionId, "connectionId", 1, 512);
        const conversationId = requireString(args.conversationId, "conversationId", 1, 512);
        const ref = parseAgentRef(args.agentRef);
        if (ref === null) throw new McpToolError("invalid_arguments", "agentRef must be `<ownerAccountId>/<agentId>`.");
        // Only the owner's own Agent; a foreign ref is refused (the gate refuses it too on the chat/app door).
        if (ref.ownerAccountId !== principal.userId) return toolError("forbidden", "Only the owner's own Agent can be bound to a conversation.");
        // The bind applies ONLY on the owner-approved re-run. `ownerConfirmed` is host-only, never read from arguments,
        // so a model cannot bypass the card by passing it. On any door without approval the call is held, never applied.
        if (context.ownerConfirmed !== true) {
          return toolError("confirmation_required", "Binding a conversation to an Agent needs the owner's approval. It is applied after they approve; do not repeat the call.");
        }
        return ok(service.bindChannelConversation(principal.userId, { connectionId, conversationId, agentId: ref.agentId }));
      }
      default:
        if (OPERATOR_TOOLS.has(name)) {
          if (principal.guest === true) return toolError("auth_required", "Operator tools require a personal mcp-scoped token.");
          return await executeOperatorTool(name, args, principal, context.platform, {
            ...(context.ownerConfirmed === true ? { ownerConfirmed: true as const } : {}), ...(context.ownerFields === undefined ? {} : { ownerFields: context.ownerFields }),
          });
        }
        if (AGENT_EXPORT_TOOLS.has(name)) return await executeAgentExportTool(name, args, principal, context.agentExports, context.ownerConfirmed === true);
        if (A2A_CONTROL_TOOLS.has(name)) {
          return await executeA2aControlTool(name, args, principal, context.a2aAdmin, {
            ...(context.ownerConfirmed === true ? { ownerConfirmed: true as const } : {}),
            ...(context.ownerFields === undefined ? {} : { ownerFields: context.ownerFields }),
          });
        }
        if (MEMORY_TOOLS.has(name)) return executeMemoryTool(name, args, context);
        if (ATTENTION_TOOLS.has(name)) return executeAttentionTool(name, args, context);
        if (KNOWLEDGE_JOB_TOOLS.has(name)) {
          if (principal.guest === true) return toolError("auth_required", "Knowledge jobs require a personal mcp-scoped token.");
          if (context.knowledgeJobs === undefined) return toolError("unavailable", "Knowledge base creation is unavailable in this deployment.");
          return await executeKnowledgeJobTool(name, args, principal, context.knowledgeJobs);
        }
        return toolError("unknown_tool", `Unknown tool: ${name}`);
    }
  } catch (error) {
    return mapControlError(error);
  }
}

/** Former names, kept so existing importers keep working. */
export type InboundToolContext = ControlContext;
export const executeInboundTool = executeControlTool;

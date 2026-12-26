/**
 * Platform-scope control tools (`voxloom_operator`): accounts, groups, channels, platform conversations and platform
 * settings. Only a principal the host marked `operator` reaches them, and only the root process holds the
 * {@link PlatformPort}. Widening or destructive calls answer with a host-built proposal unless the owner already
 * confirmed this exact call in the channel (`context.ownerConfirmed`, never an argument).
 */
import type { AccountStore } from "../accounts/store.ts";
import { AccountError } from "../accounts/store.ts";
import type { AdminService } from "../admin/admin-service.ts";
import { AdminRevisionConflictError } from "../admin/admin-service.ts";
import { enabledFeatures } from "../config/features.ts";
import { readAccountIntegrationSettings, writeAccountIntegrationSettings } from "../config/account-integrations.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import type { VoxLoomSettings } from "../config/settings.ts";
import {
  McpToolError, ok, optionalBoolean, optionalString, parseAgentRef, requireRevision, requireString, toolError, type ControlPrincipal, type ToolOutcome,
} from "./catalog.ts";
import type { ControlProposal } from "./execute.ts";
import { executeAddModelProvider, executeRemoveModelProvider, executeRotateModelProviderKey, executeUpdateModelProvider } from "./model-provider-tool.ts";
import {
  executeAddImagegenProvider,
  executeRemoveImagegenProvider,
  executeRotateImagegenProviderKey,
  executeSetDefaultImagegen,
  executeUpdateImagegenProvider,
} from "./imagegen-provider-tool.ts";
import type {
  DefaultImagegenProvision,
  ImagegenAdapterKind,
  ImagegenProviderProvisionDTO,
  ImagegenQuality,
} from "../config/imagegen-provisions.ts";
import { connectTOne } from "./t-one-model-provider.ts";
import { mapAgentExportError } from "./agent-export-tools.ts";
import type { DeclaredReasoning } from "../config/reasoning-declaration.ts";
import type { DeclaredModelCapabilities } from "../config/capability-declaration.ts";
import type { AgentExportState } from "../agents/agent-export-store.ts";
import type { AgentExportView, AgentImportResult } from "../agents/agent-export.ts";

export interface DefaultModelSelection { providerId: string; model: string }
export type DefaultModelResult = { ok: true } | { ok: false; code: string; message: string };

/** What the root process lends to operator tools; assembled by the console server for operator principals only. */
export interface PlatformPort {
  accounts: AccountStore;
  admin: AdminService;
  paths: VoxLoomPaths;
  provisionsRoot: string;
  /** Whether `<owner>/<agent>` is an existing local Agent of an enabled account (the group-grant check of the operator API). */
  catalogHas(ref: { ownerAccountId: string; agentId: string }): boolean;
  /** Side effects of disabling an account (revoke the model proxy token, knowledge reconcile); called before the row changes. */
  onAccountDisabled(userId: string): void;
  onGroupMembersChanged(groupId: string): void;
  readSettings(): VoxLoomSettings;
  writeSettings(patch: {
    operatorAccounts?: string[];
    webAccessEnabled?: boolean;
    gitHosts?: string[];
    skillSourceHosts?: string[];
    workspaceWriteWithoutSandbox?: boolean;
  }): VoxLoomSettings;
  /** The platform default model, or null. */
  defaultModel(): DefaultModelSelection | null;
  /** Sets (or clears with null) the platform default model under the provisions lock. */
  setDefaultModel(selection: DefaultModelSelection | null): Promise<DefaultModelResult>;
  /** The provisioned provider with this id (label and registered models; never its endpoint or key), or null. */
  modelProvider?(providerId: string): { label: string; models: string[] } | null;
  modelProviderDetail?(providerId: string): {
    providerId: string; label: string; baseUrl: string;
    apiFormat: "openai" | "openai-responses" | "anthropic";
    apiKeyConfigured: boolean; models: string[]; sharedModels: string[]; revision: number;
  } | null;
  /**
   * Adds or updates one provider provision, shares all its models and, when no default model is effective, makes the first model the
   * default: the provisions core the CLI and Console use, under the provisions lock. `apiKey` is the owner's; it is written to the
   * provisions store like any other provider key and returned nowhere.
   */
  addModelProvider(input: { providerId: string; label: string; baseUrl: string; apiFormat: "openai" | "openai-responses" | "anthropic"; models: string[]; reasoning?: DeclaredReasoning; modelCapabilities?: DeclaredModelCapabilities; apiKey: string }, options?: { initialOnly: true }): Promise<
    { ok: true; created: boolean; defaultModel: DefaultModelSelection | null; defaultModelSet: boolean; restartRequired: boolean;
      /** When the executor starts using the provider: "immediate" (replaced within seconds, nothing is running), "deferred" (replaced once running tasks finish: `executorBusy` counts them; tasks parked on a question do not delay it), "restart_required" (the operator restarts it). Absent: unknown, treated as `restartRequired`. */
      executorRefresh?: "immediate" | "deferred" | "restart_required"; executorBusy?: { liveRuns: number } } | { ok: false; code: string; message: string }>;
  updateModelProvider?(input: { providerId: string; label?: string; baseUrl?: string; apiFormat?: "openai" | "openai-responses" | "anthropic"; models?: string[]; sharedModels?: string[]; reasoning?: DeclaredReasoning; modelCapabilities?: DeclaredModelCapabilities; revision?: number }): Promise<
    { ok: true; created: boolean; revision: number;
      provider: { providerId: string; label: string; baseUrl: string; apiFormat: "openai" | "openai-responses" | "anthropic"; apiKeyConfigured: boolean; models: string[]; sharedModels: string[]; modelCapabilities?: DeclaredModelCapabilities };
      defaultModel: DefaultModelSelection | null; defaultModelSet: boolean; restartRequired: boolean;
      executorRefresh?: "immediate" | "deferred" | "restart_required"; executorBusy?: { liveRuns: number } }
    | { ok: false; code: string; message: string }>;
  rotateModelProviderKey?(input: { providerId: string; apiKey: string; revision?: number }): Promise<
    { ok: true; label: string; revision: number; restartRequired: boolean;
      executorRefresh?: "immediate" | "deferred" | "restart_required"; executorBusy?: { liveRuns: number } }
    | { ok: false; code: string; message: string }>;
  removeModelProvider?(input: { providerId: string; revision?: number }): Promise<
    { ok: true; label: string; revision: number; removedModels: string[]; defaultModelCleared: boolean; restartRequired: boolean;
      executorRefresh?: "immediate" | "deferred" | "restart_required"; executorBusy?: { liveRuns: number } }
    | { ok: false; code: string; message: string }>;
  defaultImagegen?(): DefaultImagegenProvision | null;
  setDefaultImagegen?(selection: DefaultImagegenProvision | null): Promise<DefaultModelResult>;
  imagegenProviderDetail?(providerId: string): {
    providerId: string;
    label: string;
    adapter: ImagegenAdapterKind;
    baseUrl: string;
    apiKeyConfigured: boolean;
    keyProviderId?: string;
    models: string[];
    defaultModel: string;
    defaults: { size: string; quality: ImagegenQuality; watermark?: boolean };
    revision: number;
  } | null;
  addImagegenProvider?(input: {
    providerId: string;
    label: string;
    adapter: ImagegenAdapterKind;
    baseUrl: string;
    apiKey: string;
    models: string[];
    defaultModel?: string;
    defaults?: { size?: string; quality?: ImagegenQuality; watermark?: boolean };
    setDefault?: boolean;
  }): Promise<
    { ok: true; created: boolean; revision: number; defaultImagegen: DefaultImagegenProvision | null; defaultImagegenSet: boolean }
    | { ok: false; code: string; message: string }
  >;
  updateImagegenProvider?(input: {
    keyProviderId?: string;
    providerId: string;
    label?: string;
    adapter?: ImagegenAdapterKind;
    baseUrl?: string;
    models?: string[];
    defaultModel?: string;
    defaults?: { size?: string; quality?: ImagegenQuality; watermark?: boolean };
    setDefault?: boolean;
    revision?: number;
  }): Promise<
    { ok: true; created: boolean; revision: number; provider: ImagegenProviderProvisionDTO; defaultImagegen: DefaultImagegenProvision | null }
    | { ok: false; code: string; message: string }
  >;
  rotateImagegenProviderKey?(input: { providerId: string; apiKey: string; revision?: number }): Promise<
    { ok: true; label: string; revision: number }
    | { ok: false; code: string; message: string }
  >;
  removeImagegenProvider?(input: { providerId: string; revision?: number }): Promise<
    { ok: true; label: string; revision: number; defaultImagegen: DefaultImagegenProvision | null }
    | { ok: false; code: string; message: string }
  >;
  /** Agent exports accounts handed to the platform (E1). Absent where the deployment has no export service. */
  agentExports?: {
    list(state?: AgentExportState): AgentExportView[];
    get(exportId: string): AgentExportView | null;
    platformModels(): string[];
    import(exportId: string, input: { modelId?: string; backupModelId?: string | null; displayName?: string }): AgentImportResult;
    reject(exportId: string, reason?: string): Promise<AgentExportView>;
  };
}

export const OPERATOR_REQUIRED_MESSAGE = "This operation needs an operator account.";
const LIST_CAP = 300;

const bad = (message: string): never => { throw new McpToolError("invalid_arguments", message); };

function proposal(tool: string, args: Record<string, unknown>, summary: string, items: ControlProposal["items"]): ToolOutcome {
  const value: ControlProposal = { tool, args: { ...args }, summary, items };
  return toolError("confirmation_required", "This platform change needs the operator's confirmation in the channel. Ask the person to approve it; do not repeat the call.", { proposal: value });
}

/** Maps the domain errors the platform services throw to stable tool codes; anything else is left to the caller (internal_error). */
function mapPlatformError(error: unknown): ToolOutcome | null {
  if (error instanceof AdminRevisionConflictError) return toolError("revision_conflict", "The object changed since the expected revision.", { currentRevision: error.currentRevision });
  if (error instanceof AccountError) {
    switch (error.code) {
      case "GROUP_NOT_FOUND": return toolError("not_found", "Group not found.");
      case "USER_NOT_FOUND": return toolError("not_found", "Account not found.");
      case "GROUP_NAME_TAKEN": return toolError("name_taken", "A group with this name already exists.");
      case "GROUP_MEMBER_UNKNOWN": return toolError("invalid_arguments", "One or more group members do not exist.");
      case "INVALID_INPUT": return toolError("invalid_arguments", "The input was rejected.");
      default: return null;
    }
  }
  if (error instanceof Error && / not found$/u.test(error.message)) return toolError("not_found", error.message);
  return null;
}

function userLabel(platform: PlatformPort, userId: string): string {
  const user = platform.accounts.getUser(userId);
  return user === null ? userId : user.username;
}

function agentLabel(platform: PlatformPort, agentId: string): string {
  try { return platform.admin.agent(agentId).displayName; } catch { return agentId; }
}

function conversationLabel(platform: PlatformPort, installation: { connectionId: string; conversationId: string }): string {
  const found = platform.admin.listDiscoveredConversations()
    .find(item => item.connectionId === installation.connectionId && item.conversationId === installation.conversationId);
  const name = found?.displayName.trim();
  return name === undefined || name === "" ? installation.conversationId : name;
}

const groupView = (platform: PlatformPort, groupId: string) => {
  const group = platform.accounts.getGroup(groupId);
  if (group === null) return null;
  return { groupId: group.groupId, name: group.name, description: group.description, memberCount: group.memberCount,
    memberIds: group.memberIds ?? [], agentRefs: platform.accounts.listGroupAgents(groupId).map(ref => `${ref.ownerAccountId}/${ref.agentId}`) };
};

const installationView = (platform: PlatformPort, item: ReturnType<AdminService["listInstallations"]>[number]) => ({
  installationId: item.installationId, connectionId: item.connectionId, conversationId: item.conversationId,
  conversation: conversationLabel(platform, item), agentId: item.agentId, agent: agentLabel(platform, item.agentId),
  state: item.state, taskMode: item.taskMode, replyMode: item.replyMode, revision: item.revision,
});

export async function executeOperatorTool(
  name: string, args: Record<string, unknown>, principal: ControlPrincipal, platform: PlatformPort | undefined, context: { ownerConfirmed?: true; ownerFields?: Readonly<Record<string, string>> } = {},
): Promise<ToolOutcome> {
  if (principal.operator !== true || platform === undefined) return toolError("operator_required", OPERATOR_REQUIRED_MESSAGE);
  const confirmed = context.ownerConfirmed === true;
  try {
    switch (name) {
      case "list_users": {
        const origins = platform.accounts.userOrigins();
        const users = platform.accounts.listUsers();
        return ok({ users: users.slice(0, LIST_CAP).map(user => ({
          userId: user.userId, username: user.username, displayName: user.displayName, enabled: user.enabled,
          origin: origins.get(user.userId) ?? "console", channelTaskAllowed: platform.accounts.channelTaskPermission(user.userId) ?? true,
        })), total: users.length, truncated: users.length > LIST_CAP });
      }
      case "set_user_enabled": {
        const userId = requireString(args.userId, "userId", 1, 128);
        const enabled = optionalBoolean(args.enabled, "enabled");
        if (enabled === undefined) bad("enabled is required.");
        const user = platform.accounts.getUser(userId);
        if (user === null) return toolError("not_found", "Account not found.");
        if (enabled === false && user.enabled && !confirmed) {
          return proposal(name, args, `停用账号 ${user.username}`, [{ key: "enabled", label: `账号 ${user.username}`, before: "启用", after: "停用" }]);
        }
        if (enabled === false) platform.onAccountDisabled(userId);
        platform.accounts.setUserEnabled(userId, enabled as boolean);
        return ok({ userId, enabled: platform.accounts.getUser(userId)?.enabled ?? enabled });
      }
      case "set_channel_task_permission": {
        const userId = requireString(args.userId, "userId", 1, 128);
        const allowed = optionalBoolean(args.allowed, "allowed");
        if (allowed === undefined) bad("allowed is required.");
        if (platform.accounts.getUser(userId) === null) return toolError("not_found", "Account not found.");
        platform.accounts.setChannelTaskPermission(userId, allowed as boolean);
        return ok({ userId, allowed });
      }
      case "list_groups": {
        const groups = platform.accounts.listGroups();
        return ok({ groups: groups.slice(0, LIST_CAP).map(group => ({ groupId: group.groupId, name: group.name, description: group.description, memberCount: group.memberCount,
          agentRefs: platform.accounts.listGroupAgents(group.groupId).map(ref => `${ref.ownerAccountId}/${ref.agentId}`) })), total: groups.length });
      }
      case "create_group": {
        const groupName = requireString(args.name, "name", 1, 80).trim();
        const description = optionalString(args.description, "description", 0, 200);
        if (groupName === "") bad("name must not be blank.");
        const group = platform.accounts.createGroup({ name: groupName, ...(description === undefined ? {} : { description }) });
        return ok({ group: groupView(platform, group.groupId) });
      }
      case "update_group": {
        const groupId = requireString(args.groupId, "groupId", 1, 128);
        if (platform.accounts.getGroup(groupId) === null) return toolError("not_found", "Group not found.");
        const groupName = optionalString(args.name, "name", 1, 80)?.trim();
        const description = optionalString(args.description, "description", 0, 200);
        let memberIds: string[] | undefined;
        if (args.memberIds !== undefined) {
          if (!Array.isArray(args.memberIds) || args.memberIds.length > 1000) bad("memberIds must be an array of at most 1000 account ids.");
          memberIds = [...new Set((args.memberIds as unknown[]).map(item => requireString(item, "memberIds[]", 1, 128)))];
          const unknown = memberIds.filter(id => platform.accounts.getUser(id) === null);
          if (unknown.length > 0) return toolError("invalid_arguments", `Unknown account ids: ${unknown.slice(0, 8).join(", ")}.`);
        }
        let agents: Array<{ ownerAccountId: string; agentId: string }> | undefined;
        if (args.agentRefs !== undefined) {
          if (!Array.isArray(args.agentRefs) || args.agentRefs.length > 64) bad("agentRefs must be an array of at most 64 `<owner>/<agent>` references.");
          agents = (args.agentRefs as unknown[]).map(item => parseAgentRef(item) ?? bad("agentRefs entries must be `<ownerAccountId>/<agentId>`."));
          // The operator picks from the catalog, never by guess (same rule as the Console).
          if (agents.some(ref => !platform.catalogHas(ref))) return toolError("invalid_agent", "One or more Agents do not exist or belong to a disabled account.");
        }
        if (groupName === undefined && description === undefined && memberIds === undefined && agents === undefined) bad("Nothing to change: pass name, description, memberIds or agentRefs.");
        if (groupName === "") bad("name must not be blank.");
        if (groupName !== undefined || description !== undefined) {
          platform.accounts.updateGroup(groupId, { ...(groupName === undefined ? {} : { name: groupName }), ...(description === undefined ? {} : { description }) });
        }
        if (memberIds !== undefined) {
          platform.accounts.setGroupMembers(groupId, memberIds);
          platform.onGroupMembersChanged(groupId);
        }
        if (agents !== undefined) platform.accounts.setGroupAgents(groupId, agents);
        return ok({ group: groupView(platform, groupId) });
      }
      case "delete_group": {
        const groupId = requireString(args.groupId, "groupId", 1, 128);
        const group = platform.accounts.getGroup(groupId);
        if (group === null) return toolError("not_found", "Group not found.");
        if (!confirmed) {
          return proposal(name, args, `删除账号组 ${group.name}（${group.memberCount} 名成员）`,
            [{ key: "group", label: `账号组 ${group.name}`, before: `${group.memberCount} 名成员`, after: "删除" }]);
        }
        if (!platform.accounts.deleteGroup(groupId)) return toolError("not_found", "Group not found.");
        platform.onGroupMembersChanged(groupId);
        return ok({ groupId, deleted: true });
      }
      case "list_channels": {
        return ok({ channels: platform.admin.listChannels().map(channel => ({ connectionId: channel.connectionId, provider: channel.provider, displayName: channel.displayName,
          enabled: channel.enabled, revision: channel.revision, healthState: channel.healthState, defaultAgentId: channel.defaultAgentId })) });
      }
      case "set_channel_enabled": {
        const connectionId = requireString(args.connectionId, "connectionId", 1, 512);
        const expectedRevision = requireRevision(args.expectedRevision, "expectedRevision");
        const enabled = optionalBoolean(args.enabled, "enabled");
        if (enabled === undefined) bad("enabled is required.");
        const channel = platform.admin.setChannelEnabled(connectionId, enabled as boolean, expectedRevision);
        return ok({ connectionId, enabled: channel.enabled, revision: channel.revision });
      }
      case "set_channel_default_agent": {
        const connectionId = requireString(args.connectionId, "connectionId", 1, 512);
        const expectedRevision = requireRevision(args.expectedRevision, "expectedRevision");
        const defaultAgentId = args.defaultAgentId === null ? null : requireString(args.defaultAgentId, "defaultAgentId", 1, 128);
        if (defaultAgentId !== null) platform.admin.agent(defaultAgentId);
        const channel = platform.admin.setChannelDefaultAgent({ connectionId, expectedRevision, defaultAgentId });
        return ok({ connectionId, defaultAgentId: channel.defaultAgentId, revision: channel.revision });
      }
      case "list_installations": {
        const includeDiscovered = optionalBoolean(args.includeDiscovered, "includeDiscovered") === true;
        const installations = platform.admin.listInstallations();
        return ok({
          installations: installations.slice(0, LIST_CAP).map(item => installationView(platform, item)), total: installations.length,
          ...(includeDiscovered ? { discovered: platform.admin.listDiscoveredConversations().slice(0, LIST_CAP).map(item => ({
            connectionId: item.connectionId, conversationId: item.conversationId, displayName: item.displayName, conversationKind: item.conversationKind, lastSeenAt: item.lastSeenAt,
          })) } : {}),
        });
      }
      case "bind_installation": {
        const agentId = requireString(args.agentId, "agentId", 1, 128);
        const installationId = optionalString(args.installationId, "installationId", 1, 512);
        const connectionId = optionalString(args.connectionId, "connectionId", 1, 512);
        const conversationId = optionalString(args.conversationId, "conversationId", 1, 512);
        const expectedRevision = args.expectedRevision === undefined ? undefined : requireRevision(args.expectedRevision, "expectedRevision");
        const target = platform.admin.agent(agentId);
        let existing = installationId === undefined ? undefined : platform.admin.installation(installationId);
        if (existing === undefined) {
          if (connectionId === undefined || conversationId === undefined) bad("Pass installationId, or connectionId and conversationId.");
          platform.admin.channel(connectionId as string);
          existing = platform.admin.listInstallations().find(item => item.connectionId === connectionId && item.conversationId === conversationId);
        }
        if (existing === undefined) {
          const label = conversationLabel(platform, { connectionId: connectionId as string, conversationId: conversationId as string });
          if (!confirmed) {
            return proposal(name, args, `把会话 ${label} 绑定到 Agent ${target.displayName}`, [{ key: "agent", label: `会话 ${label}`, before: "未绑定", after: target.displayName }]);
          }
          const bound = platform.admin.bindInstallation({ connectionId: connectionId as string, conversationId: conversationId as string, agentId,
            agentRevisionPolicy: "follow_latest", pinnedAgentRevision: null, expectedRevision: null });
          return ok({ installation: installationView(platform, bound), action: "bound" });
        }
        if (expectedRevision === undefined) bad("expectedRevision is required to rebind an existing installation (read it from list_installations).");
        const label = conversationLabel(platform, existing);
        const before = agentLabel(platform, existing.agentId);
        if (!confirmed) {
          return proposal(name, args, `把会话 ${label} 的 Agent 从 ${before} 改为 ${target.displayName}`, [{ key: "agent", label: `会话 ${label}`, before, after: target.displayName }]);
        }
        const rebound = platform.admin.rebindInstallation({ installationId: existing.installationId, agentId, expectedRevision: expectedRevision as number });
        return ok({ installation: installationView(platform, rebound), action: "rebound" });
      }
      case "set_installation_state": {
        const installationId = requireString(args.installationId, "installationId", 1, 512);
        const expectedRevision = requireRevision(args.expectedRevision, "expectedRevision");
        const action = args.action;
        if (action !== "pause" && action !== "resume" && action !== "unbind") bad("action must be pause, resume or unbind.");
        const installation = platform.admin.installation(installationId);
        if (action === "unbind" && !confirmed) {
          const label = conversationLabel(platform, installation);
          const agent = agentLabel(platform, installation.agentId);
          return proposal(name, args, `解除会话 ${label} 与 Agent ${agent} 的绑定`, [{ key: "state", label: `会话 ${label}`, before: `绑定 ${agent}`, after: "解除绑定" }]);
        }
        const updated = platform.admin.setInstallationState(installationId, action as "pause" | "resume" | "unbind", expectedRevision);
        return ok({ installation: installationView(platform, updated) });
      }
      case "set_installation_mode": {
        const installationId = requireString(args.installationId, "installationId", 1, 512);
        let revision = requireRevision(args.expectedRevision, "expectedRevision");
        const taskMode = args.taskMode, replyMode = args.replyMode;
        if (taskMode === undefined && replyMode === undefined) bad("Pass taskMode and/or replyMode.");
        if (taskMode !== undefined && taskMode !== "conversation" && taskMode !== "private_task" && taskMode !== "answer_only") bad("taskMode must be conversation, private_task or answer_only.");
        if (replyMode !== undefined && replyMode !== "mention_only" && replyMode !== "adaptive") bad("replyMode must be mention_only or adaptive.");
        platform.admin.installation(installationId);
        let latest = undefined as ReturnType<AdminService["setInstallationTaskMode"]> | undefined;
        if (taskMode !== undefined) { latest = platform.admin.setInstallationTaskMode(installationId, taskMode as "conversation" | "private_task" | "answer_only", revision); revision = latest.revision; }
        if (replyMode !== undefined) latest = platform.admin.setInstallationReplyMode(installationId, replyMode as "mention_only" | "adaptive", revision);
        return ok({ installation: installationView(platform, latest!) });
      }
      case "get_platform_settings": {
        const settings = platform.readSettings();
        return ok({
          defaultModel: platform.defaultModel(), features: enabledFeatures(), webAccessEnabled: settings.webAccessEnabled,
          operatorAccounts: settings.operatorAccounts, dingtalkAutoProvision: settings.dingtalkAutoProvision,
        });
      }
      case "set_default_model": {
        const providerId = optionalString(args.providerId, "providerId", 1, 128);
        const model = optionalString(args.model, "model", 1, 200);
        if ((providerId === undefined) !== (model === undefined)) bad("providerId and model must be given together, or both omitted to clear.");
        const selection = providerId === undefined ? null : { providerId, model: model as string };
        if (!confirmed) {
          const current = platform.defaultModel();
          const after = selection === null ? "未设置" : `${selection.providerId}/${selection.model}`;
          return proposal(name, args, selection === null ? "清除平台默认模型" : `把平台默认模型改为 ${after}`,
            [{ key: "defaultModel", label: "平台默认模型", before: current === null ? "未设置" : `${current.providerId}/${current.model}`, after }]);
        }
        const result = await platform.setDefaultModel(selection);
        if (!result.ok) return toolError(result.code, result.message);
        return ok({ defaultModel: platform.defaultModel() });
      }
      case "set_operator_accounts": {
        if (!Array.isArray(args.accountIds) || args.accountIds.length > 64) return bad("accountIds must be an array of at most 64 account ids.");
        const accountIds = [...new Set((args.accountIds as unknown[]).map(item => requireString(item, "accountIds[]", 1, 128)))];
        if (!accountIds.includes(principal.userId)) return toolError("cannot_remove_self", "You cannot remove your own operator access; ask another operator.");
        const unknown = accountIds.filter(id => platform.accounts.getUser(id) === null);
        if (unknown.length > 0) return toolError("invalid_arguments", `Unknown account ids: ${unknown.slice(0, 8).join(", ")}.`);
        if (!confirmed) {
          const before = platform.readSettings().operatorAccounts.map(id => userLabel(platform, id)).join("、") || "无";
          const after = accountIds.map(id => userLabel(platform, id)).join("、");
          return proposal(name, args, `把 operator 账号设为 ${after}`, [{ key: "operatorAccounts", label: "operator 账号", before, after }]);
        }
        const settings = platform.writeSettings({ operatorAccounts: accountIds });
        return ok({ operatorAccounts: settings.operatorAccounts });
      }
      case "add_model_provider": {
        // Reached only with the owner's approval and values (the field gate holds every other call); a call without them is refused again here.
        if (!confirmed || context.ownerFields === undefined) return toolError("fields_required", "This operation needs a value only the owner can supply; finish it in the app.");
        return await executeAddModelProvider(args, context.ownerFields, platform);
      }
      case "update_model_provider":
        return await executeUpdateModelProvider(args, confirmed, platform);
      case "rotate_model_provider_key": {
        if (!confirmed || context.ownerFields === undefined) return toolError("fields_required", "This operation needs a value only the owner can supply; finish it in the app.");
        return await executeRotateModelProviderKey(args, context.ownerFields, platform);
      }
      case "remove_model_provider":
        return await executeRemoveModelProvider(args, confirmed, platform);
      case "add_imagegen_provider": {
        if (!confirmed || context.ownerFields === undefined) return toolError("fields_required", "This operation needs a value only the owner can supply; finish it in the app.");
        return await executeAddImagegenProvider(args, context.ownerFields, platform);
      }
      case "update_imagegen_provider":
        return await executeUpdateImagegenProvider(args, confirmed, platform);
      case "rotate_imagegen_provider_key": {
        if (!confirmed || context.ownerFields === undefined) return toolError("fields_required", "This operation needs a value only the owner can supply; finish it in the app.");
        return await executeRotateImagegenProviderKey(args, context.ownerFields, platform);
      }
      case "remove_imagegen_provider":
        return await executeRemoveImagegenProvider(args, confirmed, platform);
      case "set_default_imagegen":
        return await executeSetDefaultImagegen(args, confirmed, platform);
      case "connect_t_one":
        if (!confirmed || context.ownerFields === undefined) return toolError("fields_required", "Enter a T-One API key in the desktop setup screen.");
        return await connectTOne(args, context.ownerFields, platform);
      case "use_discovered_local_model": {
        // Approval replays a frozen app proposal as the owner with the host-only confirmation flag.
        if (!confirmed && principal.channel !== "app") return toolError("scope_required", "Choose a local model in the desktop app.");
        if (Object.keys(args).some(key => key !== "service" && key !== "model")) bad("Expected a service and model.");
        const { service } = args;
        if (service !== "ollama" && service !== "lm-studio") return toolError("invalid_arguments", "Unknown local model service.");
        const model = requireString(args.model, "model", 1, 200);
        if (/[\u0000-\u001f\u007f]/u.test(model)) bad("Invalid model ID.");
        const label = service === "ollama" ? "Ollama" : "LM Studio";
        const baseUrl = service === "ollama" ? "http://127.0.0.1:11434/v1" : "http://127.0.0.1:1234/v1";
        const providerId = `flybots-local-${service}`;
        if (!confirmed) {
          return proposal(name, { service, model }, `Use ${model} from ${label} as the default model`, [
            { key: "service", label: "Local service", before: "—", after: service },
            { key: "model", label: "Default model", before: "—", after: model },
          ]);
        }
        const applied = await platform.addModelProvider({ providerId, label, baseUrl, apiFormat: "openai", models: [model], apiKey: "" }, { initialOnly: true });
        return applied.ok ? ok({ defaultModel: applied.defaultModel }) : toolError(applied.code, applied.message);
      }
      case "list_submitted_agent_exports": {
        if (platform.agentExports === undefined) return toolError("unavailable", "Agent export is unavailable in this deployment.");
        const state = args.state;
        if (state !== undefined && state !== "submitted" && state !== "imported" && state !== "withdrawn" && state !== "rejected") bad("state must be submitted, imported, withdrawn or rejected.");
        return ok({ exports: platform.agentExports.list(state as AgentExportState | undefined) });
      }
      case "import_agent_export": {
        if (platform.agentExports === undefined) return toolError("unavailable", "Agent export is unavailable in this deployment.");
        const exportId = requireString(args.exportId, "exportId", 1, 64);
        const modelId = optionalString(args.modelId, "modelId", 1, 200);
        const backupModelId = args.backupModelId === null ? null : optionalString(args.backupModelId, "backupModelId", 1, 200);
        const displayName = optionalString(args.displayName, "displayName", 1, 120);
        const found = platform.agentExports.get(exportId);
        if (found === null) return toolError("not_found", "Agent export not found.");
        if (!confirmed) {
          const items: ControlProposal["items"] = [
            { key: "agent", label: `平台 Agent`, before: "无", after: displayName ?? found.displayName },
            ...found.skills.map(skill => ({ key: `skill:${skill.name}`, label: `技能 ${skill.name}`, before: "无", after: "启用" })),
            ...found.mcp.map(server => ({ key: `mcp:${server.serverId}`, label: `MCP 服务 ${server.serverId}`, before: "无", after: server.credentialState === "credential_missing" ? "缺凭据" : "无需凭据" })),
            ...found.knowledge.map(entry => ({ key: `kb:${entry.ref}`, label: `知识库 ${entry.kbId}`, before: "无", after: "只读检索" })),
          ];
          return proposal(name, args, `导入账号 ${found.ownerName ?? found.ownerAccountId} 导出的 Agent ${found.displayName} 为平台 Agent`, items);
        }
        return ok(platform.agentExports.import(exportId, { ...(modelId === undefined ? {} : { modelId }), ...(backupModelId === undefined ? {} : { backupModelId }), ...(displayName === undefined ? {} : { displayName }) }));
      }
      case "reject_agent_export": {
        if (platform.agentExports === undefined) return toolError("unavailable", "Agent export is unavailable in this deployment.");
        const exportId = requireString(args.exportId, "exportId", 1, 64);
        const reason = optionalString(args.reason, "reason", 0, 1000);
        return ok({ export: await platform.agentExports.reject(exportId, reason) });
      }
      case "get_integrations": {
        const settings = platform.readSettings();
        const integrations = readAccountIntegrationSettings(platform.paths);
        return ok({
          ...integrations,
          webAccessEnabled: settings.webAccessEnabled,
          gitHosts: settings.gitHosts,
          skillSourceHosts: settings.skillSourceHosts,
          workspaceWriteWithoutSandbox: settings.workspaceWriteWithoutSandbox,
        });
      }
      case "set_integration_key": {
        if (!confirmed || context.ownerFields === undefined) {
          return toolError("fields_required", "This operation needs a secret value only the owner can supply; finish it in the app.");
        }
        const provider = args.provider;
        if (provider !== "brave" && provider !== "exa" && provider !== "qca") return bad("provider must be brave, exa, or qca.");
        const rawKey = context.ownerFields.apiKey;
        if (typeof rawKey !== "string" || rawKey.trim() === "") return bad("apiKey is required.");
        const apiKey = rawKey.trim();
        let qcaEndpoint: string | undefined;
        if (args.qcaEndpoint !== undefined) {
          if (provider !== "qca") return bad("qcaEndpoint is only valid when provider is qca.");
          if (typeof args.qcaEndpoint !== "string") return bad("qcaEndpoint must be a string.");
          qcaEndpoint = args.qcaEndpoint.trim();
        }
        const patch = provider === "brave"
          ? { braveApiKey: apiKey }
          : provider === "exa"
            ? { exaApiKey: apiKey }
            : { qcaToken: apiKey, ...(qcaEndpoint === undefined ? {} : { qcaEndpoint }) };
        return ok(writeAccountIntegrationSettings(platform.paths, patch));
      }
      case "set_web_access": {
        const enabled = optionalBoolean(args.enabled, "enabled");
        if (enabled === undefined) return bad("enabled must be a boolean.");
        const settings = platform.writeSettings({ webAccessEnabled: enabled });
        return ok({ webAccessEnabled: settings.webAccessEnabled });
      }
      case "set_git_hosts": {
        if (!Array.isArray(args.hosts) || args.hosts.length > 32) return bad("hosts must be an array of at most 32 hostnames.");
        const hosts = (args.hosts as unknown[]).map(item => requireString(item, "hosts[]", 1, 253).trim().toLowerCase());
        const HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;
        if (hosts.some(host => !HOST_RE.test(host)) || new Set(hosts).size !== hosts.length) {
          return bad("hosts must contain unique valid lowercase hostnames.");
        }
        if (!confirmed) {
          const current = platform.readSettings().gitHosts;
          return proposal(name, { hosts },
            hosts.length === 0 ? "清空允许的 Git 远程仓库主机列表" : `将允许的 Git 主机列表设为 ${hosts.join("、")}`,
            [{ key: "gitHosts", label: "允许的 Git 仓库主机", before: current.join("、") || "空（禁止所有远程主机）", after: hosts.join("、") || "空（禁止所有远程主机）" }]);
        }
        const settings = platform.writeSettings({ gitHosts: hosts });
        return ok({ gitHosts: settings.gitHosts });
      }
      case "set_skill_source_hosts": {
        if (!Array.isArray(args.hosts) || args.hosts.length > 32) return bad("hosts must be an array of at most 32 hostnames.");
        const hosts = (args.hosts as unknown[]).map(item => requireString(item, "hosts[]", 1, 253).trim().toLowerCase());
        const HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;
        if (hosts.some(host => !HOST_RE.test(host)) || new Set(hosts).size !== hosts.length) {
          return bad("hosts must contain unique valid lowercase hostnames.");
        }
        if (!confirmed) {
          const current = platform.readSettings().skillSourceHosts;
          return proposal(name, { hosts },
            hosts.length === 0 ? "清空允许的技能来源主机列表" : `将允许的技能来源主机列表设为 ${hosts.join("、")}`,
            [{ key: "skillSourceHosts", label: "允许的技能来源主机", before: current.join("、") || "空（禁止所有远程主机）", after: hosts.join("、") || "空（禁止所有远程主机）" }]);
        }
        const settings = platform.writeSettings({ skillSourceHosts: hosts });
        return ok({ skillSourceHosts: settings.skillSourceHosts });
      }
      case "set_workspace_write_without_sandbox": {
        const enabled = optionalBoolean(args.enabled, "enabled");
        if (enabled === undefined) return bad("enabled must be a boolean.");
        if (!confirmed) {
          const before = platform.readSettings().workspaceWriteWithoutSandbox;
          return proposal(name, { enabled },
            enabled ? "开启无沙箱直接写入 Agent 工作目录（高风险）" : "关闭无沙箱直接写入权限",
            [{ key: "workspaceWriteWithoutSandbox", label: "无沙箱工作目录写入权限", before: before ? "允许" : "关闭（安全默认）", after: enabled ? "允许（命令以当前系统账号直接运行）" : "关闭（安全默认）" }]);
        }
        const settings = platform.writeSettings({ workspaceWriteWithoutSandbox: enabled });
        return ok({ workspaceWriteWithoutSandbox: settings.workspaceWriteWithoutSandbox });
      }
      default:
        return toolError("unknown_tool", `Unknown tool: ${name}`);
    }
  } catch (error) {
    if (error instanceof McpToolError) return toolError(error.code, error.message);
    const mapped = mapPlatformError(error) ?? mapAgentExportError(error);
    if (mapped !== null) return mapped;
    throw error;
  }
}

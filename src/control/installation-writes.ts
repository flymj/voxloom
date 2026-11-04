import type { AdminService } from "../admin/admin-service.ts";
import { AdminRevisionConflictError } from "../admin/admin-service.ts";
import { openWorkbenchAgentInstallation, WorkbenchAgentUnavailableError } from "../channels/workbench/open-thread.ts";
import type { ConversationInstallation } from "../domain.ts";
import type { Registry } from "../storage/registry.ts";
import { McpToolError, ok, optionalString, requireRevision, requireString, toolError, type McpPrincipal, type ToolOutcome } from "./catalog.ts";

export interface WorkbenchThreadOpener {
  openAgentThread(agentId: string): Promise<{ installationId: string; conversationId: string; installationRevision: number; created: boolean }>;
}

export interface TenantInstallationDeps {
  admin: AdminService;
  /** The account whose tenant Registry the AdminService owns. */
  ownerAccountId: string;
  /** Absent when the tenant has no Workbench connection: `open_conversation` then answers `unavailable`. */
  workbench?: WorkbenchThreadOpener | undefined;
}

/** Opens Agent threads straight on a tenant Registry (no adapter needed); null when the tenant has no Workbench connection. */
export function registryWorkbenchOpener(registry: Registry, options: { accountWorker: boolean; now?: () => number }): WorkbenchThreadOpener | undefined {
  const connection = registry.listConnections().find(item => item.provider === "workbench");
  if (connection === undefined) return undefined;
  return {
    async openAgentThread(agentId) {
      const opened = openWorkbenchAgentInstallation(registry, {
        connectionId: connection.connectionId, agentId, accountWorker: options.accountWorker, now: (options.now ?? Date.now)(),
      });
      return { installationId: opened.installation.installationId, conversationId: opened.conversationId,
        installationRevision: opened.installation.revision, created: opened.created };
    },
  };
}

const TASK_MODES = ["conversation", "private_task", "answer_only"] as const;
const REPLY_MODES = ["mention_only", "adaptive"] as const;

/** `list_conversations` / `open_conversation` / `set_conversation_*` against one account's own tenant Registry. Never throws. */
export async function executeTenantInstallationTool(name: string, args: Record<string, unknown>, principal: McpPrincipal, deps: TenantInstallationDeps): Promise<ToolOutcome> {
  try {
    if (principal.anonymous === true || principal.userId === "") return toolError("auth_required", "An authenticated principal is required.");
    if (principal.userId !== deps.ownerAccountId) return toolError("forbidden", "The principal does not match this account.");
    switch (name) {
      case "list_conversations": {
        const names = new Map(deps.admin.listAgents().map(agent => [agent.agentId, agent.displayName] as const));
        return ok({ conversations: deps.admin.listInstallations().map(item => installationPayload(item, names.get(item.agentId))) });
      }
      case "open_conversation": {
        const agentId = requireString(args.agentId, "agentId", 1, 128);
        if (deps.workbench === undefined) return toolError("unavailable", "This account has no Workbench connection.");
        const opened = await deps.workbench.openAgentThread(agentId);
        return ok({ installationId: opened.installationId, conversationId: opened.conversationId, revision: opened.installationRevision,
          created: opened.created, hint: "在 Workbench 打开该 Agent 的会话即可继续" });
      }
      case "set_conversation_state": {
        const installationId = requireString(args.installationId, "installationId", 1, 128);
        const expectedRevision = requireRevision(args.expectedRevision, "expectedRevision");
        const action = args.action;
        if (action !== "pause" && action !== "resume" && action !== "unbind") throw new McpToolError("invalid_arguments", "action must be pause, resume or unbind.");
        deps.admin.installation(installationId); // not-found first
        return ok(installationPayload(deps.admin.setInstallationState(installationId, action, expectedRevision)));
      }
      case "set_conversation_mode": {
        const installationId = requireString(args.installationId, "installationId", 1, 128);
        const expectedRevision = requireRevision(args.expectedRevision, "expectedRevision");
        const taskMode = optionalString(args.taskMode, "taskMode", 1, 32);
        const replyMode = optionalString(args.replyMode, "replyMode", 1, 32);
        if (taskMode === undefined && replyMode === undefined) throw new McpToolError("invalid_arguments", "Give taskMode and/or replyMode.");
        if (taskMode !== undefined && !(TASK_MODES as readonly string[]).includes(taskMode)) throw new McpToolError("invalid_arguments", "taskMode must be conversation, private_task or answer_only.");
        if (replyMode !== undefined && !(REPLY_MODES as readonly string[]).includes(replyMode)) throw new McpToolError("invalid_arguments", "replyMode must be mention_only or adaptive.");
        let current = deps.admin.installation(installationId);
        if (current.revision !== expectedRevision) throw new AdminRevisionConflictError(current.revision);
        if (taskMode !== undefined) current = deps.admin.setInstallationTaskMode(installationId, taskMode as typeof TASK_MODES[number], expectedRevision);
        if (replyMode !== undefined) current = deps.admin.setInstallationReplyMode(installationId, replyMode as typeof REPLY_MODES[number], current.revision);
        return ok(installationPayload(current));
      }
      default:
        return toolError("unknown_tool", `Unknown tool: ${name}`);
    }
  } catch (error) {
    return installationError(error);
  }
}

function installationPayload(item: ConversationInstallation, agentName?: string): Record<string, unknown> {
  return {
    installationId: item.installationId, provider: item.provider, conversationId: item.conversationId, agentId: item.agentId,
    ...(agentName === undefined ? {} : { agentName }),
    state: item.state, enabled: item.enabled, taskMode: item.taskMode, replyMode: item.replyMode, revision: item.revision,
  };
}

function installationError(error: unknown): ToolOutcome {
  if (error instanceof McpToolError) return toolError(error.code, error.message);
  if (error instanceof AdminRevisionConflictError) return toolError("revision_conflict", "The conversation changed since expectedRevision.", { currentRevision: error.currentRevision });
  if (error instanceof WorkbenchAgentUnavailableError) return toolError("not_found", "Agent not found, disabled, or not able to answer conversations.");
  if (error instanceof Error && /not found/iu.test(error.message)) return toolError("not_found", "Conversation not found.");
  return toolError("internal_error", "The conversation operation could not be completed.");
}

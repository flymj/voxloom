import { accountFailure, accountJson, AccountHttpError } from "./http.ts";
import type { AccountUser } from "./store.ts";
import type { ConversationInstallation, GroupShareMode } from "../domain.ts";
import { RevisionConflictError, type Registry, type SharedMcpWriteRecord } from "../storage/registry.ts";

const PREFIX = "/api/auth/v1/capability-shares";
const USE_LIMIT = 10;

export interface CapabilityShareView {
  installationId: string;
  conversationName: string;
  agentName: string;
  mode: Exclude<GroupShareMode, "none">;
  pluginIds: string[];
  sharedMcp: Array<{
    serverId: string;
    /** The source account's label for the server (the id when it is gone). */
    label: string;
    /** Which stored secrets this group's calls use: last4 and update time only, never values. */
    credential: SharedCredentialInfo | null;
    tools: { name: string; access: "read" | "write" | "high" }[];
  }>;
  lastChange: { by: string; at: number } | null;
  /**
   * MCP mode: the latest shared write audit rows. Account mode: the latest delegated tasks this account ran for the group
   * (`auditId` is the task id; `senderId` and `outcome` mirror the requester and status so one list renderer serves both).
   */
  recentUse: Array<SharedMcpWriteRecord | AccountShareUse>;
}
export interface SharedCredentialInfo {
  state: "not_needed" | "configured" | "missing" | "partial";
  bearer: { last4: string | null; updatedAt: number | null } | null;
  headers: Array<{ name: string; last4: string | null; updatedAt: number | null }>;
}
export interface AccountShareUse { auditId: string; taskId: string; createdAt: number; requesterName: string; senderId: string; status: string; outcome: string }

export interface CapabilitySharesOptions {
  auth: { user(request: Request): AccountUser | null };
  /** Platform registry: the only place a source account is named. */
  registry: Pick<Registry, "listInstallationsSharedFrom" | "getInstallation" | "getDiscovered" | "getAgent" | "latestGroupSharingChange" | "listSharedMcpWrites" | "setInstallationGroupSharing">;
  origin: string;
  /** The source account's label and credential summary of one of its MCP servers (no values); absent: not shown. */
  sharedServer?: (accountId: string, serverId: string) => { label: string; credential: SharedCredentialInfo } | null;
  /** The latest delegated tasks of the source account for one installation (personal task service); absent: no usage shown. */
  delegatedTasks?: (accountId: string, installationId: string, limit: number) => Array<{ taskId: string; requesterName: string; subjectSuffix: string; status: string; createdAt: number }>;
}

/** What a source account sees of the groups that borrow its capabilities, and the withdraw action. Root only. */
export class CapabilityShares {
  constructor(private readonly options: CapabilitySharesOptions) {}

  list(accountId: string): CapabilityShareView[] {
    const { registry } = this.options;
    return registry.listInstallationsSharedFrom(accountId).map((installation) => this.#view(installation));
  }

  #view(installation: ConversationInstallation): CapabilityShareView {
    const { registry } = this.options;
    const change = registry.latestGroupSharingChange(installation.installationId);
    const agent = registry.getAgent(installation.agentId) as { displayName?: string; name?: string } | null;
    return {
      installationId: installation.installationId,
      conversationName: registry.getDiscovered(installation.connectionId, installation.conversationId)?.displayName ?? installation.conversationId,
      agentName: agent?.displayName ?? agent?.name ?? installation.agentId,
      mode: installation.groupShareMode as Exclude<GroupShareMode, "none">,
      pluginIds: installation.groupShareMode === "account" ? [...installation.sharedPluginIds] : [],
      sharedMcp: installation.groupShareMode === "mcp"
        ? installation.sharedMcp.map((entry) => {
          const info = this.#server(installation.shareSourceAccountId, entry.serverId);
          return {
            serverId: entry.serverId, label: info?.label ?? entry.serverId, credential: info?.credential ?? null,
            tools: entry.tools.map((tool) => ({ name: tool.name, access: tool.access })),
          };
        })
        : [],
      lastChange: change === null ? null : { by: change.by, at: change.at },
      recentUse: installation.groupShareMode === "mcp" ? registry.listSharedMcpWrites(installation.installationId, USE_LIMIT)
        : installation.groupShareMode === "account" ? this.#accountUse(installation) : [],
    };
  }

  #server(accountId: string | null, serverId: string): { label: string; credential: SharedCredentialInfo } | null {
    if (accountId === null || this.options.sharedServer === undefined) return null;
    try { return this.options.sharedServer(accountId, serverId); } catch { return null; }
  }

  #accountUse(installation: ConversationInstallation): AccountShareUse[] {
    const read = this.options.delegatedTasks;
    if (read === undefined || installation.shareSourceAccountId === null) return [];
    try {
      return read(installation.shareSourceAccountId, installation.installationId, USE_LIMIT).map(task => ({
        auditId: task.taskId, taskId: task.taskId, createdAt: task.createdAt, requesterName: task.requesterName,
        senderId: task.subjectSuffix === "" ? task.requesterName : `${task.requesterName}（${task.subjectSuffix}）`, status: task.status, outcome: task.status,
      }));
    } catch { return []; }
  }

  /** Sets the installation's sharing to none on behalf of its source account; false when the installation is not shared from `accountId`. */
  withdraw(accountId: string, installationId: string): boolean {
    const { registry } = this.options;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const current = registry.getInstallation(installationId);
      if (current === null || current.shareSourceAccountId !== accountId || current.groupShareMode === "none") return false;
      try {
        registry.setInstallationGroupSharing(installationId, { mode: "none", sourceAccountId: null, pluginIds: [] }, current.revision, "source_withdrawn", { actor: { kind: "source_withdrawn", id: accountId } });
        return true;
      } catch (error) {
        if (!(error instanceof RevisionConflictError) || attempt === 1) throw error;
      }
    }
    return false;
  }

  async handle(request: Request): Promise<Response | null> {
    const path = new URL(request.url).pathname;
    if (path !== PREFIX && !path.startsWith(`${PREFIX}/`)) return null;
    try {
      const user = request.headers.has("authorization") ? null : this.options.auth.user(request);
      if (user === null) throw new AccountHttpError(401, "unauthorized", "Sign in to continue.");
      const expected = request.headers.get("x-voxloom-account-id");
      if (expected !== null && expected !== user.userId) {
        throw new AccountHttpError(409, "account_changed", "The active account changed. Reload before continuing.");
      }
      if (request.method === "GET" && path === PREFIX) {
        return accountJson(200, { shares: this.list(user.userId) });
      }
      const withdraw = /^\/api\/auth\/v1\/capability-shares\/([^/]+)\/withdraw$/u.exec(path);
      if (request.method === "POST" && withdraw !== null) {
        if (request.headers.get("origin") !== this.options.origin) {
          throw new AccountHttpError(403, "origin_rejected", "Request origin was rejected.");
        }
        if (!this.withdraw(user.userId, decodeURIComponent(withdraw[1]!))) {
          throw new AccountHttpError(404, "not_found", "Not found.");
        }
        return new Response(null, { status: 204, headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" } });
      }
      throw new AccountHttpError(405, "method_not_allowed", "Method not allowed.");
    } catch (error) {
      return accountFailure(error);
    }
  }
}

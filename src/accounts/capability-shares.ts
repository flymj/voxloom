import { accountFailure, accountJson, AccountHttpError } from "./http.ts";
import type { AccountUser } from "./store.ts";
import type { ConversationInstallation, GroupShareMode } from "../domain.ts";
import { RevisionConflictError, ShareItemError, type PluginAuditRecord, type Registry, type SharedMcpWriteRecord } from "../storage/registry.ts";
import { isKnowledgeShareItem, pendingShareItems, shareKnowledgeOf } from "../share-source.ts";
import { KnowledgeShareError } from "../knowledge/knowledge-shares.ts";
import type { ShareConfirmation, ShareLevel } from "../domain.ts";

const PREFIX = "/api/auth/v1/capability-shares";
const USE_LIMIT = 10;

export interface CapabilityShareView {
  installationId: string;
  conversationName: string;
  agentName: string;
  mode: Exclude<GroupShareMode, "none">;
  pluginIds: string[];
  /** R6-3: shared plugins with their display name and levels (`level` = confirmed, `requestedLevel` = what the operator asked for). */
  plugins: Array<{ pluginId: string; name: string; level: ShareLevel; requestedLevel: ShareLevel }>;
  sharedMcp: Array<{
    serverId: string;
    /** The source account's label for the server (the id when it is gone). */
    label: string;
    /** Which stored secrets this group's calls use: last4 and update time only, never values. */
    credential: SharedCredentialInfo | null;
    /** `access` is the confirmed level (what the group can run now); `requestedLevel` what the operator asked for; `level` the tool's judged level. */
    tools: { name: string; access: "read" | "write" | "high"; requestedLevel: ShareLevel; level: ShareLevel }[];
  }>;
  /** K2: KBs of this account the group asked for (`shareId` null = waiting for the owner) or already reads (read/search only). */
  knowledge: Array<{ kbIds: string[]; shareId: string | null; requestedAt: number; confirmedAt: number | null }>;
  /** Items the operator asked to run under this account's identity that wait for its confirmation. */
  pending: Array<{ item: string; level: ShareLevel; confirmedLevel: ShareLevel }>;
  /** Write/high items already confirmed (who and when). */
  confirmations: ShareConfirmation[];
  lastChange: { by: string; at: number } | null;
  /** The latest shared MCP write audit rows and delegated plugin calls (`serverId` = plugin id, `tool` = action id), newest first. */
  recentUse: Array<SharedMcpWriteRecord | PluginShareUse>;
}
export interface SharedCredentialInfo {
  state: "not_needed" | "configured" | "missing" | "partial";
  bearer: { last4: string | null; updatedAt: number | null } | null;
  headers: Array<{ name: string; last4: string | null; updatedAt: number | null }>;
}
/** One delegated plugin call (`plugin_audit`), shaped like a shared MCP row so one list renderer serves both. */
export interface PluginShareUse { auditId: string; createdAt: number; senderId: string; serverId: string; tool: string; outcome: string; level: string; kind: "plugin" }

export interface CapabilitySharesOptions {
  auth: { user(request: Request): AccountUser | null };
  /** Platform registry: the only place a source account is named. */
  registry: Pick<Registry, "listPluginAudit" | "listInstallationsSharedFrom" | "getInstallation" | "getDiscovered" | "getAgent" | "latestGroupSharingChange" | "listSharedMcpWrites" | "setInstallationGroupSharing" | "confirmShareItems" | "declineShareItems" | "recordKnowledgeShareConfirmed">;
  /** K2: the K1 share lifecycle (root only). Absent: knowledge items cannot be confirmed. */
  knowledgeShares?: {
    create(ownerAccountId: string, input: { kbIds: readonly string[]; audience: { kind: "installation"; installationId: string }; label: string }): Promise<{ shareId: string }>;
    withdraw(ownerAccountId: string, shareId: string): Promise<unknown>;
  };
  origin: string;
  /** The source account's label and credential summary of one of its MCP servers (no values); absent: not shown. */
  sharedServer?: (accountId: string, serverId: string) => { label: string; credential: SharedCredentialInfo } | null;
  /** Display name of a plugin (its manifest); absent or null: the id is shown. */
  pluginName?: (pluginId: string) => string | null | undefined;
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
      pluginIds: [...installation.sharedPluginIds],
      plugins: (installation.shareSource?.plugins ?? []).map((plugin) => ({
        pluginId: plugin.pluginId, name: this.options.pluginName?.(plugin.pluginId) ?? plugin.pluginId, level: plugin.confirmedLevel, requestedLevel: plugin.requestedLevel ?? plugin.confirmedLevel,
      })),
      sharedMcp: installation.sharedMcp.length > 0
        ? installation.sharedMcp.map((entry) => {
          const info = this.#server(installation.shareSourceAccountId, entry.serverId);
          return {
            serverId: entry.serverId, label: info?.label ?? entry.serverId, credential: info?.credential ?? null,
            tools: (installation.shareSource?.mcp.find((item) => item.serverId === entry.serverId)?.tools ?? []).map((tool) => ({
              name: tool.name, access: tool.confirmedLevel, requestedLevel: tool.requestedLevel, level: tool.level,
            })),
          };
        })
        : [],
      knowledge: shareKnowledgeOf(installation.shareSource).map((entry) => ({
        kbIds: [...entry.kbIds], shareId: entry.shareId ?? null, requestedAt: entry.requestedAt, confirmedAt: entry.confirmedAt ?? null,
      })),
      pending: pendingShareItems(installation.shareSource).map(({ item, level, confirmedLevel }) => ({ item, level, confirmedLevel })),
      confirmations: [...(installation.shareSource?.confirmations ?? [])],
      lastChange: change === null ? null : { by: change.by, at: change.at },
      recentUse: this.#recentUse(installation),
    };
  }

  #server(accountId: string | null, serverId: string): { label: string; credential: SharedCredentialInfo } | null {
    if (accountId === null || this.options.sharedServer === undefined) return null;
    try { return this.options.sharedServer(accountId, serverId); } catch { return null; }
  }

  #recentUse(installation: ConversationInstallation): Array<SharedMcpWriteRecord | PluginShareUse> {
    const { registry } = this.options;
    const rows: Array<SharedMcpWriteRecord | PluginShareUse> = [];
    if (installation.sharedMcp.length > 0) rows.push(...registry.listSharedMcpWrites(installation.installationId, USE_LIMIT));
    if (installation.sharedPluginIds.length > 0) {
      let audit: PluginAuditRecord[] = [];
      try { audit = registry.listPluginAudit({ installationId: installation.installationId, limit: 200 }); } catch { audit = []; }
      rows.push(...audit.filter((row) => row.outcome !== "requested" && row.outcome !== "approved").slice(-USE_LIMIT).map((row): PluginShareUse => ({
        kind: "plugin", auditId: row.auditId, createdAt: row.at, senderId: row.requesterSubjectId ?? "", serverId: row.pluginId, tool: row.actionId, outcome: row.outcome, level: row.level,
      })));
    }
    return rows.sort((a, b) => ("createdAt" in b ? b.createdAt : 0) - ("createdAt" in a ? a.createdAt : 0)).slice(0, USE_LIMIT);
  }

  /** Sets the installation's sharing to none on behalf of its source account; false when the installation is not shared from `accountId`. */
  withdraw(accountId: string, installationId: string): boolean {
    const { registry } = this.options;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const current = registry.getInstallation(installationId);
      if (current === null || current.shareSourceAccountId !== accountId || current.groupShareMode === "none") return false;
      const shareIds = shareKnowledgeOf(current.shareSource).flatMap((entry) => entry.shareId === undefined ? [] : [entry.shareId]);
      try {
        registry.setInstallationGroupSharing(installationId, { mode: "none", sourceAccountId: null, pluginIds: [] }, current.revision, "source_withdrawn", { actor: { kind: "source_withdrawn", id: accountId } });
      } catch (error) {
        if (!(error instanceof RevisionConflictError) || attempt === 1) throw error;
        continue;
      }
      // K2: the entries left with the shareSource; the shares they carried go too (the credential is dropped synchronously, the token revoke retries on reconcile).
      for (const shareId of shareIds) void this.options.knowledgeShares?.withdraw(accountId, shareId).catch(() => undefined);
      return true;
    }
    return false;
  }

  /** The source account confirms pending items (plugin/MCP items at exactly their requested level; knowledge items at `read`). Throws AccountHttpError. */
  async confirm(accountId: string, installationId: string, items: readonly { item: string; level: ShareLevel }[], acknowledged: readonly string[]): Promise<void> {
    if (items.length === 0) throw new AccountHttpError(400, "invalid_request", "Nothing to confirm.");
    const knowledge = items.filter((entry) => isKnowledgeShareItem(entry.item));
    const others = items.filter((entry) => !isKnowledgeShareItem(entry.item));
    if (knowledge.some((entry) => entry.level !== "read")) throw new AccountHttpError(400, "invalid_request", "Knowledge is shared read-only.");
    if (others.length > 0) {
      const needs = others.some((entry) => entry.level === "high") ? "share_high" : "share_write";
      if (!(acknowledged.includes("share_high") || (needs === "share_write" && acknowledged.includes("share_write")))) {
        throw new AccountHttpError(409, "acknowledgement_required", `Acknowledge ${needs} to confirm.`);
      }
    }
    if (knowledge.length > 0) {
      // Everything must be pending before the first write, so a stale request changes nothing.
      const pending = new Set(pendingShareItems(this.options.registry.getInstallation(installationId)?.shareSource ?? null).map((entry) => entry.item));
      if (others.some((entry) => !pending.has(entry.item)) || knowledge.some((entry) => !pending.has(entry.item))) {
        throw new AccountHttpError(409, "not_pending", "The item is not waiting for confirmation.");
      }
      await this.#confirmKnowledge(accountId, installationId, knowledge.map((entry) => entry.item.slice("knowledge:".length)));
    }
    if (others.length > 0) this.#mutate(() => this.options.registry.confirmShareItems(installationId, accountId, others, { acknowledged }));
  }

  /** K2: creates the installation-audience KnowledgeShare (K1) for the KBs, then records it in the shareSource. */
  async #confirmKnowledge(accountId: string, installationId: string, kbIds: string[]): Promise<void> {
    const { registry, knowledgeShares } = this.options;
    const installation = registry.getInstallation(installationId);
    if (installation === null || installation.shareSourceAccountId !== accountId) throw new AccountHttpError(404, "not_found", "Not found.");
    if (knowledgeShares === undefined) throw new AccountHttpError(503, "knowledge_unavailable", "Knowledge sharing is not available.");
    const label = registry.getDiscovered(installation.connectionId, installation.conversationId)?.displayName ?? installation.conversationId;
    let shareId: string;
    try {
      shareId = (await knowledgeShares.create(accountId, { kbIds, audience: { kind: "installation", installationId }, label })).shareId;
    } catch (error) {
      if (error instanceof KnowledgeShareError) throw new AccountHttpError(error.status, error.code, error.message);
      throw error;
    }
    try {
      this.#mutate(() => registry.recordKnowledgeShareConfirmed(installationId, accountId, { kbIds, shareId }));
    } catch (error) {
      // The request vanished (operator edited it, source changed) while the token was issued: do not leave an unreferenced share behind.
      await knowledgeShares.withdraw(accountId, shareId).catch(() => undefined);
      throw error;
    }
  }

  /** The source account refuses pending items. */
  decline(accountId: string, installationId: string, items: readonly { item: string }[]): void {
    if (items.length === 0) throw new AccountHttpError(400, "invalid_request", "Nothing to decline.");
    this.#mutate(() => this.options.registry.declineShareItems(installationId, accountId, items));
  }

  #mutate(run: () => unknown): void {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try { run(); return; } catch (error) {
        if (error instanceof ShareItemError) throw new AccountHttpError(error.code === "not_found" ? 404 : 409, error.code === "not_found" ? "not_found" : "not_pending", error.code === "not_found" ? "Not found." : "The item is not waiting for confirmation.");
        if (!(error instanceof RevisionConflictError) || attempt === 1) throw error;
      }
    }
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
      const decision = /^\/api\/auth\/v1\/capability-shares\/([^/]+)\/(confirm|decline)$/u.exec(path);
      if (request.method === "POST" && decision !== null) {
        if (request.headers.get("origin") !== this.options.origin) {
          throw new AccountHttpError(403, "origin_rejected", "Request origin was rejected.");
        }
        const body = await request.json().catch(() => null) as { items?: unknown; acknowledged?: unknown } | null;
        const items = Array.isArray(body?.items) ? (body!.items as unknown[]).map((raw) => raw as { item?: unknown; level?: unknown }) : [];
        if (items.some((entry) => typeof entry?.item !== "string" || (decision[2] === "confirm" && entry.level !== "write" && entry.level !== "high" && !(entry.level === "read" && typeof entry.item === "string" && isKnowledgeShareItem(entry.item))))) {
          throw new AccountHttpError(400, "invalid_request", "items must be [{item, level}].");
        }
        const acknowledged = Array.isArray(body?.acknowledged) ? (body!.acknowledged as unknown[]).filter((v): v is string => typeof v === "string") : [];
        const installationId = decodeURIComponent(decision[1]!);
        if (decision[2] === "confirm") await this.confirm(user.userId, installationId, items.map((entry) => ({ item: entry.item as string, level: entry.level as ShareLevel })), acknowledged);
        else this.decline(user.userId, installationId, items.map((entry) => ({ item: entry.item as string })));
        return new Response(null, { status: 204, headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" } });
      }
      throw new AccountHttpError(405, "method_not_allowed", "Method not allowed.");
    } catch (error) {
      return accountFailure(error);
    }
  }
}

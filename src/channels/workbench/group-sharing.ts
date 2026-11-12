import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { AgentCatalog, CatalogRow } from "../../accounts/agent-catalog.ts";
import { accountFailure, accountJson, AccountHttpError, readAccountJson } from "../../accounts/http.ts";
import type { AccountStore, AccountUser, AgentGrantRef } from "../../accounts/store.ts";
import { PLATFORM_OWNER_ACCOUNT_ID, type ChannelTaskLedger, type IntakeView } from "../../accounts/personal-tools/channel-ledger.ts";
import type { Registry } from "../../storage/registry.ts";
import { NO_SHARE_CHOICES, shareChoicesOf, type ChildDelegation, type ShareChoices } from "../../accounts/personal-tools/delegated-surface.ts";
import type { PersonalAdmittedRequest } from "../../accounts/personal-tools/model.ts";
import type { TaskDelegation } from "../../accounts/personal-tools/team-snapshot.ts";
import type { WorkbenchRooms } from "./rooms.ts";
import type { WorkbenchCards } from "./agent-cards.ts";
import type { WorkbenchStoredMessage } from "./model.ts";
import { CONSENT_LIMIT, type WorkbenchShareConsents } from "./share-consents.ts";

const selection = z.object({
  groupIds: z.array(z.string().uuid()).max(64), pluginIds: z.array(z.string().min(1).max(128)).max(64),
  knowledge: z.boolean().default(false), readTools: z.boolean().default(false),
}).strict();

/** What an owner would be sharing with each choice: the Agent's own knowledge-base labels and MCP servers (read-tool count when it could be listed). */
export interface ShareCapabilities { knowledge: string[]; tools: Array<{ serverId: string; label: string; readTools: number | null }> }
const sharedId = (ref: AgentGrantRef) => `shared:${ref.ownerAccountId}:${encodeURIComponent(ref.agentId)}`;
const conversation = (userId: string, ref: AgentGrantRef) => `shared:${userId}:${ref.ownerAccountId}:${encodeURIComponent(ref.agentId)}`;
const installation = (id: string) => `wbshare:${createHash("sha256").update(id).digest("hex")}`;
function parseConversation(id: string): (AgentGrantRef & { userId: string }) | null {
  const parts = id.split(":");
  if (parts.length !== 4 || parts[0] !== "shared") return null;
  try { return { userId: parts[1]!, ownerAccountId: parts[2]!, agentId: decodeURIComponent(parts[3]!) }; } catch { return null; }
}

/** Trusted Console-side recheck. Neither browser input nor a tenant worker may name another account's capabilities. */
export function resolveWorkbenchGroupSource(accounts: AccountStore, intake: IntakeView): { accountId: string; pluginIds: string[] } | { refused: string } {
  const ref = parseConversation(intake.conversationId), source = intake.capabilitySource;
  if (intake.provider !== "workbench" || intake.hostAccountId !== PLATFORM_OWNER_ACCOUNT_ID || intake.conversationKind !== "direct"
    || ref === null || ref.ownerAccountId !== intake.agentOwnerId || ref.agentId !== intake.agentId
    || ref.userId !== intake.sender.subjectId || intake.sender.subjectKind !== "account" || intake.sender.corpId !== ref.userId
    || intake.sender.clientId !== intake.connectionId || intake.installationId !== installation(intake.conversationId)
    || source === null || source.accountId !== ref.ownerAccountId) return { refused: "share_invalid" };
  const share = accounts.workbenchShareFor(ref.userId, ref);
  if (share === null || source.bindingEpoch !== share.revision
    || JSON.stringify([...source.pluginIds].sort()) !== JSON.stringify([...share.pluginIds].sort())) return { refused: "share_changed" };
  return { accountId: ref.ownerAccountId, pluginIds: share.pluginIds };
}

/**
 * What the owner's share lets travel with a delegated run, read from the share as it is now and only while it still carries the
 * revision the task was admitted with (any change to the share bumps it). Room runs read the room's Group share; every other
 * Workbench run the requester's own. Anything that does not verify is off.
 */
export function resolveWorkbenchShareChoices(deps: { accounts: Pick<AccountStore, "workbenchShareFor">; rooms: Pick<WorkbenchRooms, "shareChoices"> },
  request: Pick<PersonalAdmittedRequest, "agent" | "source">, delegation: TaskDelegation): ShareChoices {
  if (request.source.provider !== "workbench") return NO_SHARE_CHOICES;
  const conversationId = request.source.conversationId;
  if (conversationId.startsWith("roomtask:") || conversationId.startsWith("roomchild:")) return deps.rooms.shareChoices(request, delegation);
  if (delegation.requester.subjectKind !== "account") return NO_SHARE_CHOICES;
  const share = deps.accounts.workbenchShareFor(delegation.requester.subjectId, request.agent);
  return share !== null && share.revision === delegation.shareRevision ? shareChoicesOf(share) : NO_SHARE_CHOICES;
}

/**
 * The delegation a peer shared to `requesterId` runs under when a group-shared lead dispatches to it: the one a direct open of that
 * peer in the requester's Workbench would use. Null when the owner has not shared it to a Group the requester is in.
 */
export function sharedChildDelegation(accounts: Pick<AccountStore, "workbenchShareFor">, requesterId: string, ref: AgentGrantRef): ChildDelegation | null {
  const share = accounts.workbenchShareFor(requesterId, ref);
  if (share === null) return null;
  const conversationId = `sharedchild:${requesterId}:${ref.ownerAccountId}:${encodeURIComponent(ref.agentId)}`;
  return { conversationId, installationId: installation(conversationId), pluginIds: share.pluginIds, shareRevision: share.revision, shareChoices: shareChoicesOf(share) };
}

/**
 * The Agents shared to `userId`'s Groups that appear in their group-shared list: another account's enabled local Agents with a live
 * Workbench share covering the user. The user's own Agents never appear, and the list is the only enumeration of this surface.
 */
export function sharedAgentsOf(accounts: Pick<AccountStore, "workbenchAgentsGrantedTo" | "workbenchShareFor">, catalog: Pick<AgentCatalog, "get">, userId: string): Array<{ ref: AgentGrantRef; row: CatalogRow }> {
  return accounts.workbenchAgentsGrantedTo(userId).flatMap(ref => {
    if (ref.ownerAccountId === userId || accounts.workbenchShareFor(userId, ref) === null) return [];
    const row = catalog.get(ref);
    return row === null || !row.enabled || row.kind !== "local" ? [] : [{ ref, row }];
  });
}

export interface WorkbenchGroupSharingOptions {
  registry: Registry;
  catalog: Pick<AgentCatalog, "rowsOf" | "get">;
  ledger(): ChannelTaskLedger | null;
  accountChoices(userId: string): Array<{ provider: string; label: string }>;
  /** What the Agent's knowledge and read tools are, for the owner's share dialog; absent or failing means nothing is offered. */
  capabilities?(ownerId: string, agentId: string): Promise<ShareCapabilities>;
  cards?: Pick<WorkbenchCards, "compact">;
  /** The requester's consent for a shared Agent to consult their own Agents. Absent: the consent routes answer 404. */
  consents?: WorkbenchShareConsents;
  /** Told after a consent was written, with the Agents that remain allowed, so runs of the others stop at once. Failures are ignored. */
  onConsentWritten?(change: { request: Request; user: AccountUser; connectionId: string; shared: AgentGrantRef; allowed: readonly string[] }): Promise<void>;
}

const consentBody = z.object({ agentIds: z.array(z.string().min(1).max(128)).max(CONSENT_LIMIT) }).strict();
/** `shared:<owner>:<encoded agent id>`, the id the requester's shared entry carries in the session. */
function parseSharedRef(value: string): AgentGrantRef | null {
  const parts = value.split(":");
  if (parts.length !== 3 || parts[0] !== "shared" || parts[1]!.length === 0 || parts[2]!.length === 0) return null;
  try { return { ownerAccountId: parts[1]!, agentId: decodeURIComponent(parts[2]!) }; } catch { return null; }
}

/** Root-only gateway. Shared history never enters the owner's personal conversation or a tenant's Agent registry. */
export class WorkbenchGroupSharing {
  constructor(private readonly options: WorkbenchGroupSharingOptions) {}

  entries(userId: string, connectionId: string) {
    return sharedAgentsOf(this.options.registry.accounts(), this.options.catalog, userId).flatMap(({ ref, row }) => {
      const id = conversation(userId, ref), messages = this.messages(connectionId, id, row.name), card = this.options.cards?.compact(userId, row) ?? null;
      return [{ agentId: sharedId(ref), sourceAgentId: ref.agentId, ownerAccountId: ref.ownerAccountId, ...(card === null ? {} : { card }),
        ownerDisplayName: row.ownerDisplayName, displayName: row.name, shared: true, capabilityPacks: ["assistant"],
        conversationId: id, installationId: installation(id), taskMode: "private_task", installationRevision: row.revision,
        lastMessage: messages.at(-1) ?? null, workspace: { source: "none", writeAllowed: false, sandbox: "", reason: "", directories: [] } }];
    });
  }

  /** Only the requester reads or writes this, and only for an Agent shared to them; everything else is the same 404 as an unknown Agent. */
  private async consent(request: Request, user: AccountUser, connectionId: string, encodedRef: string, requireUser: () => void): Promise<Response> {
    const consents = this.options.consents;
    let shared: AgentGrantRef | null = null;
    try { shared = parseSharedRef(decodeURIComponent(encodedRef)); } catch { shared = null; }
    if (consents === undefined || shared === null
      || !sharedAgentsOf(this.options.registry.accounts(), this.options.catalog, user.userId).some(({ ref }) => ref.ownerAccountId === shared!.ownerAccountId && ref.agentId === shared!.agentId)) {
      throw new AccountHttpError(404, "not_found", "Shared Agent is unavailable.");
    }
    if (request.method === "PUT") {
      const body = consentBody.parse(await readAccountJson(request));
      requireUser();
      const before = consents.read(user.userId, shared)?.agentIds ?? [];
      const stored = consents.write(user.userId, shared, body.agentIds);
      if (stored === null) throw new AccountHttpError(400, "invalid_agent", "Choose only your own enabled Agents.");
      if (before.some(id => !stored.agentIds.includes(id))) try { await this.options.onConsentWritten?.({ request, user, connectionId, shared, allowed: stored.agentIds }); } catch { /* a run that cannot be stopped here is refused at its next call */ }
    } else if (request.method !== "GET") throw new AccountHttpError(405, "method_not_allowed", "Method not allowed.");
    const current = consents.read(user.userId, shared);
    return accountJson(200, { agents: consents.choices(user.userId).map(row => {
      const specialty = this.options.cards?.compact(user.userId, row)?.specialty ?? "";
      return { agentId: row.agentId, name: row.name, ...(specialty === "" ? {} : { specialty }), allowed: current?.agentIds.includes(row.agentId) === true };
    }), revision: current?.revision ?? 0 });
  }

  private async capabilities(ownerId: string, agentId: string): Promise<ShareCapabilities> {
    try { return await this.options.capabilities?.(ownerId, agentId) ?? { knowledge: [], tools: [] }; } catch { return { knowledge: [], tools: [] }; }
  }

  available(connectionId: string, conversationId: string): boolean {
    const ref = parseConversation(conversationId);
    return ref !== null && this.entries(ref.userId, connectionId).some(row => row.conversationId === conversationId);
  }

  private messages(connectionId: string, conversationId: string, name: string): WorkbenchStoredMessage[] {
    return this.options.registry.workbenchPrivate().list(connectionId, conversationId).map(row => ({
      messageId: row.itemKey, direction: row.itemKey.startsWith("inbound:") ? "inbound" : "assistant",
      text: row.text, occurredAt: row.occurredAt, actorId: row.itemKey.startsWith("inbound:") ? "local-operator" : parseConversation(conversationId)!.agentId,
      actorDisplayName: row.itemKey.startsWith("inbound:") ? "我" : name,
      messageType: row.card === null ? "text" : "approval_card", ...(row.card === null ? {} : { card: row.card }), ...(row.requestId === null ? {} : { requestId: row.requestId }),
    }));
  }

  async handle(request: Request, user: AccountUser, connectionId: string, stillAuthenticated = () => true): Promise<Response | null> {
    const path = new URL(request.url).pathname.replace("/api/workbench/v1", "");
    const requireUser = () => { if (!stillAuthenticated()) throw new AccountHttpError(401, "unauthorized", "Sign in to continue."); };
    try {
      const consentRoute = /^\/shares\/consent\/([^/]+)$/u.exec(path);
      if (consentRoute !== null) return await this.consent(request, user, connectionId, consentRoute[1]!, requireUser);
      const config = /^\/shares\/([^/]+)$/u.exec(path);
      if (config !== null) {
        const agentId = decodeURIComponent(config[1]!);
        if (!this.options.catalog.rowsOf(user.userId).some(row => row.agentId === agentId && row.kind === "local")) throw new AccountHttpError(404, "not_found", "Agent not found.");
        const accounts = this.options.registry.accounts();
        const choices = this.options.accountChoices(user.userId);
        if (request.method === "PUT") {
          const body = selection.parse(await readAccountJson(request));
          requireUser();
          if (body.pluginIds.some(id => !choices.some(choice => choice.provider === id))) throw new AccountHttpError(400, "account_unavailable", "Select a connected account.");
          // A choice for something the Agent does not have is refused rather than stored: the stored share never claims more than exists.
          const offered = body.knowledge || body.readTools ? await this.capabilities(user.userId, agentId) : { knowledge: [], tools: [] };
          if (body.knowledge && offered.knowledge.length === 0) throw new AccountHttpError(400, "capability_unavailable", "This Agent has no knowledge base to share.");
          if (body.readTools && offered.tools.length === 0) throw new AccountHttpError(400, "capability_unavailable", "This Agent has no MCP server to share.");
          requireUser();
          accounts.setWorkbenchAgentShare(user.userId, agentId, body.groupIds, body.pluginIds, { knowledge: body.knowledge, readTools: body.readTools });
        } else if (request.method !== "GET") throw new AccountHttpError(405, "method_not_allowed", "Method not allowed.");
        return accountJson(200, { ...accounts.workbenchAgentShare(user.userId, agentId), groups: accounts.groupsOf(user.userId), accounts: choices,
          capabilities: await this.capabilities(user.userId, agentId) });
      }
      if (path === "/threads" && request.method === "POST") {
        const body = await readAccountJson(request.clone() as Request) as { agentId?: unknown };
        requireUser();
        if (typeof body.agentId !== "string" || !body.agentId.startsWith("shared:")) return null;
        const row = this.entries(user.userId, connectionId).find(row => row.agentId === body.agentId);
        if (row === undefined) throw new AccountHttpError(404, "not_found", "Shared Agent is unavailable.");
        return accountJson(200, { ...row, messages: this.messages(connectionId, row.conversationId, row.displayName), busy: null,
          task: this.options.registry.workbenchPrivate().currentTask(connectionId, row.conversationId), stream: null });
      }
      const route = /^\/conversations\/([^/]+)\/(messages|events|task-mode|approvals\/[^/]+)$/u.exec(path);
      if (route === null || !decodeURIComponent(route[1]!).startsWith("shared:")) return null;
      const id = decodeURIComponent(route[1]!);
      const row = this.entries(user.userId, connectionId).find(row => row.conversationId === id);
      if (row === undefined) throw new AccountHttpError(404, "not_found", "Shared Agent is unavailable.");
      if (route[2] === "messages" && request.method === "GET") return accountJson(200, { messages: this.messages(connectionId, id, row.displayName),
        busy: null, task: this.options.registry.workbenchPrivate().currentTask(connectionId, id), stream: null });
      if (route[2] === "messages" && request.method === "POST") {
        const body = z.object({ text: z.string().trim().min(1).max(16_000) }).strict().parse(await readAccountJson(request));
        requireUser();
        const ledger = this.options.ledger();
        if (ledger === null) throw new AccountHttpError(503, "service_unavailable", "Task service is unavailable.");
        const accounts = this.options.registry.accounts(), ref = { ownerAccountId: row.ownerAccountId, agentId: row.sourceAgentId };
        const share = accounts.workbenchShareFor(user.userId, ref);
        if (share === null) throw new AccountHttpError(404, "not_found", "Shared Agent is unavailable.");
        const messageId = randomUUID();
        const accepted = ledger.submitIntake({ provider: "workbench", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId,
          installationId: row.installationId, conversationId: id, conversationKind: "direct", messageId,
          sender: { clientId: connectionId, corpId: user.userId, subjectKind: "account", subjectId: user.userId, displayName: user.displayName },
          agentOwnerId: row.ownerAccountId, agentId: row.sourceAgentId, agentRevision: row.installationRevision, text: body.text,
          capabilitySource: { accountId: row.ownerAccountId, pluginIds: share.pluginIds, bindingEpoch: share.revision } });
        this.options.registry.workbenchPrivate().addMessage({ connectionId, conversationId: id, itemKey: `inbound:${accepted.intakeId}`, requestId: null, text: body.text, now: Date.now() });
        return accountJson(202, { inboxId: `inbound:${accepted.intakeId}`, duplicate: !accepted.created });
      }
      throw new AccountHttpError(405, "method_not_allowed", "Method not allowed.");
    } catch (error) { return accountFailure(error); }
  }
}

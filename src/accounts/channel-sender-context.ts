import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AccountStore } from "./store.ts";
import { PLATFORM_OWNER_ACCOUNT_ID, type ChannelSender, type SubmitIntakeInput } from "./personal-tools/channel-ledger.ts";
import type { ChannelSenderContext } from "../dispatch/private-task-intake.ts";

/** R6-2: why a sender does (or does not) run a group/DM message as themselves. */
export type SelfRouteReason = "sender_registered" | "sender_provisionable" | "sender_open" | "provision_disabled" | "provision_capped";
export interface SelfRouteDecision { canRunAsSelf: boolean; reason: SelfRouteReason }
/** The DingTalk staff identity shape that the coordinator may turn into an account (R2): a trusted `staff` subject with corp, client and subject ids. */
export function provisionableStaff(intake: { provider: string; sender: Pick<ChannelSender, "clientId" | "corpId" | "subjectKind" | "subjectId"> }): boolean {
  const s = intake.sender;
  return intake.provider === "dingtalk" && s.subjectKind === "staff" && s.corpId.trim() !== "" && s.subjectId.trim() !== "" && s.clientId.trim() !== "";
}
/**
 * The ONE rule behind "this message runs as the sender" (spec 6, R6-2): the sender is already bound to an account, or is a provisionable
 * DingTalk staff identity while auto-provisioning is on and the per-corp cap is not reached. Everyone else gets the read-only shared route.
 * The dispatcher reads it through `inspectChannelSender`; the coordinator uses `provisionableStaff` (the shape half) before it asks its
 * provisioning port, which owns the live settings and the cap.
 */
export function senderCanRunAsSelf(
  intake: { provider: string; sender: Pick<ChannelSender, "clientId" | "corpId" | "subjectKind" | "subjectId"> },
  facts: { bound: boolean; provisioning?: { enabled: boolean; capReached: boolean; linkable?: boolean } | undefined },
): SelfRouteDecision {
  if (facts.bound) return { canRunAsSelf: true, reason: "sender_registered" };
  if (!provisionableStaff(intake)) return { canRunAsSelf: false, reason: "sender_open" };
  const provisioning = facts.provisioning;
  if (provisioning === undefined || !provisioning.enabled) return { canRunAsSelf: false, reason: "provision_disabled" };
  // An account already tied to this staff identity on another connection is linked, not created: the cap does not apply.
  if (provisioning.capReached && provisioning.linkable !== true) return { canRunAsSelf: false, reason: "provision_capped" };
  return { canRunAsSelf: true, reason: "sender_provisionable" };
}

/** Host-only identity lookup. No credentials, account IDs or execution grants enter the model. */
export function inspectChannelSender(input: SubmitIntakeInput, accounts: Pick<AccountStore, "getUser" | "dingtalkBindings"> & Partial<Pick<AccountStore, 'channelTaskPermission' | 'countDingTalkAccounts'>>,
  settings: { channelTaskAccess: "allowlist" | "bound_users"; channelTaskUsers: readonly string[]; dingtalkAutoProvision?: { enabled: boolean; maxAccountsPerCorp: number | null } | undefined }, platformRoot?: string): ChannelSenderContext {
  const { sender } = input;
  if (input.capabilitySource !== undefined && input.capabilitySource !== null) {
    // Account sharing: the sender's own binding is irrelevant. The context is the shared plugins of the source account, and the
    // source must be this host's own account (or any account on the platform host, whose registry the coordinator re-reads).
    const source = input.capabilitySource;
    if (input.provider !== "dingtalk" || (input.hostAccountId !== PLATFORM_OWNER_ACCOUNT_ID && source.accountId !== input.hostAccountId)
      || accounts.getUser(source.accountId)?.enabled !== true) return { bound: false, personalExecution: false };
    return { bound: true, personalExecution: settings.channelTaskAccess === "bound_users" || (accounts.channelTaskPermission?.(source.accountId) ?? settings.channelTaskUsers.includes(source.accountId)),
      ...(platformRoot === undefined ? {} : { services: channelServices(platformRoot, source.accountId).filter(service => source.pluginIds.includes(service.provider)) }) };
  }
  if (input.provider === "workbench") {
    const bound = sender.subjectKind === "account" && sender.subjectId === input.hostAccountId
      && input.agentOwnerId === input.hostAccountId && accounts.getUser(sender.subjectId)?.enabled === true;
    return { bound, personalExecution: bound, selfRoute: bound ? "sender_registered" : "sender_open" };
  }
  if (sender.subjectKind === "account") return { bound: false, personalExecution: false, selfRoute: "sender_open" };
  const bindings = accounts.dingtalkBindings();
  const user = bindings.resolve({ clientId: sender.clientId, corpId: sender.corpId,
    subjectKind: sender.subjectKind, subjectId: sender.subjectId });
  if (user === null) return { bound: false, personalExecution: false, selfRoute: unboundRoute(input, bindings, accounts, settings) };
  return { bound: true, personalExecution: settings.channelTaskAccess === "bound_users" || (accounts.channelTaskPermission?.(user.userId) ?? settings.channelTaskUsers.includes(user.userId)),
    selfRoute: "sender_registered", ...(platformRoot === undefined ? {} : { services: channelServices(platformRoot, user.userId) }) };
}

/** The unbound sender's route: provisionable staff (settings on, cap not reached, or already tied to an account on another connection) run as themselves. */
function unboundRoute(input: SubmitIntakeInput, bindings: ReturnType<AccountStore["dingtalkBindings"]>, accounts: Partial<Pick<AccountStore, "countDingTalkAccounts">>,
  settings: { dingtalkAutoProvision?: { enabled: boolean; maxAccountsPerCorp: number | null } | undefined }): SelfRouteReason {
  const provisioning = settings.dingtalkAutoProvision;
  if (!provisionableStaff(input) || provisioning === undefined || !provisioning.enabled) return senderCanRunAsSelf(input, { bound: false, provisioning: provisioning === undefined ? undefined : { enabled: provisioning.enabled, capReached: false } }).reason;
  try {
    const owner = bindings.ownerOfStaff?.({ clientId: input.sender.clientId, corpId: input.sender.corpId, subjectKind: "staff", subjectId: input.sender.subjectId }) ?? null;
    if (owner !== null) return owner.user.enabled ? "sender_provisionable" : "provision_disabled";
    const cap = provisioning.maxAccountsPerCorp;
    const capReached = cap !== null && accounts.countDingTalkAccounts !== undefined && accounts.countDingTalkAccounts(input.sender.corpId) >= cap;
    return senderCanRunAsSelf(input, { bound: false, provisioning: { enabled: true, capReached } }).reason;
  } catch {
    // The live store could not answer: the coordinator's own provisioning port decides; route as provisionable rather than lose the message.
    return "sender_provisionable";
  }
}

function channelServices(root: string, userId: string): NonNullable<ChannelSenderContext["services"]> {
  const file = join(root, "control", "personal-tools.sqlite");
  if (!existsSync(file)) return [];
  const db = new Database(file, { readonly: true });
  try {
    const rows = db.query<{ provider: "a1" | "dws" | "github"; state: string; capabilities_json: string }, [string]>(
      "SELECT a.provider,a.state,a.capabilities_json FROM personal_accounts a JOIN personal_plugin_installations p ON p.user_id=a.user_id AND p.plugin_id=a.provider AND p.installed=1 WHERE a.user_id=? AND a.provider IN ('a1','dws','github')").all(userId);
    return rows.slice(0, 3).map(row => {
      const capabilities: unknown = JSON.parse(row.capabilities_json);
      return { provider: row.provider, connection: row.state,
        capabilities: Array.isArray(capabilities) ? capabilities.filter(c => c !== null && typeof c === "object" && c.ready === true && typeof c.id === "string").map(c => c.id as string).slice(0, 4) : [] };
    });
  } finally { db.close(); }
}

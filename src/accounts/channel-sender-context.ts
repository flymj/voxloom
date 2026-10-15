import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AccountStore } from "./store.ts";
import { PLATFORM_OWNER_ACCOUNT_ID, type SubmitIntakeInput } from "./personal-tools/channel-ledger.ts";
import type { ChannelSenderContext } from "../dispatch/private-task-intake.ts";

/** Host-only identity lookup. No credentials, account IDs or execution grants enter the model. */
export function inspectChannelSender(input: SubmitIntakeInput, accounts: Pick<AccountStore, "getUser" | "dingtalkBindings"> & Partial<Pick<AccountStore, 'channelTaskPermission'>>,
  settings: { channelTaskAccess: "allowlist" | "bound_users"; channelTaskUsers: readonly string[] }, platformRoot?: string): ChannelSenderContext {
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
    return { bound, personalExecution: bound };
  }
  if (sender.subjectKind === "account") return { bound: false, personalExecution: false };
  const user = accounts.dingtalkBindings().resolve({ clientId: sender.clientId, corpId: sender.corpId,
    subjectKind: sender.subjectKind, subjectId: sender.subjectId });
  if (user === null) return { bound: false, personalExecution: false };
  return { bound: true, personalExecution: settings.channelTaskAccess === "bound_users" || (accounts.channelTaskPermission?.(user.userId) ?? settings.channelTaskUsers.includes(user.userId)),
    ...(platformRoot === undefined ? {} : { services: channelServices(platformRoot, user.userId) }) };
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

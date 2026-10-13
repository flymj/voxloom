import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AccountStore } from "./store.ts";
import type { SubmitIntakeInput } from "./personal-tools/channel-ledger.ts";
import type { ChannelSenderContext } from "../dispatch/private-task-intake.ts";

/** Host-only identity lookup. No credentials, account IDs or execution grants enter the model. */
export function inspectChannelSender(input: SubmitIntakeInput, accounts: Pick<AccountStore, "getUser" | "dingtalkBindings">,
  settings: { channelTaskAccess: "allowlist" | "bound_users"; channelTaskUsers: readonly string[] }, platformRoot?: string): ChannelSenderContext {
  const { sender } = input;
  if (input.provider === "workbench") {
    const bound = sender.subjectKind === "account" && sender.subjectId === input.hostAccountId
      && input.agentOwnerId === input.hostAccountId && accounts.getUser(sender.subjectId)?.enabled === true;
    return { bound, personalExecution: bound };
  }
  if (sender.subjectKind === "account") return { bound: false, personalExecution: false };
  const user = accounts.dingtalkBindings().resolve({ clientId: sender.clientId, corpId: sender.corpId,
    subjectKind: sender.subjectKind, subjectId: sender.subjectId });
  if (user === null) return { bound: false, personalExecution: false };
  return { bound: true, personalExecution: settings.channelTaskAccess === "bound_users" || settings.channelTaskUsers.includes(user.userId),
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

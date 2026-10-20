import type { VoxLoomPaths } from "../config/paths.ts";
import { readSettings } from "../config/settings.ts";
import type { DingTalkIdentity } from "./dingtalk-bindings.ts";
import type { AccountStore } from "./store.ts";

export type DingTalkProvisionOutcome =
  | { userId: string; outcome: "created" | "linked" | "existing" }
  | { refused: "disabled" | "cap" | "account_disabled" };

/**
 * The coordinator's `provisionDingTalkAccount` port (R2): the operator settings (read on every call, no restart) decide whether
 * and how many accounts may be created; the store does the one-transaction create or cross-connection link. `afterCreate` is the
 * same hook Console registration runs (tenant directory, knowledge provisions); its failure never undoes the account.
 */
export function provisionDingTalkAccount(input: {
  paths: VoxLoomPaths; accounts: Pick<AccountStore, "registerFromDingTalk">; identity: DingTalkIdentity;
  afterCreate?: (userId: string) => void; now?: number;
}): DingTalkProvisionOutcome {
  const setting = readSettings(input.paths).dingtalkAutoProvision;
  if (!setting.enabled) return { refused: "disabled" };
  const result = input.accounts.registerFromDingTalk(input.identity, input.now ?? Date.now(), { maxPerCorp: setting.maxAccountsPerCorp });
  if (result.outcome === "refused") return { refused: result.reason };
  if (result.outcome === "created") { try { input.afterCreate?.(result.user.userId); } catch { /* prepared again before the first task */ } }
  return { userId: result.user.userId, outcome: result.outcome };
}

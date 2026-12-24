// The implicit owner of a personal-mode data directory (design 2026-11-14 section 5, item 3).
import { randomBytes } from "node:crypto";
import { userInfo } from "node:os";
import type { VoxLoomPaths } from "../config/paths.ts";
import { readSettings, writeSettings } from "../config/settings.ts";
import { Visitors } from "../account-server/visitors.ts";
import type { AccountStore } from "../accounts/store.ts";
import { prepareAccountTenant } from "../accounts/tenant-layout.ts";

export interface PersonalOwner { accountId: string; username: string; created: boolean }
export class OwnerRefused extends Error {
  constructor(readonly code: "multiple_accounts", message: string) { super(message); }
}

/** An OS user name reduced to the account username rules (3-64 of [a-z0-9_.-], first character alphanumeric). */
export function usernameFromOs(name: string = userInfo().username): string {
  const value = name.toLowerCase().replace(/[^a-z0-9_.-]+/gu, "-").replace(/^[^a-z0-9]+/u, "").slice(0, 64);
  return value.length < 3 ? `${value}-owner` : value;
}

/**
 * None: create one account (random password, never printed or stored) and list it in `operatorAccounts`. Exactly one
 * enabled account: that one, untouched. More: refuse, because a multi-account data directory is a server.
 * Visitors are not counted: they own nothing here (`account-server/visitors.ts`).
 */
export async function resolveOwner(paths: VoxLoomPaths, accounts: AccountStore, osUsername?: string): Promise<PersonalOwner> {
  const visitors = new Visitors(paths.root);
  const users = accounts.listUsers().filter(user => user.enabled && !accounts.isLinkedHistoryAccount(user.userId) && !visitors.has(user.username));
  if (users.length > 1) {
    throw new OwnerRefused("multiple_accounts", `this data directory has ${users.length} enabled accounts; personal mode needs exactly one. Use \`voxloom serve\`/\`console\` with an isolated executor for a multi-account server, or a fresh --data-dir.`);
  }
  if (users.length === 1) return { accountId: users[0]!.userId, username: users[0]!.username, created: false };
  const base = usernameFromOs(osUsername);
  let session: Awaited<ReturnType<AccountStore["register"]>> | null = null;
  for (const candidate of [base, ...Array.from({ length: 5 }, (_, index) => `${base.slice(0, 58)}-${index + 2}`)]) {
    try { session = await accounts.register({ username: candidate, password: randomBytes(24).toString("base64url") }); break; }
    catch (error) { if ((error as { code?: string }).code !== "USERNAME_TAKEN") throw error; }
  }
  if (session === null) throw new Error("could not choose a username for the owner account");
  accounts.logout(session.sessionToken); // nobody holds the random password; the session is not needed
  prepareAccountTenant(paths, session.user.userId); // what Console registration's afterRegister does
  const settings = readSettings(paths);
  if (!settings.operatorAccounts.includes(session.user.userId)) writeSettings(paths, { operatorAccounts: [...settings.operatorAccounts, session.user.userId] });
  return { accountId: session.user.userId, username: session.user.username, created: true };
}

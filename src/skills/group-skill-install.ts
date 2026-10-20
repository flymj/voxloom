import { z } from "zod";
import type { CapabilityGrant } from "../grants/model.ts";

/** Derived exclusively from live group grants, never tool arguments. */
export function groupSkillInstallAccount(grants: readonly CapabilityGrant[]): string | null {
  const active = grants.filter(grant => grant.family === "skill" && grant.status === "active");
  if (active.length === 0 || active.some(grant => grant.principal.kind !== "account")) return null;
  const accounts = new Set(active.flatMap(grant => grant.principal.kind === "account" ? [grant.principal.accountId] : []));
  return accounts.size === 1 ? [...accounts][0]! : null;
}
export const groupSkillInstallArgsSchema = z.object({
  source: z.string().trim().min(1).max(8192), subdirectory: z.string().trim().min(1).max(1024).optional(),
  ref: z.string().trim().min(1).max(512).optional(), force: z.boolean().default(false), enable: z.boolean().optional(),
}).strict();
export type GroupSkillInstallArgs = z.infer<typeof groupSkillInstallArgsSchema>;
export interface GroupSkillInstallContext { installationId: string; hostAccountId: string; bindingEpoch: number }
export interface GroupSkillInstallerInput {
  accountId: string; agent: { ownerAccountId: string; agentId: string }; args: GroupSkillInstallArgs;
  actor: string; signal: AbortSignal;
  /** Recheck after downloading, immediately before the synchronous library write. */
  authorize(): boolean;
}

import type { VoxLoomPaths } from "../config/paths.ts";
import { prepareAccountTenant } from "../accounts/tenant-layout.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../accounts/personal-tools/channel-ledger.ts";
import { authorityForAccount } from "../accounts/run-authority.ts";
import { GrantStore } from "../grants/store.ts";
import { GrantResolver } from "../grants/resolver.ts";
import type { Registry } from "../storage/registry.ts";
import { SkillLibrary } from "./skill-library.ts";
import { effectiveSkillSourceHosts } from "../config/skill-source-hosts.ts";
import { createAgentSkillSourceResolver } from "./agent-skill-source.ts";
import { isAbsolute } from "node:path";
import { importLibraryLink, installLibrarySource } from "./skill-library-import.ts";

export interface GroupSkillInstallScope extends GroupSkillInstallContext { accountId: string | null }
export function currentGroupSkillGrants(paths: VoxLoomPaths, registry: Registry, scope: GroupSkillInstallContext): CapabilityGrant[] {
  if (scope.hostAccountId !== PLATFORM_OWNER_ACCOUNT_ID) return [];
  const store = GrantStore.open(paths.root);
  try {
    return new GrantResolver(store, { accountEnabled: accountId => registry.accounts().getUser(accountId)?.enabled === true })
      .forRun(authorityForAccount(PLATFORM_OWNER_ACCOUNT_ID), scope, "skill");
  } finally { store.close(); }
}
export function groupSkillInstallResult(entries: readonly { name: string; digest: string }[], failures: readonly unknown[], grants: readonly CapabilityGrant[]): Record<string, unknown> {
  const shared = entries.filter(entry => grants.some(grant => grant.items.some(item => item.kind === "skill_library" || (item.kind === "skill" && item.name === entry.name))));
  const status = entries.length === 0 ? "failed" : failures.length === 0 ? "applied" : "partial";
  return { status, installed: entries, failures, target: "group_skill_source_account_library", shared: shared.map(entry => entry.name),
    effective: entries.length === 0 ? "failed" : shared.length === entries.length ? "future_run" : "installed_unshared",
    message: entries.length === 0 ? "技能安装失败，未安装任何技能；请查看各项失败原因。" : shared.length === entries.length ? "已装入当前群共享 Skill 来源账号的技能库，从下一条消息起生效。"
      : "已装入当前群共享 Skill 来源账号的技能库；未在本群授权范围内的新技能需在 Console 共享后才在群内可用。" };
}
export async function installGroupLibrarySkill(paths: VoxLoomPaths, input: GroupSkillInstallerInput): Promise<{ entries: Array<{ name: string; digest: string }>; failures: unknown[] }> {
  if (!input.authorize()) throw new Error("group_skill_install_revoked");
  const target = prepareAccountTenant(paths, input.accountId);
  const sourcePaths = input.agent.ownerAccountId === PLATFORM_OWNER_ACCOUNT_ID ? paths : prepareAccountTenant(paths, input.agent.ownerAccountId).paths;
  const library = SkillLibrary.open(target.root);
  const resolver = createAgentSkillSourceResolver(sourcePaths, { allowCollection: true, allowedHosts: () => effectiveSkillSourceHosts(paths) });
  const beforeInstall = () => { input.signal.throwIfAborted(); if (!input.authorize()) throw new Error("group_skill_install_revoked"); };
  if (isAbsolute(input.args.source)) {
    const resolved = await resolver.resolve({ subjectId: input.agent.agentId, source: input.args.source,
      ...(input.args.ref === undefined ? {} : { ref: input.args.ref }), ...(input.args.subdirectory === undefined ? {} : { subdirectory: input.args.subdirectory }), signal: input.signal });
    try { return await installLibrarySource(library, { kind: "path", path: resolved.path }, { actor: input.actor, force: input.args.force, origin: resolved.provenance.source, beforeInstall }); }
    finally { await resolved.cleanup?.(); }
  }
  return importLibraryLink(library, resolver,
    { ...input.args, subjectId: input.agent.agentId },
    { actor: input.actor, signal: input.signal, beforeInstall: () => { if (!input.authorize()) throw new Error("group_skill_install_revoked"); } });
}

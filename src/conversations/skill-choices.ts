import { PLATFORM_OWNER_ACCOUNT_ID } from "../accounts/personal-tools/channel-ledger.ts";
import { join } from "node:path";
import { existsSync } from "node:fs";
import type { AgentDefinition, ConversationInstallation } from "../domain.ts";
import { GrantStore } from "../grants/store.ts";
import { libraryEntriesAt, resolveRunSkillScope, type SkillOwner } from "../skills/run-skill-scope.ts";
import { builtinSkillIndex } from "../skills/host-skills.ts";

/** Choices are metadata only. The run resolves live grants again; selecting a name never grants it. */
export function installationSkillChoices(root: string | null, hostAccountId: string, installation: ConversationInstallation, agent: AgentDefinition, accountEnabled: (accountId: string) => boolean) {
  const owner: SkillOwner = hostAccountId === PLATFORM_OWNER_ACCOUNT_ID ? { kind: "platform" } : { kind: "account", accountId: hostAccountId };
  const rootOf = (who: SkillOwner): string | null => root === null ? null : who.kind === owner.kind && (who.kind === "platform" || (owner.kind === "account" && who.accountId === owner.accountId)) ? root : owner.kind === "platform" && who.kind === "account" ? join(root, "users", who.accountId) : null;
  let grants: ReturnType<GrantStore["list"]> = [];
  if (root !== null && existsSync(join(root, "control", "capability-grants.sqlite"))) {
    const store = GrantStore.open(root);
    try { grants = store.list({ family: "skill", status: "active", audience: { kind: "installation_members", hostAccountId, ref: installation.installationId } })
      .filter(g => g.audience.bindingEpoch === null || g.audience.bindingEpoch === installation.bindingEpoch)
      .filter(g => g.principal.kind === "platform" || accountEnabled(g.principal.accountId)); }
    finally { store.close(); }
  }
  const resolved = resolveRunSkillScope({ agentSkills: agent.skills, builtinNames: builtinSkillIndex().map(s => s.name), ownerLibrary: { owner, entries: libraryEntriesAt(root) }, groupGrants: grants, libraryOf: who => libraryEntriesAt(rootOf(who)) });
  return { skills: [...agent.skills.map(s => ({ name: s.name, origin: "agent" })), ...resolved.loadedSkills.map(s => ({ name: s.name, origin: s.origin }))].sort((a,b) => a.name.localeCompare(b.name)) };
}

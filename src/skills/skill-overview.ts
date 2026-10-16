import type { AgentSkillRef } from "../domain.ts";
import type { CapabilityGrant } from "../grants/model.ts";
import { builtinSkillIndex } from "./host-skills.ts";
import { SkillProvenance, updateAvailableOf } from "./skill-library-provenance.ts";
import { resolveRunSkillScope, type ExtraSkillOrigin, type LibraryEntryInfo, type SkillOwner } from "./run-skill-scope.ts";
import type { SkillAccessLevel } from "./skill-access.ts";
import { describeSkillSource, type SkillSourceDisplay } from "./skill-source-display.ts";
import type { SkillLibrary } from "./skill-library.ts";

/** What the overview needs from the process that owns the Agents and grants; absent members mean "not visible from here". */
export interface SkillOverviewContext {
  /** Agents of the library owner; null when this process cannot see them (e.g. the operator asking about another account). */
  agents(owner: string): Array<{ agentId: string; displayName: string; selected: readonly AgentSkillRef[]; installed: readonly LibraryEntryInfo[] }> | null;
  /** Skill grants whose principal is the owner, with installation labels; null when this process cannot read grants. */
  sharedGrants?(owner: string): { grants: CapabilityGrant[]; installationLabel(installationId: string): string } | null;
}

export interface OverviewEffectiveSkill { name: string; origin: "builtin" | "agent" | ExtraSkillOrigin; level: SkillAccessLevel | null }
export interface SkillOverview {
  owner: string;
  library: Array<LibraryEntryInfo & { source: SkillSourceDisplay; installedAt: string; updateAvailable: boolean | null }>;
  agents: Array<{ agentId: string; displayName: string; installed: Array<LibraryEntryInfo & { enabled: boolean }> }>;
  agentsUnavailable?: true;
  shared: Array<{ grantId: string; installationId: string; label: string; items: Array<{ kind: string; name?: string }> }>;
  sharedUnavailable?: true;
  effective: Array<{ agentId: string; visible: OverviewEffectiveSkill[]; shadowed: Array<{ name: string; origin: ExtraSkillOrigin; by: string }> }>;
}

const ownerOf = (owner: string): SkillOwner => owner === "platform" ? { kind: "platform" } : { kind: "account", accountId: owner.slice("account:".length) };

/**
 * One answer to "what skills does this owner have and what does each Agent actually see". Never carries a server path.
 * The effective set deliberately leaves group grants out (they only apply per conversation); they are listed in `shared`.
 */
export function buildSkillOverview(library: SkillLibrary, owner: string, context: SkillOverviewContext | undefined): SkillOverview {
  const entries = library.list();
  const provenance = new SkillProvenance(library.root);
  const infos: LibraryEntryInfo[] = entries.map(({ name, digest, description, level }) => ({ name, digest, description, level }));
  const overview: SkillOverview = {
    owner,
    library: entries.map((entry) => ({
      name: entry.name, digest: entry.digest, description: entry.description, level: entry.level, access: entry.access,
      source: describeSkillSource(entry.source), installedAt: entry.installedAt,
      updateAvailable: updateAvailableOf(provenance.get(entry.name, entry.digest)),
    })),
    agents: [], shared: [], effective: [],
  };
  const agents = context?.agents(owner) ?? null;
  if (agents === null) overview.agentsUnavailable = true;
  const builtinNames = builtinSkillIndex().map((skill) => skill.name);
  for (const agent of agents ?? []) {
    overview.agents.push({
      agentId: agent.agentId, displayName: agent.displayName,
      installed: agent.installed.map((skill) => ({
        name: skill.name, digest: skill.digest, description: skill.description,
        ...(skill.level === undefined ? {} : { level: skill.level }), ...(skill.access === undefined ? {} : { access: skill.access }),
        enabled: agent.selected.some((ref) => ref.name === skill.name && ref.digest === skill.digest),
      })),
    });
    const resolved = resolveRunSkillScope({
      agentSkills: agent.selected, builtinNames, ownerLibrary: { owner: ownerOf(owner), entries: infos },
      groupGrants: [], libraryOf: () => [],
    });
    const visible: OverviewEffectiveSkill[] = [
      ...builtinNames.map((name) => ({ name, origin: "builtin" as const, level: null })),
      ...agent.selected.filter((ref) => !builtinNames.includes(ref.name)).map((ref) => ({
        name: ref.name, origin: "agent" as const, level: agent.installed.find((skill) => skill.name === ref.name)?.level ?? null,
      })),
      ...(resolved.extraSkillScope?.refs ?? []).map((ref) => ({ name: ref.name, origin: ref.origin as ExtraSkillOrigin, level: ref.level ?? null })),
    ];
    overview.effective.push({ agentId: agent.agentId, visible, shadowed: resolved.shadowed });
  }
  const grants = context?.sharedGrants?.(owner) ?? null;
  if (grants === null) overview.sharedUnavailable = true;
  else {
    for (const grant of grants.grants.filter((item) => item.family === "skill")) {
      const installationId = grant.audience.ref;
      overview.shared.push({
        grantId: grant.grantId, installationId, label: grants.installationLabel(installationId),
        items: grant.items.map((item) => ({ kind: item.kind, ...("name" in item && typeof item.name === "string" ? { name: item.name } : {}) })),
      });
    }
  }
  return overview;
}

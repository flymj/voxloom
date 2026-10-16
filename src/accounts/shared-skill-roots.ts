import { resolvePaths } from "../config/paths.ts";
import { readSettings } from "../config/settings.ts";
import { DEFAULT_SKILL_SOURCE_HOSTS } from "../config/settings.ts";
import { skillRootFailure, type SkillRootEntry } from "../config/skill-roots.ts";

/** Parent-only projection: no credential, model, or other platform setting enters the worker. */
export function platformSharedSkillRoots(platformRoot: string): SkillRootEntry[] {
  try {
    return readSettings(resolvePaths(platformRoot, {})).skillRoots
      .filter(root => skillRootFailure(platformRoot, root.path, { accountWorker: false, sharedRoot: true }) === null);
  } catch { return []; }
}

/** Parent-only projection of the platform Skill link host whitelist. */
export function platformSkillSourceHosts(platformRoot: string): string[] {
  try { return readSettings(resolvePaths(platformRoot, {})).skillSourceHosts; } catch { return [...DEFAULT_SKILL_SOURCE_HOSTS]; }
}

/** What a worker was started with: shared roots and the source host whitelist. A change to either reconfigures it. */
export function sharedSkillConfigSnapshot(rootsJson: string, hostsJson: string): string {
  return `${rootsJson}\n${hostsJson}`;
}

export function sharedSkillRootsSnapshot(platformRoot: string): string {
  return sharedSkillConfigSnapshot(JSON.stringify(platformSharedSkillRoots(platformRoot)), JSON.stringify(platformSkillSourceHosts(platformRoot)));
}

import { resolvePaths } from "../config/paths.ts";
import { platformWebAccessSnapshot } from "../web/platform-web-access.ts";
import { readSettings } from "../config/settings.ts";
import { DEFAULT_GIT_HOSTS, DEFAULT_REPO_CACHE, DEFAULT_SKILL_SOURCE_HOSTS, type RepoCacheSetting } from "../config/settings.ts";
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

/** Parent-only projection of the platform git host whitelist (R12). */
export function platformGitHosts(platformRoot: string): string[] {
  try { return readSettings(resolvePaths(platformRoot, {})).gitHosts; } catch { return [...DEFAULT_GIT_HOSTS]; }
}

/** Parent-only projection of the platform repository cache limits (R12). */
export function platformRepoCache(platformRoot: string): RepoCacheSetting {
  try { return readSettings(resolvePaths(platformRoot, {})).repoCache; } catch { return { ...DEFAULT_REPO_CACHE }; }
}

/** What a worker was started with: shared roots, the source host whitelist and the web access default. A change to either reconfigures it. */
export function sharedSkillConfigSnapshot(rootsJson: string, hostsJson: string, webAccess: string, gitHostsJson = ""): string {
  return `${rootsJson}\n${hostsJson}\n${webAccess}${gitHostsJson === "" ? "" : `\n${gitHostsJson}`}`;
}

export function sharedSkillRootsSnapshot(platformRoot: string): string {
  return sharedSkillConfigSnapshot(JSON.stringify(platformSharedSkillRoots(platformRoot)), JSON.stringify(platformSkillSourceHosts(platformRoot)), platformWebAccessSnapshot(platformRoot), JSON.stringify([platformGitHosts(platformRoot), platformRepoCache(platformRoot)]));
}

import { resolvePaths } from "../config/paths.ts";
import { readSettings } from "../config/settings.ts";
import { skillRootFailure, type SkillRootEntry } from "../config/skill-roots.ts";

/** Parent-only projection: no credential, model, or other platform setting enters the worker. */
export function platformSharedSkillRoots(platformRoot: string): SkillRootEntry[] {
  try {
    return readSettings(resolvePaths(platformRoot, {})).skillRoots
      .filter(root => skillRootFailure(platformRoot, root.path, { accountWorker: false, sharedRoot: true }) === null);
  } catch { return []; }
}

export function sharedSkillRootsSnapshot(platformRoot: string): string {
  return JSON.stringify(platformSharedSkillRoots(platformRoot));
}

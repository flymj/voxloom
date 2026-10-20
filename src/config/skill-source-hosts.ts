import { DEFAULT_SKILL_SOURCE_HOSTS, readSettings } from "./settings.ts";
import type { VoxLoomPaths } from "./paths.ts";

import { SKILL_SOURCE_HOSTS_ENV } from "./skill-roots.ts";
export { SKILL_SOURCE_HOSTS_ENV };

const HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;

/** The whitelist an account worker was started with; missing or malformed snapshots fall back to the default list. */
export function readSharedSkillSourceHosts(): string[] {
  const snapshot = process.env[SKILL_SOURCE_HOSTS_ENV];
  if (!snapshot || snapshot.length > 16_384) return [...DEFAULT_SKILL_SOURCE_HOSTS];
  try {
    const value: unknown = JSON.parse(snapshot);
    if (!Array.isArray(value) || value.length > 32 || value.some(host => typeof host !== "string" || !HOST.test(host))) return [...DEFAULT_SKILL_SOURCE_HOSTS];
    return value as string[];
  } catch { return [...DEFAULT_SKILL_SOURCE_HOSTS]; }
}

/** Account workers read the platform value from their environment; the platform process reads its own settings. */
export function effectiveSkillSourceHosts(paths: VoxLoomPaths): string[] {
  if (process.env.VOXLOOM_ACCOUNT_WORKER === "1") return readSharedSkillSourceHosts();
  try { return readSettings(paths).skillSourceHosts; } catch { return [...DEFAULT_SKILL_SOURCE_HOSTS]; }
}

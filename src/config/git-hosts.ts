import { DEFAULT_GIT_HOSTS, DEFAULT_REPO_CACHE, readSettings, type RepoCacheSetting } from "./settings.ts";
import type { VoxLoomPaths } from "./paths.ts";

/** Environment key through which an account worker receives the platform `gitHosts` snapshot. */
export const GIT_HOSTS_ENV = "VOXLOOM_GIT_HOSTS";

const HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;

/** The whitelist an account worker was started with; a missing or malformed snapshot falls back to the default list. */
export function readSharedGitHosts(): string[] {
  const snapshot = process.env[GIT_HOSTS_ENV];
  if (!snapshot || snapshot.length > 16_384) return [...DEFAULT_GIT_HOSTS];
  try {
    const value: unknown = JSON.parse(snapshot);
    if (!Array.isArray(value) || value.length > 32 || value.some(host => typeof host !== "string" || !HOST.test(host))) return [...DEFAULT_GIT_HOSTS];
    return value as string[];
  } catch { return [...DEFAULT_GIT_HOSTS]; }
}

/** Account workers read the platform value from their environment; the platform process reads its own settings. */
export function effectiveGitHosts(paths: VoxLoomPaths): string[] {
  if (process.env.VOXLOOM_ACCOUNT_WORKER === "1") return readSharedGitHosts();
  try { return readSettings(paths).gitHosts; } catch { return [...DEFAULT_GIT_HOSTS]; }
}

/** Environment key through which an account worker receives the platform `repoCache` snapshot. */
export const REPO_CACHE_ENV = "VOXLOOM_REPO_CACHE";

/** The cache limits an account worker was started with; a missing or malformed snapshot falls back to the defaults. */
export function readSharedRepoCache(): RepoCacheSetting {
  const snapshot = process.env[REPO_CACHE_ENV];
  const fallback: RepoCacheSetting = { ...DEFAULT_REPO_CACHE };
  if (!snapshot || snapshot.length > 1_024) return fallback;
  try {
    const value = JSON.parse(snapshot) as Partial<RepoCacheSetting> | null;
    if (value === null || typeof value !== "object") return fallback;
    const { maxBytes, maxAgeDays } = value;
    if (!Number.isSafeInteger(maxBytes) || (maxBytes as number) < 0 || !Number.isSafeInteger(maxAgeDays) || (maxAgeDays as number) < 0) return fallback;
    return { maxBytes: maxBytes as number, maxAgeDays: maxAgeDays as number };
  } catch { return fallback; }
}

export function effectiveRepoCache(paths: VoxLoomPaths): RepoCacheSetting {
  if (process.env.VOXLOOM_ACCOUNT_WORKER === "1") return readSharedRepoCache();
  try { return readSettings(paths).repoCache; } catch { return { ...DEFAULT_REPO_CACHE }; }
}

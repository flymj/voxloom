export const TOKEN_KEY = "voxloom.workbench.token";
export const RAIL_COLLAPSED_KEY = "voxloom.workbench.rail.collapsed";
const LEGACY_COLLAPSED_TEAMS_KEY = "voxloom.workbench.collapsed-teams";

export interface RailCollapsed {
  sections: string[];
  teams: string[];
}

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** `{ sections, teams }`; the pre-redesign key held a bare array of team ids and is read as `teams` until the first write under the new key. */
export function readRailCollapsed(): RailCollapsed {
  try {
    const store = storage();
    if (store === null) return { sections: [], teams: [] };
    const raw = store.getItem(RAIL_COLLAPSED_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const value = parsed as { sections?: unknown; teams?: unknown };
        return { sections: stringList(value.sections), teams: stringList(value.teams) };
      }
    }
    const legacy = store.getItem(LEGACY_COLLAPSED_TEAMS_KEY);
    return { sections: [], teams: legacy ? stringList(JSON.parse(legacy)) : [] };
  } catch {
    return { sections: [], teams: [] };
  }
}

export function writeRailCollapsed(value: RailCollapsed): void {
  try {
    storage()?.setItem(RAIL_COLLAPSED_KEY, JSON.stringify({ sections: value.sections, teams: value.teams }));
  } catch {
    // per-viewer convenience only
  }
}

export function readStoredToken(): string {
  try {
    return storage()?.getItem(TOKEN_KEY) || "";
  } catch {
    return "";
  }
}

export function writeStoredToken(token: string): void {
  try {
    storage()?.setItem(TOKEN_KEY, token);
  } catch {
    // the token then lasts for this page only
  }
}

export function clearStoredToken(): void {
  try {
    storage()?.removeItem(TOKEN_KEY);
  } catch {
    // nothing stored that could be cleared
  }
}

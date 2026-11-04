/**
 * The build's enabled feature list, shipped by the server in the session payload (`features`). Until a session says
 * otherwise (and for a server that predates the field) every feature counts as enabled, so the client never hides a
 * page it cannot prove is absent.
 */
export type ClientFeature =
  | "channel:feishu" | "channel:pzone" | "channel:chat" | "channel:board"
  | "a2a" | "qca" | "teams" | "announcements" | "routines" | "ops" | "coding-pipeline" | "group-memory-basic" | "group-memory" | "personal-memory";

let enabled: ReadonlySet<string> | null = null;
const listeners = new Set<() => void>();

export function setEnabledFeatures(list: unknown): void {
  enabled = Array.isArray(list) ? new Set(list.filter((item): item is string => typeof item === "string")) : null;
  for (const listener of listeners) listener();
}

export function enabledFeatureList(): readonly string[] | null { return enabled === null ? null : [...enabled]; }
export function featureOn(feature: ClientFeature): boolean { return enabled === null || enabled.has(feature); }
export function onFeaturesChanged(listener: () => void): () => void { listeners.add(listener); return () => { listeners.delete(listener); }; }

/** The feature each operator feature-page key depends on; keys not listed are main-line pages. */
const PAGE_FEATURE: Readonly<Record<string, ClientFeature>> = {
  teams: "teams", targets: "ops", healthBoards: "ops", healthSchedules: "routines", healthAnnouncements: "announcements",
  personalMemory: "personal-memory",
};
export function pageEnabled(key: string): boolean {
  const feature = PAGE_FEATURE[key];
  return feature === undefined || featureOn(feature);
}

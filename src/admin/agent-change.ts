import { thinkingEffortSchema, pzoneAccessSchema, type AgentDefinition } from "../domain.ts";

export type AgentChangeTier = "direct" | "confirm";

export interface AgentChangeItem {
  key: string;
  field: string;
  tier: AgentChangeTier;
  before: unknown;
  after: unknown;
}

export interface AgentChangeClassification {
  items: AgentChangeItem[];
  forbidden: string[];
}

export const ASSISTANT_FIELDS = [
  "displayName", "serviceProfile", "instructions", "dreamTime", "modelId", "memoryModelId", "backupModelId",
  "thinkingEffort", "limits", "skills", "knowloomKbs",
  "discloseKnowledgeSources", "discloseCodePaths", "pzoneAccess", "a2aPublished",
  "workspaceDirectories", "mcpServers", "readOnly", "continuousTask",
] as const;
export type AssistantField = (typeof ASSISTANT_FIELDS)[number];

export const FORBIDDEN_AGENT_FIELDS = [
  "kind", "qcaAgentId", "qcaEnvironmentId", "a2aCardUrl", "a2aAuth", "a2aSkills", "a2aCertPin", "a2aAllowPrivate", "a2aPeerPublicKey", "a2aRelayUrl", "a2aRelayCertPin", "enabled",
] as const;

export type AgentLike = Pick<AgentDefinition, AssistantField | (typeof FORBIDDEN_AGENT_FIELDS)[number]>;

// Higher means more reasoning budget; null (no override) is lowest, "auto" (model-chosen, unbounded) highest.
const EFFORT_ORDER: readonly string[] = [
  ...thinkingEffortSchema.options.filter(value => value !== "auto"), "auto",
];
const PZONE_ORDER: readonly string[] = pzoneAccessSchema.options;

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const effortRank = (value: string | null): number => value === null ? -1 : EFFORT_ORDER.indexOf(value);
const limitRank = (value: number | null | undefined): number => value == null ? Infinity : value;

function setItems<T>(
  field: string, before: readonly T[], after: readonly T[], id: (value: T) => string,
): AgentChangeItem[] {
  const items: AgentChangeItem[] = [];
  const beforeIds = new Map(before.map(value => [id(value), value]));
  const afterIds = new Map(after.map(value => [id(value), value]));
  for (const [name, value] of afterIds) {
    if (!beforeIds.has(name)) items.push({ key: `${field}+:${name}`, field, tier: "confirm", before: null, after: value });
    else if (!same(beforeIds.get(name), value)) items.push({ key: `${field}~:${name}`, field, tier: "confirm", before: beforeIds.get(name), after: value });
  }
  for (const [name, value] of beforeIds) {
    if (!afterIds.has(name)) items.push({ key: `${field}-:${name}`, field, tier: "direct", before: value, after: null });
  }
  return items;
}

/**
 * Added entries confirm; changed entries confirm when access widens (read_only to read_write)
 * or the entry becomes the default; removed entries are direct.
 */
function workspaceDirectoryItems(
  before: AgentLike["workspaceDirectories"], after: AgentLike["workspaceDirectories"],
): AgentChangeItem[] {
  const field = "workspaceDirectories";
  const id = (entry: AgentLike["workspaceDirectories"][number]) => entry.kind === "home" ? "home" : entry.path;
  const items: AgentChangeItem[] = [];
  const beforeIds = new Map(before.map(entry => [id(entry), entry]));
  const afterIds = new Map(after.map(entry => [id(entry), entry]));
  for (const [name, entry] of afterIds) {
    const previous = beforeIds.get(name);
    if (previous === undefined) items.push({ key: `${field}+:${name}`, field, tier: "confirm", before: null, after: entry });
    else if (!same(previous, entry)) {
      const widens = previous.access === "read_only" && entry.access === "read_write";
      // The home becoming default again (after a default path entry was removed) never widens anything.
      const becomesDefault = entry.kind !== "home" && !previous.isDefault && entry.isDefault;
      items.push({ key: `${field}~:${name}`, field, tier: widens || becomesDefault ? "confirm" : "direct", before: previous, after: entry });
    }
  }
  for (const [name, entry] of beforeIds) {
    if (!afterIds.has(name)) items.push({ key: `${field}-:${name}`, field, tier: "direct", before: entry, after: null });
  }
  return items;
}

export function classifyAgentChange(before: AgentLike, after: AgentLike): AgentChangeClassification {
  const items: AgentChangeItem[] = [];
  const push = (key: string, field: string, tier: AgentChangeTier, from: unknown, to: unknown) => {
    items.push({ key, field, tier, before: from, after: to });
  };
  for (const field of ["displayName", "serviceProfile", "instructions", "dreamTime"] as const) {
    if (!same(before[field], after[field])) push(field, field, "direct", before[field], after[field]);
  }
  for (const field of ["modelId", "memoryModelId"] as const) {
    if (before[field] !== after[field]) push(field, field, "confirm", before[field], after[field]);
  }
  if ((before.backupModelId ?? null) !== (after.backupModelId ?? null)) {
    push("backupModelId", "backupModelId", after.backupModelId == null ? "direct" : "confirm", before.backupModelId ?? null, after.backupModelId ?? null);
  }
  if (before.thinkingEffort !== after.thinkingEffort) {
    push("thinkingEffort", "thinkingEffort",
      effortRank(after.thinkingEffort) > effortRank(before.thinkingEffort) ? "confirm" : "direct",
      before.thinkingEffort, after.thinkingEffort);
  }
  if (before.pzoneAccess !== after.pzoneAccess) {
    push("pzoneAccess", "pzoneAccess",
      PZONE_ORDER.indexOf(after.pzoneAccess) > PZONE_ORDER.indexOf(before.pzoneAccess) ? "confirm" : "direct",
      before.pzoneAccess, after.pzoneAccess);
  }
  for (const field of ["a2aPublished", "discloseKnowledgeSources", "discloseCodePaths"] as const) {
    if (before[field] !== after[field]) push(field, field, after[field] ? "confirm" : "direct", before[field], after[field]);
  }
  if (!same(before.continuousTask, after.continuousTask)) {
    push("continuousTask", "continuousTask", after.continuousTask?.enabled ? "confirm" : "direct", before.continuousTask, after.continuousTask);
  }
  // Leaving read-only widens what the Agent may do; entering it never does.
  if (before.readOnly !== after.readOnly) push("readOnly", "readOnly", before.readOnly ? "confirm" : "direct", before.readOnly, after.readOnly);
  const limitNames = new Set([...Object.keys(before.limits), ...Object.keys(after.limits)]);
  for (const name of limitNames) {
    const from = (before.limits as Record<string, number | null>)[name] ?? null;
    const to = (after.limits as Record<string, number | null>)[name] ?? null;
    if (from !== to) push(`limits.${name}`, "limits", limitRank(to) > limitRank(from) ? "confirm" : "direct", from, to);
  }
  items.push(
    ...setItems("knowloomKbs", before.knowloomKbs, after.knowloomKbs, ref => ref),
    ...setItems("skills", before.skills, after.skills, skill => skill.name),
    ...setItems("mcpServers", before.mcpServers, after.mcpServers, id => id),
    ...workspaceDirectoryItems(before.workspaceDirectories, after.workspaceDirectories),
  );
  const forbidden = FORBIDDEN_AGENT_FIELDS.filter(field => !same(before[field], after[field]));
  return { items, forbidden };
}

/** The `mcpServers` items of a change to one id list (create passes an empty `before`). */
export function mcpServerChangeItems(before: readonly string[], after: readonly string[]): AgentChangeItem[] {
  return setItems("mcpServers", before, after, id => id);
}

export function confirmationKeys(items: readonly AgentChangeItem[]): string[] {
  return items.filter(item => item.tier === "confirm").map(item => item.key);
}

/** Allowed-field patch that restores `oldDef` values over `currentDef`; forbidden fields that differ are reported, never patched. */
export function patchFromDefinition(oldDef: AgentLike, currentDef: AgentLike): { patch: Partial<AgentLike>; skipped: string[] } {
  const patch: Record<string, unknown> = {};
  for (const field of ASSISTANT_FIELDS) {
    if (!same(oldDef[field], currentDef[field])) patch[field] = oldDef[field];
  }
  return { patch: patch as Partial<AgentLike>, skipped: classifyAgentChange(currentDef, oldDef).forbidden };
}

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
  "displayName", "serviceProfile", "instructions", "dreamTime", "modelId", "memoryModelId",
  "thinkingEffort", "limits", "skills", "knowloomKbs", "capabilityPacks",
  "discloseKnowledgeSources", "discloseCodePaths", "pzoneAccess", "codingExecutionMode", "a2aPublished",
] as const;
export type AssistantField = (typeof ASSISTANT_FIELDS)[number];

export const FORBIDDEN_AGENT_FIELDS = [
  "kind", "qcaAgentId", "qcaEnvironmentId", "a2aCardUrl", "a2aAuth", "a2aSkills", "enabled",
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

export function classifyAgentChange(before: AgentLike, after: AgentLike): AgentChangeClassification {
  const items: AgentChangeItem[] = [];
  const push = (key: string, field: string, tier: AgentChangeTier, from: unknown, to: unknown) => {
    items.push({ key, field, tier, before: from, after: to });
  };
  for (const field of ["displayName", "serviceProfile", "instructions", "dreamTime"] as const) {
    if (!same(before[field], after[field])) push(field, field, "direct", before[field], after[field]);
  }
  for (const field of ["modelId", "memoryModelId", "codingExecutionMode"] as const) {
    if (before[field] !== after[field]) push(field, field, "confirm", before[field], after[field]);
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
  const limitNames = new Set([...Object.keys(before.limits), ...Object.keys(after.limits)]);
  for (const name of limitNames) {
    const from = (before.limits as Record<string, number | null>)[name] ?? null;
    const to = (after.limits as Record<string, number | null>)[name] ?? null;
    if (from !== to) push(`limits.${name}`, "limits", limitRank(to) > limitRank(from) ? "confirm" : "direct", from, to);
  }
  items.push(
    ...setItems("knowloomKbs", before.knowloomKbs, after.knowloomKbs, ref => ref),
    ...setItems("capabilityPacks", before.capabilityPacks, after.capabilityPacks, pack => pack),
    ...setItems("skills", before.skills, after.skills, skill => skill.name),
  );
  const forbidden = FORBIDDEN_AGENT_FIELDS.filter(field => !same(before[field], after[field]));
  return { items, forbidden };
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

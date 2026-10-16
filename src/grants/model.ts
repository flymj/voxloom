import { z } from "zod";
import { MCP_SERVER_ID_PATTERN } from "../config/settings.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../accounts/personal-tools/channel-ledger.ts";
import type { SkillAccessLevel } from "../skills/skill-access.ts";

/** The host account id of platform-owned installations. */
export const GRANT_PLATFORM_HOST_ID = PLATFORM_OWNER_ACCOUNT_ID;

export const GRANT_FAMILIES = ["mcp", "plugin", "skill"] as const;
export const GrantFamilySchema = z.enum(GRANT_FAMILIES);
export type GrantFamily = z.infer<typeof GrantFamilySchema>;
export const GRANT_STATUSES = ["active", "suspended", "revoked"] as const;
export type GrantStatus = (typeof GRANT_STATUSES)[number];

/** mcp and plugin grants lend credentials (they change the run's principal); skill grants only share content. */
export function isCredentialFamily(family: GrantFamily): boolean { return family !== "skill"; }

const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const GrantItemSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("mcp_tool"), serverId: z.string().regex(new RegExp(MCP_SERVER_ID_PATTERN)), tool: z.string().min(1).max(256),
    access: z.enum(["read", "write"]) }).strict(),
  z.object({ kind: z.literal("plugin"), pluginId: z.string().min(1).max(128), access: z.null().optional() }).strict(),
  z.object({ kind: z.literal("skill"), name: z.string().min(1).max(128).regex(KEBAB), access: z.null().optional() }).strict(),
  z.object({ kind: z.literal("skill_library"), all: z.literal(true), access: z.null().optional() }).strict(),
]);
export type GrantItem = z.infer<typeof GrantItemSchema>;

export const FAMILY_ITEM_KINDS: Record<GrantFamily, ReadonlyArray<GrantItem["kind"]>> = {
  mcp: ["mcp_tool"], plugin: ["plugin"], skill: ["skill", "skill_library"],
};

export const GrantItemsSchema = z.array(GrantItemSchema).min(1).max(256);

/** The kind, ref and access columns of an item; ref is canonical (keys in a fixed order). */
export function itemParts(item: GrantItem): { kind: GrantItem["kind"]; ref: Record<string, unknown>; access: "read" | "write" | null } {
  switch (item.kind) {
    case "mcp_tool": return { kind: item.kind, ref: { serverId: item.serverId, tool: item.tool }, access: item.access };
    case "plugin": return { kind: item.kind, ref: { pluginId: item.pluginId }, access: null };
    case "skill": return { kind: item.kind, ref: { name: item.name }, access: null };
    case "skill_library": return { kind: item.kind, ref: { all: true }, access: null };
  }
}
/** Identity of an item for duplicate and expansion checks (access excluded). */
export function itemKey(item: GrantItem): string { const p = itemParts(item); return JSON.stringify([p.kind, p.ref]); }

export function itemFromParts(kind: string, refJson: string, access: string | null): GrantItem {
  const ref = JSON.parse(refJson) as Record<string, unknown>;
  return GrantItemSchema.parse(access === null ? { kind, ...ref } : { kind, ...ref, access });
}

const Budget = z.number().int().min(0).max(1_000_000);
export const GrantPolicySchema = z.object({
  confirmWrites: z.enum(["requester", "principal", "none"]),
  delivery: z.enum(["audience_public", "requester_private"]),
  budgets: z.object({ perRun: Budget.optional(), perRunWrites: Budget.optional(), perHourWrites: Budget.optional(), concurrentRuns: Budget.optional() }).strict(),
  network: z.boolean(),
  /** Skill grants: the highest skill access level this grant shares. Absent on grants that predate levels (treated as write). */
  maxLevel: z.enum(["read", "write", "high"]).optional(),
}).strict();
export type GrantPolicy = z.infer<typeof GrantPolicySchema>;

export function defaultPolicy(family: GrantFamily): GrantPolicy {
  switch (family) {
    case "mcp": return { confirmWrites: "requester", delivery: "audience_public", budgets: { perRun: 16, perRunWrites: 4, perHourWrites: 20 }, network: false };
    case "plugin": return { confirmWrites: "none", delivery: "audience_public", budgets: { concurrentRuns: 2 }, network: true };
    case "skill": return { confirmWrites: "none", delivery: "audience_public", budgets: {}, network: true };
  }
}

export const GrantBindingsSchema = z.object({
  fingerprints: z.record(z.string(), z.string()).optional(),
  pluginGenerations: z.record(z.string(), z.number().int().min(0)).optional(),
}).strict();
export type GrantBindings = z.infer<typeof GrantBindingsSchema>;

export const GrantAudienceSchema = z.object({
  kind: z.enum(["installation_members", "self", "a2a_key", "schedule", "child_of"]),
  hostAccountId: z.string().min(1).max(128),
  ref: z.string().min(1).max(256),
  bindingEpoch: z.number().int().min(0).nullable(),
}).strict();
export type GrantAudience = z.infer<typeof GrantAudienceSchema>;

export const GrantPrincipalSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("platform") }).strict(),
  z.object({ kind: z.literal("account"), accountId: z.string().min(1).max(128) }).strict(),
]);
export type GrantPrincipal = z.infer<typeof GrantPrincipalSchema>;

export const GrantActorSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("operator") }).strict(),
  z.object({ kind: z.literal("account"), accountId: z.string().min(1).max(128) }).strict(),
]);
export type GrantActor = z.infer<typeof GrantActorSchema>;

export interface CapabilityGrant {
  grantId: string; schemaVersion: number; revision: number;
  family: GrantFamily; status: GrantStatus; statusReason: string | null;
  principal: GrantPrincipal; audience: GrantAudience;
  items: GrantItem[]; policy: GrantPolicy; bindings: GrantBindings;
  issuedBy: GrantActor; createdAt: number; updatedAt: number;
}

/** What a caller supplies to create a grant; policy defaults per family. */
export interface GrantDraft {
  family: GrantFamily; principal: GrantPrincipal; audience: GrantAudience;
  items: GrantItem[]; policy?: Partial<Omit<GrantPolicy, "budgets">> & { budgets?: GrantPolicy["budgets"] }; bindings?: GrantBindings;
}
export interface GrantPatch { items?: GrantItem[]; policy?: GrantDraft["policy"]; bindings?: GrantBindings }

export type GrantErrorCode = "grant_invalid" | "grant_not_found" | "grant_forbidden" | "grant_conflict"
  | "grant_credential_conflict" | "grant_revision_conflict" | "confirmation_required";

/** Validate a family's items: allowed kinds, no duplicates, skill / skill_library never mixed. Returns an error message or null. */
export function itemsProblem(family: GrantFamily, items: GrantItem[]): string | null {
  const allowed = FAMILY_ITEM_KINDS[family];
  for (const i of items) if (!allowed.includes(i.kind)) return `item kind ${i.kind} not allowed in ${family} grants`;
  const keys = new Set(items.map(itemKey));
  if (keys.size !== items.length) return "duplicate items";
  if (family === "skill" && items.some((i) => i.kind === "skill_library") && items.some((i) => i.kind === "skill"))
    return "skill and skill_library items cannot be mixed";
  if (family === "skill" && items.filter((i) => i.kind === "skill_library").length > 1) return "duplicate items";
  return null;
}

/** What the store needs to know about skill levels to word and require confirmations; the admin service supplies it. */
export interface SkillGrantLevels {
  /** Effective level of a named skill in the principal's library; null when it is not there. */
  levelOf(principal: GrantPrincipal, name: string): SkillAccessLevel | null;
  /** The principal's whole library: counts per level and the highest level present. */
  library(principal: GrantPrincipal): { read: number; write: number; high: number; max: SkillAccessLevel };
}

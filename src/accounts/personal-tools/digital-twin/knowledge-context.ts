import { createHash } from "node:crypto";
import { z } from "zod";
import type { TwinGroupKnowledgeGrant, TwinKnowledgeSelection } from "./model.ts";
import { parseKbRef } from "../../../knowledge/kb-ref.ts";
import { resolveTwinKnowledgeSelection, twinKnowledgeRefsSchema, twinKnowledgeSelectionSchema } from "./knowledge-selection.ts";

const revision = z.number().int().positive().safe();
export const visibleKnowledgeBaseView = z.object({
  ref: z.string().min(1).max(512),
  source: z.enum(["self", "provisioned", "user", "shared"]),
  sourceId: z.string().min(1).max(128),
  label: z.string().min(1).max(512),
  kbId: z.string().min(1).max(256),
  name: z.string().min(1).max(512),
  queryable: z.boolean(),
  docs: z.number().int().nonnegative().safe(),
}).strict();
export const twinKnowledgeCatalogView = z.object({
  status: z.enum(["ready", "partial", "unavailable"]),
  kbs: z.array(visibleKnowledgeBaseView).max(500),
  sourceVersions: z.record(z.string().min(1).max(128), z.string().min(1).max(512)),
}).strict();

export type TwinKnowledgeCatalogView = z.infer<typeof twinKnowledgeCatalogView>;
/** Admission consumes only non-unavailable contexts. Unknown refs are a wire-only unavailable representation. */
export type TwinKnowledgeContextView = {
  agentRevision: number;
  agentRefs: string[];
  selection: TwinKnowledgeSelection;
  selectedRefs: string[];
  catalog: Omit<TwinKnowledgeCatalogView, "sourceVersions"> & { sourceVersions?: Record<string, string> };
};

/** Null refs are an explicit unavailable reading, never an empty Agent default. */
const twinKnowledgeContextWire = z.object({
  agentRevision: revision,
  agentRefs: twinKnowledgeRefsSchema.nullable(),
  selection: twinKnowledgeSelectionSchema,
  selectedRefs: twinKnowledgeRefsSchema.nullable(),
  catalog: twinKnowledgeCatalogView,
}).strict().superRefine((value, context) => {
  if ((value.agentRefs === null) !== (value.selectedRefs === null) || (value.agentRefs === null && value.catalog.status !== "unavailable")) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Unknown Agent refs require an unavailable catalog." });
    return;
  }
  if (value.agentRefs === null || value.selectedRefs === null) return;
  const expected = value.selection.mode === "inherit" ? value.agentRefs : value.selection.kbRefs;
  if (JSON.stringify(value.selectedRefs) !== JSON.stringify(expected)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Selected refs do not match the stored selection." });
  }
  if (value.catalog.status !== "unavailable" && !twinKnowledgeSourceVersionsCover(value.catalog, value.selectedRefs)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Ready knowledge must version every selected source." });
  }
});
export const twinKnowledgeContextView = twinKnowledgeContextWire as unknown as z.ZodType<TwinKnowledgeContextView, z.ZodTypeDef, any>;
export type TwinVisibleKnowledgeBase = z.infer<typeof visibleKnowledgeBaseView>;
export interface TwinKnowledgeContextFact {
  agentRevision: number;
  agentRefs: readonly string[];
  catalog: TwinKnowledgeCatalogView;
}

export function twinKnowledgeSourceVersionsCover(catalog: TwinKnowledgeCatalogView, refs: readonly string[]): boolean {
  return refs.every(ref => {
    const sourceId = parseKbRef(ref)?.sourceId;
    return sourceId !== undefined && typeof catalog.sourceVersions[sourceId] === "string" && catalog.sourceVersions[sourceId]!.length > 0;
  });
}

/** Current catalog proof for exactly the refs whose access is being authorized. */
export function twinKnowledgeRefsAvailable(fact: TwinKnowledgeContextFact, refs: readonly string[]): boolean {
  if (fact.catalog.status === "unavailable" || !twinKnowledgeSourceVersionsCover(fact.catalog, refs)) return false;
  const visible = new Map(fact.catalog.kbs.map(kb => [kb.ref, kb]));
  return refs.every(ref => visible.get(ref)?.queryable === true);
}

/** Revalidate subset containment as well as the effective refs at an enable/commit fence. */
export function twinKnowledgeGrantCurrent(fact: TwinKnowledgeContextFact, selection: TwinKnowledgeSelection, grant: TwinGroupKnowledgeGrant | undefined): boolean {
  if (grant === undefined || (grant.mode !== "follow_twin" && grant.items.length === 0)) return true;
  if (new Set(grant.items).size !== grant.items.length || (grant.mode === "follow_twin" && grant.items.length !== 0)) return false;
  const resolved = resolveTwinKnowledgeSelection(fact.agentRefs, selection, grant);
  if (grant.mode !== "follow_twin" && grant.items.some(ref => !resolved.selectedRefs.includes(ref))) return false;
  return twinKnowledgeRefsAvailable(fact, resolved.effectiveRefs);
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  return JSON.stringify(value);
}

/** Pure confirmation evidence. Runtime authorization stays in the host/store fence. */
export function twinKnowledgeFingerprint(input: {
  agentRefs: readonly string[];
  selection: TwinKnowledgeSelection;
  grant: TwinGroupKnowledgeGrant;
  catalog: TwinKnowledgeCatalogView;
}): string {
  return createHash("sha256").update(canonical(input)).digest("hex");
}

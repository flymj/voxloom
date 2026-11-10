import {z} from "zod";
import {parseKbRef} from "../../../knowledge/kb-ref.ts";
import {fail} from "../control-validation.ts";
import type {TwinGroupKnowledgeGrant,TwinKnowledgeSelection} from "./model.ts";

export const twinKnowledgeRefsSchema = z.array(z.string().refine(value => parseKbRef(value) !== null)).max(16)
  .refine(items => new Set(items).size === items.length);

export const twinKnowledgeSelectionSchema = z.discriminatedUnion("mode", [
  z.object({mode:z.literal("inherit")}).strict(),
  z.object({mode:z.literal("custom"),kbRefs:twinKnowledgeRefsSchema}).strict(),
]);

/** New and legacy twins without a stored selection inherit the Agent's current refs. */
export function normalizeTwinKnowledgeSelection(input: unknown): TwinKnowledgeSelection {
  if (input === undefined) return {mode:"inherit"};
  const parsed = twinKnowledgeSelectionSchema.safeParse(input);
  if (!parsed.success) fail("INVALID_INPUT");
  return JSON.parse(JSON.stringify(parsed.data)) as TwinKnowledgeSelection;
}

export function resolveTwinKnowledgeSelection(
  agentRefs: readonly string[],
  selection: TwinKnowledgeSelection,
  grant: TwinGroupKnowledgeGrant | undefined,
): {selectedRefs:string[];effectiveRefs:string[]} {
  const selectedRefs = selection.mode === "inherit" ? [...agentRefs] : [...selection.kbRefs];
  if (grant === undefined) return {selectedRefs,effectiveRefs:[]};
  if (grant.mode === "follow_twin") return {selectedRefs,effectiveRefs:[...selectedRefs]};
  const allowed = new Set(grant.items);
  return {selectedRefs,effectiveRefs:selectedRefs.filter(ref => allowed.has(ref))};
}

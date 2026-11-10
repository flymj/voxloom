import { createHash } from "node:crypto";
import { z } from "zod";
import { parseKbRef } from "../../../knowledge/kb-ref.ts";
import { fail } from "../control-validation.ts";
import { resolveTwinKnowledgeSelection, twinKnowledgeSelectionSchema } from "./knowledge-selection.ts";
import type { TwinGroupKnowledgeGrant, TwinKnowledgeSelection } from "./model.ts";

const kbRefSchema = z.string().refine(value => parseKbRef(value) !== null);
const kbRefsSchema = z.array(kbRefSchema).max(16)
  .refine(items => new Set(items).size === items.length);

/**
 * Host-computed digest of non-secret source identity, never the original token, URL, path or timestamp.
 * Hosts must hash existing source identities; a raw bearer token must never be reused as a version.
 */
const sourceVersionSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const sourceVersionsSchema = z.record(sourceVersionSchema);

function selectedSourceIds(refs: readonly string[]): Set<string> {
  return new Set(refs.map(ref => parseKbRef(ref)!.sourceId));
}

function hasExactSourceVersions(refs: readonly string[], versions: Record<string, string>): boolean {
  const expected = selectedSourceIds(refs);
  const actual = Object.keys(versions);
  return actual.length === expected.size && actual.every(sourceId => expected.has(sourceId));
}

export const twinKnowledgeSnapshotSchema = z.object({
  version: z.literal(1),
  selectionMode: z.enum(["inherit", "custom"]),
  selectedRefs: kbRefsSchema,
  effectiveRefs: kbRefsSchema,
  sourceVersions: sourceVersionsSchema,
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict().superRefine((snapshot, context) => {
  const selected = new Set(snapshot.selectedRefs);
  if (snapshot.effectiveRefs.some(ref => !selected.has(ref))) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["effectiveRefs"], message: "Effective refs must be selected refs." });
  }
  if (!hasExactSourceVersions(snapshot.effectiveRefs, snapshot.sourceVersions)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["sourceVersions"], message: "Source versions must exactly cover selected sources." });
  }
});

export type TwinKnowledgeSnapshot = z.infer<typeof twinKnowledgeSnapshotSchema>;

/** Trusted host authority only. Snapshot-shaped HTTP fields have no place in this input. */
export interface TwinKnowledgeSnapshotInput {
  agentRefs: readonly string[];
  selection: TwinKnowledgeSelection;
  grant?: TwinGroupKnowledgeGrant | undefined;
  sourceVersions: Readonly<Record<string, string>>;
}

const grantSchema = z.object({
  items: kbRefsSchema,
  mode: z.enum(["subset", "follow_twin"]).optional(),
}).strict().refine(grant => grant.mode !== "follow_twin" || grant.items.length === 0);

function sortedVersions(input: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.keys(input).sort().map(sourceId => [sourceId, input[sourceId]!]));
}

/** Structural normalization does not authorize a snapshot; use current-equivalence against trusted host state. */
export function normalizeTwinKnowledgeSnapshot(input: unknown): TwinKnowledgeSnapshot {
  const parsed = twinKnowledgeSnapshotSchema.safeParse(input);
  if (!parsed.success) fail("INVALID_INPUT");
  return {
    version: 1,
    selectionMode: parsed.data.selectionMode,
    selectedRefs: [...parsed.data.selectedRefs],
    effectiveRefs: [...parsed.data.effectiveRefs],
    sourceVersions: sortedVersions(parsed.data.sourceVersions),
    fingerprint: parsed.data.fingerprint,
  };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function fingerprint(input: {
  selectionMode: "inherit" | "custom";
  selectedRefs: readonly string[];
  effectiveRefs: readonly string[];
  grant: TwinGroupKnowledgeGrant | undefined;
  sourceVersions: Record<string, string>;
}): string {
  const grant = input.grant === undefined
    ? { mode: "none", items: [] as string[] }
    : { mode: input.grant.mode ?? "subset", items: [...input.grant.items].sort() };
  return createHash("sha256").update(canonical({
    format: "voxloom.twin-knowledge-snapshot.v1",
    selectionMode: input.selectionMode,
    selectedRefs: [...input.selectedRefs].sort(),
    effectiveRefs: [...input.effectiveRefs].sort(),
    grant,
    sourceVersions: sortedVersions(input.sourceVersions),
  }), "utf8").digest("hex");
}

export function createTwinKnowledgeSnapshot(input: TwinKnowledgeSnapshotInput): TwinKnowledgeSnapshot {
  const agentRefs = kbRefsSchema.safeParse(input.agentRefs);
  const selection = twinKnowledgeSelectionSchema.safeParse(input.selection);
  const grant = input.grant === undefined ? undefined : grantSchema.safeParse(input.grant);
  const sourceVersions = sourceVersionsSchema.safeParse(input.sourceVersions);
  if (!agentRefs.success || !selection.success || grant?.success === false || !sourceVersions.success) fail("INVALID_INPUT");

  const trustedGrant = grant?.data as TwinGroupKnowledgeGrant | undefined;
  const resolved = resolveTwinKnowledgeSelection(agentRefs.data, selection.data, trustedGrant);
  if (!hasExactSourceVersions(resolved.effectiveRefs, sourceVersions.data)) fail("INVALID_INPUT");
  const normalizedVersions = sortedVersions(sourceVersions.data);
  const selectionMode = selection.data.mode;
  return {
    version: 1,
    selectionMode,
    selectedRefs: [...resolved.selectedRefs],
    effectiveRefs: [...resolved.effectiveRefs],
    sourceVersions: normalizedVersions,
    fingerprint: fingerprint({
      selectionMode,
      selectedRefs: resolved.selectedRefs,
      effectiveRefs: resolved.effectiveRefs,
      grant: trustedGrant,
      sourceVersions: normalizedVersions,
    }),
  };
}

/** Canonical object keys are order-independent; ref arrays remain order-sensitive UI state. */
export function twinKnowledgeSnapshotsEqual(left: unknown, right: unknown): boolean {
  const a = twinKnowledgeSnapshotSchema.safeParse(left);
  const b = twinKnowledgeSnapshotSchema.safeParse(right);
  return a.success && b.success && canonical(a.data) === canonical(b.data);
}

/** Rebuild from trusted current authority; absent, malformed or caller-forged snapshots fail closed. */
export function isTwinKnowledgeSnapshotCurrent(snapshot: unknown, current: TwinKnowledgeSnapshotInput): boolean {
  try {
    return twinKnowledgeSnapshotsEqual(snapshot, createTwinKnowledgeSnapshot(current));
  } catch {
    return false;
  }
}

import { parseKbRef } from "../../../knowledge/kb-ref.ts";
import { fail } from "../control-validation.ts";
import {
  createTwinKnowledgeSnapshot,
  normalizeTwinKnowledgeSnapshot,
  twinKnowledgeSnapshotsEqual,
  type TwinKnowledgeSnapshot,
} from "./knowledge-authority.ts";
import { twinKnowledgeContextView, type TwinKnowledgeContextView } from "./knowledge-context.ts";
import { resolveTwinKnowledgeSelection } from "./knowledge-selection.ts";
import type { TwinGroupKnowledgeGrant, TwinKnowledgeSelection } from "./model.ts";

export interface TwinKnowledgeAdmissionInput {
  context: TwinKnowledgeContextView;
  selection: TwinKnowledgeSelection;
  grant?: TwinGroupKnowledgeGrant | undefined;
  agentRevision: number;
}

/** Build only from the trusted instance-host context and durable instance/group records. */
export function createTwinKnowledgeAdmissionSnapshot(input: TwinKnowledgeAdmissionInput): TwinKnowledgeSnapshot {
  const parsed = twinKnowledgeContextView.safeParse(input.context);
  if (!parsed.success || parsed.data.agentRevision !== input.agentRevision) fail("CONFLICT");
  const context = parsed.data;
  if (context.agentRefs === null || context.selectedRefs === null) fail("CONFLICT");
  if (JSON.stringify(context.selection) !== JSON.stringify(input.selection)) fail("CONFLICT");
  const resolved = resolveTwinKnowledgeSelection(context.agentRefs, input.selection, input.grant);
  if (JSON.stringify(resolved.selectedRefs) !== JSON.stringify(context.selectedRefs)) fail("CONFLICT");
  if (resolved.effectiveRefs.length > 0 && context.catalog.status === "unavailable") fail("CONFLICT");
  const visible = new Map(context.catalog.kbs.filter(item => item.queryable).map(item => [item.ref, item]));
  const effectiveSources = new Set(resolved.effectiveRefs.map(ref => parseKbRef(ref)?.sourceId));
  const snapshot = createTwinKnowledgeSnapshot({
    agentRefs: context.agentRefs,
    selection: input.selection,
    grant: input.grant,
    sourceVersions: Object.fromEntries(Object.entries(context.catalog.sourceVersions ?? {})
      .filter(([sourceId, version]) => effectiveSources.has(sourceId) && /^[a-f0-9]{64}$/u.test(version))),
  });
  if (JSON.stringify(snapshot.selectedRefs) !== JSON.stringify(context.selectedRefs)) fail("CONFLICT");
  for (const ref of snapshot.effectiveRefs) {
    const item = visible.get(ref), identity = parseKbRef(ref);
    if (!item || !identity || item.sourceId !== identity.sourceId || item.kbId !== identity.kbId) fail("CONFLICT");
  }
  return snapshot;
}

/** A replay compares its stored snapshot; it never replaces it with a freshly expanded one. */
export function isTwinKnowledgeAdmissionCurrent(snapshot: unknown, input: TwinKnowledgeAdmissionInput): boolean {
  try {
    return twinKnowledgeSnapshotsEqual(normalizeTwinKnowledgeSnapshot(snapshot), createTwinKnowledgeAdmissionSnapshot(input));
  } catch {
    return false;
  }
}

export type TwinInstanceScopeFingerprint = { group: string; knowledge: string | null };

/** The existing queue column holds either the legacy group value or this strict, versioned pair. */
export function twinInstanceScopeFingerprint(group: string, knowledge?: string): string {
  return knowledge === undefined ? group : JSON.stringify({ version: 2, group, knowledge });
}

export function parseTwinInstanceScopeFingerprint(value: unknown): TwinInstanceScopeFingerprint | null {
  if (typeof value !== "string" || value.length === 0) return null;
  if (!value.startsWith("{")) return { group: value, knowledge: null };
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (Object.keys(record).sort().join(",") !== "group,knowledge,version" || record.version !== 2
      || typeof record.group !== "string" || record.group.length === 0 || record.group.length > 1024
      || typeof record.knowledge !== "string" || !/^[a-f0-9]{64}$/u.test(record.knowledge)) return null;
    return { group: record.group, knowledge: record.knowledge };
  } catch {
    return null;
  }
}

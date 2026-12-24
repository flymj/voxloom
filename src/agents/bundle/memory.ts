/**
 * Memory in a portable bundle. Export reads the active, non-sensitive, non-outcome records of an Agent's own store (and,
 * on request, the account's person layer) through `MemoryService.activeEntries`. Import re-creates them with
 * `MemoryLifecycleService.create`, so the secret check, tombstones, duplicate check and learning gate apply, the person
 * layer's admission rule applies, and a permission statement is refused as it is for `remember`.
 *
 * Provenance and idempotency live in existing columns: origin `bundle_import` (an automatic, non-human origin, so a
 * tombstoned or duplicate text is blocked rather than restored) and `source_runtime_run_id = bundle:<bundleId>:<index>`
 * (UNIQUE), so importing the same bundle again inserts nothing.
 */
import type { MemoryService } from "../../memory/memory-service.ts";
import { classifyPersonText } from "../../memory/person-admission.ts";
import { HOST_OUTCOME_ORIGIN, secretRules, type MemoryActor, type MemoryEntry } from "../../knowledge/memory-lifecycle.ts";
import { decideActivation } from "../../knowledge/memory-policy.ts";
import { BUNDLE_LIMITS, MEMORY_RECORD_KINDS, type BundleMemoryRecord, type MemoryMode } from "./format.ts";

export const BUNDLE_MEMORY_ORIGIN = "bundle_import";
const KINDS: readonly string[] = MEMORY_RECORD_KINDS;

const recordOf = (entry: MemoryEntry, layer: "agent" | "person"): BundleMemoryRecord | null => {
  if (entry.sensitive || entry.origin === HOST_OUTCOME_ORIGIN || entry.kind === "outcome" || entry.tier === null) return null;
  if (!KINDS.includes(entry.kind) || entry.title.length > 120 || entry.content.length > BUNDLE_LIMITS.memoryTextChars) return null;
  return {
    layer, kind: entry.kind as BundleMemoryRecord["kind"],
    ...(entry.factType === null ? {} : { factType: entry.factType }),
    title: entry.title, content: entry.content,
    ...(entry.subject === null ? {} : { subject: entry.subject }),
    ...(entry.validFrom === null ? {} : { validFrom: entry.validFrom }),
    ...(entry.validUntil === null ? {} : { validUntil: entry.validUntil }),
    ...(entry.confidence === null ? {} : { confidence: entry.confidence }),
    tier: entry.tier, use: entry.use, createdAt: entry.createdAt,
  };
};

/** Records are ordered by layer, time and text, never by id, so the file depends on the memory and nothing else. */
export function exportMemoryRecords(memory: MemoryService, scope: { accountId: string; agentId: string }, mode: MemoryMode): { records: BundleMemoryRecord[]; skipped: number } {
  if (mode === "none") return { records: [], skipped: 0 };
  const layers: Array<{ layer: "agent" | "person"; entries: MemoryEntry[] }> = [
    { layer: "agent", entries: memory.activeEntries({ kind: "personal", accountId: scope.accountId, agentId: scope.agentId }) },
    ...(mode === "agent+person" ? [{ layer: "person" as const, entries: memory.activeEntries({ kind: "person", accountId: scope.accountId }) }] : []),
  ];
  const records: BundleMemoryRecord[] = [];
  let skipped = 0;
  for (const { layer, entries } of layers) {
    for (const entry of entries) {
      // Sensitive and outcome rows are excluded by rule, not counted as a loss; too-long or odd rows are.
      if (entry.sensitive || entry.origin === HOST_OUTCOME_ORIGIN || entry.kind === "outcome") continue;
      const record = recordOf(entry, layer);
      if (record === null) skipped += 1; else records.push(record);
    }
  }
  records.sort((a, b) => (a.layer === b.layer ? 0 : a.layer === "agent" ? -1 : 1) || a.createdAt - b.createdAt || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0) || (a.content < b.content ? -1 : a.content > b.content ? 1 : 0));
  if (records.length > BUNDLE_LIMITS.memoryRecords) return { records: records.slice(0, BUNDLE_LIMITS.memoryRecords), skipped: skipped + records.length - BUNDLE_LIMITS.memoryRecords };
  return { records, skipped };
}

export interface MemoryImportReport {
  state: "imported" | "skipped_feature_disabled" | "failed";
  /** Rows inserted now. */
  created: number;
  /** Of `created`: active (a confirmed record) or pending (held for the owner's confirmation). */
  active: number;
  pending: number;
  /** Replays of this bundle and texts the store already holds. */
  alreadyPresent: number;
  refused: Array<{ index: number; layer: "agent" | "person"; reason: string }>;
}
const empty = (state: MemoryImportReport["state"]): MemoryImportReport => ({ state, created: 0, active: 0, pending: 0, alreadyPresent: 0, refused: [] });

/**
 * Tier mapping: a `confirmed` record becomes an active confirmed memory with its `use`, the importing owner being the
 * steward who confirmed the import. An `observation` or `legacy_auto` record was learned automatically on the source, and
 * an automatic activation needs provenance this bundle cannot prove, so it is created pending for the owner to confirm.
 * `ownTransfer` is the one exception: the records come from the same person's other engine, so what was active there is active here.
 */
export function importMemoryRecords(
  memory: MemoryService | null,
  input: { accountId: string; agentId: string; bundleId: string; records: readonly BundleMemoryRecord[]; now: number; ownTransfer?: boolean },
): MemoryImportReport {
  if (memory === null) return empty("skipped_feature_disabled");
  const report = empty("imported");
  const actor: MemoryActor = { actorId: input.accountId, role: "steward", via: "cli" };
  const stores = new Map<"agent" | "person", ReturnType<MemoryService["open"]>>();
  const storeOf = (layer: "agent" | "person") => {
    let store = stores.get(layer);
    if (store === undefined) {
      store = memory.open(layer === "person" ? { kind: "person", accountId: input.accountId } : { kind: "personal", accountId: input.accountId, agentId: input.agentId });
      stores.set(layer, store);
    }
    return store;
  };
  input.records.forEach((record, index) => {
    const refuse = (reason: string): void => { report.refused.push({ index, layer: record.layer, reason }); };
    try {
      const body = `${record.title}\n${record.content}`;
      // The same order as `remember`: a credential is named as one before any other verdict; create() checks again.
      if (secretRules(record.title, record.content).length > 0) return refuse("secret_detected");
      const personType = record.layer === "person" ? classifyPersonText(record.content) : null;
      if (record.layer === "person" && personType === null) return refuse("person_scope_refused");
      const decision = decideActivation({ source: "explicit_remember", scope: "group", proposerRole: "steward", governance: "personal", isOwner: true, body });
      if (decision.outcome === "reject") return refuse("permission_statement");
      const lifecycle = storeOf(record.layer).memory();
      const result = lifecycle.create({
        origin: BUNDLE_MEMORY_ORIGIN, sourceRuntimeRunId: `bundle:${input.bundleId}:${index}`,
        kind: record.kind, installationKind: "direct", title: record.title, content: record.content,
        ...(personType === null ? (record.factType === undefined ? {} : { factType: record.factType }) : { factType: personType }),
        ...(personType !== null ? { subject: "owner" } : record.subject === undefined ? {} : { subject: record.subject }),
        ...(record.validUntil === undefined ? {} : { validUntil: record.validUntil }),
        ...(record.confidence === undefined ? {} : { confidence: record.confidence }),
        proposerActorId: input.accountId,
        learning: { sourceForgetEpoch: lifecycle.forgetEpoch(), requiredSourceMessageIds: [] },
        ...(record.tier === "confirmed" ? { activate: { tier: "confirmed" as const, actor, use: record.use } }
          : input.ownTransfer === true ? { activate: { tier: "observation" as const }, provenElsewhere: true as const } : {}),
        createdAt: input.now,
      });
      if (result.outcome === "created") {
        report.created += 1;
        if (result.entry.status === "active") report.active += 1; else report.pending += 1;
      } else if (result.outcome === "existing") report.alreadyPresent += 1;
      else if (result.outcome === "needs_restore") refuse("tombstoned");
      else if (result.reason === "replayed" || result.reason === "duplicate") report.alreadyPresent += 1;
      else refuse(result.reason === "tombstone" ? "tombstoned" : result.reason);
    } catch (error) {
      refuse(error instanceof Error && "code" in error && typeof (error as { code: unknown }).code === "string" ? (error as { code: string }).code : "invalid_record");
    }
  });
  return report;
}

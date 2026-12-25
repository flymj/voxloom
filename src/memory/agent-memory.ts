import { createHash } from "node:crypto";

import { EXTRACTOR_ORIGIN, secretRules, statementDigest, type MemoryEntry } from "../knowledge/memory-lifecycle.ts";
import { DEFAULT_FACT_CONFIDENCE, KIND_OF_FACT_TYPE } from "../knowledge/atomic-fact.ts";
import { classifyAutoSediment } from "../knowledge/memory-policy.ts";
import { MEMORY_EXCERPT_CHARS, PersonalMemoryError, type MemoryScope, type MemoryService } from "./memory-service.ts";
import { modelVisible } from "./memory-visibility.ts";
import type { GroupProvenance } from "./group-meta.ts";
import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import { MEMORY_GET_MAX_CHARS, MEMORY_NOTE_MAX_CHARS, MEMORY_SEARCH_MAX_LIMIT, type MemoryNoteKind } from "../accounts/personal-tools/self-protocol.ts";

/**
 * The Agent's own deliberate use of its personal memory (the `agent_self` memory_search / memory_get / memory_note operations).
 * Pure over {@link MemoryService}: the caller (the personal-task service) decides who may call and under which budget; this module
 * only ever reads or writes the (account, Agent) store it is handed plus the same account's person layer for reads.
 *
 * Reads show what the foreground injection could already show (`modelVisible`). A note is an automatic, unconfirmed observation:
 * it goes through the lifecycle's normal create path with the extractor origin, so the secret scan, tombstones, dedupe and the
 * forget-epoch gate apply and the 90-day use-renewed observation TTL and Dream consolidation cover it. It never touches the person layer.
 */

/** Calls one run may make (counted by the host per run, over all rounds). */
export const AGENT_MEMORY_BUDGET = { search: 8, get: 8, note: 5 } as const;

export interface AgentMemoryScope { accountId: string; agentId: string }
export type MemoryLayerName = "agent" | "person" | "group" | "pins" | "a2a";

export interface AgentMemorySearchHit { id: string; short_code: string; kind: string; excerpt: string; layer: MemoryLayerName; updated_at: string }
export interface AgentMemorySearchResult { results: AgentMemorySearchHit[]; truncated?: boolean }
export interface AgentMemoryGetResult { id: string; short_code: string; kind: string; layer: MemoryLayerName; content: string; truncated: boolean; updated_at: string }
export type AgentMemoryNoteResult =
  | { status: "noted" | "duplicate"; id: string; short_code: string }
  /** Group run only: the text was proposed to the room as a pin; `id` is the pin proposal's id (a person confirms it). */
  | { status: "proposed"; id: string }
  | { status: "duplicate" }
  | { status: "rejected"; reason: AgentMemoryNoteReason };
/** Stable codes; never carry the rejected text. */
export type AgentMemoryNoteReason = "secret_detected" | "tombstone" | "permission_or_rule" | "memory_changed" | "not_accepted" | "unavailable";

const scopes = (scope: AgentMemoryScope): Array<{ layer: MemoryLayerName; scope: MemoryScope }> => [
  { layer: "agent", scope: { kind: "personal", accountId: scope.accountId, agentId: scope.agentId } },
  { layer: "person", scope: { kind: "person", accountId: scope.accountId } },
];
const isoOf = (at: number): string => new Date(at).toISOString();
const kindOf = (entry: MemoryEntry): string => entry.factType ?? entry.kind;
const clip = (text: string, chars: number): string => Array.from(text).slice(0, chars).join("");

/** Search the run's own Agent layer and the account's person layer; visible entries only, best score first (Agent layer wins ties). */
export function agentMemorySearch(service: MemoryService, scope: AgentMemoryScope, input: { query: string; also?: readonly string[] | undefined; limit?: number | undefined }, now: number): AgentMemorySearchResult {
  const limit = input.limit ?? 6;
  const merged: Array<{ hit: AgentMemorySearchHit; score: number }> = [];
  for (const layer of scopes(scope)) {
    let hits: ReturnType<MemoryService["recall"]>["hits"];
    try {
      // Over-fetch: hidden entries are dropped after the lifecycle's own ranking.
      hits = service.recall(layer.scope, { query: input.query, limit: Math.min(MEMORY_SEARCH_MAX_LIMIT, limit * 3), modelVisibleOnly: true, ...(input.also === undefined ? {} : { also: input.also }) }).hits;
    } catch (error) {
      if (error instanceof PersonalMemoryError && layer.layer === "person") continue;
      throw error;
    }
    for (const hit of hits) {
      const entry = service.peek(layer.scope, hit.candidateId);
      if (entry === null || !modelVisible(entry, now)) continue;
      merged.push({ score: hit.score, hit: { id: entry.candidateId, short_code: entry.shortCode, kind: kindOf(entry), excerpt: clip(entry.content, MEMORY_EXCERPT_CHARS), layer: layer.layer, updated_at: isoOf(entry.updatedAt) } });
    }
  }
  merged.sort((a, b) => b.score - a.score);
  const results = merged.slice(0, limit).map(row => row.hit);
  return merged.length > limit ? { results, truncated: true } : { results };
}

/**
 * The full text of one visible entry of this Agent or the account's person layer; null when absent or hidden (the caller must not
 * tell the two apart). A read renews the observation's 90-day TTL and counts as use, as an injection does.
 */
export function agentMemoryGet(service: MemoryService, scope: AgentMemoryScope, id: string, now: number): AgentMemoryGetResult | null {
  for (const layer of scopes(scope)) {
    let entry: MemoryEntry | null;
    try { entry = service.peek(layer.scope, id); } catch { continue; }
    if (entry === null || !modelVisible(entry, now)) continue;
    try { const memory = service.open(layer.scope).memory(); memory.renewObservations([entry.candidateId], now); memory.markUsed([entry.candidateId], now); } catch { /* usage signals are best effort */ }
    const chars = Array.from(entry.content);
    return { id: entry.candidateId, short_code: entry.shortCode, kind: kindOf(entry), layer: layer.layer, content: chars.slice(0, MEMORY_GET_MAX_CHARS).join(""), truncated: chars.length > MEMORY_GET_MAX_CHARS, updated_at: isoOf(entry.updatedAt) };
  }
  return null;
}

/**
 * One note into the Agent layer. `runId` and `idempotencyKey` identify the write (a replay of the same pair is a duplicate, never
 * a second row); `forgetEpoch` is the epoch the run was admitted under, so a note cannot outlive an owner's "forget everything".
 * If the account's person store already holds the exact same statement, renews it and returns duplicate rather than duplicating across layers.
 */
export function agentMemoryNote(service: MemoryService, scope: AgentMemoryScope, input: { text: string; kind?: MemoryNoteKind | undefined; runId: string; idempotencyKey: string; forgetEpoch: number }, now: number): AgentMemoryNoteResult {
  const pre = checkNoteText(input.text, "owner_run");
  if (pre.rejected !== undefined) return pre.rejected;
  // Deduplicate against an existing person-layer entry without ever creating the person store.
  const digest = statementDigest(pre.body);
  try {
    const personScope: MemoryScope = { kind: "person", accountId: scope.accountId };
    const existing = service.activeEntries(personScope).find(entry => entry.statementDigest === digest);
    if (existing !== undefined) {
      try { service.open(personScope).memory().renewObservations([existing.candidateId], now); } catch { /* best effort */ }
      return { status: "duplicate", id: existing.candidateId, short_code: existing.shortCode };
    }
  } catch { /* person store absent or unavailable */ }
  let store;
  try { store = service.open({ kind: "personal", accountId: scope.accountId, agentId: scope.agentId }); }
  catch { return { status: "rejected", reason: "unavailable" }; }
  return noteIntoStore(store, scope.agentId, input, now, undefined, "owner_run");
}

/**
 * Whose words a note may turn into a rule. `owner_run`: the owner's own run, where the owner decided (2026-12-25) that the Agent keeps
 * their working rules without an approval. `shared`: group and A2A notebooks, where other people's text would set the rule.
 */
export type NoteTrust = "owner_run" | "shared";

/** The gates every note passes before a store is touched: shape, secrets, permission statements, and rules outside the owner's own run. */
export function checkNoteText(text: string, trust: NoteTrust = "shared"): { body: string; rejected?: undefined } | { body: string; rejected: AgentMemoryNoteResult } {
  const body = text.normalize("NFKC").trim();
  if (body === "" || Array.from(body).length > MEMORY_NOTE_MAX_CHARS) throw new PersonalMemoryError("invalid_arguments", "text is invalid.");
  if (secretRules(body, body).length > 0) return { body, rejected: { status: "rejected", reason: "secret_detected" } };
  // A permission or credential statement is never memory; a rule or obligation is only where the owner is the one speaking.
  const gate = classifyAutoSediment(body, { installationKind: "direct", governance: "personal" });
  if (!gate.eligible && !(trust === "owner_run" && gate.reason === "rule_or_obligation")) return { body, rejected: { status: "rejected", reason: "permission_or_rule" } };
  return { body };
}

/**
 * Writes one note into an already opened personal-governance store: the Agent's L2 store (the owner's own run) or an L1 group notebook
 * (a group run; `provenance` is then the host-resolved origin, merged into an existing duplicate and kept on a new entry).
 */
export function noteIntoStore(store: WorkspaceStore, agentId: string, input: { text: string; kind?: MemoryNoteKind | undefined; runId: string; idempotencyKey: string; forgetEpoch: number }, now: number, provenance?: GroupProvenance, trust: NoteTrust = "shared"): AgentMemoryNoteResult {
  const pre = checkNoteText(input.text, trust);
  if (pre.rejected !== undefined) return pre.rejected;
  const body = pre.body;
  const factType: MemoryNoteKind = input.kind ?? "fact";
  let memory;
  try { memory = store.memory(); }
  catch { return { status: "rejected", reason: "unavailable" }; }
  const digest = statementDigest(body);
  const known = memory.findByStatementDigest(digest);
  if (known !== null) {
    memory.renewObservations([known.candidateId], now);
    if (provenance !== undefined) { try { store.groupMeta().addProvenance(known.candidateId, provenance, now); } catch { /* provenance is best effort on a duplicate */ } }
    return { status: "duplicate", id: known.candidateId, short_code: known.shortCode };
  }
  const result = memory.create({
    origin: EXTRACTOR_ORIGIN,
    sourceRuntimeRunId: `${input.runId}#note:${createHash("sha256").update(input.idempotencyKey).digest("hex").slice(0, 24)}`,
    kind: KIND_OF_FACT_TYPE[factType], installationKind: "direct",
    title: clip(body.replace(/\s+/gu, " "), 120), content: body, factType, subject: null, confidence: DEFAULT_FACT_CONFIDENCE, statementDigest: digest,
    createdByAgentId: agentId, learning: { sourceForgetEpoch: input.forgetEpoch }, activate: { tier: "observation" },
    autoSediment: "agent_note", createdAt: now,
  });
  if (result.outcome === "created") {
    if (provenance !== undefined) store.groupMeta().setProvenance(result.entry.candidateId, provenance, now, { kind: "note" });
    return { status: "noted", id: result.entry.candidateId, short_code: result.entry.shortCode };
  }
  if (result.outcome === "existing") return { status: "duplicate", id: result.entry.candidateId, short_code: result.entry.shortCode };
  if (result.outcome === "needs_restore") return { status: "rejected", reason: "tombstone" };
  switch (result.reason) {
    case "secret_detected": return { status: "rejected", reason: "secret_detected" };
    case "tombstone": return { status: "rejected", reason: "tombstone" };
    case "duplicate": case "replayed": return { status: "duplicate" };
    case "stale_forget_epoch": case "unknown_forget_epoch": case "excluded_source": return { status: "rejected", reason: "memory_changed" };
    default: return { status: "rejected", reason: "not_accepted" };
  }
}

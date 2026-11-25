import { groupOrigin, statementDigest, type FactType, type MemoryActor } from "../knowledge/memory-lifecycle.ts";
import { KIND_OF_FACT_TYPE, DEFAULT_FACT_CONFIDENCE, STATEMENT_LIMIT } from "../knowledge/atomic-fact.ts";
import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import type { GroupCandidate } from "./group-candidates.ts";
import { confidentialityGate, policyGate, type CandidateKind, type GroupMemoryPolicy } from "./group-gates.ts";
import type { GroupProvenance } from "./group-meta.ts";

/**
 * Group chat G3, the step that actually writes an Agent's L2: a gated candidate becomes an entry with `origin: group:<id>` and provenance.
 * Only the owner's decision (or `promote: auto` for the low-risk kinds) calls this; nothing in a group run does.
 *
 * Probation: a promoted entry (approved by the owner, or put in by `promote: auto`) is an `observation`: used by the Agent's runs from now on,
 * never a resident instruction. It becomes `confirmed` when the owner approves it once more in the report, or after it was read by runs of
 * at least {@link PROBATION_READS} other conversations that finished normally ({@link sweepProbation}).
 */

/** Other conversations whose normally finished runs must have read a probation entry before it confirms itself. */
export const PROBATION_READS = 2;

const FACT_TYPE_OF_KIND: Record<CandidateKind, FactType> = { skill: "procedure", owner_preference: "preference", world_fact: "fact", project_fact: "fact", person_at_work: "fact", room_logistics: "fact" };

export type PromoteResult = { ok: true; entryId: string; duplicate: boolean } | { ok: false; reason: string };

/** The owner acting through a surface of theirs (a report decision), recorded as the confirmer of the entry. */
export const ownerActor = (accountId: string): MemoryActor => ({ actorId: accountId, role: "steward", via: "console" });
/** The host confirming an entry whose probation evidence is in; recorded as such, never as a person. */
export const PROBATION_ACTOR: MemoryActor = { actorId: "system:probation", role: "steward", via: "console" };

const clip = (text: string, chars: number): string => Array.from(text).slice(0, chars).join("");

/** `Chen said: ...` for a statement about a colleague at work: recorded as what was said, never as an instruction. */
export function attributedText(candidate: Pick<GroupCandidate, "kind" | "text">, authorLabels: readonly string[]): string {
  if (candidate.kind !== "person_at_work" || authorLabels.length === 0 || /^.{1,40}(said|说)[:：]/u.test(candidate.text)) return candidate.text;
  return `${authorLabels.join("、")} said: ${candidate.text}`;
}

/**
 * Writes the candidate into the Agent's L2 store. The code gates that can change after the proposal are checked again (the group's policy
 * and the owner's setting, secrets): a decision made on yesterday's report does not outlive today's `stays_here` or `never`.
 */
export function promoteCandidate(l2: WorkspaceStore, candidate: GroupCandidate, input: {
  accountId: string; agentId: string; mode: "probation" | "confirmed"; groupPolicy: GroupMemoryPolicy | null; promote: "ask" | "auto" | "never"; now: number; authorLabels?: readonly string[];
  /** G4: a message the entry rests on has an attachment its poster marked private. */
  attachmentPrivate?: (provenance: GroupProvenance) => boolean;
}): PromoteResult {
  if (input.groupPolicy === null) return { ok: false, reason: "group_unavailable" };
  const policy = policyGate({ groupPolicy: input.groupPolicy, promote: input.promote });
  if (!policy.passed) return { ok: false, reason: policy.reason ?? "policy" };
  const text = attributedText(candidate, input.authorLabels ?? []);
  const secret = confidentialityGate({ text, provenance: candidate.provenance, ...(input.attachmentPrivate === undefined ? {} : { attachmentPrivate: input.attachmentPrivate }) });
  if (!secret.passed) return { ok: false, reason: secret.reason ?? "confidentiality" };
  const factType = FACT_TYPE_OF_KIND[candidate.kind];
  const memory = l2.memory();
  const digest = statementDigest(text);
  let entryId: string; let duplicate = false;
  const known = memory.findByStatementDigest(digest);
  if (known !== null) { entryId = known.candidateId; duplicate = true; }
  else {
    const result = memory.create({
      origin: groupOrigin(candidate.groupId), sourceRuntimeRunId: `group-promote:${candidate.candidateId}`, kind: KIND_OF_FACT_TYPE[factType], installationKind: "direct",
      title: clip(text.replace(/\s+/gu, " "), 120), content: clip(text, Math.max(STATEMENT_LIMIT, 1_000)), factType, subject: candidate.partition === "people" ? "people" : null,
      confidence: DEFAULT_FACT_CONFIDENCE, statementDigest: digest, createdByAgentId: input.agentId,
      learning: { sourceForgetEpoch: memory.forgetEpoch() }, activate: { tier: "observation" }, autoSediment: "group_promotion", createdAt: input.now,
    });
    if (result.outcome === "created") entryId = result.entry.candidateId;
    else if (result.outcome === "existing") { entryId = result.entry.candidateId; duplicate = true; }
    else return { ok: false, reason: result.outcome === "needs_restore" ? "tombstone" : result.reason };
  }
  if (!duplicate) l2.groupMeta().setProvenance(entryId, withOwnerConfirmed(candidate.provenance, input.mode === "confirmed", candidate.groupId, input.now), input.now, { kind: candidate.kind, partition: candidate.partition });
  if (input.mode === "confirmed") {
    try { if (memory.get(entryId)?.tier !== "confirmed") memory.promote(entryId, ownerActor(input.accountId), undefined, input.now); }
    catch { return { ok: false, reason: "confirm_failed" }; }
  }
  return { ok: true, entryId, duplicate };
}

function withOwnerConfirmed(provenance: GroupProvenance | null, confirmed: boolean, groupId: string, now: number): GroupProvenance {
  const base: GroupProvenance = provenance ?? { groupId, seqs: [], authors: [], at: now, days: [], chains: [], runIds: [] };
  return confirmed ? { ...base, ownerConfirmed: true } : base;
}

/** Reads of one probation entry by finished runs, grouped by conversation: what the automatic confirmation counts. */
export interface RequestFacts { conversationId: string; finishedNormally: boolean }
export type RequestFactsResolver = (inboxId: string) => RequestFacts | null;

/**
 * The distinct conversations (other than the origin group's own) whose normally finished runs this entry was injected into. The memory
 * system records every foreground injection bound to a submitted run, keyed by the run's request id (`memory_injections.inbox_id`). The
 * agent_self `memory_get` tool records no read, so a read through it is not counted. Which conversation a request belonged to and whether
 * it finished normally live in the task store, not in the memory store: the caller supplies that as the resolver.
 */
export function readEvidence(l2: WorkspaceStore, entryId: string, originGroupId: string, resolve: RequestFactsResolver): { conversations: string[] } {
  const conversations = new Set<string>();
  for (const id of l2.memoryInjections().submittedInboxIds(entryId)) {
    const facts = resolve(id);
    if (facts === null || !facts.finishedNormally || facts.conversationId.startsWith(`api:group.${originGroupId}.`)) continue;
    conversations.add(facts.conversationId);
  }
  return { conversations: [...conversations] };
}

/** Confirms every probation entry that has the evidence; returns the entry ids confirmed. */
export function sweepProbation(l2: WorkspaceStore, resolve: RequestFactsResolver, now: number): string[] {
  const confirmed: string[] = [];
  const candidates = l2.groupCandidates();
  const memory = l2.memory();
  for (const candidate of candidates.list({ state: "probation" })) {
    if (candidate.l2EntryId === null) continue;
    const entry = memory.get(candidate.l2EntryId);
    if (entry === null || entry.status !== "active" || entry.tier !== "observation") continue;
    if (readEvidence(l2, entry.candidateId, candidate.groupId, resolve).conversations.length < PROBATION_READS) continue;
    try { memory.promote(entry.candidateId, PROBATION_ACTOR, undefined, now); candidates.setState(candidate.candidateId, "confirmed", now); confirmed.push(entry.candidateId); } catch { /* stays in probation */ }
  }
  return confirmed;
}

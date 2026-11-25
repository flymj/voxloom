import { isSensitiveContent } from "../knowledge/memory-policy.ts";
import { secretRules } from "../knowledge/memory-lifecycle.ts";
import type { GroupProvenance } from "./group-meta.ts";

/**
 * Group chat G3, the gates a group notebook entry passes before the Dream may propose it to the Agent's long-term memory
 * (design 2026-11-25-group-chat.md section 4, "Dream: the only way up").
 *
 * Four gates are decided by CODE from facts the host holds (policy, confidentiality, source trust, corroboration). Two need judgement
 * (generality, other people) and come from the model as a structured {@link GroupVerdict}. The code gates are authoritative: the model's
 * verdict is combined with them by {@link evaluateCandidate} and can only make a candidate MORE restricted, never less. A candidate the
 * model gave no valid verdict for stays in the notebook (fail closed).
 */

export type GateName = "policy" | "confidentiality" | "source_trust" | "corroboration" | "generality" | "other_people";
export interface GateResult { gate: GateName; passed: boolean; by: "code" | "model"; reason?: string }

export const CANDIDATE_KINDS = ["skill", "owner_preference", "world_fact", "project_fact", "person_at_work", "room_logistics"] as const;
export type CandidateKind = typeof CANDIDATE_KINDS[number];
/** The model's structured judgement of one candidate. */
export interface GroupVerdict { kind: CandidateKind; about_other_person_private: boolean; general: boolean }

/** The group's own setting (`settings.memory`): may a member Agent carry what it learnt here into its long-term memory. */
export type GroupMemoryPolicy = "may_be_learnt" | "stays_here";
/** The owner's setting for one (Agent, group): ask (report), auto (low-risk kinds go straight into probation) or never. */
export type PromoteSetting = "ask" | "auto" | "never";
/** Kinds `promote: auto` may put into probation without waiting for the owner; every other kind waits in the report. */
export const AUTO_KINDS: readonly CandidateKind[] = ["skill", "world_fact"];

export interface CodeGateInput {
  text: string;
  provenance: GroupProvenance | null;
  /** The account that owns the Agent: statements by this person are the owner's. */
  ownerAccountId: string;
  groupPolicy: GroupMemoryPolicy;
  promote: PromoteSetting;
  /**
   * G4: whether any message the entry rests on carries an attachment its poster marked private (`private: true`). The group directory
   * (`createGroupMemoryDirectory`) answers from the log; without an answer (no group log here) the gate says no, as before.
   */
  attachmentPrivate?: (provenance: GroupProvenance) => boolean;
}

/** True when a statement of the owner supports the entry (a human member of this account among the authors). */
export function ownerSupports(provenance: GroupProvenance | null, ownerAccountId: string): boolean {
  return (provenance?.authors ?? []).some(author => author.kind === "human" && author.accountId === ownerAccountId);
}

export function policyGate(input: Pick<CodeGateInput, "groupPolicy" | "promote">): GateResult {
  if (input.groupPolicy === "stays_here") return { gate: "policy", passed: false, by: "code", reason: "group_stays_here" };
  if (input.promote === "never") return { gate: "policy", passed: false, by: "code", reason: "owner_never" };
  return { gate: "policy", passed: true, by: "code" };
}

export function confidentialityGate(input: Pick<CodeGateInput, "text" | "provenance" | "attachmentPrivate">): GateResult {
  if (secretRules(input.text, input.text).length > 0) return { gate: "confidentiality", passed: false, by: "code", reason: "secret_detected" };
  if (isSensitiveContent(input.text)) return { gate: "confidentiality", passed: false, by: "code", reason: "sensitive_content" };
  if (input.provenance !== null && input.attachmentPrivate?.(input.provenance) === true) return { gate: "confidentiality", passed: false, by: "code", reason: "private_attachment" };
  return { gate: "confidentiality", passed: true, by: "code" };
}

/**
 * A statement by anyone but the owner is never turned into an instruction or preference and cannot carry a promotion alone: an entry
 * with no statement of the owner behind it fails. (The Agent's own words and other Agents' words are not the owner's either.)
 */
export function sourceTrustGate(input: Pick<CodeGateInput, "provenance" | "ownerAccountId">): GateResult {
  if (input.provenance === null || input.provenance.authors.length === 0) return { gate: "source_trust", passed: false, by: "code", reason: "no_provenance" };
  if (!ownerSupports(input.provenance, input.ownerAccountId)) return { gate: "source_trust", passed: false, by: "code", reason: "only_others_said_it" };
  return { gate: "source_trust", passed: true, by: "code" };
}

/** Seen on two or more days, or in two or more chains, or confirmed by the owner. */
export function corroborationGate(provenance: GroupProvenance | null): GateResult {
  const ok = provenance !== null && (provenance.ownerConfirmed === true || new Set(provenance.days).size >= 2 || new Set(provenance.chains).size >= 2);
  return ok ? { gate: "corroboration", passed: true, by: "code" } : { gate: "corroboration", passed: false, by: "code", reason: "single_occurrence" };
}

/** All four code gates, in the order the report lists them. */
export function codeGates(input: CodeGateInput): GateResult[] {
  return [policyGate(input), confidentialityGate(input), sourceTrustGate(input), corroborationGate(input.provenance)];
}

/** Parses the model's verdict for one candidate; null when it is not exactly a valid verdict. */
export function parseVerdict(value: unknown): GroupVerdict | null {
  if (value === null || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.kind !== "string" || !(CANDIDATE_KINDS as readonly string[]).includes(v.kind)) return null;
  if (typeof v.about_other_person_private !== "boolean" || typeof v.general !== "boolean") return null;
  return { kind: v.kind as CandidateKind, about_other_person_private: v.about_other_person_private, general: v.general };
}

export type Evaluation =
  | { outcome: "propose"; kind: CandidateKind; gates: GateResult[]; partition: "people" | null }
  | { outcome: "hold"; reason: string; gates: GateResult[]; kind: CandidateKind | null };

/**
 * The code gates and the model's verdict, combined. A failed code gate holds the candidate whatever the verdict says. The verdict adds
 * gates (generality, other people) and can only fail them: there is no verdict value that turns a failed code gate into a pass, and
 * `kind` can only route a promotable entry to the "people" partition, never lift a restriction.
 */
export function evaluateCandidate(code: readonly GateResult[], verdict: GroupVerdict | null): Evaluation {
  const failed = code.find(gate => !gate.passed);
  if (failed !== undefined) return { outcome: "hold", reason: failed.reason ?? failed.gate, gates: [...code], kind: verdict?.kind ?? null };
  if (verdict === null) return { outcome: "hold", reason: "no_verdict", gates: [...code], kind: null };
  const generality: GateResult = verdict.general && verdict.kind !== "room_logistics"
    ? { gate: "generality", passed: true, by: "model" }
    : { gate: "generality", passed: false, by: "model", reason: verdict.kind === "room_logistics" ? "room_logistics" : "not_general" };
  const others: GateResult = verdict.about_other_person_private
    ? { gate: "other_people", passed: false, by: "model", reason: "about_other_person_private" }
    : { gate: "other_people", passed: true, by: "model" };
  const gates = [...code, generality, others];
  const failedModel = [generality, others].find(gate => !gate.passed);
  if (failedModel !== undefined) return { outcome: "hold", reason: failedModel.reason ?? failedModel.gate, gates, kind: verdict.kind };
  return { outcome: "propose", kind: verdict.kind, gates, partition: verdict.kind === "person_at_work" ? "people" : null };
}

/** `promote: auto` puts only low-risk kinds straight into probation; everything else waits for the owner. */
export const autoApproves = (promote: PromoteSetting, kind: CandidateKind, partition: "people" | null): boolean => promote === "auto" && partition === null && AUTO_KINDS.includes(kind);

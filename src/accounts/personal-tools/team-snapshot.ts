/**
 * The trusted team snapshot of one personal task (design 2026-10-10 §4.2). Built by the host at admission, stored as a
 * versioned envelope in `personal_requests.team_context_json` and inherited by every internal agent_call child. Names, rosters,
 * instructions and call limits are all derived from it; nothing here is supplied by a client, a model or an executor.
 */
import { z } from "zod";
import { CAPABILITY_MISSING_TEXT } from "../agent-capability.ts";
import { agentGrantRefSchema, agentTeamPolicySchema, type AgentTeam } from "../../domain.ts";
import { PersonalControlError } from "./control-validation.ts";

const ref = agentGrantRefSchema;
/** Card-derived facts of an initiator-owned member. `capabilities` is only read from snapshots frozen before the card existed. */
const facts = z.object({
  capabilities: z.array(z.string().max(64)).max(8).optional(), skills: z.array(z.string().max(200)).max(64),
  strengths: z.array(z.string().max(40)).max(8).optional(), whenToCall: z.string().max(300).optional(),
  knowledge: z.array(z.string().max(80)).max(16).optional(), tools: z.array(z.string().max(80)).max(16).optional(),
}).strict();
export type TeamMemberFacts = z.output<typeof facts>;

export const teamSnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  ownerAccountId: z.string().uuid(),
  teamId: z.string().uuid(),
  revision: z.number().int().min(1),
  name: z.string().min(1).max(120),
  policy: agentTeamPolicySchema,
  instructionsAddendum: z.string().max(8000),
  coordinator: z.object({ ref, agentRevision: z.number().int().min(1), name: z.string().max(400), capability: z.string().max(2000) }).strict(),
  members: z.array(z.object({
    ref, agentRevision: z.number().int().min(1), name: z.string().max(400), role: z.string().min(1).max(60),
    brief: z.string().max(1000), effectiveBrief: z.string().max(2000), capability: z.string().max(2000),
    whenToCall: z.string().max(1000), expectedOutputs: z.string().max(1000), suggestedWaitSeconds: z.number().int().min(1).max(600).nullable(),
    /** Structured facts, only for members owned by the initiator (design §3.2). */
    facts: facts.optional(),
  }).strict()).max(12),
}).strict();
export type TeamSnapshot = z.output<typeof teamSnapshotSchema>;
export type TeamSnapshotMember = TeamSnapshot["members"][number];

/**
 * Legacy DingTalk envelopes remain readable. Workbench Group sharing uses this host-built
 * envelope for owner execution with explicitly selected plugin accounts; DingTalk shares remain per-call.
 */
export const taskDelegationSchema = z.object({
  // account_share: a shared Agent run under its owner's account. own_consult: the requester's own Agent consulted by a shared lead, as the requester, read-only.
  kind: z.enum(["account_share", "own_consult"]),
  shareRevision: z.number().int().positive().optional(),
  installationId: z.string().min(1).max(512),
  pluginIds: z.array(z.string().min(1).max(128)).max(64),
  requester: z.object({ subjectKind: z.enum(["staff", "open", "account"]), subjectId: z.string().min(1).max(512), displayName: z.string().max(512) }).strict(),
}).strict();

export type TaskDelegation = z.output<typeof taskDelegationSchema>;

export const teamContextEnvelopeSchema = z.object({ schemaVersion: z.literal(1), team: teamSnapshotSchema.nullable(), delegation: taskDelegationSchema.optional() }).strict();
export type TeamContextEnvelope = z.output<typeof teamContextEnvelopeSchema>;
export type TeamRole = "coordinator" | "member" | "collaborator";

type AgentKey = { ownerAccountId: string; agentId: string };
const sameRef = (a: AgentKey, b: AgentKey): boolean => a.ownerAccountId === b.ownerAccountId && a.agentId === b.agentId;

/** The effective duty of a member: the team override, else the Agent's own capability text. */
export function effectiveBriefOf(brief: string, capability: string): string {
  return brief.trim() !== "" ? brief : capability.trim() !== "" ? capability : CAPABILITY_MISSING_TEXT;
}

/** The serialized envelope stored for a new request; `null` means "resolved: an ordinary task". */
export function serializeTeamContext(team: TeamSnapshot | null, delegation?: TaskDelegation): string {
  return JSON.stringify(teamContextEnvelopeSchema.parse({ schemaVersion: 1, team, ...(delegation === undefined ? {} : { delegation }) }));
}

/**
 * SQL NULL (a pre-v17 row) yields null, which is NOT an ordinary task: callers must not widen it into the plain directory.
 * Malformed content or an unsupported version is refused with UNAVAILABLE, never read as "no team".
 */
export function parseTeamContext(json: string | null): TeamContextEnvelope | null {
  if (json === null) return null;
  let value: unknown;
  try { value = JSON.parse(json); } catch { throw new PersonalControlError("UNAVAILABLE"); }
  const parsed = teamContextEnvelopeSchema.safeParse(value);
  if (!parsed.success) throw new PersonalControlError("UNAVAILABLE");
  return parsed.data;
}

/** Which side of the team an Agent is on in this task; any Agent outside the snapshot is a temporary collaborator. */
export function roleOf(snapshot: TeamSnapshot, agent: AgentKey): TeamRole {
  if (sameRef(snapshot.coordinator.ref, agent)) return "coordinator";
  return snapshot.members.some(member => sameRef(member.ref, agent)) ? "member" : "collaborator";
}

export function memberOf(snapshot: TeamSnapshot, agent: AgentKey): TeamSnapshotMember | undefined {
  return snapshot.members.find(member => sameRef(member.ref, agent));
}

/** Public summary shown on task views: no roster, policy or private text. */
export function teamSummary(snapshot: TeamSnapshot): { ownerAccountId: string; teamId: string; revision: number; name: string } {
  return { ownerAccountId: snapshot.ownerAccountId, teamId: snapshot.teamId, revision: snapshot.revision, name: snapshot.name };
}

/** What the host knows about one configured Agent when a snapshot is built (current revision, name and public capability text). */
export interface SnapshotAgentFacts {
  agentRevision: number; name: string; capability: string; facts?: TeamMemberFacts | undefined;
}

/**
 * Freezes `team` with the given per-Agent facts. Pure: the caller decides which Agents are usable and supplies their facts; a
 * missing entry throws, so a snapshot never contains a member the host did not verify.
 */
export function buildTeamSnapshot(team: AgentTeam, lookup: (ref: AgentKey) => SnapshotAgentFacts | null): TeamSnapshot {
  const need = (ref: AgentKey): SnapshotAgentFacts => lookup(ref) ?? (() => { throw new PersonalControlError("team_unavailable", "a team Agent is not available"); })();
  const coordinator = need(team.coordinator);
  return {
    schemaVersion: 1, ownerAccountId: team.coordinator.ownerAccountId, teamId: team.teamId, revision: team.revision, name: team.name,
    policy: { ...team.policy }, instructionsAddendum: team.instructionsAddendum,
    coordinator: { ref: { ...team.coordinator }, agentRevision: coordinator.agentRevision, name: coordinator.name.slice(0, 400), capability: coordinator.capability.slice(0, 2000) },
    members: team.members.map(member => {
      const facts = need(member.ref);
      return { ref: { ...member.ref }, agentRevision: facts.agentRevision, name: facts.name.slice(0, 400), role: member.role, brief: member.brief,
        effectiveBrief: effectiveBriefOf(member.brief, facts.capability).slice(0, 2000), capability: facts.capability.slice(0, 2000),
        whenToCall: member.whenToCall, expectedOutputs: member.expectedOutputs, suggestedWaitSeconds: member.suggestedWaitSeconds,
        ...(facts.facts === undefined ? {} : { facts: facts.facts }) };
    }),
  };
}

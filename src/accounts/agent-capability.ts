/**
 * Public capability text of an Agent and the team-roster wording built on it (design 2026-10-10 §3), and the one peer card
 * every surface shows (design 2026-11-12 §4). The rule for all of it: only the owner-written service profile and derived
 * labels (skill names, knowledge-base ids, MCP server ids) are inputs. The private `instructions` are never an input, so
 * no function here accepts them and changing them can never change a card.
 */

export const CAPABILITY_MISSING_TEXT = "尚未填写能力说明";

export const ROSTER_PART_MAX_CODE_POINTS = 180;
export const ROSTER_SUMMARY_MAX_CODE_POINTS = 400;
export const AUTO_ROLE_NAME_MAX_CODE_POINTS = 60;

export interface PublicCapabilityProfile {
  intro?: string | null | undefined;
  tagline?: string | null | undefined;
  specialty?: string | null | undefined;
}

/** The owner-written profile fields a card reads; a structural subset of the stored service profile. */
export interface PeerCardProfile extends PublicCapabilityProfile {
  example?: string | null | undefined;
  strengths?: readonly string[] | undefined;
  whenToCall?: string | null | undefined;
  notFor?: string | null | undefined;
  examples?: readonly string[] | undefined;
  cardFacts?: "full" | "profile" | undefined;
}

/** What a viewer learns about one peer: owner-written profile, derived facts (when the owner allows) and, later, the observed record. */
export interface AgentPeerCard {
  agentId: string; ownerAccountId: string; name: string; ownerDisplayName: string;
  kind: "local" | "a2a";
  specialty: string; tagline: string; intro: string;
  strengths: string[]; whenToCall: string; notFor: string; examples: string[];
  skills: string[]; knowledge: string[]; tools: string[];
  /** Operational, always shown: callers size waits from it. */
  maxTaskRuntimeSeconds: number | null;
  record?: { windowDays: 30; handled: number; completed: number; failed: number; medianSeconds: number | null; lastActiveAt: string | null };
}

export const PEER_CARD_LIMITS = { strengths: 8, strengthChars: 40, examples: 4, exampleChars: 250, label: 80, skills: 64, knowledge: 16, tools: 16 } as const;

export interface PeerCardSource {
  ownerAccountId: string; agentId: string; name: string; kind?: "local" | "a2a" | undefined;
  serviceProfile?: PeerCardProfile | null | undefined;
  maxTaskRuntimeSeconds?: number | null | undefined;
  facts?: PeerFacts | undefined;
}
export interface PeerFacts { skills?: readonly string[] | undefined; knowledge?: readonly string[] | undefined; tools?: readonly string[] | undefined }

/** The parts of an Agent definition that become derived facts; `instructions` is deliberately not accepted. */
export interface PeerFactsDefinition {
  skills?: ReadonlyArray<{ name: string }> | undefined;
  knowloomKbs?: readonly string[] | undefined;
  mcpServers?: readonly string[] | undefined;
}

/** Human-readable labels only: skill names, knowledge-base ids (the part after `p:`/`u:`/`s:<source>/`) and MCP server ids; never URLs, tokens or paths. */
export function peerFactsOf(definition: PeerFactsDefinition): PeerFacts {
  return {
    skills: (definition.skills ?? []).map(skill => skill.name),
    knowledge: (definition.knowloomKbs ?? []).map(ref => ref.slice(ref.lastIndexOf("/") + 1)),
    tools: [...(definition.mcpServers ?? [])],
  };
}

const clip = (value: string | null | undefined, max: number): string => truncate((typeof value === "string" ? value : "").trim(), max);
function labels(values: readonly string[] | undefined, count: number, max: number = PEER_CARD_LIMITS.label): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values ?? []) {
    const label = clip(value, max);
    if (label === "" || seen.has(label.toLowerCase())) continue;
    seen.add(label.toLowerCase());
    out.push(label);
    if (out.length >= count) break;
  }
  return out;
}

/**
 * The single peer description. `viewer` is the relation of the person looking to the Agent's owner: another account sees
 * skills, knowledge and tools only when the owner left `cardFacts` at "full".
 */
export function peerCardOf(source: PeerCardSource, context: { ownerDisplayName: string; viewer: "owner" | "other" }): AgentPeerCard {
  const profile = source.serviceProfile ?? null;
  const showFacts = context.viewer === "owner" || profile?.cardFacts !== "profile";
  const facts = showFacts ? source.facts : undefined;
  return {
    agentId: source.agentId, ownerAccountId: source.ownerAccountId, name: source.name, ownerDisplayName: context.ownerDisplayName,
    kind: source.kind ?? "local",
    specialty: clip(profile?.specialty, 60), tagline: clip(profile?.tagline, 100), intro: clip(profile?.intro, 600),
    strengths: labels(profile?.strengths, PEER_CARD_LIMITS.strengths, PEER_CARD_LIMITS.strengthChars),
    whenToCall: clip(profile?.whenToCall, 300), notFor: clip(profile?.notFor, 300),
    examples: labels([profile?.example ?? "", ...(profile?.examples ?? [])], PEER_CARD_LIMITS.examples, PEER_CARD_LIMITS.exampleChars),
    skills: labels(facts?.skills, PEER_CARD_LIMITS.skills), knowledge: labels(facts?.knowledge, PEER_CARD_LIMITS.knowledge), tools: labels(facts?.tools, PEER_CARD_LIMITS.tools),
    maxTaskRuntimeSeconds: source.maxTaskRuntimeSeconds ?? null,
  };
}

/**
 * A card shown to someone who reaches the Agent through a Workbench share lists the knowledge and tools a shared run actually
 * has: knowledge only when the owner shares it, tools only when the owner shares the read tools. Skills are the Agent's own and stay.
 */
export function limitFactsToShare(card: AgentPeerCard, choices: { knowledge: boolean; readTools: boolean }): AgentPeerCard {
  return { ...card, knowledge: choices.knowledge ? card.knowledge : [], tools: choices.readTools ? card.tools : [] };
}

/** First non-empty of intro, tagline, specialty after trimming; "" when none (callers decide the missing text). A projection of the card's text fields. */
export function publicCapabilitySummary(profile: PublicCapabilityProfile | null | undefined): string {
  if (profile === null || profile === undefined) return "";
  for (const value of [profile.intro, profile.tagline, profile.specialty]) {
    const text = typeof value === "string" ? value.trim() : "";
    if (text !== "") return text;
  }
  return "";
}

/** Cuts by code point so a surrogate pair is never split. */
function truncate(text: string, max: number): string {
  const points = Array.from(text);
  return points.length <= max ? text : points.slice(0, max).join("");
}

/** "能力：…；本队职责：…"; an empty brief (inherited) yields only the capability part. */
export function rosterSummary(input: { capability: string; brief: string }): string {
  const capability = truncate(input.capability.trim(), ROSTER_PART_MAX_CODE_POINTS) || CAPABILITY_MISSING_TEXT;
  const brief = truncate(input.brief.trim(), ROSTER_PART_MAX_CODE_POINTS);
  const text = brief === "" ? `能力：${capability}` : `能力：${capability}；本队职责：${brief}`;
  return truncate(text, ROSTER_SUMMARY_MAX_CODE_POINTS);
}

/** Public task description shared by the external Agent Card and the Agent API. */
export function publicAgentProfileOf(name: string, profile: (PublicCapabilityProfile & { strengths?: readonly string[] | undefined; example?: string | undefined; examples?: readonly string[] | undefined }) | null | undefined) {
  const description = publicCapabilitySummary(profile);
  const tags = labels([profile?.specialty ?? "", ...(profile?.strengths ?? [])], PEER_CARD_LIMITS.strengths, PEER_CARD_LIMITS.strengthChars);
  const examples = labels([profile?.example ?? "", ...(profile?.examples ?? [])], PEER_CARD_LIMITS.examples, PEER_CARD_LIMITS.exampleChars);
  return { description, skills: description ? [{ id: "default", name, description, tags, examples }] : [] };
}

/** Role name for a freshly chosen member: the trimmed name, unique (case-insensitively) among `taken` via " 2", " 3", ... */
export function autoRoleName(name: string, taken: Iterable<string>): string {
  const used = new Set(Array.from(taken, value => value.toLowerCase()));
  const base = truncate(name.trim(), AUTO_ROLE_NAME_MAX_CODE_POINTS);
  if (!used.has(base.toLowerCase())) return base;
  for (let n = 2; ; n += 1) {
    const suffix = ` ${n}`;
    const candidate = truncate(base, AUTO_ROLE_NAME_MAX_CODE_POINTS - suffix.length) + suffix;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}

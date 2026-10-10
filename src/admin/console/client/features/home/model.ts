import { integer, record, text, uuid } from "../personal-account/metadata.ts";

export const portraits = ["engineering", "project", "research", "panda", "fox", "cat", "robot"] as const;
export interface HomeProfile { portrait: typeof portraits[number] | null; specialty: string; tagline: string; intro: string; example: string }
export interface HomeAgent { ownerAccountId: string; agentId: string; revision: number; name: string; profile: HomeProfile | null; key: string }

const plain = (value: unknown, maximum: number): string => {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string" || value.length > maximum || !value.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value)) throw new Error("Invalid agent");
  return value.trim();
};
export const agentKey = (ref: { ownerAccountId: string; agentId: string }): string => ref.ownerAccountId + "\u0000" + ref.agentId;
/** Strict read of GET /api/auth/v1/agents. Empty profile strings mean "no profile". */
export function homeAgents(value: unknown): HomeAgent[] {
  if (!Array.isArray(value) || value.length > 200) throw new Error("Invalid agents");
  const seen = new Set<string>();
  // External A2A Agents are callable through agent_call only; never a task Agent.
  return value.filter(item => !(typeof item === "object" && item !== null && (item as { kind?: unknown }).kind === "a2a")).map(item => {
    const row = record(item), ownerAccountId = uuid(row.ownerAccountId), agentId = text(row.agentId, 256), key = agentKey({ ownerAccountId, agentId });
    if (seen.has(key)) throw new Error("Invalid agents"); seen.add(key);
    let profile: HomeProfile | null = null;
    if (row.serviceProfile !== null && row.serviceProfile !== undefined) {
      const raw = record(row.serviceProfile);
      const portrait = (portraits as readonly unknown[]).includes(raw.portrait) ? raw.portrait as HomeProfile["portrait"] : null;
      const specialty = plain(raw.specialty, 80), intro = plain(raw.intro, 1000), example = plain(raw.example, 500);
      const tagline = plain(raw.tagline, 200);
      profile = portrait || specialty || tagline || intro || example ? { portrait, specialty, tagline, intro, example } : null;
    }
    return { ownerAccountId, agentId, revision: integer(row.revision), name: text(row.name, 200), profile, key };
  });
}

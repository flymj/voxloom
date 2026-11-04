/** Wire shapes of `/api/auth/v1/personal-memory` and the grouping the page shows. */
export interface MemoryEntry {
  candidateId: string; shortCode: string; title: string; excerpt: string; kind: string; tier: string | null;
  use: "profile" | "retrieval"; status: string; origin: string; createdAt: number; expiresAt: number | null; revision: number;
}
export interface MemoryAgent { agentId: string; name: string }

const base = "/api/auth/v1/personal-memory";
const rec = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? value as Record<string, unknown> : {});

export function parseEntries(value: unknown): MemoryEntry[] {
  const list = rec(value).entries;
  if (!Array.isArray(list)) return [];
  return list.flatMap((raw): MemoryEntry[] => {
    const item = rec(raw);
    if (typeof item.candidateId !== "string" || typeof item.revision !== "number") return [];
    return [{
      candidateId: item.candidateId, shortCode: String(item.shortCode ?? ""), title: String(item.title ?? ""), excerpt: String(item.excerpt ?? ""),
      kind: String(item.kind ?? ""), tier: typeof item.tier === "string" ? item.tier : null, use: item.use === "retrieval" ? "retrieval" : "profile",
      status: String(item.status ?? ""), origin: String(item.origin ?? ""), createdAt: Number(item.createdAt ?? 0),
      expiresAt: typeof item.expiresAt === "number" ? item.expiresAt : null, revision: item.revision,
    }];
  });
}

/** Own Agents of the signed-in account, in the order the server lists them. */
export function parseAgents(value: unknown, userId: string | undefined): MemoryAgent[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw): MemoryAgent[] => {
    const item = rec(raw);
    return typeof item.agentId === "string" && item.ownerAccountId === userId ? [{ agentId: item.agentId, name: String(item.name ?? item.agentId) }] : [];
  });
}

export type MemoryGroupKey = "profile" | "observation" | "pending" | "outcome" | "retired";
export const GROUPS: ReadonlyArray<readonly [MemoryGroupKey, string]> = [
  ["profile", "档案"], ["observation", "观察"], ["pending", "待确认"], ["outcome", "结果（outcome）"], ["retired", "已撤销"],
];

export function groupOf(entry: MemoryEntry): MemoryGroupKey {
  if (entry.status === "retired") return "retired";
  if (entry.status === "pending") return "pending";
  if (entry.kind === "outcome") return "outcome";
  return entry.tier === "confirmed" ? "profile" : "observation";
}

export function group(entries: readonly MemoryEntry[]): Map<MemoryGroupKey, MemoryEntry[]> {
  const result = new Map<MemoryGroupKey, MemoryEntry[]>(GROUPS.map(([key]) => [key, []]));
  for (const entry of entries) result.get(groupOf(entry))!.push(entry);
  return result;
}

export const listPath = (agentId: string): string => `${base}?agentId=${encodeURIComponent(agentId)}&status=all`;
export const rememberPath = (agentId: string): string => `${base}/${encodeURIComponent(agentId)}/remember`;
export const actionPath = (agentId: string, candidateId: string, action: "retire" | "restore" | "confirm" | "forget"): string =>
  `${base}/${encodeURIComponent(agentId)}/${encodeURIComponent(candidateId)}/${action}`;

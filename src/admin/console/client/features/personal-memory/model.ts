/** Wire shapes of `/api/auth/v1/personal-memory` and the grouping the page shows. */
export interface MemoryEntry {
  candidateId: string; shortCode: string; title: string; excerpt: string; kind: string; tier: string | null;
  use: "profile" | "retrieval"; status: string; origin: string; createdAt: number; expiresAt: number | null; revision: number;
  /** P2-3: the entry lives in the account's cross-Agent store (read through the pseudo Agent {@link PERSON_AGENT}). */
  person?: true;
}
/** Pseudo Agent id that addresses the cross-Agent layer in every personal-memory route. */
export const PERSON_AGENT = "_person";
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

export type MemoryGroupKey = "profile" | "person" | "observation" | "pending" | "outcome" | "retired";
export const GROUPS: ReadonlyArray<readonly [MemoryGroupKey, string]> = [
  ["profile", "档案"], ["person", "跨 Agent"], ["observation", "观察"], ["pending", "待确认"], ["outcome", "结果（outcome）"], ["retired", "已撤销"],
];

export function groupOf(entry: MemoryEntry): MemoryGroupKey {
  if (entry.status === "retired") return "retired";
  if (entry.person === true) return "person";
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

export interface MemoryMetrics { profile: number; observation: number; pending: number; outcome: number; injections7d: number }

export const metricsPath = (agentId: string): string => `${base}/${encodeURIComponent(agentId)}/metrics`;

export function parseMetrics(value: unknown): MemoryMetrics | null {
  const item = rec(value);
  const keys = ["profile", "observation", "pending", "outcome", "injections7d"] as const;
  if (!keys.every(key => typeof item[key] === "number")) return null;
  return { profile: item.profile as number, observation: item.observation as number, pending: item.pending as number, outcome: item.outcome as number, injections7d: item.injections7d as number };
}

export const metricsLine = (m: MemoryMetrics): string =>
  `档案 ${m.profile} · 观察 ${m.observation} · 待确认 ${m.pending} · 结果 ${m.outcome} · 近 7 天注入 ${m.injections7d} 次`;

/** P2-4: a Dream-made SKILL.md draft of one Agent's recurring procedure memories. */
export interface SkillCandidate {
  candidateId: string; name: string; description: string; body: string; sources: string[]; state: "pending" | "promoted"; createdAt: number;
  /** C3: a revision draft proposes a new body for the installed skill `targetSkill`; `reason` is what the user corrected. */
  kind: "new" | "revision"; targetSkill: string; reason: string;
  /** Changed lines of a revision (host-computed; no library on this page); null when unknown. */
  diff: { added: number; removed: number; lines: Array<{ op: "+" | "-"; text: string }> } | null;
  /** An adopted revision that can still be reverted. */
  revertible: boolean;
}
export const skillsPath = (agentId: string): string => `${base}/${encodeURIComponent(agentId)}/skill-candidates`;
export const skillActionPath = (agentId: string, candidateId: string, action: "promote" | "dismiss" | "revert"): string =>
  `${skillsPath(agentId)}/${encodeURIComponent(candidateId)}/${action}`;

export function parseSkillCandidates(value: unknown): SkillCandidate[] {
  const list = rec(value).candidates;
  if (!Array.isArray(list)) return [];
  return list.flatMap((raw): SkillCandidate[] => {
    const item = rec(raw);
    if (typeof item.candidateId !== "string" || (item.state !== "pending" && item.state !== "promoted")) return [];
    const diff = rec(item.diff);
    return [{
      candidateId: item.candidateId, name: String(item.name ?? ""), description: String(item.description ?? ""), body: String(item.body ?? ""),
      sources: Array.isArray(item.sources) ? item.sources.map(String) : [], state: item.state, createdAt: Number(item.createdAt ?? 0),
      kind: item.kind === "revision" ? "revision" : "new", targetSkill: String(item.targetSkill ?? item.name ?? ""), reason: String(item.reason ?? ""),
      diff: Array.isArray(diff.lines) ? {
        added: Number(diff.added ?? 0), removed: Number(diff.removed ?? 0),
        lines: diff.lines.flatMap((line: unknown) => { const l = rec(line); return (l.op === "+" || l.op === "-") ? [{ op: l.op as "+" | "-", text: String(l.text ?? "") }] : []; }),
      } : null,
      revertible: item.revertible === true,
    }];
  });
}

/** B4: last night's Dream of one Agent's memory (`GET …/dream-report`) and the manual run (`POST …/dream-now`). */
export interface DreamItem { candidateId: string; shortCode: string; excerpt: string; revision: number; contradictedBy?: { shortCode: string; excerpt: string } }
export interface DreamReport {
  night: { day: string; ranAt: number; status: "ok" | "failed" | "skipped" | "running"; reason: string } | null;
  learned: number; merged: number; superseded: number; retired: number;
  retiredItems: DreamItem[]; review: DreamItem[]; suggestConfirm: DreamItem[];
  trend: Array<{ day: string; citedRate7d: number | null; active: number }>;
  manual: { used: number; limit: number; canRun: boolean; reason: string | null; running: boolean };
}
export const dreamReportPath = (agentId: string): string => `${base}/${encodeURIComponent(agentId)}/dream-report`;
export const dreamNowPath = (agentId: string): string => `${base}/${encodeURIComponent(agentId)}/dream-now`;

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const parseItems = (value: unknown): DreamItem[] => !Array.isArray(value) ? [] : value.flatMap((raw): DreamItem[] => {
  const item = rec(raw);
  if (typeof item.candidateId !== "string" || typeof item.revision !== "number") return [];
  const by = rec(item.contradictedBy);
  return [{ candidateId: item.candidateId, shortCode: String(item.shortCode ?? ""), excerpt: String(item.excerpt ?? ""), revision: item.revision,
    ...(typeof by.shortCode === "string" ? { contradictedBy: { shortCode: by.shortCode, excerpt: String(by.excerpt ?? "") } } : {}) }];
});

/** Null when the payload is not a report (the block is then simply not shown). */
export function parseDreamReport(value: unknown): DreamReport | null {
  const item = rec(value), manual = rec(item.manual);
  if (!("manual" in item) || typeof manual.canRun !== "boolean") return null;
  const night = rec(item.night);
  const status = night.status === "ok" || night.status === "failed" || night.status === "skipped" || night.status === "running" ? night.status : null;
  return {
    night: typeof night.day === "string" && status !== null ? { day: night.day, ranAt: count(night.ranAt), status, reason: String(night.reason ?? "") } : null,
    learned: count(item.learned), merged: count(item.merged), superseded: count(item.superseded), retired: count(item.retired),
    retiredItems: parseItems(item.retiredItems), review: parseItems(item.review), suggestConfirm: parseItems(item.suggestConfirm),
    trend: Array.isArray(item.trend) ? item.trend.flatMap(raw => { const p = rec(raw); return typeof p.day === "string" ? [{ day: p.day, citedRate7d: typeof p.citedRate7d === "number" ? p.citedRate7d : null, active: count(p.active) }] : []; }) : [],
    manual: { used: count(manual.used), limit: count(manual.limit), canRun: manual.canRun, reason: typeof manual.reason === "string" ? manual.reason : null, running: manual.running === true },
  };
}

/** 「学到 N 条 · 合并 N 条 · 退役 N 条」: 退役 counts what maintenance withdrew or replaced. */
export const dreamSummary = (report: DreamReport): string => `学到 ${report.learned} 条 · 合并 ${report.merged} 条 · 退役 ${report.retired + report.superseded} 条`;

const BLOCKS = "▁▂▃▄▅▆▇█";
/** The cited-rate trend as a text sparkline (one block per night, `·` where nothing was judged) and its latest value. */
export function trendLine(trend: DreamReport["trend"]): string {
  if (trend.length === 0) return "";
  const bars = trend.map(point => point.citedRate7d === null ? "·" : BLOCKS[Math.min(BLOCKS.length - 1, Math.floor(point.citedRate7d * BLOCKS.length))]!).join("");
  const latest = trend.at(-1)!.citedRate7d;
  return `被引用比例（近 ${trend.length} 晚）${bars}${latest === null ? "" : ` 最新 ${Math.round(latest * 100)}%`}`;
}

export const NIGHT_LABEL: Record<"ok" | "failed" | "skipped" | "running", string> = { ok: "已整理", failed: "整理失败", skipped: "无需整理", running: "正在整理" };

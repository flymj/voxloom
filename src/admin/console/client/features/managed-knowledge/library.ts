import type { StatusKind } from "../../ui/index.ts";

/** 知识库 list rows (spec §6.9): own managed KBs, own KnowLoom sources and read-only platform shares. */
export type RowKind = "kb" | "source" | "shared" | "job";
export interface LibraryStatus { kind: StatusKind; text: string }
export const STATUS = {
  ready: { kind: "ok", text: "可用" } as LibraryStatus,
  building: { kind: "neutral", text: "构建中" } as LibraryStatus,
  review: { kind: "warn", text: "待审阅" } as LibraryStatus,
  inactive: { kind: "warn", text: "未激活" } as LibraryStatus,
  down: { kind: "error", text: "不可用" } as LibraryStatus,
};
export interface AgentRef { agentId: string; displayName: string; knowloomKbs: string[] }
export interface LibraryRow {
  id: string; kind: RowKind; name: string; origin: "本人" | "平台共享"; status: LibraryStatus;
  /** Every ref an Agent may bind this row's knowledge under (see GET /knowledge/visible). */
  refs: string[]; updatedAt: number | null; sourceId?: string; kbId?: string; label?: string; docs?: number;
  /** 创建中 rows (one-click wizard): job id and the 0..100 shown in the mini bar. */
  jobId?: string; progress?: number;
}

/** The managed build flow, rendered as the detail stepper. */
export const STEPS = ["创建", "上传", "检查导入", "构建", "审阅", "激活", "关联 Agent"] as const;

/** Lenient read of GET /agents: only what the 用于 column needs. Null when the payload is not a list. */
export function parseAgentRefs(raw: unknown): AgentRef[] | null {
  if (!Array.isArray(raw)) return null;
  const out: AgentRef[] = [];
  for (const item of raw) {
    const r = item as Record<string, unknown> | null;
    if (!r || typeof r.agentId !== "string" || !r.agentId) return null;
    out.push({ agentId: r.agentId, displayName: typeof r.displayName === "string" && r.displayName ? r.displayName : r.agentId, knowloomKbs: Array.isArray(r.knowloomKbs) ? r.knowloomKbs.filter((v): v is string => typeof v === "string") : [] });
  }
  return out;
}
/** Agents whose bound knowledge includes any of `refs`. Null agents (read failed) stay null: unknown, not zero. */
export function usedBy(agents: AgentRef[] | null, refs: readonly string[]): AgentRef[] | null {
  if (agents === null) return null;
  return agents.filter(agent => agent.knowloomKbs.some(ref => refs.includes(ref)));
}
export const subtitle = (own: number, shared: number) => `本人 ${own} · 平台共享 ${shared}`;
export function timeOf(value: string | null | undefined): number | null { if (!value) return null; const ms = Date.parse(value); return Number.isFinite(ms) ? ms : null; }

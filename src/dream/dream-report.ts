// B4 (design 2026-11-10 section B.2 item 4): what the owner reads about last night's Dream of one personal store. Built from the Dream
// journal and the store's audit events (`dream.maintenance`, `dream.metrics`, `dream.manual`, ...); it has no storage of its own.
import { groupReportView, type GroupReportBody } from "./group-dream.ts";
import { personalMemoryMarker } from "../knowledge/personal-memory.ts";
import { skillDraftLabel } from "../memory/skill-candidates.ts";
import type { MemoryEntry } from "../knowledge/memory-lifecycle.ts";
import { MAINTENANCE_EVENT, type MaintenanceEventDetail } from "../knowledge/memory-maintenance.ts";
import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import {
  activeDreamLease, DREAM_MANUAL_END_EVENT, DREAM_MANUAL_EVENT, DREAM_METRICS_EVENT, localDayKey, MANUAL_DREAMS_PER_DAY,
} from "./dream-service.ts";

export const DREAM_REPORT_TREND_POINTS = 14;
export const DREAM_REPORT_EXCERPT_CHARS = 120;
const LIST_MAX = 10;

export interface DreamReportItem {
  candidateId: string; shortCode: string; excerpt: string; kind: string; tier: string | null; use: string; status: string; revision: number;
  /** The newer fact that contradicts it (review items only). */
  contradictedBy?: { shortCode: string; excerpt: string };
}

export interface DreamReport {
  night: { day: string; ranAt: number; status: "ok" | "failed" | "skipped" | "running"; reason: string } | null;
  learned: number;
  merged: number;
  /** Observations replaced by a newer fact (corrections and contradictions). */
  superseded: number;
  /** Observations withdrawn for being corrected twice or never used (the owner can restore them). */
  retired: number;
  retiredItems: DreamReportItem[];
  review: DreamReportItem[];
  suggestConfirm: DreamReportItem[];
  /** New drafts of the night plus every pending revision draft; a revision's `description` reads `修订 <skill>：<reason>`. */
  skillDrafts: Array<{ candidateId: string; name: string; description: string; kind: "new" | "revision"; targetSkill: string | null; reason: string | null }>;
  trend: Array<{ day: string; citedRate7d: number | null; active: number }>;
  /**
   * Group chat G3: what the Agent learnt in groups and would like to remember (per group, each candidate with its kind, provenance summary,
   * the gates it passed and its decision state), and which groups the night skipped and why. Null when no night looked at a group.
   */
  groups: GroupReportBody | null;
  manual: { used: number; limit: number; canRun: boolean; reason: string | null; running: boolean; lastError: string | null };
}

const excerpt = (text: string): string => Array.from(text.replace(/\s+/gu, " ")).slice(0, DREAM_REPORT_EXCERPT_CHARS).join("");
const itemOf = (entry: MemoryEntry): DreamReportItem => ({
  candidateId: entry.candidateId, shortCode: entry.shortCode, excerpt: excerpt(entry.content), kind: entry.kind, tier: entry.tier, use: entry.use,
  status: entry.status, revision: entry.revision,
});

export function buildDreamReport(store: WorkspaceStore, now: number): DreamReport {
  const memory = store.memory();
  const today = localDayKey(now);
  const manualUsed = memory.auditEvents([DREAM_MANUAL_EVENT]).filter(e => e.detail.day === today).length;
  const running = activeDreamLease(memory, now) !== null;
  const ends = memory.auditEvents([DREAM_MANUAL_END_EVENT]);
  const lastEnd = ends.at(-1);
  const manual: DreamReport["manual"] = {
    used: manualUsed, limit: MANUAL_DREAMS_PER_DAY, running,
    canRun: !running && manualUsed < MANUAL_DREAMS_PER_DAY,
    reason: running ? "正在整理中" : manualUsed >= MANUAL_DREAMS_PER_DAY ? `今天的手动整理已用完（${MANUAL_DREAMS_PER_DAY} 次）` : null,
    lastError: lastEnd !== undefined && lastEnd.detail.ok === false ? String(lastEnd.detail.error ?? "") : null,
  };
  const trend = memory.auditEvents([DREAM_METRICS_EVENT]).map(e => e.detail).slice(-DREAM_REPORT_TREND_POINTS)
    .map(d => ({ day: String(d.day), citedRate7d: typeof d.citedRate7d === "number" ? d.citedRate7d : null, active: Number(d.active ?? 0) }));
  const journal = store.listDreamJournal(10).find(j => j.legacy !== true);
  const draftOf = (c: ReturnType<typeof memory.skillCandidates>[number]): DreamReport["skillDrafts"][number] =>
    ({ candidateId: c.candidateId, name: c.name, description: c.kind === "revision" ? skillDraftLabel(c) : c.description, kind: c.kind, targetSkill: c.targetSkill, reason: c.reason });
  // Revision drafts are made by conversations, not by the night, so they are listed while they wait, with or without a journal.
  const waitingRevisions = memory.skillCandidates("pending").filter(c => c.kind === "revision").map(draftOf);
  const marker = personalMemoryMarker(store);
  const groups = marker === null ? null : (() => { try { return groupReportView(store, marker.accountId); } catch { return null; } })();
  const empty = { learned: 0, merged: 0, superseded: 0, retired: 0, retiredItems: [], review: [], suggestConfirm: [], skillDrafts: waitingRevisions };
  if (journal === undefined) return { night: null, ...empty, trend, groups, manual };

  const day = journal.dreamDay;
  const ofDay = (action: string) => memory.auditEvents([action]).map(e => e.detail).filter(d => d.day === day);
  const maintenance = ofDay(MAINTENANCE_EVENT) as unknown as MaintenanceEventDetail[];
  const metricsAt = ofDay(DREAM_METRICS_EVENT).at(-1)?.at;
  const status = running ? "running" : journal.status === "failed" ? "failed" : journal.status === "skipped_empty" ? "skipped" : "ok";
  const reason = journal.status === "skipped_empty" ? "没有新的对话需要整理" : journal.errorText !== "" ? (journal.status === "partial" ? `部分完成：${journal.errorText}` : journal.errorText) : "";
  const byCode = (code: string): MemoryEntry | null => memory.getByShortCode(code);
  // Review and suggestions are the last run's lists, minus what the owner has acted on since.
  const last = maintenance.at(-1);
  const review: DreamReportItem[] = [];
  for (const code of (last?.review ?? []).slice(0, LIST_MAX)) {
    const entry = byCode(code);
    if (entry === null || entry.status !== "active") continue;
    const by = last?.reviewBy?.[code];
    const replacement = by === null || by === undefined ? null : byCode(by);
    review.push({ ...itemOf(entry), ...(replacement === null ? {} : { contradictedBy: { shortCode: replacement.shortCode, excerpt: excerpt(replacement.content) } }) });
  }
  const suggestConfirm = (last?.suggestConfirm ?? []).slice(0, LIST_MAX).map(byCode)
    .filter((entry): entry is MemoryEntry => entry !== null && entry.status === "active" && entry.tier !== "confirmed" && entry.use !== "profile").map(itemOf);
  const retiredItems = [...new Set(maintenance.flatMap(d => d.retired))].slice(0, LIST_MAX).map(byCode)
    .filter((entry): entry is MemoryEntry => entry !== null && entry.status === "retired").map(itemOf);
  const sum = (pick: (d: MaintenanceEventDetail) => number) => maintenance.reduce((n, d) => n + pick(d), 0);
  return {
    night: { day, ranAt: Number(metricsAt ?? journal.createdAt), status, reason },
    learned: journal.entryCount,
    merged: ofDay("dream.consolidated").reduce((n, d) => n + Number(d.merged ?? 0), 0),
    superseded: sum(d => d.counts?.superseded ?? 0), retired: sum(d => d.counts?.retired ?? 0), retiredItems, review, suggestConfirm,
    skillDrafts: memory.skillCandidates("pending").filter(c => c.kind === "revision" || localDayKey(c.createdAt) === day).map(draftOf),
    trend, groups, manual,
  };
}

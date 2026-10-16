import { el, note } from "../../ui/dom.ts";
import { statusBadge } from "../../ui/badges.ts";
import { integer, oneOf, record, text } from "../personal-account/metadata.ts";

export const SCHEDULES_MAX = 20;
export interface ScheduleItem {
  id: string; summary: string; ownerAccountId: string; agentId: string; agentName: string | null; message: string; enabled: boolean; revision: number; nextRunAt: string | null;
}
export interface ScheduleRun { scheduledFor: string; outcome: "pending" | "created" | "skipped"; reason: string | null }
const iso = (value: unknown): string => { const v = text(value, 40); if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) throw new Error("Invalid schedule"); return v; };
const id = (value: unknown): string => { const v = text(value); if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v)) throw new Error("Invalid schedule"); return v; };

/** Strict read of GET /personal-schedules. A malformed answer is an error, never a guess. */
export function scheduleList(value: unknown): ScheduleItem[] {
  const rows = record(value).schedules;
  if (!Array.isArray(rows) || rows.length > SCHEDULES_MAX) throw new Error("Invalid schedule");
  const items = rows.map((raw): ScheduleItem => {
    const row = record(raw), agent = record(row.agent);
    if (typeof row.enabled !== "boolean") throw new Error("Invalid schedule");
    const agentId = text(agent.agentId), ownerAccountId = text(agent.ownerAccountId);
    return { id: id(row.scheduleId), summary: text(row.summary, 400), agentId, ownerAccountId, agentName: agent.name === null ? null : text(agent.name, 120), message: text(row.message, 120),
      enabled: row.enabled, revision: integer(row.revision, 1), nextRunAt: row.nextRunAt === null ? null : iso(row.nextRunAt) };
  });
  if (new Set(items.map(item => item.id)).size !== items.length) throw new Error("Invalid schedule");
  return items;
}
export function scheduleRuns(value: unknown): ScheduleRun[] {
  const rows = record(value).runs;
  if (!Array.isArray(rows) || rows.length > 50) throw new Error("Invalid schedule");
  return rows.map(raw => { const row = record(raw); return { scheduledFor: iso(row.scheduledFor), outcome: oneOf(row.outcome, ["pending", "created", "skipped"] as const), reason: row.reason === null ? null : text(row.reason, 64) }; });
}

/** "约 3 小时后" for a future instant; "即将运行" when it is due or past. */
export function untilText(at: string, now = Date.now()): string {
  const seconds = Math.floor((Date.parse(at) - now) / 1000);
  if (!(seconds >= 60)) return "即将运行";
  if (seconds < 3600) return "约 " + Math.floor(seconds / 60) + " 分钟后";
  if (seconds < 86400) return "约 " + Math.floor(seconds / 3600) + " 小时后";
  return "约 " + Math.floor(seconds / 86400) + " 天后";
}
/** The instant exactly as the schedule's own timezone writes it: "10-07 09:00（+08:00）". */
export function wallText(at: string): string { return at.slice(5, 10) + " " + at.slice(11, 16) + "（" + at.slice(19) + "）"; }
const reasons: Record<string, string> = {
  agent_unavailable: "助手不可用", model_unavailable: "模型不可用", user_disabled: "账号已停用", admission_failed: "未能创建任务",
  schedule_changed: "计划已变更", missed_while_down: "服务中断期间错过",
};
export function runText(run: ScheduleRun): string {
  const state = run.outcome === "created" ? "已创建任务" : run.outcome === "pending" ? "处理中" : "已跳过" + (run.reason ? "：" + (reasons[run.reason] ?? "其他原因") : "");
  return wallText(run.scheduledFor) + " " + state;
}

/** 状态 chip of a schedule row. */
export const scheduleStatus = (item: ScheduleItem): HTMLSpanElement => statusBadge(item.enabled ? "ok" : "neutral", item.enabled ? "运行中" : "已暂停");
/** 下次运行 cell: relative time first, the schedule's own wall clock in the tooltip. */
export function nextRunCell(item: ScheduleItem, now = Date.now()): HTMLElement {
  const cell = el("span", "", item.enabled && item.nextRunAt ? untilText(item.nextRunAt, now) : "—");
  if (item.enabled && item.nextRunAt) cell.title = wallText(item.nextRunAt);
  return cell;
}
/** 计划 cell: the schedule summary with the request it sends underneath. */
export function planCell(item: ScheduleItem): HTMLElement {
  const box = el("div", "vt-plan"); box.append(el("strong", "", item.summary), el("span", "muted", item.message)); return box;
}
/** Detail pane of one schedule: its plan, next run and the last runs. `runs` null = still loading. */
export function scheduleDetail(item: ScheduleItem, runs: readonly ScheduleRun[] | null, now = Date.now()): HTMLElement {
  const box = el("div", "vt-schedule-detail"), head = el("div", "vt-schedule-head");
  head.append(el("h2", "", item.summary), scheduleStatus(item));
  box.append(head, note((item.agentName ?? "助手") + "：" + item.message));
  box.append(note(item.enabled && item.nextRunAt ? "下次运行：" + untilText(item.nextRunAt, now) + "，" + wallText(item.nextRunAt) : "下次运行：—"));
  box.append(el("h3", "", "最近运行"));
  if (runs === null) box.append(note("正在读取运行记录…"));
  else if (!runs.length) box.append(note("还没有运行记录。"));
  else for (const run of runs.slice(0, 5)) box.append(note(runText(run)));
  return box;
}

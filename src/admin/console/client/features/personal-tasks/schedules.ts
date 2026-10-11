import { button, el, note } from "../../ui/dom.ts";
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

export interface ScheduleActions { pause(item: ScheduleItem): void; resume(item: ScheduleItem): void; remove(item: ScheduleItem): void; runs(item: ScheduleItem): void }
/** Compact section above the task workspace; one row per schedule, the last runs of the opened one underneath it. */
export function scheduleSection(items: readonly ScheduleItem[], open: { id: string | null; runs: readonly ScheduleRun[] | null }, actions: ScheduleActions, now = Date.now()): HTMLElement {
  const box = el("section", "panel schedules-section");
  box.setAttribute("aria-label", "定时任务");
  box.append(el("h2", "section-title", "定时任务"));
  for (const item of items) {
    const row = el("div", "schedule-row"), copy = el("div", "schedule-copy"), tools = el("div", "buttons");
    copy.append(el("strong", "", item.summary), note((item.agentName ?? "助手") + "：" + item.message));
    copy.append(note(item.enabled && item.nextRunAt ? "下次运行：" + untilText(item.nextRunAt, now) + "，" + wallText(item.nextRunAt) : "下次运行：—"));
    const state = el("span", item.enabled ? "badge" : "badge wait", item.enabled ? "运行中" : "已暂停");
    tools.append(item.enabled ? button("暂停", () => actions.pause(item), "button small") : button("恢复", () => actions.resume(item), "button small"),
      button("删除", () => actions.remove(item), "button small"), button("查看记录", () => actions.runs(item), "text-btn"));
    row.append(copy, state, tools); box.append(row);
    if (open.id === item.id && open.runs !== null) {
      const list = el("div", "schedule-runs");
      if (!open.runs.length) list.append(note("还没有运行记录。"));
      for (const run of open.runs.slice(0, 5)) list.append(note(runText(run)));
      box.append(list);
    }
  }
  return box;
}

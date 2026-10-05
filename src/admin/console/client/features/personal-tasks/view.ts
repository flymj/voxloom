import { button, el, icon, input } from "../../ui/dom.ts";
import type { TaskCounts, TaskView } from "./model.ts";
import { relativeTime } from "./badge.ts";
import { taskBadgeNode } from "./badge-view.ts";

export type TaskFilter = "all" | "attention" | "running" | "done";
export const filterLabels: ReadonlyArray<readonly [TaskFilter, string]> = [["all", "全部"], ["attention", "待我处理"], ["running", "进行中"], ["done", "已完成"]];
export const sources = { web: "网页", dingtalk: "钉钉", routine: "定时任务" } as const;

/** Amber notice above the list: how many tasks wait for the owner. */
export function attentionNotice(count: number, apply: () => void): HTMLElement {
  const box = el("div", "notice"), line = el("span");
  line.append(icon("info"), el("span", "", count + " 件任务需要你处理，其他任务不受影响。"));
  const go = button("去处理", apply, "text-btn"); go.append(icon("arrow"));
  box.append(line, go); return box;
}

export interface ToolbarOptions { filter: TaskFilter; counts: TaskCounts | null; query: string; pick(filter: TaskFilter): void; search(query: string): void }
export function taskToolbar(options: ToolbarOptions): HTMLElement {
  const tools = el("div", "task-tools"), filters = el("nav", "filters");
  filters.setAttribute("aria-label", "任务筛选");
  for (const [key, label] of filterLabels) {
    const item = button(label, () => options.pick(key), key === options.filter ? "active" : "");
    item.setAttribute("aria-pressed", String(key === options.filter));
    if (options.counts) item.append(el("span", "count", String(options.counts[key])));
    filters.append(item);
  }
  const search = el("label", "search"), box = input("task-search", options.query, "search");
  box.setAttribute("placeholder", "搜索任务标题或内容"); box.setAttribute("aria-label", "搜索我的任务"); box.setAttribute("maxlength", "100");
  box.addEventListener("input", () => options.search(box.value));
  search.append(icon("search"), box); tools.append(filters, search); return tools;
}

/** Client-side search over the loaded list: title and request text. */
export function matchesQuery(task: TaskView, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return !needle || task.title.toLowerCase().includes(needle) || task.input.toLowerCase().includes(needle);
}

export function listEmpty(title: string, hint: string): HTMLElement {
  const box = el("div", "list-empty"); box.append(el("strong", "", title), hint); return box;
}

export function taskRow(task: TaskView, agentName: string | undefined, selected: boolean, open: () => void): HTMLButtonElement {
  const row = button("", open, selected ? "task-row active" : "task-row"), title = el("span", "task-row-title"), copy = el("span", "grow");
  row.setAttribute("aria-pressed", String(selected));
  copy.append(el("strong", "", task.title || "（未命名任务）"), el("p", "", agentName ? sources[task.source] + " · " + agentName : sources[task.source]));
  title.append(copy); row.append(title, taskBadgeNode(task), el("span", "time", relativeTime(task.createdAt))); return row;
}

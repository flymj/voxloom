import { button, el, icon, input, select } from "../../ui/dom.ts";
import type { TaskCounts, TaskView } from "./model.ts";
import { relativeTime } from "./badge.ts";
import { taskBadgeNode } from "./badge-view.ts";
import { rehearsalBadge } from "./rehearsal.ts";

export type TaskFilter = "all" | "attention" | "running" | "done";
export const filterLabels: ReadonlyArray<readonly [TaskFilter, string]> = [["all", "全部"], ["attention", "待我处理"], ["running", "进行中"], ["done", "已完成"]];
export const sources = { web: "网页", dingtalk: "钉钉", workbench: "工作台", routine: "定时任务", agent: "Agent 调用", a2a: "A2A 调用" } as const;

/** Amber notice above the list: how many tasks wait for the owner. */
export function attentionNotice(count: number, apply: () => void): HTMLElement {
  const box = el("div", "notice"), line = el("span");
  line.append(icon("info"), el("span", "", count + " 件任务需要你处理，其他任务不受影响。"));
  const go = button("去处理", apply, "text-btn"); go.append(icon("arrow"));
  box.append(line, go); return box;
}

export interface ToolbarOptions { filter: TaskFilter; counts: TaskCounts | null; query: string; facets?: { source: string; agent: string; initiator: string; collab: string; caller: string; agents: ReadonlyArray<readonly [string, string]>; change(key: "source" | "agent" | "initiator" | "collab", value: string): void }; pick(filter: TaskFilter): void; search(query: string): void }
export function taskToolbar(options: ToolbarOptions): HTMLElement {
  const tools = el("div", "task-tools"), filters = el("nav", "filters");
  filters.setAttribute("aria-label", "任务筛选");
  for (const [key, label] of filterLabels) {
    const item = button(label, () => options.pick(key), key === options.filter ? "active" : "");
    item.setAttribute("aria-pressed", String(key === options.filter));
    if (options.counts) item.append(el("span", "count", String(options.counts[key])));
    filters.append(item);
  }
  const facets = el("div", "task-facets");
  if (options.facets) {
    const values = options.facets;
    for (const [key, label, choices] of [
      ["source", "来源", [["", "全部来源"], ...Object.entries(sources)]],
      ["agent", "Agent", [["", "全部 Agent"], ...values.agents]],
      ["initiator", "发起者", [["", "全部发起者"], ["self", values.caller]]],
      ["collab", "协作", [["", "全部任务"], ["1", "协作中"]]],
    ] as const) {
      const control = select("task-filter-" + key, choices, values[key]);
      control.setAttribute("aria-label", "按" + label + "筛选");
      control.addEventListener("change", () => values.change(key, control.value)); facets.append(control);
    }
  }
  const search = el("label", "search"), box = input("task-search", options.query, "search");
  box.setAttribute("placeholder", "在已加载的任务中搜索"); box.setAttribute("aria-label", "搜索我的任务"); box.setAttribute("maxlength", "100");
  box.addEventListener("input", () => options.search(box.value));
  search.append(icon("search"), box); tools.append(filters, facets, search); return tools;
}

/** Client-side search over the loaded list: title and request text. */
export function matchesQuery(task: TaskView, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return !needle || task.title.toLowerCase().includes(needle) || task.input.toLowerCase().includes(needle);
}

export function listEmpty(title: string, hint: string): HTMLElement {
  const box = el("div", "list-empty"); box.append(el("strong", "", title), hint); return box;
}

/** A link, so it can be opened in a new tab; a plain click goes through the router instead. */
export function taskLink(href: string, open: () => void): HTMLAnchorElement {
  const link = el("a") as HTMLAnchorElement; link.setAttribute("href", href);
  link.addEventListener("click", (event: MouseEvent) => {
    if (event.defaultPrevented || event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault(); open();
  });
  return link;
}

export function taskRow(task: TaskView, agentName: string | undefined, selected: boolean, open: () => void, caller = "本人"): HTMLAnchorElement {
  const row = taskLink("#tasks/" + task.id, open), title = el("span", "task-row-title"), copy = el("span", "grow");
  row.className = selected ? "task-row active" : "task-row";
  if (selected) row.setAttribute("aria-current", "true");
  copy.append(el("strong", "", task.title || "（未命名任务）"));
  title.title = task.title;
  title.append(copy); if (task.rehearsal) title.append(rehearsalBadge()); if (task.collaborating) title.append(el("span", "badge collab-badge", "协作中")); row.append(title, el("span", "task-cell", sources[task.source]), el("span", "task-cell", caller), el("span", "task-cell", agentName ?? "助手"), taskBadgeNode(task), el("span", "time", relativeTime(task.createdAt))); return row;
}

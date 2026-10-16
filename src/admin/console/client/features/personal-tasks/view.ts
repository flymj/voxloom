import { el } from "../../ui/dom.ts";
import { statusBadge } from "../../ui/badges.ts";
import type { TaskView } from "./model.ts";

/** The 状态 filter of the task table. `failed` has no server filter: it narrows the loaded window by state. */
export type TaskStatusFilter = "all" | "running" | "attention" | "done" | "failed";
export const statusOptions: ReadonlyArray<{ value: TaskStatusFilter; label: string }> = [
  { value: "all", label: "全部状态" }, { value: "running", label: "运行中" }, { value: "attention", label: "等待我" }, { value: "done", label: "已完成" }, { value: "failed", label: "失败" },
];
/** The server filter that fetches a status: failed tasks come out of the unfiltered window. */
export const serverFilter = (status: TaskStatusFilter): "all" | "attention" | "running" | "done" => status === "failed" ? "all" : status;
export const sources = { web: "网页", dingtalk: "钉钉", workbench: "工作台", routine: "定时任务", agent: "Agent 调用", a2a: "A2A 调用" } as const;

/** Client-side search over the loaded list: title and request text. */
export function matchesQuery(task: TaskView, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return !needle || task.title.toLowerCase().includes(needle) || task.input.toLowerCase().includes(needle);
}

/** 发起人 chip for a group-shared or delegated task: who asked, as the owner sees it. */
export function requesterBadge(task: Pick<TaskView, "delegatedRequester">): HTMLSpanElement | null {
  const who = task.delegatedRequester;
  if (!who) return null;
  const badge = statusBadge("neutral", "发起人 " + who.displayName);
  badge.classList.add("vt-requester");
  if (who.subjectSuffix) badge.title = "代 " + who.displayName + "（尾号 " + who.subjectSuffix + "）发起";
  return badge;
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

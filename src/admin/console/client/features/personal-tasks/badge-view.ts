import { el } from "../../ui/dom.ts";
import { statusBadge } from "../../ui/badges.ts";
import { taskBadge, type TaskAttention, type TaskState } from "./badge.ts";

/** `<span class="badge [wait|good]">label</span>` */
export function taskBadgeNode(task: { readonly state: TaskState; readonly attention: TaskAttention }): HTMLSpanElement {
  const badge = taskBadge(task);
  return el("span", badge.tone ? "badge " + badge.tone : "badge", badge.label);
}

/** The site-wide status chip for a task (waiting = orange, failed = red, finished = green, otherwise grey). Failed and cancelled read apart here, unlike the plain badge vocabulary. */
export function taskStatusBadge(task: { readonly state: TaskState; readonly attention: TaskAttention }): HTMLSpanElement {
  if (task.attention) return statusBadge("warn", taskBadge(task).label);
  switch (task.state) {
    case "waiting_for_account": case "waiting_for_approval": case "waiting_for_input": return statusBadge("warn", taskBadge(task).label);
    case "failed": return statusBadge("error", "失败");
    case "cancelled": return statusBadge("neutral", "已取消");
    case "completed": return statusBadge("ok", "已完成");
    case "unknown": case "unavailable": return statusBadge("warn", taskBadge(task).label);
    default: return statusBadge("neutral", "运行中");
  }
}

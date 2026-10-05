import { el } from "../../ui/dom.ts";
import { taskBadge, type TaskAttention, type TaskState } from "./badge.ts";

/** `<span class="badge [wait|good]">label</span>` */
export function taskBadgeNode(task: { readonly state: TaskState; readonly attention: TaskAttention }): HTMLSpanElement {
  const badge = taskBadge(task);
  return el("span", badge.tone ? "badge " + badge.tone : "badge", badge.label);
}

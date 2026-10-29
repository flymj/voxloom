import { button, el, note } from "../ui/dom.ts";
import type { FeatureContext, FeaturePage } from "./types.ts";
import { tracePage, tracePanel } from "./personal-tasks/trace.ts";

/** An operator can inspect admitted tasks without impersonating the requester or mounting personal task commands. */
export function createPlatformTaskTracePage(context: FeatureContext, taskId: string): FeaturePage {
  const node = el("section", "page");
  let disposed = false;
  const panel = tracePanel(async after => tracePage(await context.request("/platform/tasks/" + encodeURIComponent(taskId) + "/trace?after=" + after + "&limit=500"), taskId), {
    live: true, alive: () => !disposed && context.isCurrent(), taskId, audience: "operator",
  });
  node.append(el("h1", "", "任务执行过程"), note("查看已记录的任务事件、工具结果和最终回复。"),
    button("返回运行与健康", () => context.navigate("#health"), "text-btn"), panel.node);
  return { node, isDirty: () => false, isBusy: () => false, beforeLeave: async () => true,
    refresh: async () => { if (!disposed && context.isCurrent()) panel.start(); }, dispose: () => { disposed = true; } };
}
